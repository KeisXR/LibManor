//! Persistent, per-product observations and the v15 upgrade from a single
//! settings value. The desktop host supplies fetched data and controls consent.
use crate::storage::{set_setting, setting};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// The switches for the whole feature: one small settings row. The per-product observations are
/// rows of `asset_watch`, so a check writes the one product it looked at.
pub const STATE_KEY: &str = "asset_update_state_v2";
/// Until DB version 15 everything was one JSON value under this key. With every product as a
/// target it grew to megabytes and was rewritten for each product checked.
pub const LEGACY_KEY: &str = "asset_update_watch_v1";
pub const HISTORY_LIMIT: usize = 200;

/// `baseline` and `latest` are JSON snapshots (a digest of the description and the free file
/// list). The file columns are JSON arrays. Local state, outside the sync export.
pub const TABLES: &str = "
CREATE TABLE IF NOT EXISTS asset_watch (
    booth_id TEXT PRIMARY KEY REFERENCES products(booth_id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL DEFAULT 1,
    generation INTEGER NOT NULL DEFAULT 0,
    attempted_at INTEGER,
    checked_at TEXT,
    error TEXT,
    baseline TEXT,
    latest TEXT,
    new_files TEXT NOT NULL DEFAULT '[]',
    current_files TEXT,
    history_library_files TEXT
);
CREATE TABLE IF NOT EXISTS asset_watch_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    booth_id TEXT NOT NULL,
    detected_at TEXT NOT NULL,
    source TEXT NOT NULL,
    description_changed INTEGER NOT NULL,
    removed TEXT NOT NULL,
    added TEXT NOT NULL
);
";

pub const READ_ERROR: &str = "更新確認の設定を読めません";
pub const WRITE_ERROR: &str = "更新確認の設定を保存できません";

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Meta {
    #[serde(default)]
    pub automatic: bool,
    #[serde(default)]
    pub all_products: bool,
    #[serde(default)]
    pub retry_after: Option<i64>,
    #[serde(default)]
    pub generation: u64,
}
#[derive(Clone)]
pub struct Row {
    pub booth_id: String,
    pub enabled: bool,
    pub generation: u64,
    pub attempted_at: Option<i64>,
    pub checked_at: Option<String>,
    pub error: Option<String>,
    pub baseline: Option<Snapshot>,
    pub latest: Option<Snapshot>,
    pub new_files: Vec<String>,
    pub current_files: Option<Vec<String>>,
    pub history_library_files: Option<Vec<UpdateFile>>,
}
#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateFile {
    pub downloadable_id: Option<String>,
    pub variation: String,
    pub filename: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateRecord {
    pub booth_id: String,
    pub detected_at: String,
    pub source: String,
    pub description_changed: bool,
    pub removed: Vec<UpdateFile>,
    pub added: Vec<UpdateFile>,
}

pub fn update_file(id: &str, variation: &str, filename: &str) -> UpdateFile {
    UpdateFile {
        downloadable_id: ((1..=12).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit()))
            .then(|| id.to_owned()),
        variation: variation.to_owned(),
        filename: filename.to_owned(),
    }
}

pub fn to_json<T: Serialize>(value: &T) -> Result<String, String> {
    serde_json::to_string(value).map_err(|_| WRITE_ERROR.to_string())
}

pub fn record_delta(
    c: &Connection,
    booth_id: &str,
    source: &str,
    before: &[UpdateFile],
    after: &[UpdateFile],
    description_changed: bool,
) -> Result<bool, String> {
    let mut removed: Vec<_> = before
        .iter()
        .filter(|f| !after.contains(f))
        .cloned()
        .collect();
    let mut added: Vec<_> = after
        .iter()
        .filter(|f| !before.contains(f))
        .cloned()
        .collect();
    if removed.is_empty() && added.is_empty() && !description_changed {
        return Ok(false);
    }
    removed.sort();
    removed.dedup();
    added.sort();
    added.dedup();
    push_history(
        c,
        &UpdateRecord {
            booth_id: booth_id.to_owned(),
            detected_at: crate::model::now_iso(),
            source: source.to_owned(),
            description_changed,
            removed,
            added,
        },
    )?;
    Ok(true)
}

/// Keeps the newest `HISTORY_LIMIT` records.
pub fn push_history(c: &Connection, record: &UpdateRecord) -> Result<(), String> {
    c.execute(
        "INSERT INTO asset_watch_history (booth_id, detected_at, source, description_changed, removed, added)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            record.booth_id,
            record.detected_at,
            record.source,
            record.description_changed,
            to_json(&record.removed)?,
            to_json(&record.added)?,
        ],
    )
    .map_err(|_| WRITE_ERROR.to_string())?;
    c.execute(
        "DELETE FROM asset_watch_history WHERE id <= (
             SELECT id FROM asset_watch_history ORDER BY id DESC LIMIT 1 OFFSET ?1
         )",
        params![HISTORY_LIMIT as i64],
    )
    .map_err(|_| WRITE_ERROR.to_string())?;
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    // A digest, not the text: the description is only compared with the one before. Empty for
    // adult or unknown-age items. No tags, URL, cookies, prices, popularity, or signed links.
    pub description_digest: String,
    pub files: Vec<(String, String, String)>,
}

/// A stable digest of the compared description (FNV-1a, 64 bit). It must give the same value in
/// every version of the app, because stored baselines are compared with later observations.
pub fn description_digest(text: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

pub fn load_meta(c: &Connection) -> Result<Meta, String> {
    match setting(c, STATE_KEY)? {
        Some(raw) => serde_json::from_str(&raw).map_err(|_| READ_ERROR.to_string()),
        None => Ok(Meta::default()),
    }
}
pub fn save_meta(c: &Connection, meta: &Meta) -> Result<(), String> {
    set_setting(c, STATE_KEY, &to_json(meta)?)
}

const ROW_COLUMNS: &str = "booth_id, enabled, generation, attempted_at, checked_at, error, baseline, latest, new_files, current_files, history_library_files";

/// A JSON column. A value that cannot be read counts as absent; the next check writes it again.
pub fn json_column<T: serde::de::DeserializeOwned>(raw: Option<String>) -> Option<T> {
    raw.and_then(|raw| serde_json::from_str(&raw).ok())
}

/// Compare a product's exact editions with the last known distribution.
/// Missing or empty observations do not prove that a file was withdrawn.
/// Keep every recorded owner ID in the comparison, never in the reply.
pub fn previous_editions(c: &Connection, id: &str) -> Result<HashSet<(String, String)>, String> {
    let raw = c
        .query_row(
            "SELECT current_files FROM asset_watch WHERE booth_id=?1",
            [id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
        .map_err(|_| READ_ERROR.to_string())?
        .flatten();
    let current: HashSet<String> = json_column(raw).unwrap_or_default();
    let mut previous = HashSet::new();
    if !current.iter().any(|key| !key.trim().is_empty()) {
        return Ok(previous);
    }
    let mut query = c
        .prepare(
            "SELECT f.variation, f.filename, f.downloadable_id, json_group_array(a.downloadable_id)
         FROM product_files f LEFT JOIN booth_account_files a
           ON a.booth_id=f.booth_id AND a.variation=f.variation AND a.filename=f.filename
         WHERE f.booth_id=?1 AND f.downloaded=0 AND COALESCE(f.local_path,'')=''
         GROUP BY f.variation, f.filename, f.downloadable_id",
        )
        .map_err(|_| READ_ERROR.to_string())?;
    let rows = query
        .query_map([id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, String>(3)?,
            ))
        })
        .map_err(|_| READ_ERROR.to_string())?;
    for row in rows {
        let (variation, filename, download, owners) = row.map_err(|_| READ_ERROR.to_string())?;
        let owners: Vec<Option<String>> =
            serde_json::from_str(&owners).map_err(|_| READ_ERROR.to_string())?;
        if !crate::view::file_matches_set(&current, download.as_deref(), &filename)
            && !owners
                .iter()
                .flatten()
                .any(|owner| current.contains(owner.trim()))
        {
            previous.insert((variation, filename));
        }
    }
    Ok(previous)
}

fn read_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Row> {
    Ok(Row {
        booth_id: r.get(0)?,
        enabled: r.get(1)?,
        generation: r.get::<_, i64>(2)?.max(0) as u64,
        attempted_at: r.get(3)?,
        checked_at: r.get(4)?,
        error: r.get(5)?,
        baseline: json_column(r.get(6)?),
        latest: json_column(r.get(7)?),
        new_files: json_column(r.get(8)?).unwrap_or_default(),
        current_files: json_column(r.get(9)?),
        history_library_files: json_column(r.get(10)?),
    })
}
/// The rows that were written, oldest first.
pub fn stored_rows(c: &Connection) -> Result<Vec<Row>, String> {
    let mut q = c
        .prepare(&format!(
            "SELECT {ROW_COLUMNS} FROM asset_watch ORDER BY rowid"
        ))
        .map_err(|_| READ_ERROR.to_string())?;
    let rows = q
        .query_map([], read_row)
        .map_err(|_| READ_ERROR.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|_| READ_ERROR.to_string())
}
pub fn stored_row(c: &Connection, id: &str) -> Result<Option<Row>, String> {
    c.query_row(
        &format!("SELECT {ROW_COLUMNS} FROM asset_watch WHERE booth_id = ?1"),
        [id],
        read_row,
    )
    .optional()
    .map_err(|_| READ_ERROR.to_string())
}

pub fn save_row(c: &Connection, row: &Row) -> Result<(), String> {
    let optional = |value: &Option<Snapshot>| value.as_ref().map(to_json).transpose();
    c.execute(
        "INSERT INTO asset_watch (booth_id, enabled, generation, attempted_at, checked_at, error, baseline, latest, new_files, current_files, history_library_files)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(booth_id) DO UPDATE SET
             enabled = excluded.enabled,
             generation = excluded.generation,
             attempted_at = excluded.attempted_at,
             checked_at = excluded.checked_at,
             error = excluded.error,
             baseline = excluded.baseline,
             latest = excluded.latest,
             new_files = excluded.new_files,
             current_files = excluded.current_files,
             history_library_files = excluded.history_library_files",
        params![
            row.booth_id,
            row.enabled,
            row.generation as i64,
            row.attempted_at,
            row.checked_at,
            row.error,
            optional(&row.baseline)?,
            optional(&row.latest)?,
            to_json(&row.new_files)?,
            row.current_files.as_ref().map(to_json).transpose()?,
            row.history_library_files.as_ref().map(to_json).transpose()?,
        ],
    )
    .map_err(|_| WRITE_ERROR.to_string())?;
    Ok(())
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct LegacyWatch {
    automatic: bool,
    all_products: bool,
    retry_after: Option<i64>,
    generation: u64,
    rows: Vec<LegacyRow>,
    history: Vec<UpdateRecord>,
}
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct LegacyRow {
    booth_id: String,
    enabled: bool,
    generation: u64,
    attempted_at: Option<i64>,
    checked_at: Option<String>,
    error: Option<String>,
    baseline: Option<LegacySnapshot>,
    latest: Option<LegacySnapshot>,
    new_files: Vec<String>,
    current_files: Option<Vec<String>>,
    history_library_files: Option<Vec<UpdateFile>>,
}
#[derive(Deserialize)]
struct LegacySnapshot {
    description: String,
    files: Vec<(String, String, String)>,
}

/// Moves the single JSON value of older versions into the tables (DB version 15). The stored
/// descriptions become digests of the same text, so a baseline still matches an unchanged page.
/// A value that cannot be read is left where it is and the feature starts empty, as a library
/// must still open. Rows of products that are gone are dropped.
pub fn move_legacy_watch(c: &Connection) -> Result<(), String> {
    let Some(raw) = setting(c, LEGACY_KEY)? else {
        return Ok(());
    };
    let Ok(legacy) = serde_json::from_str::<LegacyWatch>(&raw) else {
        return Ok(());
    };
    let snapshot = |old: Option<LegacySnapshot>| {
        old.map(|old| Snapshot {
            description_digest: description_digest(&old.description),
            files: old.files,
        })
    };
    for old in legacy.rows {
        let exists: bool = c
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM products WHERE booth_id = ?1)",
                [&old.booth_id],
                |r| r.get(0),
            )
            .map_err(|_| READ_ERROR.to_string())?;
        if !exists {
            continue;
        }
        save_row(
            c,
            &Row {
                booth_id: old.booth_id,
                enabled: old.enabled,
                generation: old.generation,
                attempted_at: old.attempted_at,
                checked_at: old.checked_at,
                error: old.error,
                baseline: snapshot(old.baseline),
                latest: snapshot(old.latest),
                new_files: old.new_files,
                current_files: old.current_files,
                history_library_files: old.history_library_files,
            },
        )?;
    }
    for record in &legacy.history {
        push_history(c, record)?;
    }
    save_meta(
        c,
        &Meta {
            automatic: legacy.automatic,
            all_products: legacy.all_products,
            retry_after: legacy.retry_after,
            generation: legacy.generation,
        },
    )?;
    c.execute("DELETE FROM settings WHERE key = ?1", [LEGACY_KEY])
        .map_err(|_| WRITE_ERROR.to_string())?;
    Ok(())
}
