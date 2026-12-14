//! ライブラリ内の圧縮ファイルを読み取り専用で開く。内部の名前を OS に渡さない。
use crate::file_browser::{self, MAX_ZIP_ENTRIES, ZipEntryView};
use sevenz_rust2::{BlockDecoder, Password};
use std::collections::{BTreeSet, HashMap};
use std::fs::File;
use std::io::{self, BufReader, Read};
use std::path::Path;

type Input = BufReader<File>;
const ENCRYPTED: &str = "パスワード付きの圧縮ファイルには対応していません";
const MULTI: &str = "分割された圧縮ファイルには対応していません";
const TOO_LARGE: &str = "圧縮ファイルの項目数か展開サイズが上限を超えています";
const FAILED: &str = "圧縮ファイルを読めません。壊れているか、未対応の形式です";
// ソリッド圧縮では選んだ素材より前のデータも復号するため、全体を制限する。
const MAX_SOLID_BYTES: u64 = 16 << 30;

pub(crate) fn supported(path: &Path) -> bool {
    path.extension().and_then(|s| s.to_str()).is_some_and(|s| {
        ["zip", "7z", "rar"]
            .iter()
            .any(|ext| s.eq_ignore_ascii_case(ext))
    })
}

pub(crate) enum Archive {
    Zip(zip::ZipArchive<Input>),
    Seven(sevenz_rust2::Archive, Input),
    Rar(rar_reader::Archive<Input>),
}

fn seven_error(err: sevenz_rust2::Error) -> String {
    use sevenz_rust2::Error::*;
    match err {
        PasswordRequired | MaybeBadPassword(_) => ENCRYPTED,
        MaxMemLimited { .. } | EntryLimitExceeded { .. } | TotalSizeLimitExceeded { .. } => {
            TOO_LARGE
        }
        _ => "7z を読めません。破損、暗号化、または未対応の圧縮方式の可能性があります",
    }
    .into()
}

fn rar_error(err: rar_reader::Error) -> String {
    use rar_reader::{Error, Unsupported};
    match err {
        Error::MissingVolume(_) | Error::WrongVolume { .. } | Error::NotFirstVolume => MULTI,
        Error::Unsupported(Unsupported::EncryptedData | Unsupported::EncryptedHeaders) => ENCRYPTED,
        Error::Limit(_) => TOO_LARGE,
        _ => "RAR を読めません。壊れているか、未対応の圧縮方式です",
    }
    .into()
}

type Listing = (Vec<(usize, ZipEntryView)>, bool);

impl Archive {
    pub(crate) fn open(path: &Path) -> Result<Self, String> {
        let input = || {
            File::open(path)
                .map(BufReader::new)
                .map_err(|_| "圧縮ファイルを開けません")
        };
        match path
            .extension()
            .unwrap_or_default()
            .to_ascii_lowercase()
            .to_str()
        {
            Some("zip") => file_browser::open_zip(path).map(Self::Zip),
            Some("7z") => {
                let mut file = input()?;
                let info = sevenz_rust2::Archive::read_with_memory_limit(
                    &mut file,
                    &Password::empty(),
                    256 * 1024,
                )
                .map_err(seven_error)?;
                if info.files.len() > MAX_ZIP_ENTRIES {
                    return Err(TOO_LARGE.into());
                }
                if (0..info.files.len()).any(|i| info.is_file_encrypted(i)) {
                    return Err(ENCRYPTED.into());
                }
                Ok(Self::Seven(info, file))
            }
            Some("rar") => {
                let mut limits = rar_reader::Limits::default();
                limits.max_entries = MAX_ZIP_ENTRIES as u32;
                limits.max_total_size = MAX_SOLID_BYTES;
                limits.sfx_search = 0;
                let rar = rar_reader::Archive::with_limits(input()?, limits).map_err(rar_error)?;
                if rar.is_multi_volume() {
                    return Err(MULTI.into());
                }
                if rar.entries().iter().any(|e| e.encrypted) {
                    return Err(ENCRYPTED.into());
                }
                Ok(Self::Rar(rar))
            }
            _ => Err("ZIP・7z・RAR のいずれかを選んでください".into()),
        }
    }

    pub(crate) fn entries(&mut self) -> Result<Listing, String> {
        let mut entries = Vec::new();
        let mut bytes = 0;
        let mut has_package = false;
        let mut add = |index, name: &str, dir: bool, size: u64, skip: bool| -> Result<(), String> {
            if size > MAX_SOLID_BYTES - bytes {
                return Err(TOO_LARGE.into());
            }
            bytes += size;
            if skip || name.starts_with(['/', '\\']) {
                return Ok(());
            }
            let path = file_browser::clean_zip_path(name);
            if path.is_empty()
                || path
                    .split('/')
                    .any(|p| p == ".." || p.contains(':') || p.chars().any(char::is_control))
            {
                return Ok(());
            }
            has_package |= !dir && path.to_ascii_lowercase().ends_with(".unitypackage");
            let path = file_browser::display_zip_path(path);
            let unity_loose = !dir && size != 0 && crate::unity_wrap::is_loose_entry(&path);
            entries.push((
                index,
                ZipEntryView {
                    path,
                    dir,
                    size,
                    unity_loose,
                },
            ));
            Ok(())
        };
        match self {
            Self::Zip(zip) => return Ok(file_browser::zip_entries(zip)),
            Self::Seven(info, _) => {
                for (i, e) in info.files.iter().enumerate() {
                    let attrs = e.windows_attributes;
                    let link = attrs & 0x400 != 0 || (attrs >> 16) & 0xf000 == 0xa000;
                    add(i, &e.name, e.is_directory, e.size, link || e.is_anti_item)?;
                }
            }
            Self::Rar(rar) => {
                for (i, e) in rar.entries().iter().enumerate() {
                    add(i, &e.name, e.is_dir(), e.size, !e.is_file() && !e.is_dir())?;
                }
            }
        }
        if has_package {
            for (_, entry) in &mut entries {
                entry.unity_loose = false;
            }
        }
        Ok((entries, false))
    }

    /// 選択番号に対応するストリームを渡す。ソリッド圧縮でもブロックごとに 1 回だけ読む。
    pub(crate) fn visit(
        &mut self,
        indices: &[usize],
        mut consume: impl FnMut(usize, &mut dyn Read) -> Result<(), String>,
    ) -> Result<(), String> {
        let mut selected: HashMap<usize, usize> = indices
            .iter()
            .copied()
            .enumerate()
            .map(|(order, index)| (index, order))
            .collect();
        if selected.len() != indices.len() {
            return Err("同じファイルが複数回選ばれています".into());
        }
        match self {
            Self::Zip(zip) => {
                for (order, &index) in indices.iter().enumerate() {
                    let mut entry = zip.by_index(index).map_err(|_| FAILED)?;
                    consume(order, &mut entry)?;
                }
            }
            Self::Seven(info, file) => {
                let mut blocks = BTreeSet::new();
                for (order, &index) in indices.iter().enumerate() {
                    if let Some(block) = info.stream_map.file_block_index[index] {
                        blocks.insert(block);
                    } else {
                        consume(order, &mut io::empty())?;
                        selected.remove(&index);
                    }
                }
                for block in blocks {
                    let mut index = info.stream_map.block_first_file_index[block];
                    let mut failure = None;
                    BlockDecoder::new(1, block, info, &Password::empty(), file)
                        .for_each_entries(&mut |_, reader| {
                            if let Some(order) = selected.remove(&index)
                                && let Err(err) = consume(order, reader)
                            {
                                failure = Some(err);
                                return Ok(false);
                            }
                            index += 1;
                            Ok(true)
                        })
                        .map_err(seven_error)?;
                    if let Some(err) = failure {
                        return Err(err);
                    }
                }
                if !selected.is_empty() {
                    return Err(FAILED.into());
                }
            }
            Self::Rar(rar) => {
                let mut ordered = selected.into_iter().collect::<Vec<_>>();
                ordered.sort_unstable();
                for (index, order) in ordered {
                    // RAR は Write に出力する。パイプでつなぎ、ファイル全体をメモリやディスクに置かない。
                    let archive = &mut *rar;
                    std::thread::scope(|scope| -> Result<(), String> {
                        let (mut reader, mut writer) = io::pipe().map_err(|_| FAILED)?;
                        let worker = std::thread::Builder::new()
                            .spawn_scoped(scope, move || archive.extract(index, &mut writer))
                            .map_err(|_| FAILED)?;
                        let result = consume(order, &mut reader);
                        drop(reader);
                        let extracted = worker.join().map_err(|_| FAILED)?;
                        result?;
                        extracted.map_err(rar_error)?;
                        Ok(())
                    })?;
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{unity_import, unity_index, unity_wrap};
    use sevenz_rust2::{ArchiveEntry, ArchiveWriter, SourceReader};

    // 小さな無圧縮 RAR4 を作る。テストのために外部コマンドや実際の商品は使わない。
    fn rar(path: &Path, files: &[(&str, &[u8])]) {
        fn crc(bytes: &[u8]) -> u32 {
            let mut crc = flate2::Crc::new();
            crc.update(bytes);
            crc.sum()
        }
        fn header(out: &mut Vec<u8>, bytes: &[u8]) {
            out.extend_from_slice(&(crc(bytes) as u16).to_le_bytes());
            out.extend_from_slice(bytes);
        }
        let mut out = b"Rar!\x1a\x07\x00".to_vec();
        header(&mut out, &[0x73, 0, 0, 13, 0, 0, 0, 0, 0, 0, 0]);
        for &(name, data) in files {
            let mut h = vec![0x74, 0, 0x80];
            h.extend_from_slice(&(32 + name.len() as u16).to_le_bytes());
            for _ in 0..2 {
                h.extend_from_slice(&(data.len() as u32).to_le_bytes());
            }
            h.push(2);
            h.extend_from_slice(&crc(data).to_le_bytes());
            h.extend_from_slice(&[0, 0, 0, 0, 29, 0x30]);
            h.extend_from_slice(&(name.len() as u16).to_le_bytes());
            h.extend_from_slice(&[32, 0, 0, 0]);
            h.extend_from_slice(name.as_bytes());
            header(&mut out, &h);
            out.extend_from_slice(data);
        }
        header(&mut out, &[0x7b, 0, 0x40, 7, 0]);
        std::fs::write(path, out).unwrap();
    }

    fn seven(path: &Path, files: &[(&str, &[u8])]) {
        let mut writer = ArchiveWriter::create(path).unwrap();
        writer
            .push_archive_entries(
                files
                    .iter()
                    .map(|(name, _)| ArchiveEntry::new_file(name))
                    .collect(),
                files
                    .iter()
                    .map(|(_, data)| SourceReader::new(*data))
                    .collect(),
            )
            .unwrap();
        writer.finish().unwrap();
    }

    #[test]
    fn materials_and_packages_work_in_both_formats() {
        let dir = tempfile::tempdir().unwrap();
        let library = dir.path().to_str().unwrap();
        let cache = dir.path().join("cache");
        let a = unity_index::tests::package(&[(
            unity_index::tests::guid(1),
            "Assets/a.obj",
            Some(b"mesh"),
        )]);
        let b = unity_index::tests::package(&[(
            unity_index::tests::guid(2),
            "Assets/b.hdr",
            Some(b"sky"),
        )]);
        let movie = vec![0x45; 160_000];
        for (name, write) in [
            ("pack.7Z", seven as fn(&Path, &[(&str, &[u8])])),
            ("pack.RaR", rar),
        ] {
            let path = dir.path().join(name);
            write(
                &path,
                &[
                    ("mesh.obj", b"v 0 0 0"),
                    ("light.EXR", b"exr"),
                    ("sky.hdr", b"hdr"),
                    ("sub/demo.MP4", &movie),
                    ("../bad.png", b"bad"),
                    ("skip.exe", b"exe"),
                ],
            );
            let listing = file_browser::list_zip(path.to_str().unwrap(), library, "").unwrap();
            assert_eq!(listing.entries.iter().filter(|e| e.unity_loose).count(), 4);
            let list = unity_import::list_packages(&path).unwrap();
            assert_eq!(list.kind, "looseZip");
            assert_eq!(unity_index::loose_files(&path).unwrap().len(), 4);
            let wrapped = unity_wrap::wrap_zip(
                &path,
                "product",
                &["sub/demo.MP4".into(), "mesh.obj".into()],
                &cache,
                200_000,
                |_, _, _| {},
            )
            .unwrap();
            assert_eq!(wrapped.size, 160_007);
            let found = unity_index::read_source(Path::new(&wrapped.path), &|| false)
                .unwrap()
                .unwrap();
            assert_eq!(found[0].index.as_ref().unwrap().assets.len(), 2);
            assert!(
                unity_wrap::wrap_zip(
                    &path,
                    "product",
                    &["../bad.png".into()],
                    &cache,
                    100,
                    |_, _, _| {}
                )
                .is_err()
            );
            write(
                &path,
                &[
                    ("a/p.unitypackage", &a),
                    ("cover.png", b"img"),
                    ("b/p.unitypackage", &b),
                ],
            );
            let list = unity_import::list_packages(&path).unwrap();
            assert_eq!(list.kind, "zip");
            assert_eq!(list.packages.len(), 2);
            let found = unity_index::read_source(&path, &|| false).unwrap().unwrap();
            assert_eq!(found[1].index.as_ref().unwrap().assets[0].ext, "hdr");
            let selected = vec!["b/p.unitypackage".into(), "a/p.unitypackage".into()];
            let output = unity_import::extract_packages(&path, &selected, &cache, 1 << 20).unwrap();
            assert_eq!(std::fs::read(&output[0].path).unwrap(), b);
            assert_eq!(std::fs::read(&output[1].path).unwrap(), a);
        }
    }

    #[test]
    fn failed_rar_checksum_never_publishes_extracted_data() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bad.rar");
        rar(&path, &[("p.unitypackage", b"package")]);
        let mut bytes = std::fs::read(&path).unwrap();
        let pos = bytes.len() - 8;
        bytes[pos] ^= 1;
        std::fs::write(&path, bytes).unwrap();
        let dest = dir.path().join("cache");
        assert!(
            unity_import::extract_packages(&path, &["p.unitypackage".into()], &dest, 100).is_err()
        );
        assert_eq!(std::fs::read_dir(dest).unwrap().count(), 0);
    }
}
