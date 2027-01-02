use super::*;

#[test]
fn shared_startup_failure_rolls_back_defaults_and_the_hosts_seed_together() {
    use libmanor_domain::schema::initialize;
    let mut c = Connection::open_in_memory().unwrap();
    let result = initialize(&mut c, false, |tx| {
        assert!(!tx.is_autocommit());
        check(
            tx,
            "SELECT value='212' FROM settings WHERE key='ui_rail_width'",
        );
        tx.execute_batch(
            "INSERT INTO products(booth_id,title,imported_at,updated_at)
             VALUES ('9001','temporary','t','t');",
        )
        .unwrap();
        Err::<(), _>("seed failed".to_string())
    });
    assert_eq!(result.unwrap_err(), "seed failed");
    assert!(c.is_autocommit());
    check(
        &c,
        "SELECT NOT EXISTS (SELECT 1 FROM settings WHERE key='ui_rail_width')
                   AND NOT EXISTS (SELECT 1 FROM products WHERE booth_id='9001')",
    );
    let c = finish_open(c, false).unwrap();
    check(
        &c,
        "SELECT value='212' FROM settings WHERE key='ui_rail_width'",
    );
    check(&c, "SELECT value='1' FROM settings WHERE key='initialized'");
}

#[test]
fn shared_startup_and_desktop_reopen_preserve_v18_ownership_and_preferences() {
    let mut c = legacy_v18();
    set_setting(&c, "ui_projects_view", "card").unwrap();
    set_setting(&c, "library_folder", "original").unwrap();
    libmanor_domain::schema::initialize(&mut c, false, |_| Ok(())).unwrap();
    check(&c, "SELECT foreign_keys FROM pragma_foreign_keys");
    check(
        &c,
        "SELECT NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check)",
    );
    let c = finish_open(c, false).unwrap();
    check(
        &c,
        "SELECT (SELECT COUNT(*) FROM booth_accounts)=1
                   AND (SELECT value FROM settings WHERE key='ui_projects_view')='card'
                   AND (SELECT value FROM settings WHERE key='library_folder')='original'
                   AND EXISTS (SELECT 1 FROM purchase_orders WHERE order_id='1234'
                               AND account_id IS NULL AND total_yen=1500)
                   AND EXISTS (SELECT 1 FROM product_files WHERE booth_id='9001'
                               AND filename='legacy.zip' AND downloadable_id='111')",
    );
}

fn legacy_v18() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    migrate(&db).unwrap();
    db.execute_batch(
        "DROP TABLE booth_account_files;
         DROP TABLE booth_account_products;
         DROP TABLE booth_accounts;
         DROP TABLE extension_known_products;
         DROP TABLE extension_current_files;
         DROP TABLE extension_purchase_walk_orders;
         DROP INDEX idx_purchase_orders_account;
         ALTER TABLE purchase_orders DROP COLUMN account_id;
         DELETE FROM settings WHERE key = 'default_booth_account';
         INSERT INTO products (booth_id, title, imported_at, updated_at)
            VALUES ('9001', '既存商品', 't', 't');
         INSERT INTO product_files (booth_id, filename, downloadable_id)
            VALUES ('9001', 'legacy.zip', '111');
         INSERT INTO purchase_orders (order_id, total_yen, recorded_at, updated_at, source)
            VALUES ('1234', 1500, 't', 't', 'history');
         PRAGMA user_version = 18;",
    )
    .unwrap();
    db
}

fn check(db: &Connection, sql: &str) {
    assert!(
        db.query_row(sql, [], |row| row.get::<_, bool>(0)).unwrap(),
        "{sql}"
    );
}

#[test]
fn v19_migration_keeps_legacy_records_unassigned() {
    let db = finish_open(legacy_v18(), false).unwrap();
    migrate(&db).unwrap();
    check(
        &db,
        "SELECT (SELECT COUNT(*) FROM booth_accounts) = 1
             AND (SELECT value FROM settings WHERE key='default_booth_account') = 'default'
             AND EXISTS (SELECT 1 FROM booth_accounts WHERE id='default' AND store_id='default'
                         AND library_walk_complete=0 AND purchase_history_complete=0)
             AND NOT EXISTS (SELECT 1 FROM booth_account_products)
             AND NOT EXISTS (SELECT 1 FROM booth_account_files)
             AND NOT EXISTS (SELECT 1 FROM extension_known_products)
             AND NOT EXISTS (SELECT 1 FROM extension_current_files)
             AND NOT EXISTS (SELECT 1 FROM extension_purchase_walk_orders)
             AND EXISTS (SELECT 1 FROM products JOIN product_files USING (booth_id)
                         WHERE booth_id='9001' AND filename='legacy.zip' AND downloadable_id='111')
             AND EXISTS (SELECT 1 FROM purchase_orders WHERE order_id='1234'
                         AND total_yen=1500 AND account_id IS NULL)",
    );
}

#[test]
fn interrupted_v19_migration_rolls_back_before_retry() {
    let db = legacy_v18();
    db.execute_batch(
        "CREATE TRIGGER block_default BEFORE INSERT ON settings
         WHEN NEW.key='default_booth_account' BEGIN SELECT RAISE(ABORT, 'interrupt'); END;",
    )
    .unwrap();
    assert!(migrate(&db).unwrap_err().contains("interrupt"));
    check(
        &db,
        "SELECT (SELECT user_version FROM pragma_user_version) = 18
             AND NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE name='booth_accounts')
             AND NOT EXISTS (SELECT 1 FROM pragma_table_info('purchase_orders') WHERE name='account_id')
             AND EXISTS (SELECT 1 FROM purchase_orders WHERE order_id='1234' AND total_yen=1500)",
    );
    db.execute_batch("DROP TRIGGER block_default").unwrap();
    migrate(&db).unwrap();
    check(
        &db,
        "SELECT account_id IS NULL FROM purchase_orders WHERE order_id='1234'",
    );
}

#[test]
fn existing_v19_accounts_and_orders_survive_set_creation_and_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("library.sqlite");
    {
        let db = open(&path).unwrap();
        db.execute_batch(
            "INSERT INTO booth_accounts (id, label, store_id, library_walk_complete, created_at)
                VALUES ('second', '別枠', 's2', 1, 't');
             UPDATE settings SET value='second' WHERE key='default_booth_account';
             INSERT INTO booth_account_products (account_id, booth_id, seen_at) VALUES ('second', '9001', 't');
             INSERT INTO booth_account_files (account_id, booth_id, filename, seen_at)
                VALUES ('second', '9001', 'owned.zip', 't');
             INSERT INTO purchase_orders (order_id, recorded_at, updated_at, source, account_id)
                VALUES ('1234', 't', 't', 'history', 'second');
             INSERT INTO extension_current_files (booth_id, filename, seen_at)
                VALUES ('9001', 'extension.zip', 't');",
        )
        .unwrap();
    }
    {
        let mut db = open(&path).unwrap();
        asset_sets::apply(
            &mut db,
            asset_sets::Action::Create {
                name: "確認用".into(),
                avatar_ids: vec![],
            },
        )
        .unwrap();
    }
    let db = open(&path).unwrap();
    assert_eq!(asset_sets::list(&db).unwrap().len(), 1);
    check(
        &db,
        "SELECT (SELECT COUNT(*) FROM booth_accounts) = 2
             AND (SELECT value FROM settings WHERE key='default_booth_account') = 'second'
             AND EXISTS (SELECT 1 FROM booth_accounts WHERE id='second' AND label='別枠'
                         AND store_id='s2' AND library_walk_complete=1)
             AND EXISTS (SELECT 1 FROM booth_account_products JOIN booth_account_files USING (account_id, booth_id)
                         WHERE account_id='second' AND booth_id='9001' AND filename='owned.zip')
             AND EXISTS (SELECT 1 FROM purchase_orders WHERE order_id='1234' AND account_id='second')
             AND EXISTS (SELECT 1 FROM extension_current_files WHERE booth_id='9001' AND filename='extension.zip')
             AND NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check)",
    );
}

#[test]
fn newer_library_is_rejected_before_schema_or_journal_changes() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("library.sqlite");
    let future = SCHEMA_VERSION + 1;
    {
        let db = Connection::open(&path).unwrap();
        db.execute_batch("PRAGMA journal_mode=DELETE; CREATE TABLE future_only (value TEXT);")
            .unwrap();
        db.pragma_update(None, "user_version", future).unwrap();
    }
    let before = std::fs::read(&path).unwrap();
    let error = open(&path).err().expect("future version must be rejected");
    assert!(error.contains(&format!("版 {future}")), "{error}");
    assert_eq!(std::fs::read(&path).unwrap(), before);
}
