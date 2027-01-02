//! Read-only summaries. Never project order numbers, amounts, accounts, free-form
//! order titles, log notes, file lists, or the serialized classification snapshots.
use super::projection::has_table;
use rusqlite::{Connection, Row};
use serde::{Deserialize, Serialize};

const LIMIT: u16 = 200;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    title: String,
    detail: String,
    date: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    product_id: Option<String>,
}

pub fn samples() -> (Vec<Record>, Vec<Record>) {
    let make = |id: &str, title: &str, detail: &str, date: &str| Record {
        title: title.into(),
        detail: detail.into(),
        date: date.into(),
        product_id: Some(id.into()),
    };
    (
        vec![
            make(
                "sample-01",
                "星灯りのワンピース",
                "購入済み",
                "2026-12-23 20:15:00",
            ),
            make(
                "world-02",
                "窓辺のソファとサイドテーブル",
                "購入済み",
                "2026-12-19 12:42:00",
            ),
            make(
                "sample-07",
                "ふわりショートボブ",
                "贈ったギフト",
                "2026-12-14 19:32:00",
            ),
            make(
                "sample-03",
                "風待ちパーカー",
                "詳細未取得 · 記録日時",
                "2026-12-10 21:30:00",
            ),
        ],
        vec![
            make(
                "sample-02",
                "夏色セーラーワンピース",
                "アセット更新 · ファイル変更",
                "2026-12-24 19:45:00",
            ),
            make(
                "sample-01",
                "星灯りのワンピース",
                "分類 · BOOTH 取り込み · 未分類 → 衣装",
                "2026-12-23 20:20:00",
            ),
            make(
                "world-03",
                "夕空のスカイボックス",
                "アセット更新 · 説明の変更あり",
                "2026-12-21 16:15:00",
            ),
            make(
                "sample-07",
                "ふわりショートボブ",
                "分類 · 再分類 · その他 → 髪型",
                "2026-12-15 12:30:00",
            ),
        ],
    )
}

// The first three columns of every query are the product name, an optional
// library link and a date already converted from RFC3339 to Japanese time.
fn record(row: &Row<'_>, detail: String) -> rusqlite::Result<Record> {
    let name = row.get::<_, Option<String>>(0)?.unwrap_or_default();
    let title = name.trim();
    let title = if title.is_empty()
        || title.contains(['\\', '@'])
        || title.contains("://")
        || title.starts_with('/')
        || title.to_ascii_lowercase().contains("www.")
    {
        "商品情報なし".into()
    } else {
        title.chars().take(200).collect()
    };
    let product_id = row
        .get::<_, Option<String>>(1)?
        .filter(|id| (1..=12).contains(&id.len()) && id.bytes().all(|n| n.is_ascii_digit()));
    Ok(Record {
        title,
        detail,
        date: row.get::<_, Option<String>>(2)?.unwrap_or_default(),
        product_id,
    })
}

pub fn purchases(db: &Connection) -> rusqlite::Result<Vec<Record>> {
    if !has_table(db, "purchase_orders")? || !has_table(db, "purchase_items")? {
        return Ok(vec![]);
    }
    // The public item title is the only text displayed. An order without item
    // details still has its own row, without copying the original list caption.
    let mut stmt = db.prepare(
        "SELECT COALESCE(NULLIF(p.title,''),i.name),
                CASE WHEN p.category <> 'avatar' THEN p.booth_id END,
                datetime(COALESCE(o.ordered_at,o.recorded_at),'+9 hours') AS date,
                COALESCE(o.gift_override,o.gift_detected,0), o.detail_read_at IS NULL, o.ordered_at IS NULL
         FROM purchase_orders o LEFT JOIN purchase_items i ON i.order_id=o.order_id
         LEFT JOIN products p ON p.booth_id=i.booth_id
         WHERE NOT EXISTS(SELECT 1 FROM product_exclusions x WHERE x.booth_id=i.booth_id)
         ORDER BY date DESC,o.rowid DESC,i.position,i.id LIMIT ?1"
    )?;
    stmt.query_map([LIMIT], |row| {
        let mut detail = if row.get::<_, bool>(3)? {
            String::from("贈ったギフト")
        } else if row.get::<_, bool>(4)? {
            String::from("詳細未取得")
        } else {
            String::from("購入済み")
        };
        if row.get::<_, bool>(5)? {
            detail.push_str(" · 記録日時");
        }
        record(row, detail)
    })?
    .collect()
}

fn category(value: &str) -> &'static str {
    match value {
        "avatar" => "アバター",
        "outfit" => "衣装",
        "hair" => "髪型",
        "accessory" => "アクセサリ",
        "texture" => "テクスチャ",
        "gimmick" => "ギミック",
        "world" => "ワールド",
        "other" => "その他",
        _ => "未分類",
    }
}

pub fn logs(db: &Connection) -> rusqlite::Result<Vec<Record>> {
    let mut records = Vec::new();
    if has_table(db, "classification_runs")? && has_table(db, "classification_entries")? {
        let mut stmt = db.prepare(
            "SELECT p.title, CASE WHEN coalesce(p.category,'') <> 'avatar' THEN p.booth_id END,
                    datetime(r.started_at,'+9 hours') AS date, r.kind,
                    COALESCE(e.before_category,''),COALESCE(e.after_category,''),e.undone
             FROM classification_entries e JOIN classification_runs r ON r.id=e.run_id
             JOIN products p ON p.booth_id=e.booth_id
             WHERE NOT EXISTS(SELECT 1 FROM product_exclusions x WHERE x.booth_id=e.booth_id)
             ORDER BY date DESC,e.id DESC LIMIT ?1",
        )?;
        for entry in stmt.query_map([LIMIT], |row| {
            let action = match row.get::<_, String>(3)?.as_str() {
                "import" => "BOOTH 取り込み",
                "reclassify" => "再分類",
                "catalog" => "対応表の再適用",
                "edit" => "手動編集後の再判定",
                "startup" => "起動時の整理",
                "booth_detail" => "商品情報の更新",
                "undo" => "元に戻す",
                _ => "分類の変更",
            };
            let before = category(&row.get::<_, String>(4)?);
            let after = category(&row.get::<_, String>(5)?);
            let mut detail = format!("分類 · {action}");
            if before != after {
                detail.push_str(&format!(" · {before} → {after}"));
            }
            if row.get::<_, bool>(6)? {
                detail.push_str(" · 取り消し済み");
            }
            record(row, detail)
        })? {
            records.push(entry?);
        }
    }
    if has_table(db, "asset_watch_history")? {
        let mut stmt = db.prepare(
            "SELECT p.title, CASE WHEN p.category <> 'avatar' THEN p.booth_id END,
                    datetime(h.detected_at,'+9 hours') AS date,h.description_changed
             FROM asset_watch_history h JOIN products p ON p.booth_id=h.booth_id
             WHERE NOT EXISTS(SELECT 1 FROM product_exclusions x WHERE x.booth_id=h.booth_id)
             ORDER BY date DESC,h.id DESC LIMIT ?1",
        )?;
        for entry in stmt.query_map([LIMIT], |row| {
            let detail = if row.get::<_, bool>(3)? {
                "アセット更新 · 説明の変更あり"
            } else {
                "アセット更新 · ファイル変更"
            };
            record(row, detail.into())
        })? {
            records.push(entry?);
        }
    }
    records.sort_by(|a, b| b.date.cmp(&a.date));
    records.truncate(usize::from(LIMIT));
    Ok(records)
}
