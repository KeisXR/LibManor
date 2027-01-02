use libmanor_domain::{purchases as history, schema};
use rusqlite::Connection;

fn library() -> Connection {
    let mut db = Connection::open_in_memory().unwrap();
    schema::initialize(&mut db, false, |_| Ok(())).unwrap();
    db.execute_batch(
        "INSERT INTO purchase_orders
             (order_id, gift_detected, source, recorded_at, updated_at, detail_read_at)
         VALUES ('1001', 1, 'booth', '2026-01-01', '2026-01-01', '2026-01-01');
         INSERT INTO purchase_items (id, order_id, position, booth_id, name, price_yen, boost_yen)
         VALUES (10, '1001', 0, '101', '衣装', 700, 100),
                (11, '1001', 1, '102', '髪', 200, 0);",
    )
    .unwrap();
    db
}

fn page(db: &Connection) -> history::PurchasePage {
    let status = history::status(db, true, false).unwrap();
    history::page(db, &Default::default(), status, &Default::default()).unwrap()
}

#[test]
fn label_creation_and_rename_normalize_names_and_protect_both_gift_labels() {
    let db = library();
    let first = history::create_label(&db, "　あとで \t 使う ").unwrap();
    assert_eq!(first.name, "あとで 使う");
    let second = history::create_label(&db, "確認中").unwrap();
    for invalid in [" 贈ったギフト ", "ギフト（贈った）", "　", "あとで　使う"]
    {
        assert!(history::create_label(&db, invalid).is_err());
        assert!(history::rename_label(&db, second.id, invalid).is_err());
    }
    assert_eq!(history::labels(&db).unwrap(), [first, second.clone()]);
    history::rename_label(&db, second.id, " 確認　 済み ").unwrap();
    assert_eq!(history::labels(&db).unwrap()[1].name, "確認 済み");
}

#[test]
fn replacing_labels_rolls_back_even_after_the_first_new_link_was_written() {
    let mut db = library();
    let old = history::create_label(&db, "以前").unwrap().id;
    let a = history::create_label(&db, "衣装").unwrap().id;
    let b = history::create_label(&db, "お気に入り").unwrap().id;
    history::set_item_labels(&mut db, 10, &[old]).unwrap();
    history::set_item_labels(&mut db, 11, &[old]).unwrap();
    assert!(history::set_item_labels(&mut db, 10, &[a, -1]).is_err());
    assert_eq!(page(&db).orders[0].items[0].label_ids, [old]);

    // Abort only the second INSERT, independently of HashSet iteration order.
    // ABORT undoes one statement. The transaction must undo the earlier DELETE and INSERT.
    db.execute_batch(
        "CREATE TEMP TRIGGER fail_second_link BEFORE INSERT ON purchase_item_labels
         WHEN NEW.item_id = 10 AND EXISTS (
             SELECT 1 FROM purchase_item_labels WHERE item_id = NEW.item_id
         )
         BEGIN SELECT RAISE(ABORT, 'second label'); END;",
    )
    .unwrap();
    assert!(history::set_item_labels(&mut db, 10, &[a, b]).is_err());
    assert!(db.is_autocommit());
    assert_eq!(page(&db).orders[0].items[0].label_ids, [old]);
    db.execute_batch("DROP TRIGGER fail_second_link;").unwrap();

    history::set_item_labels(&mut db, 10, &[b, a, b]).unwrap();
    assert_eq!(page(&db).orders[0].items[0].label_ids, [a, b]);
    history::delete_label(&mut db, a).unwrap();
    let snapshot = page(&db);
    assert_eq!(snapshot.orders[0].items[0].label_ids, [b]);
    assert_eq!(snapshot.orders[0].items[1].label_ids, [old]);
    assert!(snapshot.labels.iter().all(|label| label.id != a));
    history::set_item_labels(&mut db, 10, &[]).unwrap();
    assert!(page(&db).orders[0].items[0].label_ids.is_empty());
}

#[test]
fn prices_start_hidden_and_the_page_and_summary_read_the_same_preference() {
    let db = library();
    assert!(!history::show_prices(&db).unwrap());
    for show in [true, false] {
        history::set_show_prices(&db, show).unwrap();
        assert_eq!(page(&db).status.show_prices, show);
        assert_eq!(
            history::summary(&db, None, false).unwrap().show_prices,
            show
        );
    }
    // Hiding prices changes presentation only. The price and BOOST must survive.
    history::set_show_prices(&db, true).unwrap();
    assert_eq!(history::summary(&db, None, false).unwrap().total_yen, 1000);
}

#[test]
fn clearing_the_gift_override_restores_detection_for_the_whole_order() {
    let db = library();
    for detected in [true, false] {
        db.execute("UPDATE purchase_orders SET gift_detected = ?1", [detected])
            .unwrap();
        for choice in [Some(!detected), None] {
            history::set_gift_override(&db, "1001", choice).unwrap();
            let expected = choice.unwrap_or(detected);
            let order = &page(&db).orders[0];
            assert_eq!(order.gift_detected, detected);
            assert_eq!(order.gift_override, choice);
            assert_eq!(order.gift, expected);
            let summary = history::summary(&db, None, false).unwrap();
            assert_eq!(summary.gift_items, if expected { 2 } else { 0 });
            assert_eq!(summary.gift_yen, if expected { 1000 } else { 0 });
        }
    }
    assert!(history::set_gift_override(&db, "9999", Some(true)).is_err());
}
