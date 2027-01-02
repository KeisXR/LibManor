//! Confirm destructive dictionary edits against the same library revision as the preview.
//! Re-check under the write lock. The screen never supplies the rows to move.
use super::*;
use serde_json::{Value, json};

const CHANGED: &str = "対応表またはライブラリが変更されました。内容を確認し直してください。";

// Both endpoints are required. An empty ID means no body, so a missing field can
// never silently remove a membership. The caller never supplies avatar metadata.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BodyMembership {
    avatar_id: String,
    from: String,
    to: String,
    #[serde(default)]
    confirmed: bool,
}

pub(crate) fn change_body_membership(
    db: &mut Connection,
    change: BodyMembership,
) -> Result<Knowledge, String> {
    if change.from == change.to || change.to.trim() != change.to {
        return Err("移動先の共通素体を確認してください。".into());
    }
    if !change.from.is_empty() && !change.to.is_empty() && !change.confirmed {
        return Err("別の共通素体から移動することを確認してください。".into());
    }
    let mut run = ClassificationRun::new(KIND_EDIT, CLASSIFIER_CATALOG);
    observe_all(db, &mut run, |db| {
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .sql()?;
        let to = normalize_base(&tx, Some(&change.to))?;
        // Undo uses the same guarded update, preserving any later alias and note edits.
        let updated = tx
            .execute(
                "UPDATE avatars SET base_body = ?1 WHERE id = ?2 AND COALESCE(base_body, '') = ?3",
                params![to, change.avatar_id, change.from],
            )
            .sql()?;
        if updated != 1 {
            return Err(CHANGED.into());
        }
        reresolve_products_in(&tx)?;
        let latest = knowledge(&tx)?;
        tx.commit().sql()?;
        Ok(latest)
    })
}

pub(crate) fn avatar_review(
    db: &Connection,
    id: &str,
    into: Option<&str>,
) -> Result<Value, String> {
    let source = avatar_by_id(db, id)?.ok_or("アバターが見つかりません。")?;
    if source.is_builtin {
        return Err("初期データのアバターは削除・統合できません。別名を編集してください。".into());
    }
    if into == Some(id) {
        return Err("同じアバターには統合できません。".into());
    }
    let target = into
        .map(|dest| avatar_by_id(db, dest)?.ok_or_else(|| "統合先が見つかりません。".to_string()))
        .transpose()?;
    // A manual body is released through the owned-body workflow. Removing its link
    // here would leave a locked product with no way to undo its registration.
    let (products, pinned, bodies): (u32, u32, u32) = db
        .query_row(
            "SELECT count(*), count(*) FILTER (WHERE p.links_locked=1),
                    count(*) FILTER (WHERE p.links_locked=1 AND p.category='avatar')
             FROM product_avatars l JOIN products p ON p.booth_id=l.product_id
             WHERE l.avatar_id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .sql()?;
    if bodies > 0 {
        return Err("本体登録を固定中です。アバター詳細の「本体登録の取消・固定解除」で登録を見直してください。".into());
    }
    let projects: u32 = db
        .query_row(
            "SELECT count(*) FROM unity_project_avatars WHERE avatar_id=?1",
            [id],
            |r| r.get(0),
        )
        .sql()?;
    let editions: u32 = db
        .query_row(
            "SELECT count(*) FROM purchased_editions
             WHERE json_extract(choice_json,'$.mode')='specific' AND EXISTS
             (SELECT 1 FROM json_each(choice_json,'$.avatarIds') WHERE value=?1)",
            [id],
            |r| r.get(0),
        )
        .sql()?;
    if into.is_none() && editions > 0 {
        return Err(format!(
            "購入した対応版の指定が {editions} 件あります。先に指定を変更するか、別のアバターへ統合してください。"
        ));
    }
    let sets = asset_sets::list(db)?;
    let protected = asset_sets::AssetSet::protected_ids(&sets);
    let affected: Vec<_> = sets
        .iter()
        .filter(|s| s.avatar_ids.contains(&source.id))
        .collect();
    if affected.iter().any(|s| protected.contains(&s.id)) {
        return Err(
            "閲覧専用のマイセットの対象です。対象を変更してからやり直してください。".into(),
        );
    }
    let exclusive = affected.iter().filter(|s| s.avatar_ids.len() == 1).count();
    let external: i64 = db
        .query_row("PRAGMA data_version", [], |r| r.get(0))
        .sql()?;
    let skipped = target
        .as_ref()
        .map_or(0, |t| merged_aliases(&source, t).len().saturating_sub(32));
    Ok(json!({
        "id":id, "name":source.display_name, "intoId":into,
        "intoName":target.as_ref().map(|t| &t.display_name),
        "products":products, "pinned":pinned, "projects":projects, "editions":editions,
        "sets":affected.len(), "exclusive":exclusive, "skipped":skipped,
        "hasNotes":!source.notes.is_empty(), "hasImage":source.hero_image_path.is_some(),
        "revision":format!("{external}/{}", db.total_changes())
    }))
}

pub(crate) fn change_reviewed_avatar(
    db: &mut Connection,
    id: &str,
    into: Option<&str>,
    review: &Value,
) -> Result<(), String> {
    let mut run = ClassificationRun::new(KIND_EDIT, CLASSIFIER_CATALOG);
    observe_all(db, &mut run, |db| {
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .sql()?;
        if avatar_review(&tx, id, into)? != *review {
            return Err(CHANGED.into());
        }
        // Keep order and all other set details. Never leave a stale ID that
        // cannot be selected again when editing a set.
        for mut set in asset_sets::list(&tx)? {
            if !set.avatar_ids.iter().any(|a| a == id) {
                continue;
            }
            let mut seen = HashSet::new();
            set.avatar_ids.retain_mut(|a| {
                if a == id {
                    let Some(dest) = into else { return false };
                    *a = dest.into();
                }
                seen.insert(a.clone())
            });
            set.save(&tx)?;
        }
        if let Some(dest) = into {
            merge_avatars_in(&tx, id, dest)?;
        } else {
            delete_avatar_in(&tx, id)?;
        }
        reresolve_products_in(&tx)?;
        if let Some(dest) = into {
            if !avatar_exists(&tx, dest)? {
                return Err("統合先のアバターを確認できないため、変更を取り消しました。".into());
            }
            if body_count(&tx, dest)? > 0 {
                tx.execute("UPDATE avatars SET owned=1 WHERE id=?1", [dest])
                    .sql()?;
            }
        }
        tx.commit().sql()
    })
}
