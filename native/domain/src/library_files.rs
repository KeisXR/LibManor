//! File placement, staging validation, saved-file discovery and manual remote copies.
//! Hosts select the download directory and supply a no-replace rename primitive.
pub use crate::download_names::*;
use crate::model::{DownloadFact, FilePlace, LocalFile, PlacedDownload};
pub use crate::view::ProductRemoteProbe;
use crate::view::Snapshot;
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

/// A disconnected UNC or SMB path can block `metadata` for a long time.
/// Callers wait at most this long and leave the blocked read on its own thread.
pub const PROBE_TIMEOUT: Duration = Duration::from_millis(1500);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Probe {
    Present,
    Absent,
    Unreachable,
}

pub fn classify(local_present: bool, remote_present: bool) -> FilePlace {
    if local_present {
        FilePlace::Local
    } else if remote_present {
        FilePlace::Remote
    } else {
        FilePlace::Missing
    }
}

pub fn valid_booth_id(value: &str) -> bool {
    (4..=12).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_digit())
}

/// Types the OS runs, installs, mounts or follows when asked to "open" them: programs, scripts,
/// installers, shortcuts, disk images and pages that run script. Archives, packages, images
/// and documents are not in the list. Office files with macros are left to Office's own
/// macro protection, which the internet mark turns on.
const RUNS_WHEN_OPENED: &[&str] = &[
    // Windows
    "exe",
    "com",
    "scr",
    "pif",
    "bat",
    "cmd",
    "msi",
    "msp",
    "msu",
    "msix",
    "msixbundle",
    "appx",
    "appxbundle",
    "appinstaller",
    "ps1",
    "psm1",
    "psd1",
    "ps1xml",
    "vbs",
    "vbe",
    "vb",
    "js",
    "jse",
    "wsf",
    "wsh",
    "wsc",
    "sct",
    "hta",
    "cpl",
    "msc",
    "reg",
    "inf",
    "scf",
    "lnk",
    "url",
    "website",
    "application",
    "appref-ms",
    "gadget",
    "chm",
    "hlp",
    "shb",
    "shs",
    "library-ms",
    "search-ms",
    "settingcontent-ms",
    "diagcab",
    "ws",
    "wsb",
    "rdp",
    "xbap",
    "vsto",
    "xll",
    // Disk images: Windows mounts them on open, and the files inside lose the internet mark.
    "iso",
    "img",
    "vhd",
    "vhdx",
    "dll",
    "ocx",
    "sys",
    "drv",
    // macOS
    "app",
    "command",
    "tool",
    "pkg",
    "mpkg",
    "scpt",
    "scptd",
    "applescript",
    "workflow",
    "action",
    "terminal",
    "inetloc",
    "webloc",
    "fileloc",
    "prefpane",
    "saver",
    // Linux
    "desktop",
    "appimage",
    "run",
    "bin",
    "deb",
    "rpm",
    "flatpakref",
    "snap",
    "flatpak",
    // Pages run their scripts when a browser opens them from a local file.
    "html",
    "htm",
    "xhtml",
    "xht",
    "shtml",
    "mht",
    "mhtml",
    "svg",
    "svgz",
    // interpreters that may be installed anywhere
    "jar",
    "jnlp",
    "py",
    "pyw",
    "pyz",
    "pyzw",
    "pyc",
    "pyo",
    "rb",
    "pl",
    "php",
    "sh",
    "bash",
    "zsh",
    "fish",
    "csh",
    "ksh",
];

pub fn filename_extension(name: &str) -> Option<&str> {
    name.trim_end_matches(['.', ' '])
        .rsplit_once('.')
        .map(|(_, ext)| ext.trim())
        .filter(|ext| !ext.is_empty())
}

/// Whether opening `path` with the default application would run it rather than show it.
/// Windows drops trailing dots and spaces from a name, so `tool.exe.` is `tool.exe`.
pub fn runs_when_opened(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        // A name that is not Unicode cannot be compared; do not hand it to the OS blind.
        return path.file_name().is_some();
    };
    let name = name.trim_end_matches(['.', ' ']);
    // A name that is only an extension (`.exe`, `.lnk`) is still that type to the OS.
    let Some(extension) = filename_extension(name) else {
        return false;
    };
    let extension = extension.trim().to_ascii_lowercase();
    RUNS_WHEN_OPENED.contains(&extension.as_str())
}

fn staged_path_error() -> String {
    format!(
        "移動できるのは、ダウンロードフォルダの VRCLibMan{0}商品ID{0}ファイル名 だけです",
        std::path::MAIN_SEPARATOR
    )
}

fn component_key(text: &str) -> String {
    if cfg!(windows) {
        text.to_lowercase()
    } else {
        text.to_string()
    }
}

fn path_keys(path: &Path) -> Result<Vec<String>, ()> {
    let mut keys = Vec::new();
    for component in path.components() {
        match component {
            Component::CurDir | Component::ParentDir => return Err(()),
            Component::RootDir => {}
            Component::Prefix(prefix) => {
                let raw = prefix.as_os_str().to_string_lossy();
                let text = raw.trim_start_matches(r"\\?\");
                if !text.is_empty() {
                    keys.push(component_key(text));
                }
            }
            Component::Normal(name) => keys.push(component_key(&name.to_string_lossy())),
        }
    }
    Ok(keys)
}

pub fn same_path(left: &Path, right: &Path) -> bool {
    matches!((path_keys(left), path_keys(right)), (Ok(a), Ok(b)) if a == b)
}

pub use crate::local_files::without_verbatim_prefix;

fn normal_names(path: &Path) -> Result<Vec<std::ffi::OsString>, ()> {
    let mut names = Vec::new();
    for component in path.components() {
        match component {
            Component::CurDir | Component::ParentDir => return Err(()),
            Component::Normal(name) => names.push(name.to_os_string()),
            _ => {}
        }
    }
    Ok(names)
}

/// `parent` is already canonical. The child must be a real directory or file,
/// not a symlink or junction, and its canonical path must stay inside `parent`.
fn open_child(parent: &Path, name: &std::ffi::OsStr, directory: bool) -> Result<PathBuf, String> {
    let text = name.to_string_lossy();
    if name.is_empty() || text == "." || text == ".." || text.contains(['/', '\\']) {
        return Err(staged_path_error());
    }
    let joined = parent.join(name);
    let meta = std::fs::symlink_metadata(&joined).map_err(|_| staged_path_error())?;
    if meta.file_type().is_symlink() {
        return Err("シンボリックリンクは移動しません".into());
    }
    if directory && !meta.is_dir() {
        return Err(staged_path_error());
    }
    if !directory && !meta.is_file() {
        return Err("ダウンロードしたファイルが見つかりません".into());
    }
    let canon = std::fs::canonicalize(&joined).map_err(|_| staged_path_error())?;
    let Some(canon_parent) = canon.parent() else {
        return Err(staged_path_error());
    };
    if !same_path(canon_parent, parent) {
        return Err(staged_path_error());
    }
    Ok(canon)
}

/// Accept only `{downloads}/VRCLibMan/{booth_id}/{filename}` after canonicalization.
/// A `VRCLibMan` folder anywhere else, a different product id, a subdirectory,
/// `..`, or a symlink that leaves the folder is rejected.
pub fn staged_download_ok(
    source: &Path,
    downloads: &Path,
    booth_id: &str,
) -> Result<PathBuf, String> {
    let (root, root_len) = staged_shape(source, downloads, booth_id)?;
    let source_names = normal_names(source).map_err(|_| staged_path_error())?;
    let staging = open_child(&root, &source_names[root_len], true)?;
    let product_dir = open_child(&staging, &source_names[root_len + 1], true)?;
    let file = open_child(&product_dir, &source_names[root_len + 2], false)?;
    let source_canon = std::fs::canonicalize(source).map_err(|_| staged_path_error())?;
    if !same_path(&source_canon, &file) {
        return Err(staged_path_error());
    }
    Ok(file)
}

/// Whether `source` is written as `{downloads}/VRCLibMan/{booth_id}/{filename}`.
/// Only the text of `source` is read. A caller that has not checked the path yet asks this
/// first, so a path on another machine is refused before the OS connects to it.
pub fn staged_download_shaped(source: &Path, downloads: &Path, booth_id: &str) -> bool {
    staged_shape(source, downloads, booth_id).is_ok()
}

/// The part of `staged_download_ok` that opens nothing at `source`. Returns the canonical
/// downloads folder and how many names it has, for walking the three levels below it.
fn staged_shape(
    source: &Path,
    downloads: &Path,
    booth_id: &str,
) -> Result<(PathBuf, usize), String> {
    if !source.is_absolute() || !downloads.is_absolute() {
        return Err("ダウンロードのパスが絶対パスではありません".into());
    }
    if !valid_booth_id(booth_id) {
        return Err("商品IDを特定できません".into());
    }
    let filename = safe_filename(
        source
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(""),
    )
    .ok_or_else(|| "ファイル名を読めません".to_string())?;
    let source_keys = path_keys(source).map_err(|_| staged_path_error())?;
    let tail = [
        component_key("VRCLibMan"),
        component_key(booth_id),
        component_key(&filename),
    ];
    // Downloads が junction や symlink、短い名前のときは、ステージングのパスが
    // 実体側の名前で届く。書いたままの Downloads か、実体の Downloads の直下だけを認める。
    let under = |root: &Path| -> Option<usize> {
        let root_keys = path_keys(root).ok()?;
        let matches = source_keys.len() == root_keys.len() + tail.len()
            && source_keys[..root_keys.len()] == root_keys[..]
            && source_keys[root_keys.len()..] == tail[..];
        if !matches {
            return None;
        }
        normal_names(root).ok().map(|names| names.len())
    };
    let root = std::fs::canonicalize(downloads).map_err(|_| staged_path_error())?;
    let root_len = under(downloads)
        .or_else(|| under(&without_verbatim_prefix(&root)))
        .ok_or_else(staged_path_error)?;
    Ok((root, root_len))
}

/// Create `{downloads}/VRCLibMan/{booth_id}` as real directories.
/// A symlink or junction at either level is refused before anything is written through it.
pub fn prepare_staging_dir(downloads: &Path, booth_id: &str) -> Result<PathBuf, String> {
    if !downloads.is_absolute() {
        return Err("ダウンロードのパスが絶対パスではありません".into());
    }
    if !valid_booth_id(booth_id) {
        return Err("商品IDを特定できません".into());
    }
    let root = std::fs::canonicalize(downloads).map_err(|_| staged_path_error())?;
    let staging = ensure_real_dir(&root, "VRCLibMan")?;
    let product = ensure_real_dir(&staging, booth_id)?;
    Ok(without_verbatim_prefix(&product))
}

fn ensure_real_dir(parent: &Path, name: &str) -> Result<PathBuf, String> {
    if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\']) {
        return Err(staged_path_error());
    }
    let joined = parent.join(name);
    match std::fs::symlink_metadata(&joined) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err("シンボリックリンクは移動しません".into());
            }
            if !meta.is_dir() {
                return Err(staged_path_error());
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            // 並行する受け取りが先に作った場合（AlreadyExists）は、下の検査で同じように確かめる。
            let created = match std::fs::create_dir(&joined) {
                Ok(()) => true,
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => false,
                Err(err) => return Err(format!("保存先を作れません: {err}")),
            };
            let meta = std::fs::symlink_metadata(&joined).map_err(|_| staged_path_error())?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                if created {
                    let _ = std::fs::remove_dir(&joined);
                }
                return Err("シンボリックリンクは移動しません".into());
            }
        }
        Err(_) => return Err(staged_path_error()),
    }
    let canon = std::fs::canonicalize(&joined).map_err(|_| staged_path_error())?;
    let Some(canon_parent) = canon.parent() else {
        return Err(staged_path_error());
    };
    if !same_path(canon_parent, parent) {
        return Err(staged_path_error());
    }
    Ok(canon)
}

/// Prefer the row's real filename. A number-only row takes the download's suggested name.
/// The result is a single path segment, never a directory.
pub fn choose_download_name(row_filename: &str, suggested: &str) -> String {
    let suggested = suggested.split(['?', '#']).next().unwrap_or("");
    let suggested = suggested.rsplit(['/', '\\']).next().unwrap_or("");
    let row = safe_filename(row_filename).unwrap_or_default();
    let suggested = safe_filename(suggested).unwrap_or_default();
    if is_packaged_asset(&row) && !filename_is_number(&row) {
        return row;
    }
    if is_packaged_asset(&suggested) {
        return suggested;
    }
    if is_packaged_asset(&row) {
        return row;
    }
    "received.bin".to_string()
}

pub fn looks_like_login_page(bytes: &[u8]) -> bool {
    let bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    let text = String::from_utf8_lossy(bytes);
    let trimmed = text
        .trim_start()
        .trim_start_matches('\u{feff}')
        .to_ascii_lowercase();
    trimmed.starts_with("<!doctype") || trimmed.starts_with("<html") || trimmed.starts_with("<head")
}

pub fn file_looks_like_login_page(path: &Path) -> bool {
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    let mut buf = [0u8; 1024];
    let Ok(read) = std::io::Read::read(&mut file, &mut buf) else {
        return false;
    };
    looks_like_login_page(&buf[..read])
}

pub fn probe_path(path: &Path, timeout: Duration) -> Probe {
    let path = path.to_path_buf();
    wait_for(timeout, move || match std::fs::metadata(&path) {
        Ok(_) => Probe::Present,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Probe::Absent,
        Err(_) => Probe::Unreachable,
    })
    .unwrap_or(Probe::Unreachable)
}

pub fn probe_file(path: &Path, timeout: Duration) -> Probe {
    let path = path.to_path_buf();
    wait_for(timeout, move || match std::fs::metadata(&path) {
        Ok(meta) if meta.is_file() => Probe::Present,
        Ok(_) => Probe::Absent,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Probe::Absent,
        Err(_) => Probe::Unreachable,
    })
    .unwrap_or(Probe::Unreachable)
}

/// Like `probe_file`, but a link, even one to a file, is not a file here.
fn probe_plain_file(path: &Path, timeout: Duration) -> Probe {
    let path = path.to_path_buf();
    wait_for(timeout, move || match std::fs::symlink_metadata(&path) {
        Ok(meta) if is_plain_file(&meta) => Probe::Present,
        Ok(_) => Probe::Absent,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Probe::Absent,
        Err(_) => Probe::Unreachable,
    })
    .unwrap_or(Probe::Unreachable)
}

fn is_plain_file(meta: &std::fs::Metadata) -> bool {
    meta.is_file() && !meta.file_type().is_symlink()
}

/// Open `path` only when the name itself is a regular file, not a link. The name is read
/// before and after opening, and the opened file must be the one the name points at, so a
/// link put in its place in between is refused too. `Ok(None)` means not a regular file.
fn open_plain_file(path: &Path) -> std::io::Result<Option<(std::fs::File, u64)>> {
    if !is_plain_file(&std::fs::symlink_metadata(path)?) {
        return Ok(None);
    }
    let file = std::fs::File::open(path)?;
    let opened = file.metadata()?;
    if !opened.is_file() || !is_plain_file(&std::fs::symlink_metadata(path)?) {
        return Ok(None);
    }
    let handle = same_file::Handle::from_file(file.try_clone()?)?;
    if handle != same_file::Handle::from_path(path)? {
        return Ok(None);
    }
    Ok(Some((file, opened.len())))
}

pub fn wait_for<T>(timeout: Duration, work: impl FnOnce() -> T + Send + 'static) -> Option<T>
where
    T: Send + 'static,
{
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = sender.send(work());
    });
    receiver.recv_timeout(timeout).ok()
}

fn create_dir_timed(path: &Path) -> Result<(), String> {
    let path = path.to_path_buf();
    match wait_for(PROBE_TIMEOUT, move || std::fs::create_dir_all(&path)) {
        None => Err("保存先に届きません。接続を確認してからもう一度".into()),
        Some(Ok(())) => Ok(()),
        Some(Err(err)) => Err(format!("保存先を作れません: {err}")),
    }
}

fn canonicalize_timed(path: &Path) -> Result<PathBuf, String> {
    let path = path.to_path_buf();
    match wait_for(PROBE_TIMEOUT, move || std::fs::canonicalize(&path)) {
        None => Err("保存先に届きません。接続を確認してからもう一度".into()),
        Some(Ok(path)) => Ok(path),
        Some(Err(err)) => Err(format!("保存先を確認できません: {err}")),
    }
}

/// The canonical form of `path`, or, while it does not exist yet, of its nearest existing
/// folder with the rest of the path appended. The verbatim prefix is dropped so the result
/// compares with a path as typed. `None` when nothing resolved in time.
pub fn canonical_or_nearest(path: &Path) -> Option<PathBuf> {
    let path = path.to_path_buf();
    wait_for(PROBE_TIMEOUT, move || {
        let mut tail = Vec::new();
        let mut current = path.as_path();
        loop {
            if let Ok(canon) = std::fs::canonicalize(current) {
                let full = tail
                    .iter()
                    .rev()
                    .fold(canon, |full: PathBuf, part: &std::ffi::OsString| {
                        full.join(part)
                    });
                return Some(without_verbatim_prefix(&full));
            }
            tail.push(current.file_name()?.to_os_string());
            current = current.parent()?;
        }
    })
    .flatten()
}

fn lexical_parts(path: &Path) -> Result<Vec<std::ffi::OsString>, ()> {
    let mut parts = Vec::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => return Err(()),
            Component::Normal(part) => parts.push(part.to_os_string()),
            Component::RootDir | Component::Prefix(_) => {
                parts.push(component.as_os_str().to_os_string())
            }
        }
    }
    Ok(parts)
}

fn lexical_inside(root: &Path, dest: &Path) -> Result<(), ()> {
    let root_parts = lexical_parts(root)?;
    let dest_parts = lexical_parts(dest)?;
    if dest_parts.len() <= root_parts.len() {
        return Err(());
    }
    if root_parts
        .iter()
        .zip(dest_parts.iter())
        .all(|(left, right)| left == right)
    {
        Ok(())
    } else {
        Err(())
    }
}

/// The highest number tried after the original name, as in `name (9999).zip`.
pub const MAX_NUMBERED_NAME: u32 = 9999;

/// `name` itself for index 1, then `stem (index).ext`. The extension stays last.
pub fn numbered_name(name: &str, index: u32) -> String {
    if index < 2 {
        return name.to_string();
    }
    let path = Path::new(name);
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("file");
    match path.extension().and_then(|value| value.to_str()) {
        Some(extension) => format!("{stem} ({index}).{extension}"),
        None => format!("{stem} ({index})"),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Claim {
    Placed,
    Taken,
}

mod zone;
#[cfg(all(windows, feature = "test-support"))]
pub use zone::{ZONE_MARK_LIMIT, zone_mark, zone_stream};
pub use zone::{carry_internet_mark, mark_from_internet};

/// Atomically move a file only if the destination is free. The host must
/// never replace an existing path. AlreadyExists advances to the next name.
/// Other failures (e.g. a volume boundary) use a create-new copy.
pub type RenameNoReplace = fn(&Path, &Path) -> std::io::Result<()>;

/// Claim `dest` with `create_new` and copy into it. The source is removed only after the
/// copy is complete; when it cannot be removed, the copy is removed so one file remains.
fn claim_by_copy(source: &Path, dest: &Path) -> Result<Claim, String> {
    let mut output = match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dest)
    {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => return Ok(Claim::Taken),
        Err(err) => return Err(format!("ファイルを移動できません: {err}")),
    };
    let copied = (|| {
        let mut input = std::fs::File::open(source)?;
        std::io::copy(&mut input, &mut output)?;
        output.sync_all()
    })();
    drop(output);
    if let Err(err) = copied {
        let _ = std::fs::remove_file(dest);
        return Err(format!("ファイルを移動できません: {err}"));
    }
    carry_internet_mark(source, dest);
    if let Err(err) = std::fs::remove_file(source) {
        let _ = std::fs::remove_file(dest);
        return Err(format!(
            "元のファイルを削除できないため、移動を取りやめました。ほかのアプリが使っていないか確かめてから、もう一度試してください: {err}"
        ));
    }
    Ok(Claim::Placed)
}

fn claim_name(
    source: &Path,
    dest: &Path,
    rename: Option<RenameNoReplace>,
) -> Result<Claim, String> {
    if let Some(rename_noreplace) = rename {
        match rename_noreplace(source, dest) {
            Ok(()) => return Ok(Claim::Placed),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                return Ok(Claim::Taken);
            }
            Err(_) => {}
        }
    }
    claim_by_copy(source, dest)
}

/// Move `source` to `dir/name`, or to the first free `name (n)`. Each name is claimed by an
/// operation that fails on an existing file, so no file is replaced, even when another
/// download or another process takes the same name between two attempts.
pub fn move_to_free_name_with(
    source: &Path,
    dir: &Path,
    name: &str,
    rename: Option<RenameNoReplace>,
) -> Result<PathBuf, String> {
    if safe_filename(name).as_deref() != Some(name) {
        return Err("ファイル名を読めません".into());
    }
    for index in 1..=MAX_NUMBERED_NAME {
        let dest = dir.join(numbered_name(name, index));
        if claim_name(source, &dest, rename)? == Claim::Placed {
            return Ok(dest);
        }
    }
    Err("同じ名前のファイルが多すぎるため、保存先の名前を決められません".into())
}

pub fn library_destination(
    library: &Path,
    booth_id: &str,
    filename: &str,
) -> Result<PathBuf, String> {
    if !library.is_absolute() {
        return Err("ライブラリのフォルダが絶対パスではありません".into());
    }
    if !valid_booth_id(booth_id) {
        return Err("商品IDを特定できません".into());
    }
    let filename = safe_filename(filename).ok_or_else(|| "ファイル名を読めません".to_string())?;
    let dest = library.join(booth_id).join(filename);
    lexical_inside(library, &dest).map_err(|_| "保存先がライブラリの外です".to_string())?;
    Ok(dest)
}

pub fn place_staged_download_with(
    rename: RenameNoReplace,
    source: &Path,
    downloads: &Path,
    library: &Path,
    booth_id: &str,
) -> Result<PathBuf, String> {
    let source = staged_download_ok(source, downloads, booth_id)?;
    let filename = safe_filename(
        source
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(""),
    )
    .ok_or_else(|| "ファイル名を読めません".to_string())?;
    if !is_packaged_asset(&filename) {
        return Err(NOT_AN_ASSET_MESSAGE.into());
    }
    place_verified_file(
        rename,
        &source,
        library,
        booth_id,
        &filename,
        TakenName::Number,
    )
}

// Download placement may number a collision. An explicit move must leave
// both files untouched instead. Both paths use the same directory checks.
enum TakenName {
    Number,
    Refuse,
}

fn place_verified_file(
    rename: RenameNoReplace,
    source: &Path,
    library: &Path,
    booth_id: &str,
    filename: &str,
    collision: TakenName,
) -> Result<PathBuf, String> {
    let dest = library_destination(library, booth_id, filename)?;
    if probe_path(&dest, PROBE_TIMEOUT) == Probe::Present
        && let (Ok(source_canon), Ok(dest_canon)) =
            (canonicalize_timed(source), canonicalize_timed(&dest))
        && source_canon == dest_canon
    {
        return Ok(dest);
    }
    create_dir_timed(library)?;
    let parent = dest
        .parent()
        .ok_or_else(|| "保存先を作れません".to_string())?;
    create_dir_timed(parent)?;
    let root = canonicalize_timed(library)?;
    let parent_canon = canonicalize_timed(parent)?;
    if !parent_canon.starts_with(&root) {
        return Err("保存先がライブラリの外です".into());
    }
    if matches!(collision, TakenName::Number) {
        return move_to_free_name_with(source, parent, filename, Some(rename));
    }
    match claim_name(source, &dest, Some(rename))? {
        Claim::Placed => Ok(dest),
        Claim::Taken => {
            Err("移動先に同じ名前のファイルがあります。元のファイルはそのまま残しました".into())
        }
    }
}

#[derive(Debug)]
pub enum RemoteHit {
    Found(PathBuf),
    Missing,
    Unreachable,
}

pub fn locate_remote(root: &Path, booth_id: &str, filename: &str) -> RemoteHit {
    if !valid_booth_id(booth_id) || safe_filename(filename).is_none() {
        return RemoteHit::Missing;
    }
    match probe_path(root, PROBE_TIMEOUT) {
        Probe::Present => {}
        Probe::Absent | Probe::Unreachable => return RemoteHit::Unreachable,
    }
    for candidate in [root.join(booth_id).join(filename), root.join(filename)] {
        if lexical_inside(root, &candidate).is_err() {
            continue;
        }
        // A link is not taken for the file, and a linked product folder must still lead
        // to a folder inside the remote root.
        match probe_plain_file(&candidate, PROBE_TIMEOUT) {
            Probe::Present => {}
            Probe::Absent => continue,
            Probe::Unreachable => return RemoteHit::Unreachable,
        }
        let inside = match (
            canonicalize_timed(root),
            candidate.parent().map(canonicalize_timed),
        ) {
            (Ok(root), Some(Ok(parent))) => parent.starts_with(root),
            _ => return RemoteHit::Unreachable,
        };
        if inside {
            return RemoteHit::Found(candidate);
        }
    }
    RemoteHit::Missing
}

pub fn pull_file(
    remote_root: &Path,
    library: &Path,
    booth_id: &str,
    filename: &str,
    overwrite: bool,
) -> Result<(PathBuf, CopyOutcome), String> {
    let source = match locate_remote(remote_root, booth_id, filename) {
        RemoteHit::Found(path) => path,
        RemoteHit::Missing => return Err("リモートにファイルがありません".into()),
        RemoteHit::Unreachable => {
            return Err("リモートのフォルダに届きません。接続を確認してからもう一度".into());
        }
    };
    let dest = library_destination(library, booth_id, filename)?;
    create_dir_timed(library)?;
    let parent = dest
        .parent()
        .ok_or_else(|| "保存先を作れません".to_string())?;
    create_dir_timed(parent)?;
    let root = canonicalize_timed(library)?;
    let parent_canon = canonicalize_timed(parent)?;
    if !parent_canon.starts_with(&root) {
        return Err("保存先がライブラリの外です".into());
    }
    // A file taken from the remote folder came from the internet even when that folder
    // could not keep the browser's mark.
    let outcome = copy_confirmed(&source, &dest, overwrite, true)?;
    Ok((dest, outcome))
}

pub fn push_file(
    source: &Path,
    remote_root: &Path,
    booth_id: &str,
    filename: &str,
    overwrite: bool,
) -> Result<(PathBuf, CopyOutcome), String> {
    if !remote_root.is_absolute() {
        return Err("リモートのフォルダが絶対パスではありません".into());
    }
    if probe_path(remote_root, PROBE_TIMEOUT) != Probe::Present {
        return Err("リモートのフォルダに届きません。接続を確認してからもう一度".into());
    }
    if !valid_booth_id(booth_id) {
        return Err("商品IDを特定できません".into());
    }
    let filename = safe_filename(filename).ok_or_else(|| "ファイル名を読めません".to_string())?;
    let dest = remote_root.join(booth_id).join(&filename);
    lexical_inside(remote_root, &dest).map_err(|_| "送信先がリモートの外です".to_string())?;
    let parent = dest
        .parent()
        .ok_or_else(|| "送信先を作れません".to_string())?;
    create_dir_timed(parent)?;
    let root = canonicalize_timed(remote_root)?;
    let parent_canon = canonicalize_timed(parent)?;
    if !parent_canon.starts_with(&root) {
        return Err("送信先がリモートの外です".into());
    }
    let outcome = copy_confirmed(source, &dest, overwrite, false)?;
    Ok((dest, outcome))
}

/// What a copy found at the destination name and what it did there.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CopyOutcome {
    /// The file was written.
    Copied,
    /// The name already holds this file (manual copies: the same bytes; automatic sync: the
    /// same size). Nothing was written.
    AlreadyThere,
    /// Another file holds the name. Nothing was written. The sizes help a person decide.
    Conflict {
        source_size: u64,
        existing_size: u64,
    },
}

fn existing_outcome(meta: &std::fs::Metadata, source_size: u64) -> CopyOutcome {
    if meta.is_file() && meta.len() == source_size {
        CopyOutcome::AlreadyThere
    } else {
        CopyOutcome::Conflict {
            source_size,
            existing_size: if meta.is_file() { meta.len() } else { 0 },
        }
    }
}

fn read_full(file: &mut std::fs::File, buf: &mut [u8]) -> std::io::Result<usize> {
    use std::io::Read;
    let mut total = 0;
    while total < buf.len() {
        match file.read(&mut buf[total..]) {
            Ok(0) => break,
            Ok(read) => total += read,
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
            Err(err) => return Err(err),
        }
    }
    Ok(total)
}

pub fn same_contents(left: &Path, right: &Path) -> std::io::Result<bool> {
    let mut left = std::fs::File::open(left)?;
    let mut right = std::fs::File::open(right)?;
    let mut left_buf = vec![0u8; 256 * 1024];
    let mut right_buf = vec![0u8; 256 * 1024];
    loop {
        let read = read_full(&mut left, &mut left_buf)?;
        let other = read_full(&mut right, &mut right_buf)?;
        if read != other || left_buf[..read] != right_buf[..other] {
            return Ok(false);
        }
        if read == 0 {
            return Ok(true);
        }
    }
}

/// A manual copy compares the bytes when the sizes match, because the person asked for
/// this one file and is waiting for it anyway. `None` means the name is free.
fn compare_with_existing(
    source: &Path,
    dest: &Path,
    source_size: u64,
) -> Result<Option<CopyOutcome>, String> {
    let meta = match std::fs::metadata(dest) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("コピー先を確認できません: {err}")),
    };
    let outcome = existing_outcome(&meta, source_size);
    if outcome == CopyOutcome::AlreadyThere
        && !same_contents(source, dest).map_err(|err| format!("コピー先と比べられません: {err}"))?
    {
        return Ok(Some(CopyOutcome::Conflict {
            source_size,
            existing_size: meta.len(),
        }));
    }
    Ok(Some(outcome))
}

/// Publish a complete file without replacing a remote file, even if another
/// process creates the destination after our existence check.
pub fn push_missing_file(
    source: &Path,
    remote_root: &Path,
    booth_id: &str,
    filename: &str,
) -> Result<CopyOutcome, String> {
    // Automatic sync runs on one dedicated worker. Keep filesystem operations
    // on that worker so a blocked share cannot accumulate detached probe threads.
    if !remote_root.is_absolute() || !remote_root.is_dir() {
        return Err("リモートのフォルダに届きません。接続後に再試行します".into());
    }
    let dest = library_destination(remote_root, booth_id, filename)?;
    let parent = dest.parent().ok_or("同期先を確認できません")?;
    std::fs::create_dir_all(parent).map_err(|err| format!("同期先を作れません: {err}"))?;
    let root = remote_root
        .canonicalize()
        .map_err(|err| format!("同期先を確認できません: {err}"))?;
    let parent_canon = parent
        .canonicalize()
        .map_err(|err| format!("同期先を確認できません: {err}"))?;
    if !parent_canon.starts_with(&root) {
        return Err("送信先がリモートの外です".into());
    }
    let before = std::fs::symlink_metadata(source)
        .map_err(|err| format!("同期元を確認できません: {err}"))?;
    if !before.is_file() || before.file_type().is_symlink() {
        return Err("同期元は通常のファイルを指定してください".into());
    }
    // A file already at the name is never replaced. The same size counts as this file;
    // automatic sync does not read both files to compare them. Another size is a conflict
    // that is reported and left for the person to resolve.
    match std::fs::symlink_metadata(&dest) {
        Ok(meta) => return Ok(existing_outcome(&meta, before.len())),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => return Err(format!("同期先を確認できません: {err}")),
    }
    let mut input =
        std::fs::File::open(source).map_err(|err| format!("同期元を開けません: {err}"))?;
    // Nextcloud's default exclude list skips `~*.tmp`. A partial copy, or one left behind
    // when a sync client renames the folder during the copy, is then never uploaded.
    let mut temp = tempfile::Builder::new()
        .prefix("~vrclibman-")
        .suffix(".tmp")
        .tempfile_in(dest.parent().unwrap())
        .map_err(|err| format!("同期用の一時ファイルを作れません: {err}"))?;
    let copied =
        std::io::copy(&mut input, &mut temp).map_err(|err| format!("同期できません: {err}"))?;
    let after = input
        .metadata()
        .map_err(|err| format!("同期元を確認できません: {err}"))?;
    if copied != before.len()
        || after.len() != before.len()
        || after.modified().ok() != before.modified().ok()
    {
        return Err("同期中に元のファイルが変更されました。次の同期で再試行します".into());
    }
    temp.as_file()
        .sync_all()
        .map_err(|err| format!("同期ファイルを保存できません: {err}"))?;
    // Before the file gets its name: writing the mark afterwards would change its date.
    carry_internet_mark(source, temp.path());
    match temp.persist_noclobber(&dest) {
        Ok(_) => Ok(CopyOutcome::Copied),
        Err(err) if err.error.kind() == std::io::ErrorKind::AlreadyExists => {
            drop(err);
            let meta = std::fs::symlink_metadata(&dest)
                .map_err(|err| format!("同期先を確認できません: {err}"))?;
            Ok(existing_outcome(&meta, before.len()))
        }
        Err(err) => Err(format!("同期ファイルを保存できません: {}", err.error)),
    }
}

/// Whether automatic sync's copy is still at `<root>/<id>/<filename>`. Unlike
/// `push_missing_file`, this creates no folder. `None` means the folder did not answer.
pub fn remote_copy_present(remote_root: &Path, booth_id: &str, filename: &str) -> Option<bool> {
    let dest = library_destination(remote_root, booth_id, filename).ok()?;
    match std::fs::symlink_metadata(dest) {
        Ok(_) => Some(true),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Some(false),
        Err(_) => None,
    }
}

/// Copy for the manual 「リモートへコピー」 and 「ローカルへコピー」. Without `overwrite`, a
/// different file at the name is reported as a conflict and left alone. With `overwrite`,
/// the person confirmed replacing it. Either way the complete file is written next to the
/// destination first and then put in place, so an interrupted copy never leaves half a file.
/// `mark` gives the copy the internet mark when the source carries none.
fn copy_confirmed(
    source: &Path,
    dest: &Path,
    overwrite: bool,
    mark: bool,
) -> Result<CopyOutcome, String> {
    match probe_file(source, PROBE_TIMEOUT) {
        Probe::Present => {}
        Probe::Absent => return Err("ファイルが見つかりません".into()),
        Probe::Unreachable => {
            return Err("保存先に届きません。接続を確認してからもう一度".into());
        }
    }
    // Only the named file itself is copied, never what a link points at.
    let (mut input, source_size) = open_plain_file(source)
        .map_err(|err| format!("コピー元を開けません: {err}"))?
        .ok_or_else(|| {
            "コピー元は通常のファイルを指定してください（リンクはコピーしません）".to_string()
        })?;
    // std::fs::copy may truncate the source when both paths name the same file.
    // File identity also catches hard links and differently spelled share paths.
    match same_file::is_same_file(source, dest) {
        Ok(true) => return Ok(CopyOutcome::AlreadyThere),
        Ok(false) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => return Err(format!("コピー先を確認できません: {err}")),
    }
    if !overwrite && let Some(outcome) = compare_with_existing(source, dest, source_size)? {
        return Ok(outcome);
    }
    let parent = dest
        .parent()
        .ok_or_else(|| "コピー先を確認できません".to_string())?;
    let mut temp = tempfile::Builder::new()
        .prefix("~vrclibman-")
        .suffix(".tmp")
        .tempfile_in(parent)
        .map_err(|err| format!("コピー用の一時ファイルを作れません: {err}"))?;
    let copied = std::io::copy(&mut input, &mut temp)
        .map_err(|err| format!("ファイルをコピーできません: {err}"))?;
    if copied != source_size {
        return Err("コピー中に元のファイルが変更されました。もう一度試してください".into());
    }
    temp.as_file()
        .sync_all()
        .map_err(|err| format!("ファイルをコピーできません: {err}"))?;
    carry_internet_mark(source, temp.path());
    if mark {
        mark_from_internet(temp.path());
    }
    if overwrite {
        temp.persist(dest)
            .map_err(|err| format!("ファイルを置き換えられません: {}", err.error))?;
        return Ok(CopyOutcome::Copied);
    }
    match temp.persist_noclobber(dest) {
        Ok(_) => Ok(CopyOutcome::Copied),
        // Someone else put a file there while this one was copied.
        Err(err) if err.error.kind() == std::io::ErrorKind::AlreadyExists => {
            drop(err);
            Ok(
                compare_with_existing(source, dest, source_size)?.unwrap_or(
                    CopyOutcome::Conflict {
                        source_size,
                        existing_size: 0,
                    },
                ),
            )
        }
        Err(err) => Err(format!("ファイルをコピーできません: {}", err.error)),
    }
}

fn find_local(row: &DownloadFact, files: &[LocalFile]) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(path) = &row.local_path {
        candidates.push(PathBuf::from(path));
    }
    for file in files {
        if file.is_dir || file.filename != row.filename {
            continue;
        }
        if file.linked_product_id.as_deref() != Some(row.booth_id.as_str()) {
            continue;
        }
        let path = PathBuf::from(&file.path);
        if !candidates.iter().any(|existing| existing == &path) {
            candidates.push(path);
        }
    }
    for path in candidates {
        match probe_file(&path, PROBE_TIMEOUT) {
            Probe::Present => return Some(path),
            Probe::Absent => {}
            Probe::Unreachable => return None,
        }
    }
    None
}

pub fn fill_local_places(snapshot: &mut Snapshot, remote_folder: &str) {
    fill_places_inner(snapshot, remote_folder, false);
}

pub fn fill_places(snapshot: &mut Snapshot, remote_folder: &str) {
    fill_places_inner(snapshot, remote_folder, true);
}

/// Local placement for the whole library, then remote lookup for the given products only.
pub fn probe_remote_for_products(
    snapshot: &mut Snapshot,
    remote_folder: &str,
    booth_ids: &[String],
) -> Vec<ProductRemoteProbe> {
    use crate::model::FilePlace;
    use std::collections::HashSet;

    fill_local_places(snapshot, remote_folder);
    let remote_folder = remote_folder.trim();
    if booth_ids.is_empty() {
        return Vec::new();
    }
    if remote_folder.is_empty() {
        return booth_ids
            .iter()
            .map(|id| ProductRemoteProbe {
                booth_id: id.clone(),
                remote_checked: true,
                remote_reachable: false,
            })
            .collect();
    }
    let id_set: HashSet<&str> = booth_ids.iter().map(|id| id.as_str()).collect();
    let remote_root = Path::new(remote_folder);
    let root_ok = probe_path(remote_root, PROBE_TIMEOUT) == Probe::Present;
    let mut reachable: HashMap<String, bool> =
        booth_ids.iter().map(|id| (id.clone(), root_ok)).collect();
    for placed in &mut snapshot.placed_downloads {
        if !id_set.contains(placed.booth_id.as_str()) {
            continue;
        }
        if placed.state == FilePlace::Local {
            continue;
        }
        if !reachable.get(&placed.booth_id).copied().unwrap_or(false) {
            continue;
        }
        match locate_remote(remote_root, &placed.booth_id, &placed.filename) {
            RemoteHit::Found(path) => {
                placed.remote_path = Some(path.display().to_string());
                placed.state = FilePlace::Remote;
            }
            RemoteHit::Missing => {}
            RemoteHit::Unreachable => {
                reachable.insert(placed.booth_id.clone(), false);
            }
        };
    }
    booth_ids
        .iter()
        .map(|id| ProductRemoteProbe {
            booth_id: id.clone(),
            remote_checked: true,
            remote_reachable: reachable.get(id).copied().unwrap_or(false),
        })
        .collect()
}

fn fill_places_inner(snapshot: &mut Snapshot, remote_folder: &str, probe_remote: bool) {
    let remote_folder = remote_folder.trim();
    snapshot.remote_configured = !remote_folder.is_empty();
    snapshot.remote_checked = !snapshot.remote_configured || probe_remote;
    let remote_root = Path::new(remote_folder);
    let mut reachable = probe_remote
        && snapshot.remote_configured
        && probe_path(remote_root, PROBE_TIMEOUT) == Probe::Present;
    let mut placed = Vec::new();
    for row in &snapshot.download_rows {
        let local = find_local(row, &snapshot.files);
        let mut remote_path = None;
        if probe_remote && reachable && local.is_none() {
            match locate_remote(remote_root, &row.booth_id, &row.filename) {
                RemoteHit::Found(path) => remote_path = Some(path),
                RemoteHit::Missing => {}
                RemoteHit::Unreachable => reachable = false,
            }
        }
        let state = classify(local.is_some(), remote_path.is_some());
        placed.push(PlacedDownload {
            booth_id: row.booth_id.clone(),
            variation: row.variation.clone(),
            filename: row.filename.clone(),
            size_bytes: row.size_bytes,
            state,
            local_path: local.map(|path| path.display().to_string()),
            remote_path: remote_path.map(|path| path.display().to_string()),
            downloadable_id: row.downloadable_id.clone(),
        });
    }
    snapshot.remote_reachable = reachable;
    snapshot.placed_downloads = placed;
}

/// Direct files (and symlinks) at `{downloads}/VRCLibMan/<booth id>/<name>`.
/// Symlinked folders are not followed. Extra directories are not entered.
pub fn staged_download_candidates(downloads: &Path) -> Vec<PathBuf> {
    if !downloads.is_absolute() {
        return Vec::new();
    }
    let Ok(root) = std::fs::canonicalize(downloads) else {
        return Vec::new();
    };
    let staging = root.join("VRCLibMan");
    let Ok(staging_meta) = std::fs::symlink_metadata(&staging) else {
        return Vec::new();
    };
    if staging_meta.file_type().is_symlink() || !staging_meta.is_dir() {
        return Vec::new();
    }
    let Ok(entries) = std::fs::read_dir(&staging) else {
        return Vec::new();
    };
    let mut found = Vec::new();
    for entry in entries.flatten() {
        let id_path = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&id_path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        let id = entry.file_name();
        let Some(id) = id.to_str() else {
            continue;
        };
        if !valid_booth_id(id) {
            continue;
        }
        let Ok(children) = std::fs::read_dir(&id_path) else {
            continue;
        };
        for child in children.flatten() {
            let path = child.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.is_dir() && !meta.file_type().is_symlink() {
                continue;
            }
            let incomplete = path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| {
                    matches!(
                        ext.to_ascii_lowercase().as_str(),
                        "crdownload" | "part" | "download" | "tmp"
                    )
                });
            if !incomplete && (meta.is_file() || meta.file_type().is_symlink()) {
                found.push(path);
            }
        }
    }
    found
}

/// Whether the library folder is the staging folder `Downloads/VRCLibMan` itself. Then a
/// staged file already sits where the library keeps it, and nothing is left to move.
pub fn staging_is_library(downloads: &Path, library: &Path) -> bool {
    if library.as_os_str().is_empty() || !library.is_absolute() || !downloads.is_absolute() {
        return false;
    }
    match (
        canonicalize_timed(&downloads.join("VRCLibMan")),
        canonicalize_timed(library),
    ) {
        (Ok(staging), Ok(library)) => same_path(&staging, &library),
        _ => false,
    }
}

/// Removes a product folder under `Downloads/VRCLibMan` when it holds nothing. Only an empty,
/// real folder named by a product ID goes; `remove_dir` refuses anything with contents.
pub fn remove_empty_staged_dir(downloads: &Path, dir: &Path) {
    let Ok(root) = std::fs::canonicalize(downloads) else {
        return;
    };
    let staging = root.join("VRCLibMan");
    let Some(id) = dir.file_name().and_then(|name| name.to_str()) else {
        return;
    };
    if !valid_booth_id(id) {
        return;
    }
    let Some(parent) = dir.parent() else {
        return;
    };
    let Ok(parent) = std::fs::canonicalize(parent) else {
        return;
    };
    if !same_path(&parent, &staging) {
        return;
    }
    let Ok(meta) = std::fs::symlink_metadata(dir) else {
        return;
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return;
    }
    let _ = std::fs::remove_dir(dir);
}

/// Removes every empty product folder under `Downloads/VRCLibMan` (the files in them were
/// moved to the library earlier). Folders with anything in them stay.
pub fn remove_empty_staged_dirs(downloads: &Path) {
    let Ok(root) = std::fs::canonicalize(downloads) else {
        return;
    };
    let Ok(entries) = std::fs::read_dir(root.join("VRCLibMan")) else {
        return;
    };
    for entry in entries.flatten() {
        remove_empty_staged_dir(&root, &entry.path());
    }
}

/// Moves `source` into `library/<booth_id>/<filename>` without replacing anything. A file
/// already at that name stays, and so does `source`. A source already at that place is kept.
pub fn move_into_library_with(
    rename: RenameNoReplace,
    source: &Path,
    library: &Path,
    booth_id: &str,
    filename: &str,
) -> Result<PathBuf, String> {
    place_verified_file(
        rename,
        source,
        library,
        booth_id,
        filename,
        TakenName::Refuse,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn copy_only(_: &Path, _: &Path) -> std::io::Result<()> {
        Err(std::io::ErrorKind::Unsupported.into())
    }

    #[test]
    fn failed_path_comparisons_do_not_turn_into_matches() {
        assert!(!same_path(Path::new("../one.zip"), Path::new("../two.zip")));
        assert!(same_path(Path::new("one.zip"), Path::new("one.zip")));
    }

    #[test]
    fn unsafe_names_do_not_reach_the_host_or_the_copy_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.zip");
        fs::write(&source, b"source").unwrap();
        let dest = dir.path().join("library");
        fs::create_dir(&dest).unwrap();
        for name in ["../other.zip", "NUL.zip", "sub/file", "file:extra", "file."] {
            let result = move_to_free_name_with(
                &source,
                &dest,
                name,
                Some(|_, _| panic!("unexpected rename")),
            );
            assert!(result.is_err());
            assert_eq!(fs::read(&source).unwrap(), b"source");
        }
        assert_eq!(fs::read_dir(&dest).unwrap().count(), 0);
        assert!(!dir.path().join("other.zip").exists());
    }

    #[test]
    fn staging_numbers_a_collision_but_an_explicit_move_keeps_the_source() {
        let dir = tempfile::tempdir().unwrap();
        let root = without_verbatim_prefix(&fs::canonicalize(dir.path()).unwrap());
        let downloads = root.join("downloads");
        let library = root.join("library");
        fs::create_dir(&downloads).unwrap();
        let staged = prepare_staging_dir(&downloads, "900001")
            .unwrap()
            .join("item.zip");
        let dest = library.join("900001/item.zip");
        fs::create_dir_all(dest.parent().unwrap()).unwrap();
        fs::write(&dest, b"original").unwrap();
        fs::write(&staged, b"new").unwrap();
        assert!(
            move_into_library_with(copy_only, &staged, &library, "900001", "item.zip").is_err()
        );
        assert_eq!(fs::read(&staged).unwrap(), b"new");
        let placed =
            place_staged_download_with(copy_only, &staged, &downloads, &library, "900001").unwrap();
        assert_eq!(placed, library.join("900001/item (2).zip"));
        assert_eq!(fs::read(&dest).unwrap(), b"original");
        assert_eq!(fs::read(&placed).unwrap(), b"new");
        assert!(!staged.exists());
    }
}
