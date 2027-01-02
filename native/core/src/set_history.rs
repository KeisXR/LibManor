//! One undo slot per live desktop session. The UI gets only a revision.
//! File names, order and the destination all come from the original transaction.
use super::{
    asset_sets::{AssetSet, Entry},
    edit_set,
};
use rusqlite::Connection;
use std::sync::Mutex;

const STALE: &str = "セットの内容が変わったため元に戻せません。最新の内容を確認してください。";

struct Change {
    revision: u64,
    set_id: String,
    folder_id: Option<String>,
    before: Vec<Entry>,
    after: Vec<Entry>,
}

#[derive(Default)]
pub struct SetHistory(Mutex<Option<Change>>);

pub(super) fn change(
    db: &mut Connection,
    set_id: &str,
    section: Option<&str>,
    history: Option<&SetHistory>,
    edit: impl FnOnce(&Connection, &mut AssetSet) -> Result<bool, String>,
) -> Result<Option<u64>, String> {
    // The legacy unscoped command can affect several folders at once.
    let (Some(history), Some(section)) = (history, section) else {
        edit_set(db, set_id, history.is_some(), edit)?;
        return Ok(None);
    };
    let folder_id = (!section.is_empty()).then(|| section.to_owned());
    let mut slot = history.0.lock().map_err(|_| STALE)?;
    let mut pending = None;
    edit_set(db, set_id, true, |tx, set| {
        let before = set.entries(folder_id.clone())?.clone();
        if !edit(tx, set)? {
            return Ok(false);
        }
        let after = set.entries(folder_id.clone())?.clone();
        pending = Some(Change {
            revision: u64::from(getrandom::u32().map_err(|_| "変更の記録を作成できません。")?),
            set_id: set_id.to_owned(),
            folder_id,
            before,
            after,
        });
        Ok(true)
    })?;
    let revision = pending.as_ref().map(|change| change.revision);
    if pending.is_some() {
        *slot = pending;
    }
    Ok(revision)
}

impl SetHistory {
    pub(super) fn undo(
        &self,
        db: &mut Connection,
        set_id: &str,
        revision: u64,
    ) -> Result<(), String> {
        let mut slot = self.0.lock().map_err(|_| STALE)?;
        let last = slot
            .as_ref()
            .filter(|c| c.revision == revision && c.set_id == set_id)
            .ok_or(STALE)?;
        edit_set(db, set_id, true, |_, set| {
            let current = set.entries(last.folder_id.clone())?;
            if *current != last.after {
                return Err(STALE.into());
            }
            current.clone_from(&last.before);
            Ok(true)
        })?;
        *slot = None;
        Ok(())
    }
}
