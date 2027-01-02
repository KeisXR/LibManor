//! Archive listing and Unity material rules. Preserve original entry
//! indices for extraction even when display names are normalized.
#[cfg(feature = "unity-index")]
pub mod reader;
pub use crate::scan::is_archive as supported;
#[cfg(feature = "unity-index")]
pub use reader::Archive;
mod zip_directory;
#[cfg(feature = "test-support")]
pub use zip_directory::validate_zip_directory;
pub use zip_directory::{ZipInput, checked_zip};

use crate::download_names::safe_filename;
use serde::Serialize;
use std::collections::HashSet;
use std::path::Path;

/// Entries read from one zip file.
pub const MAX_ZIP_ENTRIES: usize = 5000;
/// A longer entry path is cut for display.
pub const MAX_ZIP_NAME_CHARS: usize = 400;
pub const TOO_LARGE: &str = "圧縮ファイルの項目数か展開サイズが上限を超えています";
// ソリッド圧縮では選んだ素材より前のデータも復号するため、全体を制限する。
pub const MAX_SOLID_BYTES: u64 = 16 << 30;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ZipEntryView {
    /// `/`-separated path inside the archive, without a leading `/`.
    pub path: String,
    pub dir: bool,
    pub size: u64,
    /// パッケージを含まない zip で、Unity に包んで渡せる素材。
    pub unity_loose: bool,
}

pub type Listing = (Vec<(usize, ZipEntryView)>, bool);

/// 一覧・選択・索引で共有する書庫内の識別子。OS のパスには直接使わない。
pub fn clean_zip_path(name: &str) -> String {
    name.replace('\\', "/")
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect::<Vec<_>>()
        .join("/")
}

/// 表示専用。選択・取り出し・索引には必ず省略前の path を使う。
pub fn display_zip_path(path: String) -> String {
    if path.chars().count() <= MAX_ZIP_NAME_CHARS {
        return path;
    }
    let mut cut: String = path.chars().take(MAX_ZIP_NAME_CHARS).collect();
    cut.push('…');
    cut
}

pub fn is_package_name(name: &str) -> bool {
    name.to_ascii_lowercase().ends_with(".unitypackage")
}

#[derive(Default)]
pub struct ListingBuilder {
    entries: Vec<(usize, ZipEntryView)>,
    solid_bytes: u64,
}

impl ListingBuilder {
    /// ZIP can display non-material members without using their names as
    /// filesystem paths. A link or rooted path is never a loose asset.
    pub fn add_zip(&mut self, index: usize, name: &str, directory: bool, size: u64, symlink: bool) {
        let dir = directory || name.ends_with(['/', '\\']);
        let path = clean_zip_path(name);
        if !path.is_empty() {
            self.push(
                index,
                path,
                dir,
                if dir { 0 } else { size },
                !symlink && !name.starts_with(['/', '\\']),
            );
        }
    }

    /// A solid archive must account for every decoded member, including
    /// anything skipped before the entry selected by the user.
    pub fn add_solid(
        &mut self,
        index: usize,
        name: &str,
        dir: bool,
        size: u64,
        skip: bool,
    ) -> Result<(), String> {
        if size > MAX_SOLID_BYTES - self.solid_bytes {
            return Err(TOO_LARGE.into());
        }
        self.solid_bytes += size;
        if skip || name.starts_with(['/', '\\']) {
            return Ok(());
        }
        let path = clean_zip_path(name);
        if !path.is_empty()
            && !path
                .split('/')
                .any(|p| p == ".." || p.contains(':') || p.chars().any(char::is_control))
        {
            self.push(index, path, dir, size, true);
        }
        Ok(())
    }

    fn push(&mut self, index: usize, path: String, dir: bool, size: u64, allowed: bool) {
        let unity_loose = allowed && !dir && size > 0 && is_loose_entry(&path);
        self.entries.push((
            index,
            ZipEntryView {
                path,
                dir,
                size,
                unity_loose,
            },
        ));
    }

    pub fn finish(mut self, truncated: bool) -> Result<Listing, String> {
        let mut paths = HashSet::new();
        let mut has_package = false;
        for (_, entry) in &self.entries {
            if entry.dir {
                continue;
            }
            if !paths.insert(&entry.path) {
                return Err("圧縮ファイル内に同じ名前の項目があり、区別できません".into());
            }
            has_package |= is_package_name(&entry.path);
        }
        // An unreadable tail may still contain a package.
        if has_package || truncated {
            for (_, entry) in &mut self.entries {
                entry.unity_loose = false;
            }
        }
        Ok((self.entries, truncated))
    }
}

pub fn complete_entries(
    (entries, truncated): Listing,
) -> Result<Vec<(usize, ZipEntryView)>, String> {
    if truncated {
        return Err("圧縮ファイルの一覧を最後まで確認できないため、取り出せません".into());
    }
    Ok(entries)
}

pub fn is_unsafe_char(ch: char) -> bool {
    ch.is_control()
        || matches!(
            ch,
            '\u{061C}'
                | '\u{200E}'
                | '\u{200F}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202A}'..='\u{202E}'
                | '\u{2066}'..='\u{2069}'
                | '\u{FEFF}'
        )
}

/// 包んで渡せる拡張子。Unity が標準で取り込める音声・画像・3D・動画。
/// （flac・m4a・webp・clip は Unity が読めないので出さない。）
pub const LOOSE_EXTENSIONS: &[&str] = &[
    "mp3", "wav", "ogg", "aif", "aiff", "png", "jpg", "jpeg", "psd", "tga", "fbx", "blend", "obj",
    "exr", "hdr", "mp4",
];

/// 入る場所の親。
pub const ASSET_ROOT: &str = "Assets/VRCLibMan";

/// 商品名を使うときの長さの上限（文字数）。
const MAX_FOLDER_CHARS: usize = 60;
/// ファイル名の長さの上限（文字数）。
const MAX_FILE_CHARS: usize = 120;

pub fn is_loose_name(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    LOOSE_EXTENSIONS.iter().any(|ext| {
        lower
            .strip_suffix(&format!(".{ext}"))
            .is_some_and(|stem| !stem.trim().is_empty())
    })
}

/// 圧縮ファイル内の名前は Unity が実際に使う。階層ごとに検査し、隠しファイルや Mac の付随情報も除く。
pub fn is_loose_entry(path: &str) -> bool {
    is_loose_name(path.rsplit('/').next().unwrap_or_default())
        && path.split('/').all(|part| {
            !part.starts_with('.')
                && !part.eq_ignore_ascii_case("__MACOSX")
                && !part.chars().any(is_unsafe_char)
                && safe_filename(part).as_deref() == Some(part)
        })
}

pub fn zip_destination(folder: &str, source: &Path) -> String {
    let stem = source.file_stem().unwrap_or_default().to_string_lossy();
    let name = clean_part(&stem, MAX_FOLDER_CHARS);
    let name = safe_filename(&name).unwrap_or_else(|| "zip".into());
    let folder = folder_name(Some(folder), None);
    format!("{ASSET_ROOT}/{folder}/{name}/")
}

/// Unity のアセット名に使えない文字を置き換え、前後の空白と末尾の `.` を外す。
fn clean_part(value: &str, max_chars: usize) -> String {
    let cleaned: String = value
        .chars()
        .map(|ch| match ch {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            ch if is_unsafe_char(ch) => '_',
            ch => ch,
        })
        .collect();
    let cleaned = cleaned.trim().trim_end_matches(['.', ' ']);
    let cleaned = cleaned.trim_start_matches('.').trim();
    cleaned
        .chars()
        .take(max_chars)
        .collect::<String>()
        .trim_end_matches(['.', ' '])
        .to_string()
}

/// `Assets/VRCLibMan/` の下のフォルダ名。商品名があれば商品名、無ければ商品 ID、どちらも無ければ「その他」。
pub fn folder_name(title: Option<&str>, booth_id: Option<&str>) -> String {
    if let Some(title) = title {
        let cleaned = clean_part(title, MAX_FOLDER_CHARS);
        if safe_filename(&cleaned).is_some() {
            return cleaned;
        }
    }
    match booth_id.map(str::trim) {
        Some(id) if crate::library_files::valid_booth_id(id) => id.to_string(),
        _ => "その他".to_string(),
    }
}

/// ファイル名の拡張子を残したまま縮める。
fn file_part(filename: &str) -> Option<String> {
    let cleaned = clean_part(filename, usize::MAX);
    if !is_loose_name(&cleaned) {
        return None;
    }
    if cleaned.chars().count() <= MAX_FILE_CHARS {
        return safe_filename(&cleaned);
    }
    let dot = cleaned.rfind('.')?;
    let ext = &cleaned[dot..];
    let stem: String = cleaned[..dot]
        .chars()
        .take(MAX_FILE_CHARS - ext.chars().count())
        .collect();
    safe_filename(&format!("{}{ext}", stem.trim_end_matches(['.', ' '])))
}

/// Unity の中で入る場所。`Assets/VRCLibMan/<フォルダ>/<ファイル名>`。
pub fn destination(folder: &str, filename: &str) -> Option<String> {
    let file = file_part(filename)?;
    let folder = folder_name(Some(folder), None);
    Some(format!("{ASSET_ROOT}/{folder}/{file}"))
}

/// 入る場所から決まる GUID（32 桁の 16 進）。FNV-1a 128 bit。
pub fn guid_for(path: &str) -> String {
    const OFFSET: u128 = 0x6c62272e07bb014262b821756295c58d;
    const PRIME: u128 = 0x0000000001000000000000000000013B;
    let mut hash = OFFSET;
    for byte in b"vrclibman-unity-wrap\0".iter().chain(path.as_bytes()) {
        hash ^= u128::from(*byte);
        hash = hash.wrapping_mul(PRIME);
    }
    format!("{hash:032x}")
}

pub fn can_wrap_file(filename: &str, asset_path: &str) -> bool {
    file_part(filename).is_some()
        && is_loose_entry(asset_path)
        && asset_path.starts_with("Assets/VRCLibMan/")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incomplete_or_mixed_archives_are_never_offered_as_loose_materials() {
        for truncated in [true, false] {
            let mut index = ListingBuilder::default();
            index.add_zip(2, "a.png", false, 1, false);
            if !truncated {
                index.add_zip(7, "pack.UnityPackage", false, 1, false);
            }
            let listing = index.finish(truncated).unwrap();
            assert!(listing.0.iter().all(|(_, entry)| !entry.unity_loose));
            assert_eq!(complete_entries(listing).is_err(), truncated);
        }
    }

    #[test]
    fn zip_paths_preserve_indices_and_only_real_safe_materials_are_wrappable() {
        let mut index = ListingBuilder::default();
        for (i, name) in [
            "./",
            "/rooted.png",
            "a/../a.jpg",
            "CON.wav",
            "a.png",
            "b.png",
            "a\\./b.mp3",
            "__MACOSX/x.mp3",
        ]
        .iter()
        .enumerate()
        {
            index.add_zip(i, name, false, if i == 4 { 0 } else { 8 }, i == 5);
        }
        let (entries, _) = index.finish(false).unwrap();
        let selected: Vec<_> = entries
            .iter()
            .filter(|(_, e)| e.unity_loose)
            .map(|(i, e)| (*i, e.path.as_str()))
            .collect();
        assert_eq!(selected, [(6, "a/b.mp3")]);
    }

    #[test]
    fn a_rooted_zip_name_cannot_disambiguate_a_relative_entry() {
        let mut index = ListingBuilder::default();
        index.add_zip(0, "/a.png", false, 8, false);
        index.add_zip(1, "a.png", false, 8, false);
        assert!(index.finish(false).is_err());
    }

    #[test]
    fn solid_limits_count_skipped_members_and_normalized_duplicates_fail() {
        let mut index = ListingBuilder::default();
        index
            .add_solid(1, "../skip.png", false, MAX_SOLID_BYTES, true)
            .unwrap();
        assert_eq!(
            index.add_solid(2, "ok.png", false, 1, false).unwrap_err(),
            TOO_LARGE
        );
        let mut index = ListingBuilder::default();
        index.add_solid(3, "a.png", false, 2, false).unwrap();
        index.add_solid(8, "./a.png", false, 1, false).unwrap();
        assert!(index.finish(false).is_err());
    }
}
