import { useCallback, useEffect, useMemo, useState } from "react";
import type { CSSProperties, DragEvent, ReactPortal } from "react";
import { createPortal } from "react-dom";
import { useAssetSets } from "../assetSets";
import type { AssetSet, SetController, SetEntry, SetFolder, SetTarget } from "../assetSetTypes";
import { ownValue } from "../lookup";
import type { AvatarCard, ItemView } from "../types";
import "../assetSetActions.css";

import {
  PRODUCT_DRAG_MIME,
  PRODUCT_TITLE_DRAG_MIME,
  compareSetsStable,
  acceptProductDrop,
  hasProductDrag,
  readDraggedProductId,
  readDraggedProductTitle,
} from "../assetSetPanel";
export { PRODUCT_DRAG_MIME, PRODUCT_TITLE_DRAG_MIME };

export interface ResolvedSetTarget {
  set: AssetSet;
  folder: SetFolder | null;
  entries: readonly SetEntry[];
}

export interface DropTrayDestination {
  key: string;
  target: SetTarget;
  name: string;
  sub: string;
  included: boolean;
  isEditing: boolean;
}

export interface TrayBounds {
  left: number;
  width: number;
  bottom: number;
}

/** 編集先・ドロップ先の実体を解決する。フォルダ指定時はそのフォルダのみ、未指定時は直下のみを返す。 */
export function resolveSetTarget(
  sets: readonly AssetSet[],
  target: SetTarget | null | undefined,
): ResolvedSetTarget | null {
  if (!target?.setId) return null;
  const set = sets.find((candidate) => candidate.id === target.setId);
  if (!set) return null;
  if (target.folderId) {
    const folder = set.folders.find((candidate) => candidate.id === target.folderId);
    if (!folder) return null;
    return { set, folder, entries: folder.entries };
  }
  return { set, folder: null, entries: set.entries };
}

/** 指定したセット直下またはフォルダに商品が入っているか（別の階層は含めない）。 */
export function isInSetTarget(
  sets: readonly AssetSet[],
  target: SetTarget | null | undefined,
  boothId: string,
): boolean {
  const resolved = resolveSetTarget(sets, target);
  if (!resolved) return false;
  return resolved.entries.some((entry) => entry.boothId === boothId);
}

export function setTargetLabel(resolved: Pick<ResolvedSetTarget, "set" | "folder">): string {
  return resolved.folder ? `${resolved.set.name} / ${resolved.folder.name}` : resolved.set.name;
}

export function dropTrayLimitForWidth(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return 4;
  if (width < 460) return 2;
  if (width < 680) return 3;
  return 4;
}

function setAudienceLabel(set: AssetSet, avatars: readonly AvatarCard[]): string {
  if (set.avatarIds.length === 0) return "汎用";
  const byId = new Map(avatars.map((avatar) => [avatar.id, avatar.displayName]));
  const names = set.avatarIds
    .map((id) => byId.get(id))
    .filter((name): name is string => Boolean(name));
  if (names.length === 0) return "汎用";
  if (names.length === 1) return names[0];
  return `${names[0]} ほか${names.length - 1}`;
}

/**
 * ドラッグ中に見せるドロップ先を優先順で選ぶ。
 * 1. 編集中のセット（フォルダ編集中ならそのフォルダ）を先頭に置き、同じセットを重ねて出さない。
 * 2. アバター詳細ではそのアバター向けと汎用、ピン留め、作成順（新しい順）を優先する。
 * 3. それ以外の一覧ではピン留め、対応アバターに合うセット、作成順（新しい順）で並べる。
 */
export function selectDropTrayDestinations({
  sets,
  avatars,
  editing,
  item,
  avatarId,
  limit = 4,
}: {
  sets: readonly AssetSet[];
  avatars: readonly AvatarCard[];
  editing: SetTarget | null;
  item: Pick<ItemView, "boothId" | "compatibleAvatars">;
  avatarId?: string | null;
  limit?: number;
}): DropTrayDestination[] {
  const maxItems = Math.max(0, limit);
  if (maxItems === 0 || sets.length === 0) return [];

  const result: DropTrayDestination[] = [];
  const seenSetIds = new Set<string>();

  const editingResolved = resolveSetTarget(sets, editing);
  if (editingResolved) {
    const target: SetTarget = editingResolved.folder
      ? { setId: editingResolved.set.id, folderId: editingResolved.folder.id }
      : { setId: editingResolved.set.id };
    const included = editingResolved.entries.some((entry) => entry.boothId === item.boothId);
    result.push({
      key: editingResolved.folder
        ? `${editingResolved.set.id}::${editingResolved.folder.id}`
        : editingResolved.set.id,
      target,
      name: setTargetLabel(editingResolved),
      sub: included ? "編集中・追加済み" : "編集中",
      included,
      isEditing: true,
    });
    seenSetIds.add(editingResolved.set.id);
  }

  const remainingSlots = maxItems - result.length;
  if (remainingSlots <= 0) return result;

  const compatibleIds = new Set((item.compatibleAvatars ?? []).map((avatar) => avatar.id));
  const candidates = sets.filter((set) => !seenSetIds.has(set.id));

  const ranked = [...candidates].sort((a, b) => {
    if (avatarId) {
      const aMatch = a.avatarIds.includes(avatarId);
      const bMatch = b.avatarIds.includes(avatarId);
      const aGeneric = a.avatarIds.length === 0;
      const bGeneric = b.avatarIds.length === 0;
      const score = (match: boolean, generic: boolean, pinned: boolean) => {
        if (match && pinned) return 3;
        if (match || (generic && pinned)) return 2;
        if (pinned || generic) return 1;
        return 0;
      };
      const diff = score(bMatch, bGeneric, b.pinned) - score(aMatch, aGeneric, a.pinned);
      if (diff !== 0) return diff;
      const pinDiff = Number(b.pinned) - Number(a.pinned);
      if (pinDiff !== 0) return pinDiff;
      const matchDiff = Number(bMatch) - Number(aMatch);
      if (matchDiff !== 0) return matchDiff;
    } else {
      const aCompat = compatibleIds.size > 0 && a.avatarIds.some((id) => compatibleIds.has(id));
      const bCompat = compatibleIds.size > 0 && b.avatarIds.some((id) => compatibleIds.has(id));
      const score = (pinned: boolean, compat: boolean) => (pinned ? 2 : compat ? 1 : 0);
      const diff = score(b.pinned, bCompat) - score(a.pinned, aCompat);
      if (diff !== 0) return diff;
      const compatDiff = Number(bCompat) - Number(aCompat);
      if (compatDiff !== 0) return compatDiff;
    }
    return compareSetsStable(a, b);
  });

  for (const set of ranked.slice(0, remainingSlots)) {
    const target: SetTarget = { setId: set.id };
    const included = set.entries.some((entry) => entry.boothId === item.boothId);
    result.push({
      key: set.id,
      target,
      name: set.name,
      sub: included ? "追加済み" : setAudienceLabel(set, avatars),
      included,
      isEditing: false,
    });
  }

  return result;
}

/**
 * `.main` 列の内側に収まる固定位置を計算する。
 * ジャンル列・サイドバー・ドックされた右パネル（ネイティブ WebView を含む）へはみ出さないようにする。
 */
export function computeDropTrayStyle(
  mainRect: TrayBounds | null,
  viewport: { width: number; height: number },
): CSSProperties | undefined {
  if (!mainRect || mainRect.width <= 0 || viewport.width <= 0 || viewport.height <= 0) {
    return undefined;
  }
  const inset = mainRect.width < 480 ? 8 : 16;
  const maxWidth = Math.min(720, Math.max(200, mainRect.width - inset * 2));
  const width = Math.min(maxWidth, Math.max(160, viewport.width - 16));
  const centered = mainRect.left + (mainRect.width - width) / 2;
  const left = Math.max(8, Math.min(viewport.width - width - 8, centered));
  const bottom = Math.max(12, Math.min(Math.max(12, viewport.height - 96), viewport.height - mainRect.bottom + 12));
  return {
    left: `${Math.round(left)}px`,
    width: `${Math.round(width)}px`,
    bottom: `${Math.round(bottom)}px`,
  };
}

function QuickIcon({ included }: { included: boolean }) {
  return (
    <span className="set-quick-icon" aria-hidden="true">
      <svg
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth={included ? "2" : "1.75"}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {included ? <path d="M3.25 8.5 6.5 11.75 12.75 4.5" /> : <path d="M8 3.25v9.5M3.25 8h9.5" />}
      </svg>
    </span>
  );
}

/** 編集中だけ商品カードに出す追加・解除ボタン。直下かフォルダかを厳密に一致させて切り替える。 */
export function ProductSetQuickAction({ item }: { item: ItemView }) {
  const controller = useAssetSets();
  if (!controller?.editing) return null;
  const editing = controller.editing;
  const resolved = resolveSetTarget(controller.sets, editing);
  if (!resolved) return null;

  const included = resolved.entries.some((entry) => entry.boothId === item.boothId);
  const label = setTargetLabel(resolved);
  const title = included ? `「${label}」から外す` : `「${label}」に追加`;

  return (
    <button
      className={`button secondary set-quick-btn${included ? " is-in" : ""}`}
      type="button"
      aria-pressed={included}
      aria-label={`${item.title}を${title}`}
      title={title}
      onClick={(event) => {
        event.stopPropagation();
        controller.toggle(item, editing);
      }}
    >
      <QuickIcon included={included} />
      <span className="set-quick-label">{included ? "追加済み" : "追加"}</span>
    </button>
  );
}

function ProductSetDropTray({
  controller,
  item,
  avatarId,
  mainRect,
  onDone,
}: {
  controller: SetController;
  item: ItemView;
  avatarId?: string;
  mainRect: TrayBounds | null;
  onDone: () => void;
}) {
  const [overKey, setOverKey] = useState<string | null>(null);
  const viewportWidth = typeof window !== "undefined" ? window.innerWidth : 1024;
  const viewportHeight = typeof window !== "undefined" ? window.innerHeight : 768;
  const widthForLimit = mainRect && mainRect.width > 0 ? mainRect.width : viewportWidth;
  const limit = dropTrayLimitForWidth(widthForLimit);
  const destinations = useMemo(
    () =>
      selectDropTrayDestinations({
        sets: controller.sets,
        avatars: controller.avatars,
        editing: controller.editing,
        item,
        avatarId,
        limit,
      }),
    [controller.sets, controller.avatars, controller.editing, item, avatarId, limit],
  );
  const trayStyle = useMemo(
    () => computeDropTrayStyle(mainRect, { width: viewportWidth, height: viewportHeight }),
    [mainRect, viewportWidth, viewportHeight],
  );

  const acceptDrag = (event: DragEvent, key: string) => {
    if (!hasProductDrag(event.dataTransfer) && !item.boothId) return;
    event.preventDefault();
    acceptProductDrop(event.dataTransfer);
    setOverKey((current) => (current === key ? current : key));
  };

  const leaveTarget = (event: DragEvent, key: string) => {
    const related = event.relatedTarget as Node | null;
    if (related && event.currentTarget.contains(related)) return;
    setOverKey((current) => (current === key ? null : current));
  };

  const handleDropDestination = (event: DragEvent, dest: DropTrayDestination | "choose") => {
    event.preventDefault();
    event.stopPropagation();
    const droppedId = readDraggedProductId(event.dataTransfer) ?? item.boothId;
    const droppedTitle =
      readDraggedProductTitle(event.dataTransfer) ??
      (droppedId === item.boothId ? item.title : ownValue(controller.items, droppedId)?.title);
    setOverKey(null);
    onDone();
    if (!droppedId) return;
    const resolvedItem = droppedId === item.boothId ? item : (ownValue(controller.items, droppedId) ?? item);
    if (dest === "choose") {
      controller.choose(resolvedItem);
      return;
    }
    void controller.drop(dest.target, droppedId, droppedTitle);
  };

  const hasSets = controller.sets.length > 0;

  return (
    <div
      className={trayStyle ? "set-drop-tray is-positioned" : "set-drop-tray"}
      role="region"
      aria-label="セットへ追加するドロップ先"
      style={trayStyle}
    >
      <div className="set-drop-tray-head">
        「{item.title}」をセットへ追加
      </div>
      <div className="set-drop-targets">
        {destinations.map((dest) => (
          <div
            key={dest.key}
            className={`set-drop-target${dest.isEditing ? " is-editing" : ""}${dest.included ? " is-in" : ""}${overKey === dest.key ? " drag-over" : ""}`}
            data-set-drop={dest.target.setId}
            data-set-drop-folder={dest.target.folderId ?? undefined}
            title={`${dest.name}（${dest.sub}）`}
            onDragEnter={(event) => acceptDrag(event, dest.key)}
            onDragOver={(event) => acceptDrag(event, dest.key)}
            onDragLeave={(event) => leaveTarget(event, dest.key)}
            onDrop={(event) => handleDropDestination(event, dest)}
          >
            <span className="set-drop-target-name">{dest.name}</span>
            <span className="set-drop-target-sub">{dest.sub}</span>
          </div>
        ))}
        <div
          className={`set-drop-target is-choose${overKey === "__choose__" ? " drag-over" : ""}`}
          data-set-drop="choose"
          title={hasSets ? "新規セット・ほかのセットから選ぶ" : "新規セット"}
          onDragEnter={(event) => acceptDrag(event, "__choose__")}
          onDragOver={(event) => acceptDrag(event, "__choose__")}
          onDragLeave={(event) => leaveTarget(event, "__choose__")}
          onDrop={(event) => handleDropDestination(event, "choose")}
        >
          <span className="set-drop-target-name">
            {hasSets ? "新規セット・ほか" : "新規セット"}
          </span>
          <span className="set-drop-target-sub">
            {hasSets ? "検索して選ぶ" : "作成して追加"}
          </span>
        </div>
      </div>
    </div>
  );
}

/**
 * 商品カードのセット向けドラッグ状態を扱う。
 * 既存のジャンル移動（movable）と共存させ、非移動カードでは text/plain を設定せず誤分類を防ぐ。
 */
export function useProductSetDrag(
  item: ItemView,
  avatarId?: string,
): {
  canDragForSet: boolean;
  startDrag: (event: DragEvent<HTMLElement>, movable: boolean) => void;
  endDrag: () => void;
  tray: ReactPortal | null;
} {
  const controller = useAssetSets();
  const [dragging, setDragging] = useState(false);
  const [mainRect, setMainRect] = useState<TrayBounds | null>(null);

  const endDrag = useCallback(() => {
    setDragging(false);
  }, []);

  useEffect(() => {
    if (!dragging) return;
    if (!controller) {
      setDragging(false);
      return;
    }
    const stop = () => setDragging(false);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDragging(false);
    };
    window.addEventListener("dragend", stop);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("dragend", stop);
      window.removeEventListener("keydown", onKey);
    };
  }, [dragging, controller]);

  const startDrag = useCallback(
    (event: DragEvent<HTMLElement>, movable: boolean) => {
      if (!controller) return;
      event.dataTransfer.effectAllowed = "copyMove";
      event.dataTransfer.setData(PRODUCT_DRAG_MIME, item.boothId);
      const title = item.title.trim();
      if (title) {
        event.dataTransfer.setData(PRODUCT_TITLE_DRAG_MIME, title);
      }
      if (movable) {
        event.dataTransfer.setData("text/plain", item.boothId);
      }
      const main =
        event.currentTarget.closest(".main") ??
        (typeof document !== "undefined" ? document.querySelector("main.main, main") : null);
      if (main && typeof main.getBoundingClientRect === "function") {
        const rect = main.getBoundingClientRect();
        setMainRect(rect.width > 0 ? { left: rect.left, width: rect.width, bottom: rect.bottom } : null);
      } else {
        setMainRect(null);
      }
      setDragging(true);
    },
    [controller, item.boothId, item.title],
  );

  const tray =
    dragging && controller && typeof document !== "undefined" && document.body
      ? createPortal(
          <ProductSetDropTray
            controller={controller}
            item={item}
            avatarId={avatarId}
            mainRect={mainRect}
            onDone={endDrag}
          />,
          document.body,
        )
      : null;

  return {
    canDragForSet: controller !== null,
    startDrag,
    endDrag,
    tray,
  };
}
