use serde::{Deserialize, Serialize};

/// A change invalidates a view. The receiving host reloads its own data.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Change {
    Library,
    Purchases,
    UnityIndex,
    InspectionIndex,
    History,
    Extension(bool),
}

pub const DEFAULT_PROJECTS_VIEW: &str = "list";
pub const DEFAULT_AVATAR_HERO: &str = "small";
pub const DEFAULT_RIGHT_PANEL_TABS: &str = r#"{"tabs":["preview"],"active":0}"#;

pub fn clamp_ui_rail_width(value: u32) -> u32 {
    value.clamp(180, 360)
}

pub fn clamp_ui_genre_width(value: u32) -> u32 {
    value.clamp(160, 320)
}

/// `list` | `card`. Unknown values become `list`.
pub fn normalize_projects_view(value: &str) -> String {
    match value.trim().to_lowercase().as_str() {
        "card" => "card".into(),
        _ => DEFAULT_PROJECTS_VIEW.into(),
    }
}

/// `large` | `small` | `off`. Unknown values become `small`.
pub fn normalize_avatar_hero(value: &str) -> String {
    match value.trim().to_lowercase().as_str() {
        "large" => "large".into(),
        "off" => "off".into(),
        _ => "small".into(),
    }
}

pub fn clamp_preview_pane_width(value: u32) -> u32 {
    value.clamp(240, 1600)
}

/// Fixed tab kinds stored in settings. Web pages are session tabs and are not listed here.
const RIGHT_PANEL_KINDS: &[&str] = &["preview", "files", "sets"];
/// Kinds that may appear only once. Page tabs are not fixed kinds, so this does not apply to them.
const RIGHT_PANEL_SINGLETONS: &[&str] = &["preview", "files", "sets"];
const RIGHT_PANEL_MAX_TABS: usize = 12;

#[derive(Deserialize, Serialize)]
pub struct RightPanelTabs {
    pub tabs: Vec<String>,
    pub active: usize,
}

/// Keep only known kinds, so a page address or other free text is never stored here.
pub fn parse_right_panel_tabs(raw: &str) -> RightPanelTabs {
    let Ok(parsed) = serde_json::from_str::<RightPanelTabs>(raw) else {
        return RightPanelTabs {
            tabs: vec!["preview".into()],
            active: 0,
        };
    };
    let mut tabs: Vec<String> = Vec::new();
    let mut active = 0;
    for (index, kind) in parsed.tabs.iter().enumerate() {
        if tabs.len() >= RIGHT_PANEL_MAX_TABS {
            break;
        }
        if !RIGHT_PANEL_KINDS.contains(&kind.as_str()) {
            continue;
        }
        if RIGHT_PANEL_SINGLETONS.contains(&kind.as_str())
            && let Some(existing) = tabs.iter().position(|tab| tab == kind)
        {
            // An active duplicate keeps focus on the tab it collapsed into.
            if index == parsed.active {
                active = existing;
            }
            continue;
        }
        if index <= parsed.active {
            active = tabs.len();
        }
        tabs.push(kind.clone());
    }
    let active = if tabs.is_empty() {
        0
    } else {
        active.min(tabs.len() - 1)
    };
    RightPanelTabs { tabs, active }
}

pub fn normalize_right_panel_tabs(raw: &str) -> String {
    serde_json::to_string(&parse_right_panel_tabs(raw))
        .unwrap_or_else(|_| DEFAULT_RIGHT_PANEL_TABS.into())
}

pub fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanReport {
    pub indexed: u32,
    pub linked: u32,
    pub truncated: bool,
    pub root: String,
}

/// 進捗の状態。省略時は running（古い送り方との互換）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProgressState {
    #[default]
    Running,
    Done,
    Error,
    Cancelled,
}

/// `job-progress` の中身。送り方は `progress.rs` にまとめる。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobProgress {
    pub job: String,
    pub current: u32,
    pub total: u32,
    pub message: String,
    #[serde(default)]
    pub state: ProgressState,
    /// 上部の帯に出さず、その設定の欄だけで見せる仕事。
    #[serde(default)]
    pub background: bool,
}

/// Booth page and item JSON were both missing. Not a failed extraction.
pub const UNAVAILABLE_DESCRIPTION: &str = "公開終了（取得できず）";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Category {
    Avatar,
    Outfit,
    Hair,
    Accessory,
    Texture,
    Gimmick,
    World,
    Other,
}

impl Category {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "avatar" => Some(Self::Avatar),
            "outfit" => Some(Self::Outfit),
            "hair" => Some(Self::Hair),
            "accessory" => Some(Self::Accessory),
            "texture" => Some(Self::Texture),
            "gimmick" => Some(Self::Gimmick),
            "world" => Some(Self::World),
            "other" => Some(Self::Other),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Avatar => "avatar",
            Self::Outfit => "outfit",
            Self::Hair => "hair",
            Self::Accessory => "accessory",
            Self::Texture => "texture",
            Self::Gimmick => "gimmick",
            Self::World => "world",
            Self::Other => "other",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Product {
    pub booth_id: String,
    pub title: String,
    pub shop: String,
    pub description_snippet: String,
    pub url: String,
    pub thumbnail_url: Option<String>,
    pub thumbnail_path: Option<String>,
    pub category: Option<Category>,
    pub category_locked: bool,
    pub genre: Option<String>,
    pub genre_locked: bool,
    pub compatible_avatars: Vec<String>,
    pub unresolved_names: Vec<String>,
    pub is_generic: bool,
    pub confidence: Option<f64>,
    pub links_locked: bool,
    pub user_confirmed: bool,
    pub needs_review: bool,
    pub imported_at: String,
    pub updated_at: String,
    pub extracted_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedProduct {
    pub booth_id: String,
    pub title: String,
    pub shop: String,
    pub category: Option<Category>,
    pub excluded: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalFile {
    pub path: String,
    pub filename: String,
    pub is_dir: bool,
    pub size: u64,
    pub linked_product_id: Option<String>,
    pub candidate_product_id: Option<String>,
    pub match_score: f64,
    pub link_source: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Avatar {
    pub id: String,
    pub display_name: String,
    pub base_body: Option<String>,
    pub aliases: Vec<String>,
    pub is_builtin: bool,
    pub owned: bool,
    pub notes: String,
    /// Local path. Reaches the screen only through `AvatarDetail`, never with the dictionary.
    #[serde(skip_serializing)]
    pub hero_image_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseBody {
    pub id: String,
    pub display_name: String,
    pub note: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Link {
    pub product_id: String,
    pub avatar_id: String,
    pub source: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VariationFact {
    pub booth_id: String,
    pub name: String,
    pub owned: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadFact {
    pub booth_id: String,
    pub variation: String,
    pub filename: String,
    pub size_bytes: Option<u64>,
    pub downloaded: bool,
    pub local_path: Option<String>,
    pub downloadable_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductFlag {
    pub booth_id: String,
    pub is_free: Option<bool>,
    pub is_adult: Option<bool>,
    pub unpublished: Option<bool>,
    /// 購入履歴に、贈ったギフトでない注文として載っている。
    pub purchased: bool,
    /// 購入完了だけを記録し、ギフトかどうかをまだ確かめていない注文に載っている。
    pub purchase_unverified: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FilePlace {
    Local,
    Remote,
    Missing,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlacedDownload {
    pub booth_id: String,
    pub variation: String,
    pub filename: String,
    pub size_bytes: Option<u64>,
    pub state: FilePlace,
    pub local_path: Option<String>,
    pub remote_path: Option<String>,
    pub downloadable_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingVariation {
    pub name: String,
    pub owned: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingDownload {
    pub filename: String,
    pub size_bytes: Option<u64>,
    pub variation: String,
    pub downloadable_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingProduct {
    pub booth_id: String,
    pub title: String,
    pub shop: String,
    pub description_snippet: String,
    pub url: String,
    pub thumbnail_url: Option<String>,
    pub variations: Vec<IncomingVariation>,
    pub downloads: Vec<IncomingDownload>,
    /// Missing means this payload does not know. It must not clear a stored flag.
    pub is_free: Option<bool>,
    pub is_adult: Option<bool>,
    /// Library card badge「非公開」. Missing must not clear a stored flag.
    /// This is not「公開終了」 and must not force category other.
    pub unpublished: Option<bool>,
    /// Read from the library gifts section (/library/gifts). Only Some(true) arrives; a product
    /// once seen there stays marked.
    pub received_gift: Option<bool>,
    /// Missing means this payload does not know. It must not clear a stored category.
    pub booth_category: Option<BoothCategoryInput>,
    /// Missing means this payload does not know. An empty list is a known empty tag list.
    pub booth_tags: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoothCategoryInput {
    pub id: Option<i64>,
    pub name: String,
    pub parent: String,
}

/// One classification result before it is applied: from the BOOTH category and tags, the
/// title and description rules, or the catalog. `compatible_avatars` holds names found
/// outside the text; the description's own list still wins over them.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Extraction {
    pub category: Category,
    pub genre: Option<String>,
    pub compatible_avatars: Vec<String>,
    pub is_generic: bool,
    pub confidence: f64,
}
