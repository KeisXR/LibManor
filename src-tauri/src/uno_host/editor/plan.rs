//! Plan additions from registered projects only. A repair requires its own
//! single-project review and never appears in the set eligible for bulk add.
use super::{AppHandle, OpenRoute, bridge, pictures, prepare, projects};
use crate::{
    commands, local_history_registry,
    progress::ProgressGuard,
    unity_projects::{self, UnityProject},
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Read,
    path::Path,
    time::Instant,
};
use tauri::Manager;

const REVIEW: &str = "対象を確認し直してください。追加と参照の修復は別々に行います。";
const CHANGED: &str = "確認後にプロジェクトが変わりました。もう一度確認してください。";
const MANIFEST: &str = "Packages/manifest.json がないか、内容やアクセス権を確認できません。";
const VPM: &str = "VPM の導入状況を確認できません。";
const LINK: &str = "フォルダーやファイルがリンクになっているか、読み取れません。";
const LIMIT: u64 = 4 * 1024 * 1024;

pub(super) struct Review {
    ticket: String,
    created: Instant,
    projects: HashMap<String, Target>,
}

#[derive(PartialEq, Eq)]
struct Target {
    name: String,
    path: String,
    directory_id: String,
    version: String,
    manifest: [u8; 32],
    previous: Option<String>,
}

fn isolated(path: &Path) -> bool {
    #[cfg(debug_assertions)]
    match super::super::isolated_root(true) {
        Ok(Some(root)) => {
            return root
                .parent()
                .and_then(Path::parent)
                .is_some_and(|base| path.starts_with(base) && path != base);
        }
        Err(_) => return false,
        Ok(None) => {}
    }
    let _ = path;
    true
}

fn exists(path: &Path) -> Result<bool, &'static str> {
    match path.symlink_metadata() {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(LINK),
    }
}

// Reject repeated dependency sections or package keys rather than treating the
// last occurrence as authoritative when deciding whether a reference is absent.
#[derive(Deserialize)]
struct Sections {
    #[serde(rename = "dependencies")]
    _deps: Option<Packages>,
    #[serde(rename = "locked")]
    _locked: Option<Packages>,
}
#[derive(Deserialize)]
struct Packages {
    #[serde(rename = "app.vrclibman.unity")]
    _bridge: Option<serde::de::IgnoredAny>,
}
fn read(path: &Path, error: &'static str) -> Result<String, &'static str> {
    if !pictures::real(path, false) {
        return Err(LINK);
    }
    let mut text = String::new();
    fs::File::open(path)
        .and_then(|f| f.take(LIMIT + 1).read_to_string(&mut text))
        .map_err(|_| error)?;
    if text.len() as u64 > LIMIT {
        return Err(error);
    }
    serde_json::from_str::<Sections>(text.strip_prefix('\u{feff}').unwrap_or(&text))
        .map_err(|_| error)?;
    Ok(text)
}

fn inspect(app: &AppHandle, p: &UnityProject, reference: &str) -> Result<Target, &'static str> {
    let path = Path::new(&p.path);
    if !isolated(path) || p.hidden {
        return Err("非表示のプロジェクトです。");
    }
    if p.state != "ok" {
        return Err("プロジェクトが見つからないか、現在読み取れません。");
    }
    if !path.is_absolute()
        || path
            .components()
            .any(|p| p == std::path::Component::ParentDir)
        || path.ancestors().any(|dir| !pictures::real(dir, true))
    {
        return Err(LINK);
    }
    let packages = path.join("Packages");
    if !pictures::real(&packages, true) {
        return Err(LINK);
    }
    if exists(&packages.join(bridge::PACKAGE_NAME))? {
        return Err("プロジェクト内の拡張をそのまま使います。");
    }
    let vpm = packages.join("vpm-manifest.json");
    if exists(&vpm)? {
        match unity_projects::vpm_has_bridge(&read(&vpm, VPM)?) {
            Some(true) => return Err("VPM で管理されている拡張です。"),
            None => return Err(VPM),
            Some(false) => {}
        }
    }
    let manifest = packages.join("manifest.json");
    let text = read(&manifest, MANIFEST)?;
    if manifest
        .symlink_metadata()
        .map_err(|_| MANIFEST)?
        .permissions()
        .readonly()
    {
        return Err("Packages/manifest.json は読み取り専用です。");
    }
    let json: Value = serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(&text))
        .map_err(|_| MANIFEST)?;
    let deps = json.as_object().ok_or(MANIFEST)?.get("dependencies");
    if deps.is_some_and(|v| !v.is_object()) {
        return Err(MANIFEST);
    }
    let previous = match deps.and_then(|d| d.get(bridge::PACKAGE_NAME)) {
        None if !p.bridge_installed => None,
        None => return Err(CHANGED),
        Some(Value::String(old)) if old == reference => return Err("試用版の拡張を導入済みです。"),
        Some(Value::String(old))
            if p.bridge_needs_repair
                && !old
                    .chars()
                    .any(|c| c.is_control() || matches!(c, '\\' | '?' | '#'))
                && unity_projects::foreign_bridge_reference(old, crate::unity::Os::current()) =>
        {
            Some(old.clone())
        }
        Some(_) => return Err("通常版または別の拡張を参照しているため変更しません。"),
    };
    projects::check_launch(app, path)
        .map_err(|_| "同期対象か、同期設定を確認できないプロジェクトです。")?;
    Ok(Target {
        name: p.name.clone(),
        path: p.path.clone(),
        directory_id: local_history_registry::read_dir_file_id(path).ok_or(LINK)?,
        version: p.version.clone(),
        manifest: Sha256::digest(text.as_bytes()).into(),
        previous,
    })
}

fn destination(root: &Path) -> Result<String, String> {
    bridge::manifest_file_reference(&root.join(bridge::PACKAGE_FOLDER).join(bridge::PACKAGE_NAME))
}

pub(super) fn review(app: &AppHandle, root: &Path, request: &Value) -> Result<Value, String> {
    let session = app.state::<OpenRoute>();
    *session.plan.lock().map_err(|_| REVIEW)? = None;
    let id = match &request["id"] {
        Value::Null => None,
        Value::String(id) if unity_projects::valid_project_id(id) => Some(id),
        _ => return Err(REVIEW.into()),
    };
    let reference = destination(root)?;
    let projects = commands::unity_project_list_blocking(app)?.projects;
    let candidates: Vec<_> = projects
        .iter()
        .filter(|p| isolated(Path::new(&p.path)) && id.is_none_or(|id| id == &p.id))
        .collect();
    if id.is_some() && candidates.is_empty() {
        return Err("対象のプロジェクトが見つかりません。".into());
    }
    let mut review = Review {
        ticket: local_history_registry::generate_hex_id(16)?,
        created: Instant::now(),
        projects: HashMap::new(),
    };
    let progress = ProgressGuard::new(app.clone(), "editorPlan");
    let total = candidates.len() as u32;
    let mut rows = Vec::new();
    for (i, p) in candidates.into_iter().enumerate() {
        progress.update(i as u32, total, "Unity 拡張の導入状況を確認しています");
        let mut row = json!({"id":p.id,"name":p.name,"path":p.path,"version":p.version});
        match inspect(app, p, &reference) {
            Err(reason) => {
                row["action"] = json!("skip");
                row["reason"] = json!(reason);
            }
            Ok(target) => {
                if let Some(previous) = &target.previous {
                    row["action"] = json!("repair");
                    if id.is_none() {
                        row["reason"] = json!("別の OS の参照です。個別に確認して修復できます。");
                        rows.push(row);
                        continue;
                    }
                    row["previous"] = json!(previous);
                } else {
                    row["action"] = json!("add");
                }
                review.projects.insert(p.id.clone(), target);
            }
        }
        rows.push(row);
    }
    let result = json!({"plan":review.ticket,"reference":reference, "projects":rows});
    *session.plan.lock().map_err(|_| REVIEW)? = Some(review);
    progress.done_with(total, "Unity 拡張の導入状況を確認しました");
    Ok(result)
}

pub(super) fn apply(app: &AppHandle, root: &Path, request: &Value) -> Result<Value, String> {
    let review = app
        .state::<OpenRoute>()
        .plan
        .lock()
        .map_err(|_| REVIEW)?
        .take()
        .ok_or(REVIEW)?;
    let ids: Vec<String> = serde_json::from_value(request["ids"].clone()).map_err(|_| REVIEW)?;
    let repair = request["repair"].as_bool().ok_or(REVIEW)?;
    if request["plan"] != review.ticket
        || review.created.elapsed().as_secs() >= 900
        || ids.is_empty()
        || (repair && ids.len() != 1)
        || ids.iter().collect::<HashSet<_>>().len() != ids.len()
        || ids.iter().any(|id| {
            !review
                .projects
                .get(id)
                .is_some_and(|t| t.previous.is_some() == repair)
        })
    {
        return Err(REVIEW.into());
    }
    let progress = ProgressGuard::new(app.clone(), "editorApply");
    let total = ids.len() as u32;
    progress.update(0, total, "確認したプロジェクトを調べ直しています");
    let package = prepare(app, root)?;
    let reference = bridge::manifest_file_reference(&package)?;
    let projects = commands::unity_project_list_blocking(app)?.projects;
    let mut results = Vec::new();
    let mut changed = 0;
    for (i, id) in ids.iter().enumerate() {
        progress.update(i as u32, total, "Unity エディタ拡張の参照を設定しています");
        let expected = &review.projects[id];
        let write = || -> Result<(), String> {
            let current = projects.iter().find(|p| &p.id == id).ok_or(CHANGED)?;
            if !super::super::unity_listening(app)
                || inspect(app, current, &reference)? != *expected
            {
                return Err(CHANGED.into());
            }
            bridge::update_project_manifest(Path::new(&expected.path), &package, repair)
        };
        let reason = write().err();
        if reason.is_none() {
            changed += 1;
        }
        results.push(json!({"name":expected.name,"id":id,"path":expected.path,"changed":reason.is_none(),"reason":reason}));
    }
    progress.done_with(total, "Unity 拡張の処理が終了しました");
    Ok(json!({"changed":changed,"projects":results}))
}

// Older native clients request only a confirmed, single addition. They cannot
// bypass the existing-reference checks or opt into repairs via that operation.
pub(super) fn install_one(
    app: &AppHandle,
    root: &Path,
    project: &UnityProject,
) -> Result<(), String> {
    let target = inspect(app, project, &destination(root)?)?;
    if target.previous.is_some() {
        return Err(REVIEW.into());
    }
    let package = prepare(app, root)?;
    bridge::add_to_project_manifest(Path::new(&target.path), &package)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn editor_review_rejects_ambiguous_manifests_without_rewriting_them() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("manifest.json");
        for invalid in [
            r#"{"dependencies":{"app.vrclibman.unity":"1.0.0"},"dependencies":{}}"#,
            r#"{"dependencies":{"app.vrclibman.unity":null,"app.vrclibman.unity":"other"}}"#,
            r#"{"locked":{"app.vrclibman.unity":{}},"locked":{}}"#,
            r#"{"dependencies":"invalid"}"#,
        ] {
            fs::write(&file, invalid).unwrap();
            assert_eq!(read(&file, MANIFEST).unwrap_err(), MANIFEST);
            assert_eq!(fs::read_to_string(&file).unwrap(), invalid);
        }
        let valid = "\u{feff}{\"dependencies\":{\"other\":\"1.0.0\"}}\r\n";
        fs::write(&file, valid).unwrap();
        assert_eq!(read(&file, MANIFEST).unwrap(), valid);
    }
}
