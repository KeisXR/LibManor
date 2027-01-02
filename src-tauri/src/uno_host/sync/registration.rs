//! Change only the registry of a stopped service. The trial's session mutex
//! serializes commands, and the shared lease excludes the ordinary app.
use super::{
    BUSY, CHANGED, FAILED, Freshness, ProcessView, Source, Trial, UnityDetector, UnityMonitor,
    UnityVerdict, config_digest, detection, isolated, projects, revision,
};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};
use vcc_git_sync::{
    engine, git_ops, onboard, pathsafe,
    registry::{self, ProjectRow, RegistryOptions},
    sandbox::{SandboxMark, sandbox_mark_path},
};

const UNAVAILABLE: &str =
    "このプロジェクトの同期登録は変更できません。登録とフォルダーの状態を確認してください。";
const UNCONFIRMED: &str = "登録の変更結果を確認できません。一覧を読み直してください。";

#[derive(PartialEq)]
struct Target {
    id: String,
    path: PathBuf,
    resolved: PathBuf,
    directory_id: String,
    config_path: PathBuf,
    config: [u8; 32],
    change: Change,
}

#[derive(PartialEq)]
enum Change {
    Add(SandboxMark),
    Remove(Box<ProjectRow>),
}

pub(super) struct Review {
    revision: String,
    when: Instant,
    target: Target,
}

pub(super) fn removable(row: &ProjectRow) -> bool {
    row.stored
        && row.can_remove
        && row.folder_exists
        && !row.enabled
        && !row.stored_enabled
        && !row.record_only
        && !row.release_pending
        && row.unpushed == 0
        && !projects::interrupted(row)
}

// Do not call require_sandbox here. It can repair old hooks in .git.
// The engine checks the mark again inside add_manual before saving.
fn mark(path: &Path) -> Option<SandboxMark> {
    let file = sandbox_mark_path(path).ok()?;
    if !file.symlink_metadata().ok()?.is_file() {
        return None;
    }
    let text = fs::read_to_string(file).ok()?;
    let mark: SandboxMark = serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
    if !pathsafe::same_path(path, Path::new(&mark.dest)).ok()?
        || mark.source_is_folder() && pathsafe::paths_overlap(Path::new(&mark.source), path).ok()?
    {
        return None;
    }
    Some(mark)
}

fn available_change(
    opts: &RegistryOptions,
    path: &Path,
    operation: &str,
) -> Result<Change, String> {
    let meta = path.symlink_metadata().map_err(|_| UNAVAILABLE)?;
    if !path.is_absolute() || !meta.is_dir() || meta.is_symlink() {
        return Err(UNAVAILABLE.into());
    }
    if registry::read_off_record(path).is_some_and(|record| record.unpushed > 0)
        || engine::release_pending_on_disk(path)
        || onboard::read_journal(path).is_some_and(|journal| journal.pending())
    {
        return Err(BUSY.into());
    }
    let report = registry::list_registry(opts).map_err(|_| UNAVAILABLE)?;
    if !report.config_readable || !report.config_writable {
        return Err(UNAVAILABLE.into());
    }
    // Include ALCOM's unmanaged rows: a manual registration cannot replace one.
    let key = pathsafe::path_key(path).map_err(|_| UNAVAILABLE)?;
    let mut found = None;
    for row in report.projects {
        let other = Path::new(&row.path);
        if key == row.normalized_path
            || pathsafe::same_path(path, other).map_err(|_| UNAVAILABLE)?
        {
            if found.is_some()
                || !other.is_absolute()
                || other.canonicalize().map_err(|_| UNAVAILABLE)?
                    != path.canonicalize().map_err(|_| UNAVAILABLE)?
            {
                return Err(UNAVAILABLE.into());
            }
            found = Some(row);
        }
    }
    match (operation, found) {
        ("add", None) => mark(path)
            .map(Change::Add)
            .ok_or_else(|| UNAVAILABLE.into()),
        ("remove", Some(row)) if removable(&row) => Ok(Change::Remove(Box::new(row))),
        _ => Err(UNAVAILABLE.into()),
    }
}

pub(super) fn can_add(opts: &RegistryOptions, path: &Path) -> bool {
    // Most projects aren't marked. Avoid rescanning the registry for them.
    sandbox_mark_path(path).is_ok_and(|p| p.is_file())
        && available_change(opts, path, "add").is_ok()
}

fn target(
    app: &AppHandle,
    opts: &RegistryOptions,
    id: &str,
    operation: &str,
) -> Result<Target, String> {
    let project = projects::visible_project(app, id).map_err(|_| UNAVAILABLE)?;
    let path = PathBuf::from(project.path);
    let config = config_digest(opts)?;
    let directory_id = crate::local_history_registry::read_dir_file_id(&path).ok_or(UNAVAILABLE)?;
    let resolved = path.canonicalize().map_err(|_| UNAVAILABLE)?;
    let change = available_change(opts, &path, operation)?;
    let monitor = UnityMonitor::new(Arc::new(UnityDetector::system()), &path).map_err(|_| BUSY)?;
    let view = monitor.view(Freshness::Fresh);
    let lock = git_ops::unity_lockfile_present(&path);
    if view == ProcessView::Unavailable
        || detection::classify(lock, view) != UnityVerdict::Closed
        || matches!(project.running, "open" | "maybe")
    {
        return Err(BUSY.into());
    }
    if config_digest(opts)? != config
        || crate::local_history_registry::read_dir_file_id(&path).as_ref() != Some(&directory_id)
    {
        return Err(CHANGED.into());
    }
    Ok(Target {
        id: id.to_owned(),
        path,
        resolved,
        directory_id,
        config_path: opts.config_path.clone(),
        config,
        change,
    })
}

fn approved(req: &Value, review: &Review) -> bool {
    let operation = match review.target.change {
        Change::Add(_) => "add",
        Change::Remove(_) => "remove",
    };
    req["action"] == "registrationApply"
        && req["confirmed"] == true
        && req["revision"] == review.revision
        && req["id"] == review.target.id
        && req["operation"] == operation
        && review.when.elapsed() < Duration::from_secs(300)
}

fn save(opts: &RegistryOptions, path: &Path, change: &Change) -> Result<Value, String> {
    let report = match change {
        Change::Add(_) => registry::add_manual(opts, path),
        Change::Remove(_) => registry::remove_config(opts, path),
    }
    .map_err(|_| UNCONFIRMED)?;
    let row = report.project.as_ref();
    let confirmed = match change {
        Change::Add(_) => row.is_some_and(|r| r.stored && !r.stored_enabled && !r.enabled),
        // Removed ALCOM rows may still be visible as unmanaged.
        Change::Remove(_) => row.is_none_or(|r| !r.stored),
    };
    if !report.changed || !report.registry.config_readable || !confirmed {
        return Err(UNCONFIRMED.into());
    }
    Ok(json!({"success":true}))
}

pub(super) fn dispatch(
    app: &AppHandle,
    req: &Value,
    active: bool,
    pending: &mut Option<Review>,
) -> Result<Value, String> {
    let previous = pending.take();
    if app.try_state::<Trial>().is_none() || isolated() {
        return Err("分離した確認用の環境では同期登録を変更できません。".into());
    }
    if active {
        return Err("同期を停止してから登録を変更してください。".into());
    }
    if req.get("path").is_some() {
        return Err(UNAVAILABLE.into());
    }
    let id = req["id"].as_str().ok_or(UNAVAILABLE)?;
    let operation = req["operation"].as_str().ok_or(UNAVAILABLE)?;
    let opts = projects::sync_options().map_err(|_| UNAVAILABLE)?;
    if req["action"] == "registrationPlan" {
        let target = target(app, &opts, id, operation)?;
        let revision = revision()?;
        let result = json!({
            "revision":revision, "operation":operation, "name":super::name(&target.path),
            "path":target.path, "id":id
        });
        *pending = Some(Review {
            revision,
            target,
            when: Instant::now(),
        });
        return Ok(result);
    }
    let review = previous.filter(|p| approved(req, p)).ok_or(CHANGED)?;
    let source = app.try_state::<Source>().ok_or(FAILED)?;
    let _lease = crate::library_migration::sync_lease(source.0.parent().ok_or(FAILED)?)
        .map_err(|_| "通常版、Preview、旧版をトレイからも終了して、もう一度お試しください。")?;
    #[cfg(windows)]
    let _pin = {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_READ, FILE_SHARE_WRITE,
        };
        fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(&review.target.path)
            .map_err(|_| CHANGED)?
    };
    if target(app, &opts, id, operation)? != review.target {
        return Err(CHANGED.into());
    }
    save(&opts, &review.target.path, &review.target.change)
}

#[cfg(test)]
mod tests {
    use super::*;
    use vcc_git_sync::sandbox::sandbox_copy;

    fn fixture() -> (tempfile::TempDir, RegistryOptions, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let opts = RegistryOptions {
            config_path: dir.path().join("config.toml"),
            vcc_root: dir.path().join("vcc"),
        };
        let original = dir.path().join("original");
        let copy = dir.path().join("copy");
        fs::create_dir_all(original.join("Assets")).unwrap();
        fs::create_dir_all(original.join("ProjectSettings")).unwrap();
        fs::write(
            original.join("ProjectSettings/ProjectVersion.txt"),
            "m_EditorVersion: 2022.3.22f1\n",
        )
        .unwrap();
        fs::write(original.join("Assets/test.txt"), "keep").unwrap();
        sandbox_copy(&original, Some(&copy)).unwrap();
        (dir, opts, copy)
    }

    #[test]
    fn registration_only_changes_the_registry_and_starts_disabled() {
        let (dir, opts, path) = fixture();
        assert!(!can_add(&opts, &dir.path().join("original")));
        assert!(can_add(&opts, &path));
        let add = available_change(&opts, &path, "add").unwrap();
        assert!(!opts.config_path.exists());
        assert_eq!(save(&opts, &path, &add).unwrap()["success"], true);
        assert!(!can_add(&opts, &path));
        let remove = available_change(&opts, &path, "remove").unwrap();
        let Change::Remove(row) = &remove else {
            panic!()
        };
        assert!(!row.enabled && !row.stored_enabled && row.stored);
        let mut blocked = (**row).clone();
        blocked.unpushed = 1;
        assert!(!removable(&blocked));
        blocked.unpushed = 0;
        blocked.release_pending = true;
        assert!(!removable(&blocked));
        blocked.release_pending = false;
        blocked.registration = "onboarding".into();
        assert!(!removable(&blocked));
        save(&opts, &path, &remove).unwrap();
        assert!(can_add(&opts, &path));
        assert!(!path.join(".git").exists());
        assert_eq!(fs::read(path.join("Assets/test.txt")).unwrap(), b"keep");
        assert!(sandbox_mark_path(&path).unwrap().exists());
    }

    #[test]
    fn approval_is_bound_to_the_selected_project_change_and_expiry() {
        let (_dir, opts, path) = fixture();
        let mut review = Review {
            revision: "shown".into(),
            when: Instant::now(),
            target: Target {
                id: "first".into(),
                resolved: path.canonicalize().unwrap(),
                directory_id: "dir".into(),
                config_path: opts.config_path.clone(),
                config: config_digest(&opts).unwrap(),
                change: available_change(&opts, &path, "add").unwrap(),
                path,
            },
        };
        let req = json!({"action":"registrationApply","confirmed":true,"revision":"shown",
                         "operation":"add","id":"first"});
        assert!(approved(&req, &review));
        for (field, value) in [
            ("action", json!("registrationPlan")),
            ("id", json!("second")),
            ("confirmed", json!(false)),
            ("revision", json!("stale")),
            ("operation", json!("remove")),
        ] {
            let mut wrong = req.clone();
            wrong[field] = value;
            assert!(!approved(&wrong, &review));
        }
        review.when -= Duration::from_secs(301);
        assert!(!approved(&req, &review));
        assert!(!opts.config_path.exists());
    }
}
