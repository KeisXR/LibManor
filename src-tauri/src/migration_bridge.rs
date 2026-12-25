//! VRCLibMan 中継版から LibManor への明示移行コマンド。
//!
//! 通常のアプリ内更新（`updater.rs`）とは独立した専用経路で `migration-v1.json` を確認し、
//! - Windows x64: 署名検証済み NSIS インストーラをユーザー専用の安全な一時場所へ新規作成し、
//!   `Zone.Identifier` (`ZoneId=3`) の付与・差替対策・再検証のうえで対話的新規導入を起動し、
//!   起動成功後のみ VRCLibMan の通常終了を要求する。
//! - macOS aarch64: 固定の公式 GitHub 該当タグ配布ページを開き、ユーザー自身で DMG を導入する。

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_updater::UpdaterExt;
use url::Url;

use crate::library_migration::OLD_ID as EXPECTED_IDENTIFIER;
const BRIDGE_PLUGIN_KEY: &str = "libmanor-bridge";
const MIGRATION_ENDPOINT: &str =
    "https://github.com/KeisXR/LibManor/releases/latest/download/migration-v1.json";
const RELEASES_DOWNLOAD_BASE: &str = "https://github.com/KeisXR/LibManor/releases/download";
#[cfg_attr(
    not(all(target_os = "macos", target_arch = "aarch64")),
    allow(dead_code)
)]
const RELEASES_TAG_BASE: &str = "https://github.com/KeisXR/LibManor/releases/tag";
const CHECK_TIMEOUT: Duration = Duration::from_secs(30);
#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(15 * 60);

static MIGRATION_RUNNING: AtomicBool = AtomicBool::new(false);
pub(crate) const BUSY: &str = "LibManor への移行を準備しています。完了までお待ちください。";

pub(crate) fn running() -> bool {
    MIGRATION_RUNNING.load(Ordering::SeqCst)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Platform {
    WindowsX64,
    MacosAarch64,
}

impl Platform {
    fn from_os_arch(os: &str, arch: &str) -> Option<Self> {
        match (os, arch) {
            ("windows", "x86_64") => Some(Self::WindowsX64),
            ("macos", "aarch64") => Some(Self::MacosAarch64),
            _ => None,
        }
    }

    fn current() -> Result<Self, String> {
        Self::from_os_arch(std::env::consts::OS, std::env::consts::ARCH).ok_or_else(|| {
            "この環境は LibManor への移行に対応していません。Windows x64 または Apple Silicon Mac でご利用ください。"
                .to_string()
        })
    }
}

fn validate_config(config: &tauri::Config) -> Result<(), String> {
    if config.identifier != EXPECTED_IDENTIFIER {
        return Err("このアプリでは LibManor への移行機能を利用できません。".into());
    }
    if config.plugins.0.get(BRIDGE_PLUGIN_KEY) != Some(&serde_json::Value::Bool(true)) {
        return Err("このビルドでは LibManor への移行機能は有効になっていません。".into());
    }
    let updater = config
        .plugins
        .0
        .get("updater")
        .ok_or_else(|| "移行先の署名検証設定が見つかりません。".to_string())?;
    let has_pubkey = updater
        .get("pubkey")
        .and_then(|value| value.as_str())
        .is_some_and(|key| !key.trim().is_empty());
    if !has_pubkey {
        return Err("移行先の署名検証に必要な公開鍵が設定されていません。".into());
    }
    if updater.get("requireSignedVersion") != Some(&serde_json::Value::Bool(true)) {
        return Err("移行先のバージョン署名検証設定が無効のため開始できません。".into());
    }
    Ok(())
}

/// 移行先の配布版として正規の `MAJOR.MINOR.PATCH` のみを受け入れる。
fn parse_release_version(raw: &str) -> Option<(u64, u64, u64)> {
    let mut parts = raw.split('.');
    let major = parse_numeric_part(parts.next()?)?;
    let minor = parse_numeric_part(parts.next()?)?;
    let patch = parse_numeric_part(parts.next()?)?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

fn parse_numeric_part(part: &str) -> Option<u64> {
    if part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    if part.len() > 1 && part.starts_with('0') {
        return None;
    }
    part.parse::<u64>().ok()
}

/// 実行中アプリの版番号を解析する（開発版の接尾辞がある場合も安全に比較できるよう考慮）。
fn parse_current_version(raw: &str) -> Option<((u64, u64, u64), bool)> {
    let without_build = raw.split_once('+').map_or(raw, |(before, _)| before);
    let (core, is_prerelease) = match without_build.split_once('-') {
        Some((before, pre)) if !pre.is_empty() => (before, true),
        Some(_) => return None,
        None => (without_build, false),
    };
    Some((parse_release_version(core)?, is_prerelease))
}

fn is_strictly_newer(current: &str, target: &str) -> Result<bool, String> {
    let (current_core, current_prerelease) = parse_current_version(current)
        .ok_or_else(|| "現在のアプリのバージョンを確認できませんでした。".to_string())?;
    let target_core = parse_release_version(target)
        .ok_or_else(|| "移行先のバージョン形式が正しくありません。".to_string())?;
    Ok(target_core > current_core || (target_core == current_core && current_prerelease))
}

fn expected_download_url(platform: Platform, version: &str) -> Result<String, String> {
    if parse_release_version(version).is_none() {
        return Err("移行先のバージョン形式が正しくありません。".into());
    }
    let asset = match platform {
        Platform::WindowsX64 => format!("LibManor_{version}_x64-setup.exe"),
        Platform::MacosAarch64 => format!("LibManor_{version}_aarch64.app.tar.gz"),
    };
    Ok(format!("{RELEASES_DOWNLOAD_BASE}/v{version}/{asset}"))
}

#[cfg_attr(
    not(all(target_os = "macos", target_arch = "aarch64")),
    allow(dead_code)
)]
fn macos_release_page_url(version: &str) -> Result<String, String> {
    if parse_release_version(version).is_none() {
        return Err("移行先のバージョン形式が正しくありません。".into());
    }
    let expected = format!("{RELEASES_TAG_BASE}/v{version}");
    let parsed = Url::parse(&expected)
        .map_err(|_| "LibManor の配布ページ URL を確認できませんでした。".to_string())?;
    if parsed.scheme() != "https"
        || parsed.host_str() != Some("github.com")
        || parsed.port().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || parsed.as_str() != expected
    {
        return Err("LibManor の配布ページ URL が想定と一致しません。".into());
    }
    Ok(expected)
}

fn validate_migration_target(
    platform: Platform,
    current_version: &str,
    target_version: &str,
    download_url: &Url,
) -> Result<(), String> {
    if !is_strictly_newer(current_version, target_version)? {
        return Err("移行先のバージョンが現在のバージョン以下です。古いバージョンや同じバージョンへは移行できません。".into());
    }
    let expected = expected_download_url(platform, target_version)?;
    if download_url.scheme() != "https"
        || download_url.host_str() != Some("github.com")
        || download_url.port().is_some()
        || !download_url.username().is_empty()
        || download_url.password().is_some()
        || download_url.query().is_some()
        || download_url.fragment().is_some()
        || download_url.as_str() != expected
    {
        return Err(
            "移行先の配布 URL が公式のリリース形式と一致しません。安全のため停止しました。".into(),
        );
    }
    Ok(())
}

struct RunGuard {
    flag: &'static AtomicBool,
    keep_locked: bool,
}

impl RunGuard {
    fn acquire() -> Result<Self, String> {
        Self::acquire_flag(&MIGRATION_RUNNING)
    }

    fn acquire_flag(flag: &'static AtomicBool) -> Result<Self, String> {
        flag.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .map(|_| Self {
                flag,
                keep_locked: false,
            })
            .map_err(|_| {
                "LibManor への移行はすでに進行中です。終わってからやり直してください。".into()
            })
    }

    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    fn keep_locked(mut self) {
        self.keep_locked = true;
    }
}

impl Drop for RunGuard {
    fn drop(&mut self) {
        if !self.keep_locked {
            self.flag.store(false, Ordering::SeqCst);
        }
    }
}

fn updater_busy<R: Runtime>(app: &AppHandle<R>) -> bool {
    let Some(state) = app.try_state::<crate::updater::UpdateState>() else {
        return false;
    };
    match state.status() {
        Ok(status) => matches!(
            status.phase,
            crate::updater::Phase::Checking
                | crate::updater::Phase::Downloading
                | crate::updater::Phase::Installing
        ),
        Err(_) => true,
    }
}

fn app_jobs_busy<R: Runtime>(app: &AppHandle<R>) -> bool {
    let extract_running = app
        .try_state::<crate::AppState>()
        .is_some_and(|state| state.extract_running.load(Ordering::SeqCst));
    let sync_running = app
        .try_state::<crate::project_sync::ProjectSyncState>()
        .is_some_and(|state| state.has_active_foreground_progress());
    extract_running
        || sync_running
        || crate::browser::library_walk_running()
        || crate::browser::purchase_walk_running()
        || crate::browser::download_job_armed()
}

fn ensure_unity_idle<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    // Import confirmations and set reviews are kept in memory. The progress
    // strip can already be idle while the user or the editor is deciding.
    if app
        .try_state::<crate::unity_handoff::Registry>()
        .is_some_and(|s| s.has_pending_work())
    {
        return Err("Unity への受け渡しを完了するか、中止してから移行を始めてください。".into());
    }
    if app
        .try_state::<crate::avatar_set::Inbox>()
        .is_some_and(|s| s.has_pending_work())
    {
        return Err(
            "アバターから作成中のマイセットを保存するか、閉じてから移行を始めてください。".into(),
        );
    }
    Ok(())
}

fn ensure_no_conflicts<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    ensure_unity_idle(app)?;
    if updater_busy(app) {
        return Err(
            "通常のアプリ更新が進行中です。終わってから LibManor への移行を始めてください。".into(),
        );
    }
    if app_jobs_busy(app) {
        return Err(
            "分類・インポート・ダウンロード・同期が終わってから LibManor への移行を始めてください。"
                .into(),
        );
    }
    Ok(())
}

fn migration_update_error(context: &str, error: &tauri_plugin_updater::Error) -> String {
    use tauri_plugin_updater::Error;
    let detail = match error {
        Error::ReleaseNotFound => {
            "LibManor の移行情報が見つかりません。時間をおいてもう一度お試しください。"
        }
        Error::TargetNotFound(_) | Error::TargetsNotFound(_) => {
            "この OS・CPU 向けの LibManor 配布情報が見つかりません。"
        }
        Error::Minisign(_)
        | Error::Base64(_)
        | Error::SignatureUtf8(_)
        | Error::SignedVersionMismatch { .. }
        | Error::MissingSignedVersion => {
            "署名またはバージョンの検証に失敗しました。安全のため停止しました。"
        }
        Error::Reqwest(_) | Error::Network(_) => {
            "ネットワーク接続を確認して、もう一度お試しください。"
        }
        _ => {
            "時間をおいてもう一度お試しください。解決しない場合は GitHub Releases から手動で導入してください。"
        }
    };
    format!("{context}。{detail}")
}

#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
fn open_macos_release_page<R: Runtime>(
    app: &AppHandle<R>,
    release_url: &str,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(release_url, None::<&str>)
        .map_err(|_| "LibManor の配布ページを開けませんでした。".to_string())
}

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
fn request_normal_exit<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    std::thread::spawn(move || {
        // コマンドの成功応答を画面へ返してから通常終了する。
        std::thread::sleep(Duration::from_millis(150));
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            crate::presence::remove_tray(&handle);
            handle.exit(0);
        });
    });
}

#[cfg(windows)]
#[cfg_attr(not(target_arch = "x86_64"), allow(dead_code))]
mod windows_installer {
    use std::fmt::Write as _;
    use std::fs::{self, File, OpenOptions};
    use std::io::{Read, Write};
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::time::{Duration, SystemTime};

    use sha2::{Digest, Sha256};

    use super::parse_release_version;

    const BRIDGE_SUBDIR: &str = "libmanor-migration";
    const INTERNET_ZONE: &[u8] = b"[ZoneTransfer]\r\nZoneId=3\r\n";
    const ZONE_READ_LIMIT: u64 = 1024;
    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const STALE_RUN_AGE: Duration = Duration::from_secs(60 * 60);

    pub(super) struct StagedInstaller {
        pub(super) bridge_dir: PathBuf,
        pub(super) run_dir: PathBuf,
        pub(super) exe_path: PathBuf,
        // `FILE_SHARE_READ` のみ許可して保持し、起動直前までの書換・削除・差替を防ぐ。
        lock_file: Option<File>,
        keep_on_drop: bool,
    }

    impl Drop for StagedInstaller {
        fn drop(&mut self) {
            self.lock_file.take();
            if !self.keep_on_drop {
                let _ = fs::remove_file(&self.exe_path);
                let _ = fs::remove_dir(&self.run_dir);
            }
        }
    }

    fn is_reparse_or_link(meta: &fs::Metadata) -> bool {
        meta.file_type().is_symlink()
            || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0)
    }

    fn ensure_safe_dir(path: &Path) -> Result<(), String> {
        let meta = fs::symlink_metadata(path)
            .map_err(|_| "安全な一時フォルダを確認できませんでした。".to_string())?;
        if !meta.is_dir() || is_reparse_or_link(&meta) {
            return Err("安全な一時フォルダを確認できませんでした。".into());
        }
        Ok(())
    }

    pub(super) fn zone_stream_path(path: &Path) -> PathBuf {
        let mut name = path.as_os_str().to_os_string();
        name.push(":Zone.Identifier");
        PathBuf::from(name)
    }

    fn cleanup_stale_runs(bridge_dir: &Path, now: SystemTime) {
        if ensure_safe_dir(bridge_dir).is_err() {
            return;
        }
        let Ok(entries) = fs::read_dir(bridge_dir) else {
            return;
        };
        for entry in entries.flatten() {
            let run_path = entry.path();
            let Some(name) = run_path.file_name().and_then(|value| value.to_str()) else {
                continue;
            };
            if !name.starts_with("run-") {
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(&run_path) else {
                continue;
            };
            if !meta.is_dir() || is_reparse_or_link(&meta) {
                continue;
            }
            let stale = meta
                .modified()
                .ok()
                .and_then(|modified| now.duration_since(modified).ok())
                .is_some_and(|age| age >= STALE_RUN_AGE);
            if !stale {
                continue;
            }
            if let Ok(children) = fs::read_dir(&run_path) {
                for child in children.flatten() {
                    let child_path = child.path();
                    let Some(file_name) = child_path.file_name().and_then(|value| value.to_str())
                    else {
                        continue;
                    };
                    if !(file_name.starts_with("LibManor_")
                        && file_name.ends_with("_x64-setup.exe"))
                    {
                        continue;
                    }
                    if fs::symlink_metadata(&child_path).is_ok_and(|child_meta| {
                        child_meta.is_file() && !is_reparse_or_link(&child_meta)
                    }) {
                        let _ = fs::remove_file(&child_path);
                    }
                }
            }
            let _ = fs::remove_dir(&run_path);
        }
    }

    fn prepare_run_dir(base_dir: &Path) -> Result<(PathBuf, PathBuf), String> {
        if let Err(err) = fs::symlink_metadata(base_dir) {
            if err.kind() == std::io::ErrorKind::NotFound {
                fs::create_dir_all(base_dir)
                    .map_err(|_| "一時ファイルの保存先を作成できませんでした。".to_string())?;
            } else {
                return Err("一時ファイルの保存先を確認できませんでした。".into());
            }
        }
        ensure_safe_dir(base_dir)?;

        let bridge_dir = base_dir.join(BRIDGE_SUBDIR);
        if let Err(err) = fs::create_dir(&bridge_dir)
            && err.kind() != std::io::ErrorKind::AlreadyExists
        {
            return Err("移行用の一時フォルダを作成できませんでした。".into());
        }
        ensure_safe_dir(&bridge_dir)?;
        cleanup_stale_runs(&bridge_dir, SystemTime::now());

        let mut nonce = [0u8; 16];
        getrandom::fill(&mut nonce)
            .map_err(|_| "移行用の一時フォルダ名を生成できませんでした。".to_string())?;
        let mut dir_name = String::with_capacity(4 + 32);
        dir_name.push_str("run-");
        for byte in nonce {
            let _ = write!(&mut dir_name, "{byte:02x}");
        }
        let run_dir = bridge_dir.join(dir_name);
        fs::create_dir(&run_dir)
            .map_err(|_| "移行用の一時フォルダを新規作成できませんでした。".to_string())?;
        ensure_safe_dir(&run_dir)?;
        Ok((bridge_dir, run_dir))
    }

    pub(super) fn stage_and_verify(
        base_dir: &Path,
        version: &str,
        bytes: &[u8],
        verify_signature: impl FnOnce(&[u8]) -> Result<(), String>,
    ) -> Result<StagedInstaller, String> {
        if parse_release_version(version).is_none() {
            return Err("移行先のバージョン形式が正しくありません。".into());
        }
        if bytes.len() < 2 || !bytes.starts_with(b"MZ") {
            return Err("取得したインストーラの形式が正しくありません。".into());
        }
        let expected_hash = Sha256::digest(bytes);
        let (bridge_dir, run_dir) = prepare_run_dir(base_dir)?;
        let exe_path = run_dir.join(format!("LibManor_{version}_x64-setup.exe"));
        let mut staged = StagedInstaller {
            bridge_dir,
            run_dir,
            exe_path,
            lock_file: None,
            // We only own the file once create_new succeeds.
            keep_on_drop: true,
        };

        {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .share_mode(0)
                .open(&staged.exe_path)
                .map_err(|_| "インストーラの保存先を新規作成できませんでした。".to_string())?;
            staged.keep_on_drop = false;
            file.write_all(bytes)
                .map_err(|_| "インストーラを書き込めませんでした。".to_string())?;
            file.sync_all()
                .map_err(|_| "インストーラの書き込みを確定できませんでした。".to_string())?;
        }

        let pre_meta = fs::symlink_metadata(&staged.exe_path)
            .map_err(|_| "インストーラを確認できませんでした。".to_string())?;
        if !pre_meta.is_file() || is_reparse_or_link(&pre_meta) {
            return Err("インストーラの保存先が不正です。安全のため停止しました。".into());
        }

        {
            let mut zone = OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .share_mode(0)
                .open(zone_stream_path(&staged.exe_path))
                .map_err(|_| {
                    "インストーラにセキュリティ情報を付与できませんでした。".to_string()
                })?;
            zone.write_all(INTERNET_ZONE).map_err(|_| {
                "インストーラにセキュリティ情報を書き込めませんでした。".to_string()
            })?;
            zone.sync_all().map_err(|_| {
                "インストーラのセキュリティ情報を確定できませんでした。".to_string()
            })?;
        }

        let mut lock_file = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&staged.exe_path)
            .map_err(|_| "インストーラを再検証できませんでした。".to_string())?;

        let meta = lock_file
            .metadata()
            .map_err(|_| "インストーラの状態を確認できませんでした。".to_string())?;
        if !meta.is_file() || is_reparse_or_link(&meta) || meta.len() != bytes.len() as u64 {
            return Err(
                "インストーラの整合性を確認できませんでした。安全のため停止しました。".into(),
            );
        }

        let mut disk_bytes = Vec::with_capacity(bytes.len());
        (&mut lock_file)
            .take(bytes.len() as u64 + 1)
            .read_to_end(&mut disk_bytes)
            .map_err(|_| "インストーラを再読み込みできませんでした。".to_string())?;
        if disk_bytes.len() != bytes.len()
            || Sha256::digest(&disk_bytes) != expected_hash
            || disk_bytes != bytes
        {
            return Err("インストーラの内容が一致しません。安全のため停止しました。".into());
        }
        verify_signature(&disk_bytes)?;

        let mut zone_bytes = Vec::new();
        File::open(zone_stream_path(&staged.exe_path))
            .map_err(|_| "インストーラのセキュリティ情報を確認できませんでした。".to_string())?
            .take(ZONE_READ_LIMIT)
            .read_to_end(&mut zone_bytes)
            .map_err(|_| "インストーラのセキュリティ情報を読み取れませんでした。".to_string())?;
        if zone_bytes != INTERNET_ZONE {
            return Err(
                "インストーラのセキュリティ情報が一致しません。安全のため停止しました。".into(),
            );
        }

        ensure_safe_dir(base_dir)?;
        ensure_safe_dir(&staged.bridge_dir)?;
        ensure_safe_dir(&staged.run_dir)?;

        staged.lock_file = Some(lock_file);
        Ok(staged)
    }

    pub(super) fn launch_interactive(mut staged: StagedInstaller) -> Result<(), String> {
        // `/UPDATE` や `/S`・`/P` 等のサイレント指定は渡さず、対話的な新規導入として起動する。
        let child = Command::new(&staged.exe_path)
            .current_dir(&staged.run_dir)
            .spawn()
            .map_err(|_| "LibManor のインストーラを起動できませんでした。".to_string())?;
        staged.keep_on_drop = true;
        staged.lock_file.take();
        drop(child);
        Ok(())
    }
}

#[tauri::command]
pub(crate) async fn start_libmanor_migration(
    app: tauri::AppHandle,
    view: tauri::Webview,
) -> Result<(), String> {
    crate::commands::trusted_updater(&view)?;
    if app.try_state::<crate::AppState>().is_none() {
        return Err("通常の起動が完了してから移行を始めてください。".into());
    }
    validate_config(app.config())?;
    let platform = Platform::current()?;
    let guard = RunGuard::acquire()?;
    ensure_no_conflicts(&app)?;

    let current_version = app.package_info().version.to_string();
    if parse_current_version(&current_version).is_none() {
        return Err("現在のアプリのバージョンを確認できませんでした。".into());
    }

    let endpoint = Url::parse(MIGRATION_ENDPOINT)
        .map_err(|_| "移行情報の取得先 URL が不正です。".to_string())?;
    let update = app
        .updater_builder()
        .endpoints(vec![endpoint])
        .map_err(|err| migration_update_error("移行先を確認できませんでした", &err))?
        .timeout(CHECK_TIMEOUT)
        .build()
        .map_err(|err| migration_update_error("移行先を確認できませんでした", &err))?
        .check()
        .await
        .map_err(|err| migration_update_error("移行先を確認できませんでした", &err))?
        .ok_or_else(|| {
            "移行できる新しいバージョンの LibManor が見つかりませんでした。".to_string()
        })?;

    if update.current_version != current_version {
        return Err(
            "現在のアプリのバージョンと移行情報が一致しません。安全のため停止しました。".into(),
        );
    }
    validate_migration_target(
        platform,
        &current_version,
        &update.version,
        &update.download_url,
    )?;

    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        let _ = platform;
        ensure_no_conflicts(&app)?;
        let mut update = update;
        update.timeout = Some(DOWNLOAD_TIMEOUT);
        let bytes = update.download(|_, _| {}, || {}).await.map_err(|err| {
            migration_update_error("LibManor のインストーラを取得できませんでした", &err)
        })?;

        ensure_no_conflicts(&app)?;
        let base_dir = app
            .path()
            .app_local_data_dir()
            .map_err(|_| "一時ファイルの保存先を取得できませんでした。".to_string())?;
        let version = update.version.clone();
        let app_for_launch = app.clone();

        tauri::async_runtime::spawn_blocking(move || {
            let staged =
                windows_installer::stage_and_verify(&base_dir, &version, &bytes, |disk_bytes| {
                    update.verify(disk_bytes).map_err(|err| {
                        migration_update_error("インストーラの再検証に失敗しました", &err)
                    })
                })?;
            ensure_no_conflicts(&app_for_launch)?;
            windows_installer::launch_interactive(staged)
        })
        .await
        .map_err(|_| "LibManor のインストーラ準備が中断されました。".to_string())??;

        guard.keep_locked();
        request_normal_exit(&app);
        Ok(())
    }

    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        let _ = platform;
        ensure_no_conflicts(&app)?;
        let release_url = macos_release_page_url(&update.version)?;
        open_macos_release_page(&app, &release_url)?;
        drop(guard);
        Ok(())
    }

    #[cfg(not(any(
        all(target_os = "windows", target_arch = "x86_64"),
        all(target_os = "macos", target_arch = "aarch64")
    )))]
    {
        let _ = (platform, update, guard);
        Err(
            "この環境は LibManor への移行に対応していません。Windows x64 または Apple Silicon Mac でご利用ください。"
                .into(),
        )
    }
}

#[cfg(test)]
pub(crate) fn assert_pending_blocks_migration<T: Send + Sync + 'static>(
    state: T,
    finish: impl FnOnce(&T),
) {
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    assert!(app.manage(state));
    assert_eq!(
        ensure_no_conflicts(app.handle()).unwrap_err(),
        ensure_unity_idle(app.handle()).unwrap_err()
    );
    finish(&app.state::<T>());
    assert!(ensure_unity_idle(app.handle()).is_ok());
}

#[cfg(test)]
mod tests {
    use super::*;

    fn apply_valid_bridge_config(config: &mut tauri::Config) {
        config.identifier = EXPECTED_IDENTIFIER.into();
        config
            .plugins
            .0
            .insert(BRIDGE_PLUGIN_KEY.into(), serde_json::Value::Bool(true));
        config.plugins.0.insert(
            "updater".into(),
            serde_json::json!({
                "pubkey": include_str!("../test-fixtures/updater/public-key.txt").trim(),
                "endpoints": ["https://example.invalid/latest.json"],
                "requireSignedVersion": true,
            }),
        );
    }

    fn check_bridge_config(edit: impl FnOnce(&mut tauri::Config)) -> Result<(), String> {
        let mut context: tauri::Context<tauri::test::MockRuntime> =
            tauri::test::mock_context(tauri::test::noop_assets());
        let config = context.config_mut();
        apply_valid_bridge_config(config);
        edit(config);
        validate_config(config)
    }

    fn valid_bridge_app() -> tauri::App<tauri::test::MockRuntime> {
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        apply_valid_bridge_config(context.config_mut());
        tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(context)
            .unwrap()
    }

    #[test]
    fn active_mcp_handoff_blocks_migration_until_released() {
        let app = valid_bridge_app();
        let registry = crate::unity_handoff::Registry::default();
        let request = registry.begin_mcp(None).unwrap();
        assert!(app.manage(registry));
        assert!(ensure_unity_idle(app.handle()).is_err());
        drop(request);
        ensure_unity_idle(app.handle()).unwrap();
    }

    #[test]
    fn supported_platforms_only_allow_windows_x64_and_macos_aarch64() {
        assert_eq!(
            Platform::from_os_arch("windows", "x86_64"),
            Some(Platform::WindowsX64)
        );
        assert_eq!(
            Platform::from_os_arch("macos", "aarch64"),
            Some(Platform::MacosAarch64)
        );
        for (os, arch) in [
            ("windows", "aarch64"),
            ("windows", "x86"),
            ("macos", "x86_64"),
            ("linux", "x86_64"),
            ("linux", "aarch64"),
            ("android", "aarch64"),
        ] {
            assert_eq!(Platform::from_os_arch(os, arch), None, "{os}/{arch}");
        }
    }

    #[test]
    fn config_gate_requires_vrclibman_id_bridge_flag_pubkey_and_signed_version() {
        assert!(check_bridge_config(|_| {}).is_ok());
        assert!(check_bridge_config(|c| c.identifier = "app.libmanor.desktop".into()).is_err());
        assert!(
            check_bridge_config(|c| {
                c.plugins.0.remove(BRIDGE_PLUGIN_KEY);
            })
            .is_err()
        );
        assert!(
            check_bridge_config(|c| {
                c.plugins
                    .0
                    .insert(BRIDGE_PLUGIN_KEY.into(), serde_json::Value::Bool(false));
            })
            .is_err()
        );
        assert!(
            check_bridge_config(|c| {
                c.plugins
                    .0
                    .insert(BRIDGE_PLUGIN_KEY.into(), serde_json::json!("true"));
            })
            .is_err()
        );
        assert!(
            check_bridge_config(|c| {
                c.plugins.0.insert(
                    "updater".into(),
                    serde_json::json!({
                        "pubkey": "   ",
                        "requireSignedVersion": true,
                    }),
                );
            })
            .is_err()
        );
        assert!(
            check_bridge_config(|c| {
                c.plugins.0.insert(
                    "updater".into(),
                    serde_json::json!({
                        "pubkey": "test-key",
                        "requireSignedVersion": false,
                    }),
                );
            })
            .is_err()
        );
        assert!(
            check_bridge_config(|c| {
                c.plugins.0.insert(
                    "updater".into(),
                    serde_json::json!({
                        "pubkey": "test-key",
                    }),
                );
            })
            .is_err()
        );
        assert!(
            check_bridge_config(|c| {
                c.plugins.0.remove("updater");
            })
            .is_err()
        );
    }

    #[test]
    fn version_validation_rejects_downgrades_same_version_and_malformed_versions() {
        assert_eq!(is_strictly_newer("1.1.0", "1.1.1"), Ok(true));
        assert_eq!(is_strictly_newer("1.1.0", "1.2.0"), Ok(true));
        assert_eq!(is_strictly_newer("1.1.0", "2.0.0"), Ok(true));
        assert_eq!(is_strictly_newer("1.2.0-rc.1", "1.2.0"), Ok(true));

        assert_eq!(is_strictly_newer("1.1.0", "1.1.0"), Ok(false));
        assert_eq!(is_strictly_newer("1.1.0", "1.0.9"), Ok(false));
        assert_eq!(is_strictly_newer("2.0.0", "1.99.99"), Ok(false));

        for bad in [
            "",
            "v2.0.0",
            "2.0",
            "2.0.0.1",
            "02.0.0",
            "2.00.0",
            "2.0.0-beta.1",
            "2.0.0+build.1",
            "2.0.0/evil",
            " 2.0.0",
        ] {
            assert!(is_strictly_newer("1.1.0", bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn download_url_must_strictly_match_platform_and_version() {
        let win_ok = Url::parse(
            "https://github.com/KeisXR/LibManor/releases/download/v2.0.0/LibManor_2.0.0_x64-setup.exe",
        )
        .unwrap();
        assert!(validate_migration_target(Platform::WindowsX64, "1.1.0", "2.0.0", &win_ok).is_ok());

        let mac_ok = Url::parse(
            "https://github.com/KeisXR/LibManor/releases/download/v2.0.0/LibManor_2.0.0_aarch64.app.tar.gz",
        )
        .unwrap();
        assert!(
            validate_migration_target(Platform::MacosAarch64, "1.1.0", "2.0.0", &mac_ok).is_ok()
        );

        // Downgrade and same-version must fail even with matching URL format.
        assert!(
            validate_migration_target(Platform::WindowsX64, "2.0.0", "2.0.0", &win_ok).is_err()
        );
        assert!(
            validate_migration_target(Platform::WindowsX64, "2.0.1", "2.0.0", &win_ok).is_err()
        );

        // Cross-platform artifacts must fail.
        assert!(
            validate_migration_target(Platform::WindowsX64, "1.1.0", "2.0.0", &mac_ok).is_err()
        );
        assert!(
            validate_migration_target(Platform::MacosAarch64, "1.1.0", "2.0.0", &win_ok).is_err()
        );

        let rejected_windows = [
            "http://github.com/KeisXR/LibManor/releases/download/v2.0.0/LibManor_2.0.0_x64-setup.exe",
            "https://evil.example/KeisXR/LibManor/releases/download/v2.0.0/LibManor_2.0.0_x64-setup.exe",
            "https://github.com.evil.example/KeisXR/LibManor/releases/download/v2.0.0/LibManor_2.0.0_x64-setup.exe",
            "https://github.com/KeisXR/VRCLibMan/releases/download/v2.0.0/LibManor_2.0.0_x64-setup.exe",
            "https://github.com/keisxr/libmanor/releases/download/v2.0.0/LibManor_2.0.0_x64-setup.exe",
            "https://github.com/KeisXR/LibManor/releases/download/v2.0.1/LibManor_2.0.0_x64-setup.exe",
            "https://github.com/KeisXR/LibManor/releases/download/v2.0.0/LibManor_2.0.1_x64-setup.exe",
            "https://github.com/KeisXR/LibManor/releases/download/v2.0.0/LibManor_2.0.0_x64.msi",
            "https://github.com/KeisXR/LibManor/releases/download/v2.0.0/LibManor_2.0.0_x64-setup.exe?dl=1",
            "https://github.com/KeisXR/LibManor/releases/download/v2.0.0/LibManor_2.0.0_x64-setup.exe?",
            "https://github.com/KeisXR/LibManor/releases/download/v2.0.0/LibManor_2.0.0_x64-setup.exe#frag",
            "https://github.com/KeisXR/LibManor/releases/download/v2.0.0/LibManor_2.0.0_x64-setup.exe#",
            "https://github.com:444/KeisXR/LibManor/releases/download/v2.0.0/LibManor_2.0.0_x64-setup.exe",
            "https://user@github.com/KeisXR/LibManor/releases/download/v2.0.0/LibManor_2.0.0_x64-setup.exe",
            "https://github.com/KeisXR/LibManor/releases/download/v2.0.0/../v1.9.0/LibManor_2.0.0_x64-setup.exe",
            "https://github.com/KeisXR/LibManor/releases/download/v2.0.0/LibManor_2.0.0_x64-setup.exe/",
        ];
        for raw in rejected_windows {
            let url = Url::parse(raw).unwrap();
            assert!(
                validate_migration_target(Platform::WindowsX64, "1.1.0", "2.0.0", &url).is_err(),
                "{raw}"
            );
        }

        let rejected_mac = [
            "https://github.com/KeisXR/LibManor/releases/download/v2.0.0/LibManor_2.0.0_aarch64.dmg",
            "https://github.com/KeisXR/LibManor/releases/download/v2.0.0/LibManor_2.0.0_x86_64.app.tar.gz",
            "https://github.com/KeisXR/LibManor/releases/download/v2.0.0/LibManor_2.0.1_aarch64.app.tar.gz",
        ];
        for raw in rejected_mac {
            let url = Url::parse(raw).unwrap();
            assert!(
                validate_migration_target(Platform::MacosAarch64, "1.1.0", "2.0.0", &url).is_err(),
                "{raw}"
            );
        }
    }

    #[test]
    fn macos_release_page_url_builds_fixed_tag_page_only() {
        assert_eq!(
            macos_release_page_url("2.0.0").unwrap(),
            "https://github.com/KeisXR/LibManor/releases/tag/v2.0.0"
        );
        for bad in [
            "",
            "v2.0.0",
            "2.0.0-rc.1",
            "2.0.0?x=1",
            "../2.0.0",
            "02.0.0",
        ] {
            assert!(macos_release_page_url(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn run_guard_rejects_duplicate_execution_and_releases_on_drop() {
        static TEST_RUNNING: AtomicBool = AtomicBool::new(false);
        let first = RunGuard::acquire_flag(&TEST_RUNNING).unwrap();
        assert!(RunGuard::acquire_flag(&TEST_RUNNING).is_err());
        drop(first);
        let second = RunGuard::acquire_flag(&TEST_RUNNING).unwrap();
        drop(second);
        assert!(!TEST_RUNNING.load(Ordering::SeqCst));
    }

    #[test]
    fn signature_verification_and_migration_endpoint_builder_work() {
        let app = valid_bridge_app();
        let endpoint = Url::parse(MIGRATION_ENDPOINT).unwrap();
        let mut builder = app
            .updater_builder()
            .endpoints(vec![endpoint])
            .unwrap()
            .timeout(CHECK_TIMEOUT)
            .no_proxy();
        if cfg!(target_os = "macos") {
            builder =
                builder.executable_path("/Applications/VRCLibMan.app/Contents/MacOS/VRCLibMan");
        }
        let updater = builder.build().unwrap();
        let bytes = include_bytes!("../test-fixtures/updater/payload.txt");
        let sig = include_str!("../test-fixtures/updater/payload.txt.sig").trim();
        let update = updater
            .restore_update(serde_json::json!({
                "version": "99.0.0",
                "url": "https://github.com/KeisXR/LibManor/releases/download/v99.0.0/LibManor_99.0.0_x64-setup.exe",
                "signature": sig,
            }))
            .unwrap()
            .unwrap();
        update.verify(bytes).unwrap();
        assert!(update.verify(b"tampered").is_err());

        assert!(
            updater
                .restore_update(serde_json::json!({
                    "version": "0.0.0",
                    "url": "https://github.com/KeisXR/LibManor/releases/download/v0.0.0/LibManor_0.0.0_x64-setup.exe",
                    "signature": sig,
                }))
                .unwrap()
                .is_none()
        );

        let wrong_version = updater
            .restore_update(serde_json::json!({
                "version": "100.0.0",
                "url": "https://github.com/KeisXR/LibManor/releases/download/v100.0.0/LibManor_100.0.0_x64-setup.exe",
                "signature": sig,
            }))
            .unwrap()
            .unwrap();
        let err = wrong_version.verify(bytes).unwrap_err();
        assert!(matches!(
            err,
            tauri_plugin_updater::Error::SignedVersionMismatch { .. }
        ));
        let msg = migration_update_error("検証に失敗しました", &err);
        assert!(msg.contains("署名"));
        assert!(!msg.contains("C:\\") && !msg.contains("/Users/"));
    }

    #[cfg(windows)]
    #[test]
    fn windows_staging_marks_zone_locks_against_swaps_and_cleans_up_on_failure() {
        let root = tempfile::tempdir().unwrap();
        let bad = windows_installer::stage_and_verify(
            root.path(),
            "2.0.0",
            b"not-a-pe-installer",
            |_| Ok(()),
        );
        assert!(bad.is_err());

        let payload = b"MZ\x90\x00test-libmanor-nsis-installer";
        let staged =
            windows_installer::stage_and_verify(root.path(), "2.0.0", payload, |disk_bytes| {
                assert_eq!(disk_bytes, payload);
                Ok(())
            })
            .unwrap();
        let exe_path = staged.exe_path.clone();
        let run_dir = staged.run_dir.clone();
        assert_eq!(
            exe_path.file_name().and_then(|v| v.to_str()),
            Some("LibManor_2.0.0_x64-setup.exe")
        );

        let zone = std::fs::read(windows_installer::zone_stream_path(&exe_path)).unwrap();
        assert_eq!(zone, b"[ZoneTransfer]\r\nZoneId=3\r\n");

        // While the read-share lock is held, concurrent overwrite, rename, and delete must fail.
        assert!(
            std::fs::OpenOptions::new()
                .write(true)
                .open(&exe_path)
                .is_err()
        );
        assert!(std::fs::rename(&exe_path, run_dir.join("swapped.exe")).is_err());
        assert!(std::fs::remove_file(&exe_path).is_err());

        // Dropping without launching cleans up the staged file and run directory.
        drop(staged);
        assert!(!exe_path.exists());
        assert!(!run_dir.exists());

        // Signature re-verification failure must also leave no staged file behind.
        let failed = windows_installer::stage_and_verify(root.path(), "2.0.0", payload, |_| {
            Err("署名が一致しません".into())
        });
        assert!(failed.is_err());
        let bridge_dir = root.path().join("libmanor-migration");
        assert_eq!(std::fs::read_dir(&bridge_dir).unwrap().count(), 0);
    }
}
