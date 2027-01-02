use serde_json::Value;
use std::{
    collections::VecDeque,
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

pub fn transfer_id(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| {
        s.len() == 32
            && s.bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    })
}

// The host serializes commands, but a cancellation can arrive on the pipe
// before the worker dequeues its matching request.
#[derive(Default)]
pub struct TransferCancellation {
    stopped: AtomicBool,
    ids: Mutex<VecDeque<String>>,
}

impl TransferCancellation {
    pub fn cancel(&self, id: &Value) {
        if let Some(id) = transfer_id(id)
            && let Ok(mut ids) = self.ids.lock()
        {
            if ids.len() >= 32 {
                ids.pop_front();
            }
            ids.push_back(id.to_owned());
        }
    }

    pub fn disconnect(&self) {
        self.stopped.store(true, Ordering::Release);
    }

    pub fn cancelled(&self, id: &str) -> bool {
        self.stopped.load(Ordering::Acquire)
            || self
                .ids
                .lock()
                .map_or(true, |ids| ids.iter().any(|v| v == id))
    }
}
