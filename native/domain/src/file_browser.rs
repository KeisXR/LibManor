//! Read-only listing for the right panel's file tab.
//!
//! Nothing here writes, moves or deletes. Directory entries are read with `symlink_metadata`,
//! so a symlink or junction in a listing is shown as a link and never followed. A typed path
//! is resolved once with `canonicalize` and the resolved path is what the tab shows. Paths with
//! `..` are refused rather than resolved, and relative paths are refused. Zip files are read
//! from their central directory only; no entry is decompressed or extracted.
//! Names and paths are never written to logs.

pub use crate::archive::reader::{checked_zip, read_zip};
pub use crate::archive::{ZipEntryView, display_zip_path};
use crate::library_files::{same_path, valid_booth_id, wait_for, without_verbatim_prefix};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

/// Entries shown for one folder. More than this is reported as `truncated`.
pub const MAX_DIR_ENTRIES: usize = 2000;
/// A shared folder that stops answering ends the listing instead of freezing the tab.
pub const LIST_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum EntryKind {
    Dir,
    File,
    /// Symlink or junction. Shown, never followed.
    Link,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntryView {
    pub name: String,
    pub kind: EntryKind,
    /// File size in bytes. Folders and links have none.
    pub size: Option<u64>,
    // Reuse the directory enumeration's metadata. Only the desktop channel
    // adds an actionable source after checking roots and registrations.
    #[cfg(feature = "file-stamps")]
    #[serde(skip)]
    pub stamp: Option<String>,
    /// A unique registered file inside the library. Never inferred from a folder
    /// name or display category. The caller still revalidates the file on use.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unity_product: Option<String>,
    /// Shown next to the name as `name（title）`. The name on disk is never changed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<EntryLabel>,
}

/// A product title from the local DB, for display only. Never sent anywhere or logged.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryLabel {
    pub title: String,
    /// BOOTH's age-restriction flag. The tab shows the same「R-18」badge as the library list.
    pub adult: bool,
    /// Product ID for jumping from the file tab to the product in the library.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub booth_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirListing {
    /// The resolved folder, without the Windows `\\?\` prefix.
    pub path: String,
    pub parent: Option<String>,
    /// The configured library folder, resolved, when it exists.
    pub library: Option<String>,
    /// The configured remote library folder, resolved, when it answers.
    pub remote: Option<String>,
    /// `path` is the library folder or inside it.
    pub inside_library: bool,
    pub entries: Vec<DirEntryView>,
    pub truncated: bool,
    /// The open folder's own label, when it is a product folder.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<EntryLabel>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ZipListing {
    pub path: String,
    #[cfg(feature = "file-stamps")]
    #[serde(skip)]
    pub stamp: Option<String>,
    pub library: Option<String>,
    pub remote: Option<String>,
    pub entries: Vec<ZipEntryView>,
    pub truncated: bool,
}

pub const NO_LIBRARY: &str = "ライブラリフォルダが設定されていません。設定で選ぶか、上の欄にフォルダのパスを入力してください";
pub const NOT_ABSOLUTE: &str = "フォルダの場所は、ドライブや / から始まるパスで入力してください";
pub const PARENT_PART: &str = "「..」を含むパスは開けません。上の階層へは「上へ」を使ってください";
pub const NOT_FOUND: &str = "このパスは見つかりません";
pub const NO_ANSWER: &str = "フォルダが応答しません。接続を確認してからもう一度";

/// Accepts what a user pastes: surrounding spaces or quotes ("Copy as path" on Windows).
fn clean_input(raw: &str) -> &str {
    let trimmed = raw.trim();
    let unquoted = trimmed
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
        .unwrap_or(trimmed);
    unquoted.trim()
}

/// Lexical checks before touching the disk.
pub fn requested_path(raw: &str, library: &str) -> Result<PathBuf, String> {
    let text = clean_input(raw);
    let text = if text.is_empty() {
        library.trim()
    } else {
        text
    };
    if text.is_empty() {
        return Err(NO_LIBRARY.into());
    }
    let path = PathBuf::from(text);
    if path
        .components()
        .any(|part| matches!(part, Component::ParentDir))
    {
        return Err(PARENT_PART.into());
    }
    if !path.is_absolute() {
        return Err(NOT_ABSOLUTE.into());
    }
    Ok(path)
}

pub fn resolve(path: &Path) -> Result<PathBuf, String> {
    let owned = path.to_path_buf();
    match wait_for(LIST_TIMEOUT, move || std::fs::canonicalize(&owned)) {
        None => Err(NO_ANSWER.into()),
        Some(Ok(path)) => Ok(without_verbatim_prefix(&path)),
        Some(Err(_)) => Err(NOT_FOUND.into()),
    }
}

fn metadata(path: &Path) -> Result<std::fs::Metadata, String> {
    let path = path.to_path_buf();
    match wait_for(LIST_TIMEOUT, move || std::fs::metadata(path)) {
        None => Err(NO_ANSWER.into()),
        Some(Err(_)) => Err(NOT_FOUND.into()),
        Some(Ok(meta)) => Ok(meta),
    }
}

/// A configured root that may be missing or offline. Never fails the listing.
pub fn optional_root(value: &str) -> Option<PathBuf> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    let path = Path::new(value);
    if !path.is_absolute() {
        return None;
    }
    resolve(path)
        .ok()
        .filter(|path| metadata(path).is_ok_and(|kind| kind.is_dir()))
}

fn display(path: &Path) -> String {
    path.display().to_string()
}

#[cfg(feature = "file-stamps")]
pub fn file_stamp(path: &Path, meta: &std::fs::Metadata) -> Option<String> {
    use std::hash::{DefaultHasher, Hash, Hasher};
    if !meta.is_file() || meta.is_symlink() || path.to_str().is_none() {
        return None;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return None;
        }
    }
    // The path distinguishes equal-sized siblings with the same timestamp.
    // This is a change detector only, never proof of access.
    let mut key = DefaultHasher::new();
    path.hash(&mut key);
    Some(format!(
        "{}:{:?}:{:x}",
        meta.len(),
        meta.modified().ok()?,
        key.finish()
    ))
}

fn read_entries(dir: PathBuf) -> std::io::Result<(Vec<DirEntryView>, bool)> {
    let mut entries = Vec::new();
    let mut truncated = false;
    for entry in std::fs::read_dir(&dir)? {
        let Ok(entry) = entry else { continue };
        if entries.len() >= MAX_DIR_ENTRIES {
            truncated = true;
            break;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        // `DirEntry::file_type` does not follow links, same as `symlink_metadata`.
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let (kind, metadata) = if file_type.is_symlink() {
            (EntryKind::Link, None)
        } else if file_type.is_dir() {
            (EntryKind::Dir, None)
        } else {
            (EntryKind::File, entry.metadata().ok())
        };
        entries.push(DirEntryView {
            name,
            kind,
            size: metadata.as_ref().map(|meta| meta.len()),
            #[cfg(feature = "file-stamps")]
            stamp: metadata
                .as_ref()
                .and_then(|meta| file_stamp(&entry.path(), meta)),
            unity_product: None,
            label: None,
        });
    }
    sort_entries(&mut entries);
    Ok((entries, truncated))
}

/// Folders first, then by name without case. Same order on every platform.
pub fn sort_entries(entries: &mut [DirEntryView]) {
    entries.sort_by(|left, right| {
        let rank = |entry: &DirEntryView| u8::from(entry.kind != EntryKind::Dir);
        rank(left)
            .cmp(&rank(right))
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
            .then_with(|| left.name.cmp(&right.name))
    });
}

/// Lists one folder. An empty `raw` opens the library folder.
pub fn list_directory(raw: &str, library: &str, remote: &str) -> Result<DirListing, String> {
    let requested = requested_path(raw, library)?;
    let resolved = resolve(&requested)?;
    if !metadata(&resolved)?.is_dir() {
        return Err("フォルダではありません".into());
    }
    let read_from = resolved.clone();
    let (entries, truncated) = match wait_for(LIST_TIMEOUT, move || read_entries(read_from)) {
        None => return Err(NO_ANSWER.into()),
        Some(Err(_)) => return Err("このフォルダの中身を読めません".into()),
        Some(Ok(result)) => result,
    };
    let library_root = optional_root(library);
    let remote_root = optional_root(remote);
    let inside_library = library_root
        .as_ref()
        .is_some_and(|root| resolved.starts_with(root));
    Ok(DirListing {
        path: display(&resolved),
        parent: resolved.parent().map(display),
        library: library_root.as_deref().map(display),
        remote: remote_root.as_deref().map(display),
        inside_library,
        entries,
        truncated,
        label: None,
    })
}

/// Which product each name belongs to, for labels. Folder names are only read as product IDs
/// inside the library or the remote library, where folders are `{root}/{booth_id}`; a numbered
/// folder elsewhere is left alone. Files match a scan link or a recorded download path exactly,
/// anywhere, except inside the folder of that same product, where the folder already says it.
struct LabelPlan {
    folder: Option<String>,
    entries: Vec<Option<String>>,
}

fn inside_roots(listing: &DirListing) -> bool {
    let path = Path::new(&listing.path);
    [&listing.library, &listing.remote]
        .into_iter()
        .flatten()
        .any(|root| path.starts_with(root))
}

fn name_key(name: &str) -> String {
    if cfg!(windows) {
        name.to_lowercase()
    } else {
        name.to_owned()
    }
}

fn label_plan(listing: &DirListing, linked: &[(String, String)]) -> LabelPlan {
    let here = Path::new(&listing.path);
    let roots = inside_roots(listing);
    let is_root = [&listing.library, &listing.remote]
        .into_iter()
        .flatten()
        .any(|root| same_path(here, Path::new(root)));
    let folder_name = here
        .file_name()
        .map(|name| name.to_string_lossy().into_owned());
    let folder = folder_name.filter(|name| roots && !is_root && valid_booth_id(name));
    let mut files = HashMap::new();
    if listing
        .entries
        .iter()
        .any(|entry| entry.kind == EntryKind::File)
    {
        for (path, booth_id) in linked {
            let path = Path::new(path);
            let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
                continue;
            };
            if !same_path(parent, here) {
                continue;
            }
            // The download and the scan may agree on the same file. If they
            // disagree there is no safe default, regardless of SQL row order.
            files
                .entry(name_key(&name.to_string_lossy()))
                .and_modify(|id| {
                    if *id != Some(booth_id) {
                        *id = None;
                    }
                })
                .or_insert(Some(booth_id));
        }
    }
    let entries = listing
        .entries
        .iter()
        .map(|entry| match entry.kind {
            EntryKind::Dir if roots && valid_booth_id(&entry.name) => Some(entry.name.clone()),
            EntryKind::File => files
                .get(&name_key(&entry.name))
                .copied()
                .flatten()
                .cloned(),
            _ => None,
        })
        .collect();
    LabelPlan { folder, entries }
}

/// Product IDs whose titles the listing needs. The caller looks them up in the DB.
pub fn label_ids(listing: &DirListing, linked: &[(String, String)]) -> Vec<String> {
    let plan = label_plan(listing, linked);
    let mut ids: Vec<String> = plan
        .folder
        .into_iter()
        .chain(plan.entries.into_iter().flatten())
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

/// Adds `label` to entries with a known title. Names, paths and order stay as they are.
pub fn apply_labels(
    listing: &mut DirListing,
    linked: &[(String, String)],
    titles: &HashMap<String, EntryLabel>,
) {
    let plan = label_plan(listing, linked);
    let attach = |id: String| {
        titles.get(&id).cloned().map(|mut label| {
            if label.booth_id.is_none() {
                label.booth_id = Some(id);
            }
            label
        })
    };
    listing.label = plan.folder.clone().and_then(&attach);
    for (entry, id) in listing.entries.iter_mut().zip(plan.entries) {
        entry.unity_product = id
            .as_ref()
            .filter(|id| {
                listing.inside_library
                    && entry.kind == EntryKind::File
                    && titles.contains_key(*id)
                    && crate::unity_import::is_unity_openable(&entry.name)
            })
            .cloned();
        entry.label = id
            .filter(|id| entry.kind != EntryKind::File || Some(id) != plan.folder.as_ref())
            .and_then(&attach);
    }
}

/// Lists a zip file's entries without extracting anything.
pub fn list_zip(raw: &str, library: &str, remote: &str) -> Result<ZipListing, String> {
    let requested = requested_path(raw, "")?;
    if !crate::archive::supported(&requested) {
        return Err("ZIP・7z・RAR ファイルではありません".into());
    }
    let resolved = resolve(&requested)?;
    let meta = metadata(&resolved)?;
    if !meta.is_file() {
        return Err("ZIP・7z・RAR ファイルではありません".into());
    }
    let read_from = resolved.clone();
    let (entries, truncated) = match wait_for(LIST_TIMEOUT, move || read_zip(read_from)) {
        None => return Err(NO_ANSWER.into()),
        Some(result) => result?,
    };
    Ok(ZipListing {
        path: display(&resolved),
        #[cfg(feature = "file-stamps")]
        stamp: file_stamp(&resolved, &meta),
        library: optional_root(library).as_deref().map(display),
        remote: optional_root(remote).as_deref().map(display),
        entries,
        truncated,
    })
}
