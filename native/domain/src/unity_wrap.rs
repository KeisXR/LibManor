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

pub use crate::archive::{
    destination, folder_name, guid_for, is_loose_entry, is_loose_name, zip_destination,
};

/// tar の大きさの欄（8 進 11 桁）に入る上限。
const MAX_TAR_SIZE: u64 = 0o77_777_777_777;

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
            crate::archive::reader::Interruptible(input, stop),
            size,
            asset_path,
        )?;
        finish_package(out)?;
        Ok(size)
    };
    write().map_err(|_| "Unity パッケージを作れません".to_string())
}

/// 選択した素材だけを、展開用のファイルを作らず 1 つの Import 画面にまとめる。
pub fn wrap_zip(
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
    let failed = "Unity パッケージを作れません。圧縮ファイルの内容と空き容量を確かめてください";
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
pub fn wrap_file(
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
    if !crate::archive::can_wrap_file(&filename, asset_path) {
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
