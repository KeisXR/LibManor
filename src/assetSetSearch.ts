import { foldSearchText, matchesSearchTokens, searchTokens } from "./searchUtils";
import { GENRE_LABEL, type AvatarCard, type ItemView } from "./types";
import type { AssetSet, SetEntry } from "./assetSetTypes";

export interface AssetSetSearchMatch {
  set: AssetSet;
  targetSummary: string;
  itemCount: number;
  summary: string;
  matchedFolders: string[];
  matchedItems: string[];
  matchedFiles: string[];
  /** セット名・対象アバター以外（フォルダ・商品・ファイル）で一致したときの補足。 */
  matchDetail: string;
}

export function assetSetDetailHref(setId: string): string {
  return `#/sets/${encodeURIComponent(setId)}`;
}

export function uniqueAssetSetItemCount(set: AssetSet): number {
  const ids = new Set<string>();
  for (const entry of set.entries) ids.add(entry.boothId);
  for (const folder of set.folders) {
    for (const entry of folder.entries) ids.add(entry.boothId);
  }
  return ids.size;
}

export function formatAssetSetTargets(set: AssetSet, avatarMap: ReadonlyMap<string, AvatarCard>): string {
  if (set.avatarIds.length === 0) return "汎用";
  const names = set.avatarIds.map((id) => avatarMap.get(id)?.displayName ?? id);
  if (names.length <= 2) return names.join("・");
  return `${names[0]}・${names[1]} ほか${names.length - 2}体`;
}

export function formatAssetSetSummary(set: AssetSet, avatarMap: ReadonlyMap<string, AvatarCard>): string {
  const parts = [formatAssetSetTargets(set, avatarMap), `${uniqueAssetSetItemCount(set)}点`];
  if (set.folders.length > 0) parts.push(`フォルダ ${set.folders.length}`);
  return parts.join(" ・ ");
}

function targetHaystack(set: AssetSet, avatarMap: ReadonlyMap<string, AvatarCard>): string {
  if (set.avatarIds.length === 0) return "汎用";
  const chunks: string[] = [];
  for (const aid of set.avatarIds) {
    chunks.push(aid);
    const avatar = avatarMap.get(aid);
    if (avatar) {
      chunks.push(avatar.displayName);
      if (avatar.baseBodyName) chunks.push(avatar.baseBodyName);
      chunks.push(...avatar.aliases);
    }
  }
  return chunks.join("\n");
}

function entryHaystack(entry: SetEntry, item: ItemView | undefined): string {
  const chunks: string[] = [entry.boothId, ...entry.files];
  if (item) {
    chunks.push(item.title);
    if (item.shop) chunks.push(item.shop);
    if (item.genre) chunks.push(GENRE_LABEL[item.genre] ?? item.genre);
  }
  return chunks.join("\n");
}

function itemTextWithoutFiles(entry: SetEntry, item: ItemView | undefined): string {
  const chunks: string[] = [entry.boothId];
  if (item) {
    chunks.push(item.title);
    if (item.shop) chunks.push(item.shop);
    if (item.genre) chunks.push(GENRE_LABEL[item.genre] ?? item.genre);
  }
  return chunks.join("\n");
}

export function assetSetHaystack(
  set: AssetSet,
  avatarMap: ReadonlyMap<string, AvatarCard>,
  items: Readonly<Record<string, ItemView>>,
  setNames?: ReadonlyMap<string, string>,
): string {
  const chunks: string[] = [set.name, targetHaystack(set, avatarMap)];
  for (const entry of set.entries) {
    chunks.push(entryHaystack(entry, items[entry.boothId]));
  }
  for (const folder of set.folders) {
    chunks.push(folder.name);
    const parentName = folder.parentId ? setNames?.get(folder.parentId) : undefined;
    if (parentName && parentName !== folder.name) chunks.push(parentName);
    for (const entry of folder.entries) {
      chunks.push(entryHaystack(entry, items[entry.boothId]));
    }
  }
  return chunks.join("\n");
}

function formatMatchList(prefix: string, names: readonly string[], limit = 2): string | null {
  if (names.length === 0) return null;
  if (names.length <= limit) return `${prefix}：${names.join("、")}`;
  return `${prefix}：${names.slice(0, limit).join("、")} ほか${names.length - limit}件`;
}

function addUnique(list: string[], seen: Set<string>, value: string): void {
  if (!value || seen.has(value)) return;
  seen.add(value);
  list.push(value);
}

/**
 * 全体検索用のマイセット絞り込み。
 * セット名・対象アバター（別名・素体・汎用）・フォルダ名・派生元名・含まれる商品（題・ショップ・ジャンル・ID）・
 * 記録ファイル名を空白区切りの AND で照合し、セット名一致 → フォルダ名一致 → ピン留め → 更新日時の順に並べる。
 * 空クエリは何も返さない。
 */
export function filterAssetSetsByQuery(
  sets: readonly AssetSet[],
  query: string,
  avatarMap: ReadonlyMap<string, AvatarCard>,
  items: Readonly<Record<string, ItemView>>,
): AssetSetSearchMatch[] {
  const tokens = searchTokens(query);
  if (tokens.length === 0 || sets.length === 0) return [];

  const setNames = new Map(sets.map((set) => [set.id, set.name]));
  const joinedQuery = tokens.join(" ");
  const ranked: { match: AssetSetSearchMatch; score: number }[] = [];

  for (const set of sets) {
    const haystack = assetSetHaystack(set, avatarMap, items, setNames);
    if (!matchesSearchTokens(haystack, tokens)) continue;

    const foldedName = foldSearchText(set.name);
    const foldedTargets = foldSearchText(targetHaystack(set, avatarMap));
    const nameHits = tokens.filter((token) => foldedName.includes(token)).length;
    const folderHit = set.folders.some((folder) => {
      const parentName = folder.parentId ? setNames.get(folder.parentId) : undefined;
      const foldedFolder = foldSearchText(parentName && parentName !== folder.name ? `${folder.name}\n${parentName}` : folder.name);
      return tokens.some((token) => foldedFolder.includes(token));
    });

    let score = 0;
    if (foldedName === joinedQuery) score = 300;
    else if (nameHits === tokens.length) score = 200;
    else if (nameHits > 0) score = 100 + nameHits;
    else if (folderHit) score = 50;

    // セット名と対象アバターだけでは説明できない語がどこに当たったかを集める。
    const detailTokens = tokens.filter((token) => !foldedName.includes(token) && !foldedTargets.includes(token));
    const matchedFolders: string[] = [];
    const matchedItems: string[] = [];
    const matchedFiles: string[] = [];

    if (detailTokens.length > 0) {
      const seenFolders = new Set<string>();
      const seenItems = new Set<string>();
      const seenFiles = new Set<string>();

      const inspectEntries = (entries: readonly SetEntry[]) => {
        for (const entry of entries) {
          const item = items[entry.boothId];
          const itemFolded = foldSearchText(itemTextWithoutFiles(entry, item));
          if (detailTokens.some((token) => itemFolded.includes(token))) {
            addUnique(matchedItems, seenItems, item ? item.title : `商品 ${entry.boothId}`);
          }
          for (const file of entry.files) {
            const fileFolded = foldSearchText(file);
            if (detailTokens.some((token) => fileFolded.includes(token))) {
              addUnique(matchedFiles, seenFiles, file);
            }
          }
        }
      };

      inspectEntries(set.entries);
      for (const folder of set.folders) {
        const parentName = folder.parentId ? setNames.get(folder.parentId) : undefined;
        const folderFolded = foldSearchText(parentName && parentName !== folder.name ? `${folder.name}\n${parentName}` : folder.name);
        if (detailTokens.some((token) => folderFolded.includes(token))) {
          addUnique(matchedFolders, seenFolders, folder.name);
        }
        inspectEntries(folder.entries);
      }
    }

    const detailParts = [
      formatMatchList("フォルダ", matchedFolders),
      formatMatchList("商品", matchedItems),
      formatMatchList("ファイル", matchedFiles),
    ].filter((part): part is string => part !== null);

    const targetSummary = formatAssetSetTargets(set, avatarMap);
    const itemCount = uniqueAssetSetItemCount(set);
    const summary = formatAssetSetSummary(set, avatarMap);

    ranked.push({
      score,
      match: {
        set,
        targetSummary,
        itemCount,
        summary,
        matchedFolders,
        matchedItems,
        matchedFiles,
        matchDetail: detailParts.join(" ・ "),
      },
    });
  }

  return ranked
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.match.set.pinned) - Number(a.match.set.pinned) ||
        b.match.set.updated - a.match.set.updated ||
        a.match.set.name.localeCompare(b.match.set.name, "ja"),
    )
    .map((entry) => entry.match);
}
