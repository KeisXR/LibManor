//! Product previews use only the current library's public image URL and its
//! private preview directory. The single host command queue never waits on HTTP.
use super::{database, extension, pictures, send};
use crate::{AppState, db, preview_image, thumb};
use serde_json::{Value, json};
use std::{
    io::{Cursor, Read},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tauri::{AppHandle, Manager};
use url::Url;

const INVALID: &str = "商品の画像を確認できません。";
const SOURCE_LIMIT: usize = 8192;

#[derive(Default)]
pub(super) struct Job(Mutex<Option<Flight>>);

struct Flight {
    target: Arc<Target>,
    task: tokio::task::JoinHandle<()>,
}

#[derive(PartialEq)]
struct Target {
    id: String,
    url: Url,
    adult: bool,
}

pub(super) fn cancel(app: &AppHandle) {
    cancel_if(app, |_| true);
}

fn cancel_if(app: &AppHandle, should_cancel: impl FnOnce(&Target) -> bool) {
    if let Some(job) = app.try_state::<Job>()
        && let Ok(mut active) = job.0.lock()
        && active
            .as_ref()
            .is_some_and(|flight| should_cancel(&flight.target))
        && let Some(flight) = active.take()
    {
        flight.task.abort();
    }
}

pub(super) fn adult_images(
    app: &AppHandle,
    state: &AppState,
    req: &Value,
) -> Result<Value, String> {
    let enabled = req["enabled"].as_bool().ok_or(INVALID)?;
    if enabled && req["confirmed"] != true {
        return Err(
            "年齢制限のある画像を表示するには、18歳以上であることを確認してください。".into(),
        );
    }
    if req.get("confirmed").is_some_and(|v| !v.is_boolean())
        || !req.as_object().is_some_and(|fields| {
            fields
                .keys()
                .all(|k| matches!(k.as_str(), "op" | "enabled" | "confirmed"))
        })
    {
        return Err(INVALID.into());
    }
    let changed = {
        let db = database(state)?;
        let previous = db::show_adult_images(&db).map_err(|_| INVALID)?;
        if previous != enabled {
            db::set_show_adult_images(&db, enabled).map_err(|_| INVALID)?;
        }
        previous != enabled
    };
    if !enabled {
        cancel_if(app, |t| t.adult);
    }
    if changed {
        state.extension_bridge.notify_library_changed();
    }
    Ok(json!(enabled))
}

fn target(state: &AppState, id: &str) -> Result<Option<Target>, String> {
    if !preview_image::valid_preview_id(id) {
        return Err(INVALID.into());
    }
    // Legacy libraries can have an unknown age flag. Never infer consent from
    // it, even when the user opted in to displaying age-restricted products.
    let (url, adult) = {
        let mut db = database(state)?;
        let tx = db.transaction().map_err(|_| INVALID)?;
        let (url, adult): (Option<String>, bool) = tx
            .query_row(
                "SELECT thumbnail_url, is_adult FROM products
                 WHERE booth_id=?1 AND is_adult IN (0,1)
                 AND NOT EXISTS(SELECT 1 FROM product_exclusions WHERE booth_id=?1)",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|_| INVALID)?;
        if !preview_image::may_show_large(adult, db::show_adult_images(&tx).map_err(|_| INVALID)?) {
            return Ok(None);
        }
        (url, adult)
    };
    let url = url
        .filter(|s| s.len() <= SOURCE_LIMIT)
        .and_then(|s| preview_image::original_image_url(&s).ok())
        .filter(|url| url.as_str().len() <= SOURCE_LIMIT);
    Ok(url.map(|url| Target {
        id: id.to_owned(),
        url,
        adult,
    }))
}

fn read(path: &Path, limit: usize) -> Result<Option<Vec<u8>>, ()> {
    match path.symlink_metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Ok(m) if m.len() <= limit as u64 => {}
        _ => return Err(()),
    }
    let mut data = Vec::new();
    pictures::private_file(path)
        .ok_or(())?
        .take(limit as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|_| ())?;
    if data.len() > limit {
        return Err(());
    }
    Ok(Some(data))
}

fn valid_image(bytes: &[u8], ext: &str) -> bool {
    let Some(format) = preview_image::sniff_image(bytes) else {
        return false;
    };
    if format != ext && !(format == "jpg" && ext == "jpeg") {
        return false;
    }
    let (width, height) = if format == "gif" {
        if bytes.len() < 14 || bytes.last() != Some(&0x3b) {
            return false;
        }
        (
            u16::from_le_bytes([bytes[6], bytes[7]]) as u32,
            u16::from_le_bytes([bytes[8], bytes[9]]) as u32,
        )
    } else {
        let Some(dimensions) = image::ImageReader::new(Cursor::new(bytes))
            .with_guessed_format()
            .ok()
            .and_then(|r| r.into_dimensions().ok())
        else {
            return false;
        };
        dimensions
    };
    (1..=64_000_000).contains(&(u64::from(width) * u64::from(height)))
}

// Keep the directory and its ancestors in place throughout local IO, never
// during the HTTP request. Reopen and recheck them before writing.
pub(super) fn check_directory(directory: &Path) -> Result<Vec<std::fs::File>, ()> {
    if !pictures::local_path(directory) || !pictures::real(directory, true) {
        return Err(());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
            FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE,
        };
        let mut pins = Vec::new();
        for path in directory
            .ancestors()
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .skip(1)
        {
            let pin = std::fs::File::options()
                .access_mode(FILE_READ_ATTRIBUTES)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
                .open(path)
                .map_err(|_| ())?;
            let info = pin.metadata().map_err(|_| ())?;
            if !info.is_dir() || info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(());
            }
            pins.push(pin);
        }
        Ok(pins)
    }
    #[cfg(not(windows))]
    Ok(Vec::new())
}

// Err marks an unsafe cache. It cannot be used as a download destination.
fn cached(directory: &Path, target: &Target) -> Result<Option<PathBuf>, ()> {
    let entry = |ext: &str| directory.join(format!("{}.{ext}", target.id));
    let marker = read(&entry("source"), SOURCE_LIMIT)?;
    let mut image = None;
    for ext in preview_image::EXTENSIONS {
        let path = entry(ext);
        if let Some(bytes) = read(&path, thumb::MAX_BYTES)? {
            if image.is_some() {
                return Err(());
            }
            image = Some((path, valid_image(&bytes, ext)));
        }
    }
    Ok(match image {
        Some((path, true)) if marker.as_deref() == Some(target.url.as_str().as_bytes()) => {
            Some(path)
        }
        _ => None,
    })
}

fn connected(app: &AppHandle) -> bool {
    // Isolated host fixtures must never fetch a real BOOTH image.
    !(cfg!(debug_assertions) && std::env::var_os("LIBMANOR_UNO_TEST_NAME").is_some())
        && extension::listening(app)
}

fn current(app: &AppHandle, expected: &Arc<Target>) -> bool {
    connected(app)
        && app.state::<Job>().0.lock().is_ok_and(|active| {
            active
                .as_ref()
                .is_some_and(|flight| Arc::ptr_eq(&flight.target, expected))
        })
        && target(&app.state::<AppState>(), &expected.id)
            .ok()
            .flatten()
            .as_ref()
            == Some(expected.as_ref())
}

async fn fetch(app: &AppHandle, expected: &Arc<Target>) -> Option<()> {
    // abort() schedules cancellation. Wait for the preceding transfer to
    // actually release its request or finish publishing its two files.
    static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _serial = SERIAL.lock().await;
    if !current(app, expected) {
        return None;
    }
    let client = thumb::download_client().ok()?;
    let bytes = preview_image::fetch_body(&client, &expected.url)
        .await
        .ok()?;
    let state = app.state::<AppState>();
    let directory = &state.previews_dir;
    let ext = preview_image::sniff_image(&bytes)?;
    if !valid_image(&bytes, ext) || !current(app, expected) {
        return None;
    }
    let _pins = check_directory(directory).ok()?;
    if cached(directory, expected).ok()?.is_none() {
        if !current(app, expected) {
            return None;
        }
        let preview_image::PreviewSave::Saved(_) = preview_image::store_preview_body(
            directory,
            &expected.id,
            expected.url.as_str(),
            200,
            None,
            &bytes,
        )
        .ok()?
        else {
            return None;
        };
    }
    Some(())
}

pub(super) fn request(
    app: &AppHandle,
    root: &Path,
    state: &AppState,
    id: &str,
    download: bool,
) -> Result<Value, String> {
    let absent = if download {
        json!({"path":null,"pending":false})
    } else {
        Value::Null
    };
    // There is only one preview pane. Selecting a cached item should also
    // cancel the preceding transfer, even if no new fetch is ever requested.
    let expected = target(state, id);
    cancel_if(app, |active| {
        expected.as_ref().ok().and_then(Option::as_ref) != Some(active)
    });
    let Some(expected) = expected? else {
        return Ok(absent);
    };
    if state.previews_dir != root.join("previews") {
        return Ok(absent);
    }
    let Ok(_pins) = check_directory(&state.previews_dir) else {
        return Ok(absent);
    };
    let Ok(path) = cached(&state.previews_dir, &expected) else {
        return Ok(absent);
    };
    let path = path.as_deref().and_then(Path::to_str);
    if target(state, id)?.as_ref() != Some(&expected) {
        return Ok(absent);
    }
    if !download {
        return Ok(json!(path));
    }
    if path.is_some() || !connected(app) {
        return Ok(json!({"path":path,"pending":false}));
    }

    let job = app.state::<Job>();
    let mut active = job.0.lock().map_err(|_| INVALID)?;
    if active.is_none() {
        let target = Arc::new(expected);
        let expected = target.clone();
        let app = app.clone();
        let task = tokio::spawn(async move {
            let ok = fetch(&app, &expected).await.is_some();
            let job = app.state::<Job>();
            if let Ok(mut active) = job.0.lock()
                && active
                    .as_ref()
                    .is_some_and(|flight| Arc::ptr_eq(&flight.target, &expected))
            {
                *active = None;
                send(json!({"previewReady":expected.id,"ok":ok}));
            }
        });
        *active = Some(Flight { target, task });
    }
    Ok(json!({"path":null,"pending":true}))
}
