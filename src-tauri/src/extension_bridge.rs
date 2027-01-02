//! アプリとブラウザ拡張機能の双方向ブリッジ。
//!
//! 拡張が `POST /extension/bridge/poll` でロングポーリング待機し、アプリからの指示（ライブラリ取得、
//! 購入履歴取得、購入したファイル取得、1 件のダウンロード、ジョブ中止）と、アプリ側の変更通知
//! （`libraryRev` / `purchasesRev` / `routeRev`）をリアルタイムに受け取る。
//!
//! セキュリティ・信頼性境界:
//! - Cookie やパスワードは一切扱わない（拡張がブラウザ自身のセッションで既存の巡回・ダウンロードを行う）。
//! - ローカルパスは拡張へ一切返さない（ダウンロード完了時の配置先パスは `/download-finished` の
//!   アプリ内部処理から本モジュールへ直接渡す）。
//! - 認証は `local_import.rs` の既存ゲート（`chrome-extension://` Origin 検証・固定 + Bearer 認証 +
//!   拡張側の `/extension/hello` サーバー証明）をそのまま使う。
//! - Chrome / Edge など複数ブラウザが同時接続しているときは `clientId` ごとに poll とコマンドを分離し、
//!   選んだ 1 接続にだけ指示と中止を送る。
//! - ワーカー再起動（`sessionId` 変化）・最終報告消失（`activeCommandIds` 欠落）・無応答でも
//!   アプリ側の待機を解除し、取得指示を勝手に再実行しない。

use crate::AppState;
use crate::browser::{FILE_GONE_MESSAGE, LibraryWalkReport};
use crate::commands::FreeFilesReport;
use crate::db;
use crate::progress::ProgressGuard;
use crate::purchase_walk::PurchaseWalkReport;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::time::{Duration, Instant};
use crate::changes::{Change, NotifyChange};
use tauri::{AppHandle, Emitter, Manager};

/// ロングポーリングの最大待機時間。
pub(crate) const POLL_MAX_WAIT_MS: u64 = 20_000;
/// 前回の poll 終了から次の poll 接続まで「接続中」とみなす猶予。
const BRIDGE_GRACE: Duration = Duration::from_secs(15);
/// 待機キューに積める未配送コマンドの上限（1 クライアントあたり）。
const MAX_PENDING_COMMANDS: usize = 64;
/// 保持するクライアント状態の上限。
const MAX_CLIENTS: usize = 16;
/// 同時に拡張へ依頼する 1 件ダウンロードの上限（内蔵ブラウザと同じ 3 件）。
const PARALLEL_DOWNLOADS: usize = 3;
/// 拡張からの進捗・結果が途絶えたときに打ち切る猶予（巡回）。
const WALK_STALL_TIMEOUT: Duration = Duration::from_secs(120);
/// 拡張からのダウンロード進捗が途絶えたときに打ち切る猶予。
const DOWNLOAD_STALL_TIMEOUT: Duration = Duration::from_secs(180);
/// 拡張がコマンドを受け取ってから反応し始めるまでの初回猶予。
const START_TIMEOUT: Duration = Duration::from_secs(20);
/// コマンド受領後、`activeCommandIds` に未反映でも許容する短い猶予。
#[cfg(not(test))]
const MISSING_ACTIVE_GRACE: Duration = Duration::from_secs(4);
#[cfg(test)]
const MISSING_ACTIVE_GRACE: Duration = Duration::from_millis(20);

pub(crate) const EXTENSION_DISCONNECTED_MESSAGE: &str =
    "Chrome / Edge の拡張機能と接続できません。ブラウザを起動した状態で、もう一度お試しください";
pub(crate) const EXTENSION_RELOADED_MESSAGE: &str = "拡張機能が再起動または更新されたため待機を終了しました。結果を確認してから、必要ならもう一度お試しください";
pub(crate) const EXTENSION_LOST_REPORT_MESSAGE: &str = "拡張機能側の処理が終わりましたが、完了の報告が届きませんでした。結果を確認してから、必要ならもう一度お試しください";
pub(crate) const EXTENSION_STALLED_MESSAGE: &str =
    "拡張機能からの応答が途絶えたため待機を終了しました。ブラウザ側の状況を確認してください";
pub(crate) const EXTENSION_LOGIN_MESSAGE: &str =
    "ログインの期限が切れています。ブラウザで BOOTH にログインしてから、もう一度押してください";
pub(crate) const EXTENSION_AGE_MESSAGE: &str =
    "年齢確認は自動では通過しません。ブラウザで自分で確認してから、もう一度押してください";
pub(crate) const EXTENSION_DOWNLOAD_FAILED: &str =
    "ダウンロードできませんでした。ブラウザで BOOTH にログインしているか確認してください";
pub(crate) const EXTENSION_WALK_BUSY_LIBRARY: &str = "ライブラリのインポート中です";
pub(crate) const EXTENSION_WALK_BUSY_PURCHASES: &str = "購入履歴の読み込み中です";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WalkKind {
    Library,
    Purchases,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BridgeCommand {
    pub id: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub force_full: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub booth_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub downloadable_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_command_id: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PollRequest {
    #[serde(default)]
    pub since_library_rev: Option<u64>,
    #[serde(default)]
    pub since_purchases_rev: Option<u64>,
    #[serde(default)]
    pub since_route_rev: Option<u64>,
    #[serde(default)]
    pub wait_ms: Option<u64>,
    #[serde(default)]
    pub client_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub active_command_ids: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ReportRequest {
    pub command_id: String,
    pub kind: String,
    #[serde(default)]
    pub client_id: Option<String>,
    #[serde(default)]
    pub phase: Option<String>,
    #[serde(default)]
    pub current: Option<u32>,
    #[serde(default)]
    pub total: Option<u32>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub received: Option<u64>,
    #[serde(default)]
    pub total_bytes: Option<u64>,
    #[serde(default)]
    pub ok: Option<bool>,
    #[serde(default)]
    pub cancelled: Option<bool>,
    #[serde(default)]
    pub notice: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub error_kind: Option<String>,
    #[serde(default)]
    pub pages: Option<u32>,
    #[serde(default)]
    pub products: Option<u32>,
    #[serde(default)]
    pub inserted: Option<u32>,
    #[serde(default)]
    pub updated: Option<u32>,
    #[serde(default)]
    pub unchanged: Option<u32>,
    #[serde(default)]
    pub stopped_early: Option<bool>,
    #[serde(default)]
    pub added: Option<u32>,
    #[serde(default)]
    pub removed: Option<u32>,
    #[serde(default)]
    pub details: Option<u32>,
    #[serde(default)]
    pub skipped_details: Option<u32>,
    #[serde(default)]
    pub files: Option<u32>,
    #[serde(default)]
    pub named_files: Option<u32>,
    #[serde(default)]
    pub unnamed_files: Option<u32>,
}

#[derive(Debug, Clone)]
pub(crate) enum BridgeEvent {
    Progress {
        current: u32,
        total: u32,
        message: String,
    },
    DownloadProgress {
        phase: String,
        message: String,
        received: Option<u64>,
        total: Option<u64>,
    },
    Result(CommandResult),
    DownloadPlaced(Result<String, String>),
}

#[derive(Debug, Clone, Default)]
pub(crate) struct CommandResult {
    pub ok: bool,
    pub cancelled: bool,
    pub notice: String,
    pub error: Option<String>,
    pub error_kind: Option<String>,
    pub pages: u32,
    pub products: u32,
    pub inserted: u32,
    pub updated: u32,
    pub unchanged: u32,
    pub stopped_early: bool,
    pub added: u32,
    pub removed: u32,
    pub details: u32,
    pub skipped_details: u32,
    pub files: u32,
    pub named_files: u32,
    pub unnamed_files: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionUnityOpen {
    pub path: String,
    pub booth_id: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BoothFileStatus {
    booth_id: String,
    variation: String,
    filename: String,
    phase: String,
    message: String,
    path: Option<String>,
    received: Option<u64>,
    total: Option<u64>,
}

struct ClientState {
    active_poll_id: Option<u64>,
    last_seen: Instant,
    session_id: Option<String>,
    pending_commands: VecDeque<BridgeCommand>,
}

struct Inflight {
    sender: mpsc::Sender<BridgeEvent>,
    client_id: String,
    session_id: Option<String>,
    last_activity: Instant,
    acknowledged_at: Option<Instant>,
    completed: bool,
}

struct ActiveWalk {
    command_id: String,
    client_id: String,
    kind: WalkKind,
}

struct Inner {
    library_rev: u64,
    purchases_rev: u64,
    route_rev: u64,
    announced_connected: bool,
    disconnect_watcher_scheduled: bool,
    clients: HashMap<String, ClientState>,
    inflight: HashMap<String, Inflight>,
    active_walk: Option<ActiveWalk>,
    active_downloads: HashSet<String>,
    download_slots_in_use: usize,
}

impl Default for Inner {
    fn default() -> Self {
        Self {
            library_rev: 1,
            purchases_rev: 1,
            route_rev: 1,
            announced_connected: false,
            disconnect_watcher_scheduled: false,
            clients: HashMap::new(),
            inflight: HashMap::new(),
            active_walk: None,
            active_downloads: HashSet::new(),
            download_slots_in_use: 0,
        }
    }
}

impl Inner {
    fn any_connected(&self) -> bool {
        self.clients.values().any(|client| {
            client.active_poll_id.is_some() || client.last_seen.elapsed() <= BRIDGE_GRACE
        })
    }

    fn pick_target_client(&self) -> Option<String> {
        // 1. 現在 poll 待機中のクライアントの中で最も新しいものを優先
        let active = self
            .clients
            .iter()
            .filter(|(_, c)| c.active_poll_id.is_some())
            .max_by_key(|(_, c)| c.last_seen)
            .map(|(id, _)| id.clone());
        if active.is_some() {
            return active;
        }
        // 2. 次点で猶予時間内に接続していたクライアントの中で最も新しいもの
        self.clients
            .iter()
            .filter(|(_, c)| c.last_seen.elapsed() <= BRIDGE_GRACE)
            .max_by_key(|(_, c)| c.last_seen)
            .map(|(id, _)| id.clone())
    }

    fn prune_stale_clients(&mut self) {
        if self.clients.len() <= MAX_CLIENTS {
            return;
        }
        let mut stale: Vec<(String, Instant)> = self
            .clients
            .iter()
            .filter(|(_, c)| c.active_poll_id.is_none() && c.pending_commands.is_empty())
            .map(|(id, c)| (id.clone(), c.last_seen))
            .collect();
        stale.sort_by_key(|(_, seen)| *seen);
        let remove_count = self.clients.len().saturating_sub(MAX_CLIENTS);
        for (id, _) in stale.into_iter().take(remove_count) {
            self.clients.remove(&id);
        }
    }
}

pub struct ExtensionBridge {
    pub(crate) instance_id: String,
    inner: Arc<Mutex<Inner>>,
    notify: Arc<Condvar>,
    slots_cv: Arc<Condvar>,
    next_id: AtomicU64,
}

impl Default for ExtensionBridge {
    fn default() -> Self {
        Self::new()
    }
}

fn sanitize_id(raw: Option<&str>, fallback: &str) -> String {
    let trimmed = raw.unwrap_or("").trim();
    if trimmed.is_empty()
        || trimmed.len() > 64
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        fallback.to_string()
    } else {
        trimmed.to_string()
    }
}

impl ExtensionBridge {
    pub fn new() -> Self {
        // The extension worker and its completed-command cache can outlive the app.
        let mut nonce = [0; 16];
        getrandom::fill(&mut nonce).expect("OS entropy");
        Self {
            instance_id: format!("{:032x}", u128::from_le_bytes(nonce)),
            inner: Arc::new(Mutex::new(Inner::default())),
            notify: Arc::new(Condvar::new()),
            slots_cv: Arc::new(Condvar::new()),
            next_id: AtomicU64::new(1),
        }
    }

    fn next_command_id(&self, prefix: &str) -> String {
        let seq = self.next_id.fetch_add(1, Ordering::SeqCst);
        format!("{prefix}-{}-{seq}", self.instance_id)
    }

    pub fn is_connected(&self) -> bool {
        let Ok(guard) = self.inner.lock() else {
            return false;
        };
        guard.any_connected()
    }

    pub fn library_walk_running(&self) -> bool {
        self.inner
            .lock()
            .map(|guard| guard.active_walk.is_some())
            .unwrap_or(false)
    }

    pub fn purchase_walk_running(&self) -> bool {
        self.inner
            .lock()
            .map(|guard| {
                guard
                    .active_walk
                    .as_ref()
                    .is_some_and(|walk| walk.kind == WalkKind::Purchases)
            })
            .unwrap_or(false)
    }

    pub fn notify_library_changed(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.library_rev = guard.library_rev.saturating_add(1);
            self.notify.notify_all();
        }
    }

    pub fn notify_purchases_changed(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.purchases_rev = guard.purchases_rev.saturating_add(1);
            self.notify.notify_all();
        }
    }

    pub fn notify_route_changed(&self) -> u64 {
        if let Ok(mut guard) = self.inner.lock() {
            guard.route_rev = guard.route_rev.saturating_add(1);
            let rev = guard.route_rev;
            self.notify.notify_all();
            rev
        } else {
            1
        }
    }

    pub fn route_rev(&self) -> u64 {
        self.inner.lock().map(|guard| guard.route_rev).unwrap_or(1)
    }

    fn schedule_disconnect_watch(&self, app: AppHandle) {
        let should_spawn = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            if guard.disconnect_watcher_scheduled || !guard.announced_connected {
                false
            } else {
                guard.disconnect_watcher_scheduled = true;
                true
            }
        };
        if !should_spawn {
            return;
        }
        let inner = self.inner.clone();
        let _ = std::thread::Builder::new()
            .name("vrclibman-ext-watch".into())
            .spawn(move || {
                loop {
                    std::thread::sleep(Duration::from_secs(2));
                    let action = {
                        let Ok(mut guard) = inner.lock() else {
                            return;
                        };
                        if !guard.announced_connected {
                            guard.disconnect_watcher_scheduled = false;
                            return;
                        }
                        if guard.clients.values().any(|c| c.active_poll_id.is_some()) {
                            // 誰かがアクティブに待機中なら監視を一旦終了（次の poll 終了時に再スケジュール）。
                            guard.disconnect_watcher_scheduled = false;
                            return;
                        }
                        if !guard.any_connected() {
                            guard.announced_connected = false;
                            guard.disconnect_watcher_scheduled = false;
                            true
                        } else {
                            false
                        }
                    };
                    if action {
                        app.notify_change(Change::Extension(false));
                        return;
                    }
                }
            });
    }

    /// 拡張のロングポーリングを待機し、コマンドまたは変更があれば即応答 JSON を返す。
    /// `read_route_downloads` は待機を終えて応答を組み立てる直前に呼び、古い自動整理設定を返さない。
    pub(crate) fn poll<F>(
        &self,
        app: Option<&AppHandle>,
        request: PollRequest,
        read_route_downloads: F,
    ) -> Value
    where
        F: Fn() -> bool,
    {
        let wait_ms = request
            .wait_ms
            .unwrap_or(POLL_MAX_WAIT_MS)
            .min(POLL_MAX_WAIT_MS);
        let client_id = sanitize_id(request.client_id.as_deref(), "default");
        let session_id = request
            .session_id
            .as_deref()
            .map(|s| sanitize_id(Some(s), ""))
            .filter(|s| !s.is_empty());
        let active_reported: Option<HashSet<String>> = request.active_command_ids.map(|list| {
            list.into_iter()
                .filter(|id| !id.is_empty() && id.len() <= 64)
                .take(64)
                .collect()
        });
        let poll_id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let deadline = Instant::now() + Duration::from_millis(wait_ms);

        let mut abandoned: Vec<(mpsc::Sender<BridgeEvent>, &'static str)> = Vec::new();
        let should_emit_connected = {
            let Ok(mut guard) = self.inner.lock() else {
                return json!({
                    "commands": [],
                    "libraryRev": 1,
                    "purchasesRev": 1,
                    "routeRev": 1,
                    "routeDownloads": read_route_downloads(),
                });
            };
            let was_connected = guard.announced_connected;
            let now = Instant::now();
            let entry = guard
                .clients
                .entry(client_id.clone())
                .or_insert_with(|| ClientState {
                    active_poll_id: None,
                    last_seen: now,
                    session_id: session_id.clone(),
                    pending_commands: VecDeque::new(),
                });
            entry.active_poll_id = Some(poll_id);
            entry.last_seen = now;
            if session_id.is_some() {
                entry.session_id = session_id.clone();
            }
            guard.announced_connected = true;
            guard.prune_stale_clients();

            // 同じクライアントに割り当て済みの inflight について、ワーカー再起動（sessionId 変化）や
            // 最終報告消失（activeCommandIds に含まれない）を検出して待機を即解除する（再実行はしない）。
            for (cmd_id, inflight) in guard.inflight.iter_mut() {
                if inflight.completed || inflight.client_id != client_id {
                    continue;
                }
                let Some(ack_at) = inflight.acknowledged_at else {
                    continue;
                };
                if let (Some(expected_sess), Some(current_sess)) =
                    (inflight.session_id.as_deref(), session_id.as_deref())
                    && expected_sess != current_sess
                {
                    inflight.completed = true;
                    abandoned.push((inflight.sender.clone(), EXTENSION_RELOADED_MESSAGE));
                    continue;
                }
                if let Some(ref reported) = active_reported
                    && ack_at.elapsed() >= MISSING_ACTIVE_GRACE
                    && !reported.contains(cmd_id)
                {
                    inflight.completed = true;
                    abandoned.push((inflight.sender.clone(), EXTENSION_LOST_REPORT_MESSAGE));
                }
            }

            // 同一クライアントの古い待機中 poll だけを起床させて置き換える。
            self.notify.notify_all();
            !was_connected
        };

        for (sender, message) in abandoned {
            let _ = sender.send(BridgeEvent::Result(CommandResult {
                ok: false,
                error: Some(message.into()),
                ..Default::default()
            }));
        }
        if should_emit_connected && let Some(app) = app {
            app.notify_change(Change::Extension(true));
        }

        let Ok(mut guard) = self.inner.lock() else {
            return json!({
                "commands": [],
                "libraryRev": 1,
                "purchasesRev": 1,
                "routeRev": 1,
                "routeDownloads": read_route_downloads(),
            });
        };

        let start_route_rev = request.since_route_rev.unwrap_or(guard.route_rev);
        let superseded = loop {
            let Some(client) = guard.clients.get(&client_id) else {
                break true;
            };
            if client.active_poll_id != Some(poll_id) {
                break true;
            }
            let has_commands = !client.pending_commands.is_empty();
            let lib_changed = request
                .since_library_rev
                .is_some_and(|rev| rev != guard.library_rev);
            let pur_changed = request
                .since_purchases_rev
                .is_some_and(|rev| rev != guard.purchases_rev);
            let route_changed = guard.route_rev != start_route_rev;
            if has_commands || lib_changed || pur_changed || route_changed || wait_ms == 0 {
                break false;
            }
            let now = Instant::now();
            if now >= deadline {
                break false;
            }
            let remaining = deadline.saturating_duration_since(now);
            let Ok((next_guard, _)) = self.notify.wait_timeout(guard, remaining) else {
                return json!({
                    "commands": [],
                    "libraryRev": 1,
                    "purchasesRev": 1,
                    "routeRev": 1,
                    "routeDownloads": read_route_downloads(),
                });
            };
            guard = next_guard;
        };

        let commands: Vec<BridgeCommand> = if superseded {
            Vec::new()
        } else {
            let mut taken = Vec::new();
            let current_session = guard
                .clients
                .get(&client_id)
                .and_then(|c| c.session_id.clone());
            if let Some(client) = guard.clients.get_mut(&client_id) {
                while let Some(cmd) = client.pending_commands.pop_front() {
                    taken.push(cmd);
                }
            }
            for cmd in &taken {
                if let Some(entry) = guard.inflight.get_mut(&cmd.id) {
                    entry.acknowledged_at = Some(Instant::now());
                    entry.last_activity = Instant::now();
                    if current_session.is_some() {
                        entry.session_id = current_session.clone();
                    }
                }
            }
            taken
        };

        let mut need_disconnect_watch = false;
        if let Some(client) = guard.clients.get_mut(&client_id)
            && client.active_poll_id == Some(poll_id)
        {
            client.active_poll_id = None;
            client.last_seen = Instant::now();
        }
        if !guard.clients.values().any(|c| c.active_poll_id.is_some()) {
            need_disconnect_watch = true;
        }
        let library_rev = guard.library_rev;
        let purchases_rev = guard.purchases_rev;
        let route_rev = guard.route_rev;
        drop(guard);

        if need_disconnect_watch && let Some(app) = app {
            self.schedule_disconnect_watch(app.clone());
        }

        // 待機を終えて応答する直前に最新の自動整理設定を読む（古い設定を返さない）。
        let route_downloads = read_route_downloads();

        let mut payload = json!({
            "commands": commands,
            "instanceId": self.instance_id,
            "libraryRev": library_rev,
            "purchasesRev": purchases_rev,
            "routeRev": route_rev,
            "routeDownloads": route_downloads,
        });
        if superseded {
            payload["superseded"] = Value::Bool(true);
        }
        payload
    }

    /// 拡張からの進捗・結果報告を受け取る。
    pub(crate) fn report(&self, report: ReportRequest) -> Result<(), String> {
        let command_id = report.command_id.trim();
        if command_id.is_empty() || command_id.len() > 64 {
            return Err("コマンドIDを読めません".into());
        }
        let is_result = report.kind == "result";
        let event = match report.kind.as_str() {
            "progress" => BridgeEvent::Progress {
                current: report.current.unwrap_or(0),
                total: report.total.unwrap_or(0),
                message: truncate_text(report.message.unwrap_or_default(), 200),
            },
            "download-progress" => BridgeEvent::DownloadProgress {
                phase: report.phase.unwrap_or_else(|| "receiving".into()),
                message: truncate_text(
                    report.message.unwrap_or_else(|| "ダウンロード中".into()),
                    200,
                ),
                received: report.received,
                total: report.total_bytes,
            },
            "result" => BridgeEvent::Result(CommandResult {
                ok: report.ok.unwrap_or(false),
                cancelled: report.cancelled.unwrap_or(false),
                notice: truncate_text(report.notice.unwrap_or_default(), 400),
                error: report.error.map(|e| truncate_text(e, 400)),
                error_kind: report.error_kind.map(|e| truncate_text(e, 40)),
                pages: report.pages.unwrap_or(0),
                products: report.products.unwrap_or(0),
                inserted: report.inserted.unwrap_or(0),
                updated: report.updated.unwrap_or(0),
                unchanged: report.unchanged.unwrap_or(0),
                stopped_early: report.stopped_early.unwrap_or(false),
                added: report.added.unwrap_or(0),
                removed: report.removed.unwrap_or(0),
                details: report.details.unwrap_or(0),
                skipped_details: report.skipped_details.unwrap_or(0),
                files: report.files.unwrap_or(0),
                named_files: report.named_files.unwrap_or(0),
                unnamed_files: report.unnamed_files.unwrap_or(0),
            }),
            _ => return Err("報告の種類が不正です".into()),
        };

        let sender = {
            let Ok(mut guard) = self.inner.lock() else {
                return Err("内部状態をロックできません".into());
            };
            if let Some(cid) = report
                .client_id
                .as_deref()
                .map(|s| sanitize_id(Some(s), ""))
                .filter(|s| !s.is_empty())
                && let Some(client) = guard.clients.get_mut(&cid)
            {
                client.last_seen = Instant::now();
            }
            guard.inflight.get_mut(command_id).map(|entry| {
                if entry.acknowledged_at.is_none() {
                    entry.acknowledged_at = Some(Instant::now());
                }
                entry.last_activity = Instant::now();
                if is_result {
                    entry.completed = true;
                }
                entry.sender.clone()
            })
        };
        if let Some(sender) = sender {
            let _ = sender.send(event);
        }
        Ok(())
    }

    /// `/download-finished` から配置完了パス（または失敗理由）を直接渡す。
    /// 拡張への HTTP 応答にはパスを含めず、アプリ内部だけで完結させる。
    pub(crate) fn complete_download(&self, command_id: &str, outcome: Result<String, String>) {
        let sender = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            guard.inflight.get_mut(command_id).map(|entry| {
                if entry.acknowledged_at.is_none() {
                    entry.acknowledged_at = Some(Instant::now());
                }
                entry.last_activity = Instant::now();
                entry.completed = true;
                entry.sender.clone()
            })
        };
        if let Some(sender) = sender {
            let _ = sender.send(BridgeEvent::DownloadPlaced(outcome));
        }
    }

    /// ペアリングコード再生成時などに接続状態をリセットし、待機中のコマンドを中断させる。
    pub fn reset(&self, app: Option<&AppHandle>) {
        let senders: Vec<mpsc::Sender<BridgeEvent>> = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            guard.clients.clear();
            guard.announced_connected = false;
            guard.active_walk = None;
            let list = guard
                .inflight
                .drain()
                .map(|(_, entry)| entry.sender)
                .collect();
            self.notify.notify_all();
            list
        };
        for sender in senders {
            let _ = sender.send(BridgeEvent::Result(CommandResult {
                ok: false,
                error: Some(EXTENSION_DISCONNECTED_MESSAGE.into()),
                ..Default::default()
            }));
        }
        if let Some(app) = app {
            app.notify_change(Change::Extension(false));
        }
    }

    fn enqueue_command(
        &self,
        command: BridgeCommand,
    ) -> Result<(String, mpsc::Receiver<BridgeEvent>), String> {
        let (tx, rx) = mpsc::channel();
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "内部状態をロックできません".to_string())?;
        let Some(target_client) = guard.pick_target_client() else {
            return Err(EXTENSION_DISCONNECTED_MESSAGE.into());
        };
        let session_id = guard
            .clients
            .get(&target_client)
            .and_then(|c| c.session_id.clone());
        let client = guard
            .clients
            .get_mut(&target_client)
            .ok_or_else(|| EXTENSION_DISCONNECTED_MESSAGE.to_string())?;
        if client.pending_commands.len() >= MAX_PENDING_COMMANDS {
            return Err(
                "拡張機能への指示が混み合っています。少し待ってからもう一度お試しください".into(),
            );
        }
        let id = command.id.clone();
        client.pending_commands.push_back(command);
        guard.inflight.insert(
            id,
            Inflight {
                sender: tx,
                client_id: target_client.clone(),
                session_id,
                last_activity: Instant::now(),
                acknowledged_at: None,
                completed: false,
            },
        );
        self.notify.notify_all();
        Ok((target_client, rx))
    }

    fn finish_inflight(&self, command_id: &str) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(entry) = guard.inflight.remove(command_id)
                && let Some(client) = guard.clients.get_mut(&entry.client_id)
            {
                client.pending_commands.retain(|cmd| cmd.id != command_id);
            } else {
                for client in guard.clients.values_mut() {
                    client.pending_commands.retain(|cmd| cmd.id != command_id);
                }
            }
        }
    }

    fn check_liveness(
        &self,
        command_id: &str,
        started_at: Instant,
        stall_limit: Duration,
    ) -> Result<(), String> {
        let Ok(guard) = self.inner.lock() else {
            return Err("内部状態をロックできません".into());
        };
        let Some(entry) = guard.inflight.get(command_id) else {
            return Ok(());
        };
        if entry.acknowledged_at.is_none() && started_at.elapsed() >= START_TIMEOUT {
            return Err(EXTENSION_DISCONNECTED_MESSAGE.into());
        }
        if entry.acknowledged_at.is_some() && entry.last_activity.elapsed() >= stall_limit {
            let client_alive = guard.clients.get(&entry.client_id).is_some_and(|c| {
                c.active_poll_id.is_some() || c.last_seen.elapsed() <= BRIDGE_GRACE
            });
            return Err(if client_alive {
                EXTENSION_STALLED_MESSAGE.into()
            } else {
                EXTENSION_DISCONNECTED_MESSAGE.into()
            });
        }
        Ok(())
    }

    fn claim_walk(&self, command_id: &str, client_id: &str, kind: WalkKind) -> Result<(), String> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "内部状態をロックできません".to_string())?;
        if let Some(active) = &guard.active_walk {
            return Err(match active.kind {
                WalkKind::Library => EXTENSION_WALK_BUSY_LIBRARY.into(),
                WalkKind::Purchases => EXTENSION_WALK_BUSY_PURCHASES.into(),
            });
        }
        guard.active_walk = Some(ActiveWalk {
            command_id: command_id.to_string(),
            client_id: client_id.to_string(),
            kind,
        });
        Ok(())
    }

    fn check_walk_available(&self) -> Result<(), String> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| "内部状態をロックできません".to_string())?;
        if let Some(active) = &guard.active_walk {
            return Err(match active.kind {
                WalkKind::Library => EXTENSION_WALK_BUSY_LIBRARY.into(),
                WalkKind::Purchases => EXTENSION_WALK_BUSY_PURCHASES.into(),
            });
        }
        Ok(())
    }

    fn release_walk(&self, command_id: &str) {
        if let Ok(mut guard) = self.inner.lock()
            && guard
                .active_walk
                .as_ref()
                .is_some_and(|walk| walk.command_id == command_id)
        {
            guard.active_walk = None;
        }
    }

    /// 実行中のジョブの中止を、そのジョブを受け取ったクライアントにだけ送る。
    pub(crate) fn request_cancel(&self, kind: Option<WalkKind>) {
        let target = {
            let Ok(guard) = self.inner.lock() else {
                return;
            };
            guard.active_walk.as_ref().and_then(|walk| {
                if kind.is_none() || kind == Some(walk.kind) {
                    Some((walk.command_id.clone(), walk.client_id.clone()))
                } else {
                    None
                }
            })
        };
        let Some((target_id, target_client)) = target else {
            return;
        };
        let cmd = BridgeCommand {
            id: self.next_command_id("cancel"),
            kind: "cancel-job".into(),
            mode: None,
            force_full: None,
            booth_id: None,
            downloadable_id: None,
            variation: None,
            filename: None,
            title: None,
            target_command_id: Some(target_id.clone()),
        };
        let mut cancel_sender = None;
        if let Ok(mut guard) = self.inner.lock() {
            // まだクライアントへ配送前（未受領）なら、キューから抜いて即キャンセル完了にする。
            let removed_pending = guard
                .clients
                .get_mut(&target_client)
                .map(|client| {
                    let before = client.pending_commands.len();
                    client.pending_commands.retain(|c| c.id != target_id);
                    client.pending_commands.len() < before
                })
                .unwrap_or(false);
            if removed_pending {
                if let Some(entry) = guard.inflight.get_mut(&target_id) {
                    entry.completed = true;
                    cancel_sender = Some(entry.sender.clone());
                }
            } else if let Some(client) = guard.clients.get_mut(&target_client)
                && client.pending_commands.len() < MAX_PENDING_COMMANDS
            {
                client.pending_commands.push_back(cmd);
            }
            self.notify.notify_all();
        }
        if let Some(sender) = cancel_sender {
            let _ = sender.send(BridgeEvent::Result(CommandResult {
                ok: false,
                cancelled: true,
                ..Default::default()
            }));
        }
    }

    fn claim_download_key(&self, key: &str) -> Result<(), String> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "内部状態をロックできません".to_string())?;
        if !guard.active_downloads.insert(key.to_string()) {
            return Err(db::BROWSER_SAME_FILE_MESSAGE.into());
        }
        Ok(())
    }

    fn release_download_key(&self, key: &str) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.active_downloads.remove(key);
        }
    }

    fn acquire_download_slot<F: FnOnce()>(&self, on_queued: F) -> Result<(), String> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "内部状態をロックできません".to_string())?;
        if guard.download_slots_in_use >= PARALLEL_DOWNLOADS {
            on_queued();
            while guard.download_slots_in_use >= PARALLEL_DOWNLOADS {
                guard = self
                    .slots_cv
                    .wait(guard)
                    .map_err(|_| "ダウンロードの順番待ちを続けられません".to_string())?;
            }
        }
        guard.download_slots_in_use += 1;
        Ok(())
    }

    fn release_download_slot(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.download_slots_in_use = guard.download_slots_in_use.saturating_sub(1);
            self.slots_cv.notify_one();
        }
    }
}

fn truncate_text(text: String, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

#[derive(Clone, Copy)]
pub(crate) enum DownloadSource {
    Screen,
    Agent,
}

impl DownloadSource {
    // Select the destination once, before moving the request into a worker.
    // The web board already keys its entries by product, variation and file.
    fn reporter(self, app: &AppHandle) -> impl Fn(&AppHandle, BoothFileStatus) + use<> {
        #[cfg(feature = "uno-host")]
        let desktop = app
            .try_state::<crate::changes::DesktopEvents>()
            .map(|s| s.inner().clone());
        #[cfg(feature = "uno-host")]
        let agent = (desktop.is_some() && matches!(self, Self::Agent))
            .then(libmanor_host::AgentDownload::start);
        #[cfg(not(feature = "uno-host"))]
        let _ = app;
        move |app: &AppHandle, status: BoothFileStatus| {
            #[cfg(feature = "uno-host")]
            if let Some(sink) = &desktop {
                if let Some(agent) = &agent {
                    agent.report(&status.phase, status.received, status.total);
                } else {
                    sink.download(&status.phase, status.received, status.total);
                }
                return;
            }
            let _ = app.emit("booth-file-download", status);
        }
    }
}

fn ensure_bridge_ready(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    if !state.extension_bridge.is_connected() {
        return Err(EXTENSION_DISCONNECTED_MESSAGE.into());
    }
    Ok(())
}

/// 拡張機能経由で BOOTH ライブラリを巡回する（アプリ画面・アセット更新・404 更新から呼ばれる）。
pub async fn import_library(
    app: AppHandle,
    incremental: bool,
) -> Result<LibraryWalkReport, String> {
    ensure_bridge_ready(&app)?;
    let state = app.state::<AppState>();
    state.extension_bridge.check_walk_available()?;
    let command_id = state.extension_bridge.next_command_id("lib");

    let command = BridgeCommand {
        id: command_id.clone(),
        kind: "import-library".into(),
        mode: Some(if incremental { "new" } else { "full" }.into()),
        force_full: None,
        booth_id: None,
        downloadable_id: None,
        variation: None,
        filename: None,
        title: None,
        target_command_id: None,
    };
    let (assigned_client, rx) = state.extension_bridge.enqueue_command(command)?;
    if let Err(err) =
        state
            .extension_bridge
            .claim_walk(&command_id, &assigned_client, WalkKind::Library)
    {
        state.extension_bridge.finish_inflight(&command_id);
        return Err(err);
    }

    let app_for_wait = app.clone();
    let cmd_for_wait = command_id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let progress = ProgressGuard::new(app_for_wait.clone(), "booth-library");
        progress.update(
            0,
            0,
            if incremental {
                "拡張機能で新しい商品を確かめています…"
            } else {
                "拡張機能でライブラリを読み込んでいます…"
            },
        );
        let started_at = Instant::now();
        let outcome = loop {
            match rx.recv_timeout(Duration::from_secs(3)) {
                Ok(BridgeEvent::Progress {
                    current,
                    total,
                    message,
                }) => {
                    let msg = if message.is_empty() {
                        "拡張機能でライブラリを読み込んでいます…".to_string()
                    } else {
                        message
                    };
                    progress.update(current, total, msg);
                }
                Ok(BridgeEvent::Result(res)) => break Ok(res),
                Ok(BridgeEvent::DownloadProgress { .. } | BridgeEvent::DownloadPlaced(_)) => {}
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    let state = app_for_wait.state::<AppState>();
                    if let Err(err) = state.extension_bridge.check_liveness(
                        &cmd_for_wait,
                        started_at,
                        WALK_STALL_TIMEOUT,
                    ) {
                        break Err(err);
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    break Err(EXTENSION_DISCONNECTED_MESSAGE.into());
                }
            }
        };
        let state = app_for_wait.state::<AppState>();
        state.extension_bridge.finish_inflight(&cmd_for_wait);
        state.extension_bridge.release_walk(&cmd_for_wait);
        match outcome {
            Ok(res) => {
                if res.cancelled {
                    progress.cancel("ライブラリの取り込みを中止しました");
                } else if !res.ok && res.notice.is_empty() {
                    let message = res
                        .error
                        .unwrap_or_else(|| "ライブラリの読み込みに失敗しました".into());
                    progress.fail(message.clone());
                    return Err(message);
                } else if !res.notice.is_empty() {
                    progress.done(res.notice.clone());
                } else {
                    progress.done(format!(
                        "読み込み完了（追加 {} / 更新 {} 件）",
                        res.inserted, res.updated
                    ));
                }
                Ok(LibraryWalkReport {
                    products: res.products,
                    files: res.files,
                    named_files: res.named_files,
                    unnamed_files: res.unnamed_files,
                    pages: res.pages,
                    cancelled: res.cancelled,
                    notice: res.notice,
                    inserted: res.inserted,
                    updated: res.updated,
                    unchanged: res.unchanged,
                    classifying: false,
                    incremental,
                    stopped_early: res.stopped_early,
                    scanned_files: 0,
                    linked_files: 0,
                })
            }
            Err(err) => {
                progress.fail(err.clone());
                Err(err)
            }
        }
    })
    .await
    .map_err(|err| format!("ライブラリの読み込みを完了できませんでした: {err}"))?
}

/// 拡張機能経由で BOOTH 購入履歴を読み込む。
pub async fn import_purchases(
    app: AppHandle,
    force_full: bool,
) -> Result<PurchaseWalkReport, String> {
    ensure_bridge_ready(&app)?;
    let state = app.state::<AppState>();
    state.extension_bridge.check_walk_available()?;
    let command_id = state.extension_bridge.next_command_id("pur");

    let command = BridgeCommand {
        id: command_id.clone(),
        kind: "import-purchases".into(),
        mode: None,
        force_full: Some(force_full),
        booth_id: None,
        downloadable_id: None,
        variation: None,
        filename: None,
        title: None,
        target_command_id: None,
    };
    let (assigned_client, rx) = state.extension_bridge.enqueue_command(command)?;
    if let Err(err) =
        state
            .extension_bridge
            .claim_walk(&command_id, &assigned_client, WalkKind::Purchases)
    {
        state.extension_bridge.finish_inflight(&command_id);
        return Err(err);
    }

    let app_for_wait = app.clone();
    let cmd_for_wait = command_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let progress = ProgressGuard::new(app_for_wait.clone(), "booth-purchases");
        progress.update(0, 0, "拡張機能で購入履歴を読み込んでいます…");
        let started_at = Instant::now();
        let outcome = loop {
            match rx.recv_timeout(Duration::from_secs(3)) {
                Ok(BridgeEvent::Progress {
                    current,
                    total,
                    message,
                }) => {
                    let msg = if message.is_empty() {
                        "拡張機能で購入履歴を読み込んでいます…".to_string()
                    } else {
                        message
                    };
                    progress.update(current, total, msg);
                }
                Ok(BridgeEvent::Result(res)) => break Ok(res),
                Ok(BridgeEvent::DownloadProgress { .. } | BridgeEvent::DownloadPlaced(_)) => {}
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    let state = app_for_wait.state::<AppState>();
                    if let Err(err) = state.extension_bridge.check_liveness(
                        &cmd_for_wait,
                        started_at,
                        WALK_STALL_TIMEOUT,
                    ) {
                        break Err(err);
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    break Err(EXTENSION_DISCONNECTED_MESSAGE.into());
                }
            }
        };
        let state = app_for_wait.state::<AppState>();
        state.extension_bridge.finish_inflight(&cmd_for_wait);
        state.extension_bridge.release_walk(&cmd_for_wait);
        match outcome {
            Ok(res) => {
                if res.cancelled {
                    progress.cancel("購入履歴の読み込みを中止しました");
                } else if !res.ok && res.notice.is_empty() {
                    let message = res
                        .error
                        .unwrap_or_else(|| "購入履歴の読み込みに失敗しました".into());
                    progress.fail(message.clone());
                    return Err(message);
                } else if !res.notice.is_empty() {
                    progress.done(res.notice.clone());
                } else {
                    progress.done(format!("購入履歴の読み込み完了（詳細 {} 件）", res.details));
                }
                Ok(PurchaseWalkReport {
                    pages: res.pages,
                    added: res.added,
                    removed: res.removed,
                    details: res.details,
                    skipped_details: res.skipped_details,
                    cancelled: res.cancelled,
                    notice: res.notice,
                })
            }
            Err(err) => {
                progress.fail(err.clone());
                Err(err)
            }
        }
    })
    .await
    .map_err(|err| format!("購入履歴の読み込みを完了できませんでした: {err}"))?;

    app.notify_change(Change::Purchases);
    result
}

/// 拡張機能経由で 1 商品の「購入したファイル」をライブラリ先頭 3 ページから取得する。
pub async fn fetch_purchased_files(
    app: AppHandle,
    booth_id: String,
) -> Result<FreeFilesReport, String> {
    ensure_bridge_ready(&app)?;
    let state = app.state::<AppState>();
    let command_id = state.extension_bridge.next_command_id("pf");
    let command = BridgeCommand {
        id: command_id.clone(),
        kind: "fetch-purchased-files".into(),
        mode: None,
        force_full: None,
        booth_id: Some(booth_id.clone()),
        downloadable_id: None,
        variation: None,
        filename: None,
        title: None,
        target_command_id: None,
    };
    let (_, rx) = state.extension_bridge.enqueue_command(command)?;
    let app_for_wait = app.clone();
    let cmd_for_wait = command_id.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let started_at = Instant::now();
        let outcome = loop {
            match rx.recv_timeout(Duration::from_secs(3)) {
                Ok(BridgeEvent::Result(res)) => break Ok(res),
                Ok(_) => {}
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    let state = app_for_wait.state::<AppState>();
                    if let Err(err) = state.extension_bridge.check_liveness(
                        &cmd_for_wait,
                        started_at,
                        Duration::from_secs(60),
                    ) {
                        break Err(err);
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    break Err(EXTENSION_DISCONNECTED_MESSAGE.into());
                }
            }
        };
        app_for_wait
            .state::<AppState>()
            .extension_bridge
            .finish_inflight(&cmd_for_wait);
        outcome
    })
    .await
    .map_err(|err| format!("購入したファイルを確認できませんでした: {err}"))??;

    if !res.ok {
        if !res.notice.is_empty() {
            return Ok(FreeFilesReport {
                files: 0,
                notice: Some(res.notice),
            });
        }
        return Err(res
            .error
            .unwrap_or_else(|| "購入したファイルを確認できませんでした".into()));
    }
    if res.files == 0 && !res.notice.is_empty() {
        return Ok(FreeFilesReport {
            files: 0,
            notice: Some(res.notice),
        });
    }
    let app_for_count = app.clone();
    let id_for_count = booth_id.clone();
    let files = tauri::async_runtime::spawn_blocking(move || {
        let state = app_for_count.state::<AppState>();
        let connection = state
            .db
            .lock()
            .map_err(|_| "データベースをロックできません".to_string())?;
        db::product_file_count(&connection, &id_for_count)
    })
    .await
    .map_err(|_| "ファイル情報を確認できません".to_string())??;
    if files == 0 {
        return Ok(FreeFilesReport {
            files: 0,
            notice: Some(crate::commands::PURCHASED_FILES_NOT_FOUND.to_string()),
        });
    }
    app.notify_change(Change::Library);
    Ok(FreeFilesReport {
        files,
        notice: None,
    })
}

/// 拡張機能経由で 1 件のファイルを直接ダウンロードし、自動整理→ライブラリ配置まで行う。
///
/// 利用者が明示的に「ダウンロード」を押した 1 件だけを実行する。Cookie はアプリへ渡さず、
/// Chrome / Edge 自身のダウンロード機能で受け取り、既存のステージング検査とライブラリ配置を通す。
pub(crate) async fn download_one_file(
    app: AppHandle,
    booth_id: String,
    variation: String,
    filename: String,
    expected_downloadable_id: Option<String>,
    source: DownloadSource,
) -> Result<String, String> {
    let state = app.state::<AppState>();
    if state.extension_bridge.library_walk_running() {
        return Err("ライブラリのインポート中です。終わってからダウンロードしてください".into());
    }
    ensure_bridge_ready(&app)?;

    let key = format!("{}\x1f{}\x1f{}", booth_id.trim(), variation, filename);
    state.extension_bridge.claim_download_key(&key)?;
    let emit_file_status = source.reporter(&app);

    let app_for_plan = app.clone();
    let booth_for_plan = booth_id.clone();
    let variation_for_plan = variation.clone();
    let filename_for_plan = filename.clone();
    let expected_dl = expected_downloadable_id.clone();
    let plan = tauri::async_runtime::spawn_blocking(move || {
        let state = app_for_plan.state::<AppState>();
        let connection = state
            .db
            .lock()
            .map_err(|_| "データベースをロックできません".to_string())?;
        let plan = db::plan_extension_download(
            &connection,
            &booth_for_plan,
            &variation_for_plan,
            &filename_for_plan,
        )?;
        let title: Option<String> = connection
            .query_row(
                "SELECT title FROM products WHERE booth_id = ?1",
                [&plan.booth_id],
                |row| row.get(0),
            )
            .ok();
        Ok::<_, String>((plan, title))
    })
    .await
    .map_err(|err| format!("ダウンロードを準備できません: {err}"))?;

    let (plan, title) = match plan {
        Ok(value) => value,
        Err(err) => {
            app.state::<AppState>()
                .extension_bridge
                .release_download_key(&key);
            emit_file_status(
                &app,
                BoothFileStatus {
                    booth_id,
                    variation,
                    filename,
                    phase: "error".into(),
                    message: err.clone(),
                    path: None,
                    received: None,
                    total: None,
                },
            );
            return Err(err);
        }
    };

    if let Some(expected) = expected_dl
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        && plan.downloadable_id != expected
    {
        let err =
            "対象のファイル情報が更新されました。ライブラリを再確認してからもう一度お試しください"
                .to_string();
        app.state::<AppState>()
            .extension_bridge
            .release_download_key(&key);
        emit_file_status(
            &app,
            BoothFileStatus {
                booth_id: plan.booth_id,
                variation: plan.variation,
                filename: plan.filename,
                phase: "error".into(),
                message: err.clone(),
                path: None,
                received: None,
                total: None,
            },
        );
        return Err(err);
    }

    let app_for_run = app.clone();
    let key_for_run = key.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        let state = app_for_run.state::<AppState>();
        state.extension_bridge.acquire_download_slot(|| {
            emit_file_status(
                &app_for_run,
                BoothFileStatus {
                    booth_id: plan.booth_id.clone(),
                    variation: plan.variation.clone(),
                    filename: plan.filename.clone(),
                    phase: "queued".into(),
                    message: "順番待ち".into(),
                    path: None,
                    received: None,
                    total: None,
                },
            );
        })?;

        let command_id = state.extension_bridge.next_command_id("dl");
        emit_file_status(
            &app_for_run,
            BoothFileStatus {
                booth_id: plan.booth_id.clone(),
                variation: plan.variation.clone(),
                filename: plan.filename.clone(),
                phase: "receiving".into(),
                message: "ダウンロード中".into(),
                path: None,
                received: Some(0),
                total: None,
            },
        );
        let command = BridgeCommand {
            id: command_id.clone(),
            kind: "download-file".into(),
            mode: None,
            force_full: None,
            booth_id: Some(plan.booth_id.clone()),
            downloadable_id: Some(plan.downloadable_id.clone()),
            variation: Some(plan.variation.clone()),
            filename: Some(plan.filename.clone()),
            title,
            target_command_id: None,
        };
        let (_, rx) = match state.extension_bridge.enqueue_command(command) {
            Ok(pair) => pair,
            Err(err) => {
                state.extension_bridge.release_download_slot();
                return Err(err);
            }
        };

        let started_at = Instant::now();
        let result = loop {
            match rx.recv_timeout(Duration::from_secs(3)) {
                Ok(BridgeEvent::DownloadProgress {
                    phase,
                    message,
                    received,
                    total,
                }) => {
                    let phase = match phase.as_str() {
                        "moving" => "moving",
                        _ => "receiving",
                    };
                    emit_file_status(
                        &app_for_run,
                        BoothFileStatus {
                            booth_id: plan.booth_id.clone(),
                            variation: plan.variation.clone(),
                            filename: plan.filename.clone(),
                            phase: phase.into(),
                            message,
                            path: None,
                            received,
                            total,
                        },
                    );
                }
                Ok(BridgeEvent::DownloadPlaced(placed)) => break placed,
                Ok(BridgeEvent::Result(res)) => {
                    if res.ok {
                        break Err(EXTENSION_DOWNLOAD_FAILED.into());
                    }
                    let message = match res.error_kind.as_deref() {
                        Some("gone") => FILE_GONE_MESSAGE.to_string(),
                        Some("login") => EXTENSION_LOGIN_MESSAGE.to_string(),
                        Some("age_gate") => EXTENSION_AGE_MESSAGE.to_string(),
                        Some("unsupported") => db::BROWSER_UNSUPPORTED_FILE_MESSAGE.to_string(),
                        Some("duplicate") => db::BROWSER_SAME_FILE_MESSAGE.to_string(),
                        Some("cancelled") => "ダウンロードを中止しました".to_string(),
                        _ => res
                            .error
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or_else(|| EXTENSION_DOWNLOAD_FAILED.to_string()),
                    };
                    break Err(message);
                }
                Ok(BridgeEvent::Progress { .. }) => {}
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if let Err(err) = state.extension_bridge.check_liveness(
                        &command_id,
                        started_at,
                        DOWNLOAD_STALL_TIMEOUT,
                    ) {
                        break Err(err);
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    break Err(EXTENSION_DISCONNECTED_MESSAGE.into());
                }
            }
        };

        state.extension_bridge.finish_inflight(&command_id);
        state.extension_bridge.release_download_slot();
        state.extension_bridge.release_download_key(&key_for_run);

        match &result {
            Ok(placed) => {
                emit_file_status(
                    &app_for_run,
                    BoothFileStatus {
                        booth_id: plan.booth_id.clone(),
                        variation: plan.variation.clone(),
                        filename: plan.filename.clone(),
                        phase: "done".into(),
                        message: "ライブラリに移しました".into(),
                        path: Some(placed.clone()),
                        received: None,
                        total: None,
                    },
                );
            }
            Err(err) => {
                emit_file_status(
                    &app_for_run,
                    BoothFileStatus {
                        booth_id: plan.booth_id.clone(),
                        variation: plan.variation.clone(),
                        filename: plan.filename.clone(),
                        phase: "error".into(),
                        message: err.clone(),
                        path: None,
                        received: None,
                        total: None,
                    },
                );
            }
        }
        result
    })
    .await
    .map_err(|err| format!("ダウンロードを完了できませんでした: {err}"))?;

    if outcome.is_err() {
        app.state::<AppState>()
            .extension_bridge
            .release_download_key(&key);
    }
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicBool;

    #[test]
    fn restart_changes_command_ids_and_poll_instance() {
        let first = ExtensionBridge::new();
        let second = ExtensionBridge::new();
        for bridge in [&first, &second] {
            let reply = bridge.poll(
                None,
                PollRequest {
                    wait_ms: Some(0),
                    ..Default::default()
                },
                || false,
            );
            assert_eq!(reply["instanceId"], bridge.instance_id);
        }
        assert_ne!(first.next_command_id("lib"), second.next_command_id("lib"));
        second.next_id.store(u64::MAX, Ordering::SeqCst);
        assert!(second.next_command_id("cancel").len() <= 64);
    }

    #[test]
    fn poll_wakes_immediately_on_command_and_library_change() {
        let bridge = Arc::new(ExtensionBridge::new());
        let b1 = bridge.clone();
        let handle = std::thread::spawn(move || {
            b1.poll(
                None,
                PollRequest {
                    since_library_rev: Some(1),
                    since_purchases_rev: Some(1),
                    wait_ms: Some(5_000),
                    client_id: Some("chrome-1".into()),
                    session_id: Some("sess-1".into()),
                    ..Default::default()
                },
                || true,
            )
        });
        std::thread::sleep(Duration::from_millis(40));
        assert!(bridge.is_connected());
        let cmd = BridgeCommand {
            id: "lib-1".into(),
            kind: "import-library".into(),
            mode: Some("new".into()),
            force_full: None,
            booth_id: None,
            downloadable_id: None,
            variation: None,
            filename: None,
            title: None,
            target_command_id: None,
        };
        let (assigned, _rx) = bridge.enqueue_command(cmd).unwrap();
        assert_eq!(assigned, "chrome-1");
        let reply = handle.join().unwrap();
        assert_eq!(reply["commands"].as_array().unwrap().len(), 1);
        assert_eq!(reply["commands"][0]["id"], "lib-1");
        assert_eq!(reply["routeDownloads"], true);
    }

    #[test]
    fn newer_poll_from_same_client_supersedes_older_but_distinct_browsers_stay_isolated() {
        let bridge = Arc::new(ExtensionBridge::new());
        let b1 = bridge.clone();
        let chrome_old = std::thread::spawn(move || {
            b1.poll(
                None,
                PollRequest {
                    since_library_rev: Some(1),
                    since_purchases_rev: Some(1),
                    wait_ms: Some(5_000),
                    client_id: Some("chrome".into()),
                    session_id: Some("s1".into()),
                    ..Default::default()
                },
                || false,
            )
        });
        std::thread::sleep(Duration::from_millis(30));

        // Edge の poll は Chrome の poll を supersede しない。
        let edge_reply = bridge.poll(
            None,
            PollRequest {
                since_library_rev: Some(1),
                since_purchases_rev: Some(1),
                wait_ms: Some(0),
                client_id: Some("edge".into()),
                session_id: Some("e1".into()),
                ..Default::default()
            },
            || false,
        );
        assert!(edge_reply.get("superseded").is_none());

        // 同じ Chrome からの新しい poll だけが古い Chrome poll を supersede する。
        let chrome_new = bridge.poll(
            None,
            PollRequest {
                since_library_rev: Some(1),
                since_purchases_rev: Some(1),
                wait_ms: Some(0),
                client_id: Some("chrome".into()),
                session_id: Some("s1".into()),
                ..Default::default()
            },
            || false,
        );
        assert!(chrome_new.get("superseded").is_none());
        let older_reply = chrome_old.join().unwrap();
        assert_eq!(older_reply["superseded"], true);
    }

    #[test]
    fn cancel_goes_only_to_the_client_running_the_walk() {
        let bridge = Arc::new(ExtensionBridge::new());
        // Chrome と Edge の両方を接続済みにする（Chrome を後にしてターゲットに選ばれるようにする）
        let _ = bridge.poll(
            None,
            PollRequest {
                wait_ms: Some(0),
                client_id: Some("edge".into()),
                session_id: Some("e1".into()),
                ..Default::default()
            },
            || true,
        );
        std::thread::sleep(Duration::from_millis(10));
        let _ = bridge.poll(
            None,
            PollRequest {
                wait_ms: Some(0),
                client_id: Some("chrome".into()),
                session_id: Some("c1".into()),
                ..Default::default()
            },
            || true,
        );
        let cmd = BridgeCommand {
            id: "lib-9".into(),
            kind: "import-library".into(),
            mode: Some("full".into()),
            force_full: None,
            booth_id: None,
            downloadable_id: None,
            variation: None,
            filename: None,
            title: None,
            target_command_id: None,
        };
        let (assigned, _rx) = bridge.enqueue_command(cmd).unwrap();
        assert_eq!(assigned, "chrome");
        bridge
            .claim_walk("lib-9", &assigned, WalkKind::Library)
            .unwrap();

        // Chrome がコマンドを受け取る
        let chrome_take = bridge.poll(
            None,
            PollRequest {
                wait_ms: Some(0),
                client_id: Some("chrome".into()),
                session_id: Some("c1".into()),
                ..Default::default()
            },
            || true,
        );
        assert_eq!(chrome_take["commands"][0]["id"], "lib-9");

        // Edge が後から poll しても、中止指示は Chrome にだけ届く
        let _ = bridge.poll(
            None,
            PollRequest {
                wait_ms: Some(0),
                client_id: Some("edge".into()),
                session_id: Some("e1".into()),
                ..Default::default()
            },
            || true,
        );
        bridge.request_cancel(Some(WalkKind::Library));

        let edge_after = bridge.poll(
            None,
            PollRequest {
                wait_ms: Some(0),
                client_id: Some("edge".into()),
                session_id: Some("e1".into()),
                ..Default::default()
            },
            || true,
        );
        assert!(edge_after["commands"].as_array().unwrap().is_empty());

        let chrome_after = bridge.poll(
            None,
            PollRequest {
                wait_ms: Some(0),
                client_id: Some("chrome".into()),
                session_id: Some("c1".into()),
                active_command_ids: Some(vec!["lib-9".into()]),
                ..Default::default()
            },
            || true,
        );
        assert_eq!(chrome_after["commands"][0]["kind"], "cancel-job");
        assert_eq!(chrome_after["commands"][0]["targetCommandId"], "lib-9");
    }

    #[test]
    fn worker_reload_and_lost_final_report_release_waiters_without_requeue() {
        let bridge = ExtensionBridge::new();
        let _ = bridge.poll(
            None,
            PollRequest {
                wait_ms: Some(0),
                client_id: Some("chrome".into()),
                session_id: Some("sess-a".into()),
                ..Default::default()
            },
            || true,
        );
        let (_, rx1) = bridge
            .enqueue_command(BridgeCommand {
                id: "lib-1".into(),
                kind: "import-library".into(),
                mode: Some("new".into()),
                force_full: None,
                booth_id: None,
                downloadable_id: None,
                variation: None,
                filename: None,
                title: None,
                target_command_id: None,
            })
            .unwrap();
        // 拡張がコマンドを受領
        let taken = bridge.poll(
            None,
            PollRequest {
                wait_ms: Some(0),
                client_id: Some("chrome".into()),
                session_id: Some("sess-a".into()),
                ..Default::default()
            },
            || true,
        );
        assert_eq!(taken["commands"].as_array().unwrap().len(), 1);

        // 1) session_id が変わった（ワーカー再起動）→ 待機解除され、再実行コマンドは積まれない
        let after_reload = bridge.poll(
            None,
            PollRequest {
                wait_ms: Some(0),
                client_id: Some("chrome".into()),
                session_id: Some("sess-b".into()),
                active_command_ids: Some(vec![]),
                ..Default::default()
            },
            || true,
        );
        assert!(after_reload["commands"].as_array().unwrap().is_empty());
        let ev1 = rx1.recv().unwrap();
        assert!(
            matches!(ev1, BridgeEvent::Result(r) if !r.ok && r.error.as_deref() == Some(EXTENSION_RELOADED_MESSAGE))
        );

        // 2) 同じ session_id で active_command_ids に含まれない（最終報告消失）→ 猶予後に待機解除
        let (_, rx2) = bridge
            .enqueue_command(BridgeCommand {
                id: "lib-2".into(),
                kind: "import-library".into(),
                mode: Some("new".into()),
                force_full: None,
                booth_id: None,
                downloadable_id: None,
                variation: None,
                filename: None,
                title: None,
                target_command_id: None,
            })
            .unwrap();
        let _ = bridge.poll(
            None,
            PollRequest {
                wait_ms: Some(0),
                client_id: Some("chrome".into()),
                session_id: Some("sess-b".into()),
                ..Default::default()
            },
            || true,
        );
        std::thread::sleep(Duration::from_millis(30));
        let _ = bridge.poll(
            None,
            PollRequest {
                wait_ms: Some(0),
                client_id: Some("chrome".into()),
                session_id: Some("sess-b".into()),
                active_command_ids: Some(vec![]),
                ..Default::default()
            },
            || true,
        );
        let ev2 = rx2.recv().unwrap();
        assert!(
            matches!(ev2, BridgeEvent::Result(r) if !r.ok && r.error.as_deref() == Some(EXTENSION_LOST_REPORT_MESSAGE))
        );
    }

    #[test]
    fn poll_reads_latest_route_downloads_after_waking() {
        let bridge = Arc::new(ExtensionBridge::new());
        let route_state = Arc::new(AtomicBool::new(true));
        let b1 = bridge.clone();
        let r1 = route_state.clone();
        let handle = std::thread::spawn(move || {
            b1.poll(
                None,
                PollRequest {
                    since_library_rev: Some(1),
                    since_purchases_rev: Some(1),
                    since_route_rev: Some(1),
                    wait_ms: Some(5_000),
                    client_id: Some("chrome".into()),
                    ..Default::default()
                },
                move || r1.load(std::sync::atomic::Ordering::SeqCst),
            )
        });
        std::thread::sleep(Duration::from_millis(40));
        // poll 待機中に自動整理をオフへ変更
        route_state.store(false, std::sync::atomic::Ordering::SeqCst);
        let new_rev = bridge.notify_route_changed();
        let reply = handle.join().unwrap();
        assert_eq!(reply["routeDownloads"], false);
        assert_eq!(reply["routeRev"], new_rev);
    }

    #[test]
    fn two_extension_clients_receive_each_app_command_only_once() {
        let bridge = ExtensionBridge::new();
        let poll = |client: &str| {
            bridge.poll(
                None,
                PollRequest {
                    wait_ms: Some(0),
                    client_id: Some(client.into()),
                    ..Default::default()
                },
                || true,
            )
        };
        let clients = ["manual", "web-store"];
        for client in clients {
            poll(client);
        }
        assert!(bridge.claim_download_key("one-file").is_ok());
        assert!(bridge.claim_download_key("one-file").is_err());
        for kind in ["import-library", "download-file"] {
            let (target, _rx) = bridge
                .enqueue_command(BridgeCommand {
                    id: kind.into(),
                    kind: kind.into(),
                    mode: None,
                    force_full: None,
                    booth_id: None,
                    downloadable_id: None,
                    variation: None,
                    filename: None,
                    title: None,
                    target_command_id: None,
                })
                .unwrap();
            for client in clients {
                let reply = poll(client);
                let commands = reply["commands"].as_array().unwrap();
                assert_eq!(commands.len(), usize::from(client == target));
                if client == target {
                    assert_eq!(commands[0]["id"], kind);
                }
                assert_eq!(poll(client)["commands"], serde_json::json!([]));
            }
        }
    }

    #[test]
    fn report_and_complete_download_deliver_to_waiter() {
        let bridge = ExtensionBridge::new();
        let _ = bridge.poll(
            None,
            PollRequest {
                wait_ms: Some(0),
                client_id: Some("chrome".into()),
                ..Default::default()
            },
            || true,
        );
        let (_, rx) = bridge
            .enqueue_command(BridgeCommand {
                id: "dl-1".into(),
                kind: "download-file".into(),
                mode: None,
                force_full: None,
                booth_id: Some("123456".into()),
                downloadable_id: Some("789012".into()),
                variation: Some("".into()),
                filename: Some("test.zip".into()),
                title: None,
                target_command_id: None,
            })
            .unwrap();
        bridge
            .report(ReportRequest {
                command_id: "dl-1".into(),
                kind: "download-progress".into(),
                client_id: Some("chrome".into()),
                phase: Some("receiving".into()),
                current: None,
                total: None,
                message: Some("ダウンロード中".into()),
                received: Some(1024),
                total_bytes: Some(4096),
                ok: None,
                cancelled: None,
                notice: None,
                error: None,
                error_kind: None,
                pages: None,
                products: None,
                inserted: None,
                updated: None,
                unchanged: None,
                stopped_early: None,
                added: None,
                removed: None,
                details: None,
                skipped_details: None,
                files: None,
                named_files: None,
                unnamed_files: None,
            })
            .unwrap();
        bridge.complete_download("dl-1", Ok("/lib/123456/test.zip".into()));
        let first = rx.recv().unwrap();
        assert!(matches!(
            first,
            BridgeEvent::DownloadProgress {
                received: Some(1024),
                total: Some(4096),
                ..
            }
        ));
        let second = rx.recv().unwrap();
        assert!(
            matches!(second, BridgeEvent::DownloadPlaced(Ok(p)) if p == "/lib/123456/test.zip")
        );
    }

    #[test]
    fn library_change_wakes_poll_immediately() {
        let bridge = Arc::new(ExtensionBridge::new());
        let b1 = bridge.clone();
        let handle = std::thread::spawn(move || {
            b1.poll(
                None,
                PollRequest {
                    since_library_rev: Some(1),
                    since_purchases_rev: Some(1),
                    wait_ms: Some(5_000),
                    client_id: Some("chrome".into()),
                    ..Default::default()
                },
                || true,
            )
        });
        std::thread::sleep(Duration::from_millis(40));
        bridge.notify_library_changed();
        let reply = handle.join().unwrap();
        assert_eq!(reply["libraryRev"], 2);
    }
}
