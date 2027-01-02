//! The compatibility table: avatars, base bodies, merging, the seed, and the catalog.
use super::*;

#[cfg(feature = "uno-host")]
mod desktop;
#[cfg(feature = "uno-host")]
pub(crate) use desktop::{avatar_review, change_body_membership, change_reviewed_avatar};

pub(crate) fn knowledge(connection: &Connection) -> Result<Knowledge, String> {
    Ok(Knowledge {
        avatars: load_avatars(connection)?,
        base_bodies: load_bases(connection)?,
    })
}

pub(crate) fn save_avatar(
    connection: &mut Connection,
    input: &AvatarInput,
) -> Result<String, String> {
    let display = input.display_name.trim();
    if display.is_empty() || display.chars().count() > 80 {
        return Err("表示名は1〜80文字にしてください".into());
    }
    let aliases = clean_aliases(&input.aliases, display);
    let notes: String = input.notes.chars().take(400).collect();
    let base = normalize_base(connection, input.base_body.as_deref())?;
    let requested = input
        .id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let id = if let Some(id) = requested {
        if !valid_id(id) {
            return Err("IDは英小文字、数字、_、- で64文字以内にしてください".into());
        }
        if id.starts_with("owned-") && !avatar_exists(connection, id)? {
            return Err("このIDは自動作成用に予約されています".into());
        }
        id.to_string()
    } else {
        generate_id(connection, display)?
    };
    let builtin = avatar_by_id(connection, &id)?
        .map(|avatar| avatar.is_builtin)
        .unwrap_or(false);
    connection
        .execute(
            "INSERT INTO avatars (id, display_name, base_body, aliases_json, is_builtin, notes)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(id) DO UPDATE SET
               display_name = excluded.display_name,
               base_body = excluded.base_body,
               aliases_json = excluded.aliases_json,
               notes = excluded.notes",
            params![id, display, base, to_json(&aliases)?, builtin, notes],
        )
        .sql()?;
    reresolve_after_edit(connection)?;
    Ok(id)
}

pub(crate) fn set_avatar_hero_path(
    connection: &Connection,
    id: &str,
    path: Option<&str>,
) -> Result<(), String> {
    let rows = connection
        .execute(
            "UPDATE avatars SET hero_image_path = ?1 WHERE id = ?2",
            params![path, id],
        )
        .sql()?;
    if rows == 0 {
        return Err("アバターが見つかりません".into());
    }
    Ok(())
}

pub(crate) fn avatar_hero_paths(connection: &Connection) -> Result<Vec<String>, String> {
    let mut statement = connection
        .prepare("SELECT hero_image_path FROM avatars WHERE hero_image_path IS NOT NULL")
        .sql()?;
    let rows = statement.query_map([], |row| row.get(0)).sql()?;
    rows.collect::<Result<Vec<_>, _>>().sql()
}

/// The links go before the re-resolve, so the log has to start before they do.
pub(crate) fn delete_avatar(connection: &mut Connection, id: &str) -> Result<(), String> {
    let mut run = ClassificationRun::new(KIND_EDIT, CLASSIFIER_CATALOG);
    observe_all(connection, &mut run, |connection| {
        let tx = connection.transaction().sql()?;
        delete_avatar_in(&tx, id)?;
        reresolve_products_in(&tx)?;
        tx.commit().sql()
    })
}

fn delete_avatar_in(connection: &rusqlite::Transaction<'_>, id: &str) -> Result<(), String> {
    let avatar = avatar_by_id(connection, id)?.ok_or("アバターが見つかりません")?;
    if avatar.is_builtin {
        return Err("初期データのアバターは削除できません".into());
    }
    connection
        .execute(
            "DELETE FROM product_avatars WHERE avatar_id = ?1",
            params![id],
        )
        .sql()?;
    connection
        .execute("DELETE FROM avatars WHERE id = ?1", params![id])
        .sql()?;
    super::settings::remove_sidebar_avatar(connection, id)?;
    Ok(())
}

pub(crate) fn save_base_body(
    connection: &Connection,
    input: &BaseBodyInput,
) -> Result<String, String> {
    let display = input.display_name.trim();
    if display.is_empty() || display.chars().count() > 80 {
        return Err("素体名は1〜80文字にしてください".into());
    }
    let note: String = input.note.chars().take(400).collect();
    let requested = input
        .id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let id = if let Some(id) = requested {
        if !valid_id(id) {
            return Err("IDは英小文字、数字、_、- で64文字以内にしてください".into());
        }
        id.to_string()
    } else {
        generate_id(connection, display)?
    };
    connection
        .execute(
            "INSERT INTO base_bodies (id, display_name, note) VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET display_name = excluded.display_name, note = excluded.note",
            params![id, display, note],
        )
        .sql()?;
    Ok(id)
}

pub(crate) fn delete_base_body(connection: &Connection, id: &str) -> Result<(), String> {
    connection
        .execute(
            "UPDATE avatars SET base_body = NULL WHERE base_body = ?1",
            params![id],
        )
        .sql()?;
    let rows = connection
        .execute("DELETE FROM base_bodies WHERE id = ?1", params![id])
        .sql()?;
    if rows == 0 {
        return Err("素体が見つかりません".into());
    }
    Ok(())
}

/// Links move before the re-resolve, so the log has to start before they do.
pub(crate) fn merge_avatars(
    connection: &mut Connection,
    from_id: &str,
    into_id: &str,
) -> Result<(), String> {
    let mut run = ClassificationRun::new(KIND_EDIT, CLASSIFIER_CATALOG);
    observe_all(connection, &mut run, |connection| {
        let tx = connection.transaction().sql()?;
        merge_avatars_in(&tx, from_id, into_id)?;
        reresolve_products_in(&tx)?;
        tx.commit().sql()
    })
}

fn merged_aliases(source: &Avatar, target: &Avatar) -> Vec<String> {
    let mut aliases = target.aliases.clone();
    for alias in std::iter::once(&source.display_name).chain(&source.aliases) {
        if alias != &target.display_name && !aliases.contains(alias) {
            aliases.push(alias.clone());
        }
    }
    aliases
}

fn merge_avatars_in(
    tx: &rusqlite::Transaction<'_>,
    from_id: &str,
    into_id: &str,
) -> Result<(), String> {
    if from_id == into_id {
        return Err("同じアバターには統合できません".into());
    }
    let source = avatar_by_id(tx, from_id)?.ok_or("統合元のアバターが見つかりません")?;
    let target = avatar_by_id(tx, into_id)?.ok_or("統合先のアバターが見つかりません")?;
    if source.is_builtin {
        return Err("初期データのアバターは統合で消せません。別名を編集してください".into());
    }
    let mut aliases = merged_aliases(&source, &target);
    aliases.truncate(32);
    tx.execute(
        "UPDATE avatars SET aliases_json = ?1 WHERE id = ?2",
        params![to_json(&aliases)?, into_id],
    )
    .sql()?;
    let mut statement = tx
        .prepare(
            "SELECT l.product_id FROM product_avatars l
             JOIN products p ON p.booth_id = l.product_id
             WHERE l.avatar_id = ?1 AND p.links_locked = 1",
        )
        .sql()?;
    let locked: Vec<String> = statement
        .query_map(params![from_id], |row| row.get(0))
        .sql()?
        .collect::<Result<Vec<_>, _>>()
        .sql()?;
    drop(statement);
    tx.execute(
        "DELETE FROM product_avatars WHERE avatar_id = ?1",
        params![from_id],
    )
    .sql()?;
    for product_id in locked {
        tx.execute(
            "INSERT OR IGNORE INTO product_avatars (product_id, avatar_id, source) VALUES (?1, ?2, 'manual')",
            params![product_id, into_id],
        )
        .sql()?;
    }
    crate::purchased_editions::merge_avatar(tx, from_id, into_id)?;
    super::unity_projects::merge_unity_project_avatar(tx, from_id, into_id)?;
    super::settings::merge_sidebar_avatar(tx, from_id, into_id)?;
    tx.execute("DELETE FROM avatars WHERE id = ?1", params![from_id])
        .sql()?;
    Ok(())
}

pub(crate) fn restore_seed(connection: &mut Connection) -> Result<u32, String> {
    let merged = libmanor_domain::knowledge::merge_seed(connection, &seed_file()?, 0)?;
    reapply_catalog(connection)?;
    Ok(merged.inserted + merged.filled)
}

pub(super) fn seed_file() -> Result<SeedFile, String> {
    serde_json::from_str(include_str!("../../knowledge/seed.json"))
        .map_err(|err| format!("初期データを読めません: {err}"))
}

pub(super) fn merge_catalog(connection: &Connection) -> Result<u32, String> {
    libmanor_domain::knowledge::merge_catalog(connection, &crate::catalog::bundled()?)
}

pub(crate) fn install_catalog(
    connection: &mut Connection,
    parsed: &crate::catalog::ParsedCatalog,
) -> Result<CatalogRefresh, String> {
    let (added, upstream) =
        libmanor_domain::knowledge::refresh_catalog(connection, parsed, &tokyo_date())?;
    let mut run = ClassificationRun::new(KIND_CATALOG, CLASSIFIER_CATALOG);
    observe_all(connection, &mut run, |connection| {
        settle_dictionary(connection)?;
        reresolve_products(connection)
    })?;
    Ok(CatalogRefresh {
        added,
        total: parsed.entries.len() as u32,
        upstream_updated: upstream,
    })
}
