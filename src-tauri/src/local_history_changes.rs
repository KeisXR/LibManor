//! Interpret only the two saved versions. Never read today's workspace for a historical comparison.
use libmanor_history::DiffEntry;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

#[path = "local_history_unity.rs"]
mod unity;

pub(super) const PROJECT_VERSION: &str = "ProjectSettings/ProjectVersion.txt";

type Versions = BTreeMap<String, [Option<String>; 2]>;

pub(super) fn priority(path: &str) -> Option<u8> {
    match path {
        PROJECT_VERSION | "Packages/vpm-manifest.json" | "Packages/manifest.json" => Some(0),
        _ if path.starts_with("Packages/")
            && path.ends_with("/package.json")
            && path.matches('/').count() == 2 =>
        {
            Some(1)
        }
        _ if path.starts_with("ProjectSettings/") || path.ends_with(".unity") => Some(2),
        _ if path.ends_with(".meta") && path.starts_with("Assets/") => Some(3),
        _ if path.to_ascii_lowercase().ends_with(".mat") => Some(4),
        _ => None,
    }
}

fn dependencies(raw: &str, vpm: bool) -> Option<BTreeMap<String, String>> {
    let doc: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}')).ok()?;
    let mut map = BTreeMap::new();
    let fields = if vpm {
        &["dependencies", "locked"][..]
    } else {
        &["dependencies"][..]
    };
    let mut found = false;
    for field in fields {
        let Some(obj) = doc.get(field) else { continue };
        found = true;
        for (id, value) in obj.as_object()? {
            let ver = value.as_str().or_else(|| value.get("version")?.as_str())?;
            // Do not display repository URLs, local paths or credentials as versions.
            let version = if ver.len() <= 64
                && ver
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || ".-+^~* <>=|".contains(c))
            {
                ver
            } else {
                "参照指定"
            };
            map.insert(id.clone(), version.to_owned());
        }
    }
    found.then_some(map)
}

fn package_changes(
    path: &str,
    change: &str,
    versions: &[Option<String>; 2],
) -> Option<Vec<String>> {
    let vpm = path.ends_with("vpm-manifest.json");
    let source = if vpm { "VPM" } else { "UPM" };
    let parse = |idx: usize, absent: &str| {
        if change == absent {
            Some(BTreeMap::new())
        } else {
            dependencies(versions[idx].as_deref()?, vpm)
        }
    };
    let before = parse(0, "added")?;
    let after = parse(1, "deleted")?;
    let mut rows = Vec::new();
    for key in before.keys().chain(after.keys()).collect::<BTreeSet<_>>() {
        match (before.get(key), after.get(key)) {
            (None, Some(v)) => rows.push(format!("{source} に追加　{key} {v}")),
            (Some(v), None) => rows.push(format!("{source} から削除　{key} {v}")),
            (Some(a), Some(b)) if a != b => rows.push(format!("{source} を更新　{key} {a} → {b}")),
            _ => {}
        }
    }
    Some(rows)
}

// Unity text serialization. Track an entire property including nested texture
// references, tiling and offsets. Unrecognized/binary data keeps the file name.
fn material_properties(text: &str) -> BTreeMap<&str, Vec<&str>> {
    let mut fields = BTreeMap::<&str, Vec<&str>>::new();
    let mut nested = None;
    for raw in text.lines() {
        let line = raw.trim();
        let indent = raw.len() - raw.trim_start().len();
        if let Some((level, key)) = nested {
            if indent > level {
                fields.entry(key).or_default().push(line);
                continue;
            }
            nested = None;
        }
        if let Some((key, v)) = line.strip_prefix("- ").and_then(|v| v.split_once(':')) {
            if key.starts_with('_') {
                fields.entry(key).or_default().push(v.trim());
                nested = Some((indent, key));
            }
        } else if let Some((key, v)) = line.split_once(':') {
            let label = match key {
                "m_Shader" => "シェーダー",
                "m_CustomRenderQueue" => "描画順",
                "m_EnableInstancingVariants" => "GPU インスタンシング",
                "m_Name" => "名前",
                _ => continue,
            };
            fields.entry(label).or_default().push(v.trim());
        }
    }
    fields
}

#[derive(Default)]
pub(super) struct Matches {
    pub(super) paths: BTreeSet<String>,
    pub(super) products: Vec<super::LocalHistoryProductChange>,
}

// Treat an index hit as evidence about this file, not proof that an entire
// package was installed. Never guess from a shop name or a folder prefix.
pub(super) fn match_products(
    entries: &[DiffEntry],
    text: &Versions,
    index: &rusqlite::Connection,
    lookup: impl FnOnce(
        &[String],
    ) -> Option<std::collections::HashMap<String, crate::purchases::ProductRef>>,
) -> Option<Matches> {
    let mut query = index
        .prepare(
            "SELECT DISTINCT p.booth_id FROM package_guids g JOIN packages p ON p.id = g.package_id
         WHERE g.guid = ?1 AND g.asset_size IS NOT NULL AND p.failed = 0
         AND NOT EXISTS (SELECT 1 FROM guid_owners WHERE guid = ?1) LIMIT 2",
        )
        .ok()?;
    let mut groups = BTreeMap::<(String, &str), Vec<String>>::new();
    for file in entries
        .iter()
        .filter(|e| e.path.starts_with("Assets/") && !e.path.ends_with(".meta"))
    {
        let side = match file.change.as_str() {
            "added" => 1,
            "deleted" => 0,
            _ => continue,
        };
        let Some(pair) = text.get(&format!("{}.meta", file.path)) else {
            continue;
        };
        let Some(guid) = pair[side]
            .as_deref()
            .and_then(|s| crate::unity_index::meta_guid(s.as_bytes()))
        else {
            continue;
        };
        if pair[1 - side].is_some() || crate::unity_index::is_builtin_guid(&guid) {
            continue;
        }
        let mut rows = query.query([guid.as_slice()]).ok()?;
        let Some(row) = rows.next().ok()? else {
            continue;
        };
        let Some(id) = row.get::<_, Option<String>>(0).ok()? else {
            continue;
        };
        if rows.next().ok()?.is_some() || id.is_empty() {
            continue;
        }
        groups
            .entry((id, &file.change))
            .or_default()
            .push(file.path.clone());
    }
    if groups.is_empty() {
        return None;
    }
    let ids = groups.keys().map(|k| k.0.clone()).collect::<Vec<_>>();
    let refs = lookup(&ids)?;
    let mut result = Matches::default();
    for ((booth_id, change), paths) in groups {
        let Some(product) = refs.get(&booth_id) else {
            continue;
        };
        result.products.push(super::LocalHistoryProductChange {
            booth_id,
            change: change.into(),
            matched: paths.len(),
            title: product.title.clone(),
            link: product.link.clone(),
        });
        result.paths.extend(paths);
    }
    result
        .products
        .sort_by_key(|p| std::cmp::Reverse(p.matched));
    Some(result)
}

// A changed SDK or a large diff alone does not imply an editor migration.
pub(super) fn migration_versions(text: &Versions) -> Option<(String, String)> {
    let [Some(a), Some(b)] = text.get(PROJECT_VERSION)? else {
        return None;
    };
    let from = crate::unity_projects::parse_project_version(a)?;
    let to = crate::unity_projects::parse_project_version(b)?;
    let major = from.split_once('.')?.0.parse::<u32>().ok()?;
    ((2017..=2023).contains(&major) && to.starts_with("6000.")).then_some((from, to))
}

fn package_pair(text: &Versions, id: &str) -> Option<(String, String)> {
    // Prefer installed versions to requested dependency ranges.
    let versions = text.get(&format!("Packages/{id}/package.json"))?;
    let parse = |s: &str| -> Option<String> {
        let doc: Value = serde_json::from_str(s.trim_start_matches('\u{feff}')).ok()?;
        if doc["name"].as_str()? != id {
            return None;
        }
        let version = doc["version"].as_str()?;
        (version.len() <= 64).then_some(())?;
        version
            .parse::<vrc_get_vpm::version::Version>()
            .ok()
            .map(|v| v.to_string())
    };
    let a = parse(versions[0].as_deref()?)?;
    let b = parse(versions[1].as_deref()?)?;
    (a != b).then_some((a, b))
}

pub(super) fn migration(entries: &[DiffEntry], text: &Versions) -> Option<super::UnityMigration> {
    let (from_version, to_version) = migration_versions(text)?;
    let mut updates = Vec::new();
    let base = package_pair(text, "com.vrchat.base");
    let avatars = package_pair(text, "com.vrchat.avatars");
    let mut add = |label: &str, pair: Option<(String, String)>| {
        if let Some((from, to)) = pair {
            updates.push(format!("{label}　{from} → {to}"));
        }
    };
    if base == avatars {
        add("VRChat SDK", base);
    } else {
        add("VRChat SDK Base", base);
        add("VRChat SDK Avatars", avatars);
    }
    add("VRChat SDK Worlds", package_pair(text, "com.vrchat.worlds"));
    add(
        "Unity 拡張",
        package_pair(text, crate::unity_bridge::PACKAGE_NAME),
    );
    let count = |prefix: &str| {
        entries
            .iter()
            .filter(|e| e.path.starts_with(prefix))
            .count()
    };
    Some(super::UnityMigration {
        from_version,
        to_version,
        updates,
        asset_files: count("Assets/"),
        package_files: count("Packages/"),
        settings_files: count("ProjectSettings/"),
        details: summarize_files(
            entries.iter().filter(|e| is_infrastructure(&e.path)),
            text,
            &BTreeSet::new(),
        ),
    })
}

fn is_infrastructure(path: &str) -> bool {
    path.starts_with("Packages/") || path.starts_with("ProjectSettings/")
}

pub(super) fn summarize(
    entries: &[DiffEntry],
    text: &Versions,
    matched: &BTreeSet<String>,
) -> Vec<String> {
    let migrating = migration_versions(text).is_some();
    summarize_files(
        entries
            .iter()
            .filter(|e| !migrating || !is_infrastructure(&e.path)),
        text,
        matched,
    )
}

fn summarize_files<'a>(
    entries: impl Iterator<Item = &'a DiffEntry>,
    text: &Versions,
    matched: &BTreeSet<String>,
) -> Vec<String> {
    let mut count = 0;
    let mut packages = Vec::new();
    let mut assets = Vec::new();
    let mut groups = BTreeMap::new();
    let mut folders = BTreeMap::new();
    for entry in entries {
        count += 1;
        let path = entry.path.as_str();
        if matched.contains(path) {
            continue;
        }
        let change = entry.change.as_str();
        let verb = match change {
            "added" => "追加",
            "deleted" => "削除",
            _ => "変更",
        };
        let versions = text.get(path);
        if matches!(
            path,
            "Packages/vpm-manifest.json" | "Packages/manifest.json"
        ) {
            match versions.and_then(|pair| package_changes(path, change, pair)) {
                Some(rows) if !rows.is_empty() => packages.extend(rows),
                _ => packages.push(format!(
                    "パッケージ設定を{verb}　{}",
                    path.rsplit('/').next().unwrap_or(path)
                )),
            }
            continue;
        }
        if priority(path) == Some(1) {
            let id = path.split('/').nth(1).unwrap_or(path);
            let name = versions
                .and_then(|v| v[1].as_ref().or(v[0].as_ref()))
                .and_then(|v| serde_json::from_str::<Value>(v).ok())
                .and_then(|doc| doc["displayName"].as_str().map(str::to_owned));
            packages.push(format!(
                "パッケージ情報を{verb}　{}",
                name.as_deref().unwrap_or(id)
            ));
            continue;
        }
        let Some((name, ext)) = path.rsplit('/').next().and_then(|n| n.rsplit_once('.')) else {
            continue;
        };
        if change == "added" && !ext.eq_ignore_ascii_case("meta") {
            if let Some((folder, _)) = path.strip_prefix("Assets/").and_then(|s| s.split_once('/'))
            {
                *folders.entry(folder).or_insert(0usize) += 1;
            }
        }
        let kind = match ext.to_ascii_lowercase().as_str() {
            "mat" => "マテリアル",
            "unity" => "シーン",
            "prefab" => "プレハブ",
            "anim" | "controller" => "アニメーション",
            "shader" | "shadergraph" => "シェーダー",
            "png" | "tga" | "jpg" | "jpeg" | "psd" | "exr" => "テクスチャ",
            "fbx" | "obj" => "モデル",
            "meta" => continue,
            _ if path.starts_with("ProjectSettings/") => "プロジェクト設定",
            _ => {
                if let Some(dir) = path
                    .strip_prefix("Assets/")
                    .and_then(|s| s.split_once('/').map(|x| x.0))
                {
                    *groups.entry((dir, verb)).or_insert(0usize) += 1;
                }
                continue;
            }
        };
        if change == "changed" && matches!(kind, "シーン" | "プロジェクト設定") {
            let rows = match versions {
                Some([Some(a), Some(b)]) if kind == "シーン" => unity::scene(name, a, b),
                Some([Some(a), Some(b)]) => unity::settings(name, a, b),
                _ => Vec::new(),
            };
            if rows.is_empty() {
                packages.push(format!("{kind}「{name}」の変更箇所を特定できませんでした"));
            } else {
                packages.extend(rows);
            }
            continue;
        }
        let mut row = format!("{kind}を{verb}　{name}");
        if kind == "マテリアル" && change == "changed" {
            if let Some([Some(a), Some(b)]) = versions {
                let before = material_properties(a);
                let after = material_properties(b);
                if !before.is_empty() && !after.is_empty() {
                    let keys: Vec<_> = before
                        .keys()
                        .chain(after.keys())
                        .copied()
                        .collect::<BTreeSet<_>>()
                        .into_iter()
                        .filter(|key| before.get(key) != after.get(key))
                        .collect();
                    if !keys.is_empty() {
                        row.push_str(&format!(
                            "（{}）",
                            keys.iter()
                                .take(6)
                                .map(|key| match *key {
                                    "_MainTex" => "メインテクスチャ",
                                    "_MainTexHSVG" => "色調補正（色相・彩度・明度・ガンマ）",
                                    "_MainColorAdjustMask" => "色調補正マスク",
                                    "_Color" => "メインカラー",
                                    "_BaseColor" => "ベースカラー",
                                    "_Glossiness" => "滑らかさ",
                                    "_Metallic" => "金属感",
                                    "_BumpMap" => "ノーマルマップ",
                                    "_EmissionColor" => "発光色",
                                    _ => *key,
                                })
                                .collect::<Vec<_>>()
                                .join("、")
                        ));
                        if keys.len() > 6 {
                            row.push_str(&format!(" ほか{}項目", keys.len() - 6));
                        }
                    }
                }
            }
        }
        assets.push((kind != "マテリアル", change != "changed", row));
    }
    let mut folders: Vec<_> = folders
        .into_iter()
        .filter(|(_, count)| *count >= 2)
        .collect();
    folders.sort_by_key(|(_, count)| std::cmp::Reverse(*count));
    for (folder, count) in folders {
        packages.push(format!("「{folder}」に {count} ファイルを追加"));
    }
    assets.sort();
    packages.extend(assets.into_iter().map(|(_, _, row)| row));
    for ((dir, verb), n) in groups {
        packages.push(format!("「{dir}」内で {n} ファイルを{verb}"));
    }
    if packages.is_empty() && matched.is_empty() && count > 0 {
        packages.push(format!("その他のファイルやフォルダを変更（{} 件）", count));
    }
    packages
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unity6_summary_uses_installed_versions_and_requires_editor_evidence() {
        let mut text = Versions::new();
        for id in [
            "com.vrchat.avatars",
            "com.vrchat.base",
            "app.vrclibman.unity",
        ] {
            let versions = if id == "app.vrclibman.unity" {
                ["2.0.0", "2.2.0"]
            } else {
                ["3.10.7", "3.11.0-beta.3"]
            };
            text.insert(
                format!("Packages/{id}/package.json"),
                versions.map(|v| Some(serde_json::json!({"name": id, "version":v}).to_string())),
            );
        }
        assert!(migration(&[], &text).is_none());
        for from in ["bad", "6000.0.20f1", "2022.3.22f1"] {
            text.insert(
                PROJECT_VERSION.into(),
                [from, "6000.0.67f1"].map(|v| Some(format!("m_EditorVersion: {v}\n"))),
            );
            assert_eq!(migration_versions(&text).is_some(), from == "2022.3.22f1");
        }
        assert_eq!(
            migration(&[], &text).unwrap().updates,
            [
                "VRChat SDK　3.10.7 → 3.11.0-beta.3",
                "Unity 拡張　2.0.0 → 2.2.0"
            ]
        );
    }

    #[test]
    fn distinguishes_versions_and_never_infers_removal_from_invalid_text() {
        let pair = [
            Some(r#"{"locked":{"a":{"version":"1.0"},"b":{"version":"2"}}}"#.into()),
            Some(r#"{"locked":{"a":{"version":"1.1"},"c":{"version":"3"}}}"#.into()),
        ];
        let rows = package_changes("Packages/vpm-manifest.json", "changed", &pair).unwrap();
        assert_eq!(
            rows,
            [
                "VPM を更新　a 1.0 → 1.1",
                "VPM から削除　b 2",
                "VPM に追加　c 3"
            ]
        );
        assert!(
            package_changes(
                "Packages/vpm-manifest.json",
                "changed",
                &[pair[0].clone(), Some("bad".into())]
            )
            .is_none()
        );
    }

    #[test]
    fn product_match_requires_one_owner_and_keeps_unmatched_files() {
        let index = rusqlite::Connection::open_in_memory().unwrap();
        index.execute_batch("
            CREATE TABLE package_guids(guid blob, package_id integer, asset_size integer);
            CREATE TABLE packages(id integer, booth_id text, failed integer);
            CREATE TABLE guid_owners(guid blob);
            INSERT INTO packages VALUES (1,'42',0),(2,'42',0),(3,'7',0);
            INSERT INTO package_guids VALUES (X'12345678123456781234567812345678',1,4),(X'12345678123456781234567812345678',2,4);
        ").unwrap();
        let files = [DiffEntry {
            path: "Assets/shop/a.mat".into(),
            change: "added".into(),
            content_changed: true,
            kind_changed: true,
        }];
        let versions = Versions::from([(
            "Assets/shop/a.mat.meta".into(),
            [None, Some("guid: 12345678123456781234567812345678".into())],
        )]);
        let lookup = |ids: &[String]| {
            assert_eq!(ids, ["42"]);
            Some(std::collections::HashMap::from([(
                "42".into(),
                crate::purchases::ProductRef {
                    title: "Outfit".into(),
                    thumbnail_path: None,
                    thumbnail_url: None,
                    category: None,
                    link: None,
                },
            )]))
        };
        let matches = match_products(&files, &versions, &index, lookup).unwrap();
        assert_eq!(matches.products[0].matched, 1);
        assert!(summarize(&files, &versions, &matches.paths).is_empty());
        let excluded =
            match_products(&files, &versions, &index, |_| Some(Default::default())).unwrap();
        assert!(excluded.products.is_empty() && excluded.paths.is_empty());
        assert_eq!(
            summarize(&files, &versions, &excluded.paths),
            ["マテリアルを追加　a"]
        );
        index
            .execute_batch("INSERT INTO guid_owners SELECT guid FROM package_guids")
            .unwrap();
        assert!(match_products(&files, &versions, &index, lookup).is_none());
        index.execute_batch("DELETE FROM guid_owners; INSERT INTO package_guids SELECT guid,3,4 FROM package_guids").unwrap();
        assert!(match_products(&files, &versions, &index, lookup).is_none());
    }

    #[test]
    fn prefab_parent_and_changes_use_object_ids_and_ignore_stripped_duplicates() {
        let a = "--- !u!1001 &1\nPrefabInstance:\n    - target: {fileID: 7}\n      propertyPath: m_Name\n      value: Avatar\n    - target: {fileID: 8}\n      propertyPath: m_LocalRotation.x\n      value: 0\n--- !u!4 &2 stripped\nTransform:\n  m_PrefabInstance: {fileID: 1}\n";
        let b = a.replace("value: 0", "value: 1")
            + "--- !u!1001 &3\nPrefabInstance:\n    m_TransformParent: {fileID: 2}\n    - target: {fileID: 4}\n      propertyPath: m_Name\n      value: Hat\n";
        assert_eq!(
            unity::scene("Demo", a, &b),
            [
                "シーン「Demo」で「Avatar」にプレハブ「Hat」を追加",
                "シーン「Demo」で「Avatar」の回転を変更"
            ]
        );
        assert!(unity::scene("Demo", &b, a)[0].contains("「Avatar」からプレハブ「Hat」を削除"));
        assert!(unity::scene("Demo", "unreadable", &b).is_empty());
    }

    #[test]
    fn liltoon_tone_adjustment_keeps_material_name() {
        let path = "Assets/Body.mat";
        let entries = [DiffEntry {
            path: path.into(),
            change: "changed".into(),
            content_changed: true,
            kind_changed: false,
        }];
        let before = "Material:\n  m_SavedProperties:\n    m_Colors:\n    - _MainTexHSVG: {r: 0, g: 1, b: 1, a: 1}\n";
        let versions = Versions::from([(
            path.into(),
            [Some(before.into()), Some(before.replace("r: 0", "r: 0.28"))],
        )]);
        let detail = summarize(&entries, &versions, &BTreeSet::new()).join("\n");
        assert!(
            detail.contains("Body") && detail.contains("色調補正"),
            "{detail}"
        );
    }

    #[test]
    fn settings_keep_target_and_do_not_print_unknown_values() {
        let a = "PlayerSettings:\n  m_BuildTargetGraphicsAPIs:\n  - m_BuildTarget: iOSSupport\n    m_Automatic: 0\n  - m_BuildTarget: AndroidPlayer\n    m_Automatic: 1\n  legacyClampBlendShapeWeights: 1\n  token: secret\n";
        let b = a
            .replace("m_Automatic: 0", "m_Automatic: 1")
            .replace("Weights: 1", "Weights: 0")
            .replace("secret", "private");
        assert_eq!(
            unity::settings("ProjectSettings", a, &b),
            [
                "プロジェクト設定　ブレンドシェイプのウェイト制限　オン → オフ",
                "プロジェクト設定　tokenを変更",
                "プロジェクト設定　iOS のグラフィックス API の自動選択　オフ → オン",
            ]
        );
    }
}
