use super::*;
use crate::db::setting;
use rusqlite::Connection;
use serde_json::{Value, json};

fn setup() -> Connection {
    let db = crate::db::open_memory().unwrap();
    for id in ["11", "22", "33"] {
        db.execute("INSERT INTO products (booth_id,title,imported_at,updated_at) VALUES (?1,'衣装','t','t')",[id]).unwrap();
    }
    db
}

#[test]
fn avatar_review_saves_one_document_and_tools_never_become_imports() {
    let mut db = setup();
    db.execute(
        "INSERT INTO avatars(id,display_name,owned) VALUES('spring','春',1)",
        [],
    )
    .unwrap();
    let legacy = create(&mut db, "既存");
    let legacy_key = format!("asset-set.v1:{legacy}");
    let untouched = setting(&db, &legacy_key).unwrap();
    assert!(!untouched.as_ref().unwrap().contains("\"tools\""));
    let entry = Entry {
        booth_id: "11".into(),
        files: vec!["Spring.zip".into()],
    };
    let tool = Tool {
        kind: "faceEmo".into(),
        name: "FaceEmo".into(),
        relation: "both".into(),
        booth_id: Some("22".into()),
    };
    let mutation = create_from_avatar(
        &mut db,
        "春服".into(),
        Some("spring".into()),
        vec![entry.clone()],
        vec![tool.clone()],
    )
    .unwrap();
    assert_eq!(json!(mutation)["changed"].as_array().unwrap().len(), 1);
    let saved = load(&db, &mutation.id).unwrap();
    assert_eq!(saved.avatar_ids, ["spring"]);
    assert_eq!(saved.tools, [tool.clone()]);
    assert_eq!(saved.aggregated_entries(), [entry.clone()]);
    let copy = run(&mut db, json!({"type":"duplicate","setId":mutation.id})).unwrap();
    let copied = load(&db, &copy).unwrap();
    assert_eq!(copied.tools, [tool]);
    assert_eq!(copied.aggregated_entries(), [entry]);
    assert_eq!(setting(&db, &legacy_key).unwrap(), untouched);
    assert!(load(&db, &legacy).unwrap().tools.is_empty());
}

#[test]
fn failed_avatar_creation_never_leaves_a_partial_set() {
    let mut db = setup();
    let entry = Entry {
        booth_id: "11".into(),
        files: vec![],
    };
    for (avatar, entries) in [
        (None, vec![]),
        (Some("gone".into()), vec![entry.clone()]),
        (None, vec![entry.clone(), entry.clone()]),
        (
            None,
            vec![
                entry.clone(),
                Entry {
                    booth_id: "99".into(),
                    files: vec![],
                },
            ],
        ),
        (
            None,
            vec![Entry {
                booth_id: "11".into(),
                files: vec!["../bad.zip".into()],
            }],
        ),
    ] {
        assert!(create_from_avatar(&mut db, "春".into(), avatar, entries, vec![]).is_err());
    }
    db.execute(
        "INSERT INTO product_exclusions(booth_id,excluded_at) VALUES('11','t')",
        [],
    )
    .unwrap();
    assert!(create_from_avatar(&mut db, "春".into(), None, vec![entry], vec![]).is_err());
    assert!(list(&db).unwrap().is_empty());
}
fn run(db: &mut Connection, action: Value) -> Result<String, String> {
    apply(db, serde_json::from_value(action).unwrap()).map(|r| r.id)
}
fn create(db: &mut Connection, name: &str) -> String {
    run(
        db,
        json!({"type":"create","name":name,"avatarIds":["a","b","a"]}),
    )
    .unwrap()
}
fn put(
    db: &mut Connection,
    set: &str,
    folder: Option<&str>,
    item: &str,
    file: &str,
) -> Result<String, String> {
    run(
        db,
        json!({"type":"put","setId":set,"folderId":folder,"entry":{"boothId":item,"files":[file,file]}}),
    )
}
fn fork(db: &mut Connection, child: &str, parent: &str) -> String {
    run(db, json!({"type":"fork","setId":child,"parentId":parent})).unwrap();
    load(db, child).unwrap().sections().last().unwrap().id.clone()
}
#[test]
fn ordered_products_and_file_choices_survive_missing_products() {
    let mut db = setup();
    let id = create(&mut db, "  ");
    put(&mut db, &id, None, "22", "old.zip").unwrap();
    put(&mut db, &id, None, "11", "a.zip").unwrap();
    put(&mut db, &id, None, "22", "new.zip").unwrap();
    assert!(put(&mut db, &id, None, "22", "../path.zip").is_err());
    assert!(put(&mut db, &id, None, "99", "unknown").is_err());
    db.execute("DELETE FROM products WHERE booth_id='22'", [])
        .unwrap();
    let s = load(&db, &id).unwrap();
    assert_eq!(s.avatar_ids, ["a", "b"]);
    assert_eq!(s.name, "無題のセット");
    assert_eq!(s.entries.len(), 2);
    assert_eq!(s.entries[0].booth_id, "22");
    assert_eq!(s.entries[0].files, ["new.zip"]);
    run(
        &mut db,
        json!({"type":"rename","setId":id,"name":"汎用","avatarIds":[]}),
    )
    .unwrap();
    run(&mut db, json!({"type":"pin","setId":id})).unwrap();
    let copy = run(&mut db, json!({"type":"duplicate","setId":id})).unwrap();
    let clone = load(&db, &copy).unwrap();
    assert!(!clone.pinned && clone.avatar_ids.is_empty());
    assert_eq!(s.entries, clone.entries);
    assert!(load(&db, &id).unwrap().pinned);
}
#[test]
fn selective_sync_keeps_overrides_and_other_folders_and_rejects_stale_diff() {
    let mut db = setup();
    let parent = create(&mut db, "表情");
    let other = create(&mut db, "メイク");
    let child = create(&mut db, "マヌカ");
    put(&mut db, &parent, None, "11", "original").unwrap();
    put(&mut db, &parent, None, "22", "common").unwrap();
    let folder = fork(&mut db, &child, &parent);
    let second = fork(&mut db, &child, &other);
    put(&mut db, &child, Some(&folder), "11", "local").unwrap();
    put(&mut db, &child, Some(&second), "11", "other").unwrap();
    run(
        &mut db,
        json!({"type":"remove","setId":child,"folderId":folder,"boothId":"22"}),
    )
    .unwrap();
    put(&mut db, &parent, None, "11", "upstream").unwrap();
    // Exercise the serialized diff as consumed by the application.
    let changes = |db: &Connection| json!(diff(db, &child, &folder).unwrap());
    let prior = changes(&db);
    let sync = |direction: &str, ids: Value, revision: &Value| json!({"type":"sync","setId":child,"folderId":folder,"direction":direction,"boothIds":ids,"confirmRisks":["11","22"],"revision":revision});
    put(&mut db, &parent, None, "33", "new").unwrap();
    assert!(run(&mut db, sync("pull", json!(["11"]), &prior["revision"])).is_err());
    let d = changes(&db);
    assert_eq!(d["changes"].as_array().unwrap().len(), 3);
    assert_eq!(d["changes"][0]["base"]["files"], json!(["original"]));
    assert!(run(&mut db, sync("push", json!(["11", "bad"]), &d["revision"])).is_err());
    assert_eq!(load(&db, &parent).unwrap().entries[0].files, ["upstream"]);
    run(&mut db, sync("pull", json!(["33"]), &d["revision"])).unwrap();
    let d = changes(&db);
    assert_eq!(d["changes"].as_array().unwrap().len(), 2);
    assert_eq!(d["changes"][0]["child"]["files"], json!(["local"]));
    assert_eq!(d["changes"][1].get("child"), Some(&Value::Null));
    run(&mut db, sync("push", json!(["11", "22"]), &d["revision"])).unwrap();
    assert_eq!(changes(&db)["changes"], json!([]));
    let p = load(&db, &parent).unwrap();
    assert_eq!(p.entries.len(), 2);
    assert_eq!(p.entries[0].files, ["local"]);
    run(&mut db, json!({"type":"delete","setId":parent})).unwrap();
    let s = load(&db, &child).unwrap();
    let folders: Vec<_> = s.sections().collect();
    assert!(folders[0].parent_id.is_none());
    assert!(folders[0].parent_deleted);
    assert_eq!(folders[0].entries, p.entries);
    assert_eq!(folders[1].entries[0].files, ["other"]);
    assert!(diff(&db, &child, &folder).is_err());
    assert!(diff(&db, &child, &second).is_ok());
}
#[test]
fn detach_preserves_copy_and_duplicate_has_independent_folder_ids() {
    let mut db = setup();
    let p = create(&mut db, "基本");
    let c = create(&mut db, "個別");
    put(&mut db, &p, None, "11", "v1").unwrap();
    let f = fork(&mut db, &c, &p);
    for parent in [&p, &c] {
        assert!(run(&mut db, json!({"type":"fork","setId":c,"parentId":parent})).is_err());
    }
    let copy = run(&mut db, json!({"type":"duplicate","setId":c})).unwrap();
    run(&mut db, json!({"type":"detach","setId":c,"folderId":f})).unwrap();
    assert_eq!(load(&db, &c).unwrap().sections().next().unwrap().entries.len(), 1);
    run(
        &mut db,
        json!({"type":"removeFolder","setId":c,"folderId":f}),
    )
    .unwrap();
    assert!(load(&db, &c).unwrap().sections().next().is_none());
    let cloned = load(&db, &copy).unwrap();
    let folder = cloned.sections().next().unwrap();
    assert_ne!(folder.id, f);
    assert_eq!(folder.parent_id.as_ref(), Some(&p));
}

#[test]
fn parent_notifications_and_sync_risk_confirmation() {
    let mut db = setup();
    let p = create(&mut db, "基本");
    let c = create(&mut db, "個別");
    let f = fork(&mut db, &c, &p);
    put(&mut db, &c, Some(&f), "11", "local").unwrap();
    let before = load(&db, &c).unwrap();
    let result = apply(
        &mut db,
        serde_json::from_value(json!({"type":"put","setId":p,"entry":{"boothId":"22","files":[]}}))
            .unwrap(),
    )
    .unwrap();
    let response = json!(result);
    let card = response["changed"].as_array().unwrap().iter().find(|s| s["id"] == c).unwrap();
    assert_eq!(card["folders"][0]["pending"], 1);
    assert_eq!(card["updated"], before.updated);
    assert_eq!(
        list(&db)
            .unwrap()
            .iter()
            .find(|s| s.id == c)
            .unwrap()
            .sections()
            .next()
            .unwrap()
            .pending,
        1
    );
    let rev = json!(diff(&db, &c, &f).unwrap())["revision"].clone();
    let push = json!({"type":"sync","setId":c,"folderId":f,"direction":"push","boothIds":["11","22"],"revision":rev});
    assert!(run(&mut db, push).unwrap_err().contains("個別"));
    assert_eq!(load(&db, &p).unwrap().entries[0].booth_id, "22");
    run(&mut db,json!({"type":"sync","setId":c,"folderId":f,"direction":"pull","boothIds":["22"],"revision":rev})).unwrap();
    assert_eq!(
        list(&db)
            .unwrap()
            .iter()
            .find(|s| s.id == c)
            .unwrap()
            .sections()
            .next()
            .unwrap()
            .pending,
        0
    );
    run(&mut db, json!({"type":"detach","setId":c,"folderId":f})).unwrap();
    run(
        &mut db,
        json!({"type":"renameFolder","setId":c,"folderId":f,"name":"  用途別 " }),
    )
    .unwrap();
    let after = load(&db, &c).unwrap();
    let folder = after.sections().next().unwrap();
    assert_eq!(folder.name, "用途別");
    assert!(!folder.parent_deleted);
    assert_eq!(after.created, before.created);
    assert_eq!(folder.entries.len(), 2);
}

#[test]
fn undo_restores_position_and_files_without_overwriting_a_later_add() {
    let mut db = setup();
    let c = create(&mut db, "セット");
    put(&mut db, &c, None, "11", "a.zip").unwrap();
    put(&mut db, &c, None, "22", "b.zip").unwrap();
    let before = load(&db, &c).unwrap();
    run(&mut db, json!({"type":"remove","setId":c,"boothId":"11"})).unwrap();
    let undo = json!({"type":"put","setId":c,"entry":before.entries[0],"restoreAt":0});
    run(&mut db, undo.clone()).unwrap();
    assert_eq!(load(&db, &c).unwrap().entries, before.entries);
    put(&mut db, &c, None, "11", "new.zip").unwrap();
    assert!(run(&mut db, undo).is_err());
    assert_eq!(load(&db, &c).unwrap().entries[0].files, ["new.zip"]);
}

#[test]
fn editing_and_reopening_a_set_preserves_the_purchasing_account() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("library.sqlite");
    let mut db = crate::db::open(&file).unwrap();
    let alt = crate::db::create_booth_account(&mut db, "B", None).unwrap();
    crate::db::set_default_booth_account(&mut db, &alt.id).unwrap();
    db.execute_batch("INSERT INTO products (booth_id,title,imported_at,updated_at) VALUES ('987601','Dress','t','t');").unwrap();
    db.execute(
        "INSERT INTO booth_account_products(account_id,booth_id,seen_at) VALUES (?1,'987601','t')",
        [&alt.id],
    )
    .unwrap();
    db.execute("INSERT INTO booth_account_files(account_id,booth_id,filename,downloadable_id,seen_at) VALUES (?1,'987601','Dress.zip','1234','t')",[&alt.id]).unwrap();
    db.execute("INSERT INTO purchase_orders(order_id,total_yen,recorded_at,updated_at,source,account_id) VALUES ('54321',1500,'t','t','history',?1)",[&alt.id]).unwrap();
    let id = create(&mut db, "テスト用セット");
    put(&mut db, &id, None, "987601", "Dress.zip").unwrap();
    drop(db);
    let db = crate::db::open(&file).unwrap();
    assert_eq!(
        load(&db, &id).unwrap().aggregated_entries()[0].files,
        ["Dress.zip"]
    );
    assert_accounts_after_reopen(&db);
}

fn assert_accounts_after_reopen(db: &Connection) {
    assert_eq!(crate::db::list_booth_accounts(db).unwrap().len(), 2);
    let default_id = crate::db::default_booth_account_id(db).unwrap();
    assert_ne!(default_id, crate::db::DEFAULT_ACCOUNT_ID);
    let stored_id: String = db
        .query_row(
            "SELECT o.account_id FROM purchase_orders o
         JOIN booth_account_products p ON p.account_id = o.account_id
         JOIN booth_account_files f ON f.account_id = p.account_id AND f.booth_id = p.booth_id
         WHERE o.order_id = '54321' AND p.booth_id = '987601'
           AND f.filename = 'Dress.zip' AND f.downloadable_id = '1234'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(default_id, stored_id);
    assert_eq!(
        db.query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
}
