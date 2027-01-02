use super::*;
use std::{fs, path::Path};
use vcc_git_sync::{
    pathsafe::file_url,
    process,
    registry::{self, RegistryOptions},
    sandbox::mark_existing_sandbox,
};

const ID: &str = "56d368e7-e7c9-4622-a869-552fe0ad3755";

fn git(dir: &Path, args: &[&str]) {
    let result = process::command("git")
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", dir.join("no-global-config"))
        .args([
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&result.stderr)
    );
}

fn marker(dir: &Path, id: &str) {
    let marker = serde_json::json!({
        "v":1, "project_id":id, "created_by":"test", "created_at":"2026-01-01T00:00:00Z"
    });
    fs::write(dir.join(".vcc-git-sync/project.json"), marker.to_string()).unwrap();
}

fn moved(root: &Path, enabled: bool) -> (RegistryOptions, String) {
    let opts = RegistryOptions {
        config_path: root.join("settings/config.toml"),
        vcc_root: root.join("vcc"),
    };
    let old = root.join("old");
    for dir in ["Assets", "ProjectSettings", "Packages", ".vcc-git-sync"] {
        fs::create_dir_all(old.join(dir)).unwrap();
    }
    fs::write(old.join("Assets/item.txt"), b"unchanged\n").unwrap();
    fs::write(
        old.join("ProjectSettings/ProjectVersion.txt"),
        "m_EditorVersion: 2022.3.22f1\n",
    )
    .unwrap();
    fs::write(old.join("Packages/manifest.json"), r#"{"dependencies":{}}"#).unwrap();
    marker(&old, ID);
    let source = root.join("source");
    fs::create_dir(&source).unwrap();
    git(root, &["init", "--bare", "-b", "main", "remote.git"]);
    git(&old, &["init", "-b", "main"]);
    git(
        &old,
        &[
            "remote",
            "add",
            "origin",
            &file_url(&root.join("remote.git")).unwrap(),
        ],
    );
    git(&old, &["add", "."]);
    git(&old, &["commit", "-m", "test"]);
    mark_existing_sandbox(&old, &source).unwrap();
    registry::add_manual(&opts, &old).unwrap();
    registry::set_enabled(&opts, &old, true).unwrap();
    if !enabled {
        registry::set_enabled(&opts, &old, false).unwrap();
    }
    fs::rename(&old, root.join("new")).unwrap();
    let row = registry::list_registry(&opts).unwrap().projects.remove(0);
    assert!(row.can_relocate && !row.enabled && row.stored_enabled == enabled);
    let token = key(&opts, &row).unwrap();
    (opts, token)
}

#[test]
fn relocating_preserves_the_switch_and_only_changes_the_registry() {
    for enabled in [true, false] {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let (opts, token) = moved(root, enabled);
        let dest = root.join("new");
        let original = fs::read(&opts.config_path).unwrap();
        // A checkout moved without its destination-specific mark isn't trusted.
        assert!(
            target(&opts, &token, &dest)
                .and_then(|plan| apply(&opts, &plan))
                .is_err()
        );
        assert_eq!(fs::read(&opts.config_path).unwrap(), original);
        mark_existing_sandbox(&dest, &root.join("source")).unwrap();
        let watched = [
            "Assets/item.txt",
            ".vcc-git-sync/project.json",
            ".git/config",
            ".git/refs/heads/main",
        ];
        let before = watched.map(|name| fs::read(dest.join(name)).unwrap());
        let plan = target(&opts, &token, &dest).unwrap();
        assert_eq!(fs::read(&opts.config_path).unwrap(), original);
        let result = apply(&opts, &plan).unwrap();
        assert_eq!(result["success"], true);
        assert_eq!(result["enabled"], enabled);
        assert_eq!(result["key"], token);
        assert!(apply(&opts, &plan).is_err());
        let report = registry::list_registry(&opts).unwrap();
        assert_eq!(report.projects.len(), 1);
        let row = &report.projects[0];
        assert_eq!(Path::new(&row.path), dest);
        assert_eq!(row.enabled, enabled);
        assert_eq!(row.stored_enabled, enabled);
        assert_eq!(row.project_id.as_deref(), Some(ID));
        assert!(!row.can_relocate && row.folder_exists);
        assert!(!root.join("old").exists());
        assert_eq!(
            watched.map(|name| fs::read(dest.join(name)).unwrap()),
            before
        );
        assert!(!root.join("remote.git/refs/heads/main").exists());
    }
}

#[test]
fn relocation_refuses_the_wrong_identity_and_rechecks_the_review() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let (opts, token) = moved(root, true);
    let dest = root.join("new");
    mark_existing_sandbox(&dest, &root.join("source")).unwrap();
    let original = fs::read_to_string(&opts.config_path).unwrap();
    let rejects = || {
        assert!(
            target(&opts, &token, &dest)
                .and_then(|plan| apply(&opts, &plan))
                .is_err()
        );
        assert_eq!(fs::read_to_string(&opts.config_path).unwrap(), original);
    };
    marker(&dest, "ed009655-b99a-4d68-b2cc-0a72789b47fa");
    rejects();
    marker(&dest, ID);
    git(&dest, &["remote", "set-url", "origin", "file:///other.git"]);
    rejects();
    git(
        &dest,
        &[
            "remote",
            "set-url",
            "origin",
            &file_url(&root.join("remote.git")).unwrap(),
        ],
    );
    let plan = target(&opts, &token, &dest).unwrap();
    let changed = format!("{original}\n# changed during confirmation\n");
    fs::write(&opts.config_path, &changed).unwrap();
    assert!(apply(&opts, &plan).is_err());
    assert_eq!(fs::read_to_string(&opts.config_path).unwrap(), changed);
    fs::write(&opts.config_path, &original).unwrap();
    let plan = target(&opts, &token, &dest).unwrap();
    fs::create_dir(root.join("old")).unwrap();
    assert!(apply(&opts, &plan).is_err());
    assert_eq!(fs::read_to_string(&opts.config_path).unwrap(), original);
    assert_eq!(
        fs::read(dest.join("Assets/item.txt")).unwrap(),
        b"unchanged\n"
    );
}
