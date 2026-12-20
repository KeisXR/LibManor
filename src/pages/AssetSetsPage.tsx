import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { DragEvent as ReactDragEvent, KeyboardEvent as ReactKeyboardEvent } from "react";
import { SetCover, useAssetSets } from "../assetSets";
import { extractSetMetadata } from "../assetSetImport";
import type { AssetSet, SetController, SetEntry, SetFolder, SetTarget } from "../assetSetTypes";
import { useRightPanelPreviewOptional } from "../components/RightPanel";
import { SetDialogFrame } from "../components/SetDialogFrame";
import { toolRelation } from "../components/AvatarSetReview";
import { useUnityOpen } from "../components/UnityOpenDialog";
import { contextMenuProps, useContextMenu, type ContextMenuEntry } from "../components/ContextMenu";
import { jumpToAppLocation } from "../appSearchJump";
import { copyToClipboard } from "../clipboard";
import { confirmAction } from "../confirm";
import { productName, unityProductName } from "../desktopProduct";
import { popoverOpensUp } from "../popoverPlacement";
import { openProductByBoothId } from "../productNavigation";
import { matchesSearch } from "../searchUtils";
import { GENRE_LABEL, type AvatarCard, type ItemView } from "../types";
import { Thumb, errorText } from "../ui";
import { readViewState, writeViewState } from "../viewState";
import "../assetSetsPage.css";

import {
  acceptProductDrop, comparePinnedSets, compareSetsStable, folderPendingCount, hasProductDrag,
  readDraggedProductId as readDroppedBoothId, readDraggedProductTitle, setPendingCount,
} from "../assetSetPanel";

const GENERIC_FILTER_VALUE = "__generic__";
const LIST_VIEW_STATE_KEY = "assetSets.viewMode";

type ListTab = "all" | "pinned" | "recent" | "generic";
type ViewMode = "grid" | "list";

interface FileOption {
  filename: string;
  source: "local" | "remote" | "missing" | "recorded";
  variation?: string;
}

const ICON_PATHS = {
  plus: "M5 12h14M12 5v14",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6",
  grid: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  list: "M3 5h2M9 5h12M3 12h2M9 12h12M3 19h2M9 19h12",
  pin: "m13 3 8 8-2 2-2-1-5 5-1 4-8-8 4-1 5-5-1-2zM7 17l-5 5",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  back: "M20 12H4m7-7-7 7 7 7",
  folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  fork: "M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9",
  sync: "M3 8h17l-4-4M21 16H4l4 4",
  chevron: "m9 6 6 6-6 6",
  file: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6",
  open: "M14 4h6v6M10 14 20 4M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5",
  unity: "M12 3 4 7.5v9L12 21l8-4.5v-9zM12 12 4 7.5M12 12l8-4.5M12 12v9",
} as const;

type IconName = keyof typeof ICON_PATHS;

function Icon({ name, filled = false, className = "" }: { name: IconName; filled?: boolean; className?: string }) {
  const strokeWidth = name === "more" ? 3 : 1.75;
  return (
    <svg
      className={`as-icon${filled ? " is-filled" : ""}${className ? ` ${className}` : ""}`}
      viewBox="0 0 24 24"
      aria-hidden="true"
      style={{ strokeWidth }}
    >
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}

function setHref(setId: string): string {
  return `#/sets/${encodeURIComponent(setId)}`;
}

function avatarSetsHref(avatarId: string): string {
  return `#/sets?avatar=${encodeURIComponent(avatarId)}`;
}

function uniqueItemCount(set: AssetSet): number {
  const ids = new Set<string>();
  for (const entry of set.entries) ids.add(entry.boothId);
  for (const folder of set.folders) {
    for (const entry of folder.entries) ids.add(entry.boothId);
  }
  return ids.size;
}

function formatTargets(set: AssetSet, avatarMap: ReadonlyMap<string, AvatarCard>): string {
  if (set.avatarIds.length === 0) return "汎用";
  const names = set.avatarIds.map((id) => avatarMap.get(id)?.displayName ?? id);
  if (names.length <= 2) return names.join("・");
  return `${names[0]}・${names[1]} ほか${names.length - 2}体`;
}

function formatSetSummary(set: AssetSet, avatarMap: ReadonlyMap<string, AvatarCard>): string {
  const parts = [formatTargets(set, avatarMap), `${uniqueItemCount(set)}点`];
  if (set.folders.length > 0) parts.push(`フォルダ ${set.folders.length}`);
  if (set.tools?.length) parts.push(`使用ツール ${set.tools.length}件`);
  return parts.join(" ・ ");
}

function setSearchHaystack(
  set: AssetSet,
  avatarMap: ReadonlyMap<string, AvatarCard>,
  items: Record<string, ItemView>,
): string {
  const chunks: string[] = [set.name];
  for (const tool of set.tools ?? []) chunks.push(tool.name);
  if (set.avatarIds.length === 0) {
    chunks.push("汎用");
  } else {
    for (const aid of set.avatarIds) {
      const avatar = avatarMap.get(aid);
      if (avatar) chunks.push(avatar.displayName);
      chunks.push(aid);
    }
  }
  const collectEntries = (entries: readonly SetEntry[]) => {
    for (const entry of entries) {
      chunks.push(entry.boothId);
      const item = items[entry.boothId];
      if (item) {
        chunks.push(item.title);
        if (item.shop) chunks.push(item.shop);
      }
      for (const file of entry.files) chunks.push(file);
    }
  };
  collectEntries(set.entries);
  for (const folder of set.folders) {
    chunks.push(folder.name);
    collectEntries(folder.entries);
  }
  return chunks.join("\n");
}

function dropProductToTarget(
  controller: SetController,
  target: SetTarget,
  dataTransfer: DataTransfer | null | undefined,
  onError?: (message: string | null) => void,
): boolean {
  const boothId = readDroppedBoothId(dataTransfer);
  if (!boothId) return false;
  const title = readDraggedProductTitle(dataTransfer) || undefined;
  void controller.drop(target, boothId, title).catch((err) => {
    onError?.(errorText(err));
  });
  return true;
}

function startAddingForSet(controller: SetController, set: AssetSet, folderId?: string): void {
  controller.start(folderId ? { setId: set.id, folderId } : { setId: set.id });
  window.location.hash =
    set.avatarIds.length === 1
      ? `#/avatar/${encodeURIComponent(set.avatarIds[0])}`
      : "#/assets";
}

async function chooseCoverImagePath(): Promise<string | null> {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const selected = await open({
    directory: false,
    multiple: false,
    title: "表紙画像を選ぶ",
    filters: [{ name: "画像", extensions: ["png", "jpg", "jpeg", "webp"] }],
  });
  return typeof selected === "string" ? selected : null;
}

function collectEntryFileOptions(entry: SetEntry, item: ItemView | undefined): FileOption[] {
  const byName = new Map<string, FileOption>();
  if (item) {
    for (const file of item.localFiles) {
      const name = file.filename.trim();
      if (!name || byName.has(name)) continue;
      byName.set(name, { filename: name, source: "local" });
    }
    for (const dl of item.downloads) {
      const name = dl.filename.trim();
      if (!name) continue;
      const existing = byName.get(name);
      if (existing) {
        if (!existing.variation && dl.variation) existing.variation = dl.variation;
      } else {
        byName.set(name, {
          filename: name,
          source: dl.state,
          variation: dl.variation || undefined,
        });
      }
    }
  }
  for (const recorded of entry.files) {
    const name = recorded.trim();
    if (!name || byName.has(name)) continue;
    byName.set(name, { filename: name, source: "recorded" });
  }
  return Array.from(byName.values());
}

function fileOptionStateLabel(source: FileOption["source"]): string {
  switch (source) {
    case "local":
      return "ローカル";
    case "remote":
      return "リモート";
    case "missing":
      return "未ダウンロード";
    case "recorded":
      return "記録済み";
  }
}

function compareRecent(a: AssetSet, b: AssetSet): number {
  if (b.updated !== a.updated) return b.updated - a.updated;
  return compareSetsStable(a, b);
}

function handleMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
  const items = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
  );
  if (items.length === 0) return;
  const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
  if (event.key === "ArrowDown") {
    event.preventDefault();
    items[(currentIndex + 1 + items.length) % items.length]?.focus();
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    items[(currentIndex - 1 + items.length) % items.length]?.focus();
  } else if (event.key === "Home") {
    event.preventDefault();
    items[0]?.focus();
  } else if (event.key === "End") {
    event.preventDefault();
    items[items.length - 1]?.focus();
  }
}

async function chooseSetCover(
  controller: SetController,
  set: AssetSet,
  onError: (message: string | null) => void,
): Promise<void> {
  let path: string | null;
  try {
    path = await chooseCoverImagePath();
  } catch {
    onError("表紙画像の選択はデスクトップアプリで使えます");
    return;
  }
  if (!path) return;
  await controller.dispatch({ type: "cover", setId: set.id, path });
}

async function resetSetCover(controller: SetController, set: AssetSet): Promise<void> {
  await controller.dispatch({ type: "cover", setId: set.id, path: null });
}

async function duplicateSet(controller: SetController, set: AssetSet): Promise<void> {
  const createdId = await controller.dispatch({ type: "duplicate", setId: set.id });
  if (createdId) {
    window.location.hash = setHref(createdId);
  }
}

async function deleteSetWithConfirm(
  controller: SetController,
  set: AssetSet,
  onDeleted?: () => void,
): Promise<void> {
  const ok = await confirmAction(
    `セット「${set.name}」を削除しますか？\nセットに入っている商品やファイルはライブラリに残ります。`,
  );
  if (!ok) return;
  const deletedId = await controller.dispatch({ type: "delete", setId: set.id });
  if (deletedId && onDeleted) onDeleted();
}

function buildSetContextMenuEntries(
  set: AssetSet,
  controller: SetController,
  onError: (message: string | null) => void,
  onDeleted?: () => void,
): ContextMenuEntry[] {
  const totalUnique = uniqueItemCount(set);
  const run = (work: () => Promise<void>) => {
    onError(null);
    void work().catch((err) => onError(errorText(err)));
  };
  return [
    {
      label: "開く",
      restoreFocus: false,
      onSelect: () => {
        window.location.hash = setHref(set.id);
      },
    },
    {
      label: "商品を追加",
      restoreFocus: false,
      onSelect: () => startAddingForSet(controller, set),
    },
    totalUnique > 0 && controller.openUnityImport
      ? {
          label: "Unity に渡す",
          restoreFocus: false,
          onSelect: () => controller.openUnityImport?.(set),
        }
      : null,
    { kind: "separator" },
    {
      label: "名前・対象を変更…",
      restoreFocus: false,
      onSelect: () => controller.form({ setId: set.id }),
    },
    {
      label: "複製",
      onSelect: () => run(() => duplicateSet(controller, set)),
    },
    {
      label: set.pinned ? "ピン留めを外す" : "ピン留め",
      onSelect: () =>
        run(async () => {
          await controller.dispatch({ type: "pin", setId: set.id });
        }),
    },
    {
      label: "表紙画像を選ぶ…",
      restoreFocus: false,
      onSelect: () => run(() => chooseSetCover(controller, set, onError)),
    },
    set.coverPath !== null
      ? {
          label: "商品画像を表紙に戻す",
          onSelect: () => run(() => resetSetCover(controller, set)),
        }
      : null,
    {
      label: "セット名をコピー",
      onSelect: () => {
        void copyToClipboard(set.name).catch((err) => onError(errorText(err)));
      },
    },
    { kind: "separator" },
    {
      label: "セットを削除",
      danger: true,
      restoreFocus: false,
      onSelect: () => run(() => deleteSetWithConfirm(controller, set, onDeleted)),
    },
  ];
}

async function detachFolderWithConfirm(
  controller: SetController,
  setId: string,
  folder: SetFolder,
): Promise<void> {
  const ok = await confirmAction(
    `フォルダ「${folder.name}」と派生元セットのつながりを解除しますか？\nフォルダ内の商品はそのまま残ります。`,
  );
  if (!ok) return;
  await controller.dispatch({ type: "detach", setId, folderId: folder.id });
}

async function removeFolderWithConfirm(
  controller: SetController,
  setId: string,
  folder: SetFolder,
): Promise<void> {
  const ok = await confirmAction(
    `フォルダ「${folder.name}」を削除しますか？\nライブラリ内の商品やファイル、派生元のセットは残ります。`,
  );
  if (!ok) return;
  await controller.dispatch({ type: "removeFolder", setId, folderId: folder.id });
}

function SetActionsMenu({
  set,
  controller,
  onError,
  onDeleted,
  triggerClassName = "product-actions-trigger",
  includeAdd = true,
  includePin = true,
}: {
  set: AssetSet;
  controller: SetController;
  onError: (message: string | null) => void;
  onDeleted?: () => void;
  triggerClassName?: string;
  includeAdd?: boolean;
  includePin?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [opensUp, setOpensUp] = useState(false);
  const [busy, setBusy] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus();
    const onPointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const toggleMenu = () => {
    if (busy) return;
    if (!open && triggerRef.current && typeof triggerRef.current.getBoundingClientRect === "function") {
      const rect = triggerRef.current.getBoundingClientRect();
      setOpensUp(popoverOpensUp(rect, window.innerHeight || 720, 260));
    }
    setOpen((prev) => !prev);
  };

  const runAction = async (work: () => Promise<void>) => {
    setOpen(false);
    setBusy(true);
    onError(null);
    try {
      await work();
    } catch (err) {
      onError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const handleChooseCover = () => runAction(() => chooseSetCover(controller, set, onError));

  const handleResetCover = () => runAction(() => resetSetCover(controller, set));

  const handleDuplicate = () => runAction(() => duplicateSet(controller, set));

  const handleDelete = () => runAction(() => deleteSetWithConfirm(controller, set, onDeleted));

  return (
    <div
      className="product-actions as-tile-menu-wrap"
      ref={containerRef}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className={triggerClassName}
        aria-label={`${set.name}の操作`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        title="操作"
        disabled={busy}
        onClick={toggleMenu}
      >
        <Icon name="more" />
      </button>
      {open && (
        <div
          id={menuId}
          ref={menuRef}
          className={`product-actions-panel${opensUp ? " up" : ""}`}
          role="menu"
          onKeyDown={handleMenuKeyDown}
        >
          {includeAdd && (
            <button
              type="button"
              className="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                startAddingForSet(controller, set);
              }}
            >
              商品を追加
            </button>
          )}
          <button
            type="button"
            className="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              controller.form({ setId: set.id });
            }}
          >
            名前・対象を変更
          </button>
          <button
            type="button"
            className="button"
            role="menuitem"
            onClick={() => void handleDuplicate()}
          >
            複製
          </button>
          {includePin && (
            <button
              type="button"
              className="button"
              role="menuitem"
              onClick={() =>
                void runAction(async () => {
                  await controller.dispatch({ type: "pin", setId: set.id });
                })
              }
            >
              {set.pinned ? "ピン留めを外す" : "ピン留め"}
            </button>
          )}
          <button
            type="button"
            className="button"
            role="menuitem"
            onClick={() => void handleChooseCover()}
          >
            表紙画像を選ぶ
          </button>
          {set.coverPath !== null && (
            <button
              type="button"
              className="button"
              role="menuitem"
              onClick={() => void handleResetCover()}
            >
              商品画像を表紙に戻す
            </button>
          )}
          <button
            type="button"
            className="button danger"
            role="menuitem"
            onClick={() => void handleDelete()}
          >
            セットを削除
          </button>
        </div>
      )}
    </div>
  );
}

function SetListCard({
  set,
  viewMode,
  avatarMap,
  controller,
  onError,
}: {
  set: AssetSet;
  viewMode: ViewMode;
  avatarMap: ReadonlyMap<string, AvatarCard>;
  controller: SetController;
  onError: (message: string | null) => void;
}) {
  const contextMenu = useContextMenu();
  const [dragOver, setDragOver] = useState(false);
  const summary = formatSetSummary(set, avatarMap);
  const pending = setPendingCount(set);
  const targetTitle = set.avatarIds.length > 0
    ? set.avatarIds.map((id) => avatarMap.get(id)?.displayName ?? id).join("・")
    : "汎用";
  const setMenuProps = contextMenuProps(
    contextMenu,
    () => buildSetContextMenuEntries(set, controller, onError),
    { label: `${set.name}の操作` },
  );

  const handleDragOver = (event: ReactDragEvent<HTMLElement>) => {
    if (!hasProductDrag(event.dataTransfer)) return;
    event.preventDefault();
    if (event.dataTransfer) acceptProductDrop(event.dataTransfer);
    if (!dragOver) setDragOver(true);
  };

  const handleDragLeave = (event: ReactDragEvent<HTMLElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDragOver(false);
  };

  const handleDrop = (event: ReactDragEvent<HTMLElement>) => {
    setDragOver(false);
    if (!readDroppedBoothId(event.dataTransfer)) return;
    event.preventDefault();
    dropProductToTarget(controller, { setId: set.id }, event.dataTransfer, onError);
  };

  if (viewMode === "list") {
    return (
      <div
        className={`as-list-row${dragOver ? " is-drag-over" : ""}`}
        data-set-id={set.id}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        {...setMenuProps}
      >
        <a className="as-list-link" href={setHref(set.id)} title={`${set.name}（${targetTitle}）`}>
          <SetCover set={set} size={44} className="as-row-cover" />
          <span className="as-list-text">
            <span className="as-list-name-row">
              <span className="as-list-name">{set.name}</span>
              {pending > 0 && (
                <span
                  className="as-pending-badge"
                  data-pending-count={pending}
                  title={`派生元に${pending}件の更新があります`}
                >
                  更新 {pending}件
                </span>
              )}
            </span>
            <span className="as-list-meta">{summary}</span>
          </span>
        </a>
        <div className="as-list-actions">
          <button
            type="button"
            className={`as-icon-btn${set.pinned ? " is-active" : ""}`}
            aria-label={set.pinned ? `${set.name}のピン留めを外す` : `${set.name}をピン留め`}
            aria-pressed={set.pinned}
            title={set.pinned ? "ピン留めを外す" : "ピン留め"}
            onClick={() => void controller.dispatch({ type: "pin", setId: set.id })}
          >
            <Icon name="pin" filled={set.pinned} />
          </button>
          <SetActionsMenu set={set} controller={controller} onError={onError} />
        </div>
      </div>
    );
  }

  return (
    <article
      className={`as-tile${dragOver ? " is-drag-over" : ""}`}
      data-set-id={set.id}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      {...setMenuProps}
    >
      <a className="as-tile-link" href={setHref(set.id)} title={`${set.name}（${targetTitle}）`}>
        <div className="as-tile-cover-wrap">
          <SetCover set={set} className="as-tile-cover" />
          {pending > 0 && (
            <span
              className="as-pending-badge as-tile-pending"
              data-pending-count={pending}
              title={`派生元に${pending}件の更新があります`}
            >
              更新 {pending}件
            </span>
          )}
        </div>
        <div className="as-tile-foot">
          <span className="as-tile-info">
            <span className="as-tile-name">{set.name}</span>
            <span className="as-tile-meta">{summary}</span>
          </span>
        </div>
      </a>
      <button
        type="button"
        className={`as-icon-btn as-tile-pin${set.pinned ? " is-active" : ""}`}
        aria-label={set.pinned ? `${set.name}のピン留めを外す` : `${set.name}をピン留め`}
        aria-pressed={set.pinned}
        title={set.pinned ? "ピン留めを外す" : "ピン留め"}
        onClick={() => void controller.dispatch({ type: "pin", setId: set.id })}
      >
        <Icon name="pin" filled={set.pinned} />
      </button>
      <div className="as-tile-more">
        <SetActionsMenu set={set} controller={controller} onError={onError} />
      </div>
    </article>
  );
}

function AssetSetsListView({
  controller,
  avatarId,
  generic,
}: {
  controller: SetController;
  avatarId?: string;
  generic?: boolean;
}) {
  const [tab, setTab] = useState<ListTab>(() => (generic ? "generic" : "all"));
  const [showUnityGuide, setShowUnityGuide] = useState(false);
  const [avatarFilter, setAvatarFilter] = useState<string>(() => (generic ? "" : avatarId ?? ""));
  const [query, setQuery] = useState("");
  const [viewMode, setViewMode] = useState<ViewMode>(() => {
    const saved = readViewState<string>(LIST_VIEW_STATE_KEY, "grid");
    return saved === "list" ? "list" : "grid";
  });
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (generic) {
      setTab("generic");
      setAvatarFilter("");
    } else if (avatarId) {
      setTab("all");
      setAvatarFilter(avatarId);
    } else {
      setTab("all");
      setAvatarFilter("");
    }
  }, [avatarId, generic]);

  const avatarMap = useMemo(
    () => new Map(controller.avatars.map((avatar) => [avatar.id, avatar])),
    [controller.avatars],
  );

  const selectViewMode = (mode: ViewMode) => {
    setViewMode(mode);
    writeViewState(LIST_VIEW_STATE_KEY, mode);
  };

  const tabCounts = useMemo(() => {
    let pinned = 0;
    let genericCount = 0;
    for (const set of controller.sets) {
      if (set.pinned) pinned += 1;
      if (set.avatarIds.length === 0) genericCount += 1;
    }
    return {
      all: controller.sets.length,
      pinned,
      recent: controller.sets.length,
      generic: genericCount,
    };
  }, [controller.sets]);

  const filtered = useMemo(() => {
    const list = controller.sets.filter((set) => {
      if (tab === "pinned" && !set.pinned) return false;
      if (tab === "generic" && set.avatarIds.length !== 0) return false;
      if (tab !== "generic") {
        if (avatarFilter === GENERIC_FILTER_VALUE && set.avatarIds.length !== 0) return false;
        if (avatarFilter && avatarFilter !== GENERIC_FILTER_VALUE && !set.avatarIds.includes(avatarFilter)) {
          return false;
        }
      }
      if (query.trim()) {
        const haystack = setSearchHaystack(set, avatarMap, controller.items);
        if (!matchesSearch(haystack, query)) return false;
      }
      return true;
    });
    return [...list].sort(tab === "recent" ? compareRecent : comparePinnedSets);
  }, [controller.sets, controller.items, avatarMap, tab, avatarFilter, query]);

  const createOptions = useMemo(() => {
    if (tab !== "generic" && avatarFilter && avatarFilter !== GENERIC_FILTER_VALUE) {
      return { avatarId: avatarFilter };
    }
    return undefined;
  }, [tab, avatarFilter]);

  const countText =
    filtered.length === controller.sets.length
      ? `${controller.sets.length}`
      : `${filtered.length} / ${controller.sets.length}`;

  const resetFilters = () => {
    setTab("all");
    setAvatarFilter("");
    setQuery("");
    if (avatarId || generic) {
      window.location.hash = "#/sets";
    }
  };

  const missingFilterAvatar =
    avatarFilter && avatarFilter !== GENERIC_FILTER_VALUE && !avatarMap.has(avatarFilter);

  return (
    <section className="as-page" aria-label="マイセット">
      <div className="as-sticky-head">
        <div className="page-head as-page-head">
          <div className="as-heading">
            <h1>マイセット</h1>
            <span className="count" data-testid="sets-count">{countText}</span>
          </div>
          <div className="avatar-set-actions">
            {controller.openSavedAvatars && (
              <button type="button" className="button primary as-btn-with-icon"
                title="Unity を起動せず、プロジェクトのシーンや Prefab から作成します。"
                onClick={() => {
                  setShowUnityGuide(false);
                  controller.openSavedAvatars?.();
                }}>
                <Icon name="folder" />
                <span>保存済みアバターから</span>
              </button>
            )}
            <button type="button" className="button secondary as-btn-with-icon" aria-expanded={showUnityGuide}
              onClick={() => setShowUnityGuide(visible => !visible)}>
              <Icon name="unity" />
              <span>Unity から作成</span>
            </button>
            <button
              type="button"
              className={controller.openSavedAvatars ? "button secondary as-btn-with-icon" : "button primary as-btn-with-icon"}
              onClick={() => controller.form(createOptions)}
            >
              <Icon name="plus" />
              <span>新規セット</span>
            </button>
          </div>
        </div>

        {showUnityGuide && (
          <aside className="as-section avatar-set-guide" aria-label="Unity から作成する手順">
            <h2 className="as-section-title">開いている Unity から連携して作成する</h2>
            <ol>
              <li>設定で「Unity の中から使う」をオンにし、プロジェクトに {productName} のエディタ拡張を追加します。</li>
              <li>Unity の Hierarchy でアバターを右クリックし、<strong>{unityProductName()} → このアバターからマイセットを作る…</strong> を選びます。</li>
              <li>ここに開く確認画面で対象アバターと商品を確認し、作成ボタンを押します。</li>
            </ol>
            <div className="avatar-set-actions">
              <button className="button secondary" onClick={() => {
                setShowUnityGuide(false);
                jumpToAppLocation("#/settings", "settings-unity-bridge", "settings-unity");
              }}>Unity の設定へ</button>
              <button className="button" onClick={() => setShowUnityGuide(false)}>閉じる</button>
            </div>
          </aside>
        )}

        {error && (
          <div className="banner error as-inline-error" role="alert">
            <span className="banner-message">{error}</span>
            <button
              type="button"
              className="banner-close"
              aria-label="閉じる"
              onClick={() => setError(null)}
            >
              ×
            </button>
          </div>
        )}

        <div className="as-toolbar">
          <div className="as-search-wrap">
            <Icon name="search" className="as-search-icon" />
            <input
              type="search"
              className="search"
              aria-label="セット名・商品名で検索"
              placeholder="セット名・商品名で検索"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>

          {tab !== "generic" && (
            <select
              className="select-control as-filter-select"
              aria-label="対象アバター"
              value={avatarFilter}
              onChange={(event) => setAvatarFilter(event.target.value)}
            >
              <option value="">すべての対象</option>
              <option value={GENERIC_FILTER_VALUE}>汎用のみ</option>
              {missingFilterAvatar && <option value={avatarFilter}>{avatarFilter}</option>}
              {controller.avatars.map((avatar) => (
                <option key={avatar.id} value={avatar.id}>
                  {avatar.displayName}
                </option>
              ))}
            </select>
          )}

          <div className="as-view-switch" role="group" aria-label="表示形式">
            <button
              type="button"
              className={viewMode === "grid" ? "is-selected" : ""}
              aria-label="表紙で見る"
              aria-pressed={viewMode === "grid"}
              title="表紙で見る"
              onClick={() => selectViewMode("grid")}
            >
              <Icon name="grid" />
            </button>
            <button
              type="button"
              className={viewMode === "list" ? "is-selected" : ""}
              aria-label="リストで見る"
              aria-pressed={viewMode === "list"}
              title="リストで見る"
              onClick={() => selectViewMode("list")}
            >
              <Icon name="list" />
            </button>
          </div>
        </div>

        <div className="tabs as-tabs" role="tablist" aria-label="マイセットの絞り込み">
          {(
            [
              ["all", "すべて", tabCounts.all],
              ["pinned", "ピン留め", tabCounts.pinned],
              ["recent", "最近使った", null],
              ["generic", "汎用", tabCounts.generic],
            ] as const
          ).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              className={`tab${tab === key ? " active" : ""}`}
              onClick={() => {
                setTab(key);
                if (key === "generic") setAvatarFilter("");
              }}
            >
              <span>{label}</span>
              {count !== null && <span className="tab-count">{count}</span>}
            </button>
          ))}
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="empty as-empty">
          {controller.sets.length === 0 ? (
            <>
              <p>まだマイセットがありません。よく使う衣装やギミックをまとめることができます。</p>
              <button
                type="button"
                className="button primary as-btn-with-icon"
                onClick={() => controller.form(createOptions)}
              >
                <Icon name="plus" />
                <span>新規セット</span>
              </button>
            </>
          ) : (
            <>
              <p>該当するセットがありません。</p>
              <button type="button" className="button secondary" onClick={resetFilters}>
                すべてに戻る
              </button>
            </>
          )}
        </div>
      ) : (
        <div className={viewMode === "grid" ? "as-grid" : "as-list"}>
          {filtered.map((set) => (
            <SetListCard
              key={set.id}
              set={set}
              viewMode={viewMode}
              avatarMap={avatarMap}
              controller={controller}
              onError={setError}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function SetEntryRow({
  setId,
  folderId,
  entry,
  item,
  controller,
  onError,
  previewActive = false,
  isPreviewSelected = false,
  onSelectPreview,
}: {
  setId: string;
  folderId?: string;
  entry: SetEntry;
  item: ItemView | undefined;
  controller: SetController;
  onError: (message: string | null) => void;
  previewActive?: boolean;
  isPreviewSelected?: boolean;
  onSelectPreview?: (boothId: string) => void;
}) {
  const contextMenu = useContextMenu();
  const [filesOpen, setFilesOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const fileOptions = useMemo(() => collectEntryFileOptions(entry, item), [entry, item]);
  const displayTitle = item ? item.title : `見つからない商品（${entry.boothId}）`;
  const otherSets = useMemo(
    () => controller.sets.filter((candidate) => candidate.id !== setId),
    [controller.sets, setId],
  );

  const updateFiles = async (nextFiles: string[]) => {
    setBusy(true);
    onError(null);
    try {
      await controller.dispatch({
        type: "put",
        setId,
        ...(folderId ? { folderId } : {}),
        entry: { boothId: entry.boothId, files: nextFiles },
      });
    } catch (err) {
      onError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleFilename = (filename: string) => {
    const exists = entry.files.includes(filename);
    const next = exists
      ? entry.files.filter((name) => name !== filename)
      : [...entry.files, filename];
    void updateFiles(next);
  };

  const handleRemove = () => {
    onError(null);
    controller.remove(folderId ? { setId, folderId } : { setId }, entry);
  };

  const handleTitleClick = () => {
    if (!item) return;
    if (previewActive && onSelectPreview) {
      onSelectPreview(entry.boothId);
    } else {
      void openProductByBoothId(entry.boothId, (msg) => onError(msg));
    }
  };

  return (
    <div
      className={`as-entry-card${item ? "" : " is-missing"}${isPreviewSelected ? " is-selected" : ""}`}
      data-booth-id={entry.boothId}
      {...contextMenuProps(
        contextMenu,
        (): ContextMenuEntry[] => [
          item && previewActive && onSelectPreview
            ? {
                label: "プレビューで見る",
                onSelect: () => onSelectPreview(entry.boothId),
              }
            : null,
          item
            ? {
                label: "商品ページを開く",
                restoreFocus: false,
                onSelect: () => {
                  void openProductByBoothId(entry.boothId, (msg) => onError(msg));
                },
              }
            : null,
          {
            label: "使用ファイルを指定",
            checked: filesOpen,
            disabled: busy,
            onSelect: () => setFilesOpen((prev) => !prev),
          },
          item && otherSets.length > 0
            ? {
                label: "別セットへコピー",
                disabled: busy,
                children: otherSets.map((targetSet) => {
                  const alreadyIncluded = targetSet.entries.some((existing) => existing.boothId === entry.boothId);
                  return {
                    label: targetSet.name,
                    checked: alreadyIncluded,
                    disabled: alreadyIncluded,
                    hint: alreadyIncluded ? "追加済み" : undefined,
                    onSelect: () => {
                      onError(null);
                      void controller
                        .dispatch({
                          type: "put",
                          setId: targetSet.id,
                          entry: { boothId: entry.boothId, files: [...entry.files] },
                          onlyIfMissing: true,
                        })
                        .catch((err) => onError(errorText(err)));
                    },
                  };
                }),
              }
            : null,
          item
            ? {
                label: "商品名をコピー",
                onSelect: () => {
                  void copyToClipboard(item.title).catch((err) => onError(errorText(err)));
                },
              }
            : {
                label: "商品ID をコピー",
                onSelect: () => {
                  void copyToClipboard(entry.boothId).catch((err) => onError(errorText(err)));
                },
              },
          { kind: "separator" },
          {
            label: "セットから外す",
            danger: true,
            disabled: busy,
            onSelect: handleRemove,
          },
        ],
        { label: `${displayTitle}の操作` },
      )}
    >
      <div className="as-entry-row">
        {item ? (
          <Thumb path={item.thumbnailPath} url={item.thumbnailUrl} name={item.title} small />
        ) : (
          <div className="thumb placeholder small" aria-hidden="true">?</div>
        )}

        <div className="as-entry-main">
          <div className="as-entry-title-row">
            {item ? (
              <button
                type="button"
                className="as-entry-title-btn"
                title={previewActive ? "右パネルでプレビュー" : "商品ページを開く"}
                aria-pressed={previewActive ? isPreviewSelected : undefined}
                onClick={handleTitleClick}
              >
                {item.title}
              </button>
            ) : (
              <span className="as-entry-title-missing">ライブラリに見つからない商品</span>
            )}
            {!item && <span className="as-warn-tag">未登録・削除済み</span>}
            {item?.isAdult && <span className="as-warn-tag">R-18</span>}
            {item?.unpublished && <span className="badge">非公開</span>}
          </div>

          <div className="as-entry-sub">
            {item ? (
              <>
                {item.shop && <span>{item.shop}</span>}
                {item.genre && <span>{GENRE_LABEL[item.genre] ?? item.genre}</span>}
              </>
            ) : (
              <span>BOOTH ID: {entry.boothId}（セットからは自動で消えません）</span>
            )}
          </div>

          {entry.files.length > 0 && (
            <div className="as-entry-files-summary" aria-label="指定した使用ファイル">
              {entry.files.map((filename) => (
                <span key={filename} className="as-file-chip" title={filename}>
                  {filename}
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="as-entry-controls">
          {item && previewActive && (
            <button
              type="button"
              className="as-icon-btn"
              aria-label={`${item.title}の商品ページを開く`}
              title="商品ページを開く"
              onClick={() => void openProductByBoothId(entry.boothId, (msg) => onError(msg))}
            >
              <Icon name="open" />
            </button>
          )}
          <button
            type="button"
            className="button secondary as-file-toggle as-btn-with-icon"
            aria-expanded={filesOpen}
            disabled={busy}
            onClick={() => setFilesOpen((prev) => !prev)}
          >
            <Icon name="file" />
            <span>{entry.files.length > 0 ? `ファイル (${entry.files.length})` : "ファイル指定"}</span>
          </button>
          <button
            type="button"
            className="button secondary"
            aria-label={`${displayTitle}を外す`}
            disabled={busy}
            onClick={handleRemove}
          >
            外す
          </button>
        </div>
      </div>

      {filesOpen && (
        <div className="as-file-picker">
          <div className="as-file-picker-head">
            <span className="as-file-picker-title">使用ファイルを任意で記録</span>
            {entry.files.length > 0 && (
              <button
                type="button"
                className="button"
                disabled={busy}
                onClick={() => void updateFiles([])}
              >
                指定を解除
              </button>
            )}
          </div>

          {fileOptions.length === 0 ? (
            <p className="meta">この商品には選択できるファイル情報がまだありません。</p>
          ) : (
            <div className="as-file-picker-list">
              {fileOptions.map((option) => {
                const checked = entry.files.includes(option.filename);
                const stateClass =
                  option.source === "local"
                    ? " is-local"
                    : option.source === "missing" || option.source === "recorded"
                      ? " is-missing"
                      : "";
                return (
                  <label key={option.filename} className="as-file-option">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy}
                      onChange={() => toggleFilename(option.filename)}
                    />
                    <span className="as-file-option-name">
                      {option.filename}
                      {option.variation ? `（${option.variation}）` : ""}
                    </span>
                    <span className={`as-file-option-state${stateClass}`}>
                      {fileOptionStateLabel(option.source)}
                    </span>
                  </label>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function FolderActionsMenu({
  setId,
  folder,
  canDetach,
  controller,
  busy,
  onBusyChange,
  onError,
}: {
  setId: string;
  folder: SetFolder;
  canDetach: boolean;
  controller: SetController;
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  onError: (message: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [opensUp, setOpensUp] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus();
    const onPointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const toggleMenu = () => {
    if (busy) return;
    if (!open && triggerRef.current && typeof triggerRef.current.getBoundingClientRect === "function") {
      const rect = triggerRef.current.getBoundingClientRect();
      setOpensUp(popoverOpensUp(rect, window.innerHeight || 720, 180));
    }
    setOpen((prev) => !prev);
  };

  const runAction = async (work: () => Promise<void>) => {
    setOpen(false);
    onBusyChange(true);
    onError(null);
    try {
      await work();
    } catch (err) {
      onError(errorText(err));
    } finally {
      onBusyChange(false);
    }
  };

  const handleDetach = () => runAction(() => detachFolderWithConfirm(controller, setId, folder));

  const handleRemoveFolder = () => runAction(() => removeFolderWithConfirm(controller, setId, folder));

  return (
    <div
      className="product-actions as-tile-menu-wrap"
      ref={containerRef}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className="product-actions-trigger"
        aria-label={`${folder.name}の操作`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        title="フォルダの操作"
        disabled={busy}
        onClick={toggleMenu}
      >
        <Icon name="more" />
      </button>
      {open && (
        <div
          id={menuId}
          ref={menuRef}
          className={`product-actions-panel${opensUp ? " up" : ""}`}
          role="menu"
          onKeyDown={handleMenuKeyDown}
        >
          <button
            type="button"
            className="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              controller.renameFolder(setId, folder.id);
            }}
          >
            フォルダ名を変更
          </button>
          {canDetach && (
            <button
              type="button"
              className="button"
              role="menuitem"
              onClick={() => void handleDetach()}
            >
              切り離す
            </button>
          )}
          <button
            type="button"
            className="button danger"
            role="menuitem"
            onClick={() => void handleRemoveFolder()}
          >
            フォルダを削除
          </button>
        </div>
      )}
    </div>
  );
}

function DerivedFolderCard({
  set,
  folder,
  controller,
  onError,
  previewActive,
  previewBoothId,
  onSelectPreview,
}: {
  set: AssetSet;
  folder: SetFolder;
  controller: SetController;
  onError: (message: string | null) => void;
  previewActive: boolean;
  previewBoothId: string | null;
  onSelectPreview: (boothId: string) => void;
}) {
  const contextMenu = useContextMenu();
  const [expanded, setExpanded] = useState(true);
  const [dragOver, setDragOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const bodyId = useId();

  const parentSet = useMemo(
    () =>
      !folder.parentDeleted && folder.parentId
        ? controller.sets.find((s) => s.id === folder.parentId) ?? null
        : null,
    [controller.sets, folder.parentDeleted, folder.parentId],
  );

  const isEditingFolder =
    controller.editing?.setId === set.id && controller.editing?.folderId === folder.id;
  const isLinked = folder.parentId !== null && !folder.parentDeleted;
  const pending = folderPendingCount(folder);

  const handleDragOver = (event: ReactDragEvent<HTMLElement>) => {
    if (!hasProductDrag(event.dataTransfer)) return;
    event.preventDefault();
    if (event.dataTransfer) acceptProductDrop(event.dataTransfer);
    if (!dragOver) setDragOver(true);
  };

  const handleDragLeave = (event: ReactDragEvent<HTMLElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDragOver(false);
  };

  const handleDrop = (event: ReactDragEvent<HTMLElement>) => {
    setDragOver(false);
    if (!readDroppedBoothId(event.dataTransfer)) return;
    event.preventDefault();
    dropProductToTarget(controller, { setId: set.id, folderId: folder.id }, event.dataTransfer, onError);
  };

  return (
    <section
      className={`as-section${isEditingFolder ? " is-editing" : ""}${dragOver ? " is-drag-over" : ""}`}
      data-folder-id={folder.id}
      aria-label={`フォルダ ${folder.name}`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div
        className="as-section-head"
        {...contextMenuProps(
          contextMenu,
          (): ContextMenuEntry[] => {
            const runFolderAction = (work: () => Promise<void>) => {
              setBusy(true);
              onError(null);
              void work()
                .catch((err) => onError(errorText(err)))
                .finally(() => setBusy(false));
            };
            return [
              isEditingFolder
                ? {
                    label: "編集を完了",
                    onSelect: () => controller.finish(),
                  }
                : {
                    label: "商品を追加",
                    restoreFocus: false,
                    disabled: busy,
                    onSelect: () => startAddingForSet(controller, set, folder.id),
                  },
              isLinked
                ? {
                    label: "差分・同期",
                    restoreFocus: false,
                    disabled: busy || !parentSet,
                    onSelect: () => controller.sync(set.id, folder.id),
                  }
                : null,
              { kind: "separator" },
              {
                label: "フォルダ名を変更…",
                restoreFocus: false,
                disabled: busy,
                onSelect: () => controller.renameFolder(set.id, folder.id),
              },
              isLinked
                ? {
                    label: "切り離す",
                    restoreFocus: false,
                    disabled: busy,
                    onSelect: () => runFolderAction(() => detachFolderWithConfirm(controller, set.id, folder)),
                  }
                : null,
              { kind: "separator" },
              {
                label: "フォルダを削除",
                danger: true,
                restoreFocus: false,
                disabled: busy,
                onSelect: () => runFolderAction(() => removeFolderWithConfirm(controller, set.id, folder)),
              },
            ];
          },
          { label: `${folder.name}の操作` },
        )}
      >
        <div className="as-section-title-group">
          <h3 className="as-folder-heading">
            <button
              type="button"
              className="as-folder-toggle-bar"
              aria-expanded={expanded}
              aria-controls={bodyId}
              onClick={() => setExpanded((prev) => !prev)}
            >
              <Icon name="chevron" className={`as-folder-chevron${expanded ? " is-open" : ""}`} />
              <Icon name="folder" />
              <span className="as-section-title">{folder.name}</span>
              <span className="count">{folder.entries.length}点</span>
              {isEditingFolder && <span className="as-editing-badge">編集中</span>}
              {pending > 0 && (
                <span
                  className="as-pending-badge"
                  data-pending-count={pending}
                  title={`派生元に${pending}件の更新があります`}
                >
                  更新 {pending}件
                </span>
              )}
            </button>
          </h3>
          <div className="as-folder-origin">
            {folder.parentDeleted ? (
              <span className="as-folder-origin-note">派生元のセットは削除されました</span>
            ) : folder.parentId !== null ? (
              parentSet ? (
                <>
                  <span>派生元:</span>
                  <a href={setHref(parentSet.id)}>{parentSet.name}</a>
                </>
              ) : (
                <span className="as-warn-tag">派生元のセットが見つかりません</span>
              )
            ) : (
              <span className="as-folder-origin-note">派生元から切り離し済み</span>
            )}
          </div>
        </div>

        <div className="as-section-actions">
          {isEditingFolder ? (
            <button
              type="button"
              className="button primary"
              onClick={() => controller.finish()}
            >
              編集を完了
            </button>
          ) : (
            <button
              type="button"
              className="button secondary as-btn-with-icon"
              disabled={busy}
              onClick={() => startAddingForSet(controller, set, folder.id)}
            >
              <Icon name="plus" />
              <span>商品を追加</span>
            </button>
          )}
          {isLinked && (
            <button
              type="button"
              className="button secondary as-btn-with-icon"
              disabled={busy || !parentSet}
              title={
                parentSet
                  ? pending > 0
                    ? `派生元に${pending}件の更新があります`
                    : "派生元との差分を確認・反映"
                  : "派生元のセットが見つかりません"
              }
              onClick={() => controller.sync(set.id, folder.id)}
            >
              <Icon name="sync" />
              <span>差分・同期</span>
            </button>
          )}
          <FolderActionsMenu
            setId={set.id}
            folder={folder}
            canDetach={isLinked}
            controller={controller}
            busy={busy}
            onBusyChange={setBusy}
            onError={onError}
          />
        </div>
      </div>

      {expanded && (
        <div id={bodyId}>
          {folder.entries.length === 0 ? (
            <div className="as-section-empty">
              このフォルダに商品はまだありません。「商品を追加」から選ぶか、商品をここへドロップできます。
            </div>
          ) : (
            <div className="as-entry-list">
              {folder.entries.map((entry) => (
                <SetEntryRow
                  key={entry.boothId}
                  setId={set.id}
                  folderId={folder.id}
                  entry={entry}
                  item={controller.items[entry.boothId]}
                  controller={controller}
                  onError={onError}
                  previewActive={previewActive}
                  isPreviewSelected={previewActive && previewBoothId === entry.boothId}
                  onSelectPreview={onSelectPreview}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function ForkPickerDialog({
  set,
  controller,
  avatarMap,
  onClose,
  onError,
}: {
  set: AssetSet;
  controller: SetController;
  avatarMap: ReadonlyMap<string, AvatarCard>;
  onClose: () => void;
  onError: (message: string | null) => void;
}) {
  const [query, setQuery] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  const linkedParentIds = useMemo(
    () =>
      new Set(
        set.folders
          .filter((folder) => !folder.parentDeleted && folder.parentId !== null)
          .map((folder) => folder.parentId as string),
      ),
    [set.folders],
  );

  const candidates = useMemo(() => {
    return controller.sets
      .filter((candidate) => {
        if (candidate.id === set.id) return false;
        if (!query.trim()) return true;
        return matchesSearch(setSearchHaystack(candidate, avatarMap, controller.items), query);
      })
      .sort((a, b) => {
        const genericDiff = Number(b.avatarIds.length === 0) - Number(a.avatarIds.length === 0);
        if (genericDiff !== 0) return genericDiff;
        return comparePinnedSets(a, b);
      });
  }, [controller.sets, controller.items, set.id, query, avatarMap]);

  const handlePick = async (parentId: string) => {
    setBusyId(parentId);
    onError(null);
    try {
      const result = await controller.dispatch({ type: "fork", setId: set.id, parentId });
      if (result !== null) onClose();
    } catch (err) {
      onError(errorText(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <SetDialogFrame title="派生フォルダを追加" onClose={onClose} className="as-fork-dialog">
      <div className="as-fork-body">
        <p className="meta as-fork-note">
          親セット直下の商品とファイル指定をコピーします。親の中のフォルダは含みません。後から差分を選んで双方向に反映できます。
        </p>

        <div className="as-search-wrap">
          <Icon name="search" className="as-search-icon" />
          <input
            type="search"
            className="search"
            aria-label="派生元のセットを検索"
            placeholder="セット名・商品名で検索"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>

        <div className="as-fork-list">
          {candidates.length === 0 ? (
            <p className="meta">選べるセットがありません。</p>
          ) : (
            candidates.map((candidate) => {
              const alreadyLinked = linkedParentIds.has(candidate.id);
              return (
                <button
                  key={candidate.id}
                  type="button"
                  className="as-fork-item"
                  disabled={alreadyLinked || busyId !== null}
                  onClick={() => void handlePick(candidate.id)}
                >
                  <SetCover set={candidate} size={36} className="as-row-cover" />
                  <span className="as-fork-item-text">
                    <span className="as-fork-item-name">{candidate.name}</span>
                    <span className="as-fork-item-meta">
                      {formatSetSummary(candidate, avatarMap)}
                      {candidate.folders.length > 0 && ` ／ 直下 ${candidate.entries.length} 点`}
                    </span>
                  </span>
                  {alreadyLinked ? (
                    <span className="badge">追加済み</span>
                  ) : (
                    <Icon name="plus" />
                  )}
                </button>
              );
            })
          )}
        </div>

        <footer className="as-fork-dialog-foot">
          <button type="button" className="button secondary" onClick={onClose}>
            キャンセル
          </button>
        </footer>
      </div>
    </SetDialogFrame>
  );
}

function AssetSetDetailView({
  controller,
  id,
}: {
  controller: SetController;
  id: string;
}) {
  const [forkOpen, setForkOpen] = useState(false);
  const [rootDragOver, setRootDragOver] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewBoothId, setPreviewBoothId] = useState<string | null>(null);
  const rightPanel = useRightPanelPreviewOptional();
  const previewActive = rightPanel?.previewActive ?? false;
  const publishPreview = rightPanel?.publishPreview;
  const localUnity = useUnityOpen({
    notify: () => {},
    fail: (message) => setError(message),
  });

  const set = useMemo(
    () => controller.sets.find((candidate) => candidate.id === id) ?? null,
    [controller.sets, id],
  );

  const avatarMap = useMemo(
    () => new Map(controller.avatars.map((avatar) => [avatar.id, avatar])),
    [controller.avatars],
  );

  useEffect(() => {
    setForkOpen(false);
    setError(null);
    setPreviewBoothId(null);
  }, [id]);

  const previewItem = useMemo(
    () => (previewActive && previewBoothId ? controller.items[previewBoothId] ?? null : null),
    [previewActive, previewBoothId, controller.items],
  );
  const clearPreview = useCallback(() => setPreviewBoothId(null), []);

  useEffect(() => {
    publishPreview?.({ item: previewItem, clear: clearPreview });
  }, [publishPreview, previewItem, clearPreview]);

  useEffect(() => () => publishPreview?.(null), [publishPreview]);

  const handleCloseFork = useCallback(() => setForkOpen(false), []);
  const handleSelectPreview = useCallback((boothId: string) => {
    setPreviewBoothId(boothId);
  }, []);

  if (!set) {
    return (
      <section className="as-page" aria-label="マイセット詳細">
        <p className="as-detail-nav">
          <a className="button back-link as-btn-with-icon" href="#/sets">
            <Icon name="back" />
            <span>マイセット一覧</span>
          </a>
        </p>
        <div className="empty as-empty">
          <p>このセットは見つかりませんでした。</p>
          <a className="button secondary" href="#/sets">
            マイセット一覧へ戻る
          </a>
        </div>
      </section>
    );
  }

  const isEditingRoot =
    controller.editing?.setId === set.id && !controller.editing?.folderId;
  const isEditingFolderInThisSet =
    controller.editing?.setId === set.id && Boolean(controller.editing?.folderId);
  const totalUnique = uniqueItemCount(set);

  const handleRootDragOver = (event: ReactDragEvent<HTMLElement>) => {
    if (!hasProductDrag(event.dataTransfer)) return;
    event.preventDefault();
    if (event.dataTransfer) acceptProductDrop(event.dataTransfer);
    if (!rootDragOver) setRootDragOver(true);
  };

  const handleRootDragLeave = (event: ReactDragEvent<HTMLElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setRootDragOver(false);
  };

  const handleRootDrop = (event: ReactDragEvent<HTMLElement>) => {
    setRootDragOver(false);
    if (!readDroppedBoothId(event.dataTransfer)) return;
    event.preventDefault();
    dropProductToTarget(controller, { setId: set.id }, event.dataTransfer, setError);
  };

  return (
    <section className="as-page" aria-label={`マイセット詳細 ${set.name}`}>
      <p className="as-detail-nav">
        <a className="button back-link as-btn-with-icon" href="#/sets">
          <Icon name="back" />
          <span>マイセット一覧</span>
        </a>
      </p>

      {error && (
        <div className="banner error as-inline-error" role="alert">
          <span className="banner-message">{error}</span>
          <button
            type="button"
            className="banner-close"
            aria-label="閉じる"
            onClick={() => setError(null)}
          >
            ×
          </button>
        </div>
      )}

      <header className="as-hero">
        <div className="as-hero-cover-box">
          <SetCover set={set} className="as-hero-cover" />
        </div>

        <div className="as-hero-body">
          <div className="as-hero-meta-row">
            {set.avatarIds.length === 0 ? (
              <span className="badge">汎用</span>
            ) : (
              set.avatarIds.map((aid) => {
                const avatar = avatarMap.get(aid);
                return avatar ? (
                  <a
                    key={aid}
                    className="as-target-link"
                    href={`#/avatar/${encodeURIComponent(aid)}`}
                  >
                    {avatar.displayName}
                  </a>
                ) : (
                  <span key={aid} className="badge">{aid}</span>
                );
              })
            )}
            <span className="meta">
              {set.tools?.length ? "商品" : "合計"} {totalUnique}点{set.folders.length > 0 ? ` ・ 派生フォルダ ${set.folders.length}` : ""}
              {set.tools?.length ? ` ・ 使用ツール ${set.tools.length}件` : ""}
            </span>
          </div>

          <h1 className="as-hero-title">{set.name}</h1>

          <div className="as-hero-actions">
            {isEditingRoot ? (
              <>
                <button
                  type="button"
                  className="button primary"
                  onClick={() => controller.finish()}
                >
                  編集を完了
                </button>
                <button
                  type="button"
                  className="button secondary as-btn-with-icon"
                  onClick={() => startAddingForSet(controller, set)}
                >
                  <Icon name="plus" />
                  <span>続けて選ぶ</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                className="button primary as-btn-with-icon"
                title={isEditingFolderInThisSet ? "追加先をセット直下に戻して商品を追加" : undefined}
                onClick={() => startAddingForSet(controller, set)}
              >
                <Icon name="plus" />
                <span>{isEditingFolderInThisSet ? "直下に商品を追加" : "商品を追加"}</span>
              </button>
            )}

            <button
              type="button"
              className="button secondary as-btn-with-icon"
              disabled={totalUnique === 0 || (!controller.openUnityImport && localUnity.busy)}
              title={
                totalUnique === 0
                  ? "セットに商品を追加すると Unity に渡せます"
                  : "起動中の Unity と照合し、必要な .unitypackage を選んで検査のうえ順番に渡します"
              }
              onClick={() => {
                if (totalUnique === 0) return;
                setError(null);
                if (controller.openUnityImport) {
                  controller.openUnityImport(set);
                } else {
                  const meta = extractSetMetadata(set);
                  void localUnity.openSet({
                    setId: set.id,
                    setName: set.name,
                    avatarIds: set.avatarIds,
                    ...meta,
                  });
                }
              }}
            >
              <Icon name="unity" />
              <span>Unity に渡す</span>
            </button>

            <button
              type="button"
              className="button secondary as-btn-with-icon"
              onClick={() => setForkOpen(true)}
            >
              <Icon name="fork" />
              <span>派生フォルダを追加</span>
            </button>

            <button
              type="button"
              className="button secondary as-btn-with-icon"
              aria-pressed={set.pinned}
              onClick={() => void controller.dispatch({ type: "pin", setId: set.id })}
            >
              <Icon name="pin" filled={set.pinned} />
              <span>{set.pinned ? "ピン留め中" : "ピン留め"}</span>
            </button>

            <SetActionsMenu
              set={set}
              controller={controller}
              onError={setError}
              onDeleted={() => {
                window.location.hash = "#/sets";
              }}
              triggerClassName="button secondary as-hero-more-btn"
              includeAdd={false}
              includePin={false}
            />
          </div>
        </div>
      </header>

      {!!set.tools?.length && (
        <details className="as-section avatar-set-tools">
          <summary className="as-section-title">使用ツール <span className="count">{set.tools.length}件</span></summary>
          <p className="meta">Unity への一括 Import には含めません。設定の内容は保存されません。</p>
          {set.tools.map(tool => (
            <div key={tool.kind} className="avatar-set-tool">
              <span className="avatar-set-description">
                <strong>{tool.name}</strong>
                <span className="meta">{toolRelation(tool)}</span>
              </span>
              {tool.boothId && <button className="button secondary"
                aria-label={`${tool.name}の商品を見る`}
                onClick={() => void openProductByBoothId(tool.boothId!, setError)}>商品を見る</button>}
            </div>
          ))}
        </details>
      )}

      <section
        className={`as-section${isEditingRoot ? " is-editing" : ""}${rootDragOver ? " is-drag-over" : ""}`}
        data-section="root"
        aria-label="セット直下の商品"
        onDragOver={handleRootDragOver}
        onDragLeave={handleRootDragLeave}
        onDrop={handleRootDrop}
      >
        <div className="as-section-head">
          <div className="as-section-title-group">
            <div className="as-section-title-row">
              <h2 className="as-section-title">セット直下の商品</h2>
              <span className="count">{set.entries.length}点</span>
              {isEditingRoot && <span className="as-editing-badge">編集中</span>}
            </div>
          </div>
        </div>

        {set.entries.length === 0 ? (
          <div className="as-section-empty">
            セット直下に商品はまだありません。「商品を追加」から選ぶか、商品をここへドロップできます。
          </div>
        ) : (
          <div className="as-entry-list">
            {set.entries.map((entry) => (
              <SetEntryRow
                key={entry.boothId}
                setId={set.id}
                entry={entry}
                item={controller.items[entry.boothId]}
                controller={controller}
                onError={setError}
                previewActive={previewActive}
                isPreviewSelected={previewActive && previewBoothId === entry.boothId}
                onSelectPreview={handleSelectPreview}
              />
            ))}
          </div>
        )}
      </section>

      {set.folders.length > 0 && (
        <>
          <div className="as-folders-header">
            <h2>派生フォルダ（{set.folders.length}）</h2>
          </div>
          <div className="as-folders-stack">
            {set.folders.map((folder) => (
              <DerivedFolderCard
                key={folder.id}
                set={set}
                folder={folder}
                controller={controller}
                onError={setError}
                previewActive={previewActive}
                previewBoothId={previewBoothId}
                onSelectPreview={handleSelectPreview}
              />
            ))}
          </div>
        </>
      )}

      {forkOpen && (
        <ForkPickerDialog
          set={set}
          controller={controller}
          avatarMap={avatarMap}
          onClose={handleCloseFork}
          onError={setError}
        />
      )}
      {!controller.openUnityImport && localUnity.dialog}
    </section>
  );
}

export function AssetSetsPage({
  id,
  avatarId,
  generic,
}: {
  id?: string;
  avatarId?: string;
  generic?: boolean;
}) {
  const controller: SetController | null = useAssetSets();
  if (!controller) return null;
  if (id) {
    return <AssetSetDetailView controller={controller} id={id} />;
  }
  return <AssetSetsListView controller={controller} avatarId={avatarId} generic={generic} />;
}

function StripLane({
  title,
  sets,
  seeAllHref,
  createLabel,
  onCreate,
  controller,
  onError,
}: {
  title: string;
  sets: AssetSet[];
  seeAllHref: string;
  createLabel: string;
  onCreate: () => void;
  controller: SetController;
  onError: (message: string | null) => void;
}) {
  const contextMenu = useContextMenu();
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const preview = sets.slice(0, 3);

  return (
    <div className="as-strip-block">
      <div className="as-strip-head">
        <h2 className="as-strip-title">
          <span>{title}</span>
          <span className="count">{sets.length}</span>
        </h2>
        <div className="as-strip-actions">
          <a className="as-strip-see-all" href={seeAllHref}>
            すべて見る
          </a>
          <button
            type="button"
            className="as-icon-btn"
            aria-label={createLabel}
            title={createLabel}
            onClick={onCreate}
          >
            <Icon name="plus" />
          </button>
        </div>
      </div>

      {preview.length === 0 ? (
        <div className="as-strip-empty">
          <span>まだセットがありません</span>
          <button type="button" className="button secondary" onClick={onCreate}>
            新規セット
          </button>
        </div>
      ) : (
        <div className="as-strip-grid">
          {preview.map((set) => {
            const pending = setPendingCount(set);
            return (
              <a
                key={set.id}
                href={setHref(set.id)}
                data-set-id={set.id}
                className={`as-strip-card${dragOverId === set.id ? " is-drag-over" : ""}`}
                onDragOver={(event) => {
                  if (!hasProductDrag(event.dataTransfer)) return;
                  event.preventDefault();
                  if (event.dataTransfer) acceptProductDrop(event.dataTransfer);
                  if (dragOverId !== set.id) setDragOverId(set.id);
                }}
                onDragLeave={(event) => {
                  if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                  if (dragOverId === set.id) setDragOverId(null);
                }}
                onDrop={(event) => {
                  setDragOverId(null);
                  if (!readDroppedBoothId(event.dataTransfer)) return;
                  event.preventDefault();
                  dropProductToTarget(controller, { setId: set.id }, event.dataTransfer, onError);
                }}
                {...contextMenuProps(
                  contextMenu,
                  () => buildSetContextMenuEntries(set, controller, onError),
                  { label: `${set.name}の操作` },
                )}
              >
                <SetCover set={set} size={40} className="as-strip-card-cover" />
                <span className="as-strip-card-text">
                  <span className="as-strip-card-name">{set.name}</span>
                  <span className="as-strip-card-meta">
                    {uniqueItemCount(set)}点
                    {pending > 0 && ` ・ 更新 ${pending}件`}
                  </span>
                </span>
                {set.pinned && <Icon name="pin" filled className="as-strip-pin" />}
              </a>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function AvatarSetStrip({ avatarId }: { avatarId: string }) {
  const controller: SetController | null = useAssetSets();
  const [error, setError] = useState<string | null>(null);
  const avatar = useMemo(
    () => controller?.avatars.find((candidate) => candidate.id === avatarId) ?? null,
    [controller, avatarId],
  );

  const dedicated = useMemo(() => {
    if (!controller) return [];
    return controller.sets
      .filter((set) => set.avatarIds.includes(avatarId))
      .sort(comparePinnedSets);
  }, [controller, avatarId]);

  const genericSets = useMemo(() => {
    if (!controller) return [];
    return controller.sets
      .filter((set) => set.avatarIds.length === 0)
      .sort(comparePinnedSets);
  }, [controller]);

  if (!controller) return null;

  const dedicatedTitle = avatar ? `${avatar.displayName}のセット` : "このアバターのセット";

  if (dedicated.length === 0 && genericSets.length === 0) {
    return (
      <section className="as-strip as-strip-empty-row" aria-label="マイセット">
        <div className="as-strip-empty-summary">
          <Icon name="folder" />
          <span className="as-strip-empty-title">マイセット</span>
          <span className="as-strip-empty-hint">まだセットがありません</span>
        </div>
        <div className="as-strip-empty-actions">
          <button
            type="button"
            className="button secondary as-btn-with-icon"
            aria-label={`${dedicatedTitle}を新規作成`}
            onClick={() => controller.form({ avatarId })}
          >
            <Icon name="plus" />
            <span>新規セット</span>
          </button>
          <button
            type="button"
            className="button secondary"
            aria-label="汎用セットを新規作成"
            onClick={() => controller.form()}
          >
            汎用セットを作成
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="as-strip" aria-label="マイセット">
      {error && (
        <div className="banner error as-inline-error" role="alert">
          <span className="banner-message">{error}</span>
          <button
            type="button"
            className="banner-close"
            aria-label="閉じる"
            onClick={() => setError(null)}
          >
            ×
          </button>
        </div>
      )}
      <StripLane
        title={dedicatedTitle}
        sets={dedicated}
        seeAllHref={avatarSetsHref(avatarId)}
        createLabel={`${dedicatedTitle}を新規作成`}
        onCreate={() => controller.form({ avatarId })}
        controller={controller}
        onError={setError}
      />
      <StripLane
        title="汎用セット"
        sets={genericSets}
        seeAllHref="#/sets?generic=1"
        createLabel="汎用セットを新規作成"
        onCreate={() => controller.form()}
        controller={controller}
        onError={setError}
      />
    </section>
  );
}
