//! Read-only file tab operations shared with Unity package preparation.
pub(crate) use libmanor_domain::file_browser::*;

#[cfg(test)]
use libmanor_domain::archive::reader::decode_zip_name;
#[cfg(test)]
use std::{
    collections::HashMap,
    fs::File,
    path::{Path, PathBuf},
};
#[cfg(test)]
fn display(path: &Path) -> String {
    path.display().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library_files::resolved_temp_dir;
    use libmanor_domain::archive::{
        MAX_ZIP_NAME_CHARS, clean_zip_path, validate_zip_directory as zip_directory_ok,
    };
    use std::io::Write;

    fn temp_root(name: &str) -> PathBuf {
        let root = resolved_temp_dir().join(format!(
            "vrclibman-files-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    fn snapshot(root: &Path) -> Vec<(String, u64)> {
        let mut seen = Vec::new();
        for entry in walkdir::WalkDir::new(root).follow_links(false) {
            let entry = entry.unwrap();
            let meta = std::fs::symlink_metadata(entry.path()).unwrap();
            seen.push((entry.path().display().to_string(), meta.len()));
        }
        seen.sort();
        seen
    }

    #[test]
    fn empty_input_opens_the_library_and_lists_folders_first() {
        let root = temp_root("library");
        std::fs::create_dir(root.join("b-folder")).unwrap();
        std::fs::create_dir(root.join("A-folder")).unwrap();
        std::fs::write(root.join("a.unitypackage"), b"dummy").unwrap();
        std::fs::write(root.join("C.zip"), b"").unwrap();
        let before = snapshot(&root);

        let listing = list_directory("", &root.display().to_string(), "").unwrap();
        assert_eq!(listing.path, root.display().to_string());
        assert!(listing.inside_library);
        assert_eq!(listing.library.as_deref(), Some(listing.path.as_str()));
        assert_eq!(listing.remote, None);
        let names: Vec<_> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["A-folder", "b-folder", "a.unitypackage", "C.zip"]);
        assert_eq!(listing.entries[2].size, Some(5));
        assert_eq!(listing.entries[0].size, None);
        assert!(!listing.truncated);
        assert_eq!(snapshot(&root), before, "listing must not change anything");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn typed_paths_are_checked_before_the_disk() {
        assert_eq!(requested_path("", "").unwrap_err(), NO_LIBRARY);
        assert_eq!(requested_path("   ", "").unwrap_err(), NO_LIBRARY);
        assert_eq!(
            requested_path("relative/folder", "").unwrap_err(),
            NOT_ABSOLUTE
        );
        let root = temp_root("dots");
        let dotted = format!("{}{}..", root.display(), std::path::MAIN_SEPARATOR);
        assert_eq!(requested_path(&dotted, "").unwrap_err(), PARENT_PART);
        let quoted = format!("  \"{}\"  ", root.display());
        assert_eq!(requested_path(&quoted, "").unwrap(), root);
        assert_eq!(
            list_directory(&root.join("missing").display().to_string(), "", "").unwrap_err(),
            NOT_FOUND
        );
        std::fs::write(root.join("file.txt"), b"x").unwrap();
        assert!(list_directory(&root.join("file.txt").display().to_string(), "", "").is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn folders_outside_the_library_are_listed_read_only() {
        let library = temp_root("inside");
        let other = temp_root("outside");
        std::fs::create_dir(other.join("sub")).unwrap();
        let listing = list_directory(
            &other.display().to_string(),
            &library.display().to_string(),
            &other.display().to_string(),
        )
        .unwrap();
        assert!(!listing.inside_library);
        assert_eq!(
            listing.remote.as_deref(),
            Some(other.display().to_string().as_str())
        );
        assert_eq!(
            listing.parent,
            other.parent().map(|p| p.display().to_string())
        );
        let missing_library =
            list_directory(&other.display().to_string(), "/no/such/library", "").unwrap();
        assert_eq!(missing_library.library, None);
        assert!(!missing_library.inside_library);
        std::fs::remove_dir_all(library).unwrap();
        std::fs::remove_dir_all(other).unwrap();
    }

    fn entry(name: &str, kind: EntryKind) -> DirEntryView {
        DirEntryView {
            name: name.into(),
            kind,
            size: None,
            #[cfg(feature = "uno-host")]
            stamp: None,
            unity_product: None,
            label: None,
        }
    }

    fn fake_listing(
        path: &Path,
        library: &Path,
        remote: Option<&Path>,
        entries: Vec<DirEntryView>,
    ) -> DirListing {
        DirListing {
            path: display(path),
            parent: path.parent().map(display),
            library: Some(display(library)),
            remote: remote.map(display),
            inside_library: path.starts_with(library),
            entries,
            truncated: false,
            label: None,
        }
    }

    fn label(title: &str, adult: bool) -> EntryLabel {
        EntryLabel {
            title: title.into(),
            adult,
            booth_id: None,
        }
    }

    fn labelled(booth_id: &str, title: &str, adult: bool) -> EntryLabel {
        EntryLabel {
            title: title.into(),
            adult,
            booth_id: Some(booth_id.into()),
        }
    }

    #[test]
    fn unity_shortcuts_require_one_registered_product_even_in_its_own_folder() {
        let root = std::env::temp_dir().join("lib-shortcuts");
        let folder = root.join("9000001");
        let mut listing = fake_listing(
            &folder,
            &root,
            None,
            vec![
                entry("body.unitypackage", EntryKind::File),
                entry("body.zip", EntryKind::File),
                entry("same.zip", EntryKind::File),
                entry("other.zip", EntryKind::Link),
                entry("tool.exe", EntryKind::File),
            ],
        );
        let mut linked = [
            "body.unitypackage",
            "body.unitypackage",
            "body.zip",
            "other.zip",
            "tool.exe",
        ]
        .map(|name| (display(&folder.join(name)), "9000001".to_string()))
        .to_vec();
        linked.push((display(&folder.join("body.zip")), "9000002".into()));
        linked.push((display(&root.join("same.zip")), "9000001".into()));
        let titles = HashMap::from([("9000001".to_owned(), label("本体", false))]);
        apply_labels(&mut listing, &linked, &titles);
        assert_eq!(listing.entries[0].unity_product.as_deref(), Some("9000001"));
        assert!(listing.entries[0].label.is_none());
        assert!(
            listing.entries[1..]
                .iter()
                .all(|e| e.unity_product.is_none())
        );
        listing.inside_library = false;
        apply_labels(&mut listing, &linked, &titles);
        assert!(listing.entries.iter().all(|e| e.unity_product.is_none()));
    }

    // Dummy IDs and titles only.
    #[test]
    fn product_folders_get_a_label_without_renaming_anything() {
        let library = std::env::temp_dir().join("lib-labels");
        let remote = std::env::temp_dir().join("nas-labels");
        let mut listing = fake_listing(
            &library,
            &library,
            Some(&remote),
            vec![
                entry("9000001", EntryKind::Dir),
                entry("9000002", EntryKind::Dir),
                entry("9000003", EntryKind::Dir),
                entry("_misc", EntryKind::Dir),
                entry("9000001", EntryKind::Link),
                entry("loose.zip", EntryKind::File),
            ],
        );
        let linked = vec![(display(&library.join("loose.zip")), "9000003".to_string())];
        assert_eq!(
            label_ids(&listing, &linked),
            ["9000001", "9000002", "9000003"]
        );
        let titles = HashMap::from([
            ("9000001".to_string(), label("架空の服", false)),
            ("9000003".to_string(), label("架空の髪", true)),
        ]);
        apply_labels(&mut listing, &linked, &titles);
        let names: Vec<_> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(
            names,
            [
                "9000001",
                "9000002",
                "9000003",
                "_misc",
                "9000001",
                "loose.zip"
            ]
        );
        assert_eq!(
            listing.entries[0].label,
            Some(labelled("9000001", "架空の服", false))
        );
        assert_eq!(
            listing.entries[1].label, None,
            "unknown IDs keep the plain name"
        );
        assert_eq!(
            listing.entries[2].label,
            Some(labelled("9000003", "架空の髪", true))
        );
        assert_eq!(listing.entries[3].label, None);
        assert_eq!(listing.entries[4].label, None, "links are never labelled");
        assert_eq!(
            listing.entries[5].label,
            Some(labelled("9000003", "架空の髪", true))
        );
        assert_eq!(listing.label, None, "the library root itself has no label");

        let mut inside = fake_listing(
            &library.join("9000001"),
            &library,
            None,
            vec![
                entry("pack.zip", EntryKind::File),
                entry("other.zip", EntryKind::File),
            ],
        );
        let linked = vec![
            (
                display(&library.join("9000001").join("pack.zip")),
                "9000001".to_string(),
            ),
            (
                display(&library.join("9000001").join("other.zip")),
                "9000003".to_string(),
            ),
        ];
        apply_labels(&mut inside, &linked, &titles);
        assert_eq!(inside.label, Some(labelled("9000001", "架空の服", false)));
        assert_eq!(
            inside.entries[0].label, None,
            "the folder already names this product"
        );
        assert_eq!(
            inside.entries[1].label,
            Some(labelled("9000003", "架空の髪", true))
        );

        let mut on_remote = fake_listing(
            &remote,
            &library,
            Some(&remote),
            vec![entry("9000001", EntryKind::Dir)],
        );
        apply_labels(&mut on_remote, &[], &titles);
        assert_eq!(
            on_remote.entries[0].label,
            Some(labelled("9000001", "架空の服", false))
        );
    }

    #[test]
    fn numbered_folders_outside_the_roots_are_not_read_as_products() {
        let library = std::env::temp_dir().join("lib-labels");
        let elsewhere = std::env::temp_dir().join("photos-2024");
        let mut listing = fake_listing(
            &elsewhere,
            &library,
            None,
            vec![entry("9000001", EntryKind::Dir)],
        );
        assert!(label_ids(&listing, &[]).is_empty());
        let titles = HashMap::from([("9000001".to_string(), label("架空の服", false))]);
        apply_labels(&mut listing, &[], &titles);
        assert_eq!(listing.entries[0].label, None);
    }

    #[test]
    fn labels_are_left_out_of_the_json_when_missing() {
        let json = serde_json::to_value(entry("9000001", EntryKind::Dir)).unwrap();
        assert!(json.get("label").is_none());
        let mut labelled = entry("9000001", EntryKind::Dir);
        labelled.label = Some(label("架空の服", true));
        let json = serde_json::to_value(labelled).unwrap();
        assert_eq!(json["label"]["title"], "架空の服");
        assert_eq!(json["label"]["adult"], true);
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_are_shown_but_not_followed() {
        let root = temp_root("links");
        let target = temp_root("link-target");
        std::fs::write(target.join("secret.txt"), b"x").unwrap();
        std::os::unix::fs::symlink(&target, root.join("link")).unwrap();
        let listing = list_directory(&root.display().to_string(), "", "").unwrap();
        assert_eq!(
            listing.entries,
            vec![DirEntryView {
                name: "link".into(),
                kind: EntryKind::Link,
                size: None,
                #[cfg(feature = "uno-host")]
                stamp: None,
                unity_product: None,
                label: None
            }]
        );
        std::fs::remove_dir_all(root).unwrap();
        std::fs::remove_dir_all(target).unwrap();
    }

    fn write_zip(path: &Path, names: &[(&[u8], bool, &[u8])]) {
        // A stored zip written by hand so the test controls the UTF-8 flag and raw name bytes.
        let mut out = Vec::new();
        let mut central = Vec::new();
        for (name, utf8, body) in names {
            let offset = out.len() as u32;
            let flags: u16 = if *utf8 { 1 << 11 } else { 0 };
            let crc = crc32(body);
            let local = |buf: &mut Vec<u8>| {
                buf.extend_from_slice(&flags.to_le_bytes());
                buf.extend_from_slice(&0u16.to_le_bytes()); // stored
                buf.extend_from_slice(&0u32.to_le_bytes()); // time/date
                buf.extend_from_slice(&crc.to_le_bytes());
                buf.extend_from_slice(&(body.len() as u32).to_le_bytes());
                buf.extend_from_slice(&(body.len() as u32).to_le_bytes());
                buf.extend_from_slice(&(name.len() as u16).to_le_bytes());
                buf.extend_from_slice(&0u16.to_le_bytes());
            };
            out.extend_from_slice(&0x04034b50u32.to_le_bytes());
            out.extend_from_slice(&20u16.to_le_bytes());
            local(&mut out);
            out.extend_from_slice(name);
            out.extend_from_slice(body);
            central.extend_from_slice(&0x02014b50u32.to_le_bytes());
            central.extend_from_slice(&20u16.to_le_bytes());
            central.extend_from_slice(&20u16.to_le_bytes());
            local(&mut central);
            central.extend_from_slice(&0u16.to_le_bytes()); // comment
            central.extend_from_slice(&0u16.to_le_bytes()); // disk
            central.extend_from_slice(&0u16.to_le_bytes()); // internal attrs
            central.extend_from_slice(&0u32.to_le_bytes()); // external attrs
            central.extend_from_slice(&offset.to_le_bytes());
            central.extend_from_slice(name);
        }
        let start = out.len() as u32;
        out.extend_from_slice(&central);
        out.extend_from_slice(&0x06054b50u32.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&(names.len() as u16).to_le_bytes());
        out.extend_from_slice(&(names.len() as u16).to_le_bytes());
        out.extend_from_slice(&(central.len() as u32).to_le_bytes());
        out.extend_from_slice(&start.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        File::create(path).unwrap().write_all(&out).unwrap();
    }

    fn crc32(data: &[u8]) -> u32 {
        let mut crc = 0xffff_ffffu32;
        for byte in data {
            crc ^= u32::from(*byte);
            for _ in 0..8 {
                crc = if crc & 1 != 0 {
                    (crc >> 1) ^ 0xedb8_8320
                } else {
                    crc >> 1
                };
            }
        }
        !crc
    }

    #[test]
    fn zip_entries_are_listed_without_extracting() {
        let root = temp_root("zip");
        let archive = root.join("Dummy.ZIP");
        // "テスト" in Shift_JIS, without the UTF-8 flag.
        let sjis_dir: &[u8] = b"\x83\x65\x83\x58\x83\x67/";
        let sjis_file: &[u8] = b"\x83\x65\x83\x58\x83\x67/sample.unitypackage";
        write_zip(
            &archive,
            &[
                (sjis_dir, false, b""),
                (sjis_file, false, b"dummy"),
                ("フォルダ/readme.txt".as_bytes(), true, b"hi"),
                ("フォルダ/two.unitypackage".as_bytes(), false, b""),
                (b"/./loose\\name.txt", false, b"abc"),
            ],
        );
        let before = snapshot(&root);
        let listing = list_zip(
            &archive.display().to_string(),
            &root.display().to_string(),
            "",
        )
        .unwrap();
        assert_eq!(listing.library.as_deref(), Some(root.to_str().unwrap()));
        assert!(listing.remote.is_none());
        assert_eq!(
            listing.entries,
            vec![
                ZipEntryView {
                    path: "テスト".into(),
                    unity_loose: false,
                    dir: true,
                    size: 0
                },
                ZipEntryView {
                    path: "テスト/sample.unitypackage".into(),
                    unity_loose: false,
                    dir: false,
                    size: 5
                },
                ZipEntryView {
                    path: "フォルダ/readme.txt".into(),
                    unity_loose: false,
                    dir: false,
                    size: 2
                },
                ZipEntryView {
                    path: "フォルダ/two.unitypackage".into(),
                    unity_loose: false,
                    dir: false,
                    size: 0
                },
                ZipEntryView {
                    path: "loose/name.txt".into(),
                    unity_loose: false,
                    dir: false,
                    size: 3
                },
            ]
        );
        assert!(!listing.truncated);
        assert_eq!(
            snapshot(&root),
            before,
            "listing a zip must not extract anything"
        );

        std::fs::write(root.join("broken.zip"), b"not a zip").unwrap();
        assert!(list_zip(&root.join("broken.zip").display().to_string(), "", "").is_err());
        std::fs::write(root.join("plain.txt"), b"x").unwrap();
        assert!(list_zip(&root.join("plain.txt").display().to_string(), "", "").is_err());
        assert!(list_zip(&root.join("missing.zip").display().to_string(), "", "").is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    /// An end record alone, declaring what the test asks for.
    fn eocd(entries: u16, size: u32, offset: u32) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&0x06054b50u32.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&entries.to_le_bytes());
        out.extend_from_slice(&entries.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&offset.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }

    #[test]
    fn zips_that_declare_an_absurd_directory_are_refused_before_parsing() {
        use std::io::Cursor;
        // A real archive passes.
        let root = temp_root("zip-bounds");
        let archive = root.join("ok.zip");
        write_zip(&archive, &[(b"a.txt", false, b"x")]);
        let bytes = std::fs::read(&archive).unwrap();
        assert!(zip_directory_ok(&mut Cursor::new(bytes)).is_ok());
        // 65535 entries in a 46-byte directory cannot be.
        let mut bad = vec![0u8; 64];
        bad.extend(eocd(0xFFFE, 46, 0));
        assert!(zip_directory_ok(&mut Cursor::new(bad)).is_err());
        // A directory larger than the file.
        let mut bad = vec![0u8; 64];
        bad.extend(eocd(1, 1_000_000, 0));
        assert!(zip_directory_ok(&mut Cursor::new(bad)).is_err());
        // ZIP64: a billion entries declared through the ZIP64 record.
        let mut big = vec![0u8; 16];
        let zip64_at = big.len() as u64;
        big.extend_from_slice(&0x06064b50u32.to_le_bytes());
        big.extend_from_slice(&44u64.to_le_bytes());
        big.extend_from_slice(&45u16.to_le_bytes());
        big.extend_from_slice(&45u16.to_le_bytes());
        big.extend_from_slice(&0u32.to_le_bytes());
        big.extend_from_slice(&0u32.to_le_bytes());
        big.extend_from_slice(&1_000_000_000u64.to_le_bytes());
        big.extend_from_slice(&1_000_000_000u64.to_le_bytes());
        big.extend_from_slice(&(46_000_000_000u64).to_le_bytes());
        big.extend_from_slice(&0u64.to_le_bytes());
        big.extend_from_slice(&0x07064b50u32.to_le_bytes());
        big.extend_from_slice(&0u32.to_le_bytes());
        big.extend_from_slice(&zip64_at.to_le_bytes());
        big.extend_from_slice(&1u32.to_le_bytes());
        big.extend(eocd(0xFFFF, 0xFFFF_FFFF, 0xFFFF_FFFF));
        let err = zip_directory_ok(&mut Cursor::new(big.clone())).unwrap_err();
        assert!(err.contains("多すぎる"), "{err}");
        let path = root.join("huge.zip");
        std::fs::write(&path, &big).unwrap();
        assert!(list_zip(&path.display().to_string(), "", "").is_err());
        // No end record at all.
        assert!(zip_directory_ok(&mut Cursor::new(vec![0u8; 100])).is_err());
        assert!(zip_directory_ok(&mut Cursor::new(Vec::new())).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn zip64_directory_and_ordinary_comment_still_open() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("large.zip");
        write_zip(&path, &[(b"p.unitypackage", true, b"pkg")]);
        let mut bytes = std::fs::read(&path).unwrap();
        let at = bytes.len() - 22;
        let size = u32::from_le_bytes(bytes[at + 12..at + 16].try_into().unwrap()) as u64;
        let start = u32::from_le_bytes(bytes[at + 16..at + 20].try_into().unwrap()) as u64;
        bytes.truncate(at);
        bytes.extend(b"PK\x06\x06");
        bytes.extend(44_u64.to_le_bytes());
        bytes.extend([45, 0, 45, 0]);
        for value in [0_u64, 1, 1, size, start] {
            bytes.extend(value.to_le_bytes());
        }
        bytes.extend(b"PK\x06\x07");
        bytes.extend(0_u32.to_le_bytes());
        bytes.extend((at as u64).to_le_bytes());
        bytes.extend(1_u32.to_le_bytes());
        let mut end = eocd(u16::MAX, u32::MAX, u32::MAX);
        end[20..].copy_from_slice(&5_u16.to_le_bytes());
        bytes.extend(end);
        bytes.extend(b"hello");
        std::fs::write(&path, bytes).unwrap();
        let out = crate::unity_import::extract_packages(
            &path,
            &["p.unitypackage".into()],
            &dir.path().join("out"),
            10,
        )
        .unwrap();
        assert_eq!(std::fs::read(&out[0].path).unwrap(), b"pkg");
    }

    #[test]
    fn rejects_ambiguous_zip_directories_on_all_paths() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bad.zip");
        let dest = dir.path().join("out");
        let rejected = || {
            assert!(read_zip(path.clone()).is_err());
            assert!(
                crate::unity_import::extract_packages(
                    &path,
                    &["a.unitypackage".into()],
                    &dest,
                    1024
                )
                .is_err()
            );
            assert!(
                crate::unity_wrap::wrap_zip(&path, "x", &["a.png".into()], &dest, 1024, &|| false)
                    .is_err()
            );
            assert!(
                crate::unity_index::read_source(&path, &|| false)
                    .unwrap()
                    .is_err()
            );
            assert!(!dest.exists());
        };
        write_zip(
            &path,
            &[
                (b"a.unitypackage", true, b"a"),
                (b"a.unitypackage", true, b"b"),
            ],
        );
        rejected();
        write_zip(&path, &[(b"a.png", true, b"a"), (b"./a.png", true, b"b")]);
        rejected();
        write_zip(&path, &[(b"a.unitypackage", true, b"a")]);
        let mut bytes = std::fs::read(&path).unwrap();
        let n = bytes.len();
        let nested = eocd(1, 46, 0);
        bytes[n - 2..].copy_from_slice(&(nested.len() as u16).to_le_bytes());
        bytes.extend(nested);
        std::fs::write(&path, bytes).unwrap();
        rejected();
    }

    #[test]
    fn unreadable_member_prevents_guessing_a_single_package() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("incomplete.zip");
        write_zip(
            &path,
            &[
                (b"a.unitypackage", true, b"a"),
                (b"b.unitypackage", true, b"b"),
            ],
        );
        let mut bytes = std::fs::read(&path).unwrap();
        let local = bytes.windows(4).rposition(|w| w == b"PK\x03\x04").unwrap();
        bytes[local] = 0;
        std::fs::write(&path, bytes).unwrap();
        let list = crate::unity_import::list_packages(&path).unwrap();
        assert!(list.truncated);
        assert_eq!(list.packages.len(), 1);
        assert!(
            crate::unity_import::extract_packages(
                &path,
                &["a.unitypackage".into()],
                &dir.path().join("out"),
                1024
            )
            .is_err()
        );
    }

    #[test]
    fn over_long_zip_names_are_cut_for_display() {
        let root = temp_root("zip-long");
        let archive = root.join("long.zip");
        let name = "a".repeat(5000);
        write_zip(&archive, &[(name.as_bytes(), false, b"x")]);
        let listing = list_zip(&archive.display().to_string(), "", "").unwrap();
        assert_eq!(listing.entries.len(), 1);
        assert_eq!(listing.entries[0].path, name);
        let display = display_zip_path(name);
        assert_eq!(display.chars().count(), MAX_ZIP_NAME_CHARS + 1);
        assert!(display.ends_with('…'));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn zip_names_fall_back_when_not_shift_jis() {
        assert_eq!(decode_zip_name(b"plain.txt", "plain.txt"), "plain.txt");
        assert_eq!(decode_zip_name("ä".as_bytes(), "fallback"), "ä");
        assert_eq!(decode_zip_name(b"\xff\xff", "cp437"), "cp437");
        assert_eq!(clean_zip_path("a//b/./c/"), "a/b/c");
    }
}
