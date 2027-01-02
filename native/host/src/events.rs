//! The same sink receives notifications from startup, commands and background
//! jobs. Never expose a path, request, account or extension credential here.
use crate::{download_progress, extract_progress::Tracker, send};
use libmanor_domain::{
    model::{Change, JobProgress},
    progress::ProgressSink,
};
use serde_json::{Value, json};

#[derive(Default)]
pub struct Events {
    pub extracts: Tracker,
}

fn packet(change: Change) -> Value {
    match change {
        Change::Library | Change::Purchases => json!({"changed": true}),
        Change::UnityIndex => json!({"unityIndexChanged": true}),
        Change::InspectionIndex => json!({"inspectionIndexChanged": true}),
        Change::History => json!({"historyChanged": true}),
        // The connection state may change again before delivery. The desktop
        // asks for fresh status, even on disconnect.
        Change::Extension(_) => json!({"connectionChanged": true}),
    }
}

impl Events {
    pub fn notify(&self, change: Change) {
        send(packet(change));
    }

    pub fn download(&self, phase: &str, received: Option<u64>, total: Option<u64>) {
        send(download_progress(phase, received, total));
    }
}

impl ProgressSink for Events {
    fn send(&self, progress: JobProgress) {
        self.extracts.send(progress);
    }
}

#[cfg(test)]
#[test]
fn only_the_refresh_flag_crosses_the_desktop_boundary() {
    for (change, key) in [
        (Change::Library, "changed"),
        (Change::Purchases, "changed"),
        (Change::UnityIndex, "unityIndexChanged"),
        (Change::InspectionIndex, "inspectionIndexChanged"),
        (Change::History, "historyChanged"),
        (Change::Extension(true), "connectionChanged"),
        (Change::Extension(false), "connectionChanged"),
    ] {
        assert_eq!(packet(change), json!({(key):true}));
    }
}
