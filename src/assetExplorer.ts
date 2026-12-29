import { filePresence } from "./media";
import { filterItems } from "./genreBrowseUtils";
import type { ItemView } from "./types";

export const scopes = {
  all: "すべて", recent: "最近見た項目", missing: "未取得", saved: "保存済み", updated: "更新あり", manual: "手動分類",
};
export type Scope = keyof typeof scopes;
export type Sort = "title" | "shop" | "recent";
export const saved = (item: ItemView) => item.localFileCount > 0 || item.downloads.some(file => file.state === "local");
export const updated = (item: ItemView) => item.downloads.some(file => file.isNew && !file.superseded);
export const missing = (item: ItemView) => item.downloads.some(file => file.state === "missing" && !file.superseded);

export function assetStatus(item: ItemView) {
  if (updated(item)) return "更新あり";
  const presence = filePresence(item.downloads, item.localFileCount);
  return { local: "保存済み", partial: "一部あり", remote: "リモート", missing: "未取得", unknown: "情報なし" }[presence];
}

export function assetResults(items: ItemView[], search: string, avatar: string, scope: Scope, sort: Sort, recent: string[]) {
  const order = new Map(recent.map((id, index) => [id, index]));
  const filtered = filterItems(items, search).filter(item => {
    if (avatar && !item.compatibleAvatars?.some(a => a.id === avatar)) return false;
    switch (scope) {
      case "recent": return order.has(item.boothId);
      case "missing": return missing(item);
      case "saved": return saved(item);
      case "updated": return updated(item);
      case "manual": return item.classificationPinned;
      default: return true;
    }
  });
  const collator = new Intl.Collator("ja", { numeric: true });
  return filtered.sort((a, b) => {
    if (sort === "recent" || scope === "recent") {
      const diff = (order.get(a.boothId) ?? recent.length) - (order.get(b.boothId) ?? recent.length);
      if (diff) return diff;
    }
    if (sort === "shop") {
      const diff = collator.compare(a.shop, b.shop);
      if (diff) return diff;
    }
    return collator.compare(a.title, b.title);
  });
}

export function selectAsset(ids: string[], selected: string[], id: string, anchor: string | null, toggle: boolean, range: boolean) {
  const start = anchor ? ids.indexOf(anchor) : -1;
  const end = ids.indexOf(id);
  if (end < 0) return selected;
  if (range && start >= 0) {
    const span = ids.slice(Math.min(start, end), Math.max(start, end) + 1);
    return toggle ? [...new Set([...selected, ...span])] : span;
  }
  if (!toggle) return [id];
  return selected.includes(id) ? selected.filter(key => key !== id) : [...selected, id];
}
