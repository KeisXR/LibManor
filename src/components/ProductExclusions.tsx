import { ownString } from "../lookup";
import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { openSettingsSection } from "../anchorScroll";
import { api, assetUpdates, notifyAssetUpdatesConfigured, openBoothLink } from "../api";
import { useShell } from "../App";
import { classificationLogHref } from "../classificationLog";
import { copyWithFeedback } from "../clipboard";
import { contextMenuProps, useContextMenu } from "./ContextMenu";
import { matchesSearch } from "../searchUtils";
import { popoverOpensUp } from "../popoverPlacement";
import { CATEGORY_LABEL, GENRE_LABEL, genresForKind } from "../types";
import { useAssetSets } from "../assetSets";
import type { GenreKind, ItemView, ManagedProduct } from "../types";
import { errorText } from "../ui";
import { ProductEditDialog } from "./ProductEditDialog";
import { useGenreMove, useRegisterOwnedBody, useUnpinProduct } from "../useGenreMove";
import type { NoticeAction, NotifyOptions } from "../notice";

/** 除外の「元に戻す」。除外を外して一覧を読み直す。 */
async function restoreExcluded(
  boothId: string,
  notify: (message: string, action?: NoticeAction | (() => void), options?: NotifyOptions) => void,
  fail: (message: string) => void,
  refresh: () => void,
): Promise<void> {
  try {
    await api.setProductExcluded(boothId, false);
    notify("除外を元に戻しました");
    refresh();
  } catch (err) {
    fail(errorText(err));
  }
}

export function ExcludeProductButton({
  boothId,
  title,
  category = null,
  genre = null,
  classificationPinned = false,
  setItem,
}: {
  setItem?: ItemView;
  boothId: string;
  title: string;
  category?: string | null;
  genre?: string | null;
  classificationPinned?: boolean;
}) {
  const { refresh, notify, fail } = useShell();
  const controller = useAssetSets();
  const moveProduct = useGenreMove();
  const registerBody = useRegisterOwnedBody();
  const unpinProduct = useUnpinProduct();
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [openUp, setOpenUp] = useState(false);
  const [picking, setPicking] = useState(false);
  const [naming, setNaming] = useState(false);
  const [editing, setEditing] = useState(false);
  const [candidates, setCandidates] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [kind, setKind] = useState<GenreKind>(category === "world" ? "world" : "asset");
  const [watchState, setWatchState] = useState<"idle" | "all" | "on" | "off">("idle");
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const kindButton = useRef<HTMLButtonElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const holdFocus = useRef(false);
  const canMove = category !== "avatar";
  const canRegisterBody = category !== "avatar";

  const closeEditor = useCallback(() => setEditing(false), []);

  useEffect(() => {
    if (!open) {
      setPicking(false);
      setNaming(false);
      return;
    }
    let alive = true;
    void assetUpdates.status().then(
      (status) => {
        if (!alive) return;
        if (status.allProducts) setWatchState("all");
        else if (status.rows.some((row) => row.boothId === boothId && row.enabled)) setWatchState("on");
        else setWatchState("off");
      },
      () => {
        if (alive) setWatchState("idle");
      },
    );
    return () => {
      alive = false;
    };
  }, [open, boothId]);

  useLayoutEffect(() => {
    if (!open || !container.current) return;
    setOpenUp(popoverOpensUp(container.current.getBoundingClientRect(), window.innerHeight, picking ? 320 : 240));
  }, [open, picking, naming]);

  useLayoutEffect(() => {
    if (open && picking) {
      kindButton.current?.focus();
      holdFocus.current = false;
    }
  }, [open, picking]);

  useLayoutEffect(() => {
    if (open && naming) {
      nameInput.current?.focus();
      holdFocus.current = false;
    }
  }, [open, naming]);

  useLayoutEffect(() => {
    if (open && !picking && !naming && holdFocus.current) {
      (container.current?.querySelector<HTMLElement>('[role="menuitem"]') ?? trigger.current)?.focus();
      holdFocus.current = false;
    }
  }, [open, picking, naming]);

  async function register(name?: string) {
    setBusy(true);
    try {
      const result = await registerBody(boothId, name);
      if (!result) return;
      if (result.kind === "needsName") {
        setCandidates(result.candidates);
        setDraft(result.suggestedName);
        setNaming(true);
        setOpen(true);
        return;
      }
      setOpen(false);
      setNaming(false);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!container.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  return (
    <div className="product-actions" ref={container} onBlur={(event) => {
      if (holdFocus.current) return;
      if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
    }}>
      <button
        ref={trigger}
        className="icon-button product-actions-trigger"
        type="button"
        aria-label={`${title}のその他の操作`}
        title="その他の操作"
        aria-expanded={open}
        disabled={busy}
        onClick={() => setOpen((value) => !value)}
      >
        <span aria-hidden="true">⋯</span>
      </button>
      {open && !picking && !naming && (
        <div className={openUp ? "product-actions-panel up" : "product-actions-panel"} role="menu">
          {controller && setItem && <button className="button set-menu-action" type="button" role="menuitem" disabled={busy}
            onClick={() => { setOpen(false); controller.choose(setItem); }}>
            {controller.editing ? "別のセットに追加" : "セットに追加"}
          </button>}
          <button
            className="button"
            type="button"
            role="menuitem"
            disabled={busy}
            onClick={() => {
              setOpen(false);
              setEditing(true);
            }}
          >
            分類を編集
          </button>
          <button
            className="button"
            type="button"
            role="menuitem"
            disabled={busy}
            onClick={() => {
              setOpen(false);
              window.location.hash = classificationLogHref(boothId);
            }}
          >
            分類記録を見る
          </button>
          {canMove && (
            <button
              className="button"
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => {
                holdFocus.current = true;
                setKind(category === "world" ? "world" : "asset");
                setPicking(true);
              }}
            >
              移動
            </button>
          )}
          {canRegisterBody && (
            <button
              className="button"
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => {
                holdFocus.current = true;
                void register();
              }}
            >
              アバター本体として登録
            </button>
          )}
          {classificationPinned && (
            <button
              className="button"
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => {
                setOpen(false);
                void unpinProduct(boothId);
              }}
            >
              自動分類に戻す
            </button>
          )}
          {watchState === "all" && (
            <button
              className="button"
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => {
                setOpen(false);
                openSettingsSection("settings-asset-updates");
              }}
            >
              全商品の更新確認設定を開く
            </button>
          )}
          {(watchState === "on" || watchState === "off") && (
            <button
              className="button"
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => {
                const nextEnabled = watchState !== "on";
                setOpen(false);
                setBusy(true);
                void assetUpdates
                  .configure({ boothId, enabled: nextEnabled })
                  .then(
                    () => {
                      notifyAssetUpdatesConfigured();
                      notify(nextEnabled ? `「${title}」を更新確認の対象にしました` : `「${title}」を更新確認の対象から外しました`);
                    },
                    (err: unknown) => fail(errorText(err)),
                  )
                  .finally(() => setBusy(false));
              }}
            >
              {watchState === "on" ? "確認対象から外す" : "確認対象に追加する"}
            </button>
          )}
          <button
            className="button danger"
            type="button"
            role="menuitem"
            disabled={busy}
            onClick={() => {
              setOpen(false);
              setBusy(true);
              void api
                .setProductExcluded(boothId, true)
                .then(
                  () => {
                    // 関数だけを渡すと「元に戻す」になる。消えたあとは「商品を管理・除外」から戻せる。
                    notify(`「${title}」を管理対象から除外しました`, () => void restoreExcluded(boothId, notify, fail, refresh));
                    refresh();
                  },
                  (err: unknown) => fail(errorText(err)),
                )
                .finally(() => setBusy(false));
            }}
          >
            管理対象から除外
          </button>
        </div>
      )}
      {open && picking && (
        <div className={openUp ? "product-actions-panel genre-move-panel up" : "product-actions-panel genre-move-panel"} role="dialog" aria-label="移動先のジャンル">
          <div className="genre-move-kinds" role="group" aria-label="種類">
            <button ref={kindButton} className="button" type="button" aria-pressed={kind === "asset"} onClick={() => setKind("asset")}>アセット</button>
            <button className="button" type="button" aria-pressed={kind === "world"} onClick={() => setKind("world")}>ワールド</button>
          </div>
          <div className="genre-move-list">
            {genresForKind(kind).map((value) => (
              <button
                key={value}
                className="button"
                type="button"
                aria-current={kind === (category === "world" ? "world" : "asset") && genre === value ? "true" : undefined}
                onClick={() => {
                  setOpen(false);
                  setPicking(false);
                  void moveProduct(boothId, kind, value);
                }}
              >
                {ownString(GENRE_LABEL, value) ?? value}
              </button>
            ))}
          </div>
          <button
            className="button"
            type="button"
            onClick={() => {
              holdFocus.current = true;
              setPicking(false);
            }}
          >
            戻る
          </button>
        </div>
      )}
      {open && naming && (
        <div className={openUp ? "product-actions-panel owned-body-panel up" : "product-actions-panel owned-body-panel"} role="dialog" aria-label="アバター名">
          <p className="meta">アバター名を確認してください。</p>
          {candidates.length > 0 && (
            <div className="genre-move-list">
              {candidates.map((name) => (
                <button
                  key={name}
                  className="button"
                  type="button"
                  disabled={busy}
                  onClick={() => void register(name)}
                >
                  {name}
                </button>
              ))}
            </div>
          )}
          <label className="field">
            <span>アバター名</span>
            <input
              ref={nameInput}
              value={draft}
              maxLength={80}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Enter" && draft.trim()) void register(draft);
              }}
            />
          </label>
          <button className="button" type="button" disabled={busy || !draft.trim()} onClick={() => void register(draft)}>
            登録
          </button>
          <button
            className="button"
            type="button"
            onClick={() => {
              holdFocus.current = true;
              setNaming(false);
            }}
          >
            戻る
          </button>
        </div>
      )}
      {editing && <ProductEditDialog boothId={boothId} onClose={closeEditor} />}
    </div>
  );
}

export type ManagedProductFilter = "all" | "active" | "uncategorized" | "excluded";

const EXCLUSION_PAGE_SIZE = 100;

/**
 * 商品の管理（除外と、カードの無い未分類の商品の編集）。`filter` を渡すと表示する商品を外から決められる
 * （インポート画面の「未分類の商品を見る」）。渡さなければ自分で持つ。
 * `active` が false の間（閉じた `<details>` の中）は全商品の取得を遅らせる。
 */
export function ProductExclusions({
  filter: controlledFilter,
  onFilterChange,
  focusBoothId,
  focusRequest = 0,
  active = true,
}: {
  filter?: ManagedProductFilter;
  onFilterChange?: (filter: ManagedProductFilter) => void;
  focusBoothId?: string;
  /** 同じ商品をもう一度開くよう頼まれるたびに変わる値。閉じた分類編集を開き直す。 */
  focusRequest?: number;
  /** 表示中または対象商品指定ありのときだけ全商品を取得する。 */
  active?: boolean;
} = {}) {
  const { revision, refresh, notify, fail } = useShell();
  const menu = useContextMenu();
  const [products, setProducts] = useState<ManagedProduct[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadCount, setReloadCount] = useState(0);
  const [query, setQuery] = useState("");
  const [ownFilter, setOwnFilter] = useState<ManagedProductFilter>("all");
  const filter = controlledFilter ?? ownFilter;
  const setFilter = (next: ManagedProductFilter) => {
    setOwnFilter(next);
    onFilterChange?.(next);
  };
  const [limit, setLimit] = useState(EXCLUSION_PAGE_SIZE);
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<string | null>(null);
  const closeEditor = useCallback(() => setEditing(null), []);
  const needle = useDeferredValue(query.trim());

  useEffect(() => {
    setLimit(EXCLUSION_PAGE_SIZE);
  }, [filter, needle]);

  useEffect(() => {
    if (!focusBoothId) return;
    setQuery(focusBoothId);
    setEditing(focusBoothId);
  }, [focusBoothId, focusRequest]);

  useEffect(() => {
    if (!active && !focusBoothId) return;
    let alive = true;
    setLoadError(null);
    void api.managedProducts().then(
      (value) => {
        if (alive) {
          setProducts(value);
          setLoadError(null);
        }
      },
      (err: unknown) => {
        if (alive) {
          const message = errorText(err);
          setLoadError(message);
          fail(message);
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [active, focusBoothId, revision, reloadCount, fail]);

  const matches = useMemo(
    () =>
      (products ?? []).filter((product) => {
        if (filter === "excluded" && !product.excluded) return false;
        if (filter === "active" && product.excluded) return false;
        if (filter === "uncategorized" && (product.excluded || product.category != null)) return false;
        return matchesSearch(`${product.title} ${product.shop} ${product.boothId}`, needle);
      }),
    [products, filter, needle],
  );
  const editingProduct = editing ? products?.find((product) => product.boothId === editing) ?? null : null;
  const excludedCount = useMemo(
    () => (products ?? []).filter((product) => product.excluded).length,
    [products],
  );
  const shown = matches.slice(0, limit);
  const remaining = matches.length - shown.length;

  async function toggle(product: ManagedProduct) {
    setPending((current) => new Set(current).add(product.boothId));
    try {
      await api.setProductExcluded(product.boothId, !product.excluded);
      if (product.excluded) notify("除外を解除しました");
      else notify(`「${product.title}」を管理対象から除外しました`, () => void restoreExcluded(product.boothId, notify, fail, refresh));
      refresh();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setPending((current) => {
        const next = new Set(current);
        next.delete(product.boothId);
        return next;
      });
    }
  }

  return (
    <div className="product-exclusions">
      <p>
        除外した商品は表示・分類・ファイル整理の対象から外れます。再読み込み後も維持され、いつでも元に戻せます。ローカルのファイルは削除しません。
      </p>
      <div className="exclusion-filters">
        <label className="field">
          <span>商品を検索</span>
          <input
            type="search"
            value={query}
            placeholder="商品名・ショップ名・商品ID"
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <label className="field">
          <span>表示する商品</span>
          <select
            value={filter}
            onChange={(event) => setFilter(event.target.value as ManagedProductFilter)}
          >
            <option value="all">すべて</option>
            <option value="active">対象の商品</option>
            <option value="uncategorized">未分類</option>
            <option value="excluded">除外中</option>
          </select>
        </label>
      </div>
      {products == null ? (
        loadError ? (
          <div className="empty" role="alert">
            <p>商品の一覧を読み込めませんでした。{loadError}</p>
            <div className="row-actions">
              <button className="button secondary" type="button" onClick={() => setReloadCount((value) => value + 1)}>
                もう一度読み込む
              </button>
            </div>
          </div>
        ) : (
          <p className="meta">読み込み中</p>
        )
      ) : (
        <>
          <p className="meta">
            {/* 描画を区切った分は「さらに表示 残り N 件」が示すので、ここは絞り込みの結果だけを言う。 */}
            {matches.length < products.length
              ? `${products.length} 件中 ${matches.length} 件を表示`
              : `合計 ${products.length} 件`}
            ・除外中 {excludedCount} 件
          </p>
          {matches.length === 0 && (
            <p className="meta">該当する商品はありません</p>
          )}
          <ul className="exclusion-list">
            {shown.map((product) => (
              <li
                key={product.boothId}
                {...contextMenuProps(
                  menu,
                  () => [
                    !product.excluded && {
                      label: "分類を編集…",
                      restoreFocus: false,
                      onSelect: () => setEditing(product.boothId),
                    },
                    {
                      label: product.excluded ? "除外を解除" : "管理対象から除外",
                      danger: !product.excluded,
                      disabled: pending.has(product.boothId),
                      onSelect: () => void toggle(product),
                    },
                    {
                      label: "分類記録を見る",
                      restoreFocus: false,
                      onSelect: () => {
                        window.location.hash = classificationLogHref(product.boothId);
                      },
                    },
                    {
                      label: "BOOTH で開く",
                      onSelect: () =>
                        void openBoothLink(`https://booth.pm/ja/items/${product.boothId}`).catch((err) => fail(errorText(err))),
                    },
                    { kind: "separator" },
                    {
                      label: "商品名をコピー",
                      onSelect: () => copyWithFeedback(product.title, "商品名をコピーしました", notify, fail),
                    },
                    {
                      label: "商品ID をコピー",
                      onSelect: () => copyWithFeedback(product.boothId, "商品ID をコピーしました", notify, fail),
                    },
                  ],
                  { label: `${product.title} の操作` },
                )}
              >
                <div>
                  <strong>{product.title}</strong>
                  <span className="meta">
                    {product.shop || "ショップ不明"} ・{product.boothId} ・
                    {product.excluded
                      ? "除外中"
                      : CATEGORY_LABEL[product.category ?? "uncategorized"]}
                  </span>
                </div>
                <div className="exclusion-actions">
                  {!product.excluded && (
                    <button
                      className="button secondary"
                      type="button"
                      aria-label={`${product.title}の分類を編集`}
                      onClick={() => setEditing(product.boothId)}
                    >
                      編集
                    </button>
                  )}
                  <button
                    className="button secondary"
                    type="button"
                    disabled={pending.has(product.boothId)}
                    onClick={() => void toggle(product)}
                    aria-label={`${product.title}を${product.excluded ? "元に戻す" : "除外"}`}
                  >
                    {product.excluded ? "元に戻す" : "除外"}
                  </button>
                </div>
              </li>
            ))}
          </ul>
          {remaining > 0 && (
            <div className="exclusion-more">
              <button
                className="button secondary"
                type="button"
                onClick={() => setLimit((value) => value + EXCLUSION_PAGE_SIZE)}
              >
                さらに表示 <span className="label-detail">残り {remaining} 件</span>
              </button>
            </div>
          )}
          {editing && products != null && !editingProduct?.excluded && (
            <ProductEditDialog boothId={editing} onClose={closeEditor} />
          )}
        </>
      )}
    </div>
  );
}
