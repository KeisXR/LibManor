//! Local copies only. The original thumbnail_path and thumbnail_url are never
//! used for resolution. Files have the same names as thumb::save_bytes in 2.x.
use crate::{catalog::Item, projection};
use rusqlite::Connection;
use std::{
    collections::HashMap,
    fs::{self, File, Metadata},
    io::Read,
    path::Path,
};

fn valid_id(id: &str) -> bool {
    (1..=12).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit())
}

pub fn index(db: &Connection, catalog: &mut projection::Metadata) -> rusqlite::Result<()> {
    // An unknown rating, including an older schema without the flag, stays hidden.
    if !db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('products') WHERE name='is_adult')",
        [],
        |r| r.get::<_, bool>(0),
    )? {
        return Ok(());
    }
    // Like view::classify, only directly linked avatar bodies can supply a portrait.
    // Keep every candidate in product order so a missing first file can be skipped.
    let mut statement = db.prepare(
        "SELECT p.booth_id, l.avatar_id FROM products p
         LEFT JOIN product_avatars l ON p.category='avatar' AND l.product_id=p.booth_id
         WHERE (p.is_adult=0 OR (?1 AND p.is_adult=1 AND p.category <> 'avatar'))
           AND (p.category <> 'avatar' OR l.avatar_id IS NOT NULL)
           AND NOT EXISTS (SELECT 1 FROM product_exclusions e WHERE e.booth_id=p.booth_id)
         ORDER BY p.rowid",
    )?;
    let mut rows = statement.query([catalog.show_adult_images])?;
    while let Some(row) = rows.next()? {
        let id = row.get::<_, String>(0)?;
        if !valid_id(&id) {
            continue;
        }
        if let Some(avatar) = row.get::<_, Option<String>>(1)? {
            catalog
                .avatar_thumbnail_ids
                .entry(avatar)
                .or_default()
                .push(id.clone());
        }
        catalog.thumbnail_ids.insert(id);
    }
    Ok(())
}

fn linked(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes()
            & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
            != 0
    }
    #[cfg(not(windows))]
    {
        metadata.is_symlink()
    }
}

pub fn attach(db_path: &Path, catalog: &mut projection::Metadata, items: &mut [Item]) {
    if catalog.thumbnail_ids.is_empty() {
        return;
    }
    let dir = db_path.with_file_name("thumbs");
    if !fs::symlink_metadata(&dir).is_ok_and(|meta| meta.is_dir() && !linked(&meta)) {
        return;
    }
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    let mut files = HashMap::new();
    for entry in entries.flatten() {
        let filename = entry.file_name();
        let Some((id, extension)) = filename.to_str().and_then(|s| s.split_once('.')) else {
            continue;
        };
        if !valid_id(id)
            || !matches!(extension, "jpg" | "jpeg" | "png" | "webp" | "gif")
            || !catalog.thumbnail_ids.contains(id)
        {
            continue;
        }
        let path = entry.path();
        if let Some(path) = check(&path, extension, 4_000_000).and_then(|_| path.to_str()) {
            files.insert(id.to_owned(), path.to_owned());
        }
    }
    for item in items {
        let thumbnail = files.remove(&item.id);
        if !item.is_adult || catalog.show_adult_images {
            item.thumbnail = thumbnail;
        }
    }
    for avatar in &mut catalog.avatars {
        avatar.thumbnail = catalog
            .avatar_thumbnail_ids
            .get(&avatar.id)
            .and_then(|ids| ids.iter().find_map(|id| files.get(id)))
            .cloned();
    }
}

/// The caller supplies a visible purchase item. Never follow a stored path
/// from a copied database or scan the entire thumbnail directory per page.
pub fn purchase_thumbnail(root: &Path, id: &str) -> Option<String> {
    if !root.is_absolute() || !valid_id(id) {
        return None;
    }
    let dir = root.join("thumbs");
    if !fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir() && !linked(&m)) {
        return None;
    }
    ["jpg", "jpeg", "png", "webp", "gif"]
        .into_iter()
        .find_map(|ext| {
            let path = dir.join(format!("{id}.{ext}"));
            check(&path, ext, 4_000_000)?;
            path.into_os_string().into_string().ok()
        })
}

pub fn cover(db_path: &Path, raw: &str) -> Option<String> {
    let root = db_path.parent()?;
    let hero = root.join("hero_images");
    let sets = hero.join("sets");
    let path = Path::new(raw);
    let name = path.file_name()?.to_str()?;
    let extension = path.extension()?.to_str()?;
    if !root.is_absolute()
        || path.parent()? != sets
        || name.contains(':')
        || !matches!(extension, "jpg" | "jpeg" | "png" | "webp")
        || ![root, &hero, &sets]
            .iter()
            .all(|p| fs::symlink_metadata(p).is_ok_and(|meta| meta.is_dir() && !linked(&meta)))
    {
        return None;
    }
    let managed = sets.join(name);
    check(&managed, extension, 20 * 1024 * 1024)?;
    managed.to_str().map(str::to_owned)
}

// Check the opened file as well as the directory entry. Never follow links
// or accept an alias of another file, including a hard link.
fn check(path: &Path, extension: &str, limit: u64) -> Option<()> {
    let meta = fs::symlink_metadata(path).ok()?;
    if linked(&meta) || !meta.is_file() || !(12..=limit).contains(&meta.len()) {
        return None;
    }
    let mut options = File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let mut file = options.open(path).ok()?;
    let meta = file.metadata().ok()?;
    if linked(&meta) || !meta.is_file() || !(12..=limit).contains(&meta.len()) {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 {
            return None;
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: both the file and the output struct live for the whole call.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
            || info.nNumberOfLinks != 1
        {
            return None;
        }
    }
    let mut header = [0; 12];
    file.read_exact(&mut header).ok()?;
    match extension {
        "png" => header.starts_with(b"\x89PNG\r\n\x1a\n"),
        "jpg" | "jpeg" => header.starts_with(b"\xff\xd8\xff"),
        "gif" => header.starts_with(b"GIF89a") || header.starts_with(b"GIF87a"),
        "webp" => header.starts_with(b"RIFF") && &header[8..] == b"WEBP",
        _ => false,
    }
    .then_some(())
}
