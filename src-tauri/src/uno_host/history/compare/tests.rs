use super::*;
use rusqlite::params;

fn tree(conn: &Connection, entries: &[(&str, bool, &str)]) -> String {
    let tree = entries
        .iter()
        .map(|(name, dir, oid)| {
            (
                name.to_string(),
                Entry {
                    dir: *dir,
                    oid: oid.to_string(),
                },
            )
        })
        .collect();
    let id = tree_id(&tree).unwrap();
    for (name, entry) in tree {
        conn.execute(
            "INSERT OR IGNORE INTO tree_entries VALUES(?1,?2,?3,?4)",
            params![id, name, if entry.dir { "tree" } else { "blob" }, entry.oid],
        )
        .unwrap();
    }
    id
}

fn fixture() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE index_state(store_id,schema,catalog_oid,generation,point_count);
         INSERT INTO index_state VALUES ('store',1,'catalog',12,4);
         CREATE TABLE points(point_id,created_generation,captured_at,reason,protected,content_id);
         CREATE TABLE point_roots(point_id,files_tree,meta_tree);
         CREATE TABLE tree_entries(tree_oid,name,kind,child_oid,PRIMARY KEY(tree_oid,name));",
    )
    .unwrap();
    assert_eq!(
        tree_id(&Tree::new()).unwrap(),
        "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
    );
    let a = "1".repeat(40);
    let b = "2".repeat(40);
    let old = tree(
        &conn,
        &[
            ("衣装.mat", false, &a),
            ("Item", false, &a),
            ("Item.meta", false, &b),
        ],
    );
    let nested = tree(&conn, &[("衣装.prefab", false, &a)]);
    let new = tree(
        &conn,
        &[
            ("衣装.mat", false, &b),
            ("Item", true, &nested),
            ("Item.meta", false, &b),
        ],
    );
    let packages = tree(&conn, &[("manifest.json", false, &a)]);
    let first = tree(&conn, &[("Assets", true, &old)]);
    let backup = tree(&conn, &[("Assets", true, &new)]);
    let last = tree(
        &conn,
        &[("Assets", true, &new), ("Packages", true, &packages)],
    );
    for (id, meta, reason) in [
        (1, &first, "initial"),
        (3, &first, "manual"),
        (8, &backup, "working_backup"),
        (12, &last, "on_exit"),
    ] {
        let content = format!("{:x}", Sha256::digest(format!("{a}:{meta}").as_bytes()));
        conn.execute(
            "INSERT INTO points VALUES (?1,?1,'2026-12-28T02:00:00Z',?2,0,?3)",
            params![id, reason, content],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO point_roots VALUES (?1,?2,?3)",
            params![id, a, meta],
        )
        .unwrap();
    }
    conn
}

fn compare(conn: &Connection, from: Option<i64>, to: i64, backups: bool) -> Result<Value> {
    let timeline = super::super::query(conn, "store", "catalog", backups, 0).unwrap();
    let request = Request {
        from,
        to,
        revision: timeline["revision"].as_str().unwrap().into(),
    };
    changes(conn, &request, &timeline, backups)
}

#[test]
fn summary_uses_exact_snapshot_and_rejects_mixed_or_reversed_generations() {
    let conn = fixture();
    let timeline = super::super::query(&conn, "store", "catalog", false, 0).unwrap();
    let revision = timeline["revision"].as_str().unwrap();
    let ids = |from, to, backups| summary_points(&conn, &timeline, revision, from, to, backups);
    assert_eq!(ids(3, 12, false).unwrap(), ("3".into(), "12".into()));
    assert_eq!(ids(3, 8, true).unwrap(), ("3".into(), "8".into()));
    assert!(ids(12, 3, false).is_err());
    assert!(ids(8, 12, false).is_err());
    assert!(ids(3, 12, true).is_err());
    assert!(summary_points(&conn, &timeline, "stale", 3, 12, false).is_err());
}

#[test]
fn history_compare_tracks_metadata_changes_and_uses_the_correct_previous_generation() {
    let conn = fixture();
    let reply = compare(&conn, None, 12, false).unwrap();
    assert_eq!(reply["from"], 3);
    assert_eq!(reply["added"], 2);
    assert_eq!(reply["deleted"], 1);
    assert_eq!(reply["changed"], 1);
    assert_eq!(reply["assets"], 3);
    assert_eq!(reply["packages"], 1);
    let files = reply["entries"].as_array().unwrap();
    assert!(files.contains(&json!({"path":"Assets/Item","change":"deleted"})));
    assert!(files.contains(&json!({"path":"Assets/Item/衣装.prefab","change":"added"})));
    assert!(files.contains(&json!({"path":"Assets/衣装.mat","change":"changed"})));
    assert!(!reply.to_string().contains("Item.meta"));
    let manual = compare(&conn, Some(1), 12, false).unwrap();
    assert_eq!(manual["entries"], reply["entries"]);
    assert_eq!(
        compare(&conn, None, 3, false).unwrap()["entries"],
        json!([])
    );
    let backup = compare(&conn, None, 8, true).unwrap();
    assert_eq!(backup["from"], 3);
    assert_eq!(backup["packages"], 0);
    assert_eq!(compare(&conn, Some(8), 12, false).unwrap_err(), STALE);
    assert_eq!(compare(&conn, Some(12), 3, false).unwrap_err(), STALE);
    assert_eq!(compare(&conn, None, 1, false).unwrap_err(), STALE);
    let request = Request {
        from: None,
        to: 12,
        revision: "old".into(),
    };
    assert_eq!(
        changes(
            &conn,
            &request,
            &json!({"revision":"new","generation":12}),
            false
        )
        .unwrap_err(),
        STALE
    );
}

#[test]
fn history_compare_rejects_incomplete_trees_instead_of_reporting_deletions() {
    for edit in [
        "DELETE FROM tree_entries WHERE name='衣装.prefab'",
        "UPDATE tree_entries SET name='../private' WHERE name='manifest.json'",
        "UPDATE tree_entries SET child_oid=tree_oid WHERE name='Item'",
        "UPDATE point_roots SET meta_tree=files_tree WHERE point_id=12",
        "DELETE FROM point_roots WHERE point_id=3",
        "INSERT INTO points SELECT * FROM points WHERE point_id=3; UPDATE index_state SET point_count=5",
    ] {
        let conn = fixture();
        conn.execute_batch(edit).unwrap();
        assert_eq!(
            compare(&conn, None, 12, false).unwrap_err(),
            INCOMPLETE,
            "{edit}"
        );
    }
}
