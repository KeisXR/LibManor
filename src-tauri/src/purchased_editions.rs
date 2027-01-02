//! The desktop integration tests below also exercise migration, views and purchase totals.
pub use libmanor_domain::purchased_editions::*;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    use rusqlite::Connection;
    fn fixture() -> Connection {
        let c = db::open_memory().unwrap();
        c.execute_batch("INSERT INTO products(booth_id,title,category,imported_at,updated_at) VALUES ('1234','衣装A','outfit','',''); INSERT INTO product_avatars VALUES ('1234','lime','manual'),('1234','plum','manual');").unwrap();
        c
    }
    #[test]
    fn compatibility_is_not_a_purchased_edition_and_library_needs_no_orders() {
        let c = fixture();
        assert_eq!(Catalog::load(&c).unwrap().scope("1234"), Choice::unknown());
        c.execute(
            "INSERT INTO product_variations VALUES ('1234','Lime',1)",
            [],
        )
        .unwrap();
        let catalog = Catalog::load(&c).unwrap();
        assert_eq!(catalog.scope("1234").avatar_ids, ["lime"]);
        assert_eq!(
            catalog.order_scope("1234", Some("Plum"), false).avatar_ids,
            ["plum"]
        );
        assert_eq!(
            catalog.order_scope("1234", Some("黒"), false),
            Choice::unknown()
        );
        let s = db::load_snapshot(&c).unwrap();
        let lime = crate::view::avatar_detail(&s, "lime").unwrap();
        let plum = crate::view::avatar_detail(&s, "plum").unwrap();
        assert_eq!(
            lime.sections
                .iter()
                .flat_map(|s| &s.items)
                .filter(|i| i.booth_id == "1234")
                .count(),
            1
        );
        assert!(
            plum.sections
                .iter()
                .flat_map(|s| &s.items)
                .all(|i| i.booth_id != "1234")
        );
        assert!(!lime.owned);
        assert!(!plum.owned);
    }
    #[test]
    fn twenty_compatible_avatars_do_not_mean_twenty_purchased_editions() {
        let c = fixture();
        for i in 0..18 {
            let id = format!("edition-test-{i}");
            c.execute("INSERT INTO avatars(id,display_name) VALUES (?1,?1)", [&id])
                .unwrap();
            c.execute(
                "INSERT INTO product_avatars VALUES ('1234',?1,'manual')",
                [&id],
            )
            .unwrap();
        }
        c.execute(
            "INSERT INTO product_variations VALUES ('1234','Lime',1)",
            [],
        )
        .unwrap();
        let snapshot = db::load_snapshot(&c).unwrap();
        let cards = crate::view::avatar_cards(&snapshot);
        assert_eq!(cards.iter().filter(|a| a.outfit_count > 0).count(), 1);
        assert_eq!(
            cards.iter().find(|a| a.id == "lime").unwrap().outfit_count,
            1
        );
        assert!(
            cards
                .iter()
                .filter(|a| a.id != "lime")
                .all(|a| a.outfit_count == 0)
        );
        assert!(cards.iter().all(|a| !a.owned));
    }

    #[test]
    fn manual_full_set_tracks_compatibility_but_individual_editions_do_not() {
        let c = fixture();
        save(
            &c,
            "1234",
            &Choice {
                mode: "all".into(),
                avatar_ids: vec![],
            },
        )
        .unwrap();
        assert_eq!(Catalog::load(&c).unwrap().scope("1234").avatar_ids.len(), 2);
        c.execute(
            "INSERT INTO product_avatars VALUES ('1234','manuka','manual')",
            [],
        )
        .unwrap();
        assert_eq!(Catalog::load(&c).unwrap().scope("1234").avatar_ids.len(), 3);
        save(
            &c,
            "1234",
            &Choice {
                mode: "specific".into(),
                avatar_ids: vec!["lime".into()],
            },
        )
        .unwrap();
        assert_eq!(
            Catalog::load(&c)
                .unwrap()
                .order_scope("1234", Some("フルセット"), false)
                .avatar_ids,
            ["lime"]
        );
        save(&c, "1234", &Choice::default()).unwrap();
        assert_eq!(
            Catalog::load(&c)
                .unwrap()
                .order_scope("1234", Some("フルセット"), false)
                .avatar_ids
                .len(),
            3
        );
        assert_eq!(
            Catalog::load(&c)
                .unwrap()
                .order_scope("1234", Some("色違い"), false),
            Choice::unknown()
        );
    }
    #[test]
    fn unknown_editions_remain_visible_but_do_not_count_as_supported_assets() {
        let c = fixture();
        let snapshot = db::load_snapshot(&c).unwrap();
        let detail = crate::view::avatar_detail(&snapshot, "lime").unwrap();
        assert!(detail.sections.iter().all(|s| s.items.is_empty()));
        assert_eq!(detail.unset_edition_items[0].booth_id, "1234");
        assert_eq!(
            crate::view::avatar_cards(&snapshot)
                .iter()
                .find(|a| a.id == "lime")
                .unwrap()
                .outfit_count,
            0
        );
        assert_eq!(
            crate::view::products_by_ids(&snapshot, &["1234".into()]).len(),
            1
        );
    }
    #[test]
    fn v12_migration_and_reimport_preserve_manual_choices_and_purchase_data() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("library.sqlite");
        {
            let c = db::open(&path).unwrap();
            c.execute_batch("DROP TABLE purchased_editions; PRAGMA user_version=12; INSERT INTO products(booth_id,title,imported_at,updated_at) VALUES ('1234','衣装A','',''); INSERT INTO purchase_orders(order_id,total_yen,recorded_at,updated_at,source) VALUES ('1001',1500,'','','history');").unwrap();
        }
        let mut c = db::open(&path).unwrap();
        assert_eq!(
            c.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            crate::db::SCHEMA_VERSION
        );
        save(
            &c,
            "1234",
            &Choice {
                mode: "specific".into(),
                avatar_ids: vec!["lime".into()],
            },
        )
        .unwrap();
        db::import_export_json(
            &mut c,
            r#"[{"boothId":"1234","title":"衣装A","description":"対応アバター\nプラム"}]"#,
        )
        .unwrap();
        assert_eq!(
            Catalog::load(&c).unwrap().scope("1234").avatar_ids,
            ["lime"]
        );
        assert_eq!(
            c.query_row(
                "SELECT total_yen FROM purchase_orders WHERE order_id='1001'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            1500
        );
    }
    fn merge_fixture() -> Connection {
        let c = fixture();
        c.execute_batch(
            "INSERT INTO avatars(id,display_name) VALUES ('edition-source','統合前のアバター');
             UPDATE products SET category_locked=1, genre='outfit', genre_locked=1, links_locked=1 WHERE booth_id='1234';
             DELETE FROM product_avatars WHERE product_id='1234';
             INSERT INTO product_avatars VALUES ('1234','edition-source','manual'),('1234','lime','manual');
             INSERT INTO purchase_orders(order_id,total_yen,recorded_at,updated_at,source) VALUES ('1001',1700,'','','history');
             INSERT INTO purchase_items(order_id,position,booth_id,name,price_yen,boost_yen) VALUES ('1001',0,'1234','衣装A',1500,200);"
        ).unwrap();
        c
    }

    #[test]
    fn merging_avatars_preserves_manual_editions_asset_counts_and_purchase_totals() {
        for ids in [vec!["edition-source"], vec!["edition-source", "lime"]] {
            let mut c = merge_fixture();
            save(
                &c,
                "1234",
                &Choice {
                    mode: "specific".into(),
                    avatar_ids: ids.into_iter().map(str::to_owned).collect(),
                },
            )
            .unwrap();
            db::merge_avatars(&mut c, "edition-source", "lime").unwrap();
            let catalog = Catalog::load(&c).unwrap();
            assert_eq!(catalog.manual["1234"].mode, "specific");
            assert_eq!(catalog.scope("1234").avatar_ids, ["lime"]);
            let snapshot = db::load_snapshot(&c).unwrap();
            assert!(snapshot.avatars.iter().all(|a| a.id != "edition-source"));
            let detail = crate::view::avatar_detail(&snapshot, "lime").unwrap();
            assert_eq!(
                detail
                    .sections
                    .iter()
                    .flat_map(|s| &s.items)
                    .filter(|i| i.booth_id == "1234")
                    .count(),
                1
            );
            assert!(detail.unset_edition_items.is_empty());
            assert_eq!(
                crate::view::avatar_cards(&snapshot)
                    .iter()
                    .find(|a| a.id == "lime")
                    .unwrap()
                    .outfit_count,
                1
            );
            let summary = crate::purchases::summary(&c, None).unwrap();
            assert_eq!(summary.total_yen, 1700);
            assert_eq!(summary.groups.len(), 1);
            assert_eq!(summary.groups[0].key, "avatar:lime");
            assert_eq!(summary.groups[0].items, 1);
            assert_eq!(summary.groups[0].amount_yen, 1700);
        }
    }

    #[test]
    fn merging_avatars_remaps_all_specific_choices_and_preserves_other_modes() {
        let mut c = merge_fixture();
        for id in ["3456", "4567", "5678", "6789"] {
            c.execute("INSERT INTO products(booth_id,title,imported_at,updated_at) VALUES (?1,'別の商品','','')", [id]).unwrap();
        }
        save(
            &c,
            "1234",
            &Choice {
                mode: "specific".into(),
                avatar_ids: vec!["edition-source".into(), "plum".into()],
            },
        )
        .unwrap();
        save(
            &c,
            "3456",
            &Choice {
                mode: "all".into(),
                avatar_ids: vec![],
            },
        )
        .unwrap();
        save(&c, "4567", &Choice::unknown()).unwrap();
        save(
            &c,
            "5678",
            &Choice {
                mode: "specific".into(),
                avatar_ids: vec!["edition-source".into()],
            },
        )
        .unwrap();
        save(
            &c,
            "6789",
            &Choice {
                mode: "specific".into(),
                avatar_ids: vec!["plum".into()],
            },
        )
        .unwrap();
        let before = Catalog::load(&c).unwrap().manual;
        db::merge_avatars(&mut c, "edition-source", "lime").unwrap();
        let after = Catalog::load(&c).unwrap().manual;
        assert_eq!(after["1234"].avatar_ids, ["lime", "plum"]);
        // References must move even if this product has no compatibility link to the source.
        assert_eq!(after["5678"].avatar_ids, ["lime"]);
        for id in ["3456", "4567", "6789"] {
            assert_eq!(before[id], after[id]);
        }
    }

    #[test]
    fn a_failed_avatar_merge_rolls_back_edition_references_and_compatibility() {
        let mut c = merge_fixture();
        save(
            &c,
            "1234",
            &Choice {
                mode: "specific".into(),
                avatar_ids: vec!["edition-source".into()],
            },
        )
        .unwrap();
        c.execute_batch("CREATE TRIGGER prevent_source_delete BEFORE DELETE ON avatars WHEN OLD.id='edition-source' BEGIN SELECT RAISE(ABORT,'synthetic failure'); END;").unwrap();
        assert!(db::merge_avatars(&mut c, "edition-source", "lime").is_err());
        assert_eq!(
            Catalog::load(&c).unwrap().manual["1234"].avatar_ids,
            ["edition-source"]
        );
        let snapshot = db::load_snapshot(&c).unwrap();
        assert!(snapshot.avatars.iter().any(|a| a.id == "edition-source"));
        assert!(
            !snapshot
                .avatars
                .iter()
                .find(|a| a.id == "lime")
                .unwrap()
                .aliases
                .contains(&"統合前のアバター".into())
        );
        assert!(
            snapshot
                .links
                .iter()
                .any(|l| l.product_id == "1234" && l.avatar_id == "edition-source")
        );
        let summary = crate::purchases::summary(&c, None).unwrap();
        assert_eq!(summary.groups[0].key, "avatar:edition-source");
        assert_eq!(summary.total_yen, 1700);
    }

    #[test]
    fn invalid_manual_choices_are_rejected_without_replacing_a_valid_choice() {
        let c = fixture();
        save(
            &c,
            "1234",
            &Choice {
                mode: "specific".into(),
                avatar_ids: vec!["lime".into()],
            },
        )
        .unwrap();
        for choice in [
            Choice {
                mode: "all".into(),
                avatar_ids: vec!["lime".into()],
            },
            Choice {
                mode: "specific".into(),
                avatar_ids: vec!["missing".into()],
            },
            Choice {
                mode: "specific".into(),
                avatar_ids: vec![],
            },
        ] {
            assert!(save(&c, "1234", &choice).is_err());
        }
        assert_eq!(
            Catalog::load(&c).unwrap().scope("1234").avatar_ids,
            ["lime"]
        );
    }
}
