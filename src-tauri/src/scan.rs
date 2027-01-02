//! Shared folder scanner, also exercised by the desktop integration tests.
#[cfg(test)]
pub(crate) use libmanor_domain::scan::{ScanEntry, ScanOutcome};
#[cfg(test)]
use libmanor_domain::scan::{
    is_import_package, macos_scan_block, scan_import_packages, validate_scan_root,
};
pub(crate) use libmanor_domain::scan::{scan_block_reason, scan_folder};
#[cfg(test)]
use std::path::Path;

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> Self {
            let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let path =
                std::env::temp_dir().join(format!("vrclibman-scan-{}-{seq}", std::process::id()));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn existing_import_scans_only_packages_case_insensitively() {
        let root = TempDir::new();
        fs::create_dir_all(root.0.join("衣装")).unwrap();
        for name in [
            "pack.zip",
            "upper.ZIP",
            "衣装/model.unitypackage",
            "MODEL.UnityPackage",
            "texture.psd",
            "model.fbx",
            "body.vrm",
            "archive.7z",
            "archive.rar",
            "map.HDR",
            "light.exr",
            "movie.mp4",
            "mesh.OBJ",
            "pack.zip.part",
            "pack.zip.exe",
            "readme.txt",
        ] {
            fs::write(root.0.join(name), b"test").unwrap();
        }
        let result = scan_import_packages(&root.0).unwrap();
        let mut names: Vec<_> = result
            .entries
            .iter()
            .map(|entry| entry.filename.as_str())
            .collect();
        names.sort_unstable();
        assert_eq!(
            names,
            [
                "MODEL.UnityPackage",
                "archive.7z",
                "archive.rar",
                "light.exr",
                "map.HDR",
                "mesh.OBJ",
                "model.unitypackage",
                "movie.mp4",
                "pack.zip",
                "upper.ZIP"
            ]
        );
        assert!(
            result
                .entries
                .iter()
                .all(|entry| !entry.is_dir && is_import_package(Path::new(&entry.path)))
        );
        assert!(!result.truncated);
        // The general library scan keeps its existing broader asset support.
        assert!(
            scan_folder(&root.0, |_| {})
                .unwrap()
                .entries
                .iter()
                .any(|entry| entry.filename == "texture.psd")
        );
    }

    #[test]
    fn indexes_packages_and_skips_dependency_dirs() {
        let root = TempDir::new();
        fs::write(root.0.join("Lime_outfit.unitypackage"), b"pkg").unwrap();
        fs::create_dir_all(root.0.join("node_modules")).unwrap();
        fs::write(
            root.0.join("node_modules").join("hidden.unitypackage"),
            b"no",
        )
        .unwrap();
        fs::create_dir_all(root.0.join("textures")).unwrap();
        fs::write(root.0.join("textures").join("cloth.psd"), b"img").unwrap();
        fs::create_dir_all(root.0.join("ライム衣装")).unwrap();

        let mut counts = Vec::new();
        let outcome = scan_folder(&root.0, |count| counts.push(count)).unwrap();
        assert_eq!(counts, [1]);
        let names: Vec<_> = outcome
            .entries
            .iter()
            .map(|entry| entry.filename.as_str())
            .collect();
        assert!(names.contains(&"Lime_outfit.unitypackage"));
        assert!(names.contains(&"cloth.psd"));
        assert!(names.contains(&"ライム衣装"));
        assert!(!names.iter().any(|name| name.contains("hidden")));
        assert!(
            !names
                .iter()
                .any(|name| *name == "textures" || *name == "node_modules")
        );
        assert!(!outcome.truncated);
    }

    #[cfg(unix)]
    #[test]
    fn links_are_not_recorded_as_files_or_folders() {
        let root = TempDir::new();
        let outside = TempDir::new();
        fs::write(outside.0.join("secret.txt"), b"no").unwrap();
        fs::create_dir_all(outside.0.join("衣装")).unwrap();
        fs::write(outside.0.join("衣装").join("inner.zip"), b"pkg").unwrap();
        fs::write(root.0.join("real.zip"), b"pkg").unwrap();
        std::os::unix::fs::symlink(outside.0.join("secret.txt"), root.0.join("fake.zip")).unwrap();
        std::os::unix::fs::symlink(outside.0.join("衣装"), root.0.join("linked")).unwrap();

        for outcome in [
            scan_folder(&root.0, |_| {}).unwrap(),
            scan_import_packages(&root.0).unwrap(),
        ] {
            let names: Vec<_> = outcome
                .entries
                .iter()
                .map(|entry| entry.filename.as_str())
                .collect();
            assert_eq!(names, ["real.zip"]);
        }
    }

    #[test]
    fn rejects_drive_root() {
        let root = if cfg!(windows) {
            Path::new(r"C:\")
        } else {
            Path::new("/")
        };
        let error = validate_scan_root(root).unwrap_err();
        assert!(
            error.contains("ドライブ直下"),
            "expected the drive-root message, got {error}"
        );
    }

    #[test]
    fn macos_blocks_system_roots_home_and_volumes_but_not_a_folder_inside() {
        assert_eq!(
            macos_scan_block(Path::new("/System"), None, None),
            Some("システムフォルダはスキャンできません")
        );
        assert_eq!(
            macos_scan_block(Path::new("/System/Library"), None, None),
            Some("システムフォルダはスキャンできません")
        );
        assert_eq!(
            macos_scan_block(Path::new("/Library"), None, None),
            Some("システムフォルダはスキャンできません")
        );
        assert_eq!(
            macos_scan_block(Path::new("/Applications/Safari.app"), None, None),
            Some("システムフォルダはスキャンできません")
        );
        assert_eq!(
            macos_scan_block(Path::new("/private"), None, None),
            Some("システムフォルダはスキャンできません")
        );
        assert_eq!(
            macos_scan_block(Path::new("/private/etc"), None, None),
            Some("システムフォルダはスキャンできません")
        );
        let temp = Path::new("/private/var/folders/ab/cd");
        assert_eq!(
            macos_scan_block(temp.join("vrclibman-scan").as_path(), None, Some(temp)),
            None
        );
        assert_eq!(
            macos_scan_block(Path::new("/Volumes"), None, None),
            Some("ボリュームの直下はスキャンできません。中のフォルダを選んでください")
        );
        assert_eq!(
            macos_scan_block(Path::new("/Volumes/Data/Assets"), None, None),
            None
        );
        let home = Path::new("/Users/you");
        assert_eq!(
            macos_scan_block(home, Some(home), None),
            Some("ホームフォルダ直下はスキャンできません。中のフォルダを選んでください")
        );
        assert_eq!(
            macos_scan_block(Path::new("/Users/you/Assets"), Some(home), None),
            None
        );
        assert_eq!(
            macos_scan_block(Path::new("/Users/other/Assets"), Some(home), None),
            None
        );
    }
}
