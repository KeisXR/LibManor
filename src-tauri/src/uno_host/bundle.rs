//! The Windows trial has its own unpacked extension. Never fall back to the
//! regular app's integrations directory, even when the package is missing.
use super::{
    AppHandle, Trial,
    history::{local, present},
    pictures, storage,
};
use crate::{extension_package as package, local_history_registry::read_dir_file_id};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs, io::Read, path::Path};
use tauri::Manager;

const INVENTORY: &str = ".vrclibman-files";
const MANIFEST: &str = "manifest.json";
const INVALID: &str =
    "この試用版と同じ版の同梱拡張を確認できません。試用版のファイル一式を確認してください。";
const UNSAFE: &str = "試用版が用意した拡張機能のフォルダーを確認できません。既存のファイルを保護するため処理を中止しました。";
const WRITE: &str = "拡張機能を用意できません。空き容量と書き込み権限を確認してください。";
const STAMP: Option<&str> = option_env!("LIBMANOR_UNO_EXTENSION_STAMP");
type Files = BTreeMap<String, Vec<u8>>;

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Request {
    ExtensionPackage {},
    PrepareExtensionPackage {
        confirmed: bool,
        expected_version: String,
    },
    RevealExtensionPackage {},
}

fn read(path: &Path, limit: u64) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    pictures::private_file(path)
        .ok_or(UNSAFE)?
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| UNSAFE)?;
    if bytes.len() as u64 > limit {
        return Err(UNSAFE.into());
    }
    Ok(bytes)
}

fn filename(name: &str) -> bool {
    name.split('/').all(|s| {
        !s.is_empty()
            && !s.starts_with('.')
            && !s.ends_with('.')
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
    })
}

fn version(bytes: &[u8]) -> Option<String> {
    let m: Value = serde_json::from_slice(bytes).ok()?;
    let v = m["version"].as_str()?;
    (m["name"] == "LibManor" && m["manifest_version"] == 3 && package::valid_version(v))
        .then(|| v.to_owned())
}

fn stamp(files: &Files) -> String {
    let mut hash = Sha256::new();
    for (name, bytes) in files {
        hash.update(name.as_bytes());
        hash.update([0]);
        hash.update(Sha256::digest(bytes));
    }
    format!("LibManor.Uno.Extension:{:x}", hash.finalize())
}

// Check the bytes actually used for the update. Re-opening the source tree
// after verification would allow a concurrent replacement to change the code.
fn load(dir: &Path, expected: &str) -> Result<Files, String> {
    local(dir).map_err(|_| INVALID)?;
    let mut files = Files::new();
    let mut remaining = 16 * 1024 * 1024;
    for entry in walkdir::WalkDir::new(dir).min_depth(1).follow_links(false) {
        let entry = entry.map_err(|_| INVALID)?;
        let path = entry.path();
        let name = path
            .strip_prefix(dir)
            .ok()
            .and_then(Path::to_str)
            .ok_or(INVALID)?
            .replace('\\', "/");
        if !filename(&name) || files.len() >= 256 {
            return Err(INVALID.into());
        }
        if entry.file_type().is_dir() {
            if !pictures::real(path, true) {
                return Err(INVALID.into());
            }
            continue;
        }
        let bytes = read(path, remaining).map_err(|_| INVALID)?;
        remaining -= bytes.len() as u64;
        files.insert(name, bytes);
    }
    if stamp(&files) != expected
        || files.get(MANIFEST).and_then(|b| version(b)).as_deref()
            != Some(env!("CARGO_PKG_VERSION"))
    {
        return Err(INVALID.into());
    }
    Ok(files)
}

fn bundled() -> Result<Files, String> {
    let exe = std::env::current_exe().map_err(|_| INVALID)?;
    load(
        &exe.parent().ok_or(INVALID)?.join("trial-extension"),
        STAMP.ok_or(INVALID)?,
    )
}

// Bind the receipt to the directory, not just its name. Retain unrelated
// files on refresh, including any obsolete file edited outside LibManor.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Receipt {
    directory: String,
    files: BTreeMap<String, String>,
}

fn installed(dir: &Path) -> Result<Option<(String, Receipt)>, String> {
    local(dir.parent().ok_or(UNSAFE)?)?;
    if !present(dir)? {
        return Ok(None);
    }
    local(dir).map_err(|_| UNSAFE)?;
    let receipt: Receipt =
        serde_json::from_slice(&read(&dir.join(INVENTORY), 65536)?).map_err(|_| UNSAFE)?;
    if read_dir_file_id(dir).as_ref() != Some(&receipt.directory)
        || !receipt.files.contains_key(MANIFEST)
        || receipt.files.keys().any(|name| !filename(name))
    {
        return Err(UNSAFE.into());
    }
    let current = version(&read(&dir.join(MANIFEST), 65536)?).ok_or(UNSAFE)?;
    Ok(Some((current, receipt)))
}

pub(crate) fn installed_version(app: &AppHandle) -> Option<String> {
    app.try_state::<Trial>()?;
    installed(&storage(app).ok()?.join(package::FOLDER))
        .ok()
        .flatten()
        .map(|(v, _)| v)
}

fn check_destination(dir: &Path, name: &str) -> Result<bool, String> {
    let mut cursor = dir.to_owned();
    for component in name.split('/') {
        cursor.push(component);
        if !present(&cursor)? {
            return Ok(false);
        }
        if cursor != dir.join(name) && !pictures::real(&cursor, true) {
            return Err(UNSAFE.into());
        }
    }
    pictures::private_file(&cursor).ok_or(UNSAFE)?;
    Ok(true)
}

fn write(dir: &Path, files: &Files, previous: Option<&Receipt>) -> Result<(), String> {
    let directory = read_dir_file_id(dir).ok_or(UNSAFE)?;
    if let Some(old) = previous {
        if directory != old.directory {
            return Err(UNSAFE.into());
        }
        for name in files.keys() {
            if check_destination(dir, name)? && !old.files.contains_key(name) {
                return Err(UNSAFE.into());
            }
        }
    }
    let mut receipt = Receipt {
        directory,
        files: BTreeMap::new(),
    };
    for (name, bytes) in files {
        receipt
            .files
            .insert(name.clone(), format!("{:x}", Sha256::digest(bytes)));
        if name != MANIFEST {
            check_destination(dir, name)?;
            package::write_replacing(&dir.join(name), bytes)?;
        }
    }
    if let Some(old) = previous {
        for (name, digest) in &old.files {
            if !files.contains_key(name)
                && check_destination(dir, name)?
                && let Ok(bytes) = read(&dir.join(name), 16 * 1024 * 1024)
                && format!("{:x}", Sha256::digest(&bytes)) == *digest
            {
                fs::remove_file(dir.join(name)).map_err(|_| WRITE)?;
            }
        }
    }
    package::write_replacing(
        &dir.join(INVENTORY),
        &serde_json::to_vec(&receipt).map_err(|_| WRITE)?,
    )?;
    package::write_replacing(&dir.join(MANIFEST), files.get(MANIFEST).ok_or(INVALID)?)
}

fn prepare(dir: &Path, files: &Files, expected: &str) -> Result<(), String> {
    let current = installed(dir)?;
    if current.as_ref().map_or("", |(v, _)| v.as_str()) != expected {
        return Err("展開済みの版が変わりました。状態を再確認してください。".into());
    }
    if let Some((_, old)) = current {
        write(dir, files, Some(&old))
    } else {
        let scratch = tempfile::Builder::new()
            .prefix(".browser-")
            .tempdir_in(dir.parent().ok_or(WRITE)?)
            .map_err(|_| WRITE)?;
        write(scratch.path(), files, None)?;
        fs::rename(scratch.path(), dir).map_err(|_| WRITE.to_owned())
    }
}

pub(super) fn refresh(root: &Path) -> Result<(), String> {
    let dir = root.join(package::FOLDER);
    if let Some((current, _)) = installed(&dir)?
        && package::should_refresh(Some(env!("CARGO_PKG_VERSION")), Some(&current))
    {
        prepare(&dir, &bundled()?, &current)?;
    }
    Ok(())
}

pub(super) fn dispatch(root: &Path, request: Value) -> Result<Value, String> {
    let request: Request = serde_json::from_value(request)
        .map_err(|_| "拡張機能の操作と表示中の版を確認してください。")?;
    let dir = root.join(package::FOLDER);
    let source = bundled();
    match request {
        Request::ExtensionPackage {} => (),
        Request::PrepareExtensionPackage {
            confirmed,
            expected_version,
        } => {
            if !confirmed {
                return Err("拡張機能の用意を確認してください。".into());
            }
            prepare(
                &dir,
                source.as_ref().map_err(Clone::clone)?,
                &expected_version,
            )?;
        }
        Request::RevealExtensionPackage {} => {
            installed(&dir)?.ok_or(UNSAFE)?;
            tauri_plugin_opener::open_path(dir.to_str().ok_or(UNSAFE)?, None::<&str>)
                .map_err(|_| "拡張機能のフォルダーを開けませんでした。")?;
        }
    }
    let installed_version = installed(&dir)?.map(|(version, _)| version);
    let bundled_version = source.is_ok().then(|| env!("CARGO_PKG_VERSION").to_owned());
    Ok(json!(package::PackageStatus {
        path: dir.to_string_lossy().into_owned(),
        up_to_date: installed_version.is_some() && installed_version == bundled_version,
        installed_version,
        bundled_version
    }))
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    fn fixture() -> Files {
        Files::from([
            (
                MANIFEST.into(),
                serde_json::to_vec(&json!({
                    "name":"LibManor", "manifest_version":3,"version":env!("CARGO_PKG_VERSION")
                }))
                .unwrap(),
            ),
            ("icons/logo.png".into(), b"test icon".to_vec()),
            ("background.js".into(), b"test script".to_vec()),
        ])
    }

    #[test]
    fn stamp_rejects_replaced_extra_or_linked_scripts() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("trial-extension");
        let files = fixture();
        for (name, data) in &files {
            package::write_replacing(&dir.join(name), data).unwrap();
        }
        let expected = stamp(&files);
        assert_eq!(load(&dir, &expected).unwrap(), files);
        let script = dir.join("background.js");
        fs::write(&script, "changed").unwrap();
        assert!(load(&dir, &expected).is_err());
        fs::write(&script, &files["background.js"]).unwrap();
        fs::write(dir.join("extra.js"), "extra").unwrap();
        assert!(load(&dir, &expected).is_err());
        fs::remove_file(dir.join("extra.js")).unwrap();
        fs::hard_link(&script, temp.path().join("alias.js")).unwrap();
        assert!(load(&dir, &expected).is_err());
    }

    #[test]
    fn target_checks_run_before_replacement_and_cleanup_preserves_edits() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join(package::FOLDER);
        let mut files = fixture();
        let version = env!("CARGO_PKG_VERSION");
        prepare(&dir, &files, "").unwrap();
        fs::write(dir.join("notes.txt"), "keep").unwrap();
        files.insert("notes.txt".into(), b"replaced".to_vec());
        files.insert("background.js".into(), b"update".to_vec());
        assert!(prepare(&dir, &files, version).is_err());
        assert_eq!(fs::read(dir.join("background.js")).unwrap(), b"test script");
        files.remove("notes.txt");
        files.remove("icons/logo.png");
        fs::write(dir.join("icons/logo.png"), "personal").unwrap();
        prepare(&dir, &files, version).unwrap();
        assert_eq!(fs::read(dir.join("icons/logo.png")).unwrap(), b"personal");
        assert_eq!(fs::read(dir.join("notes.txt")).unwrap(), b"keep");
        let original = temp.path().join("original");
        fs::rename(&dir, &original).unwrap();
        fs::create_dir(&dir).unwrap();
        for file in [INVENTORY, MANIFEST] {
            fs::copy(original.join(file), dir.join(file)).unwrap();
        }
        assert!(prepare(&dir, &files, version).is_err());
    }
}
