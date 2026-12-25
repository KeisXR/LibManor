use crate::model::{DownloadFact, FilePlace, LocalFile, PlacedDownload};
use crate::view::Snapshot;
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

/// A disconnected UNC or SMB path can block `metadata` for a long time.
/// Callers wait at most this long and leave the blocked read on its own thread.
pub(crate) const PROBE_TIMEOUT: Duration = Duration::from_millis(1500);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Probe {
    Present,
    Absent,
    Unreachable,
}

pub(crate) fn classify(local_present: bool, remote_present: bool) -> FilePlace {
    if local_present {
        FilePlace::Local
    } else if remote_present {
        FilePlace::Remote
    } else {
        FilePlace::Missing
    }
}

pub(crate) fn valid_booth_id(value: &str) -> bool {
    (4..=12).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_digit())
}

pub(crate) fn safe_filename(value: &str) -> Option<String> {
    let name = value.trim();
    if name.is_empty() || name.chars().count() > 180 {
        return None;
    }
    if name == "." || name == ".." {
        return None;
    }
    if name.chars().any(|ch| {
        matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || ch.is_control()
    }) {
        return None;
    }
    // Checked on every system: a library or remote folder may be copied to Windows later.
    // Windows drops a trailing dot, so `a.zip.` would be saved as another name.
    if name.ends_with('.') || windows_device_name(name) {
        return None;
    }
    Some(name.to_string())
}

/// `CON`, `NUL`, `COM1` and the like name a device on Windows, with any extension
/// (`nul.zip`) and with spaces before it (`con .txt`).
fn windows_device_name(name: &str) -> bool {
    let base = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    if matches!(
        base.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return true;
    }
    let rest = base
        .strip_prefix("COM")
        .or_else(|| base.strip_prefix("LPT"));
    matches!(
        rest,
        Some("0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
    )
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

pub(crate) fn filename_extension(name: &str) -> Option<&str> {
    name.trim_end_matches(['.', ' '])
        .rsplit_once('.')
        .map(|(_, ext)| ext.trim())
        .filter(|ext| !ext.is_empty())
}

/// Whether opening `path` with the default application would run it rather than show it.
/// Windows drops trailing dots and spaces from a name, so `tool.exe.` is `tool.exe`.
pub(crate) fn runs_when_opened(path: &Path) -> bool {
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

/// バリエーション名を整える。名前はデータベースと画面にだけ使い、パスには組み込まない
/// （保存先は商品IDとファイル名だけで決まる）。BOOTH の版名には「通常版 / Normal」や
/// 「PC/Quest」のように `/` を含むものがあるので通す。`\`・制御文字・`..` の区切りは拒む。
pub(crate) fn clean_variation(value: &str) -> Option<String> {
    let name = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() || name.chars().count() > 80 {
        return None;
    }
    if name
        .chars()
        .any(|ch| matches!(ch, '\\' | '\0') || ch.is_control())
    {
        return None;
    }
    if name.split('/').any(|segment| segment.trim() == "..") {
        return None;
    }
    Some(name)
}

fn staged_path_error() -> String {
    format!(
        "移動できるのは、ダウンロードフォルダの VRCLibMan{0}商品ID{0}ファイル名 だけです",
        std::path::MAIN_SEPARATOR
    )
}

#[cfg(test)]
std::thread_local! {
    static TEST_DOWNLOADS: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(crate) fn set_test_downloads(path: Option<PathBuf>) {
    TEST_DOWNLOADS.with(|slot| *slot.borrow_mut() = path);
}

pub(crate) fn downloads_folder() -> Result<PathBuf, String> {
    #[cfg(test)]
    if let Some(path) = TEST_DOWNLOADS.with(|slot| slot.borrow().clone()) {
        return Ok(path);
    }
    known_downloads_folder()
}

#[cfg(windows)]
fn known_downloads_folder() -> Result<PathBuf, String> {
    use std::os::windows::ffi::OsStringExt;

    #[repr(C)]
    struct Guid {
        data1: u32,
        data2: u16,
        data3: u16,
        data4: [u8; 8],
    }
    // FOLDERID_Downloads {374DE290-123F-4565-9164-39C4925E467B}
    const FOLDERID_DOWNLOADS: Guid = Guid {
        data1: 0x374D_E290,
        data2: 0x123F,
        data3: 0x4565,
        data4: [0x91, 0x64, 0x39, 0xC4, 0x92, 0x5E, 0x46, 0x7B],
    };
    #[link(name = "shell32")]
    unsafe extern "system" {
        fn SHGetKnownFolderPath(
            rfid: *const Guid,
            flags: u32,
            token: isize,
            path: *mut *mut u16,
        ) -> i32;
    }
    #[link(name = "ole32")]
    unsafe extern "system" {
        fn CoTaskMemFree(pointer: *mut std::ffi::c_void);
    }
    // SAFETY: SHGetKnownFolderPath writes a CoTaskMem-allocated wide string on success.
    // The pointer is freed with CoTaskMemFree before this function returns.
    unsafe {
        let mut raw = std::ptr::null_mut();
        let code = SHGetKnownFolderPath(&FOLDERID_DOWNLOADS, 0, 0, &mut raw);
        if code != 0 || raw.is_null() {
            return Err("ダウンロードフォルダを確認できません".into());
        }
        let mut length = 0usize;
        while *raw.add(length) != 0 {
            length += 1;
        }
        let text = std::ffi::OsString::from_wide(std::slice::from_raw_parts(raw, length));
        CoTaskMemFree(raw.cast());
        Ok(PathBuf::from(text))
    }
}

#[cfg(target_os = "linux")]
fn known_downloads_folder() -> Result<PathBuf, String> {
    linux_downloads_folder(dirs::download_dir(), dirs::home_dir())
}

#[cfg(target_os = "linux")]
fn linux_downloads_folder(
    configured: Option<PathBuf>,
    home: Option<PathBuf>,
) -> Result<PathBuf, String> {
    // dirs reads XDG_DOWNLOAD_DIR from user-dirs.dirs, including localized and
    // relocated folders. Preserve the previous default when XDG has no directory.
    let path = configured
        .or_else(|| home.map(|home| home.join("Downloads")))
        .ok_or_else(|| "ダウンロードフォルダを確認できません".to_string())?;
    if !path.is_absolute()
        || path
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return Err("ダウンロードフォルダの場所が不正です".into());
    }
    Ok(path)
}

#[cfg(not(any(windows, target_os = "linux")))]
fn known_downloads_folder() -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME")
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "ダウンロードフォルダを確認できません".to_string())?;
    Ok(PathBuf::from(home).join("Downloads"))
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

pub(crate) fn same_path(left: &Path, right: &Path) -> bool {
    path_keys(left).ok() == path_keys(right).ok()
}

/// Windows `canonicalize` returns `\\?\` verbatim paths. `path_keys` already
/// ignores that prefix when it compares paths. The download target needs the
/// plain form, because WebView2 mishandles the verbatim prefix.
///
/// `\\?\C:\...` becomes `C:\...`, and `\\?\UNC\server\share\...` becomes
/// `\\server\share\...`. A path without that prefix is unchanged, so this is a
/// no-op for ordinary Linux canonical paths.
pub(crate) fn without_verbatim_prefix(path: &Path) -> PathBuf {
    let Some(text) = path.to_str() else {
        return path.to_path_buf();
    };
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    path.to_path_buf()
}

/// Test fixtures live under the temp folder. Some runners hand out a path that
/// only resolves to the real one (a Windows 8.3 short name like `RUNNER~1`, or
/// macOS `/var` -> `/private/var`). The staging code compares canonical paths,
/// so fixtures start from the resolved temp folder too.
#[cfg(test)]
pub(crate) fn resolved_temp_dir() -> PathBuf {
    let temp = std::env::temp_dir();
    without_verbatim_prefix(&std::fs::canonicalize(&temp).unwrap_or(temp))
}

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
pub(crate) fn staged_download_ok(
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
pub(crate) fn staged_download_shaped(source: &Path, downloads: &Path, booth_id: &str) -> bool {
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
pub(crate) fn prepare_staging_dir(downloads: &Path, booth_id: &str) -> Result<PathBuf, String> {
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

pub(crate) fn filename_is_number(name: &str) -> bool {
    let name = name.trim();
    (4..=12).contains(&name.len()) && name.bytes().all(|byte| byte.is_ascii_digit())
}

/// BOOTH で配られるアセットの拡張子。パッケージに加え、音声・画像・3D を単体で配る商品がある
/// （無料の環境音の mp3 が弾かれ、受け取ったのに失敗になっていた）。
/// HTML・プログラム・説明書の PDF は入れない。拡張の `companion.js`・`download-route.js` と見本も同じ並び。
pub(crate) const ASSET_EXTENSIONS: &[&str] = &[
    "unitypackage",
    "zip",
    "rar",
    "7z",
    "vrm",
    "fbx",
    "blend",
    "obj",
    "exr",
    "hdr",
    "mp4",
    "mp3",
    "wav",
    "ogg",
    "flac",
    "m4a",
    "aac",
    "png",
    "jpg",
    "jpeg",
    "webp",
    "psd",
    "clip",
];

pub(crate) const NOT_AN_ASSET_MESSAGE: &str = "ライブラリへ移せるのは、zip・unitypackage・画像などアセットのファイルだけです。このファイルはダウンロードフォルダに残しました";

pub(crate) fn is_packaged_asset(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    ASSET_EXTENSIONS.iter().any(|ext| {
        let suffix = format!(".{ext}");
        match lower.strip_suffix(&suffix) {
            Some(stem) => !stem.is_empty() && !stem.ends_with(' ') && !stem.ends_with('.'),
            None => false,
        }
    })
}

/// Prefer the row's real filename. A number-only row takes the download's suggested name.
/// The result is a single path segment, never a directory.
pub(crate) fn choose_download_name(row_filename: &str, suggested: &str) -> String {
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

pub(crate) fn looks_like_login_page(bytes: &[u8]) -> bool {
    let bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    let text = String::from_utf8_lossy(bytes);
    let trimmed = text
        .trim_start()
        .trim_start_matches('\u{feff}')
        .to_ascii_lowercase();
    trimmed.starts_with("<!doctype") || trimmed.starts_with("<html") || trimmed.starts_with("<head")
}

pub(crate) fn file_looks_like_login_page(path: &Path) -> bool {
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    let mut buf = [0u8; 1024];
    let Ok(read) = std::io::Read::read(&mut file, &mut buf) else {
        return false;
    };
    looks_like_login_page(&buf[..read])
}

pub(crate) fn probe_path(path: &Path, timeout: Duration) -> Probe {
    let path = path.to_path_buf();
    wait_for(timeout, move || match std::fs::metadata(&path) {
        Ok(_) => Probe::Present,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Probe::Absent,
        Err(_) => Probe::Unreachable,
    })
    .unwrap_or(Probe::Unreachable)
}

pub(crate) fn probe_file(path: &Path, timeout: Duration) -> Probe {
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

pub(crate) fn wait_for<T>(timeout: Duration, work: impl FnOnce() -> T + Send + 'static) -> Option<T>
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
pub(crate) fn canonical_or_nearest(path: &Path) -> Option<PathBuf> {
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
pub(crate) const MAX_NUMBERED_NAME: u32 = 9999;

/// `name` itself for index 1, then `stem (index).ext`. The extension stays last.
pub(crate) fn numbered_name(name: &str, index: u32) -> String {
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

/// Rename that fails when `dest` exists. Any other error means rename is not available
/// here (another volume, or a file system without the operation) and the caller copies.
#[cfg(windows)]
fn rename_noreplace(source: &Path, dest: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(existing: *const u16, new: *const u16, flags: u32) -> i32;
    }
    let wide = |path: &Path| {
        path.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect::<Vec<u16>>()
    };
    let (from, to) = (wide(source), wide(dest));
    // SAFETY: both buffers are NUL-terminated UTF-16 strings that outlive the call.
    // Flags 0 leave out MOVEFILE_REPLACE_EXISTING, so an existing `dest` is an error,
    // and MOVEFILE_COPY_ALLOWED, so another volume is an error the caller copies around.
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0) } != 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(not(windows))]
fn rename_noreplace(source: &Path, dest: &Path) -> std::io::Result<()> {
    // A hard link is made only when `dest` does not exist yet.
    std::fs::hard_link(source, dest)?;
    if let Err(err) = std::fs::remove_file(source) {
        let _ = std::fs::remove_file(dest);
        return Err(err);
    }
    Ok(())
}

/// Windows keeps "this file came from the internet" in a second stream of the file,
/// `Zone.Identifier`, and asks before running a program that carries it (also one unpacked
/// from a marked archive). A browser writes it; a file this app receives or copies itself has
/// none unless it is written here. Zone 3 is the internet. The address the file came from is
/// left out: a download address is signed and is not kept anywhere.
#[cfg(windows)]
const INTERNET_ZONE: &[u8] = b"[ZoneTransfer]\r\nZoneId=3\r\n";

/// A browser's mark is a few lines. Anything longer is not carried over.
#[cfg(windows)]
const ZONE_MARK_LIMIT: u64 = 16 * 1024;

#[cfg(windows)]
fn zone_stream(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(":Zone.Identifier");
    PathBuf::from(name)
}

#[cfg(windows)]
fn zone_mark(path: &Path) -> Option<Vec<u8>> {
    use std::io::Read;
    let mut mark = Vec::new();
    std::fs::File::open(zone_stream(path))
        .ok()?
        .take(ZONE_MARK_LIMIT + 1)
        .read_to_end(&mut mark)
        .ok()?;
    (!mark.is_empty() && mark.len() as u64 <= ZONE_MARK_LIMIT).then_some(mark)
}

/// Opening a stream of a missing file would create that file, so only an existing file is
/// written to. A failure is ignored: FAT, exFAT and some shares have no second stream.
#[cfg(windows)]
fn write_zone_mark(path: &Path, mark: &[u8]) {
    if std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file()) {
        let _ = std::fs::write(zone_stream(path), mark);
    }
}

/// Mark a file this app received from the internet, unless it is marked already.
pub(crate) fn mark_from_internet(path: &Path) {
    #[cfg(windows)]
    if zone_mark(path).is_none() {
        write_zone_mark(path, INTERNET_ZONE);
    }
    #[cfg(not(windows))]
    let _ = path;
}

/// Give a copy the mark of the file it was copied from. A move within one volume keeps the
/// mark by itself; a copy (another volume, a remote folder) starts without one.
pub(crate) fn carry_internet_mark(source: &Path, copy: &Path) {
    #[cfg(windows)]
    if let Some(mark) = zone_mark(source) {
        write_zone_mark(copy, &mark);
    }
    #[cfg(not(windows))]
    let _ = (source, copy);
}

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
            "元のファイルを削除できないため、移動を取りやめました。ほかのアプリが使っていないか確認してから、もう一度試してください: {err}"
        ));
    }
    Ok(Claim::Placed)
}

fn claim_name(source: &Path, dest: &Path, try_rename: bool) -> Result<Claim, String> {
    if try_rename {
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
pub(crate) fn move_to_free_name(source: &Path, dir: &Path, name: &str) -> Result<PathBuf, String> {
    move_to_free_name_with(source, dir, name, true)
}

fn move_to_free_name_with(
    source: &Path,
    dir: &Path,
    name: &str,
    try_rename: bool,
) -> Result<PathBuf, String> {
    for index in 1..=MAX_NUMBERED_NAME {
        let dest = dir.join(numbered_name(name, index));
        if claim_name(source, &dest, try_rename)? == Claim::Placed {
            return Ok(dest);
        }
    }
    Err("同じ名前のファイルが多すぎるため、保存先の名前を決められません".into())
}

pub(crate) fn library_destination(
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

pub(crate) fn place_staged_download(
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
    place_verified_file(&source, library, booth_id, &filename)
}

pub(crate) fn place_into_library(
    source: &Path,
    library: Option<&Path>,
    booth_id: &str,
) -> Result<PathBuf, String> {
    let Some(library) = library.filter(|path| !path.as_os_str().is_empty()) else {
        return Err("ライブラリのフォルダを選んでから、自動整理をオンにしてください".into());
    };
    let downloads = downloads_folder()?;
    place_staged_download(source, &downloads, library, booth_id)
}

fn place_verified_file(
    source: &Path,
    library: &Path,
    booth_id: &str,
    filename: &str,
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
    move_to_free_name(source, parent, filename)
}

#[derive(Debug)]
pub(crate) enum RemoteHit {
    Found(PathBuf),
    Missing,
    Unreachable,
}

pub(crate) fn locate_remote(root: &Path, booth_id: &str, filename: &str) -> RemoteHit {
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

pub(crate) fn pull_file(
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

pub(crate) fn push_file(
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
pub(crate) enum CopyOutcome {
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

fn same_contents(left: &Path, right: &Path) -> std::io::Result<bool> {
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
pub(crate) fn push_missing_file(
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
pub(crate) fn remote_copy_present(
    remote_root: &Path,
    booth_id: &str,
    filename: &str,
) -> Option<bool> {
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

pub(crate) fn fill_local_places(snapshot: &mut Snapshot, remote_folder: &str) {
    fill_places_inner(snapshot, remote_folder, false);
}

pub(crate) fn fill_places(snapshot: &mut Snapshot, remote_folder: &str) {
    fill_places_inner(snapshot, remote_folder, true);
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProductRemoteProbe {
    pub booth_id: String,
    pub remote_checked: bool,
    pub remote_reachable: bool,
}

/// Local placement for the whole library, then remote lookup for the given products only.
pub(crate) fn probe_remote_for_products(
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
pub(crate) fn staged_download_candidates(downloads: &Path) -> Vec<PathBuf> {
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
pub(crate) fn staging_is_library(downloads: &Path, library: &Path) -> bool {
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
pub(crate) fn remove_empty_staged_dir(downloads: &Path, dir: &Path) {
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
pub(crate) fn remove_empty_staged_dirs(downloads: &Path) {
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
pub(crate) fn move_into_library(
    source: &Path,
    library: &Path,
    booth_id: &str,
    filename: &str,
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
    match claim_name(source, &dest, true)? {
        Claim::Placed => Ok(dest),
        Claim::Taken => {
            Err("移動先に同じ名前のファイルがあります。元のファイルはそのまま残しました".into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    /// `/` を含む BOOTH の版名は、そのまま残す（パスには使わない）。
    #[test]
    fn variation_names_may_contain_a_slash() {
        assert_eq!(
            clean_variation("通常版 / Normal").as_deref(),
            Some("通常版 / Normal")
        );
        assert_eq!(clean_variation("PC/Quest").as_deref(), Some("PC/Quest"));
        assert_eq!(
            clean_variation("  PC/Quest   対応 ").as_deref(),
            Some("PC/Quest 対応")
        );
        assert!(clean_variation(&"あ".repeat(81)).is_none());
        assert!(clean_variation(&"あ".repeat(80)).is_some());
        assert!(clean_variation("   ").is_none());
        assert!(clean_variation("../通常").is_none());
        assert!(clean_variation("通常 / .. / 版").is_none());
        assert!(clean_variation("通常\\版").is_none());
        assert!(clean_variation("通常\0版").is_none());
        assert!(clean_variation("通常\u{001b}版").is_none());
    }

    #[test]
    fn staged_candidates_skip_incomplete_downloads() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("VRCLibMan/123456");
        std::fs::create_dir_all(&dir).unwrap();
        for name in [
            "complete.zip",
            "pending.zip.crdownload",
            "pending.zip.part",
            "pending.DOWNLOAD",
            "pending.tmp",
        ] {
            std::fs::write(dir.join(name), b"data").unwrap();
        }
        // Compare the tail components only: the returned paths may carry the platform's
        // resolved prefix (macOS /private, Windows verbatim), the tempdir path does not.
        let found = staged_download_candidates(root.path());
        assert_eq!(found.len(), 1, "{found:?}");
        assert!(
            found[0].ends_with(
                std::path::Path::new("VRCLibMan")
                    .join("123456")
                    .join("complete.zip")
            ),
            "{found:?}"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_downloads_support_xdg_and_keep_a_safe_default() {
        let home = PathBuf::from("/home/example");
        for path in ["/home/example/ダウンロード", "/mnt/data/downloads"] {
            assert_eq!(
                linux_downloads_folder(Some(path.into()), Some(home.clone())).unwrap(),
                PathBuf::from(path)
            );
        }
        assert_eq!(
            linux_downloads_folder(None, Some(home)).unwrap(),
            PathBuf::from("/home/example/Downloads")
        );
        assert!(linux_downloads_folder(None, None).is_err());
        for path in ["relative", "/home/example/../elsewhere"] {
            assert!(linux_downloads_folder(Some(path.into()), None).is_err());
        }
        assert!(linux_downloads_folder(None, Some("relative".into())).is_err());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_reads_the_xdg_downloads_configuration_without_widening_the_staging_root() {
        const CHILD: &str = "VRCLIBMAN_TEST_XDG_DOWNLOADS";
        if let Some(expected) = std::env::var_os(CHILD) {
            let downloads = known_downloads_folder().unwrap();
            assert_eq!(downloads, PathBuf::from(expected));
            let source = downloads.join("VRCLibMan/900001/body.unitypackage");
            write_file(&source, b"pkg");
            assert!(staged_download_ok(&source, &downloads, "900001").is_ok());
            let unrelated = downloads
                .parent()
                .unwrap()
                .join("other/VRCLibMan/900001/body.unitypackage");
            write_file(&unrelated, b"other");
            assert!(staged_download_ok(&unrelated, &downloads, "900001").is_err());
            return;
        }
        // Use a child process so parallel tests never observe a temporary global
        // XDG_CONFIG_HOME. Only fixture paths are written by that process.
        let root = tempfile::tempdir_in(resolved_temp_dir()).unwrap();
        let config = root.path().join("config");
        let downloads = root.path().join("ダウンロード");
        std::fs::create_dir(&config).unwrap();
        std::fs::write(
            config.join("user-dirs.dirs"),
            format!("XDG_DOWNLOAD_DIR=\"{}\"\n", downloads.display()),
        )
        .unwrap();
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "library_files::tests::linux_reads_the_xdg_downloads_configuration_without_widening_the_staging_root", "--nocapture"])
            .env("XDG_CONFIG_HOME", config)
            .env(CHILD, downloads)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&result.stdout),
            String::from_utf8_lossy(&result.stderr)
        );
    }

    #[test]
    fn file_place_prefers_local_then_remote() {
        assert_eq!(classify(true, false), FilePlace::Local);
        assert_eq!(classify(true, true), FilePlace::Local);
        assert_eq!(classify(false, true), FilePlace::Remote);
        assert_eq!(classify(false, false), FilePlace::Missing);
    }

    #[test]
    fn blocked_probe_returns_before_the_call_finishes() {
        let started = Instant::now();
        let result = wait_for(Duration::from_millis(80), || {
            std::thread::sleep(Duration::from_millis(600));
            Probe::Present
        });
        assert!(result.is_none());
        assert!(started.elapsed() < Duration::from_millis(400));
    }

    fn fixture_root(name: &str) -> PathBuf {
        let root = resolved_temp_dir().join(format!("vrclibman-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        root
    }

    fn write_file(path: &Path, bytes: &[u8]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }

    #[test]
    fn staged_download_accepts_only_the_known_folder_product_file() {
        let root = fixture_root("intake");
        let downloads = root.join("Downloads");
        let library = root.join("library");
        std::fs::create_dir_all(&library).unwrap();
        let good = downloads
            .join("VRCLibMan")
            .join("900001")
            .join("body.unitypackage");
        write_file(&good, b"pkg");
        let unrelated = root
            .join("unrelated")
            .join("VRCLibMan")
            .join("999999")
            .join("body.unitypackage");
        write_file(&unrelated, b"other");
        let documents = root
            .join("Documents")
            .join("VRCLibMan")
            .join("900001")
            .join("body.unitypackage");
        write_file(&documents, b"repo");
        let executable = root.join("Local").join("VRCLibMan").join("VRCLibMan.exe");
        write_file(&executable, b"exe");
        let nested = downloads
            .join("VRCLibMan")
            .join("900001")
            .join("extra")
            .join("body.unitypackage");
        write_file(&nested, b"nested");
        let wrong_id = downloads
            .join("VRCLibMan")
            .join("999999")
            .join("body.unitypackage");
        write_file(&wrong_id, b"wrong");
        let escaped = downloads
            .join("VRCLibMan")
            .join("900001")
            .join("..")
            .join("900001")
            .join("body.unitypackage");

        assert!(staged_download_ok(&good, &downloads, "900001").is_ok());
        assert!(staged_download_ok(&unrelated, &downloads, "900001").is_err());
        assert!(staged_download_ok(&unrelated, &downloads, "999999").is_err());
        assert!(staged_download_ok(&documents, &downloads, "900001").is_err());
        assert!(staged_download_ok(&executable, &downloads, "900001").is_err());
        assert!(staged_download_ok(&nested, &downloads, "900001").is_err());
        assert!(staged_download_ok(&wrong_id, &downloads, "900001").is_err());
        assert!(staged_download_ok(&escaped, &downloads, "900001").is_err());
        assert!(
            staged_download_ok(
                Path::new("Downloads/VRCLibMan/900001/body.unitypackage"),
                &downloads,
                "900001"
            )
            .is_err()
        );
        assert!(safe_filename("../secret.unitypackage").is_none());
        assert!(clean_variation("../通常").is_none());
        assert!(clean_variation("通常/..").is_none());
        assert!(clean_variation("通常\\版").is_none());
        assert!(clean_variation("通常\u{0007}版").is_none());

        let placed = place_staged_download(&good, &downloads, &library, "900001").unwrap();
        assert!(!good.exists());
        assert_eq!(placed, library.join("900001").join("body.unitypackage"));
        assert_eq!(std::fs::read(&placed).unwrap(), b"pkg");
        assert!(unrelated.exists());
        assert!(documents.exists());
        assert!(executable.exists());
        assert!(place_into_library(&good, None, "900001").is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn lowercase_vrclibman_folder_matches_only_on_windows() {
        let root = fixture_root("case");
        let downloads = root.join("Downloads");
        let lower = downloads
            .join("vrclibman")
            .join("900001")
            .join("body.unitypackage");
        write_file(&lower, b"pkg");
        let result = staged_download_ok(&lower, &downloads, "900001");
        if cfg!(windows) {
            assert!(result.is_ok(), "{}", result.unwrap_err());
        } else {
            assert!(result.is_err());
            assert!(lower.exists());
        }
        let exact = downloads
            .join("VRCLibMan")
            .join("900001")
            .join("Body.unitypackage");
        write_file(&exact, b"Exact");
        assert!(staged_download_ok(&exact, &downloads, "900001").is_ok());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(windows)]
    #[test]
    fn staged_download_rejects_windows_symlinks_when_creation_is_allowed() {
        let root = fixture_root("winlink");
        let downloads = root.join("Downloads");
        let outside = root.join("outside.unitypackage");
        write_file(&outside, b"secret");
        let link = downloads
            .join("VRCLibMan")
            .join("900001")
            .join("body.unitypackage");
        std::fs::create_dir_all(link.parent().unwrap()).unwrap();
        if let Err(err) = std::os::windows::fs::symlink_file(&outside, &link) {
            let _ = std::fs::remove_dir_all(&root);
            if err.raw_os_error() == Some(1314) {
                return;
            }
            panic!("{err}");
        }
        assert!(staged_download_ok(&link, &downloads, "900001").is_err());
        assert_eq!(std::fs::read(&outside).unwrap(), b"secret");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Windows は junction、unix は symlink で Downloads を別の場所へ向ける。
    /// 作れない環境ではテストを飛ばす。
    fn link_dir(target: &Path, link: &Path) -> bool {
        #[cfg(windows)]
        {
            std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(link)
                .arg(target)
                .output()
                .map(|out| out.status.success())
                .unwrap_or(false)
                && link.exists()
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).is_ok()
        }
    }

    fn unlink_dir(link: &Path) {
        #[cfg(windows)]
        let _ = std::fs::remove_dir(link);
        #[cfg(unix)]
        let _ = std::fs::remove_file(link);
    }

    #[test]
    fn staged_download_accepts_downloads_behind_a_junction() {
        let root = fixture_root("junction");
        let real = root.join("real-downloads");
        let downloads = root.join("Downloads");
        std::fs::create_dir_all(&real).unwrap();
        if !link_dir(&real, &downloads) {
            eprintln!("skip: could not link the Downloads folder");
            let _ = std::fs::remove_dir_all(&root);
            return;
        }

        // 書いたままの Downloads 経由のパスは今まで通り通る。
        let via_link = downloads
            .join("VRCLibMan")
            .join("900001")
            .join("body.unitypackage");
        write_file(&via_link, b"dummy");
        assert!(staged_download_ok(&via_link, &downloads, "900001").is_ok());

        // 実体側の名前で届いたパスも通る（内蔵ブラウザと起動時の取り込み）。
        let real_root = without_verbatim_prefix(&std::fs::canonicalize(&real).unwrap());
        let canonical = real_root
            .join("VRCLibMan")
            .join("900001")
            .join("body.unitypackage");
        assert!(staged_download_ok(&canonical, &downloads, "900001").is_ok());
        assert!(staged_download_ok(&canonical, &downloads, "999999").is_err());

        let staging = prepare_staging_dir(&downloads, "900002").unwrap();
        let fresh = staging.join("fresh.unitypackage");
        std::fs::write(&fresh, b"dummy").unwrap();
        assert!(staged_download_ok(&fresh, &downloads, "900002").is_ok());

        let candidates = staged_download_candidates(&downloads);
        assert_eq!(candidates.len(), 2);
        for path in &candidates {
            let booth_id = path
                .parent()
                .unwrap()
                .file_name()
                .unwrap()
                .to_string_lossy();
            assert!(staged_download_ok(path, &downloads, &booth_id).is_ok());
        }

        // 実体の外にある同じ形のパスは今まで通り断る。
        let elsewhere = root
            .join("other")
            .join("VRCLibMan")
            .join("900001")
            .join("body.unitypackage");
        write_file(&elsewhere, b"dummy");
        assert!(staged_download_ok(&elsewhere, &downloads, "900001").is_err());

        unlink_dir(&downloads);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn staged_download_rejects_symlinks_that_leave_the_folder() {
        let root = fixture_root("link");
        let downloads = root.join("Downloads");
        let outside = root.join("outside.unitypackage");
        write_file(&outside, b"secret");
        let link = downloads
            .join("VRCLibMan")
            .join("900001")
            .join("body.unitypackage");
        std::fs::create_dir_all(link.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        let error = staged_download_ok(&link, &downloads, "900001").unwrap_err();
        assert!(error.contains("シンボリックリンク") || error.contains("VRCLibMan"));
        assert_eq!(std::fs::read(&outside).unwrap(), b"secret");

        let pocket = root.join("pocket");
        write_file(&pocket.join("900001").join("body.unitypackage"), b"pocket");
        let linked_root = root.join("linked-downloads");
        std::fs::create_dir_all(&linked_root).unwrap();
        std::os::unix::fs::symlink(&pocket, linked_root.join("VRCLibMan")).unwrap();
        let via = linked_root
            .join("VRCLibMan")
            .join("900001")
            .join("body.unitypackage");
        assert!(staged_download_ok(&via, &linked_root, "900001").is_err());
        assert!(pocket.join("900001").join("body.unitypackage").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn symlink_outside_the_library_is_refused() {
        let root = std::env::temp_dir().join(format!("vrclibman-escape-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let library = root.join("library");
        let outside = root.join("outside");
        let downloads = root.join("Downloads");
        let staging = downloads.join("VRCLibMan").join("424242");
        std::fs::create_dir_all(&library).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::create_dir_all(&staging).unwrap();
        std::os::unix::fs::symlink(&outside, library.join("424242")).unwrap();
        let source = staging.join("body.unitypackage");
        std::fs::write(&source, b"pkg").unwrap();
        let err = place_staged_download(&source, &downloads, &library, "424242").unwrap_err();
        assert!(err.contains("外"));
        assert!(source.exists());
        assert!(std::fs::read_dir(&outside).unwrap().next().is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn remote_lookup_finds_a_booth_folder_and_reports_a_missing_root() {
        let root = std::env::temp_dir().join(format!("vrclibman-remote-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("424242")).unwrap();
        let file = root.join("424242").join("body.unitypackage");
        std::fs::write(&file, b"pkg").unwrap();
        match locate_remote(&root, "424242", "body.unitypackage") {
            RemoteHit::Found(path) => assert_eq!(path, file),
            other => panic!("expected the file, got {other:?}"),
        }
        assert!(matches!(
            locate_remote(&root, "424242", "missing.unitypackage"),
            RemoteHit::Missing
        ));
        let started = Instant::now();
        assert!(matches!(
            locate_remote(
                Path::new("/tmp/vrclibman-no-such-remote-root"),
                "424242",
                "body.unitypackage"
            ),
            RemoteHit::Unreachable
        ));
        assert!(started.elapsed() < Duration::from_secs(1));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn pull_and_push_copy_only_the_named_file() {
        let root = std::env::temp_dir().join(format!("vrclibman-copy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let remote = root.join("remote");
        let library = root.join("library");
        std::fs::create_dir_all(remote.join("424242")).unwrap();
        std::fs::create_dir_all(&library).unwrap();
        std::fs::write(remote.join("424242").join("body.unitypackage"), b"remote").unwrap();
        let (pulled, outcome) =
            pull_file(&remote, &library, "424242", "body.unitypackage", false).unwrap();
        assert_eq!(outcome, CopyOutcome::Copied);
        assert_eq!(std::fs::read(&pulled).unwrap(), b"remote");
        assert!(remote.join("424242").join("body.unitypackage").exists());
        std::fs::write(&pulled, b"local").unwrap();
        // Another file under the name is reported and left as it is.
        let (pushed, outcome) =
            push_file(&pulled, &remote, "424242", "body.unitypackage", false).unwrap();
        assert_eq!(
            outcome,
            CopyOutcome::Conflict {
                source_size: 5,
                existing_size: 6
            }
        );
        assert_eq!(std::fs::read(&pushed).unwrap(), b"remote");
        // Replacing it is a separate, confirmed request.
        let (pushed, outcome) =
            push_file(&pulled, &remote, "424242", "body.unitypackage", true).unwrap();
        assert_eq!(outcome, CopyOutcome::Copied);
        assert_eq!(std::fs::read(pushed).unwrap(), b"local");
        assert_eq!(std::fs::read(&pulled).unwrap(), b"local");
        // The same bytes under the name: nothing to do.
        let (_, outcome) =
            pull_file(&remote, &library, "424242", "body.unitypackage", false).unwrap();
        assert_eq!(outcome, CopyOutcome::AlreadyThere);
        // The same size with other bytes is still another file.
        std::fs::write(&pulled, b"LOCAL").unwrap();
        let (_, outcome) =
            pull_file(&remote, &library, "424242", "body.unitypackage", false).unwrap();
        assert_eq!(
            outcome,
            CopyOutcome::Conflict {
                source_size: 5,
                existing_size: 5
            }
        );
        assert_eq!(std::fs::read(&pulled).unwrap(), b"LOCAL");
        assert_eq!(
            std::fs::read_dir(library.join("424242")).unwrap().count(),
            1,
            "no temporary file is left behind"
        );
        let dead = Instant::now();
        let err = pull_file(
            Path::new("/tmp/vrclibman-no-such-remote-root"),
            &library,
            "424242",
            "body.unitypackage",
            false,
        )
        .unwrap_err();
        assert!(err.contains("届きません"));
        assert!(dead.elapsed() < Duration::from_secs(1));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn manual_copies_to_the_same_file_preserve_its_contents() {
        let root = tempfile::tempdir().unwrap();
        let library = root.path().join("library");
        std::fs::create_dir_all(library.join("424242")).unwrap();
        let file = library.join("424242").join("sample.zip");
        let contents = b"synthetic package bytes";
        std::fs::write(&file, contents).unwrap();

        push_file(&file, &library, "424242", "sample.zip", false).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), contents);
        pull_file(&library, &library, "424242", "sample.zip", true).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), contents);
    }

    #[test]
    fn manual_copies_between_hard_links_preserve_both_names() {
        let root = tempfile::tempdir().unwrap();
        let library = root.path().join("library");
        let remote = root.path().join("remote");
        std::fs::create_dir_all(library.join("424242")).unwrap();
        std::fs::create_dir_all(remote.join("424242")).unwrap();
        let file = library.join("424242").join("sample.zip");
        let alias = remote.join("424242").join("sample.zip");
        let contents = b"synthetic package bytes";
        std::fs::write(&file, contents).unwrap();
        std::fs::hard_link(&file, &alias).unwrap();

        push_file(&file, &remote, "424242", "sample.zip", true).unwrap();
        pull_file(&remote, &library, "424242", "sample.zip", true).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), contents);
        assert_eq!(std::fs::read(&alias).unwrap(), contents);
    }

    #[cfg(unix)]
    #[test]
    fn manual_copies_through_a_library_alias_preserve_the_package() {
        let root = tempfile::tempdir().unwrap();
        let library = root.path().join("library");
        let remote = root.path().join("alias");
        std::fs::create_dir_all(library.join("424242")).unwrap();
        std::os::unix::fs::symlink(&library, &remote).unwrap();
        let file = library.join("424242").join("sample.zip");
        std::fs::write(&file, b"synthetic package bytes").unwrap();

        push_file(&file, &remote, "424242", "sample.zip", true).unwrap();
        pull_file(&remote, &library, "424242", "sample.zip", true).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"synthetic package bytes");
    }

    #[cfg(unix)]
    #[test]
    fn manual_copies_refuse_a_link_in_place_of_the_file() {
        let root = tempfile::tempdir().unwrap();
        let library = root.path().join("library");
        let remote = root.path().join("remote");
        let outside = root.path().join("outside");
        std::fs::create_dir_all(library.join("424242")).unwrap();
        std::fs::create_dir_all(remote.join("424242")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let secret = outside.join("secret.txt");
        std::fs::write(&secret, b"not a package").unwrap();

        // A link named like the package in the remote folder is not pulled.
        std::os::unix::fs::symlink(&secret, remote.join("424242").join("body.zip")).unwrap();
        let err = pull_file(&remote, &library, "424242", "body.zip", false).unwrap_err();
        assert!(err.contains("ありません"), "{err}");
        assert!(!library.join("424242").join("body.zip").exists());
        // Nor is a file reached through a product folder that links out of the remote root.
        std::os::unix::fs::symlink(&outside, remote.join("777777")).unwrap();
        let err = pull_file(&remote, &library, "777777", "secret.txt", false).unwrap_err();
        assert!(err.contains("ありません"), "{err}");
        assert!(!library.join("777777").join("secret.txt").exists());
        // A link given as the source of a manual push is not followed either.
        let link = library.join("424242").join("link.zip");
        std::os::unix::fs::symlink(&secret, &link).unwrap();
        let err = push_file(&link, &remote, "424242", "link.zip", true).unwrap_err();
        assert!(err.contains("通常のファイル"), "{err}");
        assert!(!remote.join("424242").join("link.zip").exists());
        assert_eq!(std::fs::read(&secret).unwrap(), b"not a package");
    }

    #[cfg(windows)]
    #[test]
    fn a_pulled_file_is_marked_even_when_the_remote_copy_lost_its_mark() {
        let dir = tempfile::tempdir().unwrap();
        let remote = dir.path().join("remote");
        let library = dir.path().join("library");
        std::fs::create_dir_all(remote.join("900001")).unwrap();
        std::fs::create_dir_all(&library).unwrap();
        std::fs::write(remote.join("900001").join("plain.zip"), b"asset").unwrap();
        std::fs::write(remote.join("900001").join("marked.zip"), b"asset").unwrap();
        std::fs::write(
            zone_stream(&remote.join("900001").join("marked.zip")),
            BROWSER_MARK,
        )
        .unwrap();
        let (pulled, _) = pull_file(&remote, &library, "900001", "plain.zip", false).unwrap();
        assert_eq!(
            zone_mark(&pulled).as_deref(),
            Some(&b"[ZoneTransfer]\r\nZoneId=3\r\n"[..])
        );
        // A mark that came along is kept as it is.
        let (pulled, _) = pull_file(&remote, &library, "900001", "marked.zip", false).unwrap();
        assert_eq!(zone_mark(&pulled).as_deref(), Some(BROWSER_MARK));
    }

    #[test]
    fn file_names_windows_cannot_keep_are_refused() {
        for name in [
            "CON",
            "nul",
            "nul.zip",
            "Aux.unitypackage",
            "prn.tar.gz",
            "COM1",
            "com9.zip",
            "lpt1.txt",
            "LPT0",
            "con .txt",
            "COM¹.zip",
            "CONIN$",
            "a.zip.",
            "a.zip. ",
            "body.unitypackage...",
        ] {
            assert!(safe_filename(name).is_none(), "{name}");
        }
        for name in [
            "body.unitypackage",
            "console.zip",
            "CONTROL.zip",
            "nullify.unitypackage",
            "COM10.zip",
            "LPT.zip",
            "com.zip",
            "auxiliary.zip",
            ".gitkeep",
            "衣装 v1.0.zip",
        ] {
            assert_eq!(safe_filename(name).as_deref(), Some(name), "{name}");
        }
    }

    #[test]
    fn numbered_names_keep_the_extension() {
        assert_eq!(numbered_name("pkg.zip", 1), "pkg.zip");
        assert_eq!(numbered_name("pkg.zip", 2), "pkg (2).zip");
        assert_eq!(numbered_name("pkg.zip", 120), "pkg (120).zip");
        assert_eq!(numbered_name("README", 3), "README (3)");
    }

    #[test]
    fn moving_past_many_taken_names_never_replaces_one() {
        for try_rename in [true, false] {
            let root = tempfile::tempdir().unwrap();
            let dir = root.path().join("424242");
            std::fs::create_dir(&dir).unwrap();
            // The original name and (2) through (60): more than the old limit of 49.
            for index in 1..=60 {
                std::fs::write(
                    dir.join(numbered_name("pkg.zip", index)),
                    format!("old {index}"),
                )
                .unwrap();
            }
            let source = root.path().join("incoming.zip");
            std::fs::write(&source, b"new package").unwrap();
            let placed = move_to_free_name_with(&source, &dir, "pkg.zip", try_rename).unwrap();
            assert_eq!(placed, dir.join("pkg (61).zip"));
            assert_eq!(std::fs::read(&placed).unwrap(), b"new package");
            assert!(!source.exists());
            for index in 1..=60 {
                assert_eq!(
                    std::fs::read_to_string(dir.join(numbered_name("pkg.zip", index))).unwrap(),
                    format!("old {index}")
                );
            }
            assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 61);
        }
    }

    #[test]
    fn concurrent_moves_to_one_name_each_get_their_own_file() {
        for try_rename in [true, false] {
            let root = tempfile::tempdir().unwrap();
            let dir = root.path().join("424242");
            std::fs::create_dir(&dir).unwrap();
            std::fs::write(dir.join("pkg.zip"), b"already here").unwrap();
            let workers = 8;
            let barrier = std::sync::Arc::new(std::sync::Barrier::new(workers));
            let handles: Vec<_> = (0..workers)
                .map(|worker| {
                    let source = root.path().join(format!("source-{worker}.zip"));
                    std::fs::write(&source, vec![b'a' + worker as u8; 32 * 1024]).unwrap();
                    let dir = dir.clone();
                    let barrier = barrier.clone();
                    std::thread::spawn(move || {
                        barrier.wait();
                        (
                            worker,
                            move_to_free_name_with(&source, &dir, "pkg.zip", try_rename).unwrap(),
                        )
                    })
                })
                .collect();
            let mut placed = std::collections::HashSet::new();
            for handle in handles {
                let (worker, path) = handle.join().unwrap();
                assert_eq!(
                    std::fs::read(&path).unwrap(),
                    vec![b'a' + worker as u8; 32 * 1024]
                );
                assert!(placed.insert(path));
            }
            assert_eq!(std::fs::read(dir.join("pkg.zip")).unwrap(), b"already here");
            assert_eq!(std::fs::read_dir(&dir).unwrap().count(), workers + 1);
        }
    }

    #[test]
    fn staging_dir_is_only_the_product_folder_under_downloads() {
        let root = fixture_root("stage");
        let downloads = root.join("Downloads");
        std::fs::create_dir_all(&downloads).unwrap();
        let dir = prepare_staging_dir(&downloads, "424242").unwrap();
        assert_eq!(dir, downloads.join("VRCLibMan").join("424242"));
        assert_eq!(prepare_staging_dir(&downloads, "424242").unwrap(), dir);
        assert!(prepare_staging_dir(&downloads, "..").is_err());
        assert!(prepare_staging_dir(&downloads, "42").is_err());
        assert!(prepare_staging_dir(Path::new("Downloads"), "424242").is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn windows_verbatim_prefix_normalizes_without_canonicalize() {
        assert_eq!(
            without_verbatim_prefix(Path::new(
                r"\\?\C:\Users\someone\Downloads\VRCLibMan\424242"
            )),
            PathBuf::from(r"C:\Users\someone\Downloads\VRCLibMan\424242")
        );
        assert_eq!(
            without_verbatim_prefix(Path::new(r"\\?\UNC\server\share\VRCLibMan\424242")),
            PathBuf::from(r"\\server\share\VRCLibMan\424242")
        );
        let plain = PathBuf::from(r"C:\Users\someone\Downloads\VRCLibMan\424242");
        assert_eq!(without_verbatim_prefix(&plain), plain);
        let unix = PathBuf::from("/tmp/Downloads/VRCLibMan/424242");
        assert_eq!(without_verbatim_prefix(&unix), unix);
    }

    #[cfg(unix)]
    #[test]
    fn staging_dir_does_not_follow_a_linked_folder() {
        let root = fixture_root("stage-link");
        let downloads = root.join("Downloads");
        let pocket = root.join("pocket");
        std::fs::create_dir_all(&downloads).unwrap();
        std::fs::create_dir_all(&pocket).unwrap();
        std::os::unix::fs::symlink(&pocket, downloads.join("VRCLibMan")).unwrap();
        assert!(prepare_staging_dir(&downloads, "424242").is_err());
        assert!(!pocket.join("424242").exists());
        std::fs::remove_file(downloads.join("VRCLibMan")).unwrap();
        let product = downloads.join("VRCLibMan").join("424242");
        std::fs::create_dir_all(downloads.join("VRCLibMan")).unwrap();
        std::os::unix::fs::symlink(&pocket, &product).unwrap();
        assert!(prepare_staging_dir(&downloads, "424242").is_err());
        assert!(std::fs::read_dir(&pocket).unwrap().next().is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Windows のジャンクションは特権なしで作れるので、ここでは飛ばさずに必ず確かめる。
    #[cfg(windows)]
    #[test]
    fn staging_refuses_a_junction_at_either_level_on_windows() {
        let root = fixture_root("stage-junction");
        let downloads = root.join("Downloads");
        let pocket = root.join("pocket");
        std::fs::create_dir_all(&downloads).unwrap();
        std::fs::create_dir_all(&pocket).unwrap();

        // Downloads\VRCLibMan がジャンクション。
        assert!(link_dir(&pocket, &downloads.join("VRCLibMan")));
        assert!(prepare_staging_dir(&downloads, "424242").is_err());
        assert!(!pocket.join("424242").exists());
        unlink_dir(&downloads.join("VRCLibMan"));

        // Downloads\VRCLibMan\<商品ID> がジャンクション。
        std::fs::create_dir_all(downloads.join("VRCLibMan")).unwrap();
        let product = downloads.join("VRCLibMan").join("424242");
        assert!(link_dir(&pocket, &product));
        assert!(prepare_staging_dir(&downloads, "424242").is_err());
        assert!(std::fs::read_dir(&pocket).unwrap().next().is_none());

        // ジャンクションの先に置いたファイルは、商品フォルダ経由でも受け付けない。
        write_file(&pocket.join("body.unitypackage"), b"outside");
        assert!(
            staged_download_ok(&product.join("body.unitypackage"), &downloads, "424242").is_err()
        );
        assert!(
            !staged_download_candidates(&downloads)
                .iter()
                .any(|path| path.ends_with("body.unitypackage"))
        );
        assert_eq!(
            std::fs::read(pocket.join("body.unitypackage")).unwrap(),
            b"outside"
        );
        unlink_dir(&product);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn download_name_keeps_a_real_row_name_and_a_number_takes_the_suggestion() {
        assert_eq!(
            choose_download_name("body.unitypackage", "other.zip"),
            "body.unitypackage"
        );
        assert_eq!(
            choose_download_name("2336025", "folder/body.unitypackage?token=secret"),
            "body.unitypackage"
        );
        assert_eq!(
            choose_download_name("2336025", "../secret.unitypackage"),
            "secret.unitypackage"
        );
        assert_eq!(
            choose_download_name("2336025", "login.html"),
            "received.bin"
        );
        assert_eq!(
            choose_download_name("body .unitypackage", "pack.zip"),
            "pack.zip"
        );
        assert!(!is_packaged_asset(".zip"));
        assert!(!is_packaged_asset("note.txt"));
        assert!(is_packaged_asset("水滴_近く_15分.mp3"));
        assert!(!is_packaged_asset("setup.exe"));
        assert!(!is_packaged_asset("login.html"));
        assert_eq!(
            choose_download_name("テントで雨キャンプ_15分.mp3", "x.bin"),
            "テントで雨キャンプ_15分.mp3"
        );
        assert!(looks_like_login_page(
            b"  <!DOCTYPE html><html><head></head>"
        ));
        assert!(looks_like_login_page(b"\xEF\xBB\xBF<html>"));
        assert!(looks_like_login_page(b"<head><title>login</title>"));
        assert!(!looks_like_login_page(b"PK\x03\x04dummy"));
        assert!(!looks_like_login_page(&[0x1f, 0x8b, 0x08, 0x00]));
        assert!(!looks_like_login_page(b"{ \"asset\": true }"));
    }

    fn probe_product(id: &str) -> crate::model::Product {
        crate::model::Product {
            booth_id: id.into(),
            title: id.into(),
            shop: "S".into(),
            url: format!("https://example.test/{id}"),
            description_snippet: String::new(),
            thumbnail_url: None,
            thumbnail_path: None,
            category: None,
            category_locked: false,
            genre: None,
            genre_locked: false,
            compatible_avatars: Vec::new(),
            unresolved_names: Vec::new(),
            is_generic: false,
            confidence: None,
            links_locked: false,
            user_confirmed: false,
            needs_review: false,
            imported_at: String::new(),
            updated_at: String::new(),
            extracted_at: None,
        }
    }

    fn probe_download(booth_id: &str, filename: &str) -> DownloadFact {
        DownloadFact {
            booth_id: booth_id.into(),
            variation: String::new(),
            filename: filename.into(),
            size_bytes: Some(1),
            downloaded: false,
            local_path: None,
            downloadable_id: None,
        }
    }

    #[test]
    fn probe_remote_for_products_only_touches_requested_ids() {
        use crate::view::Snapshot;

        let root = fixture_root("probe-products");
        let remote = root.join("remote");
        let booth_a = "424242";
        let booth_b = "525252";
        std::fs::create_dir_all(remote.join(booth_a)).unwrap();
        std::fs::write(remote.join(booth_a).join("a.zip"), b"a").unwrap();
        let mut snapshot = Snapshot {
            purchased_editions: HashMap::new(),
            manual_editions: HashMap::new(),
            products: vec![probe_product(booth_a), probe_product(booth_b)],
            files: Vec::new(),
            avatars: Vec::new(),
            base_bodies: Vec::new(),
            links: Vec::new(),
            variations: Vec::new(),
            download_rows: vec![
                probe_download(booth_a, "a.zip"),
                probe_download(booth_b, "b.zip"),
            ],
            placed_downloads: Vec::new(),
            product_flags: Vec::new(),
            default_account_id: "default".into(),
            file_watches: std::collections::HashMap::new(),
            file_account_owners: std::collections::HashMap::new(),
            file_account_downloads: std::collections::HashMap::new(),
            account_badges: std::collections::HashMap::new(),
            remote_configured: false,
            remote_checked: false,
            remote_reachable: false,
        };
        let probes =
            probe_remote_for_products(&mut snapshot, remote.to_str().unwrap(), &[booth_a.into()]);
        assert_eq!(probes.len(), 1);
        assert!(probes[0].remote_checked);
        assert!(probes[0].remote_reachable);
        let a = snapshot
            .placed_downloads
            .iter()
            .find(|row| row.booth_id == booth_a)
            .unwrap();
        assert_eq!(a.state, FilePlace::Remote);
        let b = snapshot
            .placed_downloads
            .iter()
            .find(|row| row.booth_id == booth_b)
            .unwrap();
        assert_eq!(b.state, FilePlace::Missing);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn probe_remote_for_products_marks_unreachable_without_hanging() {
        use crate::view::Snapshot;

        let mut snapshot = Snapshot {
            purchased_editions: HashMap::new(),
            manual_editions: HashMap::new(),
            products: Vec::new(),
            files: Vec::new(),
            avatars: Vec::new(),
            base_bodies: Vec::new(),
            links: Vec::new(),
            variations: Vec::new(),
            download_rows: vec![probe_download("424242", "a.zip")],
            placed_downloads: Vec::new(),
            product_flags: Vec::new(),
            default_account_id: "default".into(),
            file_watches: std::collections::HashMap::new(),
            file_account_owners: std::collections::HashMap::new(),
            file_account_downloads: std::collections::HashMap::new(),
            account_badges: std::collections::HashMap::new(),
            remote_configured: false,
            remote_checked: false,
            remote_reachable: false,
        };
        let dead = Instant::now();
        let probes = probe_remote_for_products(
            &mut snapshot,
            "/tmp/vrclibman-no-such-remote-root",
            &["424242".into()],
        );
        assert_eq!(probes.len(), 1);
        assert!(probes[0].remote_checked);
        assert!(!probes[0].remote_reachable);
        assert!(dead.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn programs_scripts_and_shortcuts_run_when_opened_and_assets_do_not() {
        for name in [
            "Setup.exe",
            "setup.EXE",
            "run.bat",
            "install.cmd",
            "tool.msi",
            "update.msu",
            "viewer.scr",
            "readme.lnk",
            "site.url",
            "script.ps1",
            "macro.vbs",
            "helper.js",
            "page.hta",
            "addon.py",
            "Tool.app",
            "start.command",
            "installer.pkg",
            "launcher.desktop",
            "Tool.AppImage",
            "build.sh",
            "library.jar",
            "tool.exe.",
            "tool.exe ",
            "tool.exe. .",
            "body.unitypackage.exe",
            "写真.png.lnk",
            ".exe",
            ".bat",
            ".lnk",
            ".command",
            ". .exe",
            "説明書.html",
            "readme.HTM",
            "page.xhtml",
            "saved.mht",
            "saved.mhtml",
            "icon.svg",
            "disk.iso",
            "disk.vhdx",
            "addin.xll",
        ] {
            assert!(
                runs_when_opened(Path::new("/library/123456").join(name).as_path()),
                "{name}"
            );
        }
        for name in [
            "body.unitypackage",
            "body.zip",
            "body.rar",
            "body.7z",
            "avatar.vrm",
            "model.fbx",
            "model.blend",
            "texture.psd",
            "texture.png",
            "readme.txt",
            "manual.pdf",
            "notes.md",
            "exe",
            "bat",
            ".gitignore",
            "tool.exe.zip",
            "page.html.zip",
            "My Tool",
            "123456",
        ] {
            assert!(
                !runs_when_opened(Path::new("/library/123456").join(name).as_path()),
                "{name}"
            );
        }
    }

    #[test]
    fn the_shape_of_a_staged_path_is_read_without_opening_it() {
        let dir = tempfile::tempdir().unwrap();
        let downloads = dir.path().join("Downloads");
        std::fs::create_dir_all(&downloads).unwrap();
        // Nothing exists below the downloads folder: only the text is compared.
        assert!(staged_download_shaped(
            &downloads.join("VRCLibMan/900001/body.zip"),
            &downloads,
            "900001"
        ));
        assert!(
            staged_download_ok(
                &downloads.join("VRCLibMan/900001/body.zip"),
                &downloads,
                "900001"
            )
            .is_err()
        );
        for (path, id) in [
            (downloads.join("VRCLibMan/900001/body.zip"), "900002"),
            (downloads.join("VRCLibMan/900001/sub/body.zip"), "900001"),
            (downloads.join("VRCLibMan/900001"), "900001"),
            (downloads.join("Other/900001/body.zip"), "900001"),
            (
                downloads.join("VRCLibMan/900001/../900001/body.zip"),
                "900001",
            ),
            (dir.path().join("VRCLibMan/900001/body.zip"), "900001"),
            (PathBuf::from("VRCLibMan/900001/body.zip"), "900001"),
            (
                PathBuf::from(r"\\files.example.test\share\VRCLibMan\900001\body.zip"),
                "900001",
            ),
            (
                PathBuf::from("//files.example.test/share/VRCLibMan/900001/body.zip"),
                "900001",
            ),
        ] {
            assert!(
                !staged_download_shaped(&path, &downloads, id),
                "{}",
                path.display()
            );
        }
    }

    #[cfg(windows)]
    const BROWSER_MARK: &[u8] = b"[ZoneTransfer]\r\nZoneId=3\r\nReferrerUrl=https://shop.example.test/\r\nHostUrl=https://files.example.test/pkg.zip\r\n";

    #[cfg(windows)]
    #[test]
    fn a_received_file_is_marked_as_from_the_internet_without_an_address() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("pkg.zip");
        std::fs::write(&file, b"asset").unwrap();
        assert_eq!(zone_mark(&file), None);
        mark_from_internet(&file);
        assert_eq!(
            zone_mark(&file).as_deref(),
            Some(&b"[ZoneTransfer]\r\nZoneId=3\r\n"[..])
        );
        // The file itself is untouched, and no file is created next to it.
        assert_eq!(std::fs::read(&file).unwrap(), b"asset");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        // A mark a browser wrote stays as it is.
        let browsed = dir.path().join("browsed.zip");
        std::fs::write(&browsed, b"asset").unwrap();
        std::fs::write(zone_stream(&browsed), BROWSER_MARK).unwrap();
        mark_from_internet(&browsed);
        assert_eq!(zone_mark(&browsed).as_deref(), Some(BROWSER_MARK));
        // A missing file is not created by marking it.
        let missing = dir.path().join("missing.zip");
        mark_from_internet(&missing);
        carry_internet_mark(&browsed, &missing);
        assert!(!missing.exists());
        // A folder is left alone.
        mark_from_internet(dir.path());
        assert_eq!(zone_mark(dir.path()), None);
    }

    #[cfg(windows)]
    #[test]
    fn a_copy_keeps_the_mark_of_its_source_and_an_unmarked_file_stays_unmarked() {
        let dir = tempfile::tempdir().unwrap();
        let marked = dir.path().join("marked.zip");
        let plain = dir.path().join("plain.zip");
        std::fs::write(&marked, b"asset").unwrap();
        std::fs::write(&plain, b"plain").unwrap();
        std::fs::write(zone_stream(&marked), BROWSER_MARK).unwrap();

        // Moving to the library: the rename keeps the mark, the copy (another volume) carries it.
        for (try_rename, name) in [(true, "renamed"), (false, "copied")] {
            let source = dir.path().join(format!("{name}.part"));
            std::fs::write(&source, b"asset").unwrap();
            std::fs::write(zone_stream(&source), BROWSER_MARK).unwrap();
            let library = dir.path().join(name);
            std::fs::create_dir_all(&library).unwrap();
            let placed = move_to_free_name_with(&source, &library, "pkg.zip", try_rename).unwrap();
            assert_eq!(zone_mark(&placed).as_deref(), Some(BROWSER_MARK), "{name}");
            assert_eq!(std::fs::read(&placed).unwrap(), b"asset");
            assert!(!source.exists());
            let source = dir.path().join(format!("{name}-plain.part"));
            std::fs::write(&source, b"plain").unwrap();
            let placed =
                move_to_free_name_with(&source, &library, "plain.zip", try_rename).unwrap();
            assert_eq!(zone_mark(&placed), None, "{name}");
        }

        // The manual copies, with and without replacing, and automatic sync.
        let remote = dir.path().join("remote");
        std::fs::create_dir_all(&remote).unwrap();
        let (pushed, outcome) = push_file(&marked, &remote, "900001", "marked.zip", false).unwrap();
        assert_eq!(outcome, CopyOutcome::Copied);
        assert_eq!(zone_mark(&pushed).as_deref(), Some(BROWSER_MARK));
        std::fs::write(&pushed, b"older file").unwrap();
        let (pushed, outcome) = push_file(&marked, &remote, "900001", "marked.zip", true).unwrap();
        assert_eq!(outcome, CopyOutcome::Copied);
        assert_eq!(std::fs::read(&pushed).unwrap(), b"asset");
        assert_eq!(zone_mark(&pushed).as_deref(), Some(BROWSER_MARK));
        let (pushed, _) = push_file(&plain, &remote, "900001", "plain.zip", false).unwrap();
        assert_eq!(zone_mark(&pushed), None);
        // Replacing a marked file with an unmarked one leaves no mark behind.
        let (pushed, _) = push_file(&plain, &remote, "900001", "marked.zip", true).unwrap();
        assert_eq!(std::fs::read(&pushed).unwrap(), b"plain");
        assert_eq!(zone_mark(&pushed), None);
        assert_eq!(
            push_missing_file(&marked, &remote, "900002", "marked.zip").unwrap(),
            CopyOutcome::Copied
        );
        assert_eq!(
            zone_mark(&remote.join("900002/marked.zip")).as_deref(),
            Some(BROWSER_MARK)
        );
        assert_eq!(
            push_missing_file(&plain, &remote, "900002", "plain.zip").unwrap(),
            CopyOutcome::Copied
        );
        assert_eq!(zone_mark(&remote.join("900002/plain.zip")), None);
        // No temporary file is left behind by any of the copies.
        for folder in ["900001", "900002"] {
            let names: Vec<String> = std::fs::read_dir(remote.join(folder))
                .unwrap()
                .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                .collect();
            assert!(
                names.iter().all(|name| !name.starts_with("~vrclibman-")),
                "{names:?}"
            );
        }
        // The source keeps its own mark.
        assert_eq!(zone_mark(&marked).as_deref(), Some(BROWSER_MARK));
    }

    #[cfg(windows)]
    #[test]
    fn an_oversized_or_empty_mark_is_not_carried() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.zip");
        let copy = dir.path().join("copy.zip");
        std::fs::write(&source, b"asset").unwrap();
        std::fs::write(&copy, b"asset").unwrap();
        std::fs::write(
            zone_stream(&source),
            vec![b'a'; ZONE_MARK_LIMIT as usize + 1],
        )
        .unwrap();
        carry_internet_mark(&source, &copy);
        assert_eq!(zone_mark(&copy), None);
        std::fs::write(zone_stream(&source), b"").unwrap();
        carry_internet_mark(&source, &copy);
        assert_eq!(zone_mark(&copy), None);
    }

    /// Other systems have no such stream: marking writes nothing and creates no file.
    #[cfg(not(windows))]
    #[test]
    fn the_internet_mark_does_nothing_outside_windows() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.zip");
        let copy = dir.path().join("copy.zip");
        std::fs::write(&source, b"asset").unwrap();
        std::fs::write(&copy, b"asset").unwrap();
        mark_from_internet(&source);
        carry_internet_mark(&source, &copy);
        mark_from_internet(&dir.path().join("missing.zip"));
        assert_eq!(std::fs::read(&source).unwrap(), b"asset");
        assert_eq!(std::fs::read(&copy).unwrap(), b"asset");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }
}
