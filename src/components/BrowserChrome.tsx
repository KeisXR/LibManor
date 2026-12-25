import { createPortal } from "react-dom";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  isTauri,
  listenBrowserControlEvents,
} from "../api";
import { applyBrowserState, useBrowserSnapshot } from "../browserStore";
import { loadProductName } from "../desktopProduct";
import type { BrowserAction, BrowserBookmark, BrowserState } from "../types";
import { errorText } from "../ui";
import { tabKeyTarget } from "../keyboard";
import { readableAddress } from "../browserAddress";
import { NOTICE_DURATION_MS } from "../notice";
import { BrowserTitleBar } from "./BrowserTitleBar";
import {
  ArrowGlyph,
  CloseGlyph,
  DockGlyph,
  HomeGlyph,
  MoreGlyph,
  PlusGlyph,
  PopOutGlyph,
  ReloadGlyph,
  StarGlyph,
  StopGlyph,
} from "./glyphs";

const HOME = "https://accounts.booth.pm/library";
const emptyState: BrowserState = {
  open: false,
  tabs: [],
  activeId: null,
  hosts: [],
  bookmarks: [],
  busy: false,
  host: null,
  panelSupported: false,
};
type BookmarkEdit = { originalUrl: string | null; title: string; url: string };

/**
 * Reusable controls for the separate browser window (default), the browser page (`embedded`)
 * and the right panel (`panel`, which is embedded too). The pages themselves are native views
 * that the app places next to these controls.
 */

/** 年齢確認のページか。Rust の `library_walk::is_age_gate` と同じく、`r18` は区切りに挟まれたときだけ見る。 */
function isAgeGate(path: string, query: string): boolean {
  const haystack = `${path}?${query}`;
  if (/age_verification|age-verification|age_check/.test(haystack)) return true;
  return /(^|[^a-z0-9])r-?18($|[^a-z0-9])/.test(haystack);
}

const NOT_ITEM_HOSTS = new Set(["accounts.booth.pm", "checkout.booth.pm", "manage.booth.pm"]);

/** 「インポート」を押せるページ。Rust の `browser::page_for_import` と同じ範囲（ライブラリか商品ページ 1 件）。 */
export function importablePage(href: string): boolean {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
  if (host !== "booth.pm" && !host.endsWith(".booth.pm")) return false;
  const path = url.pathname.toLowerCase();
  const query = url.search.replace(/^\?/, "").toLowerCase();
  if (isAgeGate(path, query)) return false;
  if (path.includes("/library")) return true;
  if (NOT_ITEM_HOSTS.has(host)) return false;
  return /^\/(?:(?:ja|en|ko|zh-cn|zh-tw)\/)?items\/\d{4,12}\/?$/.test(path);
}

export function BrowserChrome({
  embedded: embeddedProp = false,
  panel = false,
  hostId,
  showPageTabs = !panel,
  onImported,
}: {
  embedded?: boolean;
  /** Shown in the main window's right panel, above the docked pages. */
  panel?: boolean;
  /** Limit controls to one panel or window. The right panel passes "panel". */
  hostId?: string;
  /** The right panel draws page tabs in its own strip, so this row stays hidden there. */
  showPageTabs?: boolean;
  onImported?: () => void;
}) {
  const embedded = embeddedProp || panel;
  // One shared, numbered copy per window (src/browserStore.ts): no separate polling per control.
  const { state: stored, error: loadError } = useBrowserSnapshot({ poll: true });
  const state = stored ?? emptyState;
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState<{ id: number; text: string } | null>(null);
  const messageSeq = useRef(0);
  const flashMessage = useCallback((text: string) => {
    setMessage({ id: ++messageSeq.current, text });
  }, []);
  const [address, setAddress] = useState("");
  const [addressFocused, setAddressFocused] = useState(false);
  const [edit, setEdit] = useState<BookmarkEdit | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const controls = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLDivElement>(null);
  const morePopover = useRef<HTMLDivElement>(null);
  const editingAddress = useRef(false);
  // 矢印キーで選んだタブ。選択の反映で並びが描き直されても、そのタブにフォーカスを戻す。
  const focusTab = useRef<string | null>(null);
  const activeId = useRef<string | null>(null);
  const alive = useRef(false);
  const scopedHost = hostId ?? new URLSearchParams(window.location.search).get("browserHost") ?? undefined;
  const host = scopedHost ? state.hosts.find((item) => item.id === scopedHost) : undefined;
  const pageTabs = host ? state.tabs.filter((tab) => tab.hostId === host.id) : state.tabs;
  const selectedId = host?.activeId ?? state.activeId;
  const active = pageTabs.find((tab) => tab.id === selectedId) ?? state.tabs.find((tab) => tab.id === selectedId);
  const disabled = working || state.busy;
  const zoom = active?.zoomFactor ?? 1;
  const statusMessage = error || message?.text || loadError || (state.busy
    ? "インポートまたはダウンロード中"
    : active?.loading ? "読み込み中…"
      : !state.open ? "ブラウザを開くか、URLを入力してください" : "");
  const bookmarked = state.bookmarks.find((item) => item.url === active?.url);
  const canImport = Boolean(active && importablePage(active.url));

  useEffect(() => {
    alive.current = true;
    let cancelled = false;
    let stopControls = () => {};
    if (!embedded)
      void listenBrowserControlEvents(() => {
        input.current?.focus();
        input.current?.select();
      }, setError).then((stop) => {
        if (!cancelled) stopControls = stop;
        else stop();
      });
    if (!embedded) {
      void loadProductName();
      document.body.classList.add("browser-toolbar-window");
    }
    return () => {
      cancelled = true;
      alive.current = false;
      stopControls();
      if (!embedded) document.body.classList.remove("browser-toolbar-window");
    };
  }, [embedded]);

  useEffect(() => {
    if (!message) return;
    const { id } = message;
    const timer = window.setTimeout(() => {
      setMessage((current) => (current?.id === id ? null : current));
    }, NOTICE_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [message]);

  useEffect(() => {
    const switched = activeId.current !== (active?.id ?? null);
    activeId.current = active?.id ?? null;
    if (switched || !editingAddress.current) setAddress(active?.url ?? "");
    if (switched) setEdit(null);
  }, [active?.id, active?.url]);

  useEffect(() => {
    const id = focusTab.current;
    if (!id || id !== selectedId) return;
    focusTab.current = null;
    const node = document.getElementById(`browser-page-tab-${id}`);
    if (node && document.activeElement !== node) node.focus();
  }, [selectedId, working]);

  useEffect(() => {
    if (!moreOpen) return;
    const onPointer = (event: PointerEvent) => {
      if (!moreRef.current?.contains(event.target as Node) && !morePopover.current?.contains(event.target as Node)) setMoreOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setMoreOpen(false);
      moreRef.current?.querySelector<HTMLButtonElement>(".browser-more-button")?.focus();
    };
    const close = () => setMoreOpen(false);
    window.addEventListener("resize", close);
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("resize", close);
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [moreOpen]);

  useEffect(() => {
    controls.current
      ?.querySelector('[role="tab"][aria-selected="true"]')
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [selectedId]);

  useEffect(() => {
    if (
      embedded ||
      !isTauri() ||
      !controls.current ||
      typeof ResizeObserver === "undefined"
    )
      return;
    let previous = 0;
    const observer = new ResizeObserver(() => {
      const height = Math.max(1, Math.ceil(controls.current!.getBoundingClientRect().height));
      if (height !== previous) {
        previous = height;
        void api
          .browserAction({ kind: "toolbarHeight", height, hostId: scopedHost })
          .catch((err) => setError(errorText(err)));
      }
    });
    observer.observe(controls.current);
    return () => observer.disconnect();
  }, [embedded, scopedHost]);

  const action = useCallback(async (command: BrowserAction) => {
    const hostIdForCommand = scopedHost;
    const tabId = active?.id;
    let targeted = command;
    if (command.kind === "newTab") targeted = { ...command, hostId: command.hostId ?? hostIdForCommand };
    else if (command.kind === "navigate" || command.kind === "back" || command.kind === "forward" || command.kind === "reload" || command.kind === "stop" || command.kind === "zoom")
      targeted = { ...command, hostId: command.hostId ?? hostIdForCommand, tabId: command.tabId ?? tabId };
    else if (command.kind === "toolbarHeight" || command.kind === "dock")
      targeted = { ...command, hostId: command.hostId ?? hostIdForCommand };
    setWorking(true);
    setError("");
    setMessage(null);
    try {
      // The result is numbered like every state, so a slower read cannot put the old one back.
      applyBrowserState(await api.browserAction(targeted));
      if (alive.current) {
        if (command.kind === "newTab")
          window.setTimeout(() => {
            input.current?.focus();
            input.current?.select();
          }, 0);
      }
    } catch (err) {
      if (alive.current) setError(errorText(err));
    } finally {
      if (alive.current) setWorking(false);
    }
  }, [active?.id, scopedHost]);

  useEffect(() => {
    // Native accelerators also work when an external tab has keyboard focus.
    if (!embedded && isTauri()) return;
    function shortcut(event: KeyboardEvent) {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || disabled) return;
      // In the right panel the rest of the app keeps its keys; only focus in these controls counts.
      if (panel && !controls.current?.contains(document.activeElement)) return;
      if (active && ["+", "=", "-", "0"].includes(event.key)) {
        event.preventDefault();
        void action({ kind: "zoom", action: event.key === "0" ? "reset" : event.key === "-" ? "out" : "in" });
      }
      if (event.key.toLowerCase() === "l") {
        event.preventDefault();
        input.current?.focus();
        input.current?.select();
      }
      if (event.key.toLowerCase() === "t") {
        event.preventDefault();
        void action({ kind: "newTab" });
      }
      if (event.key.toLowerCase() === "w" && active?.id) {
        event.preventDefault();
        void action({ kind: "closeTab", tabId: active.id });
      }
      if (event.key.toLowerCase() === "r" && active?.id) {
        event.preventDefault();
        void action({ kind: "reload" });
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [action, disabled, active?.id, embedded, panel]);

  async function saveBookmark() {
    if (!edit) return;
    setWorking(true);
    setError("");
    try {
      applyBrowserState(
        await api.saveBrowserBookmark(edit.originalUrl, edit.title, edit.url),
      );
      setEdit(null);
      flashMessage("ブックマークを保存しました");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setWorking(false);
    }
  }
  async function deleteBookmark() {
    if (!edit?.originalUrl) return;
    setWorking(true);
    setError("");
    try {
      applyBrowserState(await api.deleteBrowserBookmark(edit.originalUrl));
      setEdit(null);
      flashMessage("ブックマークを削除しました");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setWorking(false);
    }
  }
  function editBookmark(bookmark: BrowserBookmark) {
    setEdit({ originalUrl: bookmark.url, ...bookmark });
  }

  async function importPage() {
    setWorking(true);
    setError("");
    try {
      const result = await api.importBoothPage();
      flashMessage(`${result.inserted} 件追加、${result.updated} 件更新しました`);
      onImported?.();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setWorking(false);
    }
  }

  return (
    <div
      className={panel ? "browser-chrome embedded panel" : embedded ? "browser-chrome embedded" : "browser-chrome"}
      ref={controls}
    >
      {showPageTabs && <BrowserTitleBar embedded={embedded} onError={setError}>
        <div
          className="browser-tabs"
          data-tauri-drag-region={embedded ? undefined : "false"}
          role="tablist"
          aria-label="ブラウザのタブ"
        >
          {pageTabs.map((tab, index) => {
            const selected = tab.id === selectedId;
            // キーボードでは選択中のタブだけに止まる（矢印キーで移る）。選択が無ければ先頭。
            const tabStop = selected || (index === 0 && !pageTabs.some((page) => page.id === selectedId));
            return (
            <div
              className={
                selected ? "browser-tab active" : "browser-tab"
              }
              data-account-color={tab.accountColor || undefined}
              key={tab.id}
            >
              <button
                type="button"
                role="tab"
                id={`browser-page-tab-${tab.id}`}
                aria-selected={selected}
                tabIndex={tabStop ? 0 : -1}
                // 選択の処理中も disabled にしない。disabled にするとブラウザがフォーカスを外し、
                // 続けて押した矢印キーが届かなくなる。処理中の操作は下で無視する。
                aria-disabled={disabled || undefined}
                title={tab.accountName ? `${tab.accountName} — ${tab.url}` : tab.url}
                onClick={() => {
                  if (!disabled) void action({ kind: "selectTab", tabId: tab.id });
                }}
                onKeyDown={(event) => {
                  const target = tabKeyTarget(event.key, index, pageTabs.length);
                  if (target === null) return;
                  event.preventDefault();
                  if (disabled) return;
                  const next = pageTabs[target];
                  if (!next) return;
                  // 選択と一緒にフォーカスも移す。移らないと次の矢印キーが元のタブから数え直す。
                  focusTab.current = next.id;
                  document.getElementById(`browser-page-tab-${next.id}`)?.focus();
                  if (next.id !== selectedId) void action({ kind: "selectTab", tabId: next.id });
                }}
              >
                {tab.accountColor && (
                  <span className="account-color-dot" data-account-color={tab.accountColor} aria-hidden="true" />
                )}
                {tab.loading && <span className="browser-tab-loading" aria-hidden="true" />}
                <span className="browser-tab-title">{tab.title || "新しいタブ"}</span>
              </button>
              <button
                className="browser-tab-close"
                type="button"
                tabIndex={selected ? 0 : -1}
                disabled={disabled}
                aria-label={`${tab.title || "このページ"}のタブを閉じる`}
                title="タブを閉じる"
                onClick={() => void action({ kind: "closeTab", tabId: tab.id })}
              >
                <CloseGlyph />
              </button>
            </div>
            );
          })}
        </div>
        <button
          className="browser-icon browser-new-tab"
          type="button"
          disabled={disabled || pageTabs.length >= 20}
          aria-label="新しいタブ"
          title="新しいタブ"
          onClick={() => void action({ kind: "newTab" })}
        >
          <PlusGlyph />
        </button>
      </BrowserTitleBar>}
      <div className="browser-navigation">
        <div className="browser-nav-group" role="group" aria-label="ページの移動">
          <button
            className="browser-icon"
            type="button"
            disabled={disabled || !active?.canGoBack}
            aria-label="戻る"
            title="戻る"
            onClick={() => void action({ kind: "back" })}
          >
            <ArrowGlyph direction="back" />
          </button>
          <button
            className="browser-icon"
            type="button"
            disabled={disabled || !active?.canGoForward}
            aria-label="進む"
            title="進む"
            onClick={() => void action({ kind: "forward" })}
          >
            <ArrowGlyph direction="forward" />
          </button>
          <span className="browser-nav-group-sep" aria-hidden="true" />
          <button
            className="browser-icon"
            type="button"
            disabled={disabled || !active}
            aria-label={active?.loading ? "読み込みを停止" : "再読み込み"}
            title={active?.loading ? "読み込みを停止" : "再読み込み"}
            onClick={() =>
              void action({ kind: active?.loading ? "stop" : "reload" })
            }
          >
            {active?.loading ? <StopGlyph /> : <ReloadGlyph />}
          </button>
        </div>
        <button
          className="browser-icon browser-home"
          type="button"
          disabled={disabled}
          aria-label="購入ライブラリを開く"
          title="購入ライブラリ"
          onClick={() => void action({ kind: "navigate", url: HOME })}
        >
          <HomeGlyph />
        </button>
        <form
          className="browser-address"
          onSubmit={(event) => {
            event.preventDefault();
            editingAddress.current = false;
            input.current?.blur();
            void action({ kind: "navigate", url: address });
          }}
        >
          <input
            aria-label="アドレスバー"
            ref={input}
            // 編集していないときは https:// を省き、狭い欄でもホスト名を読めるようにする。
            value={addressFocused ? address : readableAddress(address)}
            title={address || undefined}
            placeholder="URLを入力"
            spellCheck={false}
            autoComplete="off"
            onFocus={(event) => {
              editingAddress.current = true;
              setAddressFocused(true);
              const field = event.currentTarget;
              setTimeout(() => field.select(), 0);
            }}
            onBlur={() => {
              editingAddress.current = false;
              setAddressFocused(false);
            }}
            onChange={(event) => setAddress(event.target.value)}
          />
          <button
            type="submit"
            disabled={disabled || !address.trim()}
            aria-label="入力したURLを開く"
          >
            開く
          </button>
        </form>
        <button
          className="browser-icon"
          type="button"
          disabled={working || !active}
          aria-label={
            bookmarked ? "ブックマークを編集" : "このページをブックマーク"
          }
          title={bookmarked ? "ブックマークを編集" : "このページをブックマーク"}
          onClick={() =>
            bookmarked
              ? editBookmark(bookmarked)
              : setEdit({
                  originalUrl: null,
                  title: active?.title ?? "",
                  url: active?.url ?? "",
                })
          }
        >
          <StarGlyph filled={Boolean(bookmarked)} />
        </button>
        {(!embedded || panel) && (
          <button
            className="browser-import"
            type="button"
            disabled={disabled || !canImport}
            title="このページをインポート（ライブラリ・商品ページ）"
            onClick={() => void importPage()}
          >
            インポート
          </button>
        )}
        {panel && (
          <button
            className="browser-icon browser-host-toggle"
            type="button"
            disabled={working}
            aria-label="別ウィンドウで開く"
            title="別ウィンドウで開く"
            onClick={() => void action({ kind: "undock" })}
          >
            <PopOutGlyph />
          </button>
        )}
        {!embedded && state.panelSupported && (
          <button
            className="browser-icon browser-host-toggle"
            type="button"
            disabled={working}
            aria-label="パネルに戻す"
            title="アプリの右パネルに戻す"
            onClick={() => void action({ kind: "dock", area: null })}
          >
            <DockGlyph />
          </button>
        )}
        {embedded && (
          <div className="browser-more" ref={moreRef}>
            <button
              className="browser-icon browser-more-button"
              type="button"
              aria-label="ブラウザのメニュー"
              title="ブラウザのメニュー"
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((value) => !value)}
            >
              <MoreGlyph />
            </button>
            {moreOpen && (() => {
              const rect = moreRef.current?.getBoundingClientRect();
              const viewWidth = typeof window !== "undefined" && Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : 1280;
              const rightEdge = rect && Number.isFinite(rect.right) ? rect.right : viewWidth;
              const bottomEdge = rect && Number.isFinite(rect.bottom) ? rect.bottom : 40;
              return createPortal(
                <div ref={morePopover} className="account-popover browser-more-popover" role="menu" aria-label="ブラウザのメニュー"
                  style={{ top: bottomEdge + 6, right: Math.max(8, viewWidth - rightEdge) }}>
                <div className="browser-more-row" role="group" aria-label="ズーム">
                  <span className="browser-more-label">ズーム</span>
                  <div className="browser-more-zoom">
                    <div className="browser-more-zoom-pill">
                      <button
                        type="button"
                        disabled={disabled || !active || zoom <= 0.25}
                        aria-label="ページを縮小"
                        title="縮小 (Ctrl/Cmd −)"
                        onClick={() => void action({ kind: "zoom", action: "out" })}
                      >
                        −
                      </button>
                      <span className="browser-more-zoom-value">{Math.round(zoom * 100)}%</span>
                      <button
                        type="button"
                        disabled={disabled || !active || zoom >= 5}
                        aria-label="ページを拡大"
                        title="拡大 (Ctrl/Cmd ＋)"
                        onClick={() => void action({ kind: "zoom", action: "in" })}
                      >
                        +
                      </button>
                    </div>
                    <button
                      type="button"
                      className="browser-icon browser-more-zoom-reset"
                      disabled={disabled || !active || Math.round(zoom * 100) === 100}
                      aria-label="表示倍率を100%に戻す"
                      title="100%に戻す (Ctrl/Cmd 0)"
                      onClick={() => void action({ kind: "zoom", action: "reset" })}
                    >
                      <ReloadGlyph />
                    </button>
                  </div>
                </div>
                <div className="browser-more-sep" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  disabled={disabled}
                  onClick={() => {
                    setMoreOpen(false);
                    void action({ kind: "navigate", url: HOME });
                  }}
                >
                  購入ライブラリを開く
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={working || !active}
                  onClick={() => {
                    setMoreOpen(false);
                    if (bookmarked) editBookmark(bookmarked);
                    else
                      setEdit({
                        originalUrl: null,
                        title: active?.title ?? "",
                        url: active?.url ?? "",
                      });
                  }}
                >
                  {bookmarked ? "ブックマークを編集…" : "このページをブックマーク…"}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={disabled || !canImport}
                  onClick={() => {
                    setMoreOpen(false);
                    void importPage();
                  }}
                >
                  このページをインポート <span className="label-detail">ライブラリ・商品ページ</span>
                </button>
                {panel && (
                  <>
                    <div className="browser-more-sep" role="separator" />
                    <button
                      type="button"
                      role="menuitem"
                      disabled={working}
                      onClick={() => {
                        setMoreOpen(false);
                        void action({ kind: "undock" });
                      }}
                    >
                      別ウィンドウで開く
                    </button>
                  </>
                )}
              </div>, document.body
              );
            })()}
          </div>
        )}
      </div>
      <div className="browser-tools">
        <div className="browser-bookmarks" aria-label="ブックマークバー">
          {state.bookmarks.map((bookmark) => (
            <span className="browser-bookmark" key={bookmark.url}>
              <button
                type="button"
                title={bookmark.url}
                disabled={disabled}
                onClick={(event) =>
                  void action(
                    event.ctrlKey || event.metaKey
                      ? { kind: "newTab", url: bookmark.url }
                      : { kind: "navigate", url: bookmark.url },
                  )
                }
                onAuxClick={(event) => {
                  if (event.button === 1) {
                    event.preventDefault();
                    void action({ kind: "newTab", url: bookmark.url });
                  }
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  editBookmark(bookmark);
                }}
              >
                {bookmark.title}
              </button>
              <button
                className="bookmark-edit"
                type="button"
                aria-label={`${bookmark.title}を編集`}
                title="ブックマークを編集"
                onClick={() => editBookmark(bookmark)}
              >
                ⋯
              </button>
            </span>
          ))}
          {state.bookmarks.length === 0 && (
            <span className="meta">☆ からブックマークを追加できます</span>
          )}
        </div>
        <div className="browser-zoom" role="group" aria-label="ページの表示倍率">
          <button type="button" disabled={disabled || !active || zoom <= 0.25}
            aria-label="ページを縮小" title="縮小 (Ctrl/Cmd −)"
            onClick={() => void action({ kind: "zoom", action: "out" })}>−</button>
          <button type="button" className="browser-zoom-reset" disabled={disabled || !active}
            aria-label="表示倍率を100%に戻す" title="100%に戻す (Ctrl/Cmd 0)"
            onClick={() => void action({ kind: "zoom", action: "reset" })}>{Math.round(zoom * 100)}%</button>
          <button type="button" disabled={disabled || !active || zoom >= 5}
            aria-label="ページを拡大" title="拡大 (Ctrl/Cmd ＋)"
            onClick={() => void action({ kind: "zoom", action: "in" })}>+</button>
        </div>
      </div>
      {edit && (
        <form
          className="browser-bookmark-editor"
          aria-label="ブックマークの編集"
          onSubmit={(event) => {
            event.preventDefault();
            void saveBookmark();
          }}
        >
          <label>
            <span>名前</span>
            <input
              aria-label="ブックマーク名"
              value={edit.title}
              onChange={(event) =>
                setEdit({ ...edit, title: event.target.value })
              }
              maxLength={100}
            />
          </label>
          <label>
            <span>URL</span>
            <input
              aria-label="ブックマークURL"
              value={edit.url}
              onChange={(event) =>
                setEdit({ ...edit, url: event.target.value })
              }
              maxLength={4096}
            />
          </label>
          <div className="row-actions">
            <button className="button primary" type="submit" disabled={working}>
              保存
            </button>
            {edit.originalUrl && (
              <button
                className="button"
                type="button"
                disabled={working}
                onClick={() => void deleteBookmark()}
              >
                削除
              </button>
            )}
            <button
              className="button"
              type="button"
              onClick={() => setEdit(null)}
            >
              キャンセル
            </button>
          </div>
        </form>
      )}
      {statusMessage && <div
        className={error ? "browser-status warn-text" : "browser-status meta"}
        role={error ? "alert" : "status"}
      >
        {statusMessage}
      </div>}
    </div>
  );
}
