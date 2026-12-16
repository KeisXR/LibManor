import { isUnityLooseName } from "../unityOpen";
import type { DirListing, FileEntry, FileLabel, PreparedUnityPackage, PreparedUnityPackages, UnityPackageList, ZipListing } from "../types";

/**
 * Preview-mode stand-in for the file tab. Dummy names only; no real product names.
 * Errors use the same wording as `src-tauri/src/file_browser.rs`.
 */

const MB = 1024 * 1024;

const dir = (name: string): FileEntry => ({ name, kind: "dir", size: null });
const file = (name: string, size: number): FileEntry => ({ name, kind: "file", size });
const link = (name: string): FileEntry => ({ name, kind: "link", size: null });

const FOLDERS: Record<string, FileEntry[]> = {
  "C:\\": [dir("Assets"), dir("Users")],
  "C:\\Users": [],
  "C:\\Assets": [
    dir("1000001"),
    dir("1000002"),
    dir("1000003"),
    dir("Lime"),
    dir("Manuka"),
    dir("Free"),
    dir("_未整理"),
    file("readme.txt", 1200),
  ],
  "C:\\Assets\\1000001": [file("Sample_Outfit_v1.2.zip", 48 * MB), file("Sample_Outfit_Manual.pdf", 1.5 * MB)],
  "C:\\Assets\\1000002": [file("Sample_Hair.unitypackage", 12 * MB), file("Sample_Hair_Textures.zip", 8 * MB)],
  "C:\\Assets\\1000003": [file("森の環境音_15分.mp3", 21 * MB), file("雨音_10分.wav", 100 * MB)],
  "C:\\Assets\\Lime": [file("見本の本体.unitypackage", 32 * MB), file("eye_base.zip", 8 * MB)],
  "C:\\Assets\\Manuka": [file("Manuka_Hair.zip", 15 * MB)],
  "C:\\Assets\\Free": [file("無料アイテム.zip", 4 * MB), file("照明.7z", 8 * MB), file("家具.rar", 6 * MB)],
  "C:\\Assets\\_未整理": [link("ショートカット"), file("memo.txt", 320)],
  "\\\\nas\\vrclibman": [dir("1000001")],
  "\\\\nas\\vrclibman\\1000001": [file("Sample_Outfit_v1.2.zip", 48 * MB)],
};

/**
 * Dummy titles for the sample product folders. 1000003 has none, to show the plain name.
 * As in Rust (`file_browser::apply_labels`), `boothId` is always the folder name itself.
 */
const LABELS: Record<string, FileLabel> = {
  "1000001": { title: "サンプル衣装（架空）", adult: false, boothId: "1000001" },
  "1000002": { title: "サンプルヘア（架空）", adult: true, boothId: "1000002" },
};

/** Dummy titles used only for where a wrapped file lands in Unity. */
const UNITY_TITLES: Record<string, string> = {
  ...Object.fromEntries(Object.entries(LABELS).map(([id, label]) => [id, label.title])),
  "1000003": "サンプル環境音（架空）",
};

const ZIPS: Record<string, ZipListing["entries"]> = {
  "C:\\Assets\\Free\\照明.7z": [
    { path: "空/夜.hdr", dir: false, size: 3 * MB, unityLoose: true },
    { path: "空/昼.exr", dir: false, size: 5 * MB, unityLoose: true },
  ],
  "C:\\Assets\\Free\\家具.rar": [
    { path: "椅子.obj", dir: false, size: 2 * MB, unityLoose: true },
    { path: "映像.mp4", dir: false, size: 4 * MB, unityLoose: true },
  ],
  "C:\\Assets\\1000001\\Sample_Outfit_v1.2.zip": [
    { path: "Sample_Outfit", dir: true, size: 0 },
    { path: "Sample_Outfit/Sample_Outfit_v1.2.unitypackage", dir: false, size: 40 * MB },
    { path: "Sample_Outfit/Sample_Outfit_PhysBone.unitypackage", dir: false, size: 2 * MB },
    { path: "Sample_Outfit/Textures/body.png", dir: false, size: 4 * MB },
    { path: "Sample_Outfit/Textures/body_normal.png", dir: false, size: 4 * MB },
    { path: "利用規約.txt", dir: false, size: 2400 },
  ],
  "C:\\Assets\\1000002\\Sample_Hair_Textures.zip": [
    { path: "hair_a.png", dir: false, size: 2 * MB, unityLoose: true },
    { path: "hair_b.png", dir: false, size: 2 * MB, unityLoose: true },
  ],
};
ZIPS["\\\\nas\\vrclibman\\1000001\\Sample_Outfit_v1.2.zip"] = ZIPS["C:\\Assets\\1000001\\Sample_Outfit_v1.2.zip"]!;
// Download rows in the sample library (asset pages).
ZIPS["C:\\Assets\\Lime\\eye_base.zip"] = [
  { path: "eye_base/Sample_Eye_Base.unitypackage", dir: false, size: 3 * MB },
  { path: "eye_base/Sample_Eye_Extra.unitypackage", dir: false, size: 1 * MB },
  { path: "eye_base/lilToon_1.4.0.unitypackage", dir: false, size: 2 * MB },
  { path: "eye_base/readme.txt", dir: false, size: 900 },
];

function clean(raw: string): string {
  const trimmed = raw.trim();
  const unquoted = trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2 ? trimmed.slice(1, -1) : trimmed;
  const text = unquoted.trim().replace(/\//g, "\\");
  if (/^[A-Za-z]:\\?$/.test(text)) return `${text.slice(0, 2).toUpperCase()}\\`;
  return text.replace(/\\+$/, "").replace(/^([a-z]):/, (_, drive: string) => `${drive.toUpperCase()}:`);
}

function requested(raw: string, library: string): string {
  const text = clean(raw) || clean(library);
  if (!text) throw new Error("ライブラリフォルダが設定されていません。設定で選ぶか、上の欄にフォルダのパスを入力してください");
  if (text.split("\\").includes("..")) throw new Error("「..」を含むパスは開けません。上の階層へは「上へ」を使ってください");
  if (!/^[A-Za-z]:\\/.test(text) && !text.startsWith("\\\\")) {
    throw new Error("フォルダの場所は、ドライブや / から始まるパスで入力してください");
  }
  return text;
}

function lookup(table: Record<string, unknown>, path: string): string | null {
  const lower = path.toLowerCase();
  return Object.keys(table).find((key) => key.toLowerCase() === lower) ?? null;
}

function parent(path: string): string | null {
  if (/^[A-Z]:\\$/.test(path)) return null;
  const cut = path.lastIndexOf("\\");
  if (cut < 0) return null;
  const head = path.slice(0, cut);
  if (/^[A-Z]:$/.test(head)) return `${head}\\`;
  if (/^\\\\[^\\]+$/.test(head) || head === "\\") return null;
  return head;
}

export function previewListDirectory(raw: string, library: string, remote: string): DirListing {
  const path = requested(raw, library);
  const key = lookup(FOLDERS, path);
  if (!key) {
    if (lookup(ZIPS, path)) throw new Error("フォルダではありません");
    throw new Error("このパスは見つかりません");
  }
  const libraryKey = library.trim() ? lookup(FOLDERS, clean(library)) : null;
  const remoteKey = remote.trim() ? lookup(FOLDERS, clean(remote)) : null;
  const within = (root: string | null) => root != null && (key === root || key.startsWith(`${root}\\`));
  // Same rule as `file_browser::label_plan`: product IDs are read from folder names only inside the roots.
  const inRoots = within(libraryKey) || within(remoteKey);
  const own = key.slice(key.lastIndexOf("\\") + 1);
  const isRoot = key === libraryKey || key === remoteKey;
  const folderLabel = inRoots && !isRoot ? LABELS[own] : undefined;
  return {
    path: key,
    parent: parent(key),
    library: libraryKey,
    remote: remoteKey,
    insideLibrary: within(libraryKey),
    entries: FOLDERS[key]!.map((entry) => {
      const label = inRoots && entry.kind === "dir" ? LABELS[entry.name] : undefined;
      return label ? { ...entry, label: { ...label } } : { ...entry };
    }),
    truncated: false,
    ...(folderLabel ? { label: { ...folderLabel } } : {}),
  };
}

export function previewListZip(raw: string, library = "", remote = ""): ZipListing {
  const path = requested(raw, "");
  if (!/\.(zip|7z|rar)$/i.test(path)) throw new Error("ZIP・7z・RAR ファイルではありません");
  const key = lookup(ZIPS, path);
  if (!key) throw new Error("このパスは見つかりません");
  return {
    path: key,
    library: library.trim() ? lookup(FOLDERS, clean(library)) : null,
    remote: remote.trim() ? lookup(FOLDERS, clean(remote)) : null,
    entries: ZIPS[key]!.map((entry) => ({ ...entry })),
    truncated: false,
  };
}

/**
 * Preview stand-in for "Unityで開く". Same rules as `src-tauri/src/unity_import.rs`: only supported
 * files inside the library or the remote library. Archive contents are listed without extraction.
 */
const OUTSIDE = "ライブラリ（またはリモートライブラリ）の中のファイルだけを Unity で開けます";
const NOT_PACKAGE = "ZIP・7z・RAR か .unitypackage、または Unity に入れられるファイル（mp3・png・fbx など）を選んでください";

function under(path: string, root: string): boolean {
  const base = clean(root).toLowerCase();
  return Boolean(base) && path.toLowerCase().startsWith(`${base}\\`);
}

function baseOf(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/** Same rule as `unity_wrap::destination`: Assets/VRCLibMan/<product title or id>/<file name>. */
function previewDestination(boothId: string | null, name: string): string {
  const id = boothId && /^\d{4,12}$/.test(boothId) ? boothId : null;
  const folder = (id && UNITY_TITLES[id]) || id || "その他";
  return `Assets/VRCLibMan/${folder.replace(/[<>:"/\\|?*]/g, "_")}/${name}`;
}

export function previewUnityPackages(
  raw: string,
  library: string,
  remote: string,
  sizeOf: (path: string) => number | null,
  boothId: string | null = null,
): UnityPackageList {
  if (!raw.trim()) throw new Error(NOT_PACKAGE);
  const path = requested(raw, "");
  const loose = isUnityLooseName(baseOf(path));
  if (!/\.(zip|7z|rar|unitypackage)$/i.test(path) && !loose) throw new Error(NOT_PACKAGE);
  if (!under(path, library) && !under(path, remote)) throw new Error(OUTSIDE);
  if (loose) {
    const name = baseOf(path);
    return {
      path,
      kind: "loose",
      packages: [{ entry: "", name, size: sizeOf(path) ?? 8 * MB }],
      truncated: false,
      destination: previewDestination(boothId, name),
    };
  }
  if (/\.unitypackage$/i.test(path)) {
    return { path, kind: "package", packages: [{ entry: "", name: baseOf(path), size: sizeOf(path) ?? 8 * MB }], truncated: false };
  }
  const key = lookup(ZIPS, path);
  if (!key) throw new Error("このパスは見つかりません");
  const materials = ZIPS[key]!.filter((entry) => entry.unityLoose);
  if (materials.length) {
    return {
      path: key,
      kind: "looseZip",
      packages: materials.map((item) => ({ entry: item.path, name: item.path, size: item.size })),
      truncated: false,
      destination: previewDestination(boothId, baseOf(key).replace(/\.(zip|7z|rar)$/i, "/")),
    };
  }
  const packages = ZIPS[key]!
    .filter((entry) => !entry.dir && /\.unitypackage$/i.test(entry.path))
    .map((entry) => ({ entry: entry.path, name: baseOf(entry.path), size: entry.size }));
  return { path: key, kind: "zip", packages, truncated: false };
}

let previewOpSeq = 0;

function previewInspectPackage(name: string, size: number): PreparedUnityPackage {
  if (/physbone/i.test(name)) {
    return {
      name,
      size,
      action: "review",
      level: "notice",
      coverage: "complete",
      avScan: "disabled",
      reason: "エディター用スクリプトが含まれます",
      findings: [
        {
          kind: "editor_script",
          label: "エディター用スクリプト",
          count: 1,
          paths: ["Assets/Sample_Outfit/Editor/SetupHelper.cs"],
          review: true,
        },
      ],
    };
  }
  return { name, size, action: "proceed", level: "info", coverage: "complete", avScan: "disabled", reason: "", findings: [] };
}

export function previewPrepareUnityPackages(
  list: UnityPackageList,
  entries: string[],
  _boothId: string | null,
  _requestId = "preview",
): PreparedUnityPackages {
  const operationId = `preview-op-${++previewOpSeq}`;
  if (list.kind === "package") {
    return {
      operationId,
      packages: list.packages.map((item) => previewInspectPackage(item.name, item.size)),
    };
  }
  if (list.kind === "loose") {
    const item = list.packages[0]!;
    return {
      operationId,
      packages: [{
        name: item.name, size: item.size, action: "proceed", level: "info", coverage: "complete", avScan: "disabled",
        reason: "選択素材と生成先を確認しました", findings: [],
      }],
    };
  }
  if (entries.length === 0) throw new Error("取り出す Unity パッケージを選んでください");
  const selected = entries.map((entry) => {
    const found = list.packages.find((item) => item.entry === entry);
    if (!found) throw new Error("選んだ Unity パッケージが圧縮ファイルの中に見つかりません");
    return found;
  });
  if (list.kind === "looseZip") {
    return {
      operationId,
      packages: [
        {
          name: baseOf(list.path),
          size: selected.reduce((sum, item) => sum + item.size, 0),
          action: "proceed",
          level: "info",
          coverage: "complete",
          avScan: "disabled",
          reason: "選択素材と生成先を確認しました",
          findings: [],
        },
      ],
    };
  }
  return {
    operationId,
    packages: selected.map((item) => previewInspectPackage(item.name, item.size)),
  };
}
