//! Downloads location and native atomic rename. File validation and placement
//! are shared between the desktop hosts.
pub(crate) use libmanor_domain::library_files::*;
use std::path::{Path, PathBuf};

#[cfg(test)]
std::thread_local! {
    static TEST_DOWNLOADS: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(crate) fn set_test_downloads(path: Option<PathBuf>) {
    TEST_DOWNLOADS.with(|slot| *slot.borrow_mut() = path);
}

pub(crate) fn downloads_folder() -> Result<PathBuf, String> {
    #[cfg(test)]
    if let Some(path) = TEST_DOWNLOADS.with(|slot| slot.borrow().clone()) {
        return Ok(path);
    }
    known_downloads_folder()
}

#[cfg(windows)]
fn known_downloads_folder() -> Result<PathBuf, String> {
    use std::os::windows::ffi::OsStringExt;

    #[repr(C)]
    struct Guid {
        data1: u32,
        data2: u16,
        data3: u16,
        data4: [u8; 8],
    }
    // FOLDERID_Downloads {374DE290-123F-4565-9164-39C4925E467B}
    const FOLDERID_DOWNLOADS: Guid = Guid {
        data1: 0x374D_E290,
        data2: 0x123F,
        data3: 0x4565,
        data4: [0x91, 0x64, 0x39, 0xC4, 0x92, 0x5E, 0x46, 0x7B],
    };
    #[link(name = "shell32")]
    unsafe extern "system" {
        fn SHGetKnownFolderPath(
            rfid: *const Guid,
            flags: u32,
            token: isize,
            path: *mut *mut u16,
        ) -> i32;
    }
    #[link(name = "ole32")]
    unsafe extern "system" {
        fn CoTaskMemFree(pointer: *mut std::ffi::c_void);
    }
    // SAFETY: SHGetKnownFolderPath writes a CoTaskMem-allocated wide string on success.
    // The pointer is freed with CoTaskMemFree before this function returns.
    unsafe {
        let mut raw = std::ptr::null_mut();
        let code = SHGetKnownFolderPath(&FOLDERID_DOWNLOADS, 0, 0, &mut raw);
        if code != 0 || raw.is_null() {
            return Err("ダウンロードフォルダを確認できません".into());
        }
        let mut length = 0usize;
        while *raw.add(length) != 0 {
            length += 1;
        }
        let text = std::ffi::OsString::from_wide(std::slice::from_raw_parts(raw, length));
        CoTaskMemFree(raw.cast());
        Ok(PathBuf::from(text))
    }
}

#[cfg(target_os = "linux")]
fn known_downloads_folder() -> Result<PathBuf, String> {
    linux_downloads_folder(dirs::download_dir(), dirs::home_dir())
}

#[cfg(target_os = "linux")]
fn linux_downloads_folder(
    configured: Option<PathBuf>,
    home: Option<PathBuf>,
) -> Result<PathBuf, String> {
    // dirs reads XDG_DOWNLOAD_DIR from user-dirs.dirs, including localized and
    // relocated folders. Preserve the previous default when XDG has no directory.
    let path = configured
        .or_else(|| home.map(|home| home.join("Downloads")))
        .ok_or_else(|| "ダウンロードフォルダを確認できません".to_string())?;
    if !path.is_absolute()
        || path
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return Err("ダウンロードフォルダの場所が不正です".into());
    }
    Ok(path)
}

#[cfg(not(any(windows, target_os = "linux")))]
fn known_downloads_folder() -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME")
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "ダウンロードフォルダを確認できません".to_string())?;
    Ok(PathBuf::from(home).join("Downloads"))
}

/// Test fixtures live under the temp folder. Some runners hand out a path that
/// only resolves to the real one (a Windows 8.3 short name like `RUNNER~1`, or
/// macOS `/var` -> `/private/var`). The staging code compares canonical paths,
/// so fixtures start from the resolved temp folder too.
#[cfg(test)]
pub(crate) fn resolved_temp_dir() -> PathBuf {
    let temp = std::env::temp_dir();
    without_verbatim_prefix(&std::fs::canonicalize(&temp).unwrap_or(temp))
}

/// Rename that fails when `dest` exists. Any other error means rename is not available
/// here (another volume, or a file system without the operation) and the caller copies.
#[cfg(windows)]
pub(crate) fn rename_noreplace(source: &Path, dest: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(existing: *const u16, new: *const u16, flags: u32) -> i32;
    }
    let wide = |path: &Path| {
        path.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect::<Vec<u16>>()
    };
    let (from, to) = (wide(source), wide(dest));
    // SAFETY: both buffers are NUL-terminated UTF-16 strings that outlive the call.
    // Flags 0 leave out MOVEFILE_REPLACE_EXISTING, so an existing `dest` is an error,
    // and MOVEFILE_COPY_ALLOWED, so another volume is an error the caller copies around.
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0) } != 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(not(windows))]
fn rename_noreplace(source: &Path, dest: &Path) -> std::io::Result<()> {
    // A hard link is made only when `dest` does not exist yet.
    std::fs::hard_link(source, dest)?;
    if let Err(err) = std::fs::remove_file(source) {
        let _ = std::fs::remove_file(dest);
        return Err(err);
    }
    Ok(())
}

pub(crate) fn place_staged_download(
    source: &Path,
    downloads: &Path,
    library: &Path,
    booth_id: &str,
) -> Result<PathBuf, String> {
    place_staged_download_with(rename_noreplace, source, downloads, library, booth_id)
}

pub(crate) fn place_into_library(
    source: &Path,
    library: Option<&Path>,
    booth_id: &str,
) -> Result<PathBuf, String> {
    let Some(library) = library.filter(|path| !path.as_os_str().is_empty()) else {
        return Err("ライブラリのフォルダを選んでから、自動整理をオンにしてください".into());
    };
    let downloads = downloads_folder()?;
    place_staged_download(source, &downloads, library, booth_id)
}

pub(crate) fn move_into_library(
    source: &Path,
    library: &Path,
    booth_id: &str,
    filename: &str,
) -> Result<PathBuf, String> {
    move_into_library_with(rename_noreplace, source, library, booth_id, filename)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{DownloadFact, FilePlace};
    use std::collections::HashMap;
    use std::time::{Duration, Instant};

    fn move_to_free_name_with(
        source: &Path,
        dir: &Path,
        name: &str,
        try_rename: bool,
    ) -> Result<PathBuf, String> {
        libmanor_domain::library_files::move_to_free_name_with(
            source,
            dir,
            name,
            try_rename.then_some(rename_noreplace),
        )
    }

    /// `/` を含む BOOTH の版名は、そのまま残す（パスには使わない）。
    #[test]
    fn variation_names_may_contain_a_slash() {
        assert_eq!(
            clean_variation("通常版 / Normal").as_deref(),
            Some("通常版 / Normal")
        );
        assert_eq!(clean_variation("PC/Quest").as_deref(), Some("PC/Quest"));
        assert_eq!(
            clean_variation("  PC/Quest   対応 ").as_deref(),
            Some("PC/Quest 対応")
        );
        assert!(clean_variation(&"あ".repeat(81)).is_none());
        assert!(clean_variation(&"あ".repeat(80)).is_some());
        assert!(clean_variation("   ").is_none());
        assert!(clean_variation("../通常").is_none());
        assert!(clean_variation("通常 / .. / 版").is_none());
        assert!(clean_variation("通常\\版").is_none());
        assert!(clean_variation("通常\0版").is_none());
        assert!(clean_variation("通常\u{001b}版").is_none());
    }

    #[test]
    fn staged_candidates_skip_incomplete_downloads() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("VRCLibMan/123456");
        std::fs::create_dir_all(&dir).unwrap();
        for name in [
            "complete.zip",
            "pending.zip.crdownload",
            "pending.zip.part",
            "pending.DOWNLOAD",
            "pending.tmp",
        ] {
            std::fs::write(dir.join(name), b"data").unwrap();
        }
        // Compare the tail components only: the returned paths may carry the platform's
        // resolved prefix (macOS /private, Windows verbatim), the tempdir path does not.
        let found = staged_download_candidates(root.path());
        assert_eq!(found.len(), 1, "{found:?}");
        assert!(
            found[0].ends_with(
                std::path::Path::new("VRCLibMan")
                    .join("123456")
                    .join("complete.zip")
            ),
            "{found:?}"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_downloads_support_xdg_and_keep_a_safe_default() {
        let home = PathBuf::from("/home/example");
        for path in ["/home/example/ダウンロード", "/mnt/data/downloads"] {
            assert_eq!(
                linux_downloads_folder(Some(path.into()), Some(home.clone())).unwrap(),
                PathBuf::from(path)
            );
        }
        assert_eq!(
            linux_downloads_folder(None, Some(home)).unwrap(),
            PathBuf::from("/home/example/Downloads")
        );
        assert!(linux_downloads_folder(None, None).is_err());
        for path in ["relative", "/home/example/../elsewhere"] {
            assert!(linux_downloads_folder(Some(path.into()), None).is_err());
        }
        assert!(linux_downloads_folder(None, Some("relative".into())).is_err());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_reads_the_xdg_downloads_configuration_without_widening_the_staging_root() {
        const CHILD: &str = "VRCLIBMAN_TEST_XDG_DOWNLOADS";
        if let Some(expected) = std::env::var_os(CHILD) {
            let downloads = known_downloads_folder().unwrap();
            assert_eq!(downloads, PathBuf::from(expected));
            let source = downloads.join("VRCLibMan/900001/body.unitypackage");
            write_file(&source, b"pkg");
            assert!(staged_download_ok(&source, &downloads, "900001").is_ok());
            let unrelated = downloads
                .parent()
                .unwrap()
                .join("other/VRCLibMan/900001/body.unitypackage");
            write_file(&unrelated, b"other");
            assert!(staged_download_ok(&unrelated, &downloads, "900001").is_err());
            return;
        }
        // Use a child process so parallel tests never observe a temporary global
        // XDG_CONFIG_HOME. Only fixture paths are written by that process.
        let root = tempfile::tempdir_in(resolved_temp_dir()).unwrap();
        let config = root.path().join("config");
        let downloads = root.path().join("ダウンロード");
        std::fs::create_dir(&config).unwrap();
        std::fs::write(
            config.join("user-dirs.dirs"),
            format!("XDG_DOWNLOAD_DIR=\"{}\"\n", downloads.display()),
        )
        .unwrap();
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "library_files::tests::linux_reads_the_xdg_downloads_configuration_without_widening_the_staging_root", "--nocapture"])
            .env("XDG_CONFIG_HOME", config)
            .env(CHILD, downloads)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&result.stdout),
            String::from_utf8_lossy(&result.stderr)
        );
    }

    #[test]
    fn file_place_prefers_local_then_remote() {
        assert_eq!(classify(true, false), FilePlace::Local);
        assert_eq!(classify(true, true), FilePlace::Local);
        assert_eq!(classify(false, true), FilePlace::Remote);
        assert_eq!(classify(false, false), FilePlace::Missing);
    }

    #[test]
    fn blocked_probe_returns_before_the_call_finishes() {
        let started = Instant::now();
        let result = wait_for(Duration::from_millis(80), || {
            std::thread::sleep(Duration::from_millis(600));
            Probe::Present
        });
        assert!(result.is_none());
        assert!(started.elapsed() < Duration::from_millis(400));
    }

    fn fixture_root(name: &str) -> PathBuf {
        let root = resolved_temp_dir().join(format!("vrclibman-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        root
    }

    fn write_file(path: &Path, bytes: &[u8]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }

    #[test]
    fn staged_download_accepts_only_the_known_folder_product_file() {
        let root = fixture_root("intake");
        let downloads = root.join("Downloads");
        let library = root.join("library");
        std::fs::create_dir_all(&library).unwrap();
        let good = downloads
            .join("VRCLibMan")
            .join("900001")
            .join("body.unitypackage");
        write_file(&good, b"pkg");
        let unrelated = root
            .join("unrelated")
            .join("VRCLibMan")
            .join("999999")
            .join("body.unitypackage");
        write_file(&unrelated, b"other");
        let documents = root
            .join("Documents")
            .join("VRCLibMan")
            .join("900001")
            .join("body.unitypackage");
        write_file(&documents, b"repo");
        let executable = root.join("Local").join("VRCLibMan").join("VRCLibMan.exe");
        write_file(&executable, b"exe");
        let nested = downloads
            .join("VRCLibMan")
            .join("900001")
            .join("extra")
            .join("body.unitypackage");
        write_file(&nested, b"nested");
        let wrong_id = downloads
            .join("VRCLibMan")
            .join("999999")
            .join("body.unitypackage");
        write_file(&wrong_id, b"wrong");
        let escaped = downloads
            .join("VRCLibMan")
            .join("900001")
            .join("..")
            .join("900001")
            .join("body.unitypackage");

        assert!(staged_download_ok(&good, &downloads, "900001").is_ok());
        assert!(staged_download_ok(&unrelated, &downloads, "900001").is_err());
        assert!(staged_download_ok(&unrelated, &downloads, "999999").is_err());
        assert!(staged_download_ok(&documents, &downloads, "900001").is_err());
        assert!(staged_download_ok(&executable, &downloads, "900001").is_err());
        assert!(staged_download_ok(&nested, &downloads, "900001").is_err());
        assert!(staged_download_ok(&wrong_id, &downloads, "900001").is_err());
        assert!(staged_download_ok(&escaped, &downloads, "900001").is_err());
        assert!(
            staged_download_ok(
                Path::new("Downloads/VRCLibMan/900001/body.unitypackage"),
                &downloads,
                "900001"
            )
            .is_err()
        );
        assert!(safe_filename("../secret.unitypackage").is_none());
        assert!(clean_variation("../通常").is_none());
        assert!(clean_variation("通常/..").is_none());
        assert!(clean_variation("通常\\版").is_none());
        assert!(clean_variation("通常\u{0007}版").is_none());

        let placed = place_staged_download(&good, &downloads, &library, "900001").unwrap();
        assert!(!good.exists());
        assert_eq!(placed, library.join("900001").join("body.unitypackage"));
        assert_eq!(std::fs::read(&placed).unwrap(), b"pkg");
        assert!(unrelated.exists());
        assert!(documents.exists());
        assert!(executable.exists());
        assert!(place_into_library(&good, None, "900001").is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn lowercase_vrclibman_folder_matches_only_on_windows() {
        let root = fixture_root("case");
        let downloads = root.join("Downloads");
        let lower = downloads
            .join("vrclibman")
            .join("900001")
            .join("body.unitypackage");
        write_file(&lower, b"pkg");
        let result = staged_download_ok(&lower, &downloads, "900001");
        if cfg!(windows) {
            assert!(result.is_ok(), "{}", result.unwrap_err());
        } else {
            assert!(result.is_err());
            assert!(lower.exists());
        }
        let exact = downloads
            .join("VRCLibMan")
            .join("900001")
            .join("Body.unitypackage");
        write_file(&exact, b"Exact");
        assert!(staged_download_ok(&exact, &downloads, "900001").is_ok());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(windows)]
    #[test]
    fn staged_download_rejects_windows_symlinks_when_creation_is_allowed() {
        let root = fixture_root("winlink");
        let downloads = root.join("Downloads");
        let outside = root.join("outside.unitypackage");
        write_file(&outside, b"secret");
        let link = downloads
            .join("VRCLibMan")
            .join("900001")
            .join("body.unitypackage");
        std::fs::create_dir_all(link.parent().unwrap()).unwrap();
        if let Err(err) = std::os::windows::fs::symlink_file(&outside, &link) {
            let _ = std::fs::remove_dir_all(&root);
            if err.raw_os_error() == Some(1314) {
                return;
            }
            panic!("{err}");
        }
        assert!(staged_download_ok(&link, &downloads, "900001").is_err());
        assert_eq!(std::fs::read(&outside).unwrap(), b"secret");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Windows は junction、unix は symlink で Downloads を別の場所へ向ける。
    /// 作れない環境ではテストを飛ばす。
    fn link_dir(target: &Path, link: &Path) -> bool {
        #[cfg(windows)]
        {
            std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(link)
                .arg(target)
                .output()
                .map(|out| out.status.success())
                .unwrap_or(false)
                && link.exists()
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).is_ok()
        }
    }

    fn unlink_dir(link: &Path) {
        #[cfg(windows)]
        let _ = std::fs::remove_dir(link);
        #[cfg(unix)]
        let _ = std::fs::remove_file(link);
    }

    #[test]
    fn staged_download_accepts_downloads_behind_a_junction() {
        let root = fixture_root("junction");
        let real = root.join("real-downloads");
        let downloads = root.join("Downloads");
        std::fs::create_dir_all(&real).unwrap();
        if !link_dir(&real, &downloads) {
            eprintln!("skip: could not link the Downloads folder");
            let _ = std::fs::remove_dir_all(&root);
            return;
        }

        // 書いたままの Downloads 経由のパスは今まで通り通る。
        let via_link = downloads
            .join("VRCLibMan")
            .join("900001")
            .join("body.unitypackage");
        write_file(&via_link, b"dummy");
        assert!(staged_download_ok(&via_link, &downloads, "900001").is_ok());

        // 実体側の名前で届いたパスも通る（内蔵ブラウザと起動時の取り込み）。
        let real_root = without_verbatim_prefix(&std::fs::canonicalize(&real).unwrap());
        let canonical = real_root
            .join("VRCLibMan")
            .join("900001")
            .join("body.unitypackage");
        assert!(staged_download_ok(&canonical, &downloads, "900001").is_ok());
        assert!(staged_download_ok(&canonical, &downloads, "999999").is_err());

        let staging = prepare_staging_dir(&downloads, "900002").unwrap();
        let fresh = staging.join("fresh.unitypackage");
        std::fs::write(&fresh, b"dummy").unwrap();
        assert!(staged_download_ok(&fresh, &downloads, "900002").is_ok());

        let candidates = staged_download_candidates(&downloads);
        assert_eq!(candidates.len(), 2);
        for path in &candidates {
            let booth_id = path
                .parent()
                .unwrap()
                .file_name()
                .unwrap()
                .to_string_lossy();
            assert!(staged_download_ok(path, &downloads, &booth_id).is_ok());
        }

        // 実体の外にある同じ形のパスは今まで通り断る。
        let elsewhere = root
            .join("other")
            .join("VRCLibMan")
            .join("900001")
            .join("body.unitypackage");
        write_file(&elsewhere, b"dummy");
        assert!(staged_download_ok(&elsewhere, &downloads, "900001").is_err());

        unlink_dir(&downloads);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn staged_download_rejects_symlinks_that_leave_the_folder() {
        let root = fixture_root("link");
        let downloads = root.join("Downloads");
        let outside = root.join("outside.unitypackage");
        write_file(&outside, b"secret");
        let link = downloads
            .join("VRCLibMan")
            .join("900001")
            .join("body.unitypackage");
        std::fs::create_dir_all(link.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        let error = staged_download_ok(&link, &downloads, "900001").unwrap_err();
        assert!(error.contains("シンボリックリンク") || error.contains("VRCLibMan"));
        assert_eq!(std::fs::read(&outside).unwrap(), b"secret");

        let pocket = root.join("pocket");
        write_file(&pocket.join("900001").join("body.unitypackage"), b"pocket");
        let linked_root = root.join("linked-downloads");
        std::fs::create_dir_all(&linked_root).unwrap();
        std::os::unix::fs::symlink(&pocket, linked_root.join("VRCLibMan")).unwrap();
        let via = linked_root
            .join("VRCLibMan")
            .join("900001")
            .join("body.unitypackage");
        assert!(staged_download_ok(&via, &linked_root, "900001").is_err());
        assert!(pocket.join("900001").join("body.unitypackage").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn symlink_outside_the_library_is_refused() {
        let root = std::env::temp_dir().join(format!("vrclibman-escape-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let library = root.join("library");
        let outside = root.join("outside");
        let downloads = root.join("Downloads");
        let staging = downloads.join("VRCLibMan").join("424242");
        std::fs::create_dir_all(&library).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::create_dir_all(&staging).unwrap();
        std::os::unix::fs::symlink(&outside, library.join("424242")).unwrap();
        let source = staging.join("body.unitypackage");
        std::fs::write(&source, b"pkg").unwrap();
        let err = place_staged_download(&source, &downloads, &library, "424242").unwrap_err();
        assert!(err.contains("外"));
        assert!(source.exists());
        assert!(std::fs::read_dir(&outside).unwrap().next().is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn remote_lookup_finds_a_booth_folder_and_reports_a_missing_root() {
        let root = std::env::temp_dir().join(format!("vrclibman-remote-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("424242")).unwrap();
        let file = root.join("424242").join("body.unitypackage");
        std::fs::write(&file, b"pkg").unwrap();
        match locate_remote(&root, "424242", "body.unitypackage") {
            RemoteHit::Found(path) => assert_eq!(path, file),
            other => panic!("expected the file, got {other:?}"),
        }
        assert!(matches!(
            locate_remote(&root, "424242", "missing.unitypackage"),
            RemoteHit::Missing
        ));
        let started = Instant::now();
        assert!(matches!(
            locate_remote(
                Path::new("/tmp/vrclibman-no-such-remote-root"),
                "424242",
                "body.unitypackage"
            ),
            RemoteHit::Unreachable
        ));
        assert!(started.elapsed() < Duration::from_secs(1));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn pull_and_push_copy_only_the_named_file() {
        let root = std::env::temp_dir().join(format!("vrclibman-copy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let remote = root.join("remote");
        let library = root.join("library");
        std::fs::create_dir_all(remote.join("424242")).unwrap();
        std::fs::create_dir_all(&library).unwrap();
        std::fs::write(remote.join("424242").join("body.unitypackage"), b"remote").unwrap();
        let (pulled, outcome) =
            pull_file(&remote, &library, "424242", "body.unitypackage", false).unwrap();
        assert_eq!(outcome, CopyOutcome::Copied);
        assert_eq!(std::fs::read(&pulled).unwrap(), b"remote");
        assert!(remote.join("424242").join("body.unitypackage").exists());
        std::fs::write(&pulled, b"local").unwrap();
        // Another file under the name is reported and left as it is.
        let (pushed, outcome) =
            push_file(&pulled, &remote, "424242", "body.unitypackage", false).unwrap();
        assert_eq!(
            outcome,
            CopyOutcome::Conflict {
                source_size: 5,
                existing_size: 6
            }
        );
        assert_eq!(std::fs::read(&pushed).unwrap(), b"remote");
        // Replacing it is a separate, confirmed request.
        let (pushed, outcome) =
            push_file(&pulled, &remote, "424242", "body.unitypackage", true).unwrap();
        assert_eq!(outcome, CopyOutcome::Copied);
        assert_eq!(std::fs::read(pushed).unwrap(), b"local");
        assert_eq!(std::fs::read(&pulled).unwrap(), b"local");
        // The same bytes under the name: nothing to do.
        let (_, outcome) =
            pull_file(&remote, &library, "424242", "body.unitypackage", false).unwrap();
        assert_eq!(outcome, CopyOutcome::AlreadyThere);
        // The same size with other bytes is still another file.
        std::fs::write(&pulled, b"LOCAL").unwrap();
        let (_, outcome) =
            pull_file(&remote, &library, "424242", "body.unitypackage", false).unwrap();
        assert_eq!(
            outcome,
            CopyOutcome::Conflict {
                source_size: 5,
                existing_size: 5
            }
        );
        assert_eq!(std::fs::read(&pulled).unwrap(), b"LOCAL");
        assert_eq!(
            std::fs::read_dir(library.join("424242")).unwrap().count(),
            1,
            "no temporary file is left behind"
        );
        let dead = Instant::now();
        let err = pull_file(
            Path::new("/tmp/vrclibman-no-such-remote-root"),
            &library,
            "424242",
            "body.unitypackage",
            false,
        )
        .unwrap_err();
        assert!(err.contains("届きません"));
        assert!(dead.elapsed() < Duration::from_secs(1));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn manual_copies_to_the_same_file_preserve_its_contents() {
        let root = tempfile::tempdir().unwrap();
        let library = root.path().join("library");
        std::fs::create_dir_all(library.join("424242")).unwrap();
        let file = library.join("424242").join("sample.zip");
        let contents = b"synthetic package bytes";
        std::fs::write(&file, contents).unwrap();

        push_file(&file, &library, "424242", "sample.zip", false).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), contents);
        pull_file(&library, &library, "424242", "sample.zip", true).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), contents);
    }

    #[test]
    fn manual_copies_between_hard_links_preserve_both_names() {
        let root = tempfile::tempdir().unwrap();
        let library = root.path().join("library");
        let remote = root.path().join("remote");
        std::fs::create_dir_all(library.join("424242")).unwrap();
        std::fs::create_dir_all(remote.join("424242")).unwrap();
        let file = library.join("424242").join("sample.zip");
        let alias = remote.join("424242").join("sample.zip");
        let contents = b"synthetic package bytes";
        std::fs::write(&file, contents).unwrap();
        std::fs::hard_link(&file, &alias).unwrap();

        push_file(&file, &remote, "424242", "sample.zip", true).unwrap();
        pull_file(&remote, &library, "424242", "sample.zip", true).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), contents);
        assert_eq!(std::fs::read(&alias).unwrap(), contents);
    }

    #[cfg(unix)]
    #[test]
    fn manual_copies_through_a_library_alias_preserve_the_package() {
        let root = tempfile::tempdir().unwrap();
        let library = root.path().join("library");
        let remote = root.path().join("alias");
        std::fs::create_dir_all(library.join("424242")).unwrap();
        std::os::unix::fs::symlink(&library, &remote).unwrap();
        let file = library.join("424242").join("sample.zip");
        std::fs::write(&file, b"synthetic package bytes").unwrap();

        push_file(&file, &remote, "424242", "sample.zip", true).unwrap();
        pull_file(&remote, &library, "424242", "sample.zip", true).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"synthetic package bytes");
    }

    #[cfg(unix)]
    #[test]
    fn manual_copies_refuse_a_link_in_place_of_the_file() {
        let root = tempfile::tempdir().unwrap();
        let library = root.path().join("library");
        let remote = root.path().join("remote");
        let outside = root.path().join("outside");
        std::fs::create_dir_all(library.join("424242")).unwrap();
        std::fs::create_dir_all(remote.join("424242")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let secret = outside.join("secret.txt");
        std::fs::write(&secret, b"not a package").unwrap();

        // A link named like the package in the remote folder is not pulled.
        std::os::unix::fs::symlink(&secret, remote.join("424242").join("body.zip")).unwrap();
        let err = pull_file(&remote, &library, "424242", "body.zip", false).unwrap_err();
        assert!(err.contains("ありません"), "{err}");
        assert!(!library.join("424242").join("body.zip").exists());
        // Nor is a file reached through a product folder that links out of the remote root.
        std::os::unix::fs::symlink(&outside, remote.join("777777")).unwrap();
        let err = pull_file(&remote, &library, "777777", "secret.txt", false).unwrap_err();
        assert!(err.contains("ありません"), "{err}");
        assert!(!library.join("777777").join("secret.txt").exists());
        // A link given as the source of a manual push is not followed either.
        let link = library.join("424242").join("link.zip");
        std::os::unix::fs::symlink(&secret, &link).unwrap();
        let err = push_file(&link, &remote, "424242", "link.zip", true).unwrap_err();
        assert!(err.contains("通常のファイル"), "{err}");
        assert!(!remote.join("424242").join("link.zip").exists());
        assert_eq!(std::fs::read(&secret).unwrap(), b"not a package");
    }

    #[cfg(windows)]
    #[test]
    fn a_pulled_file_is_marked_even_when_the_remote_copy_lost_its_mark() {
        let dir = tempfile::tempdir().unwrap();
        let remote = dir.path().join("remote");
        let library = dir.path().join("library");
        std::fs::create_dir_all(remote.join("900001")).unwrap();
        std::fs::create_dir_all(&library).unwrap();
        std::fs::write(remote.join("900001").join("plain.zip"), b"asset").unwrap();
        std::fs::write(remote.join("900001").join("marked.zip"), b"asset").unwrap();
        std::fs::write(
            zone_stream(&remote.join("900001").join("marked.zip")),
            BROWSER_MARK,
        )
        .unwrap();
        let (pulled, _) = pull_file(&remote, &library, "900001", "plain.zip", false).unwrap();
        assert_eq!(
            zone_mark(&pulled).as_deref(),
            Some(&b"[ZoneTransfer]\r\nZoneId=3\r\n"[..])
        );
        // A mark that came along is kept as it is.
        let (pulled, _) = pull_file(&remote, &library, "900001", "marked.zip", false).unwrap();
        assert_eq!(zone_mark(&pulled).as_deref(), Some(BROWSER_MARK));
    }

    #[test]
    fn file_names_windows_cannot_keep_are_refused() {
        for name in [
            "CON",
            "nul",
            "nul.zip",
            "Aux.unitypackage",
            "prn.tar.gz",
            "COM1",
            "com9.zip",
            "lpt1.txt",
            "LPT0",
            "con .txt",
            "COM¹.zip",
            "CONIN$",
            "a.zip.",
            "a.zip. ",
            "body.unitypackage...",
        ] {
            assert!(safe_filename(name).is_none(), "{name}");
        }
        for name in [
            "body.unitypackage",
            "console.zip",
            "CONTROL.zip",
            "nullify.unitypackage",
            "COM10.zip",
            "LPT.zip",
            "com.zip",
            "auxiliary.zip",
            ".gitkeep",
            "衣装 v1.0.zip",
        ] {
            assert_eq!(safe_filename(name).as_deref(), Some(name), "{name}");
        }
    }

    #[test]
    fn numbered_names_keep_the_extension() {
        assert_eq!(numbered_name("pkg.zip", 1), "pkg.zip");
        assert_eq!(numbered_name("pkg.zip", 2), "pkg (2).zip");
        assert_eq!(numbered_name("pkg.zip", 120), "pkg (120).zip");
        assert_eq!(numbered_name("README", 3), "README (3)");
    }

    #[test]
    fn moving_past_many_taken_names_never_replaces_one() {
        for try_rename in [true, false] {
            let root = tempfile::tempdir().unwrap();
            let dir = root.path().join("424242");
            std::fs::create_dir(&dir).unwrap();
            // The original name and (2) through (60): more than the old limit of 49.
            for index in 1..=60 {
                std::fs::write(
                    dir.join(numbered_name("pkg.zip", index)),
                    format!("old {index}"),
                )
                .unwrap();
            }
            let source = root.path().join("incoming.zip");
            std::fs::write(&source, b"new package").unwrap();
            let placed = move_to_free_name_with(&source, &dir, "pkg.zip", try_rename).unwrap();
            assert_eq!(placed, dir.join("pkg (61).zip"));
            assert_eq!(std::fs::read(&placed).unwrap(), b"new package");
            assert!(!source.exists());
            for index in 1..=60 {
                assert_eq!(
                    std::fs::read_to_string(dir.join(numbered_name("pkg.zip", index))).unwrap(),
                    format!("old {index}")
                );
            }
            assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 61);
        }
    }

    #[test]
    fn concurrent_moves_to_one_name_each_get_their_own_file() {
        for try_rename in [true, false] {
            let root = tempfile::tempdir().unwrap();
            let dir = root.path().join("424242");
            std::fs::create_dir(&dir).unwrap();
            std::fs::write(dir.join("pkg.zip"), b"already here").unwrap();
            let workers = 8;
            let barrier = std::sync::Arc::new(std::sync::Barrier::new(workers));
            let handles: Vec<_> = (0..workers)
                .map(|worker| {
                    let source = root.path().join(format!("source-{worker}.zip"));
                    std::fs::write(&source, vec![b'a' + worker as u8; 32 * 1024]).unwrap();
                    let dir = dir.clone();
                    let barrier = barrier.clone();
                    std::thread::spawn(move || {
                        barrier.wait();
                        (
                            worker,
                            move_to_free_name_with(&source, &dir, "pkg.zip", try_rename).unwrap(),
                        )
                    })
                })
                .collect();
            let mut placed = std::collections::HashSet::new();
            for handle in handles {
                let (worker, path) = handle.join().unwrap();
                assert_eq!(
                    std::fs::read(&path).unwrap(),
                    vec![b'a' + worker as u8; 32 * 1024]
                );
                assert!(placed.insert(path));
            }
            assert_eq!(std::fs::read(dir.join("pkg.zip")).unwrap(), b"already here");
            assert_eq!(std::fs::read_dir(&dir).unwrap().count(), workers + 1);
        }
    }

    #[test]
    fn staging_dir_is_only_the_product_folder_under_downloads() {
        let root = fixture_root("stage");
        let downloads = root.join("Downloads");
        std::fs::create_dir_all(&downloads).unwrap();
        let dir = prepare_staging_dir(&downloads, "424242").unwrap();
        assert_eq!(dir, downloads.join("VRCLibMan").join("424242"));
        assert_eq!(prepare_staging_dir(&downloads, "424242").unwrap(), dir);
        assert!(prepare_staging_dir(&downloads, "..").is_err());
        assert!(prepare_staging_dir(&downloads, "42").is_err());
        assert!(prepare_staging_dir(Path::new("Downloads"), "424242").is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn windows_verbatim_prefix_normalizes_without_canonicalize() {
        assert_eq!(
            without_verbatim_prefix(Path::new(
                r"\\?\C:\Users\someone\Downloads\VRCLibMan\424242"
            )),
            PathBuf::from(r"C:\Users\someone\Downloads\VRCLibMan\424242")
        );
        assert_eq!(
            without_verbatim_prefix(Path::new(r"\\?\UNC\server\share\VRCLibMan\424242")),
            PathBuf::from(r"\\server\share\VRCLibMan\424242")
        );
        let plain = PathBuf::from(r"C:\Users\someone\Downloads\VRCLibMan\424242");
        assert_eq!(without_verbatim_prefix(&plain), plain);
        let unix = PathBuf::from("/tmp/Downloads/VRCLibMan/424242");
        assert_eq!(without_verbatim_prefix(&unix), unix);
    }

    #[cfg(unix)]
    #[test]
    fn staging_dir_does_not_follow_a_linked_folder() {
        let root = fixture_root("stage-link");
        let downloads = root.join("Downloads");
        let pocket = root.join("pocket");
        std::fs::create_dir_all(&downloads).unwrap();
        std::fs::create_dir_all(&pocket).unwrap();
        std::os::unix::fs::symlink(&pocket, downloads.join("VRCLibMan")).unwrap();
        assert!(prepare_staging_dir(&downloads, "424242").is_err());
        assert!(!pocket.join("424242").exists());
        std::fs::remove_file(downloads.join("VRCLibMan")).unwrap();
        let product = downloads.join("VRCLibMan").join("424242");
        std::fs::create_dir_all(downloads.join("VRCLibMan")).unwrap();
        std::os::unix::fs::symlink(&pocket, &product).unwrap();
        assert!(prepare_staging_dir(&downloads, "424242").is_err());
        assert!(std::fs::read_dir(&pocket).unwrap().next().is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Windows のジャンクションは特権なしで作れるので、ここでは飛ばさずに必ず確かめる。
    #[cfg(windows)]
    #[test]
    fn staging_refuses_a_junction_at_either_level_on_windows() {
        let root = fixture_root("stage-junction");
        let downloads = root.join("Downloads");
        let pocket = root.join("pocket");
        std::fs::create_dir_all(&downloads).unwrap();
        std::fs::create_dir_all(&pocket).unwrap();

        // Downloads\VRCLibMan がジャンクション。
        assert!(link_dir(&pocket, &downloads.join("VRCLibMan")));
        assert!(prepare_staging_dir(&downloads, "424242").is_err());
        assert!(!pocket.join("424242").exists());
        unlink_dir(&downloads.join("VRCLibMan"));

        // Downloads\VRCLibMan\<商品ID> がジャンクション。
        std::fs::create_dir_all(downloads.join("VRCLibMan")).unwrap();
        let product = downloads.join("VRCLibMan").join("424242");
        assert!(link_dir(&pocket, &product));
        assert!(prepare_staging_dir(&downloads, "424242").is_err());
        assert!(std::fs::read_dir(&pocket).unwrap().next().is_none());

        // ジャンクションの先に置いたファイルは、商品フォルダ経由でも受け付けない。
        write_file(&pocket.join("body.unitypackage"), b"outside");
        assert!(
            staged_download_ok(&product.join("body.unitypackage"), &downloads, "424242").is_err()
        );
        assert!(
            !staged_download_candidates(&downloads)
                .iter()
                .any(|path| path.ends_with("body.unitypackage"))
        );
        assert_eq!(
            std::fs::read(pocket.join("body.unitypackage")).unwrap(),
            b"outside"
        );
        unlink_dir(&product);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn download_name_keeps_a_real_row_name_and_a_number_takes_the_suggestion() {
        assert_eq!(
            choose_download_name("body.unitypackage", "other.zip"),
            "body.unitypackage"
        );
        assert_eq!(
            choose_download_name("2336025", "folder/body.unitypackage?token=secret"),
            "body.unitypackage"
        );
        assert_eq!(
            choose_download_name("2336025", "../secret.unitypackage"),
            "secret.unitypackage"
        );
        assert_eq!(
            choose_download_name("2336025", "login.html"),
            "received.bin"
        );
        assert_eq!(
            choose_download_name("body .unitypackage", "pack.zip"),
            "pack.zip"
        );
        assert!(!is_packaged_asset(".zip"));
        assert!(!is_packaged_asset("note.txt"));
        assert!(is_packaged_asset("水滴_近く_15分.mp3"));
        assert!(!is_packaged_asset("setup.exe"));
        assert!(!is_packaged_asset("login.html"));
        assert_eq!(
            choose_download_name("テントで雨キャンプ_15分.mp3", "x.bin"),
            "テントで雨キャンプ_15分.mp3"
        );
        assert!(looks_like_login_page(
            b"  <!DOCTYPE html><html><head></head>"
        ));
        assert!(looks_like_login_page(b"\xEF\xBB\xBF<html>"));
        assert!(looks_like_login_page(b"<head><title>login</title>"));
        assert!(!looks_like_login_page(b"PK\x03\x04dummy"));
        assert!(!looks_like_login_page(&[0x1f, 0x8b, 0x08, 0x00]));
        assert!(!looks_like_login_page(b"{ \"asset\": true }"));
    }

    fn probe_product(id: &str) -> crate::model::Product {
        crate::model::Product {
            booth_id: id.into(),
            title: id.into(),
            shop: "S".into(),
            url: format!("https://example.test/{id}"),
            description_snippet: String::new(),
            thumbnail_url: None,
            thumbnail_path: None,
            category: None,
            category_locked: false,
            genre: None,
            genre_locked: false,
            compatible_avatars: Vec::new(),
            unresolved_names: Vec::new(),
            is_generic: false,
            confidence: None,
            links_locked: false,
            user_confirmed: false,
            needs_review: false,
            imported_at: String::new(),
            updated_at: String::new(),
            extracted_at: None,
        }
    }

    fn probe_download(booth_id: &str, filename: &str) -> DownloadFact {
        DownloadFact {
            booth_id: booth_id.into(),
            variation: String::new(),
            filename: filename.into(),
            size_bytes: Some(1),
            downloaded: false,
            local_path: None,
            downloadable_id: None,
        }
    }

    #[test]
    fn probe_remote_for_products_only_touches_requested_ids() {
        use crate::view::Snapshot;

        let root = fixture_root("probe-products");
        let remote = root.join("remote");
        let booth_a = "424242";
        let booth_b = "525252";
        std::fs::create_dir_all(remote.join(booth_a)).unwrap();
        std::fs::write(remote.join(booth_a).join("a.zip"), b"a").unwrap();
        let mut snapshot = Snapshot {
            purchased_editions: HashMap::new(),
            manual_editions: HashMap::new(),
            products: vec![probe_product(booth_a), probe_product(booth_b)],
            files: Vec::new(),
            avatars: Vec::new(),
            base_bodies: Vec::new(),
            links: Vec::new(),
            variations: Vec::new(),
            download_rows: vec![
                probe_download(booth_a, "a.zip"),
                probe_download(booth_b, "b.zip"),
            ],
            placed_downloads: Vec::new(),
            product_flags: Vec::new(),
            default_account_id: "default".into(),
            file_watches: std::collections::HashMap::new(),
            file_account_owners: std::collections::HashMap::new(),
            file_account_downloads: std::collections::HashMap::new(),
            account_badges: std::collections::HashMap::new(),
            remote_configured: false,
            remote_checked: false,
            remote_reachable: false,
        };
        let probes =
            probe_remote_for_products(&mut snapshot, remote.to_str().unwrap(), &[booth_a.into()]);
        assert_eq!(probes.len(), 1);
        assert!(probes[0].remote_checked);
        assert!(probes[0].remote_reachable);
        let a = snapshot
            .placed_downloads
            .iter()
            .find(|row| row.booth_id == booth_a)
            .unwrap();
        assert_eq!(a.state, FilePlace::Remote);
        let b = snapshot
            .placed_downloads
            .iter()
            .find(|row| row.booth_id == booth_b)
            .unwrap();
        assert_eq!(b.state, FilePlace::Missing);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn probe_remote_for_products_marks_unreachable_without_hanging() {
        use crate::view::Snapshot;

        let mut snapshot = Snapshot {
            purchased_editions: HashMap::new(),
            manual_editions: HashMap::new(),
            products: Vec::new(),
            files: Vec::new(),
            avatars: Vec::new(),
            base_bodies: Vec::new(),
            links: Vec::new(),
            variations: Vec::new(),
            download_rows: vec![probe_download("424242", "a.zip")],
            placed_downloads: Vec::new(),
            product_flags: Vec::new(),
            default_account_id: "default".into(),
            file_watches: std::collections::HashMap::new(),
            file_account_owners: std::collections::HashMap::new(),
            file_account_downloads: std::collections::HashMap::new(),
            account_badges: std::collections::HashMap::new(),
            remote_configured: false,
            remote_checked: false,
            remote_reachable: false,
        };
        let dead = Instant::now();
        let probes = probe_remote_for_products(
            &mut snapshot,
            "/tmp/vrclibman-no-such-remote-root",
            &["424242".into()],
        );
        assert_eq!(probes.len(), 1);
        assert!(probes[0].remote_checked);
        assert!(!probes[0].remote_reachable);
        assert!(dead.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn programs_scripts_and_shortcuts_run_when_opened_and_assets_do_not() {
        for name in [
            "Setup.exe",
            "setup.EXE",
            "run.bat",
            "install.cmd",
            "tool.msi",
            "update.msu",
            "viewer.scr",
            "readme.lnk",
            "site.url",
            "script.ps1",
            "macro.vbs",
            "helper.js",
            "page.hta",
            "addon.py",
            "Tool.app",
            "start.command",
            "installer.pkg",
            "launcher.desktop",
            "Tool.AppImage",
            "build.sh",
            "library.jar",
            "tool.exe.",
            "tool.exe ",
            "tool.exe. .",
            "body.unitypackage.exe",
            "写真.png.lnk",
            ".exe",
            ".bat",
            ".lnk",
            ".command",
            ". .exe",
            "説明書.html",
            "readme.HTM",
            "page.xhtml",
            "saved.mht",
            "saved.mhtml",
            "icon.svg",
            "disk.iso",
            "disk.vhdx",
            "addin.xll",
        ] {
            assert!(
                runs_when_opened(Path::new("/library/123456").join(name).as_path()),
                "{name}"
            );
        }
        for name in [
            "body.unitypackage",
            "body.zip",
            "body.rar",
            "body.7z",
            "avatar.vrm",
            "model.fbx",
            "model.blend",
            "texture.psd",
            "texture.png",
            "readme.txt",
            "manual.pdf",
            "notes.md",
            "exe",
            "bat",
            ".gitignore",
            "tool.exe.zip",
            "page.html.zip",
            "My Tool",
            "123456",
        ] {
            assert!(
                !runs_when_opened(Path::new("/library/123456").join(name).as_path()),
                "{name}"
            );
        }
    }

    #[test]
    fn the_shape_of_a_staged_path_is_read_without_opening_it() {
        let dir = tempfile::tempdir().unwrap();
        let downloads = dir.path().join("Downloads");
        std::fs::create_dir_all(&downloads).unwrap();
        // Nothing exists below the downloads folder: only the text is compared.
        assert!(staged_download_shaped(
            &downloads.join("VRCLibMan/900001/body.zip"),
            &downloads,
            "900001"
        ));
        assert!(
            staged_download_ok(
                &downloads.join("VRCLibMan/900001/body.zip"),
                &downloads,
                "900001"
            )
            .is_err()
        );
        for (path, id) in [
            (downloads.join("VRCLibMan/900001/body.zip"), "900002"),
            (downloads.join("VRCLibMan/900001/sub/body.zip"), "900001"),
            (downloads.join("VRCLibMan/900001"), "900001"),
            (downloads.join("Other/900001/body.zip"), "900001"),
            (
                downloads.join("VRCLibMan/900001/../900001/body.zip"),
                "900001",
            ),
            (dir.path().join("VRCLibMan/900001/body.zip"), "900001"),
            (PathBuf::from("VRCLibMan/900001/body.zip"), "900001"),
            (
                PathBuf::from(r"\\files.example.test\share\VRCLibMan\900001\body.zip"),
                "900001",
            ),
            (
                PathBuf::from("//files.example.test/share/VRCLibMan/900001/body.zip"),
                "900001",
            ),
        ] {
            assert!(
                !staged_download_shaped(&path, &downloads, id),
                "{}",
                path.display()
            );
        }
    }

    #[cfg(windows)]
    const BROWSER_MARK: &[u8] = b"[ZoneTransfer]\r\nZoneId=3\r\nReferrerUrl=https://shop.example.test/\r\nHostUrl=https://files.example.test/pkg.zip\r\n";

    #[cfg(windows)]
    #[test]
    fn a_received_file_is_marked_as_from_the_internet_without_an_address() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("pkg.zip");
        std::fs::write(&file, b"asset").unwrap();
        assert_eq!(zone_mark(&file), None);
        mark_from_internet(&file);
        assert_eq!(
            zone_mark(&file).as_deref(),
            Some(&b"[ZoneTransfer]\r\nZoneId=3\r\n"[..])
        );
        // The file itself is untouched, and no file is created next to it.
        assert_eq!(std::fs::read(&file).unwrap(), b"asset");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        // A mark a browser wrote stays as it is.
        let browsed = dir.path().join("browsed.zip");
        std::fs::write(&browsed, b"asset").unwrap();
        std::fs::write(zone_stream(&browsed), BROWSER_MARK).unwrap();
        mark_from_internet(&browsed);
        assert_eq!(zone_mark(&browsed).as_deref(), Some(BROWSER_MARK));
        // A missing file is not created by marking it.
        let missing = dir.path().join("missing.zip");
        mark_from_internet(&missing);
        carry_internet_mark(&browsed, &missing);
        assert!(!missing.exists());
        // A folder is left alone.
        mark_from_internet(dir.path());
        assert_eq!(zone_mark(dir.path()), None);
    }

    #[cfg(windows)]
    #[test]
    fn a_copy_keeps_the_mark_of_its_source_and_an_unmarked_file_stays_unmarked() {
        let dir = tempfile::tempdir().unwrap();
        let marked = dir.path().join("marked.zip");
        let plain = dir.path().join("plain.zip");
        std::fs::write(&marked, b"asset").unwrap();
        std::fs::write(&plain, b"plain").unwrap();
        std::fs::write(zone_stream(&marked), BROWSER_MARK).unwrap();

        // Moving to the library: the rename keeps the mark, the copy (another volume) carries it.
        for (try_rename, name) in [(true, "renamed"), (false, "copied")] {
            let source = dir.path().join(format!("{name}.part"));
            std::fs::write(&source, b"asset").unwrap();
            std::fs::write(zone_stream(&source), BROWSER_MARK).unwrap();
            let library = dir.path().join(name);
            std::fs::create_dir_all(&library).unwrap();
            let placed = move_to_free_name_with(&source, &library, "pkg.zip", try_rename).unwrap();
            assert_eq!(zone_mark(&placed).as_deref(), Some(BROWSER_MARK), "{name}");
            assert_eq!(std::fs::read(&placed).unwrap(), b"asset");
            assert!(!source.exists());
            let source = dir.path().join(format!("{name}-plain.part"));
            std::fs::write(&source, b"plain").unwrap();
            let placed =
                move_to_free_name_with(&source, &library, "plain.zip", try_rename).unwrap();
            assert_eq!(zone_mark(&placed), None, "{name}");
        }

        // The manual copies, with and without replacing, and automatic sync.
        let remote = dir.path().join("remote");
        std::fs::create_dir_all(&remote).unwrap();
        let (pushed, outcome) = push_file(&marked, &remote, "900001", "marked.zip", false).unwrap();
        assert_eq!(outcome, CopyOutcome::Copied);
        assert_eq!(zone_mark(&pushed).as_deref(), Some(BROWSER_MARK));
        std::fs::write(&pushed, b"older file").unwrap();
        let (pushed, outcome) = push_file(&marked, &remote, "900001", "marked.zip", true).unwrap();
        assert_eq!(outcome, CopyOutcome::Copied);
        assert_eq!(std::fs::read(&pushed).unwrap(), b"asset");
        assert_eq!(zone_mark(&pushed).as_deref(), Some(BROWSER_MARK));
        let (pushed, _) = push_file(&plain, &remote, "900001", "plain.zip", false).unwrap();
        assert_eq!(zone_mark(&pushed), None);
        // Replacing a marked file with an unmarked one leaves no mark behind.
        let (pushed, _) = push_file(&plain, &remote, "900001", "marked.zip", true).unwrap();
        assert_eq!(std::fs::read(&pushed).unwrap(), b"plain");
        assert_eq!(zone_mark(&pushed), None);
        assert_eq!(
            push_missing_file(&marked, &remote, "900002", "marked.zip").unwrap(),
            CopyOutcome::Copied
        );
        assert_eq!(
            zone_mark(&remote.join("900002/marked.zip")).as_deref(),
            Some(BROWSER_MARK)
        );
        assert_eq!(
            push_missing_file(&plain, &remote, "900002", "plain.zip").unwrap(),
            CopyOutcome::Copied
        );
        assert_eq!(zone_mark(&remote.join("900002/plain.zip")), None);
        // No temporary file is left behind by any of the copies.
        for folder in ["900001", "900002"] {
            let names: Vec<String> = std::fs::read_dir(remote.join(folder))
                .unwrap()
                .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                .collect();
            assert!(
                names.iter().all(|name| !name.starts_with("~vrclibman-")),
                "{names:?}"
            );
        }
        // The source keeps its own mark.
        assert_eq!(zone_mark(&marked).as_deref(), Some(BROWSER_MARK));
    }

    #[cfg(windows)]
    #[test]
    fn an_oversized_or_empty_mark_is_not_carried() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.zip");
        let copy = dir.path().join("copy.zip");
        std::fs::write(&source, b"asset").unwrap();
        std::fs::write(&copy, b"asset").unwrap();
        std::fs::write(
            zone_stream(&source),
            vec![b'a'; ZONE_MARK_LIMIT as usize + 1],
        )
        .unwrap();
        carry_internet_mark(&source, &copy);
        assert_eq!(zone_mark(&copy), None);
        std::fs::write(zone_stream(&source), b"").unwrap();
        carry_internet_mark(&source, &copy);
        assert_eq!(zone_mark(&copy), None);
    }

    /// Other systems have no such stream: marking writes nothing and creates no file.
    #[cfg(not(windows))]
    #[test]
    fn the_internet_mark_does_nothing_outside_windows() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.zip");
        let copy = dir.path().join("copy.zip");
        std::fs::write(&source, b"asset").unwrap();
        std::fs::write(&copy, b"asset").unwrap();
        mark_from_internet(&source);
        carry_internet_mark(&source, &copy);
        mark_from_internet(&dir.path().join("missing.zip"));
        assert_eq!(std::fs::read(&source).unwrap(), b"asset");
        assert_eq!(std::fs::read(&copy).unwrap(), b"asset");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }
}
