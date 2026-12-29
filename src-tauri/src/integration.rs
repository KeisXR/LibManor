//! Local connection metadata. No product text, cookies or pairing tokens are stored here.
use crate::local_import::ExtensionSource;
use crate::model::{ImportReport, now_iso};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReceipt {
    pub at: String,
    pub products: u32,
    pub inserted: u32,
    pub updated: u32,
    pub unchanged: u32,
    pub skipped: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationStatus {
    pub mode: String,
    pub paired: bool,
    pub extension_bridge_connected: bool,
    pub library_complete: bool,
    pub expected_extension_version: String,
    pub extension_version: Option<String>,
    pub(crate) extension_source: Option<ExtensionSource>,
    pub extension_last_seen_at: Option<String>,
    pub extension_import: Option<ImportReceipt>,
    pub browser_import: Option<ImportReceipt>,
}

fn read(connection: &Connection, key: &str) -> Result<Option<String>, String> {
    connection
        .query_row("SELECT value FROM settings WHERE key = ?1", [key], |row| {
            row.get(0)
        })
        .optional()
        .map_err(|err| err.to_string())
}

fn write(connection: &Connection, key: &str, value: &str) -> Result<(), String> {
    connection.execute("INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value", params![key, value])
        .map(|_| ()).map_err(|err| err.to_string())
}

pub fn status(connection: &Connection) -> Result<IntegrationStatus, String> {
    let builtin = read(connection, "builtin_browser")?.as_deref() == Some("1");
    let mode = if !builtin {
        "extension"
    } else if read(connection, "booth_import_mode")?.as_deref() == Some("browser") {
        "browser"
    } else {
        "both"
    };
    let manifest: serde_json::Value =
        serde_json::from_str(include_str!("../../extension/manifest.json"))
            .map_err(|err| err.to_string())?;
    let receipt = |key| -> Result<Option<ImportReceipt>, String> {
        Ok(read(connection, key)?.and_then(|text| serde_json::from_str(&text).ok()))
    };
    let extension_import = receipt("extension_import")?;
    let browser_import = receipt("browser_import")?;
    // 取り込み履歴は途中で止まった全取得や 1 件だけの取り込みでも残るため、最後まで
    // 読み切ったときだけ立つ印で判断する。ここを誤って true にすると新着確認が既知の商品で
    // 止まり、読めていない残りの商品を取りこぼす。
    let library_complete = if builtin {
        crate::db::default_booth_account_id(connection)
            .and_then(|id| crate::db::account_library_walk_complete(connection, &id))
            .unwrap_or(false)
    } else {
        read(connection, "library_walk_complete")?.as_deref() == Some("1")
    };
    Ok(IntegrationStatus {
        mode: mode.into(),
        paired: read(connection, "extension_origin")?.is_some_and(|value| !value.is_empty()),
        extension_bridge_connected: false,
        library_complete,
        expected_extension_version: manifest["version"].as_str().unwrap_or_default().into(),
        extension_version: read(connection, "extension_version")?.filter(|value| !value.is_empty()),
        extension_source: match read(connection, "extension_source")?.as_deref() {
            Some("manual") => Some(ExtensionSource::Manual),
            Some("chromeWebStore") => Some(ExtensionSource::ChromeWebStore),
            _ => None,
        },
        extension_last_seen_at: read(connection, "extension_last_seen_at")?,
        extension_import,
        browser_import,
    })
}

pub fn mark_library_complete(connection: &Connection) -> Result<(), String> {
    write(connection, "library_walk_complete", "1")
}

/// 途中で止まった巡回の結果を取り込んだとき、次の新着確認が取り込んだ商品で止まって
/// 読めなかった残りを取りこぼさないよう、次はすべて取り込むように戻す。
pub fn clear_library_complete(connection: &Connection) -> Result<(), String> {
    write(connection, "library_walk_complete", "0")
}

pub fn set_mode(connection: &mut Connection, mode: &str) -> Result<(), String> {
    if !matches!(mode, "extension" | "browser" | "both") {
        return Err("BOOTH の読み込み方が不正です".into());
    }
    let tx = connection.transaction().map_err(|err| err.to_string())?;
    crate::db::forget_builtin_browser();
    write(&tx, "booth_import_mode", mode)?;
    write(
        &tx,
        "builtin_browser",
        if mode == "extension" { "0" } else { "1" },
    )?;
    tx.commit().map_err(|err| err.to_string())
}

// Call only after the existing Origin/token gate accepts a request.
pub(crate) fn record_extension_seen(
    connection: &Connection,
    version: Option<&str>,
    source: Option<ExtensionSource>,
) -> Result<(), String> {
    let version = version.filter(|value| {
        let count = value.split('.').count();
        !value.is_empty()
            && value.len() <= 32
            && (1..=4).contains(&count)
            && value
                .split('.')
                .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
    });
    // 固定 Origin は初回接続のもの。最後に認証した版の配布経路だけを別に記録する。
    let source = match source {
        Some(ExtensionSource::Manual) => "manual",
        Some(ExtensionSource::ChromeWebStore) => "chromeWebStore",
        None => "",
    };
    connection
        .execute(
            "INSERT INTO settings (key, value) VALUES
             ('extension_version', ?1), ('extension_source', ?2), ('extension_last_seen_at', ?3)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE value <> excluded.value",
            params![version.unwrap_or_default(), source, now_iso()],
        )
        .map(|_| ())
        .map_err(|err| err.to_string())
}

pub fn record_import(
    connection: &Connection,
    source: &str,
    report: &ImportReport,
) -> Result<(), String> {
    let key = match source {
        "extension" => "extension_import",
        "browser" => "browser_import",
        _ => return Err("不明な読み込み元です".into()),
    };
    let receipt = ImportReceipt {
        at: now_iso(),
        products: report.inserted + report.updated + report.unchanged,
        inserted: report.inserted,
        updated: report.updated,
        unchanged: report.unchanged,
        skipped: report.skipped,
    };
    write(
        connection,
        key,
        &serde_json::to_string(&receipt).map_err(|err| err.to_string())?,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_choice_and_failed_write_leave_settings_consistent() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            .unwrap();
        assert_eq!(status(&conn).unwrap().mode, "extension");
        write(&conn, "builtin_browser", "1").unwrap();
        assert_eq!(status(&conn).unwrap().mode, "both");
        conn.execute_batch("CREATE TRIGGER refuse_browser_change BEFORE UPDATE ON settings WHEN NEW.key = 'builtin_browser' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;").unwrap();
        assert!(set_mode(&mut conn, "extension").is_err());
        assert_eq!(status(&conn).unwrap().mode, "both");
        assert!(read(&conn, "booth_import_mode").unwrap().is_none());
        assert_eq!(
            read(&conn, "builtin_browser").unwrap().as_deref(),
            Some("1")
        );
    }

    #[test]
    fn import_choice_is_persistent_and_preserves_existing_settings_and_pairing() {
        let dir = std::env::temp_dir().join(format!("vrclibman-mode-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("library.sqlite");
        let mut conn = crate::db::open(&path).unwrap();
        write(&conn, "confidence_threshold", "0.75").unwrap();
        write(&conn, "extension_origin", "existing-origin").unwrap();
        for mode in ["browser", "both", "extension"] {
            set_mode(&mut conn, mode).unwrap();
            assert_eq!(status(&conn).unwrap().mode, mode);
            assert_eq!(
                crate::db::settings(&conn).unwrap().builtin_browser,
                mode != "extension"
            );
        }
        assert!(set_mode(&mut conn, "unknown").is_err());
        set_mode(&mut conn, "browser").unwrap();
        drop(conn);
        let conn = crate::db::open(&path).unwrap();
        assert_eq!(status(&conn).unwrap().mode, "browser");
        assert_eq!(
            crate::db::settings(&conn).unwrap().confidence_threshold,
            0.75
        );
        assert!(status(&conn).unwrap().paired);
        drop(conn);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn receipts_are_separate_and_do_not_keep_product_text() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            .unwrap();
        let report = ImportReport {
            inserted: 1,
            updated: 2,
            unchanged: 3,
            skipped: 4,
            variations: 0,
            downloads: 0,
            unnamed_downloads: 0,
            warnings: vec!["private product title".into()],
        };
        record_import(&conn, "extension", &report).unwrap();
        let state = status(&conn).unwrap();
        assert_eq!(state.extension_import.unwrap().products, 6);
        assert!(state.browser_import.is_none());
        assert!(
            !read(&conn, "extension_import")
                .unwrap()
                .unwrap()
                .contains("private")
        );
        record_extension_seen(&conn, Some("0.1.10"), Some(ExtensionSource::Manual)).unwrap();
        assert_eq!(
            status(&conn).unwrap().extension_version.as_deref(),
            Some("0.1.10")
        );
        record_extension_seen(
            &conn,
            Some("1.2.0.1"),
            Some(ExtensionSource::ChromeWebStore),
        )
        .unwrap();
        assert_eq!(
            status(&conn).unwrap().extension_version.as_deref(),
            Some("1.2.0.1")
        );
        record_extension_seen(&conn, Some("token/invalid"), None).unwrap();
        assert!(status(&conn).unwrap().extension_source.is_none());
        assert!(status(&conn).unwrap().extension_version.is_none());
        assert!(status(&conn).unwrap().extension_last_seen_at.is_some());
    }

    #[test]
    fn library_complete_follows_only_the_finished_walk_marker() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            .unwrap();
        assert!(!status(&conn).unwrap().library_complete);
        mark_library_complete(&conn).unwrap();
        assert!(status(&conn).unwrap().library_complete);
        clear_library_complete(&conn).unwrap();
        assert!(!status(&conn).unwrap().library_complete);

        let conn2 = Connection::open_in_memory().unwrap();
        conn2
            .execute_batch("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            .unwrap();
        let report = ImportReport {
            inserted: 1,
            updated: 0,
            unchanged: 0,
            skipped: 0,
            variations: 0,
            downloads: 0,
            unnamed_downloads: 0,
            warnings: vec![],
        };
        // 途中で止まった全取得や 1 件だけの取り込みでも履歴は残るので、履歴だけでは全取得済みにしない。
        record_import(&conn2, "browser", &report).unwrap();
        record_import(&conn2, "extension", &report).unwrap();
        assert!(!status(&conn2).unwrap().library_complete);
    }
}
