import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DragEvent as ReactDragEvent, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import "../assetSetPanel.css";
import { SetCover, useAssetSets } from "../assetSets";
import {
  SET_SPLIT_RATIO,
  clampSplitRatio,
  filterSets,
  findFolder,
  findSet,
  folderPendingCount,
  genreDisplayLabel,
  groupEntriesByGenre,
  acceptProductDrop,
  hasProductDrag,
  readDraggedProductId,
  readDraggedProductTitle,
  sameSetTarget,
  setAvatarSummary,
  setPendingCount,
  setTotalCount,
} from "../assetSetPanel";
import type { AssetSet, SetController, SetEntry, SetFolder, SetTarget } from "../assetSetTypes";
import { copyToClipboard } from "../clipboard";
import { confirmAction } from "../confirm";
import { FLOAT_PANEL_MOVED_EVENT } from "../floatingPanel";
import { ownValue } from "../lookup";
import { mediaSrc } from "../media";
import { openProductByBoothId } from "../productNavigation";
import type { ItemView } from "../types";
import { errorText } from "../ui";
import { contextMenuProps, useContextMenu, type ContextMenuEntry } from "./ContextMenu";
import { FolderGlyph } from "./glyphs";
import type { RightPanelValue } from "./RightPanel";

function ChevronGlyph({ direction }: { direction: "up" | "down" }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {direction === "up" ? <path d="m2.5 7.5 3.5-3.5 3.5 3.5" /> : <path d="m2.5 4.5 3.5 3.5 3.5-3.5" />}
    </svg>
  );
}

function UnpinGlyph() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2" y="2.5" width="10" height="9" rx="1.5" />
      <path d="M2 5.5h10M6.5 2.5v3" />
    </svg>
  );
}

function RemoveGlyph() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.5 6h7" />
    </svg>
  );
}

function BackArrowGlyph() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M9.5 6H2.5M5.5 3 2.5 6l3 3" />
    </svg>
  );
}

function RowThumb({ item, fallback }: { item: ItemView | undefined; fallback: string }) {
  const [failed, setFailed] = useState(false);
  const path = item?.thumbnailPath ?? null;
  const url = item?.thumbnailUrl ?? null;
  useEffect(() => {
    setFailed(false);
  }, [path, url]);
  const src = failed ? null : mediaSrc(path, url);
  if (!src) {
    const letter = (item?.title ?? fallback).trim().slice(0, 1) || "?";
    return (
      <span className="asset-set-row-thumb placeholder" aria-hidden="true">
        {letter}
      </span>
    );
  }
  return (
    <img
      className="asset-set-row-thumb"
      src={src}
      alt=""
      loading="lazy"
      draggable={false}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

function EntryRow({
  entry,
  item,
  target,
  showGenre,
  onPreview,
  onRemove,
  onFail,
}: {
  entry: SetEntry;
  item: ItemView | undefined;
  target: SetTarget;
  showGenre: boolean;
  onPreview: (item: ItemView) => void;
  onRemove: (target: SetTarget, entry: SetEntry) => void;
  onFail: (message: string) => void;
}) {
  const contextMenu = useContextMenu();
  const title = item?.title || `商品 #${entry.boothId}`;
  const fileNote = entry.files.length > 0 ? `ファイル${entry.files.length}件` : "";
  const baseSub = item
    ? showGenre
      ? genreDisplayLabel(item.genre)
      : item.shop || "ショップ未設定"
    : "ライブラリに見つかりません";
  const sub = fileNote ? `${baseSub}・${fileNote}` : baseSub;
  return (
    <li
      className="asset-set-row"
      data-booth-id={entry.boothId}
      {...contextMenuProps(
        contextMenu,
        (): ContextMenuEntry[] => [
          item
            ? {
                label: "プレビューで見る",
                onSelect: () => onPreview(item),
              }
            : null,
          item
            ? {
                label: "商品ページを開く",
                restoreFocus: false,
                onSelect: () => {
                  void openProductByBoothId(entry.boothId, onFail);
                },
              }
            : null,
          {
            label: "詳細ページでファイル指定",
            restoreFocus: false,
            onSelect: () => {
              window.location.hash = `#/sets/${encodeURIComponent(target.setId)}`;
            },
          },
          item
            ? {
                label: "商品名をコピー",
                onSelect: () => {
                  void copyToClipboard(item.title).catch((err) => onFail(errorText(err)));
                },
              }
            : {
                label: "商品ID をコピー",
                onSelect: () => {
                  void copyToClipboard(entry.boothId).catch((err) => onFail(errorText(err)));
                },
              },
          { kind: "separator" },
          {
            label: "セットから外す",
            danger: true,
            onSelect: () => onRemove(target, entry),
          },
        ],
        { label: `${title}の操作` },
      )}
    >
      <button
        type="button"
        className="asset-set-row-pick"
        disabled={!item}
        title={item ? `${title}をプレビュー` : title}
        onClick={() => {
          if (item) onPreview(item);
        }}
      >
        <RowThumb item={item} fallback={title} />
        <span className="asset-set-row-text">
          <span className="asset-set-row-title">{title}</span>
          <span className="asset-set-row-sub">{sub}</span>
        </span>
      </button>
      <button
        type="button"
        className="asset-set-row-remove"
        aria-label={`${title}を外す`}
        title="セットから外す"
        onClick={() => onRemove(target, entry)}
      >
        <RemoveGlyph />
      </button>
    </li>
  );
}

function useProductDropTarget(
  controller: SetController | null,
  target: SetTarget | null,
  onFail: (message: string) => void,
) {
  const [hot, setHot] = useState(false);

  const onDragOver = useCallback(
    (event: ReactDragEvent<HTMLElement>) => {
      if (!controller || !target || !hasProductDrag(event.dataTransfer)) return;
      event.preventDefault();
      event.stopPropagation();
      acceptProductDrop(event.dataTransfer);
      setHot(true);
    },
    [controller, target],
  );

  const onDragLeave = useCallback((event: ReactDragEvent<HTMLElement>) => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
    setHot(false);
  }, []);

  const onDrop = useCallback(
    (event: ReactDragEvent<HTMLElement>) => {
      setHot(false);
      if (!controller || !target) return;
      const boothId = readDraggedProductId(event.dataTransfer);
      if (!boothId) return;
      event.preventDefault();
      event.stopPropagation();
      const title = readDraggedProductTitle(event.dataTransfer) ?? ownValue(controller.items, boothId)?.title;
      void controller.drop(target, boothId, title).catch((err) => onFail(errorText(err)));
    },
    [controller, target, onFail],
  );

  return { hot, dragProps: { onDragOver, onDragLeave, onDrop } };
}

function SetSwitcherMenu({
  sets,
  currentId,
  onSelect,
}: {
  sets: readonly AssetSet[];
  currentId: string;
  onSelect: (setId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLButtonElement>("[role='menuitemradio']")?.focus();
    const onPointer = (event: PointerEvent) => {
      const node = event.target as Node;
      if (!triggerRef.current?.contains(node) && !menuRef.current?.contains(node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const anchor = open ? triggerRef.current?.getBoundingClientRect() : null;
  const viewWidth = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1280;
  const viewHeight = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 800;
  const left = anchor ? Math.max(8, Math.min(anchor.left, viewWidth - 236)) : 8;
  const top = anchor ? Math.min(anchor.bottom + 4, Math.max(8, viewHeight - 200)) : 8;

  const menu = (
    <div
      ref={menuRef}
      className="asset-set-menu-popover"
      role="menu"
      aria-label="表示するセットを切り替え"
      style={anchor ? { top, left } : undefined}
    >
      {sets.map((set) => (
        <button
          key={set.id}
          type="button"
          role="menuitemradio"
          aria-checked={set.id === currentId}
          className="asset-set-menu-item"
          onClick={() => {
            setOpen(false);
            onSelect(set.id);
          }}
        >
          <SetCover set={set} size={22} />
          <span className="asset-set-menu-item-name">{set.name}</span>
          <span className="asset-set-count">{setTotalCount(set)}点</span>
        </button>
      ))}
    </div>
  );

  return (
    <div className="asset-set-switcher">
      <button
        ref={triggerRef}
        type="button"
        className="button secondary"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        セットを切り替え
        <ChevronGlyph direction="down" />
      </button>
      {open && (typeof document !== "undefined" ? createPortal(menu, document.body) : menu)}
    </div>
  );
}

function SetBrowseRow({
  set,
  controller,
  panel,
  isEditing,
  onSelect,
  onStartEdit,
  onFail,
}: {
  set: AssetSet;
  controller: SetController;
  panel: RightPanelValue;
  isEditing: boolean;
  onSelect: (setId: string) => void;
  onStartEdit: (target: SetTarget) => void;
  onFail: (message: string) => void;
}) {
  const contextMenu = useContextMenu();
  const target = useMemo<SetTarget>(() => ({ setId: set.id }), [set.id]);
  const { hot, dragProps } = useProductDropTarget(controller, target, onFail);
  const summary = setAvatarSummary(set, controller.avatars);
  const total = setTotalCount(set);
  const pending = setPendingCount(set);
  return (
    <li
      className={hot ? "asset-set-browse-item drop-hot" : "asset-set-browse-item"}
      {...dragProps}
      {...contextMenuProps(
        contextMenu,
        (): ContextMenuEntry[] => [
          {
            label: "開く",
            onSelect: () => onSelect(set.id),
          },
          {
            label: "セット詳細ページを開く",
            restoreFocus: false,
            onSelect: () => {
              window.location.hash = `#/sets/${encodeURIComponent(set.id)}`;
            },
          },
          {
            label: "商品を追加",
            onSelect: () => onStartEdit(target),
          },
          {
            label: "下に固定",
            disabled: isEditing && panel.setPinned,
            onSelect: () => {
              if (isEditing) panel.pinEditingSet();
              else onStartEdit(target);
            },
          },
          {
            label: set.pinned ? "ピン留めを外す" : "ピン留め",
            onSelect: () => {
              void controller.dispatch({ type: "pin", setId: set.id }).catch((err) => onFail(errorText(err)));
            },
          },
          {
            label: "複製",
            onSelect: () => {
              void controller
                .dispatch({ type: "duplicate", setId: set.id })
                .then((createdId) => {
                  if (createdId) onSelect(createdId);
                })
                .catch((err) => onFail(errorText(err)));
            },
          },
          { kind: "separator" },
          {
            label: "削除",
            danger: true,
            restoreFocus: false,
            onSelect: () => {
              void (async () => {
                try {
                  const ok = await confirmAction(
                    `セット「${set.name}」を削除しますか？\nセットに入っている商品やファイルはライブラリに残ります。`,
                  );
                  if (!ok) return;
                  await controller.dispatch({ type: "delete", setId: set.id });
                } catch (err) {
                  onFail(errorText(err));
                }
              })();
            },
          },
        ],
        { label: `${set.name}の操作` },
      )}
    >
      <button
        type="button"
        className="asset-set-browse-btn"
        onClick={() => onSelect(set.id)}
      >
        <SetCover set={set} size={36} />
        <span className="asset-set-browse-info">
          <span className="asset-set-browse-name-row">
            <span className="asset-set-browse-name">{set.name}</span>
            {isEditing && <span className="asset-set-editing-tag">編集中</span>}
            {pending > 0 && (
              <span
                className="badge asset-set-pending-badge"
                title={`派生元のセットに未反映の変更が ${pending} 件あります`}
              >
                派生元の更新 {pending} 件
              </span>
            )}
          </span>
          <span className="asset-set-browse-sub">
            <span className="asset-set-browse-summary">{summary}</span>
            <span className="asset-set-count">
              {total}点{set.folders.length > 0 ? `・フォルダ${set.folders.length}` : ""}
            </span>
          </span>
        </span>
      </button>
    </li>
  );
}

function SetTargetSection({
  title,
  isFolder,
  folder,
  pending = 0,
  entries,
  target,
  controller,
  panel,
  onStartEdit,
  onRemove,
  emptyText,
}: {
  title: string;
  isFolder: boolean;
  folder?: SetFolder;
  pending?: number;
  entries: readonly SetEntry[];
  target: SetTarget;
  controller: SetController;
  panel: RightPanelValue;
  onStartEdit: (target: SetTarget) => void;
  onRemove: (target: SetTarget, entry: SetEntry) => void;
  emptyText: string;
}) {
  const contextMenu = useContextMenu();
  const { hot, dragProps } = useProductDropTarget(controller, target, panel.fail);
  const isEditingTarget = sameSetTarget(controller.editing, target);
  const groups = useMemo(() => groupEntriesByGenre(entries, controller.items), [entries, controller.items]);
  const isLinked = Boolean(folder && folder.parentId !== null && !folder.parentDeleted);
  const parentSet = isLinked && folder?.parentId ? findSet(controller.sets, folder.parentId) : null;
  const folderMenuProps =
    isFolder && folder
      ? contextMenuProps(
          contextMenu,
          (): ContextMenuEntry[] => [
            isEditingTarget
              ? {
                  label: "完了",
                  onSelect: () => controller.finish(),
                }
              : {
                  label: "商品を追加",
                  onSelect: () => onStartEdit(target),
                },
            isLinked
              ? {
                  label: "差分・同期",
                  disabled: !parentSet,
                  restoreFocus: false,
                  onSelect: () => controller.sync(target.setId, folder.id),
                }
              : null,
            { kind: "separator" },
            {
              label: "フォルダ名を変更…",
              restoreFocus: false,
              onSelect: () => controller.renameFolder(target.setId, folder.id),
            },
            isLinked
              ? {
                  label: "切り離す",
                  restoreFocus: false,
                  onSelect: () => {
                    void (async () => {
                      try {
                        const ok = await confirmAction(
                          `フォルダ「${folder.name}」と派生元セットのつながりを解除しますか？\nフォルダ内の商品はそのまま残ります。`,
                        );
                        if (!ok) return;
                        await controller.dispatch({ type: "detach", setId: target.setId, folderId: folder.id });
                      } catch (err) {
                        panel.fail(errorText(err));
                      }
                    })();
                  },
                }
              : null,
            { kind: "separator" },
            {
              label: "フォルダを削除",
              danger: true,
              restoreFocus: false,
              onSelect: () => {
                void (async () => {
                  try {
                    const ok = await confirmAction(
                      `フォルダ「${folder.name}」を削除しますか？\nライブラリ内の商品やファイル、派生元のセットは残ります。`,
                    );
                    if (!ok) return;
                    await controller.dispatch({ type: "removeFolder", setId: target.setId, folderId: folder.id });
                  } catch (err) {
                    panel.fail(errorText(err));
                  }
                })();
              },
            },
          ],
          { label: `${folder.name}の操作` },
        )
      : undefined;

  return (
    <section
      className={hot ? "asset-set-section drop-hot" : "asset-set-section"}
      data-set-target={target.folderId ? `${target.setId}:${target.folderId}` : target.setId}
      {...dragProps}
    >
      <div className="asset-set-section-head" {...folderMenuProps}>
        <div className="asset-set-section-title">
          {isFolder && <FolderGlyph />}
          <span className="asset-set-section-title-text" title={title}>{title}</span>
          <span className="asset-set-count">{entries.length}点</span>
          {isFolder && pending > 0 && target.folderId && (
            <button
              type="button"
              className="button secondary asset-set-pending-badge is-action"
              title={`派生元のセットに未反映の変更が ${pending} 件あります。変更内容を確認して反映できます。`}
              onClick={() => controller.sync(target.setId, target.folderId!)}
            >
              変更を確認 <span className="label-detail">{pending} 件</span>
            </button>
          )}
        </div>
        <div className="asset-set-section-actions">
          {isEditingTarget ? (
            <>
              <span className="asset-set-editing-tag">編集中</span>
              {!panel.setPinned && (
                <>
                  <button type="button" className="button secondary" onClick={panel.pinEditingSet}>
                    下に固定
                  </button>
                  <button type="button" className="button secondary" onClick={controller.finish}>
                    完了
                  </button>
                </>
              )}
            </>
          ) : (
            <button
              type="button"
              className={isFolder ? "button secondary" : "button primary"}
              onClick={() => onStartEdit(target)}
            >
              商品を追加
            </button>
          )}
        </div>
      </div>
      {entries.length === 0 ? (
        <p className="asset-set-empty">{emptyText}</p>
      ) : (
        groups.map((group) => (
          <div key={group.key}>
            <div className="asset-set-group-head">
              <span>{group.label}</span>
              <span className="asset-set-count">{group.entries.length}</span>
            </div>
            <ul className="asset-set-rows">
              {group.entries.map((entry) => (
                <EntryRow
                  key={entry.boothId}
                  entry={entry}
                  item={ownValue(controller.items, entry.boothId)}
                  target={target}
                  showGenre={false}
                  onPreview={panel.previewItem}
                  onRemove={onRemove}
                  onFail={panel.fail}
                />
              ))}
            </ul>
          </div>
        ))
      )}
      {!isFolder && (
        <div className="asset-set-dropbox" aria-hidden="true">
          商品をここにドロップして追加
        </div>
      )}
    </section>
  );
}

/**
 * Right panel "セット" tab: view-only browse & switch across sets, with explicit
 * 「商品を追加」 actions to begin editing a set root or folder.
 */
export function SetsTab({ panel }: { panel: RightPanelValue; floating: boolean }) {
  const controller = useAssetSets();
  const [query, setQuery] = useState("");

  const sortedSets = useMemo(
    () => (controller ? filterSets(controller.sets, controller.avatars, controller.items, "") : []),
    [controller],
  );
  const filteredSets = useMemo(
    () => (controller ? filterSets(controller.sets, controller.avatars, controller.items, query) : []),
    [controller, query],
  );

  const viewedSet = controller ? findSet(controller.sets, panel.browsedSetId) : null;
  const editingSet = controller?.editing ? findSet(controller.sets, controller.editing.setId) : null;
  const editingFolder = editingSet ? findFolder(editingSet, controller?.editing?.folderId) : null;

  const handleRemove = useCallback(
    (target: SetTarget, entry: SetEntry) => {
      if (!controller) return;
      controller.remove(target, entry);
    },
    [controller],
  );

  const handleStartEdit = useCallback(
    (target: SetTarget) => {
      if (!controller) return;
      const alreadyEditing = controller.editing !== null;
      controller.start(target);
      // When editing transitions null -> target, RightPanelProvider snapshots prior state and pins.
      // When switching target while already editing (e.g. unpinned), explicitly re-pin without
      // overwriting the original prior-state snapshot.
      if (alreadyEditing) panel.pinEditingSet();
    },
    [controller, panel],
  );

  if (!controller) {
    return (
      <div className="right-panel-empty">
        <p className="meta">セットを読み込めませんでした。</p>
      </div>
    );
  }

  // Never show the banner while viewing the editing set itself (even when unpinned);
  // keep it while browsing a different set or the set list.
  const showEditingBanner = editingSet != null && (viewedSet == null || viewedSet.id !== editingSet.id);

  return (
    <div className="asset-set-tab">
      {showEditingBanner && editingSet && (
        <div className="asset-set-editing-banner" role="status">
          <div className="asset-set-editing-banner-info">
            <span className="asset-set-editing-tag">編集中</span>
            <button
              type="button"
              className="asset-set-editing-banner-link"
              title={editingFolder ? `${editingSet.name} / ${editingFolder.name}` : editingSet.name}
              onClick={() => panel.setBrowsedSetId(editingSet.id)}
            >
              {editingFolder ? `${editingSet.name} / ${editingFolder.name}` : editingSet.name}
            </button>
          </div>
          {!panel.setPinned && (
            <div className="asset-set-editing-banner-actions">
              <button type="button" className="button secondary" onClick={panel.pinEditingSet}>
                下に固定
              </button>
              <button type="button" className="button secondary" onClick={controller.finish}>
                完了
              </button>
            </div>
          )}
        </div>
      )}

      {viewedSet ? (
        <div className="asset-set-detail">
          <div className="asset-set-tab-nav">
            <button
              type="button"
              className="button secondary"
              onClick={() => panel.setBrowsedSetId(null)}
            >
              <BackArrowGlyph />
              一覧
            </button>
            {sortedSets.length > 1 && (
              <SetSwitcherMenu
                sets={sortedSets}
                currentId={viewedSet.id}
                onSelect={(id) => panel.setBrowsedSetId(id)}
              />
            )}
          </div>

          <div className="asset-set-detail-head">
            <SetCover set={viewedSet} size={46} />
            <div className="asset-set-detail-meta">
              <h2 className="asset-set-detail-title">{viewedSet.name}</h2>
              <p className="asset-set-detail-sub">
                {setAvatarSummary(viewedSet, controller.avatars)}・{setTotalCount(viewedSet)}点
              </p>
            </div>
          </div>

          <SetTargetSection
            title={viewedSet.folders.length > 0 ? "セット直下" : "入っている商品"}
            isFolder={false}
            entries={viewedSet.entries}
            target={{ setId: viewedSet.id }}
            controller={controller}
            panel={panel}
            onStartEdit={handleStartEdit}
            onRemove={handleRemove}
            emptyText="まだ商品がありません。「商品を追加」から追加できます。"
          />

          {viewedSet.folders.map((folder) => (
            <SetTargetSection
              key={folder.id}
              title={folder.name}
              isFolder
              folder={folder}
              pending={folderPendingCount(folder)}
              entries={folder.entries}
              target={{ setId: viewedSet.id, folderId: folder.id }}
              controller={controller}
              panel={panel}
              onStartEdit={handleStartEdit}
              onRemove={handleRemove}
              emptyText="このフォルダに商品はありません。"
            />
          ))}
        </div>
      ) : (
        <>
          {controller.sets.length > 0 && (
            <input
              type="search"
              className="search asset-set-search"
              value={query}
              placeholder="セット名・アバター・商品名で検索"
              aria-label="セットを検索"
              onChange={(event) => setQuery(event.target.value)}
            />
          )}
          {controller.sets.length === 0 ? (
            <div className="right-panel-empty">
              <p className="meta">まだセットがありません。</p>
              <button type="button" className="button secondary" onClick={() => controller.form()}>
                新規セット
              </button>
            </div>
          ) : filteredSets.length === 0 ? (
            <p className="asset-set-empty">条件に合うセットはありません。</p>
          ) : (
            <ul className="asset-set-browse-list" aria-label="セット一覧">
              {filteredSets.map((set) => (
                <SetBrowseRow
                  key={set.id}
                  set={set}
                  controller={controller}
                  panel={panel}
                  isEditing={controller.editing?.setId === set.id}
                  onSelect={(id) => panel.setBrowsedSetId(id)}
                  onStartEdit={handleStartEdit}
                  onFail={panel.fail}
                />
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

/**
 * Horizontal splitter between the upper right-panel tab body and the pinned bottom set pane.
 * Uses `.resize-separator` so `BrowserPanel`'s `useDockedArea` hides the native WebView during drags.
 */
export function SetSplitSeparator({
  ratio,
  onChange,
}: {
  ratio: number;
  onChange: (next: number) => void;
}) {
  const drag = useRef<{ pointerId: number; startY: number; startRatio: number; span: number } | null>(null);

  useEffect(() => () => {
    document.body.style.removeProperty("user-select");
  }, []);

  const notifyGeometry = () => {
    if (typeof window !== "undefined") window.dispatchEvent(new Event(FLOAT_PANEL_MOVED_EVENT));
  };

  const endDrag = (element?: HTMLElement | null) => {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    try {
      element?.releasePointerCapture?.(current.pointerId);
    } catch {
      // Already released.
    }
    document.body.style.removeProperty("user-select");
    notifyGeometry();
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const panelEl = event.currentTarget.closest<HTMLElement>(".right-panel");
    const headHeight = panelEl?.querySelector<HTMLElement>(".right-panel-head")?.getBoundingClientRect().height ?? 48;
    const panelHeight = panelEl?.getBoundingClientRect().height ?? 640;
    const span = Math.max(160, panelHeight - headHeight);
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Fall back without capture in synthetic test environments.
    }
    drag.current = { pointerId: event.pointerId, startY: event.clientY, startRatio: ratio, span };
    document.body.style.userSelect = "none";
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current || event.pointerId !== current.pointerId) return;
    const next = clampSplitRatio(current.startRatio + (current.startY - event.clientY) / current.span);
    onChange(next);
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current || event.pointerId !== drag.current.pointerId) return;
    const next = clampSplitRatio(drag.current.startRatio + (drag.current.startY - event.clientY) / drag.current.span);
    onChange(next);
    endDrag(event.currentTarget);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      onChange(clampSplitRatio(ratio + SET_SPLIT_RATIO.step));
      notifyGeometry();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      onChange(clampSplitRatio(ratio - SET_SPLIT_RATIO.step));
      notifyGeometry();
    } else if (event.key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      onChange(SET_SPLIT_RATIO.default);
      notifyGeometry();
    }
  };

  return (
    <div
      className="resize-separator asset-set-split-separator"
      role="separator"
      aria-orientation="horizontal"
      aria-label="下のセット欄の高さ"
      aria-valuemin={Math.round(SET_SPLIT_RATIO.min * 100)}
      aria-valuemax={Math.round(SET_SPLIT_RATIO.max * 100)}
      aria-valuenow={Math.round(ratio * 100)}
      tabIndex={0}
      title="ドラッグまたは上下キーで高さを調整、ダブルクリックか Home で初期化"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={(event) => endDrag(event.currentTarget)}
      onLostPointerCapture={(event) => endDrag(event.currentTarget)}
      onDoubleClick={() => {
        onChange(SET_SPLIT_RATIO.default);
        notifyGeometry();
      }}
      onKeyDown={onKeyDown}
    />
  );
}

/**
 * Pinned bottom editing pane rendered under Preview / Files / WebView in the right panel.
 */
export function PinnedAssetSetPane({ panel }: { panel: RightPanelValue }) {
  const controller = useAssetSets();
  const editing = controller?.editing ?? null;
  const editingSet = controller && editing ? findSet(controller.sets, editing.setId) : null;
  const editingFolder = editingSet && editing?.folderId ? findFolder(editingSet, editing.folderId) : null;

  const activeTarget = useMemo<SetTarget | null>(() => {
    if (!editingSet) return null;
    if (editing?.folderId) {
      return editingFolder ? { setId: editingSet.id, folderId: editingFolder.id } : null;
    }
    return { setId: editingSet.id };
  }, [editing?.folderId, editingFolder, editingSet]);

  const { hot, dragProps } = useProductDropTarget(controller, activeTarget, panel.fail);

  const handleRemove = useCallback(
    (target: SetTarget, entry: SetEntry) => {
      if (!controller) return;
      controller.remove(target, entry);
    },
    [controller],
  );

  if (!controller || !editingSet || !activeTarget) return null;

  const entries = editingFolder ? editingFolder.entries : editingSet.entries;
  const primaryTitle = editingFolder ? editingFolder.name : editingSet.name;
  const contextLabel = editingFolder
    ? editingSet.name
    : setAvatarSummary(editingSet, controller.avatars);
  const editingFolderPending = editingFolder ? folderPendingCount(editingFolder) : 0;
  const countLabel = `${entries.length}点`;
  const sectionClass = [
    "asset-set-pinned",
    panel.setCollapsed ? "is-collapsed" : "",
    hot ? "drop-hot" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <section
      className={sectionClass}
      aria-label="編集中のセット"
      style={{ ["--asset-set-split-ratio" as string]: String(panel.setSplitRatio) }}
      data-editing-set-id={editingSet.id}
      data-editing-folder-id={editingFolder?.id ?? ""}
      {...dragProps}
    >
      <div className="asset-set-pinned-head">
        <div className="asset-set-pinned-bar">
          <div className="asset-set-kicker">
            <span className="asset-set-editing-tag">編集中</span>
            <span className="asset-set-kicker-text" title={contextLabel}>
              {contextLabel}
            </span>
          </div>
          <div className="asset-set-pinned-actions">
            <button
              type="button"
              className="asset-set-pinned-btn"
              aria-label="固定解除"
              title="固定解除（セットタブで開く）"
              onClick={panel.unpinEditingSet}
            >
              <UnpinGlyph />
              <span className="asset-set-unpin-label">固定解除</span>
            </button>
            <button
              type="button"
              className="button secondary"
              onClick={controller.finish}
            >
              完了
            </button>
            <button
              type="button"
              className="asset-set-pinned-btn"
              aria-expanded={!panel.setCollapsed}
              aria-label={panel.setCollapsed ? "セットを展開" : "セットを折りたたむ"}
              title={panel.setCollapsed ? "セットを展開" : "セットを折りたたむ"}
              onClick={panel.toggleSetCollapsed}
            >
              <ChevronGlyph direction={panel.setCollapsed ? "up" : "down"} />
            </button>
          </div>
        </div>

        <div className="asset-set-pinned-subject">
          <SetCover set={editingSet} size={28} />
          <div className="asset-set-pinned-title-wrap">
            <div className="asset-set-pinned-title-row">
              {editingFolder && <FolderGlyph />}
              <div className="asset-set-pinned-title" title={primaryTitle}>
                {primaryTitle}
              </div>
              <span className="asset-set-count asset-set-pinned-count">{countLabel}</span>
            </div>
            {editingFolder && editingFolderPending > 0 && (
              <div className="asset-set-pinned-badges">
                <button
                  type="button"
                  className="button secondary asset-set-pending-badge is-action"
                  title={`派生元のセットに未反映の変更が ${editingFolderPending} 件あります。変更内容を確認して反映できます。`}
                  onClick={() => controller.sync(editingSet.id, editingFolder.id)}
                >
                  変更を確認 <span className="label-detail">{editingFolderPending} 件</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {!panel.setCollapsed && (
        <>
          {editingSet.folders.length > 0 && (
            <div className="asset-set-target-strip" role="group" aria-label="追加先の切り替え">
              <button
                type="button"
                className="asset-set-target-pill"
                aria-pressed={!editingFolder}
                onClick={() => controller.start({ setId: editingSet.id })}
              >
                <span className="asset-set-target-pill-label">セット直下</span>
                <span className="asset-set-count">{editingSet.entries.length}</span>
              </button>
              {editingSet.folders.map((folder) => {
                const pending = folderPendingCount(folder);
                return (
                  <button
                    key={folder.id}
                    type="button"
                    className="asset-set-target-pill"
                    aria-pressed={editingFolder?.id === folder.id}
                    title={pending > 0 ? `${folder.name}（派生元の更新 ${pending} 件）` : folder.name}
                    onClick={() => controller.start({ setId: editingSet.id, folderId: folder.id })}
                  >
                    <span className="asset-set-target-pill-label">{folder.name}</span>
                    <span className="asset-set-count">{folder.entries.length}</span>
                    {pending > 0 && (
                      <span className="asset-set-pill-pending" aria-label={`派生元の更新 ${pending} 件`}>
                        +{pending}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          <div className="asset-set-pinned-list">
            {entries.length === 0 ? (
              <p className="asset-set-empty">
                商品カードの「＋」やドラッグ＆ドロップで追加できます。
              </p>
            ) : (
              <ul className="asset-set-rows" aria-label="セット内の商品">
                {entries.map((entry) => (
                  <EntryRow
                    key={entry.boothId}
                    entry={entry}
                    item={ownValue(controller.items, entry.boothId)}
                    target={activeTarget}
                    showGenre
                    onPreview={panel.previewItem}
                    onRemove={handleRemove}
                    onFail={panel.fail}
                  />
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </section>
  );
}
