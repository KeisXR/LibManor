import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { formatHistoryDate, historyReasonLabel } from "../../localHistory";
import {
  pickRepresentativeAvatarId,
  resolveItemFaceSrc,
  resolveItemFullBodySrc,
  visualEvalModeLabel,
  visualRestoreActionLabel,
  visualRestoreStateDisplayBadgeClass,
  visualRestoreStateDisplayLabel,
  visualRestoreStateNote,
  type VisualAlbumFilter,
  type VisualAlbumMode,
  type VisualAngle,
  type VisualAvatarSummary,
  type VisualTimelineItem,
} from "../../localHistoryVisuals";
import { contextMenuProps, useContextMenu, type ContextMenuEntry } from "../ContextMenu";
import { StarWorkingBackupDialog } from "./RestoreVisualHeader";

export interface HistoryAlbumViewProps {
  avatars: VisualAvatarSummary[];
  items: VisualTimelineItem[];
  selectedAvatarId: string | null;
  onSelectAvatar: (avatarId: string) => void;
  angle: VisualAngle;
  onChangeAngle: (angle: VisualAngle) => void;
  onAttachManualPhoto: (avatarId: string) => void;
  onSetCover: (avatarId: string, visualId: string) => void;
  onToggleStar: (item: VisualTimelineItem, starred: boolean, promoteWorkingBackup?: boolean) => void;
  onComparePair: (leftId: string, rightId: string) => void;
  onRestoreFromVisual: (item: VisualTimelineItem) => void;
  delegateWorkingBackupStarDialog?: boolean;
  busy?: boolean;
}

const ANGLE_OPTIONS: ReadonlyArray<{ value: VisualAngle; label: string }> = [
  { value: "full_body", label: "全身" },
  { value: "face_closeup", label: "顔アップ" },
  { value: "both", label: "両方" },
];

const MODE_OPTIONS: ReadonlyArray<{ value: VisualAlbumMode; label: string }> = [
  { value: "gallery", label: "成長ギャラリー" },
  { value: "scrub", label: "変遷スクラブ" },
];

const FILTER_OPTIONS: ReadonlyArray<{ value: VisualAlbumFilter; label: string }> = [
  { value: "all", label: "すべて" },
  { value: "highlights", label: "節目とお気に入り" },
  { value: "manual_photo", label: "お気に入り写真のみ" },
];

function compareChronological(a: VisualTimelineItem, b: VisualTimelineItem): number {
  const ta = Date.parse(a.capturedAt);
  const tb = Date.parse(b.capturedAt);
  if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
    return ta - tb;
  }
  if (a.generation != null && b.generation != null && a.generation !== b.generation) {
    return a.generation - b.generation;
  }
  return a.visualId.localeCompare(b.visualId);
}

function showSeparateReasonBadge(item: VisualTimelineItem): boolean {
  if (!item.reason) return false;
  if (item.reason === "working_backup" && item.restoreState === "working_backup") return false;
  return true;
}

function AlbumPlaceholder({ message }: { message: string }) {
  return (
    <div className="lhv-thumb-empty" role="img" aria-label={message}>
      <span className="lhv-thumb-empty-text">{message}</span>
    </div>
  );
}

function AlbumImageFrame({
  item,
  angle,
  preferThumb,
  isCover,
  isInitial,
  busy,
  onStarClick,
}: {
  item: VisualTimelineItem;
  angle: VisualAngle;
  preferThumb: boolean;
  isCover: boolean;
  isInitial: boolean;
  busy: boolean;
  onStarClick: () => void;
}) {
  const fullSrc = resolveItemFullBodySrc(item, preferThumb);
  const faceSrc = resolveItemFaceSrc(item, preferThumb);
  const isManual = item.kind === "manual_photo";
  const dateLabel = formatHistoryDate(item.capturedAt);
  const missingText = item.missingReason?.trim() || "この時点の画像はありません";

  let content;
  let frameClass = "is-body";
  if (isManual) {
    frameClass = "is-manual";
    const src = fullSrc ?? faceSrc;
    content = src ? (
      <img src={src} alt={`${dateLabel} のお気に入り写真`} loading={preferThumb ? "lazy" : "eager"} />
    ) : (
      <AlbumPlaceholder message={missingText} />
    );
  } else if (angle === "both") {
    frameClass = "is-split";
    content = (
      <div className="lhv-thumb-split">
        <div className="lhv-thumb-pane">
          {fullSrc ? (
            <img src={fullSrc} alt={`${dateLabel} の全身ショット`} loading={preferThumb ? "lazy" : "eager"} />
          ) : (
            <AlbumPlaceholder message="全身未撮影" />
          )}
          <span className="lhv-pane-label">全身</span>
        </div>
        <div className="lhv-thumb-pane">
          {faceSrc ? (
            <img src={faceSrc} alt={`${dateLabel} の顔アップ`} loading={preferThumb ? "lazy" : "eager"} />
          ) : (
            <AlbumPlaceholder message="顔アップ未撮影" />
          )}
          <span className="lhv-pane-label">顔アップ</span>
        </div>
      </div>
    );
  } else if (angle === "face_closeup") {
    frameClass = "is-face";
    content = faceSrc ? (
      <img src={faceSrc} alt={`${dateLabel} の顔アップ`} loading={preferThumb ? "lazy" : "eager"} />
    ) : (
      <AlbumPlaceholder message={item.missingReason?.trim() || "顔アップ未撮影"} />
    );
  } else {
    frameClass = "is-body";
    content = fullSrc ? (
      <img src={fullSrc} alt={`${dateLabel} の全身ショット`} loading={preferThumb ? "lazy" : "eager"} />
    ) : (
      <AlbumPlaceholder message={missingText} />
    );
  }

  const starLabel = item.uncapturedPoint
    ? "未撮影の時点にはお気に入りを付けられません"
    : item.starred
      ? `${dateLabel} のお気に入りを解除`
      : `${dateLabel} をお気に入りに登録`;

  return (
    <div className={`lhv-thumb lhv-album-thumb ${frameClass}`}>
      {content}
      <button
        type="button"
        className={`lhv-thumb-star-btn${item.starred ? " is-starred" : ""}`}
        disabled={busy || Boolean(item.uncapturedPoint)}
        aria-pressed={item.starred}
        aria-label={starLabel}
        title={starLabel}
        onClick={(ev) => {
          ev.stopPropagation();
          onStarClick();
        }}
      >
        {item.starred ? "★" : "☆"}
      </button>
      <div className="lhv-thumb-overlays">
        <span className={`badge lhv-kind-badge ${isManual ? "is-manual" : "is-auto"}`}>
          {isManual ? "お気に入り写真" : "自動撮影"}
        </span>
        {isCover && <span className="badge new-file lhv-cover-badge">表紙</span>}
        {isInitial && <span className="badge lhv-initial-badge">初期状態</span>}
      </div>
    </div>
  );
}

export function HistoryAlbumView({
  avatars,
  items,
  selectedAvatarId,
  onSelectAvatar,
  angle,
  onChangeAngle,
  onAttachManualPhoto,
  onSetCover,
  onToggleStar,
  onComparePair,
  onRestoreFromVisual,
  delegateWorkingBackupStarDialog = false,
  busy = false,
}: HistoryAlbumViewProps) {
  const menu = useContextMenu();
  const [mode, setMode] = useState<VisualAlbumMode>("gallery");
  const [albumFilter, setAlbumFilter] = useState<VisualAlbumFilter>("all");
  const [scrubIndex, setScrubIndex] = useState<number>(0);
  const [pendingWorkingBackupStar, setPendingWorkingBackupStar] = useState<VisualTimelineItem | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const menuTriggersRef = useRef<Record<string, HTMLButtonElement | null>>({});

  useEffect(() => {
    if (!openMenuId) return;
    const close = () => setOpenMenuId(null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        const id = openMenuId;
        setOpenMenuId(null);
        menuTriggersRef.current[id]?.focus();
      }
    };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenuId]);

  const effectiveAvatarId = useMemo(() => {
    if (selectedAvatarId && avatars.some((avatar) => avatar.avatarId === selectedAvatarId)) {
      return selectedAvatarId;
    }
    if (selectedAvatarId) return selectedAvatarId;
    return pickRepresentativeAvatarId(avatars, items);
  }, [avatars, items, selectedAvatarId]);

  const attachTargetAvatarId = selectedAvatarId ?? pickRepresentativeAvatarId(avatars, items) ?? "";

  const activeAvatar = useMemo(
    () => avatars.find((avatar) => avatar.avatarId === effectiveAvatarId) ?? null,
    [avatars, effectiveAvatarId],
  );

  const chronologicalItems = useMemo(() => {
    const scoped = effectiveAvatarId ? items.filter((item) => item.avatarId === effectiveAvatarId) : items;
    return [...scoped].sort(compareChronological);
  }, [effectiveAvatarId, items]);

  const initialVisualId = useMemo(() => {
    const explicitInitial = chronologicalItems.find((item) => item.reason === "initial");
    if (explicitInitial) return explicitInitial.visualId;
    const firstAuto = chronologicalItems.find((item) => item.kind === "auto_capture");
    return firstAuto?.visualId ?? chronologicalItems[0]?.visualId ?? null;
  }, [chronologicalItems]);

  const coverVisualId = activeAvatar?.coverVisualId ?? null;

  const isHighlightItem = (item: VisualTimelineItem) =>
    item.visualId === initialVisualId ||
    item.visualId === coverVisualId ||
    item.reason === "initial" ||
    item.protected ||
    item.starred ||
    item.kind === "manual_photo";

  const filterCounts = useMemo(() => {
    let highlights = 0;
    let manual = 0;
    for (const item of chronologicalItems) {
      if (isHighlightItem(item)) highlights += 1;
      if (item.kind === "manual_photo") manual += 1;
    }
    return {
      all: chronologicalItems.length,
      highlights,
      manual_photo: manual,
    };
  }, [chronologicalItems, initialVisualId, coverVisualId]);

  const visibleItems = useMemo(() => {
    switch (albumFilter) {
      case "all":
        return chronologicalItems;
      case "highlights":
        return chronologicalItems.filter(isHighlightItem);
      case "manual_photo":
        return chronologicalItems.filter((item) => item.kind === "manual_photo");
    }
  }, [albumFilter, chronologicalItems, initialVisualId, coverVisualId]);

  const maxScrubIndex = Math.max(0, visibleItems.length - 1);
  const clampedScrubIndex = Math.min(Math.max(0, scrubIndex), maxScrubIndex);
  const activeScrubItem = visibleItems[clampedScrubIndex] ?? null;

  function stepScrub(delta: number) {
    setScrubIndex((prev) => {
      const current = Math.min(Math.max(0, prev), maxScrubIndex);
      return Math.min(Math.max(0, current + delta), maxScrubIndex);
    });
  }

  function handleScrubKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (visibleItems.length <= 1) return;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      stepScrub(-1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      stepScrub(1);
    } else if (event.key === "Home") {
      event.preventDefault();
      setScrubIndex(0);
    } else if (event.key === "End") {
      event.preventDefault();
      setScrubIndex(maxScrubIndex);
    }
  }

  function handleStarClick(item: VisualTimelineItem) {
    if (busy || item.uncapturedPoint) return;
    if (item.starred) {
      onToggleStar(item, false);
      return;
    }
    if (item.restoreState === "working_backup" && !delegateWorkingBackupStarDialog) {
      setPendingWorkingBackupStar(item);
      return;
    }
    onToggleStar(item, true, false);
  }

  function buildAlbumContextMenu(item: VisualTimelineItem): ContextMenuEntry[] {
    const isCover = item.visualId === coverVisualId;
    const isUncaptured = Boolean(item.uncapturedPoint);
    const canCompareInitial = Boolean(initialVisualId && initialVisualId !== item.visualId);
    return [
      {
        label: item.starred ? "お気に入りを解除" : "お気に入りに登録",
        disabled: busy || isUncaptured,
        title: isUncaptured ? "未撮影の時点にはお気に入りを付けられません" : undefined,
        onSelect: () => handleStarClick(item),
      },
      {
        label: isCover ? "表紙に設定済み" : "表紙に設定",
        disabled: busy || isCover || isUncaptured,
        title: isUncaptured ? "未撮影の時点は表紙に設定できません" : undefined,
        onSelect: () => {
          if (!isUncaptured) onSetCover(item.avatarId, item.visualId);
        },
      },
      {
        label: "初期状態と比較",
        disabled: busy || !canCompareInitial,
        onSelect: () => {
          if (initialVisualId) onComparePair(initialVisualId, item.visualId);
        },
      },
      { kind: "separator" },
      {
        label: visualRestoreActionLabel(item),
        disabled: busy,
        onSelect: () => onRestoreFromVisual(item),
      },
    ];
  }

  return (
    <section className="lhv-album" aria-label="改変アルバム">
      <div className="lhv-toolbar lhv-album-toolbar">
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
                  onClick={() => {
                    onSelectAvatar(avatar.avatarId);
                    setScrubIndex(0);
                  }}
                >
                  <span>{avatar.displayName}</span>
                  <span className={`tab-count${avatar.recordCount === 0 ? " tab-zero" : ""}`}>
                    {avatar.recordCount}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        <div className="lhv-toolbar-controls">
          <div className="lhv-toolbar-group">
            <div className="segment-control" role="group" aria-label="アルバム表示モード">
              {MODE_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className="segment-button"
                  aria-pressed={mode === opt.value}
                  onClick={() => setMode(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <div className="segment-control" role="group" aria-label="アルバム絞り込み">
              {FILTER_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className="segment-button"
                  aria-pressed={albumFilter === opt.value}
                  onClick={() => {
                    setAlbumFilter(opt.value);
                    setScrubIndex(0);
                  }}
                >
                  <span>{opt.label}</span>
                  <span className="tab-count">{filterCounts[opt.value]}</span>
                </button>
              ))}
            </div>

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
          </div>

          <div className="lhv-toolbar-group lhv-toolbar-actions">
            <button
              type="button"
              className="button secondary lhv-add-photo-btn"
              disabled={busy}
              onClick={() => onAttachManualPhoto(attachTargetAvatarId)}
            >
              お気に入り写真を追加…
            </button>
          </div>
        </div>
      </div>

      {visibleItems.length === 0 ? (
        <div className="lhv-empty-state">
          <p className="meta">
            {chronologicalItems.length === 0
              ? "まだアルバムに表示できる画像がありません。Unity で自動撮影するか、お気に入り写真を追加してください。"
              : "選択中の絞り込みに一致する画像はありません。"}
          </p>
          {albumFilter !== "all" && (
            <button type="button" className="button secondary" onClick={() => setAlbumFilter("all")}>
              すべて表示
            </button>
          )}
        </div>
      ) : mode === "gallery" ? (
        <div className="lhv-album-grid">
          {visibleItems.map((item) => {
            const isCover = item.visualId === coverVisualId;
            const isInitial = item.visualId === initialVisualId;
            const canCompareInitial = Boolean(initialVisualId && initialVisualId !== item.visualId);
            const stateNote = visualRestoreStateNote(item);
            const menuOpen = openMenuId === item.visualId;

            return (
              <article
                key={item.visualId}
                className={`lhv-card lhv-album-card${item.kind === "manual_photo" ? " is-manual-photo" : ""}${
                  isCover ? " is-cover" : ""
                }`}
                tabIndex={0}
                {...contextMenuProps(menu, () => buildAlbumContextMenu(item), {
                  label: `${formatHistoryDate(item.capturedAt)} の操作`,
                })}
              >
                <AlbumImageFrame
                  item={item}
                  angle={angle}
                  preferThumb
                  isCover={isCover}
                  isInitial={isInitial}
                  busy={busy}
                  onStarClick={() => handleStarClick(item)}
                />

                <div className="lhv-card-body">
                  <div className="lhv-card-head">
                    <time className="lhv-card-time" dateTime={item.capturedAt}>
                      {formatHistoryDate(item.capturedAt)}
                    </time>
                    {item.generation != null && <span className="meta">世代 {item.generation}</span>}
                  </div>

                  <div className="lhv-badges" aria-label="状態ラベル">
                    {showSeparateReasonBadge(item) && (
                      <span className="badge">{historyReasonLabel(item.reason!)}</span>
                    )}
                    <span className={visualRestoreStateDisplayBadgeClass(item)}>
                      {visualRestoreStateDisplayLabel(item)}
                    </span>
                    {item.restoreState === "working_backup" && item.pointStatus !== "missing" && (
                      <span className="badge new-file">復元可</span>
                    )}
                    {item.protected && <span className="badge new-file lhv-badge-protected">保護済み</span>}
                    {item.kind === "auto_capture" && item.evalMode !== "saved_assets" && (
                      <span className="badge lhv-badge-eval">{visualEvalModeLabel(item.evalMode)}</span>
                    )}
                  </div>

                  {stateNote && <p className="meta lhv-card-state-note">{stateNote}</p>}
                  {item.note && <p className="lhv-card-note">{item.note}</p>}

                  <div className="lhv-card-actions-bar">
                    <button
                      type="button"
                      className="button secondary lhv-action-compare"
                      disabled={busy || !canCompareInitial}
                      onClick={() => {
                        if (initialVisualId) onComparePair(initialVisualId, item.visualId);
                      }}
                    >
                      初期と比較
                    </button>

                    <button
                      type="button"
                      className="button secondary lhv-action-restore"
                      disabled={busy}
                      onClick={() => onRestoreFromVisual(item)}
                    >
                      {visualRestoreActionLabel(item)}
                    </button>

                    <div className="lhv-more-wrap" onClick={(event) => event.stopPropagation()}>
                      <button
                        ref={(el) => {
                          menuTriggersRef.current[item.visualId] = el;
                        }}
                        type="button"
                        className="button project-more-btn lhv-more-trigger"
                        aria-label={`${formatHistoryDate(item.capturedAt)} のその他の操作`}
                        aria-haspopup="menu"
                        aria-expanded={menuOpen}
                        disabled={busy}
                        onClick={() => setOpenMenuId(menuOpen ? null : item.visualId)}
                      >
                        ⋯
                      </button>
                      {menuOpen && (
                        <div className="account-popover lhv-card-popover" role="menu">
                          <button
                            type="button"
                            role="menuitem"
                            disabled={isCover || Boolean(item.uncapturedPoint)}
                            onClick={() => {
                              setOpenMenuId(null);
                              menuTriggersRef.current[item.visualId]?.focus();
                              if (!item.uncapturedPoint) onSetCover(item.avatarId, item.visualId);
                            }}
                          >
                            {isCover ? "表紙に設定中" : "表紙に設定"}
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            disabled={Boolean(item.uncapturedPoint)}
                            onClick={() => {
                              setOpenMenuId(null);
                              menuTriggersRef.current[item.visualId]?.focus();
                              handleStarClick(item);
                            }}
                          >
                            {item.starred ? "お気に入りを解除" : "お気に入りに登録"}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      ) : (
        activeScrubItem && (
          <div className="lhv-scrub" tabIndex={0} onKeyDown={handleScrubKeyDown} aria-label="変遷スクラブ">
            <div className="lhv-scrub-stage">
              <AlbumImageFrame
                item={activeScrubItem}
                angle={angle}
                preferThumb={false}
                isCover={activeScrubItem.visualId === coverVisualId}
                isInitial={activeScrubItem.visualId === initialVisualId}
                busy={busy}
                onStarClick={() => handleStarClick(activeScrubItem)}
              />

              <div className="lhv-scrub-meta">
                <div className="lhv-card-head">
                  <strong className="lhv-scrub-step">
                    {clampedScrubIndex + 1} / {visibleItems.length}
                  </strong>
                  <time className="lhv-card-time" dateTime={activeScrubItem.capturedAt}>
                    {formatHistoryDate(activeScrubItem.capturedAt)}
                  </time>
                </div>

                <div className="lhv-badges" aria-label="状態ラベル">
                  {showSeparateReasonBadge(activeScrubItem) && (
                    <span className="badge">{historyReasonLabel(activeScrubItem.reason!)}</span>
                  )}
                  <span className={visualRestoreStateDisplayBadgeClass(activeScrubItem)}>
                    {visualRestoreStateDisplayLabel(activeScrubItem)}
                  </span>
                  {activeScrubItem.restoreState === "working_backup" &&
                    activeScrubItem.pointStatus !== "missing" && (
                      <span className="badge new-file">復元可</span>
                    )}
                  {activeScrubItem.protected && (
                    <span className="badge new-file lhv-badge-protected">保護済み</span>
                  )}
                  {activeScrubItem.kind === "auto_capture" && activeScrubItem.evalMode !== "saved_assets" && (
                    <span className="badge lhv-badge-eval">
                      {visualEvalModeLabel(activeScrubItem.evalMode)}
                    </span>
                  )}
                </div>

                {visualRestoreStateNote(activeScrubItem) && (
                  <p className="meta lhv-card-state-note">{visualRestoreStateNote(activeScrubItem)}</p>
                )}

                {activeScrubItem.note && <p className="lhv-card-note">{activeScrubItem.note}</p>}

                <div className="lhv-card-actions">
                  <button
                    type="button"
                    className="button secondary"
                    disabled={
                      busy ||
                      activeScrubItem.visualId === coverVisualId ||
                      Boolean(activeScrubItem.uncapturedPoint)
                    }
                    title={
                      activeScrubItem.uncapturedPoint ? "未撮影の時点は表紙に設定できません" : undefined
                    }
                    onClick={() => {
                      if (!activeScrubItem.uncapturedPoint) {
                        onSetCover(activeScrubItem.avatarId, activeScrubItem.visualId);
                      }
                    }}
                  >
                    {activeScrubItem.visualId === coverVisualId ? "表紙に設定中" : "表紙に設定"}
                  </button>

                  <button
                    type="button"
                    className="button secondary"
                    disabled={busy || !initialVisualId || initialVisualId === activeScrubItem.visualId}
                    onClick={() => {
                      if (initialVisualId) onComparePair(initialVisualId, activeScrubItem.visualId);
                    }}
                  >
                    初期状態と比較
                  </button>

                  <button
                    type="button"
                    className="button secondary"
                    disabled={busy}
                    onClick={() => onRestoreFromVisual(activeScrubItem)}
                  >
                    {visualRestoreActionLabel(activeScrubItem)}
                  </button>
                </div>
              </div>
            </div>

            <div className="lhv-scrub-controls">
              <button
                type="button"
                className="button secondary"
                disabled={clampedScrubIndex <= 0}
                aria-label="前の時点へ"
                onClick={() => stepScrub(-1)}
              >
                ← 前へ
              </button>

              <div className="lhv-scrub-slider-wrap">
                <input
                  type="range"
                  className="lhv-scrub-slider"
                  min={0}
                  max={maxScrubIndex}
                  step={1}
                  value={clampedScrubIndex}
                  disabled={visibleItems.length <= 1}
                  aria-label="初期状態から現在までの変遷をスクラブ"
                  aria-valuetext={`${clampedScrubIndex + 1} / ${visibleItems.length}: ${formatHistoryDate(
                    activeScrubItem.capturedAt,
                  )}`}
                  onChange={(event) => setScrubIndex(Number(event.target.value))}
                />
                <div className="lhv-scrub-endpoints meta">
                  <span>初期: {formatHistoryDate(visibleItems[0].capturedAt)}</span>
                  <span>最新: {formatHistoryDate(visibleItems[visibleItems.length - 1].capturedAt)}</span>
                </div>
              </div>

              <button
                type="button"
                className="button secondary"
                disabled={clampedScrubIndex >= maxScrubIndex}
                aria-label="次の時点へ"
                onClick={() => stepScrub(1)}
              >
                次へ →
              </button>
            </div>

            <div className="lhv-filmstrip" role="list" aria-label="フィルムストリップ一覧">
              {visibleItems.map((item, idx) => {
                const selected = idx === clampedScrubIndex;
                const thumbSrc =
                  angle === "face_closeup" && item.kind === "auto_capture"
                    ? resolveItemFaceSrc(item, true) ?? resolveItemFullBodySrc(item, true)
                    : resolveItemFullBodySrc(item, true) ?? resolveItemFaceSrc(item, true);
                return (
                  <button
                    key={item.visualId}
                    type="button"
                    role="listitem"
                    className={`lhv-filmstrip-item${selected ? " is-active" : ""}${
                      item.kind === "manual_photo" ? " is-manual-photo" : ""
                    }`}
                    aria-current={selected ? "true" : undefined}
                    title={`${formatHistoryDate(item.capturedAt)} · ${
                      item.kind === "manual_photo" ? "お気に入り写真" : "自動撮影"
                    }`}
                    onClick={() => setScrubIndex(idx)}
                  >
                    <span className="lhv-filmstrip-thumb">
                      {thumbSrc ? (
                        <img src={thumbSrc} alt="" loading="lazy" />
                      ) : (
                        <span className="lhv-filmstrip-empty">画像なし</span>
                      )}
                    </span>
                    <span className="lhv-filmstrip-caption">
                      <span className="lhv-filmstrip-date">{formatHistoryDate(item.capturedAt)}</span>
                      <span className="lhv-filmstrip-flags">
                        {item.kind === "manual_photo" ? "写真" : "自動"}
                        {item.starred ? " ★" : ""}
                        {item.protected ? " 保護" : ""}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )
      )}

      {pendingWorkingBackupStar && (
        <StarWorkingBackupDialog
          item={pendingWorkingBackupStar}
          busy={busy}
          onCancel={() => setPendingWorkingBackupStar(null)}
          onChoose={(promoteWorkingBackup) => {
            const target = pendingWorkingBackupStar;
            setPendingWorkingBackupStar(null);
            onToggleStar(target, true, promoteWorkingBackup);
          }}
        />
      )}
    </section>
  );
}
