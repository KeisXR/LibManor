//! File choices for the private desktop channel. Only registered, currently available
//! paths are actionable. In particular, a product link does not specify an edition.
use super::{AppHandle, AppState, database};
use crate::{db, extension_library, file_browser, library_files, library_migration, remote_sync};
use serde::Serialize;
use std::path::Path;
use tauri::Manager;

// Never persist, request or log the entered URL. Only keep a BOOTH item ID.
pub(super) fn free_url_id(raw: &str) -> Result<String, String> {
    let invalid = "BOOTH の商品ページの URL を入力してください。";
    let url = tauri::Url::parse(raw.trim()).map_err(|_| invalid)?;
    if url.scheme() != "https"
        || !url
            .host_str()
            .is_some_and(|host| host == "booth.pm" || host.ends_with(".booth.pm"))
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(invalid.into());
    }
    let path = url
        .path()
        .trim_end_matches('/')
        .split('/')
        .collect::<Vec<_>>();
    let id = match path.as_slice() {
        ["", "items", id] | ["", _, "items", id] => *id,
        _ => return Err(invalid.into()),
    };
    if !library_files::valid_booth_id(id) {
        return Err(invalid.into());
    }
    Ok(id.to_owned())
}

pub(super) fn save_feedback(
    app: &AppHandle,
    root: &Path,
    value: &str,
    body: &str,
) -> Result<(), String> {
    const INVALID: &str = "アプリのデータフォルダ以外のローカルの保存先を選んでください。";
    let path = Path::new(value);
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        // Check the drive before probing any directories, including mapped shares.
        let Some(Component::Prefix(prefix)) = path.components().next() else {
            return Err(INVALID.into());
        };
        let Prefix::Disk(letter) = prefix.kind() else {
            return Err(INVALID.into());
        };
        let drive = [letter as u16, b':' as u16, b'\\' as u16, 0];
        // SAFETY: drive is a live, NUL-terminated UTF-16 root.
        let kind =
            unsafe { windows_sys::Win32::Storage::FileSystem::GetDriveTypeW(drive.as_ptr()) };
        if !matches!(kind, 2 | 3 | 6) {
            return Err(INVALID.into()); // only removable, fixed, or RAM disks
        }
    }
    if !super::pictures::local_path(path) {
        return Err(INVALID.into());
    }
    let parent = path.parent().and_then(Path::to_str).ok_or(INVALID)?;
    validate_remote(app, root, parent).map_err(|_| INVALID)?;
    let destination = db::checked_json_destination(path)?;
    if destination.try_exists().map_err(|_| INVALID)? && !super::pictures::real(&destination, false)
    {
        return Err(INVALID.into());
    }
    // Replace just the chosen directory entry. An existing hard link must
    // never let an export overwrite another file (including a library DB).
    crate::mcp_api::write_private(&destination, body)
        .map_err(|_| "ファイルを保存できません。保存先を確認してください。".to_string())
}

pub(super) fn validate_remote(app: &AppHandle, root: &Path, folder: &str) -> Result<(), String> {
    let remote = folder.trim();
    if remote.is_empty() {
        return Ok(());
    }
    remote_sync::validate_root(remote)?;
    let failed = |_| "アプリの保存先を確認できません。".to_string();
    remote_sync::validate_remote_outside_app_data(remote, root)?;
    #[cfg(debug_assertions)]
    if app.try_state::<super::Trial>().is_some()
        && std::env::var_os("LIBMANOR_UNO_TEST_NAME").is_some()
        && let Some(base) = root.parent().and_then(Path::parent)
    {
        remote_sync::validate_remote_outside_app_data(
            remote,
            &base.join(library_migration::NEW_ID),
        )?;
    }
    let paths = app.path();
    for base in [
        paths.data_dir().map_err(failed)?,
        paths.local_data_dir().map_err(failed)?,
    ] {
        for id in [library_migration::NEW_ID, app.config().identifier.as_str()] {
            remote_sync::validate_remote_outside_app_data(remote, &base.join(id))?;
        }
    }
    Ok(())
}

pub(super) fn require_directory(folder: &str) -> Result<(), String> {
    remote_sync::validate_root(folder)?;
    let path = Path::new(folder).to_path_buf();
    if library_files::wait_for(library_files::PROBE_TIMEOUT, move || {
        path.symlink_metadata()
            .is_ok_and(|meta| meta.is_dir() && !meta.is_symlink())
    }) != Some(true)
    {
        return Err(
            "コピー先またはコピー元のフォルダを確認できません。接続を確認してください。".into(),
        );
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct FileChoice {
    pub file: String,
    pub variation: String,
    pub path: String,
    pub download_id: String,
    pub supported: bool,
    pub copy_allowed: bool,
    ambiguous: bool,
    local_only: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    shared_local: bool,
    pub(super) saved: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    superseded: bool,
    can_unity_open: bool,
    can_remote_unity_open: bool,
    stamp: String,
    #[serde(skip_serializing_if = "str::is_empty")]
    remote_state: &'static str,
    #[serde(skip_serializing_if = "String::is_empty")]
    remote_path: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    remote_stamp: String,
    // Size of the same file whose stamp was checked, never the BOOTH
    // download estimate. A local row keeps its own size when probing a share.
    #[serde(skip_serializing_if = "Option::is_none")]
    verified_bytes: Option<u64>,
    #[serde(skip)]
    verified_modified: Option<i64>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    package_entries: Vec<String>,
    #[serde(skip)]
    size: Option<i64>,
}

impl FileChoice {
    // Match unity_index_store::stat, using only the metadata from the existing
    // availability check. Never reopen an archive or probe the share for hints.
    fn remember_metadata(&mut self, meta: &std::fs::Metadata) {
        self.verified_bytes = Some(meta.len());
        self.verified_modified = meta
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .and_then(|elapsed| elapsed.as_secs().try_into().ok());
    }

    // Remote paths can only be used for explicit copies or a Unity review.
    // They must never authorize a regular local open.
    fn probe(&mut self, root: &Path, id: &str) {
        use library_files::RemoteHit;
        self.remote_state = match library_files::locate_remote(root, id, &self.file) {
            RemoteHit::Missing => "missing",
            RemoteHit::Unreachable => "unreachable",
            RemoteHit::Found(path) => {
                match library_files::wait_for(library_files::PROBE_TIMEOUT, move || {
                    path.symlink_metadata().ok().map(|meta| (path, meta))
                })
                .flatten()
                {
                    Some((path, meta)) if meta.is_file() && !meta.is_symlink() => {
                        if self.size.is_some_and(|n| n > 0 && n as u64 != meta.len()) {
                            "mismatch"
                        } else {
                            self.remote_path = path.to_string_lossy().into_owned();
                            if self.path.is_empty() {
                                self.remember_metadata(&meta);
                            }
                            self.remote_stamp =
                                format!("{}:{:?}", meta.len(), meta.modified().ok());
                            "remote"
                        }
                    }
                    _ => "unreachable",
                }
            }
        };
    }

    fn check(&mut self) {
        let path = Path::new(&self.path);
        let metadata = path
            .is_absolute()
            .then(|| std::fs::symlink_metadata(path).ok())
            .flatten();
        match metadata {
            Some(meta)
                if meta.is_file()
                    && !meta.is_symlink()
                    && !self.size.is_some_and(|n| n > 0 && n as u64 != meta.len()) =>
            {
                self.remember_metadata(&meta);
                self.stamp = format!("{}:{:?}", meta.len(), meta.modified().ok());
                self.can_unity_open = extension_library::is_unity_openable(&self.path);
            }
            _ => self.path.clear(),
        }
    }
}

const MAX_HINT_ENTRIES: usize = 256;

// The index is an optional display aid. A missing, locked or incompatible
// index must not create or rebuild anything, or make a valid file unavailable.
pub(super) fn attach_package_entries(app: &AppHandle, booth: &str, files: &mut [FileChoice]) {
    if let Ok(path) = crate::unity_index_jobs::index_path(app) {
        let _ = read_package_entries(&path, booth, files);
    }
}

fn read_package_entries(path: &Path, booth: &str, files: &mut [FileChoice]) -> Option<()> {
    use rusqlite::{Connection, OpenFlags};
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .ok()?;
    db.busy_timeout(std::time::Duration::ZERO).ok()?;
    let tx = db.unchecked_transaction().ok()?;
    let version: i64 = tx
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .ok()?;
    if version != crate::unity_index_store::INDEX_VERSION {
        return None;
    }
    // Read every row for this exact path via UNIQUE(source_path, entry).
    // Filtering invalid rows out in WHERE would hide a partial archive.
    let mut query = tx
        .prepare(
            "SELECT entry, booth_id=?2 AND size=?3 AND modified=?4
                AND failed=0 AND complete=1 AND loose=0 AND file_count>0
         FROM packages WHERE source_path=?1 ORDER BY entry LIMIT ?5",
        )
        .ok()?;
    let mut remaining = 256 * 1024;
    for file in files {
        let source = if file.can_unity_open && !file.path.is_empty() {
            &file.path
        } else if file.can_remote_unity_open && file.path.is_empty() {
            &file.remote_path
        } else {
            continue;
        };
        let (Some(size), Some(modified)) = (file.verified_bytes, file.verified_modified) else {
            continue;
        };
        if !crate::archive::supported(Path::new(source)) || size == 0 {
            continue;
        }
        if let Some((entries, bytes)) =
            indexed_entries(&mut query, source, booth, size, modified, remaining)
        {
            file.package_entries = entries;
            remaining -= bytes;
        }
    }
    Some(())
}

fn indexed_entries(
    query: &mut rusqlite::Statement<'_>,
    source: &str,
    booth: &str,
    size: u64,
    modified: i64,
    budget: usize,
) -> Option<(Vec<String>, usize)> {
    let mut rows = query
        .query(rusqlite::params![
            source,
            booth,
            i64::try_from(size).ok()?,
            modified,
            (MAX_HINT_ENTRIES + 1) as i64
        ])
        .ok()?;
    let mut entries = Vec::new();
    let mut bytes = 0;
    while let Some(row) = rows.next().ok()? {
        let entry = row.get_ref(0).ok()?.as_str().ok()?;
        if entries.len() >= MAX_HINT_ENTRIES || entry.len() > 1024 || !row.get::<_, bool>(1).ok()? {
            return None;
        }
        bytes += entry.len();
        if bytes > budget
            || !entry.to_ascii_lowercase().ends_with(".unitypackage")
            || entry.split('/').any(|part| {
                part.starts_with('.')
                    || part.eq_ignore_ascii_case("__MACOSX")
                    || part.chars().any(crate::package_security::is_unsafe_char)
                    || library_files::safe_filename(part).as_deref() != Some(part)
            })
        {
            return None;
        }
        entries.push(entry.to_owned());
    }
    Some((entries, bytes))
}

// Folders are for browsing only. Never turn them into FileChoice values,
// even when the directory name ends in .zip or .unitypackage.
#[derive(Serialize)]
pub(super) struct ProductFolder {
    file: String,
    path: String,
}

pub(super) fn product_folders(state: &AppState, id: &str) -> Result<Vec<ProductFolder>, String> {
    let mut folders = {
        let error = |_: rusqlite::Error| "商品のフォルダーを確認できません。".to_string();
        let mut db = database(state)?;
        let tx = db.transaction().map_err(error)?;
        db::require_product(&tx, id)?;
        if db::product_excluded(&tx, id)? {
            return Err("この商品は管理対象から除外されています。".into());
        }
        let mut query = tx
            .prepare(
                "SELECT filename, path FROM local_files
                 WHERE linked_product_id=?1 AND is_dir=1 ORDER BY filename, path",
            )
            .map_err(error)?;
        let folders = query
            .query_map([id], |row| {
                Ok(ProductFolder {
                    file: row.get(0)?,
                    path: row.get(1)?,
                })
            })
            .map_err(error)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(error)?;
        drop(query);
        tx.commit().map_err(error)?;
        folders
    };
    if folders.is_empty() {
        return Ok(folders);
    }
    // One deadline for the entire selection, outside the DB lock. A removed
    // drive or a stalled share must not hold up each candidate in turn.
    let start = std::time::Instant::now();
    library_files::wait_for(library_files::PROBE_TIMEOUT, move || {
        folders.retain(|folder| {
            // A trailing separator can make symlink_metadata follow the link.
            let path = Path::new(&folder.path).components().as_path();
            start.elapsed() < library_files::PROBE_TIMEOUT
                && super::pictures::local_path(path)
                && super::pictures::real(path, true)
        });
        (start.elapsed() < library_files::PROBE_TIMEOUT).then_some(folders)
    })
    .flatten()
    .ok_or_else(|| {
        "フォルダーの確認がタイムアウトしました。保存先の接続を確認してください。".into()
    })
}

pub(super) fn list(state: &AppState, id: &str) -> Result<Vec<FileChoice>, String> {
    list_with(state, id, |_| {})
}

// Display hint only. Use the same path identity as project edition hints,
// before a failed metadata check can hide a conflicting registration.
fn mark_shared_local(files: &mut [FileChoice]) {
    let mut paths = std::collections::HashMap::new();
    for index in 0..files.len() {
        let path = &files[index].path;
        if !Path::new(path).is_absolute() {
            continue;
        }
        if let Some(other) = paths.insert(crate::unity_index_jobs::path_key(path), index) {
            files[other].shared_local = true;
            files[index].shared_local = true;
        }
    }
}

pub(super) fn list_with(
    state: &AppState,
    id: &str,
    before_check: impl FnOnce(&mut [FileChoice]),
) -> Result<Vec<FileChoice>, String> {
    let mut files = {
        let db = database(state)?;
        let error = |_: rusqlite::Error| "配布ファイルを確認できません。".to_string();
        // Keep links with no explicit variation as distinct local choices. A same-name
        // archive must never be shown as the file for every edition of a product.
        let mut query = db.prepare(
            "SELECT filename, variation, COALESCE(local_path,''), size_bytes, downloaded, 0
             FROM product_files WHERE booth_id=?1
               AND NOT EXISTS(SELECT 1 FROM product_exclusions WHERE booth_id=?1)
             UNION ALL
             SELECT filename, '', path, size, 1, 1 FROM local_files l
             WHERE linked_product_id=?1 AND is_dir=0
               AND NOT EXISTS(SELECT 1 FROM product_exclusions WHERE booth_id=?1)
               AND NOT EXISTS(SELECT 1 FROM product_files f WHERE f.booth_id=?1 AND f.local_path=l.path)
             ORDER BY 1, 2, 6, 3"
        ).map_err(error)?;
        let rows = query
            .query_map([id], |row| {
                let path: String = row.get(2)?;
                let file: String = row.get(0)?;
                Ok(FileChoice {
                    supported: extension_library::supported_download(&file),
                    copy_allowed: false,
                    file,
                    variation: row.get(1)?,
                    saved: !path.is_empty() || row.get::<_, bool>(4)?,
                    superseded: false,
                    path,
                    size: row.get(3)?,
                    local_only: row.get(5)?,
                    shared_local: false,
                    ambiguous: false,
                    download_id: String::new(),
                    can_unity_open: false,
                    can_remote_unity_open: false,
                    verified_bytes: None,
                    verified_modified: None,
                    package_entries: Vec::new(),
                    stamp: String::new(),
                    remote_state: "",
                    remote_path: String::new(),
                    remote_stamp: String::new(),
                })
            })
            .map_err(error)?;
        let mut files = rows.collect::<Result<Vec<_>, _>>().map_err(error)?;
        let mut previous = libmanor_domain::asset_watch::previous_editions(&db, id)?;
        if !previous.is_empty() {
            for file in files.iter_mut().filter(|file| !file.saved && !file.local_only) {
                file.superseded = previous.remove(&(file.variation.clone(), file.file.clone()));
            }
        }
        // The remote layout only has product/filename and cannot represent two
        // editions with the same name. Do not fall back to an arbitrary local link.
        let mut names = std::collections::HashMap::new();
        for file in &files {
            *names.entry(file.file.to_lowercase()).or_insert(0_usize) += 1;
        }
        for file in files.iter_mut().filter(|f| !f.local_only) {
            file.copy_allowed = names[&file.file.to_lowercase()] == 1
                && library_files::valid_booth_id(id)
                && library_files::safe_filename(&file.file).as_deref() == Some(file.file.as_str())
                && library_files::is_packaged_asset(&file.file);
            match db::resolve_extension_download_id(&db, id, &file.variation, &file.file)? {
                db::ExtensionDownloadId::Resolved(value) => file.download_id = value,
                db::ExtensionDownloadId::Ambiguous => file.ambiguous = true,
                db::ExtensionDownloadId::Missing => {}
            }
        }
        files
    };
    // A failed size or metadata check below clears the path. Project hints must
    // see conflicting registrations even if one of the two fails that check.
    mark_shared_local(&mut files);
    before_check(&mut files);
    // Network shares and removable drives can stall. Never hold the DB lock for this.
    crate::library_files::wait_for(std::time::Duration::from_secs(5), move || {
        for file in &mut files {
            file.check();
        }
        files
    })
    .ok_or_else(|| "ファイルの確認がタイムアウトしました。保存先の接続を確認してください。".into())
}

fn remote_available(app: &AppHandle, root: &Path, remote: &str, library: &str) -> bool {
    !remote.is_empty()
        && require_directory(remote).is_ok()
        && validate_remote(app, root, remote).is_ok()
        && remote_sync::validate_remote_folder(remote, library).is_ok()
}

fn check_remote_source(state: &AppState, remote: &str, id: &str, file: &mut FileChoice) -> bool {
    if file.remote_state != "remote" || !file.path.is_empty() || !file.copy_allowed {
        return false;
    }
    // Older shares sometimes store files directly at the root. A name in that
    // layout alone must not select between different products.
    if Path::new(&file.remote_path).parent() == Some(Path::new(remote)) {
        let unique = database(state).ok().is_some_and(|db| {
            db.query_row(
                "SELECT NOT EXISTS(SELECT 1 FROM product_files
                 WHERE booth_id<>?1 AND filename=?2 COLLATE NOCASE)",
                [id, &file.file],
                |row| row.get::<_, bool>(0),
            )
            .unwrap_or(false)
        });
        if !unique {
            return false;
        }
    }
    file.can_remote_unity_open = extension_library::is_unity_openable(&file.file);
    true
}

// This is presence for the missing filter, never an import or copy capability.
fn remote_edition(file: &FileChoice) -> Option<serde_json::Value> {
    (!file.ambiguous && !file.saved && file.remote_state == "remote" && file.copy_allowed)
        .then(|| serde_json::json!({"file":file.file,"variation":file.variation}))
}

/// Only probe visible, unsaved items, with bounded work on slow shares. Return
/// presence and availability, never a path or permission to open a file.
pub(super) fn remote_hints(
    app: &AppHandle,
    root: &Path,
    state: &AppState,
    request: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let ids = request["ids"]
        .as_array()
        .filter(|ids| !ids.is_empty() && ids.len() <= 16)
        .ok_or("表示中の商品を選び直してください。")?;
    let mut unique = std::collections::HashSet::new();
    for id in ids {
        let id = id
            .as_str()
            .filter(|v| library_files::valid_booth_id(v))
            .ok_or("商品番号を確認してください。")?;
        if !unique.insert(id) {
            return Err("同じ商品が重複しています。".into());
        }
    }
    let settings = db::settings(&*database(state)?)?;
    let remote = &settings.remote_library_folder;
    let mut result = serde_json::Map::new();
    let mut editions = serde_json::Map::new();
    let mut remote_editions = serde_json::Map::new();
    let include_files = request["includeFiles"] == true;
    if remote.is_empty() {
        return Ok(serde_json::json!({"available":false,"items":result}));
    }
    let mut available = remote_available(app, root, remote, &settings.library_folder);
    let start = std::time::Instant::now();
    for id in ids.iter().filter_map(|v| v.as_str()) {
        if !available || start.elapsed() >= std::time::Duration::from_secs(2) {
            break;
        }
        let mut status = "missing";
        let mut names = Vec::new();
        let mut found = Vec::new();
        for mut file in list(state, id)?
            .into_iter()
            .filter(|f| f.copy_allowed && f.path.is_empty())
        {
            if start.elapsed() >= std::time::Duration::from_secs(2) {
                status = "pending";
                break;
            }
            file.probe(Path::new(remote), id);
            if file.remote_state == "unreachable" {
                available = false;
                status = "pending";
                break;
            }
            if check_remote_source(state, remote, id, &mut file)
                && include_files
                && found.len() < 128
                && let Some(edition) = remote_edition(&file)
            {
                found.push(edition);
            }
            if file.can_remote_unity_open {
                status = "unity";
                if !include_files {
                    break;
                }
                names.push(file.file);
                if names.len() >= 128 {
                    break;
                }
            } else if file.remote_state == "remote" && status == "missing" {
                status = "remote";
            }
        }
        if include_files {
            editions.insert(id.into(), serde_json::json!(names));
            remote_editions.insert(id.into(), serde_json::Value::Array(found));
        }
        result.insert(id.into(), serde_json::json!(status));
    }
    let mut reply = serde_json::json!({"available":available,"items":result});
    if include_files {
        reply["unityFiles"] = serde_json::Value::Object(editions);
        reply["remoteEditions"] = serde_json::Value::Object(remote_editions);
    }
    Ok(reply)
}

pub(super) fn remote_files(
    app: &AppHandle,
    root: &Path,
    state: &AppState,
    id: &str,
    remote: &str,
) -> Result<Vec<FileChoice>, String> {
    let mut files = list(state, id)?;
    // An unreachable share must not make ordinary local controls disappear.
    if !files.iter().any(|file| file.copy_allowed) {
        return Ok(files);
    }
    let library = db::settings(&*database(state)?)?.library_folder;
    let mut reachable = remote_available(app, root, remote, &library);
    let local = if reachable {
        file_browser::optional_root(&library)
    } else {
        None
    };
    for file in files.iter_mut().filter(|f| f.copy_allowed) {
        if !reachable {
            file.remote_state = "unreachable";
        } else if !file.path.is_empty()
            && !local.as_ref().is_some_and(|root| {
                file_browser::resolve(Path::new(&file.path))
                    .is_ok_and(|path| path.starts_with(root))
            })
        {
            file.remote_state = "outside";
        } else {
            file.probe(Path::new(remote), id);
            if file.remote_state == "remote" {
                file.superseded = false;
            }
            check_remote_source(state, remote, id, file);
            // A name and size match is not proof of equal content. Reading a
            // whole package over the network requires a separate user action.
            if !file.path.is_empty() {
                file.remote_state = match file.remote_state {
                    "remote" => "both",
                    "missing" => "local",
                    other => other,
                };
            }
            reachable = file.remote_state != "unreachable";
        }
    }
    Ok(files)
}

pub(super) fn verify(
    state: &AppState,
    request: &serde_json::Value,
    path: &str,
) -> Result<String, String> {
    verified_local(state, request, path).map(|choice| choice.stamp)
}

fn verified_local(
    state: &AppState,
    request: &serde_json::Value,
    path: &str,
) -> Result<FileChoice, String> {
    let id = request["id"].as_str().ok_or("未登録のファイルです。")?;
    let choice = list(state, id)?
        .into_iter()
        .find(|f| !f.path.is_empty() && f.path == path)
        .ok_or("未登録のファイルか、保存先・内容が変わりました。再照合してください。")?;
    if request["stamp"]
        .as_str()
        .is_some_and(|stamp| stamp != choice.stamp)
    {
        return Err("ファイルが変わりました。もう一度選択してください。".into());
    }
    Ok(choice)
}

// If a second edition now shares this path, or the registered path only
// resolves under a remote root, keep the ordinary inspected review.
pub(super) fn file_name_direct(
    app: &AppHandle,
    state: &AppState,
    request: &serde_json::Value,
    path: &str,
) -> Result<bool, String> {
    let choice = verified_local(state, request, path)?;
    let (library, _) = crate::commands::library_roots(app)?;
    Ok(!choice.shared_local
        && local_unity_path(path)
        && crate::unity_import::allowed_source(path, &library, "").is_ok_and(|resolved| {
            resolved
                .extension()
                .is_some_and(|ext| ext.to_string_lossy().eq_ignore_ascii_case("unitypackage"))
        }))
}

// A suggested product is never an authorization. Check the unlinked scan
// record before touching the path, including on the second (review) request.
pub(super) fn verify_unlinked(
    state: &AppState,
    request: &serde_json::Value,
    path: &str,
) -> Result<String, String> {
    let changed = "未照合のファイルが変わりました。一覧を読み直してください。";
    let row = &request["unlinked"];
    let name = row["filename"].as_str().ok_or(changed)?;
    let size = row["size"].as_i64().filter(|n| *n >= 0).ok_or(changed)?;
    let folder = row["isDir"].as_bool().ok_or(changed)?;
    let source = file_browser::requested_path(path, "")?;
    if source.to_str() != Some(path)
        || source.file_name().and_then(|n| n.to_str()) != Some(name)
        || !db::still_unlinked(&*database(state)?, path, name, size, folder)?
    {
        return Err(changed.into());
    }
    let meta = std::fs::symlink_metadata(&source).map_err(|_| changed)?;
    if !(folder && meta.is_dir() || !folder && meta.is_file() && meta.len() == size as u64) {
        return Err(changed.into());
    }
    let stamp = format!("{}:{:?}", meta.len(), meta.modified().ok());
    let package = !folder
        && library_files::filename_extension(name)
            .is_some_and(|ext| ext.eq_ignore_ascii_case("unitypackage"));
    if !unlinked_action(request, package, &stamp) {
        return Err(
            "未照合のファイルを選び直してください。Unity パッケージは検査が必要です。".into(),
        );
    }
    Ok(stamp)
}

fn unlinked_action(request: &serde_json::Value, package: bool, stamp: &str) -> bool {
    let unsupported = ["id", "projectId", "remoteSource", "checkFolder", "entry", "reveal"];
    if unsupported.iter().any(|key| request.get(key).is_some())
        || !request["target"].is_null()
        || request.get("direct").is_some_and(|v| v != false)
    {
        return false;
    }
    let association = request["useAssociation"] == true;
    match request["op"].as_str() {
        Some("local") => !package && request.get("useAssociation").is_none(),
        Some("packages") => package && association,
        Some("inspect") => {
            package
                && association
                && request["entries"] == serde_json::json!([""])
                && request["stamp"] == stamp
        }
        _ => false,
    }
}

pub(super) fn no_library(settings: &crate::model::Settings) -> bool {
    settings.library_folder.is_empty() && settings.remote_library_folder.is_empty()
}

// Restoring a trial's local library is an explicit choice. Never promote a
// share, a volume root or an unverified file's parent to a library root.
pub(super) fn local_unity_path(value: &str) -> bool {
    let path = Path::new(value);
    #[cfg(windows)]
    if !matches!(path.components().next(), Some(std::path::Component::Prefix(p))
        if matches!(p.kind(), std::path::Prefix::Disk(_)))
    {
        return false;
    }
    path.is_absolute() && path.parent().is_some() && !value.starts_with("//")
}

pub(super) fn verify_unity_folder(
    state: &AppState,
    source: &serde_json::Value,
    folder: &str,
) -> Result<(), String> {
    let invalid = "選んだ配布ファイルを確認できません。もう一度選び直してください。";
    let path = source["path"].as_str().ok_or(invalid)?;
    if !local_unity_path(path)
        || source.get("remoteSource").is_some()
        || source["stamp"].as_str().is_none_or(str::is_empty)
    {
        return Err(invalid.into());
    }
    verify(state, source, path)?;
    require_directory(folder)?;
    crate::unity_import::allowed_source(path, folder, "")
        .map_err(|_| "この配布ファイルが入っている保存先を選んでください。")?;
    Ok(())
}

/// Resolve the same edition again before both the package listing and the
/// review. Do not fall back to a new root, a local copy or a different edition.
pub(super) fn verify_unity(
    app: &AppHandle,
    root: &Path,
    state: &AppState,
    request: &serde_json::Value,
    path: &str,
) -> Result<String, String> {
    let Some(source) = request.get("remoteSource") else {
        return verify(state, request, path);
    };
    let changed = "リモートの配布ファイルが変わりました。保存先と版を確認して選び直してください。";
    let id = request["id"].as_str().ok_or(changed)?;
    let settings = db::settings(&*database(state)?)?;
    let remote = &settings.remote_library_folder;
    if remote.is_empty() || source["root"] != *remote || path.is_empty() {
        return Err(changed.into());
    }
    let mut file = list(state, id)?
        .into_iter()
        .find(|f| {
            f.copy_allowed
                && f.path.is_empty()
                && source["file"] == f.file
                && source["variation"] == f.variation
                && source["downloadId"] == f.download_id
        })
        .ok_or(changed)?;
    if !remote_available(app, root, remote, &settings.library_folder) {
        return Err("リモートの保存先に接続できません。接続を確認してやり直してください。".into());
    }
    file.probe(Path::new(remote), id);
    check_remote_source(state, remote, id, &mut file);
    if !file.can_remote_unity_open
        || file.remote_path != path
        || request["stamp"] != file.remote_stamp
    {
        return Err(changed.into());
    }
    Ok(file.remote_stamp)
}

pub(super) fn verify_copy(
    state: &AppState,
    request: &serde_json::Value,
    push: bool,
) -> Result<FileChoice, String> {
    let id = request["id"].as_str().ok_or("商品を確認してください。")?;
    let mut choice = list(state, id)?
        .into_iter()
        .find(|f| {
            f.copy_allowed && request["file"] == f.file && request["variation"] == f.variation
        })
        .ok_or("コピーする版を特定できません。同名のファイルがないか確認してください。")?;
    if push == choice.path.is_empty()
        || request["path"] != choice.path
        || request["stamp"] != choice.stamp
    {
        return Err("コピー元か保存先のファイルが変わりました。もう一度選択してください。".into());
    }
    if push {
        let library = request["folder"]
            .as_str()
            .ok_or("保存先を指定してください。")?;
        let local = file_browser::optional_root(library).ok_or("保存先を確認してください。")?;
        let source = file_browser::resolve(Path::new(&choice.path))?;
        if !source.starts_with(&local) || library_files::runs_when_opened(&source) {
            return Err("ライブラリ内にあるアセットのファイルを選んでください。".into());
        }
    }
    if !push || request["op"] == "compareRemote" {
        let remote = request["remote"]
            .as_str()
            .ok_or("リモートを指定してください。")?;
        choice.probe(Path::new(remote), id);
        if choice.remote_state != "remote"
            || request["remotePath"] != choice.remote_path
            || request["remoteStamp"] != choice.remote_stamp
        {
            return Err("リモートのファイルが変わりました。もう一度確認してください。".into());
        }
    }
    Ok(choice)
}

pub(super) async fn compare_remote(
    state: &AppState,
    request: &serde_json::Value,
    choice: FileChoice,
) -> Result<bool, String> {
    let equal = tokio::task::spawn_blocking(move || {
        library_files::same_contents(Path::new(&choice.path), Path::new(&choice.remote_path))
    })
    .await
    .map_err(|_| "照合を完了できませんでした。")?
    .map_err(|_| "ファイルを読み取れません。保存先と接続を確認してください。")?;
    // Do not report the result for a file replaced during a long read.
    verify_copy(state, request, true)?;
    Ok(equal)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unlinked_package_requires_a_current_single_file_review() {
        use serde_json::json;
        let local = json!({"op":"local"});
        assert!(unlinked_action(&local, false, "v1"));
        assert!(!unlinked_action(&local, true, "v1"));
        let mut review = json!({"op":"inspect","entries":[""],"useAssociation":true,
            "direct":false,"target":null,"stamp":"v1"});
        assert!(unlinked_action(&review, true, "v1"));
        assert!(!unlinked_action(&review, false, "v1"));
        assert!(!unlinked_action(&review, true, "v2"));
        review["entries"] = json!(["", "extra"]);
        assert!(!unlinked_action(&review, true, "v1"));
    }

    fn source(remote: bool) -> FileChoice {
        FileChoice {
            file: "Cape.zip".into(),
            path: if remote {
                String::new()
            } else {
                "local/Cape.zip".into()
            },
            remote_path: "share/Cape.zip".into(),
            remote_state: "remote",
            can_unity_open: !remote,
            can_remote_unity_open: remote,
            verified_bytes: Some(512),
            verified_modified: Some(123),
            package_entries: vec![],
            stamp: "local".into(),
            remote_stamp: "remote".into(),
            saved: !remote,
            superseded: false,
            variation: String::new(),
            download_id: String::new(),
            size: None,
            supported: true,
            copy_allowed: true,
            ambiguous: false,
            local_only: false,
            shared_local: false,
        }
    }

    #[test]
    fn remote_filter_reports_only_verified_unsaved_editions_without_paths() {
        let mut file = source(true);
        file.file = "Hat.vrm".into();
        file.variation = "青".into();
        file.can_remote_unity_open = false;
        assert_eq!(
            remote_edition(&file),
            Some(serde_json::json!({"file":"Hat.vrm","variation":"青"}))
        );
        file.ambiguous = true;
        assert!(remote_edition(&file).is_none());
        file.ambiguous = false;
        file.saved = true;
        assert!(remote_edition(&file).is_none());
        file.saved = false;
        file.copy_allowed = false;
        assert!(remote_edition(&file).is_none());
        file.copy_allowed = true;
        file.remote_state = "mismatch";
        assert!(remote_edition(&file).is_none());
    }

    #[test]
    fn shared_local_survives_a_stale_edition_size_without_changing_availability() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("Cape.zip");
        std::fs::write(&path, b"abc").unwrap();
        let mut files = [
            FileChoice {
                path: path.to_string_lossy().into_owned(),
                variation: "A".into(),
                size: Some(3),
                ..source(false)
            },
            FileChoice {
                path: path.to_string_lossy().into_owned(),
                variation: "B".into(),
                size: Some(4),
                ..source(false)
            },
            FileChoice {
                path: temp
                    .path()
                    .join("other/Cape.zip")
                    .to_string_lossy()
                    .into_owned(),
                ..source(false)
            },
            source(true),
            source(true),
        ];
        mark_shared_local(&mut files);
        files[0].check();
        files[1].check();
        let rows = serde_json::to_value(&files).unwrap();
        assert_eq!(rows[0]["sharedLocal"], true);
        assert_eq!(rows[1]["sharedLocal"], true);
        assert_eq!(rows[0]["path"], path.to_str().unwrap());
        assert_eq!(rows[1]["path"], "");
        for index in 2..files.len() {
            assert!(rows[index].get("sharedLocal").is_none());
        }
    }

    #[cfg(windows)]
    #[test]
    fn shared_local_uses_windows_case_and_separators_for_all_registrations() {
        let mut files = [
            r"C:\Assets\Cape.zip",
            "c:/ASSETS/cape.zip",
            "C:/Assets/CAPE.ZIP",
        ]
        .map(|path| FileChoice {
            path: path.into(),
            ..source(false)
        });
        mark_shared_local(&mut files);
        assert!(files.iter().all(|file| file.shared_local));
    }

    #[test]
    fn source_hints_use_only_the_current_verified_location_and_metadata() {
        let temp = tempfile::tempdir().unwrap();
        let index = temp.path().join("index.sqlite");
        assert!(read_package_entries(&index, "123", &mut [source(false)]).is_none());
        assert!(!index.exists());
        let db = crate::unity_index_store::open(&index).unwrap();
        db.execute_batch(
            "INSERT INTO packages(source_path, entry, booth_id, size, modified, file_count, complete)
             VALUES('local/Cape.zip','A/Cape.unitypackage','123',512,123,1,1),
                   ('local/Cape.zip','B/Cape.unitypackage','123',512,123,1,1),
                   ('share/Cape.zip','Lite/Cape.unitypackage','123',512,123,1,1);",
        ).unwrap();
        let read = |mut file: FileChoice| {
            let _ = read_package_entries(&index, "123", std::slice::from_mut(&mut file));
            file.package_entries
        };
        assert_eq!(
            read(source(false)),
            ["A/Cape.unitypackage", "B/Cape.unitypackage"]
        );
        assert_eq!(read(source(true)), ["Lite/Cape.unitypackage"]);
        assert!(
            read(FileChoice {
                can_remote_unity_open: false,
                ..source(true)
            })
            .is_empty()
        );
        assert!(
            read(FileChoice {
                verified_modified: None,
                ..source(false)
            })
            .is_empty()
        );
        for damage in [
            "size=500",
            "modified=124",
            "booth_id='456'",
            "file_count=0",
            "failed=1",
            "complete=0",
            "loose=1",
            "entry=''",
            "entry='../x.unitypackage'",
            "entry='x.txt'",
        ] {
            db.execute_batch(&format!(
                "UPDATE packages SET {damage} WHERE entry='A/Cape.unitypackage';"
            ))
            .unwrap();
            assert!(read(source(false)).is_empty(), "{damage}");
            db.execute_batch("DELETE FROM packages WHERE entry NOT IN ('B/Cape.unitypackage','Lite/Cape.unitypackage');
                INSERT INTO packages(source_path, entry, booth_id, size, modified, file_count, complete)
                VALUES('local/Cape.zip','A/Cape.unitypackage','123',512,123,1,1);").unwrap();
        }
        for i in 2..=MAX_HINT_ENTRIES {
            db.execute(
                "INSERT INTO packages(source_path, entry, booth_id, size, modified, file_count, complete)
                 VALUES('local/Cape.zip',?1,'123',512,123,1,1)",
                [format!("{i}.unitypackage")],
            ).unwrap();
        }
        assert!(read(source(false)).is_empty());
        db.execute_batch("PRAGMA user_version = 0;").unwrap();
        assert!(read(source(true)).is_empty());
    }
}
