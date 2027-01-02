//! Read-only dependency hints before a desktop inspection. Never reserve a
//! handoff or reuse these checks to authorize inspection or delivery.
use super::{database, files, projects};
use crate::{
    AppState,
    asset_set_import::{self, AssetSetImportSelection},
    commands as api, db,
    unity_import::{self, UnityPackageList, UnityTarget},
};
use serde_json::{Value, json};
use std::{collections::HashSet, path::Path};
use tauri::{AppHandle, Manager};

// Same recovery path as commands::Destination::capture in the desktop UI.
const CHANGED: &str = "渡す先の Unity または設定が変わりました。もう一度選んでください";
const INVALID: &str = "登録済みの Unity パッケージを選び直してください。";

fn target(req: &Value) -> Result<UnityTarget, String> {
    if !matches!(req.get("useAssociation"), None | Some(Value::Bool(false)))
        || req.get("unlinked").is_some()
        || req.get("librarySource").is_some()
    {
        return Err(INVALID.into());
    }
    let target: UnityTarget = serde_json::from_value(req["target"].clone()).map_err(|_| CHANGED)?;
    if target.pid == 0
        || target
            .window
            .parse::<usize>()
            .ok()
            .is_none_or(|w| w == 0 || w.to_string() != target.window)
    {
        return Err(CHANGED.into());
    }
    Ok(target)
}

// instance_project returns None both for an unknown registration and a
// vanished window. Only an unscoped, still-running window can skip the check.
fn check_destination(
    expected: Option<&str>,
    actual: Option<&str>,
    still_open: impl FnOnce() -> bool,
) -> Result<(), String> {
    if expected.is_some() && actual != expected || actual.is_none() && !still_open() {
        return Err(CHANGED.into());
    }
    Ok(())
}

fn check_entries(list: &UnityPackageList, entries: &[String]) -> Result<(), String> {
    if list.truncated
        || !matches!(list.kind, "package" | "zip")
        || entries.is_empty()
        || entries.len() > asset_set_import::MAX_PREPARE_PACKAGES
    {
        return Err(INVALID.into());
    }
    // Removing a matched key also rejects duplicate selections. An archive
    // with two entries at the same path is ambiguous even for a single pick.
    let mut available: HashSet<_> = list.packages.iter().map(|p| p.entry.as_str()).collect();
    if available.len() != list.packages.len()
        || !entries.iter().all(|e| available.remove(e.as_str()))
    {
        return Err(INVALID.into());
    }
    Ok(())
}

fn selections(
    app: &AppHandle,
    root: &Path,
    req: &Value,
    target: &UnityTarget,
) -> Result<Vec<AssetSetImportSelection>, String> {
    let request = req["requestId"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 80)
        .ok_or("検査の識別子が正しくありません")?;
    let state = app.state::<AppState>();
    if let Some(set) = req.get("setId") {
        let set = set.as_str().ok_or(INVALID)?;
        let selected: Vec<AssetSetImportSelection> =
            serde_json::from_value(req["files"].clone()).map_err(|_| INVALID)?;
        if selected.iter().any(|f| f.booth_id.trim() != f.booth_id) {
            return Err(INVALID.into());
        }
        // Only the DB snapshot belongs under the lock. Ownership, archive
        // listings and cross-file duplicate checks can touch remote storage.
        let ctx = asset_set_import::load_set_context(&*database(&state)?, set)?;
        asset_set_import::validate_prepare_request(&ctx, &selected, request, Some(target))?;
        return Ok(selected);
    }
    let booth = req["id"].as_str().ok_or(INVALID)?;
    let file = req["path"].as_str().ok_or(INVALID)?;
    let entries: Vec<String> = match req.get("entries") {
        Some(values) => serde_json::from_value(values.clone()).map_err(|_| INVALID)?,
        None => vec![req["entry"].as_str().ok_or(INVALID)?.to_owned()],
    };
    db::require_product(&*database(&state)?, booth)?;
    files::verify_unity(app, root, &state, req, file)?;
    let (library, remote) = api::library_roots(app)?;
    let source = unity_import::allowed_source(file, &library, &remote)?;
    check_entries(&unity_import::list_packages(&source)?, &entries)?;
    Ok(vec![AssetSetImportSelection {
        booth_id: booth.to_owned(),
        path: file.to_owned(),
        entries,
    }])
}

pub(super) async fn execute(app: &AppHandle, root: &Path, req: Value) -> Result<Value, String> {
    let handle = app.clone();
    let root = root.to_owned();
    let (project, selected) = tokio::task::spawn_blocking(move || -> Result<_, String> {
        let target = target(&req)?;
        let expected = projects::project_scope(&req)?;
        let selected = selections(&handle, &root, &req, &target)?;
        let project = api::instance_project(&handle, Some(&target)).filter(|p| !p.hidden);
        check_destination(expected, project.as_ref().map(|p| p.id.as_str()), || {
            unity_import::running_instances()
                .iter()
                .any(|i| i.window == target.window && i.pid == target.pid)
        })?;
        Ok((project, selected))
    })
    .await
    .map_err(|_| "パッケージの依存関係を確認できません。")??;
    let id = project.as_ref().map(|p| p.id.clone());
    let name = project.map(|p| p.name);
    let hints = projects::dependencies(app, id.clone(), selected).await;
    Ok(json!({"projectId":id,"projectName":name,"dependencies":hints}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_registered_unity_requests_with_an_explicit_window_are_eligible() {
        let req = json!({"target":{"pid":7,"window":"12"},"useAssociation":false});
        assert_eq!(target(&req).unwrap().pid, 7);
        for bad in [
            json!(null),
            json!({"pid":0,"window":"12"}),
            json!({"pid":7,"window":"0"}),
            json!({"pid":7,"window":"012"}),
            json!({"pid":7,"window":12}),
        ] {
            assert_eq!(target(&json!({"target":bad})).unwrap_err(), CHANGED);
        }
        for (key, value) in [
            ("useAssociation", json!(true)),
            ("useAssociation", json!("false")),
            ("unlinked", json!(false)),
            ("librarySource", json!(null)),
        ] {
            let mut invalid = req.clone();
            invalid[key] = value;
            assert!(target(&invalid).is_err());
        }
    }

    #[test]
    fn only_a_live_unscoped_destination_may_be_unknown() {
        assert!(check_destination(None, None, || true).is_ok());
        assert!(check_destination(Some("A"), Some("A"), || unreachable!()).is_ok());
        assert!(check_destination(None, Some("A"), || unreachable!()).is_ok());
        for (expected, actual, open) in [
            (None, None, false),
            (Some("A"), None, true),
            (Some("A"), Some("B"), true),
        ] {
            assert_eq!(
                check_destination(expected, actual, || open).unwrap_err(),
                CHANGED
            );
        }
    }

    #[test]
    fn requires_complete_unambiguous_package_paths_and_unique_selections() {
        let entry = |path: &str| unity_import::UnityPackageEntry {
            entry: path.into(),
            name: "A.unitypackage".into(),
            size: 1,
        };
        let a = "one/A.unitypackage";
        let b = "two/A.unitypackage";
        let mut list = UnityPackageList {
            path: "test.zip".into(),
            kind: "zip",
            packages: vec![entry(a), entry(b)],
            truncated: false,
            destination: None,
        };
        assert!(check_entries(&list, &[b.into(), a.into()]).is_ok());
        assert!(check_entries(&list, &[]).is_err());
        assert!(check_entries(&list, &["A.unitypackage".into()]).is_err());
        assert!(check_entries(&list, &[a.into(), a.into()]).is_err());
        list.packages.push(entry(a));
        assert!(check_entries(&list, &[a.into()]).is_err());
        list.packages = vec![entry("")];
        list.kind = "package";
        assert!(check_entries(&list, &[String::new()]).is_ok());
        list.truncated = true;
        assert!(check_entries(&list, &[String::new()]).is_err());
        list.truncated = false;
        list.kind = "loose";
        assert!(check_entries(&list, &[String::new()]).is_err());
    }
}
