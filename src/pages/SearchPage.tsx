import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { api, revealInFolder } from "../api";
import { useShell } from "../App";
import { copyWithFeedback } from "../clipboard";
import { contextMenuProps, useContextMenu } from "../components/ContextMenu";
import { readWithTimeout } from "../ipcRecovery";
import { RIGHT_PANEL_OPEN_EVENT, type RightPanelOpenDetail, useRightPanelPreviewOptional } from "../components/RightPanel";
import { useOpenUnityProject } from "../components/UnityProjects";
import { useRemoteProductProbe, type RemoteProbeStatus } from "../remoteProductProbe";
import { PROJECT_KIND_LABEL, canOpenProject, filterProjects, projectDetailHref } from "../unityProjects";
import type { AvatarCard, GenreKind, GenreProducts, ItemView, UnityProjectList } from "../types";
import { errorText } from "../ui";
import { ItemCard } from "./AvatarDetailPage";
import { AvatarCardLink } from "./AvatarsPage";
import { filterAvatarsByQuery, filterProductsByQuery, searchTokens } from "../searchUtils";
import { APP_SEARCH_ENTRIES, appEntryNote, appEntryTargets, filterAppEntries } from "../appSearchIndex";
import type { AppSearchContext, AppSearchEntry } from "../appSearchIndex";
import { jumpToAppLocation } from "../appSearchJump";
import { SetCover, useAssetSets } from "../assetSets";
import { assetSetDetailHref, filterAssetSetsByQuery, type AssetSetSearchMatch } from "../assetSetSearch";
import { chunked, chunksFor, useProgressiveCount } from "../progressiveList";
import "../assetSetSearch.css";

const AvatarSearchChunk = memo(function AvatarSearchChunk({ items }: { items: AvatarCard[] }) {
  return (
    <>
      {items.map((card) => (
        <AvatarCardLink key={card.id} card={card} />
      ))}
    </>
  );
});

const AssetSetSearchChunk = memo(function AssetSetSearchChunk({
  items,
  editingSetId,
  onStartEditing,
}: {
  items: AssetSetSearchMatch[];
  editingSetId: string | null;
  onStartEditing?: (setId: string) => void;
}) {
  const { notify, fail } = useShell();
  const contextMenu = useContextMenu();
  return (
    <>
      {items.map((match) => (
        <li key={match.set.id}>
          <a
            className="search-set-link"
            href={assetSetDetailHref(match.set.id)}
            {...contextMenuProps(
              contextMenu,
              () => [
                {
                  id: "set-open-detail",
                  label: "詳細を開く",
                  onSelect: () => {
                    window.location.hash = assetSetDetailHref(match.set.id);
                  },
                },
                onStartEditing
                  ? {
                      id: "set-start-editing",
                      label: "商品を追加（編集開始）",
                      onSelect: () => onStartEditing(match.set.id),
                    }
                  : null,
                { kind: "separator", id: "set-sep-copy" },
                {
                  id: "set-copy-name",
                  label: "セット名をコピー",
                  onSelect: () => copyWithFeedback(match.set.name, "セット名をコピーしました", notify, fail),
                },
              ],
              { label: `${match.set.name}の操作` },
            )}
          >
            <SetCover set={match.set} size={44} className="search-set-cover" />
            <span className="search-set-body">
              <span className="search-set-head">
                <strong className="search-set-name">{match.set.name}</strong>
                {match.set.pinned && <span className="badge">ピン留め</span>}
                {editingSetId === match.set.id && <span className="badge">編集中</span>}
              </span>
              <span className="meta search-set-summary">{match.summary}</span>
              {match.matchDetail && <span className="meta search-set-match">{match.matchDetail}</span>}
            </span>
          </a>
        </li>
      ))}
    </>
  );
});

const ProductSearchChunk = memo(function ProductSearchChunk({
  items,
  genreKind,
  probed,
  selectable,
  selectedId,
  onSelect,
  onPreviewItem,
  statusFor,
  onRetry,
}: {
  items: ItemView[];
  genreKind: GenreKind;
  /** リモートを確かめたあとの商品。無い商品は一覧のままの内容で出す。 */
  probed: ReadonlyMap<string, ItemView>;
  selectable: boolean;
  selectedId: string | null;
  onSelect: (boothId: string) => void;
  onPreviewItem: (boothId: string) => void;
  statusFor: (boothId: string) => RemoteProbeStatus;
  onRetry: (boothId: string) => void;
}) {
  return (
    <>
      {items.map((item) => (
        <ItemCard
          key={item.boothId}
          item={probed.get(item.boothId) ?? item}
          genreKind={genreKind}
          showAvatars
          selectable={selectable}
          selected={selectable && selectedId === item.boothId}
          onSelect={selectable ? () => onSelect(item.boothId) : undefined}
          onPreviewItem={() => onPreviewItem(item.boothId)}
          remoteProbeStatus={statusFor(item.boothId)}
          onRetryRemoteProbe={() => onRetry(item.boothId)}
        />
      ))}
    </>
  );
});

/** 1 種類ずつの読み込み状態。失敗した種類があっても、読めた種類は検索できる。 */
type Load<T> = { status: "loading" } | { status: "ok"; value: T } | { status: "error"; message: string };

type FullText = { query: string; ids: ReadonlySet<string> } | { query: string; error: string };

const LOADING = { status: "loading" } as const;

/** 「画面と設定」を最初に出す件数。残りは「さらに表示」で開く。 */
export const APP_RESULTS_SHOWN = 8;
/** 「マイセット」を最初に出す件数。残りは「マイセットをさらに表示」で開く。 */
export const SET_RESULTS_SHOWN = 8;

/** リモートのファイルを確かめる商品の数（アバター詳細・プロジェクト詳細の 1 回に見せる数と同じ）。 */
export const SEARCH_PROBE_LIMIT = 30;
/** 入力が止まってからリモートを確かめるまでの待ち。打鍵ごとに NAS などへ確かめにいかない。 */
export const SEARCH_PROBE_DELAY_MS = 400;

/**
 * One search over the whole library: avatars, asset products and world products, plus the
 * screens and settings of the app itself (`appSearchIndex.ts`, shown first).
 * The query itself lives in the shell (the sidebar search box writes it too), so it
 * survives navigation. Matching is `searchUtils` (whitespace tokens, AND) on the cards,
 * plus `search_product_ids` in Rust, which also reads the whole stored description
 * (cards carry only its first 500 characters).
 */
export function SearchPage({ localHistoryEnabled }: { localHistoryEnabled: boolean }) {
  const { revision, searchQuery, setSearchQuery, builtinBrowser, sidebarSearchVisible, notify, fail } = useShell();
  const contextMenu = useContextMenu();
  const { open: openUnityProject } = useOpenUnityProject();
  // 拡張機能や Unity / MCP 連携の欄が出るか。分からなければ注記を出さない。
  const [extension, setExtension] = useState<boolean | null>(null);
  const [unityBridge, setUnityBridge] = useState<boolean | null>(null);
  const [mcpEnabled, setMcpEnabled] = useState<boolean | null>(null);
  const [expandedQuery, setExpandedQuery] = useState<string | null>(null);
  const [expandedSetsQuery, setExpandedSetsQuery] = useState<string | null>(null);
  const [avatars, setAvatars] = useState<Load<AvatarCard[]>>(LOADING);
  const [assets, setAssets] = useState<Load<GenreProducts>>(LOADING);
  const [worlds, setWorlds] = useState<Load<GenreProducts>>(LOADING);
  const [projects, setProjects] = useState<UnityProjectList | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [fullText, setFullText] = useState<FullText | null>(null);
  const assetSets = useAssetSets();
  const rightPanel = useRightPanelPreviewOptional();
  const previewOpen = rightPanel?.previewActive ?? false;
  const publishPreview = rightPanel?.publishPreview;

  useEffect(() => {
    let cancelled = false;
    // 読めている種類は表示したまま読み直す。失敗していた種類だけ「読み込み中」に戻す。
    function load<T>(label: string, read: () => Promise<T>, apply: (next: Load<T>) => void, reset: boolean) {
      if (reset) apply(LOADING);
      void readWithTimeout(read, label).then(
        (value) => { if (!cancelled) apply({ status: "ok", value }); },
        (err: unknown) => { if (!cancelled) apply({ status: "error", message: errorText(err) }); },
      );
    }
    load("アバター", api.avatars, setAvatars, avatars.status === "error");
    load("アセット", () => api.productsByGenre("asset", null), setAssets, assets.status === "error");
    load("ワールド", () => api.productsByGenre("world", null), setWorlds, worlds.status === "error");
    void api.unityProjects().then(
      (value) => { if (!cancelled) setProjects(value); },
      () => { if (!cancelled) setProjects(null); },
    );
    return () => {
      cancelled = true;
    };
    // The statuses only decide which kinds show 「読み込み中」 again; they do not trigger a load.
  }, [revision, attempt]);

  useEffect(() => {
    let cancelled = false;
    api.integrationStatus().then(
      (status) => { if (!cancelled) setExtension(status.mode !== "browser"); },
      () => { if (!cancelled) setExtension(null); },
    );
    api.unityBridgeStatus().then(
      (status) => { if (!cancelled) setUnityBridge(status.enabled); },
      () => { if (!cancelled) setUnityBridge(null); },
    );
    api.mcpStatus().then(
      (status) => { if (!cancelled) setMcpEnabled(status.enabled); },
      () => { if (!cancelled) setMcpEnabled(null); },
    );
    return () => {
      cancelled = true;
    };
  }, [revision]);

  const query = searchQuery ?? "";
  const tokens = searchTokens(query);
  const hasQuery = tokens.length > 0;
  const appContext: AppSearchContext = { builtinBrowser, extension, unityBridge, mcpEnabled };

  useEffect(() => {
    if (!hasQuery) {
      setFullText(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      api.searchProductIds(query).then(
        (ids) => { if (!cancelled) setFullText({ query, ids: new Set(ids) }); },
        (err: unknown) => { if (!cancelled) setFullText({ query, error: errorText(err) }); },
      );
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, hasQuery, revision]);

  const fullIds = fullText && fullText.query === query && "ids" in fullText ? fullText.ids : undefined;
  const fullTextFailed = fullText !== null && fullText.query === query && "error" in fullText;

  const foundAvatars = useMemo(
    () => (avatars.status === "ok" && hasQuery ? filterAvatarsByQuery(avatars.value, query) : []),
    [avatars, hasQuery, query],
  );
  const foundAssets = useMemo(
    () => (assets.status === "ok" && hasQuery ? filterProductsByQuery(assets.value.items, query, fullIds) : []),
    [assets, hasQuery, query, fullIds],
  );
  const foundWorlds = useMemo(
    () => (worlds.status === "ok" && hasQuery ? filterProductsByQuery(worlds.value.items, query, fullIds) : []),
    [worlds, hasQuery, query, fullIds],
  );
  const foundProjects = useMemo(
    () => (projects && hasQuery ? filterProjects(projects.projects, query, false, "all") : []),
    [projects, hasQuery, query],
  );
  const setAvatarMap = useMemo(() => {
    const map = new Map<string, AvatarCard>();
    if (avatars.status === "ok") {
      for (const card of avatars.value) map.set(card.id, card);
    }
    if (assetSets) {
      for (const card of assetSets.avatars) map.set(card.id, card);
    }
    return map;
  }, [avatars, assetSets]);
  const setItemsMap = useMemo(() => {
    const map: Record<string, ItemView> = {};
    if (assets.status === "ok") {
      for (const item of assets.value.items) map[item.boothId] = item;
    }
    if (worlds.status === "ok") {
      for (const item of worlds.value.items) map[item.boothId] = item;
    }
    if (assetSets) {
      Object.assign(map, assetSets.items);
    }
    return map;
  }, [assets, worlds, assetSets]);
  const foundSets = useMemo(
    () => (assetSets && hasQuery ? filterAssetSetsByQuery(assetSets.sets, query, setAvatarMap, setItemsMap) : []),
    [assetSets, hasQuery, query, setAvatarMap, setItemsMap],
  );
  const combinedProducts = useMemo(() => [...foundAssets, ...foundWorlds], [foundAssets, foundWorlds]);
  const [probeTargets, setProbeTargets] = useState<ItemView[]>([]);
  useEffect(() => {
    const next = combinedProducts.slice(0, SEARCH_PROBE_LIMIT);
    if (next.length === 0) {
      setProbeTargets([]);
      return;
    }
    const timer = setTimeout(() => setProbeTargets(next), SEARCH_PROBE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [combinedProducts]);
  const { items: probedProducts, statusFor, retryProbe } = useRemoteProductProbe(probeTargets);
  const probedMap = useMemo(
    () => new Map(probedProducts.map((item) => [item.boothId, item])),
    [probedProducts],
  );
  const selectedProduct = useMemo(
    () => (selectedId ? probedMap.get(selectedId) ?? combinedProducts.find((item) => item.boothId === selectedId) ?? null : null),
    [selectedId, probedMap, combinedProducts],
  );
  const clearSelection = useCallback(() => setSelectedId(null), []);
  const handlePreviewItem = useCallback((boothId: string) => {
    setSelectedId(boothId);
    window.dispatchEvent(new CustomEvent<RightPanelOpenDetail>(RIGHT_PANEL_OPEN_EVENT, { detail: { kind: "preview" } }));
  }, []);
  const handleStartSetEditing = useCallback(
    (setId: string) => {
      assetSets?.start({ setId });
    },
    [assetSets],
  );
  const publishedItem = previewOpen ? selectedProduct : null;

  useEffect(() => {
    publishPreview?.({ item: publishedItem, clear: clearSelection });
  }, [publishPreview, publishedItem, clearSelection]);

  useEffect(() => () => publishPreview?.(null), [publishPreview]);

  const foundApp = useMemo(() => {
    if (!hasQuery) return [];
    const hits = filterAppEntries(APP_SEARCH_ENTRIES, query);
    return localHistoryEnabled ? hits : hits.filter((entry) => entry.key !== "nav:local-history");
  }, [hasQuery, query, localHistoryEnabled]);
  const appExpanded = expandedQuery === query;
  const shownApp = appExpanded ? foundApp : foundApp.slice(0, APP_RESULTS_SHOWN);
  const setsExpanded = expandedSetsQuery === query;
  const shownSets = useMemo(
    () => (setsExpanded ? foundSets : foundSets.slice(0, SET_RESULTS_SHOWN)),
    [setsExpanded, foundSets],
  );
  const total =
    foundApp.length +
    foundAvatars.length +
    foundSets.length +
    foundProjects.length +
    foundAssets.length +
    foundWorlds.length;
  const { count: drawnAvatars } = useProgressiveCount(`search-avatars:${query}`, foundAvatars.length);
  const { count: drawnSets } = useProgressiveCount(`search-sets:${query}:${setsExpanded ? "all" : "short"}`, shownSets.length);
  const { count: drawnAssets } = useProgressiveCount(`search-assets:${query}`, foundAssets.length);
  const { count: drawnWorlds } = useProgressiveCount(`search-worlds:${query}`, foundWorlds.length);
  const avatarGroups = useMemo(() => chunked(foundAvatars), [foundAvatars]);
  const setGroups = useMemo(() => chunked(shownSets), [shownSets]);
  const assetGroups = useMemo(() => chunked(foundAssets), [foundAssets]);
  const worldGroups = useMemo(() => chunked(foundWorlds), [foundWorlds]);
  const retryOne = useCallback((boothId: string) => retryProbe([boothId]), [retryProbe]);

  const kinds = [
    { label: "アバター", load: avatars, count: avatars.status === "ok" ? avatars.value.length : 0 },
    { label: "アセット", load: assets, count: assets.status === "ok" ? assets.value.total : 0 },
    { label: "ワールド", load: worlds, count: worlds.status === "ok" ? worlds.value.total : 0 },
  ];
  const ready = kinds.filter((kind) => kind.load.status === "ok");
  const loading = kinds.filter((kind) => kind.load.status === "loading");
  const failed = kinds.flatMap((kind) => (kind.load.status === "error" ? [{ label: kind.label, message: kind.load.message }] : []));

  const extraScopes: string[] = [];
  if (assetSets && assetSets.sets.length > 0) extraScopes.push(`マイセット ${assetSets.sets.length} 件`);
  if (projects && projects.projects.length > 0) extraScopes.push(`Unity プロジェクト ${projects.projects.length} 件`);

  return (
    <section>
      <div className="page-head">
        <div>
          <h1>検索</h1>
        </div>
      </div>
      {!sidebarSearchVisible && (
        <input
          className="search search-page-input"
          type="search"
          aria-label="ライブラリ・設定を検索"
          placeholder="名前・マイセット・ショップ名・説明・設定項目で検索"
          value={query}
          autoFocus
          onChange={(event) => setSearchQuery(event.target.value)}
        />
      )}
      {failed.length > 0 && (
        <div className="panel search-load-error" role="alert">
          <p className="note-strong">
            {ready.length === 0 && loading.length === 0
              ? "ライブラリを読み込めませんでした。アバターと商品を検索するには、もう一度読み込んでください。画面と設定の項目は検索できます。"
              : `${failed.map((kind) => kind.label).join("・")}を読み込めませんでした。読み込めた種類は検索できます。`}
          </p>
          <ul className="meta">
            {failed.map((kind) => <li key={kind.label}>{kind.label}：{kind.message}</li>)}
          </ul>
          <button className="button secondary" type="button" onClick={() => setAttempt((value) => value + 1)}>
            もう一度読み込む
          </button>
        </div>
      )}
      {!hasQuery ? (
        ready.length === 0 ? (
          loading.length > 0 && <p className="meta" role="status">読み込み中…</p>
        ) : (
          <p className="meta">
            {ready.map((kind) => `${kind.label} ${kind.count} 件`).join("、")}から探せます。
            {loading.length > 0 && `${loading.map((kind) => kind.label).join("・")}は読み込み中です。`}
            {extraScopes.length > 0
              ? `${extraScopes.join("・")}や画面・設定の項目も探せます。`
              : "画面や設定の項目も探せます。"}
          </p>
        )
      ) : total === 0 ? (
        // すべての種類が読めなかったときは、上の帯が理由と再読み込みを出す。
        (ready.length > 0 || loading.length > 0) && <div className="empty">
          {loading.length > 0
            ? `いま読み込めている範囲には一致するものがありません。${loading.map((kind) => kind.label).join("・")}は読み込み中です。`
            : "一致するものがありません。"}
        </div>
      ) : (
        <>
          <p className="meta" role="status">
            {total} 件見つかりました
            {loading.length > 0 && `（${loading.map((kind) => kind.label).join("・")}は読み込み中）`}
          </p>
          {foundApp.length > 0 && (
            <div className="search-group">
              <h2>画面と設定 <span className="label-detail">{foundApp.length}</span></h2>
              <ul className="app-search-list">
                {shownApp.map((entry) => (
                  <li key={entry.key}>
                    <AppEntryLink entry={entry} context={appContext} />
                  </li>
                ))}
              </ul>
              {!appExpanded && foundApp.length > shownApp.length && (
                <button className="button secondary app-search-more" type="button" onClick={() => setExpandedQuery(query)}>
                  さらに表示 <span className="label-detail">残り {foundApp.length - shownApp.length} 件</span>
                </button>
              )}
            </div>
          )}
          {foundAvatars.length > 0 && (
            <div className="search-group">
              <h2>アバター <span className="label-detail">{foundAvatars.length}</span></h2>
              <div className="cards">
                {avatarGroups.slice(0, chunksFor(drawnAvatars)).map((items, index) => (
                  <AvatarSearchChunk key={index} items={items} />
                ))}
              </div>
            </div>
          )}
          {foundSets.length > 0 && (
            <div className="search-group">
              <h2>マイセット <span className="label-detail">{foundSets.length}</span></h2>
              <ul className="search-set-list">
                {setGroups.slice(0, chunksFor(drawnSets)).map((items, index) => (
                  <AssetSetSearchChunk
                    key={index}
                    items={items}
                    editingSetId={assetSets?.editing?.setId ?? null}
                    onStartEditing={assetSets ? handleStartSetEditing : undefined}
                  />
                ))}
              </ul>
              {!setsExpanded && foundSets.length > shownSets.length && (
                <button className="button secondary app-search-more" type="button" onClick={() => setExpandedSetsQuery(query)}>
                  マイセットをさらに表示 <span className="label-detail">残り {foundSets.length - shownSets.length} 件</span>
                </button>
              )}
            </div>
          )}
          {foundProjects.length > 0 && (
            <div className="search-group">
              <h2>プロジェクト <span className="label-detail">{foundProjects.length}</span></h2>
              <ul className="search-project-list">
                {foundProjects.map((project) => (
                  <li key={project.id}>
                    <a
                      className="search-project-link"
                      href={projectDetailHref(project.id)}
                      {...contextMenuProps(
                        contextMenu,
                        () => [
                          {
                            id: "project-open-detail",
                            label: "詳細を開く",
                            onSelect: () => {
                              window.location.hash = projectDetailHref(project.id);
                            },
                          },
                          canOpenProject(project)
                            ? {
                                id: "project-open-unity",
                                label: "Unityで開く",
                                onSelect: () => void openUnityProject(project),
                              }
                            : null,
                          project.state !== "missing"
                            ? {
                                id: "project-reveal",
                                label: "フォルダを表示",
                                onSelect: () => {
                                  void revealInFolder(project.path).catch((err: unknown) =>
                                    fail(`フォルダを開けませんでした: ${errorText(err)}`),
                                  );
                                },
                              }
                            : null,
                          { kind: "separator", id: "project-sep-copy" },
                          {
                            id: "project-copy-path",
                            label: "パスをコピー",
                            onSelect: () => copyWithFeedback(project.path, "パスをコピーしました", notify, fail),
                          },
                        ],
                        { label: `${project.name}の操作` },
                      )}
                    >
                      <span className="search-project-head">
                        <strong>{project.name}</strong>
                        <span className="badge">{PROJECT_KIND_LABEL[project.kind]}</span>
                        {project.running === "open" && <span className="badge recommend">開いています</span>}
                      </span>
                      <span className="meta">
                        {project.avatars.length > 0
                          ? `${project.avatars.map((avatar) => avatar.name).join("・")} ・ `
                          : ""}
                        {project.path}
                      </span>
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {foundAssets.length > 0 && (
            <div className="search-group">
              <h2>アセット <span className="label-detail">{foundAssets.length}</span></h2>
              <div className="stack">
                {assetGroups.slice(0, chunksFor(drawnAssets)).map((items, index) => (
                  <ProductSearchChunk
                    key={index}
                    items={items}
                    genreKind="asset"
                    probed={probedMap}
                    selectable={previewOpen}
                    selectedId={selectedId}
                    onSelect={setSelectedId}
                    onPreviewItem={handlePreviewItem}
                    statusFor={statusFor}
                    onRetry={retryOne}
                  />
                ))}
              </div>
            </div>
          )}
          {foundWorlds.length > 0 && (
            <div className="search-group">
              <h2>ワールド <span className="label-detail">{foundWorlds.length}</span></h2>
              <div className="stack">
                {worldGroups.slice(0, chunksFor(drawnWorlds)).map((items, index) => (
                  <ProductSearchChunk
                    key={index}
                    items={items}
                    genreKind="world"
                    probed={probedMap}
                    selectable={previewOpen}
                    selectedId={selectedId}
                    onSelect={setSelectedId}
                    onPreviewItem={handlePreviewItem}
                    statusFor={statusFor}
                    onRetry={retryOne}
                  />
                ))}
              </div>
            </div>
          )}
        </>
      )}
      {hasQuery && fullTextFailed && ready.length > 0 && (
        <p className="meta">説明の全文を検索できなかったため、説明は先頭の 500 字だけで探しています。</p>
      )}
    </section>
  );
}

function AppEntryLink({ entry, context }: { entry: AppSearchEntry; context: AppSearchContext }) {
  const note = appEntryNote(entry, context);
  const { target, fallback } = appEntryTargets(entry, context);
  return (
    <a
      className="app-search-link"
      href={entry.href}
      onClick={(event) => {
        event.preventDefault();
        if (entry.panelTab) {
          window.dispatchEvent(new CustomEvent<RightPanelOpenDetail>(RIGHT_PANEL_OPEN_EVENT, { detail: { kind: entry.panelTab } }));
          return;
        }
        jumpToAppLocation(entry.href, target, fallback);
      }}
    >
      <span className="app-search-title">{entry.title}</span>
      <span className="app-search-path">{entry.path.join(" › ")}</span>
      {note && <span className="app-search-note">{note}</span>}
    </a>
  );
}
