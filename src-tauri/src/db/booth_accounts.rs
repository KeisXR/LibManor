//! Multiple BOOTH account slots, per-account ownership records, and extension isolation tables.
use super::*;
use crate::model::{IncomingProduct, now_iso};
use crate::quiet::{BoothAccount, sanitize_avatar_url};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub(crate) const DEFAULT_ACCOUNT_ID: &str = "default";
pub(crate) const DEFAULT_STORE_ID: &str = "default";
pub(crate) const DEFAULT_ACCOUNT_KEY: &str = "default_booth_account";
pub(crate) const MAX_BOOTH_ACCOUNTS: usize = 5;
/// Non-vermilion palette aligned with docs/design/README.md (vermilion is reserved for selection/progress/focus).
pub(crate) const ACCOUNT_COLORS: &[&str] = &["blue", "amber", "purple", "green", "teal"];
const LABEL_MAX_CHARS: usize = 40;

pub(crate) const BOOTH_ACCOUNT_TABLES: &str = "
CREATE TABLE IF NOT EXISTS booth_accounts (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT 'blue',
    display_name TEXT NOT NULL DEFAULT '',
    pixiv_id TEXT NOT NULL DEFAULT '',
    avatar_url TEXT NOT NULL DEFAULT '',
    store_id TEXT NOT NULL UNIQUE,
    library_walk_complete INTEGER NOT NULL DEFAULT 0,
    purchase_history_complete INTEGER NOT NULL DEFAULT 0,
    last_library_import_at TEXT,
    last_purchase_import_at TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS booth_account_products (
    account_id TEXT NOT NULL REFERENCES booth_accounts(id) ON DELETE CASCADE,
    booth_id TEXT NOT NULL,
    received_gift INTEGER,
    seen_at TEXT NOT NULL,
    PRIMARY KEY (account_id, booth_id)
);
CREATE INDEX IF NOT EXISTS idx_booth_account_products_booth
    ON booth_account_products(booth_id);
CREATE TABLE IF NOT EXISTS booth_account_files (
    account_id TEXT NOT NULL REFERENCES booth_accounts(id) ON DELETE CASCADE,
    booth_id TEXT NOT NULL,
    variation TEXT NOT NULL DEFAULT '',
    filename TEXT NOT NULL,
    downloadable_id TEXT NOT NULL DEFAULT '',
    size_bytes INTEGER,
    seen_at TEXT NOT NULL,
    PRIMARY KEY (account_id, booth_id, variation, filename)
);
CREATE INDEX IF NOT EXISTS idx_booth_account_files_booth
    ON booth_account_files(booth_id);
CREATE INDEX IF NOT EXISTS idx_booth_account_files_downloadable
    ON booth_account_files(booth_id, downloadable_id);
CREATE TABLE IF NOT EXISTS extension_known_products (
    booth_id TEXT PRIMARY KEY,
    seen_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS extension_current_files (
    booth_id TEXT NOT NULL,
    variation TEXT NOT NULL DEFAULT '',
    filename TEXT NOT NULL,
    downloadable_id TEXT NOT NULL DEFAULT '',
    size_bytes INTEGER,
    seen_at TEXT NOT NULL,
    PRIMARY KEY (booth_id, variation, filename)
);
CREATE INDEX IF NOT EXISTS idx_extension_current_files_booth
    ON extension_current_files(booth_id);
CREATE TABLE IF NOT EXISTS extension_purchase_walk_orders (
    walk_id TEXT NOT NULL,
    order_id TEXT NOT NULL,
    seen_at TEXT NOT NULL,
    PRIMARY KEY (walk_id, order_id)
);
CREATE INDEX IF NOT EXISTS idx_extension_purchase_walk_orders_order
    ON extension_purchase_walk_orders(order_id);
";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BoothAccountSlot {
    pub id: String,
    pub label: String,
    pub color: String,
    pub display_name: String,
    pub pixiv_id: String,
    pub avatar_url: String,
    pub store_id: String,
    pub library_walk_complete: bool,
    pub purchase_history_complete: bool,
    pub last_library_import_at: Option<String>,
    pub last_purchase_import_at: Option<String>,
    pub sort_order: i64,
    pub created_at: String,
}

impl BoothAccountSlot {
    pub fn effective_name(&self) -> String {
        let label = self.label.trim();
        if !label.is_empty() {
            return label.to_string();
        }
        let display = self.display_name.trim();
        if !display.is_empty() {
            return display.to_string();
        }
        if self.id == DEFAULT_ACCOUNT_ID {
            "アカウント 1".to_string()
        } else {
            format!("アカウント {}", self.sort_order + 1)
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BoothAccountInfo {
    pub id: String,
    pub label: String,
    pub name: String,
    pub color: String,
    pub display_name: String,
    pub avatar_url: String,
    pub is_default: bool,
    pub library_walk_complete: bool,
    pub purchase_history_complete: bool,
    pub last_library_import_at: Option<String>,
    pub last_purchase_import_at: Option<String>,
    pub sort_order: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BoothAccountsState {
    pub default_account_id: String,
    pub accounts: Vec<BoothAccountInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AccountFileRecord {
    pub account_id: String,
    pub booth_id: String,
    pub variation: String,
    pub filename: String,
    pub downloadable_id: String,
    pub size_bytes: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum AccountIdentityChange {
    Unchanged,
    Updated,
    DifferentUser {
        previous_pixiv_id: String,
        new_pixiv_id: String,
    },
}

pub(crate) fn valid_account_id(id: &str) -> bool {
    id == DEFAULT_ACCOUNT_ID
        || (id.starts_with("acc_")
            && id.len() >= 12
            && id.len() <= 24
            && id[4..]
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
}

pub(crate) fn valid_store_id(store_id: &str) -> bool {
    store_id == DEFAULT_STORE_ID
        || (store_id.len() == 32
            && store_id
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            && store_id != "00000000000000000000000000000000")
}

pub(crate) fn valid_account_color(color: &str) -> Option<&'static str> {
    ACCOUNT_COLORS.iter().copied().find(|&c| c == color.trim())
}

pub(crate) fn clean_account_label(raw: &str) -> String {
    raw.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(LABEL_MAX_CHARS)
        .collect()
}

pub(crate) fn macos_data_store_bytes(store_id: &str) -> Result<[u8; 16], String> {
    if store_id == DEFAULT_STORE_ID {
        return Ok(*b"vrclibman-booth!");
    }
    if !valid_store_id(store_id) {
        return Err("アカウントのデータストア ID が不正です".into());
    }
    let mut bytes = [0u8; 16];
    let raw = store_id.as_bytes();
    for (index, slot) in bytes.iter_mut().enumerate() {
        let hi = hex_nibble(raw[index * 2])?;
        let lo = hex_nibble(raw[index * 2 + 1])?;
        *slot = (hi << 4) | lo;
    }
    Ok(bytes)
}

fn hex_nibble(byte: u8) -> Result<u8, String> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        _ => Err("アカウントのデータストア ID が不正です".into()),
    }
}

fn random_hex(byte_len: usize) -> String {
    let mut bytes = vec![0u8; byte_len];
    getrandom::fill(&mut bytes).expect("OS random source");
    if bytes.iter().all(|&b| b == 0) {
        bytes[0] = 1;
    }
    let mut out = String::with_capacity(byte_len * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

pub(crate) fn ensure_default_account(connection: &Connection) -> Result<(), String> {
    let count: i64 = connection
        .query_row("SELECT COUNT(*) FROM booth_accounts", [], |row| row.get(0))
        .sql()?;
    if count == 0 {
        connection
            .execute(
                "INSERT OR IGNORE INTO booth_accounts (
                    id, label, color, display_name, pixiv_id, avatar_url, store_id,
                    library_walk_complete, purchase_history_complete, sort_order, created_at
                 ) VALUES (?1, '', 'blue', '', '', '', ?2, 0, 0, 0, ?3)",
                params![DEFAULT_ACCOUNT_ID, DEFAULT_STORE_ID, now_iso()],
            )
            .sql()?;
    }
    connection
        .execute(
            "INSERT OR IGNORE INTO settings (key, value) VALUES (?1, ?2)",
            params![DEFAULT_ACCOUNT_KEY, DEFAULT_ACCOUNT_ID],
        )
        .sql()?;
    Ok(())
}

fn map_slot(row: &rusqlite::Row<'_>) -> rusqlite::Result<BoothAccountSlot> {
    Ok(BoothAccountSlot {
        id: row.get(0)?,
        label: row.get(1)?,
        color: row.get(2)?,
        display_name: row.get(3)?,
        pixiv_id: row.get(4)?,
        avatar_url: row.get(5)?,
        store_id: row.get(6)?,
        library_walk_complete: row.get::<_, i64>(7)? != 0,
        purchase_history_complete: row.get::<_, i64>(8)? != 0,
        last_library_import_at: row.get(9)?,
        last_purchase_import_at: row.get(10)?,
        sort_order: row.get(11)?,
        created_at: row.get(12)?,
    })
}

pub(crate) fn list_booth_accounts(
    connection: &Connection,
) -> Result<Vec<BoothAccountSlot>, String> {
    ensure_default_account(connection)?;
    let mut statement = connection
        .prepare(
            "SELECT id, label, color, display_name, pixiv_id, avatar_url, store_id,
                    library_walk_complete, purchase_history_complete,
                    last_library_import_at, last_purchase_import_at, sort_order, created_at
             FROM booth_accounts
             ORDER BY sort_order ASC, created_at ASC, id ASC",
        )
        .sql()?;
    let rows = statement.query_map([], map_slot).sql()?;
    rows.collect::<Result<Vec<_>, _>>().sql()
}

pub(crate) fn booth_account_by_id(
    connection: &Connection,
    id: &str,
) -> Result<Option<BoothAccountSlot>, String> {
    ensure_default_account(connection)?;
    connection
        .query_row(
            "SELECT id, label, color, display_name, pixiv_id, avatar_url, store_id,
                    library_walk_complete, purchase_history_complete,
                    last_library_import_at, last_purchase_import_at, sort_order, created_at
             FROM booth_accounts
             WHERE id = ?1",
            [id],
            map_slot,
        )
        .optional()
        .sql()
}

pub(crate) fn default_booth_account_id(connection: &Connection) -> Result<String, String> {
    ensure_default_account(connection)?;
    if let Some(id) = setting(connection, DEFAULT_ACCOUNT_KEY)?
        && booth_account_by_id(connection, &id)?.is_some()
    {
        return Ok(id);
    }
    let accounts = list_booth_accounts(connection)?;
    Ok(accounts
        .first()
        .map(|slot| slot.id.clone())
        .unwrap_or_else(|| DEFAULT_ACCOUNT_ID.to_string()))
}

pub(crate) fn booth_accounts_state(connection: &Connection) -> Result<BoothAccountsState, String> {
    let default_id = default_booth_account_id(connection)?;
    let slots = list_booth_accounts(connection)?;
    let accounts = slots
        .into_iter()
        .map(|slot| {
            let name = slot.effective_name();
            let is_default = slot.id == default_id;
            BoothAccountInfo {
                id: slot.id,
                label: slot.label,
                name,
                color: slot.color,
                display_name: slot.display_name,
                avatar_url: slot.avatar_url,
                is_default,
                library_walk_complete: slot.library_walk_complete,
                purchase_history_complete: slot.purchase_history_complete,
                last_library_import_at: slot.last_library_import_at,
                last_purchase_import_at: slot.last_purchase_import_at,
                sort_order: slot.sort_order,
            }
        })
        .collect();
    Ok(BoothAccountsState {
        default_account_id: default_id,
        accounts,
    })
}

pub(crate) fn set_default_booth_account(
    connection: &mut Connection,
    id: &str,
) -> Result<BoothAccountSlot, String> {
    let Some(slot) = booth_account_by_id(connection, id)? else {
        return Err("指定された BOOTH アカウントが見つかりません".into());
    };
    set_setting(connection, DEFAULT_ACCOUNT_KEY, &slot.id)?;
    Ok(slot)
}

pub(crate) fn create_booth_account(
    connection: &mut Connection,
    label: &str,
    color: Option<&str>,
) -> Result<BoothAccountSlot, String> {
    let existing = list_booth_accounts(connection)?;
    if existing.len() >= MAX_BOOTH_ACCOUNTS {
        return Err(format!(
            "登録できる BOOTH アカウントは最大 {MAX_BOOTH_ACCOUNTS} 件までです"
        ));
    }
    let picked_color = match color {
        Some(raw) if !raw.trim().is_empty() => {
            valid_account_color(raw).ok_or_else(|| "アカウントの色が不正です".to_string())?
        }
        _ => {
            let used: HashSet<&str> = existing.iter().map(|slot| slot.color.as_str()).collect();
            ACCOUNT_COLORS
                .iter()
                .copied()
                .find(|c| !used.contains(c))
                .unwrap_or(ACCOUNT_COLORS[existing.len() % ACCOUNT_COLORS.len()])
        }
    };
    let next_order = existing
        .iter()
        .map(|slot| slot.sort_order)
        .max()
        .unwrap_or(-1)
        + 1;
    let id = format!("acc_{}", random_hex(6));
    let store_id = random_hex(16);
    let label = clean_account_label(label);
    let now = now_iso();
    connection
        .execute(
            "INSERT INTO booth_accounts (
                id, label, color, display_name, pixiv_id, avatar_url, store_id,
                library_walk_complete, purchase_history_complete, sort_order, created_at
             ) VALUES (?1, ?2, ?3, '', '', '', ?4, 0, 0, ?5, ?6)",
            params![id, label, picked_color, store_id, next_order, now],
        )
        .sql()?;
    booth_account_by_id(connection, &id)?
        .ok_or_else(|| "作成した BOOTH アカウントを読み込めません".into())
}

pub(crate) fn update_booth_account_profile(
    connection: &mut Connection,
    id: &str,
    label: Option<&str>,
    color: Option<&str>,
) -> Result<BoothAccountSlot, String> {
    let Some(existing) = booth_account_by_id(connection, id)? else {
        return Err("指定された BOOTH アカウントが見つかりません".into());
    };
    let next_label = label
        .map(clean_account_label)
        .unwrap_or_else(|| existing.label.clone());
    let next_color = match color {
        Some(raw) => valid_account_color(raw)
            .ok_or_else(|| "アカウントの色が不正です".to_string())?
            .to_string(),
        None => existing.color.clone(),
    };
    connection
        .execute(
            "UPDATE booth_accounts SET label = ?1, color = ?2 WHERE id = ?3",
            params![next_label, next_color, id],
        )
        .sql()?;
    booth_account_by_id(connection, id)?
        .ok_or_else(|| "更新した BOOTH アカウントを読み込めません".into())
}

fn account_owned_booth_ids(
    connection: &Connection,
    account_id: &str,
) -> Result<Vec<String>, String> {
    let mut stmt = connection
        .prepare(
            "SELECT booth_id FROM booth_account_products WHERE account_id = ?1
             UNION
             SELECT DISTINCT booth_id FROM booth_account_files WHERE account_id = ?1
             ORDER BY 1 ASC",
        )
        .sql()?;
    let rows = stmt
        .query_map([account_id], |row| row.get::<_, String>(0))
        .sql()?;
    rows.collect::<Result<Vec<_>, _>>().sql()
}

/// Removes an account slot while preserving imported products, local files, and purchase history rows.
/// Detached purchase orders keep their items/labels/overrides with `account_id = NULL`.
pub(crate) fn delete_booth_account(
    connection: &mut Connection,
    id: &str,
) -> Result<(BoothAccountSlot, String), String> {
    let accounts = list_booth_accounts(connection)?;
    if accounts.len() <= 1 {
        return Err("最後の BOOTH アカウントは削除できません。ログアウトを使ってください".into());
    }
    let Some(target) = accounts.iter().find(|slot| slot.id == id).cloned() else {
        return Err("指定された BOOTH アカウントが見つかりません".into());
    };
    let current_default = default_booth_account_id(connection)?;
    let fallback_default = if current_default == id {
        accounts
            .iter()
            .find(|slot| slot.id != id)
            .map(|slot| slot.id.clone())
            .unwrap_or_else(|| DEFAULT_ACCOUNT_ID.to_string())
    } else {
        current_default
    };
    let tx = connection.transaction().sql()?;
    let affected_booth_ids = account_owned_booth_ids(&tx, id)?;
    tx.execute(
        "UPDATE purchase_orders SET account_id = NULL WHERE account_id = ?1",
        [id],
    )
    .sql()?;
    tx.execute(
        "DELETE FROM booth_account_products WHERE account_id = ?1",
        [id],
    )
    .sql()?;
    tx.execute(
        "DELETE FROM booth_account_files WHERE account_id = ?1",
        [id],
    )
    .sql()?;
    tx.execute("DELETE FROM booth_accounts WHERE id = ?1", [id])
        .sql()?;
    set_setting(&tx, DEFAULT_ACCOUNT_KEY, &fallback_default)?;
    for booth_id in affected_booth_ids {
        let union_rows = union_current_files_for_product(&tx, &booth_id)?;
        crate::asset_updates::sync_current_files_on_account_change(&tx, &booth_id, &union_rows)?;
    }
    tx.commit().sql()?;
    Ok((target, fallback_default))
}

/// Clears session identity, ownership links, completion flags, and purchase order attribution for a slot
/// without removing imported products, local files, or purchase history entries/labels.
pub(crate) fn reset_booth_account_session_data(
    connection: &mut Connection,
    id: &str,
) -> Result<(), String> {
    let tx = connection.transaction().sql()?;
    reset_booth_account_session_data_tx(&tx, id)?;
    tx.commit().sql()
}

pub(crate) fn reset_booth_account_session_data_tx(
    connection: &Connection,
    id: &str,
) -> Result<(), String> {
    let affected_booth_ids = account_owned_booth_ids(connection, id)?;
    connection
        .execute(
            "UPDATE booth_accounts
             SET display_name = '',
                 pixiv_id = '',
                 avatar_url = '',
                 library_walk_complete = 0,
                 purchase_history_complete = 0
             WHERE id = ?1",
            [id],
        )
        .sql()?;
    connection
        .execute(
            "DELETE FROM booth_account_products WHERE account_id = ?1",
            [id],
        )
        .sql()?;
    connection
        .execute(
            "DELETE FROM booth_account_files WHERE account_id = ?1",
            [id],
        )
        .sql()?;
    connection
        .execute(
            "UPDATE purchase_orders SET account_id = NULL WHERE account_id = ?1",
            [id],
        )
        .sql()?;
    for booth_id in affected_booth_ids {
        let union_rows = union_current_files_for_product(connection, &booth_id)?;
        crate::asset_updates::sync_current_files_on_account_change(
            connection,
            &booth_id,
            &union_rows,
        )?;
    }
    Ok(())
}

/// Updates cached account identity after reading the slot's own BOOTH DOM.
/// If both stored and incoming `pixiv_id` are non-empty and disagree, resets the slot's
/// prior ownership, completion markers, and purchase order links so old data never leaks to another user.
/// Empty incoming `pixiv_id` never triggers a reset on its own.
pub(crate) fn record_booth_account_identity(
    connection: &mut Connection,
    id: &str,
    account: &BoothAccount,
) -> Result<(AccountIdentityChange, Option<String>), String> {
    let Some(existing) = booth_account_by_id(connection, id)? else {
        return Err("指定された BOOTH アカウントが見つかりません".into());
    };
    if !account.logged_in {
        return Ok((AccountIdentityChange::Unchanged, None));
    }
    let clean_name = account.display_name.trim().to_string();
    let clean_pixiv = account.pixiv_id.trim().to_string();
    let clean_avatar = sanitize_avatar_url(&account.avatar_url);

    let different_user = !existing.pixiv_id.trim().is_empty()
        && !clean_pixiv.is_empty()
        && existing.pixiv_id.trim() != clean_pixiv;

    let duplicate_name = if !clean_pixiv.is_empty() {
        list_booth_accounts(connection)?
            .into_iter()
            .find(|other| other.id != id && other.pixiv_id.trim() == clean_pixiv)
            .map(|other| other.effective_name())
    } else {
        None
    };

    let tx = connection.transaction().sql()?;
    if different_user {
        reset_booth_account_session_data_tx(&tx, id)?;
    }
    let next_name = if clean_name.is_empty() && !different_user {
        existing.display_name.clone()
    } else {
        clean_name
    };
    let next_pixiv = if clean_pixiv.is_empty() && !different_user {
        existing.pixiv_id.clone()
    } else {
        clean_pixiv.clone()
    };
    let next_avatar = if clean_avatar.is_empty() && !different_user {
        existing.avatar_url.clone()
    } else {
        clean_avatar
    };
    let changed = different_user
        || next_name != existing.display_name
        || next_pixiv != existing.pixiv_id
        || next_avatar != existing.avatar_url;
    if changed {
        tx.execute(
            "UPDATE booth_accounts
             SET display_name = ?1, pixiv_id = ?2, avatar_url = ?3
             WHERE id = ?4",
            params![next_name, next_pixiv, next_avatar, id],
        )
        .sql()?;
    }
    tx.commit().sql()?;
    let change = if different_user {
        AccountIdentityChange::DifferentUser {
            previous_pixiv_id: existing.pixiv_id,
            new_pixiv_id: clean_pixiv,
        }
    } else if changed {
        AccountIdentityChange::Updated
    } else {
        AccountIdentityChange::Unchanged
    };
    Ok((change, duplicate_name))
}

pub(crate) fn account_library_walk_complete(
    connection: &Connection,
    account_id: &str,
) -> Result<bool, String> {
    Ok(booth_account_by_id(connection, account_id)?
        .map(|slot| slot.library_walk_complete)
        .unwrap_or(false))
}

pub(crate) fn account_purchase_history_complete(
    connection: &Connection,
    account_id: &str,
) -> Result<bool, String> {
    Ok(booth_account_by_id(connection, account_id)?
        .map(|slot| slot.purchase_history_complete)
        .unwrap_or(false))
}

pub(crate) fn set_account_purchase_history_complete(
    connection: &Connection,
    account_id: &str,
    list_complete: bool,
) -> Result<(), String> {
    let now = now_iso();
    if list_complete {
        connection
            .execute(
                "UPDATE booth_accounts
                 SET purchase_history_complete = 1, last_purchase_import_at = ?1
                 WHERE id = ?2",
                params![now, account_id],
            )
            .sql()?;
    } else {
        connection
            .execute(
                "UPDATE booth_accounts
                 SET last_purchase_import_at = ?1
                 WHERE id = ?2",
                params![now, account_id],
            )
            .sql()?;
    }
    Ok(())
}

pub(crate) fn touch_account_library_import_at(
    connection: &Connection,
    account_id: &str,
) -> Result<(), String> {
    connection
        .execute(
            "UPDATE booth_accounts
             SET last_library_import_at = ?1
             WHERE id = ?2",
            params![now_iso(), account_id],
        )
        .sql()?;
    Ok(())
}

/// Canonicalizes a download filename: if `raw_filename` is empty or a numeric placeholder for
/// `downloadable_id`, looks up an existing non-placeholder filename for `(booth_id, variation, downloadable_id)`
/// across `product_files`, `booth_account_files`, and `extension_current_files` deterministically.
pub(crate) fn canonical_download_filename(
    connection: &Connection,
    booth_id: &str,
    variation: &str,
    raw_filename: &str,
    downloadable_id: &str,
) -> Result<String, String> {
    let variation = crate::library_files::clean_variation(variation).unwrap_or_default();
    let downloadable_id = clean_downloadable_id(downloadable_id);
    let filename = crate::library_files::safe_filename(raw_filename)
        .or_else(|| crate::library_files::safe_filename(&downloadable_id))
        .unwrap_or_else(|| raw_filename.trim().to_string());
    if !downloadable_id.is_empty()
        && (filename.is_empty() || filename_is_placeholder(&filename, &downloadable_id))
    {
        let queries = [
            "SELECT filename FROM product_files
             WHERE booth_id = ?1 AND variation = ?2 AND downloadable_id = ?3
             ORDER BY filename ASC",
            "SELECT filename FROM booth_account_files
             WHERE booth_id = ?1 AND variation = ?2 AND downloadable_id = ?3
             ORDER BY filename ASC",
            "SELECT filename FROM extension_current_files
             WHERE booth_id = ?1 AND variation = ?2 AND downloadable_id = ?3
             ORDER BY filename ASC",
        ];
        for sql in queries {
            let mut stmt = connection.prepare(sql).sql()?;
            let names = stmt
                .query_map(params![booth_id, variation, downloadable_id], |row| {
                    row.get::<_, String>(0)
                })
                .sql()?;
            for name in names {
                let candidate = name.sql()?;
                if let Some(safe) = crate::library_files::safe_filename(&candidate)
                    && !filename_is_placeholder(&safe, &downloadable_id)
                {
                    return Ok(safe);
                }
            }
        }
    }
    Ok(filename)
}

/// Removes stale numeric placeholder rows for `(booth_id, variation, downloadable_id)` from
/// `booth_account_files` or `extension_current_files` once a real filename has been stored.
pub(crate) fn prune_placeholder_rows(
    connection: &Connection,
    table: &str,
    account_id: Option<&str>,
    booth_id: &str,
    variation: &str,
    real_filename: &str,
    downloadable_id: &str,
) -> Result<(), String> {
    let downloadable_id = clean_downloadable_id(downloadable_id);
    if downloadable_id.is_empty()
        || real_filename.trim().is_empty()
        || filename_is_placeholder(real_filename, &downloadable_id)
    {
        return Ok(());
    }
    let variation = crate::library_files::clean_variation(variation).unwrap_or_default();
    match table {
        "booth_account_files" => {
            let mut rows_to_delete = Vec::new();
            if let Some(acc) = account_id {
                let mut stmt = connection
                    .prepare(
                        "SELECT filename FROM booth_account_files
                         WHERE account_id = ?1 AND booth_id = ?2 AND variation = ?3
                           AND (downloadable_id = ?4 OR filename = ?4)
                           AND filename <> ?5",
                    )
                    .sql()?;
                let rows = stmt
                    .query_map(
                        params![acc, booth_id, variation, downloadable_id, real_filename],
                        |row| row.get::<_, String>(0),
                    )
                    .sql()?;
                for row in rows {
                    let name = row.sql()?;
                    if filename_is_placeholder(&name, &downloadable_id) {
                        rows_to_delete.push((acc.to_string(), name));
                    }
                }
            } else {
                let mut stmt = connection
                    .prepare(
                        "SELECT account_id, filename FROM booth_account_files
                         WHERE booth_id = ?1 AND variation = ?2
                           AND (downloadable_id = ?3 OR filename = ?3)
                           AND filename <> ?4",
                    )
                    .sql()?;
                let rows = stmt
                    .query_map(
                        params![booth_id, variation, downloadable_id, real_filename],
                        |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
                    )
                    .sql()?;
                for row in rows {
                    let (acc, name) = row.sql()?;
                    if filename_is_placeholder(&name, &downloadable_id) {
                        rows_to_delete.push((acc, name));
                    }
                }
            }
            for (acc, name) in rows_to_delete {
                connection
                    .execute(
                        "DELETE FROM booth_account_files
                         WHERE account_id = ?1 AND booth_id = ?2 AND variation = ?3 AND filename = ?4",
                        params![acc, booth_id, variation, name],
                    )
                    .sql()?;
            }
        }
        "extension_current_files" => {
            let mut rows_to_delete = Vec::new();
            {
                let mut stmt = connection
                    .prepare(
                        "SELECT filename FROM extension_current_files
                         WHERE booth_id = ?1 AND variation = ?2
                           AND (downloadable_id = ?3 OR filename = ?3)
                           AND filename <> ?4",
                    )
                    .sql()?;
                let rows = stmt
                    .query_map(
                        params![booth_id, variation, downloadable_id, real_filename],
                        |row| row.get::<_, String>(0),
                    )
                    .sql()?;
                for row in rows {
                    let name = row.sql()?;
                    if filename_is_placeholder(&name, &downloadable_id) {
                        rows_to_delete.push(name);
                    }
                }
            }
            for name in rows_to_delete {
                connection
                    .execute(
                        "DELETE FROM extension_current_files
                         WHERE booth_id = ?1 AND variation = ?2 AND filename = ?3",
                        params![booth_id, variation, name],
                    )
                    .sql()?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// Resolves a unique filename for `(booth_id, variation, downloadable_id)` across all download tables.
/// If multiple rows exist because a numeric placeholder coexists with a single real filename, returns
/// that single real filename; rejects if 0 or >= 2 real filenames exist.
pub(crate) fn resolve_download_filename_for_id(
    connection: &Connection,
    booth_id: &str,
    variation: &str,
    downloadable_id: &str,
) -> Result<Option<String>, String> {
    let variation = crate::library_files::clean_variation(variation).unwrap_or_default();
    let mut statement = connection
        .prepare(
            "SELECT DISTINCT filename FROM (
                SELECT filename FROM product_files WHERE booth_id=?1 AND variation=?2 AND downloadable_id=?3
                UNION
                SELECT filename FROM booth_account_files WHERE booth_id=?1 AND variation=?2 AND downloadable_id=?3
                UNION
                SELECT filename FROM extension_current_files WHERE booth_id=?1 AND variation=?2 AND downloadable_id=?3
            )",
        )
        .sql()?;
    let names = statement
        .query_map(params![booth_id, variation, downloadable_id], |row| {
            row.get::<_, String>(0)
        })
        .sql()?
        .collect::<rusqlite::Result<Vec<_>>>()
        .sql()?;
    if names.len() == 1 {
        return Ok(Some(names[0].clone()));
    }
    if names.len() > 1 {
        let real: Vec<String> = names
            .into_iter()
            .filter(|name| !filename_is_placeholder(name, downloadable_id))
            .collect();
        if real.len() == 1 {
            return Ok(Some(real[0].clone()));
        }
    }
    Ok(None)
}

/// Migrates any leftover numeric placeholder rows for `(booth_id, variation, downloadable_id)` in
/// `booth_account_files` and `extension_current_files` onto `real_filename` (preserving ownership),
/// then deletes the old placeholder rows.
pub(crate) fn migrate_placeholder_rows_to_real_filename(
    connection: &Connection,
    booth_id: &str,
    variation: &str,
    real_filename: &str,
    downloadable_id: &str,
) -> Result<(), String> {
    let downloadable_id = clean_downloadable_id(downloadable_id);
    if downloadable_id.is_empty()
        || real_filename.trim().is_empty()
        || filename_is_placeholder(real_filename, &downloadable_id)
    {
        return Ok(());
    }
    let variation = crate::library_files::clean_variation(variation).unwrap_or_default();
    let acc_rows: Vec<(String, String, String, Option<i64>, String)> = {
        let mut stmt = connection
            .prepare(
                "SELECT account_id, filename, downloadable_id, size_bytes, seen_at
                 FROM booth_account_files
                 WHERE booth_id = ?1 AND variation = ?2
                   AND (downloadable_id = ?3 OR filename = ?3)
                   AND filename <> ?4",
            )
            .sql()?;
        let rows = stmt
            .query_map(
                params![booth_id, variation, downloadable_id, real_filename],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, Option<i64>>(3)?,
                        row.get::<_, String>(4)?,
                    ))
                },
            )
            .sql()?
            .collect::<Result<Vec<_>, _>>()
            .sql()?;
        rows
    };
    for (acc_id, old_name, row_dl_id, row_size, row_seen) in acc_rows {
        if !filename_is_placeholder(&old_name, &downloadable_id) {
            continue;
        }
        let effective_dl = if !row_dl_id.is_empty() {
            row_dl_id.as_str()
        } else {
            downloadable_id.as_str()
        };
        connection
            .execute(
                "INSERT INTO booth_account_files (
                    account_id, booth_id, variation, filename, downloadable_id, size_bytes, seen_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(account_id, booth_id, variation, filename) DO UPDATE SET
                   downloadable_id = CASE
                     WHEN excluded.downloadable_id <> '' THEN excluded.downloadable_id
                     ELSE booth_account_files.downloadable_id
                   END,
                   size_bytes = COALESCE(excluded.size_bytes, booth_account_files.size_bytes),
                   seen_at = CASE
                     WHEN excluded.seen_at > booth_account_files.seen_at THEN excluded.seen_at
                     ELSE booth_account_files.seen_at
                   END",
                params![
                    acc_id,
                    booth_id,
                    variation,
                    real_filename,
                    effective_dl,
                    row_size,
                    row_seen
                ],
            )
            .sql()?;
        connection
            .execute(
                "DELETE FROM booth_account_files
                 WHERE account_id = ?1 AND booth_id = ?2 AND variation = ?3 AND filename = ?4",
                params![acc_id, booth_id, variation, old_name],
            )
            .sql()?;
    }

    let ext_rows: Vec<(String, String, Option<i64>, String)> = {
        let mut stmt = connection
            .prepare(
                "SELECT filename, downloadable_id, size_bytes, seen_at
                 FROM extension_current_files
                 WHERE booth_id = ?1 AND variation = ?2
                   AND (downloadable_id = ?3 OR filename = ?3)
                   AND filename <> ?4",
            )
            .sql()?;
        let rows = stmt
            .query_map(
                params![booth_id, variation, downloadable_id, real_filename],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<i64>>(2)?,
                        row.get::<_, String>(3)?,
                    ))
                },
            )
            .sql()?
            .collect::<Result<Vec<_>, _>>()
            .sql()?;
        rows
    };
    for (old_name, row_dl_id, row_size, row_seen) in ext_rows {
        if !filename_is_placeholder(&old_name, &downloadable_id) {
            continue;
        }
        let effective_dl = if !row_dl_id.is_empty() {
            row_dl_id.as_str()
        } else {
            downloadable_id.as_str()
        };
        connection
            .execute(
                "INSERT INTO extension_current_files (
                    booth_id, variation, filename, downloadable_id, size_bytes, seen_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(booth_id, variation, filename) DO UPDATE SET
                   downloadable_id = CASE
                     WHEN excluded.downloadable_id <> '' THEN excluded.downloadable_id
                     ELSE extension_current_files.downloadable_id
                   END,
                   size_bytes = COALESCE(excluded.size_bytes, extension_current_files.size_bytes),
                   seen_at = CASE
                     WHEN excluded.seen_at > extension_current_files.seen_at THEN excluded.seen_at
                     ELSE extension_current_files.seen_at
                   END",
                params![
                    booth_id,
                    variation,
                    real_filename,
                    effective_dl,
                    row_size,
                    row_seen
                ],
            )
            .sql()?;
        connection
            .execute(
                "DELETE FROM extension_current_files
                 WHERE booth_id = ?1 AND variation = ?2 AND filename = ?3",
                params![booth_id, variation, old_name],
            )
            .sql()?;
    }
    Ok(())
}

/// Records product & file ownership for a specific built-in browser account slot.
/// When `authoritative_replace` is true, replaces the slot's entire product/file set and marks
/// `library_walk_complete = 1` within the caller's transaction so partial failures cannot desync state.
/// Returns all affected `booth_id`s (previously owned by this slot as well as newly imported).
pub(crate) fn record_account_library_import_tx(
    connection: &Connection,
    account_id: &str,
    products: &[IncomingProduct],
    authoritative_replace: bool,
) -> Result<Vec<String>, String> {
    let now = now_iso();
    let mut affected_products = HashSet::new();
    let mut kept_products: HashSet<String> = HashSet::new();
    let mut kept_files: HashSet<(String, String, String)> = HashSet::new();

    if authoritative_replace {
        let mut stmt = connection
            .prepare(
                "SELECT booth_id FROM booth_account_products WHERE account_id = ?1
                 UNION
                 SELECT DISTINCT booth_id FROM booth_account_files WHERE account_id = ?1",
            )
            .sql()?;
        let prev = stmt
            .query_map([account_id], |row| row.get::<_, String>(0))
            .sql()?;
        for id in prev {
            affected_products.insert(id.sql()?);
        }
    }

    for product in products {
        let booth_id = product.booth_id.trim();
        if booth_id.is_empty() {
            continue;
        }
        affected_products.insert(booth_id.to_string());
        kept_products.insert(booth_id.to_string());
        let gift = product.received_gift.map(|v| if v { 1i64 } else { 0i64 });
        connection
            .execute(
                "INSERT INTO booth_account_products (account_id, booth_id, received_gift, seen_at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(account_id, booth_id) DO UPDATE SET
                   received_gift = CASE
                     WHEN excluded.received_gift IS NOT NULL THEN excluded.received_gift
                     ELSE booth_account_products.received_gift
                   END,
                   seen_at = excluded.seen_at",
                params![account_id, booth_id, gift, now],
            )
            .sql()?;
        for download in &product.downloads {
            let downloadable_id = clean_downloadable_id(&download.downloadable_id);
            let Some(raw_filename) = crate::library_files::safe_filename(&download.filename)
                .or_else(|| crate::library_files::safe_filename(&downloadable_id))
            else {
                continue;
            };
            let variation =
                crate::library_files::clean_variation(&download.variation).unwrap_or_default();
            let filename = canonical_download_filename(
                connection,
                booth_id,
                &variation,
                &raw_filename,
                &downloadable_id,
            )?;
            kept_files.insert((booth_id.to_string(), variation.clone(), filename.clone()));
            connection
                .execute(
                    "INSERT INTO booth_account_files (
                        account_id, booth_id, variation, filename, downloadable_id, size_bytes, seen_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                     ON CONFLICT(account_id, booth_id, variation, filename) DO UPDATE SET
                       downloadable_id = CASE
                         WHEN excluded.downloadable_id <> '' THEN excluded.downloadable_id
                         ELSE booth_account_files.downloadable_id
                       END,
                       size_bytes = COALESCE(excluded.size_bytes, booth_account_files.size_bytes),
                       seen_at = excluded.seen_at",
                    params![
                        account_id,
                        booth_id,
                        variation,
                        filename,
                        downloadable_id,
                        download.size_bytes.map(|v| v as i64),
                        now
                    ],
                )
                .sql()?;
            prune_placeholder_rows(
                connection,
                "booth_account_files",
                Some(account_id),
                booth_id,
                &variation,
                &filename,
                &downloadable_id,
            )?;
        }
    }

    if authoritative_replace {
        let mut prod_stmt = connection
            .prepare("SELECT booth_id FROM booth_account_products WHERE account_id = ?1")
            .sql()?;
        let existing_prods: Vec<String> = prod_stmt
            .query_map([account_id], |row| row.get(0))
            .sql()?
            .collect::<Result<Vec<_>, _>>()
            .sql()?;
        drop(prod_stmt);
        for booth_id in existing_prods {
            if !kept_products.contains(&booth_id) {
                connection
                    .execute(
                        "DELETE FROM booth_account_products WHERE account_id = ?1 AND booth_id = ?2",
                        params![account_id, booth_id],
                    )
                    .sql()?;
            }
        }

        let mut file_stmt = connection
            .prepare(
                "SELECT booth_id, variation, filename FROM booth_account_files WHERE account_id = ?1",
            )
            .sql()?;
        let existing_files: Vec<(String, String, String)> = file_stmt
            .query_map([account_id], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .sql()?
            .collect::<Result<Vec<_>, _>>()
            .sql()?;
        drop(file_stmt);
        for (booth_id, variation, filename) in existing_files {
            if !kept_files.contains(&(booth_id.clone(), variation.clone(), filename.clone())) {
                connection
                    .execute(
                        "DELETE FROM booth_account_files
                         WHERE account_id = ?1 AND booth_id = ?2 AND variation = ?3 AND filename = ?4",
                        params![account_id, booth_id, variation, filename],
                    )
                    .sql()?;
            }
        }

        connection
            .execute(
                "UPDATE booth_accounts
                 SET library_walk_complete = 1, last_library_import_at = ?1
                 WHERE id = ?2",
                params![now, account_id],
            )
            .sql()?;
    } else if !products.is_empty() {
        connection
            .execute(
                "UPDATE booth_accounts
                 SET last_library_import_at = ?1
                 WHERE id = ?2",
                params![now, account_id],
            )
            .sql()?;
    }

    let mut affected: Vec<String> = affected_products.into_iter().collect();
    affected.sort();
    Ok(affected)
}

/// Records extension library imports separately from built-in account slots so extension
/// `authoritative` walks never overwrite built-in account ownership and `/known-ids` stays isolated.
pub(crate) fn record_extension_library_import_tx(
    connection: &Connection,
    products: &[IncomingProduct],
    authoritative_replace: bool,
) -> Result<Vec<String>, String> {
    let now = now_iso();
    let mut affected_products = HashSet::new();
    let mut kept_files: HashSet<(String, String, String)> = HashSet::new();

    if authoritative_replace {
        let mut stmt = connection
            .prepare("SELECT DISTINCT booth_id FROM extension_current_files")
            .sql()?;
        let prev = stmt.query_map([], |row| row.get::<_, String>(0)).sql()?;
        for id in prev {
            affected_products.insert(id.sql()?);
        }
    }

    for product in products {
        let booth_id = product.booth_id.trim();
        if booth_id.is_empty() {
            continue;
        }
        affected_products.insert(booth_id.to_string());
        connection
            .execute(
                "INSERT INTO extension_known_products (booth_id, seen_at)
                 VALUES (?1, ?2)
                 ON CONFLICT(booth_id) DO UPDATE SET seen_at = excluded.seen_at",
                params![booth_id, now],
            )
            .sql()?;
        for download in &product.downloads {
            let downloadable_id = clean_downloadable_id(&download.downloadable_id);
            let Some(raw_filename) = crate::library_files::safe_filename(&download.filename)
                .or_else(|| crate::library_files::safe_filename(&downloadable_id))
            else {
                continue;
            };
            let variation =
                crate::library_files::clean_variation(&download.variation).unwrap_or_default();
            let filename = canonical_download_filename(
                connection,
                booth_id,
                &variation,
                &raw_filename,
                &downloadable_id,
            )?;
            kept_files.insert((booth_id.to_string(), variation.clone(), filename.clone()));
            connection
                .execute(
                    "INSERT INTO extension_current_files (
                        booth_id, variation, filename, downloadable_id, size_bytes, seen_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                     ON CONFLICT(booth_id, variation, filename) DO UPDATE SET
                       downloadable_id = CASE
                         WHEN excluded.downloadable_id <> '' THEN excluded.downloadable_id
                         ELSE extension_current_files.downloadable_id
                       END,
                       size_bytes = COALESCE(excluded.size_bytes, extension_current_files.size_bytes),
                       seen_at = excluded.seen_at",
                    params![
                        booth_id,
                        variation,
                        filename,
                        downloadable_id,
                        download.size_bytes.map(|v| v as i64),
                        now
                    ],
                )
                .sql()?;
            prune_placeholder_rows(
                connection,
                "extension_current_files",
                None,
                booth_id,
                &variation,
                &filename,
                &downloadable_id,
            )?;
        }
    }

    if authoritative_replace {
        let mut file_stmt = connection
            .prepare("SELECT booth_id, variation, filename FROM extension_current_files")
            .sql()?;
        let existing_files: Vec<(String, String, String)> = file_stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .sql()?
            .collect::<Result<Vec<_>, _>>()
            .sql()?;
        drop(file_stmt);
        for (booth_id, variation, filename) in existing_files {
            if !kept_files.contains(&(booth_id.clone(), variation.clone(), filename.clone())) {
                connection
                    .execute(
                        "DELETE FROM extension_current_files
                         WHERE booth_id = ?1 AND variation = ?2 AND filename = ?3",
                        params![booth_id, variation, filename],
                    )
                    .sql()?;
            }
        }
    }

    let mut affected: Vec<String> = affected_products.into_iter().collect();
    affected.sort();
    Ok(affected)
}

/// Known products & file keys strictly scoped to one built-in account slot.
/// Includes 0-file products recorded in `booth_account_products`.
pub(crate) fn known_library_files_for_account(
    connection: &Connection,
    account_id: &str,
) -> Result<HashMap<String, HashSet<String>>, String> {
    let mut map: HashMap<String, HashSet<String>> = HashMap::new();
    {
        let mut statement = connection
            .prepare("SELECT booth_id FROM booth_account_products WHERE account_id = ?1")
            .sql()?;
        let rows = statement
            .query_map([account_id], |row| row.get::<_, String>(0))
            .sql()?;
        for booth_id in rows {
            map.entry(booth_id.sql()?).or_default();
        }
    }
    {
        let mut statement = connection
            .prepare(
                "SELECT booth_id, downloadable_id, filename
                 FROM booth_account_files
                 WHERE account_id = ?1",
            )
            .sql()?;
        let rows = statement
            .query_map([account_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .sql()?;
        for row in rows {
            let (booth_id, downloadable_id, filename) = row.sql()?;
            let entry = map.entry(booth_id).or_default();
            if let Some(key) = crate::library_walk::download_identity_key_parts(
                (!downloadable_id.is_empty()).then_some(downloadable_id.as_str()),
                &filename,
            ) {
                entry.insert(key);
            }
        }
    }
    Ok(map)
}

/// Extension `/known-ids`: strictly returns products previously imported via extension so
/// items belonging only to built-in browser accounts never halt extension incremental walks.
/// Applies the same non-library row exclusions as `known_booth_ids`.
pub(crate) fn extension_known_booth_ids(connection: &Connection) -> Result<Vec<String>, String> {
    let mut statement = connection
        .prepare(
            "SELECT e.booth_id FROM extension_known_products e
             JOIN products p ON p.booth_id = e.booth_id
             WHERE NOT EXISTS (SELECT 1 FROM product_exclusions x WHERE x.booth_id = p.booth_id)
               AND NOT (
                   EXISTS (SELECT 1 FROM settings s
                           WHERE s.key IN ('browser_auto_pending:' || p.booth_id,
                                           'extension_import_pending:' || p.booth_id,
                                           'browser_auto_seen:' || p.booth_id)
                             AND s.value = '1')
                   AND NOT EXISTS (SELECT 1 FROM product_files f WHERE f.booth_id = p.booth_id)
                   AND NOT EXISTS (SELECT 1 FROM product_variations v
                                   WHERE v.booth_id = p.booth_id AND v.owned = 1)
               )
               AND NOT (
                   EXISTS (SELECT 1 FROM product_variations v WHERE v.booth_id = p.booth_id)
                   AND NOT EXISTS (SELECT 1 FROM product_variations v
                                   WHERE v.booth_id = p.booth_id AND v.owned = 1)
                   AND NOT EXISTS (SELECT 1 FROM product_files f WHERE f.booth_id = p.booth_id)
               )
               AND NOT (
                   p.title = '商品 ' || p.booth_id
                   AND p.shop = ''
                   AND p.description_snippet = ''
                   AND NOT EXISTS (SELECT 1 FROM product_files f WHERE f.booth_id = p.booth_id)
               )
             ORDER BY e.seen_at DESC",
        )
        .sql()?;
    let ids = statement
        .query_map([], |row| row.get(0))
        .sql()?
        .collect::<Result<Vec<_>, _>>()
        .sql()?;
    Ok(ids)
}

/// 拡張の `/known-ids` 向け：既知商品 ID ごとの既知ファイル識別子集合（`id:<downloadable_id>` または
/// `name:<filename>`）。`library_walk::download_identity_key_parts` と同じ規則で組み立て、
/// 拡張の新着確認が既知商品の追加ファイルを取りこぼさないようにする。
pub(crate) fn extension_known_files_map(
    connection: &Connection,
    ids: &[String],
) -> Result<std::collections::HashMap<String, Vec<String>>, String> {
    let mut map: std::collections::HashMap<String, HashSet<String>> =
        ids.iter().map(|id| (id.clone(), HashSet::new())).collect();
    if map.is_empty() {
        return Ok(std::collections::HashMap::new());
    }
    let mut insert_key = |booth_id: &str, dl_id: Option<&str>, filename: &str| {
        let Some(entry) = map.get_mut(booth_id) else {
            return;
        };
        if let Some(key) = crate::library_walk::download_identity_key_parts(dl_id, filename) {
            entry.insert(key);
        }
        // ファイル名だけでも一致できるよう、配布 ID がある場合も name キーは持たない（内蔵と同じ）。
    };
    {
        let mut stmt = connection
            .prepare("SELECT booth_id, downloadable_id, filename FROM extension_current_files")
            .sql()?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .sql()?;
        for row in rows {
            let (booth_id, dl_id, filename) = row.sql()?;
            insert_key(&booth_id, dl_id.as_deref(), &filename);
        }
    }
    // まだ完全読込をしていない拡張由来商品（部分読込・1件登録など）は `product_files` のうち
    // 内蔵専用枠にのみ属する行を除いた記録も補完する。
    {
        let mut stmt = connection
            .prepare(
                "SELECT pf.booth_id, pf.downloadable_id, pf.filename
                 FROM product_files pf
                 JOIN extension_known_products e ON e.booth_id = pf.booth_id
                 WHERE NOT EXISTS (
                     SELECT 1 FROM extension_current_files ef WHERE ef.booth_id = pf.booth_id
                 )
                 AND NOT EXISTS (
                     SELECT 1 FROM booth_account_files af
                     WHERE af.booth_id = pf.booth_id
                       AND af.variation = pf.variation
                       AND af.filename = pf.filename
                 )",
            )
            .sql()?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .sql()?;
        for row in rows {
            let (booth_id, dl_id, filename) = row.sql()?;
            insert_key(&booth_id, dl_id.as_deref(), &filename);
        }
    }
    Ok(map
        .into_iter()
        .map(|(id, keys)| {
            let mut list: Vec<String> = keys.into_iter().collect();
            list.sort();
            (id, list)
        })
        .collect())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ExtensionDownloadId {
    /// 拡張の現行記録または衝突のない商品ファイル記録から一意に特定できた。
    Resolved(String),
    /// 内蔵ブラウザ枠の記録しか無いか、内蔵と拡張で異なる配布 ID が混在しているため特定できない。
    Ambiguous,
    /// 該当のファイル行に配布 ID が記録されていない。
    Missing,
}

/// 拡張機能での 1 件ダウンロード用に配布 ID を照合する。
/// 内蔵ブラウザ枠（`booth_account_files`）の配布 ID を先取りせず、`extension_current_files` を最優先で照合する。
pub(crate) fn resolve_extension_download_id(
    connection: &Connection,
    booth_id: &str,
    variation: &str,
    filename: &str,
) -> Result<ExtensionDownloadId, String> {
    let ext_id: Option<Option<String>> = connection
        .query_row(
            "SELECT downloadable_id FROM extension_current_files
             WHERE booth_id = ?1 AND variation = ?2 AND filename = ?3",
            params![booth_id, variation, filename],
            |row| row.get(0),
        )
        .optional()
        .sql()?;
    if let Some(Some(id)) = ext_id
        && crate::library_files::valid_booth_id(id.trim())
    {
        return Ok(ExtensionDownloadId::Resolved(id.trim().to_string()));
    }

    let known_in_ext: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM extension_known_products WHERE booth_id = ?1)",
            [booth_id],
            |row| row.get(0),
        )
        .sql()?;
    let ext_has_any_current: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM extension_current_files WHERE booth_id = ?1)",
            [booth_id],
            |row| row.get(0),
        )
        .sql()?;
    let mut acct_stmt = connection
        .prepare(
            "SELECT DISTINCT downloadable_id FROM booth_account_files
             WHERE booth_id = ?1 AND variation = ?2 AND filename = ?3
               AND downloadable_id IS NOT NULL AND downloadable_id != ''",
        )
        .sql()?;
    let acct_ids: Vec<String> = acct_stmt
        .query_map(params![booth_id, variation, filename], |row| row.get(0))
        .sql()?
        .collect::<Result<Vec<_>, _>>()
        .sql()?;

    // 拡張側でこの商品の現行ファイル一覧を持っているのに該当行が無い場合、内蔵枠の別行である可能性が高い。
    if ext_has_any_current && !acct_ids.is_empty() {
        return Ok(ExtensionDownloadId::Ambiguous);
    }
    // 拡張由来の記録が全くなく、内蔵枠の記録だけが存在する場合も拡張側で権利を断定しない。
    if !known_in_ext && !acct_ids.is_empty() {
        return Ok(ExtensionDownloadId::Ambiguous);
    }
    // 内蔵枠に複数の異なる配布 ID が混在し拡張現行記録が無い場合も特定できない。
    if acct_ids.len() > 1 {
        return Ok(ExtensionDownloadId::Ambiguous);
    }

    let stored: Option<Option<String>> = connection
        .query_row(
            "SELECT downloadable_id FROM product_files
             WHERE booth_id = ?1 AND variation = ?2 AND filename = ?3",
            params![booth_id, variation, filename],
            |row| row.get(0),
        )
        .optional()
        .sql()?;
    let Some(stored) = stored else {
        return Ok(ExtensionDownloadId::Missing);
    };
    if let Some(id) = stored
        .as_deref()
        .map(str::trim)
        .filter(|id| crate::library_files::valid_booth_id(id))
    {
        if !acct_ids.is_empty() && acct_ids.iter().any(|aid| aid.trim() != id) {
            return Ok(ExtensionDownloadId::Ambiguous);
        }
        return Ok(ExtensionDownloadId::Resolved(id.to_string()));
    }
    if crate::library_files::filename_is_number(filename) {
        return Ok(ExtensionDownloadId::Resolved(filename.to_string()));
    }
    Ok(ExtensionDownloadId::Missing)
}

/// Union of current files for `booth_id` across all built-in account slots and `extension_current_files`.
/// Excludes stale legacy unassigned rows in `product_files`.
pub(crate) fn union_current_files_for_product(
    connection: &Connection,
    booth_id: &str,
) -> Result<Vec<AccountFileRecord>, String> {
    let mut out = Vec::new();
    {
        let mut stmt = connection
            .prepare(
                "SELECT f.account_id, f.booth_id, f.variation, f.filename, f.downloadable_id, f.size_bytes
                 FROM booth_account_files f
                 JOIN booth_accounts a ON a.id = f.account_id
                 WHERE f.booth_id = ?1
                 ORDER BY a.sort_order ASC, f.variation ASC, f.filename ASC",
            )
            .sql()?;
        let rows = stmt
            .query_map([booth_id], |row| {
                let size: Option<i64> = row.get(5)?;
                Ok(AccountFileRecord {
                    account_id: row.get(0)?,
                    booth_id: row.get(1)?,
                    variation: row.get(2)?,
                    filename: row.get(3)?,
                    downloadable_id: row.get(4)?,
                    size_bytes: size.and_then(|v| u64::try_from(v).ok()),
                })
            })
            .sql()?;
        for row in rows {
            out.push(row.sql()?);
        }
    }
    {
        let mut stmt = connection
            .prepare(
                "SELECT booth_id, variation, filename, downloadable_id, size_bytes
                 FROM extension_current_files
                 WHERE booth_id = ?1
                 ORDER BY variation ASC, filename ASC",
            )
            .sql()?;
        let rows = stmt
            .query_map([booth_id], |row| {
                let size: Option<i64> = row.get(4)?;
                Ok(AccountFileRecord {
                    account_id: String::new(),
                    booth_id: row.get(0)?,
                    variation: row.get(1)?,
                    filename: row.get(2)?,
                    downloadable_id: row.get(3)?,
                    size_bytes: size.and_then(|v| u64::try_from(v).ok()),
                })
            })
            .sql()?;
        for row in rows {
            out.push(row.sql()?);
        }
    }
    Ok(out)
}

/// Resolves the `(account_id, downloadable_id)` pair for a download row from `booth_account_files`.
/// If `explicit_account_id` is provided, strictly resolves within that account only.
pub(crate) fn resolve_account_download(
    connection: &Connection,
    booth_id: &str,
    variation: &str,
    filename: &str,
    preferred_account_id: &str,
    explicit_account_id: Option<&str>,
) -> Result<Option<(String, String)>, String> {
    let mut stmt = connection
        .prepare(
            "SELECT f.account_id, f.downloadable_id, a.sort_order
             FROM booth_account_files f
             JOIN booth_accounts a ON a.id = f.account_id
             WHERE f.booth_id = ?1 AND f.variation = ?2 AND f.filename = ?3
             ORDER BY a.sort_order ASC, a.created_at ASC, a.id ASC",
        )
        .sql()?;
    let rows: Vec<(String, String)> = stmt
        .query_map(params![booth_id, variation, filename], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .sql()?
        .collect::<Result<Vec<_>, _>>()
        .sql()?;

    let valid_id = |id: &str| crate::library_files::valid_booth_id(id.trim());
    if let Some(explicit) = explicit_account_id {
        return Ok(rows
            .into_iter()
            .find(|(acc, dl)| acc == explicit && valid_id(dl))
            .map(|(acc, dl)| (acc, dl.trim().to_string())));
    }
    if let Some((acc, dl)) = rows
        .iter()
        .find(|(acc, dl)| acc == preferred_account_id && valid_id(dl))
    {
        return Ok(Some((acc.clone(), dl.trim().to_string())));
    }
    Ok(rows
        .into_iter()
        .find(|(_, dl)| valid_id(dl))
        .map(|(acc, dl)| (acc, dl.trim().to_string())))
}

/// Returns file keys owned by a specific account for `booth_id` (used to filter update download targets).
pub(crate) fn account_file_keys_for_product(
    connection: &Connection,
    account_id: &str,
    booth_id: &str,
) -> Result<HashMap<(String, String), String>, String> {
    let mut stmt = connection
        .prepare(
            "SELECT variation, filename, downloadable_id
             FROM booth_account_files
             WHERE account_id = ?1 AND booth_id = ?2",
        )
        .sql()?;
    let rows = stmt
        .query_map(params![account_id, booth_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .sql()?;
    let mut map = HashMap::new();
    for row in rows {
        let (variation, filename, downloadable_id) = row.sql()?;
        map.insert((variation, filename), downloadable_id);
    }
    Ok(map)
}

/// Loads `(booth_id, variation, filename) -> Vec<(account_id, downloadable_id)>`
/// ordered by `booth_accounts.sort_order ASC, created_at ASC, id ASC`.
pub(crate) fn load_file_account_downloads(
    connection: &Connection,
) -> Result<HashMap<(String, String, String), Vec<(String, String)>>, String> {
    let mut stmt = connection
        .prepare(
            "SELECT f.booth_id, f.variation, f.filename, f.account_id, f.downloadable_id
             FROM booth_account_files f
             JOIN booth_accounts a ON a.id = f.account_id
             ORDER BY a.sort_order ASC, a.created_at ASC, a.id ASC",
        )
        .sql()?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
            ))
        })
        .sql()?;
    let mut map: HashMap<(String, String, String), Vec<(String, String)>> = HashMap::new();
    for row in rows {
        let (booth_id, variation, filename, account_id, downloadable_id) = row.sql()?;
        let dl = downloadable_id.trim().to_string();
        let entry = map.entry((booth_id, variation, filename)).or_default();
        if !entry.iter().any(|(existing, _)| existing == &account_id) {
            entry.push((account_id, dl));
        }
    }
    Ok(map)
}

/// Loads `(booth_id, variation, filename) -> Vec<account_id>` ordered by account sort_order.
pub(crate) fn load_file_account_owners(
    connection: &Connection,
) -> Result<HashMap<(String, String, String), Vec<String>>, String> {
    let mut stmt = connection
        .prepare(
            "SELECT f.booth_id, f.variation, f.filename, f.account_id
             FROM booth_account_files f
             JOIN booth_accounts a ON a.id = f.account_id
             ORDER BY a.sort_order ASC, a.created_at ASC, a.id ASC",
        )
        .sql()?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })
        .sql()?;
    let mut map: HashMap<(String, String, String), Vec<String>> = HashMap::new();
    for row in rows {
        let (booth_id, variation, filename, account_id) = row.sql()?;
        let entry = map.entry((booth_id, variation, filename)).or_default();
        if !entry.contains(&account_id) {
            entry.push(account_id);
        }
    }
    Ok(map)
}

/// Loads `booth_id -> Vec<account_id>` ordered by account sort_order.
pub(crate) fn load_product_account_owners(
    connection: &Connection,
) -> Result<HashMap<String, Vec<String>>, String> {
    let mut stmt = connection
        .prepare(
            "SELECT p.booth_id, p.account_id
             FROM booth_account_products p
             JOIN booth_accounts a ON a.id = p.account_id
             ORDER BY a.sort_order ASC, a.created_at ASC, a.id ASC",
        )
        .sql()?;
    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .sql()?;
    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    for row in rows {
        let (booth_id, account_id) = row.sql()?;
        let entry = map.entry(booth_id).or_default();
        if !entry.contains(&account_id) {
            entry.push(account_id);
        }
    }
    Ok(map)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{self, ImportOrigin};
    use crate::model::FilePlace;
    use crate::purchase_walk::{ListOrder, OrderState};
    use crate::purchases;
    use crate::quiet::BoothAccount;
    use crate::view::{self, UpdateRequest};
    use serde_json::json;

    fn test_db() -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open(&dir.path().join("library.sqlite")).unwrap();
        (dir, conn)
    }

    #[test]
    fn migration_from_v18_keeps_existing_records_unassigned_and_incomplete() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("legacy.sqlite");
        {
            let conn = db::open(&db_path).unwrap();
            // Simulate a pre-v19 database with existing product, file, and unassigned order.
            conn.execute_batch(
                "DROP TABLE IF EXISTS booth_account_files;
                 DROP TABLE IF EXISTS booth_account_products;
                 DROP TABLE IF EXISTS booth_accounts;
                 DROP TABLE IF EXISTS extension_known_products;
                 DROP TABLE IF EXISTS extension_current_files;
                 DROP TABLE IF EXISTS extension_purchase_walk_orders;
                 INSERT INTO products (booth_id, title, imported_at, updated_at)
                 VALUES ('10001', '旧商品', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
                 INSERT INTO product_files (booth_id, variation, filename, downloadable_id)
                 VALUES ('10001', '', 'legacy.zip', '50001');
                 INSERT INTO purchase_orders (order_id, recorded_at, updated_at, source, list_title, account_id)
                 VALUES ('90000001', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'history', '旧注文', NULL);
                 PRAGMA user_version = 18;",
            )
            .unwrap();
        }
        let conn = db::open(&db_path).unwrap();
        let state = booth_accounts_state(&conn).unwrap();
        assert_eq!(state.default_account_id, DEFAULT_ACCOUNT_ID);
        assert_eq!(state.accounts.len(), 1);
        assert!(!state.accounts[0].library_walk_complete);
        assert!(!state.accounts[0].purchase_history_complete);
        assert!(
            known_library_files_for_account(&conn, DEFAULT_ACCOUNT_ID)
                .unwrap()
                .is_empty(),
            "legacy unassigned product_files must not be attributed to default on migration"
        );
        let order_account: Option<String> = conn
            .query_row(
                "SELECT account_id FROM purchase_orders WHERE order_id = '90000001'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(order_account, None);
        assert!(
            purchases::pending_detail_ids_for_account(&conn, DEFAULT_ACCOUNT_ID)
                .unwrap()
                .is_empty(),
            "unassigned legacy order must not enter default account's pending detail queue"
        );
    }

    #[test]
    fn per_account_full_walk_replaces_slot_files_keeps_union_and_isolates_extension_and_legacy() {
        let (_dir, mut conn) = test_db();
        // Legacy unassigned row on product 20001 that should NEVER re-enter union once accounts own it.
        conn.execute(
            "INSERT INTO products (booth_id, title, imported_at, updated_at)
             VALUES ('20001', '共有衣装', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO product_files (booth_id, variation, filename, downloadable_id)
             VALUES ('20001', '', 'legacy_stale.zip', '100000')",
            [],
        )
        .unwrap();

        let slot_b = create_booth_account(&mut conn, "サブ", Some("green")).unwrap();

        // Account A full walk: product 20001 with a_v1.zip + product 20002 with 0 files.
        let export_a1 = json!({
            "products": [
                {
                    "boothId": "20001",
                    "title": "共有衣装",
                    "downloads": [{"variation": "", "filename": "a_v1.zip", "downloadableId": "110001"}]
                },
                {
                    "boothId": "20002",
                    "title": "ファイル0件の商品",
                    "downloads": []
                }
            ]
        })
        .to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &export_a1,
            true,
            ImportOrigin::BuiltinAccount(DEFAULT_ACCOUNT_ID),
        )
        .unwrap();

        // Verify 0-file product is in A's known map, and NOT in B's or extension's known map.
        let known_a = known_library_files_for_account(&conn, DEFAULT_ACCOUNT_ID).unwrap();
        assert!(known_a.contains_key("20001"));
        assert!(
            known_a.contains_key("20002"),
            "0-file product must be tracked for incremental walk"
        );
        assert!(
            known_library_files_for_account(&conn, &slot_b.id)
                .unwrap()
                .is_empty()
        );
        assert!(extension_known_booth_ids(&conn).unwrap().is_empty());

        // Account B full walk: product 20001 with b_v1.zip.
        let export_b1 = json!({
            "products": [
                {
                    "boothId": "20001",
                    "title": "共有衣装",
                    "downloads": [{"variation": "", "filename": "b_v1.zip", "downloadableId": "220001"}]
                }
            ]
        })
        .to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &export_b1,
            true,
            ImportOrigin::BuiltinAccount(&slot_b.id),
        )
        .unwrap();

        // Account A full walk #2 replaces a_v1.zip with a_v2.zip.
        let export_a2 = json!({
            "products": [
                {
                    "boothId": "20001",
                    "title": "共有衣装",
                    "downloads": [{"variation": "", "filename": "a_v2.zip", "downloadableId": "110002"}]
                }
            ]
        })
        .to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &export_a2,
            true,
            ImportOrigin::BuiltinAccount(DEFAULT_ACCOUNT_ID),
        )
        .unwrap();

        // Union for 20001 should have a_v2.zip and b_v1.zip (NO a_v1.zip, NO legacy_stale.zip).
        let union = union_current_files_for_product(&conn, "20001").unwrap();
        let names: HashSet<String> = union.iter().map(|f| f.filename.clone()).collect();
        assert!(names.contains("a_v2.zip"));
        assert!(names.contains("b_v1.zip"));
        assert!(
            !names.contains("a_v1.zip"),
            "replaced old file from Account A must not persist"
        );
        assert!(
            !names.contains("legacy_stale.zip"),
            "stale legacy unassigned row must not re-enter union"
        );

        // Extension authoritative import must NOT wipe A's or B's ownership.
        let export_ext = json!({
            "products": [
                {
                    "boothId": "20001",
                    "title": "共有衣装",
                    "downloads": [{"variation": "", "filename": "ext_v1.zip", "downloadableId": "330001"}]
                }
            ]
        })
        .to_string();
        db::import_export_json_for_origin(&mut conn, &export_ext, true, ImportOrigin::Extension)
            .unwrap();
        let union_after_ext = union_current_files_for_product(&conn, "20001").unwrap();
        let names_ext: HashSet<String> =
            union_after_ext.iter().map(|f| f.filename.clone()).collect();
        assert!(names_ext.contains("a_v2.zip"));
        assert!(names_ext.contains("b_v1.zip"));
        assert!(names_ext.contains("ext_v1.zip"));
        assert!(
            extension_known_booth_ids(&conn)
                .unwrap()
                .iter()
                .any(|id| id == "20001")
        );

        // Non-authoritative (incomplete) walk for A adds only and must NOT delete a_v2.zip.
        let export_partial = json!({
            "products": [
                {
                    "boothId": "20003",
                    "title": "途中取得商品",
                    "downloads": [{"variation": "", "filename": "partial.zip", "downloadableId": "110003"}]
                }
            ]
        })
        .to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &export_partial,
            false,
            ImportOrigin::BuiltinAccount(DEFAULT_ACCOUNT_ID),
        )
        .unwrap();
        let keys_a = account_file_keys_for_product(&conn, DEFAULT_ACCOUNT_ID, "20001").unwrap();
        assert!(keys_a.contains_key(&(String::new(), "a_v2.zip".to_string())));
    }

    #[test]
    fn same_name_different_downloadable_id_resolves_commits_and_clears_new_flag_for_selected_account()
     {
        let (dir, mut conn) = test_db();
        let library_dir = dir.path().join("lib");
        std::fs::create_dir_all(&library_dir).unwrap();
        let mut settings = db::settings(&conn).unwrap();
        settings.library_folder = library_dir.display().to_string();
        settings.route_downloads = true;
        settings.builtin_browser = true;
        db::update_settings(
            &conn,
            &crate::model::SettingsPatch {
                library_folder: Some(settings.library_folder.clone()),
                route_downloads: Some(true),
                builtin_browser: Some(true),
                ..Default::default()
            },
        )
        .unwrap();

        let slot_b = create_booth_account(&mut conn, "サブ", Some("green")).unwrap();

        // Account A owns (5000, "標準", "outfit.zip") with old downloadable_id 111111.
        let export_a = json!({
            "products": [{
                "boothId": "5000",
                "title": "同名衣装",
                "downloads": [{"variation": "標準", "filename": "outfit.zip", "downloadableId": "111111"}]
            }]
        })
        .to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &export_a,
            true,
            ImportOrigin::BuiltinAccount(DEFAULT_ACCOUNT_ID),
        )
        .unwrap();

        // Account B owns (5000, "標準", "outfit.zip") with NEW downloadable_id 222222.
        let export_b = json!({
            "products": [{
                "boothId": "5000",
                "title": "同名衣装",
                "downloads": [{"variation": "標準", "filename": "outfit.zip", "downloadableId": "222222"}]
            }]
        })
        .to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &export_b,
            true,
            ImportOrigin::BuiltinAccount(&slot_b.id),
        )
        .unwrap();

        // Ensure asset_updates marks B's 222222 as new.
        let watch_before = crate::asset_updates::file_watches(&conn).unwrap();
        assert!(
            watch_before
                .get("5000")
                .is_some_and(|w| w.new_files.iter().any(|k| k.contains("222222"))),
            "B's new downloadable_id 222222 should be marked new in asset_updates"
        );

        // Paired resolution for Account B must pick B & 222222 (not A's 111111).
        let plan = db::plan_browser_download_for_account(
            &conn,
            "5000",
            "標準",
            "outfit.zip",
            Some(&slot_b.id),
        )
        .unwrap();
        assert_eq!(plan.account_id, slot_b.id);
        assert_eq!(plan.downloadable_id, "222222");

        // Record the placed download using the exact same commit path (passing Some(&plan.downloadable_id))
        // without touching the real user's ~/Downloads directory.
        let placed_path = library_dir.join("5000").join("outfit.zip");
        std::fs::create_dir_all(placed_path.parent().unwrap()).unwrap();
        std::fs::write(&placed_path, b"dummy-zip-content").unwrap();
        db::record_extension_download(
            &conn,
            &plan.booth_id,
            &plan.variation,
            &placed_path,
            Some(17),
            Some(&plan.downloadable_id),
        )
        .unwrap();

        let watch_after = crate::asset_updates::file_watches(&conn).unwrap();
        assert!(
            !watch_after
                .get("5000")
                .is_some_and(|w| w.new_files.iter().any(|k| k.contains("222222"))),
            "committing B's download must clear 222222 from new_files even when product_files had old ID"
        );

        let mut snapshot = db::load_snapshot(&conn).unwrap();
        crate::library_files::fill_local_places(&mut snapshot, "");
        let items = view::products_by_ids(&snapshot, &["5000".to_string()]);
        let row = items[0]
            .downloads
            .iter()
            .find(|r| r.variation == "標準" && r.filename == "outfit.zip")
            .unwrap();
        assert_eq!(row.state, FilePlace::Local);
        assert!(!row.is_new);
    }

    #[test]
    fn slot_reuse_with_different_pixiv_id_resets_ownership_and_detaches_orders_while_empty_pixiv_id_is_safe()
     {
        let (_dir, mut conn) = test_db();
        let account_a = BoothAccount {
            logged_in: true,
            display_name: "ユーザーA".into(),
            pixiv_id: "11111".into(),
            avatar_url: String::new(),
        };
        let (change, dup) =
            record_booth_account_identity(&mut conn, DEFAULT_ACCOUNT_ID, &account_a).unwrap();
        assert_eq!(change, AccountIdentityChange::Updated);
        assert_eq!(dup, None);

        // Import product & order owned by A, plus a manual label.
        let export_a = json!({
            "products": [{
                "boothId": "6001",
                "title": "Aの商品",
                "downloads": [{"variation": "", "filename": "a.zip", "downloadableId": "61001"}]
            }]
        })
        .to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &export_a,
            true,
            ImportOrigin::BuiltinAccount(DEFAULT_ACCOUNT_ID),
        )
        .unwrap();
        let orders = vec![ListOrder {
            order_id: "91000001".into(),
            state: OrderState::Confirmed,
            ordered_at: Some("2026-10-01T10:00:00+09:00".into()),
            title: "Aの注文".into(),
        }];
        purchases::apply_list_page_for_account(&mut conn, &orders, Some(DEFAULT_ACCOUNT_ID))
            .unwrap();
        let label = purchases::create_label(&conn, "大事なラベル").unwrap();
        assert_eq!(
            purchases::pending_detail_ids_for_account(&conn, DEFAULT_ACCOUNT_ID).unwrap(),
            vec!["91000001".to_string()]
        );

        // Empty pixiv_id (e.g. avatar fallback missing) must NOT reset ownership or completion.
        let empty_id = BoothAccount {
            logged_in: true,
            display_name: "ユーザーA".into(),
            pixiv_id: String::new(),
            avatar_url: String::new(),
        };
        let (change_empty, _) =
            record_booth_account_identity(&mut conn, DEFAULT_ACCOUNT_ID, &empty_id).unwrap();
        assert!(!matches!(
            change_empty,
            AccountIdentityChange::DifferentUser { .. }
        ));
        assert!(
            booth_account_by_id(&conn, DEFAULT_ACCOUNT_ID)
                .unwrap()
                .unwrap()
                .library_walk_complete
        );

        // Re-login with a DIFFERENT confirmed pixiv_id must reset ownership & detach orders.
        let account_b = BoothAccount {
            logged_in: true,
            display_name: "ユーザーB".into(),
            pixiv_id: "22222".into(),
            avatar_url: String::new(),
        };
        let (change_diff, _) =
            record_booth_account_identity(&mut conn, DEFAULT_ACCOUNT_ID, &account_b).unwrap();
        assert!(matches!(
            change_diff,
            AccountIdentityChange::DifferentUser { .. }
        ));

        let slot = booth_account_by_id(&conn, DEFAULT_ACCOUNT_ID)
            .unwrap()
            .unwrap();
        assert!(!slot.library_walk_complete);
        assert!(!slot.purchase_history_complete);
        assert!(
            known_library_files_for_account(&conn, DEFAULT_ACCOUNT_ID)
                .unwrap()
                .is_empty()
        );
        assert!(
            purchases::pending_detail_ids_for_account(&conn, DEFAULT_ACCOUNT_ID)
                .unwrap()
                .is_empty(),
            "old user's order must be detached so it does not enter new user's pending queue"
        );
        // Order & label are preserved in DB.
        let order_exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM purchase_orders WHERE order_id = '91000001' AND account_id IS NULL",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(order_exists, 1);
        let label_exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM purchase_labels WHERE id = ?1",
                params![label.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(label_exists, 1);

        // Duplicate confirmed pixiv_id on a second slot triggers warning with the other slot's name.
        let slot2 = create_booth_account(&mut conn, "別枠", Some("purple")).unwrap();
        let (_, dup_warning) =
            record_booth_account_identity(&mut conn, &slot2.id, &account_b).unwrap();
        assert!(dup_warning.is_some());
    }

    #[test]
    fn update_download_targets_filters_strictly_to_requested_account() {
        let (_dir, mut conn) = test_db();
        let slot_b = create_booth_account(&mut conn, "サブ", Some("teal")).unwrap();

        // Initial baseline on product 7000 for both accounts.
        let base_a = json!({
            "products": [{
                "boothId": "7000",
                "title": "更新テスト衣装",
                "downloads": [{"variation": "標準", "filename": "a_old.zip", "downloadableId": "700001"}]
            }]
        })
        .to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &base_a,
            true,
            ImportOrigin::BuiltinAccount(DEFAULT_ACCOUNT_ID),
        )
        .unwrap();

        // Now Account A adds a_new.zip and Account B adds b_new.zip on the same product & variation.
        let update_a = json!({
            "products": [{
                "boothId": "7000",
                "title": "更新テスト衣装",
                "downloads": [
                    {"variation": "標準", "filename": "a_old.zip", "downloadableId": "700001"},
                    {"variation": "標準", "filename": "a_new.zip", "downloadableId": "700002"}
                ]
            }]
        })
        .to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &update_a,
            true,
            ImportOrigin::BuiltinAccount(DEFAULT_ACCOUNT_ID),
        )
        .unwrap();

        let update_b = json!({
            "products": [{
                "boothId": "7000",
                "title": "更新テスト衣装",
                "downloads": [{"variation": "標準", "filename": "b_new.zip", "downloadableId": "700003"}]
            }]
        })
        .to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &update_b,
            true,
            ImportOrigin::BuiltinAccount(&slot_b.id),
        )
        .unwrap();

        let snapshot = db::load_snapshot(&conn).unwrap();
        let targets_a = view::update_download_targets(
            &snapshot,
            &[UpdateRequest {
                booth_id: "7000".into(),
                variation: "標準".into(),
                account_id: Some(DEFAULT_ACCOUNT_ID.into()),
                generation: None,
            }],
        );
        assert_eq!(targets_a.len(), 1);
        assert_eq!(targets_a[0].filename, "a_new.zip");
        assert_eq!(targets_a[0].account_id.as_deref(), Some(DEFAULT_ACCOUNT_ID));

        let targets_b = view::update_download_targets(
            &snapshot,
            &[UpdateRequest {
                booth_id: "7000".into(),
                variation: "標準".into(),
                account_id: Some(slot_b.id.clone()),
                generation: None,
            }],
        );
        assert_eq!(targets_b.len(), 1);
        assert_eq!(targets_b[0].filename, "b_new.zip");
        assert_eq!(targets_b[0].account_id.as_deref(), Some(slot_b.id.as_str()));
    }

    #[test]
    fn default_account_first_pairing_and_per_account_update_targets() {
        let (_dir, mut conn) = test_db();
        let slot_b = create_booth_account(&mut conn, "サブ", Some("green")).unwrap();

        let export_a = json!({
            "products": [{
                "boothId": "7100",
                "title": "同名ペア検証",
                "downloads": [{"variation": "標準", "filename": "dress.zip", "downloadableId": "710001"}]
            }]
        })
        .to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &export_a,
            true,
            ImportOrigin::BuiltinAccount(DEFAULT_ACCOUNT_ID),
        )
        .unwrap();

        let export_b = json!({
            "products": [{
                "boothId": "7100",
                "title": "同名ペア検証",
                "downloads": [{"variation": "標準", "filename": "dress.zip", "downloadableId": "710002"}]
            }]
        })
        .to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &export_b,
            true,
            ImportOrigin::BuiltinAccount(&slot_b.id),
        )
        .unwrap();

        // Default account is A: DownloadView pairs (A, 710001) while still reflecting is_new from B's 710002.
        let snap_a = db::load_snapshot(&conn).unwrap();
        let item_a = &view::products_by_ids(&snap_a, &["7100".into()])[0];
        let row_a = &item_a.downloads[0];
        assert_eq!(row_a.account_id.as_deref(), Some(DEFAULT_ACCOUNT_ID));
        assert_eq!(row_a.downloadable_id.as_deref(), Some("710001"));
        assert!(row_a.is_new);
        assert!(!row_a.superseded);

        // Switch default account to B: DownloadView pairs (B, 710002).
        set_default_booth_account(&mut conn, &slot_b.id).unwrap();
        let snap_b = db::load_snapshot(&conn).unwrap();
        let item_b = &view::products_by_ids(&snap_b, &["7100".into()])[0];
        let row_b = &item_b.downloads[0];
        assert_eq!(row_b.account_id.as_deref(), Some(slot_b.id.as_str()));
        assert_eq!(row_b.downloadable_id.as_deref(), Some("710002"));
        assert!(row_b.is_new);
        assert!(!row_b.superseded);

        // Update targets for A must be empty (A's 710001 is not in new_files).
        let targets_a = view::update_download_targets(
            &snap_b,
            &[UpdateRequest {
                booth_id: "7100".into(),
                variation: "標準".into(),
                account_id: Some(DEFAULT_ACCOUNT_ID.into()),
                generation: None,
            }],
        );
        assert!(targets_a.is_empty());

        // Update targets for B must include B's 710002.
        let targets_b = view::update_download_targets(
            &snap_b,
            &[UpdateRequest {
                booth_id: "7100".into(),
                variation: "標準".into(),
                account_id: Some(slot_b.id.clone()),
                generation: None,
            }],
        );
        assert_eq!(targets_b.len(), 1);
        assert_eq!(targets_b[0].account_id.as_deref(), Some(slot_b.id.as_str()));
        assert_eq!(targets_b[0].downloadable_id.as_deref(), Some("710002"));

        // Requesting an account that does not own the file returns empty even if file_account_downloads is empty.
        let mut empty_owners = snap_b.clone();
        empty_owners.file_account_owners.clear();
        empty_owners.file_account_downloads.clear();
        let targets_none = view::update_download_targets(
            &empty_owners,
            &[UpdateRequest {
                booth_id: "7100".into(),
                variation: "標準".into(),
                account_id: Some(slot_b.id.clone()),
                generation: None,
            }],
        );
        assert!(targets_none.is_empty());
    }

    #[test]
    fn adopt_download_filename_renames_account_and_extension_placeholder_rows() {
        let (dir, mut conn) = test_db();
        let export = json!({
            "products": [{
                "boothId": "7200",
                "title": "無名ファイル商品",
                "downloads": [{"variation": "", "filename": "720001", "downloadableId": "720001"}]
            }]
        })
        .to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &export,
            true,
            ImportOrigin::BuiltinAccount(DEFAULT_ACCOUNT_ID),
        )
        .unwrap();
        db::import_export_json_for_origin(&mut conn, &export, true, ImportOrigin::Extension)
            .unwrap();

        db::adopt_download_filename(&conn, "7200", "", "720001", "real_file.zip", "720001")
            .unwrap();

        let placed_path = dir.path().join("7200").join("real_file.zip");
        std::fs::create_dir_all(placed_path.parent().unwrap()).unwrap();
        std::fs::write(&placed_path, b"zipdata").unwrap();
        db::record_extension_download(&conn, "7200", "", &placed_path, Some(7), Some("720001"))
            .unwrap();

        let acc_names: Vec<String> = conn
            .prepare("SELECT filename FROM booth_account_files WHERE booth_id = '7200'")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(acc_names, vec!["real_file.zip".to_string()]);
        let ext_names: Vec<String> = conn
            .prepare("SELECT filename FROM extension_current_files WHERE booth_id = '7200'")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(ext_names, vec!["real_file.zip".to_string()]);
    }

    #[test]
    fn store_file_rows_for_account_keeps_union_and_empty_authoritative_walk_clears_watch() {
        let (_dir, mut conn) = test_db();
        let slot_b = create_booth_account(&mut conn, "サブ", Some("purple")).unwrap();

        let export_a = json!({
            "products": [{
                "boothId": "7300",
                "title": "ユニオン検証",
                "downloads": [{"variation": "", "filename": "a_v1.zip", "downloadableId": "730001"}]
            }]
        })
        .to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &export_a,
            true,
            ImportOrigin::BuiltinAccount(DEFAULT_ACCOUNT_ID),
        )
        .unwrap();

        let export_b = json!({
            "products": [{
                "boothId": "7300",
                "title": "ユニオン検証",
                "downloads": [{"variation": "", "filename": "b_v1.zip", "downloadableId": "730002"}]
            }]
        })
        .to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &export_b,
            true,
            ImportOrigin::BuiltinAccount(&slot_b.id),
        )
        .unwrap();

        // Single-product account file update must preserve B's file in current_files union.
        let added = vec![crate::model::IncomingDownload {
            filename: "a_v2.zip".into(),
            size_bytes: None,
            variation: String::new(),
            downloadable_id: "730003".into(),
        }];
        db::store_file_rows_for_account(&conn, "7300", &added, Some(DEFAULT_ACCOUNT_ID)).unwrap();
        let watches = crate::asset_updates::file_watches(&conn).unwrap();
        let current = watches.get("7300").unwrap().current_files.as_ref().unwrap();
        assert!(current.contains("730002"), "B's file must remain in union");
        assert!(current.contains("730003"), "A's new file must enter union");

        // Authoritative empty walks for both accounts clear current_files to empty and record history.
        let empty = json!({"products": []}).to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &empty,
            true,
            ImportOrigin::BuiltinAccount(DEFAULT_ACCOUNT_ID),
        )
        .unwrap();
        db::import_export_json_for_origin(
            &mut conn,
            &empty,
            true,
            ImportOrigin::BuiltinAccount(&slot_b.id),
        )
        .unwrap();
        let watches_after = crate::asset_updates::file_watches(&conn).unwrap();
        let current_after = watches_after
            .get("7300")
            .unwrap()
            .current_files
            .as_ref()
            .unwrap();
        assert!(
            current_after.is_empty(),
            "empty union after authoritative walk must clear current_files"
        );
        assert!(
            !crate::asset_updates::history(&conn).unwrap().is_empty(),
            "removals must be recorded in asset_watch_history"
        );

        // touch_account_library_import_at updates last_library_import_at.
        let slot_c = create_booth_account(&mut conn, "新規", Some("amber")).unwrap();
        assert!(slot_c.last_library_import_at.is_none());
        touch_account_library_import_at(&conn, &slot_c.id).unwrap();
        assert!(
            booth_account_by_id(&conn, &slot_c.id)
                .unwrap()
                .unwrap()
                .last_library_import_at
                .is_some()
        );
    }

    #[test]
    fn purchases_status_uses_default_account_completion_when_builtin_browser_is_on() {
        let (_dir, mut conn) = test_db();
        db::update_settings(
            &conn,
            &crate::model::SettingsPatch {
                builtin_browser: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!purchases::status(&conn, false).unwrap().complete);
        purchases::finish_walk_for_account(&conn, DEFAULT_ACCOUNT_ID, true).unwrap();
        assert!(purchases::status(&conn, false).unwrap().complete);

        let slot_b = create_booth_account(&mut conn, "サブ", Some("teal")).unwrap();
        set_default_booth_account(&mut conn, &slot_b.id).unwrap();
        assert!(!purchases::status(&conn, false).unwrap().complete);
    }

    #[test]
    fn authoritative_import_with_skipped_items_keeps_existing_ownership_and_warns() {
        let (_dir, mut conn) = test_db();
        let slot_b = create_booth_account(&mut conn, "サブ", Some("green")).unwrap();
        // Initial non-authoritative import establishes ownership on slot_b without marking complete.
        let initial = json!({
            "products": [{
                "boothId": "7401",
                "title": "既存所有商品",
                "downloads": [{"variation": "", "filename": "keep_me.zip", "downloadableId": "740101"}]
            }]
        })
        .to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &initial,
            false,
            ImportOrigin::BuiltinAccount(&slot_b.id),
        )
        .unwrap();
        assert!(!account_library_walk_complete(&conn, &slot_b.id).unwrap());

        // Authoritative import that contains a malformed/skipped item must NOT wipe 7401 or mark complete.
        let partial_with_skip = json!({
            "products": [
                {
                    "boothId": "7402",
                    "title": "新着商品",
                    "downloads": [{"variation": "", "filename": "new.zip", "downloadableId": "740201"}]
                },
                {
                    "title": "ID欠損の壊れた商品"
                }
            ]
        })
        .to_string();
        let report = db::import_export_json_for_origin(
            &mut conn,
            &partial_with_skip,
            true,
            ImportOrigin::BuiltinAccount(&slot_b.id),
        )
        .unwrap();
        assert_eq!(report.skipped, 1);
        assert!(
            report
                .warnings
                .iter()
                .any(|w| w
                    .contains("一部の商品を読み取れなかったため、既存の所有情報は維持しました")),
            "expected Japanese warning when authoritative import had skipped items"
        );
        assert!(
            !account_library_walk_complete(&conn, &slot_b.id).unwrap(),
            "library_walk_complete must remain false when items were skipped"
        );
        let owned = known_library_files_for_account(&conn, &slot_b.id).unwrap();
        assert!(
            owned.contains_key("7401"),
            "existing owned product must not be wiped"
        );
        assert!(
            owned.contains_key("7402"),
            "valid product from the walk should still be added"
        );
    }

    #[test]
    fn placeholder_filename_canonicalizes_and_prunes_across_account_extension_and_download() {
        let (dir, mut conn) = test_db();
        // First import records real filename for downloadable_id 750101.
        let real_export = json!({
            "products": [{
                "boothId": "7501",
                "title": "正規化テスト",
                "downloads": [{"variation": "標準", "filename": "real_dress.zip", "downloadableId": "750101"}]
            }]
        })
        .to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &real_export,
            true,
            ImportOrigin::BuiltinAccount(DEFAULT_ACCOUNT_ID),
        )
        .unwrap();

        // Later extension import arrives with numeric placeholder "750101" for the same downloadable_id.
        let placeholder_export = json!({
            "products": [{
                "boothId": "7501",
                "title": "正規化テスト",
                "downloads": [{"variation": "標準", "filename": "750101", "downloadableId": "750101"}]
            }]
        })
        .to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &placeholder_export,
            true,
            ImportOrigin::Extension,
        )
        .unwrap();
        let ext_names: Vec<String> = conn
            .prepare("SELECT filename FROM extension_current_files WHERE booth_id = '7501'")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(ext_names, vec!["real_dress.zip".to_string()]);

        // Reverse order: placeholder arrives first on 7502, then non-authoritative import brings real filename.
        let ph_first = json!({
            "products": [{
                "boothId": "7502",
                "title": "後から実名",
                "downloads": [{"variation": "", "filename": "750201", "downloadableId": "750201"}]
            }]
        })
        .to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &ph_first,
            false,
            ImportOrigin::BuiltinAccount(DEFAULT_ACCOUNT_ID),
        )
        .unwrap();
        db::import_export_json_for_origin(&mut conn, &ph_first, false, ImportOrigin::Extension)
            .unwrap();

        let real_later = json!({
            "products": [{
                "boothId": "7502",
                "title": "後から実名",
                "downloads": [{"variation": "", "filename": "late_real.zip", "downloadableId": "750201"}]
            }]
        })
        .to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &real_later,
            false,
            ImportOrigin::BuiltinAccount(DEFAULT_ACCOUNT_ID),
        )
        .unwrap();
        db::import_export_json_for_origin(&mut conn, &real_later, false, ImportOrigin::Extension)
            .unwrap();

        let acc_names: Vec<String> = conn
            .prepare("SELECT filename FROM booth_account_files WHERE booth_id = '7502'")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(acc_names, vec!["late_real.zip".to_string()]);
        let ext_names_2: Vec<String> = conn
            .prepare("SELECT filename FROM extension_current_files WHERE booth_id = '7502'")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(ext_names_2, vec!["late_real.zip".to_string()]);

        // Even if a stale placeholder coexists with a single real filename across tables,
        // resolve_download_filename_for_id & record_extension_download accept the real name and clean up placeholder.
        conn.execute(
            "INSERT OR REPLACE INTO extension_current_files (booth_id, variation, filename, downloadable_id, seen_at)
             VALUES ('7502', '', '750201', '750201', '2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
        assert_eq!(
            resolve_download_filename_for_id(&conn, "7502", "", "750201").unwrap(),
            Some("late_real.zip".to_string())
        );
        let placed = dir.path().join("7502").join("late_real.zip");
        std::fs::create_dir_all(placed.parent().unwrap()).unwrap();
        std::fs::write(&placed, b"content").unwrap();
        db::record_extension_download(&conn, "7502", "", &placed, Some(7), Some("750201")).unwrap();
        let ext_after: Vec<String> = conn
            .prepare("SELECT filename FROM extension_current_files WHERE booth_id = '7502'")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(ext_after, vec!["late_real.zip".to_string()]);

        // Two distinct real filenames for the same downloadable_id must still be rejected.
        conn.execute(
            "INSERT OR REPLACE INTO extension_current_files (booth_id, variation, filename, downloadable_id, seen_at)
             VALUES ('7502', '', 'ambiguous_other.zip', '750201', '2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
        assert_eq!(
            resolve_download_filename_for_id(&conn, "7502", "", "750201").unwrap(),
            None
        );
    }

    #[test]
    fn reset_and_delete_account_sync_asset_watch_without_recording_author_updates() {
        let (_dir, mut conn) = test_db();
        let slot_b = create_booth_account(&mut conn, "サブ", Some("green")).unwrap();

        // Seed product 7600 with baseline file, then add A's new file and B's new file.
        let base_a = json!({
            "products": [{
                "boothId": "7600",
                "title": "アカウント削除更新同期テスト",
                "downloads": [{"variation": "", "filename": "base.zip", "downloadableId": "760001"}]
            }]
        })
        .to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &base_a,
            true,
            ImportOrigin::BuiltinAccount(DEFAULT_ACCOUNT_ID),
        )
        .unwrap();

        let update_a = json!({
            "products": [{
                "boothId": "7600",
                "title": "アカウント削除更新同期テスト",
                "downloads": [
                    {"variation": "", "filename": "base.zip", "downloadableId": "760001"},
                    {"variation": "", "filename": "a_only.zip", "downloadableId": "760002"}
                ]
            }]
        })
        .to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &update_a,
            true,
            ImportOrigin::BuiltinAccount(DEFAULT_ACCOUNT_ID),
        )
        .unwrap();

        let update_b = json!({
            "products": [{
                "boothId": "7600",
                "title": "アカウント削除更新同期テスト",
                "downloads": [{"variation": "", "filename": "b_only.zip", "downloadableId": "760003"}]
            }]
        })
        .to_string();
        db::import_export_json_for_origin(
            &mut conn,
            &update_b,
            true,
            ImportOrigin::BuiltinAccount(&slot_b.id),
        )
        .unwrap();

        let history_before = crate::asset_updates::history(&conn).unwrap().len();
        let watches_before = crate::asset_updates::file_watches(&conn).unwrap();
        let w_before = watches_before.get("7600").unwrap();
        assert!(w_before.new_files.contains("760002"));
        assert!(w_before.new_files.contains("760003"));

        // Reset Account A: A's keys leave current_files & new_files; B's key stays; NO new history entry!
        reset_booth_account_session_data(&mut conn, DEFAULT_ACCOUNT_ID).unwrap();
        let history_after_reset = crate::asset_updates::history(&conn).unwrap().len();
        assert_eq!(
            history_after_reset, history_before,
            "resetting an account must not create false author-update history"
        );
        let watches_after_reset = crate::asset_updates::file_watches(&conn).unwrap();
        let w_reset = watches_after_reset.get("7600").unwrap();
        assert_eq!(
            w_reset.current_files.as_ref().unwrap(),
            &HashSet::from(["760003".to_string()])
        );
        assert_eq!(w_reset.new_files, HashSet::from(["760003".to_string()]));

        // Delete Account B: remaining union is empty -> current_files=[], new_files=[], history_library_files=[], NO new history!
        delete_booth_account(&mut conn, &slot_b.id).unwrap();
        let history_after_delete = crate::asset_updates::history(&conn).unwrap().len();
        assert_eq!(
            history_after_delete, history_before,
            "deleting an account must not create false author-update history"
        );
        let watches_after_delete = crate::asset_updates::file_watches(&conn).unwrap();
        let w_delete = watches_after_delete.get("7600").unwrap();
        assert!(w_delete.current_files.as_ref().unwrap().is_empty());
        assert!(w_delete.new_files.is_empty());
        let raw_hist_lib: String = conn
            .query_row(
                "SELECT history_library_files FROM asset_watch WHERE booth_id = '7600'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(raw_hist_lib, "[]");
    }
}
