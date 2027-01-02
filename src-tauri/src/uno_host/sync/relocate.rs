//! A missing registration can outlive its library entry. Select it from the
//! engine registry, never from a client-provided original path.
use super::{
    BUSY, CHANGED, FAILED, Freshness, ProcessView, Source, Trial, UnityDetector, UnityMonitor,
    UnityVerdict, config_digest, detection, isolated, projects, receive::folder, revision,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};
use vcc_git_sync::{
    git_ops, pathsafe,
    registry::{self, ProjectRow, RegistryOptions},
    sandbox::sandbox_mark_path,
};

#[cfg(test)]
mod local_tests;

const INVALID: &str = "同期していた Unity プロジェクトのフォルダーを指定してください。リンクやネットワーク上の場所は使えません。";
const REFUSED: &str = "同じプロジェクトとして登録できません。同期の目印、プロジェクト ID、サーバーの場所と Unity の起動状態を確認してください。";
const UNCERTAIN: &str = "登録先の変更結果を確認できません。同期の一覧を読み直してください。";

#[derive(PartialEq)]
struct Target {
    key: String,
    source: ProjectRow,
    dest: PathBuf,
    folder: folder::Folder,
    identity: [u8; 32],
}

pub(super) struct Review {
    target: Target,
    revision: String,
    when: Instant,
}

fn missing(row: &ProjectRow) -> bool {
    row.stored
        && row.can_relocate
        && !row.folder_exists
        && !row.record_only
        && Path::new(&row.path).is_absolute()
}

pub(in crate::uno_host) fn key(opts: &RegistryOptions, row: &ProjectRow) -> Option<String> {
    if !missing(row) {
        return None;
    }
    Some(row_key(&config_digest(opts).ok()?, row))
}

fn row_key(config: &[u8; 32], row: &ProjectRow) -> String {
    let mut digest = Sha256::new();
    digest.update(b"libmanor-sync-relocate-v1\0");
    digest.update(config);
    digest.update(row.normalized_path.as_bytes());
    format!("{:x}", digest.finalize())
}

fn real_entry(path: &Path, directory: bool) -> Result<bool, String> {
    let meta = match path.symlink_metadata() {
        Ok(m) => m,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(false),
        Err(_) => return Err(INVALID.into()),
    };
    if meta.is_symlink()
        || (if directory {
            !meta.is_dir()
        } else {
            !meta.is_file()
        })
    {
        return Err(INVALID.into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(INVALID.into());
        }
    }
    Ok(true)
}

// Detect an in-place change of identity between the picker and confirmation.
// No Git subprocess, repository repair, or network access while reviewing.
fn identity(path: &Path) -> Result<[u8; 32], String> {
    for dir in ["Assets", "ProjectSettings", ".git"] {
        if !real_entry(&path.join(dir), true)? {
            return Err(INVALID.into());
        }
    }
    for dir in [".vcc-git-sync", ".git/vcc-git-sync"] {
        real_entry(&path.join(dir), true)?;
    }
    let mut digest = Sha256::new();
    for (file, required) in [
        (path.join("ProjectSettings/ProjectVersion.txt"), true),
        (path.join(".git/HEAD"), true),
        (path.join(".git/config"), true),
        (path.join(".vcc-git-sync/project.json"), false),
        (path.join(".git/vcc-git-sync/real-project.json"), false),
        (path.join(".git/vcc-git-sync/onboard.json"), false),
        (sandbox_mark_path(path).map_err(|_| INVALID)?, false),
    ] {
        if !real_entry(&file, false)? {
            if required {
                return Err(INVALID.into());
            }
            digest.update([0]);
            continue;
        }
        digest.update([1]);
        let mut reader = fs::File::open(file).map_err(|_| INVALID)?;
        let mut hash = Sha256::new();
        std::io::copy(&mut reader, &mut hash).map_err(|_| INVALID)?;
        digest.update(hash.finalize());
    }
    Ok(digest.finalize().into())
}

fn target(opts: &RegistryOptions, key: &str, dest: &Path) -> Result<Target, String> {
    let config = config_digest(opts)?;
    let report = registry::list_registry(opts).map_err(|_| FAILED)?;
    if !report.config_readable || !report.config_writable {
        return Err(FAILED.into());
    }
    let mut found = report
        .projects
        .iter()
        .filter(|row| missing(row) && row_key(&config, row) == key);
    let source = found.next().ok_or(CHANGED)?.clone();
    if found.next().is_some()
        || !matches!(fs::symlink_metadata(&source.path), Err(e) if e.kind() == ErrorKind::NotFound)
    {
        return Err(CHANGED.into());
    }
    let folder = folder::anchor(dest).map_err(|_| INVALID)?;
    if !dest.is_dir() {
        return Err(INVALID.into());
    }
    for row in report.projects.iter().filter(|row| row.stored) {
        if pathsafe::paths_overlap(dest, Path::new(&row.path)).map_err(|_| INVALID)? {
            return Err(
                "別の同期登録と重なる場所です。プロジェクトの場所を確認してください。".into(),
            );
        }
    }
    let identity = identity(dest)?;
    if config_digest(opts)? != config {
        return Err(CHANGED.into());
    }
    Ok(Target {
        key: key.to_owned(),
        source,
        dest: dest.to_owned(),
        folder,
        identity,
    })
}

pub(super) fn check_unity(path: &Path) -> Result<(), String> {
    let monitor = UnityMonitor::new(Arc::new(UnityDetector::system()), path).map_err(|_| BUSY)?;
    let view = monitor.view(Freshness::Fresh);
    if view == ProcessView::Unavailable
        || detection::classify(git_ops::unity_lockfile_present(path), view) != UnityVerdict::Closed
    {
        return Err(BUSY.into());
    }
    Ok(())
}

fn apply(opts: &RegistryOptions, expected: &Target) -> Result<Value, String> {
    let _pin = expected.folder.pin().map_err(|_| CHANGED)?;
    if target(opts, &expected.key, &expected.dest)? != *expected {
        return Err(CHANGED.into());
    }
    // The engine checks the trusted mark, real Git origin and stored project
    // ID (including an ID not present on the missing ProjectRow) before saving.
    let result = registry::relocate(opts, Path::new(&expected.source.path), &expected.dest)
        .map_err(|_| REFUSED)?;
    let row = result.project.ok_or(UNCERTAIN)?;
    if !result.changed
        || !result.registry.config_readable
        || !row.stored
        || !row.folder_exists
        || row.stored_enabled != expected.source.stored_enabled
        || !pathsafe::same_path(Path::new(&row.path), &expected.dest).map_err(|_| UNCERTAIN)?
    {
        return Err(UNCERTAIN.into());
    }
    Ok(json!({"success":true,"key":expected.key,"enabled":row.stored_enabled}))
}

pub(super) fn dispatch(
    app: &AppHandle,
    req: &Value,
    active: bool,
    pending: &mut Option<Review>,
) -> Result<Value, String> {
    let previous = pending.take();
    if app.try_state::<Trial>().is_none() || isolated() {
        return Err("分離した確認用の環境では同期の登録先を変更できません。".into());
    }
    if active {
        return Err("自動同期を停止してから新しい場所を指定してください。".into());
    }
    let key = req["key"].as_str().ok_or(CHANGED)?;
    let opts = projects::sync_options()?;
    if req["action"] == "relocatePlan" {
        let dest = Path::new(req["dest"].as_str().ok_or(INVALID)?);
        let target = target(&opts, key, dest)?;
        let revision = revision()?;
        let result = json!({"key":key,"revision":revision,"source":target.source.path,
            "dest":dest,"enabled":target.source.stored_enabled});
        *pending = Some(Review {
            target,
            revision,
            when: Instant::now(),
        });
        return Ok(result);
    }
    let review = previous
        .filter(|r| {
            req["action"] == "relocateApply"
                && req["confirmed"] == true
                && req["revision"] == r.revision
                && key == r.target.key
                && r.when.elapsed() < Duration::from_secs(300)
        })
        .ok_or(CHANGED)?;
    let source = app.try_state::<Source>().ok_or(FAILED)?;
    let _lease = crate::library_migration::sync_lease(source.0.parent().ok_or(FAILED)?)
        .map_err(|_| "通常版、Preview、旧版をトレイからも終了して、もう一度お試しください。")?;
    check_unity(&review.target.dest)?;
    apply(&opts, &review.target)
}
