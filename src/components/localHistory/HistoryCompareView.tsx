import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatHistoryDate, historyReasonLabel } from "../../localHistory";
import {
  resolveVisualSrc,
  visualEvalModeLabel,
  visualRestoreActionLabel,
  visualRestoreStateDisplayLabel,
  visualRestoreStateLabel,
  type VisualAngle,
  type VisualCompareReply,
  type VisualPointStatus,
  type VisualRestoreState,
  type VisualStructuredDiff,
  type VisualTimelineItem,
} from "../../localHistoryVisuals";

export type CompareMode = "slider" | "side_by_side";

export interface HistoryCompareViewProps {
  items: VisualTimelineItem[];
  leftId: string | null;
  rightId: string | null;
  onChangeLeft: (visualId: string) => void;
  onChangeRight: (visualId: string) => void;
  onSelectPair?: (leftId: string, rightId: string) => void;
  compareReply: VisualCompareReply | null;
  loading?: boolean;
  error?: string | null;
  angle?: VisualAngle;
  onChangeAngle?: (angle: VisualAngle) => void;
  onRestorePoint?: (item: VisualTimelineItem) => void;
  onClose?: () => void;
  avatarName?: string | null;
}

interface ZoomTransform {
  scale: number;
  tx: number;
  ty: number;
}

interface NormalizedSide {
  visualId: string | null;
  pointId: string | null;
  capturedAt: string | null;
  reason: string | null;
  generation: number | null;
  kind: string | null;
  restoreState: string | null;
  pointStatus: VisualPointStatus | null;
  evalMode: string | null;
  framingRevision: number | null;
  captureSpecVersion: string | null;
  unityVersion: string | null;
  note: string | null;
  fullBodyPath: string | null;
  fullBodyDataUrl: string | null;
  faceCloseupPath: string | null;
  faceCloseupDataUrl: string | null;
  missingReason: string | null;
}

interface NormalizedColorValue {
  r?: number;
  g?: number;
  b?: number;
  a?: number;
  cssHex: string;
  label: string;
}

interface NormalizedColorChange {
  property: string;
  label: string;
  before: NormalizedColorValue | null;
  after: NormalizedColorValue | null;
}

interface NormalizedNumericChange {
  property: string;
  label: string;
  before: number | null;
  after: number | null;
  delta: number | null;
}

interface NormalizedTextureSlotChange {
  property: string;
  label: string;
  before: string;
  after: string;
}

interface NormalizedRawPropChange {
  property: string;
  before: string;
  after: string;
}

interface NormalizedMaterialDiff {
  key: string;
  meshName: string | null;
  slotIndex: number | null;
  meshSlots: Array<{ meshName: string; slotIndex: number }>;
  materialName: string;
  materialPath: string | null;
  change: string;
  shaderName: string | null;
  shaderBefore: string | null;
  shaderAfter: string | null;
  shaderVersionBefore: string | null;
  shaderVersionAfter: string | null;
  unknownShader: boolean;
  sharedMeshes: string[];
  colors: NormalizedColorChange[];
  numbers: NormalizedNumericChange[];
  textureSlots: NormalizedTextureSlotChange[];
  rawProperties: NormalizedRawPropChange[];
  summaryLines: string[];
}

interface NormalizedImporterDelta {
  field: string;
  before: string;
  after: string;
}

interface NormalizedTextureDiff {
  key: string;
  name: string;
  path: string;
  changeKind: "content_overwritten" | "importer_only" | "content_and_importer" | "added" | "deleted" | "changed";
  beforeThumbPath: string | null;
  beforeThumbDataUrl: string | null;
  afterThumbPath: string | null;
  afterThumbDataUrl: string | null;
  isThumbnailOnly: boolean;
  importerDeltas: NormalizedImporterDelta[];
  usedByMaterials: string[];
}

interface NormalizedShaderDiff {
  key: string;
  targetName: string;
  materialPath: string | null;
  changeKind: "swapped" | "version_changed" | "changed";
  beforeName: string;
  afterName: string;
  beforeVersion: string;
  afterVersion: string;
  affectedMaterials: string[];
  ambiguousCause: boolean;
}

interface NormalizedStructuredDiff {
  materials: NormalizedMaterialDiff[];
  textures: NormalizedTextureDiff[];
  shaders: NormalizedShaderDiff[];
  summaryHighlights: string[];
  unstructuredChanges: string[];
  incompleteReason: string | null;
}

type UnknownRecord = Record<string, unknown>;

const MIN_ZOOM = 1;
const MAX_ZOOM = 6;
const ZOOM_PRESETS = [1, 2, 4] as const;

const WARNING_FRAMING = "基準構図が再調整された前後の比較のため、位置や大きさに差が出る場合があります";
const WARNING_EVAL_MODE = "NDMF 評価状態が異なる比較のため、自動変更判定から除外しています";
const WARNING_CAPTURE_SPEC = "撮影条件または Unity バージョンが異なります";
const WARNING_MANUAL_PHOTO = "自動定点撮影ではないため位置が一致しません";

function asRecord(value: unknown): UnknownRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as UnknownRecord) : null;
}

function readString(rec: UnknownRecord | null, ...keys: string[]): string | null {
  if (!rec) return null;
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "string" && val.trim().length > 0) return val;
    if (typeof val === "number" && Number.isFinite(val)) return String(val);
  }
  return null;
}

function readNumber(rec: UnknownRecord | null, ...keys: string[]): number | null {
  if (!rec) return null;
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "number" && Number.isFinite(val)) return val;
  }
  return null;
}

function readBool(rec: UnknownRecord | null, ...keys: string[]): boolean {
  if (!rec) return false;
  for (const key of keys) {
    if (rec[key] === true) return true;
  }
  return false;
}

function readStringArray(rec: UnknownRecord | null, ...keys: string[]): string[] {
  if (!rec) return [];
  for (const key of keys) {
    const val = rec[key];
    if (Array.isArray(val)) {
      return val.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
    }
  }
  return [];
}

function safeResolveSrc(path: string | null | undefined, dataUrl?: string | null): string | null {
  if (!path && !dataUrl) return null;
  return resolveVisualSrc(path ?? null, dataUrl ?? null) ?? null;
}

function safeEvalModeLabel(mode: string | null | undefined): string {
  if (!mode) return "不明";
  const label = visualEvalModeLabel(mode as Parameters<typeof visualEvalModeLabel>[0]);
  return label || mode;
}

function readPointStatus(rec: UnknownRecord | null): VisualPointStatus | null {
  const status = readString(rec, "pointStatus");
  if (status === "unverified" || status === "verified" || status === "missing") return status;
  return null;
}

function safeRestoreStateLabel(state: string | null | undefined, pointStatus?: VisualPointStatus | null): string {
  if (!state && pointStatus !== "missing") return "見た目のみ";
  if (pointStatus) {
    return visualRestoreStateDisplayLabel({
      restoreState: (state ?? "visual_only") as VisualRestoreState,
      pointStatus,
    });
  }
  const label = visualRestoreStateLabel(state as Parameters<typeof visualRestoreStateLabel>[0]);
  return label || state || "見た目のみ";
}

function extractImagePath(rec: UnknownRecord | null, angle: VisualAngle): string | null {
  if (!rec) return null;
  const direct =
    angle === "full_body"
      ? readString(
          rec,
          "fullBodyCachePath",
          "fullBodyImagePath",
          "fullBodyPath",
          "fullBodyThumbPath",
          "fullBodySrc",
          "imageCachePath",
          "cachePath",
          "imagePath",
          "thumbCachePath",
          "thumbPath",
        )
      : readString(
          rec,
          "faceCloseupCachePath",
          "faceCloseupImagePath",
          "faceCloseupPath",
          "faceCloseupThumbPath",
          "faceCloseupSrc",
          "faceCachePath",
          "facePath",
        );
  if (direct) return direct;

  const shots = asRecord(rec.shots) ?? asRecord(rec.images);
  if (shots) {
    const key = angle === "full_body" ? "fullBody" : "faceCloseup";
    const snakeKey = angle === "full_body" ? "full_body" : "face_closeup";
    const nested = shots[key] ?? shots[snakeKey];
    if (typeof nested === "string" && nested.trim()) return nested;
    const nestedRec = asRecord(nested);
    const nestedPath = readString(nestedRec, "cachePath", "imagePath", "path", "thumbPath", "src");
    if (nestedPath) return nestedPath;
  }

  return null;
}

function extractDataUrl(rec: UnknownRecord | null, angle: VisualAngle): string | null {
  if (!rec) return null;
  return angle === "face_closeup"
    ? readString(rec, "faceCloseupDataUrl", "faceDataUrl")
    : readString(rec, "fullBodyDataUrl", "imageDataUrl");
}

function normalizeItem(item: VisualTimelineItem | null | undefined): NormalizedSide | null {
  const rec = asRecord(item);
  if (!rec) return null;
  const captureMeta = asRecord(rec.captureMeta) ?? asRecord(rec.captureCondition) ?? asRecord(rec.metadata);
  return {
    visualId: readString(rec, "visualId", "id"),
    pointId: readString(rec, "pointId"),
    capturedAt: readString(rec, "capturedAt", "takenAt", "createdAt"),
    reason: readString(rec, "reason", "pointReason"),
    generation: readNumber(rec, "generation"),
    kind: readString(rec, "kind", "visualKind"),
    restoreState: readString(rec, "restoreState"),
    pointStatus: readPointStatus(rec),
    evalMode: readString(rec, "evalMode") ?? readString(captureMeta, "evalMode"),
    framingRevision: readNumber(rec, "framingRevision") ?? readNumber(captureMeta, "framingRevision"),
    captureSpecVersion:
      readString(rec, "captureSpecVersion") ?? readString(captureMeta, "captureSpecVersion"),
    unityVersion: readString(rec, "unityVersion") ?? readString(captureMeta, "unityVersion"),
    note: readString(rec, "note", "memo"),
    fullBodyPath: extractImagePath(rec, "full_body"),
    fullBodyDataUrl: extractDataUrl(rec, "full_body"),
    faceCloseupPath: extractImagePath(rec, "face_closeup"),
    faceCloseupDataUrl: extractDataUrl(rec, "face_closeup"),
    missingReason: readString(rec, "missingReason", "missingMessage", "imageMissingReason"),
  };
}

function mergeSide(
  replySide: unknown,
  fallbackItem: VisualTimelineItem | null | undefined,
  replyOverrides?: {
    fullBodyPath?: string | null;
    fullBodyDataUrl?: string | null;
    facePath?: string | null;
    faceDataUrl?: string | null;
  },
): NormalizedSide | null {
  const fromReply = normalizeItem(replySide as VisualTimelineItem | null | undefined);
  const fromItem = normalizeItem(fallbackItem);
  if (!fromReply && !fromItem) return null;
  const base = fromReply && fromItem
    ? {
        visualId: fromReply.visualId ?? fromItem.visualId,
        pointId: fromReply.pointId ?? fromItem.pointId,
        capturedAt: fromReply.capturedAt ?? fromItem.capturedAt,
        reason: fromReply.reason ?? fromItem.reason,
        generation: fromReply.generation ?? fromItem.generation,
        kind: fromReply.kind ?? fromItem.kind,
        restoreState: fromReply.restoreState ?? fromItem.restoreState,
        pointStatus: fromReply.pointStatus ?? fromItem.pointStatus,
        evalMode: fromReply.evalMode ?? fromItem.evalMode,
        framingRevision: fromReply.framingRevision ?? fromItem.framingRevision,
        captureSpecVersion: fromReply.captureSpecVersion ?? fromItem.captureSpecVersion,
        unityVersion: fromReply.unityVersion ?? fromItem.unityVersion,
        note: fromReply.note ?? fromItem.note,
        fullBodyPath: fromReply.fullBodyPath ?? fromItem.fullBodyPath,
        fullBodyDataUrl: fromReply.fullBodyDataUrl ?? fromItem.fullBodyDataUrl,
        faceCloseupPath: fromReply.faceCloseupPath ?? fromItem.faceCloseupPath,
        faceCloseupDataUrl: fromReply.faceCloseupDataUrl ?? fromItem.faceCloseupDataUrl,
        missingReason: fromReply.missingReason ?? fromItem.missingReason,
      }
    : (fromReply ?? fromItem)!;
  return {
    ...base,
    fullBodyPath: replyOverrides?.fullBodyPath ?? base.fullBodyPath,
    fullBodyDataUrl: replyOverrides?.fullBodyDataUrl ?? base.fullBodyDataUrl,
    faceCloseupPath: replyOverrides?.facePath ?? base.faceCloseupPath,
    faceCloseupDataUrl: replyOverrides?.faceDataUrl ?? base.faceCloseupDataUrl,
  };
}

function itemVisualId(item: VisualTimelineItem): string {
  const rec = asRecord(item);
  return readString(rec, "visualId", "id", "pointId") ?? "";
}

function itemIsManual(side: NormalizedSide | null): boolean {
  if (!side) return false;
  return side.kind === "manual_photo" || side.restoreState === "manual_only";
}

function toHexByte(channel: number): string {
  const clamped = Math.max(0, Math.min(255, Math.round(channel <= 1 ? channel * 255 : channel)));
  return clamped.toString(16).padStart(2, "0");
}

function normalizeColor(raw: unknown): NormalizedColorValue | null {
  if (typeof raw === "string" && raw.trim()) {
    return { cssHex: raw.trim(), label: raw.trim() };
  }
  if (Array.isArray(raw) && raw.length >= 3 && raw.every((n) => typeof n === "number" && Number.isFinite(n))) {
    const [r, g, b, a] = raw as number[];
    const hasAlpha = typeof a === "number" && a < 0.999;
    const cssHex = `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}${hasAlpha ? toHexByte(a) : ""}`;
    const alphaText = hasAlpha ? ` (A ${Math.round((a <= 1 ? a : a / 255) * 100)}%)` : "";
    return { r, g, b, a, cssHex, label: `${cssHex.toUpperCase()}${alphaText}` };
  }
  const rec = asRecord(raw);
  if (!rec) return null;
  const r = readNumber(rec, "r");
  const g = readNumber(rec, "g");
  const b = readNumber(rec, "b");
  const a = readNumber(rec, "a");
  const explicitHex = readString(rec, "cssHex", "hex", "css");
  let cssHex = explicitHex ?? "";
  if (!cssHex && r !== null && g !== null && b !== null) {
    const alphaSuffix = a !== null && a < 0.999 ? toHexByte(a) : "";
    cssHex = `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}${alphaSuffix}`;
  }
  if (!cssHex) return null;
  const alphaText =
    a !== null && a < 0.999
      ? ` (A ${Math.round((a <= 1 ? a : a / 255) * 100)}%)`
      : "";
  return {
    r: r ?? undefined,
    g: g ?? undefined,
    b: b ?? undefined,
    a: a ?? undefined,
    cssHex,
    label: `${cssHex.toUpperCase()}${alphaText}`,
  };
}

function formatVec2(val: unknown): string | null {
  if (!Array.isArray(val) || val.length < 2) return null;
  const nums = val.filter((x): x is number => typeof x === "number" && Number.isFinite(x));
  if (nums.length < 2) return null;
  return `(${nums.map((n) => formatNumber(n)).join(", ")})`;
}

function formatMaterialTextureSide(
  rec: UnknownRecord,
  prefix: "before" | "after",
): string {
  const direct = rec[prefix];
  const directRec = asRecord(direct);
  if (directRec) {
    const path = readString(directRec, "path", "texturePath", "name", "textureName");
    const guid = readString(directRec, "textureGuid", "guid");
    const scale = formatVec2(directRec.scale);
    const offset = formatVec2(directRec.offset);
    const parts: string[] = [];
    if (path) parts.push(path.split("/").pop() ?? path);
    else if (guid) parts.push(`GUID:${guid.slice(0, 8)}`);
    if (scale) parts.push(`Scale ${scale}`);
    if (offset) parts.push(`Offset ${offset}`);
    if (parts.length > 0) return parts.join(" / ");
  }
  if (direct !== undefined) return formatAnyValue(direct);
  const path = readString(rec, `${prefix}Path`);
  const guid = readString(rec, `${prefix}Guid`);
  const scale = formatVec2(rec[`${prefix}Scale`]);
  const offset = formatVec2(rec[`${prefix}Offset`]);
  const parts: string[] = [];
  if (path) parts.push(path.split("/").pop() ?? path);
  else if (guid) parts.push(`GUID:${guid.slice(0, 8)}`);
  if (scale) parts.push(`Scale ${scale}`);
  if (offset) parts.push(`Offset ${offset}`);
  return parts.length > 0 ? parts.join(" / ") : "なし";
}

function formatAnyValue(value: unknown): string {
  if (value === null || value === undefined) return "なし";
  if (typeof value === "string") return value || "（空）";
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : value.toFixed(3).replace(/\.?0+$/, "");
  if (typeof value === "boolean") return value ? "有効" : "無効";
  const rec = asRecord(value);
  if (rec) {
    const name = readString(rec, "name", "textureName", "path", "guid");
    const scale = readString(rec, "scale");
    const offset = readString(rec, "offset");
    const parts = [name ?? JSON.stringify(rec)];
    if (scale) parts.push(`Scale ${scale}`);
    if (offset) parts.push(`Offset ${offset}`);
    return parts.join(" / ");
  }
  return String(value);
}

function normalizeStructuredDiff(raw: VisualStructuredDiff | null | undefined): NormalizedStructuredDiff | null {
  const rec = asRecord(raw);
  if (!rec) return null;

  const rawMaterials = Array.isArray(rec.materials) ? rec.materials : [];
  const materials: NormalizedMaterialDiff[] = rawMaterials.map((entry, idx) => {
    const m = asRecord(entry);
    const rawMeshSlots = Array.isArray(m?.meshSlots) ? m.meshSlots : [];
    const meshSlots = rawMeshSlots
      .map((slot) => {
        const s = asRecord(slot);
        const name = readString(s, "meshName", "mesh");
        const slotIdx = readNumber(s, "slotIndex", "slot");
        if (!name) return null;
        return { meshName: name, slotIndex: slotIdx ?? 0 };
      })
      .filter((x): x is { meshName: string; slotIndex: number } => x !== null);

    const meshName =
      readString(m, "meshName", "mesh", "rendererName") ?? meshSlots[0]?.meshName ?? null;
    const slotIndex =
      readNumber(m, "slotIndex", "slot", "materialSlot") ?? meshSlots[0]?.slotIndex ?? null;
    const materialPath = readString(m, "materialPath", "path");
    const materialName =
      readString(m, "materialName", "displayName", "name") ??
      materialPath?.split("/").pop() ??
      `Material #${idx + 1}`;
    const change = readString(m, "change", "changeKind") ?? "changed";
    const shaderChangeObj = asRecord(m?.shaderChange);
    const shaderBefore =
      readString(m, "shaderBefore") ?? readString(shaderChangeObj, "beforeName", "beforeGuid");
    const shaderAfter =
      readString(m, "shaderAfter") ?? readString(shaderChangeObj, "afterName", "afterGuid");
    const shaderName = readString(m, "shaderName", "shader") ?? shaderAfter ?? shaderBefore;
    const shaderVersionBefore =
      readString(m, "shaderVersionBefore") ?? readString(shaderChangeObj, "beforeVersion");
    const shaderVersionAfter =
      readString(m, "shaderVersionAfter") ?? readString(shaderChangeObj, "afterVersion");
    const unknownShader =
      readBool(m, "unknownShader", "isUnknownShader") ||
      readString(m, "shaderChangeKind") === "unknown" ||
      readString(shaderChangeObj, "changeKind") === "unknown";
    const sharedMeshes = readStringArray(m, "sharedMeshes", "sharedWithMeshes", "otherMeshes");
    const summaryLines = readStringArray(m, "summaryLines");
    const parseWarning = readString(m, "parseWarning");
    if (parseWarning && !summaryLines.includes(parseWarning)) {
      summaryLines.push(parseWarning);
    }

    const colorSources = [
      ...(Array.isArray(m?.colorChanges) ? m.colorChanges : []),
      ...(Array.isArray(m?.colors) ? m.colors : []),
    ];
    const colors: NormalizedColorChange[] = colorSources
      .map((item) => {
        const c = asRecord(item);
        if (!c) return null;
        const property = readString(c, "property", "propertyName", "name", "key") ?? "_Color";
        const label = readString(c, "displayName", "label") ?? property;
        return {
          property,
          label,
          before: normalizeColor(c.before),
          after: normalizeColor(c.after),
        };
      })
      .filter((x): x is NormalizedColorChange => x !== null && (x.before !== null || x.after !== null));

    const hasSplitNumChanges =
      (Array.isArray(m?.floatChanges) && m.floatChanges.length > 0) ||
      (Array.isArray(m?.intChanges) && m.intChanges.length > 0);
    const numSources = [
      ...(Array.isArray(m?.floatChanges) ? m.floatChanges : []),
      ...(Array.isArray(m?.intChanges) ? m.intChanges : []),
      ...(!hasSplitNumChanges && Array.isArray(m?.numberChanges) ? m.numberChanges : []),
      ...(Array.isArray(m?.numbers) ? m.numbers : []),
      ...(Array.isArray(m?.floats) ? m.floats : []),
      ...(Array.isArray(m?.ints) ? m.ints : []),
    ];
    const numbers: NormalizedNumericChange[] = numSources
      .map((item) => {
        const n = asRecord(item);
        if (!n) return null;
        const property = readString(n, "property", "propertyName", "name", "key") ?? "value";
        const label = readString(n, "displayName", "label") ?? property;
        const before = readNumber(n, "before");
        const after = readNumber(n, "after");
        const explicitDelta = readNumber(n, "delta");
        const delta =
          explicitDelta ?? (before !== null && after !== null ? after - before : null);
        return { property, label, before, after, delta };
      })
      .filter((x): x is NormalizedNumericChange => x !== null);

    const hasTextureChanges = Array.isArray(m?.textureChanges) && m.textureChanges.length > 0;
    const texSources = [
      ...(Array.isArray(m?.textureChanges) ? m.textureChanges : []),
      ...(!hasTextureChanges && Array.isArray(m?.textureSlotChanges) ? m.textureSlotChanges : []),
      ...(Array.isArray(m?.textureSlots) ? m.textureSlots : []),
      ...(Array.isArray(m?.textures) ? m.textures : []),
      ...(Array.isArray(m?.texEnvs) ? m.texEnvs : []),
    ];
    const textureSlots: NormalizedTextureSlotChange[] = texSources
      .map((item) => {
        const t = asRecord(item);
        if (!t) return null;
        const property = readString(t, "property", "propertyName", "slot", "name", "key") ?? "_MainTex";
        const label = readString(t, "displayName", "label") ?? property;
        return {
          property,
          label,
          before: formatMaterialTextureSide(t, "before"),
          after: formatMaterialTextureSide(t, "after"),
        };
      })
      .filter((x): x is NormalizedTextureSlotChange => x !== null);

    const rawPropsSource = Array.isArray(m?.rawProperties) ? m.rawProperties : [];
    const rawProperties: NormalizedRawPropChange[] = rawPropsSource
      .map((item) => {
        const p = asRecord(item);
        if (!p) return null;
        const property = readString(p, "property", "name", "key") ?? "unknown";
        return {
          property,
          before: formatAnyValue(p.before),
          after: formatAnyValue(p.after),
        };
      })
      .filter((x): x is NormalizedRawPropChange => x !== null);

    return {
      key: `${meshName ?? ""}:${slotIndex ?? ""}:${materialPath ?? materialName}:${idx}`,
      meshName,
      slotIndex,
      meshSlots,
      materialName,
      materialPath,
      change,
      shaderName,
      shaderBefore,
      shaderAfter,
      shaderVersionBefore,
      shaderVersionAfter,
      unknownShader,
      sharedMeshes,
      colors,
      numbers,
      textureSlots,
      rawProperties,
      summaryLines,
    };
  });

  const rawTextures = Array.isArray(rec.textures) ? rec.textures : [];
  const textures: NormalizedTextureDiff[] = rawTextures.map((entry, idx) => {
    const t = asRecord(entry);
    const path = readString(t, "texturePath", "path", "assetPath") ?? `Texture #${idx + 1}`;
    const name = readString(t, "displayName", "name", "textureName") ?? path.split("/").pop() ?? path;

    const deltaSource =
      (Array.isArray(t?.importSettingChanges) ? t.importSettingChanges : null) ??
      (Array.isArray(t?.importSettingsChanges) ? t.importSettingsChanges : null) ??
      (Array.isArray(t?.importerDeltas) ? t.importerDeltas : null) ??
      (Array.isArray(t?.importerChanges) ? t.importerChanges : null) ??
      (Array.isArray(t?.settingsChanges) ? t.settingsChanges : null) ??
      [];

    const importerDeltas: NormalizedImporterDelta[] = deltaSource
      .map((item) => {
        const d = asRecord(item);
        if (!d) return null;
        const field = readString(d, "field", "key", "setting", "name") ?? "setting";
        return {
          field,
          before: formatAnyValue(d.before),
          after: formatAnyValue(d.after),
        };
      })
      .filter((x): x is NormalizedImporterDelta => x !== null);

    const rawKind = (readString(t, "changeKind", "kind", "change") ?? "changed").toLowerCase();
    const contentChanged = readBool(t, "contentChanged");
    const shaBefore = readString(t, "sha256Before", "leftSha256");
    const shaAfter = readString(t, "sha256After", "rightSha256");
    const hasContentDiff = contentChanged || Boolean(shaBefore && shaAfter && shaBefore !== shaAfter);
    const hasImportDiff = importerDeltas.length > 0;

    let changeKind: NormalizedTextureDiff["changeKind"] = "changed";
    if (rawKind === "added") changeKind = "added";
    else if (rawKind === "deleted" || rawKind === "removed") changeKind = "deleted";
    else if (rawKind === "content_and_importer" || rawKind === "both") {
      changeKind = "content_and_importer";
    } else if (
      rawKind === "content_overwritten" ||
      rawKind === "overwritten" ||
      rawKind === "content_changed" ||
      rawKind === "same_name_overwrite"
    ) {
      changeKind = hasImportDiff ? "content_and_importer" : "content_overwritten";
    } else if (
      rawKind === "importer_only" ||
      rawKind === "import_settings_only" ||
      rawKind === "meta_only"
    ) {
      changeKind = "importer_only";
    } else if (hasContentDiff && hasImportDiff) {
      changeKind = "content_and_importer";
    } else if (hasContentDiff) {
      changeKind = "content_overwritten";
    } else if (hasImportDiff) {
      changeKind = "importer_only";
    }

    const originalAvail = t?.originalSizeCompareAvailable;
    const isThumbnailOnly =
      t?.isThumbnailOnly === false || originalAvail === true ? false : true;

    return {
      key: `${path}:${idx}`,
      name,
      path,
      changeKind,
      beforeThumbPath: readString(t, "thumbBeforePath", "beforeThumbPath", "beforeThumbCachePath", "leftThumbnailRef"),
      beforeThumbDataUrl: readString(t, "thumbBeforeDataUrl", "beforeThumbDataUrl"),
      afterThumbPath: readString(t, "thumbAfterPath", "afterThumbPath", "afterThumbCachePath", "rightThumbnailRef"),
      afterThumbDataUrl: readString(t, "thumbAfterDataUrl", "afterThumbDataUrl"),
      isThumbnailOnly,
      importerDeltas,
      usedByMaterials: readStringArray(t, "usedByMaterials"),
    };
  });

  const rawShaders = Array.isArray(rec.shaders) ? rec.shaders : [];
  const shaders: NormalizedShaderDiff[] = rawShaders.map((entry, idx) => {
    const s = asRecord(entry);
    const materialPath = readString(s, "materialPath", "path");
    const shaderName = readString(s, "shaderName");
    const targetName =
      readString(s, "materialName", "targetName", "name") ??
      shaderName ??
      readString(s, "afterName", "beforeName") ??
      materialPath?.split("/").pop() ??
      `Shader #${idx + 1}`;
    const rawKind = (readString(s, "changeKind", "kind", "change") ?? "changed").toLowerCase();
    const changeKind: NormalizedShaderDiff["changeKind"] =
      rawKind === "swapped" ||
      rawKind === "shader_swapped" ||
      rawKind === "replaced" ||
      rawKind === "reference_changed"
        ? "swapped"
        : rawKind === "version_changed" ||
            rawKind === "updated" ||
            rawKind === "version_updated" ||
            rawKind === "same_shader_updated"
          ? "version_changed"
          : "changed";
    return {
      key: `${materialPath ?? targetName}:${idx}`,
      targetName,
      materialPath,
      changeKind,
      beforeName: readString(s, "beforeName", "beforeShaderName") ?? shaderName ?? "不明",
      afterName: readString(s, "afterName", "afterShaderName") ?? shaderName ?? "不明",
      beforeVersion: readString(s, "beforeVersion", "beforeShaderVersion") ?? "不明",
      afterVersion: readString(s, "afterVersion", "afterShaderVersion") ?? "不明",
      affectedMaterials: readStringArray(s, "affectedMaterials"),
      ambiguousCause: readBool(s, "ambiguousCause", "compoundChange", "hasCompoundChanges"),
    };
  });

  return {
    materials,
    textures,
    shaders,
    summaryHighlights: readStringArray(rec, "summaryHighlights"),
    unstructuredChanges: readStringArray(rec, "unstructuredChanges"),
    incompleteReason: readString(rec, "incompleteReason"),
  };
}

function formatNumber(val: number | null): string {
  if (val === null) return "なし";
  return Number.isInteger(val) ? String(val) : val.toFixed(3).replace(/\.?0+$/, "");
}

const HSVG_PROPERTIES = new Set(["_MainTexHSVG", "_Main2ndTexHSVG", "_Main3rdTexHSVG"]);
const HSVG_COMPONENTS: ReadonlyArray<{ key: "r" | "g" | "b" | "a"; label: string }> = [
  { key: "r", label: "色相" },
  { key: "g", label: "彩度" },
  { key: "b", label: "明度" },
  { key: "a", label: "ガンマ" },
];

function formatVectorNumber(val: number, digits = 2): string {
  if (Object.is(val, -0) || Math.abs(val) < 1e-9) return "0";
  if (Number.isInteger(val)) return String(val);
  return val.toFixed(digits).replace(/\.?0+$/, "");
}

function formatVectorPair(before: number | undefined, after: number | undefined): [string, string] {
  if (before === undefined || after === undefined) {
    return [
      before === undefined ? "なし" : formatVectorNumber(before, 2),
      after === undefined ? "なし" : formatVectorNumber(after, 2),
    ];
  }
  for (const digits of [2, 3, 4, 5, 6]) {
    const b = formatVectorNumber(before, digits);
    const a = formatVectorNumber(after, digits);
    if (b !== a) return [b, a];
  }
  return [String(before), String(after)];
}

/** Issue #142: _MainTexHSVG 等の 4 成分色調補正を生の数値差分で表示する。生値が無い過去記録は null。 */
function formatHsvgChanges(c: NormalizedColorChange): string[] | null {
  if (!HSVG_PROPERTIES.has(c.property)) return null;
  const hasBefore = c.before != null && typeof c.before.r === "number";
  const hasAfter = c.after != null && typeof c.after.r === "number";
  if (!hasBefore && !hasAfter) return null;

  const lines: string[] = [];
  for (const comp of HSVG_COMPONENTS) {
    const b = hasBefore ? c.before![comp.key] : undefined;
    const a = hasAfter ? c.after![comp.key] : undefined;
    if (b === undefined && a === undefined) continue;
    if (b !== undefined && a !== undefined && Math.abs(b - a) <= 1e-6) continue;
    const [bText, aText] = formatVectorPair(b, a);
    lines.push(`${comp.label} ${bText} → ${aText}`);
  }
  if (lines.length === 0) {
    for (const comp of HSVG_COMPONENTS) {
      const b = hasBefore ? c.before![comp.key] : undefined;
      const a = hasAfter ? c.after![comp.key] : undefined;
      if (b !== undefined || a !== undefined) {
        const [bText, aText] = formatVectorPair(b, a);
        lines.push(`${comp.label} ${bText} → ${aText}`);
      }
    }
  }
  return lines;
}

function formatDelta(val: number | null): string | null {
  if (val === null || Math.abs(val) < 1e-6) return null;
  const formatted = Number.isInteger(val) ? String(Math.abs(val)) : Math.abs(val).toFixed(3).replace(/\.?0+$/, "");
  return val > 0 ? `+${formatted}` : `-${formatted}`;
}

function changeBadgeText(change: string): string {
  switch (change) {
    case "added":
      return "追加";
    case "deleted":
    case "removed":
      return "削除";
    default:
      return "変更";
  }
}

function textureChangeBadge(kind: NormalizedTextureDiff["changeKind"]): { text: string; strong: boolean } {
  switch (kind) {
    case "content_overwritten":
      return { text: "同名で内容を上書き", strong: true };
    case "importer_only":
      return { text: "インポート設定のみ変更", strong: false };
    case "content_and_importer":
      return { text: "内容とインポート設定を変更", strong: true };
    case "added":
      return { text: "追加", strong: false };
    case "deleted":
      return { text: "削除", strong: false };
    default:
      return { text: "変更", strong: false };
  }
}

function shaderChangeLabel(kind: NormalizedShaderDiff["changeKind"]): string {
  switch (kind) {
    case "swapped":
      return "シェーダー差し替え";
    case "version_changed":
      return "バージョン変更";
    default:
      return "シェーダー変更";
  }
}

function formatOptionLabel(item: VisualTimelineItem): string {
  const side = normalizeItem(item);
  if (!side) return "不明な時点";
  const date = side.capturedAt ? formatHistoryDate(side.capturedAt) : "日時不明";
  const kind = itemIsManual(side) ? "お気に入り写真" : side.reason ? historyReasonLabel(side.reason) : "自動撮影";
  const gen = side.generation && side.generation > 0 ? ` · 世代 ${side.generation}` : "";
  const note = side.note ? ` — ${side.note.slice(0, 24)}` : "";
  return `${date} · ${kind}${gen}${note}`;
}

function MissingSideCard({
  sideLabel,
  side,
  angle,
}: {
  sideLabel: string;
  side: NormalizedSide | null;
  angle: VisualAngle;
}) {
  const angleText = angle === "face_closeup" ? "顔アップ" : "全身";
  const reason =
    side?.missingReason ??
    (side
      ? `この時点の${angleText}画像は記録されていません（未撮影・撮影失敗・撮影後にファイルが変更された場合など）。別の時点の画像は流用しません。`
      : `${sideLabel}の比較時点が選択されていません。`);

  return (
    <div className="lhv-missing-card" role="status">
      <div className="lhv-missing-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24">
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M3 16l5-5 4 4 3-3 6 5" />
          <path d="M4 4l16 16" />
        </svg>
      </div>
      <p className="lhv-missing-title">{sideLabel}：{angleText}画像なし</p>
      <p className="lhv-missing-reason">{reason}</p>
      {side?.capturedAt && (
        <p className="meta">
          記録日時: {formatHistoryDate(side.capturedAt)}
          {side.restoreState || side.pointStatus === "missing"
            ? ` ・ ${safeRestoreStateLabel(side.restoreState, side.pointStatus)}`
            : ""}
        </p>
      )}
    </div>
  );
}

export function HistoryCompareView({
  items,
  leftId,
  rightId,
  onChangeLeft,
  onChangeRight,
  onSelectPair,
  compareReply,
  loading = false,
  error = null,
  angle: controlledAngle,
  onChangeAngle,
  onRestorePoint,
  onClose: _onClose,
  avatarName,
}: HistoryCompareViewProps) {
  const [internalAngle, setInternalAngle] = useState<"full_body" | "face_closeup">(
    controlledAngle === "face_closeup" ? "face_closeup" : "full_body",
  );
  const angle: "full_body" | "face_closeup" =
    controlledAngle === "face_closeup"
      ? "face_closeup"
      : controlledAngle === "full_body"
        ? "full_body"
        : internalAngle;
  const setAngle = useCallback(
    (next: "full_body" | "face_closeup") => {
      setInternalAngle(next);
      onChangeAngle?.(next);
    },
    [onChangeAngle],
  );

  const [compareMode, setCompareMode] = useState<CompareMode>("slider");
  const [sliderPos, setSliderPos] = useState<number>(50);
  const [zoom, setZoom] = useState<ZoomTransform>({ scale: 1, tx: 0, ty: 0 });
  const [draggingSlider, setDraggingSlider] = useState(false);
  const [panning, setPanning] = useState(false);

  const sliderStageRef = useRef<HTMLDivElement>(null);
  const leftViewportRef = useRef<HTMLDivElement>(null);
  const rightViewportRef = useRef<HTMLDivElement>(null);
  const panOriginRef = useRef<{ x: number; y: number; tx: number; ty: number } | null>(null);

  // Chronological sorting (oldest -> newest) for quick comparison shortcuts.
  const orderedAutoItems = useMemo(() => {
    const autoOnly = items.filter((item) => !itemIsManual(normalizeItem(item)));
    return [...autoOnly].sort((a, b) => {
      const ta = Date.parse(normalizeItem(a)?.capturedAt ?? "") || 0;
      const tb = Date.parse(normalizeItem(b)?.capturedAt ?? "") || 0;
      return ta - tb;
    });
  }, [items]);

  const itemById = useMemo(() => {
    const map = new Map<string, VisualTimelineItem>();
    for (const item of items) {
      const id = itemVisualId(item);
      if (id) map.set(id, item);
    }
    return map;
  }, [items]);

  const leftTimelineItem = leftId ? itemById.get(leftId) ?? null : null;
  const rightTimelineItem = rightId ? itemById.get(rightId) ?? null : null;

  const replyRec = asRecord(compareReply);
  const replyLeftId = compareReply?.left ? itemVisualId(compareReply.left) : null;
  const replyRightId = compareReply?.right ? itemVisualId(compareReply.right) : null;
  const isResultStale =
    Boolean(loading) ||
    (compareReply != null &&
      (replyLeftId !== leftId || replyRightId !== rightId));
  const isReplyMatchingSelection =
    compareReply != null &&
    replyLeftId === leftId &&
    replyRightId === rightId;

  const displayedLeftRestoreItem = isResultStale
    ? null
    : isReplyMatchingSelection && compareReply
      ? (replyLeftId ? itemById.get(replyLeftId) : null) ?? compareReply.left
      : leftTimelineItem;
  const displayedRightRestoreItem = isResultStale
    ? null
    : isReplyMatchingSelection && compareReply
      ? (replyRightId ? itemById.get(replyRightId) : null) ?? compareReply.right
      : rightTimelineItem;

  const leftSide = useMemo(
    () =>
      mergeSide(replyRec?.left, leftTimelineItem, {
        fullBodyPath: readString(replyRec, "leftFullBodyPath"),
        fullBodyDataUrl: readString(replyRec, "leftFullBodyDataUrl"),
        facePath: readString(replyRec, "leftFacePath"),
        faceDataUrl: readString(replyRec, "leftFaceDataUrl"),
      }),
    [replyRec, leftTimelineItem],
  );
  const rightSide = useMemo(
    () =>
      mergeSide(replyRec?.right, rightTimelineItem, {
        fullBodyPath: readString(replyRec, "rightFullBodyPath"),
        fullBodyDataUrl: readString(replyRec, "rightFullBodyDataUrl"),
        facePath: readString(replyRec, "rightFacePath"),
        faceDataUrl: readString(replyRec, "rightFaceDataUrl"),
      }),
    [replyRec, rightTimelineItem],
  );

  const leftSrc = safeResolveSrc(
    angle === "face_closeup" ? leftSide?.faceCloseupPath : leftSide?.fullBodyPath,
    angle === "face_closeup" ? leftSide?.faceCloseupDataUrl : leftSide?.fullBodyDataUrl,
  );
  const rightSrc = safeResolveSrc(
    angle === "face_closeup" ? rightSide?.faceCloseupPath : rightSide?.fullBodyPath,
    angle === "face_closeup" ? rightSide?.faceCloseupDataUrl : rightSide?.fullBodyDataUrl,
  );

  // Reset pan/zoom when switching angle or compared points.
  useEffect(() => {
    setZoom({ scale: 1, tx: 0, ty: 0 });
  }, [angle, leftId, rightId]);

  const applyPair = useCallback(
    (nextLeft: string, nextRight: string) => {
      if (onSelectPair) {
        onSelectPair(nextLeft, nextRight);
      } else {
        onChangeLeft(nextLeft);
        onChangeRight(nextRight);
      }
    },
    [onChangeLeft, onChangeRight, onSelectPair],
  );

  // Quick shortcut targets (auto-capture only so fixed framing is preserved).
  const shortcutTargets = useMemo(() => {
    if (orderedAutoItems.length < 2) {
      return { prev: null, initial: null, latest: null };
    }
    const oldestId = itemVisualId(orderedAutoItems[0]);
    const newestId = itemVisualId(orderedAutoItems[orderedAutoItems.length - 1]);
    const prevOfNewestId = itemVisualId(orderedAutoItems[orderedAutoItems.length - 2]);

    const rightIdx = rightId
      ? orderedAutoItems.findIndex((item) => itemVisualId(item) === rightId)
      : -1;
    const prevTarget =
      rightIdx > 0
        ? { left: itemVisualId(orderedAutoItems[rightIdx - 1]), right: itemVisualId(orderedAutoItems[rightIdx]) }
        : { left: prevOfNewestId, right: newestId };

    const effectiveRightForInitial = rightId && rightId !== oldestId ? rightId : newestId;
    const initialTarget =
      oldestId !== effectiveRightForInitial ? { left: oldestId, right: effectiveRightForInitial } : null;

    const effectiveLeftForLatest = leftId && leftId !== newestId ? leftId : prevOfNewestId;
    const latestTarget =
      effectiveLeftForLatest !== newestId ? { left: effectiveLeftForLatest, right: newestId } : null;

    return { prev: prevTarget, initial: initialTarget, latest: latestTarget };
  }, [orderedAutoItems, leftId, rightId]);

  // Honest warning banners derived from both side metadata and backend compare reply.
  const warnings = useMemo(() => {
    const messages: string[] = [];
    const addUnique = (msg: string) => {
      if (msg && !messages.includes(msg)) messages.push(msg);
    };

    const framingDiff =
      readBool(replyRec, "framingRevisionDiff", "framingMismatch") ||
      (leftSide?.framingRevision !== null &&
        rightSide?.framingRevision !== null &&
        leftSide?.framingRevision !== undefined &&
        rightSide?.framingRevision !== undefined &&
        leftSide.framingRevision !== rightSide.framingRevision);
    if (framingDiff) addUnique(WARNING_FRAMING);

    const evalDiff =
      readBool(replyRec, "evalModeDiff", "evalModeMismatch", "autoDiffExcluded") ||
      (Boolean(leftSide?.evalMode) &&
        Boolean(rightSide?.evalMode) &&
        leftSide?.evalMode !== rightSide?.evalMode);
    if (evalDiff) addUnique(WARNING_EVAL_MODE);

    const specDiff =
      readBool(replyRec, "captureSpecDiff", "unityVersionDiff", "conditionMismatch") ||
      (Boolean(leftSide?.captureSpecVersion) &&
        Boolean(rightSide?.captureSpecVersion) &&
        leftSide?.captureSpecVersion !== rightSide?.captureSpecVersion) ||
      (Boolean(leftSide?.unityVersion) &&
        Boolean(rightSide?.unityVersion) &&
        leftSide?.unityVersion !== rightSide?.unityVersion);
    if (specDiff) addUnique(WARNING_CAPTURE_SPEC);

    const hasManual =
      readBool(replyRec, "manualPhotoInvolved", "hasManualPhoto") ||
      itemIsManual(leftSide) ||
      itemIsManual(rightSide);
    if (hasManual) addUnique(WARNING_MANUAL_PHOTO);

    for (const extra of readStringArray(replyRec, "warnings", "missingSideReasons")) {
      addUnique(extra);
    }

    return messages;
  }, [replyRec, leftSide, rightSide]);

  const evalModeExcluded = warnings.includes(WARNING_EVAL_MODE) || readBool(replyRec, "autoDiffExcluded");

  const structuredDiff = useMemo(() => {
    const rawDiff =
      (replyRec?.structuredDiff as VisualStructuredDiff | null | undefined) ??
      (replyRec?.diff as VisualStructuredDiff | null | undefined) ??
      (replyRec?.settingsDiff as VisualStructuredDiff | null | undefined);
    return normalizeStructuredDiff(rawDiff);
  }, [replyRec]);

  // Slider pointer drag handling.
  const updateSliderFromClientX = useCallback((clientX: number) => {
    const stage = sliderStageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    setSliderPos(Math.max(0, Math.min(100, pct)));
  }, []);

  const handleSliderPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setDraggingSlider(true);
    updateSliderFromClientX(event.clientX);
  };

  const handleSliderPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingSlider) return;
    updateSliderFromClientX(event.clientX);
  };

  const handleSliderPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingSlider) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setDraggingSlider(false);
  };

  // Synced zoom/pan helpers (1x..6x).
  const setZoomScale = useCallback((nextScale: number) => {
    const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(nextScale * 100) / 100));
    setZoom((prev) => {
      if (clamped <= 1) return { scale: 1, tx: 0, ty: 0 };
      const ratio = clamped / prev.scale;
      return {
        scale: clamped,
        tx: prev.tx * ratio,
        ty: prev.ty * ratio,
      };
    });
  }, []);

  const resetZoom = useCallback(() => {
    setZoom({ scale: 1, tx: 0, ty: 0 });
  }, []);

  // Attach non-passive wheel listeners to both side-by-side viewports for smooth synced zoom.
  useEffect(() => {
    if (compareMode !== "side_by_side") return;
    const elements = [leftViewportRef.current, rightViewportRef.current].filter(
      (el): el is HTMLDivElement => el !== null,
    );
    if (elements.length === 0) return;

    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const target = event.currentTarget as HTMLDivElement;
      const rect = target.getBoundingClientRect();
      const cx = event.clientX - rect.left - rect.width / 2;
      const cy = event.clientY - rect.top - rect.height / 2;
      const factor = event.deltaY < 0 ? 1.18 : 1 / 1.18;

      setZoom((prev) => {
        const nextScale = Math.max(
          MIN_ZOOM,
          Math.min(MAX_ZOOM, Math.round(prev.scale * factor * 100) / 100),
        );
        if (nextScale <= 1) return { scale: 1, tx: 0, ty: 0 };
        const ratio = nextScale / prev.scale;
        return {
          scale: nextScale,
          tx: cx - (cx - prev.tx) * ratio,
          ty: cy - (cy - prev.ty) * ratio,
        };
      });
    };

    for (const el of elements) {
      el.addEventListener("wheel", onWheel, { passive: false });
    }
    return () => {
      for (const el of elements) {
        el.removeEventListener("wheel", onWheel);
      }
    };
  }, [compareMode, leftSrc, rightSrc]);

  const handlePanStart = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || zoom.scale <= 1) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setPanning(true);
    panOriginRef.current = { x: event.clientX, y: event.clientY, tx: zoom.tx, ty: zoom.ty };
  };

  const handlePanMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!panning || !panOriginRef.current) return;
    const dx = event.clientX - panOriginRef.current.x;
    const dy = event.clientY - panOriginRef.current.y;
    setZoom((prev) => ({
      ...prev,
      tx: panOriginRef.current ? panOriginRef.current.tx + dx : prev.tx,
      ty: panOriginRef.current ? panOriginRef.current.ty + dy : prev.ty,
    }));
  };

  const handlePanEnd = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!panning) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setPanning(false);
    panOriginRef.current = null;
  };

  const handleViewportDoubleClick = () => {
    if (zoom.scale > 1.05) {
      resetZoom();
    } else {
      setZoomScale(2.5);
    }
  };

  const totalDiffCount = structuredDiff
    ? structuredDiff.materials.length + structuredDiff.textures.length + structuredDiff.shaders.length
    : 0;

  const canRenderSliderOverlay = Boolean(leftSrc && rightSrc);

  return (
    <section className="lhv-compare" aria-label={avatarName ? `2 時点比較 ${avatarName}` : "2 時点比較"}>
      <header className="lhv-compare-head">
        <div className="lhv-compare-controls">
          <div className="lhv-point-selectors">
            <label className="lhv-select-field">
              <span>左の時点</span>
              <select
                className="select-control"
                aria-label="左の比較時点"
                value={leftId ?? ""}
                onChange={(e) => onChangeLeft(e.target.value)}
              >
                {items.length === 0 && <option value="">選択できる履歴がありません</option>}
                {items.map((item) => {
                  const id = itemVisualId(item);
                  return (
                    <option key={id} value={id}>
                      {formatOptionLabel(item)}
                    </option>
                  );
                })}
              </select>
            </label>

            <button
              type="button"
              className="button secondary lhv-swap-btn"
              disabled={!leftId || !rightId || leftId === rightId}
              onClick={() => {
                if (leftId && rightId) applyPair(rightId, leftId);
              }}
              title="左右の時点を入れ替える"
              aria-label="左右の時点を入れ替える"
            >
              ⇄
            </button>

            <label className="lhv-select-field">
              <span>右の時点</span>
              <select
                className="select-control"
                aria-label="右の比較時点"
                value={rightId ?? ""}
                onChange={(e) => onChangeRight(e.target.value)}
              >
                {items.length === 0 && <option value="">選択できる履歴がありません</option>}
                {items.map((item) => {
                  const id = itemVisualId(item);
                  return (
                    <option key={id} value={id}>
                      {formatOptionLabel(item)}
                    </option>
                  );
                })}
              </select>
            </label>
          </div>

          <div className="lhv-compare-toolbar-row">
            <div className="lhv-mode-toggles">
              <div className="segment-control" role="group" aria-label="比較モード">
                <button
                  type="button"
                  className="segment-button"
                  aria-pressed={compareMode === "slider"}
                  onClick={() => setCompareMode("slider")}
                >
                  スライダー
                </button>
                <button
                  type="button"
                  className="segment-button"
                  aria-pressed={compareMode === "side_by_side"}
                  onClick={() => setCompareMode("side_by_side")}
                >
                  左右並列
                </button>
              </div>

              <div className="segment-control" role="group" aria-label="表示アングル">
                <button
                  type="button"
                  className="segment-button"
                  aria-pressed={angle === "full_body"}
                  onClick={() => setAngle("full_body")}
                >
                  全身
                </button>
                <button
                  type="button"
                  className="segment-button"
                  aria-pressed={angle === "face_closeup"}
                  onClick={() => setAngle("face_closeup")}
                >
                  顔アップ
                </button>
              </div>

              <select
                className="select-control lhv-preset-select"
                aria-label="比較のクイック切替"
                value=""
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === "prev" && shortcutTargets.prev) {
                    applyPair(shortcutTargets.prev.left, shortcutTargets.prev.right);
                  } else if (v === "initial" && shortcutTargets.initial) {
                    applyPair(shortcutTargets.initial.left, shortcutTargets.initial.right);
                  } else if (v === "latest" && shortcutTargets.latest) {
                    applyPair(shortcutTargets.latest.left, shortcutTargets.latest.right);
                  }
                }}
              >
                <option value="">比較先を変更…</option>
                <option value="prev" disabled={!shortcutTargets.prev}>直前と比較</option>
                <option value="initial" disabled={!shortcutTargets.initial}>初期状態と比較</option>
                <option value="latest" disabled={!shortcutTargets.latest}>最新と比較</option>
              </select>
            </div>

            {onRestorePoint && (
              <div className="lhv-restore-actions">
                {isResultStale && (
                  <span className="meta lhv-compare-stale-note" role="status">
                    比較データを読み込み中…
                  </span>
                )}
                <button
                  type="button"
                  className="button secondary"
                  disabled={isResultStale || !displayedLeftRestoreItem}
                  onClick={() => displayedLeftRestoreItem && onRestorePoint(displayedLeftRestoreItem)}
                >
                  {displayedLeftRestoreItem
                    ? visualRestoreActionLabel(displayedLeftRestoreItem, "左")
                    : "左を別フォルダへ復元…"}
                </button>
                <button
                  type="button"
                  className="button secondary"
                  disabled={isResultStale || !displayedRightRestoreItem}
                  onClick={() => displayedRightRestoreItem && onRestorePoint(displayedRightRestoreItem)}
                >
                  {displayedRightRestoreItem
                    ? visualRestoreActionLabel(displayedRightRestoreItem, "右")
                    : "右を別フォルダへ復元…"}
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {error && (
        <div className="lhv-warning-banner is-error" role="alert">
          <span className="badge unity-inspect-stop">読み込み失敗</span>
          <span>{error}</span>
        </div>
      )}

      {warnings.length > 0 && (
        <div className="lhv-warnings" role="status" aria-label="比較時の注意">
          {warnings.map((msg) => (
            <div key={msg} className="lhv-warning-banner">
              <span className="badge lhv-warn-label">注意</span>
              <span>{msg}</span>
            </div>
          ))}
        </div>
      )}

      {loading && (
        <p className="meta lhv-loading-note" role="status">
          2 時点の比較データを読み込んでいます…
        </p>
      )}

      {/* Visual comparison viewport */}
      <div className={`lhv-stage-wrap ${angle === "face_closeup" ? "is-face" : "is-body"}`}>
        {compareMode === "slider" ? (
          canRenderSliderOverlay ? (
            <div className="lhv-slider-container">
              <div
                ref={sliderStageRef}
                className={`lhv-slider-stage ${angle === "face_closeup" ? "is-face" : "is-body"}${draggingSlider ? " is-dragging" : ""}`}
                onPointerDown={handleSliderPointerDown}
                onPointerMove={handleSliderPointerMove}
                onPointerUp={handleSliderPointerUp}
                onPointerCancel={handleSliderPointerUp}
              >
                {/* Right base image */}
                <img
                  className="lhv-slider-img lhv-slider-img-right"
                  src={rightSrc ?? undefined}
                  alt={`右: ${rightSide?.capturedAt ? formatHistoryDate(rightSide.capturedAt) : ""}`}
                  draggable={false}
                />

                {/* Left overlaid image clipped by slider position */}
                <img
                  className="lhv-slider-img lhv-slider-img-left"
                  style={{ clipPath: `inset(0 ${100 - sliderPos}% 0 0)` }}
                  src={leftSrc ?? undefined}
                  alt={`左: ${leftSide?.capturedAt ? formatHistoryDate(leftSide.capturedAt) : ""}`}
                  draggable={false}
                />

                <div className="lhv-stage-label is-left">
                  <strong>左</strong>
                  {leftSide?.capturedAt && <span>{formatHistoryDate(leftSide.capturedAt)}</span>}
                  {leftSide?.evalMode && <span className="badge">{safeEvalModeLabel(leftSide.evalMode)}</span>}
                </div>
                <div className="lhv-stage-label is-right">
                  <strong>右</strong>
                  {rightSide?.capturedAt && <span>{formatHistoryDate(rightSide.capturedAt)}</span>}
                  {rightSide?.evalMode && <span className="badge">{safeEvalModeLabel(rightSide.evalMode)}</span>}
                </div>

                <div
                  className="lhv-slider-divider"
                  style={{ left: `${sliderPos}%` }}
                  aria-hidden="true"
                >
                  <span className="lhv-slider-handle">⇔</span>
                </div>
              </div>

              <div className="lhv-slider-bar">
                <span className="meta">左</span>
                <input
                  className="lhv-slider-range"
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={Math.round(sliderPos)}
                  aria-label="比較スライダー"
                  onChange={(e) => setSliderPos(Number(e.target.value))}
                />
                <span className="meta">右</span>
                <span className="lhv-slider-pct">{Math.round(sliderPos)}%</span>
              </div>
            </div>
          ) : (
            <div className="lhv-slider-missing-fallback">
              <p className="meta">
                片方または両方の画像がないため、重ね合わせスライダーは表示できません。存在する側の画像と設定差分のみ表示します。
              </p>
              <div className="lhv-side-grid">
                <div className="lhv-side-panel">
                  <div className="lhv-side-panel-head">
                    <strong>左</strong>
                    {leftSide?.capturedAt && <span className="meta">{formatHistoryDate(leftSide.capturedAt)}</span>}
                    {(leftSide?.restoreState || leftSide?.pointStatus === "missing") && (
                      <span className="badge">
                        {safeRestoreStateLabel(leftSide?.restoreState, leftSide?.pointStatus)}
                      </span>
                    )}
                  </div>
                  <div className={`lhv-static-frame ${angle === "face_closeup" ? "is-face" : "is-body"}`}>
                    {leftSrc ? (
                      <img src={leftSrc} alt="左のアバター画像" draggable={false} />
                    ) : (
                      <MissingSideCard sideLabel="左" side={leftSide} angle={angle} />
                    )}
                  </div>
                </div>

                <div className="lhv-side-panel">
                  <div className="lhv-side-panel-head">
                    <strong>右</strong>
                    {rightSide?.capturedAt && <span className="meta">{formatHistoryDate(rightSide.capturedAt)}</span>}
                    {(rightSide?.restoreState || rightSide?.pointStatus === "missing") && (
                      <span className="badge">
                        {safeRestoreStateLabel(rightSide?.restoreState, rightSide?.pointStatus)}
                      </span>
                    )}
                  </div>
                  <div className={`lhv-static-frame ${angle === "face_closeup" ? "is-face" : "is-body"}`}>
                    {rightSrc ? (
                      <img src={rightSrc} alt="右のアバター画像" draggable={false} />
                    ) : (
                      <MissingSideCard sideLabel="右" side={rightSide} angle={angle} />
                    )}
                  </div>
                </div>
              </div>
            </div>
          )
        ) : (
          <div className="lhv-side-container">
            <div className="lhv-zoom-bar">
              <span className="meta">連動ズーム · ホイール拡大・ドラッグ移動・ダブルクリック切替</span>
              <div className="lhv-zoom-controls" role="group" aria-label="連動ズーム操作">
                {ZOOM_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className="button secondary"
                    aria-pressed={Math.abs(zoom.scale - preset) < 0.05}
                    onClick={() => setZoomScale(preset)}
                  >
                    {preset * 100}%
                  </button>
                ))}
                <button
                  type="button"
                  className="button secondary"
                  disabled={zoom.scale <= MIN_ZOOM}
                  aria-label="縮小"
                  onClick={() => setZoomScale(zoom.scale / 1.25)}
                >
                  -
                </button>
                <span className="lhv-zoom-readout" aria-live="polite">
                  {Math.round(zoom.scale * 100)}%
                </span>
                <button
                  type="button"
                  className="button secondary"
                  disabled={zoom.scale >= MAX_ZOOM}
                  aria-label="拡大"
                  onClick={() => setZoomScale(zoom.scale * 1.25)}
                >
                  +
                </button>
                <button
                  type="button"
                  className="button secondary"
                  disabled={zoom.scale === 1 && zoom.tx === 0 && zoom.ty === 0}
                  onClick={resetZoom}
                >
                  リセット
                </button>
              </div>
            </div>

            <div className="lhv-side-grid">
              {[
                { key: "left", label: "左", side: leftSide, src: leftSrc, ref: leftViewportRef },
                { key: "right", label: "右", side: rightSide, src: rightSrc, ref: rightViewportRef },
              ].map((panel) => (
                <div key={panel.key} className="lhv-side-panel">
                  <div className="lhv-side-panel-head">
                    <div className="lhv-side-meta-main">
                      <strong>{panel.label}</strong>
                      {panel.side?.capturedAt && (
                        <time dateTime={panel.side.capturedAt}>
                          {formatHistoryDate(panel.side.capturedAt)}
                        </time>
                      )}
                    </div>
                    <div className="lhv-side-meta-badges">
                      {(panel.side?.restoreState || panel.side?.pointStatus === "missing") && (
                        <span className="badge">
                          {safeRestoreStateLabel(panel.side?.restoreState, panel.side?.pointStatus)}
                        </span>
                      )}
                      {panel.side?.evalMode && (
                        <span className="badge">{safeEvalModeLabel(panel.side.evalMode)}</span>
                      )}
                      {panel.side?.framingRevision !== null && panel.side?.framingRevision !== undefined && (
                        <span className="badge">構図 rev.{panel.side.framingRevision}</span>
                      )}
                    </div>
                  </div>

                  {panel.src ? (
                    <div
                      ref={panel.ref}
                      className={`lhv-zoom-viewport ${angle === "face_closeup" ? "is-face" : "is-body"}${zoom.scale > 1 ? " is-pannable" : ""}${panning ? " is-panning" : ""}`}
                      onPointerDown={handlePanStart}
                      onPointerMove={handlePanMove}
                      onPointerUp={handlePanEnd}
                      onPointerCancel={handlePanEnd}
                      onDoubleClick={handleViewportDoubleClick}
                    >
                      <div
                        className="lhv-zoom-canvas"
                        style={{
                          transform: `translate(${zoom.tx}px, ${zoom.ty}px) scale(${zoom.scale})`,
                        }}
                      >
                        <img src={panel.src} alt={`${panel.label}のアバター画像`} draggable={false} />
                      </div>
                    </div>
                  ) : (
                    <div className={`lhv-static-frame ${angle === "face_closeup" ? "is-face" : "is-body"}`}>
                      <MissingSideCard sideLabel={panel.label} side={panel.side} angle={angle} />
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Structured Settings Diff Panel */}
      <section className="lhv-diff-panel" aria-label="設定の構造化差分">
        <div className="lhv-diff-panel-head">
          <h4>設定の差分</h4>
          {structuredDiff && (
            <div className="lhv-diff-counts">
              <span className="badge">マテリアル {structuredDiff.materials.length} 件</span>
              <span className="badge">テクスチャ {structuredDiff.textures.length} 件</span>
              <span className="badge">シェーダー {structuredDiff.shaders.length} 件</span>
            </div>
          )}
        </div>

        {evalModeExcluded && (
          <p className="meta">
            評価状態が異なるため、見た目の自動変更判定からは除外しています。以下に取得済みの設定差分のみを表示します。
          </p>
        )}

        {structuredDiff?.incompleteReason && (
          <p className="meta">{structuredDiff.incompleteReason}</p>
        )}

        {structuredDiff && structuredDiff.summaryHighlights.length > 0 && (
          <ul className="lhv-prop-list">
            {structuredDiff.summaryHighlights.map((line) => (
              <li key={line} className="meta">
                ・{line}
              </li>
            ))}
          </ul>
        )}

        {!structuredDiff ? (
          <p className="meta">
            {itemIsManual(leftSide) || itemIsManual(rightSide)
              ? "手動追加のお気に入り写真には設定スナップショットが含まれないため、設定差分は表示できません。"
              : "この 2 時点の設定スナップショット差分はまだ取得されていません。"}
          </p>
        ) : totalDiffCount === 0 ? (
          <p className="meta">マテリアル・テクスチャ・シェーダーの設定差分はありません。</p>
        ) : (
          <div className="lhv-diff-sections">
            {/* Materials */}
            {structuredDiff.materials.length > 0 && (
              <div className="lhv-diff-section">
                <h5>マテリアル <span className="count">{structuredDiff.materials.length}</span></h5>
                <div className="lhv-diff-list">
                  {structuredDiff.materials.map((mat) => (
                    <article key={mat.key} className="lhv-diff-card">
                      <header className="lhv-diff-card-head">
                        <div className="lhv-diff-card-title">
                          <strong>
                            {mat.meshName
                              ? `${mat.meshName}${mat.slotIndex !== null ? ` [Slot ${mat.slotIndex}]` : ""}`
                              : mat.materialName}
                          </strong>
                          {mat.meshName && <span className="meta">{mat.materialName}</span>}
                          <span className="badge">{changeBadgeText(mat.change)}</span>
                          {mat.unknownShader && (
                            <span className="badge lhv-badge-strong">未知シェーダー</span>
                          )}
                        </div>
                        {mat.unknownShader && (
                          <p className="meta">未対応シェーダーのため生プロパティ名で表示しています</p>
                        )}
                        {mat.materialPath && <p className="meta lhv-diff-path">{mat.materialPath}</p>}
                        {mat.sharedMeshes.length > 0 && (
                          <div className="lhv-shared-meshes" aria-label="同一マテリアルを共有するメッシュ">
                            <span className="meta">共有メッシュ:</span>
                            {mat.sharedMeshes.map((mesh) => (
                              <span key={mesh} className="badge">
                                {mesh}
                              </span>
                            ))}
                          </div>
                        )}
                      </header>

                      {(mat.shaderBefore || mat.shaderAfter) && mat.shaderBefore !== mat.shaderAfter && (
                        <div className="lhv-diff-subgroup">
                          <span className="lhv-diff-sublabel">シェーダー</span>
                          <div className="lhv-shader-row">
                            <span>
                              {mat.shaderBefore ?? "不明"}
                              {mat.shaderVersionBefore ? (
                                <span className="meta"> ({mat.shaderVersionBefore})</span>
                              ) : null}
                            </span>
                            <span className="lhv-arrow" aria-hidden="true">→</span>
                            <strong>
                              {mat.shaderAfter ?? "不明"}
                              {mat.shaderVersionAfter ? (
                                <span className="meta"> ({mat.shaderVersionAfter})</span>
                              ) : null}
                            </strong>
                          </div>
                        </div>
                      )}

                      {mat.colors.length > 0 && (
                        <div className="lhv-diff-subgroup">
                          <span className="lhv-diff-sublabel">カラー・色調</span>
                          <ul className="lhv-prop-list">
                            {mat.colors.map((c) => {
                              const hsvgLines = formatHsvgChanges(c);
                              const displayLabel = HSVG_PROPERTIES.has(c.property) ? "色調補正" : c.label;
                              return (
                                <li key={c.property} className="lhv-prop-row">
                                  <span className="lhv-prop-name">
                                    {displayLabel}
                                    {displayLabel !== c.property && <code>{c.property}</code>}
                                  </span>
                                  {hsvgLines ? (
                                    <span className="lhv-prop-values lhv-tabular">
                                      <strong>{hsvgLines.join(" / ")}</strong>
                                    </span>
                                  ) : (
                                    <span className="lhv-prop-values">
                                      {c.before ? (
                                        <span className="lhv-swatch-wrap">
                                          <span
                                            className="lhv-swatch"
                                            style={{ backgroundColor: c.before.cssHex }}
                                            aria-hidden="true"
                                          />
                                          <code>{c.before.label}</code>
                                        </span>
                                      ) : (
                                        <span className="meta">なし</span>
                                      )}
                                      <span className="lhv-arrow" aria-hidden="true">→</span>
                                      {c.after ? (
                                        <span className="lhv-swatch-wrap">
                                          <span
                                            className="lhv-swatch"
                                            style={{ backgroundColor: c.after.cssHex }}
                                            aria-hidden="true"
                                          />
                                          <code>{c.after.label}</code>
                                        </span>
                                      ) : (
                                        <span className="meta">なし</span>
                                      )}
                                    </span>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      )}

                      {mat.numbers.length > 0 && (
                        <div className="lhv-diff-subgroup">
                          <span className="lhv-diff-sublabel">数値プロパティ</span>
                          <ul className="lhv-prop-list">
                            {mat.numbers.map((n) => {
                              const deltaText = formatDelta(n.delta);
                              return (
                                <li key={n.property} className="lhv-prop-row">
                                  <span className="lhv-prop-name">
                                    {n.label}
                                    {n.label !== n.property && <code>{n.property}</code>}
                                  </span>
                                  <span className="lhv-prop-values lhv-tabular">
                                    <span>{formatNumber(n.before)}</span>
                                    <span className="lhv-arrow" aria-hidden="true">→</span>
                                    <strong>{formatNumber(n.after)}</strong>
                                    {deltaText && <span className="badge lhv-delta">{deltaText}</span>}
                                  </span>
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      )}

                      {mat.textureSlots.length > 0 && (
                        <div className="lhv-diff-subgroup">
                          <span className="lhv-diff-sublabel">テクスチャスロット</span>
                          <ul className="lhv-prop-list">
                            {mat.textureSlots.map((slot) => (
                              <li key={slot.property} className="lhv-prop-row">
                                <span className="lhv-prop-name">
                                  {slot.label}
                                  {slot.label !== slot.property && <code>{slot.property}</code>}
                                </span>
                                <span className="lhv-prop-values">
                                  <span className="lhv-val-text">{slot.before}</span>
                                  <span className="lhv-arrow" aria-hidden="true">→</span>
                                  <strong className="lhv-val-text">{slot.after}</strong>
                                </span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {mat.rawProperties.length > 0 && (
                        <div className="lhv-diff-subgroup">
                          <span className="lhv-diff-sublabel">生プロパティ</span>
                          <ul className="lhv-prop-list">
                            {mat.rawProperties.map((prop) => (
                              <li key={prop.property} className="lhv-prop-row">
                                <span className="lhv-prop-name">
                                  <code>{prop.property}</code>
                                </span>
                                <span className="lhv-prop-values">
                                  <span className="lhv-val-text">{prop.before}</span>
                                  <span className="lhv-arrow" aria-hidden="true">→</span>
                                  <strong className="lhv-val-text">{prop.after}</strong>
                                </span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {mat.summaryLines.length > 0 && (
                        <div className="lhv-diff-subgroup">
                          <span className="lhv-diff-sublabel">変更要約</span>
                          <ul className="lhv-prop-list">
                            {mat.summaryLines.map((line) => (
                              <li key={line} className="meta">
                                ・{line}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </article>
                  ))}
                </div>
              </div>
            )}

            {/* Textures */}
            {structuredDiff.textures.length > 0 && (
              <div className="lhv-diff-section">
                <h5>テクスチャ <span className="count">{structuredDiff.textures.length}</span></h5>
                <div className="lhv-diff-list">
                  {structuredDiff.textures.map((tex) => {
                    const badge = textureChangeBadge(tex.changeKind);
                    const beforeSrc = safeResolveSrc(tex.beforeThumbPath, tex.beforeThumbDataUrl);
                    const afterSrc = safeResolveSrc(tex.afterThumbPath, tex.afterThumbDataUrl);
                    return (
                      <article key={tex.key} className="lhv-diff-card">
                        <header className="lhv-diff-card-head">
                          <div className="lhv-diff-card-title">
                            <strong>{tex.name}</strong>
                            <span className={badge.strong ? "badge lhv-badge-strong" : "badge"}>
                              {badge.text}
                            </span>
                          </div>
                          <p className="meta lhv-diff-path">{tex.path}</p>
                        </header>

                        {(beforeSrc || afterSrc) && (
                          <div className="lhv-tex-preview-row">
                            <div className="lhv-tex-thumb-pair">
                              {beforeSrc && (
                                <figure className="lhv-tex-thumb">
                                  <img src={beforeSrc} alt={`${tex.name} 変更前プレビュー`} draggable={false} />
                                  <figcaption>前</figcaption>
                                </figure>
                              )}
                              {beforeSrc && afterSrc && <span className="lhv-arrow" aria-hidden="true">→</span>}
                              {afterSrc && (
                                <figure className="lhv-tex-thumb">
                                  <img src={afterSrc} alt={`${tex.name} 変更後プレビュー`} draggable={false} />
                                  <figcaption>後</figcaption>
                                </figure>
                              )}
                            </div>
                            {tex.isThumbnailOnly && (
                              <span className="meta">縮小プレビュー（原寸比較ではありません）</span>
                            )}
                          </div>
                        )}

                        {tex.importerDeltas.length > 0 && (
                          <div className="lhv-diff-subgroup">
                            <span className="lhv-diff-sublabel">テクスチャのインポート設定</span>
                            <ul className="lhv-prop-list">
                              {tex.importerDeltas.map((d) => (
                                <li key={d.field} className="lhv-prop-row">
                                  <span className="lhv-prop-name">
                                    <code>{d.field}</code>
                                  </span>
                                  <span className="lhv-prop-values lhv-tabular">
                                    <span>{d.before}</span>
                                    <span className="lhv-arrow" aria-hidden="true">→</span>
                                    <strong>{d.after}</strong>
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}

                        {tex.usedByMaterials.length > 0 && (
                          <div className="lhv-shared-meshes" aria-label="使用マテリアル">
                            <span className="meta">使用マテリアル:</span>
                            {tex.usedByMaterials.map((matName) => (
                              <span key={matName} className="badge">
                                {matName}
                              </span>
                            ))}
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Shaders */}
            {structuredDiff.shaders.length > 0 && (
              <div className="lhv-diff-section">
                <h5>シェーダー <span className="count">{structuredDiff.shaders.length}</span></h5>
                <div className="lhv-diff-list">
                  {structuredDiff.shaders.map((sh) => (
                    <article key={sh.key} className="lhv-diff-card">
                      <header className="lhv-diff-card-head">
                        <div className="lhv-diff-card-title">
                          <strong>{sh.targetName}</strong>
                          <span className="badge lhv-badge-strong">{shaderChangeLabel(sh.changeKind)}</span>
                        </div>
                        {sh.materialPath && <p className="meta lhv-diff-path">{sh.materialPath}</p>}
                      </header>
                      <div className="lhv-shader-row">
                        <span>
                          {sh.beforeName} <span className="meta">({sh.beforeVersion})</span>
                        </span>
                        <span className="lhv-arrow" aria-hidden="true">→</span>
                        <strong>
                          {sh.afterName} <span className="meta">({sh.afterVersion})</span>
                        </strong>
                      </div>
                      {sh.affectedMaterials.length > 0 && (
                        <div className="lhv-shared-meshes" aria-label="対象マテリアル">
                          <span className="meta">対象マテリアル:</span>
                          {sh.affectedMaterials.map((matName) => (
                            <span key={matName} className="badge">
                              {matName}
                            </span>
                          ))}
                        </div>
                      )}
                      {sh.ambiguousCause && (
                        <p className="meta">
                          他の変更も同時に含まれているため、見た目の変化の単一原因とは断定できません。
                        </p>
                      )}
                    </article>
                  ))}
                </div>
              </div>
            )}
            {structuredDiff.unstructuredChanges.length > 0 && (
              <div className="lhv-diff-section">
                <h5>その他の変更（{structuredDiff.unstructuredChanges.length} 件）</h5>
                <ul className="lhv-prop-list">
                  {structuredDiff.unstructuredChanges.map((line) => (
                    <li key={line} className="meta">
                      ・{line}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </section>
    </section>
  );
}
