//! Trial-only, explicitly started sync. No persisted switch or startup worker.
//! The shared 2.x migration lease outlives every operation and the hub thread.
mod environment;
mod first_send;
mod locks;
mod notice;
#[path = "sync_preflight.rs"]
mod preflight;
mod progress;
mod receive;
mod registration;
pub(super) mod relocate;
mod review;
mod server;
mod switch;
mod tray;

use super::{Trial, history::Source, projects};
use crate::{library_migration, unity, unity_projects::UnityProject};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};
use vcc_git_sync::{
    autosync::ProjectStatus,
    editor,
    engine::EngineOptions,
    pathsafe,
    registry::{ProjectRow, RegistryOptions},
    service::AppService,
    unity::{self as detection, Freshness, ProcessView, UnityDetector, UnityMonitor, UnityVerdict},
};

const CHANGED: &str = "同期の登録や対象が変わりました。読み直してからもう一度確認してください。";
const FAILED: &str = "同期の状態を確認できません。試用版を終了してから通常版で確認してください。";
const BUSY: &str = "同期が完了し、Unity が閉じていることを確認してから読み直してください。";
const VERSION: &str = "プロジェクトと同じ版の Unity が見つかりません。同期設定と Unity Hub のインストールを確認してください。";

#[derive(Default)]
pub(super) struct Session(Mutex<State>);

#[derive(Default)]
struct State {
    active: Option<Running>,
    review: Option<Review>,
    preflight: Option<preflight::Review>,
    registration: Option<registration::Review>,
    server: Option<server::Review>,
    receive: Option<receive::Review>,
    switch: Option<switch::Review>,
    relocate: Option<relocate::Review>,
    lock_review: Option<locks::Review>,
}

struct Review {
    revision: String,
    id: Option<String>,
    launch_version: Option<String>,
    plan: Plan,
    book: review::Book,
}

fn revision() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| FAILED)?;
    Ok(format!("{:032x}", u128::from_le_bytes(bytes)))
}

#[derive(PartialEq)]
struct Plan {
    config: [u8; 32],
    targets: Vec<Target>,
}

#[derive(PartialEq)]
struct Target {
    path: PathBuf,
    resolved: PathBuf,
    project_id: Option<String>,
    remote: Option<String>,
}

fn eligible(row: &ProjectRow) -> bool {
    // Mirrors AppService::eligible in the pinned engine.
    row.enabled
        && row.folder_exists
        && (row.sandbox || row.real_project)
        && row.repo_ready
        && !row.record_only
}

fn config_digest(options: &RegistryOptions) -> Result<[u8; 32], String> {
    let path = &options.config_path;
    match path.symlink_metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok([0; 32]),
        Ok(meta) if meta.is_file() && !meta.is_symlink() => {
            Ok(Sha256::digest(fs::read(path).map_err(|_| FAILED)?).into())
        }
        _ => Err(FAILED.into()),
    }
}

impl Plan {
    fn read(options: &RegistryOptions) -> Result<Self, String> {
        let config = config_digest(options)?;
        let rows = projects::registrations(options, None)?;
        let mut targets = Vec::<Target>::new();
        for row in rows.into_iter().filter(eligible) {
            let path = PathBuf::from(row.path.as_str());
            if !path.is_absolute()
                || !row.stored_enabled
                || projects::interrupted(&row)
                || row.release_pending
                || row.unpushed > 0
            {
                return Err(FAILED.into());
            }
            let resolved = path.canonicalize().map_err(|_| FAILED)?;
            if targets
                .iter()
                .any(|t| pathsafe::paths_overlap(&t.path, &path).unwrap_or(true))
            {
                return Err(FAILED.into());
            }
            targets.push(Target {
                path,
                resolved,
                project_id: row.project_id,
                remote: row.remote,
            });
        }
        if config != config_digest(options)? {
            return Err(CHANGED.into());
        }
        targets.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(Self { config, targets })
    }

    fn verify(&self, options: &RegistryOptions) -> Result<(), String> {
        if *self != Self::read(options)? {
            return Err(CHANGED.into());
        }
        Ok(())
    }

    fn matching(&self, project: &Path) -> Result<Option<&Target>, String> {
        for target in &self.targets {
            if pathsafe::same_path(&target.path, project).map_err(|_| FAILED)?
                || pathsafe::same_path(&target.resolved, project).map_err(|_| FAILED)?
            {
                return Ok(Some(target));
            }
        }
        Ok(None)
    }
}

struct Running {
    locks: locks::Book,
    service: Arc<AppService>,
    notices: Arc<notice::Stream>,
    tray: Option<tray::Worker>,
    plan: Plan,
    launch: Arc<Mutex<Option<Launch>>>,
    syncing: Arc<Mutex<progress::Jobs>>,
    launched: Mutex<Option<Instant>>,
    started: Instant,
    _lease: File,
}

impl Drop for Running {
    fn drop(&mut self) {
        // Never join a sampler under the notice lock or after the stop event.
        drop(self.tray.take());
        self.notices.stop();
        // stop() joins the hub. Never release the shared lease on a timer.
        self.locks.cancel_all();
        self.service.stop();
    }
}

#[derive(Clone, PartialEq)]
struct Launch {
    project: PathBuf,
    resolved: PathBuf,
    editor: PathBuf,
    version: String,
}

impl Launch {
    fn valid(&self, exe: &Path) -> bool {
        self.project
            .canonicalize()
            .is_ok_and(|p| p == self.resolved)
            && exe.canonicalize().is_ok_and(|p| p == self.editor)
            && editor::project_unity_version(&self.project).as_deref()
                == Some(self.version.as_str())
    }
}

// The engine resolves the EXE before pulling. Preserve its process probe and
// also recheck the project version when launch_synced probes just before spawn.
fn gate(options: EngineOptions, launch: &Mutex<Option<Launch>>) -> EngineOptions {
    let Some(exe) = options.unity_exe.clone() else {
        return options;
    };
    let approved = launch.lock().ok().and_then(|v| v.clone());
    let probe = options.unity_probe.clone();
    let denied = AtomicBool::new(false);
    options.unity_probe(Arc::new(move |step| {
        let open = probe.as_ref().is_none_or(|probe| probe(step));
        if step == "start" && (open || !approved.as_ref().is_some_and(|a| a.valid(&exe))) {
            denied.store(true, Ordering::Release);
        }
        open || denied.load(Ordering::Acquire)
    }))
}

fn ready(s: &ProjectStatus) -> bool {
    s.state == "idle"
        && matches!(s.phase.as_str(), "synced" | "idle" | "no-remote-main")
        && !s.unity_running
        && !s.dirty
        && !s.waiting_launch
        && s.lock_owner.is_none()
        && s.lock_oid.is_none()
        && !s.lock_stale
        && s.repair.is_none()
        && s.unity_process_check != "unavailable"
}

// A paused/offline project may require the 2.x recovery UI. Never strand the
// user behind our lease when no operation is running and Unity has closed.
fn may_stop(s: &ProjectStatus) -> bool {
    !s.unity_running
        && ((!s.dirty && s.state == "idle")
            || matches!(
                s.state.as_str(),
                "paused-conflict"
                    | "paused-open-unsynced"
                    | "paused-missing"
                    | "unity-crash-suspected"
                    | "offline"
                    | "locked"
                    | "error"
            ))
}

fn name(path: &Path) -> &str {
    path.file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("プロジェクト")
}

impl Running {
    fn start(options: RegistryOptions, plan: Plan, lease: File) -> Result<Self, String> {
        vcc_git_sync::process::hide_child_consoles();
        vcc_git_sync::process::use_standard_tool_dirs();
        let launch = Arc::new(Mutex::new(None));
        let permit = Arc::clone(&launch);
        let syncing = Arc::new(Mutex::new(progress::Jobs::default()));
        let progress = Arc::clone(&syncing);
        let notices = Arc::new(notice::Stream::new(revision()?));
        let hook = Arc::clone(&notices);
        let service = AppService::new(options, std::env::current_exe().map_err(|_| FAILED)?)
            .with_notice_hook(Arc::new(move |event| hook.wake(event.kind)))
            .with_progress_hook(Arc::new(move |event| {
                // Foreground calls own the session lock until they return.
                // Release the progress lock before writing to the UI pipe.
                let update = progress.lock().ok().and_then(|mut jobs| jobs.record(event));
                if let Some(update) = update {
                    super::send(json!({"syncProgress": update}));
                }
            }))
            .with_tuner(Arc::new(move |opts| gate(opts, &permit)));
        let service = Arc::new(service);
        // Prepare a dormant worker before starting the engine. It takes no
        // samples until both registry checks and the start notice succeed.
        let tray = tray::Worker::prepare(&service, &notices.session);
        let running = Self {
            locks: locks::Book::default(),
            service,
            notices,
            tray,
            plan,
            launch,
            syncing,
            launched: Mutex::default(),
            started: Instant::now(),
            _lease: lease,
        };
        running.plan.verify(running.service.registry_options())?;
        // Only the enabled projects. No off-release retries for disabled rows.
        running
            .service
            .start()
            .map_err(|_| "同期を開始できません。通常版で登録を確認してください。")?;
        running.plan.verify(running.service.registry_options())?;
        let summary = running
            .tray
            .as_ref()
            .map(|worker| (worker, tray::label(&running.service)));
        running
            .notices
            .start(&running.service, &running.plan, summary);
        Ok(running)
    }

    fn launching(&self) -> bool {
        self.launched.lock().map_or(true, |at| {
            at.is_some_and(|time| time.elapsed() < Duration::from_secs(15))
        })
    }

    fn starting(&self) -> bool {
        self.started.elapsed() < Duration::from_secs(10)
    }

    fn statuses(&self, selected: Option<&UnityProject>) -> Vec<Value> {
        // The hub omits workers that failed to initialize. Keep every
        // confirmed project visible, including those that never started.
        let statuses = self.service.statuses();
        let jobs = self.syncing.lock().ok().map(|jobs| jobs.clone());
        self.plan.targets.iter().enumerate().map(|(index, target)| {
            let s = statuses.iter().find(|s| Path::new(&s.path) == target.path);
            let label = match s {
                Some(s) => display_state(s),
                None if self.starting() => "同期を準備中",
                None => "同期を開始できません。通常版で登録を確認してください",
            };
            let mut row = json!({
                "name": name(&target.path), "state": label, "targetIndex": index,
                "history": s.is_some(), "restoreBlock": s.map(restore_block).unwrap_or(FAILED),
                "conflict": s.is_some_and(|s| s.state == "paused-conflict"),
                "recover": s.is_some_and(|s| s.state == "paused-open-unsynced"),
                "repairNames": s.is_some_and(|s| s.repair.as_deref() == Some("names")),
                "dirty": s.is_some_and(|s| s.dirty), "running": s.is_some_and(|s| s.unity_running),
                "syncing": jobs.as_ref().is_some_and(|jobs| jobs.background_for(target)),
                "progress": jobs.as_ref().map(|jobs| jobs.for_target(target)).unwrap_or_default(),
                "selected": selected.is_some_and(|p| pathsafe::same_path(Path::new(&p.path),
                    &target.path).unwrap_or(false)),
            });
            self.locks.fill(&mut row,target,s);
            row
        }).collect()
    }

    fn check_stop(&self) -> Result<(), String> {
        if self.launching() || self.syncing.lock().map_err(|_| FAILED)?.has_background() {
            return Err(BUSY.into());
        }
        let detector = Arc::new(UnityDetector::system());
        for target in &self.plan.targets {
            let monitor =
                UnityMonitor::new(Arc::clone(&detector), &target.path).map_err(|_| BUSY)?;
            let view = monitor.view(Freshness::Within(Duration::from_secs(1)));
            let lock = vcc_git_sync::git_ops::unity_lockfile_present(&target.path);
            if view == ProcessView::Unavailable
                || matches!(detection::classify(lock, view), UnityVerdict::Open(_))
            {
                return Err(
                    "同期対象の Unity を閉じ、送信の完了を待ってから終了してください。".into(),
                );
            }
        }
        let statuses = self.service.statuses();
        // The hub may omit a worker that failed to start. Allow recovery after startup.
        if (statuses.len() < self.plan.targets.len() && self.starting())
            || !statuses.iter().all(may_stop)
            || self.syncing.lock().map_err(|_| FAILED)?.has_background()
        {
            return Err(BUSY.into());
        }
        Ok(())
    }

    fn selection(&self, project: &UnityProject) -> Result<&Target, String> {
        let target = self
            .plan
            .matching(Path::new(&project.path))?
            .ok_or(CHANGED)?;
        if project.running != "closed"
            || self.locks.waiting(target)
            || self.launching()
            || self
                .syncing
                .lock()
                .map_err(|_| FAILED)?
                .background_for(target)
            || !self
                .service
                .statuses()
                .iter()
                .any(|s| Path::new(&s.path) == target.path && ready(s))
        {
            return Err(BUSY.into());
        }
        Ok(target)
    }

    fn open(&self, app: &AppHandle, project: &UnityProject) -> Result<Value, String> {
        let target = self.selection(project)?;
        let permit = self.permit(app, project, target)?;
        self.plan.verify(self.service.registry_options())?;
        self.selection(project)?;
        self.launch_checked(target, permit)
    }

    fn permit(
        &self,
        app: &AppHandle,
        project: &UnityProject,
        target: &Target,
    ) -> Result<Launch, String> {
        if project.running != "closed" || !project.editor_available {
            return Err(BUSY.into());
        }
        let exe = editor::find_editor(&target.path, &self.service.settings().unity_path)
            .map_err(|_| VERSION)?;
        let selected = {
            let state = app.state::<crate::AppState>();
            let db = super::database(&state)?;
            crate::db::unity_editor_path(&db).map_err(|_| VERSION)?
        };
        let os = unity::Os::current();
        unity::validate_manual(exe.to_str().ok_or(VERSION)?, os).map_err(|_| VERSION)?;
        let editors = unity::status(&selected, &unity::Sources::for_current_os(), os);
        if project.version.is_empty()
            || !editors.editors.iter().any(|e| {
                e.version == project.version
                    && pathsafe::same_path(Path::new(&e.path), &exe).unwrap_or(false)
            })
        {
            return Err(VERSION.into());
        }
        let permit = Launch {
            project: target.path.clone(),
            resolved: target.resolved.clone(),
            editor: exe.canonicalize().map_err(|_| VERSION)?,
            version: project.version.clone(),
        };
        if !permit.valid(&exe) {
            return Err(VERSION.into());
        }
        Ok(permit)
    }

    fn launch_checked(&self, target: &Target, permit: Launch) -> Result<Value, String> {
        let exe = permit.editor.clone();
        *self.launch.lock().map_err(|_| FAILED)? = Some(permit.clone());
        let result = self.service.launch_unity(&target.path);
        self.launch.lock().map_err(|_| FAILED)?.take();
        let outcome = result.map_err(
            |_| "同期または Unity の起動に失敗しました。接続と同期状況を確認してください。",
        )?;
        if !outcome.launched {
            return Err(if !permit.valid(&exe) {
                VERSION
            } else if outcome.lock_owner.is_some() || outcome.lock_stale {
                self.locks.blocked(
                    target,
                    outcome.lock_owner,
                    outcome.lock_heartbeat_at,
                    outcome.lock_oid,
                    outcome.lock_stale,
                );
                "別の PC が使用中です。その PC で Unity を閉じて同期の完了を待ってください。"
            } else {
                "同期を完了できないため Unity を開きませんでした。競合やロックを確認してください。"
            }
            .into());
        }
        *self.launched.lock().map_err(|_| FAILED)? = Some(Instant::now());
        self.locks.launched(target);
        Ok(json!({"active": true, "launched": true}))
    }
}

fn restore_block(s: &ProjectStatus) -> &'static str {
    match s.state.as_str() {
        "paused-conflict" => "先に競合を解決してください。",
        "paused-open-unsynced" => "先に同期をやり直すか、今の状態を記録してください。",
        "paused-missing" => "フォルダーが見つかりません。",
        "unity-crash-suspected" => "Unity の終了状態を確認してください。",
        _ if s.repair.as_deref() == Some("names") => "先にファイル名の重複を解消してください。",
        _ if s.unity_running || s.state == "unity-running" || s.waiting_launch => BUSY,
        _ => "",
    }
}

fn display_state(s: &ProjectStatus) -> &'static str {
    if s.phase == "lock-lost" {
        return "編集中にロックが移りました。同期の再開を確認してください";
    }
    if s.repair.as_deref() == Some("names") {
        return "ファイル名が重複しています";
    }
    match s.state.as_str() {
        "idle" if ready(s) => "同期済み",
        "idle" | "waiting" => "同期待ち",
        "starting" => "同期を準備中",
        "unity-running" => "Unity で編集中",
        "paused-conflict" => "競合を解決してください",
        "paused-open-unsynced" => "同期前に Unity が開かれました",
        "paused-missing" => "フォルダーが見つかりません",
        "unity-crash-suspected" => "Unity の終了状態を確認してください",
        "offline" => "サーバーに接続できません",
        "locked" | "waiting-launch" => "別の PC が使用中です",
        _ => "通常版で同期状況を確認してください",
    }
}

fn isolated() -> bool {
    crate::dev_isolated_data_dir().is_some() || std::env::var_os("LIBMANOR_UNO_TEST_NAME").is_some()
}

pub(super) fn can_inspect_intake(row: &ProjectRow) -> bool {
    !isolated() && (preflight::check_row(row) || preflight::retry_row(row))
}

// ALCOM projects appear in the engine's live catalog even without a saved
// registry file. Never expand this to unselected or hidden project paths.
fn registration_status(options: &RegistryOptions, path: &Path) -> Option<Value> {
    let report = vcc_git_sync::registry::list_registry(options).ok()?;
    if !report.config_readable {
        return None;
    }
    let mut selected = None;
    for row in &report.projects {
        if pathsafe::same_path(Path::new(&row.path), path).ok()? && selected.replace(row).is_some()
        {
            return None;
        }
    }
    match selected {
        Some(row) if report.config_writable && switch::operation(row).is_some() => {
            Some(json!({"switch":switch::operation(row),
                "operation":if registration::removable(row){Some("remove")}else{None}}))
        }
        Some(row) if !row.stored && row.source == "alcom" => Some(json!({
            "catalog":true, "canInspectIntake":can_inspect_intake(row)
        })),
        Some(row) if report.config_writable && registration::removable(row) => {
            Some(json!({"operation":"remove"}))
        }
        None if report.config_writable && registration::can_add(options, path) => {
            Some(json!({"operation":"add"}))
        }
        _ => None,
    }
}

impl State {
    fn status(&mut self, app: &AppHandle, id: Option<&str>) -> Result<Value, String> {
        self.review = None;
        let active = self.active.as_ref();
        if id.is_some_and(|id| !crate::unity_projects::valid_project_id(id)) {
            return Err("プロジェクトを確認してください。".into());
        }
        let project = id.and_then(|id| projects::visible_project(app, id).ok());
        let statuses = active
            .map(|r| r.statuses(project.as_ref()))
            .unwrap_or_default();
        let mut result = json!({
            "active":active.is_some(), "readable":false, "canStart":false, "canLaunch":false,
            "changed":false, "revision":"", "targets":[], "statuses":statuses, "isolated":isolated(),
        });
        let Ok(options) = projects::sync_options() else {
            return Ok(result);
        };
        let Ok(plan) = Plan::read(&options) else {
            // Stopping must remain available even if the registry disappears.
            return Ok(result);
        };
        result["readable"] = json!(true);
        result["targets"] = json!(
            plan.targets
                .iter()
                .map(|t| name(&t.path))
                .collect::<Vec<_>>()
        );
        let included = project
            .as_ref()
            .is_some_and(|p| plan.matching(Path::new(&p.path)).ok().flatten().is_some());
        result["included"] = json!(included);
        let mut launch_version = None;
        if let Some(running) = active {
            if running.plan != plan {
                result["changed"] = json!(true);
                return Ok(result);
            }
            // Only a fresh, complete read can bind a click to this targetIndex.
            result["noticeSession"] = json!(running.notices.session);
            if let Some(p) = project.filter(|_| included) {
                if !p.editor_available || p.version.is_empty() {
                    result["launchReason"] = json!(VERSION);
                } else if running.selection(&p).is_ok() {
                    result["canLaunch"] = json!(true);
                    result["version"] = json!(p.version);
                    launch_version = Some(p.version);
                }
            }
        } else {
            result["canStart"] =
                json!(!plan.targets.is_empty() && !isolated() && (id.is_none() || included));
            if !isolated()
                && let Some(project) = project
                && let Some(info) = registration_status(&options, Path::new(&project.path))
            {
                result["registration"] = info;
            }
        }
        let revision = revision()?;
        result["revision"] = json!(revision);
        self.review = Some(Review {
            revision,
            id: id.map(str::to_owned),
            launch_version,
            plan,
            book: review::Book::default(),
        });
        Ok(result)
    }

    fn dispatch(&mut self, app: &AppHandle, req: &Value) -> Result<Value, String> {
        let action = req["action"].as_str().unwrap_or_default();
        if action != "progress" && action != "lockApply" {
            self.lock_review = None;
        }
        if matches!(action, "relocatePlan" | "relocateApply") {
            self.preflight = None;
            self.registration = None;
            self.review = None;
            self.server = None;
            self.receive = None;
            self.switch = None;
            return relocate::dispatch(app, req, self.active.is_some(), &mut self.relocate);
        }
        if action != "progress" {
            self.relocate = None;
        }
        if matches!(action, "switchPlan" | "switchApply") {
            self.preflight = None;
            self.registration = None;
            self.review = None;
            self.server = None;
            self.receive = None;
            return switch::dispatch(app, req, self.active.is_some(), &mut self.switch);
        }
        if action != "progress" {
            self.switch = None;
        }
        if matches!(
            action,
            "receiveCheck" | "receiveList" | "receivePlan" | "receiveApply"
        ) {
            self.preflight = None;
            self.registration = None;
            self.review = None;
            self.server = None;
            return receive::dispatch(app, req, self.active.is_some(), &mut self.receive);
        }
        if action != "progress" {
            self.receive = None;
        }
        if matches!(
            action,
            "serverState"
                | "serverPreview"
                | "serverPair"
                | "serverConnect"
                | "serverSave"
                | "serverForget"
        ) {
            self.preflight = None;
            self.registration = None;
            self.review = None;
            return server::dispatch(app, req, self.active.is_some(), &mut self.server);
        }
        if action != "progress" {
            self.server = None;
        }
        if matches!(action, "registrationPlan" | "registrationApply") {
            self.preflight = None;
            self.review = None;
            return registration::dispatch(app, req, self.active.is_some(), &mut self.registration);
        }
        if action != "progress" {
            self.registration = None;
        }
        if matches!(
            action,
            "onboardCheck"
                | "onboardPlan"
                | "onboardRecheck"
                | "onboardPrepare"
                | "onboardApply"
                | "onboardAbandon"
        ) {
            self.review = None;
            return preflight::dispatch(app, req, self.active.is_some(), &mut self.preflight);
        }
        if action != "progress" {
            self.preflight = None;
        }
        let id = req["id"].as_str();
        if action == "status" {
            return self.status(app, id);
        }
        if action == "progress" {
            // Never replace or consume a dialog's review during polling.
            let running = self.active.as_ref().ok_or(CHANGED)?;
            progress::check_review(self.review.as_ref(), &running.plan, req)?;
            return Ok(json!({"statuses": running.statuses(None)}));
        }
        if matches!(action, "lockPlan" | "lockApply") {
            return locks::dispatch(
                app,
                req,
                self.active.as_ref(),
                self.review.as_ref(),
                &mut self.lock_review,
            );
        }
        if matches!(
            action,
            "history"
                | "restoreView"
                | "restoreApply"
                | "conflictView"
                | "conflictApply"
                | "recoverView"
                | "recoverOpen"
                | "nameRepairView"
                | "nameRepairApply"
        ) {
            return self.review_work(app, req, action, id);
        }
        if req["confirmed"] != true {
            return Err("同期の操作内容を確認してください。".into());
        }
        if action == "stop" {
            self.check_stop()?;
            self.review = None;
            self.active.take();
            return Ok(json!({"active":false}));
        }
        if isolated() {
            return Err("分離した確認用の環境では同期を開始できません。".into());
        }
        let review = self
            .review
            .take()
            .filter(|r| req["revision"] == r.revision && r.id.as_deref() == id)
            .ok_or(CHANGED)?;
        match action {
            "start" => {
                if self.active.is_some() || review.plan.targets.is_empty() {
                    return Err("同期を開始できる登録を確認してください。".into());
                }
                if let Some(id) = id {
                    let project = projects::visible_project(app, id)?;
                    review
                        .plan
                        .matching(Path::new(&project.path))?
                        .ok_or(CHANGED)?;
                }
                let source = app.try_state::<Source>().ok_or(FAILED)?;
                let lease = library_migration::sync_lease(source.0.parent().ok_or(FAILED)?)
                    .map_err(
                        |_| "通常版、Preview、旧版をトレイからも終了して、もう一度お試しください。",
                    )?;
                self.active = Some(Running::start(
                    projects::sync_options()?,
                    review.plan,
                    lease,
                )?);
                Ok(json!({"active":true}))
            }
            "launch" => {
                let running = self.active.as_ref().ok_or("先に同期を開始してください。")?;
                if running.plan != review.plan {
                    return Err(CHANGED.into());
                }
                let project = projects::visible_project(app, id.ok_or(CHANGED)?)?;
                if review.launch_version.as_deref() != Some(project.version.as_str()) {
                    return Err(CHANGED.into());
                }
                running.open(app, &project)
            }
            _ => Err("同期の操作を選んでください。".into()),
        }
    }

    fn review_work(
        &mut self,
        app: &AppHandle,
        req: &Value,
        action: &str,
        id: Option<&str>,
    ) -> Result<Value, String> {
        let running = self.active.as_ref().ok_or("先に同期を開始してください。")?;
        let mut review = self
            .review
            .take()
            .filter(|r| {
                req["revision"] == r.revision && r.id.as_deref() == id && running.plan == r.plan
            })
            .ok_or(CHANGED)?;
        let index = req["targetIndex"]
            .as_u64()
            .and_then(|i| usize::try_from(i).ok())
            .ok_or(CHANGED)?;
        let target = running.plan.targets.get(index).ok_or(CHANGED)?;
        running.plan.verify(running.service.registry_options())?;
        if let Some(id) = id {
            let project = projects::visible_project(app, id)?;
            if running.plan.matching(Path::new(&project.path))? != Some(target) {
                return Err(CHANGED.into());
            }
        }
        let status = running
            .service
            .statuses()
            .into_iter()
            .find(|s| Path::new(&s.path) == target.path)
            .ok_or(CHANGED)?;
        let allowed = match action {
            "history" | "restoreView" => true,
            "restoreApply" => restore_block(&status).is_empty(),
            "conflictView" | "conflictApply" => status.state == "paused-conflict",
            "recoverView" | "recoverOpen" => status.state == "paused-open-unsynced",
            "nameRepairView" | "nameRepairApply" => status.repair.as_deref() == Some("names"),
            _ => false,
        };
        if !allowed {
            return Err(CHANGED.into());
        }
        if matches!(
            action,
            "conflictApply" | "recoverOpen" | "nameRepairApply" | "restoreApply"
        ) && (running.launching()
            || running.locks.waiting(target)
            || status.unity_running
            || status.waiting_launch
            || status.unity_process_check == "unavailable"
            || running
                .syncing
                .lock()
                .map_err(|_| FAILED)?
                .background_for(target))
        {
            return Err(BUSY.into());
        }
        let result = review.book.execute(&running.service, &target.path, req);
        self.review = Some(review);
        result
    }

    fn check_stop(&self) -> Result<(), String> {
        self.active.as_ref().map_or(Ok(()), Running::check_stop)
    }
}

pub(super) fn can_shutdown(app: &AppHandle) -> Result<(), String> {
    let Some(session) = app.try_state::<Session>() else {
        return Ok(());
    };
    session.0.lock().map_err(|_| FAILED)?.check_stop()
}

pub(super) fn check_unmanaged(app: &AppHandle, project: &Path) -> Result<(), String> {
    let session = app.try_state::<Session>().ok_or(FAILED)?;
    let state = session.0.lock().map_err(|_| FAILED)?;
    if let Some(running) = &state.active
        && running.plan.matching(project)?.is_some()
    {
        return Err("プロジェクト同期で管理中です。「同期を確認」から開いてください。".into());
    }
    Ok(())
}

// Keep list badges in sync with the launch guard even if someone edits or
// removes config.toml while the original targets are still running.
pub(super) fn active_keys(app: &AppHandle) -> Result<Vec<pathsafe::PathKeys>, String> {
    let session = app.try_state::<Session>().ok_or(FAILED)?;
    let state = session.0.lock().map_err(|_| FAILED)?;
    let Some(running) = &state.active else {
        return Ok(Vec::new());
    };
    running
        .plan
        .targets
        .iter()
        .flat_map(|t| [&t.path, &t.resolved])
        .map(|path| pathsafe::PathKeys::new(path, cfg!(windows)).map_err(|_| FAILED.to_owned()))
        .collect()
}

pub(super) fn shutdown(app: &AppHandle) {
    if let Some(session) = app.try_state::<Session>() {
        let mut state = session.0.lock().unwrap_or_else(|p| p.into_inner());
        state.review = None;
        state.active.take();
    }
}

pub(super) async fn execute(app: &AppHandle, req: &Value) -> Result<Value, String> {
    if app.try_state::<Trial>().is_none() {
        return Err("Windows 試用版で利用できます。".into());
    }
    let app = app.clone();
    let req = req.clone();
    tokio::task::spawn_blocking(move || {
        if req["action"] == "environment" {
            return environment::check();
        }
        app.state::<Session>()
            .0
            .lock()
            .map_err(|_| FAILED)?
            .dispatch(&app, &req)
    })
    .await
    .map_err(|_| FAILED)?
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) fn idle() -> ProjectStatus {
        ProjectStatus {
            path: String::new(),
            name: String::new(),
            state: "idle".into(),
            phase: "synced".into(),
            message: String::new(),
            dirty: false,
            unity_running: false,
            unity_source: String::new(),
            unity_process_check: "ok".into(),
            last_run: None,
            last_ok: None,
            lock_owner: None,
            lock_heartbeat_at: None,
            lock_stale: false,
            lock_oid: None,
            waiting_launch: false,
            repair: None,
        }
    }

    #[test]
    fn no_launch_while_starting_conflicted_dirty_open_or_locked() {
        assert!(ready(&idle()) && may_stop(&idle()));
        for state in ["starting", "waiting", "unity-running", "waiting-launch"] {
            let status = ProjectStatus {
                state: state.into(),
                ..idle()
            };
            assert!(!ready(&status) && !may_stop(&status));
        }
        for state in [
            "paused-conflict",
            "paused-open-unsynced",
            "offline",
            "locked",
            "error",
        ] {
            let mut status = ProjectStatus {
                state: state.into(),
                ..idle()
            };
            assert!(!ready(&status));
            assert!(
                may_stop(&status),
                "must be able to switch to 2.x for recovery"
            );
            status.unity_running = true;
            assert!(!may_stop(&status));
        }
        for status in [
            ProjectStatus {
                lock_stale: true,
                ..idle()
            },
            ProjectStatus {
                phase: "lock-lost".into(),
                ..idle()
            },
            ProjectStatus {
                lock_owner: Some("other".into()),
                ..idle()
            },
            ProjectStatus {
                lock_oid: Some("held".into()),
                ..idle()
            },
            ProjectStatus {
                waiting_launch: true,
                ..idle()
            },
            ProjectStatus {
                unity_process_check: "unavailable".into(),
                ..idle()
            },
            ProjectStatus {
                unity_running: true,
                ..idle()
            },
            ProjectStatus {
                dirty: true,
                ..idle()
            },
        ] {
            assert!(!ready(&status));
        }
        assert!(!may_stop(&ProjectStatus {
            dirty: true,
            ..idle()
        }));
    }

    #[test]
    fn registry_change_invalidates_review_even_for_a_missing_target() {
        let dir = tempfile::tempdir().unwrap();
        let options = RegistryOptions {
            config_path: dir.path().join("config.toml"),
            vcc_root: dir.path().join("vcc"),
        };
        let before = Plan::read(&options).unwrap();
        assert!(before.targets.is_empty());
        assert!(!options.config_path.exists());
        let path = serde_json::to_string(&dir.path().join("gone")).unwrap();
        let config = format!("[[project]]\npath = {path}\nenabled = true\n");
        fs::write(&options.config_path, &config).unwrap();
        assert_eq!(before.verify(&options).unwrap_err(), CHANGED);
        let approved = Plan::read(&options).unwrap();
        assert!(approved.targets.is_empty());
        assert!(approved.verify(&options).is_ok());
        fs::write(&options.config_path, config.replace("true", "false")).unwrap();
        assert_eq!(approved.verify(&options).unwrap_err(), CHANGED);
        fs::write(&options.config_path, "[[project]]\n").unwrap();
        assert!(Plan::read(&options).is_err());
    }

    #[test]
    fn launch_probe_preserves_process_checks_and_refuses_a_version_changed_by_pull() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path();
        let settings = project.join("ProjectSettings");
        fs::create_dir(&settings).unwrap();
        let version = settings.join("ProjectVersion.txt");
        fs::write(&version, "m_EditorVersion: 2022.3.22f1\n").unwrap();
        let exe = project.join("Unity.exe");
        fs::write(&exe, []).unwrap();
        let launch = Mutex::new(Some(Launch {
            project: project.to_path_buf(),
            resolved: project.canonicalize().unwrap(),
            editor: exe.canonicalize().unwrap(),
            version: "2022.3.22f1".into(),
        }));
        let options = EngineOptions::new("", "", "")
            .unity_exe(&exe)
            .unity_probe(Arc::new(|step| step == "open"));
        let probe = gate(options.clone(), &launch).unity_probe.unwrap();
        assert!(probe("open"));
        assert!(!probe("start"));
        fs::write(&version, "m_EditorVersion: 6000.0.23f1\n").unwrap();
        assert!(probe("start"));
        fs::write(&version, "m_EditorVersion: 2022.3.22f1\n").unwrap();
        assert!(probe("start"), "an aborted launch cannot regain permission");
        let different = project.join("Other.exe");
        fs::write(&different, []).unwrap();
        assert!(gate(options.clone().unity_exe(different), &launch)
            .unity_probe
            .unwrap()("start"));
        assert!(gate(options, &Mutex::new(None)).unity_probe.unwrap()(
            "start"
        ));
    }

    #[test]
    fn shared_lease_lasts_until_shutdown_and_survives_rejected_second_open() {
        let dir = tempfile::tempdir().unwrap();
        let parent = dir.path();
        let lease = library_migration::sync_lease(parent).unwrap();
        assert!(library_migration::sync_lease(parent).is_err());
        assert!(library_migration::sync_lease(parent).is_err());
        drop(lease);
        let normal = library_migration::sync_lease(parent).unwrap();
        assert!(library_migration::sync_lease(parent).is_err());
        drop(normal);
        assert!(library_migration::sync_lease(parent).is_ok());
    }
}
