import { ownString, ownValue } from "./lookup";
import { matchesSearchTokens, searchTokens } from "./searchUtils";
import {
  activeTab,
  canAddTab,
  closeTab,
  openTab,
  selectTab,
  visibleTabs,
} from "./rightPanel";
import type { RightPanelGates, RightPanelTabs } from "./rightPanel";
import type {
  AssetSet,
  SetEntry,
  SetFolder,
  SetTarget,
} from "./assetSetTypes";
import { ASSET_GENRES, GENRE_LABEL, WORLD_GENRES } from "./types";
import type { AvatarCard, ItemView } from "./types";

/** Custom drag-and-drop MIME type carrying a product's BOOTH ID. */
export const PRODUCT_DRAG_MIME = "application/x-vrclibman-product";

/** Custom drag-and-drop MIME type carrying a product's display title. */
export const PRODUCT_TITLE_DRAG_MIME = "application/x-vrclibman-product-title";

/** Height share of the pinned bottom set pane within the panel body area. */
export const SET_SPLIT_RATIO = {
  min: 0.24,
  default: 0.45,
  max: 0.66,
  step: 0.04,
} as const;

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return SET_SPLIT_RATIO.default;
  return Math.min(SET_SPLIT_RATIO.max, Math.max(SET_SPLIT_RATIO.min, Math.round(ratio * 100) / 100));
}

/** True when a drag event carries a VRCLibMan product payload. */
export function hasProductDrag(dataTransfer: Pick<DataTransfer, "types"> | null | undefined): boolean {
  if (!dataTransfer?.types) return false;
  return Array.from(dataTransfer.types).includes(PRODUCT_DRAG_MIME);
}

// WebView2 may cancel the native drop if its proposed move is forced to copy.
// Only the internal product ID is added. Neither operation moves the original product.
export function acceptProductDrop(data: Pick<DataTransfer, "dropEffect">): void {
  data.dropEffect = data.dropEffect === "move" ? "move" : "copy";
}

/** Read the dragged product's BOOTH ID, or null if the drag is not a product. */
export function readDraggedProductId(dataTransfer: Pick<DataTransfer, "getData"> | null | undefined): string | null {
  if (typeof dataTransfer?.getData !== "function") return null;
  const raw = dataTransfer.getData(PRODUCT_DRAG_MIME);
  const id = typeof raw === "string" ? raw.trim() : "";
  return id.length > 0 ? id : null;
}

/** Read the dragged product's title, or undefined when none was carried. */
export function readDraggedProductTitle(
  dataTransfer: Pick<DataTransfer, "getData"> | null | undefined,
): string | undefined {
  if (typeof dataTransfer?.getData !== "function") return undefined;
  const raw = dataTransfer.getData(PRODUCT_TITLE_DRAG_MIME);
  const title = typeof raw === "string" ? raw.trim() : "";
  return title.length > 0 ? title : undefined;
}

export function sameSetTarget(a: SetTarget | null | undefined, b: SetTarget | null | undefined): boolean {
  if (!a || !b) return a == null && b == null;
  return a.setId === b.setId && (a.folderId ?? null) === (b.folderId ?? null);
}

export function findSet(sets: readonly AssetSet[], setId: string | null | undefined): AssetSet | null {
  if (!setId) return null;
  return sets.find((set) => set.id === setId) ?? null;
}

export function findFolder(set: AssetSet | null | undefined, folderId: string | null | undefined): SetFolder | null {
  if (!set || !folderId) return null;
  return set.folders.find((folder) => folder.id === folderId) ?? null;
}

export function targetEntries(set: AssetSet, folderId?: string): readonly SetEntry[] {
  if (!folderId) return set.entries;
  return findFolder(set, folderId)?.entries ?? [];
}

export function setTotalCount(set: AssetSet): number {
  return set.entries.length + set.folders.reduce((sum, folder) => sum + folder.entries.length, 0);
}

export function hasEntryInTarget(set: AssetSet | null | undefined, target: SetTarget, boothId: string): boolean {
  if (!set || set.id !== target.setId) return false;
  if (target.folderId) {
    const folder = findFolder(set, target.folderId);
    if (!folder) return false;
    return folder.entries.some((entry) => entry.boothId === boothId);
  }
  return set.entries.some((entry) => entry.boothId === boothId);
}

export function folderPendingCount(folder: SetFolder | null | undefined): number {
  if (!folder?.parentId || folder.parentDeleted) return 0;
  const count = folder.pending;
  return typeof count === "number" && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

export function setPendingCount(set: AssetSet): number {
  return set.folders.reduce((sum, folder) => sum + folderPendingCount(folder), 0);
}

export function setAvatarSummary(set: AssetSet, avatars: readonly AvatarCard[]): string {
  if (set.avatarIds.length === 0) return "汎用";
  const byId = new Map(avatars.map((avatar) => [avatar.id, avatar.displayName]));
  const names = set.avatarIds.map((id) => byId.get(id)).filter((name): name is string => Boolean(name));
  if (names.length === 0) return "汎用";
  return names.join("・");
}

export function genreDisplayLabel(genre: string | null | undefined): string {
  if (!genre) return "未設定";
  return ownString(GENRE_LABEL, genre) ?? genre;
}

const GENRE_ORDER: readonly string[] = [...ASSET_GENRES, ...WORLD_GENRES];

export interface EntryGroup {
  key: string;
  label: string;
  entries: SetEntry[];
}

export function groupEntriesByGenre(
  entries: readonly SetEntry[],
  items: Readonly<Record<string, ItemView>>,
): EntryGroup[] {
  const buckets = new Map<string, SetEntry[]>();
  for (const entry of entries) {
    const item = ownValue(items, entry.boothId);
    const key = item?.genre || "unset";
    const list = buckets.get(key);
    if (list) list.push(entry);
    else buckets.set(key, [entry]);
  }
  const orderIndex = (key: string) => {
    if (key === "unset") return GENRE_ORDER.length + 1;
    const idx = GENRE_ORDER.indexOf(key);
    return idx >= 0 ? idx : GENRE_ORDER.length;
  };
  return [...buckets.entries()]
    .sort(([a], [b]) => {
      const diff = orderIndex(a) - orderIndex(b);
      return diff !== 0 ? diff : a.localeCompare(b, "ja");
    })
    .map(([key, list]) => ({
      key,
      label: key === "unset" ? "未設定" : genreDisplayLabel(key),
      entries: list,
    }));
}

function setCreatedOrder(set: AssetSet): number {
  return typeof set.created === "number" && Number.isFinite(set.created) ? set.created : 0;
}

/**
 * Stable set ordering that does not jump when `updated` changes on add/remove:
 * `created` descending, then Japanese name, then ID.
 */
export function compareSetsStable(a: AssetSet, b: AssetSet): number {
  const createdDiff = setCreatedOrder(b) - setCreatedOrder(a);
  if (createdDiff !== 0) return createdDiff;
  const nameDiff = a.name.localeCompare(b.name, "ja");
  if (nameDiff !== 0) return nameDiff;
  return a.id.localeCompare(b.id);
}

export function comparePinnedSets(a: AssetSet, b: AssetSet): number {
  return Number(b.pinned) - Number(a.pinned) || compareSetsStable(a, b);
}

export function sortSetsForBrowse(sets: readonly AssetSet[]): AssetSet[] {
  return [...sets].sort(comparePinnedSets);
}

export function filterSets(
  sets: readonly AssetSet[],
  avatars: readonly AvatarCard[],
  items: Readonly<Record<string, ItemView>>,
  query: string,
): AssetSet[] {
  const sorted = sortSetsForBrowse(sets);
  const tokens = searchTokens(query);
  if (tokens.length === 0) return sorted;
  const avatarNames = new Map(avatars.map((avatar) => [avatar.id, avatar.displayName]));
  return sorted.filter((set) => {
    const parts: string[] = [set.name];
    if (set.avatarIds.length === 0) {
      parts.push("汎用");
    } else {
      for (const id of set.avatarIds) {
        const name = avatarNames.get(id);
        if (name) parts.push(name);
      }
    }
    for (const entry of set.entries) {
      const item = ownValue(items, entry.boothId);
      if (item) parts.push(item.title, item.shop);
    }
    for (const folder of set.folders) {
      parts.push(folder.name);
      for (const entry of folder.entries) {
        const item = ownValue(items, entry.boothId);
        if (item) parts.push(item.title, item.shop);
      }
    }
    return matchesSearchTokens(parts.join("\n"), tokens);
  });
}

/** Snapshot of right-panel state taken when `editing` transitions from `null` to a target. */
export interface EditingPanelSnapshot {
  wasOpen: boolean;
  previousActiveId: string | null;
  /** Preview tab id added automatically because no non-sets tab existed when pinning started. */
  addedPreviewId: string | null;
}

function chooseUpperTabsForPin(
  tabs: RightPanelTabs,
  gates: RightPanelGates,
): { nextTabs: RightPanelTabs; addedPreviewId: string | null } {
  const current = activeTab(tabs, gates);
  if (current && current.kind !== "sets") {
    return { nextTabs: tabs, addedPreviewId: null };
  }
  const shown = visibleTabs(tabs, gates);
  const existing =
    shown.find((tab) => tab.kind === "preview") ??
    shown.find((tab) => tab.kind !== "sets");
  if (existing) {
    return { nextTabs: selectTab(tabs, existing.id), addedPreviewId: null };
  }
  if (canAddTab(tabs, "preview", gates)) {
    const opened = openTab(tabs, "preview", gates);
    const added = opened.tabs.length > tabs.tabs.length ? opened.activeId : null;
    return { nextTabs: opened, addedPreviewId: added };
  }
  return { nextTabs: tabs, addedPreviewId: null };
}

/**
 * Plan the panel update for an `editing: null -> target` transition:
 * record prior state so `finish()` can restore it, and ensure the upper pane shows a non-sets tab.
 */
export function planEditingStart(
  panelOpen: boolean,
  tabs: RightPanelTabs,
  gates: RightPanelGates = {},
): { snapshot: EditingPanelSnapshot; nextTabs: RightPanelTabs } {
  const { nextTabs, addedPreviewId } = chooseUpperTabsForPin(tabs, gates);
  return {
    snapshot: {
      wasOpen: panelOpen,
      previousActiveId: tabs.activeId,
      addedPreviewId,
    },
    nextTabs,
  };
}

/**
 * Plan the panel update when re-pinning an already-active editing session from the Sets tab.
 */
export function planPinEditing(
  tabs: RightPanelTabs,
  gates: RightPanelGates = {},
): { nextTabs: RightPanelTabs; addedPreviewId: string | null } {
  return chooseUpperTabsForPin(tabs, gates);
}

/**
 * Plan unpinning the pinned bottom pane back to the Sets tab while keeping `editing` active.
 */
export function planUnpinEditing(
  tabs: RightPanelTabs,
  gates: RightPanelGates = {},
): RightPanelTabs {
  return openTab(tabs, "sets", gates);
}

/**
 * Plan restoring the panel state captured by `planEditingStart` when `editing` becomes `null`.
 */
export function planEditingFinish(
  tabs: RightPanelTabs,
  snapshot: EditingPanelSnapshot | null,
): { nextOpen: boolean | null; nextTabs: RightPanelTabs } {
  if (!snapshot) return { nextOpen: null, nextTabs: tabs };
  let nextTabs = tabs;
  if (snapshot.addedPreviewId && nextTabs.tabs.some((tab) => tab.id === snapshot.addedPreviewId)) {
    nextTabs = closeTab(nextTabs, snapshot.addedPreviewId);
  }
  if (snapshot.previousActiveId && nextTabs.tabs.some((tab) => tab.id === snapshot.previousActiveId)) {
    nextTabs = selectTab(nextTabs, snapshot.previousActiveId);
  }
  return { nextOpen: snapshot.wasOpen, nextTabs };
}
