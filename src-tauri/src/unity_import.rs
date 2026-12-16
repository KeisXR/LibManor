//! 「Unityで開く」: ZIP・7z・RAR の中の `.unitypackage` を一覧し、選んだものだけを取り出して Unity に渡す。
//!
//! - 圧縮ファイルの目次を読み、選ばれた `.unitypackage` だけを
//!   アプリのキャッシュ `unity-import/` 以下の操作別フォルダに取り出す。
//! - 取り出し先のファイル名は 圧縮ファイル内の名前の最後の部分だけを使い、使えない文字を置き換える。
//!   `..` や絶対パスを含む名前でも、取り出し先フォルダの外には書かない（zip slip 対策）。
//! - 1 件の大きさに上限がある。宣言より大きいデータは途中で打ち切る。
//! - キャッシュの古いものは起動時に消す。ライブラリのファイルは読むだけで、書き換えない。
//! - Unity は `<Unity> -openfile <pkg>` で起動するだけ。シェルを通さず、引数は配列で渡す。
//!   `-importPackage` やプロジェクトへの書き込みはしない。
//! - パスやファイル名はログに書かない。

use crate::file_browser::{NO_ANSWER, optional_root, read_zip, requested_path, resolve};
use crate::library_files::wait_for;
use serde::Serialize;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime};

/// 取り出す 1 件の上限。大きなアバター本体でも数 GB に収まる。
pub(crate) const MAX_PACKAGE_BYTES: u64 = 8 * 1024 * 1024 * 1024;
/// キャッシュのフォルダ名。アプリのキャッシュフォルダの下に作る。
pub(crate) const CACHE_DIR: &str = "unity-import";
/// 起動時に消す古さ。
pub(crate) const CACHE_MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);
/// 起動中のエディタへ渡す Unity のプロセスは、渡し終えるとすぐ終わる。
/// この時間を過ぎても終わらないときは、そのプロセスがエディタ本体として起動したとみなし、
/// 残りは利用者が「続きを渡す」を押してから渡す。
pub(crate) const HANDOFF_TIMEOUT: Duration = Duration::from_secs(20);
/// 続けて渡すときの間隔。Import 画面が順に出るように少し空ける。
pub(crate) const HANDOFF_GAP: Duration = Duration::from_millis(1200);

const NOT_PACKAGE: &str = "ZIP・7z・RAR か .unitypackage、または Unity に入れられるファイル（mp3・png・fbx など）を選んでください";
const OUTSIDE: &str = "ライブラリ（またはリモートライブラリ）の中のファイルだけを Unity で開けます";
const NO_EDITOR: &str =
    "既定の Unity が設定されていません。設定の「Unity」で選ぶか、関連付けで開いてください";
const EDITOR_MISSING: &str =
    "設定した Unity が見つかりません。設定の「Unity」で選び直すか、関連付けで開いてください";
const EDITOR_NOT_RUNNING: &str =
    "Unity が起動していません。設定した Unity でプロジェクトを開いてから、もう一度押してください";
const OTHER_EDITOR_RUNNING: &str = "起動中の Unity は、設定した Unity と別のバージョンです。設定した Unity でプロジェクトを開くか、設定の「Unity」で起動中のバージョンを選んでください";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UnityPackageEntry {
    /// zip 内のパス（`/` 区切り）。単体の `.unitypackage` では空文字。
    pub entry: String,
    /// 表示するファイル名。
    pub name: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UnityPackageList {
    /// 解決したパス。
    pub path: String,
    /// "zip" か "package"、包んで渡す素材は単体なら "loose"、zip 内なら "looseZip"。
    pub kind: &'static str,
    pub packages: Vec<UnityPackageEntry>,
    /// zip の項目が多く、一部だけを読んだ。
    pub truncated: bool,
    /// 素材が Unity の中で入る場所。zip のときは末尾が / のフォルダ。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub destination: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreparedPackage {
    pub name: String,
    /// Unity に渡す、操作ごとのキャッシュ内のファイル。
    pub path: String,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LaunchResult {
    /// 渡し終えた件数。先頭から数える。
    pub launched: usize,
    /// Unity の起動を待つため、ここで止めた。残りは `launched` 件目から。
    pub waiting: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LaunchMode {
    /// 設定の既定 Unity で `-openfile`。
    Unity,
    /// OS の関連付け（ダブルクリックと同じ）。
    System,
}

impl LaunchMode {
    pub(crate) fn parse(value: &str) -> Result<Self, String> {
        match value {
            "unity" => Ok(LaunchMode::Unity),
            "system" => Ok(LaunchMode::System),
            _ => Err("開き方が正しくありません".into()),
        }
    }
}

fn has_extension(path: &Path, ext: &str) -> bool {
    path.extension()
        .is_some_and(|value| value.to_string_lossy().eq_ignore_ascii_case(ext))
}

fn is_package_name(name: &str) -> bool {
    name.to_ascii_lowercase().ends_with(".unitypackage")
}

/// 受け付けるのは、ライブラリかリモートライブラリの中にある対応形式のファイルだけ。
pub(crate) fn allowed_source(raw: &str, library: &str, remote: &str) -> Result<PathBuf, String> {
    if raw.trim().is_empty() {
        return Err(NOT_PACKAGE.into());
    }
    let requested = requested_path(raw, "")?;
    let loose = requested
        .file_name()
        .is_some_and(|name| crate::unity_wrap::is_loose_name(&name.to_string_lossy()));
    if !crate::archive::supported(&requested)
        && !has_extension(&requested, "unitypackage")
        && !loose
    {
        return Err(NOT_PACKAGE.into());
    }
    let resolved = resolve(&requested)?;
    if !resolved.is_file() {
        return Err(NOT_PACKAGE.into());
    }
    let roots = [optional_root(library), optional_root(remote)];
    if !roots
        .iter()
        .flatten()
        .any(|root| resolved.starts_with(root) && resolved != *root)
    {
        return Err(OUTSIDE.into());
    }
    Ok(resolved)
}

fn last_part(entry: &str) -> &str {
    entry.rsplit(['/', '\\']).next().unwrap_or(entry)
}

/// 圧縮ファイルまたは単体の `.unitypackage` から、Unity に渡せるものを一覧する。展開しない。
pub(crate) fn list_packages(path: &Path) -> Result<UnityPackageList, String> {
    let display = path.display().to_string();
    if has_extension(path, "unitypackage") {
        let size = std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0);
        let name = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        return Ok(UnityPackageList {
            path: display,
            kind: "package",
            packages: vec![UnityPackageEntry {
                entry: String::new(),
                name,
                size,
            }],
            truncated: false,
            destination: None,
        });
    }
    let file_name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    if crate::unity_wrap::is_loose_name(&file_name) {
        let size = std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0);
        return Ok(UnityPackageList {
            path: display,
            kind: "loose",
            packages: vec![UnityPackageEntry {
                entry: String::new(),
                name: file_name,
                size,
            }],
            truncated: false,
            destination: None,
        });
    }
    let read_from = path.to_path_buf();
    let (entries, truncated) = match wait_for(crate::file_browser::LIST_TIMEOUT, move || {
        read_zip(read_from)
    }) {
        None => return Err(NO_ANSWER.into()),
        Some(result) => result?,
    };
    let loose = entries.iter().any(|entry| entry.unity_loose);
    let packages = entries
        .into_iter()
        .filter(|entry| entry.unity_loose || (!entry.dir && is_package_name(&entry.path)))
        .map(|entry| UnityPackageEntry {
            name: crate::file_browser::display_zip_path(if loose {
                entry.path.clone()
            } else {
                last_part(&entry.path).to_string()
            }),
            entry: entry.path,
            size: entry.size,
        })
        .collect();
    Ok(UnityPackageList {
        path: display,
        kind: if loose { "looseZip" } else { "zip" },
        packages,
        truncated,
        destination: None,
    })
}

/// 取り出し先のファイル名。zip 内のパスの最後の部分だけを使い、Windows で使えない文字を置き換える。
pub(crate) fn safe_file_name(entry: &str) -> Option<String> {
    let base = last_part(entry);
    let mut cleaned: String = base
        .chars()
        .map(|ch| match ch {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            ch if crate::package_security::is_unsafe_char(ch) => '_',
            ch => ch,
        })
        .collect();
    cleaned = cleaned.trim().trim_end_matches(['.', ' ']).to_string();
    if !is_package_name(&cleaned) || cleaned.len() <= ".unitypackage".len() {
        return None;
    }
    // 長すぎる名前は先頭を残して縮める（拡張子は残す）。
    const MAX_CHARS: usize = 120;
    // Unix の 255 バイト上限にも収める。末尾には重複回避用の連番も付く。
    if cleaned.chars().count() > MAX_CHARS || cleaned.len() > 240 {
        let mut stem: String = cleaned
            .chars()
            .take(MAX_CHARS - ".unitypackage".len())
            .collect();
        while stem.len() + ".unitypackage".len() > 240 {
            stem.pop();
        }
        cleaned = format!("{}.unitypackage", stem.trim_end_matches(['.', ' ']));
    }
    crate::library_files::safe_filename(&cleaned)
}

fn unique_name(taken: &mut Vec<String>, name: String) -> String {
    let lower = |value: &str| value.to_lowercase();
    if !taken.iter().any(|seen| lower(seen) == lower(&name)) {
        taken.push(name.clone());
        return name;
    }
    let stem = &name[..name.len() - ".unitypackage".len()];
    for index in 2.. {
        let candidate = format!("{stem} ({index}).unitypackage");
        if !taken.iter().any(|seen| lower(seen) == lower(&candidate)) {
            taken.push(candidate.clone());
            return candidate;
        }
    }
    unreachable!()
}

/// 選ばれた項目だけを `dest` に取り出す。`entries` は `list_packages` が返した `entry`。
#[cfg(test)]
pub(crate) fn extract_packages(
    zip_path: &Path,
    entries: &[String],
    dest: &Path,
    max_bytes: u64,
) -> Result<Vec<PreparedPackage>, String> {
    extract_packages_taking(zip_path, entries, dest, max_bytes, &mut Vec::new())
}

/// `extract_packages` の中身。`taken` は、この取り出しで使った名前。別の zip から同じ `dest` へ
/// 続けて取り出すとき（Unity のエディタ拡張で複数のファイルを選んだとき）に共有し、
/// 後の zip の同じ名前のパッケージが前のものを上書きしないようにする。
#[cfg(test)]
pub(crate) fn extract_packages_taking(
    zip_path: &Path,
    entries: &[String],
    dest: &Path,
    max_bytes: u64,
    taken: &mut Vec<String>,
) -> Result<Vec<PreparedPackage>, String> {
    extract_packages_with_progress(
        zip_path,
        entries,
        dest,
        max_bytes,
        taken,
        |_, _, _| {},
        &|| false,
    )
}

/// 取り出しの 1 件ごとに進捗を通知できる `extract_packages_taking`。
pub(crate) fn extract_packages_with_progress<F>(
    zip_path: &Path,
    entries: &[String],
    dest: &Path,
    max_bytes: u64,
    taken: &mut Vec<String>,
    mut on_step: F,
    stop: &dyn Fn() -> bool,
) -> Result<Vec<PreparedPackage>, String>
where
    F: FnMut(usize, usize, &str),
{
    if entries.is_empty() {
        return Err("取り出す Unity パッケージを選んでください".into());
    }
    let mut archive = crate::archive::Archive::open(zip_path)?;
    let mut index_of = std::collections::HashMap::new();
    for (index, entry) in archive.complete_entries()? {
        if !entry.dir && is_package_name(&entry.path) {
            index_of.insert(entry.path, (index, entry.size));
        }
    }
    std::fs::create_dir_all(dest).map_err(|_| "取り出し先のフォルダを作れません".to_string())?;
    let dest = std::fs::canonicalize(dest)
        .map(|path| crate::library_files::without_verbatim_prefix(&path))
        .map_err(|_| "取り出し先のフォルダを作れません".to_string())?;
    let mut indices = Vec::new();
    let mut outputs = Vec::new();
    let mut remaining = max_bytes;
    for wanted in entries {
        let &(index, size) = index_of
            .get(wanted)
            .ok_or("選んだ Unity パッケージが圧縮ファイルの中に見つかりません")?;
        remaining = remaining
            .checked_sub(size)
            .ok_or("Unity パッケージの合計が大きすぎるため、取り出しません")?;
        let name = safe_file_name(wanted).ok_or("Unity パッケージの名前が正しくありません")?;
        let target = dest.join(unique_name(taken, name));
        if target.parent() != Some(dest.as_path()) {
            return Err("取り出し先がフォルダの外になるため、取り出しません".into());
        }
        indices.push(index);
        outputs.push((target, size, None));
    }
    // 検査が最後まで通るまでは一時ファイルのまま。途中で失敗しても残さない。
    let mut step = 0;
    let failed = "取り出し先に書き込めません";
    archive.visit(&indices, stop, |order, reader| {
        let (_, size, temp) = &mut outputs[order];
        on_step(step, entries.len(), last_part(&entries[order]));
        step += 1;
        let mut out = tempfile::NamedTempFile::new_in(&dest).map_err(|_| failed)?;
        let copied = std::io::copy(&mut reader.take(*size + 1), &mut out)
            .map_err(|_| "圧縮ファイルから取り出せません。破損や空き容量を確かめてください")?;
        if copied != *size {
            return Err("圧縮ファイルの大きさが記録と合いません".into());
        }
        out.flush().map_err(|_| failed)?;
        *temp = Some(out.into_temp_path());
        Ok(())
    })?;
    let mut prepared = Vec::new();
    for (wanted, (target, size, temp)) in entries.iter().zip(outputs) {
        temp.ok_or(failed)?
            .persist_noclobber(&target)
            .map_err(|_| failed)?;
        prepared.push(PreparedPackage {
            name: last_part(wanted).to_string(),
            path: target.display().to_string(),
            size,
        });
    }
    Ok(prepared)
}

fn cache_link(meta: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.is_symlink()
}

pub(crate) fn cache_directory_ok(root: &Path) -> bool {
    std::fs::symlink_metadata(root).is_ok_and(|meta| meta.is_dir() && !cache_link(&meta))
}

/// 現行の check-<乱数>/<連番>/ と旧版の <商品IDまたはother>/ だけを浅くたどる。
pub(crate) fn clean_cache(root: &Path, max_age: Duration, now: SystemTime) -> usize {
    enum Level {
        Root,
        Batch,
        LegacyFiles,
        BatchFiles,
    }
    fn clean(root: &Path, level: Level, max_age: Duration, now: SystemTime) -> usize {
        if !cache_directory_ok(root) {
            return 0;
        }
        let mut removed = 0;
        let Ok(children) = std::fs::read_dir(root) else {
            return 0;
        };
        for child in children.flatten() {
            let path = child.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if cache_link(&meta) {
                continue;
            }
            let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            if meta.is_dir() {
                let digits = !name.is_empty() && name.bytes().all(|c| c.is_ascii_digit());
                let next = match level {
                    Level::Root
                        if name.strip_prefix("check-").is_some_and(|s| {
                            s.len() == 6 && s.bytes().all(|c| c.is_ascii_alphanumeric())
                        }) =>
                    {
                        Level::Batch
                    }
                    Level::Root if name == "other" || (digits && name.len() <= 12) => {
                        Level::LegacyFiles
                    }
                    Level::Batch if digits && name.len() <= 2 => Level::BatchFiles,
                    _ => continue,
                };
                removed += clean(&path, next, max_age, now);
                let _ = std::fs::remove_dir(&path);
                continue;
            }
            let owned = match level {
                Level::LegacyFiles => is_package_name(name.strip_suffix(".part").unwrap_or(name)),
                Level::BatchFiles => {
                    is_package_name(name)
                        || name.strip_prefix(".tmp").is_some_and(|s| {
                            s.len() == 6 && s.bytes().all(|c| c.is_ascii_alphanumeric())
                        })
                }
                _ => false,
            };
            if !meta.is_file() || !owned {
                continue;
            }
            let old = meta
                .modified()
                .ok()
                .and_then(|modified| now.duration_since(modified).ok())
                .is_some_and(|age| age >= max_age);
            if old && std::fs::remove_file(&path).is_ok() {
                removed += 1;
            }
        }
        removed
    }
    clean(root, Level::Root, max_age, now)
}

/// 設定の既定 Unity を確かめる。
pub(crate) fn editor_from_setting(selected: &str) -> Result<PathBuf, String> {
    let selected = selected.trim();
    if selected.is_empty() {
        return Err(NO_EDITOR.into());
    }
    let path = PathBuf::from(selected);
    if !path.is_file() {
        return Err(EDITOR_MISSING.into());
    }
    Ok(path)
}

/// `-openfile` は起動中のエディタにだけ届く。エディタが無いと Unity は Hub を開いて正常終了するので、
/// 終了コードでは渡せなかったことが分からない。渡す前に、設定した Unity が起動しているかを確かめる。
/// 起動中のプロセスを調べられなかったとき（`None`）は、確かめずに渡す。
pub(crate) fn require_running_editor(
    editor: &Path,
    running: Option<&[PathBuf]>,
) -> Result<(), String> {
    let Some(running) = running else {
        return Ok(());
    };
    let mut matches = running.iter().filter(|path| same_editor(editor, path));
    if matches.next().is_some() {
        if matches.next().is_some() {
            return Err(
                "同じ Unity が複数開いています。渡したいプロジェクトだけを開いてください".into(),
            );
        }
        Ok(())
    } else if running.is_empty() {
        Err(EDITOR_NOT_RUNNING.into())
    } else {
        Err(OTHER_EDITOR_RUNNING.into())
    }
}

fn same_editor(a: &Path, b: &Path) -> bool {
    if same_file::is_same_file(a, b).unwrap_or(false) {
        return true;
    }
    if cfg!(windows) {
        let key = |path: &Path| path.to_string_lossy().replace('/', "\\").to_lowercase();
        key(a) == key(b)
    } else {
        a == b
    }
}

/// 起動中の Unity エディタ（Windows は Unity.exe、Mac と Linux は Unity）の実行ファイルのパス。
/// 一覧を作れないときは `None`。Unity Hub は名前が違うので入らない。
pub(crate) fn running_editor_paths() -> Option<Vec<PathBuf>> {
    running_editors::list()
}

#[cfg(windows)]
mod running_editors {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStringExt;
    use std::path::PathBuf;

    const TH32CS_SNAPPROCESS: u32 = 0x2;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const MAX_PATH: usize = 260;

    #[repr(C)]
    struct ProcessEntry32W {
        size: u32,
        usage: u32,
        process_id: u32,
        default_heap_id: usize,
        module_id: u32,
        threads: u32,
        parent_process_id: u32,
        priority_class_base: i32,
        flags: u32,
        exe_file: [u16; MAX_PATH],
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateToolhelp32Snapshot(flags: u32, process_id: u32) -> *mut c_void;
        fn Process32FirstW(snapshot: *mut c_void, entry: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(snapshot: *mut c_void, entry: *mut ProcessEntry32W) -> i32;
        fn OpenProcess(access: u32, inherit: i32, process_id: u32) -> *mut c_void;
        fn QueryFullProcessImageNameW(
            process: *mut c_void,
            flags: u32,
            name: *mut u16,
            size: *mut u32,
        ) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    fn exe_name(entry: &ProcessEntry32W) -> String {
        let end = entry
            .exe_file
            .iter()
            .position(|unit| *unit == 0)
            .unwrap_or(MAX_PATH);
        String::from_utf16_lossy(&entry.exe_file[..end])
    }

    pub(super) fn image_path(process_id: u32) -> Option<PathBuf> {
        let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, process_id) };
        if process.is_null() {
            return None;
        }
        let mut buffer = vec![0u16; 32_768];
        let mut size = buffer.len() as u32;
        let ok = unsafe { QueryFullProcessImageNameW(process, 0, buffer.as_mut_ptr(), &mut size) };
        unsafe { CloseHandle(process) };
        (ok != 0).then(|| PathBuf::from(std::ffi::OsString::from_wide(&buffer[..size as usize])))
    }

    pub(super) fn list() -> Option<Vec<PathBuf>> {
        let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if snapshot.is_null() || snapshot as isize == -1 {
            return None;
        }
        let mut entry = ProcessEntry32W {
            size: std::mem::size_of::<ProcessEntry32W>() as u32,
            usage: 0,
            process_id: 0,
            default_heap_id: 0,
            module_id: 0,
            threads: 0,
            parent_process_id: 0,
            priority_class_base: 0,
            flags: 0,
            exe_file: [0; MAX_PATH],
        };
        let mut found = Vec::new();
        let mut more = unsafe { Process32FirstW(snapshot, &mut entry) } != 0;
        let listed = more;
        while more {
            if exe_name(&entry).eq_ignore_ascii_case("unity.exe") {
                // 権限の違いでパスを読めない Unity も、起動していることは数える。
                found.push(
                    image_path(entry.process_id).unwrap_or_else(|| PathBuf::from("Unity.exe")),
                );
            }
            more = unsafe { Process32NextW(snapshot, &mut entry) } != 0;
        }
        unsafe { CloseHandle(snapshot) };
        listed.then_some(found)
    }
}

#[cfg(target_os = "linux")]
mod running_editors {
    use std::path::PathBuf;

    pub(super) fn list() -> Option<Vec<PathBuf>> {
        let entries = std::fs::read_dir("/proc").ok()?;
        let found = entries
            .flatten()
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .bytes()
                    .all(|byte| byte.is_ascii_digit())
            })
            .filter_map(|entry| std::fs::read_link(entry.path().join("exe")).ok())
            .filter(|exe| exe.file_name().is_some_and(|name| name == "Unity"))
            .collect();
        Some(found)
    }
}

#[cfg(target_os = "macos")]
mod running_editors {
    use std::path::PathBuf;
    use std::process::{Command, Stdio};

    pub(super) fn list() -> Option<Vec<PathBuf>> {
        let output = Command::new("/bin/ps")
            .args(["-axww", "-o", "comm="])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&output.stdout);
        Some(
            text.lines()
                .map(str::trim)
                .filter(|line| line.ends_with("/Contents/MacOS/Unity"))
                .map(PathBuf::from)
                .collect(),
        )
    }
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
mod running_editors {
    pub(super) fn list() -> Option<Vec<std::path::PathBuf>> {
        None
    }
}

/// 起動中の Unity エディタの窓 1 つ。複数のプロジェクトを開いているとき、渡す先を選ぶのに使う。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UnityInstance {
    /// 窓の番号（Windows の HWND を 10 進で）。渡すときに `pid` と一緒に返してもらう。
    pub window: String,
    pub pid: u32,
    /// 窓のタイトルから読んだプロジェクト名。
    pub project: String,
    /// 開いているシーン名。読めなければ空。
    pub scene: String,
    /// 例：2022.3.22f1。読めなければ空。
    pub version: String,
    /// エディタ本体のパス。読めなければ空。
    pub editor_path: String,
    /// タイトルの「 - Unity 」より前（`editor_title_heading`）。画面には送らない。
    #[serde(skip)]
    pub heading: String,
}

/// 渡す先として選ばれた Unity の窓。
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UnityTarget {
    pub window: String,
    pub pid: u32,
}

const TARGET_GONE: &str = "選んだ Unity が見つかりません。閉じられたか、別のプロジェクトに切り替わりました。もう一度選んでください";
const STILL_IMPORTING: &str = "Unity が前のパッケージの画面を開いています。Unity の Import 画面を閉じてから、もう一度押してください";
const TARGET_BUSY: &str =
    "選んだ Unity が応答しません。Unity の画面を確かめてから、もう一度押してください";

/// Unity の窓のタイトル（`Project - Scene - Platform - Unity 2022.3.22f1* <DX11>`）から、
/// プロジェクト名・シーン名・版を読む。Unity のメインの窓の形でなければ `None`。
pub(crate) fn parse_editor_title(title: &str) -> Option<(String, String, String)> {
    let at = title.rfind(" - Unity ")?;
    let left = &title[..at];
    let right = &title[at + " - Unity ".len()..];
    let right = right.split(" <").next().unwrap_or(right).trim();
    let version = right.trim_end_matches('*').trim().to_string();
    let mut parts = left.splitn(3, " - ");
    let project = parts.next().unwrap_or("").trim().to_string();
    if project.is_empty() {
        return None;
    }
    let scene = parts.next().unwrap_or("").trim().to_string();
    Some((project, scene, version))
}

/// タイトルの「 - Unity 」より前（`Project - Scene - Platform`）。プロジェクト名にも「 - 」が入り得るので、
/// 名前を照らすときは区切らずにこれの先頭と比べる（`unity_projects::running_state`）。
pub(crate) fn editor_title_heading(title: &str) -> Option<String> {
    let at = title.rfind(" - Unity ")?;
    let heading = title[..at].trim();
    (!heading.is_empty()).then(|| heading.to_string())
}

/// 起動中の Unity のメインの窓を、1 プロセス 1 つずつ並べる。Windows 以外では空。
pub(crate) fn running_instances() -> Vec<UnityInstance> {
    editor_windows::list()
}

/// 選んだ Unity の窓に、`-openfile` と同じ方法でパッケージを渡す。
/// `-openfile` は起動中のエディタを窓で探してパスを WM_COPYDATA で送るが、
/// 複数あるとどれに届くかを選べない。同じことを、選んだ窓に対して行う。
/// Unity は Import 画面を閉じるまで返事をしない。返事を待つのは別のスレッドで、
/// 少し待っても返事が無ければ（画面を出している）、残りは利用者が画面を閉じてから渡す。
#[cfg(test)]
fn launch_into_instance(
    target: &UnityTarget,
    packages: &[PathBuf],
    gap: Duration,
    verify: impl FnMut(usize) -> Result<(), String>,
) -> Result<LaunchResult, String> {
    launch_into_instance_tracked(target, packages, gap, verify, || Ok(()), &mut 0)
}

pub(crate) fn launch_into_instance_tracked(
    target: &UnityTarget,
    packages: &[PathBuf],
    gap: Duration,
    mut verify: impl FnMut(usize) -> Result<(), String>,
    before_send: impl Fn() -> Result<(), String>,
    sent: &mut usize,
) -> Result<LaunchResult, String> {
    if editor_windows::still_sending() {
        return Ok(LaunchResult {
            launched: 0,
            waiting: true,
        });
    }
    let mut launched = 0;
    for (index, package) in packages.iter().enumerate() {
        verify(index)?;
        // 大きいファイルの照合中や前の Import 画面を待つ間に窓が閉じる場合がある。
        let window = match editor_windows::confirm(target) {
            Err(e) if e == TARGET_BUSY => {
                return Ok(LaunchResult {
                    launched,
                    waiting: true,
                });
            }
            result => result?,
        };
        before_send()?;
        let answered = match editor_windows::send_path(window, package) {
            Err(e) if e == STILL_IMPORTING => {
                return Ok(LaunchResult {
                    launched,
                    waiting: true,
                });
            }
            result => result?,
        };
        *sent += 1;
        launched += 1;
        if index + 1 == packages.len() {
            break;
        }
        if !answered {
            return Ok(LaunchResult {
                launched,
                waiting: true,
            });
        }
        std::thread::sleep(gap);
    }
    Ok(LaunchResult {
        launched,
        waiting: false,
    })
}

#[cfg(windows)]
mod editor_windows {
    use super::{
        TARGET_BUSY, TARGET_GONE, UnityInstance, UnityTarget, editor_title_heading,
        parse_editor_title,
    };
    use std::ffi::c_void;
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;
    use std::time::Duration;

    type Hwnd = *mut c_void;
    type Found = Vec<(usize, u32, (String, String, String), String)>;
    const SMTO_ABORTIFHUNG: u32 = 0x2;
    const WM_COPYDATA: u32 = 0x004A;
    const GW_OWNER: u32 = 4;
    const SEND_TIMEOUT_MS: u32 = 3000;
    /// 渡したあと返事を待つ時間。過ぎたら Import 画面を開いているとみなす。
    const REPLY_WAIT: Duration = Duration::from_secs(3);
    const CLASS: &str = "UnityContainerWndClass";

    #[repr(C)]
    struct CopyData {
        data: usize,
        size: u32,
        pointer: *const c_void,
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn EnumWindows(callback: extern "system" fn(Hwnd, isize) -> i32, param: isize) -> i32;
        fn IsWindow(window: Hwnd) -> i32;
        fn IsWindowVisible(window: Hwnd) -> i32;
        fn GetWindow(window: Hwnd, command: u32) -> Hwnd;
        fn GetClassNameW(window: Hwnd, name: *mut u16, size: i32) -> i32;
        fn GetWindowTextW(window: Hwnd, text: *mut u16, size: i32) -> i32;
        fn GetWindowThreadProcessId(window: Hwnd, process: *mut u32) -> u32;
        fn RegisterWindowMessageW(name: *const u16) -> u32;
        fn SendMessageW(window: Hwnd, message: u32, wparam: usize, lparam: isize) -> isize;
        fn SendMessageTimeoutW(
            window: Hwnd,
            message: u32,
            wparam: usize,
            lparam: isize,
            flags: u32,
            timeout: u32,
            result: *mut usize,
        ) -> isize;
    }

    fn text_of(read: impl Fn(*mut u16, i32) -> i32) -> String {
        let mut buffer = vec![0u16; 1024];
        let length = read(buffer.as_mut_ptr(), buffer.len() as i32).max(0) as usize;
        String::from_utf16_lossy(&buffer[..length.min(buffer.len())])
    }

    fn pid_of(window: Hwnd) -> u32 {
        let mut pid = 0;
        unsafe { GetWindowThreadProcessId(window, &mut pid) };
        pid
    }

    fn is_unity_exe(path: &Path) -> bool {
        path.file_name()
            .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("unity.exe"))
    }

    /// Unity のメインの窓か。表示中・持ち主なし・クラス名・タイトルの形で見る。
    fn main_window(window: Hwnd) -> Option<((String, String, String), String)> {
        unsafe {
            if IsWindowVisible(window) == 0 || !GetWindow(window, GW_OWNER).is_null() {
                return None;
            }
        }
        if text_of(|buffer, size| unsafe { GetClassNameW(window, buffer, size) }) != CLASS {
            return None;
        }
        let title = text_of(|buffer, size| unsafe { GetWindowTextW(window, buffer, size) });
        Some((parse_editor_title(&title)?, editor_title_heading(&title)?))
    }

    extern "system" fn collect(window: Hwnd, param: isize) -> i32 {
        let found = unsafe { &mut *(param as *mut Found) };
        if let Some((parts, heading)) = main_window(window) {
            let pid = pid_of(window);
            if pid != 0 && !found.iter().any(|(_, seen, _, _)| *seen == pid) {
                found.push((window as usize, pid, parts, heading));
            }
        }
        1
    }

    pub(super) fn list() -> Vec<UnityInstance> {
        let mut found: Found = Vec::new();
        unsafe { EnumWindows(collect, &mut found as *mut Found as isize) };
        found
            .into_iter()
            .filter_map(|(window, pid, (project, scene, version), heading)| {
                let editor = super::running_editors::image_path(pid);
                // 実行ファイルが読めて Unity.exe でないものは、同じクラス名の別のアプリなので除く。
                if editor.as_deref().is_some_and(|path| !is_unity_exe(path)) {
                    return None;
                }
                Some(UnityInstance {
                    window: window.to_string(),
                    pid,
                    project,
                    scene,
                    version,
                    editor_path: editor
                        .map(|path| path.display().to_string())
                        .unwrap_or_default(),
                    heading,
                })
            })
            .collect()
    }

    fn identity_message() -> u32 {
        let name: Vec<u16> = "UnityEditorIdentityMessage"
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        unsafe { RegisterWindowMessageW(name.as_ptr()) }
    }

    /// 選んだときと同じ Unity の窓か確かめる。窓の番号は使い回されるので、プロセスと形も見る。
    pub(super) fn confirm(target: &UnityTarget) -> Result<Hwnd, String> {
        let raw: usize = target
            .window
            .trim()
            .parse()
            .map_err(|_| TARGET_GONE.to_string())?;
        let window = raw as Hwnd;
        if raw == 0 || unsafe { IsWindow(window) } == 0 {
            return Err(TARGET_GONE.into());
        }
        if main_window(window).is_none() || pid_of(window) != target.pid {
            return Err(TARGET_GONE.into());
        }
        if super::running_editors::image_path(target.pid).is_some_and(|path| !is_unity_exe(&path)) {
            return Err(TARGET_GONE.into());
        }
        // Unity のエディタは、この名前の登録メッセージに同じ番号を返す（`-openfile` も同じ確認をする）。
        let message = identity_message();
        let mut answer = 0usize;
        let sent = unsafe {
            SendMessageTimeoutW(
                window,
                message,
                0,
                0,
                SMTO_ABORTIFHUNG,
                SEND_TIMEOUT_MS,
                &mut answer,
            )
        };
        if sent == 0 {
            return Err(TARGET_BUSY.into());
        }
        if message == 0 || answer != message as usize {
            return Err(TARGET_GONE.into());
        }
        Ok(window)
    }

    /// 送ったパスに Unity がまだ返事をしていない（Import 画面を開いている）。
    static SENDING: AtomicBool = AtomicBool::new(false);

    pub(super) fn still_sending() -> bool {
        SENDING.load(Ordering::SeqCst)
    }

    /// パスを UTF-8 と終端の 0 で送る（`-openfile` が送る形と同じ）。
    /// Unity は Import 画面を閉じるまで返事をしないので、`-openfile` と同じく返事まで待つ。
    /// 待つのは別のスレッドで、送ったデータは返事が来るまでそこで持つ。途中で待つのをやめると、
    /// Unity があとで読むデータが無くなり、何も開かないか、Unity が落ちた（2026-11-23）。
    /// 少し待っても返事が無いときは `Ok(false)`（届いて、画面を開いている）。
    pub(super) fn send_path(window: Hwnd, package: &Path) -> Result<bool, String> {
        if SENDING.swap(true, Ordering::SeqCst) {
            return Err(super::STILL_IMPORTING.into());
        }
        let mut bytes = package.to_string_lossy().into_owned().into_bytes();
        bytes.push(0);
        let target = window as usize;
        let (done, answer) = mpsc::channel();
        let spawned = std::thread::Builder::new()
            .name("unity-openfile".into())
            .spawn(move || {
                let data = CopyData {
                    data: 0,
                    size: bytes.len() as u32,
                    pointer: bytes.as_ptr().cast(),
                };
                let result = unsafe {
                    SendMessageW(
                        target as Hwnd,
                        WM_COPYDATA,
                        0,
                        &data as *const CopyData as isize,
                    )
                };
                // 返事が来るまで `bytes` と `data` をここで持つ。
                drop(data);
                drop(bytes);
                SENDING.store(false, Ordering::SeqCst);
                let _ = done.send(result);
            });
        if spawned.is_err() {
            SENDING.store(false, Ordering::SeqCst);
            return Err(TARGET_BUSY.into());
        }
        match answer.recv_timeout(REPLY_WAIT) {
            Ok(_) => Ok(true),
            Err(mpsc::RecvTimeoutError::Timeout) => Ok(false),
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(TARGET_BUSY.into()),
        }
    }
}

#[cfg(not(windows))]
mod editor_windows {
    use super::{TARGET_GONE, UnityInstance, UnityTarget};
    use std::path::Path;

    pub(super) fn list() -> Vec<UnityInstance> {
        Vec::new()
    }

    pub(super) fn confirm(_target: &UnityTarget) -> Result<(), String> {
        Err(TARGET_GONE.into())
    }

    pub(super) fn still_sending() -> bool {
        false
    }

    pub(super) fn send_path(_window: (), _package: &Path) -> Result<bool, String> {
        Err(TARGET_GONE.into())
    }
}

/// `<Unity> -openfile <pkg>` の引数。シェルを通さないので、空白や記号を含むパスもそのまま渡る。
pub(crate) fn openfile_command(editor: &Path, package: &Path) -> Command {
    let mut command = Command::new(editor);
    command
        .arg("-openfile")
        .arg(package)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(dir) = editor.parent() {
        command.current_dir(dir);
    }
    command
}

/// 先頭から順に Unity へ渡す。起動中のエディタに渡すプロセスはすぐ終わるので、終わったら次へ進む。
/// 終わらないときは、エディタ本体が起動したとみなしてここで止める。
#[cfg(test)]
fn launch_with_editor(
    editor: &Path,
    packages: &[PathBuf],
    handoff_timeout: Duration,
    gap: Duration,
    verify: impl FnMut(usize) -> Result<(), String>,
) -> Result<LaunchResult, String> {
    launch_with_editor_tracked(
        editor,
        packages,
        handoff_timeout,
        gap,
        verify,
        &mut 0,
        &mut 0,
    )
}

pub(crate) fn launch_with_editor_tracked(
    editor: &Path,
    packages: &[PathBuf],
    handoff_timeout: Duration,
    gap: Duration,
    mut verify: impl FnMut(usize) -> Result<(), String>,
    sent: &mut usize,
    retained: &mut usize,
) -> Result<LaunchResult, String> {
    let mut launched = 0;
    for (index, package) in packages.iter().enumerate() {
        verify(index)?;
        let mut child = openfile_command(editor, package).spawn().map_err(|_| {
            "Unity を起動できませんでした。設定の「Unity」を確かめてください".to_string()
        })?;
        *retained += 1;
        let last = index + 1 == packages.len();
        let started = std::time::Instant::now();
        let finished = loop {
            match child.try_wait() {
                Ok(Some(status)) if status.success() => break true,
                Ok(Some(_)) => {
                    return Err(
                        "Unity が異常終了しました。Unity の起動状態と設定を確かめてください".into(),
                    );
                }
                Ok(None) if started.elapsed() >= handoff_timeout => break false,
                Ok(None) => std::thread::sleep(Duration::from_millis(200)),
                Err(_) => {
                    std::thread::spawn(move || {
                        let _ = child.wait();
                    });
                    return Err(
                        "Unity の起動状態を確認できませんでした。Unity の画面を確かめてください"
                            .into(),
                    );
                }
            }
        };
        launched += 1;
        *sent = launched;
        if !finished {
            // エディタ本体として動き続けるプロセス。終わるまで別スレッドで待つ。
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            if !last {
                return Ok(LaunchResult {
                    launched,
                    waiting: true,
                });
            }
        } else if !last {
            std::thread::sleep(gap);
        }
    }
    Ok(LaunchResult {
        launched,
        waiting: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library_files::resolved_temp_dir;
    use zip::write::SimpleFileOptions;

    fn temp_root(name: &str) -> PathBuf {
        let root = resolved_temp_dir().join(format!(
            "vrclibman-unity-import-{name}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    fn write_zip(path: &Path, files: &[(&str, &[u8], bool)]) {
        let file = std::fs::File::create(path).unwrap();
        let mut writer = zip::ZipWriter::new(file);
        for (name, data, deflate) in files {
            let method = if *deflate {
                zip::CompressionMethod::Deflated
            } else {
                zip::CompressionMethod::Stored
            };
            writer
                .start_file(
                    *name,
                    SimpleFileOptions::default().compression_method(method),
                )
                .unwrap();
            writer.write_all(data).unwrap();
        }
        writer.finish().unwrap();
    }

    #[test]
    fn lists_only_unitypackages_inside_a_zip() {
        let root = temp_root("list");
        let zip_path = root.join("Sample_Outfit.zip");
        write_zip(
            &zip_path,
            &[
                ("Sample/Sample_Outfit.unitypackage", b"aaaa", false),
                ("Sample/Readme.txt", b"bb", false),
                ("Sample/Preview.png", b"preview", false),
                ("Sample_PhysBone.UNITYPACKAGE", b"ccc", true),
            ],
        );
        let list = list_packages(&zip_path).unwrap();
        assert_eq!(list.kind, "zip");
        assert_eq!(
            list.packages,
            vec![
                UnityPackageEntry {
                    entry: "Sample/Sample_Outfit.unitypackage".into(),
                    name: "Sample_Outfit.unitypackage".into(),
                    size: 4
                },
                UnityPackageEntry {
                    entry: "Sample_PhysBone.UNITYPACKAGE".into(),
                    name: "Sample_PhysBone.UNITYPACKAGE".into(),
                    size: 3
                },
            ]
        );
        let single = root.join("Sample_Hair.unitypackage");
        std::fs::write(&single, b"12345").unwrap();
        let list = list_packages(&single).unwrap();
        assert_eq!(list.kind, "package");
        assert_eq!(
            list.packages,
            vec![UnityPackageEntry {
                entry: String::new(),
                name: "Sample_Hair.unitypackage".into(),
                size: 5
            }]
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn packages_from_separate_zips_keep_their_own_files() {
        let root = temp_root("extract-taken");
        let first = root.join("a.zip");
        let second = root.join("b.zip");
        write_zip(&first, &[("Body.unitypackage", b"first", false)]);
        write_zip(&second, &[("x/Body.unitypackage", b"second", false)]);
        let dest = root.join("cache").join("unity-import").join("1000001");
        let mut taken = Vec::new();
        let one = extract_packages_taking(
            &first,
            &["Body.unitypackage".into()],
            &dest,
            MAX_PACKAGE_BYTES,
            &mut taken,
        )
        .unwrap();
        let two = extract_packages_taking(
            &second,
            &["x/Body.unitypackage".into()],
            &dest,
            MAX_PACKAGE_BYTES,
            &mut taken,
        )
        .unwrap();
        assert_ne!(one[0].path, two[0].path);
        assert_eq!(std::fs::read(&one[0].path).unwrap(), b"first");
        assert_eq!(std::fs::read(&two[0].path).unwrap(), b"second");
        assert!(two[0].path.ends_with("Body (2).unitypackage"));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn extracts_only_the_chosen_entries_and_never_outside_the_folder() {
        let root = temp_root("extract");
        let zip_path = root.join("a.zip");
        let big = vec![7u8; 64 * 1024];
        write_zip(
            &zip_path,
            &[
                ("x/One.unitypackage", b"one", false),
                ("../../evil.unitypackage", b"evil", false),
                ("y/One.unitypackage", &big, true),
                ("z/notes.txt", b"t", false),
            ],
        );
        let dest = root.join("cache").join("unity-import").join("1000001");
        let entries: Vec<String> = list_packages(&zip_path)
            .unwrap()
            .packages
            .into_iter()
            .map(|p| p.entry)
            .collect();
        assert!(
            entries
                .iter()
                .any(|entry| entry == "../../evil.unitypackage")
        );
        let prepared = extract_packages(&zip_path, &entries, &dest, MAX_PACKAGE_BYTES).unwrap();
        let names: Vec<String> = prepared
            .iter()
            .map(|p| {
                Path::new(&p.path)
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        assert_eq!(
            names,
            vec![
                "One.unitypackage",
                "evil.unitypackage",
                "One (2).unitypackage"
            ]
        );
        for package in &prepared {
            // 返すパスは Windows の `\\?\` を外した表示用なので、両方を canonicalize して比べる。
            let parent = std::fs::canonicalize(Path::new(&package.path).parent().unwrap()).unwrap();
            assert_eq!(parent, std::fs::canonicalize(&dest).unwrap());
        }
        assert_eq!(std::fs::read(&prepared[2].path).unwrap(), big);
        assert!(!root.join("evil.unitypackage").exists());
        assert!(!root.parent().unwrap().join("evil.unitypackage").exists());
        // 選んだものだけ。txt は取り出せない。zip に無い名前も断る。
        assert!(
            extract_packages(&zip_path, &["z/notes.txt".into()], &dest, MAX_PACKAGE_BYTES).is_err()
        );
        assert!(
            extract_packages(
                &zip_path,
                &["missing.unitypackage".into()],
                &dest,
                MAX_PACKAGE_BYTES
            )
            .is_err()
        );
        assert!(extract_packages(&zip_path, &[], &dest, MAX_PACKAGE_BYTES).is_err());
        // 上限を超えるものは取り出さず、途中のファイルも残さない。
        let err = extract_packages(
            &zip_path,
            &["y/One.unitypackage".into()],
            &root.join("small"),
            1024,
        )
        .unwrap_err();
        assert!(err.contains("大きすぎる"));
        let leftovers: Vec<_> = std::fs::read_dir(root.join("small")).unwrap().collect();
        assert!(leftovers.is_empty());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn safe_names_drop_folders_and_bad_characters() {
        assert_eq!(
            safe_file_name("a/b/c.unitypackage").as_deref(),
            Some("c.unitypackage")
        );
        assert_eq!(
            safe_file_name("..\\..\\c.unitypackage").as_deref(),
            Some("c.unitypackage")
        );
        assert_eq!(
            safe_file_name("a:b?.unitypackage").as_deref(),
            Some("a_b_.unitypackage")
        );
        assert_eq!(
            safe_file_name("見本 衣装.unitypackage").as_deref(),
            Some("見本 衣装.unitypackage")
        );
        assert_eq!(safe_file_name(".unitypackage"), None);
        assert_eq!(safe_file_name("x.txt"), None);
        assert_eq!(safe_file_name(".."), None);
        let long = format!("{}.unitypackage", "あ".repeat(300));
        let cut = safe_file_name(&long).unwrap();
        assert!(cut.ends_with(".unitypackage"));
        assert!(cut.len() <= 240);
        assert_eq!(
            safe_file_name(&format!("{}.unitypackage", "x".repeat(200)))
                .unwrap()
                .len(),
            120
        );
    }

    #[test]
    fn only_library_files_are_accepted() {
        let root = temp_root("allowed");
        let library = root.join("library");
        let outside = root.join("outside");
        std::fs::create_dir_all(library.join("1000001")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let inside_zip = library.join("1000001").join("a.zip");
        std::fs::write(&inside_zip, b"").unwrap();
        let outside_pkg = outside.join("b.unitypackage");
        std::fs::write(&outside_pkg, b"").unwrap();
        let text = library.join("1000001").join("c.txt");
        std::fs::write(&text, b"").unwrap();
        let lib = library.display().to_string();
        assert!(allowed_source(&inside_zip.display().to_string(), &lib, "").is_ok());
        assert_eq!(
            allowed_source(&outside_pkg.display().to_string(), &lib, "").unwrap_err(),
            OUTSIDE
        );
        assert!(
            allowed_source(
                &outside_pkg.display().to_string(),
                &lib,
                &outside.display().to_string()
            )
            .is_ok()
        );
        assert_eq!(
            allowed_source(&text.display().to_string(), &lib, "").unwrap_err(),
            NOT_PACKAGE
        );
        assert!(allowed_source("relative/a.zip", &lib, "").is_err());
        let sneaky = format!("{}/1000001/../../outside/b.unitypackage", lib);
        assert!(allowed_source(&sneaky, &lib, "").is_err());
        assert_eq!(
            allowed_source(&inside_zip.display().to_string(), "", "").unwrap_err(),
            OUTSIDE
        );

        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn clean_cache_recognizes_only_our_layouts_and_skips_linked_roots() {
        let dir = tempfile::tempdir().unwrap();
        let cache = dir.path().join(CACHE_DIR);
        let current = cache.join("check-ab123Z").join("0");
        let legacy = cache.join("other");
        std::fs::create_dir_all(&current).unwrap();
        std::fs::create_dir_all(&legacy).unwrap();
        let mut keep = vec![
            cache.join("not-ours.unitypackage"),
            current.join("memo.txt"),
            legacy.join(".tmpab123Z"),
            cache.join("unrelated").join("file.unitypackage"),
            current.join("sub").join("file.unitypackage"),
        ];
        let remove = [
            current.join("package-xy123Z.unitypackage"),
            current.join(".tmpxy123Z"),
            legacy.join("VRCLibMan-0123456789ab.unitypackage.part"),
            legacy.join("old.UnityPackage"),
        ];
        let other = dir.path().join("outside");
        keep.push(other.join("12345").join("x.unitypackage"));
        for file in keep.iter().chain(&remove) {
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, b"x").unwrap();
        }
        let later = SystemTime::now() + CACHE_MAX_AGE + Duration::from_secs(60);
        let link = dir.path().join("linked-root");
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_dir(&other, &link);
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&other, &link);
        if linked.is_ok() {
            assert!(!cache_directory_ok(&link));
            assert_eq!(clean_cache(&link, CACHE_MAX_AGE, later), 0);
        }
        assert_eq!(clean_cache(&cache, CACHE_MAX_AGE, later), remove.len());
        assert!(keep.iter().all(|p| p.exists()));
        assert!(remove.iter().all(|p| !p.exists()));
    }

    #[test]
    fn clean_cache_removes_only_old_files() {
        let root = temp_root("clean");
        let cache = root.join(CACHE_DIR);
        std::fs::create_dir_all(cache.join("1000001")).unwrap();
        std::fs::create_dir_all(cache.join("1000002")).unwrap();
        std::fs::write(cache.join("1000001").join("old.unitypackage"), b"x").unwrap();
        std::fs::write(cache.join("1000002").join("new.unitypackage"), b"x").unwrap();
        let later = SystemTime::now() + Duration::from_secs(2 * 24 * 60 * 60);
        // 「今」を 2 日後にすると両方古い。1 時間後なら両方残る。
        assert_eq!(
            clean_cache(
                &cache,
                CACHE_MAX_AGE,
                SystemTime::now() + Duration::from_secs(3600)
            ),
            0
        );
        assert!(cache.join("1000002").join("new.unitypackage").exists());
        assert_eq!(clean_cache(&cache, CACHE_MAX_AGE, later), 2);
        assert!(!cache.join("1000001").exists());
        assert!(cache.exists());
        assert_eq!(clean_cache(&root.join("missing"), CACHE_MAX_AGE, later), 0);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn editor_setting_must_point_to_a_file() {
        assert_eq!(editor_from_setting("  ").unwrap_err(), NO_EDITOR);
        assert_eq!(
            editor_from_setting("/no/such/Unity").unwrap_err(),
            EDITOR_MISSING
        );
        assert_eq!(LaunchMode::parse("unity"), Ok(LaunchMode::Unity));
        assert_eq!(LaunchMode::parse("system"), Ok(LaunchMode::System));
        assert!(LaunchMode::parse("sh -c").is_err());
    }

    #[test]
    fn hands_off_only_when_the_chosen_editor_is_running() {
        let root = temp_root("running");
        let chosen = root.join("2022.3.22f1").join("Unity.exe");
        let other = root.join("6000.0.33f1").join("Unity.exe");
        for path in [&chosen, &other] {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, b"x").unwrap();
        }
        // エディタが無いと Unity は Hub を開いて正常終了するので、渡す前に止める。
        assert_eq!(
            require_running_editor(&chosen, Some(&[])).unwrap_err(),
            EDITOR_NOT_RUNNING
        );
        assert_eq!(
            require_running_editor(&chosen, Some(&[other.clone()])).unwrap_err(),
            OTHER_EDITOR_RUNNING
        );
        assert!(require_running_editor(&chosen, Some(&[other.clone(), chosen.clone()])).is_ok());
        // 起動中の一覧を作れないときは、これまでどおり渡す。
        assert!(require_running_editor(&chosen, None).is_ok());
        assert!(require_running_editor(&chosen, Some(&[chosen.clone(), chosen.clone()])).is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[cfg(windows)]
    #[test]
    fn windows_paths_match_without_regard_to_case_or_slashes() {
        assert!(same_editor(
            Path::new(r"C:\Program Files\Unity\Hub\Editor\2022.3.22f1\Editor\Unity.exe"),
            Path::new("c:/program files/unity/hub/editor/2022.3.22f1/editor/UNITY.EXE"),
        ));
    }

    #[cfg(windows)]
    #[test]
    fn a_running_unity_exe_is_found_with_its_full_path() {
        let root = temp_root("process");
        let fake = root.join("Unity.exe");
        let system = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        std::fs::copy(system.join("System32").join("ping.exe"), &fake).unwrap();
        let mut child = Command::new(&fake)
            .args(["-n", "30", "127.0.0.1"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let found = running_editor_paths().expect("process list");
        let _ = child.kill();
        let _ = child.wait();
        assert!(
            found.iter().any(|path| same_editor(path, &fake)),
            "{found:?}"
        );
        assert!(require_running_editor(&fake, Some(&found)).is_ok());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn the_running_process_list_can_be_read() {
        // CI にも開発機にも Unity が起動しているとは限らないので、一覧を作れることだけを見る。
        let listed = running_editor_paths().expect("process list");
        assert!(listed.iter().all(|path| {
            let name = path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_lowercase();
            name == "unity.exe" || name == "unity"
        }));
    }

    #[test]
    fn editor_titles_give_project_scene_and_version() {
        assert_eq!(
            parse_editor_title(
                "Sample Room - Open Scene - Windows, Mac, Linux - Unity 2022.3.22f1* <DX11>"
            ),
            Some((
                "Sample Room".into(),
                "Open Scene".into(),
                "2022.3.22f1".into()
            ))
        );
        assert_eq!(
            parse_editor_title("Sample - Windows, Mac, Linux - Unity 6000.0.23f1 <DX12>"),
            Some((
                "Sample".into(),
                "Windows, Mac, Linux".into(),
                "6000.0.23f1".into()
            ))
        );
        assert_eq!(parse_editor_title("Inspector"), None);
        assert_eq!(parse_editor_title(" - Unity 2022.3.22f1"), None);
        // プロジェクト名に「 - 」が入っていても、見出しは区切らずに残す。
        assert_eq!(
            editor_title_heading(
                "Avatar - Main - SampleScene - Windows, Mac, Linux - Unity 2022.3.22f1* <DX11>"
            )
            .as_deref(),
            Some("Avatar - Main - SampleScene - Windows, Mac, Linux")
        );
        assert_eq!(editor_title_heading(" - Unity 2022.3.22f1"), None);
        assert_eq!(editor_title_heading("Inspector"), None);
    }

    #[test]
    fn listing_running_instances_does_not_fail() {
        // 開発機にも CI にも Unity が起動しているとは限らないので、並べられることだけを見る。
        for instance in running_instances() {
            assert!(!instance.project.is_empty());
            assert!(instance.pid != 0);
        }
    }

    #[test]
    fn a_missing_window_is_not_a_target() {
        for window in ["0", "x", ""] {
            let target = UnityTarget {
                window: window.into(),
                pid: 1,
            };
            assert_eq!(
                launch_into_instance(
                    &target,
                    &[PathBuf::from("a.unitypackage")],
                    Duration::ZERO,
                    |_| Ok(())
                )
                .unwrap_err(),
                TARGET_GONE
            );
        }
    }

    #[test]
    fn openfile_passes_arguments_without_a_shell() {
        let command = openfile_command(
            Path::new("/opt/Unity/Editor/Unity"),
            Path::new("/tmp/a b;$(x).unitypackage"),
        );
        let args: Vec<String> = command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        assert_eq!(args, vec!["-openfile", "/tmp/a b;$(x).unitypackage"]);
        assert_eq!(command.get_program(), "/opt/Unity/Editor/Unity");
    }

    #[cfg(unix)]
    #[test]
    fn failed_handoff_stops_before_the_next_package_and_checks_the_last_one() {
        use std::os::unix::fs::PermissionsExt;
        let root = temp_root("launch-failure");
        let log = root.join("log.txt");
        let editor = root.join("Unity");
        std::fs::write(
            &editor,
            format!(
                "#!/bin/sh\nprintf '%s\\n' \"$2\" >> '{}'\nexit 23\n",
                log.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&editor, std::fs::Permissions::from_mode(0o755)).unwrap();
        let packages = vec![root.join("a.unitypackage"), root.join("b.unitypackage")];

        for count in [2, 1] {
            let _ = std::fs::remove_file(&log);
            let (mut sent, mut retained) = (0, 0);
            let result = launch_with_editor_tracked(
                &editor,
                &packages[..count],
                Duration::from_secs(5),
                Duration::ZERO,
                |_| Ok(()),
                &mut sent,
                &mut retained,
            );
            assert_eq!((sent, retained), (0, 1));
            assert!(result.unwrap_err().contains("異常終了"));
            let passed = std::fs::read_to_string(&log).unwrap();
            assert_eq!(
                passed.lines().collect::<Vec<_>>(),
                vec![packages[0].to_str().unwrap()]
            );
        }
        let _ = std::fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn launches_one_after_another_and_stops_when_the_editor_keeps_running() {
        use std::os::unix::fs::PermissionsExt;
        let root = temp_root("launch");
        let log = root.join("log.txt");
        let quick = root.join("quick-editor");
        std::fs::write(
            &quick,
            format!(
                "#!/bin/sh\nprintf '%s|%s\\n' \"$1\" \"$2\" >> '{}'\n",
                log.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&quick, std::fs::Permissions::from_mode(0o755)).unwrap();
        let packages = vec![root.join("a b.unitypackage"), root.join("c.unitypackage")];
        let result = launch_with_editor(
            &quick,
            &packages,
            Duration::from_secs(5),
            Duration::from_millis(10),
            |_| Ok(()),
        )
        .unwrap();
        assert_eq!(
            result,
            LaunchResult {
                launched: 2,
                waiting: false
            }
        );
        let text = std::fs::read_to_string(&log).unwrap();
        assert_eq!(
            text.lines().collect::<Vec<_>>(),
            vec![
                format!("-openfile|{}", packages[0].display()),
                format!("-openfile|{}", packages[1].display()),
            ]
        );
        let slow = root.join("slow-editor");
        std::fs::write(&slow, "#!/bin/sh\nsleep 2\n").unwrap();
        std::fs::set_permissions(&slow, std::fs::Permissions::from_mode(0o755)).unwrap();
        let result = launch_with_editor(
            &slow,
            &packages,
            Duration::from_millis(300),
            Duration::from_millis(10),
            |_| Ok(()),
        )
        .unwrap();
        assert_eq!(
            result,
            LaunchResult {
                launched: 1,
                waiting: true
            }
        );
        let _ = std::fs::remove_dir_all(root);
    }
}
