//! Read and edit purchase history and aggregate owned editions on an initialized database.
//! The host supplies transient job state and the optional legacy account badges.
use crate::model::now_iso;
use crate::normalize::nfkc;
use crate::storage::{Sql, set_setting, setting, show_adult_images};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

pub const READ_AT_KEY: &str = "purchase_history_read_at";
pub const SHOW_PRICES_KEY: &str = "purchase_show_prices";
pub const PAGE_SIZE: u32 = 50;
const MAX_PAGE_SIZE: u32 = 200;
pub const GIFT_LABEL: &str = "贈ったギフト";
pub const LEGACY_GIFT_LABEL: &str = "ギフト（贈った）";
const GENERIC_KEY: &str = "generic";
const UNCLASSIFIED_KEY: &str = "unclassified";

const LABEL_MAX_CHARS: usize = 30;
const LABEL_LIMIT: i64 = 100;

fn sql<T>(result: rusqlite::Result<T>) -> Result<T, String> {
    result.map_err(|err| err.to_string())
}

pub fn show_prices(connection: &Connection) -> Result<bool, String> {
    Ok(setting(connection, SHOW_PRICES_KEY)?.as_deref() == Some("1"))
}

pub fn set_show_prices(connection: &Connection, show: bool) -> Result<(), String> {
    set_setting(connection, SHOW_PRICES_KEY, if show { "1" } else { "0" })
}

fn label_name(name: &str) -> Result<String, String> {
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() {
        return Err("ラベルの名前を入力してください".into());
    }
    if name.chars().count() > LABEL_MAX_CHARS {
        return Err(format!("ラベルの名前は{LABEL_MAX_CHARS}文字までです"));
    }
    if name == GIFT_LABEL || name == LEGACY_GIFT_LABEL {
        return Err("その名前はギフトのラベルに使用しています".into());
    }
    Ok(name)
}

fn unique_name(result: rusqlite::Result<usize>) -> Result<usize, String> {
    result.map_err(|err| match err {
        rusqlite::Error::SqliteFailure(failure, _)
            if failure.code == rusqlite::ErrorCode::ConstraintViolation =>
        {
            "同じ名前のラベルがあります".to_string()
        }
        other => other.to_string(),
    })
}

pub fn create_label(connection: &Connection, name: &str) -> Result<PurchaseLabel, String> {
    let name = label_name(name)?;
    let count: i64 =
        sql(connection.query_row("SELECT COUNT(*) FROM purchase_labels", [], |row| row.get(0)))?;
    if count >= LABEL_LIMIT {
        return Err(format!("ラベルは{LABEL_LIMIT}個までです"));
    }
    unique_name(connection.execute(
        "INSERT INTO purchase_labels (name, created_at) VALUES (?1, ?2)",
        params![name, now_iso()],
    ))?;
    Ok(PurchaseLabel {
        id: connection.last_insert_rowid(),
        name,
        items: 0,
    })
}

pub fn rename_label(connection: &Connection, id: i64, name: &str) -> Result<(), String> {
    let name = label_name(name)?;
    if unique_name(connection.execute(
        "UPDATE purchase_labels SET name = ?2 WHERE id = ?1",
        params![id, name],
    ))? == 0
    {
        return Err("ラベルが見つかりません".into());
    }
    Ok(())
}

pub fn delete_label(connection: &mut Connection, id: i64) -> Result<(), String> {
    let tx = sql(connection.transaction())?;
    sql(tx.execute("DELETE FROM purchase_item_labels WHERE label_id = ?1", [id]))?;
    if sql(tx.execute("DELETE FROM purchase_labels WHERE id = ?1", [id]))? == 0 {
        return Err("ラベルが見つかりません".into());
    }
    sql(tx.commit())
}

pub fn set_item_labels(
    connection: &mut Connection,
    item_id: i64,
    label_ids: &[i64],
) -> Result<(), String> {
    let tx = sql(connection.transaction())?;
    let exists: bool = sql(tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM purchase_items WHERE id = ?1)",
        [item_id],
        |row| row.get(0),
    ))?;
    if !exists {
        return Err("購入履歴の商品が見つかりません".into());
    }
    let wanted: HashSet<i64> = label_ids.iter().copied().collect();
    for label in &wanted {
        let known: bool = sql(tx.query_row(
            "SELECT EXISTS (SELECT 1 FROM purchase_labels WHERE id = ?1)",
            [label],
            |row| row.get(0),
        ))?;
        if !known {
            return Err("ラベルが見つかりません".into());
        }
    }
    sql(tx.execute(
        "DELETE FROM purchase_item_labels WHERE item_id = ?1",
        [item_id],
    ))?;
    for label in wanted {
        sql(tx.execute(
            "INSERT INTO purchase_item_labels (item_id, label_id) VALUES (?1, ?2)",
            params![item_id, label],
        ))?;
    }
    sql(tx.commit())
}

/// ギフトの印を手で決める。`None` は詳細ページの判定に戻す。
pub fn set_gift_override(
    connection: &Connection,
    order_id: &str,
    gift: Option<bool>,
) -> Result<(), String> {
    if sql(connection.execute(
        "UPDATE purchase_orders SET gift_override = ?2, updated_at = ?3 WHERE order_id = ?1",
        params![order_id, gift, now_iso()],
    ))? == 0
    {
        return Err("注文が見つかりません".into());
    }
    Ok(())
}

struct StoredItem {
    id: i64,
    booth_id: String,
    name: String,
    shop: String,
    price_yen: Option<i64>,
    boost_yen: Option<i64>,
    quantity: i64,
    labels: Vec<i64>,
}

struct StoredOrder {
    order_id: String,
    ordered_at: Option<String>,
    recorded_at: String,
    total_yen: Option<i64>,
    gift_detected: bool,
    gift_override: Option<bool>,
    list_title: String,
    detail_read: bool,
    source: String,
    account_id: Option<String>,
    items: Vec<StoredItem>,
}

impl StoredOrder {
    fn gift(&self) -> bool {
        self.gift_override.unwrap_or(self.gift_detected)
    }

    fn sort_key(&self) -> &str {
        self.ordered_at.as_deref().unwrap_or(&self.recorded_at)
    }

    fn year(&self) -> Option<i32> {
        self.sort_key().get(0..4)?.parse().ok()
    }
}

fn load_orders(connection: &Connection) -> Result<Vec<StoredOrder>, String> {
    let mut labels: HashMap<i64, Vec<i64>> = HashMap::new();
    {
        let mut statement = sql(connection.prepare(
            "SELECT item_id, label_id FROM purchase_item_labels ORDER BY item_id, label_id",
        ))?;
        let rows =
            sql(statement.query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))))?;
        for row in rows {
            let (item, label) = sql(row)?;
            labels.entry(item).or_default().push(label);
        }
    }
    let mut items: HashMap<String, Vec<StoredItem>> = HashMap::new();
    {
        let mut statement = sql(connection.prepare(
            "SELECT id, order_id, booth_id, name, shop, price_yen, boost_yen, quantity
             FROM purchase_items ORDER BY order_id, position, id",
        ))?;
        let rows = sql(statement.query_map([], |row| {
            Ok((
                row.get::<_, String>(1)?,
                StoredItem {
                    id: row.get(0)?,
                    booth_id: row.get(2)?,
                    name: row.get(3)?,
                    shop: row.get(4)?,
                    price_yen: row.get(5)?,
                    boost_yen: row.get(6)?,
                    quantity: row.get(7)?,
                    labels: Vec::new(),
                },
            ))
        }))?;
        for row in rows {
            let (order, mut item) = sql(row)?;
            item.labels = labels.remove(&item.id).unwrap_or_default();
            items.entry(order).or_default().push(item);
        }
    }
    let mut statement = sql(connection.prepare(
        "SELECT order_id, ordered_at, recorded_at, total_yen, gift_detected, gift_override, list_title,
                detail_read_at IS NOT NULL, source, account_id
         FROM purchase_orders",
    ))?;
    let rows = sql(statement.query_map([], |row| {
        Ok(StoredOrder {
            order_id: row.get(0)?,
            ordered_at: row.get(1)?,
            recorded_at: row.get(2)?,
            total_yen: row.get(3)?,
            gift_detected: row.get(4)?,
            gift_override: row.get(5)?,
            list_title: row.get(6)?,
            detail_read: row.get(7)?,
            source: row.get(8)?,
            account_id: row.get(9)?,
            items: Vec::new(),
        })
    }))?;
    let mut orders: Vec<StoredOrder> = sql(rows.collect())?;
    for order in &mut orders {
        order.items = items.remove(&order.order_id).unwrap_or_default();
    }
    orders.sort_by(|a, b| {
        b.sort_key()
            .cmp(a.sort_key())
            .then_with(|| b.order_id.len().cmp(&a.order_id.len()))
            .then_with(|| b.order_id.cmp(&a.order_id))
    });
    Ok(orders)
}

#[derive(Clone, Debug)]
struct AvatarRef {
    id: String,
    name: String,
    owned: bool,
}

struct LibraryProduct {
    title: String,
    allow_cached_thumbnail: bool,
    thumbnail_path: Option<String>,
    thumbnail_url: Option<String>,
    is_generic: bool,
    category: Option<String>,
    excluded: bool,
}

/// 分類の今の値。購入履歴は分類を写さず、表示のたびにここから引く。
struct Library {
    avatars: HashMap<String, AvatarRef>,
    editions: crate::purchased_editions::Catalog,
    products: HashMap<String, LibraryProduct>,
    links: HashMap<String, Vec<AvatarRef>>,
    bodies: HashMap<String, AvatarRef>,
}

/// 購入履歴が読む商品（買った商品と、もらったギフト）。
const PURCHASED_SCOPE: &str = "SELECT booth_id FROM purchase_items UNION SELECT booth_id FROM products WHERE received_gift = 1";
/// ライブラリのすべての商品。
const ALL_PRODUCTS_SCOPE: &str = "SELECT booth_id FROM products";

fn load_library(connection: &Connection) -> Result<Library, String> {
    load_library_in(connection, PURCHASED_SCOPE, None)
}

/// scope は商品 ID を返す固定の副問い合わせ。指定 ID は JSON 配列としてバインドする。
fn load_library_in(
    connection: &Connection,
    scope: &str,
    ids: Option<&str>,
) -> Result<Library, String> {
    let mut products = HashMap::new();
    {
        let show_adult_images = show_adult_images(connection)?;
        let mut statement = sql(connection.prepare(&format!(
            "SELECT booth_id, title, thumbnail_path, thumbnail_url, is_generic, category,
                    booth_id IN (SELECT booth_id FROM product_exclusions), is_adult
             FROM products
             WHERE booth_id IN ({scope})"
        )))?;
        let rows = sql(statement.query_map(rusqlite::params_from_iter(ids), |row| {
            let rating = row.get::<_, Option<i64>>(7)?;
            let visible = show_adult_images || rating.unwrap_or_default() == 0;
            let category = row.get::<_, Option<String>>(5)?;
            Ok((
                row.get::<_, String>(0)?,
                LibraryProduct {
                    title: row.get(1)?,
                    // Use the same conservative rule as the native catalog when
                    // resolving a local file that isn't recorded in the DB.
                    allow_cached_thumbnail: rating == Some(0)
                        || (rating == Some(1)
                            && show_adult_images
                            && category.as_deref().is_some_and(|c| c != "avatar")),
                    thumbnail_path: if visible { row.get(2)? } else { None },
                    thumbnail_url: if visible { row.get(3)? } else { None },
                    is_generic: row.get(4)?,
                    category,
                    excluded: row.get(6)?,
                },
            ))
        }))?;
        for row in rows {
            let (id, product) = sql(row)?;
            products.insert(id, product);
        }
    }
    let mut links: HashMap<String, Vec<AvatarRef>> = HashMap::new();
    {
        let mut statement = sql(connection.prepare(&format!(
            "SELECT pa.product_id, a.id, a.display_name, a.owned
             FROM product_avatars pa JOIN avatars a ON a.id = pa.avatar_id
             WHERE pa.product_id IN ({scope})
             ORDER BY pa.product_id, a.display_name, a.id"
        )))?;
        let rows = sql(statement.query_map(rusqlite::params_from_iter(ids), |row| {
            Ok((
                row.get::<_, String>(0)?,
                AvatarRef {
                    id: row.get(1)?,
                    name: row.get(2)?,
                    owned: row.get(3)?,
                },
            ))
        }))?;
        for row in rows {
            let (product, avatar) = sql(row)?;
            links.entry(product).or_default().push(avatar);
        }
    }
    let mut bodies = HashMap::new();
    {
        let mut statement = sql(connection.prepare(&format!(
            "SELECT s.booth_id, a.id, a.display_name, a.owned
             FROM avatar_sources s JOIN avatars a ON a.id = s.avatar_id
             WHERE s.booth_id IN ({scope})"
        )))?;
        let rows = sql(statement.query_map(rusqlite::params_from_iter(ids), |row| {
            Ok((
                row.get::<_, String>(0)?,
                AvatarRef {
                    id: row.get(1)?,
                    name: row.get(2)?,
                    owned: row.get(3)?,
                },
            ))
        }))?;
        for row in rows {
            let (product, avatar) = sql(row)?;
            bodies.insert(product, avatar);
        }
    }
    Ok(Library {
        avatars: crate::library::load_avatars(connection)
            .sql()?
            .into_iter()
            .map(|a| {
                (
                    a.id.clone(),
                    AvatarRef {
                        id: a.id,
                        name: a.display_name,
                        owned: a.owned,
                    },
                )
            })
            .collect(),
        editions: crate::purchased_editions::Catalog::load(connection)?,
        products,
        links,
        bodies,
    })
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PurchaseGroup {
    /// アバター・購入版または分類別の枠のキー。
    pub key: String,
    pub kind: &'static str,
    pub label: String,
    pub avatar_id: Option<String>,
    /// アバター本体の購入。
    pub body: bool,
}

fn body_for<'a>(library: &'a Library, booth_id: &str) -> Option<&'a AvatarRef> {
    library.bodies.get(booth_id).or_else(|| {
        if library.products.get(booth_id)?.category.as_deref() != Some("avatar") {
            return None;
        }
        let [avatar] = library.links.get(booth_id)?.as_slice() else {
            return None;
        };
        Some(avatar)
    })
}

/// 購入版か、アバター別に分けない商品の分類で集計する。
/// 同じ素体のほかのアバターには広げない。
fn groups_for(library: &Library, booth_id: &str, name: &str) -> (Vec<PurchaseGroup>, Vec<bool>) {
    groups_with(library, booth_id, |product| {
        let hint = product.and_then(|p| variation_of(name, &p.title));
        let title_only = product.is_some_and(|p| {
            name.trim() == p.title.trim() || nfkc(name).trim() == nfkc(&p.title).trim()
        });
        library
            .editions
            .order_scope(booth_id, hint.as_deref(), title_only)
    })
}

/// ライブラリにある商品を、ライブラリで持っている対応版で分ける（もらったギフト）。
fn groups_for_library(library: &Library, booth_id: &str) -> (Vec<PurchaseGroup>, Vec<bool>) {
    groups_with(library, booth_id, |_| library.editions.scope(booth_id))
}

fn groups_with(
    library: &Library,
    booth_id: &str,
    scope: impl FnOnce(Option<&LibraryProduct>) -> crate::purchased_editions::Choice,
) -> (Vec<PurchaseGroup>, Vec<bool>) {
    let special = |key: &'static str, label: &str| {
        (
            vec![PurchaseGroup {
                key: key.into(),
                kind: key,
                label: label.into(),
                avatar_id: None,
                body: false,
            }],
            vec![false],
        )
    };
    let product = library.products.get(booth_id);
    if product.is_some_and(|p| p.category.as_deref() == Some("world")) {
        return special("world", "ワールド");
    }
    if let Some(avatar) = body_for(library, booth_id) {
        return (
            vec![PurchaseGroup {
                key: format!("avatar:{}", avatar.id),
                kind: "avatar",
                label: avatar.name.clone(),
                avatar_id: Some(avatar.id.clone()),
                body: true,
            }],
            vec![avatar.owned],
        );
    }
    let scope = scope(product);
    if !scope.avatar_ids.is_empty() || library.links.contains_key(booth_id) {
        let avatars: Vec<_> = scope
            .avatar_ids
            .iter()
            .filter_map(|id| library.avatars.get(id))
            .collect();
        if avatars.len() != 1 {
            let (key, label) = if avatars.len() > 1 {
                ("multiple", "複数アバター対応")
            } else {
                ("unset", "対応版未設定")
            };
            return special(key, label);
        }
        return (
            avatars
                .iter()
                .map(|avatar| PurchaseGroup {
                    key: format!("avatar:{}", avatar.id),
                    kind: "avatar",
                    label: avatar.name.clone(),
                    avatar_id: Some(avatar.id.clone()),
                    body: false,
                })
                .collect(),
            avatars.iter().map(|avatar| avatar.owned).collect(),
        );
    }
    if product.is_some_and(|product| product.is_generic) {
        special(GENERIC_KEY, "汎用")
    } else {
        special(UNCLASSIFIED_KEY, "分類なし")
    }
}

/// 商品名が「商品名 (バリエーション)」の形なら、括弧の中をバリエーションとして返す。
fn variation_of(name: &str, title: &str) -> Option<String> {
    crate::purchased_editions::variation_of(name, title)
}

fn amount(item: &StoredItem) -> Option<i64> {
    item.price_yen
        .map(|price| price + item.boost_yen.unwrap_or(0))
}

/// アプリの中でその商品を開く先。アセットとワールドは一覧、アバター本体はアバターの画面。
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LibraryLink {
    /// `asset`、`world`、`avatar`。
    pub kind: &'static str,
    pub avatar_id: Option<String>,
}

/// ほかの画面（Unity プロジェクトの中身）が使う、商品の題・サムネイル・アプリ内の行き先。
/// 行き先の規則は購入履歴と同じ `library_link`。除外した商品とライブラリに無い商品は入らない。
#[derive(Clone, Debug)]
pub struct ProductRef {
    pub title: String,
    pub thumbnail_path: Option<String>,
    pub thumbnail_url: Option<String>,
    pub category: Option<String>,
    pub link: Option<LibraryLink>,
}

pub fn product_refs(
    connection: &Connection,
    booth_ids: &[String],
) -> Result<HashMap<String, ProductRef>, String> {
    // 改変履歴の比較ごとにライブラリ全件を展開せず、該当商品とその関連だけを引く。
    if booth_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let ids = serde_json::to_string(booth_ids).map_err(|e| e.to_string())?;
    let library = load_library_in(connection, "SELECT value FROM json_each(?1)", Some(&ids))?;
    Ok(booth_ids
        .iter()
        .filter_map(|booth_id| {
            let product = library
                .products
                .get(booth_id)
                .filter(|product| !product.excluded)?;
            Some((
                booth_id.clone(),
                ProductRef {
                    title: product.title.clone(),
                    thumbnail_path: product.thumbnail_path.clone(),
                    thumbnail_url: product.thumbnail_url.clone(),
                    category: product.category.clone(),
                    link: library_link(&library, booth_id),
                },
            ))
        })
        .collect())
}

/// ライブラリにあり、除外しておらず、分類が決まっている商品だけ。贈っただけの商品はライブラリに無いので出ない。
/// 1 件の商品のアプリ内の行き先（ダウンロード一覧・ファイルタブ・Unity のダイアログから商品へ移るとき）。
/// 規則は `library_link` と同じ。除外した商品・ライブラリに無い商品・分類の決まっていない商品は `None`。
pub fn product_library_link(
    connection: &Connection,
    booth_id: &str,
) -> Result<Option<LibraryLink>, String> {
    let library = load_library_in(connection, ALL_PRODUCTS_SCOPE, None)?;
    Ok(library_link(&library, booth_id))
}

fn library_link(library: &Library, booth_id: &str) -> Option<LibraryLink> {
    let product = library
        .products
        .get(booth_id)
        .filter(|product| !product.excluded)?;
    match product.category.as_deref()? {
        "avatar" => body_for(library, booth_id).map(|avatar| LibraryLink {
            kind: "avatar",
            avatar_id: Some(avatar.id.clone()),
        }),
        "world" => Some(LibraryLink {
            kind: "world",
            avatar_id: None,
        }),
        _ => Some(LibraryLink {
            kind: "asset",
            avatar_id: None,
        }),
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PurchaseItemView {
    pub id: i64,
    pub booth_id: String,
    pub name: String,
    pub variation: Option<String>,
    pub shop: String,
    pub price_yen: Option<i64>,
    pub boost_yen: Option<i64>,
    pub amount_yen: Option<i64>,
    pub quantity: i64,
    pub in_library: bool,
    pub excluded: bool,
    pub uncategorized: bool,
    pub library_link: Option<LibraryLink>,
    #[serde(skip)]
    pub allow_cached_thumbnail: bool,
    pub thumbnail_path: Option<String>,
    pub thumbnail_url: Option<String>,
    pub groups: Vec<PurchaseGroup>,
    pub label_ids: Vec<i64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PurchaseOrderView {
    pub order_id: String,
    pub ordered_at: Option<String>,
    pub recorded_at: String,
    pub total_yen: Option<i64>,
    pub gift: bool,
    pub gift_detected: bool,
    pub gift_override: Option<bool>,
    pub detail_read: bool,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_name: Option<String>,
    pub title: String,
    pub items: Vec<PurchaseItemView>,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PurchaseLabel {
    pub id: i64,
    pub name: String,
    pub items: u32,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GroupOption {
    pub key: String,
    pub kind: &'static str,
    pub label: String,
    pub items: u32,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PurchaseStatus {
    pub orders: u32,
    pub items: u32,
    pub pending_details: u32,
    pub complete: bool,
    pub last_read_at: Option<String>,
    pub show_prices: bool,
    pub running: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PurchasePage {
    pub orders: Vec<PurchaseOrderView>,
    pub total: u32,
    pub offset: u32,
    pub limit: u32,
    pub labels: Vec<PurchaseLabel>,
    pub groups: Vec<GroupOption>,
    pub years: Vec<i32>,
    pub status: PurchaseStatus,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PurchaseQuery {
    #[serde(default)]
    pub query: String,
    #[serde(default)]
    pub label_id: Option<i64>,
    #[serde(default)]
    pub group: Option<String>,
    #[serde(default)]
    pub gift: Option<bool>,
    /// Apply before pagination so an unfinished order on a later page is visible.
    #[serde(default)]
    pub pending_only: bool,
    #[serde(default)]
    pub year: Option<i32>,
    #[serde(default)]
    pub offset: u32,
    #[serde(default)]
    pub limit: Option<u32>,
}

fn search_text(value: &str) -> String {
    nfkc(value).to_lowercase()
}

fn tokens(query: &str) -> Vec<String> {
    search_text(query)
        .split_whitespace()
        .filter(|token| !token.is_empty())
        .map(str::to_string)
        .collect()
}

pub fn labels(connection: &Connection) -> Result<Vec<PurchaseLabel>, String> {
    let mut statement = sql(connection.prepare(
        "SELECT l.id, l.name, COUNT(il.item_id)
         FROM purchase_labels l LEFT JOIN purchase_item_labels il ON il.label_id = l.id
         GROUP BY l.id ORDER BY l.name, l.id",
    ))?;
    let rows = sql(statement.query_map([], |row| {
        Ok(PurchaseLabel {
            id: row.get(0)?,
            name: row.get(1)?,
            items: row.get::<_, i64>(2)? as u32,
        })
    }))?;
    sql(rows.collect())
}

pub fn status(
    connection: &Connection,
    complete: bool,
    running: bool,
) -> Result<PurchaseStatus, String> {
    let (orders, items, pending): (i64, i64, i64) = sql(connection.query_row(
        "SELECT (SELECT COUNT(*) FROM purchase_orders),
                (SELECT COUNT(*) FROM purchase_items),
                (SELECT COUNT(*) FROM purchase_orders WHERE detail_read_at IS NULL)",
        [],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    ))?;
    Ok(PurchaseStatus {
        orders: orders as u32,
        items: items as u32,
        pending_details: pending as u32,
        complete,
        last_read_at: setting(connection, READ_AT_KEY)?,
        show_prices: show_prices(connection)?,
        running,
    })
}

fn item_view(library: &Library, item: &StoredItem) -> PurchaseItemView {
    let product = library.products.get(&item.booth_id);
    let (groups, _) = groups_for(library, &item.booth_id, &item.name);
    let variation = product.and_then(|product| variation_of(&item.name, &product.title));
    let name = product
        .map(|p| {
            match (
                &variation,
                crate::purchased_editions::trailing_variation(&p.title),
            ) {
                (Some(_), Some((base, _))) => base.to_string(),
                _ => p.title.clone(),
            }
        })
        .unwrap_or_else(|| item.name.clone());
    PurchaseItemView {
        id: item.id,
        booth_id: item.booth_id.clone(),
        name,
        variation,
        shop: item.shop.clone(),
        price_yen: item.price_yen,
        boost_yen: item.boost_yen,
        amount_yen: amount(item),
        quantity: item.quantity,
        in_library: product.is_some(),
        excluded: product.is_some_and(|product| product.excluded),
        uncategorized: product
            .is_some_and(|product| !product.excluded && product.category.is_none()),
        library_link: library_link(library, &item.booth_id),
        allow_cached_thumbnail: product.is_some_and(|p| p.allow_cached_thumbnail),
        thumbnail_path: product.and_then(|product| product.thumbnail_path.clone()),
        thumbnail_url: product.and_then(|product| product.thumbnail_url.clone()),
        groups,
        label_ids: item.labels.clone(),
    }
}

fn order_view(
    library: &Library,
    order: &StoredOrder,
    accounts: &HashMap<String, (String, String)>,
) -> PurchaseOrderView {
    let (account_color, account_name) = order
        .account_id
        .as_deref()
        .and_then(|id| accounts.get(id))
        .map(|(color, name)| (Some(color.clone()), Some(name.clone())))
        .unwrap_or((None, None));
    PurchaseOrderView {
        order_id: order.order_id.clone(),
        ordered_at: order.ordered_at.clone(),
        recorded_at: order.recorded_at.clone(),
        total_yen: order.total_yen,
        gift: order.gift(),
        gift_detected: order.gift_detected,
        gift_override: order.gift_override,
        detail_read: order.detail_read,
        source: order.source.clone(),
        account_id: order.account_id.clone(),
        account_color,
        account_name,
        title: order.list_title.clone(),
        items: order
            .items
            .iter()
            .map(|item| item_view(library, item))
            .collect(),
    }
}

fn haystack(view: &PurchaseOrderView, label_names: &HashMap<i64, String>) -> String {
    let mut parts = vec![view.order_id.clone(), view.title.clone()];
    if view.gift {
        parts.push(GIFT_LABEL.to_string());
        parts.push(LEGACY_GIFT_LABEL.to_string());
    }
    for item in &view.items {
        parts.push(item.name.clone());
        parts.extend(item.variation.clone());
        parts.push(item.shop.clone());
        parts.push(item.booth_id.clone());
        parts.extend(item.groups.iter().map(|group| group.label.clone()));
        parts.extend(
            item.label_ids
                .iter()
                .filter_map(|id| label_names.get(id).cloned()),
        );
    }
    search_text(&parts.join("\n"))
}

fn matches(
    view: &PurchaseOrderView,
    query: &PurchaseQuery,
    tokens: &[String],
    label_names: &HashMap<i64, String>,
) -> bool {
    if query.pending_only && view.detail_read {
        return false;
    }
    if let Some(gift) = query.gift
        && view.gift != gift
    {
        return false;
    }
    if let Some(year) = query.year {
        let at = view.ordered_at.as_deref().unwrap_or(&view.recorded_at);
        if at.get(0..4).and_then(|value| value.parse::<i32>().ok()) != Some(year) {
            return false;
        }
    }
    if let Some(label) = query.label_id
        && !view
            .items
            .iter()
            .any(|item| item.label_ids.contains(&label))
    {
        return false;
    }
    if let Some(group) = query.group.as_deref().filter(|group| !group.is_empty())
        && !view
            .items
            .iter()
            .any(|item| item.groups.iter().any(|candidate| candidate.key == group))
    {
        return false;
    }
    if tokens.is_empty() {
        return true;
    }
    let text = haystack(view, label_names);
    tokens.iter().all(|token| text.contains(token.as_str()))
}

/// 購入履歴の 1 ページ。検索と絞り込みは全注文に対して行い、結果をページに分ける。
pub fn page(
    connection: &Connection,
    query: &PurchaseQuery,
    status: PurchaseStatus,
    account_badges: &HashMap<String, (String, String)>,
) -> Result<PurchasePage, String> {
    let library = load_library(connection)?;
    let orders = load_orders(connection)?;
    let labels = labels(connection)?;
    let label_names: HashMap<i64, String> = labels
        .iter()
        .map(|label| (label.id, label.name.clone()))
        .collect();
    let views: Vec<PurchaseOrderView> = orders
        .iter()
        .map(|order| order_view(&library, order, account_badges))
        .collect();

    let mut group_counts: BTreeMap<String, GroupOption> = BTreeMap::new();
    let mut years = BTreeSet::new();
    for (order, view) in orders.iter().zip(&views) {
        if let Some(year) = order.year() {
            years.insert(year);
        }
        for item in &view.items {
            for group in &item.groups {
                group_counts
                    .entry(group.key.clone())
                    .or_insert_with(|| GroupOption {
                        key: group.key.clone(),
                        kind: group.kind,
                        label: group.label.clone(),
                        items: 0,
                    })
                    .items += 1;
            }
        }
    }
    let mut groups: Vec<GroupOption> = group_counts.into_values().collect();
    groups.sort_by(|a, b| {
        group_rank(a.kind)
            .cmp(&group_rank(b.kind))
            .then_with(|| a.label.cmp(&b.label))
    });

    let tokens = tokens(&query.query);
    let matched: Vec<PurchaseOrderView> = views
        .into_iter()
        .filter(|view| matches(view, query, &tokens, &label_names))
        .collect();
    let limit = query.limit.unwrap_or(PAGE_SIZE).clamp(1, MAX_PAGE_SIZE);
    let total = matched.len() as u32;
    let offset = if query.offset >= total {
        (total.saturating_sub(1) / limit) * limit
    } else {
        query.offset - query.offset % limit
    };
    Ok(PurchasePage {
        orders: matched
            .into_iter()
            .skip(offset as usize)
            .take(limit as usize)
            .collect(),
        total,
        offset,
        limit,
        labels,
        groups,
        years: years.into_iter().rev().collect(),
        status,
    })
}

fn group_rank(kind: &str) -> u8 {
    match kind {
        "avatar" => 0,
        "generic" => 1,
        "world" => 2,
        _ => 3,
    }
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SummaryGroup {
    pub key: String,
    pub kind: &'static str,
    pub label: String,
    pub avatar_id: Option<String>,
    pub owned: bool,
    pub items: u32,
    pub body_items: u32,
    pub amount_yen: i64,
    pub unknown_amount_items: u32,
    /// もらったギフト（ライブラリの「ギフト」）。金額は今の価格で、購入額には足さない。
    pub received_items: u32,
    pub received_yen: i64,
    /// 価格が未取得か、取得しても決まらなかった件数。
    pub received_unknown_items: u32,
    /// 上記のうち未取得の件数。2.x の集計値と区別して表示する。
    pub received_unchecked_items: u32,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PurchaseSummary {
    pub year: Option<i32>,
    pub years: Vec<i32>,
    pub orders: u32,
    pub items: u32,
    /// 商品代金と BOOST の合計。送料と手数料は入れない。贈ったギフトも含む。
    pub total_yen: i64,
    pub unknown_amount_items: u32,
    pub gift_items: u32,
    pub gift_yen: i64,
    pub gift_unknown_amount_items: u32,
    /// もらったギフトを集計に入れたか。日付が無いので、年で絞ったときは入れない。
    pub received_included: bool,
    pub received_items: u32,
    /// もらったギフトの今の価格の合計。
    pub received_yen: i64,
    /// 価格を確かめたが決まらなかった件数（年齢制限、公開終了、バリエーションが決まらない）。
    pub received_unknown_items: u32,
    /// 価格をまだ確かめていない件数。
    pub received_unchecked_items: u32,
    pub received_running: bool,
    pub groups: Vec<SummaryGroup>,
    pub show_prices: bool,
}

/// 購入した対応版ごとの集計。複数アバター対応は専用の枠に一度だけ数える。
/// 贈ったギフトは枠に入れない。もらったギフトは今の価格で別の列に数える。
pub fn summary(
    connection: &Connection,
    year: Option<i32>,
    received_running: bool,
) -> Result<PurchaseSummary, String> {
    let library = load_library(connection)?;
    let orders = load_orders(connection)?;
    let years: BTreeSet<i32> = orders.iter().filter_map(StoredOrder::year).collect();
    let mut summary = PurchaseSummary {
        year,
        years: years.into_iter().rev().collect(),
        orders: 0,
        items: 0,
        total_yen: 0,
        unknown_amount_items: 0,
        gift_items: 0,
        gift_yen: 0,
        gift_unknown_amount_items: 0,
        received_included: year.is_none(),
        received_items: 0,
        received_yen: 0,
        received_unknown_items: 0,
        received_unchecked_items: 0,
        received_running,
        groups: Vec::new(),
        show_prices: show_prices(connection)?,
    };
    let mut groups: HashMap<String, SummaryGroup> = HashMap::new();
    fn entry_for<'a>(
        groups: &'a mut HashMap<String, SummaryGroup>,
        group: &PurchaseGroup,
        owned: bool,
    ) -> &'a mut SummaryGroup {
        groups
            .entry(group.key.clone())
            .or_insert_with(|| SummaryGroup {
                key: group.key.clone(),
                kind: group.kind,
                label: group.label.clone(),
                avatar_id: group.avatar_id.clone(),
                owned,
                items: 0,
                body_items: 0,
                amount_yen: 0,
                unknown_amount_items: 0,
                received_items: 0,
                received_yen: 0,
                received_unknown_items: 0,
                received_unchecked_items: 0,
            })
    }
    for order in orders
        .iter()
        .filter(|order| year.is_none() || order.year() == year)
    {
        summary.orders += 1;
        for item in &order.items {
            summary.items += 1;
            let value = amount(item);
            match value {
                Some(value) => summary.total_yen += value,
                None => summary.unknown_amount_items += 1,
            }
            if order.gift() {
                summary.gift_items += 1;
                match value {
                    Some(value) => summary.gift_yen += value,
                    None => summary.gift_unknown_amount_items += 1,
                }
                continue;
            }
            let (item_groups, owned) = groups_for(&library, &item.booth_id, &item.name);
            for (group, owned) in item_groups.into_iter().zip(owned) {
                let entry = entry_for(&mut groups, &group, owned);
                entry.items += 1;
                if group.body {
                    entry.body_items += 1;
                }
                match value {
                    Some(value) => entry.amount_yen += value,
                    None => entry.unknown_amount_items += 1,
                }
            }
        }
    }
    if year.is_none() {
        // 自分で買った注文にある商品は、もらったギフトに数えない。
        let bought: HashSet<&str> = orders
            .iter()
            .filter(|order| !order.gift())
            .flat_map(|order| order.items.iter().map(|item| item.booth_id.as_str()))
            .collect();
        for gift in crate::received_gifts::load(connection)? {
            if bought.contains(gift.booth_id.as_str()) {
                continue;
            }
            summary.received_items += 1;
            let price = match gift.price {
                crate::received_gifts::GiftPrice::Known(price) => {
                    summary.received_yen += price;
                    Some(price)
                }
                crate::received_gifts::GiftPrice::Unknown => {
                    summary.received_unknown_items += 1;
                    None
                }
                crate::received_gifts::GiftPrice::Unchecked => {
                    summary.received_unchecked_items += 1;
                    None
                }
            };
            let (item_groups, owned) = groups_for_library(&library, &gift.booth_id);
            for (group, owned) in item_groups.into_iter().zip(owned) {
                let entry = entry_for(&mut groups, &group, owned);
                entry.received_items += 1;
                if matches!(gift.price, crate::received_gifts::GiftPrice::Unchecked) {
                    entry.received_unchecked_items += 1;
                }
                match price {
                    Some(price) => entry.received_yen += price,
                    None => entry.received_unknown_items += 1,
                }
            }
        }
    }
    let mut groups: Vec<SummaryGroup> = groups.into_values().collect();
    groups.sort_by(|a, b| {
        group_rank(a.kind)
            .cmp(&group_rank(b.kind))
            .then_with(|| b.amount_yen.cmp(&a.amount_yen))
            .then_with(|| b.items.cmp(&a.items))
            .then_with(|| a.label.cmp(&b.label))
    });
    summary.groups = groups;
    Ok(summary)
}
