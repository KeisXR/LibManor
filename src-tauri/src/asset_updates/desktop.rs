//! The WinUI command queue must remain available during a multi-minute check.
//! The work itself shares the 2.x turn, cooldown and observation implementation.
use super::*;
use crate::progress::ProgressGuard;
use serde_json::Value;
use std::sync::atomic::AtomicBool;

static STOP: AtomicBool = AtomicBool::new(false);
const OPT_IN: &str = "uno_asset_check_automatic";

pub(crate) fn stop() {
    STOP.store(true, Ordering::Release);
}

pub(crate) fn running() -> bool {
    RUNNING.try_lock().is_err()
}

fn receiving(app: &AppHandle) -> bool {
    crate::uno_host::allows_request(app, "/extension/hello")
}

pub(super) fn stopped(app: &AppHandle) -> bool {
    STOP.load(Ordering::Acquire) || !receiving(app)
}

// A copied 2.x database can contain automatic=true. Never treat that as
// permission for a new desktop app to start making network requests.
fn opted_in(c: &Connection) -> Result<bool, String> {
    Ok(db::setting(c, OPT_IN)?.as_deref() == Some("1"))
}

pub(crate) fn status(c: &Connection) -> Result<Status, String> {
    let mut status = super::status(c)?;
    status.automatic &= opted_in(c)?;
    Ok(status)
}

// History also contains avatar bodies and unclassified products which do not
// have an asset card. Look up the current edition without opening files under
// the database lock. The live files command revalidates paths on selection.
pub(crate) fn history(c: &Connection) -> Result<Vec<Value>, String> {
    let mut titles = c
        .prepare("SELECT title FROM products WHERE booth_id=?1")
        .map_err(|_| READ_ERROR)?;
    let mut saved = c
        .prepare(
            "SELECT EXISTS(SELECT 1 FROM product_files
              WHERE booth_id=?1 AND variation=?2 AND filename=?3 AND local_path<>'')",
        )
        .map_err(|_| READ_ERROR)?;
    let mut result = Vec::new();
    for record in super::history(c)? {
        let id = &record.booth_id;
        let title: String = titles
            .query_row([id], |row| row.get(0))
            .map_err(|_| READ_ERROR)?;
        let mut data = serde_json::to_value(&record).map_err(|_| READ_ERROR)?;
        data["title"] = Value::String(title);
        for (i, file) in record.added.iter().enumerate() {
            let Some(expected) = &file.downloadable_id else {
                continue;
            };
            let present: bool = saved
                .query_row([id, &file.variation, &file.filename], |row| row.get(0))
                .map_err(|_| READ_ERROR)?;
            if present
                && matches!(
                    db::resolve_extension_download_id(c, id, &file.variation, &file.filename)?,
                    db::ExtensionDownloadId::Resolved(current) if &current == expected
                )
            {
                data["added"][i]["saved"] = Value::Bool(true);
            }
        }
        result.push(data);
    }
    Ok(result)
}

pub(crate) fn configure(c: &mut Connection, request: &Value) -> Result<Status, String> {
    let patch: Configure = serde_json::from_value(request["patch"].clone())
        .map_err(|_| "更新の対象を確認してください。")?;
    let automatic = patch.automatic;
    if running() {
        return Err("更新確認を停止するか、終了してから変更してください。".into());
    }
    if (automatic == Some(true) || patch.all_products.is_some()) && request["confirmed"] != true {
        return Err("更新確認の対象と設定を確認してください。".into());
    }
    if patch.acknowledge == Some(true) {
        let id = patch.booth_id.as_deref().ok_or("商品を選んでください。")?;
        let row = target_row(c, &load_meta(c)?, id)?.ok_or("更新の記録がありません。")?;
        if !row.enabled
            || request["revision"].as_u64() != Some(row.generation)
            || candidate_key(&row).is_none_or(|key| request["candidateKey"] != key)
        {
            return Err("更新内容が変わりました。記録を読み直してから確認してください。".into());
        }
    }
    let mut next = super::configure(c, patch)?;
    if let Some(enabled) = automatic {
        db::set_setting(c, OPT_IN, if enabled { "1" } else { "0" })?;
    }
    next.automatic &= opted_in(c)?;
    Ok(next)
}

pub(crate) fn start(app: &AppHandle, request: &Value) -> Result<bool, String> {
    let auto = request["automatic"]
        .as_bool()
        .ok_or("確認方法を指定してください。")?;
    let only = match request.get("id") {
        None | Some(Value::Null) => None,
        Some(Value::String(id)) if !auto => Some(id.clone()),
        _ => return Err("確認する商品を選んでください。".into()),
    };
    if !receiving(app) || !auto && request["confirmed"] != true {
        return Err("ブラウザ拡張の受信を開始してから確認してください。".into());
    }
    let state = app.state::<AppState>();
    if state.extension_bridge.library_walk_running()
        || state.extension_bridge.purchase_walk_running()
    {
        return if auto {
            Ok(false)
        } else {
            Err("BOOTH の読み込みが終わってから確認してください。".into())
        };
    }
    let guard = RUNNING
        .try_lock()
        .map_err(|_| "更新確認はすでに実行中です")?;
    {
        let c = state.db.lock().map_err(|_| READ_ERROR)?;
        let meta = load_meta(&c)?;
        let now = chrono::Utc::now().timestamp();
        if auto && (!meta.automatic || !opted_in(&c)?) {
            return Ok(false);
        }
        if meta.retry_after.is_some_and(|until| now < until) {
            return if auto {
                Ok(false)
            } else {
                Err(
                    "BOOTH への問い合わせを一時停止しています。時間を置いてから確認してください。"
                        .into(),
                )
            };
        }
        let ready = target_rows(&c, &meta)?.iter().any(|row| {
            row.enabled
                && only.as_ref().is_none_or(|id| id == &row.booth_id)
                && (!auto || due(row, now))
                && active(&c, &row.booth_id).unwrap_or(false)
        });
        if !ready {
            return if auto {
                Ok(false)
            } else {
                Err("更新の確認対象を選んでください。".into())
            };
        }
    }
    STOP.store(false, Ordering::Release);
    CHECK_DONE.store(0, Ordering::Relaxed);
    CHECK_TOTAL.store(0, Ordering::Relaxed);
    let app = app.clone();
    let job = if auto { "autoUpdates" } else { "assetUpdates" };
    let progress = ProgressGuard::new(app.clone(), job).background();
    progress.update(0, 0, "更新確認を準備しています");
    tauri::async_runtime::spawn(async move {
        let result = check_inner(&app, !auto, only.as_deref(), Some(&progress)).await;
        let cancelled = stopped(&app);
        let done = CHECK_DONE.load(Ordering::Relaxed) as u32;
        drop(guard);
        match result {
            _ if cancelled => progress.cancel("更新確認を停止しました"),
            Ok(()) => progress.done_with(done, "更新確認が終了しました"),
            Err(_) => progress.fail("更新を確認できませんでした"),
        }
    });
    Ok(true)
}
