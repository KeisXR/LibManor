import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, chooseProjectThumbnail, onUnityIndexChanged, onAvatarPortraitChanged, openBoothLink } from "../api";
import { useShell } from "../App";
import { useAssetSets } from "../assetSets";
import { copyWithFeedback } from "../clipboard";
import type { AvatarPortrait, AvatarSetDraft, SavedAvatar } from "../assetSetTypes";
import { mediaSrc } from "../media";
import {
  AVATAR_PAGE_SIZE,
  AVATAR_PORTRAIT_POLL_INTERVAL_MS,
  AVATAR_PORTRAIT_POLL_LIMIT,
  AVATAR_PRODUCT_PAGE_SIZE,
  annotateSavedAvatars,
  applyPortraitUpdates,
  chunkPortraitIds,
  collectVisiblePortraitIds,
  describeRecaptureState,
  filterDraftItems,
  filterSavedAvatars,
  rememberSavedAvatars,
  resolveAvatarPortrait,
  splitDraftItems,
  type DraftItemRow,
} from "../projectAvatars";
import { GENRE_LABEL } from "../types";
import type { AvatarCard, ProjectContents, UnityProject } from "../types";
import { errorText } from "../ui";
import { hasUnityBridgePackage, projectDetailHref, projectProductHref } from "../unityProjects";
import { toolRelation } from "./AvatarSetReview";
import { contextMenuProps, useContextMenu, type ContextMenuEntry } from "./ContextMenu";

import "../projectAvatars.css";

interface ProductMeta {
  title: string;
  thumbnailPath: string | null;
  thumbnailUrl: string | null;
  href: string | null;
  extraSearch: string;
}

export interface ProjectAvatarsProps {
  project: UnityProject;
  contents: ProjectContents | null;
  avatarsById: ReadonlyMap<string, AvatarCard>;
  selectedKey: string | null;
  onSelect: (key: string) => void;
  onRescanProject?: () => void;
  /** テスト用差し替え口（未指定時は実 API を使う）。 */
  chooseThumbnail?: () => Promise<string | null>;
  onPortraitChanged?: typeof onAvatarPortraitChanged;
  pollIntervalMs?: number;
}

function AvatarPlaceholderIcon() {
  return (
    <span className="pa-thumb-placeholder" aria-hidden="true">
      <svg viewBox="0 0 24 24">
        <circle cx="12" cy="8.5" r="3.5" />
        <path d="M5.5 19.5c.8-3.3 3.4-5 6.5-5s5.7 1.7 6.5 5" />
      </svg>
    </span>
  );
}

function ToolIcon() {
  return (
    <span className="pa-tool-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24">
        <path d="M21 6.8a6 6 0 0 1-7.8 7.9l-6.8 6.2a2.4 2.4 0 0 1-3.4-3.4l6.3-6.8a6 6 0 0 1 7.8-7.8l-4.2 4.2 3.9 3.9z" />
      </svg>
    </span>
  );
}

function UnmatchedDetails({ draft, onRescan }: { draft: AvatarSetDraft; onRescan?: () => void }) {
  if (draft.items.length > 0 && !draft.unmatched && !draft.warnings.length) return null;
  const kinds = draft.unmatchedByKind;
  const describe = (rows: Array<[keyof NonNullable<typeof kinds>, string]>) =>
    rows.filter(([key]) => kinds?.[key]).map(([key, label]) => `${label} ${kinds?.[key]}件`).join("、");
  const assets = describe([
    ["prefab", "Prefab"],
    ["mesh", "メッシュ"],
    ["material", "マテリアル"],
    ["texture", "テクスチャ"],
  ]);
  const animation = describe([
    ["clip", "アニメーションクリップ"],
    ["controller", "コントローラー"],
  ]);
  return (
    <details className="pa-unmatched" open={!draft.items.length}>
      <summary>商品が見つからないとき</summary>
      {draft.warnings.map((warning, index) => (
        <p key={index} className="warn-text">{warning}</p>
      ))}
      {draft.unmatched > 0 && (
        <>
          <p>所持商品と照合できなかった素材を、重複を除いて表示しています。</p>
          {assets && <p>モデル・素材：{assets}</p>}
          {animation && <p>動き・表情：{animation}</p>}
          {!assets && !animation && <p>未照合の素材：{draft.unmatched}件</p>}
          {animation && <p className="meta">1つのギミックや表情ツールから、多数のアニメーションが作られることがあります。</p>}
        </>
      )}
      <p className="meta">
        ライブラリのインデックスが未作成・古い場合は、プロジェクトを再スキャンすると一致する商品が増えることがあります。
      </p>
      {onRescan && (
        <div className="pa-unmatched-actions">
          <button type="button" className="button secondary" onClick={onRescan}>
            プロジェクトを再スキャン
          </button>
        </div>
      )}
    </details>
  );
}

function DraftProductList({
  rows,
  metaById,
  limit,
  onShowMore,
}: {
  rows: readonly DraftItemRow[];
  metaById: ReadonlyMap<string, ProductMeta>;
  limit: number;
  onShowMore: () => void;
}) {
  const { notify, fail } = useShell();
  const contextMenu = useContextMenu();
  const shown = rows.slice(0, limit);
  return (
    <>
      <ul className="pa-product-list">
        {shown.map((row) => {
          const meta = metaById.get(row.boothId);
          const src = meta ? mediaSrc(meta.thumbnailPath, meta.thumbnailUrl) : null;
          const href = meta?.href ?? `#/assets/item/${encodeURIComponent(row.boothId)}`;
          const buildMenuEntries = (): ContextMenuEntry[] => [
            {
              label: "詳細を開く",
              restoreFocus: false,
              onSelect: () => {
                window.location.hash = href;
              },
            },
            Boolean(row.boothId) && {
              label: "BOOTH ページを開く",
              restoreFocus: false,
              onSelect: () => {
                void openBoothLink(`https://booth.pm/ja/items/${row.boothId}`).catch((err: unknown) => fail(errorText(err)));
              },
            },
            { kind: "separator" },
            {
              label: "商品名をコピー",
              onSelect: () => copyWithFeedback(row.title, "商品名をコピーしました", notify, fail),
            },
            Boolean(row.boothId) && {
              label: "商品ID をコピー",
              onSelect: () => copyWithFeedback(row.boothId, "商品IDをコピーしました", notify, fail),
            },
          ];
          return (
            <li
              key={row.boothId}
              className="pa-product-row"
              {...contextMenuProps(contextMenu, buildMenuEntries, { label: `${row.title} の操作` })}
            >
              {src ? (
                <img className="pa-product-thumb" src={src} alt="" loading="lazy" />
              ) : (
                <span className="pa-product-thumb" aria-hidden="true" />
              )}
              <div className="pa-product-info">
                <div className="pa-product-title">
                  <a href={href}>{row.title}</a>
                </div>
                <div className="pa-product-meta">
                  {row.reason && <span className="meta">{row.reason}</span>}
                  {(row.files.length > 0 || row.fileHint || row.evidence.length > 0) && (
                    <details className="pa-evidence">
                      <summary>{row.evidence.length ? <>見つけた場所 <span className="label-detail">{row.evidence.length} 件</span></> : "ファイル情報"}</summary>
                      {(row.files.length > 0 || row.fileHint) && (
                        <div className="pa-product-files">
                          {row.files.map((file) => <span className="badge" key={file}>{file}</span>)}
                          {row.fileHint && <span className="meta">{row.fileHint}</span>}
                        </div>
                      )}
                      {row.evidence.length > 0 && (
                        <ul>
                          {row.evidence.map((entry, idx) => <li key={idx}>{entry}</li>)}
                        </ul>
                      )}
                    </details>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
      {rows.length > limit && (
        <div className="pa-more-row">
          <button type="button" className="button secondary" onClick={onShowMore}>
            さらに表示 <span className="label-detail">残り {rows.length - limit} 点</span>
          </button>
        </div>
      )}
    </>
  );
}

/**
 * プロジェクト詳細の「改変アバター」一覧と個体詳細。
 * Unity 拡張なしでも一覧・手動画像・使用商品/使用ツールの閲覧・マイセット作成まで完結する。
 */
export function ProjectAvatars({
  project,
  contents,
  avatarsById,
  selectedKey,
  onSelect,
  onRescanProject,
  chooseThumbnail,
  onPortraitChanged,
  pollIntervalMs = AVATAR_PORTRAIT_POLL_INTERVAL_MS,
}: ProjectAvatarsProps) {
  const { notify, fail } = useShell();
  const contextMenu = useContextMenu();
  const assetSets = useAssetSets();
  const projectId = project.id;
  const bridgeReady = hasUnityBridgePackage(project) && !project.bridgeNeedsRepair;

  const [avatars, setAvatars] = useState<SavedAvatar[] | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [listReloadTick, setListReloadTick] = useState(0);

  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<"all" | "scene" | "prefab">("all");
  const [showInactive, setShowInactive] = useState(true);
  const [avatarLimit, setAvatarLimit] = useState(AVATAR_PAGE_SIZE);

  const [draftsByKey, setDraftsByKey] = useState<Record<string, AvatarSetDraft>>({});
  const [inspectLoading, setInspectLoading] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [inspectReloadTick, setInspectReloadTick] = useState(0);

  const [detailTab, setDetailTab] = useState<"confirmed" | "candidates" | "tools">("confirmed");
  const [productQuery, setProductQuery] = useState("");
  const [productLimit, setProductLimit] = useState(AVATAR_PRODUCT_PAGE_SIZE);

  const [portraitVersions, setPortraitVersions] = useState<Record<string, number>>({});
  const [portraitBusyId, setPortraitBusyId] = useState<string | null>(null);
  const [recaptureQueuedId, setRecaptureQueuedId] = useState<string | null>(null);
  const [preparingKey, setPreparingKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [extraItemMeta, setExtraItemMeta] = useState<Record<string, ProductMeta>>({});

  // 競合防止用の世代カウンタ・現在値参照
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;
  const listGenRef = useRef(0);
  const inspectGenRef = useRef(0);
  const portraitMutationRef = useRef(0);
  const lastPortraitChange = useRef(new Map<string, number>());
  const pollInFlightRef = useRef(false);
  const detailRef = useRef<HTMLDivElement>(null);
  const previousKey = useRef<string | null>(null);
  const returnCardRef = useRef<HTMLButtonElement>(null);
  const preparingRef = useRef(false);
  const portraitBusyRef = useRef<string | null>(null);
  const avatarsRef = useRef<SavedAvatar[] | null>(avatars);
  avatarsRef.current = avatars;
  const selectedKeyRef = useRef<string | null>(selectedKey);
  selectedKeyRef.current = selectedKey;
  const draftsRef = useRef(draftsByKey);
  draftsRef.current = draftsByKey;

  // プロジェクト切り替え時に状態を初期化
  useEffect(() => {
    listGenRef.current += 1;
    inspectGenRef.current += 1;
    portraitMutationRef.current += 1;
    lastPortraitChange.current.clear();
    pollInFlightRef.current = false;
    preparingRef.current = false;
    portraitBusyRef.current = null;
    setAvatars(null);
    setWarnings([]);
    setLoadingList(true);
    setListError(null);
    setQuery("");
    setKindFilter("all");
    setShowInactive(true);
    setAvatarLimit(AVATAR_PAGE_SIZE);
    setDraftsByKey({});
    setInspectLoading(false);
    setInspectError(null);
    setDetailTab("confirmed");
    setProductQuery("");
    setProductLimit(AVATAR_PRODUCT_PAGE_SIZE);
    setPortraitVersions({});
    setPortraitBusyId(null);
    setRecaptureQueuedId(null);
    setPreparingKey(null);
    setActionError(null);
    setExtraItemMeta({});
  }, [projectId]);

  // 保存済みアバター一覧の読み込み（StrictMode の破棄パスで二重呼び出ししない）
  useEffect(() => {
    let live = true;
    const gen = ++listGenRef.current;
    setLoadingList(true);
    setListError(null);

    void Promise.resolve().then(async () => {
      if (!live) return;
      const listFn = api.listSavedAvatars;
      if (typeof listFn !== "function") {
        if (live && listGenRef.current === gen) {
          setAvatars([]);
          setWarnings([]);
          setLoadingList(false);
        }
        return;
      }
      const promise = listFn(projectId);
      rememberSavedAvatars(projectId, listFn, promise);
      try {
        const result = await promise;
        if (!live || listGenRef.current !== gen || projectIdRef.current !== projectId) return;
        const rows = result.avatars ?? [];
        setAvatars(rows);
        setWarnings(result.warnings ?? []);
        setListError(null);
      } catch (err) {
        if (!live || listGenRef.current !== gen || projectIdRef.current !== projectId) return;
        setListError(errorText(err));
      } finally {
        if (live && listGenRef.current === gen && projectIdRef.current === projectId) {
          setLoadingList(false);
        }
      }
    });

    return () => {
      live = false;
    };
  }, [projectId, listReloadTick]);

  // ライブラリ索引が変わったら、確認済みの個体キャッシュを無効化する
  useEffect(() => {
    const stop = onUnityIndexChanged(() => {
      setDraftsByKey({});
      if (selectedKeyRef.current) {
        setInspectReloadTick((tick) => tick + 1);
      }
    });
    return stop;
  }, []);

  const annotated = useMemo(() => annotateSavedAvatars(avatars ?? []), [avatars]);
  const sceneCount = useMemo(() => annotated.filter((entry) => entry.avatar.kind === "scene").length, [annotated]);
  const prefabCount = annotated.length - sceneCount;
  const inactiveCount = useMemo(() => annotated.filter((entry) => !entry.avatar.active).length, [annotated]);

  const filtered = useMemo(
    () => filterSavedAvatars(annotated, { query, kind: kindFilter, showInactive }),
    [annotated, query, kindFilter, showInactive],
  );
  const visibleEntries = useMemo(() => filtered.slice(0, avatarLimit), [filtered, avatarLimit]);
  const visibleAvatarsRef = useRef<SavedAvatar[]>([]);
  visibleAvatarsRef.current = visibleEntries.map((entry) => entry.avatar);

  const selectedEntry = useMemo(
    () => (selectedKey ? annotated.find((entry) => entry.avatar.key === selectedKey) ?? null : null),
    [annotated, selectedKey],
  );
  const selectedAvatar = selectedEntry?.avatar ?? null;

  // App が URL ごとに本文の位置を復元する。ここではフォーカスだけを戻す。
  useLayoutEffect(() => {
    if (selectedKey) {
      previousKey.current = selectedKey;
      detailRef.current?.focus({ preventScroll: true });
    } else if (previousKey.current) {
      returnCardRef.current?.focus({ preventScroll: true });
      previousKey.current = null;
    }
  }, [selectedKey, selectedAvatar?.key]);

  useEffect(() => {
    setActionError(null);
    setProductQuery("");
    setProductLimit(AVATAR_PRODUCT_PAGE_SIZE);
    setInspectReloadTick(0);
    const cached = selectedKey ? draftsRef.current[selectedKey] : null;
    const split = cached && splitDraftItems(cached);
    setDetailTab(split && !split.confirmed.length && split.candidates.length ? "candidates" : "confirmed");
  }, [selectedKey]);

  // 状態更新 API（スキャンし直さず avatarPortraits で差分反映。1024 件上限を守る）
  const syncPortraits = useCallback(
    async (changedId?: string | null) => {
      const fetchPortraits = api.avatarPortraits;
      const current = avatarsRef.current;
      if (typeof fetchPortraits !== "function" || !current || current.length === 0) return;
      if (!changedId && pollInFlightRef.current) return;
      // An upload can complete while an older poll is still in flight.
      // Invalidate that poll, but let different avatars update independently.
      if (changedId) lastPortraitChange.current.set(changedId, ++portraitMutationRef.current);

      const selected = selectedKeyRef.current
        ? current.find((a) => a.key === selectedKeyRef.current) ?? null
        : null;
      const chunks =
        changedId ? [[changedId]] : changedId === undefined
          ? chunkPortraitIds(
              collectVisiblePortraitIds(visibleAvatarsRef.current, selected, AVATAR_PORTRAIT_POLL_LIMIT),
              AVATAR_PORTRAIT_POLL_LIMIT,
            )
          : chunkPortraitIds(
              current.map((a) => a.portraitId),
              AVATAR_PORTRAIT_POLL_LIMIT,
            );
      if (!chunks.length) return;

      const startProjectId = projectIdRef.current;
      const startListGen = listGenRef.current;
      const startMutation = portraitMutationRef.current;
      if (!changedId) pollInFlightRef.current = true;
      try {
        const merged: AvatarPortrait[] = [];
        for (const ids of chunks) {
          const batch = await fetchPortraits(startProjectId, ids);
          if (
            projectIdRef.current !== startProjectId ||
            listGenRef.current !== startListGen ||
            (!changedId && portraitMutationRef.current !== startMutation) ||
            (changedId && lastPortraitChange.current.get(changedId) !== startMutation)
          ) {
            return;
          }
          if (Array.isArray(batch)) merged.push(...batch);
        }
        if (!merged.length) return;
        const latest = avatarsRef.current;
        if (!latest) return;
        const applied = applyPortraitUpdates(latest, merged);
        if (applied.avatars !== latest) {
          setAvatars((prev) => (prev ? applyPortraitUpdates(prev, merged).avatars : prev));
        }
        const idsToBump = new Set(applied.changedPortraitIds);
        if (changedId) idsToBump.add(changedId);
        if (idsToBump.size > 0) {
          setPortraitVersions((prev) => {
            const next = { ...prev };
            for (const id of idsToBump) next[id] = (next[id] ?? 0) + 1;
            return next;
          });
          setRecaptureQueuedId((prev) => (prev && idsToBump.has(prev) ? null : prev));
        }
      } catch {
        // 一時的な取得失敗は次の定期更新で再試行する。
      } finally {
        if (!changedId) pollInFlightRef.current = false;
      }
    },
    [],
  );

  // onAvatarPortraitChanged 購読（StrictMode の unmount 後解決でも確実に解除する）
  useEffect(() => {
    const subscribe = onPortraitChanged ?? onAvatarPortraitChanged;
    if (!subscribe) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void Promise.resolve(
      subscribe((changedProjectId, changedId) => {
        if (!cancelled && changedProjectId === projectId) {
          void syncPortraits(changedId);
        }
      }),
    ).then(
      (stop) => {
        if (cancelled) stop();
        else unlisten = stop;
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [projectId, onPortraitChanged, syncPortraits]);

  // 表示中のみ低頻度で portraitOnline / 自動撮影状態を更新する
  const hasPortraitIds = useMemo(() => Boolean(avatars?.some((a) => Boolean(a.portraitId))), [avatars]);
  useEffect(() => {
    if (!bridgeReady || !hasPortraitIds || pollIntervalMs <= 0) return;
    const isVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden";
    const tick = () => {
      if (isVisible()) void syncPortraits();
    };
    const timer = window.setInterval(tick, pollIntervalMs);
    const onVisibility = () => {
      if (isVisible()) void syncPortraits();
    };
    const onFocus = () => {
      if (isVisible()) void syncPortraits();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onFocus);
    };
  }, [bridgeReady, hasPortraitIds, pollIntervalMs, syncPortraits]);

  // 選択中の個体を読み取り専用で調査する（競合時は古い応答を破棄）
  useEffect(() => {
    if (!selectedKey || !selectedAvatar) {
      setInspectLoading(false);
      setInspectError(null);
      return;
    }
    const cached = draftsRef.current[selectedKey];
    if (cached && inspectReloadTick === 0) {
      setInspectLoading(false);
      setInspectError(null);
      return;
    }

    let live = true;
    const gen = ++inspectGenRef.current;
    setInspectLoading(true);
    setInspectError(null);

    void Promise.resolve().then(async () => {
      if (!live) return;
      const inspectFn = api.inspectSavedAvatar;
      if (typeof inspectFn !== "function") {
        if (live && inspectGenRef.current === gen) {
          setInspectLoading(false);
          setInspectError("使用商品の詳細を読み込めませんでした。「マイセットに保存」から確認画面を開けます。");
        }
        return;
      }
      try {
        const draft = await inspectFn(projectId, selectedKey);
        if (!live || inspectGenRef.current !== gen || projectIdRef.current !== projectId) return;
        setDraftsByKey((prev) => ({ ...prev, [selectedKey]: draft }));
        setInspectError(null);
        const split = splitDraftItems(draft);
        if (split.confirmed.length === 0 && split.candidates.length > 0) {
          setDetailTab("candidates");
        } else {
          setDetailTab("confirmed");
        }
      } catch (err) {
        if (!live || inspectGenRef.current !== gen || projectIdRef.current !== projectId) return;
        setInspectError(errorText(err));
      } finally {
        if (live && inspectGenRef.current === gen && projectIdRef.current === projectId) {
          setInspectLoading(false);
        }
      }
    });

    return () => {
      live = false;
    };
  }, [projectId, selectedKey, selectedAvatar?.key, inspectReloadTick]);

  const currentDraft = selectedKey ? draftsByKey[selectedKey] ?? null : null;

  // プロジェクト照合済み商品 + マイセット側キャッシュから商品メタ情報を集める
  const productMetaById = useMemo(() => {
    const map = new Map<string, ProductMeta>();
    for (const [boothId, meta] of Object.entries(extraItemMeta)) {
      map.set(boothId, meta);
    }
    const setItems = assetSets?.items;
    if (setItems) {
      for (const [boothId, item] of Object.entries(setItems)) {
        const genreText = item.genre ? (GENRE_LABEL[item.genre] ?? item.genre) : "";
        map.set(boothId, {
          title: item.title,
          thumbnailPath: item.thumbnailPath,
          thumbnailUrl: item.thumbnailUrl,
          href: `#/${item.category === "world" ? "worlds" : "assets"}/item/${encodeURIComponent(boothId)}`,
          extraSearch: [item.shop, genreText].filter(Boolean).join(" "),
        });
      }
    }
    for (const product of contents?.products ?? []) {
      const existing = map.get(product.boothId);
      map.set(product.boothId, {
        title: product.title,
        thumbnailPath: product.thumbnailPath ?? existing?.thumbnailPath ?? null,
        thumbnailUrl: product.thumbnailUrl ?? existing?.thumbnailUrl ?? null,
        href: projectProductHref(product) ?? existing?.href ?? null,
        extraSearch: existing?.extraSearch ?? "",
      });
    }
    return map;
  }, [contents, assetSets?.items, extraItemMeta]);

  // サムネイルが無い調査済み商品があれば静かに補完する
  useEffect(() => {
    if (!currentDraft) return;
    const missing = currentDraft.items
      .map((item) => item.boothId)
      .filter((boothId) => !productMetaById.has(boothId));
    const fetchItems = api.assetSetItems;
    if (!missing.length || typeof fetchItems !== "function") return;
    let live = true;
    void fetchItems([...new Set(missing)]).then(
      (rows) => {
        if (!live || !Array.isArray(rows) || !rows.length) return;
        setExtraItemMeta((prev) => {
          const next = { ...prev };
          for (const row of rows) {
            const genreText = row.genre ? (GENRE_LABEL[row.genre] ?? row.genre) : "";
            next[row.boothId] = {
              title: row.title,
              thumbnailPath: row.thumbnailPath,
              thumbnailUrl: row.thumbnailUrl,
              href: `#/assets/item/${encodeURIComponent(row.boothId)}`,
              extraSearch: [row.shop ?? "", genreText].filter(Boolean).join(" "),
            };
          }
          return next;
        });
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [currentDraft, productMetaById]);

  const handleReloadList = () => {
    setDraftsByKey({});
    setInspectReloadTick(0);
    setActionError(null);
    setListReloadTick((tick) => tick + 1);
  };

  const handleSetManualPortrait = async (avatar: SavedAvatar, clear: boolean) => {
    const portraitId = avatar.portraitId;
    const setPortraitFn = api.setAvatarPortrait;
    if (!portraitId || typeof setPortraitFn !== "function" || portraitBusyRef.current) return;

    const startProjectId = projectIdRef.current;
    setActionError(null);
    portraitBusyRef.current = portraitId;
    setPortraitBusyId(portraitId);
    try {
      let sourcePath: string | null = null;
      if (!clear) {
        const pick = chooseThumbnail ?? chooseProjectThumbnail;
        sourcePath = await pick();
        if (!sourcePath) return;
      }
      if (projectIdRef.current !== startProjectId) return;
      const updated = await setPortraitFn(startProjectId, portraitId, sourcePath);
      if (projectIdRef.current !== startProjectId) return;
      lastPortraitChange.current.set(portraitId, ++portraitMutationRef.current);
      setAvatars((prev) => (prev ? applyPortraitUpdates(prev, [updated]).avatars : prev));
      setPortraitVersions((prev) => ({ ...prev, [portraitId]: (prev[portraitId] ?? 0) + 1 }));
      setRecaptureQueuedId((prev) => (prev === portraitId ? null : prev));
      notify(clear ? `「${avatar.name}」の手動画像を解除しました` : `「${avatar.name}」の画像を設定しました`);
    } catch (err) {
      if (projectIdRef.current !== startProjectId) return;
      const message = errorText(err);
      setActionError(message);
      fail(message);
    } finally {
      if (projectIdRef.current === startProjectId) {
        portraitBusyRef.current = null;
        setPortraitBusyId(null);
      }
    }
  };

  const handleRequestRecapture = async (avatar: SavedAvatar) => {
    const portraitId = avatar.portraitId;
    const requestFn = api.requestAvatarPortrait;
    if (!portraitId || typeof requestFn !== "function" || portraitBusyRef.current) return;
    if (avatar.portraitManual || !avatar.portraitOnline || avatar.kind !== "scene" || !bridgeReady) return;

    const startProjectId = projectIdRef.current;
    const before = lastPortraitChange.current.get(portraitId);
    setActionError(null);
    portraitBusyRef.current = portraitId;
    setPortraitBusyId(portraitId);
    try {
      await requestFn(startProjectId, portraitId);
      if (projectIdRef.current !== startProjectId || lastPortraitChange.current.get(portraitId) !== before) return;
      setRecaptureQueuedId(portraitId);
      notify(`「${avatar.name}」の再撮影を予約しました。Unity 側で撮影が終わると反映されます`);
    } catch (err) {
      if (projectIdRef.current !== startProjectId) return;
      const message = errorText(err);
      setActionError(message);
      fail(message);
    } finally {
      if (projectIdRef.current === startProjectId) {
        portraitBusyRef.current = null;
        setPortraitBusyId(null);
      }
    }
  };

  const handleSaveAsSet = async (avatar: SavedAvatar) => {
    if (preparingRef.current) return;
    preparingRef.current = true;
    setPreparingKey(avatar.key);
    setActionError(null);
    try {
      await api.prepareSavedAvatarSet(project.id, avatar.key);
    } catch (err) {
      const message = errorText(err);
      setActionError(message);
      fail(message);
    } finally {
      preparingRef.current = false;
      setPreparingKey(null);
    }
  };

  const draftSplit = useMemo(() => (currentDraft ? splitDraftItems(currentDraft) : null), [currentDraft]);
  const extraSearchMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const [id, meta] of productMetaById.entries()) {
      if (meta.extraSearch) map.set(id, meta.extraSearch);
    }
    return map;
  }, [productMetaById]);

  const filteredConfirmed = useMemo(
    () => (draftSplit ? filterDraftItems(draftSplit.confirmed, productQuery, extraSearchMap) : []),
    [draftSplit, productQuery, extraSearchMap],
  );
  const filteredCandidates = useMemo(
    () => (draftSplit ? filterDraftItems(draftSplit.candidates, productQuery, extraSearchMap) : []),
    [draftSplit, productQuery, extraSearchMap],
  );

  const selectedPortrait = selectedAvatar
    ? resolveAvatarPortrait(selectedAvatar, {
        projectAvatars: project.avatars,
        avatarsById,
        inspectedDraft: selectedKey && selectedKey in draftsByKey ? draftsByKey[selectedKey] : undefined,
        cacheVersion: selectedAvatar.portraitId ? portraitVersions[selectedAvatar.portraitId] ?? 0 : 0,
      })
    : null;

  const selectedRecapture = selectedAvatar ? describeRecaptureState(selectedAvatar, bridgeReady) : null;
  const canEditPortrait = Boolean(selectedAvatar?.portraitId && typeof api.setAvatarPortrait === "function");
  const isPortraitBusy = Boolean(selectedAvatar?.portraitId && portraitBusyId === selectedAvatar.portraitId);

  const bodyAvatarCard = currentDraft?.avatarId ? avatarsById.get(currentDraft.avatarId) ?? null : null;

  return (
    <section className="pa-section" aria-label="改変アバター">
      {!selectedKey && warnings.length > 0 && (
        <details className="pa-warnings" open={annotated.length === 0}>
          <summary className="warn-text">読み取り時の注意 <span className="label-detail">{warnings.length} 件</span></summary>
          {warnings.map((warning, index) => (
            <p key={index}>{warning}</p>
          ))}
        </details>
      )}

      {listError ? (
        <div className="pa-state" role="alert">
          <p className="error-text">{listError}</p>
          <button type="button" className="button secondary" onClick={handleReloadList}>
            もう一度読み込む
          </button>
        </div>
      ) : loadingList && avatars === null ? (
        <div className="pa-state" role="status">
          <p className="meta">シーンと Prefab から改変アバターを探しています…</p>
        </div>
      ) : selectedKey ? (
        selectedAvatar ? null : (
          <div className="pa-state" role="status">
            <span>保存内容が変わったか、アバターが見つかりません。一覧から選び直してください。</span>
          </div>
        )
      ) : annotated.length === 0 ? (
        <div className="pa-state">
          <p className="meta">保存済みのシーンや Prefab に改変アバターが見つかりませんでした。</p>
          <button type="button" className="button secondary" disabled={loadingList} onClick={handleReloadList}>
            {loadingList ? "読み込み中…" : "一覧を更新"}
          </button>
        </div>
      ) : (
        <>
          <div className="pa-toolbar">
            <input
              className="search"
              type="search"
              aria-label="改変アバターを検索"
              placeholder="アバター名・シーン名・Prefab名で検索"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setAvatarLimit(AVATAR_PAGE_SIZE);
              }}
            />
            {sceneCount > 0 && prefabCount > 0 && (
              <div className="segment-control" role="group" aria-label="保存元の種類">
                <button
                  type="button"
                  className="segment-button"
                  aria-pressed={kindFilter === "all"}
                  onClick={() => {
                    setKindFilter("all");
                    setAvatarLimit(AVATAR_PAGE_SIZE);
                  }}
                >
                  すべて <span className="label-detail">{annotated.length}</span>
                </button>
                <button
                  type="button"
                  className="segment-button"
                  aria-pressed={kindFilter === "scene"}
                  onClick={() => {
                    setKindFilter("scene");
                    setAvatarLimit(AVATAR_PAGE_SIZE);
                  }}
                >
                  シーン <span className="label-detail">{sceneCount}</span>
                </button>
                <button
                  type="button"
                  className="segment-button"
                  aria-pressed={kindFilter === "prefab"}
                  onClick={() => {
                    setKindFilter("prefab");
                    setAvatarLimit(AVATAR_PAGE_SIZE);
                  }}
                >
                  Prefab <span className="label-detail">{prefabCount}</span>
                </button>
              </div>
            )}
            {inactiveCount > 0 && (
              <label className="pa-inactive-toggle">
                <input
                  type="checkbox"
                  checked={showInactive}
                  onChange={(event) => {
                    setShowInactive(event.target.checked);
                    setAvatarLimit(AVATAR_PAGE_SIZE);
                  }}
                />
                <span>非表示を含める <span className="label-detail">{inactiveCount}</span></span>
              </label>
            )}
            <button type="button" className="button secondary" disabled={loadingList} onClick={handleReloadList}>
              {loadingList ? "読み込み中…" : "一覧を更新"}
            </button>
          </div>

          {filtered.length === 0 ? (
            <div className="pa-state">
              <p className="meta">条件に一致する改変アバターはありません。</p>
              <button
                type="button"
                className="button secondary"
                onClick={() => {
                  setQuery("");
                  setKindFilter("all");
                  setShowInactive(true);
                  setAvatarLimit(AVATAR_PAGE_SIZE);
                }}
              >
                条件をクリア
              </button>
            </div>
          ) : (
            <>
              {(["scene", "prefab"] as const).map((kind) => {
                const rows = visibleEntries.filter(({ avatar }) => avatar.kind === kind);
                if (!rows.length) return null;
                const label = kind === "scene" ? "シーン" : "Prefab";
                const count = filtered.filter(({ avatar }) => avatar.kind === kind).length;
                const gallery = rows.some(({ avatar }) => !!avatar.portraitPath);
                return (
                  <section key={kind} className="pa-group" aria-label={label}>
                    <h2>{label}<span className="tab-count">{count}</span></h2>
                    <div className={gallery ? "pa-grid" : "pa-grid is-compact"}>
                      {rows.map(({ avatar, displaySource, duplicateIndex, duplicateTotal }) => {
                        const portrait = resolveAvatarPortrait(avatar, {
                          projectAvatars: project.avatars,
                          avatarsById,
                          inspectedDraft: draftsByKey[avatar.key],
                          cacheVersion: avatar.portraitId ? portraitVersions[avatar.portraitId] ?? 0 : 0,
                        });
                        const recapture = describeRecaptureState(avatar, bridgeReady);
                        const canSetPortrait = Boolean(avatar.portraitId && typeof api.setAvatarPortrait === "function");
                        const busyPortrait = Boolean(avatar.portraitId && portraitBusyId === avatar.portraitId);
                        const buildAvatarMenu = (): ContextMenuEntry[] => [
                          {
                            label: "使用アセットを見る（詳細を開く）",
                            restoreFocus: false,
                            onSelect: () => onSelect(avatar.key),
                          },
                          {
                            label: "マイセットに保存…",
                            disabled: preparingKey !== null,
                            restoreFocus: false,
                            onSelect: () => void handleSaveAsSet(avatar),
                          },
                          { kind: "separator" },
                          canSetPortrait && {
                            label: avatar.portraitManual ? "手動画像を変更…" : "画像を設定…",
                            disabled: busyPortrait,
                            restoreFocus: false,
                            onSelect: () => void handleSetManualPortrait(avatar, false),
                          },
                          canSetPortrait && avatar.portraitManual && {
                            label: "手動画像を解除",
                            disabled: busyPortrait,
                            onSelect: () => void handleSetManualPortrait(avatar, true),
                          },
                          recapture.showButton && typeof api.requestAvatarPortrait === "function" && {
                            label: "再撮影",
                            disabled: busyPortrait || !recapture.canRecapture,
                            title: recapture.hint,
                            onSelect: () => void handleRequestRecapture(avatar),
                          },
                          {
                            label: "ソースパスをコピー",
                            onSelect: () => copyWithFeedback(avatar.source, "ソースパスをコピーしました", notify, fail),
                          },
                          {
                            label: "アバター名をコピー",
                            onSelect: () => copyWithFeedback(avatar.name, "アバター名をコピーしました", notify, fail),
                          },
                        ];
                        return (
                          <button
                            key={avatar.key}
                            type="button"
                            ref={previousKey.current === avatar.key ? returnCardRef : undefined}
                            className={`pa-card${!avatar.active ? " is-inactive" : ""}`}
                            title={`${avatar.source} · ${portrait.label}`}
                            onClick={() => onSelect(avatar.key)}
                            {...contextMenuProps(contextMenu, buildAvatarMenu, { label: `${avatar.name} の操作` })}
                          >
                            <span className={`pa-thumb${portrait.source === "booth" ? " is-booth" : ""}`} title={portrait.label}>
                              {portrait.src ? <img src={portrait.src} alt="" loading="lazy" /> : <AvatarPlaceholderIcon />}
                            </span>
                            <span className="pa-card-body">
                              <span className="pa-card-name">
                                {avatar.name}{duplicateTotal > 1 && <span className="pa-card-dup"> #{duplicateIndex}</span>}
                              </span>
                              <span className="pa-card-source">
                                {!avatar.active && <span className="badge">非表示</span>}
                                {avatar.portraitOnline && <span className="pa-badge-online">Unity で表示中</span>}
                                <span className="pa-card-source-path">{displaySource}</span>
                              </span>
                            </span>
                            {!gallery && <span className="pa-chevron" aria-hidden="true">›</span>}
                          </button>
                        );
                      })}
                    </div>
                  </section>
                );
              })}
              {filtered.length > avatarLimit && (
                <div className="pa-more-row">
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() => setAvatarLimit((prev) => prev + AVATAR_PAGE_SIZE)}
                  >
                    さらに表示 <span className="label-detail">残り {filtered.length - avatarLimit} 体</span>
                  </button>
                </div>
              )}
            </>
          )}
        </>
      )}

      {/* 選択中の個体の詳細（使用商品・候補・本体・使用ツール・画像操作・マイセット保存） */}
      {selectedAvatar && selectedPortrait && selectedRecapture && (
        <div className="pa-detail" ref={detailRef} tabIndex={-1} role="region" aria-label={`${selectedAvatar.name} の詳細`}>
          <div className="pa-detail-head">
            <div className="pa-detail-portrait-col">
              <div
                className={`pa-detail-portrait${selectedPortrait.source === "booth" ? " is-booth" : ""}`}
                title={selectedPortrait.label}
              >
                {selectedPortrait.src ? (
                  <img src={selectedPortrait.src} alt="" />
                ) : (
                  <AvatarPlaceholderIcon />
                )}
              </div>
              <div className="pa-detail-portrait-caption">
                <span>{selectedPortrait.label}</span>
                {selectedAvatar.portraitOnline && selectedAvatar.portraitId === recaptureQueuedId && (
                  <span className="meta">再撮影を予約中…</span>
                )}
              </div>
            </div>

            <div className="pa-detail-info">
              <div className="pa-detail-title-row">
                <h1>{selectedAvatar.name}</h1>
                <span className="badge">{selectedAvatar.kind === "scene" ? "シーン" : "Prefab"}</span>
                {selectedEntry && selectedEntry.duplicateTotal > 1 && (
                  <span className="badge">同名 #{selectedEntry.duplicateIndex}</span>
                )}
                {!selectedAvatar.active && <span className="badge">非表示</span>}
                {selectedAvatar.portraitOnline && (
                  <span className="badge pa-badge-online">Unity で開いています</span>
                )}
              </div>
              <p className="pa-detail-source" title={selectedAvatar.source}>
                {selectedAvatar.source}
              </p>
              {(bodyAvatarCard || !!draftSplit?.body.length) && (
                <div className="pa-body-strip">
                  <span className="meta">本体</span>
                  {bodyAvatarCard ? (
                    <a href={`#/avatar/${encodeURIComponent(bodyAvatarCard.id)}`}
                      title={draftSplit?.body.map((b) => b.title).join("・")}>
                      {bodyAvatarCard.displayName}
                    </a>
                  ) : (
                    <strong>{draftSplit?.body.map((b) => b.title).join("・")}</strong>
                  )}
                </div>
              )}
              <details className="pa-image-settings" key={selectedAvatar.key}>
                <summary>画像を変更</summary>
                <div className="pa-detail-actions">
                  {canEditPortrait && (
                    <button
                      type="button"
                      className="button secondary"
                      disabled={isPortraitBusy}
                      onClick={() => void handleSetManualPortrait(selectedAvatar, false)}
                    >
                      {selectedAvatar.portraitManual ? "手動画像を変更…" : "画像を設定…"}
                    </button>
                  )}
                  {canEditPortrait && selectedAvatar.portraitManual && (
                    <button
                      type="button"
                      className="button secondary"
                      disabled={isPortraitBusy}
                      onClick={() => void handleSetManualPortrait(selectedAvatar, true)}
                    >
                      手動画像を解除
                    </button>
                  )}
                  {selectedRecapture.showButton && typeof api.requestAvatarPortrait === "function" && (
                    <button
                      type="button"
                      className="button secondary"
                      disabled={isPortraitBusy || !selectedRecapture.canRecapture}
                      title={selectedRecapture.hint}
                      onClick={() => void handleRequestRecapture(selectedAvatar)}
                    >
                      再撮影
                    </button>
                  )}
                </div>

                <p className="pa-portrait-hint">{selectedRecapture.hint}</p>
                {!bridgeReady && selectedAvatar.kind === "scene" && (
                  <a href={projectDetailHref(projectId, "manage")}>Unity 拡張を管理</a>
                )}
              </details>
            </div>

            <div className="pa-detail-primary-col">
              <button
                type="button"
                className="button primary"
                disabled={preparingKey !== null}
                onClick={() => void handleSaveAsSet(selectedAvatar)}
              >
                {preparingKey === selectedAvatar.key ? "準備しています…" : "マイセットに保存"}
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={inspectLoading}
                onClick={() => {
                  setDraftsByKey((prev) => {
                    const next = { ...prev };
                    delete next[selectedAvatar.key];
                    return next;
                  });
                  setInspectReloadTick((tick) => tick + 1);
                }}
              >
                再確認
              </button>
            </div>
          </div>

          {actionError && (
            <p className="error-text pa-action-error" role="alert">
              {actionError}
            </p>
          )}

          {inspectLoading && !currentDraft ? (
            <div className="pa-detail-body">
              <p className="meta" role="status">この個体の使用商品と使用ツールを確認しています…</p>
            </div>
          ) : inspectError && !currentDraft ? (
            <div className="pa-detail-body">
              <p className="error-text" role="alert">{inspectError}</p>
              <button
                type="button"
                className="button secondary"
                onClick={() => setInspectReloadTick((tick) => tick + 1)}
              >
                もう一度確認
              </button>
            </div>
          ) : currentDraft && draftSplit ? (
            <>
              <div className="pa-detail-tabs-bar">
                <div className="tabs" role="tablist" aria-label="個体の内訳">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={detailTab === "confirmed"}
                    className={`tab${detailTab === "confirmed" ? " active" : ""}`}
                    onClick={() => {
                      setDetailTab("confirmed");
                      setProductLimit(AVATAR_PRODUCT_PAGE_SIZE);
                    }}
                  >
                    使用商品
                    <span className="tab-count">{draftSplit.confirmed.length}</span>
                  </button>
                  {draftSplit.candidates.length > 0 && (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={detailTab === "candidates"}
                      className={`tab${detailTab === "candidates" ? " active" : ""}`}
                      onClick={() => {
                        setDetailTab("candidates");
                        setProductLimit(AVATAR_PRODUCT_PAGE_SIZE);
                      }}
                    >
                      ほかの候補
                      <span className="tab-count">{draftSplit.candidates.length}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    role="tab"
                    aria-selected={detailTab === "tools"}
                    className={`tab${detailTab === "tools" ? " active" : ""}`}
                    onClick={() => setDetailTab("tools")}
                  >
                    使用ツール
                    <span className="tab-count">{currentDraft.tools.length}</span>
                  </button>
                </div>

                {detailTab !== "tools" && (draftSplit.confirmed.length > 0 || draftSplit.candidates.length > 0) && (
                  <div className="pa-detail-search">
                    <input
                      className="search"
                      type="search"
                      aria-label="このアバターの使用商品を検索"
                      placeholder="商品名・ファイル名・理由で検索"
                      value={productQuery}
                      onChange={(event) => {
                        setProductQuery(event.target.value);
                        setProductLimit(AVATAR_PRODUCT_PAGE_SIZE);
                      }}
                    />
                    {productQuery.trim() && (
                      <button
                        type="button"
                        className="button secondary"
                        onClick={() => setProductQuery("")}
                      >
                        クリア
                      </button>
                    )}
                  </div>
                )}
              </div>

              <div className="pa-detail-body">
                {detailTab === "confirmed" && (
                  filteredConfirmed.length > 0 ? (
                    <DraftProductList
                      rows={filteredConfirmed}
                      metaById={productMetaById}
                      limit={productLimit}
                      onShowMore={() => setProductLimit((prev) => prev + AVATAR_PRODUCT_PAGE_SIZE)}
                    />
                  ) : productQuery.trim() ? (
                    <p className="meta">条件に合う使用商品はありません。</p>
                  ) : draftSplit.candidates.length > 0 ? (
                    <p className="meta">
                      確定できた使用商品はありません。「ほかの候補（{draftSplit.candidates.length}点）」を確認してください。
                    </p>
                  ) : (
                    <p className="meta">所持商品と一致した使用商品は見つかりませんでした。</p>
                  )
                )}

                {detailTab === "candidates" && (
                  <>
                    <p className="meta">
                      非表示のまま残っている素材や、複数商品に共通する素材など、確定できなかった候補です。
                    </p>
                    {filteredCandidates.length > 0 ? (
                      <DraftProductList
                        rows={filteredCandidates}
                        metaById={productMetaById}
                        limit={productLimit}
                        onShowMore={() => setProductLimit((prev) => prev + AVATAR_PRODUCT_PAGE_SIZE)}
                      />
                    ) : (
                      <p className="meta">条件に合う候補はありません。</p>
                    )}
                  </>
                )}

                {detailTab === "tools" && (
                  <>
                    {currentDraft.tools.length === 0 ? (
                      <p className="meta">この個体に関連する使用ツールは見つかりませんでした。</p>
                    ) : (
                      <ul className="pa-tool-list">
                        {currentDraft.tools.map((tool) => {
                          const toolBoothId = tool.boothId;
                          const toolHref = toolBoothId ? `#/assets/item/${encodeURIComponent(toolBoothId)}` : null;
                          const buildToolMenu = (): ContextMenuEntry[] => [
                            toolHref
                              ? {
                                  label: "詳細を開く",
                                  restoreFocus: false,
                                  onSelect: () => {
                                    window.location.hash = toolHref;
                                  },
                                }
                              : null,
                            toolBoothId
                              ? {
                                  label: "BOOTH ページを開く",
                                  restoreFocus: false,
                                  onSelect: () => {
                                    void openBoothLink(`https://booth.pm/ja/items/${toolBoothId}`).catch((err: unknown) => fail(errorText(err)));
                                  },
                                }
                              : null,
                            { kind: "separator" },
                            {
                              label: "商品名をコピー",
                              onSelect: () => copyWithFeedback(tool.name, "商品名をコピーしました", notify, fail),
                            },
                            toolBoothId
                              ? {
                                  label: "商品ID をコピー",
                                  onSelect: () => copyWithFeedback(toolBoothId, "商品IDをコピーしました", notify, fail),
                                }
                              : null,
                          ];
                          return (
                            <li
                              key={tool.kind}
                              className="pa-tool-row"
                              {...contextMenuProps(contextMenu, buildToolMenu, { label: `${tool.name} の操作` })}
                            >
                              <ToolIcon />
                              <div className="pa-tool-info">
                                {toolHref ? (
                                  <a href={toolHref}>
                                    <strong>{tool.name}</strong>
                                  </a>
                                ) : (
                                  <strong>{tool.name}</strong>
                                )}
                                <span className="meta">{toolRelation(tool)}</span>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                    <p className="meta pa-tool-note">
                      使用ツールは商品と分けて記録し、マイセットからの一括 Import には含めません。
                    </p>
                  </>
                )}

                <UnmatchedDetails draft={currentDraft} onRescan={onRescanProject} />
              </div>
            </>
          ) : null}
        </div>
      )}

    </section>
  );
}
