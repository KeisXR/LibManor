pub use libmanor_domain::view::*;

/// The counts from a whole snapshot. The app reads them with `db::library_stats`, which must
/// give the same numbers; tests compare the two.
#[cfg(test)]
pub fn library_stats(snapshot: &Snapshot) -> crate::model::LibraryStats {
    use crate::model::LibraryStats;
    let unextracted = snapshot
        .products
        .iter()
        .filter(|product| product.category.is_none())
        .count() as u32;
    LibraryStats {
        products: snapshot.products.len() as u32,
        owned_avatars: snapshot
            .avatars
            .iter()
            .filter(|avatar| avatar.owned)
            .count() as u32,
        unextracted,
        unlinked_files: snapshot
            .files
            .iter()
            .filter(|file| file.linked_product_id.is_none())
            .count() as u32,
        registered_files: (snapshot
            .files
            .iter()
            .filter(|file| !file.is_dir && file.linked_product_id.is_some())
            .count()
            + snapshot
                .download_rows
                .iter()
                .filter(|row| {
                    row.local_path
                        .as_deref()
                        .is_some_and(|path| !path.is_empty())
                })
                .count()) as u32,
    }
}

/// The options from a whole snapshot. The app reads them with `db::product_options`, which must
/// give the same list; tests compare the two.
#[cfg(test)]
pub fn product_options(snapshot: &Snapshot) -> Vec<ProductOption> {
    let mut options: Vec<ProductOption> = snapshot
        .products
        .iter()
        .map(|product| ProductOption {
            booth_id: product.booth_id.clone(),
            title: product.title.clone(),
            shop: product.shop.clone(),
            category: product.category,
        })
        .collect();
    options.sort_by(|left, right| left.title.cmp(&right.title));
    options
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{
        Avatar, BaseBody, Category, DownloadFact, FilePlace, Link, LocalFile, PlacedDownload,
        Product, ProductFlag,
    };
    use std::collections::{BTreeSet, HashMap, HashSet};

    fn product(id: &str, title: &str, category: Option<Category>, generic: bool) -> Product {
        Product {
            booth_id: id.into(),
            title: title.into(),
            shop: "shop".into(),
            description_snippet: String::new(),
            url: format!("https://booth.pm/ja/items/{id}"),
            thumbnail_url: None,
            thumbnail_path: None,
            category,
            category_locked: false,
            genre: Some("other".into()),
            genre_locked: false,
            compatible_avatars: Vec::new(),
            unresolved_names: Vec::new(),
            is_generic: generic,
            confidence: Some(0.9),
            links_locked: false,
            user_confirmed: false,
            needs_review: false,
            imported_at: String::new(),
            updated_at: id.into(),
            extracted_at: Some("t".into()),
        }
    }

    fn avatar(id: &str, name: &str, base: Option<&str>) -> Avatar {
        Avatar {
            id: id.into(),
            display_name: name.into(),
            base_body: base.map(str::to_string),
            aliases: Vec::new(),
            is_builtin: true,
            owned: matches!(id, "lime" | "plum" | "manuka"),
            notes: String::new(),
            hero_image_path: None,
        }
    }

    fn link(product: &str, avatar: &str) -> Link {
        Link {
            product_id: product.into(),
            avatar_id: avatar.into(),
            source: "extracted".into(),
        }
    }

    // Compatibility fixtures own the full set; edition ownership itself is tested separately.
    fn with_full_sets(snapshot: &Snapshot) -> Snapshot {
        let mut result = snapshot.clone();
        for product in &result.products {
            result.purchased_editions.insert(
                product.booth_id.clone(),
                crate::purchased_editions::Choice {
                    mode: "all".into(),
                    avatar_ids: result
                        .links
                        .iter()
                        .filter(|l| l.product_id == product.booth_id)
                        .map(|l| l.avatar_id.clone())
                        .collect(),
                },
            );
        }
        result
    }

    fn sample() -> Snapshot {
        Snapshot {
            purchased_editions: HashMap::new(),
            manual_editions: HashMap::new(),
            products: vec![
                product("1", "ライム", Some(Category::Avatar), false),
                product("2", "プラム", Some(Category::Avatar), false),
                product("3", "マヌカ", Some(Category::Avatar), false),
                product("4", "ライム対応ワンピース", Some(Category::Outfit), false),
                product("5", "汎用ギミック", Some(Category::Gimmick), true),
                product("6", "しなの専用ヘア", Some(Category::Hair), false),
                product("7", "しなの専用ギミック", Some(Category::Gimmick), true),
            ],
            files: Vec::new(),
            avatars: vec![
                avatar("lime", "ライム", Some("komado")),
                avatar("plum", "プラム", Some("komado")),
                avatar("manuka", "マヌカ", None),
                avatar("shinano", "しなの", None),
            ],
            base_bodies: vec![BaseBody {
                id: "komado".into(),
                display_name: "あまとうさぎ共通素体".into(),
                note: "note".into(),
            }],
            links: vec![
                link("1", "lime"),
                link("2", "plum"),
                link("3", "manuka"),
                link("4", "lime"),
                link("6", "shinano"),
                link("7", "shinano"),
            ],
            variations: Vec::new(),
            download_rows: Vec::new(),
            placed_downloads: Vec::new(),
            product_flags: Vec::new(),
            default_account_id: "default".into(),
            file_watches: HashMap::new(),
            file_account_owners: HashMap::new(),
            file_account_downloads: HashMap::new(),
            account_badges: HashMap::new(),
            remote_configured: false,
            remote_checked: true,
            remote_reachable: false,
        }
    }

    fn item(id: &str, snapshot: &Snapshot) -> ItemView {
        products_by_ids(snapshot, &[id.to_string()]).pop().unwrap()
    }

    #[test]
    fn native_coverage_keeps_edition_and_shared_body_rules_from_avatar_details() {
        use serde_json::json;

        let mut snapshot = with_full_sets(&sample());
        let mut library = json!({
            "items": [{"id": "4"}, {"id": "5"}],
            "avatars": [{"id": "plum"}]
        });
        attach_native_coverage(&snapshot, &mut library);
        let outfit = &library["items"][0];
        assert_eq!(outfit["coverage"]["linked"], json!(["lime"]));
        assert_eq!(outfit["coverage"]["eligible"], json!(["lime", "plum"]));
        assert_eq!(outfit["coverage"]["inherited"], json!(["plum"]));
        assert_eq!(outfit["avatars"], json!(["ライム", "プラム"]));
        assert_eq!(library["avatars"][0]["bodyId"], "komado");
        assert_eq!(library["items"][1]["coverage"]["generic"], true);

        snapshot.products[3].category = Some(Category::Hair);
        attach_native_coverage(&snapshot, &mut library);
        let hair = &library["items"][0];
        assert_eq!(hair["coverage"]["eligible"], json!(["lime"]));
        assert_eq!(hair["coverage"]["inherited"], json!([]));

        snapshot.purchased_editions.remove("4");
        attach_native_coverage(&snapshot, &mut library);
        let unset = &library["items"][0];
        assert_eq!(unset["coverage"]["linked"], json!(["lime"]));
        assert_eq!(unset["coverage"]["unset"], json!(["lime"]));
        assert_eq!(unset["avatars"], json!([]));
    }

    #[test]
    fn the_side_panel_lists_an_avatar_like_its_detail_page_and_carries_no_paths() {
        let mut snapshot = with_full_sets(&sample());
        snapshot.products[0].thumbnail_path = Some("/data/thumbs/1.jpg".into());
        snapshot.products[1].thumbnail_url =
            Some("https://booth.pximg.net/61a3b2d7/i/2/plum.jpg".into());
        snapshot.products[2].thumbnail_url = Some("https://example.com/blocked.jpg".into());
        snapshot.products[3].genre = Some("outfit".into());
        snapshot.products[3].thumbnail_url =
            Some("https://booth.pximg.net/61a3b2d7/i/4/outfit.jpg".into());
        snapshot.products[4].thumbnail_url = Some("http://booth.pximg.net/insecure.jpg".into());
        let panel = panel_library(&snapshot);
        assert_eq!(panel.compatible_asset_ids, BTreeSet::from(["4"]));
        let avatars = panel.avatars;
        assert!(avatars.iter().find(|a| a.id == "lime").unwrap().owned);
        assert!(!avatars.iter().find(|a| a.id == "shinano").unwrap().owned);
        assert_eq!(
            avatars
                .iter()
                .map(|avatar| avatar.id.as_str())
                .collect::<Vec<_>>(),
            avatar_cards(&snapshot)
                .iter()
                .map(|card| card.id.as_str())
                .collect::<Vec<_>>()
        );
        let lime = avatars.iter().find(|avatar| avatar.id == "lime").unwrap();
        let plum_avatar = avatars.iter().find(|avatar| avatar.id == "plum").unwrap();
        let manuka = avatars.iter().find(|avatar| avatar.id == "manuka").unwrap();
        assert_eq!(lime.thumbnail_id.as_deref(), Some("1"));
        assert_eq!(lime.item_count, 1);
        assert_eq!(plum_avatar.thumbnail_id.as_deref(), Some("2"));
        assert_eq!(manuka.thumbnail_id, None);

        let sections = panel_avatar_sections(&snapshot, "lime").unwrap();
        let keys: Vec<&str> = sections
            .iter()
            .map(|section| section.key.as_str())
            .collect();
        assert_eq!(keys, ["avatar", "outfit", "generic"]);
        assert_eq!(sections[1].label, "衣装");
        assert!(sections[0].items[0].has_thumbnail && !sections[1].items[0].via_base_body);
        assert!(sections[1].items[0].has_thumbnail);
        assert!(!sections[2].items[0].has_thumbnail);
        // The shared body lists the same outfit on the sibling, marked as coming through the body.
        let plum = panel_avatar_sections(&snapshot, "plum").unwrap();
        assert!(
            plum.iter()
                .find(|section| section.key == "outfit")
                .unwrap()
                .items[0]
                .via_base_body
        );
        assert!(panel_avatar_sections(&snapshot, "nobody").is_none());
        let avatars_json = serde_json::to_string(&avatars).unwrap();
        let json = serde_json::to_string(&sections).unwrap();
        assert!(
            !avatars_json.contains("thumbs")
                && !avatars_json.contains("booth.pm")
                && !avatars_json.contains("pximg.net")
                && !json.contains("thumbs")
                && !json.contains("booth.pm")
                && !json.contains("pximg.net"),
            "no path or URL leaves the app"
        );
    }

    #[test]
    fn the_side_panel_matches_purchased_editions_and_shared_bodies_but_not_shared_hair() {
        let mut snapshot = with_full_sets(&sample());
        // ライム用を購入し、共通素体のプラムだけを所持。
        for avatar in &mut snapshot.avatars {
            avatar.owned = avatar.id == "plum";
        }
        assert_eq!(
            panel_library(&snapshot).compatible_asset_ids,
            BTreeSet::from(["4"])
        );
        snapshot.products[3].category = Some(Category::Hair);
        assert!(panel_library(&snapshot).compatible_asset_ids.is_empty());
        snapshot.avatars[0].owned = true;
        assert!(panel_library(&snapshot).compatible_asset_ids.contains("4"));
        snapshot.purchased_editions.remove("4");
        assert!(panel_library(&snapshot).compatible_asset_ids.is_empty());
    }

    #[test]
    fn the_side_panel_lists_a_kind_under_the_same_genres_as_the_asset_screen() {
        let mut snapshot = sample();
        snapshot.products[3].genre = Some("outfit".into());
        snapshot.products[4].genre = Some("gimmick".into());
        snapshot.products[5].genre = Some("hair".into());
        snapshot.products[6].genre = None;
        let all: Vec<String> = ["4", "5", "6", "7"]
            .iter()
            .map(|id| id.to_string())
            .collect();
        let sections = panel_kind_sections(&snapshot, crate::genre::ASSET_GENRES, &all);
        let keys: Vec<&str> = sections
            .iter()
            .map(|section| section.key.as_str())
            .collect();
        assert_eq!(keys, ["outfit", "hair", "gimmick", crate::genre::UNSET]);
        assert_eq!(sections[3].label, "ジャンル未設定");
        let counts = genre_products(&snapshot, crate::genre::ASSET_GENRES, &all, None).counts;
        for section in &sections {
            assert_eq!(
                counts.get(&section.key),
                Some(&(section.items.len() as u32)),
                "{}",
                section.key
            );
        }
    }

    #[test]
    fn edition_badge_only_marks_linked_items_whose_edition_is_unknown() {
        let snapshot = sample();
        // 対応先のある衣装で、対応版を判定できないもの（scope が無い）だけに付ける。
        assert!(item("4", &snapshot).edition_unset);
        assert!(
            !item("5", &snapshot).edition_unset,
            "a generic item with no avatar has no edition to choose"
        );
        assert!(
            !item("1", &snapshot).edition_unset,
            "an avatar body is not an edition"
        );
        let full = with_full_sets(&snapshot);
        assert!(
            !item("4", &full).edition_unset,
            "a known edition is not marked"
        );
        let mut unknown = snapshot.clone();
        unknown
            .purchased_editions
            .insert("4".into(), crate::purchased_editions::Choice::unknown());
        assert!(item("4", &unknown).edition_unset);
    }

    #[test]
    fn shared_base_shows_outfit_without_owning_unrelated_avatars() {
        let snapshot = sample();
        let cards = avatar_cards(&with_full_sets(&snapshot));
        let ids: HashSet<_> = cards.iter().map(|card| card.id.as_str()).collect();
        assert_eq!(ids, HashSet::from(["lime", "plum", "manuka", "shinano"]));
        assert!(cards.iter().find(|card| card.id == "lime").unwrap().owned);
        assert!(
            !cards
                .iter()
                .find(|card| card.id == "shinano")
                .unwrap()
                .owned
        );

        let lime = avatar_detail(&with_full_sets(&snapshot), "lime").unwrap();
        assert!(lime.sections.iter().any(|section| {
            section.category == "outfit"
                && section
                    .items
                    .iter()
                    .any(|item| item.booth_id == "4" && !item.via_base_body)
        }));
        assert!(lime.generic_items.iter().any(|item| item.booth_id == "5"));
        assert!(!lime.generic_items.iter().any(|item| item.booth_id == "7"));
        assert!(lime.siblings.iter().any(|sibling| sibling.id == "plum"));

        let plum = avatar_detail(&with_full_sets(&snapshot), "plum").unwrap();
        let outfit = plum
            .sections
            .iter()
            .flat_map(|section| &section.items)
            .find(|item| item.booth_id == "4")
            .unwrap();
        assert!(outfit.via_base_body);

        let manuka = avatar_detail(&with_full_sets(&snapshot), "manuka").unwrap();
        assert!(
            !manuka
                .sections
                .iter()
                .flat_map(|section| &section.items)
                .any(|item| item.booth_id == "4" || item.booth_id == "6")
        );
        assert!(manuka.generic_items.iter().any(|item| item.booth_id == "5"));
    }

    #[test]
    fn hair_requires_a_direct_avatar_link_even_with_a_shared_body() {
        let mut snapshot = sample();
        snapshot.products.extend([
            product("20", "ライム専用ヘア", Some(Category::Hair), false),
            product("21", "ライム・プラム対応ヘア", Some(Category::Hair), false),
            product("22", "汎用ヘア", Some(Category::Hair), true),
            product(
                "23",
                "ライムに結び付いた汎用ヘア",
                Some(Category::Hair),
                true,
            ),
        ]);
        snapshot.links.extend([
            link("20", "lime"),
            link("21", "lime"),
            link("21", "plum"),
            link("23", "lime"),
        ]);

        for (id, expected) in [("lime", vec!["20", "21", "23"]), ("plum", vec!["21"])] {
            let detail = avatar_detail(&with_full_sets(&snapshot), id).unwrap();
            let hair = detail
                .sections
                .iter()
                .find(|section| section.category == "hair")
                .unwrap();
            let mut ids: Vec<_> = hair
                .items
                .iter()
                .map(|item| item.booth_id.as_str())
                .collect();
            ids.sort();
            assert_eq!(ids, expected, "{id}");
            assert!(hair.items.iter().all(|item| !item.via_base_body));
            assert!(
                detail
                    .generic_items
                    .iter()
                    .any(|item| item.booth_id == "22")
            );
            let cards = avatar_cards(&with_full_sets(&snapshot));
            assert_eq!(
                cards.iter().find(|card| card.id == id).unwrap().hair_count,
                expected.len() as u32
            );
        }
        // Clothes still follow the shared body.
        let plum = avatar_detail(&with_full_sets(&snapshot), "plum").unwrap();
        assert!(
            plum.sections
                .iter()
                .flat_map(|section| &section.items)
                .any(|item| item.booth_id == "4" && item.via_base_body)
        );
    }

    #[test]
    fn owned_body_includes_download_rows() {
        let mut snapshot = sample();
        snapshot.remote_configured = true;
        snapshot.placed_downloads.push(PlacedDownload {
            booth_id: "1".into(),
            variation: String::new(),
            filename: "body.unitypackage".into(),
            size_bytes: Some(12),
            state: FilePlace::Missing,
            local_path: None,
            remote_path: None,
            downloadable_id: None,
        });
        let lime = avatar_detail(&with_full_sets(&snapshot), "lime").unwrap();
        let body = lime
            .owned_products
            .iter()
            .find(|item| item.booth_id == "1")
            .unwrap();
        assert_eq!(body.category, Some(Category::Avatar));
        assert!(!body.via_base_body);
        assert!(body.remote_configured);
        assert_eq!(body.downloads.len(), 1);
        assert_eq!(body.downloads[0].filename, "body.unitypackage");
        assert_eq!(body.downloads[0].state, FilePlace::Missing);
        assert!(
            lime.sections
                .iter()
                .flat_map(|section| &section.items)
                .all(|item| item.booth_id != "1")
        );
    }

    #[test]
    fn worlds_stay_in_the_world_library_and_never_create_avatar_entries() {
        let mut snapshot = sample();
        snapshot
            .avatars
            .push(avatar("world-only", "ワールド専用の名前", None));
        for (id, title, generic) in [
            ("8", "汎用ワールド", true),
            ("10", "対応付きワールド", false),
            ("11", "ワールドだけ", true),
        ] {
            snapshot
                .products
                .push(product(id, title, Some(Category::World), generic));
        }
        snapshot
            .links
            .extend([link("10", "lime"), link("11", "world-only")]);
        snapshot
            .products
            .push(product("9", "表情ギミック", Some(Category::Gimmick), false));
        snapshot.links.push(link("9", "lime"));
        for id in ["lime", "plum", "manuka", "world-only"] {
            let detail = avatar_detail(&with_full_sets(&snapshot), id).unwrap();
            assert!(
                detail
                    .sections
                    .iter()
                    .all(|section| section.category != "world")
            );
            assert!(
                detail
                    .generic_items
                    .iter()
                    .all(|item| item.category != Some(Category::World))
            );
            assert!(
                detail
                    .unsupported_outfits
                    .iter()
                    .all(|item| item.category != Some(Category::World))
            );
        }
        let lime = avatar_detail(&with_full_sets(&snapshot), "lime").unwrap();
        assert!(
            lime.sections
                .iter()
                .any(|section| section.category == "gimmick"
                    && section.items.iter().any(|item| item.booth_id == "9"))
        );
        assert!(lime.generic_items.iter().any(|item| item.booth_id == "5"));
        assert!(
            avatar_cards(&with_full_sets(&snapshot))
                .iter()
                .all(|card| card.id != "world-only")
        );
        let worlds = products_by_ids(&snapshot, &["8".into(), "10".into(), "11".into()]);
        assert_eq!(worlds.len(), 3);
        assert!(
            worlds
                .iter()
                .all(|item| item.category == Some(Category::World))
        );
    }

    #[test]
    fn other_outfits_are_separate_from_direct_shared_body_and_generic_matches() {
        let mut snapshot = sample();
        for (id, title, category, generic) in [
            ("12", "マヌカ専用衣装", Some(Category::Outfit), false),
            ("13", "複数アバター対応衣装", Some(Category::Outfit), false),
            ("14", "対応先未登録の衣装", Some(Category::Outfit), false),
            ("15", "汎用衣装", Some(Category::Outfit), true),
            ("16", "しなの用の汎用衣装", Some(Category::Outfit), true),
            ("17", "未分類の商品", None, false),
            ("18", "その他の商品", Some(Category::Other), false),
        ] {
            snapshot
                .products
                .push(product(id, title, category, generic));
        }
        snapshot.links.extend([
            link("12", "manuka"),
            link("13", "lime"),
            link("13", "manuka"),
            link("16", "shinano"),
        ]);
        for id in ["lime", "plum"] {
            let detail = avatar_detail(&with_full_sets(&snapshot), id).unwrap();
            let ids: HashSet<_> = detail
                .unsupported_outfits
                .iter()
                .map(|item| item.booth_id.as_str())
                .collect();
            assert_eq!(ids, HashSet::from(["12", "14", "16"]));
            assert!(
                detail
                    .unsupported_outfits
                    .iter()
                    .all(|item| !item.via_base_body)
            );
            let supported: HashSet<_> = detail
                .sections
                .iter()
                .flat_map(|section| &section.items)
                .map(|item| item.booth_id.as_str())
                .collect();
            assert!(supported.contains("4") && supported.contains("13"));
            assert!(
                detail
                    .generic_items
                    .iter()
                    .any(|item| item.booth_id == "15")
            );
            let card = avatar_cards(&with_full_sets(&snapshot))
                .into_iter()
                .find(|card| card.id == id)
                .unwrap();
            assert_eq!(card.outfit_count, 2);
        }
        let manuka = avatar_detail(&with_full_sets(&snapshot), "manuka").unwrap();
        let ids: HashSet<_> = manuka
            .unsupported_outfits
            .iter()
            .map(|item| item.booth_id.as_str())
            .collect();
        assert_eq!(ids, HashSet::from(["4", "14", "16"]));
        assert_eq!(
            snapshot
                .links
                .iter()
                .filter(|link| link.product_id == "12")
                .map(|link| link.avatar_id.as_str())
                .collect::<Vec<_>>(),
            vec!["manuka"]
        );
    }

    #[test]
    fn unsupported_outfits_have_stable_title_and_id_order() {
        let mut snapshot = sample();
        snapshot
            .products
            .retain(|item| item.category != Some(Category::Outfit));
        for (id, title) in [("c", "B outfit"), ("b", "A outfit"), ("a", "A outfit")] {
            snapshot
                .products
                .push(product(id, title, Some(Category::Outfit), false));
        }
        let detail = avatar_detail(&with_full_sets(&snapshot), "lime").unwrap();
        assert_eq!(
            detail
                .unsupported_outfits
                .iter()
                .map(|item| item.booth_id.as_str())
                .collect::<Vec<_>>(),
            vec!["a", "b", "c"]
        );
    }

    #[test]
    fn genre_products_count_every_genre_of_the_kind_and_list_only_the_selected_one() {
        let mut snapshot = sample();
        snapshot.products[3].genre = Some("outfit".into());
        snapshot.products[4].genre = Some("gimmick".into());
        snapshot.products[5].genre = Some("hair".into());
        snapshot.products[6].genre = None;
        let all: Vec<String> = ["4", "5", "6", "7"]
            .iter()
            .map(|id| id.to_string())
            .collect();
        let result = genre_products(&snapshot, crate::genre::ASSET_GENRES, &all, Some("hair"));
        assert_eq!(result.total, 4);
        assert_eq!(result.counts.get("outfit"), Some(&1));
        assert_eq!(result.counts.get("gimmick"), Some(&1));
        assert_eq!(result.counts.get("hair"), Some(&1));
        assert_eq!(result.counts.get(crate::genre::UNSET), Some(&1));
        assert_eq!(result.counts.values().sum::<u32>(), 4);

        snapshot.products[3].genre = Some("skybox".into());
        let world = genre_products(
            &snapshot,
            crate::genre::WORLD_GENRES,
            &all,
            Some("lighting_postprocess"),
        );
        assert_eq!(world.counts.get("skybox"), Some(&1));
        assert_eq!(world.counts.get(crate::genre::UNSET), Some(&3));
        assert!(world.items.is_empty());
        assert_eq!(
            result
                .items
                .iter()
                .map(|item| item.booth_id.as_str())
                .collect::<Vec<_>>(),
            vec!["6"]
        );
    }

    fn flag(id: &str, free: bool) -> ProductFlag {
        ProductFlag {
            booth_id: id.into(),
            is_free: Some(free),
            is_adult: None,
            unpublished: None,
            purchased: false,
            purchase_unverified: false,
        }
    }

    fn local_file(id: &str, filename: &str, is_dir: bool) -> LocalFile {
        LocalFile {
            path: format!("C:\\Assets\\{filename}"),
            filename: filename.into(),
            is_dir,
            size: 8,
            linked_product_id: Some(id.into()),
            candidate_product_id: Some(id.into()),
            match_score: 1.0,
            link_source: Some("auto".into()),
        }
    }

    fn placed(id: &str, filename: &str, state: FilePlace) -> PlacedDownload {
        PlacedDownload {
            booth_id: id.into(),
            variation: String::new(),
            filename: filename.into(),
            size_bytes: Some(8),
            state,
            local_path: if state == FilePlace::Local {
                Some(format!("C:\\Assets\\{filename}"))
            } else {
                None
            },
            remote_path: if state == FilePlace::Remote {
                Some(format!("\\\\nas\\{id}\\{filename}"))
            } else {
                None
            },
            downloadable_id: None,
        }
    }

    #[test]
    fn undownloaded_free_products_leave_their_genre_until_a_local_copy_or_a_manual_move() {
        let mut snapshot = sample();
        for (id, title, category, genre) in [
            (
                "30",
                "未入手の無料小物",
                Category::Accessory,
                Some("accessory"),
            ),
            (
                "31",
                "手元の無料小物",
                Category::Accessory,
                Some("accessory"),
            ),
            ("32", "手動の無料小物", Category::Outfit, Some("outfit")),
            (
                "33",
                "未入手の無料ワールド",
                Category::World,
                Some("furniture_props"),
            ),
            ("34", "ジャンルなしの無料", Category::Gimmick, None),
            ("35", "リモートだけの無料", Category::Hair, Some("hair")),
            ("36", "記録だけの無料", Category::Gimmick, Some("gimmick")),
            (
                "37",
                "フォルダだけの無料",
                Category::Accessory,
                Some("accessory"),
            ),
        ] {
            let mut row = product(id, title, Some(category), false);
            row.genre = genre.map(str::to_string);
            snapshot.products.push(row);
        }
        snapshot
            .products
            .iter_mut()
            .find(|row| row.booth_id == "32")
            .unwrap()
            .category_locked = true;
        snapshot
            .products
            .iter_mut()
            .find(|row| row.booth_id == "32")
            .unwrap()
            .genre_locked = true;
        snapshot.product_flags = ["30", "31", "32", "33", "34", "35", "36", "37"]
            .into_iter()
            .map(|id| flag(id, true))
            .collect();
        snapshot.placed_downloads = vec![
            placed("31", "local.zip", FilePlace::Local),
            placed("35", "remote.zip", FilePlace::Remote),
        ];
        snapshot.download_rows.push(DownloadFact {
            booth_id: "36".into(),
            variation: String::new(),
            filename: "saved.unitypackage".into(),
            size_bytes: Some(4),
            downloaded: true,
            local_path: Some("C:\\Assets\\saved.unitypackage".into()),
            downloadable_id: None,
        });
        snapshot.files.push(local_file("37", "folder", true));

        let asset_ids: Vec<String> = ["30", "31", "32", "34", "35", "36", "37"]
            .into_iter()
            .map(str::to_string)
            .collect();
        let free = genre_products(
            &snapshot,
            crate::genre::ASSET_GENRES,
            &asset_ids,
            Some(crate::genre::FREE),
        );
        assert_eq!(free.counts.get(crate::genre::FREE), Some(&3));
        assert_eq!(free.counts.get("accessory"), Some(&2));
        assert_eq!(free.counts.get("outfit"), Some(&1));
        assert_eq!(free.counts.get("hair"), None);
        assert_eq!(free.counts.get("gimmick"), Some(&1));
        assert_eq!(free.counts.get(crate::genre::UNSET), None);
        assert_eq!(free.counts.values().sum::<u32>(), free.total);
        assert_eq!(
            free.items
                .iter()
                .map(|item| item.booth_id.as_str())
                .collect::<Vec<_>>(),
            vec!["30", "34", "35"]
        );
        assert!(free.items.iter().all(|item| item.is_free));

        let accessory = genre_products(
            &snapshot,
            crate::genre::ASSET_GENRES,
            &asset_ids,
            Some("accessory"),
        );
        assert_eq!(
            accessory
                .items
                .iter()
                .map(|item| item.booth_id.as_str())
                .collect::<Vec<_>>(),
            vec!["31", "37"]
        );
        let outfit = genre_products(
            &snapshot,
            crate::genre::ASSET_GENRES,
            &asset_ids,
            Some("outfit"),
        );
        assert_eq!(outfit.items[0].booth_id, "32");
        assert!(outfit.items[0].classification_pinned);
        let gimmick = genre_products(
            &snapshot,
            crate::genre::ASSET_GENRES,
            &asset_ids,
            Some("gimmick"),
        );
        assert_eq!(gimmick.items[0].booth_id, "36");
        let hair = genre_products(
            &snapshot,
            crate::genre::ASSET_GENRES,
            &asset_ids,
            Some("hair"),
        );
        assert!(hair.items.is_empty());

        let everyone = genre_products(&snapshot, crate::genre::ASSET_GENRES, &asset_ids, None);
        assert_eq!(everyone.total, 7);
        assert_eq!(everyone.items.len(), 7);
        assert!(everyone.items.iter().any(|item| item.booth_id == "30"));

        let worlds = genre_products(
            &snapshot,
            crate::genre::WORLD_GENRES,
            &["33".to_string()],
            Some(crate::genre::FREE),
        );
        assert_eq!(worlds.counts.get(crate::genre::FREE), Some(&1));
        assert_eq!(worlds.counts.get("furniture_props"), None);
        assert_eq!(worlds.items[0].booth_id, "33");
        assert_eq!(worlds.items[0].category, Some(Category::World));
    }

    #[test]
    fn downloads_order_new_and_higher_downloadable_ids_first_and_mark_superseded_missing_rows() {
        let mut snapshot = sample();
        snapshot.download_rows = vec![
            DownloadFact {
                booth_id: "1".into(),
                variation: String::new(),
                filename: "MochiFitter73r.zip".into(),
                size_bytes: Some(10),
                downloaded: false,
                local_path: None,
                downloadable_id: Some("9871769".into()),
            },
            DownloadFact {
                booth_id: "1".into(),
                variation: String::new(),
                filename: "MochiFitter74r.zip".into(),
                size_bytes: Some(10),
                downloaded: false,
                local_path: None,
                downloadable_id: Some("9992758".into()),
            },
            DownloadFact {
                booth_id: "1".into(),
                variation: String::new(),
                filename: "MochiFitter75r.zip".into(),
                size_bytes: Some(10),
                downloaded: false,
                local_path: None,
                downloadable_id: Some("10050000".into()),
            },
        ];
        snapshot.file_watches.insert(
            "1".into(),
            crate::asset_updates::ProductFileWatch {
                new_files: HashSet::from(["10050000".into()]),
                current_files: Some(HashSet::from(["9992758".into(), "10050000".into()])),
            },
        );
        let rows = item("1", &snapshot).downloads;
        assert_eq!(
            rows.iter().map(|r| r.filename.as_str()).collect::<Vec<_>>(),
            vec![
                "MochiFitter75r.zip",
                "MochiFitter74r.zip",
                "MochiFitter73r.zip"
            ]
        );
        assert!(rows[0].is_new);
        assert!(!rows[0].superseded);
        assert!(!rows[1].is_new);
        assert!(!rows[1].superseded);
        assert!(rows[2].superseded);
    }

    #[test]
    fn a_vanished_file_is_replaced_by_the_new_files_of_its_product_and_variation() {
        let fact = |variation: &str, filename: &str, id: &str| DownloadFact {
            booth_id: "1".into(),
            variation: variation.into(),
            filename: filename.into(),
            size_bytes: Some(10),
            downloaded: false,
            local_path: None,
            downloadable_id: Some(id.into()),
        };
        let mut snapshot = sample();
        snapshot.download_rows = vec![
            fact("A", "Outfit_A_v1.zip", "100001"),
            fact("A", "Outfit_A_v2.zip", "100011"),
            fact("B", "Outfit_B_v2.zip", "100012"),
        ];
        snapshot.file_watches.insert(
            "1".into(),
            crate::asset_updates::ProductFileWatch {
                new_files: HashSet::from(["100011".into(), "100012".into()]),
                current_files: Some(HashSet::from(["100011".into(), "100012".into()])),
            },
        );
        let request = |variation: &str, _filename: &str| UpdateRequest {
            booth_id: "1".into(),
            variation: variation.into(),
            account_id: None,
            generation: None,
        };
        let names = |targets: Vec<UpdateTarget>| {
            targets.into_iter().map(|t| t.filename).collect::<Vec<_>>()
        };

        assert_eq!(
            names(update_download_targets(
                &snapshot,
                &[request("A", "Outfit_A_v1.zip")]
            )),
            vec!["Outfit_A_v2.zip"]
        );
        // The variation was renamed: every new file of the product.
        let mut renamed = names(update_download_targets(
            &snapshot,
            &[request("旧", "Outfit_v1.zip")],
        ));
        renamed.sort();
        assert_eq!(renamed, vec!["Outfit_A_v2.zip", "Outfit_B_v2.zip"]);
        // Two requests for the same file give it once; unknown products give nothing.
        let twice = [
            request("A", "Outfit_A_v1.zip"),
            request("A", "Outfit_A_v1.zip"),
        ];
        assert_eq!(update_download_targets(&snapshot, &twice).len(), 1);
        let other = UpdateRequest {
            booth_id: "999999".into(),
            variation: String::new(),
            account_id: None,
            generation: None,
        };
        assert!(update_download_targets(&snapshot, &[other]).is_empty());

        // Nothing new was found: nothing to receive again.
        snapshot.file_watches.clear();
        assert!(update_download_targets(&snapshot, &[request("A", "Outfit_A_v1.zip")]).is_empty());
    }

    #[test]
    fn available_local_files_counts_both_booth_downloads_and_scanned_extras() {
        let mut snapshot = sample();
        let target = product("1000", "衣装", Some(Category::Outfit), false);
        snapshot.products.push(target);
        snapshot.download_rows.push(DownloadFact {
            booth_id: "1000".into(),
            variation: String::new(),
            filename: "outfit.zip".into(),
            size_bytes: Some(100),
            downloaded: true,
            local_path: Some("L/1000/outfit.zip".into()),
            downloadable_id: Some("9001".into()),
        });
        snapshot.placed_downloads.push(PlacedDownload {
            booth_id: "1000".into(),
            variation: String::new(),
            filename: "outfit.zip".into(),
            size_bytes: Some(100),
            downloadable_id: Some("9001".into()),
            state: FilePlace::Local,
            local_path: Some("L/1000/outfit.zip".into()),
            remote_path: None,
        });
        snapshot.files.push(LocalFile {
            path: "L/1000/outfit.zip".into(),
            filename: "outfit.zip".into(),
            is_dir: false,
            size: 100,
            linked_product_id: Some("1000".into()),
            candidate_product_id: None,
            match_score: 1.0,
            link_source: Some("auto".into()),
        });
        snapshot.files.push(LocalFile {
            path: "L/1000/bonus.unitypackage".into(),
            filename: "bonus.unitypackage".into(),
            is_dir: false,
            size: 50,
            linked_product_id: Some("1000".into()),
            candidate_product_id: None,
            match_score: 1.0,
            link_source: Some("auto".into()),
        });
        let item = item("1000", &snapshot);
        assert_eq!(
            item.local_file_count, 1,
            "scanned duplicate of download row stays deduplicated for card list"
        );
        assert_eq!(
            available_local_file_count(&item),
            2,
            "Unity bridge sees both downloaded and extra local files"
        );
    }
}
