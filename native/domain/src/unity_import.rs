//! 「Unityで開く」: ZIP・7z・RAR の中の `.unitypackage` を一覧し、選んだものだけを取り出して Unity に渡す。
//!
//! - 圧縮ファイルの目次を読み、選ばれた `.unitypackage` だけを
//!   アプリのキャッシュ `unity-import/` 以下の操作別フォルダに取り出す。
//! - 取り出し先のファイル名は 圧縮ファイル内の名前の最後の部分だけを使い、使えない文字を置き換える。
//!   `..` や絶対パスを含む名前でも、取り出し先フォルダの外には書かない（zip slip 対策）。
//! - 1 件の大きさに上限がある。宣言より大きいデータは途中で打ち切る。
//! - 書き込み先は呼び出し側が用意する操作専用のキャッシュ。Unity の起動はホストで行う。

use crate::file_browser::{NO_ANSWER, optional_root, read_zip, requested_path, resolve};
use crate::library_files::wait_for;
use serde::Serialize;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

/// 取り出す 1 件の上限。大きなアバター本体でも数 GB に収まる。
pub const MAX_PACKAGE_BYTES: u64 = 8 * 1024 * 1024 * 1024;

pub const NOT_PACKAGE: &str = "ZIP・7z・RAR か .unitypackage、または Unity に入れられるファイル（mp3・png・fbx など）を選んでください";
pub const OUTSIDE: &str =
    "ライブラリ（またはリモートライブラリ）の中のファイルだけを Unity で開けます";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnityPackageEntry {
    /// zip 内のパス（`/` 区切り）。単体の `.unitypackage` では空文字。
    pub entry: String,
    /// 表示するファイル名。
    pub name: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnityPackageList {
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
pub struct PreparedPackage {
    pub name: String,
    /// Unity に渡す、操作ごとのキャッシュ内のファイル。
    pub path: String,
    pub size: u64,
}

fn has_extension(path: &Path, ext: &str) -> bool {
    path.extension()
        .is_some_and(|value| value.to_string_lossy().eq_ignore_ascii_case(ext))
}

use crate::archive::is_package_name;

/// 受け付けるのは、ライブラリかリモートライブラリの中にある対応形式のファイルだけ。
pub fn allowed_source(raw: &str, library: &str, remote: &str) -> Result<PathBuf, String> {
    allowed_source_location(raw, library, remote).map(|(path, _)| path)
}

/// 実ファイルと、許可判定に使った解決済みのローカルルートに属するかを返す。
pub fn allowed_source_location(
    raw: &str,
    library: &str,
    remote: &str,
) -> Result<(PathBuf, bool), String> {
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
    let contains = |root: PathBuf| resolved.starts_with(&root) && resolved != root;
    let local = optional_root(library).is_some_and(contains);
    if !local && !optional_root(remote).is_some_and(contains) {
        return Err(OUTSIDE.into());
    }
    Ok((resolved, local))
}

fn last_part(entry: &str) -> &str {
    entry.rsplit(['/', '\\']).next().unwrap_or(entry)
}

/// 圧縮ファイルまたは単体の `.unitypackage` から、Unity に渡せるものを一覧する。展開しない。
pub fn list_packages(path: &Path) -> Result<UnityPackageList, String> {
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
pub fn safe_file_name(entry: &str) -> Option<String> {
    let base = last_part(entry);
    let mut cleaned: String = base
        .chars()
        .map(|ch| match ch {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            ch if crate::archive::is_unsafe_char(ch) => '_',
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
#[cfg(any(test, feature = "test-support"))]
pub fn extract_packages(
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
#[cfg(any(test, feature = "test-support"))]
pub fn extract_packages_taking(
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
pub fn extract_packages_with_progress<F>(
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

/// 表示用の候補。実際に渡すときは保存先と内容を確認する。
pub fn is_unity_openable(filename: &str) -> bool {
    let trimmed = filename.trim();
    let Some(ext) = std::path::Path::new(trimmed)
        .extension()
        .and_then(|v| v.to_str())
    else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "unitypackage"
            | "zip"
            | "7z"
            | "rar"
            | "mp3"
            | "wav"
            | "ogg"
            | "aif"
            | "aiff"
            | "png"
            | "jpg"
            | "jpeg"
            | "psd"
            | "tga"
            | "fbx"
            | "blend"
            | "obj"
            | "exr"
            | "hdr"
            | "mp4"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{file_browser, unity_index, unity_wrap};
    use std::fs;

    #[test]
    fn file_tab_selection_wraps_only_the_chosen_material_and_round_trips_through_index() {
        let tmp = tempfile::tempdir().unwrap();
        let library = tmp.path().join("library");
        let cache = tmp.path().join("cache");
        fs::create_dir(&library).unwrap();
        let archive = library.join("Outfit.zip");
        let mut writer = zip::ZipWriter::new(fs::File::create(&archive).unwrap());
        for (name, data) in [
            ("Blue/Body.png", "blue"),
            ("Rose/Body.png", "rose"),
            ("Readme.txt", "note"),
        ] {
            writer
                .start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            writer.write_all(data.as_bytes()).unwrap();
        }
        writer.finish().unwrap();
        let original = fs::read(&archive).unwrap();
        let root = library.to_str().unwrap();
        let source = archive.to_str().unwrap();
        let (path, local) = allowed_source_location(source, root, "").unwrap();
        assert!(local);
        assert_eq!(allowed_source(source, "", "").unwrap_err(), OUTSIDE);
        let listing = file_browser::list_zip(source, root, "").unwrap();
        assert!(!listing.truncated);
        let candidates = list_packages(&path).unwrap();
        assert_eq!(candidates.kind, "looseZip");
        assert_eq!(candidates.packages.len(), 2);
        let selected = listing
            .entries
            .iter()
            .find(|item| item.unity_loose && item.path.starts_with("Rose/"))
            .unwrap();
        let chosen = std::slice::from_ref(&selected.path);
        let ready = unity_wrap::wrap_zip(&path, "Dress", chosen, &cache, 1000, &|| false).unwrap();
        let packages = unity_index::read_source(Path::new(&ready.path), &|| false)
            .unwrap()
            .unwrap();
        assert_eq!(packages.len(), 1);
        let index = packages[0].index.as_ref().unwrap();
        assert!(index.complete);
        assert_eq!(index.file_count(), 1);
        let target = format!(
            "{}Rose/Body.png",
            unity_wrap::zip_destination("Dress", &path)
        );
        assert_eq!(
            unity_index::guid_text(&index.assets[0].guid),
            unity_wrap::guid_for(&target)
        );
        assert_eq!(index.assets[0].size, Some(4));
        assert_eq!(fs::read(archive).unwrap(), original);
        assert_eq!(fs::read_dir(library).unwrap().count(), 1);
    }
}
