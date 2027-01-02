use libmanor_domain::{asset_watch::previous_editions, schema};
use rusqlite::Connection;
use std::collections::HashSet;

#[test]
fn only_withdrawn_missing_editions_are_folded() {
    let mut db = Connection::open_in_memory().unwrap();
    schema::initialize(&mut db, false, |_| Ok(())).unwrap();
    db.execute_batch(
        "INSERT INTO products(booth_id,title,imported_at,updated_at) VALUES('701','Dawn','','');
         INSERT INTO product_files(booth_id,variation,filename,downloadable_id,downloaded)
         VALUES ('701','A','same.zip','111',0),('701','B','same.zip','222',0),
                ('701','C','saved.zip','333',1),('701','D','name.zip','444',0),
                ('701','E','owner.zip','555',0);
         INSERT INTO booth_accounts(id,store_id,created_at) VALUES('old','old','');
         INSERT INTO booth_account_files(account_id,booth_id,variation,filename,downloadable_id,seen_at)
         VALUES('old','701','E','owner.zip','666','');",
    )
    .unwrap();
    assert!(previous_editions(&db, "701").unwrap().is_empty());
    for keys in ["[]", "invalid", "[\"\"]"] {
        db.execute(
            "INSERT OR REPLACE INTO asset_watch(booth_id,enabled,new_files,current_files)
             VALUES('701',0,'[]',?1)",
            [keys],
        )
        .unwrap();
        assert!(previous_editions(&db, "701").unwrap().is_empty());
    }
    db.execute(
        "UPDATE asset_watch SET current_files=?1 WHERE booth_id='701'",
        [r#"["222","name.zip","666"]"#],
    )
    .unwrap();
    assert_eq!(
        previous_editions(&db, "701").unwrap(),
        HashSet::from([("A".to_string(), "same.zip".to_string())])
    );
}
