//! The hub resolves an editor when the wait begins and later attaches that
//! executable *after* its options tuner runs. Use the same engine lock probe,
//! but route release through the trial's version-gated foreground launch.
use super::super::{Session, config_digest, unity};
use super::{BUSY, CHANGED, FAILED, Launch, Running, Target, projects, revision, stopped, switch};
use std::{
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::Duration,
};
use tauri::{AppHandle, Manager};
use vcc_git_sync::{
    engine::{Engine, EngineOptions},
    identity::identity_for,
};

const ABORT: &str =
    "起動待ちを終了しました。プロジェクト、同期設定、Unity の版と起動状態を確認してください。";
const OFFLINE: &str =
    "相手の終了を確認できません。接続を確認してください。起動待ちは続いています。";

pub(super) struct Job {
    pub(super) id: String,
    cancelled: Arc<AtomicBool>,
    worker: thread::Thread,
}

impl Drop for Job {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Release);
        self.worker.unpark();
    }
}

#[derive(PartialEq)]
pub(super) struct Approved {
    pub(super) permit: Launch,
    folder_id: String,
}

pub(super) fn approve(
    app: &AppHandle,
    running: &Running,
    target: &Target,
) -> Result<Approved, String> {
    let id = crate::unity_projects::project_id(
        target.path.to_str().ok_or(CHANGED)?,
        unity::Os::current(),
    );
    let project = projects::visible_project(app, &id)?;
    if running.plan.matching(Path::new(&project.path))? != Some(target) {
        return Err(CHANGED.into());
    }
    let permit = running.permit(app, &project, target)?;
    let folder_id = crate::local_history_registry::read_dir_file_id(&target.path).ok_or(CHANGED)?;
    Ok(Approved { permit, folder_id })
}

fn valid(approval: &Approved) -> bool {
    approval.permit.valid(&approval.permit.editor)
        && crate::local_history_registry::read_dir_file_id(&approval.permit.project).as_ref()
            == Some(&approval.folder_id)
}

enum Step {
    Retry(&'static str),
    Stop(&'static str),
    Open,
}

#[cfg(test)]
pub(super) fn would_launch(engine: &Engine, known: &mut Option<String>) -> bool {
    matches!(probe(engine, known), Step::Open)
}

#[test]
fn cancelling_or_replacing_a_wait_invalidates_its_worker() {
    let cancelled = Arc::new(AtomicBool::new(false));
    let job = Job {
        id: "old".into(),
        cancelled: cancelled.clone(),
        worker: thread::current(),
    };
    let mut waiting = Some(job);
    let next = Arc::new(AtomicBool::new(false));
    waiting.replace(Job {
        id: "new".into(),
        cancelled: next.clone(),
        worker: thread::current(),
    });
    assert!(cancelled.load(Ordering::Acquire));
    assert!(!next.load(Ordering::Acquire));
    drop(waiting);
    assert!(next.load(Ordering::Acquire));
}

fn probe(engine: &Engine, known: &mut Option<String>) -> Step {
    match engine.peek_remote_lock(known.as_deref()) {
        Ok(lock) => match lock.state.as_str() {
            "free" | "mine" => Step::Open,
            "locked" | "stale-suspected" | "unchanged" => {
                *known = Some(lock.oid);
                Step::Retry("")
            }
            "offline" | "unknown" => Step::Retry(OFFLINE),
            _ => Step::Stop(ABORT),
        },
        Err(_) => Step::Retry(OFFLINE),
    }
}

pub(super) fn start(
    app: &AppHandle,
    running: &Running,
    target: &Target,
    approval: Approved,
) -> Result<(), String> {
    let path = target.path.clone();
    let remote = target.remote.clone().ok_or(CHANGED)?;
    let identity = identity_for(&path, None, None).map_err(|_| FAILED)?;
    let engine = Engine::open(
        &path,
        EngineOptions::new(&remote, identity.owner, identity.host),
    )
    .map_err(|_| FAILED)?;
    let options = running.service.registry_options().clone();
    let config = running.plan.config;
    let cancelled = Arc::new(AtomicBool::new(false));
    let cancel = cancelled.clone();
    let id = revision()?;
    let app = app.clone();
    // Keep the lease alive until an in-flight remote read releases its handles.
    // A cancelled worker never acquires the session to launch again.
    let lease = running._lease.try_clone().map_err(|_| FAILED)?;
    let mut rows = running.locks.0.lock().map_err(|_| FAILED)?;
    let entry = rows.entry(target.path.clone()).or_default();
    if entry.waiting.is_some() {
        return Err(BUSY.into());
    }
    let handle = thread::Builder::new()
        .name("project-lock-wait".into())
        .spawn(move || {
            let _lease = lease;
            let mut known = None;
            while !cancel.load(Ordering::Acquire) {
                // Do not hold the UI command mutex during network polling.
                let step = if !valid(&approval) || config_digest(&options).ok() != Some(config) {
                    Step::Stop(ABORT)
                } else {
                    probe(&engine, &mut known)
                };
                if cancel.load(Ordering::Acquire) {
                    break;
                }
                let Some(session) = app.try_state::<Session>() else {
                    break;
                };
                let again = {
                    let Ok(state) = session.0.lock() else {
                        break;
                    };
                    if cancel.load(Ordering::Acquire) {
                        break;
                    }
                    let Some(running) = state.active.as_ref() else {
                        break;
                    };
                    let Some(target) = running.plan.targets.iter().find(|t| t.path == path) else {
                        break;
                    };
                    if !running.locks.0.lock().ok().is_some_and(|rows| {
                        rows.get(&path)
                            .and_then(|r| r.waiting.as_ref())
                            .is_some_and(|j| Arc::ptr_eq(&j.cancelled, &cancel))
                    }) {
                        break;
                    }
                    let outcome = advance(&app, running, target, &approval, step);
                    if let Ok(mut rows) = running.locks.0.lock() {
                        let row = rows.entry(path.clone()).or_default();
                        match outcome {
                            Step::Retry(message) => {
                                row.message = message;
                                true
                            }
                            Step::Stop(message) => {
                                row.waiting = None;
                                row.message = message;
                                false
                            }
                            Step::Open => false,
                        }
                    } else {
                        false
                    }
                };
                if !again {
                    break;
                }
                thread::park_timeout(Duration::from_secs(5));
            }
        })
        .map_err(|_| FAILED)?;
    entry.message = "";
    entry.waiting = Some(Job {
        id,
        cancelled,
        worker: handle.thread().clone(),
    });
    Ok(())
}

fn advance(
    app: &AppHandle,
    running: &Running,
    target: &Target,
    approval: &Approved,
    step: Step,
) -> Step {
    let Some(status) = running
        .service
        .statuses()
        .into_iter()
        .find(|s| Path::new(&s.path) == target.path)
    else {
        return Step::Stop(ABORT);
    };
    if stopped(&status) {
        return Step::Stop(ABORT);
    }
    if !matches!(step, Step::Open) {
        return step;
    }
    if running.launching()
        || running
            .syncing
            .lock()
            .map_or(true, |jobs| jobs.background_for(target))
    {
        return Step::Retry("");
    }
    if status.unity_process_check == "unavailable"
        || !valid(approval)
        || running
            .plan
            .verify(running.service.registry_options())
            .is_err()
        || switch::inspect_git(&target.path, target.remote.as_deref().unwrap_or("")).is_err()
        || !approve(app, running, target).is_ok_and(|current| current == *approval)
    {
        return Step::Stop(ABORT);
    }
    // Only a *new* observation during launch means another PC won the race.
    // A previous blocked launch must not retry a failed sync indefinitely.
    if let Ok(mut rows) = running.locks.0.lock() {
        if let Some(row) = rows.get_mut(&target.path) {
            row.seen = None;
        }
    }
    match running.launch_checked(target, approval.permit.clone()) {
        Ok(_) => Step::Stop("相手の終了を確認し、同期して Unity を開きました。"),
        Err(_)
            if running
                .locks
                .0
                .lock()
                .ok()
                .is_some_and(|rows| rows.get(&target.path).is_some_and(|r| r.seen.is_some())) =>
        {
            Step::Retry("")
        }
        Err(_) => Step::Stop(ABORT),
    }
}
