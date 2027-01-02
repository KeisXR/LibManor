use super::*;
use serde_json::json;
use std::{fs, path::PathBuf};
use vcc_git_sync::{
    pathsafe::file_url, registry::registry_options, sandbox::mark_existing_sandbox,
};

const NOTE: &str = "Assets/note.txt";

// Sandbox::new has no started workers or registered projects. Only the
// separate file-only integration tests start an engine against a bare repo.
struct Sandbox {
    service: AppService,
    project: PathBuf,
    target: String,
    head: String,
    _root: tempfile::TempDir,
}

fn git(project: &Path, args: &[&str]) -> String {
    let mut command = vcc_git_sync::process::command("git");
    for key in [
        "GIT_DIR",
        "GIT_COMMON_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_NAMESPACE",
        "GIT_CONFIG_PARAMETERS",
        "GIT_CONFIG_COUNT",
        "GIT_EXEC_PATH",
    ] {
        command.env_remove(key);
    }
    let output = command
        .current_dir(project)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", project.join(".git/empty-config"))
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ALLOW_PROTOCOL", "file")
        .args([
            "-c",
            "user.name=Trial",
            "-c",
            "user.email=trial@example.invalid",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

fn commit(project: &Path, contents: &str) -> String {
    fs::write(project.join(NOTE), contents).unwrap();
    git(project, &["add", "Assets"]);
    git(project, &["commit", "-qm", contents]);
    git(project, &["rev-parse", "HEAD"])
}

impl Sandbox {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("project");
        let origin = root.path().join("origin");
        fs::create_dir_all(project.join("Assets")).unwrap();
        fs::create_dir(&origin).unwrap();
        git(&project, &["init", "--template=", "-b", "main"]);
        git(
            &project,
            &["remote", "add", "origin", &file_url(&origin).unwrap()],
        );
        mark_existing_sandbox(&project, &origin).unwrap();
        fs::write(
            project.join("Assets/note.txt.meta"),
            "guid: 0123456789abcdef0123456789abcdef\n",
        )
        .unwrap();
        let target = commit(&project, "first");
        let head = commit(&project, "second");
        let options = registry_options(
            Some(&root.path().join("config.toml")),
            Some(&root.path().join("vcc")),
        );
        let service = AppService::new(options, root.path().join("unused"));
        Self {
            service,
            project,
            target,
            head,
            _root: root,
        }
    }

    fn run(&self, book: &mut Book, request: Value) -> Result<Value, String> {
        book.execute(&self.service, &self.project, &request)
    }

    fn restore(&self, book: &mut Book) -> Value {
        self.run(book, json!({"action":"history", "skip":0, "limit":30}))
            .unwrap();
        let view = self
            .run(
                book,
                json!({"action":"restoreView", "target":self.target, "paths":[]}),
            )
            .unwrap();
        assert_eq!(view["whole"], true);
        assert_eq!(view["head"], self.head);
        assert_eq!(view["target"]["id"], self.target);
        assert_eq!(view["blocking"], json!([]));
        assert!(!view["review"].is_null());
        json!({"action":"restoreApply", "review":view["review"], "confirmed":true})
    }

    fn assert_state(&self, head: &str, contents: &str) {
        assert_eq!(git(&self.project, &["rev-parse", "HEAD"]), head);
        assert_eq!(
            fs::read_to_string(self.project.join(NOTE)).unwrap(),
            contents
        );
    }
}

#[test]
fn only_a_listed_commit_can_be_previewed_and_partial_restore_includes_meta() {
    let world = Sandbox::new();
    let mut book = Book::default();
    let preview = json!({"action":"restoreView", "target":world.target, "paths":[NOTE]});
    assert!(world.run(&mut book, preview.clone()).is_err());
    let first = world
        .run(&mut book, json!({"action":"history", "skip":0, "limit":1}))
        .unwrap();
    assert_eq!(first["head"], world.head);
    assert_eq!(first["entries"][0]["id"], world.head);
    assert_eq!(first["next_skip"], 1);
    assert!(world.run(&mut book, preview.clone()).is_err());
    let next = world
        .run(&mut book, json!({"action":"history", "skip":1, "limit":1}))
        .unwrap();
    assert_eq!(next["entries"][0]["id"], world.target);
    assert!(next["next_skip"].is_null());
    // Omitting the selection or including an unsafe path must never turn
    // a partial restore into a whole-project one.
    for invalid in [
        json!({"action":"restoreView", "target":world.target}),
        json!({"action":"restoreView", "target":world.target, "paths":[NOTE,"../outside"]}),
        json!({"action":"restoreView", "target":world.head, "paths":[]}),
    ] {
        assert!(world.run(&mut book, invalid).is_err());
    }
    let view = world.run(&mut book, preview).unwrap();
    assert_eq!(view["whole"], false);
    assert_eq!(view["selected"], json!([NOTE, "Assets/note.txt.meta"]));
    assert_eq!(view["changes"], json!([{"path":NOTE, "change":"変わる"}]));
    assert_eq!(view["blocking"], json!([]));
    world.assert_state(&world.head, "second");
}

#[test]
fn restore_needs_confirmation_and_even_an_engine_refusal_spends_it() {
    let world = Sandbox::new();
    let mut book = Book::default();
    let mut unconfirmed = world.restore(&mut book);
    unconfirmed.as_object_mut().unwrap().remove("confirmed");
    assert_eq!(world.run(&mut book, unconfirmed).unwrap_err(), INVALID);
    let apply = world.restore(&mut book);
    // A fresh review reaches the engine, which refuses before any sync.
    let err = world.run(&mut book, apply.clone()).unwrap_err();
    assert!(err.contains("同期がオンになっていません"), "{err}");
    assert_eq!(world.run(&mut book, apply).unwrap_err(), STALE);
    world.assert_state(&world.head, "second");
}

#[test]
fn restore_rechecks_the_head_and_the_uncommitted_file_list() {
    let world = Sandbox::new();
    let mut book = Book::default();
    let apply = world.restore(&mut book);
    fs::write(world.project.join(NOTE), "unsaved").unwrap();
    assert_eq!(world.run(&mut book, apply).unwrap_err(), STALE);
    world.assert_state(&world.head, "unsaved");

    // Only HEAD changes. The worktree and the preview's list of changes
    // match exactly, so comparing filenames alone would miss the update.
    fs::write(world.project.join(NOTE), "second").unwrap();
    let apply = world.restore(&mut book);
    git(&world.project, &["commit", "--allow-empty", "-qm", "third"]);
    let moved = git(&world.project, &["rev-parse", "HEAD"]);
    assert_ne!(moved, world.head);
    assert_eq!(world.run(&mut book, apply).unwrap_err(), STALE);
    world.assert_state(&moved, "second");
}

#[test]
fn restore_review_expires_on_project_change_scope_change_or_history_refresh() {
    let world = Sandbox::new();
    let mut book = Book::default();
    let apply = world.restore(&mut book);
    let other = world.project.with_file_name("other");
    assert_eq!(
        book.execute(&world.service, &other, &apply).unwrap_err(),
        STALE
    );

    let apply = world.restore(&mut book);
    let replacement = world
        .run(
            &mut book,
            json!({"action":"restoreView", "target":world.target, "paths":[NOTE]}),
        )
        .unwrap();
    assert_ne!(replacement["review"], apply["review"]);
    assert_eq!(world.run(&mut book, apply).unwrap_err(), STALE);

    let apply = world.restore(&mut book);
    world.run(&mut book, json!({"action":"history"})).unwrap();
    assert_eq!(world.run(&mut book, apply).unwrap_err(), STALE);
    world.assert_state(&world.head, "second");
}

#[test]
fn name_review_finds_case_collisions_without_repairing_the_index() {
    let world = Sandbox::new();
    // Use the Git index so this fixture works on case-insensitive disks too.
    for suffix in ["", ".meta"] {
        let blob = git(
            &world.project,
            &["rev-parse", &format!("HEAD:{NOTE}{suffix}")],
        );
        git(
            &world.project,
            &[
                "update-index",
                "--add",
                "--cacheinfo",
                &format!("100644,{blob},Assets/Note.txt{suffix}"),
            ],
        );
    }
    let index = git(&world.project, &["ls-files", "--stage"]);
    let mut book = Book::default();
    let view = world
        .run(&mut book, json!({"action":"nameRepairView"}))
        .unwrap();
    assert_eq!(view["head"], world.head);
    assert_eq!(view["groups"][0]["kind"], "case");
    assert!(!view["review"].is_null());
    assert_eq!(git(&world.project, &["ls-files", "--stage"]), index);
    fs::write(world.project.join(NOTE), "changed").unwrap();
    let apply = json!({"action":"nameRepairApply", "choices":[], "review":view["review"], "confirmed":true});
    assert_eq!(world.run(&mut book, apply).unwrap_err(), STALE);
    assert_eq!(git(&world.project, &["ls-files", "--stage"]), index);
    world.assert_state(&world.head, "changed");
}

#[test]
fn conflict_and_recovery_require_started_projects() {
    let world = Sandbox::new();
    let mut book = Book::default();
    for action in ["conflictView", "recoverView"] {
        let error = world.run(&mut book, json!({"action":action})).unwrap_err();
        assert!(error.contains("同期がオンになっていません"), "{error}");
    }
    world.assert_state(&world.head, "second");
}

#[test]
fn partial_restore_appends_and_sends_only_the_selected_asset_and_meta() {
    with_private_git(apply_partial_restore_locally, |_| {});
}

// Run each engine test in its own child with a private home/config and a
// file-only transport policy inherited by every Git process it starts.
fn with_private_git(run: fn(), verify_stdout: fn(&str)) {
    const CHILD: &str = "LIBMANOR_SYNC_LOCAL_RESTORE_TEST";
    if std::env::var_os(CHILD).is_some() {
        assert_eq!(std::env::var("GIT_ALLOW_PROTOCOL").as_deref(), Ok("file"));
        run();
        println!("local sync verified");
        return;
    }

    let home = tempfile::tempdir().unwrap();
    let mut command = std::process::Command::new(std::env::current_exe().unwrap());
    command.env_clear().current_dir(home.path());
    for key in [
        "PATH",
        "SystemRoot",
        "WINDIR",
        "COMSPEC",
        "PATHEXT",
        "LD_LIBRARY_PATH",
        "DYLD_LIBRARY_PATH",
    ] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    for key in [
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "XDG_CONFIG_HOME",
        "TMP",
        "TEMP",
        "TMPDIR",
    ] {
        command.env(key, home.path());
    }
    let output = command
        .env(CHILD, "1")
        .env("GIT_ALLOW_PROTOCOL", "file")
        .env("GIT_CONFIG_GLOBAL", home.path().join("empty.gitconfig"))
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_ATTR_NOSYSTEM", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_AUTHOR_NAME", "Trial")
        .env("GIT_COMMITTER_NAME", "Trial")
        .env("GIT_AUTHOR_EMAIL", "trial@example.invalid")
        .env("GIT_COMMITTER_EMAIL", "trial@example.invalid")
        .env("VCC_GIT_SYNC_HOST", "local-test")
        .args([
            "--exact",
            std::thread::current().name().unwrap(),
            "--nocapture",
        ])
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("local sync verified"),
        "{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    verify_stdout(&stdout);
}

const META: &str = "guid: 0123456789abcdef0123456789abcdef\n";

fn register_local_project(root: &Path, project: &Path, origin: &Path) -> (String, String) {
    use vcc_git_sync::{
        git_ops::init_repository,
        registry::{add_manual, set_enabled},
    };
    let vcc = root.join("vcc");
    fs::create_dir(&vcc).unwrap();
    fs::create_dir(origin).unwrap();
    git(origin, &["init", "--bare", "--template=", "-b", "main"]);
    let url = file_url(origin).unwrap();
    assert!(url.starts_with("file:///"), "expected local disk");
    init_repository(project).unwrap();
    git(project, &["remote", "add", "origin", &url]);
    mark_existing_sandbox(project, origin).unwrap();
    for (path, data) in [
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
        ("Packages/vpm-manifest.json", r#"{"locked":{}}"#),
        ("Assets/note.txt.meta", META),
        ("Assets/keep.txt", "before"),
        (
            "Assets/keep.txt.meta",
            "guid: abcdef0123456789abcdef0123456789\n",
        ),
    ] {
        let path = project.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, data).unwrap();
    }
    git(project, &["add", "."]);
    let target = commit(project, "first");
    fs::write(project.join("Assets/keep.txt"), "after").unwrap();
    fs::write(
        project.join("Assets/note.txt.meta"),
        format!("fileFormatVersion: 2\n{META}"),
    )
    .unwrap();
    let head = commit(project, "second");
    git(project, &["push", "--no-verify", "origin", "main"]);

    let options = local_options(root);
    add_manual(&options, project).unwrap();
    set_enabled(&options, project, true).unwrap();
    (target, head)
}

fn local_options(root: &Path) -> RegistryOptions {
    registry_options(Some(&root.join("config.toml")), Some(&root.join("vcc")))
}

#[test]
fn tray_follows_running_sessions_without_consuming_the_review() {
    with_private_git(run_tray_sessions, verify_tray_stream);
}

fn run_tray_sessions() {
    let root = tempfile::tempdir().unwrap();
    let project = root.path().join("trial");
    let origin = root.path().join("origin.git");
    let (target, head) = register_local_project(root.path(), &project, &origin);
    let start = || {
        let options = local_options(root.path());
        let plan = Plan::read(&options).unwrap();
        assert_eq!(plan.targets.len(), 1);
        let lease = library_migration::sync_lease(root.path()).unwrap();
        Running::start(options, plan, lease).unwrap()
    };

    let first = start();
    // Keep the old service alive past the next sample. A leaked worker
    // cannot rely on a failed Weak::upgrade to hide its late "stopped" event.
    let old_service = Arc::clone(&first.service);
    drop(first);
    let mut state = State {
        active: Some(start()),
        ..State::default()
    };
    let running = state.active.as_ref().unwrap();
    let revision = revision().unwrap();
    let request = json!({"action":"progress", "revision":revision});
    state.review = Some(Review {
        revision,
        id: None,
        launch_version: None,
        plan: Plan::read(running.service.registry_options()).unwrap(),
        book: Book::default(),
    });
    let book = &mut state.review.as_mut().unwrap().book;
    book.execute(&running.service, &project, &json!({"action":"history"}))
        .unwrap();
    let view = book
        .execute(
            &running.service,
            &project,
            &json!({"action":"restoreView", "target":target, "paths":[NOTE]}),
        )
        .unwrap();
    assert_eq!(view["head"], head);
    progress::check_review(state.review.as_ref(), &running.plan, &request).unwrap();
    // Hold an actual restore preview across the five-second sampling interval.
    std::thread::sleep(Duration::from_millis(5500));
    progress::check_review(state.review.as_ref(), &running.plan, &request).unwrap();
    let book = &state.review.as_ref().unwrap().book;
    let pending = book.pending.as_ref().unwrap();
    assert_eq!(view["review"], pending.review);
    drop(state);
    drop(old_service);
    assert_eq!(git(&origin, &["rev-parse", "main"]), head);
}

// Read the real host stdout protocol, allowing unrelated progress frames.
fn verify_tray_stream(stdout: &str) {
    let mut sessions = HashSet::new();
    let mut active: Option<String> = None;
    let mut received = false;
    for line in stdout.lines() {
        if !line.contains("\"syncNotice\"") && !line.contains("\"syncTray\"") {
            continue;
        }
        let frame: Value = serde_json::from_str(&line[line.find('{').unwrap()..]).unwrap();
        if let Some(tray) = frame.get("syncTray") {
            let session = active.as_deref().expect("tray event outside a session");
            let label = tray["label"].as_str().unwrap();
            assert!(!label.trim().is_empty());
            assert_eq!(frame, json!({"syncTray":{"session":session,"label":label}}));
            received = true;
            continue;
        }
        let notice = &frame["syncNotice"];
        let session = notice["session"].as_str().unwrap();
        if notice["phase"] == "start" {
            assert!(active.is_none());
            assert_eq!(session.len(), 32);
            assert!(
                session
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            );
            assert!(sessions.insert(session.to_owned()));
            active = Some(session.to_owned());
            received = false;
        } else {
            assert_eq!(active.as_deref(), Some(session));
            assert!(received, "missing initial tray event");
            if notice["phase"] == "stop" {
                active = None;
            }
        }
    }
    assert_eq!(sessions.len(), 2);
    assert!(active.is_none());
}

fn apply_partial_restore_locally() {
    use std::{
        sync::Arc,
        time::{Duration, Instant},
    };
    use vcc_git_sync::unity::{ListFailure, ProcessLister, UnityProcess};
    struct NoUnity;
    impl ProcessLister for NoUnity {
        fn list_unity(&self) -> Result<Vec<UnityProcess>, ListFailure> {
            Ok(vec![])
        }
    }
    struct Stop<'a>(&'a AppService);
    impl Drop for Stop<'_> {
        fn drop(&mut self) {
            self.0.stop();
        }
    }

    let root = tempfile::tempdir().unwrap();
    let origin = root.path().join("origin.git");
    let project = root.path().join("trial");
    let (target, head) = register_local_project(root.path(), &project, &origin);
    let options = local_options(root.path());
    let unavailable = root.path().join("missing-vrc-get").display().to_string();
    let service = AppService::new(options, root.path().join("unused"))
        .with_unity_lister(Arc::new(NoUnity))
        .with_tuner(Arc::new(move |opts| {
            opts.disk_margin_bytes(0).vrc_get(unavailable.clone())
        }));
    let world = Sandbox {
        service,
        project,
        target,
        head,
        _root: root,
    };
    world.service.start().unwrap();
    let stop = Stop(&world.service);
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        let rows = world.service.statuses();
        if matches!(rows.as_slice(), [s] if s.state == "idle" && s.last_ok.is_some()) {
            break;
        }
        assert!(
            Instant::now() < deadline && rows.iter().all(|s| s.state != "error"),
            "{rows:?}"
        );
        std::thread::sleep(Duration::from_millis(100));
    }

    let mut book = Book::default();
    world.run(&mut book, json!({"action":"history"})).unwrap();
    let view = world
        .run(
            &mut book,
            json!({"action":"restoreView", "target":world.target, "paths":[NOTE]}),
        )
        .unwrap();
    assert_eq!(view["head"], world.head);
    assert_eq!(view["selected"], json!([NOTE, "Assets/note.txt.meta"]));
    assert_eq!(view["change"], 2);
    let apply = json!({"action":"restoreApply", "review":view["review"], "confirmed":true});
    let report = world.run(&mut book, apply.clone()).unwrap();
    assert_eq!(report["outcome"], "restored", "{report}");
    assert_eq!(report["report"]["phase"], "synced", "{report}");
    assert_eq!(world.run(&mut book, apply).unwrap_err(), STALE);
    drop(stop);

    let commit = report["commit"].as_str().unwrap();
    world.assert_state(commit, "first");
    assert_eq!(git(&origin, &["rev-parse", "main"]), commit);
    assert_eq!(git(&origin, &["rev-parse", "main^"]), world.head);
    assert_eq!(
        git(&origin, &["diff", "--name-only", "main^", "main"]),
        "Assets/note.txt\nAssets/note.txt.meta"
    );
    assert_eq!(
        fs::read_to_string(world.project.join("Assets/note.txt.meta")).unwrap(),
        META
    );
    assert_eq!(
        fs::read_to_string(world.project.join("Assets/keep.txt")).unwrap(),
        "after"
    );
}
