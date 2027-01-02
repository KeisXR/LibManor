//! 導入済みの判定の索引作りと、Unity プロジェクトとのバックグラウンド照合を行うワーカー（docs/unity-projects.md の段階 2）。
//!
//! - 索引作りとプロジェクト照合は専用のワーカー 1 本で行う。起動の少しあと、ダウンロード・スキャン・自動整理の完了、
//!   プロジェクトの追加・結び付けのあと、および定期チェックで起き、未調査・古い・更新されたプロジェクトを裏で順に照合する。
//! - 分類・全取得・ダウンロード・前面の手動スキャンの最中は次のファイル／次のプロジェクトの前で譲り、終わったら再開する。
//! - `library.sqlite` のロックは対象のファイルを並べるあいだだけ持つ。読むのはロックの外。
//! - 裏で動く進捗（`unity-index`・`unity-project-sync`）は `background: true` で送り、上部の帯とアプリ更新の作業中を邪魔しない。

use crate::AppState;
use crate::progress::ProgressGuard;
use crate::unity_index_store::{self as store, Source};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, mpsc};
use std::time::{Duration, Instant};
use crate::changes::{Change, NotifyChange};
use tauri::{AppHandle, Manager};

pub(crate) const JOB: &str = "unity-index";
pub(crate) const PROJECT_SYNC_JOB: &str = "unity-project-sync";
/// 索引が変わった・プロジェクトを調べたあとに送る。画面は読み直す。
pub(crate) const CHANGED_EVENT: &str = "unity-index-changed";
/// 起動直後はほかの仕事を先に通す。
const STARTUP_DELAY: Duration = Duration::from_secs(20);
/// ほかの仕事の最中に起きたら、この間をおいて試し直す。
const BUSY_RETRY: Duration = Duration::from_secs(60);
/// すべて最新のときに、ALCOM の増減やプロジェクトの更新を見直す間隔。
const PERIODIC_INTERVAL: Duration = Duration::from_secs(10 * 60);
/// パッケージを渡した直後は Unity の Import 画面の操作を待ってから裏で調べ直す。
const STALE_RECHECK_DELAY: Duration = Duration::from_secs(90);
/// 続けて複数のプロジェクトを調べるとき、ディスクを占有しすぎないよう少し空ける。
const BETWEEN_PROJECTS: Duration = Duration::from_millis(100);

struct Worker {
    wake: mpsc::SyncSender<()>,
    index_dirty: Arc<AtomicBool>,
    local_only: bool,
    stopping: AtomicBool,
    thread: Mutex<Option<std::thread::JoinHandle<()>>>,
}

pub(crate) fn stopping(app: &AppHandle) -> bool {
    app.try_state::<Worker>()
        .is_some_and(|w| w.stopping.load(Ordering::Acquire))
}

fn local_worker(app: &AppHandle) -> bool {
    app.try_state::<Worker>().is_some_and(|w| w.local_only)
}

// Inspect each ancestor before touching its children. A mapped drive or a
// junction must not turn an idle pass into a network request.
pub(crate) fn local_path(path: &Path) -> bool {
    use std::path::Component;
    if !path.is_absolute()
        || path.components().any(|part| match part {
            Component::ParentDir => true,
            Component::Normal(name) => name.to_string_lossy().contains(':'),
            _ => false,
        })
    {
        return false;
    }
    #[cfg(windows)]
    {
        let Some(Component::Prefix(prefix)) = path.components().next() else {
            return false;
        };
        let std::path::Prefix::Disk(letter) = prefix.kind() else {
            return false;
        };
        let drive = [letter as u16, b':' as u16, b'\\' as u16, 0];
        // SAFETY: a live, NUL-terminated drive root.
        if unsafe { windows_sys::Win32::Storage::FileSystem::GetDriveTypeW(drive.as_ptr()) } != 3 {
            return false;
        }
    }
    for ancestor in path.ancestors().collect::<Vec<_>>().into_iter().rev() {
        let meta = match ancestor.symlink_metadata() {
            Ok(meta) => meta,
            Err(err) => return err.kind() == std::io::ErrorKind::NotFound,
        };
        if meta.is_symlink() {
            return false;
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes() & 0x400 != 0 {
                return false;
            }
        }
    }
    true
}

/// 前面の操作（手動「調べ直す」・エディタ拡張の scan）が `PASS` を待っている／使っている件数。
/// 0 でない間、バックグラウンドワーカーは次のファイル／次のプロジェクトの前で譲る。
static FOREGROUND_WAITERS: AtomicUsize = AtomicUsize::new(0);

pub(crate) struct ForegroundGuard;

impl ForegroundGuard {
    pub(crate) fn acquire() -> Self {
        FOREGROUND_WAITERS.fetch_add(1, Ordering::SeqCst);
        Self
    }
}

impl Drop for ForegroundGuard {
    fn drop(&mut self) {
        FOREGROUND_WAITERS.fetch_sub(1, Ordering::SeqCst);
    }
}

fn foreground_waiting() -> bool {
    FOREGROUND_WAITERS.load(Ordering::SeqCst) > 0
}

fn deferred_projects() -> &'static Mutex<HashMap<String, Instant>> {
    static DEFERRED: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    DEFERRED.get_or_init(|| Mutex::new(HashMap::new()))
}

fn defer_project(project_id: &str, until: Instant) {
    let mut map = deferred_projects()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    map.insert(project_id.to_string(), until);
}

fn clear_deferred(project_id: &str) {
    let mut map = deferred_projects()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    map.remove(project_id);
}

pub(crate) fn snapshot_deferred(now: Instant) -> HashMap<String, Instant> {
    let mut map = deferred_projects()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    map.retain(|_, until| *until > now);
    map.clone()
}

pub(crate) fn index_path(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(dir) = crate::dev_isolated_data_dir() {
        return Ok(dir.join(store::FILE_NAME));
    }
    let dir = crate::edition::local(app)
        .map_err(|_| "アプリのデータフォルダが見つかりません".to_string())?;
    std::fs::create_dir_all(&dir).map_err(|_| "アプリのデータフォルダを作れません".to_string())?;
    Ok(dir.join(store::FILE_NAME))
}

/// Windows は大文字小文字を区別しない。区切りも `\` にそろえる。
pub(crate) fn path_key(path: &str) -> String {
    if cfg!(windows) {
        path.replace('/', "\\").to_lowercase()
    } else {
        path.to_string()
    }
}

/// 索引のファイル（`source_path`）が、商品のどのファイル行か。記録した場所が同じ行、無ければ
/// 同じファイル名の行（リモートの `<商品ID>/<名前>` で読んだとき）。同じ名前の行が 2 つ以上
/// （別のバリエーションに同じ名前）なら決めない。
pub(crate) fn file_order(
    rows: &[crate::db::PackageFileRow],
    booth_id: &str,
    source_path: &str,
) -> Option<crate::unity_index::FileOrder> {
    let key = path_key(source_path);
    let mine: Vec<&crate::db::PackageFileRow> =
        rows.iter().filter(|row| row.booth_id == booth_id).collect();
    let by_path = mine.iter().find(|row| {
        row.local_path
            .as_deref()
            .is_some_and(|path| !path.is_empty() && path_key(path) == key)
    });
    let row = match by_path {
        Some(row) => *row,
        None => {
            let name = source_path
                .rsplit(['\\', '/'])
                .next()
                .unwrap_or(source_path);
            let mut named = mine.iter().filter(|row| row.filename == name);
            let row = named.next()?;
            if named.next().is_some() {
                return None;
            }
            *row
        }
    };
    Some(crate::unity_index::FileOrder {
        variation: row.variation.clone(),
        downloadable: row
            .downloadable_id
            .as_deref()
            .and_then(|id| id.trim().parse::<u64>().ok()),
        filename: row.filename.clone(),
    })
}

/// `path` が `root` の中にあるか（文字の上だけで比べる。届かない共有に触らない）。
pub(crate) fn inside(path: &str, root: &str) -> bool {
    let root = path_key(root.trim().trim_end_matches(['\\', '/']));
    if root.is_empty() {
        return false;
    }
    let path = path_key(path);
    let separator = if cfg!(windows) { '\\' } else { '/' };
    path.len() > root.len() && path.starts_with(&root) && path[root.len()..].starts_with(separator)
}

fn is_package_source(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".unitypackage") || crate::archive::supported(std::path::Path::new(path))
}

/// 索引にしてよいファイルの候補。データベースのロックの中で集め、ファイルがあるかはロックの外で確かめる。
pub(crate) struct Candidates {
    library: String,
    remote: String,
    /// 記録された場所（`product_files.local_path` と `local_files`）。（商品 ID、パス）
    recorded: Vec<(String, String)>,
    /// 商品のファイル名（`product_files.filename`）。（商品 ID、ファイル名）
    names: Vec<(String, String)>,
}

/// ファイルが今あるか。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Presence {
    Here,
    Gone,
    /// 届かない（切れた共有）。読まないが、索引からも消さない。
    Unknown,
}

/// 選んだファイル。`read` は読んでよいもの、`keep` は届かないので読まないが索引に残すもの。
#[derive(Debug, Default)]
pub(crate) struct Picked {
    pub read: Vec<Source>,
    pub keep: Vec<Source>,
}

fn query_pairs(
    connection: &rusqlite::Connection,
    query: &str,
) -> Result<Vec<(String, String)>, String> {
    let mut statement = connection
        .prepare(query)
        .map_err(|err| format!("索引の対象を読めません: {err}"))?;
    let rows = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|err| format!("索引の対象を読めません: {err}"))?;
    let mut found = Vec::new();
    for row in rows {
        found.push(row.map_err(|err| format!("索引の対象を読めません: {err}"))?);
    }
    Ok(found)
}

/// 索引にするファイルの候補。登録済みで除外していない商品の、ライブラリかリモートの中の zip と unitypackage。
pub(crate) fn candidates(connection: &rusqlite::Connection) -> Result<Candidates, String> {
    let settings = crate::db::settings(connection)?;
    let recorded = query_pairs(
        connection,
        "SELECT booth_id, local_path FROM product_files
         WHERE local_path IS NOT NULL AND local_path != ''
         AND booth_id IN (SELECT booth_id FROM products)
         AND booth_id NOT IN (SELECT booth_id FROM product_exclusions)
         UNION
         SELECT linked_product_id, path FROM local_files
         WHERE is_dir = 0 AND linked_product_id IN (SELECT booth_id FROM products)
         AND linked_product_id NOT IN (SELECT booth_id FROM product_exclusions)
         ORDER BY 1, 2",
    )?;
    let names = query_pairs(
        connection,
        "SELECT DISTINCT booth_id, filename FROM product_files
         WHERE filename != ''
         AND booth_id IN (SELECT booth_id FROM products)
         AND booth_id NOT IN (SELECT booth_id FROM product_exclusions)
         ORDER BY 1, 2",
    )?;
    Ok(Candidates {
        library: settings.library_folder,
        remote: settings.remote_library_folder,
        recorded,
        names,
    })
}

/// ファイルがあるかを確かめる。リモートのフォルダに届かないときは、その中のファイルを確かめない
/// （切れた共有で 1 件ずつ待たないため）。
fn present(path: &Path, remote_root: &str, remote_reachable: bool) -> Presence {
    use crate::library_files::{PROBE_TIMEOUT, Probe};
    if inside(&path.to_string_lossy(), remote_root) && !remote_reachable {
        return Presence::Unknown;
    }
    match crate::library_files::probe_file(path, PROBE_TIMEOUT) {
        Probe::Present => Presence::Here,
        Probe::Absent => Presence::Gone,
        Probe::Unreachable => Presence::Unknown,
    }
}

fn local_presence(path: &Path, remote: &str) -> Presence {
    if inside(&path.to_string_lossy(), remote) || !local_path(path) {
        return Presence::Unknown;
    }
    present(path, remote, false)
}

/// 商品とファイル名ごとの候補（ライブラリの中、リモートの中）。並びは最初に見た順。
#[derive(Default)]
struct Groups {
    index: std::collections::HashMap<(String, String), usize>,
    list: Vec<(String, Vec<PathBuf>, Vec<PathBuf>)>,
}

impl Groups {
    fn add(&mut self, booth_id: &str, name: &str, in_library: bool, path: PathBuf) {
        let key = (booth_id.to_string(), path_key(name));
        let at = *self.index.entry(key).or_insert_with(|| {
            self.list
                .push((booth_id.to_string(), Vec::new(), Vec::new()));
            self.list.len() - 1
        });
        let (_, local, far) = &mut self.list[at];
        let list = if in_library { local } else { far };
        let text = path_key(&path.to_string_lossy());
        if !list
            .iter()
            .any(|known| path_key(&known.to_string_lossy()) == text)
        {
            list.push(path);
        }
    }
}

/// 候補から、読むファイルを選ぶ。商品とファイル名ごとに、
/// 1. ライブラリの中に記録した場所にあれば、それを読む（リモート自動同期で写したものを 2 回読まないため）。
/// 2. 無ければ、リモートに記録した場所、リモートの `<商品ID>/<ファイル名>`、`<ファイル名>` の順に探し、
///    最初に見つかったものを読む。画面のファイル欄（`library_files::fill_places`）と同じ探し方で、
///    記録がダウンロードフォルダのまま・別の端末で受け取ったファイルも見つける。
/// 3. 届かない場所（切れた共有）は読まず、索引に残す。
pub(crate) fn pick_sources(candidates: &Candidates, present: impl Fn(&Path) -> Presence) -> Picked {
    let library = candidates.library.as_str();
    let remote = candidates.remote.as_str();
    let file_name = |path: &str| path.rsplit(['\\', '/']).next().unwrap_or(path).to_string();
    // （商品 ID、ファイル名）ごとに、ライブラリの候補とリモートの候補を並べる。
    let mut groups = Groups::default();
    for (booth_id, path) in &candidates.recorded {
        if !is_package_source(path) {
            continue;
        }
        let in_library = inside(path, library);
        let in_remote = !in_library && inside(path, remote);
        if in_library || in_remote {
            groups.add(booth_id, &file_name(path), in_library, PathBuf::from(path));
        }
    }
    let remote_root = remote.trim();
    if !remote_root.is_empty() {
        let root = Path::new(remote_root);
        for (booth_id, name) in &candidates.names {
            if !is_package_source(name)
                || !crate::library_files::valid_booth_id(booth_id)
                || crate::library_files::safe_filename(name).as_deref() != Some(name.as_str())
            {
                continue;
            }
            groups.add(booth_id, name, false, root.join(booth_id).join(name));
            groups.add(booth_id, name, false, root.join(name));
        }
    }

    let mut picked = Picked::default();
    let mut seen = std::collections::HashSet::new();
    let mut push = |into: &mut Vec<Source>, booth_id: &str, path: &Path| {
        if seen.insert(path_key(&path.to_string_lossy())) {
            into.push(Source {
                booth_id: booth_id.to_string(),
                path: path.to_path_buf(),
            });
        }
    };
    for (booth_id, local, far) in &groups.list {
        let booth_id = booth_id.as_str();
        let checked: Vec<(&PathBuf, Presence)> =
            local.iter().map(|path| (path, present(path))).collect();
        let here: Vec<&PathBuf> = checked
            .iter()
            .filter(|(_, presence)| *presence == Presence::Here)
            .map(|(path, _)| *path)
            .collect();
        if !here.is_empty() {
            for path in here {
                push(&mut picked.read, booth_id, path);
            }
            continue;
        }
        let mut unknown: Vec<&PathBuf> = checked
            .iter()
            .filter(|(_, presence)| *presence == Presence::Unknown)
            .map(|(path, _)| *path)
            .collect();
        let mut found = None;
        for path in far.iter() {
            match present(path) {
                Presence::Here => {
                    found = Some(path);
                    break;
                }
                Presence::Gone => {}
                Presence::Unknown => unknown.push(path),
            }
        }
        if let Some(path) = found {
            push(&mut picked.read, booth_id, path);
        }
        for path in unknown {
            push(&mut picked.keep, booth_id, path);
        }
    }
    picked
}

fn busy(app: &AppHandle) -> bool {
    let state = app.state::<AppState>();
    stopping(app)
        || state.extract_running.load(Ordering::SeqCst)
        || crate::browser::library_walk_running()
        || crate::browser::download_job_armed()
}

/// プロジェクト 1 件を照合し直す必要があるか。
/// 未調査・古い（索引変更や受け渡し後）・`Assets` 配下のツリーや `vpm-manifest.json` のスタンプが変わったとき真。
/// 上限で途中までしか歩けなかったプロジェクト（`complete == false`）だけでは繰り返さない。
/// 一時的な読み取り不能や時間切れで `Assets` のスタンプが取れなかった（`None`）ときは、スタンプ不一致だけでは再走査しない。
pub(crate) fn project_needs_scan(
    state: Option<&store::ProjectScanState>,
    stamps: (Option<i64>, Option<i64>),
) -> bool {
    let Some(state) = state else {
        return true;
    };
    if state.stale {
        return true;
    }
    let assets_changed = stamps.0.is_some() && state.assets_stamp != stamps.0;
    assets_changed || state.vpm_stamp != stamps.1
}

/// バックグラウンド照合で調べるプロジェクトを優先順に選ぶ。
/// - 対象はフォルダが読めて隠していないプロジェクトだけ。
/// - パッケージを渡した直後のクールダウン（`deferred`）中のものは今回飛ばし、最短の解除時刻を返す。
/// - 並びは「開いている → 開いているかも → アバターと結び付け済み → 元の順（更新が新しい順）」。
pub(crate) fn select_projects_to_scan<'a>(
    projects: &'a [crate::unity_projects::UnityProject],
    states: &HashMap<String, store::ProjectScanState>,
    stamps: impl Fn(&Path) -> (Option<i64>, Option<i64>),
    deferred: &HashMap<String, Instant>,
    now: Instant,
) -> (
    Vec<&'a crate::unity_projects::UnityProject>,
    Option<Instant>,
) {
    let mut selected: Vec<&crate::unity_projects::UnityProject> = Vec::new();
    let mut next_deferred: Option<Instant> = None;
    for project in projects {
        if project.state != "ok" || project.hidden {
            continue;
        }
        let state = states.get(&project.id);
        // 未調査・stale はディスクを歩かずに判定できる。
        let needs = match state {
            None => true,
            Some(saved) if saved.stale => true,
            Some(saved) => project_needs_scan(Some(saved), stamps(Path::new(&project.path))),
        };
        if !needs {
            continue;
        }
        if let Some(&until) = deferred.get(&project.id)
            && until > now
        {
            next_deferred = Some(match next_deferred {
                Some(earliest) => earliest.min(until),
                None => until,
            });
            continue;
        }
        selected.push(project);
    }
    // 安定ソートで元の並び（`Assets` の更新日時が新しい順）を残す。
    selected.sort_by_key(|project| {
        let running = match project.running {
            "open" => 0u8,
            "maybe" => 1,
            _ => 2,
        };
        let linked = u8::from(project.avatars.is_empty());
        (running, linked)
    });
    (selected, next_deferred)
}

/// 索引を新しくする。`PASS` のロックを取ってから呼ぶ。読んだ数を返す。
pub(crate) fn refresh_index(
    app: &AppHandle,
    connection: &mut rusqlite::Connection,
    background: bool,
) -> Result<usize, String> {
    refresh_sources(app, connection, background).map(|(read, _)| read)
}

fn refresh_sources(
    app: &AppHandle,
    connection: &mut rusqlite::Connection,
    background: bool,
) -> Result<(usize, Picked), String> {
    let candidates = {
        let state = app.state::<AppState>();
        let library = state
            .db
            .lock()
            .map_err(|_| "データベースをロックできません".to_string())?;
        candidates(&library)?
    };
    // ファイルがあるかはロックの外で確かめる。リモートのフォルダは 1 回だけ確かめる。
    let remote_root = candidates.remote.trim().to_string();
    let local_only = background && local_worker(app);
    let remote_reachable = !local_only
        && !remote_root.is_empty()
        && crate::library_files::probe_path(
            Path::new(&remote_root),
            crate::library_files::PROBE_TIMEOUT,
        ) == crate::library_files::Probe::Present;
    let picked = pick_sources(&candidates, |path| {
        if local_only {
            return if stopping(app) || foreground_waiting() {
                Presence::Unknown
            } else {
                local_presence(path, &remote_root)
            };
        }
        present(path, &remote_root, remote_reachable)
    });
    if background && (stopping(app) || foreground_waiting()) {
        return Ok((0, picked));
    }
    // 進捗は、読むファイルがあるときだけ出す（最初の 1 件を読む前に作る）。
    // 届かないファイル（切れた共有）は読まず、索引からも消さない（`picked.keep`）。
    let progress: std::cell::RefCell<Option<ProgressGuard>> = std::cell::RefCell::new(None);
    let counted = store::refresh_counted(
        connection,
        &picked.read,
        &picked.keep,
        |done, total| {
            let mut slot = progress.borrow_mut();
            let guard = slot.get_or_insert_with(|| {
                let guard = ProgressGuard::new(app.clone(), JOB);
                if background {
                    guard.background()
                } else {
                    guard
                }
            });
            guard.update(
                done as u32,
                total as u32,
                crate::progress::counted_message(
                    "Unity パッケージを調べています",
                    done as u32,
                    total as u32,
                    "",
                ),
            );
        },
        || busy(app) || (background && foreground_waiting()),
    );
    if let Some(progress) = progress.borrow().as_ref() {
        match &counted {
            Ok((count, _)) => progress.done_with(
                *count as u32,
                format!("Unity パッケージ {count} 件を調べました"),
            ),
            Err(error) => progress.fail(error.clone()),
        }
    }
    let (read, removed) = counted?;
    // 消しただけでも、前に調べた結果は古くなっている（開いている画面に読み直させる）。
    if read > 0 || removed > 0 {
        app.notify_change(Change::UnityIndex);
    }
    Ok((read, picked))
}

enum NextWait {
    /// 途中で新しいライブラリ更新が来たため、すぐ次のパスで索引からやり直す。
    Now,
    /// ほかの仕事に譲ったので、少しおいて続きを読む。
    Retry(Duration),
    /// すべて済んだ。次の定期確認（またはクールダウン解除）まで待つ。
    Idle(Duration),
}

fn idle_wait(next_deferred: Option<Instant>) -> NextWait {
    let wait = match next_deferred {
        Some(until) => until
            .saturating_duration_since(Instant::now())
            .clamp(Duration::from_secs(1), PERIODIC_INTERVAL),
        None => PERIODIC_INTERVAL,
    };
    NextWait::Idle(wait)
}

fn run_pass(app: &AppHandle, index_dirty: &AtomicBool) -> Result<NextWait, String> {
    if busy(app) || foreground_waiting() {
        return Ok(NextWait::Retry(BUSY_RETRY));
    }
    index_dirty.store(false, Ordering::SeqCst);
    let picked = {
        let _pass = store::PASS
            .lock()
            .map_err(|_| "索引を更新できません".to_string())?;
        let mut connection = store::open(&index_path(app)?)?;
        refresh_sources(app, &mut connection, true)?.1
    };
    if busy(app) || foreground_waiting() {
        return Ok(NextWait::Retry(BUSY_RETRY));
    }
    #[cfg(feature = "uno-host")]
    let projects = if local_worker(app) {
        crate::uno_host::index_projects::local_projects(app)?
    } else {
        crate::commands::unity_project_list_blocking(app)?.projects
    };
    #[cfg(not(feature = "uno-host"))]
    let projects = crate::commands::unity_project_list_blocking(app)?.projects;
    let states = read(app, store::scan_states)?;
    let now = Instant::now();
    let deferred = snapshot_deferred(now);
    let (targets, next_deferred) = select_projects_to_scan(
        &projects,
        &states,
        |path| {
            if stopping(app) || foreground_waiting() {
                (None, None)
            } else {
                store::project_stamps(path)
            }
        },
        &deferred,
        now,
    );
    let finish = || {
        let pause = || busy(app) || foreground_waiting() || index_dirty.load(Ordering::SeqCst);
        // 先読みはプロジェクト照合の後。PASS やライブラリのロックを持たない。
        let finished = crate::unity_handoff::cache::prefetch(app, &picked, pause);
        if index_dirty.load(Ordering::SeqCst) {
            NextWait::Now
        } else if matches!(finished, Ok(false)) {
            NextWait::Retry(BUSY_RETRY)
        } else {
            idle_wait(next_deferred)
        }
    };
    if targets.is_empty() {
        return Ok(finish());
    }
    let total = targets.len() as u32;
    let progress = ProgressGuard::new(app.clone(), PROJECT_SYNC_JOB).background();
    let mut done: u32 = 0;
    for (index, project) in targets.iter().enumerate() {
        if index_dirty.load(Ordering::SeqCst) {
            progress.done_with(done, format!("Unity プロジェクト {done} 件を照合しました"));
            return Ok(NextWait::Now);
        }
        if busy(app) || foreground_waiting() {
            progress.cancel("ほかの作業を優先して一時停止しました");
            return Ok(NextWait::Retry(BUSY_RETRY));
        }
        progress.update(
            done,
            total,
            crate::progress::counted_message("Unity プロジェクトを照合しています", done, total, ""),
        );
        let vpm: Vec<(String, String)> = project
            .packages
            .iter()
            .map(|package| (package.name.clone(), package.version.clone()))
            .collect();
        let project_path = Path::new(&project.path);
        #[cfg(feature = "uno-host")]
        if local_worker(app)
            && (!crate::uno_host::index_projects::local_inputs(project_path)
                || vpm.iter().any(|(name, _)| {
                    store::vpm_folder_name(name)
                        && !local_path(
                            &project_path
                                .join("Packages")
                                .join(name)
                                .join("package.json"),
                        )
                }))
        {
            continue;
        }
        let scanned = {
            let _pass = store::PASS
                .lock()
                .map_err(|_| "索引を更新できません".to_string())?;
            if stopping(app)
                || foreground_waiting()
                || snapshot_deferred(Instant::now()).contains_key(&project.id)
            {
                progress.cancel("ほかの作業を優先して一時停止しました");
                return Ok(NextWait::Retry(BUSY_RETRY));
            }
            let mut connection = store::open(&index_path(app)?)?;
            let state = store::project_scan_state(&connection, &project.id)?;
            let needs = match state.as_ref() {
                None => true,
                Some(saved) if saved.stale => true,
                Some(saved) => project_needs_scan(Some(saved), store::project_stamps(project_path)),
            };
            if needs {
                // 1 件だけ失敗しても残りのプロジェクトの照合は続ける（プロジェクト名・パスはログに出さない）。
                let worker = app.state::<Worker>();
                let pause = || {
                    worker.stopping.load(Ordering::Acquire)
                        || foreground_waiting()
                        || index_dirty.load(Ordering::SeqCst)
                };
                match store::scan_project_until(
                    &mut connection,
                    &project.id,
                    project_path,
                    &vpm,
                    pause,
                ) {
                    Ok(()) => {
                        clear_deferred(&project.id);
                        true
                    }
                    Err(_) if pause() => {
                        progress.cancel("ほかの作業を優先して一時停止しました");
                        return Ok(NextWait::Retry(BUSY_RETRY));
                    }
                    Err(_) => false,
                }
            } else {
                false
            }
        };
        done += 1;
        if scanned {
            app.notify_change(Change::UnityIndex);
        }
        if index + 1 < targets.len() {
            std::thread::sleep(BETWEEN_PROJECTS);
        }
    }
    progress.done_with(done, format!("Unity プロジェクト {done} 件を照合しました"));
    Ok(finish())
}

/// ワーカーを始める。起動の少しあとに 1 回、以降は `wake` や定期チェックで起きる。
pub(crate) fn start(app: &AppHandle) {
    start_worker(app, false);
}

#[cfg(feature = "uno-host")]
pub(crate) fn start_trial(app: &AppHandle) {
    if app.try_state::<Worker>().is_none() {
        start_worker(app, true);
    }
}

#[cfg(feature = "uno-host")]
pub(crate) fn stop_trial(app: &AppHandle) {
    let Some(worker) = app.try_state::<Worker>() else {
        return;
    };
    if !worker.local_only {
        return;
    }
    worker.stopping.store(true, Ordering::Release);
    let _ = worker.wake.try_send(());
    let thread = worker
        .thread
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take();
    if let Some(thread) = thread {
        let _ = thread.join();
    }
}

fn start_worker(app: &AppHandle, local_only: bool) {
    let (sender, receiver) = mpsc::sync_channel(1);
    let index_dirty = Arc::new(AtomicBool::new(false));
    if !app.manage(Worker {
        wake: sender,
        index_dirty: Arc::clone(&index_dirty),
        local_only,
        stopping: AtomicBool::new(false),
        thread: Mutex::new(None),
    }) {
        return;
    }
    let worker = app.state::<Worker>();
    let app = app.clone();
    let thread = std::thread::Builder::new()
        .name("unity-index".into())
        .spawn(move || {
            let mut wait = STARTUP_DELAY;
            while !stopping(&app) {
                match receiver.recv_timeout(wait) {
                    Ok(()) | Err(mpsc::RecvTimeoutError::Timeout) => {}
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
                if stopping(&app) {
                    break;
                }
                wait = match run_pass(&app, &index_dirty) {
                    Ok(NextWait::Now) => {
                        let _ = receiver.try_recv();
                        Duration::ZERO
                    }
                    Ok(NextWait::Retry(duration)) | Ok(NextWait::Idle(duration)) => duration,
                    Err(_) => BUSY_RETRY,
                };
            }
        });
    if let Ok(thread) = thread {
        *worker.thread.lock().unwrap_or_else(|e| e.into_inner()) = Some(thread);
    }
}

/// 索引を作り直し、プロジェクトも照合するよう起こす（ダウンロードやスキャンのあと）。
pub(crate) fn wake(app: &AppHandle) {
    if let Some(worker) = app.try_state::<Worker>() {
        worker.index_dirty.store(true, Ordering::SeqCst);
        let _ = worker.wake.try_send(());
    }
}

/// プロジェクト側の変化（追加・結び付け・クールダウン登録・前面スキャン終了）でワーカーを起こす。
/// 進行中の別プロジェクト照合を中断させないよう、`index_dirty` は立てない。
pub(crate) fn wake_projects(app: &AppHandle) {
    if let Some(worker) = app.try_state::<Worker>() {
        let _ = worker.wake.try_send(());
    }
}

/// プロジェクトを調べる。索引を先に新しくしてから、`Assets` を歩く。
/// `force` が偽のときは、待っている間に裏の照合が終わって最新になっていれば再走査せずに返す。
pub(crate) fn scan_project(
    app: &AppHandle,
    project_id: &str,
    project_path: &Path,
    vpm: &[(String, String)],
    force: bool,
) -> Result<store::ProjectContents, String> {
    let fg = ForegroundGuard::acquire();
    clear_deferred(project_id);
    let result = (|| -> Result<store::ProjectContents, String> {
        let _pass = store::PASS
            .lock()
            .map_err(|_| "索引を更新できません".to_string())?;
        let mut connection = store::open(&index_path(app)?)?;
        refresh_index(app, &mut connection, false)?;
        let should_scan = if force {
            true
        } else {
            let state = store::project_scan_state(&connection, project_id)?;
            match state.as_ref() {
                None => true,
                Some(saved) if saved.stale => true,
                Some(saved) => project_needs_scan(Some(saved), store::project_stamps(project_path)),
            }
        };
        if should_scan {
            let progress = ProgressGuard::new(app.clone(), "unity-project-scan");
            progress.update(0, 0, "プロジェクトを調べています");
            match store::scan_project(&mut connection, project_id, project_path, vpm) {
                Ok(()) => progress.done("プロジェクトを調べました"),
                Err(error) => {
                    progress.fail(error.clone());
                    return Err(error);
                }
            }
            let contents = store::project_contents(&connection, project_id)?;
            app.notify_change(Change::UnityIndex);
            Ok(contents)
        } else {
            store::project_contents(&connection, project_id)
        }
    })();
    drop(fg);
    // 前面のスキャンで一時停止させていたバックグラウンド照合があれば再開させる。
    if !foreground_waiting() {
        wake_projects(app);
    }
    result
}

/// そのプロジェクトへパッケージを渡したので、前に調べた結果を古いとする。索引を書くほかの仕事と同じく
/// `PASS` を取ってから書く。調べている最中なら調べ終えてから書くので、調べ終わりの書き込みで「古い」が
/// 消えない。調べ終わるまで「Unityで開く」を待たせないよう、別のスレッドで行う。
/// Import 画面の操作を待ってから裏で自動的に調べ直すよう、クールダウンを置いてワーカーを起こす。
pub(crate) fn mark_project_stale(app: &AppHandle, project_id: String) {
    defer_project(&project_id, Instant::now() + STALE_RECHECK_DELAY);
    let app = app.clone();
    std::thread::spawn(move || {
        let _pass = store::PASS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let marked = index_path(&app)
            .and_then(|path| store::open(&path))
            .and_then(|connection| store::mark_project_stale(&connection, &project_id));
        match marked {
            Ok(()) => {
                app.notify_change(Change::UnityIndex);
                wake_projects(&app);
            }
            Err(error) => {
                eprintln!("[unity-index] 渡したプロジェクトの結果を古いとできません: {error}")
            }
        }
    });
}

/// 前に調べた結果を読む。索引が無ければ空。
pub(crate) fn read<T>(
    app: &AppHandle,
    work: impl FnOnce(&rusqlite::Connection) -> Result<T, String>,
) -> Result<T, String> {
    let connection = store::open(&index_path(app)?)?;
    work(&connection)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_pass_keeps_unchecked_remote_sources_even_on_a_fixed_disk() {
        let tmp = tempfile::tempdir().unwrap();
        let library = tmp.path().join("saved");
        let remote = tmp.path().join("remote");
        let saved = library.join("coat.unitypackage");
        std::fs::create_dir_all(&library).unwrap();
        std::fs::write(&saved, []).unwrap();
        let candidates = Candidates {
            library: library.to_string_lossy().into_owned(),
            remote: remote.to_string_lossy().into_owned(),
            recorded: vec![("1100".into(), saved.to_string_lossy().into_owned())],
            names: vec![("1100".into(), "other.zip".into())],
        };
        let found = pick_sources(&candidates, |path| local_presence(path, &candidates.remote));
        assert_eq!(found.read.len(), 1);
        assert_eq!(found.read[0].path, saved);
        // Both supported share layouts must survive a local-only pass.
        assert_eq!(found.keep.len(), 2);
        assert_eq!(found.keep[0].path, remote.join("1100").join("other.zip"));
        assert_eq!(found.keep[1].path, remote.join("other.zip"));
        assert!(!local_path(&library.join("..").join("unknown")));
        assert!(!local_path(Path::new("relative.zip")));
        #[cfg(windows)]
        assert!(!local_path(Path::new(r"\\invalid.invalid\share\test")));
    }

    #[test]
    fn inside_compares_text_only() {
        if cfg!(windows) {
            assert!(inside("C:\\Lib\\100\\a.zip", "c:/lib/"));
            assert!(!inside("C:\\Library\\a.zip", "C:\\Lib"));
            assert!(!inside("C:\\Lib", "C:\\Lib"));
        } else {
            assert!(inside("/lib/100/a.zip", "/lib/"));
            assert!(!inside("/library/a.zip", "/lib"));
        }
        assert!(!inside("/a/b.zip", ""));
        assert!(
            is_package_source("x.UnityPackage")
                && is_package_source("x.ZIP")
                && !is_package_source("x.png")
        );
    }

    #[test]
    fn background_selection_prioritizes_open_and_linked_and_respects_defer() {
        use crate::unity_projects::{ProjectAvatar, UnityProject};
        let make =
            |id: &str, running: &'static str, linked: bool, hidden: bool, state: &'static str| {
                UnityProject {
                    id: id.into(),
                    name: id.into(),
                    path: format!("/p/{id}"),
                    state,
                    version: "2022.3.22f1".into(),
                    kind: "avatar",
                    packages: Vec::new(),
                    source: "alcom",
                    hidden,
                    running,
                    editor_available: true,
                    avatars: if linked {
                        vec![ProjectAvatar {
                            id: "a".into(),
                            name: "A".into(),
                        }]
                    } else {
                        Vec::new()
                    },
                    modified: Some(100),
                    thumbnail_path: None,
                    thumbnail_version: None,
                    thumbnail_source: None,
                    installed_count: None,
                    bridge_installed: false,
                    bridge_needs_repair: false,
                }
            };
        let projects = vec![
            make("fresh", "closed", true, false, "ok"),
            make("plain", "closed", false, false, "ok"),
            make("linked", "closed", true, false, "ok"),
            make("open", "open", false, false, "ok"),
            make("maybe", "maybe", false, false, "ok"),
            make("stale_now", "closed", false, false, "ok"),
            make("deferred_early", "open", true, false, "ok"),
            make("deferred_late", "closed", false, false, "ok"),
            make("assets_changed", "closed", false, false, "ok"),
            make("vpm_changed", "closed", false, false, "ok"),
            make("incomplete_ok", "closed", false, false, "ok"),
            make("hidden", "open", true, true, "ok"),
            make("missing", "closed", true, false, "missing"),
        ];
        let mut states = HashMap::new();
        let state = |stale: bool, complete: bool, assets: Option<i64>, vpm: Option<i64>| {
            store::ProjectScanState {
                scanned_at: 50,
                complete,
                stale,
                assets_stamp: assets,
                vpm_stamp: vpm,
            }
        };
        states.insert("fresh".into(), state(false, true, Some(100), Some(200)));
        states.insert("stale_now".into(), state(true, true, Some(100), Some(200)));
        states.insert(
            "deferred_early".into(),
            state(true, true, Some(100), Some(200)),
        );
        states.insert(
            "deferred_late".into(),
            state(true, true, Some(100), Some(200)),
        );
        states.insert(
            "assets_changed".into(),
            state(false, true, Some(99), Some(200)),
        );
        states.insert(
            "vpm_changed".into(),
            state(false, true, Some(100), Some(199)),
        );
        // 途中まで（complete == false）でも、変更が無ければ自動で繰り返さない。
        states.insert(
            "incomplete_ok".into(),
            state(false, false, Some(100), Some(200)),
        );

        let now = Instant::now();
        let early = now + Duration::from_secs(30);
        let late = now + Duration::from_secs(80);
        let mut deferred = HashMap::new();
        deferred.insert("deferred_early".into(), early);
        deferred.insert("deferred_late".into(), late);
        // 期限切れの defer は対象に含める。
        deferred.insert("stale_now".into(), now);

        let (selected, next_deferred) = select_projects_to_scan(
            &projects,
            &states,
            |_| (Some(100), Some(200)),
            &deferred,
            now,
        );
        let ids: Vec<&str> = selected.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "open",
                "maybe",
                "linked",
                "plain",
                "stale_now",
                "assets_changed",
                "vpm_changed",
            ]
        );
        assert_eq!(next_deferred, Some(early));
        // Assets スタンプ取得が時間切れ等で None のときは、stale でなければ再走査しない。
        let fresh = state(false, true, Some(100), Some(200));
        assert!(!project_needs_scan(Some(&fresh), (None, Some(200))));
        assert!(project_needs_scan(Some(&fresh), (None, Some(201))));
    }

    fn at(root: &str, rest: &str) -> String {
        let sep = std::path::MAIN_SEPARATOR;
        format!("{root}{sep}{}", rest.replace('/', &sep.to_string()))
    }

    fn picked_paths(sources: &[Source]) -> Vec<String> {
        sources
            .iter()
            .map(|source| source.path.display().to_string())
            .collect()
    }

    #[test]
    fn index_files_find_their_file_rows() {
        let row = |variation: &str, filename: &str, id: Option<&str>, path: Option<&str>| {
            crate::db::PackageFileRow {
                booth_id: "1100".into(),
                variation: variation.into(),
                filename: filename.into(),
                downloadable_id: id.map(Into::into),
                local_path: path.map(Into::into),
            }
        };
        let sep = std::path::MAIN_SEPARATOR;
        let rows = [
            // 同じ名前を避けて改名して置いたファイル。
            row(
                "",
                "a.zip",
                Some("10"),
                Some(&format!("L{sep}1100{sep}a (1).zip")),
            ),
            row("", "b.zip", Some("20"), None),
            row("Airi", "same.zip", Some("30"), None),
            row("Plum", "same.zip", Some("31"), None),
            row("", "c.zip", Some("x"), None),
        ];
        let order = |path: &str| file_order(&rows, "1100", path);
        let by_path = order(&format!("L{sep}1100{sep}a (1).zip")).unwrap();
        assert_eq!(
            (by_path.filename.as_str(), by_path.downloadable),
            ("a.zip", Some(10))
        );
        let by_name = order(&format!("R{sep}1100{sep}b.zip")).unwrap();
        assert_eq!(by_name.downloadable, Some(20));
        // 2 つのバリエーションに同じ名前があれば決めない。
        assert!(order(&format!("R{sep}1100{sep}same.zip")).is_none());
        // 番号の読めないファイルは並びが分からない。
        assert_eq!(order(&format!("R{sep}c.zip")).unwrap().downloadable, None);
        // ほかの商品の行は見ない。
        assert!(file_order(&rows, "1200", &format!("R{sep}b.zip")).is_none());
    }

    #[test]
    fn sources_prefer_the_library_then_find_the_remote_copy() {
        let sep = std::path::MAIN_SEPARATOR;
        let lib = format!("{sep}lib");
        let remote = format!("{sep}remote");
        let candidates = Candidates {
            library: lib.clone(),
            remote: remote.clone(),
            recorded: vec![
                ("1100".into(), at(&lib, "1100/Outfit.zip")),
                ("1100".into(), at(&remote, "1100/Outfit.zip")),
                ("1100".into(), at(&remote, "1100/Extra.unitypackage")),
                ("1200".into(), at(&remote, "1200/Outfit.zip")),
                ("1300".into(), at(&lib, "1300/readme.txt")),
                ("1400".into(), format!("{sep}elsewhere{sep}a.zip")),
                // 記録が手元のまま、ファイルはもう無い。リモートに写してある。
                ("1500".into(), at(&lib, "1500/Hair.zip")),
            ],
            names: vec![
                ("1100".into(), "Outfit.zip".into()),
                ("1500".into(), "Hair.zip".into()),
                // 記録の場所はダウンロードフォルダのまま。リモートの商品フォルダにある。
                ("1600".into(), "Body.unitypackage".into()),
                // リモートの一番上に置かれたもの。
                ("1700".into(), "Gimmick.zip".into()),
                ("1800".into(), "Nowhere.zip".into()),
                ("1900".into(), "texture.png".into()),
                ("12000".into(), "..\\x.zip".into()),
            ],
        };
        let here = [
            at(&lib, "1100/Outfit.zip"),
            at(&remote, "1100/Outfit.zip"),
            at(&remote, "1100/Extra.unitypackage"),
            at(&remote, "1200/Outfit.zip"),
            at(&remote, "1500/Hair.zip"),
            at(&remote, "1600/Body.unitypackage"),
            at(&remote, "Gimmick.zip"),
        ];
        let picked = pick_sources(&candidates, |path| {
            if here.contains(&path.display().to_string()) {
                Presence::Here
            } else {
                Presence::Gone
            }
        });
        // 手元にある同じ名前のファイルはリモートから読まない。別の商品の同じ名前は別のファイル。
        assert_eq!(
            picked_paths(&picked.read),
            [
                at(&lib, "1100/Outfit.zip"),
                at(&remote, "1100/Extra.unitypackage"),
                at(&remote, "1200/Outfit.zip"),
                at(&remote, "1500/Hair.zip"),
                at(&remote, "1600/Body.unitypackage"),
                at(&remote, "Gimmick.zip"),
            ]
        );
        assert!(picked.keep.is_empty());
    }

    #[test]
    fn unreachable_remote_files_are_kept_but_not_read() {
        let sep = std::path::MAIN_SEPARATOR;
        let lib = format!("{sep}lib");
        let remote = format!("{sep}remote");
        let candidates = Candidates {
            library: lib.clone(),
            remote: remote.clone(),
            recorded: vec![("1100".into(), at(&lib, "1100/Outfit.zip"))],
            names: vec![
                ("1100".into(), "Outfit.zip".into()),
                ("1200".into(), "Hair.zip".into()),
            ],
        };
        let picked = pick_sources(&candidates, |path| {
            if path.display().to_string().starts_with(&remote) {
                Presence::Unknown
            } else {
                Presence::Gone
            }
        });
        assert!(picked.read.is_empty());
        assert_eq!(
            picked_paths(&picked.keep),
            [
                at(&remote, "1100/Outfit.zip"),
                at(&remote, "Outfit.zip"),
                at(&remote, "1200/Hair.zip"),
                at(&remote, "Hair.zip"),
            ]
        );
        // 届かないリモートのファイルは、1 件ずつ確かめない。
        assert_eq!(
            present(Path::new(&at(&remote, "1100/Outfit.zip")), &remote, false),
            Presence::Unknown
        );
    }

    /// 実際のライブラリで、索引に入るファイルを数える。`VRCLIBMAN_REAL_DB` に `library.sqlite` を渡す
    /// （読み取り専用で開き、一時ファイルへ写してから読む）。商品名やパスは出さない。
    #[test]
    #[ignore]
    fn real_library_sources() {
        let db = std::env::var("VRCLIBMAN_REAL_DB").expect("VRCLIBMAN_REAL_DB");
        let dir = tempfile::tempdir().unwrap();
        let copy = dir.path().join("copy.sqlite");
        let source =
            rusqlite::Connection::open_with_flags(&db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                .unwrap();
        source
            .execute("VACUUM INTO ?1", [copy.to_string_lossy().to_string()])
            .unwrap();
        let connection = rusqlite::Connection::open(&copy).unwrap();
        let candidates = candidates(&connection).unwrap();
        let remote_root = candidates.remote.trim().to_string();
        let reachable = !remote_root.is_empty()
            && crate::library_files::probe_path(
                Path::new(&remote_root),
                crate::library_files::PROBE_TIMEOUT,
            ) == crate::library_files::Probe::Present;
        let picked = pick_sources(&candidates, |path| present(path, &remote_root, reachable));
        let in_remote = picked
            .read
            .iter()
            .filter(|source| inside(&source.path.to_string_lossy(), &remote_root))
            .count();
        let products: std::collections::HashSet<&str> = picked
            .read
            .iter()
            .map(|source| source.booth_id.as_str())
            .collect();
        println!(
            "remote reachable={reachable} read={} (remote {in_remote}, products {}) keep={}",
            picked.read.len(),
            products.len(),
            picked.keep.len()
        );
        // リモートにあって読まないもの。理由ごとに数える。
        let picked_keys: std::collections::HashSet<String> = picked
            .read
            .iter()
            .map(|source| path_key(&source.path.to_string_lossy()))
            .collect();
        let registered: std::collections::HashSet<String> = candidates
            .names
            .iter()
            .map(|(booth, name)| format!("{booth}/{}", path_key(name)))
            .collect();
        let products: std::collections::HashSet<String> = candidates
            .names
            .iter()
            .map(|(booth, _)| booth.clone())
            .collect();
        let mut reasons: std::collections::BTreeMap<&str, usize> = Default::default();
        for entry in walkdir::WalkDir::new(&remote_root)
            .max_depth(3)
            .into_iter()
            .flatten()
        {
            let path = entry.path().to_string_lossy().to_string();
            if !entry.file_type().is_file() || !is_package_source(&path) {
                continue;
            }
            if picked_keys.contains(&path_key(&path)) {
                *reasons.entry("read").or_default() += 1;
                continue;
            }
            let parent = entry
                .path()
                .parent()
                .and_then(|p| p.file_name())
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default();
            let name = path_key(&entry.file_name().to_string_lossy());
            let reason = if picked.read.iter().any(|s| {
                s.booth_id == parent
                    && path_key(&s.path.to_string_lossy())
                        .ends_with(&format!("{}{name}", std::path::MAIN_SEPARATOR))
            }) {
                "same name read locally"
            } else if !crate::library_files::valid_booth_id(&parent) {
                "not in a product folder"
            } else if !products.contains(&parent) {
                "product has no file rows / excluded / unregistered"
            } else if !registered.contains(&format!("{parent}/{name}")) {
                "file name not in product_files"
            } else {
                "other"
            };
            *reasons.entry(reason).or_default() += 1;
        }
        println!("remote files: {reasons:?}");
    }

    /// 版と改変の見込みを、この PC のライブラリと ALCOM の全プロジェクトで数える。数だけを出し、
    /// 商品名・ID・パスは出さない。`VRCLIBMAN_REAL_DB` を指定して
    /// `cargo test --lib -- --ignored real_version_notes --nocapture` で動かす。索引は一時フォルダ
    /// （`VRCLIBMAN_REAL_INDEX_DIR` があればそこ）に作る。
    #[test]
    #[ignore]
    fn real_version_notes() {
        use crate::unity_index::{Verdict, VersionNote};
        use std::collections::{HashMap, HashSet};
        let db = std::env::var("VRCLIBMAN_REAL_DB").expect("VRCLIBMAN_REAL_DB");
        let dir = tempfile::tempdir().unwrap();
        let copy = dir.path().join("copy.sqlite");
        rusqlite::Connection::open_with_flags(&db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .unwrap()
            .execute("VACUUM INTO ?1", [copy.to_string_lossy().to_string()])
            .unwrap();
        let library = rusqlite::Connection::open(&copy).unwrap();
        let candidates = candidates(&library).unwrap();
        let remote_root = candidates.remote.trim().to_string();
        let reachable = !remote_root.is_empty()
            && crate::library_files::probe_path(
                Path::new(&remote_root),
                crate::library_files::PROBE_TIMEOUT,
            ) == crate::library_files::Probe::Present;
        let picked = pick_sources(&candidates, |path| present(path, &remote_root, reachable));
        let index_dir = std::env::var("VRCLIBMAN_REAL_INDEX_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|_| dir.path().to_path_buf());
        let mut index = store::open(&index_dir.join(store::FILE_NAME)).unwrap();
        let started = std::time::Instant::now();
        let (read, _) =
            store::refresh_counted(&mut index, &picked.read, &picked.keep, |_, _| {}, || false)
                .unwrap();
        println!(
            "indexed {} files (read {read}) in {:?}",
            picked.read.len(),
            started.elapsed()
        );
        let settings = std::path::PathBuf::from(std::env::var("LOCALAPPDATA").unwrap())
            .join("VRChatCreatorCompanion")
            .join("settings.json");
        let projects = crate::unity_projects::parse_user_projects(
            &std::fs::read_to_string(settings).unwrap_or_default(),
        );
        // 単体のファイルの zip ごとの（ファイル数、名前だけ当たった最大数、名前と大きさが当たった最大数）。
        let mut loose_diag: std::collections::BTreeMap<i64, (usize, usize, usize)> =
            Default::default();
        for (number, path) in projects.iter().enumerate() {
            let path = std::path::PathBuf::from(path);
            if !path.join("Assets").is_dir() {
                continue;
            }
            let manifest = std::fs::read_to_string(path.join("Packages").join("vpm-manifest.json"))
                .unwrap_or_default();
            let (_, packages) = crate::unity_projects::parse_vpm_manifest(&manifest);
            let vpm: Vec<(String, String)> =
                packages.into_iter().map(|p| (p.name, p.version)).collect();
            let id = format!("p{number}");
            let started = std::time::Instant::now();
            if store::scan_project(&mut index, &id, &path, &vpm).is_err() {
                println!("{id}: could not scan");
                continue;
            }
            let contents = store::project_contents(&index, &id).unwrap();
            let ids: Vec<String> = contents
                .products
                .iter()
                .map(|p| p.booth_id.clone())
                .collect();
            let rows = crate::db::package_file_rows(&library, &ids).unwrap();
            let (mut present, mut older, mut differs_one, mut differs_many, mut adjusted) =
                (0, 0, 0, 0, 0);
            let mut differ_files = Vec::new();
            let (mut loose_only, mut loose_partial) = (0, 0);
            let loose_packages = contents
                .products
                .iter()
                .flat_map(|p| p.packages.iter())
                .filter(|p| p.loose)
                .count();
            for product in &contents.products {
                if !matches!(product.verdict, Verdict::Installed | Verdict::Partial) {
                    continue;
                }
                present += 1;
                // 単体のファイルの zip だけで入っていると分かった商品と、その中で一部のもの。
                let by_package = product
                    .packages
                    .iter()
                    .filter(|p| matches!(p.verdict, Verdict::Installed | Verdict::Partial));
                if by_package.clone().all(|p| p.loose) {
                    loose_only += 1;
                    if product.verdict == Verdict::Partial {
                        loose_partial += 1;
                    }
                }
                let sizes: Vec<_> = product.packages.iter().map(|p| p.sizes.clone()).collect();
                let report = crate::unity_index::version_report(&sizes, |source| {
                    file_order(&rows, &product.booth_id, source)
                });
                match report.note {
                    Some(VersionNote::Older { .. }) => older += 1,
                    Some(VersionNote::Differs { files, versions }) => {
                        differ_files.push(files);
                        if versions >= 2 {
                            differs_many += 1;
                        } else {
                            differs_one += 1;
                        }
                    }
                    None => {}
                }
                adjusted += usize::from(report.adjusted > 0);
            }
            differ_files.sort_unstable();
            // どの種類のファイルが、手元のどの版とも大きさが違うか（`VRCLIBMAN_REAL_DIFF_EXT` があるとき）。
            if std::env::var("VRCLIBMAN_REAL_DIFF_EXT").is_ok() {
                let mut sizes: HashMap<Vec<u8>, (HashSet<i64>, String)> = HashMap::new();
                let mut statement = index
                    .prepare("SELECT guid, asset_size, ext FROM package_guids WHERE asset_size IS NOT NULL")
                    .unwrap();
                for (guid, size, ext) in statement
                    .query_map([], |r| {
                        Ok((
                            r.get::<_, Vec<u8>>(0)?,
                            r.get::<_, i64>(1)?,
                            r.get::<_, String>(2)?,
                        ))
                    })
                    .unwrap()
                    .flatten()
                {
                    let entry = sizes.entry(guid).or_insert_with(|| (HashSet::new(), ext));
                    entry.0.insert(size);
                }
                let scan = crate::unity_index::scan_metas(
                    &path.join("Assets"),
                    std::time::Instant::now() + crate::unity_index::PROJECT_TIMEOUT,
                    crate::unity_index::MAX_PROJECT_FILES,
                );
                let mut by_ext: std::collections::BTreeMap<String, (usize, usize)> =
                    Default::default();
                for (guid, asset) in &scan.found {
                    let Some((known, ext)) = sizes.get(guid.as_slice()) else {
                        continue;
                    };
                    let Some(on_disk) = scan.sizes.get(asset) else {
                        continue;
                    };
                    let entry = by_ext.entry(ext.clone()).or_default();
                    entry.0 += 1;
                    if !known.contains(&(*on_disk as i64)) {
                        entry.1 += 1;
                    }
                }
                let differing: Vec<String> = by_ext
                    .iter()
                    .filter(|(_, (_, differ))| *differ > 0)
                    .map(|(ext, (all, differ))| format!("{ext}:{differ}/{all}"))
                    .collect();
                println!("{id}: differ by type {differing:?}");
            }
            if std::env::var("VRCLIBMAN_REAL_LOOSE_DIAG").is_ok() {
                let mut files: HashMap<i64, Vec<(String, i64)>> = HashMap::new();
                let mut statement = index
                    .prepare("SELECT package_id, name, size FROM package_files")
                    .unwrap();
                for (package, name, size) in statement
                    .query_map([], |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, i64>(2)?,
                        ))
                    })
                    .unwrap()
                    .flatten()
                {
                    files.entry(package).or_default().push((name, size));
                }
                let scan = crate::unity_index::scan_metas(
                    &path.join("Assets"),
                    std::time::Instant::now() + crate::unity_index::PROJECT_TIMEOUT,
                    crate::unity_index::MAX_PROJECT_FILES,
                );
                let mut on_disk: HashMap<String, HashSet<i64>> = HashMap::new();
                for (file, size) in &scan.sizes {
                    on_disk
                        .entry(crate::unity_index::loose_key(&file.to_string_lossy()))
                        .or_default()
                        .insert(*size as i64);
                }
                for (package, list) in &files {
                    let name_hits = list.iter().filter(|(n, _)| on_disk.contains_key(n)).count();
                    let both = list
                        .iter()
                        .filter(|(n, s)| on_disk.get(n).is_some_and(|sizes| sizes.contains(s)))
                        .count();
                    // 名前は当たって大きさが当たらないとき、同じ商品が unitypackage で入っているか。
                    let booth: Option<String> = index
                        .query_row(
                            "SELECT booth_id FROM packages WHERE id = ?1",
                            [package],
                            |r| r.get(0),
                        )
                        .unwrap_or(None);
                    let same_product_installed = contents.products.iter().any(|p| {
                        Some(&p.booth_id) == booth.as_ref()
                            && p.packages
                                .iter()
                                .any(|k| !k.loose && k.verdict == Verdict::Installed)
                    });
                    if name_hits >= 5 && both == 0 {
                        println!(
                            "{id}: loose zip with {name_hits}/{} names but no sizes; same product installed by unitypackage={same_product_installed}",
                            list.len()
                        );
                    }
                    let entry = loose_diag.entry(*package).or_insert((list.len(), 0, 0));
                    entry.1 = entry.1.max(name_hits);
                    entry.2 = entry.2.max(both);
                }
            }
            println!(
                "{id}: complete={} scan={:?} present={present} older={older} differs(1 version)={differs_one} differs(2+)={differs_many} materials-changed={adjusted} differing files={differ_files:?} loose zips={loose_packages} found by name only={loose_only} (partial {loose_partial})",
                contents.complete,
                started.elapsed()
            );
        }
        for (files, names, both) in loose_diag.values() {
            println!("loose zip: files={files} best name hits={names} best name+size hits={both}");
        }
    }
}
