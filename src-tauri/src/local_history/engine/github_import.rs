//! One-way, explicit handoff. Never open the original with Store::open:
//! recovery, index maintenance and retention can all write to the store.
use super::*;
use crate::local_history_registry::PROJECTS_REGISTRY_FILE;
use std::os::windows::fs::OpenOptionsExt;

fn source_registry(github: &Path) -> Result<ProjectRegistry, String> {
    reject_reparse_ancestors_absolute(&github.join(PROJECTS_REGISTRY_FILE))?;
    ProjectRegistry::read_for_handoff(github)
}

fn checked_paths(
    github: &Path,
    rec: &TrackedProjectRecord,
    current: &ProjectRegistry,
    root: &Path,
) -> Result<(PathBuf, PathBuf), String> {
    let binding = rec.store_binding.as_ref().ok_or(STORE_CHANGED)?;
    if rec.pending_op_id.is_some()
        || rec.pending_relink
        || !matches!(
            rec.state,
            ProjectTrackingState::Paused | ProjectTrackingState::Active
        )
    {
        return Err("GitHub 版で記録開始や再紐付けを完了してください。".into());
    }
    let id = &binding.store_id;
    if id.len() != 32 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(STORE_CHANGED.into());
    }
    let dest = root.join(format!("proj_{id}"));
    if current
        .projects
        .iter()
        .any(|p| p.store_binding.as_ref().is_some_and(|b| b.store_id == *id))
    {
        return Err("引き継ぎ済みです。".into());
    }
    reject_reparse_ancestors_absolute(root)?;
    if fs::symlink_metadata(&dest).is_ok() {
        return Err("同じ履歴が保存先にあります。上書きせず「保存済み履歴を別フォルダへ救出」から確認してください。".into());
    }
    let sp = Path::new(rec.store_path.as_deref().ok_or(STORE_CHANGED)?);
    let parent = rec
        .custom_history_root
        .as_ref()
        .map(PathBuf::from)
        .unwrap_or_else(|| github.join(HISTORY_SUBDIR));
    if !parent.is_absolute()
        || has_parent_traversal(&parent)
        || !sp.is_absolute()
        || has_parent_traversal(sp)
    {
        return Err(STORE_CHANGED.into());
    }
    reject_reparse_ancestors_absolute(sp)?;
    let src = validate_store_path_in_roots(&[parent], sp)?;
    check_binding(rec)?;
    let project = Path::new(&rec.project_path);
    validate_unity_project_root(project)?;
    if !rec.fingerprint.matches(&compute_fingerprint(project)) {
        return Err("元の Unity プロジェクトと一致しません。保存先を確認してください。".into());
    }
    if paths_overlap(&src, root)? || paths_overlap(project, root)? || paths_overlap(project, &src)?
    {
        return Err("コピー元、保存先、Unity プロジェクトは別の場所にしてください。".into());
    }
    ensure_unique(current, None, project, &dest, Some(binding))?;
    Ok((src, dest))
}

pub(in crate::local_history) fn candidates(
    github: &Path,
    current: &ProjectRegistry,
    root: &Path,
) -> Result<Vec<GithubHistoryCandidate>, String> {
    Ok(source_registry(github)?
        .projects
        .into_iter()
        .map(|rec| {
            let unavailable = checked_paths(github, &rec, current, root).err();
            GithubHistoryCandidate {
                store_id: rec.store_binding.map(|b| b.store_id).unwrap_or_default(),
                display_name: rec.display_name,
                project_path: rec.project_path,
                last_captured_at: rec.last_captured_at,
                unavailable,
            }
        })
        .collect())
}

// Keep temporary stores one level below the discovery scan. Only a verified
// copy may appear as a direct child of the Store backup folder.
struct Staging(PathBuf);
impl Drop for Staging {
    fn drop(&mut self) {
        let _ = remove_store_dir_safely(&self.0);
    }
}

pub(in crate::local_history) fn import(
    registry_lock: &Mutex<()>,
    github: &Path,
    data: &Path,
    root: &Path,
    git: PathBuf,
    store_id: &str,
    progress: impl Fn(u32, &'static str),
) -> Result<(PathBuf, Vec<LocalHistoryPointView>), String> {
    progress(0, "引き継ぐ改変履歴を確認中");
    if paths_overlap(github, data)? || paths_overlap(github, root)? {
        return Err("GitHub 版と Store 版の保存先を分けてください。".into());
    }
    let mut rec = source_registry(github)?
        .projects
        .into_iter()
        .find(|r| {
            r.store_binding
                .as_ref()
                .is_some_and(|b| b.store_id == store_id)
        })
        .ok_or("対象の履歴が見つかりません。もう一度検索してください。")?;
    let current = {
        let _guard = unpoisoned(registry_lock);
        ProjectRegistry::load(data)?
    };
    let (src, dest) = checked_paths(github, &rec, &current, root)?;
    // Allow the copy reader, but deny writers and deletion for the entire handoff.
    if is_link_or_reparse(&src.join("LOCK"))? {
        return Err(STORE_CHANGED.into());
    }
    let _source_lock = fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(src.join("LOCK"))
        .map_err(
            |_| "履歴が使用中か、ロックファイルがありません。GitHub 版と Unity を閉じてください。",
        )?;
    let bytes = total_dir_bytes_rejecting_reparse(&src)?;
    fs::create_dir_all(root).map_err(|_| "引き継ぎ先を作成できません。")?;
    reject_reparse_ancestors_absolute(root)?;
    if disk_free_bytes(root).is_some_and(|free| free < bytes.saturating_add(bytes / 10)) {
        return Err(format!(
            "引き継ぎ先の空き容量が不足しています。履歴のサイズは {} MB です。",
            bytes.div_ceil(1_000_000)
        ));
    }
    let temp = root.join(format!(".libmanor-import-{}.tmp", generate_hex_id(12)?));
    fs::create_dir(&temp).map_err(|_| "引き継ぎ用フォルダを作成できません。")?;
    let stage = Staging(temp);
    let copy = stage.0.join("history");
    fs::create_dir(&copy).map_err(|_| "コピー先を作成できません。")?;
    progress(1, "GitHub 版の改変履歴をコピー中");
    copy_dir_contents_rejecting_reparse(&src, &copy)?;
    progress(2, "保存済みの履歴と画像を検証中");
    verify_moved_store_files(&src, &copy)?;
    let store =
        Store::open(&copy, base_open_options(git, None, None)).map_err(format_engine_error)?;
    if store.store_id() != store_id {
        return Err(STORE_CHANGED.into());
    }
    if !store
        .list_incomplete_exports()
        .map_err(format_engine_error)?
        .is_empty()
    {
        return Err("中断した復元があります。GitHub 版で復元を完了または中止してください。".into());
    }
    let points = store.list().map_err(format_engine_error)?;
    if points.is_empty()
        || points
            .iter()
            .any(|p| p.status != VerificationStatus::Verified)
    {
        return Err("すべての保存時点を検証できなかったため、引き継ぎを中止しました。".into());
    }
    drop(store);
    progress(3, "確認した履歴を Store 版に登録中");
    let _guard = unpoisoned(registry_lock);
    let mut registry = ProjectRegistry::load(data)?;
    checked_paths(github, &rec, &registry, root)?;
    let binding = store_binding(&copy)?;
    if binding.store_id != store_id {
        return Err(STORE_CHANGED.into());
    }
    // Directory identity survives a same-volume rename. Never carry over
    // running sessions or implicitly start watching the user's project.
    rec.tracking_id = format!("proj_{}", generate_hex_id(6)?);
    rec.store_path = Some(dest.to_string_lossy().into_owned());
    rec.store_binding = Some(binding);
    rec.custom_history_root = None;
    rec.state = ProjectTrackingState::Paused;
    rec.end_editor_session(false);
    rec.last_error = None;
    registry.projects.push(rec);
    fs::rename(&copy, &dest)
        .map_err(|_| "引き継ぎ先に保存できません。既存の履歴は上書きしません。")?;
    if let Err(err) = registry.save(data) {
        if fs::rename(&dest, &copy).is_err() {
            return Err(format!(
                "登録できなかったため、検証したコピーを保存先に残しました。{err}"
            ));
        }
        return Err(err);
    }
    record_history_root_hint(data, root);
    Ok((dest, points.into_iter().map(map_point).collect()))
}
