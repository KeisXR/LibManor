use super::*;
use rusqlite::Connection;

pub(super) fn migration_tempdir() -> tempfile::TempDir {
    let base = std::env::temp_dir();
    // SQLite's NOFOLLOW also rejects symlinked ancestors such as /var on macOS.
    // Resolve only the system temp base, leaving links inside the fixture intact.
    #[cfg(unix)]
    let base = base.canonicalize().unwrap();
    tempfile::tempdir_in(base).unwrap()
}

fn fixture() -> (tempfile::TempDir, Paths, Connection) {
    let root = migration_tempdir();
    let paths = Paths::at(root.path());
    let db = crate::db::open(&paths.old.join(DB)).unwrap();
    db.execute_batch("PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE);")
        .unwrap();
    (root, paths, db)
}

// Opt in: creates thousands of temporary files. No user profile or network needed.
#[test]
#[ignore = "synthetic library I/O and startup measurement"]
fn measure_library_migration() {
    use std::time::Instant;
    for (products, thumbs, previews, projects) in [(200, 82, 62, 2), (10_000, 5_000, 192, 8)] {
        let (_root, paths, mut source) = fixture();
        let tx = source.transaction().unwrap();
        tx.execute_batch(
            "INSERT INTO avatars(id,display_name) VALUES('bench-a','A'),('bench-b','B');",
        )
        .unwrap();
        for (folder, count, kib) in [
            ("thumbs", thumbs, 16),
            ("previews", previews, 128),
            ("project_thumbs", projects, 512),
        ] {
            let dir = paths.old.join(folder);
            fs::create_dir_all(&dir).unwrap();
            let data = vec![0x5a; kib * 1024];
            for i in 0..count {
                fs::write(dir.join(format!("{i}.png")), &data).unwrap();
            }
        }
        {
            let mut add = tx.prepare("INSERT INTO products
                (booth_id,title,description_snippet,thumbnail_path,category_locked,links_locked,imported_at,updated_at)
                VALUES(?1,'Sample '||?1,?2,?3,1,1,'T','T')").unwrap();
            let snippet = "素材".repeat(160);
            for i in 0..products {
                let image = (i < thumbs).then(|| paths.old.join(format!("thumbs/{i}.png")));
                add.execute(rusqlite::params![
                    (90_000_000 + i).to_string(),
                    snippet,
                    image.as_deref().map(|p| p.to_str().unwrap())
                ])
                .unwrap();
            }
        }
        tx.execute_batch("INSERT INTO product_avatars SELECT booth_id,'bench-a','manual' FROM products;
            INSERT INTO product_avatars SELECT booth_id,'bench-b','manual' FROM products;
            INSERT INTO extension_known_products(booth_id,seen_at) SELECT booth_id,'T' FROM products;").unwrap();
        tx.commit().unwrap();
        drop(source);
        let start = Instant::now();
        let inventory = Inventory::scan(&paths.old).unwrap();
        let scan = start.elapsed();
        assert_eq!(inventory.files, (thumbs + previews + projects + 1) as u32);
        let start = Instant::now();
        storage::transfer(&paths, |_, _| {}).unwrap();
        let copy = start.elapsed();
        let mut timings = Vec::new();
        for _ in 0..5 {
            let start = Instant::now();
            let _reader = storage::protect_old(&paths.old).unwrap();
            assert_eq!(paths.decision(false), Ok(Decision::Start));
            let check = start.elapsed();
            let new = crate::db::open(&paths.new.join(DB)).unwrap();
            timings.push((check, start.elapsed()));
            for (table, expected) in [
                ("products", products),
                ("product_avatars", 2 * products),
                ("extension_known_products", products),
            ] {
                let count: i32 = new
                    .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
                    .unwrap();
                assert_eq!(count, expected);
            }
        }
        assert_eq!(Inventory::scan(&paths.new).unwrap().files, inventory.files);
        for i in 0..thumbs {
            assert_eq!(
                fs::metadata(paths.new.join(format!("thumbs/{i}.png")))
                    .unwrap()
                    .len(),
                16384
            );
        }
        println!(
            "products={products} images={} scan={scan:?} transfer={copy:?} (check, through DB open)={timings:?}",
            inventory.files - 1
        );
        let source = crate::db::open(&paths.old.join(DB)).unwrap();
        assert_eq!(
            source
                .execute(
                    "UPDATE products SET title='changed' WHERE booth_id='90000000'",
                    []
                )
                .unwrap(),
            1
        );
        drop(source);
        assert!(matches!(paths.decision(false), Ok(Decision::Review(_))));
    }
}

#[test]
fn preview_is_a_separate_copy_without_background_jobs_or_credentials() {
    let (root, mut paths, source) = fixture();
    let production = paths.new.clone();
    paths.new = root.path().join(PREVIEW_ID);
    let private = [
        "remote_auto_sync",
        "project_sync_enabled",
        "background_mode",
        "launch_at_login",
        "route_downloads",
        "check_update_on_startup",
        "unity_bridge_enabled",
        "unity_bridge_token",
        "extension_key",
        "extension_origin",
        "extension_token",
        "mcp_enabled",
        "mcp_token",
        "mcp_allow_files",
    ];
    for key in private
        .into_iter()
        .chain(["browser_auto_register", "setup_complete"])
    {
        source
            .execute("INSERT OR REPLACE INTO settings VALUES(?, '1')", [key])
            .unwrap();
    }
    assert_eq!(paths.decision(false), Ok(Decision::Offer));
    storage::transfer(&paths, |_, _| {}).unwrap();
    let preview = crate::db::open(&paths.new.join(DB)).unwrap();
    assert!(!production.exists());
    assert_eq!(paths.decision(false), Ok(Decision::Start));
    for key in private {
        assert_eq!(
            crate::db::setting(&source, key).unwrap().as_deref(),
            Some("1")
        );
        assert_ne!(
            crate::db::setting(&preview, key).unwrap().as_deref(),
            Some("1"),
            "{key}"
        );
    }
    let settings = crate::db::settings(&preview).unwrap();
    assert!(
        !settings.browser_auto_register && !settings.route_downloads && !settings.remote_auto_sync
    );
    assert_eq!(
        crate::db::setting(&preview, "setup_complete")
            .unwrap()
            .as_deref(),
        Some("1")
    );
    let real = Paths::at(root.path());
    assert_eq!(real.decision(true), Ok(Decision::Start));
    assert_eq!(real.decision(false), Ok(Decision::Offer));
    storage::transfer(&real, |_, _| {}).unwrap();
    let stable = Connection::open(production.join(DB)).unwrap();
    for key in private {
        assert_eq!(
            crate::db::setting(&stable, key).unwrap().as_deref(),
            Some("1")
        );
    }
}

#[test]
fn startup_update_check_keeps_an_explicit_opt_out_through_preview() {
    let (root, mut trial, old) = fixture();
    trial.new = root.path().join(PREVIEW_ID);
    crate::db::update_settings(
        &old,
        &crate::model::SettingsPatch {
            check_update_on_startup: Some(false),
            ..Default::default()
        },
    )
    .unwrap();
    storage::transfer(&trial, |_, _| {}).unwrap();
    let promotion = Paths::at(root.path()).resolve(false).unwrap().unwrap();
    storage::transfer(&promotion, |_, _| {}).unwrap();
    let db = crate::db::open(&promotion.new.join(DB)).unwrap();
    crate::db::initialize_startup_update_check(&db, NEW_ID).unwrap();
    let settings = crate::db::settings(&db).unwrap();
    assert!(!settings.check_update_on_startup && !settings.startup_update_notice);
}

#[test]
fn promotion_replaces_the_trial_receipt_and_tracks_only_preview_changes() {
    let (root, mut trial, old) = fixture();
    trial.new = root.path().join(PREVIEW_ID);
    crate::db::set_setting(&old, "extension_key", "old-private").unwrap();
    storage::transfer(&trial, |_, _| {}).unwrap();
    let preview = crate::db::open(&trial.new.join(DB)).unwrap();
    let cover = "hero_images/sets/test.png";
    fs::create_dir_all(trial.new.join("hero_images/sets")).unwrap();
    fs::write(trial.new.join(cover), b"preview image").unwrap();
    let set = "asset-set.v1:preview";
    let edited = serde_json::json!({"name":"Preview編集","coverPath":trial.new.join(cover)});
    crate::db::set_setting(&preview, set, &edited.to_string()).unwrap();
    let receipt = fs::read(trial.new.join(MARKER)).unwrap();
    crate::db::set_setting(&old, "only_in_old", "1").unwrap();
    let mut legacy = Paths::at(root.path());
    let alternate = legacy.resolve(false).unwrap().unwrap();
    let pending = Pending::Offer(vec![alternate, legacy]);
    assert_eq!(pending.selected(Source::Legacy).unwrap().old, trial.old);
    let promotion = pending.selected(Source::Preview).unwrap();
    assert_eq!(promotion.decision(false), Ok(Decision::Offer));
    assert_eq!(Choice::inspect(promotion).files, 2);
    storage::transfer(promotion, |_, _| {}).unwrap();
    assert_eq!(fs::read(trial.new.join(MARKER)).unwrap(), receipt);
    assert_ne!(fs::read(promotion.new.join(MARKER)).unwrap(), receipt);
    assert_eq!(
        crate::db::setting(&preview, set).unwrap(),
        Some(edited.to_string())
    );
    assert_eq!(
        fs::read(promotion.new.join(cover)).unwrap(),
        b"preview image"
    );
    let db = crate::db::open(&promotion.new.join(DB)).unwrap();
    crate::db::initialize_startup_update_check(&db, NEW_ID).unwrap();
    let settings = crate::db::settings(&db).unwrap();
    assert!(settings.check_update_on_startup && settings.startup_update_notice);
    for key in ["extension_key", "only_in_old"] {
        assert_eq!(crate::db::setting(&db, key).unwrap(), None);
    }
    let raw = crate::db::setting(&db, set).unwrap().unwrap();
    let copied: serde_json::Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(
        Path::new(copied["coverPath"].as_str().unwrap()),
        promotion.new.join(cover)
    );
    assert_eq!(copied["name"], "Preview編集");
    drop(db);
    assert_eq!(Paths::at(root.path()).decision(true), Err(MOVED));
    let mut next = Paths::at(root.path());
    assert!(next.resolve(false).unwrap().is_none());
    assert_eq!(next.source(), Source::Preview);
    crate::db::set_setting(&old, "only_in_old", "2").unwrap();
    assert_eq!(next.decision(false), Ok(Decision::Start));
    crate::db::set_setting(&preview, "after", "1").unwrap();
    let shown = review(&next);
    crate::db::set_setting(&preview, "after", "2").unwrap();
    assert!(storage::acknowledge(&next, &shown).is_err());
    storage::acknowledge(&next, &review(&next)).unwrap();
    assert_eq!(next.decision(false), Ok(Decision::Start));
    assert!(storage::transfer(&next, |_, _| {}).is_err());
    assert_eq!(next.decision(false), Ok(Decision::Start));
}

#[test]
fn standalone_preview_is_offered_only_to_a_fresh_stable_install() {
    let root = migration_tempdir();
    let trial = root.path().join(PREVIEW_ID);
    let db = crate::db::open(&trial.join(DB)).unwrap();
    crate::db::set_setting(&db, "trial", "saved").unwrap();
    drop(db);
    let mut bridge = Paths::at(root.path());
    assert!(bridge.resolve(true).unwrap().is_none());
    assert_eq!(bridge.decision(true), Ok(Decision::Start));
    let mut paths = Paths::at(root.path());
    assert!(paths.resolve(false).unwrap().is_none());
    assert_eq!(paths.decision(false), Ok(Decision::Offer));
    let pending = Pending::Offer(vec![paths]);
    assert!(pending.selected(Source::Legacy).is_err());
    let selected = pending.selected(Source::Preview).unwrap();
    storage::transfer(selected, |_, _| {}).unwrap();
    let stable = crate::db::open(&selected.new.join(DB)).unwrap();
    assert_eq!(
        crate::db::setting(&stable, "trial").unwrap().as_deref(),
        Some("saved")
    );
    fs::rename(&trial, root.path().join("archived")).unwrap();
    let mut next = Paths::at(root.path());
    drop(crate::db::open(&next.old.join(DB)).unwrap());
    assert!(next.resolve(false).unwrap().is_none());
    assert_eq!(next.source(), Source::Preview);
    assert_eq!(next.decision(false), Ok(Decision::Start));
    crate::db::set_setting(&stable, ".libmanor-origin-v1", "../other").unwrap();
    assert!(Paths::at(root.path()).resolve(false).is_err());
}

#[test]
fn preview_with_a_mismatched_receipt_cannot_replace_or_block_the_legacy_choice() {
    let (root, mut legacy, _old) = fixture();
    let trial = root.path().join(PREVIEW_ID);
    drop(crate::db::open(&trial.join(DB)).unwrap());
    fs::write(trial.join(MARKER), b"0".repeat(32)).unwrap();
    let alternate = legacy.resolve(false).unwrap().unwrap();
    assert_eq!(storage::transfer(&alternate, |_, _| {}), Err(CONFLICT));
    assert!(!legacy.new.exists());
    storage::transfer(&legacy, |_, _| {}).unwrap();
    assert!(legacy.resolve(false).unwrap().is_none());
    assert_eq!(legacy.source(), Source::Legacy);
    assert_eq!(legacy.decision(false), Ok(Decision::Start));
}

#[test]
fn stable_copy_rebuilds_only_enabled_integrations_and_keeps_existing_pairing() {
    use crate::{db, mcp_api as mcp, unity_bridge as unity};
    const ORIGIN: &str = "chrome-extension://ljogdbanapchdibbojckfaifjceffigj";
    for (mcp_on, unity_on) in [(true, true), (true, false), (false, true), (false, false)] {
        let (_root, paths, mut old) = fixture();
        let pairing = db::extension_token(&old).unwrap();
        let key = db::extension_key_or_create(&old).unwrap();
        db::set_extension_origin(&old, ORIGIN).unwrap();
        let perms = mcp::McpPermissions {
            allow_files: false,
            allow_unity_project: false,
            ..Default::default()
        };
        mcp::save(&mut old, &paths.old, true, &perms).unwrap();
        unity::save(&mut old, &paths.old, true).unwrap();
        let mcp_code = mcp::token(&old).unwrap();
        let unity_code = unity::stored_token(&old);
        mcp::save(&mut old, &paths.old, mcp_on, &perms).unwrap();
        unity::save(&mut old, &paths.old, unity_on).unwrap();
        // A stale file cannot take precedence over the switch or the DB at startup.
        for file in [mcp::TOKEN_FILE, unity::TOKEN_FILE] {
            fs::write(paths.old.join(file), b"stale").unwrap();
        }
        drop(old);
        storage::transfer(&paths, |_, _| {}).unwrap();
        for file in [mcp::TOKEN_FILE, unity::TOKEN_FILE] {
            assert!(!paths.new.join(file).exists());
        }
        let new = db::open(&paths.new.join(DB)).unwrap();
        mcp::sync_token_file(&new, &paths.new).unwrap();
        unity::sync_token_file(&new, &paths.new).unwrap();
        assert_eq!(db::extension_origin(&new).unwrap().as_deref(), Some(ORIGIN));
        assert!(db::extension_token(&new).unwrap() == pairing);
        assert!(db::extension_key(&new).unwrap().as_ref() == Some(&key));
        assert_eq!(mcp::permissions(&new).unwrap(), perms);
        for (file, enabled, code) in [
            (mcp::TOKEN_FILE, mcp_on, &mcp_code),
            (unity::TOKEN_FILE, unity_on, &unity_code),
        ] {
            assert_eq!(fs::read(paths.old.join(file)).unwrap(), b"stale");
            let dest = paths.new.join(file);
            assert_eq!(dest.exists(), enabled);
            if enabled {
                assert!(fs::read_to_string(dest).unwrap() == *code);
            }
        }
        let mcp_ok = |code: &str| {
            mcp::gate(
                "POST",
                "/mcp/list_avatars",
                None,
                Some(&format!("Bearer {code}")),
                mcp::enabled(&new).unwrap(),
                &db::setting(&new, "mcp_token").unwrap().unwrap(),
                false,
            )
            .is_ok()
        };
        let unity_ok = |code: &str| {
            unity::gate(
                "POST",
                "/unity/project",
                None,
                Some(&format!("Bearer {code}")),
                unity::enabled(&new).unwrap(),
                &unity::stored_token(&new),
                false,
            )
            .is_ok()
        };
        assert_eq!(mcp_ok(&mcp_code), mcp_on);
        assert_eq!(unity_ok(&unity_code), unity_on);
        assert!(!mcp_ok(&unity_code) && !unity_ok(&mcp_code));
        assert!(!mcp_ok(&key) && !unity_ok(&key));
        db::regenerate_extension_token(&new).unwrap();
        assert!(db::extension_origin(&new).unwrap().is_none());
        assert!(db::extension_key(&new).unwrap().is_none());
        assert_eq!(paths.decision(false), Ok(Decision::Start));
    }
}

fn review(paths: &Paths) -> storage::Review {
    let Decision::Review(observed) = paths.decision(false).unwrap() else {
        panic!("expected an explicit review before normal startup")
    };
    observed
}

#[test]
fn legacy_edits_in_wal_require_consent_without_merging_or_overwriting() {
    let (_root, p, old) = fixture();
    old.execute_batch(
        "INSERT INTO products(booth_id,title,imported_at,updated_at)
        VALUES('1234','original','T','T'); PRAGMA wal_checkpoint(TRUNCATE);",
    )
    .unwrap();
    storage::transfer(&p, |_, _| {}).unwrap();
    let new = crate::db::open(&p.new.join(DB)).unwrap();
    new.execute("UPDATE products SET title='new edit'", [])
        .unwrap();
    assert_eq!(p.decision(false), Ok(Decision::Start));

    let main_before = fs::read(p.old.join(DB)).unwrap();
    old.execute("UPDATE products SET title='old edit'", [])
        .unwrap();
    assert_eq!(fs::read(p.old.join(DB)).unwrap(), main_before);
    let first = review(&p);
    assert!(first.previous.is_some());
    assert_eq!(p.decision(true), Err(MOVED));
    old.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
        .unwrap();
    assert_eq!(review(&p), first);
    old.execute("UPDATE products SET title='later edit'", [])
        .unwrap();
    assert!(storage::acknowledge(&p, &first).is_err());
    let latest = review(&p);
    assert_ne!(latest, first);
    storage::acknowledge(&p, &latest).unwrap();
    assert!(storage::acknowledge(&p, &latest).is_err());
    assert_eq!(p.decision(false), Ok(Decision::Start));
    for (db, title) in [(&old, "later edit"), (&new, "new edit")] {
        assert_eq!(
            db.query_row(
                "SELECT title FROM products WHERE booth_id='1234'",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            title
        );
    }
    old.execute("INSERT INTO settings VALUES('asset-set.v1:test','{}')", [])
        .unwrap();
    let next = review(&p);
    assert_ne!(next.previous, latest.previous);
    new.execute("DELETE FROM settings WHERE key=?", [MARKER])
        .unwrap();
    assert_eq!(storage::acknowledge(&p, &next), Err(CONFLICT));
}

#[test]
fn prior_import_without_baseline_is_confirmed_once_and_uninstall_is_allowed() {
    let (_root, p, old) = fixture();
    storage::transfer(&p, |_, _| {}).unwrap();
    let new = crate::db::open(&p.new.join(DB)).unwrap();
    new.execute("DELETE FROM settings WHERE key='.libmanor-source-v1'", [])
        .unwrap();
    let observed = review(&p);
    assert!(observed.previous.is_none());
    storage::acknowledge(&p, &observed).unwrap();
    assert_eq!(p.decision(false), Ok(Decision::Start));
    drop(old);
    fs::remove_file(p.old.join(DB)).unwrap();
    assert_eq!(p.decision(false), Ok(Decision::Start));
    fs::write(p.old.join("library.sqlite-wal"), b"orphan").unwrap();
    assert_eq!(p.decision(false), Err(CONFLICT));
}

#[cfg(windows)]
#[test]
fn old_database_cannot_be_opened_for_writing_while_libmanor_uses_it() {
    let (_root, p, db) = fixture();
    assert!(storage::protect_old(&p.old).is_err());
    drop(db);
    let guard = storage::protect_old(&p.old).unwrap();
    let writer = || File::options().write(true).open(p.old.join(DB));
    assert!(writer().is_err());
    storage::transfer(&p, |_, _| {}).unwrap();
    assert_eq!(p.decision(false), Ok(Decision::Start));
    drop(guard);
    assert!(writer().is_ok());
}

#[test]
fn installation_is_not_created_by_detection_or_a_declined_offer() {
    let root = migration_tempdir();
    let paths = Paths::at(root.path());
    assert_eq!(paths.decision(false), Ok(Decision::Start));
    assert!(!paths.old.exists() && !paths.new.exists());
    fs::create_dir(&paths.old).unwrap();
    fs::write(paths.old.join("library.sqlite-wal"), b"unpaired").unwrap();
    assert_eq!(paths.decision(false), Err(CONFLICT));
    let (_root, p, _) = fixture();
    assert_eq!(p.decision(false), Ok(Decision::Offer));
    assert_eq!(p.decision(true), Ok(Decision::Start));
    assert!(!p.new.exists());
    fs::create_dir(&p.new).unwrap();
    fs::write(p.new.join(DB), b"keep").unwrap();
    assert_eq!(p.decision(false), Err(CONFLICT));
    assert_eq!(p.decision(true), Err(CONFLICT));
    assert_eq!(fs::read(p.new.join(DB)).unwrap(), b"keep");
}

#[test]
fn wal_accounts_unassigned_orders_and_managed_images_survive_exactly_once() {
    let (_root, p, db) = fixture();
    for dir in ["thumbs", "previews", "hero_images/sets", "project_thumbs"] {
        fs::create_dir_all(p.old.join(dir)).unwrap();
        fs::write(p.old.join(dir).join("表紙 1.png"), b"image").unwrap();
    }
    let old_image = p.old.join("thumbs/表紙 1.png");
    db.execute("INSERT INTO products(booth_id,title,thumbnail_path,category_locked,genre_locked,links_locked,imported_at,updated_at)
        VALUES ('1234','test',?,1,1,1,'T','T')",[old_image.to_str().unwrap()]).unwrap();
    for id in 1..5 {
        db.execute(
            "INSERT INTO booth_accounts (id, store_id, created_at) VALUES (?,?, 'T')",
            [format!("acc_{id:012x}"), format!("{id:032x}")],
        )
        .unwrap();
    }
    db.execute_batch("INSERT INTO booth_account_products(account_id,booth_id,seen_at) SELECT id,'1234','T' FROM booth_accounts;
        INSERT INTO purchase_orders(order_id,source,recorded_at,updated_at) VALUES ('o','test','T','T');
        INSERT INTO extension_known_products(booth_id,seen_at) VALUES ('5678','T');").unwrap();
    assert!(
        fs::metadata(p.old.join("library.sqlite-wal"))
            .unwrap()
            .len()
            > 0
    );
    let inventory = Inventory::scan(&p.old).unwrap();
    assert_eq!(inventory.files, 5);
    let mut_events = std::cell::RefCell::new(Vec::new());
    storage::transfer(&p, |i, n| mut_events.borrow_mut().push((i, n))).unwrap();
    assert_eq!(mut_events.into_inner().last(), Some(&(5, 5)));
    assert_eq!(p.decision(false), Ok(Decision::Start));
    assert_eq!(p.decision(true), Err(MOVED));
    let new = crate::db::open(&p.new.join(DB)).unwrap();
    for sql in [
        "SELECT count(*)=5 FROM booth_account_products WHERE booth_id='1234'",
        "SELECT count(*)=1 FROM purchase_orders WHERE account_id IS NULL AND order_id='o'",
        "SELECT count(*)=1 FROM extension_known_products WHERE booth_id='5678'",
        "SELECT category_locked AND genre_locked AND links_locked FROM products WHERE booth_id='1234'",
    ] {
        assert!(
            new.query_row(sql, [], |r| r.get::<_, bool>(0)).unwrap(),
            "{sql}"
        );
    }
    for (c, dir) in [(&db, &p.old), (&new, &p.new)] {
        let path: String = c
            .query_row(
                "SELECT thumbnail_path FROM products WHERE booth_id='1234'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(Path::new(&path), dir.join("thumbs/表紙 1.png"));
        for folder in ["thumbs", "previews", "hero_images/sets", "project_thumbs"] {
            assert_eq!(
                fs::read(dir.join(folder).join("表紙 1.png")).unwrap(),
                b"image"
            );
        }
    }
}

#[test]
fn competing_writer_or_destination_during_copy_does_not_publish() {
    let (_root, p, db) = fixture();
    fs::create_dir(p.old.join("previews")).unwrap();
    fs::write(p.old.join("previews/1.png"), b"photo").unwrap();
    let result = storage::transfer(&p, |i, _| {
        if i == 1 {
            db.execute("INSERT INTO settings VALUES('late','write')", [])
                .unwrap();
        }
    });
    assert!(result.is_err());
    assert!(!p.new.exists());
    let result = storage::transfer(&p, |i, _| {
        if i == 1 {
            fs::create_dir(&p.new).unwrap();
            fs::write(p.new.join(DB), b"do not replace").unwrap();
        }
    });
    assert!(result.is_err());
    assert_eq!(fs::read(p.new.join(DB)).unwrap(), b"do not replace");
    assert!(!p.new.join(MARKER).exists());
}

#[test]
fn hardlinked_files_and_unreadable_schema_do_not_create_new_db() {
    let (_root, p, db) = fixture();
    fs::create_dir(p.old.join("thumbs")).unwrap();
    let image = p.old.join("thumbs/secret");
    fs::hard_link(p.old.join(DB), &image).unwrap();
    assert!(storage::transfer(&p, |_, _| {}).is_err());
    fs::remove_file(image).unwrap();
    db.pragma_update(None, "user_version", crate::db::SCHEMA_VERSION + 1)
        .unwrap();
    assert!(storage::transfer(&p, |_, _| {}).is_err());
    assert!(!p.new.exists());
    drop(db);
    fs::write(p.old.join(DB), b"corrupt").unwrap();
    assert!(storage::transfer(&p, |_, _| {}).is_err());
    assert!(!p.new.exists());
}

#[test]
fn lock_survives_until_owner_exits_and_interrupted_stage_is_never_reused() {
    let (root, p, _) = fixture();
    let held = lock(root.path()).unwrap();
    assert!(lock(root.path()).is_err());
    drop(held);
    let _another = lock(root.path()).unwrap();
    let stale = root.path().join(".libmanor-copy-orphan");
    fs::create_dir(&stale).unwrap();
    fs::write(stale.join(DB), b"partial").unwrap();
    storage::transfer(&p, |_, _| {}).unwrap();
    assert_eq!(fs::read(stale.join(DB)).unwrap(), b"partial");
    assert!(p.new.join(MARKER).exists());
}

#[test]
fn bridge_backs_up_pre_account_library_and_copy_upgrades_before_publish() {
    let (_root, p, db) = fixture();
    db.execute_batch("DROP INDEX idx_purchase_orders_account;
        ALTER TABLE purchase_orders DROP COLUMN account_id;
        DROP TABLE booth_account_products; DROP TABLE booth_account_files; DROP TABLE booth_accounts;
        DROP TABLE extension_known_products; DROP TABLE extension_current_files; DROP TABLE extension_purchase_walk_orders;
        INSERT INTO purchase_orders(order_id,source,recorded_at,updated_at) VALUES ('o','test','T','T');
        PRAGMA user_version=18;").unwrap();
    storage::protect_before_upgrade(&p.old).unwrap();
    storage::protect_before_upgrade(&p.old).unwrap();
    assert_eq!(
        fs::read_dir(&p.old)
            .unwrap()
            .flatten()
            .filter(|e| e
                .file_name()
                .to_string_lossy()
                .starts_with("before-libmanor-v18"))
            .count(),
        2
    );
    let backup = Connection::open(p.old.join("before-libmanor-v18.sqlite")).unwrap();
    storage::transfer(&p, |_, _| {}).unwrap();
    for c in [&backup, &db] {
        assert_eq!(
            c.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
                .unwrap(),
            18
        );
    }
    let copy = Connection::open(p.new.join(DB)).unwrap();
    assert_eq!(
        copy.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        crate::db::SCHEMA_VERSION
    );
    assert!(
        copy.query_row(
            "SELECT account_id IS NULL FROM purchase_orders WHERE order_id='o'",
            [],
            |r| r.get::<_, bool>(0)
        )
        .unwrap()
    );
}

#[test]
fn v1_uses_normal_migrations_and_a_receipt_is_bound_to_one_database() {
    let root = migration_tempdir();
    let paths = Paths::at(root.path());
    fs::create_dir_all(paths.old.join("thumbs")).unwrap();
    let source = Connection::open(paths.old.join(DB)).unwrap();
    source.execute_batch(crate::db::INITIAL_SCHEMA).unwrap();
    source.pragma_update(None, "user_version", 1).unwrap();
    source
        .execute(
            "INSERT INTO products(booth_id,title,thumbnail_path,imported_at,updated_at)
        VALUES('1234','sample',?,'T','T')",
            [paths.old.join("thumbs/表紙.png").to_str().unwrap()],
        )
        .unwrap();
    fs::write(paths.old.join("thumbs/表紙.png"), b"sample").unwrap();
    drop(source);
    storage::transfer(&paths, |_, _| {}).unwrap();
    assert_eq!(paths.decision(false), Ok(Decision::Start));
    let copy = crate::db::open(&paths.new.join(DB)).unwrap();
    let image: String = copy
        .query_row(
            "SELECT thumbnail_path FROM products WHERE booth_id='1234'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(fs::read(image).unwrap(), b"sample");
    copy.execute("DELETE FROM settings WHERE key=?", [MARKER])
        .unwrap();
    assert_eq!(paths.decision(false), Err(CONFLICT));
    assert_eq!(paths.decision(true), Err(CONFLICT));
}

#[test]
fn losing_a_relationship_while_rebasing_rejects_the_entire_copy() {
    let (_root, p, db) = fixture();
    db.execute_batch(
        "INSERT INTO extension_known_products(booth_id, seen_at) VALUES ('1234','T');
        CREATE TRIGGER simulate_loss AFTER INSERT ON settings
        BEGIN DELETE FROM extension_known_products; END;",
    )
    .unwrap();
    assert!(storage::transfer(&p, |_, _| {}).is_err());
    assert!(!p.new.exists());
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM extension_known_products", [], |r| r
            .get::<_, i64>(
            0
        ))
        .unwrap(),
        1
    );
}

#[test]
fn losing_a_saved_set_entry_rejects_the_entire_copy() {
    let (_root, p, db) = fixture();
    db.execute_batch(
        r#"INSERT INTO settings(key,value) VALUES ('asset-set.v1:example', '{"id":"example","entries":[{"boothId":"1001"}]}');
        CREATE TRIGGER simulate_loss AFTER INSERT ON settings
        BEGIN UPDATE settings SET value = json_set(value, '$.entries', json('[]'))
              WHERE key = 'asset-set.v1:example'; END;"#,
    ).unwrap();
    assert!(storage::transfer(&p, |_, _| {}).is_err());
    assert!(!p.new.exists());
    let entries: i64 = db.query_row(
        "SELECT json_array_length(value, '$.entries') FROM settings WHERE key='asset-set.v1:example'",
        [], |row| row.get(0)
    ).unwrap();
    assert_eq!(entries, 1);
}

#[test]
fn saved_asset_sets_and_shared_covers_survive_startup_pruning() {
    use crate::avatar_set_match::Tool;
    use crate::db::asset_sets::{self, Action, Entry};
    let (root, paths, mut db) = fixture();
    db.execute_batch(
        "INSERT INTO products(booth_id,title,imported_at,updated_at)
        VALUES ('1001','衣装','t','t'), ('1002','ツール','t','t');
        INSERT INTO avatars(id, display_name, owned) VALUES ('spring','春',1);",
    )
    .unwrap();
    let entry = Entry {
        booth_id: "1001".into(),
        files: vec!["春服.zip".into()],
    };
    let tool = Tool {
        kind: "faceEmo".into(),
        name: "FaceEmo".into(),
        relation: "both".into(),
        booth_id: Some("1002".into()),
    };
    let created = asset_sets::create_from_avatar(
        &mut db,
        "春服".into(),
        Some("spring".into()),
        vec![entry.clone()],
        vec![tool],
    )
    .unwrap();
    let id = serde_json::to_value(created).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let picked = root.path().join("outside.png");
    image::RgbImage::new(10, 10).save(&picked).unwrap();
    let stored = crate::hero_image::set_cover(&paths.old.join("hero_images"), &picked).unwrap();
    asset_sets::apply(
        &mut db,
        Action::Cover {
            set_id: id.clone(),
            path: Some(stored.to_str().unwrap().into()),
        },
    )
    .unwrap();
    asset_sets::apply(&mut db, Action::Duplicate { set_id: id }).unwrap();
    let saved_sets = |c: &Connection| {
        let mut sets = serde_json::to_value(asset_sets::list(c).unwrap()).unwrap();
        sets.as_array_mut()
            .unwrap()
            .sort_by_key(|s| s["id"].as_str().unwrap().to_owned());
        sets
    };
    let old = saved_sets(&db);
    assert_eq!(old.as_array().unwrap().len(), 2);
    let target = paths.new.join(stored.strip_prefix(&paths.old).unwrap());
    let mut expected = old.clone();
    for item in expected.as_array_mut().unwrap() {
        assert_eq!(item["coverPath"], stored.to_str().unwrap());
        item["coverPath"] = serde_json::json!(target);
    }
    storage::transfer(&paths, |_, _| {}).unwrap();
    assert_eq!(saved_sets(&db), old);
    for _ in 0..2 {
        assert_eq!(paths.decision(false), Ok(Decision::Start));
        let copy = crate::db::open(&paths.new.join(DB)).unwrap();
        let images = paths.new.join("hero_images");
        crate::hero_image::prune(&copy, &images).unwrap();
        crate::hero_image::prune_set_covers(&copy, &images).unwrap();
        assert_eq!(saved_sets(&copy), expected);
        assert_eq!(fs::read(&target).unwrap(), fs::read(&stored).unwrap());
        for item in asset_sets::list(&copy).unwrap() {
            assert_eq!(item.aggregated_entries(), [entry.clone()]);
        }
    }
}

#[test]
fn per_instance_automatic_and_manual_portraits_survive_restart() {
    let (_root, paths, _source) = fixture();
    let base = paths.old.join("project_thumbs");
    fs::create_dir(&base).unwrap();
    let project = "0123456789abcdef";
    let rev = "11111111111111111111111111111111";
    let mut expected = Vec::new();
    for (local, manual) in [(1, false), (2, true)] {
        let id = crate::avatar_portrait::Portrait::new(project, "Assets/服.unity", local)
            .unwrap()
            .portrait_id;
        let folder = base.join(format!("avatars-{project}")).join(id);
        fs::create_dir_all(&folder).unwrap();
        let auto = folder.join(format!("auto-{rev}-{rev}.png"));
        image::RgbImage::new(8, 8).save(&auto).unwrap();
        expected.push(auto);
        if manual {
            let custom = folder.join(format!("manual-{rev}.png"));
            image::RgbImage::new(9, 9).save(&custom).unwrap();
            expected.push(custom);
        }
    }
    storage::transfer(&paths, |_, _| {}).unwrap();
    let new_base = paths.new.join("project_thumbs");
    let copy = crate::db::open(&paths.new.join(DB)).unwrap();
    crate::project_thumb::prune(&copy, &new_base).unwrap();
    for path in &expected {
        assert_eq!(
            fs::read(paths.new.join(path.strip_prefix(&paths.old).unwrap())).unwrap(),
            fs::read(path).unwrap()
        );
    }
}
