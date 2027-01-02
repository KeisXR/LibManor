//! Host-specific startup after the shared SQLite schema upgrade.
use super::*;
#[cfg(test)]
pub(super) use libmanor_domain::schema::SCHEMA;
pub(crate) use libmanor_domain::schema::SCHEMA_VERSION;
pub(super) use libmanor_domain::schema::{Sql, migrate};

#[cfg(test)]
mod tests;

pub(crate) fn open(path: &Path) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|err| format!("保存先を作れません: {err}"))?;
    }
    let connection =
        Connection::open(path).map_err(|err| format!("データベースを開けません: {err}"))?;
    finish_open(connection, true)
}

#[cfg(test)]
pub(crate) fn open_memory() -> Result<Connection, String> {
    finish_open(Connection::open_in_memory().sql()?, false)
}

pub(super) fn finish_open(mut connection: Connection, wal: bool) -> Result<Connection, String> {
    let (seeded, added) = libmanor_domain::schema::initialize(&mut connection, wal, |tx| {
        let seeded = populate_library(tx)?;
        let added = merge_catalog(tx)?;
        // Discard text kept from before a product was known to be age-restricted.
        clear_all_adult_text(tx)?;
        Ok((seeded, added))
    })?;
    let mut run = ClassificationRun::new(KIND_STARTUP, CLASSIFIER_CATALOG);
    observe_all(&mut connection, &mut run, |connection| {
        settle_dictionary(connection)?;
        if added > 0 || seeded > 0 {
            reresolve_products(connection)?;
        }
        Ok(())
    })?;
    Ok(connection)
}

#[cfg(test)]
pub(super) fn ensure_ready(connection: &Connection) -> Result<u32, String> {
    libmanor_domain::schema::ensure_defaults(connection)?;
    populate_library(connection)
}

/// Returns how many avatars a seed upgrade inserted, so the caller can re-resolve.
fn populate_library(connection: &Connection) -> Result<u32, String> {
    // Store updates must not change the GitHub installation's preference or notice.
    if !crate::distribution::is_store() {
        initialize_startup_update_check(connection, &crate::bundled_identity().identifier)?;
    }
    // 旧設定の 500ms・250ms や不明な値は「通常（1000ms）」へ移行する。750ms は維持する。
    let normalized_interval = booth_page_interval_ms(connection)?.to_string();
    if setting(connection, "booth_page_interval_ms")?.as_deref()
        != Some(normalized_interval.as_str())
    {
        set_setting(connection, "booth_page_interval_ms", &normalized_interval)?;
    }
    let seeded = libmanor_domain::knowledge::initialize_seed(connection, &seed_file()?)?;
    close_unavailable_products(connection)?;
    skip_setup_for_existing_use(connection)?;
    Ok(seeded)
}

pub(super) fn skip_setup_for_existing_use(connection: &Connection) -> Result<(), String> {
    if setting(connection, "setup_complete")?.is_some() {
        return Ok(());
    }
    let products: i64 = connection
        .query_row("SELECT COUNT(*) FROM products", [], |row| row.get(0))
        .sql()?;
    let paired = extension_origin(connection)?.is_some();
    if products > 0 || paired {
        set_setting(connection, "setup_complete", "1")?;
    }
    Ok(())
}
