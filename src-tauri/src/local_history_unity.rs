//! A conservative reader for the text Unity writes. Compare object IDs and
//! property paths, not line offsets. Stripped transforms resolve prefab parents.
use std::collections::{BTreeMap, BTreeSet};

fn display(s: &str) -> String {
    let decoded = serde_json::from_str::<String>(s).ok();
    decoded
        .as_deref()
        .unwrap_or(s)
        .chars()
        .filter(|c| !c.is_control())
        .take(100)
        .collect()
}

fn file_id(value: &str) -> Option<i64> {
    value
        .strip_prefix("{fileID: ")?
        .split([',', '}'])
        .next()?
        .parse()
        .ok()
}

#[derive(Default)]
struct Object<'a> {
    class: &'a str,
    stripped: bool,
    name: &'a str,
    owner: Option<i64>,
    parent: Option<i64>,
    // Keep target too: several children may override the same property.
    fields: BTreeMap<(&'a str, &'a str), (&'a str, &'a str)>,
}

fn objects(text: &str) -> BTreeMap<i64, Object<'_>> {
    let mut result = BTreeMap::new();
    for part in text.split("--- !u!").skip(1) {
        let mut lines = part.lines();
        let mut header = lines.next().unwrap_or_default().split_whitespace();
        let class = header.next().unwrap_or_default();
        let Some(id) = header
            .next()
            .and_then(|v| v.strip_prefix('&'))
            .and_then(|v| v.parse().ok())
        else {
            continue;
        };
        let mut obj = Object {
            class,
            stripped: header.next() == Some("stripped"),
            ..Default::default()
        };
        let mut target = "";
        let mut prop = "";
        for raw in lines {
            let Some((key, v)) = raw.trim().split_once(':') else {
                continue;
            };
            let v = v.trim();
            match key {
                "m_PrefabInstance" if obj.stripped => obj.owner = file_id(v),
                "m_GameObject" if !obj.stripped => obj.owner = file_id(v),
                "m_TransformParent" | "m_Father" => obj.parent = file_id(v),
                "m_Name" if class == "1" => obj.name = v,
                "- target" if class == "1001" => {
                    target = v;
                    prop = "";
                }
                "propertyPath" if class == "1001" => prop = v,
                "value" if !prop.is_empty() => {
                    if prop == "m_Name" && obj.name.is_empty() {
                        obj.name = v;
                    }
                    obj.fields.insert((target, prop), (v, ""));
                }
                "objectReference" if !prop.is_empty() => {
                    obj.fields.entry((target, prop)).or_default().1 = v;
                    prop = "";
                }
                _ if raw.starts_with("  ")
                    && !raw[2..].starts_with(' ')
                    && !key.starts_with('-')
                    && !v.is_empty() =>
                {
                    obj.fields.insert(("", key), (v, ""));
                }
                _ => {}
            }
        }
        result.insert(id, obj);
    }
    result
}

fn property(key: &str) -> &str {
    match key.split('.').next().unwrap_or(key) {
        "m_LocalRotation" | "m_LocalEulerAnglesHint" => "回転",
        "m_LocalPosition" | "m_AnchoredPosition" => "位置",
        "m_LocalScale" => "スケール",
        "m_IsActive" => "表示状態",
        "m_Enabled" => "有効状態",
        "m_Materials" => "マテリアル",
        "m_Layer" => "レイヤー",
        "m_TagString" => "タグ",
        "m_RootOrder" => "並び順",
        _ => key,
    }
}

fn join_names(names: &BTreeMap<String, usize>) -> String {
    let mut list = names
        .iter()
        .take(8)
        .map(|(name, count)| {
            if *count > 1 {
                format!("「{name}」×{count}")
            } else {
                format!("「{name}」")
            }
        })
        .collect::<Vec<_>>()
        .join("、");
    if names.len() > 8 {
        list.push_str(&format!(" ほか{}種類", names.len() - 8));
    }
    list
}

pub(super) fn scene(name: &str, a: &str, b: &str) -> Vec<String> {
    let before = objects(a);
    let after = objects(b);
    if before.is_empty() || after.is_empty() {
        return Vec::new();
    }
    let mut groups = BTreeMap::<(bool, String, &str), BTreeMap<String, usize>>::new();
    let mut changes = BTreeMap::<String, BTreeMap<String, usize>>::new();
    let mut rows = Vec::new();
    for (current, other, added) in [(&after, &before, true), (&before, &after, false)] {
        for (id, obj) in current {
            if obj.stripped {
                continue;
            }
            let owner = |id: &i64| {
                let x = current.get(id)?;
                x.owner.and_then(|id| current.get(&id)).or(Some(x))
            };
            let Some(prev) = other.get(id) else {
                if !matches!(obj.class, "1" | "1001") || obj.name.is_empty() {
                    continue;
                }
                let parent = obj
                    .parent
                    .as_ref()
                    .and_then(owner)
                    .map(|p| display(p.name))
                    .unwrap_or_default();
                let kind = if obj.class == "1001" {
                    "プレハブ"
                } else {
                    "オブジェクト"
                };
                *groups
                    .entry((!added, parent, kind))
                    .or_default()
                    .entry(display(obj.name))
                    .or_default() += 1;
                continue;
            };
            if !added {
                continue;
            }
            let Some(target) = owner(id).filter(|x| !x.name.is_empty()) else {
                continue;
            };
            if obj.name != prev.name && !prev.name.is_empty() && !obj.name.is_empty() {
                rows.push(format!(
                    "シーン「{name}」で「{}」を「{}」に改名",
                    display(prev.name),
                    display(obj.name)
                ));
            }
            let mut fields = BTreeSet::new();
            if prev.parent != obj.parent {
                let parent = obj
                    .parent
                    .as_ref()
                    .and_then(owner)
                    .map(|x| display(x.name))
                    .filter(|s| !s.is_empty());
                if let Some(parent) = parent {
                    rows.push(format!(
                        "シーン「{name}」で「{}」を「{parent}」の下に移動",
                        display(target.name)
                    ));
                } else {
                    fields.insert("親オブジェクト");
                }
            }
            for k in obj.fields.keys().chain(prev.fields.keys()) {
                if obj.fields.get(k) != prev.fields.get(k)
                    && !(k.1 == "m_Name" && prev.name != obj.name)
                {
                    fields.insert(property(k.1));
                }
            }
            for field in fields {
                *changes
                    .entry(display(field))
                    .or_default()
                    .entry(display(target.name))
                    .or_default() += 1;
            }
        }
    }
    for ((deleted, parent, kind), names) in groups {
        let location = if parent.is_empty() {
            String::new()
        } else {
            format!("「{parent}」{}", if deleted { "から" } else { "に" })
        };
        rows.push(format!(
            "シーン「{name}」で{location}{kind}{}を{}",
            join_names(&names),
            if deleted { "削除" } else { "追加" }
        ));
    }
    for (field, names) in changes {
        rows.push(format!(
            "シーン「{name}」で{}の{field}を変更",
            join_names(&names)
        ));
    }
    rows
}

// Preserve multi-line list fields as a unit. For the per-platform graphics
// settings use the build target instead of unstable array positions.
fn settings_fields(s: &str) -> BTreeMap<(&str, &str), Vec<&str>> {
    let mut result = BTreeMap::<_, Vec<_>>::new();
    let mut field = "";
    let mut platform = "";
    for raw in s.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if !raw.starts_with(' ') {
            field = "";
            if let Some((key, value)) = line.split_once(": ") {
                if !key.starts_with(['%', '-']) {
                    result.entry(("", key)).or_default().push(value);
                }
            }
            continue;
        }
        if raw.starts_with("  ") && !raw[2..].starts_with([' ', '-']) {
            let Some((key, value)) = line.split_once(':') else {
                continue;
            };
            field = key;
            platform = "";
            result.entry(("", key)).or_default().push(value.trim());
        } else if field == "m_BuildTargetGraphicsAPIs" {
            if let Some(target) = line.strip_prefix("- m_BuildTarget: ") {
                platform = target;
            } else if let Some((key, value)) = line.split_once(':') {
                result
                    .entry((platform, key))
                    .or_default()
                    .push(value.trim());
            }
        } else if !field.is_empty() {
            result.entry(("", field)).or_default().push(line);
        }
    }
    result
}

pub(super) fn settings(name: &str, a: &str, b: &str) -> Vec<String> {
    let before = settings_fields(a);
    let after = settings_fields(b);
    if before.is_empty() || after.is_empty() {
        return Vec::new();
    }
    let mut rows = Vec::new();
    for &(platform, key) in before.keys().chain(after.keys()).collect::<BTreeSet<_>>() {
        let old = before.get(&(platform, key));
        let new = after.get(&(platform, key));
        if old == new {
            continue;
        }
        let target = match platform {
            "iOSSupport" => "iOS",
            "AndroidPlayer" => "Android",
            other => other,
        };
        let (label, toggle) = match key {
            "legacyClampBlendShapeWeights" => ("ブレンドシェイプのウェイト制限", true),
            "m_Automatic" if !target.is_empty() => ("グラフィックス API の自動選択", true),
            "m_APIs" if !target.is_empty() => ("グラフィックス API", false),
            "runInBackground" => ("バックグラウンド実行", true),
            "m_ActiveColorSpace" => ("カラースペース", false),
            "m_EditorVersion" => ("Unity バージョン", false),
            "m_Gravity" => ("重力", false),
            "m_Scenes" => ("ビルド対象のシーン", false),
            "m_Layers" | "layers" => ("レイヤー", false),
            "tags" => ("タグ", false),
            "productName" => ("プロダクト名", false),
            "companyName" => ("会社名", false),
            "bundleVersion" => ("アプリのバージョン", false),
            other => (other, false),
        };
        // Unknown strings can include credentials, signing keys or paths.
        let value = |vals: Option<&Vec<&str>>| -> Option<String> {
            let [v] = vals?.as_slice() else { return None };
            let label = match *v {
                "0" if toggle => "オフ",
                "1" if toggle => "オン",
                "0" if key == "m_ActiveColorSpace" => "ガンマ",
                "1" if key == "m_ActiveColorSpace" => "リニア",
                s if key == "m_EditorVersion"
                    && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '.') =>
                {
                    s
                }
                s if matches!(
                    key,
                    "defaultScreenWidth"
                        | "defaultScreenHeight"
                        | "AndroidMinSdkVersion"
                        | "AndroidTargetSdkVersion"
                        | "m_PixelLightCount"
                        | "m_AntiAliasing"
                        | "m_QualityLevel"
                ) && s.parse::<i32>().is_ok() =>
                {
                    s
                }
                _ => return None,
            };
            Some(display(label))
        };
        let scope = if target.is_empty() {
            String::new()
        } else {
            format!("{} の", display(target))
        };
        let change = match (value(old), value(new)) {
            (Some(a), Some(b)) => format!("　{a} → {b}"),
            _ if old.is_none() => "を追加".into(),
            _ if new.is_none() => "を削除".into(),
            _ => "を変更".into(),
        };
        let area = if name == "ProjectSettings" {
            "プロジェクト設定"
        } else {
            name
        };
        rows.push(format!("{area}　{scope}{}{change}", display(label)));
    }
    rows
}
