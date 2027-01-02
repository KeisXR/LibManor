//! A preview belongs to one project and one invocation of the status dialog.
//! The UI never supplies the project path, an expected head or a fingerprint.
use super::*;
use crate::project_sync::resolve;
use serde::{Serialize, de::DeserializeOwned};
use std::collections::HashSet;

const INVALID: &str = "同期の操作と選んだ内容を確認してください。";
const STALE: &str = "確認したあとに内容が変わったか、確認が切れました。もう一度、対象と変更内容を確かめてください。";

#[derive(Default)]
pub(super) struct Book {
    page: Option<(PathBuf, HashSet<String>)>,
    pending: Option<Pending>,
}

struct Pending {
    path: PathBuf,
    operation: Operation,
    snapshot: Value,
    review: String,
}

enum Operation {
    Conflict,
    Recover,
    Names,
    Restore { target: String, paths: Vec<String> },
}

fn field<T: DeserializeOwned>(value: &Value) -> Result<T, String> {
    T::deserialize(value).map_err(|_| INVALID.into())
}

fn report<T: Serialize>(result: vcc_git_sync::Result<T>) -> Result<Value, String> {
    serde_json::to_value(result.map_err(|e| e.to_string())?).map_err(|_| FAILED.into())
}

impl Operation {
    fn action(&self) -> &'static str {
        match self {
            Self::Conflict => "conflictApply",
            Self::Recover => "recoverOpen",
            Self::Names => "nameRepairApply",
            Self::Restore { .. } => "restoreApply",
        }
    }

    fn view(&self, service: &AppService, path: &Path) -> Result<Value, String> {
        match self {
            Self::Conflict => report(service.conflict_view(path)),
            Self::Recover => report(service.recover_view(path)),
            Self::Names => report(service.name_repair_view(path)),
            Self::Restore { target, paths } => report(service.restore_view(path, target, paths)),
        }
    }
}

impl Pending {
    fn apply(self, service: &AppService, path: &Path, req: &Value) -> Result<Value, String> {
        if req["confirmed"] != true {
            return Err(INVALID.into());
        }
        if self.path != path
            || req["review"] != self.review
            || req["action"] != self.operation.action()
            || self.operation.view(service, path)? != self.snapshot
        {
            return Err(STALE.into());
        }
        let plan = &self.snapshot;
        match self.operation {
            Operation::Conflict => {
                if plan["phase"] != "paused-conflict" {
                    return Err(STALE.into());
                }
                let choices = resolve::conflict_choices(field(&req["choices"])?)?;
                report(service.conflict_apply(path, &choices))
            }
            Operation::Recover => {
                let choice = match req["choice"].as_str() {
                    Some(kind @ ("retry" | "record")) => kind,
                    _ => return Err(INVALID.into()),
                };
                if plan["open_unsynced"] != true || plan["unity_open"] != false {
                    return Err(BUSY.into());
                }
                report(service.recover_open(path, choice))
            }
            Operation::Names => {
                let fingerprint =
                    resolve::repair_fingerprint(plan["fingerprint"].as_str().ok_or(STALE)?)?;
                let choices = resolve::repair_choices(field(&req["choices"])?)?;
                report(service.name_repair_apply(path, &fingerprint, &choices))
            }
            Operation::Restore { target, paths } => {
                let head = resolve::plan_head(plan["head"].as_str().ok_or(STALE)?)?;
                if plan["target"]["id"] != target
                    || plan["whole"] != paths.is_empty()
                    || !plan["blocking"].as_array().is_some_and(Vec::is_empty)
                {
                    return Err(STALE.into());
                }
                report(service.restore_apply_expecting(path, &target, &paths, &head))
            }
        }
    }
}

impl Book {
    pub(super) fn execute(
        &mut self,
        service: &AppService,
        path: &Path,
        req: &Value,
    ) -> Result<Value, String> {
        // Even a failed attempt consumes the previous preview. Replacing a
        // preview (e.g. a narrower restore) keeps the current history page.
        let previous = self.pending.take();
        let operation = match req["action"].as_str().ok_or(INVALID)? {
            "history" => {
                self.page = None;
                let skip = req.get("skip").map(field).transpose()?.unwrap_or(0);
                let limit = resolve::page_limit(req.get("limit").map(field).transpose()?);
                let page = service
                    .history(path, skip, limit)
                    .map_err(|e| e.to_string())?;
                self.page = Some((
                    path.to_owned(),
                    page.entries.iter().map(|e| e.id.clone()).collect(),
                ));
                return serde_json::to_value(page).map_err(|_| FAILED.into());
            }
            "restoreView" => {
                let target = resolve::plan_head(req["target"].as_str().ok_or(INVALID)?)?;
                if !self
                    .page
                    .as_ref()
                    .is_some_and(|(project, ids)| project == path && ids.contains(&target))
                {
                    return Err(STALE.into());
                }
                // Only an explicit [] is a whole-project request. A missing
                // field or a bad relative path must never widen the scope.
                let paths = resolve::relative_paths(field(&req["paths"])?)?;
                Operation::Restore { target, paths }
            }
            "conflictView" => Operation::Conflict,
            "recoverView" => Operation::Recover,
            "nameRepairView" => Operation::Names,
            "conflictApply" | "recoverOpen" | "nameRepairApply" | "restoreApply" => {
                self.page = None;
                return previous.ok_or(STALE)?.apply(service, path, req);
            }
            _ => return Err(INVALID.into()),
        };
        let mut snapshot = operation.view(service, path)?;
        let review = revision()?;
        self.pending = Some(Pending {
            path: path.to_owned(),
            operation,
            snapshot: snapshot.clone(),
            review: review.clone(),
        });
        snapshot["review"] = json!(review);
        Ok(snapshot)
    }
}

#[cfg(test)]
mod tests;
