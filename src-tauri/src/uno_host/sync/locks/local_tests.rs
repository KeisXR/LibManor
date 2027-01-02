//! Two disposable Unity project copies and a bare file:// remote. No editor,
//! process launch, credentials, current library or Forgejo server required.
use std::{fs, path::Path, time::Instant};
use vcc_git_sync::{
    autosync::{AutoSettings, ProjectSyncer},
    engine::{Engine, EngineOptions},
    git_ops::init_repository,
    pathsafe::file_url,
    process,
    sandbox::{mark_existing_sandbox, sandbox_copy},
};

fn git(dir: &Path, args: &[&str]) -> String {
    let output = process::command("git")
        .current_dir(dir)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", dir.join("no-global-config"))
        .env("GIT_TERMINAL_PROMPT", "0")
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().to_string()
}

#[test]
fn only_the_observed_stale_lock_can_transfer_and_lost_work_waits_for_acknowledgement() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let source = root.join("Source");
    for dir in ["ProjectSettings", "Assets", "Packages"] {
        fs::create_dir_all(source.join(dir)).unwrap();
    }
    for (file, content) in [
        (
            "ProjectSettings/ProjectVersion.txt",
            "m_EditorVersion: 2022.3.22f1\n",
        ),
        (
            "ProjectSettings/EditorSettings.asset",
            "m_SerializationMode: 2\n",
        ),
        (
            "ProjectSettings/VersionControlSettings.asset",
            "m_Mode: 1\n",
        ),
        ("Packages/vpm-manifest.json", "{\"locked\":{}}\n"),
        ("Assets/item.txt", "before\n"),
        (
            "Assets/item.txt.meta",
            "guid: 0123456789abcdef0123456789abcdef\n",
        ),
    ] {
        fs::write(source.join(file), content).unwrap();
    }
    let first = root.join("First");
    let second = root.join("Second");
    let bare = root.join("remote.git");
    git(root, &["init", "--bare", "-b", "main", "remote.git"]);
    let url = file_url(&bare).unwrap();
    let options = |owner: &str, host: &str| {
        EngineOptions::new(url.as_str(), owner, host)
            .disk_margin_bytes(0)
            .vrc_get(root.join("missing-vrc-get").display().to_string())
    };
    let a = options("11111111-1111-4111-8111-111111111111", "first-pc");
    let b = options("22222222-2222-4222-8222-222222222222", "second-pc");
    sandbox_copy(&source, Some(&first)).unwrap();
    init_repository(&first).unwrap();
    let owner = Engine::open(&first, a.clone()).unwrap();
    assert_eq!(owner.push().unwrap().phase, "synced");
    git(root, &["clone", &url, "Second"]);
    mark_existing_sandbox(&second, &bare).unwrap();
    let peer = Engine::open(&second, b.clone()).unwrap();
    let main = || git(&bare, &["rev-parse", "refs/heads/main"]);
    let remote_lock = || git(&bare, &["rev-parse", "refs/vcc-git-sync/lock"]);
    let initial = main();

    let held = owner.acquire_session_lock().unwrap();
    assert_eq!(held.state, "mine");
    let mut known = None;
    assert!(!super::wait::would_launch(&peer, &mut known));
    assert_eq!(known.as_deref(), Some(held.oid.as_str()));
    assert!(!super::wait::would_launch(&peer, &mut known));
    let blocked = peer.launch().unwrap();
    assert!(!blocked.ready_to_launch);
    assert_eq!(blocked.lock_owner.as_deref(), Some("first-pc"));
    assert_eq!(blocked.lock_oid, held.oid);
    assert!(peer.takeover_stale_lock(&blocked.lock_oid).is_err());
    assert_eq!(remote_lock(), held.oid);

    // A cancelled wait neither changes the lock nor opens an editor.
    let now = Instant::now();
    let mut waiting = ProjectSyncer::new(&second, b.clone(), AutoSettings::default(), now).unwrap();
    assert!(waiting.start_wait_launch(root.join("absent-editor"), blocked.lock_owner, now));
    assert!(waiting.status().waiting_launch);
    assert!(!waiting.tick(now).ran.iter().any(|op| op == "launch"));
    waiting.cancel_wait_launch();
    assert!(!waiting.status().waiting_launch && !waiting.waiting_launch());
    assert_eq!(remote_lock(), held.oid);

    // Simulate stale time only in this disposable observer. A real heartbeat
    // advances the lock ref after review and invalidates that exact approval.
    let observer = Engine::open(&second, b.stale_after_ms(-1)).unwrap();
    let seen = observer.peek_remote_lock(None).unwrap();
    assert_eq!(seen.state, "stale-suspected");
    let renewed = owner.heartbeat_session_lock().unwrap();
    assert!(!super::wait::would_launch(&peer, &mut known));
    assert_eq!(known.as_deref(), Some(renewed.oid.as_str()));
    assert_ne!(seen.oid, renewed.oid);
    assert!(observer.takeover_stale_lock(&seen.oid).is_err());
    assert_eq!(remote_lock(), renewed.oid);
    let current = observer.peek_remote_lock(None).unwrap();
    assert_eq!(current.oid, renewed.oid);
    let transfer = observer.takeover_stale_lock(&current.oid).unwrap();
    assert_eq!(transfer.state, "mine");
    assert_eq!(remote_lock(), transfer.oid);
    assert_eq!(main(), initial);

    fs::write(first.join("Assets/item.txt"), "after\n").unwrap();
    assert_eq!(owner.heartbeat_session_lock().unwrap().state, "lost");
    observer.release_session_lock().unwrap();
    assert!(super::wait::would_launch(&peer, &mut known));
    let reopened = Engine::open(&first, a).unwrap();
    assert!(reopened.session_lock_lost());
    let refused = reopened.launch().unwrap();
    assert!(!refused.ready_to_launch);
    assert_eq!(refused.phase, "lock-lost");
    assert_eq!(main(), initial);
    assert_eq!(
        fs::read_to_string(first.join("Assets/item.txt")).unwrap(),
        "after\n"
    );
    reopened.clear_session_lock_lost().unwrap();
    assert!(!reopened.session_lock_lost());
    assert_eq!(reopened.push().unwrap().phase, "synced");
    assert_ne!(main(), initial);
    assert_eq!(
        git(&bare, &["show", "refs/heads/main:Assets/item.txt"]),
        "after"
    );
}
