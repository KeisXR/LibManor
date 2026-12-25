import { mediaSrc } from "./media";

export type VisualEvalMode = "saved_assets" | "ndmf_preview" | "post_build" | "unknown";

export type VisualRecordKind = "auto_capture" | "manual_photo";

export type VisualBindingBasis =
  | "exact_capture"
  | "verified_unchanged"
  | "visual_only"
  | "manual_attachment";

export type VisualRestoreState =
  | "restorable"
  | "working_backup"
  | "visual_only"
  | "expired_backup"
  | "deleted_point"
  | "missing_or_mismatch"
  | "manual_only"
  | "manual_attached_live";

export type VisualPointStatus = "unverified" | "verified" | "missing";

export type VisualAngle = "full_body" | "face_closeup" | "both";

export type VisualTimelineFilter =
  | "all"
  | "restorable"
  | "starred_or_protected"
  | "milestones"
  | "manual_photo";

export type VisualAlbumMode = "gallery" | "scrub";

export type VisualAlbumFilter = "all" | "highlights" | "manual_photo";

export interface CameraFramingAnchor {
  fullBodyTarget?: [number, number, number];
  fullBodyDistance?: number;
  fullBodyFov?: number;
  faceTarget?: [number, number, number];
  faceDistance?: number;
  faceFov?: number;
  forward?: [number, number, number];
  height?: number;
}

export interface VisualAvatarSummary {
  avatarId: string;
  displayName: string;
  scenePath?: string | null;
  hierarchyPath?: string | null;
  globalObjectId?: string | null;
  coverVisualId?: string | null;
  coverImagePath?: string | null;
  coverImageDataUrl?: string | null;
  framingRevision: number;
  recordCount: number;
  latestCapturedAt?: string | null;
  hasOverflow?: boolean;
  needsFramingReset?: boolean;
  isPrimary?: boolean;
  lastActiveInScene?: boolean | null;
  framingAnchor?: CameraFramingAnchor | null;
}

export interface VisualTimelineItem {
  visualId: string;
  avatarId: string;
  kind: VisualRecordKind;
  bindingBasis: VisualBindingBasis;
  restoreState: VisualRestoreState;
  pointStatus?: VisualPointStatus | null;
  uncapturedPoint?: boolean;
  capturedAt: string;
  pointId?: string | null;
  opId?: string | null;
  contentId?: string | null;
  generation?: number | null;
  reason?: string | null;
  evalMode: VisualEvalMode;
  protected: boolean;
  starred: boolean;
  note?: string | null;
  label?: string | null;
  fullBodyPath?: string | null;
  fullBodyThumbPath?: string | null;
  fullBodyDataUrl?: string | null;
  fullBodySha256?: string | null;
  faceCloseupPath?: string | null;
  faceCloseupThumbPath?: string | null;
  faceCloseupDataUrl?: string | null;
  faceCloseupSha256?: string | null;
  visualBlobSha256?: string | null;
  sameLookGroupId?: string | null;
  sameLookCount?: number;
  sameLookIsHead?: boolean;
  framingRevision?: number | null;
  overflowDetected?: boolean;
  captureSpecVersion?: number | null;
  captureDurationMs?: number | null;
  posePreset?: string | null;
  lightingPreset?: string | null;
  backgroundPreset?: string | null;
  unityVersion?: string | null;
  colorSpace?: string | null;
  renderPipeline?: string | null;
  ndmfVersion?: string | null;
  modularAvatarVersion?: string | null;
  liltoonVersion?: string | null;
  missingReason?: string | null;
  nearbyBeforePointId?: string | null;
  nearbyAfterPointId?: string | null;
  hasSettingsSnapshot?: boolean;
}

export interface VisualTimelineReply {
  storePath: string;
  storeId?: string | null;
  avatars: VisualAvatarSummary[];
  items: VisualTimelineItem[];
  selectedAvatarId?: string | null;
  settings?: VisualSettings | null;
  storage?: VisualStorageBreakdown | null;
  warnings?: string[];
}

export interface MaterialColorValue {
  r: number;
  g: number;
  b: number;
  a: number;
  cssHex?: string;
  isHdr?: boolean;
}

export interface MaterialColorChange {
  property: string;
  propertyName?: string;
  label?: string | null;
  before?: MaterialColorValue | number[] | string | null;
  after?: MaterialColorValue | number[] | string | null;
}

export interface MaterialNumberChange {
  property: string;
  propertyName?: string;
  label?: string | null;
  before?: number | null;
  after?: number | null;
  isInt?: boolean;
}

export interface MaterialTextureChange {
  property: string;
  propertyName?: string;
  label?: string | null;
  beforeGuid?: string | null;
  afterGuid?: string | null;
  beforePath?: string | null;
  afterPath?: string | null;
  beforeScale?: number[] | null;
  afterScale?: number[] | null;
  beforeOffset?: number[] | null;
  afterOffset?: number[] | null;
  textureChanged?: boolean;
  transformChanged?: boolean;
}

export interface MaterialMeshSlot {
  meshName: string;
  slotIndex: number;
}

export interface MaterialDiffItem {
  materialPath: string;
  materialGuid?: string | null;
  materialName?: string | null;
  displayName?: string | null;
  change: "added" | "removed" | "modified" | string;
  changeKind?: string | null;
  meshSlots?: MaterialMeshSlot[];
  sharedMeshes?: string[];
  shaderBefore?: string | null;
  shaderAfter?: string | null;
  shaderChanged?: boolean;
  shaderVersionBefore?: string | null;
  shaderVersionAfter?: string | null;
  shaderChangeKind?: "reference_changed" | "same_shader_updated" | "unknown" | string | null;
  colorChanges?: MaterialColorChange[];
  floatChanges?: MaterialNumberChange[];
  intChanges?: MaterialNumberChange[];
  numberChanges?: MaterialNumberChange[];
  textureChanges?: MaterialTextureChange[];
  textureSlotChanges?: MaterialTextureChange[];
  parseWarning?: string | null;
  summaryLines?: string[];
}

export interface TextureImportSettingChange {
  field: string;
  key?: string;
  label?: string | null;
  before?: string | number | boolean | null;
  after?: string | number | boolean | null;
}

export interface TextureDiffItem {
  texturePath: string;
  textureGuid?: string | null;
  displayName?: string | null;
  change: "added" | "removed" | "modified" | string;
  changeKind?: string | null;
  contentChanged?: boolean;
  sha256Before?: string | null;
  sha256After?: string | null;
  thumbBeforePath?: string | null;
  thumbBeforeDataUrl?: string | null;
  thumbAfterPath?: string | null;
  thumbAfterDataUrl?: string | null;
  isThumbnailOnly?: boolean;
  originalSizeCompareAvailable?: boolean;
  compareNote?: string | null;
  importSettingChanges?: TextureImportSettingChange[];
  usedByMaterials?: string[];
}

export interface ShaderDiffItem {
  shaderName: string;
  beforeName?: string | null;
  afterName?: string | null;
  beforeGuid?: string | null;
  afterGuid?: string | null;
  beforeVersion?: string | null;
  afterVersion?: string | null;
  changeKind: "reference_changed" | "same_shader_updated" | "added" | "removed" | "unknown" | string;
  affectedMaterials?: string[];
  hasCompoundChanges?: boolean;
}

export interface VisualStructuredDiff {
  materials: MaterialDiffItem[];
  textures: TextureDiffItem[];
  shaders?: ShaderDiffItem[];
  warnings?: string[];
  source?: string | null;
  summaryHighlights?: string[];
  unstructuredChanges?: string[];
  incompleteReason?: string | null;
}

export interface VisualCompareReply {
  storePath: string;
  avatarId: string;
  left: VisualTimelineItem;
  right: VisualTimelineItem;
  leftFullBodyPath?: string | null;
  leftFullBodyDataUrl?: string | null;
  leftFacePath?: string | null;
  leftFaceDataUrl?: string | null;
  rightFullBodyPath?: string | null;
  rightFullBodyDataUrl?: string | null;
  rightFacePath?: string | null;
  rightFaceDataUrl?: string | null;
  warnings: string[];
  missingSideReasons?: string[];
  framingMismatch?: boolean;
  evalModeMismatch?: boolean;
  conditionMismatch?: boolean;
  manualPhotoInvolved?: boolean;
  overflowDetected?: boolean;
  structuredDiff?: VisualStructuredDiff | null;
}

export interface VisualSettings {
  enabled: boolean;
  captureInactiveAvatars?: boolean;
  workingBackupLimit?: number;
  debounceSeconds: number;
  minIntervalSeconds: number;
  evalMode: VisualEvalMode;
  warnBytes: number;
  maxBytes: number;
  maxCaptureDurationMs?: number;
  keepProtectedAndStarred?: boolean;
}

export interface VisualStorageBreakdown {
  historyBodyBytes: number;
  autoCaptureBytes: number;
  manualPhotoBytes: number;
  cacheBytes: number;
  totalVisualBytes: number;
  recordCount?: number;
  autoCaptureCount?: number;
  manualPhotoCount?: number;
  reclaimableVisualOnlyBytes?: number;
  reclaimableVisualOnlyCount?: number;
  overWarnLimit?: boolean;
  overMaxLimit?: boolean;
}

export interface VisualTimelineCluster {
  key: string;
  primary: VisualTimelineItem;
  duplicates: VisualTimelineItem[];
}

export function visualRestoreStateLabel(state: VisualRestoreState): string {
  switch (state) {
    case "restorable":
    case "manual_attached_live":
      return "復元可";
    case "working_backup":
      return "作業中バックアップ";
    case "visual_only":
    case "expired_backup":
    case "deleted_point":
    case "missing_or_mismatch":
    case "manual_only":
      return "復元不可";
  }
}

export function visualRestoreStateDisplayLabel(
  item: Pick<VisualTimelineItem, "restoreState" | "pointStatus">,
): string {
  if (item.pointStatus === "missing" || item.restoreState === "missing_or_mismatch") {
    return "復元不可";
  }
  if (item.restoreState === "restorable" && item.pointStatus === "unverified") {
    return "未検証";
  }
  return visualRestoreStateLabel(item.restoreState);
}

/** 状態ラベルから分離した短い補足説明。不要なときは null。 */
export function visualRestoreStateNote(
  item: Pick<VisualTimelineItem, "restoreState" | "pointStatus">,
): string | null {
  if (item.pointStatus === "missing" || item.restoreState === "missing_or_mismatch") {
    return "原本の破損または不足のため復元できません";
  }
  if (item.restoreState === "restorable" && item.pointStatus === "unverified") {
    return "復元前に内容を検証します";
  }
  switch (item.restoreState) {
    case "working_backup":
      return "古い世代から自動で入れ替わります";
    case "visual_only":
      return "見た目のみ記録 · 前後の復元点から選べます";
    case "expired_backup":
      return "バックアップの保管期限切れ · 前後の復元点から選べます";
    case "deleted_point":
      return "履歴から削除済み · 前後の復元点から選べます";
    case "manual_only":
      return "見た目のみ記録 · 前後の復元点から選べます";
    case "manual_attached_live":
      return "復元点に写真を添付済み";
    default:
      return null;
  }
}

/** 直接復元できる時点と、近傍復元点を探す時点の操作文言を統一する（#143）。 */
export function visualRestoreActionLabel(
  item: Pick<VisualTimelineItem, "restoreState" | "pointStatus">,
  sidePrefix?: string,
): string {
  const direct = isVisualItemDirectlyRestorable(item);
  if (sidePrefix) {
    return direct ? `${sidePrefix}を別フォルダへ復元…` : `${sidePrefix}の前後の復元点を探す…`;
  }
  return direct ? "別フォルダへ復元…" : "前後の復元点を探す…";
}

export function visualEvalModeLabel(mode: VisualEvalMode): string {
  switch (mode) {
    case "saved_assets":
      return "保存済み素材";
    case "ndmf_preview":
      return "NDMF プレビュー";
    case "post_build":
      return "ビルド後";
    case "unknown":
      return "評価状態不明";
  }
}

export function isVisualDirectlyRestorable(state: VisualRestoreState): boolean {
  return state === "restorable" || state === "working_backup" || state === "manual_attached_live";
}

export function isVisualItemDirectlyRestorable(
  item: Pick<VisualTimelineItem, "restoreState" | "pointStatus">,
): boolean {
  if (item.pointStatus === "missing") return false;
  return isVisualDirectlyRestorable(item.restoreState);
}

export function visualRestoreBadgeClass(state: VisualRestoreState): string {
  switch (state) {
    case "restorable":
    case "manual_attached_live":
      return "badge new-file";
    case "working_backup":
      return "badge lhv-badge-strong";
    case "missing_or_mismatch":
      return "badge unity-inspect-stop";
    case "visual_only":
    case "expired_backup":
    case "deleted_point":
    case "manual_only":
      return "badge lhv-badge-strong";
  }
}

export function visualRestoreStateDisplayBadgeClass(
  item: Pick<VisualTimelineItem, "restoreState" | "pointStatus">,
): string {
  if (item.pointStatus === "missing" || item.restoreState === "missing_or_mismatch") {
    return "badge unity-inspect-stop";
  }
  if (item.restoreState === "restorable" && item.pointStatus === "unverified") {
    return "badge";
  }
  return visualRestoreBadgeClass(item.restoreState);
}

function lookSignature(item: VisualTimelineItem): string | null {
  if (item.kind !== "auto_capture") return null;
  const combined = item.sameLookGroupId?.trim() || item.visualBlobSha256?.trim();
  if (combined) {
    return `${item.avatarId}:${item.evalMode}:${combined}`;
  }
  const full = item.fullBodySha256?.trim() ?? "";
  const face = item.faceCloseupSha256?.trim() ?? "";
  if (full || face) {
    return `${item.avatarId}:${item.evalMode}:${full}:${face}`;
  }
  return null;
}

/**
 * 連続して視覚内容（ハッシュ）が同一の自動撮影記録を折りたたんでグループ化する。
 * 手動写真やハッシュ未確定項目は勝手にまとめない。
 */
export function collapseIdenticalLooks(items: VisualTimelineItem[]): VisualTimelineCluster[] {
  const clusters: VisualTimelineCluster[] = [];
  let prevSig: string | null = null;

  for (const item of items) {
    const sig = lookSignature(item);
    const current = clusters[clusters.length - 1];
    if (sig !== null && prevSig !== null && sig === prevSig && current) {
      current.duplicates.push(item);
    } else {
      clusters.push({
        key: item.visualId,
        primary: item,
        duplicates: [],
      });
      prevSig = sig;
    }
  }

  return clusters;
}

/**
 * ローカルファイルパスは Tauri の `mediaSrc`（asset: プロトコル）経由で解決し、
 * 独立復旧ウィンドウやオフライン時のみ安全な `data:image/` URL へフォールバックする。
 */
export function resolveVisualSrc(path?: string | null, dataUrl?: string | null): string | null {
  const trimmedPath = path?.trim() || null;
  if (trimmedPath) {
    const resolved = mediaSrc(trimmedPath, null);
    if (resolved) return resolved;
    if (
      trimmedPath.startsWith("data:image/") ||
      trimmedPath.startsWith("blob:") ||
      trimmedPath.startsWith("/") ||
      trimmedPath.startsWith("http://") ||
      trimmedPath.startsWith("https://")
    ) {
      return trimmedPath;
    }
  }
  const trimmedData = dataUrl?.trim() || null;
  if (trimmedData) {
    if (trimmedData.startsWith("data:image/")) {
      return trimmedData;
    }
    return mediaSrc(null, trimmedData);
  }
  return null;
}

export function resolveItemFullBodySrc(item: VisualTimelineItem, preferThumb = true): string | null {
  const primaryPath = preferThumb ? item.fullBodyThumbPath ?? item.fullBodyPath : item.fullBodyPath ?? item.fullBodyThumbPath;
  return resolveVisualSrc(primaryPath, item.fullBodyDataUrl);
}

export function resolveItemFaceSrc(item: VisualTimelineItem, preferThumb = true): string | null {
  const primaryPath = preferThumb
    ? item.faceCloseupThumbPath ?? item.faceCloseupPath
    : item.faceCloseupPath ?? item.faceCloseupThumbPath;
  return resolveVisualSrc(primaryPath, item.faceCloseupDataUrl);
}

export interface VisualUpdateAvatarOptions {
  displayName?: string | null;
  coverVisualId?: string | null;
  resetFraming?: boolean | null;
  setPrimary?: boolean | null;
}

/**
 * 複数アバターが存在するときに既定で代表表示するアバター ID を選ぶ。
 * 優先順位: (1) 利用者が代表に固定したアバター（isPrimary）
 *          (2) 実シーン由来のアバター（"av_album" / "default" を除く）を合成 ID より優先
 *          (3) シーン上で表示中（lastActiveInScene !== false）のうち最新撮影のアバター
 *          (4) 候補アバターのうち最新撮影のアバター
 *          (5) 先頭アバターまたはアイテム由来 ID
 */
export function pickRepresentativeAvatarId(
  avatars: VisualAvatarSummary[],
  items: VisualTimelineItem[] = [],
): string | null {
  const isSyntheticAvatar = (avatarId: string): boolean =>
    avatarId === "av_album" || avatarId === "default";

  if (avatars.length === 0) {
    const realItem = items.find((item) => !isSyntheticAvatar(item.avatarId));
    return realItem?.avatarId ?? items[0]?.avatarId ?? null;
  }
  const pinned = avatars.find((avatar) => avatar.isPrimary);
  if (pinned) return pinned.avatarId;

  const realAvatars = avatars.filter((avatar) => !isSyntheticAvatar(avatar.avatarId));
  const candidatePool = realAvatars.length > 0 ? realAvatars : avatars;

  const pickLatest = (pool: VisualAvatarSummary[]): VisualAvatarSummary | null => {
    if (pool.length === 0) return null;
    let best = pool[0];
    let bestTs = best.latestCapturedAt ? Date.parse(best.latestCapturedAt) || 0 : 0;
    for (let i = 1; i < pool.length; i += 1) {
      const candidate = pool[i];
      const ts = candidate.latestCapturedAt ? Date.parse(candidate.latestCapturedAt) || 0 : 0;
      if (ts > bestTs || (ts === bestTs && candidate.recordCount > best.recordCount)) {
        best = candidate;
        bestTs = ts;
      }
    }
    return best;
  };

  const activePool = candidatePool.filter((avatar) => avatar.lastActiveInScene !== false);
  const chosen = pickLatest(activePool) ?? pickLatest(candidatePool) ?? candidatePool[0];
  return chosen?.avatarId ?? items[0]?.avatarId ?? null;
}

export interface VisualCacheClearResult {
  removedThumbBytes?: number;
  removedMirrorBytes?: number;
  removedFiles?: number;
}

type UnknownRec = Record<string, unknown>;

function asRec(value: unknown): UnknownRec | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as UnknownRec) : null;
}

function str(rec: UnknownRec | null, ...keys: string[]): string | null {
  if (!rec) return null;
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === "string" && v.trim().length > 0) return v;
  }
  return null;
}

function num(rec: UnknownRec | null, ...keys: string[]): number | null {
  if (!rec) return null;
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return null;
}

function bool(rec: UnknownRec | null, ...keys: string[]): boolean | null {
  if (!rec) return null;
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === "boolean") return v;
  }
  return null;
}

function normEvalMode(value: unknown): VisualEvalMode {
  if (value === "saved_assets" || value === "ndmf_preview" || value === "post_build" || value === "unknown") {
    return value;
  }
  return "unknown";
}

function normKind(value: unknown): VisualRecordKind {
  return value === "manual_photo" ? "manual_photo" : "auto_capture";
}

function normBindingBasis(value: unknown): VisualBindingBasis {
  switch (value) {
    case "exact_capture":
    case "verified_unchanged":
    case "visual_only":
    case "manual_attachment":
      return value;
    default:
      return "visual_only";
  }
}

function normRestoreState(value: unknown): VisualRestoreState {
  switch (value) {
    case "restorable":
    case "working_backup":
    case "visual_only":
    case "expired_backup":
    case "deleted_point":
    case "missing_or_mismatch":
    case "manual_only":
    case "manual_attached_live":
      return value;
    default:
      return "visual_only";
  }
}

function normPointStatus(value: unknown): VisualPointStatus | null {
  if (value === "unverified" || value === "verified" || value === "missing") {
    return value;
  }
  return null;
}

function numArray(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null;
  const nums = value.filter((n): n is number => typeof n === "number" && Number.isFinite(n));
  return nums.length > 0 ? nums : null;
}

function strArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
}

function normColorValue(value: unknown): MaterialColorValue | number[] | string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  const arr = numArray(value);
  if (arr) return arr;
  const rec = asRec(value);
  if (!rec) return null;
  const r = num(rec, "r");
  const g = num(rec, "g");
  const b = num(rec, "b");
  const a = num(rec, "a") ?? 1;
  const cssHex = str(rec, "cssHex", "hex") ?? undefined;
  const isHdr = bool(rec, "isHdr") ?? undefined;
  if (r !== null && g !== null && b !== null) {
    return { r, g, b, a, cssHex, isHdr };
  }
  if (cssHex) return cssHex;
  return null;
}

export function normalizeVisualStructuredDiff(raw: unknown): VisualStructuredDiff | null {
  const rec = asRec(raw);
  if (!rec) return null;

  const rawMaterials = Array.isArray(rec.materials) ? rec.materials : [];
  const materials: MaterialDiffItem[] = rawMaterials
    .map((entry): MaterialDiffItem | null => {
      const m = asRec(entry);
      if (!m) return null;
      const shaderChange = asRec(m.shaderChange);
      const materialPath = str(m, "materialPath", "path") ?? "";
      const materialName = str(m, "materialName", "displayName", "name");
      const change = str(m, "change", "changeKind") ?? "modified";

      const colorChanges: MaterialColorChange[] = [
        ...(Array.isArray(m.colorChanges) ? m.colorChanges : []),
        ...(Array.isArray(m.colors) ? m.colors : []),
      ]
        .map((c): MaterialColorChange | null => {
          const cr = asRec(c);
          if (!cr) return null;
          const property = str(cr, "property", "propertyName", "name", "key");
          if (!property) return null;
          return {
            property,
            propertyName: str(cr, "propertyName") ?? property,
            label: str(cr, "label", "displayName"),
            before: normColorValue(cr.before),
            after: normColorValue(cr.after),
          };
        })
        .filter((x): x is MaterialColorChange => x !== null);

      const parseNumChanges = (list: unknown, forceInt?: boolean): MaterialNumberChange[] =>
        (Array.isArray(list) ? list : [])
          .map((n): MaterialNumberChange | null => {
            const nr = asRec(n);
            if (!nr) return null;
            const property = str(nr, "property", "propertyName", "name", "key");
            if (!property) return null;
            return {
              property,
              propertyName: str(nr, "propertyName") ?? property,
              label: str(nr, "label", "displayName"),
              before: num(nr, "before"),
              after: num(nr, "after"),
              isInt: forceInt ?? bool(nr, "isInt") ?? undefined,
            };
          })
          .filter((x): x is MaterialNumberChange => x !== null);

      const rustNumberChanges = parseNumChanges(m.numberChanges);
      const floatChanges = [
        ...parseNumChanges(m.floatChanges, false),
        ...rustNumberChanges.filter((n) => !n.isInt),
      ];
      const intChanges = [
        ...parseNumChanges(m.intChanges, true),
        ...rustNumberChanges.filter((n) => Boolean(n.isInt)),
      ];

      const textureChanges: MaterialTextureChange[] = [
        ...(Array.isArray(m.textureChanges) ? m.textureChanges : []),
        ...(Array.isArray(m.textureSlotChanges) ? m.textureSlotChanges : []),
      ]
        .map((t): MaterialTextureChange | null => {
          const tr = asRec(t);
          if (!tr) return null;
          const property = str(tr, "property", "propertyName", "slot", "name", "key");
          if (!property) return null;
          const beforeRec = asRec(tr.before);
          const afterRec = asRec(tr.after);
          return {
            property,
            propertyName: str(tr, "propertyName") ?? property,
            label: str(tr, "label", "displayName"),
            beforeGuid: str(tr, "beforeGuid") ?? str(beforeRec, "textureGuid", "guid"),
            afterGuid: str(tr, "afterGuid") ?? str(afterRec, "textureGuid", "guid"),
            beforePath: str(tr, "beforePath") ?? str(beforeRec, "path", "texturePath"),
            afterPath: str(tr, "afterPath") ?? str(afterRec, "path", "texturePath"),
            beforeScale: numArray(tr.beforeScale) ?? numArray(beforeRec?.scale),
            afterScale: numArray(tr.afterScale) ?? numArray(afterRec?.scale),
            beforeOffset: numArray(tr.beforeOffset) ?? numArray(beforeRec?.offset),
            afterOffset: numArray(tr.afterOffset) ?? numArray(afterRec?.offset),
            textureChanged: bool(tr, "textureChanged") ?? undefined,
            transformChanged: bool(tr, "transformChanged") ?? undefined,
          };
        })
        .filter((x): x is MaterialTextureChange => x !== null);

      const parseWarning = str(m, "parseWarning");
      const summaryLines = strArray(m.summaryLines);
      if (parseWarning && !summaryLines.includes(parseWarning)) {
        summaryLines.push(parseWarning);
      }

      const meshSlots = (Array.isArray(m.meshSlots) ? m.meshSlots : [])
        .map((slot): MaterialMeshSlot | null => {
          const sr = asRec(slot);
          const meshName = str(sr, "meshName", "mesh");
          if (!meshName) return null;
          return { meshName, slotIndex: num(sr, "slotIndex", "slot") ?? 0 };
        })
        .filter((x): x is MaterialMeshSlot => x !== null);

      return {
        materialPath,
        materialGuid: str(m, "materialGuid", "guid"),
        materialName,
        displayName: str(m, "displayName") ?? materialName,
        change,
        changeKind: str(m, "changeKind") ?? change,
        meshSlots: meshSlots.length > 0 ? meshSlots : undefined,
        sharedMeshes: strArray(m.sharedMeshes),
        shaderBefore: str(m, "shaderBefore") ?? str(shaderChange, "beforeName", "beforeGuid"),
        shaderAfter: str(m, "shaderAfter") ?? str(shaderChange, "afterName", "afterGuid"),
        shaderChanged: bool(m, "shaderChanged") ?? Boolean(shaderChange),
        shaderVersionBefore: str(m, "shaderVersionBefore") ?? str(shaderChange, "beforeVersion"),
        shaderVersionAfter: str(m, "shaderVersionAfter") ?? str(shaderChange, "afterVersion"),
        shaderChangeKind: str(m, "shaderChangeKind") ?? str(shaderChange, "changeKind"),
        colorChanges,
        floatChanges,
        intChanges,
        numberChanges: rustNumberChanges.length > 0 ? rustNumberChanges : undefined,
        textureChanges,
        textureSlotChanges: textureChanges,
        parseWarning,
        summaryLines,
      };
    })
    .filter((x): x is MaterialDiffItem => x !== null);

  const rawTextures = Array.isArray(rec.textures) ? rec.textures : [];
  const textures: TextureDiffItem[] = rawTextures
    .map((entry): TextureDiffItem | null => {
      const t = asRec(entry);
      if (!t) return null;
      const texturePath = str(t, "texturePath", "path", "assetPath") ?? "";
      const importRaw = Array.isArray(t.importSettingChanges)
        ? t.importSettingChanges
        : Array.isArray(t.importSettingsChanges)
          ? t.importSettingsChanges
          : Array.isArray(t.importerDeltas)
            ? t.importerDeltas
            : [];
      const importSettingChanges: TextureImportSettingChange[] = importRaw
        .map((d): TextureImportSettingChange | null => {
          const dr = asRec(d);
          if (!dr) return null;
          const field = str(dr, "field", "key", "setting", "name");
          if (!field) return null;
          const beforeVal = dr.before;
          const afterVal = dr.after;
          return {
            field,
            key: str(dr, "key") ?? field,
            label: str(dr, "label"),
            before:
              typeof beforeVal === "string" || typeof beforeVal === "number" || typeof beforeVal === "boolean"
                ? beforeVal
                : null,
            after:
              typeof afterVal === "string" || typeof afterVal === "number" || typeof afterVal === "boolean"
                ? afterVal
                : null,
          };
        })
        .filter((x): x is TextureImportSettingChange => x !== null);

      const originalAvail = bool(t, "originalSizeCompareAvailable");
      const isThumbnailOnly =
        bool(t, "isThumbnailOnly") ?? (originalAvail !== null ? !originalAvail : true);
      const change = str(t, "change", "changeKind", "kind") ?? "modified";

      return {
        texturePath,
        textureGuid: str(t, "textureGuid", "guid"),
        displayName: str(t, "displayName", "name", "textureName"),
        change,
        changeKind: str(t, "changeKind", "kind") ?? change,
        contentChanged: bool(t, "contentChanged") ?? false,
        sha256Before: str(t, "sha256Before", "leftSha256"),
        sha256After: str(t, "sha256After", "rightSha256"),
        thumbBeforePath: str(t, "thumbBeforePath", "beforeThumbPath", "leftThumbnailRef"),
        thumbBeforeDataUrl: str(t, "thumbBeforeDataUrl", "beforeThumbDataUrl"),
        thumbAfterPath: str(t, "thumbAfterPath", "afterThumbPath", "rightThumbnailRef"),
        thumbAfterDataUrl: str(t, "thumbAfterDataUrl", "afterThumbDataUrl"),
        isThumbnailOnly,
        originalSizeCompareAvailable: originalAvail ?? !isThumbnailOnly,
        compareNote: str(t, "compareNote"),
        importSettingChanges,
        usedByMaterials: strArray(t.usedByMaterials),
      };
    })
    .filter((x): x is TextureDiffItem => x !== null);

  const rawShaders = Array.isArray(rec.shaders) ? rec.shaders : [];
  const shaders: ShaderDiffItem[] = rawShaders
    .map((entry): ShaderDiffItem | null => {
      const s = asRec(entry);
      if (!s) return null;
      const beforeName = str(s, "beforeName", "beforeShaderName");
      const afterName = str(s, "afterName", "afterShaderName");
      const shaderName = str(s, "shaderName", "materialName", "targetName") ?? afterName ?? beforeName ?? "不明";
      return {
        shaderName,
        beforeName,
        afterName,
        beforeGuid: str(s, "beforeGuid"),
        afterGuid: str(s, "afterGuid"),
        beforeVersion: str(s, "beforeVersion", "beforeShaderVersion"),
        afterVersion: str(s, "afterVersion", "afterShaderVersion"),
        changeKind: str(s, "changeKind", "kind", "change") ?? "unknown",
        affectedMaterials: strArray(s.affectedMaterials),
        hasCompoundChanges: bool(s, "hasCompoundChanges", "ambiguousCause", "compoundChange") ?? false,
      };
    })
    .filter((x): x is ShaderDiffItem => x !== null);

  return {
    materials,
    textures,
    shaders,
    warnings: strArray(rec.warnings),
    source: str(rec, "source"),
    summaryHighlights: strArray(rec.summaryHighlights),
    unstructuredChanges: strArray(rec.unstructuredChanges),
    incompleteReason: str(rec, "incompleteReason"),
  };
}

const DEFAULT_WARN_BYTES = 500 * 1024 * 1024;
const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;

export function normalizeVisualSettings(raw: unknown): VisualSettings | null {
  const rec = asRec(raw);
  if (!rec) return null;
  return {
    enabled: bool(rec, "enabled", "autoCaptureEnabled") ?? true,
    captureInactiveAvatars: bool(rec, "captureInactiveAvatars") ?? false,
    workingBackupLimit: num(rec, "workingBackupLimit") ?? 100,
    debounceSeconds: num(rec, "debounceSeconds") ?? 3,
    minIntervalSeconds: num(rec, "minIntervalSeconds") ?? 30,
    evalMode: normEvalMode(rec.evalMode ?? "saved_assets"),
    warnBytes: num(rec, "warnBytes") ?? DEFAULT_WARN_BYTES,
    maxBytes: num(rec, "maxBytes", "limitBytes") ?? DEFAULT_MAX_BYTES,
    maxCaptureDurationMs: num(rec, "maxCaptureDurationMs", "maxFreezeMs") ?? 500,
    keepProtectedAndStarred: bool(rec, "keepProtectedAndStarred") ?? true,
  };
}

export function toVisualSettingsWirePatch(patch: Partial<VisualSettings>): Record<string, unknown> {
  const wire: Record<string, unknown> = { ...patch };
  if (patch.enabled !== undefined) wire.autoCaptureEnabled = patch.enabled;
  if (patch.maxBytes !== undefined) wire.limitBytes = patch.maxBytes;
  if (patch.maxCaptureDurationMs !== undefined) wire.maxFreezeMs = patch.maxCaptureDurationMs;
  return wire;
}

export function normalizeVisualStorageBreakdown(raw: unknown): VisualStorageBreakdown | null {
  const rec = asRec(raw);
  if (!rec) return null;
  const historyBodyBytes = num(rec, "historyBodyBytes") ?? 0;
  const autoCaptureBytes = num(rec, "autoCaptureBytes") ?? 0;
  const manualPhotoBytes = num(rec, "manualPhotoBytes") ?? 0;
  const cacheBytes =
    num(rec, "cacheBytes") ??
    ((num(rec, "thumbCacheBytes") ?? 0) + (num(rec, "mirrorCacheBytes") ?? 0));
  const totalVisualBytes =
    num(rec, "totalVisualBytes", "totalStoreBytes") ??
    autoCaptureBytes + manualPhotoBytes + cacheBytes;
  return {
    historyBodyBytes,
    autoCaptureBytes,
    manualPhotoBytes,
    cacheBytes,
    totalVisualBytes,
    recordCount: num(rec, "recordCount") ?? undefined,
    autoCaptureCount: num(rec, "autoCaptureCount") ?? undefined,
    manualPhotoCount: num(rec, "manualPhotoCount") ?? undefined,
    reclaimableVisualOnlyBytes: num(rec, "reclaimableVisualOnlyBytes") ?? undefined,
    reclaimableVisualOnlyCount: num(rec, "reclaimableVisualOnlyCount") ?? undefined,
    overWarnLimit: bool(rec, "overWarnLimit", "overWarn") ?? false,
    overMaxLimit: bool(rec, "overMaxLimit", "overLimit") ?? false,
  };
}

export function normalizeVisualTimelineItem(raw: unknown): VisualTimelineItem | null {
  const rec = asRec(raw);
  if (!rec) return null;
  const inner = asRec(rec.record);
  const src = inner ?? rec;
  const visualId = str(src, "visualId", "id");
  if (!visualId) return null;
  const uncapturedPoint =
    bool(rec, "uncapturedPoint") ??
    bool(src, "uncapturedPoint") ??
    visualId.startsWith("uncaptured_");
  const avatarId = str(src, "avatarId") ?? (uncapturedPoint ? "uncaptured" : null);
  const rawCapturedAt = str(src, "capturedAt", "takenAt");
  const capturedAt = rawCapturedAt ?? (uncapturedPoint ? "" : null);
  if (!avatarId || capturedAt === null) return null;

  const fullBodyImg = asRec(src.fullBody);
  const faceImg = asRec(src.faceCloseup);
  const manualImg = asRec(src.manualImage);
  const pluginVersions = asRec(src.pluginVersions);

  const kind = normKind(src.kind);
  const fullBodyPath =
    str(rec, "fullBodyPath", "manualPath") ?? (kind === "manual_photo" ? str(src, "manualPath") : null);
  const fullBodyThumbPath =
    str(rec, "fullBodyThumbPath", "manualThumbPath") ??
    (kind === "manual_photo" ? str(src, "manualThumbPath") : null);
  const faceCloseupPath = str(rec, "faceCloseupPath", "facePath");
  const faceCloseupThumbPath = str(rec, "faceCloseupThumbPath", "faceThumbPath");

  const sameLookGroupId = str(rec, "sameLookGroupId") ?? str(src, "sameLookGroupId");
  const sameLookCount = num(rec, "sameLookCount") ?? num(src, "sameLookCount") ?? undefined;
  const sameLookIsHead = bool(rec, "sameLookIsHead") ?? bool(src, "sameLookIsHead") ?? undefined;

  return {
    visualId,
    avatarId,
    kind,
    bindingBasis: normBindingBasis(src.bindingBasis),
    restoreState: normRestoreState(rec.restoreState ?? src.restoreState),
    pointStatus: normPointStatus(rec.pointStatus ?? src.pointStatus),
    uncapturedPoint,
    capturedAt,
    pointId: str(src, "pointId") ?? str(rec, "pointId"),
    opId: str(src, "opId") ?? str(rec, "opId"),
    contentId: str(src, "contentId") ?? str(rec, "contentId"),
    generation: num(rec, "generation") ?? num(src, "generation"),
    reason: str(rec, "reason", "pointReason") ?? str(src, "reason", "pointReason"),
    evalMode: normEvalMode(src.evalMode ?? rec.evalMode ?? "saved_assets"),
    protected: bool(rec, "protected") ?? bool(src, "protected") ?? false,
    starred: bool(src, "starred") ?? bool(rec, "starred") ?? false,
    note: str(src, "note") ?? str(rec, "note"),
    label: str(rec, "label") ?? str(src, "label"),
    fullBodyPath,
    fullBodyThumbPath,
    fullBodyDataUrl: str(rec, "fullBodyDataUrl") ?? str(src, "fullBodyDataUrl"),
    fullBodySha256:
      str(rec, "fullBodySha256") ??
      str(src, "fullBodySha256") ??
      str(fullBodyImg, "sha256") ??
      str(manualImg, "sha256"),
    faceCloseupPath,
    faceCloseupThumbPath,
    faceCloseupDataUrl: str(rec, "faceCloseupDataUrl", "faceDataUrl") ?? str(src, "faceCloseupDataUrl"),
    faceCloseupSha256:
      str(rec, "faceCloseupSha256") ?? str(src, "faceCloseupSha256") ?? str(faceImg, "sha256"),
    visualBlobSha256: str(rec, "visualBlobSha256") ?? str(src, "visualBlobSha256") ?? sameLookGroupId,
    sameLookGroupId,
    sameLookCount,
    sameLookIsHead,
    framingRevision: num(src, "framingRevision") ?? num(rec, "framingRevision"),
    overflowDetected: bool(src, "overflowDetected") ?? bool(rec, "overflowDetected") ?? false,
    captureSpecVersion: num(src, "captureSpecVersion") ?? num(rec, "captureSpecVersion"),
    captureDurationMs: num(src, "captureDurationMs") ?? num(rec, "captureDurationMs"),
    posePreset: str(src, "posePreset") ?? str(rec, "posePreset"),
    lightingPreset: str(src, "lightingPreset") ?? str(rec, "lightingPreset"),
    backgroundPreset: str(src, "backgroundPreset") ?? str(rec, "backgroundPreset"),
    unityVersion: str(src, "unityVersion") ?? str(rec, "unityVersion"),
    colorSpace: str(src, "colorSpace") ?? str(rec, "colorSpace"),
    renderPipeline: str(src, "renderPipeline") ?? str(rec, "renderPipeline"),
    ndmfVersion: str(src, "ndmfVersion") ?? str(pluginVersions, "ndmf", "nadena.dev.ndmf"),
    modularAvatarVersion:
      str(src, "modularAvatarVersion") ?? str(pluginVersions, "modularAvatar", "nadena.dev.modular-avatar"),
    liltoonVersion: str(src, "liltoonVersion") ?? str(pluginVersions, "liltoon", "jp.lilxyzw.liltoon"),
    missingReason:
      str(rec, "missingReason") ??
      str(src, "missingReason") ??
      (uncapturedPoint ? "撮影未実施（撮影失敗・Unity 非起動など）" : null),
    nearbyBeforePointId: str(rec, "nearbyBeforePointId", "nearestPrevPointId"),
    nearbyAfterPointId: str(rec, "nearbyAfterPointId", "nearestNextPointId"),
    hasSettingsSnapshot:
      bool(rec, "hasSettingsSnapshot") ?? Boolean(src.materialSnapshot ?? rec.materialSnapshot),
  };
}

export function normalizeVisualTimelineReply(raw: unknown, fallbackStorePath: string): VisualTimelineReply | null {
  const rec = asRec(raw);
  if (!rec) return null;
  const rawItems = Array.isArray(rec.items) ? rec.items : [];
  const items = rawItems
    .map((entry) => normalizeVisualTimelineItem(entry))
    .filter((entry): entry is VisualTimelineItem => entry !== null);

  const countByAvatar = new Map<string, number>();
  const latestByAvatar = new Map<string, string>();
  const overflowByAvatar = new Map<string, boolean>();
  for (const item of items) {
    countByAvatar.set(item.avatarId, (countByAvatar.get(item.avatarId) ?? 0) + 1);
    const prevLatest = latestByAvatar.get(item.avatarId);
    if (!prevLatest || Date.parse(item.capturedAt) > Date.parse(prevLatest)) {
      latestByAvatar.set(item.avatarId, item.capturedAt);
      if (item.overflowDetected) overflowByAvatar.set(item.avatarId, true);
    }
  }

  const rawAvatars = Array.isArray(rec.avatars) ? rec.avatars : [];
  const avatars: VisualAvatarSummary[] = rawAvatars
    .map((entry): VisualAvatarSummary | null => {
      const a = asRec(entry);
      const avatarId = str(a, "avatarId");
      if (!a || !avatarId) return null;
      return {
        avatarId,
        displayName: str(a, "displayName") ?? avatarId,
        scenePath: str(a, "scenePath", "sourceScene"),
        hierarchyPath: str(a, "hierarchyPath"),
        globalObjectId: str(a, "globalObjectId", "objectId"),
        coverVisualId: str(a, "coverVisualId"),
        coverImagePath: str(a, "coverImagePath"),
        coverImageDataUrl: str(a, "coverImageDataUrl"),
        framingRevision: num(a, "framingRevision") ?? 1,
        recordCount: num(a, "recordCount") ?? countByAvatar.get(avatarId) ?? 0,
        latestCapturedAt: str(a, "latestCapturedAt") ?? latestByAvatar.get(avatarId) ?? null,
        hasOverflow: bool(a, "hasOverflow") ?? overflowByAvatar.get(avatarId) ?? false,
        needsFramingReset: bool(a, "needsFramingReset", "framingResetRequested") ?? false,
        isPrimary: bool(a, "isPrimary") ?? false,
        lastActiveInScene: bool(a, "lastActiveInScene"),
      };
    })
    .filter((entry): entry is VisualAvatarSummary => entry !== null);

  return {
    storePath: str(rec, "storePath") ?? fallbackStorePath,
    storeId: str(rec, "storeId"),
    avatars,
    items,
    selectedAvatarId: str(rec, "selectedAvatarId"),
    settings: normalizeVisualSettings(rec.settings),
    storage: normalizeVisualStorageBreakdown(rec.storage),
    warnings: Array.isArray(rec.warnings)
      ? rec.warnings.filter((w): w is string => typeof w === "string")
      : [],
  };
}

export function normalizeVisualCompareReply(raw: unknown, fallbackStorePath: string): VisualCompareReply | null {
  const rec = asRec(raw);
  if (!rec) return null;
  const left = normalizeVisualTimelineItem(rec.left);
  const right = normalizeVisualTimelineItem(rec.right);
  if (!left || !right) return null;

  const warningList: string[] = [];
  const missingSideReasons: string[] = [];
  const pushUnique = (list: string[], value: string) => {
    const trimmed = value.trim();
    if (trimmed && !list.includes(trimmed)) list.push(trimmed);
  };

  let framingMismatch = bool(rec, "framingMismatch") ?? false;
  let evalModeMismatch = bool(rec, "evalModeMismatch") ?? false;
  let conditionMismatch = bool(rec, "conditionMismatch") ?? false;
  let manualPhotoInvolved = bool(rec, "manualPhotoInvolved") ?? false;
  let overflowDetected = bool(rec, "overflowDetected") ?? false;

  if (Array.isArray(rec.missingSideReasons)) {
    for (const reason of rec.missingSideReasons) {
      if (typeof reason === "string") {
        pushUnique(missingSideReasons, reason);
        pushUnique(warningList, reason);
      }
    }
  }

  if (Array.isArray(rec.warnings)) {
    for (const w of rec.warnings) {
      if (typeof w === "string") pushUnique(warningList, w);
    }
  } else {
    const warnObj = asRec(rec.warnings);
    if (warnObj) {
      if (bool(warnObj, "framingRevisionMismatch")) framingMismatch = true;
      if (bool(warnObj, "evalModeMismatch")) evalModeMismatch = true;
      if (bool(warnObj, "manualPhotoInvolved")) manualPhotoInvolved = true;
      if (bool(warnObj, "overflowDetected")) overflowDetected = true;
      if (
        bool(warnObj, "captureSpecMismatch") ||
        bool(warnObj, "unityVersionMismatch") ||
        bool(warnObj, "colorSpaceMismatch")
      ) {
        conditionMismatch = true;
      }
      if (
        bool(warnObj, "avatarMismatch") &&
        left.avatarId !== "uncaptured" &&
        right.avatarId !== "uncaptured" &&
        left.avatarId !== right.avatarId
      ) {
        pushUnique(warningList, "異なるアバター同士を比較しています。");
      }
      if (Array.isArray(warnObj.missingSideReasons)) {
        for (const reason of warnObj.missingSideReasons) {
          if (typeof reason === "string") {
            pushUnique(missingSideReasons, reason);
            pushUnique(warningList, reason);
          }
        }
      }
    }
  }

  if (missingSideReasons.length === 0) {
    if (left.missingReason) pushUnique(missingSideReasons, left.missingReason);
    if (right.missingReason) pushUnique(missingSideReasons, right.missingReason);
  }

  return {
    storePath: str(rec, "storePath") ?? fallbackStorePath,
    avatarId: str(rec, "avatarId") ?? right.avatarId ?? left.avatarId,
    left,
    right,
    leftFullBodyPath: str(rec, "leftFullBodyPath") ?? left.fullBodyPath ?? null,
    leftFullBodyDataUrl: str(rec, "leftFullBodyDataUrl") ?? left.fullBodyDataUrl ?? null,
    leftFacePath: str(rec, "leftFacePath") ?? left.faceCloseupPath ?? null,
    leftFaceDataUrl: str(rec, "leftFaceDataUrl") ?? left.faceCloseupDataUrl ?? null,
    rightFullBodyPath: str(rec, "rightFullBodyPath") ?? right.fullBodyPath ?? null,
    rightFullBodyDataUrl: str(rec, "rightFullBodyDataUrl") ?? right.fullBodyDataUrl ?? null,
    rightFacePath: str(rec, "rightFacePath") ?? right.faceCloseupPath ?? null,
    rightFaceDataUrl: str(rec, "rightFaceDataUrl") ?? right.faceCloseupDataUrl ?? null,
    warnings: warningList,
    missingSideReasons,
    framingMismatch,
    evalModeMismatch,
    conditionMismatch,
    manualPhotoInvolved,
    overflowDetected,
    structuredDiff: normalizeVisualStructuredDiff(rec.structuredDiff ?? rec.diff ?? rec.settingsDiff),
  };
}
