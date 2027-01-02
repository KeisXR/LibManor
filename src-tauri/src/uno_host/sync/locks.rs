//! A blocked foreground launch can leave the hub idle. Retain that observation
//! separately from the hub's live lock, without exposing the ref to the UI.
use super::{
    BUSY, CHANGED, FAILED, Launch, ProjectStatus, Running, Target, isolated, name, progress,
    projects, revision, switch,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::AppHandle;

#[cfg(test)]
mod local_tests;
mod wait;

#[derive(Clone, Default, PartialEq)]
struct Peer {
    owner: String,
    heartbeat: String,
    oid: String,
    stale: bool,
}

impl Peer {
    fn observed(
        owner: Option<String>,
        heartbeat: Option<String>,
        oid: Option<String>,
        stale: bool,
    ) -> Option<Self> {
        let owner = owner.filter(|v| {
            !v.is_empty()
                && v.len() <= 128
                && !v
                    .chars()
                    .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '/' | '\\'))
        })?;
        let heartbeat = heartbeat
            .filter(|v| chrono::DateTime::parse_from_rfc3339(v).is_ok())
            .unwrap_or_default();
        let oid = oid
            .filter(|v| matches!(v.len(), 40 | 64) && v.bytes().all(|c| c.is_ascii_hexdigit()))
            .unwrap_or_default();
        Some(Self {
            owner,
            heartbeat,
            oid,
            stale,
        })
    }
}

#[derive(Default)]
struct Entry {
    seen: Option<Peer>,
    waiting: Option<wait::Job>,
    message: &'static str,
    was_locked: bool,
    rejected: Option<String>,
}

#[derive(Default)]
pub(super) struct Book(Mutex<HashMap<PathBuf, Entry>>);

struct View {
    peer: Peer,
    seen: bool,
    lost: bool,
    waiting: bool,
    key: String,
    can_wait: bool,
    can_take: bool,
    can_ack: bool,
    message: &'static str,
}

fn stopped(s: &ProjectStatus) -> bool {
    s.phase == "lock-lost"
        || s.repair.is_some()
        || s.unity_running
        || s.waiting_launch
        || !matches!(s.state.as_str(), "idle" | "waiting" | "locked" | "offline")
}

impl Entry {
    fn view(&mut self, target: &Target, s: &ProjectStatus) -> View {
        let lost = s.phase == "lock-lost";
        let live = matches!(
            s.state.as_str(),
            "locked" | "waiting-launch" | "unity-running"
        )
        .then(|| {
            Peer::observed(
                s.lock_owner.clone(),
                s.lock_heartbeat_at.clone(),
                s.lock_oid.clone(),
                s.lock_stale,
            )
        })
        .flatten();
        if live.is_some()
            || stopped(s)
            || (self.was_locked && s.state == "idle" && s.phase == "synced")
        {
            self.seen = None;
        }
        self.was_locked = s.state == "locked";
        let waiting = self.waiting.is_some();
        let seen = live.is_none() && self.seen.is_some();
        let peer = live.or_else(|| self.seen.clone()).unwrap_or_default();
        if self.rejected.as_ref().is_some_and(|oid| oid != &peer.oid) {
            self.rejected = None;
        }
        let closed = !s.unity_running
            && !s.waiting_launch
            && !waiting
            && s.unity_process_check != "unavailable";
        let can_wait = closed && !stopped(s) && !peer.owner.is_empty() && self.rejected.is_none();
        let can_take = can_wait && peer.stale && !peer.oid.is_empty();
        let can_ack = closed && lost;
        let key_data = if let Some(job) = &self.waiting {
            json!([target.path, job.id])
        } else {
            json!([
                target.path,
                peer.owner,
                peer.heartbeat,
                peer.oid,
                peer.stale,
                lost,
                seen
            ])
        };
        let key = format!("{:x}", Sha256::digest(key_data.to_string().as_bytes()));
        View {
            peer,
            waiting,
            seen,
            lost,
            key,
            can_wait,
            can_take,
            can_ack,
            message: self.message,
        }
    }
}

impl Book {
    pub(super) fn cancel_all(&self) {
        if let Ok(mut rows) = self.0.lock() {
            rows.clear();
        }
    }

    pub(super) fn waiting(&self, target: &Target) -> bool {
        self.0.lock().map_or(true, |rows| {
            rows.get(&target.path).is_some_and(|r| r.waiting.is_some())
        })
    }

    pub(super) fn blocked(
        &self,
        target: &Target,
        owner: Option<String>,
        at: Option<String>,
        oid: Option<String>,
        stale: bool,
    ) {
        if let Ok(mut rows) = self.0.lock() {
            let row = rows.entry(target.path.clone()).or_default();
            row.seen = Peer::observed(owner, at, oid, stale);
            row.rejected = None;
            row.message = "";
        }
    }

    pub(super) fn launched(&self, target: &Target) {
        if let Ok(mut rows) = self.0.lock() {
            rows.remove(&target.path);
        }
    }

    fn view(&self, target: &Target, s: &ProjectStatus) -> Result<View, String> {
        Ok(self
            .0
            .lock()
            .map_err(|_| FAILED)?
            .entry(target.path.clone())
            .or_default()
            .view(target, s))
    }

    pub(super) fn fill(&self, row: &mut Value, target: &Target, status: Option<&ProjectStatus>) {
        let Some(s) = status else { return };
        let Ok(v) = self.view(target, s) else { return };
        if v.waiting {
            row["state"] = json!("相手の終了を待っています");
        }
        row["lockKey"] = json!(v.key);
        row["locked"] = json!(!v.peer.owner.is_empty() && !v.lost);
        row["lockSeen"] = json!(v.seen);
        row["lockLost"] = json!(v.lost);
        row["stale"] = json!(v.peer.stale && !v.lost);
        row["lockOwner"] = json!(v.peer.owner);
        row["lockHeartbeatAt"] = json!(v.peer.heartbeat);
        row["waitingLaunch"] = json!(v.waiting);
        row["canWait"] = json!(v.can_wait);
        row["canTakeover"] = json!(v.can_take);
        row["canAcknowledge"] = json!(v.can_ack);
        row["waitMessage"] = json!(v.message);
    }
}

pub(super) struct Review {
    token: String,
    at: Instant,
    key: String,
    operation: String,
    launch: Option<wait::Approved>,
}

fn allowed(operation: &str, v: &View) -> bool {
    match operation {
        "wait" => v.can_wait,
        "cancel" => v.waiting,
        "takeover" => v.can_take,
        "acknowledge" => v.can_ack,
        _ => false,
    }
}

pub(super) fn dispatch(
    app: &AppHandle,
    req: &Value,
    running: Option<&Running>,
    session: Option<&super::Review>,
    pending: &mut Option<Review>,
) -> Result<Value, String> {
    let previous = pending.take();
    if isolated() {
        return Err("分離した確認用の環境ではロックの操作はできません。".into());
    }
    let running = running.ok_or(CHANGED)?;
    let operation = req["operation"].as_str().ok_or(CHANGED)?;
    let index = req["targetIndex"]
        .as_u64()
        .and_then(|i| usize::try_from(i).ok())
        .ok_or(CHANGED)?;
    let target = running.plan.targets.get(index).ok_or(CHANGED)?;
    // A changed registry must never prevent cancelling an outstanding wait.
    if operation != "cancel" {
        progress::check_review(session, &running.plan, req)?;
        running.plan.verify(running.service.registry_options())?;
        if let Some(id) = req["id"].as_str() {
            let project = projects::visible_project(app, id)?;
            if running.plan.matching(std::path::Path::new(&project.path))? != Some(target) {
                return Err(CHANGED.into());
            }
        }
        if running.launching()
            || running
                .syncing
                .lock()
                .map_err(|_| FAILED)?
                .background_for(target)
        {
            return Err(BUSY.into());
        }
    }
    let status = running
        .service
        .statuses()
        .into_iter()
        .find(|s| std::path::Path::new(&s.path) == target.path)
        .ok_or(CHANGED)?;
    let v = running.locks.view(target, &status)?;
    if !allowed(operation, &v) {
        return Err(CHANGED.into());
    }
    if req["action"] == "lockPlan" {
        if req["lockKey"] != v.key {
            return Err(CHANGED.into());
        }
        let launch = if operation == "wait" {
            Some(wait::approve(app, running, target)?)
        } else {
            None
        };
        let token = revision()?;
        let response = json!({"review":token,"operation":operation,"lockKey":v.key,"name":name(&target.path),
            "owner":v.peer.owner,"heartbeatAt":v.peer.heartbeat,"version":launch.as_ref().map_or("",|a|a.permit.version.as_str())});
        *pending = Some(Review {
            token,
            at: Instant::now(),
            key: v.key,
            operation: operation.into(),
            launch,
        });
        return Ok(response);
    }
    let review = previous
        .filter(|r| {
            req["action"] == "lockApply"
                && req["confirmed"] == true
                && req["review"] == r.token
                && operation == r.operation
                && v.key == r.key
                && r.at.elapsed() < Duration::from_secs(300)
        })
        .ok_or(CHANGED)?;
    if operation != "cancel" {
        super::relocate::check_unity(&target.path)?;
        switch::inspect_git(&target.path, target.remote.as_deref().ok_or(CHANGED)?)?;
    }
    let message = match operation {
        "wait" => {
            let launch = review.launch.ok_or(CHANGED)?;
            if wait::approve(app, running, target)? != launch {
                return Err(CHANGED.into());
            }
            wait::start(app, running, target, launch)?;
            "相手の終了を待っています。待っている間は試用版を終了しないでください。"
        }
        "cancel" => {
            let mut rows = running.locks.0.lock().map_err(|_| FAILED)?;
            let row = rows.get_mut(&target.path).ok_or(CHANGED)?;
            row.waiting.take().ok_or(CHANGED)?;
            row.message = "";
            "起動待ちをやめました。"
        }
        "takeover" => {
            let result = running.service.takeover_lock(&target.path, &v.peer.oid);
            let mut rows = running.locks.0.lock().map_err(|_| FAILED)?;
            let row = rows.entry(target.path.clone()).or_default();
            row.seen = None;
            row.rejected = Some(v.peer.oid);
            result.map_err(|_|"ロックを引き継げませんでした。相手の応答やロックの変更を確認し、同期状態を読み直してください。")?;
            "ロックを引き継ぎました。"
        }
        "acknowledge" => {
            running
                .service
                .acknowledge_lock_lost(&target.path)
                .map_err(|_| "再開を確認できません。同期状態を読み直してください。")?;
            running
                .locks
                .0
                .lock()
                .map_err(|_| FAILED)?
                .remove(&target.path);
            "確認を受け付けました。同期を再開します。"
        }
        _ => return Err(CHANGED.into()),
    };
    Ok(json!({"operation":operation,"success":true,"message":message}))
}

#[cfg(test)]
mod tests {
    use super::super::tests::idle;
    use super::*;

    fn project() -> Target {
        Target {
            path: "test/project".into(),
            resolved: "test/project".into(),
            project_id: None,
            remote: None,
        }
    }
    #[test]
    fn a_blocked_launch_is_remembered_until_superseded_and_never_leaks_the_oid() {
        let book = Book::default();
        let t = project();
        let mut s = idle();
        let oid = "f".repeat(40);
        book.blocked(&t, Some("studio".into()), None, Some(oid.clone()), true);
        let v = book.view(&t, &s).unwrap();
        assert!(v.seen && v.can_wait && v.can_take);
        let mut output = json!({});
        book.fill(&mut output, &t, Some(&s));
        assert_eq!(output["lockKey"], v.key);
        assert!(!output.to_string().contains(&oid));
        s.state = "locked".into();
        s.lock_owner = Some("other".into());
        s.lock_oid = Some("a".repeat(40));
        let current = book.view(&t, &s).unwrap();
        assert!(current.can_wait && !current.can_take && !current.seen);
        assert_ne!(v.key, current.key);
        s.state = "idle".into();
        assert!(!book.view(&t, &s).unwrap().can_wait);
    }

    #[test]
    fn lost_or_conflicted_work_never_offers_takeover_or_launch() {
        let t = project();
        let mut entry = Entry::default();
        let mut s = idle();
        s.state = "locked".into();
        s.phase = "lock-lost".into();
        s.lock_owner = Some("peer".into());
        s.lock_stale = true;
        s.lock_oid = Some("a".repeat(40));
        let lost = entry.view(&t, &s);
        assert!(lost.can_ack && !lost.can_wait && !lost.can_take);
        s.unity_running = true;
        assert!(!entry.view(&t, &s).can_ack);
        s.unity_running = false;
        s.state = "paused-conflict".into();
        s.phase = "paused-conflict".into();
        let conflict = entry.view(&t, &s);
        assert!(
            !conflict.can_wait
                && !conflict.can_take
                && !conflict.can_ack
                && conflict.peer.owner.is_empty()
        );
    }
}
