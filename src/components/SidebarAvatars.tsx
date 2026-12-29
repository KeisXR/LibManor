import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useOptionalShell } from "../App";
import { api } from "../api";
import { copyWithFeedback } from "../clipboard";
import { confirmAction } from "../confirm";
import { mediaSrc } from "../media";
import { avatarHaystack, matchesSearch } from "../searchUtils";
import {
  sameIds,
  sidebarAvatarChoices,
  sidebarAvatarRows,
  sidebarPickerPlace,
  toggleSidebarAvatar,
} from "../sidebarAvatars";
import type { AvatarCard } from "../types";
import { errorText } from "../ui";
import { contextMenuProps, useContextMenu, type ContextMenuEntry } from "./ContextMenu";

const SECTION_LABEL = "よく使うアバター";
const AVATAR_REREAD_DELAY_MS = 250;
const ADD_LABEL = "よく使うアバターを追加";

export interface SidebarAvatarsState {
  /** The saved ids, in the order they were added. */
  ids: string[];
  /** The avatar list, or null until it has been read. */
  cards: AvatarCard[] | null;
  cardsFailed: boolean;
  /** False until the saved ids have been read once. */
  ready: boolean;
  /** The rows the sidebar shows. */
  rows: AvatarCard[];
  pickerOpen: boolean;
  setPickerOpen: (open: boolean) => void;
  toggle: (id: string) => void;
  move: (id: string, targetId: string) => void;
  removeMany: (idsToRemove: readonly string[]) => void;
}

/**
 * サイドバーの「よく使うアバター」。並びは設定（sidebarAvatars）に保存する。
 * アバターの一覧は、行があるか、選ぶ一覧を開いている間だけ読む。
 */
export function useSidebarAvatars(revision: number, fail: (message: string) => void): SidebarAvatarsState {
  const [ids, setIds] = useState<string[]>([]);
  const [ready, setReady] = useState(false);
  const [cards, setCards] = useState<AvatarCard[] | null>(null);
  const [cardsFailed, setCardsFailed] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const idsRef = useRef<string[]>([]);
  // Only the newest read or save may set the list, so an older answer cannot undo a newer click.
  const latest = useRef(0);

  const apply = useCallback((next: string[]) => {
    if (sameIds(idsRef.current, next)) return;
    idsRef.current = next;
    setIds(next);
  }, []);

  const reload = useCallback(() => {
    const token = ++latest.current;
    api.settings().then(
      (value) => {
        if (token !== latest.current) return;
        apply(value.sidebarAvatars ?? []);
        setReady(true);
      },
      () => {
        if (token === latest.current) setReady(true);
      },
    );
  }, [apply]);

  // Merging or deleting an avatar changes the saved list in Rust, so read it again with the library.
  useEffect(() => {
    reload();
  }, [reload, revision]);

  const wanted = ids.length > 0 || pickerOpen;
  const readOnce = useRef(false);
  useEffect(() => {
    if (!wanted) return;
    let cancelled = false;
    const read = () => {
      api.avatars().then(
        (value) => {
          if (cancelled) return;
          setCards(value);
          setCardsFailed(false);
        },
        () => {
          if (cancelled) return;
          setCards((current) => current ?? []);
          setCardsFailed(true);
        },
      );
    };
    // Rust builds the avatar list from the whole library. The first read is immediate; later
    // ones wait until a run of library changes (an import, a classification) has gone quiet.
    const timer = readOnce.current ? setTimeout(read, AVATAR_REREAD_DELAY_MS) : null;
    if (timer === null) read();
    readOnce.current = true;
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [wanted, revision]);

  const saveIds = useCallback(
    (next: string[]) => {
      idsRef.current = next;
      setIds(next);
      const token = ++latest.current;
      api.updateSettings({ sidebarAvatars: next }).then(
        (saved) => {
          if (token === latest.current) apply(saved.sidebarAvatars ?? next);
        },
        (err: unknown) => {
          fail(errorText(err));
          // Show what is really saved again.
          if (token === latest.current) reload();
        },
      );
    },
    [apply, fail, reload],
  );

  const toggle = useCallback(
    (id: string) => {
      saveIds(toggleSidebarAvatar(idsRef.current, id));
    },
    [saveIds],
  );

  const move = useCallback(
    (id: string, targetId: string) => {
      const current = idsRef.current;
      const from = current.indexOf(id);
      const to = current.indexOf(targetId);
      if (from < 0 || to < 0 || from === to) return;
      const next = [...current];
      next[from] = current[to]!;
      next[to] = current[from]!;
      saveIds(next);
    },
    [saveIds],
  );

  const removeMany = useCallback(
    (idsToRemove: readonly string[]) => {
      if (idsToRemove.length === 0) return;
      const drop = new Set(idsToRemove);
      const next = idsRef.current.filter((id) => !drop.has(id));
      if (sameIds(idsRef.current, next)) return;
      saveIds(next);
    },
    [saveIds],
  );

  const rows = useMemo(() => (cards ? sidebarAvatarRows(ids, cards) : []), [ids, cards]);
  return useMemo(
    () => ({ ids, cards, cardsFailed, ready, rows, pickerOpen, setPickerOpen, toggle, move, removeMany }),
    [ids, cards, cardsFailed, ready, rows, pickerOpen, setPickerOpen, toggle, move, removeMany],
  );
}

function SmallIcon({ path, className }: { path: string; className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path d={path} />
    </svg>
  );
}
const PLUS = "M8 3.5v9M3.5 8h9";
const CROSS = "M4.5 4.5l7 7M11.5 4.5l-7 7";
const CHECK = "M3.5 8.5l3 3 6-7";

function AvatarMark({ card }: { card: AvatarCard }) {
  const [failed, setFailed] = useState(false);
  const src = failed ? null : mediaSrc(card.thumbnailPath, card.thumbnailUrl);
  if (!src) {
    return (
      <span className="nav-sub-thumb" aria-hidden="true">
        {Array.from(card.displayName.trim())[0] ?? "?"}
      </span>
    );
  }
  return (
    <img
      className="nav-sub-thumb"
      src={src}
      alt=""
      draggable={false}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

export function SidebarAvatars({
  state,
  collapsed,
  currentId,
  children,
}: {
  children?: React.ReactNode;
  state: SidebarAvatarsState;
  /** The sidebar shows icons only. */
  collapsed: boolean;
  /** The avatar whose row marks the current place. */
  currentId: string | null;
}) {
  const { ids, cards, cardsFailed, ready, rows, pickerOpen, setPickerOpen, toggle, move, removeMany } = state;
  const shell = useOptionalShell();
  const contextMenu = useContextMenu();
  const sectionRef = useRef<HTMLDivElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const prevCollapsedRef = useRef(collapsed);
  const activeAnchor = useMemo<RefObject<HTMLElement | null>>(
    () => ({
      get current() {
        return addRef.current ?? sectionRef.current;
      },
    }),
    [],
  );
  const closePicker = useCallback(
    (refocus: boolean) => {
      setPickerOpen(false);
      if (refocus) addRef.current?.focus();
    },
    [setPickerOpen],
  );

  // Close an open picker when collapsing from expanded mode, while still allowing
  // right-click -> 「アバターを追加…」 to open it while collapsed.
  useEffect(() => {
    if (!prevCollapsedRef.current && collapsed) setPickerOpen(false);
    prevCollapsedRef.current = collapsed;
  }, [collapsed, setPickerOpen]);

  const notify = shell?.notify ?? (() => {});
  const fail = shell?.fail ?? (() => {});

  const buildSectionMenu = (): ContextMenuEntry[] => [
    {
      label: "アバターを追加…",
      restoreFocus: false,
      onSelect: () => setPickerOpen(true),
    },
    rows.length > 0 && { kind: "separator" },
    rows.length > 0 && {
      label: "すべて外す",
      danger: true,
      restoreFocus: false,
      onSelect: async () => {
        const ok = await confirmAction(`よく使うアバター（${rows.length}件）をすべて外しますか？`);
        if (!ok) return;
        removeMany(rows.map((row) => row.id));
      },
    },
  ];

  const buildRowMenu = (card: AvatarCard, index: number): ContextMenuEntry[] => {
    const prev = index > 0 ? rows[index - 1] : null;
    const next = index < rows.length - 1 ? rows[index + 1] : null;
    return [
      {
        label: "詳細を開く",
        restoreFocus: false,
        onSelect: () => {
          window.location.hash = `#/avatar/${encodeURIComponent(card.id)}`;
        },
      },
      {
        label: "このアバターでマイセットを見る",
        restoreFocus: false,
        onSelect: () => {
          window.location.hash = `#/sets?avatar=${encodeURIComponent(card.id)}`;
        },
      },
      { kind: "separator" },
      {
        label: "上へ移動",
        disabled: !prev,
        onSelect: () => {
          if (prev) move(card.id, prev.id);
        },
      },
      {
        label: "下へ移動",
        disabled: !next,
        onSelect: () => {
          if (next) move(card.id, next.id);
        },
      },
      {
        label: "アバターを追加…",
        restoreFocus: false,
        onSelect: () => setPickerOpen(true),
      },
      {
        label: "アバター名をコピー",
        onSelect: () => copyWithFeedback(card.displayName, "アバター名をコピーしました", notify, fail),
      },
      { kind: "separator" },
      {
        label: "よく使うアバターから外す",
        danger: true,
        restoreFocus: false,
        onSelect: () => {
          toggle(card.id);
          if (!collapsed) addRef.current?.focus();
        },
      },
    ];
  };

  // Until the avatar list arrives, hold a place for each saved row so the items below do not move.
  const pending = cards === null ? ids.length : 0;
  if (collapsed && rows.length === 0 && pending === 0) return children ?? null;

  return (
    <div ref={sectionRef} className="nav-item-slot nav-pins" role="group" aria-label={children ? "よく使う項目" : SECTION_LABEL}>
      <div className="nav-sep" role="separator" aria-hidden="true" />
      {!collapsed && (
        <div
          className="nav-group-head"
          {...contextMenuProps(contextMenu, buildSectionMenu, { label: SECTION_LABEL })}
        >
          <div className="nav-group-label" aria-hidden="true">{children ? "よく使う項目" : SECTION_LABEL}</div>
          <button
            ref={addRef}
            type="button"
            className="nav-add"
            aria-label={ADD_LABEL}
            aria-haspopup="dialog"
            aria-expanded={pickerOpen}
            title={ADD_LABEL}
            onClick={() => setPickerOpen(!pickerOpen)}
          >
            <SmallIcon path={PLUS} />
          </button>
        </div>
      )}
      <div className="nav-sub">
        {rows.map((card, index) => {
          const active = card.id === currentId;
          return (
            <div
              key={card.id}
              className="nav-sub-row"
              {...contextMenuProps(contextMenu, () => buildRowMenu(card, index), { label: card.displayName })}
            >
              <a
                className={active ? "nav-sub-link active" : "nav-sub-link"}
                href={`#/avatar/${encodeURIComponent(card.id)}`}
                aria-current={active ? "page" : undefined}
                aria-label={collapsed ? card.displayName : undefined}
                title={card.displayName}
              >
                <AvatarMark card={card} />
                <span className="nav-label">{card.displayName}</span>
              </a>
              {!collapsed && (
                <button
                  type="button"
                  className="nav-unpin"
                  aria-label={`${card.displayName} をよく使うアバターから外す`}
                  title="よく使うアバターから外す"
                  onClick={(event) => {
                    // The button goes away with its row; keep keyboard focus in the section.
                    if (document.activeElement === event.currentTarget) addRef.current?.focus();
                    toggle(card.id);
                  }}
                >
                  <SmallIcon path={CROSS} />
                </button>
              )}
            </div>
          );
        })}
        {Array.from({ length: pending }, (_, index) => (
          <div key={`pending-${index}`} className="nav-sub-link nav-sub-pending" aria-hidden="true">
            <span className="nav-sub-thumb" />
          </div>
        ))}
        {!collapsed && ready && pending === 0 && rows.length === 0 && (
          <button
            type="button"
            className="nav-sub-link nav-empty-add"
            onClick={() => setPickerOpen(true)}
            {...contextMenuProps(contextMenu, buildSectionMenu, { label: SECTION_LABEL })}
          >
            <span className="nav-sub-thumb" aria-hidden="true">
              <SmallIcon path={PLUS} />
            </span>
            <span className="nav-label">アバターを追加</span>
          </button>
        )}
      </div>
      {children}
      {pickerOpen && (
        <AvatarPicker
          anchor={activeAnchor}
          toggleAnchor={addRef}
          cards={cards}
          failed={cardsFailed}
          ids={ids}
          onToggle={toggle}
          onClose={closePicker}
        />
      )}
    </div>
  );
}

/**
 * ＋ で開く一覧。持っているアバターを選ぶたびに行が増減し、続けて選べるよう開いたままにする。
 * サイドバーの幅やスクロールに切られないよう、ページの末尾に描いて ＋ の位置に合わせる。
 */
function AvatarPicker({
  anchor,
  toggleAnchor,
  cards,
  failed,
  ids,
  onToggle,
  onClose,
}: {
  anchor: RefObject<HTMLElement | null>;
  toggleAnchor: RefObject<HTMLButtonElement | null>;
  cards: AvatarCard[] | null;
  failed: boolean;
  ids: string[];
  onToggle: (id: string) => void;
  /** `refocus` returns keyboard focus to the + button. */
  onClose: (refocus: boolean) => void;
}) {
  const [query, setQuery] = useState("");
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    const button = anchor.current;
    if (!panel || !button) return;
    const place = sidebarPickerPlace(
      button.getBoundingClientRect(),
      button.closest(".rail")?.getBoundingClientRect() ?? null,
      window.innerHeight,
    );
    panel.style.left = `${place.left}px`;
    panel.style.width = `${place.width}px`;
    panel.style.maxHeight = `${place.maxHeight}px`;
    panel.style.top = place.top === null ? "" : `${place.top}px`;
    panel.style.bottom = place.bottom === null ? "" : `${place.bottom}px`;
    panel.classList.toggle("up", place.bottom !== null);
    inputRef.current?.focus();
  }, [anchor]);

  useEffect(() => {
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      // The + button closes the list with its own click.
      if (panelRef.current?.contains(target) || toggleAnchor.current?.contains(target)) return;
      onClose(false);
    };
    const onKey = (event: KeyboardEvent) => {
      // 日本語入力の変換中の Escape は変換の取り消しなので、閉じない。
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        onClose(true);
        return;
      }
      if (event.key !== "Tab") return;
      // The list is not next to the + button in the page, so Tab past either end closes it
      // and goes on from the + button, as if it were.
      const stops = panelRef.current?.querySelectorAll<HTMLElement>("input, button:not(:disabled)");
      if (!stops || stops.length === 0) return;
      if (event.shiftKey && document.activeElement === stops[0]) {
        event.preventDefault();
        onClose(true);
      } else if (!event.shiftKey && document.activeElement === stops[stops.length - 1]) {
        onClose(true);
      }
    };
    const leave = () => onClose(false);
    const nav = anchor.current?.closest("nav") ?? null;
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", leave);
    window.addEventListener("hashchange", leave);
    nav?.addEventListener("scroll", leave, { passive: true });
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", leave);
      window.removeEventListener("hashchange", leave);
      nav?.removeEventListener("scroll", leave);
    };
  }, [anchor, toggleAnchor, onClose]);

  const choices = useMemo(() => (cards ? sidebarAvatarChoices(cards) : null), [cards]);
  const matched = useMemo(
    () => (choices ?? []).filter((card) => matchesSearch(avatarHaystack(card), query)),
    [choices, query],
  );
  const listed = useMemo(() => new Set(ids), [ids]);
  const note =
    choices === null
      ? "読み込み中…"
      : failed && choices.length === 0
        ? "アバターの一覧を読み込めませんでした。"
        : choices.length === 0
          ? "持っているアバターがまだありません。"
          : matched.length === 0
            ? "見つかりませんでした。"
            : null;

  return createPortal(
    <div ref={panelRef} className="nav-pin-popover" role="dialog" aria-label={ADD_LABEL}>
      <input
        ref={inputRef}
        className="search"
        type="search"
        value={query}
        placeholder="持っているアバターから選ぶ"
        aria-label="アバターを探す"
        onChange={(event) => setQuery(event.target.value)}
      />
      <div className="nav-pin-list">
        {note && <p className="meta nav-pin-note">{note}</p>}
        {matched.map((card) => {
          const on = listed.has(card.id);
          return (
            <button key={card.id} type="button" className="nav-pin-option" aria-pressed={on} onClick={() => onToggle(card.id)}>
              <AvatarMark card={card} />
              <span className="nav-label">{card.displayName}</span>
              <SmallIcon path={CHECK} className="nav-pin-check" />
            </button>
          );
        })}
      </div>
    </div>,
    document.body,
  );
}
