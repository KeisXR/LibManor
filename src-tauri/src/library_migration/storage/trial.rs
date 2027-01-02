//! One-way trial import from one explicitly chosen installed profile.
//! Only the trial stores the selected profile and last reviewed fingerprint.
use super::*;
use crate::library_migration::{NEW_ID, OLD_ID, PREVIEW_ID, legacy_instance_guard, lock};

const LOW_SPACE: Problem = "コピーに必要な空き容量が足りません。";
const WRONG_SOURCE: Problem = "コピー元を選び直し、もう一度内容を確認してください。";
const STALE: Problem = "コピー元の状態が変わりました。もう一度確認してください。";

mod changes;
pub(crate) use changes::{
    SourceReview, SourceStatus, acknowledge_source, comparison_counts, source_status,
};

// The host supplies the installed profile root. Never join an IPC value as
// a path, or choose a fallback if the requested library cannot be opened.
pub(crate) fn selected_source(installed: &Path, source: Option<&str>) -> Result<PathBuf> {
    if !installed.ends_with(NEW_ID) {
        return Err(UNSAFE);
    }
    let id = match source {
        None | Some("libmanor") => NEW_ID,
        Some("legacy") => OLD_ID,
        Some("preview") => PREVIEW_ID,
        _ => return Err(WRONG_SOURCE),
    };
    Ok(installed.with_file_name(id))
}

// SQLite can create -wal and -shm even on a read-only connection. The caller
// holds the migration lease and a Windows deny-write handle until we finish.
struct TrialSource {
    db: Connection,
    // Close SQLite before dropping the directory on Windows.
    #[cfg(windows)]
    _scratch: Option<tempfile::TempDir>,
}

#[cfg(not(windows))]
fn trial_source(old: &Path, _: &Path, _: &LegacyReader) -> Result<TrialSource> {
    Ok(TrialSource {
        db: open_source(old)?,
    })
}

#[cfg(windows)]
fn trial_source(old: &Path, new: &Path, reader: &LegacyReader) -> Result<TrialSource> {
    let mut logs = Vec::new();
    for suffix in ["-wal", "-journal", "-shm"] {
        let name = format!("{DB}{suffix}");
        let path = old.join(&name);
        if exists(&path, false)? {
            let file = read_file(&path, true)?;
            // The shared-memory index is disposable. Never use it as a log.
            if suffix != "-shm" && file.metadata().map_err(|_| IO)?.len() > 0 {
                logs.push((name, file));
            }
        }
    }
    // Immutable readers ignore the WAL. Only use this fast path for a
    // checkpointed local database whose file cannot be changed or replaced.
    if logs.is_empty()
        && let Ok(mut uri) = url::Url::from_file_path(old.join(DB))
        && uri.host().is_none()
    {
        uri.set_query(Some("immutable=1"));
        let conn = Connection::open_with_flags(
            uri.as_str(),
            OpenFlags::SQLITE_OPEN_READ_ONLY
                | OpenFlags::SQLITE_OPEN_URI
                | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
        .map_err(|_| INVALID)?;
        return Ok(TrialSource {
            db: check_version(conn)?,
            _scratch: None,
        });
    }

    // A committed transaction may only exist in the WAL. Let SQLite read
    // the DB and its logs together, rebuilding any index on the trial side.
    let scratch = tempfile::Builder::new()
        .prefix(".trial-source-")
        .tempdir_in(new.parent().ok_or(IO)?)
        .map_err(|_| IO)?;
    let copy = |name: &str, mut input: &File| -> Result<()> {
        let size = input.metadata().map_err(|_| IO)?.len();
        let mut output = File::create_new(scratch.path().join(name)).map_err(|_| IO)?;
        if io::copy(&mut input, &mut output).map_err(|_| IO)? != size {
            return Err(IO);
        }
        Ok(())
    };
    copy(DB, &reader._file)?;
    for (name, file) in logs {
        copy(&name, &file)?;
    }
    Ok(TrialSource {
        db: open_source(scratch.path())?,
        _scratch: Some(scratch),
    })
}

// Only report aggregate registration counts, never order IDs, prices or paths.
// A legacy schema may not have all these tables. Do not migrate it just to
// display an estimate or misrepresent an unknown quantity as zero.
#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CopyCounts {
    orders: i64,
    items: i64,
    sets: i64,
    projects: i64,
    excluded: i64,
    local_files: i64,
}

fn copy_counts(source: &Connection) -> Result<Option<CopyCounts>> {
    let version: i64 = source
        .pragma_query_value(None, "user_version", |r| r.get(0))
        .map_err(|_| INVALID)?;
    if version != db::SCHEMA_VERSION {
        return Ok(None);
    }
    source
        .query_row(
            "SELECT
             (SELECT count(*) FROM purchase_orders),
             (SELECT count(*) FROM purchase_items),
             (SELECT count(*) FROM settings WHERE key GLOB 'asset-set.v1:*'),
             (SELECT count(*) FROM unity_projects),
             (SELECT count(*) FROM product_exclusions e JOIN products p ON p.booth_id=e.booth_id),
             (SELECT count(*) FROM local_files)",
            [],
            |r| {
                Ok(Some(CopyCounts {
                    orders: r.get(0)?,
                    items: r.get(1)?,
                    sets: r.get(2)?,
                    projects: r.get(3)?,
                    excluded: r.get(4)?,
                    local_files: r.get(5)?,
                }))
            },
        )
        .map_err(|_| INVALID)
}

pub(crate) struct Review {
    source: PathBuf,
    pub products: i64,
    pub counts: Option<CopyCounts>,
    pub bytes: u64,
    pub files: u32,
    pub image_bytes: u64,
    pub available_bytes: u64,
    fingerprint: String,
}

impl Review {
    pub fn shortfall_bytes(&self) -> u64 {
        self.bytes.saturating_sub(self.available_bytes)
    }
}

fn image_bytes(data: &Inventory) -> u64 {
    data.images
        .iter()
        .fold(0u64, |sum, (_, bytes)| sum.saturating_add(*bytes))
}

// Keep all fixture paths and the test override out of production builds.
// Reuse the migration reader: no following links, hard links or reparse points.
#[cfg(debug_assertions)]
fn capped_free_space(parent: &Path, measured: u64) -> Result<u64> {
    use std::io::Read;
    const BAD_CAP: Problem = "空き容量のテスト値を確認してください。0以上の整数で指定できます。";
    let path = parent.join(".test-free-bytes");
    if !exists(&path, false)? {
        return Ok(measured);
    }
    let mut text = String::new();
    source_file(&path)?
        .take(65)
        .read_to_string(&mut text)
        .map_err(|_| BAD_CAP)?;
    if text.len() > 64 || !text.trim_ascii().bytes().all(|c| c.is_ascii_digit()) {
        return Err(BAD_CAP);
    }
    Ok(measured.min(text.trim_ascii().parse().map_err(|_| BAD_CAP)?))
}

pub(super) fn free_space(new: &Path) -> Result<u64> {
    let parent = new.parent().ok_or(IO)?;
    #[cfg(debug_assertions)]
    if crate::uno_host::isolated_root(true)
        .map_err(|_| UNSAFE)?
        .as_deref()
        == Some(new)
    {
        // The host selects this exact trial root before it accepts any IPC.
        // Also reject a substituted profile or a missing session lease.
        if !new.is_absolute()
            || new
                .components()
                .any(|part| part == std::path::Component::ParentDir)
            || !exists(parent.parent().ok_or(UNSAFE)?, true)?
            || !exists(parent, true)?
            || !exists(&parent.join(".uno-host.lock"), false)?
        {
            return Err(UNSAFE);
        }
        return capped_free_space(parent, available(parent)?);
    }
    if !exists(parent, true)? {
        return Err(IO);
    }
    available(parent)
}

fn inspect(
    old: &Path,
    source: &Connection,
    data: &Inventory,
    available_bytes: u64,
) -> Result<Review> {
    Ok(Review {
        source: old.to_owned(),
        products: source
            .query_row("SELECT count(*) FROM products", [], |r| r.get(0))
            .map_err(|_| INVALID)?,
        counts: copy_counts(source)?,
        bytes: data.bytes,
        files: data.files,
        image_bytes: image_bytes(data),
        available_bytes,
        fingerprint: fingerprint(source).map_err(|_| INVALID)?,
    })
}

pub(crate) fn review(old: &Path, new: &Path) -> Result<Review> {
    let missing = match old.file_name().and_then(|name| name.to_str()) {
        Some(NEW_ID) => {
            "このPCに LibManor 2.x のライブラリが見つかりません。空のライブラリから始めて、JSON を取り込めます。"
        }
        Some(OLD_ID) => {
            "この PC に VRCLibMan のライブラリが見つかりません。コピー元を確認してください。"
        }
        Some(PREVIEW_ID) => {
            "この PC に LibManor Preview のライブラリが見つかりません。コピー元を確認してください。"
        }
        _ => return Err(UNSAFE),
    };
    if !exists(old, true)? || !exists(&old.join(DB), false)? {
        return Err(missing);
    }
    let _lease = lock(old.parent().ok_or(IO)?)?;
    let _legacy = old
        .ends_with(OLD_ID)
        .then(legacy_instance_guard)
        .transpose()?;
    let reader = protect_old(old)?;
    let data = Inventory::scan(old)?;
    let available = free_space(new)?;
    let source = trial_source(old, new, &reader)?;
    inspect(old, &source.db, &data, available)
}

pub(crate) fn validate_parent(dir: &Path) -> Result<()> {
    if !exists(dir, true)? {
        return Err(IO);
    }
    let lease = dir.join(".uno-host.lock");
    if exists(&lease, false)? {
        source_file(&lease)?;
    }
    Ok(())
}

pub(crate) fn present(root: &Path) -> Result<bool> {
    if !exists(root, true)? {
        return Ok(false);
    }
    let db = root.join(DB);
    if !exists(&db, false)? {
        return Err("試用版のデータが不完全です。上書きせずに停止しました。");
    }
    let conn = open_source(root)?;
    if !conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM settings WHERE key='uno_trial' AND value='1')",
            [],
            |row| row.get::<_, bool>(0),
        )
        .map_err(|_| INVALID)?
    {
        return Err("指定先に試用版以外のライブラリがあります。上書きせずに停止しました。");
    }
    for name in IMAGES {
        exists(&root.join(name), true)?;
    }
    Ok(true)
}

pub(crate) fn create(
    new: &Path,
    reviewed: Option<(&Path, Review)>,
    progress: impl Fn(u32, u32),
) -> Result<()> {
    if exists(new, true)? {
        return Err(CONFLICT);
    }
    let parent = new.parent().ok_or(IO)?;
    let staging = || {
        tempfile::Builder::new()
            .prefix(".trial-")
            .tempdir_in(parent)
            .map_err(|_| IO)
    };
    let stage = if let Some((old, expected)) = reviewed {
        if old != expected.source {
            return Err(WRONG_SOURCE);
        }
        if expected.shortfall_bytes() != 0 {
            return Err(LOW_SPACE);
        }
        let _lease = lock(old.parent().ok_or(IO)?)?;
        let _legacy = old
            .ends_with(OLD_ID)
            .then(legacy_instance_guard)
            .transpose()?;
        let reader = protect_old(old)?;
        let data = Inventory::scan(old)?;
        if data.bytes != expected.bytes
            || data.files != expected.files
            || image_bytes(&data) != expected.image_bytes
        {
            return Err(BUSY);
        }
        if free_space(new)? < data.bytes {
            return Err(LOW_SPACE);
        }
        let source = trial_source(old, new, &reader)?;
        let stage = staging()?;
        progress(0, data.files);
        let mut copy = snapshot(&source.db, &stage.path().join(DB))?;
        drop(source);
        if fingerprint(&copy).map_err(|_| INVALID)? != expected.fingerprint {
            return Err(
                "確認後にコピー元のデータが変更されました。もう一度内容を確認してください。",
            );
        }
        copy.pragma_update(None, "foreign_keys", true)
            .map_err(|_| INVALID)?;
        db::migrate_copy(&copy).map_err(|_| INVALID)?;
        let original = identities(&copy)?;
        db::rebase_library_images(&mut copy, old, new).map_err(|_| INVALID)?;
        // Do not inherit credentials, delivery receipts, file destinations, auto-start
        // or integrations. New settings must be explicitly approved for transfer.
        copy.execute_batch(
            "PRAGMA secure_delete=ON;
             DELETE FROM settings WHERE key NOT IN (
               'initialized','seed_revision','sidebar_avatars','purchase_show_prices',
               'confidence_threshold','default_booth_account','asset_update_state_v2',
               'asset_update_watch_v1','classification_dismissed_version'
             ) AND key NOT GLOB 'asset-set.v1:*'
               AND key NOT GLOB 'browser_auto_pending:*'
               AND key NOT GLOB 'extension_import_pending:*'
               AND key NOT GLOB 'browser_auto_seen:*';
             VACUUM;",
        )
        .map_err(|_| INVALID)?;
        if identities(&copy)? != original
            || (expected.counts.is_some() && copy_counts(&copy)? != expected.counts)
        {
            return Err(INVALID);
        }
        changes::record(&copy, old, &expected.fingerprint)?;
        integrity(&copy)?;
        copy.close().map_err(|_| IO)?;
        copy_images(old, stage.path(), &data, &progress)?;
        stage
    } else {
        staging()?
    };
    finish_stage(new, stage)
}

pub(super) fn finish_stage(new: &Path, stage: tempfile::TempDir) -> Result<()> {
    // Finish schema setup privately. A failed first launch can start over.
    let dest = stage.path().join(DB);
    let db = db::open(&dest).map_err(|_| INVALID)?;
    db.execute_batch(
        "INSERT OR REPLACE INTO settings(key,value) VALUES
         ('check_update_on_startup','0'),('browser_auto_register','0'),('uno_trial','1');",
    )
    .map_err(|_| IO)?;
    integrity(&db)?;
    db.close().map_err(|_| IO)?;
    File::options()
        .write(true)
        .open(&dest)
        .and_then(|f| f.sync_all())
        .map_err(|_| IO)?;
    if exists(new, true)? {
        return Err(CONFLICT);
    }
    #[cfg(windows)]
    crate::library_files::rename_noreplace(stage.path(), new).map_err(|_| IO)?;
    #[cfg(not(windows))]
    fs::rename(stage.path(), new).map_err(|_| IO)?;
    let _ = stage.keep();
    Ok(())
}

#[cfg(test)]
mod preservation;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trial_binds_the_review_to_one_installed_source_even_for_identical_copies() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let installed = root.join(NEW_ID);
        let preview = root.join(PREVIEW_ID);
        let parent = root.join("trial");
        let new = parent.join("uno-live");
        for (name, id) in [
            (None, NEW_ID),
            (Some("libmanor"), NEW_ID),
            (Some("preview"), PREVIEW_ID),
            (Some("legacy"), OLD_ID),
        ] {
            assert_eq!(selected_source(&installed, name).unwrap(), root.join(id));
        }
        for name in ["", "unknown", OLD_ID, "../app.libmanor.preview", "C:\\data"] {
            assert_eq!(selected_source(&installed, Some(name)), Err(WRONG_SOURCE));
        }
        assert_eq!(selected_source(&preview, None), Err(UNSAFE));
        fs::create_dir(&parent).unwrap();
        fs::create_dir(&installed).unwrap();
        db::open(&installed.join(DB)).unwrap().close().unwrap();
        let original = fs::read(installed.join(DB)).unwrap();
        assert!(review(&preview, &new).is_err());
        assert!(!preview.exists());
        fs::create_dir(&preview).unwrap();
        fs::write(preview.join(DB), &original).unwrap();
        let approval = review(&preview, &new).unwrap();
        assert_eq!(
            create(&new, Some((&installed, approval)), |_, _| panic!()),
            Err(WRONG_SOURCE)
        );
        assert!(!new.exists());
        assert_eq!(fs::read_dir(&parent).unwrap().count(), 0);
        let lease = lock(&root).unwrap();
        assert!(review(&preview, &new).is_err());
        drop(lease);
        let approved = review(&preview, &new).unwrap();
        create(&new, Some((&preview, approved)), |_, _| {}).unwrap();
        assert!(present(&new).unwrap());
        let expected = library_transfer::inspect(&new).unwrap().unwrap();
        assert_eq!(
            comparison_counts(&installed, &new, "preview").unwrap(),
            expected
        );
        assert!(comparison_counts(&installed, &new, "legacy").is_err());
        assert!(comparison_counts(&installed, &new, "../app.libmanor.preview").is_err());
        assert!(matches!(
            source_status(&installed, &new),
            Ok(SourceStatus::Unchanged(profile)) if profile == "preview"
        ));
        assert!(fs::read(preview.join(DB)).unwrap() == original);
        assert!(fs::read(installed.join(DB)).unwrap() == original);
    }

    #[test]
    fn trial_missing_or_damaged_receipts_never_select_a_default_profile() {
        let temp = tempfile::tempdir().unwrap();
        let new = temp.path().join("uno-live");
        let installed = temp.path().join(NEW_ID);
        create(&new, None, |_, _| {}).unwrap();
        assert!(matches!(
            source_status(&installed, &new),
            Ok(SourceStatus::None)
        ));
        let db = open_library(&new, OpenFlags::SQLITE_OPEN_READ_WRITE).unwrap();
        db.execute_batch("INSERT INTO settings VALUES ('uno_copy_origin_v1','legacy');")
            .unwrap();
        assert!(source_status(&installed, &new).is_err());
        db.execute_batch("INSERT INTO settings VALUES ('uno_copy_checked_v1','bad');")
            .unwrap();
        assert!(source_status(&installed, &new).is_err());
        assert!(!installed.exists());
    }

    #[cfg(windows)]
    #[test]
    fn windows_trial_preserves_source_files_and_committed_wal_rows() {
        for with_wal in [false, true] {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().join("移行 #1 %20");
            let old = root.join(NEW_ID);
            let parent = root.join("trial");
            let new = parent.join("uno-live");
            fs::create_dir_all(&old).unwrap();
            fs::create_dir(&parent).unwrap();
            let seed = root.join("seed.sqlite");
            let db = db::open(&seed).unwrap();
            db.execute_batch(
                "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
                 DELETE FROM settings WHERE key='sidebar_avatars';
                 PRAGMA wal_checkpoint(TRUNCATE);",
            )
            .unwrap();
            db.execute_batch("INSERT INTO settings VALUES ('sidebar_avatars','[23]');")
                .unwrap();
            if with_wal {
                // Capture a committed WAL without an index, as after a crash.
                let wal = fs::read(root.join("seed.sqlite-wal")).unwrap();
                assert!(!wal.is_empty());
                fs::write(old.join("library.sqlite-wal"), wal).unwrap();
            } else {
                db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
                    .unwrap();
            }
            fs::copy(&seed, old.join(DB)).unwrap();
            drop(db);
            let contents = || {
                fs::read_dir(&old)
                    .unwrap()
                    .map(|f| {
                        let f = f.unwrap();
                        (f.file_name(), fs::read(f.path()).unwrap())
                    })
                    .collect::<std::collections::BTreeMap<_, _>>()
            };
            let before = contents();
            let info = review(&old, &new).unwrap();
            assert!(contents() == before, "inspection changed the source");
            assert_eq!(fs::read_dir(&parent).unwrap().count(), 0);
            create(&new, Some((&old, info)), |_, _| {}).unwrap();
            assert!(contents() == before, "copy changed the source");
            assert!(matches!(
                source_status(&old, &new),
                Ok(SourceStatus::Unchanged(_))
            ));
            assert!(contents() == before, "comparison changed the source");
            assert_eq!(fs::read_dir(&parent).unwrap().count(), 1);
            let copied = open_source(&new).unwrap();
            let pins: String = copied
                .query_row(
                    "SELECT value FROM settings WHERE key='sidebar_avatars'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(pins, "[23]");
        }
    }

    #[test]
    fn trial_estimate_separates_logical_images_from_the_database_reserve() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        #[cfg(unix)]
        let root = root.canonicalize().unwrap();
        let old = root.join(NEW_ID);
        let parent = root.join("trial");
        let new = parent.join("uno-live");
        fs::create_dir(&old).unwrap();
        fs::create_dir(&parent).unwrap();
        Connection::open(old.join(DB))
            .unwrap()
            .execute_batch(
                "PRAGMA user_version=1; CREATE TABLE products(booth_id TEXT);
             INSERT INTO products VALUES ('1234'),('5678');",
            )
            .unwrap();
        let database = fs::metadata(old.join(DB)).unwrap().len();
        for dir in ["thumbs", "previews", "hero_images/sets", "project_thumbs"] {
            fs::create_dir_all(old.join(dir)).unwrap();
            fs::write(old.join(dir).join("test.png"), b"image").unwrap();
        }
        fs::write(old.join("other.txt"), b"not copied").unwrap();
        let mut info = review(&old, &new).unwrap();
        assert_eq!((info.products, info.files, info.image_bytes), (2, 5, 20));
        assert_eq!(info.bytes, 2 * database + 20);
        assert_eq!(
            info.shortfall_bytes(),
            info.bytes.saturating_sub(info.available_bytes)
        );
        info.available_bytes = u64::MAX;
        assert_eq!(info.shortfall_bytes(), 0);
        info.available_bytes = info.bytes;
        assert_eq!(info.shortfall_bytes(), 0);
        info.available_bytes -= 1;
        assert_eq!(info.shortfall_bytes(), 1);
        assert_eq!(
            create(&new, Some((&old, info)), |_, _| panic!("unexpected copy")),
            Err(LOW_SPACE)
        );
        assert_eq!(fs::read_dir(parent).unwrap().count(), 0);
    }

    #[cfg(debug_assertions)]
    #[test]
    fn trial_test_cap_can_only_reduce_free_space_and_rejects_unsafe_inputs() {
        let root = tempfile::tempdir().unwrap();
        let parent = root.path();
        let limit = parent.join(".test-free-bytes");
        let measured = || capped_free_space(parent, 50);
        assert_eq!(measured(), Ok(50));
        fs::write(&limit, "0\n").unwrap();
        assert_eq!(measured(), Ok(0));
        // A matching file beside an ordinary destination must have no effect.
        assert!(free_space(&parent.join("uno-live")).unwrap() > 0);
        fs::write(&limit, " 23\r\n").unwrap();
        assert_eq!(measured(), Ok(23));
        fs::write(&limit, u64::MAX.to_string()).unwrap();
        assert_eq!(measured(), Ok(50));
        for text in [
            "",
            "-1",
            "+1",
            "1.5",
            "12\n13",
            "18446744073709551616",
            &"0".repeat(65),
        ] {
            fs::write(&limit, text).unwrap();
            assert!(measured().is_err());
        }
        fs::write(&limit, b"10").unwrap();
        let alias = parent.join("linked");
        fs::hard_link(&limit, &alias).unwrap();
        assert_eq!(measured(), Err(UNSAFE));
        assert_eq!(fs::read(&alias).unwrap(), b"10");
        #[cfg(unix)]
        {
            fs::remove_file(&limit).unwrap();
            std::os::unix::fs::symlink(&alias, &limit).unwrap();
            assert_eq!(measured(), Err(UNSAFE));
        }
    }
}
