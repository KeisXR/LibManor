//! The host provides the operation's private cache and controls delivery.
pub(crate) use libmanor_domain::unity_wrap::*;

#[cfg(test)]
use std::{
    fs::File,
    io::{Read, Write},
    path::{Path, PathBuf},
};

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
