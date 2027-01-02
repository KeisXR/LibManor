//! Forward the engine's numbered notices only for the verified lifetime of
//! this plan. WinUI owns the gather timer, toast and one-use click tokens.
use super::{super::send, Plan, name};
use crate::project_sync::notify;
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex, Weak},
};
use vcc_git_sync::{
    autosync::{NoticeKind, SyncNotice},
    failure_text::FailureCause,
    pathsafe,
    service::{AppService, StoredNotice, notice_title},
};

pub(super) struct Stream {
    pub(super) session: String,
    // The hook can run while the host holds its session lock. Never take
    // that lock here. Serialize writes with start/stop and other wakeups.
    active: Mutex<Option<Active>>,
}

struct Active {
    // AppService owns the hook, so a strong reference would keep it alive.
    service: Weak<AppService>,
    paths: Vec<PathBuf>,
    ledger: notify::Ledger,
}

impl Stream {
    pub(super) fn new(session: String) -> Self {
        Self {
            session,
            active: Mutex::default(),
        }
    }

    pub(super) fn start(
        &self,
        service: &Arc<AppService>,
        plan: &Plan,
        summary: Option<(&super::tray::Worker, String)>,
    ) {
        let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        let live = active.insert(Active {
            service: Arc::downgrade(service),
            paths: plan.targets.iter().map(|t| t.path.clone()).collect(),
            ledger: notify::Ledger::default(),
        });
        send(json!({"syncNotice":{"phase":"start", "session":self.session}}));
        // Initial value is computed outside this lock. Publish it before
        // forwarding queued conflicts or errors from the engine startup.
        if let Some((worker, initial)) = summary {
            worker.activate(initial);
        }
        // The hub may already have reported an error during start().
        live.flush(&self.session);
    }

    pub(super) fn wake(&self, kind: NoticeKind) {
        if notify::notifies(kind)
            && let Some(live) = self
                .active
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_mut()
        {
            live.flush(&self.session);
        }
    }

    pub(super) fn stop(&self) {
        let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if active.take().is_some() {
            send(json!({"syncNotice":{"phase":"stop", "session":self.session}}));
        }
    }
}

impl Active {
    fn flush(&mut self, session: &str) {
        // The hook carries no ID. The engine records each notice before
        // invoking it, so read the log in ID order even for racing callbacks.
        if let Some(service) = self.service.upgrade() {
            for item in self.ledger.take_new(&service.notices()) {
                send(event(session, &self.paths, item));
            }
        }
    }
}

// Same matching rule as notify::row_for_notice, against the plan rather
// than the worker list (a worker that failed to start has no status).
fn target(paths: &[PathBuf], notice: &SyncNotice) -> Option<usize> {
    if notice.path.is_empty() {
        if let Some(index) = paths.iter().position(|p| p == Path::new(&notice.project)) {
            return Some(index);
        }
        let mut named = paths
            .iter()
            .enumerate()
            .filter(|(_, p)| name(p) == notice.project);
        let (index, _) = named.next()?;
        return named.next().is_none().then_some(index);
    }
    if !pathsafe::is_absolute_spelling(&notice.path) {
        return None;
    }
    let path = Path::new(&notice.path);
    if let Some(index) = paths.iter().position(|p| p == path) {
        return Some(index);
    }
    let key = pathsafe::path_key(path).ok()?;
    paths
        .iter()
        .position(|p| pathsafe::path_key(p).is_ok_and(|k| k == key))
}

// Startup failures can put a full path in project and raw Git stderr in
// message, even without a detail marker. Only send known text to the OS.
fn copy(notice: &SyncNotice) -> (&'static str, &'static str) {
    if notice.kind == NoticeKind::Conflict {
        return (
            "競合しました",
            "ファイルごとにどちらを採用するか選んでください。両方の内容は退避してあります。",
        );
    }
    for cause in [
        FailureCause::NoCredentials,
        FailureCause::AuthRejected,
        FailureCause::RepositoryMissing,
        FailureCause::Unreachable,
    ] {
        if notice.key == cause.key() {
            return (cause.title(), cause.summary());
        }
    }
    let check = "プロジェクト同期で状態を確認してください。";
    match notice.key.as_str() {
        "paused-missing" => (
            "フォルダが見つかりません",
            "移動や削除がないか確認してください。",
        ),
        "unity-crash-suspected" => (
            "Unity の異常終了が疑われます",
            "プロジェクトを一度開いて閉じると再開します。",
        ),
        "open-unsynced" => (
            "同期の途中で Unity が開かれました",
            "Unity を閉じてから、復帰の操作を選んでください。",
        ),
        "start-failed" => ("同期を開始できませんでした", check),
        "wait-launch" => ("Unity を起動できませんでした", check),
        "sent-resolve-incomplete" => ("送信しました（確認が必要です）", check),
        _ if notice.title == "取得しました（確認が必要です）" => {
            ("取得しました（確認が必要です）", check)
        }
        _ => ("同期できませんでした", check),
    }
}

fn event(session: &str, paths: &[PathBuf], item: &StoredNotice) -> Value {
    let mut notice = item.notice.clone();
    let index = target(paths, &notice);
    notice.project = index.map_or("プロジェクト", |i| name(&paths[i])).to_owned();
    let kind = if notice.kind == NoticeKind::Conflict {
        "conflict"
    } else {
        "error"
    };
    let (headline, message) = copy(&notice);
    json!({"syncNotice":{
        "phase":"notice", "session":session, "id":item.id, "targetIndex":index,
        "kind":kind, "title":notice_title(&notice), "headline":headline, "message":message,
    }})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(kind: NoticeKind, id: u64) -> StoredNotice {
        StoredNotice {
            id,
            notice: SyncNotice {
                kind,
                project: "World".into(),
                path: "C:/private/World".into(),
                key: "start-failed".into(),
                title: "private".into(),
                message: "private git stderr\n詳細: private".into(),
                at: "private".into(),
            },
        }
    }

    #[test]
    fn targets_follow_the_verified_order_and_never_guess_an_ambiguous_name() {
        let paths = [
            PathBuf::from("C:/one/World"),
            PathBuf::from("C:/private/World"),
        ];
        let mut notice = item(NoticeKind::Conflict, 1).notice;
        assert_eq!(target(&paths, &notice), Some(1));
        notice.path = "C:/private/old/../World".into();
        assert_eq!(target(&paths, &notice), Some(1));
        for path in ["C:/moved/World", "World"] {
            notice.path = path.into();
            assert_eq!(target(&paths[..1], &notice), None);
        }
        notice.path.clear();
        assert_eq!(target(&paths, &notice), None);
        assert_eq!(target(&paths[..1], &notice), Some(0));
        notice.project = "C:/private/World".into();
        assert_eq!(target(&paths, &notice), Some(1));
    }

    #[test]
    fn startup_failure_only_exposes_the_reviewed_folder_name_and_fixed_copy() {
        let mut error = item(NoticeKind::Error, 11);
        error.notice.project = error.notice.path.clone();
        let paths = [PathBuf::from("C:/private/World")];
        let payload = event("first", &paths, &error);
        assert!(!payload.to_string().contains("private"));
        let update = &payload["syncNotice"];
        assert_eq!(update["session"], "first");
        assert_eq!(update["id"], 11);
        assert_eq!(update["targetIndex"], 0);
        assert_eq!(update["kind"], "error");
        assert_eq!(update["title"], "[エラー] World");
        assert_eq!(update["headline"], "同期を開始できませんでした");
        error.notice.key = "private".into();
        let unknown = event("second", &[], &error);
        assert!(unknown["syncNotice"]["targetIndex"].is_null());
        assert!(!unknown.to_string().contains("private"));
    }

    #[test]
    fn only_actionable_notices_are_sent_in_engine_order_once_per_session() {
        use NoticeKind::*;
        let log = [
            item(Lock, 1),
            item(Conflict, 2),
            item(PeerConflict, 3),
            item(Offline, 4),
            item(Error, 5),
        ];
        let mut ledger = notify::Ledger::default();
        let events: Vec<_> = ledger
            .take_new(&log)
            .into_iter()
            .map(|i| event("a", &[], i))
            .collect();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0]["syncNotice"]["kind"], "conflict");
        assert_eq!(events[0]["syncNotice"]["id"], 2);
        assert_eq!(events[1]["syncNotice"]["id"], 5);
        assert!(ledger.take_new(&log).is_empty());
        let mut next = notify::Ledger::default();
        assert_eq!(next.take_new(&log).len(), 2);
    }
}
