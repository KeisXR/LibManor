//! One approved first upload. Work on the confirmed engine plan and its
//! choices only. Never accept a project path, remote or options on apply.
mod choices;
pub(super) mod forge;
#[cfg(test)]
mod local_tests;

use super::{CHANGED, progress, receive::folder, revision, server};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use vcc_git_sync::{
    autosync::AutoSettings,
    forgejo::{RootUrlStatus, repo_name_ok},
    onboard::{OnboardChoices, OnboardPlan, OnboardReport},
    registry::{RegistryOptions, list_registry},
    service::{AppService, PlanView},
};

const FAILED: &str = "初回送信の完了を確認できません。再送する前に、プロジェクトの登録、コピー先とサーバーの状態を確認してください。";
const NOT_READY: &str =
    "確認内容が変わったか、送信できない項目があります。内容を再検査してください。";

struct Approval {
    revision: String,
    copy: Option<(PathBuf, folder::Folder)>,
}

pub(super) struct Draft {
    mode: String,
    plan: OnboardPlan,
    selected: OnboardChoices,
    choices: choices::Choices,
    approval: Option<Approval>,
    journal: Option<vcc_git_sync::onboard::Journal>,
}

pub(super) fn inspect(
    opts: &RegistryOptions,
    settings: &AutoSettings,
) -> Result<AppService, String> {
    Ok(server::service(opts)?.with_api_factory(forge::factory(settings, None)))
}

impl Draft {
    pub(super) fn new(mode: String, plan: OnboardPlan, selected: OnboardChoices) -> Self {
        let choices = choices::Choices::new(&plan.issues, &selected);
        Self {
            mode,
            plan,
            selected,
            choices,
            approval: None,
            journal: None,
        }
    }

    pub(super) fn with_journal(mut self, journal: Option<vcc_git_sync::onboard::Journal>) -> Self {
        self.journal = journal;
        self
    }

    pub(super) fn select(&mut self, req: &Value) -> Result<OnboardChoices, String> {
        self.approval = None;
        self.choices.select(req)
    }

    fn can_send(&self) -> bool {
        self.plan.can_run
            && self.plan.server_ok
            && self.plan.repo_name_ok
            && repo_name_ok(&self.plan.repo_name)
            && self.plan.retry == self.journal.is_some()
            && self.plan.retry == (self.mode == "retry")
            && self
                .journal
                .as_ref()
                .is_none_or(|j| j.repo_id.is_none() || j.repo_name == self.plan.repo_name)
            && self.plan.name_taken.is_none()
            && !self.choices.truncated()
            && self.plan.root_url_status != RootUrlStatus::Mismatch
            && self.plan.issues.iter().all(|i| i.severity == "warn")
            && matches!(
                self.mode.as_str(),
                "copy" | "onboard" | "in-place" | "retry"
            )
    }

    pub(super) fn fill(&self, report: &mut Value) {
        report["choices"] = self.choices.view();
        report["choicesTruncated"] = json!(self.choices.truncated());
        report["canRun"] = json!(self.can_send());
        report["rootMismatch"] = json!(self.plan.root_url_status == RootUrlStatus::Mismatch);
        report["writes"] = json!(self.plan.writes);
    }

    pub(super) fn prepare(
        &mut self,
        id: &str,
        opts: &RegistryOptions,
        settings: &AutoSettings,
        req: &Value,
    ) -> Result<Value, String> {
        self.approval = None;
        if !self.can_send() {
            return Err(NOT_READY.into());
        }
        let copy = if self.mode == "copy" {
            let dest = PathBuf::from(req["dest"].as_str().ok_or(CHANGED)?);
            let checked =
                folder::check(&dest, opts).map_err(|e| e.replace("クローン先", "コピー先"))?;
            Some((dest, checked))
        } else {
            if !req["dest"].is_null() {
                return Err(CHANGED.into());
            }
            None
        };
        let approval = Approval {
            revision: revision()?,
            copy,
        };
        let result = json!({"id":id,"revision":approval.revision,"mode":self.mode,
            "dest":approval.copy.as_ref().map(|(dest,_)|dest),"repoName":self.plan.repo_name,
            "server":server::address(&settings.server_url)?,"username":settings.username});
        self.approval = Some(approval);
        Ok(result)
    }

    pub(super) fn approved(&self, req: &Value) -> bool {
        self.can_send()
            && req["confirmed"] == true
            && req["action"] == "onboardApply"
            && self
                .approval
                .as_ref()
                .is_some_and(|a| req["revision"] == a.revision)
    }

    pub(super) fn compare(&self, view: &PlanView) -> Result<(), String> {
        if view.mode != self.mode || view.plan != self.plan {
            return Err(NOT_READY.into());
        }
        Ok(())
    }

    pub(super) fn run(
        self,
        opts: &RegistryOptions,
        settings: &AutoSettings,
        path: &Path,
        req: &Value,
    ) -> Result<Value, String> {
        let jobs = Mutex::new(progress::Jobs::default());
        let api = match &self.journal {
            Some(journal) => forge::resume(settings, journal, &self.plan.repo_name),
            None => forge::factory(settings, Some(&self.plan.repo_name)),
        };
        let service = server::service(opts)?
            .with_api_factory(api)
            .with_progress_hook(Arc::new(move |event| {
                let update = jobs.lock().ok().and_then(|mut jobs| jobs.record(event));
                if let Some(update) = update {
                    super::super::send(json!({"syncProgress":update}));
                }
            }));
        self.execute(opts, &service, path, req)
    }

    fn execute(
        self,
        opts: &RegistryOptions,
        service: &AppService,
        path: &Path,
        req: &Value,
    ) -> Result<Value, String> {
        if !self.approved(req)
            || Path::new(&self.plan.path) != path
            || vcc_git_sync::onboard::read_journal(path).filter(|j| j.pending()) != self.journal
        {
            return Err(CHANGED.into());
        }
        let approval = self.approval.ok_or(CHANGED)?;
        let name = &self.plan.repo_name;
        let (report, folder) = match (self.mode.as_str(), approval.copy) {
            ("copy", Some((dest, checked))) => {
                let _pin = checked.pin()?;
                if folder::check(&dest, opts)? != checked {
                    return Err(CHANGED.into());
                }
                let result = service
                    .onboard_copy_with_choices(path, &dest, name, &self.selected)
                    .map_err(|_| FAILED)?;
                (result, dest)
            }
            ("in-place", None) => (
                service
                    .onboard_in_place_with_choices(path, name, &self.selected)
                    .map_err(|_| FAILED)?,
                path.to_path_buf(),
            ),
            ("onboard" | "retry", None) => (
                service
                    .onboard_run_with_choices(path, name, &self.selected)
                    .map_err(|_| FAILED)?,
                path.to_path_buf(),
            ),
            _ => return Err(CHANGED.into()),
        };
        finish(opts, &folder, report)
    }

    pub(super) fn revalidate(
        &self,
        opts: &RegistryOptions,
        settings: &AutoSettings,
        path: &Path,
    ) -> Result<(), String> {
        let view = inspect(opts, settings)?
            .onboard_plan_with_choices(
                path,
                Some(&self.plan.repo_name),
                self.mode == "in-place",
                &self.selected,
            )
            .map_err(|_| NOT_READY)?;
        self.compare(&view)
    }
}

fn finish(opts: &RegistryOptions, folder: &Path, report: OnboardReport) -> Result<Value, String> {
    let status = match report.status.as_str() {
        "done" if Path::new(&report.path) == folder => "done",
        "partial" => "partial",
        "blocked" => "blocked",
        "name-taken" => "name-taken",
        _ => return Err(FAILED.into()),
    };
    let enabled = status == "done"
        && list_registry(opts).is_ok_and(|list| {
            list.config_readable
                && list.projects.iter().any(|row| {
                    row.stored_enabled
                        && row.project_id.is_some()
                        && row.project_id == report.project_id
                        && vcc_git_sync::pathsafe::same_path(Path::new(&row.path), folder)
                            .unwrap_or(false)
                })
        });
    Ok(
        json!({"status":status,"enabled":enabled,"warnings":report.warnings.len(),"leftovers":report.leftovers.len()}),
    )
}
