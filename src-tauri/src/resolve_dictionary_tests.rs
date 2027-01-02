/// The index gives the same answer as scanning, for the whole bundled dictionary and for
/// narrower sets of avatars (a product's compatible avatars).
#[test]
fn name_index_matches_scanning_the_dictionary() {
    let connection = crate::db::open_memory().unwrap();
    let avatars = crate::db::load_avatars(&connection).unwrap();
    assert!(avatars.len() > 500, "the bundled dictionary is loaded");
    let mut labels: Vec<String> = [
        "Black",
        "White",
        "フルセット",
        "Full Set",
        "V2",
        "v3",
        "ver1.0.8",
        "Re",
        "半額セール",
        "新作",
        "対応",
        "専用",
        "猫",
        "萌",
        "",
        "  ",
        "PB",
        "PhysBone",
        "Quest版",
        "PC版",
        "NSFW",
        "素体",
        "Mao",
        "mao",
        "ショコラ -Chocolat-",
        "シフォン(Chiffon)",
        "真冬 Mafuyu",
        "manuka-マヌカ",
        "エルキュナ２(Eruqyuna2",
        "ライム / プラム",
        "ライム・プラム",
        "Lime & Plum",
        "【ライム専用】",
        "萌(Moe)",
        "Chocolate",
    ]
    .iter()
    .map(|label| label.to_string())
    .collect();
    // Every name as written; the written-out variations for a sample of the dictionary.
    for (position, avatar) in avatars.iter().enumerate() {
        let mut names = vec![avatar.display_name.clone(), avatar.id.clone()];
        names.extend(avatar.aliases.iter().cloned());
        labels.extend(names.iter().cloned());
        if position % 9 != 0 {
            continue;
        }
        for name in &names {
            labels.push(format!("{name}版"));
            labels.push(format!("{name}対応"));
            labels.push(format!("【{name}専用】"));
            labels.push(format!("{name}ちゃん"));
            labels.push(format!("{name} ver2"));
            labels.push(name.to_uppercase());
        }
        if let Some(alias) = avatar.aliases.first() {
            labels.push(format!("{} -{alias}-", avatar.display_name));
            labels.push(format!("{}({alias})", avatar.display_name));
            labels.push(format!("{} / {alias}", avatar.display_name));
        }
    }
    crate::resolve::assert_name_index_matches_scanning(&avatars, &labels);
}
