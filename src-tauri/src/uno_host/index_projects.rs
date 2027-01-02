//! Read-only project catalog for the trial background indexer. The ordinary
//! catalog may probe user-selected editors, thumbnail files and network drives.
use crate::{
    AppState, db,
    unity::Os,
    unity_index_jobs as jobs,
    unity_projects::{self as projects, ListInput, ProjectFacts, UnityProject},
};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

fn registrations(path: PathBuf) -> Option<Vec<String>> {
    crate::library_files::wait_for(projects::READ_TIMEOUT, move || {
        if !jobs::local_path(&path) {
            return None;
        }
        let json = std::fs::read_to_string(path).ok()?;
        Some(projects::parse_user_projects(&json))
    })?
}

// A local root can still contain a junction under Assets, ProjectSettings,
// or Packages. Check every input of read_project before following it.
pub(crate) fn local_inputs(root: &Path) -> bool {
    jobs::local_path(root)
        && [
            "Assets",
            projects::VERSION_FILE,
            projects::VPM_MANIFEST,
            projects::UPM_MANIFEST,
        ]
        .iter()
        .all(|file| jobs::local_path(&root.join(file)))
        && jobs::local_path(
            &root
                .join("Packages")
                .join(crate::unity_bridge::PACKAGE_NAME)
                .join("package.json"),
        )
}

fn read_local_project(root: &Path) -> Option<ProjectFacts> {
    if local_inputs(root) {
        projects::read_project(root)
    } else {
        None
    }
}

fn catalog(input: &ListInput<'_>, stopping: impl Fn() -> bool) -> Vec<UnityProject> {
    // Hidden registrations also override ALCOM entries. Drop them before
    // reading the project, not just when selecting scan targets.
    let hidden: HashSet<_> = input
        .stored
        .iter()
        .filter(|row| row.hidden)
        .map(|row| row.id.as_str())
        .collect();
    let mut found = projects::candidates(input);
    found.retain(|(id, path, _)| {
        !hidden.contains(id.as_str()) && *id == projects::project_id(path, input.os)
    });
    let paths: Vec<_> = found.iter().map(|(_, path, _)| path.clone()).collect();
    let reads = projects::read_projects_while(
        &paths,
        projects::READ_TIMEOUT,
        projects::LIST_TIMEOUT,
        stopping,
        read_local_project,
    );
    let mut list = projects::build_list(input, &found, &reads);
    list.retain(|project| project.state == "ok" && !project.hidden);
    list
}

pub(crate) fn local_projects(app: &AppHandle) -> Result<Vec<UnityProject>, String> {
    let (stored, links) = {
        let state = app.state::<AppState>();
        let connection = super::database(&state)?;
        (
            db::stored_unity_projects(&connection)?,
            db::unity_project_links(&connection)?,
        )
    };
    if jobs::stopping(app) {
        return Ok(Vec::new());
    }
    let alcom = projects::Sources::for_current_os()
        .alcom_settings
        .and_then(registrations);
    if jobs::stopping(app) {
        return Ok(Vec::new());
    }
    let running = projects::running_projects(&crate::unity_import::running_instances());
    let input = ListInput {
        alcom: alcom.as_deref(),
        stored: &stored,
        links: &links,
        editors: &[],
        running: running.as_deref(),
        os: Os::current(),
    };
    Ok(catalog(&input, || jobs::stopping(app)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use projects::{ProjectAvatar, StoredProject};
    use std::{collections::HashMap, fs};

    fn registration(root: &Path, name: &str) -> StoredProject {
        let path = root.join(name).display().to_string();
        StoredProject {
            id: projects::project_id(&path, Os::current()),
            path,
            manual: true,
            hidden: false,
            thumbnail_path: None,
            thumbnail_source: None,
        }
    }

    fn project(root: &Path, name: &str) -> StoredProject {
        let row = registration(root, name);
        let dir = Path::new(&row.path);
        for child in ["Assets", "ProjectSettings", "Packages"] {
            fs::create_dir_all(dir.join(child)).unwrap();
        }
        fs::write(
            dir.join(projects::VERSION_FILE),
            "m_EditorVersion: 2022.3.22f1",
        )
        .unwrap();
        fs::write(
            dir.join(projects::VPM_MANIFEST),
            r#"{"locked":{"com.vrchat.avatars":{"version":"3.7.0"}}}"#,
        )
        .unwrap();
        row
    }

    #[test]
    fn trial_index_merges_only_visible_registered_local_projects_with_priority_metadata() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let manual = project(root, "Manual");
        let alcom = project(root, "Auto");
        let mut linked = project(root, "Linked");
        linked.manual = false;
        let mut hidden = project(root, "Hidden");
        hidden.hidden = true;
        let mut invalid = project(root, "Mismatch");
        invalid.id = projects::project_id("another", Os::current());
        project(root, "NotRegistered");
        let settings = root.join("settings.json");
        let data = serde_json::json!({
            "userProjects": [alcom.path, hidden.path, alcom.path, "relative"]
        });
        fs::write(&settings, data.to_string()).unwrap();
        let paths = registrations(settings.clone()).unwrap();
        let links = HashMap::from([(
            linked.id.clone(),
            vec![ProjectAvatar {
                id: "a".into(),
                name: "Linked avatar".into(),
            }],
        )]);
        let stored = [
            manual,
            hidden,
            linked,
            invalid,
            registration(root, "Missing"),
        ];
        let running = [("Auto - Test".to_string(), "2022.3.22f1".to_string())];
        let input = ListInput {
            stored: &stored,
            links: &links,
            alcom: Some(&paths),
            running: Some(&running),
            editors: &[],
            os: Os::current(),
        };
        let list = catalog(&input, || false);
        assert_eq!(list.len(), 3);
        let (ordered, _) = jobs::select_projects_to_scan(
            &list,
            &HashMap::new(),
            |_| panic!("first scan needs no stamps"),
            &HashMap::new(),
            std::time::Instant::now(),
        );
        assert_eq!(ordered[0].id, alcom.id);
        assert_eq!(ordered[0].source, "alcom");
        assert_eq!(ordered[0].kind, "avatar");
        assert_eq!(ordered[0].packages[0].version, "3.7.0");
        assert!(ordered[0].modified.is_some());
        assert_eq!(ordered[1].source, "linked");
        assert_eq!(ordered[2].source, "manual");
        assert!(catalog(&input, || true).is_empty());
        assert_eq!(fs::read_to_string(settings).unwrap(), data.to_string());
    }

    #[cfg(unix)]
    #[test]
    fn trial_index_skips_linked_sources_and_nested_manifests() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let row = project(tmp.path(), "Local");
        let root = Path::new(&row.path);
        let settings = tmp.path().join("settings.json");
        symlink(root.join(projects::VPM_MANIFEST), &settings).unwrap();
        assert_eq!(registrations(settings.clone()), None);
        symlink(&settings, root.join(projects::UPM_MANIFEST)).unwrap();
        assert!(read_local_project(root).is_none());
    }

    #[cfg(windows)]
    #[test]
    fn trial_index_rejects_network_and_device_names_before_discovery() {
        for path in [
            r"\\example.invalid\share\Project",
            r"\\?\UNC\example.invalid\share\Project",
            r"\\.\C:\Project",
            r"C:\Library\..\Project",
        ] {
            assert!(!local_inputs(Path::new(path)));
        }
    }
}
