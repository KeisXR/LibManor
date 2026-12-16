use super::*;
use crate::av::AvScanner;
use std::cell::Cell;
use windows_sys::Win32::Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows_sys::Win32::System::Threading::WaitForSingleObject;

#[test]
fn bounded_anonymous_frames_only() {
    assert!(anonymous(b"item_0001.cs"));
    assert!(anonymous(b"item_2000.dll"));
    for name in [
        "Assets/item_0001.cs",
        "product.cs",
        "item_0001.a/b",
        "item_0102.",
        "item_0000.exe\0",
    ] {
        assert!(!anonymous(name.as_bytes()));
    }
    let mut frames = Vec::new();
    for raw in [0u32, 1, 0x4000, 0x8000] {
        let request = Request {
            name: "item_0001.cs".into(),
            bytes: raw.to_le_bytes().to_vec(),
        };
        let reply = [b"AV01".as_slice(), &raw.to_le_bytes()].concat();
        assert_eq!(
            exchange(&mut frames, &mut reply.as_slice(), &request).unwrap(),
            raw
        );
    }
    let mut replies = vec![];
    let _ = serve(frames.as_slice(), &mut replies, |name, bytes| {
        assert_eq!(name, b"item_0001.cs");
        Ok(u32::from_le_bytes(bytes.try_into().unwrap()))
    });
    assert_eq!(replies.len(), 4 * 8);
    for invalid in [
        b"bad!\0\0\0\0\0".as_slice(),
        b"AV01\x0c\xff\xff\xff\xffitem_0001.cs",
        b"AV01\x0c\x01\0\0\0item_0001.cs",
        b"AV01\x07\x01\0\0\0test.csa",
    ] {
        let mut output = vec![];
        assert!(serve(invalid, &mut output, |_, _| panic!("invalid frame")).is_err());
        assert!(output.is_empty());
    }
    let mut output = vec![];
    assert!(serve(frames.as_slice(), &mut output, |_, _| Err(())).is_err());
    assert!(output.is_empty());
}

#[test]
fn does_not_start_after_cancel_or_expiry() {
    let mut worker = Worker::default();
    assert!(worker.scan("item_0001.cs", b"// test", &|| true).is_err());
    assert!(worker.scan("file-name.cs", b"// test", &|| false).is_err());
    worker.deadline = Instant::now();
    assert!(worker.scan("item_0001.cs", b"// test", &|| false).is_err());
    assert!(worker.process.is_none());
}

// 実プロセスのパイプ詰まりを再現する。親のテストがこの 1 件だけを指定した場合にだけ待つ。
#[test]
#[ignore = "helper for stalled_writer_is_reaped"]
fn stalled_reader() {
    if std::env::args().any(|arg| arg == "--exact") {
        thread::sleep(Duration::from_secs(10));
    }
}

#[test]
fn stalled_writer_is_reaped_with_job_and_without_job() {
    let exe = std::env::current_exe().unwrap();
    let command = "test.exe --exact amsi_worker::tests::stalled_reader --ignored";
    let data = vec![b' '; 4 << 20];
    for use_job in [false, true] {
        let process = Process::spawn(&exe, command, use_job).unwrap();
        let handle = process.child.observer();
        let start = Instant::now();
        let deadline = start
            + if use_job {
                Duration::from_millis(150)
            } else {
                FILE_TIME
            };
        let stop = || !use_job && start.elapsed() >= Duration::from_millis(100);
        assert!(
            process
                .request("item_0001.cs", &data, deadline, &stop)
                .is_err()
        );
        assert!(start.elapsed() >= Duration::from_millis(100));
        assert_eq!(
            unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) },
            WAIT_TIMEOUT
        );
        drop(process);
        assert_eq!(
            unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) },
            WAIT_OBJECT_0
        );
        assert!(start.elapsed() < Duration::from_secs(4));
    }
}

// NSIS から取り出した実行ファイルを明示したときだけ、合成したコメントを端末の製品へ渡す。
// $env:VRCLIBMAN_AMSI_TEST_EXE = '...\VRCLibMan.exe'
// cargo test --locked --manifest-path src-tauri/Cargo.toml --lib amsi_worker::tests::installed_worker -- --ignored --exact
#[test]
#[ignore = "requires an explicit packaged executable and a Windows AMSI provider"]
fn installed_worker() {
    let exe = std::env::var_os("VRCLIBMAN_AMSI_TEST_EXE").expect("set VRCLIBMAN_AMSI_TEST_EXE");
    let start = || {
        let mut worker = Worker::default();
        let process = Process::spawn(std::path::Path::new(&exe), COMMAND, true).unwrap();
        let handle = process.child.observer();
        worker.process = Some(process);
        (worker, handle)
    };
    let (mut worker, handle) = start();
    for i in 1..=2 {
        let raw = worker
            .scan(
                &format!("item_{i:04}.cs"),
                b"// VRCLibMan integration test\n",
                &|| false,
            )
            .expect("AMSI unavailable or child did not reply");
        assert!(raw < 0x8000 && !(0x4000..=0x4fff).contains(&raw));
    }
    drop(worker);
    assert_eq!(
        unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) },
        WAIT_OBJECT_0
    );
    let (mut worker, handle) = start();
    let calls = Cell::new(0);
    assert!(
        worker
            .scan("item_0001.cs", b"// cancel\n", &|| {
                calls.set(calls.get() + 1);
                calls.get() > 2
            })
            .is_err()
    );
    assert!(worker.process.is_none());
    assert_eq!(
        unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) },
        WAIT_OBJECT_0
    );
}
