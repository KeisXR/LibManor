import { isTauri } from "./api";
import { mediaSrc } from "./media";
import type { AvatarPortrait, AvatarSetDraft, SavedAvatar, SavedAvatarList } from "./assetSetTypes";
import { matchesSearchTokens, searchTokens } from "./searchUtils";
import type { AvatarCard } from "./types";

export const AVATAR_PORTRAIT_POLL_LIMIT = 1024;
export const AVATAR_PORTRAIT_POLL_INTERVAL_MS = 15_000;
export const AVATAR_PAGE_SIZE = 24;
export const AVATAR_PRODUCT_PAGE_SIZE = 40;

const RECENT_LIST_TTL_MS = 15_000;

interface RecentSavedAvatarsEntry {
  projectId: string;
  listFn: (projectId: string) => Promise<SavedAvatarList>;
  promise: Promise<SavedAvatarList>;
  at: number;
}

let recentSavedAvatars: RecentSavedAvatarsEntry | null = null;

/**
 * プロジェクト詳細の改変アバター一覧で直前に取得した結果を、同じプロジェクトの
 * SavedAvatarPicker 初期表示で再利用するための短期キャッシュ。
 * listFn が差し替わった場合や失敗した場合は使わない。
 */
export function rememberSavedAvatars(
  projectId: string,
  listFn: (projectId: string) => Promise<SavedAvatarList>,
  promise: Promise<SavedAvatarList>,
): void {
  const entry: RecentSavedAvatarsEntry = { projectId, listFn, promise, at: Date.now() };
  recentSavedAvatars = entry;
  void promise.catch(() => {
    if (recentSavedAvatars === entry) recentSavedAvatars = null;
  });
}

export function getRecentSavedAvatars(
  projectId: string,
  listFn: (projectId: string) => Promise<SavedAvatarList>,
  now: number = Date.now(),
): Promise<SavedAvatarList> | null {
  if (!recentSavedAvatars) return null;
  if (recentSavedAvatars.projectId !== projectId || recentSavedAvatars.listFn !== listFn) return null;
  if (now - recentSavedAvatars.at > RECENT_LIST_TTL_MS) {
    recentSavedAvatars = null;
    return null;
  }
  return recentSavedAvatars.promise;
}

export function clearSavedAvatarsCache(): void {
  recentSavedAvatars = null;
}

export interface AnnotatedSavedAvatar {
  avatar: SavedAvatar;
  /** 同名ファイルが複数あるときだけ親フォルダを足した短い表示パス。 */
  displaySource: string;
  /** 同じ名前かつ同じファイル内に複数体あるときの 1 始まり連番（重複なしは 0）。 */
  duplicateIndex: number;
  /** 同じ名前かつ同じファイル内の総数（重複なしは 1）。 */
  duplicateTotal: number;
}

function pathSegments(source: string): string[] {
  return source.replace(/\\/g, "/").split("/").filter(Boolean);
}

/** 複数ファイルのパスから、互いに区別できる最短の末尾パスを作る。 */
function shortestUniqueSources(sources: readonly string[]): Map<string, string> {
  const unique = [...new Set(sources)];
  const segsBySource = new Map(unique.map((s) => [s, pathSegments(s)]));
  const result = new Map<string, string>();
  for (const source of unique) {
    const segs = segsBySource.get(source) ?? [];
    if (segs.length <= 1) {
      result.set(source, source);
      continue;
    }
    let depth = 1;
    while (depth < segs.length) {
      const candidate = segs.slice(-depth).join("/");
      const collision = unique.some((other) => {
        if (other === source) return false;
        const otherSegs = segsBySource.get(other) ?? [];
        return otherSegs.slice(-depth).join("/") === candidate;
      });
      if (!collision) break;
      depth += 1;
    }
    result.set(source, segs.slice(-depth).join("/"));
  }
  return result;
}

/**
 * シーンを先、Prefab を後ろに保ちつつ、同じファイル名や同一シーン内の同名個体を
 * 画面で見分けられる補助情報を付ける。
 */
export function annotateSavedAvatars(avatars: readonly SavedAvatar[]): AnnotatedSavedAvatar[] {
  const ordered = avatars
    .map((avatar, index) => ({ avatar, index }))
    .sort((a, b) => Number(a.avatar.kind === "prefab") - Number(b.avatar.kind === "prefab") || a.index - b.index)
    .map((item) => item.avatar);

  const sourceLabels = shortestUniqueSources(ordered.map((a) => a.source));
  const totals = new Map<string, number>();
  for (const avatar of ordered) {
    const pairKey = `${avatar.kind}\0${avatar.source}\0${avatar.name}`;
    totals.set(pairKey, (totals.get(pairKey) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  return ordered.map((avatar) => {
    const pairKey = `${avatar.kind}\0${avatar.source}\0${avatar.name}`;
    const duplicateTotal = totals.get(pairKey) ?? 1;
    const count = (seen.get(pairKey) ?? 0) + 1;
    seen.set(pairKey, count);
    return {
      avatar,
      displaySource: sourceLabels.get(avatar.source) ?? avatar.source,
      duplicateIndex: duplicateTotal > 1 ? count : 0,
      duplicateTotal,
    };
  });
}

export function filterSavedAvatars(
  avatars: readonly AnnotatedSavedAvatar[],
  options: {
    query: string;
    kind: "all" | "scene" | "prefab";
    showInactive: boolean;
  },
): AnnotatedSavedAvatar[] {
  const tokens = searchTokens(options.query);
  return avatars.filter(({ avatar, displaySource }) => {
    if (options.kind !== "all" && avatar.kind !== options.kind) return false;
    if (!options.showInactive && !avatar.active) return false;
    if (!tokens.length) return true;
    const searchable = [
      avatar.name,
      avatar.source,
      displaySource,
      avatar.kind === "scene" ? "シーン scene" : "Prefab prefab",
      avatar.active ? "" : "非表示",
      avatar.portraitOnline ? "Unity 開いている" : "",
    ].join(" ");
    return matchesSearchTokens(searchable, tokens);
  });
}

export type PortraitSourceKind = "manual" | "auto" | "booth" | "placeholder";

export interface ResolvedAvatarPortrait {
  src: string | null;
  source: PortraitSourceKind;
  label: string;
  isFallback: boolean;
}

function appendCacheVersion(src: string, version: number): string {
  if (version <= 0) return src;
  return `${src}${src.includes("?") ? "&" : "?"}v=${version}`;
}

/**
 * 改変アバターのサムネイル解決順:
 * 1. 手動画像（portraitManual && portraitPath）
 * 2. 自動撮影画像（!portraitManual && portraitPath）
 * 3. その子と判断できる BOOTH アバター画像
 *    - 調査済みの draft.avatarId がある場合、その BOOTH アバター画像
 *    - 未調査かつプロジェクトの紐付けアバターが 1 体だけの場合、その BOOTH アバター画像を代替として流用
 * 4. プレースホルダー
 */
export function resolveAvatarPortrait(
  avatar: Pick<SavedAvatar, "portraitId" | "portraitPath" | "portraitManual">,
  options: {
    projectAvatars: readonly { id: string; name: string }[];
    avatarsById: ReadonlyMap<string, Pick<AvatarCard, "thumbnailPath" | "thumbnailUrl">>;
    inspectedDraft?: Pick<AvatarSetDraft, "avatarId"> | null;
    cacheVersion?: number;
  },
): ResolvedAvatarPortrait {
  const version = options.cacheVersion ?? 0;
  if (avatar.portraitPath) {
    // Tauri 内では asset プロトコルのみ。Tauri 外の見本モックで /samples/... 等が渡された場合も mediaSrc 経由で表示する。
    const previewUrl =
      !isTauri() && /^(?:\/|samples\/|data:image\/)/.test(avatar.portraitPath) ? avatar.portraitPath : null;
    const base = mediaSrc(avatar.portraitPath, previewUrl);
    if (base) {
      const src = appendCacheVersion(base, version);
      if (avatar.portraitManual) {
        return { src, source: "manual", label: "手動画像", isFallback: false };
      }
      return { src, source: "auto", label: "自動撮影", isFallback: false };
    }
  }

  let boothAvatarId: string | null = null;
  if (options.inspectedDraft !== undefined) {
    boothAvatarId = options.inspectedDraft?.avatarId ?? null;
  } else if (options.projectAvatars.length === 1) {
    boothAvatarId = options.projectAvatars[0].id;
  }

  if (boothAvatarId) {
    const card = options.avatarsById.get(boothAvatarId);
    if (card) {
      const src = mediaSrc(card.thumbnailPath, card.thumbnailUrl);
      if (src) {
        return { src, source: "booth", label: "BOOTH 画像（代替）", isFallback: true };
      }
    }
  }

  return { src: null, source: "placeholder", label: "画像未設定", isFallback: true };
}

/** `avatarPortraits` や `setAvatarPortrait` の結果を一覧へ反映し、画像が変わった ID を返す。 */
export function applyPortraitUpdates(
  avatars: readonly SavedAvatar[],
  updates: readonly AvatarPortrait[],
): { avatars: SavedAvatar[]; changedPortraitIds: string[] } {
  if (!updates.length || !avatars.length) {
    return { avatars: avatars as SavedAvatar[], changedPortraitIds: [] };
  }
  const byId = new Map<string, AvatarPortrait>();
  for (const item of updates) {
    if (item.portraitId) byId.set(item.portraitId, item);
  }
  if (!byId.size) {
    return { avatars: avatars as SavedAvatar[], changedPortraitIds: [] };
  }

  let anyChanged = false;
  const changedPortraitIds: string[] = [];
  const next = avatars.map((avatar) => {
    if (!avatar.portraitId) return avatar;
    const patch = byId.get(avatar.portraitId);
    if (!patch) return avatar;
    const imageChanged =
      (avatar.portraitPath ?? null) !== (patch.portraitPath ?? null) ||
      Boolean(avatar.portraitManual) !== Boolean(patch.portraitManual);
    const onlineChanged = Boolean(avatar.portraitOnline) !== Boolean(patch.portraitOnline);
    if (!imageChanged && !onlineChanged) return avatar;
    anyChanged = true;
    if (imageChanged) changedPortraitIds.push(avatar.portraitId);
    return {
      ...avatar,
      portraitPath: patch.portraitPath,
      portraitManual: patch.portraitManual,
      portraitOnline: patch.portraitOnline,
    };
  });

  return {
    avatars: anyChanged ? next : (avatars as SavedAvatar[]),
    changedPortraitIds,
  };
}

/** 1024 件上限に合わせて portraitId を重複除去・分割する。 */
export function chunkPortraitIds(
  portraitIds: readonly (string | undefined | null)[],
  limit: number = AVATAR_PORTRAIT_POLL_LIMIT,
): string[][] {
  const cap = Math.max(1, Math.min(limit, AVATAR_PORTRAIT_POLL_LIMIT));
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of portraitIds) {
    if (!raw) continue;
    if (seen.has(raw)) continue;
    seen.add(raw);
    unique.push(raw);
  }
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += cap) {
    chunks.push(unique.slice(i, i + cap));
  }
  return chunks;
}

/** 定期更新用に、選択中＋表示中の portraitId を上限（最大 1024 件）まで集める。 */
export function collectVisiblePortraitIds(
  visibleAvatars: readonly Pick<SavedAvatar, "portraitId">[],
  selectedAvatar: Pick<SavedAvatar, "portraitId"> | null,
  limit: number = AVATAR_PORTRAIT_POLL_LIMIT,
): string[] {
  const cap = Math.max(1, Math.min(limit, AVATAR_PORTRAIT_POLL_LIMIT));
  const seen = new Set<string>();
  const ids: string[] = [];
  const push = (id?: string) => {
    if (!id || seen.has(id) || ids.length >= cap) return;
    seen.add(id);
    ids.push(id);
  };
  push(selectedAvatar?.portraitId);
  for (const item of visibleAvatars) {
    push(item.portraitId);
    if (ids.length >= cap) break;
  }
  return ids;
}

export interface RecaptureGuidance {
  /** 再撮影ボタンを表示するか（対象シーンを Unity で開いているときのみ）。 */
  showButton: boolean;
  /** 再撮影ボタンを押せるか（手動画像が設定されている間は不可）。 */
  canRecapture: boolean;
  /** 手動画像の解除を促す状態か。 */
  needsClearManual: boolean;
  /** 利用者向けの条件説明。 */
  hint: string;
}

export function describeRecaptureState(
  avatar: Pick<SavedAvatar, "kind" | "source" | "portraitId" | "portraitManual" | "portraitOnline">,
  bridgeReady: boolean,
): RecaptureGuidance {
  if (avatar.kind === "scene" && !bridgeReady) {
    return {
      showButton: false,
      canRecapture: false,
      needsClearManual: false,
      hint: avatar.portraitManual
        ? "手動画像を設定しています。自動撮影を使うには Unity エディタ拡張の追加と手動画像の解除が必要です。"
        : "手動画像の設定・商品確認・マイセット保存は拡張なしで使えます。Unity エディタ拡張を追加すると、シーンを開いたとき・保存したときに自動で撮影されます。",
    };
  }

  if (avatar.kind === "prefab") {
    return {
      showButton: false,
      canRecapture: false,
      needsClearManual: false,
      hint: avatar.portraitManual
        ? "Prefab は自動撮影の対象外です。手動画像を設定しています。"
        : "Prefab は自動撮影の対象外です。「画像を設定…」から手動で設定できます。",
    };
  }

  if (avatar.portraitOnline) {
    if (avatar.portraitManual) {
      return {
        showButton: true,
        canRecapture: false,
        needsClearManual: true,
        hint: "このシーンを Unity で開いていますが、手動画像を設定中のため再撮影できません。自動撮影に切り替えるには「手動画像を解除」してください。",
      };
    }
    return {
      showButton: true,
      canRecapture: Boolean(avatar.portraitId),
      needsClearManual: false,
      hint: "シーンを保存すると、変更に合わせて画像が更新されます。「再撮影」でこの子だけを撮り直せます。",
    };
  }

  const segs = pathSegments(avatar.source);
  const sceneName = segs[segs.length - 1] ?? avatar.source;
  if (avatar.portraitManual) {
    return {
      showButton: false,
      canRecapture: false,
      needsClearManual: true,
      hint: `手動画像を設定しています。自動撮影・再撮影を使うには手動画像を解除し、Unity で「${sceneName}」を開いてください。`,
    };
  }
  return {
    showButton: false,
    canRecapture: false,
    needsClearManual: false,
    hint: `Unity で「${sceneName}」を開いたとき・保存したときに自動撮影されます。再撮影ボタンはこのシーンを Unity で開いている間だけ使えます。`,
  };
}

export type DraftItemRow = AvatarSetDraft["items"][number];

export function splitDraftItems(draft: AvatarSetDraft): {
  body: DraftItemRow[];
  confirmed: DraftItemRow[];
  candidates: DraftItemRow[];
} {
  const body: DraftItemRow[] = [];
  const confirmed: DraftItemRow[] = [];
  const candidates: DraftItemRow[] = [];
  for (const row of draft.items) {
    if (row.body) body.push(row);
    else if (row.selected) confirmed.push(row);
    else candidates.push(row);
  }
  return { body, confirmed, candidates };
}

export function filterDraftItems(
  rows: readonly DraftItemRow[],
  query: string,
  extraTextById?: ReadonlyMap<string, string>,
): DraftItemRow[] {
  const tokens = searchTokens(query);
  if (!tokens.length) return [...rows];
  return rows.filter((row) =>
    matchesSearchTokens(
      [row.title, row.boothId, row.reason, row.fileHint ?? "", ...row.files, ...row.evidence, extraTextById?.get(row.boothId) ?? ""].join(" "),
      tokens,
    ),
  );
}

const BRIDGE_HINT_KEY_PREFIX = "vrclibman.projectDetail.bridgeHintDismissed.";

export function bridgeHintStorageKey(projectId: string): string {
  return `${BRIDGE_HINT_KEY_PREFIX}${projectId}`;
}

/** 閉じた導入案内を再掲しないよう、localStorage（不可時は sessionStorage）で保持する。 */
export function readBridgeHintDismissed(projectId: string): boolean {
  const key = bridgeHintStorageKey(projectId);
  try {
    if (typeof window !== "undefined" && window.localStorage?.getItem(key) === "1") return true;
  } catch {
    // localStorage が使えない環境では sessionStorage を確認する。
  }
  try {
    if (typeof window !== "undefined" && window.sessionStorage?.getItem(key) === "1") return true;
  } catch {
    // 無視する。
  }
  return false;
}

export function writeBridgeHintDismissed(projectId: string, dismissed: boolean): void {
  const key = bridgeHintStorageKey(projectId);
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      if (dismissed) window.localStorage.setItem(key, "1");
      else window.localStorage.removeItem(key);
    }
  } catch {
    // 無視する。
  }
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      if (dismissed) window.sessionStorage.setItem(key, "1");
      else window.sessionStorage.removeItem(key);
    }
  } catch {
    // 無視する。
  }
}
