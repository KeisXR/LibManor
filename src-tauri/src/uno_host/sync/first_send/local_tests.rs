//! Exercise a real initial Git push against a disposable file:// server.
//! No Forgejo credentials, existing ALCOM database or Unity project are used.
use super::*;
use std::{collections::BTreeMap, fs};
use vcc_git_sync::{
    forgejo::{LocalServer, ServerApi},
    onboard::{self, FailPoint, OnboardRequest},
    registry::record_started_here,
};

fn snapshot(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    fn visit(dir: &Path, rows: &mut BTreeMap<PathBuf, Vec<u8>>) {
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                rows.insert(path.clone(), vec![]);
                visit(&path, rows);
            } else {
                rows.insert(path.clone(), fs::read(path).unwrap());
            }
        }
    }
    let mut rows = BTreeMap::new();
    visit(root, &mut rows);
    rows
}

fn project(path: &Path, db: &Path) {
    for folder in ["Assets", "ProjectSettings", "Packages"] {
        fs::create_dir_all(path.join(folder)).unwrap();
    }
    for (file, text) in [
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
        ("Assets/letter.txt", "sample\n"),
        (
            "Assets/letter.txt.meta",
            "guid: 0123456789abcdef0123456789abcdef\n",
        ),
        ("Packages/vpm-manifest.json", "{\"locked\":{}}\n"),
    ] {
        fs::write(path.join(file), text).unwrap();
    }
    fs::create_dir_all(db.parent().unwrap()).unwrap();
    let conn = rusqlite::Connection::open(db).unwrap();
    conn.execute_batch("CREATE TABLE projects (path TEXT NOT NULL, display_name TEXT, type INTEGER,
        is_valid INTEGER, unity_version_with_revision TEXT, last_modified INTEGER, favorite INTEGER);").unwrap();
    conn.execute(
        "INSERT INTO projects VALUES(?1,'LocalSample',8,1,'2022.3.22f1',1730678523,0)",
        rusqlite::params![path.to_str().unwrap()],
    )
    .unwrap();
}

fn setup(root: &Path, source: &Path) -> (RegistryOptions, AutoSettings, LocalServer, AppService) {
    let opts = RegistryOptions {
        config_path: root.join("settings/config.toml"),
        vcc_root: root.join("vcc"),
    };
    let db = opts.vcc_root.join("vrc-get/vrc-get.db");
    project(source, &db);
    let settings = AutoSettings {
        server_url: "https://example.invalid/".into(),
        username: "local".into(),
        clone_root: root.join("copies").display().to_string(),
        ..Default::default()
    };
    settings.save(&opts.config_path).unwrap();
    let server = LocalServer::new(&root.join("bare")).unwrap();
    let local = server.clone();
    let no_vrc = root.join("missing-vrc-get").display().to_string();
    let service = AppService::new(opts.clone(), std::env::current_exe().unwrap())
        .with_api_factory(Arc::new(move |url, user| {
            assert_eq!(url, "https://example.invalid/");
            assert_eq!(user, Some("local"));
            Ok(Box::new(local.clone()))
        }))
        .with_tuner(Arc::new(move |opts| {
            opts.disk_margin_bytes(0).vrc_get(no_vrc.clone())
        }));
    (opts, settings, server, service)
}

fn upload(in_place: bool) {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let source = root.join("LocalSample");
    let copy = root.join("LocalCopy");
    let (opts, settings, server, service) = setup(root, &source);
    let db = opts.vcc_root.join("vrc-get/vrc-get.db");
    let db_before = fs::read(&db).unwrap();
    let before = snapshot(&source);
    let plan = |name: &str| {
        service
            .onboard_plan_for(&source, Some(name), in_place)
            .unwrap()
    };
    let view = plan("SampleWorld");
    assert_eq!(view.mode, if in_place { "in-place" } else { "copy" });
    assert!(view.plan.can_run, "{:?}", view.plan.stop_reasons);
    let mut draft = Draft::new(view.mode, view.plan, Default::default());
    let dest = if in_place {
        json!({})
    } else {
        json!({"dest":copy})
    };
    let approval = draft
        .prepare("local-test", &opts, &settings, &dest)
        .unwrap();
    let mut req =
        json!({"action":"onboardApply","revision":approval["revision"],"confirmed":false});
    assert!(!draft.approved(&req));
    req["confirmed"] = json!(true);
    assert!(draft.approved(&req));
    let mut wrong = req.clone();
    wrong["revision"] = json!("other");
    assert!(!draft.approved(&wrong));
    assert!(draft.compare(&plan("Different")).is_err());
    draft.compare(&plan("SampleWorld")).unwrap();
    assert_eq!(snapshot(&source), before);
    assert!(!copy.exists());
    assert!(server.list_repos().unwrap().is_empty());
    let result = draft.execute(&opts, &service, &source, &req).unwrap();
    assert_eq!(result["status"], "done", "{result}");
    assert_eq!(result["enabled"], true, "{result}");
    let dest = if in_place { &source } else { &copy };
    let repo = server.get_repo("local", "SampleWorld").unwrap().unwrap();
    assert!(!repo.empty);
    let remote = server.project_file(&repo).unwrap().unwrap();
    let pushed = vcc_git_sync::onboard::parse_marker(&remote).unwrap();
    let marker = vcc_git_sync::onboard::read_marker(dest).unwrap();
    assert_eq!(marker, pushed);
    assert_eq!(
        fs::read(dest.join("Assets/letter.txt")).unwrap(),
        b"sample\n"
    );
    assert_eq!(fs::read(&db).unwrap(), db_before);
    if !in_place {
        assert_eq!(snapshot(&source), before);
        // A second configuration stands in for a PC without a matching
        // registration. Exercise the same engine used for receiving projects.
        let other = RegistryOptions {
            config_path: root.join("receiver/settings/config.toml"),
            vcc_root: root.join("receiver/vcc"),
        };
        let received = root.join("receiver/restored");
        settings.save(&other.config_path).unwrap();
        let no_vrc = root.join("missing-vrc-get").display().to_string();
        let receiver = AppService::new(other, std::env::current_exe().unwrap())
            .with_api_factory(Arc::new(move |_, _| Ok(Box::new(server.clone()))))
            .with_tuner(Arc::new(move |opts| {
                opts.disk_margin_bytes(0).vrc_get(no_vrc.clone())
            }));
        let list = receiver.server_projects().unwrap().listing;
        assert_eq!(list.projects.len(), 1);
        assert_eq!(list.projects[0].project_id, marker.project_id);
        let cloned = receiver.clone_server(&repo.name, Some(&received)).unwrap();
        assert_eq!(cloned.report.status, "done");
        assert!(cloned.enabled);
        assert_eq!(
            vcc_git_sync::onboard::read_marker(&received).unwrap(),
            marker
        );
        assert_eq!(
            fs::read(received.join("Assets/letter.txt")).unwrap(),
            b"sample\n"
        );
        let after = receiver.server_projects().unwrap().listing;
        assert!(after.projects.is_empty());
        assert_eq!(after.here.len(), 1);
        assert_eq!(snapshot(&source), before);
    }
}

#[test]
fn reviewed_copy_pushes_to_local_git_without_touching_original() {
    upload(false);
}

#[test]
fn reviewed_in_place_pushes_the_new_project_marker_to_local_git() {
    upload(true);
}

#[test]
fn interrupted_send_can_be_abandoned_then_reviewed_and_resumed_in_place() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("LocalSample");
    let (opts, settings, server, service) = setup(tmp.path(), &source);
    let db = opts.vcc_root.join("vrc-get/vrc-get.db");
    let db_before = fs::read(&db).unwrap();
    let originals = snapshot(&source);
    let check_originals = || {
        for (path, bytes) in &originals {
            if path.is_dir() {
                assert!(bytes.is_empty());
            } else {
                assert_eq!(&fs::read(path).unwrap(), bytes, "{}", path.display());
            }
        }
        assert_eq!(fs::read(&db).unwrap(), db_before);
    };

    // Reproduce the service's local consent record, then stop the engine
    // between creating the bare repository and the first commit.
    record_started_here(&opts, &source).unwrap();
    let name = "SampleWorld";
    let request = OnboardRequest {
        path: source.clone(),
        repo_name: name.into(),
        host: None,
        unity: None,
        in_place: true,
        http_token: None,
        token_server: None,
        plain_http: Vec::new(),
        choices: Default::default(),
        fail_at: Some(FailPoint::AfterCreate),
    };
    let partial = onboard::onboard(&request, &server).unwrap();
    assert_eq!(partial.status, "partial", "{partial:?}");
    let created = server.get_repo("local", name).unwrap().unwrap();
    assert!(created.empty);
    // LocalServer computes IDs from names. A file outside the Git objects
    // distinguishes reuse from deleting and recreating the same named bare.
    let note = tmp
        .path()
        .join("bare")
        .join(format!("{name}.git/info/keep"));
    fs::create_dir_all(note.parent().unwrap()).unwrap();
    fs::write(&note, b"keep").unwrap();
    let marker = onboard::read_marker(&source).unwrap();
    let interrupted = onboard::read_journal(&source).unwrap();
    assert_eq!(interrupted.state, onboard::STATE_REPO);
    assert_eq!(interrupted.repo_id, Some(created.id));
    assert_eq!(interrupted.remote.as_ref(), Some(&created.clone_url));
    check_originals();

    let stopped = service.onboard_abandon(&source).unwrap();
    assert_eq!(stopped.status, "abandoned");
    let journal = onboard::read_journal(&source).unwrap();
    assert_eq!(journal.state, onboard::STATE_ABANDONED);
    assert_eq!(journal.repo_id, interrupted.repo_id);
    assert_eq!(journal.remote, interrupted.remote);
    assert_eq!(journal.project_id.as_ref(), Some(&marker.project_id));
    assert_eq!(fs::read(&note).unwrap(), b"keep");
    assert_eq!(
        server.get_repo("local", name).unwrap(),
        Some(created.clone())
    );
    check_originals();

    let view = service.onboard_plan(&source, Some(name)).unwrap();
    assert_eq!(view.mode, "retry");
    assert!(
        view.plan.retry && view.plan.can_run,
        "{:?}",
        view.plan.stop_reasons
    );
    let draft = Draft::new(view.mode, view.plan, Default::default());
    assert!(!draft.can_send());
    let mut retry = draft.with_journal(Some(journal));
    let approval = retry
        .prepare("retry-test", &opts, &settings, &json!({}))
        .unwrap();
    assert_eq!(approval["mode"], "retry");
    assert!(approval["dest"].is_null());
    let req = json!({"action":"onboardApply","revision":approval["revision"],"confirmed":true});
    retry
        .compare(&service.onboard_plan(&source, Some(name)).unwrap())
        .unwrap();
    let result = retry.execute(&opts, &service, &source, &req).unwrap();
    assert_eq!(result["status"], "done", "{result}");
    assert_eq!(result["enabled"], true, "{result}");
    let done = onboard::read_journal(&source).unwrap();
    assert_eq!(done.state, onboard::STATE_DONE);
    assert_eq!(done.repo_id, interrupted.repo_id);
    assert_eq!(done.remote, interrupted.remote);
    let repos = server.list_repos().unwrap();
    assert_eq!(repos.len(), 1);
    assert_eq!(repos[0].id, created.id);
    assert!(!repos[0].empty);
    assert_eq!(fs::read(&note).unwrap(), b"keep");
    let remote = server.project_file(&repos[0]).unwrap().unwrap();
    assert_eq!(onboard::parse_marker(&remote).unwrap(), marker);
    assert_eq!(onboard::read_marker(&source).unwrap(), marker);
    check_originals();
}
