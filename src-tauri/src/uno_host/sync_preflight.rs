//! Bind each initial-send step to the same visible local folder and settings.
//! Only the final confirmed apply can hand off to the writing service.
use super::{
    CHANGED, FAILED, Source, Trial, config_digest, first_send, isolated, projects, revision, server,
};
use crate::library_migration;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};
use vcc_git_sync::{
    autosync::AutoSettings,
    forgejo::repo_name_ok,
    onboard::{self, Journal, OnboardIssue},
    pathsafe,
    registry::{ProjectRow, RegistryOptions, list_registry},
    transport::token_transport,
};

const UNAVAILABLE: &str =
    "初回送信を確認できる登録がありません。通常版で登録と同期状況を確認してください。";
const NO_SERVER: &str = "「サーバーの登録・確認」で接続先とユーザー名を設定してください。";
const CHECK_FAILED: &str = "初回送信の内容を確認できませんでした。サーバーへの接続、認証、Git とフォルダーの状態を確認してください。";

pub(super) struct Review {
    revision: String,
    when: Instant,
    target: Target,
    draft: Option<first_send::Draft>,
}

// settings.json is distinct from the registration file. No credentials
// are requested or held for a local check.
#[derive(PartialEq)]
struct Target {
    id: String,
    path: PathBuf,
    resolved: PathBuf,
    directory_id: String,
    config_path: PathBuf,
    config: [u8; 32],
    settings: AutoSettings,
    unencrypted: bool,
    row: ProjectRow,
    journal: Option<Journal>,
}

pub(super) fn retry_row(row: &ProjectRow) -> bool {
    row.onboard == "retry"
        && row.registration == "onboarding"
        && row.folder_exists
        && !row.enabled
        && !row.stored_enabled
        && !row.record_only
        && (row.sandbox || row.real_project)
}

fn reviewed_journal(
    path: &Path,
    row: &ProjectRow,
    settings: &AutoSettings,
) -> Result<Journal, String> {
    let mut file = path.to_owned();
    for component in [".git", "vcc-git-sync", "onboard.json"] {
        file.push(component);
        let meta = file.symlink_metadata().map_err(|_| UNAVAILABLE)?;
        if meta.is_symlink()
            || (if component == "onboard.json" {
                !meta.is_file()
            } else {
                !meta.is_dir()
            })
        {
            return Err(UNAVAILABLE.into());
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes()
                & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
                != 0
            {
                return Err(UNAVAILABLE.into());
            }
        }
    }
    let journal = onboard::read_journal(path).ok_or(UNAVAILABLE)?;
    if !first_send::forge::valid_journal(settings, &journal)
        || journal.in_place != row.real_project
        || (journal.project_id.is_some() && journal.project_id != row.project_id)
        || !known_files(&journal)
    {
        return Err("前回の取り込み記録と同期先を照合できません。サーバーの登録と対象フォルダーを確認してください。".into());
    }
    Ok(journal)
}

fn known_files(j: &Journal) -> bool {
    j.created.iter().all(|s| {
        matches!(
            s.as_str(),
            ".git" | ".gitignore" | ".gitattributes" | ".vcc-git-sync/project.json"
        )
    }) && j
        .modified
        .iter()
        .all(|s| matches!(s.as_str(), ".gitignore" | ".gitattributes"))
}

fn describe_retry(output: &mut Value, journal: Option<&Journal>) {
    let Some(j) = journal else { return };
    output["fixedName"] = json!(j.repo_id.is_some());
    output["retryInPlace"] = json!(j.in_place);
    output["abandoned"] = json!(j.state == onboard::STATE_ABANDONED);
    output["lockHeld"] = json!(j.lock_held);
    let mut files = j.created.clone();
    files.extend(j.modified.iter().map(|f| format!("{f}（追記）")));
    output["remaining"] = json!(files);
}

pub(super) fn check_row(row: &ProjectRow) -> bool {
    (row.stored || (row.source == "alcom" && row.registration == "unmanaged"))
        && row.folder_exists
        && !row.enabled
        && !row.stored_enabled
        && !row.record_only
        && !row.real_project
        && !row.repo_ready
        && !row.release_pending
        && row.unpushed == 0
        && row.project_id.is_none()
        && !projects::interrupted(row)
        && matches!(
            (row.onboard.as_str(), row.sandbox),
            ("copy", false) | ("onboard", true)
        )
}

fn target(app: &AppHandle, id: &str, opts: &RegistryOptions) -> Result<Target, String> {
    let project = projects::visible_project(app, id).map_err(|_| UNAVAILABLE)?;
    let path = PathBuf::from(project.path);
    let meta = path.symlink_metadata().map_err(|_| UNAVAILABLE)?;
    if !path.is_absolute() || !meta.is_dir() || meta.is_symlink() {
        return Err(UNAVAILABLE.into());
    }
    let resolved = path.canonicalize().map_err(|_| UNAVAILABLE)?;
    let config = config_digest(opts)?;
    let report = list_registry(opts).map_err(|_| UNAVAILABLE)?;
    if !report.config_readable || !report.config_writable {
        return Err(UNAVAILABLE.into());
    }
    // Use every row here: AppService::row_for searches the complete list,
    // even if another spelling is an unstored ALCOM entry.
    let mut selected = None;
    for row in report.projects {
        let other = Path::new(&row.path);
        if pathsafe::same_path(other, &path).map_err(|_| UNAVAILABLE)? {
            if selected.is_some()
                || !(check_row(&row) || retry_row(&row))
                || !other.is_absolute()
                || other.canonicalize().map_err(|_| UNAVAILABLE)? != resolved
            {
                return Err(UNAVAILABLE.into());
            }
            selected = Some(row);
        }
    }
    let row = selected.ok_or(UNAVAILABLE)?;
    let (_, settings) = server::read(opts)?;
    if settings.username.is_empty() || settings.server_url.is_empty() {
        return Err(NO_SERVER.into());
    }
    let url = server::address(&settings.server_url)?;
    let transport = token_transport(&url, &settings.plain_http_allowed).map_err(|_| NO_SERVER)?;
    if config != config_digest(opts)? {
        return Err(CHANGED.into());
    }
    let directory_id = crate::local_history_registry::read_dir_file_id(&path).ok_or(UNAVAILABLE)?;
    let journal = retry_row(&row)
        .then(|| reviewed_journal(&path, &row, &settings))
        .transpose()?;
    Ok(Target {
        journal,
        id: id.to_owned(),
        path,
        resolved,
        directory_id,
        config_path: opts.config_path.clone(),
        config,
        settings,
        unencrypted: !transport.encrypted(),
        row,
    })
}

pub(super) fn dispatch(
    app: &AppHandle,
    req: &Value,
    active: bool,
    pending: &mut Option<Review>,
) -> Result<Value, String> {
    // A failed attempt also consumes the authorization.
    let previous = pending.take();
    if app.try_state::<Trial>().is_none() || isolated() {
        return Err("分離した確認用の環境では初回送信の確認はできません。".into());
    }
    if active {
        return Err("同期を停止してから初回送信の内容を確認してください。".into());
    }
    let id = req["id"].as_str().ok_or(UNAVAILABLE)?;
    let opts = projects::sync_options().map_err(|_| UNAVAILABLE)?;
    if req["action"] == "onboardCheck" {
        let target = target(app, id, &opts)?;
        let revision = revision()?;
        let mut result = json!({
            "id":id, "repoName":target.journal.as_ref().map(|j|&j.repo_name),
            "revision":revision, "mode":target.row.onboard,
            "server":server::address(&target.settings.server_url)?, "username":target.settings.username,
            "source":target.path,
            "inPlace":target.row.in_place, "unencrypted":target.unencrypted
        });
        describe_retry(&mut result, target.journal.as_ref());
        *pending = Some(Review {
            revision,
            target,
            draft: None,
            when: Instant::now(),
        });
        return Ok(result);
    }
    let mut review = previous.ok_or(CHANGED)?;
    let action = req["action"].as_str().ok_or(CHANGED)?;
    if id != review.target.id || review.when.elapsed() >= Duration::from_secs(300) {
        return Err(CHANGED.into());
    }
    let in_place = match action {
        "onboardAbandon"
            if review.draft.is_none()
                && req["confirmed"] == true
                && req["revision"] == review.revision
                && review
                    .target
                    .journal
                    .as_ref()
                    .is_some_and(|j| j.state != onboard::STATE_ABANDONED) =>
        {
            false
        }
        "onboardApply" if review.draft.as_ref().is_some_and(|d| d.approved(req)) => false,
        "onboardPrepare" if req["revision"] == review.revision && review.draft.is_some() => false,
        "onboardPlan" | "onboardRecheck" if (action == "onboardPlan") == review.draft.is_none() => {
            approved_mode(
                req,
                &review.target.id,
                &review.revision,
                review.target.row.in_place,
                review.when.elapsed(),
            )?
        }
        _ => return Err(CHANGED.into()),
    };
    let source = app.try_state::<Source>().ok_or(FAILED)?;
    let _lease = library_migration::sync_lease(source.0.parent().ok_or(FAILED)?)
        .map_err(|_| "通常版、Preview、旧版をトレイからも終了して、もう一度お試しください。")?;
    // Hold the reviewed root against rename/replacement while Git enumerates
    // it. The host runs this preview on Windows, where folder IDs are available.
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
    if target(app, id, &opts)? != review.target {
        return Err(CHANGED.into());
    }
    if action == "onboardAbandon" {
        let path = &review.target.path;
        server::service(&opts)?
            .onboard_abandon(path)
            .map_err(|_| FAILED)?;
        let journal = onboard::read_journal(path)
            .filter(|j| j.state == onboard::STATE_ABANDONED)
            .ok_or(FAILED)?;
        return Ok(json!({"abandoned":true,"lockHeld":journal.lock_held}));
    }
    if action == "onboardApply" {
        let draft = review.draft.take().ok_or(CHANGED)?;
        draft.revalidate(&opts, &review.target.settings, &review.target.path)?;
        if target(app, id, &opts)? != review.target {
            return Err(CHANGED.into());
        }
        return draft.run(&opts, &review.target.settings, &review.target.path, req);
    }
    if action == "onboardPrepare" {
        let result =
            review
                .draft
                .as_mut()
                .ok_or(CHANGED)?
                .prepare(id, &opts, &review.target.settings, req);
        *pending = Some(review);
        return result;
    }

    // Rechecking can only pick options the engine offered on the last plan.
    let (name, selected) = if let Some(draft) = review.draft.as_mut() {
        let name = req["repoName"].as_str().unwrap_or_default();
        let selection = draft.select(req);
        if review
            .target
            .journal
            .as_ref()
            .is_some_and(|j| j.repo_id.is_some() && j.repo_name != name)
        {
            return Err(CHANGED.into());
        }
        if !repo_name_ok(name) {
            *pending = Some(review);
            return Err(
                "リポジトリ名を確認してください。半角英数字とハイフン、下線、ピリオドが使えます。"
                    .into(),
            );
        }
        match selection {
            Ok(choices) => (Some(name), choices),
            Err(error) => {
                *pending = Some(review);
                return Err(error);
            }
        }
    } else {
        (None, Default::default())
    };
    let expected = review.target;
    let service = first_send::inspect(&opts, &expected.settings)?;
    let view = service
        .onboard_plan_with_choices(&expected.path, name, in_place, &selected)
        .map_err(|_| CHECK_FAILED)?;
    let mode = if in_place {
        "in-place"
    } else {
        expected.row.onboard.as_str()
    };
    let plan = view.plan;
    if view.mode != mode
        || plan.retry != expected.journal.is_some()
        || plan.in_place != expected.journal.as_ref().map_or(in_place, |j| j.in_place)
        || Path::new(&plan.path) != expected.path
        || view.server_url != server::address(&expected.settings.server_url)?
        || target(app, id, &opts)? != expected
    {
        return Err(CHANGED.into());
    }
    let (issues, blocks, warnings) = issue_counts(&plan.issues);
    let revision = revision()?;
    let mut result = json!({
        "id":id,"revision":revision,"source":expected.path,"server":view.server_url,
        "username":expected.settings.username,"unencrypted":expected.unencrypted,
        "canSwitch":expected.row.in_place && expected.row.onboard=="copy",
        "repoName":plan.repo_name,"alternativeName":plan.alternative_name,
        "suggestedDest":if repo_name_ok(&plan.repo_name){view.suggested_dest}else{String::new()},
        "mode":mode,"files":plan.files,"bytes":plan.bytes,
        "lfsFiles":plan.lfs_files,"lfsBytes":plan.lfs_bytes,
        "serverOk":plan.server_ok,"nameTaken":plan.name_taken.is_some(),
        "blockCount":blocks,"warningCount":warnings,"issues":issues
    });
    describe_retry(&mut result, expected.journal.as_ref());
    let draft =
        first_send::Draft::new(view.mode, plan, selected).with_journal(expected.journal.clone());
    draft.fill(&mut result);
    *pending = Some(Review {
        revision,
        target: expected,
        when: Instant::now(),
        draft: Some(draft),
    });
    Ok(result)
}

fn approved_mode(
    req: &Value,
    id: &str,
    token: &str,
    available: bool,
    age: Duration,
) -> Result<bool, String> {
    let in_place = req["inPlace"].as_bool().ok_or(CHANGED)?;
    if !matches!(
        req["action"].as_str(),
        Some("onboardPlan" | "onboardRecheck")
    ) || req["confirmed"] != true
        || req["revision"] != token
        || req["id"] != id
        || (in_place && !available)
        || age >= Duration::from_secs(300)
    {
        return Err(CHANGED.into());
    }
    Ok(in_place)
}

// Never return generated text, issue details, paths or remote URLs. A fixed
// vocabulary also bounds the response when thousands of files need attention.
fn issue_counts(issues: &[OnboardIssue]) -> (Vec<Value>, usize, usize) {
    let mut grouped = BTreeMap::new();
    let mut blocks = 0;
    for issue in issues {
        let warning = issue.severity == "warn";
        if !warning {
            blocks += 1;
        }
        let title = match issue.code.as_str() {
            "busy" => "Unity または Git が使用中です",
            "server-error" => "サーバーに接続できません",
            "root-url-mismatch" => "サーバーのアドレス設定が一致しません",
            "token-scope" => "リポジトリを作成する権限がありません",
            "name-taken" => "同名のリポジトリがあります",
            "repo-name-invalid" | "repo-name-fixed" => "リポジトリ名を確認してください",
            "not-unity" => "Unity プロジェクトの構成が不足しています",
            "visible-meta" => "Visible Meta Files を確認してください",
            "force-text" => "Force Text を確認してください",
            "missing-meta" => ".meta ファイルが不足しています",
            "orphan-meta" => "対応するファイルのない .meta があります",
            "case-collision" | "unicode-collision" => "ファイル名が重複しています",
            "reserved-name" | "long-path" | "nfd-name" => "ファイル名や長さを確認してください",
            "large-file" => "LFS 対象外の大きなファイルがあります",
            "no-lfs-rules" => "LFS の設定がありません",
            "nested-git" | "existing-git" | "git-shape" => {
                "既存の Git リポジトリを確認してください"
            }
            "never-sent-leaked" => "Unity の再生成フォルダーが送信対象です",
            "symlink" => "シンボリックリンクがあります",
            "external-package-ref" | "handmade-package" | "package-note" => {
                "パッケージ構成を確認してください"
            }
            _ => "通常版で詳細を確認してください",
        };
        *grouped.entry((warning, title)).or_insert(0usize) += 1;
    }
    let rows = grouped
        .into_iter()
        .map(|((warning, title), count)| json!({"blocking":!warning,"title":title,"count":count}))
        .collect();
    (rows, blocks, issues.len() - blocks)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stored_unstarted_folder_allows_copy_but_not_a_resume_or_release() {
        // real_project denotes an existing trusted in-place record, not
        // every production folder. A plain registered project offers copy.
        let mut row = ProjectRow {
            path: String::new(),
            normalized_path: String::new(),
            name: String::new(),
            source: "manual".into(),
            source_label: String::new(),
            registration: "disabled".into(),
            list_label: String::new(),
            enabled: false,
            stored: true,
            stored_enabled: false,
            switch_enabled: false,
            switch_reason: String::new(),
            can_disable: false,
            can_remove: true,
            sandbox: false,
            real_project: false,
            in_place: true,
            repo_ready: false,
            folder_exists: true,
            record_only: false,
            remote: None,
            project_id: None,
            onboard: "copy".into(),
            unpushed: 0,
            release_pending: false,
            can_relocate: false,
        };
        assert!(check_row(&row));
        row.in_place = false;
        assert!(check_row(&row));
        row.sandbox = true;
        row.onboard = "onboard".into();
        assert!(check_row(&row));
        row.release_pending = true;
        assert!(!check_row(&row));
        row.release_pending = false;
        row.onboard = "retry".into();
        assert!(!check_row(&row));
        assert!(!retry_row(&row));
        row.registration = "onboarding".into();
        assert!(retry_row(&row));
        row.stored_enabled = true;
        assert!(!retry_row(&row));
        row.stored_enabled = false;
        row.registration = "disabled".into();
        row.onboard = "copy".into();
        row.sandbox = false;
        row.real_project = true;
        assert!(!check_row(&row));
        row.real_project = false;
        row.stored = false;
        assert!(!check_row(&row));
        row.source = "alcom".into();
        assert!(!check_row(&row));
        row.registration = "unmanaged".into();
        assert!(check_row(&row));
        row.unpushed = 1;
        assert!(!check_row(&row));
    }

    #[test]
    fn retry_summary_only_includes_known_files_and_flags() {
        let mut journal = Journal {
            created: vec![".git".into(), ".vcc-git-sync/project.json".into()],
            modified: vec![".gitignore".into()],
            remote: Some("hidden".into()),
            last_error: Some("hidden".into()),
            state: onboard::STATE_ABANDONED.into(),
            repo_id: Some(3),
            ..Default::default()
        };
        assert!(known_files(&journal));
        let mut output = json!({});
        describe_retry(&mut output, Some(&journal));
        assert_eq!(output["fixedName"], true);
        assert_eq!(output["abandoned"], true);
        assert!(!output.to_string().contains("hidden"));
        journal.created.push("../secret".into());
        assert!(!known_files(&journal));
    }

    #[test]
    fn approval_is_bound_to_the_reviewed_project_and_available_modes() {
        let req = json!({"action":"onboardPlan", "confirmed":true, "id":"abc", "revision":"one", "inPlace":false});
        let check = |req: &Value| approved_mode(req, "abc", "one", false, Duration::ZERO);
        assert_eq!(check(&req), Ok(false));
        for (key, value) in [
            ("id", json!("def")),
            ("revision", json!("old")),
            ("confirmed", json!(false)),
            ("inPlace", json!(true)),
            ("inPlace", Value::Null),
            ("action", json!("onboardRun")),
        ] {
            let mut changed = req.clone();
            changed[key] = value;
            assert!(check(&changed).is_err());
        }
        assert!(approved_mode(&req, "abc", "one", true, Duration::from_secs(300)).is_err());
        let mut in_place = req;
        in_place["inPlace"] = json!(true);
        assert_eq!(
            approved_mode(&in_place, "abc", "one", true, Duration::ZERO),
            Ok(true)
        );
    }

    #[test]
    fn issues_only_expose_known_titles_and_counts() {
        let issue = |severity: &str, code: &str| OnboardIssue {
            id: "hidden".into(),
            severity: severity.into(),
            code: code.into(),
            title: "hidden".into(),
            detail: "hidden".into(),
            guidance: "hidden".into(),
            path: Some("hidden".into()),
            size_bytes: None,
            actions: vec![],
        };
        let (rows, blocks, warnings) = issue_counts(&[
            issue("warn", "hidden"),
            issue("block", "missing-meta"),
            issue("block", "missing-meta"),
        ]);
        assert_eq!((blocks, warnings), (2, 1));
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["count"], 2);
        assert_eq!(rows[0]["blocking"], true);
        assert!(!json!(rows).to_string().contains("hidden"));
    }
}
