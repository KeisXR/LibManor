import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  clampContextMenu,
  isNativeContextMenuTarget,
  normalizeMenuItems,
  placeSubmenu,
  type ContextMenuAction,
  type ContextMenuEntry,
  type ContextMenuItem,
  type MenuPlacement,
  type Point,
} from "../contextMenuPlacement";
import { findTypeaheadIndex, menuKeyTarget } from "../keyboard";

export type { ContextMenuAction, ContextMenuEntry, ContextMenuItem } from "../contextMenuPlacement";

export interface ContextMenuOpenOptions {
  label?: string;
  trigger?: HTMLElement | null;
}

export interface ContextMenuController {
  open: (
    eventOrTarget: ReactMouseEvent | MouseEvent | HTMLElement | Point,
    entries: readonly ContextMenuEntry[],
    options?: ContextMenuOpenOptions,
  ) => boolean;
  close: () => void;
  isOpen: boolean;
}

interface MenuSession {
  id: number;
  anchor: Point;
  items: ContextMenuItem[];
  label: string;
  trigger: HTMLElement | null;
}

const NOOP_CONTROLLER: ContextMenuController = {
  open: () => false,
  close: () => {},
  isOpen: false,
};

const ContextMenuContext = createContext<ContextMenuController>(NOOP_CONTROLLER);

export function useContextMenu(): ContextMenuController {
  return useContext(ContextMenuContext);
}

/**
 * 要素へ右クリック (`onContextMenu`) とキーボード (`Shift+F10` / `ContextMenu` キー) をまとめて付与する補助関数。
 */
export function contextMenuProps(
  controller: ContextMenuController,
  buildEntries: () => readonly ContextMenuEntry[],
  options?: { label?: string },
) {
  return {
    onContextMenu: (event: ReactMouseEvent<HTMLElement>) => {
      controller.open(event, buildEntries(), {
        label: options?.label,
        trigger: event.currentTarget,
      });
    },
    onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
        if (event.target !== event.currentTarget && isNativeContextMenuTarget(event.target, { selectionText: "" })) {
          return;
        }
        const opened = controller.open(event.currentTarget, buildEntries(), {
          label: options?.label,
          trigger: event.currentTarget,
        });
        if (opened) {
          event.preventDefault();
          event.stopPropagation();
        }
      }
    },
  };
}

function readTitlebarInset(): number {
  if (typeof window === "undefined" || typeof document === "undefined") return 0;
  const raw = window.getComputedStyle(document.documentElement).getPropertyValue("--titlebar-height").trim();
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function isMouseEventLike(value: unknown): value is ReactMouseEvent | MouseEvent {
  return typeof value === "object" && value !== null && "clientX" in value && "clientY" in value && "preventDefault" in value;
}

function isHtmlElementLike(value: unknown): value is HTMLElement {
  return typeof value === "object" && value !== null && "getBoundingClientRect" in value;
}

function isActionItem(item: ContextMenuItem): item is ContextMenuAction {
  return item.kind !== "separator" && item.kind !== "heading";
}

function hasSubmenu(item: ContextMenuAction): boolean {
  return Array.isArray(item.children) && item.children.length > 0;
}

function CheckGlyph() {
  return (
    <svg className="context-menu-check-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 8.5L6.5 11.5L12.5 4.5" />
    </svg>
  );
}

function ChevronGlyph() {
  return (
    <svg className="context-menu-chevron" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 3.5L10.5 8L6 12.5" />
    </svg>
  );
}

export function ContextMenuProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<MenuSession | null>(null);
  const nextIdRef = useRef(1);
  const triggerRef = useRef<HTMLElement | null>(null);

  const closeWithFocus = useCallback((restoreFocus: boolean) => {
    const trigger = triggerRef.current;
    triggerRef.current = null;
    setSession(null);
    if (restoreFocus && trigger && trigger.isConnected) {
      queueMicrotask(() => {
        if (trigger.isConnected) trigger.focus();
      });
    }
  }, []);

  const close = useCallback(() => {
    closeWithFocus(false);
  }, [closeWithFocus]);

  // カスタムメニュー対象外の余白・UI要素では WebView 標準のブラウザメニュー（印刷・再読み込み等）を抑止する。
  // 入力欄・テキスト選択中・タイトルバーのドラッグ領域・開発時の Shift+右クリックだけは標準メニューを残す。
  useEffect(() => {
    const onDocumentContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      const isDev = Boolean(import.meta.env?.DEV);
      if (isNativeContextMenuTarget(event.target, { shiftKey: event.shiftKey, isDev })) {
        closeWithFocus(false);
        return;
      }
      event.preventDefault();
      closeWithFocus(false);
    };
    document.addEventListener("contextmenu", onDocumentContextMenu);
    return () => {
      document.removeEventListener("contextmenu", onDocumentContextMenu);
    };
  }, [closeWithFocus]);

  const open = useCallback(
    (
      eventOrTarget: ReactMouseEvent | MouseEvent | HTMLElement | Point,
      entries: readonly ContextMenuEntry[],
      options?: ContextMenuOpenOptions,
    ): boolean => {
      if (isMouseEventLike(eventOrTarget)) {
        const isDev = Boolean(import.meta.env?.DEV);
        if (isNativeContextMenuTarget(eventOrTarget.target, { shiftKey: eventOrTarget.shiftKey, isDev })) {
          return false;
        }
      }
      const items = normalizeMenuItems(entries);
      if (items.length === 0) return false;

      let anchor: Point;
      let fallbackTrigger: HTMLElement | null = null;
      if (isMouseEventLike(eventOrTarget)) {
        eventOrTarget.preventDefault();
        eventOrTarget.stopPropagation();
        anchor = { x: eventOrTarget.clientX, y: eventOrTarget.clientY };
        fallbackTrigger = eventOrTarget.currentTarget instanceof HTMLElement ? eventOrTarget.currentTarget : null;
      } else if (isHtmlElementLike(eventOrTarget)) {
        const rect = eventOrTarget.getBoundingClientRect();
        anchor = { x: rect.left + Math.min(rect.width / 2, 24), y: rect.bottom + 4 };
        fallbackTrigger = eventOrTarget;
      } else {
        anchor = eventOrTarget;
      }

      const active = typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
      const trigger = options?.trigger ?? fallbackTrigger ?? active;
      triggerRef.current = trigger;

      const id = nextIdRef.current++;
      setSession({
        id,
        anchor,
        items,
        label: options?.label ?? "コンテキストメニュー",
        trigger,
      });
      return true;
    },
    [],
  );

  const controller = useMemo<ContextMenuController>(
    () => ({ open, close, isOpen: session !== null }),
    [open, close, session],
  );

  return (
    <ContextMenuContext.Provider value={controller}>
      {children}
      {session && typeof document !== "undefined" && (
        <ContextMenuPortal
          key={session.id}
          session={session}
          onClose={closeWithFocus}
        />
      )}
    </ContextMenuContext.Provider>
  );
}

function ContextMenuPortal({
  session,
  onClose,
}: {
  session: MenuSession;
  onClose: (restoreFocus: boolean) => void;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const subRef = useRef<HTMLDivElement | null>(null);
  const [placement, setPlacement] = useState<MenuPlacement>(() => ({
    left: session.anchor.x,
    top: session.anchor.y,
    opensUp: false,
  }));
  const [openSubIndex, setOpenSubIndex] = useState<number | null>(null);
  const [subAnchorRect, setSubAnchorRect] = useState<{ left: number; right: number; top: number; bottom: number } | null>(null);
  const [subPlacement, setSubPlacement] = useState<MenuPlacement | null>(null);
  const subFocusFirstRef = useRef(false);
  const rootButtonRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const subButtonRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const typeaheadRef = useRef<{ query: string; timer: ReturnType<typeof setTimeout> | null }>({ query: "", timer: null });

  const hasAnyCheck = useMemo(
    () => session.items.some((item) => isActionItem(item) && item.checked !== undefined),
    [session.items],
  );

  const activeSubmenuItems = useMemo(() => {
    if (openSubIndex === null) return null;
    const item = session.items[openSubIndex];
    if (!item || !isActionItem(item) || !hasSubmenu(item)) return null;
    return item.children as ContextMenuItem[];
  }, [openSubIndex, session.items]);

  const subHasAnyCheck = useMemo(
    () => (activeSubmenuItems ? activeSubmenuItems.some((item) => isActionItem(item) && item.checked !== undefined) : false),
    [activeSubmenuItems],
  );

  useLayoutEffect(() => {
    const node = rootRef.current;
    if (!node) return;
    const rect = node.getBoundingClientRect();
    const width = rect.width || 220;
    const height = rect.height || Math.min(session.items.length * 32 + 12, 360);
    setPlacement(
      clampContextMenu(session.anchor, { width, height }, {
        width: window.innerWidth,
        height: window.innerHeight,
        topInset: readTitlebarInset(),
      }),
    );
  }, [session.anchor, session.items.length]);

  useLayoutEffect(() => {
    if (!activeSubmenuItems || !subAnchorRect) {
      setSubPlacement(null);
      return;
    }
    const node = subRef.current;
    const rect = node?.getBoundingClientRect();
    const width = rect?.width || 200;
    const height = rect?.height || Math.min(activeSubmenuItems.length * 32 + 12, 360);
    setSubPlacement(
      placeSubmenu(subAnchorRect, { width, height }, {
        width: window.innerWidth,
        height: window.innerHeight,
        topInset: readTitlebarInset(),
      }),
    );
  }, [activeSubmenuItems, subAnchorRect]);

  // 初回オープン時は最初の有効項目へフォーカス（キーボード操作可能にする）
  useEffect(() => {
    const firstEnabled = session.items.findIndex((item) => isActionItem(item) && !item.disabled);
    if (firstEnabled >= 0) {
      rootButtonRefs.current.get(firstEnabled)?.focus({ preventScroll: true });
    } else {
      rootRef.current?.focus({ preventScroll: true });
    }
  }, [session.items]);

  useEffect(() => {
    if (!activeSubmenuItems || !subFocusFirstRef.current) return;
    subFocusFirstRef.current = false;
    const firstEnabled = activeSubmenuItems.findIndex((item) => isActionItem(item) && !item.disabled);
    if (firstEnabled >= 0) {
      subButtonRefs.current.get(firstEnabled)?.focus({ preventScroll: true });
    }
  }, [activeSubmenuItems, subPlacement]);

  useEffect(() => {
    const isInsideMenu = (target: EventTarget | null) =>
      target instanceof Node &&
      (rootRef.current?.contains(target) === true || subRef.current?.contains(target) === true);

    const onPointerDown = (event: PointerEvent) => {
      if (!isInsideMenu(event.target)) {
        onClose(false);
      }
    };
    const onScroll = (event: Event) => {
      if (!isInsideMenu(event.target)) {
        onClose(false);
      }
    };
    const onResizeOrBlur = () => onClose(false);
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (openSubIndex !== null) {
        const parentIdx = openSubIndex;
        setOpenSubIndex(null);
        setSubAnchorRect(null);
        rootButtonRefs.current.get(parentIdx)?.focus({ preventScroll: true });
        return;
      }
      onClose(true);
    };

    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResizeOrBlur);
    window.addEventListener("blur", onResizeOrBlur);
    document.addEventListener("keydown", onEscape, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResizeOrBlur);
      window.removeEventListener("blur", onResizeOrBlur);
      document.removeEventListener("keydown", onEscape, true);
      if (typeaheadRef.current.timer) {
        clearTimeout(typeaheadRef.current.timer);
        typeaheadRef.current.timer = null;
      }
      typeaheadRef.current.query = "";
    };
  }, [onClose, openSubIndex]);

  const executeItem = useCallback(
    (item: ContextMenuAction) => {
      if (item.disabled) return;
      const shouldRestore = item.restoreFocus !== false;
      onClose(shouldRestore);
      void item.onSelect?.();
    },
    [onClose],
  );

  const openSubmenuAt = useCallback((index: number, button: HTMLButtonElement | null, focusFirst: boolean) => {
    if (!button) return;
    const rect = button.getBoundingClientRect();
    subFocusFirstRef.current = focusFirst;
    setOpenSubIndex(index);
    setSubAnchorRect({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom });
  }, []);

  const handleMenuKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
    items: readonly ContextMenuItem[],
    buttonMap: Map<number, HTMLButtonElement>,
    level: "root" | "sub",
  ) => {
    if (event.nativeEvent.isComposing) return;

    const enabledIndices: number[] = [];
    const enabledLabels: string[] = [];
    items.forEach((item, index) => {
      if (isActionItem(item) && !item.disabled) {
        enabledIndices.push(index);
        enabledLabels.push(item.label);
      }
    });

    const activeEl = document.activeElement;
    const currentPos = enabledIndices.findIndex((idx) => buttonMap.get(idx) === activeEl);

    if (event.key === "Tab") {
      onClose(false);
      return;
    }

    const nextPos = menuKeyTarget(event.key, currentPos, enabledIndices.length);
    if (nextPos !== null) {
      event.preventDefault();
      event.stopPropagation();
      const targetIdx = enabledIndices[nextPos]!;
      buttonMap.get(targetIdx)?.focus({ preventScroll: true });
      if (level === "root" && openSubIndex !== null && openSubIndex !== targetIdx) {
        setOpenSubIndex(null);
        setSubAnchorRect(null);
      }
      return;
    }

    if (event.key === "ArrowRight" && level === "root" && currentPos >= 0) {
      const idx = enabledIndices[currentPos]!;
      const item = items[idx];
      if (item && isActionItem(item) && hasSubmenu(item)) {
        event.preventDefault();
        event.stopPropagation();
        openSubmenuAt(idx, buttonMap.get(idx) ?? null, true);
      }
      return;
    }

    if (event.key === "ArrowLeft" && level === "sub") {
      event.preventDefault();
      event.stopPropagation();
      const parentIdx = openSubIndex;
      setOpenSubIndex(null);
      setSubAnchorRect(null);
      if (parentIdx !== null) {
        rootButtonRefs.current.get(parentIdx)?.focus({ preventScroll: true });
      }
      return;
    }

    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const state = typeaheadRef.current;
      if (state.timer) clearTimeout(state.timer);
      state.query += event.key;
      state.timer = setTimeout(() => {
        state.query = "";
        state.timer = null;
      }, 500);
      const hitPos = findTypeaheadIndex(enabledLabels, state.query, currentPos);
      if (hitPos >= 0) {
        event.preventDefault();
        event.stopPropagation();
        buttonMap.get(enabledIndices[hitPos]!)?.focus({ preventScroll: true });
      }
    }
  };

  const renderItems = (
    items: readonly ContextMenuItem[],
    buttonMap: Map<number, HTMLButtonElement>,
    level: "root" | "sub",
    showCheckColumn: boolean,
  ) => {
    buttonMap.clear();
    return items.map((item, index) => {
      if (item.kind === "separator") {
        return <div key={item.id ?? `sep-${index}`} className="context-menu-sep" role="separator" />;
      }
      if (item.kind === "heading") {
        return (
          <div key={item.id ?? `head-${index}`} className="context-menu-heading" role="presentation">
            {item.label}
          </div>
        );
      }
      const sub = level === "root" && hasSubmenu(item);
      const isChecked = item.checked === true;
      const role = item.checked !== undefined ? "menuitemcheckbox" : "menuitem";
      const isSubOpen = level === "root" && openSubIndex === index;
      const classes = [
        "context-menu-item",
        item.danger ? "danger" : "",
        isSubOpen ? "submenu-open" : "",
      ]
        .filter(Boolean)
        .join(" ");
      return (
        <button
          key={item.id ?? `item-${index}-${item.label}`}
          ref={(el) => {
            if (el) buttonMap.set(index, el);
            else buttonMap.delete(index);
          }}
          type="button"
          className={classes}
          role={role}
          aria-checked={item.checked !== undefined ? isChecked : undefined}
          aria-haspopup={sub ? "menu" : undefined}
          aria-expanded={sub ? isSubOpen : undefined}
          disabled={item.disabled}
          title={item.title}
          onMouseEnter={(event) => {
            if (level !== "root") return;
            if (sub && !item.disabled) {
              openSubmenuAt(index, event.currentTarget, false);
            } else if (openSubIndex !== null) {
              setOpenSubIndex(null);
              setSubAnchorRect(null);
            }
          }}
          onClick={(event) => {
            event.stopPropagation();
            if (sub) {
              if (!item.disabled) openSubmenuAt(index, event.currentTarget, true);
              return;
            }
            executeItem(item);
          }}
        >
          {showCheckColumn && (
            <span className="context-menu-check" aria-hidden="true">
              {isChecked ? <CheckGlyph /> : null}
            </span>
          )}
          <span className="context-menu-label">{item.label}</span>
          {(item.shortcut || item.hint) && (
            <span className="context-menu-meta">{item.shortcut ?? item.hint}</span>
          )}
          {sub && <ChevronGlyph />}
        </button>
      );
    });
  };

  return createPortal(
    <>
      <div
        ref={rootRef}
        className={placement.opensUp ? "context-menu up" : "context-menu"}
        role="menu"
        aria-label={session.label}
        tabIndex={-1}
        style={{ left: placement.left, top: placement.top }}
        onContextMenu={(event) => event.preventDefault()}
        onKeyDown={(event) => handleMenuKeyDown(event, session.items, rootButtonRefs.current, "root")}
      >
        {renderItems(session.items, rootButtonRefs.current, "root", hasAnyCheck)}
      </div>
      {activeSubmenuItems && (
        <div
          ref={subRef}
          className={subPlacement?.opensUp ? "context-menu context-submenu up" : "context-menu context-submenu"}
          role="menu"
          aria-label="サブメニュー"
          tabIndex={-1}
          style={{
            left: subPlacement?.left ?? (subAnchorRect ? subAnchorRect.right + 4 : placement.left + 180),
            top: subPlacement?.top ?? (subAnchorRect ? subAnchorRect.top - 4 : placement.top),
          }}
          onContextMenu={(event) => event.preventDefault()}
          onKeyDown={(event) => handleMenuKeyDown(event, activeSubmenuItems, subButtonRefs.current, "sub")}
        >
          {renderItems(activeSubmenuItems, subButtonRefs.current, "sub", subHasAnyCheck)}
        </div>
      )}
    </>,
    document.body,
  );
}
