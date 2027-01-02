//! The normal app is deliberately not initialized while the user decides about a copy.
//! In particular no empty library, HTTP listener, sync service or image pruner may run.
mod storage;
pub(crate) fn plain_directory(dir: &std::path::Path) -> Result<bool> {
    storage::exists(dir, true)
}
pub(crate) use storage::library_transfer;

pub(crate) fn check_store_files(dir: &Path) -> Result<()> {
    for name in [
        DB,
        "library.sqlite-wal",
        "library.sqlite-shm",
        "library.sqlite-journal",
        "unity-token",
        "mcp-token",
    ] {
        if exists(&dir.join(name), false)? {
            storage::source_file(&dir.join(name))?;
        }
    }
    Ok(())
}
#[cfg(feature = "uno-host")]
pub(crate) use storage::trial;
#[cfg(test)]
mod tests;

use serde::Serialize;
use std::{
    fs::{self, File},
    path::{Path, PathBuf},
    sync::Mutex,
};
use storage::{DB, Inventory, MARKER, exists};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};

type Problem = &'static str;
type Result<T> = std::result::Result<T, Problem>;
pub(crate) use libmanor_domain::unity_projects::bridge_paths::{NEW_ID, OLD_ID};
pub(crate) const PREVIEW_ID: &str = "app.libmanor.preview";
const CONFLICT: Problem = "既存の LibManor の保存先が見つかりました。上書きせず停止しました。両方のデータを保全してから保存先を確認してください。";
const BUSY: Problem =
    "VRCLibMan、LibManor Preview、LibManor をトレイからも終了して、もう一度起動してください。";
const FAILED: Problem = "ライブラリの保存先を確認できませんでした。アクセス権を確認してください。";
const MOVED: Problem =
    "このライブラリは LibManor に引き継ぎ済みです。続きは LibManor で開いてください。";
const RUNNING: Problem = "引き継ぎ処理が進行中です。完了までお待ちください。";

#[derive(Debug)]
struct Paths {
    old: PathBuf,
    new: PathBuf,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Source {
    Legacy,
    Preview,
}

fn has_library(dir: &Path) -> Result<bool> {
    if !exists(dir, true)? {
        return Ok(false);
    }
    if exists(&dir.join(DB), false)? {
        return Ok(true);
    }
    for name in [
        "library.sqlite-wal",
        "library.sqlite-journal",
        "library.sqlite-shm",
        MARKER,
    ] {
        if exists(&dir.join(name), false)? {
            return Err(CONFLICT);
        }
    }
    Ok(false)
}

#[derive(Debug, PartialEq)]
enum Decision {
    Start,
    Offer,
    Review(storage::Review),
}

impl Paths {
    fn at(parent: &Path) -> Self {
        Self {
            old: parent.join(OLD_ID),
            new: parent.join(NEW_ID),
        }
    }

    fn preview(&self) -> bool {
        self.new.file_name().is_some_and(|id| id == PREVIEW_ID)
    }

    fn source(&self) -> Source {
        if self.old.file_name().is_some_and(|id| id == PREVIEW_ID) {
            Source::Preview
        } else {
            Source::Legacy
        }
    }

    // Resolve the source before taking the reader lock. A finished import must
    // never switch to a different library when its original source disappears.
    fn resolve(&mut self, bridge: bool) -> Result<Option<Paths>> {
        if bridge || self.preview() {
            return Ok(None);
        }
        let preview = self.new.with_file_name(PREVIEW_ID);
        if has_library(&self.new)? {
            if exists(&self.new.join(MARKER), false)?
                && storage::import_origin(&self.new)? == Source::Preview
            {
                self.old = preview;
            }
        } else if has_library(&preview)? {
            if has_library(&self.old)? {
                return Ok(Some(Paths {
                    old: preview,
                    new: self.new.clone(),
                }));
            }
            self.old = preview;
        }
        Ok(None)
    }

    fn decision(&self, bridge: bool) -> Result<Decision> {
        let old = has_library(&self.old)?;
        let new = exists(&self.new, true)?;
        let target = has_library(&self.new)?;
        if new && exists(&self.new.join(MARKER), false)? {
            let review = storage::check_import(self, old && !bridge)?;
            return if bridge {
                Err(MOVED)
            } else {
                Ok(review.map_or(Decision::Start, Decision::Review))
            };
        }
        if target && (old || bridge) {
            return Err(CONFLICT);
        }
        if !old || bridge {
            return Ok(Decision::Start);
        }
        if new
            && fs::read_dir(&self.new)
                .map_err(|_| FAILED)?
                .next()
                .is_some()
        {
            return Err(CONFLICT);
        }
        Ok(Decision::Offer)
    }
}

// The OS releases the lock on exit or crash. The marker file itself is reusable.
pub(crate) fn release_for_restart(app: &AppHandle) -> Result<()> {
    if let Some(lease) = app.try_state::<Lease>() {
        lease.file.unlock().map_err(|_| FAILED)?;
    }
    Ok(())
}

struct Lease {
    file: File,
}
fn lock(parent: &Path) -> Result<Lease> {
    fs::create_dir_all(parent).map_err(|_| FAILED)?;
    let path = parent.join(".libmanor-migration.lock");
    exists(&path, false)?;
    let file = File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path)
        .map_err(|_| FAILED)?;
    file.try_lock().map_err(|_| BUSY)?;
    Ok(Lease { file })
}

// Trial sync uses the same OS lock (and the same parent) as prepare(). No
// migration, database or persistent setting is involved in this lease.
#[cfg(feature = "uno-host")]
pub(crate) fn sync_lease(parent: &Path) -> Result<File> {
    lock(parent).map(|lease| lease.file)
}

// Pre-bridge builds don't know the shared lock. Match the platform singleton used
// by tauri-plugin-single-instance 2.5.4, and reserve the receiver during the copy.
#[cfg(windows)]
fn legacy_instance_guard() -> Result<std::os::windows::io::OwnedHandle> {
    use std::os::windows::io::{FromRawHandle, OwnedHandle};
    use windows_sys::Win32::{
        Foundation::{ERROR_ALREADY_EXISTS, GetLastError},
        System::Threading::CreateMutexW,
    };
    let name: Vec<_> = format!("{OLD_ID}-sim\0").encode_utf16().collect();
    // SAFETY: name is NUL terminated; each non-null handle is closed exactly once.
    let (handle, error) = unsafe {
        let h = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
        (h, GetLastError())
    };
    if handle.is_null() {
        return Err(BUSY);
    }
    let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
    if error == ERROR_ALREADY_EXISTS {
        return Err(BUSY);
    }
    Ok(handle)
}

#[cfg(not(windows))]
fn legacy_instance_guard() -> Result<()> {
    #[cfg(target_os = "macos")]
    match std::os::unix::net::UnixStream::connect("/tmp/app_vrclibman_desktop_si.sock") {
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
            ) =>
        {
            ()
        }
        _ => return Err(BUSY),
    }
    Ok(())
}

pub(crate) fn bridge(app: &AppHandle) -> bool {
    app.config().identifier == OLD_ID
        && app
            .config()
            .plugins
            .0
            .get("libmanor-bridge")
            .and_then(|b| b.as_bool())
            == Some(true)
}

enum Pending {
    Offer(Vec<Paths>),
    Review(Paths, storage::Review),
}

impl Pending {
    fn selected(&self, source: Source) -> Result<&Paths> {
        let Self::Offer(choices) = self else {
            return Err(CONFLICT);
        };
        choices
            .iter()
            .find(|paths| paths.source() == source)
            .ok_or(CONFLICT)
    }
}

fn prepare(app: &AppHandle) -> Result<Option<Pending>> {
    let is_bridge = bridge(app);
    let preview = app.config().identifier == PREVIEW_ID;
    if !is_bridge && !preview && app.config().identifier != NEW_ID {
        return Ok(None);
    }
    let dir = app.path().app_data_dir().map_err(|_| FAILED)?;
    let parent = dir.parent().ok_or(FAILED)?;
    let mut paths = Paths::at(parent);
    if preview {
        paths.new = parent.join(PREVIEW_ID);
    }
    if &dir != if is_bridge { &paths.old } else { &paths.new } {
        return Err(FAILED);
    }
    app.manage(lock(parent)?);
    let alternate = paths.resolve(is_bridge)?;
    let reader = if !is_bridge
        && exists(&paths.new, true)?
        && exists(&paths.new.join(MARKER), false)?
        && exists(&paths.old, true)?
        && exists(&paths.old.join(DB), false)?
    {
        let _instance = legacy_instance_guard()?;
        Some(storage::protect_old(&paths.old)?)
    } else {
        None
    };
    match paths.decision(is_bridge)? {
        Decision::Start => {
            if is_bridge {
                storage::protect_before_upgrade(&paths.old)?
            }
            if let Some(reader) = reader {
                app.manage(reader);
            }
            Ok(None)
        }
        Decision::Offer => Ok(Some(Pending::Offer(
            alternate.into_iter().chain([paths]).collect(),
        ))),
        Decision::Review(review) => Ok(Some(Pending::Review(paths, review))),
    }
}

pub(crate) struct Startup {
    pending: Result<Pending>,
    phase: Mutex<Phase>,
}
#[derive(PartialEq, Copy, Clone)]
enum Phase {
    Waiting,
    Copying,
    Complete,
}

pub(crate) fn intercept(app: &tauri::App) -> tauri::Result<bool> {
    let pending = match prepare(app.handle()) {
        Ok(None) => return Ok(false),
        Ok(Some(pending)) => Ok(pending),
        Err(message) => Err(message),
    };
    app.manage(Startup {
        pending,
        phase: Mutex::new(Phase::Waiting),
    });
    let mut config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .expect("main window")
        .clone();
    config.title = if app.config().identifier == PREVIEW_ID {
        "LibManor Preview へのコピー"
    } else {
        "LibManor への引き継ぎ"
    }
    .into();
    config.url = WebviewUrl::App("index.html?libraryMigration=1".into());
    WebviewWindowBuilder::from_config(app, &config)?.build()?;
    Ok(true)
}

#[derive(Serialize)]
pub(crate) struct Status {
    kind: &'static str,
    message: &'static str,
    choices: Vec<Choice>,
}

#[derive(Serialize)]
struct Choice {
    source: Source,
    files: u32,
    bytes: u64,
    error: Option<Problem>,
}

impl Choice {
    fn inspect(paths: &Paths) -> Self {
        let source = paths.source();
        match Inventory::scan(&paths.old) {
            Ok(data) => Self {
                source,
                files: data.files,
                bytes: data.bytes,
                error: None,
            },
            Err(error) => Self {
                source,
                files: 0,
                bytes: 0,
                error: Some(error),
            },
        }
    }
}

#[tauri::command(async)]
pub(crate) fn library_migration_status(state: State<'_, Startup>) -> Status {
    let status = |kind, message| Status {
        kind,
        message,
        choices: vec![],
    };
    match state.phase.lock().map(|p| *p) {
        Ok(Phase::Complete) => {
            return status("complete", "再起動すると LibManor のライブラリが開きます。");
        }
        Err(_) => return status("blocked", FAILED),
        _ => (),
    }
    let pending = match &state.pending {
        Err(message) => return status("blocked", message),
        Ok(pending) => pending,
    };
    match pending {
        Pending::Review(paths, review) => status(
            "diverged",
            match (paths.source(), review.previous.is_some()) {
                (Source::Preview, true) => {
                    "前回の引き継ぎまたは確認の後に、LibManor Preview のデータが変更されました。"
                }
                (Source::Preview, false) => {
                    "比較記録がないため、LibManor Preview での変更の有無を確認できません。"
                }
                (Source::Legacy, true) => {
                    "前回の引き継ぎまたは確認の後に、VRCLibMan のデータが変更されました。"
                }
                (Source::Legacy, false) => {
                    "以前の引き継ぎ時の比較記録がないため、VRCLibMan での変更の有無を確認できません。"
                }
            },
        ),
        Pending::Offer(paths) => {
            let choices: Vec<_> = paths.iter().map(Choice::inspect).collect();
            if choices.iter().all(|choice| choice.error.is_some()) {
                return status("blocked", choices[0].error.unwrap_or(FAILED));
            }
            Status {
                kind: "ready",
                message: if paths[0].preview() {
                    "LibManor Preview にコピーします。同期・常駐・外部連携はオフで始まります。正式版の初回起動時に Preview から引き継げます。"
                } else if paths.len() > 1 {
                    "正式版で使うライブラリをひとつ選んでください。選ばなかった側の編集内容や設定は取り込まれません。"
                } else {
                    "ライブラリと設定を LibManor にコピーします。"
                },
                choices,
            }
        }
    }
}

fn run_once(state: &Startup, action: impl FnOnce() -> Result<()>) -> Result<()> {
    {
        let mut phase = state.phase.lock().map_err(|_| FAILED)?;
        if *phase != Phase::Waiting {
            return Err(RUNNING);
        }
        *phase = Phase::Copying;
    }
    let result = action();
    *state.phase.lock().map_err(|_| FAILED)? = if result.is_ok() {
        Phase::Complete
    } else {
        Phase::Waiting
    };
    result
}

#[tauri::command(async)]
pub(crate) fn acknowledge_legacy_changes(
    view: tauri::Webview,
    state: State<'_, Startup>,
) -> Result<()> {
    if view.label() != "main" {
        return Err(FAILED);
    }
    let pending = state.pending.as_ref().map_err(|s| *s)?;
    let Pending::Review(paths, shown) = pending else {
        return Err(CONFLICT);
    };
    run_once(&state, || {
        let _instance = legacy_instance_guard()?;
        let _reader = storage::protect_old(&paths.old)?;
        storage::acknowledge(paths, shown)
    })
}

#[tauri::command(async)]
pub(crate) fn migrate_library(
    app: AppHandle,
    view: tauri::Webview,
    state: State<'_, Startup>,
    source: Source,
) -> Result<()> {
    if view.label() != "main" {
        return Err(FAILED);
    }
    let pending = state.pending.as_ref().map_err(|s| *s)?;
    let paths = pending.selected(source)?;
    let job = crate::progress::ProgressGuard::new(app, "library-migration");
    job.update(0, 0, "ライブラリを確認しています");
    let result = run_once(&state, || {
        if paths.decision(false)? != Decision::Offer {
            return Err(CONFLICT);
        }
        let _old = legacy_instance_guard()?;
        let _reader = storage::protect_old(&paths.old)?;
        let _listener =
            std::net::TcpListener::bind(crate::local_import::bind_addr()).map_err(|_| BUSY)?;
        storage::transfer(paths, |i, n| {
            job.update(i, n, format!("引き継ぎ中 {i} / {n}"))
        })
    });
    match result {
        Ok(()) => job.done("引き継ぎが完了しました"),
        Err(e) => job.fail(e),
    }
    result
}

#[tauri::command]
pub(crate) fn restart_after_migration(app: AppHandle, state: State<'_, Startup>) -> Result<()> {
    if *state.phase.lock().map_err(|_| FAILED)? != Phase::Complete {
        return Err(FAILED);
    }
    // Tauri starts the replacement before this process exits. The commit has
    // completed, and neither the old DB nor the receiver is open at this point.
    app.state::<Lease>().file.unlock().map_err(|_| FAILED)?;
    app.request_restart();
    Ok(())
}

#[tauri::command]
pub(crate) fn close_migration_window(app: AppHandle, state: State<'_, Startup>) -> Result<()> {
    if *state.phase.lock().map_err(|_| FAILED)? == Phase::Copying {
        return Err(RUNNING);
    }
    app.exit(0);
    Ok(())
}

pub(crate) fn copying<R: tauri::Runtime>(app: &AppHandle<R>) -> bool {
    app.try_state::<Startup>()
        .is_some_and(|s| s.phase.lock().is_ok_and(|p| *p == Phase::Copying))
}

#[tauri::command]
pub(crate) fn libmanor_bridge_platform(app: AppHandle) -> Option<&'static str> {
    if !bridge(&app) {
        return None;
    }
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => Some("windows"),
        ("macos", "aarch64") => Some("macos"),
        _ => None,
    }
}
