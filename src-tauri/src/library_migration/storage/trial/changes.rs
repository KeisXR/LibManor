//! Track the original DB only for copies created with a known baseline.
use super::*;

pub(super) fn record(db: &Connection, old: &Path, baseline: &str) -> Result<()> {
    let profile = match old.file_name().and_then(|n| n.to_str()) {
        Some(NEW_ID) => "libmanor",
        Some(OLD_ID) => "legacy",
        Some(PREVIEW_ID) => "preview",
        _ => return Err(UNSAFE),
    };
    db.execute(
        "INSERT INTO settings(key,value) VALUES
         ('uno_copy_origin_v1',?1),('uno_copy_checked_v1',?2)",
        [profile, baseline],
    )
    .map_err(|_| INVALID)?;
    Ok(())
}

#[derive(PartialEq)]
struct Receipt {
    profile: String,
    baseline: String,
}

fn receipt(db: &Connection) -> Result<Option<Receipt>> {
    let (profile, baseline): (Option<String>, Option<String>) = db
        .query_row(
            "SELECT (SELECT value FROM settings WHERE key='uno_copy_origin_v1'),
                    (SELECT value FROM settings WHERE key='uno_copy_checked_v1')
             FROM settings WHERE key='uno_trial' AND value='1'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|_| INVALID)?;
    match (profile, baseline) {
        (None, None) => Ok(None),
        (Some(profile), Some(baseline))
            if matches!(profile.as_str(), "libmanor" | "legacy" | "preview")
                && baseline.len() == 64
                && baseline.bytes().all(|c| c.is_ascii_hexdigit()) =>
        {
            Ok(Some(Receipt { profile, baseline }))
        }
        _ => Err(INVALID),
    }
}

pub(crate) struct SourceReview {
    before: Receipt,
    current: String,
}

impl SourceReview {
    pub fn profile(&self) -> &str {
        &self.before.profile
    }
}

pub(crate) enum SourceStatus {
    None,
    Missing(String),
    Unavailable(String),
    Unchanged(String),
    Changed(SourceReview),
}

// Keep both guards and the protected reader alive through the acknowledgement.
fn with_current<T>(
    installed: &Path,
    root: &Path,
    profile: &str,
    visit: impl FnOnce(String) -> Result<T>,
) -> Result<Option<T>> {
    with_source(installed, root, profile, |db| {
        visit(fingerprint(db).map_err(|_| INVALID)?)
    })
}

fn with_source<T>(
    installed: &Path,
    root: &Path,
    profile: &str,
    visit: impl FnOnce(&Connection) -> Result<T>,
) -> Result<Option<T>> {
    let old = selected_source(installed, Some(profile))?;
    if !exists(&old, true)? || !exists(&old.join(DB), false)? {
        return Ok(None);
    }
    let _lease = lock(old.parent().ok_or(IO)?)?;
    let _legacy = old
        .ends_with(OLD_ID)
        .then(legacy_instance_guard)
        .transpose()?;
    let reader = protect_old(&old)?;
    let source = trial_source(&old, root, &reader)?;
    visit(&source.db).map(Some)
}

// Manual comparison also works without an origin receipt. Never infer an
// origin from equal counts, record one, or open an installed DB for writing.
pub(crate) fn comparison_counts(
    installed: &Path,
    root: &Path,
    profile: &str,
) -> Result<library_transfer::Counts> {
    with_source(installed, root, profile, |db| {
        let version: i64 = db
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .map_err(|_| INVALID)?;
        if version != db::SCHEMA_VERSION {
            return Err("選んだ版のデータ形式が古いため、登録件数を比較できません。");
        }
        library_transfer::counts(db)
    })?
    .ok_or("選んだ版のライブラリが見つかりません。別の版を選んでください。")
}

pub(crate) fn source_status(installed: &Path, root: &Path) -> Result<SourceStatus> {
    let Some(before) = receipt(&open_source(root)?)? else {
        return Ok(SourceStatus::None);
    };
    Ok(match with_current(installed, root, &before.profile, Ok) {
        Err(_) => SourceStatus::Unavailable(before.profile),
        Ok(None) => SourceStatus::Missing(before.profile),
        Ok(Some(current)) if current == before.baseline => SourceStatus::Unchanged(before.profile),
        Ok(Some(current)) => SourceStatus::Changed(SourceReview { before, current }),
    })
}

pub(crate) fn acknowledge_source(installed: &Path, root: &Path, shown: SourceReview) -> Result<()> {
    with_current(installed, root, shown.profile(), |current| {
        if current != shown.current {
            return Err(STALE);
        }
        let mut db = open_library(root, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        let tx = db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|_| BUSY)?;
        if receipt(&tx)?.as_ref() != Some(&shown.before) {
            return Err(STALE);
        }
        if tx
            .execute(
                "UPDATE settings SET value=?1 WHERE key='uno_copy_checked_v1'",
                [current],
            )
            .map_err(|_| IO)?
            != 1
        {
            return Err(STALE);
        }
        tx.commit().map_err(|_| IO)
    })?
    .ok_or(STALE)
}
