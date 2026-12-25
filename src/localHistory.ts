export interface LocalHistoryStatus {
  supported: boolean;
  enabled: boolean;
  historyRoot: string;
  standardHistoryRoot: string;
  standaloneRecovery: boolean;
}

export interface LocalHistoryRecoveryStatus {
  supported: boolean;
  standaloneMode: boolean;
  registryError?: string | null;
  dbError: string | null;
  historyRoot: string;
}

export type ProjectTrackingState = "initializing" | "active" | "paused" | "needs_relink";

export interface ProjectFingerprint {
  productGuid: string | null;
  dirFileId: string | null;
}

export interface TrackedProjectRecord {
  trackingId: string;
  projectPath: string;
  displayName: string;
  fingerprint: ProjectFingerprint;
  storePath: string | null;
  customHistoryRoot: string | null;
  state: ProjectTrackingState;
  pendingOpId: string | null;
  needsRelinkReason: string | null;
  unityWasRunning: boolean;
  backupRecoveryPending?: boolean;
  backupRecoveryId?: string | null;
  backupRecoveryIds?: string[];
  backupRecoveryIncomplete?: boolean;
  lastBackupAt?: string | null;
  backupWarning?: string | null;
  lastCapturedAt: string | null;
  lastReason: string | null;
  lastError: string | null;
}

export interface ImportLedgerEntry {
  importId: string;
  projectPath: string;
  trackingId: string | null;
  storePath: string;
  beforePointId: string;
  packageNames: string[];
  phase: string;
  updatedAt: string;
  acknowledged: boolean;
}

export interface LocalHistoryTrackedReply {
  projects: TrackedProjectRecord[];
  unresolvedImports: ImportLedgerEntry[];
}

export interface LocalHistoryStartResult {
  project: TrackedProjectRecord;
  capture: LocalHistoryCaptureResult;
}

export interface LocalHistoryUnityExtension {
  enabled: boolean;
  status: "missing" | "older" | "current" | "newer" | "unknown";
  version: string | null;
  bundledVersion: string;
  supportsHistory: boolean;
  supportsVisuals: boolean;
}

export interface LocalHistoryInitPreview {
  projectPath: string;
  displayName: string;
  targetFolders: string[];
  excludedItems: string[];
  historyRoot: string;
  estimatedBytes: number;
  estimatedFiles: number;
  destinationFreeBytes: number | null;
  unityRunning: boolean;
  hasGitDir: boolean;
  projectSyncConflict: string | null;
  unexpandedLfsError: string | null;
  existingStorePath: string | null;
  nonGuaranteedPaths: string[];
}

export interface LocalHistoryStoreSummary {
  storeId: string;
  projectId: string;
  displayName: string;
  storePath: string;
  sourcePath: string | null;
  livePoints: number;
  workingBackups?: number;
  generation: number;
  catalogOid: string | null;
}

export function normalizeHistoryPathKey(path: string | null | undefined): string {
  if (!path) return "";
  return path.trim().replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

export function formatHistoryBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

export function formatHistoryDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("ja-JP", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function historyReasonLabel(reason: string): string {
  switch (reason) {
    case "initial":
      return "初回保存";
    case "working_backup":
      return "作業中バックアップ";
    case "saved_backup":
      return "作業内容を保存";
    case "unsaved_material":
      return "未保存のマテリアル";
    case "before_import":
      return "導入前";
    case "on_exit":
      return "Unity 終了時";
    case "on_resume":
      return "再開時";
    default:
      return "手動保存";
  }
}

export function trackingStateLabel(state: ProjectTrackingState | "untracked"): string {
  switch (state) {
    case "active":
      return "記録中";
    case "paused":
      return "一時停止中";
    case "initializing":
      return "初回作成中";
    case "needs_relink":
      return "再紐付け待ち";
    default:
      return "未開始";
  }
}

export function historyStatusLabel(status: LocalHistoryPointView["status"]): string {
  switch (status) {
    case "verified":
      return "復元可";
    case "missing":
      return "破損・不足";
    default:
      return "未検証";
  }
}

export interface LocalHistoryUnreadableStore {
  storePath: string;
  error: string;
}

export interface LocalHistoryStoresReply {
  stores: LocalHistoryStoreSummary[];
  unreadableStores: LocalHistoryUnreadableStore[];
}

export interface LocalHistoryCaptureResult {
  storePath: string;
  storeId: string;
  projectId: string;
  displayName: string;
  pointId: string;
  opId: string;
  published: boolean;
  publishStatus: "published" | "published_pending_post_process" | "uncertain" | "not_published";
  indexUpdated: boolean;
  postProcessPending: boolean;
  retryable: boolean;
  errorCode: string | null;
  message: string | null;
  nextActions: string[];
  excluded: string[];
}

export interface LocalHistoryPointView {
  pointId: string;
  opId: string;
  protected: boolean;
  available: boolean;
  status: "unverified" | "verified" | "missing";
  reason: string;
  capturedAt: string;
  generation: number;
}

export interface LocalHistoryIncompleteExportView {
  exportId: string;
  pointId: string;
  destination: string;
  status: string;
}

export interface LocalHistoryPointsReply {
  protectionWarning?: string;
  storePath: string;
  points: LocalHistoryPointView[];
  incompleteExports: LocalHistoryIncompleteExportView[];
  recoveredPublished: number;
  recoveredHeld: number;
}

export interface LocalHistoryExportPlanView {
  vpmNotice?: string;
  exportId: string;
  storePath: string;
  pointId: string;
  destination: string;
  requiredBytes: number;
  missingCount: number;
  restoreScope: string;
  excludedItems: string[];
  destinationFreeBytes: number | null;
  workspaceDiffAvailable: boolean;
  workspaceDiff: LocalHistoryDiffEntry[];
  dependencyStatus: string;
  dependencyNotes: string[];
  workspaceDependencyStatus: string;
  workspaceDependencyNotes: string[];
}

export interface LocalHistoryDiffEntry {
  path: string;
  change: string;
}

export interface LocalHistoryDiffReply {
  migration?: {
    fromVersion: string;
    toVersion: string;
    assetFiles: number;
    packageFiles: number;
    settingsFiles: number;
    updates: string[];
    details: string[];
  };
  fromPointId: string;
  toPointId: string;
  entries: LocalHistoryDiffEntry[];
  highlights: string[];
  products: Array<Pick<import("./types").ProjectProduct, "boothId" | "link" | "title"> & {
    change: "added" | "deleted";
    matched: number;
  }>;
}

export interface HistoryFolderSize {
  largeFileBytes: number;
  smallFilesAndVersionsBytes: number;
  managementBytes: number;
}

export interface LocalHistoryCapacityView {
  livePointCount: number;
  deadPointCount: number;
  totalCasObjects: number;
  totalCasBytes: number;
  liveReferencedBytes: number;
  protectedReferencedBytes: number;
  sharedLiveBytes: number;
  deadOnlyObjectCount: number;
  deadOnlyReclaimableBytes: number;
}
