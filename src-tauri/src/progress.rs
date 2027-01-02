//! Select one progress destination for each process. Only the inherited
//! desktop channel receives native jobs, without serializing private text.
use crate::model::JobProgress;
use libmanor_domain::progress::ProgressSink;
pub use libmanor_domain::progress::{INTERRUPTED_MESSAGE, counted_message, step_message};
#[cfg(feature = "uno-host")]
use tauri::Manager;
use tauri::{AppHandle, Emitter};

#[cfg(feature = "uno-host")]
use crate::changes::DesktopEvents;

pub const EVENT: &str = "job-progress";

pub enum AppProgress {
    Web(AppHandle),
    #[cfg(feature = "uno-host")]
    Desktop(DesktopEvents),
}

impl From<AppHandle> for AppProgress {
    fn from(app: AppHandle) -> Self {
        #[cfg(feature = "uno-host")]
        if let Some(sink) = app.try_state::<DesktopEvents>() {
            return Self::Desktop(sink.inner().clone());
        }
        Self::Web(app)
    }
}

impl ProgressSink for AppProgress {
    fn send(&self, progress: JobProgress) {
        match self {
            Self::Web(app) => {
                let _ = app.emit(EVENT, progress);
            }
            #[cfg(feature = "uno-host")]
            Self::Desktop(sink) => sink.send(progress),
        }
    }
}

// The extension and the legacy browser have distinct status models. Keep
// their filenames, account identifiers and error details out of stdout.
#[cfg(feature = "uno-host")]
pub(crate) fn desktop_download(
    app: &AppHandle,
    phase: &str,
    received: Option<u64>,
    total: Option<u64>,
) -> bool {
    let Some(events) = app.try_state::<DesktopEvents>() else {
        return false;
    };
    events.download(phase, received, total);
    true
}

pub type ProgressGuard = libmanor_domain::progress::ProgressGuard<AppProgress>;
