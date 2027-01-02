//! Only the two official Windows channels participate. Never infer installation from leftover data.
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

const FAILED: &str = "配布版の保存先を確認できません。";
pub(crate) fn formal() -> bool {
    cfg!(windows)
        && crate::bundled_identity().identifier == "app.libmanor.desktop"
        && crate::dev_isolated_data_dir().is_none()
}

pub(crate) fn store_root(cache: bool) -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        use windows::Storage::ApplicationData;
        let data = ApplicationData::Current().map_err(|_| FAILED)?;
        let dir = if cache {
            data.LocalCacheFolder()
        } else {
            data.LocalFolder()
        }
        .and_then(|dir| dir.Path())
        .map_err(|_| FAILED)?;
        let path = PathBuf::from(dir.to_os_string());
        if path.is_absolute() {
            return Ok(path.join("Library"));
        }
    }
    Err(FAILED.into())
}

pub(crate) fn library(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(dir) = crate::dev_isolated_data_dir() {
        return Ok(dir);
    }
    if crate::distribution::is_store() {
        return store_root(false);
    }
    app.path().app_data_dir().map_err(|_| FAILED.into())
}

pub(crate) fn local<R: tauri::Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    if let Some(dir) = crate::dev_isolated_data_dir() {
        return Ok(dir.join("local"));
    }
    if crate::distribution::is_store() {
        return store_root(true);
    }
    app.path().app_local_data_dir().map_err(|_| FAILED.into())
}

// Paths referenced by the unpacked extension and Unity must survive cache eviction.
pub(crate) fn integrations(app: &AppHandle) -> Result<PathBuf, String> {
    if crate::distribution::is_store() {
        return Ok(library(app)?.join("Integrations"));
    }
    local(app)
}

#[cfg(windows)]
pub(crate) mod detection {
    use std::path::Path;
    use std::ptr::null_mut;
    use windows_sys::Win32::{Foundation::*, Storage::Packaging::Appx::*, System::Registry::*};

    // PackageFamilyNameFromId(KeisXR.LibManor, CN=95ACE3D7-A07B-4438-AB65-4319B0AB1725).
    const FAMILY: &str = "KeisXR.LibManor_wynnhfzktajyy";

    pub(crate) fn store(require_single: bool) -> Result<Option<String>, ()> {
        let family: Vec<u16> = FAMILY.encode_utf16().chain([0]).collect();
        let (mut count, mut size) = (0, 0);
        let query = |count: &mut u32, names, size: &mut u32, buf| unsafe {
            FindPackagesByPackageFamily(
                family.as_ptr(),
                PACKAGE_FILTER_HEAD,
                count,
                names,
                size,
                buf,
                null_mut(),
            )
        };
        match query(&mut count, null_mut(), &mut size, null_mut()) {
            ERROR_SUCCESS if count == 0 => return Ok(None),
            ERROR_INSUFFICIENT_BUFFER
                if count > 0 && count <= 128 && (1..65536).contains(&size) =>
            {
                ()
            }
            _ => return Err(()),
        }
        let mut names = vec![null_mut(); count as usize];
        let mut buffer = vec![0; size as usize];
        if query(
            &mut count,
            names.as_mut_ptr(),
            &mut size,
            buffer.as_mut_ptr(),
        ) != ERROR_SUCCESS
            || count == 0
            || (require_single && count != 1)
        {
            return Err(());
        }
        let full =
            String::from_utf16(buffer.split(|n| *n == 0).next().ok_or(())?).map_err(|_| ())?;
        Ok(Some(full.split('_').nth(1).ok_or(())?.to_owned()))
    }

    fn value(view: u32, name: &str) -> Result<Option<String>, ()> {
        let key = windows_sys::w!(r"Software\Microsoft\Windows\CurrentVersion\Uninstall\LibManor");
        let name: Vec<u16> = name.encode_utf16().chain([0]).collect();
        let mut buf = vec![0u16; 32768];
        let mut len = (buf.len() * 2) as u32;
        match unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                key,
                name.as_ptr(),
                view | RRF_RT_REG_SZ,
                null_mut(),
                buf.as_mut_ptr().cast(),
                &mut len,
            )
        } {
            ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND => Ok(None),
            ERROR_SUCCESS if len >= 2 => String::from_utf16(&buf[..len as usize / 2 - 1])
                .map(Some)
                .map_err(|_| ()),
            _ => Err(()),
        }
    }

    // Read the version resource without executing a command from the uninstall key.
    fn product_matches(exe: &Path, version: &str) -> bool {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
        };
        let path: Vec<u16> = exe.as_os_str().encode_wide().chain([0]).collect();
        let size = unsafe { GetFileVersionInfoSizeW(path.as_ptr(), null_mut()) };
        if !(1..=1_048_576).contains(&size) {
            return false;
        }
        let mut block = vec![0u32; size.div_ceil(4) as usize];
        // The buffer lives through all queries. Offsets returned by version.dll are
        // bounded against that allocation before interpreting a translation or a string.
        if unsafe { GetFileVersionInfoW(path.as_ptr(), 0, size, block.as_mut_ptr().cast()) } == 0 {
            return false;
        }
        let query = |key: &str, binary: bool| -> Option<Vec<u16>> {
            let key: Vec<u16> = key.encode_utf16().chain([0]).collect();
            let mut ptr = null_mut();
            let mut len = 0;
            if unsafe { VerQueryValueW(block.as_ptr().cast(), key.as_ptr(), &mut ptr, &mut len) }
                == 0
            {
                return None;
            }
            let start = (ptr as usize).checked_sub(block.as_ptr() as usize)?;
            let words = if binary { len / 2 } else { len } as usize;
            if !start.is_multiple_of(2) || start.checked_add(words.checked_mul(2)?)? > size as usize
            {
                return None;
            }
            Some(
                unsafe {
                    std::slice::from_raw_parts(block.as_ptr().cast::<u16>().add(start / 2), words)
                }
                .to_vec(),
            )
        };
        let Some(languages) = query(r"\VarFileInfo\Translation", true) else {
            return false;
        };
        languages.chunks_exact(2).any(|lang| {
            let field = |name: &str| {
                query(
                    &format!(r"\StringFileInfo\{:04x}{:04x}\{name}", lang[0], lang[1]),
                    false,
                )
                .and_then(|value| String::from_utf16(value.strip_suffix(&[0])?).ok())
            };
            field("ProductName").as_deref() == Some("LibManor")
                && field("ProductVersion").as_deref() == Some(version)
        })
    }

    #[test]
    fn packaged_product_resource() {
        if let Some(path) = std::env::var_os("LIBMANOR_TEST_PRODUCT_EXE") {
            assert!(product_matches(Path::new(&path), env!("CARGO_PKG_VERSION")));
            assert!(!product_matches(Path::new(&path), "0.0.0"));
        }
    }

    pub(crate) fn github(allowed: impl Fn(&Path) -> bool) -> Result<Option<String>, ()> {
        for view in [RRF_SUBKEY_WOW6464KEY, RRF_SUBKEY_WOW6432KEY] {
            let Some(location) = value(view, "InstallLocation")? else {
                if value(view, "DisplayName")?.is_some() {
                    return Err(());
                }
                continue;
            };
            let dir = Path::new(location.trim_matches('"'));
            if !dir.is_absolute()
                || !matches!(dir.components().next(),Some(std::path::Component::Prefix(p)) if matches!(p.kind(),std::path::Prefix::Disk(_)))
                || !allowed(dir)
                || !dir.join("LibManor.exe").is_file()
                || value(view, "Publisher")?.as_deref() != Some("LibManor")
                || value(view, "DisplayName")?.as_deref() != Some("LibManor")
                || value(view, "MainBinaryName")?.as_deref() != Some("LibManor.exe")
            {
                return Err(());
            }
            let v = value(view, "DisplayVersion")?.ok_or(())?;
            if v.is_empty() || !v.bytes().all(|c| c.is_ascii_digit() || c == b'.') {
                return Err(());
            }
            if !product_matches(&dir.join("LibManor.exe"), &v) {
                return Err(());
            }
            return Ok(Some(v));
        }
        Ok(None)
    }
}

pub(crate) fn other() -> Result<Option<String>, ()> {
    #[cfg(windows)]
    if formal() {
        return if crate::distribution::is_store() {
            detection::github(|_| true)
        } else {
            detection::store(false)
        };
    }
    Ok(None)
}

use crate::library_migration::library_transfer::{self as transfer, Counts};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{Read, Write},
    sync::atomic::{AtomicBool, Ordering},
};
use tauri::{Emitter, Webview, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

const REQUEST: &str = ".libmanor-transfer-request";
const BLOCKED: &str = "配布版を確認しています。必要なデータを退避してから、使わない版をアンインストールしてください。";
static BUSY: AtomicBool = AtomicBool::new(false);
static STOPPED: AtomicBool = AtomicBool::new(false);
struct Gate {
    fresh: bool,
}
pub(crate) fn busy() -> bool {
    BUSY.load(Ordering::Acquire)
}

pub(crate) fn intercept(app: &tauri::App, first: bool) -> Result<bool, Box<dyn std::error::Error>> {
    if !formal() {
        return Ok(false);
    }
    let dir = library(app.handle()).map_err(std::io::Error::other)?;
    if !first
        && crate::distribution::is_store()
        && crate::library_migration::plain_directory(&dir).map_err(std::io::Error::other)?
    {
        crate::library_migration::check_store_files(&dir).map_err(std::io::Error::other)?;
        for name in [
            "thumbs",
            "previews",
            "hero_images",
            "project_thumbs",
            "Integrations",
        ] {
            crate::library_migration::plain_directory(&dir.join(name))
                .map_err(std::io::Error::other)?;
        }
    }
    let fresh = !first && !dir.join("library.sqlite").try_exists()?;
    if first {
        if other() == Ok(None) && !dir.join(REQUEST).try_exists()? {
            return Ok(false);
        }
    } else if !fresh {
        return Ok(false);
    }
    app.manage(Gate { fresh });
    let mut config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .unwrap()
        .clone();
    config.url = WebviewUrl::App("index.html?editionSetup=1".into());
    config.title = "LibManor  •  データの確認".into();
    let builder = WebviewWindowBuilder::from_config(app, &config)?;
    let builder = if crate::distribution::is_store() {
        builder.data_directory(
            local(app.handle())
                .map_err(std::io::Error::other)?
                .join("WebView"),
        )
    } else {
        builder
    };
    builder.build()?;
    Ok(true)
}

pub(crate) fn recheck(app: &AppHandle) {
    if !formal() || app.try_state::<crate::AppState>().is_none() {
        return;
    }
    if other() != Ok(None) {
        if !STOPPED.swap(true, Ordering::AcqRel) {
            let handle = app.clone();
            std::thread::spawn(move || {
                let _ = handle.run_on_main_thread({
                    let app = handle.clone();
                    move || {
                        let _ = crate::browser_surface::close(&app);
                    }
                });
            });
        }
        crate::presence::remember_background(app, false);
        let _ = app.emit_to("main", "edition-blocked", ());
    }
}

pub(crate) fn guard(
    dispatch: impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool,
) -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool {
    move |invoke| {
        let view = invoke.message.webview();
        let app = view.app_handle();
        if !matches!(
            invoke.message.command(),
            "edition_action" | "edition_status"
        ) {
            if !restricted(app)
                && formal()
                && ["start_", "import_", "download_", "sync_"]
                    .iter()
                    .any(|s| invoke.message.command().starts_with(*s))
            {
                recheck(app);
            }
            if restricted(app) {
                invoke
                    .resolver
                    .reject("配布版の確認中はこの操作を実行できません。");
                return true;
            }
        }
        dispatch(invoke)
    }
}

pub(crate) fn restricted(app: &AppHandle) -> bool {
    STOPPED.load(Ordering::Acquire) || app.try_state::<Gate>().is_some()
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct Summary {
    store: bool,
    version: String,
    time: i64,
    counts: Counts,
}
impl Summary {
    fn matches(&self, store: bool, version: &str, now: i64) -> bool {
        self.store == store
            && (self.version == version || (store && format!("{}.0", self.version) == version))
            && (0..900).contains(&now.saturating_sub(self.time))
    }
}
fn comparison(app: &AppHandle, store: bool) -> Result<PathBuf, String> {
    let home = app.path().home_dir().map_err(|_| FAILED)?;
    Ok(home.join(if store {
        ".libmanor-counts-store-v1"
    } else {
        ".libmanor-counts-github-v1"
    }))
}
fn consume(app: &AppHandle, store: bool, version: &str) -> Option<Summary> {
    let path = comparison(app, store).ok()?;
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.is_symlink() || meta.len() > 1024 {
        return None;
    }
    let mut bytes = Vec::new();
    fs::File::open(&path)
        .ok()?
        .take(1025)
        .read_to_end(&mut bytes)
        .ok()?;
    let value: Summary = serde_json::from_slice(&bytes).ok()?;
    if value.store != store {
        return None;
    }
    fs::remove_file(path).ok()?;
    value
        .matches(store, version, chrono::Utc::now().timestamp())
        .then_some(value)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    store: bool,
    version: String,
    other: Option<String>,
    detection_failed: bool,
    counts: Option<Counts>,
    unreadable: bool,
    previous: Option<Summary>,
    fresh: bool,
    live: bool,
}

fn permitted(app: &AppHandle, view: &Webview) -> bool {
    view.label() == "main" && formal() && restricted(app)
}

#[tauri::command(async)]
pub(crate) fn edition_status(app: AppHandle, view: Webview) -> Result<Status, String> {
    if !permitted(&app, &view) {
        return Err(FAILED.into());
    }
    let dir = library(&app)?;
    let store = crate::distribution::is_store();
    let current = transfer::inspect(&dir);
    let detection = other();
    let detection_failed = detection.is_err();
    let other = detection.ok().flatten();
    let previous = other
        .as_ref()
        .and_then(|version| consume(&app, !store, version));
    Ok(Status {
        store,
        version: app.package_info().version.to_string(),
        other,
        detection_failed,
        previous,
        unreadable: current.is_err(),
        counts: current.ok().flatten(),
        fresh: app.try_state::<Gate>().is_some_and(|g| g.fresh),
        live: app.try_state::<crate::AppState>().is_some(),
    })
}

struct Running;
impl Drop for Running {
    fn drop(&mut self) {
        BUSY.store(false, Ordering::Release);
    }
}

#[tauri::command(async)]
pub(crate) fn edition_action(
    app: AppHandle,
    view: Webview,
    action: String,
) -> Result<Option<String>, String> {
    if view.label() != "main" || !formal() {
        return Err(FAILED.into());
    }
    if BUSY.swap(true, Ordering::AcqRel) {
        return Err("処理中です。".into());
    }
    let _guard = Running;
    let dir = library(&app)?;
    let request = dir.join(REQUEST);
    if action == "prepare" && app.try_state::<crate::AppState>().is_some() {
        fs::File::create_new(request).map_err(|_| FAILED)?;
        crate::library_migration::release_for_restart(&app)?;
        app.request_restart();
        return Ok(None);
    }
    if !permitted(&app, &view) {
        return Err(FAILED.into());
    }
    match action.as_str() {
        "exit" => app.exit(0),
        "settings" => app
            .opener()
            .open_url("ms-settings:appsfeatures", None::<&str>)
            .map_err(|_| "Windows の設定を開けません。")?,
        "compare" if matches!(other(), Ok(Some(_))) => {
            let store = crate::distribution::is_store();
            let summary = Summary {
                store,
                version: app.package_info().version.to_string(),
                time: chrono::Utc::now().timestamp(),
                counts: transfer::inspect(&dir)?.ok_or(FAILED)?,
            };
            let path = comparison(&app, store)?;
            let _ = consume(&app, store, &summary.version);
            let mut file = fs::File::create_new(&path).map_err(
                |_| "比較用の件数を保存できません。各版を個別に開いて確認してください。",
            )?;
            file.write_all(&serde_json::to_vec(&summary).map_err(|_| FAILED)?)
                .map_err(|_| FAILED)?;
            return Ok(Some(
                "件数を一時保存しました。この画面を終了して、15 分以内にもう一方を開いてください。"
                    .into(),
            ));
        }
        "continue" if other() == Ok(None) => {
            transfer::inspect(&dir)?;
            if request.try_exists().map_err(|_| FAILED)? {
                fs::remove_file(request).map_err(|_| FAILED)?;
            }
            crate::library_migration::release_for_restart(&app)?;
            app.request_restart();
        }
        "new" | "import"
            if other() == Ok(None) && app.try_state::<Gate>().is_some_and(|g| g.fresh) =>
        {
            if transfer::inspect(&dir)?.is_some() {
                return Err(FAILED.into());
            }
            if action == "new" {
                drop(crate::db::open(&dir.join("library.sqlite"))?);
            } else {
                let Some(file) = app
                    .dialog()
                    .file()
                    .add_filter("LibManor ZIP", &["zip"])
                    .blocking_pick_file()
                else {
                    return Ok(None);
                };
                if other() != Ok(None) {
                    return Err(BLOCKED.into());
                }
                let job = crate::progress::ProgressGuard::new(app.clone(), "library-transfer");
                job.update(0, 1, "ZIP を検証しています 0 / 1");
                transfer::import(&dir, &file.into_path().map_err(|_| FAILED)?)?;
                job.done_with(1, "読み込みが完了しました");
            }
            return Ok(Some(
                "準備ができました。件数を確認してから続けてください。".into(),
            ));
        }
        "export" if app.try_state::<Gate>().is_some() => {
            let Some(file) = app
                .dialog()
                .file()
                .add_filter("LibManor ZIP", &["zip"])
                .set_file_name(format!(
                    "LibManor-{}.zip",
                    chrono::Local::now().format("%Y%m%d-%H%M%S")
                ))
                .blocking_save_file()
            else {
                return Ok(None);
            };
            let dest = file.into_path().map_err(|_| FAILED)?;
            let parent = dest
                .parent()
                .ok_or(FAILED)?
                .canonicalize()
                .map_err(|_| FAILED)?;
            let paths = app.path();
            for forbidden in [
                paths.data_dir(),
                paths.local_data_dir(),
                paths.temp_dir(),
                paths.resource_dir(),
            ]
            .into_iter()
            .flatten()
            {
                if forbidden
                    .canonicalize()
                    .is_ok_and(|base| parent.starts_with(base))
                {
                    return Err("アプリ領域や一時フォルダ以外に保存してください。".into());
                }
            }
            let job = crate::progress::ProgressGuard::new(app.clone(), "library-transfer");
            job.update(0, 3, "ライブラリを確認しています 0 / 3");
            transfer::export(&dir, &dest, |n| {
                job.update(n, 3, format!("書き出しと復元の検証中 {n} / 3"))
            })?;
            job.done_with(3, "復元を確認しました");
            return Ok(Some(format!(
                "引き継ぎ形式 v1 の復元を確認しました。保存先　{}",
                dest.display()
            )));
        }
        _ => return Err(BLOCKED.into()),
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn comparison_expires_and_never_describes_a_different_build() {
        let summary:Summary=serde_json::from_str(r#"{"store":true,"version":"2.2.2","time":1000,"counts":{"assets":842,"avatars":24,"sets":13,"orders":1}}"#).unwrap();
        assert!(summary.matches(true, "2.2.2.0", 1899));
        assert!(!summary.matches(true, "2.2.2.0", 1900));
        assert!(!summary.matches(true, "2.2.2.0", 999));
        assert!(!summary.matches(false, "2.2.2", 1000));
        assert!(!summary.matches(true, "2.2.3.0", 1000));
    }
}
