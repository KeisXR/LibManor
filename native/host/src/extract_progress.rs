//! One host runs at most one classification at a time. Its ProgressGuard
//! emits the final event before ClearRunning releases the next run.

use libmanor_domain::{
    model::{JobProgress, ProgressState},
    progress::ProgressSink,
};
use serde_json::{Value, json};
use std::sync::{
    Mutex,
    atomic::{AtomicBool, Ordering},
};

struct Run {
    id: String,
    stopping: bool,
}

#[derive(Default)]
pub struct Tracker(Mutex<Option<Run>>);

impl ProgressSink for Tracker {
    fn send(&self, progress: JobProgress) {
        crate::send(self.packet(&progress));
    }
}

impl Tracker {
    fn packet(&self, event: &JobProgress) -> Value {
        // Never forward the message, which can contain a product name.
        let mut progress = json!({
            "job": event.job, "current": event.current,
            "total": event.total, "state": event.state
        });
        if event.background
            && matches!(
                event.job.as_str(),
                "unity-index" | "unity-project-sync" | "inspection-prefetch"
            )
        {
            progress["background"] = json!(true);
        }
        if event.job == "extract" {
            let mut slot = self.0.lock().unwrap_or_else(|e| e.into_inner());
            if slot.is_none() {
                let mut bytes = [0; 16];
                // If randomness is unavailable, forward counts without a stop action.
                if getrandom::fill(&mut bytes).is_ok() {
                    *slot = Some(Run {
                        id: format!("{:032x}", u128::from_le_bytes(bytes)),
                        stopping: false,
                    });
                }
            }
            if let Some(run) = slot.as_ref() {
                progress["extractId"] = json!(run.id);
            }
            // The final resolve step can report total/total while still running.
            if event.state != ProgressState::Running {
                *slot = None;
            }
        }
        json!({ "progress": progress })
    }

    pub fn cancel(&self, id: &Value, running: &AtomicBool, stop: impl FnOnce()) {
        // Keep the lock through the flag write. A stale stop must not race
        // the final event of this run and reach the next one.
        let mut slot = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(run) = slot.as_mut()
            && id.as_str() == Some(run.id.as_str())
            && !run.stopping
            && running.load(Ordering::SeqCst)
        {
            run.stopping = true;
            stop();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(state: ProgressState) -> JobProgress {
        JobProgress {
            job: "extract".into(),
            current: 3,
            total: 3,
            state,
            message: "private".into(),
            background: false,
        }
    }

    #[test]
    fn only_background_index_jobs_get_the_background_marker() {
        let tracker = Tracker::default();
        for job in [
            "unity-index",
            "unity-project-sync",
            "inspection-prefetch",
            "asset-updates",
        ] {
            let mut e = event(ProgressState::Running);
            e.job = job.into();
            assert!(tracker.packet(&e)["progress"].get("background").is_none());
            e.background = true;
            let progress = &tracker.packet(&e)["progress"];
            assert_eq!(progress.get("background").is_some(), job != "asset-updates");
            assert!(progress.get("message").is_none());
        }
    }

    #[test]
    fn only_extract_gets_an_id_and_every_final_state_retires_it() {
        let tracker = Tracker::default();
        let running = AtomicBool::new(true);
        let mut old = Value::Null;
        for end in [
            ProgressState::Done,
            ProgressState::Cancelled,
            ProgressState::Error,
        ] {
            let packet = tracker.packet(&event(ProgressState::Running));
            let id = &packet["progress"]["extractId"];
            assert_eq!(id.as_str().unwrap().len(), 32);
            assert_ne!(id, &old);
            assert!(packet["progress"].get("message").is_none());
            tracker.cancel(&old, &running, || panic!("expired ID"));
            let mut other = event(ProgressState::Done);
            other.job = "booth-purchases".into();
            assert!(
                tracker.packet(&other)["progress"]
                    .get("extractId")
                    .is_none()
            );
            assert_eq!(
                &tracker.packet(&event(ProgressState::Running))["progress"]["extractId"],
                id
            );
            assert_eq!(&tracker.packet(&event(end))["progress"]["extractId"], id);
            tracker.cancel(id, &running, || panic!("already ended"));
            old = id.clone();
        }
        let restarted = Tracker::default().packet(&event(ProgressState::Running));
        assert_ne!(restarted["progress"]["extractId"], old);
    }

    #[test]
    fn only_the_running_classification_can_be_stopped_once() {
        let tracker = Tracker::default();
        let running = AtomicBool::new(false);
        let packet = tracker.packet(&event(ProgressState::Running));
        let id = &packet["progress"]["extractId"];
        tracker.cancel(id, &running, || panic!("not running"));
        running.store(true, Ordering::SeqCst);
        for bad in [json!(null), json!(""), json!(123), json!({}), json!([id])] {
            tracker.cancel(&bad, &running, || panic!("invalid ID"));
        }
        let mut calls = 0;
        tracker.cancel(id, &running, || calls += 1);
        tracker.cancel(id, &running, || calls += 1);
        assert_eq!(calls, 1);
        assert_eq!(
            &tracker.packet(&event(ProgressState::Cancelled))["progress"]["extractId"],
            id
        );
    }
}
