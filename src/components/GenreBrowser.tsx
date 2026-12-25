import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ItemCard } from "../pages/AvatarDetailPage";
import { GENRE_FREE, GENRE_LABEL, GENRE_UNSET } from "../types";
import type { GenreKind, ItemView } from "../types";
import { useGenreBrowse } from "../genreBrowseContext";
import { filterItems, selectedGenre } from "../genreBrowseUtils";
import { useRemoteProductProbe } from "../remoteProductProbe";
import type { RemoteProbeStatus } from "../remoteProductProbe";
import { chunked, chunksFor, useProgressiveCount } from "../progressiveList";
import { isPreviewMoveKey, nextPreviewId, previewKeysBlocked } from "../previewPane";
import { GenreChipBar } from "./GenreChipBar";
import { RIGHT_PANEL_OPEN_EVENT, type RightPanelOpenDetail, useRightPanelPreview } from "./RightPanel";
import { useReplayRise } from "../useReplayRise";

const NOUN: Record<string, string> = { asset: "アセット", world: "ワールド" };

export { filterItems, genreHref, selectedGenre } from "../genreBrowseUtils";

/** What every card of the list shares. One object, so a group of cards redraws only when it changes. */
interface CardContext {
  genreKind: GenreKind;
  probed: Map<string, ItemView>;
  statusFor: (boothId: string) => RemoteProbeStatus;
  retryProbe: (boothIds: string[]) => void;
  previewOpen: boolean;
  selectedId: string | null;
  focusId: string | null;
  tabStopId: string | null;
  select: (boothId: string) => void;
  previewItem: (boothId: string) => void;
  setDraggingId: (boothId: string | null) => void;
}

/**
 * One group of cards (see progressiveList.ts). Groups already on screen are not drawn again
 * while the next ones are added. Renders no element of its own, so the list stays flat.
 */
const CardGroup = memo(function CardGroup({ items, context }: { items: ItemView[]; context: CardContext }) {
  const { genreKind, probed, statusFor, retryProbe, previewOpen, selectedId, focusId, tabStopId, select, previewItem, setDraggingId } = context;
  return (
    <>
      {items.map((item) => (
        <ItemCard
          key={item.boothId}
          item={probed.get(item.boothId) ?? item}
          genreKind={genreKind}
          movable
          onDragChange={setDraggingId}
          remoteProbeStatus={statusFor(item.boothId)}
          onRetryRemoteProbe={() => retryProbe([item.boothId])}
          selectable={previewOpen}
          selected={previewOpen && item.boothId === selectedId}
          focused={item.boothId === focusId}
          tabStop={previewOpen && item.boothId === tabStopId}
          onSelect={previewOpen ? () => select(item.boothId) : undefined}
          onPreviewItem={() => previewItem(item.boothId)}
          showAvatars
        />
      ))}
    </>
  );
});

export function GenreBrowser({ title, lede }: { title: string; lede?: string }) {
  const {
    kind,
    routeGenre,
    focusId,
    data,
    dataGenre,
    dataKey,
    loading,
    error,
    genreBar,
    reload,
    setDraggingId,
  } = useGenreBrowse();
  const [filter, setFilter] = useState("");
  const lastRouteKey = useRef(`${kind}\u0000${routeGenre ?? ""}`);
  useEffect(() => {
    const nextKey = `${kind}\u0000${routeGenre ?? ""}`;
    if (lastRouteKey.current !== nextKey) {
      lastRouteKey.current = nextKey;
      setFilter("");
    }
  }, [kind, routeGenre]);
  // Only the preview part of the panel: selecting a row or changing tabs does not draw the list again.
  const panel = useRightPanelPreview();
  const { publishPreview } = panel;
  // Rows are selectable while the right panel shows its preview tab.
  const previewOpen = panel.previewActive;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const keyboardMove = useRef(false);
  const current = data;
  const shown = useMemo(() => filterItems(current?.items ?? [], filter), [current, filter]);
  const shownIds = useMemo(() => shown.map((item) => item.boothId), [shown]);
  const { items: probedItems, statusFor, retryProbe } = useRemoteProductProbe(shown);
  const probedMap = useMemo(
    () => new Map(probedItems.map((item) => [item.boothId, item])),
    [probedItems],
  );
  const noun = NOUN[kind];
  // 件数と説明は、いま表示している一覧のジャンルに合わせる。切替直後は前の一覧と一緒に残る。
  const selectedLabel = dataGenre ? GENRE_LABEL[dataGenre] ?? dataGenre : "すべて";
  const unknownGenre = routeGenre != null && routeGenre !== "" && selectedGenre(kind, routeGenre) === null;
  const selectedItem = selectedId ? probedMap.get(selectedId) ?? shown.find((item) => item.boothId === selectedId) ?? null : null;
  const tabStopId = selectedId ?? shownIds[0] ?? null;
  // Another genre or filter is another list; a refresh of the same one keeps what is drawn.
  // 表示中の一覧で数える。押した瞬間に前の一覧を最初の数件へ縮めない。
  const { count: drawnCount, reveal } = useProgressiveCount(`${dataKey ?? ""}\u0000${filter}`, shown.length);
  const clearSelection = useCallback(() => setSelectedId(null), []);
  const previewItem = useCallback((boothId: string) => {
    setSelectedId(boothId);
    window.dispatchEvent(new CustomEvent<RightPanelOpenDetail>(RIGHT_PANEL_OPEN_EVENT, { detail: { kind: "preview" } }));
  }, []);
  const publishedItem = previewOpen ? selectedItem : null;

  useEffect(() => {
    publishPreview({ item: publishedItem, clear: clearSelection });
  }, [publishPreview, publishedItem, clearSelection]);

  useEffect(() => () => publishPreview(null), [publishPreview]);

  useEffect(() => {
    if (selectedId && !shownIds.includes(selectedId)) setSelectedId(null);
  }, [shownIds, selectedId]);

  // 購入履歴などから開いた商品へ、一覧を読み終えたら一度だけ送る。プレビューが開いていれば選ぶ。
  const focusedOnce = useRef<string | null>(null);
  useEffect(() => {
    if (!focusId) {
      focusedOnce.current = null;
      return;
    }
    if (loading || focusedOnce.current === focusId) return;
    const index = shownIds.indexOf(focusId);
    if (index < 0) return;
    if (index >= drawnCount) {
      reveal(index);
      return;
    }
    focusedOnce.current = focusId;
    if (previewOpen) setSelectedId(focusId);
    window.requestAnimationFrame(() => {
      document.getElementById(`product-${focusId}`)?.scrollIntoView({ block: "center" });
    });
  }, [focusId, shownIds, previewOpen, drawnCount, reveal, loading]);
  const focusMissing = Boolean(
    focusId && current && !loading && !current.items.some((item) => item.boothId === focusId),
  );

  useEffect(() => {
    if (!keyboardMove.current || !selectedId) return;
    const index = shownIds.indexOf(selectedId);
    if (index >= drawnCount) {
      reveal(index);
      return;
    }
    keyboardMove.current = false;
    const node = document.getElementById(`product-${selectedId}`);
    if (node instanceof HTMLElement) {
      node.focus();
      node.scrollIntoView({ block: "nearest" });
    }
  }, [selectedId, shownIds, drawnCount, reveal]);

  useEffect(() => {
    if (!previewOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
      if (!isPreviewMoveKey(event.key)) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const editable = target instanceof HTMLElement && target.isContentEditable;
      const inMenu = Boolean(target.closest(".product-actions-panel, [role='menu'], [role='separator']"));
      if (previewKeysBlocked(target.tagName, editable, inMenu)) return;
      if (shownIds.length === 0) return;
      event.preventDefault();
      keyboardMove.current = true;
      setSelectedId((currentId) => nextPreviewId(shownIds, currentId, event.key));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [previewOpen, shownIds]);

  const listRef = useRef<HTMLDivElement>(null);
  // 新しいジャンルの一覧が届いて差し替えたときに動かす。押した瞬間は前の一覧のまま。
  useReplayRise(listRef, dataKey);
  const groups = useMemo(() => chunked(shown), [shown]);
  const cardContext = useMemo<CardContext>(
    () => ({
      genreKind: kind,
      probed: probedMap,
      statusFor,
      retryProbe,
      previewOpen,
      selectedId,
      focusId,
      tabStopId,
      select: setSelectedId,
      previewItem,
      setDraggingId,
    }),
    [kind, probedMap, statusFor, retryProbe, previewOpen, selectedId, focusId, tabStopId, previewItem, setDraggingId],
  );
  const list = (
    <div className="stack genre-list" ref={listRef} aria-busy={loading || undefined}>
      {groups.slice(0, chunksFor(drawnCount)).map((items, index) => (
        <CardGroup key={index} items={items} context={cardContext} />
      ))}
    </div>
  );

  return (
    <section className="genre-browser">
      {genreBar && <GenreChipBar />}
      <div className="page-head genre-list-head">
        <div>
          <h1>{title}</h1>
          {lede && <p>{lede}</p>}
        </div>
        <div className="toolbar">
          <button
            className="button"
            type="button"
            aria-pressed={previewOpen}
            aria-controls="right-panel"
            onClick={panel.togglePreview}
          >
            プレビュー
          </button>
        </div>
      </div>
      <input
        className="search genre-list-search"
        type="search"
        aria-label={`${title}を絞り込む`}
        placeholder="商品名・ショップ名で絞り込み"
        value={filter}
        onChange={(event) => setFilter(event.target.value)}
      />
      {unknownGenre && <p className="note genre-notice">指定されたジャンルが見つからないため、すべてを表示しています。</p>}
      {focusMissing && <p className="note genre-notice">開こうとした商品は、この一覧にありません。分類が変わったか、除外した商品です。</p>}
      {dataGenre === GENRE_UNSET && (
        <p className="note genre-notice">
          ジャンルが決まっていない{noun}の商品です。確認画面や再分類でジャンルが付くと、各ジャンルに移ります。
        </p>
      )}
      {dataGenre === GENRE_FREE && (
        <p className="note genre-notice">
          ダウンロードされていない無料の{noun}です。ファイルがローカルに保存されると、各ジャンルに移ります。手動で移動した商品は、移動先のジャンルに残ります。
        </p>
      )}
      {error ? (
        <div className="empty" role="alert">
          <p>{noun}の一覧を読み込めませんでした。{error}</p>
          <button className="button secondary" type="button" onClick={reload}>
            もう一度読み込む
          </button>
        </div>
      ) : current === null ? (
        <p className="meta">読み込み中</p>
      ) : current.total === 0 ? (
        <div className="empty">
          <p>{noun}の商品はまだありません。インポートして分類すると、ジャンル別に表示されます。</p>
          <a className="button secondary" href="#/import">インポートへ</a>
        </div>
      ) : current.items.length === 0 ? (
        <p className="empty">「{selectedLabel}」の商品はまだありません。</p>
      ) : shown.length === 0 ? (
        <p className="empty">条件に合う商品はありません。</p>
      ) : (
        <>
          <p className="meta genre-result" role="status">
            {selectedLabel} {shown.length} 件
          </p>
          {list}
        </>
      )}
    </section>
  );
}
