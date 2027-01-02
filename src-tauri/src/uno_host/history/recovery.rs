//! Standalone history recovery for the Windows trial. The session can exist
//! without AppState. Store paths come only from the private engine's scan.
use super::{bytes, local, present, registry, work};
use crate::history_locations as locations;
use crate::{local_history as history, progress::ProgressGuard};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
};
use tauri::{AppHandle, Manager};

const INVALID: &str = "救出する履歴と操作内容を確認してください。";
const STALE: &str =
    "履歴の保存先が変わったか、同じ識別子が複数あります。一覧を読み直してください。";
const INCOMPLETE: &str = "中断した救出と保存先を確認できません。一覧を読み直してください。";
const CONFIRM: &str = "元のプロジェクトと別の救出先を確認してから実行してください。";
type Result<T> = std::result::Result<T, String>;

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Request {
    Status {},
    Stores {},
    AddRoot {
        store_path: String,
        confirmed: bool,
    },
    Points {
        store_id: String,
        verify: bool,
    },
    Describe {
        store_id: String,
        point_id: String,
    },
    ConfirmInput {
        store_id: String,
        source: Option<String>,
        rescue_only: Option<String>,
        confirmed: bool,
    },
    Plan {
        store_id: String,
        point_id: String,
        destination: String,
    },
    Export {
        store_id: String,
        point_id: String,
        destination: String,
        export_id: String,
        job_key: String,
        confirmed: bool,
    },
    Resume {
        store_id: String,
        destination: String,
        export_id: String,
        job_key: String,
        confirmed: bool,
    },
    CancelExport {
        store_id: String,
        destination: String,
        export_id: String,
        confirmed: bool,
    },
}

impl Request {
    fn parse(mut input: Value) -> Result<Self> {
        if input.as_object_mut().and_then(|o| o.remove("op")) != Some(json!("historyRecovery")) {
            return Err(INVALID.into());
        }
        let req: Self = serde_json::from_value(input).map_err(|_| INVALID)?;
        match &req {
            Self::AddRoot {
                confirmed: false, ..
            } => return Err("救出用の一覧に追加する保存先を確認してください。".into()),
            Self::ConfirmInput {
                confirmed: false, ..
            }
            | Self::Export {
                confirmed: false, ..
            }
            | Self::Resume {
                confirmed: false, ..
            }
            | Self::CancelExport {
                confirmed: false, ..
            } => return Err(CONFIRM.into()),
            Self::ConfirmInput {
                source,
                rescue_only,
                ..
            } if source.is_some() == rescue_only.is_some() => return Err(INVALID.into()),
            Self::Export { job_key, .. } | Self::Resume { job_key, .. }
                if job_key.len() != 32 || !job_key.bytes().all(|b| b.is_ascii_hexdigit()) =>
            {
                return Err(INVALID.into());
            }
            _ => (),
        }
        Ok(req)
    }
}

// Never follow a link at any level of the private store hierarchy, even
// when the usual library initialization and migration checks could not run.
pub(in crate::uno_host) fn available(root: &Path) -> bool {
    // Keep the re-scan action available while an external drive is detached.
    local(&root.join("local-history")).is_ok()
        || crate::history_locations::Catalog::load(root).is_ok_and(|c| c.has_locations())
        || locations::Rescue::available(root)
}

#[derive(Default)]
pub(in crate::uno_host) struct Session {
    stores: HashMap<String, Binding>,
}

struct Binding {
    path: String,
    folder_id: String,
}

fn bind(store: &str, path: &str, allowed: &[PathBuf]) -> Result<Binding> {
    let folder = Path::new(path);
    if store.is_empty()
        || !folder
            .parent()
            .is_some_and(|p| allowed.iter().any(|dir| dir == p))
    {
        return Err(STALE.into());
    }
    local(folder)?;
    let identity: Value =
        serde_json::from_slice(&bytes(&folder.join("store.json"), 65536).map_err(|_| STALE)?)
            .map_err(|_| STALE)?;
    if identity["format"] != 1 || identity["store_id"] != store {
        return Err(STALE.into());
    }
    Ok(Binding {
        path: path.to_owned(),
        folder_id: registry::read_dir_file_id(folder).ok_or(STALE)?,
    })
}

fn drive_path(path: &mut String) {
    if let Some(tail) = path.strip_prefix(r"\\?\")
        && matches!(tail.as_bytes(), [a, b':', b'\\', ..] if a.is_ascii_alphabetic())
    {
        *path = tail.to_owned();
    }
}

fn progress(guard: &Arc<ProgressGuard>) -> impl Fn(usize, usize) + Send + 'static {
    let guard = Arc::clone(guard);
    move |done, total| {
        guard.update(
            done as u32,
            total as u32,
            format!("{done} / {total} 件の履歴を確認しています"),
        )
    }
}

async fn points(
    app: &AppHandle,
    store: String,
    verify: bool,
) -> Result<history::LocalHistoryPointsReply> {
    let guard = Arc::new(ProgressGuard::new(
        app.clone(),
        "local-history-recovery-points",
    ));
    let mut list = history::local_history_recovery_points_native(
        app.clone(),
        app.state(),
        store,
        verify,
        progress(&guard),
    )
    .await?;
    drive_path(&mut list.store_path);
    for pending in &mut list.incomplete_exports {
        drive_path(&mut pending.destination);
    }
    guard.done_with(list.points.len() as u32, "履歴の時点を確認しました");
    Ok(list)
}

impl Session {
    fn resolve(&self, id: &str, allowed: &[PathBuf]) -> Result<String> {
        let current = self.stores.get(id).ok_or(STALE)?;
        if bind(id, &current.path, allowed)?.folder_id != current.folder_id {
            return Err(STALE.into());
        }
        Ok(current.path.clone())
    }

    async fn scan(&mut self, app: &AppHandle, root: &Path) -> Result<Value> {
        self.stores.clear();
        let guard = Arc::new(ProgressGuard::new(
            app.clone(),
            "local-history-recovery-stores",
        ));
        let mut reply = history::local_history_recovery_stores_native(
            app.clone(),
            app.state(),
            progress(&guard),
        )
        .await?;
        if let Ok(catalog) = crate::history_locations::Catalog::load(root) {
            for path in catalog.unavailable() {
                reply.unreadable_stores.push(history::LocalHistoryUnreadableStore {
                    store_path: path.to_string_lossy().into_owned(),
                    error: "登録時の保存先を確認できません。元のドライブを接続して、一覧を更新してください。".into(),
                });
            }
        }
        let mut allowed = locations::roots(root);
        allowed.extend(
            app.state::<history::LocalHistoryState>()
                .trial_rescue
                .verified(),
        );
        let mut counts = HashMap::new();
        for s in &reply.stores {
            *counts.entry(s.store_id.clone()).or_insert(0) += 1;
        }
        reply.stores.retain(|store| {
            if counts[&store.store_id] == 1
                && let Ok(item) = bind(&store.store_id, &store.store_path, &allowed)
            {
                self.stores.insert(store.store_id.clone(), item);
                return true;
            }
            reply
                .unreadable_stores
                .push(history::LocalHistoryUnreadableStore {
                    store_path: store.store_path.clone(),
                    error: STALE.into(),
                });
            false
        });
        guard.done_with(
            (reply.stores.len() + reply.unreadable_stores.len()) as u32,
            "履歴の保存先を確認しました",
        );
        Ok(json!(reply))
    }

    pub(in crate::uno_host) async fn execute(
        &mut self,
        app: &AppHandle,
        root: &Path,
        original: &Path,
        req: Value,
    ) -> Result<Value> {
        let request = Request::parse(req)?;
        local(root)?;
        let state = app.state::<history::LocalHistoryState>();
        let history_root = root.join("local-history");
        if present(&history_root)? {
            local(&history_root)?;
        }
        if matches!(request, Request::Status {}) {
            let mut status = json!(history::local_history_recovery_status_native(
                app.clone(),
                app.state()
            )?);
            if let Err(error) = crate::history_locations::Catalog::load(root) {
                status["locationError"] = json!(error);
            }
            status["recoveryCandidates"] = json!(state.trial_rescue.candidates(root));
            return Ok(status);
        }
        if !history::supported() {
            return Err("この試用版には改変履歴エンジンが含まれていません。".into());
        }
        let target = |dest: &str, resume: bool| {
            work::external_destination(
                Path::new(dest),
                &[root.parent().ok_or(INVALID)?, original],
                resume,
            )
        };
        let resolve = |id: &str| {
            let mut allowed = locations::roots(root);
            allowed.extend(state.trial_rescue.verified());
            self.resolve(id, &allowed)
        };
        match request {
            Request::Status {} => unreachable!(),
            Request::AddRoot { store_path, .. } => {
                let added = state
                    .trial_rescue
                    .add(root, original, Path::new(&store_path))?;
                let mut reply = self.scan(app, root).await?;
                reply["addedRoot"] = json!(added);
                Ok(reply)
            }
            Request::Stores {} => self.scan(app, root).await,
            Request::Points { store_id, verify } => {
                Ok(json!(points(app, resolve(&store_id)?, verify).await?))
            }
            Request::Describe { store_id, point_id } => Ok(json!(
                history::local_history_recovery_describe_native(
                    app.clone(),
                    app.state(),
                    resolve(&store_id)?,
                    point_id
                )
                .await?
            )),
            Request::ConfirmInput {
                store_id,
                source,
                rescue_only,
                ..
            } => {
                let store = resolve(&store_id)?;
                if let Some(ref dest) = rescue_only {
                    target(dest, false)?;
                }
                if let Some(ref path) = source {
                    local(Path::new(path))?;
                }
                history::local_history_recovery_confirm_input_native(
                    app.clone(),
                    app.state(),
                    store,
                    source,
                    rescue_only,
                )
                .await?;
                Ok(json!({}))
            }
            Request::Plan {
                store_id,
                point_id,
                destination,
            } => {
                let store = resolve(&store_id)?;
                target(&destination, false)?;
                let mut plan = history::local_history_recovery_plan_export_native(
                    app.clone(),
                    app.state(),
                    store,
                    point_id,
                    destination,
                )
                .await?;
                drive_path(&mut plan.store_path);
                drive_path(&mut plan.destination);
                Ok(json!(plan))
            }
            Request::Export {
                store_id,
                point_id,
                destination,
                export_id,
                job_key,
                ..
            } => {
                let store = resolve(&store_id)?;
                target(&destination, false)?;
                let mut result = history::local_history_recovery_export_native(
                    app.clone(),
                    app.state(),
                    store,
                    point_id,
                    destination,
                    Some(export_id),
                    Some(job_key),
                )
                .await?;
                drive_path(&mut result.store_path);
                drive_path(&mut result.destination);
                Ok(json!(result))
            }
            Request::Resume {
                store_id,
                export_id,
                destination,
                job_key,
                ..
            } => {
                let store = resolve(&store_id)?;
                target(&destination, true)?;
                check_incomplete(app, &store, &export_id, &destination).await?;
                let notice = history::local_history_recovery_resume_export_native(
                    app.clone(),
                    app.state(),
                    store,
                    export_id,
                    Some(job_key),
                )
                .await?;
                Ok(json!({"destination":destination,"vpmNotice":notice}))
            }
            Request::CancelExport {
                store_id,
                export_id,
                destination,
                ..
            } => {
                let store = resolve(&store_id)?;
                target(&destination, true)?;
                check_incomplete(app, &store, &export_id, &destination).await?;
                history::local_history_recovery_cancel_export_native(
                    app.clone(),
                    app.state(),
                    store,
                    export_id,
                )
                .await?;
                Ok(json!({}))
            }
        }
    }
}

async fn check_incomplete(app: &AppHandle, store: &str, id: &str, destination: &str) -> Result<()> {
    let list = points(app, store.to_owned(), false).await?;
    let mut found = list
        .incomplete_exports
        .iter()
        .filter(|item| item.export_id == id);
    if !found
        .next()
        .is_some_and(|item| item.destination == destination)
        || found.next().is_some()
    {
        return Err(INCOMPLETE.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn offline_external_root_keeps_recovery_available_without_a_standard_store() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("trial/uno-live");
        let parent = dir.path().join("backups");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir(&parent).unwrap();
        assert!(!available(&data));
        crate::history_locations::Catalog::load(&data)
            .unwrap()
            .select(
                &data,
                &dir.path().join("regular"),
                parent.to_str(),
                true,
                true,
            )
            .unwrap();
        std::fs::rename(&parent, dir.path().join("detached")).unwrap();
        assert!(available(&data));
        assert!(!parent.exists());
    }

    #[test]
    fn explicit_confirmation_and_scoped_parameters() {
        fn accepts(mut fields: Value) -> bool {
            fields["op"] = json!("historyRecovery");
            Request::parse(fields).is_ok()
        }
        assert!(accepts(json!({"action":"stores"})));
        assert!(!accepts(json!({"action":"stores","root":"elsewhere"})));
        let mut protect = json!({"action":"confirmInput","storeId":"store","source":"folder"});
        assert!(!accepts(protect.clone()));
        protect["confirmed"] = json!(true);
        assert!(accepts(protect.clone()));
        protect["rescueOnly"] = json!("other");
        assert!(!accepts(protect));
        let mut job = json!({"action":"resume","storeId":"store","destination":"folder",
            "exportId":"id","jobKey":"1234","confirmed":true});
        assert!(!accepts(job.clone()));
        job["jobKey"] = json!("a".repeat(32));
        assert!(accepts(job.clone()));
        job["confirmed"] = json!(false);
        assert!(!accepts(job));
    }

    #[cfg(windows)]
    #[test]
    fn scanned_store_cannot_be_replaced_even_with_a_copy_of_its_metadata() {
        use std::fs;
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let folder = root.join("local-history").join("store");
        fs::create_dir_all(&folder).unwrap();
        let path = folder.to_str().unwrap();
        let identity = folder.join("store.json");
        let metadata = br#"{"format":1,"store_id":"A"}"#;
        fs::write(&identity, metadata).unwrap();
        let mut session = Session::default();
        let allowed = locations::roots(root);
        assert!(session.resolve("A", &allowed).is_err());
        session
            .stores
            .insert("A".into(), bind("A", path, &allowed).unwrap());
        assert_eq!(session.resolve("A", &allowed).unwrap(), path);
        fs::write(&identity, br#"{"format":1,"store_id":"B"}"#).unwrap();
        assert!(session.resolve("A", &allowed).is_err());
        fs::rename(&folder, root.join("moved")).unwrap();
        fs::create_dir(&folder).unwrap();
        fs::write(&identity, metadata).unwrap();
        assert!(session.resolve("A", &allowed).is_err());
    }
}
