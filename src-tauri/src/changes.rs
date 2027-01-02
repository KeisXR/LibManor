//! Route each notification to exactly one frontend. The standalone Windows
//! host installs its sink before any profile is opened or workers start.
pub(crate) use crate::model::Change;
#[cfg(feature = "uno-host")]
use tauri::Manager;
use tauri::{AppHandle, Emitter};

#[cfg(feature = "uno-host")]
pub(crate) type DesktopEvents = std::sync::Arc<libmanor_host::Events>;

pub(crate) trait NotifyChange {
    fn notify_change(&self, change: Change);
}

impl NotifyChange for AppHandle {
    fn notify_change(&self, change: Change) {
        #[cfg(feature = "uno-host")]
        if let Some(events) = self.try_state::<DesktopEvents>() {
            events.notify(change);
            return;
        }
        let _ = match change {
            Change::Library => self.emit("library-changed", ()),
            Change::Purchases => self.emit("purchases-changed", ()),
            Change::UnityIndex => self.emit(crate::unity_index_jobs::CHANGED_EVENT, ()),
            Change::InspectionIndex => self.emit("inspection-index-changed", ()),
            Change::History => self.emit("local-history-changed", ()),
            Change::Extension(connected) => self.emit("extension-bridge-changed", connected),
        };
    }
}
