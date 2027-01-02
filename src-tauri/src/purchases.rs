//! 購入履歴の保存、検索、ラベル、アバター別の集計。
//! 保存するのは注文番号、注文日時、金額、商品 ID・名前・ショップ、ギフトかどうかだけ。
//! 支払方法、住所、氏名、ギフト用 URL は受け取らず、保存もしない。
//! 確定した注文だけを残し、キャンセルと支払い待ちは行ごと消す。

use crate::db::{set_setting, setting};
use crate::model::now_iso;
use crate::purchase_walk::{
    DetailApplied, ListApplied, ListOrder, OrderDetail, OrderState, is_order_id,
};
use rusqlite::{Connection, params};
use serde::Deserialize;
use std::collections::HashMap;

#[cfg(all(windows, feature = "experimental-local-history"))]
pub(crate) use libmanor_domain::purchases::ProductRef;
#[cfg(test)]
pub(crate) use libmanor_domain::purchases::SHOW_PRICES_KEY;
use libmanor_domain::purchases::{self as history, READ_AT_KEY};
#[cfg(test)]
use libmanor_domain::purchases::{GIFT_LABEL, LEGACY_GIFT_LABEL, labels};
pub(crate) use libmanor_domain::purchases::{
    LibraryLink, PurchaseLabel, PurchasePage, PurchaseQuery, PurchaseStatus, PurchaseSummary,
    create_label, delete_label, product_library_link, product_refs, rename_label,
    set_gift_override, set_item_labels, set_show_prices, show_prices,
};

/// 一覧を一度最後まで読んだ印。以後の読み込みは新しい注文の無いページで止める。
const COMPLETE_KEY: &str = "purchase_history_complete";
const EXT_CHECKOUT_WALK_ID: &str = "ext-checkout";

fn sql<T>(result: rusqlite::Result<T>) -> Result<T, String> {
    result.map_err(|err| err.to_string())
}

/// 日本時間の今。BOOTH の注文日時と同じ形にして、並べ替えで混ぜられるようにする。
pub(crate) fn jst_now() -> String {
    let jst = chrono::FixedOffset::east_opt(9 * 3600).expect("JST offset");
    chrono::Utc::now()
        .with_timezone(&jst)
        .format("%Y-%m-%dT%H:%M:%S+09:00")
        .to_string()
}

fn delete_order(connection: &Connection, order_id: &str) -> Result<bool, String> {
    sql(connection.execute(
        "DELETE FROM purchase_item_labels WHERE item_id IN (SELECT id FROM purchase_items WHERE order_id = ?1)",
        [order_id],
    ))?;
    sql(connection.execute("DELETE FROM purchase_items WHERE order_id = ?1", [order_id]))?;
    Ok(sql(connection.execute(
        "DELETE FROM purchase_orders WHERE order_id = ?1",
        [order_id],
    ))? > 0)
}

fn order_exists(connection: &Connection, order_id: &str) -> Result<bool, String> {
    sql(connection.query_row(
        "SELECT EXISTS (SELECT 1 FROM purchase_orders WHERE order_id = ?1)",
        [order_id],
        |row| row.get(0),
    ))
}

/// 一覧 1 ページ分。確定した注文を足し、キャンセルと支払い待ちになった注文を消す。
/// 詳細を読み終えた注文の日時や商品は、一覧の値で上書きしない。
pub(crate) fn apply_list_page(
    connection: &mut Connection,
    orders: &[ListOrder],
) -> Result<ListApplied, String> {
    apply_list_page_for_account(connection, orders, None)
}

pub(crate) fn apply_list_page_for_account(
    connection: &mut Connection,
    orders: &[ListOrder],
    account_id: Option<&str>,
) -> Result<ListApplied, String> {
    let tx = sql(connection.transaction())?;
    let mut applied = ListApplied::default();
    let now = now_iso();
    let recorded = jst_now();
    for order in orders {
        if !is_order_id(&order.order_id) {
            continue;
        }
        let exists = order_exists(&tx, &order.order_id)?;
        match order.state {
            OrderState::Cancelled | OrderState::Pending => {
                if exists && delete_order(&tx, &order.order_id)? {
                    applied.removed += 1;
                    applied.news = true;
                }
            }
            OrderState::Confirmed if exists => {
                sql(tx.execute(
                    "UPDATE purchase_orders
                     SET ordered_at = COALESCE(ordered_at, ?2),
                         list_title = CASE WHEN list_title = '' THEN ?3 ELSE list_title END,
                         account_id = CASE WHEN ?4 IS NOT NULL THEN COALESCE(account_id, ?4) ELSE account_id END
                     WHERE order_id = ?1",
                    params![order.order_id, order.ordered_at, order.title, account_id],
                ))?;
            }
            OrderState::Confirmed => {
                sql(tx.execute(
                    "INSERT INTO purchase_orders (order_id, ordered_at, list_title, source, recorded_at, updated_at, account_id)
                     VALUES (?1, ?2, ?3, 'history', ?4, ?5, ?6)",
                    params![order.order_id, order.ordered_at, order.title, recorded, now, account_id],
                ))?;
                applied.added += 1;
                applied.news = true;
            }
        }
    }
    sql(tx.commit())?;
    Ok(applied)
}

/// 注文 1 件の詳細。日時、金額、ギフトの印、商品を詳細の値にそろえる。
/// 同じ商品の行は ID を保ち、名前が変わった（購入完了ページでバリエーションが無かった）行のラベルは引き継ぐ。
pub(crate) fn apply_detail(
    connection: &mut Connection,
    detail: &OrderDetail,
) -> Result<DetailApplied, String> {
    apply_detail_for_account(connection, detail, None)
}

pub(crate) fn apply_detail_for_account(
    connection: &mut Connection,
    detail: &OrderDetail,
    account_id: Option<&str>,
) -> Result<DetailApplied, String> {
    if !is_order_id(&detail.order_id) {
        return Err("注文番号が正しくありません".into());
    }
    let tx = sql(connection.transaction())?;
    if matches!(detail.state, OrderState::Cancelled | OrderState::Pending) {
        let removed = delete_order(&tx, &detail.order_id)?;
        let _ = tx.execute(
            "DELETE FROM extension_purchase_walk_orders WHERE order_id = ?1",
            [&detail.order_id],
        );
        sql(tx.commit())?;
        return Ok(DetailApplied { removed });
    }
    let now = now_iso();
    let title = detail
        .items
        .first()
        .map(|item| item.name.clone())
        .unwrap_or_default();
    sql(tx.execute(
        "INSERT INTO purchase_orders
            (order_id, ordered_at, total_yen, gift_detected, list_title, detail_read_at, source, recorded_at, updated_at, account_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'history', ?7, ?6, ?8)
         ON CONFLICT(order_id) DO UPDATE SET
            ordered_at = COALESCE(excluded.ordered_at, purchase_orders.ordered_at),
            total_yen = COALESCE(excluded.total_yen, purchase_orders.total_yen),
            gift_detected = excluded.gift_detected,
            list_title = CASE WHEN purchase_orders.list_title = '' THEN excluded.list_title ELSE purchase_orders.list_title END,
            detail_read_at = excluded.detail_read_at,
            account_id = CASE WHEN excluded.account_id IS NOT NULL THEN COALESCE(purchase_orders.account_id, excluded.account_id) ELSE purchase_orders.account_id END,
            updated_at = excluded.updated_at",
        params![
            detail.order_id,
            detail.ordered_at,
            detail.total_yen,
            detail.gift,
            title,
            now,
            jst_now(),
            account_id,
        ],
    ))?;
    let _ = tx.execute(
        "DELETE FROM extension_purchase_walk_orders WHERE order_id = ?1",
        [&detail.order_id],
    );
    if !detail.items.is_empty() {
        let mut kept: Vec<(i64, String)> = Vec::new();
        for (position, item) in detail.items.iter().enumerate() {
            sql(tx.execute(
                "INSERT INTO purchase_items (order_id, position, booth_id, name, shop, price_yen, boost_yen, quantity)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(order_id, booth_id, name) DO UPDATE SET
                    position = excluded.position,
                    shop = excluded.shop,
                    price_yen = excluded.price_yen,
                    boost_yen = excluded.boost_yen,
                    quantity = excluded.quantity",
                params![
                    detail.order_id,
                    position as i64,
                    item.booth_id,
                    item.name,
                    item.shop,
                    item.price_yen,
                    item.boost_yen,
                    item.quantity
                ],
            ))?;
            let id: i64 = sql(tx.query_row(
                "SELECT id FROM purchase_items WHERE order_id = ?1 AND booth_id = ?2 AND name = ?3",
                params![detail.order_id, item.booth_id, item.name],
                |row| row.get(0),
            ))?;
            kept.push((id, item.booth_id.clone()));
        }
        let stale: Vec<(i64, String)> = {
            let mut statement =
                sql(tx.prepare("SELECT id, booth_id FROM purchase_items WHERE order_id = ?1"))?;
            let rows =
                sql(statement.query_map([&detail.order_id], |row| Ok((row.get(0)?, row.get(1)?))))?;
            let all: Vec<(i64, String)> = sql(rows.collect())?;
            all.into_iter()
                .filter(|(id, _)| !kept.iter().any(|(kept_id, _)| kept_id == id))
                .collect()
        };
        for (old, booth_id) in stale {
            if let Some((new, _)) = kept.iter().find(|(_, kept_booth)| *kept_booth == booth_id) {
                sql(tx.execute(
                    "INSERT OR IGNORE INTO purchase_item_labels (item_id, label_id)
                     SELECT ?1, label_id FROM purchase_item_labels WHERE item_id = ?2",
                    params![new, old],
                ))?;
            }
            sql(tx.execute("DELETE FROM purchase_item_labels WHERE item_id = ?1", [old]))?;
            sql(tx.execute("DELETE FROM purchase_items WHERE id = ?1", [old]))?;
        }
    }
    sql(tx.commit())?;
    Ok(DetailApplied::default())
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CheckoutProduct {
    #[serde(default, alias = "booth_id")]
    pub booth_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub shop: String,
}

/// 内蔵ブラウザで本人が開いた購入完了ページの注文。日時と金額は、詳細を読むまで空のまま。
pub(crate) fn record_checkout(
    connection: &mut Connection,
    order_id: &str,
    products: &[CheckoutProduct],
) -> Result<bool, String> {
    record_checkout_for_account(connection, order_id, products, None)
}

pub(crate) fn record_checkout_for_account(
    connection: &mut Connection,
    order_id: &str,
    products: &[CheckoutProduct],
    account_id: Option<&str>,
) -> Result<bool, String> {
    if !is_order_id(order_id) {
        return Err("注文番号が正しくありません".into());
    }
    let products: Vec<&CheckoutProduct> = products
        .iter()
        .filter(|product| is_order_id(&product.booth_id) && !product.title.trim().is_empty())
        .collect();
    if products.is_empty() {
        return Ok(false);
    }
    let tx = sql(connection.transaction())?;
    if order_exists(&tx, order_id)? {
        return Ok(false);
    }
    let now = now_iso();
    sql(tx.execute(
        "INSERT INTO purchase_orders (order_id, list_title, source, recorded_at, updated_at, account_id)
         VALUES (?1, ?2, 'checkout', ?3, ?4, ?5)",
        params![order_id, products[0].title.trim(), jst_now(), now, account_id],
    ))?;
    for (position, product) in products.iter().enumerate() {
        sql(tx.execute(
            "INSERT OR IGNORE INTO purchase_items (order_id, position, booth_id, name, shop)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                order_id,
                position as i64,
                product.booth_id,
                product.title.trim(),
                product.shop.trim()
            ],
        ))?;
    }
    sql(tx.commit())?;
    Ok(true)
}

/// 詳細をまだ読んでいない注文。新しい順。
pub(crate) fn pending_detail_ids(connection: &Connection) -> Result<Vec<String>, String> {
    let mut statement = sql(connection.prepare(
        "SELECT order_id FROM purchase_orders WHERE detail_read_at IS NULL
         ORDER BY COALESCE(ordered_at, recorded_at) DESC, order_id DESC",
    ))?;
    let rows = sql(statement.query_map([], |row| row.get(0)))?;
    sql(rows.collect())
}

/// 指定した内蔵ブラウザ枠に紐付いた未詳細注文のみを返す（未割当 NULL 行は含めない）。
pub(crate) fn pending_detail_ids_for_account(
    connection: &Connection,
    account_id: &str,
) -> Result<Vec<String>, String> {
    let mut statement = sql(connection.prepare(
        "SELECT order_id FROM purchase_orders
         WHERE detail_read_at IS NULL AND account_id = ?1
         ORDER BY COALESCE(ordered_at, recorded_at) DESC, order_id DESC",
    ))?;
    let rows = sql(statement.query_map([account_id], |row| row.get(0)))?;
    sql(rows.collect())
}

pub(crate) fn purchased_product_account_id(
    connection: &Connection,
    booth_id: &str,
) -> Result<Option<String>, String> {
    let mut statement = sql(connection.prepare(
        "SELECT o.account_id
         FROM purchase_items i
         JOIN purchase_orders o ON o.order_id = i.order_id
         WHERE i.booth_id = ?1
           AND o.account_id IS NOT NULL
           AND (o.detail_read_at IS NOT NULL OR o.gift_override IS NOT NULL)
           AND COALESCE(o.gift_override, o.gift_detected) = 0
         ORDER BY COALESCE(o.ordered_at, o.recorded_at) DESC, o.order_id DESC
         LIMIT 1",
    ))?;
    let mut rows = sql(statement.query_map([booth_id], |row| row.get::<_, String>(0)))?;
    match rows.next() {
        Some(row) => Ok(Some(sql(row)?)),
        None => Ok(None),
    }
}

/// 拡張の購入履歴巡回で一覧に現れた注文を記録する（手動ページ閲覧と区別するため）。
pub(crate) fn record_extension_walk_orders(
    connection: &mut Connection,
    walk_id: &str,
    orders: &[ListOrder],
) -> Result<(), String> {
    let walk_id = walk_id.trim();
    if walk_id.is_empty() || walk_id.len() > 64 {
        return Ok(());
    }
    let tx = sql(connection.transaction())?;
    let now = now_iso();
    for order in orders {
        if !is_order_id(&order.order_id) {
            continue;
        }
        match order.state {
            OrderState::Confirmed => {
                sql(tx.execute(
                    "INSERT INTO extension_purchase_walk_orders (walk_id, order_id, seen_at)
                     VALUES (?1, ?2, ?3)
                     ON CONFLICT(walk_id, order_id) DO UPDATE SET seen_at = excluded.seen_at",
                    params![walk_id, order.order_id, now],
                ))?;
            }
            OrderState::Cancelled | OrderState::Pending => {
                sql(tx.execute(
                    "DELETE FROM extension_purchase_walk_orders WHERE order_id = ?1",
                    [&order.order_id],
                ))?;
            }
        }
    }
    sql(tx.commit())
}

pub(crate) fn record_extension_checkout_order(
    connection: &mut Connection,
    order_id: &str,
) -> Result<(), String> {
    if !is_order_id(order_id) {
        return Ok(());
    }
    sql(connection.execute(
        "INSERT INTO extension_purchase_walk_orders (walk_id, order_id, seen_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(walk_id, order_id) DO UPDATE SET seen_at = excluded.seen_at",
        params![EXT_CHECKOUT_WALK_ID, order_id, now_iso()],
    ))?;
    Ok(())
}

/// 拡張の購入履歴巡回の詳細キュー。
/// `walk_id` 指定時はその巡回の未詳細注文＋拡張チェックアウト注文を返し、
/// 未指定時は残っている全拡張巡回の未詳細注文＋拡張チェックアウト注文を返す（内蔵アカウントの注文は含めない）。
pub(crate) fn extension_pending_detail_ids(
    connection: &Connection,
    walk_id: Option<&str>,
) -> Result<Vec<String>, String> {
    let scoped = walk_id.map(str::trim).filter(|value| !value.is_empty());
    if let Some(id) = scoped {
        let mut statement = sql(connection.prepare(
            "SELECT DISTINCT o.order_id
             FROM purchase_orders o
             JOIN extension_purchase_walk_orders w ON w.order_id = o.order_id
             WHERE (w.walk_id = ?1 OR w.walk_id = ?2)
               AND o.detail_read_at IS NULL
             ORDER BY COALESCE(o.ordered_at, o.recorded_at) DESC, o.order_id DESC",
        ))?;
        let rows = sql(statement.query_map(params![id, EXT_CHECKOUT_WALK_ID], |row| row.get(0)))?;
        sql(rows.collect())
    } else {
        let mut statement = sql(connection.prepare(
            "SELECT DISTINCT o.order_id
             FROM purchase_orders o
             JOIN extension_purchase_walk_orders w ON w.order_id = o.order_id
             WHERE o.detail_read_at IS NULL
             ORDER BY COALESCE(o.ordered_at, o.recorded_at) DESC, o.order_id DESC",
        ))?;
        let rows = sql(statement.query_map([], |row| row.get(0)))?;
        sql(rows.collect())
    }
}

pub(crate) fn extension_has_unfinished_details(connection: &Connection) -> Result<bool, String> {
    sql(connection.query_row(
        "SELECT EXISTS(
            SELECT 1
            FROM extension_purchase_walk_orders w
            JOIN purchase_orders o ON o.order_id = w.order_id
            WHERE o.detail_read_at IS NULL
        )",
        [],
        |row| row.get(0),
    ))
}

/// 拡張の `/purchases/state` 用。未完了の詳細が残っている間は早期終了を抑止する（false を返す）。
pub(crate) fn extension_history_complete(connection: &Connection) -> Result<bool, String> {
    if extension_has_unfinished_details(connection)? {
        return Ok(false);
    }
    history_complete(connection)
}

pub(crate) fn finish_extension_walk(
    connection: &mut Connection,
    _walk_id: Option<&str>,
    list_complete: bool,
) -> Result<(), String> {
    let tx = sql(connection.transaction())?;
    sql(tx.execute(
        "DELETE FROM extension_purchase_walk_orders
         WHERE NOT EXISTS (
             SELECT 1 FROM purchase_orders o
             WHERE o.order_id = extension_purchase_walk_orders.order_id
               AND o.detail_read_at IS NULL
         )",
        [],
    ))?;
    if list_complete {
        set_setting(&tx, COMPLETE_KEY, "1")?;
    }
    set_setting(&tx, READ_AT_KEY, &now_iso())?;
    sql(tx.commit())
}

pub(crate) fn history_complete(connection: &Connection) -> Result<bool, String> {
    Ok(setting(connection, COMPLETE_KEY)?.as_deref() == Some("1"))
}

/// 購入履歴を一度でも読んだか（読み込みを終えた記録があるか、注文が 1 件でもあるか）。
pub(crate) fn history_read(connection: &Connection) -> Result<bool, String> {
    if setting(connection, READ_AT_KEY)?.is_some() {
        return Ok(true);
    }
    sql(
        connection.query_row("SELECT EXISTS(SELECT 1 FROM purchase_orders)", [], |row| {
            row.get(0)
        }),
    )
}

pub(crate) fn finish_walk(connection: &Connection, list_complete: bool) -> Result<(), String> {
    if list_complete {
        set_setting(connection, COMPLETE_KEY, "1")?;
    }
    set_setting(connection, READ_AT_KEY, &now_iso())
}

pub(crate) fn finish_walk_for_account(
    connection: &Connection,
    account_id: &str,
    list_complete: bool,
) -> Result<(), String> {
    crate::db::set_account_purchase_history_complete(connection, account_id, list_complete)?;
    set_setting(connection, READ_AT_KEY, &now_iso())
}

pub(crate) fn status(connection: &Connection, running: bool) -> Result<PurchaseStatus, String> {
    let complete = if crate::db::builtin_browser(connection).unwrap_or(false) {
        let default_id = crate::db::default_booth_account_id(connection)?;
        crate::db::account_purchase_history_complete(connection, &default_id)?
    } else {
        history_complete(connection)?
    };
    history::status(connection, complete, running)
}

// Keep legacy account badges on copied orders, independently of how a walk starts.
fn account_badges(connection: &Connection) -> HashMap<String, (String, String)> {
    let account_slots = crate::db::list_booth_accounts(connection).unwrap_or_default();
    if account_slots.len() > 1 {
        account_slots
            .into_iter()
            .map(|slot| {
                let name = slot.effective_name();
                (slot.id, (slot.color, name))
            })
            .collect()
    } else {
        HashMap::new()
    }
}

#[cfg(feature = "uno-host")]
pub(crate) fn extension_page(
    connection: &Connection,
    query: &PurchaseQuery,
    running: bool,
) -> Result<PurchasePage, String> {
    let status = history::status(connection, extension_history_complete(connection)?, running)?;
    history::page(connection, query, status, &account_badges(connection))
}

/// 購入履歴の 1 ページ。検索と絞り込みは全注文に対して行い、結果をページに分ける。
pub(crate) fn page(
    connection: &Connection,
    query: &PurchaseQuery,
    running: bool,
) -> Result<PurchasePage, String> {
    history::page(
        connection,
        query,
        status(connection, running)?,
        &account_badges(connection),
    )
}

pub(crate) fn summary(
    connection: &Connection,
    year: Option<i32>,
) -> Result<PurchaseSummary, String> {
    history::summary(connection, year, crate::received_gifts::running())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::purchase_walk::DetailItem;

    fn db() -> Connection {
        crate::db::open_memory().unwrap()
    }

    fn listed(id: &str, state: OrderState, at: &str) -> ListOrder {
        ListOrder {
            order_id: id.into(),
            state,
            ordered_at: Some(at.into()),
            title: format!("一覧の名前 {id}"),
        }
    }

    fn item(booth_id: &str, name: &str, price: Option<i64>, boost: Option<i64>) -> DetailItem {
        DetailItem {
            booth_id: booth_id.into(),
            name: name.into(),
            shop: "見本ショップ".into(),
            price_yen: price,
            boost_yen: boost,
            quantity: 1,
        }
    }

    fn detail(id: &str, at: &str, gift: bool, items: Vec<DetailItem>) -> OrderDetail {
        OrderDetail {
            order_id: id.into(),
            state: OrderState::Confirmed,
            ordered_at: Some(at.into()),
            total_yen: Some(items.iter().filter_map(|item| item.price_yen).sum()),
            gift,
            items,
        }
    }

    fn product(connection: &Connection, booth_id: &str, title: &str, generic: bool) {
        connection
            .execute(
                "INSERT INTO products (booth_id, title, imported_at, updated_at, is_generic) VALUES (?1, ?2, '2026-01-01', '2026-01-01', ?3)",
                params![booth_id, title, generic],
            )
            .unwrap();
    }

    fn link(connection: &Connection, booth_id: &str, avatar: &str) {
        connection
            .execute(
                "INSERT INTO product_avatars (product_id, avatar_id, source) VALUES (?1, ?2, 'manual')",
                params![booth_id, avatar],
            )
            .unwrap();
    }

    #[test]
    fn product_refs_cover_products_outside_the_purchase_history() {
        let connection = db();
        product(&connection, "9100", "無料の小物", false);
        product(&connection, "9101", "除外した小物", false);
        product(&connection, "9102", "未分類", false);
        connection
            .execute_batch(
                "UPDATE products SET category = 'world' WHERE booth_id = '9100';
                 UPDATE products SET category = 'outfit' WHERE booth_id = '9101';
                 INSERT INTO product_exclusions (booth_id, excluded_at) VALUES ('9101', '2026-01-01');",
            )
            .unwrap();
        let refs = product_refs(
            &connection,
            &["9100".into(), "9101".into(), "9102".into(), "9999".into()],
        )
        .unwrap();
        assert_eq!(refs["9100"].title, "無料の小物");
        assert_eq!(
            refs["9100"].link.as_ref().map(|link| link.kind),
            Some("world")
        );
        // 除外した商品とライブラリに無い商品は入らない。分類の決まっていない商品は行き先が無い。
        assert!(!refs.contains_key("9101") && !refs.contains_key("9999"));
        assert!(refs["9102"].link.is_none());
    }

    #[test]
    fn a_single_product_link_follows_the_library_link_rule() {
        let connection = db();
        product(&connection, "9200", "小物", false);
        product(&connection, "9201", "除外した衣装", false);
        product(&connection, "9202", "未分類", false);
        connection
            .execute_batch(
                "UPDATE products SET category = 'accessory' WHERE booth_id = '9200';
                 UPDATE products SET category = 'outfit' WHERE booth_id = '9201';
                 INSERT INTO product_exclusions (booth_id, excluded_at) VALUES ('9201', '2026-01-01');",
            )
            .unwrap();
        assert_eq!(
            product_library_link(&connection, "9200")
                .unwrap()
                .map(|link| link.kind),
            Some("asset")
        );
        // 除外した商品・分類の決まっていない商品・ライブラリに無い商品は行き先が無い。
        assert!(product_library_link(&connection, "9201").unwrap().is_none());
        assert!(product_library_link(&connection, "9202").unwrap().is_none());
        assert!(product_library_link(&connection, "9999").unwrap().is_none());
    }

    #[test]
    fn the_list_adds_confirmed_orders_and_drops_cancelled_ones() {
        let mut connection = db();
        let applied = apply_list_page(
            &mut connection,
            &[
                listed("1001", OrderState::Confirmed, "2026-11-02T09:30:20+09:00"),
                listed("1002", OrderState::Cancelled, "2026-11-01T09:30:20+09:00"),
                listed("1003", OrderState::Pending, "2026-10-01T09:30:20+09:00"),
            ],
        )
        .unwrap();
        assert_eq!(
            applied,
            ListApplied {
                added: 1,
                removed: 0,
                news: true
            }
        );
        let again = apply_list_page(
            &mut connection,
            &[listed(
                "1001",
                OrderState::Confirmed,
                "2026-11-02T09:30:21+09:00",
            )],
        )
        .unwrap();
        assert_eq!(again, ListApplied::default());
        assert_eq!(
            pending_detail_ids(&connection).unwrap(),
            vec!["1001".to_string()]
        );

        apply_detail(
            &mut connection,
            &detail(
                "1001",
                "2026-11-02T09:30:19+09:00",
                false,
                vec![item("2001", "見本の衣装 (フル)", Some(2000), Some(300))],
            ),
        )
        .unwrap();
        assert!(pending_detail_ids(&connection).unwrap().is_empty());
        // 一覧と詳細で秒がずれることがある。詳細の値を残す。
        apply_list_page(
            &mut connection,
            &[listed(
                "1001",
                OrderState::Confirmed,
                "2026-11-02T09:30:20+09:00",
            )],
        )
        .unwrap();
        let page = page(&connection, &PurchaseQuery::default(), false).unwrap();
        assert_eq!(
            page.orders[0].ordered_at.as_deref(),
            Some("2026-11-02T09:30:19+09:00")
        );
        assert_eq!(page.orders[0].items[0].amount_yen, Some(2300));

        let removed = apply_list_page(
            &mut connection,
            &[listed(
                "1001",
                OrderState::Cancelled,
                "2026-11-02T09:30:20+09:00",
            )],
        )
        .unwrap();
        assert_eq!(
            removed,
            ListApplied {
                added: 0,
                removed: 1,
                news: true
            }
        );
        assert_eq!(status(&connection, false).unwrap().orders, 0);
    }

    /// 読めずに飛ばした注文（詳細が未取得のまま）は次の読み込みでも新しい順で残り、
    /// ほかの注文の詳細を読む妨げにならない。途中で止まった読み直し（`force_full`）は
    /// 前回の「最後まで読んだ」印を消さない。
    #[test]
    fn skipped_details_stay_pending_and_partial_rewalks_keep_the_complete_mark() {
        let mut connection = db();
        apply_list_page(
            &mut connection,
            &[
                listed("1001", OrderState::Confirmed, "2026-11-01T10:00:00+09:00"),
                listed("1002", OrderState::Confirmed, "2026-11-02T10:00:00+09:00"),
                listed("1003", OrderState::Confirmed, "2026-11-03T10:00:00+09:00"),
            ],
        )
        .unwrap();
        assert_eq!(
            pending_detail_ids(&connection).unwrap(),
            vec!["1003".to_string(), "1002".to_string(), "1001".to_string()]
        );
        // 1003 is unreadable and skipped; the walk goes on to read the others.
        for (id, at) in [
            ("1002", "2026-11-02T10:00:00+09:00"),
            ("1001", "2026-11-01T10:00:00+09:00"),
        ] {
            apply_detail(
                &mut connection,
                &detail(
                    id,
                    at,
                    false,
                    vec![item("2001", "見本の衣装", Some(500), None)],
                ),
            )
            .unwrap();
        }
        assert_eq!(
            pending_detail_ids(&connection).unwrap(),
            vec!["1003".to_string()]
        );
        assert!(!history_complete(&connection).unwrap());
        finish_walk(&connection, true).unwrap();
        assert!(history_complete(&connection).unwrap());
        assert!(history_read(&connection).unwrap());
        // A forced re-walk that stopped before the last page does not erase the mark.
        finish_walk(&connection, false).unwrap();
        assert!(history_complete(&connection).unwrap());
        // The skipped order is still offered to the next walk.
        assert_eq!(
            pending_detail_ids(&connection).unwrap(),
            vec!["1003".to_string()]
        );
    }

    #[test]
    fn a_checkout_record_is_completed_by_its_detail_and_keeps_labels() {
        let mut connection = db();
        let products = vec![CheckoutProduct {
            booth_id: "2001".into(),
            title: "見本の衣装".into(),
            shop: "見本ショップ".into(),
        }];
        assert!(record_checkout(&mut connection, "1001", &products).unwrap());
        assert!(!record_checkout(&mut connection, "1001", &products).unwrap());
        assert!(record_checkout(&mut connection, "../1", &products).is_err());
        assert_eq!(
            pending_detail_ids(&connection).unwrap(),
            vec!["1001".to_string()]
        );
        let label = create_label(&connection, "お気に入り").unwrap();
        let item_id = page(&connection, &PurchaseQuery::default(), false)
            .unwrap()
            .orders[0]
            .items[0]
            .id;
        set_item_labels(&mut connection, item_id, &[label.id]).unwrap();

        apply_detail(
            &mut connection,
            &detail(
                "1001",
                "2026-11-02T09:30:19+09:00",
                false,
                vec![item("2001", "見本の衣装 (フルセット)", Some(2000), None)],
            ),
        )
        .unwrap();
        let view = page(&connection, &PurchaseQuery::default(), false).unwrap();
        let only = &view.orders[0];
        assert!(only.detail_read);
        assert_eq!(only.items.len(), 1);
        assert_eq!(only.items[0].name, "見本の衣装 (フルセット)");
        assert_eq!(only.items[0].label_ids, vec![label.id]);

        let mut cancelled = detail("1001", "2026-11-02T09:30:19+09:00", false, Vec::new());
        cancelled.state = OrderState::Cancelled;
        assert!(apply_detail(&mut connection, &cancelled).unwrap().removed);
        assert_eq!(labels(&connection).unwrap()[0].items, 0);
    }

    #[test]
    fn search_spans_every_page_and_filters_by_label_group_gift_and_year() {
        let mut connection = db();
        product(&connection, "3000", "プラム用の髪", false);
        link(&connection, "3000", "plum");
        let mut list = Vec::new();
        for index in 0..120 {
            let id = format!("{}", 5000 + index);
            let at = format!("2025-{:02}-01T10:00:00+09:00", 1 + index % 12);
            list.push(listed(&id, OrderState::Confirmed, &at));
        }
        apply_list_page(&mut connection, &list).unwrap();
        for index in 0..120 {
            let id = format!("{}", 5000 + index);
            let booth = if index == 7 { "3000" } else { "3001" };
            let name = if index == 7 {
                "プラム用の髪 (黒)"
            } else {
                "別の小物"
            };
            apply_detail(
                &mut connection,
                &detail(
                    &id,
                    &format!("2025-{:02}-01T10:00:00+09:00", 1 + index % 12),
                    index == 9,
                    vec![item(booth, name, Some(500), Some(0))],
                ),
            )
            .unwrap();
        }
        apply_detail(
            &mut connection,
            &detail(
                "9000",
                "2026-01-05T10:00:00+09:00",
                false,
                vec![item("3001", "別の小物", Some(100), None)],
            ),
        )
        .unwrap();

        let first = page(&connection, &PurchaseQuery::default(), false).unwrap();
        assert_eq!(first.total, 121);
        assert_eq!(first.orders.len(), 50);
        assert_eq!(first.orders[0].order_id, "9000");
        assert_eq!(first.years, vec![2026, 2025]);
        let last = page(
            &connection,
            &PurchaseQuery {
                offset: 100,
                ..Default::default()
            },
            false,
        )
        .unwrap();
        assert_eq!(last.orders.len(), 21);

        // Existing clients omit pendingOnly. The narrower query still applies before
        // the page boundary and clamps a stale offset after the last item is read.
        let legacy: PurchaseQuery = serde_json::from_str("{}").unwrap();
        assert!(!legacy.pending_only);
        let last_id = &last.orders.last().unwrap().order_id;
        connection
            .execute(
                "UPDATE purchase_orders SET detail_read_at = NULL WHERE order_id = ?1",
                [last_id],
            )
            .unwrap();
        let pending: PurchaseQuery =
            serde_json::from_str(r#"{"pendingOnly":true,"offset":100}"#).unwrap();
        let pending = page(&connection, &pending, false).unwrap();
        assert_eq!((pending.total, pending.offset), (1, 0));
        assert_eq!(&pending.orders[0].order_id, last_id);
        assert_eq!(page(&connection, &legacy, false).unwrap().total, 121);

        let hair = page(
            &connection,
            &PurchaseQuery {
                query: "ﾌﾟﾗﾑ 黒".into(),
                ..Default::default()
            },
            false,
        )
        .unwrap();
        assert_eq!(hair.total, 1);
        assert_eq!(hair.orders[0].items[0].variation.as_deref(), Some("黒"));
        // A color of a single-avatar product still belongs to that avatar.
        assert_eq!(hair.orders[0].items[0].groups[0].key, "avatar:plum");
        let by_group = page(
            &connection,
            &PurchaseQuery {
                group: Some("avatar:plum".into()),
                ..Default::default()
            },
            false,
        )
        .unwrap();
        assert_eq!(by_group.total, 1);
        let gifts = page(
            &connection,
            &PurchaseQuery {
                gift: Some(true),
                ..Default::default()
            },
            false,
        )
        .unwrap();
        assert_eq!(gifts.total, 1);
        for term in ["ギフト", "贈ったギフト", "ギフト（贈った）"] {
            let by_word = page(
                &connection,
                &PurchaseQuery {
                    query: term.into(),
                    ..Default::default()
                },
                false,
            )
            .unwrap();
            assert_eq!(by_word.total, 1);
        }
        let in_2026 = page(
            &connection,
            &PurchaseQuery {
                year: Some(2026),
                ..Default::default()
            },
            false,
        )
        .unwrap();
        assert_eq!(in_2026.total, 1);

        let label = create_label(&connection, "あとで使う").unwrap();
        let target = last.orders[3].items[0].id;
        set_item_labels(&mut connection, target, &[label.id]).unwrap();
        let labelled = page(
            &connection,
            &PurchaseQuery {
                label_id: Some(label.id),
                ..Default::default()
            },
            false,
        )
        .unwrap();
        assert_eq!(labelled.total, 1);
        let by_label_name = page(
            &connection,
            &PurchaseQuery {
                query: "あとで".into(),
                ..Default::default()
            },
            false,
        )
        .unwrap();
        assert_eq!(by_label_name.total, 1);
    }

    #[test]
    fn totals_do_not_assign_unresolved_editions_to_compatible_avatars() {
        let mut connection = db();
        product(&connection, "4000", "プラム本体", false);
        connection
            .execute(
                "INSERT INTO avatar_sources (booth_id, avatar_id) VALUES ('4000', 'plum')",
                [],
            )
            .unwrap();
        product(&connection, "4001", "二人対応の衣装", false);
        link(&connection, "4001", "plum");
        link(&connection, "4001", "lime");
        product(&connection, "4002", "汎用の小物", true);
        for (id, at, gift, items) in [
            (
                "1001",
                "2025-03-01T10:00:00+09:00",
                false,
                vec![item("4000", "プラム本体", Some(5000), Some(0))],
            ),
            (
                "1002",
                "2026-03-01T10:00:00+09:00",
                false,
                vec![
                    item("4001", "二人対応の衣装", Some(2000), Some(500)),
                    item("4002", "汎用の小物", Some(300), None),
                ],
            ),
            (
                "1003",
                "2026-04-01T10:00:00+09:00",
                true,
                vec![item("4001", "二人対応の衣装", Some(2000), None)],
            ),
            (
                "1004",
                "2026-05-01T10:00:00+09:00",
                false,
                vec![item("4999", "グッズ", None, None)],
            ),
        ] {
            apply_detail(&mut connection, &detail(id, at, gift, items)).unwrap();
        }
        let all = summary(&connection, None).unwrap();
        assert_eq!(all.orders, 4);
        assert_eq!(all.items, 5);
        assert_eq!(all.total_yen, 5000 + 2500 + 300 + 2000);
        assert_eq!(all.unknown_amount_items, 1);
        assert_eq!((all.gift_items, all.gift_yen), (1, 2000));
        assert_eq!(all.gift_unknown_amount_items, 0);
        let get = |key: &str| {
            all.groups
                .iter()
                .find(|group| group.key == key)
                .unwrap()
                .clone()
        };
        let plum = get("avatar:plum");
        assert_eq!((plum.items, plum.body_items, plum.amount_yen), (1, 1, 5000));
        assert_eq!(get("unset").amount_yen, 2500);
        assert!(!all.groups.iter().any(|g| g.key == "avatar:lime"));
        assert_eq!(get("generic").amount_yen, 300);
        let unclassified = get("unclassified");
        assert_eq!(
            (unclassified.items, unclassified.unknown_amount_items),
            (1, 1)
        );
        assert_eq!(all.groups.last().unwrap().kind, "unclassified");

        let this_year = summary(&connection, Some(2026)).unwrap();
        assert_eq!(this_year.orders, 3);
        assert!(this_year.groups.iter().all(|group| group.body_items == 0));
        assert_eq!(this_year.years, vec![2026, 2025]);

        set_gift_override(&connection, "1003", Some(false)).unwrap();
        assert_eq!(summary(&connection, None).unwrap().gift_items, 0);
        set_gift_override(&connection, "1003", None).unwrap();
        assert_eq!(summary(&connection, None).unwrap().gift_items, 1);
        set_gift_override(&connection, "1004", Some(true)).unwrap();
        let gifts = summary(&connection, None).unwrap();
        assert_eq!(gifts.gift_unknown_amount_items, 1);
        assert_eq!((gifts.gift_items, gifts.gift_yen), (2, 2000));
        assert_eq!(gifts.unknown_amount_items, 1);
        assert!(set_gift_override(&connection, "9999", Some(true)).is_err());
    }

    #[test]
    fn received_gifts_count_at_the_current_price_beside_purchases() {
        let mut c = db();
        for (id, title) in [
            ("7001", "もらった衣装"),
            ("7002", "価格未取得の衣装"),
            ("7003", "自分でも買った衣装"),
        ] {
            product(&c, id, title, false);
            c.execute(
                "UPDATE products SET category = 'outfit', received_gift = 1 WHERE booth_id = ?1",
                [id],
            )
            .unwrap();
            link(&c, id, "lime");
        }
        c.execute(
            "INSERT INTO product_prices (booth_id, outcome, variations_json, checked_at) VALUES ('7001', 'ok', ?1, 't')",
            [r#"[{"name":"","priceYen":1200}]"#],
        )
        .unwrap();
        apply_detail(
            &mut c,
            &detail(
                "1001",
                "2026-01-01T00:00:00+09:00",
                false,
                vec![item("7003", "自分でも買った衣装", Some(900), None)],
            ),
        )
        .unwrap();

        let all = summary(&c, None).unwrap();
        assert!(all.received_included);
        assert_eq!(
            (
                all.received_items,
                all.received_yen,
                all.received_unchecked_items
            ),
            (2, 1200, 1)
        );
        assert_eq!(all.total_yen, 900);
        let lime = all.groups.iter().find(|g| g.key == "avatar:lime").unwrap();
        assert_eq!((lime.items, lime.amount_yen), (1, 900));
        assert_eq!(lime.received_unchecked_items, 1);
        assert_eq!(
            (
                lime.received_items,
                lime.received_yen,
                lime.received_unknown_items
            ),
            (2, 1200, 1)
        );

        let year = summary(&c, Some(2026)).unwrap();
        assert!(!year.received_included);
        assert_eq!(year.received_items, 0);
        assert_eq!(year.groups.iter().map(|g| g.received_items).sum::<u32>(), 0);
    }

    #[test]
    fn title_only_purchases_use_a_single_known_edition_and_worlds_have_their_own_group() {
        let mut c = db();
        for (id, title, category) in [
            ("6001", "専用の衣装", "outfit"),
            ("6002", "二人対応の衣装", "outfit"),
            ("6003", "見本ワールド", "world"),
            ("6004", "ライム本体", "avatar"),
            ("6005", "対応に未解決名がある髪", "hair"),
            (
                "6006",
                "【17アバター対応】ミルキーチル (フルセット)",
                "outfit",
            ),
            (
                "6007",
                "【14アバター対応】アイテクスチャ (ショコラ -Chocolat-)",
                "texture",
            ),
            ("6008", "22アバター対応 衣装 (ライム・プラム対応)", "outfit"),
        ] {
            product(&c, id, title, false);
            c.execute(
                "UPDATE products SET category=?2 WHERE booth_id=?1",
                params![id, category],
            )
            .unwrap();
            if id != "6003" {
                link(&c, id, "lime");
            }
        }
        link(&c, "6002", "plum");
        link(&c, "6006", "plum");
        link(&c, "6007", "chocolat");
        link(&c, "6008", "plum");
        c.execute(
            "UPDATE products SET unresolved_names_json='[\"見本ちゃん\"]' WHERE booth_id='6005'",
            [],
        )
        .unwrap();
        let items = [
            ("6001", "専用の衣装", 100),
            ("6002", "二人対応の衣装", 200),
            ("6002", "二人対応の衣装 （プラム版）", 300),
            ("6003", "見本ワールド", 400),
            ("6004", "ライム本体", 500),
            ("6005", "対応に未解決名がある髪", 600),
            ("6006", "【17アバター対応】ミルキーチル (フルセット)", 700),
            (
                "6007",
                "【14アバター対応】アイテクスチャ (ショコラ -Chocolat-)",
                800,
            ),
            ("6008", "22アバター対応 衣装 (ライム・プラム対応)", 900),
        ]
        .into_iter()
        .map(|(id, name, price)| item(id, name, Some(price), None))
        .collect();
        apply_detail(
            &mut c,
            &detail("1001", "2026-01-01T00:00:00+09:00", false, items),
        )
        .unwrap();

        let totals = summary(&c, None).unwrap();
        let group = |key| totals.groups.iter().find(|g| g.key == key).unwrap();
        assert_eq!(
            (
                group("avatar:lime").items,
                group("avatar:lime").body_items,
                group("avatar:lime").amount_yen
            ),
            (2, 1, 600)
        );
        assert_eq!(group("avatar:plum").amount_yen, 300);
        assert_eq!(group("avatar:chocolat").amount_yen, 800);
        assert_eq!(group("multiple").amount_yen, 1600);
        assert_eq!(group("unset").amount_yen, 800);
        assert_eq!(group("world").amount_yen, 400);
        assert_eq!(
            totals.groups.iter().map(|g| g.amount_yen).sum::<i64>(),
            totals.total_yen
        );
        let worlds = page(
            &c,
            &PurchaseQuery {
                group: Some("world".into()),
                ..Default::default()
            },
            false,
        )
        .unwrap();
        assert_eq!(worlds.total, 1);
        assert!(
            worlds
                .groups
                .iter()
                .any(|g| g.key == "world" && g.items == 1)
        );

        let catalog = crate::purchased_editions::Catalog::load(&c).unwrap();
        assert_eq!(catalog.scope("6001").avatar_ids, ["lime"]);
        assert_eq!(catalog.scope("6005").mode, "unknown");
        crate::purchased_editions::save(&c, "6001", &crate::purchased_editions::Choice::unknown())
            .unwrap();
        let updated = summary(&c, None).unwrap();
        assert_eq!(
            updated
                .groups
                .iter()
                .find(|g| g.key == "unset")
                .unwrap()
                .amount_yen,
            900
        );
    }

    #[test]
    fn one_package_for_every_avatar_counts_once_and_per_avatar_files_do_not() {
        let mut c = db();
        for (id, title, other) in [
            ("7001", "ふたり対応の髪", "plum"),
            ("7002", "ふたり対応の衣装", "plum"),
            ("7003", "ふたり対応の目", "chocolat"),
        ] {
            product(&c, id, title, false);
            link(&c, id, "lime");
            link(&c, id, other);
        }
        c.execute_batch(
            "INSERT INTO product_files(booth_id,variation,filename) VALUES
                ('7001','','Calm_Hair.zip'),
                ('7002','','Outfit_Lime.zip'),('7002','','Outfit_Plum.zip'),
                ('7003','','Eye_Lime.zip'),('7003','','Eye_Chocolate.zip');",
        )
        .unwrap();
        let items = [
            ("7001", "ふたり対応の髪", 100),
            ("7002", "ふたり対応の衣装", 200),
            ("7003", "ふたり対応の目 (chocolate)", 400),
        ]
        .into_iter()
        .map(|(id, name, price)| item(id, name, Some(price), None))
        .collect();
        apply_detail(
            &mut c,
            &detail("1001", "2026-01-01T00:00:00+09:00", false, items),
        )
        .unwrap();
        let totals = summary(&c, None).unwrap();
        let amount = |key| {
            totals
                .groups
                .iter()
                .find(|g| g.key == key)
                .map(|g| g.amount_yen)
        };
        // One shared package covers every compatible avatar.
        assert_eq!(amount("multiple"), Some(100));
        // Files split by avatar and an unknown spelling leave the edition to the user.
        assert_eq!(amount("unset"), Some(200 + 400));
        assert_eq!(amount("avatar:chocolat"), None);
    }

    #[test]
    fn individual_orders_and_full_sets_have_disjoint_nonduplicating_spend_groups() {
        let mut c = db();
        product(&c, "6001", "衣装A", false);
        for id in ["lime", "plum", "manuka"] {
            link(&c, "6001", id);
        }
        for (id, variant, price) in [
            ("1001", "Lime", 1500),
            ("1002", "Plum", 1600),
            ("1003", "フルセット", 5000),
            ("1004", "黒", 100),
        ] {
            apply_detail(
                &mut c,
                &detail(
                    id,
                    "2026-01-01T00:00:00+09:00",
                    false,
                    vec![item(
                        "6001",
                        &format!("衣装A ({variant})"),
                        Some(price),
                        Some(0),
                    )],
                ),
            )
            .unwrap();
        }
        let summary = summary(&c, None).unwrap();
        assert_eq!(summary.total_yen, 8200);
        assert_eq!(
            summary.groups.iter().map(|g| g.amount_yen).sum::<i64>(),
            8200
        );
        for (key, expected) in [
            ("avatar:lime", 1500),
            ("avatar:plum", 1600),
            ("multiple", 5000),
            ("unset", 100),
        ] {
            assert_eq!(
                summary
                    .groups
                    .iter()
                    .find(|g| g.key == key)
                    .unwrap()
                    .amount_yen,
                expected
            );
        }
        assert!(!summary.groups.iter().any(|g| g.key == "avatar:manuka"));
        let lime = page(
            &c,
            &PurchaseQuery {
                group: Some("avatar:lime".into()),
                ..Default::default()
            },
            false,
        )
        .unwrap();
        assert_eq!(lime.total, 1);
        assert_eq!(lime.orders[0].items[0].variation.as_deref(), Some("Lime"));
    }

    #[test]
    fn items_in_the_library_open_their_asset_world_or_avatar() {
        let mut connection = db();
        for (id, category) in [
            ("5001", Some("outfit")),
            ("5002", Some("world")),
            ("5003", Some("avatar")),
            ("5004", Some("hair")),
            ("5005", None),
        ] {
            product(&connection, id, "見本", false);
            connection
                .execute(
                    "UPDATE products SET category = ?2 WHERE booth_id = ?1",
                    params![id, category],
                )
                .unwrap();
        }
        connection
            .execute_batch(
                "INSERT INTO avatar_sources (booth_id, avatar_id) VALUES ('5003', 'plum');
                 INSERT INTO product_exclusions (booth_id, excluded_at) VALUES ('5004', 't');",
            )
            .unwrap();
        let items = ["5001", "5002", "5003", "5004", "5005", "5006"]
            .iter()
            .map(|id| item(id, &format!("見本 {id}"), Some(100), None))
            .collect();
        apply_detail(
            &mut connection,
            &detail("1001", "2026-01-01T10:00:00+09:00", false, items),
        )
        .unwrap();
        let view = page(&connection, &PurchaseQuery::default(), false).unwrap();
        let links: Vec<Option<(&str, Option<&str>)>> = view.orders[0]
            .items
            .iter()
            .map(|item| {
                item.library_link
                    .as_ref()
                    .map(|link| (link.kind, link.avatar_id.as_deref()))
            })
            .collect();
        assert_eq!(
            links,
            vec![
                Some(("asset", None)),
                Some(("world", None)),
                Some(("avatar", Some("plum"))),
                None,
                None,
                None,
            ]
        );
    }

    #[test]
    fn labels_are_named_once_and_checked() {
        let mut connection = db();
        let label = create_label(&connection, "  あとで   使う ").unwrap();
        assert_eq!(label.name, "あとで 使う");
        assert!(
            create_label(&connection, "あとで 使う")
                .unwrap_err()
                .contains("同じ名前")
        );
        assert!(create_label(&connection, "").is_err());
        assert!(create_label(&connection, GIFT_LABEL).is_err());
        assert!(create_label(&connection, LEGACY_GIFT_LABEL).is_err());
        assert!(create_label(&connection, &"あ".repeat(31)).is_err());
        let other = create_label(&connection, "別").unwrap();
        assert!(rename_label(&connection, other.id, "あとで 使う").is_err());
        rename_label(&connection, other.id, "使った").unwrap();
        assert!(set_item_labels(&mut connection, 999, &[label.id]).is_err());
        delete_label(&mut connection, other.id).unwrap();
        assert!(delete_label(&mut connection, other.id).is_err());
        assert_eq!(labels(&connection).unwrap().len(), 1);
    }
}
