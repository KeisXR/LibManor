//! Read-only listing for the right panel's file tab.
//!
//! Nothing here writes, moves or deletes. Directory entries are read with `symlink_metadata`,
//! so a symlink or junction in a listing is shown as a link and never followed. A typed path
//! is resolved once with `canonicalize` and the resolved path is what the tab shows. Paths with
//! `..` are refused rather than resolved, and relative paths are refused. Zip files are read
//! from their central directory only; no entry is decompressed or extracted.
//! Names and paths are never written to logs.

use crate::library_files::{same_path, valid_booth_id, wait_for, without_verbatim_prefix};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::Duration;

/// Entries shown for one folder. More than this is reported as `truncated`.
pub(crate) const MAX_DIR_ENTRIES: usize = 2000;
/// Entries read from one zip file.
pub(crate) const MAX_ZIP_ENTRIES: usize = 5000;
/// Entries a zip may declare before it is refused unread. The zip reader parses the whole
/// central directory before `MAX_ZIP_ENTRIES` applies, and the listing's timeout only stops
/// waiting for it, so the declared size is checked first. Asset zips hold far fewer.
pub(crate) const MAX_ZIP_DECLARED_ENTRIES: u64 = 200_000;
/// Central directory bytes a zip may declare (names, sizes and offsets of its entries).
pub(crate) const MAX_ZIP_DIRECTORY_BYTES: u64 = 64 * 1024 * 1024;
/// A longer entry path is cut for display.
const MAX_ZIP_NAME_CHARS: usize = 400;
/// A shared folder that stops answering ends the listing instead of freezing the tab.
pub(crate) const LIST_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum EntryKind {
    Dir,
    File,
    /// Symlink or junction. Shown, never followed.
    Link,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DirEntryView {
    pub name: String,
    pub kind: EntryKind,
    /// File size in bytes. Folders and links have none.
    pub size: Option<u64>,
    /// Shown next to the name as `name（title）`. The name on disk is never changed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<EntryLabel>,
}

/// A product title from the local DB, for display only. Never sent anywhere or logged.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EntryLabel {
    pub title: String,
    /// BOOTH's age-restriction flag. The tab shows the same「R-18」badge as the library list.
    pub adult: bool,
    /// Product ID for jumping from the file tab to the product in the library.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub booth_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DirListing {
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ZipEntryView {
    /// `/`-separated path inside the archive, without a leading `/`.
    pub path: String,
    pub dir: bool,
    pub size: u64,
    /// パッケージを含まない zip で、Unity に包んで渡せる素材。
    pub unity_loose: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ZipListing {
    pub path: String,
    pub library: Option<String>,
    pub remote: Option<String>,
    pub entries: Vec<ZipEntryView>,
    pub truncated: bool,
}

const NO_LIBRARY: &str = "ライブラリフォルダが設定されていません。設定で選ぶか、上の欄にフォルダのパスを入力してください";
const NOT_ABSOLUTE: &str = "フォルダの場所は、ドライブや / から始まるパスで入力してください";
const PARENT_PART: &str = "「..」を含むパスは開けません。上の階層へは「上へ」を使ってください";
const NOT_FOUND: &str = "このパスは見つかりません";
pub(crate) const NO_ANSWER: &str = "フォルダが応答しません。接続を確認してからもう一度";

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
pub(crate) fn requested_path(raw: &str, library: &str) -> Result<PathBuf, String> {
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

pub(crate) fn resolve(path: &Path) -> Result<PathBuf, String> {
    let owned = path.to_path_buf();
    match wait_for(LIST_TIMEOUT, move || std::fs::canonicalize(&owned)) {
        None => Err(NO_ANSWER.into()),
        Some(Ok(path)) => Ok(without_verbatim_prefix(&path)),
        Some(Err(_)) => Err(NOT_FOUND.into()),
    }
}

fn file_type(path: &Path) -> Result<std::fs::FileType, String> {
    let path = path.to_path_buf();
    match wait_for(LIST_TIMEOUT, move || std::fs::metadata(path)) {
        None => Err(NO_ANSWER.into()),
        Some(Err(_)) => Err(NOT_FOUND.into()),
        Some(Ok(meta)) => Ok(meta.file_type()),
    }
}

/// A configured root that may be missing or offline. Never fails the listing.
pub(crate) fn optional_root(value: &str) -> Option<PathBuf> {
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
        .filter(|path| file_type(path).is_ok_and(|kind| kind.is_dir()))
}

fn display(path: &Path) -> String {
    path.display().to_string()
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
        let (kind, size) = if file_type.is_symlink() {
            (EntryKind::Link, None)
        } else if file_type.is_dir() {
            (EntryKind::Dir, None)
        } else {
            let size = entry.metadata().ok().map(|meta| meta.len());
            (EntryKind::File, size)
        };
        entries.push(DirEntryView {
            name,
            kind,
            size,
            label: None,
        });
    }
    sort_entries(&mut entries);
    Ok((entries, truncated))
}

/// Folders first, then by name without case. Same order on every platform.
pub(crate) fn sort_entries(entries: &mut [DirEntryView]) {
    entries.sort_by(|left, right| {
        let rank = |entry: &DirEntryView| u8::from(entry.kind != EntryKind::Dir);
        rank(left)
            .cmp(&rank(right))
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
            .then_with(|| left.name.cmp(&right.name))
    });
}

/// Lists one folder. An empty `raw` opens the library folder.
pub(crate) fn list_directory(raw: &str, library: &str, remote: &str) -> Result<DirListing, String> {
    let requested = requested_path(raw, library)?;
    let resolved = resolve(&requested)?;
    if !file_type(&resolved)?.is_dir() {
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

fn same_name(left: &str, right: &str) -> bool {
    if cfg!(windows) {
        left.to_lowercase() == right.to_lowercase()
    } else {
        left == right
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
    let files: Vec<(String, &str)> = if listing
        .entries
        .iter()
        .any(|entry| entry.kind == EntryKind::File)
    {
        linked
            .iter()
            .filter_map(|(path, booth_id)| {
                let path = Path::new(path);
                let parent = path.parent()?;
                if !same_path(parent, here) {
                    return None;
                }
                Some((
                    path.file_name()?.to_string_lossy().into_owned(),
                    booth_id.as_str(),
                ))
            })
            .collect()
    } else {
        Vec::new()
    };
    let entries = listing
        .entries
        .iter()
        .map(|entry| match entry.kind {
            EntryKind::Dir if roots && valid_booth_id(&entry.name) => Some(entry.name.clone()),
            EntryKind::File => files
                .iter()
                .find(|(name, _)| same_name(name, &entry.name))
                .map(|(_, booth_id)| booth_id.to_string())
                .filter(|booth_id| folder.as_deref() != Some(booth_id.as_str())),
            _ => None,
        })
        .collect();
    LabelPlan { folder, entries }
}

/// Product IDs whose titles the listing needs. The caller looks them up in the DB.
pub(crate) fn label_ids(listing: &DirListing, linked: &[(String, String)]) -> Vec<String> {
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
pub(crate) fn apply_labels(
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
    listing.label = plan.folder.and_then(&attach);
    for (entry, id) in listing.entries.iter_mut().zip(plan.entries) {
        entry.label = id.and_then(&attach);
    }
}

/// zip decodes names without the UTF-8 flag as CP437, but on Japanese Windows they are
/// usually Shift_JIS. Valid UTF-8 (Mac, 7-Zip, flagged names) is kept as is; anything that is
/// neither falls back to the zip crate's own decoding.
pub(crate) fn decode_zip_name(raw: &[u8], fallback: &str) -> String {
    if raw.is_ascii() {
        return fallback.to_string();
    }
    if let Ok(text) = std::str::from_utf8(raw) {
        return text.to_string();
    }
    let (text, _, had_errors) = encoding_rs::SHIFT_JIS.decode(raw);
    if had_errors {
        fallback.to_string()
    } else {
        text.into_owned()
    }
}

/// 一覧・選択・索引で共有する書庫内の識別子。OS のパスには直接使わない。
pub(crate) fn clean_zip_path(name: &str) -> String {
    name.replace('\\', "/")
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect::<Vec<_>>()
        .join("/")
}

const NOT_A_ZIP: &str = "zip として読めません。壊れているか、別の形式です";
const ZIP_TOO_LARGE: &str = "zip の中身が多すぎるため、一覧を表示できません";

fn le16(bytes: &[u8], at: usize) -> u64 {
    u64::from(u16::from_le_bytes([bytes[at], bytes[at + 1]]))
}

fn le32(bytes: &[u8], at: usize) -> u64 {
    u64::from(u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap()))
}

fn le64(bytes: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(bytes[at..at + 8].try_into().unwrap())
}

fn read_at<R: Read + Seek>(reader: &mut R, at: u64, buf: &mut [u8]) -> std::io::Result<()> {
    reader.seek(SeekFrom::Start(at))?;
    reader.read_exact(buf)
}

#[derive(Debug)]
struct ZipDirectory {
    offset: u64,
    bytes: Vec<u8>,
    entries: usize,
}

/// 目次と終端を同じスナップショットで検証する。分割・自己展開・末尾の余剰データは扱わない。
fn zip_directory_ok<R: Read + Seek>(reader: &mut R) -> Result<ZipDirectory, String> {
    const EOCD: u32 = 0x0605_4b50;
    const LOCATOR: u32 = 0x0706_4b50;
    const EOCD64: u32 = 0x0606_4b50;
    const EOCD_LEN: usize = 22;
    const CENTRAL_HEADER_LEN: u64 = 46;
    let io = |_: std::io::Error| NOT_A_ZIP.to_string();
    let len = reader.seek(SeekFrom::End(0)).map_err(io)?;
    if len < EOCD_LEN as u64 {
        return Err(NOT_A_ZIP.into());
    }
    let tail_len = len.min(EOCD_LEN as u64 + u64::from(u16::MAX));
    let tail_start = len - tail_len;
    let mut tail = vec![0u8; tail_len as usize];
    read_at(reader, tail_start, &mut tail).map_err(io)?;
    let mut candidates = (0..=tail.len() - EOCD_LEN).filter(|&at| {
        le32(&tail, at) == u64::from(EOCD)
            && at + EOCD_LEN + le16(&tail, at + 20) as usize == tail.len()
    });
    let at = candidates.next().ok_or(NOT_A_ZIP)?;
    let record = &tail[at..at + EOCD_LEN];
    if candidates.next().is_some() || le32(record, 4) != 0 || le16(record, 8) != le16(record, 10) {
        return Err(NOT_A_ZIP.into());
    }
    let eocd_pos = tail_start + at as u64;
    let mut end = eocd_pos;
    let mut entries = le16(record, 10);
    let mut size = le32(record, 12);
    let mut offset = le32(record, 16);
    let mut footer = Vec::new();
    if entries == 0xFFFF || offset == 0xFFFF_FFFF {
        let mut locator = [0u8; 20];
        if eocd_pos >= 20
            && read_at(reader, eocd_pos - 20, &mut locator).is_ok()
            && le32(&locator, 0) == u64::from(LOCATOR)
        {
            end = le64(&locator, 8);
            let mut zip64 = [0u8; 56];
            if end.checked_add(76) != Some(eocd_pos)
                || le32(&locator, 4) != 0
                || le32(&locator, 16) != 1
            {
                return Err(NOT_A_ZIP.into());
            }
            read_at(reader, end, &mut zip64).map_err(io)?;
            if le32(&zip64, 0) != u64::from(EOCD64)
                || le64(&zip64, 4) != 44
                || le64(&zip64, 16) != 0
                || le64(&zip64, 24) != le64(&zip64, 32)
                || (entries != 0xFFFF && entries != le64(&zip64, 32))
                || (size != 0xFFFF_FFFF && size != le64(&zip64, 40))
                || (offset != 0xFFFF_FFFF && offset != le64(&zip64, 48))
            {
                return Err(NOT_A_ZIP.into());
            }
            entries = le64(&zip64, 32);
            size = le64(&zip64, 40);
            offset = le64(&zip64, 48);
            footer.extend(zip64);
            footer.extend(locator);
        }
    }
    if entries > MAX_ZIP_DECLARED_ENTRIES || size > MAX_ZIP_DIRECTORY_BYTES {
        return Err(ZIP_TOO_LARGE.into());
    }
    if offset.checked_add(size) != Some(end) || entries * CENTRAL_HEADER_LEN > size {
        return Err(NOT_A_ZIP.into());
    }
    let mut bytes = Vec::with_capacity(size as usize + footer.len() + tail.len() - at);
    bytes.resize(size as usize, 0);
    read_at(reader, offset, &mut bytes).map_err(io)?;
    if footer.is_empty()
        && entries == 0xFFFF
        && bytes.len() >= 20
        && le32(&bytes, bytes.len() - 20) == u64::from(LOCATOR)
    {
        return Err(NOT_A_ZIP.into());
    }
    // zip は同名を IndexMap に上書きしてしまうため、生の名前でも検査する。
    let mut names = HashSet::new();
    let mut pos = 0;
    for _ in 0..entries {
        let header = bytes.get(pos..pos + 46).ok_or(NOT_A_ZIP)?;
        if !header.starts_with(b"PK\x01\x02") || le16(header, 34) != 0 {
            return Err(NOT_A_ZIP.into());
        }
        let start = pos + 46;
        let next = start + le16(header, 28) as usize;
        if !names.insert(bytes.get(start..next).ok_or(NOT_A_ZIP)?) {
            return Err("zip 内に同名の項目があり、区別できません".into());
        }
        pos = next + (le16(header, 30) + le16(header, 32)) as usize;
    }
    if pos != bytes.len() {
        return Err(NOT_A_ZIP.into());
    }
    bytes.extend(footer);
    bytes.extend_from_slice(&tail[at..]);
    // zip 4 は目次が壊れていると、コメント・目次内も含め別の終端を探し直す。
    if bytes.windows(4).filter(|w| *w == b"PK\x05\x06").count() != 1 {
        return Err(NOT_A_ZIP.into());
    }
    Ok(ZipDirectory {
        offset,
        bytes,
        entries: entries as usize,
    })
}

/// 表示専用。選択・取り出し・索引には必ず省略前の path を使う。
pub(crate) fn display_zip_path(path: String) -> String {
    if path.chars().count() <= MAX_ZIP_NAME_CHARS {
        return path;
    }
    let mut cut: String = path.chars().take(MAX_ZIP_NAME_CHARS).collect();
    cut.push('…');
    cut
}

/// ZipArchive::new の間だけ検証済みの目次を見せ、本文中の別の終端への後戻りを防ぐ。
/// 構築後はスナップショットを破棄し、同じハンドルから選んだ項目だけを読む。
pub(crate) struct ZipInput {
    file: BufReader<File>,
    directory: Weak<ZipDirectory>,
    position: u64,
}

impl Seek for ZipInput {
    fn seek(&mut self, from: SeekFrom) -> std::io::Result<u64> {
        let Some(dir) = self.directory.upgrade() else {
            return self.file.seek(from);
        };
        let pos = match from {
            SeekFrom::Start(n) => Some(n),
            SeekFrom::End(n) => (dir.offset + dir.bytes.len() as u64).checked_add_signed(n),
            SeekFrom::Current(n) => self.position.checked_add_signed(n),
        };
        self.position = pos.ok_or_else(|| std::io::Error::other(NOT_A_ZIP))?;
        Ok(self.position)
    }
}

impl Read for ZipInput {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let Some(dir) = self.directory.upgrade() else {
            return self.file.read(buf);
        };
        let n = if self.position < dir.offset {
            // 終端検索の先読み範囲にはゼロだけを返す。
            let pad = dir.offset - self.position;
            if pad > 65536 {
                return Err(std::io::Error::other(NOT_A_ZIP));
            }
            let n = (pad as usize).min(buf.len());
            buf[..n].fill(0);
            n
        } else {
            let at = (self.position - dir.offset).min(dir.bytes.len() as u64) as usize;
            (&dir.bytes[at..]).read(buf)?
        };
        self.position += n as u64;
        Ok(n)
    }
}

pub(crate) fn open_zip(path: &Path) -> Result<zip::ZipArchive<ZipInput>, String> {
    let file = File::open(path).map_err(|_| "zip を開けません".to_string())?;
    checked_zip(file)
}

pub(crate) fn checked_zip(file: File) -> Result<zip::ZipArchive<ZipInput>, String> {
    let mut reader = BufReader::new(file);
    let dir = Arc::new(zip_directory_ok(&mut reader)?);
    let archive = zip::ZipArchive::new(ZipInput {
        file: reader,
        directory: Arc::downgrade(&dir),
        position: 0,
    })
    .map_err(|_| NOT_A_ZIP)?;
    if archive.len() != dir.entries {
        return Err("ZIP 内に同じ名前として読み込まれる項目があり、区別できません".into());
    }
    Ok(archive)
}

/// 一覧と取り出しで同じ項目を指すよう、目次の番号を保つ。
pub(crate) fn zip_entries(
    archive: &mut zip::ZipArchive<ZipInput>,
) -> (Vec<(usize, ZipEntryView)>, bool) {
    let total = archive.len();
    let mut truncated = total > MAX_ZIP_ENTRIES;
    let mut entries = Vec::new();
    let mut has_package = false;
    for index in 0..total.min(MAX_ZIP_ENTRIES) {
        let Ok(entry) = archive.by_index_raw(index) else {
            truncated = true;
            continue;
        };
        let name = decode_zip_name(entry.name_raw(), entry.name());
        let dir = entry.is_dir() || name.ends_with('/') || name.ends_with('\\');
        let path = clean_zip_path(&name);
        if path.is_empty() {
            continue;
        }
        has_package |= !dir && path.to_ascii_lowercase().ends_with(".unitypackage");
        let unity_loose = !dir
            && entry.size() > 0
            && !entry.is_symlink()
            && !name.starts_with(['/', '\\'])
            && crate::unity_wrap::is_loose_entry(&path);
        entries.push((
            index,
            ZipEntryView {
                path,
                dir,
                size: if dir { 0 } else { entry.size() },
                unity_loose,
            },
        ));
    }
    // 後ろにパッケージがあるか分からない場合も、素材だけの zip とは扱わない。
    if has_package || truncated {
        for (_, entry) in &mut entries {
            entry.unity_loose = false;
        }
    }
    (entries, truncated)
}

pub(crate) fn read_zip(path: PathBuf) -> Result<(Vec<ZipEntryView>, bool), String> {
    let (entries, truncated) = crate::archive::Archive::open(&path)?.entries()?;
    Ok((
        entries.into_iter().map(|(_, entry)| entry).collect(),
        truncated,
    ))
}

/// Lists a zip file's entries without extracting anything.
pub(crate) fn list_zip(raw: &str, library: &str, remote: &str) -> Result<ZipListing, String> {
    let requested = requested_path(raw, "")?;
    if !crate::archive::supported(&requested) {
        return Err("ZIP・7z・RAR ファイルではありません".into());
    }
    let resolved = resolve(&requested)?;
    if !file_type(&resolved)?.is_file() {
        return Err("ZIP・7z・RAR ファイルではありません".into());
    }
    let read_from = resolved.clone();
    let (entries, truncated) = match wait_for(LIST_TIMEOUT, move || read_zip(read_from)) {
        None => return Err(NO_ANSWER.into()),
        Some(result) => result?,
    };
    Ok(ZipListing {
        path: display(&resolved),
        library: optional_root(library).as_deref().map(display),
        remote: optional_root(remote).as_deref().map(display),
        entries,
        truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library_files::resolved_temp_dir;
    use std::io::Write;

    fn temp_root(name: &str) -> PathBuf {
        let root = resolved_temp_dir().join(format!(
            "vrclibman-files-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    fn snapshot(root: &Path) -> Vec<(String, u64)> {
        let mut seen = Vec::new();
        for entry in walkdir::WalkDir::new(root).follow_links(false) {
            let entry = entry.unwrap();
            let meta = std::fs::symlink_metadata(entry.path()).unwrap();
            seen.push((entry.path().display().to_string(), meta.len()));
        }
        seen.sort();
        seen
    }

    #[test]
    fn empty_input_opens_the_library_and_lists_folders_first() {
        let root = temp_root("library");
        std::fs::create_dir(root.join("b-folder")).unwrap();
        std::fs::create_dir(root.join("A-folder")).unwrap();
        std::fs::write(root.join("a.unitypackage"), b"dummy").unwrap();
        std::fs::write(root.join("C.zip"), b"").unwrap();
        let before = snapshot(&root);

        let listing = list_directory("", &root.display().to_string(), "").unwrap();
        assert_eq!(listing.path, root.display().to_string());
        assert!(listing.inside_library);
        assert_eq!(listing.library.as_deref(), Some(listing.path.as_str()));
        assert_eq!(listing.remote, None);
        let names: Vec<_> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["A-folder", "b-folder", "a.unitypackage", "C.zip"]);
        assert_eq!(listing.entries[2].size, Some(5));
        assert_eq!(listing.entries[0].size, None);
        assert!(!listing.truncated);
        assert_eq!(snapshot(&root), before, "listing must not change anything");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn typed_paths_are_checked_before_the_disk() {
        assert_eq!(requested_path("", "").unwrap_err(), NO_LIBRARY);
        assert_eq!(requested_path("   ", "").unwrap_err(), NO_LIBRARY);
        assert_eq!(
            requested_path("relative/folder", "").unwrap_err(),
            NOT_ABSOLUTE
        );
        let root = temp_root("dots");
        let dotted = format!("{}{}..", root.display(), std::path::MAIN_SEPARATOR);
        assert_eq!(requested_path(&dotted, "").unwrap_err(), PARENT_PART);
        let quoted = format!("  \"{}\"  ", root.display());
        assert_eq!(requested_path(&quoted, "").unwrap(), root);
        assert_eq!(
            list_directory(&root.join("missing").display().to_string(), "", "").unwrap_err(),
            NOT_FOUND
        );
        std::fs::write(root.join("file.txt"), b"x").unwrap();
        assert!(list_directory(&root.join("file.txt").display().to_string(), "", "").is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn folders_outside_the_library_are_listed_read_only() {
        let library = temp_root("inside");
        let other = temp_root("outside");
        std::fs::create_dir(other.join("sub")).unwrap();
        let listing = list_directory(
            &other.display().to_string(),
            &library.display().to_string(),
            &other.display().to_string(),
        )
        .unwrap();
        assert!(!listing.inside_library);
        assert_eq!(
            listing.remote.as_deref(),
            Some(other.display().to_string().as_str())
        );
        assert_eq!(
            listing.parent,
            other.parent().map(|p| p.display().to_string())
        );
        let missing_library =
            list_directory(&other.display().to_string(), "/no/such/library", "").unwrap();
        assert_eq!(missing_library.library, None);
        assert!(!missing_library.inside_library);
        std::fs::remove_dir_all(library).unwrap();
        std::fs::remove_dir_all(other).unwrap();
    }

    fn entry(name: &str, kind: EntryKind) -> DirEntryView {
        DirEntryView {
            name: name.into(),
            kind,
            size: None,
            label: None,
        }
    }

    fn fake_listing(
        path: &Path,
        library: &Path,
        remote: Option<&Path>,
        entries: Vec<DirEntryView>,
    ) -> DirListing {
        DirListing {
            path: display(path),
            parent: path.parent().map(display),
            library: Some(display(library)),
            remote: remote.map(display),
            inside_library: path.starts_with(library),
            entries,
            truncated: false,
            label: None,
        }
    }

    fn label(title: &str, adult: bool) -> EntryLabel {
        EntryLabel {
            title: title.into(),
            adult,
            booth_id: None,
        }
    }

    fn labelled(booth_id: &str, title: &str, adult: bool) -> EntryLabel {
        EntryLabel {
            title: title.into(),
            adult,
            booth_id: Some(booth_id.into()),
        }
    }

    // Dummy IDs and titles only.
    #[test]
    fn product_folders_get_a_label_without_renaming_anything() {
        let library = std::env::temp_dir().join("lib-labels");
        let remote = std::env::temp_dir().join("nas-labels");
        let mut listing = fake_listing(
            &library,
            &library,
            Some(&remote),
            vec![
                entry("9000001", EntryKind::Dir),
                entry("9000002", EntryKind::Dir),
                entry("9000003", EntryKind::Dir),
                entry("_misc", EntryKind::Dir),
                entry("9000001", EntryKind::Link),
                entry("loose.zip", EntryKind::File),
            ],
        );
        let linked = vec![(display(&library.join("loose.zip")), "9000003".to_string())];
        assert_eq!(
            label_ids(&listing, &linked),
            ["9000001", "9000002", "9000003"]
        );
        let titles = HashMap::from([
            ("9000001".to_string(), label("架空の服", false)),
            ("9000003".to_string(), label("架空の髪", true)),
        ]);
        apply_labels(&mut listing, &linked, &titles);
        let names: Vec<_> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(
            names,
            [
                "9000001",
                "9000002",
                "9000003",
                "_misc",
                "9000001",
                "loose.zip"
            ]
        );
        assert_eq!(
            listing.entries[0].label,
            Some(labelled("9000001", "架空の服", false))
        );
        assert_eq!(
            listing.entries[1].label, None,
            "unknown IDs keep the plain name"
        );
        assert_eq!(
            listing.entries[2].label,
            Some(labelled("9000003", "架空の髪", true))
        );
        assert_eq!(listing.entries[3].label, None);
        assert_eq!(listing.entries[4].label, None, "links are never labelled");
        assert_eq!(
            listing.entries[5].label,
            Some(labelled("9000003", "架空の髪", true))
        );
        assert_eq!(listing.label, None, "the library root itself has no label");

        let mut inside = fake_listing(
            &library.join("9000001"),
            &library,
            None,
            vec![
                entry("pack.zip", EntryKind::File),
                entry("other.zip", EntryKind::File),
            ],
        );
        let linked = vec![
            (
                display(&library.join("9000001").join("pack.zip")),
                "9000001".to_string(),
            ),
            (
                display(&library.join("9000001").join("other.zip")),
                "9000003".to_string(),
            ),
        ];
        apply_labels(&mut inside, &linked, &titles);
        assert_eq!(inside.label, Some(labelled("9000001", "架空の服", false)));
        assert_eq!(
            inside.entries[0].label, None,
            "the folder already names this product"
        );
        assert_eq!(
            inside.entries[1].label,
            Some(labelled("9000003", "架空の髪", true))
        );

        let mut on_remote = fake_listing(
            &remote,
            &library,
            Some(&remote),
            vec![entry("9000001", EntryKind::Dir)],
        );
        apply_labels(&mut on_remote, &[], &titles);
        assert_eq!(
            on_remote.entries[0].label,
            Some(labelled("9000001", "架空の服", false))
        );
    }

    #[test]
    fn numbered_folders_outside_the_roots_are_not_read_as_products() {
        let library = std::env::temp_dir().join("lib-labels");
        let elsewhere = std::env::temp_dir().join("photos-2024");
        let mut listing = fake_listing(
            &elsewhere,
            &library,
            None,
            vec![entry("9000001", EntryKind::Dir)],
        );
        assert!(label_ids(&listing, &[]).is_empty());
        let titles = HashMap::from([("9000001".to_string(), label("架空の服", false))]);
        apply_labels(&mut listing, &[], &titles);
        assert_eq!(listing.entries[0].label, None);
    }

    #[test]
    fn labels_are_left_out_of_the_json_when_missing() {
        let json = serde_json::to_value(entry("9000001", EntryKind::Dir)).unwrap();
        assert!(json.get("label").is_none());
        let mut labelled = entry("9000001", EntryKind::Dir);
        labelled.label = Some(label("架空の服", true));
        let json = serde_json::to_value(labelled).unwrap();
        assert_eq!(json["label"]["title"], "架空の服");
        assert_eq!(json["label"]["adult"], true);
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_are_shown_but_not_followed() {
        let root = temp_root("links");
        let target = temp_root("link-target");
        std::fs::write(target.join("secret.txt"), b"x").unwrap();
        std::os::unix::fs::symlink(&target, root.join("link")).unwrap();
        let listing = list_directory(&root.display().to_string(), "", "").unwrap();
        assert_eq!(
            listing.entries,
            vec![DirEntryView {
                name: "link".into(),
                kind: EntryKind::Link,
                size: None,
                label: None
            }]
        );
        std::fs::remove_dir_all(root).unwrap();
        std::fs::remove_dir_all(target).unwrap();
    }

    fn write_zip(path: &Path, names: &[(&[u8], bool, &[u8])]) {
        // A stored zip written by hand so the test controls the UTF-8 flag and raw name bytes.
        let mut out = Vec::new();
        let mut central = Vec::new();
        for (name, utf8, body) in names {
            let offset = out.len() as u32;
            let flags: u16 = if *utf8 { 1 << 11 } else { 0 };
            let crc = crc32(body);
            let local = |buf: &mut Vec<u8>| {
                buf.extend_from_slice(&flags.to_le_bytes());
                buf.extend_from_slice(&0u16.to_le_bytes()); // stored
                buf.extend_from_slice(&0u32.to_le_bytes()); // time/date
                buf.extend_from_slice(&crc.to_le_bytes());
                buf.extend_from_slice(&(body.len() as u32).to_le_bytes());
                buf.extend_from_slice(&(body.len() as u32).to_le_bytes());
                buf.extend_from_slice(&(name.len() as u16).to_le_bytes());
                buf.extend_from_slice(&0u16.to_le_bytes());
            };
            out.extend_from_slice(&0x04034b50u32.to_le_bytes());
            out.extend_from_slice(&20u16.to_le_bytes());
            local(&mut out);
            out.extend_from_slice(name);
            out.extend_from_slice(body);
            central.extend_from_slice(&0x02014b50u32.to_le_bytes());
            central.extend_from_slice(&20u16.to_le_bytes());
            central.extend_from_slice(&20u16.to_le_bytes());
            local(&mut central);
            central.extend_from_slice(&0u16.to_le_bytes()); // comment
            central.extend_from_slice(&0u16.to_le_bytes()); // disk
            central.extend_from_slice(&0u16.to_le_bytes()); // internal attrs
            central.extend_from_slice(&0u32.to_le_bytes()); // external attrs
            central.extend_from_slice(&offset.to_le_bytes());
            central.extend_from_slice(name);
        }
        let start = out.len() as u32;
        out.extend_from_slice(&central);
        out.extend_from_slice(&0x06054b50u32.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&(names.len() as u16).to_le_bytes());
        out.extend_from_slice(&(names.len() as u16).to_le_bytes());
        out.extend_from_slice(&(central.len() as u32).to_le_bytes());
        out.extend_from_slice(&start.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        File::create(path).unwrap().write_all(&out).unwrap();
    }

    fn crc32(data: &[u8]) -> u32 {
        let mut crc = 0xffff_ffffu32;
        for byte in data {
            crc ^= u32::from(*byte);
            for _ in 0..8 {
                crc = if crc & 1 != 0 {
                    (crc >> 1) ^ 0xedb8_8320
                } else {
                    crc >> 1
                };
            }
        }
        !crc
    }

    #[test]
    fn zip_entries_are_listed_without_extracting() {
        let root = temp_root("zip");
        let archive = root.join("Dummy.ZIP");
        // "テスト" in Shift_JIS, without the UTF-8 flag.
        let sjis_dir: &[u8] = b"\x83\x65\x83\x58\x83\x67/";
        let sjis_file: &[u8] = b"\x83\x65\x83\x58\x83\x67/sample.unitypackage";
        write_zip(
            &archive,
            &[
                (sjis_dir, false, b""),
                (sjis_file, false, b"dummy"),
                ("フォルダ/readme.txt".as_bytes(), true, b"hi"),
                ("フォルダ/two.unitypackage".as_bytes(), false, b""),
                (b"/./loose\\name.txt", false, b"abc"),
            ],
        );
        let before = snapshot(&root);
        let listing = list_zip(
            &archive.display().to_string(),
            &root.display().to_string(),
            "",
        )
        .unwrap();
        assert_eq!(listing.library.as_deref(), Some(root.to_str().unwrap()));
        assert!(listing.remote.is_none());
        assert_eq!(
            listing.entries,
            vec![
                ZipEntryView {
                    path: "テスト".into(),
                    unity_loose: false,
                    dir: true,
                    size: 0
                },
                ZipEntryView {
                    path: "テスト/sample.unitypackage".into(),
                    unity_loose: false,
                    dir: false,
                    size: 5
                },
                ZipEntryView {
                    path: "フォルダ/readme.txt".into(),
                    unity_loose: false,
                    dir: false,
                    size: 2
                },
                ZipEntryView {
                    path: "フォルダ/two.unitypackage".into(),
                    unity_loose: false,
                    dir: false,
                    size: 0
                },
                ZipEntryView {
                    path: "loose/name.txt".into(),
                    unity_loose: false,
                    dir: false,
                    size: 3
                },
            ]
        );
        assert!(!listing.truncated);
        assert_eq!(
            snapshot(&root),
            before,
            "listing a zip must not extract anything"
        );

        std::fs::write(root.join("broken.zip"), b"not a zip").unwrap();
        assert!(list_zip(&root.join("broken.zip").display().to_string(), "", "").is_err());
        std::fs::write(root.join("plain.txt"), b"x").unwrap();
        assert!(list_zip(&root.join("plain.txt").display().to_string(), "", "").is_err());
        assert!(list_zip(&root.join("missing.zip").display().to_string(), "", "").is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    /// An end record alone, declaring what the test asks for.
    fn eocd(entries: u16, size: u32, offset: u32) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&0x06054b50u32.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&entries.to_le_bytes());
        out.extend_from_slice(&entries.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&offset.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }

    #[test]
    fn zips_that_declare_an_absurd_directory_are_refused_before_parsing() {
        use std::io::Cursor;
        // A real archive passes.
        let root = temp_root("zip-bounds");
        let archive = root.join("ok.zip");
        write_zip(&archive, &[(b"a.txt", false, b"x")]);
        let bytes = std::fs::read(&archive).unwrap();
        assert!(zip_directory_ok(&mut Cursor::new(bytes)).is_ok());
        // 65535 entries in a 46-byte directory cannot be.
        let mut bad = vec![0u8; 64];
        bad.extend(eocd(0xFFFE, 46, 0));
        assert!(zip_directory_ok(&mut Cursor::new(bad)).is_err());
        // A directory larger than the file.
        let mut bad = vec![0u8; 64];
        bad.extend(eocd(1, 1_000_000, 0));
        assert!(zip_directory_ok(&mut Cursor::new(bad)).is_err());
        // ZIP64: a billion entries declared through the ZIP64 record.
        let mut big = vec![0u8; 16];
        let zip64_at = big.len() as u64;
        big.extend_from_slice(&0x06064b50u32.to_le_bytes());
        big.extend_from_slice(&44u64.to_le_bytes());
        big.extend_from_slice(&45u16.to_le_bytes());
        big.extend_from_slice(&45u16.to_le_bytes());
        big.extend_from_slice(&0u32.to_le_bytes());
        big.extend_from_slice(&0u32.to_le_bytes());
        big.extend_from_slice(&1_000_000_000u64.to_le_bytes());
        big.extend_from_slice(&1_000_000_000u64.to_le_bytes());
        big.extend_from_slice(&(46_000_000_000u64).to_le_bytes());
        big.extend_from_slice(&0u64.to_le_bytes());
        big.extend_from_slice(&0x07064b50u32.to_le_bytes());
        big.extend_from_slice(&0u32.to_le_bytes());
        big.extend_from_slice(&zip64_at.to_le_bytes());
        big.extend_from_slice(&1u32.to_le_bytes());
        big.extend(eocd(0xFFFF, 0xFFFF_FFFF, 0xFFFF_FFFF));
        let err = zip_directory_ok(&mut Cursor::new(big.clone())).unwrap_err();
        assert!(err.contains("多すぎる"), "{err}");
        let path = root.join("huge.zip");
        std::fs::write(&path, &big).unwrap();
        assert!(list_zip(&path.display().to_string(), "", "").is_err());
        // No end record at all.
        assert!(zip_directory_ok(&mut Cursor::new(vec![0u8; 100])).is_err());
        assert!(zip_directory_ok(&mut Cursor::new(Vec::new())).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn zip64_directory_and_ordinary_comment_still_open() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("large.zip");
        write_zip(&path, &[(b"p.unitypackage", true, b"pkg")]);
        let mut bytes = std::fs::read(&path).unwrap();
        let at = bytes.len() - 22;
        let size = le32(&bytes, at + 12);
        let start = le32(&bytes, at + 16);
        bytes.truncate(at);
        bytes.extend(b"PK\x06\x06");
        bytes.extend(44_u64.to_le_bytes());
        bytes.extend([45, 0, 45, 0]);
        for value in [0_u64, 1, 1, size, start] {
            bytes.extend(value.to_le_bytes());
        }
        bytes.extend(b"PK\x06\x07");
        bytes.extend(0_u32.to_le_bytes());
        bytes.extend((at as u64).to_le_bytes());
        bytes.extend(1_u32.to_le_bytes());
        let mut end = eocd(u16::MAX, u32::MAX, u32::MAX);
        end[20..].copy_from_slice(&5_u16.to_le_bytes());
        bytes.extend(end);
        bytes.extend(b"hello");
        std::fs::write(&path, bytes).unwrap();
        let out = crate::unity_import::extract_packages(
            &path,
            &["p.unitypackage".into()],
            &dir.path().join("out"),
            10,
        )
        .unwrap();
        assert_eq!(std::fs::read(&out[0].path).unwrap(), b"pkg");
    }

    #[test]
    fn rejects_ambiguous_zip_directories_on_all_paths() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bad.zip");
        let dest = dir.path().join("out");
        let rejected = || {
            assert!(read_zip(path.clone()).is_err());
            assert!(
                crate::unity_import::extract_packages(
                    &path,
                    &["a.unitypackage".into()],
                    &dest,
                    1024
                )
                .is_err()
            );
            assert!(
                crate::unity_wrap::wrap_zip(&path, "x", &["a.png".into()], &dest, 1024, &|| false)
                    .is_err()
            );
            assert!(
                crate::unity_index::read_source(&path, &|| false)
                    .unwrap()
                    .is_err()
            );
            assert!(!dest.exists());
        };
        write_zip(
            &path,
            &[
                (b"a.unitypackage", true, b"a"),
                (b"a.unitypackage", true, b"b"),
            ],
        );
        rejected();
        write_zip(&path, &[(b"a.png", true, b"a"), (b"./a.png", true, b"b")]);
        rejected();
        write_zip(&path, &[(b"a.unitypackage", true, b"a")]);
        let mut bytes = std::fs::read(&path).unwrap();
        let n = bytes.len();
        let nested = eocd(1, 46, 0);
        bytes[n - 2..].copy_from_slice(&(nested.len() as u16).to_le_bytes());
        bytes.extend(nested);
        std::fs::write(&path, bytes).unwrap();
        rejected();
    }

    #[test]
    fn unreadable_member_prevents_guessing_a_single_package() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("incomplete.zip");
        write_zip(
            &path,
            &[
                (b"a.unitypackage", true, b"a"),
                (b"b.unitypackage", true, b"b"),
            ],
        );
        let mut bytes = std::fs::read(&path).unwrap();
        let local = bytes.windows(4).rposition(|w| w == b"PK\x03\x04").unwrap();
        bytes[local] = 0;
        std::fs::write(&path, bytes).unwrap();
        let list = crate::unity_import::list_packages(&path).unwrap();
        assert!(list.truncated);
        assert_eq!(list.packages.len(), 1);
        assert!(
            crate::unity_import::extract_packages(
                &path,
                &["a.unitypackage".into()],
                &dir.path().join("out"),
                1024
            )
            .is_err()
        );
    }

    #[test]
    fn over_long_zip_names_are_cut_for_display() {
        let root = temp_root("zip-long");
        let archive = root.join("long.zip");
        let name = "a".repeat(5000);
        write_zip(&archive, &[(name.as_bytes(), false, b"x")]);
        let listing = list_zip(&archive.display().to_string(), "", "").unwrap();
        assert_eq!(listing.entries.len(), 1);
        assert_eq!(listing.entries[0].path, name);
        let display = display_zip_path(name);
        assert_eq!(display.chars().count(), MAX_ZIP_NAME_CHARS + 1);
        assert!(display.ends_with('…'));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn zip_names_fall_back_when_not_shift_jis() {
        assert_eq!(decode_zip_name(b"plain.txt", "plain.txt"), "plain.txt");
        assert_eq!(decode_zip_name("ä".as_bytes(), "fallback"), "ä");
        assert_eq!(decode_zip_name(b"\xff\xff", "cp437"), "cp437");
        assert_eq!(clean_zip_path("a//b/./c/"), "a/b/c");
    }
}
