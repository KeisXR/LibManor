//! Owned by the desktop process for the lifetime of its stdin session.
//! The request thread can wait on this runtime without stopping background
//! jobs or the separate cancellation reader.
pub fn request_runtime() -> std::io::Result<tokio::runtime::Runtime> {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
}

#[cfg(test)]
#[test]
fn request_runtime_keeps_background_tasks_alive_between_commands() {
    use std::{sync::mpsc, thread, time::Duration};
    use tokio::runtime::Handle;

    let runtime = request_runtime().unwrap();
    assert!(Handle::try_current().is_err());
    let worker = thread::current().id();
    let (release, wait) = tokio::sync::oneshot::channel::<()>();
    let (finished, done) = mpsc::channel();
    let preview = runtime.block_on(async move {
        let task = tokio::spawn(async move {
            wait.await.unwrap();
            finished.send(Handle::current().id()).unwrap();
        });
        let blocking = tokio::task::spawn_blocking(|| thread::current().id());
        assert_ne!(blocking.await.unwrap(), worker);
        task
    });
    // A preview must finish while the command thread waits for new input.
    release.send(()).unwrap();
    assert_eq!(
        done.recv_timeout(Duration::from_secs(5)).unwrap(),
        runtime.handle().id()
    );
    runtime.block_on(preview).unwrap();
    assert!(Handle::try_current().is_err());
}
