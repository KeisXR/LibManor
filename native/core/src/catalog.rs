use super::{Sql, file_state, projection};
use rusqlite::{Connection, OpenFlags, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, path::Path};

// Private snapshot format. It is never opened by the 2.x app or migrated as a 2.x library.
const APPLICATION_ID: i32 = 0x4c4d554e;
const INVALID: &str =
    "確認用の uno-review.sqlite を指定してください。通常版のライブラリには書き込めません。";
#[derive(Serialize, Deserialize)]
pub struct Variation {
    pub name: String,
    pub owned: bool,
}

#[derive(Serialize, Deserialize)]
pub struct Item {
    pub id: String,
    pub title: String,
    pub shop: String,
    pub genre: String,
    #[serde(default, rename = "isAdult")]
    pub is_adult: bool,
    #[serde(default, rename = "isFree")]
    pub is_free: bool,
    #[serde(default)]
    pub unpublished: bool,
    #[serde(
        default,
        rename = "descriptionSnippet",
        skip_serializing_if = "String::is_empty"
    )]
    pub description_snippet: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub variations: Vec<Variation>,
    pub avatars: Vec<String>,
    pub files: Vec<String>,
    #[serde(default, rename = "fileDetails")]
    pub file_details: Vec<file_state::Detail>,
    pub saved: bool,
    #[serde(flatten)]
    pub state: file_state::State,
    // Only attached after the local files have been checked for this request.
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub thumbnail: Option<String>,
}

// Match view::variation_views. File availability and the active account are
// unrelated to ownership of a variation.
pub fn sort_variations(rows: &mut [Variation]) {
    rows.sort_by(|left, right| {
        right
            .owned
            .cmp(&left.owned)
            .then_with(|| left.name.cmp(&right.name))
    });
}

fn card_variations(db: &Connection) -> rusqlite::Result<HashMap<String, Vec<Variation>>> {
    let mut by_id = HashMap::<String, Vec<Variation>>::new();
    for column in ["booth_id", "name", "owned"] {
        if !file_state::column(db, "product_variations", column)? {
            return Ok(by_id);
        }
    }
    // One pass for both kinds of cards. Do not join editions into the main
    // query, which would repeat the description and avatar list per edition.
    let mut stmt = db.prepare(
        "SELECT v.booth_id, v.name, typeof(v.owned)='integer' AND v.owned<>0
         FROM product_variations v
         JOIN products p ON p.booth_id=v.booth_id
         WHERE coalesce(p.category,'') <> 'avatar'
           AND typeof(v.name)='text' AND length(v.name) BETWEEN 1 AND 80
           AND NOT EXISTS(SELECT 1 FROM product_exclusions e WHERE e.booth_id=p.booth_id)",
    )?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let Some(name) = crate::library_files::clean_variation(&row.get::<_, String>(1)?) else {
            continue;
        };
        by_id.entry(row.get(0)?).or_default().push(Variation {
            name,
            owned: row.get(2)?,
        });
    }
    for variations in by_id.values_mut() {
        sort_variations(variations);
    }
    Ok(by_id)
}

pub fn open(path: &Path, initialize: bool) -> Result<Connection, String> {
    #[cfg(windows)]
    if !matches!(path.components().next(),Some(std::path::Component::Prefix(p)) if matches!(p.kind(),std::path::Prefix::Disk(_)))
    {
        return Err(INVALID.into());
    }
    if !path.is_absolute()
        || path.file_name().and_then(|f| f.to_str()) != Some("uno-review.sqlite")
        || path.iter().any(|p| {
            matches!(
                p.to_string_lossy().to_ascii_lowercase().as_str(),
                "app.libmanor.desktop" | "app.vrclibman.desktop" | ".."
            )
        })
        || path.is_symlink()
    {
        return Err(INVALID.into());
    }
    let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    if initialize {
        std::fs::create_dir_all(path.parent().ok_or(INVALID)?)
            .map_err(|_| "確認用の保存先を作成できません。")?;
        flags |= OpenFlags::SQLITE_OPEN_CREATE;
    }
    let mut db = Connection::open_with_flags(path, flags).sql()?;
    db.pragma_update(None, "trusted_schema", false).sql()?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .sql()?;
    let app: i32 = tx
        .pragma_query_value(None, "application_id", |r| r.get(0))
        .sql()?;
    if app != APPLICATION_ID {
        if !initialize
            || app != 0
            || tx
                .query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema)", [], |r| {
                    r.get::<_, bool>(0)
                })
                .sql()?
        {
            return Err(INVALID.into());
        }
        tx.pragma_update(None, "application_id", APPLICATION_ID)
            .sql()?;
        tx.execute_batch(
            "CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
            CREATE TABLE products(booth_id TEXT PRIMARY KEY, item TEXT NOT NULL);
            CREATE TABLE product_exclusions(booth_id TEXT PRIMARY KEY);",
        )
        .sql()?;
    }
    // First load, or a one-time upgrade of the original Uno review catalog.
    if super::setting(&tx, projection::KEY)?.is_none() {
        let copy = path.with_file_name("library-copy.sqlite");
        let old_samples = tx
            .query_row(
                "SELECT COUNT(*) = 12 FROM products WHERE booth_id GLOB 'sample-[0-9][0-9]'",
                [],
                |row| row.get::<_, bool>(0),
            )
            .sql()?;
        let (metadata, items) = if app != APPLICATION_ID && super::ingest::destination(path) {
            super::set_setting(&tx, super::ingest::REVISION, "0")?;
            (projection::Metadata::default(), Vec::new())
        } else if old_samples {
            samples()
        } else if copy
            .try_exists()
            .map_err(|_| "データベースのコピーを確認できません。")?
        {
            if copy.is_symlink() {
                return Err(INVALID.into());
            }
            read_copy(&copy,&tx).map_err(|_| {
                "library-copy.sqlite を読み込めません。2.x のライブラリのコピーを確認してください。"
            })?
        } else if app == APPLICATION_ID {
            // An earlier import can still be read after the original copy was removed.
            (projection::Metadata::default(), Vec::new())
        } else {
            samples()
        };
        projection::save(&tx, &metadata)?;
        let mut insert = tx
            .prepare("INSERT INTO products(booth_id,item) VALUES(?1,?2) ON CONFLICT(booth_id) DO NOTHING")
            .sql()?;
        for item in items {
            insert
                .execute(params![
                    item.id,
                    serde_json::to_string(&item).map_err(|_| "商品を保存できません。")?
                ])
                .sql()?;
        }
    }
    tx.commit().sql()?;
    Ok(db)
}

// Recheck under the write lock if another connection removed or excluded
// a product after the UI catalog was projected. Private copies lack category.
pub fn still_listed(db: &Connection, id: &str, live: bool) -> rusqlite::Result<bool> {
    let eligible = if live {
        "coalesce(p.category,'') <> 'avatar'"
    } else {
        "json_extract(p.item, '$.id') = p.booth_id"
    };
    db.query_row(
        &format!(
            "SELECT EXISTS(SELECT 1 FROM products p WHERE p.booth_id=?1 AND {eligible}
             AND NOT EXISTS(SELECT 1 FROM product_exclusions e WHERE e.booth_id=p.booth_id))"
        ),
        [id],
        |row| row.get(0),
    )
}

pub fn list(db: &Connection, sample: bool) -> Result<Vec<Item>, String> {
    // Older private snapshots may predate isAdult. The UI defaults a missing
    // badge to false, but that default must not authorize description text.
    let mut stmt = db
        .prepare(
            "SELECT item, json_type(item,'$.isAdult') IS 'false'
             FROM products p
             WHERE NOT EXISTS(SELECT 1 FROM product_exclusions e WHERE e.booth_id=p.booth_id)
             ORDER BY p.rowid",
        )
        .sql()?;
    stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?)))
        .sql()?
        .map(|row| {
            let (stored, allow_text) = row.sql()?;
            let mut item: Item =
                serde_json::from_str(&stored).map_err(|_| "商品の内容を確認してください。")?;
            if !allow_text && item.description_snippet != crate::model::UNAVAILABLE_DESCRIPTION {
                item.description_snippet.clear();
            } else if let Some((end, _)) = item.description_snippet.char_indices().nth(500) {
                item.description_snippet.truncate(end);
            }
            item.files.retain(|name| file_state::valid_name(name));
            item.state
                .folder_names
                .retain(|name| file_state::valid_name(name));
            item.file_details
                .retain(|file| file_state::valid_name(&file.name));
            if item.state.status.is_empty() {
                // Earlier reviews contain only saved / file names, never infer updates or manual edits.
                if sample {
                    item.state = file_state::State::sample(&item.id, item.saved);
                } else {
                    item.state.missing = !item.saved && !item.files.is_empty();
                    item.state.complete(item.saved, item.state.missing);
                }
            }
            if sample && item.file_details.is_empty() {
                item.file_details = file_state::sample_details(
                    &item.id,
                    &item.files,
                    item.saved,
                    item.state.missing,
                );
            }
            Ok(item)
        })
        .collect()
}

// The copy is only read here, within one consistent snapshot. No arbitrary setting is queried.
fn read_copy(
    path: &Path,
    target: &Connection,
) -> rusqlite::Result<(projection::Metadata, Vec<Item>)> {
    let mut source = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let db = source.transaction()?;
    db.pragma_update(None, "trusted_schema", false)?;
    read_catalog(&db, target, false)
}

pub fn read_catalog(
    db: &Connection,
    target: &Connection,
    show_adult_images: bool,
) -> rusqlite::Result<(projection::Metadata, Vec<Item>)> {
    let mut metadata = projection::read(db, target, show_adult_images)?;
    let mut file_states = file_state::read(db)?;
    let mut variations = card_variations(db)?;
    // Only the fixed column names below are interpolated. An absent rating
    // cannot authorize text. The image opt-in never applies to descriptions.
    let optional = |column: &str| -> rusqlite::Result<String> {
        Ok(if file_state::column(db, "products", column)? {
            format!("p.{column}")
        } else {
            "NULL".into()
        })
    };
    let adult = optional("is_adult")?;
    let description = optional("description_snippet")?;
    let mut stmt = db.prepare(&format!(
        "SELECT p.booth_id,p.title,p.shop,coalesce(p.genre,''),
        (SELECT json_group_array(a.display_name) FROM product_avatars l
            JOIN avatars a ON a.id=l.avatar_id WHERE l.product_id=p.booth_id),
        coalesce(p.category,'')='world', {adult} IS 1, {} IS 1, {} IS 1,
        CASE WHEN typeof({description})='text'
             AND ((typeof({adult})='integer' AND {adult}=0) OR {description}=?1)
             THEN substr({description},1,500) ELSE '' END
        FROM products p WHERE coalesce(p.category,'') <> 'avatar'
        AND NOT EXISTS(SELECT 1 FROM product_exclusions e WHERE e.booth_id=p.booth_id)
        ORDER BY p.title COLLATE NOCASE,p.booth_id",
        optional("is_free")?,
        optional("unpublished")?,
    ))?;
    let items = stmt
        .query_map([crate::model::UNAVAILABLE_DESCRIPTION], |row| {
            let id: String = row.get(0)?;
            let world: bool = row.get(5)?;
            if world {
                metadata.world_ids.insert(id.clone());
            }
            let genre = genre_label(world, &row.get::<_, String>(3)?);
            let mut facts = file_states.remove(&id).unwrap_or_default();
            let saved = facts.saved;
            let file_details = facts.details();
            facts.state.complete(saved, facts.non_local);
            Ok(Item {
                variations: variations.remove(&id).unwrap_or_default(),
                description_snippet: row.get(9)?,
                id,
                title: row.get(1)?,
                shop: row.get(2)?,
                genre: genre.into(),
                is_adult: row.get(6)?,
                is_free: row.get(7)?,
                unpublished: row.get(8)?,
                avatars: serde_json::from_str(&row.get::<_, String>(4)?)
                    .map_err(|_| rusqlite::Error::InvalidQuery)?,
                files: file_details.iter().map(|file| file.name.clone()).collect(),
                file_details,
                saved,
                state: facts.state,
                thumbnail: None,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok((metadata, items))
}

pub fn genre_label(world: bool, key: &str) -> &'static str {
    let choices = if world {
        crate::genre::WORLD_GENRES
    } else {
        crate::genre::ASSET_GENRES
    };
    choices
        .iter()
        .find(|(id, _)| *id == key)
        .map(|(_, label)| *label)
        .unwrap_or("未分類")
}

fn samples() -> (projection::Metadata, Vec<Item>) {
    let mut metadata = projection::samples();
    let mut items: Vec<_> = [
        (
            "星灯りのワンピース",
            "星庭洋品店",
            "衣装",
            "ソルト ライム しなの",
            "Starlight",
            true,
        ),
        (
            "夏色セーラーワンピース",
            "青空アトリエ",
            "衣装",
            "しなの ソルト",
            "SummerSailor",
            false,
        ),
        (
            "風待ちパーカー",
            "風見工房",
            "衣装",
            "マヌカ ライム",
            "Breeze",
            true,
        ),
        (
            "木漏れ日のカーディガン",
            "木の葉商店",
            "衣装",
            "ライム ソルト",
            "Sunlight",
            false,
        ),
        (
            "雪うさぎのコート",
            "星庭洋品店",
            "衣装",
            "しなの",
            "SnowRabbit",
            true,
        ),
        (
            "雨音のレインジャケット",
            "青空アトリエ",
            "衣装",
            "マヌカ ソルト ライム",
            "Raincoat",
            false,
        ),
        (
            "ふわりショートボブ",
            "風見工房",
            "髪型",
            "ソルト ライム",
            "FluffyBob",
            true,
        ),
        (
            "夕凪ロングヘア",
            "風見工房",
            "髪型",
            "しなの マヌカ",
            "Evening",
            false,
        ),
        (
            "月と星のイヤリング",
            "星庭洋品店",
            "アクセサリ",
            "ソルト",
            "Luna",
            true,
        ),
        (
            "くすみカラーのリボン",
            "木の葉商店",
            "アクセサリ",
            "ライム しなの",
            "Ribbon",
            false,
        ),
        (
            "手のひらランタン",
            "星庭洋品店",
            "ギミック",
            "",
            "Lantern",
            true,
        ),
        (
            "星降るカメラ",
            "青空アトリエ",
            "ギミック",
            "",
            "StarCamera",
            false,
        ),
    ]
    .into_iter()
    .enumerate()
    .map(|(index, (title, shop, genre, avatars, file, saved))| Item {
        id: format!("sample-{:02}", index + 1),
        description_snippet: String::new(),
        variations: Vec::new(),
        is_adult: false,
        is_free: false,
        unpublished: false,
        state: file_state::State::sample(&format!("sample-{:02}", index + 1), saved),
        thumbnail: None,
        title: title.into(),
        shop: shop.into(),
        genre: genre.into(),
        avatars: avatars.split_whitespace().map(String::from).collect(),
        files: vec![
            format!("{file}.unitypackage"),
            format!("{file}_Textures.zip"),
        ],
        file_details: Vec::new(),
        saved,
    })
    .collect();
    for (id, title, genre, file, saved) in [
        ("world-01", "ChillWorld", "ワールド本体", "ChillWorld", true),
        (
            "world-02",
            "窓辺のソファとサイドテーブル",
            "家具・小物（ベッドなど）",
            "Sofa",
            true,
        ),
        (
            "world-03",
            "夕空のスカイボックス",
            "Skybox",
            "Twilight",
            false,
        ),
        (
            "world-04",
            "読書灯と本棚",
            "家具・小物（ベッドなど）",
            "Bookshelf",
            false,
        ),
    ] {
        metadata.world_ids.insert(id.into());
        items.push(Item {
            id: id.into(),
            description_snippet: String::new(),
            variations: Vec::new(),
            is_adult: false,
            is_free: false,
            unpublished: false,
            state: file_state::State::sample(id, saved),
            thumbnail: None,
            title: title.into(),
            shop: "青空アトリエ".into(),
            genre: genre.into(),
            avatars: Vec::new(),
            files: vec![format!("{file}.unitypackage")],
            file_details: Vec::new(),
            saved,
        });
    }
    (metadata, items)
}
