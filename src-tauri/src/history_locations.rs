//! Trial-only roots shared by project history, the editor and DB-free rescue.
//! The picker grants creation of one new, private child. A parent, a registry
//! record, or a 2.x recovery hint alone never grants access to existing stores.
use crate::{
    local_history_registry::{generate_hex_id, path_norm_key, read_dir_file_id},
    uno_host::history::{bytes, local, present},
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

const CATALOG: &str = "trial-history-locations.json";
const RECEIPTS: &str = "trial-history-recovery.json";
pub(crate) const MARKER: &str = ".libmanor-trial-history";
pub(crate) const FOLDER: &str = "LibManor-Trial-History";
const INVALID: &str =
    "試用版のバックアップ先の登録を確認できません。保存先の設定ファイルを確認してください。";
const CHANGED: &str = "バックアップ先が見つからないか、選択時と違うフォルダーです。ドライブの接続を確認するか、別の保存先を選んでください。";
const IN_USE: &str = "同名のフォルダーが既にあります。既存のデータを保護するため、別の親フォルダーを選んでください。";
const OVERLAP: &str =
    "Unity プロジェクト、ライブラリ、既存の履歴の外にある親フォルダーを選んでください。";
const WRITE: &str =
    "試用版のバックアップ先を登録できません。空き容量と書き込み権限を確認してください。";
const MAX_SIZE: u64 = 1024 * 1024;

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Catalog {
    default_parent: Option<PathBuf>,
    locations: Vec<Location>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Location {
    parent: PathBuf,
    directory_id: String,
    marker: String,
}

fn same(a: &Path, b: &Path) -> bool {
    path_norm_key(&a.to_string_lossy()) == path_norm_key(&b.to_string_lossy())
}

fn checked_parent(parent: &Path) -> Result<(), String> {
    local(parent)?;
    for dir in parent.ancestors() {
        if dir
            .file_name()
            .is_some_and(|n| n.to_string_lossy().ends_with(['.', ' ']))
            || present(&dir.join("store.json"))?
            || present(&dir.join("library.sqlite"))?
            || present(&dir.join("history_projects.json"))?
            || present(&dir.join(MARKER))?
        {
            return Err(OVERLAP.into());
        }
        let settings = dir.join("ProjectSettings");
        if present(&settings)? {
            local(&settings)?;
            if present(&settings.join("ProjectVersion.txt"))?
                || present(&settings.join("ProjectSettings.asset"))?
            {
                return Err(OVERLAP.into());
            }
        }
    }
    Ok(())
}

impl Location {
    fn verified(&self) -> Option<PathBuf> {
        let path = self.parent.join(FOLDER);
        checked_parent(&self.parent).ok()?;
        local(&path).ok()?;
        if read_dir_file_id(&path).as_ref() != Some(&self.directory_id)
            || bytes(&path.join(MARKER), 32).ok()? != self.marker.as_bytes()
        {
            return None;
        }
        Some(path)
    }
}

impl Catalog {
    pub(crate) fn load(data: &Path) -> Result<Self, String> {
        Self::read(data, CATALOG)
    }

    fn read(data: &Path, name: &str) -> Result<Self, String> {
        local(data)?;
        let file = data.join(name);
        if !present(&file)? {
            return Ok(Self::default());
        }
        let saved: Self = serde_json::from_slice(&bytes(&file, MAX_SIZE).map_err(|_| INVALID)?)
            .map_err(|_| INVALID)?;
        let mut known = std::collections::HashSet::new();
        for slot in &saved.locations {
            if !slot.parent.is_absolute()
                || slot.marker.len() != 32
                || !slot.marker.bytes().all(|c| c.is_ascii_hexdigit())
                || slot.directory_id.is_empty()
                || !known.insert(path_norm_key(&slot.parent.to_string_lossy()))
            {
                return Err(INVALID.into());
            }
        }
        if saved
            .default_parent
            .as_ref()
            .is_some_and(|p| !saved.locations.iter().any(|s| s.parent == *p))
        {
            return Err(INVALID.into());
        }
        Ok(saved)
    }

    // The trial's single writer serializes commands. Background readers see
    // either the previous complete document or the new one.
    fn save(&self, data: &Path) -> Result<(), String> {
        self.persist(data, CATALOG)?;
        // The live catalog remains authoritative if the additional copy fails.
        // Retry on the next successful startup, including for pre-61 profiles.
        let _ = self.remember(data);
        Ok(())
    }

    pub(crate) fn remember(&self, data: &Path) -> Result<(), String> {
        if self.locations.is_empty() {
            return Ok(());
        }
        let mut saved = Self::read(data, RECEIPTS)?;
        let mut changed = false;
        for entry in &self.locations {
            if saved.locations.contains(entry) || entry.verified().is_none() {
                continue;
            }
            saved
                .locations
                .retain(|old| !same(&old.parent, &entry.parent));
            saved.locations.push(entry.clone());
            changed = true;
        }
        if changed {
            saved.persist(data, RECEIPTS)?;
        }
        Ok(())
    }

    fn persist(&self, data: &Path, name: &str) -> Result<(), String> {
        let body = serde_json::to_vec(self).map_err(|_| WRITE)?;
        if body.len() as u64 > MAX_SIZE {
            return Err(WRITE.into());
        }
        let mut staged = tempfile::NamedTempFile::new_in(data).map_err(|_| WRITE)?;
        staged
            .write_all(&body)
            .and_then(|_| staged.as_file().sync_all())
            .map_err(|_| WRITE)?;
        staged.persist(data.join(name)).map_err(|_| WRITE)?;
        Ok(())
    }

    pub(crate) fn default_parent(&self) -> &Path {
        self.default_parent.as_deref().unwrap_or(Path::new(""))
    }

    pub(crate) fn has_locations(&self) -> bool {
        !self.locations.is_empty()
    }

    // For display only. Never include these paths in the roots used for scans.
    pub(crate) fn unavailable(&self) -> impl Iterator<Item = PathBuf> + '_ {
        self.locations
            .iter()
            .filter(|slot| slot.verified().is_none())
            .map(|slot| slot.parent.join(FOLDER))
    }

    pub(crate) fn default_root(&self, data: &Path) -> PathBuf {
        self.default_parent
            .as_ref()
            .map(|p| p.join(FOLDER))
            .unwrap_or_else(|| data.join("local-history"))
    }

    // None means use the current default. An explicit empty parent selects
    // the original trial location. A preview must never create a directory.
    pub(crate) fn select(
        &mut self,
        data: &Path,
        original: &Path,
        requested: Option<&str>,
        create: bool,
        change_default: bool,
    ) -> Result<Option<String>, String> {
        let chosen = match requested {
            Some("") => None,
            Some(raw) if raw.trim().is_empty() || raw.trim() != raw => return Err(OVERLAP.into()),
            Some(raw) => Some(PathBuf::from(raw)),
            None => self.default_parent.clone(),
        };
        let Some(parent) = chosen else {
            if change_default && self.default_parent.take().is_some() {
                self.save(data)?;
            }
            return Ok(None);
        };
        checked_parent(&parent)?;
        for dir in parent.ancestors() {
            for blocked in [original, data.parent().ok_or(OVERLAP)?] {
                if same(dir, blocked)
                    || (present(blocked)?
                        && same_file::is_same_file(dir, blocked).map_err(|_| OVERLAP)?)
                {
                    return Err(OVERLAP.into());
                }
            }
        }
        let location = self
            .locations
            .iter()
            .find(|slot| same(&slot.parent, &parent));
        let mut changed = false;
        let path = if let Some(slot) = location {
            slot.verified().ok_or(CHANGED)?
        } else {
            let dest = parent.join(FOLDER);
            if present(&dest)? {
                return Err(IN_USE.into());
            }
            if create {
                let marker = generate_hex_id(16)?;
                fs::create_dir(&dest).map_err(|_| WRITE)?;
                local(&dest)?;
                let directory_id = read_dir_file_id(&dest).ok_or(WRITE)?;
                let mut token = fs::File::create_new(dest.join(MARKER)).map_err(|_| WRITE)?;
                token
                    .write_all(marker.as_bytes())
                    .and_then(|_| token.sync_all())
                    .map_err(|_| WRITE)?;
                drop(token);
                let entry = Location {
                    parent: parent.clone(),
                    directory_id,
                    marker,
                };
                entry.verified().ok_or(CHANGED)?;
                self.locations.push(entry);
                changed = true;
            }
            dest
        };
        let previous = self.default_parent.clone();
        if change_default {
            self.default_parent = path.parent().map(Path::to_owned);
        }
        if (changed || change_default)
            && let Err(error) = self.save(data)
        {
            self.default_parent = previous;
            // A failed registration should not strand an unclaimed folder.
            // Only undo our own empty directory, never remove it recursively.
            if changed
                && let Some(entry) = self.locations.pop()
                && let Some(owned) = entry.verified()
                && fs::remove_file(owned.join(MARKER)).is_ok()
            {
                let _ = fs::remove_dir(owned);
            }
            return Err(error);
        }
        Ok(Some(path.to_str().ok_or(INVALID)?.to_owned()))
    }
}

pub(crate) fn roots(data: &Path) -> Vec<PathBuf> {
    let mut approved = vec![data.join("local-history")];
    if let Ok(saved) = Catalog::load(data) {
        approved.extend(saved.locations.iter().filter_map(Location::verified));
    }
    approved
}

pub(crate) fn is_root(data: &Path, path: &Path) -> bool {
    if same(&data.join("local-history"), path) {
        return true;
    }
    let Ok(saved) = Catalog::load(data) else {
        return false;
    };
    saved
        .locations
        .iter()
        .any(|slot| same(&slot.parent.join(FOLDER), path) && slot.verified().is_some())
}

// This list is only consulted by standalone rescue. A receipt is evidence of
// ownership, never an instruction to scan a drive or register a project.
#[derive(Default)]
pub(crate) struct Rescue(std::sync::Mutex<Vec<Location>>);

impl Rescue {
    pub(crate) fn available(data: &Path) -> bool {
        Catalog::read(data, RECEIPTS).is_ok_and(|c| c.has_locations())
    }

    fn additions(&self) -> Vec<Location> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub(crate) fn verified(&self) -> Vec<PathBuf> {
        self.additions()
            .iter()
            .filter_map(Location::verified)
            .collect()
    }

    pub(crate) fn candidates(&self, data: &Path) -> Vec<PathBuf> {
        let current = Catalog::load(data).unwrap_or_default();
        let added = self.additions();
        Catalog::read(data, RECEIPTS)
            .unwrap_or_default()
            .locations
            .iter()
            .filter(|entry| {
                !added.contains(entry)
                    && !current
                        .locations
                        .iter()
                        .any(|s| same(&s.parent, &entry.parent))
            })
            .filter_map(Location::verified)
            .collect()
    }

    pub(crate) fn add(
        &self,
        data: &Path,
        original: &Path,
        selected: &Path,
    ) -> Result<PathBuf, String> {
        const UNKNOWN: &str = "試用版で作成した保存先と照合できません。元のドライブの LibManor-Trial-History または直下の履歴フォルダーを選んでください。";
        let folder = |p: &Path| {
            p.file_name()
                .is_some_and(|s| s.eq_ignore_ascii_case(FOLDER))
        };
        let root = if folder(selected) {
            selected
        } else {
            selected.parent().filter(|p| folder(p)).ok_or(UNKNOWN)?
        };
        let parent = root.parent().ok_or(UNKNOWN)?;
        let catalog = Catalog::load(data).unwrap_or_default();
        let entry = if let Some(current) = catalog
            .locations
            .into_iter()
            .find(|s| same(&s.parent, parent))
        {
            current
        } else {
            Catalog::read(data, RECEIPTS)?
                .locations
                .into_iter()
                .find(|s| same(&s.parent, parent))
                .ok_or(UNKNOWN)?
        };
        let verified = entry.verified().ok_or(CHANGED)?;
        local(selected)?;
        if !same_file::is_same_file(root, &verified).map_err(|_| UNKNOWN)? {
            return Err(UNKNOWN.into());
        }
        for dir in parent.ancestors() {
            for blocked in [original, data.parent().ok_or(OVERLAP)?] {
                if same(dir, blocked)
                    || (present(blocked)?
                        && same_file::is_same_file(dir, blocked).map_err(|_| OVERLAP)?)
                {
                    return Err(OVERLAP.into());
                }
            }
        }
        if selected != root {
            bytes(&selected.join("store.json"), 65536).map_err(|_| UNKNOWN)?;
            local(&selected.join("repo.git")).map_err(|_| UNKNOWN)?;
        }
        let mut added = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if !added.contains(&entry) {
            added.push(entry);
        }
        Ok(verified)
    }
}

#[cfg(all(windows, test))]
mod tests {
    use super::*;

    #[test]
    fn rescue_receipts_recover_older_profiles_without_authorizing_recording() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("trial/uno-live");
        let original = dir.path().join("regular");
        let parent = dir.path().join("backups");
        fs::create_dir_all(&data).unwrap();
        fs::create_dir(&parent).unwrap();
        let external = parent.join(FOLDER);
        let mut book = Catalog::load(&data).unwrap();
        book.select(&data, &original, parent.to_str(), true, true)
            .unwrap();
        fs::remove_file(data.join(RECEIPTS)).unwrap();
        Catalog::load(&data).unwrap().remember(&data).unwrap();
        let session = Rescue::default();
        assert!(session.candidates(&data).is_empty());
        fs::remove_file(data.join(CATALOG)).unwrap();
        assert_eq!(session.candidates(&data), [external.clone()]);
        assert!(session.verified().is_empty());
        assert!(session.add(&data, &parent, &external).is_err());
        session.add(&data, &original, &external).unwrap();
        assert!(session.candidates(&data).is_empty());
        assert_eq!(session.verified(), [external.clone()]);
        assert!(!is_root(&data, &external));
        assert!(!data.join(CATALOG).exists());
        assert!(Rescue::default().verified().is_empty());
        fs::write(external.join(MARKER), "replaced").unwrap();
        assert!(session.verified().is_empty());
        assert!(Rescue::default().candidates(&data).is_empty());
    }

    #[test]
    fn approval_requires_both_the_directory_and_the_marker_after_restart() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("trial/uno-live");
        let original = dir.path().join("regular");
        let parent = dir.path().join("backups");
        fs::create_dir_all(&data).unwrap();
        fs::create_dir(&parent).unwrap();
        let external = parent.join(FOLDER);
        let mut book = Catalog::load(&data).unwrap();
        book.select(&data, &original, parent.to_str(), false, false)
            .unwrap();
        assert!(!external.exists() && !data.join(CATALOG).exists());
        book.select(&data, &original, parent.to_str(), true, true)
            .unwrap();
        assert!(is_root(&data, &external));
        assert_eq!(Catalog::load(&data).unwrap().default_root(&data), external);
        let stamp = fs::read(external.join(MARKER)).unwrap();
        fs::write(external.join(MARKER), "replaced").unwrap();
        assert!(!is_root(&data, &external));
        assert!(book.select(&data, &original, None, true, false).is_err());
        fs::rename(&external, parent.join("detached")).unwrap();
        fs::create_dir(&external).unwrap();
        fs::write(external.join(MARKER), stamp).unwrap();
        assert!(!is_root(&data, &external));
        assert_eq!(roots(&data), vec![data.join("local-history")]);
        assert_eq!(book.unavailable().collect::<Vec<_>>(), vec![external]);
        assert!(
            book.select(&data, &original, parent.to_str(), true, true)
                .is_err()
        );
        book.select(&data, &original, Some(""), true, true).unwrap();
        assert_eq!(
            Catalog::load(&data).unwrap().default_root(&data),
            data.join("local-history")
        );
    }

    #[test]
    fn failed_registration_leaves_the_selected_parent_reusable() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("trial/uno-live");
        let original = dir.path().join("regular");
        let parent = dir.path().join("backups");
        fs::create_dir_all(&data).unwrap();
        fs::create_dir(&parent).unwrap();
        let mut book = Catalog::load(&data).unwrap();
        fs::create_dir(data.join(CATALOG)).unwrap();
        assert!(
            book.select(&data, &original, parent.to_str(), true, true)
                .is_err()
        );
        assert!(!book.has_locations());
        assert!(!parent.join(FOLDER).exists());
        assert_eq!(book.default_root(&data), data.join("local-history"));
    }

    #[test]
    fn existing_folders_and_untrusted_registration_cannot_authorize_a_move() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("trial/uno-live");
        let original = dir.path().join("regular");
        let parent = dir.path().join("backups");
        let occupied = parent.join(FOLDER);
        fs::create_dir_all(&data).unwrap();
        fs::create_dir_all(&occupied).unwrap();
        let mut book = Catalog::load(&data).unwrap();
        for path in [&parent, &data, &original] {
            assert!(
                book.select(&data, &original, path.to_str(), true, true)
                    .is_err()
            );
        }
        assert_eq!(fs::read_dir(&occupied).unwrap().count(), 0);
        fs::write(data.join(CATALOG), b"{").unwrap();
        assert!(Catalog::load(&data).is_err());
        assert!(!is_root(&data, &occupied));
        assert!(is_root(&data, &data.join("local-history")));
    }
}
