// Browser-only fixtures. Desktop persistence and reconciliation live in db/asset_sets.rs.
import type { AssetSet, AvatarSetDraft, AvatarSetSelection, SetAction, SetDiff, SetEntry, SetFolder, SetMutation } from "../assetSetTypes";

type Folder = SetFolder & { base: SetEntry[] };
type Example = AssetSet & { folders: Folder[] };
const sets = new Map<string, Example>();
let serial = 0;
const id = () => "demo-" + ++serial;
export const listSets = () => structuredClone([...sets.values()].sort((a,b) => b.updated - a.updated));
export const getSet = (key: string): AssetSet => structuredClone(get(key));

/** Opt-in example for the desktop review. No Unity connection or saved startup state. */
let showReview = typeof location !== "undefined" && new URLSearchParams(location.search).get("avatarSet") === "1";
const reviewId = "preview-spring";
const savedDrafts = new Map<string, AvatarSetDraft>();

export function queueSavedAvatar(draft: Omit<AvatarSetDraft, "id">): string {
  const key = id();
  savedDrafts.set(key, { ...draft, id: key });
  if (typeof window !== "undefined") window.dispatchEvent(new Event("avatar-set-pending"));
  return key;
}

export function previewAvatarSets(products: { boothId: string; title: string }[]): AvatarSetDraft[] {
  const saved = structuredClone([...savedDrafts.values()]);
  if (!showReview) return saved;
  const rows = [
    ["5058077", "アバター本体", false, true],
    ["8800101", "着せ替えでオンになる衣装", true, false],
    ["8800102", "髪のメッシュが一致", true, false],
    ["8800120", "使用中のテクスチャが一致", true, false],
    ["8800103", "非表示で切り替えを確認できず", false, false],
  ] as const;
  return [{
    id: reviewId, name: "マヌカ 春服", projectId: "a1b2c3d4e5f60004", projectName: "Manuka-Old",
    avatarId: "manuka", warnings: [], unmatched: 96,
    unmatchedByKind: { prefab: 5, controller: 5, clip: 86 },
    items: rows.flatMap(([boothId, reason, selected, body]) => {
      const product = products.find(p => p.boothId === boothId);
      return product ? [{ boothId, title: product.title, reason, body, selected, files: [], evidence: [reason] }] : [];
    }),
    tools: [{ kind: "faceEmo", name: "FaceEmo", relation: "both", boothId: null }],
  }, ...saved];
}

export function dismissPreviewAvatarSet(id: string) {
  savedDrafts.delete(id);
  if (id === reviewId) showReview = false;
}

export function createPreviewAvatarSet(selection: AvatarSetSelection, drafts: AvatarSetDraft[]): SetMutation {
  const draft = drafts.find(d => d.id === selection.id);
  const entries = draft?.items.filter(item => selection.boothIds.includes(item.boothId))
    .map(({ boothId, files }) => ({ boothId, files }));
  if (!draft || !entries?.length || entries.length !== selection.boothIds.length) throw new Error("商品を確認してください");
  const result = changeSet({ type: "create", name: selection.name, avatarIds: selection.avatarId ? [selection.avatarId] : [] });
  const set = get(result.id);
  set.entries = entries;
  set.tools = draft.tools.filter(tool => selection.toolKinds.includes(tool.kind));
  dismissPreviewAvatarSet(selection.id);
  return { ...result, changed: [structuredClone(set)] };
}

function get(key: string) {
  const s = sets.get(key);
  if (!s) throw new Error("セットが見つかりません");
  return s;
}
function folder(s: Example, key: string) {
  const f = (s.folders as Folder[]).find(x => x.id === key);
  if (!f) throw new Error("フォルダが見つかりません");
  return f;
}
function find(entries: SetEntry[], boothId: string) {
  return entries.find(e => e.boothId === boothId) ?? null;
}
function put(entries: SetEntry[], boothId: string, value: SetEntry | null) {
  const i = entries.findIndex(e => e.boothId === boothId);
  if (value) entries[i < 0 ? entries.length : i] = structuredClone(value);
  else if (i >= 0) entries.splice(i, 1);
}

export function setDiff(setId: string, folderId: string): SetDiff {
  const s = get(setId);
  const f = folder(s, folderId);
  const p = get(f.parentId!);
  const ids = new Set([...p.entries, ...f.entries].map(e => e.boothId));
  return { parentName: p.name, revision: [s.updated, p.updated], changes: Array.from(ids, boothId => ({
    boothId, parent: find(p.entries, boothId), child: find(f.entries, boothId), base: find(f.base, boothId),
  })).filter(row => JSON.stringify(row.parent) !== JSON.stringify(row.child)) };
}

export function changeSet(a: SetAction): SetMutation {
  const changed: Example[] = [];
  function save(s: Example) {
    s.updated = Math.max(Date.now(), s.updated + 1);
    s.created ||= s.updated;
    sets.set(s.id, s);
    changed.push(s);
  }
  const s: Example = a.type === "create"
    ? { id: id(), name: "", avatarIds: [], pinned: false, coverPath: null, updated: 0, entries: [], folders: [] }
    : structuredClone(get(a.setId));
  switch (a.type) {
    case "create": case "rename":
      s.name = a.name.trim() || "無題のセット";
      s.avatarIds = a.avatarIds;
      break;
    case "duplicate":
      s.id = id();
      s.created = 0;
      s.name += " のコピー";
      s.pinned = false;
      s.folders.forEach(f => f.id = id());
      break;
    case "delete":
      sets.delete(s.id);
      for (const other of sets.values()) {
        for (const f of other.folders as Folder[]) if (f.parentId === s.id) {
          f.parentId = null;
          f.parentDeleted = true;
          f.pending = 0;
          f.base = [];
          save(other);
        }
      }
      return structuredClone({ changed, id: s.id, deleted: s.id });
    case "pin": s.pinned = !s.pinned; break;
    case "cover": s.coverPath = a.path; break;
    case "put": case "remove": {
      const entries = a.folderId ? folder(s, a.folderId).entries : s.entries;
      if (a.type === "put" && (a.restoreAt != null || a.onlyIfMissing)) {
        if (find(entries, a.entry.boothId)) throw new Error("この商品は追加済みです");
        entries.splice(a.restoreAt ?? entries.length, 0, structuredClone(a.entry));
      } else {
        put(entries, a.type === "put" ? a.entry.boothId : a.boothId, a.type === "put" ? a.entry : null);
      }
      break;
    }
    case "fork": {
      const p = get(a.parentId);
      const f: Folder = { id: id(), name: p.name, parentId: p.id, entries: structuredClone(p.entries), base: structuredClone(p.entries) };
      s.folders.push(f);
      break;
    }
    case "renameFolder": folder(s, a.folderId).name = a.name.trim(); break;
    case "detach": {
      const f = folder(s, a.folderId);
      f.parentId = null;
      f.base = [];
      break;
    }
    case "removeFolder": s.folders = (s.folders as Folder[]).filter(f => f.id !== a.folderId); break;
    case "sync": {
      const f = folder(s, a.folderId);
      const p = structuredClone(get(f.parentId!));
      if (s.updated !== a.revision[0] || p.updated !== a.revision[1]) throw new Error("差分を開き直してください");
      const pull = a.direction === "pull";
      for (const key of a.boothIds) {
        const entry = find(pull ? p.entries : f.entries, key);
        const target = find(pull ? f.entries : p.entries, key);
        if ((!entry || JSON.stringify(target) !== JSON.stringify(find(f.base, key))) && !a.confirmRisks?.includes(key)) {
          throw new Error("削除または上書きする商品を個別に確認してください");
        }
        put(pull ? f.entries : p.entries, key, entry);
        put(f.base, key, entry);
      }
      if (!pull) save(p);
      break;
    }
  }
  save(s);
  const updated = new Set(changed.map(set => set.id));
  for (const set of sets.values()) {
    for (const f of set.folders) {
      if (!updated.has(set.id) && !(f.parentId && updated.has(f.parentId))) continue;
      f.pending = !f.parentId ? 0 : setDiff(set.id, f.id).changes.filter(row =>
        JSON.stringify(row.parent) !== JSON.stringify(row.base)).length;
      if (!changed.includes(set)) changed.push(set);
    }
  }
  return structuredClone({ id: s.id, changed, deleted: null });
}
