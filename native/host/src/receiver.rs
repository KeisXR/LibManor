//! Desktop loopback listener. Only the command queue changes the switches.
//! HTTP workers check the switches again before the normal origin, credential
//! and per-operation permission checks. Opening the socket grants no access.
use std::{
    net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream},
    sync::{
        Mutex,
        atomic::{AtomicU8, AtomicU16, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};

const UNAVAILABLE: &str = "接続状態を確認できません。";
pub const STOPPED: &str = "受信を開始していません。";

#[derive(Clone, Copy)]
pub enum Link {
    Extension = 1,
    Unity = 2,
    Mcp = 4,
}

pub struct Receivers<Q> {
    enabled: AtomicU8,
    port: AtomicU16,
    server: Mutex<Server<Q>>,
}

struct Server<Q> {
    // Keep the dispatchers and thumbnail worker pool across socket restarts.
    queue: Option<Q>,
    running: Option<Running>,
}

struct Running {
    addr: SocketAddr,
    stop: mpsc::Sender<()>,
    thread: thread::JoinHandle<()>,
}

impl<Q> Default for Receivers<Q> {
    fn default() -> Self {
        Self {
            enabled: AtomicU8::new(0),
            port: AtomicU16::new(0),
            server: Mutex::new(Server {
                queue: None,
                running: None,
            }),
        }
    }
}

impl<Q> Receivers<Q> {
    pub fn port(&self) -> u16 {
        self.port.load(Ordering::Acquire)
    }

    pub fn enabled(&self, link: Link) -> bool {
        self.enabled.load(Ordering::Acquire) & link as u8 != 0
    }

    pub fn set(&self, link: Link, enabled: bool) {
        if enabled {
            self.enabled.fetch_or(link as u8, Ordering::Release);
        } else {
            self.enabled.fetch_and(!(link as u8), Ordering::Release);
        }
    }

    pub fn allows(&self, path: &str, history_mode: impl FnOnce() -> (bool, bool)) -> bool {
        let mask = self.enabled.load(Ordering::Acquire);
        let on = |link: Link| mask & link as u8 != 0;
        if path.starts_with("/unity/") {
            if !on(Link::Unity) {
                return false;
            }
            if !(path.starts_with("/unity/history-") || path.starts_with("/unity/visual-")) {
                return true;
            }
            let (trial, history) = history_mode();
            return trial
                && (path == "/unity/history-status"
                    || (history
                        && matches!(
                            path,
                            "/unity/history-begin"
                                | "/unity/history-poll"
                                | "/unity/history-end"
                                | "/unity/history-import-plan"
                                | "/unity/history-import-mark"
                                | "/unity/visual-config"
                                | "/unity/visual-capture"
                        )));
        }
        if path.starts_with("/mcp/") {
            return on(Link::Mcp) && (path != "/mcp/download_file" || on(Link::Extension));
        }
        on(Link::Extension)
    }

    pub fn listening(&self) -> Result<bool, String> {
        let server = self.server.lock().map_err(|_| UNAVAILABLE)?;
        Ok(server.running.as_ref().is_some_and(|current| {
            current.addr.port() == self.port() && !current.thread.is_finished()
        }))
    }

    pub fn start(
        &self,
        bind: impl FnOnce() -> Result<TcpListener, String>,
        queue: impl FnOnce() -> Result<Q, String>,
        serve: impl FnOnce(TcpListener, Q, mpsc::Receiver<()>) + Send + 'static,
    ) -> Result<(), String>
    where
        Q: Clone + Send + 'static,
    {
        let mut server = self.server.lock().map_err(|_| UNAVAILABLE)?;
        if let Some(current) = &server.running {
            if !current.thread.is_finished() {
                return Ok(());
            }
            // The previous listener exited. Never advertise a dead port as a
            // successful retry or create another dispatcher to replace it.
            self.port.store(0, Ordering::Release);
            server.running = None;
        }
        let listener = bind()?;
        let addr = listener.local_addr().map_err(|_| UNAVAILABLE)?;
        if addr.ip() != Ipv4Addr::LOCALHOST {
            return Err(UNAVAILABLE.into());
        }
        let requests = match &server.queue {
            Some(tx) => tx.clone(),
            None => server.queue.insert(queue()?).clone(),
        };
        let (stop, signal) = mpsc::channel();
        let thread = thread::Builder::new()
            .name("vrclibman-http".into())
            .spawn(move || serve(listener, requests, signal))
            .map_err(|_| "接続を開始できません。アプリを再起動してください。")?;
        server.running = Some(Running { addr, stop, thread });
        self.port.store(addr.port(), Ordering::Release);
        Ok(())
    }

    // Called after a command, including failed attempts to prepare credentials.
    pub fn release_idle(&self) -> bool {
        if self.port() == 0 || self.enabled.load(Ordering::Acquire) != 0 {
            return false;
        }
        let Ok(mut server) = self.server.lock() else {
            return false;
        };
        let Some(running) = server.running.take() else {
            return false;
        };
        self.port.store(0, Ordering::Release);
        // Wake accept with no HTTP data. If socket resources are exhausted,
        // leave the worker to stop on the next accept instead of blocking.
        if running.stop.send(()).is_err()
            || TcpStream::connect_timeout(&running.addr, Duration::from_millis(500)).is_ok()
        {
            let _ = running.thread.join();
        }
        true
    }
}

#[cfg(test)]
mod tests;
