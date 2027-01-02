use super::*;
use std::{cell::RefCell, time::Duration};

#[derive(Default)]
struct Session {
    calls: usize,
    events: std::rc::Rc<RefCell<Vec<Value>>>,
}

impl Worker for &mut Session {
    fn dispatch(&mut self, request: Value) -> Result<Value, String> {
        self.calls += 1;
        match request["op"].as_str() {
            Some("load") => Ok(json!(self.calls)),
            _ => Err("未対応".into()),
        }
    }

    fn prepare_close(&self) -> Result<(), String> {
        if self.calls == 1 {
            Err("使用中".into())
        } else {
            Ok(())
        }
    }

    fn close(&self, graceful: bool) {
        self.events.borrow_mut().push(json!({"close":graceful}));
    }

    fn exit(&self) {
        self.events.borrow_mut().push(json!("exit"));
    }
}

#[test]
fn a_refused_shutdown_preserves_the_session_and_only_a_success_exits() {
    let (tx, rx) = mpsc::channel();
    for (id, op) in ["load", "shutdown", "load", "shutdown", "load"]
        .into_iter()
        .enumerate()
    {
        tx.send(json!({"seq":id,"request":{"op":op}})).unwrap();
    }
    drop(tx);
    let mut worker = Session::default();
    let events = worker.events.clone();
    work(&mut worker, rx, |line| events.borrow_mut().push(line));
    assert_eq!(
        *events.borrow(),
        [
            json!({"seq":0,"result":1}),
            json!({"seq":1,"result":{"stopped":false,"reason":"使用中"}}),
            json!({"seq":2,"result":2}),
            json!({"close":true}),
            json!({"seq":3,"result":{"stopped":true}}),
            json!("exit"),
        ]
    );
    assert_eq!(worker.calls, 2);
}

#[test]
fn plain_and_enveloped_requests_survive_bad_input_and_disconnect_drains_the_queue() {
    let (tx, rx) = mpsc::channel();
    let mut signals = Vec::new();
    let mut replies = Vec::new();
    read(&b"bad-private-line\r\n{\"op\":\"load\"}\n{\"seq\":8}\n{\"seq\":9,\"request\":{\"op\":\"cancel\"}}\n"[..],
        tx, |s| signals.push(s == Signal::Disconnected), |v| replies.push(v));
    assert_eq!(signals, [true]);
    let mut worker = Session::default();
    work(&mut worker, rx, |line| replies.push(line));
    assert_eq!(
        replies,
        [
            json!({"error":"操作内容を確認してください。"}),
            json!({"seq":null,"result":1}),
            json!({"seq":8,"error":"未対応"}),
            json!({"seq":9,"error":"未対応"}),
        ]
    );
    assert_eq!(
        *worker.events.borrow(),
        [json!({"close":false}), json!("exit")]
    );
}

#[test]
fn cancellation_keeps_target_precedence_and_never_queues_a_reply() {
    let (tx, rx) = mpsc::channel();
    let mut seen = Vec::new();
    read(
        &br#"{"op":"cancel","extractId":null,"transferId":"ignored"}
{"op":"cancel","transferId":false,"inspectionId":"ignored"}
{"op":"cancel","inspectionId":null,"historyId":"ignored"}
{"op":"cancel","historyId":[],"reviewId":"ignored"}
{"op":"cancel","reviewId":6}
{"op":"cancel","inspectionId":"abc"}
{"op":"cancel","historyId":"def"}
{"op":"cancel","reviewId":"ghi"}
{"op":"cancel"}
"#[..],
        tx,
        |signal| {
            seen.push(match signal {
                Signal::Extract(Value::Null) => 1,
                Signal::Transfer(Value::Bool(false)) => 2,
                Signal::Inspection("abc") => 3,
                Signal::History("def") => 4,
                Signal::Review("ghi") => 5,
                Signal::Cancel => 6,
                Signal::Disconnected => 7,
                _ => panic!("wrong target"),
            })
        },
        |_| panic!("cancellation produced a reply"),
    );
    assert_eq!(seen, [1, 2, 3, 4, 5, 6, 7]);
    assert_eq!(rx.try_recv(), Err(mpsc::TryRecvError::Disconnected));
}

#[test]
fn reader_can_cancel_while_worker_is_waiting_and_before_queue_close() {
    let (tx, rx) = mpsc::channel();
    let (stop, waiting) = mpsc::channel();
    let (started, ready) = mpsc::channel();
    let worker = std::thread::spawn(move || {
        assert_eq!(rx.recv().unwrap(), json!({"op":"inspect"}));
        started.send(()).unwrap();
        waiting.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(rx.recv().is_err());
    });
    read(
        &br#"{"op":"inspect"}
{"op":"cancel","inspectionId":"this"}
"#[..],
        tx,
        |signal| match signal {
            Signal::Inspection("this") => {
                ready.recv_timeout(Duration::from_secs(5)).unwrap();
                stop.send(()).unwrap();
            }
            Signal::Disconnected => {}
            _ => panic!("wrong signal"),
        },
        |_| panic!("unexpected response"),
    );
    worker.join().unwrap();
}

#[test]
fn transfer_can_be_cancelled_before_start_and_disconnect_stops_every_transfer() {
    let ids = TransferCancellation::default();
    let id = "0000000000000000000000000000000a";
    for bad in [json!(null), json!(id.to_uppercase()), json!("0")] {
        assert!(transfer_id(&bad).is_none());
        ids.cancel(&bad);
    }
    assert!(!ids.cancelled(id));
    ids.cancel(&json!(id));
    assert!(ids.cancelled(id));
    for i in 100..132 {
        ids.cancel(&json!(format!("{i:032x}")));
    }
    assert!(!ids.cancelled(id));
    ids.disconnect();
    assert!(ids.cancelled(id));
}

#[test]
fn events_keep_only_progress_and_one_flushed_json_line() {
    #[derive(Default)]
    struct Output(Vec<u8>, usize);
    impl Write for Output {
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            self.0.extend_from_slice(data);
            Ok(data.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            self.1 += 1;
            Ok(())
        }
    }
    let progress = download_progress("受信\n中", Some(12), Some(23));
    assert_eq!(
        download_progress("error", None, None),
        json!({"downloadProgress":{"phase":"error","received":null,"total":null}})
    );
    assert_eq!(
        progress,
        json!({"downloadProgress":{"phase":"受信\n中","received":12,"total":23}})
    );
    let mut out = Output::default();
    write_line(&mut out, &progress.to_string()).unwrap();
    assert_eq!(out.1, 1);
    assert_eq!(out.0.iter().filter(|&&b| b == b'\n').count(), 1);
    assert_eq!(serde_json::from_slice::<Value>(&out.0).unwrap(), progress);
}
