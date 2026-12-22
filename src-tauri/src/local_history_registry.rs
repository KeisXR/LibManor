#![allow(dead_code)]
//! ローカル履歴のプロジェクト別追跡状態（`history_projects.json`）、
//! 読取専用のプロジェクト同一性指紋、および R13 導入結果台帳（`import_ledger.json`）。
//!
//! - `library.sqlite` のスキーマを変更せず（`SCHEMA_VERSION = 19` 維持）、アプリデータ直下へ
//!   独立して原子的保存する。
//! - プロジェクトのフォルダ内へ一切ファイルを書かずに同一パス別プロジェクトの混入を検出する。

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub(crate) const PROJECTS_REGISTRY_FILE: &str = "history_projects.json";
pub(crate) const IMPORT_LEDGER_FILE: &str = "import_ledger.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectTrackingState {
    Initializing,
    Active,
    Paused,
    NeedsRelink,
}

impl ProjectTrackingState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Initializing => "initializing",
            Self::Active => "active",
            Self::Paused => "paused",
            Self::NeedsRelink => "needs_relink",
        }
    }
}

/// Unity プロジェクトフォルダへ一切書き込まずに算出する読取専用の同一性指紋。
/// - `product_guid`: `ProjectSettings/ProjectSettings.asset` 内の `productGUID`（存在する場合）
/// - `dir_file_id`: Windows NTFS のボリュームシリアル＋ファイルインデックス（同パスへ別フォルダを作り直すと変化）
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFingerprint {
    pub product_guid: Option<String>,
    pub dir_file_id: Option<String>,
}

impl ProjectFingerprint {
    pub fn matches(&self, current: &ProjectFingerprint) -> bool {
        match (&self.product_guid, &current.product_guid) {
            (Some(a), Some(b)) if a != b => return false,
            (Some(_), None) | (None, Some(_)) => return false,
            _ => {}
        }
        if let (Some(a), Some(b)) = (&self.dir_file_id, &current.dir_file_id) {
            if a != b {
                return false;
            }
        }
        true
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackedProjectRecord {
    pub tracking_id: String,
    pub project_path: String,
    pub display_name: String,
    pub fingerprint: ProjectFingerprint,
    pub store_path: Option<String>,
    pub custom_history_root: Option<String>,
    pub state: ProjectTrackingState,
    pub pending_op_id: Option<String>,
    /// Only an explicit relink start authorizes lifting rescue_only after publication.
    #[serde(default)]
    pub pending_relink: bool,
    pub needs_relink_reason: Option<String>,
    pub unity_was_running: bool,
    pub last_captured_at: Option<String>,
    pub last_reason: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRegistry {
    pub version: u32,
    pub projects: Vec<TrackedProjectRecord>,
}

impl ProjectRegistry {
    pub fn load(data_dir: &Path) -> Result<Self, String> {
        let path = data_dir.join(PROJECTS_REGISTRY_FILE);
        let error = |reason: String| {
            format!(
                "履歴の追跡設定（{}）を確認できません。上書きを停止しました。ファイルのアクセス権を確認するか、正常な控えから復旧してください。{reason}",
                PROJECTS_REGISTRY_FILE
            )
        };
        let bytes = match fs::read(&path) {
            Ok(b) => b,
            Err(e)
                if e.kind() == std::io::ErrorKind::NotFound
                    && fs::symlink_metadata(&path)
                        .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) =>
            {
                return Ok(Self {
                    version: 1,
                    projects: Vec::new(),
                });
            }
            Err(e) => return Err(error(e.to_string())),
        };
        let value: Self = serde_json::from_slice(&bytes).map_err(|e| error(e.to_string()))?;
        if value.version != 1 {
            return Err(error("未対応の形式です。".to_owned()));
        }
        Ok(value)
    }

    pub fn save(&self, data_dir: &Path) -> Result<(), String> {
        fs::create_dir_all(data_dir)
            .map_err(|e| format!("履歴設定フォルダを作成できません: {e}"))?;
        let path = data_dir.join(PROJECTS_REGISTRY_FILE);
        let tmp = data_dir.join(format!("{PROJECTS_REGISTRY_FILE}.tmp"));
        let mut out = self.clone();
        out.version = 1;
        let bytes = serde_json::to_vec_pretty(&out)
            .map_err(|e| format!("履歴プロジェクト設定の生成に失敗しました: {e}"))?;
        fs::write(&tmp, bytes).map_err(|e| format!("履歴プロジェクト設定を書き込めません: {e}"))?;
        fs::rename(&tmp, &path)
            .map_err(|e| format!("履歴プロジェクト設定を確定できません: {e}"))?;
        Ok(())
    }

    pub fn find_by_path(&self, normalized_key: &str) -> Option<&TrackedProjectRecord> {
        self.projects
            .iter()
            .find(|p| path_norm_key(&p.project_path) == normalized_key)
    }

    pub fn find_by_path_mut(&mut self, normalized_key: &str) -> Option<&mut TrackedProjectRecord> {
        self.projects
            .iter_mut()
            .find(|p| path_norm_key(&p.project_path) == normalized_key)
    }

    pub fn find_by_id_mut(&mut self, tracking_id: &str) -> Option<&mut TrackedProjectRecord> {
        self.projects
            .iter_mut()
            .find(|p| p.tracking_id == tracking_id)
    }

    pub fn has_active(&self) -> bool {
        self.projects
            .iter()
            .any(|p| p.state == ProjectTrackingState::Active)
    }
}

/// R13: 導入前保存の確定と、パッケージ導入の予定・開始・完了を導入 ID ごとに永続追跡する台帳。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportLedgerEntry {
    pub import_id: String,
    pub project_path: String,
    pub tracking_id: Option<String>,
    pub store_path: String,
    pub before_point_id: String,
    pub package_names: Vec<String>,
    /// `"planned"` | `"started"` | `"completed"` | `"cancelled"` | `"failed"`
    pub phase: String,
    pub updated_at: String,
    pub acknowledged: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportLedger {
    pub version: u32,
    pub entries: Vec<ImportLedgerEntry>,
}

impl ImportLedger {
    pub fn load(data_dir: &Path) -> Result<Self, String> {
        let path = data_dir.join(IMPORT_LEDGER_FILE);
        let error = |reason: String| {
            format!(
                "導入履歴の台帳（{}）を確認できません。上書きを停止しました。ファイルのアクセス権を確認するか、正常な控えから復旧してください。{reason}",
                IMPORT_LEDGER_FILE
            )
        };
        let bytes = match fs::read(&path) {
            Ok(b) => b,
            Err(e)
                if e.kind() == std::io::ErrorKind::NotFound
                    && fs::symlink_metadata(&path)
                        .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) =>
            {
                return Ok(Self {
                    version: 1,
                    entries: Vec::new(),
                });
            }
            Err(e) => return Err(error(e.to_string())),
        };
        let value: Self = serde_json::from_slice(&bytes).map_err(|e| error(e.to_string()))?;
        if value.version != 1 {
            return Err(error("未対応の形式です。".to_owned()));
        }
        Ok(value)
    }

    pub fn save(&self, data_dir: &Path) -> Result<(), String> {
        fs::create_dir_all(data_dir)
            .map_err(|e| format!("導入台帳フォルダを作成できません: {e}"))?;
        let path = data_dir.join(IMPORT_LEDGER_FILE);
        let tmp = data_dir.join(format!("{IMPORT_LEDGER_FILE}.tmp"));
        let mut out = self.clone();
        out.version = 1;
        // A long batch must never evict a pending rescue.
        let mut remove = out.entries.len().saturating_sub(64);
        out.entries.retain(|e| {
            if remove > 0 && e.acknowledged {
                remove -= 1;
                false
            } else {
                true
            }
        });
        let bytes = serde_json::to_vec_pretty(&out)
            .map_err(|e| format!("導入台帳の生成に失敗しました: {e}"))?;
        fs::write(&tmp, bytes).map_err(|e| format!("導入台帳を書き込めません: {e}"))?;
        fs::rename(&tmp, &path).map_err(|e| format!("導入台帳を確定できません: {e}"))?;
        Ok(())
    }

    pub fn unresolved(&self) -> Vec<ImportLedgerEntry> {
        self.entries
            .iter()
            .filter(|e| !e.acknowledged && matches!(e.phase.as_str(), "planned" | "started"))
            .cloned()
            .collect()
    }
}

pub(crate) fn path_norm_key(raw: &str) -> String {
    let mut s = raw.trim().replace('/', "\\").to_ascii_lowercase();
    if let Some(rest) = s.strip_prefix(r"\\?\unc\") {
        s = format!(r"\\{rest}");
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        s = rest.to_string();
    }
    while s.len() > 3 && s.ends_with('\\') {
        s.pop();
    }
    s
}

pub(crate) fn generate_hex_id(bytes_len: usize) -> Result<String, String> {
    let mut buf = vec![0u8; bytes_len];
    getrandom::fill(&mut buf).map_err(|_| "識別子を生成できません".to_string())?;
    Ok(buf.iter().map(|b| format!("{b:02x}")).collect())
}

pub(crate) fn utc_now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

pub(crate) fn compute_fingerprint(project_root: &Path) -> ProjectFingerprint {
    let product_guid = read_unity_product_guid(project_root);
    let dir_file_id = read_dir_file_id(project_root);
    ProjectFingerprint {
        product_guid,
        dir_file_id,
    }
}

fn read_unity_product_guid(project_root: &Path) -> Option<String> {
    let path = project_root
        .join("ProjectSettings")
        .join("ProjectSettings.asset");
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > 512 * 1024 {
        return None;
    }
    let text = fs::read_to_string(&path).ok()?;
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("productGUID:") {
            let val = rest.trim();
            if !val.is_empty() {
                return Some(val.to_string());
            }
        }
    }
    None
}

#[cfg(windows)]
fn read_dir_file_id(dir: &Path) -> Option<String> {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS, GetFileInformationByHandle,
    };
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(dir)
        .ok()?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: valid handle open for this call and initialized output struct.
    let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) };
    if ok == 0 {
        return None;
    }
    Some(format!(
        "{:08x}:{:08x}{:08x}",
        info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow
    ))
}

#[cfg(not(windows))]
fn read_dir_file_id(_dir: &Path) -> Option<String> {
    None
}

/// 指定パス（または最も近い既存親フォルダ）があるドライブの空き容量（バイト）を返す。
#[cfg(windows)]
pub(crate) fn disk_free_bytes(path: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let mut cur: PathBuf = path.to_path_buf();
    while !cur.exists() {
        let parent = cur.parent()?;
        cur = parent.to_path_buf();
    }
    let mut wide: Vec<u16> = cur.as_os_str().encode_wide().collect();
    wide.push(0);
    let mut free_avail: u64 = 0;
    let mut total: u64 = 0;
    let mut total_free: u64 = 0;
    // SAFETY: null-terminated wide path and valid u64 pointers.
    let ok =
        unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), &mut free_avail, &mut total, &mut total_free) };
    (ok != 0).then_some(free_avail)
}

#[cfg(not(windows))]
pub(crate) fn disk_free_bytes(_path: &Path) -> Option<u64> {
    None
}

/// `Assets` / `Packages` / `ProjectSettings` の合計サイズとファイル数を軽く見積もる（読取専用）。
pub(crate) fn estimate_unity_scope(project_root: &Path) -> (u64, usize) {
    let mut total_bytes: u64 = 0;
    let mut total_files: usize = 0;
    for top in ["Assets", "Packages", "ProjectSettings"] {
        let dir = project_root.join(top);
        if !dir.is_dir() {
            continue;
        }
        for entry in walkdir::WalkDir::new(&dir)
            .follow_links(false)
            .into_iter()
            .flatten()
        {
            if entry.file_type().is_file() {
                if let Ok(meta) = entry.metadata() {
                    total_bytes = total_bytes.saturating_add(meta.len());
                    total_files = total_files.saturating_add(1);
                }
            }
        }
    }
    (total_bytes, total_files)
}

/// Only an absent file proves a missing package. Unreadable or ambiguous data stays unknown.
pub(crate) fn inspect_dependency_notes(
    read: impl Fn(&str) -> Result<Option<String>, ()>,
) -> (String, Vec<String>) {
    let json = |path: &str| -> Result<Option<serde_json::Value>, ()> {
        read(path)?
            .map(|s| serde_json::from_str(s.trim_start_matches('\u{feff}')).map_err(|_| ()))
            .transpose()
    };
    let Ok(Some(manifest)) = json("Packages/vpm-manifest.json") else {
        return (
            "unverified".into(),
            vec!["VPM マニフェストがないか、読み取れません。".into()],
        );
    };
    let mut packages = std::collections::BTreeMap::new();
    let mut unknown = false;
    for section in ["dependencies", "locked"] {
        let Some(value) = manifest.get(section) else {
            continue;
        };
        let Some(map) = value.as_object() else {
            unknown = true;
            continue;
        };
        for (name, spec) in map {
            if !crate::unity_index_store::vpm_folder_name(name) {
                unknown = true;
                continue;
            }
            let version = spec
                .get("version")
                .and_then(|v| v.as_str())
                .filter(|v| !v.is_empty() && section == "locked");
            packages.insert(name, version);
        }
    }
    let mut missing = Vec::new();
    let mut checked = 0;
    for (name, version) in &packages {
        match json(&format!("Packages/{name}/package.json")) {
            Ok(None) => {
                missing.push(version.map_or_else(|| name.to_string(), |v| format!("{name} {v}")))
            }
            Ok(Some(pkg)) if pkg["name"].as_str() == Some(name.as_str()) => {
                match (version, pkg["version"].as_str()) {
                    (Some(want), Some(got)) if *want == got => checked += 1,
                    (Some(want), Some(got)) => {
                        missing.push(format!("{name}（必要 {want}、検出 {got}）"))
                    }
                    _ => unknown = true,
                }
            }
            _ => unknown = true,
        }
    }
    let mut notes = vec![format!(
        "VPM パッケージ {} 件のうち、名前とバージョンが一致したものは {checked} 件です。",
        packages.len()
    )];
    let status = if !missing.is_empty() {
        notes.push(format!(
            "不足またはバージョン違い {} 件　{}",
            missing.len(),
            missing.join("、")
        ));
        "missing"
    } else if unknown || packages.is_empty() {
        "unverified"
    } else {
        "ok"
    };
    if unknown {
        notes.push("一部の依存関係は確認できませんでした。".into());
    }
    (status.into(), notes)
}
