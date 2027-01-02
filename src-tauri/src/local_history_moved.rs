//! Match a missing trial project against the host's live Unity inventory.
//! Neither a display name nor a path supplied by the window grants access.
use super::*;
use crate::local_history_registry::ProjectFingerprint;
use crate::unity_projects::UnityProject;
use crate::uno_host::history::{local, present};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const PENDING: &str = "移動前のパッケージ導入で結果を確認できないものがあります。元の場所で導入結果を確認するか、別フォルダーへ救出してください。";

fn volume(id: &str) -> Option<&str> {
    let (volume, index) = id.split_once(':')?;
    (volume.len() == 8
        && index.len() == 16
        && volume
            .bytes()
            .chain(index.bytes())
            .all(|c| c.is_ascii_hexdigit()))
    .then_some(volume)
}

fn matches_move(old: &ProjectFingerprint, new: &ProjectFingerprint) -> bool {
    let (Some(before), Some(after)) = (&old.dir_file_id, &new.dir_file_id) else {
        return false;
    };
    let (Some(src), Some(dst)) = (volume(before), volume(after)) else {
        return false;
    };
    if src == dst {
        // A copy on the same volume also has the same productGUID.
        return old == new;
    }
    // A different volume assigns a new file id. Require a nonzero Unity GUID.
    old.product_guid.as_deref().is_some_and(|guid| {
        guid.len() == 32
            && guid.bytes().all(|c| c.is_ascii_hexdigit())
            && guid.bytes().any(|c| c != b'0')
            && new.product_guid == old.product_guid
    })
}

fn missing_source(data: &Path, record: &TrackedProjectRecord) -> bool {
    if record.state == ProjectTrackingState::Initializing
        || record.pending_op_id.is_some()
        || record.pending_relink
        || record.tracking_id.len() != 17
        || !record.tracking_id.starts_with("proj_")
        || !record.tracking_id[5..]
            .bytes()
            .all(|c| c.is_ascii_hexdigit())
    {
        return false;
    }
    let path = Path::new(&record.project_path);
    // A disconnected drive, permission failure or junction is not a move.
    if path
        .ancestors()
        .last()
        .is_none_or(|root| local(root).is_err())
        || checked_trial_root(path.to_owned(), None).is_err()
        || !matches!(present(path), Ok(false))
        || check_trial_record_root(data, record).is_err()
    {
        return false;
    }
    let (Some(store), Some(binding)) = (&record.store_path, &record.store_binding) else {
        return false;
    };
    local(Path::new(store)).is_ok()
        && engine::store_binding(Path::new(store)).is_ok_and(|actual| &actual == binding)
}

fn pending(ledger: &ImportLedger, old: &TrackedProjectRecord) -> bool {
    ledger.entries.iter().any(|entry| {
        !entry.acknowledged
            && matches!(entry.phase.as_str(), "planned" | "started" | "unknown")
            && (entry.tracking_id.as_deref() == Some(&old.tracking_id)
                || old
                    .store_path
                    .as_deref()
                    .is_some_and(|store| path_norm_key(store) == path_norm_key(&entry.store_path)))
    })
}

fn target(registry: &ProjectRegistry, project: &UnityProject) -> Option<ProjectFingerprint> {
    if project.hidden
        || project.state != "ok"
        || registry
            .find_by_path(&path_norm_key(&project.path))
            .is_some()
    {
        return None;
    }
    let path = Path::new(&project.path);
    local(path).ok()?;
    engine::validate_unity_project_root_with_options(path, true).ok()?;
    if engine::is_link_or_reparse(&path.join("ProjectSettings/ProjectSettings.asset")).ok()? {
        return None;
    }
    Some(compute_fingerprint(path))
}

fn key(old: &TrackedProjectRecord, new: &UnityProject, fp: &ProjectFingerprint) -> Option<String> {
    if !matches_move(&old.fingerprint, fp) {
        return None;
    }
    let identity = serde_json::to_vec(&(
        "relinkMoved",
        &old.tracking_id,
        &old.project_path,
        &old.store_path,
        &old.store_binding,
        &old.fingerprint,
        old.state,
        old.trial_automatic,
        &new.id,
        &new.path,
        fp,
    ))
    .ok()?;
    Some(format!("{:x}", Sha256::digest(identity)))
}

pub(crate) fn desktop_moved_projects(
    data: &Path,
    registry: &ProjectRegistry,
    ledger: &ImportLedger,
    projects: &[UnityProject],
    matches_only: bool,
) -> Vec<Value> {
    let mut missing = registry
        .projects
        .iter()
        .filter(|r| missing_source(data, r))
        .peekable();
    if missing.peek().is_none() {
        return Vec::new();
    }
    let visible: Vec<_> = projects
        .iter()
        .filter_map(|p| Some((p, target(registry, p)?)))
        .collect();
    missing
        .filter_map(|old| {
            let mut targets: Vec<_> = visible
                .iter()
                .filter_map(|(p, fp)| {
                    let key = key(old, p, fp)?;
                    Some(json!({"id":p.id, "name":p.name, "path":p.path, "relinkKey":key}))
                })
                .collect();
            if matches_only && targets.is_empty() {
                return None;
            }
            let blocked = pending(ledger, old);
            if blocked {
                targets.clear();
            }
            let name = Path::new(&old.project_path).file_name()?.to_str()?;
            Some(
                json!({"name":name, "projectPath":old.project_path, "storePath":old.store_path,
            "targets":targets, "blockedReason":blocked.then_some(PENDING)}),
            )
        })
        .collect()
}

pub(crate) fn desktop_relink_moved(
    app: &AppHandle,
    project: &UnityProject,
    expected: &str,
) -> Result<(), String> {
    with_idle_registry(app, |data, _, git| {
        let mut registry = ProjectRegistry::load(data)?;
        let ledger = ImportLedger::load(data)?;
        let path = Path::new(&project.path);
        let fp = target(&registry, project).ok_or(CHANGED)?;
        let old = registry
            .projects
            .iter_mut()
            .find(|old| key(old, project, &fp).as_deref() == Some(expected))
            .ok_or(CHANGED)?;
        if !missing_source(data, old) {
            return Err(CHANGED.into());
        }
        if pending(&ledger, old) {
            return Err(PENDING.into());
        }
        let tracking_id = old.tracking_id.clone();
        // Reuse the engine's unique binding and input protection. Nothing
        // is persisted until it has accepted the new project.
        old.trial_automatic = false;
        old.unity_was_running = false;
        old.display_name = project.name.clone();
        check_relink_roots(data, &registry)?;
        engine::validate_unity_project_root_with_options(path, false)?;
        engine::change_project_state(
            Some(git),
            data,
            &tracking_id,
            "relink",
            Some(path),
            registry,
        )?;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn moved_identity_rejects_clones_and_requires_a_real_guid_across_volumes() {
        let fp = |id: &str, guid: Option<&str>| ProjectFingerprint {
            dir_file_id: Some(id.to_owned()),
            product_guid: guid.map(str::to_owned),
        };
        let a = "aaaaaaaa:0000000000001234";
        let b = "aaaaaaaa:0000000000009876";
        let c = "bbbbbbbb:0000000000001234";
        let guid = Some("0123456789abcdef0123456789abcdef");
        assert!(matches_move(&fp(a, None), &fp(a, None)));
        assert!(!matches_move(&fp(a, guid), &fp(b, guid)));
        assert!(!matches_move(&fp(a, guid), &fp(a, None)));
        assert!(matches_move(&fp(a, guid), &fp(c, guid)));
        for bad in [
            None,
            Some("invalid"),
            Some("00000000000000000000000000000000"),
        ] {
            assert!(!matches_move(&fp(a, bad), &fp(c, bad)));
        }
    }
}
