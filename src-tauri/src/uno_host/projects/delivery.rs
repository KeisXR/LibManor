//! Read-only evidence for "Import 後に照合". Neither a path nor a launch
//! authorization is retained in the UI receipt. A new host starts a new session.
use super::{current_scan, entry_hint, indexed_entries, jobs, store, visible_project};
use crate::asset_set_import::AssetSetImportSelection;
use crate::unity_handoff::cache::stamp;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, path::Path, sync::LazyLock};
use tauri::AppHandle;

fn key(project: &str, booth: &str, path: &str, stamp: &str, entry: &str) -> String {
    static SESSION: LazyLock<String> = LazyLock::new(crate::mcp_api::generate_token);
    let mut hash = Sha256::new();
    for value in [SESSION.as_str(), project, booth, path, stamp, entry] {
        hash.update((value.len() as u64).to_le_bytes());
        hash.update(value.as_bytes());
    }
    format!("{:x}", hash.finalize())
}

pub(in crate::uno_host) fn annotate(
    result: &mut Value,
    project: &str,
    files: &[AssetSetImportSelection],
    stamps: &[Option<String>],
) {
    let Some(reports) = result["packages"].as_array_mut() else {
        return;
    };
    if files.len() != stamps.len()
        || files.iter().map(|f| f.entries.len()).sum::<usize>() != reports.len()
    {
        return;
    }
    let mut rows = reports.iter_mut();
    for (file, stamp) in files.iter().zip(stamps) {
        for (entry, report) in file.entries.iter().zip(rows.by_ref()) {
            if let Some(stamp) = stamp {
                report["deliveryKey"] =
                    json!(key(project, &file.booth_id, &file.path, stamp, entry));
            }
        }
    }
}

pub(super) struct Sources {
    time: i64,
    files: HashSet<(String, String)>,
}

// Only select from the current scan's unambiguous, registered local files.
// No UI-provided path is ever opened. Ordinary project scans do no extra I/O.
pub(super) fn requested(req: &Value, result: &Value) -> Option<Sources> {
    let ids = req.get("deliveryProducts")?.as_array()?;
    if ids.is_empty() || ids.len() > 256 || result["stale"] != false || result["complete"] != true {
        return None;
    }
    let ids: HashSet<_> = ids.iter().map(Value::as_str).collect::<Option<_>>()?;
    let mut files = HashSet::new();
    for product in result["products"].as_array()? {
        let booth = product["boothId"].as_str()?;
        if !ids.contains(booth) {
            continue;
        }
        for item in product["packages"].as_array()? {
            if item["loose"] != false || item["file"].as_str().is_none_or(str::is_empty) {
                continue;
            }
            let path = item["sourcePath"].as_str()?;
            if crate::uno_host::files::local_unity_path(path) {
                files.insert((booth.to_owned(), path.to_owned()));
            }
        }
    }
    (!files.is_empty()).then_some(Sources {
        time: result["scannedAt"].as_i64()?,
        files,
    })
}

fn check_file(
    db: &rusqlite::Connection,
    id: &str,
    booth: &str,
    path: &str,
    out: &mut Value,
) -> Result<(), String> {
    let source = Path::new(path);
    let Some(before) = stamp(source) else {
        return Ok(());
    };
    let entries = indexed_entries(db, id, booth, path)?;
    let verified = store::project_entry_verdicts(db, id, booth, source, &entries)?;
    if stamp(source).as_ref() != Some(&before) {
        return Ok(());
    }
    for entry in entries {
        if let Some(hit) = verified.get(&entry) {
            let tag = key(id, booth, path, &before, &entry);
            out[tag] = entry_hint(hit);
        }
    }
    Ok(())
}

pub(super) fn lookup(app: &AppHandle, id: &str, sources: Sources) -> Option<Value> {
    let project = visible_project(app, id).ok()?;
    let before = current_scan(app, &project).ok()??;
    if !before.complete || before.scanned_at != sources.time {
        return None;
    }
    let mut out = json!({});
    jobs::read(app, |db| {
        for (booth, path) in sources.files {
            check_file(db, id, &booth, &path, &mut out)?;
        }
        Ok(())
    })
    .ok()?;
    (current_scan(app, &project).ok()? == Some(before)).then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn receipts_match_only_the_inspected_entry_in_the_same_source_and_project() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("cape.zip");
        std::fs::write(&file, b"cape").unwrap();
        let path = file.to_str().unwrap();
        let time = std::fs::metadata(&file)
            .unwrap()
            .modified()
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;
        let db = store::open_memory();
        let entries = ["A/Body.unitypackage", "B/Body.unitypackage"];
        for (i, entry) in entries.iter().enumerate() {
            db.execute("INSERT INTO packages (id,source_path,entry,size,modified,booth_id,file_count,complete,failed,loose)
                VALUES (?1,?2,?3,4,?4,'11',2,1,0,0)", rusqlite::params![i as i64 + 1, path, entry, time]).unwrap();
        }
        db.execute_batch(
            "INSERT INTO project_packages VALUES
            ('p',1,2,2,0,NULL,2,2,2,0,0),('p',2,2,0,0,NULL,0,0,0,0,0);",
        )
        .unwrap();
        let mut review = json!({"packages":[{},{}]});
        let files = [AssetSetImportSelection {
            booth_id: "11".into(),
            path: path.into(),
            entries: entries.iter().rev().map(|e| e.to_string()).collect(),
        }];
        let original = stamp(&file).unwrap();
        annotate(&mut review, "p", &files, &[Some(original.clone())]);
        let mut matches = json!({});
        check_file(&db, "p", "11", path, &mut matches).unwrap();
        let tags = &review["packages"];
        assert_eq!(matches[tags[0]["deliveryKey"].as_str().unwrap()], "missing");
        assert_eq!(
            matches[tags[1]["deliveryKey"].as_str().unwrap()],
            "installed"
        );
        for k in [
            key("p", "11", path, &original, "Body.unitypackage"),
            key("q", "11", path, &original, entries[0]),
            key("p", "12", path, &original, entries[0]),
            key("p", "11", "other.zip", &original, entries[0]),
            key("p", "11", path, "new", entries[0]),
        ] {
            assert!(matches.get(k).is_none());
        }
        assert!(!review.to_string().contains("cape.zip"));
        std::fs::write(&file, b"replacement").unwrap();
        let mut changed = json!({});
        check_file(&db, "p", "11", path, &mut changed).unwrap();
        assert_eq!(changed, json!({}));
    }

    #[test]
    fn absent_stamps_do_not_shift_later_entries_and_partial_scans_have_no_receipt_results() {
        let mut review = json!({"packages":[{},{}]});
        let files = ["a", "b"].map(|path| AssetSetImportSelection {
            booth_id: "11".into(),
            path: path.into(),
            entries: vec![String::new()],
        });
        annotate(&mut review, "p", &files, &[None, Some("s".into())]);
        assert!(review["packages"][0].get("deliveryKey").is_none());
        assert_eq!(
            review["packages"][1]["deliveryKey"],
            key("p", "11", "b", "s", "")
        );
        let file = std::env::temp_dir().join("registered.unitypackage");
        let mut data = json!({"scannedAt":101,"complete":true,"stale":false,"products":[
            {"boothId":"11","packages":[{"sourcePath":file,"file":"registered.unitypackage","loose":false}]}]});
        let request = json!({"deliveryProducts":["11"]});
        assert_eq!(requested(&request, &data).unwrap().files.len(), 1);
        assert!(requested(&json!({"deliveryProducts":["12"]}), &data).is_none());
        assert!(requested(&json!({"deliveryProducts":[file]}), &data).is_none());
        data["complete"] = json!(false);
        assert!(requested(&request, &data).is_none());
        data["complete"] = json!(true);
        data["stale"] = json!(true);
        assert!(requested(&request, &data).is_none());
    }
}
