//! Only a private stage is writable. The source is opened without CREATE, even on retry.
use super::{Paths, Problem, Result};
use crate::db;
use rusqlite::{
    Connection, OpenFlags,
    backup::{Backup, StepResult},
};
use std::{
    fs::{self, File},
    io,
    path::{Path, PathBuf},
};

pub(super) const DB: &str = "library.sqlite";
pub(super) const MARKER: &str = ".libmanor-import-v1";
const IMAGES: [&str; 4] = ["thumbs", "previews", "hero_images", "project_thumbs"];
const UNSAFE: Problem = "保存先にリンクまたは通常と異なるファイルがあります。元のファイルを確認してからやり直してください。";
const INVALID: Problem = "ライブラリの整合性を確認できませんでした。元のデータを保全してから、対応するバージョンで確認してください。";
const IO: Problem =
    "ファイルを読み取るか保存できませんでした。空き容量とアクセス権を確認してください。";
const BUSY: Problem =
    "VRCLibMan でライブラリが使われています。トレイを含めて終了してからやり直してください。";

fn linked(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Junctions and other reparse points are not necessarily symlinks.
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    metadata.is_symlink()
}

pub(super) fn exists(path: &Path, dir: bool) -> Result<bool> {
    match path.symlink_metadata() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(IO),
        Ok(m) if !linked(&m) && if dir { m.is_dir() } else { m.is_file() } => Ok(true),
        _ => Err(UNSAFE),
    }
}

fn source_file(path: &Path) -> Result<File> {
    if !exists(path, false)? {
        return Err(IO);
    }
    let mut opts = File::options();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let f = opts.open(path).map_err(|_| IO)?;
    let m = f.metadata().map_err(|_| IO)?;
    if linked(&m) || !m.is_file() {
        return Err(UNSAFE);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if m.nlink() != 1 {
            return Err(UNSAFE);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: the handle stays open and the output struct is valid for this call.
        if unsafe { GetFileInformationByHandle(f.as_raw_handle(), &mut info) } == 0
            || info.nNumberOfLinks != 1
        {
            return Err(UNSAFE);
        }
    }
    Ok(f)
}

fn open_source(root: &Path) -> Result<Connection> {
    for suffix in ["", "-wal", "-shm", "-journal"] {
        let path = root.join(format!("{DB}{suffix}"));
        if suffix.is_empty() || exists(&path, false)? {
            source_file(&path)?;
        }
    }
    let conn = Connection::open_with_flags(
        root.join(DB),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(|_| INVALID)?;
    let version: i64 = conn
        .pragma_query_value(None, "user_version", |r| r.get(0))
        .map_err(|_| INVALID)?;
    if !(1..=db::SCHEMA_VERSION).contains(&version) {
        return Err(INVALID);
    }
    Ok(conn)
}

fn integrity(db: &Connection) -> Result<()> {
    let ok: String = db
        .pragma_query_value(None, "integrity_check", |r| r.get(0))
        .map_err(|_| INVALID)?;
    if ok != "ok"
        || db
            .prepare("PRAGMA foreign_key_check")
            .and_then(|mut q| q.exists([]))
            .map_err(|_| INVALID)?
    {
        return Err(INVALID);
    }
    Ok(())
}

fn snapshot(source: &Connection, dest: &Path) -> Result<Connection> {
    let mut copy = Connection::open(dest).map_err(|_| IO)?;
    {
        let backup = Backup::new(source, &mut copy).map_err(|_| INVALID)?;
        match backup.step(-1).map_err(|_| IO)? {
            StepResult::Done => (),
            _ => return Err(BUSY),
        }
    }
    // A self-contained DB is required for both the pre-bridge backup and the new app.
    let mode: String = copy
        .query_row("PRAGMA journal_mode=DELETE", [], |r| r.get(0))
        .map_err(|_| IO)?;
    if mode != "delete" {
        return Err(IO);
    }
    Ok(copy)
}

// A marker alone cannot establish that the destination DB still belongs to this copy.
// Use an opaque, non-secret receipt, kept out of logs and unrelated to authentication.
pub(super) fn matches_import(root: &Path) -> Result<bool> {
    let path = root.join(MARKER);
    if !exists(&root.join(DB), false)? || fs::metadata(&path).map_err(|_| IO)?.len() != 32 {
        return Ok(false);
    }
    let receipt = fs::read_to_string(path).map_err(|_| INVALID)?;
    open_source(root)?
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM settings WHERE key = ? AND value = ?)",
            [MARKER, &receipt],
            |row| row.get(0),
        )
        .map_err(|_| INVALID)
}

// Compare the logical identity of a library before and after path rewriting.
// A v19 source can be compared directly, including account-less orders. For older
// sources compare after the normal schema upgrade (some relations did not exist).
fn identities(db: &Connection) -> Result<[u8; 32]> {
    use sha2::{Digest, Sha256};
    let mut digest = Sha256::new();
    for (table, fields) in [
        (
            "products",
            "booth_id, category_locked, genre_locked, links_locked",
        ),
        ("avatars", "id"),
        ("product_avatars", "product_id, avatar_id, source"),
        ("local_files", "path, linked_product_id"),
        ("product_files", "booth_id, variation, filename"),
        ("unity_projects", "id, path"),
        ("purchase_orders", "order_id, account_id"),
        ("booth_accounts", "id, store_id"),
        ("booth_account_products", "account_id, booth_id"),
        (
            "booth_account_files",
            "account_id, booth_id, variation, filename",
        ),
        ("extension_known_products", "booth_id"),
        ("extension_current_files", "booth_id, variation, filename"),
        ("extension_purchase_walk_orders", "walk_id, order_id"),
    ] {
        digest.update(table);
        let sql = format!("SELECT json_array({fields}) FROM {table} ORDER BY rowid");
        let mut query = db.prepare(&sql).map_err(|_| INVALID)?;
        let mut rows = query.query([]).map_err(|_| INVALID)?;
        while let Some(row) = rows.next().map_err(|_| INVALID)? {
            let value = row
                .get_ref(0)
                .map_err(|_| INVALID)?
                .as_str()
                .map_err(|_| INVALID)?;
            digest.update(value.as_bytes());
            digest.update([0]);
        }
    }
    // Sets live in settings. Compare their contents (including folders, files
    // and tools) without depending on the spelling of the new cover path.
    let mut query = db
        .prepare("SELECT key, value FROM settings WHERE key GLOB 'asset-set.v1:*' ORDER BY key")
        .map_err(|_| INVALID)?;
    let mut rows = query.query([]).map_err(|_| INVALID)?;
    while let Some(row) = rows.next().map_err(|_| INVALID)? {
        let key: String = row.get(0).map_err(|_| INVALID)?;
        let raw: String = row.get(1).map_err(|_| INVALID)?;
        let mut set: serde_json::Value = serde_json::from_str(&raw).map_err(|_| INVALID)?;
        if let Some(cover) = set.as_object_mut().ok_or(INVALID)?.get_mut("coverPath")
            && cover.is_string()
        {
            *cover = serde_json::Value::String(String::new());
        }
        digest.update(serde_json::to_vec(&(key, set)).map_err(|_| INVALID)?);
        digest.update([0]);
    }
    Ok(digest.finalize().into())
}

// Bridge startup can itself upgrade a pre-v19 DB. Preserve its pre-upgrade contents once.
pub(super) fn protect_before_upgrade(root: &Path) -> Result<()> {
    if !exists(root, true)? || !exists(&root.join(DB), false)? {
        return Ok(());
    }
    let source = open_source(root)?;
    let version: i64 = source
        .pragma_query_value(None, "user_version", |r| r.get(0))
        .map_err(|_| INVALID)?;
    if version == db::SCHEMA_VERSION {
        return Ok(());
    }
    let dest = root.join(format!("before-libmanor-v{version}.sqlite"));
    let file = tempfile::NamedTempFile::new_in(root).map_err(|_| IO)?;
    let copy = snapshot(&source, file.path())?;
    integrity(&copy)?;
    copy.close().map_err(|_| IO)?;
    file.as_file().sync_all().map_err(|_| IO)?;
    // After a crash or a cancelled upgrade an earlier backup may already exist.
    // Keep both snapshots, including any edits made between attempts.
    if exists(&dest, false)? {
        let suffix = file.path().file_name().ok_or(IO)?.to_owned();
        file.persist_noclobber(root.join(format!(
            "before-libmanor-v{version}-{}.sqlite",
            suffix.to_string_lossy()
        )))
        .map_err(|_| IO)?;
    } else {
        file.persist_noclobber(&dest).map_err(|_| IO)?;
    }
    Ok(())
}

pub(super) struct Inventory {
    pub bytes: u64,
    pub files: u32,
    images: Vec<(PathBuf, u64)>,
}

impl Inventory {
    pub fn scan(old: &Path) -> Result<Self> {
        if !exists(old, true)? {
            return Err(IO);
        }
        let db_size = source_file(&old.join(DB))?
            .metadata()
            .map_err(|_| IO)?
            .len();
        let mut result = Self {
            bytes: db_size,
            files: 1,
            images: Vec::new(),
        };
        let wal = old.join("library.sqlite-wal");
        if exists(&wal, false)? {
            result.bytes = result
                .bytes
                .saturating_add(source_file(&wal)?.metadata().map_err(|_| IO)?.len());
        }
        // Reserve space for the rollback journal while rebasing the copied DB.
        result.bytes = result.bytes.saturating_mul(2);
        for dir in IMAGES {
            let folder = old.join(dir);
            if !exists(&folder, true)? {
                continue;
            }
            for entry in walkdir::WalkDir::new(&folder).follow_root_links(false) {
                let entry = entry.map_err(|_| IO)?;
                let meta = entry.path().symlink_metadata().map_err(|_| IO)?;
                if linked(&meta) || !(meta.is_dir() || meta.is_file()) {
                    return Err(UNSAFE);
                }
                if meta.is_file() {
                    let rel = entry.path().strip_prefix(old).map_err(|_| UNSAFE)?;
                    result.bytes = result.bytes.saturating_add(meta.len());
                    result.files = result.files.checked_add(1).ok_or(IO)?;
                    result.images.push((rel.to_owned(), meta.len()));
                }
            }
        }
        Ok(result)
    }
}

#[cfg(windows)]
fn available(root: &Path) -> Result<u64> {
    use std::{os::windows::ffi::OsStrExt, ptr::null_mut};
    let path: Vec<_> = root.as_os_str().encode_wide().chain([0]).collect();
    let mut bytes = 0;
    // SAFETY: path is NUL terminated, and the two optional outputs are omitted.
    if unsafe {
        windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(
            path.as_ptr(),
            &mut bytes,
            null_mut(),
            null_mut(),
        )
    } == 0
    {
        return Err(IO);
    }
    Ok(bytes)
}

#[cfg(unix)]
fn available(root: &Path) -> Result<u64> {
    use std::{ffi::CString, mem::MaybeUninit, os::unix::ffi::OsStrExt};
    let path = CString::new(root.as_os_str().as_bytes()).map_err(|_| IO)?;
    let mut stat = MaybeUninit::uninit();
    // SAFETY: statvfs initializes the output on success.
    let stat = unsafe {
        if libc::statvfs(path.as_ptr(), stat.as_mut_ptr()) != 0 {
            return Err(IO);
        }
        stat.assume_init()
    };
    Ok((stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64))
}

pub(super) fn transfer(paths: &Paths, progress: impl Fn(u32, u32)) -> Result<()> {
    let old = &paths.old;
    let new = &paths.new;
    let parent = new.parent().ok_or(IO)?;
    let data = Inventory::scan(old)?;
    if available(parent)? < data.bytes {
        return Err("空き容量が足りません。空き容量を増やしてからやり直してください。");
    }
    let source = open_source(old)?;
    let revision = || {
        source
            .pragma_query_value(None, "data_version", |r| r.get::<_, i64>(0))
            .map_err(|_| INVALID)
    };
    let before = revision()?;
    // A new, private directory beside the destination guarantees a same-volume commit.
    let stage = tempfile::Builder::new()
        .prefix(".libmanor-copy-")
        .tempdir_in(parent)
        .map_err(|_| IO)?;
    let dest = stage.path().join(DB);
    progress(0, data.files);
    let mut copy = snapshot(&source, &dest)?;
    let version: i64 = copy
        .pragma_query_value(None, "user_version", |r| r.get(0))
        .map_err(|_| INVALID)?;
    copy.pragma_update(None, "foreign_keys", true)
        .map_err(|_| INVALID)?;
    db::migrate_copy(&copy).map_err(|_| INVALID)?;
    let original = identities(if version >= 19 { &source } else { &copy })?;
    db::rebase_library_images(&mut copy, old, new).map_err(|_| INVALID)?;
    let receipt: String = copy.query_row(
        "INSERT INTO settings(key, value) VALUES (?, lower(hex(randomblob(16)))) RETURNING value",
        [MARKER], |r| r.get(0)).map_err(|_| INVALID)?;
    if identities(&copy)? != original {
        return Err(INVALID);
    }
    integrity(&copy)?;
    copy.close().map_err(|_| IO)?;
    File::options()
        .write(true)
        .open(&dest)
        .and_then(|f| f.sync_all())
        .map_err(|_| IO)?;
    for (i, (rel, size)) in data.images.iter().enumerate() {
        if i % 32 == 0 {
            progress(i as u32 + 1, data.files)
        }
        // Recheck the parent chain in case a directory was replaced after scanning.
        let mut from = old.clone();
        for part in rel.parent().ok_or(UNSAFE)? {
            from.push(part);
            if !exists(&from, true)? {
                return Err(UNSAFE);
            }
        }
        from.push(rel.file_name().ok_or(UNSAFE)?);
        let to = stage.path().join(rel);
        fs::create_dir_all(to.parent().ok_or(IO)?).map_err(|_| IO)?;
        let mut input = source_file(&from)?;
        let mut output = File::create_new(&to).map_err(|_| IO)?;
        if io::copy(&mut input, &mut output).map_err(|_| IO)? != *size {
            return Err(BUSY);
        }
        crate::library_files::carry_internet_mark(&from, &to);
    }
    if revision()? != before {
        return Err(BUSY);
    }
    use std::io::Write;
    let mut marker = File::create_new(stage.path().join(MARKER)).map_err(|_| IO)?;
    marker
        .write_all(receipt.as_bytes())
        .and_then(|()| marker.sync_all())
        .map_err(|_| IO)?;
    drop(marker);
    if exists(new, true)? {
        // A platform may have pre-created this directory. Only an empty one is safe.
        fs::remove_dir(new).map_err(|_| super::CONFLICT)?;
    }
    fs::rename(stage.path(), new).map_err(|_| IO)?;
    // Do not let TempDir clean up a path that no longer belongs to this transfer.
    let _ = stage.keep();
    progress(data.files, data.files);
    Ok(())
}
