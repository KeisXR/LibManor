import { useMemo, useState } from "react";
import { formatHistoryDate, historyReasonLabel } from "../../localHistory";
import {
  resolveVisualSrc,
  visualEvalModeLabel,
  visualRestoreStateDisplayBadgeClass,
  visualRestoreStateDisplayLabel,
  visualRestoreStateLabel,
  type VisualAngle,
  type VisualPointStatus,
  type VisualRestoreState,
  type VisualTimelineItem,
} from "../../localHistoryVisuals";
import { ProjectSyncDialog } from "../projectSync/ProjectSyncDialog";

type UnknownRecord = Record<string, unknown>;

export interface NearestRestorableCandidate {
  pointId: string;
  visualId?: string | null;
  capturedAt: string;
  reason?: string | null;
  generation?: number | null;
  restoreState?: string | null;
  pointStatus?: VisualPointStatus | null;
  fullBodyCachePath?: string | null;
  faceCloseupCachePath?: string | null;
  thumbPath?: string | null;
}

export interface StarWorkingBackupDialogProps {
  item: VisualTimelineItem;
  busy?: boolean;
  onChoose: (promoteWorkingBackup: boolean) => void;
  onCancel: () => void;
}

export interface RestoreVisualComparisonProps {
  targetItem: VisualTimelineItem | null;
  currentItem?: VisualTimelineItem | null;
  targetDate?: string | null;
  targetReason?: string | null;
  targetGeneration?: number | null;
  initialAngle?: VisualAngle;
}

export interface NearestRestorablePickerProps {
  sourceItem: VisualTimelineItem;
  previousCandidate?: NearestRestorableCandidate | VisualTimelineItem | null;
  nextCandidate?: NearestRestorableCandidate | VisualTimelineItem | null;
  onSelectCandidate: (candidate: NearestRestorableCandidate | VisualTimelineItem) => void;
  onCancel?: () => void;
  asDialog?: boolean;
}

function asRecord(value: unknown): UnknownRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as UnknownRecord) : null;
}

function readString(rec: UnknownRecord | null, ...keys: string[]): string | null {
  if (!rec) return null;
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "string" && val.trim().length > 0) return val;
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

function safeRestoreBadgeClass(state: string | null | undefined, pointStatus?: VisualPointStatus | null): string {
  if (!state && pointStatus !== "missing") return "badge";
  return visualRestoreStateDisplayBadgeClass({
    restoreState: (state ?? "visual_only") as VisualRestoreState,
    pointStatus: pointStatus ?? null,
  });
}

function getImagePathForAngle(item: unknown, angle: VisualAngle): string | null {
  const rec = asRecord(item);
  if (!rec) return null;
  const direct =
    angle === "full_body"
      ? readString(
          rec,
          "fullBodyCachePath",
          "fullBodyImagePath",
          "fullBodyPath",
          "fullBodyThumbPath",
          "thumbCachePath",
          "thumbPath",
          "imageCachePath",
          "cachePath",
          "imagePath",
        )
      : readString(
          rec,
          "faceCloseupCachePath",
          "faceCloseupImagePath",
          "faceCloseupPath",
          "faceCloseupThumbPath",
          "faceCachePath",
          "facePath",
        );
  if (direct) return direct;

  const shots = asRecord(rec.shots) ?? asRecord(rec.images);
  if (shots) {
    const nested = shots[angle === "full_body" ? "fullBody" : "faceCloseup"] ?? shots[angle];
    if (typeof nested === "string" && nested.trim()) return nested;
    const nestedRec = asRecord(nested);
    return readString(nestedRec, "cachePath", "imagePath", "path", "thumbPath");
  }
  return null;
}

function getDataUrlForAngle(item: unknown, angle: VisualAngle): string | null {
  const rec = asRecord(item);
  if (!rec) return null;
  return angle === "face_closeup"
    ? readString(rec, "faceCloseupDataUrl", "faceDataUrl")
    : readString(rec, "fullBodyDataUrl", "imageDataUrl");
}

function AvatarPlaceholderSvg() {
  return (
    <div className="lhv-thumb-placeholder" aria-hidden="true">
      <svg viewBox="0 0 24 24">
        <circle cx="12" cy="8" r="3.5" />
        <path d="M5 20c0-3.5 3.1-6 7-6s7 2.5 7 6" />
      </svg>
    </div>
  );
}

function nonRestorableDetail(restoreState: string | null): string {
  switch (restoreState) {
    case "expired_backup":
      return "対応していた作業中バックアップは 5 世代ローテーションにより失効済みです。";
    case "deleted_point":
      return "対応していた復元点は履歴一覧から削除済みのため直接復元できません。";
    case "manual_only":
      return "手動で追加されたお気に入り写真には復元データが紐付いていません。";
    case "missing_data":
    case "missing_or_mismatch":
      return "対応する復元点の一部データが不足または破損しています。";
    default:
      return "作業中の見た目と設定のみを記録した時点です。近傍の復元点から選んで別フォルダへ復元できます。";
  }
}

/**
 * 復元確認モーダル（#local-history-restore-dialog, size="wide"）の上部に表示し、
 * 「選んだ頃の見た目」と「直近の撮影画像」を並べて誤復元を防ぐヘッダー。
 */
export function RestoreVisualComparison({
  targetItem,
  currentItem = null,
  targetDate,
  targetReason,
  targetGeneration,
  initialAngle = "full_body",
}: RestoreVisualComparisonProps) {
  const targetRec = asRecord(targetItem);
  const currentRec = asRecord(currentItem);

  const hasFullBody = Boolean(
    getImagePathForAngle(targetItem, "full_body") ||
      getDataUrlForAngle(targetItem, "full_body") ||
      getImagePathForAngle(currentItem, "full_body") ||
      getDataUrlForAngle(currentItem, "full_body"),
  );
  const hasFaceCloseup = Boolean(
    getImagePathForAngle(targetItem, "face_closeup") ||
      getDataUrlForAngle(targetItem, "face_closeup") ||
      getImagePathForAngle(currentItem, "face_closeup") ||
      getDataUrlForAngle(currentItem, "face_closeup"),
  );
  const bothAnglesExist = hasFullBody && hasFaceCloseup;

  const [angle, setAngle] = useState<"full_body" | "face_closeup">(
    initialAngle === "face_closeup" && hasFaceCloseup ? "face_closeup" : hasFullBody ? "full_body" : "face_closeup",
  );
  const activeAngle: "full_body" | "face_closeup" = bothAnglesExist
    ? angle
    : hasFullBody
      ? "full_body"
      : "face_closeup";

  const targetSrc = safeResolveSrc(
    getImagePathForAngle(targetItem, activeAngle),
    getDataUrlForAngle(targetItem, activeAngle),
  );
  const currentSrc = safeResolveSrc(
    getImagePathForAngle(currentItem, activeAngle),
    getDataUrlForAngle(currentItem, activeAngle),
  );

  const resolvedTargetDate = readString(targetRec, "capturedAt", "takenAt") ?? targetDate ?? null;
  const resolvedTargetReason = readString(targetRec, "reason", "pointReason") ?? targetReason ?? null;
  const resolvedTargetGen = readNumber(targetRec, "generation") ?? targetGeneration ?? null;
  const targetRestoreState = readString(targetRec, "restoreState");
  const targetPointStatus = readPointStatus(targetRec);
  const targetEvalMode = readString(targetRec, "evalMode");

  const resolvedCurrentDate = readString(currentRec, "capturedAt", "takenAt");
  const resolvedCurrentReason = readString(currentRec, "reason", "pointReason");
  const currentRestoreState = readString(currentRec, "restoreState");
  const currentPointStatus = readPointStatus(currentRec);
  const currentEvalMode = readString(currentRec, "evalMode");

  const conditionNote = useMemo(() => {
    const tRev = readNumber(targetRec, "framingRevision");
    const cRev = readNumber(currentRec, "framingRevision");
    if (tRev !== null && cRev !== null && tRev !== cRev) {
      return "基準構図が再調整された前後のため、位置や大きさに差が出る場合があります。";
    }
    if (targetEvalMode && currentEvalMode && targetEvalMode !== currentEvalMode) {
      return "選んだ頃と直近の撮影画像で NDMF 評価状態が異なるため、見た目の再現条件に差があります。";
    }
    return null;
  }, [targetRec, currentRec, targetEvalMode, currentEvalMode]);

  return (
    <section className="lhv-restore-compare" aria-label="復元前後の見た目確認">
      <div className="lhv-restore-compare-head">
        <span className="lhv-restore-compare-label">見た目の確認</span>
        {bothAnglesExist && (
          <div className="segment-control" role="group" aria-label="確認アングル">
            <button
              type="button"
              className="segment-button"
              aria-pressed={activeAngle === "full_body"}
              onClick={() => setAngle("full_body")}
            >
              全身
            </button>
            <button
              type="button"
              className="segment-button"
              aria-pressed={activeAngle === "face_closeup"}
              onClick={() => setAngle("face_closeup")}
            >
              顔アップ
            </button>
          </div>
        )}
      </div>

      <div className="lhv-restore-compare-grid">
        <div className="lhv-restore-side">
          <div className="lhv-restore-side-head">
            <strong>選んだ頃の見た目</strong>
            {(targetRestoreState || targetPointStatus === "missing") && (
              <span className={safeRestoreBadgeClass(targetRestoreState, targetPointStatus)}>
                {safeRestoreStateLabel(targetRestoreState, targetPointStatus)}
              </span>
            )}
          </div>
          <div className={`lhv-restore-thumb ${activeAngle === "face_closeup" ? "is-face" : "is-body"}`}>
            {targetSrc ? (
              <img src={targetSrc} alt="選んだ頃の見た目" draggable={false} />
            ) : (
              <div className="lhv-restore-missing">
                <AvatarPlaceholderSvg />
                <span>画像なし</span>
              </div>
            )}
          </div>
          <div className="lhv-restore-meta">
            {resolvedTargetDate && (
              <time dateTime={resolvedTargetDate}>{formatHistoryDate(resolvedTargetDate)}</time>
            )}
            <div className="lhv-restore-badges">
              {resolvedTargetReason && resolvedTargetReason !== targetRestoreState && (
                <span className="badge">{historyReasonLabel(resolvedTargetReason)}</span>
              )}
              {resolvedTargetGen !== null && resolvedTargetGen > 0 && (
                <span className="badge">世代 {resolvedTargetGen}</span>
              )}
              {targetEvalMode && <span className="badge">{safeEvalModeLabel(targetEvalMode)}</span>}
            </div>
          </div>
        </div>

        <div className="lhv-restore-side">
          <div className="lhv-restore-side-head">
            <strong>直近の撮影画像</strong>
            {(currentRestoreState || currentPointStatus === "missing") && (
              <span className={safeRestoreBadgeClass(currentRestoreState, currentPointStatus)}>
                {safeRestoreStateLabel(currentRestoreState, currentPointStatus)}
              </span>
            )}
          </div>
          <div className={`lhv-restore-thumb ${activeAngle === "face_closeup" ? "is-face" : "is-body"}`}>
            {currentSrc ? (
              <img src={currentSrc} alt="直近の撮影画像" draggable={false} />
            ) : (
              <div className="lhv-restore-missing">
                <AvatarPlaceholderSvg />
                <span>最新の画像なし</span>
              </div>
            )}
          </div>
          <div className="lhv-restore-meta">
            {resolvedCurrentDate ? (
              <time dateTime={resolvedCurrentDate}>
                撮影日時: {formatHistoryDate(resolvedCurrentDate)}
              </time>
            ) : (
              <span className="meta">最新の自動撮影はまだありません</span>
            )}
            <p className="meta lhv-restore-subnote">
              撮影後に作業フォルダが変更されている場合があります
            </p>
            <div className="lhv-restore-badges">
              {resolvedCurrentReason && resolvedCurrentReason !== currentRestoreState && (
                <span className="badge">{historyReasonLabel(resolvedCurrentReason)}</span>
              )}
              {currentEvalMode && <span className="badge">{safeEvalModeLabel(currentEvalMode)}</span>}
            </div>
          </div>
        </div>
      </div>

      {conditionNote && <p className="meta lhv-restore-note">{conditionNote}</p>}
    </section>
  );
}

function CandidateCard({
  heading,
  emptyText,
  candidate,
  onSelect,
}: {
  heading: string;
  emptyText: string;
  candidate: NearestRestorableCandidate | VisualTimelineItem | null | undefined;
  onSelect: (candidate: NearestRestorableCandidate | VisualTimelineItem) => void;
}) {
  if (!candidate) {
    return (
      <div className="lhv-nearest-empty">
        <strong>{heading}</strong>
        <p className="meta">{emptyText}</p>
      </div>
    );
  }

  const rec = asRecord(candidate);
  const capturedAt = readString(rec, "capturedAt", "takenAt");
  const reason = readString(rec, "reason", "pointReason");
  const generation = readNumber(rec, "generation");
  const restoreState = readString(rec, "restoreState");
  const pointStatus = readPointStatus(rec);
  const thumbSrc =
    safeResolveSrc(getImagePathForAngle(candidate, "full_body"), getDataUrlForAngle(candidate, "full_body")) ??
    safeResolveSrc(getImagePathForAngle(candidate, "face_closeup"), getDataUrlForAngle(candidate, "face_closeup"));

  return (
    <button
      type="button"
      className="lhv-nearest-card"
      onClick={() => onSelect(candidate)}
    >
      <div className="lhv-nearest-thumb">
        {thumbSrc ? (
          <img src={thumbSrc} alt={`${heading}のサムネイル`} draggable={false} />
        ) : (
          <AvatarPlaceholderSvg />
        )}
      </div>
      <div className="lhv-nearest-card-body">
        <span className="lhv-nearest-card-kicker">{heading}</span>
        <strong className="lhv-nearest-card-date">
          {capturedAt ? formatHistoryDate(capturedAt) : "日時不明"}
        </strong>
        <div className="lhv-nearest-card-meta">
          {reason && reason !== restoreState && <span className="badge">{historyReasonLabel(reason)}</span>}
          {(restoreState || pointStatus === "missing") && (
            <span className={safeRestoreBadgeClass(restoreState, pointStatus)}>
              {safeRestoreStateLabel(restoreState, pointStatus)}
            </span>
          )}
          {generation !== null && generation > 0 && <span className="badge">世代 {generation}</span>}
        </div>
      </div>
      <span className="lhv-nearest-chevron" aria-hidden="true">›</span>
    </button>
  );
}

/**
 * visual_only / manual_only / expired_backup / deleted_point の画像から
 * 「この状態に戻す」を押したときに、直接復元不可であることを明示し
 * 直前・直後の復元点候補を提示するピッカー。
 */
export function NearestRestorablePicker({
  sourceItem,
  previousCandidate = null,
  nextCandidate = null,
  onSelectCandidate,
  onCancel,
  asDialog = false,
}: NearestRestorablePickerProps) {
  const sourceRec = asRecord(sourceItem);
  const sourceState = readString(sourceRec, "restoreState");
  const sourcePointStatus = readPointStatus(sourceRec);
  const sourceDate = readString(sourceRec, "capturedAt", "takenAt");
  const sourceThumb =
    safeResolveSrc(getImagePathForAngle(sourceItem, "full_body"), getDataUrlForAngle(sourceItem, "full_body")) ??
    safeResolveSrc(getImagePathForAngle(sourceItem, "face_closeup"), getDataUrlForAngle(sourceItem, "face_closeup"));

  const hasAnyCandidate = Boolean(previousCandidate || nextCandidate);

  const body = (
    <div className="lhv-nearest-picker">
      <div className="lhv-nearest-notice" role="status">
        <span className="badge lhv-badge-strong">直接復元不可</span>
        <div>
          <p className="lhv-nearest-notice-lead">
            この画像は見た目のみの記録、または復元対象外のため直接復元できません
          </p>
          <p className="meta">{nonRestorableDetail(sourceState)}</p>
        </div>
      </div>

      <div className="lhv-nearest-source">
        <div className="lhv-nearest-source-thumb">
          {sourceThumb ? (
            <img src={sourceThumb} alt="選択した画像" draggable={false} />
          ) : (
            <AvatarPlaceholderSvg />
          )}
        </div>
        <div className="lhv-nearest-source-meta">
          <strong>選択した記録</strong>
          {sourceDate && <time dateTime={sourceDate}>{formatHistoryDate(sourceDate)}</time>}
          <span className={safeRestoreBadgeClass(sourceState, sourcePointStatus)}>
            {safeRestoreStateLabel(sourceState, sourcePointStatus)}
          </span>
        </div>
      </div>

      {hasAnyCandidate ? (
        <div className="lhv-nearest-candidates">
          <p className="meta">近い時点の復元可能な履歴から選んで、別フォルダへ復元できます。</p>
          <div className="lhv-nearest-grid">
            <CandidateCard
              heading="直前の復元点"
              emptyText="直前に復元可能な時点はありません"
              candidate={previousCandidate}
              onSelect={onSelectCandidate}
            />
            <CandidateCard
              heading="直後の復元点"
              emptyText="直後に復元可能な時点はありません"
              candidate={nextCandidate}
              onSelect={onSelectCandidate}
            />
          </div>
        </div>
      ) : (
        <p className="meta lhv-nearest-none">
          この前後に復元可能な時点が見つかりませんでした。履歴一覧から復元可能な時点をお選びください。
        </p>
      )}
    </div>
  );

  if (!asDialog) {
    return body;
  }

  return (
    <ProjectSyncDialog
      id="local-history-nearest-restore-dialog"
      titleId="local-history-nearest-restore-title"
      title="近い復元点から復元"
      size="compact"
      onClose={() => onCancel?.()}
      footer={
        onCancel ? (
          <div className="row-actions">
            <button type="button" className="button secondary" onClick={onCancel}>
              閉じる
            </button>
          </div>
        ) : undefined
      }
    >
      {body}
    </ProjectSyncDialog>
  );
}

/** Compact dialog convenience wrapper for NearestRestorablePicker. */
export function NearestRestorableDialog(
  props: Omit<NearestRestorablePickerProps, "asDialog"> & { onCancel: () => void },
) {
  return <NearestRestorablePicker {...props} asDialog />;
}

/**
 * `working_backup` をお気に入り（★）登録するときに表示する統一 2 択昇格確認ダイアログ。
 * タイムライン・アルバム双方で共有し、意図しない自動昇格やバイパスを防ぐ。
 */
export function StarWorkingBackupDialog({
  item,
  busy = false,
  onChoose,
  onCancel,
}: StarWorkingBackupDialogProps) {
  return (
    <ProjectSyncDialog
      id="lhv-star-working-backup-dialog"
      titleId="lhv-star-working-backup-title"
      title="作業中バックアップをお気に入りに登録"
      size="compact"
      busy={busy}
      canClose={!busy}
      onClose={onCancel}
      footer={
        <button
          type="button"
          className="button secondary"
          disabled={busy}
          onClick={onCancel}
        >
          キャンセル
        </button>
      }
    >
      <div className="lhv-star-dialog-body">
        <p>
          <strong>{formatHistoryDate(item.capturedAt)}</strong>{" "}
          は作業中バックアップです。復元データも残すか選んでください。
        </p>
        <p className="meta">
          お気に入りだけでは古い世代からの自動入れ替え対象から外れません。削除防止の保護は履歴に残したあと個別に設定できます。
        </p>
        <div className="lhv-star-dialog-choices">
          <button
            type="button"
            className="lhv-choice-card"
            disabled={busy}
            onClick={() => onChoose(false)}
          >
            <strong>お気に入りのみ</strong>
            <span className="meta">探しやすくするだけ。復元データは古い世代から自動で入れ替わります。</span>
          </button>
          <button
            type="button"
            className="lhv-choice-card is-recommended"
            disabled={busy}
            onClick={() => onChoose(true)}
          >
            <strong>お気に入りにして履歴にも残す</strong>
            <span className="meta">通常の改変履歴へ移し、自動入れ替えの対象から外します。</span>
          </button>
        </div>
      </div>
    </ProjectSyncDialog>
  );
}
