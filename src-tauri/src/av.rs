//! Windows の任意検査。操作内だけで検査済みの同一バイト列を共有する。
//! 製品の判定が Visual Studio や Unity での動作を保証するわけではない。
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{cell::RefCell, collections::HashMap, rc::Rc};

const FILE_BYTES: u64 = 32 << 20;
const PACKAGE_BYTES: u64 = 128 << 20;
const BATCH_BYTES: u64 = 256 << 20;
const FILES: usize = 2_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum AvScan {
    Unsupported,
    Disabled,
    NoTargets,
    Clean,
    NotDetected,
    Review,
    Unavailable,
    Partial,
    Blocked,
    Detected,
}

impl AvScan {
    fn from_raw(raw: u32) -> Self {
        match raw {
            0 => Self::Clean,
            1 => Self::NotDetected,
            0x4000..=0x4fff => Self::Blocked,
            0x8000.. => Self::Detected,
            _ => Self::Review,
        }
    }
    pub(crate) fn stopped(self) -> bool {
        matches!(self, Self::Blocked | Self::Detected)
    }
}

pub(crate) trait AvScanner {
    fn scan(&mut self, name: &str, bytes: &[u8], stop: &dyn Fn() -> bool) -> Result<u32, ()>;
}

struct Batch {
    scanner: Box<dyn AvScanner>,
    cache: HashMap<(&'static str, [u8; 32]), AvScan>,
    bytes: u64,
    failed: bool,
}

#[derive(Default, Clone)]
pub(crate) struct Session(Option<Rc<RefCell<Batch>>>);

impl Session {
    pub(crate) fn new(enabled: bool) -> Self {
        #[cfg(windows)]
        if enabled {
            return Self::with_scanner(Box::<crate::amsi_worker::Worker>::default());
        }
        #[cfg(not(windows))]
        let _ = enabled;
        Self::default()
    }

    pub(crate) fn with_scanner(scanner: Box<dyn AvScanner>) -> Self {
        Self(Some(Rc::new(RefCell::new(Batch {
            scanner,
            cache: HashMap::new(),
            bytes: 0,
            failed: false,
        }))))
    }

    pub(crate) fn package(&self) -> Package {
        Package {
            session: self.clone(),
            ..Default::default()
        }
    }
}

#[derive(Default)]
pub(crate) struct Package {
    session: Session,
    bytes: u64,
    pending: usize,
    limited: bool,
    failed: bool,
    outcome: Option<AvScan>,
}

impl Package {
    pub(crate) fn incomplete(&mut self) {
        self.limited = true;
    }
    pub(crate) fn reserve(&mut self, _ext: &'static str, size: u64) -> bool {
        if self.session.0.is_none() {
            return false;
        }
        if size == 0 {
            return false;
        }
        if size > FILE_BYTES || size > PACKAGE_BYTES - self.bytes {
            self.incomplete();
            return false;
        }
        self.bytes += size;
        self.pending += 1;
        true
    }

    pub(crate) fn scan(&mut self, ext: &'static str, bytes: &[u8], stop: &dyn Fn() -> bool) {
        let Some(batch) = &self.session.0 else { return };
        if self.pending == 0 || bytes.is_empty() || bytes.len() as u64 > FILE_BYTES || stop() {
            self.incomplete();
            return;
        }
        self.pending -= 1;
        let mut hash = Sha256::new();
        for chunk in bytes.chunks(64 << 10) {
            if stop() {
                self.incomplete();
                return;
            }
            hash.update(chunk);
        }
        let digest: [u8; 32] = hash.finalize().into();
        // プロバイダーには拡張子も渡る。同じ本文でも異なる形式の判定は流用しない。
        let ext = match ext {
            "cs" | "dll" | "exe" | "so" | "dylib" | "rsp" | "asmdef" | "asmref" | "js" | "ps1"
            | "bat" | "cmd" | "vbs" => ext,
            _ => "bin",
        };
        let key = (ext, digest);
        let mut batch = batch.borrow_mut();
        let outcome = if let Some(&prior) = batch.cache.get(&key) {
            prior
        } else {
            if batch.cache.len() >= FILES || bytes.len() as u64 > BATCH_BYTES - batch.bytes {
                self.limited = true;
                return;
            }
            if batch.failed {
                self.failed = true;
                return;
            }
            // 元のパスから切り取った文字列を渡さない。匿名名の拡張子も固定の集合に制限。
            let name = format!("item_{:04}.{ext}", batch.cache.len() + 1);
            batch.bytes += bytes.len() as u64;
            let Ok(raw) = batch.scanner.scan(&name, bytes, stop) else {
                self.failed = true;
                batch.failed = true;
                return;
            };
            let verdict = AvScan::from_raw(raw);
            batch.cache.insert(key, verdict);
            verdict
        };
        self.outcome = Some(match (self.outcome, outcome) {
            (Some(AvScan::Detected), _) | (_, AvScan::Detected) => AvScan::Detected,
            (Some(AvScan::Blocked), _) | (_, AvScan::Blocked) => AvScan::Blocked,
            (Some(AvScan::Review), _) | (_, AvScan::Review) => AvScan::Review,
            (Some(AvScan::NotDetected), _) | (_, AvScan::NotDetected) => AvScan::NotDetected,
            _ => AvScan::Clean,
        });
    }

    pub(crate) fn result(&self) -> AvScan {
        if self.session.0.is_none() {
            return if cfg!(windows) {
                AvScan::Disabled
            } else {
                AvScan::Unsupported
            };
        }
        if let Some(status) = self.outcome
            && status.stopped()
        {
            return status;
        }
        if self.limited || self.pending != 0 || self.failed && self.outcome.is_some() {
            return AvScan::Partial;
        }
        if self.failed {
            return AvScan::Unavailable;
        }
        self.outcome.unwrap_or(AvScan::NoTargets)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    struct Mock(VecDeque<Result<u32, ()>>);
    impl AvScanner for Mock {
        fn scan(&mut self, name: &str, _: &[u8], _: &dyn Fn() -> bool) -> Result<u32, ()> {
            assert!(matches!(
                name,
                "item_0001.cs" | "item_0002.dll" | "item_0001.bin"
            ));
            self.0.pop_front().expect("余分な呼出し")
        }
    }
    fn session(replies: Vec<Result<u32, ()>>) -> Session {
        Session::with_scanner(Box::new(Mock(replies.into())))
    }
    fn one(p: &mut Package, ext: &'static str, data: &[u8]) {
        assert!(p.reserve(ext, data.len() as u64));
        p.scan(ext, data, &|| false);
    }
    #[test]
    fn all_provider_results_and_anonymous_names() {
        for (raw, result) in [
            (0, AvScan::Clean),
            (1, AvScan::NotDetected),
            (2, AvScan::Review),
            (0x3fff, AvScan::Review),
            (0x4000, AvScan::Blocked),
            (0x4fff, AvScan::Blocked),
            (0x5000, AvScan::Review),
            (0x7fff, AvScan::Review),
            (0x8000, AvScan::Detected),
            (0xffff, AvScan::Detected),
        ] {
            let mut p = session(vec![Ok(raw)]).package();
            one(&mut p, "Assets/private.cs", b"a");
            assert_eq!(p.result(), result);
        }
        let mut p = session(vec![Err(())]).package();
        one(&mut p, "cs", b"a");
        assert_eq!(p.result(), AvScan::Unavailable);
    }
    #[test]
    fn operation_local_dedup_never_downgrades_an_existing_detection() {
        for (raw, expected) in [
            (0x8000, AvScan::Detected),
            (0x4000, AvScan::Blocked),
            (1, AvScan::Partial),
        ] {
            let batch = session(vec![Ok(raw), Err(())]);
            let mut p = batch.package();
            one(&mut p, "cs", b"first");
            one(&mut p, "dll", b"other");
            assert_eq!(p.result(), expected);
            let mut second = batch.package();
            one(&mut second, "cs", b"first");
            assert_eq!(second.result(), AvScan::from_raw(raw));
        }
    }
    #[test]
    fn empty_source_and_distinct_content_names() {
        let mut p = session(vec![Ok(0), Ok(0x8000)]).package();
        assert!(!p.reserve("cs", 0));
        assert_eq!(p.result(), AvScan::NoTargets);
        one(&mut p, "cs", b"sample");
        one(&mut p, "cs", b"sample");
        one(&mut p, "dll", b"sample");
        assert_eq!(p.result(), AvScan::Detected);
    }
    #[test]
    fn limits_and_no_target_do_not_start_a_worker() {
        let session = session(vec![]);
        let mut p = session.package();
        assert_eq!(p.result(), AvScan::NoTargets);
        assert!(!p.reserve("bin", FILE_BYTES + 1));
        assert_eq!(p.result(), AvScan::Partial);
        for _ in 0..4 {
            assert!(p.reserve("bin", FILE_BYTES));
        }
        assert!(!p.reserve("bin", 1));
        let mut p = session.package();
        session.0.as_ref().unwrap().borrow_mut().bytes = BATCH_BYTES;
        one(&mut p, "cs", b"something");
        assert_eq!(p.result(), AvScan::Partial);
        let mut p = session.package();
        one_cancelled(&mut p);
        let mut p = Session::default().package();
        assert!(!p.reserve("cs", 1));
        assert_eq!(
            p.result(),
            if cfg!(windows) {
                AvScan::Disabled
            } else {
                AvScan::Unsupported
            }
        );
    }
    fn one_cancelled(p: &mut Package) {
        assert!(p.reserve("cs", 1));
        p.scan("cs", b"x", &|| true);
        assert_eq!(p.result(), AvScan::Partial);
    }
}
