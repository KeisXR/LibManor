//! ローカル履歴（Windows 向け・既定オフの試験統合 + DB 破損時の独立復旧経路）。
//!
//! 独立 crate `libmanor-history`（方式 B+ FastCDC+適応 LZ4 暫定採用）を
//! Cargo フィーチャー `experimental-local-history`（既定オフ、Windows 限定）配下で接続する。
//!
//! - 既定ビルド（`default = []`）および macOS / Linux / CI では `libmanor-history` を一切リンクしない。
//! - 有効ビルドでも実行時設定 `local_history_enabled` の既定はオフ（`library.sqlite` の既存
//!   `settings` 行、スキーマ変更なし）。オフの間は起動時 I/O・スレッド・Git 起動ゼロ。
//! - 対象は Unity プロジェクトの `Assets` / `Packages` / `ProjectSettings` の 3 フォルダに固定し、
//!   誤選択・不完全フォルダ・稼働中 Unity（`Temp/UnityLockfile`）・未展開 Git LFS ポインター・
//!   `project_sync` 競合・保存先重複を最初の書込前に拒否する。
//! - Git 解決は同梱リソースまたは開発/試験時の明示指定のみに限定し、`PATH` へ暗黙フォールバックしない。
//! - `library.sqlite` が開けない場合でも本体 DB を初期化・削除せず、独立復旧画面
//!   （`?localHistoryRecovery=1`）またはオフ後の明示救出経路から健全時点を別フォルダへ復元できる。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
#[cfg(all(windows, feature = "experimental-local-history"))]
use std::sync::Condvar;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
#[cfg(all(windows, feature = "experimental-local-history"))]
use std::time::{Duration, Instant};

use rusqlite::Connection;
#[cfg(all(windows, feature = "experimental-local-history"))]
use serde::Deserialize;
use serde::Serialize;
use serde_json::{Value, json};
#[cfg(all(windows, feature = "experimental-local-history"))]
use tauri::Emitter;
use tauri::{AppHandle, Manager, State};

use crate::AppState;
use crate::db;
#[cfg(all(windows, feature = "experimental-local-history"))]
use crate::local_history_registry::{
    ImportLedger, ProjectRegistry, ProjectTrackingState, StoreBinding, compute_fingerprint,
    disk_free_bytes, estimate_unity_scope, generate_hex_id, inspect_dependency_notes,
    path_norm_key, read_dir_file_id, requires_repair, utc_now_iso,
};
use crate::local_history_registry::{ImportLedgerEntry, TrackedProjectRecord};

/// `library.sqlite` の設定行。端末ごとの設定で、既定はオフ（プレビュー・移行コピー時は除外）。
pub(crate) const ENABLED_KEY: &str = "local_history_enabled";

const HISTORY_SUBDIR: &str = "local-history";
const RECOVERY_WINDOW_LABEL: &str = "local-history-recovery";
const MAIN_WINDOW_LABEL: &str = "main";

const DISABLED_MSG: &str =
    "ローカル履歴はオフです。設定の「Unity」→「ローカル履歴（試験的）」をオンにしてください";
const UNSUPPORTED_MSG: &str =
    "ローカル履歴（試験的）はこのビルドでは有効化されていません（Windows 試験ビルド専用）";
const NOT_MAIN_MSG: &str = "この画面からは操作できません";

#[cfg(all(windows, feature = "experimental-local-history"))]
const ROOTS_HINT_FILE: &str = "history_roots.json";
#[cfg(all(
    windows,
    feature = "experimental-local-history",
    any(debug_assertions, test)
))]
const ROOT_OVERRIDE_ENV: &str = "VRCLIBMAN_LOCAL_HISTORY_ROOT";
#[cfg(all(
    windows,
    feature = "experimental-local-history",
    any(debug_assertions, test)
))]
const GIT_OVERRIDE_ENV: &str = "VRCLIBMAN_LOCAL_HISTORY_GIT";

#[cfg(all(windows, feature = "experimental-local-history"))]
#[derive(Debug, Clone)]
struct ConfirmedExportPlan {
    export_id: String,
    store_path: PathBuf,
    point_id: String,
    destination: PathBuf,
    required_bytes: u64,
    missing_count: usize,
    plan: libmanor_history::ExportPlan,
}

#[cfg(all(windows, feature = "experimental-local-history"))]
const UNITY_COORD_TIMEOUT: Duration = Duration::from_secs(30);
#[cfg(all(windows, feature = "experimental-local-history"))]
const UNITY_SESSION_TTL: Duration = Duration::from_secs(120);

#[cfg(all(windows, feature = "experimental-local-history"))]
#[derive(Debug, Clone)]
enum CoordStage {
    Scanning,
    AwaitingEnd,
    Done(LocalHistoryCaptureResult),
    Error(String),
}

#[cfg(all(windows, feature = "experimental-local-history"))]
struct CoordSession {
    start_generation: u64,
    stage: CoordStage,
    end_reply: Option<(u64, bool, Option<String>)>,
    updated_at: Instant,
}

#[cfg(all(windows, feature = "experimental-local-history"))]
struct CoordHandle {
    tracking_id: String,
    cancelled: Arc<AtomicBool>,
    inner: Mutex<CoordSession>,
    cv: Condvar,
}

/// 状態遷移の直列化・ストア排他・進行中ジョブ取消・確認済み復元計画・DB 独立復旧・Unity 協調保存を保持する。
/// 起動時の `setup()` はメモリ登録のみでディスク・Git・DB へ一切触れない。
pub struct LocalHistoryState {
    app_data_dir: Mutex<Option<PathBuf>>,
    db_failure_error: Mutex<Option<String>>,
    standalone_recovery: AtomicBool,
    toggle_lock: Mutex<()>,
    registry_lock: Mutex<()>,
    #[cfg(all(windows, feature = "experimental-local-history"))]
    rescue_roots: Mutex<Vec<PathBuf>>,
    watcher_running: AtomicBool,
    epoch: AtomicU64,
    #[cfg(all(windows, feature = "experimental-local-history"))]
    project_epochs: Mutex<HashMap<String, u64>>,
    #[cfg(all(windows, feature = "experimental-local-history"))]
    store_locks: Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>,
    active_jobs: Mutex<HashMap<String, Arc<AtomicBool>>>,
    #[cfg(all(windows, feature = "experimental-local-history"))]
    confirmed_plans: Mutex<HashMap<String, ConfirmedExportPlan>>,
    #[cfg(all(windows, feature = "experimental-local-history"))]
    unity_sessions: Mutex<HashMap<String, Arc<CoordHandle>>>,
}

impl Default for LocalHistoryState {
    fn default() -> Self {
        Self {
            app_data_dir: Mutex::new(None),
            db_failure_error: Mutex::new(None),
            standalone_recovery: AtomicBool::new(false),
            toggle_lock: Mutex::new(()),
            registry_lock: Mutex::new(()),
            #[cfg(all(windows, feature = "experimental-local-history"))]
            rescue_roots: Mutex::new(Vec::new()),
            watcher_running: AtomicBool::new(false),
            epoch: AtomicU64::new(1),
            #[cfg(all(windows, feature = "experimental-local-history"))]
            project_epochs: Mutex::new(HashMap::new()),
            #[cfg(all(windows, feature = "experimental-local-history"))]
            store_locks: Mutex::new(HashMap::new()),
            active_jobs: Mutex::new(HashMap::new()),
            #[cfg(all(windows, feature = "experimental-local-history"))]
            confirmed_plans: Mutex::new(HashMap::new()),
            #[cfg(all(windows, feature = "experimental-local-history"))]
            unity_sessions: Mutex::new(HashMap::new()),
        }
    }
}

fn unpoisoned<T>(lock: &Mutex<T>) -> MutexGuard<'_, T> {
    lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl LocalHistoryState {
    fn current_epoch(&self) -> u64 {
        self.epoch.load(Ordering::SeqCst)
    }

    #[cfg(all(windows, feature = "experimental-local-history"))]
    fn lock_for(&self, store_path: &Path) -> Arc<Mutex<()>> {
        let mut guard = unpoisoned(&self.store_locks);
        // Drop only idle locks when map grows large; NEVER drop locks currently held by running jobs.
        if guard.len() > 64 {
            guard.retain(|_, v| Arc::strong_count(v) > 1);
        }
        guard
            .entry(store_path.to_path_buf())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    #[cfg(all(windows, feature = "experimental-local-history"))]
    fn register_job(&self, key: String) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        unpoisoned(&self.active_jobs).insert(key, flag.clone());
        flag
    }

    #[cfg(all(windows, feature = "experimental-local-history"))]
    fn finish_job(&self, key: &str) {
        unpoisoned(&self.active_jobs).remove(key);
    }

    fn cancel_job(&self, key: &str) -> bool {
        if let Some(flag) = unpoisoned(&self.active_jobs).get(key) {
            flag.store(true, Ordering::SeqCst);
            true
        } else {
            false
        }
    }

    #[cfg(all(windows, feature = "experimental-local-history"))]
    fn project_epoch(&self, id: &str) -> u64 {
        unpoisoned(&self.project_epochs)
            .get(id)
            .copied()
            .unwrap_or_default()
    }

    #[cfg(all(windows, feature = "experimental-local-history"))]
    fn cancel_project_jobs(&self, tracking_id: &str) {
        *unpoisoned(&self.project_epochs)
            .entry(tracking_id.into())
            .or_default() += 1;
        self.cancel_job(&format!("auto:{tracking_id}"));
        let sessions = unpoisoned(&self.unity_sessions);
        for handle in sessions.values().filter(|h| h.tracking_id == tracking_id) {
            handle.cancelled.store(true, Ordering::SeqCst);
            let mut session = unpoisoned(&handle.inner);
            if matches!(
                session.stage,
                CoordStage::Scanning | CoordStage::AwaitingEnd
            ) {
                let message = "このプロジェクトの追跡が停止または変更されました".to_owned();
                session.end_reply = Some((0, false, Some(message.clone())));
                session.stage = CoordStage::Error(message);
                session.updated_at = Instant::now();
                handle.cv.notify_all();
            }
        }
    }

    fn cancel_all_and_bump_epoch(&self) {
        self.epoch.fetch_add(1, Ordering::SeqCst);
        let jobs = unpoisoned(&self.active_jobs);
        for flag in jobs.values() {
            flag.store(true, Ordering::SeqCst);
        }
        #[cfg(all(windows, feature = "experimental-local-history"))]
        {
            let sessions = unpoisoned(&self.unity_sessions);
            for handle in sessions.values() {
                let mut s = unpoisoned(&handle.inner);
                s.end_reply = Some((0, false, Some("ローカル履歴がオフになりました".to_string())));
                s.stage = CoordStage::Error("ローカル履歴がオフになりました".to_string());
                s.updated_at = Instant::now();
                handle.cv.notify_all();
            }
        }
    }

    fn configured_app_data_dir(&self) -> Option<PathBuf> {
        unpoisoned(&self.app_data_dir).clone()
    }
}

/// 起動時の状態登録のみ。ディスク・Git・DB へのアクセスは一切行わない。
pub(crate) fn setup(app: &tauri::App, app_data_dir: PathBuf) {
    let state = LocalHistoryState::default();
    *unpoisoned(&state.app_data_dir) = Some(app_data_dir);
    app.manage(state);
}

/// R03: `library.sqlite` を開けない場合、本体 DB を初期化・削除せず独立復旧ウィンドウを開く。
pub(crate) fn enter_db_failure_recovery(
    app: &tauri::App,
    app_data_dir: &Path,
    db_error: &str,
) -> tauri::Result<bool> {
    if !engine_compiled() {
        return Ok(false);
    }
    let state = app.state::<LocalHistoryState>();
    *unpoisoned(&state.app_data_dir) = Some(app_data_dir.to_path_buf());
    *unpoisoned(&state.db_failure_error) = Some(db_error.to_string());
    state.standalone_recovery.store(true, Ordering::SeqCst);

    let mut config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == MAIN_WINDOW_LABEL)
        .cloned()
        .unwrap_or_default();
    config.label = RECOVERY_WINDOW_LABEL.into();
    config.title = format!("{} 履歴の独立復旧", crate::product_name());
    config.url = tauri::WebviewUrl::App("index.html?localHistoryRecovery=1".into());
    config.create = true;
    tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?.build()?;
    Ok(true)
}

pub(crate) fn engine_compiled() -> bool {
    cfg!(all(windows, feature = "experimental-local-history"))
}

pub(crate) fn supported() -> bool {
    engine_compiled()
}

pub(crate) fn enabled(connection: &Connection) -> Result<bool, String> {
    Ok(supported() && db::setting(connection, ENABLED_KEY)?.as_deref() == Some("1"))
}

pub(crate) fn save_enabled(connection: &Connection, on: bool) -> Result<(), String> {
    if on && !supported() {
        return Err(UNSUPPORTED_MSG.to_string());
    }
    db::set_setting(connection, ENABLED_KEY, if on { "1" } else { "0" })
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalHistoryStatus {
    pub supported: bool,
    pub enabled: bool,
    pub history_root: String,
    pub standalone_recovery: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalHistoryRecoveryStatus {
    pub registry_error: Option<String>,
    pub supported: bool,
    pub standalone_mode: bool,
    pub db_error: Option<String>,
    pub history_root: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalHistoryStoreSummary {
    pub store_id: String,
    pub project_id: String,
    pub display_name: String,
    pub store_path: String,
    pub source_path: Option<String>,
    pub live_points: usize,
    pub working_backups: usize,
    pub generation: u64,
    pub catalog_oid: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalHistoryUnreadableStore {
    pub store_path: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalHistoryStoresReply {
    pub stores: Vec<LocalHistoryStoreSummary>,
    pub unreadable_stores: Vec<LocalHistoryUnreadableStore>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalHistoryCaptureResult {
    pub store_path: String,
    pub store_id: String,
    pub project_id: String,
    pub display_name: String,
    pub point_id: String,
    pub op_id: String,
    pub published: bool,
    pub reused: bool,
    pub publish_status: &'static str,
    pub index_updated: bool,
    pub post_process_pending: bool,
    pub retryable: bool,
    pub error_code: Option<String>,
    pub message: Option<String>,
    pub next_actions: Vec<String>,
    pub excluded: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalHistoryPointView {
    pub point_id: String,
    pub op_id: String,
    pub protected: bool,
    pub available: bool,
    pub status: &'static str,
    pub reason: String,
    pub captured_at: String,
    pub generation: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalHistoryIncompleteExportView {
    pub export_id: String,
    pub point_id: String,
    pub destination: String,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalHistoryPointsReply {
    pub store_path: String,
    pub points: Vec<LocalHistoryPointView>,
    pub incomplete_exports: Vec<LocalHistoryIncompleteExportView>,
    pub recovered_published: usize,
    pub recovered_held: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalHistoryExportPlanView {
    pub vpm_notice: String,
    pub export_id: String,
    pub store_path: String,
    pub point_id: String,
    pub destination: String,
    pub required_bytes: u64,
    pub missing_count: usize,
    pub restore_scope: &'static str,
    pub excluded_items: Vec<String>,
    pub destination_free_bytes: Option<u64>,
    pub workspace_diff_available: bool,
    pub workspace_diff: Vec<LocalHistoryDiffEntry>,
    pub dependency_status: String,
    pub dependency_notes: Vec<String>,
    pub workspace_dependency_status: String,
    pub workspace_dependency_notes: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalHistoryTrackedReply {
    pub projects: Vec<TrackedProjectRecord>,
    pub unresolved_imports: Vec<ImportLedgerEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalHistoryStartResult {
    pub project: TrackedProjectRecord,
    pub capture: LocalHistoryCaptureResult,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalHistoryInitPreview {
    pub project_path: String,
    pub display_name: String,
    pub target_folders: Vec<String>,
    pub excluded_items: Vec<String>,
    pub history_root: String,
    pub estimated_bytes: u64,
    pub estimated_files: usize,
    pub destination_free_bytes: Option<u64>,
    pub unity_running: bool,
    pub unity_bridge_enabled: bool,
    pub has_git_dir: bool,
    pub project_sync_conflict: Option<String>,
    pub unexpanded_lfs_error: Option<String>,
    pub existing_store_path: Option<String>,
    pub non_guaranteed_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalHistoryDiffEntry {
    pub path: String,
    pub change: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalHistoryProductChange {
    pub booth_id: String,
    pub title: String,
    pub link: Option<crate::purchases::LibraryLink>,
    pub change: String,
    pub matched: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalHistoryDiffReply {
    pub from_point_id: String,
    pub to_point_id: String,
    pub entries: Vec<LocalHistoryDiffEntry>,
    pub highlights: Vec<String>,
    pub products: Vec<LocalHistoryProductChange>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryFolderSize {
    pub large_file_bytes: u64,
    pub small_files_and_versions_bytes: u64,
    pub management_bytes: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalHistoryCapacityView {
    pub live_point_count: usize,
    pub dead_point_count: usize,
    pub total_cas_objects: usize,
    pub total_cas_bytes: u64,
    pub live_referenced_bytes: u64,
    pub protected_referenced_bytes: u64,
    pub shared_live_bytes: u64,
    pub dead_only_object_count: usize,
    pub dead_only_reclaimable_bytes: u64,
}

fn require_main_view(view: &tauri::Webview) -> Result<(), String> {
    if view.label() != MAIN_WINDOW_LABEL {
        return Err(NOT_MAIN_MSG.to_string());
    }
    Ok(())
}

fn require_recovery_view(view: &tauri::Webview) -> Result<(), String> {
    let label = view.label();
    if label != MAIN_WINDOW_LABEL && label != RECOVERY_WINDOW_LABEL {
        return Err(NOT_MAIN_MSG.to_string());
    }
    Ok(())
}

fn database(state: &AppState) -> Result<MutexGuard<'_, Connection>, String> {
    state
        .db
        .lock()
        .map_err(|_| "データベースをロックできません".to_string())
}

fn ensure_enabled(state: &AppState) -> Result<(), String> {
    if !supported() {
        return Err(UNSUPPORTED_MSG.to_string());
    }
    let connection = database(state)?;
    if !enabled(&connection)? {
        return Err(DISABLED_MSG.to_string());
    }
    Ok(())
}

fn resolve_app_data_dir(app: &AppHandle, history: &LocalHistoryState) -> Result<PathBuf, String> {
    if let Some(dir) = history.configured_app_data_dir() {
        return Ok(dir);
    }
    app.path()
        .app_data_dir()
        .map_err(|err| format!("アプリデータの保存先を取得できません: {err}"))
}

fn resolve_history_root(app: &AppHandle, history: &LocalHistoryState) -> Result<PathBuf, String> {
    #[cfg(all(
        windows,
        feature = "experimental-local-history",
        any(debug_assertions, test)
    ))]
    if let Some(over) = std::env::var_os(ROOT_OVERRIDE_ENV).filter(|v| !v.is_empty()) {
        return Ok(PathBuf::from(over));
    }
    Ok(resolve_app_data_dir(app, history)?.join(HISTORY_SUBDIR))
}

#[cfg(all(windows, feature = "experimental-local-history"))]
fn allowed_history_roots(
    app: &AppHandle,
    history: &LocalHistoryState,
) -> Result<Vec<PathBuf>, String> {
    let default_root = resolve_history_root(app, history)?;
    let mut roots = vec![default_root];
    roots.extend(unpoisoned(&history.rescue_roots).iter().cloned());
    if let Ok(data_dir) = resolve_app_data_dir(app, history) {
        for r in engine::read_hint_roots(&data_dir) {
            if !roots
                .iter()
                .any(|x| path_norm_key(&x.to_string_lossy()) == path_norm_key(&r.to_string_lossy()))
            {
                roots.push(r);
            }
        }
        let reg = {
            let _g = unpoisoned(&history.registry_lock);
            ProjectRegistry::load(&data_dir).ok()
        };
        for p in reg.into_iter().flat_map(|r| r.projects) {
            if let Some(custom) = p.custom_history_root {
                let cp = PathBuf::from(&custom);
                if !roots.iter().any(|x| {
                    path_norm_key(&x.to_string_lossy()) == path_norm_key(&cp.to_string_lossy())
                }) {
                    roots.push(cp);
                }
            }
            if let Some(sp) = p.store_path {
                if let Some(parent) = Path::new(&sp).parent() {
                    let pp = parent.to_path_buf();
                    if !roots.iter().any(|x| {
                        path_norm_key(&x.to_string_lossy()) == path_norm_key(&pp.to_string_lossy())
                    }) {
                        roots.push(pp);
                    }
                }
            }
        }
    }
    Ok(roots)
}

#[cfg(all(windows, feature = "experimental-local-history"))]
const CHANGED_EVENT: &str = "local-history-changed";

/// アプリ起動時およびオン切替時・プロジェクト開始時にバックグラウンドの Unity 終了/再開監視を開始する。
/// 履歴機能オフまたは `Active` プロジェクトが 0 件の間はスレッドを一切起動しない。
pub(crate) fn maybe_start_watcher(app: &AppHandle) {
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = app;
    }
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        if !supported() {
            return;
        }
        let Some(history) = app.try_state::<LocalHistoryState>() else {
            return;
        };
        if history.standalone_recovery.load(Ordering::SeqCst) {
            return;
        }
        let Some(state) = app.try_state::<AppState>() else {
            return;
        };
        let is_on = database(&state)
            .ok()
            .and_then(|c| enabled(&c).ok())
            .unwrap_or(false);
        if !is_on {
            return;
        }
        let Ok(data_dir) = resolve_app_data_dir(app, &history) else {
            return;
        };
        let has_active = {
            let _g = unpoisoned(&history.registry_lock);
            ProjectRegistry::load(&data_dir).is_ok_and(|r| {
                r.has_active()
                    || r.projects
                        .iter()
                        .any(|p| p.state == ProjectTrackingState::Initializing)
            })
        };
        if !has_active {
            return;
        }
        if history
            .watcher_running
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        let app_handle = app.clone();
        std::thread::spawn(move || {
            struct WatcherGuard(AppHandle);
            impl Drop for WatcherGuard {
                fn drop(&mut self) {
                    if let Some(h) = self.0.try_state::<LocalHistoryState>() {
                        h.watcher_running.store(false, Ordering::SeqCst);
                    }
                }
            }
            let _guard = WatcherGuard(app_handle.clone());
            let mut first_pass = true;
            loop {
                let Some(h) = app_handle.try_state::<LocalHistoryState>() else {
                    break;
                };
                if h.standalone_recovery.load(Ordering::SeqCst) {
                    break;
                }
                let Some(st) = app_handle.try_state::<AppState>() else {
                    break;
                };
                let still_on = database(&st)
                    .ok()
                    .and_then(|c| enabled(&c).ok())
                    .unwrap_or(false);
                if !still_on {
                    break;
                }
                let Ok(data_dir) = resolve_app_data_dir(&app_handle, &h) else {
                    break;
                };
                let Ok(default_root) = resolve_history_root(&app_handle, &h) else {
                    break;
                };
                let snapshot = {
                    let _g = unpoisoned(&h.registry_lock);
                    let result = if first_pass {
                        engine::reconcile_registry(
                            &data_dir,
                            engine::resolve_git_executable_strict(&app_handle)
                                .ok()
                                .as_deref(),
                        )
                    } else {
                        ProjectRegistry::load(&data_dir)
                    };
                    let Ok(snapshot) = result else {
                        break;
                    };
                    snapshot
                };
                if !snapshot.has_active() {
                    break;
                }

                for rec in snapshot
                    .projects
                    .into_iter()
                    .filter(|p| p.state == ProjectTrackingState::Active)
                {
                    let proj = PathBuf::from(&rec.project_path);
                    let lock_state = engine::unity_lock_state(&proj);
                    if lock_state == engine::UnityLockState::Locked {
                        if !rec.unity_was_running {
                            let _g = unpoisoned(&h.registry_lock);
                            let Ok(mut reg) = ProjectRegistry::load(&data_dir) else {
                                continue;
                            };
                            if let Some(target) = reg.find_by_id_mut(&rec.tracking_id) {
                                target.unity_was_running = true;
                                let _ = reg.save(&data_dir);
                            }
                        }
                        continue;
                    }
                    // Lockfile is absent or stale (left behind after a Unity crash) and previously Unity was running!
                    if !rec.unity_was_running {
                        continue;
                    }
                    let crashed_or_resumed =
                        first_pass || lock_state == engine::UnityLockState::StaleAfterCrash;
                    let reason = if crashed_or_resumed {
                        libmanor_history::CaptureReason::OnResume
                    } else {
                        libmanor_history::CaptureReason::OnExit
                    };
                    let reason_str = if crashed_or_resumed {
                        "on_resume"
                    } else {
                        "on_exit"
                    };
                    let watch_epoch = h.current_epoch();
                    let project_epoch = h.project_epoch(&rec.tracking_id);
                    // Stability wait (2s) so Unity finishes flushing metadata/lockfile removal.
                    std::thread::sleep(Duration::from_secs(2));
                    if engine::unity_lock_state(&proj) == engine::UnityLockState::Locked {
                        continue;
                    }
                    // Re-verify global enabled, project still Active, and fingerprint still matches!
                    let still_on_after = database(&st)
                        .ok()
                        .and_then(|c| enabled(&c).ok())
                        .unwrap_or(false);
                    if !still_on_after {
                        break;
                    }
                    let current_rec = {
                        let _g = unpoisoned(&h.registry_lock);
                        let Ok(mut reg) = ProjectRegistry::load(&data_dir) else {
                            continue;
                        };
                        let found = reg
                            .projects
                            .iter()
                            .find(|p| p.tracking_id == rec.tracking_id)
                            .cloned();
                        if let Some(ref cur) = found {
                            if cur.state == ProjectTrackingState::Active {
                                let fp = compute_fingerprint(&proj);
                                if !proj.is_dir() || !cur.fingerprint.matches(&fp) {
                                    if let Some(m) = reg.find_by_id_mut(&rec.tracking_id) {
                                        m.state = ProjectTrackingState::NeedsRelink;
                                        m.unity_was_running = false;
                                        m.needs_relink_reason = Some(
                                            "プロジェクトフォルダが移動・差し替えられた可能性があるため、自動記録を保留しました。".to_string(),
                                        );
                                        let _ = reg.save(&data_dir);
                                    }
                                    let _ = app_handle.emit(CHANGED_EVENT, ());
                                    None
                                } else {
                                    Some(cur.clone())
                                }
                            } else {
                                None
                            }
                        } else {
                            None
                        }
                    };
                    let Some(active_rec) = current_rec else {
                        continue;
                    };
                    let Ok(git_exe) = engine::resolve_git_executable_strict(&app_handle) else {
                        continue;
                    };
                    let store_dir = active_rec.store_path.as_deref().map(PathBuf::from);
                    let hist_root = active_rec
                        .custom_history_root
                        .as_deref()
                        .map(PathBuf::from)
                        .or_else(|| {
                            store_dir
                                .as_deref()
                                .and_then(Path::parent)
                                .map(Path::to_path_buf)
                        })
                        .unwrap_or_else(|| default_root.clone());
                    let lock_key = store_dir
                        .clone()
                        .unwrap_or_else(|| hist_root.join(&active_rec.tracking_id));
                    let store_lock = h.lock_for(&lock_key);
                    let conflict = crate::project_sync::project_conflict_note(&app_handle, &proj);
                    let cap_res = {
                        let _store_guard = unpoisoned(&store_lock);
                        let key = format!("auto:{}", active_rec.tracking_id);
                        let _toggle = unpoisoned(&h.toggle_lock);
                        if watch_epoch != h.current_epoch()
                            || !database(&st)
                                .ok()
                                .and_then(|c| enabled(&c).ok())
                                .unwrap_or(false)
                        {
                            continue;
                        }
                        let _registry = unpoisoned(&h.registry_lock);
                        // Re-check project state inside store lock so pause/untrack never leaks.
                        let still_active = {
                            ProjectRegistry::load(&data_dir).is_ok_and(|r| {
                                r.projects.iter().any(|p| {
                                    p.tracking_id == active_rec.tracking_id
                                        && p.state == ProjectTrackingState::Active
                                        && p.project_path == active_rec.project_path
                                        && p.store_path == active_rec.store_path
                                        && p.fingerprint.matches(&compute_fingerprint(&proj))
                                })
                            })
                        };
                        if !still_active
                            || watch_epoch != h.current_epoch()
                            || project_epoch != h.project_epoch(&active_rec.tracking_id)
                        {
                            continue;
                        }
                        let flag = h.register_job(key.clone());
                        drop(_registry);
                        drop(_toggle);
                        let (slot, cb) = engine::make_tauri_progress(
                            app_handle.clone(),
                            &format!("local-history-auto:{}", active_rec.tracking_id),
                            "履歴の自動保存",
                        );
                        let result = engine::capture_project_with_store(
                            &hist_root,
                            store_dir.as_deref(),
                            Some(&data_dir),
                            git_exe,
                            &proj,
                            Some(&active_rec.display_name),
                            reason,
                            conflict.as_deref(),
                            Some(flag),
                            Some(cb),
                            None,
                        );
                        h.finish_job(&key);
                        engine::finish_auto_progress(&slot, &result);
                        result
                    };
                    {
                        let _g = unpoisoned(&h.registry_lock);
                        let Ok(mut reg) = ProjectRegistry::load(&data_dir) else {
                            continue;
                        };
                        if let Some(m) = reg.find_by_id_mut(&active_rec.tracking_id) {
                            if m.state != ProjectTrackingState::Active
                                || m.project_path != active_rec.project_path
                                || m.store_path != active_rec.store_path
                            {
                                continue;
                            }
                            // A first pass also creates an on_resume point after a normal exit
                            // while LibManor was closed. Only a stale lock indicates a crash.
                            m.end_editor_session(
                                lock_state == engine::UnityLockState::StaleAfterCrash,
                            );
                            match cap_res {
                                Ok(ref r) if r.published => {
                                    m.store_path = Some(r.store_path.clone());
                                    m.last_captured_at = Some(utc_now_iso());
                                    m.last_reason = Some(reason_str.to_string());
                                    m.last_error = None;
                                }
                                Ok(ref r) => {
                                    m.last_error = r.message.clone().or_else(|| {
                                        Some("自動記録の結果を確認してください".to_string())
                                    });
                                }
                                Err(ref e) => {
                                    m.last_error = Some(e.clone());
                                }
                            }
                            let _ = reg.save(&data_dir);
                        }
                    }
                    let _ = app_handle.emit(CHANGED_EVENT, ());
                }

                first_pass = false;
                std::thread::sleep(Duration::from_secs(3));
            }
        });
    }
}

#[cfg(all(windows, feature = "experimental-local-history"))]
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|_| "ローカル履歴の処理を最後まで行えませんでした".to_string())?
}

// ---------------------------------------------------------------------------
// Windows experimental engine implementation
// ---------------------------------------------------------------------------

#[cfg(all(windows, feature = "experimental-local-history"))]
#[path = "local_history_changes.rs"]
mod changes;

#[cfg(all(windows, feature = "experimental-local-history"))]
#[path = "local_history_vpm.rs"]
mod vpm;

#[cfg(all(windows, feature = "experimental-local-history"))]
mod engine {
    use super::*;
    use crate::progress::ProgressGuard;
    use libmanor_history::{
        CaptureCoordinator, CaptureReason, CasStorageMode, HistoryErrorCode, HistoryPublishStatus,
        OpenOptions, ProgressUpdate, Store, VerificationStatus,
    };
    use sha2::{Digest, Sha256};
    use std::fs;
    use std::path::Component;

    pub(super) const UNITY_SCOPE: [&str; 3] = ["Assets", "Packages", "ProjectSettings"];
    /// T01: 最小プライベート同梱 Git（6 ファイル構成）に必要な 5 つの MinGW DLL。
    pub(super) const REQUIRED_BUNDLED_GIT_DLLS: [&str; 5] = [
        "libiconv-2.dll",
        "libpcre2-8-0.dll",
        "libintl-8.dll",
        "zlib1.dll",
        "libwinpthread-1.dll",
    ];

    /// 同梱 Git ランタイムの整合性を起動前に確認する（リンク・必須 DLL 欠損を明確なエラーで拒否）。
    pub(super) fn verify_bundled_git_runtime(
        git_exe: &Path,
        require_sibling_dlls: bool,
    ) -> Result<(), String> {
        let meta = fs::symlink_metadata(git_exe)
            .map_err(|_| format!("ローカル履歴用 Git が見つかりません: {}", git_exe.display()))?;
        if is_link_or_reparse(git_exe)? || !meta.is_file() {
            return Err(format!(
                "ローカル履歴用 Git は通常ファイルである必要があります: {}",
                git_exe.display()
            ));
        }
        let Some(parent) = git_exe.parent() else {
            return Ok(());
        };
        let looks_like_bundle = require_sibling_dlls
            || parent.join("manifest.json").is_file()
            || REQUIRED_BUNDLED_GIT_DLLS
                .iter()
                .any(|dll| parent.join(dll).exists());
        if looks_like_bundle {
            let mut missing = Vec::new();
            for dll in REQUIRED_BUNDLED_GIT_DLLS {
                let dll_path = parent.join(dll);
                let ok = fs::symlink_metadata(&dll_path).is_ok_and(|m| m.is_file())
                    && !is_link_or_reparse(&dll_path).unwrap_or(true);
                if !ok {
                    missing.push(dll);
                }
            }
            if !missing.is_empty() {
                return Err(format!(
                    "同梱 Git の必須ランタイム DLL が不足しているか不正です（{}）: {}",
                    missing.join(", "),
                    parent.display()
                ));
            }
        }
        Ok(())
    }

    pub(super) fn resolve_git_executable_strict(app: &AppHandle) -> Result<PathBuf, String> {
        #[cfg(any(debug_assertions, test))]
        if let Some(over) = std::env::var_os(GIT_OVERRIDE_ENV).filter(|v| !v.is_empty()) {
            let path = PathBuf::from(over);
            verify_bundled_git_runtime(&path, false)?;
            return Ok(path);
        }
        if let Ok(res_dir) = app.path().resource_dir() {
            let bundled = res_dir.join("git").join("git.exe");
            if bundled.exists() {
                verify_bundled_git_runtime(&bundled, true)?;
                return Ok(bundled);
            }
        }
        Err(
            "ローカル履歴用の同梱 Git（resources/git/git.exe）が見つかりません。システム Git への暗黙フォールバックは行いません"
                .to_string(),
        )
    }

    pub(super) fn strip_win_verbatim(path: PathBuf) -> PathBuf {
        let s = path.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
        path
    }

    pub(super) fn is_link_or_reparse(path: &Path) -> Result<bool, String> {
        use std::os::windows::fs::MetadataExt;
        let meta = match fs::symlink_metadata(path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(format!("パスの確認に失敗しました: {e}")),
        };
        Ok(meta.file_type().is_symlink() || (meta.file_attributes() & 0x0400) != 0)
    }

    pub(super) fn has_parent_traversal(path: &Path) -> bool {
        path.components().any(|c| matches!(c, Component::ParentDir))
    }

    fn normalize_for_overlap(path: &Path) -> Result<PathBuf, String> {
        if let Ok(canon) = fs::canonicalize(path) {
            return Ok(strip_win_verbatim(canon));
        }
        let mut tail = Vec::new();
        let mut cur = path.to_path_buf();
        while !cur.exists() {
            let Some(name) = cur.file_name() else {
                break;
            };
            tail.push(name.to_os_string());
            let Some(parent) = cur.parent() else {
                break;
            };
            cur = parent.to_path_buf();
        }
        let mut base = if cur.exists() {
            strip_win_verbatim(
                fs::canonicalize(&cur).map_err(|e| format!("パスの正規化に失敗しました: {e}"))?,
            )
        } else {
            cur
        };
        for seg in tail.into_iter().rev() {
            base.push(seg);
        }
        Ok(base)
    }

    fn overlap_key(path: &Path) -> Result<String, String> {
        let norm = normalize_for_overlap(path)?;
        let mut s = norm
            .to_string_lossy()
            .replace('/', "\\")
            .to_ascii_lowercase();
        while s.len() > 3 && s.ends_with('\\') {
            s.pop();
        }
        Ok(s)
    }

    pub(super) fn paths_overlap(a: &Path, b: &Path) -> Result<bool, String> {
        let ka = overlap_key(a)?;
        let kb = overlap_key(b)?;
        if ka == kb {
            return Ok(true);
        }
        let a_prefix = if ka.ends_with('\\') {
            ka.clone()
        } else {
            format!("{ka}\\")
        };
        let b_prefix = if kb.ends_with('\\') {
            kb.clone()
        } else {
            format!("{kb}\\")
        };
        Ok(kb.starts_with(&a_prefix) || ka.starts_with(&b_prefix))
    }

    pub(super) fn format_engine_error(err: libmanor_history::Error) -> String {
        let mut out = err.message;
        let tag = match err.publish_status {
            HistoryPublishStatus::Uncertain => " [状態: 未確定・正本を再確認してください]",
            HistoryPublishStatus::PublishedPendingPostProcess => " [状態: 保存済み・後処理保留]",
            HistoryPublishStatus::NotPublished => "",
            HistoryPublishStatus::Published => "",
        };
        out.push_str(tag);
        if let Some(target) = err.target_id {
            out.push_str(&format!("（対象: {target}）"));
        }
        if !err.next_actions.is_empty() {
            out.push_str(&format!("（次の操作: {}）", err.next_actions.join(" / ")));
        }
        out
    }

    fn status_label(status: VerificationStatus) -> &'static str {
        match status {
            VerificationStatus::Unverified => "unverified",
            VerificationStatus::Verified => "verified",
            VerificationStatus::Missing => "missing",
        }
    }

    fn publish_status_label(status: HistoryPublishStatus) -> &'static str {
        match status {
            HistoryPublishStatus::Published => "published",
            HistoryPublishStatus::PublishedPendingPostProcess => "published_pending_post_process",
            HistoryPublishStatus::Uncertain => "uncertain",
            HistoryPublishStatus::NotPublished => "not_published",
        }
    }

    fn error_code_label(code: HistoryErrorCode) -> String {
        format!("{code:?}")
    }

    pub(super) fn parse_reason(reason: Option<&str>) -> CaptureReason {
        match reason.unwrap_or("manual") {
            "initial" => CaptureReason::Initial,
            "before_import" => CaptureReason::BeforeImport,
            "on_exit" => CaptureReason::OnExit,
            "on_resume" => CaptureReason::OnResume,
            _ => CaptureReason::Manual,
        }
    }

    pub(super) fn map_point(p: libmanor_history::PointSummary) -> LocalHistoryPointView {
        LocalHistoryPointView {
            point_id: p.point_id,
            op_id: p.op_id,
            protected: p.protected,
            available: p.available,
            status: status_label(p.status),
            reason: p.reason,
            captured_at: p.captured_at,
            generation: p.generation,
        }
    }

    pub(super) fn project_id_for_path(input: &Path) -> Result<String, String> {
        let key = overlap_key(input)?;
        let digest = Sha256::digest(key.as_bytes());
        let hex_full: String = digest.iter().map(|b| format!("{b:02x}")).collect();
        Ok(hex_full[..16].to_string())
    }

    pub(super) fn validate_unity_project_root(input: &Path) -> Result<(), String> {
        validate_unity_project_root_with_options(input, false)
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(super) enum UnityLockState {
        Absent,
        Locked,
        StaleAfterCrash,
    }

    /// `Temp/UnityLockfile` の実ロック状態をプロジェクトへ一切書き込まずに判定する。
    /// - 存在しない -> `Absent`
    /// - 他プロセス（Unity）が排他保持中（`ERROR_SHARING_VIOLATION` 等）-> `Locked`
    /// - 存在するが誰も保持していない（Unity 異常終了後の残留ファイル）-> `StaleAfterCrash`
    pub(super) fn unity_lock_state(project_root: &Path) -> UnityLockState {
        let lockfile = project_root.join("Temp").join("UnityLockfile");
        if fs::symlink_metadata(&lockfile).is_err() {
            return UnityLockState::Absent;
        }
        use std::os::windows::fs::OpenOptionsExt;
        match fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&lockfile)
        {
            Ok(_) => UnityLockState::StaleAfterCrash,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => UnityLockState::Absent,
            Err(_) => UnityLockState::Locked,
        }
    }

    pub(super) fn validate_unity_project_root_with_options(
        input: &Path,
        allow_unity_lockfile: bool,
    ) -> Result<(), String> {
        if input.as_os_str().is_empty() || !input.is_absolute() || has_parent_traversal(input) {
            return Err(
                "対象プロジェクトは絶対パスで指定してください（相対パスや .. は不可）".to_string(),
            );
        }
        let meta = fs::symlink_metadata(input)
            .map_err(|_| "対象プロジェクトのフォルダが見つかりません".to_string())?;
        if is_link_or_reparse(input)? || !meta.is_dir() {
            return Err("対象プロジェクトは実体フォルダである必要があります".to_string());
        }
        let assets = input.join("Assets");
        let settings = input.join("ProjectSettings");
        let assets_ok = fs::symlink_metadata(&assets).is_ok_and(|m| m.is_dir())
            && !is_link_or_reparse(&assets)?;
        let settings_ok = fs::symlink_metadata(&settings).is_ok_and(|m| m.is_dir())
            && !is_link_or_reparse(&settings)?;
        if !assets_ok || !settings_ok {
            return Err(
                "Unity プロジェクトのルート（Assets と ProjectSettings の両方を含むフォルダ）を指定してください"
                    .to_string(),
            );
        }
        // Reject uncoordinated capture while Unity actively holds Temp/UnityLockfile.
        // A stale unlocked Temp/UnityLockfile left by a crashed Unity does NOT block recovery/OnResume capture.
        if !allow_unity_lockfile && unity_lock_state(input) == UnityLockState::Locked {
            return Err(
                "Unity が開いている間は直接保存できません。Unity の「Tools > LibManor > 今の状態を履歴に残す」を使うか、Unity を閉じてから保存してください"
                    .to_string(),
            );
        }
        Ok(())
    }

    pub(super) fn check_unexpanded_git_lfs(project_root: &Path, git: &Path) -> Result<(), String> {
        let mut pointers = Vec::new();
        for top in UNITY_SCOPE {
            let dir = project_root.join(top);
            if !dir.is_dir() || is_link_or_reparse(&dir)? {
                continue;
            }
            scan_dir_for_lfs_pointer(project_root, &dir, &mut pointers)?;
        }
        if pointers.is_empty() {
            return Ok(());
        }
        let scratch =
            tempfile::tempdir().map_err(|e| format!("Git 属性の確認準備に失敗しました。{e}"))?;
        libmanor_history::check_lfs_paths(git, scratch.path(), project_root, &pointers)
            .map_err(format_engine_error)
    }

    fn scan_dir_for_lfs_pointer(
        base: &Path,
        dir: &Path,
        pointers: &mut Vec<String>,
    ) -> Result<(), String> {
        let Ok(rd) = fs::read_dir(dir) else {
            return Ok(());
        };
        for entry in rd.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if is_link_or_reparse(&path).unwrap_or(false) {
                continue;
            }
            if meta.is_dir() {
                if entry.file_name() == ".git" {
                    continue;
                }
                scan_dir_for_lfs_pointer(base, &path, pointers)?;
            } else if meta.is_file() && meta.len() >= 64 && meta.len() <= 1024 {
                if let Ok(bytes) = fs::read(&path) {
                    if libmanor_history::looks_like_lfs_pointer(&bytes) {
                        let rel = path
                            .strip_prefix(base)
                            .unwrap_or(&path)
                            .to_string_lossy()
                            .replace('\\', "/");
                        pointers.push(rel);
                    }
                }
            }
        }
        Ok(())
    }

    pub(super) fn base_open_options(
        git_exe: PathBuf,
        cancel_flag: Option<Arc<AtomicBool>>,
        progress: Option<libmanor_history::ProgressCallback>,
    ) -> OpenOptions {
        OpenOptions {
            git_executable: Some(git_exe),
            allow_system_git_fallback: false,
            cas_storage: CasStorageMode::ChunkedCompressed,
            cancel_flag,
            progress,
            ..OpenOptions::default()
        }
    }

    pub(super) fn unity_open_options(
        git_exe: PathBuf,
        cancel_flag: Option<Arc<AtomicBool>>,
        progress: Option<libmanor_history::ProgressCallback>,
    ) -> OpenOptions {
        let mut opts = base_open_options(git_exe, cancel_flag, progress);
        opts.include_top_level = Some(UNITY_SCOPE.iter().map(|s| (*s).to_string()).collect());
        opts
    }

    pub(super) fn validate_store_path(
        history_root: &Path,
        store_path: &Path,
    ) -> Result<PathBuf, String> {
        validate_store_path_in_roots(&[history_root.to_path_buf()], store_path)
    }

    pub(super) fn validate_rescue_store(store: &Path, git: PathBuf) -> Result<(), String> {
        store_binding(store)?;
        Store::inspect(store, base_open_options(git, None, None)).map_err(format_engine_error)?;
        Ok(())
    }

    pub(super) fn validate_store_path_in_roots(
        allowed_roots: &[PathBuf],
        store_path: &Path,
    ) -> Result<PathBuf, String> {
        if store_path.as_os_str().is_empty()
            || !store_path.is_absolute()
            || has_parent_traversal(store_path)
        {
            return Err("履歴ストアのパスが不正です".to_string());
        }
        let meta = fs::symlink_metadata(store_path)
            .map_err(|_| "指定された履歴ストアが見つかりません".to_string())?;
        if is_link_or_reparse(store_path)? || !meta.is_dir() {
            return Err("履歴ストアは実体フォルダである必要があります".to_string());
        }
        let store_canon = fs::canonicalize(store_path)
            .map_err(|_| "履歴ストアのパスを解決できません".to_string())?;
        let mut allowed = false;
        for root in allowed_roots {
            if let Ok(root_canon) = fs::canonicalize(root) {
                if store_canon.parent() == Some(root_canon.as_path()) {
                    allowed = true;
                    break;
                }
            }
        }
        if !allowed {
            return Err("管理外のフォルダは履歴ストアとして開けません".to_string());
        }
        Ok(strip_win_verbatim(store_canon))
    }

    // Earlier versions recorded a relink only in the app registry. Protect that path
    // before even a previously planned or interrupted export can touch its destination.
    pub(super) fn sync_registered_input(
        data_dir: &Path,
        roots: &[PathBuf],
        git: &Path,
        store_path: &Path,
        standalone: bool,
    ) -> Result<(), String> {
        let validated = validate_store_path_in_roots(roots, store_path)?;
        let registry = match ProjectRegistry::load(data_dir) {
            Ok(r) => r,
            Err(_) if standalone => ProjectRegistry::default(),
            Err(e) => return Err(e),
        };
        // Even a healthy registry can be empty. The engine enforces nonempty
        // protection or a single explicitly approved rescue destination on every export.
        let mut store = Store::open(&validated, base_open_options(git.to_owned(), None, None))
            .map_err(format_engine_error)?;
        let protected = store.known_input_roots().map_err(|_| "元フォルダの保護情報を読めません。設定の独立救出で元のプロジェクトを指定して保護情報を修復してください。".to_string())?;
        for path in protected {
            normalize_for_overlap(&path)?;
        }
        let key = path_norm_key(&validated.to_string_lossy());
        let mut last = read_store_source_path(&validated).map(|s| path_norm_key(&s));
        for record in registry.projects {
            if !record
                .store_path
                .as_deref()
                .is_some_and(|s| path_norm_key(s) == key)
            {
                continue;
            }
            if record.store_binding.is_some() {
                if standalone && check_binding(&record).is_err() {
                    continue;
                }
                check_binding(&record)?;
            }
            let input = Path::new(&record.project_path);
            let next = path_norm_key(&record.project_path);
            if last.as_ref() == Some(&next) || !input.try_exists().map_err(|e| e.to_string())? {
                continue;
            }
            validate_unity_project_root_with_options(input, true)?;
            store
                .protect_input_root(input)
                .map_err(format_engine_error)?;
            last = Some(next);
        }
        Ok(())
    }

    pub(super) fn confirm_rescue_input(
        data: &Path,
        roots: &[PathBuf],
        git: PathBuf,
        path: &Path,
        source: Option<&Path>,
        rescue_only: Option<&Path>,
    ) -> Result<(), String> {
        let store = validate_store_path_in_roots(roots, path)?;
        let key = path_norm_key(&store.to_string_lossy());
        let mut inputs = Vec::new();
        if let Ok(registry) = ProjectRegistry::load(data) {
            for record in registry.projects {
                if record
                    .store_path
                    .as_deref()
                    .is_some_and(|p| path_norm_key(p) == key)
                {
                    let input = PathBuf::from(record.project_path);
                    if !input.is_absolute() || has_parent_traversal(&input) {
                        return Err("登録済みの元フォルダを確認できません。".into());
                    }
                    inputs.push(input);
                }
            }
        }
        match (source, rescue_only) {
            (Some(input), None) => {
                validate_unity_project_root_with_options(input, true)?;
                inputs.push(input.to_owned());
            }
            (None, Some(dest)) if dest.is_absolute() && !has_parent_traversal(dest) => {
                for root in roots {
                    if paths_overlap(root, dest)? {
                        return Err("履歴の保存領域外に新規フォルダを指定してください。".into());
                    }
                }
            }
            _ => return Err("元のプロジェクトまたは新しい救出先を指定してください。".into()),
        }
        Store::open(&store, base_open_options(git, None, None))
            .map_err(format_engine_error)?
            .repair_input_hints(&inputs, rescue_only)
            .map_err(format_engine_error)
    }

    pub(super) fn read_hint_roots(hint_dir: &Path) -> Vec<PathBuf> {
        let path = hint_dir.join(ROOTS_HINT_FILE);
        fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
            .and_then(|v| {
                v.get("roots")?
                    .as_array()?
                    .iter()
                    .map(|x| x.as_str().map(PathBuf::from))
                    .collect()
            })
            .unwrap_or_default()
    }

    fn record_history_root_hint(hint_dir: &Path, history_root: &Path) {
        static HINT_LOCK: Mutex<()> = Mutex::new(());
        let _guard = unpoisoned(&HINT_LOCK);
        let path = hint_dir.join(ROOTS_HINT_FILE);
        let mut roots: Vec<String> = fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
            .and_then(|v| {
                v.get("roots")?
                    .as_array()?
                    .iter()
                    .map(|x| x.as_str().map(ToString::to_string))
                    .collect()
            })
            .unwrap_or_default();
        let root_str = history_root.to_string_lossy().into_owned();
        if !roots.iter().any(|r| r == &root_str) {
            roots.push(root_str);
            let payload = serde_json::json!({ "version": 1, "roots": roots });
            if let Ok(bytes) = serde_json::to_vec_pretty(&payload) {
                let _ = fs::create_dir_all(hint_dir);
                let tmp = hint_dir.join(format!("{ROOTS_HINT_FILE}.tmp"));
                if fs::write(&tmp, bytes).is_ok() {
                    let _ = fs::rename(&tmp, &path);
                }
            }
        }
    }

    fn read_store_source_path(store_dir: &Path) -> Option<String> {
        let bytes = fs::read(store_dir.join("local_hints.json")).ok()?;
        let val: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
        let roots = val.get("input_roots")?.as_array()?;
        let last = roots.last()?.as_str()?;
        Some(
            strip_win_verbatim(PathBuf::from(last))
                .to_string_lossy()
                .into_owned(),
        )
    }

    #[cfg(test)]
    pub(super) fn list_stores_in_root(
        history_root: &Path,
        git_exe: PathBuf,
    ) -> Result<LocalHistoryStoresReply, String> {
        list_stores_in_roots(&[history_root.to_path_buf()], git_exe)
    }

    pub(super) fn list_stores_in_roots(
        history_roots: &[PathBuf],
        git_exe: PathBuf,
    ) -> Result<LocalHistoryStoresReply, String> {
        scan_stores(history_roots, git_exe, |_, _, _| {})
    }

    pub(super) fn scan_stores(
        history_roots: &[PathBuf],
        git_exe: PathBuf,
        mut report: impl FnMut(usize, usize, Option<&LocalHistoryStoreSummary>),
    ) -> Result<LocalHistoryStoresReply, String> {
        let mut candidates = Vec::new();
        let mut stores = Vec::new();
        let mut unreadable_stores = Vec::new();
        let mut seen_paths = std::collections::HashSet::new();
        let opts = base_open_options(git_exe, None, None);
        for history_root in history_roots {
            if !history_root.exists() {
                continue;
            }
            let Ok(entries) = fs::read_dir(history_root) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                let Ok(meta) = fs::symlink_metadata(&path) else {
                    continue;
                };
                if is_link_or_reparse(&path).unwrap_or(true) || !meta.is_dir() {
                    continue;
                }
                if !path.join("store.json").is_file() && !path.join("repo.git").is_dir() {
                    continue;
                }
                let clean_path = strip_win_verbatim(path.clone())
                    .to_string_lossy()
                    .into_owned();
                if !seen_paths.insert(path_norm_key(&clean_path)) {
                    continue;
                }
                candidates.push((path, clean_path));
            }
        }
        let total = candidates.len();
        report(0, total, None);
        for (idx, (path, clean_path)) in candidates.into_iter().enumerate() {
            let before = stores.len();
            match Store::inspect(&path, opts.clone()) {
                Ok(info) => stores.push(LocalHistoryStoreSummary {
                    store_id: info.store_id,
                    project_id: info.project_id,
                    display_name: info.display_name,
                    store_path: clean_path,
                    source_path: read_store_source_path(&path),
                    live_points: info.live_points.saturating_sub(info.working_backups),
                    working_backups: info.working_backups,
                    generation: info.generation.unwrap_or(0),
                    catalog_oid: info.catalog_oid,
                }),
                Err(err) => unreadable_stores.push(LocalHistoryUnreadableStore {
                    store_path: clean_path,
                    error: format_engine_error(err),
                }),
            }
            report(idx + 1, total, stores.get(before));
        }
        stores.sort_by(|a, b| {
            a.display_name
                .cmp(&b.display_name)
                .then_with(|| a.project_id.cmp(&b.project_id))
        });
        unreadable_stores.sort_by(|a, b| a.store_path.cmp(&b.store_path));
        Ok(LocalHistoryStoresReply {
            stores,
            unreadable_stores,
        })
    }

    /// Unity エディタ拡張（`/unity/history-*`）と `libmanor-history` を橋渡しする `CaptureCoordinator`。
    pub(super) struct UnityBridgeCoordinator {
        handle: Arc<CoordHandle>,
        timeout: Duration,
        pub(super) materials: Vec<libmanor_history::CaptureOverlay>,
    }

    impl UnityBridgeCoordinator {
        pub(super) fn new(handle: Arc<CoordHandle>, timeout: Duration) -> Self {
            Self {
                handle,
                timeout,
                materials: Vec::new(),
            }
        }
    }

    impl CaptureCoordinator for UnityBridgeCoordinator {
        fn overlays(&self) -> &[libmanor_history::CaptureOverlay] {
            &self.materials
        }
        fn begin_generation(&mut self) -> libmanor_history::Result<Option<u64>> {
            let guard = unpoisoned(&self.handle.inner);
            Ok(Some(guard.start_generation))
        }

        fn end_generation(&mut self, start: Option<u64>) -> libmanor_history::Result<bool> {
            let expected = start.unwrap_or(0);
            let mut guard = unpoisoned(&self.handle.inner);
            if let Some((end_gen, ok, _)) = guard.end_reply.as_ref() {
                return Ok(*ok && *end_gen == expected);
            }
            guard.stage = CoordStage::AwaitingEnd;
            guard.updated_at = Instant::now();
            self.handle.cv.notify_all();
            let deadline = Instant::now() + self.timeout;
            loop {
                if let Some((end_gen, ok, _)) = guard.end_reply.as_ref() {
                    return Ok(*ok && *end_gen == expected);
                }
                let now = Instant::now();
                if now >= deadline {
                    guard.stage = CoordStage::Error(
                        "Unity エディタからの保存終了確認がタイムアウトしました（保存は確定していません）"
                            .to_string(),
                    );
                    guard.updated_at = now;
                    return Ok(false);
                }
                let wait = deadline.saturating_duration_since(now);
                let (next, _) = self
                    .handle
                    .cv
                    .wait_timeout(guard, wait)
                    .unwrap_or_else(|p| p.into_inner());
                guard = next;
            }
        }

        fn abort_generation(&mut self, _start: Option<u64>) {
            let mut guard = unpoisoned(&self.handle.inner);
            if !matches!(guard.stage, CoordStage::Done(_) | CoordStage::Error(_)) {
                guard.stage = CoordStage::Error(
                    "保存処理が中断されたため Unity 側の一時停止を解除しました".to_string(),
                );
                guard.updated_at = Instant::now();
                self.handle.cv.notify_all();
            }
        }
    }

    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    pub(super) fn capture_project_in_root(
        history_root: &Path,
        hint_dir: Option<&Path>,
        git_exe: PathBuf,
        project_path: &Path,
        display_name: Option<&str>,
        reason: CaptureReason,
        project_sync_active: bool,
        cancel_flag: Option<Arc<AtomicBool>>,
        progress: Option<libmanor_history::ProgressCallback>,
    ) -> Result<LocalHistoryCaptureResult, String> {
        let legacy_conflict = if project_sync_active && project_path.join(".git").exists() {
            Some(
                "このプロジェクトは「プロジェクト同期」と競合する可能性があるためローカル履歴へ保存できません"
                    .to_string(),
            )
        } else {
            None
        };
        capture_project_impl(
            None,
            history_root,
            None,
            hint_dir,
            git_exe,
            project_path,
            display_name,
            reason,
            legacy_conflict.as_deref(),
            cancel_flag,
            progress,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn capture_project_with_store(
        history_root: &Path,
        store_dir_override: Option<&Path>,
        hint_dir: Option<&Path>,
        git_exe: PathBuf,
        project_path: &Path,
        display_name: Option<&str>,
        reason: CaptureReason,
        project_sync_conflict: Option<&str>,
        cancel_flag: Option<Arc<AtomicBool>>,
        progress: Option<libmanor_history::ProgressCallback>,
        coordinator: Option<&mut dyn CaptureCoordinator>,
    ) -> Result<LocalHistoryCaptureResult, String> {
        capture_project_impl(
            None,
            history_root,
            store_dir_override,
            hint_dir,
            git_exe,
            project_path,
            display_name,
            reason,
            project_sync_conflict,
            cancel_flag,
            progress,
            coordinator,
        )
    }

    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    pub(super) fn capture_project_coordinated(
        history_root: &Path,
        hint_dir: Option<&Path>,
        git_exe: PathBuf,
        project_path: &Path,
        display_name: Option<&str>,
        reason: CaptureReason,
        project_sync_active: bool,
        cancel_flag: Option<Arc<AtomicBool>>,
        progress: Option<libmanor_history::ProgressCallback>,
        coordinator: &mut dyn CaptureCoordinator,
    ) -> Result<LocalHistoryCaptureResult, String> {
        let legacy_conflict = if project_sync_active && project_path.join(".git").exists() {
            Some(
                "このプロジェクトは「プロジェクト同期」と競合する可能性があるためローカル履歴へ保存できません"
                    .to_string(),
            )
        } else {
            None
        };
        capture_project_impl(
            None,
            history_root,
            None,
            hint_dir,
            git_exe,
            project_path,
            display_name,
            reason,
            legacy_conflict.as_deref(),
            cancel_flag,
            progress,
            Some(coordinator),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn capture_project_impl(
        initial: Option<(&str, &Mutex<()>)>,
        history_root: &Path,
        store_dir_override: Option<&Path>,
        hint_dir: Option<&Path>,
        git_exe: PathBuf,
        project_path: &Path,
        display_name: Option<&str>,
        reason: CaptureReason,
        project_sync_conflict: Option<&str>,
        cancel_flag: Option<Arc<AtomicBool>>,
        progress: Option<libmanor_history::ProgressCallback>,
        coordinator: Option<&mut dyn CaptureCoordinator>,
    ) -> Result<LocalHistoryCaptureResult, String> {
        // 1. Validate Unity 3-folder project, Unity lockfile (only allowed with coordinator), and no unexpanded LFS BEFORE any writes!
        validate_unity_project_root_with_options(project_path, coordinator.is_some())?;
        if let Some(conflict_msg) = project_sync_conflict {
            return Err(conflict_msg.to_string());
        }

        // The engine also checks the captured bytes. Reject before creating a new store.
        if !store_dir_override.is_some_and(|dir| dir.join("store.json").is_file()) {
            check_unexpanded_git_lfs(project_path, &git_exe)?;
        }
        // 2. Validate ZERO overlap between input project and history_root / store_path / hint_dir BEFORE any writes!
        if paths_overlap(project_path, history_root)? {
            return Err(
                "対象プロジェクトと履歴保存領域が重なっているため保存できません".to_string(),
            );
        }
        if let Some(dir) = hint_dir {
            if paths_overlap(project_path, &dir.join(ROOTS_HINT_FILE))? {
                return Err(
                    "対象プロジェクトと設定控えの保存先が重なっているため保存できません"
                        .to_string(),
                );
            }
        }
        let project_id = match store_dir_override.and_then(|p| p.file_name()) {
            Some(name) => name.to_string_lossy().into_owned(),
            None => project_id_for_path(project_path)?,
        };
        let store_path = match store_dir_override {
            Some(dir) => dir.to_path_buf(),
            None => history_root.join(&project_id),
        };
        if paths_overlap(project_path, &store_path)? {
            return Err("対象プロジェクトと履歴ストアが重なっているため保存できません".to_string());
        }

        let resolved_name = display_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| {
                project_path
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
            })
            .unwrap_or_else(|| project_id.clone());

        let initial_id = initial.map(|(id, _)| id);
        let registered = if let (Some(data), Some(dir)) = (hint_dir, store_dir_override) {
            let reg = ProjectRegistry::load(data)?;
            let rec = reg
                .find_by_path(&path_norm_key(&project_path.to_string_lossy()))
                .ok_or("追跡設定が変更されました。")?
                .clone();
            if rec.store_path.as_deref().map(path_norm_key)
                != Some(path_norm_key(&dir.to_string_lossy()))
                || !rec.fingerprint.matches(&compute_fingerprint(project_path))
            {
                return Err(STORE_CHANGED.into());
            }
            if let Some(id) = initial_id {
                if rec.state != ProjectTrackingState::Initializing
                    || rec.pending_op_id.as_deref() != Some(id)
                {
                    return Err("初回保存が変更されました。".into());
                }
                if rec.pending_relink {
                    check_binding(&rec)?;
                } else if dir.try_exists().map_err(|e| e.to_string())? {
                    return Err(STORE_CHANGED.into());
                }
            } else {
                check_capture_target(&rec, project_path)?;
            }
            Some(rec)
        } else {
            None
        };

        // 3. Only after ALL validations pass, create history_root & record hint & open/create store.
        fs::create_dir_all(history_root)
            .map_err(|err| format!("履歴保存領域を作成できません: {err}"))?;
        if let Some(dir) = hint_dir {
            record_history_root_hint(dir, history_root);
        }

        let opts = unity_open_options(git_exe, cancel_flag, progress);
        let create = match &registered {
            Some(rec) => initial.is_some() && !rec.pending_relink,
            None => !store_path.join("store.json").is_file(),
        };
        let mut store = if create {
            Store::create(&store_path, &project_id, &resolved_name, opts)
                .map_err(format_engine_error)?
        } else {
            Store::open(&store_path, opts).map_err(format_engine_error)?
        };
        if let Some(rec) = &registered {
            let binding = store_binding(&store_path)?;
            if binding.store_id != store.store_id()
                || (!create && rec.store_binding.as_ref() != Some(&binding))
            {
                return Err(STORE_CHANGED.into());
            }
            if let (true, Some((id, lock)), Some(data)) = (create, initial, hint_dir) {
                let _guard = unpoisoned(lock);
                let mut reg = ProjectRegistry::load(data)?;
                let row = reg
                    .find_by_id_mut(&rec.tracking_id)
                    .ok_or("初回保存が中止されました。")?;
                if row.pending_op_id.as_deref() != Some(id) {
                    return Err("初回保存が変更されました。".into());
                }
                row.store_binding = Some(binding);
                reg.save(data)?;
            }
        }
        let _ = store.recover().map_err(format_engine_error)?;

        let store_id = store.store_id().to_string();
        let persisted_project_id = store.project_id().to_string();
        let persisted_display_name = store.display_name().to_string();

        // 4. Run capture; NEVER drop a published outcome on post-capture inspect failure!
        let outcome = match coordinator {
            Some(coord) => store.capture_with_coordinator(project_path, reason, coord),
            None if initial_id.is_some() => {
                store.capture_initial(project_path, initial_id.unwrap())
            }
            None => store.capture(project_path, reason),
        };
        match outcome {
            Ok(outcome) => Ok(LocalHistoryCaptureResult {
                store_path: strip_win_verbatim(store_path)
                    .to_string_lossy()
                    .into_owned(),
                store_id,
                project_id: persisted_project_id,
                display_name: persisted_display_name,
                point_id: outcome.point_id,
                op_id: outcome.op_id,
                published: outcome.published,
                reused: outcome.reused,
                publish_status: publish_status_label(outcome.publish_status),
                index_updated: outcome.index_updated,
                post_process_pending: outcome.post_process_pending,
                retryable: false,
                error_code: None,
                message: None,
                next_actions: Vec::new(),
                excluded: outcome.excluded,
            }),
            Err(err) if err.publish_status == HistoryPublishStatus::Uncertain => {
                Ok(LocalHistoryCaptureResult {
                    store_path: strip_win_verbatim(store_path)
                        .to_string_lossy()
                        .into_owned(),
                    store_id,
                    project_id: persisted_project_id,
                    display_name: persisted_display_name,
                    point_id: String::new(),
                    op_id: err.target_id.clone().unwrap_or_default(),
                    published: false,
                    reused: false,
                    publish_status: "uncertain",
                    index_updated: false,
                    post_process_pending: true,
                    retryable: err.retryable,
                    error_code: Some(error_code_label(err.code)),
                    message: Some(err.message),
                    next_actions: err.next_actions,
                    excluded: Vec::new(),
                })
            }
            Err(err) => Err(format_engine_error(err)),
        }
    }

    #[cfg(test)]
    pub(super) fn list_points_in_store(
        history_root: &Path,
        git_exe: PathBuf,
        store_path: &Path,
        verify: bool,
    ) -> Result<LocalHistoryPointsReply, String> {
        list_points_in_roots(&[history_root.to_path_buf()], git_exe, store_path, verify)
    }

    pub(super) fn list_points_in_roots(
        allowed_roots: &[PathBuf],
        git_exe: PathBuf,
        store_path: &Path,
        verify: bool,
    ) -> Result<LocalHistoryPointsReply, String> {
        scan_points(
            allowed_roots,
            git_exe,
            store_path,
            verify,
            None,
            |_, _, _| {},
        )
    }

    pub(super) fn scan_points(
        allowed_roots: &[PathBuf],
        git_exe: PathBuf,
        store_path: &Path,
        verify: bool,
        progress: Option<libmanor_history::ProgressCallback>,
        mut report_point: impl FnMut(LocalHistoryPointView, usize, usize),
    ) -> Result<LocalHistoryPointsReply, String> {
        let validated = validate_store_path_in_roots(allowed_roots, store_path)?;
        let opts = base_open_options(git_exe, None, progress);
        let mut store = Store::open(&validated, opts).map_err(format_engine_error)?;
        let report = store
            .recover_pending_for_listing()
            .map_err(format_engine_error)?;
        let raw_points = if verify {
            store
                .list_with_results(|point, current, total| {
                    report_point(map_point(point.clone()), current, total)
                })
                .map_err(format_engine_error)?
        } else {
            store.list_unverified().map_err(format_engine_error)?
        };
        let incomplete = store
            .list_incomplete_exports()
            .map_err(format_engine_error)?
            .into_iter()
            .map(|rec| LocalHistoryIncompleteExportView {
                export_id: rec.export_id,
                point_id: rec.point_id,
                destination: rec.destination.to_string_lossy().into_owned(),
                status: rec.status,
            })
            .collect();
        let mut points: Vec<LocalHistoryPointView> =
            raw_points.into_iter().map(map_point).collect();
        points.reverse();
        Ok(LocalHistoryPointsReply {
            store_path: validated.to_string_lossy().into_owned(),
            points,
            incomplete_exports: incomplete,
            recovered_published: report.published.len(),
            recovered_held: report.held.len(),
        })
    }

    #[cfg(test)]
    pub(super) fn describe_point_in_store(
        history_root: &Path,
        git_exe: PathBuf,
        store_path: &Path,
        point_id: &str,
    ) -> Result<LocalHistoryPointView, String> {
        describe_point_in_roots(&[history_root.to_path_buf()], git_exe, store_path, point_id)
    }

    pub(super) fn describe_point_in_roots(
        allowed_roots: &[PathBuf],
        git_exe: PathBuf,
        store_path: &Path,
        point_id: &str,
    ) -> Result<LocalHistoryPointView, String> {
        describe_with_progress(allowed_roots, git_exe, store_path, point_id, None)
    }

    pub(super) fn describe_with_progress(
        allowed_roots: &[PathBuf],
        git_exe: PathBuf,
        store_path: &Path,
        point_id: &str,
        progress: Option<libmanor_history::ProgressCallback>,
    ) -> Result<LocalHistoryPointView, String> {
        let validated = validate_store_path_in_roots(allowed_roots, store_path)?;
        let store = Store::open(&validated, base_open_options(git_exe, None, progress))
            .map_err(format_engine_error)?;
        let summary = store.describe(point_id).map_err(format_engine_error)?;
        Ok(map_point(summary))
    }

    #[cfg(test)]
    pub(super) fn protect_point_in_store(
        history_root: &Path,
        git_exe: PathBuf,
        store_path: &Path,
        point_id: &str,
        protected: bool,
    ) -> Result<LocalHistoryPointView, String> {
        protect_point_in_roots(
            &[history_root.to_path_buf()],
            git_exe,
            store_path,
            point_id,
            protected,
        )
    }

    pub(super) fn promote_in_roots(
        allowed_roots: &[PathBuf],
        git_exe: PathBuf,
        store_path: &Path,
        point_id: &str,
    ) -> Result<(), String> {
        let validated = validate_store_path_in_roots(allowed_roots, store_path)?;
        let mut store = Store::open(&validated, base_open_options(git_exe, None, None))
            .map_err(format_engine_error)?;
        store
            .recover_pending_for_listing()
            .map_err(format_engine_error)?;
        store
            .promote_working_backup(point_id)
            .map_err(format_engine_error)
    }

    pub(super) fn protect_point_in_roots(
        allowed_roots: &[PathBuf],
        git_exe: PathBuf,
        store_path: &Path,
        point_id: &str,
        protected: bool,
    ) -> Result<LocalHistoryPointView, String> {
        let validated = validate_store_path_in_roots(allowed_roots, store_path)?;
        let mut store = Store::open(&validated, base_open_options(git_exe, None, None))
            .map_err(format_engine_error)?;
        let _ = store.recover().map_err(format_engine_error)?;
        store
            .protect(point_id, protected)
            .map_err(format_engine_error)?;
        // Protection changes catalog metadata only. It is not a verification.
        let summary = store
            .list_unverified()
            .map_err(format_engine_error)?
            .into_iter()
            .find(|p| p.point_id == point_id)
            .ok_or_else(|| "対象の時点が見つかりません".to_string())?;
        Ok(map_point(summary))
    }

    #[cfg(test)]
    pub(super) fn logical_delete_point_in_store(
        history_root: &Path,
        git_exe: PathBuf,
        store_path: &Path,
        point_id: &str,
    ) -> Result<(), String> {
        logical_delete_point_in_roots(&[history_root.to_path_buf()], git_exe, store_path, point_id)
    }

    pub(super) fn logical_delete_point_in_roots(
        allowed_roots: &[PathBuf],
        git_exe: PathBuf,
        store_path: &Path,
        point_id: &str,
    ) -> Result<(), String> {
        let validated = validate_store_path_in_roots(allowed_roots, store_path)?;
        let mut store = Store::open(&validated, base_open_options(git_exe, None, None))
            .map_err(format_engine_error)?;
        let _ = store.recover().map_err(format_engine_error)?;
        store
            .logical_delete(point_id)
            .map_err(format_engine_error)?;
        Ok(())
    }

    #[cfg(test)]
    pub(super) fn diff_points_in_store(
        history_root: &Path,
        git_exe: PathBuf,
        store_path: &Path,
        from_point_id: &str,
        to_point_id: &str,
    ) -> Result<LocalHistoryDiffReply, String> {
        diff_points_in_roots(
            &[history_root.to_path_buf()],
            git_exe,
            store_path,
            from_point_id,
            to_point_id,
            None,
        )
    }

    pub(super) fn diff_points_in_roots(
        allowed_roots: &[PathBuf],
        git_exe: PathBuf,
        store_path: &Path,
        from_point_id: &str,
        to_point_id: &str,
        library: Option<(&Path, &AppState)>,
    ) -> Result<LocalHistoryDiffReply, String> {
        let validated = validate_store_path_in_roots(allowed_roots, store_path)?;
        let store = Store::open(&validated, base_open_options(git_exe, None, None))
            .map_err(format_engine_error)?;
        let (raw, text) = store
            .diff_with_text(from_point_id, to_point_id, changes::priority)
            .map_err(format_engine_error)?;
        let matches = library
            .and_then(|(path, state)| {
                let index =
                    Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                        .ok()?;
                index.busy_timeout(Duration::from_millis(100)).ok()?;
                changes::match_products(&raw, &text, &index, |ids| {
                    let db = database(state).ok()?;
                    crate::purchases::product_refs(&db, ids).ok()
                })
            })
            .unwrap_or_default();
        Ok(LocalHistoryDiffReply {
            highlights: changes::summarize(&raw, &text, &matches.paths),
            products: matches.products,
            from_point_id: from_point_id.to_string(),
            to_point_id: to_point_id.to_string(),
            entries: raw
                .into_iter()
                .map(|e| LocalHistoryDiffEntry {
                    path: e.path,
                    change: e.change,
                })
                .collect(),
        })
    }

    // Count file lengths once, without opening file contents or re-verifying
    // every saved point. Directory entries already include sizes on Windows.
    fn count_folder_files(
        root: &Path,
        mut count: impl FnMut(&Path, u64) -> Option<()>,
    ) -> Result<(), String> {
        use std::os::windows::fs::MetadataExt;
        let mut pending = vec![root.to_owned()];
        let failure =
            |_| "フォルダの一部を読み取れませんでした。もう一度お試しください。".to_owned();
        while let Some(dir) = pending.pop() {
            for entry in fs::read_dir(&dir).map_err(failure)? {
                let entry = entry.map_err(failure)?;
                let meta = entry.metadata().map_err(failure)?;
                if meta.file_attributes() & 0x0400 != 0 {
                    return Err("フォルダ内にリンクがあるため、サイズを集計できません。".into());
                }
                let path = entry.path();
                if meta.is_dir() {
                    pending.push(path);
                } else if meta.is_file() {
                    let rel = path
                        .strip_prefix(root)
                        .map_err(|_| "フォルダのパスを確認できません。")?;
                    count(rel, meta.len()).ok_or("ファイルの合計サイズが大きすぎます。")?;
                }
            }
        }
        Ok(())
    }

    pub(super) fn folder_usage(root: &Path) -> Result<HistoryFolderSize, String> {
        let mut result = HistoryFolderSize {
            large_file_bytes: 0,
            small_files_and_versions_bytes: 0,
            management_bytes: 0,
        };
        count_folder_files(root, |rel, len| {
            let bytes = if rel.starts_with("cas") {
                &mut result.large_file_bytes
            } else if rel.starts_with("repo.git") {
                &mut result.small_files_and_versions_bytes
            } else {
                &mut result.management_bytes
            };
            *bytes = bytes.checked_add(len)?;
            Some(())
        })?;
        Ok(result)
    }

    // The working folder is separate from the compressed history. Include Unity's
    // cache and other existing files. Never follow a stale store hint to a new project.
    pub(super) fn project_usage(data_dir: &Path, store: &Path) -> Option<u64> {
        let key = path_norm_key(&store.to_string_lossy());
        let registry = ProjectRegistry::load(data_dir).ok()?;
        let record = registry.projects.iter().find(|p| {
            matches!(
                p.state,
                ProjectTrackingState::Active | ProjectTrackingState::Paused
            ) && p
                .store_path
                .as_deref()
                .is_some_and(|s| path_norm_key(s) == key)
        })?;
        let root = Path::new(&record.project_path);
        if !root.is_absolute()
            || has_parent_traversal(root)
            || is_link_or_reparse(root).ok()?
            || paths_overlap(root, store).ok()?
        {
            return None;
        }
        for dir in [root.join("Assets"), root.join("ProjectSettings")] {
            if is_link_or_reparse(&dir).ok()? || !dir.is_dir() {
                return None;
            }
        }
        if !record.fingerprint.matches(&compute_fingerprint(root)) {
            return None;
        }
        let mut total = 0u64;
        count_folder_files(root, |_, len| {
            total = total.checked_add(len)?;
            Some(())
        })
        .ok()?;
        Some(total)
    }

    #[cfg(test)]
    pub(super) fn reachability_in_store(
        history_root: &Path,
        git_exe: PathBuf,
        store_path: &Path,
    ) -> Result<LocalHistoryCapacityView, String> {
        reachability_in_roots(&[history_root.to_path_buf()], git_exe, store_path)
    }

    pub(super) fn reachability_in_roots(
        allowed_roots: &[PathBuf],
        git_exe: PathBuf,
        store_path: &Path,
    ) -> Result<LocalHistoryCapacityView, String> {
        let validated = validate_store_path_in_roots(allowed_roots, store_path)?;
        let store = Store::open(&validated, base_open_options(git_exe, None, None))
            .map_err(format_engine_error)?;
        let r = store
            .analyze_cas_reachability()
            .map_err(format_engine_error)?;
        Ok(LocalHistoryCapacityView {
            live_point_count: r.live_point_count,
            dead_point_count: r.dead_point_count,
            total_cas_objects: r.total_cas_objects,
            total_cas_bytes: r.total_cas_bytes,
            live_referenced_bytes: r.live_referenced_bytes,
            protected_referenced_bytes: r.protected_referenced_bytes,
            shared_live_bytes: r.shared_live_bytes,
            dead_only_object_count: r.dead_only_object_count,
            dead_only_reclaimable_bytes: r.dead_only_reclaimable_bytes,
        })
    }

    pub(super) const EXCLUDED_ITEMS: [&str; 6] = [
        "Library",
        "Temp",
        "Logs",
        "obj",
        "UserSettings",
        "ビルド生成物・履歴保存領域",
    ];
    pub(super) const RESTORE_SCOPE_LABEL: &str =
        "プロジェクト全体（Assets・Packages・ProjectSettings）";

    #[cfg(test)]
    pub(super) fn plan_export_in_store(
        history_root: &Path,
        git_exe: PathBuf,
        store_path: &Path,
        point_id: &str,
        destination: &Path,
    ) -> Result<(LocalHistoryExportPlanView, ConfirmedExportPlan), String> {
        plan_export_in_roots(
            &[history_root.to_path_buf()],
            git_exe,
            store_path,
            point_id,
            destination,
            None,
        )
    }

    pub(super) fn plan_export_in_roots(
        allowed_roots: &[PathBuf],
        git_exe: PathBuf,
        store_path: &Path,
        point_id: &str,
        destination: &Path,
        workspace_override: Option<&Path>,
    ) -> Result<(LocalHistoryExportPlanView, ConfirmedExportPlan), String> {
        plan_with_progress(
            allowed_roots,
            git_exe,
            store_path,
            point_id,
            destination,
            workspace_override,
            None,
        )
    }

    pub(super) fn plan_with_progress(
        allowed_roots: &[PathBuf],
        git_exe: PathBuf,
        store_path: &Path,
        point_id: &str,
        destination: &Path,
        workspace_override: Option<&Path>,
        progress: Option<libmanor_history::ProgressCallback>,
    ) -> Result<(LocalHistoryExportPlanView, ConfirmedExportPlan), String> {
        if destination.as_os_str().is_empty()
            || !destination.is_absolute()
            || has_parent_traversal(destination)
        {
            return Err("復元先フォルダは絶対パスで指定してください".to_string());
        }
        let validated = validate_store_path_in_roots(allowed_roots, store_path)?;
        let store = Store::open(&validated, base_open_options(git_exe, None, progress))
            .map_err(format_engine_error)?;
        let (plan, (dependency_status, dependency_notes)) = store
            .plan_export_inspecting(point_id, destination, |files, read| {
                inspect_dependency_notes(|path| {
                    if files.contains(path) {
                        read(path).map(Some).ok_or(())
                    } else {
                        Ok(None)
                    }
                })
            })
            .map_err(format_engine_error)?;

        let source_hint = workspace_override
            .map(Path::to_path_buf)
            .or_else(|| read_store_source_path(&validated).map(PathBuf::from));
        let valid_workspace = source_hint.filter(|p| {
            p.is_dir() && p.join("Assets").is_dir() && p.join("ProjectSettings").is_dir()
        });
        let (workspace_diff_available, workspace_diff) = match valid_workspace.as_deref() {
            Some(ws) => match store.diff_against_workspace(point_id, ws) {
                Ok(entries) => (
                    true,
                    entries
                        .into_iter()
                        .map(|e| LocalHistoryDiffEntry {
                            path: e.path,
                            change: e.change,
                        })
                        .collect(),
                ),
                Err(_) => (false, Vec::new()),
            },
            None => (false, Vec::new()),
        };
        let (workspace_dependency_status, workspace_dependency_notes) =
            match valid_workspace.as_deref() {
                None => (
                    "unverified".into(),
                    vec!["現在の作業フォルダを確認できません。".into()],
                ),
                Some(root) => inspect_dependency_notes(|relative| {
                    let file = root.join(relative);
                    for p in [
                        root.join("Packages"),
                        file.parent().unwrap().to_path_buf(),
                        file.clone(),
                    ] {
                        match fs::symlink_metadata(&p) {
                            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                            Ok(m)
                                if !is_link_or_reparse(&p).map_err(|_| ())?
                                    && m.len() <= 2 * 1024 * 1024 =>
                            {
                                ()
                            }
                            _ => return Err(()),
                        }
                    }
                    fs::read_to_string(file).map(Some).map_err(|_| ())
                }),
            };
        let destination_free_bytes = disk_free_bytes(destination);

        let view = LocalHistoryExportPlanView {
            vpm_notice: String::new(),
            export_id: plan.export_id.clone(),
            store_path: validated.to_string_lossy().into_owned(),
            point_id: plan.point_id.clone(),
            destination: strip_win_verbatim(plan.destination.clone())
                .to_string_lossy()
                .into_owned(),
            required_bytes: plan.required_bytes,
            missing_count: plan.missing.len(),
            restore_scope: RESTORE_SCOPE_LABEL,
            excluded_items: EXCLUDED_ITEMS.iter().map(|s| (*s).to_string()).collect(),
            destination_free_bytes,
            workspace_diff_available,
            workspace_diff,
            dependency_status,
            dependency_notes,
            workspace_dependency_status,
            workspace_dependency_notes,
        };
        let confirmed = ConfirmedExportPlan {
            export_id: plan.export_id.clone(),
            store_path: validated,
            point_id: plan.point_id.clone(),
            destination: strip_win_verbatim(plan.destination.clone()),
            required_bytes: plan.required_bytes,
            missing_count: plan.missing.len(),
            plan,
        };
        Ok((view, confirmed))
    }

    #[cfg(test)]
    pub(super) fn export_confirmed_plan_in_store(
        history_root: &Path,
        git_exe: PathBuf,
        confirmed: ConfirmedExportPlan,
        cancel_flag: Option<Arc<AtomicBool>>,
        progress: Option<libmanor_history::ProgressCallback>,
    ) -> Result<LocalHistoryExportPlanView, String> {
        export_confirmed_plan_in_roots(
            &[history_root.to_path_buf()],
            git_exe,
            confirmed,
            cancel_flag,
            progress,
        )
    }

    pub(super) fn export_confirmed_plan_in_roots(
        allowed_roots: &[PathBuf],
        git_exe: PathBuf,
        confirmed: ConfirmedExportPlan,
        cancel_flag: Option<Arc<AtomicBool>>,
        progress: Option<libmanor_history::ProgressCallback>,
    ) -> Result<LocalHistoryExportPlanView, String> {
        if confirmed.missing_count > 0 {
            return Err(
                "復元に必要な原本に不足・破損があるため復元できません。健全な時点を選んでください"
                    .to_string(),
            );
        }
        let validated = validate_store_path_in_roots(allowed_roots, &confirmed.store_path)?;
        let mut store = Store::open(
            &validated,
            base_open_options(git_exe, cancel_flag, progress),
        )
        .map_err(format_engine_error)?;
        store.export(&confirmed.plan).map_err(format_engine_error)?;
        Ok(LocalHistoryExportPlanView {
            vpm_notice: String::new(),
            export_id: confirmed.export_id,
            store_path: validated.to_string_lossy().into_owned(),
            point_id: confirmed.point_id,
            destination: confirmed.destination.to_string_lossy().into_owned(),
            required_bytes: confirmed.required_bytes,
            missing_count: 0,
            restore_scope: RESTORE_SCOPE_LABEL,
            excluded_items: EXCLUDED_ITEMS.iter().map(|s| (*s).to_string()).collect(),
            destination_free_bytes: disk_free_bytes(&confirmed.destination),
            workspace_diff_available: false,
            workspace_diff: Vec::new(),
            dependency_status: "unverified".to_string(),
            dependency_notes: Vec::new(),
            workspace_dependency_status: "unverified".into(),
            workspace_dependency_notes: Vec::new(),
        })
    }

    pub(super) fn resume_export_in_roots(
        allowed_roots: &[PathBuf],
        git_exe: PathBuf,
        store_path: &Path,
        export_id: &str,
        cancel_flag: Arc<AtomicBool>,
        progress: libmanor_history::ProgressCallback,
    ) -> Result<PathBuf, String> {
        let validated = validate_store_path_in_roots(allowed_roots, store_path)?;
        let mut store = Store::open(
            &validated,
            base_open_options(git_exe, Some(cancel_flag), Some(progress)),
        )
        .map_err(format_engine_error)?;
        let dest = store
            .list_incomplete_exports()
            .map_err(format_engine_error)?
            .into_iter()
            .find(|p| p.export_id == export_id)
            .ok_or("再開する復元先を確認できません")?
            .destination;
        store
            .resume_export(export_id)
            .map_err(format_engine_error)?;
        Ok(dest)
    }

    #[cfg(test)]
    pub(super) fn cancel_export_in_store(
        history_root: &Path,
        git_exe: PathBuf,
        store_path: &Path,
        export_id: &str,
    ) -> Result<(), String> {
        cancel_export_in_roots(
            &[history_root.to_path_buf()],
            git_exe,
            store_path,
            export_id,
        )
    }

    pub(super) fn cancel_export_in_roots(
        allowed_roots: &[PathBuf],
        git_exe: PathBuf,
        store_path: &Path,
        export_id: &str,
    ) -> Result<(), String> {
        let validated = validate_store_path_in_roots(allowed_roots, store_path)?;
        let mut store = Store::open(&validated, base_open_options(git_exe, None, None))
            .map_err(format_engine_error)?;
        store.cancel_export(export_id).map_err(format_engine_error)
    }

    pub(super) const NON_GUARANTEED_PATHS: [&str; 4] = [
        "LibManor の「Unity で開く」ボタンからの直接起動（Unity 拡張の取り込みキューを経由しない経路）",
        "エクスプローラー等から .unitypackage を直接ダブルクリックして開く操作",
        "VCC / ALCOM など外部ツールからの VPM パッケージ追加・更新",
        "Unity 拡張が未導入・未接続の状態で Unity を開いたまま行った変更（Unity 終了後に自動記録されます）",
    ];

    const STORE_CHANGED: &str = "保存先が見つからないか、別の履歴に入れ替わっています。保存を停止しました。元の保存先を確認してください。";
    fn store_binding(path: &Path) -> Result<StoreBinding, String> {
        #[derive(Deserialize)]
        struct Identity {
            store_id: String,
        }
        if is_link_or_reparse(path)? || is_link_or_reparse(&path.join("store.json"))? {
            return Err(STORE_CHANGED.into());
        }
        let id: Identity = fs::read(path.join("store.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .ok_or(STORE_CHANGED)?;
        if id.store_id.is_empty() {
            return Err(STORE_CHANGED.into());
        }
        Ok(StoreBinding {
            store_id: id.store_id,
            directory_id: read_dir_file_id(path).ok_or(STORE_CHANGED)?,
        })
    }

    fn check_binding(rec: &TrackedProjectRecord) -> Result<(), String> {
        let sp = Path::new(rec.store_path.as_deref().ok_or(STORE_CHANGED)?);
        let binding = rec.store_binding.as_ref().ok_or(STORE_CHANGED)?;
        if *binding != store_binding(sp)? {
            return Err(STORE_CHANGED.into());
        }
        Ok(())
    }

    pub(super) fn check_registered_store(data: &Path, store: &Path) -> Result<(), String> {
        let reg = ProjectRegistry::load(data)?;
        let key = path_norm_key(&store.to_string_lossy());
        for record in reg
            .projects
            .iter()
            .filter(|r| r.store_path.as_deref().map(path_norm_key).as_ref() == Some(&key))
        {
            if record.store_binding.is_some() {
                check_binding(record)?;
            }
        }
        Ok(())
    }

    fn ensure_unique(
        reg: &ProjectRegistry,
        except: Option<&str>,
        project: &Path,
        store: &Path,
        binding: Option<&StoreBinding>,
    ) -> Result<(), String> {
        let key = path_norm_key(&project.to_string_lossy());
        let file_id =
            read_dir_file_id(project).ok_or("プロジェクトのフォルダを識別できません。")?;
        for other in &reg.projects {
            if Some(other.tracking_id.as_str()) == except {
                continue;
            }
            if path_norm_key(&other.project_path) == key
                || other.fingerprint.dir_file_id.as_ref() == Some(&file_id)
                || read_dir_file_id(Path::new(&other.project_path)).as_ref() == Some(&file_id)
                || other
                    .store_path
                    .as_deref()
                    .is_some_and(|s| path_norm_key(s) == path_norm_key(&store.to_string_lossy()))
                || binding.is_some_and(|b| {
                    other.store_binding.as_ref().is_some_and(|o| {
                        o.store_id == b.store_id || o.directory_id == b.directory_id
                    }) || other.store_path.as_deref().is_some_and(|s| {
                        store_binding(Path::new(s)).is_ok_and(|v| v.store_id == b.store_id)
                    })
                })
            {
                return Err("このプロジェクトまたは保存先は別の登録で使用中です。重複した追跡は開始できません。".into());
            }
        }
        Ok(())
    }

    pub(super) fn check_capture_target(
        rec: &TrackedProjectRecord,
        project: &Path,
    ) -> Result<(), String> {
        if rec.state != ProjectTrackingState::Active
            || !project.is_dir()
            || rec.fingerprint.dir_file_id.is_none()
            || rec.fingerprint.dir_file_id != read_dir_file_id(project)
            || path_norm_key(&rec.project_path) != path_norm_key(&project.to_string_lossy())
            || !rec.fingerprint.matches(&compute_fingerprint(project))
        {
            return Err(
                "プロジェクトの追跡状態またはフォルダが変更されました。保存を停止しました。".into(),
            );
        }
        check_binding(rec)
    }

    // Explicit user action only. Existing bindings are not credentials to resume.
    pub(super) fn repair_tracking(
        data: &Path,
        roots: &[PathBuf],
        git: &Path,
    ) -> Result<String, String> {
        let repair_projects = requires_repair(ProjectRegistry::load(data))?;
        let repair_ledger = requires_repair(ImportLedger::load(data))?;
        if !repair_projects && !repair_ledger {
            return Err("修復が必要な履歴設定はありません。".into());
        }
        let mut count = 0;
        let mut skipped = 0;
        let mut unknown = 0;
        if repair_projects {
            let mut reg = ProjectRegistry::repair_candidate(data)?;
            for rec in &mut reg.projects {
                rec.state = ProjectTrackingState::NeedsRelink;
                rec.pending_op_id = None;
                rec.pending_relink = false;
                rec.unity_was_running = false;
                rec.last_error = None;
                rec.needs_relink_reason = Some(
                    "控えから復旧しました。プロジェクトと保存先を確認し、再紐付けしてください。"
                        .into(),
                );
            }
            let found = list_stores_in_roots(roots, git.to_owned())?;
            skipped = found.unreadable_stores.len();
            for store in found.stores {
                if reg.projects.iter().any(|p| {
                    p.store_path
                        .as_deref()
                        .is_some_and(|sp| path_norm_key(sp) == path_norm_key(&store.store_path))
                }) {
                    continue;
                }
                let Some(path) = store.source_path else {
                    skipped += 1;
                    continue;
                };
                let sp = Path::new(&store.store_path);
                let input = Path::new(&path);
                let Ok(binding) = store_binding(sp) else {
                    skipped += 1;
                    continue;
                };
                if binding.store_id != store.store_id
                    || !input.is_absolute()
                    || has_parent_traversal(input)
                    || ensure_unique(&reg, None, input, sp, Some(&binding)).is_err()
                {
                    skipped += 1;
                    continue;
                }
                reg.projects.push(TrackedProjectRecord {
                    tracking_id: format!("proj_{}", generate_hex_id(6)?),
                    fingerprint: compute_fingerprint(input),
                    project_path: path,
                    display_name: store.display_name,
                    store_path: Some(store.store_path),
                    store_binding: Some(binding),
                    custom_history_root: None,
                    state: ProjectTrackingState::NeedsRelink,
                    pending_op_id: None,
                    pending_relink: false,
                    needs_relink_reason: Some("履歴から見つかった候補です。元のプロジェクトを確認し、再紐付けしてください。".into()),
                    unity_was_running: false,
                session_backup_id: None,
                backup_recovery_pending: false,
                backup_recovery_id: None,
                backup: Default::default(),
                    last_captured_at: None,
                    last_reason: None,
                    last_error: None,
                });
            }
            count = reg.projects.len();
            if count == 0 {
                return Err("[履歴修復] 追跡先を特定できません。設定の「Unity」から独立救出を行い、元の保存先や控えを確認してください。".into());
            }
            reg.save(data)?;
        }
        if repair_ledger {
            let mut ledger = ImportLedger::repair_candidate(data)?;
            for item in &mut ledger.entries {
                if matches!(item.phase.as_str(), "planned" | "started") {
                    item.phase = "unknown".into();
                    item.acknowledged = false;
                    unknown += 1;
                }
            }
            ledger.save(data)?;
        }
        Ok(format!(
            "履歴設定を修復しました。再紐付け待ち {count} 件、登録できない候補 {skipped} 件、確認が必要な導入 {unknown} 件。控えにない導入結果は不明です。再投入は行いません。"
        ))
    }

    fn confirm_relink(store_path: &Path, git: &Path, project: &Path) -> Result<(), String> {
        validate_unity_project_root_with_options(project, true)?;
        let mut store = Store::open(store_path, base_open_options(git.to_owned(), None, None))
            .map_err(format_engine_error)?;
        store
            .register_input_root(project)
            .map_err(format_engine_error)
    }

    // Live completion and restart use the same persisted intent and publication
    // identity. If registration fails, keep Initializing for a subsequent retry.
    fn finish_initial(
        rec: &mut TrackedProjectRecord,
        git: &Path,
        operation: &str,
        captured_at: String,
    ) -> Result<(), String> {
        if rec.state != ProjectTrackingState::Initializing
            || rec.pending_op_id.as_deref() != Some(operation)
        {
            return Err("初回保存の操作が一致しません。".into());
        }
        check_binding(rec)?;
        let proj = Path::new(&rec.project_path);
        if validate_unity_project_root_with_options(proj, true).is_err()
            || !rec.fingerprint.matches(&compute_fingerprint(proj))
        {
            rec.state = ProjectTrackingState::NeedsRelink;
            rec.needs_relink_reason =
                Some("初回保存後にプロジェクトが移動または変更されました。".into());
        } else {
            if rec.pending_relink {
                let sp = rec
                    .store_path
                    .as_deref()
                    .ok_or("再紐付けする保存先がありません")?;
                confirm_relink(Path::new(sp), git, proj)?;
            }
            rec.state = ProjectTrackingState::Active;
            rec.needs_relink_reason = None;
        }
        rec.last_captured_at = Some(captured_at);
        rec.last_reason = Some("initial".into());
        rec.pending_op_id = None;
        rec.pending_relink = false;
        rec.last_error = None;
        Ok(())
    }

    /// 追跡レジストリと実フォルダの同一性・`Initializing` の再起動後照合を行う。
    pub(super) fn reconcile_registry(
        data_dir: &Path,
        git_exe: Option<&Path>,
    ) -> Result<ProjectRegistry, String> {
        let mut reg = ProjectRegistry::load(data_dir)?;
        let mut changed = false;
        for rec in &mut reg.projects {
            let proj = PathBuf::from(&rec.project_path);
            if rec.state != ProjectTrackingState::NeedsRelink && check_binding(rec).is_err() {
                if rec.state == ProjectTrackingState::Initializing && rec.store_binding.is_none() {
                    continue;
                }
                rec.state = ProjectTrackingState::NeedsRelink;
                rec.needs_relink_reason = Some(if rec.store_binding.is_none() {
                    "旧版の登録です。プロジェクトと履歴の保存先を確認し、再紐付けしてください。"
                        .into()
                } else {
                    STORE_CHANGED.into()
                });
                changed = true;
                continue;
            }
            match rec.state {
                ProjectTrackingState::Initializing => {
                    let (Some(sp), Some(git), Some(op)) = (
                        rec.store_path.as_deref(),
                        git_exe,
                        rec.pending_op_id.as_deref(),
                    ) else {
                        continue;
                    };
                    let opts = base_open_options(git.to_path_buf(), None, None);
                    let Ok(mut store) = Store::open(Path::new(sp), opts) else {
                        continue;
                    };
                    if store.recover_pending_for_listing().is_err() {
                        continue;
                    }
                    let Some(point) = store
                        .list_unverified()
                        .map_err(format_engine_error)?
                        .into_iter()
                        .find(|p| p.op_id == op && p.reason == "initial")
                    else {
                        continue;
                    };
                    if let Err(err) = finish_initial(rec, git, &point.op_id, point.captured_at) {
                        if rec.last_error.as_ref() == Some(&err) {
                            continue;
                        }
                        rec.last_error = Some(err);
                    }
                    changed = true;
                }
                ProjectTrackingState::Active | ProjectTrackingState::Paused => {
                    let valid_dir = proj.is_dir()
                        && proj.join("Assets").is_dir()
                        && proj.join("ProjectSettings").is_dir()
                        && !is_link_or_reparse(&proj).unwrap_or(true);
                    if !valid_dir {
                        rec.state = ProjectTrackingState::NeedsRelink;
                        rec.needs_relink_reason = Some(
                            "プロジェクトフォルダが見つからないか、移動されたため自動記録を保留しました。旧履歴への再紐付け、または別フォルダへの救出を選べます。"
                                .to_string(),
                        );
                        changed = true;
                    } else {
                        let current_fp = compute_fingerprint(&proj);
                        if !rec.fingerprint.matches(&current_fp) {
                            rec.state = ProjectTrackingState::NeedsRelink;
                            rec.needs_relink_reason = Some(
                                "同じ場所に別のプロジェクトが配置された可能性があるため、旧履歴への混入を防ぐため自動記録を保留しました。再紐付け・新しい履歴として開始・旧履歴の救出を選べます。"
                                    .to_string(),
                            );
                            changed = true;
                        }
                    }
                }
                ProjectTrackingState::NeedsRelink => {}
            }
        }
        if changed {
            reg.save(data_dir)?;
        }
        Ok(reg)
    }

    pub(super) fn preview_init_for_project(
        git_exe: &Path,
        allowed_roots: &[PathBuf],
        default_root: &Path,
        project_path: &Path,
        custom_root: Option<&Path>,
        unity_bridge_enabled: bool,
        project_sync_conflict: Option<String>,
    ) -> Result<LocalHistoryInitPreview, String> {
        validate_unity_project_root_with_options(project_path, true)?;
        let chosen_root = custom_root
            .map(Path::to_path_buf)
            .unwrap_or_else(|| default_root.to_path_buf());
        if paths_overlap(project_path, &chosen_root)? {
            return Err(
                "対象プロジェクトと履歴保存領域が重なっているため保存先にできません".to_string(),
            );
        }
        let unity_running = unity_lock_state(project_path) == UnityLockState::Locked;
        let has_git_dir = fs::symlink_metadata(project_path.join(".git")).is_ok();
        let unexpanded_lfs_error = check_unexpanded_git_lfs(project_path, git_exe).err();
        let (estimated_bytes, estimated_files) = estimate_unity_scope(project_path);
        let destination_free_bytes = disk_free_bytes(&chosen_root);

        let target_norm = path_norm_key(&project_path.to_string_lossy());
        let mut existing_store_path = None;
        'outer: for root in allowed_roots {
            let Ok(rd) = fs::read_dir(root) else {
                continue;
            };
            for entry in rd.flatten() {
                let p = entry.path();
                if !p.is_dir() || !p.join("store.json").is_file() {
                    continue;
                }
                if let Some(src) = read_store_source_path(&p) {
                    if path_norm_key(&src) == target_norm {
                        existing_store_path =
                            Some(strip_win_verbatim(p).to_string_lossy().into_owned());
                        break 'outer;
                    }
                }
            }
        }

        let display_name = project_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "Unity プロジェクト".to_string());

        Ok(LocalHistoryInitPreview {
            project_path: strip_win_verbatim(project_path.to_path_buf())
                .to_string_lossy()
                .into_owned(),
            display_name,
            target_folders: UNITY_SCOPE.iter().map(|s| (*s).to_string()).collect(),
            excluded_items: EXCLUDED_ITEMS.iter().map(|s| (*s).to_string()).collect(),
            history_root: strip_win_verbatim(chosen_root)
                .to_string_lossy()
                .into_owned(),
            estimated_bytes,
            estimated_files,
            destination_free_bytes,
            unity_running,
            unity_bridge_enabled,
            has_git_dir,
            project_sync_conflict,
            unexpanded_lfs_error,
            existing_store_path,
            non_guaranteed_paths: NON_GUARANTEED_PATHS
                .iter()
                .map(|s| (*s).to_string())
                .collect(),
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn start_project_in_root(
        registry_lock: &Mutex<()>,
        data_dir: &Path,
        default_root: &Path,
        allowed_roots: &[PathBuf],
        git_exe: PathBuf,
        project_path: &Path,
        display_name: Option<&str>,
        custom_root: Option<&Path>,
        mode: &str,
        relink_store_path: Option<&Path>,
        project_sync_conflict: Option<&str>,
        cancel_flag: Option<Arc<AtomicBool>>,
        progress: Option<libmanor_history::ProgressCallback>,
    ) -> Result<LocalHistoryStartResult, String> {
        validate_unity_project_root_with_options(project_path, false)?;
        if let Some(conflict) = project_sync_conflict {
            return Err(conflict.to_string());
        }
        let chosen_root = match custom_root {
            Some(cr) => {
                if cr.as_os_str().is_empty() || !cr.is_absolute() || has_parent_traversal(cr) {
                    return Err("保存先フォルダは絶対パスで指定してください".to_string());
                }
                if is_link_or_reparse(cr)? {
                    return Err("保存先フォルダは実体フォルダである必要があります".to_string());
                }
                cr.to_path_buf()
            }
            None => default_root.to_path_buf(),
        };
        if paths_overlap(project_path, &chosen_root)? {
            return Err(
                "対象プロジェクトと履歴保存領域が重なっているため開始できません".to_string(),
            );
        }

        let clean_project = strip_win_verbatim(project_path.to_path_buf());
        let proj_str = clean_project.to_string_lossy().into_owned();
        let proj_key = path_norm_key(&proj_str);
        let fp = compute_fingerprint(&clean_project);
        let resolved_name = display_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| {
                clean_project
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
            })
            .unwrap_or_else(|| "Unity プロジェクト".to_string());

        let (tracking_id, store_dir, hist_root_for_capture) = if mode == "relink" {
            let sp = relink_store_path
                .ok_or_else(|| "再紐付けする旧履歴ストアが指定されていません".to_string())?;
            let validated_sp = validate_store_path_in_roots(allowed_roots, sp)?;
            let parent_root = validated_sp
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(|| chosen_root.clone());
            let tid = format!("proj_{}", generate_hex_id(6)?);
            (tid, validated_sp, parent_root)
        } else {
            let tid = format!("proj_{}", generate_hex_id(6)?);
            let sd = chosen_root.join(&tid);
            (tid, sd, chosen_root.clone())
        };

        let op_id = generate_hex_id(16)?;
        let guard = unpoisoned(registry_lock);
        let mut reg = ProjectRegistry::load(data_dir)?;
        let existed_before = reg.find_by_path(&proj_key).cloned();
        if !matches!(mode, "new" | "relink") {
            return Err("開始方法を確認してください。".into());
        }
        if existed_before.as_ref().is_some_and(|p| {
            matches!(
                p.state,
                ProjectTrackingState::Active | ProjectTrackingState::Paused
            )
        }) {
            return Err("既に登録されたプロジェクトです。".into());
        }
        let binding = if mode == "relink" {
            Some(store_binding(&store_dir)?)
        } else {
            None
        };
        ensure_unique(
            &reg,
            existed_before.as_ref().map(|p| p.tracking_id.as_str()),
            &clean_project,
            &store_dir,
            binding.as_ref(),
        )?;
        if let Some(previous) = &existed_before {
            if previous
                .store_path
                .as_ref()
                .is_some_and(|p| path_norm_key(p) == path_norm_key(&store_dir.to_string_lossy()))
                && previous.store_binding.is_some()
            {
                check_binding(previous)?;
            }
        }
        let init_rec = TrackedProjectRecord {
            store_binding: binding,
            tracking_id: tracking_id.clone(),
            project_path: proj_str.clone(),
            display_name: resolved_name.clone(),
            fingerprint: fp,
            store_path: Some(
                strip_win_verbatim(store_dir.clone())
                    .to_string_lossy()
                    .into_owned(),
            ),
            custom_history_root: custom_root.map(|p| {
                strip_win_verbatim(p.to_path_buf())
                    .to_string_lossy()
                    .into_owned()
            }),
            state: ProjectTrackingState::Initializing,
            pending_op_id: Some(op_id.clone()),
            pending_relink: mode == "relink",
            needs_relink_reason: None,
            unity_was_running: false,
            session_backup_id: None,
            backup_recovery_pending: false,
            backup_recovery_id: None,
            backup: Default::default(),
            last_captured_at: None,
            last_reason: None,
            last_error: None,
        };
        if let Some(slot) = reg.find_by_path_mut(&proj_key) {
            *slot = init_rec.clone();
        } else {
            reg.projects.push(init_rec.clone());
        }
        reg.save(data_dir)?;

        drop(guard);
        let capture_res = capture_project_impl(
            Some((&op_id, registry_lock)),
            &hist_root_for_capture,
            Some(&store_dir),
            Some(data_dir),
            git_exe.clone(),
            &clean_project,
            Some(&resolved_name),
            CaptureReason::Initial,
            project_sync_conflict,
            cancel_flag,
            progress,
            None,
        );

        let _guard = unpoisoned(registry_lock);
        let mut reg_after = ProjectRegistry::load(data_dir)?;
        let slot = reg_after
            .find_by_id_mut(&tracking_id)
            .ok_or("初回保存中に追跡先が変更されました")?;
        if slot.state != ProjectTrackingState::Initializing
            || slot.pending_op_id.as_deref() != Some(&op_id)
        {
            if slot.state == ProjectTrackingState::Active
                && capture_res
                    .as_ref()
                    .is_ok_and(|c| c.published && c.op_id == op_id)
            {
                return Ok(LocalHistoryStartResult {
                    project: slot.clone(),
                    capture: capture_res?,
                });
            }
            return Err("初回保存の操作が切り替わったため、現在の設定を維持しました".into());
        }
        match capture_res {
            Ok(cap) if cap.published => {
                if let Err(err) = finish_initial(slot, &git_exe, &cap.op_id, utc_now_iso()) {
                    slot.last_error = Some(err.clone());
                    reg_after.save(data_dir)?;
                    return Err(format!(
                        "初回保存は完了しましたが、追跡設定を確定できません。再確認してください。{err}"
                    ));
                }
                let updated = slot.clone();
                reg_after.save(data_dir)?;
                Ok(LocalHistoryStartResult {
                    project: updated,
                    capture: cap,
                })
            }
            Ok(cap) => {
                // Uncertain or not published: keep `Initializing` (NEVER mark Active!) so user can recheck / change destination / cancel.
                if let Some(slot) = reg_after.find_by_id_mut(&tracking_id) {
                    slot.state = ProjectTrackingState::Initializing;
                    slot.pending_op_id = Some(op_id);
                    slot.last_error = cap.message.clone().or_else(|| {
                        Some("初回履歴の確定状態を確認できませんでした。再確認またはやり直しを行ってください。".to_string())
                    });
                    let updated = slot.clone();
                    reg_after.save(data_dir)?;
                    return Ok(LocalHistoryStartResult {
                        project: updated,
                        capture: cap,
                    });
                }
                Err("初回履歴の状態を保存できませんでした".to_string())
            }
            Err(err) => {
                // Roll back registry entry on clean failure so user stays cleanly untracked (or previous state) and can change root / retry / cancel.
                if let Some(prev) = existed_before {
                    if let Some(slot) = reg_after.find_by_id_mut(&tracking_id) {
                        *slot = prev;
                    }
                } else {
                    reg_after.projects.retain(|p| p.tracking_id != tracking_id);
                }
                reg_after.save(data_dir)?;
                Err(err)
            }
        }
    }

    pub(super) fn set_project_state_in_data_dir(
        relink_git: Option<&Path>,
        data_dir: &Path,
        tracking_id: &str,
        action: &str,
        new_path: Option<&Path>,
    ) -> Result<TrackedProjectRecord, String> {
        let mut reg = ProjectRegistry::load(data_dir)?;
        let idx = reg
            .projects
            .iter()
            .position(|p| p.tracking_id == tracking_id)
            .ok_or_else(|| "対象の履歴管理プロジェクトが見つかりません".to_string())?;

        match action {
            "pause" => {
                let rec = &mut reg.projects[idx];
                if rec.state != ProjectTrackingState::Active {
                    return Err("追跡状態を再確認してください。".into());
                }
                check_binding(rec)?;
                rec.state = ProjectTrackingState::Paused;
                rec.last_error = None;
                let out = rec.clone();
                reg.save(data_dir)?;
                Ok(out)
            }
            "resume" => {
                let rec = &mut reg.projects[idx];
                if rec.state != ProjectTrackingState::Paused {
                    return Err("追跡状態を再確認してください。".into());
                }
                check_binding(rec)?;
                let proj = PathBuf::from(&rec.project_path);
                let valid = proj.is_dir()
                    && proj.join("Assets").is_dir()
                    && proj.join("ProjectSettings").is_dir()
                    && !is_link_or_reparse(&proj).unwrap_or(true);
                if !valid {
                    rec.state = ProjectTrackingState::NeedsRelink;
                    rec.needs_relink_reason = Some(
                        "プロジェクトフォルダが見つからないため再開できません。移動先を再紐付けしてください。"
                            .to_string(),
                    );
                    reg.save(data_dir)?;
                    return Err("プロジェクトフォルダが見つからないため再開できません".to_string());
                }
                let fp = compute_fingerprint(&proj);
                if !rec.fingerprint.matches(&fp) {
                    rec.state = ProjectTrackingState::NeedsRelink;
                    rec.needs_relink_reason = Some(
                        "フォルダの内容が以前と異なるプロジェクトに入れ替わっている可能性があるため、自動記録を再開しませんでした。"
                            .to_string(),
                    );
                    reg.save(data_dir)?;
                    return Err(
                        "同じ場所に別プロジェクトが配置された可能性があるため、再紐付けまたは新規開始を選んでください"
                            .to_string(),
                    );
                }
                rec.state = ProjectTrackingState::Active;
                rec.needs_relink_reason = None;
                rec.last_error = None;
                let out = rec.clone();
                reg.save(data_dir)?;
                Ok(out)
            }
            "relink" => {
                let target = match new_path {
                    Some(p) => p.to_path_buf(),
                    None => PathBuf::from(&reg.projects[idx].project_path),
                };
                validate_unity_project_root_with_options(&target, true)?;
                let clean = strip_win_verbatim(target);
                let fp = compute_fingerprint(&clean);
                let sp = reg.projects[idx]
                    .store_path
                    .as_deref()
                    .ok_or("再紐付けする保存先がありません")?;
                let binding = store_binding(Path::new(sp))?;
                if reg.projects[idx].store_binding.is_some() {
                    check_binding(&reg.projects[idx])?;
                }
                ensure_unique(
                    &reg,
                    Some(tracking_id),
                    &clean,
                    Path::new(sp),
                    Some(&binding),
                )?;
                let git = relink_git.ok_or("再紐付け用の Git が見つかりません")?;
                confirm_relink(Path::new(sp), git, &clean)?;
                let rec = &mut reg.projects[idx];
                rec.pending_op_id = None;
                rec.pending_relink = false;
                rec.store_binding = Some(binding);
                rec.end_editor_session(false);
                rec.project_path = clean.to_string_lossy().into_owned();
                rec.fingerprint = fp;
                rec.state = ProjectTrackingState::Active;
                rec.needs_relink_reason = None;
                rec.last_error = None;
                let out = rec.clone();
                reg.save(data_dir)?;
                Ok(out)
            }
            "untrack" => {
                // NEVER delete history store files on disk! Only stop automatic tracking.
                let removed = reg.projects.remove(idx);
                reg.save(data_dir)?;
                Ok(removed)
            }
            _ => Err("未対応のプロジェクト状態操作です".to_string()),
        }
    }

    // Caller serializes the entire lookup/transition with registry_lock. IO
    // errors are retryable. A false result is a definitive ledger conflict.
    pub(super) fn apply_import_plan(
        data_dir: &Path,
        req: UnityHistoryImportPlanBody,
    ) -> Result<bool, String> {
        if req.package_names.len() != 1
            || req.package_names[0].trim().is_empty()
            || [
                &req.import_id,
                &req.project,
                &req.tracking_id,
                &req.before_point_id,
            ]
            .iter()
            .any(|s| s.trim().is_empty())
        {
            return Ok(false);
        }
        let key = path_norm_key(req.project.trim());
        let ledger = ImportLedger::load(data_dir)?;
        let existing = ledger.entries.iter().find(|e| e.import_id == req.import_id);
        if let Some(old) = existing {
            if old.tracking_id.as_deref() != Some(req.tracking_id.as_str())
                || path_norm_key(&old.project_path) != key
                || old.before_point_id != req.before_point_id
                || old.package_names != req.package_names
            {
                return Ok(false);
            }
            if req.not_submitted {
                return mark_import_phase_in_data_dir(data_dir, &req.import_id, "not_submitted");
            }
        }
        let reg = ProjectRegistry::load(data_dir)?;
        let Some(tracked) = reg.find_by_path(&key).filter(|p| {
            p.state == ProjectTrackingState::Active && p.tracking_id == req.tracking_id
        }) else {
            return Ok(false);
        };
        let Some(store) = tracked.store_path.as_ref() else {
            return Ok(false);
        };
        if tracked.store_binding.is_some()
            && check_capture_target(tracked, Path::new(req.project.trim())).is_err()
        {
            return Ok(false);
        }
        if let Some(old) = existing {
            return Ok(old.phase == "planned" && old.store_path == *store);
        }
        // A close can beat the initial POST across Domain Reload. In this
        // order only an active matching registration can create the record.
        let entry = record_import_plan_in_data_dir(
            data_dir,
            req.import_id,
            req.project.trim().into(),
            Some(req.tracking_id),
            store.clone(),
            req.before_point_id,
            req.package_names,
        )?;
        if req.not_submitted {
            mark_import_phase_in_data_dir(data_dir, &entry.import_id, "not_submitted")
        } else {
            Ok(entry.phase == "planned")
        }
    }

    pub(super) fn record_import_plan_in_data_dir(
        data_dir: &Path,
        import_id: String,
        project_path: String,
        tracking_id: Option<String>,
        store_path: String,
        before_point_id: String,
        package_names: Vec<String>,
    ) -> Result<ImportLedgerEntry, String> {
        let mut ledger = ImportLedger::load(data_dir)?;
        let entry = ImportLedgerEntry {
            import_id: import_id.clone(),
            project_path,
            tracking_id,
            store_path,
            before_point_id,
            package_names,
            phase: "planned".to_string(),
            updated_at: utc_now_iso(),
            acknowledged: false,
        };
        if let Some(existing) = ledger.entries.iter().find(|e| e.import_id == import_id) {
            if path_norm_key(&existing.project_path) == path_norm_key(&entry.project_path)
                && existing.tracking_id == entry.tracking_id
                && existing.store_path == entry.store_path
                && existing.before_point_id == entry.before_point_id
                && existing.package_names == entry.package_names
            {
                return Ok(existing.clone());
            }
            return Err("既に別の導入で使用された ID です".into());
        } else {
            ledger.entries.push(entry.clone());
        }
        ledger.save(data_dir)?;
        Ok(entry)
    }

    pub(super) fn mark_import_phase_in_data_dir(
        data_dir: &Path,
        import_id: &str,
        phase: &str,
    ) -> Result<bool, String> {
        if !matches!(
            phase,
            "started" | "completed" | "cancelled" | "failed" | "not_submitted"
        ) {
            return Err("不正な導入状態です".to_string());
        }
        let mut ledger = ImportLedger::load(data_dir)?;
        let Some(entry) = ledger.entries.iter_mut().find(|e| e.import_id == import_id) else {
            return Ok(false);
        };
        if entry.phase == phase {
            return Ok(true);
        }
        if phase == "not_submitted" && entry.phase != "planned" {
            return Ok(false);
        }
        if !matches!(entry.phase.as_str(), "planned" | "started") {
            return Ok(false);
        }
        entry.phase = phase.to_string();
        entry.updated_at = utc_now_iso();
        if matches!(phase, "completed" | "cancelled" | "not_submitted") {
            entry.acknowledged = true;
        }
        ledger.save(data_dir)?;
        Ok(true)
    }

    pub(super) fn ack_import_alert_in_data_dir(
        data_dir: &Path,
        import_id: &str,
    ) -> Result<bool, String> {
        let mut ledger = ImportLedger::load(data_dir)?;
        let Some(entry) = ledger.entries.iter_mut().find(|e| e.import_id == import_id) else {
            return Ok(false);
        };
        entry.acknowledged = true;
        entry.updated_at = utc_now_iso();
        ledger.save(data_dir)?;
        Ok(true)
    }

    pub(super) fn finish_auto_progress(
        slot: &Mutex<Option<ProgressGuard<AppHandle>>>,
        result: &Result<LocalHistoryCaptureResult, String>,
    ) {
        if let Some(pg) = unpoisoned(slot).take() {
            match result {
                Ok(r) if r.published => pg.done("履歴を保存しました"),
                Ok(_) => pg.fail("保存結果を確認してください"),
                Err(e) => pg.fail(e.clone()),
            }
        }
    }

    pub(super) fn make_tauri_progress(
        app: AppHandle,
        job: &str,
        label: &'static str,
    ) -> (
        Arc<Mutex<Option<ProgressGuard<AppHandle>>>>,
        libmanor_history::ProgressCallback,
    ) {
        let pg = ProgressGuard::new(app, job);
        let pg = if matches!(job, "local-history-verify" | "local-history-plan") {
            pg.background()
        } else {
            pg
        };
        pg.update(0, 0, format!("{label}を準備しています"));
        let guard = Arc::new(Mutex::new(Some(pg)));
        let g = guard.clone();
        let last = Mutex::new(("", Instant::now()));
        let cb: libmanor_history::ProgressCallback = Arc::new(move |u: ProgressUpdate| {
            let mut last = unpoisoned(&last);
            if last.0 == u.stage
                && u.current != u.total
                && last.1.elapsed() < Duration::from_millis(80)
            {
                return;
            }
            *last = (u.stage, Instant::now());
            let mut slot = g.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(ref mut pg) = *slot {
                let stage_jp = match u.stage {
                    "walk" => "ファイルを確認中",
                    "hash" => "変更内容を読み込み中",
                    "reread" => "保存前の整合を確認中",
                    "commit" => "履歴を記録中",
                    "publish" => "保存を確定中",
                    "export" => "別フォルダへ復元中",
                    "verify" => "ファイルを検証中",
                    "verify_large" => "大容量ファイルを検証中",
                    "workspace" => "現在の作業と比較中",
                    _ => label,
                };
                pg.update(
                    u.current.min(u32::MAX as u64) as u32,
                    u.total.min(u32::MAX as u64) as u32,
                    stage_jp,
                );
            }
        });
        (guard, cb)
    }
}

// ---------------------------------------------------------------------------
// Tauri commands (Normal mode — main WebView only, gated by local_history_enabled)
// ---------------------------------------------------------------------------

#[tauri::command(async)]
pub fn local_history_status(
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
) -> Result<LocalHistoryStatus, String> {
    let standalone = history.standalone_recovery.load(Ordering::SeqCst);
    let is_enabled = if standalone {
        false
    } else if let Some(state) = app.try_state::<AppState>() {
        let connection = database(&state)?;
        enabled(&connection)?
    } else {
        false
    };
    let root = resolve_history_root(&app, &history)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(LocalHistoryStatus {
        supported: supported(),
        enabled: is_enabled,
        history_root: root,
        standalone_recovery: standalone,
    })
}

#[tauri::command(async)]
pub fn local_history_set_enabled(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    enabled: bool,
) -> Result<LocalHistoryStatus, String> {
    require_main_view(&view)?;
    if enabled && !supported() {
        return Err(UNSUPPORTED_MSG.to_string());
    }
    let _order = unpoisoned(&history.toggle_lock);
    {
        let connection = database(&state)?;
        save_enabled(&connection, enabled)?;
    }
    if !enabled {
        history.cancel_all_and_bump_epoch();
    } else {
        history.epoch.fetch_add(1, Ordering::SeqCst);
        maybe_start_watcher(&app);
    }
    let root = resolve_history_root(&app, &history)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(LocalHistoryStatus {
        supported: supported(),
        enabled,
        history_root: root,
        standalone_recovery: false,
    })
}

#[tauri::command(async)]
pub async fn local_history_repair_registry(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
) -> Result<String, String> {
    require_main_view(&view)?;
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let dir = resolve_app_data_dir(&app, &history)?;
        let roots = allowed_history_roots(&app, &history)?;
        let git = engine::resolve_git_executable_strict(&app)?;
        let worker = app.clone();
        let result = blocking(move || {
            let h = worker.state::<LocalHistoryState>();
            let _guard = unpoisoned(&h.registry_lock);
            if !unpoisoned(&h.active_jobs).is_empty() {
                return Err("進行中の処理が完了してから修復してください。".into());
            }
            engine::repair_tracking(&dir, &roots, &git)
        })
        .await;
        let _ = app.emit(CHANGED_EVENT, ());
        result
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history);
        Err(UNSUPPORTED_MSG.to_owned())
    }
}

#[tauri::command(async)]
pub async fn local_history_tracked_projects(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
) -> Result<LocalHistoryTrackedReply, String> {
    require_main_view(&view)?;
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data_dir = resolve_app_data_dir(&app, &history)?;
        let git_exe = engine::resolve_git_executable_strict(&app).ok();
        let app_for_worker = app.clone();
        blocking(move || {
            let h = app_for_worker.state::<LocalHistoryState>();
            let _g = unpoisoned(&h.registry_lock);
            let reg = engine::reconcile_registry(&data_dir, git_exe.as_deref())?;
            let ledger = ImportLedger::load(&data_dir)?;
            drop(_g);
            if reg.has_active() {
                maybe_start_watcher(&app_for_worker);
            }
            Ok(LocalHistoryTrackedReply {
                projects: reg.projects,
                unresolved_imports: ledger.unresolved(),
            })
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_preview_init(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    project_path: String,
    custom_root: Option<String>,
) -> Result<LocalHistoryInitPreview, String> {
    require_main_view(&view)?;
    let unity_bridge_enabled = {
        let conn = database(&state)?;
        if !supported() {
            return Err(UNSUPPORTED_MSG.to_string());
        }
        if !enabled(&conn)? {
            return Err(DISABLED_MSG.to_string());
        }
        crate::unity_bridge::enabled(&conn).unwrap_or(false)
    };
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let default_root = resolve_history_root(&app, &history)?;
        let allowed_roots = allowed_history_roots(&app, &history)?;
        let proj = PathBuf::from(project_path.trim());
        let custom = custom_root
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let conflict = crate::project_sync::project_conflict_note(&app, &proj);
        let git = engine::resolve_git_executable_strict(&app)?;
        blocking(move || {
            engine::preview_init_for_project(
                &git,
                &allowed_roots,
                &default_root,
                &proj,
                custom.as_deref(),
                unity_bridge_enabled,
                conflict,
            )
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (
            &app,
            &history,
            &project_path,
            &custom_root,
            unity_bridge_enabled,
        );
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
pub async fn local_history_start_project(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    project_path: String,
    display_name: Option<String>,
    custom_root: Option<String>,
    mode: Option<String>,
    relink_store_path: Option<String>,
    job_key: Option<String>,
) -> Result<LocalHistoryStartResult, String> {
    require_main_view(&view)?;
    let epoch_before = {
        let _order = unpoisoned(&history.toggle_lock);
        let conn = database(&state)?;
        if !supported() {
            return Err(UNSUPPORTED_MSG.to_string());
        }
        if !enabled(&conn)? {
            return Err(DISABLED_MSG.to_string());
        }
        history.current_epoch()
    };
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data_dir = resolve_app_data_dir(&app, &history)?;
        let default_root = resolve_history_root(&app, &history)?;
        let allowed_roots = allowed_history_roots(&app, &history)?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        let proj = PathBuf::from(project_path.trim());
        let custom = custom_root
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let relink_sp = relink_store_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let mode_str = mode.unwrap_or_else(|| "new".to_string());
        let conflict = crate::project_sync::project_conflict_note(&app, &proj);
        let pid = engine::project_id_for_path(&proj)?;
        let key = job_key.unwrap_or_else(|| format!("start:{pid}"));
        let cancel_flag = history.register_job(key.clone());
        let lock = history.lock_for(relink_sp.as_deref().unwrap_or(&proj));
        let app_for_worker = app.clone();
        let (pg_holder, progress_cb) = engine::make_tauri_progress(
            app.clone(),
            "local-history-start",
            "初回ローカル履歴の作成",
        );

        let res = blocking(move || {
            let _store_guard = unpoisoned(&lock);
            let h = app_for_worker.state::<LocalHistoryState>();
            if h.current_epoch() != epoch_before || cancel_flag.load(Ordering::SeqCst) {
                return Err("ローカル履歴がオフにされたか、開始が取り消されました".to_string());
            }
            if let Some(st) = app_for_worker.try_state::<AppState>() {
                let conn = database(&st)?;
                if !enabled(&conn)? {
                    return Err(DISABLED_MSG.to_string());
                }
            }
            engine::start_project_in_root(
                &h.registry_lock,
                &data_dir,
                &default_root,
                &allowed_roots,
                git_exe,
                &proj,
                display_name.as_deref(),
                custom.as_deref(),
                &mode_str,
                relink_sp.as_deref(),
                conflict.as_deref(),
                Some(cancel_flag),
                Some(progress_cb),
            )
        })
        .await;

        history.finish_job(&key);
        if let Some(pg) = unpoisoned(&pg_holder).take() {
            match &res {
                Ok(r)
                    if r.capture.published
                        && matches!(
                            r.capture.publish_status,
                            "published" | "published_pending_post_process"
                        ) =>
                {
                    if r.project.state == ProjectTrackingState::Active {
                        pg.done("このプロジェクトの履歴記録を開始しました");
                    } else {
                        pg.done("初回の履歴は保存しました。自動記録は保留中です。フォルダを確認し、旧履歴に再紐付けしてください。");
                    }
                }
                Ok(_) => pg.fail("初回の保存結果を確認してください"),
                Err(msg) => pg.fail(msg.clone()),
            }
        }
        if let Ok(ref started) = res {
            if started.project.state == ProjectTrackingState::Active {
                maybe_start_watcher(&app);
            }
            let _ = app.emit(CHANGED_EVENT, ());
        }
        res
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (
            &app,
            &project_path,
            &display_name,
            &custom_root,
            &mode,
            &relink_store_path,
            &job_key,
            epoch_before,
        );
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_set_project_state(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    tracking_id: String,
    action: String,
    new_path: Option<String>,
) -> Result<TrackedProjectRecord, String> {
    require_main_view(&view)?;
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data_dir = resolve_app_data_dir(&app, &history)?;
        let np = new_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let app_for_worker = app.clone();
        let action_for_worker = action.clone();
        let res = blocking(move || {
            let h = app_for_worker.state::<LocalHistoryState>();
            let _g = unpoisoned(&h.registry_lock);
            if matches!(action_for_worker.as_str(), "pause" | "untrack" | "relink") {
                h.cancel_project_jobs(&tracking_id);
            }
            engine::set_project_state_in_data_dir(
                engine::resolve_git_executable_strict(&app_for_worker)
                    .ok()
                    .as_deref(),
                &data_dir,
                &tracking_id,
                &action_for_worker,
                np.as_deref(),
            )
        })
        .await;
        if let Ok(ref rec) = res {
            if rec.state == ProjectTrackingState::Active {
                maybe_start_watcher(&app);
            }
            let _ = app.emit(CHANGED_EVENT, ());
        }
        res
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &tracking_id, &action, &new_path);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_ack_import_alert(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    import_id: String,
) -> Result<bool, String> {
    require_main_view(&view)?;
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data_dir = resolve_app_data_dir(&app, &history)?;
        let app_for_worker = app.clone();
        let ok = blocking(move || {
            let h = app_for_worker.state::<LocalHistoryState>();
            let _g = unpoisoned(&h.registry_lock);
            engine::ack_import_alert_in_data_dir(&data_dir, &import_id)
        })
        .await?;
        let _ = app.emit(CHANGED_EVENT, ());
        Ok(ok)
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &import_id);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub fn local_history_cancel_job(
    view: tauri::Webview,
    history: State<'_, LocalHistoryState>,
    job_key: String,
) -> Result<bool, String> {
    require_recovery_view(&view)?;
    Ok(history.cancel_job(&job_key))
}

#[tauri::command(async)]
pub async fn local_history_stores(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    updates: tauri::ipc::Channel<(usize, usize, Option<LocalHistoryStoreSummary>)>,
) -> Result<LocalHistoryStoresReply, String> {
    require_main_view(&view)?;
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let roots = allowed_history_roots(&app, &history)?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        blocking(move || {
            engine::scan_stores(&roots, git_exe, |done, total, store| {
                let _ = updates.send((done, total, store.cloned()));
            })
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_capture(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    project_path: String,
    display_name: Option<String>,
    reason: Option<String>,
    job_key: Option<String>,
) -> Result<LocalHistoryCaptureResult, String> {
    require_main_view(&view)?;
    let epoch_before = {
        let _order = unpoisoned(&history.toggle_lock);
        let connection = database(&state)?;
        if !supported() {
            return Err(UNSUPPORTED_MSG.to_string());
        }
        if !enabled(&connection)? {
            return Err(DISABLED_MSG.to_string());
        }
        history.current_epoch()
    };
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data_dir = resolve_app_data_dir(&app, &history)?;
        let default_root = resolve_history_root(&app, &history)?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        let input = PathBuf::from(project_path.trim());
        engine::validate_unity_project_root(&input)?;
        let conflict = crate::project_sync::project_conflict_note(&app, &input);
        let norm_key = path_norm_key(&input.to_string_lossy());
        let (tracked, project_epoch) = {
            let _g = unpoisoned(&history.registry_lock);
            let reg = ProjectRegistry::load(&data_dir)?;
            let rec = reg.find_by_path(&norm_key).cloned();
            let version = rec.as_ref().map(|r| history.project_epoch(&r.tracking_id));
            (rec, version)
        };
        if tracked.is_none() {
            return Err("先にこのプロジェクトの履歴を開始してください。".into());
        }
        if let Some(ref rec) = tracked {
            if rec.state == ProjectTrackingState::NeedsRelink {
                return Err(
                    "このプロジェクトは再紐付け待ちのため保存できません。旧履歴への再紐付けまたは新しい履歴として開始を選んでください"
                        .to_string(),
                );
            }
            let fp = compute_fingerprint(&input);
            if !rec.fingerprint.matches(&fp) {
                let _g = unpoisoned(&history.registry_lock);
                let mut reg = ProjectRegistry::load(&data_dir)?;
                if let Some(m) = reg.find_by_id_mut(&rec.tracking_id) {
                    m.state = ProjectTrackingState::NeedsRelink;
                    m.needs_relink_reason = Some(
                        "同じ場所に別のプロジェクトが配置された可能性があるため、旧履歴への混入を防ぐため保存を止めました。"
                            .to_string(),
                    );
                    let _ = reg.save(&data_dir);
                }
                return Err(
                    "同じ場所に別のプロジェクトが配置された可能性があるため、旧履歴への混入を防ぐため保存を止めました"
                        .to_string(),
                );
            }
        }
        let store_override = tracked
            .as_ref()
            .and_then(|r| r.store_path.as_deref())
            .map(PathBuf::from);
        let hist_root = tracked
            .as_ref()
            .and_then(|r| r.custom_history_root.as_deref())
            .map(PathBuf::from)
            .or_else(|| {
                store_override
                    .as_deref()
                    .and_then(Path::parent)
                    .map(Path::to_path_buf)
            })
            .unwrap_or(default_root);
        let pid = engine::project_id_for_path(&input)?;
        let lock_key = store_override
            .clone()
            .unwrap_or_else(|| hist_root.join(&pid));
        let lock = history.lock_for(&lock_key);
        let key = job_key.unwrap_or_else(|| format!("capture:{pid}"));
        let cancel_flag = history.register_job(key.clone());
        let reason_str = reason.clone().unwrap_or_else(|| "manual".to_string());
        let parsed_reason = engine::parse_reason(reason.as_deref());
        let tracked_id = tracked.as_ref().map(|r| r.tracking_id.clone());
        let app_for_worker = app.clone();
        let data_dir_worker = data_dir.clone();
        let (pg_holder, progress_cb) =
            engine::make_tauri_progress(app.clone(), "local-history-capture", "ローカル履歴の保存");

        let res = blocking(move || {
            let _guard = unpoisoned(&lock);
            let h = app_for_worker.state::<LocalHistoryState>();
            if h.current_epoch() != epoch_before || cancel_flag.load(Ordering::SeqCst) {
                return Err("ローカル履歴がオフにされたか、保存が取り消されました".to_string());
            }
            if let Some(st) = app_for_worker.try_state::<AppState>() {
                let conn = database(&st)?;
                if !enabled(&conn)? {
                    return Err(DISABLED_MSG.to_string());
                }
            }
            if tracked_id.as_ref().map(|id| h.project_epoch(id)) != project_epoch {
                return Err("待機中にプロジェクトの追跡が変更されました".into());
            }
            {
                let _g = unpoisoned(&h.registry_lock);
                let current = ProjectRegistry::load(&data_dir_worker)?;
                let row = current
                    .find_by_path(&norm_key)
                    .ok_or("待機中に登録が解除されました。")?;
                if Some(&row.tracking_id) != tracked_id.as_ref()
                    || row.store_path.as_deref().map(Path::new) != store_override.as_deref()
                    || row.store_binding != tracked.as_ref().and_then(|r| r.store_binding.clone())
                {
                    return Err("待機中に保存先が変更されました。".into());
                }
                engine::check_capture_target(row, &input)?;
            }
            let cap = engine::capture_project_with_store(
                &hist_root,
                store_override.as_deref(),
                Some(&data_dir_worker),
                git_exe,
                &input,
                display_name.as_deref(),
                parsed_reason,
                conflict.as_deref(),
                Some(cancel_flag),
                Some(progress_cb),
                None,
            )?;
            if cap.published {
                if let Some(ref tid) = tracked_id {
                    let _g = unpoisoned(&h.registry_lock);
                    let mut reg = ProjectRegistry::load(&data_dir_worker)?;
                    if let Some(m) = reg.find_by_id_mut(tid) {
                        m.store_path = Some(cap.store_path.clone());
                        m.last_captured_at = Some(utc_now_iso());
                        m.last_reason = Some(reason_str);
                        m.last_error = None;
                        let _ = reg.save(&data_dir_worker);
                    }
                }
            }
            Ok(cap)
        })
        .await;

        history.finish_job(&key);
        if let Some(pg) = unpoisoned(&pg_holder).take() {
            match &res {
                Ok(r) if r.published => pg.done("ローカル履歴を保存しました"),
                Ok(_) => pg.fail("保存結果を確認してください"),
                Err(msg) => pg.fail(msg.clone()),
            }
        }
        if res.is_ok() {
            let _ = app.emit(CHANGED_EVENT, ());
        }
        res
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (
            &app,
            &project_path,
            &display_name,
            &reason,
            &job_key,
            epoch_before,
        );
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_points(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    verify: bool,
    updates: tauri::ipc::Channel<(usize, usize, LocalHistoryPointView)>,
) -> Result<LocalHistoryPointsReply, String> {
    require_main_view(&view)?;
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data = resolve_app_data_dir(&app, &history)?;
        let roots = allowed_history_roots(&app, &history)?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        let sp = PathBuf::from(store_path);
        let lock = history.lock_for(&sp);
        let progress = verify.then(|| {
            engine::make_tauri_progress(app.clone(), "local-history-verify", "履歴の検証")
        });
        let callback = progress.as_ref().map(|(_, cb)| cb.clone());
        let result = blocking(move || {
            let _guard = unpoisoned(&lock);
            engine::check_registered_store(&data, &sp)?;
            engine::scan_points(
                &roots,
                git_exe,
                &sp,
                verify,
                callback,
                |point, done, total| {
                    let _ = updates.send((done, total, point));
                },
            )
        })
        .await;
        if let Some((slot, _)) = progress {
            if let Some(pg) = unpoisoned(&slot).take() {
                match &result {
                    Ok(_) => pg.done("履歴の検証が完了しました"),
                    Err(e) => pg.fail(e.clone()),
                }
            }
        }
        result
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &store_path, verify);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_describe(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    point_id: String,
) -> Result<LocalHistoryPointView, String> {
    require_main_view(&view)?;
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let roots = allowed_history_roots(&app, &history)?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        let sp = PathBuf::from(store_path);
        let (slot, cb) =
            engine::make_tauri_progress(app.clone(), "local-history-verify", "履歴の検証");
        let result = blocking(move || {
            engine::describe_with_progress(&roots, git_exe, &sp, &point_id, Some(cb))
        })
        .await;
        if let Some(pg) = unpoisoned(&slot).take() {
            match &result {
                Ok(_) => pg.done("履歴の検証が完了しました"),
                Err(e) => pg.fail(e.clone()),
            }
        }
        result
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &store_path, &point_id);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_plan_export(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    point_id: String,
    destination: String,
) -> Result<LocalHistoryExportPlanView, String> {
    require_main_view(&view)?;
    ensure_enabled(&state)?;
    plan_export_common(false, &app, &history, store_path, point_id, destination).await
}

#[tauri::command(async)]
pub async fn local_history_export(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    point_id: String,
    destination: String,
    export_id: Option<String>,
    job_key: Option<String>,
) -> Result<LocalHistoryExportPlanView, String> {
    require_main_view(&view)?;
    ensure_enabled(&state)?;
    export_common(
        false,
        &app,
        &history,
        store_path,
        point_id,
        destination,
        export_id,
        job_key,
    )
    .await
}

#[tauri::command(async)]
pub async fn local_history_restore_targets(
    view: tauri::Webview,
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    store_path: String,
) -> Result<Vec<Value>, String> {
    require_recovery_view(&view)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data = resolve_app_data_dir(&app, &history)?;
        let roots = allowed_history_roots(&app, &history)?;
        blocking(move || {
            let store = engine::validate_store_path_in_roots(&roots, Path::new(&store_path))?;
            Ok(vpm::pending(&data, &store))
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (app, history, store_path);
        Err(UNSUPPORTED_MSG.into())
    }
}

#[tauri::command(async)]
pub async fn local_history_retry_registration(
    view: tauri::Webview,
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    export_id: String,
) -> Result<(), String> {
    require_recovery_view(&view)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data = resolve_app_data_dir(&app, &history)?;
        let roots = allowed_history_roots(&app, &history)?;
        blocking(move || {
            let store = engine::validate_store_path_in_roots(&roots, Path::new(&store_path))?;
            vpm::retry(&data, &store, &export_id)
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (app, history, store_path, export_id);
        Err(UNSUPPORTED_MSG.into())
    }
}

#[tauri::command(async)]
pub async fn local_history_restore_dependencies(
    app: AppHandle,
    view: tauri::Webview,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    export_id: String,
    confirmed: Option<Vec<String>>,
    editor_version: String,
) -> Result<Vec<String>, String> {
    require_main_view(&view)?;
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data = resolve_app_data_dir(&app, &history)?;
        blocking(move || {
            vpm::load(&data, &export_id, None)?.repair(&editor_version, confirmed, vpm::resolve)
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (app, history, export_id, confirmed, editor_version);
        Err(UNSUPPORTED_MSG.into())
    }
}

#[tauri::command(async)]
pub async fn local_history_resume_export(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    export_id: String,
    job_key: Option<String>,
) -> Result<String, String> {
    require_main_view(&view)?;
    ensure_enabled(&state)?;
    resume_export_common(false, &app, &history, store_path, export_id, job_key).await
}

#[tauri::command(async)]
pub async fn local_history_cancel_export(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    export_id: String,
) -> Result<(), String> {
    require_main_view(&view)?;
    ensure_enabled(&state)?;
    cancel_export_common(&app, &history, store_path, export_id).await
}

#[tauri::command(async)]
pub async fn local_history_dismiss_backup_recovery(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    tracking_id: String,
    backup_recovery_id: Option<String>,
) -> Result<(), String> {
    require_main_view(&view)?;
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data = resolve_app_data_dir(&app, &history)?;
        let worker = app.clone();
        blocking(move || {
            let h = worker.state::<LocalHistoryState>();
            let _g = unpoisoned(&h.registry_lock);
            let mut reg = ProjectRegistry::load(&data)?;
            let rec = reg
                .find_by_id_mut(&tracking_id)
                .ok_or("対象のプロジェクトが見つかりません。")?;
            if backup_recovery_id.is_some() && rec.backup_recovery_id != backup_recovery_id {
                return Err("復旧候補が更新されました。もう一度確認してください。".to_string());
            }
            rec.dismiss_backup_recovery();
            reg.save(&data)
        })
        .await?;
        let _ = app.emit(CHANGED_EVENT, ());
        Ok(())
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &tracking_id, &backup_recovery_id);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_promote_backup(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    point_id: String,
) -> Result<(), String> {
    require_main_view(&view)?;
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data = resolve_app_data_dir(&app, &history)?;
        let roots = allowed_history_roots(&app, &history)?;
        let git = engine::resolve_git_executable_strict(&app)?;
        let store = PathBuf::from(&store_path);
        let lock = history.lock_for(&store);
        let worker = app.clone();
        blocking(move || {
            let _guard = unpoisoned(&lock);
            let h = worker.state::<LocalHistoryState>();
            let _toggle = unpoisoned(&h.toggle_lock);
            ensure_enabled(&worker.state::<AppState>())?;
            let _registry = unpoisoned(&h.registry_lock);
            engine::check_registered_store(&data, &store)?;
            let mut reg = ProjectRegistry::load(&data)?;
            let key = path_norm_key(&store_path);
            let rec = reg
                .projects
                .iter_mut()
                .find(|r| {
                    r.store_path.as_deref().map(path_norm_key).as_ref() == Some(&key)
                        && matches!(
                            r.state,
                            ProjectTrackingState::Active | ProjectTrackingState::Paused
                        )
                })
                .ok_or("バックアップの保存先を再確認してください。")?;
            engine::promote_in_roots(&roots, git, &store, &point_id)?;
            // Promotion changes classification, never the order of edits.
            if rec.session_backup_id.as_deref() == Some(&point_id) {
                if rec.last_reason.as_deref() == Some("working_backup") {
                    rec.last_reason = Some("saved_backup".into());
                }
            }
            if rec.backup_recovery_id.as_deref() == Some(&point_id) {
                rec.dismiss_backup_recovery();
            }
            reg.save(&data).map_err(|_| {
                "履歴に残しましたが、プロジェクトの表示を更新できませんでした。".to_string()
            })
        })
        .await?;
        let _ = app.emit(CHANGED_EVENT, ());
        Ok(())
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &store_path, &point_id);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_protect(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    point_id: String,
    protected: bool,
) -> Result<LocalHistoryPointView, String> {
    require_main_view(&view)?;
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data = resolve_app_data_dir(&app, &history)?;
        let roots = allowed_history_roots(&app, &history)?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        let sp = PathBuf::from(store_path);
        let lock = history.lock_for(&sp);
        blocking(move || {
            let _guard = unpoisoned(&lock);
            engine::check_registered_store(&data, &sp)?;
            engine::protect_point_in_roots(&roots, git_exe, &sp, &point_id, protected)
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &store_path, &point_id, protected);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_logical_delete(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    point_id: String,
) -> Result<(), String> {
    require_main_view(&view)?;
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data = resolve_app_data_dir(&app, &history)?;
        let roots = allowed_history_roots(&app, &history)?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        let sp = PathBuf::from(store_path);
        let lock = history.lock_for(&sp);
        blocking(move || {
            let _guard = unpoisoned(&lock);
            engine::check_registered_store(&data, &sp)?;
            engine::logical_delete_point_in_roots(&roots, git_exe, &sp, &point_id)
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &store_path, &point_id);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_diff(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    from_point_id: String,
    to_point_id: String,
) -> Result<LocalHistoryDiffReply, String> {
    require_main_view(&view)?;
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let roots = allowed_history_roots(&app, &history)?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        let sp = PathBuf::from(store_path);
        let data_dir = resolve_app_data_dir(&app, &history)?;
        let index = crate::unity_index_jobs::index_path(&app).ok();
        blocking(move || {
            let state = app.state::<AppState>();
            let mut reply = engine::diff_points_in_roots(
                &roots,
                git_exe,
                &sp,
                &from_point_id,
                &to_point_id,
                index.as_deref().map(|p| (p, &*state)),
            )?;
            let ledger = ImportLedger::load(&data_dir)?;
            for entry in ledger.entries.iter().filter(|e| {
                e.phase == "completed"
                    && e.before_point_id == from_point_id
                    && path_norm_key(&e.store_path) == path_norm_key(&sp.to_string_lossy())
            }) {
                for name in &entry.package_names {
                    reply
                        .highlights
                        .insert(0, format!("Unity で導入完了を確認　{name}"));
                }
            }
            Ok(reply)
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &store_path, &from_point_id, &to_point_id);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_folder_size(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
) -> Result<HistoryFolderSize, String> {
    require_main_view(&view)?;
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let roots = allowed_history_roots(&app, &history)?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        let sp = PathBuf::from(store_path);
        blocking(move || {
            let path = engine::validate_store_path_in_roots(&roots, &sp)?;
            libmanor_history::Store::open(&path, engine::base_open_options(git_exe, None, None))
                .map_err(engine::format_engine_error)?;
            engine::folder_usage(&path)
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &store_path);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_project_size(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
) -> Result<Option<u64>, String> {
    require_main_view(&view)?;
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let roots = allowed_history_roots(&app, &history)?;
        let data_dir = resolve_app_data_dir(&app, &history)?;
        let sp = PathBuf::from(store_path);
        blocking(move || {
            let path = engine::validate_store_path_in_roots(&roots, &sp)?;
            Ok(engine::project_usage(&data_dir, &path))
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &store_path);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_reachability(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
) -> Result<LocalHistoryCapacityView, String> {
    require_main_view(&view)?;
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let roots = allowed_history_roots(&app, &history)?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        let sp = PathBuf::from(store_path);
        blocking(move || engine::reachability_in_roots(&roots, git_exe, &sp)).await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &store_path);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

// ---------------------------------------------------------------------------
// Authenticated Unity Editor Bridge Routes (/unity/history-*)
// Reuses 127.0.0.1:17321 Origin/HMAC/Bearer boundary; zero new ports or tokens.
// ---------------------------------------------------------------------------

#[cfg(all(windows, feature = "experimental-local-history"))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnityHistoryStatusBody {
    #[serde(default)]
    project: String,
    #[serde(default)]
    editor_session: String,
    #[serde(default)]
    backup_issue: String,
    #[serde(default)]
    issue_tracking_id: String,
    #[serde(default)]
    issue_revision: u64,
}

#[cfg(all(windows, feature = "experimental-local-history"))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnityHistoryBeginBody {
    project: String,
    #[serde(default)]
    editor_session: String,
    #[serde(default)]
    display_name: Option<String>,
    #[serde(default)]
    reason: Option<String>,
    generation: u64,
    #[serde(default)]
    material_snapshots: Option<Vec<MaterialSnapshot>>,
    #[serde(default)]
    snapshot_tracking_id: Option<String>,
}

#[cfg(all(windows, feature = "experimental-local-history"))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MaterialSnapshot {
    path: String,
    original_sha256: String,
    yaml: String,
}

// Transport remains compatible with the original material-only editor.
#[cfg(all(windows, feature = "experimental-local-history"))]
fn editor_yaml(path: &str, yaml: &str, working: bool) -> bool {
    let Some(body) = yaml.strip_prefix("%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!") else {
        return false;
    };
    if body.contains('\0') || body.contains('\r') {
        return false;
    }
    let path = path.to_ascii_lowercase();
    if path.ends_with(".mat") {
        return body.starts_with("21 &2100000\nMaterial:\n")
            && !body.contains("\n---")
            && body.contains("\n  m_Shader: ");
    }
    if !working {
        return false;
    }
    if path.ends_with(".unity") {
        return body.contains("\nOcclusionCullingSettings:\n")
            && body.contains("\nRenderSettings:\n");
    }
    path.ends_with(".prefab")
        && body.contains("\nGameObject:\n")
        && (body.contains("\nTransform:\n") || body.contains("\nRectTransform:\n"))
        && !body.contains("\nRenderSettings:\n")
}

// Never open a path supplied in this list. The engine matches each overlay to
// an existing regular file in the validated project walk and checks its digest.
#[cfg(all(windows, feature = "experimental-local-history"))]
fn editor_overlays(
    items: Vec<MaterialSnapshot>,
    reason: &str,
    requested_tracking: Option<&str>,
    active_tracking: &str,
) -> Result<Vec<libmanor_history::CaptureOverlay>, String> {
    let working = matches!(reason, "working_backup" | "saved_backup");
    let legacy = reason == "unsaved_material";
    if working || legacy {
        if requested_tracking != Some(active_tracking) {
            return Err("編集中のプロジェクトと履歴の追跡先が一致しません。".into());
        }
        if items.is_empty() && reason != "working_backup" {
            return Err("未保存の変更が見つかりません。".into());
        }
    } else if !items.is_empty() {
        return Err("この記録では未保存の変更を受け付けられません。".into());
    }
    let mut seen = std::collections::HashSet::new();
    let mut total = 0usize;
    let limit = if working {
        32 * 1024 * 1024
    } else {
        1024 * 1024
    };
    let mut out = Vec::new();
    if items.len() > 64 {
        return Err("未保存のファイルは一度に64件までです。".into());
    }
    for item in items {
        let path = &item.path;
        total += item.yaml.len();
        if !(path.starts_with("Assets/") || path.starts_with("Packages/"))
            || path.contains(['\\', ':', '\0'])
            || path
                .split('/')
                .any(|s| s.is_empty() || s == "." || s == ".." || s.eq_ignore_ascii_case(".git"))
            || !seen.insert(path.to_lowercase())
            || item.original_sha256.len() != 64
            || !item
                .original_sha256
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            || total > limit
            || !editor_yaml(path, &item.yaml, working)
        {
            return Err("未保存の変更の内容・形式・サイズを確認できません。".into());
        }
        out.push(libmanor_history::CaptureOverlay {
            rel: item.path,
            original_sha256: item.original_sha256,
            bytes: item.yaml.into_bytes(),
        });
    }
    Ok(out)
}

#[cfg(all(windows, feature = "experimental-local-history"))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnityHistoryPollBody {
    session_id: String,
}

#[cfg(all(windows, feature = "experimental-local-history"))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnityHistoryEndBody {
    session_id: String,
    generation: u64,
    ok: bool,
    #[serde(default)]
    reason: Option<String>,
}

#[cfg(all(windows, feature = "experimental-local-history"))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnityHistoryImportPlanBody {
    #[serde(default)]
    not_submitted: bool,
    tracking_id: String,
    import_id: String,
    project: String,
    before_point_id: String,
    #[serde(default)]
    package_names: Vec<String>,
}

#[cfg(all(windows, feature = "experimental-local-history"))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnityHistoryImportMarkBody {
    import_id: String,
    phase: String,
}

pub(crate) fn handle_unity_route(
    app: &AppHandle,
    route: crate::unity_bridge::Route,
    body: &str,
) -> Result<Value, (u16, String)> {
    use crate::unity_bridge::Route;
    let state = app
        .try_state::<AppState>()
        .ok_or_else(|| (503, "本体データベースが利用できません".to_string()))?;
    let history = app
        .try_state::<LocalHistoryState>()
        .ok_or_else(|| (503, "ローカル履歴の状態を初期化できません".to_string()))?;
    let is_on = {
        let conn = database(&state).map_err(|e| (500, e))?;
        enabled(&conn).map_err(|e| (500, e))?
    };

    if route == Route::HistoryStatus {
        #[cfg(all(windows, feature = "experimental-local-history"))]
        {
            if !supported() || !is_on {
                return Ok(json!({
                    "supported": supported(),
                    "enabled": false,
                    "projectState": "disabled",
                    "trackingId": Value::Null,
                }));
            }
            let req = serde_json::from_str::<UnityHistoryStatusBody>(body)
                .map_err(|_| (400, "プロジェクトを確認できません".to_owned()))?;
            let proj_trimmed = req.project.trim();
            if proj_trimmed.is_empty() {
                return Err((400, "プロジェクトが指定されていません".into()));
            }
            let data_dir = resolve_app_data_dir(app, &history).map_err(|e| (500, e))?;
            let norm_key = path_norm_key(proj_trimmed);
            let _g = unpoisoned(&history.registry_lock);
            ImportLedger::load(&data_dir).map_err(|e| (500, e))?;
            let mut reg = ProjectRegistry::load(&data_dir).map_err(|e| (500, e))?;
            if let Some(rec) = reg.find_by_path_mut(&norm_key) {
                if rec.state == ProjectTrackingState::Active {
                    if engine::check_capture_target(rec, Path::new(proj_trimmed)).is_err() {
                        rec.state = ProjectTrackingState::NeedsRelink;
                        rec.needs_relink_reason = Some(
                            "プロジェクトまたは保存先を確認できないため、自動記録を保留しました。"
                                .to_string(),
                        );
                        let tid = rec.tracking_id.clone();
                        let _ = reg.save(&data_dir);
                        let _ = app.emit(CHANGED_EVENT, ());
                        return Ok(json!({
                            "supported": true,
                            "enabled": true,
                            "projectState": "needs_relink",
                            "trackingId": tid,
                        }));
                    }
                }
                let mut changed = false;
                if rec.state == ProjectTrackingState::Active && !req.editor_session.is_empty() {
                    if req.editor_session.len() != 32
                        || !req.editor_session.bytes().all(|b| b.is_ascii_hexdigit())
                    {
                        return Err((400, "Unity セッションを確認できません。".into()));
                    }
                    if !req.backup_issue.is_empty() {
                        if req.issue_tracking_id == rec.tracking_id
                            && req.editor_session == rec.backup.editor_session
                        {
                            changed = rec.backup_problem(&req.backup_issue, req.issue_revision);
                        }
                    } else if engine::unity_lock_state(Path::new(proj_trimmed))
                        == engine::UnityLockState::Locked
                    {
                        changed = rec.start_editor_session(&req.editor_session);
                    }
                }
                let response = json!({
                    "supported": true,
                    "enabled": true,
                    "backupRevision": rec.backup.backup_revision,
                    "materialSnapshots": true,
                    "workingBackups": true,
                    "projectState": rec.state.as_str(),
                    "trackingId": rec.tracking_id,
                    "storePath": rec.store_path,
                });
                if changed {
                    reg.save(&data_dir).map_err(|e| (500, e))?;
                    if !req.backup_issue.is_empty() {
                        let _ = app.emit(CHANGED_EVENT, ());
                    }
                }
                return Ok(response);
            }
            return Ok(json!({
                "supported": true,
                "enabled": true,
                "projectState": "untracked",
                "trackingId": Value::Null,
            }));
        }
        #[cfg(not(all(windows, feature = "experimental-local-history")))]
        {
            let _ = body;
            return Ok(json!({
                "supported": false,
                "enabled": false,
                "projectState": "disabled",
                "trackingId": Value::Null,
            }));
        }
    }

    if !supported() {
        return Err((409, UNSUPPORTED_MSG.to_string()));
    }
    if !is_on {
        // No ledger mutation while disabled. Preserve the notification if the
        // switch changed after the editor checked history-status.
        if route == Route::HistoryImportPlan {
            return Ok(json!({"ok":false,"paused":true}));
        }
        return Err((409, DISABLED_MSG.to_string()));
    }

    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        match route {
            Route::HistoryBegin => {
                let req: UnityHistoryBeginBody = serde_json::from_str(body)
                    .map_err(|_| (400, "協調保存の要求を読めません".to_string()))?;
                let input = PathBuf::from(req.project.trim());
                engine::validate_unity_project_root_with_options(&input, true)
                    .map_err(|e| (409, e))?;
                let epoch_before = {
                    let _order = unpoisoned(&history.toggle_lock);
                    let conn = database(&state).map_err(|e| (500, e))?;
                    if !enabled(&conn).map_err(|e| (500, e))? {
                        return Err((409, DISABLED_MSG.to_string()));
                    }
                    history.current_epoch()
                };
                let data_dir = resolve_app_data_dir(app, &history).map_err(|e| (500, e))?;
                let default_root = resolve_history_root(app, &history).map_err(|e| (500, e))?;
                // Review #1: Require explicit per-project Active tracking AND matching fingerprint!
                let norm_key = path_norm_key(&input.to_string_lossy());
                let (tracked_rec, project_epoch) = {
                    let _g = unpoisoned(&history.registry_lock);
                    let mut reg = ProjectRegistry::load(&data_dir).map_err(|e| (500, e))?;
                    let Some(rec) = reg.find_by_path_mut(&norm_key) else {
                        return Err((
                            409,
                            "このプロジェクトではローカル履歴が開始されていません。LibManor のプロジェクト詳細から履歴を開始してください"
                                .to_string(),
                        ));
                    };
                    if rec.state != ProjectTrackingState::Active {
                        return Err((
                            409,
                            format!(
                                "このプロジェクトのローカル履歴は現在「{}」のため記録できません",
                                rec.state.as_str()
                            ),
                        ));
                    }
                    let fp = compute_fingerprint(&input);
                    if !rec.fingerprint.matches(&fp) {
                        rec.state = ProjectTrackingState::NeedsRelink;
                        rec.needs_relink_reason = Some(
                            "同じ場所に別プロジェクトが配置された可能性があるため、記録を保留しました。"
                                .to_string(),
                        );
                        let _ = reg.save(&data_dir);
                        let _ = app.emit(CHANGED_EVENT, ());
                        return Err((
                            409,
                            "同じ場所に別プロジェクトが配置された可能性があるため、旧履歴への混入を防ぐため記録を中止しました"
                                .to_string(),
                        ));
                    }
                    if !req.editor_session.is_empty()
                        && rec.backup.editor_session != req.editor_session
                    {
                        return Err((
                            409,
                            "Unity セッションが変更されました。再度確認してください。".into(),
                        ));
                    }
                    (rec.clone(), history.project_epoch(&rec.tracking_id))
                };
                if let Some(conflict) = crate::project_sync::project_conflict_note(app, &input) {
                    return Err((409, conflict));
                }

                let git_exe = engine::resolve_git_executable_strict(app).map_err(|e| (409, e))?;
                let store_override = tracked_rec.store_path.as_deref().map(PathBuf::from);
                let hist_root = tracked_rec
                    .custom_history_root
                    .as_deref()
                    .map(PathBuf::from)
                    .or_else(|| {
                        store_override
                            .as_deref()
                            .and_then(Path::parent)
                            .map(Path::to_path_buf)
                    })
                    .unwrap_or(default_root);
                let lock_key = store_override
                    .clone()
                    .unwrap_or_else(|| hist_root.join(&tracked_rec.tracking_id));
                let lock = history.lock_for(&lock_key);
                let reason_str = req.reason.unwrap_or_else(|| "manual".to_string());
                let materials = editor_overlays(
                    req.material_snapshots.unwrap_or_default(),
                    &reason_str,
                    req.snapshot_tracking_id.as_deref(),
                    &tracked_rec.tracking_id,
                )
                .map_err(|msg| (400, msg))?;
                let snapshot_count = materials.len();
                let parsed_reason = match reason_str.as_str() {
                    "working_backup" => libmanor_history::CaptureReason::WorkingBackup,
                    "saved_backup" => libmanor_history::CaptureReason::SavedBackup,
                    "unsaved_material" => libmanor_history::CaptureReason::UnsavedMaterial,
                    _ => engine::parse_reason(Some(&reason_str)),
                };

                let session_id = generate_hex_id(12).map_err(|e| (500, e))?;
                let job_key = format!("unity-coord:{session_id}");
                let cancel_flag = history.register_job(job_key.clone());
                let handle = Arc::new(CoordHandle {
                    tracking_id: tracked_rec.tracking_id.clone(),
                    cancelled: cancel_flag.clone(),
                    inner: Mutex::new(CoordSession {
                        start_generation: req.generation,
                        stage: CoordStage::Scanning,
                        end_reply: None,
                        updated_at: Instant::now(),
                    }),
                    cv: Condvar::new(),
                });
                {
                    let mut sessions = unpoisoned(&history.unity_sessions);
                    let now = Instant::now();
                    sessions.retain(|_, h| {
                        let s = unpoisoned(&h.inner);
                        matches!(s.stage, CoordStage::Scanning | CoordStage::AwaitingEnd)
                            || now.saturating_duration_since(s.updated_at) < UNITY_SESSION_TTL
                    });
                    sessions.insert(session_id.clone(), handle.clone());
                }

                let app_worker = app.clone();
                let handle_worker = handle.clone();
                let display_name = req
                    .display_name
                    .or_else(|| Some(tracked_rec.display_name.clone()));
                let tracking_id = tracked_rec.tracking_id.clone();
                std::thread::spawn(move || {
                    let _guard = unpoisoned(&lock);
                    let outcome = {
                        let h = app_worker.state::<LocalHistoryState>();
                        if h.current_epoch() != epoch_before || cancel_flag.load(Ordering::SeqCst) {
                            Err("ローカル履歴がオフにされたか、一時停止・取り消しされました"
                                .to_string())
                        } else {
                            // Re-check per-project Active state + fingerprint AFTER acquiring store lock!
                            let still_active = {
                                let _g = unpoisoned(&h.registry_lock);
                                let reg = ProjectRegistry::load(&data_dir);
                                reg.is_ok_and(|r| {
                                    h.project_epoch(&tracking_id) == project_epoch
                                        && r.projects.iter().any(|p| {
                                            p.tracking_id == tracking_id
                                                && p.backup.editor_session
                                                    == tracked_rec.backup.editor_session
                                                && p.project_path == tracked_rec.project_path
                                                && p.store_path == tracked_rec.store_path
                                                && p.state == ProjectTrackingState::Active
                                                && p.fingerprint
                                                    .matches(&compute_fingerprint(&input))
                                        })
                                })
                            };
                            if !still_active {
                                Err("このプロジェクトの履歴記録は一時停止または解除されたため、待機中の保存を中止しました".to_string())
                            } else {
                                let conflict_now =
                                    crate::project_sync::project_conflict_note(&app_worker, &input);
                                let mut coord = engine::UnityBridgeCoordinator::new(
                                    handle_worker.clone(),
                                    UNITY_COORD_TIMEOUT,
                                );
                                coord.materials = materials;
                                let (slot, cb) = engine::make_tauri_progress(
                                    app_worker.clone(),
                                    &format!(
                                        "{}:{}",
                                        if reason_str == "before_import" {
                                            "local-history-import"
                                        } else if reason_str == "working_backup" {
                                            "local-history-backup"
                                        } else {
                                            "local-history-unity-manual"
                                        },
                                        tracking_id
                                    ),
                                    if reason_str == "before_import" {
                                        "導入前の自動保存"
                                    } else if reason_str == "working_backup" {
                                        "作業中のバックアップ"
                                    } else if reason_str == "saved_backup" {
                                        "編集中の変更を履歴に記録"
                                    } else if snapshot_count != 0 {
                                        "未保存のマテリアルを履歴に記録"
                                    } else {
                                        "Unity からの手動保存"
                                    },
                                );
                                let result = engine::capture_project_with_store(
                                    &hist_root,
                                    store_override.as_deref(),
                                    Some(&data_dir),
                                    git_exe,
                                    &input,
                                    display_name.as_deref(),
                                    parsed_reason,
                                    conflict_now.as_deref(),
                                    Some(cancel_flag),
                                    Some(cb),
                                    Some(&mut coord),
                                );
                                engine::finish_auto_progress(&slot, &result);
                                result
                            }
                        }
                    };
                    let editor_edit = matches!(
                        reason_str.as_str(),
                        "working_backup" | "saved_backup" | "manual" | "unsaved_material"
                    );
                    let published = outcome.as_ref().ok().filter(|r| r.published);
                    if published.is_some() || editor_edit {
                        let h = app_worker.state::<LocalHistoryState>();
                        let _g = unpoisoned(&h.registry_lock);
                        if let Ok(mut reg) = ProjectRegistry::load(&data_dir) {
                            if let Some(m) = reg.find_by_id_mut(&tracking_id).filter(|m| {
                                m.state == ProjectTrackingState::Active
                                    && m.store_path == tracked_rec.store_path
                                    && m.project_path == tracked_rec.project_path
                                    && m.backup.editor_session == tracked_rec.backup.editor_session
                                    && h.project_epoch(&tracking_id) == project_epoch
                            }) {
                                let changed = if let Some(res) = published {
                                    m.store_path = Some(res.store_path.clone());
                                    let now = utc_now_iso();
                                    if editor_edit {
                                        m.record_edit(
                                            &res.point_id,
                                            (!res.reused).then_some(now.as_str()),
                                        );
                                    }
                                    if !res.reused {
                                        m.last_captured_at = Some(now);
                                        m.last_reason = Some(reason_str);
                                    }
                                    if !editor_edit {
                                        m.last_error = None;
                                    }
                                    true
                                } else {
                                    m.backup_problem("capture", tracked_rec.backup.backup_revision)
                                };
                                if changed && reg.save(&data_dir).is_ok() {
                                    let _ = app_worker.emit(CHANGED_EVENT, ());
                                }
                            }
                        }
                    }
                    let mut s = unpoisoned(&handle_worker.inner);
                    match outcome {
                        Ok(res) => s.stage = CoordStage::Done(res),
                        Err(msg) => s.stage = CoordStage::Error(msg),
                    }
                    s.updated_at = Instant::now();
                    handle_worker.cv.notify_all();
                    drop(s);
                    app_worker.state::<LocalHistoryState>().finish_job(&job_key);
                });

                Ok(json!({
                    "sessionId": session_id,
                    "materialSnapshotCount": snapshot_count,
                    "state": "scanning",
                }))
            }
            Route::HistoryPoll => {
                let req: UnityHistoryPollBody = serde_json::from_str(body)
                    .map_err(|_| (400, "協調保存の照会要求を読めません".to_string()))?;
                let handle = unpoisoned(&history.unity_sessions)
                    .get(req.session_id.trim())
                    .cloned()
                    .ok_or_else(|| (404, "協調保存セッションが見つかりません".to_string()))?;
                let mut s = unpoisoned(&handle.inner);
                s.updated_at = Instant::now();
                let reply = match &s.stage {
                    CoordStage::Scanning => json!({ "state": "scanning" }),
                    CoordStage::AwaitingEnd => json!({ "state": "awaiting_end" }),
                    CoordStage::Done(res) => json!({ "state": "done", "result": res }),
                    CoordStage::Error(msg) => json!({ "state": "error", "error": msg }),
                };
                Ok(reply)
            }
            Route::HistoryEnd => {
                let req: UnityHistoryEndBody = serde_json::from_str(body)
                    .map_err(|_| (400, "協調保存の終了通知を読めません".to_string()))?;
                let handle = unpoisoned(&history.unity_sessions)
                    .get(req.session_id.trim())
                    .cloned()
                    .ok_or_else(|| (404, "協調保存セッションが見つかりません".to_string()))?;
                let mut s = unpoisoned(&handle.inner);
                if handle.cancelled.load(Ordering::SeqCst)
                    || !(matches!(s.stage, CoordStage::AwaitingEnd)
                        || (!req.ok && matches!(s.stage, CoordStage::Scanning)))
                {
                    return Ok(json!({"ok": false}));
                }
                s.end_reply = Some((req.generation, req.ok, req.reason));
                s.updated_at = Instant::now();
                handle.cv.notify_all();
                Ok(json!({ "ok": true }))
            }
            Route::HistoryImportPlan => {
                let req: UnityHistoryImportPlanBody = serde_json::from_str(body)
                    .map_err(|_| (400, "導入予定の記録要求を読めません".to_string()))?;
                let data_dir = resolve_app_data_dir(app, &history).map_err(|e| (500, e))?;
                let _g = unpoisoned(&history.registry_lock);
                let ok = engine::apply_import_plan(&data_dir, req).map_err(|e| (500, e))?;
                if ok {
                    let _ = app.emit(CHANGED_EVENT, ());
                }
                Ok(json!({ "ok": ok, "permanent": !ok }))
            }
            Route::HistoryImportMark => {
                let req: UnityHistoryImportMarkBody = serde_json::from_str(body)
                    .map_err(|_| (400, "導入状態の更新要求を読めません".to_string()))?;
                let data_dir = resolve_app_data_dir(app, &history).map_err(|e| (500, e))?;
                let _g = unpoisoned(&history.registry_lock);
                if req.phase.trim() == "not_submitted" {
                    return Err((400, "未投入の通知には導入予定の照合が必要です".into()));
                }
                let updated = engine::mark_import_phase_in_data_dir(
                    &data_dir,
                    req.import_id.trim(),
                    req.phase.trim(),
                )
                .map_err(|e| (400, e))?;
                let _ = app.emit(CHANGED_EVENT, ());
                Ok(json!({ "ok": updated }))
            }
            _ => Err((400, "この操作には対応していません".to_string())),
        }
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (body, route, &history);
        Err((409, UNSUPPORTED_MSG.to_string()))
    }
}

// ---------------------------------------------------------------------------
// Standalone Recovery Commands (NO AppState.db dependency — works when DB is
// broken OR when local_history_enabled is OFF after rollback!)
// ---------------------------------------------------------------------------

#[tauri::command(async)]
pub fn local_history_recovery_status(
    view: tauri::Webview,
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
) -> Result<LocalHistoryRecoveryStatus, String> {
    require_recovery_view(&view)?;
    let root = resolve_history_root(&app, &history)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    #[cfg(all(windows, feature = "experimental-local-history"))]
    let registry_error = ProjectRegistry::load(&resolve_app_data_dir(&app, &history)?).err();
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    let registry_error = None;
    Ok(LocalHistoryRecoveryStatus {
        registry_error,
        supported: supported(),
        standalone_mode: history.standalone_recovery.load(Ordering::SeqCst),
        db_error: unpoisoned(&history.db_failure_error).clone(),
        history_root: root,
    })
}

#[tauri::command(async)]
pub async fn local_history_recovery_confirm_input(
    view: tauri::Webview,
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    source: Option<String>,
    rescue_only: Option<String>,
) -> Result<(), String> {
    require_recovery_view(&view)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let roots = allowed_history_roots(&app, &history)?;
        let git = engine::resolve_git_executable_strict(&app)?;
        let data = resolve_app_data_dir(&app, &history)?;
        let lock = history.lock_for(Path::new(&store_path));
        blocking(move || {
            let _guard = unpoisoned(&lock);
            engine::confirm_rescue_input(
                &data,
                &roots,
                git,
                Path::new(&store_path),
                source.as_deref().map(Path::new),
                rescue_only.as_deref().map(Path::new),
            )
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (app, history, store_path, source, rescue_only);
        Err(UNSUPPORTED_MSG.into())
    }
}

// A lost root hint must not make a custom store undiscoverable. Keep the
// selected parent only in memory. Selecting it grants no tracking consent.
#[tauri::command(async)]
pub async fn local_history_recovery_add_root(
    view: tauri::Webview,
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    store_path: String,
) -> Result<String, String> {
    require_recovery_view(&view)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let path = PathBuf::from(store_path);
        let git = engine::resolve_git_executable_strict(&app)?;
        let (parent, validated) = blocking(move || {
            let parent = path.parent().ok_or("履歴のフォルダを指定してください。")?;
            let validated = engine::validate_store_path_in_roots(&[parent.to_owned()], &path)?;
            engine::validate_rescue_store(&validated, git)?;
            Ok((
                validated
                    .parent()
                    .ok_or("保存先を確認できません。")?
                    .to_owned(),
                validated,
            ))
        })
        .await?;
        let mut roots = unpoisoned(&history.rescue_roots);
        if !roots.contains(&parent) {
            roots.push(parent);
        }
        Ok(validated.to_string_lossy().into_owned())
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &store_path);
        Err(UNSUPPORTED_MSG.to_owned())
    }
}

#[tauri::command(async)]
pub async fn local_history_recovery_stores(
    view: tauri::Webview,
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    updates: tauri::ipc::Channel<(usize, usize, Option<LocalHistoryStoreSummary>)>,
) -> Result<LocalHistoryStoresReply, String> {
    require_recovery_view(&view)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let roots = allowed_history_roots(&app, &history)?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        blocking(move || {
            engine::scan_stores(&roots, git_exe, |done, total, store| {
                let _ = updates.send((done, total, store.cloned()));
            })
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_recovery_points(
    view: tauri::Webview,
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    verify: bool,
    updates: tauri::ipc::Channel<(usize, usize, LocalHistoryPointView)>,
) -> Result<LocalHistoryPointsReply, String> {
    require_recovery_view(&view)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let roots = allowed_history_roots(&app, &history)?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        let sp = PathBuf::from(store_path);
        let lock = history.lock_for(&sp);
        blocking(move || {
            let _guard = unpoisoned(&lock);
            engine::scan_points(&roots, git_exe, &sp, verify, None, |point, done, total| {
                let _ = updates.send((done, total, point));
            })
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &store_path, verify);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_recovery_describe(
    view: tauri::Webview,
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    point_id: String,
) -> Result<LocalHistoryPointView, String> {
    require_recovery_view(&view)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let roots = allowed_history_roots(&app, &history)?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        let sp = PathBuf::from(store_path);
        blocking(move || engine::describe_point_in_roots(&roots, git_exe, &sp, &point_id)).await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &store_path, &point_id);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_recovery_plan_export(
    view: tauri::Webview,
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    point_id: String,
    destination: String,
) -> Result<LocalHistoryExportPlanView, String> {
    require_recovery_view(&view)?;
    plan_export_common(true, &app, &history, store_path, point_id, destination).await
}

#[tauri::command(async)]
pub async fn local_history_recovery_export(
    view: tauri::Webview,
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    point_id: String,
    destination: String,
    export_id: Option<String>,
    job_key: Option<String>,
) -> Result<LocalHistoryExportPlanView, String> {
    require_recovery_view(&view)?;
    export_common(
        true,
        &app,
        &history,
        store_path,
        point_id,
        destination,
        export_id,
        job_key,
    )
    .await
}

#[tauri::command(async)]
pub async fn local_history_recovery_resume_export(
    view: tauri::Webview,
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    export_id: String,
    job_key: Option<String>,
) -> Result<String, String> {
    require_recovery_view(&view)?;
    resume_export_common(true, &app, &history, store_path, export_id, job_key).await
}

#[tauri::command(async)]
pub async fn local_history_recovery_cancel_export(
    view: tauri::Webview,
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    export_id: String,
) -> Result<(), String> {
    require_recovery_view(&view)?;
    cancel_export_common(&app, &history, store_path, export_id).await
}

// ---------------------------------------------------------------------------
// Shared export helpers (confirmed plan check + ProgressGuard + cancel)
// ---------------------------------------------------------------------------

async fn plan_export_common(
    rescue: bool,
    app: &AppHandle,
    history: &LocalHistoryState,
    store_path: String,
    point_id: String,
    destination: String,
) -> Result<LocalHistoryExportPlanView, String> {
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data_dir = resolve_app_data_dir(app, history)?;
        let standalone = rescue;
        let roots = allowed_history_roots(app, history)?;
        let git_exe = engine::resolve_git_executable_strict(app)?;
        let sp = PathBuf::from(store_path);
        let dest = PathBuf::from(destination);
        let (slot, cb) =
            engine::make_tauri_progress(app.clone(), "local-history-plan", "復元の確認");
        let result = blocking(move || {
            engine::sync_registered_input(&data_dir, &roots, &git_exe, &sp, standalone)?;
            engine::plan_with_progress(&roots, git_exe, &sp, &point_id, &dest, None, Some(cb))
        })
        .await;
        if let Some(pg) = unpoisoned(&slot).take() {
            match &result {
                Ok(_) => pg.done("復元の確認が完了しました"),
                Err(e) => pg.fail(e.clone()),
            }
        }
        let (view, confirmed) = result?;
        let mut plans = unpoisoned(&history.confirmed_plans);
        if plans.len() > 32 {
            plans.clear();
        }
        plans.insert(confirmed.export_id.clone(), confirmed);
        Ok(view)
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (app, history, store_path, point_id, destination);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[cfg(all(windows, feature = "experimental-local-history"))]
async fn run_export_job<T: Send + 'static>(
    app: &AppHandle,
    history: &LocalHistoryState,
    key: String,
    work: impl FnOnce(Arc<AtomicBool>, libmanor_history::ProgressCallback) -> Result<T, String>
    + Send
    + 'static,
) -> Result<T, String> {
    let cancel_flag = history.register_job(key.clone());
    let (pg_holder, progress_cb) =
        engine::make_tauri_progress(app.clone(), "local-history-export", "別フォルダへの復元");

    let res = blocking(move || work(cancel_flag, progress_cb)).await;
    history.finish_job(&key);
    if let Some(pg) = unpoisoned(&pg_holder).take() {
        match &res {
            Ok(_) => pg.done("別フォルダへの復元が完了しました"),
            Err(msg) => pg.fail(msg.clone()),
        }
    }
    res
}

async fn export_common(
    rescue: bool,
    app: &AppHandle,
    history: &LocalHistoryState,
    store_path: String,
    point_id: String,
    destination: String,
    export_id: Option<String>,
    job_key: Option<String>,
) -> Result<LocalHistoryExportPlanView, String> {
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let eid = export_id.ok_or_else(|| {
            "事前に確認した復元計画が見つかりません。もう一度復元計画を確認してください".to_string()
        })?;
        let data_dir = resolve_app_data_dir(app, history)?;
        let standalone = rescue;
        let roots = allowed_history_roots(app, history)?;
        let git_exe = engine::resolve_git_executable_strict(app)?;
        let sp_validated = engine::validate_store_path_in_roots(&roots, Path::new(&store_path))?;
        let dest_clean = engine::strip_win_verbatim(PathBuf::from(&destination));
        let confirmed = unpoisoned(&history.confirmed_plans)
            .remove(&eid)
            .ok_or_else(|| {
                "確認済みの復元計画が期限切れまたは使用済みです。もう一度確認してから実行してください"
                    .to_string()
            })?;
        if confirmed.store_path != sp_validated
            || confirmed.point_id != point_id
            || !engine::paths_overlap(&confirmed.destination, &dest_clean)?
            || confirmed.destination.to_string_lossy().to_ascii_lowercase()
                != dest_clean.to_string_lossy().to_ascii_lowercase()
        {
            return Err(
                "確認した復元対象または復元先が変更されました。もう一度計画を確認してください"
                    .to_string(),
            );
        }
        let lock = history.lock_for(&sp_validated);
        let key = job_key.unwrap_or_else(|| format!("export:{eid}"));
        run_export_job(app, history, key, move |cancel_flag, progress_cb| {
            let _guard = unpoisoned(&lock);
            engine::sync_registered_input(
                &data_dir,
                &roots,
                &git_exe,
                &confirmed.store_path,
                standalone,
            )?;
            let mut result = engine::export_confirmed_plan_in_roots(
                &roots,
                git_exe,
                confirmed,
                Some(cancel_flag),
                Some(progress_cb),
            )?;
            result.vpm_notice = vpm::remember(
                &data_dir,
                Path::new(&result.store_path),
                &result.export_id,
                Path::new(&result.destination),
            );
            Ok(result)
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (
            app,
            history,
            store_path,
            point_id,
            destination,
            export_id,
            job_key,
        );
        Err(UNSUPPORTED_MSG.to_string())
    }
}

async fn resume_export_common(
    rescue: bool,
    app: &AppHandle,
    history: &LocalHistoryState,
    store_path: String,
    export_id: String,
    job_key: Option<String>,
) -> Result<String, String> {
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data_dir = resolve_app_data_dir(app, history)?;
        let standalone = rescue;
        let roots = allowed_history_roots(app, history)?;
        let git_exe = engine::resolve_git_executable_strict(app)?;
        let sp = engine::validate_store_path_in_roots(&roots, Path::new(&store_path))?;
        let lock = history.lock_for(&sp);
        let key = job_key.unwrap_or_else(|| format!("export:{export_id}"));
        run_export_job(app, history, key, move |cancel_flag, progress_cb| {
            let _guard = unpoisoned(&lock);
            engine::sync_registered_input(&data_dir, &roots, &git_exe, &sp, standalone)?;
            let dest = engine::resume_export_in_roots(
                &roots,
                git_exe,
                &sp,
                &export_id,
                cancel_flag,
                progress_cb,
            )?;
            Ok(vpm::remember(&data_dir, &sp, &export_id, &dest))
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (app, history, store_path, export_id, job_key);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

async fn cancel_export_common(
    app: &AppHandle,
    history: &LocalHistoryState,
    store_path: String,
    export_id: String,
) -> Result<(), String> {
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let roots = allowed_history_roots(app, history)?;
        let git_exe = engine::resolve_git_executable_strict(app)?;
        let sp = PathBuf::from(store_path);
        let lock = history.lock_for(&sp);
        blocking(move || {
            let _guard = unpoisoned(&lock);
            engine::cancel_export_in_roots(&roots, git_exe, &sp, &export_id)
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (app, history, store_path, export_id);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_off_leaves_db_clean_and_unsupported_when_feature_disabled() {
        let tmp = tempfile::tempdir().unwrap();
        let db_path = tmp.path().join("library.sqlite");
        let conn = db::open(&db_path).unwrap();
        assert!(
            !enabled(&conn).unwrap(),
            "local history must be off by default"
        );
        if supported() {
            save_enabled(&conn, true).unwrap();
            assert!(enabled(&conn).unwrap());
            save_enabled(&conn, false).unwrap();
            assert!(!enabled(&conn).unwrap());
        } else {
            assert!(save_enabled(&conn, true).is_err());
        }
    }

    #[cfg(all(windows, feature = "experimental-local-history"))]
    mod windows_engine_tests {
        use super::super::engine::*;
        use super::super::*;
        use libmanor_history::CaptureReason;
        use std::fs;

        #[test]
        fn dirty_material_protocol_is_bounded_and_mat_only() {
            let material_overlays =
                |items| editor_overlays(items, "unsaved_material", Some("a"), "a");
            let item = |p: &str| MaterialSnapshot {
                path: p.into(),
                original_sha256: "a".repeat(64),
                yaml: concat!(
                    "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n",
                    "--- !u!21 &2100000\nMaterial:\n  m_Shader: {fileID: 0}\n"
                )
                .into(),
            };
            for path in ["Assets/body.mat", "Packages/org.test/服.mat"] {
                assert_eq!(material_overlays(vec![item(path)]).unwrap().len(), 1);
            }
            for path in [
                "../bad.mat",
                "Assets/../ProjectSettings/file.mat",
                "Assets/b.cs",
                "Assets/a.mat.meta",
                "Assets\\a.mat",
                "Assets/.git/file.mat",
                "C:/a.mat",
            ] {
                assert!(material_overlays(vec![item(path)]).is_err());
            }
            assert!(material_overlays(vec![item("Assets/a.mat"), item("Assets/A.mat")]).is_err());
            let mut bad = item("Assets/a.mat");
            bad.yaml.push_str("\n--- !u!114 &1\nMonoBehaviour:\n");
            assert!(material_overlays(vec![bad]).is_err());
            let mut huge = item("Assets/a.mat");
            huge.yaml.push_str(&" ".repeat(1024 * 1024));
            assert!(material_overlays(vec![huge]).is_err());
        }

        #[test]
        fn backup_requires_bound_project_and_matching_editor_document() {
            let item = |name: &str, body: &str| MaterialSnapshot {
                path: format!("Assets/{name}"),
                original_sha256: "a".repeat(64),
                yaml: format!("%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!{body}"),
            };
            let scene = || {
                item(
                    "A.unity",
                    "29 &1\nOcclusionCullingSettings:\n--- !u!104 &2\nRenderSettings:\n",
                )
            };
            let prefab = || item("A.prefab", "1 &7\nGameObject:\n--- !u!4 &16\nTransform:\n");
            let check =
                |items, reason, tracking| editor_overlays(items, reason, Some(tracking), "id");
            assert_eq!(
                check(vec![scene(), prefab()], "working_backup", "id")
                    .unwrap()
                    .len(),
                2
            );
            assert!(check(vec![scene()], "saved_backup", "id").is_ok());
            assert!(check(vec![scene()], "working_backup", "old").is_err());
            assert!(check(vec![prefab()], "before_import", "id").is_err());
            assert!(check(vec![scene()], "unsaved_material", "id").is_err());
            let mut mislabeled = scene();
            mislabeled.path = "Assets/A.prefab".into();
            assert!(check(vec![mislabeled], "working_backup", "id").is_err());
            assert!(check(vec![], "working_backup", "id").is_ok());
            assert!(check(vec![], "working_backup", "old").is_err());
            assert!(check(vec![], "saved_backup", "id").is_err());
        }

        #[test]
        fn backup_store_counts_and_promotes_existing_point() {
            let tmp = tempfile::tempdir().unwrap();
            let project = tmp.path().join("unity");
            let root = tmp.path().join("history");
            let store = root.join("a");
            let roots = std::slice::from_ref(&root);
            make_unity_project(&project, "0123456789abcdef0123456789abcdef", "v1");
            let save = |reason| {
                capture_project_with_store(
                    &root,
                    Some(&store),
                    None,
                    test_git_exe(),
                    &project,
                    None,
                    reason,
                    None,
                    None,
                    None,
                    None,
                )
                .unwrap()
            };
            let normal = save(CaptureReason::Manual);
            fs::write(project.join("Assets/avatar.mat"), "v2").unwrap();
            let backup = save(CaptureReason::WorkingBackup);
            assert!(!backup.reused);
            let same = save(CaptureReason::WorkingBackup);
            assert!(same.reused);
            assert_eq!(same.point_id, backup.point_id);
            let counts = || {
                let reply = list_stores_in_roots(roots, test_git_exe()).unwrap();
                let store = &reply.stores[0];
                (store.live_points, store.working_backups)
            };
            assert_eq!(counts(), (1, 1));
            assert!(promote_in_roots(roots, test_git_exe(), &store, &normal.point_id).is_err());
            promote_in_roots(roots, test_git_exe(), &store, &backup.point_id).unwrap();
            assert_eq!(counts(), (2, 0));
            let pts = list_points_in_roots(roots, test_git_exe(), &store, true).unwrap();
            assert!(pts.points.iter().any(|p| p.point_id == backup.point_id
                && p.reason == "saved_backup"
                && p.available));
        }

        #[test]
        fn broken_history_metadata_cannot_be_replaced_by_empty_defaults() {
            let tmp = tempfile::tempdir().unwrap();
            let dir = tmp.path();
            assert!(ProjectRegistry::load(dir).unwrap().projects.is_empty());
            assert!(ImportLedger::load(dir).unwrap().entries.is_empty());
            {
                use std::os::windows::fs::OpenOptionsExt;
                ProjectRegistry::default().save(dir).unwrap();
                let locked = fs::OpenOptions::new()
                    .read(true)
                    .share_mode(0)
                    .open(dir.join("history_projects.json"))
                    .unwrap();
                assert!(ProjectRegistry::load(dir).is_err());
                drop(locked);
                assert!(ProjectRegistry::load(dir).is_ok());
            }
            for f in ["history_projects.json", "import_ledger.json"] {
                fs::write(dir.join(f), b"{invalid").unwrap();
            }
            assert!(reconcile_registry(dir, None).is_err());
            assert!(mark_import_phase_in_data_dir(dir, "a", "started").is_err());
            for f in ["history_projects.json", "import_ledger.json"] {
                assert_eq!(fs::read(dir.join(f)).unwrap(), b"{invalid");
            }
        }

        #[test]
        fn auto_jobs_cancel_individually_and_on_global_disable() {
            let state = LocalHistoryState::default();
            let a = state.register_job("auto:a".into());
            let b = state.register_job("auto:b".into());
            assert!(state.cancel_job("auto:a"));
            assert!(a.load(Ordering::SeqCst));
            assert!(!b.load(Ordering::SeqCst));
            let epoch = state.current_epoch();
            state.cancel_all_and_bump_epoch();
            assert!(b.load(Ordering::SeqCst));
            assert_ne!(state.current_epoch(), epoch);
        }

        #[test]
        fn auto_capture_stopped_at_publication_stays_cancelled_after_recovery() {
            let tmp = tempfile::tempdir().unwrap();
            let project = tmp.path().join("unity");
            let root = tmp.path().join("history");
            let store = root.join("a");
            make_unity_project(&project, "0123456789abcdef0123456789abcdef", "original");
            let state = Arc::new(LocalHistoryState::default());
            for global in [false, true] {
                let flag = state.register_job("auto:a".into());
                let h = state.clone();
                let result = capture_project_with_store(
                    &root,
                    Some(&store),
                    None,
                    test_git_exe(),
                    &project,
                    None,
                    CaptureReason::OnExit,
                    None,
                    Some(flag),
                    Some(Arc::new(move |p| {
                        if p.stage == "publish" {
                            if global {
                                h.cancel_all_and_bump_epoch();
                            } else {
                                assert!(h.cancel_job("auto:a"));
                            }
                        }
                    })),
                    None,
                );
                state.finish_job("auto:a");
                assert!(result.is_err());
                let points = list_points_in_roots(
                    std::slice::from_ref(&root),
                    test_git_exe(),
                    &store,
                    false,
                )
                .unwrap();
                assert_eq!(points.recovered_published, 0);
                assert!(points.points.is_empty());
            }
        }

        #[test]
        fn backup_recovery_only_offers_a_crashed_sessions_backup() {
            let mut record = TrackedProjectRecord {
                store_binding: None,
                tracking_id: "original".into(),
                project_path: "C:/Avatar".into(),
                display_name: "Avatar".into(),
                fingerprint: Default::default(),
                store_path: Some("original-store".into()),
                custom_history_root: None,
                state: ProjectTrackingState::Active,
                pending_op_id: None,
                pending_relink: false,
                needs_relink_reason: None,
                unity_was_running: false,
                session_backup_id: None,
                backup_recovery_pending: false,
                backup_recovery_id: None,
                backup: Default::default(),
                last_captured_at: None,
                last_reason: None,
                last_error: None,
            };
            record.end_editor_session(true);
            assert!(!record.backup_recovery_pending);
            record.session_backup_id = Some("one".into());
            record.end_editor_session(false);
            assert!(!record.backup_recovery_pending);
            record.end_editor_session(true);
            assert!(!record.backup_recovery_pending);
            record.session_backup_id = Some("two".into());
            record.end_editor_session(true);
            assert!(record.backup_recovery_pending);
            assert_eq!(record.backup_recovery_id.as_deref(), Some("two"));
            let encoded = serde_json::to_string(&record).unwrap();
            let mut reopened: TrackedProjectRecord = serde_json::from_str(&encoded).unwrap();
            assert!(reopened.backup_recovery_pending);
            reopened.dismiss_backup_recovery();
            assert!(!reopened.backup_recovery_pending);
            assert!(reopened.backup_recovery_id.is_none());
            reopened.start_editor_session("editor1");
            reopened.record_edit("auto", Some("10:00"));
            let revision = reopened.backup.backup_revision;
            reopened.last_error = Some("other".into());
            assert!(reopened.backup_problem("untitled", revision));
            assert!(!reopened.backup_problem("untitled", revision));
            assert_eq!(reopened.backup.last_backup_at.as_deref(), Some("10:00"));
            reopened.record_edit("manual", Some("10:01"));
            assert!(reopened.backup.backup_warning.is_none());
            assert_eq!(reopened.last_error.as_deref(), Some("other"));
            assert!(!reopened.backup_problem("copy", revision));
            assert!(!reopened.start_editor_session("editor1"));
            reopened.end_editor_session(true);
            reopened.last_reason = Some("on_resume".into());
            let value = serde_json::to_value(&reopened).unwrap();
            assert_eq!(value["backupRecoveryId"], "manual");
            assert_eq!(value["backupRecoveryIds"], serde_json::json!(["auto"]));
            assert_eq!(value["backupRecoveryIncomplete"], false);
            reopened.start_editor_session("editor2");
            reopened.record_edit("auto2", Some("11:00"));
            assert!(reopened.backup_problem("capture", reopened.backup.backup_revision));
            reopened.end_editor_session(true);
            let value = serde_json::to_value(&reopened).unwrap();
            assert_eq!(value["backupRecoveryId"], "auto2");
            assert_eq!(value["backupRecoveryIds"], serde_json::json!([]));
            assert_eq!(value["backupRecoveryIncomplete"], true);
            reopened.start_editor_session("editor3");
            reopened.record_edit("old", None);
            reopened.start_editor_session("editor4");
            reopened.end_editor_session(true);
            assert!(!reopened.backup_recovery_pending);
        }

        #[test]
        fn close_matches_the_original_plan_after_untracking_and_retracking() {
            let tmp = tempfile::tempdir().unwrap();
            let data = tmp.path();
            let mut registry = ProjectRegistry::default();
            let mut record = TrackedProjectRecord {
                store_binding: None,
                tracking_id: "original".into(),
                project_path: "C:/Avatar".into(),
                display_name: "Avatar".into(),
                fingerprint: Default::default(),
                store_path: Some("original-store".into()),
                custom_history_root: None,
                state: ProjectTrackingState::Active,
                pending_op_id: None,
                pending_relink: false,
                needs_relink_reason: None,
                unity_was_running: false,
                session_backup_id: None,
                backup_recovery_pending: false,
                backup_recovery_id: None,
                backup: Default::default(),
                last_captured_at: None,
                last_reason: None,
                last_error: None,
            };
            registry.projects.push(record.clone());
            registry.save(data).unwrap();
            let request = |id: &str, close| UnityHistoryImportPlanBody {
                import_id: id.into(),
                project: "C:/Avatar".into(),
                tracking_id: "original".into(),
                before_point_id: "pt".into(),
                package_names: vec!["A.unitypackage".into()],
                not_submitted: close,
            };
            let apply = |r| apply_import_plan(data, r).unwrap();
            assert!(apply(request("race", true)));
            assert!(!apply(request("race", false)));
            for id in ["old", "other", "started", "completed"] {
                assert!(apply(request(id, false)));
            }
            for phase in ["started", "completed"] {
                assert!(mark_import_phase_in_data_dir(data, phase, phase).unwrap());
            }
            registry.projects.clear();
            registry.save(data).unwrap();
            for i in 0..4 {
                let mut mismatch = request("old", true);
                match i {
                    0 => mismatch.tracking_id = "wrong".into(),
                    1 => mismatch.project = "C:/Other".into(),
                    2 => mismatch.before_point_id = "wrong".into(),
                    _ => mismatch.package_names[0] = "wrong".into(),
                }
                assert!(!apply(mismatch));
            }
            assert!(!apply(request("unknown", true)));
            assert!(apply(request("old", true)));
            record.tracking_id = "replacement".into();
            record.store_path = Some("replacement-store".into());
            registry.projects.push(record);
            registry.save(data).unwrap();
            let mut new = request("new", false);
            new.tracking_id = "replacement".into();
            assert!(apply(new));
            assert!(apply(request("old", true))); // lost response
            assert!(apply(request("other", true)));
            assert!(!apply(request("started", true)));
            assert!(!apply(request("completed", true)));
            let ledger = ImportLedger::load(data).unwrap();
            let get = |id: &str| ledger.entries.iter().find(|e| e.import_id == id).unwrap();
            assert_eq!(get("new").phase, "planned");
            assert_eq!(get("old").store_path, "original-store");
            assert_eq!(get("other").phase, "not_submitted");
            assert_eq!(get("started").phase, "started");
            assert_eq!(get("completed").phase, "completed");
            assert!(
                ledger
                    .unresolved()
                    .iter()
                    .all(|e| matches!(e.import_id.as_str(), "new" | "started"))
            );
        }

        #[test]
        fn each_package_keeps_its_point_and_terminal_result() {
            for outcome in [Some("completed"), Some("cancelled"), None] {
                let tmp = tempfile::tempdir().unwrap();
                let dir = tmp.path();
                let plan = |id: &str, name: &str| {
                    record_import_plan_in_data_dir(
                        dir,
                        id.into(),
                        "project".into(),
                        Some("track".into()),
                        "store".into(),
                        format!("before-{id}"),
                        vec![name.into()],
                    )
                };
                plan("old", "A").unwrap();
                assert!(mark_import_phase_in_data_dir(dir, "old", "not_submitted").unwrap());
                assert_eq!(plan("old", "A").unwrap().phase, "not_submitted");
                assert!(!mark_import_phase_in_data_dir(dir, "old", "started").unwrap());
                plan("a", "A").unwrap();
                mark_import_phase_in_data_dir(dir, "a", "completed").unwrap();
                assert!(!mark_import_phase_in_data_dir(dir, "a", "started").unwrap());
                assert!(plan("a", "B").is_err());
                plan("b", "B").unwrap();
                mark_import_phase_in_data_dir(dir, "b", "started").unwrap();
                assert!(!mark_import_phase_in_data_dir(dir, "b", "not_submitted").unwrap());
                if let Some(phase) = outcome {
                    mark_import_phase_in_data_dir(dir, "b", phase).unwrap();
                }
                let ledger = ImportLedger::load(dir).unwrap();
                let a = ledger.entries.iter().find(|e| e.import_id == "a").unwrap();
                assert_eq!(a.phase, "completed");
                assert_eq!(a.before_point_id, "before-a");
                assert_eq!(a.package_names, ["A"]);
                if outcome.is_none() {
                    assert_eq!(ledger.unresolved()[0].before_point_id, "before-b");
                } else {
                    assert!(ledger.unresolved().is_empty());
                }
            }
        }

        fn test_git_exe() -> PathBuf {
            if let Some(p) = std::env::var_os(GIT_OVERRIDE_ENV).filter(|v| !v.is_empty()) {
                return PathBuf::from(p);
            }
            for cand in [
                r"C:\Program Files\Git\mingw64\bin\git.exe",
                r"C:\Program Files\Git\cmd\git.exe",
            ] {
                let p = PathBuf::from(cand);
                if p.is_file() {
                    return p;
                }
            }
            panic!("test_git_exe requires a local git.exe on Windows test host");
        }

        fn snapshot_tree(root: &Path) -> Vec<(String, Vec<u8>)> {
            fn walk(base: &Path, dir: &Path, out: &mut Vec<(String, Vec<u8>)>) {
                let mut entries: Vec<_> = fs::read_dir(dir).unwrap().flatten().collect();
                entries.sort_by_key(|e| e.file_name());
                for entry in entries {
                    let p = entry.path();
                    let rel = p
                        .strip_prefix(base)
                        .unwrap()
                        .to_string_lossy()
                        .replace('\\', "/");
                    if p.is_dir() {
                        out.push((format!("{rel}/"), Vec::new()));
                        walk(base, &p, out);
                    } else {
                        out.push((rel, fs::read(&p).unwrap()));
                    }
                }
            }
            let mut out = Vec::new();
            walk(root, root, &mut out);
            out.sort_by(|a, b| a.0.cmp(&b.0));
            out
        }

        fn make_synthetic_psd(seed: u8, mib: usize) -> Vec<u8> {
            let mut buf = vec![0u8; mib * 1024 * 1024];
            for (i, chunk) in buf.chunks_mut(64 * 1024).enumerate() {
                let pat = format!("VRCLIBMAN_HIST_{seed:02}_{i:04}_RGBA_01234567");
                let pb = pat.as_bytes();
                for (j, b) in chunk.iter_mut().enumerate() {
                    *b = pb[j % pb.len()];
                }
            }
            buf
        }

        #[test]
        fn rejects_non_unity_overlapping_running_unity_and_unexpanded_lfs_before_any_write() {
            let tmp = tempfile::tempdir().unwrap();
            let git_exe = test_git_exe();
            let history_root = tmp.path().join("local-history");

            // 1. Non-Unity / incomplete folder MUST be rejected before creating history_root!
            let non_unity = tmp.path().join("NotUnity");
            fs::create_dir_all(non_unity.join("Assets")).unwrap();
            fs::write(non_unity.join("Assets/a.txt"), b"hello").unwrap();
            let snap_non = snapshot_tree(&non_unity);
            let err = capture_project_in_root(
                &history_root,
                Some(tmp.path()),
                git_exe.clone(),
                &non_unity,
                None,
                CaptureReason::Manual,
                false,
                None,
                None,
            )
            .err()
            .expect("non-Unity folder without ProjectSettings must be rejected");
            assert!(err.contains("ProjectSettings"));
            assert!(
                !history_root.exists(),
                "must not create history_root on rejection"
            );
            assert!(!tmp.path().join(ROOTS_HINT_FILE).exists());
            assert_eq!(snapshot_tree(&non_unity), snap_non);

            // 2. Overlap between project and history_root MUST be rejected BEFORE any write!
            let unity = tmp.path().join("UnityProj");
            fs::create_dir_all(unity.join("Assets")).unwrap();
            fs::create_dir_all(unity.join("ProjectSettings")).unwrap();
            fs::write(unity.join("Assets/ok.txt"), b"ok").unwrap();
            let nested_history = unity.join("NestedHistory");
            let snap_u = snapshot_tree(&unity);
            let overlap_err = capture_project_in_root(
                &nested_history,
                None,
                git_exe.clone(),
                &unity,
                None,
                CaptureReason::Manual,
                false,
                None,
                None,
            )
            .err()
            .expect("overlapping history_root inside project must be rejected");
            assert!(overlap_err.contains("重なって"));
            assert!(
                !nested_history.exists(),
                "must not create nested history_root"
            );
            assert_eq!(snapshot_tree(&unity), snap_u);

            // 3. Running Unity (exclusively locked Temp/UnityLockfile) MUST be rejected before any write!
            fs::create_dir_all(unity.join("Temp")).unwrap();
            {
                use std::os::windows::fs::OpenOptionsExt;
                let _lock = fs::OpenOptions::new()
                    .write(true)
                    .create(true)
                    .share_mode(0)
                    .open(unity.join("Temp/UnityLockfile"))
                    .unwrap();
                let running_err = capture_project_in_root(
                    &history_root,
                    None,
                    git_exe.clone(),
                    &unity,
                    None,
                    CaptureReason::Manual,
                    false,
                    None,
                    None,
                )
                .err()
                .expect("running Unity must be rejected");
                assert!(running_err.contains("Unity を閉じて"));
                assert!(!history_root.exists());
            }
            fs::remove_file(unity.join("Temp/UnityLockfile")).unwrap();

            // 4. Unexpanded Git LFS pointer under .gitattributes filter=lfs MUST be rejected!
            fs::write(
                unity.join(".gitattributes"),
                b"*.psd filter=lfs diff=lfs merge=lfs -text\n",
            )
            .unwrap();
            fs::write(
                unity.join("Assets/unexpanded.psd"),
                b"version https://git-lfs.github.com/spec/v1\noid sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\nsize 123456\n",
            )
            .unwrap();
            let lfs_err = capture_project_in_root(
                &history_root,
                None,
                git_exe.clone(),
                &unity,
                None,
                CaptureReason::Manual,
                false,
                None,
                None,
            )
            .err()
            .expect("unexpanded Git LFS pointer must be rejected");
            assert!(lfs_err.contains("Git LFS"));
            assert!(!history_root.exists());

            // 5. Active project_sync + .git conflict MUST be rejected!
            fs::remove_file(unity.join(".gitattributes")).unwrap();
            fs::remove_file(unity.join("Assets/unexpanded.psd")).unwrap();
            fs::create_dir_all(unity.join(".git")).unwrap();
            let ps_err = capture_project_in_root(
                &history_root,
                None,
                git_exe,
                &unity,
                None,
                CaptureReason::Manual,
                true,
                None,
                None,
            )
            .err()
            .expect("project_sync + .git conflict must be rejected");
            assert!(ps_err.contains("プロジェクト同期"));
            assert!(!history_root.exists());
        }

        #[test]
        fn isolated_disposable_unity_capture_restart_restore_immutability_and_rollback() {
            let tmp = tempfile::tempdir().unwrap();
            let git_exe = test_git_exe();
            let app_data = tmp.path().join("appdata");
            fs::create_dir_all(&app_data).unwrap();
            let db_path = app_data.join("library.sqlite");
            let history_root = app_data.join("local-history");
            let conn = db::open(&db_path).unwrap();

            assert!(!enabled(&conn).unwrap());
            save_enabled(&conn, true).unwrap();
            assert!(enabled(&conn).unwrap());

            let project = tmp.path().join("DisposableAvatarProject");
            fs::create_dir_all(project.join("Assets/Textures")).unwrap();
            fs::create_dir_all(project.join("Assets/EmptyFolder")).unwrap();
            fs::create_dir_all(project.join("Packages")).unwrap();
            fs::create_dir_all(project.join("ProjectSettings")).unwrap();
            fs::create_dir_all(project.join("Library/ArtifactDB")).unwrap();
            fs::write(project.join("Assets/avatar.mat"), b"mat: v1\r\n").unwrap();
            fs::write(project.join("Assets/avatar.mat.meta"), b"guid: 1111\n").unwrap();
            let psd_v1 = make_synthetic_psd(1, 2);
            fs::write(project.join("Assets/Textures/body.psd"), &psd_v1).unwrap();
            fs::write(
                project.join("Packages/vpm-manifest.json"),
                br#"{"dependencies":{"com.vrchat.avatars":{"version":"3.7.0"}}}"#,
            )
            .unwrap();
            fs::write(
                project.join("ProjectSettings/ProjectVersion.txt"),
                b"m_EditorVersion: 2022.3.22f1\n",
            )
            .unwrap();
            fs::write(
                project.join("Library/ArtifactDB/cache.bin"),
                b"ignored-library",
            )
            .unwrap();

            let snap_v1 = snapshot_tree(&project);

            let cap1 = capture_project_in_root(
                &history_root,
                Some(&app_data),
                git_exe.clone(),
                &project,
                Some("使い捨てアバター"),
                CaptureReason::Manual,
                false,
                None,
                None,
            )
            .unwrap();
            assert!(cap1.published);
            assert_eq!(cap1.publish_status, "published");
            assert_eq!(snapshot_tree(&project), snap_v1);
            let store_path = PathBuf::from(&cap1.store_path);
            assert!(store_path.join("cas/chunks/sha256").is_dir());
            assert!(app_data.join(ROOTS_HINT_FILE).is_file());

            // Modify project -> capture v2.
            fs::write(project.join("Assets/avatar.mat"), b"mat: v2\r\n").unwrap();
            fs::write(project.join("Assets/outfit_new.txt"), b"added in v2").unwrap();
            let mut psd_v2 = psd_v1.clone();
            for b in &mut psd_v2[1024 * 1024..1024 * 1024 + 4096] {
                *b ^= 0x5A;
            }
            fs::write(project.join("Assets/Textures/body.psd"), &psd_v2).unwrap();
            let snap_v2 = snapshot_tree(&project);

            let cap2 = capture_project_in_root(
                &history_root,
                Some(&app_data),
                git_exe.clone(),
                &project,
                Some("使い捨てアバター"),
                CaptureReason::BeforeImport,
                false,
                None,
                None,
            )
            .unwrap();
            assert!(cap2.published);
            assert_eq!(snapshot_tree(&project), snap_v2);

            // Corrupt library.sqlite AND place an unreadable sibling store -> list_stores surfaces both!
            drop(conn);
            fs::write(&db_path, b"corrupt-library-sqlite").unwrap();
            let broken_store = history_root.join("broken_store_dir");
            fs::create_dir_all(&broken_store).unwrap();
            fs::write(broken_store.join("store.json"), b"{not valid json").unwrap();

            let listed = list_stores_in_root(&history_root, git_exe.clone()).unwrap();
            assert_eq!(listed.stores.len(), 1);
            assert_eq!(listed.stores[0].live_points, 2);
            assert_eq!(listed.unreadable_stores.len(), 1);

            let fast =
                list_points_in_store(&history_root, git_exe.clone(), &store_path, false).unwrap();
            assert_eq!(fast.points.len(), 2);
            assert!(fast.points.iter().all(|p| p.status == "unverified"));

            let verified =
                list_points_in_store(&history_root, git_exe.clone(), &store_path, true).unwrap();
            assert_eq!(verified.points.len(), 2);
            assert!(verified.points.iter().all(|p| p.status == "verified"));

            let d1 = describe_point_in_store(
                &history_root,
                git_exe.clone(),
                &store_path,
                &cap1.point_id,
            )
            .unwrap();
            assert_eq!(d1.status, "verified");

            // Reverse-flow rejection.
            let reverse_dest = project.join("Assets/RestoreHere");
            assert!(
                plan_export_in_store(
                    &history_root,
                    git_exe.clone(),
                    &store_path,
                    &cap1.point_id,
                    &reverse_dest,
                )
                .is_err()
            );

            // A replacement at the same path is not the folder the user approved.
            let chosen = tmp.path().join("Chosen");
            fs::create_dir(&chosen).unwrap();
            let (_, approved) = plan_export_in_store(
                &history_root,
                git_exe.clone(),
                &store_path,
                &cap1.point_id,
                &chosen,
            )
            .unwrap();
            let moved = tmp.path().join("Moved");
            fs::rename(&chosen, &moved).unwrap();
            fs::create_dir(&chosen).unwrap();
            let err = export_confirmed_plan_in_store(
                &history_root,
                git_exe.clone(),
                approved,
                None,
                None,
            )
            .err()
            .expect("replaced destination must require a new plan");
            assert!(err.contains("復元先をもう一度指定"));
            assert!(fs::read_dir(&chosen).unwrap().next().is_none());
            assert!(fs::read_dir(&moved).unwrap().next().is_none());

            // Plan + confirmed export to brand-new separate folder.
            let export_dest = tmp.path().join("RestoredV1");
            let (plan_view, confirmed) = plan_export_in_store(
                &history_root,
                git_exe.clone(),
                &store_path,
                &cap1.point_id,
                &export_dest,
            )
            .unwrap();
            assert_eq!(plan_view.missing_count, 0);
            assert!(plan_view.required_bytes >= psd_v1.len() as u64);

            export_confirmed_plan_in_store(&history_root, git_exe, confirmed, None, None).unwrap();
            assert_eq!(
                fs::read(export_dest.join("Assets/avatar.mat")).unwrap(),
                b"mat: v1\r\n"
            );
            assert_eq!(
                fs::read(export_dest.join("Assets/Textures/body.psd")).unwrap(),
                psd_v1
            );
            assert!(export_dest.join("Assets/EmptyFolder").is_dir());
            assert!(!export_dest.join("Assets/outfit_new.txt").exists());
            assert!(!export_dest.join("Library").exists());
            assert_eq!(snapshot_tree(&project), snap_v2);

            // Rollback check: fresh DB disabled, store stays intact on disk.
            fs::remove_file(&db_path).unwrap();
            let fresh_conn = db::open(&db_path).unwrap();
            save_enabled(&fresh_conn, true).unwrap();
            save_enabled(&fresh_conn, false).unwrap();
            assert!(!enabled(&fresh_conn).unwrap());
            assert!(store_path.join("store.json").is_file());
            assert!(validate_store_path(&history_root, &project).is_err());
        }

        #[test]
        fn folder_usage_includes_small_files_and_management_once() {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path();
            for (path, size) in [
                ("cas/chunks/sha256/ab/item", 101),
                ("cas/sha256/cd/item", 11),
                ("repo.git/objects/a", 25),
                ("index/cache", 7),
                ("store.json", 3),
            ] {
                let file = root.join(path);
                fs::create_dir_all(file.parent().unwrap()).unwrap();
                fs::write(file, vec![0u8; size]).unwrap();
            }
            let usage = folder_usage(root).unwrap();
            assert_eq!(usage.large_file_bytes, 112);
            assert_eq!(usage.small_files_and_versions_bytes, 25);
            assert_eq!(usage.management_bytes, 10);
        }

        #[test]
        fn protect_logical_delete_diff_reachability_and_unity_coordinated_capture_work() {
            let git_exe = test_git_exe();
            let tmp = tempfile::tempdir().unwrap();
            let history_root = tmp.path().join("history-root");
            let project = tmp.path().join("UnityCoopProj");
            fs::create_dir_all(project.join("Assets")).unwrap();
            fs::create_dir_all(project.join("Packages")).unwrap();
            fs::create_dir_all(project.join("ProjectSettings")).unwrap();
            fs::create_dir_all(project.join("Temp")).unwrap();
            fs::write(project.join("Assets/a.mat"), b"v1").unwrap();
            fs::write(project.join("Packages/manifest.json"), b"{}").unwrap();
            fs::write(
                project.join("ProjectSettings/ProjectVersion.txt"),
                b"2022.3.22f1",
            )
            .unwrap();
            // Simulate a running Unity Editor lockfile (exclusively locked handle)!
            use std::os::windows::fs::OpenOptionsExt;
            let _unity_lock_handle = fs::OpenOptions::new()
                .write(true)
                .create(true)
                .share_mode(0)
                .open(project.join("Temp/UnityLockfile"))
                .unwrap();

            // 1. Uncoordinated capture MUST still refuse running Unity.
            assert!(
                capture_project_in_root(
                    &history_root,
                    None,
                    git_exe.clone(),
                    &project,
                    Some("CoopProj"),
                    CaptureReason::Manual,
                    false,
                    None,
                    None,
                )
                .is_err()
            );

            // 2. Coordinated capture with Domain Reload mismatch (ok=false, gen+1) MUST abort publish!
            let abort_handle = Arc::new(CoordHandle {
                tracking_id: "A".into(),
                cancelled: Arc::default(),
                inner: Mutex::new(CoordSession {
                    start_generation: 7,
                    stage: CoordStage::Scanning,
                    end_reply: None,
                    updated_at: Instant::now(),
                }),
                cv: Condvar::new(),
            });
            let h_reloaded = abort_handle.clone();
            let t_reload = std::thread::spawn(move || {
                loop {
                    let mut s = unpoisoned(&h_reloaded.inner);
                    if matches!(s.stage, CoordStage::AwaitingEnd) {
                        s.end_reply = Some((8, false, Some("Domain Reload".into())));
                        h_reloaded.cv.notify_all();
                        break;
                    }
                    drop(s);
                    std::thread::sleep(Duration::from_millis(10));
                }
            });
            let mut coord_abort =
                UnityBridgeCoordinator::new(abort_handle, Duration::from_secs(10));
            let aborted = capture_project_coordinated(
                &history_root,
                None,
                git_exe.clone(),
                &project,
                Some("CoopProj"),
                CaptureReason::BeforeImport,
                false,
                None,
                None,
                &mut coord_abort,
            );
            t_reload.join().unwrap();
            assert!(aborted.is_err(), "Domain Reload must block publish");

            // Pause A while the editor holds the end-of-scan barrier. A late success must not publish.
            let jobs = Arc::new(LocalHistoryState::default());
            let handle = |id: &str| {
                Arc::new(CoordHandle {
                    tracking_id: id.into(),
                    cancelled: jobs.register_job(format!("unity-coord:{id}")),
                    inner: Mutex::new(CoordSession {
                        start_generation: 7,
                        stage: CoordStage::Scanning,
                        end_reply: None,
                        updated_at: Instant::now(),
                    }),
                    cv: Condvar::new(),
                })
            };
            let a = handle("A");
            let b = handle("B");
            unpoisoned(&jobs.unity_sessions)
                .extend([("one".into(), a.clone()), ("two".into(), b.clone())]);
            let background = jobs.clone();
            let waiting = a.clone();
            let pause = std::thread::spawn(move || {
                let g = unpoisoned(&waiting.inner);
                let (g, timeout) = waiting
                    .cv
                    .wait_timeout_while(g, Duration::from_secs(30), |s| {
                        !matches!(s.stage, CoordStage::AwaitingEnd)
                    })
                    .unwrap();
                assert!(!timeout.timed_out());
                drop(g);
                background.cancel_project_jobs("A");
                unpoisoned(&waiting.inner).end_reply = Some((7, true, None));
                waiting.cv.notify_all();
            });
            let mut coordinator = UnityBridgeCoordinator::new(a.clone(), Duration::from_secs(30));
            let stopped = capture_project_coordinated(
                &history_root,
                None,
                git_exe.clone(),
                &project,
                None,
                CaptureReason::BeforeImport,
                false,
                Some(a.cancelled.clone()),
                None,
                &mut coordinator,
            );
            pause.join().unwrap();
            assert!(stopped.is_err());
            assert!(a.cancelled.load(Ordering::SeqCst));
            assert!(!b.cancelled.load(Ordering::SeqCst));
            assert_eq!(jobs.project_epoch("A"), 1);
            assert_eq!(jobs.project_epoch("B"), 0);
            assert!(matches!(unpoisoned(&a.inner).stage, CoordStage::Error(_)));

            // 3. Coordinated capture with matching generation (ok=true, gen=7) succeeds even with UnityLockfile!
            let run_coord = |reason: CaptureReason| {
                let handle = Arc::new(CoordHandle {
                    tracking_id: "B".into(),
                    cancelled: Arc::default(),
                    inner: Mutex::new(CoordSession {
                        start_generation: 7,
                        stage: CoordStage::Scanning,
                        end_reply: None,
                        updated_at: Instant::now(),
                    }),
                    cv: Condvar::new(),
                });
                let h_bg = handle.clone();
                let t = std::thread::spawn(move || {
                    loop {
                        let mut s = unpoisoned(&h_bg.inner);
                        if matches!(s.stage, CoordStage::AwaitingEnd) {
                            s.end_reply = Some((7, true, None));
                            h_bg.cv.notify_all();
                            break;
                        }
                        drop(s);
                        std::thread::sleep(Duration::from_millis(10));
                    }
                });
                let mut coord = UnityBridgeCoordinator::new(handle, Duration::from_secs(10));
                let res = capture_project_coordinated(
                    &history_root,
                    None,
                    git_exe.clone(),
                    &project,
                    Some("CoopProj"),
                    reason,
                    false,
                    None,
                    None,
                    &mut coord,
                );
                t.join().unwrap();
                res
            };

            fs::write(project.join("Assets/a.mat"), "Material:\n  m_Shader: {fileID: 1}\n    - _MainTex:\n        m_Texture: {fileID: 2}\n    - _Gloss: 0.1").unwrap();
            let c1 = run_coord(CaptureReason::BeforeImport).unwrap();
            assert!(c1.published);
            fs::write(project.join("Assets/a.mat"), "Material:\n  m_Shader: {fileID: 1}\n    - _MainTex:\n        m_Texture: {fileID: 3}\n    - _Gloss: 0.2").unwrap();
            fs::write(
                project.join("Packages/vpm-manifest.json"),
                br#"{"locked":{"test.pkg":{"version":"2.0.0"}}}"#,
            )
            .unwrap();
            fs::write(project.join("Assets/b.txt"), b"added").unwrap();
            let c2 = run_coord(CaptureReason::Manual).unwrap();
            assert!(c2.published);

            let store_path = PathBuf::from(&c1.store_path);

            // 4. Diff between c1 and c2
            let diff = diff_points_in_store(
                &history_root,
                git_exe.clone(),
                &store_path,
                &c1.point_id,
                &c2.point_id,
            )
            .unwrap();
            assert!(
                diff.entries
                    .iter()
                    .any(|e| e.path == "Assets/a.mat" && e.change == "changed")
            );
            assert!(
                diff.entries
                    .iter()
                    .any(|e| e.path == "Assets/b.txt" && e.change == "added")
            );

            assert!(
                diff.highlights
                    .iter()
                    .any(|h| h.contains("マテリアルを変更　a（_Gloss、メインテクスチャ）")),
                "{:?}",
                diff.highlights
            );
            assert!(
                diff.highlights
                    .iter()
                    .any(|h| h.contains("VPM に追加　test.pkg 2.0.0"))
            );
            let mut streamed = Vec::new();
            let verified = scan_points(
                &[history_root.clone()],
                git_exe.clone(),
                &store_path,
                true,
                None,
                |p, done, total| {
                    assert_eq!(done, streamed.len() + 1);
                    assert_eq!(total, 2);
                    streamed.push(p);
                },
            )
            .unwrap();
            assert_eq!(streamed, verified.points);
            assert_eq!(streamed[0].point_id, c2.point_id);

            // 5. Protect c1 -> logical_delete refused; unprotect -> logical_delete succeeds, reachability reflects dead point.
            let p1 = protect_point_in_store(
                &history_root,
                git_exe.clone(),
                &store_path,
                &c1.point_id,
                true,
            )
            .unwrap();
            assert!(p1.protected);
            assert!(
                logical_delete_point_in_store(
                    &history_root,
                    git_exe.clone(),
                    &store_path,
                    &c1.point_id,
                )
                .is_err()
            );
            let p1_un = protect_point_in_store(
                &history_root,
                git_exe.clone(),
                &store_path,
                &c1.point_id,
                false,
            )
            .unwrap();
            assert!(!p1_un.protected);
            logical_delete_point_in_store(
                &history_root,
                git_exe.clone(),
                &store_path,
                &c1.point_id,
            )
            .unwrap();
            let cap = reachability_in_store(&history_root, git_exe.clone(), &store_path).unwrap();
            assert_eq!(cap.live_point_count, 1);
            assert_eq!(cap.dead_point_count, 1);
            let size = folder_usage(&store_path).unwrap();
            assert!(size.large_file_bytes >= cap.total_cas_bytes);
            assert!(size.small_files_and_versions_bytes > 0 && size.management_bytes > 0);

            // 6. T01 bundled-Git DLL integrity check rejects incomplete bundle cleanly.
            let bad_bundle = tmp.path().join("bad-git-bundle");
            fs::create_dir_all(&bad_bundle).unwrap();
            fs::write(bad_bundle.join("git.exe"), b"stub").unwrap();
            fs::write(bad_bundle.join("zlib1.dll"), b"stub").unwrap();
            let err = verify_bundled_git_runtime(&bad_bundle.join("git.exe"), true).unwrap_err();
            assert!(err.contains("libiconv-2.dll"), "unexpected error: {err}");
        }

        fn make_unity_project(root: &Path, guid: &str, body_text: &str) {
            fs::create_dir_all(root.join("Assets")).unwrap();
            fs::create_dir_all(root.join("Packages")).unwrap();
            fs::create_dir_all(root.join("ProjectSettings")).unwrap();
            fs::write(root.join("Assets/avatar.mat"), body_text.as_bytes()).unwrap();
            fs::write(
                root.join("ProjectSettings/ProjectSettings.asset"),
                format!("PlayerSettings:\n  productGUID: {guid}\n"),
            )
            .unwrap();
        }

        #[test]
        fn repair_missing_broken_registry_ledger_and_relink_only_by_consent() {
            let temp = tempfile::tempdir().unwrap();
            let data = temp.path().join("data");
            let root = temp.path().join("history");
            let roots = std::slice::from_ref(&root);
            let p = temp.path().join("Avatar");
            make_unity_project(&p, "abc01234abc01234abc01234abc01234", "untouched");
            let git = test_git_exe();
            let first = start_project_in_root(
                &Mutex::new(()),
                &data,
                &root,
                roots,
                git.clone(),
                &p,
                None,
                None,
                "new",
                None,
                None,
                None,
                None,
            )
            .unwrap();
            let tid = &first.project.tracking_id;
            let primary = data.join("history_projects.json");
            let ledger = data.join("import_ledger.json");
            let store = PathBuf::from(first.project.store_path.as_ref().unwrap());
            let request = || UnityHistoryImportPlanBody {
                import_id: "pending".into(),
                project: p.to_string_lossy().into_owned(),
                tracking_id: tid.clone(),
                before_point_id: first.capture.point_id.clone(),
                package_names: vec!["test".into()],
                not_submitted: false,
            };
            assert!(apply_import_plan(&data, request()).unwrap());
            let active = fs::read(&primary).unwrap();
            set_project_state_in_data_dir(None, &data, tid, "pause", None).unwrap();
            fs::write(data.join("history_projects.json.bak"), &active).unwrap();
            fs::remove_file(&primary).unwrap();
            assert!(
                ProjectRegistry::load(&data)
                    .unwrap_err()
                    .starts_with("[履歴修復]")
            );
            assert!(apply_import_plan(&data, request()).is_err());
            fs::write(&ledger, b"{bad").unwrap();
            repair_tracking(&data, roots, &git).unwrap();
            let repaired = reconcile_registry(&data, Some(&git)).unwrap();
            assert!(!repaired.has_active());
            assert_eq!(
                repaired.projects[0].state,
                ProjectTrackingState::NeedsRelink
            );
            assert!(set_project_state_in_data_dir(None, &data, tid, "resume", None).is_err());
            assert!(set_project_state_in_data_dir(None, &data, tid, "pause", None).is_err());
            let uncertain = ImportLedger::load(&data).unwrap().unresolved();
            assert_eq!(uncertain.len(), 1);
            assert_eq!(uncertain[0].phase, "unknown");
            assert!(!mark_import_phase_in_data_dir(&data, "pending", "started").unwrap());
            assert!(!apply_import_plan(&data, request()).unwrap());
            assert!(
                fs::read_dir(&data).unwrap().flatten().any(|f| f
                    .file_name()
                    .to_string_lossy()
                    .ends_with(".damaged")
                    && fs::read(f.path()).unwrap() == b"{bad")
            );
            let relinked =
                set_project_state_in_data_dir(Some(&git), &data, tid, "relink", Some(&p)).unwrap();
            assert!(check_capture_target(&relinked, &p).is_ok());
            assert!(!apply_import_plan(&data, request()).unwrap());
            for f in [
                "history_projects.json",
                "history_projects.json.bak",
                "history_projects.json.prev",
            ] {
                fs::write(data.join(f), b"{bad").unwrap();
            }
            repair_tracking(&data, roots, &git).unwrap();
            let candidate = ProjectRegistry::load(&data).unwrap().projects.remove(0);
            assert_eq!(candidate.state, ProjectTrackingState::NeedsRelink);
            assert_eq!(candidate.store_binding, first.project.store_binding);
            assert_eq!(candidate.store_path, first.project.store_path);
            assert!(repair_tracking(&data, roots, &git).is_err());
            let rec = set_project_state_in_data_dir(
                Some(&git),
                &data,
                &candidate.tracking_id,
                "relink",
                Some(&p),
            )
            .unwrap();
            assert_eq!(rec.state, ProjectTrackingState::Active);
            assert_eq!(
                list_points_in_roots(roots, git, &store, false)
                    .unwrap()
                    .points
                    .len(),
                1
            );
        }

        #[test]
        fn reject_duplicate_project_and_swapped_store_before_writes() {
            let temp = tempfile::tempdir().unwrap();
            let data = temp.path().join("data");
            let root = temp.path().join("history");
            let roots = std::slice::from_ref(&root);
            let a = temp.path().join("A");
            let b = temp.path().join("B");
            let c = temp.path().join("C");
            let git = test_git_exe();
            for (i, p) in [&a, &b, &c].iter().enumerate() {
                make_unity_project(p, "abc01234abc01234abc01234abc01234", &format!("mat {i}"));
            }
            let lock = Mutex::new(());
            let start = |p: &Path, sp: Option<&Path>| {
                start_project_in_root(
                    &lock,
                    &data,
                    &root,
                    roots,
                    git.clone(),
                    p,
                    None,
                    None,
                    if sp.is_some() { "relink" } else { "new" },
                    sp,
                    None,
                    None,
                    None,
                )
            };
            let aa = start(&a, None).unwrap().project;
            let bb = start(&b, None).unwrap().project;
            let sa = PathBuf::from(aa.store_path.as_deref().unwrap());
            let sb = PathBuf::from(bb.store_path.as_deref().unwrap());
            let hints = fs::read(sa.join("local_hints.json")).unwrap();
            let registry = fs::read(data.join("history_projects.json")).unwrap();
            assert!(
                set_project_state_in_data_dir(
                    Some(&git),
                    &data,
                    &aa.tracking_id,
                    "relink",
                    Some(&b)
                )
                .is_err()
            );
            assert!(start(&c, Some(&sa)).is_err());
            assert!(start(&b, None).is_err());
            assert_eq!(hints, fs::read(sa.join("local_hints.json")).unwrap());
            assert_eq!(
                registry,
                fs::read(data.join("history_projects.json")).unwrap()
            );
            let held = root.join("held");
            fs::rename(&sa, &held).unwrap();
            let capture = || {
                capture_project_with_store(
                    &root,
                    Some(&sa),
                    Some(&data),
                    git.clone(),
                    &a,
                    None,
                    CaptureReason::Manual,
                    None,
                    None,
                    None,
                    None,
                )
            };
            assert!(capture().is_err());
            assert!(!sa.exists());
            fs::create_dir(&sa).unwrap();
            fs::copy(held.join("store.json"), sa.join("store.json")).unwrap();
            assert!(capture().is_err());
            assert_eq!(fs::read_dir(&sa).unwrap().count(), 1);
            fs::rename(&sa, root.join("copy")).unwrap();
            fs::rename(&sb, &sa).unwrap();
            let before = snapshot_tree(&sa);
            assert!(capture().is_err());
            assert!(
                set_project_state_in_data_dir(
                    Some(&git),
                    &data,
                    &aa.tracking_id,
                    "relink",
                    Some(&a)
                )
                .is_err()
            );
            assert_eq!(before, snapshot_tree(&sa));
            fs::rename(&sa, &sb).unwrap();
            fs::rename(&held, &sa).unwrap();
            assert!(check_capture_target(&aa, &a).is_ok());
            fs::rename(&a, temp.path().join("removed")).unwrap();
            fs::rename(&c, &a).unwrap();
            assert!(check_capture_target(&aa, &a).is_err());
            assert!(capture().is_err());
            assert_eq!(
                list_points_in_roots(roots, git, &sa, false)
                    .unwrap()
                    .points
                    .len(),
                1
            );
        }

        #[test]
        fn parallel_starts_preserve_other_project_updates_and_saved_dependencies() {
            let tmp = tempfile::tempdir().unwrap();
            let data = tmp.path().join("appdata");
            let root = data.join("history");
            let lock = Arc::new(Mutex::new(()));
            let git = test_git_exe();
            let paths = ["A", "B", "C"].map(|name| tmp.path().join(name));
            for (i, project) in paths.iter().enumerate() {
                make_unity_project(project, &format!("{i:032x}"), "original");
            }
            let start = |path: &Path, cb| {
                start_project_in_root(
                    &lock,
                    &data,
                    &root,
                    std::slice::from_ref(&root),
                    git.clone(),
                    path,
                    None,
                    None,
                    "new",
                    None,
                    None,
                    None,
                    cb,
                )
                .unwrap()
            };
            let a = &paths[0];
            fs::create_dir_all(a.join("Packages/com.example.test")).unwrap();
            fs::write(
                a.join("Packages/vpm-manifest.json"),
                r#"{"locked":{"com.example.test":{"version":"1.0.0"}}}"#,
            )
            .unwrap();
            fs::write(
                a.join("Packages/com.example.test/package.json"),
                r#"{"name":"com.example.test","version":"1.0.0"}"#,
            )
            .unwrap();
            let b = start(&paths[1], None);
            let during_walk = {
                let lock = lock.clone();
                let data = data.clone();
                let id = b.project.tracking_id.clone();
                Arc::new(move |p: libmanor_history::ProgressUpdate| {
                    if p.stage == "walk" {
                        let _guard = unpoisoned(&lock);
                        set_project_state_in_data_dir(None, &data, &id, "pause", None).unwrap();
                    }
                })
            };
            let started = std::thread::scope(|scope| {
                let c = scope.spawn(|| start(&paths[2], None));
                let a = start(a, Some(during_walk));
                assert!(c.join().unwrap().capture.published);
                a
            });
            let registry = ProjectRegistry::load(&data).unwrap();
            assert_eq!(registry.projects.len(), 3);
            for rec in registry.projects {
                assert_eq!(
                    rec.state,
                    if rec.tracking_id == b.project.tracking_id {
                        ProjectTrackingState::Paused
                    } else {
                        ProjectTrackingState::Active
                    }
                );
            }
            fs::write(
                a.join("Packages/vpm-manifest.json"),
                r#"{"locked":{"com.example.new":{"version":"2.0.0"}}}"#,
            )
            .unwrap();
            let sp = PathBuf::from(started.capture.store_path);
            let (plan, _) = plan_export_in_roots(
                std::slice::from_ref(&root),
                git.clone(),
                &sp,
                &started.capture.point_id,
                &tmp.path().join("restore"),
                None,
            )
            .unwrap();
            assert_eq!(plan.dependency_status, "ok");
            assert_eq!(plan.workspace_dependency_status, "missing");

            let moved = tmp.path().join("legacy-relink");
            fs::rename(a, &moved).unwrap();
            let mut reg = ProjectRegistry::load(&data).unwrap();
            reg.find_by_id_mut(&started.project.tracking_id)
                .unwrap()
                .project_path = moved.to_string_lossy().into_owned();
            reg.save(&data).unwrap();
            sync_registered_input(&data, std::slice::from_ref(&root), &git, &sp, false).unwrap();
            assert!(
                plan_export_in_roots(
                    &[root],
                    git,
                    &sp,
                    &started.capture.point_id,
                    &moved.join("rescue"),
                    None
                )
                .is_err()
            );
        }

        #[test]
        fn project_usage_counts_the_working_folder_separately_and_rejects_a_replacement() {
            let tmp = tempfile::tempdir().unwrap();
            let data = tmp.path().join("data");
            let store = data.join("history/a");
            let root = tmp.path().join("project");
            make_unity_project(&root, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "mat");
            fs::create_dir_all(&store).unwrap();
            fs::write(store.join("other"), [0u8; 100]).unwrap();
            assert_eq!(project_usage(&data, &store), None);
            let mut reg = ProjectRegistry::load(&data).unwrap();
            reg.projects.push(TrackedProjectRecord {
                store_binding: None,
                tracking_id: "a".into(),
                project_path: root.to_string_lossy().into_owned(),
                display_name: "a".into(),
                fingerprint: compute_fingerprint(&root),
                store_path: Some(store.to_string_lossy().into_owned()),
                custom_history_root: None,
                state: ProjectTrackingState::Paused,
                pending_op_id: None,
                pending_relink: false,
                needs_relink_reason: None,
                unity_was_running: false,
                session_backup_id: None,
                backup_recovery_pending: false,
                backup_recovery_id: None,
                backup: Default::default(),
                last_captured_at: None,
                last_reason: None,
                last_error: None,
            });
            reg.save(&data).unwrap();
            let original = 3 + fs::metadata(root.join("ProjectSettings/ProjectSettings.asset"))
                .unwrap()
                .len();
            assert_eq!(project_usage(&data, &store), Some(original));
            fs::create_dir(root.join("Library")).unwrap();
            fs::write(root.join("Library/cache"), [0u8; 50]).unwrap();
            assert_eq!(project_usage(&data, &store), Some(original + 50));
            make_unity_project(&root, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "other");
            assert_eq!(project_usage(&data, &store), None);
        }

        #[test]
        fn p0_acceptance_per_project_lifecycle_init_failure_custom_root_and_reconcile() {
            let git_exe = test_git_exe();
            let tmp = tempfile::tempdir().unwrap();
            let data_dir = tmp.path().join("appdata");
            let default_root = data_dir.join("local-history");
            let custom_root = tmp.path().join("custom-history-drive");
            let proj_a = tmp.path().join("AvatarA");
            let proj_b = tmp.path().join("AvatarB");
            make_unity_project(&proj_a, "aaaa1111aaaa1111aaaa1111aaaa1111", "mat: A-v1");
            make_unity_project(&proj_b, "bbbb2222bbbb2222bbbb2222bbbb2222", "mat: B-v1");

            // Scenario 1 & 6: Preview shows scope, free space, and explicit non-guaranteed paths (direct "Unity で開く").
            let preview = preview_init_for_project(
                &git_exe,
                &[default_root.clone()],
                &default_root,
                &proj_a,
                None,
                true,
                None,
            )
            .unwrap();
            assert_eq!(
                preview.target_folders,
                vec!["Assets", "Packages", "ProjectSettings"]
            );
            assert!(preview.estimated_files >= 2);
            assert!(preview.destination_free_bytes.is_some());
            assert!(
                preview
                    .non_guaranteed_paths
                    .iter()
                    .any(|p| p.contains("Unity で開く"))
            );

            // Scenario 3: Initial failure (Unity actively running with exclusive lock) leaves project untracked (NOT Active).
            fs::create_dir_all(proj_a.join("Temp")).unwrap();
            {
                use std::os::windows::fs::OpenOptionsExt;
                let _lock = fs::OpenOptions::new()
                    .write(true)
                    .create(true)
                    .share_mode(0)
                    .open(proj_a.join("Temp/UnityLockfile"))
                    .unwrap();
                assert!(
                    start_project_in_root(
                        &Mutex::new(()),
                        &data_dir,
                        &default_root,
                        &[default_root.clone()],
                        git_exe.clone(),
                        &proj_a,
                        Some("アバターA"),
                        None,
                        "new",
                        None,
                        None,
                        None,
                        None,
                    )
                    .is_err()
                );
                assert!(
                    ProjectRegistry::load(&data_dir)
                        .unwrap()
                        .projects
                        .is_empty()
                );
            }
            fs::remove_file(proj_a.join("Temp/UnityLockfile")).unwrap();

            // Retry with custom destination root -> transitions cleanly to Active; Project B remains untracked (0 records).
            let started = start_project_in_root(
                &Mutex::new(()),
                &data_dir,
                &default_root,
                &[default_root.clone()],
                git_exe.clone(),
                &proj_a,
                Some("アバターA"),
                Some(&custom_root),
                "new",
                None,
                None,
                None,
                None,
            )
            .unwrap();
            assert_eq!(started.project.state, ProjectTrackingState::Active);
            assert!(started.capture.published);
            assert_eq!(started.project.last_reason.as_deref(), Some("initial"));
            let reg = ProjectRegistry::load(&data_dir).unwrap();
            assert_eq!(reg.projects.len(), 1);
            assert!(
                reg.find_by_path(&path_norm_key(&proj_b.to_string_lossy()))
                    .is_none()
            );

            // Multi-root listing discovers custom_root store!
            let listed = list_stores_in_roots(
                &[default_root.clone(), custom_root.clone()],
                git_exe.clone(),
            )
            .unwrap();
            assert_eq!(listed.stores.len(), 1);

            // Scenario 2: Pause -> Resume -> Untrack (store files remain intact on disk!).
            let paused = set_project_state_in_data_dir(
                None,
                &data_dir,
                &started.project.tracking_id,
                "pause",
                None,
            )
            .unwrap();
            assert_eq!(paused.state, ProjectTrackingState::Paused);
            let resumed = set_project_state_in_data_dir(
                None,
                &data_dir,
                &started.project.tracking_id,
                "resume",
                None,
            )
            .unwrap();
            assert_eq!(resumed.state, ProjectTrackingState::Active);

            // Scenario 3 (restart reconciliation): simulated Initializing with published store promotes to Active;
            // simulated Initializing with empty store stays Initializing!
            {
                let mut r = ProjectRegistry::load(&data_dir).unwrap();
                r.find_by_id_mut(&started.project.tracking_id)
                    .unwrap()
                    .state = ProjectTrackingState::Initializing;
                r.find_by_id_mut(&started.project.tracking_id)
                    .unwrap()
                    .pending_op_id = Some("wrong-operation".into());
                r.save(&data_dir).unwrap();
                assert_eq!(
                    reconcile_registry(&data_dir, Some(&git_exe))
                        .unwrap()
                        .projects[0]
                        .state,
                    ProjectTrackingState::Initializing
                );
                r.find_by_id_mut(&started.project.tracking_id)
                    .unwrap()
                    .pending_op_id = Some(started.capture.op_id.clone());
                r.projects.push(TrackedProjectRecord {
                    store_binding: None,
                    tracking_id: "proj_dead01".to_string(),
                    project_path: proj_b.to_string_lossy().into_owned(),
                    display_name: "未完B".to_string(),
                    fingerprint: compute_fingerprint(&proj_b),
                    store_path: Some(
                        default_root
                            .join("proj_dead01")
                            .to_string_lossy()
                            .into_owned(),
                    ),
                    custom_history_root: None,
                    state: ProjectTrackingState::Initializing,
                    pending_op_id: Some("op-pending".to_string()),
                    pending_relink: false,
                    needs_relink_reason: None,
                    unity_was_running: false,
                    session_backup_id: None,
                    backup_recovery_pending: false,
                    backup_recovery_id: None,
                    backup: Default::default(),
                    last_captured_at: None,
                    last_reason: None,
                    last_error: None,
                });
                r.save(&data_dir).unwrap();
            }
            let reconciled = reconcile_registry(&data_dir, Some(&git_exe)).unwrap();
            assert_eq!(
                reconciled
                    .projects
                    .iter()
                    .find(|p| p.tracking_id == started.project.tracking_id)
                    .unwrap()
                    .state,
                ProjectTrackingState::Active
            );
            assert_eq!(
                reconciled
                    .projects
                    .iter()
                    .find(|p| p.tracking_id == "proj_dead01")
                    .unwrap()
                    .state,
                ProjectTrackingState::Initializing
            );

            let sp = PathBuf::from(started.project.store_path.as_ref().unwrap());
            let moved = tmp.path().join("MovedA");
            fs::rename(&proj_a, &moved).unwrap();
            let only = tmp.path().join("limited");
            let next = tmp.path().join("next");
            let roots = std::slice::from_ref(&custom_root);
            confirm_rescue_input(&data_dir, roots, git_exe.clone(), &sp, None, Some(&only))
                .unwrap();
            let (_, limited) = plan_export_in_roots(
                roots,
                git_exe.clone(),
                &sp,
                &started.capture.point_id,
                &only,
                None,
            )
            .unwrap();
            export_confirmed_plan_in_roots(roots, git_exe.clone(), limited, None, None).unwrap();
            fs::rename(&moved, &proj_a).unwrap();
            sync_registered_input(&data_dir, roots, &git_exe, &sp, true).unwrap();
            assert!(
                plan_export_in_roots(
                    roots,
                    git_exe.clone(),
                    &sp,
                    &started.capture.point_id,
                    &next,
                    None
                )
                .is_err()
            );
            set_project_state_in_data_dir(
                Some(&git_exe),
                &data_dir,
                &started.project.tracking_id,
                "relink",
                Some(&proj_a),
            )
            .unwrap();
            plan_export_in_roots(
                roots,
                git_exe.clone(),
                &sp,
                &started.capture.point_id,
                &next,
                None,
            )
            .unwrap();
            fs::rename(&proj_a, &moved).unwrap();
            set_project_state_in_data_dir(
                Some(&git_exe),
                &data_dir,
                &started.project.tracking_id,
                "relink",
                Some(&moved),
            )
            .unwrap();
            assert!(
                plan_export_in_roots(
                    &[custom_root.clone()],
                    git_exe.clone(),
                    &sp,
                    &started.capture.point_id,
                    &moved.join("Rescue"),
                    None
                )
                .is_err()
            );
            fs::write(moved.join("Assets/avatar.mat"), "edited after move").unwrap();
            let (plan, _) = plan_export_in_roots(
                std::slice::from_ref(&custom_root),
                git_exe.clone(),
                &sp,
                &started.capture.point_id,
                &tmp.path().join("safe"),
                None,
            )
            .unwrap();
            assert!(
                plan.workspace_diff
                    .iter()
                    .any(|d| d.path == "Assets/avatar.mat")
            );
            // The settings rescue route remains usable without a registry or a working DB.
            let registry_path = data_dir.join("history_projects.json");
            let saved = fs::read(&registry_path).unwrap();
            fs::write(&registry_path, "{truncated").unwrap();
            let roots = std::slice::from_ref(&custom_root);
            assert!(sync_registered_input(&data_dir, roots, &git_exe, &sp, false).is_err());
            sync_registered_input(&data_dir, roots, &git_exe, &sp, true).unwrap();
            assert!(
                plan_export_in_roots(
                    roots,
                    git_exe.clone(),
                    &sp,
                    &started.capture.point_id,
                    &moved.join("Assets/Rescue"),
                    None
                )
                .is_err()
            );
            let destination = tmp.path().join("external");
            let (_, plan) = plan_export_in_roots(
                roots,
                git_exe.clone(),
                &sp,
                &started.capture.point_id,
                &destination,
                None,
            )
            .unwrap();
            sync_registered_input(&data_dir, roots, &git_exe, &sp, true).unwrap();
            export_confirmed_plan_in_roots(roots, git_exe.clone(), plan, None, None).unwrap();
            assert_eq!(
                fs::read(destination.join("Assets/avatar.mat")).unwrap(),
                b"mat: A-v1"
            );
            assert_eq!(
                fs::read(moved.join("Assets/avatar.mat")).unwrap(),
                b"edited after move"
            );
            let dest2 = tmp.path().join("resumed");
            let (_, second) = plan_export_in_roots(
                roots,
                git_exe.clone(),
                &sp,
                &started.capture.point_id,
                &dest2,
                None,
            )
            .unwrap();
            let id = second.export_id.clone();
            assert!(
                export_confirmed_plan_in_roots(
                    roots,
                    git_exe.clone(),
                    second,
                    Some(Arc::new(AtomicBool::new(true))),
                    None
                )
                .is_err()
            );
            sync_registered_input(&data_dir, roots, &git_exe, &sp, true).unwrap();
            // Interrupt a resumed export from its first progress event, then resume
            // the same stage to completion with a fresh job.
            let jobs = Arc::new(LocalHistoryState::default());
            let key = format!("export:{id}");
            let cancel = jobs.register_job(key.clone());
            let signal = jobs.clone();
            let cancel_key = key.clone();
            let interrupted = resume_export_in_roots(
                roots,
                git_exe.clone(),
                &sp,
                &id,
                cancel.clone(),
                Arc::new(move |update| {
                    if update.stage == "export" && update.total > 0 {
                        assert!(signal.cancel_job(&cancel_key));
                    }
                }),
            );
            assert!(cancel.load(Ordering::SeqCst));
            assert!(interrupted.is_err());
            assert!(!dest2.exists());
            jobs.finish_job(&key);
            assert!(!jobs.cancel_job(&key));
            let resumed = resume_export_in_roots(
                roots,
                git_exe.clone(),
                &sp,
                &id,
                jobs.register_job(key.clone()),
                Arc::new(|_| {}),
            )
            .unwrap();
            jobs.finish_job(&key);
            assert_eq!(
                fs::read(resumed.join("Assets/avatar.mat")).unwrap(),
                b"mat: A-v1"
            );
            assert_eq!(fs::read(&registry_path).unwrap(), b"{truncated");
            let hints = sp.join("local_hints.json");
            let blocked = moved.join("Assets/Rescue");
            let check_blocked = || {
                assert!(
                    plan_export_in_roots(
                        roots,
                        git_exe.clone(),
                        &sp,
                        &started.capture.point_id,
                        &blocked,
                        None
                    )
                    .is_err()
                );
                assert!(!blocked.exists());
            };
            for registry in [b"{truncated".as_slice(), saved.as_slice()] {
                fs::write(&registry_path, registry).unwrap();
                fs::write(&hints, b"{").unwrap();
                assert!(sync_registered_input(&data_dir, roots, &git_exe, &sp, true).is_err());
                confirm_rescue_input(&data_dir, roots, git_exe.clone(), &sp, Some(&moved), None)
                    .unwrap();
                sync_registered_input(&data_dir, roots, &git_exe, &sp, true).unwrap();
                check_blocked();
                assert_eq!(fs::read(&registry_path).unwrap(), registry);
                let external = tmp.path().join(format!("fixed-{}", registry.len()));
                let (_, plan) = plan_export_in_roots(
                    roots,
                    git_exe.clone(),
                    &sp,
                    &started.capture.point_id,
                    &external,
                    None,
                )
                .unwrap();
                export_confirmed_plan_in_roots(roots, git_exe.clone(), plan, None, None).unwrap();
                assert_eq!(
                    fs::read(external.join("Assets/avatar.mat")).unwrap(),
                    b"mat: A-v1"
                );
            }
            // Untrack removes tracking without deleting history store files.
            set_project_state_in_data_dir(
                None,
                &data_dir,
                &started.project.tracking_id,
                "untrack",
                None,
            )
            .unwrap();
            assert!(sp.join("store.json").is_file());
            fs::remove_file(&hints).unwrap();
            for registry in [None, Some("{"), Some(r#"{"version":1,"projects":[]}"#)] {
                sync_registered_input(&data_dir, roots, &git_exe, &sp, true).unwrap();
                check_blocked();
                match registry {
                    None => fs::remove_file(&registry_path).unwrap(),
                    Some(bytes) => fs::write(&registry_path, bytes).unwrap(),
                }
            }
            sync_registered_input(&data_dir, roots, &git_exe, &sp, true).unwrap();
            check_blocked();
            assert!(
                confirm_rescue_input(&data_dir, roots, git_exe.clone(), &sp, None, Some(&blocked))
                    .is_err()
            );
            let isolated = tmp.path().join("isolated");
            confirm_rescue_input(
                &data_dir,
                roots,
                git_exe.clone(),
                &sp,
                None,
                Some(&isolated),
            )
            .unwrap();
            check_blocked();
            let (_, plan) = plan_export_in_roots(
                roots,
                git_exe.clone(),
                &sp,
                &started.capture.point_id,
                &isolated,
                None,
            )
            .unwrap();
            export_confirmed_plan_in_roots(roots, git_exe.clone(), plan, None, None).unwrap();
            assert_eq!(
                fs::read(isolated.join("Assets/avatar.mat")).unwrap(),
                b"mat: A-v1"
            );
        }

        #[test]
        fn untracked_relink_start_lifts_limit_only_for_published_initial_even_after_restart() {
            let tmp = tempfile::tempdir().unwrap();
            let data = tmp.path().join("data");
            let root = data.join("history");
            let roots = std::slice::from_ref(&root);
            let git = test_git_exe();
            let project = tmp.path().join("Avatar");
            let moved = tmp.path().join("hidden");
            let limited = tmp.path().join("B");
            let outside = tmp.path().join("C");
            make_unity_project(&project, "11112222333344445555666677778888", "original");
            let lock = Mutex::new(());
            let start = |store: Option<&Path>, cancel, progress| {
                start_project_in_root(
                    &lock,
                    &data,
                    &root,
                    roots,
                    git.clone(),
                    &project,
                    None,
                    None,
                    if store.is_some() { "relink" } else { "new" },
                    store,
                    None,
                    cancel,
                    progress,
                )
            };
            let first = start(None, None, None).unwrap();
            let store = PathBuf::from(&first.capture.store_path);
            set_project_state_in_data_dir(None, &data, &first.project.tracking_id, "untrack", None)
                .unwrap();
            fs::rename(&project, &moved).unwrap();
            confirm_rescue_input(&data, roots, git.clone(), &store, None, Some(&limited)).unwrap();
            let plan = |id: &str, dest: &Path| {
                plan_export_in_roots(roots, git.clone(), &store, id, dest, None)
            };
            let export = |id: &str, dest: &Path| {
                let (_, confirmed) = plan(id, dest).unwrap();
                export_confirmed_plan_in_roots(roots, git.clone(), confirmed, None, None).unwrap();
            };
            export(&first.capture.point_id, &limited);
            fs::rename(&moved, &project).unwrap();
            let preview =
                preview_init_for_project(&git, roots, &root, &project, None, true, None).unwrap();
            assert_eq!(
                preview.existing_store_path,
                Some(first.capture.store_path.clone())
            );
            assert!(start(Some(&store), Some(Arc::new(AtomicBool::new(true))), None).is_err());
            assert!(plan(&first.capture.point_id, &outside).is_err());
            assert!(ProjectRegistry::load(&data).unwrap().projects.is_empty());
            fs::write(project.join("Assets/avatar.mat"), "after relink").unwrap();

            // Capture the exact durable state before the app finalizes the initial
            // point, then replay that crash boundary on the published store.
            let saved = Arc::new(Mutex::new(None));
            let before = {
                let saved = saved.clone();
                let data = data.clone();
                Arc::new(move |p: libmanor_history::ProgressUpdate| {
                    if p.stage == "walk" {
                        *saved.lock().unwrap() = Some(ProjectRegistry::load(&data).unwrap());
                    }
                })
            };
            let hints = store.join("local_hints.json");
            let restricted = fs::read(&hints).unwrap();
            let linked = start(Some(&store), None, Some(before)).unwrap();
            assert!(linked.capture.published && !linked.project.pending_relink);
            assert_eq!(linked.project.state, ProjectTrackingState::Active);
            let latest = &linked.capture.point_id;
            assert!(plan(latest, &outside).is_ok());
            let mut snapshot = saved.lock().unwrap().take().unwrap();
            assert!(snapshot.projects[0].pending_relink);
            assert_eq!(
                snapshot.projects[0].pending_op_id.as_deref(),
                Some(linked.capture.op_id.as_str())
            );
            fs::write(&hints, &restricted).unwrap();
            // A published initial survives a move between publication and restart.
            snapshot.save(&data).unwrap();
            fs::rename(&project, &moved).unwrap();
            for _ in 0..2 {
                let state = reconcile_registry(&data, Some(&git)).unwrap();
                assert_eq!(state.projects[0].state, ProjectTrackingState::NeedsRelink);
                assert!(state.projects[0].pending_op_id.is_none());
            }
            assert!(plan(latest, &outside).is_err());
            fs::rename(&moved, &project).unwrap();
            // Legacy and ordinary initial captures cannot grant relink consent.
            snapshot.projects[0].pending_relink = false;
            snapshot.save(&data).unwrap();
            reconcile_registry(&data, Some(&git)).unwrap();
            assert!(plan(latest, &outside).is_err());
            snapshot.projects[0].pending_relink = true;
            snapshot.save(&data).unwrap();
            for _ in 0..2 {
                let state = reconcile_registry(&data, Some(&git)).unwrap();
                assert_eq!(state.projects[0].state, ProjectTrackingState::Active);
                assert!(!state.projects[0].pending_relink);
            }
            assert!(plan(latest, &project.join("Assets/Rescue")).is_err());
            assert!(plan(latest, &limited).is_err());
            export(latest, &outside);
            assert_eq!(
                fs::read(outside.join("Assets/avatar.mat")).unwrap(),
                b"after relink"
            );
            assert_eq!(
                fs::read(limited.join("Assets/avatar.mat")).unwrap(),
                b"original"
            );
        }

        #[test]
        fn p0_acceptance_r13_ledger_same_content_events_path_swap_and_l05_restore_plan() {
            let git_exe = test_git_exe();
            let tmp = tempfile::tempdir().unwrap();
            let data_dir = tmp.path().join("appdata");
            let history_root = data_dir.join("local-history");
            let proj = tmp.path().join("AvatarSwapTest");
            make_unity_project(&proj, "11112222333344445555666677778888", "mat: original");
            // Add a VPM manifest referencing a missing package for Scenario 10!
            fs::write(
                proj.join("Packages/vpm-manifest.json"),
                r#"{"locked":{"com.example.missing-gimmick":{"version":"1.0.0"}}}"#,
            )
            .unwrap();

            let started = start_project_in_root(
                &Mutex::new(()),
                &data_dir,
                &history_root,
                &[history_root.clone()],
                git_exe.clone(),
                &proj,
                Some("スワップ検証"),
                None,
                "new",
                None,
                None,
                None,
                None,
            )
            .unwrap();
            let old_store = PathBuf::from(started.project.store_path.as_ref().unwrap());

            // Scenario 8: Same-content BeforeImport -> OnExit preserves BOTH events with distinct reasons!
            let cap_before = capture_project_with_store(
                &history_root,
                Some(&old_store),
                Some(&data_dir),
                git_exe.clone(),
                &proj,
                Some("スワップ検証"),
                CaptureReason::BeforeImport,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            let cap_exit = capture_project_with_store(
                &history_root,
                Some(&old_store),
                Some(&data_dir),
                git_exe.clone(),
                &proj,
                Some("スワップ検証"),
                CaptureReason::OnExit,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            assert!(cap_before.published && cap_exit.published);
            assert_ne!(cap_before.point_id, cap_exit.point_id);
            let pts =
                list_points_in_roots(&[history_root.clone()], git_exe.clone(), &old_store, false)
                    .unwrap();
            assert_eq!(pts.points.len(), 3);
            assert!(pts.points.iter().any(|p| p.reason == "before_import"));
            assert!(pts.points.iter().any(|p| p.reason == "on_exit"));

            // Scenario 7 (R13): Durable import ledger survives restart when completion response is lost.
            record_import_plan_in_data_dir(
                &data_dir,
                "imp_r13_001".to_string(),
                proj.to_string_lossy().into_owned(),
                Some(started.project.tracking_id.clone()),
                old_store.to_string_lossy().into_owned(),
                cap_before.point_id.clone(),
                vec!["OutfitPack.unitypackage".to_string()],
            )
            .unwrap();
            mark_import_phase_in_data_dir(&data_dir, "imp_r13_001", "started").unwrap();
            let reloaded_ledger = ImportLedger::load(&data_dir).unwrap();
            let unresolved = reloaded_ledger.unresolved();
            assert_eq!(unresolved.len(), 1);
            assert_eq!(unresolved[0].before_point_id, cap_before.point_id);
            assert_eq!(unresolved[0].phase, "started");

            // Scenario 10 (part A): Workspace modified + missing VPM dep -> plan separates file restorability from dependency status and shows workspace diff!
            fs::write(proj.join("Assets/avatar.mat"), b"mat: modified-now").unwrap();
            let dest1 = tmp.path().join("RestoreWithDepMissing");
            let pkg = proj.join("Packages/com.example.missing-gimmick");
            fs::create_dir_all(&pkg).unwrap();
            fs::write(
                pkg.join("package.json"),
                r#"{"name":"com.example.missing-gimmick","version":"1.0.0"}"#,
            )
            .unwrap();
            let (plan1, confirmed1) = plan_export_in_roots(
                &[history_root.clone()],
                git_exe.clone(),
                &old_store,
                &cap_before.point_id,
                &dest1,
                Some(&proj),
            )
            .unwrap();
            assert_eq!(
                plan1.missing_count, 0,
                "files themselves are 100% restorable"
            );
            assert_eq!(plan1.dependency_status, "missing");
            assert_eq!(plan1.workspace_dependency_status, "ok");
            assert!(plan1.workspace_diff_available);
            assert!(
                plan1
                    .workspace_diff
                    .iter()
                    .any(|d| d.path == "Assets/avatar.mat" && d.change == "changed")
            );
            export_confirmed_plan_in_roots(
                &[history_root.clone()],
                git_exe.clone(),
                confirmed1,
                None,
                None,
            )
            .unwrap();
            assert_eq!(
                fs::read(dest1.join("Assets/avatar.mat")).unwrap(),
                b"mat: original"
            );
            ack_import_alert_in_data_dir(&data_dir, "imp_r13_001").unwrap();
            assert!(
                ImportLedger::load(&data_dir)
                    .unwrap()
                    .unresolved()
                    .is_empty()
            );

            // Scenario 9: Replace same path with a DIFFERENT Unity project -> NeedsRelink (0 mixing into old store!).
            fs::remove_dir_all(&proj).unwrap();
            make_unity_project(
                &proj,
                "99998888777766665555444433332222",
                "mat: brand-new-project",
            );
            let rec_after_swap = reconcile_registry(&data_dir, Some(&git_exe)).unwrap();
            let swapped_rec = rec_after_swap
                .projects
                .iter()
                .find(|p| p.tracking_id == started.project.tracking_id)
                .unwrap();
            assert_eq!(swapped_rec.state, ProjectTrackingState::NeedsRelink);
            assert!(swapped_rec.needs_relink_reason.is_some());

            // Starting a fresh history for the replacement project uses a DIFFERENT store dir -> zero mixing!
            let started_new = start_project_in_root(
                &Mutex::new(()),
                &data_dir,
                &history_root,
                &[history_root.clone()],
                git_exe.clone(),
                &proj,
                Some("別プロジェクト"),
                None,
                "new",
                None,
                None,
                None,
                None,
            )
            .unwrap();
            let new_store = PathBuf::from(started_new.project.store_path.as_ref().unwrap());
            assert_ne!(new_store, old_store, "must never mix into old store");
            assert_eq!(
                list_points_in_roots(&[history_root.clone()], git_exe.clone(), &old_store, false)
                    .unwrap()
                    .points
                    .len(),
                3,
                "old store remains untouched"
            );

            // Scenario 10 (part B): Original folder gone -> workspace_diff_available == false, still restores cleanly!
            fs::remove_dir_all(&proj).unwrap();
            let dest2 = tmp.path().join("RestoreWithoutOriginalWorkspace");
            let (plan2, confirmed2) = plan_export_in_roots(
                &[history_root.clone()],
                git_exe.clone(),
                &old_store,
                &cap_before.point_id,
                &dest2,
                None,
            )
            .unwrap();
            assert!(!plan2.workspace_diff_available);
            assert_eq!(plan2.missing_count, 0);
            export_confirmed_plan_in_roots(&[history_root], git_exe, confirmed2, None, None)
                .unwrap();
            assert_eq!(
                fs::read(dest2.join("Assets/avatar.mat")).unwrap(),
                b"mat: original"
            );
        }

        #[test]
        fn p0_abnormal_termination_stale_lockfile_on_resume_and_cancel_recovery() {
            use std::os::windows::fs::OpenOptionsExt;
            let git_exe = test_git_exe();
            let tmp = tempfile::tempdir().unwrap();
            let data_dir = tmp.path().join("appdata");
            let history_root = data_dir.join("local-history");
            let proj = tmp.path().join("CrashResumeAvatar");
            make_unity_project(
                &proj,
                "cafe0000cafe0000cafe0000cafe0000",
                "mat: before-crash",
            );

            let started = start_project_in_root(
                &Mutex::new(()),
                &data_dir,
                &history_root,
                &[history_root.clone()],
                git_exe.clone(),
                &proj,
                Some("異常終了検証"),
                None,
                "new",
                None,
                None,
                None,
                None,
            )
            .unwrap();
            let store_path = PathBuf::from(started.project.store_path.as_ref().unwrap());

            // 1. Active exclusive lock -> Locked -> uncoordinated capture blocked.
            fs::create_dir_all(proj.join("Temp")).unwrap();
            let lock_path = proj.join("Temp/UnityLockfile");
            {
                let _held = fs::OpenOptions::new()
                    .write(true)
                    .create(true)
                    .share_mode(0)
                    .open(&lock_path)
                    .unwrap();
                assert_eq!(unity_lock_state(&proj), UnityLockState::Locked);
                assert!(
                    capture_project_with_store(
                        &history_root,
                        Some(&store_path),
                        Some(&data_dir),
                        git_exe.clone(),
                        &proj,
                        Some("異常終了検証"),
                        CaptureReason::OnResume,
                        None,
                        None,
                        None,
                        None,
                    )
                    .is_err()
                );
            }

            // 2. Simulate abnormal Unity crash leaving Temp/UnityLockfile behind (unlocked!).
            assert!(lock_path.is_file());
            assert_eq!(unity_lock_state(&proj), UnityLockState::StaleAfterCrash);
            fs::write(proj.join("Assets/avatar.mat"), b"mat: saved-before-crash").unwrap();

            // OnResume capture MUST succeed without modifying/deleting Temp/UnityLockfile!
            let resumed_cap = capture_project_with_store(
                &history_root,
                Some(&store_path),
                Some(&data_dir),
                git_exe.clone(),
                &proj,
                Some("異常終了検証"),
                CaptureReason::OnResume,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            assert!(resumed_cap.published);
            assert!(
                lock_path.is_file(),
                "must NEVER delete or alter Unity's stale lockfile inside the project"
            );

            // 3. Simulate cancelled/aborted capture mid-flight -> store stays healthy & prior points restorable!
            let cancel = Arc::new(AtomicBool::new(true));
            let cancelled_res = capture_project_with_store(
                &history_root,
                Some(&store_path),
                Some(&data_dir),
                git_exe.clone(),
                &proj,
                Some("異常終了検証"),
                CaptureReason::Manual,
                None,
                Some(cancel),
                None,
                None,
            );
            assert!(cancelled_res.is_err());

            // Verify both prior points survive cleanly and OnResume restores byte-exact.
            let pts =
                list_points_in_roots(&[history_root.clone()], git_exe.clone(), &store_path, true)
                    .unwrap();
            assert_eq!(pts.points.len(), 2);
            assert!(pts.points.iter().all(|p| p.status == "verified"));
            assert!(pts.points.iter().any(|p| p.reason == "on_resume"));

            let dest = tmp.path().join("RestoredAfterCrash");
            let (_, confirmed) = plan_export_in_roots(
                &[history_root.clone()],
                git_exe.clone(),
                &store_path,
                &resumed_cap.point_id,
                &dest,
                Some(&proj),
            )
            .unwrap();
            export_confirmed_plan_in_roots(&[history_root], git_exe, confirmed, None, None)
                .unwrap();
            assert_eq!(
                fs::read(dest.join("Assets/avatar.mat")).unwrap(),
                b"mat: saved-before-crash"
            );
        }
    }
}
