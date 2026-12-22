//! Optional VPM repair for a copy just exported in this app session.
//! The resolver receives only a temporary project with the selected locked versions.
use super::{Path, PathBuf, Value, compute_fingerprint, engine, json};
use crate::local_history_registry::ProjectFingerprint;
use std::{
    collections::BTreeMap,
    fs,
    os::windows::process::CommandExt,
    process::{Command, Stdio},
};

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

impl Target {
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
        confirmed: Option<Vec<String>>,
        resolve: impl FnOnce(&Path) -> Result<(), String>,
    ) -> Result<Vec<String>, String> {
        let missing = self.missing()?;
        let labels: Vec<_> = missing.iter().map(|(id, v)| format!("{id} {v}")).collect();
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
        let version_path = self.root.join("ProjectSettings/ProjectVersion.txt");
        if engine::is_link_or_reparse(&version_path)?
            || !fs::metadata(&version_path).is_ok_and(|m| m.is_file() && m.len() <= 4096)
        {
            return Err("復元先の Unity バージョンを確認できません。".into());
        }
        let version = fs::read_to_string(version_path).map_err(|e| e.to_string())?;
        let editor = version
            .lines()
            .find_map(|l| l.strip_prefix("m_EditorVersion: "))
            .filter(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.'))
            .ok_or("復元先の Unity バージョンを確認できません。")?;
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
        if self.missing()? != missing {
            return Err("取得中に復元先が変更されました。再確認してください。".into());
        }
        for id in missing.keys() {
            // On Windows a directory rename cannot replace another directory.
            fs::rename(packages.join(id), self.root.join("Packages").join(id))
                .map_err(|e| format!("{id} を追加できません。{e}"))?;
        }
        Ok(labels)
    }
}

pub(super) fn resolve(stage: &Path) -> Result<(), String> {
    let exe = std::env::var_os("USERPROFILE").map(PathBuf::from)
        .map(|d| d.join(".cargo/bin/vrc-get.exe")).filter(|p| p.is_absolute() && p.is_file())
        .ok_or("vrc-get が見つかりません。ユーザーフォルダの .cargo/bin にインストールして再試行してください。")?;
    let status = Command::new(exe)
        .current_dir(stage)
        .args(["resolve", "--project"])
        .arg(stage)
        .creation_flags(0x08000000)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|e| format!("vrc-get を実行できません。{e}"))?;
    if !status.success() {
        return Err(
            "取得に失敗しました。接続と VPM リポジトリの登録を確認して再試行してください。".into(),
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offline_resolver_uses_isolated_settings_and_a_local_fixture() {
        let Some(exe) = std::env::var_os("LIBMANOR_TEST_VRC_GET") else {
            return;
        };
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
        let target = Target::new(&root).unwrap();
        let labels = target.repair(None, |_| panic!()).unwrap();
        target
            .repair(Some(labels), |stage| {
                let result = Command::new(&exe)
                    .current_dir(stage)
                    .env("USERPROFILE", home)
                    .env("LOCALAPPDATA", home)
                    .env("APPDATA", home)
                    .env("HOME", home)
                    .args(["resolve", "--offline", "--project"])
                    .arg(stage)
                    .output()
                    .unwrap();
                assert!(
                    result.status.success(),
                    "{}",
                    String::from_utf8_lossy(&result.stderr)
                );
                Ok(())
            })
            .unwrap();
        assert!(root.join("Packages/com.example.qa/package.json").is_file());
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
        let labels = target.repair(None, |_| panic!()).unwrap();
        assert_eq!(labels, ["com.missing 1.0.0"]);
        assert!(target.repair(Some(vec![]), |_| panic!()).is_err());
        assert!(
            target
                .repair(Some(labels.clone()), |_| Err("offline".into()))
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
                .repair(Some(labels.clone()), |s| fake(s, "1.1.0"))
                .is_err()
        );
        assert!(!packages.join("com.missing").exists());
        target.repair(Some(labels), |s| fake(s, "1.0.0")).unwrap();
        assert!(packages.join("com.missing/package.json").is_file());
        assert!(target.missing().unwrap().is_empty());
        fs::write(manifest, b"{}").unwrap();
        assert!(target.missing().is_err());
    }
}
