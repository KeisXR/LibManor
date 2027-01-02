//! LibManor desktop's private, inherited stdin/stdout protocol.
//! A single worker owns the library session. Cancellation must still work
//! while that worker is blocked inside a request. No GUI runtime is needed.
#![forbid(unsafe_code)]

mod agent_download;
pub use agent_download::AgentDownload;
mod events;
pub use events::Events;
pub mod extract_progress;
pub mod receiver;
mod runtime;
pub use runtime::request_runtime;
pub mod session;
mod transfer;
pub use transfer::{TransferCancellation, transfer_id};

use serde_json::{Value, json};
use std::{
    io::{BufRead, Write},
    sync::mpsc,
};

pub const PROTOCOL: u32 = 1;

/// The host adapter owns the session, the profile lease and the application
/// lifetime. A refused close must leave the same worker ready for a retry.
pub trait Worker {
    fn dispatch(&mut self, request: Value) -> Result<Value, String>;
    fn prepare_close(&self) -> Result<(), String>;
    fn close(&self, graceful: bool);
    fn exit(&self);
}

#[derive(Debug, PartialEq)]
pub enum Signal<'a> {
    Extract(&'a Value),
    Transfer(&'a Value),
    Inspection(&'a str),
    History(&'a str),
    Review(&'a str),
    Cancel,
    Disconnected,
}

// Field presence has precedence over validity. Never turn a malformed
// targeted request into a cancellation of a different or unrelated job.
fn cancellation(packet: &Value) -> Option<Signal<'_>> {
    if let Some(id) = packet.get("extractId") {
        Some(Signal::Extract(id))
    } else if let Some(id) = packet.get("transferId") {
        Some(Signal::Transfer(id))
    } else if let Some(id) = packet.get("inspectionId") {
        id.as_str().map(Signal::Inspection)
    } else if let Some(id) = packet.get("historyId") {
        id.as_str().map(Signal::History)
    } else if let Some(id) = packet.get("reviewId") {
        id.as_str().map(Signal::Review)
    } else {
        Some(Signal::Cancel)
    }
}

fn write_line(mut out: impl Write, line: &str) -> std::io::Result<()> {
    writeln!(out, "{line}")?;
    out.flush()
}

/// Events and replies share stdout. Serialize before taking its lock and
/// release it only after the complete line has been flushed.
pub fn send(message: Value) {
    let line = message.to_string();
    let _ = write_line(std::io::stdout().lock(), &line);
}

/// Only expose the progress counters. Paths and browser errors stay private.
pub fn download_progress(phase: &str, received: Option<u64>, total: Option<u64>) -> Value {
    json!({"downloadProgress": {
        "phase": phase, "received": received, "total": total
    }})
}

fn read(
    input: impl BufRead,
    tx: mpsc::Sender<Value>,
    mut signal: impl FnMut(Signal<'_>),
    mut reply: impl FnMut(Value),
) {
    for line in input.lines().map_while(Result::ok) {
        let Ok(packet) = serde_json::from_str::<Value>(&line) else {
            reply(json!({"error":"操作内容を確認してください。"}));
            continue;
        };
        // Only unwrapped cancel packets bypass the serialized worker.
        if packet["op"] == "cancel" {
            if let Some(target) = cancellation(&packet) {
                signal(target);
            }
        } else if tx.send(packet).is_err() {
            break;
        }
    }
    // Notify in-flight work first. Dropping the sender then lets the worker
    // drain queued requests and stop the receiver after the parent exits.
    signal(Signal::Disconnected);
    drop(tx);
}

fn work(mut worker: impl Worker, queue: mpsc::Receiver<Value>, mut reply: impl FnMut(Value)) {
    for packet in queue {
        // The test harness and older development clients send plain requests.
        let seq = packet.get("seq").and_then(Value::as_u64);
        let request = match packet {
            Value::Object(mut fields) if seq.is_some() => {
                fields.remove("request").unwrap_or_default()
            }
            plain => plain,
        };
        if request["op"] == "shutdown" {
            if let Err(reason) = worker.prepare_close() {
                reply(json!({"result":{"stopped":false,"reason":reason},"seq":seq}));
                continue;
            }
            worker.close(true);
            reply(json!({"result":{"stopped":true},"seq":seq}));
            worker.exit();
            return;
        }
        match worker.dispatch(request) {
            Ok(data) => reply(json!({"result":data,"seq":seq})),
            Err(error) => reply(json!({"error":error,"seq":seq})),
        }
    }
    worker.close(false);
    worker.exit();
}

/// Construct the worker on its own thread. The session can own thread-local
/// resources. The reader stays available for signals through blocking jobs.
pub fn serve<W: Worker>(
    create: impl FnOnce() -> W + Send + 'static,
    signal: impl FnMut(Signal<'_>),
) {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || work(create(), rx, send));
    read(std::io::stdin().lock(), tx, signal, send);
}

#[cfg(test)]
mod tests;
