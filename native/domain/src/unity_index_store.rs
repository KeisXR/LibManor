//! 導入済みの判定の索引（`unity-index.sqlite`）。docs/unity-projects.md の段階 2。
//!
//! - `library.sqlite` とは別のファイルで、消しても作り直せる写し。データ移行に含めない。
//!   版が合わなければ消して作り直す（移行を書かない）。
//! - ライブラリの unitypackage（zip の中を含む）を 1 件ずつ読み、GUID を残す。読むのは専用のワーカー 1 本か、
//!   プロジェクトを調べるコマンドで、どちらも `PASS` のロックを取ってから行う。
//! - プロジェクトの GUID の集合は残さない。パッケージごとの一致数だけを残す。

use crate::unity_index::{
    self, Counts, Guid, MAX_PROJECT_FILES, PROJECT_TIMEOUT, PackageIndex, STABLE_EXTENSIONS,
    Verdict,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

pub const FILE_NAME: &str = "unity-index.sqlite";
/// 表の形を変えたら上げる。合わない索引は消して作り直す。
/// 2・3: 段階 3 の `project_found_refs` を足し、`guid_owners` を VPM パッケージの版ごとにした。
/// 4: `project_packages` にマテリアルなどの大きさの一致（`other_matched`・`other_same_size`）を足した。
/// 5: unitypackage の無い zip の単体のファイルを名前と大きさで照らす（`packages.loose`・`package_files`）。
/// 6: `project_scans` に調べたときの `Assets` 配下のスタンプと `vpm-manifest.json` のスタンプ（`assets_stamp`・`vpm_stamp`）を足した。
/// 7: 既存の ZIP 内の OBJ・EXR・HDR・MP4 も拾い直す。
pub const INDEX_VERSION: i64 = 8;
/// 共有のファイルの大きさを確かめる時間の上限。
const STAT_TIMEOUT: Duration = Duration::from_secs(2);
/// `Assets` 配下の変更検知（ファイルは開かずディレクトリ列挙だけ）の上限。
const STAMP_TIMEOUT: Duration = Duration::from_secs(5);

/// 索引を書く仕事は一度に 1 つ（ワーカーとコマンドが同じ索引を書く）。
pub static PASS: Mutex<()> = Mutex::new(());

const TABLES: &str = "
CREATE TABLE IF NOT EXISTS inspection_sources (
    source TEXT PRIMARY KEY,
    stamp TEXT NOT NULL,
    rules TEXT NOT NULL,
    checked INTEGER NOT NULL,
    state TEXT NOT NULL,
    total INTEGER NOT NULL,
    attention INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS inspection_items (
    source TEXT NOT NULL REFERENCES inspection_sources(source) ON DELETE CASCADE,
    previous INTEGER NOT NULL,
    ordinal INTEGER NOT NULL,
    digest TEXT NOT NULL,
    size INTEGER NOT NULL,
    body BLOB NOT NULL,
    signature BLOB NOT NULL,
    PRIMARY KEY (source, previous, ordinal)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS inspection_digest ON inspection_items(digest);
CREATE INDEX IF NOT EXISTS inspection_size ON inspection_items(size);
CREATE TABLE IF NOT EXISTS packages (
    id INTEGER PRIMARY KEY,
    source_path TEXT NOT NULL,
    entry TEXT NOT NULL,
    size INTEGER NOT NULL,
    modified INTEGER NOT NULL,
    booth_id TEXT,
    file_count INTEGER NOT NULL,
    complete INTEGER NOT NULL,
    failed INTEGER NOT NULL DEFAULT 0,
    loose INTEGER NOT NULL DEFAULT 0,
    UNIQUE (source_path, entry)
);
CREATE TABLE IF NOT EXISTS package_files (
    package_id INTEGER NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    size INTEGER NOT NULL,
    PRIMARY KEY (package_id, name, size)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS package_guids (
    guid BLOB NOT NULL,
    package_id INTEGER NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
    asset_size INTEGER,
    ext TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (guid, package_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS package_guids_by_package ON package_guids(package_id);
CREATE TABLE IF NOT EXISTS package_refs (
    package_id INTEGER NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
    guid BLOB NOT NULL,
    PRIMARY KEY (package_id, guid)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS project_packages (
    project_id TEXT NOT NULL,
    package_id INTEGER NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
    unique_total INTEGER NOT NULL,
    unique_matched INTEGER NOT NULL,
    vpm_owned INTEGER NOT NULL,
    vpm_owner TEXT,
    matched INTEGER NOT NULL,
    stable_matched INTEGER NOT NULL,
    stable_same_size INTEGER NOT NULL,
    other_matched INTEGER NOT NULL,
    other_same_size INTEGER NOT NULL,
    PRIMARY KEY (project_id, package_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS project_scans (
    project_id TEXT PRIMARY KEY,
    scanned_at INTEGER NOT NULL,
    complete INTEGER NOT NULL,
    stale INTEGER NOT NULL DEFAULT 0,
    meta_files INTEGER NOT NULL,
    assets_stamp INTEGER,
    vpm_stamp INTEGER
);
CREATE TABLE IF NOT EXISTS guid_owners (
    guid BLOB NOT NULL,
    package_name TEXT NOT NULL,
    version TEXT NOT NULL,
    PRIMARY KEY (guid, package_name, version)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS vpm_scans (
    package_name TEXT NOT NULL,
    version TEXT NOT NULL,
    display_name TEXT,
    PRIMARY KEY (package_name, version)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS project_found_refs (
    project_id TEXT NOT NULL,
    package_id INTEGER NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
    guid BLOB NOT NULL,
    PRIMARY KEY (project_id, package_id, guid)
) WITHOUT ROWID;
";

fn sql<T>(result: rusqlite::Result<T>) -> Result<T, String> {
    result.map_err(|err| format!("Unity の索引を読み書きできません: {err}"))
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or(0)
}

fn prepare(connection: &Connection) -> Result<(), String> {
    sql(connection.execute_batch("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;"))?;
    // 読むだけの呼び出し（プレビューの行など）でも開くので、表と版がそろっていれば何も書かない。
    // 調べている最中の索引に、開くたびに書き込みのロックを取りに行かないため。
    let version: i64 = sql(connection.query_row("PRAGMA user_version", [], |row| row.get(0)))?;
    if version == INDEX_VERSION {
        return Ok(());
    }
    sql(connection.execute_batch(TABLES))?;
    sql(connection.execute_batch(&format!("PRAGMA user_version = {INDEX_VERSION};")))
}

/// 索引を開く。版が合わない・壊れているときは消して作り直す。
pub fn open(path: &Path) -> Result<Connection, String> {
    let usable = {
        let connection = sql(Connection::open(path))?;
        // 先読みと前面の読み出しが重なる。ロック待ちや一時的な I/O エラーで消さない。
        let version: i64 = match connection.query_row("PRAGMA user_version", [], |row| row.get(0)) {
            Ok(version) => version,
            Err(e)
                if matches!(
                    e.sqlite_error_code(),
                    Some(rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase)
                ) =>
            {
                -1
            }
            Err(e) => return sql(Err(e)),
        };
        // v7 からの変更は独立した検査用の表の追加だけ。GUID 索引・照合結果を残す。
        (version == INDEX_VERSION || version == 7 || version == 0).then_some(connection)
    };
    let connection = match usable {
        Some(connection) => connection,
        None => {
            let _ = std::fs::remove_file(path);
            sql(Connection::open(path))?
        }
    };
    prepare(&connection)?;
    Ok(connection)
}

#[cfg(feature = "test-support")]
pub fn open_memory() -> Connection {
    let connection = Connection::open_in_memory().unwrap();
    prepare(&connection).unwrap();
    connection
}

/// 索引にするライブラリのファイル 1 つ。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Source {
    pub booth_id: String,
    pub path: PathBuf,
}

/// 大きさと更新日時（秒）。届かない共有では `None`。
fn stat(path: &Path) -> Option<(i64, i64)> {
    let owned = path.to_path_buf();
    crate::library_files::wait_for(STAT_TIMEOUT, move || {
        let meta = std::fs::metadata(&owned).ok()?;
        let modified = meta
            .modified()
            .ok()?
            .duration_since(SystemTime::UNIX_EPOCH)
            .ok()?
            .as_secs() as i64;
        Some((meta.len() as i64, modified))
    })
    .flatten()
}

fn fnv1a_update(mut hash: u64, bytes: &[u8]) -> u64 {
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn file_stamp(path: &Path) -> Option<i64> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta
        .modified()
        .ok()?
        .duration_since(SystemTime::UNIX_EPOCH)
        .ok()?;
    let mut hash: u64 = 0xcbf29ce484222325;
    hash = fnv1a_update(hash, &meta.len().to_le_bytes());
    hash = fnv1a_update(hash, &modified.as_secs().to_le_bytes());
    hash = fnv1a_update(hash, &modified.subsec_nanos().to_le_bytes());
    Some(hash as i64)
}

/// `Assets` 配下の全ファイル（`.meta` を含む）とサブフォルダの相対パス・大きさ・更新日時（ナノ秒）から、
/// 列挙順に依存しないスタンプを作る。ファイルは開かないため、ネストしたフォルダ配下の追加・削除・
/// 書き換えを高速に検知できる。読めないフォルダや上限・時間切れがあれば `None`。
fn assets_tree_stamp(assets_root: &Path, deadline: Instant, limit: usize) -> Option<i64> {
    if !assets_root.is_dir() {
        return None;
    }
    let mut xor: u64 = 0;
    let mut sum: u64 = 0;
    let mut count: u64 = 0;
    for entry in walkdir::WalkDir::new(assets_root)
        .follow_links(false)
        .into_iter()
    {
        if Instant::now() >= deadline {
            return None;
        }
        let Ok(entry) = entry else {
            return None;
        };
        if entry.depth() == 0 {
            continue;
        }
        let file_type = entry.file_type();
        if !file_type.is_file() && !file_type.is_dir() {
            continue;
        }
        count += 1;
        if count as usize > limit {
            return None;
        }
        let rel = entry
            .path()
            .strip_prefix(assets_root)
            .unwrap_or(entry.path());
        let mut hash: u64 = 0xcbf29ce484222325;
        hash = fnv1a_update(hash, &[u8::from(file_type.is_dir())]);
        for part in rel.components() {
            hash = fnv1a_update(hash, part.as_os_str().to_string_lossy().as_bytes());
            hash = fnv1a_update(hash, &[0]);
        }
        if file_type.is_file() {
            let Ok(meta) = entry.metadata() else {
                return None;
            };
            hash = fnv1a_update(hash, &meta.len().to_le_bytes());
            if let Ok(modified) = meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(SystemTime::UNIX_EPOCH).ok())
                .ok_or(())
            {
                hash = fnv1a_update(hash, &modified.as_secs().to_le_bytes());
                hash = fnv1a_update(hash, &modified.subsec_nanos().to_le_bytes());
            }
        }
        xor ^= hash;
        sum = sum.wrapping_add(hash);
    }
    let mut combined: u64 = 0xcbf29ce484222325;
    combined = fnv1a_update(combined, &count.to_le_bytes());
    combined = fnv1a_update(combined, &xor.to_le_bytes());
    combined = fnv1a_update(combined, &sum.to_le_bytes());
    Some(combined as i64)
}

/// プロジェクトの変更を検知するためのスタンプ（`Assets` 配下のツリーと `Packages/vpm-manifest.json`）。
/// 切れた共有や巨大なフォルダで待たないよう `STAMP_TIMEOUT` で打ち切る。
pub fn project_stamps(project_path: &Path) -> (Option<i64>, Option<i64>) {
    let root = project_path.to_path_buf();
    crate::library_files::wait_for(STAMP_TIMEOUT, move || {
        let deadline = Instant::now() + STAMP_TIMEOUT;
        let assets = assets_tree_stamp(&root.join("Assets"), deadline, MAX_PROJECT_FILES * 2);
        let vpm = file_stamp(&root.join("Packages").join("vpm-manifest.json"));
        (assets, vpm)
    })
    .unwrap_or((None, None))
}

/// 調べた結果の要約。バックグラウンド照合で「調べ直す必要があるか」を判定するのに使う。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProjectScanState {
    pub scanned_at: i64,
    pub complete: bool,
    pub stale: bool,
    pub assets_stamp: Option<i64>,
    pub vpm_stamp: Option<i64>,
}

/// 前に調べたプロジェクトの状態をすべて読む。
pub fn scan_states(connection: &Connection) -> Result<HashMap<String, ProjectScanState>, String> {
    let mut statement = sql(connection.prepare(
        "SELECT project_id, scanned_at, complete, stale, assets_stamp, vpm_stamp FROM project_scans",
    ))?;
    let rows = sql(statement.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            ProjectScanState {
                scanned_at: row.get(1)?,
                complete: row.get::<_, i64>(2)? != 0,
                stale: row.get::<_, i64>(3)? != 0,
                assets_stamp: row.get(4)?,
                vpm_stamp: row.get(5)?,
            },
        ))
    }))?;
    let mut states = HashMap::new();
    for row in rows {
        let (id, state) = sql(row)?;
        states.insert(id, state);
    }
    Ok(states)
}

/// プロジェクト 1 件の調査状態を読む。
pub fn project_scan_state(
    connection: &Connection,
    project_id: &str,
) -> Result<Option<ProjectScanState>, String> {
    sql(connection
        .query_row(
            "SELECT scanned_at, complete, stale, assets_stamp, vpm_stamp
             FROM project_scans WHERE project_id = ?1",
            params![project_id],
            |row| {
                Ok(ProjectScanState {
                    scanned_at: row.get(0)?,
                    complete: row.get::<_, i64>(1)? != 0,
                    stale: row.get::<_, i64>(2)? != 0,
                    assets_stamp: row.get(3)?,
                    vpm_stamp: row.get(4)?,
                })
            },
        )
        .optional())
}

fn path_text(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

/// 読み直しが要るファイル。大きさか更新日時が変わったもの、まだ読んでいないもの。
pub fn pending_sources(
    connection: &Connection,
    sources: &[Source],
) -> Result<Vec<(Source, i64, i64)>, String> {
    let mut statement =
        sql(connection
            .prepare("SELECT size, modified FROM packages WHERE source_path = ?1 LIMIT 1"))?;
    let mut pending = Vec::new();
    for source in sources {
        let Some((size, modified)) = stat(&source.path) else {
            continue;
        };
        let known: Option<(i64, i64)> = sql(statement
            .query_row(params![path_text(&source.path)], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .optional())?;
        if known != Some((size, modified)) {
            pending.push((source.clone(), size, modified));
        }
    }
    Ok(pending)
}

/// 読んだ結果を書く。同じファイルの前の行は消して入れ直す。
pub fn store_source(
    connection: &mut Connection,
    source: &Source,
    size: i64,
    modified: i64,
    read: Result<Vec<unity_index::ReadPackage>, String>,
    loose: &[unity_index::LooseFile],
) -> Result<(), String> {
    let tx = sql(connection.transaction())?;
    let path = path_text(&source.path);
    sql(tx.execute("DELETE FROM packages WHERE source_path = ?1", params![path]))?;
    let packages = match read {
        Ok(packages) if !packages.is_empty() => packages,
        // unitypackage の無い zip の単体のファイル（png・fbx など）。名前と大きさを残し、ファイル数を付ける。
        Ok(_) if !loose.is_empty() => {
            sql(tx.execute(
                "INSERT INTO packages (source_path, entry, size, modified, booth_id, file_count, complete, failed, loose)
                 VALUES (?1, '', ?2, ?3, ?4, ?5, 1, 0, 1)",
                params![path, size, modified, source.booth_id, loose.len() as i64],
            ))?;
            let id = tx.last_insert_rowid();
            {
                let mut insert = sql(tx.prepare(
                    "INSERT OR IGNORE INTO package_files (package_id, name, size) VALUES (?1, ?2, ?3)",
                ))?;
                for file in loose {
                    sql(insert.execute(params![id, file.name, file.size as i64]))?;
                }
            }
            return sql(tx.commit());
        }
        // zip に unitypackage が無い、または読めない。読み直さないよう、印だけ残す。
        other => {
            sql(tx.execute(
                "INSERT INTO packages (source_path, entry, size, modified, booth_id, file_count, complete, failed)
                 VALUES (?1, '', ?2, ?3, ?4, 0, 1, ?5)",
                params![path, size, modified, source.booth_id, i64::from(other.is_err())],
            ))?;
            return sql(tx.commit());
        }
    };
    for package in packages {
        let (index, failed) = match package.index {
            Ok(index) => (index, false),
            Err(_) => (PackageIndex::default(), true),
        };
        sql(tx.execute(
            "INSERT INTO packages (source_path, entry, size, modified, booth_id, file_count, complete, failed)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                path,
                package.entry,
                size,
                modified,
                source.booth_id,
                index.file_count() as i64,
                i64::from(index.complete && !failed),
                i64::from(failed)
            ],
        ))?;
        let id = tx.last_insert_rowid();
        {
            let mut insert = sql(tx.prepare(
                "INSERT OR IGNORE INTO package_guids (guid, package_id, asset_size, ext) VALUES (?1, ?2, ?3, ?4)",
            ))?;
            for asset in &index.assets {
                sql(insert.execute(params![
                    asset.guid.as_slice(),
                    id,
                    asset.size.map(|size| size as i64),
                    asset.ext
                ]))?;
            }
            let mut refs = sql(
                tx.prepare("INSERT OR IGNORE INTO package_refs (package_id, guid) VALUES (?1, ?2)")
            )?;
            for guid in &index.refs {
                sql(refs.execute(params![id, guid.as_slice()]))?;
            }
        }
    }
    sql(tx.commit())
}

/// ライブラリの登録から消えたファイルの行を消す。`sources` にあるファイルは、届かなくても残す。
pub fn forget_missing(connection: &Connection, sources: &[Source]) -> Result<usize, String> {
    let keep: HashSet<String> = sources
        .iter()
        .map(|source| path_text(&source.path))
        .collect();
    let mut statement = sql(connection.prepare("SELECT DISTINCT source_path FROM packages"))?;
    let known: Vec<String> =
        sql(sql(statement.query_map([], |row| row.get(0)))?.collect::<Result<Vec<_>, _>>())?;
    let mut removed = 0;
    for path in known.into_iter().filter(|path| !keep.contains(path)) {
        removed +=
            sql(connection.execute("DELETE FROM packages WHERE source_path = ?1", params![path]))?;
    }
    Ok(removed)
}

/// 索引が変わったら、前に調べた結果は古いとする。VPM パッケージの持ち主（`guid_owners`）は
/// パッケージの GUID をすべて覚えているので、覚え直さない。
pub fn mark_index_changed(connection: &Connection) -> Result<(), String> {
    sql(connection.execute_batch("UPDATE project_scans SET stale = 1;"))
}

/// 読み直しが要るファイルを順に読み、索引を新しくする。読んだ数を返す。
/// `sources` はライブラリに登録されているファイルのすべて。届かないファイル（切れた共有）は読まず、
/// 索引からも消さない。索引から消すのは、`sources` に無くなったファイルだけ。
/// `progress` は（読んだ数、全体）で呼ぶ。`stop` が真になったら止める（読んでいる途中のファイルも
/// 途中でやめ、そのファイルは何も書かずに次の機会に読み直す）。
#[cfg(feature = "test-support")]
pub fn refresh(
    connection: &mut Connection,
    sources: &[Source],
    progress: impl FnMut(usize, usize),
    stop: impl Fn() -> bool,
) -> Result<usize, String> {
    refresh_counted(connection, sources, &[], progress, stop).map(|(read, _)| read)
}

/// `refresh` と同じで、（読んだ数、消したファイルの行の数）を返す。どちらかが 0 でなければ索引が変わった。
/// `keep` は、いま届かないので読まないが、索引から消さないファイル（切れた共有の上のもの）。
pub fn refresh_counted(
    connection: &mut Connection,
    sources: &[Source],
    keep: &[Source],
    mut progress: impl FnMut(usize, usize),
    stop: impl Fn() -> bool,
) -> Result<(usize, usize), String> {
    let pending = pending_sources(connection, sources)?;
    let total = pending.len();
    let mut read = 0;
    for (source, size, modified) in pending {
        if stop() {
            break;
        }
        progress(read, total);
        // 上限はファイル 1 つごと（zip の中のパッケージすべてで共有）。上限で打ち切ったものは「一部だけ」と
        // して残すので、ファイルが変わるまで読み直さない。止められたときだけ何も書かない。
        let Some(result) = unity_index::read_source(&source.path, &stop) else {
            break;
        };
        // unitypackage が 1 つも無い zip だけ、単体のファイルの目次を読む。
        let loose = match &result {
            Ok(packages) if packages.is_empty() && crate::scan::is_archive(&source.path) => {
                unity_index::loose_files(&source.path).unwrap_or_default()
            }
            _ => Vec::new(),
        };
        store_source(connection, &source, size, modified, result, &loose)?;
        read += 1;
    }
    let kept: Vec<Source> = sources.iter().chain(keep).cloned().collect();
    let removed = forget_missing(connection, &kept)?;
    if read > 0 || removed > 0 {
        mark_index_changed(connection)?;
    }
    Ok((read, removed))
}

/// VPM パッケージの名前として歩いてよい形（`jp.lilxyzw.liltoon` など）。
pub fn vpm_folder_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 214
        && !name.starts_with('.')
        && !name.contains("..")
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_'))
}

struct IndexedGuid {
    package_id: i64,
    size: Option<i64>,
    ext: String,
}

/// プロジェクトを調べ、パッケージごとの一致数を残す。
pub fn scan_project(
    connection: &mut Connection,
    project_id: &str,
    project_path: &Path,
    vpm_packages: &[(String, String)],
) -> Result<(), String> {
    scan_project_until(connection, project_id, project_path, vpm_packages, || false)
}

pub fn scan_project_until(
    connection: &mut Connection,
    project_id: &str,
    project_path: &Path,
    vpm_packages: &[(String, String)],
    stop: impl Fn() -> bool,
) -> Result<(), String> {
    // 索引を読む。
    let mut guids: HashMap<Guid, Vec<IndexedGuid>> = HashMap::new();
    let mut package_booth: HashMap<i64, Option<String>> = HashMap::new();
    {
        let mut statement =
            sql(connection.prepare("SELECT id, booth_id FROM packages WHERE failed = 0"))?;
        let rows = sql(statement.query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, Option<String>>(1)?))
        }))?;
        for row in rows {
            let (id, booth) = sql(row)?;
            package_booth.insert(id, booth);
        }
        let mut statement =
            sql(connection.prepare("SELECT guid, package_id, asset_size, ext FROM package_guids"))?;
        let rows = sql(statement.query_map([], |row| {
            Ok((
                row.get::<_, Vec<u8>>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, Option<i64>>(2)?,
                row.get::<_, String>(3)?,
            ))
        }))?;
        for row in rows {
            let (guid, package_id, size, ext) = sql(row)?;
            let Ok(guid) = <Guid>::try_from(guid.as_slice()) else {
                continue;
            };
            if package_booth.contains_key(&package_id) {
                guids.entry(guid).or_default().push(IndexedGuid {
                    package_id,
                    size,
                    ext,
                });
            }
        }
    }

    // 単体のファイル（unitypackage の無い zip）の名前と大きさ。
    let mut loose: HashMap<(String, i64), Vec<i64>> = HashMap::new();
    {
        let mut statement =
            sql(connection.prepare("SELECT package_id, name, size FROM package_files"))?;
        let rows = sql(statement.query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
            ))
        }))?;
        for row in rows {
            let (package_id, name, size) = sql(row)?;
            if package_booth.contains_key(&package_id) {
                loose.entry((name, size)).or_default().push(package_id);
            }
        }
    }

    // VPM パッケージは名前と版ごとに 1 回だけ歩き、その GUID をすべて覚える（1 プロジェクトで数千件）。
    // 索引にある GUID だけを覚えると、ライブラリにファイルが増えるたびに歩き直しになるため。
    for (name, version) in vpm_packages {
        let done: bool = sql(connection
            .query_row(
                "SELECT 1 FROM vpm_scans WHERE package_name = ?1 AND version = ?2",
                params![name, version],
                |_| Ok(()),
            )
            .optional())?
        .is_some();
        // 名前は vpm-manifest.json から来る。フォルダ名として安全な形だけを歩く
        // （区切り・`..`・ドライブ名の `C:` などで Packages の外へ出ない）。
        if done || !vpm_folder_name(name) {
            continue;
        }
        let folder = project_path.join("Packages").join(name);
        if !folder.is_dir() {
            continue;
        }
        let scan = unity_index::scan_metas_until(
            &folder,
            Instant::now() + PROJECT_TIMEOUT,
            MAX_PROJECT_FILES,
            &stop,
        )?;
        let display = std::fs::read_to_string(folder.join("package.json"))
            .ok()
            .and_then(|json| serde_json::from_str::<serde_json::Value>(&json).ok())
            .and_then(|value| {
                value
                    .get("displayName")
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
            });
        // 持ち主は版ごとに覚える。版が変わるとファイルが増えたり無くなったりするので、古い版で覚えた
        // GUID を新しい版の持ち主にしないため。歩き終えた版は、その版の行を入れ直す。
        let tx = sql(connection.transaction())?;
        if scan.complete {
            sql(tx.execute(
                "DELETE FROM guid_owners WHERE package_name = ?1 AND version = ?2",
                params![name, version],
            ))?;
        }
        {
            let mut insert = sql(tx.prepare(
                "INSERT OR IGNORE INTO guid_owners (guid, package_name, version) VALUES (?1, ?2, ?3)",
            ))?;
            for guid in scan.found.keys() {
                sql(insert.execute(params![guid.as_slice(), name, version]))?;
            }
        }
        if scan.complete {
            sql(tx.execute(
                "INSERT OR REPLACE INTO vpm_scans (package_name, version, display_name) VALUES (?1, ?2, ?3)",
                params![name, version, display],
            ))?;
        }
        sql(tx.commit())?;
    }
    // 持ち主として使うのは、このプロジェクトに入っている VPM パッケージだけ。ほかのプロジェクトで覚えた
    // パッケージを持ち主にすると、そのパッケージの無いプロジェクトでも同梱版として判定から外れ、
    // 固有のファイルからも外れるため（VPM 版が Packages に無ければ、取り込んだものは Assets にある）。
    // 版も、このプロジェクトに入っているものだけ。
    let present: HashSet<(&str, &str)> = vpm_packages
        .iter()
        .map(|(name, version)| (name.as_str(), version.as_str()))
        .collect();
    let owners: HashMap<Guid, String> = {
        let mut statement =
            sql(connection.prepare("SELECT guid, package_name, version FROM guid_owners"))?;
        let rows = sql(statement.query_map([], |row| {
            Ok((
                row.get::<_, Vec<u8>>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        }))?;
        let mut map = HashMap::new();
        for row in rows {
            let (guid, name, version) = sql(row)?;
            // 使うのは、ライブラリのパッケージにある GUID の分だけ。
            if let Ok(guid) = <Guid>::try_from(guid.as_slice())
                && guids.contains_key(&guid)
                && present.contains(&(name.as_str(), version.as_str()))
            {
                map.insert(guid, name);
            }
        }
        map
    };
    // 段階 3: パッケージの外への参照。
    let refs: HashMap<i64, Vec<Guid>> = {
        let mut statement = sql(connection.prepare("SELECT package_id, guid FROM package_refs"))?;
        let rows = sql(statement.query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, Vec<u8>>(1)?))
        }))?;
        let mut map: HashMap<i64, Vec<Guid>> = HashMap::new();
        for row in rows {
            let (package_id, guid) = sql(row)?;
            if let Ok(guid) = <Guid>::try_from(guid.as_slice())
                && package_booth.contains_key(&package_id)
            {
                map.entry(package_id).or_default().push(guid);
            }
        }
        map
    };

    // 歩く前にスタンプを取っておく。歩いている最中にプロジェクトが変わったとき、次の確認で拾えるようにするため。
    let (assets_stamp, vpm_stamp) = project_stamps(project_path);

    // プロジェクトの Assets を歩く。
    let scan = unity_index::scan_metas_until(
        &project_path.join("Assets"),
        Instant::now() + PROJECT_TIMEOUT,
        MAX_PROJECT_FILES,
        &stop,
    )?;

    #[derive(Default)]
    struct Tally {
        unique: usize,
        unique_matched: usize,
        matched: usize,
        stable_matched: usize,
        stable_same_size: usize,
        other_matched: usize,
        other_same_size: usize,
        owners: HashMap<String, usize>,
    }
    let mut tallies: HashMap<i64, Tally> = package_booth
        .keys()
        .map(|id| (*id, Tally::default()))
        .collect();
    for (guid, holders) in &guids {
        let booths: HashSet<&Option<String>> = holders
            .iter()
            .map(|holder| &package_booth[&holder.package_id])
            .collect();
        let owner = owners.get(guid);
        // VPM パッケージが持っているファイル（商品に少しだけ同梱されたシェーダーなど）は、
        // VPM 版を入れたプロジェクトでは Assets に無いので、固有のファイルに数えない。
        let unique = booths.len() == 1 && owner.is_none();
        let found = scan.found.get(guid);
        for holder in holders.iter().filter(|holder| holder.size.is_some()) {
            let tally = tallies.entry(holder.package_id).or_default();
            if let Some(owner) = owner {
                *tally.owners.entry(owner.clone()).or_default() += 1;
            }
            if unique {
                tally.unique += 1;
            }
            let Some(path) = found else { continue };
            tally.matched += 1;
            if unique {
                tally.unique_matched += 1;
            }
            // 大きさは歩いたときのもの。Windows ではファイルを開き直さない。
            let same = scan
                .sizes
                .get(path)
                .is_some_and(|size| Some(*size as i64) == holder.size);
            if STABLE_EXTENSIONS.contains(&holder.ext.as_str()) {
                tally.stable_matched += 1;
                tally.stable_same_size += usize::from(same);
            } else {
                tally.other_matched += 1;
                tally.other_same_size += usize::from(same);
            }
        }
    }

    // 単体のファイルは、Assets のファイルの名前（フォルダを外して小文字）と大きさで照らす。利用者が置いた
    // ファイルには新しい GUID が付くため。固有かどうかは GUID と同じく、ほかの商品に同じ名前と大きさの
    // ファイルが無いか。フォルダは見ない（置く場所は利用者が決める）。
    if !loose.is_empty() {
        let on_disk: HashSet<(String, i64)> = scan
            .sizes
            .iter()
            .map(|(path, size)| {
                (
                    unity_index::loose_key(&path.to_string_lossy()),
                    *size as i64,
                )
            })
            .collect();
        for (key, holders) in &loose {
            let booths: HashSet<&Option<String>> = holders
                .iter()
                .map(|package_id| &package_booth[package_id])
                .collect();
            let unique = booths.len() == 1;
            let found = on_disk.contains(key);
            for package_id in holders {
                let tally = tallies.entry(*package_id).or_default();
                if unique {
                    tally.unique += 1;
                }
                if found {
                    tally.matched += 1;
                    if unique {
                        tally.unique_matched += 1;
                    }
                }
            }
        }
    }

    // 段階 3: パッケージの外への参照のうち、このプロジェクトの Assets に**あった**ものを残す。無かったものは
    // `package_refs` からこれを引けば分かる。あったものは少なく（Assets に取り込んだほかの商品を指すときだけ）、
    // 無かったものを残すと、パッケージの数 × 参照の数 × プロジェクトの数の行になるため。
    // 持ち主は見せるときに引く（`package_needs`）。あとで別のプロジェクトを調べて持ち主が分かったときも、
    // 調べ直さずに言える。
    let found_refs: Vec<(i64, &Guid)> = refs
        .iter()
        .flat_map(|(package_id, guids)| guids.iter().map(move |guid| (*package_id, guid)))
        .filter(|(_, guid)| scan.found.contains_key(*guid))
        .collect();

    if stop() {
        return Err("プロジェクトの照合を中断しました。".into());
    }
    let tx = sql(connection.transaction())?;
    sql(tx.execute(
        "DELETE FROM project_packages WHERE project_id = ?1",
        params![project_id],
    ))?;
    sql(tx.execute(
        "DELETE FROM project_found_refs WHERE project_id = ?1",
        params![project_id],
    ))?;
    {
        let mut insert = sql(tx.prepare(
            "INSERT OR IGNORE INTO project_found_refs (project_id, package_id, guid) VALUES (?1, ?2, ?3)",
        ))?;
        for (package_id, guid) in &found_refs {
            sql(insert.execute(params![project_id, package_id, guid.as_slice()]))?;
        }
    }
    {
        let mut insert = sql(tx.prepare(
            "INSERT INTO project_packages (project_id, package_id, unique_total, unique_matched, vpm_owned, vpm_owner,
             matched, stable_matched, stable_same_size, other_matched, other_same_size)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        ))?;
        for (package_id, tally) in &tallies {
            let owner = tally
                .owners
                .iter()
                .max_by_key(|(name, count)| (**count, std::cmp::Reverse((*name).clone())));
            sql(insert.execute(params![
                project_id,
                package_id,
                tally.unique as i64,
                tally.unique_matched as i64,
                owner.map(|(_, count)| *count as i64).unwrap_or(0),
                owner.map(|(name, _)| name.clone()),
                tally.matched as i64,
                tally.stable_matched as i64,
                tally.stable_same_size as i64,
                tally.other_matched as i64,
                tally.other_same_size as i64
            ]))?;
        }
    }
    sql(tx.execute(
        "INSERT OR REPLACE INTO project_scans (project_id, scanned_at, complete, stale, meta_files, assets_stamp, vpm_stamp)
         VALUES (?1, ?2, ?3, 0, ?4, ?5, ?6)",
        params![
            project_id,
            now_secs(),
            i64::from(scan.complete),
            scan.files as i64,
            assets_stamp,
            vpm_stamp
        ],
    ))?;
    sql(tx.commit())
}

/// 調べた結果の、パッケージ 1 つ。
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageInstall {
    /// zip の中のパスか、単体のファイル名。
    pub name: String,
    pub source_path: String,
    pub verdict: Verdict,
    pub unique_total: usize,
    pub unique_matched: usize,
    /// 共有分も含めた一致数。少数の一致だけで導入済みとは言えないが、未導入の推薦からは外す。
    #[serde(skip)]
    pub matched: usize,
    /// 同梱版のとき、その持ち主の VPM パッケージ。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundled_with: Option<String>,
    /// 同じ商品の導入済みのパッケージが 2 つ以上あるとき、大きさがいちばん合うもの（入っている版の見込み）。
    pub closest: bool,
    /// unitypackage の無い zip の単体のファイルを、名前と大きさで照らした。
    pub loose: bool,
    /// 版と改変の見込みの材料（`unity_index::version_report`）。画面には出さない。
    #[serde(skip)]
    pub sizes: unity_index::PackageSizes,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductInstall {
    pub booth_id: String,
    pub verdict: Verdict,
    pub packages: Vec<PackageInstall>,
}

impl ProductInstall {
    /// 別の対応版だけを取り込んだ場合も、商品単位で未導入とは案内しない。
    pub fn missing_candidate(&self) -> bool {
        self.verdict == Verdict::Missing
            && self.packages.iter().all(|package| {
                package.verdict == Verdict::Bundled
                    || (package.verdict == Verdict::Missing && package.matched == 0)
            })
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectContents {
    /// 調べた日時（UNIX 秒）。まだ調べていなければ `None`。
    pub scanned_at: Option<i64>,
    /// `.meta` を最後まで歩けた。途中までのときは「入っていない」と言わない。
    pub complete: bool,
    /// 調べたあとに索引が変わった・Unity に渡した。
    pub stale: bool,
    pub products: Vec<ProductInstall>,
}

/// この結果から「入っていない」と言えるか。調べていない・古い・途中までしか歩けなかったときは言えない。
pub fn absence_known(contents: &ProjectContents) -> bool {
    contents.scanned_at.is_some() && contents.complete && !contents.stale
}

fn file_label(source_path: &str, entry: &str) -> String {
    let text = if entry.is_empty() { source_path } else { entry };
    text.rsplit(['/', '\\']).next().unwrap_or(text).to_string()
}

/// 前に調べた結果を読む。調べ直しはしない。
pub fn project_contents(
    connection: &Connection,
    project_id: &str,
) -> Result<ProjectContents, String> {
    let scan: Option<(i64, bool, bool)> = sql(connection
        .query_row(
            "SELECT scanned_at, complete, stale FROM project_scans WHERE project_id = ?1",
            params![project_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get::<_, i64>(1)? != 0,
                    row.get::<_, i64>(2)? != 0,
                ))
            },
        )
        .optional())?;
    let Some((scanned_at, complete, stale)) = scan else {
        return Ok(ProjectContents {
            scanned_at: None,
            complete: false,
            stale: false,
            products: Vec::new(),
        });
    };
    let mut statement = sql(connection.prepare(
        "SELECT p.booth_id, p.source_path, p.entry, p.file_count, r.unique_total, r.unique_matched,
                r.vpm_owned, r.vpm_owner, r.stable_matched, r.stable_same_size,
                r.other_matched, r.other_same_size, p.loose, r.matched
         FROM project_packages r JOIN packages p ON p.id = r.package_id
         WHERE r.project_id = ?1 AND p.booth_id IS NOT NULL AND p.failed = 0 AND p.complete = 1
           AND p.file_count > 0
         ORDER BY p.booth_id, p.source_path, p.entry",
    ))?;
    struct Row {
        booth_id: String,
        install: PackageInstall,
        stable_ratio: f64,
    }
    let rows: Vec<Row> = sql(sql(statement.query_map(params![project_id], |row| {
        let files: i64 = row.get(3)?;
        let unique_total: i64 = row.get(4)?;
        let unique_matched: i64 = row.get(5)?;
        let vpm_owned: i64 = row.get(6)?;
        let owner: Option<String> = row.get(7)?;
        let stable_matched: i64 = row.get(8)?;
        let stable_same: i64 = row.get(9)?;
        let other_matched: i64 = row.get(10)?;
        let other_same: i64 = row.get(11)?;
        let loose: i64 = row.get(12)?;
        let verdict = unity_index::verdict(Counts {
            unique: unique_total as usize,
            unique_matched: unique_matched as usize,
            vpm_owned: vpm_owned as usize,
            files: files as usize,
        });
        let source_path: String = row.get(1)?;
        let entry: String = row.get(2)?;
        Ok(Row {
            booth_id: row.get(0)?,
            stable_ratio: if stable_matched > 0 {
                stable_same as f64 / stable_matched as f64
            } else {
                0.0
            },
            install: PackageInstall {
                name: file_label(&source_path, &entry),
                source_path: source_path.clone(),
                verdict,
                unique_total: unique_total as usize,
                unique_matched: unique_matched as usize,
                matched: row.get::<_, i64>(13)? as usize,
                bundled_with: if verdict == Verdict::Bundled {
                    owner
                } else {
                    None
                },
                closest: false,
                loose: loose != 0,
                sizes: unity_index::PackageSizes {
                    verdict: Some(verdict),
                    source_path: source_path.clone(),
                    stable_matched: stable_matched as usize,
                    stable_same: stable_same as usize,
                    other_matched: other_matched as usize,
                    other_same: other_same as usize,
                },
            },
        })
    }))?
    .collect::<Result<Vec<_>, _>>())?;
    let mut products: Vec<ProductInstall> = Vec::new();
    let mut ratios: Vec<Vec<f64>> = Vec::new();
    for row in rows {
        match products.last_mut() {
            Some(product) if product.booth_id == row.booth_id => {
                product.packages.push(row.install);
                ratios.last_mut().unwrap().push(row.stable_ratio);
            }
            _ => {
                products.push(ProductInstall {
                    booth_id: row.booth_id,
                    verdict: Verdict::Unknown,
                    packages: vec![row.install],
                });
                ratios.push(vec![row.stable_ratio]);
            }
        }
    }
    for (product, ratios) in products.iter_mut().zip(ratios) {
        let verdicts: Vec<Verdict> = product
            .packages
            .iter()
            .map(|package| package.verdict)
            .collect();
        product.verdict = unity_index::product_verdict(&verdicts);
        let installed: Vec<usize> = (0..product.packages.len())
            .filter(|index| product.packages[*index].verdict == Verdict::Installed)
            .collect();
        if installed.len() >= 2
            && let Some(best) = installed
                .iter()
                .copied()
                .max_by(|a, b| ratios[*a].total_cmp(&ratios[*b]))
            && ratios[best] > 0.0
        {
            product.packages[best].closest = true;
        }
    }
    Ok(ProjectContents {
        scanned_at: Some(scanned_at),
        complete,
        stale,
        products,
    })
}

/// プロジェクト内の個別パッケージ（`source_path` と書庫内 `entry`）の導入判定。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EntryInstall {
    pub verdict: Verdict,
    pub matched: usize,
    pub bundled_with: Option<String>,
}

/// 指定したプロジェクトについて、`source` 内の各 `entry` の新鮮な導入判定を返す。
/// ディスク上の `(size, modified)` が索引と一致する完了済み・非素材パッケージだけを採用する。
pub fn project_entry_verdicts(
    connection: &Connection,
    project_id: &str,
    booth_id: &str,
    source: &Path,
    entries: &[String],
) -> Result<HashMap<String, EntryInstall>, String> {
    if entries.is_empty() {
        return Ok(HashMap::new());
    }
    let Some((size, modified)) = stat(source) else {
        return Ok(HashMap::new());
    };
    let mut statement = sql(connection.prepare(
        "SELECT p.source_path, p.file_count, r.unique_total, r.unique_matched,
                r.vpm_owned, r.vpm_owner, r.matched
         FROM project_packages r
         JOIN packages p ON p.id = r.package_id
         WHERE r.project_id = ?1 AND p.booth_id = ?2 AND p.entry = ?3
           AND p.failed = 0 AND p.complete = 1 AND p.loose = 0 AND p.file_count > 0
           AND p.size = ?4 AND p.modified = ?5",
    ))?;
    struct Candidate {
        source_path: String,
        entry: String,
        install: EntryInstall,
    }
    let mut found = Vec::new();
    for entry in entries {
        let rows = sql(statement.query_map(
            params![project_id, booth_id, entry, size, modified],
            |row| {
                let source_path: String = row.get(0)?;
                let files: i64 = row.get(1)?;
                let unique_total: i64 = row.get(2)?;
                let unique_matched: i64 = row.get(3)?;
                let vpm_owned: i64 = row.get(4)?;
                let owner: Option<String> = row.get(5)?;
                let matched: i64 = row.get(6)?;
                let verdict = unity_index::verdict(Counts {
                    unique: unique_total as usize,
                    unique_matched: unique_matched as usize,
                    vpm_owned: vpm_owned as usize,
                    files: files as usize,
                });
                Ok(Candidate {
                    source_path,
                    entry: entry.clone(),
                    install: EntryInstall {
                        verdict,
                        matched: matched.max(0) as usize,
                        bundled_with: if verdict == Verdict::Bundled {
                            owner
                        } else {
                            None
                        },
                    },
                })
            },
        ))?;
        for row in rows {
            found.push(sql(row)?);
        }
    }
    let Some(stored) = indexed_source(source, found.iter().map(|row| row.source_path.as_str()))
    else {
        return Ok(HashMap::new());
    };
    let mut result = HashMap::new();
    for row in found {
        if row.source_path == stored {
            result.insert(row.entry, row.install);
        }
    }
    Ok(result)
}

/// 調べ済みのプロジェクトごとの、導入済み・一部導入済みの商品数。古い結果（`stale`）は入れない。
pub fn project_installed_counts(connection: &Connection) -> Result<HashMap<String, u32>, String> {
    let mut statement = sql(connection
        .prepare("SELECT project_id FROM project_scans WHERE stale = 0 ORDER BY project_id"))?;
    let projects: Vec<String> =
        sql(sql(statement.query_map([], |row| row.get(0)))?.collect::<Result<Vec<_>, _>>())?;
    let mut counts = HashMap::new();
    for project in projects {
        let contents = project_contents(connection, &project)?;
        if contents.scanned_at.is_none() || contents.stale {
            continue;
        }
        let count = contents
            .products
            .iter()
            .filter(|product| matches!(product.verdict, Verdict::Installed | Verdict::Partial))
            .count() as u32;
        counts.insert(project, count);
    }
    Ok(counts)
}

/// 商品が入っていると分かったプロジェクト（導入済みか一部）。調べていないプロジェクトは入らない。
pub fn product_projects(
    connection: &Connection,
    booth_id: &str,
) -> Result<Vec<(String, Verdict)>, String> {
    let mut statement =
        sql(connection.prepare("SELECT project_id FROM project_scans ORDER BY project_id"))?;
    let projects: Vec<String> =
        sql(sql(statement.query_map([], |row| row.get(0)))?.collect::<Result<Vec<_>, _>>())?;
    let mut found = Vec::new();
    for project in projects {
        let contents = project_contents(connection, &project)?;
        // 調べたあとに索引が変わった（パッケージの GUID が変わったかもしれない）結果は使わない。
        // 調べ直すまで、そのプロジェクトについては何も言わない。
        if contents.stale {
            continue;
        }
        if let Some(product) = contents
            .products
            .iter()
            .find(|product| product.booth_id == booth_id)
            && matches!(product.verdict, Verdict::Installed | Verdict::Partial)
        {
            found.push((project, product.verdict));
        }
    }
    Ok(found)
}

/// そのプロジェクトへ渡したので、前に調べた結果を古いとする。
pub fn mark_project_stale(connection: &Connection, project_id: &str) -> Result<(), String> {
    sql(connection.execute(
        "UPDATE project_scans SET stale = 1 WHERE project_id = ?1",
        params![project_id],
    ))
    .map(|_| ())
}

/// 段階 3: パッケージが外に必要としていて、調べたときプロジェクトの Assets に無かったものの持ち主。
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum NeedOwner {
    /// VPM パッケージの名前（`jp.lilxyzw.liltoon`）。入っているかは見せるときに決める。
    Vpm(String),
    /// プロジェクトにその VPM パッケージは入っているが、入っている版を歩いたところ、そのファイルが無かった。
    VpmLacking(String),
    /// ライブラリのほかの商品の ID。
    Product(String),
}

/// 選んだファイル（zip の中の項目）の索引の行。パスはまず `same_path` で文字のまま比べる。
/// 索引は設定のパスの文字（`Z:\…` やジャンクション）のまま、「Unityで開く」は `canonicalize`
/// した実体のパス（`\\nas\share\…`）を渡すので、文字で一致しなければ、同じ名前の索引の
/// ファイルだけを実体（`same_file`）で比べる。届かない共有で待たないよう 1 件 2 秒で打ち切る。
fn package_ids(
    connection: &Connection,
    source: &Path,
    entries: &[String],
) -> Result<Vec<(i64, String, i64)>, String> {
    let mut statement = sql(connection.prepare(
        "SELECT id, source_path, file_count FROM packages WHERE entry = ?1 AND failed = 0",
    ))?;
    let mut rows_found: Vec<(i64, String, i64, String)> = Vec::new();
    for entry in entries {
        let rows = sql(statement.query_map(params![entry], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
            ))
        }))?;
        for row in rows {
            let (id, path, files) = sql(row)?;
            rows_found.push((id, entry.clone(), files, path));
        }
    }
    let Some(stored) = indexed_source(source, rows_found.iter().map(|row| row.3.as_str())) else {
        return Ok(Vec::new());
    };
    Ok(rows_found
        .into_iter()
        .filter(|row| row.3 == stored)
        .map(|(id, entry, files, _)| (id, entry, files))
        .collect())
}

/// 索引のパスのうち、`source` と同じファイルを指すもの。文字で一致するものを先に選び、
/// 無ければファイル名（大文字小文字を区別しない）が同じものだけを実体で比べる。
fn indexed_source<'a>(source: &Path, stored: impl Iterator<Item = &'a str>) -> Option<String> {
    let mut stored: Vec<&str> = stored.collect();
    stored.sort_unstable();
    stored.dedup();
    if let Some(path) = stored
        .iter()
        .find(|path| crate::library_files::same_path(Path::new(path), source))
    {
        return Some(path.to_string());
    }
    let name = source.file_name()?.to_string_lossy().to_lowercase();
    stored
        .into_iter()
        .filter(|path| {
            Path::new(path)
                .file_name()
                .is_some_and(|file| file.to_string_lossy().to_lowercase() == name)
        })
        .find(|path| {
            let (left, right) = (PathBuf::from(path), source.to_path_buf());
            crate::library_files::wait_for(SAME_FILE_TIMEOUT, move || {
                same_file::is_same_file(&left, &right).unwrap_or(false)
            })
            .unwrap_or(false)
        })
        .map(str::to_string)
}

const SAME_FILE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

/// このプロジェクトを最後まで調べた新しい結果があるか（調べていない・古い・途中まで、のどれでもない）。
pub fn scan_usable(connection: &Connection, project_id: &str) -> Result<bool, String> {
    let usable: Option<bool> = sql(connection
        .query_row(
            "SELECT complete = 1 AND stale = 0 FROM project_scans WHERE project_id = ?1",
            params![project_id],
            |row| row.get(0),
        )
        .optional())?;
    Ok(usable == Some(true))
}

/// 選んだパッケージについて、`package_needs` が「足りないもの」を確かめられるか。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NeedsKnown {
    /// 確かめられる（無いと言えば、本当に無い）。
    Checked,
    /// このプロジェクトを調べていない・古い・途中までしか調べられなかった。
    ProjectUnknown,
    /// 選んだパッケージの中身をまだ読んでいない（索引に無い・読めなかった）。
    PackageUnknown,
}

/// `package_needs` の結果を信じてよいか。プロジェクトの結果が新しく、選んだパッケージをすべて索引で読めているときだけ
/// `Checked`（`package_needs` は知らないパッケージについて「足りないもの無し」を返すため、区別する）。
pub fn needs_known(
    connection: &Connection,
    project_id: &str,
    source: &Path,
    entries: &[String],
) -> Result<NeedsKnown, String> {
    if !scan_usable(connection, project_id)? {
        return Ok(NeedsKnown::ProjectUnknown);
    }
    if entries.is_empty() {
        return Ok(NeedsKnown::PackageUnknown);
    }
    let found = package_ids(connection, source, entries)?;
    Ok(
        if entries
            .iter()
            .all(|entry| found.iter().any(|(_, known, _)| known == entry))
        {
            NeedsKnown::Checked
        } else {
            NeedsKnown::PackageUnknown
        },
    )
}

/// 選んだパッケージが外に必要としていて、このプロジェクトに無かったもの（持ち主ごとの参照の数）。
/// 調べていない・古い・途中までしか歩けなかったときは `None`（足りないと言わない）。
/// `project_vpm` はいまのプロジェクトの `vpm-manifest.json` の名前と版。
pub fn package_needs(
    connection: &Connection,
    project_id: &str,
    source: &Path,
    entries: &[String],
    project_vpm: &[(String, String)],
) -> Result<Option<Vec<(NeedOwner, usize)>>, String> {
    if !scan_usable(connection, project_id)? {
        return Ok(None);
    }
    let mut missing = sql(connection.prepare(
        "SELECT r.guid, p.booth_id FROM package_refs r JOIN packages p ON p.id = r.package_id
         WHERE r.package_id = ?2 AND NOT EXISTS (
             SELECT 1 FROM project_found_refs f
             WHERE f.project_id = ?1 AND f.package_id = r.package_id AND f.guid = r.guid)",
    ))?;
    let mut vpm_owners = sql(connection.prepare(
        "SELECT package_name, version FROM guid_owners WHERE guid = ?1 ORDER BY package_name, version",
    ))?;
    let mut walked = sql(
        connection.prepare("SELECT 1 FROM vpm_scans WHERE package_name = ?1 AND version = ?2")
    )?;
    let mut holders = sql(connection.prepare(
        "SELECT DISTINCT p.booth_id FROM package_guids g JOIN packages p ON p.id = g.package_id
         WHERE g.guid = ?1 AND g.asset_size IS NOT NULL AND p.failed = 0 AND p.booth_id IS NOT NULL",
    ))?;
    let mut totals: Vec<(NeedOwner, usize)> = Vec::new();
    for (package_id, _, _) in package_ids(connection, source, entries)? {
        let rows: Vec<(Vec<u8>, Option<String>)> = sql(sql(missing
            .query_map(params![project_id, package_id], |row| {
                Ok((row.get(0)?, row.get(1)?))
            }))?
        .collect::<Result<Vec<_>, _>>())?;
        for (guid, own) in rows {
            let owners: Vec<(String, String)> = sql(sql(
                vpm_owners.query_map(params![guid], |row| Ok((row.get(0)?, row.get(1)?)))
            )?
            .collect::<Result<Vec<_>, _>>())?;
            let owner = if let Some((first, _)) = owners.first() {
                // 同じファイルを 2 つ以上のパッケージ（や版）が持つことがある。プロジェクトに入っているものを先に見る。
                let has_exact = owners.iter().find(|owner| project_vpm.contains(owner));
                let other_version = owners
                    .iter()
                    .find(|(name, _)| project_vpm.iter().any(|(known, _)| known == name));
                match (has_exact, other_version) {
                    // 入っている版がそのファイルを持つ。入っているので、見せるときに外れる。
                    (Some((name, _)), _) => NeedOwner::Vpm(name.clone()),
                    // 名前は入っているが、持っているのは別の版。入っている版を最後まで歩いていれば、
                    // その版には無いと分かる。歩いていない版については言わない。
                    (None, Some((name, _))) => {
                        let installed = project_vpm
                            .iter()
                            .find(|(known, _)| known == name)
                            .map(|(_, version)| version);
                        let lacking = match installed {
                            Some(version) => sql(walked.exists(params![name, version]))?,
                            None => false,
                        };
                        if lacking {
                            NeedOwner::VpmLacking(name.clone())
                        } else {
                            NeedOwner::Vpm(name.clone())
                        }
                    }
                    (None, None) => NeedOwner::Vpm(first.clone()),
                }
            } else {
                let booths: Vec<String> =
                    sql(sql(holders.query_map(params![guid], |row| row.get(0)))?
                        .collect::<Result<Vec<_>, _>>())?;
                // 持ち主がライブラリの商品 1 つだけで、渡す商品とは別のときだけ。同じ商品のほかのパッケージにも
                // あるもの、2 つ以上の商品にまたがるもの、持ち主の分からないものは言わない。
                match booths.as_slice() {
                    [booth] if Some(booth) != own.as_ref() => NeedOwner::Product(booth.clone()),
                    _ => continue,
                }
            };
            match totals.iter_mut().find(|(known, _)| *known == owner) {
                Some((_, count)) => *count += 1,
                None => totals.push((owner, 1)),
            }
        }
    }
    totals.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    Ok(Some(totals))
}

/// 選んだパッケージのうち、同梱版（ファイルの 80% 以上を 1 つの VPM パッケージが持つ）のもの。
/// 持ち主はどこかのプロジェクトで歩いた VPM パッケージから決まるので、渡す先を調べていなくても言える。
pub fn bundled_packages(
    connection: &Connection,
    source: &Path,
    entries: &[String],
) -> Result<Vec<(String, String)>, String> {
    let mut statement = sql(connection.prepare(
        "SELECT o.package_name, COUNT(DISTINCT g.guid) AS owned FROM package_guids g
         JOIN guid_owners o ON o.guid = g.guid
         WHERE g.package_id = ?1 AND g.asset_size IS NOT NULL
         GROUP BY o.package_name ORDER BY owned DESC, o.package_name LIMIT 1",
    ))?;
    let mut found = Vec::new();
    for (package_id, entry, files) in package_ids(connection, source, entries)? {
        let top: Option<(String, i64)> = sql(statement
            .query_row(params![package_id], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional())?;
        if let Some((name, owned)) = top
            && files > 0
            && owned as f64 >= unity_index::BUNDLED_RATIO * files as f64
        {
            found.push((entry, name));
        }
    }
    Ok(found)
}

/// 歩いた VPM パッケージの読みやすい名前（`package.json` の `displayName`）。
pub fn vpm_display_names(connection: &Connection) -> Result<HashMap<String, String>, String> {
    let mut statement = sql(connection.prepare(
        "SELECT package_name, display_name FROM vpm_scans WHERE display_name IS NOT NULL AND display_name <> ''
         ORDER BY package_name, version",
    ))?;
    let rows = sql(statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?))))?;
    let mut names = HashMap::new();
    for row in rows {
        let (name, display): (String, String) = sql(row)?;
        names.insert(name, display);
    }
    Ok(names)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opening_v7_adds_inspection_tables_without_losing_install_matches() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        {
            let db = open(&path).unwrap();
            db.execute_batch(
                "DROP TABLE inspection_items;
                 DROP TABLE inspection_sources;
                 PRAGMA user_version = 7;
                 INSERT INTO packages
                    (id, source_path, entry, size, modified, booth_id, file_count, complete)
                    VALUES (1, 'cape.unitypackage', '', 123, 456, '100', 1, 1);
                 INSERT INTO package_guids (guid, package_id, asset_size, ext)
                    VALUES (x'0102030405060708090a0b0c0d0e0f10', 1, 23, 'png');
                 INSERT INTO project_scans (project_id, scanned_at, complete, meta_files)
                    VALUES ('p', 42, 1, 1);
                 INSERT INTO project_packages
                    (project_id, package_id, unique_total, unique_matched, vpm_owned, matched,
                     stable_matched, stable_same_size, other_matched, other_same_size)
                    VALUES ('p', 1, 1, 1, 0, 1, 1, 1, 0, 0);",
            )
            .unwrap();
        }
        let db = open(&path).unwrap();
        let result = project_contents(&db, "p").unwrap();
        assert_eq!(result.scanned_at, Some(42));
        assert!(absence_known(&result));
        assert_eq!(result.products[0].booth_id, "100");
        assert_eq!(result.products[0].verdict, Verdict::Installed);
        let guids: i64 = db
            .query_row("SELECT COUNT(*) FROM package_guids", [], |r| r.get(0))
            .unwrap();
        assert_eq!(guids, 1);
        let items: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM inspection_sources JOIN inspection_items USING (source)",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(items, 0);
        let version: i64 = db
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, INDEX_VERSION);
    }
}
