//! Compare the two desktop projections on the same disposable, migrated database.
use crate::{db, view};
use serde_json::{Value, json};
use std::sync::Mutex;

#[test]
fn existing_import_offline_edition_keeps_its_path_and_other_edition_can_register() {
    use libmanor_domain::existing_import::{
        Selection, catalog, checked_root, preview, record, source, validate_unregistered,
    };
    let mut c = db::open_memory().unwrap();
    c.execute_batch(
        "INSERT INTO products(booth_id,title,category,imported_at,updated_at)
         VALUES ('424242','Cape','outfit','','');
         INSERT INTO product_files(booth_id,filename,variation,size_bytes,local_path) VALUES
         ('424242','Twin.zip','night',4,'offline/original.zip'),
         ('424242','Twin.zip','day',4,NULL);",
    )
    .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let root = checked_root(dir.path()).unwrap();
    let path = root.join("Twin (2).zip");
    std::fs::write(&path, b"test").unwrap();
    let read = |c: &rusqlite::Connection| {
        let rows = preview(catalog(c).unwrap(), &root).unwrap();
        serde_json::to_value(rows).unwrap()
    };
    let before = read(&c);
    let entry = &before["entries"][0];
    assert_eq!(entry["status"], "review");
    assert_eq!(entry["choices"].as_array().unwrap().len(), 2);
    assert!(!before.to_string().contains("offline/original.zip"));
    let mut choice: Selection = serde_json::from_value(json!({
        "path": entry["path"], "filename": "Twin.zip", "size": entry["size"],
        "boothId": "424242", "variation": "night", "stamp": entry["stamp"],
    }))
    .unwrap();
    assert!(validate_unregistered(&catalog(&c).unwrap(), &choice).is_err());
    assert!(record(&mut c, &choice, &path, None).is_err());
    choice.variation = "day".into();
    validate_unregistered(&catalog(&c).unwrap(), &choice).unwrap();
    let file = source(&root, &choice).unwrap();
    assert_eq!(file, path);
    record(&mut c, &choice, &file, None).unwrap();
    assert_eq!(read(&c)["entries"][0]["status"], "registered");
    assert!(validate_unregistered(&catalog(&c).unwrap(), &choice).is_err());
    let original: String = c
        .query_row(
            "SELECT local_path FROM product_files WHERE booth_id='424242' AND variation='night'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(original, "offline/original.zip");
}

#[test]
fn scan_rolls_back_file_links_if_download_reconciliation_fails() {
    use libmanor_domain::local_files::{
        ScanEntry, ScanOutcome, apply_library_scan, still_unlinked,
    };
    let mut c = db::open_memory().unwrap();
    c.execute_batch(
        "INSERT INTO products(booth_id,title,category,imported_at,updated_at)
         VALUES ('424242','Cape','outfit','','');
         INSERT OR REPLACE INTO settings(key,value) VALUES ('library_folder','/library');",
    )
    .unwrap();
    let entry = |path: &str, name: &str, label: &str| ScanOutcome {
        truncated: false,
        entries: vec![ScanEntry {
            path: path.into(),
            filename: name.into(),
            size: 12,
            is_dir: false,
            labels: vec![label.into()],
        }],
    };
    let old = "/library/other.zip";
    db::apply_library_scan(
        &mut c,
        "/library",
        &entry(old, "other.zip", "other"),
        |_, _| {},
    )
    .unwrap();
    assert!(still_unlinked(&c, old, "other.zip", 12, false).unwrap());
    assert!(!still_unlinked(&c, old, "other.zip", 13, false).unwrap());
    c.execute_batch(
        "CREATE TEMP TRIGGER reject_file BEFORE INSERT ON product_files
         BEGIN SELECT RAISE(ABORT,'test only'); END;",
    )
    .unwrap();
    let replacement = entry("/library/424242/Cape.zip", "Cape.zip", "424242");
    assert!(apply_library_scan(&mut c, "/library", &replacement, |_, _| {}).is_err());
    assert!(still_unlinked(&c, old, "other.zip", 12, false).unwrap());
    c.execute_batch("DROP TRIGGER reject_file").unwrap();
    let report = apply_library_scan(&mut c, "/library", &replacement, |_, _| {}).unwrap();
    assert_eq!((report.indexed, report.linked), (1, 1));
    assert!(!still_unlinked(&c, old, "other.zip", 12, false).unwrap());
    let path: String = c
        .query_row(
            "SELECT local_path FROM product_files WHERE booth_id='424242' AND downloaded=1",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(path, replacement.entries[0].path);
}

#[test]
fn purchase_reads_match_the_desktop_with_prices_gifts_and_image_filters() {
    use libmanor_domain::purchases::{self, PurchaseQuery};
    let c = db::open_memory().unwrap();
    c.execute_batch(
        "INSERT INTO products(booth_id,title,category,imported_at,updated_at,is_adult,thumbnail_path,received_gift) VALUES
         ('701','Cape','outfit','','',1,'private.png',1),
         ('702','Badge','accessory','','',0,NULL,1),
         ('703','Garden','world','','',0,NULL,1);
         INSERT INTO product_prices(booth_id,outcome,variations_json,checked_at)
         VALUES ('702','ok','[{\"name\":\"\",\"priceYen\":300}]','');
         INSERT INTO purchase_orders(order_id,ordered_at,gift_detected,source,recorded_at,updated_at)
         VALUES ('9001','2025-01-01',0,'test','',''),('9002','2026-01-02',1,'test','','');
         INSERT INTO purchase_items(order_id,position,booth_id,name,shop,price_yen,boost_yen)
         VALUES ('9001',0,'701','Cape','ケープ',500,100),('9002',0,'702','Badge','shop',150,NULL);",
    ).unwrap();
    db::set_show_adult_images(&c, false).unwrap();
    let query = PurchaseQuery {
        query: "ｹｰﾌﾟ".into(),
        ..PurchaseQuery::default()
    };
    let status = crate::purchases::status(&c, true).unwrap();
    let page = purchases::page(&c, &query, status, &Default::default()).unwrap();
    assert_eq!(page.total, 1);
    assert!(page.status.running);
    let item = &page.orders[0].items[0];
    assert_eq!(item.amount_yen, Some(600));
    assert!(item.thumbnail_path.is_none() && !item.allow_cached_thumbnail);
    let json = serde_json::to_value(page).unwrap();
    assert!(
        json["orders"][0]["items"][0]
            .get("allowCachedThumbnail")
            .is_none()
    );
    assert_eq!(
        json,
        serde_json::to_value(crate::purchases::page(&c, &query, true).unwrap()).unwrap()
    );
    let all = purchases::summary(&c, None, true).unwrap();
    let desktop = crate::purchases::extension_page(&c, &query, true).unwrap();
    assert_eq!(json, serde_json::to_value(desktop).unwrap());
    crate::purchases::finish_walk(&c, true).unwrap();
    let done = crate::purchases::extension_page(&c, &query, false).unwrap();
    assert!(done.status.complete && !done.status.running);
    assert!(all.received_running);
    assert_eq!((all.total_yen, all.gift_yen), (750, 150));
    // A personal purchase suppresses a received copy. A sent gift does not.
    assert_eq!(
        (
            all.received_items,
            all.received_yen,
            all.received_unchecked_items
        ),
        (2, 300, 1)
    );
    let year = purchases::summary(&c, Some(2025), false).unwrap();
    assert_eq!(
        (year.orders, year.total_yen, year.received_items),
        (1, 600, 0)
    );
    assert!(!year.received_included);
}

#[test]
fn shared_catalog_preserves_editions_without_exposing_excluded_ownership() {
    use libmanor_domain::{
        library,
        purchased_editions::{Catalog, Choice, save},
    };
    let c = db::open_memory().unwrap();
    c.execute_batch(
        "INSERT INTO products(booth_id,title,category,imported_at,updated_at) VALUES
         ('101','Cape','outfit','',''),('102','Boots','outfit','',''),('103','Lime','avatar','','');
         INSERT INTO product_avatars VALUES
         ('101','lime','manual'),('101','plum','manual'),('102','lime','manual'),
         ('102','plum','manual'),('103','lime','manual');
         INSERT INTO product_variations VALUES ('101','Lime',1),('102','Plum',1);
         UPDATE avatars SET owned=1 WHERE id='lime';
         INSERT INTO product_exclusions(booth_id,excluded_at) VALUES ('103','t');",
    )
    .unwrap();
    let manual = Choice {
        mode: "specific".into(),
        avatar_ids: vec!["plum".into()],
    };
    save(&c, "101", &manual).unwrap();
    let raw = Catalog::load(&c).unwrap().into_snapshot();
    let desktop = db::load_snapshot(&c).unwrap();
    assert_eq!(raw.scopes["101"], manual);
    assert_eq!(raw.scopes["102"].avatar_ids, ["plum"]);
    assert!(!raw.manual.contains_key("102"));
    assert_eq!(raw.manual, desktop.manual_editions);
    assert_eq!(raw.scopes, desktop.purchased_editions);
    assert!(raw.avatars.iter().find(|a| a.id == "lime").unwrap().owned);
    assert!(
        !desktop
            .avatars
            .iter()
            .find(|a| a.id == "lime")
            .unwrap()
            .owned
    );
    assert!(library::product_by_id(&c, "103").unwrap().is_some());
    assert!(
        !library::load_products(&c)
            .unwrap()
            .iter()
            .any(|p| p.booth_id == "103")
    );
    assert!(!desktop.links.iter().any(|p| p.product_id == "103"));
    save(&c, "101", &Choice::default()).unwrap();
    let automatic = db::load_snapshot(&c).unwrap();
    assert_eq!(automatic.purchased_editions["101"].avatar_ids, ["lime"]);
    assert!(!automatic.manual_editions.contains_key("101"));
}

#[test]
fn product_order_and_set_edits_agree_between_desktop_hosts() {
    let mut connection = db::open_memory().unwrap();
    for (id, title, category) in [
        ("31", "Cape", "outfit"),
        ("21", "cape", "outfit"),
        ("12", "Apron", "outfit"),
        ("40", "Garden", "world"),
        ("55", "Avatar", "avatar"),
        ("99", "Excluded", "outfit"),
    ] {
        connection
            .execute(
                "INSERT INTO products (booth_id,title,category,imported_at,updated_at)
                 VALUES (?1,?2,?3,'t','t')",
                [id, title, category],
            )
            .unwrap();
    }
    connection
        .execute(
            "INSERT INTO product_exclusions(booth_id,excluded_at) VALUES ('99','t')",
            [],
        )
        .unwrap();
    let snapshot = db::load_snapshot(&connection).unwrap();
    let desktop_ids = |kind| {
        let ids = db::product_ids_by_genre(&connection, kind, None).unwrap();
        view::products_by_ids(&snapshot, &ids)
            .into_iter()
            .map(|p| p.booth_id)
            .collect::<Vec<_>>()
    };
    let assets = desktop_ids("asset");
    let worlds = desktop_ids("world");
    assert_eq!(assets, ["12", "21", "31"]);
    assert_eq!(worlds, ["40"]);
    let change = |db: &mut rusqlite::Connection, action: Value| {
        db::asset_sets::apply(db, serde_json::from_value(action).unwrap())
            .unwrap()
            .id
    };
    let id = change(
        &mut connection,
        json!({"type":"create","name":"旅行","avatarIds":[]}),
    );
    change(
        &mut connection,
        json!({"type":"put","setId":id,
        "entry":{"boothId":"31","files":["Cape.zip"]}}),
    );

    let database = Mutex::new(connection);
    let root = tempfile::tempdir().unwrap();
    let history = libmanor_core::SetHistory::default();
    let winui =
        |request| libmanor_core::live(database.lock().unwrap(), root.path(), request, &history);
    let response = winui(json!({"op":"load"})).unwrap();
    for (group, expected) in [("items", assets), ("worlds", worlds)] {
        let actual: Vec<_> = response[group]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["id"].as_str().unwrap())
            .collect();
        assert_eq!(actual, expected);
    }
    assert_eq!(
        response["sets"][0]["filesByProduct"]["31"],
        json!(["Cape.zip"])
    );
    let updated = winui(json!({"op":"add","setId":id,"ids":["12","21"]})).unwrap();
    assert_eq!(updated["sets"][0]["ids"], json!(["31", "12", "21"]));
    assert!(winui(json!({"op":"add","setId":id,"ids":["99"]})).is_err());
    {
        let mut db = database.lock().unwrap();
        let set = db::asset_sets::load(&db, &id).unwrap();
        assert_eq!(
            set.entries
                .iter()
                .map(|e| e.booth_id.as_str())
                .collect::<Vec<_>>(),
            ["31", "12", "21"]
        );
        assert_eq!(set.entries[0].files, ["Cape.zip"]);
        change(&mut db, json!({"type":"pin","setId":id}));
    }
    let refreshed = winui(json!({"op":"load"})).unwrap();
    assert_eq!(refreshed["sets"][0]["pinned"], true);
    assert_eq!(refreshed["sets"][0]["ids"], updated["sets"][0]["ids"]);
}
