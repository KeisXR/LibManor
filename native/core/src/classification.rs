//! Manual review-only overrides. The snapshot stays immutable, so restoring also
//! restores both the original genre and its original manual flag.
use super::{Sql, catalog::Item, set_setting, setting};
use rusqlite::{Connection, TransactionBehavior};
use std::collections::{HashMap, HashSet};

const KEY: &str = "uno.review.genres.v1";

fn read(db: &Connection) -> Result<HashMap<String, String>, String> {
    let text = setting(db, KEY)?.unwrap_or_else(|| "{}".into());
    serde_json::from_str(&text).map_err(|_| "確認用の分類を読み込めません。".into())
}

pub fn apply(
    db: &mut Connection,
    items: &mut [Item],
    worlds: &HashSet<String>,
    change: Option<(&[String], Option<&str>)>,
) -> Result<(), String> {
    let overrides = if let Some((ids, genre)) = change {
        let first = ids.first().ok_or("商品を1件以上選んでください。")?;
        let is_world = worlds.contains(first);
        let available: HashSet<_> = items
            .iter()
            .filter(|item| worlds.contains(&item.id) == is_world)
            .map(|item| item.id.as_str())
            .collect();
        if !ids.iter().all(|id| available.contains(id.as_str())) {
            return Err("同じ一覧の商品を選び直してください。".into());
        }
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .sql()?;
        let mut overrides = read(&tx)?;
        if let Some(label) = genre {
            let choices = if is_world {
                crate::genre::WORLD_GENRES
            } else {
                crate::genre::ASSET_GENRES
            };
            if !choices.iter().any(|(_, name)| *name == label) {
                return Err("移動先のジャンルを確認してください。".into());
            }
            for id in ids {
                overrides.insert(id.clone(), label.into());
            }
        } else {
            for id in ids {
                overrides.remove(id);
            }
        }
        let json =
            serde_json::to_string(&overrides).map_err(|_| "確認用の分類を保存できません。")?;
        set_setting(&tx, KEY, &json)?;
        tx.commit().sql()?;
        overrides
    } else {
        read(db)?
    };
    for item in items {
        if let Some(label) = overrides.get(&item.id) {
            item.genre.clone_from(label);
            item.state.manual = true;
        }
    }
    Ok(())
}
