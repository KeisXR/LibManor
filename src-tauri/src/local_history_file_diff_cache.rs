//! One display-only result per app. Never cache photos, verification state,
//! catalog membership, restore decisions, or the merged snapshot comparison.
use super::{read_dir_file_id, unpoisoned};
use crate::local_history_visual_diff::VisualStructuredDiff;
use crate::local_history_visuals::CatalogPointInfo;
use libmanor_history::Store;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

#[derive(PartialEq, Eq)]
struct Key {
    root: PathBuf,
    directory: String,
    store: String,
    sides: [(String, String); 2],
}

#[derive(Default)]
struct Slot {
    epoch: u64,
    entry: Option<(Key, Arc<VisualStructuredDiff>)>,
}

#[derive(Default)]
pub(super) struct Cache(Mutex<Slot>);

impl Cache {
    pub(super) fn clear(&self) {
        let mut slot = unpoisoned(&self.0);
        slot.epoch = slot.epoch.wrapping_add(1);
        slot.entry = None;
    }

    pub(super) fn compare(
        &self,
        store: &Store,
        live: &[CatalogPointInfo],
        left: &str,
        right: &str,
        load: impl FnOnce() -> Result<(VisualStructuredDiff, bool), String>,
    ) -> Result<VisualStructuredDiff, String> {
        let side = |id: &str| {
            live.iter()
                .find(|p| p.point_id == id && p.status != "missing")
                .map(|p| (id.to_owned(), p.content_id.clone()))
                .ok_or_else(|| "比較対象の復元点が見つかりません。".to_string())
        };
        let sides = [side(left)?, side(right)?];
        let Some(directory) =
            read_dir_file_id(store.root()).filter(|_| sides.iter().all(|(_, cid)| !cid.is_empty()))
        else {
            return load().map(|(diff, _)| diff);
        };
        self.get_or_load(
            Key {
                root: store.root().to_owned(),
                directory,
                store: store.store_id().to_owned(),
                sides,
            },
            load,
        )
    }

    fn get_or_load(
        &self,
        key: Key,
        load: impl FnOnce() -> Result<(VisualStructuredDiff, bool), String>,
    ) -> Result<VisualStructuredDiff, String> {
        let (epoch, hit) = {
            let slot = unpoisoned(&self.0);
            let hit = slot
                .entry
                .as_ref()
                .filter(|(k, _)| k == &key)
                .map(|(_, diff)| Arc::clone(diff));
            (slot.epoch, hit)
        };
        if let Some(diff) = hit {
            return Ok((*diff).clone());
        }
        // Neither Git nor cloning a large result should block another store.
        let (diff, complete) = load()?;
        if complete && serde_json::to_writer(Budget(2 * 1024 * 1024), &diff).is_ok() {
            let entry = (key, Arc::new(diff.clone()));
            let mut slot = unpoisoned(&self.0);
            if slot.epoch == epoch {
                slot.entry = Some(entry);
            }
        }
        Ok(diff)
    }
}

// Bound the serialized size without allocating a second buffer for large diffs.
struct Budget(usize);
impl std::io::Write for Budget {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0 = self
            .0
            .checked_sub(bytes.len())
            .ok_or(std::io::ErrorKind::WriteZero)?;
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key() -> Key {
        Key {
            root: "history".into(),
            directory: "dir".into(),
            store: "store".into(),
            sides: [("a".into(), "one".into()), ("b".into(), "two".into())],
        }
    }

    #[test]
    fn cache_tracks_order_content_and_store_identity() {
        let cache = Cache::default();
        let result = VisualStructuredDiff {
            source: "file_diff".into(),
            ..Default::default()
        };
        cache
            .get_or_load(key(), || Ok((result.clone(), true)))
            .unwrap();
        assert_eq!(
            cache.get_or_load(key(), || panic!("cache miss")).unwrap(),
            result
        );
        let mut reverse = key();
        reverse.sides.swap(0, 1);
        let mut changed = key();
        changed.sides[0].1 = "other".into();
        for k in [
            reverse,
            changed,
            Key {
                directory: "replaced".into(),
                ..key()
            },
            Key {
                store: "different".into(),
                ..key()
            },
        ] {
            assert!(cache.get_or_load(k, || Err("unreadable".into())).is_err());
        }
        cache.clear();
        assert!(cache.get_or_load(key(), || Err("cleared".into())).is_err());
    }

    #[test]
    fn partial_oversize_and_invalidated_in_flight_results_are_not_retained() {
        let cache = Cache::default();
        let miss = || assert!(cache.get_or_load(key(), || Err("miss".into())).is_err());
        cache
            .get_or_load(key(), || Ok((Default::default(), false)))
            .unwrap();
        miss();
        cache
            .get_or_load(key(), || {
                cache.clear();
                Ok((Default::default(), true))
            })
            .unwrap();
        miss();
        cache
            .get_or_load(key(), || {
                Ok((
                    VisualStructuredDiff {
                        warnings: vec!["x".repeat(2 * 1024 * 1024)],
                        ..Default::default()
                    },
                    true,
                ))
            })
            .unwrap();
        miss();
    }
}
