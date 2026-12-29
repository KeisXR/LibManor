//! Versioned, offline library interchange. Never install an archive's SQLite file or use its SQL.
use super::{DB, INVALID, IO, Result, UNSAFE, exists, integrity, open_source, read_file, snapshot};
use crate::db;
use rusqlite::{Connection, types::Value as Sql};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
};
use zip::{ZipWriter, write::SimpleFileOptions};

const BAD: &str = "引き継ぎ ZIP の破損、未対応の形式、または安全でないデータを検出しました。保存先は変更していません。";
const NOT_EMPTY: &str = "既存のデータは上書きできません。元の保存先を保全してください。";
const LIMIT: &str = "引き継ぎ ZIP の容量または件数が上限を超えています。";
const JSON_MAX: u64 = 128 << 20;
const PHOTO_MAX: u64 = 20 << 20;
const TOTAL: u64 = 4 << 30;
const MAX_IMAGES: usize = 30000;
const TABLES: &[&str] = &[
    "products",
    "base_bodies",
    "avatars",
    "product_avatars",
    "avatar_sources",
    "product_variations",
    "product_files",
    "product_exclusions",
    "purchased_editions",
    "product_prices",
    "booth_accounts",
    "booth_account_products",
    "booth_account_files",
    "purchase_orders",
    "purchase_items",
    "purchase_labels",
    "purchase_item_labels",
    "settings",
];
const SETTINGS: &[&str] = &[
    "initialized",
    "seed_revision",
    "default_booth_account",
    "ui_rail_width",
    "ui_rail_collapsed",
    "ui_genre_width",
    "ui_genre_collapsed",
    "ui_projects_view",
    "preview_pane",
    "preview_pane_width",
    "avatar_hero",
    "right_panel_tabs",
    "sidebar_avatars",
    "purchase_show_prices",
    "purchase_history_complete",
    "purchase_history_read_at",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Counts {
    assets: usize,
    avatars: u32,
    sets: usize,
    orders: i64,
}

fn counts(db: &Connection) -> Result<Counts> {
    Ok(Counts {
        assets: db::product_ids_by_genre(db, "asset", None)
            .map_err(|_| INVALID)?
            .len(),
        avatars: db::library_stats(db).map_err(|_| INVALID)?.owned_avatars,
        sets: db::asset_sets::list(db).map_err(|_| INVALID)?.len(),
        orders: db
            .query_row("SELECT count(*) FROM purchase_orders", [], |r| r.get(0))
            .map_err(|_| INVALID)?,
    })
}

pub(crate) fn inspect(dir: &Path) -> Result<Option<Counts>> {
    if !exists(dir, true)? {
        return Ok(None);
    }
    if !exists(&dir.join(DB), false)? {
        return if fs::read_dir(dir).map_err(|_| IO)?.next().is_none() {
            Ok(None)
        } else {
            Err(INVALID)
        };
    }
    let mut conn = open_source(dir)?;
    let tx = conn.transaction().map_err(|_| INVALID)?;
    counts(&tx).map(Some)
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    format: String,
    version: u32,
    schema: i64,
    created: String,
    app: String,
    store: bool,
    counts: Counts,
    entries: Vec<Entry>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    name: String,
    size: u64,
    sha256: String,
}

type Tables = Vec<Vec<Vec<Value>>>;
type Images = BTreeMap<String, PathBuf>;

fn columns(db: &Connection, table: &str) -> Result<Vec<String>> {
    // Always a fresh, app-created schema. Table order and column order are fixed for v1.
    if db::SCHEMA_VERSION != 19 {
        return Err(BAD);
    }
    let mut q = db
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|_| INVALID)?;
    let keys = q
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(|_| INVALID)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|_| INVALID)?;
    if keys.is_empty() {
        return Err(INVALID);
    }
    Ok(keys)
}

fn image_name(name: &str) -> bool {
    ["thumbs/", "hero_images/", "hero_images/sets/"]
        .iter()
        .any(|prefix| {
            name.strip_prefix(prefix)
                .and_then(|leaf| leaf.split_once('.'))
                .is_some_and(|(id, ext)| {
                    ((id.len() == 64
                        && id
                            .bytes()
                            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()))
                        || (*prefix == "thumbs/"
                            && (1..=20).contains(&id.len())
                            && id.bytes().all(|b| b.is_ascii_digit())))
                        && matches!(ext, "jpg" | "jpeg" | "png" | "webp")
                })
        })
}

enum Direction<'a> {
    Export(&'a Path, &'a mut Images),
    Import(&'a Path, &'a mut HashSet<String>),
}
impl Direction<'_> {
    fn image(&mut self, value: &mut Value, folder: &str) -> Result<()> {
        if value.is_null() {
            return Ok(());
        }
        let path = value.as_str().ok_or(BAD)?;
        match self {
            Self::Export(root, images) => {
                let source = Path::new(path);
                let parent = root.join(folder);
                if source.parent() != Some(parent.as_path()) {
                    return Err(UNSAFE);
                }
                for ancestor in parent.ancestors().take_while(|a| *a != *root) {
                    if !exists(ancestor, true)? {
                        *value = Value::Null;
                        return Ok(());
                    }
                }
                if !exists(source, false)? {
                    *value = Value::Null;
                    return Ok(());
                }
                let ext = source
                    .extension()
                    .and_then(|s| s.to_str())
                    .ok_or(BAD)?
                    .to_ascii_lowercase();
                let stem = source.file_stem().and_then(|s| s.to_str()).ok_or(BAD)?;
                let key = if folder == "thumbs"
                    && !stem.is_empty()
                    && stem.len() <= 20
                    && stem.bytes().all(|b| b.is_ascii_digit())
                {
                    format!("{folder}/{stem}.{ext}")
                } else {
                    format!(
                        "{folder}/{:x}.{ext}",
                        Sha256::digest(source.file_name().ok_or(BAD)?.as_encoded_bytes())
                    )
                };
                if !image_name(&key) {
                    return Err(BAD);
                }
                images.insert(key.clone(), source.to_owned());
                *value = Value::String(key);
            }
            Self::Import(root, images) => {
                if !image_name(path) || path.rsplit_once('/').map(|s| s.0) != Some(folder) {
                    return Err(BAD);
                }
                images.insert(path.into());
                *value = Value::String(
                    root.join(path.replace('/', std::path::MAIN_SEPARATOR_STR))
                        .to_str()
                        .ok_or(BAD)?
                        .into(),
                );
            }
        }
        Ok(())
    }

    fn transform(&mut self, table: &str, keys: &[String], row: &mut [Value]) -> Result<bool> {
        if keys.len() != row.len() {
            return Err(BAD);
        }
        if table == "settings" {
            let key = row[0].as_str().ok_or(BAD)?;
            if let Some(id) = key.strip_prefix("asset-set.v1:") {
                let mut set: db::asset_sets::AssetSet =
                    serde_json::from_str(row[1].as_str().ok_or(BAD)?).map_err(|_| BAD)?;
                if set.id != id || !set.portable() {
                    return Err(BAD);
                }
                let mut cover = serde_json::json!(set.cover_path);
                self.image(&mut cover, "hero_images/sets")?;
                set.cover_path = cover.as_str().map(String::from);
                row[1] = Value::String(serde_json::to_string(&set).map_err(|_| BAD)?);
            } else if !SETTINGS.contains(&key) {
                return Ok(false);
            } else if !row[1].is_string() {
                return Err(BAD);
            }
        }
        for (key, value) in keys.iter().zip(row.iter_mut()) {
            match (table, key.as_str()) {
                ("products", "thumbnail_path") => self.image(value, "thumbs")?,
                ("avatars", "hero_image_path") => self.image(value, "hero_images")?,
                ("product_files", "local_path") => *value = Value::Null,
                ("product_files", "downloaded") => *value = 0.into(),
                ("booth_accounts", "id") if !db::valid_account_id(value.as_str().ok_or(BAD)?) => {
                    return Err(BAD);
                }
                ("booth_accounts", "store_id")
                    if !db::valid_store_id(value.as_str().ok_or(BAD)?) =>
                {
                    return Err(BAD);
                }
                (_, "booth_id" | "product_id" | "filename")
                    if value.as_str().is_some_and(|s| {
                        s.contains(['/', '\\', ':', '\0']) || matches!(s, "." | "..")
                    }) =>
                {
                    return Err(BAD);
                }
                (_, k) if k.ends_with("_path") => return Err(BAD),
                _ => {}
            }
        }
        Ok(true)
    }
}

fn encode(db: &Connection, root: &Path, images: &mut Images) -> Result<Vec<u8>> {
    let template = Connection::open_in_memory().map_err(|_| IO)?;
    db::migrate_copy(&template).map_err(|_| INVALID)?;
    let mut data = Tables::new();
    let mut size = 0u64;
    for &table in TABLES {
        let keys = columns(&template, table)?;
        let mut q = db
            .prepare(&format!("SELECT {} FROM {table}", keys.join(",")))
            .map_err(|_| INVALID)?;
        let mut rows = q.query([]).map_err(|_| INVALID)?;
        let mut out = Vec::new();
        while let Some(row) = rows.next().map_err(|_| INVALID)? {
            let mut values = Vec::new();
            for i in 0..keys.len() {
                values.push(match row.get::<_, Sql>(i).map_err(|_| INVALID)? {
                    Sql::Null => Value::Null,
                    Sql::Integer(n) => n.into(),
                    Sql::Real(n) if n.is_finite() => n.into(),
                    Sql::Text(s) => s.into(),
                    _ => return Err(INVALID),
                });
            }
            if Direction::Export(root, images).transform(table, &keys, &mut values)? {
                size += serde_json::to_vec(&values).map_err(|_| BAD)?.len() as u64;
                if size > JSON_MAX || images.len() > MAX_IMAGES {
                    return Err(LIMIT);
                }
                out.push(values);
            }
        }
        data.push(out);
    }
    serde_json::to_vec(&data).map_err(|_| BAD)
}

fn decode(db: &mut Connection, root: &Path, bytes: &[u8]) -> Result<HashSet<String>> {
    let data: Tables = serde_json::from_slice(bytes).map_err(|_| BAD)?;
    if data.len() != TABLES.len() {
        return Err(BAD);
    }
    let mut images = HashSet::new();
    db::migrate_copy(db).map_err(|_| INVALID)?;
    let tx = db.transaction().map_err(|_| IO)?;
    tx.execute_batch("DELETE FROM booth_accounts; DELETE FROM settings;")
        .map_err(|_| IO)?;
    for (&table, rows) in TABLES.iter().zip(data) {
        let keys = columns(&tx, table)?;
        let sql = format!(
            "INSERT INTO {table} ({}) VALUES ({})",
            keys.join(","),
            vec!["?"; keys.len()].join(",")
        );
        let mut insert = tx.prepare(&sql).map_err(|_| BAD)?;
        for mut row in rows {
            if !Direction::Import(root, &mut images).transform(table, &keys, &mut row)? {
                return Err(BAD);
            }
            let values = row
                .into_iter()
                .map(|v| {
                    Ok(match v {
                        Value::Null => Sql::Null,
                        Value::String(s) => Sql::Text(s),
                        Value::Number(n) if n.is_i64() => Sql::Integer(n.as_i64().ok_or(BAD)?),
                        Value::Number(n) => Sql::Real(n.as_f64().ok_or(BAD)?),
                        _ => return Err(BAD),
                    })
                })
                .collect::<Result<Vec<_>>>()?;
            insert
                .execute(rusqlite::params_from_iter(values))
                .map_err(|_| BAD)?;
        }
    }
    integrity(&tx)?;
    tx.commit().map_err(|_| IO)?;
    Ok(images)
}

fn bounded(reader: impl Read, limit: u64) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| BAD)?;
    if bytes.len() as u64 > limit {
        return Err(LIMIT);
    }
    Ok(bytes)
}

fn add(zip: &mut ZipWriter<&mut File>, name: &str, bytes: &[u8]) -> Result<Entry> {
    zip.start_file(
        name,
        SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored),
    )
    .map_err(|_| IO)?;
    zip.write_all(bytes).map_err(|_| IO)?;
    Ok(Entry {
        name: name.into(),
        size: bytes.len() as u64,
        sha256: format!("{:x}", Sha256::digest(bytes)),
    })
}

fn restore(file: File, stage: &Path, root: &Path) -> Result<Counts> {
    if file.metadata().map_err(|_| IO)?.len() > TOTAL {
        return Err(LIMIT);
    }
    let mut zip = crate::file_browser::checked_zip(file).map_err(|_| BAD)?;
    if zip.len() > MAX_IMAGES + 2 {
        return Err(BAD);
    }
    // Our writer emits a single contiguous stream, with no data descriptors or aliases.
    let mut end = 0u64;
    for index in 0..zip.len() {
        let item = zip.by_index(index).map_err(|_| BAD)?;
        if item.header_start() != end || item.compressed_size() != item.size() {
            return Err(BAD);
        }
        end = item.data_start().checked_add(item.size()).ok_or(BAD)?;
    }
    if end != zip.central_directory_start() {
        return Err(BAD);
    }
    let last = zip.len().checked_sub(1).ok_or(BAD)?;
    let mut next = |index, name: &str, limit: u64| {
        let item = zip.by_index(index).map_err(|_| BAD)?;
        if item.name_raw() != name.as_bytes()
            || item.is_symlink()
            || item.is_dir()
            || item.size() > limit
            || item.compression() != zip::CompressionMethod::Stored
        {
            return Err(BAD);
        }
        bounded(item, limit)
    };
    let manifest: Manifest =
        serde_json::from_slice(&next(last, "manifest.json", 10 << 20)?).map_err(|_| BAD)?;
    if manifest.format != "libmanor-transfer"
        || manifest.version != 1
        || manifest.schema != 19
        || manifest.entries.is_empty()
    {
        return Err(BAD);
    }
    let mut db = Connection::open(stage.join(DB)).map_err(|_| IO)?;
    let mut images = HashSet::new();
    for (i, entry) in manifest.entries.iter().enumerate() {
        let name = &entry.name;
        if (i == 0 && name != "library.json") || (i > 0 && !images.remove(name)) {
            return Err(BAD);
        }
        let bytes = next(i, name, if i == 0 { JSON_MAX } else { PHOTO_MAX })?;
        if bytes.len() as u64 != entry.size
            || format!("{:x}", Sha256::digest(&bytes)) != entry.sha256
        {
            return Err(BAD);
        }
        if i == 0 {
            images = decode(&mut db, root, &bytes)?;
        } else {
            let mut reader = image::ImageReader::new(std::io::Cursor::new(&bytes))
                .with_guessed_format()
                .map_err(|_| BAD)?;
            let mut limits = image::Limits::default();
            limits.max_image_width = Some(8192);
            limits.max_image_height = Some(8192);
            limits.max_alloc = Some(128 << 20);
            reader.limits(limits);
            reader.decode().map_err(|_| BAD)?;
            let dest = stage.join(name);
            fs::create_dir_all(dest.parent().ok_or(BAD)?).map_err(|_| IO)?;
            File::create_new(dest)
                .and_then(|mut f| f.write_all(&bytes))
                .map_err(|_| IO)?;
        }
    }
    if zip.len() != manifest.entries.len() + 1
        || !images.is_empty()
        || counts(&db)? != manifest.counts
    {
        return Err(BAD);
    }
    db.close().map_err(|_| IO)?;
    // Exercise the same schema, settings and seed checks as a normal launch while still isolated.
    let ready = db::open(&stage.join(DB)).map_err(|_| BAD)?;
    db::settings(&ready).map_err(|_| BAD)?;
    if counts(&ready)? != manifest.counts {
        return Err(BAD);
    }
    integrity(&ready)?;
    ready.close().map_err(|_| IO)?;
    Ok(manifest.counts)
}

pub(crate) fn export(root: &Path, dest: &Path, step: impl Fn(u32)) -> Result<Counts> {
    let parent = dest.parent().ok_or(IO)?;
    if dest.exists()
        || dest
            .extension()
            .is_none_or(|e| !e.eq_ignore_ascii_case("zip"))
        || parent
            .canonicalize()
            .map_err(|_| IO)?
            .starts_with(root.canonicalize().map_err(|_| IO)?)
    {
        return Err(NOT_EMPTY);
    }
    if !exists(root, true)? {
        return Err(INVALID);
    }
    let work = tempfile::tempdir_in(root).map_err(|_| IO)?;
    let db = snapshot(&open_source(root)?, &work.path().join("snapshot.sqlite"))?;
    integrity(&db)?;
    let mut images = Images::new();
    let json = encode(&db, root, &mut images)?;
    if json.len() as u64 > JSON_MAX {
        return Err(LIMIT);
    }
    step(1);
    let mut manifest = Manifest {
        format: "libmanor-transfer".into(),
        version: 1,
        schema: 19,
        created: crate::model::now_iso(),
        app: env!("CARGO_PKG_VERSION").into(),
        store: crate::distribution::is_store(),
        counts: counts(&db)?,
        entries: vec![],
    };
    let mut tmp = tempfile::NamedTempFile::new_in(parent).map_err(|_| IO)?;
    let mut writer = ZipWriter::new(tmp.as_file_mut());
    // Manifest last on disk. The reader verifies every entry in its original order.
    manifest
        .entries
        .push(add(&mut writer, "library.json", &json)?);
    let mut size = json.len() as u64;
    for (key, path) in images {
        let bytes = bounded(read_file(&path, true)?, PHOTO_MAX)?;
        size += bytes.len() as u64;
        if size > TOTAL {
            return Err(LIMIT);
        }
        manifest.entries.push(add(&mut writer, &key, &bytes)?);
    }
    add(
        &mut writer,
        "manifest.json",
        &serde_json::to_vec(&manifest).map_err(|_| BAD)?,
    )?;
    writer
        .finish()
        .map_err(|_| IO)?
        .sync_all()
        .map_err(|_| IO)?;
    step(2);
    let verify = tempfile::tempdir_in(work.path()).map_err(|_| IO)?;
    let result = restore(tmp.reopen().map_err(|_| IO)?, verify.path(), verify.path())?;
    tmp.persist_noclobber(dest).map_err(|_| IO)?;
    Ok(result)
}

pub(crate) fn import(root: &Path, file: &Path) -> Result<Counts> {
    if exists(root, true)? && fs::read_dir(root).map_err(|_| IO)?.next().is_some() {
        return Err(NOT_EMPTY);
    }
    let stage = tempfile::tempdir_in(root.parent().ok_or(IO)?).map_err(|_| IO)?;
    let result = restore(read_file(file, true)?, stage.path(), root)?;
    if exists(root, true)? {
        // remove_dir can only remove a still-empty directory. Never remove any contents.
        fs::remove_dir(root).map_err(|_| NOT_EMPTY)?;
    }
    fs::rename(stage.path(), root).map_err(|_| IO)?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library_migration::tests::migration_tempdir;

    #[test]
    fn transfer_round_trip_and_safety() {
        let dir = migration_tempdir();
        let root = dir.path().join("original");
        assert_eq!(inspect(&root), Ok(None));
        assert!(!root.exists());
        let db = db::open(&root.join(DB)).unwrap();
        let thumb = root.join("thumbs").join("123.png");
        fs::create_dir(thumb.parent().unwrap()).unwrap();
        image::RgbImage::new(2, 3).save(&thumb).unwrap();
        db.execute("INSERT INTO products(booth_id,title,category,thumbnail_path,category_locked,imported_at,updated_at) VALUES('123','衣装','clothing',?1,1,'a','a')",[thumb.to_str().unwrap()]).unwrap();
        db.execute_batch("INSERT INTO products(booth_id,title,category,imported_at,updated_at) VALUES('124','world','world','a','a'),('125','avatar','avatar','a','a'),('126','excluded','other','a','a'),('127','none',NULL,'a','a');
            INSERT INTO product_exclusions(booth_id,excluded_at) VALUES('126','a');
            INSERT INTO product_files(booth_id,filename,downloaded,local_path) VALUES('123','a.zip',1,'SECRET-PATH');
            INSERT INTO purchase_labels(name,created_at) VALUES('分類','a');
            INSERT INTO purchase_orders(order_id,source,recorded_at,updated_at,account_id) VALUES ('o','test','a','a','default');
            INSERT INTO purchase_items(order_id,position,booth_id,name) VALUES ('o',0,'123','衣装');
            INSERT INTO purchase_item_labels(item_id,label_id) VALUES(1,1);
            INSERT INTO booth_account_products(account_id,booth_id,seen_at) VALUES('default','123','a');
            INSERT INTO avatars(id,display_name,owned) VALUES ('test-owned','TEST',1);
            INSERT INTO product_avatars(product_id,avatar_id,source) VALUES('124','test-owned','manual'),('125','test-owned','manual');
            INSERT OR REPLACE INTO settings VALUES('extension_key','SECRET-KEY'),('mcp_token','SECRET-TOKEN');").unwrap();
        let cover = root.join("hero_images").join("sets").join("dress.png");
        fs::create_dir_all(cover.parent().unwrap()).unwrap();
        fs::copy(&thumb, &cover).unwrap();
        let set = serde_json::json!({"id":"test","name":"テスト","avatarIds":["test-owned"],"pinned":true,"updated":1,"coverPath":cover,"entries":[{"boothId":"123","files":["a.zip"]}],"folders":[]});
        db::set_setting(&db, "asset-set.v1:test", &set.to_string()).unwrap();
        drop(db);
        let zip = dir.path().join("transfer.zip");
        let result = export(&root, &zip, |_| {}).unwrap();
        assert_eq!(
            result,
            Counts {
                assets: 1,
                avatars: 1,
                orders: 1,
                sets: 1
            }
        );
        assert!(export(&root, &zip, |_| {}).is_err());
        let bytes = fs::read(&zip).unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains("SECRET-"));
        let target = dir.path().join("restored");
        assert_eq!(import(&target, &zip).unwrap(), result);
        assert!(import(&target, &zip).is_err());
        let restored = db::open(&target.join(DB)).unwrap();
        let path: String = restored
            .query_row(
                "SELECT thumbnail_path FROM products WHERE booth_id='123' AND category_locked=1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(Path::new(&path).starts_with(&target));
        assert_eq!(fs::read(path).unwrap(), fs::read(thumb).unwrap());
        assert_eq!(
            restored
                .query_row("SELECT name FROM purchase_labels", [], |r| r
                    .get::<_, String>(0))
                .unwrap(),
            "分類"
        );
        assert_eq!(counts(&restored).unwrap(), result);
        let set = db::asset_sets::load(&restored, "test").unwrap();
        assert!(set.pinned);
        assert_eq!(
            fs::read(set.cover_path.unwrap()).unwrap(),
            fs::read(cover).unwrap()
        );
        assert_eq!(
            restored
                .query_row("SELECT COUNT(*) FROM purchase_item_labels", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            1
        );
        let bad = dir.path().join("bad");
        let mut bytes = bytes;
        bytes[78] ^= 1;
        fs::write(&zip, bytes).unwrap();
        assert!(import(&bad, &zip).is_err());
        assert!(!bad.exists());
    }

    #[test]
    fn rejects_unreadable_instead_of_counting_zero() {
        let dir = migration_tempdir();
        assert_eq!(inspect(dir.path()), Ok(None));
        fs::write(dir.path().join(DB), b"invalid").unwrap();
        assert!(inspect(dir.path()).is_err());
        assert_eq!(fs::read(dir.path().join(DB)).unwrap(), b"invalid");
    }

    #[test]
    fn refuses_untrusted_paths_and_settings() {
        for path in [
            "../private.png",
            "thumbs/../private.png",
            "hero_images/sets/con.png",
            "thumbs/C:/x.png",
        ] {
            assert!(!image_name(path));
        }
        let mut refs = HashSet::new();
        let mut dir = Direction::Import(Path::new("root"), &mut refs);
        assert!(
            !dir.transform(
                "settings",
                &["key".into(), "value".into()],
                &mut ["extension_key".into(), "unsafe".into()]
            )
            .unwrap()
        );
        assert!(dir.image(&mut "../x".into(), "thumbs").is_err());
    }
}
