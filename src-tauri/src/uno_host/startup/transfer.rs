//! A review is private to this negotiated trial session. A restore cannot
//! choose a path or destination and consumes the review even on failure.
use super::{SETUP, history, trial};
use crate::{library_migration::library_transfer, progress::ProgressGuard};
use libmanor_host::{TransferCancellation, transfer_id};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

const REVIEW: &str = "引き継ぎ用 ZIP をもう一度検査し、内容を確認してください。";
const LOCAL: &str = "この PC に保存した引き継ぎ用 ZIP を選んでください。";
const CANCELLED: &str = "引き継ぎ用 ZIP の処理を中止しました。";
const FOLDER: &str = "この PC の個人用フォルダーを選んでください。アプリの保存先や一時フォルダー、Unity プロジェクトの中には保存できません。";
const CONFIRM: &str = "保存先と引き継ぐ内容を確認してから ZIP を作成してください。";

pub(super) struct Review {
    id: String,
    path: PathBuf,
    digest: String,
}

// Reject a mapped share before accessing metadata. Keep the local directory
// chain pinned until the verified ZIP has been published without replacement.
fn export_folder(
    app: &AppHandle,
    root: &Path,
    folder: &Path,
) -> Result<Vec<std::fs::File>, &'static str> {
    history::local(folder).map_err(|_| FOLDER)?;
    let pins = crate::uno_host::preview::check_directory(folder).map_err(|_| FOLDER)?;
    let canonical = folder.canonicalize().map_err(|_| FOLDER)?;
    if crate::scan::scan_block_reason(&canonical).is_err()
        || canonical
            .ancestors()
            .any(crate::unity_projects::is_project_dir)
        || canonical.starts_with(
            root.parent()
                .ok_or(SETUP)?
                .canonicalize()
                .map_err(|_| SETUP)?,
        )
    {
        return Err(FOLDER);
    }
    // Only a synthetic test profile may place its own fixture inside TEMP.
    #[cfg(debug_assertions)]
    if let Some(isolated) = crate::uno_host::isolated_root(true).map_err(|_| SETUP)?
        && isolated == root
        && isolated
            .parent()
            .and_then(Path::parent)
            .is_some_and(|base| base.join("export") == folder)
    {
        return Ok(pins);
    }
    let paths = app.path();
    for base in [
        paths.data_dir(),
        paths.local_data_dir(),
        paths.temp_dir(),
        paths.resource_dir(),
    ] {
        let base = base.map_err(|_| FOLDER)?;
        if base.try_exists().map_err(|_| FOLDER)?
            && canonical.starts_with(base.canonicalize().map_err(|_| FOLDER)?)
        {
            return Err(FOLDER);
        }
    }
    Ok(pins)
}

fn with_progress<T>(
    app: &AppHandle,
    id: &str,
    phase: &str,
    completed: &str,
    operation: impl FnOnce(&dyn Fn(u32, u32) -> bool) -> Result<T, &'static str>,
) -> Result<T, String> {
    let signal = app.state::<TransferCancellation>();
    let progress = ProgressGuard::new(app.clone(), "trial-transfer");
    if signal.cancelled(id) {
        progress.cancel(CANCELLED);
        return Err(CANCELLED.into());
    }
    progress.update(0, 0, phase);
    let result = operation(&|done, total| {
        if total > 0 && (done == 0 || done == total || done % (total / 200).max(1) == 0) {
            progress.update(done, total, phase);
        }
        !signal.cancelled(id)
    });
    match result {
        Ok(value) => {
            progress.done(completed);
            Ok(value)
        }
        Err(message) => {
            if signal.cancelled(id) {
                progress.cancel(CANCELLED);
            } else {
                progress.fail(message);
            }
            Err(message.into())
        }
    }
}

fn export(app: &AppHandle, root: &Path, req: &Value, id: &str) -> Result<Value, String> {
    if req.as_object().is_none_or(|fields| fields.len() != 4) || req["confirmed"] != true {
        return Err(CONFIRM.into());
    }
    if !trial::present(root)? {
        return Err("試用版のライブラリを準備してから書き出してください。".into());
    }
    let folder = Path::new(req["folder"].as_str().ok_or(FOLDER)?);
    let _pins = export_folder(app, root, folder)?;
    let mut nonce = [0u8; 4];
    getrandom::fill(&mut nonce).map_err(|_| SETUP)?;
    let filename = format!(
        "LibManor-Transfer-{}-{:08x}.zip",
        chrono::Local::now().format("%Y%m%d-%H%M%S"),
        u32::from_le_bytes(nonce)
    );
    let dest = folder.join(&filename);
    let counts = with_progress(
        app,
        id,
        "引き継ぎ用 ZIP を作成・検査しています",
        "引き継ぎ用 ZIP を作成し、復元を確認しました",
        |progress| library_transfer::trial_export(root, &dest, progress),
    )?;
    let mut reply = json!(counts);
    reply["filename"] = json!(filename);
    Ok(reply)
}

pub(super) fn run(
    app: &AppHandle,
    root: &Path,
    req: &Value,
    pending: &mut Option<Review>,
) -> Result<Value, String> {
    let previous = pending.take();
    let id = transfer_id(&req["transferId"]).ok_or(REVIEW)?;
    trial::validate_parent(root.parent().ok_or(SETUP)?)?;
    if req["op"] == "trialTransferExport" {
        return export(app, root, req, id);
    }
    let restore = req["op"] == "trialTransferRestore";
    let fields = req.as_object().ok_or(REVIEW)?;
    let (path, expected) = if restore {
        let review = previous
            .filter(|review| {
                fields.len() == 4
                    && req["confirmed"] == true
                    && req["reviewId"] == review.id.as_str()
            })
            .ok_or(REVIEW)?;
        if root.try_exists().map_err(|_| SETUP)? || app.try_state::<crate::AppState>().is_some() {
            return Err("試用中のライブラリを上書きできません。".into());
        }
        (review.path, Some(review.digest))
    } else {
        if fields.len() != 3 {
            return Err(REVIEW.into());
        }
        (PathBuf::from(req["path"].as_str().ok_or(LOCAL)?), None)
    };
    history::local(path.parent().ok_or(LOCAL)?).map_err(|_| LOCAL)?;
    let (phase, completed) = if restore {
        (
            "引き継ぎ用 ZIP を復元しています",
            "ライブラリを復元しました",
        )
    } else {
        (
            "引き継ぎ用 ZIP を検査しています",
            "引き継ぎ用 ZIP を検査しました",
        )
    };
    let (counts, digest) = with_progress(app, id, phase, completed, |progress| {
        library_transfer::trial_transfer(root, &path, expected.as_deref(), progress)
    })?;
    if restore {
        return Ok(json!({"ready":true}));
    }
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| SETUP)?;
    let id = format!("{:032x}", u128::from_le_bytes(bytes));
    let mut reply = json!(counts);
    reply["reviewId"] = json!(id);
    // Settings may check a ZIP, but can never authorize a restore.
    if !root.try_exists().map_err(|_| SETUP)? && app.try_state::<crate::AppState>().is_none() {
        *pending = Some(Review { id, path, digest });
    }
    Ok(reply)
}
