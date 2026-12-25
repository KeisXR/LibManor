import { HistoryExtensionNotice, useHistoryExtension } from "./localHistory/HistoryExtensionNotice";
import { BackupWarning, RecoveryDescription, useTimelineRecovery } from "./BackupRecoveryNotice";
import { useRestoreTargets, type RepairTarget } from "./useRestoreTargets";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  chooseFolder,
  chooseHistoryPhoto,
  isTauri,
  listenProgress,
  type LocalHistoryMoveStoreResult,
} from "../api";
import { useOptionalShell } from "../App";
import { copyWithFeedback } from "../clipboard";
import { confirmAction } from "../confirm";
import { unityProductName } from "../desktopProduct";
import {
  formatHistoryBytes,
  formatHistoryDate,
  historyReasonLabel,
  historyStatusLabel,
  trackingStateLabel,
  type ImportLedgerEntry,
  type HistoryFolderSize,
  type LocalHistoryCapacityView,
  type LocalHistoryDiffReply,
  type LocalHistoryExportPlanView,
  type LocalHistoryIncompleteExportView,
  type LocalHistoryInitPreview,
  type LocalHistoryPointView,
  type TrackedProjectRecord,
} from "../localHistory";
import "../localHistoryVisuals.css";
import {
  isVisualItemDirectlyRestorable,
  normalizeVisualCompareReply,
  normalizeVisualSettings,
  normalizeVisualStorageBreakdown,
  normalizeVisualTimelineReply,
  pickRepresentativeAvatarId,
  type VisualAngle,
  type VisualCompareReply,
  type VisualPointStatus,
  type VisualSettings,
  type VisualStorageBreakdown,
  type VisualTimelineFilter,
  type VisualTimelineItem,
  type VisualTimelineReply,
} from "../localHistoryVisuals";
import type { ProgressBoard } from "../progress";
import type { JobProgress } from "../types";
import { projectProductHref } from "../unityProjects";
import { ProgressTrack, errorText } from "../ui";
import { contextMenuProps, useContextMenu } from "./ContextMenu";
import { HistoryAlbumView } from "./localHistory/HistoryAlbumView";
import { HistoryBackupLocation } from "./localHistory/HistoryBackupLocation";
import { HistoryCompareView } from "./localHistory/HistoryCompareView";
import {
  NearestRestorableDialog,
  RestoreVisualComparison,
  StarWorkingBackupDialog,
  type NearestRestorableCandidate,
} from "./localHistory/RestoreVisualHeader";
import { VisualSettingsPanel } from "./localHistory/VisualSettingsPanel";
import { VisualTimelineView } from "./localHistory/VisualTimelineView";
import { ProjectSyncDialog } from "./projectSync/ProjectSyncDialog";

function WorkingBackups({ limit, points, recoveryId, store, allPoints, diffId, busy, restore, promote, verify, onToggleDiff, onProtect }: {
  limit?: number;
  recoveryId?: string | null;
  points: LocalHistoryPointView[];
  store: string | null;
  allPoints: LocalHistoryPointView[];
  diffId: string | null;
  busy: boolean;
  restore: (pt: LocalHistoryPointView) => void;
  promote: (pt: LocalHistoryPointView) => void;
  verify: (pt: LocalHistoryPointView) => void;
  onToggleDiff: (pointId: string) => void;
  onProtect: (pt: LocalHistoryPointView) => void;
}) {
  const recent = points[0];
  const recovery = points.find((pt) => pt.pointId === recoveryId && pt.status !== "missing");
  const older = points.filter((pt) => pt !== recent && pt !== recovery);

  function row(pt: LocalHistoryPointView) {
    // 全時点は世代の降順。通常履歴も含めて、直前に残っている世代から比較する。
    const compareOlder = allPoints.find((candidate) => candidate.generation < pt.generation);
    const expanded = diffId === pt.pointId;
    return (
      <div className="lhv-backup-row" key={pt.pointId}>
        <div className="project-sync-row-head">
          <div className="project-sync-row-title">
            {pt === recovery && <span className="badge lhv-badge-strong">復元候補</span>}
            <time dateTime={pt.capturedAt}>{formatHistoryDate(pt.capturedAt)}</time>
            <span className={pt.status === "missing" ? "badge unity-inspect-stop" : pt.status === "verified" ? "badge new-file" : "badge"}>
              {historyStatusLabel(pt.status)}
            </span>
          </div>
          <div className="row-actions">
            <button type="button" className="button secondary"
              disabled={busy || pt.status === "missing"} onClick={() => restore(pt)}>
              別フォルダへ復元…
            </button>
            <button type="button" className="button secondary"
              disabled={busy || pt.status === "missing"} onClick={() => promote(pt)}>
              履歴に残す
            </button>
            {compareOlder && (
              <button type="button" className="button secondary" aria-expanded={expanded}
                onClick={() => onToggleDiff(expanded ? "" : pt.pointId)}>
                {expanded ? "変更点を閉じる" : "変更点を見る"}
              </button>
            )}
            {pt.status !== "verified" && (
              <button type="button" className="button secondary" disabled={busy} onClick={() => verify(pt)}>
                検証
              </button>
            )}
          </div>
        </div>
        {compareOlder && store && expanded && (
          <HistoryChanges
            key={compareOlder.pointId + pt.pointId}
            store={store}
            older={compareOlder}
            newer={pt}
            busy={busy}
            onProtect={() => onProtect(compareOlder)}
          />
        )}
      </div>
    );
  }
  return (
    <section className="project-sync-card" aria-label="作業中のバックアップ">
      <h3>作業中のバックアップ</h3>
      {row(recent)}
      {recovery && recovery !== recent && row(recovery)}
      {older.length > 0 && (
        <details>
          <summary>以前のバックアップ · {older.length} 件</summary>
          {older.map(row)}
        </details>
      )}
      <p className="meta">
        {limit == null ? null : limit === 0 ? "保持世代数は無制限です。" : "直近 " + limit + " 世代を残します。"}「履歴に残す」を選んだ時点は自動整理されません。
      </p>
    </section>
  );
}

function diffChangeLabel(change: string): string {
  switch (change) {
    case "added":
      return "追加";
    case "deleted":
    case "removed":
      return "削除";
    case "changed":
    case "modified":
      return "変更";
    case "kind_changed":
      return "種別変更";
    default:
      return change;
  }
}

function HistoryProgress({ label, current = 0, total = 0 }: {
  label: string; current?: number; total?: number;
}) {
  return (
    <div className="project-sync-card">
      <p className="meta">{label}{total > 0 && '　' + current.toLocaleString() + ' / ' + total.toLocaleString()}</p>
      <ProgressTrack current={current} total={total} label={label} />
    </div>
  );
}

function HistoryCapacity({ store, count, backups, onClose, embedded = false }: {
  store: string; count: number; backups: number; onClose?: () => void; embedded?: boolean;
}) {
  const [size, setSize] = useState<HistoryFolderSize | null>(null);
  const [projectBytes, setProjectBytes] = useState<number | null>();
  const [detail, setDetail] = useState<LocalHistoryCapacityView | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    // A large Unity cache can take longer to count than the history itself.
    void api.localHistoryProjectSize(store).then(
      (bytes) => { if (active) setProjectBytes(bytes); },
      () => { if (active) setProjectBytes(null); },
    );
    void api.localHistoryFolderSize(store).then(
      (result) => { if (active) setSize(result); },
      (err) => { if (active) setError(errorText(err)); },
    );
    return () => { active = false; };
  }, [store]);

  async function checkSharing() {
    setChecking(true);
    setError("");
    try {
      setDetail(await api.localHistoryReachability(store));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setChecking(false);
    }
  }

  const parts = size ? [
    { label: "大きなファイル · 画像やモデルなど", bytes: size.largeFileBytes },
    { label: "小さなファイルと変更履歴", bytes: size.smallFilesAndVersionsBytes },
    { label: "履歴の検索・管理用データなど", bytes: size.managementBytes },
  ] : [];
  const total = parts.reduce((sum, part) => sum + part.bytes, 0);
  const content = (
    <>
      {!embedded && (
        <div className="project-sync-row-head">
          <h3>プロジェクトと改変履歴の使用容量</h3>
          {onClose && <button type="button" className="button secondary" onClick={onClose}>閉じる</button>}
        </div>
      )}
      {!size && !error && <HistoryProgress label="履歴フォルダのサイズを調べています…" />}
      {size && (
        <>
          {typeof projectBytes === "number" && projectBytes + total > 0 && (
            <div className="history-capacity-bar" aria-hidden="true">
              <span className="capacity-project" style={{ flexGrow: projectBytes }} />
              <span className="capacity-history" style={{ flexGrow: total }} />
            </div>
          )}
          <dl className="history-capacity-legend" aria-live="polite">
            <div className="capacity-project">
              <dt>プロジェクト本体</dt>
              <dd>{projectBytes === undefined ? "集計中…" : projectBytes === null ? "確認できません" : formatHistoryBytes(projectBytes)}</dd>
            </div>
            <div className="capacity-history">
              <dt>改変履歴 · {count} 件{backups ? ` · バックアップ ${backups} 件` : ""}</dt>
              <dd>{formatHistoryBytes(total)}</dd>
            </div>
          </dl>
          <p className="meta">プロジェクト本体には Unity のキャッシュ等を含みます。改変履歴は作業中のバックアップを含め、同じデータを 1 回だけ数えます。共有ファイルや復旧用データが残るため、バックアップが入れ替わってもすぐ空き容量が増えるとは限りません。</p>
          <details className="history-capacity-details">
            <summary>改変履歴の内訳</summary>
            <dl>
              {parts.map(({ label, bytes }) => (
                <div key={label}><dt>{label}</dt><dd>{formatHistoryBytes(bytes)}</dd></div>
              ))}
            </dl>
            {size.largeFileBytes > 0 && !detail && !checking && (
              <div className="row-actions">
                <button className="button secondary" type="button" onClick={() => void checkSharing()}>大きなファイルの共有状況を調べる</button>
                <span className="meta">すべての履歴を確認するため、時間がかかります。</span>
              </div>
            )}
            {checking && <HistoryProgress label="どの履歴が同じデータを使っているか調べています…" />}
            {detail && (
              <>
                <h4>大きなファイルの内訳</h4>
                <p>一覧にある {detail.livePointCount} 件の履歴が使う分は、合わせて <strong>{formatHistoryBytes(detail.liveReferencedBytes)}</strong> です。</p>
                <dl className="history-capacity-subset">
                  <div><dt>うち、複数の履歴で使う分</dt><dd>{formatHistoryBytes(detail.sharedLiveBytes)}</dd></div>
                  <div><dt>うち、保護した履歴で使う分</dt><dd>{formatHistoryBytes(detail.protectedReferencedBytes)}</dd></div>
                </dl>
                {detail.sharedLiveBytes > 0 && detail.protectedReferencedBytes > 0 && (
                  <p className="meta">同じデータが両方に含まれることがあるので、この 2 つは足し合わせません。</p>
                )}
                {detail.deadOnlyReclaimableBytes > 0 && (
                  <p>一覧のどの履歴も使っていないデータが {formatHistoryBytes(detail.deadOnlyReclaimableBytes)} 残っています。現在、このデータを消して空き容量を増やす機能はありません。</p>
                )}
                {detail.deadPointCount > 0 && <p className="meta">一覧から削除した履歴は {detail.deadPointCount} 件です。</p>}
              </>
            )}
          </details>
          <p className="history-capacity-note">履歴を一覧から削除しても、保存したデータは残るため、ディスクの空き容量は増えません。</p>
        </>
      )}
      {error && <p className="meta error-text" role="alert">{error}</p>}
    </>
  );
  if (embedded) {
    return <section className="history-capacity lhv-embedded-capacity" aria-label="履歴の使用容量">{content}</section>;
  }
  return (
    <section className="project-sync-card history-capacity" aria-label="履歴の使用容量">
      {content}
    </section>
  );
}

function HistoryChanges({ store, older, newer, busy, onProtect }: {
  busy: boolean;
  onProtect: () => void;
  store: string; older: LocalHistoryPointView; newer: LocalHistoryPointView;
}) {
  const [reply, setReply] = useState<LocalHistoryDiffReply | null>(null);
  const [error, setError] = useState("");
  const [limit, setLimit] = useState(100);
  useEffect(() => {
    let alive = true;
    void api.localHistoryDiff(store, older.pointId, newer.pointId).then(
      (result) => { if (alive) setReply(result); },
      (err) => { if (alive) setError(errorText(err)); },
    );
    return () => { alive = false; };
  }, [store, older.pointId, newer.pointId]);
  if (error) return <p className="meta error-text" role="alert">{error}</p>;
  if (!reply) return <HistoryProgress label="前回からの変更を確認中…" />;
  const highlights = reply.highlights ?? [];
  const migration = reply.migration;
  return (
    <div className="project-sync-path">
      <p className="meta">{formatHistoryDate(older.capturedAt)} からの変更</p>
      {migration && (
        <div className="project-sync-notice">
          <strong>Unity 6 へ移行</strong>　{migration.fromVersion} → {migration.toVersion}
          {migration.updates.map((line) => <p key={line}>{line}</p>)}
          <p>{migration.assetFiles ? `Assets の変更　${migration.assetFiles} ファイル` : "Assets に変更なし"}</p>
          <details>
            <summary>パッケージ {migration.packageFiles} 件・プロジェクト設定 {migration.settingsFiles} 件</summary>
            {migration.details.slice(0, limit).map((line, index) => <p key={index}>{line}</p>)}
            {migration.details.length > limit && <button type="button" className="button secondary" onClick={() => setLimit(limit + 100)}>さらに表示</button>}
          </details>
          {older.protected ? <span className="badge">移行前の履歴は保護済み</span> : (
            <button type="button" className="button secondary" disabled={busy} onClick={onProtect}>移行前の履歴を保護</button>
          )}
        </div>
      )}
      {reply.products?.map((product) => {
        const href = projectProductHref(product);
        return (
          <p key={product.boothId + product.change}>
            <span className="badge">{product.change === "added" ? "アセットを追加" : "アセットを削除"}</span>{" "}
            {href ? <a className="text-link" href={href}>{product.title}</a> : <strong>{product.title}</strong>}
            <span className="meta">（{product.matched} ファイルの GUID が一致）</span>
          </p>
        );
      })}
      {highlights.slice(0, 5).map((line, index) => <p key={index}>{line}</p>)}
      {highlights.length > 5 && (
        <details>
          <summary>ほか {highlights.length - 5} 件の変更</summary>
          {highlights.slice(5, limit).map((line, index) => <p key={index}>{line}</p>)}
          {highlights.length > limit && <button className="button secondary" type="button" onClick={() => setLimit(limit + 100)}>さらに表示</button>}
        </details>
      )}
      {reply.entries.length === 0 ? <p className="meta">ファイルの変更はありません。</p> : (
        <details>
          <summary>ファイルの詳細（{reply.entries.length} 件）</summary>
          <ul className="project-sync-list">
            {reply.entries.slice(0, limit).map((entry) => (
              <li key={entry.path} className="meta project-sync-path">
                <span className="badge">{diffChangeLabel(entry.change)}</span> {entry.path}
              </li>
            ))}
          </ul>
          {reply.entries.length > limit && <button className="button secondary" type="button" onClick={() => setLimit(limit + 100)}>さらに表示</button>}
        </details>
      )}
    </div>
  );
}

function dependencyStatusLabel(status: string): string {
  switch (status) {
    case "missing":
      return "不足またはバージョン違いあり";
    case "ok":
      return "確認済み";
    default:
      return "未確認";
  }
}

type HistoryViewMode = "visual" | "compare" | "album" | "list";

function pickVisualForPoint(
  pointId: string,
  visualItems: VisualTimelineItem[],
  preferredAvatarId?: string | null,
): VisualTimelineItem | null {
  const matches = visualItems.filter((item) => item.pointId === pointId);
  if (matches.length === 0) return null;
  const sameAvatar = preferredAvatarId
    ? matches.filter((item) => item.avatarId === preferredAvatarId)
    : matches;
  const pool = sameAvatar.length > 0 ? sameAvatar : matches;
  return pool.find((item) => item.kind === "auto_capture") ?? pool[0] ?? null;
}

function buildNearestCandidate(
  point: LocalHistoryPointView,
  visualItems: VisualTimelineItem[],
  preferredAvatarId?: string | null,
): NearestRestorableCandidate {
  const visual = pickVisualForPoint(point.pointId, visualItems, preferredAvatarId);
  return {
    pointId: point.pointId,
    visualId: visual?.visualId ?? null,
    capturedAt: point.capturedAt,
    reason: point.reason,
    generation: point.generation,
    restoreState:
      visual?.restoreState ?? (point.reason === "working_backup" ? "working_backup" : "restorable"),
    fullBodyCachePath: visual?.fullBodyThumbPath ?? visual?.fullBodyPath ?? null,
    faceCloseupCachePath: visual?.faceCloseupThumbPath ?? visual?.faceCloseupPath ?? null,
    thumbPath: visual?.fullBodyThumbPath ?? visual?.fullBodyPath ?? null,
  };
}

export function findNearestRestorableCandidates(
  source: VisualTimelineItem,
  points: LocalHistoryPointView[],
  visualItems: VisualTimelineItem[],
): {
  previousCandidate: NearestRestorableCandidate | null;
  nextCandidate: NearestRestorableCandidate | null;
} {
  const livePoints = points.filter((pt) => pt.status !== "missing");
  const liveById = new Map(livePoints.map((pt) => [pt.pointId, pt]));

  let previousPoint: LocalHistoryPointView | null = source.nearbyBeforePointId
    ? liveById.get(source.nearbyBeforePointId) ?? null
    : null;
  let nextPoint: LocalHistoryPointView | null = source.nearbyAfterPointId
    ? liveById.get(source.nearbyAfterPointId) ?? null
    : null;

  // Keep catalog matches, but search every point for either missing side.
  const needPrevious = !previousPoint;
  const needNext = !nextPoint;
  if (needPrevious || needNext) {
    const sourceTs = Date.parse(source.capturedAt);
    if (!Number.isNaN(sourceTs)) {
      let bestPrevDiff = Number.POSITIVE_INFINITY;
      let bestNextDiff = Number.POSITIVE_INFINITY;
      for (const pt of livePoints) {
        if (source.pointId && pt.pointId === source.pointId) continue;
        const ts = Date.parse(pt.capturedAt);
        if (Number.isNaN(ts)) continue;
        if (ts <= sourceTs) {
          const diff = sourceTs - ts;
          if (needPrevious && diff < bestPrevDiff) {
            bestPrevDiff = diff;
            previousPoint = pt;
          }
        } else {
          const diff = ts - sourceTs;
          if (needNext && diff < bestNextDiff) {
            bestNextDiff = diff;
            nextPoint = pt;
          }
        }
      }
    }
  }

  return {
    previousCandidate: previousPoint
      ? buildNearestCandidate(previousPoint, visualItems, source.avatarId)
      : null,
    nextCandidate: nextPoint
      ? buildNearestCandidate(nextPoint, visualItems, source.avatarId)
      : null,
  };
}

// Do not carry validated state, restore plans or pending jobs across views.
const lastLists = new Map<string, LocalHistoryPointView[]>();

export function projectHistoryJobs(board: ProgressBoard | undefined, trackingId?: string) {
  if (!trackingId || !board) return [];
  return ["local-history-auto", "local-history-import", "local-history-unity-manual", "local-history-backup"]
    .map((prefix) => board.jobs[prefix + ":" + trackingId])
    .filter((job) => job != null);
}

export interface LocalHistoryTimelineProps {
  projectId?: string | null;
  projectName: string;
  projectPath: string | null;
  storePath: string | null;
  trackedRecord?: TrackedProjectRecord | null;
  unresolvedImports?: ImportLedgerEntry[];
  unityRunning?: boolean;
  onCaptured?: (storePath: string) => void;
  onStoresChanged?: () => void;
}

/**
 * 1 つの Unity プロジェクトに対する改変履歴の状態管理（開始・一時停止・再開・再紐付け・解除）、
 * R13 導入未完了警告、自動記録タイムライン、および L05/L10 復元モーダル。
 * 「プロジェクト詳細 → 改変履歴タブ」と「改変履歴」横断画面の双方で共通利用する。
 */
export function LocalHistoryTimeline({
  projectId = null,
  projectName,
  projectPath,
  storePath,
  trackedRecord = null,
  unresolvedImports = [],
  unityRunning = false,
  onCaptured,
  onStoresChanged,
}: LocalHistoryTimelineProps) {
  const shell = useOptionalShell();
  const shellRef = useRef(shell);
  shellRef.current = shell;
  const menu = useContextMenu();

  const trackingState = trackedRecord?.state ?? "untracked";
  const extensionCheck = useHistoryExtension(projectPath);
  const extension = extensionCheck.extension;
  const extensionReady = extension?.status === "current" && extension.enabled && extension.supportsHistory;
  const cameraUnavailable = extension && (!extension.enabled || !extension.supportsVisuals);
  const [initPreview, setInitPreview] = useState<LocalHistoryInitPreview | null>(null);
  const registeredStorePath = trackedRecord?.storePath ?? storePath ??
    (trackingState === "untracked" ? initPreview?.existingStorePath : null) ?? null;
  // 登録一覧の再読込が終わる前でも、移動済みの旧フォルダにはアクセスしない。
  const [lastMove, setLastMove] = useState<LocalHistoryMoveStoreResult | null>(null);
  const effectiveStorePath = lastMove && lastMove.oldStorePath === registeredStorePath
    ? lastMove.newStorePath : registeredStorePath;
  const captureJobs = projectHistoryJobs(shell?.progressBoard, trackedRecord?.trackingId);
  const [initPreviewError, setInitPreviewError] = useState<string | null>(null);
  const [customHistoryRoot, setCustomHistoryRoot] = useState<string | null>(
    trackedRecord?.customHistoryRoot ?? null,
  );

  const [points, setPoints] = useState<LocalHistoryPointView[]>([]);

  const [showingPrevious, setShowingPrevious] = useState(false);
  const [protectionWarning, setProtectionWarning] = useState<string | null>(null);
  const [incompleteExports, setIncompleteExports] = useState<LocalHistoryIncompleteExportView[]>([]);
  const [openPanel, setOpenPanel] = useState<"capacity" | "visual" | null>(null);
  const capacityTabRef = useRef<HTMLButtonElement>(null);
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  const headerMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [lastRestoredDest, setLastRestoredDest] = useState<string | null>(null);
  const [diffId, setDiffId] = useState<string | null>(null);
  const [checking, setChecking] = useState<{ done: number; total: number } | null>(null);
  const [task, setTask] = useState("");
  const [timelineBusy, setBusy] = useState(false);
  const [movingStore, setMovingStore] = useState(false);
  const busy = timelineBusy || movingStore;
  const recovery = useTimelineRecovery(showingPrevious || busy ? null : trackedRecord, points);
  const checkedPoints = recovery ? points.map((pt) => pt.pointId === recovery.point.pointId ? recovery.point : pt) : points;
  const history = checkedPoints.filter((pt) => pt.reason !== "working_backup");
  const backups = checkedPoints.filter((pt) => pt.reason === "working_backup");
  const [activeJobKey, setActiveJobKey] = useState<string | null>(null);
  const [progress, setProgress] = useState<JobProgress | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [localNotice, setLocalNotice] = useState<string | null>(null);

  // モーダル復元ダイアログの状態
  const [restoreTarget, setRestoreTarget] = useState<(LocalHistoryPointView & { storePath: string }) | null>(null);
  const [restoreVisualTarget, setRestoreVisualTarget] = useState<VisualTimelineItem | null>(null);
  const [nearestRestoreSource, setNearestRestoreSource] = useState<VisualTimelineItem | null>(null);
  const [pendingStarBackup, setPendingStarBackup] = useState<VisualTimelineItem | null>(null);
  const [restoreDest, setRestoreDest] = useState("");
  const [restorePlan, setRestorePlan] = useState<LocalHistoryExportPlanView | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoreBusy, setRestoreBusy] = useState(false);
  const repairs = useRestoreTargets([...unresolvedImports.map((e) => e.storePath), effectiveStorePath]);
  const [repairBusy, setRepairBusy] = useState(false);
  const [repairErrors, setRepairErrors] = useState<Record<string, string>>({});

  // ビジュアル改変履歴・2 時点比較・アルバム・設定の状態
  const [visualTimeline, setVisualTimeline] = useState<VisualTimelineReply | null>(null);
  const [visualSettings, setVisualSettings] = useState<VisualSettings | null>(null);
  const [visualStorage, setVisualStorage] = useState<VisualStorageBreakdown | null>(null);
  const [visualBusy, setVisualBusy] = useState(false);
  const [userViewMode, setUserViewMode] = useState<HistoryViewMode | null>(null);
  const [selectedAvatarId, setSelectedAvatarId] = useState<string | null>(null);
  const [visualAngle, setVisualAngle] = useState<VisualAngle>("full_body");
  const [collapseSameLook, setCollapseSameLook] = useState(true);
  const [visualFilter, setVisualFilter] = useState<VisualTimelineFilter>("all");
  const [compareSelection, setCompareSelection] = useState<[string | null, string | null]>([null, null]);
  const [compareReply, setCompareReply] = useState<VisualCompareReply | null>(null);
  const [compareLoading, setCompareLoading] = useState(false);
  const [compareError, setCompareError] = useState<string | null>(null);

  function clearRepairError(id: string) {
    setRepairErrors((previous) => {
      const next = { ...previous };
      delete next[id];
      return next;
    });
  }

  const pointsCount = useRef(0);
  pointsCount.current = points.length;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const restoreBusyRef = useRef(restoreBusy);
  restoreBusyRef.current = restoreBusy;
  const checkingRef = useRef(checking);
  checkingRef.current = checking;
  const pointsReqRef = useRef(0);
  const visualsReqRef = useRef(0);
  const compareReqSeqRef = useRef(0);
  const loaded = useRef<string | null>(null);
  const previewReqRef = useRef(0);

  const reportError = useCallback((msg: string) => {
    setLocalError(msg);
    shellRef.current?.fail(msg);
  }, []);

  const reportNotice = useCallback((msg: string, persist = false) => {
    setLocalNotice(msg);
    shellRef.current?.notify(msg, undefined, persist ? { persist: true } : undefined);
  }, []);

  useEffect(() => {
    let alive = true;
    let stop: (() => void) | null = null;
    void listenProgress((next) => {
      if (
        !alive ||
        (next.job !== "local-history-capture" &&
          next.job !== "local-history-start" &&
          next.job !== "local-history-verify" &&
          next.job !== "local-history-plan" &&
          next.job !== "local-history-export")
      ) {
        return;
      }
      setProgress(next.state === "running" ? next : null);
    })
      .then((unlisten) => {
        if (!alive) unlisten();
        else stop = unlisten;
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      stop?.();
    };
  }, []);

  // 未開始または初回作成中のときだけ、初回確認カード用の事前見積もりを読み込む（読取専用）。
  const loadInitPreview = useCallback(
    async (targetPath: string | null, rootOverride: string | null) => {
      const reqId = ++previewReqRef.current;
      if (!targetPath || (trackingState !== "untracked" && trackingState !== "initializing")) {
        setInitPreview(null);
        setInitPreviewError(null);
        return;
      }
      setInitPreview(null);
      setInitPreviewError(null);
      try {
        const preview = await api.localHistoryPreviewInit(targetPath, rootOverride);
        if (previewReqRef.current !== reqId) return;
        setInitPreview(preview);
      } catch (err) {
        if (previewReqRef.current !== reqId) return;
        setInitPreview(null);
        setInitPreviewError(errorText(err));
      }
    },
    [trackingState],
  );

  useEffect(() => {
    void loadInitPreview(projectPath, customHistoryRoot);
  }, [projectPath, customHistoryRoot, loadInitPreview]);

  const loadPoints = useCallback(
    async (targetStorePath: string | null, verify: boolean, silent = false) => {
      const reqId = ++pointsReqRef.current;
      if (silent) {
        if (!targetStorePath) return;
        try {
          const reply = await api.localHistoryPoints(targetStorePath, false);
          if (pointsReqRef.current !== reqId) return;
          setPoints((prev) => {
            const verifiedById = new Map(
              prev.filter((p) => p.status === "verified").map((p) => [p.pointId, p]),
            );
            return reply.points.map((pt) => {
              const prevVerified = verifiedById.get(pt.pointId);
              return prevVerified && pt.status === "unverified"
                ? { ...pt, status: prevVerified.status, available: prevVerified.available }
                : pt;
            });
          });
          setIncompleteExports(reply.incompleteExports);
          setProtectionWarning(reply.protectionWarning ?? null);
        } catch {
          // バックグラウンド更新の失敗で表示中のモーダルや一覧を壊さない。
        }
        return;
      }
      if (verify) setOpenPanel(null);
      if (!verify) setDiffId(null);
      setChecking(null);
      if (!targetStorePath) {
        setBusy(false);
        setPoints([]);
        setIncompleteExports([]);
        setProtectionWarning(null);
        return;
      }
      if (!verify && pointsCount.current) {
        setShowingPrevious(true);
        setPoints((rows) => rows.map((pt) => ({ ...pt, status: "unverified", available: false })));
        setIncompleteExports([]);
        setProtectionWarning(null);
      }
      setBusy(true);
      setTask(verify ? "検証の準備中…" : "履歴を読み込み中…");
      setProgress(null);
      setLocalError(null);
      if (verify) {
        setLocalNotice(null);
        setChecking({ done: 0, total: pointsCount.current });
        setPoints((rows) => rows.map((p) => ({ ...p, status: "unverified", available: false })));
      }
      try {
        const reply = await api.localHistoryPoints(targetStorePath, verify, ([done, total, point]) => {
          if (pointsReqRef.current !== reqId) return;
          setChecking({ done, total });
          setPoints((rows) => rows.some((p) => p.pointId === point.pointId)
            ? rows.map((p) => p.pointId === point.pointId ? point : p)
            : [...rows, point].sort((a, b) => b.generation - a.generation));
        });
        if (pointsReqRef.current !== reqId) return;
        setPoints(reply.points);
        setShowingPrevious(false);
        if (trackedRecord?.trackingId) {
          const key = JSON.stringify([trackedRecord.trackingId, targetStorePath]);
          if (!lastLists.has(key) && lastLists.size >= 8) lastLists.delete(lastLists.keys().next().value!);
          lastLists.set(key, reply.points.slice(0, 100).map((pt) => ({ ...pt, status: "unverified", available: false })));
        }
        setIncompleteExports(reply.incompleteExports);
        setProtectionWarning(reply.protectionWarning ?? null);
        if (verify) {
          const missing = reply.points.filter((p) => p.status === "missing").length;
          setLocalNotice('検証完了　' + reply.points.length + ' 件中、復元可 ' + (reply.points.length - missing) + ' 件、破損・不足 ' + missing + ' 件');
        }
      } catch (err) {
        if (pointsReqRef.current !== reqId) return;
        setShowingPrevious(false);
        setPoints([]);
        setIncompleteExports([]);
        setProtectionWarning(null);
        reportError(errorText(err));
      } finally {
        if (pointsReqRef.current === reqId) {
          ++pointsReqRef.current;
          setBusy(false);
          setTask("");
          setChecking(null);
          setProgress(null);
        }
      }
    },
    [reportError, trackedRecord?.trackingId],
  );

  const loadVisuals = useCallback(async (targetStorePath: string | null) => {
    const reqId = ++visualsReqRef.current;
    if (!targetStorePath) {
      setVisualTimeline(null);
      setVisualSettings(null);
      setVisualStorage(null);
      return;
    }
    const rawList = await api.localHistoryVisualList(targetStorePath).catch(() => null);
    if (visualsReqRef.current !== reqId) return;

    const normalizedList = normalizeVisualTimelineReply(rawList, targetStorePath);
    let normalizedSettings = normalizedList?.settings ?? null;
    let normalizedStorage = normalizedList?.storage ?? null;

    if (normalizedSettings === null || normalizedStorage === null) {
      const [rawSettings, rawStorage] = await Promise.all([
        normalizedSettings === null
          ? api.localHistoryVisualSettings(targetStorePath).catch(() => null)
          : Promise.resolve(null),
        normalizedStorage === null
          ? api.localHistoryVisualStorage(targetStorePath).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (visualsReqRef.current !== reqId) return;
      if (normalizedSettings === null) {
        normalizedSettings = normalizeVisualSettings(rawSettings);
      }
      if (normalizedStorage === null) {
        normalizedStorage = normalizeVisualStorageBreakdown(rawStorage);
      }
    }

    setVisualTimeline(normalizedList);
    setVisualSettings(normalizedSettings);
    setVisualStorage(normalizedStorage);
    if (normalizedList) {
      setSelectedAvatarId((prev) => {
        if (prev && normalizedList.avatars.some((avatar) => avatar.avatarId === prev)) return prev;
        return (
          normalizedList.selectedAvatarId ??
          pickRepresentativeAvatarId(normalizedList.avatars, normalizedList.items)
        );
      });
    }
  }, []);

  useEffect(() => {
    const previous = effectiveStorePath && trackedRecord?.trackingId
      ? lastLists.get(JSON.stringify([trackedRecord.trackingId, effectiveStorePath]))
      : undefined;
    setShowingPrevious(Boolean(previous?.length));
    setPoints(previous ?? []);
    setIncompleteExports([]);
    setProtectionWarning(null);
    setBusy(false);
    setChecking(null);
    setRestoreTarget(null);
    setRestoreVisualTarget(null);
    setNearestRestoreSource(null);
    setPendingStarBackup(null);
    setRestoreDest("");
    setRestorePlan(null);
    setRestoreError(null);
    setLocalError(null);
    setLocalNotice(null);
    setVisualTimeline(null);
    setVisualSettings(null);
    setVisualStorage(null);
    setOpenPanel((panel) => panel === "capacity" && effectiveStorePath ? panel : null);
    setHeaderMenuOpen(false);
    setLastRestoredDest(null);
    setUserViewMode(null);
    setSelectedAvatarId(null);
    setCompareSelection([null, null]);
    setCompareReply(null);
    setCompareError(null);
    return () => {
      loaded.current = null;
      ++pointsReqRef.current;
      ++visualsReqRef.current;
      ++compareReqSeqRef.current;
    };
  }, [effectiveStorePath, trackedRecord?.trackingId]);

  // local-history-changed イベントを受信したとき、開いているモーダルや比較選択を壊さずに最新化する。
  useEffect(() => {
    if (!effectiveStorePath || movingStore) return;
    let alive = true;
    let stop: (() => void) | null = null;
    void api
      .listenLocalHistoryChanged(() => {
        if (!alive) return;
        void loadVisuals(effectiveStorePath);
        if (!busyRef.current && !restoreBusyRef.current && !checkingRef.current) {
          void loadPoints(effectiveStorePath, false, true);
        }
      })
      .then((unlisten) => {
        if (!alive) unlisten();
        else stop = unlisten;
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      stop?.();
    };
  }, [effectiveStorePath, loadPoints, loadVisuals, movingStore]);

  // 復元モーダルを開いたとき、サムネイルのみ表示中のビジュアル項目はオンデマンドで高解像度キャッシュを取得する。
  useEffect(() => {
    if (!restoreTarget || !restoreVisualTarget || restoreVisualTarget.fullBodyPath) return;
    const store = restoreTarget.storePath;
    const visualId = restoreVisualTarget.visualId;
    let alive = true;
    void api
      .localHistoryVisualEnsureFullCache(store, visualId)
      .then((res) => {
        if (!alive || !res) return;
        const upgradedFullBody = res.fullBodyPath ?? res.manualPath ?? null;
        const upgradedFace = res.facePath ?? null;
        if (!upgradedFullBody && !upgradedFace) return;
        setRestoreVisualTarget((prev) => {
          if (!prev || prev.visualId !== visualId) return prev;
          return {
            ...prev,
            fullBodyPath: upgradedFullBody ?? prev.fullBodyPath,
            faceCloseupPath: upgradedFace ?? prev.faceCloseupPath,
          };
        });
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [restoreTarget, restoreVisualTarget?.visualId, restoreVisualTarget?.fullBodyPath]);

  // A capture changes the catalog even when the project and store paths stay the same.
  const capturedAt = trackedRecord?.lastCapturedAt;
  useEffect(() => {
    const revision = JSON.stringify([effectiveStorePath, capturedAt]);
    if (busy || restoreBusy || loaded.current === revision) return;
    loaded.current = revision;
    void loadPoints(effectiveStorePath, false);
    void loadVisuals(effectiveStorePath);
  }, [effectiveStorePath, capturedAt, busy, restoreBusy, loadPoints, loadVisuals]);

  const pointStatusById = useMemo(() => {
    const map = new Map<string, VisualPointStatus>();
    for (const pt of checkedPoints) {
      if (pt.status === "unverified" || pt.status === "verified" || pt.status === "missing") {
        map.set(pt.pointId, pt.status);
      }
    }
    return map;
  }, [checkedPoints]);

  const visualItems = useMemo(() => {
    const rawItems = visualTimeline?.items ?? [];
    if (pointStatusById.size === 0) return rawItems;
    return rawItems.map((item) => {
      if (!item.pointId) return item;
      const liveStatus = pointStatusById.get(item.pointId);
      if (!liveStatus || liveStatus === item.pointStatus) return item;
      return { ...item, pointStatus: liveStatus };
    });
  }, [visualTimeline, pointStatusById]);

  const resolvedCompareReply = useMemo(() => {
    if (!compareReply || pointStatusById.size === 0) return compareReply;
    const applyStatus = (side: VisualTimelineItem): VisualTimelineItem => {
      if (!side.pointId) return side;
      const liveStatus = pointStatusById.get(side.pointId);
      if (!liveStatus || liveStatus === side.pointStatus) return side;
      return { ...side, pointStatus: liveStatus };
    };
    const left = applyStatus(compareReply.left);
    const right = applyStatus(compareReply.right);
    if (left === compareReply.left && right === compareReply.right) return compareReply;
    return { ...compareReply, left, right };
  }, [compareReply, pointStatusById]);

  const visualAvatars = useMemo(() => visualTimeline?.avatars ?? [], [visualTimeline]);
  const hasVisualItems = visualItems.length > 0;
  const visualsAvailable = visualTimeline !== null || visualSettings !== null;
  const activeViewMode: HistoryViewMode = userViewMode ?? (hasVisualItems ? "visual" : "list");

  const effectiveAvatarId = useMemo(() => {
    if (selectedAvatarId && visualAvatars.some((avatar) => avatar.avatarId === selectedAvatarId)) {
      return selectedAvatarId;
    }
    return selectedAvatarId ?? pickRepresentativeAvatarId(visualAvatars, visualItems);
  }, [selectedAvatarId, visualAvatars, visualItems]);

  const activeAvatar = useMemo(
    () => visualAvatars.find((avatar) => avatar.avatarId === effectiveAvatarId) ?? null,
    [visualAvatars, effectiveAvatarId],
  );

  const scopedVisualItems = useMemo(() => {
    if (!effectiveAvatarId) return visualItems;
    return visualItems.filter((item) => item.avatarId === effectiveAvatarId);
  }, [effectiveAvatarId, visualItems]);

  const defaultComparePair = useMemo<[string | null, string | null]>(() => {
    if (scopedVisualItems.length === 0) return [null, null];
    const autoCaptured = scopedVisualItems.filter(
      (item) => !item.uncapturedPoint && item.kind === "auto_capture",
    );
    const anyCaptured = scopedVisualItems.filter((item) => !item.uncapturedPoint);
    const pool =
      autoCaptured.length >= 2
        ? autoCaptured
        : anyCaptured.length >= 2
          ? anyCaptured
          : scopedVisualItems;
    const chronological = [...pool].sort(
      (a, b) => (Date.parse(a.capturedAt) || 0) - (Date.parse(b.capturedAt) || 0),
    );
    if (chronological.length === 1) return [chronological[0].visualId, chronological[0].visualId];
    return [
      chronological[chronological.length - 2].visualId,
      chronological[chronological.length - 1].visualId,
    ];
  }, [scopedVisualItems]);

  const effectiveCompareLeftId = compareSelection[0] ?? defaultComparePair[0];
  const effectiveCompareRightId = compareSelection[1] ?? defaultComparePair[1];

  useEffect(() => {
    if (
      activeViewMode !== "compare" ||
      !effectiveStorePath ||
      !effectiveCompareLeftId ||
      !effectiveCompareRightId
    ) {
      setCompareLoading(false);
      return;
    }
    const reqId = ++compareReqSeqRef.current;
    setCompareLoading(true);
    setCompareError(null);
    void api
      .localHistoryVisualCompare(
        effectiveStorePath,
        effectiveCompareLeftId,
        effectiveCompareRightId,
        effectiveAvatarId,
      )
      .then((raw) => {
        if (compareReqSeqRef.current !== reqId) return;
        setCompareReply(normalizeVisualCompareReply(raw, effectiveStorePath));
      })
      .catch((err) => {
        if (compareReqSeqRef.current !== reqId) return;
        setCompareReply(null);
        setCompareError(errorText(err));
      })
      .finally(() => {
        if (compareReqSeqRef.current === reqId) {
          setCompareLoading(false);
        }
      });
    return () => {
      if (compareReqSeqRef.current === reqId) {
        ++compareReqSeqRef.current;
      }
    };
  }, [
    activeViewMode,
    effectiveStorePath,
    effectiveCompareLeftId,
    effectiveCompareRightId,
    effectiveAvatarId,
  ]);

  async function handleChooseCustomRoot() {
    if (!isTauri()) {
      reportError("ブラウザ見本では保存先フォルダの選択を開けません。");
      return;
    }
    const picked = await chooseFolder("このプロジェクトのバックアップ先を選択");
    if (!picked) return;
    setCustomHistoryRoot(picked);
  }

  async function handleStartTracking(mode: "new" | "relink", relinkStorePath: string | null = null) {
    if (!projectPath) return;
    const jobKey = `start:${Date.now()}`;
    setBusy(true);
    setActiveJobKey(jobKey);
    setLocalError(null);
    setLocalNotice(null);
    try {
      const res = await api.localHistoryStartProject(
        projectPath,
        projectName,
        customHistoryRoot,
        mode,
        relinkStorePath,
        jobKey,
      );
      if (!res.capture.published || !["published", "published_pending_post_process"].includes(res.capture.publishStatus)) {
        reportError(
          `初回の履歴作成の結果が確定しませんでした（操作 ${res.capture.opId || "不明"}）。保存先の変更・やり直し・取り消しを選べます。${res.capture.message ? ` ${res.capture.message}` : ""}`,
        );
      } else if (res.project.state !== "active") {
        reportNotice("初回の履歴は保存しました。自動記録は保留中です。フォルダを確認し、旧履歴に再紐付けしてください。", true);
      } else {
        reportNotice(
          `「${projectName}」の自動記録を開始しました。以降は導入前と Unity 終了時に自動で履歴を残します。`,
          true,
        );
      }
      onCaptured?.(res.capture.storePath);
      onStoresChanged?.();
      if (!onStoresChanged) await loadPoints(res.capture.storePath, false);
    } catch (err) {
      reportError(errorText(err));
    } finally {
      setBusy(false);
      setActiveJobKey(null);
    }
  }

  async function handleProjectStateAction(
    action: "pause" | "resume" | "untrack" | "relink",
    overrideNewPath: string | null = null,
  ) {
    if (!trackedRecord) return;
    if (action === "relink" && !await confirmAction(
      "次のプロジェクトを旧履歴に紐付け、自動記録を再開しますか？\n\n" +
      (overrideNewPath ?? trackedRecord.projectPath) + "\n\n履歴の保存先　" + trackedRecord.storePath +
      "\n同じプロジェクトの履歴であることを確認してください。",
    )) return;
    if (action === "untrack") {
      const ok = await confirmAction(
        `「${projectName}」の自動記録（管理）を解除しますか？\n\nこれまでに保存された履歴データは削除されず、必要なときは別フォルダへ復元できます。`,
      );
      if (!ok) return;
    }
    setBusy(true);
    setLocalError(null);
    setLocalNotice(null);
    try {
      await api.localHistorySetProjectState(trackedRecord.trackingId, action, overrideNewPath);
      if (action === "pause") {
        reportNotice(`「${projectName}」の自動記録を一時停止しました（既存の履歴はそのまま残ります）`);
      } else if (action === "resume") {
        reportNotice(`「${projectName}」の自動記録を再開しました`);
      } else if (action === "relink") {
        reportNotice(`「${projectName}」を旧履歴に再紐付けし、自動記録を再開しました`);
      } else {
        reportNotice(`「${projectName}」の自動記録を解除しました（保存済み履歴ファイルは残っています）`);
      }
      onStoresChanged?.();
    } catch (err) {
      reportError(errorText(err));
      onStoresChanged?.();
    } finally {
      setBusy(false);
    }
  }

  async function handlePickRelinkFolder() {
    if (!trackedRecord) return;
    if (!isTauri()) {
      reportError("ブラウザ見本では移動先フォルダの選択を開けません。");
      return;
    }
    const picked = await chooseFolder("移動先の Unity プロジェクトフォルダを選択");
    if (!picked) return;
    await handleProjectStateAction("relink", picked);
  }

  async function handleManualCheckpoint() {
    if (!projectPath) return;
    const jobKey = `capture:${Date.now()}`;
    setBusy(true);
    setActiveJobKey(jobKey);
    setLocalError(null);
    setLocalNotice(null);
    try {
      const res = await api.localHistoryCapture(projectPath, projectName, "manual", jobKey);
      if (res.publishStatus === "uncertain") {
        reportError(
          `保存結果が未確定です（操作 ${res.opId}）。自動再保存は行いません。一覧を更新して確認してください。${res.message ? ` ${res.message}` : ""}`,
        );
      } else if (!res.published || res.publishStatus === "not_published") {
        reportError(`保存は確定しませんでした。${res.message ?? ""}`);
      } else if (res.publishStatus === "published_pending_post_process") {
        reportNotice(
          `「${projectName}」の区切りを残しました。索引や保存記録の後処理が残っています。${res.message ?? ""}`,
          true,
        );
      } else {
        reportNotice(res.message || `「${projectName}」の今の状態を区切りとして残しました`, Boolean(res.message));
      }
      onCaptured?.(res.storePath);
      onStoresChanged?.();
      if (!onStoresChanged || !res.published) await loadPoints(res.storePath, false);
    } catch (err) {
      reportError(errorText(err));
    } finally {
      setBusy(false);
      setActiveJobKey(null);
    }
  }

  async function handleAckImportAlert(importId: string) {
    setBusy(true);
    try {
      await api.localHistoryAckImportAlert(importId);
      reportNotice("導入状態の確認を完了しました");
      onStoresChanged?.();
    } catch (err) {
      reportError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleCancelActive() {
    if (!activeJobKey) return;
    await api.localHistoryCancelJob(activeJobKey);
  }

  async function handleVerifyPoint(pointId: string) {
    if (!effectiveStorePath) return;
    setBusy(true);
    setTask("この時点を検証中…");
    setLocalError(null);
    try {
      const updated = await api.localHistoryDescribe(effectiveStorePath, pointId);
      setPoints((prev) => prev.map((p) => (p.pointId === pointId ? updated : p)));
      reportNotice(`世代 ${updated.generation} の確認結果: ${historyStatusLabel(updated.status)}`);
    } catch (err) {
      reportError(errorText(err));
    } finally {
      setBusy(false);
      setTask("");
    }
  }

  async function promoteBackup(pt: LocalHistoryPointView) {
    if (busy || !trackedRecord?.storePath || pt.reason !== "working_backup" ||
        (trackingState !== "active" && trackingState !== "paused")) return;
    const store = trackedRecord.storePath;
    const request = ++pointsReqRef.current;
    setBusy(true);
    setTask("バックアップを確認して履歴に残しています…");
    setLocalError(null);
    setLocalNotice(null);
    try {
      await api.localHistoryPromoteBackup(store, pt.pointId);
      if (request !== pointsReqRef.current) return;
      reportNotice("バックアップを改変履歴に残しました。自動整理の対象から外れます。");
      onStoresChanged?.();
      await loadPoints(store, false);
      void loadVisuals(store);
    } catch (err) {
      if (request === pointsReqRef.current) reportError(errorText(err));
    } finally {
      if (request === pointsReqRef.current) {
        setBusy(false);
        setTask("");
      }
    }
  }

  useEffect(() => {
    if (!headerMenuOpen) return;
    const close = () => setHeaderMenuOpen(false);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setHeaderMenuOpen(false);
        headerMenuTriggerRef.current?.focus();
      }
    };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [headerMenuOpen]);

  async function handleToggleProtect(pt: LocalHistoryPointView) {
    if (!effectiveStorePath) return;
    setBusy(true);
    setLocalError(null);
    try {
      const updated = await api.localHistoryProtect(effectiveStorePath, pt.pointId, !pt.protected);
      setPoints((prev) => prev.map((p) => (p.pointId === pt.pointId ? { ...p, protected: updated.protected } : p)));
      setOpenPanel(null);
      reportNotice(
        updated.protected
          ? `世代 ${pt.generation} を保護しました`
          : `世代 ${pt.generation} の保護を解除しました`,
      );
      void loadVisuals(effectiveStorePath);
    } catch (err) {
      reportError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleLogicalDelete(pt: LocalHistoryPointView) {
    if (!effectiveStorePath || pt.protected) return;
    const ok = await confirmAction(
      `${formatHistoryDate(pt.capturedAt)}（世代 ${pt.generation}）を履歴の一覧から削除しますか？\n\nこの時点には復元できなくなります。保存したデータは残るため、ディスクの空き容量は増えません。`,
    );
    if (!ok) return;
    setBusy(true);
    setLocalError(null);
    try {
      await api.localHistoryLogicalDelete(effectiveStorePath, pt.pointId);
      setDiffId(null);
      setOpenPanel(null);
      reportNotice(`世代 ${pt.generation} を履歴の一覧から削除しました。保存したデータは残っています。`);
      onStoresChanged?.();
      await loadPoints(effectiveStorePath, false);
      void loadVisuals(effectiveStorePath);
    } catch (err) {
      reportError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  function openRestoreDialog(
    pt: LocalHistoryPointView,
    source = effectiveStorePath,
    visualOverride?: VisualTimelineItem | null,
  ) {
    if (!source) return;
    setRestoreTarget({ ...pt, storePath: source });
    setRestoreVisualTarget(
      visualOverride !== undefined
        ? visualOverride
        : pickVisualForPoint(pt.pointId, visualItems, effectiveAvatarId),
    );
    setRestoreDest("");
    setRestorePlan(null);
    setRestoreError(null);
  }

  async function handleRestoreFromVisual(item: VisualTimelineItem) {
    if (!effectiveStorePath) return;
    if (isVisualItemDirectlyRestorable(item) && item.pointId) {
      const livePoint = checkedPoints.find(
        (pt) => pt.pointId === item.pointId && pt.status !== "missing",
      );
      if (livePoint) {
        openRestoreDialog(livePoint, effectiveStorePath, item);
        return;
      }
      try {
        const described = await api.localHistoryDescribe(effectiveStorePath, item.pointId);
        if (described && described.status !== "missing" && described.available !== false) {
          openRestoreDialog(described, effectiveStorePath, item);
          return;
        }
      } catch {
        // 復元点の直接確認に失敗した場合は近傍復元点ピッカーへフォールバックする。
      }
    }
    setNearestRestoreSource(item);
  }

  async function handleSelectNearestCandidate(
    candidate: NearestRestorableCandidate | VisualTimelineItem,
  ) {
    setNearestRestoreSource(null);
    if (!effectiveStorePath || !candidate.pointId) return;
    const byVisualId = candidate.visualId
      ? visualItems.find((item) => item.visualId === candidate.visualId) ?? null
      : null;
    const matchedVisual =
      byVisualId ?? pickVisualForPoint(candidate.pointId, visualItems, effectiveAvatarId);
    const livePoint = checkedPoints.find(
      (pt) => pt.pointId === candidate.pointId && pt.status !== "missing",
    );
    if (livePoint) {
      openRestoreDialog(livePoint, effectiveStorePath, matchedVisual);
      return;
    }
    try {
      const described = await api.localHistoryDescribe(effectiveStorePath, candidate.pointId);
      openRestoreDialog(described, effectiveStorePath, matchedVisual);
    } catch (err) {
      reportError(errorText(err));
    }
  }

  function handleComparePick(visualId: string) {
    setCompareSelection((prev) => {
      if (prev[0] === visualId) return [prev[1], null];
      if (prev[1] === visualId) return [prev[0], null];
      if (!prev[0]) return [visualId, null];
      if (!prev[1]) {
        setUserViewMode("compare");
        return [prev[0], visualId];
      }
      setUserViewMode("compare");
      return [prev[1], visualId];
    });
  }

  function handleComparePair(leftId: string, rightId: string) {
    setCompareSelection([leftId, rightId]);
    setUserViewMode("compare");
  }

  async function handleStarVisual(
    item: VisualTimelineItem,
    starred: boolean,
    promoteWorkingBackup?: boolean,
  ) {
    if (!effectiveStorePath || visualBusy || item.uncapturedPoint) return;
    if (
      starred &&
      !item.starred &&
      item.restoreState === "working_backup" &&
      promoteWorkingBackup === undefined
    ) {
      setPendingStarBackup(item);
      return;
    }
    setVisualBusy(true);
    setLocalError(null);
    try {
      await api.localHistoryVisualSetStar(
        effectiveStorePath,
        item.visualId,
        starred,
        promoteWorkingBackup,
        item.note ?? null,
      );
      if (promoteWorkingBackup) {
        reportNotice("お気に入りに登録し、永続履歴へ昇格しました。自動整理の対象から外れます。");
        onStoresChanged?.();
        await Promise.all([loadPoints(effectiveStorePath, false), loadVisuals(effectiveStorePath)]);
      } else {
        reportNotice(starred ? "お気に入りに登録しました" : "お気に入りを解除しました");
        await loadVisuals(effectiveStorePath);
      }
    } catch (err) {
      reportError(errorText(err));
    } finally {
      setVisualBusy(false);
    }
  }

  async function handleProtectPointById(pointId: string, nextProtected: boolean) {
    if (!effectiveStorePath) return;
    const existing = checkedPoints.find((pt) => pt.pointId === pointId);
    if (existing) {
      await handleToggleProtect({ ...existing, protected: !nextProtected });
      return;
    }
    setBusy(true);
    setLocalError(null);
    try {
      const updated = await api.localHistoryProtect(effectiveStorePath, pointId, nextProtected);
      setPoints((prev) =>
        prev.map((p) => (p.pointId === pointId ? { ...p, protected: updated.protected } : p)),
      );
      reportNotice(updated.protected ? "この時点を保護しました" : "この時点の保護を解除しました");
      await loadVisuals(effectiveStorePath);
    } catch (err) {
      reportError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleAttachManualPhoto(avatarId: string, targetPointId?: string) {
    if (!effectiveStorePath || visualBusy) return;
    if (!isTauri()) {
      reportError("ブラウザ見本では写真ファイルを選択できません。");
      return;
    }
    let filePath: string | null = null;
    try {
      filePath = await chooseHistoryPhoto();
    } catch (err) {
      reportError(errorText(err));
      return;
    }
    if (!filePath) return;
    const resolvedAvatarId = avatarId || selectedAvatarId || visualAvatars[0]?.avatarId || "";
    setVisualBusy(true);
    setLocalError(null);
    try {
      await api.localHistoryVisualAttachPhoto(
        effectiveStorePath,
        resolvedAvatarId,
        filePath,
        targetPointId ?? null,
        null,
        null,
      );
      reportNotice("お気に入り写真を追加しました");
      await loadVisuals(effectiveStorePath);
    } catch (err) {
      reportError(errorText(err));
    } finally {
      setVisualBusy(false);
    }
  }

  async function handleSetCover(avatarId: string, visualId: string) {
    if (!effectiveStorePath || visualBusy) return;
    setVisualBusy(true);
    setLocalError(null);
    try {
      await api.localHistoryVisualUpdateAvatar(effectiveStorePath, avatarId, {
        coverVisualId: visualId,
      });
      reportNotice("アルバムの表紙を更新しました");
      await loadVisuals(effectiveStorePath);
    } catch (err) {
      reportError(errorText(err));
    } finally {
      setVisualBusy(false);
    }
  }

  async function handleResetFraming(avatarId: string) {
    if (!effectiveStorePath || visualBusy) return;
    setVisualBusy(true);
    setLocalError(null);
    try {
      await api.localHistoryVisualUpdateAvatar(effectiveStorePath, avatarId, {
        resetFraming: true,
      });
      reportNotice("次回の自動撮影で基準構図を再調整するよう予約しました");
      await loadVisuals(effectiveStorePath);
    } catch (err) {
      reportError(errorText(err));
    } finally {
      setVisualBusy(false);
    }
  }

  async function handleSetPrimaryAvatar(avatarId: string, isPrimary: boolean) {
    if (!effectiveStorePath || visualBusy) return;
    setVisualBusy(true);
    setLocalError(null);
    try {
      await api.localHistoryVisualUpdateAvatar(effectiveStorePath, avatarId, {
        setPrimary: isPrimary,
      });
      if (isPrimary) {
        setSelectedAvatarId(avatarId);
      }
      reportNotice(isPrimary ? "代表アバターに設定しました" : "代表アバターの固定を解除しました");
      await loadVisuals(effectiveStorePath);
    } catch (err) {
      reportError(errorText(err));
    } finally {
      setVisualBusy(false);
    }
  }

  async function handleSaveVisualSettings(next: VisualSettings) {
    if (!effectiveStorePath) return;
    const rawUpdated = await api.localHistoryVisualSettings(effectiveStorePath, next);
    const updated = normalizeVisualSettings(rawUpdated);
    if (updated) setVisualSettings(updated);
    await loadVisuals(effectiveStorePath);
  }

  async function handleClearVisualCache() {
    if (!effectiveStorePath) return;
    await api.localHistoryVisualClearCache(effectiveStorePath);
    const rawStorage = await api.localHistoryVisualStorage(effectiveStorePath).catch(() => null);
    const normalizedStorage = normalizeVisualStorageBreakdown(rawStorage);
    if (normalizedStorage) {
      setVisualStorage(normalizedStorage);
    }
  }

  async function handleRequestRecapture(
    avatarId: string,
    evalMode?: "saved_assets" | "post_build",
  ) {
    if (!effectiveStorePath || visualBusy) return;
    setVisualBusy(true);
    setLocalError(null);
    try {
      await api.localHistoryVisualRequestRecapture(
        effectiveStorePath,
        avatarId,
        evalMode ?? null,
      );
      reportNotice("Unity に再撮影を予約しました（起動中なら自動で撮影されます）");
    } catch (err) {
      reportError(errorText(err));
      throw err;
    } finally {
      setVisualBusy(false);
    }
  }

  async function handleMoveStore(dest: string) {
    if (!effectiveStorePath || !trackedRecord?.storePath || busy || visualBusy || restoreBusy || incompleteExports.length) return;
    setMovingStore(true);
    setLocalError(null);
    setLocalNotice(null);
    try {
      const res = await api.localHistoryMoveStore(effectiveStorePath, dest);
      setLastMove({ ...res, oldStorePath: effectiveStorePath });
      const summary = `バックアップ先を変更しました。復元点 ${res.verifiedPoints} 件と画像 ${res.verifiedVisualBlobs} 件を検証済みです。\n${res.newStorePath}`;
      const warning = res.warning?.trim() || null;
      shellRef.current?.notify(warning ? `${summary}\n${warning}` : summary, undefined, { persist: true });
      onStoresChanged?.();
    } catch (err) {
      shellRef.current?.fail(errorText(err));
      throw err;
    } finally {
      setMovingStore(false);
    }
  }

  async function handlePromoteWorkingBackupById(pointId: string) {
    const target = backups.find((pt) => pt.pointId === pointId);
    if (target) {
      await promoteBackup(target);
      return;
    }
    if (!effectiveStorePath || busy) return;
    const request = ++pointsReqRef.current;
    setBusy(true);
    setTask("バックアップを確認して履歴に残しています…");
    setLocalError(null);
    try {
      await api.localHistoryPromoteBackup(effectiveStorePath, pointId);
      if (request !== pointsReqRef.current) return;
      reportNotice("バックアップを改変履歴に残しました。自動整理の対象から外れます。");
      onStoresChanged?.();
      await loadPoints(effectiveStorePath, false);
      void loadVisuals(effectiveStorePath);
    } catch (err) {
      if (request === pointsReqRef.current) reportError(errorText(err));
    } finally {
      if (request === pointsReqRef.current) {
        setBusy(false);
        setTask("");
      }
    }
  }

  function handleOpenPointDetail(pointId: string) {
    setDiffId(pointId);
    setUserViewMode("list");
  }

  async function openImportRestore(entry: ImportLedgerEntry) {
    setRestoreBusy(true);
    setLocalError(null);
    try {
      if (!entry.storePath || !entry.beforePointId) throw new Error("記録に保存先または時点がありません。");
      const point = await api.localHistoryDescribe(entry.storePath, entry.beforePointId);
      if (point.pointId !== entry.beforePointId || !point.available || !point.capturedAt) {
        throw new Error("導入前の時点を確認できません。");
      }
      openRestoreDialog(point, entry.storePath);
    } catch (err) {
      reportError(errorText(err) + " 「改変履歴」で導入当時の保存先（" + (entry.storePath || "不明") + "）を再指定してください。");
    } finally {
      setRestoreBusy(false);
    }
  }

  async function runRestorePlan(pointId: string, destination: string) {
    if (!restoreTarget || restoreTarget.pointId !== pointId) return;
    const trimmed = destination.trim();
    if (!trimmed) {
      setRestoreError("復元先の空フォルダを指定してください");
      return;
    }
    setRestoreBusy(true);
    setRestoreError(null);
    try {
      const plan = await api.localHistoryPlanExport(restoreTarget.storePath, pointId, trimmed);
      setRestorePlan(plan);
      if (plan.missingCount > 0) {
        setRestoreError(
          `原本に不足・破損が ${plan.missingCount} 件あるため、この時点は復元できません。別の時点を選んでください。`,
        );
      }
    } catch (err) {
      setRestorePlan(null);
      setRestoreError(errorText(err));
    } finally {
      setRestoreBusy(false);
    }
  }

  async function pickRestoreFolder() {
    if (!restoreTarget) return;
    if (!isTauri()) {
      setRestoreError("ブラウザ見本では OS のフォルダ選択を開けません。下の「パスを直接入力」を使ってください。");
      return;
    }
    const picked = await chooseFolder("復元先の新規または空フォルダを選択（元プロジェクトとは別）");
    if (!picked) return;
    setRestoreDest(picked);
    setRestorePlan(null);
    await runRestorePlan(restoreTarget.pointId, picked);
  }

  async function executeRestore() {
    if (!restoreTarget || !restorePlan || restorePlan.missingCount > 0) return;
    if (
      restorePlan.storePath !== restoreTarget.storePath ||
      restorePlan.pointId !== restoreTarget.pointId ||
      restorePlan.destination.toLowerCase() !== restoreDest.trim().toLowerCase()
    ) {
      setRestorePlan(null);
      setRestoreError("復元先が変更されたため、もう一度確認してください");
      return;
    }
    const ok = await confirmAction(
      `${formatHistoryDate(restoreTarget.capturedAt)}（必要容量 ${formatHistoryBytes(restorePlan.requiredBytes)}）を次の空フォルダへ復元します。\n${restorePlan.destination}\n\n元のプロジェクトフォルダは変更しません。続けますか？`,
    );
    if (!ok) return;
    const jobKey = `export:${restorePlan.exportId}`;
    setRestoreBusy(true);
    setProgress(null);
    setActiveJobKey(jobKey);
    setRestoreError(null);
    try {
      const result = await api.localHistoryExport(
        restorePlan.storePath,
        restorePlan.pointId,
        restorePlan.destination,
        restorePlan.exportId,
        jobKey,
      );
      const dest = restorePlan.destination;
      repairs.refresh();
      setRestoreTarget(null);
      setRestoreVisualTarget(null);
      setRestorePlan(null);
      setRestoreDest("");
      setLastRestoredDest(dest);
      reportNotice("別フォルダへ復元しました　" + dest + "　" + (result.vpmNotice ?? ""), true);
    } catch (err) {
      setRestoreError(errorText(err));
    } finally {
      setRestoreBusy(false);
      setActiveJobKey(null);
    }
  }

  async function repairDependencies(repairTarget: RepairTarget) {
    if (repairBusy) return;
    setRepairBusy(true);
    clearRepairError(repairTarget.exportId);
    try {
      const { exportId, destination, editorVersion } = repairTarget;
      if (repairTarget.blockedReason || !editorVersion) return;
      if (repairTarget.registrationFailed) {
        await api.localHistoryRetryRegistration(repairTarget.storePath, exportId);
        repairs.refresh();
        reportNotice("復元先を再確認し、VPM 取得先に登録しました。");
        return;
      }
      const packages = await api.localHistoryRestoreDependencies(exportId, null, editorVersion);
      if (!packages.length) {
        repairs.remove(exportId);
        reportNotice("自動取得できる不足パッケージはありません。既存のバージョン違いなどは復元先で確認してください。");
        return;
      }
      const ok = await confirmAction(
        "Unity " + editorVersion + " の復元先に、登録済みの VPM リポジトリから次のパッケージを取得します。\n\n" +
        packages.join("\n") + "\n\n追加先　" + destination +
        "\n既存のファイルは上書きしません。取得元とパッケージを信頼できる場合のみ続けてください。",
      );
      if (!ok) return;
      const installed = await api.localHistoryRestoreDependencies(exportId, packages, editorVersion);
      reportNotice("復元先に追加しました　" + installed.join("、") + "。既存のバージョン違いは変更していません。", true);
      repairs.remove(exportId);
    } catch (err) {
      const message = errorText(err);
      setRepairErrors((previous) => ({ ...previous, [repairTarget.exportId]: message }));
      repairs.retainFailure(repairTarget, message);
    } finally {
      setRepairBusy(false);
    }
  }

  async function handleResumeExport(exportId: string) {
    if (!effectiveStorePath) return;
    const jobKey = `export:${exportId}`;
    setBusy(true);
    setProgress(null);
    setActiveJobKey(jobKey);
    setTask("復元を再開中…");
    try {
      const notice = await api.localHistoryResumeExport(effectiveStorePath, exportId, jobKey);
      repairs.refresh();
      reportNotice("中断していた復元を完了しました。" + (notice ?? ""));
      setActiveJobKey(null);
      await loadPoints(effectiveStorePath, false);
    } catch (err) {
      reportError(errorText(err));
    } finally {
      setActiveJobKey(null);
      setProgress(null);
      setBusy(false);
      setTask("");
    }
  }

  async function handleCancelExport(exportId: string) {
    if (!effectiveStorePath) return;
    const ok = await confirmAction(
      "中断中の復元ステージを安全に取り消しますか？（元の履歴とプロジェクトは残ります）",
    );
    if (!ok) return;
    setBusy(true);
    try {
      await api.localHistoryCancelExport(effectiveStorePath, exportId);
      reportNotice("中断中の復元を取り消しました");
      await loadPoints(effectiveStorePath, false);
    } catch (err) {
      reportError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const currentVisualForRestore = useMemo(() => {
    if (!restoreVisualTarget) return null;
    const sameAvatar = visualItems.filter((item) => item.avatarId === restoreVisualTarget.avatarId);
    const capturedAuto = sameAvatar.filter(
      (item) => !item.uncapturedPoint && item.kind === "auto_capture",
    );
    const capturedAny = sameAvatar.filter((item) => !item.uncapturedPoint);
    const pool =
      capturedAuto.length > 0 ? capturedAuto : capturedAny.length > 0 ? capturedAny : sameAvatar;
    if (pool.length === 0) return null;
    return pool.reduce((latest, candidate) =>
      (Date.parse(candidate.capturedAt) || 0) > (Date.parse(latest.capturedAt) || 0) ? candidate : latest,
    );
  }, [restoreVisualTarget, visualItems]);

  const nearestCandidates = useMemo(() => {
    if (!nearestRestoreSource) {
      return { previousCandidate: null, nextCandidate: null };
    }
    return findNearestRestorableCandidates(nearestRestoreSource, checkedPoints, visualItems);
  }, [nearestRestoreSource, checkedPoints, visualItems]);

  const diffAddedCount = restorePlan?.workspaceDiff.filter((d) => d.change === "added").length ?? 0;
  const diffChangedCount = restorePlan?.workspaceDiff.filter((d) => d.change === "changed").length ?? 0;
  const diffDeletedCount = restorePlan?.workspaceDiff.filter((d) => d.change === "deleted").length ?? 0;
  const lowRestoreSpace =
    restorePlan != null &&
    restorePlan.destinationFreeBytes != null &&
    restorePlan.destinationFreeBytes < restorePlan.requiredBytes;

  return (
    <div className="local-history-timeline" aria-busy={busy || undefined}>
      {/* R13: 導入結果未確認アラート（自動再投入なし・導入前時点への救出導線） */}
      {unresolvedImports.length > 0 && (
        <div className="project-sync-card" role="alert">
          <div className="project-sync-row-title">
            <h3>パッケージ導入の完了を確認できませんでした</h3>
            <span className="badge unity-inspect-stop">要確認</span>
          </div>
          <p className="meta">
            導入前の履歴は保存済みですが、導入完了の応答を確認できないまま終了・中断しました。安全のため自動再投入は行いません。導入前の時点を別フォルダへ救出して状態を確認してください。
          </p>
          <ul className="project-sync-list">
            {unresolvedImports.map((entry) => (
              <li key={entry.importId} className="project-sync-row">
                <div className="project-sync-row-head">
                  <div className="project-sync-row-title">
                    <strong>
                      {entry.packageNames.length > 0
                        ? entry.packageNames.join(", ")
                        : `導入 ID ${entry.importId.slice(0, 8)}`}
                    </strong>
                    <span className="badge unity-inspect-stop">
                      {entry.phase === "unknown" ? "台帳の修復後、導入結果を確認できません" : entry.phase === "started" ? "導入開始後に応答なし" : "導入予定のまま未完了"}
                    </span>
                  </div>
                  <div className="row-actions">
                    <button
                      className="button primary"
                      type="button"
                      disabled={busy || restoreBusy}
                      onClick={() => void openImportRestore(entry)}
                    >
                      導入前の時点を別フォルダへ救出…
                    </button>
                    <button
                      className="button secondary"
                      type="button"
                      disabled={busy}
                      onClick={() => void handleAckImportAlert(entry.importId)}
                    >
                      確認済みにする
                    </button>
                  </div>
                </div>
                <p className="meta">
                  導入前時点: <code>{entry.beforePointId.slice(0, 8)}</code> · 最終更新:{" "}
                  {formatHistoryDate(entry.updatedAt)}
                </p>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* プロジェクト状態ヘッダー & 整理された操作バー */}
      <div className={`project-sync-card lhv-status-header${activeViewMode === "compare" ? " is-compact" : ""}`}>
        <div className="project-sync-row-head">
          <div className="project-sync-row-title">
            <h3>{projectName}</h3>
            <span
              className={
                trackingState === "needs_relink" || trackingState === "initializing"
                  ? "badge lhv-warn-label"
                  : trackingState === "active"
                    ? "badge new-file"
                    : "badge"
              }
            >
              {trackingStateLabel(trackingState)}
            </span>
            {unityRunning && <span className="badge">Unity 起動中</span>}
            {history.length > 0 && <span className="badge">履歴 {history.length} 件</span>}
          </div>
          <div className="row-actions">
            {trackingState === "active" && trackedRecord && projectPath && activeViewMode !== "compare" && (
              <button
                className="button primary"
                type="button"
                disabled={busy || unityRunning}
                title={
                  unityRunning
                    ? extensionReady
                      ? `Unity の「Tools > ${unityProductName()} > 今の状態を履歴に残す」から記録できます`
                      : "Unity を閉じてから記録してください"
                    : "自動記録とは別に、今の状態を区切りとして残します"
                }
                onClick={() => void handleManualCheckpoint()}
              >
                今の状態を残す
              </button>
            )}
            {trackingState === "paused" && trackedRecord && (
              <button
                className="button primary"
                type="button"
                disabled={busy}
                onClick={() => void handleProjectStateAction("resume")}
              >
                記録を再開
              </button>
            )}
            {effectiveStorePath && (
              <button
                className="button secondary"
                type="button"
                disabled={busy}
                aria-expanded={openPanel !== null}
                onClick={() => setOpenPanel((cur) => (cur ? null : "capacity"))}
              >
                保存先・容量・設定
              </button>
            )}
            {(effectiveStorePath || (trackedRecord && (trackingState === "active" || trackingState === "paused"))) && (
              <div className="lhv-more-wrap" onClick={(event) => event.stopPropagation()}>
                <button
                  ref={headerMenuTriggerRef}
                  className="button project-more-btn lhv-more-trigger"
                  type="button"
                  aria-label="改変履歴の管理メニュー"
                  aria-haspopup="menu"
                  aria-expanded={headerMenuOpen}
                  disabled={busy}
                  onClick={() => setHeaderMenuOpen((open) => !open)}
                >
                  ⋯
                </button>
                {headerMenuOpen && (
                  <div className="account-popover lhv-header-popover" role="menu">
                    {trackingState === "active" && trackedRecord && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setHeaderMenuOpen(false);
                          headerMenuTriggerRef.current?.focus();
                          void handleProjectStateAction("pause");
                        }}
                      >
                        記録を一時停止
                      </button>
                    )}
                    {effectiveStorePath && (
                      <>
                        {trackedRecord?.storePath && (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setHeaderMenuOpen(false);
                              setOpenPanel("capacity");
                              window.requestAnimationFrame(() => capacityTabRef.current?.focus());
                            }}
                          >
                            バックアップ先を確認・変更
                          </button>
                        )}
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setHeaderMenuOpen(false);
                            headerMenuTriggerRef.current?.focus();
                            void loadPoints(effectiveStorePath, true);
                          }}
                        >
                          全時点を検証
                        </button>
                      </>
                    )}
                    {trackedRecord && (trackingState === "active" || trackingState === "paused") && (
                      <>
                        <div className="project-menu-sep" role="separator" />
                        <button
                          type="button"
                          role="menuitem"
                          className="danger"
                          onClick={() => {
                            setHeaderMenuOpen(false);
                            headerMenuTriggerRef.current?.focus();
                            void handleProjectStateAction("untrack");
                          }}
                        >
                          管理を解除
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
        {activeViewMode !== "compare" && (
          <>
            {projectPath && <p className="meta project-sync-path">{projectPath}</p>}
            {trackingState === "active" && (
              <p className="meta">
                Unity 終了後に改変履歴を残します。
                {extensionReady && (
                  <>拡張からの導入前にも保存し、作業中は編集が止まってから約 30 秒後にバックアップします。</>
                )}
                {trackedRecord?.lastCapturedAt && (
                  <>
                    {" "}
                    最終記録: {formatHistoryDate(trackedRecord.lastCapturedAt)} ·{" "}
                    {historyReasonLabel(trackedRecord.lastReason ?? "manual")}
                  </>
                )}
              </p>
            )}
            {trackingState === "paused" && (
              <p className="meta">
                自動記録を一時停止しています。これまでに残った履歴の確認と別フォルダへの復元はいつでも行えます。
              </p>
            )}
            {trackedRecord && (trackingState === "active" || trackingState === "paused") && (
              <HistoryExtensionNotice
                check={extensionCheck}
                trackingId={trackedRecord.trackingId}
                projectId={projectId}
              />
            )}
            <BackupWarning project={trackedRecord} />
            {trackedRecord?.lastError && (
              <p className="note-strong error-text">{trackedRecord.lastError}</p>
            )}
            {unityRunning && trackingState === "active" && (
              <p className="meta">
                Unity が起動中です。終了後に自動で履歴を残します。
                {extensionReady && (
                  <>今すぐ残すには Unity のメニュー「Tools &gt; {unityProductName()} &gt; 今の状態を履歴に残す」を使ってください。</>
                )}
              </p>
            )}
            {!projectPath && (
              <p className="meta">
                元のプロジェクトが見つからないか一覧外のため、保存済み履歴の確認と別フォルダ復元のみ行えます。
              </p>
            )}
          </>
        )}
      </div>

      {/* 再紐付け待ち（同一パス別プロジェクト混入防止・移動検出） */}
      {trackingState === "needs_relink" && trackedRecord && (
        <div className="project-sync-card" role="alert">
          <h3>自動記録を保留しています</h3>
          <p className="meta">
            {trackedRecord.needsRelinkReason ??
              "プロジェクトフォルダが移動されたか、同じ場所に別のプロジェクトが配置された可能性があります。旧履歴への混入を防ぐため自動記録を止めています。"}
          </p>
          <div className="row-actions">
            <button
              className="button primary"
              type="button"
              disabled={busy}
              onClick={() => void handlePickRelinkFolder()}
            >
              移動先フォルダを選んで旧履歴に再紐付け…
            </button>
            {projectPath && (
              <>
                <button
                  className="button secondary"
                  type="button"
                  disabled={busy}
                  onClick={() => void handleProjectStateAction("relink", projectPath)}
                >
                  現在のフォルダを旧履歴へ再紐付け
                </button>
                <button
                  className="button secondary"
                  type="button"
                  disabled={busy || unityRunning || extensionCheck.checking}
                  onClick={() => void handleStartTracking("new")}
                >
                  このフォルダで新しい履歴を開始
                </button>
              </>
            )}
          </div>
          <p className="meta">
            旧履歴からデータを取り出したい場合は、下のタイムラインから「別フォルダへ復元…」を使えます。
          </p>
          {projectPath && (
            <HistoryExtensionNotice
              check={extensionCheck}
              trackingId={trackedRecord.trackingId}
              projectId={projectId}
            />
          )}
        </div>
      )}

      {/* 初回開始確認カード（未開始 / 初回作成中・要確認） */}
      {projectPath && (trackingState === "untracked" || trackingState === "initializing") && (
        <div className="project-sync-card">
          <h3>
            {trackingState === "initializing"
              ? "初回の履歴作成を完了してください"
              : "このプロジェクトで改変履歴を開始する"}
          </h3>
          {trackingState === "initializing" && (
            <p className="note-strong error-text">
              初回の保存完了を確認できませんでした。保存先の変更・やり直し、または開始の取り消しを選べます。
            </p>
          )}
          <p className="meta">
            最初に今の状態を保存し、以降は Unity 終了後に自動で履歴を残します。元のプロジェクトフォルダには書き込みません。
          </p>
          <HistoryExtensionNotice check={extensionCheck} projectId={projectId} />

          {initPreviewError && (
            <p className="note-strong error-text" role="alert">
              {initPreviewError}
              {" "}<a href="#/local-history">保存済みの履歴を一覧で確認</a>
            </p>
          )}

          {!initPreview && !initPreviewError && <HistoryProgress label="対象ファイルと保存容量を確認中…" />}
          {initPreview && (
            <div className="settings-sections">
              <p className="meta">
                <strong>対象フォルダ:</strong> {initPreview.targetFolders.join(" / ")}（見積:{" "}
                {formatHistoryBytes(initPreview.estimatedBytes)}・{initPreview.estimatedFiles} ファイル）
              </p>
              <p className="meta">
                <strong>除外（保存しません）:</strong> {initPreview.excludedItems.join(" / ")}
              </p>
              <p className="meta project-sync-path">
                <strong>{customHistoryRoot ? "このプロジェクトのバックアップ先" : "既定のバックアップ先"}</strong>　{initPreview.historyRoot}
                {initPreview.destinationFreeBytes != null && (
                  <>（空き容量: {formatHistoryBytes(initPreview.destinationFreeBytes)}）</>
                )}
              </p>
              {initPreview.unityRunning && (
                <p className="note-strong error-text">
                  現在 Unity が起動中です。初回の履歴作成を安全に行うため、Unity を閉じてから開始してください。
                </p>
              )}
              {initPreview.projectSyncConflict && (
                <p className="note-strong error-text">{initPreview.projectSyncConflict}</p>
              )}
              {initPreview.unexpandedLfsError && (
                <p className="note-strong error-text">{initPreview.unexpandedLfsError}</p>
              )}
              {initPreview.existingStorePath && (
                <p className="meta">
                  同じパスの既存履歴が見つかりました（<code>{initPreview.existingStorePath}</code>）。安全のため自動で有効にはしません。新規履歴として開始するか、旧履歴へ再紐付けするかを選べます。
                </p>
              )}
              <details className="settings-details">
                <summary>導入前保存の保証範囲外となる操作について</summary>
                <ul className="project-sync-list">
                  {initPreview.nonGuaranteedPaths.map((line) => (
                    <li key={line} className="meta">
                      {line}
                    </li>
                  ))}
                </ul>
              </details>
            </div>
          )}

          <div className="row-actions">
            <button
              className="button primary"
              type="button"
              disabled={
                busy ||
                extensionCheck.checking ||
                !initPreview ||
                Boolean(initPreview?.unityRunning) ||
                Boolean(initPreview?.projectSyncConflict) ||
                Boolean(initPreview?.unexpandedLfsError)
              }
              onClick={() => void handleStartTracking("new")}
            >
              {trackingState === "initializing"
                ? "初回作成をやり直す"
                : "この PC で履歴を残す"}
            </button>
            {initPreview?.existingStorePath && (
              <button
                className="button secondary"
                type="button"
                disabled={
                  busy ||
                  extensionCheck.checking ||
                  Boolean(initPreview.unityRunning) ||
                  Boolean(initPreview.projectSyncConflict) ||
                  Boolean(initPreview.unexpandedLfsError)
                }
                onClick={() => void handleStartTracking("relink", initPreview.existingStorePath)}
              >
                旧履歴に再紐付けして開始
              </button>
            )}
            <button
              className="button secondary"
              type="button"
              disabled={busy}
              onClick={() => void handleChooseCustomRoot()}
            >
              バックアップ先を変更…
            </button>
            {customHistoryRoot && (
              <button type="button" className="text-link" disabled={busy} onClick={() => setCustomHistoryRoot(null)}>
                既定に戻す
              </button>
            )}
            {trackingState === "initializing" && trackedRecord && (
              <button
                className="button secondary"
                type="button"
                disabled={busy}
                onClick={() => void handleProjectStateAction("untrack")}
              >
                開始を取り消す
              </button>
            )}
          </div>
        </div>
      )}

      {protectionWarning && <p className="note-strong warn-text" role="alert">{protectionWarning}</p>}
      {localError && (
        <p className="note-strong error-text" role="alert">
          {localError}
        </p>
      )}
      {localNotice && (
        <p className="meta" role="status">
          {localNotice}
        </p>
      )}

      {repairs.error && <p role="alert">{repairs.error}</p>}
      {repairs.targets.map((repairTarget) => (
        <div className="project-sync-card" key={repairTarget.exportId}>
          <strong>復元先の VPM パッケージ</strong>
          <p className="meta project-sync-path">{repairTarget.destination}</p>
          {repairTarget.missingPackages?.length ? <p>不足分　{repairTarget.missingPackages.join("、")}</p> : null}
          {repairErrors[repairTarget.exportId] && repairErrors[repairTarget.exportId] !== repairTarget.blockedReason && (
            <p className="note-strong error-text" role="alert">{repairErrors[repairTarget.exportId]}</p>
          )}
          {repairTarget.registrationFailed && <p role="alert">復元は完了しましたが、VPM 取得先の記録に失敗しました。</p>}
          {repairTarget.blockedReason || !repairTarget.editorVersion ? (
            <>
              <p role="alert">{repairTarget.blockedReason ?? "復元先の Unity バージョンを確認できません。"}</p>
              <button className="button secondary" type="button" disabled={repairBusy}
                onClick={() => { clearRepairError(repairTarget.exportId); repairs.refresh(); }}>復元先を再検査</button>
            </>
          ) : (
            <>
              <p className="meta">Unity {repairTarget.editorVersion} を閉じてください。既存のパッケージは変更しません。</p>
              <button className="button secondary" type="button" disabled={repairBusy || busy || restoreBusy}
                onClick={() => void repairDependencies(repairTarget)}>
                {repairBusy ? "処理中…" : repairTarget.registrationFailed ? "復元先を再確認して登録" : "不足パッケージを確認して取得…"}
              </button>
            </>
          )}
        </div>
      ))}

      {captureJobs.map((job) => job.state === "running"
        ? <HistoryProgress key={job.job} label={job.message} current={job.current} total={job.total} />
        : <p key={job.job} role={job.state === "error" ? "alert" : "status"}>{job.message}</p>)}

      {movingStore && <HistoryProgress label="履歴と画像をコピーして検証しています…" />}
      {timelineBusy && !restoreTarget && (
        <div>
          {checking ? (
            <div className="project-sync-card">
              <p className="meta" role="status">検証済み　{checking.done} / {checking.total} 時点</p>
              <ProgressTrack current={checking.done} total={checking.total} label="検証済みの時点" />
              {progress && progress.total > 0 && progress.current < progress.total && (
                <>
                  <p className="meta">{progress.message}　{progress.current.toLocaleString()} / {progress.total.toLocaleString()}</p>
                  <ProgressTrack current={progress.current} total={progress.total} label={progress.message} />
                </>
              )}
            </div>
          ) : (
            <HistoryProgress label={progress?.message || task || "履歴を処理中…"} current={progress?.current} total={progress?.total} />
          )}
          {activeJobKey && (
            <div className="row-actions">
              <button className="button secondary" type="button" onClick={() => void handleCancelActive()}>
                処理を中断
              </button>
            </div>
          )}
        </div>
      )}

      {lastRestoredDest && (
        <div className="project-sync-card lhv-restored-strip" role="status">
          <div className="project-sync-row-head">
            <div className="project-sync-row-title">
              <strong>別フォルダへ復元しました</strong>
              <span className="meta project-sync-path">{lastRestoredDest}</span>
            </div>
            <div className="row-actions">
              <button
                type="button"
                className="button secondary"
                onClick={() => copyWithFeedback(lastRestoredDest, "復元先のパスをコピーしました", (msg) => reportNotice(msg), (err) => reportError(err))}
              >
                パスをコピー
              </button>
              <a className="button secondary" href="#/projects">
                プロジェクト画面で確認
              </a>
              <button
                type="button"
                className="button"
                onClick={() => setLastRestoredDest(null)}
              >
                閉じる
              </button>
            </div>
          </div>
        </div>
      )}

      {openPanel && effectiveStorePath && (
        <section className="project-sync-card lhv-drawer-panel" aria-label="保存先・容量・自動撮影の設定">
          <div className="project-sync-row-head">
            <div className="tabs lhv-drawer-tabs" role="tablist" aria-label="容量と設定の切替">
              <button
                ref={capacityTabRef}
                type="button"
                role="tab"
                aria-selected={openPanel === "capacity"}
                className={`tab${openPanel === "capacity" ? " active" : ""}`}
                onClick={() => setOpenPanel("capacity")}
              >
                保存先と使用容量
              </button>
              {visualSettings && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={openPanel === "visual"}
                  disabled={movingStore}
                  className={`tab${openPanel === "visual" ? " active" : ""}`}
                  onClick={() => setOpenPanel("visual")}
                >
                  自動撮影の設定・保持世代数
                </button>
              )}
            </div>
            <button type="button" className="button secondary" disabled={movingStore} onClick={() => setOpenPanel(null)}>
              閉じる
            </button>
          </div>

          {openPanel === "capacity" && (
            <div className="lhv-drawer-body">
              <HistoryBackupLocation
                key={effectiveStorePath}
                store={effectiveStorePath}
                busy={busy || visualBusy || restoreBusy}
                blockedReason={!trackedRecord?.storePath
                  ? "保存先を変更するには、先にこの履歴をプロジェクトに再紐付けしてください。"
                  : incompleteExports.length ? "先に中断中の復元を再開するか、取り消してください。" : null}
                onMove={handleMoveStore}
              />
              {lastMove && lastMove.newStorePath === effectiveStorePath && (
                <div className="lhv-settings-stack">
                  <p role="status">バックアップ先を変更しました。復元点 {lastMove.verifiedPoints} 件と画像 {lastMove.verifiedVisualBlobs} 件を検証済みです。</p>
                  {lastMove.warning && <p className="error-text" role="alert">{lastMove.warning}</p>}
                </div>
              )}
              <HistoryCapacity
                key={`capacity:${effectiveStorePath}`}
                store={effectiveStorePath}
                count={history.length}
                backups={backups.length}
                embedded
              />
              {visualSettings && (
                <VisualSettingsPanel
                  key={`visual-storage:${effectiveStorePath}`}
                  settings={visualSettings}
                  storage={visualStorage}
                  avatars={visualAvatars}
                  busy={busy || visualBusy}
                  embeddedSection="storage"
                  onClearCache={handleClearVisualCache}
                />
              )}
            </div>
          )}

          {openPanel === "visual" && visualSettings && (
            <VisualSettingsPanel
              key={`visual-settings:${effectiveStorePath}`}
              settings={visualSettings}
              storage={visualStorage}
              avatars={visualAvatars}
              busy={busy || visualBusy}
              embeddedSection="settings"
              cameraUnavailableNotice={
                cameraUnavailable
                  ? !extension?.enabled
                    ? "Unity 連携がオフのため自動撮影は停止中です。上部の案内から連携をオンにしてください。"
                    : "このプロジェクトの Unity 拡張が自動撮影に未対応、または未導入のため自動撮影は停止中です。"
                  : null
              }
              onSaveSettings={handleSaveVisualSettings}
              onResetFraming={cameraUnavailable ? undefined : handleResetFraming}
              onSetPrimaryAvatar={handleSetPrimaryAvatar}
              onRequestRecapture={cameraUnavailable ? undefined : handleRequestRecapture}
            />
          )}
        </section>
      )}

      {incompleteExports.length > 0 && (
        <div className="project-sync-card">
          <h3>中断中の復元</h3>
          <ul className="project-sync-list">
            {incompleteExports.map((ex) => (
              <li key={ex.exportId} className="project-sync-row">
                <p className="meta">
                  時点 {ex.pointId.slice(0, 8)} → {ex.destination}（{ex.status}）
                </p>
                <div className="row-actions">
                  <button className="button secondary" type="button" disabled={busy} onClick={() => void handleResumeExport(ex.exportId)}>
                    続きから復元
                  </button>
                  <button className="button secondary" type="button" disabled={busy} onClick={() => void handleCancelExport(ex.exportId)}>
                    取り消す
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {recovery && (
        <section className="project-sync-card" aria-label="前回の復元候補">
          <div className="project-sync-row-head">
            <p><RecoveryDescription candidate={recovery} /></p>
            <button className="button primary" type="button" disabled={restoreBusy}
              onClick={() => openRestoreDialog(recovery.point)}>
              別フォルダへ復元…
            </button>
          </div>
        </section>
      )}
      {effectiveStorePath && (
        <div className="tabs" role="tablist" aria-label="改変履歴の表示切替">
          {hasVisualItems && (
            <button
              type="button"
              role="tab"
              aria-selected={activeViewMode === "visual"}
              className={`tab${activeViewMode === "visual" ? " active" : ""}`}
              onClick={() => setUserViewMode("visual")}
            >
              <span>タイムライン</span>
              <span className="tab-count">{visualItems.length}</span>
            </button>
          )}
          {hasVisualItems && (
            <button
              type="button"
              role="tab"
              aria-selected={activeViewMode === "compare"}
              className={`tab${activeViewMode === "compare" ? " active" : ""}`}
              onClick={() => setUserViewMode("compare")}
            >
              <span>2時点比較</span>
            </button>
          )}
          <button
            type="button"
            role="tab"
            aria-selected={activeViewMode === "album"}
            className={`tab${activeViewMode === "album" ? " active" : ""}`}
            onClick={() => setUserViewMode("album")}
          >
            <span>アルバム</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeViewMode === "list"}
            className={`tab${activeViewMode === "list" ? " active" : ""}`}
            onClick={() => setUserViewMode("list")}
          >
            <span>一覧表示</span>
            <span className={`tab-count${history.length === 0 ? " tab-zero" : ""}`}>{history.length}</span>
          </button>
        </div>
      )}

      {effectiveStorePath && !hasVisualItems && visualsAvailable && activeViewMode === "list" && (
        <div className="row-actions" style={{ marginBottom: "var(--space-2)" }}>
          <button
            type="button"
            className="button secondary"
            disabled={busy || visualBusy}
            onClick={() =>
              void handleAttachManualPhoto(selectedAvatarId || visualAvatars[0]?.avatarId || "")
            }
          >
            お気に入り写真を追加…
          </button>
        </div>
      )}

      {activeViewMode === "visual" && backups.length > 0 && (trackingState === "active" || trackingState === "paused") && (
        <div className="lhv-backup-strip" role="status">
          <span className="meta">
            未昇格の作業中バックアップが <strong>{backups.length} 件</strong> あります（古い世代から自動で入れ替わります）
          </span>
          <button type="button" className="button secondary" onClick={() => setUserViewMode("list")}>
            一覧で確認
          </button>
        </div>
      )}

      {activeViewMode === "visual" && hasVisualItems && (
        <VisualTimelineView
          avatars={visualAvatars}
          items={visualItems}
          selectedAvatarId={effectiveAvatarId}
          onSelectAvatar={setSelectedAvatarId}
          angle={visualAngle}
          onChangeAngle={setVisualAngle}
          collapseSameLook={collapseSameLook}
          onToggleCollapseSameLook={setCollapseSameLook}
          filter={visualFilter}
          onChangeFilter={setVisualFilter}
          onComparePick={handleComparePick}
          compareSelection={compareSelection}
          onRestoreFromVisual={(item) => void handleRestoreFromVisual(item)}
          onStarVisual={(item, starred) => void handleStarVisual(item, starred)}
          onProtectPoint={(pointId, nextProtected) =>
            void handleProtectPointById(pointId, nextProtected)
          }
          onPromoteWorkingBackup={(pointId) => void handlePromoteWorkingBackupById(pointId)}
          onAttachManualPhoto={(avatarId, targetPointId) =>
            void handleAttachManualPhoto(avatarId, targetPointId)
          }
          onResetFraming={cameraUnavailable ? undefined : (avatarId) => void handleResetFraming(avatarId)}
          onSetPrimaryAvatar={(avatarId, isPrimary) =>
            void handleSetPrimaryAvatar(avatarId, isPrimary)
          }
          onRequestRecapture={cameraUnavailable ? undefined : (avatarId) =>
            void handleRequestRecapture(avatarId).catch(() => undefined)
          }
          onOpenDetail={handleOpenPointDetail}
          delegateWorkingBackupStarDialog
          busy={busy || visualBusy || restoreBusy}
        />
      )}

      {activeViewMode === "compare" && hasVisualItems && (
        <HistoryCompareView
          items={scopedVisualItems}
          leftId={effectiveCompareLeftId}
          rightId={effectiveCompareRightId}
          onChangeLeft={(visualId) => setCompareSelection([visualId, effectiveCompareRightId])}
          onChangeRight={(visualId) => setCompareSelection([effectiveCompareLeftId, visualId])}
          onSelectPair={(leftId, rightId) => setCompareSelection([leftId, rightId])}
          compareReply={resolvedCompareReply}
          loading={compareLoading}
          error={compareError}
          angle={visualAngle === "face_closeup" ? "face_closeup" : "full_body"}
          onChangeAngle={(nextAngle) => setVisualAngle(nextAngle)}
          onRestorePoint={(item) => void handleRestoreFromVisual(item)}
          onClose={() => setUserViewMode("visual")}
          avatarName={activeAvatar?.displayName ?? projectName}
        />
      )}

      {activeViewMode === "album" && (
        <HistoryAlbumView
          avatars={visualAvatars}
          items={visualItems}
          selectedAvatarId={effectiveAvatarId}
          onSelectAvatar={setSelectedAvatarId}
          angle={visualAngle}
          onChangeAngle={setVisualAngle}
          onAttachManualPhoto={(avatarId) => void handleAttachManualPhoto(avatarId)}
          onSetCover={(avatarId, visualId) => void handleSetCover(avatarId, visualId)}
          onToggleStar={(item, starred) => void handleStarVisual(item, starred)}
          onComparePair={handleComparePair}
          onRestoreFromVisual={(item) => void handleRestoreFromVisual(item)}
          delegateWorkingBackupStarDialog
          busy={busy || visualBusy || restoreBusy}
        />
      )}

      {activeViewMode === "list" && trackedRecord?.storePath && (trackingState === "active" || trackingState === "paused") &&
        backups.length > 0 && (
          <WorkingBackups
            points={backups}
            limit={visualSettings?.workingBackupLimit}
            recoveryId={recovery?.point.pointId}
            store={effectiveStorePath}
            allPoints={checkedPoints}
            diffId={diffId}
            busy={busy || restoreBusy || showingPrevious}
            restore={(pt) => openRestoreDialog(pt)}
            promote={(pt) => void promoteBackup(pt)}
            verify={(pt) => void handleVerifyPoint(pt.pointId)}
            onToggleDiff={(id) => setDiffId(id)}
            onProtect={(pt) => void handleToggleProtect(pt)}
          />
        )}
      {activeViewMode === "list" && showingPrevious && (
        <p className="meta" role="status">前回の一覧を表示中です。最新の一覧を取得してから復元や検証ができます。</p>
      )}
      {activeViewMode === "list" && effectiveStorePath && !busy && !localError && points.length === 0 ? (
        <div className="project-sync-card">
          <p className="meta">まだ保存された時点がありません。</p>
        </div>
      ) : activeViewMode === "list" && history.length > 0 ? (
        <ul className="project-sync-list">
          {history.map((pt, idx) => {
            const prevPoint = history[idx + 1] ?? null;
            const expanded = diffId === null ? idx === 0 : diffId === pt.pointId;
            return (
              <li
                key={pt.pointId}
                className="project-sync-row"
                tabIndex={0}
                {...contextMenuProps(
                  menu,
                  () => [
                    {
                      label: "別フォルダへ復元…",
                      disabled: busy || pt.status === "missing",
                      onSelect: () => openRestoreDialog(pt),
                    },
                    {
                      label: "この時点を検証",
                      disabled: busy,
                      onSelect: () => void handleVerifyPoint(pt.pointId),
                    },
                    prevPoint
                      ? {
                          label: `世代 ${prevPoint.generation} との変更点を見る`,
                          disabled: busy,
                          onSelect: () => setDiffId(pt.pointId),
                        }
                      : null,
                    { kind: "separator" },
                    {
                      label: pt.protected ? "保護を解除" : "この時点を保護",
                      disabled: busy,
                      onSelect: () => void handleToggleProtect(pt),
                    },
                    {
                      label: "履歴の一覧から削除…",
                      danger: true,
                      disabled: busy || pt.protected,
                      onSelect: () => void handleLogicalDelete(pt),
                    },
                  ],
                  { label: `${formatHistoryDate(pt.capturedAt)} の操作` },
                )}
              >
                <div className="project-sync-row-head">
                  <div className="project-sync-row-title">
                    <strong>{formatHistoryDate(pt.capturedAt)}</strong>
                    <span className="badge">{historyReasonLabel(pt.reason)}</span>
                    {pt === recovery?.point && <span className="badge lhv-badge-strong">復元候補</span>}
                    <span className={pt.status === "missing" ? "badge unity-inspect-stop" : pt.status === "verified" ? "badge new-file" : "badge"}>
                      {historyStatusLabel(pt.status)}
                    </span>
                    {pt.protected && <span className="badge new-file">保護中</span>}
                  </div>
                  <div className="row-actions">
                    <button
                      className="button secondary"
                      type="button"
                      disabled={busy || pt.status === "missing"}
                      onClick={() => openRestoreDialog(pt)}
                    >
                      別フォルダへ復元…
                    </button>
                    {prevPoint && (
                      <button
                        className="button secondary"
                        type="button"
                        aria-expanded={expanded}
                        onClick={() => setDiffId(expanded ? "" : pt.pointId)}
                      >
                        {expanded ? "変更点を閉じる" : "変更点を見る"}
                      </button>
                    )}
                    <button
                      className="button secondary"
                      type="button"
                      disabled={busy}
                      onClick={() => void handleToggleProtect(pt)}
                    >
                      {pt.protected ? "保護解除" : "保護"}
                    </button>
                  </div>
                </div>
                {pt.reason === "unsaved_material" && (
                  <p className="meta">編集中のマテリアルを記録しました。シーンや Prefab は最後に保存した状態です。</p>
                )}
                {prevPoint && effectiveStorePath && expanded && !showingPrevious && (
                  <HistoryChanges key={prevPoint.pointId + pt.pointId} store={effectiveStorePath} older={prevPoint} newer={pt}
                    busy={busy} onProtect={() => void handleToggleProtect(prevPoint)} />
                )}
                <p className="meta">
                  世代 {pt.generation} ・ <code>{pt.pointId.slice(0, 8)}</code>（右クリックで検証・一覧から削除）
                </p>
              </li>
            );
          })}
        </ul>
      ) : null}

      {/* L05 / L10 復元確認モーダル（現在作業との差分・対象範囲固定・除外・空き容量・ファイル復元可否と環境準備の分離） */}
      {restoreTarget && (
        <ProjectSyncDialog
          id="local-history-restore-dialog"
          titleId="local-history-restore-title"
          title="別フォルダへ復元"
          size={restoreVisualTarget ? "wide" : "default"}
          busy={restoreBusy}
          canClose={!restoreBusy}
          onClose={() => {
            setRestoreTarget(null);
            setRestoreVisualTarget(null);
          }}
          footer={
            <div className="row-actions">
              <button
                className="button secondary"
                type="button"
                disabled={restoreBusy}
                onClick={() => {
                  setRestoreTarget(null);
                  setRestoreVisualTarget(null);
                }}
              >
                閉じる
              </button>
              <button
                className="button primary"
                type="button"
                disabled={repairBusy || restoreBusy || !restorePlan || restorePlan.missingCount > 0}
                onClick={() => void executeRestore()}
              >
                {restoreBusy ? "復元しています…" : "この内容で別フォルダへ復元"}
              </button>
            </div>
          }
        >
          {restoreVisualTarget && (
            <RestoreVisualComparison
              targetItem={restoreVisualTarget}
              currentItem={currentVisualForRestore}
              targetDate={restoreTarget.capturedAt}
              targetReason={restoreTarget.reason}
              targetGeneration={restoreTarget.generation}
              initialAngle={visualAngle === "face_closeup" ? "face_closeup" : "full_body"}
            />
          )}
          <p>
            <strong>{projectName}</strong> の{" "}
            <strong>{formatHistoryDate(restoreTarget.capturedAt)}</strong>
            {restoreTarget.generation > 0 ? `（世代 ${restoreTarget.generation}）` : ""}を取り出します。
          </p>
          {restoreTarget.reason === "working_backup" && (
            <p>作業中のバックアップから、記録時のプロジェクト全体を復元します。</p>
          )}
          {restoreTarget.reason === "unsaved_material" && (
            <p>復元先には記録時のマテリアルの編集内容が入ります。未保存のシーンや Prefab の変更は含まれません。</p>
          )}
          <p className="meta project-sync-path">履歴の保存先　{restoreTarget.storePath}</p>
          <p className="meta">
            元のプロジェクトフォルダは変更しません。新規または空のフォルダを選んでください。
          </p>

          <div className="row-actions">
            <button
              className="button secondary"
              type="button"
              disabled={restoreBusy}
              onClick={() => void pickRestoreFolder()}
            >
              復元先の空フォルダを選ぶ…
            </button>
          </div>

          {restoreDest && <p className="meta project-sync-path">復元先: {restoreDest}</p>}

          <details className="settings-details">
            <summary>フォルダのパスを直接入力する</summary>
            <div className="project-sync-card">
              <label className="field">
                <span>復元先の空フォルダ</span>
                <input
                  type="text"
                  value={restoreDest}
                  disabled={restoreBusy}
                  onChange={(e) => {
                    setRestoreDest(e.target.value);
                    setRestorePlan(null);
                    setRestoreError(null);
                  }}
                  placeholder="例: D:\Restore\MyAvatar_v1"
                  aria-label="復元先フォルダパス"
                />
                <span className="meta">新規または空フォルダの絶対パスを入力します</span>
              </label>
              <div className="row-actions">
                <button
                  className="button secondary"
                  type="button"
                  disabled={restoreBusy || !restoreDest.trim()}
                  onClick={() => void runRestorePlan(restoreTarget.pointId, restoreDest)}
                >
                  復元計画を確認
                </button>
              </div>
            </div>
          </details>

          {restorePlan && (
            <div className="project-sync-card">
              <p className="note-strong">
                <strong>ファイルの復元可否:</strong>{" "}
                {restorePlan.missingCount === 0
                  ? `復元できます（欠損 0 件 / 必要容量 ${formatHistoryBytes(restorePlan.requiredBytes)}）`
                  : `復元できません（欠損・破損 ${restorePlan.missingCount} 件）`}
              </p>
              <p className="meta">
                <strong>復元範囲（固定）:</strong> {restorePlan.restoreScope}
              </p>
              <p className="meta">
                <strong>除外される領域:</strong> {restorePlan.excludedItems.join(" / ")}
              </p>
              <p className="meta project-sync-path">
                <strong>展開先:</strong> {restorePlan.destination}
                {restorePlan.destinationFreeBytes != null && (
                  <>
                    {" "}
                    （空き容量: {formatHistoryBytes(restorePlan.destinationFreeBytes)}）
                  </>
                )}
              </p>
              {lowRestoreSpace && (
                <p className="note-strong error-text">
                  復元先ドライブの空き容量が必要容量を下回っています。別のドライブの空フォルダを選んでください。
                </p>
              )}

              <p className="meta">
                <strong>現在の作業フォルダとの差分:</strong>{" "}
                {restorePlan.workspaceDiffAvailable
                  ? restorePlan.workspaceDiff.length === 0
                    ? "現在のフォルダとファイル内容は同一です"
                    : `計 ${restorePlan.workspaceDiff.length} 件（追加 ${diffAddedCount} / 変更 ${diffChangedCount} / 削除 ${diffDeletedCount}）`
                  : "元のプロジェクトフォルダが確認できないため比較不能（ファイル本体の復元は続行できます）"}
              </p>
              {restorePlan.workspaceDiffAvailable && restorePlan.workspaceDiff.length > 0 && (
                <details className="settings-details">
                  <summary>現在作業との差分ファイル一覧（最大 100 件）</summary>
                  <ul className="project-sync-list">
                    {restorePlan.workspaceDiff.slice(0, 100).map((d) => (
                      <li key={`${d.change}:${d.path}`} className="meta">
                        <span className="badge">{diffChangeLabel(d.change)}</span> {d.path}
                      </li>
                    ))}
                  </ul>
                </details>
              )}

              <p className="meta">
                <strong>復元する時点の VPM パッケージ</strong>　{dependencyStatusLabel(restorePlan.dependencyStatus)}
              </p>
              {restorePlan.dependencyNotes.map((note) => <p key={note} className="meta">{note}</p>)}
              <p className="meta">
                <strong>現在の作業フォルダの VPM パッケージ</strong>　{dependencyStatusLabel(restorePlan.workspaceDependencyStatus)}
              </p>
              {restorePlan.workspaceDependencyNotes.map((note) => <p key={note} className="meta">{note}</p>)}
              <p className="meta">
                ファイルを復元できても、Unity や UPM の動作は未確認です。復元先の初回起動時には Library が再生成されます。
                {restorePlan.dependencyStatus === "missing" && "復元後に不足パッケージを確認して取得できます。既存フォルダのバージョン違いは自動で変更しません。"}
              </p>
              <button className="button secondary" type="button" disabled={restoreBusy}
                onClick={() => void runRestorePlan(restoreTarget.pointId, restoreDest)}>
                依存関係と復元計画を再確認
              </button>
            </div>
          )}

          {restoreBusy && (
            <div>
              <HistoryProgress label={progress?.message || "復元対象と現在の作業を確認中…"} current={progress?.current} total={progress?.total} />
              {activeJobKey && (
                <div className="row-actions">
                  <button className="button secondary" type="button" onClick={() => void handleCancelActive()}>
                    処理を中断
                  </button>
                </div>
              )}
            </div>
          )}

          {restoreError && (
            <p className="note-strong error-text" role="alert">
              {restoreError}
            </p>
          )}
        </ProjectSyncDialog>
      )}

      {nearestRestoreSource && (
        <NearestRestorableDialog
          sourceItem={nearestRestoreSource}
          previousCandidate={nearestCandidates.previousCandidate}
          nextCandidate={nearestCandidates.nextCandidate}
          onSelectCandidate={(candidate) => void handleSelectNearestCandidate(candidate)}
          onCancel={() => setNearestRestoreSource(null)}
        />
      )}

      {pendingStarBackup && (
        <StarWorkingBackupDialog
          item={pendingStarBackup}
          busy={busy || visualBusy}
          onCancel={() => setPendingStarBackup(null)}
          onChoose={(promoteWorkingBackup) => {
            const target = pendingStarBackup;
            setPendingStarBackup(null);
            void handleStarVisual(target, true, promoteWorkingBackup);
          }}
        />
      )}
    </div>
  );
}
