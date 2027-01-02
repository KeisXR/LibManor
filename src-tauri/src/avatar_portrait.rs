//! Individual portraits are local to this PC. A scene can contain several
//! instances of the same prefab. Never key a picture by avatar name, Blueprint
//! ID, product or the short-lived review key (which changes on every save).
use crate::{AppState, project_thumb, unity_projects::valid_project_id};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

const BAD: &str = "アバターの撮影情報を確認できません。一覧を読み直してください";
const OFFLINE: &str = "Unity 拡張を有効にして、対象のシーンを開き、保存してからお試しください";
const STORE: &str = "アバターの画像を保存できませんでした";
const HOLD: Duration = Duration::from_secs(60);
// A slow queue can outlive presence. Remember explicit retakes across a fresh
// query, without authorizing offline uploads or keeping the avatar online.
const RETAKE_HOLD: Duration = Duration::from_secs(15 * 60);
const EVENT: &str = "avatar-portrait-changed";

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Portrait {
    pub portrait_id: String,
    portrait_path: Option<PathBuf>,
    portrait_manual: bool,
    portrait_online: bool,
}

fn fingerprint(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))[..32].to_owned()
}

fn hex(value: &str) -> bool {
    crate::mcp_api::token_ok(value) && !value.bytes().any(|c| c.is_ascii_uppercase())
}

impl Portrait {
    pub fn new(project: &str, source: &str, local: i64) -> Option<Self> {
        (local != 0).then(|| {
            let id = fingerprint(format!("{project}\0{source}\0{local}").as_bytes());
            Self::empty(id)
        })
    }

    fn empty(id: String) -> Self {
        Self {
            portrait_id: id,
            portrait_path: None,
            portrait_manual: false,
            portrait_online: false,
        }
    }
}

// Only online scenes and short-lived re-shoot requests are kept in memory.
// The revision is also stored in the auto file name to survive app restarts.
struct Live {
    project: String,
    revision: String,
    seen: Instant,
    requested: bool,
    awaiting: bool,
}

#[derive(Default)]
pub(crate) struct Registry {
    live: Mutex<HashMap<String, Live>>,
}

#[cfg(feature = "uno-host")]
impl Registry {
    pub(crate) fn disconnect(&self) -> Result<(), String> {
        self.live.lock().map_err(|_| BAD)?.clear();
        Ok(())
    }
}

fn real_directory(path: &Path) -> bool {
    let Ok(meta) = path.symlink_metadata() else {
        return false;
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    meta.is_dir() && !meta.is_symlink()
}

fn project_dir(base: &Path, project: &str) -> Result<PathBuf, String> {
    if !valid_project_id(project) {
        return Err(BAD.into());
    }
    Ok(base.join(format!("avatars-{project}")))
}

fn directory(
    base: &Path,
    project: &str,
    id: &str,
    create: bool,
) -> Result<Option<PathBuf>, String> {
    if !hex(id) {
        return Err(BAD.into());
    }
    let root = project_dir(base, project)?;
    let path = root.join(id);
    for component in [base, root.as_path(), path.as_path()] {
        if !component.try_exists().map_err(|_| STORE)? {
            if !create {
                return Ok(None);
            }
            fs::create_dir(component).map_err(|_| STORE)?;
        }
        if !real_directory(component) {
            return Err(STORE.into());
        }
    }
    Ok(Some(path))
}

#[derive(Default)]
struct Pictures {
    manual: Option<PathBuf>,
    automatic: Option<(String, PathBuf)>,
}

fn pictures(base: &Path, project: &str, id: &str) -> Result<Pictures, String> {
    let mut result = Pictures::default();
    let Some(dir) = directory(base, project, id, false)? else {
        return Ok(result);
    };
    for entry in fs::read_dir(dir).map_err(|_| STORE)? {
        let entry = entry.map_err(|_| STORE)?;
        let path = entry.path();
        if !entry.file_type().is_ok_and(|t| t.is_file()) {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|v| v.to_str()) else {
            continue;
        };
        match path.extension().and_then(|v| v.to_str()) {
            Some("png" | "jpg" | "webp") if stem.strip_prefix("manual-").is_some_and(hex) => {
                result.manual = Some(path)
            }
            Some("png") => {
                if let Some((rev, hash)) =
                    stem.strip_prefix("auto-").and_then(|s| s.split_once('-'))
                    && hex(rev)
                    && hex(hash)
                {
                    result.automatic = Some((rev.to_string(), path));
                }
            }
            _ => {}
        }
    }
    Ok(result)
}

fn store(
    base: &Path,
    project: &str,
    id: &str,
    image: &project_thumb::Prepared,
    revision: Option<&str>,
) -> Result<(), String> {
    let dir = directory(base, project, id, true)?.ok_or(STORE)?;
    let current = pictures(base, project, id)?;
    let (stem, previous) = if let Some(rev) = revision {
        if !hex(rev) || image.extension != "png" {
            return Err(BAD.into());
        }
        (format!("auto-{rev}"), current.automatic.map(|(_, p)| p))
    } else {
        ("manual".to_owned(), current.manual)
    };
    // New URL on a content change, even for another shot of the same revision.
    let file = dir.join(format!(
        "{stem}-{}.{}",
        fingerprint(&image.bytes),
        image.extension
    ));
    let mut temp = tempfile::NamedTempFile::new_in(&dir).map_err(|_| STORE)?;
    temp.write_all(&image.bytes).map_err(|_| STORE)?;
    temp.persist(&file).map_err(|_| STORE)?;
    if let Some(old) = previous
        && old != file
        && fs::remove_file(old).is_err()
    {
        let _ = fs::remove_file(file);
        return Err(STORE.into());
    }
    Ok(())
}

fn active(live: &Live, project: &str) -> bool {
    live.project == project && live.seen.elapsed() < HOLD
}

fn fill(
    base: &Path,
    project: &str,
    live: &HashMap<String, Live>,
    p: &mut Portrait,
) -> Result<(), String> {
    let images = pictures(base, project, &p.portrait_id)?;
    p.portrait_manual = images.manual.is_some();
    p.portrait_path = images
        .manual
        .or_else(|| images.automatic.map(|(_, path)| path));
    p.portrait_online = live
        .get(&p.portrait_id)
        .is_some_and(|row| active(row, project));
    Ok(())
}

pub(crate) fn populate<'a>(
    app: &AppHandle,
    project: &str,
    rows: impl Iterator<Item = &'a mut Portrait>,
) -> Result<(), String> {
    let state = app.state::<AppState>();
    let registry = app.state::<Registry>();
    let live = registry.live.lock().map_err(|_| BAD)?;
    let mut result = Ok(());
    for row in rows {
        if let Err(error) = fill(&state.project_thumbs_dir, project, &live, row) {
            result = Err(error);
        }
    }
    result
}

pub(crate) fn list(
    app: &AppHandle,
    project: &str,
    ids: Vec<String>,
) -> Result<Vec<Portrait>, String> {
    if ids.len() > 1024 || !valid_project_id(project) {
        return Err(BAD.into());
    }
    let mut result = ids.into_iter().map(Portrait::empty).collect::<Vec<_>>();
    populate(app, project, result.iter_mut())?;
    Ok(result)
}

fn changed(app: &AppHandle, project: &str, portrait: Option<&str>) {
    let _ = app.emit_to("main", EVENT, (project, portrait));
}

pub(crate) fn manual(
    app: &AppHandle,
    project: &str,
    id: String,
    source: Option<String>,
) -> Result<Portrait, String> {
    let image = source
        .as_deref()
        .map(|path| project_thumb::prepare_file(Path::new(path)))
        .transpose()?;
    let registry = app.state::<Registry>();
    let state = app.state::<AppState>();
    let base = &state.project_thumbs_dir;
    let mut live = registry.live.lock().map_err(|_| BAD)?;
    if let Some(image) = image {
        store(base, project, &id, &image, None)?;
        if let Some(row) = live.get_mut(&id).filter(|r| r.project == project) {
            row.requested = false;
            row.awaiting = false;
        }
    } else if let Some(previous) = pictures(base, project, &id)?.manual {
        fs::remove_file(previous).map_err(|_| STORE)?;
    }
    let mut result = Portrait::empty(id);
    fill(base, project, &live, &mut result)?;
    drop(live);
    changed(app, project, Some(&result.portrait_id));
    Ok(result)
}

pub(crate) fn request(app: &AppHandle, project: &str, id: &str) -> Result<(), String> {
    let registry = app.state::<Registry>();
    let mut live = registry.live.lock().map_err(|_| BAD)?;
    let row = live
        .get_mut(id)
        .filter(|r| active(r, project))
        .ok_or(OFFLINE)?;
    if pictures(&app.state::<AppState>().project_thumbs_dir, project, id)?
        .manual
        .is_some()
    {
        return Err("手動で設定した画像を解除してから撮影してください".into());
    }
    row.requested = true;
    Ok(())
}

pub(crate) fn forget(app: &AppHandle, project: &str) {
    let registry = app.state::<Registry>();
    if let Ok(mut live) = registry.live.lock() {
        live.retain(|_, r| r.project != project);
        let state = app.state::<AppState>();
        if real_directory(&state.project_thumbs_dir)
            && let Ok(dir) = project_dir(&state.project_thumbs_dir, project)
            && real_directory(&dir)
        {
            let _ = fs::remove_dir_all(dir);
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Target {
    source: String,
    object_id: String,
    revision: String,
}
impl Target {
    fn id(&self, project: &str) -> Result<String, String> {
        let value = self.object_id.parse::<i64>().map_err(|_| BAD)?;
        if !hex(&self.revision)
            || value.to_string() != self.object_id
            || self.source.len() > 4096
            || !self.source.starts_with("Assets/")
            || !self.source.to_ascii_lowercase().ends_with(".unity")
            || self
                .source
                .chars()
                .any(|c| c.is_control() || matches!(c, '\\' | ':'))
            || self.source.split('/').any(|s| matches!(s, "" | "." | ".."))
        {
            return Err(BAD.into());
        }
        Portrait::new(project, &self.source, value)
            .map(|p| p.portrait_id)
            .ok_or_else(|| BAD.into())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Query {
    pub project: String,
    pub avatars: Vec<Target>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Photo {
    pub project: String,
    source: String,
    object_id: String,
    revision: String,
    png: String,
}

fn plan(
    base: &Path,
    project: &str,
    live: &mut HashMap<String, Live>,
    targets: &[Target],
) -> Result<(Vec<usize>, bool), String> {
    if targets.len() > 128 {
        return Err(BAD.into());
    }
    live.retain(|_, row| {
        let age = row.seen.elapsed();
        age < HOLD || (row.requested && age < RETAKE_HOLD)
    });
    let mut unique = HashSet::new();
    let mut jobs = vec![];
    for target in targets {
        let id = target.id(project)?;
        if !unique.insert(id.clone()) {
            return Err(BAD.into());
        }
        let images = pictures(base, project, &id)?;
        jobs.push((id, images));
    }
    let mut capture = vec![];
    let mut connected = false;
    for (index, (id, images)) in jobs.into_iter().enumerate() {
        let revision = &targets[index].revision;
        let old = live.get(&id);
        connected |= old.is_none_or(|row| !active(row, project));
        let requested = old.is_some_and(|row| row.requested) && images.manual.is_none();
        let awaiting = requested
            || (images.manual.is_none()
                && images.automatic.as_ref().is_none_or(|(r, _)| r != revision));
        if awaiting {
            capture.push(index);
        }
        live.insert(
            id,
            Live {
                project: project.to_owned(),
                revision: revision.clone(),
                seen: Instant::now(),
                requested,
                awaiting,
            },
        );
    }
    Ok((capture, connected))
}
pub(crate) fn query(
    app: &AppHandle,
    project: &str,
    targets: &[Target],
) -> Result<Vec<usize>, String> {
    let state = app.state::<AppState>();
    let registry = app.state::<Registry>();
    let mut live = registry.live.lock().map_err(|_| BAD)?;
    let (indices, new) = plan(&state.project_thumbs_dir, project, &mut live, targets)?;
    drop(live);
    if new {
        changed(app, project, None);
        #[cfg(feature = "uno-host")]
        if app.try_state::<crate::uno_host::Desktop>().is_some() {
            crate::uno_host::editor::portrait_ready(project);
        }
    }
    Ok(indices)
}

fn expected<'a>(
    live: &'a mut HashMap<String, Live>,
    project: &str,
    id: &str,
    rev: &str,
) -> Result<&'a mut Live, String> {
    live.get_mut(id)
        .filter(|row| active(row, project) && row.awaiting && row.revision == rev)
        .ok_or_else(|| "撮影対象が変わりました。次の撮影をお待ちください".into())
}
pub(crate) fn receive(app: &AppHandle, project: &str, photo: Photo) -> Result<(), String> {
    let target = Target {
        source: photo.source,
        object_id: photo.object_id,
        revision: photo.revision,
    };
    let id = target.id(project)?;
    let registry = app.state::<Registry>();
    {
        let mut live = registry.live.lock().map_err(|_| BAD)?;
        expected(&mut live, project, &id, &target.revision)?;
    }
    let raw = project_thumb::decode_base64(&photo.png, project_thumb::MAX_BRIDGE_BYTES)?;
    if !raw.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err(BAD.into());
    }
    let prepared = project_thumb::prepare_bytes(&raw)?;
    // A save or a late response may race decoding. Only the most recently
    // requested version may replace the previous automatic file.
    let mut live = registry.live.lock().map_err(|_| BAD)?;
    let row = expected(&mut live, project, &id, &target.revision)?;
    store(
        &app.state::<AppState>().project_thumbs_dir,
        project,
        &id,
        &prepared,
        Some(&target.revision),
    )?;
    row.requested = false;
    row.awaiting = false;
    drop(live);
    changed(app, project, Some(&id));
    #[cfg(feature = "uno-host")]
    if app.try_state::<crate::uno_host::Desktop>().is_some() {
        crate::uno_host::editor::portrait_ready(project);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    const PROJECT: &str = "0123456789abcdef";
    const V1: &str = "11111111111111111111111111111111";
    const V2: &str = "22222222222222222222222222222222";
    fn target(object: i64, rev: &str) -> Target {
        Target {
            source: "Assets/服.unity".into(),
            object_id: object.to_string(),
            revision: rev.into(),
        }
    }
    fn image(red: u8) -> project_thumb::Prepared {
        let mut out = std::io::Cursor::new(Vec::new());
        image::RgbImage::from_pixel(4, 3, image::Rgb([red, 20, 40]))
            .write_to(&mut out, image::ImageFormat::Png)
            .unwrap();
        project_thumb::prepare_bytes(out.get_ref()).unwrap()
    }

    #[test]
    fn only_missing_changed_or_requested_and_never_overwrite_manual() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let id = target(1, V1).id(PROJECT).unwrap();
        let mut live = HashMap::new();
        let mut p = Portrait::empty(id.clone());
        assert_eq!(
            plan(base, PROJECT, &mut live, &[target(1, V1), target(2, V1)]).unwrap(),
            (vec![0, 1], true)
        );
        store(base, PROJECT, &id, &image(1), Some(V1)).unwrap();
        live.clear();
        assert_eq!(
            plan(base, PROJECT, &mut live, &[target(1, V1), target(2, V1)])
                .unwrap()
                .0,
            vec![1]
        );
        assert!(expected(&mut live, PROJECT, &id, V1).is_err());
        live.get_mut(&id).unwrap().requested = true;
        assert_eq!(
            plan(base, PROJECT, &mut live, &[target(1, V1)]).unwrap(),
            (vec![0], false)
        );
        assert!(expected(&mut live, PROJECT, &id, V1).is_ok());
        assert_eq!(
            plan(base, PROJECT, &mut live, &[target(1, V2)]).unwrap().0,
            vec![0]
        );
        assert!(expected(&mut live, PROJECT, &id, V1).is_err());
        assert!(expected(&mut live, "ffffffffffffffff", &id, V2).is_err());
        store(base, PROJECT, &id, &image(2), None).unwrap();
        store(base, PROJECT, &id, &image(3), Some(V2)).unwrap();
        fill(base, PROJECT, &live, &mut p).unwrap();
        assert!(p.portrait_manual && p.portrait_online);
        assert_eq!(fs::read(p.portrait_path.unwrap()).unwrap(), image(2).bytes);
        assert!(
            plan(base, PROJECT, &mut live, &[target(1, V1)])
                .unwrap()
                .0
                .is_empty()
        );
        let paths = pictures(base, PROJECT, &id).unwrap();
        fs::remove_file(paths.manual.unwrap()).unwrap();
        assert_eq!(
            fs::read(paths.automatic.unwrap().1).unwrap(),
            image(3).bytes
        );
        assert_eq!(
            fs::read_dir(directory(base, PROJECT, &id, false).unwrap().unwrap())
                .unwrap()
                .count(),
            1
        );
        assert!(plan(base, PROJECT, &mut live, &[target(1, V1)]).unwrap().0 == vec![0]);
        live.get_mut(&id).unwrap().seen -= HOLD;
        assert!(expected(&mut live, PROJECT, &id, V1).is_err());
    }

    #[test]
    fn retake_survives_a_slow_queue_but_still_requires_a_fresh_query() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let id = target(1, V1).id(PROJECT).unwrap();
        let mut live = HashMap::new();
        store(base, PROJECT, &id, &image(1), Some(V1)).unwrap();
        let refresh =
            |live: &mut HashMap<String, Live>| plan(base, PROJECT, live, &[target(1, V1)]).unwrap();
        assert_eq!(refresh(&mut live), (vec![], true));
        live.get_mut(&id).unwrap().requested = true;
        assert_eq!(refresh(&mut live), (vec![0], false));
        live.get_mut(&id).unwrap().seen -= HOLD;
        plan(base, PROJECT, &mut live, &[target(2, V1)]).unwrap();
        assert!(!active(&live[&id], PROJECT));
        assert!(expected(&mut live, PROJECT, &id, V1).is_err());
        assert_eq!(refresh(&mut live), (vec![0], true));
        assert!(expected(&mut live, PROJECT, &id, V1).is_ok());
        assert!(expected(&mut live, PROJECT, &id, V2).is_err());
        live.get_mut(&id).unwrap().seen -= RETAKE_HOLD;
        assert_eq!(refresh(&mut live), (vec![], true));
        assert!(expected(&mut live, PROJECT, &id, V1).is_err());
    }

    #[test]
    fn bridge_rejects_duplicate_invalid_or_unsafe_keys() {
        let dir = tempfile::tempdir().unwrap();
        let mut live = HashMap::new();
        for source in [
            "Assets/../file.unity",
            "/etc/x.unity",
            "Assets/dir\\evil.unity",
            "Assets/X.prefab",
            "Assets//x.unity",
            "X.unity",
        ] {
            let mut t = target(-8, V1);
            t.source = source.to_string();
            assert!(t.id(PROJECT).is_err());
        }
        assert!(target(-8, V1).id(PROJECT).is_ok());
        assert!(target(0, V1).id(PROJECT).is_err());
        assert!(target(1, "../a").id(PROJECT).is_err());
        assert!(directory(dir.path(), "../escape", V1, true).is_err());
        assert!(directory(dir.path(), PROJECT, "../escape", true).is_err());
        assert!(
            plan(
                dir.path(),
                PROJECT,
                &mut live,
                &[target(1, V1), target(1, V2)]
            )
            .is_err()
        );
        assert!(live.is_empty());
        assert!(
            plan(
                dir.path(),
                PROJECT,
                &mut live,
                &(1..=129).map(|i| target(i, V1)).collect::<Vec<_>>()
            )
            .is_err()
        );
        assert!(serde_json::from_value::<Photo>(serde_json::json!({"project":"P","source":"Assets/A.unity","objectId":"-1","revision":V1,"png":"x","path":"x"})).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn cache_does_not_follow_directory_links() {
        let base = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(elsewhere.path(), project_dir(base.path(), PROJECT).unwrap())
            .unwrap();
        assert!(store(base.path(), PROJECT, V1, &image(1), None).is_err());
        assert_eq!(fs::read_dir(elsewhere.path()).unwrap().count(), 0);
    }
}
