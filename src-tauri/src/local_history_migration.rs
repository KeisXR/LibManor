//! Calls are serialized by the same per-store lock as captures and manual protection.
//! The engine can publish a sealed capture during recovery. Record the old endpoint
//! first, then use the first new durable generation, never the latest pair.
use super::{changes, engine};
use libmanor_history::{CaptureOutcome, CaptureReason, Store};
use serde::{Deserialize, Serialize};
use std::fs;

const FILE: &str = "unity-migration-pending.json";
const WARNING: &str = "Unity 6 移行前の履歴の保護を確認できませんでした。履歴のリストで移行後の「変更点を見る」を開き、「移行前の履歴を保護」を選んでください。";

#[derive(Serialize, Deserialize)]
pub(super) struct Intent {
    store_id: String,
    before: String,
    last_generation: u64,
    after: Option<String>,
}

impl Intent {
    fn read(store: &Store) -> Result<Option<Self>, String> {
        let path = store.root().join(FILE);
        let meta = match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Ok(meta) => meta,
            Err(_) => return Err(WARNING.into()),
        };
        if !meta.is_file() || meta.len() > 4096 || engine::is_link_or_reparse(&path)? {
            return Err(WARNING.into());
        }
        let bytes = fs::read(path).map_err(|_| WARNING)?;
        let intent: Self = serde_json::from_slice(&bytes).map_err(|_| WARNING)?;
        if intent.store_id != store.store_id() {
            return Err(WARNING.into());
        }
        Ok(Some(intent))
    }

    fn save(&self, store: &Store) -> Result<(), String> {
        let tmp = tempfile::NamedTempFile::new_in(store.root()).map_err(|_| WARNING)?;
        serde_json::to_writer(tmp.as_file(), self).map_err(|_| WARNING)?;
        tmp.as_file().sync_all().map_err(|_| WARNING)?;
        let path = store.root().join(FILE);
        if self.after.is_some() {
            tmp.persist(path)
        } else {
            tmp.persist_noclobber(path)
        }
        .map_err(|_| WARNING)?;
        Ok(())
    }

    fn resolve(&self, store: &mut Store, after: &str) -> Result<(), String> {
        let path = changes::PROJECT_VERSION;
        if let (Ok(Some(a)), Ok(Some(b))) = (
            store.index_lookup(&self.before, path),
            store.index_lookup(after, path),
        ) && a == b
        {
            return Ok(());
        }
        // A missing or stale index after publication is not fatal. Use the saved trees.
        let (entries, text) = store
            .diff_with_text(&self.before, after, |p| (p == path).then_some(0))
            .map_err(|_| WARNING)?;
        if changes::migration_versions(&text).is_some() {
            store.protect(&self.before, true).map_err(|_| WARNING)?;
        } else if entries
            .iter()
            .any(|e| e.path == path && e.change == "changed" && e.content_changed)
            && !matches!(text.get(path), Some([Some(_), Some(_)]))
        {
            return Err(WARNING.into());
        }
        Ok(())
    }
}

fn clear(store: &Store) -> Result<(), String> {
    fs::remove_file(store.root().join(FILE)).map_err(|_| WARNING.into())
}

pub(super) fn cancel_for(store: &Store, point: &str) -> Result<(), String> {
    if Intent::read(store)?.is_some_and(|i| i.before == point) {
        clear(store)?;
    }
    Ok(())
}

// Only called after the engine has recovered any interrupted publish. No marker
// means no work, including when browsing or comparing pre-existing histories.
pub(super) fn resume(store: &mut Store) -> Result<(), String> {
    let Some(intent) = Intent::read(store)? else {
        return Ok(());
    };
    let points = store.list_unverified().map_err(|_| WARNING)?;
    let mut durable = points.iter().filter(|p| p.reason != "working_backup");
    let previous = durable
        .clone()
        .rev()
        .find(|p| p.generation <= intent.last_generation);
    if !previous.is_some_and(|p| p.point_id == intent.before && !p.protected) {
        return clear(store);
    }
    if let Some(next) = durable.find(|p| p.generation > intent.last_generation) {
        if intent.after.as_ref().is_some_and(|id| id != &next.point_id) {
            return Err(WARNING.into());
        }
        intent.resolve(store, &next.point_id)?;
    }
    clear(store)
}

pub(super) fn prepare(store: &mut Store, reason: CaptureReason) -> Result<Option<Intent>, String> {
    resume(store)?;
    if matches!(
        reason,
        CaptureReason::WorkingBackup | CaptureReason::Initial
    ) {
        return Ok(None);
    }
    let points = store.list_unverified().map_err(|_| WARNING)?;
    let Some(previous) = points
        .iter()
        .rev()
        .find(|p| p.reason != "working_backup")
        .filter(|p| !p.protected)
    else {
        return Ok(None);
    };
    let intent = Intent {
        store_id: store.store_id().into(),
        before: previous.point_id.clone(),
        last_generation: points.last().unwrap().generation,
        after: None,
    };
    intent.save(store)?;
    Ok(Some(intent))
}

pub(super) fn complete(
    store: &mut Store,
    intent: Result<Option<Intent>, String>,
    result: &CaptureOutcome,
) -> Option<String> {
    if !result.published || result.reused {
        return None;
    }
    let mut intent = match intent {
        Ok(None) => return None,
        Ok(Some(intent)) => intent,
        Err(warning) => return Some(warning),
    };
    // Publication has already been confirmed, even if the index/receipt is pending.
    if let Err(warning) = intent.resolve(store, &result.point_id) {
        intent.after = Some(result.point_id.clone());
        // If the update fails, the original pre-publish marker still identifies the pair.
        let _ = intent.save(store);
        return Some(warning);
    }
    clear(store).err()
}
