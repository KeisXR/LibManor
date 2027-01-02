//! ローカル履歴（Windows 向け・既定オフの試験統合 + DB 破損時の独立復旧経路）。
//!
//! 独立 crate `libmanor-history`（方式 B+ FastCDC+適応 LZ4 暫定採用）を
//! Cargo フィーチャー `experimental-local-history`（既定オフ、Windows 限定）配下で接続する。
//!
//! - 公開の開発ビルドおよび macOS / Linux では `libmanor-history` を一切リンクしない。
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
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
#[cfg(all(windows, feature = "experimental-local-history"))]
use crate::changes::{Change, NotifyChange};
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
pub(crate) const DEFAULT_ROOT_KEY: &str = "local_history_default_root";

const HISTORY_SUBDIR: &str = "local-history";
const RECOVERY_WINDOW_LABEL: &str = "local-history-recovery";
const MAIN_WINDOW_LABEL: &str = "main";

const DISABLED_MSG: &str =
    "ローカル履歴はオフです。設定の「Unity」→「ローカル履歴（試験的）」をオンにしてください";
const UNSUPPORTED_MSG: &str =
    "このビルドではローカル履歴を利用できません。改変履歴に対応した Windows 版が必要です。";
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

// The regular and independent recovery dialogs share a process. Keep the
// authorization context private and separate from the engine's export plan.
#[cfg(all(windows, feature = "experimental-local-history"))]
struct PendingExport {
    rescue: bool,
    plan: ConfirmedExportPlan,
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
    // The trial owns a separate registry and approved location catalog.
    // Never discover stores via 2.x preferences, hints or recovery roots.
    trial_private: bool,
    #[cfg(feature = "uno-host")]
    pub(crate) trial_rescue: crate::history_locations::Rescue,
    desktop_closing: AtomicBool,
    #[cfg(feature = "uno-host")]
    early_cancels: Mutex<std::collections::VecDeque<String>>,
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
    store_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    active_jobs: Mutex<HashMap<String, Arc<AtomicBool>>>,
    #[cfg(all(windows, feature = "experimental-local-history"))]
    confirmed_plans: Mutex<HashMap<String, PendingExport>>,
    #[cfg(all(windows, feature = "experimental-local-history"))]
    unity_sessions: Mutex<HashMap<String, Arc<CoordHandle>>>,
    #[cfg(all(windows, feature = "experimental-local-history"))]
    verified_statuses: Mutex<HashMap<(String, String), (String, String)>>,
    #[cfg(all(windows, feature = "experimental-local-history"))]
    file_diffs: Arc<file_diff_cache::Cache>,
}

impl Default for LocalHistoryState {
    fn default() -> Self {
        Self {
            trial_private: false,
            #[cfg(feature = "uno-host")]
            trial_rescue: Default::default(),
            desktop_closing: AtomicBool::new(false),
            #[cfg(feature = "uno-host")]
            early_cancels: Mutex::default(),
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
            #[cfg(all(windows, feature = "experimental-local-history"))]
            verified_statuses: Mutex::new(HashMap::new()),
            #[cfg(all(windows, feature = "experimental-local-history"))]
            file_diffs: Arc::default(),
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
    fn normalized_store_lock_key(store_path: &Path) -> String {
        let raw = store_path.to_string_lossy();
        let stripped = raw
            .strip_prefix(r"\\?\UNC\")
            .map(|r| format!(r"\\{r}"))
            .or_else(|| raw.strip_prefix(r"\\?\").map(str::to_string))
            .unwrap_or_else(|| raw.into_owned());
        path_norm_key(&stripped)
    }

    #[cfg(all(windows, feature = "experimental-local-history"))]
    fn lock_for(&self, store_path: &Path) -> Arc<Mutex<()>> {
        let key = Self::normalized_store_lock_key(store_path);
        let mut guard = unpoisoned(&self.store_locks);
        // Drop only idle locks when map grows large; NEVER drop locks currently held by running jobs.
        if guard.len() > 64 {
            guard.retain(|_, v| Arc::strong_count(v) > 1);
        }
        guard
            .entry(key)
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    #[cfg(all(windows, feature = "experimental-local-history"))]
    fn try_register_exclusive_move_job(&self, key: String) -> Result<Arc<AtomicBool>, String> {
        let mut jobs = unpoisoned(&self.active_jobs);
        if !jobs.is_empty() {
            return Err("進行中の保存・復元処理が完了してから履歴ストアを移動してください".into());
        }
        let flag = Arc::new(AtomicBool::new(false));
        jobs.insert(key, flag.clone());
        Ok(flag)
    }

    #[cfg(all(windows, feature = "experimental-local-history"))]
    fn has_active_unity_session_for_store(&self, data_dir: &Path, store_path: &Path) -> bool {
        let store_key = Self::normalized_store_lock_key(store_path);
        let tracking_ids: std::collections::HashSet<String> = ProjectRegistry::load(data_dir)
            .ok()
            .map(|reg| {
                reg.projects
                    .into_iter()
                    .filter(|r| {
                        r.store_path.as_deref().is_some_and(|s| {
                            Self::normalized_store_lock_key(Path::new(s)) == store_key
                        })
                    })
                    .map(|r| r.tracking_id)
                    .collect()
            })
            .unwrap_or_default();
        if tracking_ids.is_empty() {
            return false;
        }
        let sessions = unpoisoned(&self.unity_sessions);
        sessions.values().any(|handle| {
            tracking_ids.contains(&handle.tracking_id) && {
                let s = unpoisoned(&handle.inner);
                matches!(s.stage, CoordStage::Scanning | CoordStage::AwaitingEnd)
            }
        })
    }

    #[cfg(all(windows, feature = "experimental-local-history"))]
    fn drop_confirmed_plans_for_store(&self, store_path: &Path) {
        let target_key = Self::normalized_store_lock_key(store_path);
        let mut plans = unpoisoned(&self.confirmed_plans);
        plans.retain(|_, p| Self::normalized_store_lock_key(&p.plan.store_path) != target_key);
    }

    #[cfg(all(windows, feature = "experimental-local-history"))]
    fn remember_export(&self, rescue: bool, plan: ConfirmedExportPlan) {
        let mut plans = unpoisoned(&self.confirmed_plans);
        if plans.len() > 32 {
            plans.clear();
        }
        plans.insert(plan.export_id.clone(), PendingExport { rescue, plan });
    }

    #[cfg(all(windows, feature = "experimental-local-history"))]
    fn take_export(&self, id: &str, rescue: bool) -> Result<ConfirmedExportPlan, String> {
        let pending = unpoisoned(&self.confirmed_plans).remove(id).ok_or_else(|| {
            "確認済みの復元計画が期限切れまたは使用済みです。もう一度確認してから実行してください"
                .to_string()
        })?;
        if pending.rescue != rescue {
            return Err("復元と独立救出の切り替え後は、もう一度計画を確認してください。".into());
        }
        Ok(pending.plan)
    }

    #[cfg(all(windows, feature = "experimental-local-history"))]
    fn register_job(&self, key: String) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        let mut active = unpoisoned(&self.active_jobs);
        #[cfg(feature = "uno-host")]
        if self.trial_private {
            let mut early = unpoisoned(&self.early_cancels);
            if let Some(i) = early.iter().position(|item| item == &key) {
                early.remove(i);
                flag.store(true, Ordering::SeqCst);
            }
        }
        active.insert(key, flag.clone());
        flag
    }

    #[cfg(feature = "uno-host")]
    pub(crate) fn cancel_desktop_job(&self, key: &str) {
        if !self.trial_private || key.len() != 32 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
            return;
        }
        // Cancellation travels on the reader thread and can reach us
        // before the worker has finished validating the selected project.
        let active = unpoisoned(&self.active_jobs);
        if let Some(flag) = active.get(key) {
            flag.store(true, Ordering::SeqCst);
        } else {
            let mut early = unpoisoned(&self.early_cancels);
            if early.len() >= 32 {
                early.pop_front();
            }
            early.push_back(key.into());
        }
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
            self.file_diffs.clear();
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

    #[cfg(all(windows, feature = "experimental-local-history"))]
    fn record_verified_points(&self, store_path: &Path, points: &[LocalHistoryPointView]) {
        self.file_diffs.clear();
        let store_key = path_norm_key(&store_path.to_string_lossy());
        let mut map = unpoisoned(&self.verified_statuses);
        if map.len() > 4096 {
            map.retain(|(sk, _), _| sk == &store_key);
        }
        for pt in points {
            if matches!(pt.status, "verified" | "missing") && !pt.content_id.is_empty() {
                map.insert(
                    (store_key.clone(), pt.point_id.clone()),
                    (pt.content_id.clone(), pt.status.to_string()),
                );
            }
        }
    }

    #[cfg(all(windows, feature = "experimental-local-history"))]
    fn record_verified_point(&self, store_path: &Path, pt: &LocalHistoryPointView) {
        self.record_verified_points(store_path, std::slice::from_ref(pt));
    }

    #[cfg(all(windows, feature = "experimental-local-history"))]
    fn verified_statuses_snapshot(&self, store_path: &Path) -> HashMap<String, (String, String)> {
        let store_key = path_norm_key(&store_path.to_string_lossy());
        let map = unpoisoned(&self.verified_statuses);
        map.iter()
            .filter_map(|((sk, pid), val)| {
                if sk == &store_key {
                    Some((pid.clone(), val.clone()))
                } else {
                    None
                }
            })
            .collect()
    }

    #[cfg(all(windows, feature = "experimental-local-history"))]
    fn migrate_verified_statuses(&self, old_store: &Path, new_store: &Path) {
        let old_key = path_norm_key(&old_store.to_string_lossy());
        let new_key = path_norm_key(&new_store.to_string_lossy());
        if old_key == new_key {
            return;
        }
        let mut map = unpoisoned(&self.verified_statuses);
        let moved: Vec<(String, (String, String))> = map
            .iter()
            .filter_map(|((sk, pid), val)| {
                if sk == &old_key {
                    Some((pid.clone(), val.clone()))
                } else {
                    None
                }
            })
            .collect();
        map.retain(|(sk, _), _| sk != &old_key);
        for (pid, val) in moved {
            map.insert((new_key.clone(), pid), val);
        }
    }
}

/// 起動時の状態登録のみ。ディスク・Git・DB へのアクセスは一切行わない。
pub(crate) fn setup(app: &tauri::App, app_data_dir: PathBuf) {
    let state = LocalHistoryState::default();
    *unpoisoned(&state.app_data_dir) = Some(app_data_dir);
    app.manage(state);
}

#[cfg(all(windows, feature = "experimental-local-history", feature = "uno-host"))]
#[path = "local_history_desktop.rs"]
mod desktop;
#[cfg(all(windows, feature = "experimental-local-history", feature = "uno-host"))]
pub(crate) use desktop::{desktop_ack, desktop_automatic, desktop_relink, desktop_repair};
#[cfg(all(windows, feature = "experimental-local-history", feature = "uno-host"))]
pub(crate) use desktop::moved::{desktop_moved_projects, desktop_relink_moved};

#[cfg(feature = "uno-host")]
pub(crate) fn prepare_desktop_close(app: &AppHandle) -> Result<(), String> {
    if let Some(h) = app.try_state::<LocalHistoryState>() {
        let _order = unpoisoned(&h.toggle_lock);
        if !unpoisoned(&h.active_jobs).is_empty() {
            return Err("改変履歴を保存しています。完了してから終了してください。".into());
        }
        h.desktop_closing.store(true, Ordering::Release);
    }
    Ok(())
}

#[cfg(feature = "uno-host")]
pub(crate) fn setup_desktop(app: &AppHandle, root: &Path) {
    if let Ok(catalog) = crate::history_locations::Catalog::load(root) {
        let _ = catalog.remember(root);
    }
    app.manage(desktop_history(root, None));
}

/// The dedicated rescue host has no AppState or webview. Register the
/// private root and standalone status together, without starting a watcher.
#[cfg(feature = "uno-host")]
pub(crate) fn setup_desktop_recovery(app: &AppHandle, root: &Path, db_error: &str) {
    app.manage(desktop_history(root, Some(db_error)));
}

#[cfg(feature = "uno-host")]
fn desktop_history(root: &Path, db_error: Option<&str>) -> LocalHistoryState {
    LocalHistoryState {
        trial_private: true,
        app_data_dir: Mutex::new(Some(root.to_owned())),
        standalone_recovery: AtomicBool::new(db_error.is_some()),
        db_failure_error: Mutex::new(db_error.map(str::to_owned)),
        ..Default::default()
    }
}

// After a crash the initial point may be published before the registry
// transition. Only inspect the project whose private binding was just checked.
#[cfg(all(feature = "uno-host", windows, feature = "experimental-local-history"))]
pub(crate) async fn reconcile_desktop_initial(
    app: AppHandle,
    expected: TrackedProjectRecord,
) -> Result<(), String> {
    blocking(move || {
        let history = app.state::<LocalHistoryState>();
        if !history.trial_private {
            return Err("試用版の履歴を確認できません。".into());
        }
        let data_dir = resolve_app_data_dir(&app, &history)?;
        let git = engine::resolve_git_executable_strict(&app)?;
        let _guard = unpoisoned(&history.registry_lock);
        check_trial_record_root(&data_dir, &expected)?;
        engine::reconcile_selected(&data_dir, Some(&git), Some(&expected))?;
        Ok(())
    })
    .await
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
    !crate::distribution::is_store() && engine_compiled()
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
    pub standard_history_root: String,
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
    pub content_id: String,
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
    pub content_id: String,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protection_warning: Option<String>,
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

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ExtensionState {
    Missing,
    Older,
    Current,
    Newer,
    Unknown,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalHistoryUnityExtension {
    pub enabled: bool,
    pub status: ExtensionState,
    pub version: Option<String>,
    pub bundled_version: &'static str,
    pub supports_history: bool,
    pub supports_visuals: bool,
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
pub struct UnityMigration {
    pub from_version: String,
    pub to_version: String,
    pub updates: Vec<String>,
    pub asset_files: usize,
    pub package_files: usize,
    pub settings_files: usize,
    pub details: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalHistoryDiffReply {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub migration: Option<UnityMigration>,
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

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalHistoryMoveResult {
    pub old_store_path: String,
    pub new_store_path: String,
    pub verified_points: usize,
    pub verified_visual_blobs: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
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
    if history.trial_private {
        return Err("試用版の改変履歴の保存先が設定されていません。".into());
    }
    app.path()
        .app_data_dir()
        .map_err(|err| format!("アプリデータの保存先を取得できません: {err}"))
}

/// 従来の標準領域。既存履歴の探索・独立救出は DB の既定値に依存させない。
fn resolve_history_root(app: &AppHandle, history: &LocalHistoryState) -> Result<PathBuf, String> {
    if history.trial_private {
        return Ok(resolve_app_data_dir(app, history)?.join(HISTORY_SUBDIR));
    }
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

/// 保存時と新規記録の開始時に確認する。取り外されたドライブに代わりの領域を作らない。
pub(crate) fn validate_default_root(value: &str) -> Result<String, String> {
    if value.is_empty() {
        return Ok(String::new());
    }
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let path = Path::new(value);
        if !path.is_absolute() || engine::has_parent_traversal(path) {
            return Err("バックアップ先には絶対パスでフォルダを指定してください。".into());
        }
        engine::reject_reparse_ancestors_absolute(path)?;
        if !path.is_dir() {
            return Err("既定のバックアップ先が見つかりません。ドライブの接続を確認するか、別の保存先を選んでください。".into());
        }
        for parent in path.ancestors() {
            if parent.join("store.json").is_file() {
                return Err(
                    "既存の履歴フォルダの中は選べません。親フォルダを選んでください。".into(),
                );
            }
            if parent.join("ProjectSettings/ProjectVersion.txt").is_file()
                || parent
                    .join("ProjectSettings/ProjectSettings.asset")
                    .is_file()
            {
                return Err("Unity プロジェクトの外にあるフォルダを選んでください。".into());
            }
        }
        Ok(value.to_string())
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    Err(UNSUPPORTED_MSG.into())
}

/// 新規記録のみ、プロジェクトで明示した保存先を共通設定より優先する。
/// 選択結果は開始時に個別の保存先として登録するため、後の設定変更では動かない。
#[cfg(all(windows, feature = "experimental-local-history"))]
fn initial_history_root(
    custom_root: Option<&str>,
    configured: Option<String>,
) -> Result<Option<PathBuf>, String> {
    if let Some(root) = custom_root.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(Some(PathBuf::from(root)));
    }
    configured
        .filter(|root| !root.is_empty())
        .map(|root| validate_default_root(&root).map(PathBuf::from))
        .transpose()
}

#[cfg(all(windows, feature = "experimental-local-history"))]
fn allowed_history_roots(
    app: &AppHandle,
    history: &LocalHistoryState,
) -> Result<Vec<PathBuf>, String> {
    if history.trial_private {
        let data = resolve_app_data_dir(app, history)?;
        #[cfg(feature = "uno-host")]
        let trusted = crate::history_locations::roots(&data);
        #[cfg(not(feature = "uno-host"))]
        let trusted = vec![data.join(HISTORY_SUBDIR)];
        return trusted
            .into_iter()
            .map(|root| checked_trial_root(root, None))
            .collect();
    }
    let mut roots = vec![resolve_history_root(app, history)?];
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
impl LocalHistoryState {
    fn watches(&self, record: &TrackedProjectRecord) -> bool {
        record.state == ProjectTrackingState::Active
            && (!self.trial_private || record.trial_automatic)
    }

    fn watch_target(&self, data: &Path, path: &Path, record: &TrackedProjectRecord) -> bool {
        #[cfg(feature = "uno-host")]
        if self.trial_private {
            return check_trial_record_root(data, record).is_ok()
                && desktop::automatic_target(data, path, record).is_ok();
        }
        let _ = (data, path, record);
        true
    }

    fn sync_conflict(&self, app: &AppHandle, path: &Path) -> Option<String> {
        #[cfg(feature = "uno-host")]
        if self.trial_private {
            return crate::uno_host::projects::check_launch(app, path).err();
        }
        crate::project_sync::project_conflict_note(app, path)
    }

    fn allows_visual_target(
        &self,
        app: &AppHandle,
        data: &Path,
        project: &Path,
        record: &TrackedProjectRecord,
    ) -> bool {
        !self.trial_private
            || (!self.desktop_closing.load(Ordering::Acquire)
                && self.watches(record)
                && self.watch_target(data, project, record)
                && self.sync_conflict(app, project).is_none())
    }
}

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
        if history.desktop_closing.load(Ordering::Acquire)
            || history.standalone_recovery.load(Ordering::SeqCst)
        {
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
                r.projects.iter().any(|p| {
                    history.watches(p)
                        || (!history.trial_private && p.state == ProjectTrackingState::Initializing)
                })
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
                if h.desktop_closing.load(Ordering::Acquire)
                    || h.standalone_recovery.load(Ordering::SeqCst)
                {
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
                    let result = if first_pass && !h.trial_private {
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
                if !snapshot.projects.iter().any(|p| h.watches(p)) {
                    break;
                }

                for rec in snapshot.projects.into_iter().filter(|p| h.watches(p)) {
                    let proj = PathBuf::from(&rec.project_path);
                    let watch_epoch = h.current_epoch();
                    let project_epoch = h.project_epoch(&rec.tracking_id);
                    if !h.watch_target(&data_dir, &proj, &rec) {
                        continue;
                    }
                    let lock_state = engine::unity_lock_state(&proj);
                    if lock_state == engine::UnityLockState::Locked {
                        if !rec.unity_was_running {
                            let _order = unpoisoned(&h.toggle_lock);
                            if h.trial_private
                                && (watch_epoch != h.current_epoch()
                                    || project_epoch != h.project_epoch(&rec.tracking_id)
                                    || h.desktop_closing.load(Ordering::Acquire)
                                    || ensure_enabled(&st).is_err())
                            {
                                continue;
                            }
                            let _g = unpoisoned(&h.registry_lock);
                            let Ok(mut reg) = ProjectRegistry::load(&data_dir) else {
                                continue;
                            };
                            if let Some(target) = reg.find_by_id_mut(&rec.tracking_id)
                                && h.watches(target)
                                && target.project_path == rec.project_path
                                && target.store_path == rec.store_path
                            {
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
                            if h.watches(cur) {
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
                                    app_handle.notify_change(Change::History);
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
                    let conflict = h.sync_conflict(&app_handle, &proj);
                    let key = format!("auto:{}", active_rec.tracking_id);
                    let cap_res = {
                        let _store_guard = unpoisoned(&store_lock);
                        let _toggle = unpoisoned(&h.toggle_lock);
                        if h.desktop_closing.load(Ordering::Acquire)
                            || watch_epoch != h.current_epoch()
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
                                        && h.watches(p)
                                        && p.project_path == active_rec.project_path
                                        && p.store_path == active_rec.store_path
                                        && (!h.trial_private || p.unity_was_running)
                                        && h.watch_target(&data_dir, &proj, &active_rec)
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
                        engine::finish_auto_progress(&slot, &result);
                        result
                    };
                    // Keep shutdown blocked until the persisted session state
                    // agrees with the published point, including early exits.
                    struct Finished<'a>(&'a LocalHistoryState, &'a str);
                    impl Drop for Finished<'_> {
                        fn drop(&mut self) {
                            self.0.finish_job(self.1);
                        }
                    }
                    let _finished = Finished(&h, &key);
                    {
                        let _g = unpoisoned(&h.registry_lock);
                        let Ok(mut reg) = ProjectRegistry::load(&data_dir) else {
                            continue;
                        };
                        if let Some(m) = reg.find_by_id_mut(&active_rec.tracking_id) {
                            if !h.watches(m)
                                || (h.trial_private
                                    && (watch_epoch != h.current_epoch()
                                        || project_epoch
                                            != h.project_epoch(&active_rec.tracking_id)))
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
                                    m.last_error = r.message.clone();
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
                    app_handle.notify_change(Change::History);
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
#[path = "local_history_extension.rs"]
mod extension;

#[cfg(all(windows, feature = "experimental-local-history"))]
#[path = "local_history_file_diff_cache.rs"]
mod file_diff_cache;

#[cfg(all(windows, feature = "experimental-local-history"))]
#[path = "local_history_migration.rs"]
mod migration;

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
            content_id: p.content_id,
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
        let hints = store_dir.join("local_hints.json");
        if is_link_or_reparse(&hints).ok()? {
            return None;
        }
        let bytes = fs::read(hints).ok()?;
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
                if is_link_or_reparse(&path.join("store.json")).unwrap_or(true)
                    || is_link_or_reparse(&path.join("repo.git")).unwrap_or(true)
                    || (!path.join("store.json").is_file() && !path.join("repo.git").is_dir())
                {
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

        let mut opts = unity_open_options(git_exe, cancel_flag, progress);
        if reason == CaptureReason::WorkingBackup {
            // Read only for new backups. Recovery uses the policy recorded with the operation.
            opts.working_backup_limit = crate::local_history_visuals::load_settings(&store_path)?
                .working_backup_limit as usize;
        }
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

        // Persist the protection intent before the engine can publish or seal a recoverable point.
        let intent = migration::prepare(&mut store, reason);
        // 4. Run capture; NEVER drop a published outcome on post-capture inspect failure!
        let outcome = match coordinator {
            Some(coord) => store.capture_with_coordinator(project_path, reason, coord),
            None if initial_id.is_some() => {
                store.capture_initial(project_path, initial_id.unwrap())
            }
            None => store.capture(project_path, reason),
        };
        // A failure here must never hide a published point or cause another capture.
        let protection_warning = outcome
            .as_ref()
            .ok()
            .and_then(|result| migration::complete(&mut store, intent, result));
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
                content_id: outcome.content_id,
                published: outcome.published,
                reused: outcome.reused,
                publish_status: publish_status_label(outcome.publish_status),
                index_updated: outcome.index_updated,
                post_process_pending: outcome.post_process_pending,
                retryable: false,
                error_code: None,
                message: protection_warning,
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
                    content_id: String::new(),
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
        let protection_warning = migration::resume(&mut store).err();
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
            protection_warning,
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
        migration::resume(&mut store)?;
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
        // A user decision supersedes unfinished automatic protection, even after restart.
        if !protected {
            migration::cancel_for(&store, point_id)?;
        }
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
        // Resolve an outstanding pair before deleting either endpoint.
        migration::resume(&mut store)?;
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
            migration: changes::migration(&raw, &text),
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
        skip_top_dir: Option<&str>,
        mut count: impl FnMut(&Path, u64) -> Option<()>,
    ) -> Result<(), String> {
        use std::os::windows::fs::MetadataExt;
        let mut pending = vec![root.to_owned()];
        let failure =
            |_| "フォルダの一部を読み取れませんでした。もう一度お試しください。".to_owned();
        while let Some(dir) = pending.pop() {
            let at_root = dir == root;
            for entry in fs::read_dir(&dir).map_err(failure)? {
                let entry = entry.map_err(failure)?;
                if at_root
                    && skip_top_dir.is_some_and(|skip| {
                        entry
                            .file_name()
                            .to_str()
                            .is_some_and(|name| name.eq_ignore_ascii_case(skip))
                    })
                {
                    continue;
                }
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
        count_folder_files(
            root,
            Some(crate::local_history_visuals::VISUALS_DIR_NAME),
            |rel, len| {
                let bytes = if rel.starts_with("cas") {
                    &mut result.large_file_bytes
                } else if rel.starts_with("repo.git") {
                    &mut result.small_files_and_versions_bytes
                } else {
                    &mut result.management_bytes
                };
                *bytes = bytes.checked_add(len)?;
                Some(())
            },
        )?;
        Ok(result)
    }

    pub(super) fn history_body_bytes_excluding_visuals(root: &Path) -> Result<u64, String> {
        let mut total = 0u64;
        count_folder_files(
            root,
            Some(crate::local_history_visuals::VISUALS_DIR_NAME),
            |_, len| {
                total = total.checked_add(len)?;
                Some(())
            },
        )?;
        Ok(total)
    }

    pub(super) fn store_id_for_validated(path: &Path) -> Result<String, String> {
        Ok(store_binding(path)?.store_id)
    }

    #[derive(Debug, Clone)]
    pub(super) struct LiveCatalogExtra {
        pub op_id: String,
        pub generation: u64,
    }

    pub(super) fn read_catalog_for_visuals_with_cache(
        store: &Store,
        verified_cache: Option<&HashMap<String, (String, String)>>,
    ) -> Result<
        (
            Vec<crate::local_history_visuals::CatalogPointInfo>,
            Vec<crate::local_history_visuals::CatalogDeadInfo>,
            HashMap<String, LiveCatalogExtra>,
        ),
        String,
    > {
        let (live, extra) = read_live_for_visuals(store, verified_cache)?;
        Ok((live, read_dead_for_visuals(store)?, extra))
    }

    pub(super) fn read_live_for_visuals(
        store: &Store,
        verified_cache: Option<&HashMap<String, (String, String)>>,
    ) -> Result<
        (
            Vec<crate::local_history_visuals::CatalogPointInfo>,
            HashMap<String, LiveCatalogExtra>,
        ),
        String,
    > {
        let live_raw = store.list_unverified().map_err(format_engine_error)?;
        let mut live_extra = HashMap::with_capacity(live_raw.len());
        let live = live_raw
            .into_iter()
            .map(|p| {
                let status = verified_cache
                    .and_then(|cache| cache.get(&p.point_id))
                    .and_then(|(cached_cid, cached_status)| {
                        if cached_cid == &p.content_id
                            && matches!(cached_status.as_str(), "verified" | "missing")
                        {
                            Some(cached_status.clone())
                        } else {
                            None
                        }
                    })
                    .unwrap_or_else(|| status_label(p.status).to_string());
                live_extra.insert(
                    p.point_id.clone(),
                    LiveCatalogExtra {
                        op_id: p.op_id,
                        generation: p.generation,
                    },
                );
                crate::local_history_visuals::CatalogPointInfo {
                    point_id: p.point_id,
                    captured_at: p.captured_at,
                    content_id: p.content_id,
                    reason: p.reason,
                    protected: p.protected,
                    status,
                }
            })
            .collect();
        Ok((live, live_extra))
    }

    pub(super) fn read_dead_for_visuals(
        store: &Store,
    ) -> Result<Vec<crate::local_history_visuals::CatalogDeadInfo>, String> {
        Ok(store
            .dead_points()
            .map_err(format_engine_error)?
            .into_iter()
            .map(|d| crate::local_history_visuals::CatalogDeadInfo {
                point_id: d.point_id,
                content_id: d.content_id,
                expired: d.expired,
            })
            .collect())
    }

    #[cfg(test)]
    pub(super) fn read_catalog_for_visuals(
        store: &Store,
    ) -> Result<
        (
            Vec<crate::local_history_visuals::CatalogPointInfo>,
            Vec<crate::local_history_visuals::CatalogDeadInfo>,
            HashMap<String, u64>,
        ),
        String,
    > {
        let (live, dead, extra) = read_catalog_for_visuals_with_cache(store, None)?;
        let gens = extra
            .into_iter()
            .map(|(pid, info)| (pid, info.generation))
            .collect();
        Ok((live, dead, gens))
    }

    /// P0-1: Unity 自動撮影の復元点紐付けをサーバ側で厳格検証する。
    /// `point_id` と非空の `content_id` の両方が揃い、かつストアの生存カタログに同一
    /// `(point_id, content_id)` が存在する場合のみ `ExactCapture` / `VerifiedUnchanged` を許可する。
    /// 欠落・空文字・不一致の場合は必ず `VisualOnly` へ降格する。
    pub(super) fn resolve_visual_capture_binding(
        store: &Store,
        req_point_id: Option<&str>,
        req_content_id: Option<&str>,
        reason: Option<&str>,
    ) -> Result<
        (
            crate::local_history_visuals::BindingBasis,
            Option<String>,
            Option<String>,
        ),
        String,
    > {
        use crate::local_history_visuals::BindingBasis;
        let pid = req_point_id.map(str::trim).filter(|s| !s.is_empty());
        let cid = req_content_id.map(str::trim).filter(|s| !s.is_empty());
        let (Some(pid), Some(cid)) = (pid, cid) else {
            return Ok((BindingBasis::VisualOnly, None, None));
        };
        let live = store.list_unverified().map_err(format_engine_error)?;
        if let Some(pt) = live
            .into_iter()
            .find(|p| p.point_id == pid && p.content_id == cid)
        {
            let basis = if reason.map(str::trim) == Some("verified_unchanged") {
                BindingBasis::VerifiedUnchanged
            } else {
                BindingBasis::ExactCapture
            };
            Ok((basis, Some(pid.to_string()), Some(pt.content_id)))
        } else {
            Ok((BindingBasis::VisualOnly, None, None))
        }
    }

    /// ストア内 `visuals/records/*.json` を読み取り専用・リパースポイント拒否で走査する。
    pub(super) fn read_visual_records_readonly(
        store_root: &Path,
    ) -> Result<Vec<crate::local_history_visuals::VisualRecord>, String> {
        use crate::local_history_visuals::{self as visuals, VisualRecord};
        let dir = store_root.join(visuals::VISUALS_DIR_NAME).join("records");
        visuals::reject_reparse_ancestors_within(store_root, &dir)?;
        let entries = match fs::read_dir(&dir) {
            Ok(it) => it,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(format!("ビジュアル記録一覧を読み取れません: {e}")),
        };
        let mut records = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if visuals::is_link_or_reparse_point(&path).unwrap_or(true) {
                continue;
            }
            if !entry.file_type().is_ok_and(|ft| ft.is_file()) {
                continue;
            }
            if path.extension().and_then(|x| x.to_str()) != Some("json") {
                continue;
            }
            let Ok(bytes) = fs::read(&path) else {
                continue;
            };
            let Ok(rec) = serde_json::from_slice::<VisualRecord>(&bytes) else {
                continue;
            };
            if visuals::is_valid_id(&rec.visual_id) && visuals::is_valid_id(&rec.avatar_id) {
                records.push(rec);
            }
        }
        Ok(records)
    }

    /// 同一アバター・同一 `content_id` で検証済みバインドを持つ直近の自動撮影 `visual_id` を返す。
    pub(super) fn find_verified_auto_capture_with_content(
        store_root: &Path,
        avatar_id: &str,
        content_id: &str,
    ) -> Result<Option<String>, String> {
        use crate::local_history_visuals::{BindingBasis, VisualKind};
        let mut matches: Vec<_> = read_visual_records_readonly(store_root)?
            .into_iter()
            .filter(|r| {
                r.avatar_id == avatar_id
                    && r.kind == VisualKind::AutoCapture
                    && matches!(
                        r.binding_basis,
                        BindingBasis::ExactCapture | BindingBasis::VerifiedUnchanged
                    )
                    && r.content_id.as_deref() == Some(content_id)
                    && (r.full_body.is_some() || r.face_closeup.is_some())
            })
            .collect();
        matches.sort_by(|a, b| {
            crate::local_history_visuals::compare_iso_timestamps(&a.captured_at, &b.captured_at)
                .then_with(|| a.visual_id.cmp(&b.visual_id))
        });
        Ok(matches.pop().map(|r| r.visual_id))
    }

    /// P1-7: ストアロック取得前に自動撮影画像（PNG / WebP）の形式・画素数・デコード整合性を事前検証する。
    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) fn prevalidate_auto_capture_image(bytes: &[u8]) -> Result<(), String> {
        use crate::local_history_visuals::{MAX_AUTO_CAPTURE_IMAGE_BYTES, MAX_IMAGE_PIXELS};
        use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader};
        use std::io::Cursor;

        if bytes.is_empty() {
            return Err("画像データが空です".into());
        }
        if bytes.len() > MAX_AUTO_CAPTURE_IMAGE_BYTES {
            return Err("画像サイズが上限（6 MiB）を超えています".into());
        }
        let reader = ImageReader::new(Cursor::new(bytes))
            .with_guessed_format()
            .map_err(|_| "画像を読み込めませんでした".to_string())?;
        if !matches!(reader.format(), Some(ImageFormat::Png | ImageFormat::WebP)) {
            return Err("自動撮影画像は PNG / WebP 形式のみ受け付けます".into());
        }
        let decoder = reader
            .into_decoder()
            .map_err(|_| "画像をデコードできませんでした".to_string())?;
        let (width, height) = decoder.dimensions();
        if width == 0 || height == 0 || u64::from(width) * u64::from(height) > MAX_IMAGE_PIXELS {
            return Err("画像の画素数が不正または大きすぎます".into());
        }
        let _img = DynamicImage::from_decoder(decoder)
            .map_err(|_| "画像をデコードできませんでした".to_string())?;
        Ok(())
    }

    /// P0-3: 作業中バックアップの昇格を先に実行し、成功した場合のみ `starred` / `note` を更新する。
    #[allow(clippy::too_many_arguments)]
    pub(super) fn set_visual_star_and_maybe_promote(
        validated: &Path,
        data_dir: &Path,
        registry_lock: Option<&Mutex<()>>,
        git_exe: PathBuf,
        visual_id: &str,
        starred: bool,
        promote_working_backup: Option<bool>,
        note: Option<String>,
        verified_cache: Option<&HashMap<String, (String, String)>>,
    ) -> Result<VisualTimelineItemView, String> {
        use crate::local_history_visuals::{self as visuals, BindingBasis, VisualKind};

        let mut store = Store::open(validated, base_open_options(git_exe, None, None))
            .map_err(format_engine_error)?;
        store
            .recover_pending_for_listing()
            .map_err(format_engine_error)?;
        if promote_working_backup == Some(true) {
            migration::resume(&mut store)?;
        }
        let store_id = store.store_id().to_string();
        let (mut live_points, dead_points, mut live_extra) =
            read_catalog_for_visuals_with_cache(&store, verified_cache)?;

        let before_rec = visuals::load_visual_record(validated, visual_id)?;

        if promote_working_backup == Some(true) {
            let live_map: HashMap<&str, &visuals::CatalogPointInfo> = live_points
                .iter()
                .map(|p| (p.point_id.as_str(), p))
                .collect();
            let point_id = before_rec
                .point_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let rec_content_id = before_rec
                .content_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let can_promote = before_rec.kind == VisualKind::AutoCapture
                && matches!(
                    before_rec.binding_basis,
                    BindingBasis::ExactCapture | BindingBasis::VerifiedUnchanged
                )
                && match (point_id, rec_content_id) {
                    (Some(pid), Some(cid)) => live_map.get(pid).is_some_and(|live| {
                        live.status != "missing"
                            && live.content_id == cid
                            && live.reason == "working_backup"
                    }),
                    _ => false,
                };
            if !can_promote {
                return Err(
                    "作業中バックアップに正しく紐付いた自動撮影記録のみ永続履歴へ昇格できます"
                        .to_string(),
                );
            }
            let pid = point_id.unwrap().to_string();
            // P0-3: 昇格を必ず先に確定する。失敗時は starred を一切変更しない。
            store
                .promote_working_backup(&pid)
                .map_err(format_engine_error)?;

            if let Some(reg_lock) = registry_lock {
                let _reg_guard = unpoisoned(reg_lock);
                if let Ok(mut reg) = ProjectRegistry::load(data_dir) {
                    let key = path_norm_key(&validated.to_string_lossy());
                    if let Some(rec) = reg
                        .projects
                        .iter_mut()
                        .find(|r| r.store_path.as_deref().map(path_norm_key).as_ref() == Some(&key))
                    {
                        if rec.session_backup_id.as_deref() == Some(pid.as_str())
                            && rec.last_reason.as_deref() == Some("working_backup")
                        {
                            rec.last_reason = Some("saved_backup".into());
                        }
                        if rec.backup_recovery_id.as_deref() == Some(pid.as_str()) {
                            rec.dismiss_backup_recovery();
                        }
                        let _ = reg.save(data_dir);
                    }
                }
            }
            let refreshed = read_catalog_for_visuals_with_cache(&store, verified_cache)?;
            live_points = refreshed.0;
            live_extra = refreshed.2;
        }

        // 昇格成功後（または昇格なしの場合）にのみお気に入り・メモを更新する。
        let updated_rec = visuals::set_visual_star(validated, visual_id, starred, note)?;

        let cache_root = visuals::display_cache_root(data_dir);
        let timeline = visuals::list_visual_timeline(
            validated,
            &cache_root,
            &store_id,
            &live_points,
            &dead_points,
            None,
            None,
        )?;
        let live_gens: HashMap<String, u64> = live_extra
            .iter()
            .map(|(pid, ex)| (pid.clone(), ex.generation))
            .collect();
        timeline
            .items
            .into_iter()
            .find(|it| it.record.visual_id == updated_rec.visual_id)
            .map(|it| map_timeline_item_view(it, &live_gens))
            .ok_or_else(|| "更新後のビジュアル記録が見つかりません".to_string())
    }

    /// L07: ディレクトリ内の全ファイル容量を集計する（シンボリックリンク・リパースポイントは即拒否）。
    fn total_dir_bytes_rejecting_reparse(root: &Path) -> Result<u64, String> {
        use crate::local_history_visuals::is_link_or_reparse_point;
        if is_link_or_reparse_point(root)? {
            return Err(
                "履歴ストアがシンボリックリンクまたはジャンクションのため移動できません".into(),
            );
        }
        let mut total = 0u64;
        let mut it = walkdir::WalkDir::new(root).follow_links(false).into_iter();
        while let Some(res) = it.next() {
            let entry = res.map_err(|e| format!("移動対象の走査に失敗しました: {e}"))?;
            let path = entry.path();
            if is_link_or_reparse_point(path)? {
                it.skip_current_dir();
                return Err(
                    "移動対象内にシンボリックリンクまたはジャンクションが含まれているため中止しました"
                        .into(),
                );
            }
            let meta = fs::symlink_metadata(path)
                .map_err(|e| format!("ファイル情報を確認できません: {e}"))?;
            if meta.is_file() {
                total = total
                    .checked_add(meta.len())
                    .ok_or_else(|| "ストア容量が計算上限を超えています".to_string())?;
            }
        }
        Ok(total)
    }

    fn file_sha256_hex(path: &Path) -> Result<(u64, String), String> {
        use std::io::Read;
        let mut file = fs::File::open(path)
            .map_err(|e| format!("検証対象を開けません ({}): {e}", path.display()))?;
        let mut hasher = Sha256::new();
        let mut buf = [0u8; 64 * 1024];
        let mut total = 0u64;
        loop {
            let n = file
                .read(&mut buf)
                .map_err(|e| format!("検証対象を読み取れません ({}): {e}", path.display()))?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
            total = total.saturating_add(n as u64);
        }
        let digest = hasher.finalize();
        let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
        Ok((total, hex))
    }

    /// L07: シンボリックリンク・リパースポイントを拒否しながら、呼び出し元が排他作成した `dst` 内へ全内容を永続コピー（`sync_all` 付き）する。
    fn copy_dir_contents_rejecting_reparse(src: &Path, dst: &Path) -> Result<(), String> {
        use crate::local_history_visuals::is_link_or_reparse_point;
        if is_link_or_reparse_point(src)? || is_link_or_reparse_point(dst)? {
            return Err(
                "シンボリックリンクまたはジャンクションが含まれているためコピーを中止しました"
                    .into(),
            );
        }
        let mut it = walkdir::WalkDir::new(src).follow_links(false).into_iter();
        while let Some(res) = it.next() {
            let entry = res.map_err(|e| format!("コピー元フォルダの走査に失敗しました: {e}"))?;
            let path = entry.path();
            if path == src {
                continue;
            }
            if is_link_or_reparse_point(path)? {
                it.skip_current_dir();
                return Err(
                    "コピー元内にシンボリックリンクまたはジャンクションが検出されたため中止しました"
                        .into(),
                );
            }
            let rel = path
                .strip_prefix(src)
                .map_err(|_| "コピー元の相対パスを解決できません".to_string())?;
            let target = dst.join(rel);
            if is_link_or_reparse_point(&target)? {
                return Err(
                    "移動先にシンボリックリンクまたはジャンクションが検出されました".into(),
                );
            }
            let meta = fs::symlink_metadata(path)
                .map_err(|e| format!("コピー元のメタデータを確認できません: {e}"))?;
            if meta.is_dir() {
                fs::create_dir_all(&target)
                    .map_err(|e| format!("移動先サブフォルダを作成できません: {e}"))?;
            } else if meta.is_file() {
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent)
                        .map_err(|e| format!("移動先フォルダを作成できません: {e}"))?;
                }
                let mut reader = fs::File::open(path)
                    .map_err(|e| format!("コピー元ファイルを開けません: {e}"))?;
                let mut writer = fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&target)
                    .map_err(|e| format!("移動先ファイルを作成できません: {e}"))?;
                std::io::copy(&mut reader, &mut writer)
                    .map_err(|e| format!("ファイルのコピーに失敗しました: {e}"))?;
                writer
                    .sync_all()
                    .map_err(|e| format!("移動先ファイルのディスク同期に失敗しました: {e}"))?;
            } else {
                return Err("コピー元に通常ファイル・フォルダ以外の項目が含まれています".into());
            }
        }
        Ok(())
    }

    /// L07: 移動先ストア配下の CAS（失効時点参照分含む）および全 `visuals/`（`manifest.json`・`settings.json`・`avatars.json`・`records/*.json`・`snapshots/sha256/...`・`blobs/sha256/...`）を完全検証する。
    fn verify_moved_store_files(src_root: &Path, dst_root: &Path) -> Result<usize, String> {
        use crate::local_history_visuals::{
            self as visuals, VisualAvatarRecord, VisualRecord, VisualSettings,
            is_link_or_reparse_point,
        };

        // 1. Verify every CAS file under `cas/` (covers both live and dead/expired points).
        let src_cas = src_root.join("cas");
        let dst_cas = dst_root.join("cas");
        if src_cas.exists() {
            let mut it = walkdir::WalkDir::new(&src_cas)
                .follow_links(false)
                .into_iter();
            while let Some(res) = it.next() {
                let entry = res.map_err(|e| format!("CAS 検証の走査に失敗しました: {e}"))?;
                let path = entry.path();
                if path == src_cas {
                    continue;
                }
                if is_link_or_reparse_point(path)? {
                    return Err("CAS フォルダ内にリンクが検出されました".into());
                }
                let meta = fs::symlink_metadata(path)
                    .map_err(|e| format!("CAS メタデータを確認できません: {e}"))?;
                if !meta.is_file() {
                    continue;
                }
                let rel = path
                    .strip_prefix(&src_cas)
                    .map_err(|_| "CAS 相対パスを解決できません".to_string())?;
                let dst_file = dst_cas.join(rel);
                if is_link_or_reparse_point(&dst_file)? {
                    return Err("移動先 CAS にリンクが検出されました".into());
                }
                let (src_len, src_sha) = file_sha256_hex(path)?;
                let (dst_len, dst_sha) = file_sha256_hex(&dst_file)?;
                if src_len != dst_len || src_sha != dst_sha {
                    return Err(format!(
                        "移動先 CAS オブジェクトの検証に失敗しました: {}",
                        rel.display()
                    ));
                }
            }
        }

        // 2. Verify all visuals metadata, records, snapshots, and blobs if `visuals/` exists.
        let src_vis = src_root.join(visuals::VISUALS_DIR_NAME);
        let dst_vis = dst_root.join(visuals::VISUALS_DIR_NAME);
        if !src_vis.exists() && !dst_vis.exists() {
            return Ok(0);
        }
        visuals::reject_reparse_ancestors_within(dst_root, &dst_vis)?;
        let dst_vis_meta = fs::symlink_metadata(&dst_vis)
            .map_err(|e| format!("移動先ビジュアルフォルダを確認できません: {e}"))?;
        if !dst_vis_meta.is_dir() {
            return Err("移動先ビジュアルフォルダの形式が不正です".into());
        }

        // 2a. Verify manifest.json, settings.json, avatars.json parse cleanly and match source.
        for (file_name, kind) in [
            ("manifest.json", "manifest"),
            ("settings.json", "settings"),
            ("avatars.json", "avatars"),
        ] {
            let src_f = src_vis.join(file_name);
            let dst_f = dst_vis.join(file_name);
            if src_f.exists() {
                let (s_len, s_sha) = file_sha256_hex(&src_f)?;
                let (d_len, d_sha) = file_sha256_hex(&dst_f)?;
                if s_len != d_len || s_sha != d_sha {
                    return Err(format!("移動先 visuals/{file_name} の照合に失敗しました"));
                }
                let bytes = fs::read(&dst_f)
                    .map_err(|e| format!("移動先 visuals/{file_name} を読めません: {e}"))?;
                match kind {
                    "manifest" => {
                        serde_json::from_slice::<serde_json::Value>(&bytes)
                            .map_err(|e| format!("移動先 visuals/manifest.json が不正です: {e}"))?;
                    }
                    "settings" => {
                        serde_json::from_slice::<VisualSettings>(&bytes)
                            .map_err(|e| format!("移動先 visuals/settings.json が不正です: {e}"))?;
                    }
                    "avatars" => {
                        serde_json::from_slice::<Vec<VisualAvatarRecord>>(&bytes)
                            .map_err(|e| format!("移動先 visuals/avatars.json が不正です: {e}"))?;
                    }
                    _ => {}
                }
            }
        }

        // 2b. Verify every blob in `visuals/blobs/sha256/...` matches its filename SHA-256.
        let mut verified_blobs = 0usize;
        let blobs_sha_dir = dst_vis.join("blobs").join("sha256");
        if let Ok(meta) = fs::symlink_metadata(&blobs_sha_dir) {
            if !meta.is_dir() {
                return Err("ビジュアルブロブフォルダの形式が不正です".into());
            }
            let mut it = walkdir::WalkDir::new(&blobs_sha_dir)
                .follow_links(false)
                .into_iter();
            while let Some(res) = it.next() {
                let entry =
                    res.map_err(|e| format!("ビジュアルブロブの検証走査に失敗しました: {e}"))?;
                let path = entry.path();
                if path == blobs_sha_dir {
                    continue;
                }
                if is_link_or_reparse_point(path)? {
                    it.skip_current_dir();
                    return Err("ビジュアルブロブ配下にシンボリックリンクが検出されました".into());
                }
                let em = fs::symlink_metadata(path)
                    .map_err(|e| format!("ビジュアルブロブのメタデータを確認できません: {e}"))?;
                if !em.is_file() {
                    continue;
                }
                let expected_sha = path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .ok_or_else(|| "ビジュアルブロブのファイル名が不正です".to_string())?;
                if !visuals::is_valid_sha256(expected_sha) {
                    return Err(format!(
                        "ビジュアルブロブのハッシュ形式が不正です: {expected_sha}"
                    ));
                }
                let (_, actual_sha) = file_sha256_hex(path)?;
                if actual_sha != expected_sha {
                    return Err(format!(
                        "移動先ビジュアルブロブの SHA-256 検証に失敗しました（期待: {expected_sha} / 実際: {actual_sha}）"
                    ));
                }
                verified_blobs += 1;
            }
        }

        // 2c. Verify every snapshot in `visuals/snapshots/sha256/...` matches its filename SHA-256 and parses as JSON.
        let snapshots_sha_dir = dst_vis.join("snapshots").join("sha256");
        if let Ok(meta) = fs::symlink_metadata(&snapshots_sha_dir) {
            if !meta.is_dir() {
                return Err("ビジュアルスナップショットフォルダの形式が不正です".into());
            }
            let mut it = walkdir::WalkDir::new(&snapshots_sha_dir)
                .follow_links(false)
                .into_iter();
            while let Some(res) = it.next() {
                let entry =
                    res.map_err(|e| format!("スナップショットの検証走査に失敗しました: {e}"))?;
                let path = entry.path();
                if path == snapshots_sha_dir {
                    continue;
                }
                if is_link_or_reparse_point(path)? {
                    it.skip_current_dir();
                    return Err("スナップショット配下にシンボリックリンクが検出されました".into());
                }
                let em = fs::symlink_metadata(path)
                    .map_err(|e| format!("スナップショットのメタデータを確認できません: {e}"))?;
                if !em.is_file() {
                    continue;
                }
                let expected_sha = path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .ok_or_else(|| "スナップショットのファイル名が不正です".to_string())?;
                if !visuals::is_valid_sha256(expected_sha) {
                    return Err(format!(
                        "スナップショットのハッシュ形式が不正です: {expected_sha}"
                    ));
                }
                let bytes = fs::read(path)
                    .map_err(|e| format!("移動先スナップショットを読み取れません: {e}"))?;
                let digest = Sha256::digest(&bytes);
                let actual_sha: String = digest.iter().map(|b| format!("{b:02x}")).collect();
                if actual_sha != expected_sha {
                    return Err(format!(
                        "移動先スナップショットの SHA-256 検証に失敗しました（期待: {expected_sha} / 実際: {actual_sha}）"
                    ));
                }
                serde_json::from_slice::<serde_json::Value>(&bytes)
                    .map_err(|e| format!("移動先スナップショット JSON が破損しています: {e}"))?;
            }
        }

        // 2d. Verify every record in `visuals/records/*.json` matches source, parses cleanly, and all referenced blobs/snapshots exist.
        let src_records_dir = src_vis.join("records");
        let dst_records_dir = dst_vis.join("records");
        if src_records_dir.exists() {
            for entry in fs::read_dir(&src_records_dir)
                .map_err(|e| format!("移動元ビジュアル記録一覧を読めません: {e}"))?
            {
                let entry =
                    entry.map_err(|e| format!("移動元ビジュアル記録の走査に失敗しました: {e}"))?;
                let src_path = entry.path();
                if src_path.extension().and_then(|s| s.to_str()) != Some("json") {
                    continue;
                }
                let file_name = entry.file_name();
                let dst_path = dst_records_dir.join(&file_name);
                let (s_len, s_sha) = file_sha256_hex(&src_path)?;
                let (d_len, d_sha) = file_sha256_hex(&dst_path)?;
                if s_len != d_len || s_sha != d_sha {
                    return Err(format!(
                        "移動先ビジュアル記録の照合に失敗しました: {}",
                        file_name.to_string_lossy()
                    ));
                }
                let bytes = fs::read(&dst_path)
                    .map_err(|e| format!("移動先ビジュアル記録を読めません: {e}"))?;
                let rec: VisualRecord = serde_json::from_slice(&bytes)
                    .map_err(|e| format!("移動先ビジュアル記録が破損しています: {e}"))?;
                for img_ref in [
                    rec.full_body.as_ref(),
                    rec.face_closeup.as_ref(),
                    rec.manual_image.as_ref(),
                ]
                .into_iter()
                .flatten()
                {
                    if !visuals::is_valid_sha256(&img_ref.sha256) {
                        return Err("移動先ビジュアル記録の画像ハッシュが不正です".into());
                    }
                    let bp = dst_vis
                        .join("blobs")
                        .join("sha256")
                        .join(&img_ref.sha256[0..2])
                        .join(&img_ref.sha256[2..4])
                        .join(format!("{}.{}", img_ref.sha256, img_ref.ext));
                    if !fs::symlink_metadata(&bp).is_ok_and(|m| m.is_file() && m.len() > 0) {
                        return Err(format!(
                            "移動先ビジュアル記録が参照する画像ブロブが欠落しています: {}",
                            img_ref.sha256
                        ));
                    }
                }
                if let Some(ref snap_sha) = rec.material_snapshot_sha256 {
                    if !visuals::is_valid_sha256(snap_sha) {
                        return Err(
                            "移動先ビジュアル記録のスナップショットハッシュが不正です".into()
                        );
                    }
                    let sp = dst_vis
                        .join("snapshots")
                        .join("sha256")
                        .join(&snap_sha[0..2])
                        .join(&snap_sha[2..4])
                        .join(format!("{snap_sha}.json"));
                    if !fs::symlink_metadata(&sp).is_ok_and(|m| m.is_file() && m.len() > 0) {
                        return Err(format!(
                            "移動先ビジュアル記録が参照するスナップショットが欠落しています: {snap_sha}"
                        ));
                    }
                }
            }
        }

        Ok(verified_blobs)
    }

    /// L07: 移動完了後の旧ストアフォルダを安全に削除する（Git pack の読み取り専用属性を解除してから削除）。
    fn remove_store_dir_safely(root: &Path) -> Result<(), String> {
        use crate::local_history_visuals::is_link_or_reparse_point;
        if is_link_or_reparse_point(root)? {
            return Err("削除対象がシンボリックリンクのため削除をスキップしました".into());
        }
        let mut files = Vec::new();
        let mut dirs = Vec::new();
        let mut it = walkdir::WalkDir::new(root).follow_links(false).into_iter();
        while let Some(res) = it.next() {
            let entry = res.map_err(|e| format!("旧フォルダの走査に失敗しました: {e}"))?;
            let path = entry.path();
            if is_link_or_reparse_point(path)? {
                it.skip_current_dir();
                return Err(
                    "旧フォルダ配下にシンボリックリンクがあるため削除を中断しました".into(),
                );
            }
            let meta = fs::symlink_metadata(path)
                .map_err(|e| format!("旧フォルダ項目の確認に失敗しました: {e}"))?;
            if meta.is_dir() {
                dirs.push(path.to_path_buf());
            } else if meta.is_file() {
                files.push(path.to_path_buf());
            }
        }
        for file in files {
            if let Ok(meta) = fs::symlink_metadata(&file) {
                let mut perms = meta.permissions();
                if perms.readonly() {
                    perms.set_readonly(false);
                    let _ = fs::set_permissions(&file, perms);
                }
            }
            fs::remove_file(&file)
                .map_err(|e| format!("旧ファイル {} を削除できません: {e}", file.display()))?;
        }
        dirs.reverse();
        for dir in dirs {
            fs::remove_dir(&dir)
                .map_err(|e| format!("旧フォルダ {} を削除できません: {e}", dir.display()))?;
        }
        Ok(())
    }

    pub(super) fn reject_reparse_ancestors_absolute(path: &Path) -> Result<(), String> {
        use crate::local_history_visuals::is_link_or_reparse_point;
        let mut cur = PathBuf::new();
        for comp in path.components() {
            cur.push(comp);
            if matches!(comp, Component::Normal(_)) && is_link_or_reparse_point(&cur)? {
                return Err(
                    "移動先パスにシンボリックリンクまたはジャンクションが含まれているため拒否しました"
                        .into(),
                );
            }
        }
        Ok(())
    }

    /// L07: 履歴ストアを安全に別ドライブ・別フォルダへ移動する（排他一時フォルダへコピー → 全時点＆CAS＆全ビジュアル検証 → 原子的リネーム → 登録・台帳・VPM切替 → 旧ストア削除）。
    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) fn move_store_in_roots(
        registry_lock: &Mutex<()>,
        data_dir: &Path,
        allowed_roots: &[PathBuf],
        git_exe: PathBuf,
        store_path: &Path,
        new_parent_dir: &Path,
    ) -> Result<(LocalHistoryMoveResult, Vec<LocalHistoryPointView>), String> {
        let (res, pts, _tids) = move_store_in_roots_tracked(
            registry_lock,
            data_dir,
            allowed_roots,
            git_exe,
            store_path,
            new_parent_dir,
            None,
        )?;
        Ok((res, pts))
    }

    fn check_trial_move(
        app: &AppHandle,
        data: &Path,
        record: &TrackedProjectRecord,
        destination: &Path,
    ) -> Result<(), String> {
        let history = app.state::<LocalHistoryState>();
        if !history.trial_private
            || history.desktop_closing.load(Ordering::Acquire)
            || !matches!(
                record.state,
                ProjectTrackingState::Active | ProjectTrackingState::Paused
            )
            || record.pending_relink
            || record.pending_op_id.is_some()
        {
            return Err("記録中か一時停止中のプロジェクトを選び直してください。".into());
        }
        require_trial_root(data, destination)?;
        check_trial_record_root(data, record)?;
        check_binding(record)?;
        let project = Path::new(&record.project_path);
        #[cfg(feature = "uno-host")]
        {
            let current =
                crate::uno_host::trial_history_registration(data, project)?.ok_or(TRIAL_ROOT)?;
            if current.tracking_id != record.tracking_id
                || current.store_binding != record.store_binding
                || current.state != record.state
            {
                return Err(TRIAL_ROOT.into());
            }
        }
        if let Some(conflict) = history.sync_conflict(app, project) {
            return Err(conflict);
        }
        check_unity_closed_for_move(project)
    }

    pub(super) fn check_unity_closed_for_move(project: &Path) -> Result<(), String> {
        reject_reparse_ancestors_absolute(&project.join("Temp/UnityLockfile"))?;
        if unity_lock_state(project) == UnityLockState::Locked {
            return Err("Unity を閉じてから改変履歴を移動してください。".into());
        }
        Ok(())
    }

    pub(super) fn move_store_in_roots_tracked(
        registry_lock: &Mutex<()>,
        data_dir: &Path,
        allowed_roots: &[PathBuf],
        git_exe: PathBuf,
        store_path: &Path,
        new_parent_dir: &Path,
        trial: Option<&AppHandle>,
    ) -> Result<
        (
            LocalHistoryMoveResult,
            Vec<LocalHistoryPointView>,
            Vec<String>,
        ),
        String,
    > {
        use crate::local_history_visuals::{self as visuals, is_link_or_reparse_point};
        use std::collections::BTreeSet;

        if new_parent_dir.as_os_str().is_empty()
            || !new_parent_dir.is_absolute()
            || has_parent_traversal(new_parent_dir)
        {
            return Err(
                "移動先フォルダは絶対パスで指定してください（相対パスや .. は不可）".into(),
            );
        }
        if trial.is_some() {
            require_trial_root(data_dir, new_parent_dir)?;
            require_trial_root(data_dir, store_path.parent().ok_or(TRIAL_ROOT)?)?;
        }
        reject_reparse_ancestors_absolute(new_parent_dir)?;
        if let Ok(meta) = fs::symlink_metadata(new_parent_dir) {
            if !meta.is_dir() {
                return Err("移動先にはフォルダを指定してください".into());
            }
        }

        let validated_src = validate_store_path_in_roots(allowed_roots, store_path)?;
        check_registered_store(data_dir, &validated_src)?;

        let store_dir_name = validated_src
            .file_name()
            .ok_or_else(|| "履歴ストアのフォルダ名を特定できません".to_string())?
            .to_os_string();
        let current_parent = validated_src
            .parent()
            .ok_or_else(|| "現在の保存先親フォルダを特定できません".to_string())?;
        let norm_new_parent = normalize_for_overlap(new_parent_dir)?;
        if path_norm_key(&norm_new_parent.to_string_lossy())
            == path_norm_key(&current_parent.to_string_lossy())
        {
            return Err("移動先フォルダが現在の保存先と同じです".into());
        }

        let src_key = overlap_key(&validated_src)?;
        let new_parent_key = overlap_key(&norm_new_parent)?;
        let src_prefix = if src_key.ends_with('\\') {
            src_key.clone()
        } else {
            format!("{src_key}\\")
        };
        if new_parent_key == src_key || new_parent_key.starts_with(&src_prefix) {
            return Err("現在の履歴ストアの内側には移動できません".into());
        }

        let dest_store_planned = norm_new_parent.join(&store_dir_name);
        if paths_overlap(&validated_src, &dest_store_planned)? {
            return Err("移動先が現在の履歴ストアと重なっているため移動できません".into());
        }
        if fs::symlink_metadata(&dest_store_planned).is_ok() {
            return Err("移動先に同名の履歴フォルダが既に存在します".into());
        }

        // Prohibit mutual overlap with display cache root.
        let cache_root = visuals::display_cache_root(data_dir);
        if paths_overlap(&dest_store_planned, &cache_root)?
            || paths_overlap(&norm_new_parent, &cache_root)?
        {
            return Err("移動先が表示キャッシュフォルダと重なっているため移動できません".into());
        }

        // Collect all other registered stores & existing stores in allowed_roots and prohibit overlap.
        let mut other_stores: Vec<PathBuf> = Vec::new();
        for root in allowed_roots {
            if let Ok(entries) = fs::read_dir(root) {
                for entry in entries.flatten() {
                    let p = entry.path();
                    if trial.is_some() && is_link_or_reparse(&p)? {
                        return Err(TRIAL_ROOT.into());
                    }
                    if p.is_dir() && overlap_key(&p).ok().as_deref() != Some(src_key.as_str()) {
                        other_stores.push(p);
                    }
                }
            }
        }

        // Open source store to verify incomplete exports & collect live/dead points + protected workspaces.
        let src_store = Store::open(
            &validated_src,
            base_open_options(git_exe.clone(), None, None),
        )
        .map_err(format_engine_error)?;
        if !src_store
            .list_incomplete_exports()
            .map_err(format_engine_error)?
            .is_empty()
        {
            return Err(
                "未完了の復元処理が残っているため、履歴ストアを移動できません。先に復元を再開または中止してください"
                    .into(),
            );
        }
        let source_store_id = src_store.store_id().to_string();
        let source_live_raw = src_store.list_unverified().map_err(format_engine_error)?;
        let source_live_map: HashMap<String, String> = source_live_raw
            .iter()
            .map(|p| (p.point_id.clone(), p.content_id.clone()))
            .collect();
        let source_dead_ids: BTreeSet<(String, String, bool)> = src_store
            .dead_points()
            .map_err(format_engine_error)?
            .into_iter()
            .map(|d| (d.point_id, d.content_id, d.expired))
            .collect();
        let mut associated_workspaces: Vec<PathBuf> = src_store
            .known_input_roots()
            .unwrap_or_default()
            .into_iter()
            .collect();
        if let Some(hint_src) = read_store_source_path(&validated_src) {
            associated_workspaces.push(PathBuf::from(hint_src));
        }
        let mut trial_source = None;
        {
            let _reg_guard = unpoisoned(registry_lock);
            let reg = ProjectRegistry::load(data_dir)?;
            let src_norm = path_norm_key(&validated_src.to_string_lossy());
            let mut matched_any = false;
            for rec in reg.projects {
                if let Some(ref sp) = rec.store_path {
                    if path_norm_key(sp) == src_norm {
                        if let Some(app) = trial {
                            check_trial_move(app, data_dir, &rec, new_parent_dir)?;
                            trial_source = Some(rec.clone());
                        }
                        matched_any = true;
                        associated_workspaces.push(PathBuf::from(rec.project_path));
                    } else if trial.is_none() {
                        other_stores.push(PathBuf::from(sp));
                    } else if path_norm_key(sp)
                        == path_norm_key(&dest_store_planned.to_string_lossy())
                    {
                        // An offline or missing directory does not release its registration.
                        return Err("移動先は別のプロジェクトの保存先に登録されています。".into());
                    }
                }
            }
            if !matched_any {
                return Err(
                    "登録済みのプロジェクトに一致する履歴ストアが見つからないため移動できません"
                        .into(),
                );
            }
        }
        for other in &other_stores {
            let other_key = overlap_key(other)?;
            let other_prefix = if other_key.ends_with('\\') {
                other_key.clone()
            } else {
                format!("{other_key}\\")
            };
            if paths_overlap(other, &dest_store_planned)?
                || new_parent_key == other_key
                || new_parent_key.starts_with(&other_prefix)
            {
                return Err(
                    "移動先が他の履歴ストアまたはその内部フォルダと重なっているため移動できません"
                        .into(),
                );
            }
        }
        for ws in &associated_workspaces {
            if paths_overlap(ws, &norm_new_parent)? || paths_overlap(ws, &dest_store_planned)? {
                return Err(
                    "移動先が Unity プロジェクトフォルダと重なっているため移動できません".into(),
                );
            }
            if unity_lock_state(ws) == UnityLockState::Locked {
                return Err(
                    "Unity が起動中のプロジェクトの履歴ストアは移動できません。Unity を閉じてからやり直してください"
                        .into(),
                );
            }
        }
        drop(src_store);

        // Measure full store size (including visuals/) and check >= 110% free disk space.
        let total_bytes = total_dir_bytes_rejecting_reparse(&validated_src)?;
        let required_bytes = total_bytes.saturating_add((total_bytes + 9) / 10);
        if let Some(free_bytes) = disk_free_bytes(&norm_new_parent) {
            if free_bytes < required_bytes {
                return Err(format!(
                    "移動先の空き容量が不足しています（必要: {} バイト以上、空き: {} バイト）",
                    required_bytes, free_bytes
                ));
            }
        }

        // Create destination parent (only after all pre-checks pass) and allocate an EXCLUSIVE staging dir.
        if trial.is_some() {
            require_trial_root(data_dir, &norm_new_parent)?;
        }
        fs::create_dir_all(&norm_new_parent)
            .map_err(|e| format!("移動先親フォルダを作成できません: {e}"))?;
        reject_reparse_ancestors_absolute(&norm_new_parent)?;
        if is_link_or_reparse_point(&norm_new_parent)? {
            return Err("移動先親フォルダがシンボリックリンクのため中止しました".into());
        }
        let dest_parent_canon = strip_win_verbatim(
            fs::canonicalize(&norm_new_parent)
                .map_err(|e| format!("移動先親フォルダのパスを解決できません: {e}"))?,
        );
        let dest_store = dest_parent_canon.join(&store_dir_name);
        if trial.is_some() {
            require_trial_root(data_dir, &dest_parent_canon)?;
        }
        if fs::symlink_metadata(&dest_store).is_ok() {
            return Err("移動先に同名の履歴フォルダが既に存在します".into());
        }

        let stage_name = format!(".libmanor-move-{}.tmp", generate_hex_id(12)?);
        let temp_stage = dest_parent_canon.join(&stage_name);
        fs::create_dir(&temp_stage)
            .map_err(|e| format!("移動用の一時フォルダを作成できません: {e}"))?;
        // The directory's file ID survives its rename. Verify ownership before
        // promotion, reference switching and any cleanup on the trial path.
        let stage_id = trial
            .map(|_| read_dir_file_id(&temp_stage).ok_or(TRIAL_ROOT))
            .transpose()?;
        let check_copy = |path: &Path| -> Result<(), String> {
            if let Some(id) = &stage_id {
                require_trial_root(data_dir, &dest_parent_canon)?;
                if is_link_or_reparse(path)? || read_dir_file_id(path).as_ref() != Some(id) {
                    return Err(TRIAL_ROOT.into());
                }
            }
            Ok(())
        };
        let cleanup_copy = |path: &Path| {
            if check_copy(path).is_ok() {
                let _ = remove_store_dir_safely(path);
            }
        };

        check_copy(&temp_stage)?;
        if let Err(err) = copy_dir_contents_rejecting_reparse(&validated_src, &temp_stage) {
            cleanup_copy(&temp_stage);
            return Err(err);
        }

        // Full verification on `temp_stage` BEFORE atomic rename and BEFORE switching registry/roots!
        let verify_result: Result<(Vec<LocalHistoryPointView>, usize), String> = (|| {
            let dest_handle =
                Store::open(&temp_stage, base_open_options(git_exe.clone(), None, None))
                    .map_err(format_engine_error)?;
            if dest_handle.store_id() != source_store_id {
                return Err("移動先ストアの識別子が一致しません".into());
            }
            let dest_points = dest_handle.list().map_err(format_engine_error)?;
            if dest_points.len() != source_live_map.len() {
                return Err(format!(
                    "移動先ストアの時点数が一致しません（元: {} / 移動先: {}）",
                    source_live_map.len(),
                    dest_points.len()
                ));
            }
            for pt in &dest_points {
                if pt.status != VerificationStatus::Verified {
                    return Err(format!(
                        "移動先ストアの時点 {} の完全性検証に失敗しました",
                        pt.point_id
                    ));
                }
                if source_live_map.get(&pt.point_id).map(String::as_str)
                    != Some(pt.content_id.as_str())
                {
                    return Err(format!(
                        "移動先ストアの時点 {} の内容ハッシュが一致しません",
                        pt.point_id
                    ));
                }
            }
            let dest_dead_ids: BTreeSet<(String, String, bool)> = dest_handle
                .dead_points()
                .map_err(format_engine_error)?
                .into_iter()
                .map(|d| (d.point_id, d.content_id, d.expired))
                .collect();
            if dest_dead_ids != source_dead_ids {
                return Err("移動先ストアの失効時点メタデータが一致しません".into());
            }
            let mapped: Vec<LocalHistoryPointView> =
                dest_points.into_iter().map(map_point).collect();
            drop(dest_handle);
            let verified_visual_blobs = verify_moved_store_files(&validated_src, &temp_stage)?;
            Ok((mapped, verified_visual_blobs))
        })();

        let (verified_point_views, verified_visual_blobs) = match verify_result {
            Ok(v) => v,
            Err(err) => {
                cleanup_copy(&temp_stage);
                return Err(err);
            }
        };

        check_copy(&temp_stage)?;
        // Atomically promote exclusively created `temp_stage` -> `dest_store`.
        // If another folder appeared at `dest_store`, rename fails and we ONLY delete `temp_stage`, NEVER `dest_store`!
        if let Err(err) = fs::rename(&temp_stage, &dest_store) {
            cleanup_copy(&temp_stage);
            return Err(format!(
                "移動先フォルダへの切替に失敗しました（同名フォルダが既に存在する可能性があります）: {err}"
            ));
        }

        // Both copies remain available until every store reference has switched.
        check_copy(&dest_store)?;
        let new_binding = match store_binding(&dest_store) {
            Ok(b) => b,
            Err(err) => {
                cleanup_copy(&dest_store);
                return Err(err);
            }
        };
        let old_store_str = strip_win_verbatim(validated_src.clone())
            .to_string_lossy()
            .into_owned();
        let new_store_str = strip_win_verbatim(dest_store.clone())
            .to_string_lossy()
            .into_owned();
        let new_parent_str = dest_parent_canon.to_string_lossy().into_owned();

        let mut keep_destination = false;
        let switch_res: Result<Vec<String>, String> = (|| {
            use crate::local_history_registry::{
                IMPORT_LEDGER_FILE, PROJECTS_REGISTRY_FILE, StoreMoveUndo,
            };
            let _reg_guard = unpoisoned(registry_lock);
            let mut reg = ProjectRegistry::load(data_dir)?;
            let old_key = path_norm_key(&old_store_str);
            let mut matched_tracking_ids = Vec::new();
            for rec in &mut reg.projects {
                if rec
                    .store_path
                    .as_deref()
                    .is_some_and(|s| path_norm_key(s) == old_key)
                {
                    if let Some(app) = trial {
                        let original = trial_source.as_ref().ok_or(TRIAL_ROOT)?;
                        if rec.tracking_id != original.tracking_id
                            || rec.store_binding != original.store_binding
                            || rec.project_path != original.project_path
                            || rec.fingerprint != original.fingerprint
                            || rec.state != original.state
                            || new_binding.store_id != source_store_id
                        {
                            return Err(TRIAL_ROOT.into());
                        }
                        // The copy and full verification can be lengthy. Do not switch
                        // registries after a replacement, a new Unity session or a sync.
                        check_trial_move(app, data_dir, rec, &dest_parent_canon)?;
                        check_copy(&dest_store)?;
                    }
                    rec.store_path = Some(new_store_str.clone());
                    rec.store_binding = Some(new_binding.clone());
                    rec.custom_history_root = if trial.is_some()
                        && path_norm_key(&new_parent_str)
                            == path_norm_key(&data_dir.join(HISTORY_SUBDIR).to_string_lossy())
                    {
                        None
                    } else {
                        Some(new_parent_str.clone())
                    };
                    matched_tracking_ids.push(rec.tracking_id.clone());
                }
            }
            if matched_tracking_ids.is_empty() {
                return Err(
                    "登録済みのプロジェクトに一致する履歴ストアが見つからないため切替を中止しました"
                        .into(),
                );
            }
            let mut ledger = ImportLedger::load(data_dir)?;
            let mut ledger_changed = false;
            for entry in &mut ledger.entries {
                if path_norm_key(&entry.store_path) == old_key {
                    entry.store_path = new_store_str.clone();
                    ledger_changed = true;
                }
            }
            let mut undo = StoreMoveUndo::default();
            undo.capture_record(data_dir, PROJECTS_REGISTRY_FILE)?;
            if ledger_changed {
                undo.capture_record(data_dir, IMPORT_LEDGER_FILE)?;
            }
            let updates: Result<(), String> = (|| {
                reg.save(data_dir)?;
                if ledger_changed {
                    ledger.save(data_dir)?;
                }
                vpm::rewrite_store_path(data_dir, &validated_src, &dest_store, &mut undo)?;
                Ok(())
            })();
            if let Err(err) = updates {
                if let Err(rollback) = undo.rollback() {
                    keep_destination = true;
                    return Err(format!(
                        "{err}。履歴の参照先を一部元に戻せませんでした。移動元と移動先の両方を保全しました。どちらも削除しないでください。{rollback}"
                    ));
                }
                return Err(err);
            }
            if trial.is_none() {
                record_history_root_hint(data_dir, &dest_parent_canon);
            }
            Ok(matched_tracking_ids)
        })();

        let moved_tracking_ids = match switch_res {
            Ok(ids) => ids,
            Err(err) => {
                if !keep_destination {
                    cleanup_copy(&dest_store);
                }
                return Err(err);
            }
        };

        // Remove old store cleanly; partial cleanup failure is non-fatal (verified dest stays active).
        let warning = (|| {
            if let Some(record) = &trial_source {
                check_trial_record_root(data_dir, record)?;
                check_binding(record)?;
                require_trial_root(data_dir, &dest_parent_canon)?;
                if store_binding(&dest_store)? != new_binding {
                    return Err(TRIAL_ROOT.to_string());
                }
            }
            remove_store_dir_safely(&validated_src)
        })()
        .err()
        .map(|e| format!("移動は完了しましたが、旧ストアの一部を削除できませんでした: {e}"));

        Ok((
            LocalHistoryMoveResult {
                old_store_path: old_store_str,
                new_store_path: new_store_str,
                verified_points: verified_point_views.len(),
                verified_visual_blobs,
                warning,
            },
            verified_point_views,
            moved_tracking_ids,
        ))
    }

    fn visual_diff_priority(path: &str) -> Option<u8> {
        let lower = path.to_ascii_lowercase();
        if lower.ends_with(".mat") {
            return Some(0);
        }
        if lower.ends_with(".shader.meta") {
            return Some(1);
        }
        if is_texture_meta_path(&lower) {
            return Some(2);
        }
        None
    }

    fn is_texture_asset_path(lower: &str) -> bool {
        [
            ".png", ".jpg", ".jpeg", ".tga", ".psd", ".tif", ".tiff", ".webp", ".exr", ".hdr",
            ".bmp",
        ]
        .iter()
        .any(|ext| lower.ends_with(ext))
    }

    fn is_texture_meta_path(lower: &str) -> bool {
        lower
            .strip_suffix(".meta")
            .is_some_and(is_texture_asset_path)
    }

    fn parse_meta_guid(meta_yaml: &str) -> Option<String> {
        for line in meta_yaml.lines() {
            let trimmed = line.trim();
            if let Some(rest) = trimmed.strip_prefix("guid:") {
                let g = rest.trim().trim_matches('"').trim_matches('\'');
                if !g.is_empty() {
                    return Some(g.to_ascii_lowercase());
                }
            }
        }
        None
    }

    pub(super) fn build_file_structured_diff(
        store: &Store,
        cache: &file_diff_cache::Cache,
        live: &[crate::local_history_visuals::CatalogPointInfo],
        left_point_id: &str,
        right_point_id: &str,
    ) -> Result<crate::local_history_visual_diff::VisualStructuredDiff, String> {
        cache.compare(store, live, left_point_id, right_point_id, || {
            compute_file_structured_diff(store, left_point_id, right_point_id)
        })
    }

    fn compute_file_structured_diff(
        store: &Store,
        left_point_id: &str,
        right_point_id: &str,
    ) -> Result<(crate::local_history_visual_diff::VisualStructuredDiff, bool), String> {
        use crate::local_history_visual_diff::{
            self as vdiff, TextureDiffItem, VisualStructuredDiff,
        };
        use std::collections::BTreeSet;

        let (raw, text) = store
            .diff_with_text(left_point_id, right_point_id, visual_diff_priority)
            .map_err(format_engine_error)?;

        // diff_with_text can omit unreadable or over-budget text. Return that
        // partial result for this call only, so a later read can recover.
        let cacheable = raw.iter().all(|entry| {
            if visual_diff_priority(&entry.path).is_none() {
                return true;
            }
            text.get(&entry.path).is_some_and(|[a, b]| {
                (entry.change == "added" || a.is_some())
                    && (entry.change == "deleted" || b.is_some())
            })
        });

        let mut shader_names: HashMap<String, String> = HashMap::new();
        for (path, pair) in &text {
            let lower = path.to_ascii_lowercase();
            if !lower.ends_with(".shader.meta") {
                continue;
            }
            let stem = path
                .rsplit('/')
                .next()
                .unwrap_or(path)
                .trim_end_matches(".meta")
                .trim_end_matches(".shader")
                .to_string();
            for side in pair.iter().flatten() {
                if let Some(guid) = parse_meta_guid(side) {
                    shader_names.insert(guid, stem.clone());
                }
            }
        }

        let mut out = VisualStructuredDiff {
            source: "file_diff".to_string(),
            ..Default::default()
        };

        let mut raw_by_path: HashMap<&str, &libmanor_history::DiffEntry> = HashMap::new();
        let mut texture_paths: BTreeSet<String> = BTreeSet::new();
        for entry in &raw {
            raw_by_path.insert(entry.path.as_str(), entry);
            let lower = entry.path.to_ascii_lowercase();
            if lower.ends_with(".mat") {
                let (left_yaml, right_yaml) = match text.get(&entry.path) {
                    Some([l, r]) => (l.as_deref(), r.as_deref()),
                    None => (None, None),
                };
                if let Some(item) = vdiff::diff_materials(
                    &entry.path,
                    left_yaml,
                    right_yaml,
                    Vec::new(),
                    &shader_names,
                ) {
                    out.materials.push(item);
                }
            } else if is_texture_asset_path(&lower) {
                texture_paths.insert(entry.path.clone());
            } else if is_texture_meta_path(&lower) {
                if let Some(asset_path) = entry.path.strip_suffix(".meta") {
                    texture_paths.insert(asset_path.to_string());
                }
            }
        }

        for tex_path in texture_paths {
            let meta_path = format!("{tex_path}.meta");
            let (left_meta, right_meta) = match text.get(&meta_path) {
                Some([l, r]) => (l.as_deref(), r.as_deref()),
                None => (None, None),
            };
            let asset_entry = raw_by_path.get(tex_path.as_str()).copied();
            let base_item = vdiff::diff_texture_entry(&tex_path, None, None, left_meta, right_meta);
            let content_changed = asset_entry
                .is_some_and(|e| e.change == "added" || e.change == "deleted" || e.content_changed);
            if let Some(mut item) = base_item {
                if content_changed {
                    item.content_changed = true;
                }
                if let Some(e) = asset_entry {
                    if e.change == "added" || e.change == "deleted" {
                        item.change_kind = e.change.clone();
                    }
                }
                out.textures.push(item);
            } else if let Some(e) = asset_entry {
                if content_changed {
                    let display_name = tex_path.rsplit('/').next().unwrap_or(&tex_path).to_string();
                    let guid = right_meta
                        .and_then(parse_meta_guid)
                        .or_else(|| left_meta.and_then(parse_meta_guid));
                    let change_kind = match e.change.as_str() {
                        "added" => "added",
                        "deleted" => "deleted",
                        _ => "modified",
                    }
                    .to_string();
                    out.textures.push(TextureDiffItem {
                        path: tex_path.clone(),
                        display_name,
                        guid,
                        change_kind,
                        content_changed: true,
                        left_sha256: None,
                        right_sha256: None,
                        import_settings_changes: Vec::new(),
                        left_thumbnail_ref: None,
                        right_thumbnail_ref: None,
                        original_size_compare_available: false,
                        compare_note: Some(
                            "縮小サムネイルのみ（原寸比較ではありません）".to_string(),
                        ),
                    });
                }
            }
        }

        Ok((out, cacheable))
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
        count_folder_files(root, None, |_, len| {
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
        cancel_checked_export(allowed_roots, git_exe, store_path, export_id, None)
    }

    pub(super) fn cancel_checked_export(
        allowed_roots: &[PathBuf],
        git_exe: PathBuf,
        store_path: &Path,
        export_id: &str,
        expected: Option<&Path>,
    ) -> Result<(), String> {
        let validated = validate_store_path_in_roots(allowed_roots, store_path)?;
        let mut store = Store::open(&validated, base_open_options(git_exe, None, None))
            .map_err(format_engine_error)?;
        if let Some(destination) = expected {
            // Check the exact interrupted job and its sibling staging folder
            // under the store lock, before the engine checks stage ownership.
            let stale = "中断した復元の作業データを確認できません。履歴を読み直してください。";
            let parent = destination.parent().ok_or(stale)?;
            let stage = parent.join(format!(".libmanor-export-{export_id}.tmp"));
            let pending = store.list_incomplete_exports().map_err(format_engine_error)?;
            let mut matches = pending.iter().filter(|e| e.export_id == export_id);
            let job = matches.next().ok_or(stale)?;
            if matches.next().is_some()
                || strip_win_verbatim(job.destination.clone()) != destination
                || strip_win_verbatim(job.stage_root.clone()) != stage
                || stage == destination
            {
                return Err(stale.into());
            }
        }
        store.cancel_export(export_id).map_err(format_engine_error)
    }

    pub(super) const NON_GUARANTEED_PATHS: [&str; 4] = [
        "LibManor の「Unity で開く」ボタンからの直接起動（Unity 拡張の取り込みキューを経由しない経路）",
        "エクスプローラー等から .unitypackage を直接ダブルクリックして開く操作",
        "VCC / ALCOM など外部ツールからの VPM パッケージ追加・更新",
        "Unity 拡張が未導入・未接続の状態で Unity を開いたまま行った変更（Unity 終了後に自動記録されます）",
    ];

    const STORE_CHANGED: &str = "保存先が見つからないか、別の履歴に入れ替わっています。保存を停止しました。元の保存先を確認してください。";
    pub(super) fn store_binding(path: &Path) -> Result<StoreBinding, String> {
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
        repair_tracking_in_scope(data, roots, git, None)
    }

    pub(super) fn repair_tracking_in_scope(
        data: &Path,
        roots: &[PathBuf],
        git: &Path,
        trial_projects: Option<&[PathBuf]>,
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
                if trial_projects.is_some() {
                    rec.trial_automatic = false;
                    rec.backup.editor_session.clear();
                }
                rec.pending_op_id = None;
                rec.pending_relink = false;
                rec.unity_was_running = false;
                rec.last_error = None;
                rec.needs_relink_reason = Some(
                    "控えから復旧しました。プロジェクトと保存先を確認し、再紐付けしてください。"
                        .into(),
                );
            }
            // Never use paths from a trial backup to probe other stores or
            // projects during the duplicate check. Retain unavailable records
            // as pending; new candidates can only be checked in a known scope.
            let can_probe = trial_projects.is_none_or(|visible| {
                reg.projects.iter().all(|p| {
                    visible.contains(&PathBuf::from(&p.project_path))
                        && check_trial_record_root(data, p).is_ok()
                })
            });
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
                let mut sp = PathBuf::from(&store.store_path);
                let mut input = PathBuf::from(&path);
                let (tracking_id, custom_history_root) = if let Some(visible) = trial_projects {
                    // The trial binds the tracking id to the private store's
                    // directory name. Never follow a source path from metadata.
                    sp = strip_win_verbatim(sp);
                    input = strip_win_verbatim(input);
                    let name = sp.file_name().and_then(|s| s.to_str()).unwrap_or("");
                    let Some(parent) = sp.parent() else {
                        skipped += 1;
                        continue;
                    };
                    if !can_probe
                        || !visible.contains(&input)
                        || !roots.iter().any(|root| root == parent)
                        || name.len() != 17
                        || !name.starts_with("proj_")
                        || !name[5..].bytes().all(|c| c.is_ascii_hexdigit())
                        || reg.projects.iter().any(|p| p.tracking_id == name)
                    {
                        skipped += 1;
                        continue;
                    }
                    let custom = (parent != data.join(HISTORY_SUBDIR))
                        .then(|| parent.to_string_lossy().into_owned());
                    (name.to_owned(), custom)
                } else {
                    (format!("proj_{}", generate_hex_id(6)?), None)
                };
                let sp = sp.as_path();
                let input = input.as_path();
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
                    tracking_id,
                    fingerprint: compute_fingerprint(input),
                    project_path: input.to_string_lossy().into_owned(),
                    display_name: store.display_name,
                    store_path: Some(sp.to_string_lossy().into_owned()),
                    store_binding: Some(binding),
                    custom_history_root,
                    state: ProjectTrackingState::NeedsRelink,
                    pending_op_id: None,
                    pending_relink: false,
                    needs_relink_reason: Some("履歴から見つかった候補です。元のプロジェクトを確認し、再紐付けしてください。".into()),
                    trial_automatic: false,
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
        reconcile_selected(data_dir, git_exe, None)
    }

    pub(super) fn reconcile_selected(
        data_dir: &Path,
        git_exe: Option<&Path>,
        initial: Option<&TrackedProjectRecord>,
    ) -> Result<ProjectRegistry, String> {
        let mut reg = ProjectRegistry::load(data_dir)?;
        let mut changed = false;
        for rec in &mut reg.projects {
            if let Some(expected) = initial {
                if rec.tracking_id != expected.tracking_id {
                    continue;
                }
                if rec.state != ProjectTrackingState::Initializing
                    || rec.project_path != expected.project_path
                    || rec.pending_op_id != expected.pending_op_id
                    || rec.store_path != expected.store_path
                    || rec.store_binding != expected.store_binding
                    || rec.fingerprint != expected.fingerprint
                    || rec.pending_relink
                    || rec.custom_history_root != expected.custom_history_root
                {
                    return Err("履歴の登録が変わりました。もう一度読み直してください。".into());
                }
            }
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
                if is_link_or_reparse(&p).unwrap_or(true)
                    || !p.is_dir()
                    || is_link_or_reparse(&p.join("store.json")).unwrap_or(true)
                    || !p.join("store.json").is_file()
                {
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
            trial_automatic: false,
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
        change_project_state(
            relink_git,
            data_dir,
            tracking_id,
            action,
            new_path,
            ProjectRegistry::load(data_dir)?,
        )
    }

    pub(super) fn change_project_state(
        relink_git: Option<&Path>,
        data_dir: &Path,
        tracking_id: &str,
        action: &str,
        new_path: Option<&Path>,
        mut reg: ProjectRegistry,
    ) -> Result<TrackedProjectRecord, String> {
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
                if rec.trial_automatic {
                    rec.unity_was_running = false;
                    rec.backup.editor_session.clear();
                }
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
        slot: &Mutex<Option<ProgressGuard>>,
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
        Arc<Mutex<Option<ProgressGuard>>>,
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
    let standard = resolve_history_root(&app, &history)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let (is_enabled, configured) = match app.try_state::<AppState>() {
        Some(state) if !standalone && supported() => {
            let connection = database(&state)?;
            (
                enabled(&connection)?,
                if history.trial_private {
                    None
                } else {
                    db::setting(&connection, DEFAULT_ROOT_KEY)?
                },
            )
        }
        _ => (false, None),
    };
    #[cfg(feature = "uno-host")]
    let configured = if history.trial_private {
        let data = resolve_app_data_dir(&app, &history)?;
        crate::history_locations::Catalog::load(&data)
            .ok()
            .map(|catalog| catalog.default_root(&data).to_string_lossy().into_owned())
    } else {
        configured
    };
    Ok(LocalHistoryStatus {
        supported: supported(),
        enabled: is_enabled,
        history_root: configured
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| standard.clone()),
        standard_history_root: standard,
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
    local_history_set_enabled_native(app, state, history, enabled)
}

pub(crate) fn local_history_set_enabled_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    enabled: bool,
) -> Result<LocalHistoryStatus, String> {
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
        #[cfg(all(windows, feature = "experimental-local-history", feature = "uno-host"))]
        if history.trial_private {
            let data = resolve_app_data_dir(&app, &history)?;
            desktop::forget_open_sessions(&history, &data)?;
        }
    } else {
        history.epoch.fetch_add(1, Ordering::SeqCst);
        maybe_start_watcher(&app);
    }
    drop(_order);
    local_history_status(app, history)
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
        app.notify_change(Change::History);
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

// Separate from the full project scan so an existing history can also flag a
// stale extension without estimating the size of Assets again.
#[tauri::command(async)]
pub async fn local_history_unity_extension(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    project_path: String,
) -> Result<LocalHistoryUnityExtension, String> {
    require_main_view(&view)?;
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let enabled = {
            let conn = database(&state)?;
            crate::unity_bridge::enabled(&conn)?
        };
        let local = app.path().local_data_dir().ok();
        let project = PathBuf::from(project_path.trim());
        blocking(move || {
            engine::validate_unity_project_root_with_options(&project, true)?;
            Ok(extension::inspect(&project, local.as_deref(), enabled))
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &project_path);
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
    local_history_preview_init_native(app, state, history, project_path, custom_root).await
}

pub(crate) async fn local_history_preview_init_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    project_path: String,
    custom_root: Option<String>,
) -> Result<LocalHistoryInitPreview, String> {
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let default_root = resolve_history_root(&app, &history)?;
        let allowed_roots = allowed_history_roots(&app, &history)?;
        let proj = PathBuf::from(project_path.trim());
        let configured = if history.trial_private {
            None
        } else {
            db::setting(&*database(&state)?, DEFAULT_ROOT_KEY)?
        };
        let custom = initial_history_root(custom_root.as_deref(), configured)?;
        let conflict = history.sync_conflict(&app, &proj);
        if history.trial_private {
            let data = resolve_app_data_dir(&app, &history)?;
            check_trial_preview_root(&data, custom.as_deref().unwrap_or(&default_root))?;
        }
        let git = engine::resolve_git_executable_strict(&app)?;
        blocking(move || {
            engine::preview_init_for_project(
                &git,
                &allowed_roots,
                &default_root,
                &proj,
                custom.as_deref(),
                conflict,
            )
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &project_path, &custom_root);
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
    local_history_start_project_native(
        app,
        state,
        history,
        project_path,
        display_name,
        custom_root,
        mode,
        relink_store_path,
        job_key,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn local_history_start_project_native(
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
        // 再紐付けでは旧ストアの親を使い、現在の既定値や初回画面の選択は記録しない。
        let custom = if mode.as_deref() == Some("relink") {
            None
        } else {
            let configured = if history.trial_private {
                None
            } else {
                db::setting(&*database(&state)?, DEFAULT_ROOT_KEY)?
            };
            initial_history_root(custom_root.as_deref(), configured)?
        };
        let relink_sp = relink_store_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let mode_str = mode.unwrap_or_else(|| "new".to_string());
        let conflict = history.sync_conflict(&app, &proj);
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
            if h.trial_private {
                require_trial_root(&data_dir, custom.as_deref().unwrap_or(&default_root))?;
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
            app.notify_change(Change::History);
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
    local_history_set_project_state_native(app, state, history, tracking_id, action, new_path).await
}

pub(crate) async fn local_history_set_project_state_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    tracking_id: String,
    action: String,
    new_path: Option<String>,
) -> Result<TrackedProjectRecord, String> {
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
            app.notify_change(Change::History);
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
        app.notify_change(Change::History);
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
    local_history_capture_native(
        app,
        state,
        history,
        project_path,
        display_name,
        reason,
        job_key,
    )
    .await
}

pub(crate) async fn local_history_capture_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    project_path: String,
    display_name: Option<String>,
    reason: Option<String>,
    job_key: Option<String>,
) -> Result<LocalHistoryCaptureResult, String> {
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
        let conflict = history.sync_conflict(&app, &input);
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
            if history.trial_private {
                check_trial_record_root(&data_dir, rec)?;
            }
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
                if h.trial_private {
                    check_trial_record_root(&data_dir_worker, row)?;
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
                        m.last_error = cap.message.clone();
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
            app.notify_change(Change::History);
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
    local_history_points_native(
        app,
        state,
        history,
        store_path,
        verify,
        move |done, total, point| {
            let _ = updates.send((done, total, point));
        },
    )
    .await
}

pub(crate) async fn local_history_points_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    verify: bool,
    updates: impl Fn(usize, usize, LocalHistoryPointView) + Send + 'static,
) -> Result<LocalHistoryPointsReply, String> {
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
                |point, done, total| updates(done, total, point),
            )
        })
        .await;
        if let Ok(ref reply) = result {
            if verify {
                history.record_verified_points(Path::new(&reply.store_path), &reply.points);
            }
        }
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
    local_history_describe_native(app, state, history, store_path, point_id).await
}

pub(crate) async fn local_history_describe_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    point_id: String,
) -> Result<LocalHistoryPointView, String> {
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data = resolve_app_data_dir(&app, &history)?;
        let roots = allowed_history_roots(&app, &history)?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        let sp = PathBuf::from(&store_path);
        let sp_for_cache = sp.clone();
        let lock = history.lock_for(&sp);
        let (slot, cb) =
            engine::make_tauri_progress(app.clone(), "local-history-verify", "履歴の検証");
        let result = blocking(move || {
            let _guard = unpoisoned(&lock);
            engine::check_registered_store(&data, &sp)?;
            engine::describe_with_progress(&roots, git_exe, &sp, &point_id, Some(cb))
        })
        .await;
        if let Ok(ref pt) = result {
            history.record_verified_point(&sp_for_cache, pt);
        }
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
    local_history_plan_export_native(app, state, history, store_path, point_id, destination).await
}

pub(crate) async fn local_history_plan_export_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    point_id: String,
    destination: String,
) -> Result<LocalHistoryExportPlanView, String> {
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
    local_history_export_native(
        app,
        state,
        history,
        store_path,
        point_id,
        destination,
        export_id,
        job_key,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn local_history_export_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    point_id: String,
    destination: String,
    export_id: Option<String>,
    job_key: Option<String>,
) -> Result<LocalHistoryExportPlanView, String> {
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
    local_history_restore_targets_native(app, history, store_path).await
}

pub(crate) async fn local_history_restore_targets_native(
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    store_path: String,
) -> Result<Vec<Value>, String> {
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data = resolve_app_data_dir(&app, &history)?;
        let roots = allowed_history_roots(&app, &history)?;
        blocking(move || {
            let store = engine::validate_store_path_in_roots(&roots, Path::new(&store_path))?;
            engine::check_registered_store(&data, &store)?;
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
    local_history_retry_registration_native(app, history, store_path, export_id).await
}

pub(crate) async fn local_history_retry_registration_native(
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    export_id: String,
) -> Result<(), String> {
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data = resolve_app_data_dir(&app, &history)?;
        let roots = allowed_history_roots(&app, &history)?;
        blocking(move || {
            let store = engine::validate_store_path_in_roots(&roots, Path::new(&store_path))?;
            engine::check_registered_store(&data, &store)?;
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
    local_history_resume_export_native(app, state, history, store_path, export_id, job_key).await
}

pub(crate) async fn local_history_resume_export_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    export_id: String,
    job_key: Option<String>,
) -> Result<String, String> {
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
    local_history_cancel_export_native(app, state, history, store_path, export_id, None).await
}

pub(crate) async fn local_history_cancel_export_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    export_id: String,
    destination: Option<PathBuf>,
) -> Result<(), String> {
    ensure_enabled(&state)?;
    cancel_export_common(false, &app, &history, store_path, export_id, destination).await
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
        app.notify_change(Change::History);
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
    local_history_promote_backup_native(app, state, history, store_path, point_id).await
}

pub(crate) async fn local_history_promote_backup_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    point_id: String,
) -> Result<(), String> {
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
        app.notify_change(Change::History);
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
    local_history_protect_native(app, state, history, store_path, point_id, protected).await
}

pub(crate) async fn local_history_protect_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    point_id: String,
    protected: bool,
) -> Result<LocalHistoryPointView, String> {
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
    local_history_diff_native(app, state, history, store_path, from_point_id, to_point_id).await
}

pub(crate) async fn local_history_diff_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    from_point_id: String,
    to_point_id: String,
) -> Result<LocalHistoryDiffReply, String> {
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

#[cfg_attr(
    not(all(windows, feature = "experimental-local-history")),
    allow(dead_code)
)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnityVisualConfigBody {
    #[serde(default)]
    project: String,
    #[serde(default)]
    avatar_ids: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct UnityVec3 {
    #[serde(default)]
    x: f32,
    #[serde(default)]
    y: f32,
    #[serde(default)]
    z: f32,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct UnityCameraFramingAnchor {
    #[serde(default)]
    spec_version: u32,
    #[serde(default)]
    framing_revision: u32,
    #[serde(default)]
    foot_y: f32,
    #[serde(default)]
    hips_y: f32,
    #[serde(default)]
    head_y: f32,
    #[serde(default)]
    eye_pos: Option<UnityVec3>,
    #[serde(default)]
    forward: Option<UnityVec3>,
    #[serde(default)]
    unit_height: f32,
    #[serde(default)]
    full_body_target: Option<UnityVec3>,
    #[serde(default)]
    full_body_distance: f32,
    #[serde(default)]
    full_body_fov: f32,
    #[serde(default)]
    face_target: Option<UnityVec3>,
    #[serde(default)]
    face_distance: f32,
    #[serde(default)]
    face_fov: f32,
    #[serde(default)]
    has_baseline_bounds: bool,
    #[serde(default)]
    baseline_min_x: f32,
    #[serde(default)]
    baseline_max_x: f32,
    #[serde(default)]
    baseline_min_y: f32,
    #[serde(default)]
    baseline_max_y: f32,
}

#[cfg_attr(
    not(all(windows, feature = "experimental-local-history")),
    allow(dead_code)
)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnityPluginVersionEntry {
    #[serde(default)]
    name: String,
    #[serde(default)]
    version: String,
}

#[cfg_attr(
    not(all(windows, feature = "experimental-local-history")),
    allow(dead_code)
)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnityVisualCaptureBody {
    #[serde(default)]
    project: String,
    #[serde(default)]
    avatar_id: String,
    #[serde(default)]
    avatar_name: Option<String>,
    #[serde(default)]
    source: Option<String>,
    #[serde(default)]
    object_id: Option<String>,
    #[serde(default)]
    scene_revision: Option<String>,
    #[serde(default)]
    active_in_scene: Option<bool>,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    point_id: Option<String>,
    #[serde(default)]
    content_id: Option<String>,
    #[serde(default)]
    op_id: Option<String>,
    #[serde(default)]
    captured_at_utc: Option<String>,
    #[serde(default)]
    capture_spec_version: Option<u32>,
    #[serde(default)]
    #[allow(dead_code)]
    framing_revision: Option<u32>,
    #[serde(default)]
    anchor: Option<UnityCameraFramingAnchor>,
    #[serde(default)]
    overflow_detected: bool,
    #[serde(default)]
    eval_mode: Option<String>,
    #[serde(default)]
    capture_duration_ms: Option<u32>,
    #[serde(default)]
    unity_version: Option<String>,
    #[serde(default)]
    color_space: Option<String>,
    #[serde(default)]
    render_pipeline: Option<String>,
    #[serde(default)]
    background_preset: Option<String>,
    #[serde(default)]
    lighting_preset: Option<String>,
    #[serde(default)]
    pose_preset: Option<String>,
    #[serde(default)]
    plugin_versions: Vec<UnityPluginVersionEntry>,
    #[serde(default)]
    full_body_png_base64: Option<String>,
    #[serde(default)]
    face_closeup_png_base64: Option<String>,
    #[serde(default)]
    material_snapshot: Option<Value>,
    #[serde(default)]
    is_manual_recapture: bool,
    #[serde(default)]
    framing_reset_applied: bool,
}

#[cfg_attr(
    not(all(windows, feature = "experimental-local-history")),
    allow(dead_code)
)]
fn parse_visual_eval_mode_str(
    raw: Option<&str>,
) -> Option<crate::local_history_visuals::VisualEvalMode> {
    use crate::local_history_visuals::VisualEvalMode;
    match raw?.trim() {
        "" => None,
        "saved_assets" | "savedAssets" => Some(VisualEvalMode::SavedAssets),
        "ndmf_preview" | "ndmfPreview" => Some(VisualEvalMode::NdmfPreview),
        "post_build" | "postBuild" => Some(VisualEvalMode::PostBuild),
        _ => Some(VisualEvalMode::Unknown),
    }
}

#[cfg_attr(
    not(all(windows, feature = "experimental-local-history")),
    allow(dead_code)
)]
fn unity_anchor_to_stored(
    anchor: &UnityCameraFramingAnchor,
) -> Option<crate::local_history_visuals::CameraFramingAnchor> {
    use crate::local_history_visuals::{CameraFramingAnchor, CameraShotFraming, Vec3F32};
    if !anchor.full_body_distance.is_finite()
        || anchor.full_body_distance <= 0.0
        || !anchor.face_distance.is_finite()
        || anchor.face_distance <= 0.0
        || !anchor.full_body_fov.is_finite()
        || anchor.full_body_fov <= 0.0
        || anchor.full_body_fov >= 180.0
        || !anchor.face_fov.is_finite()
        || anchor.face_fov <= 0.0
        || anchor.face_fov >= 180.0
    {
        return None;
    }
    let to_vec3 = |v: Option<&UnityVec3>, def: [f32; 3]| Vec3F32 {
        x: v.map(|p| p.x).unwrap_or(def[0]),
        y: v.map(|p| p.y).unwrap_or(def[1]),
        z: v.map(|p| p.z).unwrap_or(def[2]),
    };
    let forward = to_vec3(anchor.forward.as_ref(), [0.0, 0.0, 1.0]);
    let full_target = to_vec3(anchor.full_body_target.as_ref(), [0.0, 0.85, 0.0]);
    let face_target = to_vec3(anchor.face_target.as_ref(), [0.0, 1.48, 0.0]);
    let eye_pos = anchor
        .eye_pos
        .as_ref()
        .map(|e| json!({ "x": e.x, "y": e.y, "z": e.z }));
    Some(CameraFramingAnchor {
        full_body: CameraShotFraming {
            target: full_target,
            forward: forward.clone(),
            distance: anchor.full_body_distance,
            fov: anchor.full_body_fov,
            width: 768,
            height: 1152,
        },
        face_closeup: CameraShotFraming {
            target: face_target,
            forward,
            distance: anchor.face_distance,
            fov: anchor.face_fov,
            width: 1024,
            height: 1024,
        },
        foot_y: anchor.foot_y.is_finite().then_some(anchor.foot_y),
        head_y: anchor.head_y.is_finite().then_some(anchor.head_y),
        basis: Some("humanoid_bones".to_string()),
        extra: Some(json!({
            "specVersion": anchor.spec_version.max(1),
            "hipsY": if anchor.hips_y.is_finite() { anchor.hips_y } else { 0.0 },
            "unitHeight": if anchor.unit_height.is_finite() { anchor.unit_height } else { 0.0 },
            "eyePos": eye_pos.unwrap_or_else(|| json!({ "x": 0.0, "y": 0.0, "z": 0.0 })),
            "hasBaselineBounds": anchor.has_baseline_bounds,
            "baselineMinX": if anchor.baseline_min_x.is_finite() { anchor.baseline_min_x } else { 0.0 },
            "baselineMaxX": if anchor.baseline_max_x.is_finite() { anchor.baseline_max_x } else { 1.0 },
            "baselineMinY": if anchor.baseline_min_y.is_finite() { anchor.baseline_min_y } else { 0.0 },
            "baselineMaxY": if anchor.baseline_max_y.is_finite() { anchor.baseline_max_y } else { 1.0 },
        })),
    })
}

#[cfg_attr(
    not(all(windows, feature = "experimental-local-history")),
    allow(dead_code)
)]
fn stored_anchor_to_unity_json(
    anchor: &crate::local_history_visuals::CameraFramingAnchor,
    framing_revision: u32,
) -> Value {
    let extra = anchor.extra.as_ref();
    let spec_version = extra
        .and_then(|v| v.get("specVersion"))
        .and_then(Value::as_u64)
        .unwrap_or(1) as u32;
    let hips_y = extra
        .and_then(|v| v.get("hipsY"))
        .and_then(Value::as_f64)
        .unwrap_or(0.0) as f32;
    let foot_y = anchor.foot_y.unwrap_or(0.0);
    let head_y = anchor.head_y.unwrap_or(0.0);
    let unit_height = extra
        .and_then(|v| v.get("unitHeight"))
        .and_then(Value::as_f64)
        .map(|h| h as f32)
        .filter(|h| h.is_finite() && *h > 0.0)
        .unwrap_or_else(|| (head_y - foot_y).max(0.0));
    let eye_pos = extra
        .and_then(|v| v.get("eyePos"))
        .cloned()
        .unwrap_or_else(|| {
            json!({
                "x": anchor.face_closeup.target.x,
                "y": anchor.face_closeup.target.y,
                "z": anchor.face_closeup.target.z,
            })
        });
    json!({
        "specVersion": spec_version.max(1),
        "framingRevision": framing_revision.max(1),
        "footY": foot_y,
        "hipsY": hips_y,
        "headY": head_y,
        "eyePos": eye_pos,
        "forward": {
            "x": anchor.full_body.forward.x,
            "y": anchor.full_body.forward.y,
            "z": anchor.full_body.forward.z,
        },
        "unitHeight": unit_height,
        "fullBodyTarget": {
            "x": anchor.full_body.target.x,
            "y": anchor.full_body.target.y,
            "z": anchor.full_body.target.z,
        },
        "fullBodyDistance": anchor.full_body.distance,
        "fullBodyFov": anchor.full_body.fov,
        "faceTarget": {
            "x": anchor.face_closeup.target.x,
            "y": anchor.face_closeup.target.y,
            "z": anchor.face_closeup.target.z,
        },
        "faceDistance": anchor.face_closeup.distance,
        "faceFov": anchor.face_closeup.fov,
        "hasBaselineBounds": extra
            .and_then(|v| v.get("hasBaselineBounds"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        "baselineMinX": extra
            .and_then(|v| v.get("baselineMinX"))
            .and_then(Value::as_f64)
            .unwrap_or(0.0) as f32,
        "baselineMaxX": extra
            .and_then(|v| v.get("baselineMaxX"))
            .and_then(Value::as_f64)
            .unwrap_or(1.0) as f32,
        "baselineMinY": extra
            .and_then(|v| v.get("baselineMinY"))
            .and_then(Value::as_f64)
            .unwrap_or(0.0) as f32,
        "baselineMaxY": extra
            .and_then(|v| v.get("baselineMaxY"))
            .and_then(Value::as_f64)
            .unwrap_or(1.0) as f32,
    })
}

fn visual_config_disabled_reply() -> Value {
    json!({
        "enabled": false,
        "captureInactiveAvatars": false,
        "debounceSeconds": crate::local_history_visuals::DEFAULT_DEBOUNCE_SECONDS,
        "minIntervalSeconds": crate::local_history_visuals::DEFAULT_MIN_INTERVAL_SECONDS,
        "maxFreezeMs": crate::local_history_visuals::DEFAULT_MAX_FREEZE_MS,
        "evalMode": "saved_assets",
        "backgroundPreset": "neutral_gray",
        "avatars": [],
    })
}

/// A regular capture of a manually saved point can have reason "manual".
/// In the trial it is not a request to consume a pending avatar portrait.
#[cfg(all(windows, feature = "experimental-local-history"))]
fn manual_recapture(req: &UnityVisualCaptureBody, trial_private: bool) -> bool {
    req.is_manual_recapture
        || req.reason.as_deref().map(str::trim).is_some_and(|reason| {
            reason == "manual_recapture" || (!trial_private && reason == "manual")
        })
}

#[cfg(all(windows, feature = "experimental-local-history"))]
fn accepts_visual_upload(
    store: &Path,
    trial_private: bool,
    avatar_id: &str,
    manual: bool,
) -> Result<bool, (u16, String)> {
    use crate::local_history_visuals as visuals;
    let settings = visuals::load_profile_settings(store, trial_private).map_err(|e| (500, e))?;
    if trial_private && manual {
        let avatars = visuals::load_avatars(store).map_err(|e| (500, e))?;
        if !avatars
            .iter()
            .any(|avatar| avatar.avatar_id == avatar_id && avatar.recapture_requested)
        {
            return Err((409, "このアバターの再撮影は予約されていません。".into()));
        }
    }
    Ok(manual || settings.auto_capture_enabled)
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
    // Neither a late status probe nor an import notification may resurrect
    // an editor session after the trial's global switch has been turned off.
    let _trial_order = (history.trial_private
        && matches!(
            route,
            Route::HistoryStatus | Route::HistoryImportMark | Route::VisualConfig
        ))
    .then(|| unpoisoned(&history.toggle_lock));
    if history.desktop_closing.load(Ordering::Acquire) {
        return Err((503, "試用版を終了しています。".into()));
    }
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
                if history.trial_private && !rec.trial_automatic {
                    return Ok(json!({
                        "supported": true, "enabled": false,
                        "projectState": "disabled", "trackingId": Value::Null,
                    }));
                }
                if rec.state == ProjectTrackingState::Active {
                    let path = Path::new(proj_trimmed);
                    if history.trial_private
                        && (!history.watch_target(&data_dir, path, rec)
                            || history.sync_conflict(app, path).is_some())
                    {
                        return Err((
                            409,
                            "履歴の登録、保存先、プロジェクトの同期設定を確認してください。".into(),
                        ));
                    }
                    if engine::check_capture_target(rec, Path::new(proj_trimmed)).is_err() {
                        rec.state = ProjectTrackingState::NeedsRelink;
                        rec.needs_relink_reason = Some(
                            "プロジェクトまたは保存先を確認できないため、自動記録を保留しました。"
                                .to_string(),
                        );
                        let tid = rec.tracking_id.clone();
                        let _ = reg.save(&data_dir);
                        app.notify_change(Change::History);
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
                        app.notify_change(Change::History);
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

    if route == Route::VisualConfig {
        if !supported() || !is_on {
            return Ok(visual_config_disabled_reply());
        }
        #[cfg(all(windows, feature = "experimental-local-history"))]
        {
            let req = serde_json::from_str::<UnityVisualConfigBody>(body)
                .map_err(|_| (400, "ビジュアル設定の照会要求を読めません".to_owned()))?;
            let proj_trimmed = req.project.trim();
            if proj_trimmed.is_empty() {
                return Err((400, "プロジェクトが指定されていません".into()));
            }
            let data_dir = resolve_app_data_dir(app, &history).map_err(|e| (500, e))?;
            let norm_key = path_norm_key(proj_trimmed);
            let tracked = {
                let _g = unpoisoned(&history.registry_lock);
                ProjectRegistry::load(&data_dir)
                    .map_err(|e| (500, e))?
                    .find_by_path(&norm_key)
                    .cloned()
            };
            let Some(rec) = tracked else {
                return Ok(visual_config_disabled_reply());
            };
            if rec.state != ProjectTrackingState::Active
                || !history.allows_visual_target(app, &data_dir, Path::new(proj_trimmed), &rec)
                || engine::check_capture_target(&rec, Path::new(proj_trimmed)).is_err()
            {
                return Ok(visual_config_disabled_reply());
            }
            let Some(store_path_str) = rec.store_path.as_deref() else {
                return Ok(visual_config_disabled_reply());
            };
            let roots =
                checked_store_roots(app, &history, Some(store_path_str)).map_err(|e| (409, e))?;
            let store_path = PathBuf::from(store_path_str);
            if !store_path.is_dir() {
                return Ok(visual_config_disabled_reply());
            }
            let validated =
                engine::validate_store_path_in_roots(&roots, &store_path).map_err(|e| (409, e))?;
            engine::check_registered_store(&data_dir, &validated).map_err(|e| (409, e))?;

            let settings = crate::local_history_visuals::load_profile_settings(
                &validated,
                history.trial_private,
            )
            .map_err(|e| (500, e))?;
            let avatars =
                crate::local_history_visuals::load_avatars(&validated).map_err(|e| (500, e))?;
            let filter_ids: std::collections::HashSet<&str> = req
                .avatar_ids
                .iter()
                .map(String::as_str)
                .filter(|s| !s.trim().is_empty())
                .collect();
            let avatar_configs: Vec<Value> = avatars
                .iter()
                .filter(|av| {
                    !history.trial_private
                        || settings.auto_capture_enabled
                        || av.recapture_requested
                })
                .filter(|av| filter_ids.is_empty() || filter_ids.contains(av.avatar_id.as_str()))
                .map(|av| {
                    let mut obj = serde_json::Map::new();
                    obj.insert("avatarId".into(), json!(av.avatar_id));
                    obj.insert("resetFraming".into(), json!(av.framing_reset_requested));
                    obj.insert("recaptureRequested".into(), json!(av.recapture_requested));
                    obj.insert("requestedEvalMode".into(), json!(av.recapture_eval_mode));
                    if let Some(ref anchor) = av.framing_anchor {
                        obj.insert(
                            "anchor".into(),
                            stored_anchor_to_unity_json(anchor, av.framing_revision),
                        );
                    }
                    obj.insert(
                        "lastSceneRevision".into(),
                        json!(av.last_scene_revision.clone().unwrap_or_default()),
                    );
                    Value::Object(obj)
                })
                .collect();
            return Ok(json!({
                "enabled": settings.auto_capture_enabled,
                "captureInactiveAvatars": settings.capture_inactive_avatars,
                "debounceSeconds": settings.debounce_seconds,
                "minIntervalSeconds": settings.min_interval_seconds,
                "maxFreezeMs": settings.max_freeze_ms,
                "evalMode": settings.eval_mode,
                "backgroundPreset": "neutral_gray",
                "avatars": avatar_configs,
            }));
        }
        #[cfg(not(all(windows, feature = "experimental-local-history")))]
        {
            let _ = body;
            return Ok(visual_config_disabled_reply());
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
                if history.trial_private {
                    let data = resolve_app_data_dir(app, &history).map_err(|e| (500, e))?;
                    let registry = ProjectRegistry::load(&data).map_err(|e| (500, e))?;
                    if !matches!(
                        req.reason.as_deref(),
                        None | Some(
                            "manual"
                                | "working_backup"
                                | "saved_backup"
                                | "unsaved_material"
                                | "before_import"
                        )
                    ) || !registry
                        .find_by_path(&path_norm_key(req.project.trim()))
                        .is_some_and(|p| history.watch_target(&data, &input, p))
                    {
                        return Err((
                            409,
                            "試用版で自動記録を有効にしたプロジェクトを確認してください。".into(),
                        ));
                    }
                }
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
                    if !history.watches(rec) || !history.watch_target(&data_dir, &input, rec) {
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
                        app.notify_change(Change::History);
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
                if let Some(conflict) = history.sync_conflict(app, &input) {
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
                let cancel_flag = {
                    let _order = unpoisoned(&history.toggle_lock);
                    if history.desktop_closing.load(Ordering::Acquire)
                        || history.current_epoch() != epoch_before
                    {
                        return Err((
                            409,
                            "記録の設定が変わりました。もう一度確認してください。".into(),
                        ));
                    }
                    history.register_job(job_key.clone())
                };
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
                                                && h.watches(p)
                                                && h.watch_target(&data_dir, &input, &tracked_rec)
                                                && p.fingerprint
                                                    .matches(&compute_fingerprint(&input))
                                        })
                                })
                            };
                            if !still_active {
                                Err("このプロジェクトの履歴記録は一時停止または解除されたため、待機中の保存を中止しました".to_string())
                            } else {
                                let conflict_now = h.sync_conflict(&app_worker, &input);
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
                                h.watches(m)
                                    && (!h.trial_private || h.current_epoch() == epoch_before)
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
                                    if !editor_edit || res.message.is_some() {
                                        m.last_error = res.message.clone();
                                    }
                                    true
                                } else {
                                    m.backup_problem("capture", tracked_rec.backup.backup_revision)
                                };
                                if changed && reg.save(&data_dir).is_ok() {
                                    app_worker.notify_change(Change::History);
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
                let apply = |req| {
                    #[cfg(feature = "uno-host")]
                    if history.trial_private {
                        return desktop::import_plan(app, &history, &data_dir, req);
                    }
                    let _g = unpoisoned(&history.registry_lock);
                    engine::apply_import_plan(&data_dir, req)
                };
                let ok = apply(req).map_err(|e| (500, e))?;
                if ok {
                    app.notify_change(Change::History);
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
                #[cfg(feature = "uno-host")]
                if history.trial_private
                    && !desktop::can_mark(&data_dir, req.import_id.trim(), req.phase.trim())
                        .map_err(|e| (409, e))?
                {
                    return Ok(json!({"ok": false}));
                }
                let updated = engine::mark_import_phase_in_data_dir(
                    &data_dir,
                    req.import_id.trim(),
                    req.phase.trim(),
                )
                .map_err(|e| (400, e))?;
                app.notify_change(Change::History);
                Ok(json!({ "ok": updated }))
            }
            Route::VisualCapture => {
                use crate::local_history_visuals::{
                    self as visuals, AutoCaptureInput, BindingBasis, MAX_AUTO_CAPTURE_IMAGE_BYTES,
                };
                use std::collections::BTreeMap;

                // Step A (pre-lock): validate input, capture epoch & active tracking state,
                // and decode + pre-validate Base64 PNG/WebP images OUTSIDE `history.lock_for`.
                let epoch_before = {
                    let _order = unpoisoned(&history.toggle_lock);
                    let conn = database(&state).map_err(|e| (500, e))?;
                    if !enabled(&conn).map_err(|e| (500, e))? {
                        return Err((409, DISABLED_MSG.to_string()));
                    }
                    history.current_epoch()
                };

                let req: UnityVisualCaptureBody = serde_json::from_str(body)
                    .map_err(|_| (400, "自動撮影データの形式を読めません".to_string()))?;
                let proj_trimmed = req.project.trim();
                if proj_trimmed.is_empty() {
                    return Err((400, "プロジェクトが指定されていません".into()));
                }
                let avatar_id = req.avatar_id.trim().to_string();
                if !visuals::is_valid_id(&avatar_id) {
                    return Err((400, "アバター識別子の形式が不正です".into()));
                }

                let data_dir = resolve_app_data_dir(app, &history).map_err(|e| (500, e))?;
                let git_exe = engine::resolve_git_executable_strict(app).map_err(|e| (409, e))?;
                let norm_key = path_norm_key(proj_trimmed);
                let (tracked_rec, project_epoch) = {
                    let _g = unpoisoned(&history.registry_lock);
                    let mut reg = ProjectRegistry::load(&data_dir).map_err(|e| (500, e))?;
                    let Some(rec) = reg.find_by_path_mut(&norm_key) else {
                        return Err((
                            409,
                            "このプロジェクトではローカル履歴が開始されていません".into(),
                        ));
                    };
                    if rec.state != ProjectTrackingState::Active {
                        return Err((
                            409,
                            format!(
                                "このプロジェクトのローカル履歴は現在「{}」のため自動撮影を記録できません",
                                rec.state.as_str()
                            ),
                        ));
                    }
                    if !history.allows_visual_target(app, &data_dir, Path::new(proj_trimmed), rec) {
                        return Err((
                            409,
                            "試用版の自動記録とプロジェクトの登録状態を確認してください。".into(),
                        ));
                    }
                    let fp = compute_fingerprint(Path::new(proj_trimmed));
                    if !rec.fingerprint.matches(&fp) {
                        rec.state = ProjectTrackingState::NeedsRelink;
                        rec.needs_relink_reason = Some(
                            "同じ場所に別プロジェクトが配置された可能性があるため、記録を保留しました。"
                                .to_string(),
                        );
                        let _ = reg.save(&data_dir);
                        app.notify_change(Change::History);
                        return Err((
                            409,
                            "プロジェクト構成が変更されたため自動撮影を記録できません".into(),
                        ));
                    }
                    (rec.clone(), history.project_epoch(&rec.tracking_id))
                };

                let Some(store_path_str) = tracked_rec.store_path.as_deref() else {
                    return Err((409, "履歴ストアがまだ作成されていません".into()));
                };
                let roots = checked_store_roots(app, &history, Some(store_path_str))
                    .map_err(|e| (409, e))?;
                let store_path = PathBuf::from(store_path_str);
                let pre_validated = engine::validate_store_path_in_roots(&roots, &store_path)
                    .map_err(|e| (409, e))?;
                let is_manual_recapture = manual_recapture(&req, history.trial_private);
                if !accepts_visual_upload(
                    &pre_validated,
                    history.trial_private,
                    &avatar_id,
                    is_manual_recapture,
                )? {
                    return Ok(json!({
                        "ok": false,
                        "visualId": "",
                        "error": "このプロジェクトの自動撮影はオフです",
                    }));
                }

                // Decode + encode full WebP & 384px thumb OUTSIDE `history.lock_for` to avoid holding the store lock during CPU-heavy image work.
                let decode_and_prepare = |raw: Option<&str>| -> Result<
                    Option<visuals::PreparedAutoImage>,
                    (u16, String),
                > {
                    match raw.map(str::trim) {
                        Some(s) if !s.is_empty() => {
                            let decoded = visuals::decode_base64(s, MAX_AUTO_CAPTURE_IMAGE_BYTES)
                                .map_err(|e| (400, e))?;
                            let prepared = visuals::prepare_auto_capture_image(&decoded)
                                .map_err(|e| (400, e))?;
                            Ok(Some(prepared))
                        }
                        _ => Ok(None),
                    }
                };
                let prepared_full_body = decode_and_prepare(req.full_body_png_base64.as_deref())?;
                let prepared_face_closeup =
                    decode_and_prepare(req.face_closeup_png_base64.as_deref())?;
                if history.trial_private
                    && is_manual_recapture
                    && prepared_full_body.is_none()
                    && prepared_face_closeup.is_none()
                {
                    return Err((400, "再撮影した画像が必要です。".into()));
                }

                let mut plugin_versions = BTreeMap::new();
                for entry in req.plugin_versions {
                    let name = entry.name.trim();
                    let ver = entry.version.trim();
                    if !name.is_empty() && !ver.is_empty() {
                        plugin_versions.insert(name.to_string(), ver.to_string());
                    }
                }
                let framing_anchor = req.anchor.as_ref().and_then(unity_anchor_to_stored);
                let parsed_eval_mode = parse_visual_eval_mode_str(req.eval_mode.as_deref());

                // Step B (inside `history.lock_for`): re-check enabled/epoch/registry BEFORE any write!
                let lock = history.lock_for(&store_path);
                let _guard = unpoisoned(&lock);

                // Serialize a trial commit with opt-out, pause and shutdown.
                // No DB guard or image decoding is held across this write.
                let _trial_toggle = {
                    let toggle = unpoisoned(&history.toggle_lock);
                    if history.current_epoch() != epoch_before {
                        return Err((
                            409,
                            "ローカル履歴がオフにされたため自動撮影の保存を中止しました".into(),
                        ));
                    }
                    let conn = database(&state).map_err(|e| (500, e))?;
                    if !enabled(&conn).map_err(|e| (500, e))? {
                        return Err((409, DISABLED_MSG.to_string()));
                    }
                    history.trial_private.then_some(toggle)
                };
                let _trial_registry = {
                    let reg_guard = unpoisoned(&history.registry_lock);
                    if history.project_epoch(&tracked_rec.tracking_id) != project_epoch {
                        return Err((
                            409,
                            "プロジェクトの追跡状態が変更されたため自動撮影の保存を中止しました"
                                .into(),
                        ));
                    }
                    let reg = ProjectRegistry::load(&data_dir).map_err(|e| (500, e))?;
                    let Some(cur) = reg.find_by_path(&norm_key) else {
                        return Err((
                            409,
                            "プロジェクトの追跡が解除されたため自動撮影の保存を中止しました".into(),
                        ));
                    };
                    if cur.tracking_id != tracked_rec.tracking_id
                        || cur.state != ProjectTrackingState::Active
                        || cur.store_path != tracked_rec.store_path
                        || cur.store_binding != tracked_rec.store_binding
                        || !history.allows_visual_target(
                            app,
                            &data_dir,
                            Path::new(proj_trimmed),
                            cur,
                        )
                        || engine::check_capture_target(cur, Path::new(proj_trimmed)).is_err()
                    {
                        return Err((
                            409,
                            "プロジェクトの追跡状態または保存先が変更されたため自動撮影の保存を中止しました"
                                .into(),
                        ));
                    }
                    history.trial_private.then_some(reg_guard)
                };

                let roots_now = checked_store_roots(app, &history, Some(store_path_str))
                    .map_err(|e| (409, e))?;
                let validated = engine::validate_store_path_in_roots(&roots_now, &store_path)
                    .map_err(|e| (409, e))?;
                engine::check_registered_store(&data_dir, &validated).map_err(|e| (409, e))?;

                if !accepts_visual_upload(
                    &validated,
                    history.trial_private,
                    &avatar_id,
                    is_manual_recapture,
                )? {
                    return Ok(json!({
                        "ok": false,
                        "visualId": "",
                        "error": "このプロジェクトの自動撮影はオフです",
                    }));
                }

                let store = libmanor_history::Store::open(
                    &validated,
                    engine::base_open_options(git_exe, None, None),
                )
                .map_err(|e| (500, engine::format_engine_error(e)))?;
                let store_id = store.store_id().to_string();

                // P0-1: require BOTH point_id AND non-empty content_id matching live catalog.
                let (binding_basis, bound_point_id, bound_content_id) =
                    engine::resolve_visual_capture_binding(
                        &store,
                        req.point_id.as_deref(),
                        req.content_id.as_deref(),
                        req.reason.as_deref(),
                    )
                    .map_err(|e| (500, e))?;

                let record = if prepared_full_body.is_none() && prepared_face_closeup.is_none() {
                    let (Some(pid), Some(cid)) =
                        (bound_point_id.as_deref(), bound_content_id.as_deref())
                    else {
                        return Err((400, "全身または顔アップの PNG 画像が必要です".into()));
                    };
                    if binding_basis != BindingBasis::VerifiedUnchanged {
                        return Err((400, "全身または顔アップの PNG 画像が必要です".into()));
                    }
                    // Round 2 #2: strictly require an existing verified auto-capture with the EXACT same content_id.
                    let Some(matched_visual_id) = engine::find_verified_auto_capture_with_content(
                        &validated, &avatar_id, cid,
                    )
                    .map_err(|e| (500, e))?
                    else {
                        return Err((
                            400,
                            "同一内容（contentId）の検証済み自動撮影が見つからないため再利用できません"
                                .into(),
                        ));
                    };
                    visuals::bind_unchanged_visual_to_point(
                        &validated,
                        &avatar_id,
                        Some(&matched_visual_id),
                        pid,
                        cid,
                        req.op_id,
                        req.captured_at_utc,
                        None,
                    )
                    .map_err(|e| (400, e))?
                } else {
                    let cache_root = visuals::display_cache_root(&data_dir);
                    let rec = visuals::record_auto_capture_with_options(
                        &validated,
                        &cache_root,
                        &store_id,
                        AutoCaptureInput {
                            avatar_id: avatar_id.clone(),
                            display_name: req.avatar_name,
                            source_scene: req.source,
                            object_id: req.object_id,
                            binding_basis,
                            point_id: bound_point_id,
                            content_id: bound_content_id,
                            op_id: req.op_id,
                            captured_at: req.captured_at_utc,
                            full_body_bytes: None,
                            face_closeup_bytes: None,
                            framing_anchor,
                            capture_spec_version: req.capture_spec_version.filter(|v| *v > 0),
                            overflow_detected: req.overflow_detected,
                            eval_mode: parsed_eval_mode,
                            capture_duration_ms: req.capture_duration_ms,
                            unity_version: req.unity_version,
                            color_space: req.color_space,
                            plugin_versions,
                            material_snapshot: req.material_snapshot,
                            note: None,
                        },
                        visuals::AutoCaptureCommitOptions {
                            prepared_full_body,
                            prepared_face_closeup,
                            is_manual_recapture,
                            applied_framing_reset: req.framing_reset_applied,
                        },
                    )
                    .map_err(|e| (400, e))?;

                    if req.render_pipeline.is_some()
                        || req.background_preset.is_some()
                        || req.lighting_preset.is_some()
                        || req.pose_preset.is_some()
                    {
                        let _ = visuals::set_record_capture_presets(
                            &validated,
                            &rec.visual_id,
                            req.render_pipeline,
                            req.background_preset,
                            req.lighting_preset,
                            req.pose_preset,
                        );
                    }
                    rec
                };

                if req
                    .scene_revision
                    .as_deref()
                    .map(str::trim)
                    .is_some_and(|s| !s.is_empty())
                {
                    let _ = visuals::set_avatar_last_scene_revision(
                        &validated,
                        &avatar_id,
                        req.scene_revision,
                    );
                }
                if let Some(active_in_scene) = req.active_in_scene {
                    let _ = visuals::set_avatar_active_in_scene(
                        &validated,
                        &avatar_id,
                        active_in_scene,
                    );
                }

                app.notify_change(Change::History);
                Ok(json!({
                    "ok": true,
                    "visualId": record.visual_id,
                    "error": "",
                }))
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

#[cfg(all(windows, feature = "experimental-local-history"))]
fn checked_store_roots(
    app: &AppHandle,
    history: &LocalHistoryState,
    store: Option<&str>,
) -> Result<Vec<PathBuf>, String> {
    scoped_store_roots(false, app, history, store)
}

#[cfg(all(windows, feature = "experimental-local-history"))]
fn scoped_store_roots(
    rescue: bool,
    app: &AppHandle,
    history: &LocalHistoryState,
    store: Option<&str>,
) -> Result<Vec<PathBuf>, String> {
    let roots = allowed_history_roots(app, history)?;
    #[cfg(not(feature = "uno-host"))]
    let _ = rescue;
    #[cfg(feature = "uno-host")]
    let roots = if rescue && history.trial_private {
        let mut roots = roots;
        for extra in history.trial_rescue.verified() {
            if !roots.contains(&extra) {
                roots.push(checked_trial_root(extra, None)?);
            }
        }
        roots
    } else {
        roots
    };
    if history.trial_private
        && let Some(store) = store
    {
        let store = engine::strip_win_verbatim(PathBuf::from(store));
        let parent = store.parent().ok_or(TRIAL_ROOT)?;
        if !roots.iter().any(|root| root == parent) {
            return Err(TRIAL_ROOT.into());
        }
        checked_trial_root(parent.to_owned(), Some(&store))?;
    }
    // Keep every approved root for overlap checks on restore and relocation.
    Ok(roots)
}

#[cfg(all(windows, feature = "experimental-local-history"))]
const TRIAL_ROOT: &str = "試用版で指定した改変履歴の保存先を確認してください。";

#[cfg(all(windows, feature = "experimental-local-history"))]
fn check_trial_preview_root(data: &Path, candidate: &Path) -> Result<(), String> {
    // A read-only preview may estimate a new private folder selected by
    // Catalog::select. Never grant this exception to start, scan or move.
    #[cfg(feature = "uno-host")]
    if candidate.file_name().and_then(|n| n.to_str()) == Some(crate::history_locations::FOLDER) {
        let parent = candidate.parent().ok_or(TRIAL_ROOT)?;
        crate::uno_host::history::local(parent)?;
        if !crate::uno_host::history::present(candidate)? {
            return Ok(());
        }
    }
    require_trial_root(data, candidate)
}

#[cfg(all(windows, feature = "experimental-local-history"))]
fn require_trial_root(data: &Path, candidate: &Path) -> Result<(), String> {
    let candidate = engine::strip_win_verbatim(candidate.to_owned());
    #[cfg(feature = "uno-host")]
    let approved = crate::history_locations::is_root(data, &candidate);
    #[cfg(not(feature = "uno-host"))]
    let approved = candidate == data.join(HISTORY_SUBDIR);
    if !approved {
        return Err(TRIAL_ROOT.into());
    }
    checked_trial_root(candidate, None)?;
    Ok(())
}

#[cfg(all(windows, feature = "experimental-local-history"))]
fn check_trial_record_root(data: &Path, record: &TrackedProjectRecord) -> Result<(), String> {
    let store = Path::new(record.store_path.as_deref().ok_or(TRIAL_ROOT)?);
    let root = store.parent().ok_or(TRIAL_ROOT)?;
    let configured = record
        .custom_history_root
        .as_deref()
        .map(PathBuf::from)
        .unwrap_or_else(|| data.join(HISTORY_SUBDIR));
    if root != configured
        || store.file_name().and_then(|s| s.to_str()) != Some(record.tracking_id.as_str())
    {
        return Err(TRIAL_ROOT.into());
    }
    require_trial_root(data, root)?;
    Ok(())
}

#[cfg(all(windows, feature = "experimental-local-history"))]
fn checked_trial_root(root: PathBuf, store: Option<&Path>) -> Result<PathBuf, String> {
    use std::path::{Component, Prefix};
    const INVALID: &str = "試用版の専用フォルダー内にある改変履歴を選び直してください。";
    // Paths taken from an engine reply can have a verbatim drive prefix.
    // Compare the parent before probing any part of the requested store.
    let root = engine::strip_win_verbatim(root);
    let Some(Component::Prefix(prefix)) = root.components().next() else {
        return Err(INVALID.into());
    };
    if !matches!(prefix.kind(), Prefix::Disk(_))
        || !root.is_absolute()
        || engine::has_parent_traversal(&root)
    {
        return Err(INVALID.into());
    }
    if let Some(store) = store {
        let store = engine::strip_win_verbatim(store.to_owned());
        if store.parent() != Some(root.as_path())
            || store
                .file_name()
                .is_none_or(|name| name.to_string_lossy().contains(':'))
        {
            return Err(INVALID.into());
        }
    }
    // Canonicalizing both paths could otherwise accept a redirected root.
    engine::reject_reparse_ancestors_absolute(&root).map_err(|_| INVALID)?;
    Ok(root)
}

#[tauri::command(async)]
pub fn local_history_recovery_status(
    view: tauri::Webview,
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
) -> Result<LocalHistoryRecoveryStatus, String> {
    require_recovery_view(&view)?;
    local_history_recovery_status_native(app, history)
}

pub(crate) fn local_history_recovery_status_native(
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
) -> Result<LocalHistoryRecoveryStatus, String> {
    let root = resolve_history_root(&app, &history)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    #[cfg(all(windows, feature = "experimental-local-history"))]
    let registry_error = {
        if history.trial_private {
            checked_store_roots(&app, &history, None)?;
        }
        ProjectRegistry::load(&resolve_app_data_dir(&app, &history)?).err()
    };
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
    local_history_recovery_confirm_input_native(app, history, store_path, source, rescue_only).await
}

pub(crate) async fn local_history_recovery_confirm_input_native(
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    source: Option<String>,
    rescue_only: Option<String>,
) -> Result<(), String> {
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let roots = scoped_store_roots(true, &app, &history, Some(&store_path))?;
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
    if history.trial_private {
        return Err("試用版では専用の保存先以外からは救出できません。".into());
    }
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
    recovery_stores(app, history, move |done, total, store| {
        let _ = updates.send((done, total, store.cloned()));
    })
    .await
}

#[cfg(feature = "uno-host")]
pub(crate) async fn local_history_recovery_stores_native(
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    updates: impl Fn(usize, usize) + Send + 'static,
) -> Result<LocalHistoryStoresReply, String> {
    recovery_stores(app, history, move |done, total, _| updates(done, total)).await
}

async fn recovery_stores(
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    updates: impl Fn(usize, usize, Option<&LocalHistoryStoreSummary>) + Send + 'static,
) -> Result<LocalHistoryStoresReply, String> {
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let roots = scoped_store_roots(true, &app, &history, None)?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        let trial = history
            .trial_private
            .then(|| resolve_app_data_dir(&app, &history))
            .transpose()?;
        blocking(move || {
            let mut reply = engine::scan_stores(&roots, git_exe, updates)?;
            if let Some(data) = trial {
                prefer_bound_trial_stores(&data, &mut reply);
            }
            Ok(reply)
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, updates);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

// A post-switch cleanup failure can leave two complete copies with the same
// store ID. Prefer only a proven current registration. If the registry is
// absent, damaged or ambiguous, leave the duplicate-ID rejection to the host.
#[cfg(all(windows, feature = "experimental-local-history"))]
fn prefer_bound_trial_stores(data: &Path, reply: &mut LocalHistoryStoresReply) {
    let mut preferred = HashMap::new();
    if let Ok(registry) = ProjectRegistry::load(data) {
        for record in &registry.projects {
            let (Some(path), Some(binding)) = (&record.store_path, &record.store_binding) else {
                continue;
            };
            if reply.stores.iter().any(|s| {
                s.store_id == binding.store_id && Path::new(&s.store_path) == Path::new(path)
            }) && check_trial_record_root(data, record).is_ok()
                && engine::store_binding(Path::new(path)).as_ref().ok() == Some(binding)
            {
                preferred.insert(binding.store_id.clone(), PathBuf::from(path));
            }
        }
    }
    reply.stores.retain(|store| {
        let path = Path::new(&store.store_path);
        let staging = path
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|name| name.starts_with(".libmanor-move-") && name.ends_with(".tmp"));
        let old_copy = preferred
            .get(&store.store_id)
            .is_some_and(|current| current != path);
        if staging || old_copy {
            reply.unreadable_stores.push(LocalHistoryUnreadableStore {
                store_path: store.store_path.clone(),
                error:
                    "移動中の一時コピーまたは移動元の履歴です。登録済みの保存先を確認してください。"
                        .into(),
            });
            return false;
        }
        true
    });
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
    recovery_points(
        app,
        history,
        store_path,
        verify,
        move |done, total, point| {
            let _ = updates.send((done, total, point));
        },
    )
    .await
}

#[cfg(feature = "uno-host")]
pub(crate) async fn local_history_recovery_points_native(
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    verify: bool,
    updates: impl Fn(usize, usize) + Send + 'static,
) -> Result<LocalHistoryPointsReply, String> {
    recovery_points(app, history, store_path, verify, move |done, total, _| {
        updates(done, total)
    })
    .await
}

async fn recovery_points(
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    verify: bool,
    updates: impl Fn(usize, usize, LocalHistoryPointView) + Send + 'static,
) -> Result<LocalHistoryPointsReply, String> {
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let roots = scoped_store_roots(true, &app, &history, Some(&store_path))?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        let sp = PathBuf::from(store_path);
        let lock = history.lock_for(&sp);
        let result = blocking(move || {
            let _guard = unpoisoned(&lock);
            engine::scan_points(&roots, git_exe, &sp, verify, None, |point, done, total| {
                updates(done, total, point);
            })
        })
        .await;
        if let Ok(ref reply) = result {
            if verify {
                history.record_verified_points(Path::new(&reply.store_path), &reply.points);
            }
        }
        result
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &store_path, verify, updates);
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
    local_history_recovery_describe_native(app, history, store_path, point_id).await
}

pub(crate) async fn local_history_recovery_describe_native(
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    point_id: String,
) -> Result<LocalHistoryPointView, String> {
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let roots = scoped_store_roots(true, &app, &history, Some(&store_path))?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        let sp = PathBuf::from(&store_path);
        let sp_for_cache = sp.clone();
        let result =
            blocking(move || engine::describe_point_in_roots(&roots, git_exe, &sp, &point_id))
                .await;
        if let Ok(ref pt) = result {
            history.record_verified_point(&sp_for_cache, pt);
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
pub async fn local_history_recovery_plan_export(
    view: tauri::Webview,
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    point_id: String,
    destination: String,
) -> Result<LocalHistoryExportPlanView, String> {
    require_recovery_view(&view)?;
    local_history_recovery_plan_export_native(app, history, store_path, point_id, destination).await
}

pub(crate) async fn local_history_recovery_plan_export_native(
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    point_id: String,
    destination: String,
) -> Result<LocalHistoryExportPlanView, String> {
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
    local_history_recovery_export_native(
        app,
        history,
        store_path,
        point_id,
        destination,
        export_id,
        job_key,
    )
    .await
}

pub(crate) async fn local_history_recovery_export_native(
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    point_id: String,
    destination: String,
    export_id: Option<String>,
    job_key: Option<String>,
) -> Result<LocalHistoryExportPlanView, String> {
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
    local_history_recovery_resume_export_native(app, history, store_path, export_id, job_key).await
}

pub(crate) async fn local_history_recovery_resume_export_native(
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    export_id: String,
    job_key: Option<String>,
) -> Result<String, String> {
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
    local_history_recovery_cancel_export_native(app, history, store_path, export_id).await
}

pub(crate) async fn local_history_recovery_cancel_export_native(
    app: AppHandle,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    export_id: String,
) -> Result<(), String> {
    cancel_export_common(true, &app, &history, store_path, export_id, None).await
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
        let roots = scoped_store_roots(rescue, app, history, Some(&store_path))?;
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
        history.remember_export(rescue, confirmed);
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
        let roots = scoped_store_roots(rescue, app, history, Some(&store_path))?;
        let git_exe = engine::resolve_git_executable_strict(app)?;
        let sp_validated = engine::validate_store_path_in_roots(&roots, Path::new(&store_path))?;
        let dest_clean = engine::strip_win_verbatim(PathBuf::from(&destination));
        let confirmed = history.take_export(&eid, rescue)?;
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
        let roots = scoped_store_roots(rescue, app, history, Some(&store_path))?;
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
    rescue: bool,
    app: &AppHandle,
    history: &LocalHistoryState,
    store_path: String,
    export_id: String,
    destination: Option<PathBuf>,
) -> Result<(), String> {
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let roots = scoped_store_roots(rescue, app, history, Some(&store_path))?;
        let checked = destination
            .map(|path| resolve_app_data_dir(app, history).map(|data| (path, data)))
            .transpose()?;
        let git_exe = engine::resolve_git_executable_strict(app)?;
        let sp = PathBuf::from(store_path);
        let lock = history.lock_for(&sp);
        blocking(move || {
            let _guard = unpoisoned(&lock);
            if let Some((expected, data)) = checked {
                engine::check_registered_store(&data, &sp)?;
                engine::cancel_checked_export(&roots, git_exe, &sp, &export_id, Some(&expected))
            } else {
                engine::cancel_export_in_roots(&roots, git_exe, &sp, &export_id)
            }
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (rescue, app, history, store_path, export_id, destination);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

// ---------------------------------------------------------------------------
// Visual Modification History & Modification Album Commands + Frontend DTOs
// Aligned 1:1 with src/localHistoryVisuals.ts (camelCase).
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraFramingAnchorView {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub full_body_target: Option<[f32; 3]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub full_body_distance: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub full_body_fov: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub face_target: Option<[f32; 3]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub face_distance: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub face_fov: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub forward: Option<[f32; 3]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<f32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualAvatarView {
    pub avatar_id: String,
    pub display_name: String,
    pub scene_path: Option<String>,
    pub hierarchy_path: Option<String>,
    pub global_object_id: Option<String>,
    pub cover_visual_id: Option<String>,
    pub cover_image_path: Option<String>,
    pub framing_revision: u32,
    pub record_count: usize,
    pub latest_captured_at: Option<String>,
    pub has_overflow: bool,
    pub needs_framing_reset: bool,
    #[serde(default)]
    pub is_primary: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_active_in_scene: Option<bool>,
    #[serde(default)]
    pub recapture_requested: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_eval_mode: Option<crate::local_history_visuals::VisualEvalMode>,
    pub framing_anchor: Option<CameraFramingAnchorView>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualTimelineItemView {
    pub visual_id: String,
    pub avatar_id: String,
    pub kind: crate::local_history_visuals::VisualKind,
    pub binding_basis: crate::local_history_visuals::BindingBasis,
    pub restore_state: crate::local_history_visuals::VisualRestoreState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub point_status: Option<String>,
    #[serde(default)]
    pub uncaptured_point: bool,
    pub captured_at: String,
    pub point_id: Option<String>,
    pub op_id: Option<String>,
    pub content_id: Option<String>,
    pub generation: Option<u64>,
    pub reason: Option<String>,
    pub eval_mode: crate::local_history_visuals::VisualEvalMode,
    pub protected: bool,
    pub starred: bool,
    pub note: Option<String>,
    pub label: Option<String>,
    pub full_body_path: Option<String>,
    pub full_body_thumb_path: Option<String>,
    pub full_body_sha256: Option<String>,
    pub face_closeup_path: Option<String>,
    pub face_closeup_thumb_path: Option<String>,
    pub face_closeup_sha256: Option<String>,
    pub visual_blob_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub same_look_group_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub same_look_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub same_look_is_head: Option<bool>,
    pub framing_revision: Option<u32>,
    pub overflow_detected: bool,
    pub capture_spec_version: Option<u32>,
    pub capture_duration_ms: Option<u32>,
    pub pose_preset: Option<String>,
    pub lighting_preset: Option<String>,
    pub background_preset: Option<String>,
    pub unity_version: Option<String>,
    pub color_space: Option<String>,
    pub render_pipeline: Option<String>,
    pub ndmf_version: Option<String>,
    pub modular_avatar_version: Option<String>,
    pub liltoon_version: Option<String>,
    pub missing_reason: Option<String>,
    pub nearby_before_point_id: Option<String>,
    pub nearby_after_point_id: Option<String>,
    pub has_settings_snapshot: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualSettingsView {
    pub enabled: bool,
    #[serde(default)]
    pub capture_inactive_avatars: bool,
    pub working_backup_limit: u32,
    pub debounce_seconds: u32,
    pub min_interval_seconds: u32,
    pub eval_mode: crate::local_history_visuals::VisualEvalMode,
    pub warn_bytes: u64,
    pub max_bytes: u64,
    pub max_capture_duration_ms: u32,
    pub keep_protected_and_starred: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualStorageView {
    pub history_body_bytes: u64,
    pub auto_capture_bytes: u64,
    pub manual_photo_bytes: u64,
    pub cache_bytes: u64,
    pub total_visual_bytes: u64,
    pub record_count: usize,
    pub auto_capture_count: usize,
    pub manual_photo_count: usize,
    pub reclaimable_visual_only_bytes: u64,
    pub reclaimable_visual_only_count: usize,
    pub over_warn_limit: bool,
    pub over_max_limit: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualTimelineViewReply {
    pub store_path: String,
    pub store_id: Option<String>,
    pub avatars: Vec<VisualAvatarView>,
    pub items: Vec<VisualTimelineItemView>,
    pub selected_avatar_id: Option<String>,
    pub settings: Option<VisualSettingsView>,
    pub storage: Option<VisualStorageView>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaterialColorChangeView {
    pub property: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub before: Option<crate::local_history_visual_diff::MaterialColor>,
    pub after: Option<crate::local_history_visual_diff::MaterialColor>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaterialNumberChangeView {
    pub property: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub before: Option<f64>,
    pub after: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaterialTextureChangeView {
    pub property: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub before_guid: Option<String>,
    pub after_guid: Option<String>,
    pub before_scale: Option<[f64; 2]>,
    pub after_scale: Option<[f64; 2]>,
    pub before_offset: Option<[f64; 2]>,
    pub after_offset: Option<[f64; 2]>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaterialDiffItemView {
    pub material_path: String,
    pub material_name: Option<String>,
    pub change: String,
    pub shared_meshes: Vec<String>,
    pub shader_before: Option<String>,
    pub shader_after: Option<String>,
    pub shader_changed: bool,
    pub shader_version_before: Option<String>,
    pub shader_version_after: Option<String>,
    pub shader_change_kind: Option<String>,
    pub color_changes: Vec<MaterialColorChangeView>,
    pub float_changes: Vec<MaterialNumberChangeView>,
    pub int_changes: Vec<MaterialNumberChangeView>,
    pub texture_changes: Vec<MaterialTextureChangeView>,
    pub summary_lines: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextureImportSettingChangeView {
    pub field: String,
    pub before: Option<String>,
    pub after: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextureDiffItemView {
    pub texture_path: String,
    pub name: String,
    pub texture_guid: Option<String>,
    pub change: String,
    pub content_changed: bool,
    pub sha256_before: Option<String>,
    pub sha256_after: Option<String>,
    pub thumb_before_path: Option<String>,
    pub thumb_after_path: Option<String>,
    pub is_thumbnail_only: bool,
    pub import_setting_changes: Vec<TextureImportSettingChangeView>,
    pub used_by_materials: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShaderDiffItemView {
    pub shader_name: String,
    pub before_name: Option<String>,
    pub after_name: Option<String>,
    pub before_guid: Option<String>,
    pub after_guid: Option<String>,
    pub before_version: String,
    pub after_version: String,
    pub change_kind: String,
    pub affected_materials: Vec<String>,
    pub ambiguous_cause: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualStructuredDiffView {
    pub materials: Vec<MaterialDiffItemView>,
    pub textures: Vec<TextureDiffItemView>,
    pub shaders: Vec<ShaderDiffItemView>,
    pub summary_highlights: Vec<String>,
    pub unstructured_changes: Vec<String>,
    pub incomplete_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualCompareViewReply {
    pub store_path: String,
    pub avatar_id: String,
    pub left: VisualTimelineItemView,
    pub right: VisualTimelineItemView,
    pub left_full_body_path: Option<String>,
    pub left_face_path: Option<String>,
    pub right_full_body_path: Option<String>,
    pub right_face_path: Option<String>,
    pub warnings: Vec<String>,
    pub framing_mismatch: bool,
    pub eval_mode_mismatch: bool,
    pub condition_mismatch: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub missing_side_reasons: Vec<String>,
    pub structured_diff: Option<VisualStructuredDiffView>,
}

#[cfg_attr(
    not(all(windows, feature = "experimental-local-history")),
    allow(dead_code)
)]
fn map_visual_settings(s: crate::local_history_visuals::VisualSettings) -> VisualSettingsView {
    VisualSettingsView {
        enabled: s.auto_capture_enabled,
        capture_inactive_avatars: s.capture_inactive_avatars,
        working_backup_limit: s.working_backup_limit,
        debounce_seconds: s.debounce_seconds,
        min_interval_seconds: s.min_interval_seconds,
        eval_mode: s.eval_mode,
        warn_bytes: s.warn_bytes,
        max_bytes: s.limit_bytes,
        max_capture_duration_ms: s.max_freeze_ms,
        keep_protected_and_starred: true,
    }
}

#[cfg_attr(
    not(all(windows, feature = "experimental-local-history")),
    allow(dead_code)
)]
fn map_framing_anchor_view(
    anchor: &crate::local_history_visuals::CameraFramingAnchor,
) -> CameraFramingAnchorView {
    let height = anchor
        .extra
        .as_ref()
        .and_then(|v| v.get("unitHeight"))
        .and_then(Value::as_f64)
        .map(|h| h as f32)
        .filter(|h| h.is_finite() && *h > 0.0)
        .or_else(|| match (anchor.foot_y, anchor.head_y) {
            (Some(foot), Some(head)) if head > foot => Some(head - foot),
            _ => None,
        });
    CameraFramingAnchorView {
        full_body_target: Some([
            anchor.full_body.target.x,
            anchor.full_body.target.y,
            anchor.full_body.target.z,
        ]),
        full_body_distance: Some(anchor.full_body.distance),
        full_body_fov: Some(anchor.full_body.fov),
        face_target: Some([
            anchor.face_closeup.target.x,
            anchor.face_closeup.target.y,
            anchor.face_closeup.target.z,
        ]),
        face_distance: Some(anchor.face_closeup.distance),
        face_fov: Some(anchor.face_closeup.fov),
        forward: Some([
            anchor.full_body.forward.x,
            anchor.full_body.forward.y,
            anchor.full_body.forward.z,
        ]),
        height,
    }
}

#[cfg_attr(
    not(all(windows, feature = "experimental-local-history")),
    allow(dead_code)
)]
#[allow(clippy::too_many_arguments)]
fn map_record_to_timeline_item_view(
    rec: crate::local_history_visuals::VisualRecord,
    restore_state: crate::local_history_visuals::VisualRestoreState,
    point_status: Option<String>,
    protected: bool,
    point_reason: Option<String>,
    full_body_path: Option<String>,
    full_body_thumb_path: Option<String>,
    face_path: Option<String>,
    face_thumb_path: Option<String>,
    manual_path: Option<String>,
    manual_thumb_path: Option<String>,
    nearby_before_point_id: Option<String>,
    nearby_after_point_id: Option<String>,
    same_look_group_id: Option<String>,
    same_look_count: Option<usize>,
    same_look_is_head: Option<bool>,
    live_generations: &HashMap<String, u64>,
) -> VisualTimelineItemView {
    use crate::local_history_visuals::{VisualEvalMode, VisualKind};
    let is_manual = rec.kind == VisualKind::ManualPhoto;
    let resolved_full_path = if is_manual {
        manual_path.or(full_body_path)
    } else {
        full_body_path
    };
    let resolved_full_thumb = if is_manual {
        manual_thumb_path.or(full_body_thumb_path)
    } else {
        full_body_thumb_path
    };
    let full_body_sha256 = if is_manual {
        rec.manual_image.as_ref().map(|r| r.sha256.clone())
    } else {
        rec.full_body.as_ref().map(|r| r.sha256.clone())
    };
    let face_closeup_sha256 = rec.face_closeup.as_ref().map(|r| r.sha256.clone());
    let visual_blob_sha256 = match (full_body_sha256.as_deref(), face_closeup_sha256.as_deref()) {
        (Some(f), Some(c)) => Some(format!("{f}:{c}")),
        (Some(f), None) => Some(f.to_string()),
        (None, Some(c)) => Some(c.to_string()),
        (None, None) => None,
    };
    let generation = if restore_state.is_live_verified() {
        rec.point_id
            .as_deref()
            .and_then(|pid| live_generations.get(pid).copied())
    } else {
        None
    };
    let ndmf_version = rec.plugin_versions.get("nadena.dev.ndmf").cloned();
    let modular_avatar_version = rec
        .plugin_versions
        .get("nadena.dev.modular-avatar")
        .cloned();
    let liltoon_version = rec.plugin_versions.get("jp.lilxyzw.liltoon").cloned();
    let has_settings_snapshot = rec.has_material_snapshot();

    VisualTimelineItemView {
        visual_id: rec.visual_id,
        avatar_id: rec.avatar_id,
        kind: rec.kind,
        binding_basis: rec.binding_basis,
        restore_state,
        point_status,
        uncaptured_point: false,
        captured_at: rec.captured_at,
        point_id: rec.point_id,
        op_id: rec.op_id,
        content_id: rec.content_id,
        generation,
        reason: point_reason,
        eval_mode: rec.eval_mode.unwrap_or(VisualEvalMode::Unknown),
        protected,
        starred: rec.starred,
        note: rec.note,
        label: None,
        full_body_path: resolved_full_path,
        full_body_thumb_path: resolved_full_thumb,
        full_body_sha256,
        face_closeup_path: face_path,
        face_closeup_thumb_path: face_thumb_path,
        face_closeup_sha256,
        visual_blob_sha256,
        same_look_group_id,
        same_look_count,
        same_look_is_head,
        framing_revision: rec.framing_revision,
        overflow_detected: rec.overflow_detected,
        capture_spec_version: rec.capture_spec_version,
        capture_duration_ms: rec.capture_duration_ms,
        pose_preset: rec.pose_preset,
        lighting_preset: rec.lighting_preset,
        background_preset: rec.background_preset,
        unity_version: rec.unity_version,
        color_space: rec.color_space,
        render_pipeline: rec.render_pipeline,
        ndmf_version,
        modular_avatar_version,
        liltoon_version,
        missing_reason: None,
        nearby_before_point_id,
        nearby_after_point_id,
        has_settings_snapshot,
    }
}

#[cfg_attr(
    not(all(windows, feature = "experimental-local-history")),
    allow(dead_code)
)]
fn map_timeline_item_view(
    item: crate::local_history_visuals::VisualTimelineItem,
    live_generations: &HashMap<String, u64>,
) -> VisualTimelineItemView {
    map_record_to_timeline_item_view(
        item.record,
        item.restore_state,
        item.point_status,
        item.protected,
        item.point_reason,
        item.full_body_path,
        item.full_body_thumb_path,
        item.face_path,
        item.face_thumb_path,
        item.manual_path,
        item.manual_thumb_path,
        item.nearest_prev_point_id,
        item.nearest_next_point_id,
        item.same_look_group_id,
        Some(item.same_look_count),
        Some(item.same_look_is_head),
        live_generations,
    )
}

#[cfg_attr(
    not(all(windows, feature = "experimental-local-history")),
    allow(dead_code)
)]
fn map_compare_side_view(
    side: crate::local_history_visuals::VisualCompareSide,
    live_generations: &HashMap<String, u64>,
) -> VisualTimelineItemView {
    let uncaptured_point = side.uncaptured_point;
    let missing_reason = side.missing_reason;
    let mut item = map_record_to_timeline_item_view(
        side.record,
        side.restore_state,
        side.point_status,
        side.protected,
        side.point_reason,
        side.full_body_path,
        side.full_body_thumb_path,
        side.face_path,
        side.face_thumb_path,
        side.manual_path,
        side.manual_thumb_path,
        None,
        None,
        None,
        None,
        None,
        live_generations,
    );
    item.uncaptured_point = uncaptured_point;
    item.missing_reason = missing_reason;
    item
}

#[cfg(all(windows, feature = "experimental-local-history"))]
fn build_uncaptured_timeline_items(
    live_points: &[crate::local_history_visuals::CatalogPointInfo],
    live_extra: &HashMap<String, engine::LiveCatalogExtra>,
    existing_items: &[VisualTimelineItemView],
    filter_avatar_id: Option<&str>,
    fallback_avatar_id: &str,
) -> Vec<VisualTimelineItemView> {
    use crate::local_history_visuals::{
        BindingBasis, VisualEvalMode, VisualKind, VisualRestoreState,
    };
    use std::collections::HashSet;

    let live_content_by_pid: HashMap<&str, &str> = live_points
        .iter()
        .map(|p| (p.point_id.as_str(), p.content_id.as_str()))
        .collect();

    let captured_pids: HashSet<&str> = existing_items
        .iter()
        .filter(|it| {
            it.kind == VisualKind::AutoCapture
                && matches!(
                    it.binding_basis,
                    BindingBasis::ExactCapture | BindingBasis::VerifiedUnchanged
                )
                && filter_avatar_id.is_none_or(|aid| it.avatar_id == aid)
        })
        .filter_map(|it| {
            let pid = it.point_id.as_deref()?;
            let cid = it.content_id.as_deref()?;
            (live_content_by_pid.get(pid).copied() == Some(cid)).then_some(pid)
        })
        .collect();

    let target_avatar_id = filter_avatar_id.unwrap_or(fallback_avatar_id);
    let mut out = Vec::new();
    for pt in live_points {
        if captured_pids.contains(pt.point_id.as_str()) {
            continue;
        }
        let restore_state = if pt.status == "missing" {
            VisualRestoreState::MissingOrMismatch
        } else if pt.reason == "working_backup" {
            VisualRestoreState::WorkingBackup
        } else {
            VisualRestoreState::Restorable
        };
        let extra = live_extra.get(&pt.point_id);
        let captured_at = pt.captured_at.clone();
        out.push(VisualTimelineItemView {
            visual_id: format!("uncaptured_{}", pt.point_id),
            avatar_id: target_avatar_id.to_string(),
            kind: VisualKind::AutoCapture,
            binding_basis: BindingBasis::ExactCapture,
            restore_state,
            point_status: Some(pt.status.clone()),
            uncaptured_point: true,
            captured_at,
            point_id: Some(pt.point_id.clone()),
            op_id: extra.map(|e| e.op_id.clone()),
            content_id: Some(pt.content_id.clone()),
            generation: extra.map(|e| e.generation),
            reason: Some(pt.reason.clone()),
            eval_mode: VisualEvalMode::Unknown,
            protected: pt.protected,
            starred: false,
            note: None,
            label: None,
            full_body_path: None,
            full_body_thumb_path: None,
            full_body_sha256: None,
            face_closeup_path: None,
            face_closeup_thumb_path: None,
            face_closeup_sha256: None,
            visual_blob_sha256: None,
            same_look_group_id: None,
            same_look_count: None,
            same_look_is_head: None,
            framing_revision: None,
            overflow_detected: false,
            capture_spec_version: None,
            capture_duration_ms: None,
            pose_preset: None,
            lighting_preset: None,
            background_preset: None,
            unity_version: None,
            color_space: None,
            render_pipeline: None,
            ndmf_version: None,
            modular_avatar_version: None,
            liltoon_version: None,
            missing_reason: Some("撮影未実施（撮影失敗・Unity 非起動など）".to_string()),
            nearby_before_point_id: None,
            nearby_after_point_id: None,
            has_settings_snapshot: false,
        });
    }
    out
}

#[cfg_attr(
    not(all(windows, feature = "experimental-local-history")),
    allow(dead_code)
)]
fn build_avatar_views(
    avatars: &[crate::local_history_visuals::VisualAvatarRecord],
    all_items: &[VisualTimelineItemView],
) -> Vec<VisualAvatarView> {
    avatars
        .iter()
        .map(|av| {
            let mut record_count = 0usize;
            let mut latest_captured_at: Option<String> = None;
            let mut latest_overflow = false;
            let mut fallback_cover_path: Option<String> = None;
            let mut explicit_cover_path: Option<String> = None;

            for item in all_items.iter().filter(|it| it.avatar_id == av.avatar_id) {
                record_count += 1;
                if latest_captured_at.is_none() {
                    latest_captured_at = Some(item.captured_at.clone());
                    latest_overflow = item.overflow_detected;
                }
                let thumb = item
                    .full_body_thumb_path
                    .as_ref()
                    .or(item.full_body_path.as_ref())
                    .or(item.face_closeup_thumb_path.as_ref())
                    .or(item.face_closeup_path.as_ref())
                    .cloned();
                if fallback_cover_path.is_none() {
                    fallback_cover_path = thumb.clone();
                }
                if av.cover_visual_id.as_deref() == Some(item.visual_id.as_str()) {
                    explicit_cover_path = thumb;
                }
            }

            VisualAvatarView {
                avatar_id: av.avatar_id.clone(),
                display_name: av.display_name.clone(),
                scene_path: av.source_scene.clone(),
                hierarchy_path: None,
                global_object_id: av.object_id.clone(),
                cover_visual_id: av.cover_visual_id.clone(),
                cover_image_path: explicit_cover_path.or(fallback_cover_path),
                framing_revision: av.framing_revision,
                record_count,
                latest_captured_at,
                has_overflow: latest_overflow,
                needs_framing_reset: av.framing_reset_requested,
                is_primary: av.is_primary,
                last_active_in_scene: av.last_active_in_scene,
                recapture_requested: av.recapture_requested,
                requested_eval_mode: av.recapture_eval_mode,
                framing_anchor: av.framing_anchor.as_ref().map(map_framing_anchor_view),
            }
        })
        .collect()
}

#[cfg_attr(
    not(all(windows, feature = "experimental-local-history")),
    allow(dead_code)
)]
fn pick_representative_avatar_id(avatars: &[VisualAvatarView]) -> Option<String> {
    if let Some(primary) = avatars.iter().find(|a| a.is_primary) {
        return Some(primary.avatar_id.clone());
    }
    let is_synthetic = |id: &str| id == "av_album" || id == "default";
    let best_in = |active_only: bool, real_only: bool| -> Option<String> {
        avatars
            .iter()
            .filter(|a| !real_only || !is_synthetic(&a.avatar_id))
            .filter(|a| !active_only || a.last_active_in_scene != Some(false))
            .max_by(|a, b| {
                crate::local_history_visuals::compare_iso_timestamps(
                    a.latest_captured_at.as_deref().unwrap_or(""),
                    b.latest_captured_at.as_deref().unwrap_or(""),
                )
                .then_with(|| a.record_count.cmp(&b.record_count))
            })
            .map(|a| a.avatar_id.clone())
    };
    best_in(true, true)
        .or_else(|| best_in(false, true))
        .or_else(|| best_in(true, false))
        .or_else(|| best_in(false, false))
        .or_else(|| avatars.first().map(|a| a.avatar_id.clone()))
}

#[cfg_attr(
    not(all(windows, feature = "experimental-local-history")),
    allow(dead_code)
)]
fn matches_timeline_filter_str(item: &VisualTimelineItemView, filter: Option<&str>) -> bool {
    use crate::local_history_visuals::{VisualKind, VisualRestoreState};
    match filter.map(str::trim).filter(|s| !s.is_empty()) {
        None | Some("all") => true,
        Some("restorable") => matches!(
            item.restore_state,
            VisualRestoreState::Restorable
                | VisualRestoreState::WorkingBackup
                | VisualRestoreState::ManualAttachedLive
        ),
        Some("starred_or_protected") => item.starred || item.protected,
        Some("starred") => item.starred,
        Some("milestones") => matches!(
            item.reason.as_deref(),
            Some("before_import" | "manual" | "initial" | "saved_backup")
        ),
        Some("manual_photo") => item.kind == VisualKind::ManualPhoto,
        _ => true,
    }
}

#[cfg_attr(
    not(all(windows, feature = "experimental-local-history")),
    allow(dead_code)
)]
fn map_compare_warnings(w: &crate::local_history_visuals::VisualCompareWarnings) -> Vec<String> {
    let mut out = Vec::new();
    if w.avatar_mismatch {
        out.push("異なるアバター同士の比較です".to_string());
    }
    if w.manual_photo_involved {
        out.push("自動定点撮影ではないため位置が一致しません".to_string());
    }
    if w.framing_revision_mismatch {
        out.push(
            "基準構図が再調整された前後の比較のため、位置や大きさに差が出る場合があります"
                .to_string(),
        );
    }
    if w.eval_mode_mismatch {
        out.push("NDMF 評価状態が異なる比較のため、自動変更判定から除外しています".to_string());
    }
    if w.capture_spec_mismatch || w.unity_version_mismatch || w.color_space_mismatch {
        out.push("撮影条件または Unity バージョンが異なります".to_string());
    }
    if w.overflow_detected {
        out.push("いずれかの時点で衣装やアクセサリーの画角はみ出しが検出されています".to_string());
    }
    out
}

#[cfg_attr(
    not(all(windows, feature = "experimental-local-history")),
    allow(dead_code)
)]
fn map_structured_diff_view(
    diff: crate::local_history_visual_diff::VisualStructuredDiff,
) -> VisualStructuredDiffView {
    let materials = diff
        .materials
        .into_iter()
        .map(|m| {
            let change = match m.change_kind.as_str() {
                "deleted" => "removed".to_string(),
                other => other.to_string(),
            };
            let shader_changed = m.shader_change.is_some();
            let (
                shader_before,
                shader_after,
                shader_version_before,
                shader_version_after,
                shader_change_kind,
            ) = match m.shader_change {
                Some(sc) => (
                    sc.before_name.or(sc.before_guid),
                    sc.after_name.or(sc.after_guid),
                    Some(sc.before_version),
                    Some(sc.after_version),
                    Some(sc.change_kind),
                ),
                None => (None, None, None, None, None),
            };
            let color_changes = m
                .color_changes
                .into_iter()
                .map(|c| MaterialColorChangeView {
                    property: c.property_name,
                    label: c.label,
                    before: c.before,
                    after: c.after,
                })
                .collect();
            let mut float_changes = Vec::new();
            let mut int_changes = Vec::new();
            for n in m.number_changes {
                let view = MaterialNumberChangeView {
                    property: n.property_name,
                    label: n.label,
                    before: n.before,
                    after: n.after,
                };
                if n.is_int {
                    int_changes.push(view);
                } else {
                    float_changes.push(view);
                }
            }
            let texture_changes = m
                .texture_slot_changes
                .into_iter()
                .map(|t| MaterialTextureChangeView {
                    property: t.property_name,
                    label: t.label,
                    before_guid: t.before.as_ref().and_then(|e| e.texture_guid.clone()),
                    after_guid: t.after.as_ref().and_then(|e| e.texture_guid.clone()),
                    before_scale: t.before.as_ref().and_then(|e| e.scale),
                    after_scale: t.after.as_ref().and_then(|e| e.scale),
                    before_offset: t.before.as_ref().and_then(|e| e.offset),
                    after_offset: t.after.as_ref().and_then(|e| e.offset),
                })
                .collect();
            let mut summary_lines = Vec::new();
            if let Some(warn) = m.parse_warning {
                summary_lines.push(warn);
            }
            MaterialDiffItemView {
                material_path: m.path,
                material_name: Some(m.display_name),
                change,
                shared_meshes: m.shared_meshes,
                shader_before,
                shader_after,
                shader_changed,
                shader_version_before,
                shader_version_after,
                shader_change_kind,
                color_changes,
                float_changes,
                int_changes,
                texture_changes,
                summary_lines,
            }
        })
        .collect();

    let textures = diff
        .textures
        .into_iter()
        .map(|t| {
            let change = match t.change_kind.as_str() {
                "deleted" => "removed".to_string(),
                other => other.to_string(),
            };
            TextureDiffItemView {
                texture_path: t.path,
                name: t.display_name,
                texture_guid: t.guid,
                change,
                content_changed: t.content_changed,
                sha256_before: t.left_sha256,
                sha256_after: t.right_sha256,
                thumb_before_path: t.left_thumbnail_ref,
                thumb_after_path: t.right_thumbnail_ref,
                is_thumbnail_only: !t.original_size_compare_available,
                import_setting_changes: t
                    .import_settings_changes
                    .into_iter()
                    .map(|d| TextureImportSettingChangeView {
                        field: d.label,
                        before: d.before,
                        after: d.after,
                    })
                    .collect(),
                used_by_materials: Vec::new(),
            }
        })
        .collect();

    let shaders = diff
        .shaders
        .into_iter()
        .map(|s| {
            let change_kind = match s.change_kind.as_str() {
                "deleted" => "removed".to_string(),
                other => other.to_string(),
            };
            let shader_name = s
                .after_name
                .clone()
                .or_else(|| s.before_name.clone())
                .unwrap_or_else(|| "不明".to_string());
            ShaderDiffItemView {
                shader_name,
                before_name: s.before_name,
                after_name: s.after_name,
                before_guid: s.before_guid,
                after_guid: s.after_guid,
                before_version: s.before_version,
                after_version: s.after_version,
                change_kind,
                affected_materials: s.affected_materials,
                ambiguous_cause: s.has_compound_changes,
            }
        })
        .collect();

    VisualStructuredDiffView {
        materials,
        textures,
        shaders,
        summary_highlights: Vec::new(),
        unstructured_changes: diff.warnings,
        incomplete_reason: None,
    }
}

/// P1-5: 厳密に読み取り専用で視覚データ容量を集計する（キャッシュ再生成やディレクトリ作成を一切行わない）。
#[cfg(all(windows, feature = "experimental-local-history"))]
fn build_storage_view(
    store_root: &Path,
    cache_root: &Path,
    store_id: &str,
    history_body_bytes: u64,
    live_points: &[crate::local_history_visuals::CatalogPointInfo],
    dead_points: &[crate::local_history_visuals::CatalogDeadInfo],
) -> Result<VisualStorageView, String> {
    use crate::local_history_visuals::{self as visuals, VisualKind};
    use std::collections::HashSet;

    let breakdown = visuals::compute_storage_breakdown(store_root, cache_root, store_id)?;
    let records = engine::read_visual_records_readonly(store_root)?;
    let live_map: HashMap<String, visuals::CatalogPointInfo> = live_points
        .iter()
        .cloned()
        .map(|p| (p.point_id.clone(), p))
        .collect();
    let dead_map: HashMap<String, visuals::CatalogDeadInfo> = dead_points
        .iter()
        .cloned()
        .map(|d| (d.point_id.clone(), d))
        .collect();

    let mut auto_capture_count = 0usize;
    let mut manual_photo_count = 0usize;
    let mut kept_blobs: HashSet<String> = HashSet::new();
    let mut reclaimable_blobs: HashMap<String, u64> = HashMap::new();
    let mut reclaimable_visual_only_count = 0usize;

    for rec in &records {
        match rec.kind {
            VisualKind::AutoCapture => auto_capture_count += 1,
            VisualKind::ManualPhoto => manual_photo_count += 1,
        }
        let restore_state = visuals::reconcile_restore_state(rec, &live_map, &dead_map);
        let protected = restore_state.is_live_verified()
            && rec
                .point_id
                .as_deref()
                .and_then(|pid| live_map.get(pid))
                .is_some_and(|p| p.protected);
        let is_reclaimable = rec.kind == VisualKind::AutoCapture
            && !rec.starred
            && !protected
            && !restore_state.is_live_verified();

        let refs = [
            rec.full_body.as_ref(),
            rec.face_closeup.as_ref(),
            rec.manual_image.as_ref(),
        ];
        if is_reclaimable {
            reclaimable_visual_only_count += 1;
            for r in refs.into_iter().flatten() {
                reclaimable_blobs
                    .entry(format!("{}.{}", r.sha256, r.ext))
                    .or_insert(r.bytes);
            }
        } else {
            for r in refs.into_iter().flatten() {
                kept_blobs.insert(format!("{}.{}", r.sha256, r.ext));
            }
        }
    }

    let reclaimable_visual_only_bytes: u64 = reclaimable_blobs
        .into_iter()
        .filter(|(k, _)| !kept_blobs.contains(k))
        .map(|(_, bytes)| bytes)
        .fold(0u64, u64::saturating_add);

    let cache_bytes = breakdown
        .thumb_cache_bytes
        .saturating_add(breakdown.mirror_cache_bytes);
    let total_visual_bytes = breakdown
        .total_store_bytes
        .saturating_add(breakdown.mirror_cache_bytes);

    Ok(VisualStorageView {
        history_body_bytes,
        auto_capture_bytes: breakdown.auto_capture_bytes,
        manual_photo_bytes: breakdown.manual_photo_bytes,
        cache_bytes,
        total_visual_bytes,
        record_count: records.len(),
        auto_capture_count,
        manual_photo_count,
        reclaimable_visual_only_bytes,
        reclaimable_visual_only_count,
        over_warn_limit: breakdown.over_warn,
        over_max_limit: breakdown.over_limit,
    })
}

#[tauri::command(async)]
pub async fn local_history_visual_list(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    avatar_id: Option<String>,
    filter: Option<String>,
) -> Result<VisualTimelineViewReply, String> {
    require_main_view(&view)?;
    local_history_visual_list_native(app, state, history, store_path, avatar_id, filter).await
}

pub(crate) async fn local_history_visual_list_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    avatar_id: Option<String>,
    filter: Option<String>,
) -> Result<VisualTimelineViewReply, String> {
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data_dir = resolve_app_data_dir(&app, &history)?;
        let trial_private = history.trial_private;
        let roots = checked_store_roots(&app, &history, Some(&store_path))?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        let sp = PathBuf::from(&store_path);
        let verified_cache = history.verified_statuses_snapshot(&sp);
        let lock = history.lock_for(&sp);
        blocking(move || {
            let _guard = unpoisoned(&lock);
            let validated = engine::validate_store_path_in_roots(&roots, &sp)?;
            engine::check_registered_store(&data_dir, &validated)?;
            let store = libmanor_history::Store::open(
                &validated,
                engine::base_open_options(git_exe, None, None),
            )
            .map_err(engine::format_engine_error)?;
            let store_id = store.store_id().to_string();
            let (live_points, dead_points, live_extra) =
                engine::read_catalog_for_visuals_with_cache(&store, Some(&verified_cache))?;
            let live_gens: HashMap<String, u64> = live_extra
                .iter()
                .map(|(pid, ex)| (pid.clone(), ex.generation))
                .collect();
            let cache_root = crate::local_history_visuals::display_cache_root(&data_dir);
            let raw_timeline = crate::local_history_visuals::list_visual_timeline(
                &validated,
                &cache_root,
                &store_id,
                &live_points,
                &dead_points,
                None,
                None,
            )?;
            let all_items: Vec<VisualTimelineItemView> = raw_timeline
                .items
                .into_iter()
                .map(|it| map_timeline_item_view(it, &live_gens))
                .collect();
            let avatars = build_avatar_views(&raw_timeline.avatars, &all_items);
            let requested_avatar_id = avatar_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let selected_avatar_id = requested_avatar_id
                .clone()
                .or_else(|| pick_representative_avatar_id(&avatars));

            // Round 2 #5: ワールドや 0 撮影プロジェクトでは "default" ゴーストアバターの uncaptured_* を生成しない。
            let uncaptured_items = if let Some(ref fallback_avatar_id) = selected_avatar_id {
                build_uncaptured_timeline_items(
                    &live_points,
                    &live_extra,
                    &all_items,
                    requested_avatar_id.as_deref(),
                    fallback_avatar_id,
                )
            } else {
                Vec::new()
            };

            let mut filtered_items: Vec<VisualTimelineItemView> = all_items
                .into_iter()
                .filter(|item| {
                    if let Some(ref aid) = requested_avatar_id {
                        if item.avatar_id != *aid {
                            return false;
                        }
                    }
                    matches_timeline_filter_str(item, filter.as_deref())
                })
                .collect();
            for item in uncaptured_items {
                if matches_timeline_filter_str(&item, filter.as_deref()) {
                    filtered_items.push(item);
                }
            }
            filtered_items.sort_by(|a, b| {
                crate::local_history_visuals::compare_iso_timestamps(&b.captured_at, &a.captured_at)
                    .then_with(|| b.visual_id.cmp(&a.visual_id))
            });

            let settings =
                crate::local_history_visuals::load_profile_settings(&validated, trial_private)?;
            let history_body_bytes = engine::history_body_bytes_excluding_visuals(&validated)?;
            let storage = build_storage_view(
                &validated,
                &cache_root,
                &store_id,
                history_body_bytes,
                &live_points,
                &dead_points,
            )?;
            Ok(VisualTimelineViewReply {
                store_path: validated.to_string_lossy().into_owned(),
                store_id: Some(store_id),
                avatars,
                items: filtered_items,
                selected_avatar_id,
                settings: Some(map_visual_settings(settings)),
                storage: Some(storage),
                warnings: Vec::new(),
            })
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &store_path, &avatar_id, &filter);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_visual_compare(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    left_id: String,
    right_id: String,
    avatar_id: Option<String>,
) -> Result<VisualCompareViewReply, String> {
    require_main_view(&view)?;
    local_history_visual_compare_native(
        app, state, history, store_path, left_id, right_id, avatar_id,
    )
    .await
}

pub(crate) async fn local_history_visual_compare_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    left_id: String,
    right_id: String,
    avatar_id: Option<String>,
) -> Result<VisualCompareViewReply, String> {
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data_dir = resolve_app_data_dir(&app, &history)?;
        let roots = checked_store_roots(&app, &history, Some(&store_path))?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        let sp = PathBuf::from(&store_path);
        let verified_cache = history.verified_statuses_snapshot(&sp);
        let lock = history.lock_for(&sp);
        let file_diffs = Arc::clone(&history.file_diffs);
        blocking(move || {
            let _guard = unpoisoned(&lock);
            let validated = engine::validate_store_path_in_roots(&roots, &sp)?;
            engine::check_registered_store(&data_dir, &validated)?;
            let store = libmanor_history::Store::open(
                &validated,
                engine::base_open_options(git_exe, None, None),
            )
            .map_err(engine::format_engine_error)?;
            let store_id = store.store_id().to_string();
            let (live_points, live_extra) =
                engine::read_live_for_visuals(&store, Some(&verified_cache))?;
            let live_gens: HashMap<String, u64> = live_extra
                .into_iter()
                .map(|(pid, ex)| (pid, ex.generation))
                .collect();
            let cache_root = crate::local_history_visuals::display_cache_root(&data_dir);
            let cmp = crate::local_history_visuals::compare_visuals_with_context(
                &validated,
                &cache_root,
                &store_id,
                left_id.trim(),
                right_id.trim(),
                &live_points,
                || engine::read_dead_for_visuals(&store),
                avatar_id.as_deref(),
            )?;

            let snapshot_diff = crate::local_history_visual_diff::diff_visual_snapshots(
                cmp.left_material_snapshot.as_ref(),
                cmp.right_material_snapshot.as_ref(),
            );
            let combined_diff = match (
                cmp.left
                    .restore_state
                    .is_live_verified()
                    .then(|| cmp.left.record.point_id.as_deref())
                    .flatten(),
                cmp.right
                    .restore_state
                    .is_live_verified()
                    .then(|| cmp.right.record.point_id.as_deref())
                    .flatten(),
            ) {
                (Some(l_pid), Some(r_pid)) if l_pid != r_pid => {
                    match engine::build_file_structured_diff(
                        &store,
                        &file_diffs,
                        &live_points,
                        l_pid,
                        r_pid,
                    ) {
                        Ok(file_diff) => crate::local_history_visual_diff::merge_structured_diffs(
                            file_diff,
                            snapshot_diff,
                        ),
                        Err(_) => snapshot_diff,
                    }
                }
                _ => snapshot_diff,
            };

            let warnings = map_compare_warnings(&cmp.warnings);
            let missing_side_reasons = cmp.warnings.missing_side_reasons.clone();
            let framing_mismatch = cmp.warnings.framing_revision_mismatch;
            let eval_mode_mismatch = cmp.warnings.eval_mode_mismatch;
            let condition_mismatch = cmp.warnings.capture_spec_mismatch
                || cmp.warnings.unity_version_mismatch
                || cmp.warnings.color_space_mismatch;
            let resolved_avatar_id = avatar_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| cmp.right.record.avatar_id.clone());

            let left_view = map_compare_side_view(cmp.left, &live_gens);
            let right_view = map_compare_side_view(cmp.right, &live_gens);
            let left_full_body_path = left_view.full_body_path.clone();
            let left_face_path = left_view.face_closeup_path.clone();
            let right_full_body_path = right_view.full_body_path.clone();
            let right_face_path = right_view.face_closeup_path.clone();

            let structured_diff = if combined_diff.is_empty() && combined_diff.warnings.is_empty() {
                None
            } else {
                Some(map_structured_diff_view(combined_diff))
            };

            Ok(VisualCompareViewReply {
                store_path: validated.to_string_lossy().into_owned(),
                avatar_id: resolved_avatar_id,
                left: left_view,
                right: right_view,
                left_full_body_path,
                left_face_path,
                right_full_body_path,
                right_face_path,
                warnings,
                framing_mismatch,
                eval_mode_mismatch,
                condition_mismatch,
                missing_side_reasons,
                structured_diff,
            })
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &store_path, &left_id, &right_id, &avatar_id);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_visual_set_star(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    visual_id: String,
    starred: bool,
    promote_working_backup: Option<bool>,
    note: Option<String>,
) -> Result<VisualTimelineItemView, String> {
    require_main_view(&view)?;
    local_history_visual_set_star_native(
        app,
        state,
        history,
        store_path,
        visual_id,
        starred,
        promote_working_backup,
        note,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn local_history_visual_set_star_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    visual_id: String,
    starred: bool,
    promote_working_backup: Option<bool>,
    note: Option<String>,
) -> Result<VisualTimelineItemView, String> {
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data_dir = resolve_app_data_dir(&app, &history)?;
        let roots = checked_store_roots(&app, &history, Some(&store_path))?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        let sp = PathBuf::from(&store_path);
        let verified_cache = history.verified_statuses_snapshot(&sp);
        let lock = history.lock_for(&sp);
        let worker = app.clone();
        let item = blocking(move || {
            let _guard = unpoisoned(&lock);
            let h = worker.state::<LocalHistoryState>();
            let _toggle = unpoisoned(&h.toggle_lock);
            ensure_enabled(&worker.state::<AppState>())?;
            let validated = engine::validate_store_path_in_roots(&roots, &sp)?;
            engine::check_registered_store(&data_dir, &validated)?;
            engine::set_visual_star_and_maybe_promote(
                &validated,
                &data_dir,
                Some(&h.registry_lock),
                git_exe,
                visual_id.trim(),
                starred,
                promote_working_backup,
                note,
                Some(&verified_cache),
            )
        })
        .await?;
        app.notify_change(Change::History);
        Ok(item)
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (
            &app,
            &history,
            &store_path,
            &visual_id,
            starred,
            promote_working_backup,
            &note,
        );
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_visual_attach_photo(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    avatar_id: String,
    target_point_id: Option<String>,
    file_path: String,
    note: Option<String>,
    taken_at: Option<String>,
) -> Result<VisualTimelineItemView, String> {
    require_main_view(&view)?;
    local_history_visual_attach_photo_native(
        app,
        state,
        history,
        store_path,
        avatar_id,
        target_point_id,
        file_path,
        note,
        taken_at,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn local_history_visual_attach_photo_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    avatar_id: String,
    target_point_id: Option<String>,
    file_path: String,
    note: Option<String>,
    taken_at: Option<String>,
) -> Result<VisualTimelineItemView, String> {
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        use crate::local_history_visuals::{self as visuals, ManualPhotoInput};
        let data_dir = resolve_app_data_dir(&app, &history)?;
        let roots = checked_store_roots(&app, &history, Some(&store_path))?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        let sp = PathBuf::from(&store_path);
        let verified_cache = history.verified_statuses_snapshot(&sp);
        let lock = history.lock_for(&sp);
        let item = blocking(move || {
            let image_bytes = visuals::read_manual_photo_file(Path::new(file_path.trim()))?;
            let _guard = unpoisoned(&lock);
            let validated = engine::validate_store_path_in_roots(&roots, &sp)?;
            engine::check_registered_store(&data_dir, &validated)?;
            let store = libmanor_history::Store::open(
                &validated,
                engine::base_open_options(git_exe, None, None),
            )
            .map_err(engine::format_engine_error)?;
            let store_id = store.store_id().to_string();
            let (live_points, dead_points, live_extra) =
                engine::read_catalog_for_visuals_with_cache(&store, Some(&verified_cache))?;
            let live_gens: HashMap<String, u64> = live_extra
                .into_iter()
                .map(|(pid, ex)| (pid, ex.generation))
                .collect();

            let normalized_pid = target_point_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let matched_content_id = match normalized_pid.as_deref() {
                Some(pid) => {
                    let pt = live_points
                        .iter()
                        .find(|p| p.point_id == pid)
                        .ok_or_else(|| "添付先の復元点が見つかりません".to_string())?;
                    Some(pt.content_id.clone())
                }
                None => None,
            };

            let cache_root = visuals::display_cache_root(&data_dir);
            let rec = visuals::attach_manual_photo(
                &validated,
                &cache_root,
                &store_id,
                ManualPhotoInput {
                    avatar_id: avatar_id.trim().to_string(),
                    display_name: None,
                    point_id: normalized_pid,
                    content_id: matched_content_id,
                    image_bytes,
                    taken_at,
                    note,
                    starred: false,
                },
            )?;
            let timeline = visuals::list_visual_timeline(
                &validated,
                &cache_root,
                &store_id,
                &live_points,
                &dead_points,
                None,
                None,
            )?;
            timeline
                .items
                .into_iter()
                .find(|it| it.record.visual_id == rec.visual_id)
                .map(|it| map_timeline_item_view(it, &live_gens))
                .ok_or_else(|| "添付した写真が見つかりません".to_string())
        })
        .await?;
        app.notify_change(Change::History);
        Ok(item)
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (
            &app,
            &history,
            &store_path,
            &avatar_id,
            &target_point_id,
            &file_path,
            &note,
            &taken_at,
        );
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_visual_update_avatar(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    avatar_id: String,
    display_name: Option<String>,
    cover_visual_id: Option<String>,
    reset_framing: Option<bool>,
    set_primary: Option<bool>,
) -> Result<VisualAvatarView, String> {
    require_main_view(&view)?;
    local_history_visual_update_avatar_native(
        app,
        state,
        history,
        store_path,
        avatar_id,
        display_name,
        cover_visual_id,
        reset_framing,
        set_primary,
    )
    .await
}

pub(crate) async fn local_history_visual_update_avatar_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    avatar_id: String,
    display_name: Option<String>,
    cover_visual_id: Option<String>,
    reset_framing: Option<bool>,
    set_primary: Option<bool>,
) -> Result<VisualAvatarView, String> {
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        use crate::local_history_visuals as visuals;
        let data_dir = resolve_app_data_dir(&app, &history)?;
        let roots = checked_store_roots(&app, &history, Some(&store_path))?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        let sp = PathBuf::from(&store_path);
        let verified_cache = history.verified_statuses_snapshot(&sp);
        let lock = history.lock_for(&sp);
        let updated_view = blocking(move || {
            let _guard = unpoisoned(&lock);
            let validated = engine::validate_store_path_in_roots(&roots, &sp)?;
            engine::check_registered_store(&data_dir, &validated)?;
            let updated = visuals::update_avatar(
                &validated,
                avatar_id.trim(),
                display_name,
                cover_visual_id,
                reset_framing,
                set_primary,
            )?;
            let store = libmanor_history::Store::open(
                &validated,
                engine::base_open_options(git_exe, None, None),
            )
            .map_err(engine::format_engine_error)?;
            let store_id = store.store_id().to_string();
            let (live_points, dead_points, live_extra) =
                engine::read_catalog_for_visuals_with_cache(&store, Some(&verified_cache))?;
            let live_gens: HashMap<String, u64> = live_extra
                .into_iter()
                .map(|(pid, ex)| (pid, ex.generation))
                .collect();
            let cache_root = visuals::display_cache_root(&data_dir);
            let timeline = visuals::list_visual_timeline(
                &validated,
                &cache_root,
                &store_id,
                &live_points,
                &dead_points,
                Some(&updated.avatar_id),
                None,
            )?;
            let items: Vec<VisualTimelineItemView> = timeline
                .items
                .into_iter()
                .map(|it| map_timeline_item_view(it, &live_gens))
                .collect();
            let mut views = build_avatar_views(&[updated], &items);
            views
                .pop()
                .ok_or_else(|| "更新後のアバター情報を取得できません".to_string())
        })
        .await?;
        app.notify_change(Change::History);
        Ok(updated_view)
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (
            &app,
            &history,
            &store_path,
            &avatar_id,
            &display_name,
            &cover_visual_id,
            reset_framing,
            set_primary,
        );
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_visual_request_recapture(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    avatar_id: String,
    eval_mode: Option<String>,
) -> Result<VisualAvatarView, String> {
    require_main_view(&view)?;
    local_history_visual_request_recapture_native(
        app, state, history, store_path, avatar_id, eval_mode,
    )
    .await
}

pub(crate) async fn local_history_visual_request_recapture_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    avatar_id: String,
    eval_mode: Option<String>,
) -> Result<VisualAvatarView, String> {
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        use crate::local_history_visuals::{self as visuals, VisualEvalMode};
        let parsed_eval_mode = match eval_mode
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            None => None,
            Some(raw) => match parse_visual_eval_mode_str(Some(raw)) {
                Some(VisualEvalMode::Unknown) | None => {
                    return Err("未対応の評価モードが指定されました".into());
                }
                Some(mode) => Some(mode),
            },
        };
        let data_dir = resolve_app_data_dir(&app, &history)?;
        let roots = checked_store_roots(&app, &history, Some(&store_path))?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        let sp = PathBuf::from(&store_path);
        let verified_cache = history.verified_statuses_snapshot(&sp);
        let lock = history.lock_for(&sp);
        let updated_view = blocking(move || {
            let _guard = unpoisoned(&lock);
            let validated = engine::validate_store_path_in_roots(&roots, &sp)?;
            engine::check_registered_store(&data_dir, &validated)?;
            let updated =
                visuals::request_avatar_recapture(&validated, avatar_id.trim(), parsed_eval_mode)?;
            let store = libmanor_history::Store::open(
                &validated,
                engine::base_open_options(git_exe, None, None),
            )
            .map_err(engine::format_engine_error)?;
            let store_id = store.store_id().to_string();
            let (live_points, dead_points, live_extra) =
                engine::read_catalog_for_visuals_with_cache(&store, Some(&verified_cache))?;
            let live_gens: HashMap<String, u64> = live_extra
                .into_iter()
                .map(|(pid, ex)| (pid, ex.generation))
                .collect();
            let cache_root = visuals::display_cache_root(&data_dir);
            let timeline = visuals::list_visual_timeline(
                &validated,
                &cache_root,
                &store_id,
                &live_points,
                &dead_points,
                Some(&updated.avatar_id),
                None,
            )?;
            let items: Vec<VisualTimelineItemView> = timeline
                .items
                .into_iter()
                .map(|it| map_timeline_item_view(it, &live_gens))
                .collect();
            let mut views = build_avatar_views(&[updated], &items);
            views
                .pop()
                .ok_or_else(|| "再撮影要求後のアバター情報を取得できません".to_string())
        })
        .await?;
        app.notify_change(Change::History);
        Ok(updated_view)
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &store_path, &avatar_id, &eval_mode);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_visual_ensure_full_cache(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    visual_id: String,
) -> Result<crate::local_history_visuals::VisualFullCachePaths, String> {
    require_main_view(&view)?;
    local_history_visual_ensure_full_cache_native(app, state, history, store_path, visual_id).await
}

pub(crate) async fn local_history_visual_ensure_full_cache_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    visual_id: String,
) -> Result<crate::local_history_visuals::VisualFullCachePaths, String> {
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data_dir = resolve_app_data_dir(&app, &history)?;
        let roots = checked_store_roots(&app, &history, Some(&store_path))?;
        let sp = PathBuf::from(&store_path);
        let lock = history.lock_for(&sp);
        blocking(move || {
            let _guard = unpoisoned(&lock);
            let validated = engine::validate_store_path_in_roots(&roots, &sp)?;
            engine::check_registered_store(&data_dir, &validated)?;
            let store_id = engine::store_id_for_validated(&validated)?;
            let cache_root = crate::local_history_visuals::display_cache_root(&data_dir);
            crate::local_history_visuals::ensure_visual_full_cache(
                &validated,
                &cache_root,
                &store_id,
                visual_id.trim(),
            )
        })
        .await
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &store_path, &visual_id);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_move_store(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    new_parent_dir: String,
) -> Result<LocalHistoryMoveResult, String> {
    require_main_view(&view)?;
    local_history_move_store_native(app, state, history, store_path, new_parent_dir).await
}

pub(crate) async fn local_history_move_store_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    new_parent_dir: String,
) -> Result<LocalHistoryMoveResult, String> {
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
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        let sp = PathBuf::from(store_path.trim());
        let target_parent = PathBuf::from(new_parent_dir.trim());
        let lock = history.lock_for(&sp);
        let worker = app.clone();
        let (result, verified_points, moved_tracking_ids) = blocking(move || {
            struct MoveJobGuard {
                app: AppHandle,
                key: String,
            }
            impl Drop for MoveJobGuard {
                fn drop(&mut self) {
                    self.app.state::<LocalHistoryState>().finish_job(&self.key);
                }
            }

            let _guard = unpoisoned(&lock);
            let h = worker.state::<LocalHistoryState>();
            let job_key = format!("move:{}", LocalHistoryState::normalized_store_lock_key(&sp));
            let _job_guard = {
                let _toggle = unpoisoned(&h.toggle_lock);
                if h.current_epoch() != epoch_before || h.desktop_closing.load(Ordering::Acquire) {
                    return Err("ローカル履歴がオフにされたためストア移動を中止しました".into());
                }
                ensure_enabled(&worker.state::<AppState>())?;
                if h.has_active_unity_session_for_store(&data_dir, &sp) {
                    return Err("Unity との協調保存が進行中のため履歴ストアを移動できません".into());
                }
                let _cancel_flag = h.try_register_exclusive_move_job(job_key.clone())?;
                MoveJobGuard {
                    app: worker.clone(),
                    key: job_key,
                }
            };
            let roots = checked_store_roots(&worker, &h, sp.to_str())?;
            engine::move_store_in_roots_tracked(
                &h.registry_lock,
                &data_dir,
                &roots,
                git_exe,
                &sp,
                &target_parent,
                h.trial_private.then_some(&worker),
            )
        })
        .await?;
        for tid in &moved_tracking_ids {
            history.cancel_project_jobs(tid);
        }
        history.drop_confirmed_plans_for_store(Path::new(&result.old_store_path));
        history.migrate_verified_statuses(
            Path::new(&result.old_store_path),
            Path::new(&result.new_store_path),
        );
        history.record_verified_points(Path::new(&result.new_store_path), &verified_points);
        app.notify_change(Change::History);
        Ok(result)
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &store_path, &new_parent_dir, epoch_before);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_visual_settings(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    patch: Option<crate::local_history_visuals::VisualSettingsPatch>,
) -> Result<VisualSettingsView, String> {
    require_main_view(&view)?;
    local_history_visual_settings_native(app, state, history, store_path, patch).await
}

pub(crate) async fn local_history_visual_settings_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
    patch: Option<crate::local_history_visuals::VisualSettingsPatch>,
) -> Result<VisualSettingsView, String> {
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data_dir = resolve_app_data_dir(&app, &history)?;
        let trial_private = history.trial_private;
        let roots = checked_store_roots(&app, &history, Some(&store_path))?;
        let sp = PathBuf::from(&store_path);
        let is_write = patch.is_some();
        let lock = history.lock_for(&sp);
        let result = blocking(move || {
            let _guard = unpoisoned(&lock);
            let validated = engine::validate_store_path_in_roots(&roots, &sp)?;
            engine::check_registered_store(&data_dir, &validated)?;
            let settings = match patch {
                Some(p) => crate::local_history_visuals::update_profile_settings(
                    &validated,
                    p,
                    trial_private,
                )?,
                None => {
                    crate::local_history_visuals::load_profile_settings(&validated, trial_private)?
                }
            };
            Ok(map_visual_settings(settings))
        })
        .await?;
        if is_write {
            app.notify_change(Change::History);
        }
        Ok(result)
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &store_path, &patch);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[tauri::command(async)]
pub async fn local_history_visual_storage(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
) -> Result<VisualStorageView, String> {
    require_main_view(&view)?;
    local_history_visual_storage_native(app, state, history, store_path).await
}

pub(crate) async fn local_history_visual_storage_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
) -> Result<VisualStorageView, String> {
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data_dir = resolve_app_data_dir(&app, &history)?;
        let roots = checked_store_roots(&app, &history, Some(&store_path))?;
        let git_exe = engine::resolve_git_executable_strict(&app)?;
        let sp = PathBuf::from(&store_path);
        let verified_cache = history.verified_statuses_snapshot(&sp);
        let lock = history.lock_for(&sp);
        blocking(move || {
            let _guard = unpoisoned(&lock);
            let validated = engine::validate_store_path_in_roots(&roots, &sp)?;
            engine::check_registered_store(&data_dir, &validated)?;
            let store = libmanor_history::Store::open(
                &validated,
                engine::base_open_options(git_exe, None, None),
            )
            .map_err(engine::format_engine_error)?;
            let store_id = store.store_id().to_string();
            let (live_points, dead_points, _) =
                engine::read_catalog_for_visuals_with_cache(&store, Some(&verified_cache))?;
            let cache_root = crate::local_history_visuals::display_cache_root(&data_dir);
            let history_body_bytes = engine::history_body_bytes_excluding_visuals(&validated)?;
            build_storage_view(
                &validated,
                &cache_root,
                &store_id,
                history_body_bytes,
                &live_points,
                &dead_points,
            )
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
pub async fn local_history_visual_clear_cache(
    view: tauri::Webview,
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
) -> Result<crate::local_history_visuals::VisualCacheClearResult, String> {
    require_main_view(&view)?;
    local_history_visual_clear_cache_native(app, state, history, store_path).await
}

pub(crate) async fn local_history_visual_clear_cache_native(
    app: AppHandle,
    state: State<'_, AppState>,
    history: State<'_, LocalHistoryState>,
    store_path: String,
) -> Result<crate::local_history_visuals::VisualCacheClearResult, String> {
    ensure_enabled(&state)?;
    #[cfg(all(windows, feature = "experimental-local-history"))]
    {
        let data_dir = resolve_app_data_dir(&app, &history)?;
        let roots = checked_store_roots(&app, &history, Some(&store_path))?;
        let sp = PathBuf::from(&store_path);
        let lock = history.lock_for(&sp);
        let cleared = blocking(move || {
            let _guard = unpoisoned(&lock);
            let validated = engine::validate_store_path_in_roots(&roots, &sp)?;
            engine::check_registered_store(&data_dir, &validated)?;
            let store_id = engine::store_id_for_validated(&validated)?;
            let cache_root = crate::local_history_visuals::display_cache_root(&data_dir);
            crate::local_history_visuals::clear_visual_caches(&validated, &cache_root, &store_id)
        })
        .await?;
        history.file_diffs.clear();
        // Clearing this cache must not request immediate thumbnail regeneration.
        Ok(cleared)
    }
    #[cfg(not(all(windows, feature = "experimental-local-history")))]
    {
        let _ = (&app, &history, &store_path);
        Err(UNSUPPORTED_MSG.to_string())
    }
}

#[cfg(all(test, windows, feature = "experimental-local-history"))]
#[path = "local_history_release_test.rs"]
mod release_test;

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "uno-host")]
    #[test]
    fn desktop_recovery_starts_without_opening_or_creating_the_library() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("trial-data");
        for error in [None, Some("ライブラリを開けません")] {
            let state = desktop_history(&root, error);
            assert!(state.trial_private);
            assert_eq!(
                state.configured_app_data_dir().as_deref(),
                Some(root.as_path())
            );
            assert_eq!(
                state.standalone_recovery.load(Ordering::SeqCst),
                error.is_some()
            );
            assert_eq!(unpoisoned(&state.db_failure_error).as_deref(), error);
            assert!(!state.watcher_running.load(Ordering::SeqCst));
        }
        assert!(!root.exists());
    }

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
        fn trial_visual_upload_cannot_claim_another_avatars_reservation() {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path();
            let dir = root.join(crate::local_history_visuals::VISUALS_DIR_NAME);
            fs::create_dir(&dir).unwrap();
            let avatar = json!({
                "avatarId":"av_1", "displayName":"衣装", "updatedAt":"2026-12-26T00:00:00Z",
                "recaptureRequested":true
            });
            fs::write(dir.join("avatars.json"), json!([avatar]).to_string()).unwrap();
            assert!(!accepts_visual_upload(root, true, "av_1", false).unwrap());
            assert!(accepts_visual_upload(root, true, "av_1", true).unwrap());
            assert_eq!(
                accepts_visual_upload(root, true, "av_2", true)
                    .unwrap_err()
                    .0,
                409
            );
            fs::write(dir.join("avatars.json"), "[]").unwrap();
            assert_eq!(
                accepts_visual_upload(root, true, "av_1", true)
                    .unwrap_err()
                    .0,
                409
            );
            assert!(accepts_visual_upload(root, false, "av_1", true).unwrap());
            assert!(accepts_visual_upload(root, false, "av_1", false).unwrap());
        }

        #[test]
        fn trial_manual_history_point_is_not_a_recapture() {
            let mut request: UnityVisualCaptureBody =
                serde_json::from_value(json!({"reason":"manual"})).unwrap();
            assert!(manual_recapture(&request, false));
            assert!(!manual_recapture(&request, true));
            request.reason = Some("manual_recapture".to_owned());
            assert!(manual_recapture(&request, true));
            request.reason = None;
            request.is_manual_recapture = true;
            assert!(manual_recapture(&request, true));
        }

        #[cfg(feature = "uno-host")]
        #[test]
        fn trial_location_preview_is_not_authority_and_rescue_prefers_the_verified_move() {
            use crate::history_locations::{Catalog, FOLDER, MARKER};
            let tmp = tempfile::tempdir().unwrap();
            let data = tmp.path().join("trial/uno-live");
            let original = tmp.path().join("regular");
            let parent = tmp.path().join("backup");
            fs::create_dir_all(&data).unwrap();
            fs::create_dir(&parent).unwrap();
            let standard = data.join(HISTORY_SUBDIR);
            let external = parent.join(FOLDER);
            let mut catalog = Catalog::load(&data).unwrap();
            catalog
                .select(&data, &original, parent.to_str(), false, false)
                .unwrap();
            assert!(check_trial_preview_root(&data, &external).is_ok());
            assert!(!external.exists());
            assert!(require_trial_root(&data, &external).is_err());
            assert!(require_trial_root(&data, &standard).is_ok());
            assert!(check_trial_preview_root(&data, &parent.join("other")).is_err());
            catalog
                .select(&data, &original, parent.to_str(), true, true)
                .unwrap();
            assert!(require_trial_root(&data, &external).is_ok());
            catalog
                .select(&data, &original, Some(""), true, true)
                .unwrap();
            assert_eq!(catalog.default_root(&data), standard);
            // Changing the default must not strand existing recordings.
            assert!(require_trial_root(&data, &external).is_ok());

            let tracking = "proj_0123456789ab";
            let old = standard.join(tracking);
            let current = external.join(tracking);
            for path in [&old, &current] {
                fs::create_dir_all(path).unwrap();
                fs::write(path.join("store.json"), br#"{"store_id":"unchanged"}"#).unwrap();
            }
            let binding = store_binding(&current).unwrap();
            let record: TrackedProjectRecord = serde_json::from_value(json!({
                "trackingId":tracking, "projectPath":tmp.path().join("project"),
                "displayName":"試用", "fingerprint":{}, "storePath":current,
                "storeBinding":binding, "customHistoryRoot":external,
                "state":"paused", "unityWasRunning":false
            }))
            .unwrap();
            check_trial_record_root(&data, &record).unwrap();
            let mut registry = ProjectRegistry::default();
            registry.projects.push(record.clone());
            registry.save(&data).unwrap();
            let pair = || LocalHistoryStoresReply {
                stores: [&old, &current]
                    .into_iter()
                    .map(|path| LocalHistoryStoreSummary {
                        store_id: "unchanged".into(),
                        project_id: tracking.into(),
                        display_name: "試用".into(),
                        store_path: path.to_string_lossy().into_owned(),
                        source_path: None,
                        live_points: 1,
                        working_backups: 0,
                        generation: 1,
                        catalog_oid: None,
                    })
                    .collect(),
                unreadable_stores: Vec::new(),
            };
            let mut reply = pair();
            prefer_bound_trial_stores(&data, &mut reply);
            assert_eq!(reply.stores.len(), 1);
            assert_eq!(Path::new(&reply.stores[0].store_path), current);
            assert_eq!(reply.unreadable_stores.len(), 1);
            // A replaced directory or a missing approval cannot disambiguate
            // two stores. Both IDs stay visible to the host's duplicate check.
            let mut moved = registry.clone();
            moved.projects[0].store_binding = Some(store_binding(&old).unwrap());
            moved.save(&data).unwrap();
            let mut ambiguous = pair();
            prefer_bound_trial_stores(&data, &mut ambiguous);
            assert_eq!(ambiguous.stores.len(), 2);
            fs::write(external.join(MARKER), b"changed").unwrap();
            assert!(check_trial_record_root(&data, &record).is_err());
            assert!(check_trial_preview_root(&data, &external).is_err());
        }

        #[test]
        fn trial_move_rechecks_the_live_unity_lock_before_switching() {
            use std::os::windows::fs::OpenOptionsExt;
            let tmp = tempfile::tempdir().unwrap();
            let path = tmp.path().join("Temp/UnityLockfile");
            fs::create_dir(tmp.path().join("Temp")).unwrap();
            check_unity_closed_for_move(tmp.path()).unwrap();
            fs::write(&path, b"").unwrap();
            let editor = fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(path)
                .unwrap();
            assert!(check_unity_closed_for_move(tmp.path()).is_err());
            drop(editor);
            check_unity_closed_for_move(tmp.path()).unwrap();
        }

        #[test]
        fn trial_recovery_only_allows_immediate_children_of_the_private_root() {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path().join(HISTORY_SUBDIR);
            let store = root.join("proj_0123456789ab");
            fs::create_dir_all(&store).unwrap();
            let canonical = fs::canonicalize(&store).unwrap();
            assert!(checked_trial_root(root.clone(), None).is_ok());
            assert!(checked_trial_root(root.clone(), Some(&store)).is_ok());
            assert!(checked_trial_root(root.clone(), Some(&canonical)).is_ok());
            for outside in [
                tmp.path().join("other"),
                root.join("../elsewhere"),
                store.join("child"),
                root.join("project:stream"),
                PathBuf::from(r"\\server\share\store"),
            ] {
                assert!(checked_trial_root(root.clone(), Some(&outside)).is_err());
            }
            let redirected = tmp.path().join("redirected");
            if std::os::windows::fs::symlink_dir(&root, &redirected).is_ok() {
                assert!(checked_trial_root(redirected, None).is_err());
            }
        }

        #[cfg(feature = "uno-host")]
        #[test]
        fn desktop_recovery_accepts_early_and_running_export_cancellation() {
            let tmp = tempfile::tempdir().unwrap();
            let state = desktop_history(tmp.path(), Some("DB"));
            let key = "a".repeat(32);
            state.cancel_desktop_job(&key);
            assert!(state.register_job(key.clone()).load(Ordering::SeqCst));
            state.finish_job(&key);
            let running = state.register_job(key.clone());
            assert!(!running.load(Ordering::SeqCst));
            state.cancel_desktop_job(&key);
            assert!(running.load(Ordering::SeqCst));
            state.finish_job(&key);
            assert!(unpoisoned(&state.active_jobs).is_empty());
        }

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
        #[ignore = "creates 101 real Git snapshots"]
        fn working_backup_default_rolls_over_at_101() {
            let tmp = tempfile::tempdir().unwrap();
            let project = tmp.path().join("unity");
            let root = tmp.path().join("history");
            let store = root.join("a");
            make_unity_project(&project, "0123456789abcdef0123456789abcdef", "base");
            let mut ids = Vec::new();
            for n in 1..=101 {
                fs::write(project.join("Assets/avatar.mat"), format!("generation {n}")).unwrap();
                let saved = capture_project_with_store(
                    &root,
                    Some(&store),
                    None,
                    test_git_exe(),
                    &project,
                    None,
                    CaptureReason::WorkingBackup,
                    None,
                    None,
                    None,
                    None,
                )
                .unwrap();
                assert!(saved.published && !saved.reused);
                ids.push(saved.point_id);
            }
            let result = list_points_in_roots(&[root], test_git_exe(), &store, true).unwrap();
            assert_eq!(result.points.len(), 100);
            assert!(
                result
                    .points
                    .iter()
                    .all(|p| p.available && ids[1..].contains(&p.point_id))
            );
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
            let set_limit = |n| {
                crate::local_history_visuals::update_settings(
                    &store,
                    crate::local_history_visuals::VisualSettingsPatch {
                        working_backup_limit: Some(n),
                        ..Default::default()
                    },
                )
                .unwrap();
            };
            let next = |n| {
                fs::write(project.join("Assets/avatar.mat"), format!("backup {n}")).unwrap();
                save(CaptureReason::WorkingBackup).point_id
            };
            for n in 0..6 {
                next(n);
            }
            assert_eq!(counts(), (2, 6));
            set_limit(2);
            assert_eq!(counts(), (2, 6));
            let kept = next(6);
            assert_eq!(counts(), (2, 2));
            set_limit(0);
            next(7);
            assert_eq!(counts(), (2, 3));
            let live = list_points_in_roots(roots, test_git_exe(), &store, true).unwrap();
            assert!(live.points.iter().any(|p| p.point_id == kept));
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
                trial_automatic: false,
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
                trial_automatic: false,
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

            let history = LocalHistoryState::default();
            for rescue in [false, true] {
                history.remember_export(rescue, confirmed.clone());
                assert!(history.take_export(&confirmed.export_id, !rescue).is_err());
                assert!(history.take_export(&confirmed.export_id, rescue).is_err());
                history.remember_export(rescue, confirmed.clone());
                assert!(history.take_export(&confirmed.export_id, rescue).is_ok());
                assert!(history.take_export(&confirmed.export_id, rescue).is_err());
            }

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
        fn unity6_retry_after_protection_failure_respects_manual_unprotect() {
            use std::os::windows::fs::OpenOptionsExt;

            let git = test_git_exe();
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path().join("history");
            let project = tmp.path().join("project");
            make_unity_project(&project, "12345678123456781234567812345678", "v1");
            let version = project.join("ProjectSettings/ProjectVersion.txt");
            fs::write(&version, "m_EditorVersion: 2022.3.22f1\n").unwrap();
            let a = capture_project_in_root(
                &root,
                None,
                git.clone(),
                &project,
                None,
                CaptureReason::Manual,
                false,
                None,
                None,
            )
            .unwrap();
            let dir = Path::new(&a.store_path);
            let mut store =
                libmanor_history::Store::open(dir, base_open_options(git.clone(), None, None))
                    .unwrap();
            let intent = migration::prepare(&mut store, CaptureReason::Manual);
            fs::write(&version, "m_EditorVersion: 6000.0.67f1\n").unwrap();
            let b = store.capture(&project, CaptureReason::Manual).unwrap();

            // Refuse the next write lock only after B is published.
            let blocked = fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(dir.join("LOCK"))
                .unwrap();
            let warning = migration::complete(&mut store, intent, &b).unwrap();
            assert!(warning.contains("移行前の履歴を保護"));
            drop(blocked);
            let marker = dir.join("unity-migration-pending.json");
            let pending = fs::read(&marker).unwrap();
            // Even if another writer has already saved C, the pending pair is A/B.
            fs::write(project.join("Assets/avatar.mat"), "v3").unwrap();
            store.capture(&project, CaptureReason::Manual).unwrap();
            drop(store);
            let result = list_points_in_store(&root, git.clone(), dir, false).unwrap();
            assert_eq!(result.points.len(), 3);
            assert_eq!(result.points[1].point_id, b.point_id);
            assert!(result.points[2].protected);
            assert!(!result.points[1].protected);
            assert!(!marker.exists());

            // Reproduce interruption between setting protection and removing its marker.
            fs::write(&marker, pending).unwrap();
            protect_point_in_store(&root, git.clone(), dir, &a.point_id, false).unwrap();
            assert!(!marker.exists());
            let result = list_points_in_store(&root, git, dir, false).unwrap();
            assert!(!result.points[2].protected);
        }

        // Run with --features libmanor-history/test-hooks. Fault injection is
        // confined to child processes so concurrent tests cannot inherit it.
        #[test]
        #[ignore = "requires libmanor-history/test-hooks"]
        fn unity6_publication_faults() {
            use std::process::{Command, Stdio};
            const CHILD: &str = "LIBMANOR_TEST_MIGRATION_CHILD";
            let git = test_git_exe();
            let save = |base: &Path| {
                capture_project_in_root(
                    &base.join("history"),
                    None,
                    git.clone(),
                    &base.join("project"),
                    None,
                    CaptureReason::Manual,
                    false,
                    None,
                    None,
                )
                .unwrap()
            };
            if let Some(path) = std::env::var_os(CHILD) {
                let saved = save(Path::new(&path));
                assert!(saved.published && saved.post_process_pending);
                assert_eq!(saved.publish_status, "published_pending_post_process");
                assert!(saved.message.is_none());
                return;
            }

            for fault in ["index_unwritable", "receipt_fail", "done_fail", "published"] {
                let temp = tempfile::tempdir().unwrap();
                let base = temp.path();
                let root = base.join("history");
                let project = base.join("project");
                make_unity_project(&project, "12345678123456781234567812345678", "v1");
                let version = project.join("ProjectSettings/ProjectVersion.txt");
                fs::write(&version, "m_EditorVersion: 2022.3.22f1\n").unwrap();
                let a = save(base);
                let dir = Path::new(&a.store_path);
                fs::write(&version, "m_EditorVersion: 6000.0.67f1\n").unwrap();

                let mut cmd = Command::new(std::env::current_exe().unwrap());
                cmd.args([
                    "--ignored",
                    "--exact",
                    std::thread::current().name().unwrap(),
                    "--nocapture",
                ])
                .env(CHILD, base);
                if fault == "published" {
                    let log = base.join("published.log");
                    let mut child = cmd
                        .env("LIBMANOR_CRASH_STAGE", fault)
                        .stdout(Stdio::from(fs::File::create(&log).unwrap()))
                        .spawn()
                        .unwrap();
                    let started = Instant::now();
                    let reached = loop {
                        if fs::read_to_string(&log)
                            .unwrap_or_default()
                            .lines()
                            .any(|l| l == "published")
                        {
                            break true;
                        }
                        if child.try_wait().unwrap().is_some()
                            || started.elapsed() > Duration::from_secs(90)
                        {
                            break false;
                        }
                        std::thread::sleep(Duration::from_millis(50));
                    };
                    let _ = child.kill();
                    child.wait().unwrap();
                    assert!(reached, "child did not reach the post-publish boundary");
                } else {
                    assert!(
                        cmd.env("LIBMANOR_INJECT", fault)
                            .status()
                            .unwrap()
                            .success(),
                        "{fault}"
                    );
                }
                // Restart. For a crash, go straight to C without opening a list first.
                if fault != "published" {
                    let recovered = list_points_in_store(&root, git.clone(), dir, false).unwrap();
                    assert_eq!(recovered.points.len(), 2);
                    assert!(recovered.points[1].protected);
                }
                fs::write(project.join("Assets/avatar.mat"), "v3").unwrap();
                let c = save(base);
                assert!(c.published && c.message.is_none());
                let report = list_points_in_store(&root, git.clone(), dir, false).unwrap();
                assert!(report.protection_warning.is_none());
                assert_eq!(report.points.len(), 3, "{fault}");
                assert_eq!(report.points[2].point_id, a.point_id);
                assert!(report.points[2].protected, "{fault}");
                assert!(!report.points[1].protected);
                protect_point_in_store(&root, git.clone(), dir, &a.point_id, false).unwrap();
                let again = list_points_in_store(&root, git.clone(), dir, false).unwrap();
                assert!(!again.points[2].protected);
            }
        }

        #[test]
        fn unity6_migration_protects_the_previous_checkpoint_and_preserves_asset_edits() {
            let git = test_git_exe();
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path().join("history");
            let project = tmp.path().join("UnityMigration");
            make_unity_project(&project, "12345678123456781234567812345678", "v1");
            let capture = |version: &str, reason| {
                fs::write(
                    project.join("ProjectSettings/ProjectVersion.txt"),
                    format!("m_EditorVersion: {version}\n"),
                )
                .unwrap();
                capture_project_in_root(
                    &root,
                    None,
                    git.clone(),
                    &project,
                    None,
                    reason,
                    false,
                    None,
                    None,
                )
                .unwrap()
            };
            let first = capture("2022.3.20f1", CaptureReason::Manual);
            let previous = capture("2022.3.22f1", CaptureReason::Manual);
            let dir = Path::new(&previous.store_path);
            let diff = |from: &str, to: &str| {
                diff_points_in_store(&root, git.clone(), dir, from, to).unwrap()
            };
            assert!(
                diff(&first.point_id, &previous.point_id)
                    .migration
                    .is_none()
            );
            fs::write(project.join("Assets/avatar.mat"), "v2").unwrap();
            // An intermediate working backup is separate from the durable timeline.
            capture("6000.0.67f1", CaptureReason::WorkingBackup);
            let migrated = capture("6000.0.67f1", CaptureReason::OnExit);
            assert!(migrated.published && migrated.message.is_none());
            let reply = diff(&previous.point_id, &migrated.point_id);
            let migration = reply.migration.unwrap();
            assert_eq!((migration.asset_files, migration.settings_files), (1, 1));
            assert!(reply.highlights.iter().any(|s| s.contains("avatar")));
            assert!(
                diff(&migrated.point_id, &previous.point_id)
                    .migration
                    .is_none()
            );
            let points = list_points_in_store(&root, git.clone(), dir, false)
                .unwrap()
                .points;
            let protected: Vec<_> = points
                .iter()
                .filter(|p| p.protected)
                .map(|p| p.point_id.as_str())
                .collect();
            assert_eq!(protected, [previous.point_id.as_str()]);

            // Viewing an old migration must never undo an explicit unprotect.
            protect_point_in_store(&root, git.clone(), dir, &previous.point_id, false).unwrap();
            assert!(
                diff(&previous.point_id, &migrated.point_id)
                    .migration
                    .is_some()
            );
            assert!(
                list_points_in_store(&root, git, dir, false)
                    .unwrap()
                    .points
                    .iter()
                    .all(|p| !p.protected)
            );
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
                trial_automatic: false,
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
        fn local_history_default_root_applies_only_to_new_projects() {
            let tmp = tempfile::tempdir().unwrap();
            let data = tmp.path().join("appdata");
            let standard = data.join(HISTORY_SUBDIR);
            let chosen = tmp.path().join("履歴");
            let project = tmp.path().join("Avatar");
            fs::create_dir(&chosen).unwrap();
            make_unity_project(&project, "aaaaaaaa11111111aaaaaaaa11111111", "mat: v1");
            let db = db::open_memory().unwrap();
            let read = |custom| initial_history_root(custom, db::setting(&db, DEFAULT_ROOT_KEY)?);
            let save = |root: &Path| {
                let value = validate_default_root(root.to_str().unwrap()).unwrap();
                db::update_settings(
                    &db,
                    &crate::model::SettingsPatch {
                        local_history_default_root: Some(value),
                        ..Default::default()
                    },
                )
                .unwrap()
            };
            assert_eq!(read(None).unwrap(), None);
            assert_eq!(
                save(&chosen).local_history_default_root,
                chosen.to_str().unwrap()
            );
            db::update_settings(&db, &Default::default()).unwrap();
            assert_eq!(read(None).unwrap().as_ref(), Some(&chosen));
            assert_eq!(read(standard.to_str()).unwrap().as_ref(), Some(&standard));
            let git = test_git_exe();
            let root = read(None).unwrap();
            let preview =
                preview_init_for_project(&git, &[], &standard, &project, root.as_deref(), None)
                    .unwrap();
            assert_eq!(Path::new(&preview.history_root), chosen);
            let started = start_project_in_root(
                &Mutex::new(()),
                &data,
                &standard,
                &[],
                git.clone(),
                &project,
                None,
                root.as_deref(),
                "new",
                None,
                None,
                None,
                None,
            )
            .unwrap();
            let store = PathBuf::from(started.project.store_path.unwrap());
            assert_eq!(store.parent(), Some(chosen.as_path()));
            assert!(validate_default_root(store.to_str().unwrap()).is_err());
            save(Path::new(""));
            assert_eq!(read(None).unwrap(), None);
            let record = ProjectRegistry::load(&data).unwrap().projects.remove(0);
            assert_eq!(record.custom_history_root.as_deref(), chosen.to_str());
            assert!(store.join("store.json").is_file());
            assert_eq!(
                list_stores_in_roots(&[standard, chosen], git)
                    .unwrap()
                    .stores
                    .len(),
                1
            );
        }

        #[test]
        fn local_history_default_root_rejects_unavailable_and_unsafe_paths() {
            let tmp = tempfile::tempdir().unwrap();
            let project = tmp.path().join("Avatar");
            make_unity_project(&project, "aaaaaaaa11111111aaaaaaaa11111111", "mat: v1");
            for invalid in [
                PathBuf::from("relative"),
                tmp.path().join("missing"),
                project.join(".."),
                project.join("Assets"),
                project.join("ProjectSettings/ProjectVersion.txt"),
            ] {
                assert!(validate_default_root(invalid.to_str().unwrap()).is_err());
            }
            let missing = tmp.path().join("unplugged").to_string_lossy().into_owned();
            assert!(initial_history_root(None, Some(missing.clone())).is_err());
            assert_eq!(
                initial_history_root(tmp.path().to_str(), Some(missing))
                    .unwrap()
                    .as_deref(),
                Some(tmp.path()),
            );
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
                    trial_automatic: false,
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
                preview_init_for_project(&git, roots, &root, &project, None, None).unwrap();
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

        #[test]
        fn local_history_visual_catalog_reconcile_and_file_diff_integration() {
            let git_exe = test_git_exe();
            let tmp = tempfile::tempdir().unwrap();
            let proj = tmp.path().join("VisualProj");
            let history_root = tmp.path().join("history");
            fs::create_dir_all(proj.join("Assets/Materials")).unwrap();
            fs::create_dir_all(proj.join("Packages")).unwrap();
            fs::create_dir_all(proj.join("ProjectSettings")).unwrap();
            fs::write(proj.join("Packages/manifest.json"), "{}").unwrap();
            fs::write(
                proj.join("ProjectSettings/ProjectVersion.txt"),
                "m_EditorVersion: 2022.3.22f1\n",
            )
            .unwrap();

            let mat_v1 = "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!21 &2100000\nMaterial:\n  m_Name: HairMat\n  m_Shader: {fileID: 46, guid: 0000000000000000f000000000000000, type: 0}\n  m_SavedProperties:\n    m_Colors:\n    - _Color: {r: 0.2, g: 0.4, b: 0.8, a: 1}\n    m_Floats:\n    - _Glossiness: 0.25\n";
            fs::write(proj.join("Assets/Materials/Hair.mat"), mat_v1).unwrap();

            let cap1 = capture_project_with_store(
                &history_root,
                None,
                None,
                git_exe.clone(),
                &proj,
                Some("VisualProj"),
                CaptureReason::Initial,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            assert!(cap1.published);
            assert!(!cap1.content_id.is_empty());

            let mat_v2 = "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!21 &2100000\nMaterial:\n  m_Name: HairMat\n  m_Shader: {fileID: 46, guid: 0000000000000000f000000000000000, type: 0}\n  m_SavedProperties:\n    m_Colors:\n    - _Color: {r: 0.9, g: 0.1, b: 0.2, a: 1}\n    m_Floats:\n    - _Glossiness: 0.75\n";
            fs::write(proj.join("Assets/Materials/Hair.mat"), mat_v2).unwrap();

            let store_path = PathBuf::from(&cap1.store_path);
            let cap2 = capture_project_with_store(
                &history_root,
                Some(&store_path),
                None,
                git_exe.clone(),
                &proj,
                Some("VisualProj"),
                CaptureReason::Manual,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            assert!(cap2.published);
            assert_ne!(cap1.content_id, cap2.content_id);

            let store = libmanor_history::Store::open(
                &store_path,
                base_open_options(git_exe.clone(), None, None),
            )
            .unwrap();
            let (live, dead, gens) = read_catalog_for_visuals(&store).unwrap();
            assert_eq!(live.len(), 2);
            assert!(dead.is_empty());
            assert_eq!(gens.len(), 2);

            let cache = file_diff_cache::Cache::default();
            let file_diff =
                build_file_structured_diff(&store, &cache, &live, &cap1.point_id, &cap2.point_id)
                    .unwrap();
            assert_eq!(file_diff.materials.len(), 1);
            assert_eq!(file_diff.materials[0].display_name, "HairMat");
            assert_eq!(file_diff.materials[0].color_changes.len(), 1);
            assert_eq!(file_diff.materials[0].number_changes.len(), 1);

            let view_diff = map_structured_diff_view(file_diff);
            let val = serde_json::to_value(&view_diff).unwrap();
            assert_eq!(
                val["materials"][0]["materialPath"],
                "Assets/Materials/Hair.mat"
            );
            assert_eq!(val["materials"][0]["colorChanges"][0]["property"], "_Color");
            assert_eq!(
                val["materials"][0]["floatChanges"][0]["property"],
                "_Glossiness"
            );

            // Logical delete exposes dead_points() -> read_catalog_for_visuals tracks deleted point cleanly
            drop(store);
            logical_delete_point_in_roots(
                &[history_root.clone()],
                git_exe.clone(),
                &store_path,
                &cap2.point_id,
            )
            .unwrap();
            let store_after =
                libmanor_history::Store::open(&store_path, base_open_options(git_exe, None, None))
                    .unwrap();
            let (live2, dead2, _) = read_catalog_for_visuals(&store_after).unwrap();
            assert_eq!(live2.len(), 1);
            assert_eq!(dead2.len(), 1);
            assert_eq!(dead2[0].point_id, cap2.point_id);
            assert_eq!(dead2[0].content_id, cap2.content_id);
            assert!(!dead2[0].expired);
            assert!(
                build_file_structured_diff(
                    &store_after,
                    &cache,
                    &live2,
                    &cap1.point_id,
                    &cap2.point_id,
                )
                .is_err()
            );
        }

        fn make_test_png(width: u32, height: u32, rgba: [u8; 4]) -> Vec<u8> {
            use image::{DynamicImage, ImageBuffer, ImageFormat, Rgba};
            use std::io::Cursor;
            let img = ImageBuffer::from_fn(width, height, |x, y| {
                Rgba([
                    rgba[0].wrapping_add((x % 31) as u8),
                    rgba[1].wrapping_add((y % 31) as u8),
                    rgba[2],
                    rgba[3],
                ])
            });
            let mut out = Cursor::new(Vec::new());
            DynamicImage::ImageRgba8(img)
                .write_to(&mut out, ImageFormat::Png)
                .unwrap();
            out.into_inner()
        }

        #[test]
        fn local_history_visual_set_star_atomic_promotion_failure_keeps_starred_unchanged() {
            use crate::local_history_visuals::{self as visuals, AutoCaptureInput, BindingBasis};
            use std::collections::BTreeMap;

            let tmp = tempfile::tempdir().unwrap();
            let data_dir = tmp.path().join("data");
            let history_root = data_dir.join("local-history");
            let project = tmp.path().join("StarAtomicityProj");
            let git_exe = test_git_exe();
            make_unity_project(&project, "aabbccdd11223344aabbccdd11223344", "mat: v1");

            let started = start_project_in_root(
                &Mutex::new(()),
                &data_dir,
                &history_root,
                std::slice::from_ref(&history_root),
                git_exe.clone(),
                &project,
                Some("StarTest"),
                None,
                "new",
                None,
                None,
                None,
                None,
            )
            .unwrap();
            let store_path = PathBuf::from(started.project.store_path.as_ref().unwrap());
            fs::write(project.join("Assets/avatar.mat"), b"mat: v2-working").unwrap();
            let wb = capture_project_with_store(
                &history_root,
                Some(&store_path),
                Some(&data_dir),
                git_exe.clone(),
                &project,
                Some("StarTest"),
                CaptureReason::WorkingBackup,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            assert!(wb.published);

            let cache_root = visuals::display_cache_root(&data_dir);
            let store_id = store_id_for_validated(&store_path).unwrap();
            let png = make_test_png(64, 64, [40, 80, 160, 255]);

            let make_cap = |basis: BindingBasis, pid: Option<&str>, cid: Option<&str>| {
                visuals::record_auto_capture(
                    &store_path,
                    &cache_root,
                    &store_id,
                    AutoCaptureInput {
                        avatar_id: "av_star".into(),
                        display_name: Some("StarAvatar".into()),
                        source_scene: None,
                        object_id: None,
                        binding_basis: basis,
                        point_id: pid.map(str::to_string),
                        content_id: cid.map(str::to_string),
                        op_id: None,
                        captured_at: Some("2026-12-23T00:00:00Z".into()),
                        full_body_bytes: Some(png.clone()),
                        face_closeup_bytes: None,
                        framing_anchor: None,
                        capture_spec_version: Some(1),
                        overflow_detected: false,
                        eval_mode: Some(visuals::VisualEvalMode::SavedAssets),
                        capture_duration_ms: Some(50),
                        unity_version: None,
                        color_space: None,
                        plugin_versions: BTreeMap::new(),
                        material_snapshot: None,
                        note: None,
                    },
                )
                .unwrap()
            };

            let rec_initial = make_cap(
                BindingBasis::ExactCapture,
                Some(&started.capture.point_id),
                Some(&started.capture.content_id),
            );
            let rec_visual_only = make_cap(BindingBasis::VisualOnly, None, None);
            let rec_mismatch = make_cap(
                BindingBasis::ExactCapture,
                Some(&wb.point_id),
                Some("deadbeef_wrong_content_id"),
            );
            let rec_wb = make_cap(
                BindingBasis::ExactCapture,
                Some(&wb.point_id),
                Some(&wb.content_id),
            );

            // 1. Promoting a non-working_backup point MUST fail AND keep starred == false!
            assert!(
                set_visual_star_and_maybe_promote(
                    &store_path,
                    &data_dir,
                    None,
                    git_exe.clone(),
                    &rec_initial.visual_id,
                    true,
                    Some(true),
                    Some("should not persist".into()),
                    None,
                )
                .is_err()
            );
            let after_init =
                visuals::load_visual_record(&store_path, &rec_initial.visual_id).unwrap();
            assert!(!after_init.starred);
            assert_eq!(after_init.note, None);

            // 2. Promoting a visual_only record MUST fail AND keep starred == false!
            assert!(
                set_visual_star_and_maybe_promote(
                    &store_path,
                    &data_dir,
                    None,
                    git_exe.clone(),
                    &rec_visual_only.visual_id,
                    true,
                    Some(true),
                    Some("nope".into()),
                    None,
                )
                .is_err()
            );
            assert!(
                !visuals::load_visual_record(&store_path, &rec_visual_only.visual_id)
                    .unwrap()
                    .starred
            );

            // 3. Promoting a working_backup record with mismatched content_id MUST fail AND keep starred == false!
            assert!(
                set_visual_star_and_maybe_promote(
                    &store_path,
                    &data_dir,
                    None,
                    git_exe.clone(),
                    &rec_mismatch.visual_id,
                    true,
                    Some(true),
                    Some("mismatch".into()),
                    None,
                )
                .is_err()
            );
            assert!(
                !visuals::load_visual_record(&store_path, &rec_mismatch.visual_id)
                    .unwrap()
                    .starred
            );

            // 4. Valid working_backup promotion succeeds atomically -> promotes first, then stars!
            let reg_lock = Mutex::new(());
            let promoted = set_visual_star_and_maybe_promote(
                &store_path,
                &data_dir,
                Some(&reg_lock),
                git_exe.clone(),
                &rec_wb.visual_id,
                true,
                Some(true),
                Some("昇格メモ".into()),
                None,
            )
            .unwrap();
            assert!(promoted.starred);
            assert_eq!(promoted.note.as_deref(), Some("昇格メモ"));
            assert_eq!(
                promoted.restore_state,
                visuals::VisualRestoreState::Restorable
            );
            assert_eq!(promoted.reason.as_deref(), Some("saved_backup"));
        }

        #[test]
        fn local_history_visual_capture_content_id_mandatory_and_unchanged_reuse() {
            use crate::local_history_visuals::{self as visuals, AutoCaptureInput, BindingBasis};
            use std::collections::BTreeMap;

            let tmp = tempfile::tempdir().unwrap();
            let history_root = tmp.path().join("history");
            let cache_root = tmp.path().join("cache");
            let project = tmp.path().join("BindingProj");
            let git_exe = test_git_exe();
            make_unity_project(&project, "12345678123456781234567812345678", "mat: same");

            let cap1 = capture_project_with_store(
                &history_root,
                None,
                None,
                git_exe.clone(),
                &project,
                Some("BindTest"),
                CaptureReason::BeforeImport,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            let store_path = PathBuf::from(&cap1.store_path);
            let cap2 = capture_project_with_store(
                &history_root,
                Some(&store_path),
                None,
                git_exe.clone(),
                &project,
                Some("BindTest"),
                CaptureReason::OnExit,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            assert_ne!(cap1.point_id, cap2.point_id);
            assert_eq!(cap1.content_id, cap2.content_id);

            let store =
                libmanor_history::Store::open(&store_path, base_open_options(git_exe, None, None))
                    .unwrap();

            // P0-1: missing / empty / mismatched content_id MUST downgrade to VisualOnly!
            assert_eq!(
                resolve_visual_capture_binding(&store, Some(&cap1.point_id), None, None).unwrap(),
                (BindingBasis::VisualOnly, None, None)
            );
            assert_eq!(
                resolve_visual_capture_binding(&store, Some(&cap1.point_id), Some("   "), None)
                    .unwrap(),
                (BindingBasis::VisualOnly, None, None)
            );
            assert_eq!(
                resolve_visual_capture_binding(
                    &store,
                    Some(&cap1.point_id),
                    Some("wrong_content"),
                    None,
                )
                .unwrap(),
                (BindingBasis::VisualOnly, None, None)
            );
            assert_eq!(
                resolve_visual_capture_binding(
                    &store,
                    Some("nonexistent_point"),
                    Some(&cap1.content_id),
                    None,
                )
                .unwrap(),
                (BindingBasis::VisualOnly, None, None)
            );

            // Exact match binds ExactCapture / VerifiedUnchanged
            assert_eq!(
                resolve_visual_capture_binding(
                    &store,
                    Some(&cap1.point_id),
                    Some(&cap1.content_id),
                    Some("manual"),
                )
                .unwrap(),
                (
                    BindingBasis::ExactCapture,
                    Some(cap1.point_id.clone()),
                    Some(cap1.content_id.clone()),
                )
            );
            assert_eq!(
                resolve_visual_capture_binding(
                    &store,
                    Some(&cap2.point_id),
                    Some(&cap2.content_id),
                    Some("verified_unchanged"),
                )
                .unwrap(),
                (
                    BindingBasis::VerifiedUnchanged,
                    Some(cap2.point_id.clone()),
                    Some(cap2.content_id.clone()),
                )
            );

            // P1-7 pre-validation accepts valid PNG and rejects corrupt data outside the lock
            let png = make_test_png(64, 96, [90, 120, 200, 255]);
            assert!(prevalidate_auto_capture_image(&png).is_ok());
            assert!(prevalidate_auto_capture_image(b"not-a-valid-image").is_err());

            // Record initial ExactCapture, then reuse seamlessly for cap2 with identical content_id
            let store_id = store.store_id().to_string();
            let rec1 = visuals::record_auto_capture(
                &store_path,
                &cache_root,
                &store_id,
                AutoCaptureInput {
                    avatar_id: "av_reuse".into(),
                    display_name: Some("ReuseAvatar".into()),
                    source_scene: None,
                    object_id: None,
                    binding_basis: BindingBasis::ExactCapture,
                    point_id: Some(cap1.point_id.clone()),
                    content_id: Some(cap1.content_id.clone()),
                    op_id: Some(cap1.op_id.clone()),
                    captured_at: Some("2026-12-23T00:01:00Z".into()),
                    full_body_bytes: Some(png),
                    face_closeup_bytes: None,
                    framing_anchor: None,
                    capture_spec_version: Some(1),
                    overflow_detected: false,
                    eval_mode: Some(visuals::VisualEvalMode::SavedAssets),
                    capture_duration_ms: Some(45),
                    unity_version: None,
                    color_space: None,
                    plugin_versions: BTreeMap::new(),
                    material_snapshot: None,
                    note: None,
                },
            )
            .unwrap();

            let matched =
                find_verified_auto_capture_with_content(&store_path, "av_reuse", &cap2.content_id)
                    .unwrap();
            assert_eq!(matched.as_deref(), Some(rec1.visual_id.as_str()));

            let rec2 = visuals::bind_unchanged_visual_to_point(
                &store_path,
                "av_reuse",
                matched.as_deref(),
                &cap2.point_id,
                &cap2.content_id,
                Some(cap2.op_id.clone()),
                Some("2026-12-23T00:02:00Z".into()),
                None,
            )
            .unwrap();
            assert_eq!(rec2.binding_basis, BindingBasis::VerifiedUnchanged);
            assert_eq!(rec2.point_id.as_deref(), Some(cap2.point_id.as_str()));
            assert_eq!(
                rec2.full_body.as_ref().unwrap().sha256,
                rec1.full_body.as_ref().unwrap().sha256
            );
        }

        #[test]
        fn local_history_visual_uncaptured_points_and_verified_status_honesty() {
            use crate::local_history_visuals::{
                self as visuals, AutoCaptureInput, BindingBasis, VisualRestoreState,
            };
            use std::collections::BTreeMap;

            let tmp = tempfile::tempdir().unwrap();
            let history_root = tmp.path().join("history");
            let cache_root = tmp.path().join("cache");
            let project = tmp.path().join("UncapturedProj");
            let git_exe = test_git_exe();
            make_unity_project(&project, "55556666777788885555666677778888", "mat: v1");

            let cap1 = capture_project_with_store(
                &history_root,
                None,
                None,
                git_exe.clone(),
                &project,
                Some("UncapTest"),
                CaptureReason::Initial,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            let store_path = PathBuf::from(&cap1.store_path);
            fs::write(project.join("Assets/avatar.mat"), b"mat: v2").unwrap();
            let cap2 = capture_project_with_store(
                &history_root,
                Some(&store_path),
                None,
                git_exe.clone(),
                &project,
                Some("UncapTest"),
                CaptureReason::Manual,
                None,
                None,
                None,
                None,
            )
            .unwrap();

            let store = libmanor_history::Store::open(
                &store_path,
                base_open_options(git_exe.clone(), None, None),
            )
            .unwrap();
            let store_id = store.store_id().to_string();
            let png = make_test_png(64, 64, [20, 140, 80, 255]);
            // Capture visual ONLY for cap1, leaving cap2 uncaptured!
            let _rec1 = visuals::record_auto_capture(
                &store_path,
                &cache_root,
                &store_id,
                AutoCaptureInput {
                    avatar_id: "av_1".into(),
                    display_name: Some("Manuka".into()),
                    source_scene: None,
                    object_id: None,
                    binding_basis: BindingBasis::ExactCapture,
                    point_id: Some(cap1.point_id.clone()),
                    content_id: Some(cap1.content_id.clone()),
                    op_id: Some(cap1.op_id.clone()),
                    captured_at: Some("2026-12-23T00:01:00Z".into()),
                    full_body_bytes: Some(png),
                    face_closeup_bytes: None,
                    framing_anchor: None,
                    capture_spec_version: Some(1),
                    overflow_detected: false,
                    eval_mode: Some(visuals::VisualEvalMode::SavedAssets),
                    capture_duration_ms: Some(40),
                    unity_version: None,
                    color_space: None,
                    plugin_versions: BTreeMap::new(),
                    material_snapshot: None,
                    note: None,
                },
            )
            .unwrap();

            // Before verification: both points MUST report "unverified"
            let state = LocalHistoryState::default();
            let snap0 = state.verified_statuses_snapshot(&store_path);
            let (live0, _, _) = read_catalog_for_visuals_with_cache(&store, Some(&snap0)).unwrap();
            assert!(live0.iter().all(|p| p.status == "unverified"));

            // Verify only cap1 -> cap1 becomes "verified", cap2 stays "unverified"
            let d1 = describe_point_in_roots(
                std::slice::from_ref(&history_root),
                git_exe,
                &store_path,
                &cap1.point_id,
            )
            .unwrap();
            assert_eq!(d1.status, "verified");
            state.record_verified_point(&store_path, &d1);
            // Insert a stale mismatched content_id entry for cap2 -> MUST stay "unverified"!
            unpoisoned(&state.verified_statuses).insert(
                (
                    path_norm_key(&store_path.to_string_lossy()),
                    cap2.point_id.clone(),
                ),
                ("stale_wrong_cid".into(), "verified".into()),
            );

            let snap1 = state.verified_statuses_snapshot(&store_path);
            let (live1, dead1, extra1) =
                read_catalog_for_visuals_with_cache(&store, Some(&snap1)).unwrap();
            let live_gens: HashMap<String, u64> = extra1
                .iter()
                .map(|(k, v)| (k.clone(), v.generation))
                .collect();
            let raw_tl = visuals::list_visual_timeline(
                &store_path,
                &cache_root,
                &store_id,
                &live1,
                &dead1,
                None,
                None,
            )
            .unwrap();
            let items: Vec<VisualTimelineItemView> = raw_tl
                .items
                .into_iter()
                .map(|it| map_timeline_item_view(it, &live_gens))
                .collect();
            assert_eq!(items.len(), 1);
            assert_eq!(items[0].point_status.as_deref(), Some("verified"));

            let uncaptured =
                build_uncaptured_timeline_items(&live1, &extra1, &items, Some("av_1"), "av_1");
            assert_eq!(uncaptured.len(), 1);
            let u = &uncaptured[0];
            assert_eq!(u.visual_id, format!("uncaptured_{}", cap2.point_id));
            assert!(u.uncaptured_point);
            assert_eq!(
                u.missing_reason.as_deref(),
                Some("撮影未実施（撮影失敗・Unity 非起動など）")
            );
            assert_eq!(u.point_id.as_deref(), Some(cap2.point_id.as_str()));
            assert_eq!(u.content_id.as_deref(), Some(cap2.content_id.as_str()));
            assert_eq!(u.restore_state, VisualRestoreState::Restorable);
            assert_eq!(u.point_status.as_deref(), Some("unverified"));
            assert!(matches_timeline_filter_str(u, Some("all")));
            assert!(matches_timeline_filter_str(u, Some("restorable")));
            assert!(!matches_timeline_filter_str(u, Some("manual_photo")));
        }

        #[test]
        fn local_history_visual_storage_is_strictly_read_only_and_folder_usage_excludes_visuals() {
            use crate::local_history_visuals::{self as visuals, AutoCaptureInput, BindingBasis};
            use std::collections::BTreeMap;

            let tmp = tempfile::tempdir().unwrap();
            let history_root = tmp.path().join("history");
            let cache_root = tmp.path().join("cache");
            let project = tmp.path().join("StorageProj");
            let git_exe = test_git_exe();
            make_unity_project(&project, "99887766554433221100aabbccddeeff", "mat: s1");

            let cap = capture_project_with_store(
                &history_root,
                None,
                None,
                git_exe.clone(),
                &project,
                Some("StorageTest"),
                CaptureReason::Initial,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            let store_path = PathBuf::from(&cap.store_path);
            let before_usage = folder_usage(&store_path).unwrap();

            let store =
                libmanor_history::Store::open(&store_path, base_open_options(git_exe, None, None))
                    .unwrap();
            let store_id = store.store_id().to_string();
            let png = make_test_png(512, 768, [120, 60, 180, 255]);
            let rec = visuals::record_auto_capture(
                &store_path,
                &cache_root,
                &store_id,
                AutoCaptureInput {
                    avatar_id: "av_store".into(),
                    display_name: Some("StoreAvatar".into()),
                    source_scene: None,
                    object_id: None,
                    binding_basis: BindingBasis::ExactCapture,
                    point_id: Some(cap.point_id.clone()),
                    content_id: Some(cap.content_id.clone()),
                    op_id: Some(cap.op_id.clone()),
                    captured_at: Some("2026-12-23T00:05:00Z".into()),
                    full_body_bytes: Some(png),
                    face_closeup_bytes: None,
                    framing_anchor: None,
                    capture_spec_version: Some(1),
                    overflow_detected: false,
                    eval_mode: Some(visuals::VisualEvalMode::SavedAssets),
                    capture_duration_ms: Some(30),
                    unity_version: None,
                    color_space: None,
                    plugin_versions: BTreeMap::new(),
                    material_snapshot: None,
                    note: None,
                },
            )
            .unwrap();

            // P1-8: folder_usage MUST completely exclude visuals/ so restore-point size is unchanged!
            let after_usage = folder_usage(&store_path).unwrap();
            assert_eq!(after_usage, before_usage);

            // Clear all caches and verify build_storage_view is strictly read-only (regenerates nothing!)
            let _ = visuals::clear_visual_caches(&store_path, &cache_root, &store_id).unwrap();
            let thumbs_dir = store_path.join("visuals").join("thumbs");
            let mirror_dir = cache_root.join(&store_id);
            let _ = fs::remove_dir_all(&thumbs_dir);
            let _ = fs::remove_dir_all(&mirror_dir);
            assert!(!thumbs_dir.exists());
            assert!(!mirror_dir.exists());

            let (live, dead, _) = read_catalog_for_visuals_with_cache(&store, None).unwrap();
            let body_bytes = history_body_bytes_excluding_visuals(&store_path).unwrap();
            let storage = build_storage_view(
                &store_path,
                &cache_root,
                &store_id,
                body_bytes,
                &live,
                &dead,
            )
            .unwrap();
            assert_eq!(storage.record_count, 1);
            assert_eq!(storage.auto_capture_count, 1);
            assert!(storage.auto_capture_bytes > 0);
            assert_eq!(storage.cache_bytes, 0);
            assert!(
                !thumbs_dir.exists(),
                "storage breakdown must NOT regenerate thumbs"
            );
            assert!(
                !mirror_dir.exists(),
                "storage breakdown must NOT create display mirror cache"
            );

            // P1-5: ensure_visual_full_cache populates full-res mirror on demand!
            let full_paths = visuals::ensure_visual_full_cache(
                &store_path,
                &cache_root,
                &store_id,
                &rec.visual_id,
            )
            .unwrap();
            assert!(full_paths.full_body_path.is_some());
            assert!(Path::new(full_paths.full_body_path.as_ref().unwrap()).is_file());
        }

        #[test]
        fn local_history_visual_l07_move_store_copy_verify_switch_cleanup_and_rejects_reparse() {
            use crate::local_history_visuals::{self as visuals, AutoCaptureInput, BindingBasis};
            use std::collections::BTreeMap;

            let tmp = tempfile::tempdir().unwrap();
            let data_dir = tmp.path().join("appdata");
            let orig_root = data_dir.join("local-history");
            let target_root = tmp.path().join("moved-history-root");
            let project = tmp.path().join("MoveProj");
            let git_exe = test_git_exe();
            let reg_lock = Mutex::new(());
            make_unity_project(&project, "abcdabcd111122223333444455556666", "mat: move-v1");

            let started = start_project_in_root(
                &reg_lock,
                &data_dir,
                &orig_root,
                std::slice::from_ref(&orig_root),
                git_exe.clone(),
                &project,
                Some("MoveAvatar"),
                None,
                "new",
                None,
                None,
                None,
                None,
            )
            .unwrap();
            let old_store = PathBuf::from(started.project.store_path.as_ref().unwrap());
            fs::write(project.join("Assets/avatar.mat"), b"mat: move-v2").unwrap();
            let cap2 = capture_project_with_store(
                &orig_root,
                Some(&old_store),
                Some(&data_dir),
                git_exe.clone(),
                &project,
                Some("MoveAvatar"),
                CaptureReason::Manual,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            assert!(cap2.published);

            // Add a visual capture with both full_body and face_closeup blobs!
            let cache_root = visuals::display_cache_root(&data_dir);
            let store_id = store_id_for_validated(&old_store).unwrap();
            let vis_rec = visuals::record_auto_capture(
                &old_store,
                &cache_root,
                &store_id,
                AutoCaptureInput {
                    avatar_id: "av_move".into(),
                    display_name: Some("MoveAvatar".into()),
                    source_scene: None,
                    object_id: None,
                    binding_basis: BindingBasis::ExactCapture,
                    point_id: Some(cap2.point_id.clone()),
                    content_id: Some(cap2.content_id.clone()),
                    op_id: Some(cap2.op_id.clone()),
                    captured_at: Some("2026-12-23T00:10:00Z".into()),
                    full_body_bytes: Some(make_test_png(128, 192, [30, 90, 150, 255])),
                    face_closeup_bytes: Some(make_test_png(128, 128, [200, 130, 110, 255])),
                    framing_anchor: None,
                    capture_spec_version: Some(1),
                    overflow_detected: false,
                    eval_mode: Some(visuals::VisualEvalMode::SavedAssets),
                    capture_duration_ms: Some(60),
                    unity_version: None,
                    color_space: None,
                    plugin_versions: BTreeMap::new(),
                    material_snapshot: Some(json!({ "meshes": [] })),
                    note: None,
                },
            )
            .unwrap();

            // 1. Refuse same parent, inside store, and inside project workspace
            assert!(
                move_store_in_roots(
                    &reg_lock,
                    &data_dir,
                    std::slice::from_ref(&orig_root),
                    git_exe.clone(),
                    &old_store,
                    &orig_root,
                )
                .is_err()
            );
            assert!(
                move_store_in_roots(
                    &reg_lock,
                    &data_dir,
                    std::slice::from_ref(&orig_root),
                    git_exe.clone(),
                    &old_store,
                    &old_store.join("nested"),
                )
                .is_err()
            );
            assert!(
                move_store_in_roots(
                    &reg_lock,
                    &data_dir,
                    std::slice::from_ref(&orig_root),
                    git_exe.clone(),
                    &old_store,
                    &project.join("InsideProject"),
                )
                .is_err()
            );

            // 2. Refuse Windows junction (reparse point) as new_parent_dir!
            let real_dir = tmp.path().join("real-target");
            let junction_dir = tmp.path().join("junction-target");
            fs::create_dir_all(&real_dir).unwrap();
            let mklink_status = std::process::Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &junction_dir.to_string_lossy(),
                    &real_dir.to_string_lossy(),
                ])
                .status()
                .unwrap();
            assert!(
                mklink_status.success(),
                "mklink /J must succeed in temp dir"
            );
            assert!(
                move_store_in_roots(
                    &reg_lock,
                    &data_dir,
                    std::slice::from_ref(&orig_root),
                    git_exe.clone(),
                    &old_store,
                    &junction_dir,
                )
                .is_err()
            );
            let _ = fs::remove_dir(&junction_dir);

            // 3. Refuse move while an incomplete export exists!
            let exp_dest = tmp.path().join("incomplete-export-dest");
            let (_, plan) = plan_export_in_roots(
                std::slice::from_ref(&orig_root),
                git_exe.clone(),
                &old_store,
                &cap2.point_id,
                &exp_dest,
                None,
            )
            .unwrap();
            let exp_id = plan.export_id.clone();
            let _ = export_confirmed_plan_in_roots(
                std::slice::from_ref(&orig_root),
                git_exe.clone(),
                plan,
                Some(Arc::new(AtomicBool::new(true))),
                None,
            );
            assert!(
                move_store_in_roots(
                    &reg_lock,
                    &data_dir,
                    std::slice::from_ref(&orig_root),
                    git_exe.clone(),
                    &old_store,
                    &target_root,
                )
                .is_err()
            );
            cancel_export_in_roots(
                std::slice::from_ref(&orig_root),
                git_exe.clone(),
                &old_store,
                &exp_id,
            )
            .unwrap();

            // 4. Execute safe L07 move: copy -> verify all points & visual blobs -> atomic switch -> cleanup old!
            let (moved, verified_pts) = move_store_in_roots(
                &reg_lock,
                &data_dir,
                std::slice::from_ref(&orig_root),
                git_exe.clone(),
                &old_store,
                &target_root,
            )
            .unwrap();
            assert_eq!(moved.verified_points, 2);
            assert_eq!(verified_pts.len(), 2);
            assert!(verified_pts.iter().all(|p| p.status == "verified"));
            assert_eq!(moved.verified_visual_blobs, 2);
            assert_eq!(moved.warning, None);

            let new_store = PathBuf::from(&moved.new_store_path);
            assert!(new_store.is_dir());
            assert!(
                !old_store.exists(),
                "old store must be cleanly removed after verified switch"
            );

            // Registry and hint roots point atomically to new store with updated store_binding!
            let reg = ProjectRegistry::load(&data_dir).unwrap();
            let rec = reg
                .projects
                .iter()
                .find(|p| p.tracking_id == started.project.tracking_id)
                .unwrap();
            assert_eq!(
                path_norm_key(rec.store_path.as_deref().unwrap()),
                path_norm_key(&moved.new_store_path)
            );
            assert_eq!(
                path_norm_key(rec.custom_history_root.as_deref().unwrap()),
                path_norm_key(&target_root.to_string_lossy())
            );
            assert!(check_capture_target(rec, &project).is_ok());
            assert!(
                read_hint_roots(&data_dir)
                    .iter()
                    .any(|r| path_norm_key(&r.to_string_lossy())
                        == path_norm_key(&target_root.to_string_lossy()))
            );

            // Visual record and blobs load cleanly from moved store!
            let loaded_vis = visuals::load_visual_record(&new_store, &vis_rec.visual_id).unwrap();
            assert_eq!(loaded_vis.visual_id, vis_rec.visual_id);
            let pts_after = list_points_in_roots(
                std::slice::from_ref(&target_root),
                git_exe,
                &new_store,
                true,
            )
            .unwrap();
            assert_eq!(pts_after.points.len(), 2);
            assert!(pts_after.points.iter().all(|p| p.status == "verified"));
        }

        #[test]
        fn local_history_visual_full_chain_e2e_l07_and_r03_resilience() {
            use crate::local_history_visual_diff::{diff_visual_snapshots, merge_structured_diffs};
            use crate::local_history_visuals::{
                self as visuals, AutoCaptureInput, BindingBasis, ManualPhotoInput, VisualEvalMode,
                VisualKind, VisualRestoreState,
            };
            use image::{DynamicImage, ImageBuffer, Rgb};
            use sha2::{Digest, Sha256};
            use std::collections::BTreeMap;
            use std::io::Cursor;

            let sha256_hex = |bytes: &[u8]| -> String {
                let digest = Sha256::digest(bytes);
                let mut hex = String::with_capacity(64);
                for b in digest {
                    use std::fmt::Write as _;
                    let _ = write!(&mut hex, "{b:02x}");
                }
                hex
            };

            let make_jpeg_with_exif = |width: u32, height: u32| -> Vec<u8> {
                let img = ImageBuffer::from_fn(width, height, |x, y| {
                    Rgb([(x % 251) as u8, (y % 251) as u8, 140u8])
                });
                let mut raw_jpeg = Cursor::new(Vec::new());
                DynamicImage::ImageRgb8(img)
                    .write_with_encoder(image::codecs::jpeg::JpegEncoder::new_with_quality(
                        &mut raw_jpeg,
                        90,
                    ))
                    .unwrap();
                let raw_jpeg = raw_jpeg.into_inner();
                assert_eq!(&raw_jpeg[0..2], &[0xFF, 0xD8]);

                // Valid big-endian TIFF APP1:
                // - 0x010E ImageDescription = "SECRET_GPS_TOKYO\0" (17 bytes at offset 38)
                // - 0x0112 Orientation = 6 (90 deg CW)
                let mut tiff = Vec::new();
                tiff.extend_from_slice(&[0x4D, 0x4D, 0x00, 0x2A, 0x00, 0x00, 0x00, 0x08]);
                tiff.extend_from_slice(&[0x00, 0x02]);
                tiff.extend_from_slice(&[
                    0x01, 0x0E, 0x00, 0x02, 0x00, 0x00, 0x00, 0x11, 0x00, 0x00, 0x00, 0x26,
                ]);
                tiff.extend_from_slice(&[
                    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, 0x06, 0x00, 0x00,
                ]);
                tiff.extend_from_slice(&[0x00, 0x00, 0x00, 0x00]);
                tiff.extend_from_slice(b"SECRET_GPS_TOKYO\0");

                let mut app1_payload = Vec::new();
                app1_payload.extend_from_slice(b"Exif\0\0");
                app1_payload.extend_from_slice(&tiff);
                let seg_len = (app1_payload.len() + 2) as u16;

                let mut with_exif = Vec::with_capacity(raw_jpeg.len() + app1_payload.len() + 4);
                with_exif.extend_from_slice(&raw_jpeg[0..2]);
                with_exif.extend_from_slice(&[0xFF, 0xE1]);
                with_exif.extend_from_slice(&seg_len.to_be_bytes());
                with_exif.extend_from_slice(&app1_payload);
                with_exif.extend_from_slice(&raw_jpeg[2..]);
                with_exif
            };

            // 1. Create a real libmanor-history store for a mock Salt-shaped Unity project.
            let tmp = tempfile::tempdir().unwrap();
            let data_dir = tmp.path().join("appdata");
            let history_root = data_dir.join("local-history");
            let project = tmp.path().join("SaltFullChainProj");
            let git_exe = test_git_exe();
            let reg_lock = Mutex::new(());

            fs::create_dir_all(project.join("Assets")).unwrap();
            fs::create_dir_all(project.join("Packages")).unwrap();
            fs::create_dir_all(project.join("ProjectSettings")).unwrap();

            let mat_v1 = concat!(
                "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!21 &2100000\n",
                "Material:\n",
                "  m_Name: Salt_Body\n",
                "  m_Shader: {fileID: 4800000, guid: efa77a80ca0344749b4f19fdd5891cbe, type: 3}\n",
                "  m_SavedProperties:\n",
                "    m_TexEnvs:\n",
                "    - _MainTex:\n",
                "        m_Texture: {fileID: 2800000, guid: 11223344556677889900aabbccddeeff, type: 3}\n",
                "        m_Scale: {x: 1, y: 1}\n",
                "        m_Offset: {x: 0, y: 0}\n",
                "    m_Floats:\n",
                "    - _OutlineWidth: 0.05\n",
                "    m_Colors:\n",
                "    - _Color: {r: 1, g: 1, b: 1, a: 1}\n",
            );
            let tex_v1_bytes = make_test_png(128, 128, [60, 120, 220, 255]);
            let tex_v1_sha256 = sha256_hex(&tex_v1_bytes);
            let tex_meta_v1 = concat!(
                "fileFormatVersion: 2\n",
                "guid: 11223344556677889900aabbccddeeff\n",
                "TextureImporter:\n",
                "  mipmaps:\n",
                "    enableMipMap: 1\n",
                "    sRGBTexture: 1\n",
                "  platformSettings:\n",
                "  - buildTarget: DefaultTexturePlatform\n",
                "    maxTextureSize: 2048\n",
                "    textureCompression: 1\n",
                "    crunchedCompression: 0\n",
            );
            let vpm_manifest = serde_json::to_string_pretty(&json!({
                "dependencies": {
                    "com.vrchat.avatars": { "version": "3.10.6" },
                    "nadena.dev.ndmf": { "version": "1.14.8" },
                    "nadena.dev.modular-avatar": { "version": "1.18.7" },
                    "jp.lilxyzw.liltoon": { "version": "2.4.1" }
                }
            }))
            .unwrap();
            let project_version = "m_EditorVersion: 2022.3.22f1\n";

            fs::write(project.join("Assets/Avatar.mat"), mat_v1).unwrap();
            fs::write(project.join("Assets/Tex.png"), &tex_v1_bytes).unwrap();
            fs::write(project.join("Assets/Tex.png.meta"), tex_meta_v1).unwrap();
            fs::write(project.join("Packages/vpm-manifest.json"), &vpm_manifest).unwrap();
            fs::write(
                project.join("ProjectSettings/ProjectVersion.txt"),
                project_version,
            )
            .unwrap();
            fs::write(
                project.join("ProjectSettings/ProjectSettings.asset"),
                "PlayerSettings:\n  productGUID: c2b255a393058aec914b2d02deadbeef\n",
            )
            .unwrap();

            // 2. Capture point A (Initial) -> record AutoCapture (ExactCapture, saved_assets, C# v2 snapshot).
            let started = start_project_in_root(
                &reg_lock,
                &data_dir,
                &history_root,
                std::slice::from_ref(&history_root),
                git_exe.clone(),
                &project,
                Some("Salt"),
                None,
                "new",
                None,
                None,
                None,
                None,
            )
            .unwrap();
            let cap_a = started.capture;
            assert!(cap_a.published);
            assert!(!cap_a.point_id.is_empty());
            assert!(!cap_a.content_id.is_empty());

            let store_path = PathBuf::from(started.project.store_path.as_ref().unwrap());
            let cache_root = visuals::display_cache_root(&data_dir);
            let store_id = store_id_for_validated(&store_path).unwrap();
            let avatar_id = "av_c2b255a393058aec914b2d02";

            let usage_after_cap_a = folder_usage(&store_path).unwrap();

            let salt_plugins = BTreeMap::from([
                ("nadena.dev.ndmf".to_string(), "1.14.8".to_string()),
                (
                    "nadena.dev.modular-avatar".to_string(),
                    "1.18.7".to_string(),
                ),
                ("jp.lilxyzw.liltoon".to_string(), "2.4.1".to_string()),
                ("com.vrchat.avatars".to_string(), "3.10.6".to_string()),
            ]);

            let salt_anchor_unity: UnityCameraFramingAnchor = serde_json::from_value(json!({
                "specVersion": 1,
                "framingRevision": 1,
                "footY": 0.0296566,
                "hipsY": 0.7233418,
                "headY": 1.0562165,
                "eyePos": { "x": 0.0, "y": 1.0969162, "z": -0.0111593 },
                "forward": { "x": 0.0, "y": 0.0, "z": 1.0 },
                "unitHeight": 1.2840383,
                "fullBodyTarget": { "x": 0.0, "y": 0.6315492, "z": 0.0000097 },
                "fullBodyDistance": 5.350685,
                "fullBodyFov": 18.0,
                "faceTarget": { "x": 0.0, "y": 1.103604, "z": -0.0111593 },
                "faceDistance": 1.4161432,
                "faceFov": 16.0
            }))
            .unwrap();
            let salt_anchor = unity_anchor_to_stored(&salt_anchor_unity);

            let snap_a = json!({
                "avatarName": "Salt",
                "avatarId": avatar_id,
                "materials": [
                    {
                        "materialName": "Salt_Body",
                        "materialGuid": "243bcf74486bfac4d821f402293b89b3",
                        "materialLocalId": 2100000,
                        "materialPath": "Assets/Avatar.mat",
                        "shaderName": "Hidden/lilToonOutline",
                        "shaderGuid": "efa77a80ca0344749b4f19fdd5891cbe",
                        "sharedMeshes": ["Body_base (slot 0)"],
                        "meshSlots": [
                            { "meshName": "Body_base", "materialSlot": 0 }
                        ],
                        "colors": [
                            { "name": "_Color", "r": 1.0, "g": 1.0, "b": 1.0, "a": 1.0 }
                        ],
                        "floats": [
                            { "name": "_OutlineWidth", "value": 0.05 }
                        ],
                        "textures": [
                            {
                                "slot": "_MainTex",
                                "guid": "11223344556677889900aabbccddeeff",
                                "path": "Assets/Tex.png"
                            }
                        ]
                    },
                    {
                        "materialName": "No Name",
                        "materialGuid": "1606eda0ea51b87448af62a266f3569c",
                        "materialLocalId": 670224309865224971_i64,
                        "materialPath": "Assets/SuperNekoya/RealKiss/Resources/zig.fbx",
                        "shaderName": "Standard",
                        "shaderGuid": "0000000000000000f000000000000000",
                        "sharedMeshes": [
                            "Armature/Hips/Spine/Chest/Neck/Head/RealKissSystem/zig (slot 0)"
                        ],
                        "meshSlots": [
                            {
                                "meshName": "Armature/Hips/Spine/Chest/Neck/Head/RealKissSystem/zig",
                                "materialSlot": 0
                            }
                        ],
                        "colors": [
                            { "name": "_Color", "r": 1.0, "g": 1.0, "b": 1.0, "a": 1.0 }
                        ],
                        "floats": [],
                        "textures": []
                    }
                ],
                "textures": [
                    {
                        "path": "Assets/Tex.png",
                        "guid": "11223344556677889900aabbccddeeff",
                        "sha256": tex_v1_sha256
                    }
                ]
            });

            // Use realistic Salt resolutions (> THUMB_MAX_EDGE = 384) so thumbnails differ from full blobs.
            let rec_a = visuals::record_auto_capture(
                &store_path,
                &cache_root,
                &store_id,
                AutoCaptureInput {
                    avatar_id: avatar_id.into(),
                    display_name: Some("Salt".into()),
                    source_scene: Some("Assets/salt.unity".into()),
                    object_id: Some("8244205257597890861".into()),
                    binding_basis: BindingBasis::ExactCapture,
                    point_id: Some(cap_a.point_id.clone()),
                    content_id: Some(cap_a.content_id.clone()),
                    op_id: Some(cap_a.op_id.clone()),
                    captured_at: Some("2026-12-23T00:01:00Z".into()),
                    full_body_bytes: Some(make_test_png(768, 1152, [45, 95, 195, 255])),
                    face_closeup_bytes: Some(make_test_png(1024, 1024, [215, 170, 155, 255])),
                    framing_anchor: salt_anchor.clone(),
                    capture_spec_version: Some(1),
                    overflow_detected: false,
                    eval_mode: Some(VisualEvalMode::SavedAssets),
                    capture_duration_ms: Some(96),
                    unity_version: Some("2022.3.22f1".into()),
                    color_space: Some("Linear".into()),
                    plugin_versions: salt_plugins.clone(),
                    material_snapshot: Some(snap_a),
                    note: None,
                },
            )
            .unwrap();
            // folder_usage must exclude visuals/ completely.
            assert_eq!(folder_usage(&store_path).unwrap(), usage_after_cap_a);

            // 3. Edit Assets/Avatar.mat (_Color + shader) + overwrite Assets/Tex.png ->
            //    capture point B (WorkingBackup) -> record AutoCapture (post_build).
            let mat_v2 = concat!(
                "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!21 &2100000\n",
                "Material:\n",
                "  m_Name: Salt_Body\n",
                "  m_Shader: {fileID: 4800000, guid: df12117ecd77c31469c224178886498e, type: 3}\n",
                "  m_SavedProperties:\n",
                "    m_TexEnvs:\n",
                "    - _MainTex:\n",
                "        m_Texture: {fileID: 2800000, guid: 11223344556677889900aabbccddeeff, type: 3}\n",
                "        m_Scale: {x: 1, y: 1}\n",
                "        m_Offset: {x: 0, y: 0}\n",
                "    m_Floats:\n",
                "    - _OutlineWidth: 0.12\n",
                "    m_Colors:\n",
                "    - _Color: {r: 0.9, g: 0.2, b: 0.4, a: 1}\n",
            );
            let tex_v2_bytes = make_test_png(128, 128, [225, 70, 55, 255]);
            let tex_v2_sha256 = sha256_hex(&tex_v2_bytes);
            assert_ne!(tex_v1_sha256, tex_v2_sha256);

            fs::write(project.join("Assets/Avatar.mat"), mat_v2).unwrap();
            fs::write(project.join("Assets/Tex.png"), &tex_v2_bytes).unwrap();

            let cap_b = capture_project_with_store(
                &history_root,
                Some(&store_path),
                Some(&data_dir),
                git_exe.clone(),
                &project,
                Some("Salt"),
                CaptureReason::WorkingBackup,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            assert!(cap_b.published);
            assert_ne!(cap_b.point_id, cap_a.point_id);
            assert_ne!(cap_b.content_id, cap_a.content_id);

            let snap_b = json!({
                "avatarName": "Salt",
                "avatarId": avatar_id,
                "materials": [
                    {
                        "materialName": "Salt_Body",
                        "materialGuid": "243bcf74486bfac4d821f402293b89b3",
                        "materialLocalId": 2100000,
                        "materialPath": "Assets/Avatar.mat",
                        "shaderName": "lilToon",
                        "shaderGuid": "df12117ecd77c31469c224178886498e",
                        "sharedMeshes": ["$$AAO_AUTO_MERGE_SKINNED_MESH_0 (slot 0)"],
                        "meshSlots": [
                            { "meshName": "$$AAO_AUTO_MERGE_SKINNED_MESH_0", "materialSlot": 0 }
                        ],
                        "colors": [
                            { "name": "_Color", "r": 0.9, "g": 0.2, "b": 0.4, "a": 1.0 }
                        ],
                        "floats": [
                            { "name": "_OutlineWidth", "value": 0.12 }
                        ],
                        "textures": [
                            {
                                "slot": "_MainTex",
                                "guid": "11223344556677889900aabbccddeeff",
                                "path": "Assets/Tex.png"
                            }
                        ]
                    }
                ],
                "textures": [
                    {
                        "path": "Assets/Tex.png",
                        "guid": "11223344556677889900aabbccddeeff",
                        "sha256": tex_v2_sha256
                    }
                ]
            });

            let rec_b = visuals::record_auto_capture(
                &store_path,
                &cache_root,
                &store_id,
                AutoCaptureInput {
                    avatar_id: avatar_id.into(),
                    display_name: Some("Salt".into()),
                    source_scene: Some("Assets/salt.unity".into()),
                    object_id: Some("8244205257597890861".into()),
                    binding_basis: BindingBasis::ExactCapture,
                    point_id: Some(cap_b.point_id.clone()),
                    content_id: Some(cap_b.content_id.clone()),
                    op_id: Some(cap_b.op_id.clone()),
                    captured_at: Some("2026-12-23T00:02:00Z".into()),
                    full_body_bytes: Some(make_test_png(768, 1152, [195, 55, 95, 255])),
                    face_closeup_bytes: Some(make_test_png(1024, 1024, [230, 150, 145, 255])),
                    framing_anchor: salt_anchor,
                    capture_spec_version: Some(1),
                    overflow_detected: false,
                    eval_mode: Some(VisualEvalMode::PostBuild),
                    capture_duration_ms: Some(120),
                    unity_version: Some("2022.3.22f1".into()),
                    color_space: Some("Linear".into()),
                    plugin_versions: salt_plugins.clone(),
                    material_snapshot: Some(snap_b),
                    note: None,
                },
            )
            .unwrap();

            // 4. Promote WorkingBackup via set_visual_star_and_maybe_promote.
            let promoted_b = set_visual_star_and_maybe_promote(
                &store_path,
                &data_dir,
                Some(&reg_lock),
                git_exe.clone(),
                &rec_b.visual_id,
                true,
                Some(true),
                Some("昇格済みお気に入り".into()),
                None,
            )
            .unwrap();
            assert_eq!(
                promoted_b.point_id.as_deref(),
                Some(cap_b.point_id.as_str())
            );
            assert_eq!(
                promoted_b.content_id.as_deref(),
                Some(cap_b.content_id.as_str())
            );
            assert_eq!(promoted_b.reason.as_deref(), Some("saved_backup"));
            assert_eq!(promoted_b.restore_state, VisualRestoreState::Restorable);
            assert!(promoted_b.starred);
            assert_eq!(promoted_b.note.as_deref(), Some("昇格済みお気に入り"));

            // Snapshot folder_usage right after promotion (before adding visual_only + manual_photo).
            let usage_before_extra_visuals = folder_usage(&store_path).unwrap();

            // 5. Record visual_only capture (C) AND attach EXIF-bearing manual JPEG (D) with avatar_id = "".
            let rec_c = visuals::record_auto_capture(
                &store_path,
                &cache_root,
                &store_id,
                AutoCaptureInput {
                    avatar_id: avatar_id.into(),
                    display_name: Some("Salt".into()),
                    source_scene: Some("Assets/salt.unity".into()),
                    object_id: Some("8244205257597890861".into()),
                    binding_basis: BindingBasis::VisualOnly,
                    point_id: None,
                    content_id: None,
                    op_id: None,
                    captured_at: Some("2026-12-23T00:03:00Z".into()),
                    full_body_bytes: Some(make_test_png(768, 1152, [85, 165, 115, 255])),
                    face_closeup_bytes: None,
                    framing_anchor: None,
                    capture_spec_version: Some(1),
                    overflow_detected: false,
                    eval_mode: Some(VisualEvalMode::SavedAssets),
                    capture_duration_ms: Some(85),
                    unity_version: Some("2022.3.22f1".into()),
                    color_space: Some("Linear".into()),
                    plugin_versions: salt_plugins,
                    material_snapshot: None,
                    note: Some("見た目のみ記録".into()),
                },
            )
            .unwrap();

            let exif_jpeg = make_jpeg_with_exif(800, 600);
            assert!(exif_jpeg.windows(16).any(|w| w == b"SECRET_GPS_TOKYO"));
            let rec_d = visuals::attach_manual_photo(
                &store_path,
                &cache_root,
                &store_id,
                ManualPhotoInput {
                    avatar_id: "".into(),
                    display_name: None,
                    point_id: None,
                    content_id: None,
                    image_bytes: exif_jpeg,
                    taken_at: Some("2026-12-23T00:04:00Z".into()),
                    note: Some("VRChat 記念撮影".into()),
                    starred: false,
                },
            )
            .unwrap();
            // Empty avatar_id must bind to sole avatar (Salt) without spawning a "default" ghost!
            assert_eq!(rec_d.avatar_id, avatar_id);
            let stored_avatars = visuals::load_avatars(&store_path).unwrap();
            assert_eq!(stored_avatars.len(), 1);
            assert_eq!(stored_avatars[0].avatar_id, avatar_id);
            // Verify EXIF was stripped and Orientation 6 (90 deg CW: 800x600 -> 600x800) was applied.
            let manual_ref = rec_d.manual_image.as_ref().unwrap();
            assert_eq!((manual_ref.width, manual_ref.height), (600, 800));
            let manual_blob_path =
                visuals::blob_path_for(&store_path, &manual_ref.sha256, &manual_ref.ext).unwrap();
            let manual_blob_bytes = fs::read(&manual_blob_path).unwrap();
            assert!(
                !manual_blob_bytes
                    .windows(16)
                    .any(|w| w == b"SECRET_GPS_TOKYO"),
                "EXIF ImageDescription must be stripped"
            );
            assert!(
                !manual_blob_bytes.windows(4).any(|w| w == b"Exif"),
                "EXIF header must be stripped"
            );

            // 6. Verify local_history_visual_list pipeline: reconciliation, thumbnail-only mirror, folder_usage.
            assert_eq!(
                folder_usage(&store_path).unwrap(),
                usage_before_extra_visuals,
                "folder_usage must exclude visuals/"
            );
            let store = libmanor_history::Store::open(
                &store_path,
                base_open_options(git_exe.clone(), None, None),
            )
            .unwrap();
            let (mut live_points, dead_points, live_extra) =
                read_catalog_for_visuals_with_cache(&store, None).unwrap();
            // Align the real store's clock with the fixed timestamps of this fixture.
            for point in &mut live_points {
                if point.point_id == cap_a.point_id {
                    point.captured_at = "2026-12-23T00:01:00Z".into();
                } else if point.point_id == cap_b.point_id {
                    point.captured_at = "2026-12-23T00:02:00Z".into();
                }
            }
            let live_gens: HashMap<String, u64> = live_extra
                .iter()
                .map(|(k, v)| (k.clone(), v.generation))
                .collect();
            let raw_tl = visuals::list_visual_timeline(
                &store_path,
                &cache_root,
                &store_id,
                &live_points,
                &dead_points,
                None,
                None,
            )
            .unwrap();
            let all_items: Vec<VisualTimelineItemView> = raw_tl
                .items
                .into_iter()
                .map(|it| map_timeline_item_view(it, &live_gens))
                .collect();
            let avatar_views = build_avatar_views(&raw_tl.avatars, &all_items);
            assert_eq!(avatar_views.len(), 1);
            assert_eq!(avatar_views[0].avatar_id, avatar_id);
            assert_eq!(avatar_views[0].record_count, 4);
            let uncaptured = build_uncaptured_timeline_items(
                &live_points,
                &live_extra,
                &all_items,
                Some(avatar_id),
                avatar_id,
            );
            assert!(uncaptured.is_empty());

            let find_item = |vid: &str| {
                all_items
                    .iter()
                    .find(|it| it.visual_id == vid)
                    .expect("timeline item must exist")
            };
            let item_a = find_item(&rec_a.visual_id);
            assert_eq!(item_a.restore_state, VisualRestoreState::Restorable);
            assert_eq!(item_a.point_id.as_deref(), Some(cap_a.point_id.as_str()));
            assert_eq!(item_a.reason.as_deref(), Some("initial"));
            assert!(item_a.full_body_thumb_path.is_some());
            assert!(item_a.full_body_path.is_none());
            assert!(item_a.face_closeup_thumb_path.is_some());
            assert!(item_a.face_closeup_path.is_none());

            let item_b = find_item(&rec_b.visual_id);
            assert_eq!(item_b.restore_state, VisualRestoreState::Restorable);
            assert_eq!(item_b.point_id.as_deref(), Some(cap_b.point_id.as_str()));
            assert_eq!(item_b.reason.as_deref(), Some("saved_backup"));
            assert!(item_b.starred);
            assert!(item_b.full_body_thumb_path.is_some());
            assert!(item_b.full_body_path.is_none());
            assert!(item_b.face_closeup_thumb_path.is_some());
            assert!(item_b.face_closeup_path.is_none());

            let item_c = find_item(&rec_c.visual_id);
            assert_eq!(item_c.restore_state, VisualRestoreState::VisualOnly);
            assert_eq!(item_c.point_id, None);
            assert_eq!(
                item_c.nearby_before_point_id.as_deref(),
                Some(cap_b.point_id.as_str())
            );
            assert!(item_c.full_body_thumb_path.is_some());
            assert!(item_c.full_body_path.is_none());

            let item_d = find_item(&rec_d.visual_id);
            assert_eq!(item_d.kind, VisualKind::ManualPhoto);
            assert_eq!(item_d.restore_state, VisualRestoreState::ManualOnly);
            assert_eq!(item_d.avatar_id, avatar_id);
            assert!(item_d.full_body_thumb_path.is_some());
            assert!(item_d.full_body_path.is_none());

            let breakdown_before_compare =
                visuals::compute_storage_breakdown(&store_path, &cache_root, &store_id).unwrap();
            assert!(breakdown_before_compare.mirror_cache_bytes > 0);
            assert_eq!(
                breakdown_before_compare.mirror_cache_bytes,
                breakdown_before_compare.thumb_cache_bytes,
                "timeline listing must mirror thumbnails only until on-demand compare"
            );

            // 7. Verify 2-Point Compare (A vs B): on-demand full mirror, evalModeMismatch, structured diff & p95 <= 1000ms.
            let cmp = visuals::compare_visuals(
                &store_path,
                &cache_root,
                &store_id,
                &rec_a.visual_id,
                &rec_b.visual_id,
                &live_points,
                &dead_points,
            )
            .unwrap();
            assert!(
                cmp.left
                    .full_body_path
                    .as_deref()
                    .is_some_and(|p| Path::new(p).is_file())
            );
            assert!(
                cmp.left
                    .face_path
                    .as_deref()
                    .is_some_and(|p| Path::new(p).is_file())
            );
            assert!(
                cmp.right
                    .full_body_path
                    .as_deref()
                    .is_some_and(|p| Path::new(p).is_file())
            );
            assert!(
                cmp.right
                    .face_path
                    .as_deref()
                    .is_some_and(|p| Path::new(p).is_file())
            );
            let breakdown_after_compare =
                visuals::compute_storage_breakdown(&store_path, &cache_root, &store_id).unwrap();
            assert!(
                breakdown_after_compare.mirror_cache_bytes
                    > breakdown_before_compare.mirror_cache_bytes,
                "compare must mirror full-res blobs on demand"
            );

            assert!(cmp.warnings.eval_mode_mismatch);
            let mapped_warnings = map_compare_warnings(&cmp.warnings);
            assert!(
                mapped_warnings.iter().any(|w| w.contains("NDMF")),
                "expected eval-mode mismatch warning, got {mapped_warnings:?}"
            );

            let snapshot_diff = diff_visual_snapshots(
                cmp.left_material_snapshot.as_ref(),
                cmp.right_material_snapshot.as_ref(),
            );
            let file_diffs = file_diff_cache::Cache::default();
            let cold = Instant::now();
            let file_diff = build_file_structured_diff(
                &store,
                &file_diffs,
                &live_points,
                &cap_a.point_id,
                &cap_b.point_id,
            )
            .unwrap();
            eprintln!(
                "visual_file_diff_cold_ms={:.2}",
                cold.elapsed().as_secs_f64() * 1000.0
            );
            let combined_diff = merge_structured_diffs(file_diff.clone(), snapshot_diff);

            let avatar_mat_diff = combined_diff
                .materials
                .iter()
                .find(|m| m.path == "Assets/Avatar.mat")
                .expect("Assets/Avatar.mat diff must exist");
            assert_eq!(avatar_mat_diff.change_kind, "modified");
            let color_chg = avatar_mat_diff
                .color_changes
                .iter()
                .find(|c| c.property_name == "_Color")
                .expect("_Color change must be reported");
            assert_eq!(
                color_chg.before.as_ref().map(|c| c.css_hex.as_str()),
                Some("#ffffff")
            );
            assert_eq!(
                color_chg.after.as_ref().map(|c| c.css_hex.as_str()),
                Some("#e63366")
            );
            let shader_chg = avatar_mat_diff
                .shader_change
                .as_ref()
                .expect("shader change must be reported");
            assert_eq!(shader_chg.change_kind, "reference_changed");
            assert_eq!(
                shader_chg.before_name.as_deref(),
                Some("Hidden/lilToonOutline")
            );
            assert_eq!(shader_chg.after_name.as_deref(), Some("lilToon"));
            assert!(
                avatar_mat_diff
                    .shared_meshes
                    .iter()
                    .any(|m| m == "Body_base (slot 0)"),
                "saved_assets mesh must be present in shared_meshes: {:?}",
                avatar_mat_diff.shared_meshes
            );
            assert!(
                avatar_mat_diff
                    .shared_meshes
                    .iter()
                    .any(|m| m == "$$AAO_AUTO_MERGE_SKINNED_MESH_0 (slot 0)"),
                "post_build AAO merged mesh must be present in shared_meshes: {:?}",
                avatar_mat_diff.shared_meshes
            );

            let removed_gizmo = combined_diff
                .materials
                .iter()
                .find(|m| m.display_name == "No Name")
                .expect("removed post_build gizmo material must be reported");
            assert_eq!(removed_gizmo.change_kind, "deleted");

            let tex_diff = combined_diff
                .textures
                .iter()
                .find(|t| t.path == "Assets/Tex.png")
                .expect("Assets/Tex.png overwrite diff must exist");
            assert!(tex_diff.content_changed);
            assert_eq!(
                tex_diff.left_sha256.as_deref(),
                Some(tex_v1_sha256.as_str())
            );
            assert_eq!(
                tex_diff.right_sha256.as_deref(),
                Some(tex_v2_sha256.as_str())
            );

            let mapped_diff = map_structured_diff_view(combined_diff);
            let mapped_diff_json = serde_json::to_value(&mapped_diff).unwrap();
            assert!(
                mapped_diff_json["materials"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|m| m["materialPath"] == "Assets/Avatar.mat"
                        && m["shaderChanged"] == true)
            );
            assert!(mapped_diff_json["textures"].as_array().unwrap().iter().any(
                |t| t["texturePath"] == "Assets/Tex.png"
                    && t["contentChanged"] == true
                    && t["sha256Before"] == tex_v1_sha256
                    && t["sha256After"] == tex_v2_sha256
            ));

            // Reopen the store and re-read the live catalog as the IPC handler
            // would. Keep that cost separate from the 20-sample comparison budget.
            drop(store);
            let reopen_start = Instant::now();
            let store = libmanor_history::Store::open(
                &store_path,
                base_open_options(git_exe.clone(), None, None),
            )
            .unwrap();
            let catalog_start = Instant::now();
            let open_ms = catalog_start.duration_since(reopen_start).as_secs_f64() * 1000.0;
            let (fresh_live, _) = read_live_for_visuals(&store, None).unwrap();
            let catalog_ms = catalog_start.elapsed().as_secs_f64() * 1000.0;
            let mut samples_ms = Vec::with_capacity(20);
            let mut image_ms = 0.0;
            let mut file_ms = 0.0;
            for _ in 0..20 {
                let t0 = Instant::now();
                let iter_cmp = visuals::compare_visuals_with_context(
                    &store_path,
                    &cache_root,
                    &store_id,
                    &rec_a.visual_id,
                    &rec_b.visual_id,
                    &fresh_live,
                    || read_dead_for_visuals(&store),
                    None,
                )
                .unwrap();
                let iter_sdiff = diff_visual_snapshots(
                    iter_cmp.left_material_snapshot.as_ref(),
                    iter_cmp.right_material_snapshot.as_ref(),
                );
                let files_start = Instant::now();
                image_ms += files_start.duration_since(t0).as_secs_f64() * 1000.0;
                let iter_fdiff = build_file_structured_diff(
                    &store,
                    &file_diffs,
                    &fresh_live,
                    &cap_a.point_id,
                    &cap_b.point_id,
                )
                .unwrap();
                file_ms += files_start.elapsed().as_secs_f64() * 1000.0;
                assert_eq!(iter_fdiff, file_diff);
                let iter_merged = merge_structured_diffs(iter_fdiff, iter_sdiff);
                let iter_view = map_structured_diff_view(iter_merged);
                assert!(!iter_view.materials.is_empty());
                assert!(!iter_view.textures.is_empty());
                samples_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
            }
            eprintln!(
                "visual_open_ms={open_ms:.2} visual_live_catalog_ms={catalog_ms:.2} first_warm_with_open_and_catalog_ms={:.2}",
                open_ms + catalog_ms + samples_ms[0]
            );
            eprintln!(
                "visual_image_and_snapshot_mean_ms={:.3} visual_file_diff_warm_mean_ms={:.3}",
                image_ms / samples_ms.len() as f64,
                file_ms / samples_ms.len() as f64
            );
            samples_ms.sort_by(|a, b| a.total_cmp(b));
            let p95_idx = ((samples_ms.len() as f64) * 0.95).ceil() as usize - 1;
            let p95_ms = samples_ms[p95_idx.min(samples_ms.len() - 1)];
            eprintln!(
                "local_history_visual_full_chain_compare_p95_ms={p95_ms:.2} (min={:.2}, max={:.2})",
                samples_ms[0],
                samples_ms[samples_ms.len() - 1]
            );
            assert!(
                p95_ms <= 1000.0,
                "full-chain compare p95 latency {p95_ms:.2}ms exceeded 1000ms budget"
            );
            drop(store);

            // 8. Verify L07 move_store_in_roots.
            let moved_root = tmp.path().join("moved-history-root");
            let (moved, verified_pts) = move_store_in_roots(
                &reg_lock,
                &data_dir,
                std::slice::from_ref(&history_root),
                git_exe.clone(),
                &store_path,
                &moved_root,
            )
            .unwrap();
            assert!(!store_path.exists(), "old store folder must be removed");
            assert_eq!(moved.verified_points, 2);
            assert_eq!(verified_pts.len(), 2);
            assert!(verified_pts.iter().all(|p| p.status == "verified"));
            assert_eq!(
                moved.verified_visual_blobs, 6,
                "all 6 unique visual blobs (A:2, B:2, C:1, D:1) must be SHA-256 verified"
            );
            assert_eq!(moved.warning, None);

            let new_store_path = PathBuf::from(&moved.new_store_path);
            assert!(new_store_path.is_dir());

            let moved_store = libmanor_history::Store::open(
                &new_store_path,
                base_open_options(git_exe.clone(), None, None),
            )
            .unwrap();
            let (moved_live, moved_dead, _) =
                read_catalog_for_visuals_with_cache(&moved_store, None).unwrap();
            let moved_tl = visuals::list_visual_timeline(
                &new_store_path,
                &cache_root,
                &store_id,
                &moved_live,
                &moved_dead,
                None,
                None,
            )
            .unwrap();
            assert_eq!(moved_tl.avatars.len(), 1);
            assert_eq!(moved_tl.items.len(), 4);
            let moved_b = moved_tl
                .items
                .iter()
                .find(|it| it.record.visual_id == rec_b.visual_id)
                .unwrap();
            assert!(moved_b.record.starred);
            assert_eq!(moved_b.point_reason.as_deref(), Some("saved_backup"));
            drop(moved_store);

            // 9. Verify R03 DB-free recovery + corrupted visuals/ resilience.
            let garbage = b"\x00\xffNOT_VALID_JSON{{corrupt_visuals";
            let records_dir = new_store_path.join("visuals").join("records");
            let mut corrupted_count = 0usize;
            for entry in fs::read_dir(&records_dir).unwrap() {
                let path = entry.unwrap().path();
                if path.extension().and_then(|e| e.to_str()) == Some("json") {
                    fs::write(&path, garbage).unwrap();
                    corrupted_count += 1;
                }
            }
            assert_eq!(corrupted_count, 4);
            fs::write(new_store_path.join("visuals").join("avatars.json"), garbage).unwrap();

            // Pure DB-free recovery: open store directly without library.sqlite or ProjectRegistry!
            let rescue_store = libmanor_history::Store::open(
                &new_store_path,
                base_open_options(git_exe.clone(), None, None),
            )
            .unwrap();
            let listed = rescue_store.list().unwrap();
            assert_eq!(listed.len(), 2);
            assert!(listed.iter().any(|p| p.point_id == cap_a.point_id));
            assert!(listed.iter().any(|p| p.point_id == cap_b.point_id));
            drop(rescue_store);

            let rescue_dest = tmp.path().join("r03-rescued-project");
            let (plan_view, confirmed_plan) = plan_export_in_roots(
                std::slice::from_ref(&moved_root),
                git_exe.clone(),
                &new_store_path,
                &cap_a.point_id,
                &rescue_dest,
                None,
            )
            .unwrap();
            assert_eq!(plan_view.missing_count, 0);
            assert_eq!(plan_view.point_id, cap_a.point_id);

            let exported = export_confirmed_plan_in_roots(
                std::slice::from_ref(&moved_root),
                git_exe,
                confirmed_plan,
                None,
                None,
            )
            .unwrap();
            assert_eq!(exported.missing_count, 0);

            assert_eq!(
                fs::read(rescue_dest.join("Assets/Avatar.mat")).unwrap(),
                mat_v1.as_bytes()
            );
            assert_eq!(
                fs::read(rescue_dest.join("Assets/Tex.png")).unwrap(),
                tex_v1_bytes
            );
            assert_eq!(
                fs::read(rescue_dest.join("Assets/Tex.png.meta")).unwrap(),
                tex_meta_v1.as_bytes()
            );
            assert_eq!(
                fs::read(rescue_dest.join("Packages/vpm-manifest.json")).unwrap(),
                vpm_manifest.as_bytes()
            );
            assert_eq!(
                fs::read(rescue_dest.join("ProjectSettings/ProjectVersion.txt")).unwrap(),
                project_version.as_bytes()
            );
        }
    }

    #[test]
    fn local_history_visual_dto_and_unity_anchor_roundtrip() {
        // 1. VisualSettingsPatch accepts frontend camelCase names (enabled, maxBytes, maxCaptureDurationMs)
        // AND dual-key wire payloads from toVisualSettingsWirePatch (both enabled & autoCaptureEnabled present).
        let patch: crate::local_history_visuals::VisualSettingsPatch =
            serde_json::from_value(json!({
                "enabled": false,
                "autoCaptureEnabled": false,
                "debounceSeconds": 5,
                "minIntervalSeconds": 60,
                "evalMode": "post_build",
                "warnBytes": 104857600,
                "maxBytes": 209715200,
                "limitBytes": 209715200,
                "maxCaptureDurationMs": 750,
                "maxFreezeMs": 750,
                "keepProtectedAndStarred": true
            }))
            .unwrap();
        assert_eq!(patch.auto_capture_enabled, Some(false));
        assert_eq!(patch.limit_bytes, Some(209715200));
        assert_eq!(patch.max_freeze_ms, Some(750));

        // 2. VisualSettingsView serializes to exact src/localHistoryVisuals.ts keys
        let view = map_visual_settings(crate::local_history_visuals::VisualSettings::default());
        let view_json = serde_json::to_value(&view).unwrap();
        assert_eq!(view_json["enabled"], true);
        assert_eq!(view_json["debounceSeconds"], 3);
        assert_eq!(view_json["workingBackupLimit"], 100);
        assert_eq!(view_json["minIntervalSeconds"], 30);
        assert_eq!(view_json["evalMode"], "saved_assets");
        assert_eq!(view_json["warnBytes"], 500 * 1024 * 1024);
        assert_eq!(view_json["maxBytes"], 1024 * 1024 * 1024);
        assert_eq!(view_json["maxCaptureDurationMs"], 500);
        assert_eq!(view_json["keepProtectedAndStarred"], true);

        // 3. Unity CameraFramingAnchor converts to stored form and back losslessly
        let unity_anchor: UnityCameraFramingAnchor = serde_json::from_value(json!({
            "specVersion": 1,
            "framingRevision": 2,
            "footY": 0.02,
            "hipsY": 0.86,
            "headY": 1.54,
            "eyePos": { "x": 0.0, "y": 1.48, "z": 0.08 },
            "forward": { "x": 0.0, "y": 0.0, "z": 1.0 },
            "unitHeight": 1.52,
            "fullBodyTarget": { "x": 0.0, "y": 0.78, "z": 0.0 },
            "fullBodyDistance": 4.2,
            "fullBodyFov": 18.0,
            "faceTarget": { "x": 0.0, "y": 1.48, "z": 0.0 },
            "faceDistance": 0.72,
            "faceFov": 16.0
        }))
        .unwrap();
        let stored = unity_anchor_to_stored(&unity_anchor).expect("valid unity anchor");
        let roundtrip = stored_anchor_to_unity_json(&stored, 2);
        assert_eq!(roundtrip["specVersion"], 1);
        assert_eq!(roundtrip["framingRevision"], 2);
        assert!((roundtrip["fullBodyDistance"].as_f64().unwrap() - 4.2).abs() < 1e-4);
        assert!((roundtrip["faceDistance"].as_f64().unwrap() - 0.72).abs() < 1e-4);
        assert!((roundtrip["unitHeight"].as_f64().unwrap() - 1.52).abs() < 1e-4);

        // 4. Unity VisualHistorySnapshot ("meshes" schema) parses and diffs via local_history_visual_diff
        let left_snap = json!({
            "avatarName": "Manuka",
            "avatarId": "av_1",
            "meshes": [{
                "meshName": "Body",
                "materialSlot": 0,
                "materialName": "Hair",
                "materialPath": "Assets/Mat/Hair.mat",
                "shaderName": "lilToon",
                "shaderGuid": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "colors": [{ "name": "_Color", "r": 0.1, "g": 0.2, "b": 0.8, "a": 1.0 }],
                "floats": [{ "name": "_OutlineWidth", "value": 0.05 }],
                "textures": [{ "slot": "_MainTex", "guid": "11111111111111111111111111111111", "path": "Assets/Tex/A.png" }]
            }]
        });
        let right_snap = json!({
            "avatarName": "Manuka",
            "avatarId": "av_1",
            "meshes": [{
                "meshName": "Body",
                "materialSlot": 0,
                "materialName": "Hair",
                "materialPath": "Assets/Mat/Hair.mat",
                "shaderName": "lilToon",
                "shaderGuid": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "colors": [{ "name": "_Color", "r": 0.9, "g": 0.2, "b": 0.2, "a": 1.0 }],
                "floats": [{ "name": "_OutlineWidth", "value": 0.12 }],
                "textures": [{ "slot": "_MainTex", "guid": "22222222222222222222222222222222", "path": "Assets/Tex/B.png" }]
            }]
        });
        let sdiff = crate::local_history_visual_diff::diff_visual_snapshots(
            Some(&left_snap),
            Some(&right_snap),
        );
        assert_eq!(sdiff.materials.len(), 1);
        assert_eq!(sdiff.materials[0].shared_meshes, vec!["Body (slot 0)"]);
        assert_eq!(sdiff.materials[0].color_changes.len(), 1);
        assert_eq!(sdiff.materials[0].number_changes.len(), 1);
        assert_eq!(sdiff.materials[0].texture_slot_changes.len(), 1);

        let mapped = map_structured_diff_view(sdiff);
        let mapped_json = serde_json::to_value(&mapped).unwrap();
        assert_eq!(
            mapped_json["materials"][0]["materialPath"],
            "Assets/Mat/Hair.mat"
        );
        assert_eq!(
            mapped_json["materials"][0]["colorChanges"][0]["property"],
            "_Color"
        );
        assert_eq!(
            mapped_json["materials"][0]["floatChanges"][0]["property"],
            "_OutlineWidth"
        );
        assert_eq!(
            mapped_json["materials"][0]["textureChanges"][0]["property"],
            "_MainTex"
        );
    }

    #[test]
    fn local_history_visual_compare_p95_under_1s() {
        use crate::local_history_visual_diff::diff_visual_snapshots;
        use crate::local_history_visuals::{
            self as visuals, AutoCaptureInput, BindingBasis, CatalogPointInfo, VisualEvalMode,
        };
        use image::{DynamicImage, ImageBuffer, ImageFormat, Rgba};
        use std::collections::BTreeMap;
        use std::io::Cursor;
        use std::time::Instant;

        let make_png = |w: u32, h: u32, base: [u8; 4]| -> Vec<u8> {
            let img = ImageBuffer::from_fn(w, h, |x, y| {
                Rgba([
                    base[0].wrapping_add(((x * 3 + y) % 64) as u8),
                    base[1].wrapping_add(((x + y * 5) % 64) as u8),
                    base[2],
                    base[3],
                ])
            });
            let mut out = Cursor::new(Vec::new());
            DynamicImage::ImageRgba8(img)
                .write_to(&mut out, ImageFormat::Png)
                .unwrap();
            out.into_inner()
        };

        let tmp = tempfile::tempdir().unwrap();
        let store_root = tmp.path().join("store");
        let cache_root = tmp.path().join("cache");
        std::fs::create_dir_all(&store_root).unwrap();

        let make_snap = |variant: u8| -> Value {
            let meshes: Vec<Value> = (0..12)
                .map(|i| {
                    json!({
                        "meshName": format!("Mesh_{i}"),
                        "materialSlot": i % 3,
                        "materialName": format!("Mat_{i}"),
                        "materialPath": format!("Assets/Materials/Mat_{i}.mat"),
                        "shaderName": "lilToon",
                        "shaderGuid": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                        "colors": [
                            { "name": "_Color", "r": 0.1 * f64::from(variant), "g": 0.3, "b": 0.7, "a": 1.0 },
                            { "name": "_ShadowColor", "r": 0.2, "g": 0.2 * f64::from(variant), "b": 0.5, "a": 1.0 }
                        ],
                        "floats": [
                            { "name": "_OutlineWidth", "value": 0.05 + 0.02 * f64::from(variant) },
                            { "name": "_Smoothness", "value": 0.4 + 0.1 * f64::from(variant) }
                        ],
                        "textures": [
                            { "slot": "_MainTex", "guid": format!("{variant:032x}"), "path": format!("Assets/Tex/T_{i}_{variant}.png") }
                        ]
                    })
                })
                .collect();
            json!({
                "avatarName": "BenchAvatar",
                "avatarId": "av_bench",
                "meshes": meshes,
            })
        };

        let left = visuals::record_auto_capture(
            &store_root,
            &cache_root,
            "store_bench",
            AutoCaptureInput {
                avatar_id: "av_bench".into(),
                display_name: Some("BenchAvatar".into()),
                source_scene: Some("Assets/Main.unity".into()),
                object_id: None,
                binding_basis: BindingBasis::ExactCapture,
                point_id: Some("pt_left".into()),
                content_id: Some("cid_left".into()),
                op_id: Some("op_left".into()),
                captured_at: Some("2026-12-23T00:00:00Z".into()),
                full_body_bytes: Some(make_png(768, 1152, [40, 80, 180, 255])),
                face_closeup_bytes: Some(make_png(1024, 1024, [210, 160, 140, 255])),
                framing_anchor: None,
                capture_spec_version: Some(1),
                overflow_detected: false,
                eval_mode: Some(VisualEvalMode::SavedAssets),
                capture_duration_ms: Some(110),
                unity_version: Some("2022.3.22f1".into()),
                color_space: Some("Linear".into()),
                plugin_versions: BTreeMap::from([("jp.lilxyzw.liltoon".into(), "2.4.1".into())]),
                material_snapshot: Some(make_snap(1)),
                note: None,
            },
        )
        .unwrap();

        let right = visuals::record_auto_capture(
            &store_root,
            &cache_root,
            "store_bench",
            AutoCaptureInput {
                avatar_id: "av_bench".into(),
                display_name: Some("BenchAvatar".into()),
                source_scene: Some("Assets/Main.unity".into()),
                object_id: None,
                binding_basis: BindingBasis::ExactCapture,
                point_id: Some("pt_right".into()),
                content_id: Some("cid_right".into()),
                op_id: Some("op_right".into()),
                captured_at: Some("2026-12-23T00:05:00Z".into()),
                full_body_bytes: Some(make_png(768, 1152, [190, 60, 90, 255])),
                face_closeup_bytes: Some(make_png(1024, 1024, [220, 150, 150, 255])),
                framing_anchor: None,
                capture_spec_version: Some(1),
                overflow_detected: false,
                eval_mode: Some(VisualEvalMode::SavedAssets),
                capture_duration_ms: Some(115),
                unity_version: Some("2022.3.22f1".into()),
                color_space: Some("Linear".into()),
                plugin_versions: BTreeMap::from([("jp.lilxyzw.liltoon".into(), "2.4.1".into())]),
                material_snapshot: Some(make_snap(2)),
                note: None,
            },
        )
        .unwrap();

        let live = vec![
            CatalogPointInfo {
                point_id: "pt_left".into(),
                captured_at: "2026-12-23T00:00:00Z".into(),
                content_id: "cid_left".into(),
                reason: "manual".into(),
                protected: false,
                status: "verified".into(),
            },
            CatalogPointInfo {
                point_id: "pt_right".into(),
                captured_at: "2026-12-23T00:05:00Z".into(),
                content_id: "cid_right".into(),
                reason: "manual".into(),
                protected: false,
                status: "verified".into(),
            },
        ];

        // Warm display cache once so iterations measure steady-state cached compare latency.
        let warm = visuals::compare_visuals(
            &store_root,
            &cache_root,
            "store_bench",
            &left.visual_id,
            &right.visual_id,
            &live,
            &[],
        )
        .unwrap();
        assert!(warm.left.full_body_path.is_some());
        assert!(warm.right.full_body_path.is_some());

        let mut samples_ms = Vec::with_capacity(20);
        for _ in 0..20 {
            let t0 = Instant::now();
            let cmp = visuals::compare_visuals(
                &store_root,
                &cache_root,
                "store_bench",
                &left.visual_id,
                &right.visual_id,
                &live,
                &[],
            )
            .unwrap();
            let diff = diff_visual_snapshots(
                cmp.left_material_snapshot.as_ref(),
                cmp.right_material_snapshot.as_ref(),
            );
            let mapped = map_structured_diff_view(diff);
            assert_eq!(mapped.materials.len(), 12);
            samples_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
        }
        samples_ms.sort_by(|a, b| a.total_cmp(b));
        let p95_idx = ((samples_ms.len() as f64) * 0.95).ceil() as usize - 1;
        let p95_ms = samples_ms[p95_idx.min(samples_ms.len() - 1)];
        eprintln!(
            "local_history_visual_compare_p95_ms={p95_ms:.2} (min={:.2}, max={:.2})",
            samples_ms[0],
            samples_ms[samples_ms.len() - 1]
        );
        assert!(
            p95_ms <= 1000.0,
            "compare p95 latency {p95_ms:.2}ms exceeded 1000ms budget"
        );
    }

    #[cfg(all(windows, feature = "experimental-local-history"))]
    #[test]
    fn local_history_visual_round2_guards_and_compare_uncaptured() {
        use crate::local_history_visuals::{
            self as visuals, AutoCaptureInput, BindingBasis, CatalogPointInfo, VisualEvalMode,
        };
        use image::{DynamicImage, ImageBuffer, ImageFormat, Rgba};
        use std::collections::BTreeMap;
        use std::io::Cursor;

        // 1. lock_for normalizes verbatim prefix, slash direction, and ASCII case to the exact same Mutex.
        let state = LocalHistoryState::default();
        let l1 = state.lock_for(Path::new(r"C:\Temp\Store_A"));
        let l2 = state.lock_for(Path::new(r"\\?\c:/temp/store_a/"));
        assert!(Arc::ptr_eq(&l1, &l2), "lock_for must normalize path keys");

        // 2. pick_representative_avatar_id excludes av_album/default unless is_primary, and orders .123Z > Z properly.
        let make_av = |id: &str, ts: &str, primary: bool, active: Option<bool>| VisualAvatarView {
            avatar_id: id.into(),
            display_name: id.into(),
            scene_path: None,
            hierarchy_path: None,
            global_object_id: None,
            cover_visual_id: None,
            cover_image_path: None,
            framing_revision: 1,
            record_count: 1,
            latest_captured_at: Some(ts.into()),
            has_overflow: false,
            needs_framing_reset: false,
            is_primary: primary,
            last_active_in_scene: active,
            recapture_requested: false,
            requested_eval_mode: None,
            framing_anchor: None,
        };
        let avatars = vec![
            make_av("av_album", "2026-12-23T12:00:00Z", false, None),
            make_av("av_older", "2026-12-23T10:00:00Z", false, Some(true)),
            make_av(
                "av_newer_frac",
                "2026-12-23T10:00:00.250Z",
                false,
                Some(true),
            ),
        ];
        assert_eq!(
            pick_representative_avatar_id(&avatars).as_deref(),
            Some("av_newer_frac"),
            "fractional .250Z must beat Z and real avatar must beat av_album"
        );
        let pinned = vec![
            make_av("av_album", "2026-12-23T09:00:00Z", true, None),
            make_av("av_real", "2026-12-23T12:00:00Z", false, Some(true)),
        ];
        assert_eq!(
            pick_representative_avatar_id(&pinned).as_deref(),
            Some("av_album"),
            "explicit is_primary pin must win even for av_album"
        );

        // 3. uncaptured_* compare produces real captured_at, matching avatar_id (no false avatar_mismatch), and missing_reason.
        let tmp = tempfile::tempdir().unwrap();
        let store_root = tmp.path().join("store");
        let cache_root = tmp.path().join("cache");
        std::fs::create_dir_all(&store_root).unwrap();

        let png = {
            let img = ImageBuffer::from_pixel(64, 64, Rgba([40, 120, 220, 255]));
            let mut out = Cursor::new(Vec::new());
            DynamicImage::ImageRgba8(img)
                .write_to(&mut out, ImageFormat::Png)
                .unwrap();
            out.into_inner()
        };
        let rec = visuals::record_auto_capture(
            &store_root,
            &cache_root,
            "store_uncap",
            AutoCaptureInput {
                avatar_id: "av_rurune".into(),
                display_name: Some("rurune".into()),
                source_scene: Some("Assets/rrn.unity".into()),
                object_id: None,
                binding_basis: BindingBasis::ExactCapture,
                point_id: Some("pt_2".into()),
                content_id: Some("cid_2".into()),
                op_id: None,
                captured_at: Some("2026-12-23T02:00:00Z".into()),
                full_body_bytes: Some(png),
                face_closeup_bytes: None,
                framing_anchor: None,
                capture_spec_version: Some(1),
                overflow_detected: false,
                eval_mode: Some(VisualEvalMode::SavedAssets),
                capture_duration_ms: Some(50),
                unity_version: Some("2022.3.22f1".into()),
                color_space: Some("Linear".into()),
                plugin_versions: BTreeMap::new(),
                material_snapshot: None,
                note: None,
            },
        )
        .unwrap();

        let live = vec![
            CatalogPointInfo {
                point_id: "pt_1".into(),
                captured_at: "2026-12-23T01:00:00Z".into(),
                content_id: "cid_1".into(),
                reason: "initial".into(),
                protected: false,
                status: "verified".into(),
            },
            CatalogPointInfo {
                point_id: "pt_2".into(),
                captured_at: "2026-12-23T02:00:00Z".into(),
                content_id: "cid_2".into(),
                reason: "manual".into(),
                protected: false,
                status: "verified".into(),
            },
        ];
        let cmp = visuals::compare_visuals_with_context(
            &store_root,
            &cache_root,
            "store_uncap",
            "uncaptured_pt_1",
            &rec.visual_id,
            &live,
            || panic!("live points must not trigger a second catalog read"),
            Some("av_rurune"),
        )
        .unwrap();
        assert!(
            !cmp.warnings.avatar_mismatch,
            "uncaptured_* must not cause false avatar_mismatch"
        );
        assert!(!cmp.warnings.missing_side_reasons.is_empty());
        let left_view = map_compare_side_view(cmp.left, &HashMap::new());
        assert!(left_view.uncaptured_point);
        assert_eq!(left_view.captured_at, "2026-12-23T01:00:00Z");
        assert_eq!(left_view.avatar_id, "av_rurune");
        assert!(left_view.missing_reason.is_some());

        for (expired, expected) in [
            (false, visuals::VisualRestoreState::DeletedPoint),
            (true, visuals::VisualRestoreState::ExpiredBackup),
        ] {
            let cmp = visuals::compare_visuals_with_context(
                &store_root,
                &cache_root,
                "store_uncap",
                "uncaptured_pt_1",
                &rec.visual_id,
                &live[..1],
                || {
                    Ok(vec![visuals::CatalogDeadInfo {
                        point_id: "pt_2".into(),
                        content_id: "cid_2".into(),
                        expired,
                    }])
                },
                Some("av_rurune"),
            )
            .unwrap();
            assert_eq!(cmp.right.restore_state, expected);
        }
    }

    #[cfg(all(windows, feature = "experimental-local-history"))]
    #[test]
    fn local_history_visual_move_store_preserves_existing_dest_and_rejects_overlaps() {
        use super::engine::*;
        use std::fs;
        use std::os::windows::fs::OpenOptionsExt;

        let Some(git_exe) = std::env::var_os(GIT_OVERRIDE_ENV)
            .map(PathBuf::from)
            .or_else(|| {
                let candidate = PathBuf::from(r"C:\Program Files\Git\cmd\git.exe");
                candidate.is_file().then_some(candidate)
            })
        else {
            return;
        };

        let tmp = tempfile::tempdir().unwrap();
        let data_dir = tmp.path().join("app-data");
        let orig_root = tmp.path().join("history-orig");
        let project = tmp.path().join("UnityProj");
        fs::create_dir_all(&data_dir).unwrap();
        fs::create_dir_all(&orig_root).unwrap();
        for d in ["Assets", "Packages", "ProjectSettings", "Temp"] {
            fs::create_dir_all(project.join(d)).unwrap();
        }
        fs::write(project.join("Assets/Test.txt"), "v1").unwrap();
        fs::write(
            project.join("ProjectSettings/ProjectVersion.txt"),
            "m_EditorVersion: 2022.3.22f1\n",
        )
        .unwrap();
        fs::write(
            project.join("Packages/vpm-manifest.json"),
            r#"{"locked":{"com.a":{"version":"1.0.0"}}}"#,
        )
        .unwrap();

        let reg_lock = Mutex::new(());
        let started = start_project_in_root(
            &reg_lock,
            &data_dir,
            &orig_root,
            std::slice::from_ref(&orig_root),
            git_exe.clone(),
            &project,
            Some("MoveGuardProj"),
            None,
            "new",
            None,
            None,
            None,
            None,
        )
        .unwrap();
        let old_store = PathBuf::from(started.project.store_path.as_ref().unwrap());
        let store_name = old_store.file_name().unwrap().to_os_string();

        // 1. Pre-existing destination folder with user file must NEVER be deleted on failure!
        let colliding_parent = tmp.path().join("colliding-parent");
        let colliding_dest = colliding_parent.join(&store_name);
        fs::create_dir_all(&colliding_dest).unwrap();
        let sentinel = colliding_dest.join("precious.txt");
        fs::write(&sentinel, "do-not-delete").unwrap();
        assert!(
            move_store_in_roots(
                &reg_lock,
                &data_dir,
                std::slice::from_ref(&orig_root),
                git_exe.clone(),
                &old_store,
                &colliding_parent,
            )
            .is_err()
        );
        assert_eq!(
            fs::read_to_string(&sentinel).unwrap(),
            "do-not-delete",
            "pre-existing destination folder must remain untouched"
        );

        // 2. Overlap with display cache root must be rejected.
        let cache_root = crate::local_history_visuals::display_cache_root(&data_dir);
        fs::create_dir_all(&cache_root).unwrap();
        assert!(
            move_store_in_roots(
                &reg_lock,
                &data_dir,
                std::slice::from_ref(&orig_root),
                git_exe.clone(),
                &old_store,
                &cache_root.join("sub"),
            )
            .is_err()
        );

        // 3. Overlap with another store's visuals/thumbs must be rejected.
        let other_store = orig_root.join("other-store");
        let other_thumbs = other_store.join("visuals").join("thumbs");
        fs::create_dir_all(&other_thumbs).unwrap();
        assert!(
            move_store_in_roots(
                &reg_lock,
                &data_dir,
                std::slice::from_ref(&orig_root),
                git_exe.clone(),
                &old_store,
                &other_thumbs,
            )
            .is_err()
        );

        // 4. Unity running (Temp/UnityLockfile exclusively locked) must be rejected.
        let lockfile_path = project.join("Temp/UnityLockfile");
        let _unity_lock_handle = fs::OpenOptions::new()
            .create(true)
            .write(true)
            .share_mode(0)
            .open(&lockfile_path)
            .unwrap();
        let clean_dest = tmp.path().join("clean-dest");
        assert!(
            move_store_in_roots(
                &reg_lock,
                &data_dir,
                std::slice::from_ref(&orig_root),
                git_exe.clone(),
                &old_store,
                &clean_dest,
            )
            .is_err(),
            "move must fail while UnityLockfile is held"
        );
        drop(_unity_lock_handle);
        let _ = fs::remove_file(&lockfile_path);

        // 5. Successful move also rewrites VPM receipts in history-restores!
        let restored_copy = tmp.path().join("restored-copy");
        for d in ["Assets", "Packages", "ProjectSettings"] {
            fs::create_dir_all(restored_copy.join(d)).unwrap();
        }
        fs::write(
            restored_copy.join("ProjectSettings/ProjectVersion.txt"),
            "m_EditorVersion: 2022.3.22f1\n",
        )
        .unwrap();
        fs::write(
            restored_copy.join("Packages/vpm-manifest.json"),
            r#"{"locked":{"com.missing":{"version":"1.0.0"}}}"#,
        )
        .unwrap();
        let receipt_id = "c".repeat(32);
        let _ = vpm::remember(&data_dir, &old_store, &receipt_id, &restored_copy);
        assert_eq!(vpm::pending(&data_dir, &old_store).len(), 1);

        // A retry receipt that can be read but not replaced fails *after* the
        // registry, ledger and first receipt have all switched.
        let mut ledger = ImportLedger::load(&data_dir).unwrap();
        ledger.entries.push(ImportLedgerEntry {
            import_id: "import".into(),
            project_path: project.to_string_lossy().into_owned(),
            tracking_id: None,
            store_path: old_store.to_string_lossy().into_owned(),
            before_point_id: started.capture.point_id.clone(),
            package_names: vec!["example".into()],
            phase: "completed".into(),
            updated_at: utc_now_iso(),
            acknowledged: true,
        });
        ledger.save(&data_dir).unwrap();
        let receipt = data_dir
            .join("history-restores")
            .join(format!("{receipt_id}.json"));
        let retries = data_dir.join("history-restore-retries");
        fs::create_dir_all(&retries).unwrap();
        let retry = retries.join(format!("{receipt_id}.json"));
        fs::copy(&receipt, &retry).unwrap();
        let snapshot = || {
            let mut files = vec![receipt.clone(), retry.clone()];
            for name in ["history_projects.json", "import_ledger.json"] {
                for suffix in ["", ".bak", ".prev", ".initialized"] {
                    files.push(data_dir.join(format!("{name}{suffix}")));
                }
            }
            files
                .into_iter()
                .map(|path| fs::read(path).ok())
                .collect::<Vec<_>>()
        };
        let before = snapshot();
        let lock = fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&retry)
            .unwrap();
        assert!(
            move_store_in_roots_tracked(
                &reg_lock,
                &data_dir,
                std::slice::from_ref(&orig_root),
                git_exe.clone(),
                &old_store,
                &clean_dest,
                None,
            )
            .is_err()
        );
        drop(lock);
        assert_eq!(snapshot(), before);
        assert!(old_store.is_dir());
        assert!(!clean_dest.join(&store_name).exists());
        assert_eq!(vpm::pending(&data_dir, &old_store).len(), 1);

        let (moved, _, tids) = move_store_in_roots_tracked(
            &reg_lock,
            &data_dir,
            std::slice::from_ref(&orig_root),
            git_exe,
            &old_store,
            &clean_dest,
            None,
        )
        .unwrap();
        assert_eq!(tids.len(), 1);
        let new_store = PathBuf::from(&moved.new_store_path);
        assert_eq!(
            ImportLedger::load(&data_dir).unwrap().entries[0].store_path,
            moved.new_store_path
        );
        assert!(vpm::pending(&data_dir, &old_store).is_empty());
        assert_eq!(vpm::pending(&data_dir, &new_store).len(), 1);
    }
}
