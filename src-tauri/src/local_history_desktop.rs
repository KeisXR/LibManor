//! The trial is opt-in per tracked project. The regular app keeps using its
//! existing registry, roots, automatic captures and Unity coordinator.
use super::*;

#[path = "local_history_moved.rs"]
pub(super) mod moved;

const CHANGED: &str = "試用版の履歴対象または保存先が変わりました。読み直してください。";

// The trial never accepts a directory, git executable or registry id from the UI.
// Keep the toggle and job checks in the same order as desktop_automatic.
fn with_idle_registry<T>(
    app: &AppHandle,
    work: impl FnOnce(&Path, &LocalHistoryState, &Path) -> Result<T, String>,
) -> Result<T, String> {
    let h = app.state::<LocalHistoryState>();
    let data = resolve_app_data_dir(app, &h)?;
    let git = engine::resolve_git_executable_strict(app)?;
    let result = {
        let _order = unpoisoned(&h.toggle_lock);
        if !h.trial_private || h.desktop_closing.load(Ordering::Acquire) {
            return Err(CHANGED.into());
        }
        ensure_enabled(&app.state::<AppState>())?;
        let _guard = unpoisoned(&h.registry_lock);
        if !unpoisoned(&h.active_jobs).is_empty() {
            return Err("進行中の処理が完了してから修復してください。".into());
        }
        work(&data, &h, &git)
    };
    app.notify_change(Change::History);
    result
}

pub(crate) fn desktop_repair(app: &AppHandle, visible: &[PathBuf]) -> Result<String, String> {
    with_idle_registry(app, |data, h, git| {
        crate::history_locations::Catalog::load(data)?;
        let roots = allowed_history_roots(app, h)?;
        engine::repair_tracking_in_scope(data, &roots, git, Some(visible))
    })
}

// The engine checks every other registration for duplicates before relinking.
fn check_relink_roots(data: &Path, registry: &ProjectRegistry) -> Result<(), String> {
    for entry in &registry.projects {
        check_trial_record_root(data, entry)?;
        checked_trial_root(PathBuf::from(&entry.project_path), None)?;
    }
    Ok(())
}

pub(crate) fn desktop_relink(app: &AppHandle, record: &TrackedProjectRecord) -> Result<(), String> {
    with_idle_registry(app, |data, _, git| {
        let registry = ProjectRegistry::load(data)?;
        ImportLedger::load(data)?;
        let current = registry
            .projects
            .iter()
            .find(|r| r.tracking_id == record.tracking_id)
            .ok_or(CHANGED)?;
        let path = Path::new(&current.project_path);
        if !matches_registration(current, record)
            || current.state != ProjectTrackingState::NeedsRelink
            || current.pending_op_id.is_some()
            || current.trial_automatic
            || current.store_binding.is_none()
            || current.fingerprint.dir_file_id.is_none()
        {
            return Err(CHANGED.into());
        }
        check_relink_roots(data, &registry)?;
        crate::uno_host::history::local(path)?;
        engine::validate_unity_project_root_with_options(path, false)?;
        if compute_fingerprint(path) != current.fingerprint {
            return Err(CHANGED.into());
        }
        engine::change_project_state(
            Some(git),
            data,
            &record.tracking_id,
            "relink",
            None,
            registry,
        )?;
        Ok(())
    })
}

// Off is different from closing LibManor. A Unity session which ended
// while recording was deliberately disabled must not trigger on_resume.
pub(super) fn forget_open_sessions(h: &LocalHistoryState, data: &Path) -> Result<(), String> {
    let _guard = unpoisoned(&h.registry_lock);
    let mut registry = match ProjectRegistry::load(data) {
        Ok(registry) => registry,
        // Opting out must still work. Repair clears all recovered sessions.
        Err(error) if error.starts_with("[履歴修復]") => return Ok(()),
        Err(error) => return Err(error),
    };
    let mut changed = false;
    for rec in &mut registry.projects {
        if rec.trial_automatic && (rec.unity_was_running || !rec.backup.editor_session.is_empty()) {
            rec.unity_was_running = false;
            rec.backup.editor_session.clear();
            changed = true;
        }
    }
    if changed {
        registry.save(data)?;
    }
    Ok(())
}

fn same_target(a: &TrackedProjectRecord, b: &TrackedProjectRecord) -> bool {
    a.custom_history_root.is_none() && matches_registration(a, b)
}

fn matches_registration(a: &TrackedProjectRecord, b: &TrackedProjectRecord) -> bool {
    a.tracking_id == b.tracking_id
        && a.project_path == b.project_path
        && a.store_path == b.store_path
        && a.store_binding == b.store_binding
        && a.fingerprint == b.fingerprint
        && a.state == b.state
        && a.trial_automatic == b.trial_automatic
        && !a.pending_relink
        && a.custom_history_root == b.custom_history_root
}

/// The caller has selected a visible project. Recheck its binding after
/// acquiring the registry lock, before changing the per-project opt-in.
pub(crate) fn desktop_automatic(
    app: &AppHandle,
    record: &TrackedProjectRecord,
    enabled: bool,
) -> Result<(), String> {
    let h = app.state::<LocalHistoryState>();
    let data = resolve_app_data_dir(app, &h)?;
    {
        let _order = unpoisoned(&h.toggle_lock);
        if !h.trial_private || h.desktop_closing.load(Ordering::Acquire) {
            return Err(CHANGED.into());
        }
        ensure_enabled(&app.state::<AppState>())?;
        let _guard = unpoisoned(&h.registry_lock);
        let mut registry = ProjectRegistry::load(&data)?;
        let current = registry
            .find_by_id_mut(&record.tracking_id)
            .ok_or(CHANGED)?;
        if !same_target(current, record)
            || !matches!(
                current.state,
                ProjectTrackingState::Active | ProjectTrackingState::Paused
            )
        {
            return Err(CHANGED.into());
        }
        if enabled {
            engine::check_registered_store(
                &data,
                Path::new(current.store_path.as_deref().ok_or(CHANGED)?),
            )?;
            ImportLedger::load(&data)?;
        }
        if current.trial_automatic != enabled {
            current.trial_automatic = enabled;
            // Don't turn an earlier session or a manual capture into an exit.
            current.unity_was_running = false;
            current.backup.editor_session.clear();
            registry.save(&data)?;
            h.cancel_project_jobs(&record.tracking_id);
        }
    }
    if enabled {
        maybe_start_watcher(app);
    }
    Ok(())
}

pub(crate) fn desktop_ack(
    app: &AppHandle,
    record: &TrackedProjectRecord,
    import_id: &str,
) -> Result<(), String> {
    let h = app.state::<LocalHistoryState>();
    let data = resolve_app_data_dir(app, &h)?;
    let _guard = unpoisoned(&h.registry_lock);
    let ledger = ImportLedger::load(&data)?;
    let entry = ledger
        .entries
        .iter()
        .find(|e| e.import_id == import_id)
        .ok_or(CHANGED)?;
    if !h.trial_private
        || entry.acknowledged
        || !matches!(entry.phase.as_str(), "planned" | "started" | "unknown")
        || entry.tracking_id.as_ref() != Some(&record.tracking_id)
        || path_norm_key(&entry.project_path) != path_norm_key(&record.project_path)
        || Some(path_norm_key(&entry.store_path)) != record.store_path.as_deref().map(path_norm_key)
    {
        return Err(CHANGED.into());
    }
    engine::ack_import_alert_in_data_dir(&data, import_id)?
        .then_some(())
        .ok_or_else(|| CHANGED.into())
}

// Use the same local path, fingerprint and private store checks as the UI.
// Never follow an editor-supplied path before matching a tracked project.
pub(super) fn automatic_target(
    data: &Path,
    project: &Path,
    expected: &TrackedProjectRecord,
) -> Result<(), String> {
    if !expected.trial_automatic
        || expected.state != ProjectTrackingState::Active
        || path_norm_key(project.to_str().ok_or(CHANGED)?) != path_norm_key(&expected.project_path)
    {
        return Err(CHANGED.into());
    }
    let current = crate::uno_host::trial_history_registration(data, project)?.ok_or(CHANGED)?;
    if !same_target(&current, expected) || current.fingerprint.dir_file_id.is_none() {
        return Err(CHANGED.into());
    }
    for path in [project.join("Temp"), project.join("Temp/UnityLockfile")] {
        if engine::is_link_or_reparse(&path)? {
            return Err(CHANGED.into());
        }
    }
    engine::check_capture_target(&current, project)
}

// Terminal notices can arrive after an opt-out (a package is already in
// Unity). A new start still requires an active, opted-in registration.
pub(super) fn can_mark(data: &Path, id: &str, phase: &str) -> Result<bool, String> {
    let ledger = ImportLedger::load(data)?;
    let mut matches = ledger.entries.iter().filter(|e| e.import_id == id);
    let Some(entry) = matches.next() else {
        return Ok(false);
    };
    if matches.next().is_some() {
        return Err(CHANGED.into());
    }
    let registry = ProjectRegistry::load(data)?;
    Ok(registry
        .find_by_path(&path_norm_key(&entry.project_path))
        .is_some_and(|rec| {
            Some(&rec.tracking_id) == entry.tracking_id.as_ref()
                && rec.store_path.as_deref() == Some(entry.store_path.as_str())
                && (phase != "started"
                    || (rec.trial_automatic && rec.state == ProjectTrackingState::Active))
        }))
}

// Unlike the regular client, the trial never imports an arbitrary store.
// A ledger alert must actually refer to a published pre-import point in it.
pub(super) fn import_plan(
    app: &AppHandle,
    h: &LocalHistoryState,
    data: &Path,
    req: UnityHistoryImportPlanBody,
) -> Result<bool, String> {
    let input = Path::new(req.project.trim());
    let registry = ProjectRegistry::load(data)?;
    let Some(record) = registry.find_by_path(&path_norm_key(req.project.trim())) else {
        return Ok(false);
    };
    if req.tracking_id != record.tracking_id || automatic_target(data, input, record).is_err() {
        return Ok(false);
    }
    crate::uno_host::projects::check_launch(app, input)?;
    let store = Path::new(record.store_path.as_deref().ok_or(CHANGED)?);
    let lock = h.lock_for(store);
    let _store = unpoisoned(&lock);
    let git = engine::resolve_git_executable_strict(app)?;
    let roots = [data.join(HISTORY_SUBDIR)];
    let Ok(point) = engine::describe_with_progress(&roots, git, store, &req.before_point_id, None)
    else {
        return Ok(false);
    };
    if point.point_id != req.before_point_id || point.reason != "before_import" || !point.available
    {
        return Ok(false);
    }
    let _order = unpoisoned(&h.toggle_lock);
    if h.desktop_closing.load(Ordering::Acquire)
        || ensure_enabled(&app.state::<AppState>()).is_err()
    {
        return Ok(false);
    }
    let _guard = unpoisoned(&h.registry_lock);
    automatic_target(data, input, record)?;
    engine::apply_import_plan(data, req)
}
