use libmanor_core::{lm_free, lm_request};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::{
    ffi::{CStr, CString},
    path::Path,
};
use tempfile::tempdir;

fn call(path: &Path, mut request: Value) -> Value {
    request["path"] = json!(path);
    let message = CString::new(request.to_string()).unwrap();
    unsafe {
        let ptr = lm_request(message.as_ptr());
        let result = serde_json::from_slice(CStr::from_ptr(ptr).to_bytes());
        lm_free(ptr);
        result.unwrap()
    }
}

#[test]
fn set_browse_timestamps_change_only_on_edit() {
    let dir = tempdir().unwrap();
    let db = dir.path().join("uno-review.sqlite");
    let send = |request| call(&db, request);
    send(json!({"op":"load"}));
    let created = send(json!({"op":"create","name":"衣装","ids":["sample-01"]}));
    let set = &created["sets"][0];
    let start = set["created"].as_i64().unwrap();
    assert!(start > 0);
    assert_eq!(set["updated"], start);
    let edited = send(json!({"op":"setFolder","setId":set["id"],"name":"春"}));
    let current = &edited["sets"][0];
    assert_eq!(current["created"], start);
    assert!(current["updated"].as_i64().unwrap() > start);
    assert_eq!(send(json!({"op":"load"}))["sets"][0], *current);
}

#[test]
fn file_choices_remain_scoped_and_reject_stale_or_unknown_names() {
    let dir = tempdir().unwrap();
    let db = dir.path().join("uno-review.sqlite");
    let send = |request| call(&db, request);
    let first = send(json!({"op":"load"}));
    let product = &first["items"][0];
    let id = &product["id"];
    let files = &product["files"];
    assert!(files[0].is_string());
    let created = send(json!({"op":"create","name":"衣装","ids":[id]}));
    let set = &created["changedId"];
    let added = send(json!({"op":"setFolder","setId":set,"name":"春"}));
    let folder = &added["sets"][0]["folders"][0]["id"];
    send(json!({"op":"add","setId":set,"folderId":folder,"ids":[id]}));
    let write = |section: Value, expected: Value, choices: Value| {
        send(json!({"op":"setProductFiles","setId":set,"id":id,
            "folderId":section,"expectedFiles":expected,"files":choices}))
    };
    let names = json!([files[0]]);
    let saved = write(json!(""), json!([]), names.clone());
    let key = id.as_str().unwrap();
    assert_eq!(saved["sets"][0]["filesByProduct"][key], names);
    assert!(saved["sets"][0]["folders"][0]["filesByProduct"].is_null());
    let check = || send(json!({"op":"load"}))["sets"].clone();
    for invalid in [
        write(json!(""), json!([]), json!([])),
        write(json!("gone"), json!([]), names.clone()),
        write(json!(""), names.clone(), json!(["not-registered.zip"])),
        write(json!(""), names.clone(), json!(["../invalid.zip"])),
        write(json!(""), names.clone(), json!([files[0], files[0]])),
    ] {
        assert!(invalid["error"].is_string(), "{invalid}");
        assert_eq!(check(), saved["sets"]);
    }
    send(json!({"op":"add","setId":set,"folderId":"","ids":[id]}));
    assert_eq!(check(), saved["sets"]);
    write(folder.clone(), json!([]), names.clone());
    write(json!(""), names.clone(), json!([]));
    let after = check();
    assert!(after[0]["filesByProduct"].is_null());
    assert_eq!(after[0]["folders"][0]["filesByProduct"][key], names);
    send(json!({"op":"remove","setId":set,"folderId":"","ids":[id]}));
    send(json!({"op":"moveSetProduct","setId":set,"id":id,"folderId":folder}));
    assert_eq!(check()[0]["filesByProduct"][key], names);
}

#[test]
fn copy_set_product_preserves_section_file_order_and_rejects_stale_copies() {
    let dir = tempdir().unwrap();
    let db = dir.path().join("uno-review.sqlite");
    let send = |request| call(&db, request);
    let first = send(json!({"op":"load"}));
    let product = &first["items"][0];
    let id = product["id"].as_str().unwrap();
    let files = json!([product["files"][1], product["files"][0]]);
    let set = |state: &Value, key: &str| {
        state["sets"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == key)
            .unwrap()
            .clone()
    };
    let create = |name: &str, ids: Value| {
        let created = send(json!({"op":"create","name":name,"ids":ids}));
        let key = created["changedId"].as_str().unwrap();
        let state = send(json!({"op":"setFolder","setId":key,"name":"衣装"}));
        (key.to_owned(), set(&state, key)["folders"][0]["id"].clone())
    };
    let (source, from) = create("コピー元", json!([id]));
    let (target, to) = create("コピー先", json!(["sample-02", "sample-03"]));
    send(json!({"op":"add","setId":target,"folderId":to,"ids":["sample-04"]}));
    let saved = send(json!({"op":"setProductFiles","setId":source,"id":id,
        "folderId":"","files":files,"expectedFiles":[]}));
    let copy = json!({"op":"copySetProduct","setId":source,"folderId":"","id":id,
        "destinationId":target,"destinationFolderId":to,"expectedFiles":files});
    for fields in [
        json!({"setId":"gone"}),
        json!({"folderId":"gone"}),
        json!({"id":"sample-05","expectedFiles":[]}),
        json!({"folderId":from,"expectedFiles":[]}),
        json!({"destinationId":"gone"}),
        json!({"destinationId":source,"destinationFolderId":from}),
        json!({"destinationFolderId":"gone"}),
        json!({"expectedFiles":product["files"]}),
    ] {
        let mut invalid = copy.clone();
        invalid
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        let result = send(invalid);
        assert!(result["error"].is_string(), "{result}");
        assert_eq!(send(json!({"op":"load"}))["sets"], saved["sets"]);
    }

    // The same product in the source folder has no choices. Never merge
    // across sections or treat an occurrence in a sibling as a duplicate.
    let before = send(json!({"op":"add","setId":source,"folderId":from,"ids":[id]}));
    let copied = send(copy.clone());
    assert_eq!(copied["changedId"], target);
    assert!(copied["undoRevision"].is_null());
    let mut other = copy;
    other["folderId"] = from;
    other["expectedFiles"] = json!([]);
    assert!(send(other.clone())["error"].is_string());
    assert_eq!(send(json!({"op":"load"}))["sets"], copied["sets"]);
    other["destinationFolderId"] = json!("");
    for required in ["expectedFiles", "folderId", "destinationFolderId"] {
        let mut incomplete = other.clone();
        incomplete
            .as_object_mut()
            .unwrap()
            .remove(required)
            .unwrap();
        assert!(send(incomplete)["error"].is_string());
    }
    assert_eq!(send(json!({"op":"load"}))["sets"], copied["sets"]);
    let root = send(other);
    assert_eq!(root["changedId"], target);
    let after = send(json!({"op":"load"}));
    assert_eq!(set(&after, &source), set(&before, &source));
    let destination = set(&after, &target);
    assert_eq!(
        destination["rootIds"],
        json!(["sample-02", "sample-03", id])
    );
    assert!(destination["filesByProduct"].is_null());
    let folder = &destination["folders"][0];
    assert_eq!(folder["ids"], json!(["sample-04", id]));
    assert_eq!(folder["filesByProduct"][id], files);
}

#[test]
fn classification_is_atomic_within_kind_and_restores_the_original_locks() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("uno-review.sqlite");
    let send = |request| call(&path, request);
    let state = send(json!({"op":"load"}));
    let ids = json!(["sample-01", "sample-04"]);
    let moved = send(json!({"op":"classify","ids":ids,"genre":"髪型"}));
    for i in [0, 3] {
        assert_eq!(moved["items"][i]["genre"], "髪型");
        assert_eq!(moved["items"][i]["manual"], true);
    }
    assert_eq!(send(json!({"op":"load"})), moved);
    for invalid in [
        json!({"ids":[],"genre":"髪型"}),
        json!({"ids":["sample-01","absent"],"genre":"衣装"}),
        json!({"ids":["sample-01","world-01"],"genre":"ギミック"}),
        json!({"ids":ids,"genre":"ワールド本体"}),
        json!({"ids":ids,"genre":"未分類"}),
        json!({"ids":["world-01"],"genre":"衣装"}),
    ] {
        let mut request = invalid;
        request["op"] = json!("classify");
        assert!(send(request)["error"].is_string());
        assert_eq!(send(json!({"op":"load"})), moved);
    }
    assert_eq!(send(json!({"op":"classify","ids":ids,"genre":null})), state);
    let moved = send(json!({"op":"classify","ids":["world-01"],"genre":"Skybox"}));
    assert_eq!(moved["worlds"][0]["genre"], "Skybox");
    assert_eq!(send(json!({"op":"classify","ids":["world-01"]})), state);
}

#[test]
fn file_state_uses_registered_links_both_locks_and_non_superseded_downloads() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("uno-review.sqlite");
    let copy = dir.path().join("library-copy.sqlite");
    let db = Connection::open(&copy).unwrap();
    db.execute_batch(r#"CREATE TABLE products(booth_id,title,shop,genre,category,category_locked,genre_locked);
        CREATE TABLE product_exclusions(booth_id);
        CREATE TABLE avatars(id,display_name);
        CREATE TABLE product_avatars(avatar_id,product_id);
        CREATE TABLE product_files(booth_id,filename,local_path,downloadable_id,variation,size_bytes);
        CREATE TABLE local_files(linked_product_id,filename,is_dir,size);
        CREATE TABLE booth_account_files(booth_id,filename,downloadable_id,variation);
        CREATE TABLE asset_watch(booth_id,new_files,current_files);
        INSERT INTO products VALUES ('1','A','星','outfit','outfit',1,1),
            ('2','B','星','hair','hair',1,0),('3','C','星','hair','hair',0,0),
            ('4','D','月','hair','hair',0,0),('5','E','月','outfit','outfit',0,1),
            ('6','F','月','outfit','outfit',0,0),('7','G','月','world','world',0,0);
        INSERT INTO product_files VALUES ('1','a.zip','private-field','11','',5000000000),
            ('1','b.zip',NULL,'12','',0),('2','c.zip',NULL,'13','',NULL),
            ('3','d.zip',NULL,'14','',NULL),('4','e.zip',NULL,'15','',NULL),('5','f.zip',NULL,'16','',NULL),
            ('7','g.zip',NULL,'17','A',10),('7','g.zip','private-field','18','B',20),
            ('7','../private-field',NULL,'19','',30);
        INSERT INTO local_files VALUES('2','c.zip',0,123),('2','only-local.zip',0,456),
            ('2','C:\private-field\unsafe.zip',0,13),
            ('1','b.zip',1,0),('2','衣装',1,0),('2','衣装',1,0),('2','髪',1,0),
            ('6','春.zip',1,0),('6','../private-field',1,0),('6','C:\private-field',1,0),
            ('6','..',1,0),('6','',1,0),('7','ワールド',1,0),(NULL,'private-field',1,0);
        ALTER TABLE local_files ADD COLUMN path;
        UPDATE local_files SET path='C:\private-field\' || filename;
        INSERT INTO asset_watch VALUES('3','["14"]','["99"]'),('4','["37"]','["37"]'),('5','["f.zip"]',NULL);
        INSERT INTO booth_account_files VALUES ('4','e.zip','37','');"#).unwrap();
    drop(db);
    let before = std::fs::read(&copy).unwrap();
    let loaded = call(&path, json!({"op":"load"}));
    assert_eq!(loaded["purchases"], json!([]));
    assert_eq!(loaded["logs"], json!([]));
    let items = loaded["items"].as_array().unwrap();
    assert_eq!(items[0]["status"], "一部あり");
    assert_eq!(items[0]["manual"], true);
    assert_eq!(items[0]["saved"], true);
    assert_eq!(items[0]["missing"], true);
    assert_eq!(items[0]["folderNames"], json!(["b.zip"]));
    assert_eq!(
        items[0]["fileDetails"],
        json!([
            {"name":"a.zip","bytes":5000000000_i64,"status":"保存済み"},
            {"name":"b.zip","bytes":0,"status":"未取得"}
        ])
    );
    assert_eq!(items[1]["files"], json!(["c.zip", "only-local.zip"]));
    assert_eq!(items[1]["folderNames"], json!(["衣装", "髪"]));
    assert_eq!(loaded["worlds"][0]["folderNames"], json!(["ワールド"]));
    assert_eq!(
        items[1]["fileDetails"],
        json!([
            {"name":"c.zip","bytes":123,"status":"保存済み"},
            {"name":"only-local.zip","bytes":456,"status":"保存済み"}
        ])
    );
    assert_eq!(
        loaded["worlds"][0]["fileDetails"],
        json!([
            {"name":"g.zip","bytes":null,"status":"一部あり","sharedVariations":["A","B"]}
        ])
    );
    assert_eq!(items[1]["status"], "保存済み");
    assert_eq!(items[1]["manual"], false);
    assert_eq!(items[1]["missing"], false);
    assert_eq!(items[2]["status"], "未取得");
    assert_eq!(items[2]["updated"], false);
    assert_eq!(items[2]["missing"], false);
    assert_eq!(items[2]["fileDetails"][0]["superseded"], true);
    assert_eq!(items[2]["fileDetails"][0]["isNew"], true);
    for item in &items[3..=4] {
        assert_eq!(item["fileDetails"][0]["isNew"], true);
        assert!(item["fileDetails"][0].get("superseded").is_none());
        assert_eq!(item["status"], "更新あり");
        assert_eq!(item["updated"], true);
        assert_eq!(item["missing"], true);
        assert_eq!(item["manual"], false);
    }
    assert_eq!(items[5]["status"], "情報なし");
    assert_eq!(items[5]["folderNames"], json!(["春.zip"]));
    assert_eq!(items[5]["files"], json!([]));
    assert_eq!(items[5]["fileDetails"], json!([]));
    assert_eq!(items[5]["saved"], false);
    assert_eq!(items[5]["missing"], false);
    assert!(!loaded.to_string().contains("private-field"));
    call(&path, json!({"op":"classify","ids":["1"],"genre":"髪型"}));
    assert_eq!(
        call(&path, json!({"op":"classify","ids":["1"],"genre":null})),
        loaded
    );
    assert_eq!(std::fs::read(&copy).unwrap(), before);
}

#[test]
fn shared_editions_need_exact_distribution_links_and_distinct_labels() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("uno-review.sqlite");
    let copy = dir.path().join("library-copy.sqlite");
    let db = Connection::open(&copy).unwrap();
    db.execute_batch(
        r#"CREATE TABLE products(booth_id,title,shop,genre,category);
        CREATE TABLE product_exclusions(booth_id);
        CREATE TABLE avatars(id,display_name);
        CREATE TABLE product_avatars(avatar_id,product_id);
        CREATE TABLE product_files(booth_id,filename,variation,downloaded,local_path,size_bytes,downloadable_id);
        CREATE TABLE local_files(linked_product_id,filename,is_dir,path,size);
        CREATE TABLE asset_watch(booth_id,new_files,current_files);
        INSERT INTO products VALUES ('1','A','星','outfit','outfit');
        INSERT INTO product_files VALUES
            ('1','dress.zip','銀糸',0,NULL,22,'private-silver'),
            ('1','dress.zip','金糸',1,'private-gold-path',11,'private-gold'),
            ('1','orbit.zip','夜',1,'private-night-path',32,NULL),
            ('1','orbit.zip','昼',1,'private-day-path',31,NULL),
            ('1','same.zip','A',0,NULL,11,NULL), ('1','same.zip','A',0,NULL,12,NULL),
            ('1','empty.zip','',0,NULL,11,NULL), ('1','empty.zip','B',0,NULL,12,NULL),
            ('1','fold.zip','Ａ',0,NULL,11,NULL), ('1','fold.zip','a',0,NULL,12,NULL),
            ('1','trim.zip',' A ',0,NULL,11,NULL), ('1','trim.zip','B',0,NULL,12,NULL),
            ('1','control.zip',char(8238)||'a',0,NULL,11,NULL), ('1','control.zip','B',0,NULL,12,NULL),
            ('1','stale.zip','A',1,NULL,11,NULL), ('1','stale.zip','B',0,NULL,12,NULL),
            ('1','loose.zip','A',1,'private-file',11,NULL), ('1','loose.zip','B',0,NULL,12,NULL),
            ('1','link.zip','A',0,NULL,11,NULL), ('1','link.zip','B',0,NULL,12,NULL),
            ('1','both.zip','A',1,'private-both',11,NULL), ('1','both.zip','B',1,'PRIVATE-BOTH',12,NULL);
        INSERT INTO local_files VALUES
            ('1','dress.zip',0,'private-gold-path',11),
            ('1','dress.zip',1,'private-folder',0),
            ('1','loose.zip',0,'private-file',11), ('1','loose.zip',0,'private-extra',12),
            ('1','link.zip',0,'private-unknown',11);
        INSERT INTO asset_watch VALUES ('1','["private-gold"]','["private-gold"]');"#,
    )
    .unwrap();
    drop(db);
    let loaded = call(&path, json!({"op":"load"}));
    let files = loaded["items"][0]["fileDetails"].as_array().unwrap();
    assert_eq!(files.len(), 11);
    let file = |name: &str| files.iter().find(|f| f["name"] == name).unwrap();
    assert_eq!(
        file("dress.zip"),
        &json!({
            "name":"dress.zip","status":"保存済み","bytes":null,"isNew":true,
            "sharedVariations":["金糸","銀糸"],
            "sharedEditions":[
                {"variation":"金糸","status":"保存済み","bytes":11,"isNew":true},
                {"variation":"銀糸","status":"未取得","bytes":22,"superseded":true}
            ]
        })
    );
    assert_eq!(
        file("orbit.zip")["sharedEditions"],
        json!([
            {"variation":"夜","status":"保存済み","bytes":32},
            {"variation":"昼","status":"保存済み","bytes":31}
        ])
    );
    for f in files {
        if f["name"] != "dress.zip" && f["name"] != "orbit.zip" {
            assert!(f.get("sharedVariations").is_some());
            assert!(f.get("sharedEditions").is_none(), "{f}");
        }
    }
    assert!(!loaded.to_string().to_lowercase().contains("private-"));
    assert_eq!(call(&path, json!({"op":"load"})), loaded);
}

#[test]
fn file_details_fold_only_when_every_edition_is_missing_and_explicitly_superseded() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("uno-review.sqlite");
    let copy = dir.path().join("library-copy.sqlite");
    let db = Connection::open(&copy).unwrap();
    db.execute_batch(
        r#"CREATE TABLE products(booth_id,title,shop,genre,category);
        CREATE TABLE product_exclusions(booth_id);
        CREATE TABLE avatars(id,display_name);
        CREATE TABLE product_avatars(avatar_id,product_id);
        CREATE TABLE product_files(booth_id,filename,local_path,downloadable_id,variation);
        CREATE TABLE local_files(linked_product_id,filename,is_dir);
        CREATE TABLE booth_account_files(booth_id,filename,downloadable_id,variation);
        CREATE TABLE asset_watch(booth_id,new_files,current_files);
        INSERT INTO products VALUES ('1','A','星','outfit','outfit'),
            ('2','B','星','hair','hair'),('3','C','星','hair','hair');
        INSERT INTO product_files VALUES
            ('1','a.zip',NULL,NULL,' 青  版 '),
            ('1','b.zip',NULL,'21','赤'),('1','b.zip',NULL,'22','青'),
            ('1','c.zip',NULL,'31','赤'),('1','c.zip',NULL,'32','青'),
            ('1','d.zip',NULL,'41','赤'),('1','d.zip',NULL,'42','青'),
            ('1','e.zip',NULL,'51','赤'),('1','e.zip','private-field','52','青'),
            ('1','f.zip',NULL,'61','緑'),('1','g.zip',NULL,'71','緑'),
            ('1','h.zip',NULL,'81',''),('1','h.zip',NULL,'82','黄'),
            ('2','i.zip',NULL,'91','C:\private-field'),
            ('3','j.zip',NULL,'92','');
        INSERT INTO local_files VALUES ('1','f.zip',0);
        INSERT INTO booth_account_files VALUES ('1','b.zip','private-owner','青');
        INSERT INTO asset_watch VALUES
            ('1','["a.zip","private-owner","31"]','["a.zip","private-owner","31","81"]'),
            ('2','[]','[]'),('3','[]','malformed');"#,
    )
    .unwrap();
    drop(db);
    let loaded = call(&path, json!({"op":"load"}));
    let items = loaded["items"].as_array().unwrap();
    assert_eq!(items[0]["status"], "更新あり");
    assert_eq!(items[0]["saved"], true);
    assert_eq!(items[0]["missing"], true);
    assert_eq!(
        items[0]["fileDetails"],
        json!([
            {"name":"a.zip","bytes":null,"status":"未取得","isNew":true,"variation":"青 版"},
            {"name":"b.zip","bytes":null,"status":"未取得","isNew":true,"sharedVariations":["赤","青"]},
            {"name":"c.zip","bytes":null,"status":"未取得","isNew":true,"sharedVariations":["赤","青"]},
            {"name":"d.zip","bytes":null,"status":"未取得","superseded":true,"sharedVariations":["赤","青"]},
            {"name":"e.zip","bytes":null,"status":"一部あり","sharedVariations":["赤","青"]},
            {"name":"f.zip","bytes":null,"status":"保存済み","variation":"緑"},
            {"name":"g.zip","bytes":null,"status":"未取得","superseded":true,"variation":"緑"},
            {"name":"h.zip","bytes":null,"status":"未取得","sharedVariations":["","黄"]}
        ])
    );
    for item in &items[1..] {
        assert_eq!(item["missing"], true);
        assert!(item["fileDetails"][0].get("superseded").is_none());
    }
    assert!(!loaded.to_string().contains("private-"));
    assert_eq!(call(&path, json!({"op":"load"})), loaded);
}

#[test]
fn untyped_legacy_links_and_older_reviews_do_not_require_folder_names() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("uno-review.sqlite");
    let db = Connection::open(dir.path().join("library-copy.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TABLE products(booth_id,title,shop,genre,category);
         CREATE TABLE product_exclusions(booth_id);
         CREATE TABLE avatars(id,display_name);
         CREATE TABLE product_avatars(avatar_id,product_id);
         CREATE TABLE product_files(booth_id,filename,local_path);
         CREATE TABLE local_files(linked_product_id,filename);
         INSERT INTO products VALUES('1','春','空','outfit','outfit');
         INSERT INTO product_files VALUES('1','spring.zip','private-field');
         INSERT INTO local_files VALUES('1','private-field');",
    )
    .unwrap();
    drop(db);
    let load = || call(&path, json!({"op":"load"}));
    let old = load();
    assert_eq!(old["items"][0]["files"], json!(["spring.zip"]));
    assert_eq!(old["items"][0]["saved"], true);
    assert!(old["items"][0].get("folderNames").is_none());
    assert_eq!(load()["items"], old["items"]);
    let review = Connection::open(&path).unwrap();
    review
        .execute(
            r"UPDATE products SET item=json_set(item,'$.folderNames',
                json_array('春','春','../private-field','C:\private-field','..'))",
            [],
        )
        .unwrap();
    drop(review);
    let checked = load();
    assert_eq!(checked["items"][0]["folderNames"], json!(["春"]));
    assert_eq!(checked["items"][0]["files"], old["items"][0]["files"]);
    assert!(!checked.to_string().contains("private-field"));
}

#[test]
fn multi_target_sets_keep_folder_order_and_scoped_membership_after_reopening() {
    let dir = tempdir().unwrap();
    let db = dir.path().join("uno-review.sqlite");
    let send = |request| call(&db, request);
    send(json!({"op":"load"}));
    let targets = json!(["salt", "manuka"]);
    let created = send(json!({"op":"create","name":"水色","avatarIds":targets,
        "ids":["sample-01","sample-02","sample-03"]}));
    let id = created["changedId"].as_str().unwrap();
    assert_eq!(created["sets"][0]["avatarIds"], targets);
    let folder = send(json!({"op":"setFolder","setId":id,"name":"衣装"}));
    let key = &folder["sets"][0]["folders"][0]["id"];
    assert!(key.is_string());
    let put = send(json!({"op":"add","setId":id,"folderId":key,"ids":["sample-01","sample-01"]}));
    assert_eq!(put["sets"][0]["folders"][0]["ids"], json!(["sample-01"]));
    assert_eq!(
        put["sets"][0]["rootIds"],
        json!(["sample-01", "sample-02", "sample-03"])
    );
    for invalid in [
        json!({"op":"setFolder","setId":id,"folderId":key,"remove":true}),
        json!({"op":"add","setId":id,"folderId":"gone","ids":["sample-01"]}),
        json!({"op":"remove","setId":id,"folderId":key,"ids":["sample-01","sample-03"]}),
        json!({"op":"moveSetProduct","setId":id,"id":"sample-01","destinationId":key}),
        json!({"op":"moveSetProduct","setId":id,"id":"sample-02","destinationId":"gone"}),
        json!({"op":"moveSetProduct","setId":id,"id":"sample-02","index":99}),
        json!({"op":"rename","setId":id,"name":"別名","avatarIds":["salt","gone"]}),
    ] {
        let result = send(invalid);
        assert!(result["error"].is_string(), "{result}");
        assert_eq!(send(json!({"op":"load"}))["sets"], put["sets"]);
    }
    let moved =
        send(json!({"op":"moveSetProduct","setId":id,"id":"sample-02","destinationId":key}));
    assert_eq!(
        moved["sets"][0]["rootIds"],
        json!(["sample-01", "sample-03"])
    );
    let sorted = send(
        json!({"op":"moveSetProduct","setId":id,"id":"sample-01","folderId":key,"destinationId":key,"index":1}),
    );
    assert_eq!(
        sorted["sets"][0]["folders"][0]["ids"],
        json!(["sample-02", "sample-01"])
    );
    let removed = send(json!({"op":"remove","setId":id,"ids":["sample-01"],"folderId":""}));
    assert_eq!(removed["sets"][0]["rootIds"], json!(["sample-03"]));
    assert_eq!(
        removed["sets"][0]["ids"],
        json!(["sample-03", "sample-02", "sample-01"])
    );
    let renamed = send(json!({"op":"setFolder","setId":id,"folderId":key,"name":"海"}));
    assert_eq!(renamed["sets"][0]["folders"][0]["name"], "海");
    let generic = send(json!({"op":"rename","setId":id,"name":"海","avatarIds":[]}));
    assert!(generic["sets"][0]["avatarIds"].is_null());
    let again = send(json!({"op":"rename","setId":id,"name":"海","avatarIds":targets}));
    assert_eq!(again["sets"][0]["avatarIds"], targets);
    assert_eq!(again["sets"], send(json!({"op":"load"}))["sets"]);
    send(json!({"op":"remove","setId":id,"folderId":key,"ids":["sample-01","sample-02"]}));
    let deleted = send(json!({"op":"setFolder","setId":id,"folderId":key,"remove":true}));
    assert!(deleted["sets"][0]["folders"].is_null());
    assert_eq!(deleted["sets"][0]["ids"], json!(["sample-03"]));
}

#[test]
fn rename_copy_remove_and_delete_do_not_mutate_the_original_products() {
    let dir = tempdir().unwrap();
    let db = dir.path().join("uno-review.sqlite");
    let send = |request| call(&db, request);
    let original = send(json!({"op":"load"}));
    let created = send(
        json!({"op":"create","name":"衣装候補","avatarId":"salt","ids":["sample-01","sample-02","world-01"]}),
    );
    let id = created["changedId"].as_str().unwrap();
    let pinned = send(json!({"op":"pin","setId":id}));
    assert!(send(json!({"op":"rename","setId":id,"name":"あ".repeat(121)}))["error"].is_string());
    assert_eq!(send(json!({"op":"load"}))["sets"], pinned["sets"]);
    let named = send(json!({"op":"rename","setId":id,"name":"  空色  "}));
    assert_eq!(named["sets"][0]["name"], "空色");
    assert_eq!(named["sets"][0]["avatarIds"], json!(["salt"]));
    let copied = send(json!({"op":"duplicate","setId":id}));
    let new_id = copied["changedId"].as_str().unwrap();
    assert_ne!(id, new_id);
    let fields = |result: &Value| {
        result["sets"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == new_id)
            .unwrap()
            .clone()
    };
    assert_eq!(fields(&copied)["pinned"], false);
    assert_eq!(fields(&copied)["name"], "空色 のコピー");
    assert_eq!(fields(&copied)["avatarIds"], json!(["salt"]));
    assert!(
        send(json!({"op":"remove","setId":new_id,"ids":["sample-01","missing"]}))["error"]
            .is_string()
    );
    assert_eq!(send(json!({"op":"load"}))["sets"], copied["sets"]);
    let removed = send(json!({"op":"remove","setId":new_id,"ids":["sample-01","sample-02"]}));
    assert_eq!(fields(&removed)["ids"], json!(["world-01"]));
    let deleted = send(json!({"op":"delete","setId":new_id}));
    assert_eq!(deleted["changedId"], new_id);
    assert_eq!(deleted["sets"], named["sets"]);
    assert_eq!(deleted["items"], original["items"]);
    assert_eq!(deleted["worlds"], original["worlds"]);
    assert!(send(json!({"op":"delete","setId":new_id}))["error"].is_string());
}

#[test]
fn thumbnails_use_only_eligible_ids_and_checked_files_beside_the_copy() {
    use std::fs;
    let dir = tempdir().unwrap();
    let path = dir.path().join("uno-review.sqlite");
    let copy = dir.path().join("library-copy.sqlite");
    let db = Connection::open(&copy).unwrap();
    db.execute_batch(
        r"CREATE TABLE products(booth_id,title,shop,genre,category,is_adult,thumbnail_path);
        CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);
        INSERT INTO settings VALUES('show_adult_images','1');
        CREATE TABLE product_exclusions(booth_id);
        CREATE TABLE avatars(id,display_name);
        CREATE TABLE product_avatars(avatar_id,product_id);
        CREATE TABLE product_files(booth_id,filename,local_path);
        CREATE TABLE local_files(linked_product_id,filename,is_dir);
        INSERT INTO products VALUES
            ('10','衣装','青空','outfit','outfit',0,'C:\private-field\unrelated.jpg'),
            ('11','世界','空','world','world',0,'../../private-field'),
            ('12','非表示','空','hair','hair',1,'12.gif'),
            ('13','未判定','空','hair','hair',NULL,'13.gif'),
            ('14','画像以外','空','hair','hair',0,'14.png'),
            ('15','ハードリンク','空','hair','hair',0,'15.gif'),
            ('16','シンボリックリンク','空','hair','hair',0,'16.gif'),
            ('17','画像なし','空','hair','hair',0,'../outside.gif'),
            ('18','容量超過','空','hair','hair',0,'18.gif'),
            ('19','本体A','空','avatar','avatar',0,'../outside.gif'),
            ('20','本体B','空','avatar','avatar',0,'C:\private-field\original.png'),
            ('21','非表示本体','空','avatar','avatar',1,'21.gif'),
            ('22','未判定本体','空','avatar','avatar',NULL,'22.gif'),
            ('23','除外済み本体','空','avatar','avatar',0,'23.gif'),
            ('24','未接続','空','avatar','avatar',0,'24.gif'),
            ('25','リンク本体','空','avatar','avatar',0,'25.gif');
         INSERT INTO avatars VALUES ('a','A'),('b','B'),('c','C');
         INSERT INTO product_avatars VALUES ('a','19'),('a','20'),('b','10'),('b','21'),
            ('b','22'),('b','23'),('b','25'),('c','20');
         INSERT INTO product_exclusions VALUES ('23');",
    )
    .unwrap();
    drop(db);
    let thumbs = dir.path().join("thumbs");
    fs::create_dir(&thumbs).unwrap();
    let image =
        b"GIF89a\x01\0\x01\0\x80\0\0\0\0\0\xff\xff\xff,\0\0\0\0\x01\0\x01\0\0\x02\x02D\x01\0;";
    for id in ["10", "11", "12", "13", "18", "20", "21", "22", "23", "24"] {
        fs::write(thumbs.join(format!("{id}.gif")), image).unwrap();
    }
    fs::File::options()
        .write(true)
        .open(thumbs.join("18.gif"))
        .unwrap()
        .set_len(4_000_001)
        .unwrap();
    fs::write(thumbs.join("14.png"), b"<svg>not a PNG image</svg>").unwrap();
    let outside = dir.path().join("outside.gif");
    fs::write(&outside, image).unwrap();
    fs::hard_link(&outside, thumbs.join("15.gif")).unwrap();
    fs::hard_link(&outside, thumbs.join("25.gif")).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, thumbs.join("16.gif")).unwrap();
    #[cfg(windows)]
    let _ = std::os::windows::fs::symlink_file(&outside, thumbs.join("16.gif"));
    let load = || call(&path, json!({"op":"load"}));
    let result = load();
    assert_eq!(result["showAdultImages"], false);
    assert!(!result.to_string().contains("private-field"));
    for item in result["items"].as_array().unwrap() {
        assert_eq!(item["isAdult"], item["id"] == "12");
        if item["id"] == "10" {
            assert_eq!(item["thumbnail"], json!(thumbs.join("10.gif")));
        } else {
            assert!(item.get("thumbnail").is_none(), "{item}");
        }
    }
    assert_eq!(
        result["worlds"][0]["thumbnail"],
        json!(thumbs.join("11.gif"))
    );
    assert_eq!(
        result["avatars"][0]["thumbnail"],
        json!(thumbs.join("20.gif"))
    );
    assert!(result["avatars"][1].get("thumbnail").is_none());
    assert_eq!(
        result["avatars"][2]["thumbnail"],
        json!(thumbs.join("20.gif"))
    );
    let snapshot: String = Connection::open(&path)
        .unwrap()
        .query_row(
            "SELECT value FROM settings WHERE key='uno.catalog.v2'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(!snapshot.contains("private-field") && !snapshot.contains(".gif"));
    fs::write(thumbs.join("19.gif"), image).unwrap();
    assert_eq!(
        load()["avatars"][0]["thumbnail"],
        json!(thumbs.join("19.gif"))
    );
    fs::rename(&thumbs, dir.path().join("moved")).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(dir.path().join("moved"), &thumbs).unwrap();
    #[cfg(windows)]
    let _ = std::os::windows::fs::symlink_dir(dir.path().join("moved"), &thumbs);
    assert!(!load().to_string().contains("\"thumbnail\":"));
}

#[test]
fn live_product_badges_are_independent_of_the_exact_adult_image_opt_in() {
    use libmanor_core::{SetHistory, live};
    use std::{fs, sync::Mutex};
    let root = tempdir().unwrap();
    let thumbs = root.path().join("thumbs");
    fs::create_dir(&thumbs).unwrap();
    let image =
        b"GIF89a\x01\0\x01\0\x80\0\0\0\0\0\xff\xff\xff,\0\0\0\0\x01\0\x01\0\0\x02\x02D\x01\0;";
    for id in 10..=16 {
        fs::write(thumbs.join(format!("{id}.gif")), image).unwrap();
    }
    fs::write(thumbs.join("17.gif"), b"not an image file").unwrap();
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE products(booth_id,title,shop,genre,category,is_adult,is_free,unpublished);
         CREATE TABLE product_exclusions(booth_id);
         CREATE TABLE avatars(id,display_name);
         CREATE TABLE product_avatars(avatar_id,product_id);
         CREATE TABLE product_files(booth_id,filename,local_path);
         CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);
         INSERT INTO products VALUES
            ('10','A','店','hair','hair',0,1,1),
            ('11','B','店','hair','hair',1,1,0),
            ('12','C','店','hair','hair',NULL,NULL,NULL),
            ('13','D','店','hair','hair',2,0,0),
            ('14','除外','店','hair','hair',1,0,0),
            ('15','本体','店','avatar','avatar',1,0,0),
            ('16','世界','店','world','world',1,0,1),
            ('17','E','店','hair','hair',1,0,0);
         INSERT INTO avatars VALUES('a','本体');
         INSERT INTO product_avatars VALUES('a','15');
         INSERT INTO product_exclusions VALUES('14');
         ALTER TABLE products ADD COLUMN thumbnail_url;
         ALTER TABLE products ADD COLUMN thumbnail_path;
         UPDATE products SET thumbnail_url='https://example.invalid/private-field',
            thumbnail_path='C:/private-field/original.gif';",
    )
    .unwrap();
    let db = Mutex::new(db);
    let history = SetHistory::default();
    let request = |input| live(db.lock().unwrap(), root.path(), input, &history).unwrap();
    let created = request(json!({"op":"create","name":"セット","ids":["11","16"]}));
    assert_eq!(created["showAdultImages"], false);
    assert_eq!(created["sets"][0]["ids"], json!(["11", "16"]));
    assert!(created["items"][1].get("thumbnail").is_none());
    for setting in ["true", " 1", "1", "0"] {
        db.lock()
            .unwrap()
            .execute(
                "INSERT OR REPLACE INTO settings VALUES('show_adult_images',?1)",
                [setting],
            )
            .unwrap();
        let enabled = setting == "1";
        let data = request(json!({"op":"load","showAdultImages":!enabled}));
        assert_eq!(data["showAdultImages"], enabled);
        assert_eq!(data["sets"], created["sets"]);
        assert!(!data.to_string().contains("private-field"));
        let items = data["items"].as_array().unwrap();
        assert_eq!(items.len(), 5);
        assert_eq!(items[0]["thumbnail"], json!(thumbs.join("10.gif")));
        assert_eq!(items[0]["isAdult"], false);
        assert_eq!(items[0]["isFree"], true);
        assert_eq!(items[0]["unpublished"], true);
        assert_eq!(items[1]["isAdult"], true);
        assert_eq!(items[1]["isFree"], true);
        assert_eq!(items[1]["unpublished"], false);
        assert_eq!(items[1].get("thumbnail").is_some(), enabled);
        for item in &items[2..] {
            assert!(item.get("thumbnail").is_none());
        }
        let world = &data["worlds"][0];
        assert_eq!(world["isAdult"], true);
        assert_eq!(world["isFree"], false);
        assert_eq!(world["unpublished"], true);
        assert_eq!(world.get("thumbnail").is_some(), enabled);
        assert!(data["avatars"][0].get("thumbnail").is_none());
    }
    db.lock()
        .unwrap()
        .execute_batch(
            "UPDATE settings SET value='1' WHERE key='show_adult_images';
             ALTER TABLE products DROP COLUMN is_adult;",
        )
        .unwrap();
    let legacy = request(json!({"op":"load"}));
    assert_eq!(legacy["showAdultImages"], true);
    assert_eq!(legacy["items"][0]["isFree"], true);
    assert!(!legacy.to_string().contains("\"thumbnail\":"));
}

#[test]
fn asset_and_world_cards_limit_descriptions_and_list_owned_variations_first() {
    use libmanor_core::{SetHistory, live};
    use std::sync::Mutex;
    let root = tempdir().unwrap();
    let db = Connection::open(root.path().join("library-copy.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TABLE products(booth_id,title,shop,genre,category,is_adult,description_snippet);
         CREATE TABLE product_exclusions(booth_id);
         CREATE TABLE avatars(id,display_name);
         CREATE TABLE product_avatars(avatar_id,product_id);
         CREATE TABLE product_files(booth_id,filename,local_path);
         CREATE TABLE product_variations(booth_id,name,owned,private_account);
         CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);
         INSERT INTO settings VALUES('show_adult_images','1');
         INSERT INTO products VALUES
             ('10','A','店','world','world',0,''),
             ('11','B','店','world','world',1,'private-field'),
             ('12','C','店','world','world',NULL,'private-field'),
             ('13','D','店','world','world',1,'公開終了（取得できず）'),
             ('14','E','店','world','world',0,'private-field'),
             ('15','F','店','hair','hair',0,''),
             ('16','G','店','hair','hair',1,'private-field'),
             ('17','H','店','hair','hair',NULL,'private-field'),
             ('18','I','店','hair','hair',1,'公開終了（取得できず）'),
             ('19','J','店','hair','hair',0,'private-field'),
             ('20','K','店',NULL,'avatar',0,'private-field'),
             ('21','L','店',NULL,NULL,0,'分類待ち'),
             ('22','M','店','hair','hair',2,'private-field');
         INSERT INTO product_exclusions VALUES('14'),('19');
         INSERT INTO product_variations VALUES
             ('10','A',0,'private-field'),('10','C',1,'private-field'),
             ('10','B',2,'private-field'),('14','private-field',1,NULL),
             ('15','通常',0,'private-field'),('15','夏',1,'private-field'),
             ('15','../private-field',1,NULL),('15','',1,NULL),
             ('19','private-field',1,NULL),('20','private-field',1,NULL),
             ('21','各色セット',1,NULL);
         INSERT INTO product_files VALUES('10','A.zip','private-field');",
    )
    .unwrap();
    let excerpt = "星🌙".repeat(250);
    db.execute(
        "UPDATE products SET description_snippet=?1 WHERE booth_id IN ('10','15')",
        [format!("{excerpt}private-field")],
    )
    .unwrap();
    let db = Mutex::new(db);
    let load = || {
        live(
            db.lock().unwrap(),
            root.path(),
            json!({"op":"load"}),
            &SetHistory::default(),
        )
        .unwrap()
    };
    let check = |data: &Value| {
        assert!(!data.to_string().contains("private-field"));
        let worlds = data["worlds"].as_array().unwrap();
        assert_eq!(worlds.len(), 4);
        assert_eq!(worlds[0]["descriptionSnippet"], excerpt);
        assert_eq!(
            worlds[0]["variations"],
            json!([{"name":"B","owned":true},{"name":"C","owned":true},{"name":"A","owned":false}])
        );
        assert!(worlds[1].get("descriptionSnippet").is_none());
        assert!(worlds[2].get("descriptionSnippet").is_none());
        assert_eq!(worlds[3]["descriptionSnippet"], "公開終了（取得できず）");
        let assets = data["items"].as_array().unwrap();
        assert_eq!(assets.len(), 6);
        assert_eq!(assets[0]["descriptionSnippet"], excerpt);
        assert_eq!(
            assets[0]["variations"],
            json!([{"name":"夏","owned":true},{"name":"通常","owned":false}])
        );
        for index in [1, 2, 5] {
            assert!(assets[index].get("descriptionSnippet").is_none());
        }
        assert_eq!(assets[3]["descriptionSnippet"], "公開終了（取得できず）");
        assert_eq!(assets[4]["descriptionSnippet"], "分類待ち");
        assert_eq!(
            assets[4]["variations"],
            json!([{"name":"各色セット","owned":true}])
        );
    };
    check(&load());
    db.lock()
        .unwrap()
        .execute("UPDATE settings SET value='0'", [])
        .unwrap();
    check(&load());
    let snapshot = root.path().join("uno-review.sqlite");
    check(&call(&snapshot, json!({"op":"load"})));
    check(&call(&snapshot, json!({"op":"load"})));
    let review = Connection::open(&snapshot).unwrap();
    assert_eq!(
        review
            .query_row(
                "SELECT count(*) FROM products WHERE item LIKE '%private-field%'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
    review
        .execute_batch(
            "UPDATE products SET item=json_remove(item,'$.isAdult') WHERE booth_id='15';
         INSERT INTO product_exclusions VALUES('21');",
        )
        .unwrap();
    let old_review = call(&snapshot, json!({"op":"load"}));
    assert_eq!(old_review["items"].as_array().unwrap().len(), 5);
    assert!(old_review["items"][0].get("descriptionSnippet").is_none());
    assert!(!old_review.to_string().contains("分類待ち"));

    db.lock()
        .unwrap()
        .execute_batch(
            "ALTER TABLE products DROP COLUMN is_adult;
         ALTER TABLE product_variations DROP COLUMN owned;",
        )
        .unwrap();
    let legacy = load();
    assert!(!legacy.to_string().contains("private-field"));
    for kind in ["items", "worlds"] {
        assert!(legacy[kind][0].get("descriptionSnippet").is_none());
        assert!(legacy[kind][0].get("variations").is_none());
        assert_eq!(
            legacy[kind][3]["descriptionSnippet"],
            "公開終了（取得できず）"
        );
    }
}

#[test]
fn selections_are_atomic_and_pin_survives_reopening() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("試着").join("uno-review.sqlite");
    let load = || call(&path, json!({"op":"load"}));
    let result = load();
    assert!(
        call(
            &path,
            json!({"op":"create","name":"候補","avatarId":"missing","ids":["sample-01"]})
        )["error"]
            .is_string()
    );
    assert_eq!(result["items"].as_array().unwrap().len(), 12);
    assert_eq!(result["sample"], true);
    assert_eq!(result["avatars"][0]["name"], "ソルト");
    assert_eq!(result["worlds"][0]["title"], "ChillWorld");
    assert_eq!(result["projects"].as_array().unwrap().len(), 4);
    assert_eq!(result["projects"][0]["kind"], "avatar");
    assert_eq!(result["projects"][3]["kind"], "world");
    assert!(result["projects"][3]["modified"].as_i64().unwrap() > 0);
    assert_eq!(
        result["projects"][2]["avatarIds"],
        json!(["salt", "manuka"])
    );
    assert_eq!(result["purchases"].as_array().unwrap().len(), 4);
    assert_eq!(result["logs"].as_array().unwrap().len(), 4);
    let first =
        json!({"op":"create","ids":["sample-01","sample-02","sample-01"],"name":"  空色の装い  "});
    let made = call(&path, first);
    let id = made["changedId"].as_str().unwrap();
    let created = made["sets"][0]["created"].as_i64().unwrap();
    assert!(created > 0);
    assert_eq!(
        made["sets"][0],
        json!({"id":id,"name":"空色の装い","ids":["sample-01","sample-02"],"created":created,"updated":created,"pinned":false})
    );
    let add = |ids: Value| call(&path, json!({"op":"add","ids":ids,"setId":id}));
    assert!(add(json!(["sample-03", "absent"]))["error"].is_string());
    assert_eq!(load()["sets"], made["sets"]);
    assert!(call(&path, json!({"op":"create","name":"不正","ids":[]}))["error"].is_string());
    let key = format!("asset-set.v1:{id}");
    {
        let db = Connection::open(&path).unwrap();
        db.execute("UPDATE settings SET value=json_set(value,'$.entries[0].files',json_array('blue.zip')) WHERE key=?1",[&key]).unwrap();
    }
    let updated = add(json!(["sample-02", "sample-03", "sample-01"]));
    assert_eq!(
        updated["sets"][0]["ids"],
        json!(["sample-01", "sample-02", "sample-03"])
    );
    call(&path, json!({"op":"pin","setId":id}));
    let reloaded = load();
    assert_eq!(reloaded["sets"][0]["pinned"], true);
    assert_eq!(reloaded["sets"][0]["created"], created);
    assert_eq!(reloaded["sets"].as_array().unwrap().len(), 1);
    let db = Connection::open(&path).unwrap();
    let file: String = db
        .query_row(
            "SELECT json_extract(value,'$.entries[0].files[0]') FROM settings WHERE key=?1",
            [key],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(file, "blue.zip");
}

#[test]
fn reject_unrelated_databases_and_null_requests() {
    let dir = tempdir().unwrap();
    for name in ["library.sqlite", "app.libmanor.desktop/uno-review.sqlite"] {
        let path = dir.path().join(name);
        assert!(call(&path, json!({"op":"load"}))["error"].is_string());
        assert!(!path.exists());
    }
    let path = dir.path().join("uno-review.sqlite");
    Connection::open(&path)
        .unwrap()
        .execute("CREATE TABLE unrelated(id INTEGER)", [])
        .unwrap();
    let before = std::fs::read(&path).unwrap();
    assert!(call(&path, json!({"op":"load"}))["error"].is_string());
    assert_eq!(std::fs::read(&path).unwrap(), before);
    unsafe {
        let ptr = lm_request(std::ptr::null());
        assert!(
            serde_json::from_slice::<Value>(CStr::from_ptr(ptr).to_bytes()).unwrap()["error"]
                .is_string()
        );
        lm_free(ptr);
        lm_free(std::ptr::null_mut());
    }
}

#[test]
fn import_copy_only_on_first_load_without_sharing_secrets_or_writing_back() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("uno-review.sqlite");
    let copy = dir.path().join("library-copy.sqlite");
    let db = Connection::open(&copy).unwrap();
    db.execute_batch("CREATE TABLE products(booth_id,title,shop,genre,category);
        CREATE TABLE product_exclusions(booth_id);
        CREATE TABLE avatars(id,display_name);
        CREATE TABLE product_avatars(avatar_id,product_id);
        CREATE TABLE product_files(booth_id,filename,local_path);
        CREATE TABLE local_files(linked_product_id,filename,is_dir);
        CREATE TABLE settings(key,value);
        INSERT INTO settings VALUES('extension_key','private-field');
        INSERT INTO products VALUES('1','春','青空','outfit','outfit'),('2','本体','青空',null,'avatar'),('3','除外','青空','hair','hair');
        INSERT INTO product_exclusions VALUES('3');
        INSERT INTO avatars VALUES('lime','ライム');
        INSERT INTO product_avatars VALUES('lime','1');
        INSERT INTO product_files VALUES('1','春.zip','private-field');
        INSERT INTO local_files VALUES('1','春.zip',0);").unwrap();
    drop(db);
    let before = std::fs::read(&copy).unwrap();
    let result = call(&path, json!({"op":"load"}));
    assert_eq!(
        result["items"],
        json!([{"id":"1","title":"春","genre":"衣装","shop":"青空","avatars":["ライム"],"files":["春.zip"],
            "isAdult":false,"isFree":false,"unpublished":false,
            "fileDetails":[{"name":"春.zip","bytes":null,"status":"保存済み"}],
            "saved":true,"manual":false,"missing":false,"updated":false,"status":"保存済み"}])
    );
    assert!(!result.to_string().contains("private-field"));
    assert!(call(&path, json!({"op":"create","name":"春","ids":["1"]}))["changedId"].is_string());
    assert_eq!(std::fs::read(&copy).unwrap(), before);
    std::fs::rename(copy, dir.path().join("old.sqlite")).unwrap();
    assert_eq!(call(&path, json!({"op":"load"}))["items"], result["items"]);
}

#[test]
fn projection_reads_active_bodies_worlds_and_local_project_links_and_keeps_sets_editable() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("uno-review.sqlite");
    let copy = dir.path().join("library-copy.sqlite");
    let db = Connection::open(&copy).unwrap();
    db.execute_batch(
        r"CREATE TABLE products(booth_id,title,shop,genre,category);
        CREATE TABLE product_exclusions(booth_id);
        CREATE TABLE avatars(id,display_name,base_body,owned);
        CREATE TABLE base_bodies(id,display_name);
        CREATE TABLE product_avatars(avatar_id,product_id);
        CREATE TABLE product_files(booth_id,filename,local_path);
        CREATE TABLE local_files(linked_product_id,filename,is_dir);
        CREATE TABLE unity_projects(id,path,manual,hidden);
        CREATE TABLE unity_project_avatars(project_id,avatar_id);
        CREATE TABLE settings(key,value);
        INSERT INTO products VALUES
           ('10','衣装A','青空','outfit','outfit'),('11','世界B','空','world','world'),
           ('12','窓','空','furniture_props','world'),('13','椅子','空','furniture_props','world'),
           ('14','本体A','空',NULL,'avatar'),('15','本体B','空',NULL,'avatar');
        INSERT INTO product_exclusions VALUES ('13'),('15');
        INSERT INTO avatars VALUES ('lime','ライム','komado',1),('plum','プラム','komado',1);
        INSERT INTO base_bodies VALUES ('komado','あまとうさぎ共通素体');
        INSERT INTO product_avatars VALUES ('lime','14'),('plum','15'),('lime','10');
        INSERT INTO product_files VALUES ('10','C:\private-field\file.zip','private-field');
        INSERT INTO unity_projects VALUES ('cafe','C:\private-field\春の服\',1,0),
           ('moon','/private-field/夏の服',0,0),('hidden','C:\private-field\秋の服',1,1);
        INSERT INTO unity_project_avatars VALUES ('cafe','lime'),('moon','plum');
        INSERT INTO settings VALUES ('asset-set.v1:broken','bad-document');",
    )
    .unwrap();
    let doc = json!({
        "id":"a","name":"私のセット","avatarIds":["lime"],"pinned":true,"coverPath":"private-field",
        "created":100,"updated":101,"entries":[{"boothId":"10","files":["blue.zip"]}],
        "folders":[{"id":"folder","name":"室内","parentId":"broken",
            "entries":[{"boothId":"11","files":[]}],"base":[]}],
        "unknown":"private-field"
    });
    db.execute(
        "INSERT INTO settings VALUES ('asset-set.v1:a',?1)",
        [doc.to_string()],
    )
    .unwrap();
    db.execute(
        "INSERT INTO settings VALUES ('sidebar_avatars',?1)",
        [json!(["plum", "lime", "lime", "unknown"]).to_string()],
    )
    .unwrap();
    for (key, value) in [
        ("ui_rail_width", "500"),
        ("ui_rail_collapsed", "1"),
        ("ui_genre_width", "invalid"),
        ("ui_genre_collapsed", "0"),
        ("ui_projects_view", " CARD "),
        ("preview_pane", "1"),
        ("preview_pane_width", "99"),
        ("avatar_hero", "off"),
        (
            "right_panel_tabs",
            r#"{"tabs":["files","private-url","sets","files"],"active":3}"#,
        ),
    ] {
        db.execute("INSERT INTO settings VALUES (?1,?2)", [key, value])
            .unwrap();
    }
    drop(db);
    let before = std::fs::read(&copy).unwrap();
    let response = call(&path, json!({"op":"load"}));
    assert_eq!(response["sample"], false, "{response}");
    assert_eq!(response["items"].as_array().unwrap().len(), 1);
    assert_eq!(response["worlds"].as_array().unwrap().len(), 2);
    assert_eq!(response["sidebarAvatars"], json!(["lime"]));
    assert_eq!(
        response["initialLayout"],
        json!({
            "sidebar":360, "railClosed":true, "genres":null, "genreClosed":false,
            "projectCards":true, "panelOpen":true, "panelWidth":240, "avatarHero":"off",
            "panel":{"tabs":["files","sets"], "active":0}
        })
    );
    assert_eq!(
        response["avatars"],
        json!([
            {"id":"lime","name":"ライム","body":"あまとうさぎ共通素体","owned":true},
            {"id":"plum","name":"プラム","body":"あまとうさぎ共通素体","owned":false}
        ])
    );
    assert_eq!(
        response["projects"],
        json!([
            {"id":"cafe","name":"春の服","avatarIds":["lime"],"manual":true,"kind":"unknown","modified":0},
            {"id":"moon","name":"夏の服","avatarIds":["plum"],"manual":false,"kind":"unknown","modified":0}
        ])
    );
    assert_eq!(
        response["sets"],
        json!([{
            "id":"a","name":"私のセット","avatarIds":["lime"],"created":100,"updated":101,"pinned":true,"ids":["10","11"],
            "filesByProduct":{"10":["blue.zip"]},
            "rootIds":["10"],"folders":[{"id":"folder","name":"室内","ids":["11"],
                "removalRevision":"893bf9d3ec6a275ef7c4b250a0d770056b18c6be422c329e0d955dc5711bd43d"}]
        }])
    );
    assert!(!response.to_string().contains("private-field"));
    let add = call(&path, json!({"op":"add","setId":"a","ids":["11","12"]}));
    assert_eq!(add["sets"][0]["filesByProduct"]["10"], json!(["blue.zip"]));
    assert_eq!(add["sets"][0]["ids"], json!(["10", "12", "11"]));
    let pin = call(&path, json!({"op":"pin","setId":"a"}));
    assert_eq!(pin["sets"][0]["pinned"], false);
    assert_eq!(pin["sets"][0]["created"], 100);
    assert_eq!(pin["sets"][0]["avatarIds"], json!(["lime"]));
    let made = call(&path, json!({"op":"create","name":"世界B","ids":["11"]}));
    assert!(made["changedId"].is_string());
    let local = Connection::open(&path).unwrap();
    let document: String = local
        .query_row(
            "SELECT value FROM settings WHERE key='asset-set.v1:a'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(!document.contains("private-field"));
    let persisted: Value = serde_json::from_str(&document).unwrap();
    assert_eq!(persisted["folders"][0]["name"], "室内");
    assert_eq!(persisted["entries"][0]["files"], json!(["blue.zip"]));
    assert_eq!(persisted["folders"][0]["parentDeleted"], true);
    let removed = call(&path, json!({"op":"remove","setId":"a","ids":["11","12"]}));
    assert_eq!(
        removed["sets"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == "a")
            .unwrap()["ids"],
        json!(["10"])
    );
    let document: String = local
        .query_row(
            "SELECT value FROM settings WHERE key='asset-set.v1:a'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let persisted: Value = serde_json::from_str(&document).unwrap();
    assert_eq!(persisted["folders"][0]["entries"], json!([]));
    assert_eq!(persisted["folders"][0]["name"], "室内");
    assert_eq!(persisted["entries"][0]["files"], json!(["blue.zip"]));
    assert_eq!(std::fs::read(copy).unwrap(), before);
}

#[test]
fn upgrading_a_sample_keeps_user_changes_and_allows_new_world_entries() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("uno-review.sqlite");
    call(&path, json!({"op":"load"}));
    let made = call(
        &path,
        json!({"op":"create","name":"お気に入り","ids":["sample-01"],"avatarId":"salt"}),
    );
    assert_eq!(made["sets"][0]["avatarIds"], json!(["salt"]));
    let db = Connection::open(&path).unwrap();
    db.execute_batch(
        "DELETE FROM products WHERE booth_id LIKE 'world-%';
        UPDATE products SET item=json_remove(item,'$.isAdult','$.isFree','$.unpublished');
        INSERT INTO settings VALUES('show_adult_images','1');
        DELETE FROM settings WHERE key='uno.catalog.v2';",
    )
    .unwrap();
    drop(db);
    let after = call(&path, json!({"op":"load"}));
    assert_eq!(after["sets"], made["sets"]);
    assert_eq!(after["sample"], true);
    assert_eq!(after["showAdultImages"], false);
    assert_eq!(after["items"].as_array().unwrap().len(), 12);
    assert_eq!(after["worlds"].as_array().unwrap().len(), 4);
    for item in after["items"]
        .as_array()
        .unwrap()
        .iter()
        .chain(after["worlds"].as_array().unwrap())
    {
        let details = item["fileDetails"].as_array().unwrap();
        assert_eq!(item["isAdult"], false);
        assert_eq!(item["isFree"], false);
        assert_eq!(item["unpublished"], false);
        assert!(item.get("thumbnail").is_none());
        assert_eq!(details.len(), item["files"].as_array().unwrap().len());
        assert_eq!(
            item["saved"],
            details.iter().any(|d| d["status"] == "保存済み")
        );
        assert_eq!(
            item["missing"],
            details.iter().any(|d| d["status"] == "未取得")
        );
        for (i, detail) in details.iter().enumerate() {
            assert_eq!(detail["name"], item["files"][i]);
            assert!(detail["bytes"].as_i64().unwrap() > 0);
        }
    }
}

#[test]
fn history_projects_only_recent_sanitized_summaries_and_never_reopens_the_copy() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("uno-review.sqlite");
    let copy = dir.path().join("library-copy.sqlite");
    let db = Connection::open(&copy).unwrap();
    db.execute_batch("CREATE TABLE products(booth_id,title,shop,genre,category);
        CREATE TABLE product_exclusions(booth_id);
        CREATE TABLE avatars(id,display_name);
        CREATE TABLE product_avatars(avatar_id,product_id);
        CREATE TABLE product_files(booth_id,filename,local_path);
        CREATE TABLE local_files(linked_product_id,filename,is_dir);
        CREATE TABLE purchase_orders(order_id,ordered_at,recorded_at,gift_detected,gift_override,detail_read_at,account_id,list_title,total_yen);
        CREATE TABLE purchase_items(id,order_id,booth_id,name,position,price_yen);
        CREATE TABLE classification_runs(id,started_at,kind,note);
        CREATE TABLE classification_entries(id,run_id,booth_id,before_category,after_category,undone,before_state);
        CREATE TABLE asset_watch_history(id,booth_id,detected_at,description_changed,added,removed);
        INSERT INTO products VALUES('1','春','青空','outfit','outfit'),('2','秘密の除外商品','青空','hair','hair'),
            ('3','未分類の服','青空',NULL,NULL),('4','アバター本体','青空',NULL,'avatar');
        INSERT INTO product_exclusions VALUES('2');
        INSERT INTO purchase_orders VALUES
            ('99990001','2026-12-02T16:02:03+09:00','2026-12-03T00:00:00Z',1,0,'read','private-field','private-field',9876543),
            ('99990002',NULL,'2026-12-02T20:00:00Z',0,NULL,NULL,'private-field','private-field',9876543),
            ('99990003','2026-12-01T22:00:00+09:00','2026-12-03T00:00:00Z',1,NULL,'read','private-field','private-field',9876543);
        INSERT INTO purchase_items VALUES
            (1,'99990001','1','春の衣装',0,9876543),(2,'99990001','2','秘密の除外商品',1,9876543),
            (3,'99990003','5','https://private-field',0,9876543);
        INSERT INTO classification_runs VALUES(1,'2026-12-02T14:00:00Z','import','private-field');
        INSERT INTO classification_runs VALUES(2,'2026-12-01T14:00:00Z','booth_detail','private-field');
        INSERT INTO classification_entries VALUES(1,1,'1',NULL,'outfit',1,'private-field'),
            (2,2,'3','outfit',NULL,0,'private-field'),(3,2,'4',NULL,'avatar',0,'private-field'),
            (4,2,'2',NULL,'hair',0,'private-field');
        INSERT INTO asset_watch_history VALUES(1,'1','2026-12-02T21:00:00Z',0,'private-field','private-field'),
            (2,'2','2026-12-04T00:00:00Z',1,'private-field','private-field');
        WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<210)
            INSERT INTO asset_watch_history SELECT 100+x,'1','2025-01-01T00:00:00Z',1,'private-field','private-field' FROM n;
        WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<210)
            INSERT INTO purchase_orders SELECT x,NULL,'2025-01-01T00:00:00Z',0,NULL,NULL,'private-field','private-field',9876543 FROM n;"
    ).unwrap();
    drop(db);
    let before = std::fs::read(&copy).unwrap();
    let result = call(&path, json!({"op":"load"}));
    assert_eq!(result["purchases"].as_array().unwrap().len(), 200);
    assert_eq!(
        result["purchases"][0],
        json!({"title":"商品情報なし","detail":"詳細未取得 · 記録日時","date":"2026-12-03 05:00:00"})
    );
    assert_eq!(
        result["purchases"][1],
        json!({"title":"春","detail":"購入済み","date":"2026-12-02 16:02:03","productId":"1"})
    );
    assert_eq!(result["purchases"][2]["detail"], "贈ったギフト");
    assert_eq!(result["logs"].as_array().unwrap().len(), 200);
    assert_eq!(
        result["logs"][0],
        json!({"title":"春","detail":"アセット更新 · ファイル変更","date":"2026-12-03 06:00:00","productId":"1"})
    );
    assert_eq!(
        result["logs"][1]["detail"],
        "分類 · BOOTH 取り込み · 未分類 → 衣装 · 取り消し済み"
    );
    assert_eq!(result["logs"][2]["title"], "アバター本体");
    assert!(result["logs"][2].get("productId").is_none());
    assert_eq!(result["logs"][3]["title"], "未分類の服");
    assert_eq!(result["logs"][3]["productId"], "3");
    let metadata: String = Connection::open(&path)
        .unwrap()
        .query_row(
            "SELECT value FROM settings WHERE key='uno.catalog.v2'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    for forbidden in [
        "private-field",
        "秘密の除外商品",
        "99990001",
        "9876543",
        "https:",
    ] {
        assert!(!result.to_string().contains(forbidden));
        assert!(!metadata.contains(forbidden));
    }
    assert_eq!(std::fs::read(&copy).unwrap(), before);
    std::fs::rename(copy, dir.path().join("old.sqlite")).unwrap();
    assert_eq!(call(&path, json!({"op":"load"})), result);
}

#[test]
fn json_import_preview_is_isolated_and_repeatable() {
    let dir = tempdir().unwrap();
    let demo = dir.path().join("uno-review.sqlite");
    let path = dir.path().join("uno-imports/uno-review.sqlite");
    let input=json!({"products":[
        {"boothId":"4876459","title":"ライム"},
        {"boothId":"50001","title":"ライム対応 ワンピース","boothCategoryName":"3D衣装","isFree":true,"unpublished":true,"files":[{"filename":"Dress.zip","sizeBytes":3,"variation":"ライム版"}]},
        {"boothId":"50001","title":"同じ商品","downloads":[{"filename":"other.zip","variation":"青"},{"filename":"other.zip","variation":"赤"},{"filename":"../bad.zip"}]},
        {"boothId":"50002","title":"ヘアスタイル","isAdult":true,"boothCategoryName":"3Dヘアスタイル"},
        {"boothId":"50003","title":"VRChat ワールド用 家具","boothCategoryName":"3D環境・ワールド",
            "isAdult":false,"descriptionSnippet":"海辺","variations":["青",{"name":"赤","owned":false}]},
        {"title":"idなし"}]}).to_string();
    let preview = json!({"op":"importJson","json":input});
    assert!(call(&demo, preview.clone())["error"].is_string());
    assert!(!demo.exists());
    let send = |v| call(&path, v);
    let report = send(preview.clone());
    assert_eq!(report["report"]["added"], 4, "{report}");
    assert_eq!(report["report"]["skipped"], 1);
    assert_eq!(send(json!({"op":"load"}))["items"], json!([]));
    let commit = json!({"op":"importJson","json":input,"revision":0});
    let result = send(commit.clone());
    assert_eq!(result["sample"], false, "{result}");
    assert_eq!(result["showAdultImages"], false);
    assert_eq!(result["items"][1]["isAdult"], true);
    assert_eq!(result["items"][0]["genre"], "衣装");
    assert_eq!(result["items"][0]["avatars"][0], "ライム");
    assert_eq!(
        result["items"][0]["fileDetails"][0]["variation"],
        "ライム版"
    );
    assert!(
        result["items"][0]["fileDetails"][1]
            .get("variation")
            .is_none()
    );
    assert_eq!(
        result["items"][0]["files"],
        json!(["Dress.zip", "other.zip"])
    );
    assert_eq!(result["worlds"][0]["id"], "50003", "{result}");
    assert_eq!(result["worlds"][0]["descriptionSnippet"], "海辺");
    assert_eq!(
        result["worlds"][0]["variations"],
        json!([{"name":"青","owned":true},{"name":"赤","owned":false}])
    );
    assert_eq!(result["avatars"][0]["owned"], true);
    assert!(send(commit)["error"].is_string());
    assert_eq!(send(preview)["report"]["unchanged"], 4);
    let genre = &result["items"][1]["genre"];
    let changed = send(json!({"op":"classify","ids":["50001"],"genre":genre}));
    assert_eq!(changed["items"][0]["manual"], true);
    let update = json!({"op":"importJson","json":r#"{"boothId":"50001","title":"新しいタイトル"}"#,"revision":1});
    let updated = send(update);
    assert_eq!(updated["report"]["updated"], 1);
    assert_eq!(updated["items"][0]["genre"], *genre);
    assert_eq!(updated["items"][0]["isFree"], true);
    assert_eq!(updated["items"][0]["unpublished"], true);
    assert_eq!(
        updated["items"][0]["files"],
        json!(["Dress.zip", "other.zip"])
    );
    assert!(send(json!({"op":"importJson","json":"{","revision":2}))["error"].is_string());
    assert_eq!(send(json!({"op":"load"}))["items"], updated["items"]);
    let restricted = send(json!({"op":"importJson","revision":2,
        "json":r#"{"boothId":"50003","title":"家具","isAdult":true,"variations":[{"name":"青","owned":false}]}"#}));
    assert!(restricted["worlds"][0].get("descriptionSnippet").is_none());
    assert_eq!(
        restricted["worlds"][0]["variations"],
        result["worlds"][0]["variations"]
    );
}

#[test]
fn asset_reimport_keeps_owned_editions_and_only_explicitly_unrestricted_text() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("uno-imports/uno-review.sqlite");
    let import = |revision, product: Value| {
        call(
            &path,
            json!({"op":"importJson","revision":revision,"json":product.to_string()}),
        )
    };
    let excerpt = "花🌼".repeat(250);
    let input = json!([
        {"boothId":"51111", "title":"春のワンピース", "boothCategoryName":"3D衣装",
         "descriptionSnippet":format!("{excerpt}private-field"), "isAdult":false,
         "variations":["青", {"name":"赤","owned":false}, {"name":"緑","owned":false}],
         "files":[{"filename":"green.zip","variation":"緑"}]},
        {"boothId":"51112", "title":"髪飾り", "descriptionSnippet":"private-field"},
        {"boothId":"51113", "title":"ケープ", "isAdult":true, "descriptionSnippet":"private-field"}
    ]);
    let first = import(0, input);
    assert_eq!(first["report"]["added"], 3, "{first}");
    assert!(!first.to_string().contains("private-field"));
    let item = &first["items"][0];
    assert_eq!(item["descriptionSnippet"], excerpt);
    assert_eq!(
        item["variations"],
        json!([
            {"name":"緑","owned":true},{"name":"青","owned":true},{"name":"赤","owned":false}
        ])
    );
    let partial = json!({"boothId":"51111","title":"春のワンピース",
        "descriptionSnippet":"private-field","variations":[{"name":"青","owned":false}]});
    let same = import(1, partial);
    assert_eq!(same["report"]["unchanged"], 1);
    assert_eq!(same["items"][0], *item);
    let changed = import(
        2,
        json!({"boothId":"51111","title":"春のワンピース",
        "isAdult":false,"descriptionSnippet":"花柄","variations":["赤"]}),
    );
    assert_eq!(changed["items"][0]["descriptionSnippet"], "花柄");
    assert_eq!(
        changed["items"][0]["variations"],
        json!([
            {"name":"緑","owned":true},{"name":"赤","owned":true},{"name":"青","owned":true}
        ])
    );
    let db = Connection::open(&path).unwrap();
    db.execute("INSERT INTO product_exclusions VALUES('51112')", [])
        .unwrap();
    let restricted = import(
        3,
        json!([
            {"boothId":"51111","title":"春のワンピース","isAdult":true,"descriptionSnippet":"private-field"},
            {"boothId":"51112","title":"private-field","isAdult":false,"descriptionSnippet":"private-field"}
        ]),
    );
    assert_eq!(restricted["report"]["skipped"], 1);
    assert_eq!(restricted["items"].as_array().unwrap().len(), 2);
    assert!(restricted["items"][0].get("descriptionSnippet").is_none());
    assert_eq!(
        restricted["items"][0]["variations"],
        changed["items"][0]["variations"]
    );
    assert_eq!(restricted["items"][0]["files"], json!(["green.zip"]));
    assert!(!restricted.to_string().contains("private-field"));
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM products WHERE item LIKE '%private-field%' OR item LIKE '%花柄%'",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
    let reopened = call(&path, json!({"op":"load"}));
    assert_eq!(reopened["items"], restricted["items"]);
}

#[test]
fn folder_matches_are_unique_selected_and_rechecked_before_writing() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("uno-imports/uno-review.sqlite");
    let send = |v| call(&path, v);
    let text=json!([
        {"boothId":"55551","title":"衣装","files":[{"filename":"one.zip","size":3},{"filename":"two.zip"},{"filename":"dup.zip"},{"filename":"run.exe"}]},
        {"boothId":"55552","title":"髪","files":[{"filename":"dup.zip"}]}
    ]).to_string();
    let init = send(json!({"op":"importJson","json":text,"revision":0}));
    assert_eq!(init["report"]["added"], 2, "{init}");
    let folder = dir.path().join("files");
    std::fs::create_dir_all(folder.join("sub")).unwrap();
    for name in ["sub/one.zip", "two.zip", "dup.zip", "run.exe"] {
        std::fs::write(folder.join(name), b"abc").unwrap();
    }
    let preview = json!({"op":"matchFiles","folder":folder});
    let got = send(preview.clone());
    let matches = &got["report"]["matches"];
    assert_eq!(matches.as_array().unwrap().len(), 2, "{got}");
    let mut apply = json!({"op":"matchFiles","folder":folder,"revision":1,"matches":[matches[0]]});
    std::fs::write(folder.join("sub/one.zip"), b"abcd").unwrap();
    assert!(send(apply.clone())["error"].is_string());
    assert_eq!(send(json!({"op":"load"}))["items"][0]["saved"], false);
    std::fs::write(folder.join("sub/one.zip"), b"abc").unwrap();
    let result = send(apply.clone());
    assert_eq!(result["items"][0]["status"], "一部あり", "{result}");
    assert_eq!(result["items"][0]["fileDetails"][0]["status"], "保存済み");
    assert_eq!(
        send(preview)["report"]["matches"].as_array().unwrap().len(),
        1
    );
    apply["revision"] = json!(2);
    assert!(send(apply)["error"].is_string());
    assert_eq!(std::fs::read(folder.join("sub/one.zip")).unwrap(), b"abc");
}
