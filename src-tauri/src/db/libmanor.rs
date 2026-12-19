//! VRCLibMan から LibManor へ複製した `library.sqlite` の整合性検査と画像パス変換。
//! `new_root` は確定後の論理パスとして扱い、ディスク上のファイル実在検査は行わない。

use rusqlite::{Connection, Transaction, TransactionBehavior, params};
use serde_json::Value;
use std::ffi::OsStr;
use std::path::{Component, Path, Prefix};

const MIN_USER_VERSION: i64 = 1;
const MAX_USER_VERSION: i64 = super::SCHEMA_VERSION;

const ERR_INVALID_ROOT: &str = "移行元または移行先の保存先が不正です";
const ERR_INTEGRITY: &str = "データベースの整合性を確認できないため、移行を中止しました";
const ERR_UNSUPPORTED_VERSION: &str =
    "対応していないバージョンのライブラリデータベースのため、移行できません";
const ERR_INVALID_PATH: &str = "不正な画像パスが含まれているため、移行を中止しました";
const ERR_BROKEN_ASSET_SET: &str = "アセットセットのデータが壊れているため、移行を中止しました";
const ERR_UPDATE_FAILED: &str = "データベースの更新に失敗したため、移行を中止しました";

/// 複製済み `library.sqlite` の整合性を検査し、旧データフォルダ管理下の画像パスだけを
/// `new_root` 配下へ 1 トランザクションで書き換える。
pub(crate) fn rebase_library_images(
    connection: &mut Connection,
    old_root: &Path,
    new_root: &Path,
) -> Result<(), String> {
    validate_root(old_root)?;
    validate_root(new_root)?;

    let tx = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|_| ERR_UPDATE_FAILED.to_string())?;

    check_integrity(&tx)?;
    check_user_version(&tx)?;
    check_library_tables(&tx)?;

    rebase_column(
        &tx,
        "products",
        "thumbnail_path",
        &old_root.join("thumbs"),
        &new_root.join("thumbs"),
    )?;
    rebase_column(
        &tx,
        "avatars",
        "hero_image_path",
        &old_root.join("hero_images"),
        &new_root.join("hero_images"),
    )?;
    rebase_column(
        &tx,
        "unity_projects",
        "thumbnail_path",
        &old_root.join("project_thumbs"),
        &new_root.join("project_thumbs"),
    )?;
    rebase_asset_set_covers(
        &tx,
        &old_root.join("hero_images").join("sets"),
        &new_root.join("hero_images").join("sets"),
    )?;

    tx.commit().map_err(|_| ERR_UPDATE_FAILED.to_string())
}

fn validate_root(root: &Path) -> Result<(), String> {
    let Some(text) = root.to_str() else {
        return Err(ERR_INVALID_ROOT.to_string());
    };
    if text.is_empty() || text.contains('\0') || !root.is_absolute() {
        return Err(ERR_INVALID_ROOT.to_string());
    }
    if has_dangerous_component(root) {
        return Err(ERR_INVALID_ROOT.to_string());
    }
    Ok(())
}

fn check_integrity(tx: &Transaction<'_>) -> Result<(), String> {
    let outcome: String = tx
        .query_row("PRAGMA integrity_check(1)", [], |row| row.get(0))
        .map_err(|_| ERR_INTEGRITY.to_string())?;
    if !outcome.eq_ignore_ascii_case("ok") {
        return Err(ERR_INTEGRITY.to_string());
    }
    Ok(())
}

fn check_user_version(tx: &Transaction<'_>) -> Result<i64, String> {
    let version: i64 = tx
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|_| ERR_INTEGRITY.to_string())?;
    if !(MIN_USER_VERSION..=MAX_USER_VERSION).contains(&version) {
        return Err(ERR_UNSUPPORTED_VERSION.to_string());
    }
    Ok(version)
}

fn check_library_tables(tx: &Transaction<'_>) -> Result<(), String> {
    let has_core_table: bool = tx
        .query_row(
            "SELECT count(*) = 3 FROM sqlite_master
                WHERE type = 'table' AND name IN ('products', 'avatars', 'settings')",
            [],
            |row| row.get(0),
        )
        .map_err(|_| ERR_INTEGRITY.to_string())?;
    if !has_core_table {
        return Err(ERR_INTEGRITY.to_string());
    }
    Ok(())
}

fn table_exists(tx: &Transaction<'_>, table: &str) -> Result<bool, String> {
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        [table],
        |row| row.get(0),
    )
    .map_err(|_| ERR_INTEGRITY.to_string())
}

fn table_has_columns(tx: &Transaction<'_>, table: &str, required: &[&str]) -> Result<bool, String> {
    if !table_exists(tx, table)? {
        return Ok(false);
    }
    let sql = format!("PRAGMA table_info({table})");
    let mut statement = tx.prepare(&sql).map_err(|_| ERR_INTEGRITY.to_string())?;
    let columns: Vec<String> = statement
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|_| ERR_INTEGRITY.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| ERR_INTEGRITY.to_string())?;
    Ok(required.iter().all(|needed| {
        columns
            .iter()
            .any(|column| column.eq_ignore_ascii_case(needed))
    }))
}

fn rebase_column(
    tx: &Transaction<'_>,
    table: &str,
    column: &str,
    old_managed: &Path,
    new_managed: &Path,
) -> Result<(), String> {
    if !table_has_columns(tx, table, &[column])? {
        return Ok(());
    }
    let select_sql = format!("SELECT rowid, {column} FROM {table} WHERE {column} IS NOT NULL");
    let mut updates = Vec::new();
    {
        let mut select = tx
            .prepare(&select_sql)
            .map_err(|_| ERR_INTEGRITY.to_string())?;
        let mut rows = select.query([]).map_err(|_| ERR_INTEGRITY.to_string())?;
        while let Some(row) = rows.next().map_err(|_| ERR_INTEGRITY.to_string())? {
            let rowid: i64 = row.get(0).map_err(|_| ERR_INTEGRITY.to_string())?;
            let current: String = row.get(1).map_err(|_| ERR_INTEGRITY.to_string())?;
            if let Some(rebased) = rebase_managed_path(&current, old_managed, new_managed)? {
                updates.push((rowid, rebased));
            }
        }
    }
    if updates.is_empty() {
        return Ok(());
    }
    let update_sql = format!("UPDATE {table} SET {column} = ?1 WHERE rowid = ?2");
    let mut update = tx
        .prepare(&update_sql)
        .map_err(|_| ERR_UPDATE_FAILED.to_string())?;
    for (rowid, rebased) in updates {
        update
            .execute(params![rebased, rowid])
            .map_err(|_| ERR_UPDATE_FAILED.to_string())?;
    }
    Ok(())
}

fn rebase_asset_set_covers(
    tx: &Transaction<'_>,
    old_sets_dir: &Path,
    new_sets_dir: &Path,
) -> Result<(), String> {
    if !table_has_columns(tx, "settings", &["key", "value"])? {
        return Ok(());
    }
    let mut updates = Vec::new();
    {
        let mut select = tx
            .prepare("SELECT rowid, value FROM settings WHERE key GLOB 'asset-set.v1:*'")
            .map_err(|_| ERR_INTEGRITY.to_string())?;
        let mut rows = select.query([]).map_err(|_| ERR_INTEGRITY.to_string())?;
        while let Some(row) = rows.next().map_err(|_| ERR_INTEGRITY.to_string())? {
            let rowid: i64 = row.get(0).map_err(|_| ERR_INTEGRITY.to_string())?;
            let raw: String = row.get(1).map_err(|_| ERR_BROKEN_ASSET_SET.to_string())?;
            if let Some(updated_json) = rebase_asset_set_json(&raw, old_sets_dir, new_sets_dir)? {
                updates.push((rowid, updated_json));
            }
        }
    }
    if updates.is_empty() {
        return Ok(());
    }
    let mut update = tx
        .prepare("UPDATE settings SET value = ?1 WHERE rowid = ?2")
        .map_err(|_| ERR_UPDATE_FAILED.to_string())?;
    for (rowid, updated_json) in updates {
        update
            .execute(params![updated_json, rowid])
            .map_err(|_| ERR_UPDATE_FAILED.to_string())?;
    }
    Ok(())
}

fn rebase_asset_set_json(
    raw: &str,
    old_sets_dir: &Path,
    new_sets_dir: &Path,
) -> Result<Option<String>, String> {
    let mut value: Value =
        serde_json::from_str(raw).map_err(|_| ERR_BROKEN_ASSET_SET.to_string())?;
    let Some(object) = value.as_object_mut() else {
        return Err(ERR_BROKEN_ASSET_SET.to_string());
    };
    let Some(cover_value) = object.get_mut("coverPath") else {
        return Ok(None);
    };
    let rebased = match cover_value {
        Value::Null => None,
        Value::String(path) => rebase_managed_path(path, old_sets_dir, new_sets_dir)?,
        _ => return Err(ERR_BROKEN_ASSET_SET.to_string()),
    };
    let Some(rebased) = rebased else {
        return Ok(None);
    };
    *cover_value = Value::String(rebased);
    serde_json::to_string(&value)
        .map(Some)
        .map_err(|_| ERR_BROKEN_ASSET_SET.to_string())
}

fn rebase_managed_path(
    raw: &str,
    old_managed: &Path,
    new_managed: &Path,
) -> Result<Option<String>, String> {
    if raw.is_empty() {
        return Ok(None);
    }
    if raw.contains('\0') {
        return Err(ERR_INVALID_PATH.to_string());
    }
    let path = Path::new(raw);
    if has_dangerous_component(path) {
        return Err(ERR_INVALID_PATH.to_string());
    }

    let base_components = clean_components(old_managed);
    let path_components = clean_components(path);
    if path_components.len() <= base_components.len() {
        return Ok(None);
    }
    for (base, candidate) in base_components.iter().zip(path_components.iter()) {
        if !components_equal(base, candidate) {
            return Ok(None);
        }
    }

    let mut rebuilt = new_managed.to_path_buf();
    let mut appended = 0usize;
    for component in &path_components[base_components.len()..] {
        match *component {
            Component::Normal(segment) => {
                rebuilt.push(segment);
                appended += 1;
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(ERR_INVALID_PATH.to_string());
            }
        }
    }
    if appended == 0 {
        return Ok(None);
    }
    let rebased = rebuilt
        .to_str()
        .ok_or_else(|| ERR_INVALID_PATH.to_string())?
        .to_string();
    if rebased == raw {
        return Ok(None);
    }
    Ok(Some(rebased))
}

fn has_dangerous_component(path: &Path) -> bool {
    path.components().any(|component| match component {
        Component::ParentDir => true,
        Component::Normal(segment) => {
            if segment == OsStr::new("..") {
                return true;
            }
            if cfg!(windows)
                && segment
                    .to_str()
                    .is_some_and(|text| text.contains('/') || text.contains('\\'))
            {
                return true;
            }
            false
        }
        _ => false,
    })
}

fn clean_components(path: &Path) -> Vec<Component<'_>> {
    path.components()
        .filter(|component| match *component {
            Component::CurDir => false,
            Component::Normal(segment) => segment != OsStr::new("."),
            _ => true,
        })
        .collect()
}

fn components_equal(left: &Component<'_>, right: &Component<'_>) -> bool {
    match (*left, *right) {
        (Component::RootDir, Component::RootDir) => true,
        (Component::CurDir, Component::CurDir) => true,
        (Component::ParentDir, Component::ParentDir) => true,
        (Component::Normal(a), Component::Normal(b)) => os_str_equal(a, b),
        (Component::Prefix(a), Component::Prefix(b)) => prefixes_equal(a.kind(), b.kind()),
        _ => false,
    }
}

fn os_str_equal(left: &OsStr, right: &OsStr) -> bool {
    if cfg!(windows) {
        os_str_equal_case_insensitive(left, right)
    } else {
        left == right
    }
}

fn os_str_equal_case_insensitive(left: &OsStr, right: &OsStr) -> bool {
    match (left.to_str(), right.to_str()) {
        (Some(a), Some(b)) => {
            if a.is_ascii() && b.is_ascii() {
                a.eq_ignore_ascii_case(b)
            } else {
                a.to_lowercase() == b.to_lowercase()
            }
        }
        _ => left == right,
    }
}

fn prefixes_equal(left: Prefix<'_>, right: Prefix<'_>) -> bool {
    match (left, right) {
        (Prefix::Disk(a) | Prefix::VerbatimDisk(a), Prefix::Disk(b) | Prefix::VerbatimDisk(b)) => {
            a.eq_ignore_ascii_case(&b)
        }
        (
            Prefix::UNC(server_a, share_a) | Prefix::VerbatimUNC(server_a, share_a),
            Prefix::UNC(server_b, share_b) | Prefix::VerbatimUNC(server_b, share_b),
        ) => {
            os_str_equal_case_insensitive(server_a, server_b)
                && os_str_equal_case_insensitive(share_a, share_b)
        }
        (Prefix::Verbatim(a), Prefix::Verbatim(b)) => os_str_equal_case_insensitive(a, b),
        (Prefix::DeviceNS(a), Prefix::DeviceNS(b)) => os_str_equal_case_insensitive(a, b),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Seek, SeekFrom, Write};
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn test_roots() -> (PathBuf, PathBuf, PathBuf) {
        if cfg!(windows) {
            (
                PathBuf::from(r"C:\Users\Test\AppData\Roaming\app.vrclibman.desktop"),
                PathBuf::from(r"C:\Users\Test\AppData\Roaming\app.libmanor.desktop"),
                PathBuf::from(r"C:\Users\Test\AppData\Roaming\app.vrclibman.desktop-old"),
            )
        } else {
            (
                PathBuf::from("/Users/test/Library/Application Support/app.vrclibman.desktop"),
                PathBuf::from("/Users/test/Library/Application Support/app.libmanor.desktop"),
                PathBuf::from("/Users/test/Library/Application Support/app.vrclibman.desktop-old"),
            )
        }
    }

    fn path_string(path: PathBuf) -> String {
        path.to_str().unwrap().to_string()
    }

    fn insert_product(connection: &Connection, booth_id: &str, thumbnail_path: Option<&str>) {
        connection
            .execute(
                "INSERT INTO products (booth_id, title, thumbnail_path, imported_at, updated_at)
                 VALUES (?1, '見本', ?2, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                params![booth_id, thumbnail_path],
            )
            .unwrap();
    }

    fn insert_avatar(connection: &Connection, id: &str, hero_image_path: Option<&str>) {
        connection
            .execute(
                "INSERT INTO avatars (id, display_name, hero_image_path) VALUES (?1, ?1, ?2)",
                params![id, hero_image_path],
            )
            .unwrap();
    }

    fn insert_unity_project(connection: &Connection, id: &str, thumbnail_path: Option<&str>) {
        connection
            .execute(
                "INSERT INTO unity_projects (id, path, thumbnail_path) VALUES (?1, ?2, ?3)",
                params![id, "D:\\ALCOM\\Sample", thumbnail_path],
            )
            .unwrap();
    }

    fn product_thumb(connection: &Connection, booth_id: &str) -> Option<String> {
        connection
            .query_row(
                "SELECT thumbnail_path FROM products WHERE booth_id = ?1",
                [booth_id],
                |row| row.get(0),
            )
            .unwrap()
    }

    fn avatar_hero(connection: &Connection, id: &str) -> Option<String> {
        connection
            .query_row(
                "SELECT hero_image_path FROM avatars WHERE id = ?1",
                [id],
                |row| row.get(0),
            )
            .unwrap()
    }

    fn project_thumb(connection: &Connection, id: &str) -> Option<String> {
        connection
            .query_row(
                "SELECT thumbnail_path FROM unity_projects WHERE id = ?1",
                [id],
                |row| row.get(0),
            )
            .unwrap()
    }

    fn setting_value(connection: &Connection, key: &str) -> String {
        connection
            .query_row("SELECT value FROM settings WHERE key = ?1", [key], |row| {
                row.get(0)
            })
            .unwrap()
    }

    #[test]
    fn rebases_all_managed_image_targets_in_a_single_transaction_and_preserves_external_data() {
        let mut connection = super::super::open_memory().unwrap();
        let (old_root, new_root, confusing_root) = test_roots();

        let old_thumb = path_string(old_root.join("thumbs").join("99900001.jpg"));
        let new_thumb = path_string(new_root.join("thumbs").join("99900001.jpg"));
        let sibling_thumb = path_string(confusing_root.join("thumbs").join("99900002.jpg"));
        let wrong_dir_thumb = path_string(old_root.join("thumbs_old").join("99900003.jpg"));
        let dotted_thumb_old = path_string(old_root.join("thumbs").join("a..b.png"));
        let dotted_thumb_new = path_string(new_root.join("thumbs").join("a..b.png"));

        insert_product(&connection, "99900001", Some(&old_thumb));
        insert_product(&connection, "99900002", Some(&sibling_thumb));
        insert_product(&connection, "99900003", Some(&wrong_dir_thumb));
        insert_product(&connection, "99900004", None);
        insert_product(&connection, "99900005", Some(&dotted_thumb_old));

        let old_hero = path_string(old_root.join("hero_images").join("test-av-1.png"));
        let new_hero = path_string(new_root.join("hero_images").join("test-av-1.png"));
        let sibling_hero = path_string(confusing_root.join("hero_images").join("test-av-2.png"));
        insert_avatar(&connection, "test-libmanor-av-1", Some(&old_hero));
        insert_avatar(&connection, "test-libmanor-av-2", Some(&sibling_hero));

        let old_proj = path_string(
            old_root
                .join("project_thumbs")
                .join("0000000000000001.webp"),
        );
        let new_proj = path_string(
            new_root
                .join("project_thumbs")
                .join("0000000000000001.webp"),
        );
        let wrong_proj = path_string(old_root.join("thumbs").join("not-project.png"));
        insert_unity_project(&connection, "0000000000000001", Some(&old_proj));
        insert_unity_project(&connection, "0000000000000002", Some(&wrong_proj));

        let old_cover = path_string(old_root.join("hero_images").join("sets").join("winter.png"));
        let new_cover = path_string(new_root.join("hero_images").join("sets").join("winter.png"));
        let set_rebased_raw = serde_json::json!({
            "id": "winter",
            "name": "冬コーデ",
            "coverPath": old_cover,
            "items": ["99900001"]
        })
        .to_string();
        let outside_sets_cover = path_string(old_root.join("hero_images").join("not-in-sets.png"));
        let set_outside_raw = format!(
            "{{  \"id\": \"outside\",  \"coverPath\": {}  }}",
            serde_json::to_string(&outside_sets_cover).unwrap()
        );
        let set_null_raw = r#"{"id":"empty","coverPath":null}"#;
        let set_absent_raw = r#"{"id":"absent","name":"カバーなし"}"#;
        let untouched_library = path_string(old_root.join("thumbs").join("not-a-thumb-setting"));

        for (key, value) in [
            ("asset-set.v1:winter", set_rebased_raw.as_str()),
            ("asset-set.v1:outside", set_outside_raw.as_str()),
            ("asset-set.v1:empty", set_null_raw),
            ("asset-set.v1:absent", set_absent_raw),
            ("asset-set.v2:ignored", "{not json"),
            ("ASSET-SET.V1:upper", "{not json"),
            ("library_folder", untouched_library.as_str()),
        ] {
            connection
                .execute(
                    "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
                    params![key, value],
                )
                .unwrap();
        }

        let commits = Arc::new(AtomicUsize::new(0));
        let counter = commits.clone();
        connection
            .commit_hook(Some(move || {
                counter.fetch_add(1, Ordering::SeqCst);
                false
            }))
            .unwrap();

        rebase_library_images(&mut connection, &old_root, &new_root).unwrap();
        assert_eq!(commits.load(Ordering::SeqCst), 1);

        assert_eq!(
            product_thumb(&connection, "99900001").as_deref(),
            Some(new_thumb.as_str())
        );
        assert_eq!(
            product_thumb(&connection, "99900002").as_deref(),
            Some(sibling_thumb.as_str())
        );
        assert_eq!(
            product_thumb(&connection, "99900003").as_deref(),
            Some(wrong_dir_thumb.as_str())
        );
        assert_eq!(product_thumb(&connection, "99900004"), None);
        assert_eq!(
            product_thumb(&connection, "99900005").as_deref(),
            Some(dotted_thumb_new.as_str())
        );

        assert_eq!(
            avatar_hero(&connection, "test-libmanor-av-1").as_deref(),
            Some(new_hero.as_str())
        );
        assert_eq!(
            avatar_hero(&connection, "test-libmanor-av-2").as_deref(),
            Some(sibling_hero.as_str())
        );

        assert_eq!(
            project_thumb(&connection, "0000000000000001").as_deref(),
            Some(new_proj.as_str())
        );
        assert_eq!(
            project_thumb(&connection, "0000000000000002").as_deref(),
            Some(wrong_proj.as_str())
        );

        let updated_set: Value =
            serde_json::from_str(&setting_value(&connection, "asset-set.v1:winter")).unwrap();
        assert_eq!(updated_set["id"], "winter");
        assert_eq!(updated_set["name"], "冬コーデ");
        assert_eq!(updated_set["coverPath"], new_cover);
        assert_eq!(updated_set["items"], serde_json::json!(["99900001"]));

        assert_eq!(
            setting_value(&connection, "asset-set.v1:outside"),
            set_outside_raw
        );
        assert_eq!(
            setting_value(&connection, "asset-set.v1:empty"),
            set_null_raw
        );
        assert_eq!(
            setting_value(&connection, "asset-set.v1:absent"),
            set_absent_raw
        );
        assert_eq!(
            setting_value(&connection, "asset-set.v2:ignored"),
            "{not json"
        );
        assert_eq!(
            setting_value(&connection, "ASSET-SET.V1:upper"),
            "{not json"
        );
        assert_eq!(
            setting_value(&connection, "library_folder"),
            untouched_library
        );

        // Idempotent when called again.
        rebase_library_images(&mut connection, &old_root, &new_root).unwrap();
        assert_eq!(
            product_thumb(&connection, "99900001").as_deref(),
            Some(new_thumb.as_str())
        );
    }

    #[test]
    fn handles_legacy_schema_versions_without_newer_tables_or_columns() {
        let (old_root, new_root, _) = test_roots();
        let old_thumb = path_string(old_root.join("thumbs").join("100.jpg"));
        let new_thumb = path_string(new_root.join("thumbs").join("100.jpg"));
        let old_hero = path_string(old_root.join("hero_images").join("av.png"));
        let new_hero = path_string(new_root.join("hero_images").join("av.png"));

        // v1: avatars has no hero_image_path and unity_projects does not exist.
        let mut v1 = Connection::open_in_memory().unwrap();
        v1.execute_batch(
            "CREATE TABLE products (booth_id TEXT PRIMARY KEY, thumbnail_path TEXT);
             CREATE TABLE avatars (id TEXT PRIMARY KEY, display_name TEXT NOT NULL);
             CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             PRAGMA user_version = 1;",
        )
        .unwrap();
        v1.execute(
            "INSERT INTO products (booth_id, thumbnail_path) VALUES ('100', ?1)",
            [&old_thumb],
        )
        .unwrap();
        rebase_library_images(&mut v1, &old_root, &new_root).unwrap();
        assert_eq!(
            product_thumb(&v1, "100").as_deref(),
            Some(new_thumb.as_str())
        );

        // v16: unity_projects exists, but thumbnail_path column was added in v17.
        let mut v16 = Connection::open_in_memory().unwrap();
        v16.execute_batch(
            "CREATE TABLE products (booth_id TEXT PRIMARY KEY, thumbnail_path TEXT);
             CREATE TABLE avatars (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, hero_image_path TEXT);
             CREATE TABLE unity_projects (id TEXT PRIMARY KEY, path TEXT NOT NULL);
             CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             PRAGMA user_version = 16;",
        )
        .unwrap();
        v16.execute(
            "INSERT INTO products (booth_id, thumbnail_path) VALUES ('100', ?1)",
            [&old_thumb],
        )
        .unwrap();
        v16.execute(
            "INSERT INTO avatars (id, display_name, hero_image_path) VALUES ('av', 'av', ?1)",
            [&old_hero],
        )
        .unwrap();
        v16.execute(
            "INSERT INTO unity_projects (id, path) VALUES ('p1', 'D:\\ALCOM\\P1')",
            [],
        )
        .unwrap();
        rebase_library_images(&mut v16, &old_root, &new_root).unwrap();
        assert_eq!(
            product_thumb(&v16, "100").as_deref(),
            Some(new_thumb.as_str())
        );
        assert_eq!(avatar_hero(&v16, "av").as_deref(), Some(new_hero.as_str()));
    }

    #[test]
    fn rejects_unsupported_user_versions_and_empty_databases() {
        let (old_root, new_root, _) = test_roots();

        for version in [0i64, -1, 20] {
            let mut connection = Connection::open_in_memory().unwrap();
            connection
                .execute_batch(&format!(
                    "CREATE TABLE products (booth_id TEXT PRIMARY KEY, thumbnail_path TEXT);
                     PRAGMA user_version = {version};"
                ))
                .unwrap();
            let error = rebase_library_images(&mut connection, &old_root, &new_root).unwrap_err();
            assert_eq!(error, ERR_UNSUPPORTED_VERSION);
        }

        let mut empty = Connection::open_in_memory().unwrap();
        empty.execute_batch("PRAGMA user_version = 1;").unwrap();
        let error = rebase_library_images(&mut empty, &old_root, &new_root).unwrap_err();
        assert_eq!(error, ERR_INTEGRITY);
    }

    #[test]
    fn rolls_back_all_changes_on_parent_traversal_or_broken_asset_set_json() {
        let (old_root, new_root, _) = test_roots();
        let old_thumb = path_string(old_root.join("thumbs").join("1001.jpg"));

        // 1. Parent traversal in avatars.hero_image_path rolls back earlier products update.
        let mut conn_traversal = super::super::open_memory().unwrap();
        insert_product(&conn_traversal, "1001", Some(&old_thumb));
        let evil_hero = path_string(old_root.join("hero_images").join("..").join("secret.png"));
        insert_avatar(&conn_traversal, "test-libmanor-evil", Some(&evil_hero));

        let commits = Arc::new(AtomicUsize::new(0));
        let counter = commits.clone();
        conn_traversal
            .commit_hook(Some(move || {
                counter.fetch_add(1, Ordering::SeqCst);
                false
            }))
            .unwrap();

        let error = rebase_library_images(&mut conn_traversal, &old_root, &new_root).unwrap_err();
        assert_eq!(error, ERR_INVALID_PATH);
        assert_eq!(commits.load(Ordering::SeqCst), 0);
        assert!(!error.contains("secret.png"));
        assert!(!error.contains(old_root.to_str().unwrap()));
        assert!(!error.contains(new_root.to_str().unwrap()));
        assert_eq!(
            product_thumb(&conn_traversal, "1001").as_deref(),
            Some(old_thumb.as_str())
        );

        // 2. Broken asset-set JSON rolls back earlier products and valid asset-set updates.
        for bad_json in [
            "{broken-secret",
            "[]",
            "null",
            r#"{"id":"bad","coverPath":123}"#,
        ] {
            let mut conn_json = super::super::open_memory().unwrap();
            insert_product(&conn_json, "1001", Some(&old_thumb));
            let ok_cover = path_string(old_root.join("hero_images").join("sets").join("ok.png"));
            let ok_json = serde_json::json!({ "id": "ok", "coverPath": ok_cover }).to_string();
            conn_json
                .execute(
                    "INSERT INTO settings (key, value) VALUES ('asset-set.v1:ok', ?1), ('asset-set.v1:bad', ?2)",
                    params![ok_json, bad_json],
                )
                .unwrap();

            let error = rebase_library_images(&mut conn_json, &old_root, &new_root).unwrap_err();
            assert_eq!(error, ERR_BROKEN_ASSET_SET);
            assert!(!error.contains("broken-secret"));
            assert_eq!(
                product_thumb(&conn_json, "1001").as_deref(),
                Some(old_thumb.as_str())
            );
            assert_eq!(setting_value(&conn_json, "asset-set.v1:ok"), ok_json);
        }

        // 3. Parent traversal inside asset-set coverPath rolls back everything.
        let mut conn_cover_escape = super::super::open_memory().unwrap();
        insert_product(&conn_cover_escape, "1001", Some(&old_thumb));
        let escape_cover = path_string(
            old_root
                .join("hero_images")
                .join("sets")
                .join("..")
                .join("..")
                .join("library.sqlite"),
        );
        let escape_json = serde_json::json!({ "id": "esc", "coverPath": escape_cover }).to_string();
        conn_cover_escape
            .execute(
                "INSERT INTO settings (key, value) VALUES ('asset-set.v1:esc', ?1)",
                [&escape_json],
            )
            .unwrap();

        let error =
            rebase_library_images(&mut conn_cover_escape, &old_root, &new_root).unwrap_err();
        assert_eq!(error, ERR_INVALID_PATH);
        assert!(!error.contains("library.sqlite"));
        assert_eq!(
            product_thumb(&conn_cover_escape, "1001").as_deref(),
            Some(old_thumb.as_str())
        );
    }

    #[test]
    fn rejects_invalid_root_arguments() {
        let mut connection = super::super::open_memory().unwrap();
        let (old_root, new_root, _) = test_roots();
        let relative = Path::new("relative/root");
        let traversal = old_root.join("..").join("other");

        assert_eq!(
            rebase_library_images(&mut connection, relative, &new_root).unwrap_err(),
            ERR_INVALID_ROOT
        );
        assert_eq!(
            rebase_library_images(&mut connection, &old_root, relative).unwrap_err(),
            ERR_INVALID_ROOT
        );
        assert_eq!(
            rebase_library_images(&mut connection, &traversal, &new_root).unwrap_err(),
            ERR_INVALID_ROOT
        );
        assert_eq!(
            rebase_library_images(&mut connection, &old_root, &traversal).unwrap_err(),
            ERR_INVALID_ROOT
        );
    }

    #[test]
    fn rejects_corrupted_sqlite_database_without_leaking_paths() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("library.sqlite");
        {
            let connection = Connection::open(&db_path).unwrap();
            connection
                .execute_batch(
                    "PRAGMA page_size = 1024;
                     PRAGMA journal_mode = DELETE;
                     CREATE TABLE products (booth_id TEXT PRIMARY KEY, thumbnail_path TEXT);
                     CREATE INDEX idx_products_thumb ON products(thumbnail_path);
                     PRAGMA user_version = 19;",
                )
                .unwrap();
            for index in 0..80 {
                let value = format!("thumb-{index:04}-{}", "x".repeat(120));
                connection
                    .execute(
                        "INSERT INTO products (booth_id, thumbnail_path) VALUES (?1, ?2)",
                        params![format!("{index}"), value],
                    )
                    .unwrap();
            }
        }
        let len = std::fs::metadata(&db_path).unwrap().len();
        assert!(len >= 4096, "expected multi-page sqlite file, got {len}");
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .open(&db_path)
            .unwrap();
        file.seek(SeekFrom::Start(len - 1024)).unwrap();
        file.write_all(&[0xFF; 128]).unwrap();
        file.sync_all().unwrap();
        drop(file);

        let mut connection = Connection::open(&db_path).unwrap();
        let (old_root, new_root, _) = test_roots();
        let error = rebase_library_images(&mut connection, &old_root, &new_root).unwrap_err();
        assert_eq!(error, ERR_INTEGRITY);
        assert!(!error.contains(db_path.to_str().unwrap()));
        assert!(!error.contains(old_root.to_str().unwrap()));
        assert!(!error.contains(new_root.to_str().unwrap()));
    }

    #[cfg(windows)]
    #[test]
    fn windows_handles_case_slash_and_verbatim_prefixes() {
        let mut connection = super::super::open_memory().unwrap();
        let old_root = Path::new(r"\\?\C:\Users\Test\AppData\Roaming\app.vrclibman.desktop");
        let new_root = Path::new(r"C:\Users\Test\AppData\Roaming\app.libmanor.desktop");

        insert_product(
            &connection,
            "10",
            Some(r"c:\users\test\appdata\roaming\app.vrclibman.desktop\thumbs\10.JPG"),
        );
        insert_product(
            &connection,
            "11",
            Some("C:/Users/Test/AppData/Roaming/app.vrclibman.desktop/thumbs/11.png"),
        );
        rebase_library_images(&mut connection, old_root, new_root).unwrap();
        assert_eq!(
            product_thumb(&connection, "10").as_deref(),
            Some(r"C:\Users\Test\AppData\Roaming\app.libmanor.desktop\thumbs\10.JPG")
        );
        assert_eq!(
            product_thumb(&connection, "11").as_deref(),
            Some(r"C:\Users\Test\AppData\Roaming\app.libmanor.desktop\thumbs\11.png")
        );

        // Verbatim path traversal must still fail.
        insert_product(
            &connection,
            "12",
            Some(r"\\?\C:\Users\Test\AppData\Roaming\app.vrclibman.desktop\thumbs\..\secret.png"),
        );
        assert_eq!(
            rebase_library_images(&mut connection, old_root, new_root).unwrap_err(),
            ERR_INVALID_PATH
        );
    }
}
