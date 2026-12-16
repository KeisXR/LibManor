use super::*;

const ID: &str = "7777001";

fn imported(
    title: &str,
    description: &str,
    category: Option<(i64, &str)>,
    tags: &[&str],
) -> Connection {
    let mut connection = open_memory().unwrap();
    let mut item = serde_json::json!({
        "boothId": ID, "title": title, "description": description, "tags": tags,
    });
    if let Some((id, name)) = category {
        item["category"] = serde_json::json!({"id": id, "name": name});
    }
    import_export_json(&mut connection, &item.to_string()).unwrap();
    connection
}

fn expect(connection: &Connection, category: Category, genre: &str) {
    let product = require_product(connection, ID).unwrap();
    assert_eq!(product.category, Some(category), "{}", product.title);
    assert_eq!(product.genre.as_deref(), Some(genre), "{}", product.title);
}

#[test]
fn extension_download_with_listed_avatars_uses_booth_category_before_text() {
    // 商品ページのパンくずはカテゴリ名だけの場合がある。対応一覧があると
    // インポート時点で分類済みになり、その後の「未分類を分類」には回らない。
    let item = serde_json::json!({
        "boothId": ID, "title": "【期間限定無料配布】【2アバター対応】見本",
        "category": {"name": "3D衣装", "parent": {"name": "3Dモデル"}},
        "descriptionSnippet": "対応アバター\nライム\nしなの\n基本仕様\n使用シェーダーは lilToon です。",
        "downloads": [{"filename": "sample.zip", "downloadableId": "555555"}],
        "isFree": true,
    });
    let mut connection = open_memory().unwrap();
    let export = crate::browser::export_json(serde_json::json!([item]));
    import_export_json_for_origin(&mut connection, &export, false, ImportOrigin::Extension)
        .unwrap();
    expect(&connection, Category::Outfit, "outfit");
    let product = require_product(&connection, ID).unwrap();
    assert_eq!(product.compatible_avatars, ["ライム", "しなの"]);
    assert!(product.extracted_at.is_some());

    let mut single = open_memory().unwrap();
    extension_import_product(&mut single, &item.to_string()).unwrap();
    let suggestion = product_genre_suggestion(&single, ID).unwrap();
    assert_eq!(suggestion.genre.as_deref(), Some("outfit"));

    // カテゴリだけを手動で固定した場合も、再取得で BOOTH の分類に戻さない。
    single
        .execute(
            "UPDATE products SET category = 'hair', category_locked = 1 WHERE booth_id = ?1",
            [ID],
        )
        .unwrap();
    extension_import_product(&mut single, &item.to_string()).unwrap();
    assert_eq!(
        require_product(&single, ID).unwrap().category,
        Some(Category::Hair)
    );
}

fn extract_gimmick(connection: &mut Connection, genre: &str) {
    apply_extraction(
        connection,
        ID,
        &Extraction {
            category: Category::Gimmick,
            genre: Some(genre.into()),
            compatible_avatars: vec![],
            is_generic: false,
            confidence: 0.95,
        },
        0.6,
    )
    .unwrap();
}

#[test]
fn explicit_world_use_in_a_gimmick_description_survives_both_save_paths() {
    for description in [
        "UdonSharpを使用したワールド用ギミックです。",
        "UdonSharpを使用しています。",
        "ワールド用ギミックです。",
        "World Prefabとして使用するギミックです。",
        "A gimmick for VRChat worlds.",
    ] {
        for category in [
            None,
            Some((215, "3Dツール・システム")),
            Some((201, "ソフトウェア")),
        ] {
            let mut connection = imported("表示ギミック", description, category, &[]);
            if category.is_some() {
                assert!(apply_booth_settlement(&mut connection, ID).unwrap());
            } else {
                extract_gimmick(&mut connection, "gimmick");
            }
            expect(&connection, Category::World, "world_gimmick");
        }
    }
    let mut connection = imported(
        "撫で音ギミック",
        "影シェーダーを同梱。お試しワールド https://vrchat.com/home/world/wrld_example",
        Some((215, "3Dツール・システム")),
        &[],
    );
    assert!(apply_booth_settlement(&mut connection, ID).unwrap());
    expect(&connection, Category::Gimmick, "gimmick");
}

#[test]
fn mochifitter_compatibility_keeps_settled_wearables_out_of_tools() {
    for (title, id, name, category, genre) in [
        (
            "もちふぃった～対応 パーカー",
            209,
            "3D衣装",
            Category::Outfit,
            "outfit",
        ),
        (
            "Mochifitter対応 ショートヘア",
            230,
            "3D髪型",
            Category::Hair,
            "hair",
        ),
        (
            "もちふぃった～変換プロファイル",
            215,
            "3Dツール・システム",
            Category::Other,
            "tool_editor",
        ),
    ] {
        let mut connection = imported(title, "対応データです。", Some((id, name)), &[]);
        assert!(apply_booth_settlement(&mut connection, ID).unwrap());
        expect(&connection, category, genre);
    }
}

#[test]
fn placement_does_not_replace_a_specific_world_asset_genre() {
    for (title, description, tags, genre) in [
        (
            "ワールド用ベッド",
            "ワールドに配置できる家具です。",
            vec!["家具"],
            "furniture_props",
        ),
        (
            "お部屋セット",
            "ワールドに配置できます。",
            vec!["家具"],
            "furniture_props",
        ),
        (
            "ワールド用Skybox",
            "ワールドに配置できます。",
            vec!["Skybox"],
            "skybox",
        ),
        (
            "ワールド用シェーダー",
            "ワールドに配置できます。",
            vec!["シェーダー"],
            "world_shader",
        ),
    ] {
        let mut connection = imported(title, description, Some((211, "3D環境・ワールド")), &tags);
        assert!(apply_booth_settlement(&mut connection, ID).unwrap());
        expect(&connection, Category::World, genre);
    }
    let (category, genre) = crate::classifier::classify_listing(
        "ワールド用ベッド",
        "",
        "ワールドに配置できる家具です。",
    );
    assert_eq!(
        (category, genre.as_str()),
        (Category::World, "furniture_props")
    );
}

#[test]
fn gpu_particles_need_world_use_before_leaving_the_avatar_side() {
    for title in ["アバター用GPUパーティクル", "Avatar GPU Particle"] {
        let mut connection = imported(title, "アバターに取り付けるエフェクトです。", None, &[]);
        extract_gimmick(&mut connection, "particle_effect");
        expect(&connection, Category::Gimmick, "particle_effect");
    }
    let mut connection = imported(
        "GPU Snow - GPU Particle Volumes",
        "ワールド用のGPU雪パーティクル。シェーダーを同梱。",
        Some((215, "3Dツール・システム")),
        &[],
    );
    assert!(apply_booth_settlement(&mut connection, ID).unwrap());
    expect(&connection, Category::World, "tool_other");
}

#[test]
fn animation_in_the_title_keeps_the_motion_genre() {
    for title in ["まばたきアニメーションギミック", "Blink Animation Gimmick"] {
        let mut connection = imported(
            title,
            "まばたきモーションです。",
            Some((216, "3Dモーション・アニメーション")),
            &[],
        );
        assert!(apply_booth_settlement(&mut connection, ID).unwrap());
        expect(&connection, Category::Gimmick, "expression_animation");
    }
}

#[test]
fn version_seven_classifications_can_be_reclassified_without_changing_manual_locks() {
    let mut connection = imported(
        "もちふぃった～対応 パーカー",
        "衣装です。",
        Some((209, "3D衣装")),
        &[],
    );
    assert!(apply_booth_settlement(&mut connection, ID).unwrap());
    connection
        .execute(
            "UPDATE products SET classifier_version = 7 WHERE booth_id = ?1",
            [ID],
        )
        .unwrap();
    assert_eq!(
        products_for_extract(&connection, ExtractTarget::Stale)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(classification_status(&connection).unwrap().stale_count, 1);
    assert!(apply_booth_settlement(&mut connection, ID).unwrap());
    expect(&connection, Category::Outfit, "outfit");
    assert!(
        products_for_extract(&connection, ExtractTarget::Stale)
            .unwrap()
            .is_empty()
    );

    move_product_genre(&mut connection, ID, "asset", "tool_editor").unwrap();
    connection
        .execute(
            "UPDATE products SET classifier_version = 7 WHERE booth_id = ?1",
            [ID],
        )
        .unwrap();
    assert!(
        products_for_extract(&connection, ExtractTarget::Stale)
            .unwrap()
            .is_empty()
    );
    assert!(!apply_booth_settlement(&mut connection, ID).unwrap());
    expect(&connection, Category::Other, "tool_editor");
}

#[test]
fn clothing_with_texture_word_or_shoe_tags_stays_outfit() {
    // 衣装タイトルに Multi-texture が入ってもテクスチャに誤分類されない
    for category in [Some((209, "3D衣装")), None] {
        let mut connection = imported(
            "【マリシア・しなの対応】Multi-texture MA-1 Jacket",
            "MA-1ジャケットの3D衣装です。",
            category,
            &["衣装", "ジャケット"],
        );
        if category.is_some() {
            assert!(apply_booth_settlement(&mut connection, ID).unwrap());
        } else {
            let extraction = crate::classifier::rule_extraction(
                "【マリシア・しなの対応】Multi-texture MA-1 Jacket",
                "MA-1ジャケットの3D衣装です。",
            );
            apply_extraction(&mut connection, ID, &extraction, 0.6).unwrap();
        }
        expect(&connection, Category::Outfit, "outfit");
    }

    // フル衣装セットに靴下・シューズタグが混在しても shoes_socks にならない
    let mut fullset = imported(
        "【期間限定無料配布】Sample Casual for Chilltime【マリシア・しなの対応】",
        "ゆったりフーディでホリデーカジュアル！",
        Some((209, "3D衣装")),
        &[
            "パーカー",
            "衣装",
            "靴下",
            "シューズ",
            "Shoes",
            "フーディー",
        ],
    );
    assert!(apply_booth_settlement(&mut fullset, ID).unwrap());
    expect(&fullset, Category::Outfit, "outfit");

    // 靴単体は shoes_socks のまま
    let mut shoes = imported(
        "サンプルスニーカー",
        "靴の3Dモデルです。",
        Some((209, "3D衣装")),
        &["靴", "スニーカー"],
    );
    assert!(apply_booth_settlement(&mut shoes, ID).unwrap());
    expect(&shoes, Category::Outfit, "shoes_socks");
}

#[test]
fn sound_effects_and_hair_gradient_textures_follow_chosen_categories() {
    let mut audio = imported(
        "自然の環境音｜Ambient (Rainy)",
        "作品の空間や状況を伝える環境音です。",
        Some((124, "効果音")),
        &["効果音", "環境音", "ambient"],
    );
    assert!(apply_booth_settlement(&mut audio, ID).unwrap());
    expect(&audio, Category::World, "audio_bgm");

    let mut hair_grad = imported(
        "【ソルト専用】ふんわりヘアグラデーション For salt",
        "グラデーションヘアテクスチャマスクです。",
        Some((214, "3Dテクスチャ")),
        &["テクスチャ", "髪型", "Salt"],
    );
    assert!(!apply_booth_settlement(&mut hair_grad, ID).unwrap());
    let extraction = crate::classifier::rule_extraction(
        "【ソルト専用】ふんわりヘアグラデーション For salt",
        "グラデーションヘアテクスチャマスクです。",
    );
    apply_extraction(&mut hair_grad, ID, &extraction, 0.6).unwrap();
    expect(&hair_grad, Category::Hair, "hair");
}

#[test]
fn specific_non_outfit_titles_override_booth_category_safely() {
    let cases = [
        (
            "【髪型】ActiveWolf（まめひなた対応）",
            "対応した髪型データです。",
            (209, "3D衣装"),
            vec!["VRChat"],
            Category::Hair,
            "hair",
        ),
        (
            "【複数アバター対応】MiuLongHair",
            "ロングヘアです。",
            (209, "3D衣装"),
            vec!["髪型"],
            Category::Hair,
            "hair",
        ),
        (
            "【無料】てんしのついんてーる",
            "ツインテールの部分だけです。",
            (209, "3D衣装"),
            vec!["ツインテール", "髪型"],
            Category::Hair,
            "hair",
        ),
        (
            "【ナユ対応】SAMPLE EYE",
            "ナユ対応のアイテクスチャデータです。",
            (209, "3D衣装"),
            vec!["アイテクスチャ", "eye texture"],
            Category::Texture,
            "eye_texture",
        ),
        (
            "Boston Glasses【Lapwing対応】",
            "細身な眼鏡を作りました。",
            (209, "3D衣装"),
            vec!["眼鏡"],
            Category::Accessory,
            "accessory",
        ),
        (
            "【VRChat想定】Cat Ring",
            "猫をモチーフにした指輪です。",
            (209, "3D衣装"),
            vec!["指輪", "リング"],
            Category::Accessory,
            "accessory",
        ),
        (
            "Lapwing - Face Tracking Add-on",
            "A face tracking Add-on.",
            (217, "3D装飾品"),
            vec!["FaceTracking"],
            Category::Gimmick,
            "expression_animation",
        ),
        (
            "ねこせっとぱーてぃくる",
            "猫耳とひげセットのparticleです。",
            (217, "3D装飾品"),
            vec!["パーティクル"],
            Category::Gimmick,
            "particle_effect",
        ),
        (
            "可愛いポーズツール",
            "簡単ポーズ固定ツールです。",
            (216, "3Dモーション・アニメーション"),
            vec!["モーション"],
            Category::Gimmick,
            "pose",
        ),
        (
            "【Simple】音量ヘアピン【ModularAvatar対応】",
            "声が波形となって現れるヘアピンです。",
            (217, "3D装飾品"),
            vec!["アクセサリー", "ヘアピン"],
            Category::Accessory,
            "accessory",
        ),
        (
            "【ソルト専用】ソルトみみ(+髪)エモリンク",
            "表情に合わせてみみがぴくぴく動きます。",
            (216, "3Dモーション・アニメーション"),
            vec!["ソルト対応"],
            Category::Gimmick,
            "expression_animation",
        ),
    ];
    for (title, desc, cat, tags, expected_cat, expected_genre) in cases {
        let mut connection = imported(title, desc, Some(cat), &tags);
        assert!(
            !skip_settled(&mut connection, ID).unwrap(),
            "skip_settled should not hijack {title}"
        );
        assert!(
            apply_booth_settlement(&mut connection, ID).unwrap(),
            "{title}"
        );
        expect(&connection, expected_cat, expected_genre);
    }
    let mut plum_emo = imported(
        "【プラム専用】プラムみみ(しっぽ)エモリンク",
        "プラムの表情に合わせてみみとしっぽが動きます。",
        Some((216, "3Dモーション・アニメーション")),
        &["プラム対応"],
    );
    assert!(!skip_settled(&mut plum_emo, ID).unwrap());
    assert!(apply_booth_settlement(&mut plum_emo, ID).unwrap());
    expect(&plum_emo, Category::Gimmick, "expression_animation");
}

#[test]
fn rule_misclassifications_and_world_genres_are_fixed() {
    // Dot Eye: テクスチャ＋Eyeタグ、説明にカラバリ＋マテリアルがあっても outfit にならない
    let mut dot_eye = imported(
        "SALE Dot Eye for Salt (Dot Eye版)",
        "ソルトさんのアイテクスチャです。カラバリPNG＋セットアップ済マテリアル。",
        Some((214, "3Dテクスチャ")),
        &["テクスチャ", "Eye", "Salt"],
    );
    assert!(apply_booth_settlement(&mut dot_eye, ID).unwrap());
    expect(&dot_eye, Category::Texture, "eye_texture");

    // シッポとおミミ: 説明にファーシェーダーがあっても accessory/head_ears_tail
    let mut ears_tail = imported(
        "【ソルト対応】ふんわりシッポとおミミ",
        "ソルトの尻尾と耳の毛をふわふわにしよう！ファーシェーダーの設定方法が同梱。",
        Some((214, "3Dテクスチャ")),
        &["ソルト対応"],
    );
    assert!(!apply_booth_settlement(&mut ears_tail, ID).unwrap());
    let ext = crate::classifier::rule_extraction(
        "【ソルト対応】ふんわりシッポとおミミ",
        "ソルトの尻尾と耳の毛をふわふわにしよう！ファーシェーダーの設定方法が同梱。",
    );
    apply_extraction(&mut ears_tail, ID, &ext, 0.6).unwrap();
    expect(&ears_tail, Category::Accessory, "head_ears_tail");

    // メイク＆ボディブラシ: gimmick/makeup_skin 不整合にならず texture/makeup_skin
    let mut makeup = imported(
        "プラムちゃん専用ナチュラルメイク＆ボディブラシ",
        "",
        None,
        &[],
    );
    let ext =
        crate::classifier::rule_extraction("プラムちゃん専用ナチュラルメイク＆ボディブラシ", "");
    apply_extraction(&mut makeup, ID, &ext, 0.6).unwrap();
    expect(&makeup, Category::Texture, "makeup_skin");

    // Bloom Phone 2: 「ワールド固定」タグだけで world にされない
    let mut phone = imported(
        "【MA対応】Bloom Phone 2 - VRChat向け多機能スマートフォン",
        "アバター状態表示、ワールド固定など様々な機能を搭載しています。",
        Some((210, "3D小道具")),
        &["スマホ", "アバターギミック", "ワールド固定", "MA対応"],
    );
    assert!(apply_booth_settlement(&mut phone, ID).unwrap());
    expect(&phone, Category::Gimmick, "gimmick");

    // ワールド本体 vs 小物 vs 否定文 vs ワールド用ツール
    let world_cases = [
        (
            "【VRC向けワールド】Warm Timber Lounge",
            "暖かみのあるラウンジワールドです。",
            Some((211, "3D環境・ワールド")),
            vec!["家具", "ワールド", "販売ワールド"],
            "world",
        ),
        (
            "【3D背景】窓の大きなお部屋【Unity】",
            "背景アセットです。Skybox設定手順つき。",
            Some((211, "3D環境・ワールド")),
            vec!["Unity", "VRChat"],
            "world",
        ),
        (
            "【3Dモデル】【無料】プレゼントボックス",
            "ワールド装飾に使いやすいプレゼントボックスの3Dモデルです。",
            Some((127, "3Dモデル（その他）")),
            vec!["3Dモデル", "3D環境・ワールド"],
            "furniture_props",
        ),
        (
            "ストリングライト【3Dモデル】",
            "VRChatなどのワールドオブジェクトにどうぞ。",
            Some((127, "3Dモデル（その他）")),
            vec!["ライト", "ワールドオブジェクト"],
            "furniture_props",
        ),
        (
            "【3D】ラ・フィユ・リース・2023",
            "クリスマスリースです。別売りマテリアルはこちら。",
            Some((211, "3D環境・ワールド")),
            vec!["インテリア", "リース"],
            "furniture_props",
        ),
        (
            "【3D】La Fille Christmas Candle 2024",
            "クリスマスキャンドルです。lilToonシェーダーを使用。",
            Some((211, "3D環境・ワールド")),
            vec!["インテリア", "ろうそく"],
            "furniture_props",
        ),
        (
            "クリスマスディナー3Dモデル",
            "クリスマスディナー3Dモデルです。サンプルワールドあり。",
            Some((210, "3D小道具")),
            vec!["クリスマス", "食べ物"],
            "furniture_props",
        ),
        (
            "【VRchat想定ワールド/アバター用】バッテリー風クッション",
            "クッションなのでギミックとかは特にありません。",
            Some((157, "クッション・クッションカバー")),
            vec!["クッション", "VRChat"],
            "furniture_props",
        ),
        (
            "Asset List Maker【アセットリスト自動生成ツール】",
            "ワールド制作用のアセットリストを生成するツールです。",
            Some((211, "3D環境・ワールド")),
            vec!["Editor拡張", "Udon", "VRChatワールド"],
            "tool_other",
        ),
        (
            "床で飛沫が跳ねるシャワーパーティクル",
            "（※ギミック本体は含まれていません。）",
            Some((211, "3D環境・ワールド")),
            vec!["パーティクル"],
            "tool_other",
        ),
        (
            "GPU Snow - GPU Particle Volumes",
            "GPU 雪パーティクルシェーダーです。",
            Some((215, "3Dツール・システム")),
            vec!["VRC World", "GPU Particles"],
            "tool_other",
        ),
    ];
    for (title, desc, cat, tags, expected_genre) in world_cases {
        let mut connection = imported(title, desc, cat, &tags);
        if !apply_booth_settlement(&mut connection, ID).unwrap() {
            let ext = crate::classifier::rule_extraction(title, desc);
            apply_extraction(&mut connection, ID, &ext, 0.6).unwrap();
        }
        expect(&connection, Category::World, expected_genre);
    }
}

#[test]
fn avatar_links_handle_for_prefix_emoji_boundaries_ambiguous_aliases_and_tags() {
    let mut connection = open_memory().unwrap();
    // テスト用に「輝夜」(kaguya) と共通別名 sharedalias を持つ架空アバター2体を登録
    connection
        .execute(
            "INSERT OR REPLACE INTO avatars (id, display_name, aliases_json, is_builtin, owned)
             VALUES ('owned-8562330', '輝夜', '[\"kaguya\"]', 0, 1)",
            [],
        )
        .unwrap();
    connection
        .execute(
            "INSERT OR REPLACE INTO avatars (id, display_name, aliases_json, is_builtin, owned)
             VALUES ('test-amb-1', 'テスト真央', '[\"sharedalias\"]', 1, 1)",
            [],
        )
        .unwrap();
    connection
        .execute(
            "INSERT OR REPLACE INTO avatars (id, display_name, aliases_json, is_builtin, owned)
             VALUES ('test-amb-2', 'テストマオ', '[\"sharedalias\"]', 1, 0)",
            [],
        )
        .unwrap();

    // 1. forKaguya が「輝夜」に結ばれる
    let item1 = serde_json::json!({
        "boothId": "9900001", "title": "テスト音ギミックforKaguya", "description": "",
    });
    import_export_json(&mut connection, &item1.to_string()).unwrap();
    let ext1 = crate::classifier::rule_extraction("テスト音ギミックforKaguya", "");
    apply_extraction(&mut connection, "9900001", &ext1, 0.6).unwrap();
    assert_eq!(
        link_ids(&connection, "9900001").unwrap(),
        vec!["owned-8562330"]
    );

    // 2. 絵文字境界 ✿Plum✿ でプラムが結ばれる
    let item2 = serde_json::json!({
        "boothId": "9900002", "title": "Sample Winter (✿Chiffon,Lime,Chocolat,Plum✿)",
        "description": "", "category": {"id": 209, "name": "3D衣装"},
    });
    import_export_json(&mut connection, &item2.to_string()).unwrap();
    assert!(apply_booth_settlement(&mut connection, "9900002").unwrap());
    let links2 = link_ids(&connection, "9900002").unwrap();
    assert!(links2.contains(&"plum".to_string()), "links={links2:?}");

    // 3. 「テスト真央」-sharedalias- は曖昧な別名で「テストマオ」に誤リンクされない
    let item3 = serde_json::json!({
        "boothId": "9900003", "title": "【MA対応】「テスト真央」-sharedalias- 表情セット30種",
        "description": "「テスト真央」-sharedalias-用の表情セットです",
        "category": {"id": 216, "name": "3Dモーション・アニメーション"},
        "tags": ["テストマオ", "テスト真央", "テストマオ対応", "テスト真央対応"],
    });
    import_export_json(&mut connection, &item3.to_string()).unwrap();
    assert!(apply_booth_settlement(&mut connection, "9900003").unwrap());
    assert_eq!(
        link_ids(&connection, "9900003").unwrap(),
        vec!["test-amb-1"]
    );

    // 4. 【ModularAvatar対応】【順逆対応】は未収録名にならない
    let item4 = serde_json::json!({
        "boothId": "9900004", "title": "【順逆対応】音量ヘアピン【ModularAvatar対応】",
        "description": "", "category": {"id": 217, "name": "3D装飾品"},
    });
    import_export_json(&mut connection, &item4.to_string()).unwrap();
    assert!(apply_booth_settlement(&mut connection, "9900004").unwrap());
    let p4 = require_product(&connection, "9900004").unwrap();
    assert!(
        p4.unresolved_names.is_empty(),
        "unresolved={:?}",
        p4.unresolved_names
    );

    // 5. タイトル・説明に名前が無い衣装でタグから補完される
    let item5 = serde_json::json!({
        "boothId": "9900005", "title": "ENDLESS", "description": "ENDLESS",
        "category": {"id": 209, "name": "3D衣装"}, "tags": ["衣装", "ライム", "しなの"],
    });
    import_export_json(&mut connection, &item5.to_string()).unwrap();
    assert!(apply_booth_settlement(&mut connection, "9900005").unwrap());
    let links5 = link_ids(&connection, "9900005").unwrap();
    assert!(links5.contains(&"lime".to_string()), "links={links5:?}");

    // 6. タイトル・説明に名前が無い 3Dテクスチャでもタグから補完される（曖昧な別名は誤リンクしない）
    let item6 = serde_json::json!({
        "boothId": "9900006", "title": "その他(メイク等)", "description": "メイクテクスチャ等を販売しています",
        "category": {"id": 214, "name": "3Dテクスチャ"},
        "tags": ["メイク", "ルルネ", "テスト真央", "sharedalias"],
    });
    import_export_json(&mut connection, &item6.to_string()).unwrap();
    assert!(apply_booth_settlement(&mut connection, "9900006").unwrap());
    let links6 = link_ids(&connection, "9900006").unwrap();
    assert!(links6.contains(&"rurune".to_string()), "links={links6:?}");
    assert!(
        links6.contains(&"test-amb-1".to_string()),
        "links={links6:?}"
    );
    assert!(
        !links6.contains(&"test-amb-2".to_string()),
        "links={links6:?}"
    );
    assert!(!require_product(&connection, "9900006").unwrap().is_generic);

    // 7. 汎用と書かれた商品は、検索用のアバター名タグがあってもタグから補完しない
    let item7 = serde_json::json!({
        "boothId": "9900007", "title": "汎用メイクテクスチャ", "description": "どのアバターでも使えます",
        "category": {"id": 214, "name": "3Dテクスチャ"},
        "tags": ["メイク", "ルルネ", "ライム"],
    });
    import_export_json(&mut connection, &item7.to_string()).unwrap();
    assert!(apply_booth_settlement(&mut connection, "9900007").unwrap());
    let links7 = link_ids(&connection, "9900007").unwrap();
    assert!(links7.is_empty(), "links={links7:?}");
}

#[test]
fn windows_library_world_variants_and_name_only_outfit_category_settle_cleanly() {
    // ネオンスイッチ: 3D環境・ワールド + ワールドタグでも world/world ではなく texture_material
    let mut neon = imported(
        "【VRC利用想定】ネオンスイッチ (通常版)",
        "ネオンサイン風スイッチオブジェクトです。",
        Some((211, "3D環境・ワールド")),
        &["ワールド", "VRChat", "VRC想定モデル"],
    );
    assert!(apply_booth_settlement(&mut neon, ID).unwrap());
    expect(&neon, Category::World, "texture_material");

    // ワールドプレハブ・おうちキット: 「ギミックは、自身で配置してください」+ 3D用テクスチャタグでも building_terrain
    let mut kit = imported(
        "【無料版あり】VRC向けワールドプレハブ「六角形のおうちキット」",
        "VRChat向けのワールド作成キットです。ミラーやテレポート等のギミックは、自身で配置してください。",
        Some((211, "3D環境・ワールド")),
        &[
            "FBX",
            "VRChat",
            "3D用テクスチャ",
            "vrchatワールド",
            "VRCワールドキット",
        ],
    );
    assert!(apply_booth_settlement(&mut kit, ID).unwrap());
    expect(&kit, Category::World, "building_terrain");

    // 拡張経由で booth_category_id が null・名前のみ「3D衣装」のフル衣装（靴下・シューズタグ混在）
    for title in [
        "【マリシア・しなの対応】Multi-texture MA-1 Jacket",
        "【期間限定無料配布】Relache - Yuttari Casual for Chilltime -【マリシア・しなの対応】",
    ] {
        let mut conn = open_memory().unwrap();
        let item = serde_json::json!({
            "boothId": ID,
            "title": title,
            "description": "オーバーサイズフーディ、レギンス、ソックス、スニーカーのセットです。",
            "category": {"name": "3D衣装", "parent": {"name": "3Dモデル"}},
            "tags": ["パーカー", "衣装", "靴下", "シューズ", "スニーカー", "Shoes", "Casual"],
        });
        import_export_json(&mut conn, &item.to_string()).unwrap();
        assert!(apply_booth_settlement(&mut conn, ID).unwrap(), "{title}");
        expect(&conn, Category::Outfit, "outfit");
    }
}
