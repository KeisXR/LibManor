//! The trial tray follows the same engine summary as project_sync::background.
//! Never call a host command here: the caller may be reviewing a sync operation
//! or stopping the engine under the session lock.
use super::super::send;
use serde_json::{Value, json};
use std::{
    sync::{
        Arc,
        mpsc::{self, RecvTimeoutError, Sender, TryRecvError},
    },
    thread::{self, JoinHandle},
    time::Duration,
};
use vcc_git_sync::service::AppService;

const EVERY: Duration = Duration::from_secs(5);

pub(super) fn label(service: &AppService) -> String {
    let statuses = service.statuses();
    service.tray(statuses.len()).label
}

// The engine's label contains fixed status text and optional counts. Do not
// serialize the detail, status rows, project names, paths or raw messages.
fn event(session: &str, label: &str) -> Value {
    json!({"syncTray": {"session": session, "label": label}})
}

pub(super) struct Worker {
    // The only message is the initial label, sent after syncNotice.start.
    // Disconnect wakes both the startup wait and the regular five-second wait.
    start: Option<Sender<(String, Sender<()>)>>,
    handle: Option<JoinHandle<()>>,
}

impl Worker {
    pub(super) fn prepare(service: &Arc<AppService>, session: &str) -> Option<Self> {
        let weak = Arc::downgrade(service);
        let session = session.to_owned();
        Self::spawn(
            EVERY,
            move || weak.upgrade().map(|service| label(&service)),
            move |label| send(event(&session, label)),
        )
        // Tray support is optional. Without a worker, omit the initial label
        // too: a permanently stale summary would misrepresent the live engine.
        .ok()
    }

    fn spawn(
        every: Duration,
        mut sample: impl FnMut() -> Option<String> + Send + 'static,
        mut publish: impl FnMut(&str) + Send + 'static,
    ) -> std::io::Result<Self> {
        let (start, wait) = mpsc::channel::<(String, Sender<()>)>();
        let handle = thread::Builder::new()
            .name("winui-sync-tray".into())
            .spawn(move || {
                let Ok((mut previous, ready)) = wait.recv() else {
                    return;
                };
                // Only write the precomputed label here. Never query the
                // engine while the starter is waiting under the notice lock.
                publish(&previous);
                if ready.send(()).is_err() {
                    return;
                }
                while let Err(RecvTimeoutError::Timeout) = wait.recv_timeout(every) {
                    let Some(next) = sample() else {
                        return;
                    };
                    // A stop during sampling must discard the late answer.
                    if !matches!(wait.try_recv(), Err(TryRecvError::Empty)) {
                        return;
                    }
                    if next != previous {
                        publish(&next);
                        previous = next;
                    }
                }
            })?;
        Ok(Self {
            start: Some(start),
            handle: Some(handle),
        })
    }

    pub(super) fn activate(&self, initial: String) {
        let (ready, sent) = mpsc::channel();
        if let Some(start) = &self.start
            && start.send((initial, ready)).is_ok()
        {
            // Also unblocks if the worker exits without publishing.
            let _ = sent.recv();
        }
    }

    fn stop(&mut self) {
        drop(self.start.take());
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::uno_host::sync::{revision, tests::idle};
    use vcc_git_sync::service::tray_for;

    #[test]
    fn payload_has_only_the_session_and_the_engines_aggregate_label() {
        let session = revision().unwrap();
        assert_eq!(session.len(), 32);
        assert!(session.bytes().all(|c| c.is_ascii_hexdigit()));
        let mut row = idle();
        row.name = "private".into();
        row.path = "C:/private/World".into();
        row.message = "private error".into();
        row.lock_owner = Some("private".into());
        for (state, expected) in [
            ("idle", "同期オン 1 件"),
            ("paused-conflict", "要対応 1 件"),
            ("error", "エラー"),
            ("locked", "ロック待ち"),
            ("waiting-launch", "起動待ち"),
            ("offline", "オフライン"),
            ("unity-running", "Unity 起動中"),
        ] {
            row.state = state.into();
            let summary = tray_for(std::slice::from_ref(&row), 1);
            assert_eq!(
                event(&session, &summary.label),
                json!({"syncTray":{"session":session,"label":expected}})
            );
        }
        row.state = "idle".into();
        row.last_ok = Some("private".into());
        assert_eq!(tray_for(&[row], 1).label, "同期済み 1 件");
        assert_eq!(tray_for(&[], 0).label, "停止中");
    }

    #[test]
    fn initial_label_is_not_repeated_and_returning_to_it_is_a_change() {
        assert_eq!(EVERY, Duration::from_secs(5));
        let mut labels = ["同期オン 1 件", "ロック待ち", "ロック待ち", "同期オン 1 件"].into_iter();
        let (send, received) = mpsc::channel();
        let mut worker = Worker::spawn(
            Duration::ZERO,
            move || labels.next().map(str::to_owned),
            move |label| send.send(label.to_owned()).unwrap(),
        )
        .unwrap();
        worker.activate("同期オン 1 件".into());
        assert_eq!(received.try_recv().unwrap(), "同期オン 1 件");
        for expected in ["ロック待ち", "同期オン 1 件"] {
            assert_eq!(received.recv_timeout(EVERY).unwrap(), expected);
        }
        worker.stop();
        assert!(received.recv().is_err());
    }

    #[test]
    fn abandoning_an_unverified_start_never_reads_or_notifies() {
        let (sample, read) = mpsc::channel();
        let (publish, sent) = mpsc::channel();
        let worker = Worker::spawn(
            Duration::ZERO,
            move || {
                sample.send(()).unwrap();
                Some("停止中".into())
            },
            move |_| publish.send(()).unwrap(),
        )
        .unwrap();
        drop(worker);
        assert!(read.recv().is_err() && sent.recv().is_err());
    }

    #[test]
    fn stop_discards_a_sample_already_in_progress_and_joins_the_worker() {
        let (entered, started) = mpsc::channel();
        let (resume, waiting) = mpsc::channel();
        let (publish, sent) = mpsc::channel();
        let mut worker = Worker::spawn(
            Duration::ZERO,
            move || {
                entered.send(()).unwrap();
                waiting.recv_timeout(EVERY).ok()
            },
            move |_| publish.send(()).unwrap(),
        )
        .unwrap();
        worker.activate("同期オン 1 件".into());
        sent.try_recv().unwrap();
        started.recv_timeout(EVERY).unwrap();
        // Split the disconnect and join to release the in-flight read only
        // after shutdown has begun, without relying on a sleep or a race.
        drop(worker.start.take());
        resume.send("同期済み 1 件".into()).unwrap();
        worker.stop();
        assert!(worker.handle.is_none() && sent.recv().is_err());
        worker.stop();
    }
}
