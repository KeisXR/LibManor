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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreBinding {
    pub store_id: String,
    pub directory_id: String,
}

const REPAIR: &str = "[履歴修復]";

fn read_regular(path: &Path) -> Result<Option<Vec<u8>>, String> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("履歴設定のアクセス権を確認してください。{e}")),
        Ok(m) if !m.is_file() => return Err("履歴設定が通常ファイルではありません。".into()),
        Ok(_) => {}
    }
    fs::read(path)
        .map(Some)
        .map_err(|e| format!("履歴設定を読み取れません。アクセス権を確認してください。{e}"))
}

// The caller holds registry_lock. Write through a fresh file, never truncate the old one.
fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let tmp = path.with_extension(format!("{}.tmp", generate_hex_id(12)?));
    let result = (|| -> std::io::Result<()> {
        let mut f = fs::File::create_new(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, path)
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(tmp);
        return Err(format!("履歴設定を確定できません。{e}"));
    }
    Ok(())
}

/// Before-images for one store switch, held under registry_lock. A normal save
/// rotates the recovery files, so saving the old struct again is not sufficient.
#[derive(Default)]
pub(crate) struct StoreMoveUndo(Vec<(PathBuf, Option<Vec<u8>>)>);

impl StoreMoveUndo {
    pub(crate) fn capture_record(&mut self, dir: &Path, name: &str) -> Result<(), String> {
        for suffix in [".prev", ".initialized", ".bak", ""] {
            let path = dir.join(format!("{name}{suffix}"));
            let bytes = read_regular(&path)?;
            self.0.push((path, bytes));
        }
        Ok(())
    }

    pub(crate) fn receipt_written(&mut self, path: PathBuf, previous: Vec<u8>) {
        self.0.push((path, Some(previous)));
    }

    pub(crate) fn rollback(self) -> Result<(), String> {
        let mut errors = Vec::new();
        for (path, original) in self.0.into_iter().rev() {
            if read_regular(&path).as_ref().ok() == Some(&original) {
                continue;
            }
            let result = match original {
                Some(bytes) => atomic_write(&path, &bytes),
                None => fs::remove_file(&path).map_err(|e| e.to_string()),
            };
            if let Err(err) = result {
                errors.push(format!("{}: {err}", path.display()));
            }
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join(" / "))
        }
    }
}

fn load_record<T: serde::de::DeserializeOwned + Default>(
    dir: &Path,
    name: &str,
    label: &str,
    validate: fn(&T) -> Result<(), String>,
) -> Result<T, String> {
    let backup = dir.join(format!("{name}.bak"));
    let Some(bytes) = read_regular(&dir.join(name))? else {
        if (name == PROJECTS_REGISTRY_FILE
            && dir.join("history_roots.json").try_exists().unwrap_or(true))
            || [
                backup,
                dir.join(format!("{name}.prev")),
                dir.join(format!("{name}.initialized")),
            ]
            .iter()
            .any(|p| p.try_exists().unwrap_or(true))
        {
            return Err(format!(
                "{REPAIR} {label}が見つかりません。導入と記録を保留しました。"
            ));
        }
        return Ok(T::default());
    };
    let value: T = serde_json::from_slice(&bytes).map_err(|_| {
        format!("{REPAIR} {label}を読み取れません。破損した設定を保全して修復できます。")
    })?;
    validate(&value)?;
    // Cover upgrades before the first subsequent write, including read-only status checks.
    if !backup.try_exists().map_err(|e| e.to_string())? {
        atomic_write(&backup, &bytes)?;
    }
    Ok(value)
}

fn save_record(dir: &Path, name: &str, value: &impl Serialize) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
    let backup = dir.join(format!("{name}.bak"));
    if let Some(prev) = read_regular(&backup)? {
        if prev != bytes {
            atomic_write(&dir.join(format!("{name}.prev")), &prev)?;
        }
    }
    let marker = dir.join(format!("{name}.initialized"));
    if !marker.try_exists().map_err(|e| e.to_string())? {
        atomic_write(&marker, b"1")?;
    }
    // A backup is a candidate, never authorization to begin tracking or retry an import.
    atomic_write(&backup, &bytes)?;
    atomic_write(&dir.join(name), &bytes)
}

fn repair_candidate<T: serde::de::DeserializeOwned + Default>(
    dir: &Path,
    name: &str,
    validate: fn(&T) -> Result<(), String>,
) -> Result<T, String> {
    if let Some(bytes) = read_regular(&dir.join(name))? {
        let archive = dir.join(format!("{name}.{}.damaged", generate_hex_id(12)?));
        atomic_write(&archive, &bytes)?;
    }
    for suffix in ["bak", "prev"] {
        if let Some(bytes) = read_regular(&dir.join(format!("{name}.{suffix}")))? {
            if let Ok(candidate) = serde_json::from_slice::<T>(&bytes) {
                if validate(&candidate).is_ok() {
                    return Ok(candidate);
                }
            }
        }
    }
    Ok(T::default())
}

pub(crate) fn requires_repair<T>(result: Result<T, String>) -> Result<bool, String> {
    match result {
        Ok(_) => Ok(false),
        Err(e) if e.starts_with(REPAIR) => Ok(true),
        Err(e) => Err(e),
    }
}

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
    #[serde(default)]
    pub store_binding: Option<StoreBinding>,
    pub custom_history_root: Option<String>,
    pub state: ProjectTrackingState,
    pub pending_op_id: Option<String>,
    /// Only an explicit relink start authorizes lifting rescue_only after publication.
    #[serde(default)]
    pub pending_relink: bool,
    pub needs_relink_reason: Option<String>,
    pub unity_was_running: bool,
    /// Only backups acknowledged during the current editor session qualify for crash recovery.
    #[serde(default)]
    pub session_backup_id: Option<String>,
    #[serde(flatten)]
    pub backup: EditorBackups,
    #[serde(default)]
    pub backup_recovery_pending: bool,
    #[serde(default)]
    pub backup_recovery_id: Option<String>,
    pub last_captured_at: Option<String>,
    pub last_reason: Option<String>,
    pub last_error: Option<String>,
}

/// Candidate order is the Unity publication order, independent of catalog
/// edits (including promotion), disk captures and system clock changes.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct EditorBackups {
    pub editor_session: String,
    earlier_session_ids: Vec<String>,
    backup_recovery_ids: Vec<String>,
    backup_recovery_incomplete: bool,
    pub backup_revision: u64,
    pub backup_warning: Option<String>,
    pub last_backup_at: Option<String>,
    session_incomplete: bool,
}

impl TrackedProjectRecord {
    pub(crate) fn start_editor_session(&mut self, session: &str) -> bool {
        if self.backup.editor_session == session {
            return false;
        }
        self.backup.editor_session = session.into();
        self.session_backup_id = None;
        self.backup.earlier_session_ids.clear();
        self.backup.session_incomplete = false;
        self.unity_was_running = true;
        true
    }

    pub(crate) fn record_edit(&mut self, id: &str, captured_at: Option<&str>) {
        self.unity_was_running = true;
        let earlier = &mut self.backup.earlier_session_ids;
        if let Some(previous) = self.session_backup_id.replace(id.into()) {
            earlier.retain(|p| p != id);
            if previous != id {
                earlier.insert(0, previous);
            }
        }
        if let Some(at) = captured_at {
            self.backup.last_backup_at = Some(at.to_owned());
        }
        self.backup.session_incomplete = false;
        self.backup.backup_warning = None;
        self.backup.backup_revision = self.backup.backup_revision.saturating_add(1);
    }

    pub(crate) fn backup_problem(&mut self, code: &str, revision: u64) -> bool {
        // A delayed warning must not undo a successful capture.
        if revision != self.backup.backup_revision {
            return false;
        }
        let text = match code {
            "untitled" => {
                "新規シーンを含むためバックアップを見送りました。Unity でシーンを一度保存してください。"
            }
            "asset" => {
                "未対応のアセットに未保存の変更があります。Unity で内容を確認して保存してください。"
            }
            "copy" => {
                "編集中の変更を安全に複製できませんでした。Prefab の構成変更や未保存のファイルを確認し、Unity で保存してください。"
            }
            "capture" => {
                "記録の完了を確認できませんでした。接続と保存先の空き容量を確認し、Unity からもう一度記録してください。"
            }
            _ => return false,
        };
        let changed =
            !self.backup.session_incomplete || self.backup.backup_warning.as_deref() != Some(text);
        self.backup.session_incomplete = true;
        self.backup.backup_warning = Some(text.into());
        changed
    }

    pub(crate) fn end_editor_session(&mut self, stale_lock: bool) {
        self.unity_was_running = false;
        self.backup.editor_session.clear();
        self.dismiss_backup_recovery();
        if stale_lock && self.session_backup_id.is_some() {
            self.backup_recovery_id = self.session_backup_id.take();
            self.backup_recovery_pending = true;
            self.backup.backup_recovery_ids = std::mem::take(&mut self.backup.earlier_session_ids);
            self.backup.backup_recovery_incomplete = self.backup.session_incomplete;
        }
        self.session_backup_id = None;
        self.backup.earlier_session_ids.clear();
        self.backup.session_incomplete = false;
    }

    pub(crate) fn dismiss_backup_recovery(&mut self) {
        self.backup_recovery_id = None;
        self.backup_recovery_pending = false;
        self.backup.backup_recovery_ids.clear();
        self.backup.backup_recovery_incomplete = false;
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRegistry {
    pub version: u32,
    pub projects: Vec<TrackedProjectRecord>,
}

impl ProjectRegistry {
    /// Distribution handoff must not create backups or repair the source registry.
    pub(crate) fn read_for_handoff(data_dir: &Path) -> Result<Self, String> {
        let Some(bytes) = read_regular(&data_dir.join(PROJECTS_REGISTRY_FILE))? else {
            return Ok(Self::default());
        };
        let registry: Self = serde_json::from_slice(&bytes)
            .map_err(|_| "GitHub 版の改変履歴の登録情報を読み取れません。")?;
        registry.validate()?;
        Ok(registry)
    }

    fn validate(&self) -> Result<(), String> {
        if self.version != 1 {
            return Err("未対応の履歴設定のため上書きを停止しました。".into());
        }

        let mut paths = std::collections::HashSet::new();
        let mut ids = std::collections::HashSet::new();
        let mut stores = std::collections::HashSet::new();
        let mut bindings = std::collections::HashSet::new();
        for p in &self.projects {
            if p.tracking_id.is_empty()
                || p.project_path.is_empty()
                || !paths.insert(path_norm_key(&p.project_path))
                || !ids.insert(&p.tracking_id)
                || p.store_path
                    .as_ref()
                    .is_some_and(|s| !stores.insert(path_norm_key(s)))
                || p.store_binding
                    .as_ref()
                    .is_some_and(|b| !bindings.insert(&b.store_id))
            {
                return Err(format!(
                    "{REPAIR} 追跡先の重複または不正な登録を検出しました。"
                ));
            }
        }
        Ok(())
    }
    pub fn load(data_dir: &Path) -> Result<Self, String> {
        load_record(
            data_dir,
            PROJECTS_REGISTRY_FILE,
            "履歴の追跡設定",
            Self::validate,
        )
    }
    pub fn repair_candidate(data_dir: &Path) -> Result<Self, String> {
        repair_candidate(data_dir, PROJECTS_REGISTRY_FILE, Self::validate)
    }
    pub fn save(&self, data_dir: &Path) -> Result<(), String> {
        fs::create_dir_all(data_dir)
            .map_err(|e| format!("履歴設定フォルダを作成できません: {e}"))?;
        let mut out = self.clone();
        out.version = 1;
        out.validate()?;
        save_record(data_dir, PROJECTS_REGISTRY_FILE, &out)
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
    fn validate(&self) -> Result<(), String> {
        if self.version != 1 {
            return Err("未対応の履歴設定のため上書きを停止しました。".into());
        }

        Ok(())
    }
    pub fn load(data_dir: &Path) -> Result<Self, String> {
        load_record(data_dir, IMPORT_LEDGER_FILE, "導入台帳", Self::validate)
    }
    pub fn repair_candidate(data_dir: &Path) -> Result<Self, String> {
        repair_candidate(data_dir, IMPORT_LEDGER_FILE, Self::validate)
    }
    pub fn save(&self, data_dir: &Path) -> Result<(), String> {
        fs::create_dir_all(data_dir)
            .map_err(|e| format!("導入台帳フォルダを作成できません: {e}"))?;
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
        out.validate()?;
        save_record(data_dir, IMPORT_LEDGER_FILE, &out)
    }

    pub fn unresolved(&self) -> Vec<ImportLedgerEntry> {
        self.entries
            .iter()
            .filter(|e| {
                !e.acknowledged && matches!(e.phase.as_str(), "planned" | "started" | "unknown")
            })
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
pub(crate) fn read_dir_file_id(dir: &Path) -> Option<String> {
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
pub(crate) fn read_dir_file_id(_dir: &Path) -> Option<String> {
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
