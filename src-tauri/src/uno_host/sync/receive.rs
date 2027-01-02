//! Explicit server read -> local destination review -> single confirmed clone.
//! The UI never supplies a remote, repository ID or owner.
pub(super) mod folder;
pub(super) mod pinned;

use super::{FAILED, Source, Trial, isolated, progress, projects, revision, server};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};
use vcc_git_sync::{
    autosync::AutoSettings,
    onboard::ServerProject,
    registry::RegistryOptions,
    service::{CloneOutcome, ServerView},
};

const CHANGED: &str =
    "確認期限が切れたか、サーバーの設定や対象が変わりました。一覧を読み直してください。";
const NO_SERVER: &str = "「サーバーの登録・確認」で接続先とユーザー名を登録してください。";
const LIST_ERROR: &str =
    "サーバーの一覧を取得できません。接続先、登録したユーザー名、アクセス権を確認してください。";
const CLONE_ERROR: &str = "取得の完了を確認できません。接続、権限、空き容量と取得先に残ったファイルを確認し、一覧を読み直してください。";

pub(super) struct Review {
    revision: String,
    when: Instant,
    snapshot: server::Snapshot,
    step: Step,
}

enum Step {
    Check,
    Listed(Arc<HashMap<String, ServerProject>>),
    Planned {
        rows: Arc<HashMap<String, ServerProject>>,
        key: String,
        project: Box<ServerProject>,
        dest: String,
        folder: folder::Folder,
    },
}

impl Review {
    fn new(snapshot: server::Snapshot, step: Step) -> Result<Self, String> {
        Ok(Self {
            revision: revision()?,
            when: Instant::now(),
            snapshot,
            step,
        })
    }

    fn verify(&self, req: &Value, snapshot: &server::Snapshot) -> Result<(), String> {
        if self.snapshot != *snapshot
            || self.when.elapsed() >= Duration::from_secs(300)
            || req["revision"] != self.revision
        {
            return Err(CHANGED.into());
        }
        Ok(())
    }
}

fn label(s: &str) -> String {
    s.chars()
        .filter(|c| {
            !c.is_control() && !matches!(*c, '\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        })
        .take(100)
        .collect()
}

// Don't forward untrusted diagnostics, remote URLs or local matches.
fn listing(view: ServerView, snapshot: server::Snapshot) -> Result<(Value, Review), String> {
    let mut skipped = view.listing.skipped;
    let mut rows = Vec::new();
    let mut index = HashMap::new();
    let root = Path::new(&view.clone_root);
    for row in view.listing.projects {
        if !pinned::eligible(&view.server_url, &view.listing.owner, &row) {
            skipped += 1;
            continue;
        }
        let key = revision()?;
        let dest = if root.is_absolute() {
            root.join(&row.repo.name).display().to_string()
        } else {
            String::new()
        };
        rows.push(json!({"key":key,"name":row.repo.name,"dest":dest,
            "createdBy":label(&row.created_by),"createdAt":label(&row.created_at),
            "updatedAt":label(&row.repo.updated_at),"sizeKb":row.repo.size_kb}));
        index.insert(key, row);
    }
    let review = Review::new(snapshot, Step::Listed(Arc::new(index)))?;
    Ok((
        json!({"revision":review.revision, "projects":rows,"skipped":skipped,
        "here":view.listing.here.len(),"warnings":view.listing.warnings.len()}),
        review,
    ))
}

fn plan(
    rows: &Arc<HashMap<String, ServerProject>>,
    req: &Value,
    opts: &RegistryOptions,
    snapshot: server::Snapshot,
) -> Result<(Value, Review), String> {
    let key = req["key"].as_str().ok_or(CHANGED)?;
    let row = rows.get(key).ok_or(CHANGED)?;
    let dest = req["dest"].as_str().ok_or(CHANGED)?;
    let folder = folder::check(Path::new(dest), opts)?;
    let review = Review::new(
        snapshot,
        Step::Planned {
            rows: Arc::clone(rows),
            key: key.into(),
            project: Box::new(row.clone()),
            dest: dest.into(),
            folder,
        },
    )?;
    Ok((
        json!({"revision":review.revision,"key":key,"name":row.repo.name,"dest":dest}),
        review,
    ))
}

fn completion(
    key: &str,
    project: &ServerProject,
    dest: &str,
    outcome: CloneOutcome,
) -> Result<Value, String> {
    let report = outcome.report;
    if report.path != dest || report.project_id != project.project_id {
        return Err(CLONE_ERROR.into());
    }
    let done = report.status == "done";
    Ok(
        json!({"key":key,"name":project.repo.name,"dest":dest,"done":done,
        "enabled":done && outcome.enabled,"registryNote":outcome.registry_note.is_some(),
        "protection":match report.protection.as_str() {"protected"=>"protected","protect"=>"protect",_=>"unknown"},
        "warnings":report.warnings.len()}),
    )
}

fn clone_reviewed(
    opts: &RegistryOptions,
    settings: &AutoSettings,
    req: &Value,
    step: Step,
) -> Result<Value, String> {
    let Step::Planned {
        key,
        project,
        dest,
        folder,
        ..
    } = step
    else {
        return Err(CHANGED.into());
    };
    if req["key"] != key || req["dest"] != dest || req["confirmed"] != true {
        return Err(CHANGED.into());
    }
    let path = Path::new(&dest);
    let _pin = folder.pin()?;
    if folder::check(path, opts)? != folder {
        return Err(CHANGED.into());
    }
    let jobs = Mutex::new(progress::Jobs::default());
    let service = server::service(opts)?
        .with_api_factory(pinned::factory(settings, Some(&project)))
        .with_progress_hook(Arc::new(move |sample| {
            let update = jobs.lock().ok().and_then(|mut jobs| jobs.record(sample));
            if let Some(update) = update {
                super::super::send(json!({"syncProgress":update}));
            }
        }));
    let outcome = service
        .clone_server(&project.repo.name, Some(path))
        .map_err(|_| CLONE_ERROR)?;
    completion(&key, &project, &dest, outcome)
}

pub(super) fn dispatch(
    app: &AppHandle,
    req: &Value,
    active: bool,
    pending: &mut Option<Review>,
) -> Result<Value, String> {
    let previous = pending.take();
    if isolated() || app.try_state::<Trial>().is_none() {
        return Err("分離した確認用の環境ではサーバーへの接続と取得はできません。".into());
    }
    if active {
        return Err("同期を停止してからプロジェクトを取得してください。".into());
    }
    if !req["id"].is_null() {
        return Err(CHANGED.into());
    }
    let source = app.try_state::<Source>().ok_or(FAILED)?;
    let _lease = crate::library_migration::sync_lease(source.0.parent().ok_or(FAILED)?)
        .map_err(|_| "通常版、Preview、旧版をトレイからも終了して、もう一度お試しください。")?;
    let opts = projects::sync_options().map_err(|_| FAILED)?;
    let (snapshot, settings) = server::read(&opts)?;
    if settings.server_url.is_empty() || settings.username.is_empty() {
        return Err(NO_SERVER.into());
    }
    let url = server::address(&settings.server_url)?;
    let action = req["action"].as_str().ok_or(CHANGED)?;
    if action == "receiveCheck" {
        let review = Review::new(snapshot, Step::Check)?;
        let view = json!({"serverUrl":url,"username":settings.username,
            "unencrypted":url.starts_with("http://"),"revision":review.revision});
        *pending = Some(review);
        return Ok(view);
    }
    let previous = previous.ok_or(CHANGED)?;
    previous.verify(req, &snapshot)?;
    if action == "receivePlan" {
        let (Step::Listed(rows) | Step::Planned { rows, .. }) = &previous.step else {
            return Err(CHANGED.into());
        };
        match plan(rows, req, &opts, snapshot) {
            Ok((result, review)) => {
                *pending = Some(review);
                return Ok(result);
            }
            Err(error) => {
                *pending = Some(previous);
                return Err(error);
            }
        }
    }
    let step = previous.step;
    let (result, review) = match (action, step) {
        ("receiveList", Step::Check) if req["confirmed"] == true => {
            let service =
                server::service(&opts)?.with_api_factory(pinned::factory(&settings, None));
            let view = service.server_projects().map_err(|_| LIST_ERROR)?;
            if view.server_url != url
                || !view.listing.owner.eq_ignore_ascii_case(&settings.username)
                || server::read(&opts)?.0 != snapshot
            {
                return Err(CHANGED.into());
            }
            listing(view, snapshot)?
        }
        ("receiveApply", step) => return clone_reviewed(&opts, &settings, req, step),
        _ => return Err(CHANGED.into()),
    };
    *pending = Some(review);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use vcc_git_sync::{
        forgejo::ServerRepo,
        onboard::{CloneReport, ServerListing},
    };

    fn project() -> ServerProject {
        ServerProject {
            repo: ServerRepo {
                id: 42,
                owner: "alice".into(),
                name: "MyWorld".into(),
                clone_url: "https://forge.example.test/sub/alice/MyWorld.git".into(),
                default_branch: "main".into(),
                empty: false,
                private: true,
                updated_at: "".into(),
                size_kb: 40,
            },
            project_id: "11111111-2222-4333-8444-555555555555".into(),
            created_by: "PC".into(),
            created_at: "".into(),
            local_path: None,
        }
    }

    #[test]
    fn list_is_filtered_and_only_the_reviewed_destination_can_be_used() {
        let root = tempfile::tempdir().unwrap();
        let opts = RegistryOptions {
            config_path: root.path().join("config/config.toml"),
            vcc_root: root.path().join("vcc"),
        };
        let read = || server::read(&opts).unwrap().0;
        let mut other = project();
        other.repo.clone_url = "https://other.invalid/private.git".into();
        let mut here = project();
        here.local_path = Some("private location".into());
        let view = ServerView {
            server_url: "https://forge.example.test/sub/".into(),
            clone_root: root.path().display().to_string(),
            listing: ServerListing {
                owner: "alice".into(),
                projects: vec![project(), other],
                here: vec![here],
                skipped: 1,
                warnings: vec!["private diagnostic".into()],
            },
        };
        let (list, mut record) = listing(view, read()).unwrap();
        assert_eq!(list["skipped"], 2);
        assert_eq!(list["here"], 1);
        assert!(!list.to_string().contains("private") && !list.to_string().contains(".git"));
        let row = &list["projects"][0];
        assert_eq!(row["name"], "MyWorld");
        assert!(record.verify(&list, &read()).is_ok());
        record.when -= Duration::from_secs(301);
        assert!(record.verify(&list, &read()).is_err());
        let Step::Listed(rows) = record.step else {
            panic!()
        };
        assert!(
            plan(
                &rows,
                &json!({"key":"unknown","dest":row["dest"]}),
                &opts,
                read()
            )
            .is_err()
        );
        let (details, review) = plan(&rows, row, &opts, read()).unwrap();
        assert!(review.verify(&list, &read()).is_err());
        assert_ne!(details["revision"], list["revision"]);
        assert!(clone_reviewed(&opts, &AutoSettings::default(), &details, review.step).is_err());
        let (_, review) = plan(&rows, row, &opts, read()).unwrap();
        let mut changed = details;
        changed["confirmed"] = json!(true);
        changed["dest"] = json!(root.path().join("Different"));
        assert!(clone_reviewed(&opts, &AutoSettings::default(), &changed, review.step).is_err());
        assert!(!root.path().join("MyWorld").exists());
    }

    #[test]
    fn incomplete_restore_is_not_reported_as_synced_and_diagnostics_are_private() {
        let row = project();
        let result = CloneOutcome {
            enabled: false,
            registry_note: Some("private location".into()),
            report: CloneReport {
                status: "restore-incomplete".into(),
                message: "private".into(),
                path: "dest".into(),
                remote: row.repo.clone_url.clone(),
                project_id: row.project_id.clone(),
                restore: None,
                restore_error: Some("private".into()),
                alcom_hint: "private".into(),
                protection: "unknown".into(),
                warnings: vec!["private".into()],
            },
        };
        let view = completion("key", &row, "dest", result).unwrap();
        assert_eq!(view["done"], false);
        assert_eq!(view["enabled"], false);
        assert_eq!(view["warnings"], 1);
        assert!(!view.to_string().contains("private") && !view.to_string().contains(".git"));
    }
}
