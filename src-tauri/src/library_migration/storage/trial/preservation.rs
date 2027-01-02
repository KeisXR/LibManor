//! Exercise the installed-profile copy and normal startup, not the portable ZIP path.
use super::*;
use crate::db::asset_sets::{self, Action, Entry};
use crate::{purchased_editions, purchases};
use serde_json::json;

fn seed_library(db: &mut Connection) {
    db.execute_batch(
        "BEGIN;
         INSERT INTO products(booth_id,title,category,genre,category_locked,genre_locked,
                              links_locked,imported_at,updated_at,extracted_at) VALUES
           ('7101','春の装い','outfit','outfit',1,1,1,'T','T','T'),
           ('7102','春の装い','accessory',NULL,0,0,0,'T','T','T'),
           ('7103','リボン','other',NULL,0,0,0,'T','T','T');
         INSERT INTO avatars(id,display_name,owned) VALUES
           ('user-ao','あお',1), ('user-aka','あか',1);
         INSERT INTO product_avatars VALUES
           ('7101','user-ao','manual'), ('7101','user-aka','manual');
         INSERT INTO product_variations VALUES ('7101','あお版',1), ('7101','あか版',0);
         INSERT INTO product_files(booth_id,variation,filename,downloadable_id) VALUES
           ('7101','あお版','衣装.zip','8101'), ('7101','あか版','衣装.zip','8102');
         INSERT INTO local_files(path,filename,candidate_product_id,scanned_at)
           VALUES ('missing/衣装.zip','衣装.zip','7101','T');
         INSERT INTO unity_projects(id,path,manual) VALUES ('project','missing/project',1);
         INSERT INTO unity_project_avatars VALUES ('project','user-ao');
         INSERT INTO purchase_orders(order_id,total_yen,gift_detected,source,recorded_at,updated_at)
           VALUES ('9201',1200,1,'history','T','T');
         INSERT INTO purchase_items(order_id,position,booth_id,name,price_yen)
           VALUES ('9201',0,'7102','春の装い',1200);",
    )
    .unwrap();
    purchases::set_show_prices(db, false).unwrap();
    // A manual choice overrides the automatic result from the owned variation.
    purchased_editions::save(db, "7101", &chosen_edition()).unwrap();
    // Use real before-state documents so the copied history must still support undo.
    for _ in 0..201 {
        let mut run = db::ClassificationRun::new(db::KIND_RECLASSIFY, db::CLASSIFIER_RULES);
        db::observe(db, &mut run, "7103", |c| {
            c.execute_batch(
                "UPDATE products SET category=CASE category WHEN 'other' THEN 'accessory'
                 ELSE 'other' END WHERE booth_id='7103'",
            )
            .map_err(|e| e.to_string())
        })
        .unwrap();
    }
    db.execute_batch("COMMIT").unwrap();
}

fn chosen_edition() -> purchased_editions::Choice {
    purchased_editions::Choice {
        mode: "specific".into(),
        avatar_ids: vec!["user-aka".into()],
    }
}

fn seed_sets(db: &mut Connection) -> (String, String) {
    let entry = |id: &str, file: &str| Entry {
        booth_id: id.into(),
        files: vec![file.into()],
    };
    let mut create_set = |name: &str, item| {
        asset_sets::create_with_targets(
            db,
            name.into(),
            vec!["user-ao".into(), "user-aka".into()],
            vec![item],
            vec![],
        )
        .unwrap()
        .id
    };
    let parent = create_set("共通", entry("7101", "衣装.zip"));
    let child = create_set("お出かけ", entry("7102", "小物.zip"));
    let apply = |db: &mut Connection, action| asset_sets::apply(db, action).unwrap();
    apply(
        db,
        Action::Pin {
            set_id: child.clone(),
        },
    );
    apply(
        db,
        Action::Fork {
            set_id: child.clone(),
            parent_id: parent.clone(),
        },
    );
    let folder = asset_sets::load(db, &child)
        .unwrap()
        .sections()
        .next()
        .unwrap()
        .id
        .clone();
    for (set_id, folder_id, file) in [
        (parent, None, "新版.zip"),
        (child.clone(), Some(folder.clone()), "手直し.zip"),
    ] {
        apply(
            db,
            Action::Put {
                set_id,
                folder_id,
                entry: entry("7101", file),
                restore_at: None,
                only_if_missing: false,
            },
        );
    }
    // Exclusion after adding the product must not erase the reference in the set.
    db.execute_batch("INSERT INTO product_exclusions VALUES ('7102','T')")
        .unwrap();
    (child, folder)
}

fn records(db: &Connection) -> Vec<(String, Vec<String>)> {
    [
        (
            "products",
            "booth_id,title,category,genre,category_locked,genre_locked,links_locked",
        ),
        ("product_exclusions", "booth_id,excluded_at"),
        ("product_avatars", "product_id,avatar_id,source"),
        ("purchased_editions", "product_id,choice_json"),
        ("product_variations", "booth_id,name,owned"),
        (
            "product_files",
            "booth_id,variation,filename,downloadable_id",
        ),
        (
            "local_files",
            "path,filename,linked_product_id,candidate_product_id",
        ),
        ("unity_projects", "id,path,manual"),
        ("unity_project_avatars", "project_id,avatar_id"),
        ("purchase_orders", "order_id,total_yen,gift_detected"),
        ("purchase_items", "id,order_id,booth_id,name,price_yen"),
        ("classification_runs", "id,started_at,kind,classifier"),
        (
            "classification_entries",
            "id,run_id,booth_id,before_category,after_category,before_state,undone",
        ),
    ]
    .into_iter()
    .map(|(table, columns)| {
        let sql = format!("SELECT json_array({columns}) FROM {table} ORDER BY 1");
        let mut query = db.prepare(&sql).unwrap();
        let rows = query
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        (table.to_owned(), rows)
    })
    .collect()
}

#[test]
fn trial_preserves_library_relationships_and_editable_history_after_restart() {
    let temp = tempfile::tempdir().unwrap();
    let old = temp.path().join(NEW_ID);
    let new = temp.path().join("trial/uno-live");
    fs::create_dir(new.parent().unwrap()).unwrap();
    let mut db = db::open(&old.join(DB)).unwrap();
    seed_library(&mut db);
    let (child, folder) = seed_sets(&mut db);
    let sets = |c: &Connection| {
        let mut sets = asset_sets::list(c).unwrap();
        sets.sort_by(|a, b| a.id.cmp(&b.id));
        json!(sets)
    };
    let diff = |c: &Connection| json!(asset_sets::diff(c, &child, &folder).unwrap());
    let original_sets = sets(&db);
    let conflict = diff(&db);
    assert_eq!(conflict["changes"][0]["base"]["files"], json!(["衣装.zip"]));
    let original = records(&db);
    let (count, latest): (i64, i64) = db
        .query_row(
            "SELECT count(*),max(id) FROM classification_entries WHERE booth_id='7103'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(count, 201);
    db.close().unwrap();
    let approval = review(&old, &new).unwrap();
    assert_eq!(approval.products, 3);
    assert_eq!(
        approval.counts,
        Some(CopyCounts {
            orders: 1,
            items: 1,
            sets: 2,
            projects: 1,
            excluded: 1,
            local_files: 1,
        })
    );
    create(&new, Some((&old, approval)), |_, _| {}).unwrap();
    for _ in 0..2 {
        let copied = db::open(&new.join(DB)).unwrap();
        assert_eq!(records(&copied), original);
        assert_eq!(sets(&copied), original_sets);
        assert_eq!(diff(&copied), conflict);
        assert_eq!(
            purchased_editions::Catalog::load(&copied)
                .unwrap()
                .scope("7101"),
            chosen_edition()
        );
        assert!(!purchases::show_prices(&copied).unwrap());
        assert_eq!(
            db::setting(&copied, purchases::SHOW_PRICES_KEY)
                .unwrap()
                .as_deref(),
            Some("0")
        );
    }
    let mut copy = db::open(&new.join(DB)).unwrap();
    db::undo_entry(&mut copy, latest).unwrap();
    let category: String = copy
        .query_row(
            "SELECT category FROM products WHERE booth_id='7103'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(category, "other");
    assert!(matches!(
        source_status(&old, &new),
        Ok(SourceStatus::Unchanged(_))
    ));
}
