//! One-time, local-only projection from the 2.x database snapshot.
use super::{activity, asset_sets, set_setting, setting};
use libmanor_domain::model;
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub const KEY: &str = "uno.catalog.v2";

// Seed the native preference file once. Only project known layout values,
// never connection settings, consent, or session page addresses.
#[derive(Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct InitialLayout {
    sidebar: Option<u32>,
    rail_closed: Option<bool>,
    genres: Option<u32>,
    genre_closed: Option<bool>,
    project_cards: Option<bool>,
    panel_open: Option<bool>,
    panel_width: Option<u32>,
    avatar_hero: Option<String>,
    panel: Option<model::RightPanelTabs>,
}

impl InitialLayout {
    fn read(source: &Connection) -> rusqlite::Result<Self> {
        let mut query = source.prepare(
            "SELECT key, value FROM settings WHERE typeof(value)='text' AND key IN
             ('ui_rail_width','ui_rail_collapsed','ui_genre_width','ui_genre_collapsed',
              'ui_projects_view','preview_pane','preview_pane_width','avatar_hero','right_panel_tabs')",
        )?;
        let mut rows = query.query([])?;
        let mut layout = Self::default();
        while let Some(row) = rows.next()? {
            let value: String = row.get(1)?;
            match row.get::<_, String>(0)?.as_str() {
                "ui_rail_width" => {
                    layout.sidebar = value.parse().ok().map(model::clamp_ui_rail_width)
                }
                "ui_rail_collapsed" => layout.rail_closed = Some(value == "1"),
                "ui_genre_width" => {
                    layout.genres = value.parse().ok().map(model::clamp_ui_genre_width)
                }
                "ui_genre_collapsed" => layout.genre_closed = Some(value == "1"),
                "ui_projects_view" => {
                    layout.project_cards = Some(model::normalize_projects_view(&value) == "card")
                }
                "preview_pane" => layout.panel_open = Some(value == "1"),
                "preview_pane_width" => {
                    layout.panel_width = value.parse().ok().map(model::clamp_preview_pane_width)
                }
                "avatar_hero" => layout.avatar_hero = Some(model::normalize_avatar_hero(&value)),
                "right_panel_tabs" => layout.panel = Some(model::parse_right_panel_tabs(&value)),
                _ => {}
            }
        }
        Ok(layout)
    }
}

#[derive(Serialize, Deserialize, Default)]
pub struct Metadata {
    pub sample: bool,
    // Live display preference only. Never save or import consent in a review.
    #[serde(skip)]
    pub show_adult_images: bool,
    pub world_ids: HashSet<String>,
    #[serde(default)]
    pub thumbnail_ids: HashSet<String>,
    #[serde(default)]
    pub avatar_thumbnail_ids: HashMap<String, Vec<String>>,
    pub avatars: Vec<Avatar>,
    #[serde(default)]
    pub sidebar_avatars: Vec<String>,
    #[serde(default)]
    pub initial_layout: InitialLayout,
    pub projects: Vec<Project>,
    // Existing isolated snapshots remain readable without reopening the source.
    #[serde(default)]
    pub purchases: Vec<activity::Record>,
    #[serde(default)]
    pub logs: Vec<activity::Record>,
}

#[derive(Serialize, Deserialize)]
pub struct Avatar {
    pub id: String,
    pub name: String,
    pub owned: bool,
    pub body: String,
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub thumbnail: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    id: String,
    name: String,
    manual: bool,
    avatar_ids: Vec<String>,
    #[serde(default = "unknown_kind")]
    kind: String,
    #[serde(default)]
    modified: i64,
}

fn unknown_kind() -> String {
    "unknown".into()
}

pub fn load(db: &Connection) -> Result<Metadata, String> {
    let error = "確認用のカタログを読み込めません。";
    let mut data: Metadata =
        serde_json::from_str(&setting(db, KEY)?.ok_or(error)?).map_err(|_| error.to_owned())?;
    if data.sample && data.purchases.is_empty() && data.logs.is_empty() {
        (data.purchases, data.logs) = activity::samples();
    }
    // Also supply examples to earlier sample installations, never to an imported library.
    if data.sample && data.projects.is_empty() {
        data.projects = [
            (
                "salt",
                "ソルトの衣装改変",
                vec!["salt"],
                "avatar",
                1798243200,
            ),
            ("lime", "ライムの撮影用", vec!["lime"], "avatar", 1798070400),
            (
                "pair",
                "おそろいの春服",
                vec!["salt", "manuka"],
                "avatar",
                1797811200,
            ),
            ("cafe", "夜の喫茶室", vec![], "world", 1798156800),
        ]
        .into_iter()
        .map(|(id, name, avatars, kind, modified)| Project {
            id: format!("sample-project-{id}"),
            name: name.to_owned(),
            kind: kind.to_owned(),
            modified,
            manual: id == "cafe",
            avatar_ids: avatars.into_iter().map(str::to_owned).collect(),
        })
        .collect();
    }
    Ok(data)
}

pub fn save(db: &Connection, data: &Metadata) -> Result<(), String> {
    let value = serde_json::to_string(data).map_err(|_| "カタログを保存できません。")?;
    set_setting(db, KEY, &value)
}

pub fn samples() -> Metadata {
    let avatars = [
        ("salt", "ソルト", true, ""),
        ("lime", "ライム", true, "あまとうさぎ共通素体"),
        ("manuka", "マヌカ", true, ""),
        ("shinano", "しなの", false, ""),
    ]
    .into_iter()
    .map(|(id, name, owned, body)| Avatar {
        id: id.into(),
        name: name.into(),
        owned,
        body: body.into(),
        thumbnail: None,
    })
    .collect();
    Metadata {
        sample: true,
        avatars,
        ..Metadata::default()
    }
}

pub fn read(
    source: &Connection,
    target: &Connection,
    show_adult_images: bool,
) -> rusqlite::Result<Metadata> {
    let avatars = avatars(source)?;
    let mut sidebar_avatars = vec![];
    let mut initial_layout = InitialLayout::default();
    if has_table(source, "settings")? {
        initial_layout = InitialLayout::read(source)?;
        let value: Option<String> = source.query_row(
            "SELECT (SELECT value FROM settings WHERE key='sidebar_avatars')",
            [],
            |row| row.get(0),
        )?;
        if let Ok(ids) = serde_json::from_str::<Vec<String>>(&value.unwrap_or_default()) {
            for id in ids {
                let id = id.trim().to_owned();
                if !sidebar_avatars.contains(&id) && avatars.iter().any(|a| a.owned && a.id == id) {
                    sidebar_avatars.push(id);
                }
                if sidebar_avatars.len() == 200 {
                    break;
                }
            }
        }
    }
    copy_sets(source, target)?;
    let mut metadata = Metadata {
        avatars,
        show_adult_images,
        sidebar_avatars,
        initial_layout,
        projects: projects(source)?,
        purchases: activity::purchases(source)?,
        logs: activity::logs(source)?,
        ..Metadata::default()
    };
    super::thumbnails::index(source, &mut metadata)?;
    Ok(metadata)
}

pub(super) fn has_table(db: &Connection, name: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1)",
        [name],
        |r| r.get(0),
    )
}

fn avatars(db: &Connection) -> rusqlite::Result<Vec<Avatar>> {
    // Match load_snapshot: an excluded body must not keep a stale ownership flag visible.
    let sql = if has_table(db, "base_bodies")? {
        "SELECT a.id,a.display_name,a.owned<>0 AND EXISTS(
            SELECT 1 FROM product_avatars l JOIN products p ON p.booth_id=l.product_id
            WHERE l.avatar_id=a.id AND p.category='avatar'
              AND NOT EXISTS(SELECT 1 FROM product_exclusions e WHERE e.booth_id=p.booth_id)
        ) AS is_owned,coalesce(b.display_name,'')
        FROM avatars a LEFT JOIN base_bodies b ON b.id=a.base_body
        ORDER BY is_owned DESC,a.display_name,a.id"
    } else {
        "SELECT id,display_name,0,'' FROM avatars ORDER BY display_name,id"
    };
    db.prepare(sql)?
        .query_map([], |row| {
            Ok(Avatar {
                id: row.get(0)?,
                name: row.get(1)?,
                owned: row.get(2)?,
                body: row.get(3)?,
                thumbnail: None,
            })
        })?
        .collect()
}

fn projects(db: &Connection) -> rusqlite::Result<Vec<Project>> {
    if !has_table(db, "unity_projects")? || !has_table(db, "unity_project_avatars")? {
        return Ok(Vec::new());
    }
    // These are only the recorded projects. Do not inspect the host or follow project paths.
    let mut links=db.prepare("SELECT l.avatar_id FROM unity_project_avatars l
        JOIN avatars a ON a.id=l.avatar_id WHERE l.project_id=?1 ORDER BY a.display_name,l.avatar_id")?;
    let mut rows =
        db.prepare("SELECT id,path,manual FROM unity_projects WHERE hidden=0 ORDER BY rowid")?;
    let mut projects = Vec::new();
    let mut iter = rows.query([])?;
    while let Some(row) = iter.next()? {
        let id: String = row.get(0)?;
        let path: String = row.get(1)?;
        let name = path
            .trim_end_matches(['/', '\\'])
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or_default();
        if name.is_empty() || name.contains(':') || id.contains(['/', '\\', ':']) {
            continue;
        }
        let avatar_ids = links
            .query_map([&id], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<_>>()?;
        projects.push(Project {
            id,
            name: name.to_owned(),
            kind: unknown_kind(),
            modified: 0,
            manual: row.get(2)?,
            avatar_ids,
        });
    }
    Ok(projects)
}

fn copy_sets(source: &Connection, target: &Connection) -> rusqlite::Result<()> {
    if !has_table(source, "settings")? {
        return Ok(());
    }
    const PREFIX: &str = "asset-set.v1:";
    let mut stmt =
        source.prepare("SELECT key,value FROM settings WHERE key GLOB 'asset-set.v1:*'")?;
    let mut rows = stmt.query([])?;
    let mut docs = HashMap::new();
    while let Some(row) = rows.next()? {
        let raw: String = row.get(1)?;
        let Ok(mut set) = serde_json::from_str::<asset_sets::AssetSet>(&raw) else {
            continue;
        };
        if set.id.is_empty()
            || set.id.contains(['/', '\\', ':'])
            || row.get::<_, String>(0)? != format!("{PREFIX}{}", set.id)
        {
            continue;
        }
        // Only known document fields may cross into the review DB. In particular never copy a path.
        set.cover_path = None;
        if set.aggregated_entries().iter().any(|entry| {
            entry.booth_id.contains(['/', '\\', ':'])
                || entry
                    .files
                    .iter()
                    .any(|file| file.contains(['/', '\\', ':']))
        }) {
            continue;
        }
        let value = serde_json::to_value(&set).map_err(|_| rusqlite::Error::InvalidQuery)?;
        docs.insert(set.id, value);
    }
    let available: HashSet<_> = docs.keys().cloned().collect();
    for (id, mut doc) in docs {
        // A missing source set must not make the entire collection unreadable.
        if let Some(folders) = doc["folders"].as_array_mut() {
            for folder in folders {
                if let Some(parent) = folder["parentId"].as_str()
                    && !available.contains(parent)
                {
                    folder["parentId"] = serde_json::Value::Null;
                    folder["parentDeleted"] = true.into();
                }
            }
        }
        target.execute(
            "INSERT INTO settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO NOTHING",
            params![format!("{PREFIX}{id}"), doc.to_string()],
        )?;
    }
    Ok(())
}
