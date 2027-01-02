//! Files tab imports with no product. A row is a hint, not authorization:
//! recheck the configured root, registration, exact path and change stamp
//! before both listing packages and preparing a review.
use super::{AppHandle, AppState, api, database, files};
use crate::{db, file_browser, library_files, unity_import};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::Path;

const CHANGED: &str = "保存先かファイルが変わりました。ファイルタブから選び直してください。";

struct Folder<'a> {
    root: &'a str,
    remote: bool,
    reserved: HashSet<String>,
}

impl<'a> Folder<'a> {
    fn new(
        state: &AppState,
        folder: &Path,
        library: Option<&'a str>,
        remote: Option<&'a str>,
    ) -> Option<Self> {
        let (root, remote) = match (library, remote) {
            (Some(root), _) if folder.starts_with(root) => (root, false),
            (_, Some(root)) if folder.starts_with(root) => (root, true),
            _ => return None,
        };
        let reserved = db::reserved_library_names(
            &*database(state).ok()?,
            folder,
            remote.then(|| Path::new(root)),
        )
        .ok()?;
        Some(Self {
            root,
            remote,
            reserved,
        })
    }

    fn source(&self, name: &str, stamp: Option<&str>) -> Option<Value> {
        let stamp = stamp?;
        if stamp.is_empty()
            || self.reserved.contains(&name.to_lowercase())
            || !crate::extension_library::is_unity_openable(name)
        {
            return None;
        }
        Some(json!({"root":self.root,"remote":self.remote,"stamp":stamp}))
    }
}

pub(super) fn directory(state: &AppState, listing: file_browser::DirListing) -> Value {
    let mut result = json!(listing);
    if listing.truncated {
        return result;
    }
    if let Some(folder) = Folder::new(
        state,
        Path::new(&listing.path),
        listing.library.as_deref(),
        listing.remote.as_deref(),
    ) {
        for (i, entry) in listing.entries.iter().enumerate() {
            if entry.kind == file_browser::EntryKind::File
                && entry.unity_product.is_none()
                && let Some(source) = folder.source(&entry.name, entry.stamp.as_deref())
            {
                result["entries"][i]["librarySource"] = source;
            }
        }
    }
    result
}

fn safe_entry(path: &str) -> bool {
    !path.contains('\\') && path.split('/').all(|p| !matches!(p, "" | "." | ".."))
}

pub(super) fn archive(
    state: &AppState,
    requested: &str,
    listing: file_browser::ZipListing,
) -> Value {
    let mut result = json!(listing);
    let path = Path::new(&listing.path);
    if listing.truncated || path != Path::new(requested) {
        return result;
    }
    let mut targets = HashSet::new();
    for entry in &listing.entries {
        if !entry.dir
            && (entry.unity_loose || entry.path.to_ascii_lowercase().ends_with(".unitypackage"))
            && (!safe_entry(&entry.path) || !targets.insert(entry.path.as_str()))
        {
            return result;
        }
    }
    if !targets.is_empty()
        && let (Some(parent), Some(name)) =
            (path.parent(), path.file_name().and_then(|n| n.to_str()))
        && let Some(folder) = Folder::new(
            state,
            parent,
            listing.library.as_deref(),
            listing.remote.as_deref(),
        )
        && let Some(source) = folder.source(name, listing.stamp.as_deref())
    {
        result["librarySource"] = source;
    }
    result
}

fn valid_request(req: &Value) -> bool {
    let unsupported = [
        "id",
        "unlinked",
        "remoteSource",
        "checkFolder",
        "reveal",
        "fileNameOpen",
    ];
    if unsupported.iter().any(|key| req.get(key).is_some())
        || req.get("useAssociation").is_some_and(|v| v != false)
        || req["stamp"].as_str().is_none_or(str::is_empty)
        || req["stamp"] != req["librarySource"]["stamp"]
    {
        return false;
    }
    if req.get("direct").is_some_and(|v| v != false) {
        // Only an explicit Unity window chosen for a local file. verify()
        // checks the root, registration, stamp and remote flag independently.
        if req["direct"] != true
            || req["op"] != "inspect"
            || req["librarySource"]["remote"] != false
            || !req["target"].is_object()
        {
            return false;
        }
    }
    match req["op"].as_str() {
        Some("packages") => req.get("projectId").is_none() && req["target"].is_null(),
        // inspection_scope and desktop_review check any explicit project.
        Some("inspect") => req.get("entries").is_some() && req.get("entry").is_none(),
        _ => false,
    }
}

fn verify(
    app: &AppHandle,
    root: &Path,
    state: &AppState,
    req: &Value,
    raw: &str,
) -> Result<(), String> {
    let (library, remote) = api::library_roots(app)?;
    let path = file_browser::requested_path(raw, "").map_err(|_| CHANGED)?;
    if path.to_str() != Some(raw) || file_browser::resolve(&path).ok().as_ref() != Some(&path) {
        return Err(CHANGED.into());
    }
    let parent = path.parent().ok_or(CHANGED)?;
    let local = file_browser::optional_root(&library);
    let shared = if req["librarySource"]["remote"] == true {
        files::validate_remote(app, root, &remote)?;
        crate::remote_sync::validate_remote_folder(&remote, &library)?;
        file_browser::optional_root(&remote)
    } else {
        None
    };
    let folder = Folder::new(
        state,
        parent,
        local.as_deref().and_then(Path::to_str),
        shared.as_deref().and_then(Path::to_str),
    )
    .ok_or(CHANGED)?;
    let name = path.file_name().and_then(|n| n.to_str()).ok_or(CHANGED)?;
    let file = path.clone();
    let stamp = library_files::wait_for(file_browser::LIST_TIMEOUT, move || {
        let meta = std::fs::symlink_metadata(&file).ok()?;
        file_browser::file_stamp(&file, &meta)
    })
    .flatten();
    if folder.source(name, stamp.as_deref()).as_ref() != Some(&req["librarySource"]) {
        return Err(CHANGED.into());
    }
    Ok(())
}

fn complete(list: &unity_import::UnityPackageList, selection: Option<&[String]>) -> bool {
    let mut entries = HashSet::new();
    !list.truncated
        && list.packages.iter().all(|item| {
            let valid = match list.kind {
                "loose" | "package" => item.entry.is_empty(),
                "zip" | "looseZip" => safe_entry(&item.entry),
                _ => false,
            };
            valid && entries.insert(item.entry.as_str())
        })
        && selection.is_none_or(|selected| {
            !selected.is_empty()
                && selected
                    .iter()
                    .all(|entry| entries.contains(entry.as_str()))
        })
}

pub(super) async fn packages(
    app: &AppHandle,
    root: &Path,
    state: &AppState,
    req: &Value,
    path: &str,
    selection: Option<&[String]>,
) -> Result<unity_import::UnityPackageList, String> {
    if !valid_request(req) {
        return Err(CHANGED.into());
    }
    verify(app, root, state, req, path)?;
    let list = api::unity_packages(app.clone(), path.into(), None).await?;
    if list.path != path || !complete(&list, selection) {
        return Err(CHANGED.into());
    }
    if crate::archive::supported(Path::new(path)) {
        verify(app, root, state, req, path)?;
    }
    Ok(list)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_local_inspection_with_a_window_can_request_direct_handoff() {
        let mut req = json!({
            "op":"packages", "stamp":"stamp",
            "librarySource":{"root":"library","remote":false,"stamp":"stamp"}
        });
        assert!(valid_request(&req));
        req["projectId"] = json!("p");
        assert!(!valid_request(&req));
        req["op"] = json!("inspect");
        req["entries"] = json!([""]);
        req["target"] = json!({"window":"123", "pid":456});
        assert!(valid_request(&req));
        req["direct"] = json!(true);
        assert!(valid_request(&req));
        let mut remote = req.clone();
        remote["librarySource"]["remote"] = json!(true);
        assert!(!valid_request(&remote));
        remote["direct"] = json!(false);
        assert!(valid_request(&remote));
        for (key, value) in [
            ("target", Value::Null),
            ("op", json!("packages")),
            ("direct", json!("true")),
        ] {
            let mut changed = req.clone();
            changed[key] = value;
            assert!(!valid_request(&changed));
        }
        for key in [
            "id",
            "unlinked",
            "checkFolder",
            "remoteSource",
            "fileNameOpen",
            "useAssociation",
        ] {
            let mut mixed = req.clone();
            mixed[key] = json!(true);
            assert!(!valid_request(&mixed));
        }
        req["stamp"] = json!("other");
        assert!(!valid_request(&req));
    }

    #[test]
    fn file_tab_requires_the_complete_current_archive_selection() {
        let mut list = unity_import::UnityPackageList {
            path: "Dress.zip".into(),
            kind: "looseZip",
            packages: vec![unity_import::UnityPackageEntry {
                name: "Blue.obj".into(),
                entry: "Mesh/Blue.obj".into(),
                size: 12,
            }],
            truncated: false,
            destination: None,
        };
        let selected = ["Mesh/Blue.obj".to_owned()];
        assert!(complete(&list, Some(&selected)));
        assert!(!complete(&list, Some(&["Mesh/Red.obj".to_owned()])));
        list.truncated = true;
        assert!(!complete(&list, None));
        list.truncated = false;
        list.packages.push(list.packages[0].clone());
        assert!(!complete(&list, Some(&selected)));
        list.packages[1].entry = "../Red.obj".to_owned();
        assert!(!complete(&list, None));
    }

    #[test]
    fn reserved_names_include_conflicting_links_and_ambiguous_remote_editions() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE local_files(path TEXT, linked_product_id TEXT);
             CREATE TABLE product_files(local_path TEXT, booth_id TEXT, filename TEXT);
             INSERT INTO product_files VALUES (NULL,'1234','Coat.zip'),(NULL,'1234','coat.zip');",
        )
        .unwrap();
        let folder = std::env::temp_dir();
        let file = folder.join("Dress.zip");
        conn.execute(
            "INSERT INTO local_files VALUES (?1,'1234')",
            [file.to_str().unwrap()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO product_files VALUES (?1,'4567','Dress.zip')",
            [file.to_str().unwrap()],
        )
        .unwrap();
        let local = db::reserved_library_names(&conn, &folder, None).unwrap();
        assert!(local.contains("dress.zip"));
        assert!(!local.contains("coat.zip"));
        let shared = db::reserved_library_names(&conn, &folder, Some(&folder)).unwrap();
        assert!(shared.contains("coat.zip"));
        let nested =
            db::reserved_library_names(&conn, &folder.join("1234"), Some(&folder)).unwrap();
        assert!(nested.contains("coat.zip"));
        let other = db::reserved_library_names(&conn, &folder.join("4567"), Some(&folder)).unwrap();
        assert!(!other.contains("coat.zip"));
    }
}
