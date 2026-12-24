#![allow(dead_code)]
//! T04 構造化マテリアル・テクスチャ・シェーダー差分モジュール（Unity 非起動 2 時点比較用）。
//!
//! - Unity の `.mat` YAML・`TextureImporter` `.meta` YAML を構造化パースし、色見本・数値・テクスチャスロット・
//!   シェーダー参照・インポート設定の前後差分を生成する。
//! - Unity 拡張が同時抽出した設定スナップショット JSON 同士も構造化比較できるため、復元点を持たない
//!   `visual_only` 記録同士でも 2 時点比較ビューで設定差分を表示できる。
//! - 未知シェーダーの生プロパティ名を保持し、シェーダー版不明は `"不明"` とし、複合変更時に単一原因と断定しない。
//! - 縮小サムネイルのみしかないテクスチャで「原寸比較」を偽装しない。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap};

const COLOR_EPSILON: f32 = 1e-4;
const FLOAT_EPSILON: f64 = 1e-5;
const HDR_UPPER_BOUND: f32 = 1.0001;
const HDR_LOWER_BOUND: f32 = -0.0001;
const UNKNOWN_VERSION: &str = "不明";
const THUMBNAIL_ONLY_NOTE: &str = "縮小サムネイルのみ（原寸比較ではありません）";
const COMPOUND_CHANGE_WARNING: &str = "シェーダー変更と同時にマテリアル・テクスチャ設定も変化しているため、見た目の差を単一の原因に特定できません";

/// Unity `.mat` から抽出した構造化カラー値。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaterialColor {
    pub r: f32,
    pub g: f32,
    pub b: f32,
    pub a: f32,
    /// `0.0..=1.0` にクランプした CSS 16 進表現（不透明なら `#rrggbb`、半透明なら `#rrggbbaa`）。
    pub css_hex: String,
    /// RGB のいずれかが `0.0..=1.0` の範囲外（HDR 発光色や負値等）であれば `true`。
    pub is_hdr: bool,
}

impl MaterialColor {
    pub fn from_rgba(r: f32, g: f32, b: f32, a: f32) -> Self {
        let is_hdr = [r, g, b]
            .into_iter()
            .any(|v| v.is_finite() && (v > HDR_UPPER_BOUND || v < HDR_LOWER_BOUND));
        let css_hex = rgba_to_css_hex(r, g, b, a);
        Self {
            r,
            g,
            b,
            a,
            css_hex,
            is_hdr,
        }
    }

    pub fn approx_eq(&self, other: &Self) -> bool {
        approx_eq_f32(self.r, other.r, COLOR_EPSILON)
            && approx_eq_f32(self.g, other.g, COLOR_EPSILON)
            && approx_eq_f32(self.b, other.b, COLOR_EPSILON)
            && approx_eq_f32(self.a, other.a, COLOR_EPSILON)
    }
}

/// Unity `.mat` の `m_TexEnvs` 1 スロット分。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaterialTexEnv {
    pub texture_guid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub texture_path: Option<String>,
    pub scale: Option<[f64; 2]>,
    pub offset: Option<[f64; 2]>,
}

impl MaterialTexEnv {
    fn has_assignment(&self) -> bool {
        self.texture_guid
            .as_deref()
            .is_some_and(|g| !g.trim().is_empty())
            || self
                .texture_path
                .as_deref()
                .is_some_and(|p| !p.trim().is_empty())
    }

    fn transform_eq(&self, other: &Self) -> bool {
        approx_eq_vec2(self.scale, other.scale) && approx_eq_vec2(self.offset, other.offset)
    }
}

/// Unity `.mat` YAML の構造化パース結果。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedMaterial {
    pub name: Option<String>,
    pub shader_guid: Option<String>,
    pub shader_file_id: Option<i64>,
    pub render_queue: Option<i64>,
    pub instancing: Option<bool>,
    pub colors: BTreeMap<String, MaterialColor>,
    pub floats: BTreeMap<String, f64>,
    pub ints: BTreeMap<String, i64>,
    pub tex_envs: BTreeMap<String, MaterialTexEnv>,
}

impl ParsedMaterial {
    /// 主要フィールド・プロパティが一切取得できなかった（バイナリや破損データ等）場合に `true`。
    pub fn is_empty(&self) -> bool {
        self.name.is_none()
            && self.shader_guid.is_none()
            && self.shader_file_id.is_none()
            && self.render_queue.is_none()
            && self.instancing.is_none()
            && self.colors.is_empty()
            && self.floats.is_empty()
            && self.ints.is_empty()
            && self.tex_envs.is_empty()
    }
}

/// Unity `TextureImporter` `.meta` の主要インポート設定。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextureImportSettings {
    pub guid: Option<String>,
    pub max_texture_size: Option<i64>,
    pub texture_compression: Option<i64>,
    pub crunched_compression: Option<bool>,
    pub srgb_texture: Option<bool>,
    pub mipmap_enabled: Option<bool>,
    pub filter_mode: Option<i64>,
    pub alpha_is_transparency: Option<bool>,
}

/// シェーダー参照または同一シェーダー更新の差分。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShaderChangeItem {
    /// `"reference_changed"` | `"same_shader_updated"` | `"added"` | `"deleted"`
    pub change_kind: String,
    pub before_guid: Option<String>,
    pub after_guid: Option<String>,
    pub before_file_id: Option<i64>,
    pub after_file_id: Option<i64>,
    pub before_name: Option<String>,
    pub after_name: Option<String>,
    /// 識別不能な場合は常に `"不明"`。
    pub before_version: String,
    /// 識別不能な場合は常に `"不明"`。
    pub after_version: String,
}

/// マテリアルカラープロパティ 1 件の差分。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColorChangeItem {
    pub property_name: String,
    pub label: Option<String>,
    pub before: Option<MaterialColor>,
    pub after: Option<MaterialColor>,
}

/// マテリアル数値（Float / Int / RenderQueue / Instancing）プロパティ 1 件の差分。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NumberChangeItem {
    pub property_name: String,
    pub label: Option<String>,
    pub before: Option<f64>,
    pub after: Option<f64>,
    pub is_int: bool,
}

/// マテリアルテクスチャスロット 1 件の差分。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TexSlotChangeItem {
    pub property_name: String,
    pub label: Option<String>,
    pub before: Option<MaterialTexEnv>,
    pub after: Option<MaterialTexEnv>,
    pub texture_changed: bool,
    pub transform_changed: bool,
}

/// 1 マテリアル分の構造化差分。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaterialDiffItem {
    pub path: String,
    pub display_name: String,
    /// `"added"` | `"deleted"` | `"modified"`
    pub change_kind: String,
    pub shared_meshes: Vec<String>,
    pub shader_change: Option<ShaderChangeItem>,
    pub color_changes: Vec<ColorChangeItem>,
    pub number_changes: Vec<NumberChangeItem>,
    pub texture_slot_changes: Vec<TexSlotChangeItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parse_warning: Option<String>,
}

/// テクスチャインポート設定 1 項目の差分。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingDelta {
    pub key: String,
    pub label: String,
    pub before: Option<String>,
    pub after: Option<String>,
}

/// 1 テクスチャ分の構造化差分。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextureDiffItem {
    pub path: String,
    pub display_name: String,
    pub guid: Option<String>,
    /// `"added"` | `"deleted"` | `"modified"`
    pub change_kind: String,
    /// 同名ファイル上書き等でバイト列（SHA-256）が変化した場合に `true`。
    pub content_changed: bool,
    pub left_sha256: Option<String>,
    pub right_sha256: Option<String>,
    pub import_settings_changes: Vec<SettingDelta>,
    pub left_thumbnail_ref: Option<String>,
    pub right_thumbnail_ref: Option<String>,
    /// 原寸比較用の原本画像が利用可能な場合のみ `true`。縮小サムネイルのみの場合は必ず `false`。
    pub original_size_compare_available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compare_note: Option<String>,
}

/// シェーダー単位の集約差分（参照先変更と同一シェーダー更新を区別）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShaderDiffItem {
    /// `"reference_changed"` | `"same_shader_updated"` | `"added"` | `"deleted"`
    pub change_kind: String,
    pub before_guid: Option<String>,
    pub after_guid: Option<String>,
    pub before_name: Option<String>,
    pub after_name: Option<String>,
    /// 識別不能な場合は常に `"不明"`。
    pub before_version: String,
    /// 識別不能な場合は常に `"不明"`。
    pub after_version: String,
    pub affected_materials: Vec<String>,
    /// シェーダーと同時にマテリアル設定やテクスチャも変わっている場合に `true`。
    pub has_compound_changes: bool,
}

/// 2 時点比較ビュー向けの構造化差分全体 DTO。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualStructuredDiff {
    pub materials: Vec<MaterialDiffItem>,
    pub textures: Vec<TextureDiffItem>,
    pub shaders: Vec<ShaderDiffItem>,
    pub warnings: Vec<String>,
    /// `"file_diff"` | `"snapshot_diff"` | `"merged"`
    pub source: String,
}

impl VisualStructuredDiff {
    pub fn is_empty(&self) -> bool {
        self.materials.is_empty() && self.textures.is_empty() && self.shaders.is_empty()
    }
}

/// Standard / URP / lilToon の主要プロパティ名を日本語ラベルへ変換する。
/// 未知プロパティは `None` を返し、生プロパティ名をそのまま表示させる。
pub fn material_property_label(property_name: &str) -> Option<&'static str> {
    let label = match property_name {
        // local_history_changes.rs 既存ラベルと完全整合
        "_MainTex" => "メインテクスチャ",
        "_MainTexHSVG" => "色調補正（色相・彩度・明度・ガンマ）",
        "_MainColorAdjustMask" => "色調補正マスク",
        "_Color" => "メインカラー",
        "_BaseColor" => "ベースカラー",
        "_Glossiness" => "滑らかさ",
        "_Metallic" => "金属感",
        "_BumpMap" => "ノーマルマップ",
        "_EmissionColor" => "発光色",
        // Standard / URP / 共通
        "_BaseMap" => "ベーステクスチャ",
        "_BaseColorMap" => "ベースカラーテクスチャ",
        "_Cutoff" => "アルファカットオフ",
        "_BumpScale" => "ノーマル強度",
        "_MetallicGlossMap" => "メタリックマップ",
        "_MetallicMap" => "メタリックマップ",
        "_Smoothness" => "滑らかさ",
        "_SmoothnessTex" => "滑らかさマップ",
        "_SpecColor" => "スペキュラカラー",
        "_SpecGlossMap" => "スペキュラマップ",
        "_OcclusionMap" => "オクルージョンマップ",
        "_OcclusionStrength" => "オクルージョン強度",
        "_EmissionMap" => "発光テクスチャ",
        "_DetailAlbedoMap" => "ディテールテクスチャ",
        "_DetailNormalMap" => "ディテールノーマルマップ",
        "_Cull" => "カリングモード",
        "_ZWrite" => "ZWrite",
        "_AlphaMask" => "アルファマスク",
        "_AlphaMaskScale" => "アルファマスク強度",
        "_AlphaMaskValue" => "アルファマスク値",
        // lilToon メイン 2nd / 3rd
        "_UseMain2ndTex" => "メインカラー2nd 有効",
        "_Color2nd" => "メインカラー2nd",
        "_Main2ndTex" => "メインテクスチャ2nd",
        "_Main2ndBlendMask" => "メイン2nd ブレンドマスク",
        "_UseMain3rdTex" => "メインカラー3rd 有効",
        "_Color3rd" => "メインカラー3rd",
        "_Main3rdTex" => "メインテクスチャ3rd",
        "_Main3rdBlendMask" => "メイン3rd ブレンドマスク",
        // lilToon 影
        "_UseShadow" => "影設定 有効",
        "_ShadowColor" => "影色",
        "_ShadowColorTex" => "影色テクスチャ",
        "_Shadow2ndColor" => "2影色",
        "_Shadow2ndColorTex" => "2影色テクスチャ",
        "_Shadow3rdColor" => "3影色",
        "_Shadow3rdColorTex" => "3影色テクスチャ",
        "_ShadowBorder" => "影の境界",
        "_ShadowBlur" => "影のぼかし",
        "_ShadowStrength" => "影の濃さ",
        "_ShadowStrengthMask" => "影の濃さマスク",
        "_ShadowBorderColor" => "影の境界色",
        "_ShadowReceive" => "落ち影の強さ",
        "_ShadowEnvStrength" => "環境光による影色補正",
        // lilToon 発光
        "_UseEmission" => "発光 有効",
        "_EmissionBlend" => "発光ブレンド",
        "_EmissionBlendMask" => "発光マスク",
        "_EmissionMainStrength" => "発光へのメイン色反映",
        "_UseEmission2nd" => "発光2nd 有効",
        "_Emission2ndColor" => "発光色2nd",
        "_Emission2ndMap" => "発光テクスチャ2nd",
        // lilToon 輪郭線
        "_UseOutline" => "輪郭線 有効",
        "_OutlineColor" => "輪郭線の色",
        "_OutlineTex" => "輪郭線テクスチャ",
        "_OutlineWidth" => "輪郭線の太さ",
        "_OutlineWidthMask" => "輪郭線の太さマスク",
        "_OutlineFixWidth" => "輪郭線の距離補正",
        "_OutlineDeleteMesh" => "輪郭線マスク消去",
        // lilToon リム・逆光・マットキャップ・反射・ラメ
        "_UseRim" => "リムライト 有効",
        "_RimColor" => "リムライト色",
        "_RimColorTex" => "リムライトテクスチャ",
        "_RimBorder" => "リムライト境界",
        "_RimBlur" => "リムライトぼかし",
        "_RimFresnelPower" => "リムライト強度",
        "_UseBacklight" => "逆光ライト 有効",
        "_BacklightColor" => "逆光ライト色",
        "_UseMatCap" => "マットキャップ 有効",
        "_MatCapColor" => "マットキャップ色",
        "_MatCapTex" => "マットキャップテクスチャ",
        "_MatCapBlend" => "マットキャップ強度",
        "_MatCapBlendMask" => "マットキャップマスク",
        "_UseMatCap2nd" => "マットキャップ2nd 有効",
        "_MatCap2ndColor" => "マットキャップ2nd色",
        "_MatCap2ndTex" => "マットキャップ2ndテクスチャ",
        "_UseReflection" => "反射 有効",
        "_UseGlitter" => "ラメ 有効",
        "_GlitterColor" => "ラメ色",
        "_GlitterColorTex" => "ラメテクスチャ",
        // lilToon ライティング・その他
        "_LightMinLimit" => "明るさ下限",
        "_LightMaxLimit" => "明るさ上限",
        "_AsUnlit" => "Unlit 化",
        "_VertexLightStrength" => "頂点ライト強度",
        "_MonochromeLighting" => "モノクロライティング",
        "_ShadowNormalStrength" => "影法線強度",
        "_RenderQueue" => "描画順",
        // マテリアルメタ項目
        "m_CustomRenderQueue" => "描画順",
        "m_EnableInstancingVariants" => "GPU インスタンシング",
        _ => return None,
    };
    Some(label)
}

/// Unity 組み込みシェーダーの既知 `(guid, fileID)` を表示名へ解決する。
pub fn builtin_shader_name(guid: Option<&str>, file_id: Option<i64>) -> Option<&'static str> {
    let is_builtin_extra = guid
        .map(|g| g.eq_ignore_ascii_case("0000000000000000f000000000000000"))
        .unwrap_or(false);
    if !is_builtin_extra {
        return None;
    }
    match file_id {
        Some(46) => Some("Standard"),
        Some(45) => Some("Standard (Specular setup)"),
        Some(10750) => Some("Unlit/Texture"),
        Some(10751) => Some("Unlit/Color"),
        Some(10752) => Some("Unlit/Transparent"),
        Some(10753) => Some("Sprites/Default"),
        Some(10754) => Some("UI/Default"),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MaterialSection {
    TexEnvs,
    Ints,
    Floats,
    Colors,
}

/// Unity の `.mat` YAML テキストを構造化パースする。
/// バイナリ `.mat` や未知フォーマットでもパニックせず空または部分結果を返す。
pub fn parse_material_yaml(yaml: &str) -> ParsedMaterial {
    let text = yaml.trim_start_matches('\u{feff}');
    let mut parsed = ParsedMaterial::default();
    let mut section: Option<(MaterialSection, usize)> = None;
    let mut current_tex: Option<(String, usize)> = None;
    let mut current_color: Option<(String, usize, [Option<f32>; 4])> = None;

    for raw_line in text.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('%') {
            continue;
        }
        if trimmed.starts_with("---") {
            flush_pending_color(&mut current_color, &mut parsed.colors);
            current_tex = None;
            section = None;
            continue;
        }

        let indent = leading_spaces(raw_line);

        if let Some((_, item_indent, _)) = current_color.as_ref() {
            if indent <= *item_indent {
                flush_pending_color(&mut current_color, &mut parsed.colors);
            }
        }

        if let Some((_, item_indent)) = current_tex.as_ref() {
            if indent <= *item_indent {
                current_tex = None;
            }
        }

        if let Some((sec, sec_indent)) = section {
            let stays_in_section = if trimmed.starts_with("- ") {
                indent >= sec_indent
            } else {
                indent > sec_indent
            };
            if !stays_in_section {
                flush_pending_color(&mut current_color, &mut parsed.colors);
                current_tex = None;
                section = None;
            } else {
                match sec {
                    MaterialSection::TexEnvs => {
                        if let Some(rest) = trimmed.strip_prefix("- ") {
                            if let Some((key_raw, _)) = rest.split_once(':') {
                                let prop = unquote_yaml(key_raw.trim());
                                if !prop.is_empty() {
                                    parsed.tex_envs.entry(prop.clone()).or_default();
                                    current_tex = Some((prop, indent));
                                }
                            }
                        } else if let Some((prop_name, _)) = current_tex.as_ref() {
                            if let Some((sub_key, sub_val)) = trimmed.split_once(':') {
                                let sub_key = sub_key.trim();
                                let sub_val = sub_val.trim();
                                if let Some(entry) = parsed.tex_envs.get_mut(prop_name) {
                                    match sub_key {
                                        "m_Texture" => {
                                            let map = parse_inline_map(sub_val);
                                            entry.texture_guid =
                                                map.get("guid").and_then(|g| normalize_guid(g));
                                        }
                                        "m_Scale" => {
                                            entry.scale = parse_inline_vec2(sub_val);
                                        }
                                        "m_Offset" => {
                                            entry.offset = parse_inline_vec2(sub_val);
                                        }
                                        _ => {}
                                    }
                                }
                            }
                        }
                        continue;
                    }
                    MaterialSection::Colors => {
                        if let Some(rest) = trimmed.strip_prefix("- ") {
                            flush_pending_color(&mut current_color, &mut parsed.colors);
                            if let Some((key_raw, val_raw)) = rest.split_once(':') {
                                let prop = unquote_yaml(key_raw.trim());
                                let val = val_raw.trim();
                                if !prop.is_empty() {
                                    if let Some(color) = parse_inline_color(val) {
                                        parsed.colors.insert(prop, color);
                                    } else if val.is_empty() {
                                        current_color = Some((prop, indent, [None; 4]));
                                    }
                                }
                            }
                        } else if let Some((_, _, channels)) = current_color.as_mut() {
                            if let Some((ch, v_raw)) = trimmed.split_once(':') {
                                if let Ok(v) = v_raw.trim().parse::<f32>() {
                                    match ch.trim() {
                                        "r" => channels[0] = Some(v),
                                        "g" => channels[1] = Some(v),
                                        "b" => channels[2] = Some(v),
                                        "a" => channels[3] = Some(v),
                                        _ => {}
                                    }
                                }
                            }
                        }
                        continue;
                    }
                    MaterialSection::Floats => {
                        if let Some(rest) = trimmed.strip_prefix("- ") {
                            if let Some((key_raw, val_raw)) = rest.split_once(':') {
                                let prop = unquote_yaml(key_raw.trim());
                                if !prop.is_empty() {
                                    if let Ok(v) = val_raw.trim().parse::<f64>() {
                                        if v.is_finite() {
                                            parsed.floats.insert(prop, v);
                                        }
                                    }
                                }
                            }
                        }
                        continue;
                    }
                    MaterialSection::Ints => {
                        if let Some(rest) = trimmed.strip_prefix("- ") {
                            if let Some((key_raw, val_raw)) = rest.split_once(':') {
                                let prop = unquote_yaml(key_raw.trim());
                                if !prop.is_empty() {
                                    if let Ok(v) = val_raw.trim().parse::<i64>() {
                                        parsed.ints.insert(prop, v);
                                    }
                                }
                            }
                        }
                        continue;
                    }
                }
            }
        }

        let Some((key, value)) = trimmed.split_once(':') else {
            continue;
        };
        let key = key.trim();
        let val = value.trim();

        match key {
            "m_Name" if parsed.name.is_none() => {
                let name = unquote_yaml(val);
                if !name.is_empty() {
                    parsed.name = Some(name);
                }
            }
            "m_Shader" => {
                let map = parse_inline_map(val);
                if let Some(fid) = map.get("fileID").and_then(|v| v.parse::<i64>().ok()) {
                    parsed.shader_file_id = Some(fid);
                }
                if let Some(guid) = map.get("guid").and_then(|g| normalize_guid(g)) {
                    parsed.shader_guid = Some(guid);
                }
            }
            "m_CustomRenderQueue" => {
                if let Ok(q) = val.parse::<i64>() {
                    parsed.render_queue = Some(q);
                }
            }
            "m_EnableInstancingVariants" => {
                if let Some(flag) = parse_yaml_bool(val) {
                    parsed.instancing = Some(flag);
                }
            }
            "m_TexEnvs" if val.is_empty() => {
                section = Some((MaterialSection::TexEnvs, indent));
            }
            "m_Ints" if val.is_empty() => {
                section = Some((MaterialSection::Ints, indent));
            }
            "m_Floats" if val.is_empty() => {
                section = Some((MaterialSection::Floats, indent));
            }
            "m_Colors" if val.is_empty() => {
                section = Some((MaterialSection::Colors, indent));
            }
            _ => {}
        }
    }

    flush_pending_color(&mut current_color, &mut parsed.colors);
    parsed
}

#[derive(Debug, Default)]
struct PlatformTextureEntry {
    build_target: String,
    overridden: bool,
    max_texture_size: Option<i64>,
    texture_compression: Option<i64>,
    crunched_compression: Option<bool>,
}

/// Unity の `TextureImporter` `.meta` YAML を構造化パースする。
/// `TextureImporter:` を含まない `.meta`（マテリアル・モデル・フォルダ等）は `None` を返す。
pub fn parse_texture_meta_yaml(yaml: &str) -> Option<TextureImportSettings> {
    let text = yaml.trim_start_matches('\u{feff}');
    let mut guid: Option<String> = None;
    let mut saw_texture_importer = false;
    let mut in_texture_importer = false;
    let mut importer_indent = 0usize;

    let mut sub_section: Option<(&str, usize)> = None;
    let mut top_max_size: Option<i64> = None;
    let mut top_compression: Option<i64> = None;
    let mut top_crunched: Option<bool> = None;
    let mut srgb_texture: Option<bool> = None;
    let mut mipmap_enabled: Option<bool> = None;
    let mut filter_mode: Option<i64> = None;
    let mut alpha_is_transparency: Option<bool> = None;

    let mut platforms: Vec<PlatformTextureEntry> = Vec::new();
    let mut current_platform: Option<PlatformTextureEntry> = None;

    for raw_line in text.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = leading_spaces(raw_line);

        if indent == 0 {
            if let Some((key, val)) = trimmed.split_once(':') {
                let key = key.trim();
                let val = val.trim();
                if key == "guid" {
                    guid = normalize_guid(val);
                    continue;
                }
                if key == "TextureImporter" {
                    saw_texture_importer = true;
                    in_texture_importer = true;
                    importer_indent = indent;
                    sub_section = None;
                    continue;
                }
                if in_texture_importer {
                    // 別トップレベルキー（userData 等）に到達
                    if let Some(entry) = current_platform.take() {
                        platforms.push(entry);
                    }
                    sub_section = None;
                    in_texture_importer = false;
                }
            }
            continue;
        }

        if !in_texture_importer || indent <= importer_indent {
            continue;
        }

        if let Some((sec_name, sec_indent)) = sub_section {
            let stays = if sec_name == "platformSettings" && trimmed.starts_with("- ") {
                indent >= sec_indent
            } else {
                indent > sec_indent
            };
            if !stays {
                if sec_name == "platformSettings" {
                    if let Some(entry) = current_platform.take() {
                        platforms.push(entry);
                    }
                }
                sub_section = None;
            }
        }

        if let Some((sec_name, _)) = sub_section {
            match sec_name {
                "mipmaps" => {
                    if let Some((k, v)) = trimmed.split_once(':') {
                        match k.trim() {
                            "enableMipMap" => mipmap_enabled = parse_yaml_bool(v.trim()),
                            "sRGBTexture" => srgb_texture = parse_yaml_bool(v.trim()),
                            _ => {}
                        }
                    }
                    continue;
                }
                "textureSettings" => {
                    if let Some((k, v)) = trimmed.split_once(':') {
                        if k.trim() == "filterMode" {
                            filter_mode = v.trim().parse::<i64>().ok();
                        }
                    }
                    continue;
                }
                "platformSettings" => {
                    let kv_str = if let Some(rest) = trimmed.strip_prefix("- ") {
                        if let Some(entry) = current_platform.take() {
                            platforms.push(entry);
                        }
                        current_platform = Some(PlatformTextureEntry::default());
                        rest
                    } else {
                        trimmed
                    };
                    if let (Some(entry), Some((k, v))) =
                        (current_platform.as_mut(), kv_str.split_once(':'))
                    {
                        let v = v.trim();
                        match k.trim() {
                            "buildTarget" => entry.build_target = unquote_yaml(v),
                            "overridden" => {
                                entry.overridden = parse_yaml_bool(v).unwrap_or(false);
                            }
                            "maxTextureSize" => entry.max_texture_size = v.parse::<i64>().ok(),
                            "textureCompression" => {
                                entry.texture_compression = v.parse::<i64>().ok()
                            }
                            "crunchedCompression" => {
                                entry.crunched_compression = parse_yaml_bool(v)
                            }
                            _ => {}
                        }
                    }
                    continue;
                }
                _ => {}
            }
        }

        if let Some((key, val)) = trimmed.split_once(':') {
            let key = key.trim();
            let val = val.trim();
            match key {
                "mipmaps" if val.is_empty() => sub_section = Some(("mipmaps", indent)),
                "textureSettings" if val.is_empty() => {
                    sub_section = Some(("textureSettings", indent))
                }
                "platformSettings" if val.is_empty() => {
                    sub_section = Some(("platformSettings", indent))
                }
                "maxTextureSize" => top_max_size = val.parse::<i64>().ok(),
                "textureCompression" => top_compression = val.parse::<i64>().ok(),
                "crunchedCompression" => top_crunched = parse_yaml_bool(val),
                "alphaIsTransparency" => alpha_is_transparency = parse_yaml_bool(val),
                "enableMipMap" if mipmap_enabled.is_none() => {
                    mipmap_enabled = parse_yaml_bool(val);
                }
                "sRGBTexture" if srgb_texture.is_none() => {
                    srgb_texture = parse_yaml_bool(val);
                }
                "filterMode" if filter_mode.is_none() => {
                    filter_mode = val.parse::<i64>().ok();
                }
                _ => {}
            }
        }
    }

    if let Some(entry) = current_platform.take() {
        platforms.push(entry);
    }

    if !saw_texture_importer {
        return None;
    }

    // Windows PC 向け: Standalone が明示上書きされていれば優先、なければ DefaultTexturePlatform、最後にトップレベル。
    let standalone_override = platforms
        .iter()
        .find(|p| p.overridden && p.build_target.eq_ignore_ascii_case("Standalone"));
    let default_platform = platforms.iter().find(|p| {
        p.build_target
            .eq_ignore_ascii_case("DefaultTexturePlatform")
    });
    let chosen = standalone_override.or(default_platform);

    let max_texture_size = chosen
        .and_then(|p| p.max_texture_size)
        .or_else(|| default_platform.and_then(|p| p.max_texture_size))
        .or(top_max_size);
    let texture_compression = chosen
        .and_then(|p| p.texture_compression)
        .or_else(|| default_platform.and_then(|p| p.texture_compression))
        .or(top_compression);
    let crunched_compression = chosen
        .and_then(|p| p.crunched_compression)
        .or_else(|| default_platform.and_then(|p| p.crunched_compression))
        .or(top_crunched);

    Some(TextureImportSettings {
        guid,
        max_texture_size,
        texture_compression,
        crunched_compression,
        srgb_texture,
        mipmap_enabled,
        filter_mode,
        alpha_is_transparency,
    })
}

/// 2 時点の `.mat` YAML から構造化マテリアル差分を生成する。
/// 差分が一切ない場合は `None` を返す。
pub fn diff_materials(
    path: &str,
    left_yaml: Option<&str>,
    right_yaml: Option<&str>,
    shared_meshes: Vec<String>,
    shader_names: &HashMap<String, String>,
) -> Option<MaterialDiffItem> {
    let shared_meshes = dedup_preserve_order(shared_meshes);
    let fallback_name = file_stem_from_path(path);

    match (left_yaml, right_yaml) {
        (None, None) => None,
        (None, Some(rhs_raw)) => {
            let rhs = parse_material_yaml(rhs_raw);
            let display_name = rhs.name.clone().unwrap_or(fallback_name);
            let shader_change = if rhs.shader_guid.is_some() || rhs.shader_file_id.is_some() {
                Some(ShaderChangeItem {
                    change_kind: "added".to_owned(),
                    before_guid: None,
                    after_guid: rhs.shader_guid.clone(),
                    before_file_id: None,
                    after_file_id: rhs.shader_file_id,
                    before_name: None,
                    after_name: resolve_shader_name(
                        rhs.shader_guid.as_deref(),
                        rhs.shader_file_id,
                        shader_names,
                    ),
                    before_version: UNKNOWN_VERSION.to_owned(),
                    after_version: UNKNOWN_VERSION.to_owned(),
                })
            } else {
                None
            };
            let color_changes = rhs
                .colors
                .into_iter()
                .map(|(prop, after)| ColorChangeItem {
                    label: material_property_label(&prop).map(str::to_owned),
                    property_name: prop,
                    before: None,
                    after: Some(after),
                })
                .collect();
            let texture_slot_changes = rhs
                .tex_envs
                .into_iter()
                .filter(|(_, env)| env.has_assignment())
                .map(|(prop, after)| TexSlotChangeItem {
                    label: material_property_label(&prop).map(str::to_owned),
                    property_name: prop,
                    before: None,
                    after: Some(after),
                    texture_changed: true,
                    transform_changed: false,
                })
                .collect();
            Some(MaterialDiffItem {
                path: path.to_owned(),
                display_name,
                change_kind: "added".to_owned(),
                shared_meshes,
                shader_change,
                color_changes,
                number_changes: Vec::new(),
                texture_slot_changes,
                parse_warning: None,
            })
        }
        (Some(lhs_raw), None) => {
            let lhs = parse_material_yaml(lhs_raw);
            let display_name = lhs.name.clone().unwrap_or(fallback_name);
            let shader_change = if lhs.shader_guid.is_some() || lhs.shader_file_id.is_some() {
                Some(ShaderChangeItem {
                    change_kind: "deleted".to_owned(),
                    before_guid: lhs.shader_guid.clone(),
                    after_guid: None,
                    before_file_id: lhs.shader_file_id,
                    after_file_id: None,
                    before_name: resolve_shader_name(
                        lhs.shader_guid.as_deref(),
                        lhs.shader_file_id,
                        shader_names,
                    ),
                    after_name: None,
                    before_version: UNKNOWN_VERSION.to_owned(),
                    after_version: UNKNOWN_VERSION.to_owned(),
                })
            } else {
                None
            };
            let color_changes = lhs
                .colors
                .into_iter()
                .map(|(prop, before)| ColorChangeItem {
                    label: material_property_label(&prop).map(str::to_owned),
                    property_name: prop,
                    before: Some(before),
                    after: None,
                })
                .collect();
            let texture_slot_changes = lhs
                .tex_envs
                .into_iter()
                .filter(|(_, env)| env.has_assignment())
                .map(|(prop, before)| TexSlotChangeItem {
                    label: material_property_label(&prop).map(str::to_owned),
                    property_name: prop,
                    before: Some(before),
                    after: None,
                    texture_changed: true,
                    transform_changed: false,
                })
                .collect();
            Some(MaterialDiffItem {
                path: path.to_owned(),
                display_name,
                change_kind: "deleted".to_owned(),
                shared_meshes,
                shader_change,
                color_changes,
                number_changes: Vec::new(),
                texture_slot_changes,
                parse_warning: None,
            })
        }
        (Some(lhs_raw), Some(rhs_raw)) => {
            if lhs_raw == rhs_raw {
                return None;
            }
            let lhs = parse_material_yaml(lhs_raw);
            let rhs = parse_material_yaml(rhs_raw);
            let display_name = rhs
                .name
                .clone()
                .or_else(|| lhs.name.clone())
                .unwrap_or(fallback_name);

            if lhs.is_empty() || rhs.is_empty() {
                return Some(MaterialDiffItem {
                    path: path.to_owned(),
                    display_name,
                    change_kind: "modified".to_owned(),
                    shared_meshes,
                    shader_change: None,
                    color_changes: Vec::new(),
                    number_changes: Vec::new(),
                    texture_slot_changes: Vec::new(),
                    parse_warning: Some(
                        "テキスト形式のマテリアルとして解析できなかったため詳細差分を取得できません"
                            .to_owned(),
                    ),
                });
            }

            let shader_change = diff_shader_refs(
                lhs.shader_guid.as_deref(),
                lhs.shader_file_id,
                None,
                None,
                rhs.shader_guid.as_deref(),
                rhs.shader_file_id,
                None,
                None,
                shader_names,
            );

            let mut color_changes = Vec::new();
            for key in union_keys(&lhs.colors, &rhs.colors) {
                let before = lhs.colors.get(key);
                let after = rhs.colors.get(key);
                let changed = match (before, after) {
                    (Some(a), Some(b)) => !a.approx_eq(b),
                    (None, None) => false,
                    _ => true,
                };
                if changed {
                    color_changes.push(ColorChangeItem {
                        property_name: key.to_owned(),
                        label: material_property_label(key).map(str::to_owned),
                        before: before.cloned(),
                        after: after.cloned(),
                    });
                }
            }

            let mut number_changes = Vec::new();
            if lhs.render_queue != rhs.render_queue {
                number_changes.push(NumberChangeItem {
                    property_name: "m_CustomRenderQueue".to_owned(),
                    label: material_property_label("m_CustomRenderQueue").map(str::to_owned),
                    before: lhs.render_queue.map(|v| v as f64),
                    after: rhs.render_queue.map(|v| v as f64),
                    is_int: true,
                });
            }
            if lhs.instancing != rhs.instancing {
                number_changes.push(NumberChangeItem {
                    property_name: "m_EnableInstancingVariants".to_owned(),
                    label: material_property_label("m_EnableInstancingVariants").map(str::to_owned),
                    before: lhs.instancing.map(|b| if b { 1.0 } else { 0.0 }),
                    after: rhs.instancing.map(|b| if b { 1.0 } else { 0.0 }),
                    is_int: true,
                });
            }
            for key in union_keys(&lhs.ints, &rhs.ints) {
                let before = lhs.ints.get(key).copied();
                let after = rhs.ints.get(key).copied();
                if before != after {
                    number_changes.push(NumberChangeItem {
                        property_name: key.to_owned(),
                        label: material_property_label(key).map(str::to_owned),
                        before: before.map(|v| v as f64),
                        after: after.map(|v| v as f64),
                        is_int: true,
                    });
                }
            }
            for key in union_keys(&lhs.floats, &rhs.floats) {
                let before = lhs.floats.get(key).copied();
                let after = rhs.floats.get(key).copied();
                let changed = match (before, after) {
                    (Some(a), Some(b)) => !approx_eq_f64(a, b, FLOAT_EPSILON),
                    (None, None) => false,
                    _ => true,
                };
                if changed {
                    number_changes.push(NumberChangeItem {
                        property_name: key.to_owned(),
                        label: material_property_label(key).map(str::to_owned),
                        before,
                        after,
                        is_int: false,
                    });
                }
            }

            let mut texture_slot_changes = Vec::new();
            for key in union_keys(&lhs.tex_envs, &rhs.tex_envs) {
                let before = lhs.tex_envs.get(key);
                let after = rhs.tex_envs.get(key);
                let (texture_changed, transform_changed) = match (before, after) {
                    (Some(a), Some(b)) => (
                        !opt_str_eq_ci(a.texture_guid.as_deref(), b.texture_guid.as_deref()),
                        !a.transform_eq(b),
                    ),
                    (None, Some(b)) => {
                        (b.has_assignment(), b.scale.is_some() || b.offset.is_some())
                    }
                    (Some(a), None) => {
                        (a.has_assignment(), a.scale.is_some() || a.offset.is_some())
                    }
                    (None, None) => (false, false),
                };
                if texture_changed || transform_changed {
                    texture_slot_changes.push(TexSlotChangeItem {
                        property_name: key.to_owned(),
                        label: material_property_label(key).map(str::to_owned),
                        before: before.cloned(),
                        after: after.cloned(),
                        texture_changed,
                        transform_changed,
                    });
                }
            }

            if shader_change.is_none()
                && color_changes.is_empty()
                && number_changes.is_empty()
                && texture_slot_changes.is_empty()
            {
                return None;
            }

            Some(MaterialDiffItem {
                path: path.to_owned(),
                display_name,
                change_kind: "modified".to_owned(),
                shared_meshes,
                shader_change,
                color_changes,
                number_changes,
                texture_slot_changes,
                parse_warning: None,
            })
        }
    }
}

/// 2 時点のテクスチャ（内容 SHA-256 および `.meta` インポート設定）から構造化テクスチャ差分を生成する。
/// 同名上書きによる内容差と、インポート設定差と、追加/削除を区別する。
pub fn diff_texture_entry(
    path: &str,
    left_sha256: Option<&str>,
    right_sha256: Option<&str>,
    left_meta: Option<&str>,
    right_meta: Option<&str>,
) -> Option<TextureDiffItem> {
    let left_hash = left_sha256.and_then(normalize_non_empty_lower);
    let right_hash = right_sha256.and_then(normalize_non_empty_lower);
    let left_settings = left_meta.and_then(parse_texture_meta_yaml);
    let right_settings = right_meta.and_then(parse_texture_meta_yaml);

    let import_settings_changes =
        diff_texture_settings(left_settings.as_ref(), right_settings.as_ref());

    let guid = right_settings
        .as_ref()
        .and_then(|s| s.guid.clone())
        .or_else(|| left_settings.as_ref().and_then(|s| s.guid.clone()));

    let (change_kind, content_changed) = match (&left_hash, &right_hash) {
        (None, Some(_)) => ("added".to_owned(), true),
        (Some(_), None) => ("deleted".to_owned(), true),
        (Some(l), Some(r)) => {
            let changed = l != r;
            if !changed && import_settings_changes.is_empty() {
                return None;
            }
            ("modified".to_owned(), changed)
        }
        (None, None) => {
            if import_settings_changes.is_empty() {
                return None;
            }
            match (&left_settings, &right_settings) {
                (None, Some(_)) => ("added".to_owned(), false),
                (Some(_), None) => ("deleted".to_owned(), false),
                _ => ("modified".to_owned(), false),
            }
        }
    };

    Some(TextureDiffItem {
        path: path.to_owned(),
        display_name: file_name_from_path(path),
        guid,
        change_kind,
        content_changed,
        left_sha256: left_hash,
        right_sha256: right_hash,
        import_settings_changes,
        left_thumbnail_ref: None,
        right_thumbnail_ref: None,
        original_size_compare_available: false,
        compare_note: Some(THUMBNAIL_ONLY_NOTE.to_owned()),
    })
}

/// Unity 拡張が同時抽出した 2 時点の設定スナップショット JSON から構造化差分を生成する。
/// Git 復元点を持たない `visual_only` 記録同士でもマテリアル・テクスチャ・シェーダー比較を実現する。
pub fn diff_visual_snapshots(
    left_snapshot: Option<&Value>,
    right_snapshot: Option<&Value>,
) -> VisualStructuredDiff {
    let mut result = VisualStructuredDiff {
        source: "snapshot_diff".to_owned(),
        ..Default::default()
    };

    let left_snap = left_snapshot.map(parse_snapshot_doc).unwrap_or_default();
    let right_snap = right_snapshot.map(parse_snapshot_doc).unwrap_or_default();

    let mut shader_names: HashMap<String, String> = HashMap::new();
    for s in left_snap
        .shaders
        .values()
        .chain(right_snap.shaders.values())
    {
        if let (Some(g), Some(n)) = (&s.guid, &s.name) {
            shader_names.insert(g.clone(), n.clone());
        }
    }

    // 1. マテリアル差分
    let mat_keys: BTreeSet<&String> = left_snap
        .materials
        .keys()
        .chain(right_snap.materials.keys())
        .collect();
    for key in mat_keys {
        let lhs = left_snap.materials.get(key);
        let rhs = right_snap.materials.get(key);
        if let Some(item) = diff_snapshot_material(lhs, rhs, &shader_names) {
            result.materials.push(item);
        }
    }

    // 2. テクスチャ差分
    let tex_keys: BTreeSet<&String> = left_snap
        .textures
        .keys()
        .chain(right_snap.textures.keys())
        .collect();
    for key in tex_keys {
        let lhs = left_snap.textures.get(key);
        let rhs = right_snap.textures.get(key);
        if let Some(item) = diff_snapshot_texture(lhs, rhs) {
            result.textures.push(item);
        }
    }

    // 3. シェーダー差分（マテリアル参照変更 + スナップショット上の同一シェーダー更新）
    let mut shader_map: BTreeMap<ShaderAggKey, ShaderDiffItem> = BTreeMap::new();

    for mat in &result.materials {
        let Some(sc) = &mat.shader_change else {
            continue;
        };
        let mat_has_other_changes = !mat.color_changes.is_empty()
            || !mat.number_changes.is_empty()
            || !mat.texture_slot_changes.is_empty();
        let key = ShaderAggKey::from_shader_change(sc);
        let entry = shader_map.entry(key).or_insert_with(|| ShaderDiffItem {
            change_kind: sc.change_kind.clone(),
            before_guid: sc.before_guid.clone(),
            after_guid: sc.after_guid.clone(),
            before_name: sc.before_name.clone(),
            after_name: sc.after_name.clone(),
            before_version: sc.before_version.clone(),
            after_version: sc.after_version.clone(),
            affected_materials: Vec::new(),
            has_compound_changes: false,
        });
        if !entry.affected_materials.contains(&mat.path) {
            entry.affected_materials.push(mat.path.clone());
        }
        if mat_has_other_changes {
            entry.has_compound_changes = true;
        }
    }

    // スナップショットの `shaders` セクションから同一シェーダー更新・追加・削除を検出
    let shader_keys: BTreeSet<&String> = left_snap
        .shaders
        .keys()
        .chain(right_snap.shaders.keys())
        .collect();
    for key in shader_keys {
        match (left_snap.shaders.get(key), right_snap.shaders.get(key)) {
            (Some(l), Some(r)) => {
                let ver_changed = l.version != r.version;
                let hash_changed = l.sha256.is_some() && r.sha256.is_some() && l.sha256 != r.sha256;
                if ver_changed || hash_changed {
                    let before_ver = l
                        .version
                        .clone()
                        .unwrap_or_else(|| UNKNOWN_VERSION.to_owned());
                    let after_ver = r
                        .version
                        .clone()
                        .unwrap_or_else(|| UNKNOWN_VERSION.to_owned());
                    let agg_key = ShaderAggKey {
                        change_kind: "same_shader_updated".to_owned(),
                        before_id: l
                            .guid
                            .clone()
                            .or_else(|| l.name.clone())
                            .unwrap_or_default(),
                        after_id: r
                            .guid
                            .clone()
                            .or_else(|| r.name.clone())
                            .unwrap_or_default(),
                    };
                    let affected = collect_materials_using_shader(
                        &right_snap.materials,
                        r.guid.as_deref(),
                        r.name.as_deref(),
                    );
                    let entry = shader_map.entry(agg_key).or_insert_with(|| ShaderDiffItem {
                        change_kind: "same_shader_updated".to_owned(),
                        before_guid: l.guid.clone(),
                        after_guid: r.guid.clone(),
                        before_name: l.name.clone(),
                        after_name: r.name.clone(),
                        before_version: before_ver,
                        after_version: after_ver,
                        affected_materials: Vec::new(),
                        has_compound_changes: false,
                    });
                    for m in affected {
                        if !entry.affected_materials.contains(&m) {
                            entry.affected_materials.push(m);
                        }
                    }
                }
            }
            (None, Some(r)) => {
                let agg_key = ShaderAggKey {
                    change_kind: "added".to_owned(),
                    before_id: String::new(),
                    after_id: r
                        .guid
                        .clone()
                        .or_else(|| r.name.clone())
                        .unwrap_or_default(),
                };
                shader_map.entry(agg_key).or_insert_with(|| ShaderDiffItem {
                    change_kind: "added".to_owned(),
                    before_guid: None,
                    after_guid: r.guid.clone(),
                    before_name: None,
                    after_name: r.name.clone(),
                    before_version: UNKNOWN_VERSION.to_owned(),
                    after_version: r
                        .version
                        .clone()
                        .unwrap_or_else(|| UNKNOWN_VERSION.to_owned()),
                    affected_materials: collect_materials_using_shader(
                        &right_snap.materials,
                        r.guid.as_deref(),
                        r.name.as_deref(),
                    ),
                    has_compound_changes: false,
                });
            }
            (Some(l), None) => {
                let agg_key = ShaderAggKey {
                    change_kind: "deleted".to_owned(),
                    before_id: l
                        .guid
                        .clone()
                        .or_else(|| l.name.clone())
                        .unwrap_or_default(),
                    after_id: String::new(),
                };
                shader_map.entry(agg_key).or_insert_with(|| ShaderDiffItem {
                    change_kind: "deleted".to_owned(),
                    before_guid: l.guid.clone(),
                    after_guid: None,
                    before_name: l.name.clone(),
                    after_name: None,
                    before_version: l
                        .version
                        .clone()
                        .unwrap_or_else(|| UNKNOWN_VERSION.to_owned()),
                    after_version: UNKNOWN_VERSION.to_owned(),
                    affected_materials: collect_materials_using_shader(
                        &left_snap.materials,
                        l.guid.as_deref(),
                        l.name.as_deref(),
                    ),
                    has_compound_changes: false,
                });
            }
            (None, None) => {}
        }
    }

    result.shaders = shader_map.into_values().collect();
    annotate_compound_changes(&mut result);
    result
}

/// Git ファイル差分由来の `file_diff` と、Unity スナップショット JSON 由来の `snapshot_diff` を統合する。
/// - `.mat` / `.meta` の厳密なファイル差分を優先しつつ、共有メッシュ・シェーダー名/版・サムネイル参照を補完する。
/// - 片方にしか存在しない差分項目も欠落させずに統合する。
pub fn merge_structured_diffs(
    file_diff: VisualStructuredDiff,
    snapshot_diff: VisualStructuredDiff,
) -> VisualStructuredDiff {
    let mut materials_by_key: BTreeMap<String, MaterialDiffItem> = BTreeMap::new();
    for item in file_diff.materials {
        let key = normalize_asset_path_key(&item.path);
        materials_by_key.insert(key, item);
    }
    for snap_item in snapshot_diff.materials {
        let key = normalize_asset_path_key(&snap_item.path);
        if let Some(existing) = materials_by_key.get_mut(&key) {
            merge_material_item(existing, snap_item);
        } else {
            materials_by_key.insert(key, snap_item);
        }
    }

    let mut textures_by_key: BTreeMap<String, TextureDiffItem> = BTreeMap::new();
    for item in file_diff.textures {
        let key = normalize_asset_path_key(&item.path);
        textures_by_key.insert(key, item);
    }
    for snap_item in snapshot_diff.textures {
        let key = normalize_asset_path_key(&snap_item.path);
        if let Some(existing) = textures_by_key.get_mut(&key) {
            merge_texture_item(existing, snap_item);
        } else {
            textures_by_key.insert(key, snap_item);
        }
    }

    let mut shader_map: BTreeMap<ShaderAggKey, ShaderDiffItem> = BTreeMap::new();
    for item in file_diff
        .shaders
        .into_iter()
        .chain(snapshot_diff.shaders.into_iter())
    {
        let key = ShaderAggKey::from_shader_diff(&item);
        if let Some(existing) = shader_map.get_mut(&key) {
            merge_shader_item(existing, item);
        } else {
            shader_map.insert(key, item);
        }
    }
    // マテリアル側のシェーダー変更も未登録であれば集約へ反映する
    for mat in materials_by_key.values() {
        if let Some(sc) = &mat.shader_change {
            let key = ShaderAggKey::from_shader_change(sc);
            let entry = shader_map.entry(key).or_insert_with(|| ShaderDiffItem {
                change_kind: sc.change_kind.clone(),
                before_guid: sc.before_guid.clone(),
                after_guid: sc.after_guid.clone(),
                before_name: sc.before_name.clone(),
                after_name: sc.after_name.clone(),
                before_version: sc.before_version.clone(),
                after_version: sc.after_version.clone(),
                affected_materials: Vec::new(),
                has_compound_changes: false,
            });
            if !entry.affected_materials.contains(&mat.path) {
                entry.affected_materials.push(mat.path.clone());
            }
        }
    }

    let mut warnings = dedup_preserve_order(
        file_diff
            .warnings
            .into_iter()
            .chain(snapshot_diff.warnings.into_iter())
            .collect(),
    );

    let mut merged = VisualStructuredDiff {
        materials: materials_by_key.into_values().collect(),
        textures: textures_by_key.into_values().collect(),
        shaders: shader_map.into_values().collect(),
        warnings: Vec::new(),
        source: "merged".to_owned(),
    };
    annotate_compound_changes(&mut merged);
    warnings.extend(merged.warnings);
    merged.warnings = dedup_preserve_order(warnings);
    merged
}

// ============================================================================
// Internal helpers
// ============================================================================

#[derive(Debug, Default)]
struct ParsedSnapshotDoc {
    materials: BTreeMap<String, SnapshotMaterial>,
    textures: BTreeMap<String, SnapshotTexture>,
    shaders: BTreeMap<String, SnapshotShader>,
}

#[derive(Debug, Default)]
struct SnapshotMaterial {
    path: String,
    name: Option<String>,
    shader_guid: Option<String>,
    shader_file_id: Option<i64>,
    shader_name: Option<String>,
    shader_version: Option<String>,
    render_queue: Option<i64>,
    instancing: Option<bool>,
    shared_meshes: Vec<String>,
    colors: BTreeMap<String, MaterialColor>,
    floats: BTreeMap<String, f64>,
    ints: BTreeMap<String, i64>,
    tex_envs: BTreeMap<String, MaterialTexEnv>,
}

#[derive(Debug, Default)]
struct SnapshotTexture {
    path: String,
    guid: Option<String>,
    sha256: Option<String>,
    settings: Option<TextureImportSettings>,
    thumbnail_ref: Option<String>,
    original_size_available: bool,
}

#[derive(Debug, Default)]
struct SnapshotShader {
    guid: Option<String>,
    name: Option<String>,
    version: Option<String>,
    sha256: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct ShaderAggKey {
    change_kind: String,
    before_id: String,
    after_id: String,
}

impl ShaderAggKey {
    fn from_shader_change(sc: &ShaderChangeItem) -> Self {
        Self {
            change_kind: sc.change_kind.clone(),
            before_id: sc
                .before_guid
                .clone()
                .or_else(|| sc.before_name.clone())
                .unwrap_or_default()
                .to_ascii_lowercase(),
            after_id: sc
                .after_guid
                .clone()
                .or_else(|| sc.after_name.clone())
                .unwrap_or_default()
                .to_ascii_lowercase(),
        }
    }

    fn from_shader_diff(sd: &ShaderDiffItem) -> Self {
        Self {
            change_kind: sd.change_kind.clone(),
            before_id: sd
                .before_guid
                .clone()
                .or_else(|| sd.before_name.clone())
                .unwrap_or_default()
                .to_ascii_lowercase(),
            after_id: sd
                .after_guid
                .clone()
                .or_else(|| sd.after_name.clone())
                .unwrap_or_default()
                .to_ascii_lowercase(),
        }
    }
}

fn parse_snapshot_doc(doc: &Value) -> ParsedSnapshotDoc {
    let mut out = ParsedSnapshotDoc::default();

    let material_sources = [doc.get("materials"), doc.get("meshes")];
    for mats in material_sources.into_iter().flatten() {
        let items: Vec<(Option<&str>, &Value)> = match mats {
            Value::Array(arr) => arr.iter().map(|v| (None, v)).collect(),
            Value::Object(map) => map.iter().map(|(k, v)| (Some(k.as_str()), v)).collect(),
            _ => Vec::new(),
        };
        for (fallback_key, val) in items {
            let Some(obj) = val.as_object() else {
                continue;
            };
            let raw_path = pick_str(obj, &["path", "assetPath", "materialPath"]);
            let material_guid =
                pick_str(obj, &["materialGuid", "guid"]).and_then(|g| normalize_guid(&g));
            let material_local_id =
                pick_i64(obj, &["materialLocalId", "localId", "fileId", "fileID"])
                    .filter(|id| *id != 0)
                    .map(|id| id.to_string())
                    .or_else(|| {
                        pick_str(obj, &["materialLocalId", "localId"]).filter(|s| s != "0")
                    });

            let path = raw_path
                .clone()
                .or_else(|| fallback_key.map(str::to_owned))
                .or_else(|| material_guid.clone())
                .or_else(|| pick_str(obj, &["name", "materialName", "displayName"]))
                .unwrap_or_default();
            if path.is_empty() {
                continue;
            }
            // 通常の .mat ファイルはパス単体キーを維持（file_diff とのマージ互換）。
            // .fbx 埋め込みマテリアルやパス無し GUID 参照で materialLocalId がある場合は識別子で分離する。
            let base_key = normalize_asset_path_key(&path);
            let norm_key = match material_local_id.as_deref() {
                Some(lid) if !base_key.ends_with(".mat") => format!("{base_key}#{lid}"),
                _ => base_key,
            };
            let entry = out
                .materials
                .entry(norm_key)
                .or_insert_with(|| SnapshotMaterial {
                    path: path.clone(),
                    ..Default::default()
                });

            if entry.name.is_none() {
                entry.name = pick_str(obj, &["name", "materialName", "displayName"]);
            }

            // 共有メッシュ情報を集約（単一 mesh/slot・sharedMeshes 配列・v2 meshSlots 配列の全てに対応）
            if let Some(mesh) = pick_str(obj, &["mesh", "meshName", "rendererPath", "rendererName"])
            {
                let slot = pick_i64(obj, &["slot", "slotIndex", "materialSlot"]);
                let label = match slot {
                    Some(idx) => format!("{mesh} (slot {idx})"),
                    None => mesh,
                };
                if !entry.shared_meshes.contains(&label) {
                    entry.shared_meshes.push(label);
                }
            }
            for arr_key in ["sharedMeshes", "meshes"] {
                if let Some(Value::Array(arr)) = obj.get(arr_key) {
                    for m in arr.iter().filter_map(Value::as_str) {
                        let m = m.trim();
                        if !m.is_empty() && !entry.shared_meshes.iter().any(|x| x == m) {
                            entry.shared_meshes.push(m.to_owned());
                        }
                    }
                }
            }
            if let Some(Value::Array(arr)) = obj.get("meshSlots") {
                for item in arr {
                    let Some(mobj) = item.as_object() else {
                        continue;
                    };
                    if let Some(mesh) =
                        pick_str(mobj, &["meshName", "mesh", "rendererName", "rendererPath"])
                    {
                        let slot = pick_i64(mobj, &["materialSlot", "slot", "slotIndex"]);
                        let label = match slot {
                            Some(idx) => format!("{mesh} (slot {idx})"),
                            None => mesh,
                        };
                        if !entry.shared_meshes.contains(&label) {
                            entry.shared_meshes.push(label);
                        }
                    }
                }
            }

            // シェーダー参照
            if let Some(shader_val) = obj.get("shader") {
                match shader_val {
                    Value::String(s) if !s.trim().is_empty() => {
                        entry.shader_name = Some(s.trim().to_owned());
                    }
                    Value::Object(sobj) => {
                        entry.shader_name =
                            pick_str(sobj, &["name", "shaderName"]).or(entry.shader_name.take());
                        entry.shader_guid = pick_str(sobj, &["guid", "shaderGuid"])
                            .and_then(|g| normalize_guid(&g))
                            .or(entry.shader_guid.take());
                        entry.shader_file_id =
                            pick_i64(sobj, &["fileId", "fileID"]).or(entry.shader_file_id);
                        entry.shader_version = pick_str(sobj, &["version", "packageVersion"])
                            .or(entry.shader_version.take());
                    }
                    _ => {}
                }
            }
            if entry.shader_name.is_none() {
                entry.shader_name = pick_str(obj, &["shaderName"]);
            }
            if entry.shader_guid.is_none() {
                entry.shader_guid = pick_str(obj, &["shaderGuid"]).and_then(|g| normalize_guid(&g));
            }
            if entry.shader_file_id.is_none() {
                entry.shader_file_id = pick_i64(obj, &["shaderFileId", "shaderFileID"]);
            }
            if entry.shader_version.is_none() {
                entry.shader_version = pick_str(obj, &["shaderVersion"]);
            }

            if entry.render_queue.is_none() {
                entry.render_queue = pick_i64(obj, &["renderQueue", "customRenderQueue"]);
            }
            if entry.instancing.is_none() {
                entry.instancing = pick_bool(
                    obj,
                    &["instancing", "enableInstancing", "enableInstancingVariants"],
                );
            }

            // カラー
            if let Some(colors_val) = obj.get("colors") {
                parse_json_colors(colors_val, &mut entry.colors);
            }
            // Float
            if let Some(floats_val) = obj.get("floats") {
                parse_json_floats(floats_val, &mut entry.floats);
            }
            // Int
            if let Some(ints_val) = obj.get("ints") {
                parse_json_ints(ints_val, &mut entry.ints);
            }
            // TexEnvs
            if let Some(tex_val) = obj.get("texEnvs").or_else(|| obj.get("textures")) {
                parse_json_tex_envs(tex_val, &mut entry.tex_envs);
            }
        }
    }

    if let Some(textures) = doc.get("textures") {
        let items: Vec<(Option<&str>, &Value)> = match textures {
            Value::Array(arr) => arr.iter().map(|v| (None, v)).collect(),
            Value::Object(map) => map.iter().map(|(k, v)| (Some(k.as_str()), v)).collect(),
            _ => Vec::new(),
        };
        for (fallback_key, val) in items {
            let Some(obj) = val.as_object() else {
                continue;
            };
            let path = pick_str(obj, &["path", "assetPath", "texturePath"])
                .or_else(|| fallback_key.map(str::to_owned))
                .or_else(|| pick_str(obj, &["guid"]))
                .unwrap_or_default();
            if path.is_empty() {
                continue;
            }
            let guid = pick_str(obj, &["guid", "textureGuid"]).and_then(|g| normalize_guid(&g));
            let sha256 = pick_str(obj, &["sha256", "contentSha256", "hash", "contentHash"])
                .and_then(|s| normalize_non_empty_lower(&s));
            let thumbnail_ref = pick_str(obj, &["thumbnailRef", "thumbnailSha256", "thumbRef"]);
            let original_size_available = pick_bool(
                obj,
                &["originalSizeCompareAvailable", "originalSizeAvailable"],
            )
            .unwrap_or(false);

            let settings_obj = obj
                .get("importSettings")
                .or_else(|| obj.get("settings"))
                .and_then(Value::as_object)
                .unwrap_or(obj);
            let parsed_settings = parse_json_texture_settings(settings_obj, guid.clone());

            let norm_key = normalize_asset_path_key(&path);
            out.textures.insert(
                norm_key,
                SnapshotTexture {
                    path,
                    guid,
                    sha256,
                    settings: parsed_settings,
                    thumbnail_ref,
                    original_size_available,
                },
            );
        }
    }

    if let Some(shaders) = doc.get("shaders") {
        let items: Vec<(Option<&str>, &Value)> = match shaders {
            Value::Array(arr) => arr.iter().map(|v| (None, v)).collect(),
            Value::Object(map) => map.iter().map(|(k, v)| (Some(k.as_str()), v)).collect(),
            _ => Vec::new(),
        };
        for (fallback_key, val) in items {
            let Some(obj) = val.as_object() else {
                continue;
            };
            let guid = pick_str(obj, &["guid", "shaderGuid"]).and_then(|g| normalize_guid(&g));
            let name =
                pick_str(obj, &["name", "shaderName"]).or_else(|| fallback_key.map(str::to_owned));
            let version = pick_str(obj, &["version", "packageVersion"])
                .filter(|v| !v.is_empty() && v != UNKNOWN_VERSION);
            let sha256 = pick_str(obj, &["sha256", "contentSha256", "hash"])
                .and_then(|s| normalize_non_empty_lower(&s));
            let Some(key) = guid
                .clone()
                .or_else(|| name.as_ref().map(|n| n.to_ascii_lowercase()))
            else {
                continue;
            };
            out.shaders.insert(
                key,
                SnapshotShader {
                    guid,
                    name,
                    version,
                    sha256,
                },
            );
        }
    }

    out
}

fn diff_snapshot_material(
    lhs: Option<&SnapshotMaterial>,
    rhs: Option<&SnapshotMaterial>,
    shader_names: &HashMap<String, String>,
) -> Option<MaterialDiffItem> {
    match (lhs, rhs) {
        (None, None) => None,
        (None, Some(r)) => {
            let display_name = r
                .name
                .clone()
                .unwrap_or_else(|| file_stem_from_path(&r.path));
            let shader_change =
                if r.shader_guid.is_some() || r.shader_name.is_some() || r.shader_file_id.is_some()
                {
                    Some(ShaderChangeItem {
                        change_kind: "added".to_owned(),
                        before_guid: None,
                        after_guid: r.shader_guid.clone(),
                        before_file_id: None,
                        after_file_id: r.shader_file_id,
                        before_name: None,
                        after_name: r.shader_name.clone().or_else(|| {
                            resolve_shader_name(
                                r.shader_guid.as_deref(),
                                r.shader_file_id,
                                shader_names,
                            )
                        }),
                        before_version: UNKNOWN_VERSION.to_owned(),
                        after_version: r
                            .shader_version
                            .clone()
                            .unwrap_or_else(|| UNKNOWN_VERSION.to_owned()),
                    })
                } else {
                    None
                };
            let color_changes = r
                .colors
                .iter()
                .map(|(k, v)| ColorChangeItem {
                    property_name: k.clone(),
                    label: material_property_label(k).map(str::to_owned),
                    before: None,
                    after: Some(v.clone()),
                })
                .collect();
            let texture_slot_changes = r
                .tex_envs
                .iter()
                .filter(|(_, env)| env.has_assignment())
                .map(|(k, v)| TexSlotChangeItem {
                    property_name: k.clone(),
                    label: material_property_label(k).map(str::to_owned),
                    before: None,
                    after: Some(v.clone()),
                    texture_changed: true,
                    transform_changed: false,
                })
                .collect();
            Some(MaterialDiffItem {
                path: r.path.clone(),
                display_name,
                change_kind: "added".to_owned(),
                shared_meshes: dedup_preserve_order(r.shared_meshes.clone()),
                shader_change,
                color_changes,
                number_changes: Vec::new(),
                texture_slot_changes,
                parse_warning: None,
            })
        }
        (Some(l), None) => {
            let display_name = l
                .name
                .clone()
                .unwrap_or_else(|| file_stem_from_path(&l.path));
            let shader_change =
                if l.shader_guid.is_some() || l.shader_name.is_some() || l.shader_file_id.is_some()
                {
                    Some(ShaderChangeItem {
                        change_kind: "deleted".to_owned(),
                        before_guid: l.shader_guid.clone(),
                        after_guid: None,
                        before_file_id: l.shader_file_id,
                        after_file_id: None,
                        before_name: l.shader_name.clone().or_else(|| {
                            resolve_shader_name(
                                l.shader_guid.as_deref(),
                                l.shader_file_id,
                                shader_names,
                            )
                        }),
                        after_name: None,
                        before_version: l
                            .shader_version
                            .clone()
                            .unwrap_or_else(|| UNKNOWN_VERSION.to_owned()),
                        after_version: UNKNOWN_VERSION.to_owned(),
                    })
                } else {
                    None
                };
            let color_changes = l
                .colors
                .iter()
                .map(|(k, v)| ColorChangeItem {
                    property_name: k.clone(),
                    label: material_property_label(k).map(str::to_owned),
                    before: Some(v.clone()),
                    after: None,
                })
                .collect();
            let texture_slot_changes = l
                .tex_envs
                .iter()
                .filter(|(_, env)| env.has_assignment())
                .map(|(k, v)| TexSlotChangeItem {
                    property_name: k.clone(),
                    label: material_property_label(k).map(str::to_owned),
                    before: Some(v.clone()),
                    after: None,
                    texture_changed: true,
                    transform_changed: false,
                })
                .collect();
            Some(MaterialDiffItem {
                path: l.path.clone(),
                display_name,
                change_kind: "deleted".to_owned(),
                shared_meshes: dedup_preserve_order(l.shared_meshes.clone()),
                shader_change,
                color_changes,
                number_changes: Vec::new(),
                texture_slot_changes,
                parse_warning: None,
            })
        }
        (Some(l), Some(r)) => {
            let display_name = r
                .name
                .clone()
                .or_else(|| l.name.clone())
                .unwrap_or_else(|| file_stem_from_path(&r.path));
            let shared_meshes = dedup_preserve_order(
                l.shared_meshes
                    .iter()
                    .chain(r.shared_meshes.iter())
                    .cloned()
                    .collect(),
            );
            let shader_change = diff_shader_refs(
                l.shader_guid.as_deref(),
                l.shader_file_id,
                l.shader_name.as_deref(),
                l.shader_version.as_deref(),
                r.shader_guid.as_deref(),
                r.shader_file_id,
                r.shader_name.as_deref(),
                r.shader_version.as_deref(),
                shader_names,
            );

            let mut color_changes = Vec::new();
            for key in union_keys(&l.colors, &r.colors) {
                let before = l.colors.get(key);
                let after = r.colors.get(key);
                let changed = match (before, after) {
                    (Some(a), Some(b)) => !a.approx_eq(b),
                    (None, None) => false,
                    _ => true,
                };
                if changed {
                    color_changes.push(ColorChangeItem {
                        property_name: key.to_owned(),
                        label: material_property_label(key).map(str::to_owned),
                        before: before.cloned(),
                        after: after.cloned(),
                    });
                }
            }

            let mut number_changes = Vec::new();
            if l.render_queue != r.render_queue {
                number_changes.push(NumberChangeItem {
                    property_name: "m_CustomRenderQueue".to_owned(),
                    label: material_property_label("m_CustomRenderQueue").map(str::to_owned),
                    before: l.render_queue.map(|v| v as f64),
                    after: r.render_queue.map(|v| v as f64),
                    is_int: true,
                });
            }
            if l.instancing != r.instancing {
                number_changes.push(NumberChangeItem {
                    property_name: "m_EnableInstancingVariants".to_owned(),
                    label: material_property_label("m_EnableInstancingVariants").map(str::to_owned),
                    before: l.instancing.map(|b| if b { 1.0 } else { 0.0 }),
                    after: r.instancing.map(|b| if b { 1.0 } else { 0.0 }),
                    is_int: true,
                });
            }
            for key in union_keys(&l.ints, &r.ints) {
                let before = l.ints.get(key).copied();
                let after = r.ints.get(key).copied();
                if before != after {
                    number_changes.push(NumberChangeItem {
                        property_name: key.to_owned(),
                        label: material_property_label(key).map(str::to_owned),
                        before: before.map(|v| v as f64),
                        after: after.map(|v| v as f64),
                        is_int: true,
                    });
                }
            }
            for key in union_keys(&l.floats, &r.floats) {
                let before = l.floats.get(key).copied();
                let after = r.floats.get(key).copied();
                let changed = match (before, after) {
                    (Some(a), Some(b)) => !approx_eq_f64(a, b, FLOAT_EPSILON),
                    (None, None) => false,
                    _ => true,
                };
                if changed {
                    number_changes.push(NumberChangeItem {
                        property_name: key.to_owned(),
                        label: material_property_label(key).map(str::to_owned),
                        before,
                        after,
                        is_int: false,
                    });
                }
            }

            let mut texture_slot_changes = Vec::new();
            for key in union_keys(&l.tex_envs, &r.tex_envs) {
                let before = l.tex_envs.get(key);
                let after = r.tex_envs.get(key);
                let (texture_changed, transform_changed) = match (before, after) {
                    (Some(a), Some(b)) => (
                        !opt_str_eq_ci(a.texture_guid.as_deref(), b.texture_guid.as_deref()),
                        !a.transform_eq(b),
                    ),
                    (None, Some(b)) => {
                        (b.has_assignment(), b.scale.is_some() || b.offset.is_some())
                    }
                    (Some(a), None) => {
                        (a.has_assignment(), a.scale.is_some() || a.offset.is_some())
                    }
                    (None, None) => (false, false),
                };
                if texture_changed || transform_changed {
                    texture_slot_changes.push(TexSlotChangeItem {
                        property_name: key.to_owned(),
                        label: material_property_label(key).map(str::to_owned),
                        before: before.cloned(),
                        after: after.cloned(),
                        texture_changed,
                        transform_changed,
                    });
                }
            }

            if shader_change.is_none()
                && color_changes.is_empty()
                && number_changes.is_empty()
                && texture_slot_changes.is_empty()
            {
                return None;
            }

            Some(MaterialDiffItem {
                path: r.path.clone(),
                display_name,
                change_kind: "modified".to_owned(),
                shared_meshes,
                shader_change,
                color_changes,
                number_changes,
                texture_slot_changes,
                parse_warning: None,
            })
        }
    }
}

fn diff_snapshot_texture(
    lhs: Option<&SnapshotTexture>,
    rhs: Option<&SnapshotTexture>,
) -> Option<TextureDiffItem> {
    let path = rhs
        .map(|t| t.path.as_str())
        .or_else(|| lhs.map(|t| t.path.as_str()))?;
    let import_settings_changes = diff_texture_settings(
        lhs.and_then(|t| t.settings.as_ref()),
        rhs.and_then(|t| t.settings.as_ref()),
    );
    let left_sha256 = lhs.and_then(|t| t.sha256.clone());
    let right_sha256 = rhs.and_then(|t| t.sha256.clone());
    let left_thumb = lhs.and_then(|t| t.thumbnail_ref.clone());
    let right_thumb = rhs.and_then(|t| t.thumbnail_ref.clone());
    let guid = rhs
        .and_then(|t| t.guid.clone())
        .or_else(|| lhs.and_then(|t| t.guid.clone()));

    let (change_kind, content_changed) = match (lhs, rhs) {
        (None, Some(_)) => ("added".to_owned(), true),
        (Some(_), None) => ("deleted".to_owned(), true),
        (Some(_), Some(_)) => {
            let hash_changed = match (&left_sha256, &right_sha256) {
                (Some(l), Some(r)) => l != r,
                (None, Some(_)) | (Some(_), None) => true,
                (None, None) => false,
            };
            let thumb_changed = match (&left_thumb, &right_thumb) {
                (Some(l), Some(r)) if left_sha256.is_none() && right_sha256.is_none() => l != r,
                _ => false,
            };
            let content_changed = hash_changed || thumb_changed;
            if !content_changed && import_settings_changes.is_empty() {
                return None;
            }
            ("modified".to_owned(), content_changed)
        }
        (None, None) => return None,
    };

    let original_size_compare_available = lhs.is_some_and(|t| t.original_size_available)
        && rhs.is_some_and(|t| t.original_size_available);
    let compare_note = if !original_size_compare_available {
        Some(THUMBNAIL_ONLY_NOTE.to_owned())
    } else {
        None
    };

    Some(TextureDiffItem {
        path: path.to_owned(),
        display_name: file_name_from_path(path),
        guid,
        change_kind,
        content_changed,
        left_sha256,
        right_sha256,
        import_settings_changes,
        left_thumbnail_ref: left_thumb,
        right_thumbnail_ref: right_thumb,
        original_size_compare_available,
        compare_note,
    })
}

#[allow(clippy::too_many_arguments)]
fn diff_shader_refs(
    left_guid: Option<&str>,
    left_file_id: Option<i64>,
    left_name_hint: Option<&str>,
    left_version_hint: Option<&str>,
    right_guid: Option<&str>,
    right_file_id: Option<i64>,
    right_name_hint: Option<&str>,
    right_version_hint: Option<&str>,
    shader_names: &HashMap<String, String>,
) -> Option<ShaderChangeItem> {
    let before_name = left_name_hint
        .map(str::to_owned)
        .or_else(|| resolve_shader_name(left_guid, left_file_id, shader_names));
    let after_name = right_name_hint
        .map(str::to_owned)
        .or_else(|| resolve_shader_name(right_guid, right_file_id, shader_names));
    let before_version = left_version_hint
        .filter(|v| !v.trim().is_empty())
        .unwrap_or(UNKNOWN_VERSION)
        .to_owned();
    let after_version = right_version_hint
        .filter(|v| !v.trim().is_empty())
        .unwrap_or(UNKNOWN_VERSION)
        .to_owned();

    let guid_changed = !opt_str_eq_ci(left_guid, right_guid);
    let file_id_changed = left_file_id != right_file_id
        && (left_guid.is_none()
            || right_guid.is_none()
            || left_guid
                .is_some_and(|g| g.eq_ignore_ascii_case("0000000000000000f000000000000000")));
    let name_changed_without_guid =
        left_guid.is_none() && right_guid.is_none() && before_name != after_name;

    if guid_changed || file_id_changed || name_changed_without_guid {
        return Some(ShaderChangeItem {
            change_kind: "reference_changed".to_owned(),
            before_guid: left_guid.map(str::to_owned),
            after_guid: right_guid.map(str::to_owned),
            before_file_id: left_file_id,
            after_file_id: right_file_id,
            before_name,
            after_name,
            before_version,
            after_version,
        });
    }

    if before_version != after_version
        && (before_version != UNKNOWN_VERSION || after_version != UNKNOWN_VERSION)
    {
        return Some(ShaderChangeItem {
            change_kind: "same_shader_updated".to_owned(),
            before_guid: left_guid.map(str::to_owned),
            after_guid: right_guid.map(str::to_owned),
            before_file_id: left_file_id,
            after_file_id: right_file_id,
            before_name,
            after_name,
            before_version,
            after_version,
        });
    }

    None
}

fn diff_texture_settings(
    left: Option<&TextureImportSettings>,
    right: Option<&TextureImportSettings>,
) -> Vec<SettingDelta> {
    let mut deltas = Vec::new();
    let l = left.cloned().unwrap_or_default();
    let r = right.cloned().unwrap_or_default();

    if l.max_texture_size != r.max_texture_size {
        deltas.push(SettingDelta {
            key: "maxTextureSize".to_owned(),
            label: "最大サイズ".to_owned(),
            before: l.max_texture_size.map(|v| format!("{v}px")),
            after: r.max_texture_size.map(|v| format!("{v}px")),
        });
    }
    if l.texture_compression != r.texture_compression {
        deltas.push(SettingDelta {
            key: "textureCompression".to_owned(),
            label: "圧縮".to_owned(),
            before: l.texture_compression.map(format_texture_compression),
            after: r.texture_compression.map(format_texture_compression),
        });
    }
    if l.crunched_compression != r.crunched_compression {
        deltas.push(SettingDelta {
            key: "crunchedCompression".to_owned(),
            label: "Crunch 圧縮".to_owned(),
            before: l.crunched_compression.map(format_on_off),
            after: r.crunched_compression.map(format_on_off),
        });
    }
    if l.srgb_texture != r.srgb_texture {
        deltas.push(SettingDelta {
            key: "sRGBTexture".to_owned(),
            label: "sRGB (カラーテクスチャ)".to_owned(),
            before: l.srgb_texture.map(format_on_off),
            after: r.srgb_texture.map(format_on_off),
        });
    }
    if l.mipmap_enabled != r.mipmap_enabled {
        deltas.push(SettingDelta {
            key: "enableMipMap".to_owned(),
            label: "ミップマップ".to_owned(),
            before: l.mipmap_enabled.map(format_on_off),
            after: r.mipmap_enabled.map(format_on_off),
        });
    }
    if l.filter_mode != r.filter_mode {
        deltas.push(SettingDelta {
            key: "filterMode".to_owned(),
            label: "フィルター".to_owned(),
            before: l.filter_mode.map(format_filter_mode),
            after: r.filter_mode.map(format_filter_mode),
        });
    }
    if l.alpha_is_transparency != r.alpha_is_transparency {
        deltas.push(SettingDelta {
            key: "alphaIsTransparency".to_owned(),
            label: "透過アルファ".to_owned(),
            before: l.alpha_is_transparency.map(format_on_off),
            after: r.alpha_is_transparency.map(format_on_off),
        });
    }
    deltas
}

fn merge_material_item(base: &mut MaterialDiffItem, snap: MaterialDiffItem) {
    let mut meshes = base.shared_meshes.clone();
    meshes.extend(snap.shared_meshes);
    base.shared_meshes = dedup_preserve_order(meshes);

    match (&mut base.shader_change, snap.shader_change) {
        (Some(b), Some(s)) => {
            if b.before_name.is_none() {
                b.before_name = s.before_name;
            }
            if b.after_name.is_none() {
                b.after_name = s.after_name;
            }
            if b.before_version == UNKNOWN_VERSION && s.before_version != UNKNOWN_VERSION {
                b.before_version = s.before_version;
            }
            if b.after_version == UNKNOWN_VERSION && s.after_version != UNKNOWN_VERSION {
                b.after_version = s.after_version;
            }
        }
        (None, Some(s)) => {
            base.shader_change = Some(s);
        }
        _ => {}
    }

    for c in snap.color_changes {
        if !base
            .color_changes
            .iter()
            .any(|x| x.property_name == c.property_name)
        {
            base.color_changes.push(c);
        }
    }
    for n in snap.number_changes {
        if !base
            .number_changes
            .iter()
            .any(|x| x.property_name == n.property_name)
        {
            base.number_changes.push(n);
        }
    }
    for t in snap.texture_slot_changes {
        if !base
            .texture_slot_changes
            .iter()
            .any(|x| x.property_name == t.property_name)
        {
            base.texture_slot_changes.push(t);
        }
    }
}

fn merge_texture_item(base: &mut TextureDiffItem, snap: TextureDiffItem) {
    base.content_changed = base.content_changed || snap.content_changed;
    if base.guid.is_none() {
        base.guid = snap.guid;
    }
    if base.left_sha256.is_none() {
        base.left_sha256 = snap.left_sha256;
    }
    if base.right_sha256.is_none() {
        base.right_sha256 = snap.right_sha256;
    }
    if base.left_thumbnail_ref.is_none() {
        base.left_thumbnail_ref = snap.left_thumbnail_ref;
    }
    if base.right_thumbnail_ref.is_none() {
        base.right_thumbnail_ref = snap.right_thumbnail_ref;
    }
    for delta in snap.import_settings_changes {
        if !base
            .import_settings_changes
            .iter()
            .any(|d| d.key == delta.key)
        {
            base.import_settings_changes.push(delta);
        }
    }
    base.original_size_compare_available =
        base.original_size_compare_available || snap.original_size_compare_available;
    if base.original_size_compare_available {
        base.compare_note = None;
    } else if base.compare_note.is_none() {
        base.compare_note = Some(THUMBNAIL_ONLY_NOTE.to_owned());
    }
}

fn merge_shader_item(base: &mut ShaderDiffItem, other: ShaderDiffItem) {
    if base.before_name.is_none() {
        base.before_name = other.before_name;
    }
    if base.after_name.is_none() {
        base.after_name = other.after_name;
    }
    if base.before_version == UNKNOWN_VERSION && other.before_version != UNKNOWN_VERSION {
        base.before_version = other.before_version;
    }
    if base.after_version == UNKNOWN_VERSION && other.after_version != UNKNOWN_VERSION {
        base.after_version = other.after_version;
    }
    let mut mats = base.affected_materials.clone();
    mats.extend(other.affected_materials);
    base.affected_materials = dedup_preserve_order(mats);
    base.has_compound_changes = base.has_compound_changes || other.has_compound_changes;
}

fn annotate_compound_changes(diff: &mut VisualStructuredDiff) {
    if diff.shaders.is_empty() {
        return;
    }
    let any_material_param_changed = diff.materials.iter().any(|m| {
        !m.color_changes.is_empty()
            || !m.number_changes.is_empty()
            || !m.texture_slot_changes.is_empty()
    });
    let any_texture_changed = !diff.textures.is_empty();
    let compound = any_material_param_changed || any_texture_changed;
    if compound {
        for shader in &mut diff.shaders {
            shader.has_compound_changes = true;
        }
        if !diff.warnings.iter().any(|w| w == COMPOUND_CHANGE_WARNING) {
            diff.warnings.push(COMPOUND_CHANGE_WARNING.to_owned());
        }
    }
}

fn collect_materials_using_shader(
    materials: &BTreeMap<String, SnapshotMaterial>,
    guid: Option<&str>,
    name: Option<&str>,
) -> Vec<String> {
    let mut out = Vec::new();
    for mat in materials.values() {
        let matched = match (guid, mat.shader_guid.as_deref()) {
            (Some(a), Some(b)) => a.eq_ignore_ascii_case(b),
            _ => match (name, mat.shader_name.as_deref()) {
                (Some(a), Some(b)) => a == b,
                _ => false,
            },
        };
        if matched && !out.contains(&mat.path) {
            out.push(mat.path.clone());
        }
    }
    out
}

fn parse_json_colors(val: &Value, out: &mut BTreeMap<String, MaterialColor>) {
    match val {
        Value::Object(map) => {
            for (prop, v) in map {
                if let Some(color) = parse_json_color_value(v) {
                    out.insert(prop.clone(), color);
                }
            }
        }
        Value::Array(arr) => {
            for item in arr {
                let Some(obj) = item.as_object() else {
                    continue;
                };
                let Some(prop) = pick_str(obj, &["propertyName", "name", "key"]) else {
                    continue;
                };
                let color = obj
                    .get("value")
                    .and_then(parse_json_color_value)
                    .or_else(|| parse_json_color_value(item));
                if let Some(color) = color {
                    out.insert(prop, color);
                }
            }
        }
        _ => {}
    }
}

fn parse_json_color_value(v: &Value) -> Option<MaterialColor> {
    match v {
        Value::Object(obj) => {
            let r = obj.get("r")?.as_f64()? as f32;
            let g = obj.get("g")?.as_f64()? as f32;
            let b = obj.get("b")?.as_f64()? as f32;
            let a = obj.get("a").and_then(Value::as_f64).unwrap_or(1.0) as f32;
            Some(MaterialColor::from_rgba(r, g, b, a))
        }
        Value::Array(arr) if arr.len() >= 3 => {
            let r = arr[0].as_f64()? as f32;
            let g = arr[1].as_f64()? as f32;
            let b = arr[2].as_f64()? as f32;
            let a = arr.get(3).and_then(Value::as_f64).unwrap_or(1.0) as f32;
            Some(MaterialColor::from_rgba(r, g, b, a))
        }
        Value::String(hex) => parse_hex_color(hex),
        _ => None,
    }
}

fn parse_hex_color(raw: &str) -> Option<MaterialColor> {
    let hex = raw.trim().strip_prefix('#')?;
    let parse_byte = |range: std::ops::Range<usize>| -> Option<f32> {
        u8::from_str_radix(hex.get(range)?, 16)
            .ok()
            .map(|b| b as f32 / 255.0)
    };
    match hex.len() {
        6 => Some(MaterialColor::from_rgba(
            parse_byte(0..2)?,
            parse_byte(2..4)?,
            parse_byte(4..6)?,
            1.0,
        )),
        8 => Some(MaterialColor::from_rgba(
            parse_byte(0..2)?,
            parse_byte(2..4)?,
            parse_byte(4..6)?,
            parse_byte(6..8)?,
        )),
        _ => None,
    }
}

fn parse_json_floats(val: &Value, out: &mut BTreeMap<String, f64>) {
    match val {
        Value::Object(map) => {
            for (prop, v) in map {
                if let Some(num) = v.as_f64().filter(|n| n.is_finite()) {
                    out.insert(prop.clone(), num);
                }
            }
        }
        Value::Array(arr) => {
            for item in arr {
                let Some(obj) = item.as_object() else {
                    continue;
                };
                if let (Some(prop), Some(num)) = (
                    pick_str(obj, &["propertyName", "name", "key"]),
                    obj.get("value")
                        .and_then(Value::as_f64)
                        .filter(|n| n.is_finite()),
                ) {
                    out.insert(prop, num);
                }
            }
        }
        _ => {}
    }
}

fn parse_json_ints(val: &Value, out: &mut BTreeMap<String, i64>) {
    match val {
        Value::Object(map) => {
            for (prop, v) in map {
                if let Some(num) = v.as_i64() {
                    out.insert(prop.clone(), num);
                }
            }
        }
        Value::Array(arr) => {
            for item in arr {
                let Some(obj) = item.as_object() else {
                    continue;
                };
                if let (Some(prop), Some(num)) = (
                    pick_str(obj, &["propertyName", "name", "key"]),
                    obj.get("value").and_then(Value::as_i64),
                ) {
                    out.insert(prop, num);
                }
            }
        }
        _ => {}
    }
}

fn parse_json_tex_envs(val: &Value, out: &mut BTreeMap<String, MaterialTexEnv>) {
    match val {
        Value::Object(map) => {
            for (prop, v) in map {
                if let Some(env) = parse_json_tex_env_value(v) {
                    out.insert(prop.clone(), env);
                }
            }
        }
        Value::Array(arr) => {
            for item in arr {
                let Some(obj) = item.as_object() else {
                    continue;
                };
                if let Some(prop) = pick_str(obj, &["propertyName", "slot", "name", "key"]) {
                    if let Some(env) = parse_json_tex_env_value(item) {
                        out.insert(prop, env);
                    }
                }
            }
        }
        _ => {}
    }
}

fn parse_json_tex_env_value(v: &Value) -> Option<MaterialTexEnv> {
    match v {
        Value::Null => Some(MaterialTexEnv::default()),
        Value::String(s) => Some(MaterialTexEnv {
            texture_guid: normalize_guid(s).or_else(|| normalize_non_empty_lower(s)),
            texture_path: None,
            scale: None,
            offset: None,
        }),
        Value::Object(obj) => {
            let texture_guid = pick_str(obj, &["textureGuid", "guid", "texturePath", "path"])
                .and_then(|s| normalize_guid(&s).or_else(|| normalize_non_empty_lower(&s)));
            let texture_path = pick_str(obj, &["texturePath", "path"]);
            let scale = obj.get("scale").and_then(parse_json_vec2);
            let offset = obj.get("offset").and_then(parse_json_vec2);
            Some(MaterialTexEnv {
                texture_guid,
                texture_path,
                scale,
                offset,
            })
        }
        _ => None,
    }
}

fn parse_json_vec2(v: &Value) -> Option<[f64; 2]> {
    match v {
        Value::Array(arr) if arr.len() >= 2 => {
            let x = arr[0].as_f64()?;
            let y = arr[1].as_f64()?;
            (x.is_finite() && y.is_finite()).then_some([x, y])
        }
        Value::Object(obj) => {
            let x = obj.get("x")?.as_f64()?;
            let y = obj.get("y")?.as_f64()?;
            (x.is_finite() && y.is_finite()).then_some([x, y])
        }
        _ => None,
    }
}

fn parse_json_texture_settings(
    obj: &serde_json::Map<String, Value>,
    guid: Option<String>,
) -> Option<TextureImportSettings> {
    let settings = TextureImportSettings {
        guid,
        max_texture_size: pick_i64(obj, &["maxTextureSize"]),
        texture_compression: pick_i64(obj, &["textureCompression"]),
        crunched_compression: pick_bool(obj, &["crunchedCompression"]),
        srgb_texture: pick_bool(obj, &["srgbTexture", "sRGBTexture"]),
        mipmap_enabled: pick_bool(obj, &["mipmapEnabled", "enableMipMap"]),
        filter_mode: pick_i64(obj, &["filterMode"]),
        alpha_is_transparency: pick_bool(obj, &["alphaIsTransparency"]),
    };
    let has_any = settings.max_texture_size.is_some()
        || settings.texture_compression.is_some()
        || settings.crunched_compression.is_some()
        || settings.srgb_texture.is_some()
        || settings.mipmap_enabled.is_some()
        || settings.filter_mode.is_some()
        || settings.alpha_is_transparency.is_some();
    has_any.then_some(settings)
}

fn resolve_shader_name(
    guid: Option<&str>,
    file_id: Option<i64>,
    shader_names: &HashMap<String, String>,
) -> Option<String> {
    if let Some(g) = guid {
        if let Some(name) = shader_names
            .get(g)
            .or_else(|| shader_names.get(&g.to_ascii_lowercase()))
        {
            return Some(name.clone());
        }
    }
    builtin_shader_name(guid, file_id).map(str::to_owned)
}

fn flush_pending_color(
    pending: &mut Option<(String, usize, [Option<f32>; 4])>,
    colors: &mut BTreeMap<String, MaterialColor>,
) {
    if let Some((prop, _, [Some(r), Some(g), Some(b), a])) = pending.take() {
        colors.insert(prop, MaterialColor::from_rgba(r, g, b, a.unwrap_or(1.0)));
    }
}

fn parse_inline_map(raw: &str) -> BTreeMap<&str, &str> {
    let mut map = BTreeMap::new();
    let inner = raw
        .trim()
        .strip_prefix('{')
        .and_then(|s| s.strip_suffix('}'))
        .unwrap_or("")
        .trim();
    if inner.is_empty() {
        return map;
    }
    for part in inner.split(',') {
        if let Some((k, v)) = part.split_once(':') {
            map.insert(k.trim(), v.trim());
        }
    }
    map
}

fn parse_inline_color(raw: &str) -> Option<MaterialColor> {
    let map = parse_inline_map(raw);
    let r = map.get("r")?.parse::<f32>().ok()?;
    let g = map.get("g")?.parse::<f32>().ok()?;
    let b = map.get("b")?.parse::<f32>().ok()?;
    let a = map
        .get("a")
        .and_then(|v| v.parse::<f32>().ok())
        .unwrap_or(1.0);
    Some(MaterialColor::from_rgba(r, g, b, a))
}

fn parse_inline_vec2(raw: &str) -> Option<[f64; 2]> {
    let map = parse_inline_map(raw);
    let x = map.get("x")?.parse::<f64>().ok()?;
    let y = map.get("y")?.parse::<f64>().ok()?;
    (x.is_finite() && y.is_finite()).then_some([x, y])
}

fn parse_yaml_bool(raw: &str) -> Option<bool> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" => Some(true),
        "0" | "false" | "no" => Some(false),
        _ => None,
    }
}

fn unquote_yaml(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() >= 2 {
        if let Ok(decoded) = serde_json::from_str::<String>(trimmed) {
            return decoded;
        }
        return trimmed[1..trimmed.len() - 1].to_owned();
    }
    if trimmed.starts_with('\'') && trimmed.ends_with('\'') && trimmed.len() >= 2 {
        return trimmed[1..trimmed.len() - 1].replace("''", "'");
    }
    trimmed.to_owned()
}

fn normalize_guid(raw: &str) -> Option<String> {
    let clean = unquote_yaml(raw).trim().to_ascii_lowercase();
    if clean.is_empty() || clean == "0" {
        None
    } else {
        Some(clean)
    }
}

fn normalize_non_empty_lower(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_ascii_lowercase())
    }
}

fn normalize_asset_path_key(path: &str) -> String {
    path.trim().replace('\\', "/").to_ascii_lowercase()
}

fn file_name_from_path(path: &str) -> String {
    path.rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(path)
        .to_owned()
}

fn file_stem_from_path(path: &str) -> String {
    let name = file_name_from_path(path);
    match name.rsplit_once('.') {
        Some((stem, _)) if !stem.is_empty() => stem.to_owned(),
        _ => name,
    }
}

fn leading_spaces(line: &str) -> usize {
    line.bytes()
        .take_while(|b| *b == b' ' || *b == b'\t')
        .count()
}

fn rgba_to_css_hex(r: f32, g: f32, b: f32, a: f32) -> String {
    let to_u8 = |v: f32| -> u8 {
        if !v.is_finite() {
            return 0;
        }
        (v.clamp(0.0, 1.0) * 255.0).round() as u8
    };
    let rb = to_u8(r);
    let gb = to_u8(g);
    let bb = to_u8(b);
    let ab = to_u8(a);
    if ab == 255 {
        format!("#{rb:02x}{gb:02x}{bb:02x}")
    } else {
        format!("#{rb:02x}{gb:02x}{bb:02x}{ab:02x}")
    }
}

fn approx_eq_f32(a: f32, b: f32, eps: f32) -> bool {
    if a.is_nan() && b.is_nan() {
        return true;
    }
    (a - b).abs() <= eps
}

fn approx_eq_f64(a: f64, b: f64, eps: f64) -> bool {
    if a.is_nan() && b.is_nan() {
        return true;
    }
    (a - b).abs() <= eps
}

fn approx_eq_vec2(a: Option<[f64; 2]>, b: Option<[f64; 2]>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(x), Some(y)) => {
            approx_eq_f64(x[0], y[0], FLOAT_EPSILON) && approx_eq_f64(x[1], y[1], FLOAT_EPSILON)
        }
        _ => false,
    }
}

fn opt_str_eq_ci(a: Option<&str>, b: Option<&str>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(x), Some(y)) => x.eq_ignore_ascii_case(y),
        _ => false,
    }
}

fn union_keys<'a, V>(a: &'a BTreeMap<String, V>, b: &'a BTreeMap<String, V>) -> BTreeSet<&'a str> {
    a.keys()
        .chain(b.keys())
        .map(String::as_str)
        .collect::<BTreeSet<_>>()
}

fn dedup_preserve_order(items: Vec<String>) -> Vec<String> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        if seen.insert(item.clone()) {
            out.push(item);
        }
    }
    out
}

fn pick_str(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<String> {
    for k in keys {
        if let Some(s) = obj.get(*k).and_then(Value::as_str) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

fn pick_i64(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<i64> {
    for k in keys {
        if let Some(v) = obj.get(*k) {
            if let Some(n) = v.as_i64() {
                return Some(n);
            }
            if let Some(f) = v.as_f64().filter(|f| f.is_finite() && f.fract() == 0.0) {
                return Some(f as i64);
            }
        }
    }
    None
}

fn pick_bool(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<bool> {
    for k in keys {
        if let Some(v) = obj.get(*k) {
            if let Some(b) = v.as_bool() {
                return Some(b);
            }
            if let Some(n) = v.as_i64() {
                return Some(n != 0);
            }
        }
    }
    None
}

fn format_on_off(v: bool) -> String {
    if v {
        "オン".to_owned()
    } else {
        "オフ".to_owned()
    }
}

fn format_texture_compression(code: i64) -> String {
    match code {
        0 => "なし (Uncompressed)".to_owned(),
        1 => "標準 (Normal)".to_owned(),
        2 => "高品質 (High)".to_owned(),
        3 => "低品質 (Low)".to_owned(),
        other => other.to_string(),
    }
}

fn format_filter_mode(code: i64) -> String {
    match code {
        -1 => "自動".to_owned(),
        0 => "Point".to_owned(),
        1 => "Bilinear".to_owned(),
        2 => "Trilinear".to_owned(),
        other => other.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SAMPLE_LILTOON_MAT: &str = "\u{feff}%YAML 1.1
%TAG !u! tag:unity3d.com,2011:
--- !u!21 &2100000
Material:
  serializedVersion: 8
  m_ObjectHideFlags: 0
  m_Name: Hair_lilToon
  m_Shader: {fileID: 4800000, guid: 933532a4fcc9baf4fa0491de14d08ed7, type: 3}
  m_EnableInstancingVariants: 1
  m_CustomRenderQueue: 2000
  m_SavedProperties:
    serializedVersion: 3
    m_TexEnvs:
    - _MainTex:
        m_Texture: {fileID: 2800000, guid: aaaa1111bbbb2222cccc3333dddd4444, type: 3}
        m_Scale: {x: 1, y: 1}
        m_Offset: {x: 0, y: 0}
    - _BumpMap:
        m_Texture: {fileID: 0}
        m_Scale: {x: 1, y: 1}
        m_Offset: {x: 0, y: 0}
    m_Ints:
    - _Cull: 2
    m_Floats:
    - _ShadowBorder: 0.5
    - _OutlineWidth: 0.08
    - _UnknownCustomFloat: 0.42
    m_Colors:
    - _Color: {r: 1, g: 0.5, b: 0.25, a: 1}
    - _MainTexHSVG: {r: 0, g: 1, b: 1, a: 1}
    - _ShadowColor: {r: 0.72, g: 0.65, b: 0.85, a: 0.5}
    - _EmissionColor: {r: 2.5, g: 0.8, b: 0.1, a: 1}
    - _UnknownCustomTint: {r: 0.2, g: 0.4, b: 0.6, a: 1}
";

    const SAMPLE_TEXTURE_META: &str = "fileFormatVersion: 2
guid: aaaa1111bbbb2222cccc3333dddd4444
TextureImporter:
  serializedVersion: 12
  mipmaps:
    mipMapMode: 0
    enableMipMap: 1
    sRGBTexture: 1
  maxTextureSize: 2048
  textureSettings:
    filterMode: 1
    aniso: 1
  alphaIsTransparency: 1
  platformSettings:
  - serializedVersion: 3
    buildTarget: DefaultTexturePlatform
    maxTextureSize: 2048
    textureCompression: 1
    crunchedCompression: 0
    overridden: 0
  - serializedVersion: 3
    buildTarget: Android
    maxTextureSize: 512
    textureCompression: 1
    crunchedCompression: 1
    overridden: 0
";

    #[test]
    fn parses_real_liltoon_material_yaml_and_hdr_colors() {
        let parsed = parse_material_yaml(SAMPLE_LILTOON_MAT);
        assert_eq!(parsed.name.as_deref(), Some("Hair_lilToon"));
        assert_eq!(
            parsed.shader_guid.as_deref(),
            Some("933532a4fcc9baf4fa0491de14d08ed7")
        );
        assert_eq!(parsed.shader_file_id, Some(4800000));
        assert_eq!(parsed.render_queue, Some(2000));
        assert_eq!(parsed.instancing, Some(true));

        let color = parsed.colors.get("_Color").unwrap();
        assert_eq!(color.css_hex, "#ff8040");
        assert!(!color.is_hdr);

        let shadow = parsed.colors.get("_ShadowColor").unwrap();
        assert_eq!(shadow.css_hex, "#b8a6d980");
        assert!(!shadow.is_hdr);

        let emission = parsed.colors.get("_EmissionColor").unwrap();
        assert!(emission.is_hdr);
        assert_eq!(emission.css_hex, "#ffcc1a");

        // 未知プロパティ名も生キーのまま保持される
        assert!(parsed.colors.contains_key("_UnknownCustomTint"));
        assert_eq!(parsed.floats.get("_UnknownCustomFloat"), Some(&0.42));
        assert_eq!(parsed.ints.get("_Cull"), Some(&2));

        let main_tex = parsed.tex_envs.get("_MainTex").unwrap();
        assert_eq!(
            main_tex.texture_guid.as_deref(),
            Some("aaaa1111bbbb2222cccc3333dddd4444")
        );
        assert_eq!(main_tex.scale, Some([1.0, 1.0]));
        assert_eq!(main_tex.offset, Some([0.0, 0.0]));

        let bump = parsed.tex_envs.get("_BumpMap").unwrap();
        assert_eq!(bump.texture_guid, None);
    }

    #[test]
    fn parses_texture_importer_meta_and_respects_platform_override() {
        let settings = parse_texture_meta_yaml(SAMPLE_TEXTURE_META).unwrap();
        assert_eq!(
            settings.guid.as_deref(),
            Some("aaaa1111bbbb2222cccc3333dddd4444")
        );
        // 未上書きの Android (512 / crunched=1) ではなく DefaultTexturePlatform を採用する
        assert_eq!(settings.max_texture_size, Some(2048));
        assert_eq!(settings.texture_compression, Some(1));
        assert_eq!(settings.crunched_compression, Some(false));
        assert_eq!(settings.srgb_texture, Some(true));
        assert_eq!(settings.mipmap_enabled, Some(true));
        assert_eq!(settings.filter_mode, Some(1));
        assert_eq!(settings.alpha_is_transparency, Some(true));

        // Standalone の明示上書きがあればそちらを優先する
        let with_standalone_override = format!(
            "{SAMPLE_TEXTURE_META}  - serializedVersion: 3\n    buildTarget: Standalone\n    maxTextureSize: 1024\n    textureCompression: 2\n    crunchedCompression: 1\n    overridden: 1\n"
        );
        let overridden = parse_texture_meta_yaml(&with_standalone_override).unwrap();
        assert_eq!(overridden.max_texture_size, Some(1024));
        assert_eq!(overridden.texture_compression, Some(2));
        assert_eq!(overridden.crunched_compression, Some(true));

        // TextureImporter 以外の .meta は None を返す
        let mat_meta = "fileFormatVersion: 2\nguid: 11112222333344445555666677778888\nNativeFormatImporter:\n  mainObjectFileID: 2100000\n";
        assert!(parse_texture_meta_yaml(mat_meta).is_none());
    }

    #[test]
    fn diffs_materials_shader_swap_hdr_color_and_unknown_shader_props() {
        let mut shader_names = HashMap::new();
        shader_names.insert(
            "933532a4fcc9baf4fa0491de14d08ed7".to_owned(),
            "lilToon".to_owned(),
        );
        shader_names.insert(
            "11111111222222223333333344444444".to_owned(),
            "Poiyomi Toon".to_owned(),
        );

        let after_yaml = SAMPLE_LILTOON_MAT
            .replace(
                "guid: 933532a4fcc9baf4fa0491de14d08ed7",
                "guid: 11111111222222223333333344444444",
            )
            .replace(
                "_MainTexHSVG: {r: 0, g: 1, b: 1, a: 1}",
                "_MainTexHSVG: {r: 0.28, g: 1.15, b: 1, a: 1}",
            )
            .replace("_UnknownCustomFloat: 0.42", "_UnknownCustomFloat: 0.95")
            .replace("m_Scale: {x: 1, y: 1}", "m_Scale: {x: 2, y: 2}");

        let diff = diff_materials(
            "Assets/Avatar/Materials/Hair.mat",
            Some(SAMPLE_LILTOON_MAT),
            Some(&after_yaml),
            vec!["Hair_Front".to_owned(), "Hair_Back".to_owned()],
            &shader_names,
        )
        .unwrap();

        assert_eq!(diff.change_kind, "modified");
        assert_eq!(diff.display_name, "Hair_lilToon");
        assert_eq!(diff.shared_meshes, vec!["Hair_Front", "Hair_Back"]);

        let shader = diff.shader_change.unwrap();
        assert_eq!(shader.change_kind, "reference_changed");
        assert_eq!(shader.before_name.as_deref(), Some("lilToon"));
        assert_eq!(shader.after_name.as_deref(), Some("Poiyomi Toon"));
        assert_eq!(shader.before_version, "不明");
        assert_eq!(shader.after_version, "不明");

        let hsvg = diff
            .color_changes
            .iter()
            .find(|c| c.property_name == "_MainTexHSVG")
            .unwrap();
        assert_eq!(
            hsvg.label.as_deref(),
            Some("色調補正（色相・彩度・明度・ガンマ）")
        );
        assert!(hsvg.after.as_ref().unwrap().is_hdr);

        let unknown_float = diff
            .number_changes
            .iter()
            .find(|n| n.property_name == "_UnknownCustomFloat")
            .unwrap();
        assert_eq!(unknown_float.label, None);
        assert_eq!(unknown_float.before, Some(0.42));
        assert_eq!(unknown_float.after, Some(0.95));
        assert!(!unknown_float.is_int);

        let main_tex = diff
            .texture_slot_changes
            .iter()
            .find(|t| t.property_name == "_MainTex")
            .unwrap();
        assert!(!main_tex.texture_changed);
        assert!(main_tex.transform_changed);
    }

    #[test]
    fn diffs_texture_overwrite_vs_import_settings_without_claiming_original_size() {
        let modified_meta = SAMPLE_TEXTURE_META
            .replace("maxTextureSize: 2048", "maxTextureSize: 1024")
            .replace("crunchedCompression: 0", "crunchedCompression: 1")
            .replace("enableMipMap: 1", "enableMipMap: 0");

        // 1. 同名上書き（SHA-256 変化）+ インポート設定変化
        let both = diff_texture_entry(
            "Assets/Avatar/Textures/Hair.png",
            Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
            Some("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
            Some(SAMPLE_TEXTURE_META),
            Some(&modified_meta),
        )
        .unwrap();
        assert_eq!(both.change_kind, "modified");
        assert!(both.content_changed);
        assert!(!both.original_size_compare_available);
        assert!(both.compare_note.is_some());
        assert_eq!(both.import_settings_changes.len(), 3);

        // 2. 画像バイト列は同一でインポート設定のみ変化
        let settings_only = diff_texture_entry(
            "Assets/Avatar/Textures/Hair.png",
            Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
            Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
            Some(SAMPLE_TEXTURE_META),
            Some(&modified_meta),
        )
        .unwrap();
        assert_eq!(settings_only.change_kind, "modified");
        assert!(!settings_only.content_changed);
        assert_eq!(settings_only.import_settings_changes.len(), 3);

        // 3. 完全に同一なら None
        assert!(
            diff_texture_entry(
                "Assets/Avatar/Textures/Hair.png",
                Some("aaaa"),
                Some("aaaa"),
                Some(SAMPLE_TEXTURE_META),
                Some(SAMPLE_TEXTURE_META),
            )
            .is_none()
        );
    }

    #[test]
    fn diffs_visual_snapshots_for_visual_only_records_and_detects_compound_changes() {
        let left = json!({
            "materials": [
                {
                    "path": "Assets/Avatar/Eye.mat",
                    "name": "Eye",
                    "mesh": "Face",
                    "slot": 2,
                    "shader": {
                        "name": "lilToon",
                        "guid": "933532a4fcc9baf4fa0491de14d08ed7",
                        "version": "2.3.0"
                    },
                    "colors": {
                        "_Color": { "r": 0.2, "g": 0.4, "b": 0.9, "a": 1.0 }
                    },
                    "floats": {
                        "_ShadowBorder": 0.5
                    },
                    "texEnvs": {
                        "_MainTex": { "guid": "11111111111111111111111111111111", "scale": [1, 1], "offset": [0, 0] }
                    }
                }
            ],
            "textures": [
                {
                    "path": "Assets/Avatar/Eye.png",
                    "guid": "11111111111111111111111111111111",
                    "sha256": "deadbeef",
                    "thumbnailRef": "thumb_left_01",
                    "importSettings": {
                        "maxTextureSize": 2048,
                        "sRGBTexture": true
                    }
                }
            ],
            "shaders": [
                {
                    "name": "lilToon",
                    "guid": "933532a4fcc9baf4fa0491de14d08ed7",
                    "version": "2.3.0"
                }
            ]
        });

        let right = json!({
            "materials": [
                {
                    "path": "Assets/Avatar/Eye.mat",
                    "name": "Eye",
                    "mesh": "Face",
                    "slot": 2,
                    "shader": {
                        "name": "lilToon",
                        "guid": "933532a4fcc9baf4fa0491de14d08ed7",
                        "version": "2.4.1"
                    },
                    "colors": {
                        "_Color": { "r": 0.9, "g": 0.3, "b": 0.5, "a": 1.0 }
                    },
                    "floats": {
                        "_ShadowBorder": 0.35
                    },
                    "texEnvs": {
                        "_MainTex": { "guid": "11111111111111111111111111111111", "scale": [1, 1], "offset": [0, 0] }
                    }
                }
            ],
            "textures": [
                {
                    "path": "Assets/Avatar/Eye.png",
                    "guid": "11111111111111111111111111111111",
                    "sha256": "cafebabe",
                    "thumbnailRef": "thumb_right_01",
                    "importSettings": {
                        "maxTextureSize": 1024,
                        "sRGBTexture": true
                    }
                }
            ],
            "shaders": [
                {
                    "name": "lilToon",
                    "guid": "933532a4fcc9baf4fa0491de14d08ed7",
                    "version": "2.4.1"
                }
            ]
        });

        let diff = diff_visual_snapshots(Some(&left), Some(&right));
        assert_eq!(diff.source, "snapshot_diff");
        assert_eq!(diff.materials.len(), 1);
        assert_eq!(diff.materials[0].shared_meshes, vec!["Face (slot 2)"]);
        assert_eq!(diff.materials[0].color_changes.len(), 1);
        assert_eq!(diff.materials[0].number_changes.len(), 1);

        let sc = diff.materials[0].shader_change.as_ref().unwrap();
        assert_eq!(sc.change_kind, "same_shader_updated");
        assert_eq!(sc.before_version, "2.3.0");
        assert_eq!(sc.after_version, "2.4.1");

        assert_eq!(diff.textures.len(), 1);
        assert!(diff.textures[0].content_changed);
        assert!(!diff.textures[0].original_size_compare_available);
        assert_eq!(
            diff.textures[0].left_thumbnail_ref.as_deref(),
            Some("thumb_left_01")
        );
        assert_eq!(
            diff.textures[0].right_thumbnail_ref.as_deref(),
            Some("thumb_right_01")
        );

        assert_eq!(diff.shaders.len(), 1);
        assert_eq!(diff.shaders[0].change_kind, "same_shader_updated");
        assert!(diff.shaders[0].has_compound_changes);
        assert!(!diff.warnings.is_empty());
    }

    #[test]
    fn merges_file_diff_and_snapshot_diff_enriching_meshes_versions_and_thumbnails() {
        let after_yaml = SAMPLE_LILTOON_MAT.replace(
            "_Color: {r: 1, g: 0.5, b: 0.25, a: 1}",
            "_Color: {r: 0.1, g: 0.2, b: 0.9, a: 1}",
        );
        let file_mat = diff_materials(
            "Assets/Avatar/Hair.mat",
            Some(SAMPLE_LILTOON_MAT),
            Some(&after_yaml),
            Vec::new(),
            &HashMap::new(),
        )
        .unwrap();
        let file_tex = diff_texture_entry(
            "Assets/Avatar/Hair.png",
            Some("1111"),
            Some("2222"),
            Some(SAMPLE_TEXTURE_META),
            Some(SAMPLE_TEXTURE_META),
        )
        .unwrap();
        let file_diff = VisualStructuredDiff {
            materials: vec![file_mat],
            textures: vec![file_tex],
            shaders: Vec::new(),
            warnings: Vec::new(),
            source: "file_diff".to_owned(),
        };

        let left_snap = json!({
            "materials": [{
                "path": "Assets/Avatar/Hair.mat",
                "sharedMeshes": ["Hair_Mesh", "Bang_Mesh"],
                "shader": { "name": "lilToon", "guid": "933532a4fcc9baf4fa0491de14d08ed7", "version": "2.3.0" }
            }],
            "textures": [{
                "path": "Assets/Avatar/Hair.png",
                "sha256": "1111",
                "thumbnailRef": "thumb_a"
            }]
        });
        let right_snap = json!({
            "materials": [{
                "path": "Assets/Avatar/Hair.mat",
                "sharedMeshes": ["Hair_Mesh", "Bang_Mesh"],
                "shader": { "name": "lilToon", "guid": "933532a4fcc9baf4fa0491de14d08ed7", "version": "2.4.1" }
            }],
            "textures": [{
                "path": "Assets/Avatar/Hair.png",
                "sha256": "2222",
                "thumbnailRef": "thumb_b"
            }]
        });
        let snap_diff = diff_visual_snapshots(Some(&left_snap), Some(&right_snap));

        let merged = merge_structured_diffs(file_diff, snap_diff);
        assert_eq!(merged.source, "merged");
        assert_eq!(merged.materials.len(), 1);
        assert_eq!(
            merged.materials[0].shared_meshes,
            vec!["Hair_Mesh", "Bang_Mesh"]
        );
        assert_eq!(merged.materials[0].color_changes.len(), 1);
        let sc = merged.materials[0].shader_change.as_ref().unwrap();
        assert_eq!(sc.change_kind, "same_shader_updated");
        assert_eq!(sc.after_version, "2.4.1");

        assert_eq!(merged.textures.len(), 1);
        assert_eq!(
            merged.textures[0].left_thumbnail_ref.as_deref(),
            Some("thumb_a")
        );
        assert_eq!(
            merged.textures[0].right_thumbnail_ref.as_deref(),
            Some("thumb_b")
        );
        assert!(!merged.textures[0].original_size_compare_available);

        // JSON シリアライズが camelCase であることを検証
        let serialized = serde_json::to_value(&merged).unwrap();
        assert!(serialized["materials"][0]["sharedMeshes"].is_array());
        assert!(serialized["materials"][0]["colorChanges"][0]["propertyName"].is_string());
        assert!(serialized["textures"][0]["originalSizeCompareAvailable"] == json!(false));
    }

    #[test]
    fn resolves_builtin_standard_shader_and_handles_binary_material_gracefully() {
        let standard_mat = "Material:\n  m_Name: LegacyMat\n  m_Shader: {fileID: 46, guid: 0000000000000000f000000000000000, type: 0}\n  m_SavedProperties:\n    m_Colors:\n    - _Color: {r: 1, g: 1, b: 1, a: 1}\n";
        let added = diff_materials(
            "Assets/LegacyMat.mat",
            None,
            Some(standard_mat),
            Vec::new(),
            &HashMap::new(),
        )
        .unwrap();
        let sc = added.shader_change.unwrap();
        assert_eq!(sc.change_kind, "added");
        assert_eq!(sc.after_name.as_deref(), Some("Standard"));
        assert_eq!(sc.after_version, "不明");

        // バイナリ / 非 YAML データでもパニックせず modified + parse_warning を返す
        let bin_diff = diff_materials(
            "Assets/Binary.mat",
            Some("\0\x01binary-v1"),
            Some("\0\x01binary-v2"),
            Vec::new(),
            &HashMap::new(),
        )
        .unwrap();
        assert_eq!(bin_diff.change_kind, "modified");
        assert!(bin_diff.parse_warning.is_some());
    }

    #[test]
    fn handles_added_deleted_textures_and_one_sided_visual_snapshot() {
        let added_tex = diff_texture_entry(
            "Assets/Avatar/NewBlush.png",
            None,
            Some("ABCDEF123456"),
            None,
            Some(SAMPLE_TEXTURE_META),
        )
        .unwrap();
        assert_eq!(added_tex.change_kind, "added");
        assert!(added_tex.content_changed);
        assert_eq!(added_tex.right_sha256.as_deref(), Some("abcdef123456"));
        assert!(!added_tex.original_size_compare_available);

        let deleted_tex = diff_texture_entry(
            "Assets/Avatar/OldBlush.png",
            Some("123456abcdef"),
            None,
            Some(SAMPLE_TEXTURE_META),
            None,
        )
        .unwrap();
        assert_eq!(deleted_tex.change_kind, "deleted");
        assert!(deleted_tex.content_changed);

        // 片側のみスナップショット（初回記録比較等）でシェーダー版不明は "不明"
        let right_only = json!({
            "materials": [{
                "path": "Assets/Custom.mat",
                "shader": { "name": "Custom/MyShader", "guid": "fedcba9876543210fedcba9876543210" },
                "colors": { "_MyTint": "#336699" }
            }]
        });
        let snap_diff = diff_visual_snapshots(None, Some(&right_only));
        assert_eq!(snap_diff.materials.len(), 1);
        assert_eq!(snap_diff.materials[0].change_kind, "added");
        let sc = snap_diff.materials[0].shader_change.as_ref().unwrap();
        assert_eq!(sc.after_name.as_deref(), Some("Custom/MyShader"));
        assert_eq!(sc.after_version, "不明");
        assert_eq!(
            snap_diff.materials[0].color_changes[0].property_name,
            "_MyTint"
        );
        assert_eq!(snap_diff.materials[0].color_changes[0].label, None);
        assert_eq!(
            snap_diff.materials[0].color_changes[0]
                .after
                .as_ref()
                .unwrap()
                .css_hex,
            "#336699"
        );
    }

    #[test]
    fn diffs_csharp_v2_avatar_material_snapshot_contract() {
        // Unity VisualHistorySnapshot.cs v2（実機 rurune_v2_material_snapshot.json と同一スキーマ）
        let before_v2 = json!({
            "avatarName": "rurune_kaihen",
            "avatarId": "av_1f7547d28a86e857d713899c",
            "materials": [
                {
                    "materialName": "hair",
                    "materialGuid": "dc6de509e00db75419bf8a2c430b3554",
                    "materialLocalId": 2100000,
                    "materialPath": "Assets/IKUSIA/rurune/Materials/hair.mat",
                    "shaderName": "Hidden/lilToonOutline",
                    "shaderGuid": "9cf054060007d784394b8b0bb703e441",
                    "sharedMeshes": ["hair (slot 0)", "hair_2 (slot 0)"],
                    "meshSlots": [
                        { "meshName": "hair", "materialSlot": 0 },
                        { "meshName": "hair_2", "materialSlot": 0 }
                    ],
                    "colors": [
                        { "name": "_Color", "r": 0.2, "g": 0.4, "b": 0.8, "a": 1.0 },
                        { "name": "_EmissionColor", "r": 0.15, "g": 0.15, "b": 0.15, "a": 0.5 },
                        { "name": "_AudioLinkDefaultValue", "r": 0.0, "g": 0.0, "b": 2.0, "a": 0.75 }
                    ],
                    "floats": [
                        { "name": "_OutlineWidth", "value": 0.05 },
                        { "name": "_ShadowBorder", "value": 0.5 },
                        { "name": "_UseOutline", "value": 1.0 }
                    ],
                    "textures": [
                        {
                            "slot": "_MainTex",
                            "guid": "f45d8c71a8ec79946be54214b916467c",
                            "path": "Assets/IKUSIA/rurune/Materials/texture/hair_blue.png"
                        },
                        {
                            "slot": "_BumpMap",
                            "guid": "b43efe3bd46241b41adbd7752cd30e64",
                            "path": "Assets/IKUSIA/rurune/Materials/texture/normal/hair_n.png"
                        }
                    ]
                },
                {
                    "materialName": "ribbon_only_mesh_slots",
                    "materialGuid": "11112222333344445555666677778888",
                    "materialLocalId": 2100002,
                    "materialPath": "Assets/IKUSIA/rurune/Model/rurune.fbx",
                    "shaderName": "lilToon",
                    "shaderGuid": "933532a4fcc9baf4fa0491de14d08ed7",
                    "meshSlots": [
                        { "meshName": "Ribbon_L", "materialSlot": 1 },
                        { "meshName": "Ribbon_R", "materialSlot": 1 }
                    ],
                    "colors": [
                        { "name": "_Color", "r": 1.0, "g": 0.0, "b": 0.0, "a": 1.0 }
                    ],
                    "floats": [],
                    "textures": []
                },
                {
                    "materialName": "button_same_fbx_different_local_id",
                    "materialGuid": "11112222333344445555666677778888",
                    "materialLocalId": 2100004,
                    "materialPath": "Assets/IKUSIA/rurune/Model/rurune.fbx",
                    "shaderName": "lilToon",
                    "shaderGuid": "933532a4fcc9baf4fa0491de14d08ed7",
                    "meshSlots": [
                        { "meshName": "Costume", "materialSlot": 2 }
                    ],
                    "colors": [
                        { "name": "_Color", "r": 0.9, "g": 0.9, "b": 0.9, "a": 1.0 }
                    ],
                    "floats": [],
                    "textures": []
                }
            ]
        });

        // 同一スナップショット同士の差分は空になること
        assert!(diff_visual_snapshots(Some(&before_v2), Some(&before_v2)).is_empty());

        let after_v2 = json!({
            "avatarName": "rurune_kaihen",
            "avatarId": "av_1f7547d28a86e857d713899c",
            "materials": [
                {
                    "materialName": "hair",
                    "materialGuid": "dc6de509e00db75419bf8a2c430b3554",
                    "materialLocalId": 2100000,
                    "materialPath": "Assets/IKUSIA/rurune/Materials/hair.mat",
                    "shaderName": "Hidden/lilToonTwoPassTransparentOutline",
                    "shaderGuid": "aaaa54060007d784394b8b0bb703e441",
                    "sharedMeshes": ["hair (slot 0)", "hair_2 (slot 0)"],
                    "meshSlots": [
                        { "meshName": "hair", "materialSlot": 0 },
                        { "meshName": "hair_2", "materialSlot": 0 }
                    ],
                    "colors": [
                        { "name": "_Color", "r": 1.0, "g": 0.5, "b": 0.25, "a": 1.0 },
                        { "name": "_EmissionColor", "r": 2.0, "g": 0.5, "b": 0.0, "a": 0.5 },
                        { "name": "_AudioLinkDefaultValue", "r": 0.0, "g": 0.0, "b": 2.0, "a": 0.75 }
                    ],
                    "floats": [
                        { "name": "_OutlineWidth", "value": 0.12 },
                        { "name": "_ShadowBorder", "value": 0.5 },
                        { "name": "_UseOutline", "value": 0.0 }
                    ],
                    "textures": [
                        {
                            "slot": "_MainTex",
                            "guid": "4ec8dc9572362be42ac8ccfccd09ff98",
                            "path": "Assets/IKUSIA/rurune/Materials/texture/hair_orange.png"
                        },
                        {
                            "slot": "_BumpMap",
                            "guid": "b43efe3bd46241b41adbd7752cd30e64",
                            "path": "Assets/IKUSIA/rurune/Materials/texture/normal/hair_n.png"
                        }
                    ]
                },
                {
                    "materialName": "ribbon_only_mesh_slots",
                    "materialGuid": "11112222333344445555666677778888",
                    "materialLocalId": 2100002,
                    "materialPath": "Assets/IKUSIA/rurune/Model/rurune.fbx",
                    "shaderName": "lilToon",
                    "shaderGuid": "933532a4fcc9baf4fa0491de14d08ed7",
                    "meshSlots": [
                        { "meshName": "Ribbon_L", "materialSlot": 1 },
                        { "meshName": "Ribbon_R", "materialSlot": 1 }
                    ],
                    "colors": [
                        { "name": "_Color", "r": 0.0, "g": 0.0, "b": 1.0, "a": 1.0 }
                    ],
                    "floats": [],
                    "textures": []
                },
                {
                    "materialName": "button_same_fbx_different_local_id",
                    "materialGuid": "11112222333344445555666677778888",
                    "materialLocalId": 2100004,
                    "materialPath": "Assets/IKUSIA/rurune/Model/rurune.fbx",
                    "shaderName": "lilToon",
                    "shaderGuid": "933532a4fcc9baf4fa0491de14d08ed7",
                    "meshSlots": [
                        { "meshName": "Costume", "materialSlot": 2 }
                    ],
                    "colors": [
                        { "name": "_Color", "r": 0.9, "g": 0.9, "b": 0.9, "a": 1.0 }
                    ],
                    "floats": [],
                    "textures": []
                }
            ]
        });

        let diff = diff_visual_snapshots(Some(&before_v2), Some(&after_v2));
        assert_eq!(diff.source, "snapshot_diff");
        // hair と ribbon_only_mesh_slots の 2 件のみ変化（button は同一のため除外、FBX localId で衝突しない）
        assert_eq!(diff.materials.len(), 2);

        let hair = diff
            .materials
            .iter()
            .find(|m| m.display_name == "hair")
            .expect("hair diff");
        assert_eq!(hair.shared_meshes, vec!["hair (slot 0)", "hair_2 (slot 0)"]);

        // 色見本 RGBA + cssHex + HDR 判定
        assert_eq!(hair.color_changes.len(), 2);
        let main_color = hair
            .color_changes
            .iter()
            .find(|c| c.property_name == "_Color")
            .unwrap();
        assert_eq!(main_color.before.as_ref().unwrap().css_hex, "#3366cc");
        assert_eq!(main_color.after.as_ref().unwrap().css_hex, "#ff8040");
        assert!(!main_color.after.as_ref().unwrap().is_hdr);

        let em_color = hair
            .color_changes
            .iter()
            .find(|c| c.property_name == "_EmissionColor")
            .unwrap();
        assert!(em_color.after.as_ref().unwrap().is_hdr);
        assert_eq!(em_color.after.as_ref().unwrap().css_hex, "#ff800080");

        // JSON 契約確認（before / after に r, g, b, a, cssHex, isHdr が出力される）
        let color_json = serde_json::to_value(main_color).unwrap();
        assert_eq!(color_json["before"]["cssHex"], "#3366cc");
        assert_eq!(color_json["after"]["cssHex"], "#ff8040");
        assert!(color_json["before"]["r"].is_number());
        assert!(color_json["after"]["a"].is_number());

        // Float 差分（_OutlineWidth, _UseOutline のみ、変化なし _ShadowBorder は除外）
        assert_eq!(hair.number_changes.len(), 2);
        let outline = hair
            .number_changes
            .iter()
            .find(|n| n.property_name == "_OutlineWidth")
            .unwrap();
        assert_eq!(outline.before, Some(0.05));
        assert_eq!(outline.after, Some(0.12));

        // テクスチャスロット差分（_MainTex のみ変化、_BumpMap は同一のため除外）
        assert_eq!(hair.texture_slot_changes.len(), 1);
        let tex = &hair.texture_slot_changes[0];
        assert_eq!(tex.property_name, "_MainTex");
        assert!(tex.texture_changed);
        assert_eq!(
            tex.before.as_ref().unwrap().texture_guid.as_deref(),
            Some("f45d8c71a8ec79946be54214b916467c")
        );
        assert_eq!(
            tex.after.as_ref().unwrap().texture_guid.as_deref(),
            Some("4ec8dc9572362be42ac8ccfccd09ff98")
        );
        assert_eq!(
            tex.after.as_ref().unwrap().texture_path.as_deref(),
            Some("Assets/IKUSIA/rurune/Materials/texture/hair_orange.png")
        );

        // シェーダー変更 + 複合変更警告
        let sc = hair.shader_change.as_ref().unwrap();
        assert_eq!(sc.change_kind, "reference_changed");
        assert_eq!(diff.shaders.len(), 1);
        assert!(diff.shaders[0].has_compound_changes);
        assert!(!diff.warnings.is_empty());

        // meshSlots のみ指定されたマテリアルでも shared_meshes が正しく抽出される
        let ribbon = diff
            .materials
            .iter()
            .find(|m| m.display_name == "ribbon_only_mesh_slots")
            .expect("ribbon diff");
        assert_eq!(
            ribbon.shared_meshes,
            vec!["Ribbon_L (slot 1)", "Ribbon_R (slot 1)"]
        );
        assert_eq!(ribbon.color_changes.len(), 1);
        assert_eq!(
            ribbon.color_changes[0].before.as_ref().unwrap().css_hex,
            "#ff0000"
        );
        assert_eq!(
            ribbon.color_changes[0].after.as_ref().unwrap().css_hex,
            "#0000ff"
        );
    }
}
