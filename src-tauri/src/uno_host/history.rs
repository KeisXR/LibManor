//! Read a *published* 2.x history index, never open the recording engine:
//! Store::open can recover pending work and ProjectRegistry::load creates a backup.
//! The main profile and the project both come from the host, not the request.
use super::{AppHandle, pictures, projects};
use crate::local_history_registry::{
    self as registry, ImportLedger, ProjectRegistry, ProjectTrackingState, TrackedProjectRecord,
};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use tauri::Manager;

mod compare;
pub(super) mod recovery;
pub(super) mod work;

pub(super) struct Source(pub PathBuf);

const LOCAL: &str = "この PC のローカルドライブにある、リンクを経由しない履歴だけを表示できます。";
const REGISTRY: &str =
    "履歴の登録を確認できません。通常版の「改変履歴」で登録状態を確認してください。";
const BINDING: &str =
    "保存先が見つからないか、登録時と異なります。通常版で保存先と紐付けを確認してください。";
const INDEX: &str =
    "履歴の索引と最新の記録を照合できません。通常版で履歴を確認してから読み直してください。";
const BUSY: &str =
    "通常版で記録中か、索引の更新が完了していません。しばらくしてから読み直してください。";
const LIMIT: u32 = 20;
type Result<T> = std::result::Result<T, &'static str>;

pub(super) async fn page(
    app: &AppHandle,
    id: String,
    backups: bool,
    offset: u32,
    comparison: &Value,
    trial: Option<&Path>,
) -> std::result::Result<Value, String> {
    let request = serde_json::from_value::<Option<compare::Request>>(comparison.clone())
        .map_err(|_| compare::STALE)?;
    let original = app.try_state::<Source>().ok_or(REGISTRY)?;
    let data = trial.unwrap_or(&original.0).to_owned();
    let private = trial.is_some();
    let app = app.clone();
    tokio::task::spawn_blocking(move || {
        let project = projects::visible_project(&app, &id)?;
        if private {
            work::check_reader(&app, &data, Path::new(&project.path))?;
        }
        let progress = request.as_ref().map(|_| {
            let job = crate::progress::ProgressGuard::new(app.clone(), "projectHistory");
            job.update(0, 1, "変更点を確認しています");
            job
        });
        let result = read(
            &data,
            Path::new(&project.path),
            backups,
            offset,
            request.as_ref(),
        );
        if let Some(job) = progress {
            if result
                .as_ref()
                .is_ok_and(|v| v["timeline"]["comparison"].is_object())
            {
                job.done_with(1, "変更点を確認しました");
            } else {
                job.fail("変更点を確認できませんでした");
            }
        }
        let mut page = result.map_err(str::to_owned)?;
        if private {
            page["trialHistory"] = json!(true);
        }
        Ok(page)
    })
    .await
    .map_err(|_| REGISTRY.to_string())?
}

// Reject UNC, device namespaces and mapped shares *before* checking metadata.
// Walk from the volume down to avoid traversing an ancestor junction first.
pub(crate) fn local(path: &Path) -> Result<()> {
    use std::path::Component;
    #[cfg(windows)]
    {
        use std::path::Prefix;
        let Some(Component::Prefix(p)) = path.components().next() else {
            return Err(LOCAL);
        };
        let Prefix::Disk(letter) = p.kind() else {
            return Err(LOCAL);
        };
        let volume = [letter as u16, b':' as u16, b'\\' as u16, 0];
        // SAFETY: the UTF-16 drive root has a trailing NUL and lives through this call.
        let kind =
            unsafe { windows_sys::Win32::Storage::FileSystem::GetDriveTypeW(volume.as_ptr()) };
        if !matches!(kind, 2 | 3 | 6) {
            return Err(LOCAL);
        }
    }
    if !path.is_absolute()
        || path.components().any(|part| match part {
            Component::ParentDir => true,
            Component::Normal(component) => component.to_string_lossy().contains(':'),
            _ => false,
        })
    {
        return Err(LOCAL);
    }
    let mut dir = PathBuf::new();
    for component in path.components() {
        dir.push(component);
        if matches!(component, Component::Normal(_)) && !pictures::real(&dir, true) {
            return Err(LOCAL);
        }
    }
    Ok(())
}

pub(crate) fn bytes(path: &Path, limit: u64) -> Result<Vec<u8>> {
    if !pictures::real(path, false) {
        return Err(REGISTRY);
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .and_then(|file| file.take(limit + 1).read_to_end(&mut bytes))
        .map_err(|_| REGISTRY)?;
    if bytes.len() as u64 > limit {
        return Err(REGISTRY);
    }
    Ok(bytes)
}

// Even an existence check must not dereference a link to a network location.
pub(crate) fn present(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(REGISTRY),
    }
}

fn record<T: serde::de::DeserializeOwned>(data: &Path, name: &str) -> Result<Option<T>> {
    let file = data.join(name);
    if !present(&file)? {
        if [".bak", ".prev", ".initialized"]
            .iter()
            .any(|suffix| present(&data.join(format!("{name}{suffix}"))).unwrap_or(true))
            || name == registry::PROJECTS_REGISTRY_FILE
                && present(&data.join("history_roots.json"))?
        {
            return Err(REGISTRY);
        }
        return Ok(None);
    }
    serde_json::from_slice(&bytes(&file, 16 * 1024 * 1024)?)
        .map(Some)
        .map_err(|_| REGISTRY)
}

fn utc(stamp: &str) -> Option<String> {
    chrono::DateTime::parse_from_rfc3339(stamp)
        .ok()
        .map(|d| d.to_utc().to_rfc3339())
}

fn capture_reason(reason: &str) -> Option<&str> {
    match reason {
        "initial" | "before_import" | "manual" | "on_exit" | "on_resume" | "working_backup"
        | "saved_backup" | "unsaved_material" => Some(reason),
        _ => None,
    }
}

fn capture_warning(record: &TrackedProjectRecord) -> bool {
    record.last_error.is_some() || record.backup.backup_warning.is_some()
}

fn unresolved(data: &Path, tracked: &TrackedProjectRecord) -> Result<usize> {
    let Some(ledger) = record::<ImportLedger>(data, registry::IMPORT_LEDGER_FILE)? else {
        return Ok(0);
    };
    ledger.validate().map_err(|_| REGISTRY)?;
    Ok(ledger
        .unresolved()
        .iter()
        .filter(|entry| {
            entry.tracking_id.as_ref() == Some(&tracked.tracking_id)
                && registry::path_norm_key(&entry.project_path)
                    == registry::path_norm_key(&tracked.project_path)
        })
        .count())
}

fn read(
    data: &Path,
    project: &Path,
    backups: bool,
    offset: u32,
    comparison: Option<&compare::Request>,
) -> Result<Value> {
    let empty = json!({"state":"untracked"});
    local(data.parent().ok_or(LOCAL)?)?;
    if !present(data)? {
        return Ok(empty);
    }
    local(data)?;
    let Some(reg) = record::<ProjectRegistry>(data, registry::PROJECTS_REGISTRY_FILE)? else {
        return Ok(empty);
    };
    reg.validate().map_err(|_| REGISTRY)?;
    let key = registry::path_norm_key(project.to_str().ok_or(REGISTRY)?);
    let Some(rec) = reg.find_by_path(&key) else {
        return Ok(empty);
    };
    if matches!(
        rec.state,
        ProjectTrackingState::NeedsRelink | ProjectTrackingState::Initializing
    ) {
        return Ok(json!({"state":rec.state}));
    }
    local(project)?;
    local(&project.join("ProjectSettings"))?;
    let settings = project.join("ProjectSettings/ProjectSettings.asset");
    if present(&settings).map_err(|_| LOCAL)? && !pictures::real(&settings, false) {
        return Err(LOCAL);
    }
    let current = registry::compute_fingerprint(project);
    if current.dir_file_id.is_none()
        || current.dir_file_id != rec.fingerprint.dir_file_id
        || !rec.fingerprint.matches(&current)
    {
        return Ok(json!({"state":"needs_relink"}));
    }
    let mut result = json!({
        "state":rec.state,
        "lastCapturedAt":rec.last_captured_at.as_deref().and_then(utc),
        "lastBackupAt":rec.backup.last_backup_at.as_deref().and_then(utc),
        "captureWarning":capture_warning(rec),
        "recoveryPending":rec.backup_recovery_pending,
        "unresolved":unresolved(data, rec).ok()
    });
    match indexed(rec, backups, offset, comparison) {
        Ok(points) => result["timeline"] = points,
        Err(reason) => result["warning"] = json!(reason),
    }
    Ok(result)
}

fn text(path: &Path) -> Result<String> {
    String::from_utf8(bytes(path, 192).map_err(|_| INDEX)?)
        .map(|s| s.trim().to_owned())
        .map_err(|_| INDEX)
}

fn clean_index(db: &Path) -> Result<()> {
    for name in ["history.sqlite-wal", "history.sqlite-journal"] {
        let side = db.with_file_name(name);
        match fs::symlink_metadata(&side) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Ok(m) if pictures::real(&side, false) && m.len() == 0 => {}
            _ => return Err(BUSY),
        }
    }
    Ok(())
}

// Git maintenance can pack the catalog ref. A loose ref always takes
// precedence, including when it is unreadable or still being updated.
fn catalog_oid(repo: &Path) -> Result<String> {
    local(repo).map_err(|_| INDEX)?;
    let mut refs = repo.to_owned();
    for dir in ["refs", "libmanor"] {
        refs.push(dir);
        if !present(&refs).map_err(|_| INDEX)? {
            break;
        }
        local(&refs).map_err(|_| INDEX)?;
        if dir == "libmanor" {
            let catalog = refs.join("catalog");
            if present(&catalog).map_err(|_| INDEX)? {
                return text(&catalog);
            }
        }
    }
    let packed = bytes(&repo.join("packed-refs"), 8 * 1024 * 1024).map_err(|_| INDEX)?;
    let mut matches = std::str::from_utf8(&packed)
        .map_err(|_| INDEX)?
        .lines()
        .filter_map(|line| line.strip_suffix(" refs/libmanor/catalog"));
    let oid = matches.next().ok_or(INDEX)?;
    if matches.next().is_some() {
        return Err(INDEX);
    }
    Ok(oid.to_owned())
}

fn indexed(
    rec: &TrackedProjectRecord,
    backups: bool,
    offset: u32,
    comparison: Option<&compare::Request>,
) -> Result<Value> {
    with_index(rec, |conn, store_id, oid| {
        let mut reply = query(conn, store_id, oid, backups, offset).map_err(|_| INDEX)?;
        if let Some(request) = comparison {
            let changes = compare::changes(conn, request, &reply, backups)?;
            reply["comparison"] = changes;
        }
        Ok(reply)
    })
}

// Use the same bound, published snapshot as the timeline. The overview
// neither orders points nor materializes a page for each tracked project.
fn overview_counts(rec: &TrackedProjectRecord) -> Result<(u32, u32)> {
    with_index(rec, |conn, store_id, oid| {
        let counts = totals(conn, store_id, oid, false).map_err(|_| INDEX)?;
        Ok((counts.total - counts.working, counts.working))
    })
}

fn with_index<T>(
    rec: &TrackedProjectRecord,
    read: impl FnOnce(&Connection, &str, &str) -> Result<T>,
) -> Result<T> {
    let store = Path::new(rec.store_path.as_ref().ok_or(BINDING)?);
    let binding = rec.store_binding.as_ref().ok_or(BINDING)?;
    local(store)?;
    if registry::read_dir_file_id(store).as_ref() != Some(&binding.directory_id) {
        return Err(BINDING);
    }
    let identity: Value =
        serde_json::from_slice(&bytes(&store.join("store.json"), 65536).map_err(|_| BINDING)?)
            .map_err(|_| BINDING)?;
    if identity["format"] != 1
        || binding.store_id.is_empty()
        || identity["store_id"] != binding.store_id
    {
        return Err(BINDING);
    }

    let repo = store.join("repo.git");
    let index = store.join("index");
    local(&index).map_err(|_| INDEX)?;
    let oid = catalog_oid(&repo)?;
    if !matches!(oid.len(), 40 | 64) || !oid.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(INDEX);
    }
    let current = index.join("CURRENT");
    let name = text(&current)?;
    let Some((generation, suffix)) = name.strip_prefix("gen-").and_then(|s| s.split_once('-'))
    else {
        return Err(INDEX);
    };
    if generation.parse::<u64>().is_err()
        || suffix.len() != 32
        || !suffix.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(INDEX);
    }
    let folder = index.join(&name);
    local(&folder).map_err(|_| INDEX)?;
    let file = folder.join("history.sqlite");
    if !pictures::real(&file, false) {
        return Err(INDEX);
    }
    // Read only the existing, checkpointed, version-1 index. Even a regular
    // read-only SQLite connection could create -shm/-wal on the original.
    clean_index(&file)?;
    let mut uri = tauri::Url::from_file_path(&file).map_err(|_| INDEX)?;
    uri.set_query(Some("mode=ro&immutable=1"));
    let conn = Connection::open_with_flags(
        uri.as_str(),
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(|_| INDEX)?;
    let reply = read(&conn, &binding.store_id, &oid)?;
    drop(conn);
    clean_index(&file)?;
    if text(&current)? != name
        || catalog_oid(&repo)? != oid
        || registry::read_dir_file_id(store).as_ref() != Some(&binding.directory_id)
    {
        return Err(BUSY);
    }
    Ok(reply)
}

struct IndexTotals {
    generation: i64,
    total: u32,
    working: u32,
    earliest: Option<i64>,
}

fn totals(
    conn: &Connection,
    store_id: &str,
    oid: &str,
    backups: bool,
) -> rusqlite::Result<IndexTotals> {
    conn.execute_batch(
        "PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY;",
    )?;
    let schema: i64 = conn.query_row(
        "SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('index_state','points') AND rootpage>0",
        [], |row| row.get(0))?;
    if schema != 2 {
        return Err(rusqlite::Error::InvalidQuery);
    }
    let (generation, total): (i64, u32) = conn.query_row(
        "SELECT generation,point_count FROM index_state WHERE schema=1 AND store_id=?1 AND catalog_oid=?2 AND (SELECT count(*) FROM index_state)=1",
        [store_id,oid], |row| Ok((row.get(0)?,row.get(1)?)))?;
    let (count, working, earliest): (u32, u32, Option<i64>) = conn.query_row(
        "SELECT count(*),count(*) FILTER(WHERE reason='working_backup'),
        min(created_generation) FILTER(WHERE ?1 OR reason!='working_backup') FROM points",
        [backups],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    if generation < 0 || total != count {
        return Err(rusqlite::Error::InvalidQuery);
    }
    Ok(IndexTotals {
        generation,
        total,
        working,
        earliest,
    })
}

fn query(
    conn: &Connection,
    store_id: &str,
    oid: &str,
    backups: bool,
    offset: u32,
) -> rusqlite::Result<Value> {
    let IndexTotals {
        generation,
        total,
        working,
        earliest,
    } = totals(conn, store_id, oid, backups)?;
    if offset > total {
        return Err(rusqlite::Error::InvalidQuery);
    }
    let mut query = conn.prepare(
        "SELECT created_generation, captured_at, reason, protected FROM points
         WHERE (reason='working_backup')=?1
         ORDER BY created_generation DESC,point_id DESC LIMIT ?2 OFFSET ?3",
    )?;
    let pages = query.query_map(rusqlite::params![backups,LIMIT,offset], |row| {
        let at: String = row.get(1)?;
        let reason: String = row.get(2)?;
        let reason = capture_reason(&reason).unwrap_or("unknown");
        let created: i64 = row.get(0)?;
        if !(0..=generation).contains(&created) {
            return Err(rusqlite::Error::InvalidQuery);
        }
        Ok(json!({"generation":created, "at":utc(&at), "reason":reason, "protected":row.get::<_,bool>(3)?,
            "older":earliest.is_some_and(|old| old < created)}))
    })?.collect::<rusqlite::Result<Vec<_>>>()?;
    use sha2::{Digest, Sha256};
    let revision = format!(
        "{:x}",
        Sha256::digest(format!("{store_id}:{oid}").as_bytes())
    );
    Ok(
        json!({"generation":generation,"revision":revision,"points":pages,"history":total-working,"backups":working}),
    )
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    fn read(data: &Path, project: &Path, backups: bool, offset: u32) -> Result<Value> {
        super::read(data, project, backups, offset, None)
    }

    #[test]
    fn history_view_reads_only_the_bound_index_without_creating_sidecars() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("desktop");
        let project = dir.path().join("Avatar");
        let store = dir.path().join("履歴 #1");
        let index = store.join("index");
        let folder = format!("gen-00000001-{}", "a".repeat(32));
        let path = index.join(&folder);
        let refs = store.join("repo.git/refs/libmanor");
        for path in [&data, &path, &refs, &project.join("ProjectSettings")] {
            fs::create_dir_all(path).unwrap();
        }
        assert_eq!(
            read(&data, &project, false, 0).unwrap()["state"],
            "untracked"
        );
        let row = json!({
            "trackingId":"tracker","projectPath":project,"displayName":"Avatar",
            "fingerprint": registry::compute_fingerprint(&project),
            "storePath":store,"storeBinding":{"storeId":"test","directoryId":registry::read_dir_file_id(&store)},
            "state":"paused","unityWasRunning":false, "backupRecoveryPending":true,
            "lastError":"sensitive"
        });
        let tracked: TrackedProjectRecord = serde_json::from_value(row.clone()).unwrap();
        let registry_file = data.join(registry::PROJECTS_REGISTRY_FILE);
        fs::write(
            &registry_file,
            json!({"version":1,"projects":[row]}).to_string(),
        )
        .unwrap();
        fs::write(
            store.join("store.json"),
            r#"{"format":1,"store_id":"test"}"#,
        )
        .unwrap();
        fs::write(index.join("CURRENT"), &folder).unwrap();
        let oid = "b".repeat(40);
        fs::write(refs.join("catalog"), &oid).unwrap();
        let file = path.join("history.sqlite");
        let conn = Connection::open(&file).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE index_state(store_id,schema,catalog_oid,generation,point_count);
             CREATE TABLE points(point_id,created_generation,captured_at,reason,protected);",
        )
        .unwrap();
        conn.execute("INSERT INTO index_state VALUES ('test',1,?1,22,22)", [&oid])
            .unwrap();
        for n in 1..=22 {
            let reason = if n == 2 { "working_backup" } else { "manual" };
            conn.execute(
                "INSERT INTO points VALUES (?1,?1,'2026-12-25T02:00:00Z',?2,1)",
                rusqlite::params![n, reason],
            )
            .unwrap();
        }
        drop(conn);
        let before = fs::read(&file).unwrap();
        assert_eq!(overview_counts(&tracked), Ok((21, 1)));
        let value = read(&data, &project, false, 0).unwrap();
        assert_eq!(value["state"], "paused");
        assert_eq!(value["captureWarning"], true);
        assert!(!value.to_string().contains("sensitive"));
        assert!(!value.to_string().contains("Avatar"));
        let timeline = &value["timeline"];
        assert_eq!(timeline["history"], 21, "{value}");
        assert_eq!(timeline["backups"], 1);
        assert_eq!(timeline["points"].as_array().unwrap().len(), 20);
        assert_eq!(timeline["points"][0]["generation"], 22);
        assert_eq!(
            read(&data, &project, false, 20).unwrap()["timeline"]["points"][0]["generation"],
            1
        );
        assert_eq!(
            read(&data, &project, true, 0).unwrap()["timeline"]["points"][0]["generation"],
            2
        );
        assert_eq!(before, fs::read(&file).unwrap());
        assert_eq!(fs::read_dir(&path).unwrap().count(), 1);
        assert_eq!(fs::read_dir(&data).unwrap().count(), 1);
        fs::write(refs.join("catalog"), "c".repeat(40)).unwrap();
        fs::write(
            store.join("repo.git/packed-refs"),
            format!("{oid} refs/libmanor/catalog\n"),
        )
        .unwrap();
        assert_eq!(read(&data, &project, false, 0).unwrap()["warning"], INDEX);
        assert_eq!(overview_counts(&tracked), Err(INDEX));
        fs::remove_file(refs.join("catalog")).unwrap();
        assert_eq!(
            read(&data, &project, false, 0).unwrap()["timeline"]["history"],
            21
        );
        fs::write(refs.join("catalog"), &oid).unwrap();
        fs::write(index.join("CURRENT"), "../other").unwrap();
        assert_eq!(read(&data, &project, false, 0).unwrap()["warning"], INDEX);
        fs::write(index.join("CURRENT"), &folder).unwrap();
        fs::write(path.join("history.sqlite-wal"), b"pending").unwrap();
        assert_eq!(read(&data, &project, false, 0).unwrap()["warning"], BUSY);
        assert_eq!(overview_counts(&tracked), Err(BUSY));
        fs::write(
            store.join("store.json"),
            r#"{"format":1,"store_id":"other"}"#,
        )
        .unwrap();
        assert_eq!(read(&data, &project, false, 0).unwrap()["warning"], BINDING);
        assert_eq!(overview_counts(&tracked), Err(BINDING));
        fs::write(
            &registry_file,
            json!({"version":1,"projects":[row,row]}).to_string(),
        )
        .unwrap();
        assert_eq!(read(&data, &project, false, 0).unwrap_err(), REGISTRY);
    }
}
