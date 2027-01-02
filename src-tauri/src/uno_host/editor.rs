//! Unity editor integration for the isolated Windows trial.
//! The normal app, a dev build and this profile must never share a credential.
use super::{AppHandle, AppState, Trial, database, pictures, projects};
use crate::{avatar_portrait, avatar_set, saved_avatar, unity_bridge as bridge};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::Manager;

mod plan;

const DISABLED: &str = "「設定 → Unity」で「Unity の中から使う」を有効にしてください。";
const PACKAGE: &str =
    "試用版の Unity 拡張を確認できません。試用版の ZIP をすべて展開し直してください。";

#[derive(Default)]
pub(crate) struct OpenRoute {
    pending: Mutex<Option<String>>,
    plan: Mutex<Option<plan::Review>>,
}

pub(crate) fn portrait_ready(project: &str) {
    super::send(json!({"portraitReady":project}));
}

pub(crate) fn open(app: &AppHandle, route: String) -> Result<(), ()> {
    let state = app.state::<OpenRoute>();
    let mut pending = state.pending.lock().map_err(|_| ())?;
    if !super::unity_listening(app) {
        return Err(());
    }
    *pending = Some(route);
    drop(pending);
    super::open_pending();
    Ok(())
}

pub(super) fn reset(conn: &mut rusqlite::Connection, root: &Path) -> Result<(), String> {
    if !pictures::real(root, true) {
        return Err("Unity 連携の保存先を確認できません。".into());
    }
    if bridge::enabled(conn)?
        || !bridge::stored_token(conn).is_empty()
        || root.join(bridge::TOKEN_FILE).symlink_metadata().is_ok()
    {
        bridge::save(conn, root, false)?;
        crate::db::set_setting(conn, "unity_bridge_token", "")?;
    }
    if bridge::auto_thumb_enabled(conn)? {
        bridge::save_auto_thumb(conn, false)?;
    }
    Ok(())
}

pub(super) fn shutdown(app: &AppHandle, root: &Path) {
    if let Some(state) = app.try_state::<AppState>() {
        super::set_unity_receiver(app, false);
        if let Ok(mut db) = state.db.lock() {
            let _ = reset(&mut db, root);
        }
    }
}

fn status(app: &AppHandle, root: &Path) -> Result<Value, String> {
    let state = app.state::<AppState>();
    let conn = database(&state)?;
    let enabled = super::unity_listening(app) && bridge::enabled(&conn)?;
    Ok(json!({
        "enabled": enabled,
        "folder": enabled.then(|| root.join(bridge::PACKAGE_FOLDER).join(bridge::PACKAGE_NAME)),
        "autoThumb": enabled && bridge::auto_thumb_enabled(&conn)?,
        "version": app.package_info().version.to_string(),
        "port": enabled.then(|| super::extension::port(app))
    }))
}

// Use the same package preparation as 2.x, with a trial-specific bundle, fixed
// token lookup, and target directory. Don't accept a folder from the UI.
fn prepare(app: &AppHandle, root: &Path) -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|_| PACKAGE)?;
    let base = exe.parent().ok_or(PACKAGE)?;
    #[cfg(debug_assertions)]
    let base = if std::env::var_os("LIBMANOR_UNO_TEST_NAME").is_some() {
        root.parent().ok_or(PACKAGE)?
    } else {
        base
    };
    let dir = base.join("trial-unity");
    let source = dir.join(bridge::PACKAGE_NAME);
    let destination = root.join(bridge::PACKAGE_FOLDER);
    let target = destination.join(bridge::PACKAGE_NAME);
    if !pictures::real(root, true)
        || !pictures::real(&dir, true)
        || destination.try_exists().map_err(|_| PACKAGE)? && !pictures::real(&destination, true)
    {
        return Err(PACKAGE.into());
    }
    for path in [&source, &target] {
        if path == &target && !path.try_exists().map_err(|_| PACKAGE)? {
            continue;
        }
        if !pictures::real(path, true) {
            return Err(PACKAGE.into());
        }
        for entry in walkdir::WalkDir::new(path).follow_links(false) {
            let entry = entry.map_err(|_| PACKAGE)?;
            if !pictures::real(entry.path(), entry.file_type().is_dir()) {
                return Err(PACKAGE.into());
            }
        }
    }
    let code = std::fs::read_to_string(source.join("Editor/Bridge.cs")).map_err(|_| PACKAGE)?;
    let expected = app.package_info().version.to_string();
    if !code.contains(r#""app.libmanor.uno.trial", "uno-live", "unity-token""#)
        || code.contains("VRCLIBMAN_IDENTIFIER")
        || code.contains("app.libmanor.desktop")
        || code.contains("app.vrclibman.desktop")
        || bridge::package_version(&source).as_deref() != Some(expected.as_str())
        || !source.join("Editor/AvatarSetTransfer.cs").is_file()
        || !source.join("LICENSE").is_file()
    {
        return Err(PACKAGE.into());
    }
    if bridge::prepare_package(&source, &target, &expected, None)? != expected {
        return Err(
            "新しい Unity 拡張があるため、上書きしませんでした。新しい試用版を使用してください。"
                .into(),
        );
    }
    Ok(target)
}

fn change(app: &AppHandle, root: &Path, on: bool) -> Result<Value, String> {
    let state = app.state::<AppState>();
    if on {
        if super::unity_listening(app) {
            return status(app, root);
        }
        super::start_receiver(app)?;
        prepare(app, root)?;
        let mut conn = database(&state)?;
        if let Err(err) = bridge::save(&mut conn, root, true) {
            let _ = reset(&mut conn, root);
            return Err(err);
        }
        super::set_unity_receiver(app, true);
    } else {
        super::set_unity_receiver(app, false);
        app.state::<crate::unity_handoff::Registry>()
            .cancel_editor();
        let revoked = reset(&mut *database(&state)?, root);
        app.state::<avatar_set::Inbox>().clear_editor()?;
        app.state::<avatar_portrait::Registry>().disconnect()?;
        let session = app.state::<OpenRoute>();
        *session.pending.lock().map_err(|_| DISABLED)? = None;
        *session.plan.lock().map_err(|_| DISABLED)? = None;
        revoked?;
    }
    status(app, root)
}

pub(super) async fn execute(
    app: &AppHandle,
    root: &Path,
    op: &str,
    req: &Value,
) -> Result<Value, String> {
    if app.try_state::<Trial>().is_none() {
        return Err("Unity エディタ拡張は Windows 試用版で利用できます。".into());
    }
    let state = app.state::<AppState>();
    let flag = || {
        req["enabled"]
            .as_bool()
            .ok_or("オン・オフを指定してください。")
    };
    let id = || req["id"].as_str().ok_or("対象を選択してください。");
    if op == "editorStatus" {
        return status(app, root);
    }
    if matches!(
        op,
        "editorInstall" | "editorApply" | "editorRenew" | "editorEnable" | "editorAutoThumb"
    ) && req["confirmed"] != true
    {
        return Err("Unity 連携の変更内容を確認してください。".into());
    }
    if op == "editorEnable" {
        let on = flag()?;
        let (app, root) = (app.clone(), root.to_owned());
        return tokio::task::spawn_blocking(move || change(&app, &root, on))
            .await
            .map_err(|_| "Unity 連携を切り替えられませんでした。")?;
    }
    if !super::unity_listening(app) {
        return Err(DISABLED.into());
    }

    match op {
        "editorPlan" | "editorApply" => {
            let (app, root, request) = (app.clone(), root.to_owned(), req.clone());
            let apply = op == "editorApply";
            tokio::task::spawn_blocking(move || {
                if apply {
                    plan::apply(&app, &root, &request)
                } else {
                    plan::review(&app, &root, &request)
                }
            })
            .await
            .map_err(|_| "Unity エディタ拡張の対象を確認できませんでした。")?
        }
        "editorInstall" | "editorCapture" => {
            let (app, root, id) = (app.clone(), root.to_owned(), id()?.to_owned());
            let capture = op == "editorCapture";
            let key = req["key"].as_str().unwrap_or_default().to_owned();
            tokio::task::spawn_blocking(move || {
                if capture {
                    let project = projects::avatar_project(&app, &id)?;
                    let portrait = saved_avatar::list(&app, project)?.portrait_id(&key)?;
                    avatar_portrait::request(&app, &id, &portrait)?;
                } else {
                    let project = projects::visible_project(&app, &id)?;
                    plan::install_one(&app, &root, &project)?;
                }
                Ok(Value::Null)
            })
            .await
            .map_err(|_| "Unity プロジェクトを確認できませんでした。")?
        }
        "editorRenew" => {
            app.state::<crate::unity_handoff::Registry>()
                .cancel_editor();
            let result = bridge::regenerate(&*database(&state)?, root);
            if let Err(error) = result {
                let _ = change(app, root, false);
                return Err(error);
            }
            status(app, root)
        }
        "editorAutoThumb" => {
            bridge::save_auto_thumb(&*database(&state)?, flag()?)?;
            status(app, root)
        }
        "editorDrafts" => {
            let route = if req["takeRoute"] == true {
                app.state::<OpenRoute>()
                    .pending
                    .lock()
                    .map_err(|_| DISABLED)?
                    .take()
            } else {
                None
            };
            Ok(json!({"route":route, "drafts":app.state::<avatar_set::Inbox>().editor_drafts()?}))
        }
        "editorDismiss" => {
            app.state::<avatar_set::Inbox>().dismiss_editor(id()?)?;
            Ok(Value::Null)
        }
        "editorCreate" => {
            let selection = serde_json::from_value(req["selection"].clone())
                .map_err(|_| "保存する商品と使用ツールを確認してください。")?;
            let app = app.clone();
            let change =
                tokio::task::spawn_blocking(move || avatar_set::create_editor(&app, selection))
                    .await
                    .map_err(|_| "マイセットを保存できませんでした。")??;
            state.extension_bridge.notify_library_changed();
            Ok(json!({"id":change.id}))
        }
        _ => Err("未対応の Unity 操作です。".into()),
    }
}
