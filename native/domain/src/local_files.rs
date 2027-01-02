//! Reconcile a finished folder walk with a migrated library. Updates to
//! scanned rows and registered downloads share one transaction.
use crate::library::{load_products, product_by_id};
use crate::matching::{FileMatcher, mentions_excluded};
use crate::model::{ScanReport, now_iso};
use crate::storage::{Sql, setting};
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// Windows `canonicalize` returns `\\?\` verbatim paths. `path_keys` already
/// ignores that prefix when it compares paths. The download target needs the
/// plain form, because WebView2 mishandles the verbatim prefix.
///
/// `\\?\C:\...` becomes `C:\...`, and `\\?\UNC\server\share\...` becomes
/// `\\server\share\...`. A path without that prefix is unchanged, so this is a
/// no-op for ordinary Linux canonical paths.
pub fn without_verbatim_prefix(path: &Path) -> PathBuf {
    let Some(text) = path.to_str() else {
        return path.to_path_buf();
    };
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    path.to_path_buf()
}

#[derive(Debug, Clone)]
pub struct ScanEntry {
    pub path: String,
    pub filename: String,
    pub is_dir: bool,
    pub size: u64,
    pub labels: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct ScanOutcome {
    pub entries: Vec<ScanEntry>,
    pub truncated: bool,
}

pub fn still_unlinked(
    connection: &Connection,
    path: &str,
    filename: &str,
    size: i64,
    is_dir: bool,
) -> Result<bool, String> {
    connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM local_files WHERE path = ?1 AND filename = ?2
                AND size = ?3 AND is_dir = ?4 AND linked_product_id IS NULL)",
            params![path, filename, size, is_dir],
            |row| row.get(0),
        )
        .sql()
}

pub fn link_file(
    connection: &Connection,
    path: &str,
    product_id: Option<&str>,
) -> Result<(), String> {
    let found: Option<i64> = connection
        .query_row(
            "SELECT 1 FROM local_files WHERE path = ?1",
            params![path],
            |row| row.get(0),
        )
        .optional()
        .sql()?;
    if found.is_none() {
        return Err("ファイルがスキャン結果にありません".into());
    }
    if let Some(product_id) = product_id {
        let product = product_by_id(connection, product_id)
            .sql()?
            .ok_or("商品が見つかりません")?;
        connection
            .execute(
                "UPDATE local_files SET linked_product_id = ?1, candidate_product_id = ?1,
                 match_score = 1, link_source = 'manual' WHERE path = ?2",
                params![product.booth_id, path],
            )
            .sql()?;
    } else {
        connection
            .execute(
                "UPDATE local_files SET linked_product_id = NULL, candidate_product_id = NULL,
                 match_score = 0, link_source = NULL WHERE path = ?1",
                params![path],
            )
            .sql()?;
    }
    Ok(())
}

/// Discard work started for a folder that the user has since changed.
pub fn apply_library_scan(
    connection: &mut Connection,
    root: &str,
    outcome: &ScanOutcome,
    progress: impl FnMut(u32, u32),
) -> Result<ScanReport, String> {
    if setting(connection, "library_folder")?.unwrap_or_default() != root {
        return Err(
            "調査中にライブラリのフォルダが変更されたため、以前の結果は反映しませんでした".into(),
        );
    }
    apply_scan_with_progress(connection, root, outcome, progress)
}

#[cfg(feature = "test-support")]
pub fn apply_scan(
    connection: &mut Connection,
    root: &str,
    outcome: &ScanOutcome,
) -> Result<ScanReport, String> {
    apply_scan_with_progress(connection, root, outcome, |_, _| {})
}

fn apply_scan_with_progress(
    connection: &mut Connection,
    root: &str,
    outcome: &ScanOutcome,
    mut progress: impl FnMut(u32, u32),
) -> Result<ScanReport, String> {
    let total = outcome.entries.len() as u32;
    progress(0, total);
    let products = load_products(connection).sql()?;
    let matcher = FileMatcher::new(
        products
            .iter()
            .map(|p| (p.booth_id.as_str(), p.title.as_str())),
    );
    let excluded = excluded_product_ids(connection)?;
    let tx = connection.transaction().sql()?;
    if !outcome.truncated {
        tx.execute(
            "DELETE FROM local_files WHERE (link_source IS NULL OR link_source != 'manual')
             AND COALESCE(linked_product_id, '') NOT IN (SELECT booth_id FROM product_exclusions)
             AND COALESCE(candidate_product_id, '') NOT IN (SELECT booth_id FROM product_exclusions)",
            [],
        )
        .sql()?;
    }
    let now = now_iso();
    let mut linked = 0u32;
    let mut seen = HashSet::new();
    for (index, entry) in outcome.entries.iter().enumerate() {
        if index > 0 && index.is_multiple_of(64) {
            progress(index as u32, total);
        }
        seen.insert(normalize_path_key(&entry.path));
        let retained: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM local_files WHERE path = ?1 AND
             (linked_product_id IN (SELECT booth_id FROM product_exclusions) OR candidate_product_id IN (SELECT booth_id FROM product_exclusions)))",
            [&entry.path], |row| row.get(0),
        ).sql()?;
        if retained {
            continue;
        }
        if mentions_excluded(&entry.labels, &excluded) {
            continue;
        }
        if outcome.truncated {
            // An incomplete scan may only replace rows it actually visited.
            // Manual and excluded links keep the same protections as a full scan.
            tx.execute(
                "DELETE FROM local_files WHERE path = ?1
                 AND (link_source IS NULL OR link_source != 'manual')",
                [&entry.path],
            )
            .sql()?;
        }
        let source: Option<String> = tx
            .query_row(
                "SELECT link_source FROM local_files WHERE path = ?1",
                params![entry.path],
                |row| row.get(0),
            )
            .optional()
            .sql()?;
        if source.as_deref() == Some("manual") {
            tx.execute(
                "UPDATE local_files SET filename = ?1, is_dir = ?2, size = ?3, scanned_at = ?4 WHERE path = ?5",
                params![entry.filename, entry.is_dir, entry.size as i64, now, entry.path],
            )
            .sql()?;
            continue;
        }
        let found = matcher.match_labels(&entry.labels);
        let linked_id = found.linked;
        let candidate = found.candidate;
        let score = found.score;
        let link_source = linked_id.map(|_| "auto");
        if linked_id.is_some() {
            linked += 1;
        }
        tx.execute(
            "INSERT INTO local_files (
                path, filename, is_dir, size, linked_product_id, candidate_product_id,
                match_score, link_source, scanned_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                entry.path,
                entry.filename,
                entry.is_dir,
                entry.size as i64,
                linked_id,
                candidate,
                score,
                link_source,
                now
            ],
        )
        .sql()?;
    }
    if !outcome.truncated {
        let mut statement = tx.prepare("SELECT path FROM local_files").sql()?;
        let paths: Vec<String> = statement
            .query_map([], |row| row.get(0))
            .sql()?
            .collect::<Result<Vec<_>, _>>()
            .sql()?;
        drop(statement);
        for path in paths {
            if is_under(&path, root) && !seen.contains(&normalize_path_key(&path)) {
                tx.execute("DELETE FROM local_files WHERE path = ?1", params![path])
                    .sql()?;
            }
        }
    }
    sync_scanned_downloads(&tx)?;
    tx.commit().sql()?;
    Ok(ScanReport {
        indexed: total,
        linked,
        truncated: outcome.truncated,
        root: root.to_string(),
    })
}

pub fn excluded_product_ids(connection: &Connection) -> Result<HashSet<String>, String> {
    let mut query = connection
        .prepare("SELECT booth_id FROM product_exclusions")
        .sql()?;
    query
        .query_map([], |row| row.get(0))
        .sql()?
        .collect::<Result<_, _>>()
        .sql()
}

fn normalize_path_key(path: &str) -> String {
    normalize_path_key_os(path, cfg!(windows))
}

pub fn normalize_path_key_os(path: &str, windows: bool) -> String {
    if windows {
        path.replace('/', "\\")
            .trim_end_matches('\\')
            .to_lowercase()
    } else {
        path.trim_end_matches('/').to_string()
    }
}

fn is_under(path: &str, root: &str) -> bool {
    is_under_os(path, root, cfg!(windows))
}

pub fn is_under_os(path: &str, root: &str, windows: bool) -> bool {
    let path = normalize_path_key_os(path, windows);
    let root = normalize_path_key_os(root, windows);
    let separator = if windows { "\\" } else { "/" };
    path.starts_with(&(root + separator))
}

fn sync_scanned_downloads(connection: &Connection) -> Result<(), String> {
    let mut id_query = connection.prepare("SELECT booth_id FROM products").sql()?;
    let product_ids: HashSet<String> = id_query
        .query_map([], |row| row.get(0))
        .sql()?
        .collect::<Result<HashSet<_>, _>>()
        .sql()?;
    drop(id_query);
    let mut statement = connection
        .prepare("SELECT path, filename, size, linked_product_id FROM local_files WHERE is_dir = 0")
        .sql()?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, Option<String>>(3)?,
            ))
        })
        .sql()?
        .collect::<Result<Vec<_>, _>>()
        .sql()?;
    drop(statement);
    for (path, filename, size, linked) in rows {
        let Some(filename) = crate::download_names::safe_filename(&filename) else {
            continue;
        };
        let booth_id = linked
            .filter(|id| product_ids.contains(id))
            .or_else(|| crate::matching::booth_id_in_path(&path, &product_ids));
        let Some(booth_id) = booth_id else {
            continue;
        };
        let existing: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM product_files WHERE booth_id = ?1 AND filename = ?2",
                params![booth_id, filename],
                |row| row.get(0),
            )
            .sql()?;
        if existing > 0 {
            connection
                .execute(
                    "UPDATE product_files SET downloaded = 1, local_path = ?1,
                       size_bytes = COALESCE(size_bytes, ?2)
                     WHERE booth_id = ?3 AND filename = ?4
                       AND (downloaded = 0 OR local_path IS NULL OR size_bytes IS NULL)",
                    params![path, size, booth_id, filename],
                )
                .sql()?;
        } else {
            connection
                .execute(
                    "INSERT INTO product_files (
                        booth_id, variation, filename, size_bytes, downloaded, local_path
                     ) VALUES (?1, '', ?2, ?3, 1, ?4)",
                    params![booth_id, filename, size, path],
                )
                .sql()?;
        }
    }
    Ok(())
}
