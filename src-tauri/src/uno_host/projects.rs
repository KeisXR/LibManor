//! Project display and handoff hints for the private desktop channel.
//! The ordinary launch route only reads sync registrations. Explicit trial
//! sync sessions and managed Unity launches live in the sibling sync module.
use crate::{
    commands as api, unity_bridge, unity_index_jobs as jobs, unity_index_store as store,
    unity_projects::{self, ProjectDestination, UnityProject},
};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::Path;
use std::time::Instant;
use tauri::{AppHandle, Manager};
use vcc_git_sync::{pathsafe, registry};

// An omitted project is the normal library route. A malformed project must
// never silently turn a detail-page request into that unrestricted route.
pub(super) fn project_scope(req: &Value) -> Result<Option<&str>, String> {
    req.get("projectId")
        .map(|value| {
            value
                .as_str()
                .filter(|id| unity_projects::valid_project_id(id))
                .ok_or_else(|| "渡す先のプロジェクトを確認してください。".to_string())
        })
        .transpose()
}

pub(super) fn inspection_scope(req: &Value) -> Result<Option<&str>, String> {
    let project = project_scope(req)?;
    // Set imports always use Unity, so they do not call launch_mode. A
    // project-bound request must select a window in both import routes.
    if project.is_some()
        && (req["target"].is_null()
            || !matches!(req.get("useAssociation"), None | Some(Value::Bool(false))))
    {
        return Err("このプロジェクトを開いている Unity を選び直してください。".into());
    }
    Ok(project)
}

pub(super) fn check_destination(
    db: &rusqlite::Connection,
    expected: &str,
    captured: Option<&str>,
) -> Result<(), String> {
    // Destination::capture already resolves the heading, version and actual
    // directory, including hidden registrations for ambiguity. Check the
    // visibility flag without rescanning project folders. ALCOM projects
    // need not have a stored row unless they have been hidden or edited.
    if captured != Some(expected)
        || crate::db::stored_unity_projects(db)?
            .iter()
            .any(|project| project.id == expected && project.hidden)
    {
        return Err(
            "渡す先のプロジェクトが一致しません。Unity を確認して、もう一度選んでください。".into(),
        );
    }
    Ok(())
}

fn need_destinations(count: usize, scoped: bool, launch: bool, trial: bool) -> bool {
    if scoped {
        // Even with no editor, distinguish a closed project from a missing one.
        true
    } else if launch {
        count == 0 && trial
    } else {
        count >= 2
    }
}

fn scoped_reply(
    status: ProjectDestination,
    windows: &[crate::unity_import::UnityInstance],
    id: &str,
) -> Value {
    use ProjectDestination::*;
    // Only a verified window is a candidate. Paths, scene names and other
    // editors are not needed in this response.
    let mut instances = vec![];
    let label = match status {
        Ready(index) => {
            let w = &windows[index];
            instances.push(json!({
                "window": w.window, "pid": w.pid, "version": w.version, "projectId": id
            }));
            "ready"
        }
        Closed => "closed",
        Different => "different",
        Ambiguous => "ambiguous",
        Unknown => "unknown",
        Changed => "changed",
    };
    json!({"projectStatus":label, "instances":instances, "projects":[], "linkedProjectIds":[]})
}

fn launch_candidate(p: &UnityProject, project: Option<&str>) -> bool {
    project.is_none_or(|id| id == p.id)
        && !p.hidden
        && p.state == "ok"
        && p.running == "closed"
        && p.editor_available
        && !p.version.is_empty()
}

async fn launch_ids(
    app: &AppHandle,
    projects: &[UnityProject],
    project: Option<&str>,
) -> Vec<String> {
    let candidates: Vec<_> = projects
        .iter()
        .filter(|p| launch_candidate(p, project))
        .map(|p| (p.id.clone(), p.path.clone()))
        .collect();
    if candidates.is_empty() {
        return vec![];
    }
    let app = app.clone();
    // Unknown registration status cannot authorize even a suggestion.
    tokio::task::spawn_blocking(move || {
        let keys = protected_keys(&app)?;
        Ok::<_, String>(
            candidates
                .into_iter()
                .filter(|(_, path)| !sync_blocked(&keys, path))
                .map(|(id, _)| id)
                .collect(),
        )
    })
    .await
    .ok()
    .and_then(Result::ok)
    .unwrap_or_default()
}

// Keep the ordinary zero/single-window shortcut. A project detail page
// needs a positive match even for one window, and may need to launch its
// own project while a different Unity window is already running.
pub(super) async fn destinations(
    app: &AppHandle,
    booth_id: Option<&str>,
    launch: bool,
    project: Option<&str>,
) -> Value {
    let instances = crate::unity_import::running_instances();
    let mut out = if let Some(id) = project {
        scoped_reply(ProjectDestination::Unknown, &[], id)
    } else {
        json!({"instances": instances, "projects": [], "linkedProjectIds": []})
    };
    let trial = app.try_state::<super::Trial>().is_some();
    if !need_destinations(instances.len(), project.is_some(), launch, trial) {
        return out;
    }
    // The scoped path verifies its selected window below. Keep the original
    // caption state so that a different folder and an unknown one stay distinct.
    let Ok(list) = api::unity_project_catalog(app.clone()).await else {
        return out;
    };
    let list = if let Some(id) = project {
        let id = id.to_owned();
        let Ok((list, reply)) = tokio::task::spawn_blocking(move || {
            let status = unity_projects::project_destination(
                &list.projects,
                &instances,
                &id,
                crate::unity_project_process::verify,
            );
            (list, scoped_reply(status, &instances, &id))
        })
        .await
        else {
            return out;
        };
        out = reply;
        list
    } else if !instances.is_empty() {
        // A preferred window must actually be running the linked project.
        // Leave unverified windows available for explicit manual selection.
        let Ok((list, ids)) = tokio::task::spawn_blocking(move || {
            let ids = linked_windows(
                &list.projects,
                &instances,
                crate::unity_project_process::snapshot(),
            );
            (list, ids)
        })
        .await
        else {
            return out;
        };
        for (row, id) in ids.into_iter().enumerate() {
            out["instances"][row]["projectId"] = json!(id);
        }
        list
    } else {
        list
    };
    let mut allowed = Vec::new();
    if launch && trial && (project.is_none() || out["projectStatus"] == "closed") {
        allowed = launch_ids(app, &list.projects, project).await;
        if allowed.is_empty() && project.is_none() {
            return out;
        }
    }
    out["projects"] = destination_rows(&list.projects, project, &allowed);
    if !allowed.is_empty() {
        out["launchProjectIds"] = json!(allowed);
    }
    if let Some(id) = booth_id {
        let state = app.state::<crate::AppState>();
        let links = super::database(&state).and_then(|db| {
            Ok((
                crate::db::product_avatar_ids(&db, id)?
                    .into_iter()
                    .collect(),
                crate::db::product_is_world(&db, id)?,
            ))
        });
        if let Ok((avatars, world)) = links {
            let linked = unity_projects::projects_for_product(list.projects, &avatars, world);
            out["linkedProjectIds"] = json!(linked.iter().map(|p| &p.id).collect::<Vec<_>>());
        }
    }
    out
}

// Show the registered folder only in the launch picker. A hidden namesake
// can prevent a safe handoff but must not expose its identity or its path.
fn destination_rows(projects: &[UnityProject], project: Option<&str>, allowed: &[String]) -> Value {
    let mut counts = HashMap::new();
    if !allowed.is_empty() {
        for p in projects {
            *counts.entry((&p.name, &p.version)).or_insert(0usize) += 1;
        }
    }
    let allowed: std::collections::HashSet<_> = allowed.iter().collect();
    let rows = projects
        .iter()
        .filter(|p| !p.hidden && project.is_none_or(|id| id == p.id))
        .map(|p| {
            let mut row = json!({
                "id": p.id, "name": p.name, "version": p.version, "state": p.state,
                "kind": p.kind, "running": p.running, "avatars": p.avatars,
                "editorAvailable": p.editor_available
            });
            if allowed.contains(&p.id) {
                row["path"] = json!(p.path);
                row["launchAmbiguous"] = json!(counts[&(&p.name, &p.version)] > 1);
            }
            row
        })
        .collect();
    Value::Array(rows)
}

fn linked_windows(
    projects: &[UnityProject],
    windows: &[crate::unity_import::UnityInstance],
    verify: impl Fn(u32, &str) -> crate::unity_project_process::ProjectMatch,
) -> Vec<Option<String>> {
    let start = Instant::now();
    windows
        .iter()
        .map(|w| {
            let project = unity_projects::project_for_heading(projects, &w.heading, &w.version)?;
            (!project.hidden
                && start.elapsed() < unity_projects::READ_TIMEOUT
                && verify(w.pid, &project.path)
                    == crate::unity_project_process::ProjectMatch::Ready)
                .then(|| project.id.clone())
        })
        .collect()
}

// Show the last scan time in the list without walking any Assets trees.
// An unavailable index must not prevent detection or hide a successful edit.
pub(super) async fn list(app: &AppHandle, mut list: unity_projects::UnityProjectList) -> Value {
    let state = app.state::<crate::AppState>();
    for project in &mut list.projects {
        if let Some(path) = &project.thumbnail_path
            && !super::pictures::managed(&state.project_thumbs_dir, &project.id, path)
        {
            project.thumbnail_path = None;
            project.thumbnail_source = None;
            project.thumbnail_version = None;
        }
    }
    let trial = app.try_state::<super::Trial>().is_some();
    let paths: Vec<_> = list
        .projects
        .iter()
        .enumerate()
        .filter(|(_, p)| trial && !p.hidden && p.state == "ok")
        .map(|(i, p)| (i, p.path.clone()))
        .collect();
    let app = app.clone();
    let hints = tokio::task::spawn_blocking(move || {
        let times = if jobs::index_path(&app).is_ok_and(|p| p.is_file()) {
            jobs::read(&app, store::scan_states).ok()
        } else {
            None
        };
        // Read the local registry once. Cache canonical aliases for this list
        // only, and always enforce the current registration again at launch.
        let blocked: Vec<_> = if paths.is_empty() {
            Vec::new()
        } else {
            let keys = protected_keys(&app);
            paths
                .into_iter()
                .filter_map(|(i, path)| {
                    let blocked = match &keys {
                        Err(_) => true,
                        Ok(keys) => sync_blocked(keys, &path),
                    };
                    blocked.then_some(i)
                })
                .collect()
        };
        (times, blocked)
    })
    .await;
    let mut out = json!(list);
    let Ok((times, blocked)) = hints else {
        return out;
    };
    for i in blocked {
        out["projects"][i]["syncBlocked"] = json!(true);
    }
    if let Some(times) = times {
        for (i, project) in list.projects.iter().enumerate() {
            if let Some(state) = times.get(&project.id) {
                out["projects"][i]["scannedAt"] = json!(state.scanned_at);
            }
        }
    }
    out
}

fn deferred(id: &str) -> bool {
    jobs::snapshot_deferred(Instant::now()).contains_key(id)
}

// The shared launch and scan commands already perform a fresh discovery.
// Check visibility here without making them enumerate every folder twice.
// An ALCOM-only project has no stored row until it is edited or hidden.
pub(super) fn require_visible_registration(
    db: &rusqlite::Connection,
    id: &str,
) -> Result<(), String> {
    if !unity_projects::valid_project_id(id) {
        return Err("プロジェクトが見つかりません。".into());
    }
    if crate::db::stored_unity_projects(db)?
        .iter()
        .any(|p| p.id == id && p.hidden)
    {
        return Err("この操作を行うにはプロジェクトを一覧に戻してください。".into());
    }
    Ok(())
}

pub(super) fn visible_project(app: &AppHandle, id: &str) -> Result<UnityProject, String> {
    if !unity_projects::valid_project_id(id) {
        return Err("プロジェクトが見つかりません。".into());
    }
    api::unity_project_list_blocking(app)?
        .projects
        .into_iter()
        .find(|p| p.id == id && p.state == "ok" && !p.hidden)
        .ok_or_else(|| "このプロジェクトを読めません。一覧を再検出してください。".into())
}

pub(crate) fn avatar_project(app: &AppHandle, id: &str) -> Result<UnityProject, String> {
    let project = visible_project(app, id)?;
    if project.kind == "world" {
        return Err("ワールド以外のプロジェクトを選んでください。".into());
    }
    Ok(project)
}

// The desktop trial has no background indexer. Before presenting a saved result,
// compare the same bounded tree and manifest stamps used by the 2.x worker.
fn current(app: &AppHandle, project: &UnityProject) -> Result<bool, String> {
    Ok(current_scan(app, project)?.is_some())
}

fn current_scan(
    app: &AppHandle,
    project: &UnityProject,
) -> Result<Option<store::ProjectScanState>, String> {
    if deferred(&project.id) {
        return Ok(None);
    }
    let saved = jobs::read(app, |db| store::project_scan_state(db, &project.id))?;
    let Some(saved) = saved.filter(|s| !s.stale) else {
        return Ok(None);
    };
    let stamps = store::project_stamps(Path::new(&project.path));
    Ok((stamps.0.is_some() && !jobs::project_needs_scan(Some(&saved), stamps)).then_some(saved))
}

fn entry_hint(hit: &store::EntryInstall) -> Value {
    if hit.verdict == crate::unity_index::Verdict::Missing && hit.matched > 0 {
        json!("sharedMatch")
    } else {
        json!(hit.verdict)
    }
}

// Map by full entry from the verified listing. A display basename cannot
// distinguish two editions in different directories of the same archive.
fn entry_hints(
    entries: &[String],
    found: &std::collections::HashMap<String, store::EntryInstall>,
) -> Vec<Option<Value>> {
    let mut counts = std::collections::HashMap::new();
    for entry in entries {
        *counts.entry(entry).or_insert(0) += 1;
    }
    entries
        .iter()
        .map(|entry| {
            if entry.is_empty() || counts[entry] != 1 {
                return None;
            }
            found.get(entry).map(entry_hint)
        })
        .collect()
}

// Display only. Missing or changing scan data must not block the picker,
// preselect entries or authorize a transfer. Never initiate a scan here.
pub(super) async fn archive_hints(
    app: &AppHandle,
    project: &str,
    booth: String,
    list: crate::unity_import::UnityPackageList,
    stamp: String,
) -> Option<(i64, Vec<Option<Value>>)> {
    if list.kind != "zip" || list.truncated || list.packages.len() < 2 {
        return None;
    }
    let app = app.clone();
    let id = project.to_owned();
    tokio::task::spawn_blocking(move || {
        let project = visible_project(&app, &id).ok()?;
        let scan = current_scan(&app, &project).ok()??;
        if !scan.complete {
            return None;
        }
        let entries: Vec<_> = list.packages.into_iter().map(|p| p.entry).collect();
        let source = Path::new(&list.path);
        let found = jobs::read(&app, |db| {
            store::project_entry_verdicts(db, &id, &booth, source, &entries)
        })
        .ok()?;
        let hints = entry_hints(&entries, &found);
        if !hints.iter().any(Option::is_some) || current_scan(&app, &project).ok()? != Some(scan) {
            return None;
        }
        let meta = std::fs::symlink_metadata(source).ok()?;
        if !meta.is_file() || format!("{}:{:?}", meta.len(), meta.modified().ok()) != stamp {
            return None;
        }
        Some((scan.scanned_at, hints))
    })
    .await
    .ok()?
}

// A source is an archive, not the basename of an entry within it. Keep only
// one-to-one registrations. A remote copy or a local-only link has no edition.
#[derive(Default)]
pub(crate) struct Editions {
    by_path: HashMap<(String, String), (String, String)>,
}

impl Editions {
    pub(crate) fn from_files(files: &[crate::db::PackageFileRow]) -> Self {
        Self::new(files.iter().map(|f| {
            (
                f.booth_id.as_str(),
                f.local_path.as_deref().unwrap_or_default(),
                f.filename.as_str(),
                f.variation.as_str(),
            )
        }))
    }

    fn new<'a>(rows: impl Iterator<Item = (&'a str, &'a str, &'a str, &'a str)>) -> Self {
        let mut paths = HashMap::new();
        let mut labels = HashMap::new();
        for (booth, path, file, variation) in rows {
            let key = crate::normalize::nfkc(variation.trim()).to_lowercase();
            *labels.entry((booth, file, key.clone())).or_insert(0usize) += 1;
            if Path::new(path).is_absolute() {
                paths
                    .entry((booth, jobs::path_key(path)))
                    .and_modify(|v| *v = None)
                    .or_insert(Some((file, variation, key)));
            }
        }
        let mut result = Self::default();
        for ((booth, path), row) in paths {
            let Some((file, variation, key)) = row else {
                continue;
            };
            if labels[&(booth, file, key)] != 1
                || crate::library_files::safe_filename(file).as_deref() != Some(file)
                || crate::library_files::clean_variation(variation).as_deref() != Some(variation)
                || variation.chars().chain(file.chars()).any(|c| {
                    matches!(c, '\u{061c}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' |
                        '\u{2060}'..='\u{2069}' | '\u{feff}')
                })
            {
                continue;
            }
            result.by_path.insert(
                (booth.to_owned(), path),
                (file.to_owned(), variation.to_owned()),
            );
        }
        result
    }

    fn get(&self, booth: &str, path: &str) -> Option<&(String, String)> {
        self.by_path.get(&(booth.to_owned(), jobs::path_key(path)))
    }
}

fn display(data: api::ProjectContentsView) -> Value {
    let mut out = json!(data);
    for (i, product) in data.products.iter().enumerate() {
        if let Some(note) = &product.version {
            out["products"][i]["versionText"] = json!(unity_bridge::version_text(note));
        }
        if data.scanned_at.is_some() && data.complete && !data.stale {
            for (j, package) in product.packages.iter().enumerate() {
                if let Some((file, variation)) =
                    data.editions.get(&product.booth_id, &package.source_path)
                {
                    let item = &mut out["products"][i]["packages"][j];
                    item["file"] = json!(file);
                    item["variation"] = json!(variation);
                }
            }
        }
    }
    out
}

// Keep the core's order and eligibility. The project page already has product
// titles, links and avatar coverage, and never needs ItemView's file paths.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Suggestion {
    booth_id: String,
    local_files: u32,
    via_base_body: bool,
    probe_remote: bool,
}

// load_avatar(..., false) already reports local files and whether a remote
// has been checked. Leave remote access to visible rows on the desktop.
fn needs_remote(local_files: u32, configured: bool, checked: bool, downloads: usize) -> bool {
    local_files == 0 && configured && !checked && downloads > 0
}

fn suggestion_preview(
    requested: bool,
    kind: &str,
    data: &store::ProjectContents,
    load: impl FnOnce() -> Vec<Suggestion>,
) -> Option<Vec<Suggestion>> {
    (requested && kind != "world" && store::absence_known(data)).then(load)
}

fn hidden_request(req: &Value) -> Result<String, String> {
    req["id"]
        .as_str()
        .filter(|id| {
            req["op"] == "hiddenProjectContents"
                && req.as_object().is_some_and(|fields| fields.len() == 2)
                && unity_projects::valid_project_id(id)
        })
        .map(str::to_owned)
        .ok_or_else(|| "非表示のプロジェクトを一覧から選び直してください。".into())
}

fn hidden_display(id: &str, data: api::ProjectContentsView, hold: bool) -> Value {
    use crate::unity_index::Verdict;
    let included = |v| matches!(v, Verdict::Installed | Verdict::Partial);
    let mut products = Vec::new();
    if data.scanned_at.is_some() && !data.stale && !hold {
        for product in data.products.iter().filter(|p| included(p.verdict)) {
            // Deliberately omit source paths, thumbnails, links, editions and
            // uninstalled packages. This page cannot initiate an import.
            let packages: Vec<_> = product
                .packages
                .iter()
                .filter(|p| included(p.verdict))
                .map(|p| json!({"name":p.name}))
                .collect();
            products.push(json!({
                "boothId":product.booth_id, "title":product.title, "category":product.category,
                "verdict":product.verdict, "adjusted":product.adjusted,
                "versionText":product.version.as_ref().map(unity_bridge::version_text),
                "packages":packages
            }));
        }
    }
    json!({"id":id, "scannedAt":data.scanned_at, "complete":data.complete,
        "stale":data.stale, "deferred":hold, "products":products})
}

fn hidden_selection<'a>(
    projects: &'a [UnityProject],
    id: &str,
) -> Result<&'a UnityProject, String> {
    let mut matches = projects.iter().filter(|p| p.id == id);
    match (matches.next(), matches.next()) {
        (Some(p), None) if p.hidden && p.state == "ok" => Ok(p),
        _ => Err("非表示のプロジェクトを読めません。一覧を再検出してください。".into()),
    }
}

pub(super) async fn hidden_contents(app: &AppHandle, req: &Value) -> Result<Value, String> {
    let id = hidden_request(req)?;
    let app = app.clone();
    tokio::task::spawn_blocking(move || {
        let list = api::unity_project_list_blocking(&app)?;
        let project = hidden_selection(&list.projects, &id)?;
        let data = saved_contents(&app, project)?;
        Ok(hidden_display(
            &id,
            api::project_contents_view(&app, data)?,
            deferred(&id),
        ))
    })
    .await
    .map_err(|_| "照合結果を読み込めません。".to_string())?
}

fn saved_contents(
    app: &AppHandle,
    project: &UnityProject,
) -> Result<store::ProjectContents, String> {
    let mut data = jobs::read(app, |db| store::project_contents(db, &project.id))?;
    if data.scanned_at.is_some() && !current(app, project)? {
        data.stale = true;
        data.products.clear();
    }
    Ok(data)
}

pub(super) async fn contents(
    app: &AppHandle,
    id: String,
    suggestions: bool,
) -> Result<Value, String> {
    let app = app.clone();
    tokio::task::spawn_blocking(move || {
        let project = visible_project(&app, &id)?;
        let data = saved_contents(&app, &project)?;
        // Computing suggestions can load several avatar views. Only do this for
        // the explicit candidate filter and reuse this exact scan snapshot.
        let candidates = suggestion_preview(suggestions, project.kind, &data, || {
            api::project_suggestions(&app, &project, &data)
                .items
                .into_iter()
                .map(|item| {
                    let local_files = crate::view::available_local_file_count(&item);
                    Suggestion {
                        local_files,
                        via_base_body: item.via_base_body,
                        probe_remote: needs_remote(
                            local_files,
                            item.remote_configured,
                            item.remote_checked,
                            item.downloads.len(),
                        ),
                        booth_id: item.booth_id,
                    }
                })
                .collect()
        });
        let mut out = display(api::project_contents_view(&app, data)?);
        let hold = deferred(&id);
        let candidates = candidates.filter(|_| !hold);
        out["suggestedIds"] = json!(
            candidates
                .as_ref()
                .map(|items| { items.iter().map(|item| &item.booth_id).collect::<Vec<_>>() })
        );
        out["suggestions"] = json!(candidates);
        out["deferred"] = json!(hold);
        Ok(out)
    })
    .await
    .map_err(|_| "照合結果を読み込めません。".to_string())?
}

pub(super) mod delivery;

pub(super) async fn scan(
    app: &AppHandle,
    id: String,
    force: bool,
    req: &Value,
) -> Result<Value, String> {
    // An explicit rescan can clear the post-Import hold, a tab opening cannot.
    if !force && deferred(&id) {
        return contents(app, id, false).await;
    }
    let data = api::scan_unity_project_native(app.clone(), id.clone(), Some(force)).await?;
    let mut out = display(data);
    if force && let Some(sources) = delivery::requested(req, &out) {
        let app = app.clone();
        if let Ok(Some(hints)) =
            tokio::task::spawn_blocking(move || delivery::lookup(&app, &id, sources)).await
        {
            out["deliveryChecks"] = hints;
        }
    }
    Ok(out)
}

// A display name loses the directory inside a zip. Recover the exact entries
// from this product's scan, not from text or paths supplied by the UI.
fn indexed_entries(
    db: &rusqlite::Connection,
    project: &str,
    booth: &str,
    file: &str,
) -> Result<Vec<String>, String> {
    let failed = |_| "パッケージの索引を確認できません。".to_string();
    let mut statement = db
        .prepare(
            "SELECT p.entry FROM project_packages r JOIN packages p ON p.id = r.package_id
             WHERE r.project_id = ?1 AND p.booth_id = ?2 AND p.source_path = ?3
               AND p.failed = 0 AND p.complete = 1 AND p.loose = 0 AND p.file_count > 0
             ORDER BY p.entry",
        )
        .map_err(failed)?;
    statement
        .query_map([project, booth, file], |row| row.get(0))
        .map_err(failed)?
        .collect::<Result<_, _>>()
        .map_err(failed)
}

// Read-only hints for a project the user is looking at. These cannot substitute
// for checking the actual destination and selected entries during handoff.
pub(super) async fn needs(app: &AppHandle, id: String, booth: String) -> Result<Value, String> {
    let app = app.clone();
    tokio::task::spawn_blocking(move || {
        let project = visible_project(&app, &id)?;
        let stale = "現在の導入状況を確認できません。プロジェクトを調べ直してください。";
        let before = current_scan(&app, &project)?
            .filter(|scan| scan.complete)
            .ok_or(stale)?;
        let data = jobs::read(&app, |db| store::project_contents(db, &id))?;
        if !store::absence_known(&data) || data.scanned_at != Some(before.scanned_at) {
            return Err(stale.to_string());
        }
        let state = app.state::<crate::AppState>();
        if !data.products.iter().any(|p| p.booth_id == booth)
            || !crate::purchases::product_refs(
                &*super::database(&state)?,
                std::slice::from_ref(&booth),
            )?
            .contains_key(&booth)
        {
            return Err("照合した商品が見つかりません。".to_string());
        }
        let mut files = Vec::new();
        let mut seen = std::collections::HashSet::new();
        let choices = super::files::list_with(&state, &booth, |rows| {
            let editions = Editions::new(rows.iter().map(|f| {
                (
                    booth.as_str(),
                    f.path.as_str(),
                    f.file.as_str(),
                    f.variation.as_str(),
                )
            }));
            for f in rows {
                if editions.get(&booth, &f.path).is_none() {
                    f.variation.clear();
                }
            }
        })?;
        for file in choices {
            if file.path.is_empty() || !seen.insert(file.path.clone()) {
                continue;
            }
            let (entries, verified) = jobs::read(&app, |db| {
                let entries = indexed_entries(db, &id, &booth, &file.path)?;
                let verified = store::project_entry_verdicts(
                    db,
                    &id,
                    &booth,
                    Path::new(&file.path),
                    &entries,
                )?;
                Ok((entries, verified))
            })?;
            if entries.is_empty() {
                continue;
            }
            let fresh = entries.iter().all(|entry| verified.contains_key(entry));
            let check = if fresh {
                let mut check = check_for_project(&app, &project, &file.path, &booth, &entries)?;
                if let Some(verdict) = selected_verdict(&check, &entries, || Some(verified)) {
                    check["selectedVerdict"] = verdict;
                }
                check
            } else {
                unity_bridge::check_reply(None, store::NeedsKnown::PackageUnknown)
            };
            let variation = if fresh { file.variation.as_str() } else { "" };
            files.push(json!({"name":file.file, "variation":variation,
                "count":entries.len(), "check":check}));
        }
        if current_scan(&app, &project)? != Some(before) {
            return Err(stale.to_string());
        }
        Ok(json!({"scannedAt":data.scanned_at,"files":files}))
    })
    .await
    .map_err(|_| "必要なものを確認できません。".to_string())?
}

fn check_for_project(
    app: &AppHandle,
    project: &UnityProject,
    file: &str,
    booth: &str,
    entries: &[String],
) -> Result<Value, String> {
    let known = jobs::read(app, |db| {
        unity_bridge::needs_known_for(db, &project.id, file, entries)
    })?;
    let hints = if known == store::NeedsKnown::Checked {
        api::package_check(app, project, file, entries, Some(booth))?.map(|v| json!(v))
    } else {
        None
    };
    Ok(unity_bridge::check_reply(hints, known))
}

// The existing installed flag describes the whole product. Only annotate it
// when one exact package was selected. A standalone package has entry "".
fn selected_verdict(
    hints: &Value,
    entries: &[String],
    lookup: impl FnOnce() -> Option<HashMap<String, store::EntryInstall>>,
) -> Option<Value> {
    let [entry] = entries else { return None };
    if hints["checked"] != true || hints["installed"] != true {
        return None;
    }
    lookup()?.get(entry).map(entry_hint)
}

fn dependency_reply(
    files: &[crate::asset_set_import::AssetSetImportSelection],
    checks: Vec<Value>,
    before: store::ProjectScanState,
    lookup: impl FnOnce(
        &crate::asset_set_import::AssetSetImportSelection,
    ) -> Result<HashMap<String, store::EntryInstall>, String>,
    recheck: impl FnOnce() -> Result<Option<store::ProjectScanState>, String>,
) -> Result<Value, String> {
    let mut hints = merge_checks(files, checks)?;
    let selected = if before.complete
        && let [file] = files
    {
        selected_verdict(&hints, &file.entries, || lookup(file).ok())
    } else {
        None
    };
    let Some(after) = recheck()? else {
        return Ok(unity_bridge::check_reply(
            None,
            store::NeedsKnown::ProjectUnknown,
        ));
    };
    if after == before
        && let Some(verdict) = selected
    {
        hints["selectedVerdict"] = verdict;
    }
    Ok(hints)
}

pub(super) enum DependencySources {
    Products(Vec<crate::asset_set_import::AssetSetImportSelection>),
    Library { path: String, entries: Vec<String> },
}

impl From<Vec<crate::asset_set_import::AssetSetImportSelection>> for DependencySources {
    fn from(files: Vec<crate::asset_set_import::AssetSetImportSelection>) -> Self {
        Self::Products(files)
    }
}

// PackageUnknown includes both an absent index and a previously failed
// scan. Only the former can use the Files-tab shortcut. A partial archive,
// stale metadata or conflicting indexed source still needs review.
fn library_index_matches(
    db: &rusqlite::Connection,
    path: &str,
    known: store::NeedsKnown,
    size: i64,
    modified: i64,
) -> Result<bool, String> {
    let result: (i64, i64) = db
        .query_row(
            "SELECT count(*), count(CASE WHEN failed = 0 AND complete = 1 AND loose = 0
             AND size = ?2 AND modified = ?3 THEN 1 END)
         FROM packages WHERE source_path = ?1",
            (path, size, modified),
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|_| "パッケージの索引を確認できません。".to_owned())?;
    Ok(match known {
        store::NeedsKnown::PackageUnknown => result.0 == 0,
        store::NeedsKnown::Checked => result.0 > 0 && result.0 == result.1,
        store::NeedsKnown::ProjectUnknown => false,
    })
}

// A Files-tab package can have no product and no index rows yet. As in
// unity_package_check, still surface any known needs/bundles for the exact
// entries. Keep absence of index rows distinct from a failed lookup.
fn library_hints(
    known: store::NeedsKnown,
    check: Option<Value>,
    before: store::ProjectScanState,
    after: Option<store::ProjectScanState>,
) -> Value {
    if !before.complete || before.stale || after != Some(before) {
        return unity_bridge::check_reply(None, store::NeedsKnown::ProjectUnknown);
    }
    let mut hints = unity_bridge::check_reply(check, known);
    if known == store::NeedsKnown::PackageUnknown {
        hints["librarySource"] = json!(true);
    }
    hints
}

// A dependency hint never authorizes sending a package. Only use the project
// id captured with the inspected destination, never a project supplied by UI.
pub(super) async fn dependencies(
    app: &AppHandle,
    captured: Option<String>,
    files: impl Into<DependencySources>,
) -> Value {
    let Some(project_id) = captured else {
        return json!({"checked":false,"uncheckedReason":"destination"});
    };
    let sources = files.into();
    let app = app.clone();
    let check = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let project = visible_project(&app, &project_id)?;
        let Some(before) = current_scan(&app, &project)? else {
            return Ok(unity_bridge::check_reply(
                None,
                store::NeedsKnown::ProjectUnknown,
            ));
        };
        let files = match sources {
            DependencySources::Products(files) => files,
            DependencySources::Library { path, entries } => {
                let meta =
                    std::fs::symlink_metadata(&path).map_err(|_| "ファイルを確認できません。")?;
                let modified = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .ok_or("更新日時を確認できません。")?
                    .as_secs() as i64;
                let known = jobs::read(&app, |db| {
                    let known = unity_bridge::needs_known_for(db, &project.id, &path, &entries)?;
                    if known != store::NeedsKnown::ProjectUnknown
                        && !library_index_matches(db, &path, known, meta.len() as i64, modified)?
                    {
                        return Err("パッケージの索引を確認してください。".into());
                    }
                    Ok(known)
                })?;
                let check =
                    api::package_check(&app, &project, &path, &entries, None)?.map(|v| json!(v));
                return Ok(library_hints(
                    known,
                    check,
                    before,
                    current_scan(&app, &project)?,
                ));
            }
        };
        let mut checks = Vec::new();
        for file in &files {
            checks.push(check_for_project(
                &app,
                &project,
                &file.path,
                &file.booth_id,
                &file.entries,
            )?);
        }
        dependency_reply(
            &files,
            checks,
            before,
            |file| {
                jobs::read(&app, |db| {
                    store::project_entry_verdicts(
                        db,
                        &project.id,
                        &file.booth_id,
                        Path::new(&file.path),
                        &file.entries,
                    )
                })
            },
            || current_scan(&app, &project),
        )
    })
    .await;
    check
        .ok()
        .and_then(Result::ok)
        .unwrap_or_else(|| json!({"checked":false,"uncheckedReason":"unavailable"}))
}

// "destination" means there is no registered project to compare with, as
// with 2.x unity_package_check. A stale scan of a known project, a failed
// lookup, or even one unchecked archive in a set still needs the dialog.
pub(super) fn no_dependency_warning(hints: &Value) -> bool {
    if hints["checked"] == false && hints["uncheckedReason"] == "destination" {
        return true;
    }
    (hints["checked"] == true
        || (hints["checked"] == false
            && hints["librarySource"] == true
            && hints["uncheckedReason"] == "package"))
        && hints["installed"] == false
        && hints["incomplete"] != true
        && hints["bundled"].as_array().is_some_and(Vec::is_empty)
        && hints["missing"].as_array().is_some_and(Vec::is_empty)
}

// Checks are per file. Keep the validated request's order when converting
// a bundled entry to a report index: different archives can use the same name.
fn merge_checks(
    files: &[crate::asset_set_import::AssetSetImportSelection],
    checks: Vec<Value>,
) -> Result<Value, String> {
    let invalid = "パッケージの依存関係を確認できません。";
    if files.len() != checks.len() || files.is_empty() {
        return Err(invalid.into());
    }
    if checks.len() == 1 {
        return checks.into_iter().next().ok_or_else(|| invalid.to_string());
    }
    let mut offset = 0;
    let mut installed = Vec::new();
    let mut missing = Vec::new();
    let mut bundled = Vec::new();
    let mut incomplete = false;
    for (file, check) in files.iter().zip(checks) {
        if check["checked"] != true {
            incomplete = true;
        } else {
            if check["installed"] == true && !installed.contains(&file.booth_id) {
                installed.push(file.booth_id.clone());
            }
            for need in check["missing"].as_array().ok_or(invalid)? {
                if !missing.contains(need) {
                    missing.push(need.clone());
                }
            }
            for item in check["bundled"].as_array().ok_or(invalid)? {
                let key = item["entry"].as_str().ok_or(invalid)?;
                let pos = file
                    .entries
                    .iter()
                    .position(|entry| entry == key)
                    .ok_or(invalid)?;
                let mut row = item.clone();
                row["index"] = json!(offset + pos);
                bundled.push(row);
            }
        }
        offset += file.entries.len();
    }
    Ok(json!({
        "checked":true, "incomplete":incomplete, "installed":!installed.is_empty(),
        "installedProductIds":installed, "missing":missing, "bundled":bundled
    }))
}

pub(crate) fn check_launch(app: &AppHandle, project: &Path) -> Result<(), String> {
    if app.try_state::<super::Trial>().is_some() {
        super::sync::check_unmanaged(app, project)?;
        check_sync(&sync_options()?, project)?;
    }
    Ok(())
}

const UNKNOWN: &str = "プロジェクトの同期設定を確認できないため、試用版では起動できません。";

fn sync_keys(path: &str) -> Result<pathsafe::PathKeys, String> {
    pathsafe::PathKeys::new(Path::new(path), cfg!(windows)).map_err(|_| UNKNOWN.to_owned())
}

fn protected_keys(app: &AppHandle) -> Result<Vec<pathsafe::PathKeys>, String> {
    let mut keys = registrations(&sync_options()?, None)?
        .iter()
        .filter(|row| protected(row))
        .map(|row| sync_keys(&row.path))
        .collect::<Result<Vec<_>, _>>()?;
    keys.extend(super::sync::active_keys(app)?);
    Ok(keys)
}

fn sync_blocked(keys: &[pathsafe::PathKeys], path: &str) -> bool {
    !keys.is_empty() && sync_keys(path).map_or(true, |own| keys.iter().any(|key| key.matches(&own)))
}

pub(super) fn sync_options() -> Result<registry::RegistryOptions, String> {
    // A smoke test must not discover the user's sync registry or ALCOM catalog.
    #[cfg(debug_assertions)]
    if let Some(root) = super::isolated_root(true).map_err(|_| UNKNOWN)? {
        return Ok(registry::RegistryOptions {
            config_path: root.join("project-sync").join("config.toml"),
            vcc_root: root.join("project-sync").join("vcc"),
        });
    }
    Ok(registry::registry_options(None, None))
}

pub(super) fn interrupted(row: &registry::ProjectRow) -> bool {
    // The pinned registry exposes "retry" when the switch is available, and
    // "onboarding" even if Unity is busy and hides that switch.
    matches!(row.onboard.as_str(), "retry" | "in_progress") || row.registration == "onboarding"
}

fn protected(row: &registry::ProjectRow) -> bool {
    row.stored_enabled || interrupted(row) || row.unpushed > 0 || row.release_pending
}

pub(super) fn registrations(
    options: &registry::RegistryOptions,
    project: Option<&Path>,
) -> Result<Vec<registry::ProjectRow>, String> {
    match options.config_path.symlink_metadata() {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Ok(meta) if meta.is_file() && !meta.is_symlink() => {}
        _ => return Err(UNKNOWN.into()),
    }
    // The engine's read-only projection. Do not instantiate AppService or
    // query a server. Warnings and errors can contain paths or remote URLs.
    let report = registry::list_registry(options).map_err(|_| UNKNOWN)?;
    if !report.config_readable {
        return Err(UNKNOWN.into());
    }
    let mut rows: Vec<_> = report
        .projects
        .into_iter()
        .filter(|row| row.stored || protected(row))
        .collect();
    if let Some(path) = project {
        let key = pathsafe::path_key(path).map_err(|_| UNKNOWN)?;
        let mut matches = Vec::new();
        for row in rows {
            if key == row.normalized_path
                || pathsafe::same_path(Path::new(&row.path), path).map_err(|_| UNKNOWN)?
            {
                matches.push(row);
            }
        }
        rows = matches;
    }
    Ok(rows)
}

fn check_sync(options: &registry::RegistryOptions, project: &Path) -> Result<(), String> {
    if registrations(options, Some(project))?.iter().any(protected) {
        return Err(
            "プロジェクト同期で管理中です。「同期を確認」から同期状況を確認してください。".into(),
        );
    }
    Ok(())
}

// Never serialize an entire ProjectRow. Missing registrations need an opaque
// key because they need not appear in the LibManor project list.
fn sync_snapshot(options: &registry::RegistryOptions, selected: Option<&Path>) -> Value {
    let Ok(rows) = registrations(options, selected) else {
        return json!({"readable":false,"blocked":true,"projects":[]});
    };
    let projects: Vec<_> = rows
        .iter()
        .map(|row| {
            let name = Path::new(&row.path)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("プロジェクト");
            json!({
                "name": name, "enabled":row.stored_enabled, "blocked":protected(row),
                "available":row.folder_exists, "canRelocate":row.can_relocate,
                "relocateKey":super::sync::relocate::key(options, row),
                "canInspectIntake":super::sync::can_inspect_intake(row),
                "interrupted":interrupted(row), "unpushed":row.unpushed,
                "releasePending":row.release_pending
            })
        })
        .collect();
    json!({"readable":true,"blocked":rows.iter().any(protected),"projects":projects})
}

pub(super) async fn sync_status(app: &AppHandle, id: Option<String>) -> Result<Value, String> {
    if app.try_state::<super::Trial>().is_none() {
        return Err("この操作は Windows 試用版で利用できます。".into());
    }
    let app = app.clone();
    tokio::task::spawn_blocking(move || {
        let options = sync_options()?;
        let selected = if let Some(id) = id {
            let missing = "プロジェクトが見つかりません。一覧を読み直してください。";
            if !unity_projects::valid_project_id(&id) {
                return Err(missing.into());
            }
            let project = api::unity_project_list_blocking(&app)?
                .projects
                .into_iter()
                .find(|p| p.id == id && !p.hidden)
                .ok_or(missing)?;
            Some(project.path)
        } else {
            None
        };
        let path = selected.as_deref().map(Path::new);
        let mut snapshot = sync_snapshot(&options, path);
        if path.is_some_and(|p| super::sync::check_unmanaged(&app, p).is_err()) {
            snapshot["blocked"] = json!(true);
        }
        Ok(snapshot)
    })
    .await
    .map_err(|_| UNKNOWN.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "0123456789abcdef";
    const B: &str = "0123456789abcdee";

    fn source(folder: &str) -> String {
        let root = if cfg!(windows) { "C:" } else { "" };
        format!("{root}/{folder}/Twin.zip")
    }

    #[test]
    fn hidden_contents_only_accepts_an_explicit_current_hidden_selection() {
        let request = json!({"op":"hiddenProjectContents","id":A});
        assert_eq!(hidden_request(&request).unwrap(), A);
        for key in ["force", "suggestions", "path", "projectId"] {
            let mut extra = request.clone();
            extra[key] = json!(true);
            assert!(hidden_request(&extra).is_err());
        }
        assert!(hidden_request(&json!({"op":"projectContents","id":A})).is_err());
        assert!(hidden_request(&json!({"op":"hiddenProjectContents","id":"ProjectA"})).is_err());
        let mut list = vec![project_a()];
        assert!(hidden_selection(&list, A).is_err());
        list[0].hidden = true;
        assert_eq!(hidden_selection(&list, A).unwrap().id, A);
        assert!(hidden_selection(&list, B).is_err());
        for state in ["missing", "timeout"] {
            list[0].state = state;
            assert!(hidden_selection(&list, A).is_err());
        }
        list[0].state = "ok";
        list.push(project_a());
        assert!(hidden_selection(&list, A).is_err());
    }

    #[test]
    fn hidden_contents_excludes_paths_actions_and_unconfirmed_installs() {
        use crate::unity_index::Verdict::*;
        let product = |id: &str, verdict| api::ProjectProductView {
            booth_id: id.into(),
            title: "衣装".into(),
            thumbnail_path: Some(source("private")),
            thumbnail_url: None,
            category: None,
            link: None,
            verdict,
            packages: vec![],
            version: None,
            adjusted: 0,
        };
        let view = || api::ProjectContentsView {
            scanned_at: Some(100),
            complete: false,
            stale: false,
            package_names: Default::default(),
            editions: Default::default(),
            products: vec![
                product("11", Installed),
                product("12", Partial),
                product("13", Missing),
                product("14", Unknown),
                product("15", Bundled),
            ],
        };
        let mut data = view();
        for verdict in [Installed, Missing, Unknown, Bundled] {
            data.products[0].packages.push(store::PackageInstall {
                name: "Body.unitypackage".into(),
                source_path: source("private"),
                verdict,
                unique_total: 1,
                unique_matched: 1,
                matched: 1,
                bundled_with: None,
                closest: false,
                loose: false,
                sizes: Default::default(),
            });
        }
        let shown = hidden_display(A, data, false);
        assert_eq!(shown["id"], A);
        assert_eq!(shown["complete"], false);
        assert_eq!(shown["products"].as_array().unwrap().len(), 2);
        assert_eq!(shown["products"][0]["verdict"], "installed");
        assert_eq!(shown["products"][1]["verdict"], "partial");
        assert_eq!(
            shown["products"][0]["packages"],
            json!([{"name":"Body.unitypackage"}])
        );
        assert!(!shown.to_string().contains("private"));
        assert!(shown.get("suggestions").is_none());
        assert!(shown["products"][0].get("link").is_none());
        let mut stale = view();
        stale.stale = true;
        let mut never = view();
        never.scanned_at = None;
        for (data, hold) in [(stale, false), (never, false), (view(), true)] {
            assert_eq!(hidden_display(A, data, hold)["products"], json!([]));
        }
    }

    #[test]
    fn project_editions_require_unique_paths_and_unambiguous_registrations() {
        let paths: Vec<_> = (0..8).map(|i| source(&i.to_string())).collect();
        let row =
            |i: usize, variation: &'static str| ("11", paths[i].as_str(), "Twin.zip", variation);
        let editions = Editions::new(
            [
                row(0, "金"),
                row(1, "銀"),
                ("22", paths[0].as_str(), "Other.zip", "青"),
                row(2, "春"),
                row(2, "夏"),
                row(3, ""),
                row(4, "A"),
                ("11", "", "Twin.zip", "ａ"),
                row(5, "秋\u{202e}"),
                row(6, " 冬 "),
                ("11", paths[7].as_str(), "../Twin.zip", "赤"),
                ("11", "Twin.zip", "Twin.zip", "紫"),
            ]
            .into_iter(),
        );
        assert_eq!(editions.by_path.len(), 3);
        assert_eq!(editions.get("11", &paths[0]).unwrap().1, "金");
        assert_eq!(editions.get("11", &paths[1]).unwrap().1, "銀");
        assert_eq!(editions.get("22", &paths[0]).unwrap().1, "青");
        assert!(editions.get("11", &source("remote")).is_none());
        #[cfg(windows)]
        assert_eq!(editions.get("11", r"c:\1\TWIN.ZIP").unwrap().1, "銀");
    }

    #[test]
    fn project_display_only_adds_verified_file_and_variation_to_current_desktop_results() {
        use crate::unity_index::Verdict;
        let view = |complete, stale| {
            let package = |folder| store::PackageInstall {
                name: "Body.unitypackage".into(),
                source_path: source(folder),
                verdict: Verdict::Installed,
                unique_total: 1,
                unique_matched: 1,
                matched: 1,
                bundled_with: None,
                closest: false,
                loose: false,
                sizes: Default::default(),
            };
            api::ProjectContentsView {
                scanned_at: Some(100),
                complete,
                stale,
                package_names: Default::default(),
                products: vec![api::ProjectProductView {
                    booth_id: "11".into(),
                    title: "衣装".into(),
                    thumbnail_path: None,
                    thumbnail_url: None,
                    category: None,
                    link: None,
                    verdict: Verdict::Installed,
                    packages: vec![package("local"), package("other")],
                    version: None,
                    adjusted: 0,
                }],
                editions: Editions::from_files(&[crate::db::PackageFileRow {
                    booth_id: "11".into(),
                    filename: "Original.zip".into(),
                    variation: "金".into(),
                    downloadable_id: Some("private-id".into()),
                    local_path: Some(source("local")),
                }]),
            }
        };
        let current = view(true, false);
        let plain = json!(current);
        assert!(plain.get("editions").is_none());
        assert!(plain["products"][0]["packages"][0].get("file").is_none());
        let shown = display(current);
        assert!(!shown.to_string().contains("private-id"));
        let packages = &shown["products"][0]["packages"];
        assert_eq!(packages[0]["name"], "Body.unitypackage");
        assert_eq!(packages[0]["file"], "Original.zip");
        assert_eq!(packages[0]["variation"], "金");
        assert!(packages[1].get("file").is_none());
        assert!(packages[1].get("variation").is_none());
        for old in [view(false, false), view(true, true)] {
            assert_eq!(json!(old), display(old));
        }
    }

    #[test]
    fn picker_hints_preserve_archive_order_and_never_guess_from_basenames() {
        use crate::unity_index::Verdict;
        let hit = |verdict, matched| store::EntryInstall {
            verdict,
            matched,
            bundled_with: None,
        };
        let found = std::collections::HashMap::from([
            ("A/Cape".into(), hit(Verdict::Installed, 2)),
            ("B/Cape".into(), hit(Verdict::Missing, 0)),
            ("C/Cape".into(), hit(Verdict::Missing, 1)),
            ("D/Cape".into(), hit(Verdict::Partial, 1)),
            ("".into(), hit(Verdict::Installed, 2)),
        ]);
        let entries =
            ["B/Cape", "A/Cape", "D/Cape", "Cape", "C/Cape", "D/Cape", ""].map(String::from);
        assert_eq!(
            json!(entry_hints(&entries, &found)),
            json!([
                "missing",
                "installed",
                null,
                null,
                "sharedMatch",
                null,
                null
            ])
        );
    }

    #[test]
    fn selected_verdict_uses_the_exact_entry_including_a_standalone_package() {
        use crate::unity_index::Verdict;
        let installed = json!({"checked":true,"installed":true});
        let hit = |verdict, matched| store::EntryInstall {
            verdict,
            matched,
            bundled_with: None,
        };
        let verified = || {
            Some(HashMap::from([
                (String::new(), hit(Verdict::Installed, 2)),
                ("A/Body".into(), hit(Verdict::Partial, 1)),
                ("B/Body".into(), hit(Verdict::Missing, 0)),
                ("C/Body".into(), hit(Verdict::Missing, 1)),
            ]))
        };
        for (entry, label) in [
            ("", "installed"),
            ("A/Body", "partial"),
            ("B/Body", "missing"),
            ("C/Body", "sharedMatch"),
        ] {
            assert_eq!(
                selected_verdict(&installed, &[entry.to_owned()], verified),
                Some(json!(label))
            );
        }
        assert!(selected_verdict(&installed, &["Body".into()], verified).is_none());
        for entries in [vec![], vec!["A/Body".into(), "A/Body".into()]] {
            assert!(selected_verdict(&installed, &entries, || panic!()).is_none());
        }
        for check in [
            json!({"checked":false,"installed":true}),
            json!({"checked":true,"installed":false}),
        ] {
            assert!(selected_verdict(&check, &[String::new()], || panic!()).is_none());
        }
    }

    #[test]
    fn selected_verdict_is_display_only_and_requires_one_complete_unchanged_scan() {
        let file = crate::asset_set_import::AssetSetImportSelection {
            booth_id: "11".into(),
            path: "a.zip".into(),
            entries: vec!["B/Body.unitypackage".into()],
        };
        let scan = store::ProjectScanState {
            scanned_at: 12,
            complete: true,
            stale: false,
            assets_stamp: Some(8),
            vpm_stamp: None,
        };
        let check = json!({"checked":true,"installed":true,"missing":[],"bundled":[]});
        let reply = |before, after, available: bool| {
            dependency_reply(
                std::slice::from_ref(&file),
                vec![check.clone()],
                before,
                |source| {
                    assert_eq!(source, &file);
                    assert!(before.complete);
                    if !available {
                        return Err("index unavailable".into());
                    }
                    Ok(HashMap::from([(
                        source.entries[0].clone(),
                        store::EntryInstall {
                            verdict: crate::unity_index::Verdict::Missing,
                            matched: 0,
                            bundled_with: None,
                        },
                    )]))
                },
                || Ok(after),
            )
            .unwrap()
        };
        let mut annotated = reply(scan, Some(scan), true);
        assert_eq!(annotated["selectedVerdict"], "missing");
        assert!(!no_dependency_warning(&annotated));
        annotated.as_object_mut().unwrap().remove("selectedVerdict");
        assert_eq!(annotated, check);
        let mut changed = scan;
        changed.assets_stamp = Some(9);
        assert_eq!(reply(scan, Some(changed), true), check);
        let mut incomplete = scan;
        incomplete.complete = false;
        assert_eq!(reply(incomplete, Some(incomplete), true), check);
        assert_eq!(reply(scan, Some(scan), false), check);
        assert_eq!(reply(scan, None, true)["checked"], false);
        let files = [file.clone(), file];
        let group = dependency_reply(
            &files,
            vec![check.clone(), check],
            scan,
            |_| panic!("a set with multiple files has no single verdict"),
            || Ok(Some(scan)),
        )
        .unwrap();
        assert!(group.get("selectedVerdict").is_none());
        assert!(!no_dependency_warning(&group));
    }

    #[test]
    fn scoped_reply_only_exposes_the_verified_window() {
        use ProjectDestination::*;
        let w = crate::unity_import::UnityInstance {
            window: "13".into(),
            pid: 22,
            project: "title".into(),
            scene: "scene".into(),
            version: "2022.3.22f1".into(),
            editor_path: "private".into(),
            heading: "full".into(),
        };
        let mut other = w.clone();
        other.window = "52".into();
        other.pid = 88;
        let windows = [other, w];
        let found = scoped_reply(Ready(1), &windows, A);
        assert_eq!(found["projectStatus"], "ready");
        assert_eq!(
            found["instances"],
            json!([{"window":"13","pid":22,"version":"2022.3.22f1","projectId":A}])
        );
        for (status, label) in [
            (Unknown, "unknown"),
            (Closed, "closed"),
            (Different, "different"),
            (Ambiguous, "ambiguous"),
            (Changed, "changed"),
        ] {
            let reply = scoped_reply(status, &windows, A);
            assert_eq!(reply["projectStatus"], label);
            assert_eq!(reply["instances"], json!([]));
        }
    }

    #[test]
    fn project_inspection_never_falls_back_to_the_default_editor_or_association() {
        assert_eq!(inspection_scope(&json!({})).unwrap(), None);
        assert_eq!(
            inspection_scope(&json!({"useAssociation":true})).unwrap(),
            None
        );
        for bad in [Value::Null, json!(""), json!(" "), json!("A"), json!(42)] {
            let req = json!({"projectId":bad,"target":{"window":"1","pid":1}});
            assert!(project_scope(&req).is_err());
            assert!(inspection_scope(&req).is_err());
        }
        for direct in [false, true] {
            assert!(inspection_scope(&json!({"projectId":A,"direct":direct})).is_err());
            assert!(
                inspection_scope(&json!({
                    "projectId":A,"target":null,"useAssociation":true,"direct":direct
                }))
                .is_err()
            );
            let req = json!({"projectId":A,"target":{"window":"1","pid":1},"direct":direct});
            assert_eq!(inspection_scope(&req).unwrap(), Some(A));
        }
    }

    #[test]
    fn set_inspection_preserves_unscoped_requests_and_requires_an_explicit_project_window() {
        let window = json!({"window":"42", "pid":9});
        for direct in [false, true] {
            let mut req = json!({"op":"inspectSet", "direct":direct});
            assert_eq!(inspection_scope(&req).unwrap(), None);
            req["target"] = window.clone();
            assert_eq!(inspection_scope(&req).unwrap(), None);
            req["projectId"] = json!(A);
            assert_eq!(inspection_scope(&req).unwrap(), Some(A));
            req["useAssociation"] = json!(false);
            assert_eq!(inspection_scope(&req).unwrap(), Some(A));
            for invalid in [json!(true), Value::Null, json!("false")] {
                req["useAssociation"] = invalid;
                assert!(inspection_scope(&req).is_err());
            }
            req["useAssociation"] = json!(false);
            req["target"] = Value::Null;
            assert!(inspection_scope(&req).is_err());
            req["target"] = window.clone();
            req["projectId"] = Value::Null;
            assert!(inspection_scope(&req).is_err());
        }
    }

    #[test]
    fn project_inspection_requires_the_captured_project_and_current_visibility() {
        let mut db = crate::db::open_memory().unwrap();
        assert!(check_destination(&db, A, None).is_err());
        assert!(check_destination(&db, A, Some(B)).is_err());
        // ALCOM-only registrations may have no library row.
        check_destination(&db, A, Some(A)).unwrap();
        require_visible_registration(&db, A).unwrap();
        assert!(require_visible_registration(&db, "ProjectA").is_err());
        crate::db::set_unity_project_hidden(&mut db, A, "ProjectA", true).unwrap();
        assert!(check_destination(&db, A, Some(A)).is_err());
        assert!(require_visible_registration(&db, A).is_err());
        require_visible_registration(&db, B).unwrap();
        check_destination(&db, B, Some(B)).unwrap();
        crate::db::set_unity_project_hidden(&mut db, A, "ProjectA", false).unwrap();
        check_destination(&db, A, Some(A)).unwrap();
        require_visible_registration(&db, A).unwrap();
    }

    #[test]
    fn project_detail_resolves_a_single_window_and_can_offer_its_own_closed_project() {
        // A library shortcut still skips the single-window lookup, and
        // only offers to start a project if no other Unity is running.
        assert!(!need_destinations(1, false, false, true));
        assert!(need_destinations(2, false, false, true));
        assert!(need_destinations(0, false, true, true));
        assert!(!need_destinations(1, false, true, true));
        assert!(need_destinations(1, true, false, true));
        assert!(need_destinations(1, true, true, true));
        assert!(need_destinations(0, true, true, true));
        assert!(need_destinations(0, true, true, false));
        assert!(need_destinations(0, true, false, false));

        let mut p = project_a();
        assert!(launch_candidate(&p, None));
        assert!(launch_candidate(&p, Some(A)));
        assert!(!launch_candidate(&p, Some(B)));
        for state in ["open", "maybe", "unknown"] {
            p.running = state;
            assert!(!launch_candidate(&p, Some(A)));
        }
        p.running = "closed";
        p.hidden = true;
        assert!(!launch_candidate(&p, Some(A)));
        p.hidden = false;
        p.state = "missing";
        assert!(!launch_candidate(&p, Some(A)));
        p.state = "ok";
        p.editor_available = false;
        assert!(!launch_candidate(&p, Some(A)));
        p.editor_available = true;
        p.version.clear();
        assert!(!launch_candidate(&p, Some(A)));
    }

    fn project_a() -> UnityProject {
        UnityProject {
            id: A.into(),
            name: "ProjectA".into(),
            path: "ProjectA".into(),
            state: "ok",
            version: "2022.3.22f1".into(),
            kind: "avatar",
            packages: vec![],
            source: "manual",
            hidden: false,
            running: "closed",
            editor_available: true,
            avatars: vec![],
            modified: None,
            thumbnail_path: None,
            thumbnail_version: None,
            thumbnail_source: None,
            installed_count: None,
            bridge_installed: false,
            bridge_needs_repair: false,
        }
    }

    #[test]
    fn only_launch_candidates_show_folders_and_hidden_namesakes_still_block_handoff() {
        let mut a = project_a();
        a.path = "East/ProjectA".into();
        let mut b = project_a();
        b.id = B.into();
        b.path = "West/ProjectA".into();
        let mut projects = [a, b];
        let plain = destination_rows(&projects, None, &[]);
        assert!(plain[0].get("path").is_none());
        assert!(plain[0].get("launchAmbiguous").is_none());
        let allowed = [A.to_owned(), B.to_owned()];
        let both = destination_rows(&projects, None, &allowed);
        assert_eq!(both[0]["path"], "East/ProjectA");
        assert_eq!(both[1]["path"], "West/ProjectA");
        assert_eq!(both[1]["launchAmbiguous"], true);
        projects[1].hidden = true;
        let visible = destination_rows(&projects, None, &allowed[..1]);
        assert_eq!(visible.as_array().unwrap().len(), 1);
        assert_eq!(visible[0]["launchAmbiguous"], true);
        assert!(!visible.to_string().contains("West"));
        projects[1].hidden = false;
        projects[1].version = "2022.3.23f1".into();
        let single = destination_rows(&projects, None, &allowed[..1]);
        assert_eq!(single[0]["launchAmbiguous"], false);
        assert!(single[1].get("path").is_none());
        assert_eq!(
            destination_rows(&projects, Some(A), &allowed)
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn a_different_or_uncertain_folder_is_never_the_preferred_window() {
        use crate::unity_project_process::ProjectMatch::*;
        let mut p = project_a();
        p.running = "open";
        let windows = [7, 8, 9].map(|pid: u32| crate::unity_import::UnityInstance {
            pid,
            window: pid.to_string(),
            heading: "ProjectA - Scene".into(),
            version: p.version.clone(),
            project: p.name.clone(),
            editor_path: String::new(),
            scene: "Scene".into(),
        });
        let ids = linked_windows(std::slice::from_ref(&p), &windows, |pid, path| {
            assert_eq!(path, "ProjectA");
            match pid {
                7 => Different,
                8 => Ready,
                _ => Unknown,
            }
        });
        assert_eq!(ids, [None, Some(A.to_owned()), None]);
        p.hidden = true;
        assert_eq!(
            linked_windows(&[p], &windows, |_, _| unreachable!()),
            [None, None, None]
        );
    }

    #[test]
    fn sets_keep_file_identity_and_do_not_suppress_warnings_or_failed_checks() {
        use crate::asset_set_import::AssetSetImportSelection;
        let files = ["11", "22"].map(|id| AssetSetImportSelection {
            booth_id: id.into(),
            path: format!("{id}.zip"),
            entries: vec!["Tool.unitypackage".into(), "Dress.unitypackage".into()],
        });
        let clear = json!({"checked":true,"installed":false,"missing":[],"bundled":[]});
        let notice = json!({"checked":true,"installed":true,"missing":[{"name":"Needed"}],
            "bundled":[{"entry":"Tool.unitypackage","name":"Tool"}]});
        let unknown = json!({"checked":false,"uncheckedReason":"package"});
        assert!(no_dependency_warning(
            &merge_checks(&files, vec![clear.clone(), clear.clone()]).unwrap()
        ));
        assert!(!no_dependency_warning(
            &merge_checks(&files, vec![clear.clone(), unknown.clone()]).unwrap()
        ));
        let result = merge_checks(&files, vec![unknown, notice.clone()]).unwrap();
        assert_eq!(result["bundled"][0]["index"], 2);
        assert_eq!(result["installedProductIds"], json!(["22"]));
        assert_eq!(result["incomplete"], true);
        assert!(!no_dependency_warning(&result));
        let pair = merge_checks(&files, vec![notice.clone(), notice]).unwrap();
        assert_eq!(pair["missing"].as_array().unwrap().len(), 1);
        assert!(!no_dependency_warning(&pair));
        for warning in [
            json!({"installed":true}),
            json!({"missing":[{}]}),
            json!({"bundled":[{}]}),
        ] {
            let mut result = clear.clone();
            result
                .as_object_mut()
                .unwrap()
                .extend(warning.as_object().unwrap().clone());
            assert!(!no_dependency_warning(&result));
        }
        assert!(!no_dependency_warning(
            &json!({"checked":false,"uncheckedReason":"unavailable"})
        ));
        assert!(no_dependency_warning(
            &json!({"checked":false,"uncheckedReason":"destination"})
        ));
    }

    #[test]
    fn a_failed_partial_or_old_index_is_not_an_unindexed_library_file() {
        use store::NeedsKnown::{Checked, PackageUnknown};
        let db = store::open_memory();
        let matches = |known| library_index_matches(&db, "file.zip", known, 100, 10).unwrap();
        assert!(matches(PackageUnknown));
        assert!(!matches(Checked));
        db.execute_batch("INSERT INTO packages (source_path,entry,size,modified,file_count,complete,failed,loose)
                        VALUES ('file.zip','A.unitypackage',100,10,1,1,0,0)").unwrap();
        assert!(matches(Checked));
        assert!(!matches(PackageUnknown));
        for change in ["failed = 1", "complete = 0", "size = 1", "modified = 2"] {
            db.execute_batch(&format!(
                "UPDATE packages SET failed=0, complete=1, size=100, modified=10;
                                      UPDATE packages SET {change};"
            ))
            .unwrap();
            assert!(!matches(Checked));
            assert!(!matches(PackageUnknown));
        }
    }

    #[test]
    fn only_a_current_library_check_can_proceed_without_a_package_index() {
        use store::NeedsKnown::{Checked, PackageUnknown, ProjectUnknown};
        let scan = store::ProjectScanState {
            scanned_at: 1,
            complete: true,
            stale: false,
            assets_stamp: Some(1),
            vpm_stamp: None,
        };
        let hints = library_hints(PackageUnknown, None, scan, Some(scan));
        assert_eq!(hints["checked"], false);
        assert_eq!(hints["uncheckedReason"], "package");
        assert!(no_dependency_warning(&hints));
        assert!(no_dependency_warning(&library_hints(
            Checked,
            None,
            scan,
            Some(scan)
        )));
        assert!(!no_dependency_warning(&unity_bridge::check_reply(
            None,
            PackageUnknown
        )));
        assert!(!no_dependency_warning(&library_hints(
            ProjectUnknown,
            None,
            scan,
            Some(scan)
        )));
        for after in [
            None,
            Some(store::ProjectScanState {
                scanned_at: 2,
                ..scan
            }),
        ] {
            assert!(!no_dependency_warning(&library_hints(
                PackageUnknown,
                None,
                scan,
                after
            )));
        }
        let incomplete = store::ProjectScanState {
            complete: false,
            ..scan
        };
        assert!(!no_dependency_warning(&library_hints(
            PackageUnknown,
            None,
            incomplete,
            Some(incomplete)
        )));
        for field in ["bundled", "missing"] {
            let mut warning = json!({"installed":false, "missing":[], "bundled":[]});
            warning[field] = json!([{"entry":"A.unitypackage"}]);
            let result = library_hints(PackageUnknown, Some(warning), scan, Some(scan));
            assert_eq!(result[field][0]["entry"], "A.unitypackage");
            assert!(!no_dependency_warning(&result));
        }
    }

    #[test]
    fn needs_keep_exact_local_archive_entries_for_the_selected_product_and_project() {
        let db = store::open_memory();
        db.execute_batch(
            "INSERT INTO packages
                (id,source_path,entry,size,modified,booth_id,file_count,complete,failed,loose) VALUES
                (1,'a.zip','A/Body.unitypackage',1,1,'11',1,1,0,0),
                (2,'a.zip','B/Body.unitypackage',1,1,'11',1,1,0,0),
                (3,'b.zip','A/Body.unitypackage',1,1,'11',1,1,0,0),
                (4,'a.zip','failed',1,1,'11',1,1,1,0),
                (5,'a.zip','loose',1,1,'11',1,1,0,1),
                (6,'a.zip','partial',1,1,'11',1,0,0,0),
                (7,'a.zip','other',1,1,'22',1,1,0,0),
                (8,'a.zip','unscanned',1,1,'11',1,1,0,0);
             INSERT INTO project_packages
                SELECT 'p',id,1,0,0,NULL,0,0,0,0,0 FROM packages WHERE id < 8;",
        )
        .unwrap();
        assert_eq!(
            indexed_entries(&db, "p", "11", "a.zip").unwrap(),
            ["A/Body.unitypackage", "B/Body.unitypackage"]
        );
        assert!(indexed_entries(&db, "q", "11", "a.zip").unwrap().is_empty());
    }

    #[test]
    fn remote_suggestions_only_probe_unchecked_downloads_without_a_local_copy() {
        assert!(needs_remote(0, true, false, 1));
        assert!(!needs_remote(1, true, false, 1));
        assert!(!needs_remote(0, false, false, 1));
        assert!(!needs_remote(0, true, true, 1));
        assert!(!needs_remote(0, true, false, 0));
    }

    #[test]
    fn suggestions_require_a_current_complete_avatar_scan_and_explicit_request() {
        let mut data = store::ProjectContents {
            scanned_at: Some(123),
            complete: true,
            stale: false,
            products: vec![],
        };
        let never = || -> Vec<Suggestion> { panic!("must not load avatar views") };
        assert!(suggestion_preview(false, "avatar", &data, never).is_none());
        assert!(suggestion_preview(true, "world", &data, never).is_none());
        let items = suggestion_preview(true, "avatar", &data, || {
            vec![Suggestion {
                booth_id: "99".into(),
                local_files: 2,
                via_base_body: true,
                probe_remote: false,
            }]
        });
        assert_eq!(
            json!(items),
            json!([{"boothId":"99","localFiles":2,"viaBaseBody":true,"probeRemote":false}])
        );
        data.stale = true;
        assert!(suggestion_preview(true, "avatar", &data, never).is_none());
        data.stale = false;
        data.complete = false;
        assert!(suggestion_preview(true, "avatar", &data, never).is_none());
        data.complete = true;
        data.scanned_at = None;
        assert!(suggestion_preview(true, "avatar", &data, never).is_none());
    }

    #[test]
    fn trial_checks_sync_without_starting_it() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("managed");
        let other = root.path().join("other");
        std::fs::create_dir(&project).unwrap();
        std::fs::create_dir(&other).unwrap();
        let options = registry::RegistryOptions {
            config_path: root.path().join("config.toml"),
            vcc_root: root.path().join("vcc"),
        };
        assert!(check_sync(&options, &project).is_ok());
        let config = format!(
            "[[project]]\npath = {}\nenabled = true\n",
            serde_json::to_string(&project).unwrap()
        );
        std::fs::write(&options.config_path, &config).unwrap();
        assert!(
            check_sync(&options, &project)
                .unwrap_err()
                .contains("管理中")
        );
        assert!(check_sync(&options, &other).is_ok());
        let keys = [sync_keys(project.to_str().unwrap()).unwrap()];
        assert!(sync_blocked(&keys, project.to_str().unwrap()));
        assert!(!sync_blocked(&keys, other.to_str().unwrap()));
        let visible = sync_snapshot(&options, Some(&project));
        assert_eq!(visible["projects"][0]["name"], "managed");
        assert_eq!(visible["blocked"], true);
        assert_eq!(sync_snapshot(&options, Some(&other))["projects"], json!([]));
        assert_eq!(
            std::fs::read_to_string(&options.config_path).unwrap(),
            config
        );
        std::fs::write(&options.config_path, "[[project]]\nenabled = true").unwrap();
        assert!(check_sync(&options, &project).is_err());
        assert_eq!(
            sync_snapshot(&options, None),
            json!({"readable":false,"blocked":true,"projects":[]})
        );
    }

    #[test]
    fn sync_off_still_protects_unfinished_work() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("paused");
        let state = project.join(".git/vcc-git-sync");
        std::fs::create_dir_all(&state).unwrap();
        let options = registry::RegistryOptions {
            config_path: root.path().join("config.toml"),
            vcc_root: root.path().join("vcc"),
        };
        let config = format!(
            "[[project]]\npath = {}\nenabled = false\n",
            serde_json::to_string(&project).unwrap()
        );
        std::fs::write(&options.config_path, &config).unwrap();
        assert!(check_sync(&options, &project).is_ok());
        let mut row = registrations(&options, Some(&project)).unwrap().remove(0);
        row.onboard = "retry".into();
        assert!(protected(&row));
        row.onboard.clear();
        row.registration = "onboarding".into();
        assert!(protected(&row));

        let off = state.join("switch-off.json");
        std::fs::write(&off, r#"{"unpushed":2,"at":"test"}"#).unwrap();
        assert!(check_sync(&options, &project).is_err());
        let visible = sync_snapshot(&options, Some(&project));
        assert_eq!(visible["projects"][0]["unpushed"], 2);
        assert_eq!(visible["projects"][0]["enabled"], false);
        assert_eq!(visible["blocked"], true);

        std::fs::write(&off, r#"{"unpushed":0,"at":"test"}"#).unwrap();
        let pending = json!({
            "phase":"idle","conflict_pushed":false,"open_unsynced":false,
            "pending_push":false,"message":"private","resolve_state":"","lfs_state":"",
            "release_pending":true,"release_oid":"a".repeat(40)
        });
        std::fs::write(state.join("state.json"), pending.to_string()).unwrap();
        let visible = sync_snapshot(&options, None);
        assert_eq!(visible["projects"][0]["releasePending"], true);
        assert_eq!(visible["blocked"], true);
        assert!(!visible.to_string().contains("private"));
        assert!(check_sync(&options, &project).is_err());
        assert_eq!(
            std::fs::read_to_string(options.config_path).unwrap(),
            config
        );
    }
}
