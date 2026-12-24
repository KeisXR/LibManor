import { useMemo, useState } from "react";
import { formatHistoryDate, historyReasonLabel } from "../../localHistory";
import {
  collapseIdenticalLooks,
  isVisualItemDirectlyRestorable,
  pickRepresentativeAvatarId,
  resolveItemFaceSrc,
  resolveItemFullBodySrc,
  visualEvalModeLabel,
  visualRestoreStateDisplayBadgeClass,
  visualRestoreStateDisplayLabel,
  type VisualAngle,
  type VisualAvatarSummary,
  type VisualTimelineCluster,
  type VisualTimelineFilter,
  type VisualTimelineItem,
} from "../../localHistoryVisuals";
import { contextMenuProps, useContextMenu, type ContextMenuEntry } from "../ContextMenu";
import { StarWorkingBackupDialog } from "./RestoreVisualHeader";

export { StarWorkingBackupDialog };

export interface VisualTimelineViewProps {
  avatars: VisualAvatarSummary[];
  items: VisualTimelineItem[];
  selectedAvatarId: string | null;
  onSelectAvatar: (avatarId: string) => void;
  angle: VisualAngle;
  onChangeAngle: (angle: VisualAngle) => void;
  collapseSameLook: boolean;
  onToggleCollapseSameLook: (next: boolean) => void;
  filter: VisualTimelineFilter;
  onChangeFilter: (filter: VisualTimelineFilter) => void;
  onComparePick: (visualId: string) => void;
  compareSelection: [string | null, string | null];
  onRestoreFromVisual: (item: VisualTimelineItem) => void;
  onStarVisual: (item: VisualTimelineItem, starred: boolean, promoteWorkingBackup?: boolean) => void;
  onProtectPoint: (pointId: string, nextProtected: boolean) => void;
  onAttachManualPhoto: (avatarId: string, targetPointId?: string) => void;
  onResetFraming?: (avatarId: string) => void;
  onSetPrimaryAvatar?: (avatarId: string, isPrimary: boolean) => void;
  onRequestRecapture?: (avatarId: string) => void;
  onOpenDetail: (pointId: string) => void;
  delegateWorkingBackupStarDialog?: boolean;
  busy?: boolean;
}

const ANGLE_OPTIONS: ReadonlyArray<{ value: VisualAngle; label: string }> = [
  { value: "full_body", label: "全身" },
  { value: "face_closeup", label: "顔アップ" },
  { value: "both", label: "両方" },
];

const FILTER_OPTIONS: ReadonlyArray<{ value: VisualTimelineFilter; label: string }> = [
  { value: "all", label: "すべて" },
  { value: "restorable", label: "復元できる時点" },
  { value: "starred_or_protected", label: "お気に入り・保護" },
  { value: "milestones", label: "導入前・手動" },
  { value: "manual_photo", label: "お気に入り写真" },
];

function matchesTimelineFilter(item: VisualTimelineItem, filter: VisualTimelineFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "restorable":
      return isVisualItemDirectlyRestorable(item);
    case "starred_or_protected":
      return item.starred || item.protected;
    case "milestones":
      return (
        item.reason === "before_import" ||
        item.reason === "manual" ||
        item.reason === "initial" ||
        item.reason === "saved_backup"
      );
    case "manual_photo":
      return item.kind === "manual_photo";
  }
}

function canProtectItem(item: VisualTimelineItem): boolean {
  return (
    Boolean(item.pointId) &&
    item.pointStatus !== "missing" &&
    (item.restoreState === "restorable" || item.restoreState === "manual_attached_live")
  );
}

function compareSlotIndex(compareSelection: [string | null, string | null], visualId: string): 0 | 1 | -1 {
  if (compareSelection[0] === visualId) return 0;
  if (compareSelection[1] === visualId) return 1;
  return -1;
}

function ImagePlaceholder({ message }: { message: string }) {
  return (
    <div className="lhv-thumb-empty" role="img" aria-label={message}>
      <span className="lhv-thumb-empty-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.6">
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <circle cx="9" cy="10" r="1.5" />
          <path d="M21 16l-5-5-4 4-2-2-5 5" />
        </svg>
      </span>
      <span className="lhv-thumb-empty-text">{message}</span>
    </div>
  );
}

function VisualCardPreview({
  item,
  angle,
  compareSlot,
}: {
  item: VisualTimelineItem;
  angle: VisualAngle;
  compareSlot: 0 | 1 | -1;
}) {
  const fullSrc = resolveItemFullBodySrc(item, true);
  const faceSrc = resolveItemFaceSrc(item, true);
  const isManual = item.kind === "manual_photo";
  const isUncaptured = Boolean(item.uncapturedPoint) || (!isManual && !fullSrc && !faceSrc);
  const dateLabel = formatHistoryDate(item.capturedAt);
  const missingText =
    item.missingReason?.trim() ||
    (isUncaptured ? "撮影未実施（撮影失敗・Unity 非起動など）" : "この時点の画像はありません");

  let content;
  if (isManual) {
    const manualSrc = fullSrc ?? faceSrc;
    content = manualSrc ? (
      <img src={manualSrc} alt={`${dateLabel} のお気に入り写真`} loading="lazy" />
    ) : (
      <ImagePlaceholder message={missingText} />
    );
  } else if (isUncaptured) {
    content = <ImagePlaceholder message={missingText} />;
  } else if (angle === "both") {
    content = (
      <div className="lhv-thumb-split">
        <div className="lhv-thumb-pane">
          {fullSrc ? (
            <img src={fullSrc} alt={`${dateLabel} の全身ショット`} loading="lazy" />
          ) : (
            <ImagePlaceholder message="全身未撮影" />
          )}
          <span className="lhv-pane-label">全身</span>
        </div>
        <div className="lhv-thumb-pane">
          {faceSrc ? (
            <img src={faceSrc} alt={`${dateLabel} の顔アップ`} loading="lazy" />
          ) : (
            <ImagePlaceholder message="顔アップ未撮影" />
          )}
          <span className="lhv-pane-label">顔アップ</span>
        </div>
      </div>
    );
  } else if (angle === "face_closeup") {
    content = faceSrc ? (
      <img src={faceSrc} alt={`${dateLabel} の顔アップ`} loading="lazy" />
    ) : (
      <ImagePlaceholder message={item.missingReason?.trim() || "顔アップ未撮影"} />
    );
  } else {
    content = fullSrc ? (
      <img src={fullSrc} alt={`${dateLabel} の全身ショット`} loading="lazy" />
    ) : (
      <ImagePlaceholder message={missingText} />
    );
  }

  return (
    <div className={`pa-thumb lhv-thumb${angle === "both" && !isManual && !isUncaptured ? " is-split" : ""}`}>
      {content}
      <div className="lhv-thumb-overlays">
        <span
          className={`badge lhv-kind-badge ${
            isManual ? "attention is-manual" : isUncaptured ? "is-uncaptured" : "is-auto"
          }`}
        >
          {isManual ? "お気に入り写真" : isUncaptured ? "未撮影" : "自動撮影"}
        </span>
        {compareSlot !== -1 && (
          <span className="badge new-file lhv-compare-slot-badge">
            {compareSlot === 0 ? "比較 A" : "比較 B"}
          </span>
        )}
        {item.overflowDetected && (
          <span className="badge attention lhv-overflow-chip" title="衣装やアクセサリーが固定構図からはみ出しています">
            はみ出し検出
          </span>
        )}
      </div>
    </div>
  );
}

export function VisualTimelineView({
  avatars,
  items,
  selectedAvatarId,
  onSelectAvatar,
  angle,
  onChangeAngle,
  collapseSameLook,
  onToggleCollapseSameLook,
  filter,
  onChangeFilter,
  onComparePick,
  compareSelection,
  onRestoreFromVisual,
  onStarVisual,
  onProtectPoint,
  onAttachManualPhoto,
  onResetFraming,
  onSetPrimaryAvatar,
  onRequestRecapture,
  onOpenDetail,
  delegateWorkingBackupStarDialog = false,
  busy = false,
}: VisualTimelineViewProps) {
  const menu = useContextMenu();
  const [expandedClusters, setExpandedClusters] = useState<Record<string, boolean>>({});
  const [pendingWorkingBackupStar, setPendingWorkingBackupStar] = useState<VisualTimelineItem | null>(null);

  const effectiveAvatarId = useMemo(() => {
    if (selectedAvatarId && avatars.some((avatar) => avatar.avatarId === selectedAvatarId)) {
      return selectedAvatarId;
    }
    if (selectedAvatarId) return selectedAvatarId;
    return pickRepresentativeAvatarId(avatars, items);
  }, [avatars, items, selectedAvatarId]);

  const activeAvatar = useMemo(
    () => avatars.find((avatar) => avatar.avatarId === effectiveAvatarId) ?? null,
    [avatars, effectiveAvatarId],
  );

  const avatarItems = useMemo(() => {
    if (!effectiveAvatarId) return items;
    return items.filter((item) => item.avatarId === effectiveAvatarId);
  }, [effectiveAvatarId, items]);

  const filterCounts = useMemo(() => {
    const counts: Record<VisualTimelineFilter, number> = {
      all: avatarItems.length,
      restorable: 0,
      starred_or_protected: 0,
      milestones: 0,
      manual_photo: 0,
    };
    for (const item of avatarItems) {
      if (matchesTimelineFilter(item, "restorable")) counts.restorable += 1;
      if (matchesTimelineFilter(item, "starred_or_protected")) counts.starred_or_protected += 1;
      if (matchesTimelineFilter(item, "milestones")) counts.milestones += 1;
      if (matchesTimelineFilter(item, "manual_photo")) counts.manual_photo += 1;
    }
    return counts;
  }, [avatarItems]);

  const filteredItems = useMemo(
    () => avatarItems.filter((item) => matchesTimelineFilter(item, filter)),
    [avatarItems, filter],
  );

  const clusters = useMemo<VisualTimelineCluster[]>(() => {
    if (collapseSameLook) {
      return collapseIdenticalLooks(filteredItems);
    }
    return filteredItems.map((item) => ({
      key: item.visualId,
      primary: item,
      duplicates: [],
    }));
  }, [collapseSameLook, filteredItems]);

  const latestAvatarItem = useMemo(() => {
    if (avatarItems.length === 0) return null;
    let latest = avatarItems[0];
    let latestTs = Date.parse(latest.capturedAt);
    for (let i = 1; i < avatarItems.length; i += 1) {
      const candidate = avatarItems[i];
      const ts = Date.parse(candidate.capturedAt);
      if (!Number.isNaN(ts) && (Number.isNaN(latestTs) || ts > latestTs)) {
        latest = candidate;
        latestTs = ts;
      }
    }
    return latest;
  }, [avatarItems]);

  const showOverflowAdvisory = Boolean(
    effectiveAvatarId &&
      (latestAvatarItem?.overflowDetected || activeAvatar?.hasOverflow || activeAvatar?.needsFramingReset),
  );

  function handleStarClick(item: VisualTimelineItem) {
    if (busy || item.uncapturedPoint) return;
    if (item.starred) {
      onStarVisual(item, false);
      return;
    }
    if (item.restoreState === "working_backup" && !delegateWorkingBackupStarDialog) {
      setPendingWorkingBackupStar(item);
      return;
    }
    onStarVisual(item, true, false);
  }

  function toggleCluster(clusterKey: string) {
    setExpandedClusters((prev) => ({ ...prev, [clusterKey]: !prev[clusterKey] }));
  }

  function buildCardContextMenu(item: VisualTimelineItem): ContextMenuEntry[] {
    const slot = compareSlotIndex(compareSelection, item.visualId);
    const entries: ContextMenuEntry[] = [
      {
        label: slot === -1 ? "比較に選ぶ" : `比較 ${slot === 0 ? "A" : "B"} の選択を解除`,
        disabled: busy,
        onSelect: () => onComparePick(item.visualId),
      },
      {
        label: "この状態に戻す…",
        disabled: busy,
        onSelect: () => onRestoreFromVisual(item),
      },
      { kind: "separator" },
      {
        label: item.starred
          ? "お気に入りを解除"
          : item.restoreState === "working_backup"
            ? "お気に入り登録（昇格を選択…）"
            : "お気に入りに登録",
        disabled: busy || Boolean(item.uncapturedPoint),
        title: item.uncapturedPoint ? "未撮影の時点にはお気に入りを付けられません" : undefined,
        onSelect: () => handleStarClick(item),
      },
    ];

    if (canProtectItem(item) && item.pointId) {
      const pointId = item.pointId;
      entries.push({
        label: item.protected ? "復元データの保護を解除" : "復元データを保護",
        disabled: busy,
        onSelect: () => onProtectPoint(pointId, !item.protected),
      });
    }

    entries.push({ kind: "separator" });
    entries.push({
      label: "この時点に写真を追加…",
      disabled: busy,
      onSelect: () => onAttachManualPhoto(item.avatarId, item.pointId ?? undefined),
    });

    if (item.pointId) {
      const pointId = item.pointId;
      entries.push({
        label: "変更点を見る",
        disabled: busy,
        onSelect: () => onOpenDetail(pointId),
      });
    }

    return entries;
  }

  return (
    <section className="lhv-timeline" aria-label="ビジュアルタイムライン">
      <div className="lhv-toolbar">
        {avatars.length > 1 && (
          <div className="tabs lhv-avatar-tabs" role="tablist" aria-label="アバターを切り替え">
            {avatars.map((avatar) => {
              const active = avatar.avatarId === effectiveAvatarId;
              return (
                <button
                  key={avatar.avatarId}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`tab${active ? " active" : ""}`}
                  onClick={() => onSelectAvatar(avatar.avatarId)}
                >
                  <span>{avatar.displayName}</span>
                  {avatar.isPrimary && <span className="badge new-file">代表</span>}
                  <span className={`tab-count${avatar.recordCount === 0 ? " tab-zero" : ""}`}>
                    {avatar.recordCount}
                  </span>
                </button>
              );
            })}
            {activeAvatar && onSetPrimaryAvatar && (
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() => onSetPrimaryAvatar(activeAvatar.avatarId, !activeAvatar.isPrimary)}
                title={
                  activeAvatar.isPrimary
                    ? "代表アバターの固定を解除して最新更新のアバターを自動選択に戻します"
                    : "このアバターを最初に開く代表アバターとして固定します"
                }
              >
                {activeAvatar.isPrimary ? "代表固定を解除" : "代表に固定"}
              </button>
            )}
          </div>
        )}

        <div className="lhv-toolbar-controls">
          <div className="segment-control" role="group" aria-label="表示アングル">
            {ANGLE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className="segment-button"
                aria-pressed={angle === opt.value}
                onClick={() => onChangeAngle(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="lhv-filter-pills" role="group" aria-label="表示絞り込み">
            {FILTER_OPTIONS.map((opt) => {
              const active = filter === opt.value;
              const count = filterCounts[opt.value];
              return (
                <button
                  key={opt.value}
                  type="button"
                  className={`button secondary lhv-filter-pill${active ? " is-active" : ""}`}
                  aria-pressed={active}
                  onClick={() => onChangeFilter(opt.value)}
                >
                  <span>{opt.label}</span>
                  <span className="tab-count">{count}</span>
                </button>
              );
            })}
          </div>

          <label className="pa-inactive-toggle lhv-collapse-toggle">
            <input
              type="checkbox"
              checked={collapseSameLook}
              onChange={(event) => onToggleCollapseSameLook(event.target.checked)}
            />
            <span>同じ見た目をまとめる</span>
          </label>

          {effectiveAvatarId && onRequestRecapture && (
            <button
              type="button"
              className="button secondary lhv-recapture-btn"
              disabled={busy}
              onClick={() => onRequestRecapture(effectiveAvatarId)}
            >
              今すぐ再撮影
            </button>
          )}

          {effectiveAvatarId && (
            <button
              type="button"
              className="button secondary lhv-add-photo-btn"
              disabled={busy}
              onClick={() => onAttachManualPhoto(effectiveAvatarId)}
            >
              お気に入り写真を追加…
            </button>
          )}
        </div>
      </div>

      {showOverflowAdvisory && effectiveAvatarId && onResetFraming && (
        <div className="lhv-overflow-banner" role="status">
          <div className="lhv-overflow-banner-text">
            <strong>衣装やアクセサリーが基準構図からはみ出しています</strong>
            <p className="meta">
              比較時の位置ズレを防ぐため、自動縮小は行っていません。必要に応じて新しい基準構図を再調整できます。
            </p>
          </div>
          <button
            type="button"
            className="button secondary"
            disabled={busy}
            onClick={() => onResetFraming(effectiveAvatarId)}
          >
            基準構図を再調整
          </button>
        </div>
      )}

      {clusters.length === 0 ? (
        <div className="pa-state lhv-empty-state">
          <p className="meta">
            {avatarItems.length === 0
              ? "このアバターのビジュアル履歴はまだ記録されていません。"
              : "現在の絞り込み条件に一致するビジュアル履歴はありません。"}
          </p>
          {filter !== "all" && (
            <button type="button" className="button secondary" onClick={() => onChangeFilter("all")}>
              絞り込みを解除
            </button>
          )}
          {effectiveAvatarId && (
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={() => onAttachManualPhoto(effectiveAvatarId)}
            >
              お気に入り写真を追加…
            </button>
          )}
        </div>
      ) : (
        <div className="pa-grid lhv-timeline-grid">
          {clusters.map((cluster) => {
            const item = cluster.primary;
            const slot = compareSlotIndex(compareSelection, item.visualId);
            const isExpanded = Boolean(expandedClusters[cluster.key]);
            const duplicateCount = cluster.duplicates.length;
            const duplicateHasSpecial = cluster.duplicates.some((dup) => dup.starred || dup.protected);
            const directlyRestorable = isVisualItemDirectlyRestorable(item);
            const isUncapturedCard =
              Boolean(item.uncapturedPoint) ||
              (item.kind === "auto_capture" &&
                !resolveItemFullBodySrc(item, true) &&
                !resolveItemFaceSrc(item, true));

            return (
              <article
                key={cluster.key}
                className={`pa-card lhv-card${slot !== -1 ? " is-compare-selected" : ""}${
                  item.kind === "manual_photo" ? " is-manual-photo" : ""
                }${isUncapturedCard ? " is-uncaptured" : ""}`}
                tabIndex={0}
                {...contextMenuProps(menu, () => buildCardContextMenu(item), {
                  label: `${formatHistoryDate(item.capturedAt)} の操作`,
                })}
              >
                <VisualCardPreview item={item} angle={angle} compareSlot={slot} />

                <div className="lhv-card-body">
                  <div className="lhv-card-head">
                    <time className="lhv-card-time" dateTime={item.capturedAt}>
                      {formatHistoryDate(item.capturedAt)}
                    </time>
                    <div className="lhv-card-meta-inline">
                      {item.reason && <span className="badge">{historyReasonLabel(item.reason)}</span>}
                      {item.generation != null && <span className="meta">世代 {item.generation}</span>}
                    </div>
                  </div>

                  {/* 4 状態（復元可否・保護・お気に入り・評価状態）を分離して明示 */}
                  <div className="lhv-badges" aria-label="状態ラベル">
                    <span className={visualRestoreStateDisplayBadgeClass(item)}>
                      {visualRestoreStateDisplayLabel(item)}
                    </span>
                    {item.protected && <span className="badge new-file lhv-badge-protected">保護済み</span>}
                    {item.starred && <span className="badge attention lhv-badge-starred">★ お気に入り</span>}
                    {item.kind === "auto_capture" && !isUncapturedCard && (
                      <span className="badge lhv-badge-eval">{visualEvalModeLabel(item.evalMode)}</span>
                    )}
                  </div>

                  {isUncapturedCard && (
                    <p className="meta lhv-card-missing-reason">
                      {item.missingReason?.trim() || "撮影未実施（撮影失敗・Unity 非起動など）"}
                    </p>
                  )}

                  {item.note && <p className="lhv-card-note">{item.note}</p>}

                  {duplicateCount > 0 && (
                    <div className="lhv-cluster-box">
                      <button
                        type="button"
                        className="button secondary lhv-cluster-toggle"
                        aria-expanded={isExpanded}
                        onClick={() => toggleCluster(cluster.key)}
                      >
                        {isExpanded
                          ? `同じ見た目（${duplicateCount} 件）を閉じる`
                          : `同じ見た目 +${duplicateCount} 件を表示${duplicateHasSpecial ? "（保護・お気に入り含む）" : ""}`}
                      </button>

                      {isExpanded && (
                        <ul className="lhv-cluster-list" aria-label="折りたたまれた同一見た目の履歴">
                          {cluster.duplicates.map((dup) => (
                            <li key={dup.visualId} className="lhv-cluster-item">
                              <div className="lhv-cluster-item-info">
                                <time dateTime={dup.capturedAt}>{formatHistoryDate(dup.capturedAt)}</time>
                                {dup.reason && <span className="badge">{historyReasonLabel(dup.reason)}</span>}
                                <span className={visualRestoreStateDisplayBadgeClass(dup)}>
                                  {visualRestoreStateDisplayLabel(dup)}
                                </span>
                                {dup.protected && <span className="badge new-file">保護済み</span>}
                                {dup.starred && <span className="badge attention">★ お気に入り</span>}
                              </div>
                              <div className="lhv-cluster-item-actions">
                                <button
                                  type="button"
                                  className="button secondary"
                                  disabled={busy || Boolean(dup.uncapturedPoint)}
                                  aria-pressed={dup.starred}
                                  title={
                                    dup.uncapturedPoint
                                      ? "未撮影の時点にはお気に入りを付けられません"
                                      : dup.starred
                                        ? "お気に入りを解除"
                                        : "お気に入りに登録"
                                  }
                                  onClick={() => handleStarClick(dup)}
                                >
                                  {dup.starred ? "★" : "☆"}
                                </button>
                                <button
                                  type="button"
                                  className="button secondary"
                                  disabled={busy}
                                  onClick={() => onRestoreFromVisual(dup)}
                                >
                                  戻す…
                                </button>
                                {dup.pointId && (
                                  <button
                                    type="button"
                                    className="button secondary"
                                    disabled={busy}
                                    onClick={() => onOpenDetail(dup.pointId!)}
                                  >
                                    変更点
                                  </button>
                                )}
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}

                  <div className="lhv-card-actions">
                    <button
                      type="button"
                      className={`button secondary lhv-star-btn${item.starred ? " is-starred" : ""}`}
                      disabled={busy || Boolean(item.uncapturedPoint)}
                      aria-pressed={item.starred}
                      title={
                        item.uncapturedPoint
                          ? "未撮影の時点にはお気に入りを付けられません"
                          : item.starred
                            ? "お気に入りを解除"
                            : item.restoreState === "working_backup"
                              ? "お気に入りに登録（永続履歴へ昇格するか選択できます）"
                              : "お気に入りに登録（探しやすさ用のマーク）"
                      }
                      onClick={() => handleStarClick(item)}
                    >
                      {item.starred ? "★ お気に入り" : "☆ お気に入り"}
                    </button>

                    {canProtectItem(item) && item.pointId && (
                      <button
                        type="button"
                        className="button secondary"
                        disabled={busy}
                        aria-pressed={item.protected}
                        onClick={() => onProtectPoint(item.pointId!, !item.protected)}
                      >
                        {item.protected ? "保護解除" : "保護"}
                      </button>
                    )}

                    <button
                      type="button"
                      className={`button secondary${slot !== -1 ? " is-selected" : ""}`}
                      disabled={busy}
                      aria-pressed={slot !== -1}
                      onClick={() => onComparePick(item.visualId)}
                    >
                      {slot === 0 ? "比較 A 選択中" : slot === 1 ? "比較 B 選択中" : "比較に選ぶ"}
                    </button>

                    <button
                      type="button"
                      className={directlyRestorable ? "button primary" : "button secondary"}
                      disabled={busy}
                      onClick={() => onRestoreFromVisual(item)}
                    >
                      この状態に戻す…
                    </button>

                    <button
                      type="button"
                      className="button secondary"
                      disabled={busy}
                      onClick={() => onAttachManualPhoto(item.avatarId, item.pointId ?? undefined)}
                    >
                      写真を追加
                    </button>

                    {item.pointId && (
                      <button
                        type="button"
                        className="button secondary"
                        disabled={busy}
                        onClick={() => onOpenDetail(item.pointId!)}
                      >
                        変更点
                      </button>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {pendingWorkingBackupStar && (
        <StarWorkingBackupDialog
          item={pendingWorkingBackupStar}
          busy={busy}
          onCancel={() => setPendingWorkingBackupStar(null)}
          onChoose={(promoteWorkingBackup) => {
            const target = pendingWorkingBackupStar;
            setPendingWorkingBackupStar(null);
            onStarVisual(target, true, promoteWorkingBackup);
          }}
        />
      )}
    </section>
  );
}
