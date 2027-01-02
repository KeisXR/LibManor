//! Switch an existing project while the background service is stopped.
//! Every call that can commit, send or write the switch consumes one review.
use super::{
    BUSY, CHANGED, FAILED, Freshness, ProcessView, Source, Trial, UnityDetector, UnityMonitor,
    UnityVerdict, detection, isolated, progress, projects, receive::pinned, revision, server,
};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};
use vcc_git_sync::{
    forgejo::repo_name_ok,
    git_ops, onboard, pathsafe, process,
    registry::{self, MutationReport, ProjectRow, RegistryOptions},
    service::AppService,
};

const UNAVAILABLE: &str =
    "このプロジェクトの同期は切り替えられません。登録とフォルダーの状態を確認してください。";
const REMOTE: &str = "登録先、Git の送受信先、同期設定のサーバーと利用者名を確認してください。";
const UNCERTAIN: &str = "同期の切り替え結果を確認できません。一覧を読み直してください。";

pub(super) fn operation(row: &ProjectRow) -> Option<&'static str> {
    if !row.stored
        || !row.folder_exists
        || row.record_only
        || !(row.real_project || row.sandbox)
        || !row.repo_ready
        || row.project_id.is_none()
        || row.remote.is_none()
        || !row.onboard.is_empty()
        || projects::interrupted(row)
    {
        return None;
    }
    if row.stored_enabled && row.enabled && row.can_disable {
        Some("off")
    } else if !row.stored_enabled && !row.enabled && row.switch_enabled {
        Some("on")
    } else {
        None
    }
}

#[derive(PartialEq)]
struct Target {
    id: String,
    path: PathBuf,
    resolved: PathBuf,
    directory_id: String,
    snapshot: server::Snapshot,
    row: ProjectRow,
    operation: &'static str,
}

pub(super) struct Review {
    revision: String,
    when: Instant,
    target: Target,
    head: String,
    followup: Option<bool>, // Some(conflict) after choose/failed
}

fn matches_server(base: &str, user: &str, origin: &str) -> bool {
    let (Some(base), Some(url)) = (pinned::endpoint(base), pinned::endpoint(origin)) else {
        return false;
    };
    let Some((owner, repo)) = url
        .strip_prefix(&base)
        .and_then(|tail| tail.strip_suffix(".git/"))
        .and_then(|tail| tail.split_once('/'))
    else {
        return false;
    };
    pinned::account(user)
        && owner.eq_ignore_ascii_case(user)
        && repo_name_ok(repo)
        && !origin.ends_with('/')
}

// AppService reads the effective origin. The registry may still contain
// an older URL, and Git can use a different push URL or rewrite either one.
fn git_line(path: &Path, args: &[&str]) -> Result<String, String> {
    let mut git = process::command("git");
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_COMMON_DIR",
        "GIT_NAMESPACE",
        "GIT_CONFIG_PARAMETERS",
        "GIT_CONFIG_COUNT",
        "GIT_EXEC_PATH",
    ] {
        git.env_remove(key);
    }
    let out = git
        .current_dir(path)
        .args(["--no-optional-locks", "-c", "core.fsmonitor=false"])
        .args(args)
        .output()
        .map_err(|_| REMOTE)?;
    let text = String::from_utf8(out.stdout).map_err(|_| REMOTE)?;
    let mut lines = text.lines();
    let value = lines.next().ok_or(REMOTE)?;
    if !out.status.success() || value.is_empty() || lines.next().is_some() {
        return Err(REMOTE.into());
    }
    Ok(value.to_owned())
}

pub(super) fn inspect_git(path: &Path, origin: &str) -> Result<String, String> {
    if git_line(path, &["remote", "get-url", "--all", "origin"])? != origin
        || git_line(path, &["remote", "get-url", "--push", "--all", "origin"])? != origin
    {
        return Err(REMOTE.into());
    }
    git_line(path, &["rev-parse", "--verify", "HEAD"])
}

fn inspect(app: &AppHandle, opts: &RegistryOptions, id: &str) -> Result<(Target, String), String> {
    let project = projects::visible_project(app, id).map_err(|_| UNAVAILABLE)?;
    let path = PathBuf::from(project.path);
    let meta = path.symlink_metadata().map_err(|_| UNAVAILABLE)?;
    if !path.is_absolute()
        || !meta.is_dir()
        || meta.is_symlink()
        || !path.join("Assets").is_dir()
        || !path.join("ProjectSettings/ProjectVersion.txt").is_file()
        || onboard::read_journal(&path).is_some_and(|j| j.pending())
    {
        return Err(UNAVAILABLE.into());
    }
    let directory_id = crate::local_history_registry::read_dir_file_id(&path).ok_or(UNAVAILABLE)?;
    let resolved = path.canonicalize().map_err(|_| UNAVAILABLE)?;
    let (snapshot, settings) = server::read(opts)?;
    let registry = registry::list_registry(opts).map_err(|_| UNAVAILABLE)?;
    if !registry.config_readable || !registry.config_writable {
        return Err(UNAVAILABLE.into());
    }
    let key = pathsafe::path_key(&path).map_err(|_| UNAVAILABLE)?;
    let mut found = None;
    for row in registry.projects {
        let other = Path::new(&row.path);
        if key == row.normalized_path
            || pathsafe::same_path(&path, other).map_err(|_| UNAVAILABLE)?
        {
            if found.is_some()
                || !other.is_absolute()
                || other.canonicalize().map_err(|_| UNAVAILABLE)? != resolved
            {
                return Err(UNAVAILABLE.into());
            }
            found = Some(row);
        }
    }
    let row = found.ok_or(UNAVAILABLE)?;
    let operation = operation(&row).ok_or(UNAVAILABLE)?;
    let origin = row.remote.as_deref().ok_or(REMOTE)?;
    if !matches_server(&settings.server_url, &settings.username, origin) {
        return Err(REMOTE.into());
    }
    let monitor = UnityMonitor::new(Arc::new(UnityDetector::system()), &path).map_err(|_| BUSY)?;
    let view = monitor.view(Freshness::Fresh);
    if view == ProcessView::Unavailable
        || detection::classify(git_ops::unity_lockfile_present(&path), view) != UnityVerdict::Closed
        || matches!(project.running, "open" | "maybe")
    {
        return Err(BUSY.into());
    }
    let head = inspect_git(&path, origin)?;
    if server::read(opts)?.0 != snapshot
        || crate::local_history_registry::read_dir_file_id(&path).as_ref() != Some(&directory_id)
    {
        return Err(CHANGED.into());
    }
    Ok((
        Target {
            id: id.to_owned(),
            path,
            resolved,
            directory_id,
            snapshot,
            row,
            operation,
        },
        head,
    ))
}

fn mode(req: &Value, operation: &str, followup: Option<bool>) -> Option<&'static str> {
    match (operation, followup, req["mode"].as_str()) {
        ("on", None, None) if req["mode"].is_null() => Some("on"),
        ("off", None, Some("ask")) => Some("ask"),
        ("off", Some(_), Some("keep")) => Some("keep"),
        ("off", Some(false), Some("push")) => Some("push"),
        _ => None,
    }
}

fn changed_to(report: &MutationReport, enabled: bool) -> bool {
    report.changed
        && report.registry.config_readable
        && report.project.as_ref().is_some_and(|row| {
            row.stored && row.stored_enabled == enabled && row.enabled == enabled
        })
}

fn perform(service: &AppService, path: &Path, mode: &str) -> Result<Value, String> {
    if mode == "on" {
        let report = service.switch_on(path).map_err(|_| UNCERTAIN)?;
        if !changed_to(&report.registry, true) {
            return Err(UNCERTAIN.into());
        }
        // The flag is already on even if the subsequent fetch failed.
        let resume = report.resume.as_ref();
        let checked = resume.is_some_and(|r| {
            r.synced || matches!(r.phase.as_str(), "idle" | "synced" | "paused-conflict")
        });
        let conflict = resume.is_some_and(|r| r.phase == "paused-conflict");
        let pending = resume.is_some_and(|r| r.release_pending);
        return Ok(json!({
            "state":"on", "resumeChecked":checked, "conflict":conflict,
            "unpushed":resume.map_or(0, |r|r.unpushed), "committed":resume.is_some_and(|r|r.committed),
            "lock":if pending {"pending"} else {""}, "lastCommitAt":"",
            "warning":!checked || pending || conflict
        }));
    }
    let report = service.switch_off(path, mode).map_err(|_| UNCERTAIN)?;
    match report.state.as_str() {
        "off"
            if report
                .registry
                .as_ref()
                .is_some_and(|m| changed_to(m, false)) =>
        {
            ()
        }
        "choose" | "failed" if report.unpushed > 0 => (),
        _ => return Err(UNCERTAIN.into()),
    }
    Ok(json!({
        "state":report.state, "unpushed":report.unpushed, "committed":report.committed,
        "conflict":report.conflict, "lock":report.lock,
        "lastCommitAt":report.last_commit_at.unwrap_or_default(),
        "warning":matches!(report.lock.as_str(),"pending"|"error") || !report.details.is_empty()
    }))
}

pub(super) fn dispatch(
    app: &AppHandle,
    req: &Value,
    active: bool,
    pending: &mut Option<Review>,
) -> Result<Value, String> {
    let previous = pending.take();
    if app.try_state::<Trial>().is_none() || isolated() {
        return Err("分離した確認用の環境では同期を切り替えられません。".into());
    }
    if active {
        return Err("自動同期を停止してからプロジェクトの同期を切り替えてください。".into());
    }
    if req.get("path").is_some() || req.get("folder").is_some() {
        return Err(UNAVAILABLE.into());
    }
    let id = req["id"].as_str().ok_or(UNAVAILABLE)?;
    let opts = projects::sync_options().map_err(|_| UNAVAILABLE)?;
    let service = server::service(&opts)?;
    if req["action"] == "switchPlan" {
        let (target, head) = inspect(app, &opts, id)?;
        let revision = revision()?;
        let result = json!({
            "id":id, "operation":target.operation, "folder":target.path, "revision":revision,
            "unencrypted":target.row.remote.as_deref().is_some_and(|url|url.to_ascii_lowercase().starts_with("http://"))
        });
        *pending = Some(Review {
            target,
            head,
            revision,
            when: Instant::now(),
            followup: None,
        });
        return Ok(result);
    }
    let review = previous
        .filter(|p| {
            req["action"] == "switchApply"
                && req["confirmed"] == true
                && req["revision"] == p.revision
                && req["operation"] == p.target.operation
                && p.target.id == id
                && p.when.elapsed() < Duration::from_secs(300)
        })
        .ok_or(CHANGED)?;
    let mode = mode(req, review.target.operation, review.followup).ok_or(CHANGED)?;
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
    let (target, head) = inspect(app, &opts, id)?;
    if target != review.target || head != review.head {
        return Err(CHANGED.into());
    }
    // A follow-up must never silently add more changes to the reviewed push.
    if mode == "push"
        && git_ops::Repo::open(&target.path)
            .and_then(|repo| repo.status())
            .map_err(|_| CHANGED)?
            .dirty
    {
        return Err(CHANGED.into());
    }
    let jobs = Mutex::new(progress::Jobs::default());
    let service = service.with_progress_hook(Arc::new(move |event| {
        let update = jobs.lock().ok().and_then(|mut jobs| jobs.record(event));
        if let Some(update) = update {
            super::super::send(json!({"syncProgress":update}));
        }
    }));
    let mut result = perform(&service, &target.path, mode)?;
    result["id"] = json!(id);
    result["operation"] = json!(target.operation);
    if result["state"] == "choose" || result["state"] == "failed" {
        // The engine may have made a local commit before requesting a choice.
        let (current, head) = inspect(app, &opts, id)?;
        if current != target {
            return Err(CHANGED.into());
        }
        let revision = revision()?;
        result["revision"] = json!(revision);
        *pending = Some(Review {
            target,
            head,
            revision,
            when: Instant::now(),
            followup: Some(result["conflict"] == true),
        });
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use vcc_git_sync::{autosync::AutoSettings, forgejo::LocalServer, sandbox::sandbox_copy};

    #[test]
    fn mode_never_skips_the_unsent_review_or_offers_push_on_conflict() {
        let push = json!({"mode":"push"});
        let ask = json!({"mode":"ask"});
        let keep = json!({"mode":"keep"});
        assert_eq!(mode(&json!({}), "on", None), Some("on"));
        assert_eq!(mode(&json!({"mode":false}), "on", None), None);
        assert_eq!(mode(&ask, "on", None), None);
        assert_eq!(mode(&ask, "off", None), Some("ask"));
        assert_eq!(mode(&push, "off", None), None);
        assert_eq!(mode(&keep, "off", None), None);
        assert_eq!(mode(&ask, "off", Some(false)), None);
        assert_eq!(mode(&push, "off", Some(false)), Some("push"));
        assert_eq!(mode(&push, "off", Some(true)), None);
        assert_eq!(mode(&keep, "off", Some(true)), Some("keep"));
    }

    #[test]
    fn only_the_configured_owner_and_repository_endpoint_are_accepted() {
        let accepts = |url| matches_server("https://example.invalid/sync/", "alice", url);
        assert!(accepts("https://example.invalid/sync/Alice/Demo.git"));
        for url in [
            "http://example.invalid/sync/alice/Demo.git",
            "https://other.invalid/sync/alice/Demo.git",
            "https://example.invalid/sync/bob/Demo.git",
            "https://example.invalid/sync/alice/../alice/Demo.git",
            "https://example.invalid/sync/alice/repo/Demo.git",
            "https://example.invalid/sync/alice/Demo.git?test",
            "https://alice@example.invalid/sync/alice/Demo.git",
            "file:///sync/alice/Demo.git",
        ] {
            assert!(!accepts(url), "{url}");
        }
    }

    #[test]
    fn local_git_keeps_unsent_commits_and_reenables_the_same_project() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let source = root.join("Source");
        let path = root.join("Copy");
        for folder in ["Assets", "ProjectSettings", "Packages"] {
            fs::create_dir_all(source.join(folder)).unwrap();
        }
        for (file, text) in [
            (
                "ProjectSettings/ProjectVersion.txt",
                "m_EditorVersion: 2022.3.22f1\n",
            ),
            (
                "ProjectSettings/EditorSettings.asset",
                "m_SerializationMode: 2\n",
            ),
            (
                "ProjectSettings/VersionControlSettings.asset",
                "m_Mode: 1\n",
            ),
            ("Assets/note.txt", "before\n"),
            (
                "Assets/note.txt.meta",
                "guid: 0123456789abcdef0123456789abcdef\n",
            ),
            ("Packages/vpm-manifest.json", "{\"locked\":{}}\n"),
        ] {
            fs::write(source.join(file), text).unwrap();
        }
        let opts = RegistryOptions {
            config_path: root.join("settings/config.toml"),
            vcc_root: root.join("vcc"),
        };
        let settings = AutoSettings {
            server_url: "https://example.invalid/".into(),
            username: "local".into(),
            ..Default::default()
        };
        settings.save(&opts.config_path).unwrap();
        sandbox_copy(&source, Some(&path)).unwrap();
        registry::add_manual(&opts, &path).unwrap();
        let local = LocalServer::new(&root.join("bare")).unwrap();
        let no_vrc = root.join("missing-vrc-get").display().to_string();
        let service = AppService::new(opts.clone(), std::env::current_exe().unwrap())
            .with_api_factory(Arc::new(move |_, _| Ok(Box::new(local.clone()))))
            .with_tuner(Arc::new(move |opts| {
                opts.disk_margin_bytes(0).vrc_get(no_vrc.clone())
            }));
        let row = || {
            registry::list_registry(&opts)
                .unwrap()
                .projects
                .into_iter()
                .next()
                .unwrap()
        };
        assert_eq!(operation(&row()), None);
        let report = service.onboard_run(&path, "Demo").unwrap();
        assert_eq!(report.status, "done", "{}", report.message);
        let before = row();
        assert_eq!(operation(&before), Some("off"));
        let origin = before.remote.as_deref().unwrap();
        let old_head = inspect_git(&path, origin).unwrap();
        assert!(inspect_git(&path, "https://example.invalid/local/Other.git").is_err());
        fs::write(path.join("Assets/note.txt"), b"after\n").unwrap();
        let ask = perform(&service, &path, "ask").unwrap();
        assert_eq!(ask["state"], "choose", "{ask}");
        assert_eq!(ask["committed"], true);
        assert_eq!(ask["unpushed"], 1);
        assert_eq!(operation(&row()), Some("off"));
        let committed = inspect_git(&path, origin).unwrap();
        assert_ne!(old_head, committed);
        let off = perform(&service, &path, "keep").unwrap();
        assert_eq!(off["state"], "off", "{off}");
        assert_eq!(off["unpushed"], 1);
        let disabled = row();
        assert_eq!(operation(&disabled), Some("on"));
        assert_eq!(disabled.unpushed, 1);
        assert_eq!(inspect_git(&path, origin).unwrap(), committed);
        let on = perform(&service, &path, "on").unwrap();
        assert_eq!(on["state"], "on", "{on}");
        assert_eq!(operation(&row()), Some("off"));
        assert_eq!(row().project_id, before.project_id);
        assert_eq!(
            fs::read(source.join("Assets/note.txt")).unwrap(),
            b"before\n"
        );
        assert_eq!(fs::read(path.join("Assets/note.txt")).unwrap(), b"after\n");
    }
}
