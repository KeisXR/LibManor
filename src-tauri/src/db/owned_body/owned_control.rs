//! WinUI keeps the previous classification in the host, never in a client request.
//! Validate and write under the same transaction, including the import queue.
use super::*;

const STALE: &str = "本体登録またはライブラリが変更されています。登録内容を確認し直してください。";

pub(crate) struct Undo {
    before: ClassificationSnapshot,
    avatar: String,
    revision: String,
    pending: Vec<(String, String)>,
    placeholder_name: Option<String>,
    confidence: Option<f64>,
    extracted_at: Option<String>,
    classifier_version: i64,
}

impl Undo {
    pub(crate) fn matches(&self, id: &str, avatar: &str, revision: &str) -> bool {
        self.before.booth_id == id && self.avatar == avatar && self.revision == revision
    }
    pub(crate) fn revision(&self) -> &str {
        &self.revision
    }
}

// Any later write invalidates the immediate undo, including a reference to the
// new avatar in a project or set. SQLite counts own and other connections separately.
pub(in crate::db) fn revision(db: &Connection, product: &Product) -> Result<String, String> {
    let external: i64 = db
        .query_row("PRAGMA data_version", [], |r| r.get(0))
        .sql()?;
    Ok(format!(
        "{}/{external}/{}",
        product.updated_at,
        db.total_changes()
    ))
}

fn manual(db: &Connection, product: &Product, avatar: &str) -> Result<bool, String> {
    Ok(!product_excluded(db, &product.booth_id)?
        && manual_owned_body(db, product)?.as_deref() == Some(avatar)
        && snapshot_links(db, &product.booth_id)?.len() == 1
        && avatar_is_owned(db, avatar)?)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Row {
    id: String,
    title: String,
    revision: String,
    can_undo: bool,
}

pub(crate) fn list(db: &Connection, avatar: &str, undo: Option<&Undo>) -> Result<Vec<Row>, String> {
    let mut stmt = db
        .prepare(
            "SELECT booth_id FROM products p JOIN product_avatars a ON a.product_id=p.booth_id
         WHERE a.avatar_id=?1 AND p.category='avatar' ORDER BY p.title, p.booth_id",
        )
        .sql()?;
    let mut rows = Vec::new();
    for id in stmt.query_map([avatar], |r| r.get::<_, String>(0)).sql()? {
        let id = id.sql()?;
        let product = require_product(db, &id)?;
        if manual(db, &product, avatar)? {
            let revision = revision(db, &product)?;
            rows.push(Row {
                can_undo: undo.is_some_and(|u| u.matches(&id, avatar, &revision)),
                id,
                title: product.title,
                revision,
            });
        }
    }
    Ok(rows)
}

pub(crate) fn register(
    db: &mut Connection,
    id: &str,
    name: Option<&str>,
    from_queue: bool,
) -> Result<(RegisterOwnedBodyResult, Option<Undo>), String> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .sql()?;
    if from_queue && !browser_auto_pending(&tx)?.iter().any(|p| p.booth_id == id) {
        return Err("この商品は分類済みか除外中です。一覧を読み直してください。".into());
    }
    let old = require_product(&tx, id)?;
    let placeholder_name =
        avatar_by_id(&tx, &format!("owned-{id}"))?.map(|avatar| avatar.display_name);
    let classifier_version = tx
        .query_row(
            "SELECT classifier_version FROM products WHERE booth_id=?1",
            [id],
            |r| r.get(0),
        )
        .sql()?;
    let result = register_manual_owned_body_in_tx(&tx, id, name)?;
    let RegisterOwnedBodyResult::Registered {
        snapshot,
        avatar_id,
        ..
    } = &result
    else {
        return Ok((result, None));
    };
    let mut pending = Vec::new();
    for key in [
        format!("browser_auto_pending:{id}"),
        format!("extension_import_pending:{id}"),
    ] {
        if let Some(value) = setting(&tx, &key)? {
            pending.push((key, value));
        }
    }
    if !pending.is_empty() {
        finish_pending_in(&tx, id)?;
    }
    let current = require_product(&tx, id)?;
    if !manual(&tx, &current, avatar_id)? {
        return Err(STALE.into());
    }
    let undo = Undo {
        before: snapshot.clone(),
        avatar: avatar_id.clone(),
        revision: revision(&tx, &current)?,
        pending,
        placeholder_name,
        confidence: old.confidence,
        extracted_at: old.extracted_at,
        classifier_version,
    };
    tx.commit().sql()?;
    Ok((result, Some(undo)))
}

pub(crate) fn remove(
    db: &mut Connection,
    id: &str,
    avatar: &str,
    expected: &str,
    undo: Option<&Undo>,
) -> Result<(), String> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .sql()?;
    let product = require_product(&tx, id)?;
    if !manual(&tx, &product, avatar)? || revision(&tx, &product)? != expected {
        return Err(STALE.into());
    }
    if let Some(undo) = undo {
        if !undo.matches(id, avatar, expected) {
            return Err(STALE.into());
        }
        restore_product_classification_in_tx(&tx, &undo.before)?;
        tx.execute(
            "UPDATE products SET confidence=?1, extracted_at=?2, classifier_version=?3 WHERE booth_id=?4",
            params![undo.confidence, undo.extracted_at, undo.classifier_version, id],
        ).sql()?;
        if let Some(old_name) = &undo.placeholder_name
            && avatar == format!("owned-{id}")
        {
            tx.execute(
                "UPDATE avatars SET display_name=?1 WHERE id=?2 AND is_builtin=0",
                params![old_name, avatar],
            )
            .sql()?;
        }
        for (key, value) in &undo.pending {
            set_setting(&tx, key, value)?;
        }
    } else {
        release_manual_owned_body_in_tx(&tx, &product, avatar)?;
    }
    tx.commit().sql()
}
