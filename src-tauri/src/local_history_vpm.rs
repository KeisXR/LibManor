//! Optional VPM repair for a verified export, including after a restart.
//! The resolver receives only a temporary project with the selected locked versions.
use super::{Path, PathBuf, Value, compute_fingerprint, engine, json};
use crate::local_history_registry::ProjectFingerprint;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs};
use vrc_get_vpm::{
    UnityProject,
    environment::{PackageCollection, PackageInstaller, Settings},
    io::{DefaultEnvironmentIo, DefaultProjectIo},
};

#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct Receipt {
    store: PathBuf,
    destination: PathBuf,
    identity: ProjectFingerprint,
    manifest_hash: [u8; 32],
}

fn receipt_file(data: &Path, id: &str) -> Result<PathBuf, String> {
    if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("復元 ID が不正です。".into());
    }
    Ok(data.join("history-restores").join(format!("{id}.json")))
}

// A receipt can only be minted for a just-completed export. Never accept a
// destination from the UI when retrying a failed registration.
type Failed = BTreeMap<(PathBuf, String), Receipt>;
static FAILED: std::sync::Mutex<Failed> = std::sync::Mutex::new(BTreeMap::new());

fn persist(file: &Path, receipt: &Receipt) -> Result<(), String> {
    let dir = file.parent().unwrap();
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    serde_json::to_writer(&mut tmp, receipt).map_err(|e| e.to_string())?;
    tmp.as_file().sync_all().map_err(|e| e.to_string())?;
    tmp.persist_noclobber(file).map_err(|e| e.to_string())?;
    Ok(())
}

fn overwrite_atomic(file: &Path, receipt: &Receipt) -> Result<(), String> {
    let dir = file.parent().unwrap();
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    serde_json::to_writer(&mut tmp, receipt).map_err(|e| e.to_string())?;
    tmp.as_file().sync_all().map_err(|e| e.to_string())?;
    tmp.persist(file).map_err(|e| e.to_string())?;
    Ok(())
}

/// L07: ストア移動後に `history-restores` / `history-restore-retries` および失敗キュー内の `store` パスを書き換える。
pub(super) fn rewrite_store_path(
    data: &Path,
    old_store: &Path,
    new_store: &Path,
    undo: &mut crate::local_history_registry::StoreMoveUndo,
) -> Result<usize, String> {
    let old_key = crate::local_history_registry::path_norm_key(&old_store.to_string_lossy());
    let data_key = crate::local_history_registry::path_norm_key(&data.to_string_lossy());
    let mut updated = 0usize;

    for dir_name in ["history-restores", "history-restore-retries"] {
        let dir = data.join(dir_name);
        let entries = match fs::read_dir(&dir) {
            Ok(it) => it,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("VPM 復元レシート一覧を読めません: {e}")),
        };
        for entry in entries {
            let entry = entry.map_err(|e| format!("VPM 復元レシートの走査に失敗しました: {e}"))?;
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            if engine::is_link_or_reparse(&path)? {
                continue;
            }
            let raw =
                fs::read(&path).map_err(|e| format!("VPM 復元レシートを読み取れません: {e}"))?;
            let Ok(mut receipt) = serde_json::from_slice::<Receipt>(&raw) else {
                continue;
            };
            if crate::local_history_registry::path_norm_key(&receipt.store.to_string_lossy())
                == old_key
            {
                receipt.store = new_store.to_path_buf();
                overwrite_atomic(&path, &receipt)?;
                undo.receipt_written(path, raw);
                updated += 1;
            }
        }
    }

    // All fallible writes are complete before the in-memory queue is changed.
    let mut failed = super::unpoisoned(&FAILED);
    for ((root, _id), receipt) in failed.iter_mut() {
        if crate::local_history_registry::path_norm_key(&root.to_string_lossy()) == data_key
            && crate::local_history_registry::path_norm_key(&receipt.store.to_string_lossy())
                == old_key
        {
            receipt.store = new_store.to_path_buf();
            updated += 1;
        }
    }

    Ok(updated)
}

fn retry_file(data: &Path, id: &str) -> PathBuf {
    data.join("history-restore-retries")
        .join(format!("{id}.json"))
}

pub(super) fn remember(data: &Path, store: &Path, id: &str, dest: &Path) -> String {
    if !dest.join("Packages/vpm-manifest.json").exists() {
        return String::new();
    }
    let Some(target) = Target::new(dest) else {
        return "復元先の VPM 設定を確認できません。".into();
    };
    let missing = match target.missing() {
        Err(_) => return "保存時の VPM のバージョンを確認できないため、自動取得できません。".into(),
        Ok(m) if m.is_empty()=>return "自動取得できる不足分はありません。版違いや空フォルダを含む既存のパッケージは上書きしません。".into(),
        Ok(m)=>m,
    };
    // Keep a receipt even when the editor version is missing. A later
    // recheck can then enable retrieval without repeating the export.
    let blocked = target.editor_version().err().map(|reason| {
        format!(
            "VPM パッケージが {} 件不足しています。{reason}",
            missing.len()
        )
    });
    let receipt = Receipt {
        store: store.into(),
        destination: dest.into(),
        identity: target.identity,
        manifest_hash: Sha256::digest(target.manifest).into(),
    };
    let Ok(file) = receipt_file(data, id) else {
        return "復元 ID を確認できません。".into();
    };
    if persist(&file, &receipt).is_ok() {
        return blocked
            .unwrap_or_else(|| "VPM パッケージが不足しています。既存の版は変更しません。".into());
    }
    let durable = persist(&retry_file(data, id), &receipt).is_ok();
    if !durable {
        super::unpoisoned(&FAILED).insert((data.into(), id.into()), receipt);
    }
    format!(
        "{}VPM 取得先の記録に失敗しました。{}復元先を再確認して登録してください。",
        blocked.unwrap_or_default(),
        if durable {
            ""
        } else {
            "アプリを閉じる前に"
        }
    )
}

fn check(receipt: Receipt, store: Option<&Path>) -> Result<Target, String> {
    if store.is_some_and(|s| s != receipt.store) {
        return Err("保存先が異なります。".into());
    }
    let target = Target::new(&receipt.destination)
        .ok_or("復元先を確認できません。Unity を閉じて再試行してください。")?;
    let hash: [u8; 32] = Sha256::digest(&target.manifest).into();
    if target.identity != receipt.identity || hash != receipt.manifest_hash {
        return Err("復元先または VPM マニフェストが変更されました。".into());
    }
    Ok(target)
}

fn failed_receipt(data: &Path, id: &str) -> Option<Receipt> {
    super::unpoisoned(&FAILED)
        .get(&(data.into(), id.into()))
        .cloned()
        .or_else(|| serde_json::from_slice(&fs::read(retry_file(data, id)).ok()?).ok())
}

pub(super) fn retry(data: &Path, store: &Path, id: &str) -> Result<(), String> {
    let file = receipt_file(data, id)?;
    let receipt = failed_receipt(data, id).ok_or("再登録できる復元先がありません。")?;
    let target = check(receipt.clone(), Some(store))?;
    if target.missing()?.is_empty() {
        return Err("取得可能な不足分がありません。".into());
    }
    target.editor_version()?;
    persist(&file, &receipt)
        .map_err(|_| "取得先を記録できません。空き容量と書き込み権限を確認してください。")?;
    super::unpoisoned(&FAILED).remove(&(data.into(), id.into()));
    let _ = fs::remove_file(retry_file(data, id));
    Ok(())
}

pub(super) fn load(data: &Path, id: &str, store: Option<&Path>) -> Result<Target, String> {
    let file = receipt_file(data, id)?;
    let receipt: Receipt =
        serde_json::from_reader(fs::File::open(file).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    check(receipt, store)
}

pub(super) fn pending(data: &Path, store: &Path) -> Vec<Value> {
    let mut ids: std::collections::BTreeSet<String> = super::unpoisoned(&FAILED)
        .keys()
        .filter(|(root, _)| root == data)
        .map(|(_, id)| id.clone())
        .collect();
    for dir in ["history-restores", "history-restore-retries"] {
        for entry in fs::read_dir(data.join(dir)).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            if let Some(id) = path
                .file_stem()
                .and_then(|s| s.to_str())
                .filter(|id| receipt_file(data, id).is_ok())
            {
                ids.insert(id.to_string());
            }
        }
    }
    ids.into_iter()
        .filter_map(|id| {
            let (target, retry) = match load(data, &id, Some(store)) {
                Ok(t) => (t, false),
                Err(_) => (check(failed_receipt(data, &id)?, Some(store)).ok()?, true),
            };
            let missing = target.missing().ok()?;
            if missing.is_empty() {
                return None;
            }
            let editor = target.editor_version();
            Some(
                json!({"exportId":id,"destination":target.root,"registrationFailed":retry,
                "missingPackages":labels(&missing),"editorVersion":editor.as_ref().ok(),
                "blockedReason":editor.as_ref().err()}),
            )
        })
        .collect()
}

#[derive(Clone)]
pub(super) struct Target {
    root: PathBuf,
    identity: ProjectFingerprint,
    manifest: Vec<u8>,
}

fn read_manifest(root: &Path) -> Result<Vec<u8>, String> {
    engine::validate_unity_project_root_with_options(root, false)?;
    let dir = root.join("Packages");
    let file = dir.join("vpm-manifest.json");
    if engine::is_link_or_reparse(&dir)?
        || engine::is_link_or_reparse(&file)?
        || !fs::metadata(&file).is_ok_and(|m| m.is_file() && m.len() <= 2 * 1024 * 1024)
    {
        return Err("復元先の VPM マニフェストを確認できません。".into());
    }
    fs::read(file).map_err(|e| e.to_string())
}

fn labels(missing: &BTreeMap<String, String>) -> Vec<String> {
    missing.iter().map(|(id, v)| format!("{id} {v}")).collect()
}

impl Target {
    fn editor_version(&self) -> Result<String, String> {
        let file = self.root.join("ProjectSettings/ProjectVersion.txt");
        let reason = "復元先の ProjectSettings/ProjectVersion.txt で Unity の版を確認できません。正しいファイルを用意し、再検査してください。";
        if engine::is_link_or_reparse(&self.root.join("ProjectSettings"))?
            || engine::is_link_or_reparse(&file)?
            || !fs::metadata(&file).is_ok_and(|m| m.is_file() && m.len() <= 4096)
        {
            return Err(reason.into());
        }
        let text = fs::read_to_string(file).map_err(|_| reason)?;
        let version = crate::unity_projects::parse_project_version(&text)
            .filter(|v| vrc_get_vpm::version::UnityVersion::parse(v).is_some())
            .ok_or(reason)?;
        Ok(version)
    }

    pub(super) fn new(root: &Path) -> Option<Self> {
        let manifest = read_manifest(root).ok()?;
        let identity = compute_fingerprint(root);
        identity.dir_file_id.as_ref()?;
        Some(Self {
            root: root.into(),
            identity,
            manifest,
        })
    }

    fn missing(&self) -> Result<BTreeMap<String, String>, String> {
        if read_manifest(&self.root)? != self.manifest
            || compute_fingerprint(&self.root) != self.identity
        {
            return Err("復元先またはマニフェストが変更されたため、取得を中止しました。".into());
        }
        let manifest: Value = serde_json::from_slice(
            self.manifest
                .strip_prefix(b"\xef\xbb\xbf")
                .unwrap_or(&self.manifest),
        )
        .map_err(|e| e.to_string())?;
        let locked = manifest["locked"]
            .as_object()
            .ok_or("保存時のバージョンが確定していません。")?;
        let mut missing = BTreeMap::new();
        for (id, spec) in locked {
            let Some(version) = spec["version"].as_str() else {
                continue;
            };
            if !crate::unity_index_store::vpm_folder_name(id)
                || !id.contains('.')
                || id.ends_with('.')
                || !id.as_bytes()[0].is_ascii_alphanumeric()
                || version.len() > 128
                || !version.starts_with(|c: char| c.is_ascii_digit())
                || !version
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-+".contains(&b))
            {
                continue;
            }
            match fs::symlink_metadata(self.root.join("Packages").join(id)) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    missing.insert(id.clone(), version.into());
                }
                Err(e) => return Err(e.to_string()),
                Ok(_) => {} // Never replace an existing entry, including a broken link.
            }
        }
        Ok(missing)
    }

    pub(super) fn repair(
        &self,
        expected_editor: &str,
        confirmed: Option<Vec<String>>,
        resolve: impl FnOnce(&Path) -> Result<(), String>,
    ) -> Result<Vec<String>, String> {
        let missing = self.missing()?;
        let labels = labels(&missing);
        let editor = self.editor_version()?;
        if editor != expected_editor {
            return Err("復元先の Unity の版が変わりました。取得内容を再確認してください。".into());
        }
        let Some(approved) = confirmed else {
            return Ok(labels);
        };
        if labels.is_empty() || approved != labels {
            return Err("不足しているパッケージが変わりました。再確認してください。".into());
        }
        let stage = tempfile::Builder::new()
            .prefix(".libmanor-vpm-")
            .tempdir_in(self.root.parent().ok_or("復元先の親フォルダがありません")?)
            .map_err(|e| e.to_string())?;
        let packages = stage.path().join("Packages");
        for dir in ["Packages", "ProjectSettings", "Assets"] {
            fs::create_dir(stage.path().join(dir)).map_err(|e| e.to_string())?;
        }
        let locked: BTreeMap<_, _> = missing
            .iter()
            .map(|(name, v)| (name, json!({"version":v,"dependencies":{}})))
            .collect();
        fs::write(
            packages.join("vpm-manifest.json"),
            json!({"dependencies":{}, "locked":locked}).to_string(),
        )
        .map_err(|e| e.to_string())?;
        fs::write(packages.join("manifest.json"), br#"{"dependencies":{}}"#)
            .map_err(|e| e.to_string())?;
        fs::write(
            stage.path().join("ProjectSettings/ProjectVersion.txt"),
            format!("m_EditorVersion: {editor}\n"),
        )
        .map_err(|e| e.to_string())?;
        resolve(stage.path())?;
        if engine::is_link_or_reparse(&packages)? {
            return Err("取得先がリンクです。".into());
        }
        for (id, version) in &missing {
            let dir = packages.join(id);
            for entry in walkdir::WalkDir::new(&dir).follow_root_links(false) {
                let entry =
                    entry.map_err(|_| format!("{id} {version} を取得できませんでした。"))?;
                if engine::is_link_or_reparse(entry.path())? {
                    return Err(format!("{id} にリンクが含まれています。"));
                }
            }
            let meta: Value = fs::read(dir.join("package.json"))
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
                .ok_or_else(|| format!("{id} の情報を確認できません。"))?;
            if meta["name"].as_str() != Some(id.as_str())
                || meta["version"].as_str() != Some(version.as_str())
            {
                return Err(format!("取得した内容が {id} {version} と一致しません。"));
            }
        }
        if self.missing()? != missing || self.editor_version()? != editor {
            return Err("取得中に復元先が変更されました。再確認してください。".into());
        }
        self.publish(&packages, &missing, |src, dst| fs::rename(src, dst))
    }

    fn publish(
        &self,
        packages: &Path,
        missing: &BTreeMap<String, String>,
        move_dir: impl Fn(&Path, &Path) -> std::io::Result<()>,
    ) -> Result<Vec<String>, String> {
        let mut added = Vec::new();
        for (id, version) in missing {
            let dest = self.root.join("Packages").join(id);
            if let Err(e) = move_dir(&packages.join(id), &dest) {
                let done = if added.is_empty() {
                    "なし".into()
                } else {
                    added.join("、")
                };
                let left = missing
                    .keys()
                    .skip(added.len())
                    .cloned()
                    .collect::<Vec<_>>()
                    .join("、");
                return Err(format!(
                    "{id} を追加できません。{e}　追加済み　{done}　未追加　{left}。再試行では不足分のみ確認します。"
                ));
            }
            added.push(format!("{id} {version}"));
        }
        Ok(added)
    }
}

pub(super) fn resolve(stage: &Path) -> Result<(), String> {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or("VPM 設定フォルダを確認できません。")?;
    let client = reqwest::Client::builder()
        .user_agent("LibManor")
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .map_err(|_| "通信を準備できません。")?;
    resolve_in(stage, &base.join("VRChatCreatorCompanion"), Some(&client))
}

fn resolve_in(stage: &Path, config: &Path, http: Option<&reqwest::Client>) -> Result<(), String> {
    // Called on the blocking worker. Do not save or deduplicate user settings.
    tauri::async_runtime::block_on(async {
        let io = DefaultEnvironmentIo::new(config.into());
        let settings = Settings::load(&io)
            .await
            .map_err(|_| "VPM 設定を読めません。")?;
        let collection = PackageCollection::load(&settings, &io, http)
            .await
            .map_err(|_| "VPM リポジトリを読み込めません。")?;
        let mut project = UnityProject::load(DefaultProjectIo::new(stage.into()))
            .await
            .map_err(|_| "取得用の一時プロジェクトを準備できません。")?;
        let changes = project
            .resolve_request(&collection)
            .await
            .map_err(|_| "必要な版が見つかりません。登録済みリポジトリを確認してください。")?;
        let installer = PackageInstaller::new(&io, http);
        project
            .apply_pending_changes(&installer, changes)
            .await
            .map_err(|_| "取得に失敗しました。接続を確認して再試行してください。".to_string())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offline_resolver_uses_isolated_settings_and_a_local_fixture() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let root = home.join("restored");
        let vcc = home.join("AppData/Local/VRChatCreatorCompanion");
        let fixture = home.join("fixture");
        for dir in [
            &vcc,
            &fixture,
            &home.join("AppData/Roaming"),
            &root.join("Packages"),
            &root.join("Assets"),
            &root.join("ProjectSettings"),
        ] {
            fs::create_dir_all(dir).unwrap();
        }
        fs::write(
            root.join("ProjectSettings/ProjectVersion.txt"),
            "m_EditorVersion: 2022.3.22f1\n",
        )
        .unwrap();
        fs::write(
            root.join("Packages/vpm-manifest.json"),
            br#"{"locked":{"com.example.qa":{"version":"1.0.0"}}}"#,
        )
        .unwrap();
        fs::write(
            fixture.join("package.json"),
            br#"{"name":"com.example.qa","version":"1.0.0"}"#,
        )
        .unwrap();
        fs::write(
            vcc.join("settings.json"),
            json!({"userPackageFolders":[fixture]}).to_string(),
        )
        .unwrap();
        let id = "a".repeat(32);
        let store = home.join("store");
        remember(home, &store, &id, &root);
        assert_eq!(pending(home, &store).len(), 1);
        let target = load(home, &id, Some(&store)).unwrap();
        let labels = target.repair("2022.3.22f1", None, |_| panic!()).unwrap();
        target
            .repair("2022.3.22f1", Some(labels), |stage| {
                resolve_in(stage, &vcc, None)
            })
            .unwrap();
        assert!(pending(home, &store).is_empty());
        assert!(load(home, "../bad", None).is_err());
        assert!(root.join("Packages/com.example.qa/package.json").is_file());
    }

    #[test]
    fn restore_registration_distinguishes_untouchable_existing_packages_and_retries() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let root = home.join("copy");
        let packages = root.join("Packages");
        for dir in ["Assets", "ProjectSettings", "Packages/com.a"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        let manifest = packages.join("vpm-manifest.json");
        let id = "3".repeat(32);
        fs::write(&manifest, b"{}").unwrap();
        assert!(remember(home, home, &id, &root).contains("確認できない"));
        fs::write(&manifest, br#"{"locked":{"com.a":{"version":"1.0.0"}}}"#).unwrap();
        assert!(remember(home, home, &id, &root).contains("不足分はありません"));
        let existing = packages.join("com.a/package.json");
        fs::write(&existing, br#"{"name":"com.a","version":"2.0.0"}"#).unwrap();
        assert!(remember(home, home, &id, &root).contains("不足分はありません"));
        assert!(pending(home, home).is_empty());
        let mixed = br#"{"locked":{"com.a":{"version":"1.0.0"},"com.b":{"version":"1.2.0"}}}"#;
        fs::write(&manifest, mixed).unwrap();
        let blocker = home.join("history-restores");
        fs::write(&blocker, "blocked").unwrap();
        assert!(remember(home, home, &id, &root).contains("記録に失敗"));
        assert_eq!(pending(home, home)[0]["registrationFailed"], true);
        fs::remove_file(&blocker).unwrap();
        fs::write(&manifest, b"{}").unwrap();
        assert!(retry(home, home, &id).is_err());
        fs::write(&manifest, mixed).unwrap();
        let version = root.join("ProjectSettings/ProjectVersion.txt");
        for contents in [
            None,
            Some(""),
            Some("m_EditorVersion: latest"),
            Some("m_EditorVersion: 2022.3.22"),
        ] {
            if let Some(text) = contents {
                fs::write(&version, text).unwrap();
            }
            assert!(retry(home, home, &id).is_err());
            let blocked = &pending(home, home)[0];
            assert!(blocked["editorVersion"].is_null());
            assert!(
                blocked["blockedReason"]
                    .as_str()
                    .unwrap()
                    .contains("ProjectVersion.txt")
            );
            assert_eq!(blocked["missingPackages"], json!(["com.b 1.2.0"]));
        }
        fs::write(&version, "m_EditorVersion: 2022.3.22f1").unwrap();
        retry(home, home, &id).unwrap();
        assert_eq!(pending(home, home)[0]["registrationFailed"], false);
        assert_eq!(
            load(home, &id, None)
                .unwrap()
                .repair("2022.3.22f1", None, |_| panic!())
                .unwrap(),
            ["com.b 1.2.0"]
        );
        let restored = load(home, &id, None).unwrap();
        let expected = "2022.3.22f1";
        let approved = restored.repair(expected, None, |_| panic!()).unwrap();
        for contents in ["", "m_EditorVersion: 2022.3.23f1"] {
            fs::write(&version, contents).unwrap();
            assert!(
                restored
                    .repair(expected, Some(approved.clone()), |_| panic!())
                    .is_err()
            );
        }
        fs::remove_file(&version).unwrap();
        assert!(restored.repair(expected, None, |_| panic!()).is_err());
        assert!(pending(home, home)[0]["editorVersion"].is_null());
        fs::write(&version, "m_EditorVersion: 2022.3.22f1").unwrap();
        assert_eq!(pending(home, home)[0]["editorVersion"], expected);
        restored
            .repair(expected, Some(approved), |stage| {
                let dir = stage.join("Packages/com.b");
                fs::create_dir(&dir).unwrap();
                fs::write(
                    dir.join("package.json"),
                    br#"{"name":"com.b","version":"1.2.0"}"#,
                )
                .unwrap();
                Ok(())
            })
            .unwrap();
        assert!(pending(home, home).is_empty());
        assert!(fs::read_to_string(existing).unwrap().contains("2.0.0"));
    }

    #[test]
    fn interrupted_publication_reports_completed_and_retries_only_missing() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("copy");
        let stage = tmp.path().join("stage");
        for dir in ["Assets", "ProjectSettings", "Packages"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        let manifest = root.join("Packages/vpm-manifest.json");
        fs::write(
            &manifest,
            br#"{"locked":{"com.a":{"version":"1.0.0"},"com.b":{"version":"2.0.0"}}}"#,
        )
        .unwrap();
        for id in ["com.a", "com.b"] {
            fs::create_dir_all(stage.join(id)).unwrap();
        }
        let id = "e".repeat(32);
        assert!(remember(tmp.path(), tmp.path(), &id, &root).contains("ProjectVersion.txt"));
        assert!(pending(tmp.path(), tmp.path())[0]["editorVersion"].is_null());
        fs::write(
            root.join("ProjectSettings/ProjectVersion.txt"),
            "m_EditorVersion: 2022.3.22f1",
        )
        .unwrap();
        assert_eq!(
            pending(tmp.path(), tmp.path())[0]["editorVersion"],
            "2022.3.22f1"
        );
        let target = load(tmp.path(), &id, None).unwrap();
        let error = target
            .publish(&stage, &target.missing().unwrap(), |a, b| {
                if a.ends_with("com.b") {
                    return Err(std::io::ErrorKind::PermissionDenied.into());
                }
                fs::rename(a, b)
            })
            .unwrap_err();
        assert!(error.contains("追加済み　com.a 1.0.0") && error.contains("未追加　com.b"));
        let reopened = load(tmp.path(), &id, None).unwrap();
        let missing = reopened.missing().unwrap();
        assert_eq!(missing.keys().collect::<Vec<_>>(), ["com.b"]);
        reopened
            .publish(&stage, &missing, |a, b| fs::rename(a, b))
            .unwrap();
        assert!(reopened.missing().unwrap().is_empty());
        fs::write(manifest, b"{}").unwrap();
        assert!(load(tmp.path(), &id, None).is_err());
    }

    #[test]
    fn rewrite_store_path_updates_receipts_and_retries() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path();
        let root = data.join("restored");
        for dir in ["Assets", "ProjectSettings", "Packages"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        fs::write(
            root.join("ProjectSettings/ProjectVersion.txt"),
            "m_EditorVersion: 2022.3.22f1\n",
        )
        .unwrap();
        fs::write(
            root.join("Packages/vpm-manifest.json"),
            br#"{"locked":{"com.a":{"version":"1.0.0"}}}"#,
        )
        .unwrap();
        let old_store = data.join("stores_old/store_1");
        let new_store = data.join("stores_new/store_1");
        let id = "b".repeat(32);
        remember(data, &old_store, &id, &root);
        assert_eq!(pending(data, &old_store).len(), 1);
        assert!(pending(data, &new_store).is_empty());

        let moved =
            rewrite_store_path(data, &old_store, &new_store, &mut Default::default()).unwrap();
        assert_eq!(moved, 1);
        assert!(pending(data, &old_store).is_empty());
        assert_eq!(pending(data, &new_store).len(), 1);
        assert!(load(data, &id, Some(&new_store)).is_ok());
        assert!(load(data, &id, Some(&old_store)).is_err());
    }

    #[test]
    fn only_confirmed_missing_packages_reach_the_restored_copy() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("copy");
        let packages = root.join("Packages");
        for dir in ["Assets", "ProjectSettings", "Packages/com.existing"] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        fs::write(
            root.join("ProjectSettings/ProjectVersion.txt"),
            "m_EditorVersion: 2022.3.22f1\n",
        )
        .unwrap();
        let manifest = packages.join("vpm-manifest.json");
        fs::write(&manifest, br#"{"locked":{"com.missing":{"version":"1.0.0"},"com.existing":{"version":"2.0.0"},"../other":{"version":"1.0.0"}}}"#).unwrap();
        let target = Target::new(&root).unwrap();
        let labels = target.repair("2022.3.22f1", None, |_| panic!()).unwrap();
        assert_eq!(labels, ["com.missing 1.0.0"]);
        assert!(
            target
                .repair("2022.3.22f1", Some(vec![]), |_| panic!())
                .is_err()
        );
        assert!(
            target
                .repair("2022.3.22f1", Some(labels.clone()), |_| Err(
                    "offline".into()
                ))
                .is_err()
        );
        let fake = |stage: &Path, version: &str| {
            assert_ne!(stage, root);
            let dir = stage.join("Packages/com.missing");
            fs::create_dir(&dir).unwrap();
            fs::write(
                dir.join("package.json"),
                json!({"name":"com.missing","version":version}).to_string(),
            )
            .unwrap();
            Ok(())
        };
        assert!(
            target
                .repair("2022.3.22f1", Some(labels.clone()), |s| fake(s, "1.1.0"))
                .is_err()
        );
        assert!(!packages.join("com.missing").exists());
        target
            .repair("2022.3.22f1", Some(labels), |s| fake(s, "1.0.0"))
            .unwrap();
        assert!(packages.join("com.missing/package.json").is_file());
        assert!(target.missing().unwrap().is_empty());
        fs::write(manifest, b"{}").unwrap();
        assert!(target.missing().is_err());
    }
}
