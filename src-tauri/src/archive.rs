//! The shared archive reader is also used by the file tab and Unity handoff.
pub(crate) use libmanor_domain::archive::{Archive, supported};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{file_browser, unity_import, unity_index, unity_wrap};
    use libmanor_domain::archive::reader::STOPPED;
    use sevenz_rust2::{ArchiveEntry, ArchiveWriter, SourceReader};
    use std::path::Path;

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
