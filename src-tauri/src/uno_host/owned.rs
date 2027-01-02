//! Keep only the latest registration snapshot, scoped to this host process.
use super::{
    AppHandle, AppState, Value, database, db::owned_control, json, model::RegisterOwnedBodyResult,
};
use std::sync::Mutex;
use tauri::Manager;

#[derive(Default)]
struct Recent(Mutex<Option<owned_control::Undo>>);

pub(super) fn run(app: &AppHandle, op: &str, id: &str, req: &Value) -> Result<Value, String> {
    if app.try_state::<Recent>().is_none() {
        app.manage(Recent::default());
    }
    let state = app.state::<AppState>();
    let recent = app.state::<Recent>();
    let mut previous = recent
        .0
        .lock()
        .map_err(|_| "本体の登録内容を確認できません。")?;
    let mut conn = database(&state)?;
    let result = match op {
        "ownedManual" => return Ok(json!(owned_control::list(&conn, id, previous.as_ref())?)),
        "owned" => {
            let (result, undo) = owned_control::register(
                &mut conn,
                id,
                req["name"].as_str(),
                req["pending"] == true,
            )?;
            let RegisterOwnedBodyResult::Registered {
                avatar_id,
                display_name,
                ..
            } = result
            else {
                return Ok(json!(result));
            };
            let undo = undo.ok_or("登録の取り消し情報を確認できません。")?;
            let result = json!({"kind":"registered","avatarId":avatar_id,"displayName":display_name,
                "revision":undo.revision()});
            *previous = Some(undo);
            result
        }
        "ownedUndo" | "ownedRelease" => {
            let avatar = req["avatarId"]
                .as_str()
                .ok_or("アバターを指定してください。")?;
            let expected = req["revision"]
                .as_str()
                .ok_or("本体の登録内容を確認してください。")?;
            let undo = if op == "ownedUndo" {
                Some(
                    previous
                        .as_ref()
                        .ok_or("直前の本体登録だけを取り消せます。")?,
                )
            } else {
                None
            };
            owned_control::remove(&mut conn, id, avatar, expected, undo)?;
            *previous = None;
            Value::Null
        }
        _ => return Err("本体の登録操作を確認してください。".into()),
    };
    drop(conn);
    drop(previous);
    state.extension_bridge.notify_library_changed();
    Ok(result)
}
