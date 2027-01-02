//! Settings rows: the settings screen, bookmarks, the pairing code, and small state values.
use super::*;

use crate::model::ImportConfirmation;

const IMPORT_CONFIRMATION: &str = "import_confirmation";
pub(super) const STARTUP_UPDATE_SOURCE: &str = "check_update_on_startup_source";
const STARTUP_UPDATE: &str = "check_update_on_startup";

pub(crate) fn initialize_startup_update_check(
    connection: &Connection,
    app_id: &str,
) -> Result<(), String> {
    let libmanor = app_id == crate::library_migration::NEW_ID;
    match setting(connection, STARTUP_UPDATE)?.as_deref() {
        None => set_setting(connection, STARTUP_UPDATE, if libmanor { "1" } else { "0" }),
        // 旧版は未操作も手動オフも 0。操作記録がない場合だけ一度オンにして案内する。
        Some("0") if libmanor && setting(connection, STARTUP_UPDATE_SOURCE)?.is_none() => {
            set_setting(connection, STARTUP_UPDATE, "1")?;
            set_setting(connection, STARTUP_UPDATE_SOURCE, "pending_notice")
        }
        _ => Ok(()),
    }
}

pub(crate) fn import_confirmation(connection: &Connection) -> Result<ImportConfirmation, String> {
    Ok(match setting(connection, IMPORT_CONFIRMATION)?.as_deref() {
        None | Some("standard") => ImportConfirmation::Standard,
        Some("minimal") => ImportConfirmation::Minimal,
        _ => ImportConfirmation::Strict,
    })
}

pub(crate) fn set_import_confirmation(
    connection: &Connection,
    level: ImportConfirmation,
) -> Result<(), String> {
    let value = match level {
        ImportConfirmation::Strict => "strict",
        ImportConfirmation::Standard => "standard",
        ImportConfirmation::Minimal => "minimal",
    };
    set_setting(connection, IMPORT_CONFIRMATION, value)
}

const WINDOWS_AV_SCAN: &str = "windows_av_scan";
use libmanor_domain::storage::SHOW_ADULT_IMAGES;
pub(crate) use libmanor_domain::storage::show_adult_images;

pub(crate) fn set_show_adult_images(connection: &Connection, enabled: bool) -> Result<(), String> {
    set_setting(
        connection,
        SHOW_ADULT_IMAGES,
        if enabled { "1" } else { "0" },
    )
}

/// 既定はオフ。未設定や壊れた設定を追加検査への同意として扱わない。
pub(crate) fn windows_av_scan(connection: &Connection) -> Result<bool, String> {
    Ok(cfg!(windows) && setting(connection, WINDOWS_AV_SCAN)?.as_deref() == Some("1"))
}

fn validate_windows_av_scan(enabled: bool) -> Result<(), String> {
    if enabled && !cfg!(windows) {
        return Err("セキュリティ製品による追加検査は Windows 専用です".into());
    }
    Ok(())
}

pub(crate) fn set_windows_av_scan(connection: &Connection, enabled: bool) -> Result<(), String> {
    validate_windows_av_scan(enabled)?;
    set_setting(connection, WINDOWS_AV_SCAN, if enabled { "1" } else { "0" })
}

pub(crate) fn settings(connection: &Connection) -> Result<Settings, String> {
    let threshold = setting(connection, "confidence_threshold")?
        .and_then(|value| value.parse::<f64>().ok())
        .unwrap_or(0.6)
        .clamp(0.0, 1.0);
    let (background_mode, launch_at_login) = crate::presence::normalize_presence(
        setting(connection, "background_mode")?.as_deref() == Some("1"),
        setting(connection, "launch_at_login")?.as_deref() == Some("1"),
    );
    Ok(Settings {
        local_history_default_root: setting(connection, crate::local_history::DEFAULT_ROOT_KEY)?
            .unwrap_or_default(),
        show_adult_images: show_adult_images(connection)?,
        import_confirmation: import_confirmation(connection)?,
        confidence_threshold: threshold,
        library_folder: setting(connection, "library_folder")?.unwrap_or_default(),
        builtin_browser: setting(connection, "builtin_browser")?.as_deref() == Some("1"),
        browser_force_dark: setting(connection, "browser_force_dark")?.as_deref() == Some("1"),
        browser_auto_register: setting(connection, "browser_auto_register")?.as_deref()
            != Some("0"),
        booth_link_target: normalize_booth_link_target(
            &setting(connection, "booth_link_target")?.unwrap_or_else(|| "external".into()),
        ),
        remote_library_folder: setting(connection, "remote_library_folder")?.unwrap_or_default(),
        remote_auto_sync: setting(connection, "remote_auto_sync")?.as_deref() == Some("1"),
        route_downloads: setting(connection, "route_downloads")?.as_deref() == Some("1"),
        background_supported: crate::presence::background_supported(),
        windows_av_scan_supported: cfg!(windows),
        windows_av_scan: windows_av_scan(connection)?,
        background_mode,
        launch_at_login,
        classification_dismissed_version: setting(connection, "classification_dismissed_version")?
            .and_then(|value| value.parse::<i32>().ok())
            .unwrap_or(0),
        ui_rail_width: crate::model::clamp_ui_rail_width(
            setting(connection, "ui_rail_width")?
                .and_then(|value| value.parse().ok())
                .unwrap_or(crate::model::DEFAULT_UI_RAIL_WIDTH),
        ),
        ui_rail_collapsed: setting(connection, "ui_rail_collapsed")?.as_deref() == Some("1"),
        ui_genre_width: crate::model::clamp_ui_genre_width(
            setting(connection, "ui_genre_width")?
                .and_then(|value| value.parse().ok())
                .unwrap_or(200),
        ),
        ui_genre_collapsed: setting(connection, "ui_genre_collapsed")?.as_deref() == Some("1"),
        ui_projects_view: crate::model::normalize_projects_view(
            &setting(connection, "ui_projects_view")?
                .unwrap_or_else(|| crate::model::DEFAULT_PROJECTS_VIEW.into()),
        ),
        preview_pane: setting(connection, "preview_pane")?.as_deref() == Some("1"),
        preview_pane_width: crate::model::clamp_preview_pane_width(
            setting(connection, "preview_pane_width")?
                .and_then(|value| value.parse().ok())
                .unwrap_or(300),
        ),
        avatar_hero: crate::model::normalize_avatar_hero(
            &setting(connection, "avatar_hero")?
                .unwrap_or_else(|| crate::model::DEFAULT_AVATAR_HERO.into()),
        ),
        right_panel_tabs: crate::model::normalize_right_panel_tabs(
            &setting(connection, "right_panel_tabs")?.unwrap_or_default(),
        ),
        sidebar_avatars: sidebar_avatars(connection)?,
        check_update_on_startup: setting(connection, STARTUP_UPDATE)?.as_deref() == Some("1"),
        startup_update_notice: setting(connection, STARTUP_UPDATE_SOURCE)?.as_deref()
            == Some("pending_notice"),
        ui_update_dismissed_version: setting(connection, "ui_update_dismissed_version")?
            .unwrap_or_default(),
    })
}

const SIDEBAR_AVATARS_KEY: &str = "sidebar_avatars";

fn sidebar_avatars(connection: &Connection) -> Result<Vec<String>, String> {
    Ok(crate::model::parse_sidebar_avatars(
        &setting(connection, SIDEBAR_AVATARS_KEY)?.unwrap_or_default(),
    ))
}

/// A merged avatar keeps its place in the sidebar under the id it was merged into.
pub(super) fn merge_sidebar_avatar(
    connection: &Connection,
    from_id: &str,
    into_id: &str,
) -> Result<(), String> {
    let current = sidebar_avatars(connection)?;
    if !current.iter().any(|id| id == from_id) {
        return Ok(());
    }
    let next: Vec<String> = current
        .iter()
        .map(|id| if id == from_id { into_id } else { id.as_str() }.to_string())
        .collect();
    set_setting(
        connection,
        SIDEBAR_AVATARS_KEY,
        &crate::model::sidebar_avatars_json(&next),
    )
}

/// A deleted avatar leaves the sidebar, so a later avatar with the same id does not appear there.
pub(super) fn remove_sidebar_avatar(connection: &Connection, id: &str) -> Result<(), String> {
    let current = sidebar_avatars(connection)?;
    if !current.iter().any(|existing| existing == id) {
        return Ok(());
    }
    let next: Vec<String> = current
        .into_iter()
        .filter(|existing| existing != id)
        .collect();
    set_setting(
        connection,
        SIDEBAR_AVATARS_KEY,
        &crate::model::sidebar_avatars_json(&next),
    )
}

pub(super) fn normalize_booth_link_target(value: &str) -> String {
    if value.trim() == "builtin" {
        "builtin".into()
    } else {
        "external".into()
    }
}

pub(crate) fn save_settings(connection: &Connection, input: &SettingsInput) -> Result<(), String> {
    save_settings_values(connection, input, true, None)
}

pub(crate) fn update_settings(
    connection: &Connection,
    patch: &SettingsPatch,
) -> Result<Settings, String> {
    let input = patch.apply(settings(connection)?);
    save_settings_values(
        connection,
        &input,
        patch.library_folder.is_some() || patch.route_downloads == Some(true),
        Some(patch),
    )?;
    settings(connection)
}

pub(super) fn save_settings_values(
    connection: &Connection,
    input: &SettingsInput,
    validate_library: bool,
    patch: Option<&SettingsPatch>,
) -> Result<(), String> {
    let windows_av_scan_patch = patch.and_then(|p| p.windows_av_scan);
    validate_windows_av_scan(windows_av_scan_patch == Some(true))?;
    let (background_mode, launch_at_login) =
        crate::presence::normalize_presence(input.background_mode, input.launch_at_login);
    let library = input.library_folder.trim();
    if input.remote_auto_sync {
        crate::remote_sync::validate_root(input.remote_library_folder.trim())?;
    }
    crate::remote_sync::validate_remote_folder(input.remote_library_folder.trim(), library)?;
    if input.route_downloads && library.is_empty() {
        return Err("自動整理をオンにする前に、ライブラリのフォルダを選んでください".into());
    }
    if validate_library && !library.is_empty() {
        let folder = std::path::Path::new(library);
        if !folder.is_absolute()
            || folder
                .components()
                .any(|component| matches!(component, std::path::Component::ParentDir))
        {
            return Err(
                "ライブラリのフォルダは、絶対パスで親ディレクトリを含まないものにしてください"
                    .into(),
            );
        }
        match crate::library_files::probe_path(folder, crate::library_files::PROBE_TIMEOUT) {
            crate::library_files::Probe::Present => {}
            crate::library_files::Probe::Absent => {
                return Err("ライブラリのフォルダが見つかりません".into());
            }
            crate::library_files::Probe::Unreachable => {
                return Err("ライブラリのフォルダに届きません。接続を確認してからもう一度".into());
            }
        }
        if !std::fs::metadata(folder)
            .map(|meta| meta.is_dir())
            .unwrap_or(false)
        {
            return Err("ライブラリのフォルダが見つかりません".into());
        }
        // A link such as `~/lib -> /System` is judged by where it leads as well as by its name.
        crate::scan::scan_block_reason(folder)?;
        let resolved = crate::library_files::canonical_or_nearest(folder)
            .ok_or_else(|| "ライブラリのフォルダを確認できません".to_string())?;
        crate::scan::scan_block_reason(&resolved)?;
    }
    let tx = connection.unchecked_transaction().sql()?;
    let connection = &tx;
    if let Some(root) = patch.and_then(|p| p.local_history_default_root.as_deref()) {
        set_setting(connection, crate::local_history::DEFAULT_ROOT_KEY, root)?;
    }
    if let Some(level) = patch.and_then(|p| p.import_confirmation) {
        set_import_confirmation(connection, level)?;
    }
    if let Some(enabled) = windows_av_scan_patch {
        set_windows_av_scan(connection, enabled)?;
    }
    if let Some(enabled) = patch.and_then(|p| p.show_adult_images) {
        set_show_adult_images(connection, enabled)?;
    }
    set_setting(
        connection,
        "confidence_threshold",
        &input.confidence_threshold.clamp(0.0, 1.0).to_string(),
    )?;
    set_setting(
        connection,
        "browser_auto_register",
        if input.browser_auto_register {
            "1"
        } else {
            "0"
        },
    )?;
    set_setting(connection, "library_folder", input.library_folder.trim())?;
    forget_builtin_browser();
    set_setting(
        connection,
        "builtin_browser",
        if input.builtin_browser { "1" } else { "0" },
    )?;
    set_setting(
        connection,
        "browser_force_dark",
        if input.browser_force_dark { "1" } else { "0" },
    )?;
    set_setting(
        connection,
        "booth_link_target",
        &normalize_booth_link_target(&input.booth_link_target),
    )?;
    set_setting(
        connection,
        "remote_library_folder",
        input.remote_library_folder.trim(),
    )?;
    set_setting(
        connection,
        "remote_auto_sync",
        if input.remote_auto_sync { "1" } else { "0" },
    )?;
    set_setting(
        connection,
        "route_downloads",
        if input.route_downloads { "1" } else { "0" },
    )?;
    set_setting(
        connection,
        "background_mode",
        if background_mode { "1" } else { "0" },
    )?;
    set_setting(
        connection,
        "launch_at_login",
        if launch_at_login { "1" } else { "0" },
    )?;
    set_setting(
        connection,
        "classification_dismissed_version",
        &input.classification_dismissed_version.to_string(),
    )?;
    set_setting(
        connection,
        "ui_rail_width",
        &crate::model::clamp_ui_rail_width(input.ui_rail_width).to_string(),
    )?;
    set_setting(
        connection,
        "ui_rail_collapsed",
        if input.ui_rail_collapsed { "1" } else { "0" },
    )?;
    set_setting(
        connection,
        "ui_genre_width",
        &crate::model::clamp_ui_genre_width(input.ui_genre_width).to_string(),
    )?;
    set_setting(
        connection,
        "preview_pane",
        if input.preview_pane { "1" } else { "0" },
    )?;
    set_setting(
        connection,
        "preview_pane_width",
        &crate::model::clamp_preview_pane_width(input.preview_pane_width).to_string(),
    )?;
    set_setting(
        connection,
        "avatar_hero",
        &crate::model::normalize_avatar_hero(&input.avatar_hero),
    )?;
    set_setting(
        connection,
        "ui_genre_collapsed",
        if input.ui_genre_collapsed { "1" } else { "0" },
    )?;
    set_setting(
        connection,
        "ui_projects_view",
        &crate::model::normalize_projects_view(&input.ui_projects_view),
    )?;
    set_setting(
        connection,
        "right_panel_tabs",
        &crate::model::normalize_right_panel_tabs(&input.right_panel_tabs),
    )?;
    set_setting(
        connection,
        SIDEBAR_AVATARS_KEY,
        &crate::model::sidebar_avatars_json(&input.sidebar_avatars),
    )?;
    // 他の設定を保存するときも全項目を書き直す。スイッチを操作した場合だけ選択を記録する。
    if patch.is_some_and(|p| p.check_update_on_startup.is_some()) {
        set_setting(connection, STARTUP_UPDATE_SOURCE, "user")?;
    } else if patch.is_some_and(|p| p.startup_update_notice == Some(false))
        && setting(connection, STARTUP_UPDATE_SOURCE)?.as_deref() == Some("pending_notice")
    {
        set_setting(connection, STARTUP_UPDATE_SOURCE, "notified")?;
    }
    set_setting(
        connection,
        STARTUP_UPDATE,
        if input.check_update_on_startup {
            "1"
        } else {
            "0"
        },
    )?;
    set_setting(
        connection,
        "ui_update_dismissed_version",
        &input.ui_update_dismissed_version,
    )?;
    tx.commit().sql()
}

pub(crate) fn browser_bookmarks(
    connection: &Connection,
) -> Result<Vec<crate::browser_tabs::Bookmark>, String> {
    match setting(connection, "browser_bookmarks")? {
        Some(raw) => serde_json::from_str(&raw).map_err(|_| "ブックマークを読めません".into()),
        None => Ok(vec![
            crate::browser_tabs::Bookmark::new("BOOTH", "https://booth.pm/")?,
            crate::browser_tabs::Bookmark::new("購入ライブラリ", crate::browser::LIBRARY_URL)?,
        ]),
    }
}

pub(crate) fn save_browser_bookmark(
    connection: &Connection,
    original: Option<&str>,
    title: &str,
    url: &str,
) -> Result<(), String> {
    let mut bookmarks = browser_bookmarks(connection)?;
    crate::browser_tabs::save_bookmark(&mut bookmarks, original, title, url)?;
    set_setting(
        connection,
        "browser_bookmarks",
        &serde_json::to_string(&bookmarks)
            .map_err(|_| "ブックマークを保存できません".to_string())?,
    )
}

pub(crate) fn delete_browser_bookmark(connection: &Connection, url: &str) -> Result<(), String> {
    let mut bookmarks = browser_bookmarks(connection)?;
    bookmarks.retain(|bookmark| bookmark.url != url);
    set_setting(
        connection,
        "browser_bookmarks",
        &serde_json::to_string(&bookmarks)
            .map_err(|_| "ブックマークを保存できません".to_string())?,
    )
}

pub(crate) fn booth_page_interval_ms(connection: &Connection) -> Result<u64, String> {
    let stored = setting(connection, "booth_page_interval_ms")?
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(crate::library_walk::PAGE_DELAY_MS);
    Ok(crate::library_walk::normalize_page_delay_ms(stored))
}

pub(crate) fn set_booth_page_interval_ms(
    connection: &Connection,
    interval_ms: u64,
) -> Result<(), String> {
    if !crate::library_walk::allowed_page_delay_ms(interval_ms) {
        return Err("BOOTH へのアクセス速度の設定が不正です".into());
    }
    set_setting(
        connection,
        "booth_page_interval_ms",
        &interval_ms.to_string(),
    )
}

/// 既定の Unity 本体のパス。未設定なら空文字。
pub(crate) fn unity_editor_path(connection: &Connection) -> Result<String, String> {
    Ok(setting(connection, "unity_editor_path")?.unwrap_or_default())
}

pub(crate) fn set_unity_editor_path(connection: &Connection, path: &str) -> Result<(), String> {
    set_setting(connection, "unity_editor_path", path)
}

pub(crate) fn extension_token(connection: &Connection) -> Result<String, String> {
    if let Some(existing) = setting(connection, "extension_token")?
        && crate::local_import::stored_token_ok(&existing)
    {
        return Ok(existing);
    }
    let token = crate::local_import::generate_token();
    set_setting(connection, "extension_token", &token)?;
    // 鍵はコードから受け取るもの。コードが替われば、前のコードで受け取った鍵も使えなくする。
    clear_extension_key(connection)?;
    Ok(token)
}

/// 拡張の接続鍵（128 ビット、16 進数 32 文字）を保存する設定の行。画面・記録・診断には出さない。
const EXTENSION_KEY: &str = "extension_key";

/// 保存した拡張の接続鍵。無い・形が違うときは `None`。
pub(crate) fn extension_key(connection: &Connection) -> Result<Option<String>, String> {
    Ok(setting(connection, EXTENSION_KEY)?.filter(|value| crate::mcp_api::token_ok(value)))
}

/// 保存した拡張の接続鍵。無ければ作る。`POST /pair` だけが使う。
/// 同じコードで何度ペアリングしても同じ鍵を返す（鍵ごとに記録した未送信の通知を保留にしないため）。
pub(crate) fn extension_key_or_create(connection: &Connection) -> Result<String, String> {
    if let Some(existing) = extension_key(connection)? {
        return Ok(existing);
    }
    let key = crate::mcp_api::generate_token();
    set_setting(connection, EXTENSION_KEY, &key)?;
    Ok(key)
}

pub(crate) fn clear_extension_key(connection: &Connection) -> Result<(), String> {
    connection
        .execute("DELETE FROM settings WHERE key = ?1", [EXTENSION_KEY])
        .sql()?;
    Ok(())
}

pub(crate) fn extension_origin(connection: &Connection) -> Result<Option<String>, String> {
    let Some(value) = setting(connection, "extension_origin")? else {
        return Ok(None);
    };
    if crate::local_import::is_extension_origin(&value) {
        Ok(Some(value))
    } else {
        Ok(None)
    }
}

pub(crate) fn set_extension_origin(connection: &Connection, origin: &str) -> Result<(), String> {
    set_setting(connection, "extension_origin", origin)
}

pub(crate) fn regenerate_extension_token(connection: &Connection) -> Result<String, String> {
    let token = crate::local_import::generate_token();
    set_setting(connection, "extension_token", &token)?;
    connection
        .execute("DELETE FROM settings WHERE key = 'extension_origin'", [])
        .sql()?;
    // 固定した Origin と一緒に、前のコードで渡した接続鍵も消す。
    clear_extension_key(connection)?;
    Ok(token)
}

/// `builtin_browser` in memory: 0 not read yet, 1 off, 2 on. It is stored and cleared only while
/// the database connection is held (every write clears it before its transaction ends), so a read
/// can never keep a value older than the last write.
pub(super) static BUILTIN_BROWSER: std::sync::atomic::AtomicU8 =
    std::sync::atomic::AtomicU8::new(0);

/// The built-in browser setting if it was read since the last write.
pub(crate) fn cached_builtin_browser() -> Option<bool> {
    match BUILTIN_BROWSER.load(std::sync::atomic::Ordering::SeqCst) {
        1 => Some(false),
        2 => Some(true),
        _ => None,
    }
}

/// Reads `builtin_browser` and keeps it for `cached_builtin_browser`. Call with the app's
/// connection locked.
pub(crate) fn builtin_browser(connection: &Connection) -> Result<bool, String> {
    let enabled = setting(connection, "builtin_browser")?.as_deref() == Some("1");
    BUILTIN_BROWSER.store(
        if enabled { 2 } else { 1 },
        std::sync::atomic::Ordering::SeqCst,
    );
    Ok(enabled)
}

/// A write of `builtin_browser` is coming. Call before the write, with the connection held.
pub(crate) fn forget_builtin_browser() {
    BUILTIN_BROWSER.store(0, std::sync::atomic::Ordering::SeqCst);
}

pub(crate) fn setting(connection: &Connection, key: &str) -> Result<Option<String>, String> {
    connection
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![key],
            |row| row.get(0),
        )
        .optional()
        .sql()
}

pub(crate) fn set_setting(connection: &Connection, key: &str, value: &str) -> Result<(), String> {
    connection
        .execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )
        .sql()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::db::{open_memory, update_settings};
    use crate::model::SettingsPatch;

    #[test]
    fn import_confirmation_is_independent_of_antivirus_consent() {
        use super::ImportConfirmation::*;
        let db = open_memory().unwrap();
        assert_eq!(super::import_confirmation(&db).unwrap(), Standard);
        for level in [Minimal, Strict, Standard] {
            let patch: SettingsPatch =
                serde_json::from_value(serde_json::json!({"importConfirmation": level})).unwrap();
            let saved = update_settings(&db, &patch).unwrap();
            assert_eq!(saved.import_confirmation, level);
            assert!(!saved.windows_av_scan);
            assert_eq!(
                update_settings(&db, &Default::default())
                    .unwrap()
                    .import_confirmation,
                level
            );
        }
        assert!(
            serde_json::from_str::<SettingsPatch>(r#"{"importConfirmation":"never"}"#).is_err()
        );
        super::set_setting(&db, super::IMPORT_CONFIRMATION, "invalid").unwrap();
        assert_eq!(super::import_confirmation(&db).unwrap(), Strict);
    }

    #[test]
    fn windows_av_scan_only_changes_by_explicit_opt_in() {
        let connection = open_memory().unwrap();
        let initial = super::settings(&connection).unwrap();
        assert_eq!(initial.windows_av_scan_supported, cfg!(windows));
        assert!(!initial.windows_av_scan);
        super::set_setting(&connection, super::WINDOWS_AV_SCAN, "invalid").unwrap();
        assert!(!super::windows_av_scan(&connection).unwrap());
        let patch: SettingsPatch = serde_json::from_str(r#"{"windowsAvScan":true}"#).unwrap();
        let result = update_settings(&connection, &patch);
        if !cfg!(windows) {
            assert!(result.is_err());
            assert!(!super::windows_av_scan(&connection).unwrap());
            return;
        }
        assert!(result.unwrap().windows_av_scan);
        let unrelated = SettingsPatch {
            ui_rail_collapsed: Some(true),
            ..Default::default()
        };
        let current = update_settings(&connection, &unrelated).unwrap();
        assert!(current.windows_av_scan);
        super::save_settings(&connection, &unrelated.apply(current)).unwrap();
        assert!(super::windows_av_scan(&connection).unwrap());
        let off = SettingsPatch {
            windows_av_scan: Some(false),
            ..Default::default()
        };
        assert!(!update_settings(&connection, &off).unwrap().windows_av_scan);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_library_folder_that_links_into_a_system_folder_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let link = dir.path().join("lib");
        std::os::unix::fs::symlink("/System/Library", &link).unwrap();
        let connection = open_memory().unwrap();
        let err = update_settings(
            &connection,
            &SettingsPatch {
                library_folder: Some(link.display().to_string()),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(err.contains("システムフォルダ"), "{err}");
        // A real folder in the same place is still accepted.
        let real = dir.path().join("real");
        std::fs::create_dir(&real).unwrap();
        update_settings(
            &connection,
            &SettingsPatch {
                library_folder: Some(real.display().to_string()),
                ..Default::default()
            },
        )
        .unwrap();
    }

    #[test]
    fn the_remote_folder_is_checked_even_with_automatic_sync_off() {
        let dir = tempfile::tempdir().unwrap();
        let library = dir.path().join("library");
        std::fs::create_dir_all(library.join("sub")).unwrap();
        let connection = open_memory().unwrap();
        update_settings(
            &connection,
            &SettingsPatch {
                library_folder: Some(library.display().to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        for remote in [
            "relative/remote".to_string(),
            library.join("../escape").display().to_string(),
            library.display().to_string(),
            library.join("sub").display().to_string(),
            library.join("not-yet").display().to_string(),
            dir.path().display().to_string(),
        ] {
            assert!(
                update_settings(
                    &connection,
                    &SettingsPatch {
                        remote_library_folder: Some(remote.clone()),
                        ..Default::default()
                    },
                )
                .is_err(),
                "{remote}"
            );
        }
        let saved = update_settings(
            &connection,
            &SettingsPatch {
                remote_library_folder: Some(dir.path().join("remote").display().to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(saved.remote_library_folder.ends_with("remote"));
        // Empty turns the feature off and is always allowed.
        let saved = update_settings(
            &connection,
            &SettingsPatch {
                remote_library_folder: Some(String::new()),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(saved.remote_library_folder.is_empty());
    }
}
