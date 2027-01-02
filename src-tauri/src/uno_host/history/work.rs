//! Mutations use only the trial registry. Never accept a store, an input
//! folder, a tool path or a tracking id from the window.
use super::{
    ProjectRegistry, ProjectTrackingState as Tracking, TrackedProjectRecord, local, present,
    projects, registry,
};
use crate::{
    AppState,
    history_locations::{self as locations, Catalog},
    local_history as history, uno_host,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

mod summary;
mod visual;

const INVALID: &str = "試用版で操作するプロジェクトと記録を選び直してください。";
const STORE: &str =
    "試用版の保存先かプロジェクトの登録が変わりました。元のフォルダーを確認してください。";
const TARGET: &str = "プロジェクトと履歴の保存先の外に、新しい復元先フォルダーを指定してください。";
const ENGINE: &str = "この試用版には改変履歴エンジンが含まれていません。";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    op: String,
    action: String,
    id: Option<String>,
    #[serde(default)]
    confirmed: bool,
    enabled: Option<bool>,
    automatic: Option<bool>,
    import_id: Option<String>,
    protected: Option<bool>,
    verify: Option<bool>,
    job_key: Option<String>,
    point_id: Option<String>,
    export_id: Option<String>,
    destination: Option<String>,
    parent: Option<String>,
    expected_location: Option<String>,
    comparison: Option<summary::Request>,
}

impl Request {
    fn parse(req: &Value) -> Result<(Self, Option<visual::Action>), String> {
        let mut fields = req.clone();
        let visual = visual::Action::take(&mut fields)?;
        let r: Self = serde_json::from_value(fields).map_err(|_| INVALID)?;
        if r.action == "summary" {
            if r.id.is_none()
                || r.comparison.is_none()
                || req.as_object().is_none_or(|o| o.len() != 4)
            {
                return Err(INVALID.into());
            }
            return Ok((r, None));
        }
        if req.get("comparison").is_some() {
            return Err(INVALID.into());
        }
        let extra: &[&str] = match r.action.as_str() {
            "describe" => &["pointId"],
            "restoreTargets" => &[],
            "retryRegistration" => &["exportId", "confirmed"],
            "cancelExport" => &["exportId", "confirmed", "destination"],
            _ => return Self::parse_common(req, r, visual),
        };
        // The caller never chooses a store or a package source. Only an
        // interrupted export can carry a path, for matching the pending row.
        let fields = req.as_object().ok_or(INVALID)?;
        if r.id.as_deref().is_none_or(str::is_empty)
            || fields.len() != 3 + extra.len()
            || extra.iter().any(|key| !fields.contains_key(*key))
            || (r.action == "describe" && r.point_id.as_deref().is_none_or(str::is_empty))
            || (r.action == "cancelExport" && r.destination.as_deref().is_none_or(str::is_empty))
        {
            return Err(INVALID.into());
        }
        if extra.contains(&"confirmed") {
            if !r.confirmed {
                return Err("内容を確認してから実行してください。".into());
            }
            if !r
                .export_id
                .as_deref()
                .is_some_and(|id| id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()))
            {
                return Err(INVALID.into());
            }
        }
        Ok((r, None))
    }

    fn parse_common(
        req: &Value,
        r: Self,
        visual: Option<visual::Action>,
    ) -> Result<(Self, Option<visual::Action>), String> {
        if r.action == "overview" {
            // Only op and action. Reject even null options meant for another request.
            if req.as_object().is_none_or(|fields| fields.len() != 2) {
                return Err(INVALID.into());
            }
            return Ok((r, None));
        }
        if (r.id.is_none()
            && !matches!(
                r.action.as_str(),
                "enable" | "settings" | "setDefaultRoot" | "repairRegistry"
            ))
            || (r.id.is_some()
                && matches!(
                    r.action.as_str(),
                    "settings" | "setDefaultRoot" | "repairRegistry"
                ))
            || (req.get("parent").is_some()
                && (r.parent.is_none()
                    || !matches!(
                        r.action.as_str(),
                        "setDefaultRoot" | "moveStore" | "preview" | "start"
                    )))
            || (r.action == "setDefaultRoot" && r.parent.is_none())
            || (req.get("expectedLocation").is_some()
                && !matches!(r.action.as_str(), "moveStore" | "relink" | "relinkMoved"))
            || (matches!(r.action.as_str(), "moveStore" | "relink" | "relinkMoved")
                && r.expected_location.as_deref().is_none_or(str::is_empty))
            || (r.automatic.is_some() && r.action != "start")
            || (r.import_id.is_some() && r.action != "ack")
        {
            return Err(INVALID.into());
        }
        if matches!(
            r.action.as_str(),
            "repairRegistry" | "relink" | "relinkMoved"
        ) {
            if !r.confirmed {
                return Err("内容を確認してから実行してください。".into());
            }
            if !req.as_object().is_some_and(|o| {
                o.keys().all(|key| {
                    matches!(key.as_str(), "op" | "action" | "confirmed")
                        || (matches!(r.action.as_str(), "relink" | "relinkMoved")
                            && matches!(key.as_str(), "id" | "expectedLocation"))
                })
            }) {
                return Err(INVALID.into());
            }
        }
        if visual.as_ref().is_some_and(visual::Action::writes) && !r.confirmed {
            return Err("内容を確認してから実行してください。".into());
        }
        Ok((r, visual))
    }

    fn job(&self) -> Result<Option<String>, String> {
        let key = self.job_key.as_deref().ok_or(INVALID)?;
        if key.len() != 32 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(INVALID.into());
        }
        Ok(Some(key.to_owned()))
    }
}

fn trial_registry(root: &Path) -> Result<(PathBuf, ProjectRegistry), String> {
    local(root)?;
    let stores = root.join("local-history");
    if present(&stores)? {
        local(&stores)?;
    }
    // load() validates a persisted file and refuses lost/corrupt state. For
    // a first capture it returns an empty, not-yet-versioned registry.
    Ok((stores, ProjectRegistry::load(root)?))
}

pub(crate) fn registration(
    root: &Path,
    project: &Path,
) -> Result<Option<TrackedProjectRecord>, String> {
    local(project)?;
    let (stores, registry) = trial_registry(root)?;
    let key = registry::path_norm_key(project.to_str().ok_or(INVALID)?);
    let Some(record) = registry.find_by_path(&key) else {
        return Ok(None);
    };
    checked_record(&stores, project, record).map(Some)
}

fn checked_record(
    stores: &Path,
    project: &Path,
    record: &TrackedProjectRecord,
) -> Result<TrackedProjectRecord, String> {
    // A normalized path may identify a record but never authorizes following
    // an alternative spelling through a junction or another volume.
    let registered = Path::new(&record.project_path);
    if registered != project {
        local(registered)?;
        if !same_file::is_same_file(registered, project).map_err(|_| STORE)? {
            return Err(STORE.into());
        }
    }
    let mut current = record.clone();
    // Do not trust even a valid-looking registration copied from another profile.
    let store = Path::new(record.store_path.as_deref().ok_or(STORE)?);
    let approved = match record.custom_history_root.as_deref() {
        None => store.parent() == Some(stores),
        Some(custom) => {
            let parent = Path::new(custom);
            store.parent() == Some(parent)
                && parent != stores
                && locations::is_root(stores.parent().ok_or(STORE)?, parent)
        }
    };
    if !approved
        || record.pending_relink
        || store.file_name().and_then(|n| n.to_str()) != Some(&record.tracking_id)
        || record.tracking_id.len() != 17
        || !record.tracking_id.starts_with("proj_")
        || !record.tracking_id[5..]
            .bytes()
            .all(|b| b.is_ascii_hexdigit())
    {
        return Err(STORE.into());
    }
    local(store)?;
    if let Some(binding) = &record.store_binding
        && registry::read_dir_file_id(store).as_ref() != Some(&binding.directory_id)
    {
        return Err(STORE.into());
    }
    check_project_settings(project)?;
    let fp = registry::compute_fingerprint(project);
    if fp.dir_file_id.is_none()
        || record.fingerprint.dir_file_id != fp.dir_file_id
        || !record.fingerprint.matches(&fp)
    {
        current.state = Tracking::NeedsRelink;
    }
    Ok(current)
}

fn check_project_settings(project: &Path) -> Result<(), String> {
    local(&project.join("ProjectSettings"))?;
    let settings = project.join("ProjectSettings/ProjectSettings.asset");
    if present(&settings)? && !super::pictures::real(&settings, false) {
        return Err(STORE.into());
    }
    Ok(())
}

fn relink_key(record: &TrackedProjectRecord) -> Option<String> {
    use sha2::{Digest, Sha256};
    if record.state != Tracking::NeedsRelink
        || record.trial_automatic
        || record.pending_op_id.is_some()
        || record.fingerprint.dir_file_id.is_none()
        || registry::compute_fingerprint(Path::new(&record.project_path)) != record.fingerprint
    {
        return None;
    }
    let identity = serde_json::to_vec(&(
        location_key(record)?,
        &record.project_path,
        &record.fingerprint,
    ))
    .ok()?;
    Some(format!("{:x}", Sha256::digest(identity)))
}

fn enabled(app: &AppHandle) -> Result<bool, String> {
    let state = app.state::<AppState>();
    let db = uno_host::database(&state)?;
    history::enabled(&db)
}

fn location_key(record: &TrackedProjectRecord) -> Option<String> {
    use sha2::{Digest, Sha256};
    let binding = record.store_binding.as_ref()?;
    let path = record.store_path.as_deref()?;
    Some(format!(
        "{:x}",
        Sha256::digest(
            [
                record.tracking_id.as_str(),
                path,
                &binding.store_id,
                &binding.directory_id
            ]
            .join("\0")
        )
    ))
}

fn at_default(store: Option<&str>, default: &Path) -> bool {
    store
        .and_then(|s| Path::new(s).parent())
        .is_some_and(|parent| {
            registry::path_norm_key(&parent.to_string_lossy())
                == registry::path_norm_key(&default.to_string_lossy())
        })
}

fn settings(app: &AppHandle, root: &Path, overview: bool) -> Result<Value, String> {
    let supported = history::supported();
    // Even if the location index is damaged, let the user turn off new
    // captures and reach recovery. Never silently reset to the standard path.
    let locations = match Catalog::load(root) {
        Ok(catalog) => catalog,
        Err(error) => {
            return Ok(json!({
                "supported":supported, "enabled":supported && enabled(app)?, "locationError":error
            }));
        }
    };
    let default = locations.default_root(root);
    let mut projects = Vec::new();
    let mut moved = Vec::<Value>::new();
    let on = supported && enabled(app)?;
    if supported {
        // Use the live project's name and id, never an unverified path/name
        // from a copied registry. Load the registry and Unity inventory once.
        let ((stores, registry), ledger) = match trial_registry(root)
            .and_then(|pair| registry::ImportLedger::load(root).map(|ledger| (pair, ledger)))
        {
            Ok(pair) => pair,
            Err(error) if error.starts_with("[履歴修復]") => {
                return Ok(json!({"supported":true, "enabled":enabled(app)?,
                    "historyRoot":default, "registryError":error}));
            }
            Err(error) => return Err(error),
        };
        if !registry.projects.is_empty() {
            let inventory = crate::commands::unity_project_list_blocking(app)?.projects;
            #[cfg(all(windows, feature = "experimental-local-history"))]
            if on {
                moved =
                    history::desktop_moved_projects(root, &registry, &ledger, &inventory, false);
            }
            let pending = (overview && on).then(|| PendingImports::new(&ledger));
            for p in inventory {
                if p.hidden || p.state != "ok" {
                    continue;
                }
                let Some(candidate) = registry.find_by_path(&registry::path_norm_key(&p.path))
                else {
                    continue;
                };
                let path = Path::new(&p.path);
                let record = local(path)
                    .ok()
                    .and_then(|_| checked_record(&stores, path, candidate).ok());
                let state = record.as_ref().map_or(Tracking::NeedsRelink, |r| r.state);
                let store = record.as_ref().and_then(|r| r.store_path.as_deref());
                let mut row = json!({
                    "id": p.id, "name": p.name, "state": state.as_str(),
                    "storePath":store, "atDefault":at_default(store, &default),
                    "locationKey":record.as_ref().and_then(location_key),
                    "automatic":record.as_ref().is_some_and(|r| r.trial_automatic)
                });
                if let (Some(pending), Some(record)) = (&pending, &record) {
                    add_overview(&mut row, record, pending);
                }
                projects.push(row);
            }
        }
    }
    Ok(json!({
        "supported": supported, "enabled": on, "movedProjects": moved,
        "historyRoot":default, "standardRoot":root.join("local-history"), "defaultParent":locations.default_parent(),
        "unavailableRoots": locations.unavailable().collect::<Vec<_>>(),
        "unityListening":uno_host::unity_listening(app),
        "projects":projects
    }))
}

fn add_overview(row: &mut Value, record: &TrackedProjectRecord, pending: &PendingImports) {
    if !matches!(record.state, Tracking::Active | Tracking::Paused) {
        return;
    }
    row["lastCapturedAt"] = json!(record.last_captured_at.as_deref().and_then(super::utc));
    row["lastReason"] = json!(record.last_reason.as_deref().and_then(super::capture_reason));
    row["captureWarning"] = json!(super::capture_warning(record));
    row["unresolved"] = json!(pending.for_record(record).ok().map(|entries| entries.len()));
    // A missing or changing index is not evidence of an empty timeline.
    if let Ok((history, backups)) = super::overview_counts(record) {
        row["history"] = json!(history);
        row["backups"] = json!(backups);
    }
}

// Index the ledger once for the whole inventory. Use the same three bindings
// and acknowledgement checks as the individual trial project.
struct PendingImports<'a> {
    ids: HashMap<&'a str, usize>,
    entries: HashMap<(String, String, String), Vec<registry::ImportLedgerEntry>>,
}

impl<'a> PendingImports<'a> {
    fn new(ledger: &'a registry::ImportLedger) -> Self {
        let mut pending = Self {
            ids: HashMap::new(),
            entries: HashMap::new(),
        };
        for entry in &ledger.entries {
            *pending.ids.entry(entry.import_id.as_str()).or_default() += 1;
        }
        for entry in ledger.unresolved() {
            let Some(id) = entry.tracking_id.as_ref() else {
                continue;
            };
            let key = (
                id.clone(),
                registry::path_norm_key(&entry.project_path),
                registry::path_norm_key(&entry.store_path),
            );
            pending.entries.entry(key).or_default().push(entry);
        }
        pending
    }

    fn for_record(
        &self,
        record: &TrackedProjectRecord,
    ) -> Result<&[registry::ImportLedgerEntry], String> {
        let key = (
            record.tracking_id.clone(),
            registry::path_norm_key(&record.project_path),
            registry::path_norm_key(record.store_path.as_deref().ok_or(STORE)?),
        );
        let alerts = self.entries.get(&key).map_or(&[][..], Vec::as_slice);
        // Never match an ambiguous id, even if the other row was completed.
        if alerts.iter().any(|entry| {
            entry.import_id.trim().is_empty() || self.ids.get(entry.import_id.as_str()) != Some(&1)
        }) {
            return Err("導入の記録を特定できません。試用版の導入台帳を確認してください。".into());
        }
        Ok(alerts)
    }
}

fn unresolved(
    root: &Path,
    record: &TrackedProjectRecord,
) -> Result<Vec<registry::ImportLedgerEntry>, String> {
    let ledger = registry::ImportLedger::load(root)?;
    Ok(PendingImports::new(&ledger).for_record(record)?.to_vec())
}

fn status(
    app: &AppHandle,
    root: &Path,
    enabled: bool,
    record: Option<&TrackedProjectRecord>,
) -> Result<Value, String> {
    let mut alerts = Vec::new();
    let mut registry_error = None;
    let mut last_error = record.and_then(|r| r.last_error.as_deref());
    if record.is_some_and(|r| r.state == Tracking::NeedsRelink)
        && let Err(error) = registry::ImportLedger::load(root)
    {
        registry_error = Some(error);
    }
    if let Some(record) = record.filter(|r| matches!(r.state, Tracking::Active | Tracking::Paused))
    {
        match unresolved(root, record) {
            Ok(entries) => {
                for entry in entries {
                    alerts.push(json!({
                        "importId":entry.import_id, "beforePointId":entry.before_point_id,
                        "updatedAt":entry.updated_at, "state":entry.phase
                    }));
                }
            }
            // Keep the opt-out available when the ledger is unreadable.
            // The ack command independently requires a valid, unique entry.
            Err(error) => {
                if error.starts_with("[履歴修復]") {
                    registry_error = Some(error);
                }
                last_error =
                    Some("導入前の記録を確認できません。試用版の導入台帳を確認してください。")
            }
        }
    }
    let locations = Catalog::load(root)?;
    let default = locations.default_root(root);
    let store = record.and_then(|r| r.store_path.as_deref());
    Ok(json!({
        "supported":history::supported(), "enabled":enabled, "historyRoot":default,
        "standardRoot":root.join("local-history"), "defaultParent":locations.default_parent(),
        "storePath":store, "atDefault":at_default(store, &default),
        "locationKey":record.and_then(location_key),
        "registryError":registry_error,
        "relinkKey":if registry_error.is_none() { record.and_then(relink_key) } else { None },
        "state":record.map_or("none", |r| r.state.as_str()),
        "automatic":record.is_some_and(|r| r.trial_automatic),
        "unityListening":uno_host::unity_listening(app), "alerts":alerts,
        "lastError":last_error
    }))
}

fn check_recording(app: &AppHandle, path: &Path) -> Result<(), String> {
    projects::check_launch(app, path).map_err(|_| {
        "プロジェクト同期の登録を確認してください。同期中のプロジェクトは記録できません。".into()
    })
}

pub(super) fn check_reader(app: &AppHandle, root: &Path, project: &Path) -> Result<(), String> {
    if !enabled(app)? || registration(root, project)?.is_none() {
        return Err(INVALID.into());
    }
    Ok(())
}

fn destination(
    path: &Path,
    root: &Path,
    original: &Path,
    project: &Path,
    resume: bool,
) -> Result<(), String> {
    external_destination(path, &[root, original, project], resume)
}

pub(super) fn external_destination(
    path: &Path,
    protected: &[&Path],
    resume: bool,
) -> Result<(), String> {
    let name = path.file_name().and_then(|n| n.to_str()).ok_or(TARGET)?;
    if crate::library_files::safe_filename(name).as_deref() != Some(name) {
        return Err(TARGET.into());
    }
    let parent = path.parent().ok_or(TARGET)?;
    local(parent)?;
    for dir in parent.ancestors() {
        for protected in protected {
            if present(protected)? && same_file::is_same_file(dir, protected).map_err(|_| TARGET)? {
                return Err(TARGET.into());
            }
        }
        if present(&dir.join("ProjectSettings/ProjectVersion.txt"))?
            || present(&dir.join("ProjectSettings/ProjectSettings.asset"))?
            || present(&dir.join("store.json"))?
            || present(&dir.join(locations::MARKER))?
        {
            return Err(TARGET.into());
        }
    }
    if present(path)? {
        if !resume {
            return Err(TARGET.into());
        }
        local(path)?;
    }
    Ok(())
}

async fn points(
    app: &AppHandle,
    store: String,
    verify: bool,
) -> Result<history::LocalHistoryPointsReply, String> {
    let mut result = history::local_history_points_native(
        app.clone(),
        app.state(),
        app.state(),
        store,
        verify,
        |_, _, _| {},
    )
    .await?;
    // Only the engine's persisted, canonical drive paths need presentation
    // in the same form as plan.destination. Never strip user input or UNC.
    for pending in &mut result.incomplete_exports {
        if let Some(path) = pending.destination.strip_prefix(r"\\?\")
            && matches!(path.as_bytes(), [a, b':', b'\\', ..] if a.is_ascii_alphabetic())
        {
            pending.destination = path.to_owned();
        }
    }
    Ok(result)
}

pub(in crate::uno_host) async fn execute(
    app: &AppHandle,
    root: &Path,
    req: &Value,
) -> Result<Value, String> {
    let (r, visual) = Request::parse(req)?;
    let source = app.try_state::<super::Source>().ok_or(INVALID)?;
    if r.op != "historyWork" || app.try_state::<uno_host::Trial>().is_none() || source.0 == root {
        return Err(INVALID.into());
    }
    if r.action == "settings" {
        return settings(app, root, false);
    }
    if r.action == "overview" {
        let app = app.clone();
        let root = root.to_owned();
        return tokio::task::spawn_blocking(move || settings(&app, &root, true))
            .await
            .map_err(|_| "改変履歴の一覧を確認できませんでした。".to_string())?;
    }
    if !history::supported() {
        return if r.action == "status" {
            status(app, root, false, None)
        } else {
            Err(ENGINE.into())
        };
    }
    if matches!(
        r.action.as_str(),
        "enable"
            | "setDefaultRoot"
            | "moveStore"
            | "start"
            | "pause"
            | "resumeRecording"
            | "protect"
            | "export"
            | "resume"
            | "automatic"
            | "ack"
            | "promote"
    ) && !r.confirmed
    {
        return Err("内容を確認してから実行してください。".into());
    }
    if r.action == "setDefaultRoot" {
        Catalog::load(root)?.select(root, &source.0, r.parent.as_deref(), true, true)?;
        return settings(app, root, false);
    }
    #[cfg(all(windows, feature = "experimental-local-history"))]
    if r.action == "repairRegistry" {
        if !enabled(app)? {
            return Err("試用版の改変履歴を有効にしてください。".into());
        }
        let visible = crate::commands::unity_project_list_blocking(app)?
            .projects
            .into_iter()
            .filter(|p| !p.hidden && p.state == "ok")
            .map(|p| PathBuf::from(p.path))
            .filter(|path| check_project_settings(path).is_ok())
            .collect::<Vec<_>>();
        let progress = crate::progress::ProgressGuard::new(app.clone(), "local-history-repair");
        progress.update(0, 1, "試用版の履歴の管理情報を修復しています");
        let message = history::desktop_repair(app, &visible)?;
        progress.done_with(1, "履歴の管理情報を修復しました");
        return Ok(json!({"message":message}));
    }
    let project =
        r.id.as_deref()
            .map(|id| projects::visible_project(app, id))
            .transpose()?;
    if r.action == "enable" {
        history::local_history_set_enabled_native(
            app.clone(),
            app.state(),
            app.state(),
            r.enabled.ok_or(INVALID)?,
        )?;
        return Ok(json!({}));
    }
    let project = project.ok_or(INVALID)?;
    let path = Path::new(&project.path);
    let active = enabled(app)?;
    let record = if active {
        registration(root, path)?
    } else {
        None
    };
    if r.action == "status" {
        #[cfg(all(windows, feature = "experimental-local-history"))]
        let record = match record {
            Some(rec) if rec.state == Tracking::Initializing && rec.pending_op_id.is_some() => {
                history::reconcile_desktop_initial(app.clone(), rec).await?;
                registration(root, path)?
            }
            other => other,
        };
        let mut info = status(app, root, active, record.as_ref())?;
        #[cfg(all(windows, feature = "experimental-local-history"))]
        if active && record.is_none() {
            let (_, registry) = trial_registry(root)?;
            if !registry.projects.is_empty()
                && let Ok(ledger) = registry::ImportLedger::load(root)
            {
                info["movedProjects"] = json!(history::desktop_moved_projects(
                    root,
                    &registry,
                    &ledger,
                    std::slice::from_ref(&project),
                    true,
                ));
            }
        }
        return Ok(info);
    }
    if !active {
        return Err("試用版の改変履歴を有効にしてください。".into());
    }
    if matches!(
        r.action.as_str(),
        "preview"
            | "start"
            | "capture"
            | "resumeRecording"
            | "moveStore"
            | "relink"
            | "relinkMoved"
    ) {
        check_recording(app, path)?;
    }
    #[cfg(all(windows, feature = "experimental-local-history"))]
    if r.action == "relinkMoved" && record.is_none() {
        history::desktop_relink_moved(
            app,
            &project,
            r.expected_location.as_deref().ok_or(INVALID)?,
        )?;
        return Ok(json!({}));
    }
    if r.action == "preview" && record.is_none() {
        let custom =
            Catalog::load(root)?.select(root, &source.0, r.parent.as_deref(), false, false)?;
        return Ok(json!(
            history::local_history_preview_init_native(
                app.clone(),
                app.state(),
                app.state(),
                project.path,
                custom
            )
            .await?
        ));
    }
    if r.action == "start" && record.is_none() {
        let job = r.job()?;
        let custom =
            Catalog::load(root)?.select(root, &source.0, r.parent.as_deref(), true, false)?;
        let result = history::local_history_start_project_native(
            app.clone(),
            app.state(),
            app.state(),
            project.path.clone(),
            Some(project.name),
            custom,
            None,
            None,
            job,
        )
        .await?;
        // The first capture is manual until it is actually published and
        // the same trial registration has been revalidated. Never opt in a
        // pending initial operation, including one recovered on a later run.
        #[cfg(all(windows, feature = "experimental-local-history"))]
        if r.automatic == Some(true)
            && result.capture.published
            && result.project.state == Tracking::Active
        {
            let current = registration(root, path)?
                .filter(|registered| {
                    registered.tracking_id == result.project.tracking_id
                        && registered.state == Tracking::Active
                })
                .ok_or(STORE)?;
            check_recording(app, path)?;
            history::desktop_automatic(app, &current, true).map_err(|_| {
                "初回の履歴は保存しました。自動記録は有効にできませんでした。状態を読み直してから再度お試しください。"
            })?;
            let mut saved = result;
            saved.project.trial_automatic = true;
            return Ok(json!(saved));
        }
        return Ok(json!(result));
    }
    let record = record.ok_or(INVALID)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    if r.action == "relink" {
        if relink_key(&record) != r.expected_location {
            return Err(STORE.into());
        }
        history::desktop_relink(app, &record)?;
        return Ok(json!({}));
    }
    if !matches!(record.state, Tracking::Paused | Tracking::Active) {
        return Err(STORE.into());
    }
    if r.action == "moveStore" {
        if location_key(&record) != r.expected_location {
            return Err(
                "移動元の履歴が変わりました。一覧を更新してから選び直してください。".into(),
            );
        }
        let target = Catalog::load(root)?
            .select(root, &source.0, r.parent.as_deref(), true, false)?
            .unwrap_or_else(|| root.join("local-history").to_string_lossy().into_owned());
        let progress = crate::progress::ProgressGuard::new(app.clone(), "local-history-move");
        progress.update(0, 1, "履歴と写真をコピーして検証しています");
        let result = history::local_history_move_store_native(
            app.clone(),
            app.state(),
            app.state(),
            record.store_path.ok_or(STORE)?,
            target,
        )
        .await?;
        progress.done_with(1, "履歴と写真の移動が完了しました");
        return Ok(json!(result));
    }
    #[cfg(all(windows, feature = "experimental-local-history"))]
    if r.action == "automatic" {
        let on = r.enabled.ok_or(INVALID)?;
        if on {
            check_recording(app, path)?;
        }
        history::desktop_automatic(app, &record, on)?;
        return Ok(json!({}));
    }
    #[cfg(all(windows, feature = "experimental-local-history"))]
    if r.action == "ack" {
        let id = r
            .import_id
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .ok_or(INVALID)?;
        if !unresolved(root, &record)?
            .iter()
            .any(|entry| entry.import_id == id)
        {
            return Err(INVALID.into());
        }
        history::desktop_ack(app, &record, id)?;
        return Ok(json!({}));
    }
    if let Some(request) = r.comparison {
        return request.execute(app, record).await;
    }
    let store = record.store_path.ok_or(STORE)?;
    if let Some(action) = visual {
        return action.execute(app, store).await;
    }
    let point = || r.point_id.clone().filter(|s| !s.is_empty()).ok_or(INVALID);
    let export = || r.export_id.clone().filter(|s| !s.is_empty()).ok_or(INVALID);
    match r.action.as_str() {
        "points" => Ok(json!(points(app, store, r.verify.unwrap_or(false)).await?)),
        "describe" => Ok(json!(
            history::local_history_describe_native(
                app.clone(),
                app.state(),
                app.state(),
                store,
                point()?,
            )
            .await?
        )),
        "restoreTargets" | "retryRegistration" => {
            let targets = history::local_history_restore_targets_native(
                app.clone(),
                app.state(),
                store.clone(),
            )
            .await?;
            if r.action == "restoreTargets" {
                return Ok(json!({"targets":targets}));
            }
            let id = export()?;
            if !targets.iter().any(|item| {
                item["exportId"] == id
                    && item["registrationFailed"] == true
                    && item["editorVersion"].is_string()
            }) {
                return Err("再登録できる復元先を確認してください。".into());
            }
            history::local_history_retry_registration_native(app.clone(), app.state(), store, id)
                .await?;
            Ok(json!({}))
        }
        "capture" if record.state == Tracking::Active => Ok(json!(
            history::local_history_capture_native(
                app.clone(),
                app.state(),
                app.state(),
                project.path,
                Some(project.name),
                Some("manual".into()),
                r.job()?
            )
            .await?
        )),
        "pause" | "resumeRecording" => {
            let action = match (r.action.as_str(), record.state) {
                ("pause", Tracking::Active) => "pause",
                ("resumeRecording", Tracking::Paused) => "resume",
                _ => return Err(INVALID.into()),
            };
            history::local_history_set_project_state_native(
                app.clone(),
                app.state(),
                app.state(),
                record.tracking_id,
                action.into(),
                None,
            )
            .await?;
            Ok(json!({}))
        }
        "protect" => {
            history::local_history_protect_native(
                app.clone(),
                app.state(),
                app.state(),
                store,
                point()?,
                r.protected.ok_or(INVALID)?,
            )
            .await?;
            Ok(json!({}))
        }
        "promote" => {
            history::local_history_promote_backup_native(
                app.clone(),
                app.state(),
                app.state(),
                store,
                point()?,
            )
            .await?;
            Ok(json!({}))
        }
        "plan" | "export" | "resume" | "cancelExport" => {
            let dest = r.destination.clone().ok_or(TARGET)?;
            let pending = matches!(r.action.as_str(), "resume" | "cancelExport");
            destination(Path::new(&dest), root, &source.0, path, pending)?;
            if r.action == "plan" {
                return Ok(json!(
                    history::local_history_plan_export_native(
                        app.clone(),
                        app.state(),
                        app.state(),
                        store,
                        point()?,
                        dest
                    )
                    .await?
                ));
            }
            if pending {
                let eid = export()?;
                let list = points(app, store.clone(), false).await?;
                let mut matching = list
                    .incomplete_exports
                    .iter()
                    .filter(|item| item.export_id == eid);
                if matching.next().is_none_or(|item| item.destination != dest)
                    || matching.next().is_some()
                {
                    return Err(
                        "中断した復元の保存先が変わりました。もう一度確認してください。".into(),
                    );
                }
                if r.action == "cancelExport" {
                    history::local_history_cancel_export_native(
                        app.clone(),
                        app.state(),
                        app.state(),
                        store,
                        eid,
                        Some(PathBuf::from(dest)),
                    )
                    .await?;
                    return Ok(json!({}));
                }
                let note = history::local_history_resume_export_native(
                    app.clone(),
                    app.state(),
                    app.state(),
                    store,
                    eid,
                    r.job()?,
                )
                .await?;
                return Ok(json!({"vpmNotice":note}));
            }
            Ok(json!(
                history::local_history_export_native(
                    app.clone(),
                    app.state(),
                    app.state(),
                    store,
                    point()?,
                    dest,
                    Some(export()?),
                    r.job()?
                )
                .await?
            ))
        }
        _ => Err(INVALID.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(value: Value) -> Result<Request, String> {
        Request::parse(&value).map(|(request, _)| request)
    }

    #[test]
    fn repair_and_relink_require_consent_and_distinct_targets() {
        let repair = json!({"op":"historyWork","action":"repairRegistry","confirmed":true});
        let relink = json!({"op":"historyWork","action":"relink","confirmed":true,
            "id":"visible","expectedLocation":"previous"});
        for mut input in [repair.clone(), relink.clone()] {
            assert!(request(input.clone()).is_ok());
            input["confirmed"] = json!(false);
            assert!(request(input.clone()).is_err());
            input["confirmed"] = json!(true);
            for field in [
                "storePath",
                "trackingId",
                "destination",
                "automatic",
                "enabled",
                "parent",
            ] {
                let mut invalid = input.clone();
                invalid[field] = json!(null);
                assert!(request(invalid).is_err());
            }
        }
        let mut invalid = repair;
        invalid["id"] = json!("visible");
        assert!(request(invalid).is_err());
        for field in ["expectedLocation", "id"] {
            let mut invalid = relink.clone();
            invalid.as_object_mut().unwrap().remove(field);
            assert!(request(invalid).is_err());
        }
    }

    #[test]
    fn location_requests_have_separate_project_and_default_scopes() {
        let global =
            json!({"op":"historyWork","action":"setDefaultRoot","parent":"","confirmed":true});
        assert!(request(global.clone()).is_ok());
        let mut invalid = global;
        invalid["id"] = json!("p");
        assert!(request(invalid).is_err());
        for input in [
            json!({"op":"historyWork","action":"setDefaultRoot"}),
            json!({"op":"historyWork","action":"moveStore","id":"p"}),
            json!({"op":"historyWork","action":"moveStore","id":"p","expectedLocation":"","parent":""}),
            json!({"op":"historyWork","action":"start","id":"p","parent":null}),
            json!({"op":"historyWork","action":"capture","id":"p","parent":"outside"}),
            json!({"op":"historyWork","action":"preview","id":"p","expectedLocation":"old"}),
        ] {
            assert!(request(input).is_err());
        }
    }

    #[test]
    fn only_global_actions_can_omit_the_visible_project_id() {
        for action in ["settings", "enable"] {
            assert!(request(json!({"op":"historyWork","action":action})).is_ok());
        }
        for action in [
            "status",
            "automatic",
            "ack",
            "promote",
            "start",
            "pause",
            "capture",
        ] {
            assert!(request(json!({"op":"historyWork","action":action})).is_err());
        }
        assert!(request(json!({"op":"historyWork","action":"settings","id":"bad"})).is_err());
        assert!(request(json!({"op":"historyWork","action":"enable","automatic":true})).is_err());
        assert!(
            request(json!({"op":"historyWork","action":"ack","id":"p","trackingId":"foreign"}))
                .is_err()
        );
        assert!(
            request(json!({"op":"historyWork","action":"promote","id":"p","storePath":"foreign"}))
                .is_err()
        );
        let start = request(json!({"op":"historyWork","action":"start","id":"p"})).unwrap();
        assert!(!start.automatic.unwrap_or(false));
        let opt_in =
            request(json!({"op":"historyWork","action":"start","id":"p","automatic":true}))
                .unwrap();
        assert_eq!(opt_in.automatic, Some(true));
    }

    #[test]
    fn trial_verification_and_restore_actions_have_disjoint_scopes() {
        let export = "a".repeat(32);
        for mut input in [
            json!({"op":"historyWork","action":"describe","id":"p","pointId":"point"}),
            json!({"op":"historyWork","action":"restoreTargets","id":"p"}),
            json!({"op":"historyWork","action":"retryRegistration","id":"p",
                "exportId":export,"confirmed":true}),
            json!({"op":"historyWork","action":"cancelExport","id":"p",
                "exportId":export,"confirmed":true,"destination":"D:/copy"}),
        ] {
            assert!(request(input.clone()).is_ok());
            for field in [
                "storePath",
                "projectPath",
                "jobKey",
                "destination",
                "pointId",
            ] {
                let mut invalid = input.clone();
                invalid[field] = Value::Null;
                assert!(request(invalid).is_err());
            }
            if input.get("confirmed").is_some() {
                let mut bad = input.clone();
                bad["exportId"] = json!("../other");
                assert!(request(bad).is_err());
                input["confirmed"] = json!(false);
                assert!(request(input).is_err());
            }
        }
    }

    #[test]
    fn summary_accepts_only_project_scoped_generations() {
        let input = json!({"op":"historyWork","action":"summary","id":"p",
            "comparison":{"revision":"snapshot","from":1,"to":2,"backups":false}});
        assert!(request(input.clone()).is_ok());
        for field in ["storePath", "pointId", "confirmed", "projectPath"] {
            let mut bad = input.clone();
            bad[field] = Value::Null;
            assert!(request(bad).is_err());
            let mut bad = input.clone();
            bad["comparison"][field] = json!("foreign");
            assert!(request(bad).is_err());
        }
        let mut bad = input;
        bad["action"] = json!("capture");
        assert!(request(bad).is_err());
    }

    #[test]
    fn overview_accepts_only_a_global_read() {
        let read = json!({"op":"historyWork","action":"overview"});
        assert!(request(read.clone()).is_ok());
        for field in ["id", "confirmed", "enabled", "verify", "jobKey", "storePath"] {
            for value in [json!(null), json!("p"), json!(false)] {
                let mut invalid = read.clone();
                invalid[field] = value;
                assert!(request(invalid).is_err());
            }
        }
    }

    #[test]
    fn overview_exposes_only_checked_metadata_without_guessing_missing_counts() {
        let mut record: TrackedProjectRecord = serde_json::from_value(json!({
            "trackingId":"proj_0123456789ab", "projectPath":"C:/Projects/Avatar",
            "displayName":"Avatar", "fingerprint":{}, "storePath":"C:/Trial/Store",
            "state":"paused", "unityWasRunning":false, "lastError":"private",
            "lastCapturedAt":"2026-12-26T12:00:00+09:00", "lastReason":"before_import"
        }))
        .unwrap();
        let ledger = registry::ImportLedger::default();
        let pending = PendingImports::new(&ledger);
        let mut row = json!({});
        add_overview(&mut row, &record, &pending);
        assert_eq!(
            row,
            json!({
                "lastCapturedAt":"2026-12-26T03:00:00+00:00","lastReason":"before_import",
                "captureWarning":true,"unresolved":0
            })
        );
        record.state = Tracking::Active;
        record.last_reason = Some("private".into());
        record.last_captured_at = Some("invalid".into());
        add_overview(&mut row, &record, &pending);
        assert!(row["lastCapturedAt"].is_null());
        assert!(row["lastReason"].is_null());
        for state in [Tracking::NeedsRelink, Tracking::Initializing] {
            let mut row = json!({});
            record.state = state;
            add_overview(&mut row, &record, &pending);
            assert_eq!(row, json!({}));
        }
    }

    #[test]
    fn manual_registration_stays_manual_and_alerts_require_all_three_bindings() {
        let data = tempfile::tempdir().unwrap();
        let record: TrackedProjectRecord = serde_json::from_value(json!({
            "trackingId":"proj_0123456789ab", "projectPath":"C:/Projects/Avatar",
            "displayName":"Avatar", "fingerprint":{}, "storePath":"C:/Trial/Store",
            "state":"active", "unityWasRunning":false
        }))
        .unwrap();
        assert!(!record.trial_automatic);
        let sample = registry::ImportLedgerEntry {
            import_id: "matched".into(),
            project_path: "c:/projects/avatar/".into(),
            tracking_id: Some(record.tracking_id.clone()),
            store_path: "c:/trial/store/".into(),
            before_point_id: "point".into(),
            package_names: vec!["private".into()],
            phase: "planned".into(),
            updated_at: "2026-12-26T01:00:00Z".into(),
            acknowledged: false,
        };
        let mut ledger = registry::ImportLedger::default();
        ledger.entries.push(sample.clone());
        for (index, entry) in [
            registry::ImportLedgerEntry {
                tracking_id: None,
                ..sample.clone()
            },
            registry::ImportLedgerEntry {
                project_path: "C:/Projects/Other".into(),
                ..sample.clone()
            },
            registry::ImportLedgerEntry {
                store_path: "C:/Normal/Store".into(),
                ..sample.clone()
            },
            registry::ImportLedgerEntry {
                acknowledged: true,
                ..sample.clone()
            },
            registry::ImportLedgerEntry {
                phase: "completed".into(),
                ..sample.clone()
            },
        ]
        .into_iter()
        .enumerate()
        {
            ledger.entries.push(registry::ImportLedgerEntry {
                import_id: index.to_string(),
                ..entry
            });
        }
        ledger.save(data.path()).unwrap();
        let entries = unresolved(data.path(), &record).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].import_id, "matched");
        let mut row = json!({});
        add_overview(&mut row, &record, &PendingImports::new(&ledger));
        assert_eq!(row["unresolved"], 1);
        assert!(!row.to_string().contains("private"));
        ledger.entries.push(registry::ImportLedgerEntry {
            tracking_id: None,
            ..sample
        });
        add_overview(&mut row, &record, &PendingImports::new(&ledger));
        assert!(row["unresolved"].is_null());
        ledger.save(data.path()).unwrap();
        assert!(
            unresolved(data.path(), &record).is_err(),
            "an ambiguous id cannot be acknowledged"
        );
    }
}
