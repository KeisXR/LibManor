//! Read cached gift prices without fetching product pages or starting a job.
use crate::normalize::nfkc;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub const OUTCOME_OK: &str = "ok";

fn sql<T>(result: rusqlite::Result<T>) -> Result<T, String> {
    result.map_err(|err| err.to_string())
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VariationPrice {
    pub name: String,
    pub price_yen: i64,
}

fn key(name: &str) -> String {
    nfkc(name)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// もらったバリエーションの今の価格。名前が合うものを足し、合わなければ価格が 1 つに決まるときだけ返す。
pub fn current_price(prices: &[VariationPrice], owned: &[String]) -> Option<i64> {
    let owned: HashSet<String> = owned
        .iter()
        .map(|name| key(name))
        .filter(|name| !name.is_empty())
        .collect();
    let matched: Vec<i64> = prices
        .iter()
        .filter(|row| !row.name.is_empty() && owned.contains(&key(&row.name)))
        .map(|row| row.price_yen)
        .collect();
    if !matched.is_empty() {
        return Some(matched.iter().sum());
    }
    let first = prices.first()?.price_yen;
    prices
        .iter()
        .all(|row| row.price_yen == first)
        .then_some(first)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GiftPrice {
    /// まだ価格を確かめていない。
    Unchecked,
    Known(i64),
    /// 確かめたが決まらない（年齢制限、公開終了、バリエーションを決められない）。
    Unknown,
}

#[derive(Clone, Debug)]
pub struct ReceivedGift {
    pub booth_id: String,
    pub price: GiftPrice,
}

/// ライブラリのギフトから読んだ商品と、その今の価格。
pub fn load(connection: &Connection) -> Result<Vec<ReceivedGift>, String> {
    let mut owned: HashMap<String, Vec<String>> = HashMap::new();
    {
        let mut statement = sql(connection.prepare(
            "SELECT v.booth_id, v.name FROM product_variations v
             JOIN products p ON p.booth_id = v.booth_id
             WHERE p.received_gift = 1 AND v.owned = 1",
        ))?;
        let rows = sql(statement.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        }))?;
        for row in rows {
            let (id, name) = sql(row)?;
            owned.entry(id).or_default().push(name);
        }
    }
    let mut statement = sql(connection.prepare(
        "SELECT p.booth_id, pp.outcome, pp.variations_json
         FROM products p LEFT JOIN product_prices pp ON pp.booth_id = p.booth_id
         WHERE p.received_gift = 1
         ORDER BY p.booth_id",
    ))?;
    let rows = sql(statement.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<String>>(2)?,
        ))
    }))?;
    let mut gifts = Vec::new();
    for row in rows {
        let (booth_id, outcome, json) = sql(row)?;
        let price = match outcome.as_deref() {
            None => GiftPrice::Unchecked,
            Some(OUTCOME_OK) => {
                let prices: Vec<VariationPrice> = json
                    .and_then(|json| serde_json::from_str(&json).ok())
                    .unwrap_or_default();
                let names = owned.get(&booth_id).map(Vec::as_slice).unwrap_or_default();
                current_price(&prices, names)
                    .map(GiftPrice::Known)
                    .unwrap_or(GiftPrice::Unknown)
            }
            Some(_) => GiftPrice::Unknown,
        };
        gifts.push(ReceivedGift { booth_id, price });
    }
    Ok(gifts)
}
