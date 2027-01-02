//! MCP requests can run concurrently with the foreground download. An
//! opaque process-local number is enough to keep their counters separate.
use serde_json::{Value, json};
use std::sync::atomic::{AtomicU64, Ordering};

pub struct AgentDownload {
    id: u64,
    send: fn(Value),
}

impl AgentDownload {
    pub fn start() -> Self {
        Self::with_sender(crate::send)
    }

    fn with_sender(send: fn(Value)) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        Self {
            id: NEXT.fetch_add(1, Ordering::Relaxed),
            send,
        }
    }

    pub fn report(&self, phase: &str, received: Option<u64>, total: Option<u64>) {
        if matches!(phase, "queued" | "receiving" | "moving") {
            self.emit(phase, received, total);
        }
    }

    fn emit(&self, phase: &str, received: Option<u64>, total: Option<u64>) {
        (self.send)(json!({"agentDownload": {
            "id": self.id, "phase": phase, "received": received, "total": total
        }}));
    }
}

impl Drop for AgentDownload {
    fn drop(&mut self) {
        // Even an early enqueue failure must retire just this operation.
        self.emit("end", None, None);
    }
}

#[test]
fn overlapping_requests_never_publish_foreground_bytes_or_private_text() {
    use std::sync::Mutex;
    static MESSAGES: Mutex<Vec<Value>> = Mutex::new(Vec::new());
    let capture = |packet| MESSAGES.lock().unwrap().push(packet);
    let first = AgentDownload::with_sender(capture);
    let second = AgentDownload::with_sender(capture);
    let (a, b) = (first.id, second.id);
    assert_ne!(a, b);
    first.report("receiving", Some(2), Some(6));
    second.report("queued", None, None);
    first.report("private file or error", None, None);
    drop(second);
    first.report("moving", None, None);
    drop(first);
    assert_eq!(
        *MESSAGES.lock().unwrap(),
        vec![
            json!({"agentDownload":{"id":a,"phase":"receiving","received":2,"total":6}}),
            json!({"agentDownload":{"id":b,"phase":"queued","received":null,"total":null}}),
            json!({"agentDownload":{"id":b,"phase":"end","received":null,"total":null}}),
            json!({"agentDownload":{"id":a,"phase":"moving","received":null,"total":null}}),
            json!({"agentDownload":{"id":a,"phase":"end","received":null,"total":null}}),
        ]
    );
}
