//! Unity へ渡すファイルを操作ごとに隔離する。画面は検査結果と番号だけを持ち、
//! 実体の場所・内容・渡し先・未送信分は Rust 側で管理する。
use crate::{
    commands, library_files, package_security, progress::ProgressGuard, unity_import as import,
};
use import::{LaunchMode, PreparedPackage, UnityTarget};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, Read, Seek};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};
use tempfile::TempDir;

pub(crate) mod cache;

const EXPIRED: &str = "検査の有効期限が切れたか、選択が変わりました。もう一度選んでください";
const CHANGED: &str = "検査したパッケージを確認できません。もう一度選んでください";
const STOPPED: &str = "検査を中止したか、時間の上限に達しました";
const TOO_BIG: &str = "一度に検査できる容量を超えました。選択を減らしてください";
const TTL: Duration = Duration::from_secs(15 * 60);
const MAX_PACKAGES: usize = 256;
const MAX_BYTES: u64 = 8 << 30;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Owner {
    Desktop(LaunchMode, Option<UnityTarget>),
    Extension(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Action {
    Proceed,
    Review,
    Stop,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Level {
    Info,
    Notice,
    High,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Coverage {
    Complete,
    Partial,
}

use crate::av::AvScan;
use crate::model::ImportConfirmation;

#[derive(Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Report {
    level: Level,
    coverage: Coverage,
    av_scan: AvScan,
    name: String,
    size: u64,
    pub action: Action,
    reason: String,
    findings: Vec<package_security::Finding>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Review {
    skip_review: bool,
    operation_id: String,
    pub packages: Vec<Report>,
    // Only the private desktop channel displays the captured local destination.
    #[cfg(feature = "uno-host")]
    #[serde(skip)]
    pub destination_label: Option<String>,
    #[cfg(feature = "uno-host")]
    #[serde(skip)]
    pub destination_project: Option<String>,
    #[cfg(feature = "uno-host")]
    #[serde(skip)]
    pub expires_at_ms: u64,
    // Display-only comparison after Import. Never sent over the public IPC.
    #[cfg(feature = "uno-host")]
    #[serde(skip)]
    pub source_stamps: Vec<Option<String>>,
}

#[derive(Clone, Serialize)]
pub(crate) struct Verified {
    #[serde(flatten)]
    pub package: PreparedPackage,
    sha256: String,
}

struct Item {
    file: Verified,
    report: Report,
    sent: bool,
}

pub(crate) struct Batch {
    #[cfg(feature = "uno-host")]
    source_stamps: Vec<Option<String>>,
    skip_review: bool,
    root: TempDir,
    items: Vec<Item>,
    pub(crate) destination: Option<commands::Destination>,
    remaining: Option<Vec<usize>>,
    deadline: Instant,
    cancelled: Arc<AtomicBool>,
}

// 途中まで送ってから中止した場合も、既に Unity が参照しているものだけは
// 起動時の通常のキャッシュ掃除まで残す。
impl Drop for Batch {
    fn drop(&mut self) {
        if self.items.iter().any(|item| item.sent) {
            self.root.disable_cleanup(true);
            for item in self.items.iter().filter(|item| !item.sent) {
                if let Ok(path) = checked_path(self.root.path(), &item.file.package) {
                    let _ = fs::remove_file(path);
                }
            }
        }
    }
}

// Unity uses the staged filename as its Import window title and clips the right side.
fn package_label(name: &str) -> Option<String> {
    let safe = import::safe_file_name(name)?;
    Some(
        Path::new(&safe)
            .file_stem()?
            .to_str()?
            .chars()
            .take(40)
            .collect(),
    )
}

fn checked_path(root: &Path, package: &PreparedPackage) -> Result<PathBuf, String> {
    let path = Path::new(&package.path);
    let resolved = fs::canonicalize(path).map_err(|_| CHANGED)?;
    let resolved = library_files::without_verbatim_prefix(&resolved);
    if resolved != path
        || !resolved.starts_with(root)
        || !path
            .extension()
            .is_some_and(|v| v.eq_ignore_ascii_case("unitypackage"))
        || !fs::symlink_metadata(path).is_ok_and(|m| m.is_file())
    {
        return Err(CHANGED.into());
    }
    Ok(resolved)
}

/// 読み取ったものそのものをハッシュする。検査のために開き直すと、別の内容を
/// 読んでしまう可能性がある。途中までしか読めなかった結果には許可を付けない。
struct Hashed<'a> {
    input: File,
    initial_len: u64,
    sha: Sha256,
    stop: &'a dyn Fn() -> bool,
    bytes: u64,
}
impl Read for Hashed<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if (self.stop)() {
            return Err(io::Error::other(STOPPED));
        }
        let n = self.input.read(buf)?;
        self.bytes += n as u64;
        if self.bytes > MAX_BYTES {
            return Err(io::Error::other(TOO_BIG));
        }
        self.sha.update(&buf[..n]);
        Ok(n)
    }
}
impl<'a> Hashed<'a> {
    fn open(path: &Path, stop: &'a dyn Fn() -> bool) -> Result<Self, String> {
        let input = File::open(path).map_err(|_| CHANGED)?;
        Self::from_file(input, stop)
    }
    fn from_file(input: File, stop: &'a dyn Fn() -> bool) -> Result<Self, String> {
        let initial_len = input.metadata().map_err(|_| CHANGED)?.len();
        if initial_len > MAX_BYTES {
            return Err(TOO_BIG.into());
        }
        Ok(Self {
            input,
            initial_len,
            sha: Sha256::new(),
            stop,
            bytes: 0,
        })
    }
    fn full_hash(&mut self) -> Result<String, String> {
        let mut buffer = vec![0; 128 * 1024];
        while self.read(&mut buffer).map_err(|_| CHANGED)? != 0 {}
        self.finish_at_eof()
    }
    fn rewind(&mut self) -> Result<(), String> {
        self.input.rewind().map_err(|_| CHANGED)?;
        self.bytes = 0;
        self.sha = Sha256::new();
        Ok(())
    }

    fn finish_at_eof(&mut self) -> Result<String, String> {
        if self.read(&mut [0]).map_err(|_| CHANGED)? != 0
            || self.initial_len != self.bytes
            || self.input.metadata().map_err(|_| CHANGED)?.len() != self.bytes
        {
            return Err(CHANGED.into());
        }
        Ok(format!("{:x}", self.sha.clone().finalize()))
    }
}

fn inspect_stream(
    mut stream: Hashed<'_>,
    package: PreparedPackage,
    stop: &dyn Fn() -> bool,
    remaining: &mut u64,
    av: crate::av::Package,
    index: Option<&cache::Cache>,
    mut inventory: Option<&mut cache::Inventory>,
) -> Result<Item, String> {
    let mut report = Report {
        name: package
            .name
            .chars()
            .filter(|c| !crate::package_security::is_unsafe_char(*c))
            .take(400)
            .collect(),
        size: package.size,
        level: Level::High,
        coverage: Coverage::Partial,
        av_scan: av.result(),
        action: Action::Stop,
        reason: String::new(),
        findings: Vec::new(),
    };
    if let Some(index) = index
        && matches!(report.av_scan, AvScan::Disabled | AvScan::Unsupported)
        && index.has_size(stream.initial_len)
    {
        let digest = stream.full_hash()?;
        if let Some(saved) = index.hit(&digest, remaining, inventory.as_deref_mut()) {
            if stop() {
                return Err(STOPPED.into());
            }
            let mut saved = saved;
            saved.name = report.name;
            saved.size = report.size;
            saved.av_scan = report.av_scan;
            return Ok(Item {
                file: Verified {
                    package,
                    sha256: digest,
                },
                report: saved,
                sent: false,
            });
        }
        stream.rewind()?;
    }
    let mut content = package_security::Content::with_av(av);
    if inventory.is_some() {
        content.track_changes();
    }
    let result = (|| -> Result<String, String> {
        report.findings =
            package_security::inspect_pass(&mut stream, stop, remaining, &mut content)?;
        let digest = stream.finish_at_eof()?;
        if content.next_pass() {
            stream.rewind()?;
            package_security::inspect_pass(&mut stream, stop, remaining, &mut content)?;
            if stream.finish_at_eof()? != digest {
                return Err(CHANGED.into());
            }
        }
        Ok(digest)
    })();
    let av_scan = content.take_av().result();
    let result = result.and_then(|digest| {
        if let Some(output) = inventory {
            *output = content.fingerprints();
        }
        let analysis = content.finish()?;
        report.findings.extend(analysis.findings);
        report.coverage = if analysis.partial {
            Coverage::Partial
        } else {
            Coverage::Complete
        };
        let review = analysis.high || analysis.partial || report.findings.iter().any(|f| f.review);
        report.action = if review {
            Action::Review
        } else {
            Action::Proceed
        };
        report.level = if analysis.high {
            Level::High
        } else if review {
            Level::Notice
        } else {
            Level::Info
        };
        Ok(digest)
    });
    let mut sha256 = result.unwrap_or_else(|reason| {
        report.reason = reason.clone();
        report.findings.push(package_security::Finding {
            kind: "inspection_stopped".into(),
            label: reason,
            count: 1,
            paths: vec![],
            review: true,
        });
        String::new()
    });
    report.apply_av(av_scan);
    if report.action == Action::Stop {
        sha256.clear();
    }
    if stop() {
        return Err(STOPPED.into());
    }
    Ok(Item {
        file: Verified { package, sha256 },
        report,
        sent: false,
    })
}

impl Report {
    fn apply_av(&mut self, av: AvScan) {
        self.av_scan = av;
        let (kind, label) = match av {
            AvScan::Blocked => (
                "av_blocked",
                "セキュリティ製品の管理者ポリシーで禁止されています",
            ),
            AvScan::Detected => ("av_detected", "セキュリティ製品が脅威を検出しました"),
            AvScan::Partial => ("av_partial", "一部の追加検査が完了しませんでした"),
            AvScan::Unavailable => (
                "av_unavailable",
                "セキュリティ製品による追加検査を実行できませんでした",
            ),
            AvScan::Review => (
                "av_review",
                "セキュリティ製品から確認が必要な結果が返りました",
            ),
            _ => return,
        };
        if av.stopped() {
            if self.reason.is_empty() {
                self.reason = label.into();
            }
            self.action = Action::Stop;
            self.level = Level::High;
        } else {
            if matches!(av, AvScan::Partial | AvScan::Unavailable) {
                self.coverage = Coverage::Partial;
            }
            if self.action == Action::Proceed {
                self.action = Action::Review;
            }
            if self.level == Level::Info {
                self.level = Level::Notice;
            }
        }
        self.findings.push(package_security::Finding {
            kind: kind.into(),
            label: label.into(),
            count: 1,
            paths: vec![],
            review: true,
        });
    }
}

const REPORT_BYTES: usize = (8 << 20) - 4096;

fn json_size(value: &impl Serialize) -> Result<usize, String> {
    struct Bytes(usize);
    impl io::Write for Bytes {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0 = self.0.saturating_add(buf.len());
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    let mut bytes = Bytes(0);
    serde_json::to_writer(&mut bytes, value).map_err(|_| TOO_BIG)?;
    Ok(bytes.0)
}

impl Report {
    // 大きな応答を一度作ってから捨てない。最終的な JSON のエスケープ分も数える。
    fn limit_examples(&mut self, limit: usize) -> Result<(), String> {
        while json_size(self)? > limit {
            let largest = self
                .findings
                .iter()
                .map(|f| f.paths.len())
                .max()
                .unwrap_or(0);
            if largest == 0 {
                return Err(TOO_BIG.into());
            }
            for f in &mut self.findings {
                f.paths.truncate(largest / 2);
            }
        }
        Ok(())
    }
}

impl Report {
    // 検査結果・キャッシュを変えず、対話操作の確認画面だけを省く。未知の要確認は必ず表示する。
    fn allows_automatic_handoff(&self, mode: ImportConfirmation) -> bool {
        if self.coverage != Coverage::Complete
            || !matches!(
                self.av_scan,
                AvScan::Disabled
                    | AvScan::Unsupported
                    | AvScan::NoTargets
                    | AvScan::Clean
                    | AvScan::NotDetected
            )
        {
            return false;
        }
        match (self.action, self.level) {
            (Action::Proceed, Level::Info) => !self.findings.iter().any(|f| f.review),
            (Action::Review, Level::Notice) if mode != ImportConfirmation::Strict => {
                let mut known_reason = false;
                for finding in self.findings.iter().filter(|f| f.review) {
                    match finding.kind.as_str() {
                        "editor_script" | "assembly_editor" | "edit_callback"
                        | "build_callback" => {}
                        "network" | "network_response" | "local_network" | "file_read"
                        | "file_change"
                            if mode == ImportConfirmation::Minimal => {}
                        _ => return false,
                    }
                    known_reason = true;
                }
                known_reason
            }
            _ => false,
        }
    }
}

impl Batch {
    fn apply_interactive_policy(&mut self, mode: ImportConfirmation) {
        self.skip_review = self.items.iter().any(|i| i.report.action == Action::Review)
            && self
                .items
                .iter()
                .all(|i| i.report.allows_automatic_handoff(mode));
    }

    fn reports(&self) -> Result<Vec<Report>, String> {
        let refs = self.items.iter().map(|i| &i.report).collect::<Vec<_>>();
        if json_size(&refs)? >= REPORT_BYTES {
            return Err(TOO_BIG.into());
        }
        Ok(refs.into_iter().cloned().collect())
    }

    pub(crate) fn mark_sent(&mut self, indices: &[usize]) {
        for &index in indices {
            self.items[index].sent = true;
        }
    }

    fn check_selection(&self, indices: &[usize], confirmed: bool) -> Result<(), String> {
        if self.cancelled.load(Ordering::Relaxed)
            || self.deadline <= Instant::now()
            || indices.is_empty()
            || indices.windows(2).any(|w| w[0] >= w[1])
            || self.remaining.as_ref().is_some_and(|left| left != indices)
        {
            return Err(EXPIRED.into());
        }
        for &index in indices {
            let item = self.items.get(index).ok_or(EXPIRED)?;
            if item.sent || item.report.action == Action::Stop || item.file.sha256.is_empty() {
                return Err(EXPIRED.into());
            }
            if item.report.action == Action::Review
                && !confirmed
                && self.remaining.is_none()
                && !(self.skip_review && indices.len() == self.items.len())
            {
                return Err("検査結果を確認してから渡してください".into());
            }
        }
        Ok(())
    }

    pub(crate) fn paths(&self, indices: &[usize]) -> Vec<PathBuf> {
        indices
            .iter()
            .map(|&i| PathBuf::from(&self.items[i].file.package.path))
            .collect()
    }

    pub(crate) fn check_live(&self) -> Result<(), String> {
        if self.cancelled.load(Ordering::Acquire) || Instant::now() >= self.deadline {
            Err(EXPIRED.into())
        } else {
            Ok(())
        }
    }

    // Unity supplies only the package name in its callbacks. Tag just the private staged
    // copy, never the source. The report (and therefore the UI) keeps the original name.
    // Failures here only turn off automatic continuation, never skip the pre-send checks.
    pub(crate) fn tag_import(&mut self, index: usize) -> Option<String> {
        let file = &mut self.items.get_mut(index)?.file.package;
        let original = checked_path(self.root.path(), file).ok()?;
        let stamp = crate::mcp_api::generate_token();
        let label = package_label(&file.name)?;
        let dir = tempfile::Builder::new()
            .prefix("send-")
            .tempdir_in(self.root.path())
            .ok()?;
        let tagged = dir
            .path()
            .join(format!("{label}-VRCLibMan-{stamp}.unitypackage"));
        let path = tagged.to_str()?.to_owned();
        fs::rename(&original, tagged).ok()?;
        let _ = dir.keep();
        file.path = path;
        Some(stamp)
    }

    pub(crate) fn verify(&self, index: usize) -> Result<(), String> {
        let stop = || self.cancelled.load(Ordering::Relaxed) || Instant::now() >= self.deadline;
        let item = self.items.get(index).ok_or(EXPIRED)?;
        let path = checked_path(self.root.path(), &item.file.package)?;
        if item.sent || Hashed::open(&path, &stop)?.full_hash()? != item.file.sha256 || stop() {
            return Err(CHANGED.into());
        }
        Ok(())
    }

    /// 呼び出し先がパスを受け取った直後にエラーを返す場合もあるので、
    /// 呼び出す直前から掃除の対象外にする。
    #[cfg(test)]
    fn sending(&mut self, index: usize) -> Result<(), String> {
        self.verify(index)?;
        self.items[index].sent = true;
        Ok(())
    }

    pub(crate) fn expires_at_ms(&self) -> u64 {
        let left = self.deadline.saturating_duration_since(Instant::now());
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|now| now.saturating_add(left).as_millis() as u64)
            .unwrap_or(0)
    }

    pub(crate) fn release(mut self, indices: &[usize]) -> Result<Vec<Verified>, String> {
        for &index in indices {
            self.verify(index)?;
        }
        self.check_live()?;
        Ok(indices
            .iter()
            .map(|&index| {
                self.items[index].sent = true;
                let item = &self.items[index];
                let mut verified = item.file.clone();
                verified.package.name.clone_from(&item.report.name);
                verified
            })
            .collect())
    }

    pub(crate) fn names(&self) -> Vec<&str> {
        self.items.iter().map(|i| i.report.name.as_str()).collect()
    }

    pub(crate) fn unattended(&self) -> Result<Vec<usize>, String> {
        if self.items.iter().any(|i| {
            let r = &i.report;
            r.action != Action::Proceed
                || r.level != Level::Info
                || r.coverage != Coverage::Complete
                || r.findings.iter().any(|f| f.review)
                || !matches!(
                    r.av_scan,
                    AvScan::Clean
                        | AvScan::NotDetected
                        | AvScan::Disabled
                        | AvScan::Unsupported
                        | AvScan::NoTargets
                )
        }) {
            return Err(
                "パッケージに確認が必要です。アプリの「Unityで開く」で検査結果を確認してください"
                    .into(),
            );
        }
        let indices = (0..self.items.len()).collect::<Vec<_>>();
        self.check_selection(&indices, false)?;
        Ok(indices)
    }
}

#[derive(Clone, Copy, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ImportOutcome {
    Completed,
    Cancelled,
    Failed,
}

struct ImportReceipt {
    pid: u32,
    stamp: String,
    outcome: Option<ImportOutcome>,
}

// Unity can report the new import before the sender returns. Keep it separate
// from the previous receipt until we know whether a package actually left.
struct Dispatch {
    indices: Vec<usize>,
    receipt: Option<ImportReceipt>,
}

struct Pending {
    #[cfg(feature = "uno-host")]
    direct_desktop: bool,
    receipt: Option<ImportReceipt>,
    dispatch: Option<Dispatch>,
    owner: Owner,
    request_id: Option<String>,
    expires: Instant,
    cancelled: Arc<AtomicBool>,
    ready: Option<Batch>,
}

impl Pending {
    fn check_previous(&self) -> Result<(), String> {
        if self.cancelled.load(Ordering::Acquire) || self.expires <= Instant::now() {
            return Err(EXPIRED.into());
        }
        if matches!(
            self.receipt.as_ref().and_then(|r| r.outcome),
            Some(ImportOutcome::Failed | ImportOutcome::Cancelled)
        ) {
            return Err("前の Import が完了しなかったため、残りの受け渡しを停止しました".into());
        }
        Ok(())
    }
}

#[derive(Default)]
pub(crate) struct Registry(
    Mutex<HashMap<String, Pending>>,
    Mutex<std::collections::VecDeque<(Option<Owner>, String, Instant)>>,
    Mutex<McpOperation>,
);

#[derive(Default)]
struct McpOperation {
    current: Option<String>,
    flag: std::sync::Weak<AtomicBool>,
    early: std::collections::VecDeque<(String, Instant)>,
}

fn matches_request(filter: Option<&Owner>, owner: &Owner) -> bool {
    match filter {
        Some(expected) => owner == expected,
        None => matches!(owner, Owner::Desktop(..)),
    }
}

impl Registry {
    pub(crate) fn has_pending_work(&self) -> bool {
        let Ok(active) = self.2.lock() else {
            return true;
        };
        if active.flag.upgrade().is_some() {
            return true;
        }
        drop(active);
        let Ok(pending) = self.0.lock() else {
            return true;
        };
        let now = Instant::now();
        pending
            .values()
            .any(|job| job.expires > now && !job.cancelled.load(Ordering::Acquire))
    }

    // MCP の受信口では import_to_unity を同時に一件しか受け付けない。
    pub(crate) fn begin_mcp(&self, request: Option<String>) -> Result<Arc<AtomicBool>, String> {
        let mut active = self.2.lock().map_err(|_| STOPPED)?;
        if crate::migration_bridge::running() {
            return Err(crate::migration_bridge::BUSY.into());
        }
        let now = Instant::now();
        active.early.retain(|(_, expires)| *expires > now);
        if request
            .as_ref()
            .is_some_and(|id| active.early.iter().any(|(early, _)| early == id))
        {
            return Err(STOPPED.into());
        }
        if active.flag.upgrade().is_some() {
            return Err("別の検査が進行中です".into());
        }
        let flag = Arc::new(AtomicBool::new(false));
        active.current = request;
        active.flag = Arc::downgrade(&flag);
        Ok(flag)
    }

    // 検査の選択が変更されたら既に確認待ちの操作も古い許可のまま実行させない。
    pub(crate) fn invalidate_scans(&self) {
        if let Ok(jobs) = self.0.lock() {
            for job in jobs.values() {
                job.cancelled.store(true, Ordering::Release);
            }
        }
        self.cancel_mcp();
    }

    pub(crate) fn cancel_mcp(&self) {
        if let Ok(active) = self.2.lock()
            && let Some(flag) = active.flag.upgrade()
        {
            flag.store(true, Ordering::Release);
        }
    }

    #[cfg(feature = "uno-host")]
    pub(crate) fn cancel_editor(&self) {
        if let Ok(mut jobs) = self.0.lock() {
            jobs.retain(|_, job| {
                if matches!(job.owner, Owner::Extension(_)) {
                    job.cancelled.store(true, Ordering::Release);
                    false
                } else {
                    true
                }
            });
        }
    }

    pub(crate) fn cancel_mcp_request(&self, id: &str) {
        if let Ok(mut active) = self.2.lock() {
            if active.current.as_deref() == Some(id)
                && let Some(flag) = active.flag.upgrade()
            {
                flag.store(true, Ordering::Release);
            } else {
                if active.early.len() >= 64 {
                    active.early.pop_front();
                }
                active.early.push_back((id.into(), Instant::now() + TTL));
            }
        }
    }

    fn start(
        &self,
        owner: Owner,
        request_id: Option<String>,
    ) -> Result<(String, Arc<AtomicBool>), String> {
        // TempDir の破棄はファイルを消すため、ロックを解放してから行う。
        let _expired;
        let mut pending = self.0.lock().map_err(|_| EXPIRED)?;
        // Check under the same lock as has_pending_work. Once the bridge has
        // passed its final check, no new batch may appear before it exits.
        if crate::migration_bridge::running() {
            return Err(crate::migration_bridge::BUSY.into());
        }
        let now = Instant::now();
        if let Some(request) = &request_id {
            let mut early = self.1.lock().map_err(|_| EXPIRED)?;
            early.retain(|(_, _, until)| *until > now);
            if early
                .iter()
                .any(|(filter, id, _)| request == id && matches_request(filter.as_ref(), &owner))
            {
                return Err(STOPPED.into());
            }
        }
        _expired = pending
            .extract_if(|_, v| v.expires <= now)
            .collect::<Vec<_>>();
        if pending.len() >= 4
            || request_id.as_ref().is_some_and(|id| {
                id.is_empty()
                    || id.len() > 80
                    || pending.values().any(|v| v.request_id.as_ref() == Some(id))
            })
        {
            return Err("別のパッケージを検査中です。先に確認画面を閉じてください".into());
        }
        let id = crate::mcp_api::generate_token();
        let cancelled = Arc::new(AtomicBool::new(false));
        pending.insert(
            id.clone(),
            Pending {
                #[cfg(feature = "uno-host")]
                direct_desktop: false,
                owner,
                request_id,
                expires: Instant::now() + TTL,
                cancelled: cancelled.clone(),
                ready: None,
                receipt: None,
                dispatch: None,
            },
        );
        Ok((id, cancelled))
    }

    fn finish(&self, id: String, result: Result<Batch, String>) -> Result<Review, String> {
        let (packages, batch) = result
            .and_then(|batch| Ok((batch.reports()?, batch)))
            .inspect_err(|_| {
                if let Ok(mut pending) = self.0.lock() {
                    pending.remove(&id);
                }
            })?;
        let mut pending = self.0.lock().map_err(|_| EXPIRED)?;
        let job = pending.get_mut(&id).ok_or(STOPPED)?;
        job.expires = batch.deadline;
        let skip_review = batch.skip_review;
        #[cfg(feature = "uno-host")]
        let destination_project = match &batch.destination {
            Some(commands::Destination::Window { registered, .. }) => registered.clone(),
            _ => None,
        };
        #[cfg(feature = "uno-host")]
        let destination_label = match &batch.destination {
            Some(commands::Destination::Window {
                project,
                version,
                target,
                ..
            }) => Some(format!("{project}　Unity {version}　PID {}", target.pid)),
            Some(commands::Destination::Editor { path, .. }) => Some(path.display().to_string()),
            Some(commands::Destination::System) => Some("OS の関連付け（.unitypackage）".into()),
            _ => None,
        };
        #[cfg(feature = "uno-host")]
        let expires_at_ms = batch.expires_at_ms();
        #[cfg(feature = "uno-host")]
        let source_stamps = batch.source_stamps.clone();
        job.ready = Some(batch);
        Ok(Review {
            #[cfg(feature = "uno-host")]
            source_stamps,
            #[cfg(feature = "uno-host")]
            expires_at_ms,
            skip_review,
            operation_id: id,
            packages,
            #[cfg(feature = "uno-host")]
            destination_label,
            #[cfg(feature = "uno-host")]
            destination_project,
        })
    }

    pub(crate) fn cancel_request(&self, owner: &Owner, request: &str) {
        self.cancel_matching(Some(owner), request);
    }

    pub(crate) fn cancel_desktop_request(&self, request: &str) {
        self.cancel_matching(None, request);
    }

    fn cancel_matching(&self, owner: Option<&Owner>, request: &str) {
        if request.is_empty() || request.len() > 80 {
            return;
        }
        let removed = self.0.lock().ok().and_then(|mut pending| {
            if let Some(id) = pending
                .iter()
                .find(|(_, job)| {
                    matches_request(owner, &job.owner) && job.request_id.as_deref() == Some(request)
                })
                .map(|(id, _)| id.clone())
            {
                return pending.remove(&id);
            }
            // プロジェクト照合中など、登録より中止が早い場合も取りこぼさない。
            let mut early = self.1.lock().ok()?;
            if early.len() >= 256 {
                early.pop_front();
            }
            early.push_back((owner.cloned(), request.to_owned(), Instant::now() + TTL));
            None
        });
        if let Some(job) = removed {
            job.cancelled.store(true, Ordering::Relaxed);
        }
    }

    pub(crate) fn cancel(&self, id: &str, owner: &Owner) {
        let removed = self.0.lock().ok().and_then(|mut pending| {
            if pending.get(id)?.owner != *owner {
                return None;
            }
            pending.remove(id)
        });
        if let Some(job) = removed {
            job.cancelled.store(true, Ordering::Relaxed);
        }
    }

    pub(crate) fn watch_import(&self, id: &str, pid: u32, stamp: String) -> Result<(), String> {
        let mut pending = self.0.lock().map_err(|_| EXPIRED)?;
        let job = pending.get_mut(id).ok_or(EXPIRED)?;
        let dispatch = job.dispatch.as_mut().ok_or(EXPIRED)?;
        if dispatch.receipt.is_some() || job.receipt.as_ref().is_some_and(|r| r.stamp == stamp) {
            return Err(EXPIRED.into());
        }
        dispatch.receipt = Some(ImportReceipt {
            pid,
            stamp,
            outcome: None,
        });
        Ok(())
    }

    // Re-check after file verification and immediately before sending to the
    // window. Do not hold the registry lock across either operation.
    pub(crate) fn authorize_import(&self, id: &str) -> Result<(), String> {
        let pending = self.0.lock().map_err(|_| EXPIRED)?;
        let job = pending.get(id).ok_or(EXPIRED)?;
        if job.dispatch.is_none() {
            return Err(EXPIRED.into());
        }
        job.check_previous()
    }

    pub(crate) fn report_import(&self, pid: u32, stamp: &str, outcome: ImportOutcome) {
        let Ok(mut pending) = self.0.lock() else {
            return;
        };
        for job in pending.values_mut() {
            if job.expires <= Instant::now() || job.cancelled.load(Ordering::Acquire) {
                continue;
            }
            let sending = job.dispatch.as_mut().and_then(|d| d.receipt.as_mut());
            for receipt in job.receipt.iter_mut().chain(sending) {
                if receipt.pid == pid && receipt.stamp == stamp && receipt.outcome.is_none() {
                    receipt.outcome = Some(outcome);
                    return;
                }
            }
        }
    }

    pub(crate) fn import_status(&self, id: &str, next: usize) -> Result<&'static str, String> {
        let pending = self.0.lock().map_err(|_| EXPIRED)?;
        let job = pending.get(id).ok_or(EXPIRED)?;
        let batch = job.ready.as_ref().ok_or(EXPIRED)?;
        batch.check_live()?;
        if !matches!(job.owner, Owner::Desktop(..))
            || batch.remaining.as_ref().and_then(|ids| ids.first()) != Some(&next)
        {
            return Err(EXPIRED.into());
        }
        let Some(receipt) = &job.receipt else {
            return Ok("manual");
        };
        Ok(match receipt.outcome {
            None => "pending",
            Some(ImportOutcome::Completed) => "completed",
            Some(ImportOutcome::Cancelled) => "cancelled",
            Some(ImportOutcome::Failed) => "failed",
        })
    }

    // The WinUI shortcut is offered only after the destination check. It
    // never changes a finding or the owner's ordinary confirmation policy.
    #[cfg(feature = "uno-host")]
    pub(crate) fn offer_direct_desktop(&self, id: &str) -> bool {
        let Ok(mut pending) = self.0.lock() else {
            return false;
        };
        let Some(job) = pending.get_mut(id) else {
            return false;
        };
        if !matches!(job.owner, Owner::Desktop(..)) || job.check_previous().is_err() {
            return false;
        }
        let Some(batch) = job.ready.as_ref() else {
            return false;
        };
        job.direct_desktop = batch.remaining.is_none()
            && !batch.items.is_empty()
            && batch.destination.is_some()
            && (batch.skip_review
                || batch.items.iter().all(|item| {
                    item.report
                        .allows_automatic_handoff(ImportConfirmation::Strict)
                }));
        job.direct_desktop
    }

    // The first request must contain *all* inspected packages, in order.
    // Retries may only use the unsent suffix recorded by resume(). take()
    // still checks the owner, window, expiry and selection before dispatch.
    #[cfg(feature = "uno-host")]
    pub(crate) fn permits_direct_desktop(&self, id: &str, indices: &[usize]) -> bool {
        let Ok(pending) = self.0.lock() else {
            return false;
        };
        let Some(job) = pending.get(id) else {
            return false;
        };
        if !job.direct_desktop || job.check_previous().is_err() {
            return false;
        }
        let Some(batch) = job.ready.as_ref() else {
            return false;
        };
        (batch.remaining.is_some() || indices.len() == batch.items.len())
            && batch.check_selection(indices, false).is_ok()
    }

    pub(crate) fn take(
        &self,
        id: &str,
        owner: &Owner,
        indices: &[usize],
        confirmed: bool,
    ) -> Result<Batch, String> {
        let mut pending = self.0.lock().map_err(|_| EXPIRED)?;
        let job = pending.get_mut(id).ok_or(EXPIRED)?;
        if job.owner != *owner {
            // A changed desktop window must also retire the project-bound
            // review, even though this error precedes Destination::send.
            // Other callers (including extensions) cannot revoke the review.
            if matches!(owner, Owner::Desktop(..))
                && matches!(
                    job.ready.as_ref().and_then(|b| b.destination.as_ref()),
                    Some(commands::Destination::Window {
                        project_scoped: true,
                        ..
                    })
                )
            {
                job.cancelled.store(true, Ordering::Release);
                let rejected = pending.remove(id);
                drop(pending);
                drop(rejected);
            }
            return Err(EXPIRED.into());
        }
        let batch = job.ready.as_ref().ok_or(EXPIRED)?;
        batch.check_selection(indices, confirmed)?;
        job.check_previous()?;
        job.dispatch = Some(Dispatch {
            indices: indices.to_vec(),
            receipt: None,
        });
        job.ready.take().ok_or_else(|| EXPIRED.to_string())
    }

    pub(crate) fn resume(&self, id: &str, mut batch: Batch, left: &[usize]) -> Result<(), String> {
        let mut pending = self.0.lock().map_err(|_| EXPIRED)?;
        let job = pending.get_mut(id).ok_or(EXPIRED)?;
        let dispatch = job.dispatch.take().ok_or(EXPIRED)?;
        let sent = batch.items.get(dispatch.indices[0]).ok_or(EXPIRED)?.sent;
        if left.is_empty() || left != &dispatch.indices[usize::from(sent)..] {
            return Err(EXPIRED.into());
        }
        if sent {
            job.receipt = dispatch.receipt;
        }
        batch.remaining = Some(left.to_vec());
        job.ready = Some(batch);
        Ok(())
    }
}

pub(crate) fn review(
    app: &AppHandle,
    owner: Owner,
    request: Option<String>,
    files: &[(String, Vec<String>)],
    booth_id: Option<&str>,
) -> Result<Review, String> {
    review_for_project(app, owner, request, files, booth_id, None)
}

pub(crate) fn review_for_project(
    app: &AppHandle,
    owner: Owner,
    request: Option<String>,
    files: &[(String, Vec<String>)],
    booth_id: Option<&str>,
    expected_project: Option<&str>,
) -> Result<Review, String> {
    let registry = app.state::<Registry>();
    let desktop = matches!(owner, Owner::Desktop(..));
    let (id, cancelled) = registry.start(owner.clone(), request)?;
    let progress = ProgressGuard::new(
        app.clone(),
        if desktop {
            "unity-prepare"
        } else {
            "unity-inspect"
        },
    )
    .background();
    let result = (|| {
        let destination = match &owner {
            Owner::Desktop(mode, target) => Some(commands::Destination::capture(
                app,
                *mode,
                target.as_ref(),
                expected_project,
            )?),
            Owner::Extension(_) => None,
        };
        let mode = commands::import_confirmation(app)?;
        let mut batch = prepare(app, files, booth_id, cancelled, &progress)?;
        batch.apply_interactive_policy(mode);
        batch.destination = destination;
        Ok(batch)
    })();
    let result = registry.finish(id, result);
    if let Ok(review) = &result {
        // 拡張や画面が終了して中止の通知が来なくても、次の操作を待たずに片付ける。
        let app = app.clone();
        let id = review.operation_id.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(TTL).await;
            tauri::async_runtime::spawn_blocking(move || {
                app.state::<Registry>().cancel(&id, &owner)
            });
        });
    }
    match &result {
        Ok(review) => progress.done_with(
            review.packages.len() as u32,
            "パッケージの検査を終了しました",
        ),
        Err(err) => progress.fail(err.clone()),
    }
    result
}

pub(crate) fn prepare(
    app: &AppHandle,
    files: &[(String, Vec<String>)],
    booth_id: Option<&str>,
    cancelled: Arc<AtomicBool>,
    progress: &ProgressGuard,
) -> Result<Batch, String> {
    let (library, remote) = commands::library_roots(app)?;
    let cache = commands::unity_cache_root(app)?;
    let folder = commands::unity_loose_folder(app, booth_id);
    let _priority = crate::unity_index_jobs::ForegroundGuard::acquire();
    let index = cache::Cache::open(app).ok();
    prepare_with_index(
        &library,
        &remote,
        &cache,
        &folder,
        files,
        cancelled,
        Some(progress),
        crate::av::Session::new(commands::windows_av_enabled(app)?),
        index.as_ref(),
    )
}

#[cfg(test)]
fn prepare_in(
    library: &str,
    remote: &str,
    cache: &Path,
    folder: &str,
    files: &[(String, Vec<String>)],
    cancelled: Arc<AtomicBool>,
    progress: Option<&ProgressGuard>,
    av: crate::av::Session,
) -> Result<Batch, String> {
    prepare_with_index(
        library, remote, cache, folder, files, cancelled, progress, av, None,
    )
}

fn prepare_with_index(
    library: &str,
    remote: &str,
    cache: &Path,
    folder: &str,
    files: &[(String, Vec<String>)],
    cancelled: Arc<AtomicBool>,
    progress: Option<&ProgressGuard>,
    av: crate::av::Session,
    inspection_index: Option<&cache::Cache>,
) -> Result<Batch, String> {
    if files.is_empty() || files.len() > 100 {
        return Err("検査するファイルの数が正しくありません".into());
    }
    let cache = cache.join(import::CACHE_DIR);
    fs::create_dir_all(&cache).map_err(|_| "検査用のフォルダを作れません")?;
    if !import::cache_directory_ok(&cache) {
        return Err(CHANGED.into());
    }
    let root = fs::canonicalize(&cache).map_err(|_| CHANGED)?;
    let root = library_files::without_verbatim_prefix(&root);
    let work = tempfile::Builder::new()
        .prefix("check-")
        .tempdir_in(root)
        .map_err(|_| "検査用のフォルダを作れません")?;
    let deadline = Instant::now() + Duration::from_secs(150);
    let stop = || cancelled.load(Ordering::Relaxed) || Instant::now() >= deadline;
    let mut packages = Vec::new();
    let mut captures = HashMap::new();
    #[cfg(feature = "uno-host")]
    let mut source_stamps = Vec::new();
    let mut remaining = MAX_BYTES;
    for (n, (raw, entries)) in files.iter().enumerate() {
        if stop() {
            return Err(STOPPED.into());
        }
        if let Some(p) = progress {
            p.update(
                n as u32,
                files.len() as u32,
                crate::progress::step_message(
                    "検査するファイルを準備しています",
                    n as u32 + 1,
                    files.len() as u32,
                    "",
                ),
            );
        }
        let source = import::allowed_source(raw, library, remote)?;
        #[cfg(feature = "uno-host")]
        let before = cache::stamp(&source);
        let list = import::list_packages(&source)?;
        if list.truncated {
            return Err("書庫の一覧を最後まで確認できません".into());
        }
        let count = if list.kind == "zip" { entries.len() } else { 1 };
        if count > MAX_PACKAGES - packages.len() {
            return Err("一度に検査できるパッケージは 256 件までです".into());
        }
        let dest = work.path().join(n.to_string());
        if inspection_index.is_some()
            && matches!(
                av.package().result(),
                AvScan::Disabled | AvScan::Unsupported
            )
            && let Some(capture) = cache::Capture::new(raw, &list, entries)
        {
            captures.insert(packages.len(), capture);
        }
        let prepared = prepare_source(&source, &list, entries, folder, &dest, remaining, &stop);
        if stop() {
            return Err(STOPPED.into());
        }
        let prepared = prepared?;
        #[cfg(feature = "uno-host")]
        source_stamps.push(before.filter(|stamp| {
            matches!(list.kind, "zip" | "package")
                && prepared.len() == entries.len()
                && cache::stamp(&source).as_ref() == Some(stamp)
        }));
        for file in prepared {
            remaining = remaining.checked_sub(file.size).ok_or(TOO_BIG)?;
            library_files::carry_internet_mark(&source, Path::new(&file.path));
            library_files::mark_from_internet(Path::new(&file.path));
            packages.push(file);
        }
    }
    if packages.is_empty() {
        return Err("検査するパッケージがありません".into());
    }
    let total = packages.len() as u32;
    let mut items = Vec::with_capacity(packages.len());
    let mut unpacked = crate::unity_index::MAX_UNPACKED;
    let mut capture = None;
    for (index, file) in packages.into_iter().enumerate() {
        if stop() {
            return Err(STOPPED.into());
        }
        if let Some(p) = progress {
            p.update(
                index as u32,
                total,
                crate::progress::step_message(
                    "配置先とファイルの種類を検査しています",
                    index as u32 + 1,
                    total,
                    "",
                ),
            );
        }
        let path = checked_path(work.path(), &file)?;
        if let Some(group) = captures.remove(&index) {
            capture = Some(group);
        }
        let mut inventory = None;
        let before = unpacked;
        let mut item = inspect_stream(
            Hashed::open(&path, &stop)?,
            file,
            &stop,
            &mut unpacked,
            av.package(),
            inspection_index,
            capture.as_ref().map(|_| &mut inventory),
        )?;
        if let (Some(cache), Some(group)) = (inspection_index, &mut capture)
            && !matches!(
                group.push(&item, inventory, before - unpacked, cache, &stop),
                Ok(false)
            )
        {
            capture = None;
        }
        item.report
            .limit_examples((REPORT_BYTES - 2) / total as usize - 1)?;
        items.push(item);
    }
    if stop() {
        return Err(STOPPED.into());
    }
    Ok(Batch {
        #[cfg(feature = "uno-host")]
        source_stamps,
        skip_review: false,
        root: work,
        items,
        destination: None,
        remaining: None,
        deadline: Instant::now() + TTL,
        cancelled,
    })
}

#[cfg(test)]
pub(crate) fn prepare_for_test(
    library: &str,
    cache: &Path,
    folder: &str,
    path: &str,
    entries: &[String],
) -> Result<Vec<PreparedPackage>, String> {
    let batch = prepare_in(
        library,
        "",
        cache,
        folder,
        &[(path.to_string(), entries.to_vec())],
        Arc::default(),
        None,
        Default::default(),
    )?;
    let indices = batch.unattended()?;
    Ok(batch
        .release(&indices)?
        .into_iter()
        .map(|v| v.package)
        .collect())
}

fn prepare_source(
    source: &Path,
    list: &import::UnityPackageList,
    entries: &[String],
    folder: &str,
    dest: &Path,
    remaining: u64,
    stop: &dyn Fn() -> bool,
) -> Result<Vec<PreparedPackage>, String> {
    if matches!(list.kind, "loose" | "package") {
        let file = list.packages.first().ok_or(CHANGED)?;
        if !entries.is_empty() && entries != [String::new()] {
            return Err(EXPIRED.into());
        }
        if file.size > remaining {
            return Err(TOO_BIG.into());
        }
        if list.kind == "loose" {
            let place = crate::unity_wrap::destination(folder, &file.name)
                .ok_or("Unity に入れられないファイルです")?;
            return crate::unity_wrap::wrap_file(source, &place, dest, remaining, stop)
                .map(|file| vec![file]);
        }
        let failed = "検査用のコピーを作れません。ファイルと空き容量を確かめてください";
        fs::create_dir_all(dest).map_err(|_| failed)?;
        let mut input = File::open(source).map_err(|_| failed)?;
        let label = package_label(&file.name).unwrap_or_else(|| "package".into());
        let mut copy = tempfile::Builder::new()
            .prefix(&format!("{label}-"))
            .suffix(".unitypackage")
            .tempfile_in(dest)
            .map_err(|_| failed)?;
        let mut buf = vec![0u8; 128 * 1024];
        let mut length = 0;
        loop {
            if stop() {
                return Err(STOPPED.into());
            }
            let n = input.read(&mut buf).map_err(|_| failed)?;
            if n == 0 {
                break;
            }
            length += n as u64;
            if length > file.size {
                return Err(CHANGED.into());
            }
            io::Write::write_all(&mut copy, &buf[..n]).map_err(|_| failed)?;
        }
        if length != file.size {
            return Err(CHANGED.into());
        }
        let (_, path) = copy.keep().map_err(|_| failed)?;
        return Ok(vec![PreparedPackage {
            path: path.display().to_string(),
            name: file.name.clone(),
            size: file.size,
        }]);
    }
    if list.kind == "looseZip" {
        return crate::unity_wrap::wrap_zip(source, folder, entries, dest, remaining, stop)
            .map(|file| vec![file]);
    }
    import::extract_packages_with_progress(
        source,
        entries,
        dest,
        remaining,
        &mut Vec::new(),
        |_, _, _| {},
        stop,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::unity_index::tests::{guid, package};
    use std::io::Write;

    // 明示された入力だけを製品の一覧・取り出し・検査・再照合に通す。
    // 商品名・パス・コード・ハッシュは出力しない。書庫内の各パッケージを独立した操作として数える。
    #[test]
    #[ignore = "ローカルの単体・ZIP・7z・RAR の所見を集計する"]
    fn survey_local_packages() {
        use std::collections::BTreeMap;
        let (library, paths): (String, Vec<String>) =
            serde_json::from_str(&std::env::var("VRCLIBMAN_MEASURE_PACKAGES").unwrap()).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let mut totals = BTreeMap::<String, usize>::new();
        let mut kinds = BTreeMap::<String, [usize; 3]>::new();
        let start = Instant::now();
        let mut failures = 0;
        let mut inspected = 0;
        for (i, path) in paths.into_iter().enumerate() {
            let ext = Path::new(&path)
                .extension()
                .unwrap()
                .to_str()
                .unwrap()
                .to_ascii_lowercase();
            assert!(matches!(
                ext.as_str(),
                "unitypackage" | "zip" | "7z" | "rar"
            ));
            *totals.entry(format!("{ext}.sources")).or_default() += 1;
            let Ok(list) = import::allowed_source(&path, &library, "")
                .and_then(|p| import::list_packages(&p))
                .and_then(|list| {
                    if list.truncated {
                        Err(CHANGED.into())
                    } else {
                        Ok(list)
                    }
                })
            else {
                failures += 1;
                continue;
            };
            if !matches!(list.kind, "zip" | "package") || list.packages.is_empty() {
                *totals.entry(format!("{ext}.no_package")).or_default() += 1;
                continue;
            }
            for (j, entry) in list.packages.into_iter().enumerate() {
                let Ok(batch) = prepare_in(
                    &library,
                    "",
                    dir.path(),
                    "",
                    &[(path.clone(), vec![entry.entry])],
                    Arc::default(),
                    None,
                    Default::default(),
                ) else {
                    failures += 1;
                    continue;
                };
                assert_eq!(batch.items.len(), 1);
                inspected += 1;
                let r = &batch.items[0].report;
                if r.action != Action::Stop {
                    batch.verify(0).unwrap();
                }
                assert!(matches!(r.av_scan, AvScan::Disabled | AvScan::Unsupported));
                *totals.entry(format!("{ext}.{:?}", r.action)).or_default() += 1;
                *totals.entry(format!("{:?}", r.level)).or_default() += 1;
                *totals.entry(format!("{:?}", r.coverage)).or_default() += 1;
                for f in &r.findings {
                    let row = kinds.entry(f.kind.clone()).or_default();
                    row[0] += 1;
                    row[1] += f.count;
                    row[2] += usize::from(r.action == Action::Review);
                }
                if r.action != Action::Proceed {
                    eprintln!(
                        "item {i}/{j} {:?} {:?} {:?}",
                        r.level,
                        r.coverage,
                        r.findings
                            .iter()
                            .filter(|f| f.review)
                            .map(|f| &f.kind)
                            .collect::<Vec<_>>()
                    );
                }
            }
        }
        eprintln!(
            "survey {:?} {totals:?} errors={failures} [packages, occurrences, review_packages]={kinds:?}",
            start.elapsed()
        );
        assert_eq!(failures, 0);
        assert!(inspected > 0);
    }

    // 明示指定されたローカル書庫だけを一時領域に取り出す。ファイル名や所見の本文は出力しない。
    #[test]
    #[ignore = "手元の書庫を読み取り専用で計測する"]
    fn measure_local_packages() {
        let (library, paths): (String, Vec<String>) =
            serde_json::from_str(&std::env::var("VRCLIBMAN_MEASURE_PACKAGES").unwrap()).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let mut files = Vec::new();
        for path in paths {
            let Ok(source) = import::allowed_source(&path, &library, "") else {
                continue;
            };
            if let Ok(list) = import::list_packages(&source)
                && list.kind == "zip"
                && !list.truncated
                && let Some(item) = list
                    .packages
                    .iter()
                    .find(|p| p.size > 0 && p.size < 64 << 20)
            {
                files.push((path, vec![item.entry.clone()]));
            }
        }
        assert!(!files.is_empty());
        for pass in 1..=2 {
            let start = Instant::now();
            let batch = prepare_in(
                &library,
                "",
                dir.path(),
                "",
                &files,
                Arc::default(),
                None,
                Default::default(),
            )
            .unwrap();
            let mut totals = [0; 3];
            for (i, item) in batch.items.iter().enumerate() {
                totals[item.report.action as usize] += 1;
                if item.report.action != Action::Stop {
                    batch.verify(i).unwrap();
                }
            }
            let disk: u64 = batch.items.iter().map(|i| i.file.package.size).sum();
            eprintln!(
                "pass {pass} ms={} bytes={disk} [proceed,review,stop]={totals:?}",
                start.elapsed().as_millis()
            );
        }
        let flag = Arc::new(AtomicBool::new(false));
        let other = flag.clone();
        let cancel = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(40));
            other.store(true, Ordering::Release);
            Instant::now()
        });
        assert!(
            prepare_in(
                &library,
                "",
                dir.path(),
                "",
                &files,
                flag,
                None,
                Default::default()
            )
            .is_err()
        );
        eprintln!("cancel_ms={}", cancel.join().unwrap().elapsed().as_millis());
    }

    #[test]
    fn revocation_interrupts_only_the_current_mcp_operation() {
        let registry = Registry::default();
        registry.cancel_mcp_request("early");
        assert!(registry.begin_mcp(Some("early".into())).is_err());
        let flag = registry.begin_mcp(Some("active".into())).unwrap();
        registry.cancel_mcp_request("other");
        assert!(!flag.load(Ordering::Acquire));
        registry.cancel_mcp_request("active");
        assert!(flag.load(Ordering::Acquire));
        assert!(registry.begin_mcp(None).is_err());
        registry.cancel_mcp();
        assert!(flag.load(Ordering::Acquire));
        drop(flag);
        assert!(!registry.begin_mcp(None).unwrap().load(Ordering::Acquire));
    }

    fn make_batch(dir: &Path, paths: &[&str]) -> Batch {
        let files = paths
            .iter()
            .enumerate()
            .map(|(i, name)| {
                let path = dir.join(format!("{i}.unitypackage"));
                let bytes = package(&[(guid(1), *name, Some(b"example"))]);
                fs::write(&path, bytes).unwrap();
                (path.display().to_string(), vec![String::new()])
            })
            .collect::<Vec<_>>();
        prepare_in(
            dir.to_str().unwrap(),
            "",
            &dir.join("cache"),
            "Example",
            &files,
            Arc::default(),
            None,
            Default::default(),
        )
        .unwrap()
    }

    #[cfg(feature = "uno-host")]
    #[test]
    fn scoped_desktop_set_keeps_project_on_retry_and_revokes_a_changed_window() {
        let dir = tempfile::tempdir().unwrap();
        let registry = Registry::default();
        let target = UnityTarget {
            window: "12".into(),
            pid: 99,
        };
        let owner = Owner::Desktop(LaunchMode::Unity, Some(target.clone()));
        let project = "0123456789abcdef";
        let (id, cancelled) = registry.start(owner.clone(), Some("set".into())).unwrap();
        let mut batch = make_batch(dir.path(), &["Assets/a.png", "Assets/b.png"]);
        batch.cancelled = cancelled.clone();
        let destination = commands::Destination::Window {
            setting: String::new(),
            target: target.clone(),
            project: "Example".into(),
            version: "2022.3.22f1".into(),
            editor_path: String::new(),
            registered: Some(project.into()),
            project_scoped: true,
        };
        batch.destination = Some(destination.clone());
        let review = registry.finish(id.clone(), Ok(batch)).unwrap();
        assert_eq!(review.destination_project.as_deref(), Some(project));
        assert!(registry.offer_direct_desktop(&id));
        let busy = registry.take(&id, &owner, &[0, 1], false).unwrap();
        registry.resume(&id, busy, &[0, 1]).unwrap();
        let mut first = registry.take(&id, &owner, &[0, 1], false).unwrap();
        assert_eq!(first.destination.as_ref(), Some(&destination));
        first.mark_sent(&[0]);
        registry.resume(&id, first, &[1]).unwrap();
        let foreign = Owner::Extension(project.into());
        assert!(registry.take(&id, &foreign, &[1], true).is_err());
        assert!(registry.permits_direct_desktop(&id, &[1]));
        // Even an identical HWND with a different process requires reinspection.
        let changed = Owner::Desktop(LaunchMode::Unity, Some(UnityTarget { pid: 100, ..target }));
        assert!(registry.take(&id, &changed, &[1], false).is_err());
        assert!(cancelled.load(Ordering::Acquire));
        assert!(!registry.permits_direct_desktop(&id, &[1]));
        assert!(registry.take(&id, &owner, &[1], true).is_err());
        assert!(registry.import_status(&id, 1).is_err());
    }

    #[cfg(feature = "uno-host")]
    #[test]
    fn desktop_direct_requires_the_whole_operation_then_only_its_remaining_suffix() {
        let dir = tempfile::tempdir().unwrap();
        let registry = Registry::default();
        let owner = Owner::Desktop(LaunchMode::System, None);
        let (id, cancel) = registry.start(owner.clone(), None).unwrap();
        let mut batch = make_batch(dir.path(), &["Assets/a.png", "Assets/b.png"]);
        batch.destination = Some(commands::Destination::System);
        batch.cancelled = cancel;
        registry.finish(id.clone(), Ok(batch)).unwrap();
        assert!(!registry.permits_direct_desktop(&id, &[0, 1]));
        assert!(registry.offer_direct_desktop(&id));
        for bad in [vec![], vec![0], vec![1], vec![1, 0], vec![0, 0], vec![0, 2]] {
            assert!(!registry.permits_direct_desktop(&id, &bad));
        }
        assert!(registry.permits_direct_desktop(&id, &[0, 1]));
        let mut batch = registry.take(&id, &owner, &[0, 1], false).unwrap();
        assert!(!registry.permits_direct_desktop(&id, &[0, 1]));
        batch.mark_sent(&[0]);
        registry.resume(&id, batch, &[1]).unwrap();
        assert!(registry.permits_direct_desktop(&id, &[1]));
        assert!(!registry.permits_direct_desktop(&id, &[0, 1]));
        registry.invalidate_scans();
        assert!(!registry.permits_direct_desktop(&id, &[1]));
    }

    #[test]
    fn confirmation_mode_only_skips_known_complete_interactive_batches() {
        use ImportConfirmation::*;
        let dir = tempfile::tempdir().unwrap();
        let mut batch = make_batch(dir.path(), &["Assets/a.png", "Assets/b.png"]);
        let r = &mut batch.items[1].report;
        r.action = Action::Review;
        r.level = Level::Notice;
        r.findings = vec![package_security::Finding {
            kind: "editor_script".into(),
            label: "editor".into(),
            count: 1,
            paths: vec![],
            review: true,
        }];
        for (kind, standard, minimal) in [
            ("editor_script", true, true),
            ("assembly_editor", true, true),
            ("edit_callback", true, true),
            ("build_callback", true, true),
            ("network", false, true),
            ("network_response", false, true),
            ("local_network", false, true),
            ("file_read", false, true),
            ("file_change", false, true),
            ("dll", false, false),
            ("native_plugin", false, false),
            ("editor_reload", false, false),
            ("package_import", false, false),
            ("executable", false, false),
            ("unknown", false, false),
        ] {
            r.findings[0].kind = kind.into();
            assert!(!r.allows_automatic_handoff(Strict));
            assert_eq!(r.allows_automatic_handoff(Standard), standard, "{kind}");
            assert_eq!(r.allows_automatic_handoff(Minimal), minimal, "{kind}");
        }
        r.findings[0].kind = "editor_script".into();
        for av in [
            AvScan::Partial,
            AvScan::Unavailable,
            AvScan::Review,
            AvScan::Detected,
            AvScan::Blocked,
        ] {
            r.av_scan = av;
            assert!(!r.allows_automatic_handoff(Minimal));
        }
        r.av_scan = AvScan::NotDetected;
        r.coverage = Coverage::Partial;
        assert!(!r.allows_automatic_handoff(Minimal));
        r.coverage = Coverage::Complete;
        r.level = Level::High;
        assert!(!r.allows_automatic_handoff(Minimal));
        r.level = Level::Notice;
        batch.apply_interactive_policy(Standard);
        assert!(batch.check_selection(&[0, 1], false).is_ok());
        assert!(batch.check_selection(&[1], false).is_err());
        assert!(batch.unattended().is_err());
        assert_eq!(batch.items[1].report.action, Action::Review);
        batch.items[0].report.action = Action::Stop;
        batch.apply_interactive_policy(Minimal);
        assert!(!batch.skip_review);
        assert!(batch.check_selection(&[1], false).is_err());
        assert!(batch.check_selection(&[0, 1], true).is_err());
    }

    #[test]
    fn interactive_skip_is_bound_to_the_inspection_and_revoked_on_settings_change() {
        use ImportConfirmation::*;
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("editor.unitypackage");
        let registry = Registry::default();
        for (code, mode, skip) in [
            ("class Helper {}", Strict, false),
            ("class Helper {}", Standard, true),
            (
                "class Helper { void Save() { File.WriteAllText(path, text); } }",
                Standard,
                false,
            ),
            (
                "class Helper { void Save() { File.WriteAllText(path, text); } }",
                Minimal,
                true,
            ),
            (
                "class Helper { void Open() { Process.Start(path); } }",
                Minimal,
                false,
            ),
        ] {
            fs::write(
                &file,
                package(&[(guid(1), "Assets/Editor/Helper.cs", Some(code.as_bytes()))]),
            )
            .unwrap();
            for owner in [
                Owner::Desktop(LaunchMode::Unity, None),
                Owner::Extension("test".into()),
            ] {
                let (id, cancelled) = registry.start(owner.clone(), None).unwrap();
                let mut batch = prepare_in(
                    dir.path().to_str().unwrap(),
                    "",
                    &dir.path().join("cache"),
                    "",
                    &[(file.display().to_string(), vec![String::new()])],
                    cancelled,
                    None,
                    Default::default(),
                )
                .unwrap();
                batch.apply_interactive_policy(mode);
                assert!(batch.unattended().is_err());
                let review = registry.finish(id.clone(), Ok(batch)).unwrap();
                let json = serde_json::to_value(review).unwrap();
                assert_eq!(json["skipReview"], skip, "{code}, {mode:?}: {json}");
                assert_eq!(json["packages"][0]["action"], "review");
                if skip && matches!(owner, Owner::Desktop(..)) {
                    registry.invalidate_scans();
                    assert!(registry.take(&id, &owner, &[0], false).is_err());
                } else {
                    let result = registry.take(&id, &owner, &[0], false);
                    assert_eq!(result.is_ok(), skip);
                    if !skip {
                        assert!(registry.take(&id, &owner, &[0], true).is_ok());
                    }
                }
                registry.cancel(&id, &owner);
            }
        }
    }

    #[test]
    fn standalone_and_last_package_keep_a_recognizable_title() {
        let dir = tempfile::tempdir().unwrap();
        let batch = make_batch(dir.path(), &["Assets/first.png", "Assets/last.png"]);
        for (i, path) in batch.paths(&[0, 1]).iter().enumerate() {
            let leaf = path.file_name().unwrap().to_str().unwrap();
            assert!(leaf.starts_with(&format!("{i}-")) && leaf.ends_with(".unitypackage"));
            assert_ne!(path, &dir.path().join(format!("{i}.unitypackage")));
        }
        assert_eq!(
            package_label("春服 (v2.1).unitypackage").as_deref(),
            Some("春服 (v2.1)")
        );
    }

    #[test]
    fn pending_sequence_blocks_bridge_exit() {
        let dir = tempfile::tempdir().unwrap();
        let owner = Owner::Desktop(LaunchMode::Unity, None);
        let registry = Registry::default();
        let (id, _) = registry.start(owner.clone(), None).unwrap();
        let batch = make_batch(dir.path(), &["Assets/a.png", "Assets/b.png"]);
        registry.finish(id.clone(), Ok(batch)).unwrap();
        let mut batch = registry.take(&id, &owner, &[0, 1], true).unwrap();
        let tag = batch.tag_import(0).unwrap();
        registry.watch_import(&id, 42, tag).unwrap();
        batch.sending(0).unwrap();
        registry.resume(&id, batch, &[1]).unwrap();
        assert_eq!(registry.import_status(&id, 1).unwrap(), "pending");
        crate::migration_bridge::assert_pending_blocks_migration(registry, |registry| {
            registry.cancel(&id, &owner)
        });
    }

    #[test]
    fn import_receipts_match_exactly_one_send_and_never_replay() {
        let dir = tempfile::tempdir().unwrap();
        let owner = Owner::Desktop(LaunchMode::Unity, None);
        let registry = Registry::default();
        let (id, _) = registry.start(owner.clone(), None).unwrap();
        let batch = make_batch(
            dir.path(),
            &["Assets/a.png", "Assets/b.png", "Assets/c.png"],
        );
        registry.finish(id.clone(), Ok(batch)).unwrap();
        let mut batch = registry.take(&id, &owner, &[0, 1, 2], true).unwrap();
        let tag = batch.tag_import(0).unwrap();
        assert!(
            batch.paths(&[0])[0]
                .file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .ends_with(&format!("-VRCLibMan-{tag}.unitypackage"))
        );
        assert!(dir.path().join("0.unitypackage").is_file());
        assert!(!batch.names()[0].contains(&tag));
        registry.watch_import(&id, 42, tag.clone()).unwrap();
        batch.sending(0).unwrap();
        registry.resume(&id, batch, &[1, 2]).unwrap();
        assert!(registry.import_status(&id, 2).is_err());
        registry.report_import(41, &tag, ImportOutcome::Completed);
        registry.report_import(42, "other", ImportOutcome::Completed);
        assert_eq!(registry.import_status(&id, 1).unwrap(), "pending");
        registry.report_import(42, &tag, ImportOutcome::Completed);
        registry.report_import(42, &tag, ImportOutcome::Cancelled);
        assert_eq!(registry.import_status(&id, 1).unwrap(), "completed");
        let mut batch = registry.take(&id, &owner, &[1, 2], true).unwrap();
        let next = batch.tag_import(1).unwrap();
        registry.watch_import(&id, 42, next.clone()).unwrap();
        batch.sending(1).unwrap();
        registry.report_import(42, &tag, ImportOutcome::Completed);
        registry.resume(&id, batch, &[2]).unwrap();
        assert_eq!(registry.import_status(&id, 2).unwrap(), "pending");
        registry.report_import(42, &next, ImportOutcome::Failed);
        assert_eq!(registry.import_status(&id, 2).unwrap(), "failed");
        assert!(registry.take(&id, &owner, &[2], true).is_err());
        registry.cancel(&id, &owner);
        assert!(registry.import_status(&id, 2).is_err());
    }

    #[test]
    fn import_receipts_survive_a_busy_retry_and_stop_on_late_failure() {
        for (outcome, during_attempt, expected) in [
            (ImportOutcome::Cancelled, true, "cancelled"),
            (ImportOutcome::Failed, false, "failed"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let owner = Owner::Desktop(LaunchMode::Unity, None);
            let registry = Registry::default();
            let (id, _) = registry.start(owner.clone(), None).unwrap();
            let batch = make_batch(
                dir.path(),
                &["Assets/a.png", "Assets/b.png", "Assets/c.png"],
            );
            let original = dir.path().join("1.unitypackage");
            let bytes = fs::read(&original).unwrap();
            registry.finish(id.clone(), Ok(batch)).unwrap();
            let mut first = registry.take(&id, &owner, &[0, 1, 2], true).unwrap();
            let old = first.tag_import(0).unwrap();
            registry.watch_import(&id, 42, old.clone()).unwrap();
            first.sending(0).unwrap();
            registry.resume(&id, first, &[1, 2]).unwrap();

            // Manual continuation while the old callback is still pending.
            let mut busy = registry.take(&id, &owner, &[1, 2], true).unwrap();
            let unused = busy.tag_import(1).unwrap();
            registry.watch_import(&id, 42, unused.clone()).unwrap();
            registry.authorize_import(&id).unwrap();
            registry.report_import(42, &unused, ImportOutcome::Completed);
            if during_attempt {
                registry.report_import(42, &old, outcome);
                assert!(registry.authorize_import(&id).is_err());
            }
            // No package was sent. Even an early result for the speculative
            // stamp must not obscure the previous package's result.
            registry.resume(&id, busy, &[1, 2]).unwrap();
            if !during_attempt {
                assert_eq!(registry.import_status(&id, 1).unwrap(), "pending");
                registry.report_import(42, &old, outcome);
            }
            registry.report_import(42, &unused, ImportOutcome::Completed);
            assert_eq!(registry.import_status(&id, 1).unwrap(), expected);
            assert!(registry.take(&id, &owner, &[1, 2], true).is_err());
            assert_eq!(fs::read(original).unwrap(), bytes);
        }
    }

    #[test]
    fn import_receipts_commit_only_the_stamp_actually_sent() {
        let dir = tempfile::tempdir().unwrap();
        let owner = Owner::Desktop(LaunchMode::Unity, None);
        let registry = Registry::default();
        let (id, _) = registry
            .start(owner.clone(), Some("attempt".into()))
            .unwrap();
        let batch = make_batch(
            dir.path(),
            &["Assets/a.png", "Assets/b.png", "Assets/c.png"],
        );
        registry.finish(id.clone(), Ok(batch)).unwrap();
        let mut busy = registry.take(&id, &owner, &[0, 2], true).unwrap();
        let unused = busy.tag_import(0).unwrap();
        registry.watch_import(&id, 42, unused.clone()).unwrap();
        registry.resume(&id, busy, &[0, 2]).unwrap();
        assert_eq!(registry.import_status(&id, 0).unwrap(), "manual");

        let mut sent = registry.take(&id, &owner, &[0, 2], true).unwrap();
        let stamp = sent.tag_import(0).unwrap();
        registry.watch_import(&id, 42, stamp.clone()).unwrap();
        registry.report_import(42, &unused, ImportOutcome::Failed);
        registry.authorize_import(&id).unwrap();
        sent.sending(0).unwrap();
        // Unity can finish before the window message returns.
        registry.report_import(42, &stamp, ImportOutcome::Completed);
        registry.resume(&id, sent, &[2]).unwrap();
        assert_eq!(registry.import_status(&id, 2).unwrap(), "completed");
        let last = registry.take(&id, &owner, &[2], true).unwrap();
        registry.resume(&id, last, &[2]).unwrap();
        assert_eq!(registry.import_status(&id, 2).unwrap(), "completed");
        let _last = registry.take(&id, &owner, &[2], true).unwrap();
        registry.cancel_desktop_request("attempt");
        assert!(registry.authorize_import(&id).is_err());
    }

    #[test]
    fn selection_is_scoped_and_cannot_be_replayed() {
        let dir = tempfile::tempdir().unwrap();
        let owner = Owner::Desktop(LaunchMode::Unity, None);
        let registry = Registry::default();
        let (id, _) = registry.start(owner.clone(), Some("req".into())).unwrap();
        let batch = make_batch(
            dir.path(),
            &["Assets/a.png", "Assets/Editor/Example.cs", "Assets/Lib.dll"],
        );
        assert!(batch.unattended().is_err());
        let review = registry.finish(id.clone(), Ok(batch)).unwrap();
        let reply = serde_json::to_value(&review).unwrap();
        assert_eq!(reply["operationId"], id);
        assert_eq!(reply["packages"][0]["action"], "proceed");
        assert_eq!(reply["packages"][1]["action"], "review");
        assert_eq!(reply["packages"][2]["action"], "review");
        assert!(reply["packages"][0].get("path").is_none());
        for invalid in [vec![], vec![0, 0], vec![2, 1], vec![3]] {
            assert!(registry.take(&id, &owner, &invalid, true).is_err());
        }
        assert!(
            registry
                .take(&id, &Owner::Extension("p".into()), &[0], true)
                .is_err()
        );
        assert!(
            registry
                .take(&id, &Owner::Desktop(LaunchMode::System, None), &[0], true)
                .is_err()
        );
        assert!(registry.take(&id, &owner, &[0, 2], false).is_err());
        let mut sending = registry.take(&id, &owner, &[0, 2], true).unwrap();
        assert!(registry.take(&id, &owner, &[0, 2], true).is_err());
        let paths = sending.paths(&[0, 1, 2]);
        sending.sending(0).unwrap();
        registry.resume(&id, sending, &[2]).unwrap();
        assert!(registry.take(&id, &owner, &[0], true).is_err());
        assert!(registry.take(&id, &owner, &[1], true).is_err());
        assert!(registry.take(&id, &owner, &[2], false).is_ok());
        assert!(paths[0].exists());
        assert!(!paths[1].exists() && !paths[2].exists());
    }

    #[test]
    fn changed_same_size_copy_and_invalid_packages_are_stopped() {
        let dir = tempfile::tempdir().unwrap();
        let mut batch = make_batch(dir.path(), &["Assets/a.png", "../bad.png"]);
        assert_eq!(batch.items[1].report.action, Action::Stop);
        assert!(batch.check_selection(&[0, 1], true).is_err());
        assert!(batch.check_selection(&[0], false).is_ok());
        let path = batch.paths(&[0]).remove(0);
        assert_ne!(path, dir.path().join("0.unitypackage"));
        let mut bytes = fs::read(&path).unwrap();
        bytes[0] ^= 1;
        fs::write(&path, bytes).unwrap();
        assert!(batch.sending(0).is_err());
        drop(batch);
        assert!(!path.exists());
        assert!(dir.path().join("0.unitypackage").exists());
    }

    #[test]
    fn second_pass_must_match_and_report_dimensions_are_independent() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("same");
        fs::write(&path, b"abcdef").unwrap();
        let mut input = Hashed::open(&path, &|| false).unwrap();
        input.read_exact(&mut [0; 6]).unwrap();
        let first = input.finish_at_eof().unwrap();
        fs::write(&path, b"ghijkl").unwrap();
        input.rewind().unwrap();
        input.read_exact(&mut [0; 6]).unwrap();
        assert_ne!(input.finish_at_eof().unwrap(), first);
        let batch = make_batch(dir.path(), &["Assets/test.cs", "../bad"]);
        let bad = &batch.items[1];
        assert_eq!(bad.report.action, Action::Stop);
        assert!(bad.file.sha256.is_empty() && !bad.report.findings.is_empty());
        let json = serde_json::to_value(&bad.report).unwrap();
        assert_eq!(json["level"], "high");
        assert_eq!(json["coverage"], "partial");
        assert!(json["avScan"].is_string());
    }

    #[test]
    fn inspection_does_not_hash_unread_tail_or_accept_shrink() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test");
        fs::write(&path, b"abcdef").unwrap();
        let mut input = Hashed::open(&path, &|| false).unwrap();
        input.read_exact(&mut [0; 3]).unwrap();
        assert!(input.finish_at_eof().is_err());
        let mut input = Hashed::open(&path, &|| false).unwrap();
        fs::write(&path, b"abc").unwrap();
        assert!(input.full_hash().is_err());
    }

    #[test]
    fn cancel_is_scoped_even_before_registration() {
        let registry = Registry::default();
        let a = Owner::Extension("a".into());
        let b = Owner::Extension("b".into());
        registry.cancel_request(&a, "r");
        assert!(registry.start(a.clone(), Some("r".into())).is_err());
        let (_, flag) = registry.start(b.clone(), Some("r".into())).unwrap();
        registry.cancel_request(&a, "r");
        registry.cancel_desktop_request("r");
        assert!(!flag.load(Ordering::Relaxed));
        registry.cancel_request(&b, "r");
        assert!(flag.load(Ordering::Relaxed));
    }

    #[test]
    fn cancel_before_and_after_preparation_and_timeout() {
        let dir = tempfile::tempdir().unwrap();
        let owner = Owner::Desktop(LaunchMode::Unity, None);
        let registry = Registry::default();
        let (id, cancel) = registry.start(owner.clone(), Some("a".into())).unwrap();
        registry.cancel_desktop_request("a");
        assert!(cancel.load(Ordering::Relaxed));
        assert!(
            registry
                .finish(id, Ok(make_batch(dir.path(), &["Assets/a.png"])))
                .is_err()
        );
        let (id, _) = registry.start(owner.clone(), Some("b".into())).unwrap();
        let mut batch = make_batch(dir.path(), &["Assets/a.png"]);
        let root = batch.root.path().to_owned();
        batch.deadline = Instant::now();
        registry.finish(id.clone(), Ok(batch)).unwrap();
        assert!(registry.take(&id, &owner, &[0], true).is_err());
        registry.cancel_desktop_request("b");
        assert!(!root.exists());
    }

    #[test]
    fn extension_release_is_bound_to_project_and_selected_copies() {
        let dir = tempfile::tempdir().unwrap();
        let owner = Owner::Extension("project".into());
        let registry = Registry::default();
        let (id, _) = registry.start(owner.clone(), None).unwrap();
        let batch = make_batch(
            dir.path(),
            &["Assets/Dress.prefab", "Assets/Editor/Setup.cs", "../bad"],
        );
        let paths = batch.paths(&[0, 1, 2]);
        let review = registry.finish(id.clone(), Ok(batch)).unwrap();
        assert_eq!(review.packages[2].action, Action::Stop);
        let other = Owner::Extension("other".into());
        registry.cancel(&id, &other);
        assert!(registry.take(&id, &other, &[0], true).is_err());
        assert!(registry.take(&id, &owner, &[2], true).is_err());
        assert!(registry.take(&id, &owner, &[1], false).is_err());
        let batch = registry.take(&id, &owner, &[1], true).unwrap();
        let reply = batch.release(&[1]).unwrap();
        registry.cancel(&id, &owner);
        assert_eq!(reply.len(), 1);
        assert_eq!(Path::new(&reply[0].package.path), paths[1]);
        assert_eq!(
            reply[0].sha256,
            format!("{:x}", Sha256::digest(fs::read(&paths[1]).unwrap()))
        );
        assert!(!paths[0].exists() && !paths[2].exists());
        assert!(registry.take(&id, &owner, &[1], true).is_err());
    }

    #[test]
    fn simultaneous_selections_have_isolated_copies_even_when_the_source_changes() {
        let dir = tempfile::tempdir().unwrap();
        let first = make_batch(dir.path(), &["Assets/Dress.prefab"]);
        let second = make_batch(dir.path(), &["Assets/Editor/Setup.cs"]);
        let a = first.paths(&[0]).pop().unwrap();
        let b = second.paths(&[0]).pop().unwrap();
        assert_ne!(a, b);
        assert!(second.unattended().is_err());
        drop(second);
        assert!(!b.exists());
        assert_eq!(first.unattended().unwrap(), [0]);
        first.verify(0).unwrap();
        drop(first);
        assert!(!a.exists());
    }

    #[test]
    fn bridge_size_budget_counts_serialized_examples() {
        let dir = tempfile::tempdir().unwrap();
        let mut batch = make_batch(dir.path(), &["Assets/a.dll"]);
        let r = &mut batch.items[0].report;
        r.findings[0].paths = vec!["日\"\\".repeat(300); 20];
        r.limit_examples(7000).unwrap();
        assert!(r.findings[0].paths.len() < 20);
        assert_eq!(json_size(r).unwrap(), serde_json::to_vec(r).unwrap().len());
        assert!(json_size(r).unwrap() <= 7000);
        assert_eq!(r.action, Action::Review);
    }

    #[test]
    fn confirmation_required_for_editor_settings_and_sensitive_operations() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("check.unitypackage");
        for (path, source) in [
            ("Assets/Editor/Empty.cs", "class X {}"),
            ("Assets/X.cs", "[CustomEditor(typeof(T))] class X {}"),
            ("Assets/X.cs", "class X: Plugin<X> {}"),
            (
                "Assets/X.cs",
                "class X { [RuntimeInitializeOnLoadMethod] void A(){File.WriteAllBytes(path,data);} }",
            ),
            (
                "Assets/X.cs",
                "class X { void A(){ Process/*hint*/.Start(value); } }",
            ),
            (
                "Assets/X.cs",
                "class X { void A(){ AssetDatabase.ImportPackage(path,false); } }",
            ),
            (
                "Assets/X.cs",
                "class X { void A(){ new HttpClient().GetAsync(url); } }",
            ),
            (
                "Assets/X.cs",
                "class X { void A(){ ProtectedData.Unprotect(data,salt,mode); } }",
            ),
            (
                "Assets/X.cs",
                "class X { void A(){ new StreamReader(path); } }",
            ),
            (
                "Assets/Config.asmdef",
                r#"{"name":"X","allowUnsafeCode":true}"#,
            ),
            (
                "Assets/Config.asmdef",
                r#"{"name":"X","precompiledReferences":["A.dll"]}"#,
            ),
            (
                "Assets/Config.asmdef",
                r#"{"name":"X","includePlatforms":["Editor","Editor"]}"#,
            ),
            (
                "Assets/Config.asmdef",
                r#"{"name":"X","includePlatforms":["Editor","WindowsStandalone64"]}"#,
            ),
            (
                "Assets/Config.asmdef",
                r#"{"name":"X","excludePlatforms":["Android"]}"#,
            ),
            (
                "Assets/Config.asmdef",
                r#"{"name":"X","defineConstraints":["UNITY_EDITOR"]}"#,
            ),
            (
                "Assets/Manual.pdf.url",
                "[InternetShortcut]\nURL=https://example.invalid/\nIconFile=remote",
            ),
            (
                "Assets/Help.url",
                "[InternetShortcut]\nURL=https://example.invalid/",
            ),
            ("Assets/csc.rsp", "@other.txt"),
        ] {
            fs::write(&file, package(&[(guid(1), path, Some(source.as_bytes()))])).unwrap();
            let batch = prepare_in(
                dir.path().to_str().unwrap(),
                "",
                &dir.path().join("cache"),
                "",
                &[(file.display().to_string(), vec![String::new()])],
                Arc::default(),
                None,
                Default::default(),
            )
            .unwrap();
            assert_eq!(
                batch.items[0].report.action,
                Action::Review,
                "{path}: {source}"
            );
            assert!(batch.unattended().is_err());
        }
    }
    #[test]
    fn av_cannot_override_static_findings_or_issue_a_hash_for_blocked_files() {
        struct Scanner(Result<u32, ()>);
        impl crate::av::AvScanner for Scanner {
            fn scan(&mut self, _: &str, _: &[u8], _: &dyn Fn() -> bool) -> Result<u32, ()> {
                self.0
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.unitypackage");
        let input = [(file.display().to_string(), vec![String::new()])];
        let run = |raw| {
            prepare_in(
                dir.path().to_str().unwrap(),
                "",
                &dir.path().join("cache"),
                "Demo",
                &input,
                Arc::default(),
                None,
                crate::av::Session::with_scanner(Box::new(Scanner(raw))),
            )
            .unwrap()
        };
        fs::write(
            &file,
            package(&[(guid(1), "Assets/Code.cs", Some(b"class A { }"))]),
        )
        .unwrap();
        for (raw, action) in [
            (Ok(0), Action::Proceed),
            (Ok(1), Action::Proceed),
            (Ok(3), Action::Review),
            (Err(()), Action::Review),
            (Ok(0x4000), Action::Stop),
            (Ok(0x8000), Action::Stop),
        ] {
            let batch = run(raw);
            let item = &batch.items[0];
            assert_eq!(item.report.action, action);
            assert_eq!(item.file.sha256.is_empty(), action == Action::Stop);
            assert_eq!(
                batch.check_selection(&[0], true).is_ok(),
                action != Action::Stop
            );
            assert_eq!(batch.unattended().is_ok(), action == Action::Proceed);
        }
        fs::write(
            &file,
            package(&[(
                guid(1),
                "Assets/Code.cs",
                Some(
                    b"class T { [InitializeOnLoadMethod] static void Init(){ Process.Start(x); } }",
                ),
            )]),
        )
        .unwrap();
        let batch = run(Ok(0));
        assert_eq!(batch.items[0].report.level, Level::High);
        assert_eq!(batch.items[0].report.action, Action::Review);
        assert!(batch.unattended().is_err());
    }

    #[test]
    fn zip_checks_only_selected_entries_and_extension_receives_digest() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("set.zip");
        let mut zip = zip::ZipWriter::new(File::create(&path).unwrap());
        let dress = package(&[(guid(1), "Assets/dress.prefab", Some(b"body"))]);
        for (name, data) in [
            ("a/setup.unitypackage", b"broken".as_slice()),
            ("b/setup.unitypackage", &dress),
        ] {
            zip.start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(data).unwrap();
        }
        zip.finish().unwrap();
        let batch = prepare_in(
            dir.path().to_str().unwrap(),
            "",
            &dir.path().join("cache"),
            "Example",
            &[(
                path.display().to_string(),
                vec!["b/setup.unitypackage".into()],
            )],
            Arc::default(),
            None,
            Default::default(),
        )
        .unwrap();
        let indices = batch.unattended().unwrap();
        assert_eq!(indices, [0]);
        let reply = serde_json::to_value(batch.release(&indices).unwrap()).unwrap();
        assert_eq!(reply[0]["sha256"], format!("{:x}", Sha256::digest(&dress)));
        assert_eq!(fs::read(reply[0]["path"].as_str().unwrap()).unwrap(), dress);
    }
}
