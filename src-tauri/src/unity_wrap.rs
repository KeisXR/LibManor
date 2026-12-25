//! 「Unityで開く」で、単体または圧縮ファイル内の mp3・png・fbx などを Unity に渡す。
//!
//! Unity の Import 画面は `.unitypackage` しか受けないので、選んだ素材をまとめて
//! キャッシュ `unity-import/` 以下の操作別フォルダに `.unitypackage`（gzip した tar）として包む。
//! Unity へは既存の `-openfile` で渡し、Import 画面で本人が確かめてから取り込まれる。
//! プロジェクトには直接書き込まない。
//!
//! `Assets/VRCLibMan/<商品名>/` の下に、圧縮ファイルではその名前と中の階層を保って入れる。
//! GUID は入る場所から決めるので、同じファイルをもう一度渡しても Unity は同じアセットとして扱い、
//! 複製を作らない。ライブラリのファイルは読むだけで、パスやファイル名はログに書かない。

use crate::unity_import::PreparedPackage;
use flate2::Compression;
use flate2::write::GzEncoder;
use std::fs::File;
use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};

/// 包んで渡せる拡張子。Unity が標準で取り込める音声・画像・3D・動画。
/// （flac・m4a・webp・clip は Unity が読めないので出さない。）
pub(crate) const LOOSE_EXTENSIONS: &[&str] = &[
    "mp3", "wav", "ogg", "aif", "aiff", "png", "jpg", "jpeg", "psd", "tga", "fbx", "blend", "obj",
    "exr", "hdr", "mp4",
];

/// 入る場所の親。
pub(crate) const ASSET_ROOT: &str = "Assets/VRCLibMan";

/// 商品名を使うときの長さの上限（文字数）。
const MAX_FOLDER_CHARS: usize = 60;
/// ファイル名の長さの上限（文字数）。
const MAX_FILE_CHARS: usize = 120;
/// tar の大きさの欄（8 進 11 桁）に入る上限。
const MAX_TAR_SIZE: u64 = 0o77_777_777_777;

pub(crate) fn is_loose_name(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    LOOSE_EXTENSIONS.iter().any(|ext| {
        lower
            .strip_suffix(&format!(".{ext}"))
            .is_some_and(|stem| !stem.trim().is_empty())
    })
}

/// 圧縮ファイル内の名前は Unity が実際に使う。階層ごとに検査し、隠しファイルや Mac の付随情報も除く。
pub(crate) fn is_loose_entry(path: &str) -> bool {
    is_loose_name(path.rsplit('/').next().unwrap_or_default())
        && path.split('/').all(|part| {
            !part.starts_with('.')
                && !part.eq_ignore_ascii_case("__MACOSX")
                && !part.chars().any(crate::package_security::is_unsafe_char)
                && crate::library_files::safe_filename(part).as_deref() == Some(part)
        })
}

pub(crate) fn zip_destination(folder: &str, source: &Path) -> String {
    let stem = source.file_stem().unwrap_or_default().to_string_lossy();
    let name = clean_part(&stem, MAX_FOLDER_CHARS);
    let name = crate::library_files::safe_filename(&name).unwrap_or_else(|| "zip".into());
    let folder = folder_name(Some(folder), None);
    format!("{ASSET_ROOT}/{folder}/{name}/")
}

/// Unity のアセット名に使えない文字を置き換え、前後の空白と末尾の `.` を外す。
fn clean_part(value: &str, max_chars: usize) -> String {
    let cleaned: String = value
        .chars()
        .map(|ch| match ch {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            ch if crate::package_security::is_unsafe_char(ch) => '_',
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
pub(crate) fn folder_name(title: Option<&str>, booth_id: Option<&str>) -> String {
    if let Some(title) = title {
        let cleaned = clean_part(title, MAX_FOLDER_CHARS);
        if crate::library_files::safe_filename(&cleaned).is_some() {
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
        return crate::library_files::safe_filename(&cleaned);
    }
    let dot = cleaned.rfind('.')?;
    let ext = &cleaned[dot..];
    let stem: String = cleaned[..dot]
        .chars()
        .take(MAX_FILE_CHARS - ext.chars().count())
        .collect();
    crate::library_files::safe_filename(&format!("{}{ext}", stem.trim_end_matches(['.', ' '])))
}

/// Unity の中で入る場所。`Assets/VRCLibMan/<フォルダ>/<ファイル名>`。
pub(crate) fn destination(folder: &str, filename: &str) -> Option<String> {
    let file = file_part(filename)?;
    let folder = folder_name(Some(folder), None);
    Some(format!("{ASSET_ROOT}/{folder}/{file}"))
}

/// 入る場所から決まる GUID（32 桁の 16 進）。FNV-1a 128 bit。
pub(crate) fn guid_for(path: &str) -> String {
    const OFFSET: u128 = 0x6c62272e07bb014262b821756295c58d;
    const PRIME: u128 = 0x0000000001000000000000000000013B;
    let mut hash = OFFSET;
    for byte in b"vrclibman-unity-wrap\0".iter().chain(path.as_bytes()) {
        hash ^= u128::from(*byte);
        hash = hash.wrapping_mul(PRIME);
    }
    format!("{hash:032x}")
}

fn octal(field: &mut [u8], value: u64) {
    let digits = field.len() - 1;
    let text = format!("{value:0digits$o}");
    field[..digits].copy_from_slice(text.as_bytes());
    field[digits] = 0;
}

/// ustar のヘッダー 1 枚。名前は `<guid>/asset` のような短い ASCII だけ。
fn tar_header(name: &str, size: u64) -> [u8; 512] {
    let mut header = [0u8; 512];
    header[..name.len()].copy_from_slice(name.as_bytes());
    octal(&mut header[100..108], 0o644);
    octal(&mut header[108..116], 0);
    octal(&mut header[116..124], 0);
    octal(&mut header[124..136], size);
    octal(&mut header[136..148], 0);
    header[148..156].copy_from_slice(b"        ");
    header[156] = b'0';
    header[257..263].copy_from_slice(b"ustar\0");
    header[263..265].copy_from_slice(b"00");
    let sum: u32 = header.iter().map(|byte| u32::from(*byte)).sum();
    let text = format!("{sum:06o}\0 ");
    header[148..156].copy_from_slice(text.as_bytes());
    header
}

fn pad<W: Write>(out: &mut W, size: u64) -> std::io::Result<()> {
    let rest = (512 - (size % 512) as usize) % 512;
    out.write_all(&vec![0u8; rest])
}

fn small_entry<W: Write>(out: &mut W, name: &str, body: &[u8]) -> std::io::Result<()> {
    out.write_all(&tar_header(name, body.len() as u64))?;
    out.write_all(body)?;
    pad(out, body.len() as u64)
}

fn write_asset(
    out: &mut impl Write,
    input: impl Read,
    size: u64,
    asset_path: &str,
) -> std::io::Result<()> {
    let guid = guid_for(asset_path);
    let meta = format!("fileFormatVersion: 2\nguid: {guid}\n");
    out.write_all(&tar_header(&format!("{guid}/asset"), size))?;
    // 末尾まで読んで圧縮ファイルの CRC も検査する。宣言より大きければ 1 バイトで止める。
    if std::io::copy(&mut input.take(size + 1), out)? != size {
        return Err(std::io::Error::other("size changed"));
    }
    pad(out, size)?;
    small_entry(out, &format!("{guid}/asset.meta"), meta.as_bytes())?;
    small_entry(out, &format!("{guid}/pathname"), asset_path.as_bytes())
}

fn finish_package(mut out: GzEncoder<BufWriter<File>>) -> std::io::Result<()> {
    out.write_all(&[0u8; 1024])?;
    let mut inner = out.finish()?;
    inner.flush()?;
    inner.get_ref().sync_all()
}

fn write_package(
    source: &Path,
    asset_path: &str,
    file: File,
    remaining: u64,
    stop: &dyn Fn() -> bool,
) -> Result<u64, String> {
    let input = File::open(source).map_err(|_| "ファイルを開けません".to_string())?;
    let size = input
        .metadata()
        .map_err(|_| "ファイルを開けません".to_string())?
        .len();
    if size > MAX_TAR_SIZE || size > crate::unity_import::MAX_PACKAGE_BYTES || size > remaining {
        return Err("ファイルが大きすぎるため、Unity パッケージにしません".into());
    }
    let write = || -> std::io::Result<u64> {
        let mut out = GzEncoder::new(BufWriter::new(file), Compression::default());
        write_asset(
            &mut out,
            crate::unity_handoff::Interruptible(input, stop),
            size,
            asset_path,
        )?;
        finish_package(out)?;
        Ok(size)
    };
    write().map_err(|_| "Unity パッケージを作れません".to_string())
}

/// 選択した素材だけを、展開用のファイルを作らず 1 つの Import 画面にまとめる。
pub(crate) fn wrap_zip(
    source: &Path,
    folder: &str,
    entries: &[String],
    dest: &Path,
    max_bytes: u64,
    stop: &dyn Fn() -> bool,
) -> Result<PreparedPackage, String> {
    use std::collections::{HashMap, HashSet};
    if entries.is_empty() {
        return Err("Unity に渡すファイルを選んでください".into());
    }
    let mut archive = crate::archive::Archive::open(source)?;
    let mut available = HashMap::new();
    for (index, item) in archive.complete_entries()? {
        if item.unity_loose {
            available.insert(item.path, (index, item.size));
        }
    }
    let mut selected = Vec::new();
    let mut names = HashSet::new();
    let mut total = 0;
    for path in entries {
        let &(index, size) = available
            .get(path)
            .ok_or("選んだ素材が圧縮ファイルに見つかりません。もう一度選んでください")?;
        if !names.insert(path.to_lowercase()) {
            return Err("同じ場所に入るファイルがあります。どちらか一方を選んでください".into());
        }
        if size > MAX_TAR_SIZE || size > max_bytes - total {
            return Err("素材の合計サイズが大きすぎます。選ぶファイルを減らしてください".into());
        }
        total += size;
        selected.push((path, index, size));
    }
    let root = zip_destination(folder, source);
    let failed = "Unity パッケージを作れません。圧縮ファイルの内容と空き容量を確認してください";
    std::fs::create_dir_all(dest).map_err(|_| "取り出し先のフォルダを作れません")?;
    // 別の選択で作ったパッケージを上書きしない。失敗したら一時ファイルも消える。
    let (file, temp) = tempfile::Builder::new()
        .prefix("VRCLibMan-")
        .suffix(".unitypackage")
        .tempfile_in(dest)
        .map_err(|_| failed)?
        .into_parts();
    let mut out = GzEncoder::new(BufWriter::new(file), Compression::fast());
    let indices = selected
        .iter()
        .map(|&(_, index, _)| index)
        .collect::<Vec<_>>();
    archive.visit(&indices, stop, |order, reader| {
        let (path, _, size) = selected[order];
        write_asset(&mut out, reader, size, &format!("{root}{path}"))
            .map_err(|_| failed.to_string())
    })?;
    finish_package(out).map_err(|_| failed)?;
    let path = temp.keep().map_err(|_| failed)?;
    Ok(PreparedPackage {
        name: source
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned(),
        path: crate::library_files::without_verbatim_prefix(&path)
            .display()
            .to_string(),
        size: total,
    })
}

/// 選んだ 1 ファイルを `dest` に包む。名前は `VRCLibMan-<GUID の先頭 12 桁>.unitypackage`。
/// 日本語の名前の `.unitypackage` は Unity 2022.3 が展開に失敗した（Temp/TarGZ への書き出しで
/// 「指定されたファイルが見つかりません」）ので、包んだものの名前は ASCII にする。
pub(crate) fn wrap_file(
    source: &Path,
    asset_path: &str,
    dest: &Path,
    remaining: u64,
    stop: &dyn Fn() -> bool,
) -> Result<PreparedPackage, String> {
    let filename = source
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    if file_part(&filename).is_none()
        || !is_loose_entry(asset_path)
        || !asset_path.starts_with("Assets/VRCLibMan/")
    {
        return Err("Unity に入れられないファイルです".into());
    }
    std::fs::create_dir_all(dest).map_err(|_| "取り出し先のフォルダを作れません".to_string())?;
    let dest = std::fs::canonicalize(dest)
        .map(|path| crate::library_files::without_verbatim_prefix(&path))
        .map_err(|_| "取り出し先のフォルダを作れません".to_string())?;
    let name = format!("VRCLibMan-{}.unitypackage", &guid_for(asset_path)[..12]);
    let target: PathBuf = dest.join(&name);
    if target.parent() != Some(dest.as_path()) {
        return Err("取り出し先がフォルダの外になるため、作りません".into());
    }
    let failed = "取り出し先に書き込めません";
    let (file, temp) = tempfile::NamedTempFile::new_in(&dest)
        .map_err(|_| failed)?
        .into_parts();
    let size = write_package(source, asset_path, file, remaining, stop)?;
    temp.persist(&target).map_err(|_| failed)?;
    Ok(PreparedPackage {
        name: filename,
        path: target.display().to_string(),
        size,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::GzDecoder;

    fn entries(package: &Path) -> Vec<(String, Vec<u8>)> {
        let mut bytes = Vec::new();
        GzDecoder::new(File::open(package).unwrap())
            .read_to_end(&mut bytes)
            .unwrap();
        let mut found = Vec::new();
        let mut at = 0;
        while at + 512 <= bytes.len() {
            let header = &bytes[at..at + 512];
            if header.iter().all(|byte| *byte == 0) {
                break;
            }
            let stored: u32 =
                u32::from_str_radix(std::str::from_utf8(&header[148..154]).unwrap(), 8).unwrap();
            let mut blank = header.to_vec();
            blank[148..156].copy_from_slice(b"        ");
            assert_eq!(stored, blank.iter().map(|b| u32::from(*b)).sum::<u32>());
            let name_end = header[..100].iter().position(|b| *b == 0).unwrap();
            let name = String::from_utf8(header[..name_end].to_vec()).unwrap();
            let size = u64::from_str_radix(std::str::from_utf8(&header[124..135]).unwrap(), 8)
                .unwrap() as usize;
            at += 512;
            found.push((name, bytes[at..at + size].to_vec()));
            at += size.div_ceil(512) * 512;
        }
        found
    }

    #[test]
    fn zip_materials_are_selected_and_wrapped_together_without_flattening() {
        use crate::unity_import::list_packages;
        let dir = tempfile::tempdir().unwrap();
        let library = dir.path().join("library");
        std::fs::create_dir(&library).unwrap();
        let source = library.join("瞳.zip");
        let mut zip = zip::ZipWriter::new(File::create(&source).unwrap());
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for (path, body) in [
            ("青/eye.PNG", "blue"),
            ("赤/eye.PNG", "red"),
            ("緑\\eye.png", "green"),
            ("empty.png", ""),
            ("readme.txt", "note"),
            ("setup.exe", "no"),
            ("../bad.png", "no"),
            ("/absolute.png", "no"),
            ("C:\\test.png", "no"),
            ("__MACOSX/._eye.png", "no"),
            ("._eye.png", "no"),
            ("NUL.png", "no"),
        ] {
            zip.start_file(path, options).unwrap();
            zip.write_all(body.as_bytes()).unwrap();
        }
        zip.add_symlink("link.png", "赤/eye.PNG", options).unwrap();
        zip.finish().unwrap();
        let original = std::fs::read(&source).unwrap();
        let list = list_packages(&source).unwrap();
        assert_eq!(list.kind, "looseZip");
        let paths: Vec<_> = list.packages.into_iter().map(|p| p.entry).collect();
        assert_eq!(paths, ["青/eye.PNG", "赤/eye.PNG", "緑/eye.png"]);
        let cache = dir.path().join("cache");
        let library = library.to_str().unwrap();
        let prepare = |selected: &[String]| {
            crate::unity_handoff::prepare_for_test(
                library,
                &cache,
                "アイ",
                source.to_str().unwrap(),
                selected,
            )
        };
        let packages = prepare(&paths[..2]).unwrap();
        assert_eq!(packages.len(), 1);
        assert_eq!(packages[0].size, 7);
        let package = PathBuf::from(&packages[0].path);
        // 一時ディレクトリの表記（大文字小文字やリンク先）が異なっても、実際の保存先で比較する。
        let root = cache
            .join(crate::unity_import::CACHE_DIR)
            .canonicalize()
            .unwrap();
        assert!(package.canonicalize().unwrap().starts_with(&root));
        let contents = entries(&package);
        assert_eq!(contents.len(), 6);
        for (index, (color, body)) in [("青", "blue"), ("赤", "red")].iter().enumerate() {
            let path = format!("Assets/VRCLibMan/アイ/瞳/{color}/eye.PNG");
            let guid = guid_for(&path);
            assert_eq!(
                contents[index * 3],
                (format!("{guid}/asset"), body.as_bytes().to_vec())
            );
            assert_eq!(
                contents[index * 3 + 2],
                (format!("{guid}/pathname"), path.into_bytes())
            );
        }
        let single = prepare(&paths[..1]).unwrap();
        assert_eq!(entries(Path::new(&single[0].path)), contents[..3]);
        assert_eq!(entries(&package), contents);
        assert_eq!(std::fs::read(&source).unwrap(), original);
        for bad in ["../bad.png", "readme.txt", "link.png", "missing.png"] {
            assert!(prepare(&[bad.into()]).is_err());
        }
        assert!(prepare(&[]).is_err());
        assert!(prepare(&[paths[0].clone(), paths[0].clone()]).is_err());
        assert!(wrap_zip(&source, "アイ", &paths[..2], &cache, 6, &|| false).is_err());
        assert!(wrap_zip(&source, "アイ", &paths[..2], &cache, 200, &|| true).is_err());
    }

    #[test]
    fn damaged_zip_material_does_not_leave_a_partial_package() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("images.zip");
        let mut zip = zip::ZipWriter::new(File::create(&source).unwrap());
        zip.start_file(
            "body.png",
            zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored),
        )
        .unwrap();
        zip.write_all(b"png-data").unwrap();
        zip.finish().unwrap();
        let mut bytes = std::fs::read(&source).unwrap();
        let offset = bytes
            .windows(8)
            .position(|part| part == b"png-data")
            .unwrap();
        bytes[offset] ^= 1;
        std::fs::write(&source, bytes).unwrap();
        let cache = dir.path().join("cache");
        assert!(wrap_zip(&source, "x", &["body.png".into()], &cache, 100, &|| false).is_err());
        assert_eq!(std::fs::read_dir(cache).unwrap().count(), 0);
    }

    #[test]
    fn only_files_unity_can_read_are_wrapped() {
        assert!(is_loose_name("水滴_近く_15分.mp3"));
        assert!(is_loose_name("Body.FBX"));
        assert!(!is_loose_name(".mp3"));
        assert!(!is_loose_name("track.flac"));
        assert!(!is_loose_name("pack.unitypackage"));
        assert!(!is_loose_name("setup.exe"));
    }

    #[test]
    fn the_destination_uses_the_product_name_and_stays_one_folder_deep() {
        assert_eq!(
            folder_name(Some("自然の環境音｜Ambient"), Some("1234567")),
            "自然の環境音｜Ambient"
        );
        assert_eq!(folder_name(Some(" a/b:c. "), None), "a_b_c");
        assert_eq!(folder_name(Some("  "), Some("1234567")), "1234567");
        assert_eq!(folder_name(None, Some("../x")), "その他");
        assert_eq!(
            destination("自然の環境音", "水滴_近く_15分.mp3").as_deref(),
            Some("Assets/VRCLibMan/自然の環境音/水滴_近く_15分.mp3")
        );
        assert_eq!(
            destination("..", "a.mp3").as_deref(),
            Some("Assets/VRCLibMan/その他/a.mp3")
        );
        assert_eq!(destination("x", "note.txt"), None);
        let long = format!("{}.wav", "あ".repeat(300));
        let path = destination("x", &long).unwrap();
        assert!(path.ends_with(".wav"));
        assert!(path.chars().count() < 200);
    }

    #[test]
    fn the_same_place_gets_the_same_guid() {
        let a = guid_for("Assets/VRCLibMan/x/a.mp3");
        assert_eq!(a.len(), 32);
        assert!(a.chars().all(|ch| ch.is_ascii_hexdigit()));
        assert_eq!(a, guid_for("Assets/VRCLibMan/x/a.mp3"));
        assert_ne!(a, guid_for("Assets/VRCLibMan/x/b.mp3"));
    }

    #[test]
    fn a_file_becomes_a_package_unity_can_import() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("雨.mp3");
        let body: Vec<u8> = (0..1500u32).map(|n| (n % 251) as u8).collect();
        std::fs::write(&source, &body).unwrap();
        let place = "Assets/VRCLibMan/環境音/雨.mp3";
        assert!(wrap_file(&source, place, &dir.path().join("cache"), 1500, &|| true).is_err());
        assert!(wrap_file(&source, place, &dir.path().join("cache"), 1499, &|| false).is_err());
        assert!(
            wrap_file(
                &source,
                "Assets/VRCLibMan/x/CON.mp3",
                &dir.path().join("cache"),
                1500,
                &|| false
            )
            .is_err()
        );
        assert!(destination("x", "COM1.mp3").is_none());
        assert_eq!(
            destination("a\u{2067}b", "c.mp3").unwrap(),
            "Assets/VRCLibMan/a_b/c.mp3"
        );
        assert!(!is_loose_entry("a\u{2067}b/c.mp3"));
        let prepared =
            wrap_file(&source, place, &dir.path().join("cache"), 1500, &|| false).unwrap();
        assert_eq!(prepared.name, "雨.mp3");
        assert_eq!(prepared.size, 1500);
        let guid = guid_for(place);
        assert!(
            prepared
                .path
                .ends_with(&format!("VRCLibMan-{}.unitypackage", &guid[..12]))
        );
        let found = entries(Path::new(&prepared.path));
        assert_eq!(found.len(), 3);
        assert_eq!(found[0], (format!("{guid}/asset"), body));
        assert_eq!(found[1].0, format!("{guid}/asset.meta"));
        assert!(String::from_utf8_lossy(&found[1].1).contains(&format!("guid: {guid}")));
        assert_eq!(
            found[2],
            (format!("{guid}/pathname"), place.as_bytes().to_vec())
        );
        // 途中のファイルは残さない。
        assert!(!Path::new(&format!("{}.part", prepared.path)).exists());
        // もう一度包むと置き換える。
        let again = wrap_file(&source, place, &dir.path().join("cache"), 1500, &|| false).unwrap();
        assert_eq!(again.path, prepared.path);
    }
}
