import type { AvatarCard, ItemView } from "./types";

export type SetEntry = { boothId: string; files: string[] };
export type SetFolder = { id: string; name: string; parentId: string | null; pending?: number; parentDeleted?: boolean; entries: SetEntry[] };
export type AssetSet = {
  id: string; name: string; avatarIds: string[]; pinned: boolean; coverPath: string | null;
  created?: number; updated: number; entries: SetEntry[]; folders: SetFolder[];
};
export type SetTarget = { setId: string; folderId?: string };
type SetFields = { name: string; avatarIds: string[] };
export type SetAction =
  | ({ type: "create" } & SetFields)
  | ({ type: "rename"; setId: string } & SetFields)
  | { type: "duplicate" | "delete" | "pin" | "touch"; setId: string }
  | { type: "cover"; setId: string; path: string | null }
  | ({ type: "put"; entry: SetEntry; restoreAt?: number; onlyIfMissing?: boolean } & SetTarget)
  | ({ type: "remove"; boothId: string } & SetTarget)
  | { type: "fork"; setId: string; parentId: string }
  | { type: "renameFolder"; setId: string; folderId: string; name: string }
  | { type: "detach" | "removeFolder"; setId: string; folderId: string }
  | { type: "sync"; setId: string; folderId: string; direction: "pull" | "push"; boothIds: string[]; confirmRisks?: string[]; revision: [number, number] };

export type SetMutation = { id: string; changed: AssetSet[]; deleted: string | null };
export type SetDiff = {
  parentName: string;
  revision: [number, number];
  changes: { boothId: string; parent: SetEntry | null; child: SetEntry | null; base: SetEntry | null }[];
};

export interface SetController {
  sets: AssetSet[];
  items: Record<string, ItemView>;
  avatars: AvatarCard[];
  editing: SetTarget | null;
  start: (target: SetTarget) => void;
  finish: () => void;
  dispatch: (action: SetAction) => Promise<string | null>;
  choose: (item: ItemView) => void;
  remove: (target: SetTarget, entry: SetEntry) => void;
  drop: (target: SetTarget, boothId: string, title?: string) => Promise<boolean>;
  renameFolder: (setId: string, folderId: string) => void;
  toggle: (item: ItemView, target: SetTarget) => void;
  form: (options?: { setId?: string; avatarId?: string }) => void;
  sync: (setId: string, folderId: string) => void;
  openUnityImport?: (set: AssetSet) => void;
}
