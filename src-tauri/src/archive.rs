//! ライブラリ内の圧縮ファイルを読み取り専用で開く。内部の名前を OS に渡さない。
use crate::file_browser::{self, MAX_ZIP_ENTRIES, ZipEntryView};
use sevenz_rust2::{BlockDecoder, Password};
use std::collections::{BTreeSet, HashMap, HashSet};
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
const MEMORY_KIB: usize = 256 * 1024;
const STOPPED: &str = "圧縮ファイルの読み取りを中止しました";

pub(crate) fn supported(path: &Path) -> bool {
    path.extension().and_then(|s| s.to_str()).is_some_and(|s| {
        ["zip", "7z", "rar"]
            .iter()
            .any(|ext| s.eq_ignore_ascii_case(ext))
    })
}

pub(crate) enum Archive {
    Zip(zip::ZipArchive<file_browser::ZipInput>),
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
                    MEMORY_KIB,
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
                limits.max_memory = (MEMORY_KIB * 1024) as u64;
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
        let (entries, truncated) = self.read_entries()?;
        let mut paths = HashSet::new();
        if entries
            .iter()
            .any(|(_, e)| !e.dir && !paths.insert(&e.path))
        {
            return Err("圧縮ファイル内に同じ名前の項目があり、区別できません".into());
        }
        Ok((entries, truncated))
    }

    pub(crate) fn complete_entries(&mut self) -> Result<Vec<(usize, ZipEntryView)>, String> {
        let (entries, truncated) = self.entries()?;
        if truncated {
            return Err("圧縮ファイルの一覧を最後まで確認できないため、取り出せません".into());
        }
        Ok(entries)
    }

    fn read_entries(&mut self) -> Result<Listing, String> {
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
        stop: &dyn Fn() -> bool,
        mut consume: impl FnMut(usize, &mut dyn Read) -> Result<(), String>,
    ) -> Result<(), String> {
        if stop() {
            return Err(STOPPED.into());
        }
        // ソリッド書庫では選択外の項目も自分で読み切る。ライブラリ内部の
        // スキップに任せると、前の大きな項目を復号している間に中断できない。
        let mut read_member = |order: Option<usize>, reader: &mut dyn Read| -> Result<(), String> {
            let cancelled = std::cell::Cell::new(false);
            let check = || {
                cancelled.set(cancelled.get() || stop());
                cancelled.get()
            };
            let mut reader = crate::unity_handoff::Interruptible(reader, &check);
            let result = order
                .map_or(Ok(()), |order| consume(order, &mut reader))
                .and_then(|_| {
                    io::copy(&mut reader, &mut io::sink())
                        .map(|_| ())
                        .map_err(|_| FAILED.to_owned())
                });
            if check() { Err(STOPPED.into()) } else { result }
        };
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
                    if stop() {
                        return Err(STOPPED.into());
                    }
                    let mut entry = zip.by_index(index).map_err(|_| FAILED)?;
                    // ZIP の展開量は呼び出し側が宣言サイズ + 1 で制限する。
                    consume(
                        order,
                        &mut crate::unity_handoff::Interruptible(&mut entry, stop),
                    )?;
                }
            }
            Self::Seven(info, file) => {
                let mut blocks = BTreeSet::new();
                for (order, &index) in indices.iter().enumerate() {
                    if let Some(block) = info.stream_map.file_block_index[index] {
                        blocks.insert(block);
                    } else {
                        read_member(Some(order), &mut io::empty())?;
                        selected.remove(&index);
                    }
                }
                for block in blocks {
                    if stop() {
                        return Err(STOPPED.into());
                    }
                    let mut index = info.stream_map.block_first_file_index[block];
                    let mut failure = None;
                    BlockDecoder::new_with_memory_limit(
                        1,
                        MEMORY_KIB,
                        block,
                        info,
                        &Password::empty(),
                        file,
                    )
                    .for_each_entries(&mut |_, reader| {
                        if let Err(err) = read_member(selected.remove(&index), reader) {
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
                let mut ordered: BTreeSet<usize> = selected.keys().copied().collect();
                if rar.is_solid()
                    && let Some(&last) = ordered.last()
                {
                    ordered.extend((0..last).filter(|&i| rar.entries()[i].is_file()));
                }
                for index in ordered {
                    if stop() {
                        return Err(STOPPED.into());
                    }
                    // RAR は Write に出力する。パイプでつなぎ、ファイル全体をメモリやディスクに置かない。
                    let archive = &mut *rar;
                    std::thread::scope(|scope| -> Result<(), String> {
                        let (mut reader, mut writer) = io::pipe().map_err(|_| FAILED)?;
                        let worker = std::thread::Builder::new()
                            .spawn_scoped(scope, move || archive.extract(index, &mut writer))
                            .map_err(|_| FAILED)?;
                        let result = read_member(selected.get(&index).copied(), &mut reader);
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
    fn confirmation_gate_is_identical_for_direct_zip_seven_and_rar() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let name = "check.unitypackage";
        let body = unity_index::tests::package(&[(
            unity_index::tests::guid(1),
            "Assets/Check.cs",
            Some(b"class C { void M(){Process/*comment*/.Start(x);} }"),
        )]);
        std::fs::write(root.join(name), &body).unwrap();
        let mut writer =
            zip::ZipWriter::new(std::fs::File::create(root.join("check.zip")).unwrap());
        writer
            .start_file(name, zip::write::SimpleFileOptions::default())
            .unwrap();
        writer.write_all(&body).unwrap();
        writer.finish().unwrap();
        rar(&root.join("check.rar"), &[(name, &body)]);
        seven(&root.join("check.7z"), &[(name, &body)]);
        for source in [name, "check.zip", "check.7z", "check.rar"] {
            let entries = if source == name {
                vec![]
            } else {
                vec![name.to_owned()]
            };
            let result = crate::unity_handoff::prepare_for_test(
                root.to_str().unwrap(),
                &root.join("cache"),
                "",
                root.join(source).to_str().unwrap(),
                &entries,
            );
            assert!(
                result.is_err_and(|s| s.contains("パッケージに確認が必要")),
                "{source}"
            );
        }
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
                &|| false,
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
                    &|| false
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
            let output =
                unity_import::extract_packages(&path, &selected, &cache.join(name), 1 << 20)
                    .unwrap();
            assert_eq!(std::fs::read(&output[0].path).unwrap(), b);
            assert_eq!(std::fs::read(&output[1].path).unwrap(), a);
            let checked = crate::unity_handoff::prepare_for_test(
                library,
                &cache,
                "衣装",
                path.to_str().unwrap(),
                &selected,
            )
            .unwrap();
            assert_eq!(std::fs::read(&checked[0].path).unwrap(), b);
            assert_eq!(std::fs::read(&checked[1].path).unwrap(), a);
        }
    }

    #[test]
    fn long_names_keep_their_identity_and_normalized_collisions_are_rejected() {
        let dir = tempfile::tempdir().unwrap();
        for (name, write) in [
            ("a.7z", seven as fn(&Path, &[(&str, &[u8])])),
            ("a.rar", rar),
        ] {
            let path = dir.path().join(name);
            let prefix = "日本語".repeat(150);
            let first = format!("{prefix}一.unitypackage");
            let second = format!("{prefix}二.unitypackage");
            write(&path, &[(&first, b"one"), (&second, b"two")]);
            let list = unity_import::list_packages(&path).unwrap();
            assert_eq!(list.packages.len(), 2);
            assert_eq!(list.packages[0].name, list.packages[1].name);
            assert_eq!(list.packages[1].entry, second);
            let dest = dir.path().join(format!("out-{name}"));
            let chosen = unity_import::extract_packages(&path, &[second], &dest, 10).unwrap();
            assert_eq!(std::fs::read(&chosen[0].path).unwrap(), b"two");
            write(
                &path,
                &[("a.unitypackage", b"one"), ("./a.unitypackage", b"two")],
            );
            assert!(unity_import::list_packages(&path).is_err());
            assert!(
                unity_import::extract_packages(&path, &["a.unitypackage".into()], &dest, 10)
                    .is_err()
            );
        }
    }

    #[test]
    fn cancellation_and_partial_index_are_distinct_from_corruption() {
        let dir = tempfile::tempdir().unwrap();
        let data = unity_index::tests::package(&[(
            unity_index::tests::guid(7),
            "Assets/file.fbx",
            Some(b"x"),
        )]);
        for (name, write) in [
            ("a.7z", seven as fn(&Path, &[(&str, &[u8])])),
            ("a.rar", rar),
        ] {
            let path = dir.path().join(name);
            write(
                &path,
                &[("a.unitypackage", &data), ("b.unitypackage", &data)],
            );
            let limits = unity_index::Limits {
                zip_packages: 1,
                ..unity_index::Limits::DEFAULT
            };
            let found = unity_index::read_source_limited(&path, &limits, &|| false)
                .unwrap()
                .unwrap();
            assert_eq!(found.len(), 1);
            assert!(!found[0].index.as_ref().unwrap().complete);
            assert!(unity_index::read_source(&path, &|| true).is_none());

            let big = vec![1_u8; 256 * 1024];
            write(&path, &[("a.bin", &big), ("b.unitypackage", &big)]);
            let checks = std::cell::Cell::new(0);
            let stop = || {
                checks.set(checks.get() + 1);
                checks.get() >= 6
            };
            let mut consumed = false;
            let result = Archive::open(&path).unwrap().visit(&[1], &stop, |_, _| {
                consumed = true;
                Ok(())
            });
            assert_eq!(result.unwrap_err(), STOPPED);
            if name.ends_with(".7z") {
                assert!(!consumed, "前の項目をスキップ中に中止");
            }
        }
    }

    #[test]
    fn invalid_seven_block_does_not_publish_a_selected_package() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bad.7z");
        seven(&path, &[("a.unitypackage", b"hello"), ("b.bin", b"world")]);
        let mut bytes = std::fs::read(&path).unwrap();
        bytes[32] ^= 0x55;
        std::fs::write(&path, bytes).unwrap();
        assert_eq!(
            unity_import::list_packages(&path).unwrap().packages.len(),
            1
        );
        let dest = dir.path().join("cache");
        assert!(
            unity_import::extract_packages(&path, &["a.unitypackage".into()], &dest, 100).is_err()
        );
        assert_eq!(std::fs::read_dir(dest).unwrap().count(), 0);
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
