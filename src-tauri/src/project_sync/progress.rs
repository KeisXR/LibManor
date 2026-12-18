//! 「プロジェクト同期」の進捗配信・タスクバー/Dock 進捗・OS 通知（docs/project-sync.md）。
//!
//! エンジンの [`SyncProgress`] を受け取り、次の 4 つへ反映する。
//! - 専用イベント [`PROGRESS_EVENT`]（`main` 画面内の各ダイアログ・プロジェクト行）
//! - 既存の全体進捗 [`crate::progress::EVENT`]（上部の帯。`background: true` は帯に出さない）
//! - メイン窓のタスクバー / Dock 進捗バーとトレイの表示（Windows・macOS）
//! - 重い手動操作（取り込み / clone / 過去の時点への復元）の OS 通知
//!   - Windows: 進行中の `<progress>` トーストと、完了/失敗時の同タグ差し替え（アプリが前面で 800ms 未満で終わったときは省略）
//!   - macOS / Linux: アプリが前面に無いときの完了・失敗通知（定期の自動同期では一切通知しない）
//!
//! 通知文・全体進捗・トレイにはフォルダ名（末尾の 1 要素）だけを出し、フルパスや接続 URL・トークンを含めない。
//! また、`ProjectSyncState::progress` のロックを持ったまま Tauri イベント送信・ウィンドウ操作・OS 通知を呼ばない。

use std::collections::HashMap;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::window::{ProgressBarState, ProgressBarStatus};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use vcc_git_sync::progress::SyncProgress;

use super::{ProjectSyncState, notify, unpoisoned};
use crate::model::{JobProgress, ProgressState};

/// メイン画面の同期UIへ送る詳細進捗イベント。
pub(crate) const PROGRESS_EVENT: &str = "project-sync-progress";
/// Windows の進捗トーストで使う通知グループ。
pub(crate) const TOAST_GROUP: &str = "project-sync-progress";

const TOAST_DELAY: Duration = Duration::from_millis(800);
const TOAST_UPDATE_MIN_INTERVAL: Duration = Duration::from_millis(120);
const UI_EMIT_MIN_INTERVAL: Duration = Duration::from_millis(80);
const MAX_FOLDER_NAME_CHARS: usize = 48;

/// フロントエンドへ渡す 1 件分の進捗ペイロード。
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct ProjectSyncProgressEvent {
    pub operation: String,
    pub project: Option<String>,
    pub stage: String,
    pub message: String,
    pub current: u64,
    pub total: Option<u64>,
    pub bytes_done: Option<u64>,
    pub bytes_total: Option<u64>,
    pub percent: Option<u8>,
    pub background: bool,
    pub done: bool,
    pub error: Option<String>,
    pub label: String,
    pub detail: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum TaskbarState {
    None,
    Indeterminate,
    Normal(u64),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct TrayProgress {
    pub tooltip_label: String,
    pub macos_title: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum TraySync {
    Unchanged,
    Active(TrayProgress),
    Restore,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ToastAction {
    None,
    ShowProgress {
        tag: String,
        seq: u32,
        title: String,
        route: String,
        stage_text: String,
        value: String,
        value_str: String,
        status: String,
    },
    UpdateProgress {
        tag: String,
        seq: u32,
        stage_text: String,
        value: String,
        value_str: String,
        status: String,
    },
    FinishToast {
        tag: String,
        route: String,
        title: String,
        body: String,
        silent: bool,
    },
}

#[derive(Clone, Debug)]
pub(crate) struct HubEffects {
    pub event: Option<ProjectSyncProgressEvent>,
    pub job_progress: Option<JobProgress>,
    pub taskbar: TaskbarState,
    pub tray: TraySync,
    pub toast: ToastAction,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct ClearTargets {
    pub toast_tags: Vec<String>,
    pub cancelled_jobs: Vec<JobProgress>,
    pub clear_foreground: bool,
}

#[derive(Clone, Debug)]
struct TrackedProgress {
    key: String,
    event: ProjectSyncProgressEvent,
    started_at: Instant,
    last_ui_emit: Instant,
    last_ui_stage: String,
    last_ui_percent: Option<u8>,
    last_ui_detail: String,
    seq: u32,
    toast_tag: Option<String>,
    toast_shown: bool,
    toast_dismissed: bool,
    last_toast_update: Option<Instant>,
    last_toast_values: Option<(String, String, String)>,
}

/// 進行中の「プロジェクト同期」ジョブと Windows 進捗トーストの状態を保持する。
#[derive(Default)]
pub(crate) struct ProgressHub {
    entries: HashMap<String, TrackedProgress>,
    pending_remove_tags: Vec<String>,
    pending_cancelled_jobs: Vec<JobProgress>,
    pending_clear_foreground: bool,
    was_foreground_active: bool,
    next_tag_id: u64,
}

impl ProgressHub {
    fn alloc_tag(&mut self) -> String {
        self.next_tag_id = self.next_tag_id.saturating_add(1);
        format!("ps-{}", self.next_tag_id)
    }

    /// エンジンからの進捗 1 件を取り込み、ロックの外で実行すべき副作用を返す。
    pub(crate) fn handle(
        &mut self,
        raw: SyncProgress,
        app_in_front: bool,
        supports_live_toast: bool,
        now: Instant,
    ) -> HubEffects {
        let key = entry_key(&raw.operation, raw.project.as_deref(), raw.background);
        let event = build_event(&raw);
        let heavy = !raw.background && is_heavy_operation(&raw.operation);

        let toast;
        let emit_ui;

        if raw.done {
            let prev = self.entries.remove(&key);
            emit_ui = true;
            toast = if !heavy {
                ToastAction::None
            } else {
                let route = notify::project_route(raw.project.as_deref());
                let (title, body) = completion_copy(&raw);
                match prev {
                    Some(entry)
                        if supports_live_toast && entry.toast_shown && !entry.toast_dismissed =>
                    {
                        ToastAction::FinishToast {
                            tag: entry.toast_tag.unwrap_or_else(|| self.alloc_tag()),
                            route,
                            title,
                            body,
                            silent: app_in_front,
                        }
                    }
                    _ if !app_in_front => ToastAction::FinishToast {
                        tag: self.alloc_tag(),
                        route,
                        title,
                        body,
                        silent: false,
                    },
                    _ => ToastAction::None,
                }
            };
        } else {
            let is_new = !self.entries.contains_key(&key);
            let next_tag = if !is_new {
                None
            } else if heavy && supports_live_toast {
                Some(self.alloc_tag())
            } else {
                None
            };
            let fallback_tag = if is_new {
                None
            } else if heavy
                && supports_live_toast
                && self
                    .entries
                    .get(&key)
                    .is_some_and(|existing| existing.toast_tag.is_none())
            {
                Some(self.alloc_tag())
            } else {
                None
            };

            let entry = self
                .entries
                .entry(key.clone())
                .or_insert_with(|| TrackedProgress {
                    key: key.clone(),
                    event: event.clone(),
                    started_at: now,
                    last_ui_emit: now,
                    last_ui_stage: event.stage.clone(),
                    last_ui_percent: event.percent,
                    last_ui_detail: event.detail.clone(),
                    seq: 0,
                    toast_tag: next_tag,
                    toast_shown: false,
                    toast_dismissed: false,
                    last_toast_update: None,
                    last_toast_values: None,
                });
            entry.event = event.clone();

            let stage_changed = is_new || entry.last_ui_stage != event.stage;
            let percent_changed = is_new || entry.last_ui_percent != event.percent;
            let detail_changed = is_new || entry.last_ui_detail != event.detail;
            emit_ui = is_new
                || stage_changed
                || percent_changed
                || (detail_changed
                    && now.duration_since(entry.last_ui_emit) >= UI_EMIT_MIN_INTERVAL);
            if emit_ui {
                entry.last_ui_emit = now;
                entry.last_ui_stage = event.stage.clone();
                entry.last_ui_percent = event.percent;
                entry.last_ui_detail = event.detail.clone();
            }

            toast = if !heavy || !supports_live_toast || entry.toast_dismissed {
                ToastAction::None
            } else {
                let stage_text = toast_stage_text(&raw, &event);
                let (value, value_str, status) = toast_progress_values(&raw, &event);
                if !entry.toast_shown {
                    let due = !app_in_front || now.duration_since(entry.started_at) >= TOAST_DELAY;
                    if due {
                        entry.seq = entry.seq.saturating_add(1).max(1);
                        entry.toast_shown = true;
                        entry.last_toast_update = Some(now);
                        entry.last_toast_values =
                            Some((stage_text.clone(), value.clone(), value_str.clone()));
                        let tag = entry
                            .toast_tag
                            .get_or_insert_with(|| fallback_tag.unwrap_or_default())
                            .clone();
                        ToastAction::ShowProgress {
                            tag,
                            seq: entry.seq,
                            title: event.label.clone(),
                            route: notify::project_route(raw.project.as_deref()),
                            stage_text,
                            value,
                            value_str,
                            status,
                        }
                    } else {
                        ToastAction::None
                    }
                } else {
                    let values = (stage_text.clone(), value.clone(), value_str.clone());
                    let values_changed = entry.last_toast_values.as_ref() != Some(&values);
                    let interval_ok = entry
                        .last_toast_update
                        .is_none_or(|prev| now.duration_since(prev) >= TOAST_UPDATE_MIN_INTERVAL);
                    if values_changed && (stage_changed || interval_ok) {
                        entry.seq = entry.seq.saturating_add(1);
                        entry.last_toast_update = Some(now);
                        entry.last_toast_values = Some(values);
                        ToastAction::UpdateProgress {
                            tag: entry.toast_tag.clone().unwrap_or_default(),
                            seq: entry.seq,
                            stage_text,
                            value,
                            value_str,
                            status,
                        }
                    } else {
                        ToastAction::None
                    }
                }
            };
        }

        let job_progress = emit_ui.then(|| job_progress_from_event(&key, &event));
        let (taskbar, tray) = self.compute_surface_state();

        HubEffects {
            event: emit_ui.then_some(event),
            job_progress,
            taskbar,
            tray,
            toast,
        }
    }

    fn compute_surface_state(&mut self) -> (TaskbarState, TraySync) {
        let mut fg: Vec<&TrackedProgress> = self
            .entries
            .values()
            .filter(|entry| !entry.event.background && !entry.event.done)
            .collect();
        fg.sort_by(|a, b| {
            a.started_at
                .cmp(&b.started_at)
                .then_with(|| a.key.cmp(&b.key))
        });

        if fg.is_empty() {
            let tray = if self.was_foreground_active {
                self.was_foreground_active = false;
                TraySync::Restore
            } else {
                TraySync::Unchanged
            };
            return (TaskbarState::None, tray);
        }

        self.was_foreground_active = true;
        let pcts: Vec<u64> = fg
            .iter()
            .filter_map(|entry| entry.event.percent.map(|p| u64::from(p.min(100))))
            .collect();
        let taskbar = if pcts.is_empty() {
            TaskbarState::Indeterminate
        } else {
            let avg = pcts.iter().sum::<u64>() / pcts.len() as u64;
            TaskbarState::Normal(avg.min(100))
        };

        let primary = fg[0];
        let tooltip_label = tray_progress_label(&primary.event, fg.len());
        let macos_title = match taskbar {
            TaskbarState::Normal(pct) => Some(format!("{pct}%")),
            TaskbarState::Indeterminate | TaskbarState::None => None,
        };
        (
            taskbar,
            TraySync::Active(TrayProgress {
                tooltip_label,
                macos_title,
            }),
        )
    }

    pub(crate) fn snapshot(&self) -> Vec<ProjectSyncProgressEvent> {
        let mut items: Vec<&TrackedProgress> = self.entries.values().collect();
        items.sort_by(|a, b| {
            a.started_at
                .cmp(&b.started_at)
                .then_with(|| a.key.cmp(&b.key))
        });
        items.into_iter().map(|entry| entry.event.clone()).collect()
    }

    pub(crate) fn has_active_foreground(&self) -> bool {
        self.entries
            .values()
            .any(|entry| !entry.event.background && !entry.event.done)
    }

    #[cfg_attr(not(windows), allow(dead_code))]
    pub(crate) fn mark_toast_dismissed(&mut self, tag: &str) {
        if tag.is_empty() {
            return;
        }
        for entry in self.entries.values_mut() {
            if entry.toast_tag.as_deref() == Some(tag) {
                entry.toast_dismissed = true;
            }
        }
    }

    /// `turn_off` / `shut_down_within` から呼ばれ、現在進行中の項目を片付け待ちへ移す。
    pub(crate) fn reset_for_off(&mut self) {
        if self.was_foreground_active {
            self.pending_clear_foreground = true;
            self.was_foreground_active = false;
        }
        for (key, entry) in self.entries.drain() {
            if entry.toast_shown
                && !entry.toast_dismissed
                && let Some(tag) = entry.toast_tag
            {
                self.pending_remove_tags.push(tag);
            }
            let mut cancelled = job_progress_from_event(&key, &entry.event);
            cancelled.state = ProgressState::Cancelled;
            cancelled.message = cancelled_message(&entry.event);
            self.pending_cancelled_jobs.push(cancelled);
        }
    }

    /// OS 通知・タスクバー・トレイ・UI 帯の後始末対象をすべて取り出す。
    pub(crate) fn take_clear_targets(&mut self) -> ClearTargets {
        self.reset_for_off();
        let clear_foreground = std::mem::take(&mut self.pending_clear_foreground);
        ClearTargets {
            toast_tags: std::mem::take(&mut self.pending_remove_tags),
            cancelled_jobs: std::mem::take(&mut self.pending_cancelled_jobs),
            clear_foreground,
        }
    }
}

/// エンジンからのパスを識別キー向けに正規化する（バックスラッシュ統一）。
pub(crate) fn entry_key(operation: &str, project: Option<&str>, background: bool) -> String {
    let scope = if background { "bg" } else { "fg" };
    let proj = project
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.replace('\\', "/"))
        .unwrap_or_else(|| "_".to_string());
    format!("{scope}:{operation}:{proj}")
}

/// パスからフォルダ名（末尾の 1 要素）だけを取り出す。フルパス・URL は含めない。
pub(crate) fn folder_name(path: Option<&str>) -> Option<String> {
    let trimmed = path.map(str::trim).filter(|s| !s.is_empty())?;
    let trimmed = trimmed.trim_end_matches(['/', '\\']);
    let base = trimmed
        .rsplit(['/', '\\'])
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let clipped: String = base.chars().take(MAX_FOLDER_NAME_CHARS).collect();
    if clipped.is_empty() {
        None
    } else {
        Some(clipped)
    }
}

pub(crate) fn is_heavy_operation(operation: &str) -> bool {
    matches!(operation, "onboard" | "clone" | "restore")
}

pub(crate) fn operation_noun(operation: &str) -> &'static str {
    match operation {
        "onboard" => "取り込み",
        "clone" => "クローン",
        "restore" => "復元",
        "recover" => "作業ツリーへの復帰",
        "conflict_apply" => "競合の解決",
        "switch_off" => "同期の停止",
        "switch_on" => "同期の開始",
        "launch" => "Unity 起動準備",
        "sync" => "同期",
        _ => "同期処理",
    }
}

pub(crate) fn operation_verb(operation: &str) -> &'static str {
    match operation {
        "onboard" => "取り込み中",
        "clone" => "クローン中",
        "restore" => "復元中",
        "recover" => "復帰中",
        "conflict_apply" => "競合を解決中",
        "switch_off" => "オフに切り替え中",
        "switch_on" => "オンに切り替え中",
        "launch" => "起動準備中",
        "sync" => "同期中",
        _ => "処理中",
    }
}

pub(crate) fn stage_label(stage: &str) -> Option<&'static str> {
    match stage {
        "prepare" => Some("準備中"),
        "copy" => Some("コピー中"),
        "commit" => Some("変更を記録中"),
        "lfs_download" => Some("大きなファイルを受信中"),
        "lfs_checkout" => Some("大きなファイルを配置中"),
        "lfs_upload" => Some("大きなファイルを送信中"),
        "push" => Some("サーバーへ送信中"),
        "fetch" => Some("変更を取得中"),
        "clone" => Some("リポジトリを取得中"),
        "merge" => Some("変更を統合中"),
        "restore" => Some("状態を復元中"),
        "vpm_resolve" => Some("VPM パッケージを確認中"),
        "done" => Some("完了"),
        "failed" => Some("失敗"),
        _ => None,
    }
}

pub(crate) fn format_bytes(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    const MB: f64 = KB * 1024.0;
    const GB: f64 = MB * 1024.0;
    if bytes < 1024 {
        format!("{bytes} B")
    } else if (bytes as f64) < MB {
        format!("{:.0} KB", bytes as f64 / KB)
    } else if (bytes as f64) < GB {
        format!("{:.1} MB", bytes as f64 / MB)
    } else {
        format!("{:.2} GB", bytes as f64 / GB)
    }
}

pub(crate) fn format_label(raw: &SyncProgress) -> String {
    let name = folder_name(raw.project.as_deref());
    if raw.done {
        let noun = operation_noun(&raw.operation);
        if raw.error.is_some() {
            match name {
                Some(name) => format!("「{name}」の{noun}に失敗しました"),
                None => format!("{noun}に失敗しました"),
            }
        } else {
            match name {
                Some(name) => format!("「{name}」の{noun}が完了しました"),
                None => format!("{noun}が完了しました"),
            }
        }
    } else {
        let verb = operation_verb(&raw.operation);
        match name {
            Some(name) => format!("「{name}」を{verb}"),
            None => verb.to_string(),
        }
    }
}

pub(crate) fn format_detail(raw: &SyncProgress) -> String {
    let stage_text = stage_text(raw);
    let measure = progress_measure(raw);
    let pct = (!raw.done)
        .then_some(raw.percent)
        .flatten()
        .map(|p| format!("{}%", p.min(100)));

    let mut head = stage_text.unwrap_or_default();
    if let Some(m) = measure {
        if !head.is_empty() {
            head.push_str(" · ");
        }
        head.push_str(&m);
    }
    match (head.is_empty(), pct) {
        (true, Some(p)) => p,
        (false, Some(p)) => format!("{head} ({p})"),
        (false, None) => head,
        (true, None) => String::new(),
    }
}

fn stage_text(raw: &SyncProgress) -> Option<String> {
    let msg = raw.message.trim();
    if !msg.is_empty() && !looks_like_path_or_url(msg) {
        return Some(msg.chars().take(64).collect());
    }
    stage_label(&raw.stage).map(str::to_string)
}

fn looks_like_path_or_url(text: &str) -> bool {
    text.contains(":\\") || text.contains(":/") || text.starts_with('/') || text.contains("\\\\")
}

fn progress_measure(raw: &SyncProgress) -> Option<String> {
    if let Some(bt) = raw.bytes_total.filter(|bt| *bt > 0) {
        let bd = raw.bytes_done.unwrap_or(0).min(bt);
        return Some(format!("{} / {}", format_bytes(bd), format_bytes(bt)));
    }
    if let Some(bd) = raw.bytes_done.filter(|bd| *bd > 0) {
        return Some(format_bytes(bd));
    }
    if !raw.done
        && let Some(total) = raw.total.filter(|total| *total > 1)
    {
        return Some(format!("{} / {}", raw.current.min(total), total));
    }
    None
}

fn build_event(raw: &SyncProgress) -> ProjectSyncProgressEvent {
    ProjectSyncProgressEvent {
        operation: raw.operation.clone(),
        project: raw.project.clone(),
        stage: raw.stage.clone(),
        message: raw.message.clone(),
        current: raw.current,
        total: raw.total,
        bytes_done: raw.bytes_done,
        bytes_total: raw.bytes_total,
        percent: raw.percent.map(|p| p.min(100)),
        background: raw.background,
        done: raw.done,
        error: raw.error.clone(),
        label: format_label(raw),
        detail: format_detail(raw),
    }
}

fn job_progress_from_event(key: &str, event: &ProjectSyncProgressEvent) -> JobProgress {
    let state = if event.done {
        if event.error.is_some() {
            ProgressState::Error
        } else {
            ProgressState::Done
        }
    } else {
        ProgressState::Running
    };
    let (current, total) = match state {
        ProgressState::Done => (100, 100),
        ProgressState::Error => (0, 1),
        ProgressState::Cancelled => (0, 1),
        ProgressState::Running => {
            if let Some(pct) = event.percent {
                (u32::from(pct.min(100)), 100)
            } else if let Some(total) = event.total.filter(|t| *t > 0) {
                (
                    event.current.min(u64::from(u32::MAX)) as u32,
                    total.min(u64::from(u32::MAX)) as u32,
                )
            } else {
                (0, 0)
            }
        }
    };
    let message = if event.detail.is_empty() {
        event.label.clone()
    } else {
        format!("{} — {}", event.label, event.detail)
    };
    JobProgress {
        job: format!("project-sync:{key}"),
        current,
        total,
        message,
        state,
        background: event.background,
    }
}

fn cancelled_message(event: &ProjectSyncProgressEvent) -> String {
    match folder_name(event.project.as_deref()) {
        Some(name) => format!("「{name}」の処理を中断しました"),
        None => format!("{}を中断しました", operation_noun(&event.operation)),
    }
}

fn tray_progress_label(event: &ProjectSyncProgressEvent, active_count: usize) -> String {
    let mut text = if let Some(pct) = event.percent {
        format!("{} {pct}%", operation_verb(&event.operation))
    } else {
        operation_verb(&event.operation).to_string()
    };
    if active_count > 1 {
        text.push_str(&format!("（ほか{}件）", active_count - 1));
    }
    text
}

fn completion_copy(raw: &SyncProgress) -> (String, String) {
    let title = format_label(raw);
    let body = if raw.error.is_some() {
        crate::display_text("VRCLibMan を開いて詳細を確認してください").into_owned()
    } else if raw.operation == "clone" {
        "クリックしてプロジェクト同期を開く".to_string()
    } else {
        "クリックして状態を確認".to_string()
    };
    (title, body)
}

fn toast_stage_text(raw: &SyncProgress, event: &ProjectSyncProgressEvent) -> String {
    stage_text(raw).unwrap_or_else(|| event.label.clone())
}

fn toast_progress_values(
    raw: &SyncProgress,
    event: &ProjectSyncProgressEvent,
) -> (String, String, String) {
    let value = match event.percent {
        Some(pct) => format!("{:.2}", f64::from(pct.min(100)) / 100.0),
        None => "indeterminate".to_string(),
    };
    let measure = progress_measure(raw);
    let value_str = match (measure, event.percent) {
        (Some(m), Some(pct)) => format!("{m} ({pct}%)"),
        (Some(m), None) => m,
        (None, Some(pct)) => format!("{pct}%"),
        (None, None) => "実行中".to_string(),
    };
    (value, value_str, "進行中".to_string())
}

/// エンジンからの `SyncProgress` を受け取り、画面・タスクバー・トレイ・OS 通知を更新する。
pub(crate) fn handle_event(app: &AppHandle, raw: SyncProgress) {
    let Some(state) = app.try_state::<ProjectSyncState>() else {
        return;
    };
    let in_front = crate::arrival_notice::app_in_front(app);
    let effects = {
        let mut hub = unpoisoned(&state.progress);
        hub.handle(raw, in_front, cfg!(windows), Instant::now())
    };

    if let Some(event) = effects.event.as_ref() {
        let _ = app.emit_to("main", PROGRESS_EVENT, event);
    }
    if let Some(job) = effects.job_progress.as_ref() {
        let _ = app.emit_to("main", crate::progress::EVENT, job);
    }

    apply_taskbar(app, &effects.taskbar);
    apply_tray(app, &state, &effects.tray);
    apply_toast(app, &state, effects.toast);
}

/// 無効化やアプリ終了時に、進行中のトースト・タスクバー進捗・トレイ表示を片付ける。
pub(crate) fn clear_all<R: Runtime>(app: &AppHandle<R>) {
    let targets = app
        .try_state::<ProjectSyncState>()
        .map(|state| unpoisoned(&state.progress).take_clear_targets())
        .unwrap_or_default();

    #[cfg(windows)]
    for tag in &targets.toast_tags {
        crate::arrival_notice::remove_tagged_toast(app, tag, TOAST_GROUP);
    }
    #[cfg(not(windows))]
    let _ = &targets.toast_tags;

    for job in &targets.cancelled_jobs {
        let _ = app.emit_to("main", crate::progress::EVENT, job);
    }

    apply_taskbar(app, &TaskbarState::None);
    if targets.clear_foreground
        && let Some(state) = app.try_state::<ProjectSyncState>()
    {
        apply_tray(app, &state, &TraySync::Restore);
    }
}

fn apply_taskbar<R: Runtime>(app: &AppHandle<R>, taskbar: &TaskbarState) {
    let Some(window) = app.get_window(crate::presence::MAIN_WINDOW) else {
        return;
    };
    let state = match taskbar {
        TaskbarState::None => ProgressBarState {
            status: Some(ProgressBarStatus::None),
            progress: None,
        },
        TaskbarState::Indeterminate => ProgressBarState {
            status: Some(ProgressBarStatus::Indeterminate),
            progress: None,
        },
        TaskbarState::Normal(pct) => ProgressBarState {
            status: Some(ProgressBarStatus::Normal),
            progress: Some((*pct).min(100)),
        },
    };
    let _ = window.set_progress_bar(state);
}

#[cfg(not(target_os = "linux"))]
fn apply_tray<R: Runtime>(app: &AppHandle<R>, state: &ProjectSyncState, tray_sync: &TraySync) {
    let Some(tray) = app.tray_by_id(crate::presence::TRAY_ID) else {
        return;
    };
    match tray_sync {
        TraySync::Unchanged => {}
        TraySync::Active(progress) => {
            let _ = tray.set_tooltip(Some(super::background::tray_tooltip(
                crate::presence::product_name(app),
                Some(&progress.tooltip_label),
            )));
            #[cfg(target_os = "macos")]
            let _ = tray.set_title(progress.macos_title.as_deref());
        }
        TraySync::Restore => {
            #[cfg(target_os = "macos")]
            let _ = tray.set_title(None::<&str>);
            let base = state.current().map(|service| {
                let statuses = service.statuses();
                service.tray(statuses.len()).label
            });
            let _ = tray.set_tooltip(Some(super::background::tray_tooltip(
                crate::presence::product_name(app),
                base.as_deref(),
            )));
        }
    }
}

#[cfg(target_os = "linux")]
fn apply_tray<R: Runtime>(_app: &AppHandle<R>, _state: &ProjectSyncState, _tray_sync: &TraySync) {}

fn apply_toast(app: &AppHandle, state: &ProjectSyncState, action: ToastAction) {
    match action {
        ToastAction::None => {}
        #[cfg(windows)]
        ToastAction::ShowProgress {
            tag,
            seq,
            title,
            route,
            stage_text,
            value,
            value_str,
            status,
        } => {
            let (_id, secret) = notify::remember_route(app, route);
            let launch = notify::launch_url(secret.as_deref());
            let xml = crate::arrival_notice::toast_xml_progress(&title, &launch, true);
            let pairs = [
                ("progressTitle", stage_text.as_str()),
                ("progressValue", value.as_str()),
                ("progressValueString", value_str.as_str()),
                ("progressStatus", status.as_str()),
            ];
            if crate::arrival_notice::show_tagged_toast(
                app,
                &tag,
                TOAST_GROUP,
                &xml,
                Some((seq, &pairs)),
            )
            .is_err()
            {
                unpoisoned(&state.progress).mark_toast_dismissed(&tag);
            }
        }
        #[cfg(windows)]
        ToastAction::UpdateProgress {
            tag,
            seq,
            stage_text,
            value,
            value_str,
            status,
        } => {
            let pairs = [
                ("progressTitle", stage_text.as_str()),
                ("progressValue", value.as_str()),
                ("progressValueString", value_str.as_str()),
                ("progressStatus", status.as_str()),
            ];
            match crate::arrival_notice::update_tagged_toast(app, &tag, TOAST_GROUP, seq, &pairs) {
                Ok(true) => {}
                Ok(false) | Err(_) => {
                    unpoisoned(&state.progress).mark_toast_dismissed(&tag);
                }
            }
        }
        #[cfg(windows)]
        ToastAction::FinishToast {
            tag,
            route,
            title,
            body,
            silent,
        } => {
            let (_id, secret) = notify::remember_route(app, route);
            let launch = notify::launch_url(secret.as_deref());
            let xml =
                crate::arrival_notice::toast_xml_launching_opts(&title, &body, &launch, silent);
            let _ = crate::arrival_notice::show_tagged_toast(app, &tag, TOAST_GROUP, &xml, None);
        }
        #[cfg(not(windows))]
        ToastAction::ShowProgress { .. } | ToastAction::UpdateProgress { .. } => {
            let _ = (app, state);
        }
        #[cfg(not(windows))]
        ToastAction::FinishToast {
            tag: _,
            route,
            title,
            body,
            silent: _,
        } => {
            let _ = state;
            let (id, _secret) = notify::remember_route(app, route);
            let _ = notify::show_direct(app, id, &title, &body);
        }
    }
}

/// 進行中の進捗一覧（画面を再表示した直後の初期復元用）。メイン画面からだけ読める。
#[tauri::command]
pub fn project_sync_progress(
    view: tauri::Webview,
    sync: tauri::State<'_, ProjectSyncState>,
) -> Vec<ProjectSyncProgressEvent> {
    if view.label() != crate::presence::MAIN_WINDOW {
        return Vec::new();
    }
    sync.progress_snapshot()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw_event(operation: &str, stage: &str, project: Option<&str>) -> SyncProgress {
        SyncProgress {
            operation: operation.to_string(),
            project: project.map(str::to_string),
            stage: stage.to_string(),
            message: String::new(),
            current: 0,
            total: None,
            bytes_done: None,
            bytes_total: None,
            percent: None,
            background: false,
            done: false,
            error: None,
        }
    }

    #[test]
    fn folder_name_strips_paths_and_clips_safely() {
        assert_eq!(
            folder_name(Some(r"C:\Users\alice\Unity\MyAvatar\")).as_deref(),
            Some("MyAvatar")
        );
        assert_eq!(
            folder_name(Some("/Users/alice/Unity/WorldA")).as_deref(),
            Some("WorldA")
        );
        assert_eq!(folder_name(Some("   ")), None);
        assert_eq!(folder_name(None), None);
        let long = format!("/tmp/{}", "a".repeat(80));
        assert_eq!(folder_name(Some(&long)).map(|s| s.len()), Some(48));
    }

    #[test]
    fn format_bytes_and_labels_never_include_full_paths() {
        assert_eq!(format_bytes(512), "512 B");
        assert_eq!(format_bytes(2048), "2 KB");
        assert_eq!(format_bytes(5 * 1024 * 1024), "5.0 MB");

        let mut raw = raw_event("onboard", "lfs_upload", Some(r"C:\secret\MyAvatar"));
        raw.bytes_done = Some(1024 * 1024);
        raw.bytes_total = Some(4 * 1024 * 1024);
        raw.percent = Some(25);
        let ev = build_event(&raw);
        assert_eq!(ev.label, "「MyAvatar」を取り込み中");
        assert!(ev.detail.contains("1.0 MB / 4.0 MB"));
        assert!(ev.detail.contains("25%"));
        assert!(!ev.label.contains("secret"));
        assert!(!ev.detail.contains("secret"));
    }

    #[test]
    fn windows_live_toast_respects_delay_and_replaces_in_place() {
        let mut hub = ProgressHub::default();
        let t0 = Instant::now();

        // While app is in front, immediate stage (<800ms) does not flash a toast yet.
        let mut s1 = raw_event("clone", "clone", Some(r"C:\Projects\AvatarA"));
        s1.percent = Some(10);
        let e1 = hub.handle(s1, true, true, t0);
        assert_eq!(e1.toast, ToastAction::None);
        assert_eq!(e1.taskbar, TaskbarState::Normal(10));

        // After 850ms, toast appears silently in-place.
        let mut s2 = raw_event("clone", "lfs_download", Some(r"C:\Projects\AvatarA"));
        s2.bytes_done = Some(2_000_000);
        s2.bytes_total = Some(10_000_000);
        s2.percent = Some(20);
        let e2 = hub.handle(s2, true, true, t0 + Duration::from_millis(850));
        let tag = match e2.toast {
            ToastAction::ShowProgress {
                tag, seq, value, ..
            } => {
                assert_eq!(seq, 1);
                assert_eq!(value, "0.20");
                tag
            }
            other => panic!("expected ShowProgress, got {other:?}"),
        };

        // Throttled when too fast on the same stage.
        let mut s3 = raw_event("clone", "lfs_download", Some(r"C:\Projects\AvatarA"));
        s3.percent = Some(30);
        let e3 = hub.handle(s3, true, true, t0 + Duration::from_millis(880));
        assert_eq!(e3.toast, ToastAction::None);

        // Updates once min interval elapses.
        let mut s4 = raw_event("clone", "lfs_download", Some(r"C:\Projects\AvatarA"));
        s4.percent = Some(50);
        let e4 = hub.handle(s4, true, true, t0 + Duration::from_millis(1010));
        match e4.toast {
            ToastAction::UpdateProgress {
                tag: t, seq, value, ..
            } => {
                assert_eq!(t, tag);
                assert_eq!(seq, 2);
                assert_eq!(value, "0.50");
            }
            other => panic!("expected UpdateProgress, got {other:?}"),
        }

        // Terminal event replaces existing tag in place and clears taskbar & tray.
        let mut done = raw_event("clone", "done", Some(r"C:\Projects\AvatarA"));
        done.done = true;
        done.percent = Some(100);
        let e5 = hub.handle(done, true, true, t0 + Duration::from_millis(1500));
        assert_eq!(e5.taskbar, TaskbarState::None);
        assert_eq!(e5.tray, TraySync::Restore);
        match e5.toast {
            ToastAction::FinishToast {
                tag: t,
                silent,
                title,
                ..
            } => {
                assert_eq!(t, tag);
                assert!(silent);
                assert_eq!(title, "「AvatarA」のクローンが完了しました");
            }
            other => panic!("expected FinishToast, got {other:?}"),
        }
    }

    #[test]
    fn quick_foreground_op_shows_no_windows_toast_unless_backgrounded() {
        let mut hub = ProgressHub::default();
        let t0 = Instant::now();

        let s1 = raw_event("restore", "prepare", Some("/tmp/ProjB"));
        let e1 = hub.handle(s1, true, true, t0);
        assert_eq!(e1.toast, ToastAction::None);

        let mut done = raw_event("restore", "done", Some("/tmp/ProjB"));
        done.done = true;
        let e2 = hub.handle(done, true, true, t0 + Duration::from_millis(200));
        assert_eq!(e2.toast, ToastAction::None);

        // When window is NOT in front, live toast appears immediately even at t=0.
        let s2 = raw_event("onboard", "prepare", Some("/tmp/ProjC"));
        let e3 = hub.handle(s2, false, true, t0);
        assert!(matches!(e3.toast, ToastAction::ShowProgress { .. }));
    }

    #[test]
    fn dismissed_windows_toast_stops_updating_and_does_not_reappear() {
        let mut hub = ProgressHub::default();
        let t0 = Instant::now();

        let mut s1 = raw_event("onboard", "copy", Some("/tmp/ProjD"));
        s1.percent = Some(15);
        let e1 = hub.handle(s1, false, true, t0);
        let tag = match e1.toast {
            ToastAction::ShowProgress { tag, .. } => tag,
            other => panic!("expected ShowProgress, got {other:?}"),
        };

        hub.mark_toast_dismissed(&tag);

        let mut s2 = raw_event("onboard", "push", Some("/tmp/ProjD"));
        s2.percent = Some(60);
        let e2 = hub.handle(s2, false, true, t0 + Duration::from_millis(500));
        assert_eq!(e2.toast, ToastAction::None);

        // Even when done arrives while app is in front, dismissed live toast is not recreated.
        let mut done = raw_event("onboard", "done", Some("/tmp/ProjD"));
        done.done = true;
        let e3 = hub.handle(done, true, true, t0 + Duration::from_millis(900));
        assert_eq!(e3.toast, ToastAction::None);
    }

    #[test]
    fn non_windows_and_background_autosync_follow_rules() {
        let mut hub = ProgressHub::default();
        let t0 = Instant::now();

        // Non-Windows heavy operation never emits live toast while running.
        let mut mac1 = raw_event("clone", "clone", Some("/Users/u/AvatarM"));
        mac1.percent = Some(40);
        let e1 = hub.handle(mac1, false, false, t0);
        assert_eq!(e1.toast, ToastAction::None);
        assert_eq!(e1.taskbar, TaskbarState::Normal(40));

        // Terminal failure while away emits completion toast on non-Windows.
        let mut mac_err = raw_event("clone", "failed", Some("/Users/u/AvatarM"));
        mac_err.done = true;
        mac_err.error = Some("C:\\secret\\err".to_string());
        let e2 = hub.handle(mac_err, false, false, t0 + Duration::from_secs(2));
        match e2.toast {
            ToastAction::FinishToast {
                title,
                body,
                silent,
                ..
            } => {
                assert!(!silent);
                assert_eq!(title, "「AvatarM」のクローンに失敗しました");
                assert!(!body.contains("secret"));
            }
            other => panic!("expected FinishToast, got {other:?}"),
        }

        // Background autosync never touches taskbar, tray, or OS toast.
        let mut bg = raw_event("sync", "push", Some(r"C:\Projects\AutoProj"));
        bg.background = true;
        bg.percent = Some(55);
        let e3 = hub.handle(bg, false, true, t0 + Duration::from_secs(3));
        assert_eq!(e3.taskbar, TaskbarState::None);
        assert_eq!(e3.tray, TraySync::Unchanged);
        assert_eq!(e3.toast, ToastAction::None);
        assert!(e3.job_progress.as_ref().is_some_and(|j| j.background));
    }

    #[test]
    fn reset_and_take_clear_targets_cancel_active_entries_and_collect_tags() {
        let mut hub = ProgressHub::default();
        let t0 = Instant::now();

        let mut s1 = raw_event("onboard", "copy", Some(r"C:\Proj\One"));
        s1.percent = Some(30);
        let e1 = hub.handle(s1, false, true, t0);
        let tag = match e1.toast {
            ToastAction::ShowProgress { tag, .. } => tag,
            other => panic!("expected ShowProgress, got {other:?}"),
        };

        hub.reset_for_off();
        assert!(hub.snapshot().is_empty());
        assert!(!hub.has_active_foreground());

        let cleared = hub.take_clear_targets();
        assert_eq!(cleared.toast_tags, vec![tag]);
        assert!(cleared.clear_foreground);
        assert_eq!(cleared.cancelled_jobs.len(), 1);
        assert_eq!(cleared.cancelled_jobs[0].state, ProgressState::Cancelled);
    }
}
