#![allow(dead_code)]
//! ローカル履歴のビジュアル改変履歴・改変アルバム保存層（`<store_root>/visuals/`）。
//!
//! - `library.sqlite` に一切依存せず、ストア配下 `<store_root>/visuals/` に自己完結する（R03 独立復旧非阻害）。
//! - 読取系は `<store_root>/visuals/` を遅延作成しない（`Store::create` 前にディレクトリを作らない）。
//! - 画像実体は `blobs/sha256/<aa>/<bb>/<sha256>.<ext>` へ内容ハッシュ重複排除＆原子的書込で保存し、
//!   手動写真は再エンコードにより EXIF / GPS 等のメタデータを完全に剥離する。
//! - WebView 高速配信用に `<app_data_dir>/local_history_visual_cache/<store_id>/<sha256>.<ext>` へ
//!   表示ミラーキャッシュを原子的生成し、再生成可能キャッシュとして分離集計・削除できる。

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};

use image::imageops::FilterType;
use image::metadata::Orientation;
use image::{DynamicImage, GenericImageView, ImageDecoder, ImageFormat, ImageReader};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const VISUAL_FORMAT_VERSION: u32 = 1;
pub const VISUALS_DIR_NAME: &str = "visuals";
pub const DISPLAY_CACHE_SUBDIR: &str = "local_history_visual_cache";

pub const MAX_AUTO_CAPTURE_IMAGE_BYTES: usize = 6 * 1024 * 1024;
pub const MAX_MANUAL_PHOTO_BYTES: usize = 20 * 1024 * 1024;
pub const MAX_MATERIAL_SNAPSHOT_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_IMAGE_PIXELS: u64 = 64_000_000;
pub const MANUAL_MAX_EDGE: u32 = 2048;
pub const THUMB_MAX_EDGE: u32 = 384;

pub const DEFAULT_DEBOUNCE_SECONDS: u32 = 3;
pub const DEFAULT_MIN_INTERVAL_SECONDS: u32 = 30;
pub const DEFAULT_WARN_BYTES: u64 = 500 * 1024 * 1024;
pub const DEFAULT_LIMIT_BYTES: u64 = 1024 * 1024 * 1024;
pub const DEFAULT_MAX_FREEZE_MS: u32 = 500;

const MANIFEST_FILE: &str = "manifest.json";
const SETTINGS_FILE: &str = "settings.json";
const AVATARS_FILE: &str = "avatars.json";
const RECORDS_DIR: &str = "records";
const BLOBS_DIR: &str = "blobs";
const THUMBS_DIR: &str = "thumbs";
const SNAPSHOTS_DIR: &str = "snapshots";
const SHA256_DIR: &str = "sha256";

const SUPPORTED_MANUAL_EXTENSIONS: [&str; 4] = ["png", "jpg", "jpeg", "webp"];

fn default_true() -> bool {
    true
}

fn default_working_backup_limit() -> u32 {
    100
}

fn default_debounce_seconds() -> u32 {
    DEFAULT_DEBOUNCE_SECONDS
}

fn default_min_interval_seconds() -> u32 {
    DEFAULT_MIN_INTERVAL_SECONDS
}

fn default_warn_bytes() -> u64 {
    DEFAULT_WARN_BYTES
}

fn default_limit_bytes() -> u64 {
    DEFAULT_LIMIT_BYTES
}

fn default_max_freeze_ms() -> u32 {
    DEFAULT_MAX_FREEZE_MS
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualManifest {
    pub visual_format_version: u32,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub record_count: usize,
    #[serde(default)]
    pub avatar_count: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VisualEvalMode {
    #[default]
    #[serde(alias = "savedAssets")]
    SavedAssets,
    #[serde(alias = "ndmfPreview")]
    NdmfPreview,
    #[serde(alias = "postBuild")]
    PostBuild,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualSettings {
    #[serde(default = "default_true")]
    pub auto_capture_enabled: bool,
    #[serde(default)]
    pub capture_inactive_avatars: bool,
    #[serde(default = "default_working_backup_limit")]
    pub working_backup_limit: u32,
    #[serde(default = "default_debounce_seconds")]
    pub debounce_seconds: u32,
    #[serde(default = "default_min_interval_seconds")]
    pub min_interval_seconds: u32,
    #[serde(default)]
    pub eval_mode: VisualEvalMode,
    #[serde(default = "default_warn_bytes")]
    pub warn_bytes: u64,
    #[serde(default = "default_limit_bytes")]
    pub limit_bytes: u64,
    #[serde(default = "default_max_freeze_ms")]
    pub max_freeze_ms: u32,
}

impl Default for VisualSettings {
    fn default() -> Self {
        Self {
            auto_capture_enabled: true,
            capture_inactive_avatars: false,
            working_backup_limit: default_working_backup_limit(),
            debounce_seconds: DEFAULT_DEBOUNCE_SECONDS,
            min_interval_seconds: DEFAULT_MIN_INTERVAL_SECONDS,
            eval_mode: VisualEvalMode::SavedAssets,
            warn_bytes: DEFAULT_WARN_BYTES,
            limit_bytes: DEFAULT_LIMIT_BYTES,
            max_freeze_ms: DEFAULT_MAX_FREEZE_MS,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", from = "VisualSettingsPatchWire")]
pub struct VisualSettingsPatch {
    pub auto_capture_enabled: Option<bool>,
    pub capture_inactive_avatars: Option<bool>,
    pub working_backup_limit: Option<u32>,
    pub debounce_seconds: Option<u32>,
    pub min_interval_seconds: Option<u32>,
    pub eval_mode: Option<VisualEvalMode>,
    pub warn_bytes: Option<u64>,
    pub limit_bytes: Option<u64>,
    pub max_freeze_ms: Option<u32>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VisualSettingsPatchWire {
    #[serde(default)]
    auto_capture_enabled: Option<bool>,
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    capture_inactive_avatars: Option<bool>,
    #[serde(default)]
    working_backup_limit: Option<u32>,
    #[serde(default)]
    debounce_seconds: Option<u32>,
    #[serde(default)]
    min_interval_seconds: Option<u32>,
    #[serde(default)]
    eval_mode: Option<VisualEvalMode>,
    #[serde(default)]
    warn_bytes: Option<u64>,
    #[serde(default)]
    limit_bytes: Option<u64>,
    #[serde(default)]
    max_bytes: Option<u64>,
    #[serde(default)]
    max_freeze_ms: Option<u32>,
    #[serde(default)]
    max_capture_duration_ms: Option<u32>,
}

impl From<VisualSettingsPatchWire> for VisualSettingsPatch {
    fn from(w: VisualSettingsPatchWire) -> Self {
        Self {
            auto_capture_enabled: w.auto_capture_enabled.or(w.enabled),
            capture_inactive_avatars: w.capture_inactive_avatars,
            working_backup_limit: w.working_backup_limit,
            debounce_seconds: w.debounce_seconds,
            min_interval_seconds: w.min_interval_seconds,
            eval_mode: w.eval_mode,
            warn_bytes: w.warn_bytes,
            limit_bytes: w.limit_bytes.or(w.max_bytes),
            max_freeze_ms: w.max_freeze_ms.or(w.max_capture_duration_ms),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Vec3F32 {
    pub x: f32,
    pub y: f32,
    pub z: f32,
}

impl Vec3F32 {
    fn is_finite(&self) -> bool {
        self.x.is_finite() && self.y.is_finite() && self.z.is_finite()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraShotFraming {
    pub target: Vec3F32,
    pub forward: Vec3F32,
    pub distance: f32,
    pub fov: f32,
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
}

impl CameraShotFraming {
    fn validate(&self, label: &str) -> Result<(), String> {
        if !self.target.is_finite() || !self.forward.is_finite() {
            return Err(format!("{label}: カメラ座標に無効な数値が含まれています"));
        }
        if !self.distance.is_finite() || self.distance <= 0.0 {
            return Err(format!("{label}: カメラ距離が不正です"));
        }
        if !self.fov.is_finite() || self.fov <= 0.0 || self.fov >= 180.0 {
            return Err(format!("{label}: カメラ画角（FOV）が不正です"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraFramingAnchor {
    pub full_body: CameraShotFraming,
    pub face_closeup: CameraShotFraming,
    #[serde(default)]
    pub foot_y: Option<f32>,
    #[serde(default)]
    pub head_y: Option<f32>,
    #[serde(default)]
    pub basis: Option<String>,
    #[serde(default)]
    pub extra: Option<serde_json::Value>,
}

impl CameraFramingAnchor {
    fn validate(&self) -> Result<(), String> {
        self.full_body.validate("fullBody")?;
        self.face_closeup.validate("faceCloseup")?;
        if let Some(y) = self.foot_y {
            if !y.is_finite() {
                return Err("footY が不正です".into());
            }
        }
        if let Some(y) = self.head_y {
            if !y.is_finite() {
                return Err("headY が不正です".into());
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualAvatarRecord {
    pub avatar_id: String,
    pub display_name: String,
    #[serde(default)]
    pub source_scene: Option<String>,
    #[serde(default)]
    pub object_id: Option<String>,
    #[serde(default)]
    pub cover_visual_id: Option<String>,
    #[serde(default)]
    pub framing_anchor: Option<CameraFramingAnchor>,
    #[serde(default)]
    pub framing_revision: u32,
    #[serde(default)]
    pub framing_reset_requested: bool,
    #[serde(default)]
    pub recapture_requested: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recapture_eval_mode: Option<VisualEvalMode>,
    #[serde(default)]
    pub last_scene_revision: Option<String>,
    #[serde(default)]
    pub is_primary: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_active_in_scene: Option<bool>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VisualKind {
    #[serde(alias = "autoCapture")]
    AutoCapture,
    #[serde(alias = "manualPhoto")]
    ManualPhoto,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BindingBasis {
    #[serde(alias = "exactCapture")]
    ExactCapture,
    #[serde(alias = "verifiedUnchanged")]
    VerifiedUnchanged,
    #[serde(alias = "visualOnly")]
    VisualOnly,
    #[serde(alias = "manualAttachment")]
    ManualAttachment,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualImageRef {
    pub sha256: String,
    pub ext: String,
    pub width: u32,
    pub height: u32,
    pub bytes: u64,
    #[serde(default)]
    pub thumb_sha256: Option<String>,
    #[serde(default)]
    pub thumb_ext: Option<String>,
    #[serde(default)]
    pub thumb_width: Option<u32>,
    #[serde(default)]
    pub thumb_height: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualRecord {
    pub visual_id: String,
    pub avatar_id: String,
    pub kind: VisualKind,
    pub binding_basis: BindingBasis,
    #[serde(default)]
    pub point_id: Option<String>,
    #[serde(default)]
    pub content_id: Option<String>,
    #[serde(default)]
    pub op_id: Option<String>,
    pub captured_at: String,
    #[serde(default)]
    pub full_body: Option<VisualImageRef>,
    #[serde(default)]
    pub face_closeup: Option<VisualImageRef>,
    #[serde(default)]
    pub manual_image: Option<VisualImageRef>,
    #[serde(default)]
    pub capture_spec_version: Option<u32>,
    #[serde(default)]
    pub framing_revision: Option<u32>,
    #[serde(default)]
    pub overflow_detected: bool,
    #[serde(default)]
    pub eval_mode: Option<VisualEvalMode>,
    #[serde(default)]
    pub capture_duration_ms: Option<u32>,
    #[serde(default)]
    pub unity_version: Option<String>,
    #[serde(default)]
    pub color_space: Option<String>,
    #[serde(default)]
    pub render_pipeline: Option<String>,
    #[serde(default)]
    pub background_preset: Option<String>,
    #[serde(default)]
    pub lighting_preset: Option<String>,
    #[serde(default)]
    pub pose_preset: Option<String>,
    #[serde(default)]
    pub plugin_versions: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub material_snapshot_sha256: Option<String>,
    /// 後方互換のための旧インライン保持フィールド。新規保存では外部化（`material_snapshot_sha256`）し `None` を書く。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub material_snapshot: Option<serde_json::Value>,
    #[serde(default)]
    pub starred: bool,
    #[serde(default)]
    pub note: Option<String>,
}

impl VisualRecord {
    pub fn has_material_snapshot(&self) -> bool {
        self.material_snapshot_sha256
            .as_deref()
            .is_some_and(is_valid_sha256)
            || self.material_snapshot.is_some()
    }
}

#[derive(Debug, Clone)]
pub struct AutoCaptureInput {
    pub avatar_id: String,
    pub display_name: Option<String>,
    pub source_scene: Option<String>,
    pub object_id: Option<String>,
    pub binding_basis: BindingBasis,
    pub point_id: Option<String>,
    pub content_id: Option<String>,
    pub op_id: Option<String>,
    pub captured_at: Option<String>,
    pub full_body_bytes: Option<Vec<u8>>,
    pub face_closeup_bytes: Option<Vec<u8>>,
    pub framing_anchor: Option<CameraFramingAnchor>,
    pub capture_spec_version: Option<u32>,
    pub overflow_detected: bool,
    pub eval_mode: Option<VisualEvalMode>,
    pub capture_duration_ms: Option<u32>,
    pub unity_version: Option<String>,
    pub color_space: Option<String>,
    pub plugin_versions: BTreeMap<String, String>,
    pub material_snapshot: Option<serde_json::Value>,
    pub note: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ManualPhotoInput {
    pub avatar_id: String,
    pub display_name: Option<String>,
    pub point_id: Option<String>,
    pub content_id: Option<String>,
    pub image_bytes: Vec<u8>,
    pub taken_at: Option<String>,
    pub note: Option<String>,
    pub starred: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogPointInfo {
    pub point_id: String,
    pub captured_at: String,
    pub content_id: String,
    pub reason: String,
    pub protected: bool,
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogDeadInfo {
    pub point_id: String,
    pub content_id: String,
    pub expired: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VisualRestoreState {
    #[serde(alias = "restorable")]
    Restorable,
    #[serde(alias = "workingBackup")]
    WorkingBackup,
    #[serde(alias = "manualAttachedLive")]
    ManualAttachedLive,
    #[serde(alias = "visualOnly")]
    VisualOnly,
    #[serde(alias = "expiredBackup")]
    ExpiredBackup,
    #[serde(alias = "deletedPoint")]
    DeletedPoint,
    #[serde(alias = "missingOrMismatch")]
    MissingOrMismatch,
    #[serde(alias = "manualOnly")]
    ManualOnly,
}

impl VisualRestoreState {
    pub fn is_live_verified(self) -> bool {
        matches!(
            self,
            Self::Restorable | Self::WorkingBackup | Self::ManualAttachedLive
        )
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualTimelineFilter {
    #[serde(default)]
    pub kind: Option<VisualKind>,
    #[serde(default)]
    pub starred_only: bool,
    #[serde(default)]
    pub restorable_only: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualTimelineItem {
    pub record: VisualRecord,
    pub restore_state: VisualRestoreState,
    pub protected: bool,
    pub point_reason: Option<String>,
    /// 生存復元点の検証状態（`"unverified"` | `"verified"` | `"missing"`）。紐付けなし/削除済み等は `None`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub point_status: Option<String>,
    pub full_body_thumb_path: Option<String>,
    pub face_thumb_path: Option<String>,
    pub full_body_path: Option<String>,
    pub face_path: Option<String>,
    pub manual_thumb_path: Option<String>,
    pub manual_path: Option<String>,
    pub nearest_prev_point_id: Option<String>,
    pub nearest_next_point_id: Option<String>,
    pub same_look_group_id: Option<String>,
    pub same_look_count: usize,
    pub same_look_is_head: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualTimelineReply {
    pub store_id: String,
    pub avatars: Vec<VisualAvatarRecord>,
    pub items: Vec<VisualTimelineItem>,
    pub total_records: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualCompareSide {
    pub record: VisualRecord,
    pub restore_state: VisualRestoreState,
    pub protected: bool,
    pub point_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub point_status: Option<String>,
    #[serde(default)]
    pub uncaptured_point: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub missing_reason: Option<String>,
    pub full_body_path: Option<String>,
    pub full_body_thumb_path: Option<String>,
    pub face_path: Option<String>,
    pub face_thumb_path: Option<String>,
    pub manual_path: Option<String>,
    pub manual_thumb_path: Option<String>,
    pub material_snapshot: Option<serde_json::Value>,
}

/// ストアロック外でデコード・WebP エンコード・サムネイル縮小を完了させた自動撮影画像。
#[derive(Debug, Clone)]
pub struct PreparedAutoImage {
    pub width: u32,
    pub height: u32,
    pub blob_bytes: Vec<u8>,
    pub blob_sha256: String,
    pub thumb_bytes: Vec<u8>,
    pub thumb_sha256: String,
    pub thumb_width: u32,
    pub thumb_height: u32,
}

#[derive(Debug, Clone, Default)]
pub struct AutoCaptureCommitOptions {
    pub prepared_full_body: Option<PreparedAutoImage>,
    pub prepared_face_closeup: Option<PreparedAutoImage>,
    pub is_manual_recapture: bool,
    pub applied_framing_reset: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualFullCachePaths {
    pub visual_id: String,
    pub full_body_path: Option<String>,
    pub face_path: Option<String>,
    pub manual_path: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualCompareWarnings {
    pub avatar_mismatch: bool,
    pub manual_photo_involved: bool,
    pub framing_revision_mismatch: bool,
    pub eval_mode_mismatch: bool,
    pub capture_spec_mismatch: bool,
    pub unity_version_mismatch: bool,
    pub color_space_mismatch: bool,
    pub overflow_detected: bool,
    pub missing_side_reasons: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualCompareReply {
    pub left: VisualCompareSide,
    pub right: VisualCompareSide,
    pub warnings: VisualCompareWarnings,
    pub left_material_snapshot: Option<serde_json::Value>,
    pub right_material_snapshot: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualStorageBreakdown {
    pub auto_capture_bytes: u64,
    pub manual_photo_bytes: u64,
    pub thumb_cache_bytes: u64,
    pub mirror_cache_bytes: u64,
    pub metadata_bytes: u64,
    pub total_store_bytes: u64,
    pub warn_bytes: u64,
    pub limit_bytes: u64,
    pub over_warn: bool,
    pub over_limit: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisualCacheClearResult {
    pub removed_thumb_bytes: u64,
    pub removed_mirror_bytes: u64,
    pub removed_files: usize,
}

// ---------------------------------------------------------------------------
// Strict validation & path helpers
// ---------------------------------------------------------------------------

/// `store_id` / `visual_id` / `avatar_id` の厳格検証（パストラバーサル防止）。
pub fn is_valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn validate_id(label: &str, id: &str) -> Result<(), String> {
    if is_valid_id(id) {
        Ok(())
    } else {
        Err(format!("{label} の形式が不正です"))
    }
}

/// SHA-256 16 進小文字 64 桁の厳格検証。
pub fn is_valid_sha256(hex: &str) -> bool {
    hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn validate_sha256(hex: &str) -> Result<(), String> {
    if is_valid_sha256(hex) {
        Ok(())
    } else {
        Err("画像ハッシュ（SHA-256）の形式が不正です".into())
    }
}

pub fn is_valid_image_ext(ext: &str) -> bool {
    matches!(ext, "webp" | "png")
}

fn validate_image_ext(ext: &str) -> Result<(), String> {
    if is_valid_image_ext(ext) {
        Ok(())
    } else {
        Err("サポートされていない画像拡張子です（webp / png のみ）".into())
    }
}

/// `<app_data_dir>/local_history_visual_cache` を返す。
pub fn display_cache_root(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(DISPLAY_CACHE_SUBDIR)
}

fn visuals_root(store_root: &Path) -> PathBuf {
    store_root.join(VISUALS_DIR_NAME)
}

fn records_dir(store_root: &Path) -> PathBuf {
    visuals_root(store_root).join(RECORDS_DIR)
}

fn record_path(store_root: &Path, visual_id: &str) -> Result<PathBuf, String> {
    validate_id("visualId", visual_id)?;
    Ok(records_dir(store_root).join(format!("{visual_id}.json")))
}

pub fn blob_path_for(store_root: &Path, sha256: &str, ext: &str) -> Result<PathBuf, String> {
    validate_sha256(sha256)?;
    validate_image_ext(ext)?;
    Ok(visuals_root(store_root)
        .join(BLOBS_DIR)
        .join(SHA256_DIR)
        .join(&sha256[0..2])
        .join(&sha256[2..4])
        .join(format!("{sha256}.{ext}")))
}

pub fn thumb_path_for(store_root: &Path, sha256: &str, ext: &str) -> Result<PathBuf, String> {
    validate_sha256(sha256)?;
    validate_image_ext(ext)?;
    Ok(visuals_root(store_root)
        .join(THUMBS_DIR)
        .join(SHA256_DIR)
        .join(&sha256[0..2])
        .join(&sha256[2..4])
        .join(format!("{sha256}.{ext}")))
}

pub fn snapshot_path_for(store_root: &Path, sha256: &str) -> Result<PathBuf, String> {
    validate_sha256(sha256)?;
    Ok(visuals_root(store_root)
        .join(SNAPSHOTS_DIR)
        .join(SHA256_DIR)
        .join(&sha256[0..2])
        .join(&sha256[2..4])
        .join(format!("{sha256}.json")))
}

fn metadata_is_link_or_reparse(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}

/// パスがシンボリックリンク、または Windows のリパースポイント（ジャンクション等 `0x0400`）であれば `Ok(true)` を返す。
/// 存在しないパスは `Ok(false)` を返す。
pub fn is_link_or_reparse_point(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(metadata_is_link_or_reparse(&meta)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("パスのメタデータを確認できません: {e}")),
    }
}

/// `root` 自身および `root` から `target` までの全コンポーネントにシンボリックリンク・リパースポイントが無いことを検証する。
pub fn reject_reparse_ancestors_within(root: &Path, target: &Path) -> Result<(), String> {
    if is_link_or_reparse_point(root)? {
        return Err(
            "シンボリックリンクまたはジャンクション配下へのアクセスは拒否されました".into(),
        );
    }
    let rel = target
        .strip_prefix(root)
        .map_err(|_| "対象パスが許可されたルート配下にありません".to_string())?;
    let mut cur = root.to_path_buf();
    for comp in rel.components() {
        match comp {
            std::path::Component::Normal(part) => {
                cur.push(part);
                if is_link_or_reparse_point(&cur)? {
                    return Err(
                        "シンボリックリンクまたはジャンクションが含まれているため処理を拒否しました"
                            .into(),
                    );
                }
            }
            std::path::Component::CurDir => {}
            _ => {
                return Err("不正な相対パス成分が含まれています".into());
            }
        }
    }
    Ok(())
}

fn ensure_store_exists(store_root: &Path) -> Result<(), String> {
    if is_link_or_reparse_point(store_root)? {
        return Err(
            "履歴ストアパスにシンボリックリンクまたはジャンクションは使用できません".into(),
        );
    }
    match fs::symlink_metadata(store_root) {
        Ok(meta) if meta.is_dir() => Ok(()),
        _ => Err("履歴ストアが見つかりません（先にストアを作成してください）".into()),
    }
}

fn ensure_visuals_layout(store_root: &Path) -> Result<PathBuf, String> {
    ensure_store_exists(store_root)?;
    let root = visuals_root(store_root);
    let rec_dir = root.join(RECORDS_DIR);
    let blobs_sha = root.join(BLOBS_DIR).join(SHA256_DIR);
    let thumbs_sha = root.join(THUMBS_DIR).join(SHA256_DIR);
    let snapshots_sha = root.join(SNAPSHOTS_DIR).join(SHA256_DIR);
    reject_reparse_ancestors_within(store_root, &rec_dir)?;
    reject_reparse_ancestors_within(store_root, &blobs_sha)?;
    reject_reparse_ancestors_within(store_root, &thumbs_sha)?;
    reject_reparse_ancestors_within(store_root, &snapshots_sha)?;
    fs::create_dir_all(&rec_dir)
        .map_err(|e| format!("ビジュアル履歴フォルダを作成できません: {e}"))?;
    fs::create_dir_all(&blobs_sha).map_err(|e| format!("画像保存フォルダを作成できません: {e}"))?;
    fs::create_dir_all(&thumbs_sha)
        .map_err(|e| format!("サムネイルフォルダを作成できません: {e}"))?;
    fs::create_dir_all(&snapshots_sha)
        .map_err(|e| format!("スナップショットフォルダを作成できません: {e}"))?;
    Ok(root)
}

fn utc_now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn generate_hex_id(bytes_len: usize) -> Result<String, String> {
    let mut buf = vec![0u8; bytes_len];
    getrandom::fill(&mut buf).map_err(|_| "識別子を生成できません".to_string())?;
    Ok(buf.iter().map(|b| format!("{b:02x}")).collect())
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn normalized_opt(value: Option<String>) -> Option<String> {
    value.and_then(|s| {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "保存先ディレクトリを特定できません".to_string())?;
    if is_link_or_reparse_point(parent)? || is_link_or_reparse_point(path)? {
        return Err("シンボリックリンクまたはジャンクションへの書き込みは拒否されました".into());
    }
    fs::create_dir_all(parent).map_err(|e| format!("保存先フォルダを作成できません: {e}"))?;
    if is_link_or_reparse_point(parent)? || is_link_or_reparse_point(path)? {
        return Err("シンボリックリンクまたはジャンクションへの書き込みは拒否されました".into());
    }
    let mut tmp = tempfile::NamedTempFile::new_in(parent)
        .map_err(|e| format!("一時ファイルを作成できません: {e}"))?;
    tmp.write_all(bytes)
        .map_err(|e| format!("一時ファイルへ書き込めません: {e}"))?;
    tmp.as_file()
        .sync_all()
        .map_err(|e| format!("一時ファイルを同期できません: {e}"))?;
    tmp.persist(path)
        .map_err(|e| format!("ファイルを確定できません: {}", e.error))?;
    Ok(())
}

fn atomic_write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let bytes =
        serde_json::to_vec_pretty(value).map_err(|e| format!("JSON 変換に失敗しました: {e}"))?;
    atomic_write_bytes(path, &bytes)
}

fn read_regular_optional(path: &Path) -> Result<Option<Vec<u8>>, String> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("ファイルを読み取れません: {e}")),
        Ok(m) if metadata_is_link_or_reparse(&m) => {
            Err("シンボリックリンクまたはジャンクションは読み取れません".into())
        }
        Ok(m) if !m.is_file() => Err("通常ファイルではありません".into()),
        Ok(_) => fs::read(path)
            .map(Some)
            .map_err(|e| format!("ファイルを読み取れません: {e}")),
    }
}

fn is_non_empty_regular_file(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|m| !metadata_is_link_or_reparse(&m) && m.is_file() && m.len() > 0)
        .unwrap_or(false)
}

/// 標準 Base64 をバイト列へデコードする（外部 crate 非依存、上限超過で拒否）。
pub fn decode_base64(input: &str, max_bytes: usize) -> Result<Vec<u8>, String> {
    let invalid = || "Base64 画像データが不正です".to_string();
    let mut out = Vec::with_capacity((input.len() / 4).saturating_mul(3).min(max_bytes));
    let mut chunk = [0u8; 4];
    let mut count = 0usize;
    let mut padding = 0usize;
    for byte in input.bytes() {
        if byte.is_ascii_whitespace() {
            continue;
        }
        if padding > 0 && byte != b'=' {
            return Err(invalid());
        }
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => {
                padding += 1;
                if count < 2 || padding > 2 {
                    return Err(invalid());
                }
                0
            }
            _ => return Err(invalid()),
        };
        chunk[count] = value;
        count += 1;
        if count == 4 {
            let push_len = 3 - padding;
            if out.len() + push_len > max_bytes {
                return Err("画像サイズが上限を超えています".into());
            }
            out.push((chunk[0] << 2) | (chunk[1] >> 4));
            if padding < 2 {
                out.push((chunk[1] << 4) | (chunk[2] >> 2));
            }
            if padding == 0 {
                out.push((chunk[2] << 6) | chunk[3]);
            }
            count = 0;
        }
    }
    if count != 0 {
        return Err(invalid());
    }
    Ok(out)
}

/// RFC 3339 UTC タイムスタンプを秒＋ナノ秒で厳密比較する（Unity の小数秒 `.123Z` と Rust の整数秒 `Z` の辞書順逆転を防ぐ）。
pub fn compare_iso_timestamps(a: &str, b: &str) -> std::cmp::Ordering {
    fn parse_key(s: &str) -> Option<(u32, u32, u32, u32, u32, u32, u32)> {
        let trimmed = s.trim();
        let core = trimmed
            .strip_suffix('Z')
            .or_else(|| trimmed.strip_suffix('z'))?;
        let (date, time) = core.split_once('T').or_else(|| core.split_once('t'))?;
        let mut d = date.split('-');
        let y: u32 = d.next()?.parse().ok()?;
        let mo: u32 = d.next()?.parse().ok()?;
        let day: u32 = d.next()?.parse().ok()?;
        let (hms, frac) = match time.split_once('.') {
            Some((l, r)) => (l, Some(r)),
            None => (time, None),
        };
        let mut t = hms.split(':');
        let hh: u32 = t.next()?.parse().ok()?;
        let mm: u32 = t.next()?.parse().ok()?;
        let ss: u32 = t.next()?.parse().ok()?;
        let nanos: u32 = if let Some(f) = frac {
            if f.is_empty() || !f.bytes().all(|c| c.is_ascii_digit()) {
                return None;
            }
            let mut buf = [b'0'; 9];
            for (i, ch) in f.bytes().take(9).enumerate() {
                buf[i] = ch;
            }
            std::str::from_utf8(&buf).ok()?.parse().ok()?
        } else {
            0
        };
        Some((y, mo, day, hh, mm, ss, nanos))
    }
    match (parse_key(a), parse_key(b)) {
        (Some(ka), Some(kb)) => ka.cmp(&kb),
        _ => a.cmp(b),
    }
}

/// 手動追加する画像ファイルを拡張子・サイズ上限・親経路含むシンボリックリンク/リパースポイント検査付きで読み込む。
pub fn read_manual_photo_file(source: &Path) -> Result<Vec<u8>, String> {
    let extension = source
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if !SUPPORTED_MANUAL_EXTENSIONS.contains(&extension.as_str()) {
        return Err("PNG / JPEG / WebP の画像を選んでください".into());
    }
    let mut cur = PathBuf::new();
    for comp in source.components() {
        cur.push(comp);
        if matches!(comp, std::path::Component::Normal(_)) && is_link_or_reparse_point(&cur)? {
            return Err("シンボリックリンクまたはジャンクションは読み込めません".into());
        }
    }
    if is_link_or_reparse_point(source)? {
        return Err("シンボリックリンクまたはジャンクションは読み込めません".into());
    }
    let link_meta =
        fs::symlink_metadata(source).map_err(|_| "画像ファイルを開けませんでした".to_string())?;
    if metadata_is_link_or_reparse(&link_meta) || !link_meta.is_file() {
        return Err("画像ファイルを開けませんでした".into());
    }
    let file = fs::File::open(source).map_err(|_| "画像ファイルを開けませんでした".to_string())?;
    let metadata = file
        .metadata()
        .map_err(|_| "画像ファイルを開けませんでした".to_string())?;
    if !metadata.is_file() {
        return Err("画像ファイルを開けませんでした".into());
    }
    if metadata.len() as usize > MAX_MANUAL_PHOTO_BYTES {
        return Err("画像が大きすぎます。20MB 以下の画像を選んでください".into());
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take((MAX_MANUAL_PHOTO_BYTES as u64) + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "画像ファイルを読み込めませんでした".to_string())?;
    if bytes.len() > MAX_MANUAL_PHOTO_BYTES {
        return Err("画像が大きすぎます。20MB 以下の画像を選んでください".into());
    }
    Ok(bytes)
}

// ---------------------------------------------------------------------------
// Display mirror cache (for Tauri asset: protocol / convertFileSrc)
// ---------------------------------------------------------------------------

/// ストア内の画像またはサムネイルを `<cache_root>/<store_id>/<sha256>.<ext>` へ原子的ミラーする。
/// 既に空でないファイルが存在する場合は I/O をスキップする。
pub fn ensure_display_cache(
    cache_root: &Path,
    store_id: &str,
    blob_path: &Path,
    sha256: &str,
    ext: &str,
) -> Result<PathBuf, String> {
    validate_id("storeId", store_id)?;
    validate_sha256(sha256)?;
    validate_image_ext(ext)?;

    let store_cache_dir = cache_root.join(store_id);
    let dest = store_cache_dir.join(format!("{sha256}.{ext}"));
    reject_reparse_ancestors_within(cache_root, &dest)?;
    if is_non_empty_regular_file(&dest) {
        return Ok(dest);
    }

    if is_link_or_reparse_point(blob_path)? {
        return Err(
            "キャッシュ元の画像がシンボリックリンクまたはジャンクションのため拒否しました".into(),
        );
    }
    let src_meta = fs::symlink_metadata(blob_path)
        .map_err(|e| format!("キャッシュ元の画像が見つかりません: {e}"))?;
    if metadata_is_link_or_reparse(&src_meta) || !src_meta.is_file() || src_meta.len() == 0 {
        return Err("キャッシュ元の画像が空または不正です".into());
    }

    fs::create_dir_all(&store_cache_dir)
        .map_err(|e| format!("表示キャッシュフォルダを作成できません: {e}"))?;
    reject_reparse_ancestors_within(cache_root, &dest)?;
    let bytes =
        fs::read(blob_path).map_err(|e| format!("キャッシュ元画像を読み込めません: {e}"))?;

    let mut tmp = tempfile::NamedTempFile::new_in(&store_cache_dir)
        .map_err(|e| format!("表示キャッシュ一時ファイルを作成できません: {e}"))?;
    tmp.write_all(&bytes)
        .map_err(|e| format!("表示キャッシュへ書き込めません: {e}"))?;
    tmp.as_file()
        .sync_all()
        .map_err(|e| format!("表示キャッシュを同期できません: {e}"))?;

    match tmp.persist(&dest) {
        Ok(_) => Ok(dest),
        Err(_) if is_non_empty_regular_file(&dest) => Ok(dest),
        Err(e) => Err(format!("表示キャッシュを確定できません: {}", e.error)),
    }
}

/// 既に表示キャッシュ上に存在するファイルパスのみを返す（新規コピーやディレクトリ作成は一切行わない）。
fn existing_display_cache_path(
    cache_root: &Path,
    store_id: &str,
    sha256: &str,
    ext: &str,
) -> Option<String> {
    validate_id("storeId", store_id).ok()?;
    validate_sha256(sha256).ok()?;
    validate_image_ext(ext).ok()?;
    let dest = cache_root.join(store_id).join(format!("{sha256}.{ext}"));
    reject_reparse_ancestors_within(cache_root, &dest).ok()?;
    if is_non_empty_regular_file(&dest) {
        Some(dest.to_string_lossy().to_string())
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// Image decoding, EXIF stripping, WebP encoding, deduplicated storage
// ---------------------------------------------------------------------------

fn decode_validated_image(
    bytes: &[u8],
    max_bytes: usize,
    allow_jpeg: bool,
) -> Result<DynamicImage, String> {
    if bytes.is_empty() {
        return Err("画像データが空です".into());
    }
    if bytes.len() > max_bytes {
        return Err(format!(
            "画像サイズが上限（{} MiB）を超えています",
            max_bytes / (1024 * 1024)
        ));
    }
    let reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| "画像を読み込めませんでした".to_string())?;
    let format = reader.format();
    let allowed = match format {
        Some(ImageFormat::Png | ImageFormat::WebP) => true,
        Some(ImageFormat::Jpeg) => allow_jpeg,
        _ => false,
    };
    if !allowed {
        return Err(if allow_jpeg {
            "PNG / JPEG / WebP の画像を選んでください".into()
        } else {
            "自動撮影画像は PNG / WebP 形式のみ受け付けます".into()
        });
    }
    let mut decoder = reader
        .into_decoder()
        .map_err(|_| "画像をデコードできませんでした".to_string())?;
    let (width, height) = decoder.dimensions();
    if width == 0 || height == 0 || u64::from(width) * u64::from(height) > MAX_IMAGE_PIXELS {
        return Err("画像の画素数が不正または大きすぎます".into());
    }
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let mut img = DynamicImage::from_decoder(decoder)
        .map_err(|_| "画像をデコードできませんでした".to_string())?;
    img.apply_orientation(orientation);
    Ok(img)
}

fn resize_to_max_edge(img: &DynamicImage, max_edge: u32) -> DynamicImage {
    let (w, h) = img.dimensions();
    let longest = w.max(h);
    if longest <= max_edge {
        return img.clone();
    }
    let scale = f64::from(max_edge) / f64::from(longest);
    let new_w = (f64::from(w) * scale).round().max(1.0) as u32;
    let new_h = (f64::from(h) * scale).round().max(1.0) as u32;
    img.resize_exact(new_w, new_h, FilterType::Lanczos3)
}

/// 画素バッファのみから新規 WebP を生成する（EXIF / GPS / テキストチャンクを完全剥離）。
fn encode_clean_webp(img: &DynamicImage) -> Result<Vec<u8>, String> {
    let mut out = Cursor::new(Vec::new());
    DynamicImage::ImageRgba8(img.to_rgba8())
        .write_to(&mut out, ImageFormat::WebP)
        .map_err(|e| format!("WebP 画像の書き出しに失敗しました: {e}"))?;
    Ok(out.into_inner())
}

fn write_dedup_file_within(root: &Path, path: &Path, bytes: &[u8]) -> Result<(), String> {
    reject_reparse_ancestors_within(root, path)?;
    if is_non_empty_regular_file(path) {
        return Ok(());
    }
    atomic_write_bytes(path, bytes)
}

fn store_material_snapshot(
    store_root: &Path,
    snapshot: &serde_json::Value,
) -> Result<String, String> {
    let compact = serde_json::to_vec(snapshot)
        .map_err(|e| format!("マテリアルスナップショットの JSON 変換に失敗しました: {e}"))?;
    let hash = sha256_hex(&compact);
    let path = snapshot_path_for(store_root, &hash)?;
    write_dedup_file_within(store_root, &path, &compact)?;
    Ok(hash)
}

/// ビジュアル記録に紐づくマテリアルスナップショットを読み込む。
/// 外部化ファイル（`visuals/snapshots/sha256/<aa>/<bb>/<sha256>.json`）は上限・SHA-256 を検証して読み込み、
/// 旧形式のインライン `record.material_snapshot` にも後方互換でフォールバックする。
pub fn load_material_snapshot(
    store_root: &Path,
    record: &VisualRecord,
) -> Option<serde_json::Value> {
    if let Some(sha) = record
        .material_snapshot_sha256
        .as_deref()
        .map(str::trim)
        .filter(|s| is_valid_sha256(s))
    {
        if let Ok(path) = snapshot_path_for(store_root, sha) {
            if reject_reparse_ancestors_within(store_root, &path).is_ok() {
                if let Ok(meta) = fs::symlink_metadata(&path) {
                    if !metadata_is_link_or_reparse(&meta)
                        && meta.is_file()
                        && meta.len() as usize <= MAX_MATERIAL_SNAPSHOT_BYTES
                    {
                        if let Ok(Some(bytes)) = read_regular_optional(&path) {
                            if bytes.len() <= MAX_MATERIAL_SNAPSHOT_BYTES
                                && sha256_hex(&bytes) == sha
                            {
                                if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&bytes)
                                {
                                    return Some(val);
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    record.material_snapshot.clone()
}

/// ストアロック外で自動撮影画像をデコード・WebP 変換・サムネイル生成する。
pub fn prepare_auto_capture_image(bytes: &[u8]) -> Result<PreparedAutoImage, String> {
    let img = decode_validated_image(bytes, MAX_AUTO_CAPTURE_IMAGE_BYTES, false)?;
    let (width, height) = img.dimensions();
    let blob_bytes = encode_clean_webp(&img)?;
    let blob_sha256 = sha256_hex(&blob_bytes);

    let thumb_img = resize_to_max_edge(&img, THUMB_MAX_EDGE);
    let (thumb_width, thumb_height) = thumb_img.dimensions();
    let thumb_bytes = if thumb_width == width && thumb_height == height {
        blob_bytes.clone()
    } else {
        encode_clean_webp(&thumb_img)?
    };
    let thumb_sha256 = sha256_hex(&thumb_bytes);

    Ok(PreparedAutoImage {
        width,
        height,
        blob_bytes,
        blob_sha256,
        thumb_bytes,
        thumb_sha256,
        thumb_width,
        thumb_height,
    })
}

fn store_prepared_image_and_thumb(
    store_root: &Path,
    cache_root: &Path,
    store_id: &str,
    prepared: &PreparedAutoImage,
) -> Result<VisualImageRef, String> {
    let ext = "webp";
    let blob_path = blob_path_for(store_root, &prepared.blob_sha256, ext)?;
    write_dedup_file_within(store_root, &blob_path, &prepared.blob_bytes)?;

    let thumb_path = thumb_path_for(store_root, &prepared.thumb_sha256, ext)?;
    write_dedup_file_within(store_root, &thumb_path, &prepared.thumb_bytes)?;

    let _ = ensure_display_cache(
        cache_root,
        store_id,
        &thumb_path,
        &prepared.thumb_sha256,
        ext,
    )?;

    Ok(VisualImageRef {
        sha256: prepared.blob_sha256.clone(),
        ext: ext.to_string(),
        width: prepared.width,
        height: prepared.height,
        bytes: prepared.blob_bytes.len() as u64,
        thumb_sha256: Some(prepared.thumb_sha256.clone()),
        thumb_ext: Some(ext.to_string()),
        thumb_width: Some(prepared.thumb_width),
        thumb_height: Some(prepared.thumb_height),
    })
}

fn store_image_and_thumb(
    store_root: &Path,
    cache_root: &Path,
    store_id: &str,
    img: &DynamicImage,
) -> Result<VisualImageRef, String> {
    let (width, height) = img.dimensions();
    let blob_bytes = encode_clean_webp(img)?;
    let blob_sha = sha256_hex(&blob_bytes);
    let ext = "webp";
    let blob_path = blob_path_for(store_root, &blob_sha, ext)?;
    write_dedup_file_within(store_root, &blob_path, &blob_bytes)?;

    let thumb_img = resize_to_max_edge(img, THUMB_MAX_EDGE);
    let (thumb_width, thumb_height) = thumb_img.dimensions();
    let thumb_bytes = if thumb_width == width && thumb_height == height {
        blob_bytes.clone()
    } else {
        encode_clean_webp(&thumb_img)?
    };
    let thumb_sha = sha256_hex(&thumb_bytes);
    let thumb_path = thumb_path_for(store_root, &thumb_sha, ext)?;
    write_dedup_file_within(store_root, &thumb_path, &thumb_bytes)?;

    // タイムライン表示向けにサムネイルのみ表示ミラーキャッシュへ先行配置し、原寸はオンデマンド化する。
    let _ = ensure_display_cache(cache_root, store_id, &thumb_path, &thumb_sha, ext)?;

    Ok(VisualImageRef {
        sha256: blob_sha,
        ext: ext.to_string(),
        width,
        height,
        bytes: blob_bytes.len() as u64,
        thumb_sha256: Some(thumb_sha),
        thumb_ext: Some(ext.to_string()),
        thumb_width: Some(thumb_width),
        thumb_height: Some(thumb_height),
    })
}

/// タイムライン一覧向け: サムネイルのみ表示ミラーキャッシュへ確保し、原寸は既にキャッシュ済みの場合のみ返す。
fn resolve_timeline_image_cache_paths(
    store_root: &Path,
    cache_root: &Path,
    store_id: &str,
    img_ref: &VisualImageRef,
) -> (Option<String>, Option<String>) {
    let Ok(blob_path) = blob_path_for(store_root, &img_ref.sha256, &img_ref.ext) else {
        return (None, None);
    };
    if reject_reparse_ancestors_within(store_root, &blob_path).is_err()
        || !is_non_empty_regular_file(&blob_path)
    {
        return (None, None);
    }

    let thumb_cached =
        resolve_or_regenerate_thumb(store_root, cache_root, store_id, img_ref, &blob_path)
            .ok()
            .map(|p| p.to_string_lossy().to_string());

    // 原寸 blob はタイムライン一覧ではミラー生成しない（既にキャッシュ済みの場合のみ返す）。
    let full_cached =
        existing_display_cache_path(cache_root, store_id, &img_ref.sha256, &img_ref.ext);

    (full_cached, thumb_cached)
}

/// 2 時点比較・詳細プレビュー向け: 原寸とサムネイルの両方をオンデマンドで表示ミラーキャッシュへ確保する。
fn resolve_full_image_cache_paths(
    store_root: &Path,
    cache_root: &Path,
    store_id: &str,
    img_ref: &VisualImageRef,
) -> (Option<String>, Option<String>) {
    let Ok(blob_path) = blob_path_for(store_root, &img_ref.sha256, &img_ref.ext) else {
        return (None, None);
    };
    if reject_reparse_ancestors_within(store_root, &blob_path).is_err()
        || !is_non_empty_regular_file(&blob_path)
    {
        return (None, None);
    }

    let full_cached = ensure_display_cache(
        cache_root,
        store_id,
        &blob_path,
        &img_ref.sha256,
        &img_ref.ext,
    )
    .ok()
    .map(|p| p.to_string_lossy().to_string());

    let thumb_cached =
        resolve_or_regenerate_thumb(store_root, cache_root, store_id, img_ref, &blob_path)
            .ok()
            .map(|p| p.to_string_lossy().to_string());

    (full_cached, thumb_cached)
}

/// 指定したビジュアル記録の原寸画像（全身 / 顔アップ / 手動写真）をオンデマンドで表示ミラーキャッシュへ確保する。
pub fn ensure_visual_full_cache(
    store_root: &Path,
    cache_root: &Path,
    store_id: &str,
    visual_id: &str,
) -> Result<VisualFullCachePaths, String> {
    validate_id("storeId", store_id)?;
    let record = load_visual_record(store_root, visual_id)?;
    let mirror_one = |img_ref: Option<&VisualImageRef>| -> Result<Option<String>, String> {
        let Some(r) = img_ref else {
            return Ok(None);
        };
        let blob_path = blob_path_for(store_root, &r.sha256, &r.ext)?;
        reject_reparse_ancestors_within(store_root, &blob_path)?;
        if !is_non_empty_regular_file(&blob_path) {
            return Ok(None);
        }
        let dest = ensure_display_cache(cache_root, store_id, &blob_path, &r.sha256, &r.ext)?;
        Ok(Some(dest.to_string_lossy().to_string()))
    };
    Ok(VisualFullCachePaths {
        visual_id: record.visual_id,
        full_body_path: mirror_one(record.full_body.as_ref())?,
        face_path: mirror_one(record.face_closeup.as_ref())?,
        manual_path: mirror_one(record.manual_image.as_ref())?,
    })
}

fn resolve_or_regenerate_thumb(
    store_root: &Path,
    cache_root: &Path,
    store_id: &str,
    img_ref: &VisualImageRef,
    blob_path: &Path,
) -> Result<PathBuf, String> {
    if let (Some(thumb_sha), Some(thumb_ext)) = (&img_ref.thumb_sha256, &img_ref.thumb_ext) {
        if let Ok(thumb_path) = thumb_path_for(store_root, thumb_sha, thumb_ext) {
            if reject_reparse_ancestors_within(store_root, &thumb_path).is_ok()
                && is_non_empty_regular_file(&thumb_path)
            {
                return ensure_display_cache(
                    cache_root,
                    store_id,
                    &thumb_path,
                    thumb_sha,
                    thumb_ext,
                );
            }
        }
    }

    // サムネイルが未生成またはキャッシュ削除済みのため原寸 blob から再生成する。
    reject_reparse_ancestors_within(store_root, blob_path)?;
    let blob_bytes = fs::read(blob_path)
        .map_err(|e| format!("サムネイル再生成用の元画像を読み込めません: {e}"))?;
    let decoded = decode_validated_image(&blob_bytes, MAX_MANUAL_PHOTO_BYTES, false)?;
    let thumb_img = resize_to_max_edge(&decoded, THUMB_MAX_EDGE);
    let thumb_bytes = encode_clean_webp(&thumb_img)?;
    let thumb_sha = sha256_hex(&thumb_bytes);
    let thumb_ext = "webp";
    let thumb_path = thumb_path_for(store_root, &thumb_sha, thumb_ext)?;
    write_dedup_file_within(store_root, &thumb_path, &thumb_bytes)?;
    ensure_display_cache(cache_root, store_id, &thumb_path, &thumb_sha, thumb_ext)
}

// ---------------------------------------------------------------------------
// Manifest & Settings
// ---------------------------------------------------------------------------

fn touch_manifest(store_root: &Path, avatar_count: usize) -> Result<VisualManifest, String> {
    let root = ensure_visuals_layout(store_root)?;
    let path = root.join(MANIFEST_FILE);
    let now = utc_now_iso();
    let existing: Option<VisualManifest> =
        read_regular_optional(&path)?.and_then(|bytes| serde_json::from_slice(&bytes).ok());

    let record_count = count_record_files(store_root);
    let manifest = VisualManifest {
        visual_format_version: VISUAL_FORMAT_VERSION,
        created_at: existing
            .map(|m| m.created_at)
            .unwrap_or_else(|| now.clone()),
        updated_at: now,
        record_count,
        avatar_count,
    };
    atomic_write_json(&path, &manifest)?;
    Ok(manifest)
}

fn count_record_files(store_root: &Path) -> usize {
    let dir = records_dir(store_root);
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|e| {
            e.file_type().is_ok_and(|ft| ft.is_file())
                && e.path().extension().and_then(|x| x.to_str()) == Some("json")
        })
        .count()
}

fn validate_settings(settings: &VisualSettings) -> Result<(), String> {
    if settings.working_backup_limit > 1000 {
        return Err("保持世代数は1〜1,000世代または無制限を選んでください。".into());
    }
    if settings.debounce_seconds > 3600 {
        return Err("debounceSeconds は 3600 秒以下にしてください".into());
    }
    if settings.min_interval_seconds > 86_400 {
        return Err("minIntervalSeconds は 86400 秒以下にしてください".into());
    }
    if settings.warn_bytes == 0 {
        return Err("warnBytes は 1 バイト以上にしてください".into());
    }
    if settings.limit_bytes < settings.warn_bytes {
        return Err("limitBytes は warnBytes 以上にしてください".into());
    }
    if settings.max_freeze_ms < 50 || settings.max_freeze_ms > 60_000 {
        return Err("maxFreezeMs は 50〜60000 ms の範囲にしてください".into());
    }
    Ok(())
}

/// プロジェクトのビジュアル設定を読み込む（未作成時は既定値を返し、ディレクトリは作らない）。
pub fn load_settings(store_root: &Path) -> Result<VisualSettings, String> {
    load_profile_settings(store_root, false)
}

// The main app defaults to automatic photography. Trial history existed
// before the editor could send photos, so a pre-existing settings file,
// or opting in to history recording alone, cannot authorize this feature.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrialVisualSettings {
    #[serde(flatten)]
    settings: VisualSettings,
    #[serde(default)]
    trial_auto_capture_consent: bool,
}

pub(crate) fn load_profile_settings(
    store_root: &Path,
    trial_private: bool,
) -> Result<VisualSettings, String> {
    let path = visuals_root(store_root).join(SETTINGS_FILE);
    reject_reparse_ancestors_within(store_root, &path)?;
    let Some(bytes) = read_regular_optional(&path)? else {
        let mut settings = VisualSettings::default();
        if trial_private {
            settings.auto_capture_enabled = false;
        }
        return Ok(settings);
    };
    let settings = if trial_private {
        serde_json::from_slice::<TrialVisualSettings>(&bytes).map(|mut stored| {
            stored.settings.auto_capture_enabled &= stored.trial_auto_capture_consent;
            stored.settings
        })
    } else {
        serde_json::from_slice(&bytes)
    }
    .map_err(|e| format!("ビジュアル設定を読み取れません: {e}"))?;
    validate_settings(&settings)?;
    Ok(settings)
}

/// プロジェクトのビジュアル設定を部分更新し、原子的保存する。
pub fn update_settings(
    store_root: &Path,
    patch: VisualSettingsPatch,
) -> Result<VisualSettings, String> {
    update_profile_settings(store_root, patch, false)
}

pub(crate) fn update_profile_settings(
    store_root: &Path,
    patch: VisualSettingsPatch,
    trial_private: bool,
) -> Result<VisualSettings, String> {
    if patch.eval_mode == Some(VisualEvalMode::NdmfPreview) {
        return Err("NDMF プレビュー撮影は未実装です".into());
    }
    ensure_visuals_layout(store_root)?;
    let mut settings = load_profile_settings(store_root, trial_private)?;
    if let Some(v) = patch.auto_capture_enabled {
        settings.auto_capture_enabled = v;
    }
    if let Some(v) = patch.capture_inactive_avatars {
        settings.capture_inactive_avatars = v;
    }
    if let Some(v) = patch.working_backup_limit {
        settings.working_backup_limit = v;
    }
    if let Some(v) = patch.debounce_seconds {
        settings.debounce_seconds = v;
    }
    if let Some(v) = patch.min_interval_seconds {
        settings.min_interval_seconds = v;
    }
    if let Some(v) = patch.eval_mode {
        settings.eval_mode = v;
    }
    if let Some(v) = patch.warn_bytes {
        settings.warn_bytes = v;
    }
    if let Some(v) = patch.limit_bytes {
        settings.limit_bytes = v;
    }
    if let Some(v) = patch.max_freeze_ms {
        settings.max_freeze_ms = v;
    }
    validate_settings(&settings)?;
    let settings_path = visuals_root(store_root).join(SETTINGS_FILE);
    reject_reparse_ancestors_within(store_root, &settings_path)?;
    if trial_private {
        atomic_write_json(
            &settings_path,
            &TrialVisualSettings {
                settings: settings.clone(),
                trial_auto_capture_consent: settings.auto_capture_enabled,
            },
        )?;
    } else {
        atomic_write_json(&settings_path, &settings)?;
    }
    let avatars = load_avatars(store_root).unwrap_or_default();
    let _ = touch_manifest(store_root, avatars.len())?;
    Ok(settings)
}

// ---------------------------------------------------------------------------
// Avatars & CameraFramingAnchor persistence
// ---------------------------------------------------------------------------

/// プロジェクト内のアバター一覧を読み込む（未作成時は空ベクタを返し、ディレクトリは作らない）。
pub fn load_avatars(store_root: &Path) -> Result<Vec<VisualAvatarRecord>, String> {
    let path = visuals_root(store_root).join(AVATARS_FILE);
    reject_reparse_ancestors_within(store_root, &path)?;
    let Some(bytes) = read_regular_optional(&path)? else {
        return Ok(Vec::new());
    };
    serde_json::from_slice(&bytes).map_err(|e| format!("アバター一覧を読み取れません: {e}"))
}

fn save_avatars(store_root: &Path, avatars: &[VisualAvatarRecord]) -> Result<(), String> {
    ensure_visuals_layout(store_root)?;
    let path = visuals_root(store_root).join(AVATARS_FILE);
    reject_reparse_ancestors_within(store_root, &path)?;
    atomic_write_json(&path, &avatars)
}

/// アバターの表示名・表紙・基準構図再調整要求・代表アバター固定を更新する。
/// `cover_visual_id` は `None` で未変更、`Some("")` で解除、`Some(id)` で指定レコードへ設定。
/// `set_primary` が `Some(true)` のときは対象のみ代表に設定し、他アバターの代表フラグを解除する。
pub fn update_avatar(
    store_root: &Path,
    avatar_id: &str,
    display_name: Option<String>,
    cover_visual_id: Option<String>,
    reset_framing: Option<bool>,
    set_primary: Option<bool>,
) -> Result<VisualAvatarRecord, String> {
    ensure_store_exists(store_root)?;
    validate_id("avatarId", avatar_id)?;

    let mut avatars = load_avatars(store_root)?;
    let idx = avatars
        .iter()
        .position(|a| a.avatar_id == avatar_id)
        .ok_or_else(|| format!("アバターが見つかりません: {avatar_id}"))?;

    if let Some(name) = display_name {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err("アバター表示名は空にできません".into());
        }
        avatars[idx].display_name = trimmed.to_string();
    }

    if let Some(cover_raw) = cover_visual_id {
        let trimmed = cover_raw.trim();
        if trimmed.is_empty() {
            avatars[idx].cover_visual_id = None;
        } else {
            validate_id("coverVisualId", trimmed)?;
            let rec = load_visual_record(store_root, trimmed)?;
            if rec.avatar_id != avatar_id {
                return Err("別アバターの記録を表紙に設定することはできません".into());
            }
            avatars[idx].cover_visual_id = Some(trimmed.to_string());
        }
    }

    if let Some(reset) = reset_framing {
        avatars[idx].framing_reset_requested = reset;
    }

    if let Some(primary) = set_primary {
        if primary {
            for (i, av) in avatars.iter_mut().enumerate() {
                av.is_primary = i == idx;
            }
        } else {
            avatars[idx].is_primary = false;
        }
    }

    avatars[idx].updated_at = utc_now_iso();
    let updated = avatars[idx].clone();
    save_avatars(store_root, &avatars)?;
    touch_manifest(store_root, avatars.len())?;
    Ok(updated)
}

/// 指定アバターの再撮影要求フラグと任意の評価モードを設定する。
/// Unity 拡張が自動撮影を完了（`record_auto_capture` 成功）すると自動的に解除される。
pub fn request_avatar_recapture(
    store_root: &Path,
    avatar_id: &str,
    eval_mode: Option<VisualEvalMode>,
) -> Result<VisualAvatarRecord, String> {
    if eval_mode == Some(VisualEvalMode::NdmfPreview) {
        return Err("NDMF プレビュー撮影は未実装です".into());
    }
    ensure_store_exists(store_root)?;
    validate_id("avatarId", avatar_id)?;

    let mut avatars = load_avatars(store_root)?;
    let idx = avatars
        .iter()
        .position(|a| a.avatar_id == avatar_id)
        .ok_or_else(|| format!("アバターが見つかりません: {avatar_id}"))?;

    avatars[idx].recapture_requested = true;
    avatars[idx].recapture_eval_mode = eval_mode;
    avatars[idx].updated_at = utc_now_iso();
    let updated = avatars[idx].clone();
    save_avatars(store_root, &avatars)?;
    touch_manifest(store_root, avatars.len())?;
    Ok(updated)
}

// ---------------------------------------------------------------------------
// Record load / save / ingest / star
// ---------------------------------------------------------------------------

pub fn load_visual_record(store_root: &Path, visual_id: &str) -> Result<VisualRecord, String> {
    let path = record_path(store_root, visual_id)?;
    reject_reparse_ancestors_within(store_root, &path)?;
    let bytes = read_regular_optional(&path)?
        .ok_or_else(|| format!("ビジュアル記録が見つかりません: {visual_id}"))?;
    serde_json::from_slice(&bytes).map_err(|e| format!("ビジュアル記録を読み取れません: {e}"))
}

fn load_all_records(store_root: &Path) -> Result<Vec<VisualRecord>, String> {
    let dir = records_dir(store_root);
    reject_reparse_ancestors_within(store_root, &dir)?;
    let entries = match fs::read_dir(&dir) {
        Ok(it) => it,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("ビジュアル記録一覧を読み取れません: {e}")),
    };
    let mut records = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if is_link_or_reparse_point(&path).unwrap_or(true) {
            continue;
        }
        if !entry.file_type().is_ok_and(|ft| ft.is_file()) {
            continue;
        }
        if path.extension().and_then(|x| x.to_str()) != Some("json") {
            continue;
        }
        let Ok(bytes) = fs::read(&path) else {
            continue;
        };
        let Ok(rec) = serde_json::from_slice::<VisualRecord>(&bytes) else {
            continue;
        };
        if is_valid_id(&rec.visual_id) && is_valid_id(&rec.avatar_id) {
            records.push(rec);
        }
    }
    Ok(records)
}

/// 既存の自動撮影レコード（同一アバター・同一見た目＆スナップショット）を流用し、
/// 新たに確定した復元点（`point_id` + `content_id`）へ `VerifiedUnchanged` として軽量レコードを紐付ける。
/// 画像ブロブやスナップショット JSON の再エンコード・再書込は行わない。
pub fn bind_unchanged_visual_to_point(
    store_root: &Path,
    avatar_id: &str,
    source_visual_id: Option<&str>,
    point_id: &str,
    content_id: &str,
    op_id: Option<String>,
    captured_at: Option<String>,
    note: Option<String>,
) -> Result<VisualRecord, String> {
    ensure_visuals_layout(store_root)?;
    validate_id("avatarId", avatar_id)?;
    let pid = point_id.trim();
    let cid = content_id.trim();
    if pid.is_empty() || cid.is_empty() {
        return Err("verified_unchanged の紐付けには pointId と contentId が両方必要です".into());
    }

    let source = if let Some(src_id) = source_visual_id.map(str::trim).filter(|s| !s.is_empty()) {
        let rec = load_visual_record(store_root, src_id)?;
        if rec.avatar_id != avatar_id || rec.kind != VisualKind::AutoCapture {
            return Err("再利用元の自動撮影記録が対象アバターと一致しません".into());
        }
        if !matches!(
            rec.binding_basis,
            BindingBasis::ExactCapture | BindingBasis::VerifiedUnchanged
        ) || rec.content_id.as_deref().map(str::trim) != Some(cid)
        {
            return Err(
                "再利用元の自動撮影記録が同一 contentId の検証済み時点と一致しません".into(),
            );
        }
        rec
    } else {
        let mut candidates: Vec<VisualRecord> = load_all_records(store_root)?
            .into_iter()
            .filter(|r| {
                r.avatar_id == avatar_id
                    && r.kind == VisualKind::AutoCapture
                    && matches!(
                        r.binding_basis,
                        BindingBasis::ExactCapture | BindingBasis::VerifiedUnchanged
                    )
                    && r.content_id.as_deref().map(str::trim) == Some(cid)
            })
            .collect();
        candidates.sort_by(|a, b| {
            compare_iso_timestamps(&a.captured_at, &b.captured_at)
                .then_with(|| a.visual_id.cmp(&b.visual_id))
        });
        candidates.pop().ok_or_else(|| {
            "同一 contentId の検証済み自動撮影記録が見つからないため再利用できません".to_string()
        })?
    };

    if source.full_body.is_none() && source.face_closeup.is_none() {
        return Err("再利用元の記録に有効な画像参照がありません".into());
    }
    for img_ref in [source.full_body.as_ref(), source.face_closeup.as_ref()]
        .into_iter()
        .flatten()
    {
        let bp = blob_path_for(store_root, &img_ref.sha256, &img_ref.ext)?;
        reject_reparse_ancestors_within(store_root, &bp)?;
        if !is_non_empty_regular_file(&bp) {
            return Err("再利用元の画像ブロブが見つかりません".into());
        }
    }

    let material_snapshot_sha256 = if let Some(sha) = source
        .material_snapshot_sha256
        .as_deref()
        .map(str::trim)
        .filter(|s| is_valid_sha256(s))
    {
        let sp = snapshot_path_for(store_root, sha)?;
        reject_reparse_ancestors_within(store_root, &sp)?;
        if is_non_empty_regular_file(&sp) {
            Some(sha.to_string())
        } else {
            None
        }
    } else if let Some(ref legacy) = source.material_snapshot {
        Some(store_material_snapshot(store_root, legacy)?)
    } else {
        None
    };

    let now = utc_now_iso();
    let visual_id = format!("vis_{}", generate_hex_id(12)?);
    let record = VisualRecord {
        visual_id: visual_id.clone(),
        avatar_id: avatar_id.to_string(),
        kind: VisualKind::AutoCapture,
        binding_basis: BindingBasis::VerifiedUnchanged,
        point_id: Some(pid.to_string()),
        content_id: Some(cid.to_string()),
        op_id: normalized_opt(op_id),
        captured_at: normalized_opt(captured_at).unwrap_or(now),
        full_body: source.full_body,
        face_closeup: source.face_closeup,
        manual_image: None,
        capture_spec_version: source.capture_spec_version,
        framing_revision: source.framing_revision,
        overflow_detected: source.overflow_detected,
        eval_mode: source.eval_mode,
        capture_duration_ms: Some(0),
        unity_version: source.unity_version,
        color_space: source.color_space,
        render_pipeline: source.render_pipeline,
        background_preset: source.background_preset,
        lighting_preset: source.lighting_preset,
        pose_preset: source.pose_preset,
        plugin_versions: source.plugin_versions,
        material_snapshot_sha256,
        material_snapshot: None,
        starred: false,
        note: normalized_opt(note),
    };

    let rec_path = record_path(store_root, &visual_id)?;
    reject_reparse_ancestors_within(store_root, &rec_path)?;
    atomic_write_json(&rec_path, &record)?;
    let avatars = load_avatars(store_root).unwrap_or_default();
    touch_manifest(store_root, avatars.len())?;
    Ok(record)
}

/// Unity 隔離自動撮影を取り込み、SHA-256 重複排除・サムネイル生成・基準構図固定保存・スナップショット外部化を行う。
pub fn record_auto_capture(
    store_root: &Path,
    cache_root: &Path,
    store_id: &str,
    req: AutoCaptureInput,
) -> Result<VisualRecord, String> {
    let applied_framing_reset = req.framing_anchor.is_some();
    record_auto_capture_with_options(
        store_root,
        cache_root,
        store_id,
        req,
        AutoCaptureCommitOptions {
            prepared_full_body: None,
            prepared_face_closeup: None,
            is_manual_recapture: false,
            applied_framing_reset,
        },
    )
}

/// 事前エンコード済み画像・手動再撮影／再構図完了フラグ付きで自動撮影を保存する（ロック内 I/O の最小化＆誤解除防止）。
pub fn record_auto_capture_with_options(
    store_root: &Path,
    cache_root: &Path,
    store_id: &str,
    req: AutoCaptureInput,
    opts: AutoCaptureCommitOptions,
) -> Result<VisualRecord, String> {
    ensure_visuals_layout(store_root)?;
    validate_id("storeId", store_id)?;
    validate_id("avatarId", &req.avatar_id)?;

    if req.binding_basis == BindingBasis::ManualAttachment {
        return Err("自動撮影に manual_attachment は指定できません".into());
    }

    let point_id = normalized_opt(req.point_id);
    let content_id = normalized_opt(req.content_id);
    let (binding_basis, point_id, content_id) = match req.binding_basis {
        BindingBasis::ExactCapture | BindingBasis::VerifiedUnchanged => {
            match (point_id, content_id) {
                (Some(pid), Some(cid)) => (req.binding_basis, Some(pid), Some(cid)),
                // content_id が欠落している場合は厳格バインドを許さず visual_only へ降格する。
                (Some(_), None) => (BindingBasis::VisualOnly, None, None),
                (None, _) => {
                    return Err("exact_capture / verified_unchanged には pointId が必要です".into());
                }
            }
        }
        BindingBasis::VisualOnly => (BindingBasis::VisualOnly, None, None),
        BindingBasis::ManualAttachment => unreachable!(),
    };

    let has_full = opts.prepared_full_body.is_some() || req.full_body_bytes.is_some();
    let has_face = opts.prepared_face_closeup.is_some() || req.face_closeup_bytes.is_some();

    // VerifiedUnchanged かつ画像バイト列省略時は同一 contentId の検証済み自動撮影ブロブ・スナップショットのみ再利用する。
    if binding_basis == BindingBasis::VerifiedUnchanged && !has_full && !has_face {
        if let (Some(pid), Some(cid)) = (point_id.as_deref(), content_id.as_deref()) {
            return bind_unchanged_visual_to_point(
                store_root,
                &req.avatar_id,
                None,
                pid,
                cid,
                req.op_id,
                req.captured_at,
                req.note,
            );
        }
    }

    if !has_full && !has_face {
        return Err("全身または顔アップの画像が少なくとも 1 枚必要です".into());
    }

    if let Some(ref anchor) = req.framing_anchor {
        anchor.validate()?;
    }

    let full_body_ref = if let Some(ref prep) = opts.prepared_full_body {
        Some(store_prepared_image_and_thumb(
            store_root, cache_root, store_id, prep,
        )?)
    } else if let Some(bytes) = req.full_body_bytes.as_deref() {
        let img = decode_validated_image(bytes, MAX_AUTO_CAPTURE_IMAGE_BYTES, false)?;
        Some(store_image_and_thumb(
            store_root, cache_root, store_id, &img,
        )?)
    } else {
        None
    };

    let face_closeup_ref = if let Some(ref prep) = opts.prepared_face_closeup {
        Some(store_prepared_image_and_thumb(
            store_root, cache_root, store_id, prep,
        )?)
    } else if let Some(bytes) = req.face_closeup_bytes.as_deref() {
        let img = decode_validated_image(bytes, MAX_AUTO_CAPTURE_IMAGE_BYTES, false)?;
        Some(store_image_and_thumb(
            store_root, cache_root, store_id, &img,
        )?)
    } else {
        None
    };

    // マテリアルスナップショットは compact JSON + SHA-256 重複排除で visuals/snapshots/ へ外部化する。
    let material_snapshot_sha256 = req
        .material_snapshot
        .as_ref()
        .map(|snap| store_material_snapshot(store_root, snap))
        .transpose()?;

    let now = utc_now_iso();
    let captured_at = normalized_opt(req.captured_at).unwrap_or_else(|| now.clone());

    let mut avatars = load_avatars(store_root)?;
    let avatar_idx = if let Some(idx) = avatars.iter().position(|a| a.avatar_id == req.avatar_id) {
        idx
    } else {
        let initial_name =
            normalized_opt(req.display_name.clone()).unwrap_or_else(|| req.avatar_id.clone());
        avatars.push(VisualAvatarRecord {
            avatar_id: req.avatar_id.clone(),
            display_name: initial_name,
            source_scene: normalized_opt(req.source_scene.clone()),
            object_id: normalized_opt(req.object_id.clone()),
            cover_visual_id: None,
            framing_anchor: None,
            framing_revision: 0,
            framing_reset_requested: false,
            recapture_requested: false,
            recapture_eval_mode: None,
            last_scene_revision: None,
            is_primary: false,
            last_active_in_scene: None,
            updated_at: now.clone(),
        });
        avatars.len() - 1
    };

    let avatar = &mut avatars[avatar_idx];
    if let Some(incoming_name) = normalized_opt(req.display_name) {
        if avatar.display_name == avatar.avatar_id {
            avatar.display_name = incoming_name;
        }
    }
    if let Some(scene) = normalized_opt(req.source_scene) {
        avatar.source_scene = Some(scene);
    }
    if let Some(obj_id) = normalized_opt(req.object_id) {
        avatar.object_id = Some(obj_id);
    }

    // 初回基準構図の固定保存、および再調整適用済み（applied_framing_reset）時のみの更新・解除。
    if let Some(anchor) = req.framing_anchor {
        if avatar.framing_anchor.is_none() {
            avatar.framing_anchor = Some(anchor);
            avatar.framing_revision = avatar.framing_revision.max(1);
            avatar.framing_reset_requested = false;
        } else if avatar.framing_reset_requested && opts.applied_framing_reset {
            avatar.framing_anchor = Some(anchor);
            avatar.framing_revision = avatar.framing_revision.saturating_add(1);
            avatar.framing_reset_requested = false;
        }
    }
    // 手動再撮影応答のときのみ再撮影要求フラグを解除する（別トリガーの通常自動撮影で消さない）。
    if opts.is_manual_recapture {
        avatar.recapture_requested = false;
        avatar.recapture_eval_mode = None;
    }
    avatar.updated_at = now;
    let applied_framing_revision = (avatar.framing_revision > 0).then_some(avatar.framing_revision);

    let visual_id = format!("vis_{}", generate_hex_id(12)?);
    let record = VisualRecord {
        visual_id: visual_id.clone(),
        avatar_id: req.avatar_id,
        kind: VisualKind::AutoCapture,
        binding_basis,
        point_id,
        content_id,
        op_id: normalized_opt(req.op_id),
        captured_at,
        full_body: full_body_ref,
        face_closeup: face_closeup_ref,
        manual_image: None,
        capture_spec_version: req.capture_spec_version,
        framing_revision: applied_framing_revision,
        overflow_detected: req.overflow_detected,
        eval_mode: req.eval_mode,
        capture_duration_ms: req.capture_duration_ms,
        unity_version: normalized_opt(req.unity_version),
        color_space: normalized_opt(req.color_space),
        render_pipeline: None,
        background_preset: None,
        lighting_preset: None,
        pose_preset: None,
        plugin_versions: req.plugin_versions,
        material_snapshot_sha256,
        material_snapshot: None,
        starred: false,
        note: normalized_opt(req.note),
    };

    // 記録 JSON を先に確定してから avatars.json の要求フラグを更新する（記録失敗時のフラグ消失を防止）。
    let rec_path = record_path(store_root, &visual_id)?;
    reject_reparse_ancestors_within(store_root, &rec_path)?;
    atomic_write_json(&rec_path, &record)?;
    save_avatars(store_root, &avatars)?;
    touch_manifest(store_root, avatars.len())?;
    Ok(record)
}

/// 手動お気に入り写真を取り込む（EXIF / GPS 剥離・長辺 2048px 上限・重複排除・サムネイル生成）。
pub fn attach_manual_photo(
    store_root: &Path,
    cache_root: &Path,
    store_id: &str,
    req: ManualPhotoInput,
) -> Result<VisualRecord, String> {
    ensure_visuals_layout(store_root)?;
    validate_id("storeId", store_id)?;

    let mut avatars = load_avatars(store_root)?;
    let raw_avatar_id = req.avatar_id.trim();
    let (resolved_avatar_id, fallback_display_name) =
        if raw_avatar_id.is_empty() || raw_avatar_id == "default" {
            let real_avatars: Vec<&VisualAvatarRecord> = avatars
                .iter()
                .filter(|a| a.avatar_id != "default" && a.avatar_id != "av_album")
                .collect();
            if real_avatars.len() == 1 {
                (real_avatars[0].avatar_id.clone(), None)
            } else {
                ("av_album".to_string(), Some("改変アルバム".to_string()))
            }
        } else {
            validate_id("avatarId", raw_avatar_id)?;
            (raw_avatar_id.to_string(), None)
        };

    let decoded = decode_validated_image(&req.image_bytes, MAX_MANUAL_PHOTO_BYTES, true)?;
    let normalized = resize_to_max_edge(&decoded, MANUAL_MAX_EDGE);
    let manual_ref = store_image_and_thumb(store_root, cache_root, store_id, &normalized)?;

    let now = utc_now_iso();
    let captured_at = normalized_opt(req.taken_at).unwrap_or_else(|| now.clone());

    if !avatars.iter().any(|a| a.avatar_id == resolved_avatar_id) {
        let display_name = normalized_opt(req.display_name)
            .or(fallback_display_name)
            .unwrap_or_else(|| resolved_avatar_id.clone());
        avatars.push(VisualAvatarRecord {
            avatar_id: resolved_avatar_id.clone(),
            display_name,
            source_scene: None,
            object_id: None,
            cover_visual_id: None,
            framing_anchor: None,
            framing_revision: 0,
            framing_reset_requested: false,
            recapture_requested: false,
            recapture_eval_mode: None,
            last_scene_revision: None,
            is_primary: false,
            last_active_in_scene: None,
            updated_at: now,
        });
        save_avatars(store_root, &avatars)?;
    }

    let point_id = normalized_opt(req.point_id);
    let content_id = point_id
        .as_ref()
        .and_then(|_| normalized_opt(req.content_id));

    let visual_id = format!("vis_{}", generate_hex_id(12)?);
    let record = VisualRecord {
        visual_id: visual_id.clone(),
        avatar_id: resolved_avatar_id,
        kind: VisualKind::ManualPhoto,
        binding_basis: BindingBasis::ManualAttachment,
        point_id,
        content_id,
        op_id: None,
        captured_at,
        full_body: None,
        face_closeup: None,
        manual_image: Some(manual_ref),
        capture_spec_version: None,
        framing_revision: None,
        overflow_detected: false,
        eval_mode: None,
        capture_duration_ms: None,
        unity_version: None,
        color_space: None,
        render_pipeline: None,
        background_preset: None,
        lighting_preset: None,
        pose_preset: None,
        plugin_versions: BTreeMap::new(),
        material_snapshot_sha256: None,
        material_snapshot: None,
        starred: req.starred,
        note: normalized_opt(req.note),
    };

    let rec_path = record_path(store_root, &visual_id)?;
    reject_reparse_ancestors_within(store_root, &rec_path)?;
    atomic_write_json(&rec_path, &record)?;
    touch_manifest(store_root, avatars.len())?;
    Ok(record)
}

/// アバターの直近撮影シーンリビジョンを更新する（Unity 拡張の不要な再撮影回避用）。
pub fn set_avatar_last_scene_revision(
    store_root: &Path,
    avatar_id: &str,
    scene_revision: Option<String>,
) -> Result<(), String> {
    ensure_store_exists(store_root)?;
    validate_id("avatarId", avatar_id)?;
    let rev = normalized_opt(scene_revision);
    let mut avatars = load_avatars(store_root)?;
    if let Some(av) = avatars.iter_mut().find(|a| a.avatar_id == avatar_id) {
        av.last_scene_revision = rev;
        av.updated_at = utc_now_iso();
        save_avatars(store_root, &avatars)?;
    }
    Ok(())
}

/// アバターの直近撮影時のシーン Active 状態を記録する（代表アバター自動選択の優先度判定用）。
pub fn set_avatar_active_in_scene(
    store_root: &Path,
    avatar_id: &str,
    active_in_scene: bool,
) -> Result<(), String> {
    ensure_store_exists(store_root)?;
    validate_id("avatarId", avatar_id)?;
    let mut avatars = load_avatars(store_root)?;
    if let Some(av) = avatars.iter_mut().find(|a| a.avatar_id == avatar_id) {
        av.last_active_in_scene = Some(active_in_scene);
        av.updated_at = utc_now_iso();
        save_avatars(store_root, &avatars)?;
    }
    Ok(())
}

/// 自動撮影レコードの補足撮影条件（レンダーパイプライン・背景/照明/ポーズプリセット）を追記保存する。
pub fn set_record_capture_presets(
    store_root: &Path,
    visual_id: &str,
    render_pipeline: Option<String>,
    background_preset: Option<String>,
    lighting_preset: Option<String>,
    pose_preset: Option<String>,
) -> Result<VisualRecord, String> {
    ensure_store_exists(store_root)?;
    let mut record = load_visual_record(store_root, visual_id)?;
    record.render_pipeline = normalized_opt(render_pipeline);
    record.background_preset = normalized_opt(background_preset);
    record.lighting_preset = normalized_opt(lighting_preset);
    record.pose_preset = normalized_opt(pose_preset);
    let rec_path = record_path(store_root, visual_id)?;
    reject_reparse_ancestors_within(store_root, &rec_path)?;
    atomic_write_json(&rec_path, &record)?;
    Ok(record)
}

/// お気に入り（星）と一言メモを更新する。復元点紐付けや保護状態は変更しない。
/// `note_override`: `None` で未変更、`Some("")` でクリア、`Some(text)` で上書き。
pub fn set_visual_star(
    store_root: &Path,
    visual_id: &str,
    starred: bool,
    note_override: Option<String>,
) -> Result<VisualRecord, String> {
    ensure_store_exists(store_root)?;
    let mut record = load_visual_record(store_root, visual_id)?;
    record.starred = starred;
    if let Some(note_raw) = note_override {
        record.note = normalized_opt(Some(note_raw));
    }
    let rec_path = record_path(store_root, visual_id)?;
    reject_reparse_ancestors_within(store_root, &rec_path)?;
    atomic_write_json(&rec_path, &record)?;
    Ok(record)
}

// ---------------------------------------------------------------------------
// Dynamic catalog reconciliation
// ---------------------------------------------------------------------------

/// 視覚記録を現行カタログ（`live_map` / `dead_map`）と動的に照合して復元可否状態を決定する。
///
/// - `Restorable` / `WorkingBackup` は `AutoCapture` かつ `ExactCapture | VerifiedUnchanged`、
///   `point_id` が `live_map` に存在、`status != "missing"`、さらに `record.content_id` が
///   非空かつ `live.content_id` と完全一致するときのみ返す（`content_id` 欠落は `MissingOrMismatch`）。
/// - `ManualAttachment` が健全な生存復元点へ一致する場合は `ManualAttachedLive` を返し、
///   自動撮影による復元点と UI 上で混同させない。
pub fn reconcile_restore_state(
    record: &VisualRecord,
    live_map: &HashMap<String, CatalogPointInfo>,
    dead_map: &HashMap<String, CatalogDeadInfo>,
) -> VisualRestoreState {
    let optional_content_matches = |catalog_content_id: &str| -> bool {
        match record.content_id.as_deref().map(str::trim) {
            Some(cid) if !cid.is_empty() => cid == catalog_content_id,
            _ => true,
        }
    };
    let strict_content_matches = |catalog_content_id: &str| -> bool {
        match record.content_id.as_deref().map(str::trim) {
            Some(cid) if !cid.is_empty() => cid == catalog_content_id,
            _ => false,
        }
    };

    match record.binding_basis {
        BindingBasis::VisualOnly => VisualRestoreState::VisualOnly,
        BindingBasis::ManualAttachment => {
            let Some(pid) = record
                .point_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return VisualRestoreState::ManualOnly;
            };
            if let Some(live) = live_map.get(pid) {
                if live.status == "missing" || !optional_content_matches(&live.content_id) {
                    VisualRestoreState::MissingOrMismatch
                } else {
                    VisualRestoreState::ManualAttachedLive
                }
            } else if let Some(dead) = dead_map.get(pid) {
                if !optional_content_matches(&dead.content_id) {
                    VisualRestoreState::MissingOrMismatch
                } else if dead.expired {
                    VisualRestoreState::ExpiredBackup
                } else {
                    VisualRestoreState::DeletedPoint
                }
            } else {
                VisualRestoreState::MissingOrMismatch
            }
        }
        BindingBasis::ExactCapture | BindingBasis::VerifiedUnchanged => {
            if record.kind != VisualKind::AutoCapture {
                return VisualRestoreState::MissingOrMismatch;
            }
            let Some(pid) = record
                .point_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return VisualRestoreState::VisualOnly;
            };
            // ExactCapture / VerifiedUnchanged は content_id 必須。欠落・空文字は即 MissingOrMismatch。
            let has_content_id = record
                .content_id
                .as_deref()
                .map(str::trim)
                .is_some_and(|cid| !cid.is_empty());
            if !has_content_id {
                return VisualRestoreState::MissingOrMismatch;
            }
            if let Some(live) = live_map.get(pid) {
                if live.status == "missing" || !strict_content_matches(&live.content_id) {
                    VisualRestoreState::MissingOrMismatch
                } else if live.reason == "working_backup" {
                    VisualRestoreState::WorkingBackup
                } else {
                    VisualRestoreState::Restorable
                }
            } else if let Some(dead) = dead_map.get(pid) {
                if !strict_content_matches(&dead.content_id) {
                    VisualRestoreState::MissingOrMismatch
                } else if dead.expired {
                    VisualRestoreState::ExpiredBackup
                } else {
                    VisualRestoreState::DeletedPoint
                }
            } else {
                VisualRestoreState::MissingOrMismatch
            }
        }
    }
}

fn build_catalog_maps(
    live_points: &[CatalogPointInfo],
    dead_points: &[CatalogDeadInfo],
) -> (
    HashMap<String, CatalogPointInfo>,
    HashMap<String, CatalogDeadInfo>,
) {
    let live_map = live_points
        .iter()
        .cloned()
        .map(|p| (p.point_id.clone(), p))
        .collect();
    let dead_map = dead_points
        .iter()
        .cloned()
        .map(|d| (d.point_id.clone(), d))
        .collect();
    (live_map, dead_map)
}

fn verified_live_point_info<'a>(
    record: &VisualRecord,
    state: VisualRestoreState,
    live_map: &'a HashMap<String, CatalogPointInfo>,
) -> Option<&'a CatalogPointInfo> {
    if !state.is_live_verified() {
        return None;
    }
    let pid = record.point_id.as_deref()?;
    live_map.get(pid)
}

fn normalize_point_status(status: &str) -> String {
    match status.trim() {
        "unverified" => "unverified".to_string(),
        "missing" => "missing".to_string(),
        "verified" | "complete" => "verified".to_string(),
        other if !other.is_empty() => other.to_string(),
        _ => "missing".to_string(),
    }
}

fn resolve_point_status(
    record: &VisualRecord,
    state: VisualRestoreState,
    live_map: &HashMap<String, CatalogPointInfo>,
) -> Option<String> {
    if let Some(live) = verified_live_point_info(record, state, live_map) {
        return Some(normalize_point_status(&live.status));
    }
    if state == VisualRestoreState::MissingOrMismatch {
        return Some("missing".to_string());
    }
    None
}

// ---------------------------------------------------------------------------
// Timeline listing, identical-look collapsing & comparison
// ---------------------------------------------------------------------------

/// カタログ照合済みのビジュアルタイムライン・同一見た目グループ・近傍復元点候補を返す。
pub fn list_visual_timeline(
    store_root: &Path,
    cache_root: &Path,
    store_id: &str,
    live_points: &[CatalogPointInfo],
    dead_points: &[CatalogDeadInfo],
    avatar_id: Option<&str>,
    filter: Option<VisualTimelineFilter>,
) -> Result<VisualTimelineReply, String> {
    validate_id("storeId", store_id)?;
    if let Some(aid) = avatar_id {
        validate_id("avatarId", aid)?;
    }

    let avatars = load_avatars(store_root)?;
    let mut records = load_all_records(store_root)?;
    let total_records = records.len();

    let (live_map, dead_map) = build_catalog_maps(live_points, dead_points);

    // 時系列昇順で並べて、各視覚記録の直前・直後の生存復元点候補を算出する（フィルタ前）。
    records.sort_by(|a, b| {
        compare_iso_timestamps(&a.captured_at, &b.captured_at)
            .then_with(|| a.visual_id.cmp(&b.visual_id))
    });

    // Photos can be absent, delayed or unrelated to a point. Search the full
    // catalog by save time, independently of photo and avatar filters.
    let mut candidates: Vec<_> = live_points
        .iter()
        .filter(|p| matches!(p.status.as_str(), "verified" | "complete" | "unverified"))
        .filter(|p| !p.captured_at.is_empty())
        .collect();
    candidates.sort_by(|a, b| compare_iso_timestamps(&a.captured_at, &b.captured_at));

    let active_filter = filter.unwrap_or_default();
    let mut items: Vec<VisualTimelineItem> = Vec::new();
    for rec in records.into_iter().rev() {
        if let Some(aid) = avatar_id {
            if rec.avatar_id != aid {
                continue;
            }
        }
        if let Some(kind) = active_filter.kind {
            if rec.kind != kind {
                continue;
            }
        }
        if active_filter.starred_only && !rec.starred {
            continue;
        }
        let state = reconcile_restore_state(&rec, &live_map, &dead_map);
        if active_filter.restorable_only && !state.is_live_verified() {
            continue;
        }

        let live_info = verified_live_point_info(&rec, state, &live_map);
        let protected = live_info.is_some_and(|p| p.protected);
        let point_reason = live_info.map(|p| p.reason.clone());
        let point_status = resolve_point_status(&rec, state, &live_map);

        // タイムライン一覧ではサムネイルのみミラーキャッシュへ確保し、原寸 blob のコピーと
        // visuals/snapshots/ の読み込みは一切行わない。
        let (full_body_path, full_body_thumb_path) = rec
            .full_body
            .as_ref()
            .map(|r| resolve_timeline_image_cache_paths(store_root, cache_root, store_id, r))
            .unwrap_or((None, None));
        let (face_path, face_thumb_path) = rec
            .face_closeup
            .as_ref()
            .map(|r| resolve_timeline_image_cache_paths(store_root, cache_root, store_id, r))
            .unwrap_or((None, None));
        let (manual_path, manual_thumb_path) = rec
            .manual_image
            .as_ref()
            .map(|r| resolve_timeline_image_cache_paths(store_root, cache_root, store_id, r))
            .unwrap_or((None, None));

        let split = candidates
            .partition_point(|p| !compare_iso_timestamps(&p.captured_at, &rec.captured_at).is_gt());
        let other_id = |p: &&CatalogPointInfo| {
            (Some(&p.point_id) != rec.point_id.as_ref()).then(|| p.point_id.clone())
        };
        let prev_pid = candidates[..split].iter().rev().find_map(other_id);
        let next_pid = candidates[split..].iter().find_map(other_id);

        items.push(VisualTimelineItem {
            record: rec,
            restore_state: state,
            protected,
            point_reason,
            point_status,
            full_body_thumb_path,
            face_thumb_path,
            full_body_path,
            face_path,
            manual_thumb_path,
            manual_path,
            nearest_prev_point_id: prev_pid,
            nearest_next_point_id: next_pid,
            same_look_group_id: None,
            same_look_count: 1,
            same_look_is_head: true,
        });
    }

    assign_consecutive_same_look_groups(&mut items);

    Ok(VisualTimelineReply {
        store_id: store_id.to_string(),
        avatars,
        items,
        total_records,
    })
}

fn auto_capture_look_signature(rec: &VisualRecord) -> Option<(&str, Option<&str>, Option<&str>)> {
    if rec.kind != VisualKind::AutoCapture {
        return None;
    }
    let full = rec.full_body.as_ref().map(|r| r.sha256.as_str());
    let face = rec.face_closeup.as_ref().map(|r| r.sha256.as_str());
    if full.is_none() && face.is_none() {
        return None;
    }
    Some((rec.avatar_id.as_str(), full, face))
}

fn assign_consecutive_same_look_groups(items: &mut [VisualTimelineItem]) {
    let mut start = 0usize;
    while start < items.len() {
        let run_end = {
            if let Some(sig) = auto_capture_look_signature(&items[start].record) {
                let mut end = start + 1;
                while end < items.len() {
                    if auto_capture_look_signature(&items[end].record) == Some(sig) {
                        end += 1;
                    } else {
                        break;
                    }
                }
                Some(end)
            } else {
                None
            }
        };
        let Some(end) = run_end else {
            items[start].same_look_group_id = None;
            items[start].same_look_count = 1;
            items[start].same_look_is_head = true;
            start += 1;
            continue;
        };

        let count = end - start;
        if count >= 2 {
            let group_id = format!("look_{}", items[start].record.visual_id);
            for (offset, item) in items[start..end].iter_mut().enumerate() {
                item.same_look_group_id = Some(group_id.clone());
                item.same_look_count = count;
                item.same_look_is_head = offset == 0;
            }
        } else {
            items[start].same_look_group_id = None;
            items[start].same_look_count = 1;
            items[start].same_look_is_head = true;
        }
        start = end;
    }
}

/// 2 時点のビジュアル記録を比較用に解決し、条件差警告とマテリアルスナップショットを返す。
/// `uncaptured_<point_id>` 指定時は実カタログの `captured_at` と整合する `avatar_id` を補完する。
fn load_compare_record_or_uncaptured(
    store_root: &Path,
    visual_id: &str,
    live_map: &HashMap<String, CatalogPointInfo>,
    fallback_avatar_id: &str,
) -> Result<(VisualRecord, bool), String> {
    if let Some(pid) = visual_id.strip_prefix("uncaptured_") {
        if let Some(live) = live_map.get(pid) {
            let captured_at = live.captured_at.clone();
            return Ok((
                VisualRecord {
                    visual_id: visual_id.to_string(),
                    avatar_id: fallback_avatar_id.to_string(),
                    kind: VisualKind::AutoCapture,
                    binding_basis: BindingBasis::ExactCapture,
                    point_id: Some(live.point_id.clone()),
                    content_id: Some(live.content_id.clone()),
                    op_id: None,
                    captured_at,
                    full_body: None,
                    face_closeup: None,
                    manual_image: None,
                    capture_spec_version: None,
                    framing_revision: None,
                    overflow_detected: false,
                    eval_mode: None,
                    capture_duration_ms: None,
                    unity_version: None,
                    color_space: None,
                    render_pipeline: None,
                    background_preset: None,
                    lighting_preset: None,
                    pose_preset: None,
                    plugin_versions: BTreeMap::new(),
                    material_snapshot_sha256: None,
                    material_snapshot: None,
                    starred: false,
                    note: None,
                },
                true,
            ));
        }
    }
    Ok((load_visual_record(store_root, visual_id)?, false))
}

pub fn compare_visuals(
    store_root: &Path,
    cache_root: &Path,
    store_id: &str,
    left_id: &str,
    right_id: &str,
    live_points: &[CatalogPointInfo],
    dead_points: &[CatalogDeadInfo],
) -> Result<VisualCompareReply, String> {
    compare_visuals_with_context(
        store_root,
        cache_root,
        store_id,
        left_id,
        right_id,
        live_points,
        || Ok(dead_points.to_vec()),
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn compare_visuals_with_context(
    store_root: &Path,
    cache_root: &Path,
    store_id: &str,
    left_id: &str,
    right_id: &str,
    live_points: &[CatalogPointInfo],
    load_dead: impl FnOnce() -> Result<Vec<CatalogDeadInfo>, String>,
    requested_avatar_id: Option<&str>,
) -> Result<VisualCompareReply, String> {
    validate_id("storeId", store_id)?;
    let (live_map, mut dead_map) = build_catalog_maps(live_points, &[]);
    let fallback_avatar = requested_avatar_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("uncaptured");
    let (mut left_rec, left_uncaptured) =
        load_compare_record_or_uncaptured(store_root, left_id, &live_map, fallback_avatar)?;
    let (mut right_rec, right_uncaptured) =
        load_compare_record_or_uncaptured(store_root, right_id, &live_map, fallback_avatar)?;

    // Only a binding absent from the current live catalog needs the
    // expired/deleted distinction. Both sides share this one fallback read.
    if [&left_rec, &right_rec].iter().any(|record| {
        record.binding_basis != BindingBasis::VisualOnly
            && record
                .point_id
                .as_deref()
                .map(str::trim)
                .is_some_and(|id| !id.is_empty() && !live_map.contains_key(id))
    }) {
        dead_map.extend(load_dead()?.into_iter().map(|p| (p.point_id.clone(), p)));
    }

    // 片側が未撮影復元点（uncaptured_*）のときは、もう片側の実アバター ID を継承し、
    // 偽の avatar_mismatch 警告を出さない。
    if left_uncaptured && !right_uncaptured {
        left_rec.avatar_id = right_rec.avatar_id.clone();
    } else if right_uncaptured && !left_uncaptured {
        right_rec.avatar_id = left_rec.avatar_id.clone();
    }

    let left = build_compare_side(
        store_root,
        cache_root,
        store_id,
        left_rec,
        left_uncaptured,
        &live_map,
        &dead_map,
    );
    let right = build_compare_side(
        store_root,
        cache_root,
        store_id,
        right_rec,
        right_uncaptured,
        &live_map,
        &dead_map,
    );

    let mut missing_side_reasons = Vec::new();
    collect_missing_reasons("left", &left, &mut missing_side_reasons);
    collect_missing_reasons("right", &right, &mut missing_side_reasons);

    let warnings = VisualCompareWarnings {
        avatar_mismatch: !left_uncaptured
            && !right_uncaptured
            && left.record.avatar_id != right.record.avatar_id,
        manual_photo_involved: left.record.kind == VisualKind::ManualPhoto
            || right.record.kind == VisualKind::ManualPhoto,
        framing_revision_mismatch: left.record.framing_revision != right.record.framing_revision,
        eval_mode_mismatch: left.record.eval_mode != right.record.eval_mode,
        capture_spec_mismatch: left.record.capture_spec_version
            != right.record.capture_spec_version,
        unity_version_mismatch: left.record.unity_version != right.record.unity_version,
        color_space_mismatch: left.record.color_space != right.record.color_space,
        overflow_detected: left.record.overflow_detected || right.record.overflow_detected,
        missing_side_reasons,
    };

    let left_material_snapshot = left.material_snapshot.clone();
    let right_material_snapshot = right.material_snapshot.clone();

    Ok(VisualCompareReply {
        left,
        right,
        warnings,
        left_material_snapshot,
        right_material_snapshot,
    })
}

fn build_compare_side(
    store_root: &Path,
    cache_root: &Path,
    store_id: &str,
    record: VisualRecord,
    uncaptured_point: bool,
    live_map: &HashMap<String, CatalogPointInfo>,
    dead_map: &HashMap<String, CatalogDeadInfo>,
) -> VisualCompareSide {
    let restore_state = reconcile_restore_state(&record, live_map, dead_map);
    let live_info = verified_live_point_info(&record, restore_state, live_map);
    let protected = live_info.is_some_and(|p| p.protected);
    let point_reason = live_info.map(|p| p.reason.clone());
    let point_status = resolve_point_status(&record, restore_state, live_map);

    // 2 時点比較時は原寸画像をオンデマンドで表示ミラーキャッシュへ確保する。
    let (full_body_path, full_body_thumb_path) = record
        .full_body
        .as_ref()
        .map(|r| resolve_full_image_cache_paths(store_root, cache_root, store_id, r))
        .unwrap_or((None, None));
    let (face_path, face_thumb_path) = record
        .face_closeup
        .as_ref()
        .map(|r| resolve_full_image_cache_paths(store_root, cache_root, store_id, r))
        .unwrap_or((None, None));
    let (manual_path, manual_thumb_path) = record
        .manual_image
        .as_ref()
        .map(|r| resolve_full_image_cache_paths(store_root, cache_root, store_id, r))
        .unwrap_or((None, None));

    // 外部化スナップショット（または旧インラインスナップショット）を比較対象の 2 件のみ読み込む。
    let material_snapshot = load_material_snapshot(store_root, &record);
    let missing_reason = if uncaptured_point {
        Some("撮影未実施（撮影失敗・Unity 非起動など）".to_string())
    } else {
        None
    };

    VisualCompareSide {
        record,
        restore_state,
        protected,
        point_reason,
        point_status,
        uncaptured_point,
        missing_reason,
        full_body_path,
        full_body_thumb_path,
        face_path,
        face_thumb_path,
        manual_path,
        manual_thumb_path,
        material_snapshot,
    }
}

fn collect_missing_reasons(side_label: &str, side: &VisualCompareSide, out: &mut Vec<String>) {
    match side.record.kind {
        VisualKind::AutoCapture => {
            if side.full_body_path.is_none() {
                out.push(format!("{side_label}: full_body image missing"));
            }
            if side.face_path.is_none() {
                out.push(format!("{side_label}: face_closeup image missing"));
            }
        }
        VisualKind::ManualPhoto => {
            out.push(format!(
                "{side_label}: manual_photo has no fixed-angle full_body/face_closeup"
            ));
            if side.manual_path.is_none() {
                out.push(format!("{side_label}: manual_image missing"));
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 4-way storage breakdown & regeneratable cache clearing
// ---------------------------------------------------------------------------

fn dir_regular_file_bytes_strict(root: &Path) -> Result<u64, String> {
    if is_link_or_reparse_point(root)? {
        return Err(
            "シンボリックリンクまたはジャンクションが検出されたため集計を中止しました".into(),
        );
    }
    let meta = match fs::symlink_metadata(root) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(format!("フォルダを確認できません: {e}")),
    };
    if !meta.is_dir() {
        return Err("対象パスがディレクトリではありません".into());
    }
    let mut total = 0u64;
    let mut it = walkdir::WalkDir::new(root).follow_links(false).into_iter();
    while let Some(res) = it.next() {
        let entry = res.map_err(|e| format!("フォルダ走査中にエラーが発生しました: {e}"))?;
        let path = entry.path();
        if path == root {
            continue;
        }
        if is_link_or_reparse_point(path)? {
            it.skip_current_dir();
            return Err(
                "シンボリックリンクまたはジャンクションが検出されたため集計を拒否しました".into(),
            );
        }
        let em =
            fs::symlink_metadata(path).map_err(|e| format!("ファイル情報を確認できません: {e}"))?;
        if metadata_is_link_or_reparse(&em) {
            return Err(
                "シンボリックリンクまたはジャンクションが検出されたため集計を拒否しました".into(),
            );
        }
        if em.is_file() {
            total = total.saturating_add(em.len());
        }
    }
    Ok(total)
}

/// 視覚データの容量を「自動撮影 / 手動写真 / ストア内サムネイルキャッシュ / 表示ミラーキャッシュ」へ 4 分離集計する。
/// 厳密に読み取り専用であり、キャッシュ再生成やディレクトリ作成を一切行わない。
/// `metadata_bytes` には `records/`・`snapshots/`・`manifest.json`・`settings.json`・`avatars.json` を含める。
pub fn compute_storage_breakdown(
    store_root: &Path,
    cache_root: &Path,
    store_id: &str,
) -> Result<VisualStorageBreakdown, String> {
    validate_id("storeId", store_id)?;
    let vis_root = visuals_root(store_root);
    let blobs_root = vis_root.join(BLOBS_DIR);
    let thumbs_root = vis_root.join(THUMBS_DIR);
    let snapshots_root = vis_root.join(SNAPSHOTS_DIR);
    let rec_root = records_dir(store_root);
    let store_cache_dir = cache_root.join(store_id);

    reject_reparse_ancestors_within(store_root, &vis_root)?;
    reject_reparse_ancestors_within(store_root, &blobs_root)?;
    reject_reparse_ancestors_within(store_root, &thumbs_root)?;
    reject_reparse_ancestors_within(store_root, &snapshots_root)?;
    reject_reparse_ancestors_within(store_root, &rec_root)?;
    reject_reparse_ancestors_within(cache_root, &store_cache_dir)?;

    let settings = load_settings(store_root)?;
    let records = load_all_records(store_root)?;

    let mut auto_keys: HashSet<String> = HashSet::new();
    let mut manual_keys: HashSet<String> = HashSet::new();

    for rec in &records {
        match rec.kind {
            VisualKind::AutoCapture => {
                if let Some(ref r) = rec.full_body {
                    auto_keys.insert(format!("{}.{}", r.sha256, r.ext));
                }
                if let Some(ref r) = rec.face_closeup {
                    auto_keys.insert(format!("{}.{}", r.sha256, r.ext));
                }
            }
            VisualKind::ManualPhoto => {
                if let Some(ref r) = rec.manual_image {
                    manual_keys.insert(format!("{}.{}", r.sha256, r.ext));
                }
            }
        }
    }

    let mut auto_capture_bytes = 0u64;
    let mut manual_photo_bytes = 0u64;
    if let Ok(bm) = fs::symlink_metadata(&blobs_root) {
        if metadata_is_link_or_reparse(&bm) {
            return Err(
                "blobs フォルダがシンボリックリンクまたはジャンクションのため集計を拒否しました"
                    .into(),
            );
        }
        if bm.is_dir() {
            let mut it = walkdir::WalkDir::new(&blobs_root)
                .follow_links(false)
                .into_iter();
            while let Some(res) = it.next() {
                let entry = res.map_err(|e| format!("画像フォルダ走査エラー: {e}"))?;
                let path = entry.path();
                if path == blobs_root {
                    continue;
                }
                if is_link_or_reparse_point(path)? {
                    it.skip_current_dir();
                    return Err(
                        "blobs 配下にシンボリックリンクまたはジャンクションが検出されました".into(),
                    );
                }
                let em = fs::symlink_metadata(path)
                    .map_err(|e| format!("画像メタデータ確認エラー: {e}"))?;
                if metadata_is_link_or_reparse(&em) {
                    return Err(
                        "blobs 配下にシンボリックリンクまたはジャンクションが検出されました".into(),
                    );
                }
                if !em.is_file() {
                    continue;
                }
                let len = em.len();
                let file_name = entry.file_name().to_string_lossy();
                if auto_keys.contains(file_name.as_ref()) {
                    auto_capture_bytes = auto_capture_bytes.saturating_add(len);
                } else if manual_keys.contains(file_name.as_ref()) {
                    manual_photo_bytes = manual_photo_bytes.saturating_add(len);
                } else {
                    auto_capture_bytes = auto_capture_bytes.saturating_add(len);
                }
            }
        }
    }

    let thumb_cache_bytes = dir_regular_file_bytes_strict(&thumbs_root)?;
    let mirror_cache_bytes = dir_regular_file_bytes_strict(&store_cache_dir)?;

    let mut metadata_bytes = dir_regular_file_bytes_strict(&rec_root)?
        .saturating_add(dir_regular_file_bytes_strict(&snapshots_root)?);
    for name in [MANIFEST_FILE, SETTINGS_FILE, AVATARS_FILE] {
        let p = vis_root.join(name);
        if is_link_or_reparse_point(&p)? {
            return Err("メタデータファイルがシンボリックリンクまたはジャンクションのため集計を拒否しました".into());
        }
        if let Ok(m) = fs::symlink_metadata(&p) {
            if m.is_file() {
                metadata_bytes = metadata_bytes.saturating_add(m.len());
            }
        }
    }

    let image_store_bytes = auto_capture_bytes
        .saturating_add(manual_photo_bytes)
        .saturating_add(thumb_cache_bytes);
    let total_store_bytes = image_store_bytes.saturating_add(metadata_bytes);

    Ok(VisualStorageBreakdown {
        auto_capture_bytes,
        manual_photo_bytes,
        thumb_cache_bytes,
        mirror_cache_bytes,
        metadata_bytes,
        total_store_bytes,
        warn_bytes: settings.warn_bytes,
        limit_bytes: settings.limit_bytes,
        over_warn: image_store_bytes >= settings.warn_bytes,
        over_limit: image_store_bytes >= settings.limit_bytes,
    })
}

/// 削除前に事前走査し、シンボリックリンクや Windows ジャンクション（リパースポイント）が 1 つでもあれば
/// 1 ファイルも削除せず即エラーで拒否する。
fn scan_dir_rejecting_reparse(root: &Path) -> Result<(Vec<PathBuf>, Vec<PathBuf>), String> {
    if is_link_or_reparse_point(root)? {
        return Err(
            "キャッシュフォルダがシンボリックリンクまたはジャンクションのため削除を拒否しました"
                .into(),
        );
    }
    let meta = match fs::symlink_metadata(root) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((Vec::new(), Vec::new())),
        Err(e) => return Err(format!("キャッシュフォルダを確認できません: {e}")),
    };
    if !meta.is_dir() {
        return Err("キャッシュ対象がディレクトリではありません".into());
    }
    let mut files = Vec::new();
    let mut dirs = Vec::new();
    let mut it = walkdir::WalkDir::new(root).follow_links(false).into_iter();
    while let Some(res) = it.next() {
        let entry = res.map_err(|e| format!("キャッシュ走査中にエラーが発生しました: {e}"))?;
        let path = entry.path();
        if path == root {
            continue;
        }
        if is_link_or_reparse_point(path)? {
            it.skip_current_dir();
            return Err(
                "キャッシュ配下にシンボリックリンクまたはジャンクションが検出されたため削除を拒否しました"
                    .into(),
            );
        }
        let em = fs::symlink_metadata(path)
            .map_err(|e| format!("キャッシュ項目のメタデータを確認できません: {e}"))?;
        if metadata_is_link_or_reparse(&em) {
            return Err(
                "キャッシュ配下にシンボリックリンクまたはジャンクションが検出されたため削除を拒否しました"
                    .into(),
            );
        }
        if em.is_dir() {
            dirs.push(path.to_path_buf());
        } else if em.is_file() {
            files.push(path.to_path_buf());
        } else {
            return Err("キャッシュ配下に不正なファイル種別が検出されました".into());
        }
    }
    dirs.reverse();
    Ok((files, dirs))
}

fn remove_dir_contents(root: &Path) -> Result<(u64, usize), String> {
    let (files, dirs) = scan_dir_rejecting_reparse(root)?;
    let mut removed_bytes = 0u64;
    let mut removed_files = 0usize;
    for file in files {
        if is_link_or_reparse_point(&file)? {
            return Err("削除対象にシンボリックリンクまたはジャンクションが検出されました".into());
        }
        let size = fs::symlink_metadata(&file).map(|m| m.len()).unwrap_or(0);
        fs::remove_file(&file).map_err(|e| format!("キャッシュファイルを削除できません: {e}"))?;
        removed_bytes = removed_bytes.saturating_add(size);
        removed_files += 1;
    }
    for dir in dirs {
        if is_link_or_reparse_point(&dir)? {
            return Err("削除対象にシンボリックリンクまたはジャンクションが検出されました".into());
        }
        let _ = fs::remove_dir(&dir);
    }
    Ok((removed_bytes, removed_files))
}

/// 再生成可能なキャッシュ（`visuals/thumbs/` および `<cache_root>/<store_id>/`）のみをクリアする。
/// `blobs/`・`records/`・`snapshots/`・`avatars.json` は一切変更しない。
/// ルートおよび配下のいずれかにシンボリックリンクまたは Windows ジャンクションがある場合は即エラーで拒否する。
pub fn clear_visual_caches(
    store_root: &Path,
    cache_root: &Path,
    store_id: &str,
) -> Result<VisualCacheClearResult, String> {
    validate_id("storeId", store_id)?;
    let vis_root = visuals_root(store_root);
    let thumbs_dir = vis_root.join(THUMBS_DIR);
    let store_cache_dir = cache_root.join(store_id);

    reject_reparse_ancestors_within(store_root, &thumbs_dir)?;
    reject_reparse_ancestors_within(cache_root, &store_cache_dir)?;

    // 両方のターゲットにリパースポイントが含まれないことを削除開始前に事前検証する。
    let _ = scan_dir_rejecting_reparse(&thumbs_dir)?;
    let _ = scan_dir_rejecting_reparse(&store_cache_dir)?;

    let (removed_thumb_bytes, thumb_files) = remove_dir_contents(&thumbs_dir)?;
    let (removed_mirror_bytes, mirror_files) = remove_dir_contents(&store_cache_dir)?;
    Ok(VisualCacheClearResult {
        removed_thumb_bytes,
        removed_mirror_bytes,
        removed_files: thumb_files + mirror_files,
    })
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageBuffer, Rgb, Rgba};
    use serde_json::json;

    fn make_png(width: u32, height: u32, color: [u8; 4]) -> Vec<u8> {
        let img = ImageBuffer::from_fn(width, height, |x, y| {
            let delta = ((x + y) % 16) as u8;
            Rgba([color[0].saturating_add(delta), color[1], color[2], color[3]])
        });
        let mut out = Cursor::new(Vec::new());
        DynamicImage::ImageRgba8(img)
            .write_to(&mut out, ImageFormat::Png)
            .unwrap();
        out.into_inner()
    }

    fn make_webp(width: u32, height: u32, color: [u8; 4]) -> Vec<u8> {
        let img = ImageBuffer::from_fn(width, height, |_, _| Rgba(color));
        let mut out = Cursor::new(Vec::new());
        DynamicImage::ImageRgba8(img)
            .write_to(&mut out, ImageFormat::WebP)
            .unwrap();
        out.into_inner()
    }

    /// 正常な EXIF APP1（ImageDescription = "SECRET_GPS_TOKYO"、Orientation = 6 [90°CW]）を含む JPEG を生成する。
    fn make_jpeg_with_exif(width: u32, height: u32) -> Vec<u8> {
        let img = ImageBuffer::from_fn(width, height, |x, y| {
            Rgb([(x % 251) as u8, (y % 251) as u8, 128u8])
        });
        let mut raw_jpeg = Cursor::new(Vec::new());
        DynamicImage::ImageRgb8(img)
            .write_with_encoder(image::codecs::jpeg::JpegEncoder::new_with_quality(
                &mut raw_jpeg,
                90,
            ))
            .unwrap();
        let raw_jpeg = raw_jpeg.into_inner();
        assert_eq!(&raw_jpeg[0..2], &[0xFF, 0xD8]);

        // Big-endian TIFF header + 2 IFD0 entries:
        //   0x010E ImageDescription ("SECRET_GPS_TOKYO\0", 17 bytes at offset 38)
        //   0x0112 Orientation (SHORT = 6, 90 degrees CW)
        let mut tiff = Vec::new();
        tiff.extend_from_slice(&[0x4D, 0x4D, 0x00, 0x2A, 0x00, 0x00, 0x00, 0x08]);
        tiff.extend_from_slice(&[0x00, 0x02]);
        // Entry 1: ImageDescription
        tiff.extend_from_slice(&[
            0x01, 0x0E, 0x00, 0x02, 0x00, 0x00, 0x00, 0x11, 0x00, 0x00, 0x00, 0x26,
        ]);
        // Entry 2: Orientation = 6
        tiff.extend_from_slice(&[
            0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, 0x06, 0x00, 0x00,
        ]);
        // Next IFD offset = 0
        tiff.extend_from_slice(&[0x00, 0x00, 0x00, 0x00]);
        // Value at offset 38
        tiff.extend_from_slice(b"SECRET_GPS_TOKYO\0");
        assert_eq!(tiff.len(), 55);

        let mut app1_payload = Vec::new();
        app1_payload.extend_from_slice(b"Exif\0\0");
        app1_payload.extend_from_slice(&tiff);
        let seg_len = (app1_payload.len() + 2) as u16;

        let mut with_exif = Vec::with_capacity(raw_jpeg.len() + app1_payload.len() + 4);
        with_exif.extend_from_slice(&raw_jpeg[0..2]);
        with_exif.extend_from_slice(&[0xFF, 0xE1]);
        with_exif.extend_from_slice(&seg_len.to_be_bytes());
        with_exif.extend_from_slice(&app1_payload);
        with_exif.extend_from_slice(&raw_jpeg[2..]);
        with_exif
    }

    fn sample_anchor(distance: f32) -> CameraFramingAnchor {
        CameraFramingAnchor {
            full_body: CameraShotFraming {
                target: Vec3F32 {
                    x: 0.0,
                    y: 0.85,
                    z: 0.0,
                },
                forward: Vec3F32 {
                    x: 0.0,
                    y: 0.0,
                    z: 1.0,
                },
                distance,
                fov: 28.0,
                width: 768,
                height: 1152,
            },
            face_closeup: CameraShotFraming {
                target: Vec3F32 {
                    x: 0.0,
                    y: 1.48,
                    z: 0.0,
                },
                forward: Vec3F32 {
                    x: 0.0,
                    y: 0.0,
                    z: 1.0,
                },
                distance: 0.55,
                fov: 24.0,
                width: 1024,
                height: 1024,
            },
            foot_y: Some(0.0),
            head_y: Some(1.55),
            basis: Some("humanoid_bones".into()),
            extra: None,
        }
    }

    fn sample_auto_input(
        avatar_id: &str,
        basis: BindingBasis,
        point_id: Option<&str>,
        content_id: Option<&str>,
        captured_at: &str,
        full_body: Option<Vec<u8>>,
        face_closeup: Option<Vec<u8>>,
        anchor: Option<CameraFramingAnchor>,
    ) -> AutoCaptureInput {
        AutoCaptureInput {
            avatar_id: avatar_id.to_string(),
            display_name: Some("Manuka".to_string()),
            source_scene: Some("Assets/Main.unity".to_string()),
            object_id: Some("GlobalObjectId_V1-2-abc".to_string()),
            binding_basis: basis,
            point_id: point_id.map(str::to_string),
            content_id: content_id.map(str::to_string),
            op_id: Some("op-1".to_string()),
            captured_at: Some(captured_at.to_string()),
            full_body_bytes: full_body,
            face_closeup_bytes: face_closeup,
            framing_anchor: anchor,
            capture_spec_version: Some(1),
            overflow_detected: false,
            eval_mode: Some(VisualEvalMode::SavedAssets),
            capture_duration_ms: Some(120),
            unity_version: Some("2022.3.22f1".to_string()),
            color_space: Some("Linear".to_string()),
            plugin_versions: BTreeMap::from([
                ("jp.lilxyzw.liltoon".to_string(), "2.4.1".to_string()),
                ("nadena.dev.ndmf".to_string(), "1.15.4".to_string()),
            ]),
            material_snapshot: Some(
                json!({ "materials": [{ "name": "Hair", "color": "#3366ff" }] }),
            ),
            note: None,
        }
    }

    #[test]
    fn lazy_reads_never_create_visuals_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let store_root = tmp.path().join("store");
        let cache_root = tmp.path().join("cache");
        fs::create_dir_all(&store_root).unwrap();

        let settings = load_settings(&store_root).unwrap();
        assert_eq!(settings, VisualSettings::default());
        assert!(load_avatars(&store_root).unwrap().is_empty());

        let timeline =
            list_visual_timeline(&store_root, &cache_root, "store_01", &[], &[], None, None)
                .unwrap();
        assert!(timeline.items.is_empty());
        assert!(timeline.avatars.is_empty());

        let storage = compute_storage_breakdown(&store_root, &cache_root, "store_01").unwrap();
        assert_eq!(storage.total_store_bytes, 0);
        assert_eq!(storage.mirror_cache_bytes, 0);

        assert!(!store_root.join(VISUALS_DIR_NAME).exists());
        assert!(!cache_root.exists());
    }

    #[test]
    fn trial_automatic_images_require_consent_not_inherited_history_settings() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let read = || load_profile_settings(root, true).unwrap();
        assert!(!read().auto_capture_enabled);
        assert!(!visuals_root(root).exists());
        assert!(load_settings(root).unwrap().auto_capture_enabled);
        // A file from a build using the main app's enabled-by-default rule
        // must not silently enable future uploads when the trial is updated.
        update_settings(root, VisualSettingsPatch::default()).unwrap();
        assert!(load_settings(root).unwrap().auto_capture_enabled);
        assert!(!read().auto_capture_enabled);

        let save = |enabled, seconds| {
            let patch = VisualSettingsPatch {
                auto_capture_enabled: enabled,
                debounce_seconds: Some(seconds),
                ..Default::default()
            };
            let changed = update_profile_settings(root, patch, true).unwrap();
            assert_eq!(read(), changed);
            assert_eq!(changed.debounce_seconds, seconds);
            changed.auto_capture_enabled
        };
        assert!(!save(None, 4));
        assert!(save(Some(true), 5));
        assert!(save(None, 6));
        assert!(!save(Some(false), 7));
        assert!(!save(None, 8));
    }

    #[test]
    fn settings_defaults_patch_and_validation() {
        let tmp = tempfile::tempdir().unwrap();
        let store_root = tmp.path().join("store");
        fs::create_dir_all(&store_root).unwrap();

        let def = load_settings(&store_root).unwrap();
        assert!(def.auto_capture_enabled);
        assert_eq!(def.debounce_seconds, 3);
        assert_eq!(def.working_backup_limit, 100);
        let legacy: VisualSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(legacy.working_backup_limit, 100);
        for limit in [0, 1000, 1001] {
            let patch =
                serde_json::from_value(serde_json::json!({"workingBackupLimit": limit})).unwrap();
            let result = update_settings(&store_root, patch);
            assert_eq!(result.is_ok(), limit <= 1000);
            assert_eq!(
                load_settings(&store_root).unwrap().working_backup_limit,
                limit.min(1000)
            );
        }
        assert_eq!(def.min_interval_seconds, 30);
        assert_eq!(def.eval_mode, VisualEvalMode::SavedAssets);
        assert_eq!(def.warn_bytes, 500 * 1024 * 1024);
        assert_eq!(def.limit_bytes, 1024 * 1024 * 1024);
        assert_eq!(def.max_freeze_ms, 500);

        let updated = update_settings(
            &store_root,
            VisualSettingsPatch {
                auto_capture_enabled: Some(false),
                capture_inactive_avatars: Some(true),
                working_backup_limit: Some(30),
                debounce_seconds: Some(5),
                min_interval_seconds: Some(60),
                eval_mode: Some(VisualEvalMode::PostBuild),
                warn_bytes: Some(256 * 1024 * 1024),
                limit_bytes: Some(512 * 1024 * 1024),
                max_freeze_ms: Some(300),
            },
        )
        .unwrap();
        assert!(!updated.auto_capture_enabled);
        assert!(updated.capture_inactive_avatars);
        assert_eq!(updated.debounce_seconds, 5);
        assert_eq!(updated.eval_mode, VisualEvalMode::PostBuild);
        assert_eq!(load_settings(&store_root).unwrap(), updated);

        // NdmfPreview は未実装のため拒否される
        let ndmf_err = update_settings(
            &store_root,
            VisualSettingsPatch {
                eval_mode: Some(VisualEvalMode::NdmfPreview),
                ..Default::default()
            },
        );
        assert!(ndmf_err.is_err());
        assert_eq!(
            load_settings(&store_root).unwrap().eval_mode,
            VisualEvalMode::PostBuild
        );

        // limit < warn は拒否
        let err = update_settings(
            &store_root,
            VisualSettingsPatch {
                warn_bytes: Some(1000),
                limit_bytes: Some(500),
                ..Default::default()
            },
        );
        assert!(err.is_err());
    }

    #[test]
    fn strict_id_and_sha256_path_traversal_rejected() {
        let tmp = tempfile::tempdir().unwrap();
        let store_root = tmp.path().join("store");
        let cache_root = tmp.path().join("cache");
        fs::create_dir_all(&store_root).unwrap();
        let dummy = tmp.path().join("blob.webp");
        fs::write(&dummy, b"abc").unwrap();

        let valid_sha = "a".repeat(64);
        assert!(
            ensure_display_cache(&cache_root, "../escape", &dummy, &valid_sha, "webp").is_err()
        );
        assert!(
            ensure_display_cache(&cache_root, "store/sub", &dummy, &valid_sha, "webp").is_err()
        );
        assert!(
            ensure_display_cache(&cache_root, "store\\sub", &dummy, &valid_sha, "webp").is_err()
        );
        assert!(ensure_display_cache(&cache_root, "store_1", &dummy, "../abcd", "webp").is_err());
        assert!(
            ensure_display_cache(&cache_root, "store_1", &dummy, &"A".repeat(64), "webp").is_err()
        );
        assert!(ensure_display_cache(&cache_root, "store_1", &dummy, &valid_sha, "exe").is_err());

        assert!(set_visual_star(&store_root, "../secret", true, None).is_err());
        assert!(update_avatar(&store_root, "bad/id", Some("x".into()), None, None, None).is_err());
        assert!(
            compare_visuals(
                &store_root,
                &cache_root,
                "store_1",
                "../a",
                "vis_1",
                &[],
                &[]
            )
            .is_err()
        );
    }

    #[test]
    fn auto_capture_dedup_thumb_and_framing_anchor_lifecycle() {
        let tmp = tempfile::tempdir().unwrap();
        let store_root = tmp.path().join("store");
        let cache_root = tmp.path().join("cache");
        fs::create_dir_all(&store_root).unwrap();

        let full_png = make_png(600, 900, [40, 80, 160, 255]);
        let face_webp = make_webp(512, 512, [180, 120, 100, 255]);

        // JPEG は自動撮影で拒否される
        let jpeg_input = sample_auto_input(
            "avatar_1",
            BindingBasis::VisualOnly,
            None,
            None,
            "2026-12-22T10:00:00Z",
            Some(make_jpeg_with_exif(100, 100)),
            None,
            None,
        );
        assert!(record_auto_capture(&store_root, &cache_root, "store_1", jpeg_input).is_err());

        // 6 MiB 超過は拒否される
        let huge_input = sample_auto_input(
            "avatar_1",
            BindingBasis::VisualOnly,
            None,
            None,
            "2026-12-22T10:00:00Z",
            Some(vec![0u8; MAX_AUTO_CAPTURE_IMAGE_BYTES + 1]),
            None,
            None,
        );
        assert!(record_auto_capture(&store_root, &cache_root, "store_1", huge_input).is_err());

        // 1 回目: 初回基準構図を固定（framing_revision = 1）
        let rec1 = record_auto_capture(
            &store_root,
            &cache_root,
            "store_1",
            sample_auto_input(
                "avatar_1",
                BindingBasis::ExactCapture,
                Some("p1"),
                Some("c1"),
                "2026-12-22T10:00:00Z",
                Some(full_png.clone()),
                Some(face_webp.clone()),
                Some(sample_anchor(2.5)),
            ),
        )
        .unwrap();
        assert_eq!(rec1.framing_revision, Some(1));
        assert_eq!(rec1.full_body.as_ref().unwrap().ext, "webp");
        assert_eq!(rec1.full_body.as_ref().unwrap().width, 600);
        assert_eq!(rec1.full_body.as_ref().unwrap().height, 900);
        assert_eq!(rec1.full_body.as_ref().unwrap().thumb_height, Some(384));
        assert_eq!(rec1.full_body.as_ref().unwrap().thumb_width, Some(256));
        assert_eq!(rec1.face_closeup.as_ref().unwrap().thumb_width, Some(384));

        // 2 回目: 同一画像で SHA-256 重複排除、さらに別アンカーが来ても初回固定を維持（V02）
        let rec2 = record_auto_capture(
            &store_root,
            &cache_root,
            "store_1",
            sample_auto_input(
                "avatar_1",
                BindingBasis::VerifiedUnchanged,
                Some("p2"),
                Some("c1"),
                "2026-12-22T10:05:00Z",
                Some(full_png.clone()),
                Some(face_webp.clone()),
                Some(sample_anchor(9.9)),
            ),
        )
        .unwrap();
        assert_eq!(
            rec1.full_body.as_ref().unwrap().sha256,
            rec2.full_body.as_ref().unwrap().sha256
        );
        assert_eq!(rec2.framing_revision, Some(1));
        let avatars = load_avatars(&store_root).unwrap();
        assert_eq!(avatars.len(), 1);
        assert_eq!(
            avatars[0]
                .framing_anchor
                .as_ref()
                .unwrap()
                .full_body
                .distance,
            2.5
        );
        assert!(!avatars[0].framing_reset_requested);

        // 表示名変更・表紙設定・基準構図再調整要求
        let updated_av = update_avatar(
            &store_root,
            "avatar_1",
            Some("My Custom Avatar".into()),
            Some(rec1.visual_id.clone()),
            Some(true),
            None,
        )
        .unwrap();
        assert_eq!(updated_av.display_name, "My Custom Avatar");
        assert_eq!(
            updated_av.cover_visual_id.as_deref(),
            Some(rec1.visual_id.as_str())
        );
        assert!(updated_av.framing_reset_requested);

        // 3 回目: 再調整要求が立っているのでアンカー更新＆framing_revision = 2＆フラグ解除、表示名は保持
        let rec3 = record_auto_capture(
            &store_root,
            &cache_root,
            "store_1",
            sample_auto_input(
                "avatar_1",
                BindingBasis::ExactCapture,
                Some("p3"),
                Some("c3"),
                "2026-12-22T10:10:00Z",
                Some(make_png(600, 900, [200, 50, 50, 255])),
                None,
                Some(sample_anchor(3.8)),
            ),
        )
        .unwrap();
        assert_eq!(rec3.framing_revision, Some(2));
        let avatars = load_avatars(&store_root).unwrap();
        assert_eq!(avatars[0].display_name, "My Custom Avatar");
        assert_eq!(avatars[0].framing_revision, 2);
        assert!(!avatars[0].framing_reset_requested);
        assert_eq!(
            avatars[0]
                .framing_anchor
                .as_ref()
                .unwrap()
                .full_body
                .distance,
            3.8
        );
    }

    #[test]
    fn manual_photo_strips_exif_applies_orientation_and_caps_2048px() {
        let tmp = tempfile::tempdir().unwrap();
        let store_root = tmp.path().join("store");
        let cache_root = tmp.path().join("cache");
        fs::create_dir_all(&store_root).unwrap();

        // 元画像は 2100x1050 + EXIF Orientation 6 (90°CW) → 適用後は 1050x2100 → 長辺 2048 制限で 1024x2048
        let jpeg_bytes = make_jpeg_with_exif(2100, 1050);
        assert!(
            jpeg_bytes
                .windows(b"SECRET_GPS_TOKYO".len())
                .any(|w| w == b"SECRET_GPS_TOKYO")
        );

        let rec1 = attach_manual_photo(
            &store_root,
            &cache_root,
            "store_1",
            ManualPhotoInput {
                avatar_id: "avatar_1".into(),
                display_name: Some("Manuka".into()),
                point_id: Some("p1".into()),
                content_id: Some("c1".into()),
                image_bytes: jpeg_bytes.clone(),
                taken_at: Some("2026-12-22T11:00:00Z".into()),
                note: Some("VRChat photo".into()),
                starred: true,
            },
        )
        .unwrap();

        assert_eq!(rec1.kind, VisualKind::ManualPhoto);
        assert_eq!(rec1.binding_basis, BindingBasis::ManualAttachment);
        assert!(rec1.starred);
        assert_eq!(rec1.note.as_deref(), Some("VRChat photo"));
        let img_ref = rec1.manual_image.as_ref().unwrap();
        assert_eq!(img_ref.width, 1024);
        assert_eq!(img_ref.height, 2048);
        assert_eq!(img_ref.thumb_height, Some(384));
        assert_eq!(img_ref.thumb_width, Some(192));

        let stored_blob =
            fs::read(blob_path_for(&store_root, &img_ref.sha256, &img_ref.ext).unwrap()).unwrap();
        assert!(
            !stored_blob
                .windows(b"SECRET_GPS_TOKYO".len())
                .any(|w| w == b"SECRET_GPS_TOKYO"),
            "EXIF metadata must be completely stripped"
        );
        assert!(
            !stored_blob.windows(4).any(|w| w == b"Exif"),
            "Exif header must not survive re-encoding"
        );
        let decoded = image::load_from_memory(&stored_blob).unwrap();
        assert_eq!(decoded.dimensions(), (1024, 2048));

        // 同一写真の再添付は SHA-256 重複排除される
        let rec2 = attach_manual_photo(
            &store_root,
            &cache_root,
            "store_1",
            ManualPhotoInput {
                avatar_id: "avatar_1".into(),
                display_name: None,
                point_id: None,
                content_id: None,
                image_bytes: jpeg_bytes,
                taken_at: None,
                note: None,
                starred: false,
            },
        )
        .unwrap();
        assert_eq!(
            rec1.manual_image.as_ref().unwrap().sha256,
            rec2.manual_image.as_ref().unwrap().sha256
        );
    }

    #[test]
    fn star_and_note_update_without_touching_binding() {
        let tmp = tempfile::tempdir().unwrap();
        let store_root = tmp.path().join("store");
        let cache_root = tmp.path().join("cache");
        fs::create_dir_all(&store_root).unwrap();

        let rec = record_auto_capture(
            &store_root,
            &cache_root,
            "store_1",
            sample_auto_input(
                "avatar_1",
                BindingBasis::ExactCapture,
                Some("p1"),
                Some("c1"),
                "2026-12-22T10:00:00Z",
                Some(make_png(200, 300, [10, 20, 30, 255])),
                None,
                None,
            ),
        )
        .unwrap();
        assert!(!rec.starred);
        assert_eq!(rec.note, None);

        let starred =
            set_visual_star(&store_root, &rec.visual_id, true, Some("青い瞳".into())).unwrap();
        assert!(starred.starred);
        assert_eq!(starred.note.as_deref(), Some("青い瞳"));
        assert_eq!(starred.binding_basis, BindingBasis::ExactCapture);
        assert_eq!(starred.point_id.as_deref(), Some("p1"));

        // note_override = None はメモを保持
        let kept = set_visual_star(&store_root, &rec.visual_id, false, None).unwrap();
        assert!(!kept.starred);
        assert_eq!(kept.note.as_deref(), Some("青い瞳"));

        // Some("") でメモをクリア
        let cleared =
            set_visual_star(&store_root, &rec.visual_id, true, Some("  ".into())).unwrap();
        assert!(cleared.starred);
        assert_eq!(cleared.note, None);
    }

    #[test]
    fn reconcile_restore_state_covers_all_cases_and_integrity() {
        let live_points = vec![
            CatalogPointInfo {
                point_id: "p_saved".into(),
                captured_at: "2026-12-22T10:00:00Z".into(),
                content_id: "c_saved".into(),
                reason: "manual".into(),
                protected: true,
                status: "complete".into(),
            },
            CatalogPointInfo {
                point_id: "p_work".into(),
                captured_at: "2026-12-22T10:00:00Z".into(),
                content_id: "c_work".into(),
                reason: "working_backup".into(),
                protected: false,
                status: "complete".into(),
            },
            CatalogPointInfo {
                point_id: "p_missing".into(),
                captured_at: "2026-12-22T10:00:00Z".into(),
                content_id: "c_missing".into(),
                reason: "manual".into(),
                protected: false,
                status: "missing".into(),
            },
        ];
        let dead_points = vec![
            CatalogDeadInfo {
                point_id: "p_expired".into(),
                content_id: "c_expired".into(),
                expired: true,
            },
            CatalogDeadInfo {
                point_id: "p_deleted".into(),
                content_id: "c_deleted".into(),
                expired: false,
            },
        ];
        let (live_map, dead_map) = build_catalog_maps(&live_points, &dead_points);

        let make_rec = |kind: VisualKind,
                        basis: BindingBasis,
                        pid: Option<&str>,
                        cid: Option<&str>| VisualRecord {
            visual_id: "vis_test".into(),
            avatar_id: "av_1".into(),
            kind,
            binding_basis: basis,
            point_id: pid.map(str::to_string),
            content_id: cid.map(str::to_string),
            op_id: None,
            captured_at: "2026-12-22T10:00:00Z".into(),
            full_body: None,
            face_closeup: None,
            manual_image: None,
            capture_spec_version: None,
            framing_revision: None,
            overflow_detected: false,
            eval_mode: None,
            capture_duration_ms: None,
            unity_version: None,
            color_space: None,
            render_pipeline: None,
            background_preset: None,
            lighting_preset: None,
            pose_preset: None,
            plugin_versions: BTreeMap::new(),
            material_snapshot_sha256: None,
            material_snapshot: None,
            starred: false,
            note: None,
        };

        assert_eq!(
            reconcile_restore_state(
                &make_rec(
                    VisualKind::AutoCapture,
                    BindingBasis::ExactCapture,
                    Some("p_saved"),
                    Some("c_saved"),
                ),
                &live_map,
                &dead_map
            ),
            VisualRestoreState::Restorable
        );
        assert_eq!(
            reconcile_restore_state(
                &make_rec(
                    VisualKind::AutoCapture,
                    BindingBasis::VerifiedUnchanged,
                    Some("p_work"),
                    Some("c_work"),
                ),
                &live_map,
                &dead_map
            ),
            VisualRestoreState::WorkingBackup
        );
        assert_eq!(
            reconcile_restore_state(
                &make_rec(
                    VisualKind::ManualPhoto,
                    BindingBasis::ManualAttachment,
                    Some("p_saved"),
                    Some("c_saved"),
                ),
                &live_map,
                &dead_map
            ),
            VisualRestoreState::ManualAttachedLive
        );
        assert_eq!(
            reconcile_restore_state(
                &make_rec(
                    VisualKind::ManualPhoto,
                    BindingBasis::ManualAttachment,
                    None,
                    None
                ),
                &live_map,
                &dead_map
            ),
            VisualRestoreState::ManualOnly
        );
        assert_eq!(
            reconcile_restore_state(
                &make_rec(
                    VisualKind::AutoCapture,
                    BindingBasis::VisualOnly,
                    None,
                    None
                ),
                &live_map,
                &dead_map
            ),
            VisualRestoreState::VisualOnly
        );
        assert_eq!(
            reconcile_restore_state(
                &make_rec(
                    VisualKind::AutoCapture,
                    BindingBasis::ExactCapture,
                    Some("p_expired"),
                    Some("c_expired"),
                ),
                &live_map,
                &dead_map
            ),
            VisualRestoreState::ExpiredBackup
        );
        assert_eq!(
            reconcile_restore_state(
                &make_rec(
                    VisualKind::AutoCapture,
                    BindingBasis::ExactCapture,
                    Some("p_deleted"),
                    Some("c_deleted"),
                ),
                &live_map,
                &dead_map
            ),
            VisualRestoreState::DeletedPoint
        );
        // status == "missing" は復元可能にしてはならない
        assert_eq!(
            reconcile_restore_state(
                &make_rec(
                    VisualKind::AutoCapture,
                    BindingBasis::ExactCapture,
                    Some("p_missing"),
                    Some("c_missing"),
                ),
                &live_map,
                &dead_map
            ),
            VisualRestoreState::MissingOrMismatch
        );
        // content_id 不一致は復元可能にしてはならない
        assert_eq!(
            reconcile_restore_state(
                &make_rec(
                    VisualKind::AutoCapture,
                    BindingBasis::ExactCapture,
                    Some("p_saved"),
                    Some("c_WRONG"),
                ),
                &live_map,
                &dead_map
            ),
            VisualRestoreState::MissingOrMismatch
        );
        // 未知 point_id は MissingOrMismatch
        assert_eq!(
            reconcile_restore_state(
                &make_rec(
                    VisualKind::AutoCapture,
                    BindingBasis::ExactCapture,
                    Some("p_unknown"),
                    Some("c_unknown"),
                ),
                &live_map,
                &dead_map
            ),
            VisualRestoreState::MissingOrMismatch
        );
        // ManualPhoto に ExactCapture が付いていても自動撮影復元可能にはしない
        assert_eq!(
            reconcile_restore_state(
                &make_rec(
                    VisualKind::ManualPhoto,
                    BindingBasis::ExactCapture,
                    Some("p_saved"),
                    Some("c_saved"),
                ),
                &live_map,
                &dead_map
            ),
            VisualRestoreState::MissingOrMismatch
        );
    }

    #[test]
    fn timeline_collapses_consecutive_identical_looks_and_resolves_nearest_points() {
        let tmp = tempfile::tempdir().unwrap();
        let store_root = tmp.path().join("store");
        let cache_root = tmp.path().join("cache");
        fs::create_dir_all(&store_root).unwrap();

        let look_a = make_png(300, 450, [20, 100, 200, 255]);
        let look_b = make_png(300, 450, [200, 40, 40, 255]);

        let r1 = record_auto_capture(
            &store_root,
            &cache_root,
            "store_1",
            sample_auto_input(
                "av_1",
                BindingBasis::ExactCapture,
                Some("p1"),
                Some("c1"),
                "2026-12-22T10:00:00Z",
                Some(look_a.clone()),
                None,
                Some(sample_anchor(2.5)),
            ),
        )
        .unwrap();

        let r2 = record_auto_capture(
            &store_root,
            &cache_root,
            "store_1",
            sample_auto_input(
                "av_1",
                BindingBasis::VisualOnly,
                None,
                None,
                "2026-12-22T10:05:00Z",
                Some(look_a.clone()),
                None,
                None,
            ),
        )
        .unwrap();

        let r3 = record_auto_capture(
            &store_root,
            &cache_root,
            "store_1",
            sample_auto_input(
                "av_1",
                BindingBasis::VerifiedUnchanged,
                Some("p3"),
                Some("c3"),
                "2026-12-22T10:10:00Z",
                Some(look_a.clone()),
                None,
                None,
            ),
        )
        .unwrap();

        let r4 = record_auto_capture(
            &store_root,
            &cache_root,
            "store_1",
            sample_auto_input(
                "av_1",
                BindingBasis::ExactCapture,
                Some("p4"),
                Some("c4"),
                "2026-12-22T10:20:00Z",
                Some(look_b),
                None,
                None,
            ),
        )
        .unwrap();

        let r5 = attach_manual_photo(
            &store_root,
            &cache_root,
            "store_1",
            ManualPhotoInput {
                avatar_id: "av_1".into(),
                display_name: None,
                point_id: None,
                content_id: None,
                image_bytes: look_a,
                taken_at: Some("2026-12-22T10:25:00Z".into()),
                note: Some("Album cover".into()),
                starred: true,
            },
        )
        .unwrap();

        let mut live = vec![
            CatalogPointInfo {
                point_id: "p1".into(),
                captured_at: "2026-12-22T10:00:00Z".into(),
                content_id: "c1".into(),
                reason: "manual".into(),
                protected: true,
                status: "complete".into(),
            },
            CatalogPointInfo {
                point_id: "p3".into(),
                captured_at: "2026-12-22T10:10:00Z".into(),
                content_id: "c3".into(),
                reason: "working_backup".into(),
                protected: false,
                status: "complete".into(),
            },
            CatalogPointInfo {
                point_id: "p4".into(),
                captured_at: "2026-12-22T10:20:00Z".into(),
                content_id: "c4".into(),
                reason: "manual".into(),
                protected: false,
                status: "complete".into(),
            },
        ];

        let reply = list_visual_timeline(
            &store_root,
            &cache_root,
            "store_1",
            &live,
            &[],
            Some("av_1"),
            None,
        )
        .unwrap();
        assert_eq!(reply.total_records, 5);
        assert_eq!(reply.items.len(), 5);

        // 表示順は新しい順: r5, r4, r3, r2, r1
        assert_eq!(reply.items[0].record.visual_id, r5.visual_id);
        assert_eq!(reply.items[0].restore_state, VisualRestoreState::ManualOnly);
        assert_eq!(reply.items[0].point_status, None);
        assert_eq!(reply.items[0].same_look_group_id, None);
        assert_eq!(reply.items[0].same_look_count, 1);
        assert_eq!(reply.items[0].nearest_prev_point_id.as_deref(), Some("p4"));
        // タイムライン一覧ではサムネイルのみキャッシュし、原寸はオンデマンド生成（未キャッシュなら None）
        assert!(reply.items[0].manual_path.is_none());
        assert!(reply.items[0].manual_thumb_path.is_some());

        // ensure_visual_full_cache で原寸をオンデマンド生成すると以後は取得可能になる
        let full_paths =
            ensure_visual_full_cache(&store_root, &cache_root, "store_1", &r5.visual_id).unwrap();
        assert!(full_paths.manual_path.is_some());

        assert_eq!(reply.items[1].record.visual_id, r4.visual_id);
        assert_eq!(reply.items[1].point_status.as_deref(), Some("verified"));
        assert_eq!(reply.items[1].same_look_group_id, None);
        assert_eq!(reply.items[1].same_look_count, 1);

        // r3, r2, r1 は連続する同一見た目（count = 3）
        let expected_group = format!("look_{}", r3.visual_id);
        assert_eq!(reply.items[2].record.visual_id, r3.visual_id);
        assert_eq!(
            reply.items[2].restore_state,
            VisualRestoreState::WorkingBackup
        );
        assert_eq!(
            reply.items[2].same_look_group_id.as_deref(),
            Some(expected_group.as_str())
        );
        assert_eq!(reply.items[2].same_look_count, 3);
        assert!(reply.items[2].same_look_is_head);

        assert_eq!(reply.items[3].record.visual_id, r2.visual_id);
        assert_eq!(reply.items[3].restore_state, VisualRestoreState::VisualOnly);
        assert_eq!(
            reply.items[3].same_look_group_id.as_deref(),
            Some(expected_group.as_str())
        );
        assert_eq!(reply.items[3].same_look_count, 3);
        assert!(!reply.items[3].same_look_is_head);
        assert_eq!(reply.items[3].nearest_prev_point_id.as_deref(), Some("p1"));
        assert_eq!(reply.items[3].nearest_next_point_id.as_deref(), Some("p3"));

        assert_eq!(reply.items[4].record.visual_id, r1.visual_id);
        assert!(reply.items[4].protected);
        assert_eq!(
            reply.items[4].same_look_group_id.as_deref(),
            Some(expected_group.as_str())
        );
        assert_eq!(reply.items[4].same_look_count, 3);
        assert!(!reply.items[4].same_look_is_head);

        // フィルタ（starred_only）でも近傍復元点候補が保持される
        let starred_only = list_visual_timeline(
            &store_root,
            &cache_root,
            "store_1",
            &live,
            &[],
            None,
            Some(VisualTimelineFilter {
                starred_only: true,
                ..Default::default()
            }),
        )
        .unwrap();
        assert_eq!(starred_only.items.len(), 1);
        assert_eq!(starred_only.items[0].record.visual_id, r5.visual_id);
        assert_eq!(
            starred_only.items[0].nearest_prev_point_id.as_deref(),
            Some("p4")
        );

        // A closer point with no photo must win even when supplied out of order.
        // The missing point and the photo's own point must never be suggested.
        for (id, time, status) in [
            ("after", "10:05:00.100Z", "verified"),
            ("missing", "10:04:59.990Z", "missing"),
            ("before", "10:04:59Z", "unverified"),
        ] {
            live.push(CatalogPointInfo {
                point_id: id.into(),
                captured_at: format!("2026-12-22T{time}"),
                status: status.into(),
                ..live[0].clone()
            });
        }
        let reply = list_visual_timeline(
            &store_root,
            &cache_root,
            "store_1",
            &live,
            &[],
            Some("av_1"),
            None,
        )
        .unwrap();
        let photo = &reply.items[3];
        assert_eq!(photo.record.visual_id, r2.visual_id);
        assert_eq!(photo.nearest_prev_point_id.as_deref(), Some("before"));
        assert_eq!(photo.nearest_next_point_id.as_deref(), Some("after"));
        assert_eq!(reply.items[4].nearest_prev_point_id, None);
        assert_eq!(
            reply.items[4].nearest_next_point_id.as_deref(),
            Some("before")
        );
    }

    #[test]
    fn compare_visuals_reports_warnings_and_material_snapshots() {
        let tmp = tempfile::tempdir().unwrap();
        let store_root = tmp.path().join("store");
        let cache_root = tmp.path().join("cache");
        fs::create_dir_all(&store_root).unwrap();

        let left = record_auto_capture(
            &store_root,
            &cache_root,
            "store_1",
            sample_auto_input(
                "av_1",
                BindingBasis::ExactCapture,
                Some("p1"),
                Some("c1"),
                "2026-12-22T10:00:00Z",
                Some(make_png(200, 300, [10, 20, 30, 255])),
                Some(make_png(200, 200, [30, 40, 50, 255])),
                Some(sample_anchor(2.5)),
            ),
        )
        .unwrap();

        update_avatar(&store_root, "av_1", None, None, Some(true), None).unwrap();

        let mut right_req = sample_auto_input(
            "av_1",
            BindingBasis::ExactCapture,
            Some("p2"),
            Some("c2"),
            "2026-12-22T11:00:00Z",
            Some(make_png(200, 300, [90, 20, 30, 255])),
            None,
            Some(sample_anchor(3.1)),
        );
        right_req.eval_mode = Some(VisualEvalMode::PostBuild);
        right_req.capture_spec_version = Some(2);
        right_req.unity_version = Some("2022.3.50f1".into());
        right_req.overflow_detected = true;
        right_req.material_snapshot =
            Some(json!({ "materials": [{ "name": "Hair", "color": "#ff3366" }] }));

        let right = record_auto_capture(&store_root, &cache_root, "store_1", right_req).unwrap();

        let cmp = compare_visuals(
            &store_root,
            &cache_root,
            "store_1",
            &left.visual_id,
            &right.visual_id,
            &[],
            &[],
        )
        .unwrap();

        assert!(!cmp.warnings.avatar_mismatch);
        assert!(!cmp.warnings.manual_photo_involved);
        assert!(cmp.warnings.framing_revision_mismatch);
        assert!(cmp.warnings.eval_mode_mismatch);
        assert!(cmp.warnings.capture_spec_mismatch);
        assert!(cmp.warnings.unity_version_mismatch);
        assert!(cmp.warnings.overflow_detected);
        assert!(
            cmp.warnings
                .missing_side_reasons
                .iter()
                .any(|s| s.contains("right: face_closeup"))
        );
        assert!(cmp.left.full_body_path.is_some());
        assert!(cmp.left.face_path.is_some());
        assert!(cmp.right.full_body_path.is_some());
        assert!(cmp.right.face_path.is_none());
        assert_eq!(
            cmp.left_material_snapshot.as_ref().unwrap()["materials"][0]["color"],
            "#3366ff"
        );
        assert_eq!(
            cmp.right_material_snapshot.as_ref().unwrap()["materials"][0]["color"],
            "#ff3366"
        );
    }

    #[test]
    fn storage_breakdown_four_way_and_cache_clear_regenerates() {
        let tmp = tempfile::tempdir().unwrap();
        let store_root = tmp.path().join("store");
        let cache_root = tmp.path().join("cache");
        fs::create_dir_all(&store_root).unwrap();

        record_auto_capture(
            &store_root,
            &cache_root,
            "store_1",
            sample_auto_input(
                "av_1",
                BindingBasis::VisualOnly,
                None,
                None,
                "2026-12-22T10:00:00Z",
                Some(make_png(500, 750, [10, 60, 120, 255])),
                Some(make_png(500, 500, [80, 90, 100, 255])),
                Some(sample_anchor(2.5)),
            ),
        )
        .unwrap();

        attach_manual_photo(
            &store_root,
            &cache_root,
            "store_1",
            ManualPhotoInput {
                avatar_id: "av_1".into(),
                display_name: None,
                point_id: None,
                content_id: None,
                image_bytes: make_png(600, 400, [200, 150, 30, 255]),
                taken_at: Some("2026-12-22T10:30:00Z".into()),
                note: None,
                starred: false,
            },
        )
        .unwrap();

        let b1 = compute_storage_breakdown(&store_root, &cache_root, "store_1").unwrap();
        assert!(b1.auto_capture_bytes > 0);
        assert!(b1.manual_photo_bytes > 0);
        assert!(b1.thumb_cache_bytes > 0);
        assert!(b1.mirror_cache_bytes > 0);
        assert!(!b1.over_warn);
        assert!(!b1.over_limit);

        // しきい値を下げて警告・上限判定を検証
        update_settings(
            &store_root,
            VisualSettingsPatch {
                warn_bytes: Some(100),
                limit_bytes: Some(200),
                ..Default::default()
            },
        )
        .unwrap();
        let b2 = compute_storage_breakdown(&store_root, &cache_root, "store_1").unwrap();
        assert!(b2.over_warn);
        assert!(b2.over_limit);

        // キャッシュクリアは thumbs と mirror のみ削除し、本体 blobs は保持する
        let cleared = clear_visual_caches(&store_root, &cache_root, "store_1").unwrap();
        assert!(cleared.removed_thumb_bytes > 0);
        assert!(cleared.removed_mirror_bytes > 0);
        assert!(cleared.removed_files > 0);

        let b3 = compute_storage_breakdown(&store_root, &cache_root, "store_1").unwrap();
        assert_eq!(b3.auto_capture_bytes, b1.auto_capture_bytes);
        assert_eq!(b3.manual_photo_bytes, b1.manual_photo_bytes);
        assert_eq!(b3.thumb_cache_bytes, 0);
        assert_eq!(b3.mirror_cache_bytes, 0);

        // compute_storage_breakdown は厳密に読み取り専用でキャッシュを再生成しない
        let b3_again = compute_storage_breakdown(&store_root, &cache_root, "store_1").unwrap();
        assert_eq!(b3_again.thumb_cache_bytes, 0);
        assert_eq!(b3_again.mirror_cache_bytes, 0);

        // タイムライン再取得でサムネイルのみが自動再生成され、原寸 blob はミラーされない
        let timeline =
            list_visual_timeline(&store_root, &cache_root, "store_1", &[], &[], None, None)
                .unwrap();
        assert_eq!(timeline.items.len(), 2);
        assert!(timeline.items.iter().all(|it| {
            (it.full_body_thumb_path.is_some() || it.manual_thumb_path.is_some())
                && it.full_body_path.is_none()
                && it.face_path.is_none()
                && it.manual_path.is_none()
        }));

        let b4 = compute_storage_breakdown(&store_root, &cache_root, "store_1").unwrap();
        assert!(b4.thumb_cache_bytes > 0);
        assert!(b4.mirror_cache_bytes > 0);
        assert_eq!(b4.mirror_cache_bytes, b4.thumb_cache_bytes);

        // ensure_visual_full_cache で原寸をオンデマンドミラーすると mirror_cache_bytes が増える
        let auto_id = timeline
            .items
            .iter()
            .find(|it| it.record.kind == VisualKind::AutoCapture)
            .unwrap()
            .record
            .visual_id
            .clone();
        let full = ensure_visual_full_cache(&store_root, &cache_root, "store_1", &auto_id).unwrap();
        assert!(full.full_body_path.is_some());
        assert!(full.face_path.is_some());
        let b5 = compute_storage_breakdown(&store_root, &cache_root, "store_1").unwrap();
        assert!(b5.mirror_cache_bytes > b4.mirror_cache_bytes);
    }

    #[test]
    fn content_id_mandatory_downgrade_and_point_status_in_timeline() {
        let tmp = tempfile::tempdir().unwrap();
        let store_root = tmp.path().join("store");
        let cache_root = tmp.path().join("cache");
        fs::create_dir_all(&store_root).unwrap();

        let live = vec![
            CatalogPointInfo {
                point_id: "p_unverified".into(),
                captured_at: "2026-12-22T10:00:00Z".into(),
                content_id: "c_unverified".into(),
                reason: "manual".into(),
                protected: false,
                status: "unverified".into(),
            },
            CatalogPointInfo {
                point_id: "p_verified".into(),
                captured_at: "2026-12-22T10:00:00Z".into(),
                content_id: "c_verified".into(),
                reason: "manual".into(),
                protected: true,
                status: "verified".into(),
            },
            CatalogPointInfo {
                point_id: "p_missing".into(),
                captured_at: "2026-12-22T10:00:00Z".into(),
                content_id: "c_missing".into(),
                reason: "manual".into(),
                protected: false,
                status: "missing".into(),
            },
        ];
        let (live_map, dead_map) = build_catalog_maps(&live, &[]);

        // ExactCapture / VerifiedUnchanged で content_id が None または空文字なら MissingOrMismatch（決して復元可能にしない）
        let mut legacy_no_cid = record_auto_capture(
            &store_root,
            &cache_root,
            "store_1",
            sample_auto_input(
                "av_1",
                BindingBasis::ExactCapture,
                Some("p_verified"),
                Some("c_verified"),
                "2026-12-22T10:00:00Z",
                Some(make_png(400, 500, [10, 20, 30, 255])),
                None,
                None,
            ),
        )
        .unwrap();
        legacy_no_cid.content_id = None;
        assert_eq!(
            reconcile_restore_state(&legacy_no_cid, &live_map, &dead_map),
            VisualRestoreState::MissingOrMismatch
        );
        legacy_no_cid.binding_basis = BindingBasis::VerifiedUnchanged;
        legacy_no_cid.content_id = Some("   ".into());
        assert_eq!(
            reconcile_restore_state(&legacy_no_cid, &live_map, &dead_map),
            VisualRestoreState::MissingOrMismatch
        );

        // record_auto_capture で ExactCapture + point_id = Some + content_id = None -> VisualOnly へ自動降格
        let downgraded = record_auto_capture(
            &store_root,
            &cache_root,
            "store_1",
            sample_auto_input(
                "av_1",
                BindingBasis::ExactCapture,
                Some("p_verified"),
                None,
                "2026-12-22T10:01:00Z",
                Some(make_png(400, 500, [20, 30, 40, 255])),
                None,
                None,
            ),
        )
        .unwrap();
        assert_eq!(downgraded.binding_basis, BindingBasis::VisualOnly);
        assert_eq!(downgraded.point_id, None);
        assert_eq!(downgraded.content_id, None);

        // unverified / missing それぞれの point_status が VisualTimelineItem に正しく露出する
        let rec_unv = record_auto_capture(
            &store_root,
            &cache_root,
            "store_1",
            sample_auto_input(
                "av_1",
                BindingBasis::ExactCapture,
                Some("p_unverified"),
                Some("c_unverified"),
                "2026-12-22T10:02:00Z",
                Some(make_png(400, 500, [30, 40, 50, 255])),
                None,
                None,
            ),
        )
        .unwrap();
        let rec_miss = record_auto_capture(
            &store_root,
            &cache_root,
            "store_1",
            sample_auto_input(
                "av_1",
                BindingBasis::ExactCapture,
                Some("p_missing"),
                Some("c_missing"),
                "2026-12-22T10:03:00Z",
                Some(make_png(400, 500, [40, 50, 60, 255])),
                None,
                None,
            ),
        )
        .unwrap();

        let tl = list_visual_timeline(&store_root, &cache_root, "store_1", &live, &[], None, None)
            .unwrap();
        let by_id: HashMap<_, _> = tl
            .items
            .iter()
            .map(|it| (it.record.visual_id.as_str(), it))
            .collect();
        assert_eq!(
            by_id[rec_unv.visual_id.as_str()].point_status.as_deref(),
            Some("unverified")
        );
        assert_eq!(
            by_id[rec_miss.visual_id.as_str()].point_status.as_deref(),
            Some("missing")
        );
        assert_eq!(by_id[downgraded.visual_id.as_str()].point_status, None);
    }

    #[test]
    fn externalized_material_snapshot_and_verified_unchanged_reuse() {
        let tmp = tempfile::tempdir().unwrap();
        let store_root = tmp.path().join("store");
        let cache_root = tmp.path().join("cache");
        fs::create_dir_all(&store_root).unwrap();

        let rec1 = record_auto_capture(
            &store_root,
            &cache_root,
            "store_1",
            sample_auto_input(
                "av_1",
                BindingBasis::ExactCapture,
                Some("p1"),
                Some("c1"),
                "2026-12-22T10:00:00Z",
                Some(make_png(420, 630, [50, 100, 150, 255])),
                Some(make_png(420, 420, [150, 100, 50, 255])),
                Some(sample_anchor(2.5)),
            ),
        )
        .unwrap();

        // records/<id>.json にはインラインスナップショットを入れず sha256 のみ保存される
        assert!(rec1.material_snapshot.is_none());
        let snap_sha = rec1
            .material_snapshot_sha256
            .clone()
            .expect("externalized snapshot sha256");
        assert!(rec1.has_material_snapshot());
        let snap_file = snapshot_path_for(&store_root, &snap_sha).unwrap();
        assert!(snap_file.is_file());

        let raw_record_json =
            fs::read_to_string(record_path(&store_root, &rec1.visual_id).unwrap()).unwrap();
        assert!(!raw_record_json.contains("#3366ff"));
        assert!(raw_record_json.contains(&snap_sha));

        // 別 contentId（c1 -> c2）の誤再利用は必ず拒否される（Round 2 #2）
        assert!(
            bind_unchanged_visual_to_point(
                &store_root,
                "av_1",
                Some(&rec1.visual_id),
                "p_wrong",
                "c2",
                Some("op-wrong".into()),
                Some("2026-12-22T10:04:00Z".into()),
                None,
            )
            .is_err()
        );
        assert!(
            bind_unchanged_visual_to_point(
                &store_root,
                "av_1",
                None,
                "p_wrong2",
                "c2",
                None,
                None,
                None,
            )
            .is_err()
        );

        // 同一 contentId（c1 -> c1）の検証済み記録のみ軽量再利用できる
        let reused = bind_unchanged_visual_to_point(
            &store_root,
            "av_1",
            Some(&rec1.visual_id),
            "p2",
            "c1",
            Some("op-2".into()),
            Some("2026-12-22T10:05:00Z".into()),
            Some("unchanged".into()),
        )
        .unwrap();
        assert_eq!(reused.binding_basis, BindingBasis::VerifiedUnchanged);
        assert_eq!(reused.point_id.as_deref(), Some("p2"));
        assert_eq!(reused.content_id.as_deref(), Some("c1"));
        assert_eq!(reused.full_body, rec1.full_body);
        assert_eq!(reused.face_closeup, rec1.face_closeup);
        assert_eq!(
            reused.material_snapshot_sha256.as_deref(),
            Some(snap_sha.as_str())
        );
        assert!(reused.material_snapshot.is_none());

        // compare_visuals は外部スナップショットを正しく解決する
        let cmp = compare_visuals(
            &store_root,
            &cache_root,
            "store_1",
            &rec1.visual_id,
            &reused.visual_id,
            &[],
            &[],
        )
        .unwrap();
        assert_eq!(
            cmp.left_material_snapshot.as_ref().unwrap()["materials"][0]["color"],
            "#3366ff"
        );
        assert_eq!(
            cmp.right_material_snapshot.as_ref().unwrap()["materials"][0]["color"],
            "#3366ff"
        );

        // レガシーインライン material_snapshot レコードも後方互換で読み込める
        let mut legacy = load_visual_record(&store_root, &reused.visual_id).unwrap();
        legacy.material_snapshot_sha256 = None;
        legacy.material_snapshot = Some(json!({ "legacy": true }));
        assert_eq!(
            load_material_snapshot(&store_root, &legacy).unwrap()["legacy"],
            true
        );

        // storage breakdown は visuals/snapshots/ の容量を metadata_bytes に含める
        let breakdown = compute_storage_breakdown(&store_root, &cache_root, "store_1").unwrap();
        let snap_bytes = fs::metadata(&snap_file).unwrap().len();
        assert!(breakdown.metadata_bytes >= snap_bytes);
    }

    #[test]
    fn recapture_flag_lifecycle_and_manual_photo_ghost_avatar_prevention() {
        let tmp = tempfile::tempdir().unwrap();
        let store_root = tmp.path().join("store");
        let cache_root = tmp.path().join("cache");
        fs::create_dir_all(&store_root).unwrap();

        // 1. アバター 0 件の状態で "" / "default" を渡すと "default" ゴーストではなく "av_album" ("改変アルバム") になる
        let m1 = attach_manual_photo(
            &store_root,
            &cache_root,
            "store_1",
            ManualPhotoInput {
                avatar_id: "default".into(),
                display_name: None,
                point_id: None,
                content_id: None,
                image_bytes: make_png(400, 400, [10, 20, 30, 255]),
                taken_at: None,
                note: None,
                starred: false,
            },
        )
        .unwrap();
        assert_eq!(m1.avatar_id, "av_album");
        let avs = load_avatars(&store_root).unwrap();
        assert_eq!(avs.len(), 1);
        assert_eq!(avs[0].avatar_id, "av_album");
        assert_eq!(avs[0].display_name, "改変アルバム");

        // 2. 実アバターが 1 体存在するストアで "" / "default" を渡すとその実アバターへ自動帰属しゴーストを生まない
        let tmp2 = tempfile::tempdir().unwrap();
        let store2 = tmp2.path().join("store2");
        fs::create_dir_all(&store2).unwrap();

        record_auto_capture(
            &store2,
            &cache_root,
            "store_2",
            sample_auto_input(
                "av_real_1",
                BindingBasis::VisualOnly,
                None,
                None,
                "2026-12-22T10:00:00Z",
                Some(make_png(400, 600, [100, 120, 140, 255])),
                None,
                Some(sample_anchor(2.4)),
            ),
        )
        .unwrap();

        let m2 = attach_manual_photo(
            &store2,
            &cache_root,
            "store_2",
            ManualPhotoInput {
                avatar_id: "".into(),
                display_name: None,
                point_id: None,
                content_id: None,
                image_bytes: make_png(400, 400, [90, 80, 70, 255]),
                taken_at: None,
                note: None,
                starred: true,
            },
        )
        .unwrap();
        assert_eq!(m2.avatar_id, "av_real_1");
        let avs2 = load_avatars(&store2).unwrap();
        assert_eq!(avs2.len(), 1);
        assert_eq!(avs2[0].avatar_id, "av_real_1");

        // 3. 再撮影要求フラグは NdmfPreview を拒否し、通常自動撮影では消えず、手動再撮影応答で初めてクリアされる（Round 2 #8）
        assert!(
            request_avatar_recapture(&store2, "av_real_1", Some(VisualEvalMode::NdmfPreview))
                .is_err()
        );
        let req_av =
            request_avatar_recapture(&store2, "av_real_1", Some(VisualEvalMode::PostBuild))
                .unwrap();
        assert!(req_av.recapture_requested);
        assert_eq!(req_av.recapture_eval_mode, Some(VisualEvalMode::PostBuild));

        // 通常の自動撮影では recapture_requested を誤解除しない
        record_auto_capture(
            &store2,
            &cache_root,
            "store_2",
            sample_auto_input(
                "av_real_1",
                BindingBasis::VisualOnly,
                None,
                None,
                "2026-12-22T10:10:00Z",
                Some(make_png(400, 600, [120, 140, 160, 255])),
                None,
                None,
            ),
        )
        .unwrap();
        let still_pending = load_avatars(&store2).unwrap();
        assert!(still_pending[0].recapture_requested);
        assert_eq!(
            still_pending[0].recapture_eval_mode,
            Some(VisualEvalMode::PostBuild)
        );

        // 手動再撮影（is_manual_recapture: true）完了でクリアされる
        record_auto_capture_with_options(
            &store2,
            &cache_root,
            "store_2",
            sample_auto_input(
                "av_real_1",
                BindingBasis::VisualOnly,
                None,
                None,
                "2026-12-22T10:11:00Z",
                Some(make_png(400, 600, [130, 150, 170, 255])),
                None,
                None,
            ),
            AutoCaptureCommitOptions {
                is_manual_recapture: true,
                ..Default::default()
            },
        )
        .unwrap();
        let after_av = load_avatars(&store2).unwrap();
        assert!(!after_av[0].recapture_requested);
        assert_eq!(after_av[0].recapture_eval_mode, None);

        // 4. タイムスタンプ比較が Unity 小数秒（'.'）と Rust 整数秒（'Z'）で逆転しない
        assert_eq!(
            compare_iso_timestamps("2026-12-23T03:48:01Z", "2026-12-23T03:48:01.923Z"),
            std::cmp::Ordering::Less
        );
        assert_eq!(
            compare_iso_timestamps("2026-12-23T03:48:01.000Z", "2026-12-23T03:48:01Z"),
            std::cmp::Ordering::Equal
        );
    }

    #[test]
    fn rejects_symlinks_and_windows_junctions_in_cache_clear_and_manual_photo() {
        let tmp = tempfile::tempdir().unwrap();
        let store_root = tmp.path().join("store");
        let cache_root = tmp.path().join("cache");
        let outside = tmp.path().join("outside");
        fs::create_dir_all(&store_root).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let sentinel = outside.join("secret.txt");
        fs::write(&sentinel, b"DO_NOT_DELETE").unwrap();

        record_auto_capture(
            &store_root,
            &cache_root,
            "store_1",
            sample_auto_input(
                "av_1",
                BindingBasis::VisualOnly,
                None,
                None,
                "2026-12-22T10:00:00Z",
                Some(make_png(400, 600, [10, 60, 120, 255])),
                None,
                None,
            ),
        )
        .unwrap();

        // 1. キャッシュ配下にシンボリックリンクまたは Windows ジャンクション（mklink /J）を仕込む
        let evil_dir_link = cache_root.join("store_1").join("evil_junction");
        #[cfg(windows)]
        {
            let status = std::process::Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &evil_dir_link.to_string_lossy(),
                    &outside.to_string_lossy(),
                ])
                .status()
                .expect("spawn mklink /J");
            assert!(
                status.success(),
                "mklink /J should succeed without elevation"
            );
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, &evil_dir_link).unwrap();
        }

        assert!(is_link_or_reparse_point(&evil_dir_link).unwrap());
        assert!(clear_visual_caches(&store_root, &cache_root, "store_1").is_err());
        assert!(compute_storage_breakdown(&store_root, &cache_root, "store_1").is_err());
        // 外部ディレクトリのファイルは 1 バイトも消されていないこと
        assert_eq!(fs::read(&sentinel).unwrap(), b"DO_NOT_DELETE");

        // 後始末（ジャンクション/リンクだけ外す）
        let _ = fs::remove_dir(&evil_dir_link).or_else(|_| fs::remove_file(&evil_dir_link));

        // 2. read_manual_photo_file がリパースポイント / ファイルシンボリックリンクを拒否する
        let evil_png_junction = tmp.path().join("evil_photo.png");
        #[cfg(windows)]
        {
            let status = std::process::Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &evil_png_junction.to_string_lossy(),
                    &outside.to_string_lossy(),
                ])
                .status()
                .expect("spawn mklink /J for photo");
            assert!(status.success());
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, &evil_png_junction).unwrap();
        }
        assert!(is_link_or_reparse_point(&evil_png_junction).unwrap());
        assert!(read_manual_photo_file(&evil_png_junction).is_err());
        let _ = fs::remove_dir(&evil_png_junction).or_else(|_| fs::remove_file(&evil_png_junction));

        // ファイルシンボリックリンクが作成できる環境ならそちらも検証する
        let real_png = outside.join("real.png");
        fs::write(&real_png, make_png(64, 64, [255, 0, 0, 255])).unwrap();
        let file_symlink = tmp.path().join("linked_photo.png");
        #[cfg(windows)]
        let symlink_created = std::os::windows::fs::symlink_file(&real_png, &file_symlink).is_ok();
        #[cfg(unix)]
        let symlink_created = std::os::unix::fs::symlink(&real_png, &file_symlink).is_ok();
        if symlink_created {
            assert!(is_link_or_reparse_point(&file_symlink).unwrap());
            assert!(read_manual_photo_file(&file_symlink).is_err());
            let _ = fs::remove_file(&file_symlink);
        }
    }

    #[test]
    fn base64_decoder_handles_padding_whitespace_and_limits() {
        assert_eq!(decode_base64("SGVsbG8=", 16).unwrap(), b"Hello");
        assert_eq!(
            decode_base64("SGVs\nbG8s\r\nIFdvcmxkIQ==", 32).unwrap(),
            b"Hello, World!"
        );
        assert!(decode_base64("SGVsbG8=", 4).is_err());
        assert!(decode_base64("SGVsbG8", 16).is_err());
        assert!(decode_base64("SGVs?G8=", 16).is_err());
    }

    #[test]
    fn serde_camel_case_contract_matches_frontend() {
        let settings_val = serde_json::to_value(VisualSettings::default()).unwrap();
        assert!(settings_val.get("autoCaptureEnabled").is_some());
        assert_eq!(settings_val.get("captureInactiveAvatars").unwrap(), false);
        assert!(settings_val.get("debounceSeconds").is_some());
        assert!(settings_val.get("minIntervalSeconds").is_some());
        assert_eq!(settings_val.get("evalMode").unwrap(), "saved_assets");
        assert!(settings_val.get("warnBytes").is_some());
        assert!(settings_val.get("limitBytes").is_some());
        assert!(settings_val.get("maxFreezeMs").is_some());

        let breakdown_val = serde_json::to_value(VisualStorageBreakdown {
            auto_capture_bytes: 1,
            manual_photo_bytes: 2,
            thumb_cache_bytes: 3,
            mirror_cache_bytes: 4,
            metadata_bytes: 5,
            total_store_bytes: 11,
            warn_bytes: 100,
            limit_bytes: 200,
            over_warn: false,
            over_limit: false,
        })
        .unwrap();
        assert!(breakdown_val.get("autoCaptureBytes").is_some());
        assert!(breakdown_val.get("manualPhotoBytes").is_some());
        assert!(breakdown_val.get("thumbCacheBytes").is_some());
        assert!(breakdown_val.get("mirrorCacheBytes").is_some());
        assert!(breakdown_val.get("overWarn").is_some());
        assert!(breakdown_val.get("overLimit").is_some());
    }

    #[test]
    fn capture_inactive_avatars_setting_and_primary_avatar_exclusivity() {
        let tmp = tempfile::tempdir().unwrap();
        let store_root = tmp.path().join("store");
        let cache_root = tmp.path().join("cache");
        fs::create_dir_all(&store_root).unwrap();

        // 既定では非表示（Inactive）アバターの自動撮影はオフ
        let defaults = load_settings(&store_root).unwrap();
        assert!(!defaults.capture_inactive_avatars);

        // パッチでオン／オフ切替でき永続化される
        let enabled = update_settings(
            &store_root,
            VisualSettingsPatch {
                capture_inactive_avatars: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(enabled.capture_inactive_avatars);
        assert!(load_settings(&store_root).unwrap().capture_inactive_avatars);

        let disabled = update_settings(
            &store_root,
            VisualSettingsPatch {
                capture_inactive_avatars: Some(false),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!disabled.capture_inactive_avatars);

        // 複数アバター登録時の代表固定（排他制御）と last_active_in_scene 永続化
        let png = make_png(128, 192, [40, 60, 120, 255]);
        record_auto_capture(
            &store_root,
            &cache_root,
            "store_1",
            sample_auto_input(
                "av_a",
                BindingBasis::VisualOnly,
                None,
                None,
                "2026-12-22T10:00:00Z",
                Some(png.clone()),
                None,
                None,
            ),
        )
        .unwrap();
        record_auto_capture(
            &store_root,
            &cache_root,
            "store_1",
            sample_auto_input(
                "av_b",
                BindingBasis::VisualOnly,
                None,
                None,
                "2026-12-22T10:05:00Z",
                Some(png),
                None,
                None,
            ),
        )
        .unwrap();

        set_avatar_active_in_scene(&store_root, "av_a", false).unwrap();
        set_avatar_active_in_scene(&store_root, "av_b", true).unwrap();

        let av_a = update_avatar(&store_root, "av_a", None, None, None, Some(true)).unwrap();
        assert!(av_a.is_primary);
        assert_eq!(av_a.last_active_in_scene, Some(false));

        // av_b を代表に切り替え → av_a の代表フラグは自動で外れる
        let av_b = update_avatar(&store_root, "av_b", None, None, None, Some(true)).unwrap();
        assert!(av_b.is_primary);
        assert_eq!(av_b.last_active_in_scene, Some(true));
        let all = load_avatars(&store_root).unwrap();
        assert!(
            !all.iter()
                .find(|a| a.avatar_id == "av_a")
                .unwrap()
                .is_primary
        );
        assert!(
            all.iter()
                .find(|a| a.avatar_id == "av_b")
                .unwrap()
                .is_primary
        );

        // 代表解除
        let av_b_cleared =
            update_avatar(&store_root, "av_b", None, None, None, Some(false)).unwrap();
        assert!(!av_b_cleared.is_primary);
    }
}
