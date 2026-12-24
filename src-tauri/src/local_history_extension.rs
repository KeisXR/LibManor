//! Read the package Unity resolves, without importing or updating anything.
use super::{ExtensionState, LocalHistoryUnityExtension};
use crate::library_migration::{NEW_ID, OLD_ID, PREVIEW_ID};
use crate::local_history_visuals::reject_reparse_ancestors_within;
use crate::unity_bridge::{DEV_PACKAGE_FOLDER, PACKAGE_FOLDER, PACKAGE_NAME};
use serde_json::Value;
use std::path::Path;
use vrc_get_vpm::version::Version;

fn text(root: &Path, path: &Path) -> Result<Option<String>, ()> {
    reject_reparse_ancestors_within(root, path).map_err(|_| ())?;
    let meta = match std::fs::metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Ok(meta) if meta.is_file() && meta.len() <= 2 * 1024 * 1024 => meta,
        _ => return Err(()),
    };
    let text = std::fs::read_to_string(path).map_err(|_| ())?;
    if text.len() as u64 != meta.len() {
        return Err(());
    }
    Ok(Some(text))
}

fn json(root: &Path, path: &Path) -> Result<Option<Value>, ()> {
    let Some(text) = text(root, path)? else {
        return Ok(None);
    };
    serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .map(Some)
        .map_err(|_| ())
}

fn version(doc: &Value) -> Result<Version, ()> {
    if doc["name"].as_str() != Some(PACKAGE_NAME) {
        return Err(());
    }
    let raw = doc["version"]
        .as_str()
        .filter(|v| v.len() <= 64)
        .ok_or(())?;
    raw.parse().map_err(|_| ())
}

struct Package {
    version: Version,
    history: bool,
    visuals: bool,
}

// Stable and Preview can share an ID and version. Inspect the files in the
// selected package, never the copy bundled with the currently running app.
fn package(root: &Path, dir: &Path, doc: &Value) -> Result<Package, ()> {
    let version = version(doc)?;
    let script = |name: &str| -> Result<String, ()> {
        Ok(text(root, &dir.join("Editor").join(format!("{name}.cs")))?.unwrap_or_default())
    };
    let coordinator = script("HistoryCoordinator")?;
    let queue = script("ImportQueue")?;
    let sync = script("VisualHistorySync")?;
    let capture = script("VisualHistoryCapture")?;
    let snapshot = script("VisualHistorySnapshot")?;
    let wired = coordinator.contains("VisualHistorySync.RequestCaptureForPoint(")
        && queue.contains("VisualHistorySync.NotifyWorkspaceMutated(");
    let visuals = wired
        && sync.contains("class VisualHistorySync")
        && capture.contains("class VisualHistoryCapture")
        && snapshot.contains("class VisualHistorySnapshot");
    let plain = !coordinator.contains("VisualHistorySync.")
        && !queue.contains("VisualHistorySync.")
        && sync.is_empty()
        && capture.is_empty()
        && snapshot.is_empty();
    // A mixed package may fail to compile. Don't promise even basic integration.
    let history = (plain || visuals)
        && coordinator.contains("class HistoryCoordinator")
        && queue.contains("HistoryCoordinator.TryStartCoordinatedCapture(")
        && script("WorkingBackups")?.contains("class WorkingBackups")
        && script("Bridge")?.contains(&format!(
            "const int ImportProtocol = {};",
            crate::unity_bridge::IMPORT_PROTOCOL
        ));
    Ok(Package {
        version,
        history,
        visuals: history && visuals,
    })
}

fn installed(project: &Path, local: Option<&Path>) -> Result<Option<Package>, ()> {
    let packages = project.join("Packages");
    let embedded = packages.join(PACKAGE_NAME);
    // Embedded packages (including VPM) override even a stale file: dependency.
    if let Some(doc) = json(project, &embedded.join("package.json"))? {
        return package(project, &embedded, &doc).map(Some);
    }
    if embedded.try_exists().map_err(|_| ())? {
        return Err(());
    }
    let upm = json(project, &packages.join("manifest.json"))?;
    if let Some(doc) = upm {
        let deps = doc["dependencies"].as_object().ok_or(())?;
        if let Some(reference) = deps.get(PACKAGE_NAME) {
            // Never follow arbitrary project-supplied paths (including network shares).
            let reference = reference
                .as_str()
                .and_then(|s| s.strip_prefix("file:"))
                .ok_or(())?;
            let reference = reference.replace('\\', "/");
            let local = local.ok_or(())?;
            for id in [NEW_ID, PREVIEW_ID, OLD_ID] {
                for folder in [PACKAGE_FOLDER, DEV_PACKAGE_FOLDER] {
                    let dir = local.join(id).join(folder).join(PACKAGE_NAME);
                    if reference
                        .trim_end_matches('/')
                        .eq_ignore_ascii_case(&dir.to_string_lossy().replace('\\', "/"))
                    {
                        let doc = json(local, &dir.join("package.json"))?.ok_or(())?;
                        return package(local, &dir, &doc).map(Some);
                    }
                }
            }
            return Err(());
        }
    }
    // A VPM declaration with no package on disk proves neither installation nor version.
    if let Some(vpm) = json(project, &packages.join("vpm-manifest.json"))? {
        if !vpm.is_object() {
            return Err(());
        }
        for key in ["locked", "dependencies"] {
            if let Some(entries) = vpm.get(key)
                && entries.as_object().ok_or(())?.contains_key(PACKAGE_NAME)
            {
                return Err(());
            }
        }
    }
    Ok(None)
}

pub(super) fn inspect(
    project: &Path,
    local: Option<&Path>,
    enabled: bool,
) -> LocalHistoryUnityExtension {
    let bundled = env!("CARGO_PKG_VERSION");
    let (status, version, supports_history, supports_visuals) =
        match (installed(project, local), bundled.parse::<Version>()) {
            (Ok(Some(pkg)), Ok(current)) => {
                let v = pkg.version;
                let state = match v.cmp(&current) {
                    std::cmp::Ordering::Less => ExtensionState::Older,
                    std::cmp::Ordering::Equal => ExtensionState::Current,
                    std::cmp::Ordering::Greater => ExtensionState::Newer,
                };
                (state, Some(v.to_string()), pkg.history, pkg.visuals)
            }
            (Ok(None), _) => (ExtensionState::Missing, None, false, false),
            _ => (ExtensionState::Unknown, None, false, false),
        };
    LocalHistoryUnityExtension {
        enabled,
        status,
        version,
        bundled_version: bundled,
        supports_history,
        supports_visuals,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    fn package(dir: &Path, v: &str) {
        fs::create_dir_all(dir).unwrap();
        fs::write(
            dir.join("package.json"),
            json!({"name": PACKAGE_NAME, "version": v}).to_string(),
        )
        .unwrap();
    }

    #[test]
    fn same_version_stable_preview_and_partial_upgrades_are_distinct() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let dir = root.join("Packages").join(PACKAGE_NAME);
        let editor = dir.join("Editor");
        fs::create_dir_all(&editor).unwrap();
        let check = || inspect(root, None, true);
        package(&dir, env!("CARGO_PKG_VERSION"));
        assert!(!check().supports_history);
        let source = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join(PACKAGE_FOLDER)
            .join(PACKAGE_NAME);
        fs::write(
            editor.join("Bridge.cs"),
            fs::read(source.join("Editor/Bridge.cs")).unwrap(),
        )
        .unwrap();
        fs::write(
            editor.join("HistoryCoordinator.cs"),
            "class HistoryCoordinator {}",
        )
        .unwrap();
        fs::write(editor.join("WorkingBackups.cs"), "class WorkingBackups {}").unwrap();
        fs::write(
            editor.join("ImportQueue.cs"),
            "HistoryCoordinator.TryStartCoordinatedCapture(",
        )
        .unwrap();
        assert!(check().supports_history && !check().supports_visuals);
        fs::write(
            editor.join("VisualHistorySync.cs"),
            "class VisualHistorySync {}",
        )
        .unwrap();
        assert!(!check().supports_history && !check().supports_visuals);
        // Upgrade an older installation in a disposable project, including the
        // same-version case where only the script set changes.
        package(&dir, "1.3.0");
        assert_eq!(check().status, ExtensionState::Older);
        crate::unity_bridge::install_package(&source, &dir, None).unwrap();
        assert_eq!(check().status, ExtensionState::Current);
        assert!(check().supports_history && check().supports_visuals);
        fs::remove_file(editor.join("VisualHistorySnapshot.cs")).unwrap();
        assert!(!check().supports_visuals && !check().supports_history);
        crate::unity_bridge::install_package(&source, &dir, None).unwrap();
        assert!(check().supports_visuals);
    }

    #[test]
    fn embedded_version_beats_manifest_and_switch_is_independent() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let packages = root.join("Packages");
        let older = packages.join(PACKAGE_NAME);
        let managed = root
            .join(PREVIEW_ID)
            .join(PACKAGE_FOLDER)
            .join(PACKAGE_NAME);
        fs::create_dir(&packages).unwrap();
        assert_eq!(inspect(root, None, true).status, ExtensionState::Missing);
        package(&managed, env!("CARGO_PKG_VERSION"));
        fs::write(
            packages.join("manifest.json"),
            json!({"dependencies": {
                (PACKAGE_NAME): format!("file:{}", managed.display())
            }})
            .to_string(),
        )
        .unwrap();
        let current = inspect(root, Some(root), false);
        assert!(!current.enabled);
        assert_eq!(current.status, ExtensionState::Current);
        package(&older, "2.1.0");
        let check = inspect(root, Some(root), true);
        assert_eq!(check.status, ExtensionState::Older);
        assert_eq!(check.version.as_deref(), Some("2.1.0"));
        package(&older, "999.10.0");
        assert_eq!(
            inspect(root, Some(root), true).status,
            ExtensionState::Newer
        );
        package(&older, "not a version");
        assert_eq!(
            inspect(root, Some(root), true).status,
            ExtensionState::Unknown
        );
    }

    #[test]
    fn unresolved_or_untrusted_references_are_never_reported_as_installed() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let packages = root.join("Packages");
        fs::create_dir(&packages).unwrap();
        let manifest = packages.join("manifest.json");
        fs::write(&manifest, "{}").unwrap();
        assert_eq!(inspect(root, None, true).status, ExtensionState::Unknown);
        let foreign = root.join("other").join(PACKAGE_NAME);
        package(&foreign, env!("CARGO_PKG_VERSION"));
        fs::write(
            &manifest,
            json!({"dependencies": {
                (PACKAGE_NAME): format!("file:{}", foreign.display())
            }})
            .to_string(),
        )
        .unwrap();
        assert_eq!(
            inspect(root, Some(root), true).status,
            ExtensionState::Unknown
        );
        fs::write(&manifest, r#"{"dependencies":{}}"#).unwrap();
        fs::write(
            packages.join("vpm-manifest.json"),
            json!({"locked": {
                (PACKAGE_NAME): {"version": env!("CARGO_PKG_VERSION")}
            }})
            .to_string(),
        )
        .unwrap();
        assert_eq!(
            inspect(root, Some(root), true).status,
            ExtensionState::Unknown
        );
    }
}
