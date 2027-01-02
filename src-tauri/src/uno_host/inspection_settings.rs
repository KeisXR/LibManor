//! Trial settings for the interactive Unity handoff. Never run unrelated
//! folder, presence or remote settings through the general settings form.
use super::{Trial, database};
use crate::{AppState, db, model::ImportConfirmation, unity_handoff::Registry};
use rusqlite::Connection;
use serde_json::{Value, json};
use tauri::{AppHandle, Manager};

const INVALID: &str = "変更する検査設定を一つだけ選んでください。";
const CONFIRM: &str = "検査設定の変更内容を確認してください。";

#[derive(Debug, PartialEq, Eq)]
enum Change {
    Confirmation(ImportConfirmation),
    WindowsScan(bool),
}

fn parse(req: &Value) -> Result<Option<Change>, String> {
    let fields = req.as_object().ok_or(INVALID)?;
    if req["op"] != "inspectionSettings"
        || fields
            .keys()
            .any(|key| !matches!(key.as_str(), "op" | "patch" | "confirmed"))
    {
        return Err(INVALID.into());
    }
    if fields.len() == 1 {
        return Ok(None);
    }
    let patch = req["patch"]
        .as_object()
        .filter(|p| p.len() == 1)
        .ok_or(INVALID)?;
    if req["confirmed"] != true {
        return Err(CONFIRM.into());
    }
    let change = match (patch.get("importConfirmation"), patch.get("windowsAvScan")) {
        (Some(level @ Value::String(_)), None) => {
            Change::Confirmation(serde_json::from_value(level.clone()).map_err(|_| INVALID)?)
        }
        (None, Some(Value::Bool(on))) => Change::WindowsScan(*on),
        _ => return Err(INVALID.into()),
    };
    Ok(Some(change))
}

// Every edit is a single atomic settings-row update. An unchanged value
// should not cause a write or invalidate an ongoing inspection.
fn apply(conn: &mut Connection, change: Option<Change>) -> Result<(Value, bool), String> {
    let mut level = db::import_confirmation(conn)?;
    let mut scan = db::windows_av_scan(conn)?;
    let changed = match change {
        Some(Change::Confirmation(next)) if next != level => {
            db::set_import_confirmation(conn, next)?;
            level = next;
            true
        }
        Some(Change::WindowsScan(next)) if next != scan => {
            db::set_windows_av_scan(conn, next)?;
            scan = next;
            true
        }
        _ => false,
    };
    Ok((
        json!({
            "importConfirmation": level,
            "windowsAvScan": scan,
            "windowsAvScanSupported": cfg!(windows)
        }),
        changed,
    ))
}

fn finish((settings, changed): (Value, bool), registry: &Registry) -> Value {
    if changed {
        // Same revocation as commands::update_settings, including reviews
        // waiting for user consent and any in-flight MCP inspection.
        registry.invalidate_scans();
    }
    settings
}

pub(super) fn execute(app: &AppHandle, req: &Value) -> Result<Value, String> {
    if app.try_state::<Trial>().is_none() {
        return Err("検査設定は Windows 試用版で利用できます。".into());
    }
    let change = parse(req)?;
    let saved = {
        let state = app.state::<AppState>();
        let mut conn = database(&state)?;
        apply(&mut conn, change)?
    };
    Ok(finish(saved, &app.state::<Registry>()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::Ordering;

    fn edit(patch: Value) -> Value {
        json!({"op":"inspectionSettings", "confirmed":true, "patch":patch})
    }

    #[test]
    fn accepts_only_a_confirmed_single_typed_change() {
        assert_eq!(parse(&json!({"op":"inspectionSettings"})).unwrap(), None);
        for req in [
            json!({"op":"inspectionSettings", "id":"other"}),
            json!({"op":"inspectionSettings", "confirmed":true}),
            json!({"op":"inspectionSettings", "confirmed":true, "extra":1, "patch":{"windowsAvScan":true}}),
            json!({"op":"other", "confirmed":true, "patch":{"windowsAvScan":true}}),
            edit(Value::Null),
            edit(json!({})),
            edit(json!([{"windowsAvScan":true}])),
            edit(json!({"windowsAvScan":false,"importConfirmation":"standard"})),
            edit(json!({"windowsAvScanSupported":true})),
            edit(json!({"remoteAutoSync":true})),
            edit(json!({"windowsAvScan":null})),
            edit(json!({"windowsAvScan":"1"})),
            edit(json!({"windowsAvScan":1})),
            edit(json!({"importConfirmation":null})),
            edit(json!({"importConfirmation":"never"})),
            edit(json!({"importConfirmation":{"strict":null}})),
        ] {
            assert!(parse(&req).is_err(), "{req}");
        }
        for confirmed in [json!(false), json!("true"), json!(1), Value::Null] {
            let req = json!({"op":"inspectionSettings","patch":{"windowsAvScan":true},"confirmed":confirmed});
            assert_eq!(parse(&req).unwrap_err(), CONFIRM);
        }
        assert_eq!(
            parse(&json!({"op":"inspectionSettings","patch":{"importConfirmation":"minimal"}}))
                .unwrap_err(),
            CONFIRM
        );
    }

    #[test]
    fn levels_leave_other_settings_untouched_and_invalidate_only_on_change() {
        let mut conn = db::open_memory().unwrap();
        // Invalid for the general form. An inspection change must not consult,
        // normalize or probe either setting.
        db::set_setting(&conn, "remote_auto_sync", "1").unwrap();
        db::set_setting(&conn, "confidence_threshold", "2.5").unwrap();
        let registry = Registry::default();
        let active = registry.begin_mcp(None).unwrap();
        let before = conn.total_changes();
        assert_eq!(
            finish(apply(&mut conn, None).unwrap(), &registry),
            json!({
                "importConfirmation":"standard","windowsAvScan":false,"windowsAvScanSupported":cfg!(windows)
            })
        );
        let same = parse(&edit(json!({"importConfirmation":"standard"}))).unwrap();
        finish(apply(&mut conn, same).unwrap(), &registry);
        assert_eq!(conn.total_changes(), before);
        assert!(!active.load(Ordering::Acquire));
        for level in ["strict", "minimal", "standard"] {
            let change = parse(&edit(json!({"importConfirmation":level}))).unwrap();
            let result = finish(apply(&mut conn, change).unwrap(), &registry);
            assert_eq!(result["importConfirmation"], level);
            assert_eq!(result["windowsAvScan"], false);
            assert!(active.load(Ordering::Acquire));
        }
        assert_eq!(conn.total_changes(), before + 3);
        assert_eq!(
            db::setting(&conn, "remote_auto_sync").unwrap().as_deref(),
            Some("1")
        );
        assert_eq!(
            db::setting(&conn, "confidence_threshold")
                .unwrap()
                .as_deref(),
            Some("2.5")
        );
        assert!(db::setting(&conn, "windows_av_scan").unwrap().is_none());
    }

    #[test]
    fn explicit_av_opt_in_obeys_platform_support_and_keeps_the_level() {
        let mut conn = db::open_memory().unwrap();
        db::set_setting(&conn, "import_confirmation", "strict").unwrap();
        let registry = Registry::default();
        let active = registry.begin_mcp(None).unwrap();
        let on = parse(&edit(json!({"windowsAvScan":true}))).unwrap();
        let result = apply(&mut conn, on);
        if cfg!(windows) {
            let saved = finish(result.unwrap(), &registry);
            assert_eq!(saved["windowsAvScan"], true);
            assert!(active.load(Ordering::Acquire));
            assert!(db::windows_av_scan(&conn).unwrap());
            let off = parse(&edit(json!({"windowsAvScan":false}))).unwrap();
            assert_eq!(
                finish(apply(&mut conn, off).unwrap(), &registry)["windowsAvScan"],
                false
            );
        } else {
            assert!(result.is_err());
            assert!(!active.load(Ordering::Acquire));
        }
        assert!(!db::windows_av_scan(&conn).unwrap());
        assert_eq!(
            db::import_confirmation(&conn).unwrap(),
            ImportConfirmation::Strict
        );
    }
}
