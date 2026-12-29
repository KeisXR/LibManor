import { Thumb } from "../ui";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { assetResults, assetStatus, missing, saved, scopes, selectAsset, type Scope, type Sort } from "../assetExplorer";
import { useGenreBrowse } from "../genreBrowseContext";
import { useRemoteProductProbe } from "../remoteProductProbe";
import { isPreviewMoveKey, nextPreviewId } from "../previewPane";
import { useProgressiveCount } from "../progressiveList";
import { GENRE_FREE, GENRE_LABEL, GENRE_UNSET, type ItemView } from "../types";
import { readScrollTop, readViewState, restoreScrollTop, writeScrollTop, writeViewState } from "../viewState";
import { useRightPanel } from "../components/RightPanel";
import { GenreChipBar } from "../components/GenreChipBar";
import { GenreIcon } from "../components/genreIcons";
import { NavIcon } from "../components/navIcons";
import { useWorkspace } from "../components/AssetWorkspace";
import { AssetBatchDialog, type BatchMode } from "../components/AssetBatchDialog";
import { ItemCard } from "./AvatarDetailPage";
import "../assetExplorer.css";

const empty: ItemView[] = [];
const initial = { search: "", avatar: "", ids: [] as string[] };

type SelectRow = (id: string, toggle: boolean, range: boolean, force?: boolean) => void;

// Appending a batch of rows, moving the splitter or selecting a neighbour should
// leave already rendered product menus and drag targets alone.
const AssetRow = memo(function AssetRow({ item, checked, focused, tabStop, select, drag }: {
  item: ItemView; checked: boolean; focused: boolean; tabStop: boolean;
  select: SelectRow; drag: (id: string | null) => void;
}) {
  return <ItemCard item={item} genreKind="asset" selectable movable focused={focused} selected={checked}
    tabStop={tabStop} onDragChange={drag}
    onPreviewItem={() => select(item.boothId, false, false, true)}
    explorer={{ status: assetStatus(item), select: (e, checkbox) =>
      select(item.boothId, checkbox || e.ctrlKey || e.metaKey, e.shiftKey) }} />;
});

export function AssetsPage() {
  const { data, routeGenre, selected, loading, error, reload, genreBar, focusId, setDraggingId, scope, setScope } = useGenreBrowse();
  const panel = useRightPanel();
  const { publishPreview, previewActive } = panel;
  const { pins, toggle, manage } = useWorkspace();
  const genre = selected ? GENRE_LABEL[selected] : "すべて";
  const key = "assets." + (focusId ? "item." + focusId : selected ?? "all");
  const [view, setView] = useState(() => readViewState(key, initial));
  const [grid, setGrid] = useState(() => readViewState("assets.grid", false));
  const [auto, setAuto] = useState(() => readViewState("assets.auto", true));
  const [sort, setSort] = useState<Sort>(() => readViewState<Sort>("assets.sort", "title"));
  const [recent, setRecent] = useState(() => readViewState<string[]>("assets.recent", []));
  const [batch, setBatch] = useState<BatchMode | null>(null);
  const [filters, setFilters] = useState(false);
  const anchor = useRef<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const all = useRef<HTMLInputElement>(null);
  const filterButton = useRef<HTMLButtonElement>(null);
  const { items, statusFor, retryProbe } = useRemoteProductProbe(data?.items ?? empty);
  const avatars = useMemo(() => [...new Map(items.flatMap(item => (item.compatibleAvatars ?? []).map(a => [a.id, a] as const))).values()]
    .sort((a, b) => a.displayName.localeCompare(b.displayName, "ja")), [items]);
  const avatar = avatars.find(a => a.id === view.avatar);
  const shown = useMemo(() => assetResults(items, view.search, view.avatar, scope, sort, recent),
    [items, view.search, view.avatar, scope, sort, recent]);
  const ids = useMemo(() => shown.map(item => item.boothId), [shown]);
  const checked = useMemo(() => new Set(view.ids), [view.ids]);
  const chosen = useMemo(() => loading ? [] : shown.filter(item => checked.has(item.boothId)), [loading, shown, checked]);
  const one = chosen.length === 1 ? chosen[0] : null;
  const allChecked = !!chosen.length && chosen.length === shown.length;
  const filterKey = JSON.stringify([key, view.search, view.avatar, scope]);
  const { count, reveal } = useProgressiveCount(filterKey, shown.length);
  const pin = "genre:" + selected;
  const canPinGenre = selected != null;
  const pinned = canPinGenre && pins.includes(pin);
  const clear = useCallback(() => setView(v => v.ids.length ? { ...v, ids: [] } : v), []);

  useEffect(() => { writeViewState(key, view); }, [key, view]);
  useEffect(() => { writeViewState("assets.grid", grid); }, [grid]);
  useEffect(() => { writeViewState("assets.auto", auto); }, [auto]);
  useEffect(() => { writeViewState("assets.sort", sort); }, [sort]);
  useEffect(() => { writeViewState("assets.recent", recent); }, [recent]);
  useEffect(() => {
    if (all.current) all.current.indeterminate = chosen.length > 0 && !allChecked;
    if (!loading && data && !error && chosen.length !== view.ids.length) {
      setView(v => ({ ...v, ids: chosen.map(item => item.boothId) }));
    }
  }, [allChecked, chosen, data, loading, error, view.ids.length]);

  const status = one ? statusFor(one.boothId) : "ok";
  const details = useMemo(() => chosen.length > 1 ? <div className="asset-summary">
    <h2>{chosen.length}件選択中</h2>
    {chosen.slice(0, 40).map(item => <div key={item.boothId}>
      <Thumb path={item.thumbnailPath} url={item.thumbnailUrl} name={item.title} small />
      <span>{item.title}</span>
    </div>)}
    {chosen.length > 40 && <p>ほか {chosen.length - 40}件</p>}
  </div> : one ? <div className="asset-inspector">
    <h3>対応アバター</h3>
    <div className="asset-avatar-links">{one.compatibleAvatars?.length ? one.compatibleAvatars.map(a =>
      <a key={a.id} className="chip" href={"#/avatar/" + encodeURIComponent(a.id)}>{a.displayName}</a>
    ) : one.isGeneric ? "汎用" : "未登録"}</div>
    <h3>ファイルと保存状態</h3>
    <ItemCard item={one} filesOnly remoteProbeStatus={status} onRetryRemoteProbe={() => retryProbe([one.boothId])} />
  </div> : undefined, [one, status, retryProbe, chosen]);
  useEffect(() => {
    publishPreview({ item: one, clear, details });
  }, [one, clear, details, publishPreview]);
  useEffect(() => () => publishPreview(null), [publishPreview]);

  function select(id: string, toggle: boolean, range: boolean, force = false) {
    const next = selectAsset(ids, view.ids, id, anchor.current, toggle, range);
    setView(v => ({ ...v, ids: next }));
    if (!range || !anchor.current) anchor.current = id;
    if (!toggle && !range) {
      setRecent(prev => [id, ...prev.filter(key => key !== id)].slice(0, 100));
      if (force || (auto && !panel.open)) panel.openKind("preview");
    }
  }
  const selectRef = useRef<SelectRow>(select);
  useLayoutEffect(() => { selectRef.current = select; });
  const selectRow = useCallback<SelectRow>((...args) => selectRef.current(...args), []);
  const lastOpen = useRef(panel.open);
  const previewButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!panel.open && lastOpen.current && document.activeElement === document.body) {
      const row = one && document.getElementById("product-" + one.boothId);
      (row || previewButton.current)?.focus({ preventScroll: true });
    }
    lastOpen.current = panel.open;
  }, [panel.open, one]);
  useEffect(() => {
    if (!previewActive || panel.setPinned) return;
    function escape(e: KeyboardEvent) {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector('dialog[open], [role="dialog"], [role="menu"]')) return;
      if (e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable]")) return;
      panel.close();
    }
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [previewActive, panel.close, panel.setPinned]);

  const jumped = useRef(false);
  useLayoutEffect(() => {
    const pane = list.current;
    if (!pane || loading || !data) return;
    if (focusId) {
      if (jumped.current) return;
      const index = ids.indexOf(focusId);
      if (index < 0) return;
      if (index >= count) { reveal(index); return; }
      jumped.current = true;
      setView(v => ({ ...v, ids: [focusId] }));
      document.getElementById("product-" + focusId)?.scrollIntoView?.({ block: "center" });
      return;
    }
    const top = readScrollTop(key);
    return top ? restoreScrollTop(pane, top) : undefined;
  }, [loading, !!data, key, focusId, focusId ? count : 0, reveal]);
  function resetScroll() {
    if (list.current) list.current.scrollTop = 0;
    writeScrollTop(key, 0);
  }
  function filter(patch: Partial<typeof view>) {
    resetScroll();
    setView(v => ({ ...v, ...patch }));
  }
  function resetFilters() {
    filter({ search: "", avatar: "" });
    setScope("all");
  }
  function selectAll() {
    filterSelection(allChecked ? [] : ids);
  }
  function filterSelection(next: string[]) {
    setView(v => ({ ...v, ids: next }));
    anchor.current = null;
  }
  function move(event: React.KeyboardEvent) {
    if (event.defaultPrevented || event.altKey || !(event.target instanceof HTMLElement)) return;
    if (event.target.closest("button, a, input, select, [role=dialog], [role=menu]")) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
      event.preventDefault();
      filterSelection(ids);
    } else if (isPreviewMoveKey(event.key)) {
      const id = nextPreviewId(ids, event.target.closest("article")?.id.slice(8) || one?.boothId || null, event.key);
      if (!id) return;
      event.preventDefault();
      select(id, event.ctrlKey || event.metaKey, event.shiftKey);
      reveal(ids.indexOf(id));
      requestAnimationFrame(() => document.getElementById("product-" + id)?.focus());
    }
  }
  const summary = chosen.map(item => item.title).join("、");
  return <section className="genre-browser asset-explorer" aria-label="アセット">
    <div className="asset-head">
      <nav className="asset-path" aria-label="パンくず">
        <h1><a href="#/assets" onClick={resetFilters}>アセット</a></h1>
        {selected && <><span>›</span><button onClick={() => filter({ avatar: "" })}>{genre}</button></>}
        {avatar && <><span>›</span><span>{avatar.displayName}</span></>}
      </nav>
      <label className="asset-search"><NavIcon name="search" /><input type="search" className="search genre-list-search"
        aria-label="アセットを絞り込む" placeholder="この一覧を検索" value={view.search}
        onChange={event => filter({ search: event.target.value })} /></label>
    </div>
    <div className="asset-commands" role="group" aria-label="一覧の操作">
      <a href="#/import" title="インポートへ"><span aria-hidden="true">＋</span>追加</a>
      <select aria-label="並べ替え" title="並べ替え" value={sort} onChange={e => setSort(e.target.value as Sort)}>
        <option value="title">商品名順</option><option value="shop">ショップ順</option><option value="recent">最近見た順</option>
      </select>
      <div className="asset-modes">{[false, true].map(mode => {
        const label = mode ? "グリッド" : "リスト";
        return <button key={label} aria-label={label} title={label} aria-pressed={grid === mode} onClick={() => setGrid(mode)}>
          {mode ? <GenreIcon name="all" /> : <svg className="nav-icon" width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M6 4h10M6 9h10M6 14h10M2 4h1M2 9h1M2 14h1"/></svg>}
        </button>;
      })}</div>
      <button ref={filterButton} aria-expanded={filters} onClick={() => setFilters(!filters)}>
        <svg className="nav-icon" width="16" height="16" viewBox="0 0 18 18" aria-hidden="true"><path d="M2 4h14M5 9h8M7 14h4"/></svg>絞り込み</button>
      <button aria-pressed={pinned} title={canPinGenre ? genre + "の固定を切り替え" : "よく使う項目の編集"}
        onClick={() => canPinGenre ? toggle(pin) : manage()}>
        <svg className="nav-icon" width="16" height="16" viewBox="0 0 18 18" aria-hidden="true"><path d="m9 2 7 7-2 1-1-1-4 4v2l-6-6h2l4-4-1-1zM6 12l-4 4"/></svg>
        {pinned ? "固定解除" : "固定"}</button>
      <button ref={previewButton} className="asset-preview-toggle" aria-pressed={previewActive} title="右パネルのプレビューで詳細を表示"
        onClick={() => previewActive ? panel.close() : panel.openKind("preview")}>詳細</button>
      <label title="右パネルを閉じているとき、行を選ぶと詳細を開きます"><input type="checkbox" checked={auto} onChange={e => setAuto(e.target.checked)} />自動表示</label>
    </div>
    {genreBar && <GenreChipBar />}
    {filters && <div className="asset-filters" onKeyDown={e => {
      if (e.key === "Escape") { setFilters(false); filterButton.current?.focus(); }
    }}>
      {!focusId && <select aria-label="状態で絞り込み" value={scope} onChange={e => setScope(e.target.value as Scope)}>
        {Object.entries(scopes).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>}
      <select aria-label="対応アバターで絞り込み" value={view.avatar} onChange={e => filter({ avatar: e.target.value })}>
        <option value="">すべての対応アバター</option>
        {avatars.map(a => <option key={a.id} value={a.id}>{a.displayName}</option>)}
      </select>
      <button onClick={resetFilters}>条件をクリア</button>
    </div>}
    {scope !== "all" && <button className="chip asset-scope" onClick={() => setScope("all")}>{scopes[scope]}　×</button>}
    {chosen.length > 0 && <div className="asset-selection">
      <div title={summary}><strong>{chosen.length}件選択</strong><span>{summary}</span></div>
      <div className="asset-commands">
        <button className="asset-add" onClick={() => setBatch("set")}><NavIcon name="sets" />セットに追加</button>
        <button disabled={!chosen.some(missing)} onClick={() => setBatch("download")}>ダウンロード</button>
        <button onClick={() => setBatch("classify")}>分類</button>
        <button onClick={clear}>選択解除</button>
      </div>
    </div>}
    {routeGenre && !selected && <p className="note">指定されたジャンルが見つからないため、すべてを表示しています。</p>}
    {selected === GENRE_UNSET && <p className="note">ジャンルが決まっていないアセットの商品です。</p>}
    {selected === GENRE_FREE && <p className="note">ダウンロードされていない無料のアセットです。</p>}
    {error && <div role="alert">一覧を読み込めませんでした。{error}<button className="button" onClick={reload}>再試行</button></div>}
    {focusId && !loading && !items.some(i => i.boothId === focusId) && <p className="note">開こうとした商品は、この一覧にありません。</p>}
    <div ref={list} className={"asset-scroll" + (grid ? " grid-view" : "")} onKeyDown={move}
      onScroll={e => { if (!loading) writeScrollTop(key, e.currentTarget.scrollTop); }} aria-busy={loading} inert={loading || undefined}>
      {loading && !error ? <p className="meta">読み込み中</p> :
        !data ? null : !data.total ? <div className="empty">アセットの商品はまだありません。<a href="#/import">インポートへ</a></div> :
        !items.length ? <p className="empty">「{genre}」の商品はまだありません。</p> :
        !shown.length ? <div className="empty">条件に合う商品はありません。<button className="button secondary" onClick={resetFilters}>条件をクリア</button></div> :
        <>
          <div className="asset-columns">
            <input ref={all} type="checkbox" aria-label="検索結果をすべて選択" checked={allChecked} onChange={selectAll} />
            <span>{grid ? "すべて選択" : "商品名"}</span>
            {!grid && <><span className="asset-shop">ショップ</span><span className="asset-target">対応アバター</span><span className="asset-status">状態</span></>}
          </div>
          <div className="genre-list asset-rows">
            {shown.slice(0, count).map(item => <AssetRow key={item.boothId} item={item}
              focused={focusId === item.boothId} checked={checked.has(item.boothId)}
              tabStop={item === (one ?? shown[0])} drag={setDraggingId} select={selectRow} />)}
          </div>
        </>}
    </div>
    <footer className="asset-counts" role="status">{!data || loading ? "—" : <>
      <span>{shown.length} 件</span><span>選択 {chosen.length}件</span><span>保存済み {shown.filter(saved).length}件</span>
    </>}</footer>
    {batch && !!chosen.length && <AssetBatchDialog mode={batch} items={chosen} close={() => setBatch(null)} />}
  </section>;
}
