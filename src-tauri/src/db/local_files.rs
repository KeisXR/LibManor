//! Files found by a folder scan and their links to products.
use super::*;
pub(super) use libmanor_domain::local_files::excluded_product_ids;
#[cfg(feature = "uno-host")]
pub(crate) use libmanor_domain::local_files::still_unlinked;
pub(crate) use libmanor_domain::local_files::{apply_library_scan, link_file};
#[cfg(test)]
pub(crate) use libmanor_domain::local_files::{apply_scan, is_under_os, normalize_path_key_os};

/// Never switch an existing product's file to a product-free import. This
/// includes conflicting and excluded registrations, not just visible labels.
#[cfg(feature = "uno-host")]
pub(crate) fn reserved_library_names(
    connection: &Connection,
    folder: &std::path::Path,
    remote: Option<&std::path::Path>,
) -> Result<std::collections::HashSet<String>, String> {
    use std::path::Path;
    let mut names = std::collections::HashSet::new();
    let mut paths = connection.prepare(
        "SELECT path FROM local_files WHERE linked_product_id IS NOT NULL
         UNION ALL SELECT local_path FROM product_files WHERE local_path IS NOT NULL AND local_path <> ''",
    ).sql()?;
    for row in paths.query_map([], |row| row.get::<_, String>(0)).sql()? {
        let path = row.sql()?;
        let path = Path::new(&path);
        if path
            .parent()
            .is_some_and(|parent| crate::library_files::same_path(parent, folder))
            && let Some(name) = path.file_name().and_then(|name| name.to_str())
        {
            names.insert(name.to_lowercase());
        }
    }
    // The conventional remote layout can represent only one edition per
    // filename. Do not silently override ambiguous records in either layout.
    if let Some(root) = remote {
        let scope = if root == folder {
            Some("")
        } else {
            folder.file_name().and_then(|s| s.to_str()).filter(|id| {
                folder.parent() == Some(root) && crate::library_files::valid_booth_id(id)
            })
        };
        if let Some(scope) = scope {
            let mut rows = connection
                .prepare("SELECT filename FROM product_files WHERE ?1 = '' OR booth_id = ?1")
                .sql()?;
            let mut seen = std::collections::HashSet::new();
            for row in rows
                .query_map([scope], |row| row.get::<_, String>(0))
                .sql()?
            {
                let key = row.sql()?.to_lowercase();
                if !seen.insert(key.clone()) {
                    names.insert(key);
                }
            }
        }
    }
    Ok(names)
}
