import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { api, listenExtensionBridgeChanged, listenProgress, listenPurchasesChanged, openBoothLink } from "../api";
import { useShell } from "../App";
import { activeJob } from "../progress";
import { SettingsLink } from "../components/SettingsLink";
import { contextMenuProps, useContextMenu, type ContextMenuEntry } from "../components/ContextMenu";
import { copyWithFeedback } from "../clipboard";
import {
  GIFT_LABEL,
  PURCHASE_PAGE_SIZE,
  formatPurchaseTime,
  formatReadAt,
  formatYen,
  giftChoice,
  giftValue,
  libraryHref,
  libraryLinkLabel,
  purchasesHref,
  walkSummary,
} from "../purchases";
import type { GiftChoice, PurchaseView } from "../purchases";
import type {
  PurchaseItemView,
  PurchaseLabel,
  PurchaseOrderView,
  PurchasePage,
  PurchaseQuery,
  PurchaseStatus,
  PurchaseSummary,
} from "../types";
import { Pager, ProgressTrack, Thumb, errorText } from "../ui";
import { confirmAction } from "../confirm";
import { readViewState, writeViewState } from "../viewState";
import { popoverOpensUp } from "../popoverPlacement";

const JOB = "browser-purchases";
const GIFT_PRICE_JOB = "gift-prices";

/** ラベルの一覧より下の部分（余白・新規入力）の高さの目安。 */
const LABEL_PANEL_CHROME = 76;

/**
 * ラベル選択を開く向きと、一覧の高さの上限。下に 260px 無く、上のほうが広ければ上に開く。
 * 一覧は 120〜280px の間で、開く側の空きに収まる高さにする。新規入力の行は一覧の外で常に見える。
 */
export function labelPanelPlacement(anchor: { top: number; bottom: number }, viewHeight: number): { up: boolean; listMax: number } {
  const below = viewHeight - anchor.bottom - 12;
  const above = anchor.top - 12;
  const up = below < 260 && above > below;
  const space = (up ? above : below) - LABEL_PANEL_CHROME;
  return { up, listMax: Math.max(120, Math.min(280, Math.floor(space))) };
}

function useChanges(): [number, () => void] {
  const [changes, setChanges] = useState(0);
  const bump = useCallback(() => setChanges((value) => value + 1), []);
  useEffect(() => {
    let alive = true;
    let stop = () => {};
    void listenPurchasesChanged(bump).then((unlisten) => {
      if (!alive) unlisten();
      else stop = unlisten;
    });
    return () => {
      alive = false;
      stop();
    };
  }, [bump]);
  return [changes, bump];
}

function PurchaseGuide({ builtinBrowser, extensionConnected }: { builtinBrowser: boolean; extensionConnected: boolean }) {
  const readLead = builtinBrowser
    ? "「購入履歴を読み込む」を押すと、内蔵ブラウザで BOOTH にログイン中のアカウントの購入履歴と、未取得の注文詳細を順番に読み込みます。"
    : extensionConnected
      ? "「購入履歴を読み込む」を押すと、接続中の Chrome / Edge の拡張機能で BOOTH にログイン中のアカウントの購入履歴と、未取得の注文詳細を順番に読み込みます。"
      : "Chrome / Edge で拡張機能を接続すると、「購入履歴を読み込む」から BOOTH にログイン中のアカウントの購入履歴と、未取得の注文詳細を順番に読み込めます（拡張機能のポップアップからも実行できます）。";
  return (
    <div className="empty purchase-guide">
      <p>
        <strong>購入履歴の読み込みは任意です。</strong>読み込まなくても、ほかの機能は使えます。
      </p>
      <p>
        {readLead}途中で中止しても、次回は続きから再開できます。
      </p>
      <p>
        注文番号・日時・金額・商品名・ショップ名・ギフトかどうかを端末内に保存します。支払方法・住所・ギフト用URLは保存しません。
      </p>
      {!builtinBrowser && (
        <div className="row-actions">
          <SettingsLink section="settings-booth">
            設定を開く
          </SettingsLink>
        </div>
      )}
    </div>
  );
}

function LabelPicker({ item, labels, onChanged }: { item: PurchaseItemView; labels: PurchaseLabel[]; onChanged: () => void }) {
  const { fail } = useShell();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  // 下に場所が無ければ上に開く。ラベルの一覧だけを、空いている高さの中でスクロールさせる。
  const [placement, setPlacement] = useState<{ up: boolean; listMax: number }>({ up: false, listMax: 240 });
  const ref = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      // 日本語入力の変換中の Escape は変換の取り消しなので、閉じない。
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      ref.current?.querySelector<HTMLElement>("summary")?.focus();
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open || !ref.current) return;
    setPlacement(labelPanelPlacement(ref.current.getBoundingClientRect(), window.innerHeight));
  }, [open]);

  async function save(labelIds: number[]) {
    setBusy(true);
    try {
      await api.setPurchaseItemLabels(item.id, labelIds);
      onChanged();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function addNew(event: FormEvent) {
    event.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    try {
      const label = await api.createPurchaseLabel(name);
      await api.setPurchaseItemLabels(item.id, [...item.labelIds, label.id]);
      setName("");
      onChanged();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="purchase-label-picker" ref={ref} open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>ラベル{item.labelIds.length > 0 && <span className="label-detail"> {item.labelIds.length}</span>}</summary>
      <div className={placement.up ? "purchase-label-panel up" : "purchase-label-panel"}>
        <div className="purchase-label-options" style={{ maxHeight: placement.listMax }}>
        {labels.length === 0 && <p className="meta">まだラベルはありません。下で作れます。</p>}
        {labels.map((label) => (
          <label key={label.id}>
            <input
              type="checkbox"
              disabled={busy}
              checked={item.labelIds.includes(label.id)}
              onChange={(event) =>
                void save(
                  event.target.checked ? [...item.labelIds, label.id] : item.labelIds.filter((id) => id !== label.id),
                )
              }
            />
            {label.name}
          </label>
        ))}
        </div>
        <form className="purchase-label-new" onSubmit={(event) => void addNew(event)}>
          <input value={name} maxLength={30} placeholder="新しいラベル" aria-label="新しいラベル" onChange={(event) => setName(event.target.value)} />
          <button className="button secondary" type="submit" disabled={busy || !name.trim()}>
            追加
          </button>
        </form>
      </div>
    </details>
  );
}

function PurchaseItemRow({
  item,
  labels,
  showPrices,
  onChanged,
}: {
  item: PurchaseItemView;
  labels: PurchaseLabel[];
  showPrices: boolean;
  onChanged: () => void;
}) {
  const { fail, notify } = useShell();
  const menu = useContextMenu();
  const names = new Map(labels.map((label) => [label.id, label.name]));
  const itemUrl = `https://booth.pm/ja/items/${item.boothId}`;
  const open = () => void openBoothLink(itemUrl).catch((err) => fail(errorText(err)));
  const libraryTarget = item.libraryLink ? libraryHref(item.libraryLink, item.boothId) : null;
  const appHref =
    libraryTarget ??
    (item.inLibrary && (item.excluded || item.uncategorized)
      ? `#/import/item/${encodeURIComponent(item.boothId)}`
      : null);
  const group = item.groups[0];
  const editionLabel = group?.body ? "アバター本体" : group?.label;
  return (
    <li
      className="purchase-item"
      {...contextMenuProps(
        menu,
        () => {
          const entries: ContextMenuEntry[] = [];
          if (appHref !== null) {
            const href = appHref;
            entries.push({
              label: "アプリ内で商品を開く",
              restoreFocus: false,
              onSelect: () => {
                window.location.hash = href;
              },
            });
          }
          entries.push(
            {
              label: "BOOTH の商品ページを開く",
              onSelect: open,
            },
            { kind: "separator" },
            {
              label: "商品名をコピー",
              onSelect: () => copyWithFeedback(item.name, "商品名をコピーしました", notify, fail),
            },
            {
              label: "BOOTH URL をコピー",
              onSelect: () => copyWithFeedback(itemUrl, "BOOTH URL をコピーしました", notify, fail),
            },
            {
              label: "商品ID をコピー",
              onSelect: () => copyWithFeedback(item.boothId, "商品ID をコピーしました", notify, fail),
            },
          );
          if (group) {
            const groupKey = group.key;
            entries.push(
              { kind: "separator" },
              {
                label: `「${group.label}」で絞り込む`,
                restoreFocus: false,
                onSelect: () => {
                  window.location.hash = purchasesHref("history", groupKey, null);
                },
              },
            );
          }
          return entries;
        },
        { label: `${item.name} の操作` },
      )}
    >
      <Thumb path={item.thumbnailPath} url={item.thumbnailUrl} name={item.name} small />
      <div className="purchase-item-main">
        <button className="purchase-item-name" type="button" title="BOOTH の商品ページを開く" onClick={open}>
          {item.name}
        </button>
        {item.quantity > 1 && <span className="meta"> × {item.quantity}</span>}
        <div className="meta">
          {item.shop}
          {!item.inLibrary && <span>・ライブラリに無い商品</span>}
          {item.inLibrary && item.excluded && <span className="badge">除外中</span>}
          {item.inLibrary && !item.excluded && item.uncategorized && <span className="badge">未分類</span>}
        </div>
        <div className="pills">
          {editionLabel && (
            <span className="meta">
              {group.kind === "avatar" || group.kind === "multiple" ? `購入した対応版：${editionLabel}` : editionLabel}
              {item.variation && `（${item.variation}）`}
            </span>
          )}
          {item.labelIds
            .filter((id) => names.has(id))
            .map((id) => (
              <span key={`label-${id}`} className="chip purchase-label-chip">
                {names.get(id)}
              </span>
            ))}
        </div>
      </div>
      <div className="purchase-item-side">
        {showPrices && (
          <div className="purchase-price">
            商品代金 {formatYen(item.priceYen)}
            {item.boostYen ? <span className="meta">BOOST {formatYen(item.boostYen)}</span> : null}
          </div>
        )}
        <div className="purchase-item-actions">
          {libraryTarget && item.libraryLink && (
            <a className="purchase-open" href={libraryTarget} title="ライブラリの商品を開く">
              {libraryLinkLabel(item.libraryLink)}
            </a>
          )}
          {!libraryTarget && item.inLibrary && (item.excluded || item.uncategorized) && (
            <a
              className="purchase-open"
              href={`#/import/item/${encodeURIComponent(item.boothId)}`}
              title="インポートの「商品の管理」で開く"
            >
              商品の管理
            </a>
          )}
          <LabelPicker item={item} labels={labels} onChanged={onChanged} />
        </div>
      </div>
    </li>
  );
}

function OrderCard({
  order,
  labels,
  showPrices,
  onChanged,
}: {
  order: PurchaseOrderView;
  labels: PurchaseLabel[];
  showPrices: boolean;
  onChanged: () => void;
}) {
  const { fail, notify } = useShell();
  const menu = useContextMenu();
  const time = formatPurchaseTime(order.orderedAt);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuUp, setMenuUp] = useState(false);
  const menuRef = useRef<HTMLDetailsElement>(null);
  const orderUrl = `https://accounts.booth.pm/orders/${order.orderId}`;
  const currentGift = giftChoice(order);

  useEffect(() => {
    if (!menuOpen) return;
    const close = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      // 日本語入力の変換中の Escape は変換の取り消しなので、閉じない。
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setMenuOpen(false);
      menuRef.current?.querySelector<HTMLElement>("summary")?.focus();
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [menuOpen]);

  useLayoutEffect(() => {
    if (!menuOpen || !menuRef.current) return;
    setMenuUp(popoverOpensUp(menuRef.current.getBoundingClientRect(), window.innerHeight, 180));
  }, [menuOpen]);

  async function changeGift(choice: GiftChoice) {
    try {
      await api.setPurchaseGift(order.orderId, giftValue(choice));
      onChanged();
    } catch (err) {
      fail(errorText(err));
    }
  }

  return (
    <article
      className="purchase-order"
      {...contextMenuProps(
        menu,
        () => [
          {
            label: "BOOTH の注文詳細ページを開く",
            onSelect: () => void openBoothLink(orderUrl).catch((err) => fail(errorText(err))),
          },
          {
            label: "注文番号をコピー",
            onSelect: () => copyWithFeedback(order.orderId, "注文番号をコピーしました", notify, fail),
          },
          {
            label: "注文詳細 URL をコピー",
            onSelect: () => copyWithFeedback(orderUrl, "注文詳細 URL をコピーしました", notify, fail),
          },
          { kind: "separator" },
          {
            label: "ギフトの扱い",
            children: [
              {
                label: "自動判定",
                hint: order.giftDetected ? "ギフト" : "自分用",
                checked: currentGift === "auto",
                onSelect: () => void changeGift("auto"),
              },
              {
                label: "贈ったギフト",
                checked: currentGift === "gift",
                onSelect: () => void changeGift("gift"),
              },
              {
                label: "自分用",
                checked: currentGift === "self",
                onSelect: () => void changeGift("self"),
              },
            ],
          },
        ],
        { label: `注文 ${order.orderId} の操作` },
      )}
    >
      <header className="purchase-order-head">
        <div className="purchase-order-when">
          {time ? (
            <time dateTime={order.orderedAt ?? undefined}>{time}</time>
          ) : (
            <span>
              {formatPurchaseTime(order.recordedAt)}
              <span className="meta">購入完了を記録した日時</span>
            </span>
          )}
          <span className="meta">注文番号 {order.orderId}</span>
          {order.accountColor && order.accountName && (
            <span className="account-tag" title={`アカウント: ${order.accountName}`}>
              <span className="account-color-dot" data-account-color={order.accountColor} aria-hidden="true" />
              <span>{order.accountName}</span>
            </span>
          )}
          {order.gift && <span className="badge purchase-gift-badge">{GIFT_LABEL}</span>}
          {!order.detailRead && <span className="badge">詳細未取得</span>}
        </div>
        <div className="purchase-order-side">
          {showPrices && !(order.items.length === 1 && order.items[0].amountYen != null && order.items[0].amountYen === order.totalYen) && <span className="purchase-total">お支払 {formatYen(order.totalYen)}</span>}
          {/* ギフトの判定を直すことはまれなので、注文ごとの選択欄は畳んでおく。贈ったギフトは題の横の印で分かる。 */}
          <details
            className="purchase-order-menu"
            ref={menuRef}
            open={menuOpen}
            onToggle={(event) => setMenuOpen(event.currentTarget.open)}
          >
            <summary aria-label={`注文 ${order.orderId} の操作`} title="ギフトの扱いを直す">⋯</summary>
            {/* role="dialog" は、浮かせた右パネルのページ（ネイティブ）と重なったときにページを隠すため（BROWSER_PANEL_COVER_SELECTORS）。 */}
            <div className={menuUp ? "purchase-label-panel up" : "purchase-label-panel"} role="dialog" aria-label={`注文 ${order.orderId} の扱い`}>
              <label className="field">
                <span>この注文の扱い</span>
                <select
                  className="purchase-gift-select"
                  aria-label={`注文 ${order.orderId} のギフトの扱い`}
                  value={giftChoice(order)}
                  onChange={(event) => void changeGift(event.target.value as GiftChoice)}
                >
                  <option value="auto">{order.giftDetected ? "自動判定：贈ったギフト" : "自動判定：自分用"}</option>
                  <option value="gift">贈ったギフト</option>
                  <option value="self">自分用</option>
                </select>
              </label>
              <p className="meta">贈ったギフトは、アバター別の集計とライブラリの所持に入りません。</p>
            </div>
          </details>
        </div>
      </header>
      {order.items.length > 0 ? (
        <ul className="purchase-items">
          {order.items.map((item) => (
            <PurchaseItemRow key={item.id} item={item} labels={labels} showPrices={showPrices} onChanged={onChanged} />
          ))}
        </ul>
      ) : (
        <p className="meta purchase-order-pending">{order.title || "商品"}（商品の詳細は未取得です）</p>
      )}
    </article>
  );
}

function LabelManager({ labels, onChanged }: { labels: PurchaseLabel[]; onChanged: () => void }) {
  const { fail, notify } = useShell();
  const [name, setName] = useState("");

  async function create(event: FormEvent) {
    event.preventDefault();
    try {
      await api.createPurchaseLabel(name);
      setName("");
      onChanged();
    } catch (err) {
      fail(errorText(err));
    }
  }

  async function rename(label: PurchaseLabel, next: string) {
    if (next.trim() === label.name) return;
    try {
      await api.renamePurchaseLabel(label.id, next);
      onChanged();
    } catch (err) {
      fail(errorText(err));
      onChanged();
    }
  }

  async function remove(label: PurchaseLabel) {
    if (label.items > 0 && !await confirmAction(`ラベル「${label.name}」を消しますか？ ${label.items} 件の商品から外れます。`)) return;
    try {
      await api.deletePurchaseLabel(label.id);
      notify(`ラベル「${label.name}」を消しました`);
      onChanged();
    } catch (err) {
      fail(errorText(err));
    }
  }

  return (
    <details className="settings-details purchase-labels" id="purchase-labels">
      <summary>ラベルを管理 <span className="label-detail">{labels.length}</span></summary>
      <p className="meta">ラベルは商品ごとに付けます。「{GIFT_LABEL}」は注文ごとのラベルで、各注文の右上で切り替えます。</p>
      {labels.length > 0 && (
        <ul className="purchase-label-list">
          {labels.map((label) => (
            <li key={`${label.id}-${label.name}`}>
              <input
                defaultValue={label.name}
                maxLength={30}
                aria-label={`ラベル「${label.name}」の名前`}
                onBlur={(event) => void rename(label, event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                }}
              />
              <span className="meta">{label.items} 件</span>
              <button className="button danger" type="button" onClick={() => void remove(label)}>
                削除
              </button>
            </li>
          ))}
        </ul>
      )}
      <form className="purchase-label-new" onSubmit={(event) => void create(event)}>
        <input value={name} maxLength={30} placeholder="新しいラベル" aria-label="新しいラベルの名前" onChange={(event) => setName(event.target.value)} />
        <button className="button secondary" type="submit" disabled={!name.trim()}>
          追加
        </button>
      </form>
    </details>
  );
}

function PurchaseHistoryView({
  initialGroup,
  initialYear,
  changes,
  onChanged,
}: {
  initialGroup?: string;
  initialYear?: number | null;
  changes: number;
  onChanged: () => void;
}) {
  const { fail, revision } = useShell();
  const saved = useRef(
    readViewState("purchases.history", {
      text: "",
      labelFilter: "",
      group: "",
      year: "",
      offset: 0,
      filtersOpen: false,
    }),
  ).current;
  const hasExplicitRouteFilter = initialGroup !== undefined || initialYear !== undefined;
  const [text, setText] = useState(hasExplicitRouteFilter ? "" : saved.text);
  const query = useDeferredValue(text.trim());
  const [labelFilter, setLabelFilter] = useState(hasExplicitRouteFilter ? "" : saved.labelFilter);
  const [group, setGroup] = useState(initialGroup ?? (hasExplicitRouteFilter ? "" : saved.group));
  const [year, setYear] = useState(
    initialYear != null ? String(initialYear) : hasExplicitRouteFilter ? "" : saved.year,
  );
  const [offset, setOffset] = useState(hasExplicitRouteFilter ? 0 : saved.offset);
  const [page, setPage] = useState<PurchasePage | null>(null);
  // 検索だけを常に出し、ラベル・アバター・年は開いたときだけ出す。アバター別から来たときは開いておく。
  const [filtersOpen, setFiltersOpen] = useState(
    Boolean(initialGroup || initialYear != null) || (!hasExplicitRouteFilter && saved.filtersOpen),
  );
  const top = useRef<HTMLDivElement>(null);
  const prevQuery = useRef(query);
  const mountedRoute = useRef(true);

  useEffect(() => {
    if (mountedRoute.current) {
      mountedRoute.current = false;
      return;
    }
    setGroup(initialGroup ?? "");
    if (initialYear !== undefined) {
      setYear(initialYear != null ? String(initialYear) : "");
    }
    if (initialGroup || initialYear != null) setFiltersOpen(true);
    setOffset(0);
  }, [initialGroup, initialYear]);

  useEffect(() => {
    if (prevQuery.current === query) return;
    prevQuery.current = query;
    setOffset(0);
  }, [query]);

  useEffect(() => {
    writeViewState("purchases.history", { text, labelFilter, group, year, offset, filtersOpen });
  }, [text, labelFilter, group, year, offset, filtersOpen]);

  useEffect(() => {
    let alive = true;
    const request: PurchaseQuery = {
      query,
      offset,
      limit: PURCHASE_PAGE_SIZE,
      labelId: labelFilter && labelFilter !== "gift" ? Number(labelFilter) : null,
      gift: labelFilter === "gift" ? true : null,
      group: group || null,
      year: year ? Number(year) : null,
    };
    void api.purchaseHistory(request).then(
      (next) => {
        if (alive) setPage(next);
      },
      (err: unknown) => {
        if (alive) fail(errorText(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [query, offset, labelFilter, group, year, changes, revision, fail]);

  function turn(next: number) {
    setOffset(next);
    top.current?.scrollIntoView({ block: "start" });
  }

  // アバター別から開いた絞り込み（アバター・年）はアドレスに入っている。変えるときはアドレスも合わせ、
  // 商品へ移って戻ったときに前の絞り込みが戻らないようにする。
  function chooseFilters(nextGroup: string, nextYear: string) {
    setGroup(nextGroup);
    setYear(nextYear);
    setOffset(0);
    if (initialGroup !== undefined || initialYear != null) {
      const parsedYear = nextYear ? Number(nextYear) : null;
      window.location.hash = purchasesHref("history", nextGroup || undefined, Number.isFinite(parsedYear) ? parsedYear : null);
    }
  }

  if (!page) return <p className="meta">読み込み中</p>;
  const filtered = Boolean(query || labelFilter || group || year);
  const activeFilters = [labelFilter, group, year].filter(Boolean).length;
  return (
    <div className="purchase-history" ref={top}>
      <div className="purchase-filters purchase-search-row" id="purchase-search">
        <input
          className="search"
          type="search"
          value={text}
          placeholder="商品名・ショップ・注文番号・ラベル"
          aria-label="購入履歴を検索"
          onChange={(event) => setText(event.target.value)}
        />
        <button
          className="button secondary purchase-filter-toggle"
          type="button"
          aria-expanded={filtersOpen}
          aria-controls="purchase-filter-fields"
          onClick={() => setFiltersOpen((value) => !value)}
        >
          絞り込み{activeFilters > 0 && <span className="label-detail"> {activeFilters}</span>}
        </button>
      </div>
      {filtersOpen && <div className="purchase-filters purchase-filter-fields" id="purchase-filter-fields">
        <label className="field">
          <span>ラベル</span>
          <select value={labelFilter} onChange={(event) => { setLabelFilter(event.target.value); setOffset(0); }}>
            <option value="">すべて</option>
            <option value="gift">{GIFT_LABEL}</option>
            {page.labels.map((label) => (
              <option key={label.id} value={String(label.id)}>
                {label.name}　{label.items} 件
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>アバター</span>
          <select value={group} onChange={(event) => chooseFilters(event.target.value, year)}>
            <option value="">すべて</option>
            {group && !page.groups.some((option) => option.key === group) && <option value={group}>選択中</option>}
            {page.groups.map((option) => (
              <option key={option.key} value={option.key}>
                {option.label}　{option.items} 件
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>年</span>
          <select value={year} onChange={(event) => chooseFilters(group, event.target.value)}>
            <option value="">すべて</option>
            {page.years.map((value) => (
              <option key={value} value={String(value)}>
                {value}年
              </option>
            ))}
          </select>
        </label>
      </div>}
      <p className="meta purchase-count">
        {filtered ? `条件に合う注文 ${page.total} 件` : `注文 ${page.total} 件`}
        {filtered && (
          <button
            className="purchase-link"
            type="button"
            onClick={() => {
              setText("");
              setLabelFilter("");
              chooseFilters("", "");
            }}
          >
            条件を外す
          </button>
        )}
      </p>
      {page.orders.length === 0 ? (
        <p className="empty">条件に合う注文はありません。</p>
      ) : (
        <div className="stack">
          {page.orders.map((order) => (
            <OrderCard key={order.orderId} order={order} labels={page.labels} showPrices={page.status.showPrices} onChanged={onChanged} />
          ))}
        </div>
      )}
      <Pager offset={page.offset} pageSize={page.limit} total={page.total} onChange={turn} />
      <LabelManager labels={page.labels} onChanged={onChanged} />
    </div>
  );
}

function PurchaseSummaryView({ changes }: { changes: number }) {
  const { fail, notify, progressBoard } = useShell();
  const menu = useContextMenu();
  const saved = useRef(readViewState("purchases.summary", { year: null as number | null, includeUnowned: false })).current;
  const [year, setYear] = useState<number | null>(saved.year);
  const [summary, setSummary] = useState<PurchaseSummary | null>(null);
  const [includeUnowned, setIncludeUnowned] = useState(saved.includeUnowned);

  useEffect(() => {
    writeViewState("purchases.summary", { year, includeUnowned });
  }, [year, includeUnowned]);
  const [reload, setReload] = useState(0);
  const [fetching, setFetching] = useState(false);
  const [fetchMessage, setFetchMessage] = useState("");
  const giftProgress = activeJob(progressBoard, GIFT_PRICE_JOB);

  useEffect(() => {
    let alive = true;
    void api.purchaseSummary(year).then(
      (next) => {
        if (alive) setSummary(next);
      },
      (err: unknown) => {
        if (alive) fail(errorText(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [year, changes, reload, fail]);

  useEffect(() => {
    let alive = true;
    let stop = () => {};
    void listenProgress((progress) => {
      if (alive && progress.job === GIFT_PRICE_JOB) setFetchMessage(progress.message);
    }).then((unlisten) => {
      if (!alive) unlisten();
      else stop = unlisten;
    });
    return () => {
      alive = false;
      stop();
    };
  }, []);

  async function fetchGiftPrices(refresh: boolean) {
    setFetching(true);
    setFetchMessage("");
    try {
      const report = await api.fetchReceivedGiftPrices(refresh);
      const parts = [`${report.checked} 件の価格を確認しました`];
      if (report.unknown > 0) parts.push(`${report.unknown} 件は年齢制限か公開終了で価格が分かりません`);
      if (report.failed > 0) parts.push(`${report.failed} 件は読めませんでした`);
      if (report.notice) fail(`${parts.join("。")}。${report.notice}`);
      else notify(`もらったギフトの${parts.join("。")}`);
    } catch (err) {
      fail(errorText(err));
    } finally {
      setFetching(false);
      setReload((value) => value + 1);
    }
  }

  if (!summary) return <p className="meta">読み込み中</p>;
  const prices = summary.showPrices;
  const received = summary.receivedIncluded && summary.receivedItems > 0;
  const busy = fetching || summary.receivedRunning || giftProgress !== null;
  const shownFetchMessage = giftProgress?.message || fetchMessage || "もらったギフトの価格を確認しています";
  const visibleGroups = summary.groups.filter((group) => includeUnowned || group.kind !== "avatar" || group.owned);
  const largest = Math.max(1, ...visibleGroups.map((group) => (prices ? group.amountYen : group.items)));
  return (
    <div className="purchase-summary">
      <div className="purchase-filters">
        <label className="field">
          <span>期間</span>
          <select value={year ?? ""} onChange={(event) => setYear(event.target.value ? Number(event.target.value) : null)}>
            <option value="">全期間</option>
            {summary.years.map((value) => (
              <option key={value} value={String(value)}>
                {value}年
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="check-row"><input type="checkbox" checked={includeUnowned} onChange={e => setIncludeUnowned(e.target.checked)} />未所持アバターも表示する</label>
      <p className="meta">複数アバター対応の購入額は専用の枠に1回だけ数えます。対応版未設定は別枠です。上部の合計は全購入を含みます。</p>
      <dl className="purchase-totals">
        <div>
          <dt>注文</dt>
          <dd>{summary.orders} 件</dd>
        </div>
        <div>
          <dt>商品</dt>
          <dd>{summary.items} 件</dd>
        </div>
        {prices && (
          <div>
            <dt>商品代金と BOOST の合計</dt>
            <dd>{formatYen(summary.totalYen)}</dd>
          </div>
        )}
        {summary.giftItems > 0 && (
          <div>
            <dt>うち贈ったギフト</dt>
            <dd>
              {summary.giftItems} 件{prices ? `・${formatYen(summary.giftYen)}` : ""}
            </dd>
          </div>
        )}
        {received && (
          <div>
            <dt>もらったギフト <span className="label-detail">現在の価格</span></dt>
            <dd>
              {summary.receivedItems} 件{prices ? `・${formatYen(summary.receivedYen)}` : ""}
            </dd>
          </div>
        )}
      </dl>
      {received && prices && (
        <div className="purchase-received">
          <p className="meta">
            もらったギフトは贈り主が払った額が分からないため、BOOTH の今の価格で数え、上の購入額には足しません。
            {summary.receivedUncheckedItems > 0 && ` 価格をまだ確認していない商品が ${summary.receivedUncheckedItems} 件あります。`}
            {summary.receivedUnknownItems > 0 && ` 年齢制限・公開終了・バリエーションが決まらないため価格が分からない商品が ${summary.receivedUnknownItems} 件あります。`}
          </p>
          <div className="row-actions">
            {summary.receivedUncheckedItems > 0 && (
              <button className="button primary" type="button" disabled={busy} onClick={() => void fetchGiftPrices(false)}>
                今の価格を取得
              </button>
            )}
            <button className="button secondary" type="button" disabled={busy} onClick={() => void fetchGiftPrices(true)}>
              価格を取り直す
            </button>
          </div>
          {busy && (
            <div className="purchase-progress inline-progress" role="status">
              <p className="meta">{shownFetchMessage}</p>
              <ProgressTrack
                current={giftProgress?.current ?? 0}
                total={giftProgress?.total ?? 0}
                state={giftProgress?.state}
                label={shownFetchMessage}
              />
            </div>
          )}
        </div>
      )}
      {!summary.receivedIncluded && <p className="meta">もらったギフトは受け取った日が分からないため、全期間のときだけ数えます。</p>}
      {summary.groups.length === 0 ? (
        <p className="empty">この期間の購入はありません。</p>
      ) : visibleGroups.length === 0 ? (
        <div className="empty">
          <p>所持しているアバターに当てはまる購入がありません。未所持アバターを含めると表示されます。</p>
          <div className="row-actions">
            <button className="button secondary" type="button" onClick={() => setIncludeUnowned(true)}>
              未所持アバターも表示する
            </button>
          </div>
        </div>
      ) : (
        <table className="purchase-summary-table">
          <thead>
            <tr>
              <th scope="col">アバター</th>
              <th scope="col">商品</th>
              {prices && <th scope="col">金額</th>}
              {received && <th scope="col">もらったギフト</th>}
              {received && prices && <th scope="col">今の価格</th>}
            </tr>
          </thead>
          <tbody>
            {visibleGroups.map((group) => {
              const value = prices ? group.amountYen : group.items;
              return (
                <tr
                  key={group.key}
                  {...contextMenuProps(
                    menu,
                    () => [
                      group.items > 0 && {
                        label: "この枠の購入履歴を見る",
                        restoreFocus: false,
                        onSelect: () => {
                          window.location.hash = purchasesHref("history", group.key, year);
                        },
                      },
                      group.kind === "avatar" && Boolean(group.avatarId) && {
                        label: "アバター詳細を開く",
                        restoreFocus: false,
                        onSelect: () => {
                          window.location.hash = `#/avatar/${encodeURIComponent(group.avatarId!)}`;
                        },
                      },
                      (group.items > 0 || (group.kind === "avatar" && Boolean(group.avatarId))) && { kind: "separator" },
                      {
                        label: "枠名をコピー",
                        onSelect: () => copyWithFeedback(group.label, "枠名をコピーしました", notify, fail),
                      },
                    ],
                    { label: `${group.label} の操作` },
                  )}
                >
                  <th scope="row">
                    {group.items > 0 ? (
                      <a href={purchasesHref("history", group.key, year)} title="この枠の購入を履歴で見る">
                        {group.label}
                      </a>
                    ) : (
                      group.label
                    )}
                    {group.kind === "avatar" && group.avatarId && (
                      <a
                        className="purchase-avatar-detail-link"
                        href={`#/avatar/${encodeURIComponent(group.avatarId)}`}
                        title={`${group.label} のアバター詳細を開く`}
                      >
                        アバター詳細
                      </a>
                    )}
                    {group.kind === "avatar" && !group.owned && <span className="meta"> 未所持</span>}
                    {group.bodyItems > 0 && <span className="meta"> 本体を含む</span>}
                    <span className="purchase-bar" aria-hidden="true" style={{ width: `${Math.round((value / largest) * 100)}%` }} />
                  </th>
                  <td>{group.items > 0 ? `${group.items} 件` : "—"}</td>
                  {prices && (
                    <td>
                      {group.items > 0 ? formatYen(group.amountYen) : "—"}
                      {group.unknownAmountItems > 0 && <span className="meta"> 金額不明 {group.unknownAmountItems} 件</span>}
                    </td>
                  )}
                  {received && <td>{group.receivedItems > 0 ? `${group.receivedItems} 件` : "—"}</td>}
                  {received && prices && (
                    <td>
                      {group.receivedItems > group.receivedUnknownItems ? formatYen(group.receivedYen) : "—"}
                      {group.receivedUnknownItems > 0 && <span className="meta"> 価格不明 {group.receivedUnknownItems} 件</span>}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <p className="meta">
        ワールドと汎用品はそれぞれの枠に数えます。「対応版未設定」は対応先が登録されていて購入した対応版を判別できない商品、
        「分類なし」はアバター別の集計先が決まっていない商品です。分類を直すと集計も変わります。
        贈ったギフトはアバター別に入れません。送料と手数料は含みません。
        {summary.unknownAmountItems > 0 && prices && ` 金額がまだ分からない商品が ${summary.unknownAmountItems} 件あります。`}
        {summary.receivedIncluded && summary.receivedItems === 0 &&
          " BOOTH のライブラリの「ギフト」にある商品は、ライブラリをすべて取り込み直すと、もらったギフトとして数えます。"}
      </p>
    </div>
  );
}

export function PurchasesPage({ view, group, year }: { view: PurchaseView; group?: string; year?: number | null }) {
  const { revision, notify, fail, builtinBrowser, refresh, progressBoard, boothAccounts } = useShell();
  const [changes, bump] = useChanges();
  const [status, setStatus] = useState<PurchaseStatus | null>(null);
  const [extensionConnected, setExtensionConnected] = useState(false);
  const [starting, setStarting] = useState(false);
  const [message, setMessage] = useState("");
  const walkProgress = activeJob(progressBoard, JOB);
  const multiAccounts = (boothAccounts?.accounts.length ?? 0) > 1;
  const activeAccount =
    boothAccounts?.accounts.find((slot) => slot.id === boothAccounts.defaultAccountId) ??
    boothAccounts?.accounts[0] ??
    null;

  useEffect(() => {
    let alive = true;
    void api.purchaseStatus().then(
      (next) => {
        if (alive) setStatus(next);
      },
      (err: unknown) => {
        if (alive) fail(errorText(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [changes, revision, fail]);

  useEffect(() => {
    let alive = true;
    let stop = () => {};
    void listenProgress((progress) => {
      if (!alive || progress.job !== JOB) return;
      setMessage(progress.message);
      if (progress.state !== "running") bump();
    }).then((unlisten) => {
      if (!alive) unlisten();
      else stop = unlisten;
    });
    return () => {
      alive = false;
      stop();
    };
  }, [bump]);

  useEffect(() => {
    let alive = true;
    let stop = () => {};
    void api.integrationStatus().then(
      (next) => {
        if (alive) setExtensionConnected(Boolean(next.extensionBridgeConnected));
      },
      () => undefined,
    );
    void listenExtensionBridgeChanged((connected) => {
      if (alive) setExtensionConnected(connected);
    }).then((unlisten) => {
      if (!alive) unlisten();
      else stop = unlisten;
    });
    return () => {
      alive = false;
      stop();
    };
  }, [revision]);

  const canRead = builtinBrowser || extensionConnected;
  const running = starting || Boolean(status?.running) || walkProgress !== null;
  const walkMessage = walkProgress?.message || message || "購入履歴を読み込んでいます";

  /** `forceFull` は「最初から読み直す」。前回最後まで読んだ印があっても、一覧を最後のページまで読む。 */
  async function read(forceFull = false) {
    setStarting(true);
    setMessage("");
    try {
      const report = await api.importBoothPurchases({ forceFull, accountId: activeAccount?.id });
      const counts = walkSummary(report);
      if (report.notice) fail(`${counts}。${report.notice}`);
      else if (report.cancelled) notify(`中止しました。${counts}`);
      else notify(`購入履歴を読み込みました。${counts}`);
    } catch (err) {
      fail(errorText(err));
    } finally {
      setStarting(false);
      bump();
      refresh();
    }
  }

  async function togglePrices(show: boolean) {
    try {
      await api.setPurchaseShowPrices(show);
      bump();
    } catch (err) {
      fail(errorText(err));
    }
  }

  const empty = status != null && status.orders === 0;
  return (
    <section className="purchases-page">
      <div className="page-head">
        <div>
          <h1>購入履歴</h1>
          <p className="meta">
            BOOTH で購入した注文を、新しい順に並べます。
            {status?.lastReadAt ? ` 最後に読み込んだ日時: ${formatReadAt(status.lastReadAt)}` : ""}
            {!builtinBrowser && !extensionConnected && status && !empty
              ? " Chrome / Edge を開くと、上の「購入履歴を読み込む」から更新できます。"
              : ""}
          </p>
        </div>
        <div className="row-actions">
          {status && !empty && (
            <label className="switch-label purchase-price-toggle" id="purchase-show-prices">
              <input type="checkbox" role="switch" checked={status.showPrices} onChange={(event) => void togglePrices(event.target.checked)} />
              <span>金額を表示</span>
            </label>
          )}
          {builtinBrowser && multiAccounts && activeAccount && (
            <span className="account-tag" title="読み込み対象のアカウント（左下のメニューから切り替えられます）">
              <span className="account-color-dot" data-account-color={activeAccount.color} aria-hidden="true" />
              <span>{activeAccount.name}</span>
            </span>
          )}
          {/* 読み込み済みなら閲覧が主役なので、読み込みは副操作の見た目にする。 */}
          <button
            id="purchase-read"
            className={empty ? "button primary" : "button secondary"}
            type="button"
            disabled={running || !canRead}
            title={!canRead ? "Chrome / Edge を開くとアプリから直接読み込めます" : undefined}
            onClick={() => void read()}
          >
            購入履歴を読み込む
          </button>
          {!empty && (
            <button
              id="purchase-read-full"
              className="button secondary"
              type="button"
              disabled={running || !canRead}
              title={
                !canRead
                  ? "Chrome / Edge を開くとアプリから直接読み込めます"
                  : "前回の続きからではなく、購入履歴の一覧を最後のページまで読み直します"
              }
              onClick={() => void read(true)}
            >
              最初から読み直す
            </button>
          )}
          {running && (
            <button className="button secondary" type="button" onClick={() => void api.cancelBoothPurchases().catch((err) => fail(errorText(err)))}>
              中止
            </button>
          )}
        </div>
      </div>
      {running && (
        <div className="purchase-progress inline-progress" role="status">
          <p className="meta">{walkMessage}</p>
          <ProgressTrack
            current={walkProgress?.current ?? 0}
            total={walkProgress?.total ?? 0}
            state={walkProgress?.state}
            label={walkMessage}
          />
        </div>
      )}
      {!status ? (
        <p className="meta">読み込み中</p>
      ) : empty && !running ? (
        <PurchaseGuide builtinBrowser={builtinBrowser} extensionConnected={extensionConnected} />
      ) : (
        <>
          <nav className="tabs" aria-label="購入履歴の表示">
            <a className={view === "history" ? "tab active" : "tab"} href={purchasesHref("history")} aria-current={view === "history" ? "page" : undefined}>
              履歴
            </a>
            <a className={view === "summary" ? "tab active" : "tab"} href={purchasesHref("summary")} aria-current={view === "summary" ? "page" : undefined}>
              アバター別
            </a>
          </nav>
          {status.pendingDetails > 0 && !running && (
            <p className="meta purchase-pending">
              詳細をまだ読んでいない注文が {status.pendingDetails} 件あります。
              {canRead
                ? "「購入履歴を読み込む」で読み込みます。"
                : "Chrome / Edge を開いて「購入履歴を読み込む」を押すと読み込みます。"}
            </p>
          )}
          {view === "summary" ? (
            <PurchaseSummaryView changes={changes} />
          ) : (
            <PurchaseHistoryView initialGroup={group} initialYear={year} changes={changes} onChanged={bump} />
          )}
        </>
      )}
    </section>
  );
}
