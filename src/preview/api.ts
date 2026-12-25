import { changeSet, createPreviewAvatarSet, dismissPreviewAvatarSet, getSet, listSets, previewAvatarSets, setDiff } from "./assetSets";
import type { AvatarSetSelection, SetAction } from "../assetSetTypes";
import { previewBrowserState, previewBrowserPanelSnapshot, previewBrowserAction, previewSaveBookmark, previewDeleteBookmark, previewOpenBrowser, previewCloseBrowser } from "./browser";
import extensionManifest from "../../extension/manifest.json";
import { previewListDirectory, previewListZip, previewPrepareUnityPackages, previewUnityPackages } from "./files";
import { previewPurchaseDispatch, previewPurchasedIds, previewUnverifiedPurchaseIds } from "./purchases";
import { previewUnityProjectDispatch } from "./unityProjects";
import { previewLocalHistoryDispatch } from "./localHistory";
import { previewProjectSyncDispatch } from "./projectSync";
import { filePresence } from "../media";
import { FILE_GONE_MESSAGE } from "../downloads";
import { isInsideRoot, isUnityPackageName } from "../unityOpen";
import { BOOTH_ACCOUNT_COLORS, GENRE_FREE, GENRE_LABEL, GENRE_UNSET, genresForKind } from "../types";
import type {
  AgentClient,
  AssetSetImportFile,
  AssetSetImportItem,
  AssetSetImportPlan,
  AssetSetImportPrepareFile,
  AssetSetImportStatus,
  BoothAccountColor,
  BoothAccountInfo,
  BoothAccountsState,
  ClassificationSnapshot,
  OwnedAvatarRestore,
  PreparedUnityPackage,
  RegisterOwnedBodyResult,
  SnapshotLink,
  UnityEditor,
  UnityLaunchMode,
  UnityStatus,
  UnityTarget,
} from "../types";
import type {
  AvatarCard,
  BoothFileStatus,
  BrowserAction,
  IntegrationStatus,
  BoothImportMode,
  AvatarDetail,
  AvatarInput,
  AvatarRecord,
  BaseBody,
  Category,
  FileBrief,
  ExtensionLink,
  ExtensionPackage,
  ImportReport,
  JobProgress,
  LibraryWalkReport,
  DownloadView,
  ItemView,
  Knowledge,
  RemoteProductProbe,
  LibraryStats,
  ProductEditView,
  PurchaseLibraryLink,
  ProductUpdate,
  ClassificationEntry,
  ClassificationLink,
  ClassificationRunPage,
  ClassificationRunView,
  UnlinkedFile,
  UnlinkedFilesPage,
  UnresolvedNameCount,
  Section,
  Settings,
  AppUpdateStatus,
  AssetUpdateStatus,
  AssetUpdateConfigure,
} from "../types";

const excludedProducts = new Set<string>();

function activeProducts(): Product[] { return store.products.filter((p) => !excludedProducts.has(p.boothId)); }
function activeAvatars(): AvatarRecord[] {
  return store.avatars.map((avatar) => {
    const bodies = store.products.filter((p) => p.category === "avatar" && linksOf(p.boothId).includes(avatar.id));
    return { ...avatar, owned: avatar.owned && bodies.some((p) => !excludedProducts.has(p.boothId)) };
  });
}

interface Product {
  boothId: string;
  title: string;
  shop: string;
  descriptionSnippet: string;
  url: string;
  thumbnailUrl: string | null;
  thumbnailPath: string | null;
  category: Category | null;
  categoryLocked: boolean;
  genre?: string | null;
  genreLocked?: boolean;
  compatibleAvatars: string[];
  unresolvedNames: string[];
  isGeneric: boolean;
  confidence: number | null;
  linksLocked: boolean;
  userConfirmed: boolean;
  needsReview: boolean;
  updatedAt: string;
  isFree: boolean;
  isAdult: boolean;
  unpublished: boolean;
  classifierVersion?: number;
  boothCategoryId?: number | null;
  boothCategoryName?: string;
  boothCategoryParent?: string;
  boothTags?: string[];
}

interface LocalFile {
  path: string;
  filename: string;
  isDir: boolean;
  size: number;
  linkedProductId: string | null;
  candidateProductId: string | null;
  matchScore: number;
}

interface Store {
  products: Product[];
  files: LocalFile[];
  avatars: AvatarRecord[];
  baseBodies: BaseBody[];
  links: { productId: string; avatarId: string; source?: string }[];
  settings: Settings;
  setupComplete: boolean;
  variations: { boothId: string; name: string; owned: boolean }[];
  downloads: (DownloadView & { boothId: string })[];
  remoteReachable: boolean;
  remoteChecked: boolean;
}

// Sample genres only; the real classification lives in Rust (genre.rs).
const PREVIEW_GENRE: Record<string, string> = {
  outfit: "outfit",
  hair: "hair",
  accessory: "accessory",
  texture: "makeup_skin",
  gimmick: "gimmick",
  world: "world",
  other: "other",
};

/** Rust の `commands::PURCHASED_FILES_NOT_FOUND` と同じ文言。 */
const PURCHASED_FILES_NOT_FOUND =
  "BOOTH のライブラリの新しい購入（3 ページ目まで）の中に、この商品は見つかりませんでした。支払いが済んでいない注文か、ギフトとして贈った注文かもしれません。前に買った商品は、インポート画面の「すべて再取得」で読み込めます";

function product(partial: Partial<Product> & Pick<Product, "boothId" | "title" | "category">): Product {
  return {
    genre: partial.category ? PREVIEW_GENRE[partial.category] ?? null : null,
    shop: "",
    descriptionSnippet: "",
    url: `https://booth.pm/ja/items/${partial.boothId}`,
    thumbnailUrl: null,
    thumbnailPath: null,
    categoryLocked: partial.category != null,
    compatibleAvatars: [],
    unresolvedNames: [],
    isGeneric: false,
    confidence: partial.category ? 0.9 : null,
    linksLocked: false,
    userConfirmed: false,
    needsReview: false,
    updatedAt: "2026-10-22T00:00:00Z",
    isFree: false,
    isAdult: false,
    unpublished: false,
    classifierVersion: partial.category ? 6 : 1,
    ...partial,
  };
}

const extensionLink: ExtensionLink = {
  token: "K7NP-4Q2M",
  port: 17321,
  listening: false,
  error: "見本では受信しません",
};

const extensionPackage: ExtensionPackage = {
  path: "C:\\Users\\example\\AppData\\Local\\app.libmanor.desktop\\browser-extension",
  bundledVersion: extensionManifest.version,
  installedVersion: null,
  upToDate: false,
};

const store: Store = {
  settings: {
    confidenceThreshold: 0.6,
    localHistoryDefaultRoot: "",
    libraryFolder: "C:\\Assets",
    builtinBrowser: false,
    browserForceDark: false,
    browserAutoRegister: true,
    boothLinkTarget: "external",
    remoteAutoSync: false,
    remoteLibraryFolder: "\\\\nas\\vrclibman",
    routeDownloads: false,
    backgroundSupported: true,
    windowsAvScanSupported: typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent),
    windowsAvScan: false,
    importConfirmation: "standard",
    backgroundMode: false,
    launchAtLogin: false,
    classificationDismissedVersion: 0,
    uiRailWidth: 212,
    uiRailCollapsed: false,
    uiGenreWidth: 200,
    uiGenreCollapsed: false,
    uiProjectsView: "list",
    previewPane: false,
    previewPaneWidth: 300,
    avatarHero: "small",
    showAdultImages: false,
    rightPanelTabs: '{"tabs":["preview"],"active":0}',
    sidebarAvatars: [],
    checkUpdateOnStartup: true,
    startupUpdateNotice: false,
    uiUpdateDismissedVersion: "",
  },
  setupComplete: false,
  baseBodies: [
    {
      id: "komado",
      displayName: "あまとうさぎ共通素体",
      note: "作者こまど氏の商品説明で、ライム・プラム・シフォン・ショコラは共通素体で、衣装を着せ替えできると書かれている。",
    },
  ],
  avatars: [
    { id: "lime", displayName: "ライム", baseBody: "komado", aliases: ["Lime"], isBuiltin: true, owned: true, notes: "" },
    { id: "plum", displayName: "プラム", baseBody: "komado", aliases: ["Plum"], isBuiltin: true, owned: true, notes: "" },
    { id: "chiffon", displayName: "シフォン", baseBody: "komado", aliases: ["Chiffon"], isBuiltin: true, owned: false, notes: "" },
    { id: "chocolat", displayName: "ショコラ", baseBody: "komado", aliases: ["Chocolat"], isBuiltin: true, owned: false, notes: "" },
    { id: "manuka", displayName: "マヌカ", baseBody: null, aliases: ["Manuka", "MANUKA", "마누카"], isBuiltin: true, owned: true, notes: "" },
    { id: "shinano", displayName: "しなの", baseBody: null, aliases: ["Shinano"], isBuiltin: true, owned: false, notes: "" },
    { id: "celestia", displayName: "セレスティア", baseBody: null, aliases: ["Celestia", "Selestia"], isBuiltin: true, owned: false, notes: "" },
    { id: "milltina", displayName: "ミルティナ", baseBody: null, aliases: ["Milltina"], isBuiltin: true, owned: false, notes: "" },
    { id: "kikyo", displayName: "桔梗", baseBody: null, aliases: [], isBuiltin: true, owned: false, notes: "" },
    { id: "rurune", displayName: "ルルネ", baseBody: null, aliases: ["rurune", "Rurune"], isBuiltin: true, owned: false, notes: "" },
    { id: "owned-8800106", displayName: "架空ちゃん", baseBody: null, aliases: [], isBuiltin: false, owned: false, notes: "" },
  ],
  products: [
    product({
      boothId: "4876459",
      title: "ライム -Lime- / オリジナル3Dモデル",
      shop: "こまど",
      category: "avatar",
      descriptionSnippet: "共通素体のアバターです。",
      thumbnailUrl: "/samples/jacket.svg",
    }),
    product({
      boothId: "7770415",
      title: "プラム -Plum- / オリジナル3Dモデル",
      shop: "こまど",
      category: "avatar",
      thumbnailUrl: "/samples/bag.svg",
    }),
    product({
      boothId: "5058077",
      title: "オリジナル3Dモデル「マヌカ」",
      shop: "STUDIO JINGO",
      thumbnailUrl: "/samples/cap.svg",
      category: "avatar",
    }),
    product({
      boothId: "8800101",
      title: "しなの・ライム・マヌカ対応 ワンピース",
      shop: "サンプル工房",
      thumbnailUrl: "/samples/dress.svg",
      category: "outfit",
      compatibleAvatars: ["しなの", "ライム", "マヌカ"],
    }),
    product({
      boothId: "8800111",
      title: "無料のリボン",
      shop: "サンプル工房",
      thumbnailUrl: "/samples/ribbon.svg",
      category: "accessory",
      isFree: true,
    }),
    product({
      boothId: "8800130",
      title: "手元にある無料の小物",
      shop: "見本工房",
      category: "accessory",
      isFree: true,
    }),
    product({
      boothId: "8800131",
      title: "手動で移した無料の小物",
      shop: "見本工房",
      thumbnailUrl: "/samples/pin.svg",
      category: "outfit",
      genre: "outfit",
      categoryLocked: true,
      genreLocked: true,
      isFree: true,
    }),
    // 内蔵ブラウザで買った直後の商品。購入完了ページから登録したのでファイル情報が無い。
    product({
      boothId: "8800144",
      title: "ライム・プラム対応 見本の髪",
      shop: "見本ヘア",
      thumbnailUrl: "/samples/hair.svg",
      category: "hair",
    }),
    product({
      boothId: "8800132",
      title: "非公開の見本アクセサリ",
      shop: "見本工房",
      category: "accessory",
      unpublished: true,
    }),
    product({
      boothId: "8800112",
      title: "年齢制限のアクセサリ",
      shop: "サンプル工房",
      thumbnailUrl: "/samples/seal.svg",
      category: "accessory",
      isAdult: true,
      descriptionSnippet: "",
    }),
    product({
      boothId: "8800102",
      title: "マヌカ用ヘア",
      shop: "サンプル工房",
      thumbnailUrl: "/samples/hair.svg",
      category: "hair",
      compatibleAvatars: ["マヌカ"],
    }),
    product({
      boothId: "8800103",
      title: "汎用ペンライト",
      shop: "サンプル工房",
      thumbnailUrl: "/samples/lamp.svg",
      category: "gimmick",
      isGeneric: true,
      descriptionSnippet: "どのアバターでも使えるギミックです。",
    }),
    product({
      boothId: "8800120",
      title: "瞳のテクスチャ集",
      shop: "サンプル工房",
      thumbnailUrl: "/samples/eye.svg",
      category: "texture",
      genre: "eye_texture",
      confidence: 1,
    }),
    product({
      boothId: "8800104",
      title: "架空ちゃん対応パーカー",
      shop: "サンプル工房",
      thumbnailUrl: "/samples/hoodie.svg",
      category: "outfit",
      categoryLocked: false,
      confidence: 0.42,
      needsReview: true,
      compatibleAvatars: ["架空ちゃん"],
      unresolvedNames: ["架空ちゃん"],
      descriptionSnippet: "架空ちゃん専用と書かれていますが、対応表にありません。",
    }),
    product({
      boothId: "8800105",
      title: "説明がまだないアクセサリ",
      shop: "サンプル工房",
      category: null,
      categoryLocked: false,
      confidence: null,
      needsReview: true,
      descriptionSnippet: "",
    }),
    product({
      boothId: "8800106",
      title: "架空ちゃん / オリジナル3Dモデル",
      shop: "サンプル工房",
      category: "avatar",
      confidence: 0.7,
      needsReview: true,
    }),
    product({
      boothId: "8800201",
      title: "分類できなかった小物",
      shop: "サンプル工房",
      category: "other",
      genre: "other",
      categoryLocked: false,
      genreLocked: false,
      needsReview: false,
      descriptionSnippet: `用途の説明がありません。${"あ".repeat(450)}末尾マーカー`,
    }),
    product({
      boothId: "8800202",
      title: "手動で髪にしたリボン",
      shop: "サンプル工房",
      category: "hair",
      genre: "hair",
      categoryLocked: true,
      genreLocked: true,
      needsReview: false,
      descriptionSnippet: "小物として届きましたが、髪として使っています。",
    }),
  ],
  links: [
    { productId: "4876459", avatarId: "lime" },
    { productId: "7770415", avatarId: "plum" },
    { productId: "5058077", avatarId: "manuka" },
    { productId: "8800101", avatarId: "lime" },
    { productId: "8800101", avatarId: "shinano" },
    { productId: "8800101", avatarId: "manuka" },
    { productId: "8800111", avatarId: "lime" },
    { productId: "8800132", avatarId: "lime" },
    { productId: "8800144", avatarId: "lime" },
    { productId: "8800112", avatarId: "lime" },
    { productId: "8800102", avatarId: "manuka" },
    { productId: "8800120", avatarId: "lime" },
    { productId: "8800106", avatarId: "owned-8800106" },
  ],
  files: [
    {
      path: "C:\\Assets\\Lime\\ワンピース.unitypackage",
      filename: "ワンピース.unitypackage",
      isDir: false,
      size: 48_000_000,
      linkedProductId: "8800101",
      candidateProductId: "8800101",
      matchScore: 0.94,
    },
    {
      path: "C:\\Assets\\Manuka\\hair_candidate.unitypackage",
      filename: "hair_candidate.unitypackage",
      isDir: false,
      size: 12_000_000,
      linkedProductId: null,
      candidateProductId: "8800102",
      matchScore: 0.62,
    },
    {
      path: "C:\\Assets\\Free\\small_free.unitypackage",
      filename: "small_free.unitypackage",
      isDir: false,
      size: 2048,
      linkedProductId: "8800130",
      candidateProductId: "8800130",
      matchScore: 1,
    },
  ],
  variations: [
    { boothId: "8800101", name: "通常", owned: true },
    { boothId: "8800101", name: "特典", owned: false },
  ],
  downloads: [
    {
      boothId: "4876459",
      variation: "",
      filename: "見本の本体.unitypackage",
      sizeBytes: 120_000_000,
      state: "local",
      localPath: "C:\\Assets\\Lime\\見本の本体.unitypackage",
      remotePath: null,
    },
    {
      boothId: "4876459",
      variation: "",
      filename: "見本の未取得.unitypackage",
      sizeBytes: 80_000_000,
      state: "missing",
      localPath: null,
      remotePath: null,
    },
    {
      boothId: "8800101",
      variation: "通常",
      filename: "ワンピース.unitypackage",
      sizeBytes: 48_000_000,
      state: "local",
      localPath: "C:\\Assets\\Lime\\ワンピース.unitypackage",
      remotePath: null,
    },
    {
      boothId: "8800101",
      variation: "通常",
      filename: "bonus.zip",
      sizeBytes: 1024,
      state: "remote",
      localPath: null,
      remotePath: "\\\\nas\\vrclibman\\8800101\\bonus.zip",
    },
    {
      boothId: "8800101",
      variation: "",
      filename: "extra.unitypackage",
      sizeBytes: null,
      state: "missing",
      localPath: null,
      remotePath: null,
    },
    {
      boothId: "8800120",
      variation: "",
      filename: "eye_base.zip",
      sizeBytes: 4096,
      state: "local",
      localPath: "C:\\Assets\\Lime\\eye_base.zip",
      remotePath: null,
    },
    {
      boothId: "8800130",
      variation: "",
      filename: "small_free.unitypackage",
      sizeBytes: 2048,
      state: "local",
      localPath: "C:\\Assets\\Free\\small_free.unitypackage",
      remotePath: null,
    },
    ...["8187247", "8187248", "8187253", "8187254", "8187260"].map((id) => ({
      boothId: "8800120",
      variation: "",
      filename: id,
      sizeBytes: null,
      state: "missing" as const,
      localPath: null,
      remotePath: null,
    })),
  ],
  remoteReachable: true,
  remoteChecked: false,
};

const stressPreview =
  typeof location !== "undefined" && new URLSearchParams(location.search).has("stress");

if (typeof location !== "undefined" && new URLSearchParams(location.search).get("remote") === "down") {
  store.remoteReachable = false;
}

type PreviewRemoteProbeOutcome = "ok" | "fail" | "timeout";
let previewRemoteProbeOutcome: PreviewRemoteProbeOutcome = "ok";
if (typeof location !== "undefined") {
  const mode = new URLSearchParams(location.search).get("remoteProbe");
  if (mode === "fail" || mode === "timeout") previewRemoteProbeOutcome = mode;
}

/** テスト用。Rust の一覧と同じく、リモートを確認していない状態に戻す。 */
export function resetPreviewRemoteCheck(): void {
  store.remoteChecked = false;
}

export function previewRemoteProbeDownloads(boothId: string): DownloadView[] {
  return placedDownloads(boothId);
}

const previewImageCache = new Map<string, string>();

store.products.push(
  product({
    boothId: "8901001",
    title: "見本のワールド小物",
    shop: "見本",
    category: "world",
    genre: "furniture_props",
    descriptionSnippet: "ワールドに置く小物です。",
  }),
  product({
    boothId: "8901002",
    title: "見本の夜空スカイボックス",
    shop: "見本",
    thumbnailUrl: "/samples/sky.svg",
    category: "world",
    genre: "skybox",
    descriptionSnippet: "ワールドの空に使う見本です。",
  }),
  product({
    boothId: "8901003",
    title: "見本のジャンル未設定ワールド素材",
    shop: "見本",
    category: "world",
    genre: null,
    descriptionSnippet: "ジャンルがまだ決まっていない見本です。",
  }),
  product({
    boothId: "8901004",
    title: "未入手の無料ワールド小物",
    shop: "見本",
    category: "world",
    genre: "furniture_props",
    isFree: true,
    unpublished: true,
    descriptionSnippet: "ファイルがまだ手元にない無料の見本です。",
  }),
  product({
    boothId: "8903101",
    title: "見本のその他小物",
    shop: "見本",
    category: "other",
    genre: "other",
    categoryLocked: false,
    genreLocked: false,
    descriptionSnippet: "自動分類でその他になった見本です。",
  }),
  product({
    boothId: "8903102",
    title: "北の見本の落ちた本体",
    shop: "見本",
    category: "other",
    genre: "other",
    categoryLocked: false,
    genreLocked: false,
    compatibleAvatars: ["北の見本"],
    descriptionSnippet: "抽出では北の見本と出た見本です。",
  }),
);
for (let index = 1; index <= 12; index += 1) {
  const name = `サンプル候補${String(index).padStart(2, "0")}`;
  store.products.push(
    product({
      boothId: String(8902000 + index),
      title: `${name}の小物`,
      shop: "見本",
      category: "gimmick",
      needsReview: true,
      confidence: 0.4,
      unresolvedNames: [name],
      descriptionSnippet: "未収録の名前の見本です。",
    }),
  );
}
store.avatars.push(
  {
    id: "sample-north",
    displayName: "北の見本",
    aliases: ["North"],
    baseBody: null,
    notes: "",
    isBuiltin: false,
    owned: false,
  },
  {
    id: "sample-south",
    displayName: "南の見本",
    aliases: ["South"],
    baseBody: null,
    notes: "",
    isBuiltin: false,
    owned: false,
  },
);

if (typeof location !== "undefined") {
  const params = new URLSearchParams(location.search);
  if (params.get("browser") === "1") {
    store.settings.builtinBrowser = true;
    store.settings.routeDownloads = true;
    store.setupComplete = true;
  }
  if (params.get("empty") === "1") {
    store.products = [];
    store.downloads = [];
    store.files = [];
    store.links = [];
  }
}

const assetUpdatesCount = typeof location !== "undefined"
  ? Number(new URLSearchParams(location.search).get("assetUpdates") ?? "0")
  : 0;

const previewAccountQuery =
  typeof location !== "undefined" ? (new URLSearchParams(location.search).get("account") ?? "") : "";
let previewAccountUnknown = previewAccountQuery === "unknown";
/** 見本で、最初の1回だけ成功し、その後の確認は失敗させる。 */
let previewAccountFailAfter = previewAccountQuery === "keep" ? 1 : Number.POSITIVE_INFINITY;
let previewAccountChecks = 0;
let previewBoothLoggedIn = previewAccountQuery !== "out" && previewAccountQuery !== "unknown";
// The profile stays on the device after the built-in browser is turned off (?session=stored).
let previewSessionStored = typeof location !== "undefined" && new URLSearchParams(location.search).get("session") === "stored";
if (previewSessionStored) store.setupComplete = true;

let previewDefaultAccountId = "default";
const previewLoggedInAccounts = new Set<string>(previewBoothLoggedIn ? ["default"] : []);
const previewAccounts: BoothAccountInfo[] = [
  {
    id: "default",
    label: "",
    name: "アカウント 1",
    color: "blue",
    displayName: previewBoothLoggedIn ? "テスト利用者" : "",
    avatarUrl: "",
    isDefault: true,
    libraryWalkComplete: true,
    purchaseHistoryComplete: true,
    lastLibraryImportAt: null,
    lastPurchaseImportAt: null,
    sortOrder: 0,
  },
];
const previewAccountListeners = new Set<(state: BoothAccountsState) => void>();

function previewAccountsState(): BoothAccountsState {
  return {
    defaultAccountId: previewDefaultAccountId,
    accounts: previewAccounts.map((acc) => ({
      ...acc,
      name: acc.label.trim() || acc.displayName.trim() || (acc.id === "default" ? "アカウント 1" : `アカウント ${acc.sortOrder + 1}`),
      isDefault: acc.id === previewDefaultAccountId,
    })),
  };
}

function emitPreviewAccountsChanged() {
  const snapshot = previewAccountsState();
  for (const listener of previewAccountListeners) listener(snapshot);
}

export function listenPreviewBoothAccountsChanged(onChanged: (state: BoothAccountsState) => void): () => void {
  previewAccountListeners.add(onChanged);
  return () => previewAccountListeners.delete(onChanged);
}

if (stressPreview) {
  store.setupComplete = true;
  for (let index = store.avatars.length; index < 1000; index += 1) {
    store.avatars.push({
      id: `stress-${index}`,
      displayName: `対応表${index}`,
      aliases: index % 5 === 0 ? [`Alias${index}`] : [],
      baseBody: null,
      notes: "",
      isBuiltin: true,
      owned: false,
    });
  }
  for (let index = 0; index < 50; index += 1) {
    store.products.push(
      product({
        boothId: String(900000 + index),
        title: `計測用の商品 ${index}`,
        shop: "計測工房",
        category: "outfit",
        needsReview: true,
        unresolvedNames: [`候補${index * 2}`, `候補${index * 2 + 1}`],
        descriptionSnippet: "計測用の説明です。",
      }),
    );
  }
}

function notePreviewCall(command: string) {
  if (!stressPreview || typeof window === "undefined") return;
  const target = window as Window & { __vrclibCalls?: string[] };
  target.__vrclibCalls ??= [];
  target.__vrclibCalls.push(command);
}

function linksOf(boothId: string): string[] {
  return store.links.filter((link) => link.productId === boothId).map((link) => link.avatarId);
}

function familyOf(avatar: AvatarRecord): Set<string> {
  const ids = new Set<string>([avatar.id]);
  if (!avatar.baseBody) return ids;
  for (const other of store.avatars) {
    if (other.baseBody === avatar.baseBody) ids.add(other.id);
  }
  return ids;
}

function filesFor(boothId: string): FileBrief[] {
  return store.files
    .filter((file) => file.linkedProductId === boothId)
    .map((file) => ({
      path: file.path,
      filename: file.filename,
      isDir: file.isDir,
      size: file.size,
      matchScore: file.matchScore,
    }));
}

function placedDownloads(boothId: string): DownloadView[] {
  const configured = store.settings.remoteLibraryFolder.trim().length > 0;
  const reachable = configured && store.remoteReachable;
  const rows = store.downloads
    .filter((row) => row.boothId === boothId)
    .map((row) => {
      const state: DownloadView["state"] = row.state === "remote" && !reachable ? "missing" : row.state;
      return {
        variation: row.variation,
        filename: row.filename,
        sizeBytes: row.sizeBytes,
        state,
        localPath: row.localPath,
        remotePath: row.remotePath,
        downloadableId: row.downloadableId ?? null,
        isNew: Boolean(row.isNew),
        superseded: state === "missing" && Boolean(row.superseded),
      };
    });
  rows.sort((left, right) => {
    if (Boolean(left.superseded) !== Boolean(right.superseded)) {
      return left.superseded ? 1 : -1;
    }
    if (Boolean(left.isNew) !== Boolean(right.isNew)) {
      return left.isNew ? -1 : 1;
    }
    const lId = left.downloadableId && /^\d+$/.test(left.downloadableId) ? Number(left.downloadableId) : null;
    const rId = right.downloadableId && /^\d+$/.test(right.downloadableId) ? Number(right.downloadableId) : null;
    if (lId !== null && rId !== null && lId !== rId) return rId - lId;
    if (lId !== null && rId === null) return -1;
    if (lId === null && rId !== null) return 1;
    return left.filename.localeCompare(right.filename);
  });
  return rows;
}

function hasLocalCopy(boothId: string): boolean {
  const downloads = placedDownloads(boothId);
  const names = new Set(downloads.map((file) => file.filename));
  const extra = filesFor(boothId).filter((file) => !names.has(file.filename)).length;
  const presence = filePresence(downloads, extra);
  return presence === "local" || presence === "partial";
}

function browseGenre(item: Product, known: readonly string[]): string {
  const pinned = Boolean(item.categoryLocked && item.genreLocked);
  if (item.isFree && !pinned && !hasLocalCopy(item.boothId)) return GENRE_FREE;
  return item.genre && known.includes(item.genre) ? item.genre : GENRE_UNSET;
}

const manualEditions = new Map<string, import("../types").PurchasedEditions>();
function previewEdition(item: Product): import("../types").PurchasedEditions {
 const manual = manualEditions.get(item.boothId);
 if (manual && manual.mode !== "auto") return manual.mode === "all" ? { mode: "all", avatarIds: linksOf(item.boothId) } : manual;
 const ids = new Set<string>();
 for (const v of store.variations.filter(v => v.boothId === item.boothId && v.owned)) {
  const hits = store.avatars.filter(a => [a.displayName, ...a.aliases].some(n => n.toLowerCase() === v.name.toLowerCase()));
  if (hits.length === 1) ids.add(hits[0].id);
 }
 if (ids.size) return { mode: "specific", avatarIds: [...ids] };
 // Rust の single_compatible_edition: 対応先が 1 体だけなら、その版とみなす。
 const links = linksOf(item.boothId);
 if (links.length === 1 && item.unresolvedNames.length === 0) return { mode: "specific", avatarIds: links };
 return { mode: "unknown", avatarIds: [] };
}

function productImages(item: Product) {
  const hidden = item.isAdult && !store.settings.showAdultImages;
  return {
    thumbnailUrl: hidden ? null : item.thumbnailUrl,
    thumbnailPath: hidden ? null : item.thumbnailPath,
  };
}

function itemView(item: Product, viaBaseBody: boolean): ItemView {
  const downloads = placedDownloads(item.boothId);
  const names = new Set(downloads.map((file) => file.filename));
  const files = filesFor(item.boothId).filter((file) => !names.has(file.filename));
  const remoteConfigured = store.settings.remoteLibraryFolder.trim().length > 0;
  const remoteChecked = !remoteConfigured || store.remoteChecked;
  const purchasedEditions = previewEdition(item);
  const avatarMap = new Map(activeAvatars().map((avatar) => [avatar.id, avatar]));
  const compatibleAvatars = [...new Set(linksOf(item.boothId))]
    .map((id) => avatarMap.get(id))
    .filter((avatar): avatar is AvatarRecord => avatar != null)
    .sort((left, right) => Number(right.owned) - Number(left.owned) || left.displayName.localeCompare(right.displayName, "ja"))
    .map((avatar) => ({ id: avatar.id, displayName: avatar.displayName }));
  return {
    purchasedEditions,
    // Rust の view::edition_unset と同じ条件。
    editionUnset: item.category !== "avatar" && linksOf(item.boothId).length > 0 && purchasedEditions.mode === "unknown",
    compatibleAvatars,
    boothId: item.boothId,
    title: item.title,
    shop: item.shop,
    url: item.url,
    descriptionSnippet: item.descriptionSnippet.slice(0, 500),
    ...productImages(item),
    category: item.category,
    genre: item.genre ?? null,
    classificationPinned: Boolean(item.categoryLocked && item.genreLocked),
    isGeneric: item.isGeneric,
    confidence: item.confidence,
    viaBaseBody,
    localFiles: files.slice(0, 8),
    localFileCount: files.length,
    variations: store.variations
      .filter((row) => row.boothId === item.boothId)
      .map((row) => ({ name: row.name, owned: row.owned })),
    downloads,
    isFree: item.isFree,
    isAdult: item.isAdult,
    unpublished: item.unpublished,
    purchased: previewPurchasedIds().has(item.boothId),
    purchaseUnverified: previewUnverifiedPurchaseIds().has(item.boothId),
    remoteConfigured,
    remoteChecked,
    remoteReachable: remoteConfigured && store.remoteChecked && store.remoteReachable,
  };
}

function classify(avatar: AvatarRecord): {
  owned: ItemView[];
  sections: Section[];
  generic: ItemView[];
  unset: ItemView[];
  thumbnailPath: string | null;
  thumbnailUrl: string | null;
} {
  const family = familyOf(avatar);
  const specific: { key: string; item: ItemView }[] = [];
  const generic: ItemView[] = [];
  const unset: ItemView[] = [];
  const owned: ItemView[] = [];
  for (const item of activeProducts()) {
    if (item.category === "world") continue;
    const linked = new Set(linksOf(item.boothId));
    const edition = previewEdition(item);
    const inFamily = edition.avatarIds.some((id) => linked.has(id) && family.has(id));
    let directlyLinked = linked.has(avatar.id);
    if (item.category === "avatar") {
      if (directlyLinked) owned.push(itemView(item, false));
      continue;
    }
    if (edition.mode === "unknown" && directlyLinked) { unset.push(itemView(item, false)); continue; }
    directlyLinked = linked.has(avatar.id) && edition.avatarIds.includes(avatar.id);
    if (directlyLinked || (!linked.has(avatar.id) && inFamily && item.category !== "hair")) {
      specific.push({
        key: item.category ?? "uncategorized",
        item: itemView(item, !directlyLinked),
      });
    } else if (item.isGeneric && linked.size === 0) {
      generic.push(itemView(item, false));
    }
  }
  const sections: Section[] = [];
  for (const key of ["outfit", "hair", "accessory", "texture", "gimmick", "other", "uncategorized"]) {
    const items = specific.filter((row) => row.key === key).map((row) => row.item);
    if (items.length > 0) sections.push({ category: key, items });
  }
  return {
    owned,
    sections,
    generic,
    unset,
    thumbnailPath: owned.find((body) => body.thumbnailPath)?.thumbnailPath ?? null,
    thumbnailUrl: owned.find((body) => body.thumbnailUrl)?.thumbnailUrl ?? null,
  };
}

function sectionCount(sections: Section[], key: string): number {
  return sections.find((section) => section.category === key)?.items.length ?? 0;
}

function cards(): AvatarCard[] {
  return activeAvatars()
    .filter((avatar) => avatar.owned || referencedOnly(avatar.id))
    .map((avatar) => {
      const view = classify(avatar);
      const body = store.baseBodies.find((item) => item.id === avatar.baseBody);
      return {
        id: avatar.id,
        displayName: avatar.displayName,
        baseBody: avatar.baseBody,
        baseBodyName: body?.displayName ?? null,
        aliases: avatar.aliases,
        isBuiltin: avatar.isBuiltin,
        isPlaceholder: avatar.id.startsWith("owned-"),
        owned: avatar.owned,
        thumbnailPath: view.thumbnailPath,
        thumbnailUrl: view.thumbnailUrl,
        outfitCount: sectionCount(view.sections, "outfit"),
        hairCount: sectionCount(view.sections, "hair"),
        gimmickCount: sectionCount(view.sections, "gimmick"),
        genericCount: view.generic.length,
      };
    });
}

function referencedOnly(avatarId: string): boolean {
  return store.links.some((link) => {
    if (link.avatarId !== avatarId) return false;
    const product = activeProducts().find((item) => item.boothId === link.productId);
    return product != null && product.category !== "avatar" && product.category !== "world";
  });
}

function detail(id: string): AvatarDetail {
  const avatar = activeAvatars().find((item) => item.id === id);
  if (!avatar) throw new Error("アバターが見つかりません");
  const view = classify(avatar);
  const family = familyOf(avatar);
  const unsupportedOutfits = activeProducts()
    .filter((item) => {
      if (item.category !== "outfit") return false;
      const linked = linksOf(item.boothId);
      return (
        !linked.some((id) => family.has(id)) &&
        !(item.isGeneric && linked.length === 0)
      );
    })
    .map((item) => itemView(item, false))
    .sort((a, b) => {
      if (a.title !== b.title) return a.title < b.title ? -1 : 1;
      return a.boothId < b.boothId ? -1 : a.boothId > b.boothId ? 1 : 0;
    });
  const body = store.baseBodies.find((item) => item.id === avatar.baseBody);
  const siblings = activeAvatars()
    .filter(
      (other) =>
        other.id !== avatar.id &&
        other.owned &&
        Boolean(avatar.baseBody) &&
        other.baseBody === avatar.baseBody,
    )
    .map((other) => ({ id: other.id, displayName: other.displayName }));
  return {
    id: avatar.id,
    displayName: avatar.displayName,
    baseBody: avatar.baseBody,
    baseBodyName: body?.displayName ?? null,
    baseBodyNote: body?.note ?? null,
    aliases: avatar.aliases,
    isBuiltin: avatar.isBuiltin,
    isPlaceholder: avatar.id.startsWith("owned-"),
    owned: avatar.owned,
    thumbnailPath: view.thumbnailPath,
    thumbnailUrl: view.thumbnailUrl,
    heroImagePath: null,
    heroImageVersion: null,
    siblings,
    ownedProducts: view.owned,
    sections: view.sections,
    genericItems: view.generic,
    unsupportedOutfits,
    unsetEditionItems: view.unset,
  };
}

function productForEdit(boothId: string): ProductEditView {
  const item = activeProducts().find((product) => product.boothId === boothId);
  if (!item) throw new Error("商品が見つかりません");
  return {
    purchasedEditions: manualEditions.get(boothId) ?? { mode: "auto", avatarIds: [] },
    boothId: item.boothId,
    title: item.title,
    shop: item.shop,
    url: item.url,
    ...productImages(item),
    category: item.category,
    genre: item.genre ?? null,
    genreLocked: Boolean(item.genreLocked),
    isGeneric: item.isGeneric,
    linkedAvatarIds: linksOf(item.boothId),
  };
}

/** Rust の `purchases::library_link` と同じ規則。除外中・分類未定・ライブラリに無い商品は null。 */
function productLibraryLink(boothId: string): PurchaseLibraryLink | null {
  const item = activeProducts().find((product) => product.boothId === boothId);
  if (!item?.category) return null;
  if (item.category === "avatar") {
    const links = linksOf(item.boothId);
    return links.length === 1 ? { kind: "avatar", avatarId: links[0] } : null;
  }
  return { kind: item.category === "world" ? "world" : "asset", avatarId: null };
}

function unlinkedFiles(offset: number, limit: number): UnlinkedFilesPage {
  const unlinked = store.files.filter((file) => file.linkedProductId == null && !excludedProducts.has(file.candidateProductId ?? ""));
  const files: UnlinkedFile[] = unlinked.map((file) => ({
    path: file.path,
    filename: file.filename,
    isDir: file.isDir,
    size: file.size,
    matchScore: file.matchScore,
    candidateProductId: file.candidateProductId,
    candidateTitle: activeProducts().find((item) => item.boothId === file.candidateProductId)?.title ?? null,
  }));
  return { total: files.length, files: files.slice(offset, offset + limit) };
}

/** 見本の分類記録。Rust の記録と安全条件を画面用に写したもので、見本の操作は記録しない。 */
interface PreviewLogEntry {
  id: number;
  runId: number;
  boothId: string;
  beforeCategory: Category | null;
  afterCategory: Category | null;
  beforeLinks: string[];
  afterLinks: string[];
  confidence: number | null;
  unresolvedNames: string[];
  undone: boolean;
}

const previewLogRuns: Omit<ClassificationRunView, "changedCount">[] = [
  { id: 1, startedAt: "2026-11-01T10:15:00+09:00", kind: "import", classifier: "catalog", note: null },
  { id: 2, startedAt: "2026-11-02T21:40:00+09:00", kind: "reclassify", classifier: "rules", note: "unclassified" },
  // 規則だけの分類になる前の記録も、当時のモデル名のまま読める。
  { id: 3, startedAt: "2026-11-03T09:05:00+09:00", kind: "reclassify", classifier: "ollama", note: "stale" },
];

const previewLogEntries: PreviewLogEntry[] = [
  { id: 1, runId: 1, boothId: "8800101", beforeCategory: null, afterCategory: "outfit", beforeLinks: [], afterLinks: ["lime", "shinano", "manuka"], confidence: 0.9, unresolvedNames: [], undone: false },
  { id: 2, runId: 2, boothId: "8800104", beforeCategory: null, afterCategory: "outfit", beforeLinks: [], afterLinks: [], confidence: 0.42, unresolvedNames: ["架空ちゃん"], undone: false },
  { id: 3, runId: 2, boothId: "8800201", beforeCategory: null, afterCategory: "other", beforeLinks: [], afterLinks: [], confidence: 0.5, unresolvedNames: ["未収録の見本"], undone: false },
  // 後の実行で変わった商品。安全条件で戻せない。
  { id: 4, runId: 3, boothId: "8800111", beforeCategory: "accessory", afterCategory: "hair", beforeLinks: [], afterLinks: [], confidence: 0.8, unresolvedNames: [], undone: false },
];

function logLinks(ids: string[]): ClassificationLink[] {
  return ids.map((id) => ({ id, name: store.avatars.find((avatar) => avatar.id === id)?.displayName ?? id }));
}

function logBlocker(entry: PreviewLogEntry, kind: string): string | null {
  if (entry.undone) return "すでに元に戻しています";
  if (kind === "undo") return "取り消しの記録は元に戻せません";
  const item = store.products.find((product) => product.boothId === entry.boothId);
  if (!item) return "商品が見つかりません";
  if (excludedProducts.has(item.boothId)) return "この商品は除外されています";
  if (item.linksLocked) return "対応アバターが手動で固定されているため戻せません";
  const current = [...linksOf(item.boothId)].sort();
  const after = [...entry.afterLinks].sort();
  if (item.category !== entry.afterCategory || current.join() !== after.join()) {
    return "この記録のあとに分類が変わったため戻せません";
  }
  if (item.categoryLocked && item.category !== entry.beforeCategory) return "カテゴリが手動で固定されているため戻せません";
  return null;
}

function logEntryView(entry: PreviewLogEntry): ClassificationEntry {
  const run = previewLogRuns.find((item) => item.id === entry.runId);
  if (!run) throw new Error("記録が見つかりません");
  return {
    id: entry.id,
    runId: entry.runId,
    startedAt: run.startedAt,
    kind: run.kind,
    classifier: run.classifier,
    boothId: entry.boothId,
    title: store.products.find((product) => product.boothId === entry.boothId)?.title ?? null,
    beforeCategory: entry.beforeCategory,
    afterCategory: entry.afterCategory,
    beforeLinks: logLinks(entry.beforeLinks),
    afterLinks: logLinks(entry.afterLinks),
    confidence: entry.confidence,
    unresolvedNames: entry.unresolvedNames,
    undone: entry.undone,
    undoBlocked: logBlocker(entry, run.kind),
  };
}

function logRunPage(offset: number, limit: number): ClassificationRunPage {
  const runs = previewLogRuns
    .map((run) => ({ ...run, changedCount: previewLogEntries.filter((entry) => entry.runId === run.id).length }))
    .filter((run) => run.changedCount > 0)
    .sort((left, right) => right.id - left.id);
  return { total: runs.length, runs: runs.slice(offset, offset + limit) };
}

function logSearch(query: string): ClassificationEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  return previewLogEntries
    .map(logEntryView)
    .filter((entry) => entry.boothId === needle || (entry.title ?? "").toLowerCase().includes(needle))
    .sort((left, right) => right.id - left.id);
}

function logUnresolved(): UnresolvedNameCount[] {
  const products = new Map<string, Set<string>>();
  for (const entry of previewLogEntries) {
    const run = previewLogRuns.find((item) => item.id === entry.runId);
    if (entry.undone || run?.kind === "undo" || excludedProducts.has(entry.boothId)) continue;
    for (const name of entry.unresolvedNames) {
      if (store.avatars.some((avatar) => avatar.displayName === name || avatar.aliases.includes(name))) continue;
      products.set(name, (products.get(name) ?? new Set()).add(entry.boothId));
    }
  }
  return [...products.entries()]
    .map(([name, ids]) => ({ name, productCount: ids.size }))
    .sort((left, right) => right.productCount - left.productCount || left.name.localeCompare(right.name, "ja"));
}

function logUndo(entryId: number) {
  const entry = previewLogEntries.find((item) => item.id === entryId);
  if (!entry) throw new Error("記録が見つかりません");
  const run = previewLogRuns.find((item) => item.id === entry.runId);
  const blocked = logBlocker(entry, run?.kind ?? "");
  if (blocked) throw new Error(blocked);
  const item = store.products.find((product) => product.boothId === entry.boothId);
  if (!item) throw new Error("商品が見つかりません");
  item.category = entry.beforeCategory;
  item.unresolvedNames = [];
  store.links = store.links.filter((link) => link.productId !== item.boothId);
  for (const avatarId of entry.beforeLinks) store.links.push({ productId: item.boothId, avatarId });
  entry.undone = true;
  const runId = Math.max(...previewLogRuns.map((candidate) => candidate.id)) + 1;
  previewLogRuns.push({ id: runId, startedAt: new Date().toISOString(), kind: "undo", classifier: "", note: null });
  previewLogEntries.push({
    id: Math.max(...previewLogEntries.map((candidate) => candidate.id)) + 1,
    runId,
    boothId: entry.boothId,
    beforeCategory: entry.afterCategory,
    afterCategory: entry.beforeCategory,
    beforeLinks: entry.afterLinks,
    afterLinks: entry.beforeLinks,
    confidence: null,
    unresolvedNames: [],
    undone: false,
  });
}

function stats(): LibraryStats {
  return {
    products: activeProducts().length,
    ownedAvatars: activeAvatars().filter((avatar) => avatar.owned).length,
    unextracted: activeProducts().filter((item) => item.category == null).length,
    unlinkedFiles: unlinkedFiles(0, 0).total,
    registeredFiles:
      store.downloads.filter((row) => row.state === "local" && row.localPath).length +
      store.files.filter((file) => !file.isDir && file.linkedProductId).length,
  };
}

function needsReview(item: Product, linkCount: number): boolean {
  if (item.userConfirmed) return false;
  if (item.category == null) return true;
  const unresolved = item.unresolvedNames.filter((name) => !isIgnorableName(name));
  if (unresolved.length > 0) return true;
  const placeholder = linksOf(item.boothId).some((id) => id.startsWith("owned-"));
  if (placeholder) return true;
  if (item.category === "world" || item.category === "gimmick" || item.category === "other") return false;
  if (item.category === "avatar") return linkCount === 0;
  return !item.isGeneric && linkCount === 0;
}

function isIgnorableName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    name.endsWith("様") ||
    lower.includes("modular avatar") ||
    lower.includes("qvpen") ||
    lower.includes("liltoon") ||
    lower === "avatar" ||
    name.includes("セール") ||
    name.includes("アバター対応")
  );
}

function updateProduct(update: ProductUpdate) {
  if (update.purchasedEditions) manualEditions.set(update.boothId, update.purchasedEditions);
  const item = store.products.find((product) => product.boothId === update.boothId);
  if (!item) throw new Error("商品が見つかりません");
  if (update.resetGenre && update.genre) throw new Error("ジャンルの固定と「自動」は同時に指定できません");
  if (update.category) {
    item.category = update.category as Category;
    item.categoryLocked = true;
  }
  if (update.genre) { item.genre = update.genre; item.genreLocked = true; }
  else if (update.resetGenre) {
    // 見本の簡易版。Rust はカテゴリ・タグ・文面の規則で選び直す。
    item.genre = item.category ? PREVIEW_AUTO_GENRE[item.category] ?? "other" : null;
    item.genreLocked = false;
  }
  if (typeof update.isGeneric === "boolean") item.isGeneric = update.isGeneric;
  if (update.avatarIds) {
    for (const id of update.avatarIds) {
      if (!store.avatars.some((avatar) => avatar.id === id)) {
        throw new Error(`アバター ${id} が対応表にありません`);
      }
    }
    item.linksLocked = true;
    store.links = store.links.filter((link) => link.productId !== item.boothId);
    for (const id of update.avatarIds) store.links.push({ productId: item.boothId, avatarId: id });
  }
  item.needsReview = needsReview(item, linksOf(item.boothId).length);
  item.updatedAt = new Date().toISOString();
}

const PREVIEW_AUTO_GENRE: Record<string, string> = {
  avatar: "other", outfit: "outfit", hair: "hair", accessory: "accessory", texture: "makeup_skin", gimmick: "gimmick", world: "world", other: "other",
};

/** 見本の全文検索。Rust の search.rs と同じく、題・ショップ・説明の全文・ジャンル名・ID を AND で見る。 */
function previewSearchProductIds(query: string): string[] {
  const tokens = query.toLocaleLowerCase("ja").split(/\s+/).filter((token) => token.length > 0);
  if (tokens.length === 0) return [];
  return activeProducts()
    .filter((item) => {
      const haystack = [item.title, item.shop, item.descriptionSnippet, item.genre ? GENRE_LABEL[item.genre] ?? "" : "", item.boothId].join("\n").toLocaleLowerCase("ja");
      return tokens.every((token) => haystack.includes(token));
    })
    .map((item) => item.boothId);
}

const GENRE_CATEGORY: Record<string, Category> = {
  outfit: "outfit",
  shoes_socks: "outfit",
  hair: "hair",
  accessory: "accessory",
  head_ears_tail: "accessory",
  makeup_skin: "texture",
  eye_texture: "texture",
  expression_animation: "gimmick",
  pose: "gimmick",
  gimmick: "gimmick",
  particle_effect: "gimmick",
  shader: "other",
  tool_editor: "other",
  other: "other",
  world: "world",
  furniture_props: "world",
  world_gimmick: "world",
  texture_material: "world",
  skybox: "world",
  lighting_postprocess: "world",
  world_shader: "world",
  building_terrain: "world",
  audio_bgm: "world",
  tool_other: "world",
};

const DESCRIPTION_HEAD_CHARS = 400;
const CLASSIFICATION_FEEDBACK_PURPOSE =
  "分類ルールの改善に渡すデータです。説明は先頭だけです。corrections は手動で移した履歴と、自動分類へ戻した操作、その取り消しです。過去の移動は復元していません。manualClassifications はいま手動で固定している分類です。トークンやファイルの場所は含みません。";

interface FeedbackPlacement {
  category: string | null;
  genre: string | null;
}

interface FeedbackMove {
  boothId: string;
  at: string;
  action: "move" | "unpin" | "restore";
  from: FeedbackPlacement;
  to: FeedbackPlacement | null;
}

const classificationMoves: FeedbackMove[] = [
  {
    boothId: "8800202",
    at: "2026-10-27T00:00:00Z",
    action: "move",
    from: { category: "other", genre: "other" },
    to: { category: "hair", genre: "hair" },
  },
];

function descriptionHead(text: string): string {
  return Array.from(text).slice(0, DESCRIPTION_HEAD_CHARS).join("");
}

function feedbackStatus(item: Product): string {
  if (item.category == null) return "unclassified";
  if (item.categoryLocked && item.genreLocked) return "manual";
  if (item.needsReview) return "needs_review";
  return "classified";
}

function feedbackPlacement(item: Product): FeedbackPlacement {
  return { category: item.category, genre: item.genre ?? null };
}

function feedbackProduct(item: Product) {
  return {
    boothId: item.boothId,
    title: item.title,
    shop: item.shop,
    descriptionHead: descriptionHead(item.descriptionSnippet),
    category: item.category,
    genre: item.genre ?? null,
    classificationStatus: feedbackStatus(item),
  };
}

function pushClassificationMove(
  action: FeedbackMove["action"],
  boothId: string,
  from: FeedbackPlacement,
  to: FeedbackPlacement | null,
) {
  classificationMoves.push({ boothId, at: new Date().toISOString(), action, from, to });
}

function classificationFeedback(scope: string): string {
  if (scope !== "other" && scope !== "unclassified" && scope !== "both") {
    throw new Error("対象が不正です");
  }
  const matches = (item: Product) => {
    const unclassified = item.category == null;
    const other = item.category === "other";
    if (scope === "other") return other;
    if (scope === "unclassified") return unclassified;
    return other || unclassified;
  };
  const byId = (left: Product, right: Product) => (left.boothId < right.boothId ? -1 : left.boothId > right.boothId ? 1 : 0);
  const products = activeProducts().filter(matches).sort(byId).map(feedbackProduct);
  const manualClassifications = activeProducts()
    .filter((item) => item.categoryLocked && item.genreLocked)
    .sort(byId)
    .map(feedbackProduct);
  return `${JSON.stringify({
    format: "vrclibman.classification-feedback",
    version: 1,
    scope,
    descriptionHeadChars: DESCRIPTION_HEAD_CHARS,
    purpose: CLASSIFICATION_FEEDBACK_PURPOSE,
    products,
    corrections: classificationMoves
      .filter((row) => !excludedProducts.has(row.boothId))
      .map((row) => ({ ...row, from: { ...row.from }, to: row.to ? { ...row.to } : null })),
    manualClassifications,
  }, null, 2)}\n`;
}

function previewSnapshot(item: Product): ClassificationSnapshot {
  return {
    boothId: item.boothId,
    category: item.category,
    genre: item.genre ?? null,
    categoryLocked: item.categoryLocked,
    genreLocked: Boolean(item.genreLocked),
    userConfirmed: item.userConfirmed,
    needsReview: item.needsReview,
  };
}

function movePreviewGenre(boothId: string, kind: string, genre: string): ClassificationSnapshot {
  if (kind !== "asset" && kind !== "world") throw new Error("ジャンルの種類が不正です");
  if (!genresForKind(kind).includes(genre)) throw new Error("ジャンルが不正です");
  const category = GENRE_CATEGORY[genre];
  if (!category || (category === "world") !== (kind === "world")) throw new Error("ジャンルが不正です");
  const item = store.products.find((product) => product.boothId === boothId);
  if (!item) throw new Error("商品が見つかりません");
  if (excludedProducts.has(boothId)) throw new Error("この商品は除外されています");
  const snapshot = previewSnapshot(item);
  const from = feedbackPlacement(item);
  const already = item.category === category && item.genre === genre && item.categoryLocked && Boolean(item.genreLocked);
  if (!already) {
    updateProduct({ boothId, category, genre });
    pushClassificationMove("move", boothId, from, { category, genre });
  }
  return snapshot;
}

function restorePreviewClassification(raw: unknown) {
  const snapshot = raw as ClassificationSnapshot;
  const item = store.products.find((product) => product.boothId === snapshot?.boothId);
  if (!item) throw new Error("商品が見つかりません");
  const from = feedbackPlacement(item);
  const categoryLockedBefore = item.categoryLocked;
  const genreLockedBefore = Boolean(item.genreLocked);
  item.category = snapshot.category as Category | null;
  item.genre = snapshot.genre;
  item.categoryLocked = snapshot.categoryLocked;
  item.genreLocked = snapshot.genreLocked;
  item.userConfirmed = snapshot.userConfirmed;
  item.needsReview = snapshot.needsReview;
  const to = feedbackPlacement(item);
  if (
    snapshot.links == null &&
    (from.category !== to.category ||
      from.genre !== to.genre ||
      categoryLockedBefore !== item.categoryLocked ||
      genreLockedBefore !== Boolean(item.genreLocked))
  ) {
    pushClassificationMove("restore", item.boothId, from, to);
  }
  if (typeof snapshot.linksLocked === "boolean") item.linksLocked = snapshot.linksLocked;
  if (Array.isArray(snapshot.compatibleAvatars)) item.compatibleAvatars = [...snapshot.compatibleAvatars];
  if (Array.isArray(snapshot.unresolvedNames)) item.unresolvedNames = [...snapshot.unresolvedNames];
  if (typeof snapshot.isGeneric === "boolean") item.isGeneric = snapshot.isGeneric;
  if (Array.isArray(snapshot.links)) {
    store.links = store.links.filter((link) => link.productId !== item.boothId);
    for (const link of snapshot.links) {
      store.links.push({ productId: item.boothId, avatarId: link.avatarId, source: link.source });
    }
  }
  for (const avatar of snapshot.ownedAvatars ?? []) applyOwnedRestore(item.boothId, avatar);
}

function previewLinks(boothId: string): SnapshotLink[] {
  return store.links
    .filter((link) => link.productId === boothId)
    .map((link) => ({ avatarId: link.avatarId, source: link.source ?? "extracted" }));
}

function categoryFromGenre(genre: string | null | undefined): Category | null {
  if (!genre) return null;
  return GENRE_CATEGORY[genre] ?? null;
}

function otherAvatarBodies(avatarId: string, exceptBoothId: string): boolean {
  return store.products.some(
    (product) =>
      product.boothId !== exceptBoothId &&
      product.category === "avatar" &&
      store.links.some((link) => link.productId === product.boothId && link.avatarId === avatarId),
  );
}

function applyOwnedRestore(boothId: string, avatar: OwnedAvatarRestore) {
  let row = store.avatars.find((item) => item.id === avatar.id);
  if (avatar.owned) {
    if (!row) {
      if (!avatar.id.startsWith("owned-")) throw new Error(`アバター ${avatar.id} が対応表にありません`);
      row = {
        id: avatar.id,
        displayName: avatar.displayName,
        aliases: [...avatar.aliases],
        baseBody: null,
        notes: "",
        isBuiltin: false,
        owned: true,
      };
      store.avatars.push(row);
    }
    row.owned = true;
    return;
  }
  if (otherAvatarBodies(avatar.id, boothId)) return;
  if (row) row.owned = false;
  const linked = store.links.some((link) => link.avatarId === avatar.id);
  if (avatar.removeIfUnused && avatar.id.startsWith("owned-") && !linked && row && !row.isBuiltin) {
    store.avatars = store.avatars.filter((item) => item.id !== avatar.id);
  }
}

function unpinPreviewClassification(boothId: string): ClassificationSnapshot {
  const item = store.products.find((product) => product.boothId === boothId);
  if (!item) throw new Error("商品が見つかりません");
  if (!(item.categoryLocked && item.genreLocked)) throw new Error("この商品は手動で固定されていません");
  const snapshot = previewSnapshot(item);
  const from = feedbackPlacement(item);
  const body = store.links.find(
    (link) => link.productId === boothId && (link.source === "owned" || link.source === "catalog"),
  );
  if (item.category === "avatar" && item.linksLocked && body) {
    const avatar = store.avatars.find((row) => row.id === body.avatarId);
    snapshot.linksLocked = true;
    snapshot.links = previewLinks(boothId);
    snapshot.compatibleAvatars = [...item.compatibleAvatars];
    snapshot.unresolvedNames = [...item.unresolvedNames];
    snapshot.isGeneric = item.isGeneric;
    if (avatar) {
      snapshot.ownedAvatars = [{
        id: avatar.id,
        displayName: avatar.displayName,
        aliases: [...avatar.aliases],
        owned: true,
        removeIfUnused: false,
      }];
    }
    item.category = categoryFromGenre(item.genre);
    item.categoryLocked = false;
    item.genreLocked = false;
    item.linksLocked = false;
    store.links = store.links.filter((link) => link.productId !== boothId);
    if (avatar && !otherAvatarBodies(avatar.id, boothId)) avatar.owned = false;
    return snapshot;
  }
  item.categoryLocked = false;
  item.genreLocked = false;
  pushClassificationMove("unpin", boothId, from, null);
  return snapshot;
}

function previewBoothCategory(row: Record<string, unknown>): { id: number | null; name: string; parent: string } | null {
  const category = row.category ?? row.boothCategory;
  if (!category || typeof category !== "object" || Array.isArray(category)) return null;
  const object = category as Record<string, unknown>;
  const rawId = object.id;
  const id = typeof rawId === "number" && Number.isInteger(rawId) && rawId > 0 ? rawId : null;
  const name = textOf(object.name).slice(0, 80);
  const parentValue = object.parent;
  const parent = typeof parentValue === "string"
    ? parentValue.trim().slice(0, 80)
    : parentValue && typeof parentValue === "object"
      ? textOf((parentValue as Record<string, unknown>).name).slice(0, 80)
      : "";
  if (id == null && !name && !parent) return null;
  return { id, name, parent };
}

function previewBoothTags(row: Record<string, unknown>): string[] | null {
  const value = row.tags ?? row.boothTags;
  if (!Array.isArray(value)) return null;
  const tags: string[] = [];
  for (const item of value) {
    const name = (typeof item === "string"
      ? item
      : item && typeof item === "object"
        ? textOf((item as Record<string, unknown>).name)
        : "").trim().slice(0, 40);
    if (!name || tags.includes(name)) continue;
    tags.push(name);
    if (tags.length === 40) break;
  }
  return tags;
}

function applyPreviewBooth(target: Product, category: { id: number | null; name: string; parent: string } | null, tags: string[] | null): boolean {
  let changed = false;
  if (category && (
    target.boothCategoryId !== category.id
    || target.boothCategoryName !== category.name
    || target.boothCategoryParent !== category.parent
  )) {
    target.boothCategoryId = category.id;
    target.boothCategoryName = category.name;
    target.boothCategoryParent = category.parent;
    changed = true;
  }
  if (tags && (target.boothTags ?? []).join("\0") !== tags.join("\0")) {
    target.boothTags = tags;
    changed = true;
  }
  return changed;
}

function avatarByLabel(label: string): AvatarRecord | "ambiguous" | null {
  const key = label.trim().toLocaleLowerCase("ja");
  if (!key) return null;
  const hits = store.avatars.filter(
    (avatar) =>
      avatar.displayName.toLocaleLowerCase("ja") === key ||
      avatar.aliases.some((alias) => alias.toLocaleLowerCase("ja") === key),
  );
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) return "ambiguous";
  return null;
}

function registerPreviewOwnedBody(boothId: string, name: string | null): RegisterOwnedBodyResult {
  const item = store.products.find((product) => product.boothId === boothId);
  if (!item) throw new Error("商品が見つかりません");
  if (excludedProducts.has(boothId)) throw new Error("この商品は除外されています");
  if (item.category === "avatar") throw new Error("この商品はすでにアバター本体です");
  const target = previewOwnedTarget(item, name);
  if ("needsName" in target) {
    return { kind: "needsName", suggestedName: target.suggestedName, candidates: target.candidates };
  }
  const previousOwned = store.avatars.find((avatar) => avatar.id === target.avatarId);
  const snapshot: ClassificationSnapshot = {
    ...previewSnapshot(item),
    linksLocked: item.linksLocked,
    links: previewLinks(boothId),
    compatibleAvatars: [...item.compatibleAvatars],
    unresolvedNames: [...item.unresolvedNames],
    isGeneric: item.isGeneric,
    ownedAvatars:
      previousOwned?.owned
        ? []
        : [{
            id: target.avatarId,
            displayName: target.displayName,
            aliases: previousOwned ? [...previousOwned.aliases] : [],
            owned: false,
            removeIfUnused: !previousOwned,
          }],
  };
  if (!previousOwned) {
    store.avatars.push({
      id: target.avatarId,
      displayName: target.displayName,
      aliases: [],
      baseBody: null,
      notes: "",
      isBuiltin: false,
      owned: true,
    });
  } else {
    previousOwned.owned = true;
    if (target.avatarId.startsWith("owned-") && !previousOwned.isBuiltin) {
      previousOwned.displayName = target.displayName;
    }
  }
  item.category = "avatar";
  item.categoryLocked = true;
  item.genreLocked = true;
  item.linksLocked = true;
  item.userConfirmed = true;
  item.needsReview = false;
  item.isGeneric = false;
  item.compatibleAvatars = [target.displayName];
  store.links = store.links.filter((link) => link.productId !== boothId);
  store.links.push({ productId: boothId, avatarId: target.avatarId, source: "owned" });
  return { kind: "registered", snapshot, avatarId: target.avatarId, displayName: target.displayName };
}

function previewOwnedTarget(
  item: Product,
  name: string | null,
): { avatarId: string; displayName: string } | { needsName: true; suggestedName: string; candidates: string[] } {
  const supplied = name?.trim() ?? "";
  if (name != null && !supplied) throw new Error("アバター名を入力してください");
  if (supplied) {
    const hit = avatarByLabel(supplied);
    if (hit === "ambiguous") throw new Error("同じ名前のアバターが複数あります");
    if (hit) return { avatarId: hit.id, displayName: hit.displayName };
    return { avatarId: `owned-${item.boothId}`, displayName: supplied };
  }
  const labels = item.compatibleAvatars.map((label) => label.trim()).filter(Boolean);
  const extracted = labels.length > 0 ? labels : item.unresolvedNames.map((label) => label.trim()).filter(Boolean);
  if (extracted.length === 0) return { needsName: true, suggestedName: "", candidates: [] };
  const resolved: AvatarRecord[] = [];
  const unresolved: string[] = [];
  for (const label of extracted) {
    const hit = avatarByLabel(label);
    if (hit && hit !== "ambiguous") {
      if (!resolved.some((avatar) => avatar.id === hit.id)) resolved.push(hit);
    } else {
      unresolved.push(label);
    }
  }
  if (resolved.length === 1 && unresolved.length === 0) {
    return { avatarId: resolved[0].id, displayName: resolved[0].displayName };
  }
  if (resolved.length === 0 && unresolved.length === 1) {
    return { avatarId: `owned-${item.boothId}`, displayName: unresolved[0] };
  }
  const candidates: string[] = [];
  for (const avatar of resolved) {
    if (!candidates.includes(avatar.displayName)) candidates.push(avatar.displayName);
  }
  for (const label of unresolved) {
    if (!candidates.includes(label)) candidates.push(label);
  }
  return { needsName: true, suggestedName: "", candidates };
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return String(value);
  return "";
}

function unnamedIn(items: unknown[]): number {
  let count = 0;
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    const list = Array.isArray(row.downloads) ? row.downloads : Array.isArray(row.files) ? row.files : [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const file = item as Record<string, unknown>;
      const name = textOf(file.filename || file.name);
      const id = textOf(file.downloadableId || file.downloadable_id);
      if (!name || name === id || /^\d{4,12}$/.test(name)) count += 1;
    }
  }
  return count;
}

function importExport(json: string): ImportReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new Error(`JSONを読めません: ${err instanceof Error ? err.message : "parse"}`);
  }
  const record = parsed as { products?: unknown };
  const items = Array.isArray(parsed)
    ? parsed
    : Array.isArray(record.products)
      ? record.products
      : null;
  if (!items) throw new Error("products 配列が見つかりません");
  let inserted = 0;
  let updated = 0;
  let unchanged = 0;
  let skipped = 0;
  let variations = 0;
  let downloads = 0;
  const warnings: string[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object") {
      skipped += 1;
      continue;
    }
    const row = raw as Record<string, unknown>;
    let boothId = textOf(row.boothId || row.booth_id || row.id);
    if (!/^\d{4,12}$/.test(boothId)) {
      const match = textOf(row.url).match(/\/items\/(\d+)/);
      boothId = match?.[1] ?? "";
    }
    const title = textOf(row.title || row.name).slice(0, 300);
    variations += Array.isArray(row.variations) ? row.variations.length : 0;
    downloads += Array.isArray(row.downloads) ? row.downloads.length : Array.isArray(row.files) ? row.files.length : 0;
    if (!/^\d{4,12}$/.test(boothId) || !title) {
      skipped += 1;
      warnings.push("商品IDかタイトルがないデータをスキップしました");
      continue;
    }
    const adult = row.isAdult === true || row.is_adult === true;
    const category = adult ? null : previewBoothCategory(row);
    const tags = adult ? null : previewBoothTags(row);
    const incoming = {
      title,
      shop: textOf(row.shop || row.shopName).slice(0, 120),
      descriptionSnippet: adult ? "" : textOf(row.descriptionSnippet || row.description).slice(0, 8000),
      url: textOf(row.url) || `https://booth.pm/ja/items/${boothId}`,
      thumbnailUrl: textOf(row.thumbnailUrl || row.imageUrl) || null,
    };
    const existing = store.products.find((item) => item.boothId === boothId);
    if (!existing) {
      const created = product({
          boothId,
          title: incoming.title,
          shop: incoming.shop,
          descriptionSnippet: incoming.descriptionSnippet,
          url: incoming.url,
          thumbnailUrl: incoming.thumbnailUrl,
          isAdult: adult,
          category: null,
          categoryLocked: false,
          confidence: null,
          needsReview: true,
        });
      applyPreviewBooth(created, category, tags);
      store.products.push(created);
      inserted += 1;
      continue;
    }
    const metaChanged = applyPreviewBooth(existing, category, tags);
    const same =
      (!adult || existing.isAdult) &&
      existing.title === incoming.title &&
      existing.shop === incoming.shop &&
      existing.descriptionSnippet === incoming.descriptionSnippet &&
      existing.url === incoming.url &&
      existing.thumbnailUrl === incoming.thumbnailUrl &&
      !metaChanged;
    if (same) {
      unchanged += 1;
      continue;
    }
    const descriptionChanged = existing.descriptionSnippet !== incoming.descriptionSnippet;
    existing.title = incoming.title;
    existing.shop = incoming.shop;
    existing.url = incoming.url;
    existing.thumbnailUrl = incoming.thumbnailUrl;
    if (adult) {
      existing.isAdult = true;
      existing.descriptionSnippet = "";
    }
    if (descriptionChanged && incoming.descriptionSnippet) {
      existing.descriptionSnippet = incoming.descriptionSnippet;
      if (!existing.categoryLocked) {
        existing.category = null;
        existing.confidence = null;
        existing.needsReview = true;
        if (!existing.linksLocked) {
          store.links = store.links.filter((link) => link.productId !== existing.boothId);
        }
      }
    }
    updated += 1;
  }
  if (inserted + updated + unchanged > 0 && variations === 0 && downloads === 0) {
    warnings.push(
      "バリエーションもダウンロードも 0 件です。ファイルの有無は分かりません。拡張の「診断情報をコピー」で構造を確認するか、ライブラリを再インポートするか、フォルダをスキャンしてください",
    );
  }
  return {
    inserted,
    updated,
    unchanged,
    skipped,
    variations,
    downloads,
    unnamedDownloads: unnamedIn(items),
    warnings: warnings.slice(0, 8),
  };
}

function slug(name: string): string {
  const ascii = name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  const base = ascii && /^[a-z]/.test(ascii) ? ascii : `a${Math.abs(hashCode(name))}`;
  let id = base.slice(0, 64);
  let suffix = 2;
  while (store.avatars.some((avatar) => avatar.id === id) || store.baseBodies.some((body) => body.id === id)) {
    id = `${base.slice(0, 60)}-${suffix}`;
    suffix += 1;
  }
  return id;
}

function hashCode(value: string): number {
  let hash = 0;
  for (const char of value) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return hash;
}

function saveAvatar(input: AvatarInput): string {
  const displayName = input.displayName.trim();
  if (!displayName) throw new Error("表示名を入力してください");
  const aliases = input.aliases.map((alias) => alias.trim()).filter(Boolean).slice(0, 32);
  if (input.id) {
    const avatar = store.avatars.find((item) => item.id === input.id);
    if (!avatar) throw new Error("アバターが見つかりません");
    avatar.displayName = displayName;
    avatar.aliases = aliases;
    avatar.baseBody = input.baseBody ?? null;
    avatar.notes = input.notes;
    return avatar.id;
  }
  const id = slug(displayName);
  store.avatars.push({
    id,
    displayName,
    aliases,
    baseBody: input.baseBody ?? null,
    notes: input.notes,
    isBuiltin: false,
    owned: false,
  });
  return id;
}

function desktopOnly(): never {
  throw new Error("この操作はデスクトップアプリで使えます。ブラウザ確認用の見本では動きません。");
}

const previewProgress = new EventTarget();
let previewLibraryCancel = false;

/** 見本の受け取り。アプリと同じく 3 件まで並行し、超えた分は順番待ちにする。 */
const previewFiles = new EventTarget();
let previewReceiving = 0;

function emitPreviewFile(status: BoothFileStatus): void {
  previewFiles.dispatchEvent(new CustomEvent("file", { detail: status }));
}

export function listenPreviewBoothFile(onStatus: (status: BoothFileStatus) => void): () => void {
  const listener = (event: Event) => onStatus((event as CustomEvent<BoothFileStatus>).detail);
  previewFiles.addEventListener("file", listener);
  return () => previewFiles.removeEventListener("file", listener);
}

async function simulatePreviewReceive(boothId: string, variation: string, filename: string, size: number): Promise<void> {
  const send = (phase: BoothFileStatus["phase"], message: string, extra: Partial<BoothFileStatus> = {}) =>
    emitPreviewFile({ boothId, variation, filename, phase, message, ...extra });
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  if (previewReceiving >= 3) send("queued", "順番待ち");
  while (previewReceiving >= 3) await wait(150);
  previewReceiving += 1;
  try {
    // 1件およそ1秒。続けて押すと順番待ちが見え、画面のテストの待ち時間（約3秒）にも収まる。
    for (let step = 0; step <= 8; step += 1) {
      send("receiving", "ダウンロード中", { received: Math.round((size * step) / 8), total: size });
      await wait(100);
    }
  } finally {
    previewReceiving -= 1;
  }
  send("moving", "ライブラリに移しています");
  await wait(100);
}

/** 見本の進捗。アプリと同じく、始めた仕事は必ず done / error / cancelled で終える（docs/design/README.md#進捗）。 */
export function emitPreviewProgress(progress: JobProgress): void {
  previewProgress.dispatchEvent(new CustomEvent("progress", { detail: progress }));
}

export function listenPreviewProgress(onProgress: (progress: JobProgress) => void): () => void {
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<JobProgress>).detail;
    onProgress(detail);
  };
  previewProgress.addEventListener("progress", listener);
  return () => previewProgress.removeEventListener("progress", listener);
}

const previewUpdaterBus = new EventTarget();
let previewUpdaterStatus: AppUpdateStatus = {
  revision: 0,
  phase: "unavailable",
  version: null,
  notes: null,
  downloaded: 0,
  total: null,
  error: null,
  message: "アプリ内更新はインストールした配布版で利用できます。",
};

function emitPreviewUpdater(status: AppUpdateStatus): void {
  previewUpdaterStatus = status;
  previewUpdaterBus.dispatchEvent(new CustomEvent("updater", { detail: status }));
}

export function listenPreviewUpdaterChanged(onStatus: (status: AppUpdateStatus) => void): () => void {
  const listener = (event: Event) => {
    onStatus((event as CustomEvent<AppUpdateStatus>).detail);
  };
  previewUpdaterBus.addEventListener("updater", listener);
  return () => previewUpdaterBus.removeEventListener("updater", listener);
}

function previewWalkMessage(
  label: string,
  page: number,
  last: number,
  products: number,
  files: number,
  named: number,
  unnamed: number,
): string {
  return `${label} ${page}/${last} ページ（商品 ${products}、ファイル ${files}、名前あり ${named}、名前なし ${unnamed}）`;
}

async function previewLibraryWalk(incremental = false): Promise<LibraryWalkReport> {
  if (!store.settings.builtinBrowser) {
    throw new Error("内蔵ブラウザは設定で有効にしてから使います");
  }
  previewLibraryCancel = false;
  const steps = incremental
    ? [{ label: "ライブラリ", page: 1, last: 2, products: 1, files: 2, named: 1, unnamed: 1 }]
    : [
        { label: "ライブラリ", page: 1, last: 2, products: 1, files: 2, named: 1, unnamed: 1 },
        { label: "ライブラリ", page: 2, last: 2, products: 2, files: 3, named: 2, unnamed: 1 },
        { label: "ギフト", page: 1, last: 1, products: 3, files: 4, named: 2, unnamed: 2 },
      ];
  let seen = steps[0];
  for (let index = 0; index < steps.length; index += 1) {
    if (previewLibraryCancel) break;
    seen = steps[index];
    emitPreviewProgress({
      job: "browser-library",
      current: 0,
      total: 0,
      state: "running",
      message: previewWalkMessage(seen.label, seen.page, seen.last, seen.products, seen.files, seen.named, seen.unnamed),
    });
    await new Promise((resolve) => setTimeout(resolve, incremental ? 400 : 800));
    if (previewLibraryCancel) break;
  }
  if (!previewLibraryCancel) {
    emitPreviewProgress({
      job: "browser-library",
      current: 1,
      total: incremental ? 1 : 2,
      state: "running",
      message: incremental ? "商品情報を確認中 1/1（残り1分未満）" : "商品情報を確認中 1/2（残り1分未満）",
    });
  }
  const cancelled = previewLibraryCancel;
  if (!incremental && !cancelled) previewLibraryComplete = true;
  const report: LibraryWalkReport = {
    products: seen.products,
    files: seen.files,
    namedFiles: seen.named,
    unnamedFiles: seen.unnamed,
    pages: cancelled ? 1 : steps.length,
    cancelled,
    notice: "",
    inserted: seen.products,
    updated: 0,
    unchanged: 0,
    // 見本では分類を動かさない（extract_products はデスクトップアプリだけ）。
    classifying: false,
    incremental,
    stoppedEarly: incremental && !cancelled,
    scannedFiles: incremental && !cancelled ? 12 : 0,
    linkedFiles: incremental && !cancelled ? 1 : 0,
  };
  emitPreviewProgress({
    job: "browser-library",
    current: cancelled ? 0 : 1,
    total: cancelled ? 0 : 1,
    state: cancelled ? "cancelled" : "done",
    message: `商品 ${report.products}、ファイル ${report.files}、名前あり ${report.namedFiles}、名前なし ${report.unnamedFiles}`,
  });
  return report;
}

let previewLibraryComplete = !(typeof location !== "undefined" && new URLSearchParams(location.search).get("empty") === "1");
let boothPageIntervalMs = 1000;
let importMode: BoothImportMode | null = null;
const previewIntegration = {
  paired: true,
  extensionBridgeConnected: false,
  expectedExtensionVersion: extensionManifest.version,
  extensionVersion: "0.1.10",
  extensionLastSeenAt: "2026-10-24T01:00:00Z",
  extensionImport: { at: "2026-10-24T01:00:00Z", products: 3, inserted: 1, updated: 1, unchanged: 1, skipped: 0 },
  browserImport: null,
};

/** 見本の Unity 検出。Windows の既定インストール先と Unity Hub の記録を真似る。実在のファイルは見ない。 */
const previewUnityEditors: UnityEditor[] = [
  { version: "6000.0.33f1", path: "D:\\Unity\\Editors\\6000.0.33f1\\Editor\\Unity.exe", source: "hub" },
  { version: "2022.3.22f1", path: "C:\\Program Files\\Unity\\Hub\\Editor\\2022.3.22f1\\Editor\\Unity.exe", source: "hub" },
  { version: "2022.3.6f1", path: "C:\\Program Files\\Unity\\Hub\\Editor\\2022.3.6f1\\Editor\\Unity.exe", source: "folder" },
];
let previewUnitySelected = "";
interface PreviewPreparedOp {
  operationId: string;
  requestId: string;
  mode: UnityLaunchMode;
  target: UnityTarget | null;
  packages: PreparedUnityPackage[];
  sent: Set<number>;
}
const previewUnityOps = new Map<string, PreviewPreparedOp>();

function sameUnityTarget(a: UnityTarget | null, b: UnityTarget | null): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.window === b.window && a.pid === b.pid;
}

function previewFileSize(path: string): number | null {
  const lower = path.toLowerCase();
  const row = store.downloads.find((item) => item.localPath?.toLowerCase() === lower);
  if (row?.sizeBytes) return row.sizeBytes;
  const file = store.files.find((item) => item.path.toLowerCase() === lower);
  return file ? file.size : null;
}

/** AI エージェント連携の見本。実際の受信口は無い。 */
const previewMcp = {
  enabled: false,
  permissions: {
    allowLibrary: true,
    allowFiles: true,
    allowUnityProject: true,
    download: "off" as "off" | "ask" | "auto",
    allowUnityImport: false,
    includeAdult: false,
  },
  command: "C:\\Users\\you\\AppData\\Local\\LibManor\\LibManor.exe",
};
const previewUnityBridge = { enabled: false, autoThumb: false, folder: "", version: extensionManifest.version };

/** AI エージェントの見本。実際のファイルには書かない。 */
const previewAgents: AgentClient[] = [
  { id: "claude-code", label: "Claude Code", installed: true, verified: true, automatic: true, config: "none", skill: "none", configPath: "C:/Users/you/.claude.json", manual: "claude mcp add --scope user vrclibman -- \"C:/Users/you/AppData/Local/LibManor/LibManor.exe\" --mcp", note: "" },
  { id: "claude-desktop", label: "Claude Desktop", installed: true, verified: true, automatic: true, config: "none", skill: "unsupported", configPath: "C:/Users/you/AppData/Roaming/Claude/claude_desktop_config.json", manual: "{ \"mcpServers\": { \"vrclibman\": { \"command\": \"C:/Users/you/AppData/Local/LibManor/LibManor.exe\", \"args\": [\"--mcp\"] } } }", note: "" },
  { id: "codex", label: "Codex", installed: true, verified: true, automatic: true, config: "current", skill: "outdated", configPath: "C:/Users/you/.codex/config.toml", manual: "[mcp_servers.vrclibman]\ncommand = 'C:/Users/you/AppData/Local/LibManor/LibManor.exe'\nargs = [\"--mcp\"]", note: "" },
  { id: "cursor", label: "Cursor", installed: false, verified: false, automatic: true, config: "none", skill: "none", configPath: "C:/Users/you/.cursor/mcp.json", manual: "{ \"mcpServers\": {} }", note: "" },
  { id: "cherry-studio", label: "Cherry Studio", installed: false, verified: false, automatic: false, config: "manual", skill: "unsupported", configPath: "", manual: "{ \"mcpServers\": {} }", note: "Cherry Studio の設定から追加してください。" },
];

function previewUnityStatus(): UnityStatus {
  return {
    editors: previewUnityEditors.map((editor) => ({ ...editor })),
    selectedPath: previewUnitySelected,
    selectedMissing: false,
    hubFound: true,
    searched: ["C:\\Users\\you\\AppData\\Roaming\\UnityHub", "C:\\Program Files\\Unity\\Hub\\Editor", "D:\\Unity\\Editors"],
  };
}

let assetWatch: AssetUpdateStatus = { automatic: false, allProducts: false, totalProducts: 0, running: false, rows: [] };
/** ブラウザ確認用。設定の更新設定の一覧にダミー行を入れる。本番の Rust 側には無い。 */
export function seedPreviewAssetUpdates(count: number, opts?: { changed?: number; errors?: number }): AssetUpdateStatus {
  const n = Math.max(0, Math.min(500, Math.floor(count)));
  const changed = Math.max(0, Math.min(n, opts?.changed ?? 3));
  const errors = Math.max(0, Math.min(n - changed, opts?.errors ?? 1));
  const now = new Date().toISOString();
  assetWatch.allProducts = false;
  assetWatch.automatic = false;
  assetWatch.running = false;
  assetWatch.rows = Array.from({ length: n }, (_, i) => {
    const boothId = String(9000000 + i);
    const title = i % 7 === 0
      ? `とても長い商品名の見本アセット ${i + 1} — BOOTH で公開されているオリジナル3Dモデル向けの追加衣装とアクセサリ一式`
      : `見本アセット ${i + 1}`;
    if (!store.products.some((p) => p.boothId === boothId)) {
      store.products.push({
        boothId,
        title,
        shop: "見本ショップ",
        descriptionSnippet: "見本",
        url: `https://booth.pm/ja/items/${boothId}`,
        thumbnailUrl: null,
        thumbnailPath: null,
        category: "accessory",
        categoryLocked: false,
        compatibleAvatars: [],
        unresolvedNames: [],
        isGeneric: false,
        confidence: null,
        linksLocked: false,
        userConfirmed: true,
        needsReview: false,
        updatedAt: now,
        isFree: false,
        isAdult: false,
        unpublished: false,
      });
    }
    return {
      boothId,
      title,
      enabled: true,
      checkedAt: now,
      error: i < errors ? "通信に失敗しました" : null,
      changes: i >= errors && i < errors + changed ? ["商品説明の変更"] : [],
      revision: 1,
    };
  });
  assetWatch.totalProducts = activeProducts().length;
  return assetWatchStatus();
}
if (assetUpdatesCount > 0) seedPreviewAssetUpdates(assetUpdatesCount);

function enrollAssetProducts() {
  assetWatch.totalProducts = activeProducts().length;
  if (assetWatch.allProducts) for (const p of activeProducts()) {
    if (!assetWatch.rows.some((r) => r.boothId === p.boothId)) assetWatch.rows.push({ boothId: p.boothId, title: p.title, enabled: true, checkedAt: null, error: null, changes: [], revision: 0 });
  }
}
function assetWatchStatus() {
  enrollAssetProducts();
  return structuredClone({ ...assetWatch, rows: assetWatch.rows.filter((r) => activeProducts().some((p) => p.boothId === r.boothId)) });
}

export async function dispatch<T>(command: string, args: Record<string, unknown>): Promise<T> {
  notePreviewCall(command);
  const project = previewUnityProjectDispatch(command, args, {
    avatarName: (id) => store.avatars.find((avatar) => avatar.id === id)?.displayName,
    productAvatarIds: (boothId) => store.links.filter((link) => link.productId === boothId).map((link) => link.avatarId),
    productIsWorld: (boothId) => store.products.some((product) => product.boothId === boothId && product.category === "world"),
    productRef: (boothId) => {
      const product = activeProducts().find((item) => item.boothId === boothId);
      return product ? { title: product.title, thumbnailUrl: productImages(product).thumbnailUrl, category: product.category } : undefined;
    },
    itemView: (boothId) => {
      const product = activeProducts().find((item) => item.boothId === boothId);
      return product ? itemView(product, false) : undefined;
    },
  });
  if (project) return project.value as T;
  const projectSync = previewProjectSyncDispatch(command, args);
  if (projectSync) return projectSync.value as T;
  const localHistory = previewLocalHistoryDispatch(command, args, store.settings.localHistoryDefaultRoot);
  if (localHistory) return localHistory.value as T;
  switch (command) {
    case "list_asset_sets": return listSets() as T;
    case "pending_avatar_sets": return previewAvatarSets(activeProducts()) as T;
    case "dismiss_avatar_set": return dismissPreviewAvatarSet(String(args.id)) as T;
    case "create_avatar_set": return createPreviewAvatarSet(args.selection as AvatarSetSelection, previewAvatarSets(activeProducts())) as T;
    case "change_asset_set": return changeSet(args.action as SetAction) as T;
    case "asset_set_diff": return setDiff(String(args.setId), String(args.folderId)) as T;
    case "asset_set_items": {
      const ids = new Set(args.ids as string[]);
      return activeProducts().filter(p => ids.has(p.boothId)).map(p => itemView(p, false)) as T;
    }
    case "plan_asset_set_import": {
      const set = getSet(String(args.setId ?? ""));
      const rawTarget = args.target && typeof args.target === "object" ? (args.target as Partial<UnityTarget>) : null;
      const target: UnityTarget | null =
        rawTarget && typeof rawTarget.window === "string" && typeof rawTarget.pid === "number"
          ? { window: rawTarget.window, pid: rawTarget.pid }
          : null;
      const projectName =
        target?.window === "1001"
          ? "見本のアバター改変"
          : target?.window === "1002"
            ? "見本のワールド"
            : null;
      const order: string[] = [];
      const recordedByBooth = new Map<string, Set<string>>();
      for (const entry of [...set.entries, ...set.folders.flatMap((f) => f.entries)]) {
        if (!recordedByBooth.has(entry.boothId)) {
          order.push(entry.boothId);
          recordedByBooth.set(entry.boothId, new Set());
        }
        for (const name of entry.files) {
          if (name.trim()) recordedByBooth.get(entry.boothId)!.add(name.trim().toLowerCase());
        }
      }
      const items: AssetSetImportItem[] = order.map((boothId) => {
        const prod = activeProducts().find((p) => p.boothId === boothId);
        if (!prod) {
          return { boothId, title: "", status: "missing", reason: "ライブラリに見つからない商品です", files: [] };
        }
        const recorded = recordedByBooth.get(boothId) ?? new Set<string>();
        const pathMap = new Map<string, string>();
        for (const dl of placedDownloads(boothId)) {
          const p = dl.localPath ?? (dl.state === "remote" ? dl.remotePath : null);
          if (p && !pathMap.has(p.toLowerCase())) pathMap.set(p.toLowerCase(), p);
        }
        for (const f of filesFor(boothId)) {
          if (!f.isDir && !pathMap.has(f.path.toLowerCase())) pathMap.set(f.path.toLowerCase(), f.path);
        }
        const files: AssetSetImportFile[] = [];
        for (const filePath of pathMap.values()) {
          try {
            const listed = previewUnityPackages(
              filePath,
              store.settings.libraryFolder,
              store.settings.remoteLibraryFolder,
              previewFileSize,
              boothId,
            );
            if ((listed.kind !== "package" && listed.kind !== "zip") || listed.packages.length === 0) continue;
            const fileName = filePath.split(/[\\/]/).pop() ?? filePath;
            files.push({
              path: listed.path,
              name: fileName,
              entries: listed.packages.map((pkg) => ({ entry: pkg.entry, name: pkg.name, selected: false })),
            });
          } catch {
            // 対象外の形式や見つからないパスは候補から外す。
          }
        }
        if (files.length === 0) {
          return {
            boothId,
            title: prod.title,
            status: "missing",
            reason: "ローカルに渡せる .unitypackage がありません",
            files: [],
          };
        }
        const totalEntries = files.reduce((sum, file) => sum + file.entries.length, 0);
        const matchedFiles = recorded.size > 0
          ? files.filter((file) => recorded.has(file.name.toLowerCase()))
          : [];
        const matchedEntryCount = matchedFiles.reduce((sum, file) => sum + file.entries.length, 0);
        let status: AssetSetImportStatus = "ready";
        let reason = "未導入の送信候補です";
        if (target?.window === "1001" && boothId === "8800101") {
          status = "installed";
          reason = "このプロジェクトに導入済みです（前回のスキャン結果）";
        } else if (target?.window === "1001" && boothId === "4876459") {
          status = "unknown";
          reason = "固有のファイルが無いか未調査のため、導入済みか判定できません";
        } else if (recorded.size > 0 && matchedEntryCount === 1) {
          status = "ready";
          reason = "指定ファイルに一致しました";
          for (const file of matchedFiles) {
            for (const entry of file.entries) entry.selected = true;
          }
        } else if (totalEntries > 1) {
          status = "review";
          reason = "複数の .unitypackage 候補があります。必要なものを選んでください";
        } else if (!target) {
          status = "unknown";
          reason = "渡す先の Unity プロジェクトが未選択のため導入済み判定は未確認です";
          files[0]!.entries[0]!.selected = true;
        } else {
          status = "ready";
          files[0]!.entries[0]!.selected = true;
        }
        return { boothId, title: prod.title, status, reason, files };
      });
      return { items, projectName } satisfies AssetSetImportPlan as T;
    }
    case "prepare_asset_set_import": {
      getSet(String(args.setId ?? ""));
      const rawTarget = args.target && typeof args.target === "object" ? (args.target as Partial<UnityTarget>) : null;
      const target: UnityTarget | null =
        rawTarget && typeof rawTarget.window === "string" && typeof rawTarget.pid === "number"
          ? { window: rawTarget.window, pid: rawTarget.pid }
          : null;
      const requestId = typeof args.requestId === "string" && args.requestId.trim() ? args.requestId.trim() : "preview";
      const rawFiles = Array.isArray(args.files) ? (args.files as AssetSetImportPrepareFile[]) : [];
      if (rawFiles.length === 0) throw new Error("渡す Unity パッケージを選んでください");
      for (const [id, existing] of previewUnityOps) {
        if (existing.requestId === requestId) previewUnityOps.delete(id);
      }
      const packages: PreparedUnityPackage[] = [];
      let operationId = "";
      for (const file of rawFiles) {
        const list = previewUnityPackages(
          String(file.path ?? ""),
          store.settings.libraryFolder,
          store.settings.remoteLibraryFolder,
          previewFileSize,
          file.boothId == null ? null : String(file.boothId),
        );
        const entries = Array.isArray(file.entries) ? file.entries.map(String) : [];
        const prepared = previewPrepareUnityPackages(list, entries, file.boothId ?? null, requestId);
        if (!operationId) operationId = prepared.operationId;
        for (const pkg of prepared.packages) {
          if (!store.settings.windowsAvScanSupported) pkg.avScan = "unsupported";
          else if (store.settings.windowsAvScan) pkg.avScan = pkg.findings.length ? "notDetected" : "noTargets";
          packages.push(pkg);
        }
      }
      if (!operationId || packages.length === 0) throw new Error("渡す Unity パッケージを選んでください");
      previewUnityOps.set(operationId, {
        operationId,
        requestId,
        mode: "unity",
        target,
        packages,
        sent: new Set(),
      });
      return { operationId, packages } as T;
    }
    case "asset_update_status": return assetWatchStatus() as T;
    case "asset_update_history": return [] as T;
    case "configure_asset_updates": {
      const input = args.input as AssetUpdateConfigure;
      enrollAssetProducts();
      if (input.allProducts !== undefined) {
        assetWatch.allProducts = input.allProducts;
        enrollAssetProducts();
        for (const row of assetWatch.rows) { row.enabled = input.allProducts; row.revision++; }
      }
      if (input.automatic !== undefined) assetWatch.automatic = input.automatic;
      if (input.boothId) {
        let row = assetWatch.rows.find((r) => r.boothId === input.boothId);
        if (!row && input.enabled) {
          const p = activeProducts().find((p) => p.boothId === input.boothId);
          if (!p) throw new Error("登録済みの商品を選んでください");
          row = { boothId: p.boothId, title: p.title, enabled: true, checkedAt: null, error: null, changes: [], revision: 0 };
          assetWatch.rows.push(row);
        }
        if (row) {
          if (input.enabled !== undefined) row.enabled = input.enabled;
          if (input.acknowledge) {
            row.changes = [];
            row.revision++;
            for (const d of store.downloads) {
              if (d.boothId === input.boothId) d.isNew = false;
            }
          }
        }
      }
      return assetWatchStatus() as T;
    }
    case "check_asset_updates":
      assetWatch.rows.forEach((r) => { if (r.enabled) { const first = !r.checkedAt; r.checkedAt = new Date().toISOString(); if (!first) r.changes = ["商品説明の変更"]; } });
      return assetWatchStatus() as T;

    case "updater_status":
      return previewUpdaterStatus as T;
    case "check_app_update": {
      const manual = args.manual !== false;
      const next: AppUpdateStatus = {
        revision: previewUpdaterStatus.revision + 1,
        phase: "available",
        version: "99.0.0",
        notes: "見本の更新内容",
        downloaded: 0,
        total: null,
        error: manual ? null : null,
        message: null,
      };
      emitPreviewUpdater(next);
      return next as T;
    }
    case "download_app_update": {
      const next: AppUpdateStatus = {
        ...previewUpdaterStatus,
        revision: previewUpdaterStatus.revision + 1,
        phase: "ready",
        downloaded: 1024,
        total: 1024,
        error: null,
      };
      emitPreviewUpdater(next);
      return next as T;
    }
    case "install_app_update": {
      const next: AppUpdateStatus = {
        ...previewUpdaterStatus,
        revision: previewUpdaterStatus.revision + 1,
        phase: "ready",
        error: "見本では再起動しません",
      };
      emitPreviewUpdater(next);
      return next as T;
    }
    case "list_managed_products":
      return store.products.map((p) => ({ boothId: p.boothId, title: p.title, shop: p.shop, category: p.category, excluded: excludedProducts.has(p.boothId) })) as T;
    case "set_product_excluded": {
      const id = String(args.boothId ?? "");
      if (!store.products.some((p) => p.boothId === id)) throw new Error("商品が見つかりません");
      if (args.excluded === true) excludedProducts.add(id); else excludedProducts.delete(id);
      return undefined as T;
    }
    case "library_stats":
      return stats() as T;
    case "list_avatars":
      return cards() as T;
    case "get_avatar":
      return detail(String(args.id ?? "")) as T;
    case "list_products_by_category":
      return activeProducts()
        .filter((item) => item.category === args.category)
        .map((item) => itemView(item, false)) as T;
    case "list_products_by_genre": {
      const kind = String(args.kind); const wanted = args.genre == null ? null : String(args.genre);
      if (kind !== "asset" && kind !== "world") throw new Error("ジャンルの種類が不正です");
      // Same as Rust: unclassified products (no category) are not listed by genre.
      const rows = activeProducts().filter((item) => item.category != null && (kind === "world" ? item.category === "world" : item.category !== "world" && item.category !== "avatar"));
      const known: readonly string[] = genresForKind(kind);
      const bucket = (item: Product) => browseGenre(item, known);
      const counts: Record<string, number> = {}; for (const item of rows) counts[bucket(item)] = (counts[bucket(item)] ?? 0) + 1;
      return { items: rows.filter((item) => !wanted || bucket(item) === wanted).sort((a,b) => a.title.localeCompare(b.title, "ja")).map((item) => itemView(item, false)), counts, total: rows.length } as T;
    }
    case "probe_remote_files":
      store.remoteChecked = true;
      return detail(String(args.id ?? "")) as T;
    case "probe_remote_products": {
      const ids = Array.isArray(args.ids) ? args.ids.map((id) => String(id)) : [];
      if (previewRemoteProbeOutcome === "timeout") {
        await new Promise((resolve) => setTimeout(resolve, 15_000));
      }
      store.remoteChecked = true;
      const reachable = previewRemoteProbeOutcome !== "fail" && store.remoteReachable;
      return ids.map(
        (boothId): RemoteProductProbe => ({
          boothId,
          remoteChecked: true,
          remoteReachable: reachable,
          downloads: placedDownloads(boothId),
        }),
      ) as T;
    }
    case "product_library_link":
      return productLibraryLink(String(args.boothId ?? "").trim()) as T;
    case "product_for_edit":
      return productForEdit(String(args.boothId ?? "")) as T;
    case "product_avatar_suggestions":
      return { avatarIds: linksOf(String(args.boothId ?? "")), unresolvedNames: [] } as T;
    case "product_genre_suggestion": {
      // 見本は自動の分類の結果だけを候補にする（BOOTH のカテゴリと規則は Rust だけ）。
      const item = store.products.find((row) => row.boothId === String(args.boothId ?? ""));
      if (item?.category === "avatar") return { kind: "avatar", genre: null, source: "classified" } as T;
      if (item?.category && item.genre) {
        return { kind: item.category === "world" ? "world" : "asset", genre: item.genre, source: "classified" } as T;
      }
      return { kind: null, genre: null, source: null } as T;
    }
    case "list_unlinked_files":
      return unlinkedFiles(Number(args.offset ?? 0), Number(args.limit ?? 50)) as T;
    case "classification_log_runs":
      return logRunPage(Number(args.offset ?? 0), Number(args.limit ?? 50)) as T;
    case "classification_log_entries":
      return previewLogEntries
        .filter((entry) => entry.runId === Number(args.runId))
        .map(logEntryView)
        .slice(Number(args.offset ?? 0), Number(args.offset ?? 0) + Number(args.limit ?? 100)) as T;
    case "classification_log_search":
      return logSearch(String(args.query ?? "")) as T;
    case "classification_unresolved_names":
      return logUnresolved() as T;
    case "undo_classification_entry":
      logUndo(Number(args.entryId));
      return undefined as T;
    case "list_product_options":
      return activeProducts()
        .map((item) => ({ boothId: item.boothId, title: item.title, shop: item.shop, category: item.category }))
        .sort((left, right) => left.title.localeCompare(right.title, "ja")) as T;
    case "list_knowledge":
      // アプリは IPC で毎回新しい値を返す。見本も写しを返し、画面が古い参照を使い続けないようにする。
      return {
        avatars: store.avatars.map((avatar) => ({ ...avatar, aliases: [...avatar.aliases] })),
        baseBodies: store.baseBodies.map((body) => ({ ...body })),
      } satisfies Knowledge as T;
    case "integration_status":
      return {
        ...previewIntegration,
        libraryComplete: previewLibraryComplete,
        mode: !store.settings.builtinBrowser ? "extension" : importMode === "browser" ? "browser" : "both",
      } satisfies IntegrationStatus as T;
    case "set_booth_import_mode": {
      const mode = args.mode as BoothImportMode;
      if (!["extension", "browser", "both"].includes(mode)) throw new Error("BOOTH の読み込み方が不正です");
      importMode = mode;
      if (store.settings.builtinBrowser) previewSessionStored = true;
      store.settings.builtinBrowser = mode !== "extension";
      return undefined as T;
    }
    case "get_settings":
      return { ...store.settings } as T;
    case "get_booth_page_interval":
      return boothPageIntervalMs as T;
    case "set_booth_page_interval": {
      const next = Number(args.intervalMs);
      if (![1000, 750].includes(next)) throw new Error("BOOTH へのアクセス速度が不正です");
      boothPageIntervalMs = next;
      return undefined as T;
    }
    case "extension_link":
      return { ...extensionLink } as T;
    case "extension_package_status":
      return { ...extensionPackage } as T;
    case "install_extension_package":
      extensionPackage.installedVersion = extensionPackage.bundledVersion;
      extensionPackage.upToDate = true;
      return { ...extensionPackage } as T;
    case "regenerate_extension_token":
      extensionLink.token = extensionLink.token === "K7NP-4Q2M" ? "M8QR-5S3N" : "K7NP-4Q2M";
      return { ...extensionLink } as T;
    case "remote_sync_status":
      return {
        running: false, copied: 0, skipped: 0, missing: 0, missingFiles: [], conflicts: 0, conflictFiles: [],
        sourceMissing: 0, sourceMissingFiles: [], failed: 0, failures: [], lastCompletedAt: null, error: null,
      } as T;
    case "retry_remote_sync":
      return undefined as T;
    case "search_product_ids":
      return previewSearchProductIds(String(args.query ?? "")) as T;
    case "update_settings": {
      const settings = { ...store.settings, ...(args.patch as Partial<Settings>) };
      if (settings.remoteAutoSync && !settings.remoteLibraryFolder.trim()) throw new Error("自動同期をオンにする前に、リモートライブラリのフォルダを選んでください");
      if (settings.routeDownloads && !settings.libraryFolder.trim()) throw new Error("自動整理をオンにする前に、ライブラリのフォルダを選んでください");
      const backgroundSupported = store.settings.backgroundSupported;
      const backgroundMode = backgroundSupported && Boolean(settings.backgroundMode);
      const boothLinkTarget = settings.boothLinkTarget === "builtin" ? "builtin" : "external";
      const browserForceDark = settings.browserForceDark === true;
      store.settings = { ...settings, backgroundSupported, backgroundMode, launchAtLogin: backgroundMode && Boolean(settings.launchAtLogin), confidenceThreshold: Math.min(1, Math.max(0, settings.confidenceThreshold)), boothLinkTarget, browserForceDark, avatarHero: (settings.avatarHero === "large" || settings.avatarHero === "off" || settings.avatarHero === "small") ? settings.avatarHero : "small" };
      return { ...store.settings } as T;
    }
    case "import_export":
      return importExport(String(args.json ?? "")) as T;
    case "update_product":
      updateProduct(args.update as ProductUpdate);
      return undefined as T;
    case "move_product_genre":
      if (Array.isArray(args.avatarIds)) updateProduct({boothId: String(args.boothId ?? ""), avatarIds: args.avatarIds as string[]});
      return movePreviewGenre(String(args.boothId ?? ""), String(args.kind ?? ""), String(args.genre ?? "")) as T;
    case "restore_product_classification":
      restorePreviewClassification(args.snapshot);
      return undefined as T;
    case "unpin_product_classification":
      return unpinPreviewClassification(String(args.boothId ?? "")) as T;
    case "classification_feedback":
      return classificationFeedback(String(args.scope ?? "")) as T;
    case "save_classification_feedback":
      classificationFeedback(String(args.scope ?? ""));
      if (!String(args.path ?? "").toLowerCase().endsWith(".json")) throw new Error("保存先は JSON ファイルにしてください");
      return undefined as T;
    case "register_owned_body":
      return registerPreviewOwnedBody(String(args.boothId ?? ""), args.name == null ? null : String(args.name)) as T;
    case "attach_product_to_avatar": {
      const avatarId = String(args.avatarId ?? "");
      const boothId = String(args.boothId ?? "");
      if (!store.avatars.some((avatar) => avatar.id === avatarId)) {
        throw new Error(`アバター ${avatarId} が対応表にありません`);
      }
      if (excludedProducts.has(boothId)) throw new Error("この商品は除外されています");
      const item = store.products.find((product) => product.boothId === boothId);
      if (!item) throw new Error("商品が見つかりません");
      if (item.category === "avatar") throw new Error("アバター本体は衣装として追加できません");
      if (item.category === "world") throw new Error("ワールドはアバターに追加できません");
      const existing = store.links.find((link) => link.productId === boothId && link.avatarId === avatarId);
      if (!existing) store.links.push({ productId: boothId, avatarId });
      item.linksLocked = true;
      return undefined as T;
    }
    case "link_file": {
      const file = store.files.find((item) => item.path === args.path);
      if (!file) throw new Error("ファイルがスキャン結果にありません");
      const productId = (args.productId as string | null) || null;
      if (productId && !store.products.some((item) => item.boothId === productId)) {
        throw new Error("商品が見つかりません");
      }
      file.linkedProductId = productId;
      file.matchScore = productId ? 1 : file.matchScore;
      return undefined as T;
    }
    case "save_avatar":
      return saveAvatar(args.avatar as AvatarInput) as T;
    case "delete_avatar": {
      const avatar = store.avatars.find((item) => item.id === args.id);
      if (!avatar) throw new Error("アバターが見つかりません");
      if (avatar.isBuiltin) throw new Error("初期データのアバターは削除できません");
      store.avatars = store.avatars.filter((item) => item.id !== avatar.id);
      store.links = store.links.filter((link) => link.avatarId !== avatar.id);
      store.settings.sidebarAvatars = store.settings.sidebarAvatars.filter((id) => id !== avatar.id);
      return undefined as T;
    }
    // 見本には画像の保存先が無い。画面からは chooseHeroImage が先に案内する。
    case "set_avatar_hero_image":
      throw new Error("画像の変更はデスクトップアプリで使えます");
    case "clear_avatar_hero_image":
      return undefined as T;
    case "save_base_body": {
      const body = args.body as { id?: string | null; displayName: string; note: string };
      const displayName = body.displayName.trim();
      if (!displayName) throw new Error("表示名を入力してください");
      if (body.id) {
        const existing = store.baseBodies.find((item) => item.id === body.id);
        if (!existing) throw new Error("素体が見つかりません");
        existing.displayName = displayName;
        existing.note = body.note;
        return existing.id as T;
      }
      const id = slug(displayName);
      store.baseBodies.push({ id, displayName, note: body.note });
      return id as T;
    }
    case "delete_base_body":
      store.baseBodies = store.baseBodies.filter((item) => item.id !== args.id);
      for (const avatar of store.avatars) {
        if (avatar.baseBody === args.id) avatar.baseBody = null;
      }
      return undefined as T;
    case "merge_avatars": {
      const from = store.avatars.find((item) => item.id === args.fromId);
      const into = store.avatars.find((item) => item.id === args.intoId);
      if (!from || !into) throw new Error("アバターが見つかりません");
      if (from.isBuiltin) throw new Error("初期データのアバターは統合元にできません");
      if (from.id === into.id) throw new Error("同じアバターです");
      const aliases = new Set([...into.aliases, from.displayName, ...from.aliases]);
      into.aliases = [...aliases].slice(0, 32);
      store.links = store.links
        .map((link) => (link.avatarId === from.id ? { ...link, avatarId: into.id } : link))
        .filter((link, index, all) => all.findIndex((other) => other.productId === link.productId && other.avatarId === link.avatarId) === index);
      store.avatars = store.avatars.filter((item) => item.id !== from.id);
      store.settings.sidebarAvatars = [...new Set(store.settings.sidebarAvatars.map((id) => (id === from.id ? into.id : id)))];
      return undefined as T;
    }
    case "restore_seed":
      return 0 as T;
    case "reresolve":
      return store.products.length as T;
    case "cancel_extract":
      return undefined as T;
    case "preview_existing_import":
      return { truncated: false, entries: [
        { path: "/見本/Downloads/outfit_v1.zip", filename: "outfit_v1.zip", size: 4, status: "matched", choices: [{ boothId: "123456", title: "見本の衣装", variation: "通常", filename: "outfit_v1.zip", sizeBytes: 4, registered: false }] },
        { path: "/見本/Downloads/hair (1).zip", filename: "hair (1).zip", size: 8, status: "review", choices: [{ boothId: "123457", title: "見本の髪", variation: "", filename: "hair.zip", sizeBytes: null, registered: false }] },
        { path: "/見本/Downloads/old/shoes.zip", filename: "shoes.zip", size: 12, status: "registered", choices: [{ boothId: "123458", title: "見本の靴", variation: "", filename: "shoes.zip", sizeBytes: 12, registered: true }] },
        { path: "/見本/Downloads/photo_pack.zip", filename: "photo_pack.zip", size: 2048, status: "unmatched", choices: [] },
      ] } as T;
    case "register_existing_import":
      return { registered: (args.selections as unknown[]).length, errors: [] } as T;
    case "scan_library":
      return {
        indexed: store.files.length,
        linked: store.downloads.filter((row) => Boolean(row.localPath)).length,
        truncated: false,
      } as T;
    case "classification_status": {
      const classifierVersion = 6;
      const staleCount = store.products.filter(
        (item) =>
          !(item.categoryLocked && item.genreLocked) &&
          item.category != null &&
          (item.classifierVersion ?? 1) < classifierVersion,
      ).length;
      return { classifierVersion, staleCount } as T;
    }
    case "extract_products":
      desktopOnly();
    case "catalog_info":
      return {
        count: 932,
        fetchedOn: "2026-10-23",
        upstreamUpdated: "2026-02-12 18:36:02 JST",
        sourceUrl: "https://github.com/eringiriri/mochifitter_list",
        termsUrl: "https://github.com/eringiriri/mochifitter_list/blob/main/terms.html",
        author: "えりんぎ",
        credit: "もちふぃった～プロファイル一覧",
      } as T;
    case "setup_status":
      return {
        complete: store.setupComplete,
      } as T;
    case "unity_editors":
      return previewUnityStatus() as T;
    case "mcp_status":
      return { ...previewMcp, permissions: { ...previewMcp.permissions } } as T;
    case "set_mcp_settings": {
      const next = (args.permissions ?? {}) as Record<string, unknown>;
      previewMcp.enabled = Boolean(args.enabled);
      previewMcp.permissions = {
        allowLibrary: next.allowLibrary !== false,
        allowFiles: next.allowFiles !== false,
        allowUnityProject: next.allowUnityProject !== false,
        download: next.download === "ask" || next.download === "auto" ? next.download : "off",
        allowUnityImport: Boolean(next.allowUnityImport),
        includeAdult: Boolean(next.includeAdult),
      };
      return { ...previewMcp, permissions: { ...previewMcp.permissions } } as T;
    }
    case "regenerate_mcp_token":
      return undefined as T;
    case "unity_bridge_status":
      return { ...previewUnityBridge } as T;
    case "set_unity_bridge":
      previewUnityBridge.enabled = Boolean(args.enabled);
      previewUnityBridge.folder = previewUnityBridge.enabled ? "C:\\Users\\you\\AppData\\Local\\app.libmanor.desktop\\unity-package\\app.vrclibman.unity" : "";
      return { ...previewUnityBridge } as T;
    case "set_unity_bridge_auto_thumb":
      previewUnityBridge.autoThumb = Boolean(args.enabled);
      return { ...previewUnityBridge } as T;
    case "regenerate_unity_bridge_token":
      return undefined as T;
    case "agent_clients":
      return previewAgents.map((agent) => ({ ...agent })) as T;
    case "change_agent_config":
    case "change_agent_skill": {
      const agent = previewAgents.find((item) => item.id === args.id);
      if (!agent) throw new Error("知らないエージェントです");
      if (!previewMcp.enabled) throw new Error("先に「AI エージェント連携」をオンにしてください");
      if (command === "change_agent_config") {
        if (!agent.automatic) throw new Error(`${agent.label} は自動で設定できません。「手動で設定する」の内容を使ってください`);
        agent.config = args.add ? "current" : "none";
      } else {
        if (agent.skill === "unsupported") throw new Error(`${agent.label} は SKILL に対応していません`);
        agent.skill = args.add ? "current" : "none";
      }
      return { label: agent.label, changed: [agent.configPath], backups: args.add ? [agent.configPath + ".vrclibman-backup"] : [] } as T;
    }
    case "inspection_summaries":
      return (args.paths as string[]).map(() => "") as T;
    case "inspection_details": {
      if (args.requestId) throw new Error("静的検査はデスクトップアプリで利用できます");
      return { state: "missing", freshness: "available", checked: 0, total: 0, items: [], previous: [] } as T;
    }
    case "cancel_inspection":
      return undefined as T;
    case "unity_packages":
      return previewUnityPackages(String(args.path ?? ""), store.settings.libraryFolder, store.settings.remoteLibraryFolder, previewFileSize, args.boothId == null ? null : String(args.boothId)) as T;
    case "prepare_unity_packages": {
      const list = previewUnityPackages(String(args.path ?? ""), store.settings.libraryFolder, store.settings.remoteLibraryFolder, previewFileSize, args.boothId == null ? null : String(args.boothId));
      const entries = Array.isArray(args.entries) ? args.entries.map(String) : [];
      const mode: UnityLaunchMode = args.mode === "system" ? "system" : "unity";
      const rawTarget = args.target && typeof args.target === "object" ? (args.target as Partial<UnityTarget>) : null;
      const target: UnityTarget | null =
        rawTarget && typeof rawTarget.window === "string" && typeof rawTarget.pid === "number"
          ? { window: rawTarget.window, pid: rawTarget.pid }
          : null;
      const requestId = typeof args.requestId === "string" && args.requestId.trim() ? args.requestId.trim() : "preview";
      for (const [id, existing] of previewUnityOps) {
        if (existing.requestId === requestId) previewUnityOps.delete(id);
      }
      const prepared = previewPrepareUnityPackages(list, entries, args.boothId == null ? null : String(args.boothId), requestId);
      for (const pkg of prepared.packages) {
        if (!store.settings.windowsAvScanSupported) pkg.avScan = "unsupported";
        else if (store.settings.windowsAvScan) pkg.avScan = pkg.findings.length ? "notDetected" : "noTargets";
      }
      previewUnityOps.set(prepared.operationId, {
        operationId: prepared.operationId,
        requestId,
        mode,
        target,
        packages: prepared.packages,
        sent: new Set(),
      });
      return prepared as T;
    }
    case "cancel_unity_packages": {
      const requestId = typeof args.requestId === "string" ? args.requestId.trim() : "";
      if (requestId) {
        for (const [id, existing] of previewUnityOps) {
          if (existing.requestId === requestId) previewUnityOps.delete(id);
        }
      }
      return undefined as T;
    }
    case "unity_instances":
      // 見本: 既定の Unity があるときは、プロジェクトを 2 つ開いている様子を見せる。
      return (previewUnitySelected
        ? [
            { window: "1001", pid: 4001, project: "見本のアバター改変", scene: "SampleScene", version: "2022.3.22f1", editorPath: previewUnitySelected },
            { window: "1002", pid: 4002, project: "見本のワールド", scene: "Main", version: "2022.3.22f1", editorPath: previewUnitySelected },
          ]
        : []) as T;
    case "launch_unity_packages": {
      const operationId = typeof args.operationId === "string" ? args.operationId : "";
      const op = previewUnityOps.get(operationId);
      if (!op) throw new Error("準備したパッケージが見つかりません。もう一度開き直してください");
      const mode: UnityLaunchMode = args.mode === "system" ? "system" : "unity";
      const rawTarget = args.target && typeof args.target === "object" ? (args.target as Partial<UnityTarget>) : null;
      const target: UnityTarget | null =
        rawTarget && typeof rawTarget.window === "string" && typeof rawTarget.pid === "number"
          ? { window: rawTarget.window, pid: rawTarget.pid }
          : null;
      if (op.mode !== mode || !sameUnityTarget(op.target, target)) {
        throw new Error("受け渡し先が準備時と一致しません。もう一度開き直してください");
      }
      const indices = Array.isArray(args.indices) ? args.indices.map(Number) : [];
      if (indices.length === 0) throw new Error("開く Unity パッケージがありません");
      const confirmed = args.confirmed === true;
      let prev = -1;
      for (const index of indices) {
        if (!Number.isInteger(index) || index < 0 || index >= op.packages.length || index <= prev) {
          throw new Error("パッケージの指定が正しくありません");
        }
        if (op.sent.has(index)) {
          throw new Error("すでに渡したパッケージが含まれています");
        }
        const pkg = op.packages[index]!;
        if (pkg.action === "stop") throw new Error("渡せないパッケージが含まれています");
        if (pkg.action === "review" && !confirmed) throw new Error("確認が必要なパッケージは確認してから渡してください");
        prev = index;
      }
      if (mode === "unity") {
        if (!previewUnitySelected) throw new Error("既定の Unity が設定されていません。設定の「Unity」で選ぶか、関連付けで開いてください");
      }
      op.sent.add(indices[0]!);
      if (indices.length === 1) previewUnityOps.delete(operationId);
      return { launched: 1, waiting: indices.length > 1 } as T;
    }
    case "unity_import_status":
      return "manual" as T;
    case "set_unity_editor": {
      const path = String(args.path ?? "").trim();
      if (path && !previewUnityEditors.some((editor) => editor.path === path)) throw new Error("Unity 本体（Unity.exe）を選んでください");
      previewUnitySelected = path;
      return previewUnityStatus() as T;
    }
    case "complete_setup":
      store.setupComplete = true;
      return undefined as T;
    case "reopen_setup":
      store.setupComplete = false;
      return undefined as T;
    case "add_free_product": {
      const url = String(args.url ?? "");
      const match = url.match(/\/items\/(\d{4,12})/);
      if (!match) throw new Error("商品のURLからIDを読めません");
      const boothId = match[1];
      const existing = store.products.find((item) => item.boothId === boothId);
      if (existing) {
        existing.isFree = true;
        return boothId as T;
      }
      store.products.push(
        product({
          boothId,
          title: `商品 ${boothId}`,
          shop: "",
          category: null,
          needsReview: true,
          descriptionSnippet: "",
          isFree: true,
        }),
      );
      return boothId as T;
    }
    case "booth_account": {
      previewAccountChecks += 1;
      if (previewAccountChecks > previewAccountFailAfter) throw new Error("ログイン状態を確認できません");
      if (previewAccountUnknown) throw new Error("ログイン状態を確認できません");
      const requestedId =
        typeof args.accountId === "string" && args.accountId.trim()
          ? args.accountId.trim()
          : previewDefaultAccountId;
      const slot = previewAccounts.find((a) => a.id === requestedId);
      if (!store.settings.builtinBrowser || !slot || !previewLoggedInAccounts.has(slot.id)) {
        return { loggedIn: false, displayName: "", pixivId: "", avatarUrl: "" } as T;
      }
      return {
        loggedIn: true,
        displayName: slot.displayName || "テスト利用者",
        pixivId: slot.id === "default" ? "424242" : slot.id,
        avatarUrl: slot.avatarUrl,
      } as T;
    }
    case "fetch_free_files": {
      // Preview stand-in for the public items/{id}.json read: only free products get rows.
      const boothId = String(args.boothId ?? "");
      const product = store.products.find((item) => item.boothId === boothId);
      if (!product) throw new Error("商品が見つかりません");
      // Rust と同じく、有料は失敗ではなく「無かった」として返す。
      if (!product.isFree) {
        return {
          files: 0,
          notice: "無料配布のファイルはありませんでした。有料の商品は、購入後に BOOTH のライブラリを読み込むとファイルが出ます",
        } as T;
      }
      for (const filename of ["ribbon_v1.zip", "ribbon_textures.zip"]) {
        if (!store.downloads.some((row) => row.boothId === boothId && row.filename === filename)) {
          store.downloads.push({ boothId, variation: "", filename, sizeBytes: null, state: "missing", localPath: null, remotePath: null });
        }
      }
      return { files: store.downloads.filter((row) => row.boothId === boothId).length } as T;
    }
    case "fetch_purchased_files": {
      // Preview stand-in for reading the purchased product's files from the BOOTH library.
      const boothId = String(args.boothId ?? "");
      const product = store.products.find((item) => item.boothId === boothId);
      if (!product) throw new Error("商品が見つかりません");
      if (!store.settings.builtinBrowser) throw new Error("内蔵ブラウザを有効にしてから押してください");
      if (!previewPurchasedIds().has(boothId)) {
        return { files: 0, notice: PURCHASED_FILES_NOT_FOUND } as T;
      }
      for (const filename of ["sample_hair_v1.unitypackage", "sample_hair_textures.zip"]) {
        if (!store.downloads.some((row) => row.boothId === boothId && row.filename === filename)) {
          store.downloads.push({ boothId, variation: "", filename, sizeBytes: null, state: "missing", localPath: null, remotePath: null });
        }
      }
      return { files: store.downloads.filter((row) => row.boothId === boothId).length } as T;
    }
    case "download_booth_file": {
      if (!store.settings.builtinBrowser) {
        throw new Error("内蔵ブラウザはオフです。拡張のダウンロードを使ってください");
      }
      if (!store.settings.routeDownloads) {
        throw new Error("ダウンロードの自動整理はオフです");
      }
      if (!store.settings.libraryFolder.trim()) {
        throw new Error("ライブラリのフォルダを選んでから、自動整理をオンにしてください");
      }
      const boothId = String(args.boothId ?? "");
      const variation = String(args.variation ?? "");
      const filename = String(args.filename ?? "");
      const row = store.downloads.find(
        (item) => item.boothId === boothId && item.variation === variation && item.filename === filename,
      );
      if (!row) throw new Error("ダウンロード項目がありません");
      // 見本では「以前のファイル」を、作者の差し替えで BOOTH から消えたファイルとして扱う。
      if (row.state === "missing" && row.superseded) throw new Error(FILE_GONE_MESSAGE);
      const number = /^\d{4,12}$/.test(filename);
      if (!number && !/\.(unitypackage|zip|rar|7z|vrm|fbx|blend|obj|exr|hdr|mp4|mp3|wav|ogg|flac|m4a|aac|png|jpg|jpeg|webp|psd|clip)$/i.test(filename)) {
        throw new Error("この行にはダウンロード番号がありません。拡張を更新して再インポートしてください");
      }
      await simulatePreviewReceive(boothId, variation, filename, row.sizeBytes || 24 * 1024 * 1024);
      row.state = "local";
      row.localPath = `${store.settings.libraryFolder}\\${boothId}\\${filename}`;
      row.isNew = false;
      // Rust の再読み込みはリモートを確認しないので、画面は確認をやり直す。
      store.remoteChecked = false;
      emitPreviewFile({ boothId, variation, filename, phase: "done", message: "ライブラリに移しました", path: row.localPath });
      return row.localPath as T;
    }
    case "asset_update_downloads": {
      // Rust の view::update_download_targets と同じ選び方の複製。
      const requests = (args.requests ?? []) as { boothId: string; variation: string }[];
      const targets: { boothId: string; variation: string; filename: string; title: string }[] = [];
      for (const request of requests) {
        const fresh = store.downloads.filter(
          (row) => row.boothId === request.boothId && row.isNew && row.state === "missing" && !row.superseded,
        );
        const sameVariation = fresh.some((row) => row.variation === request.variation);
        const title = store.products.find((product) => product.boothId === request.boothId)?.title ?? "";
        for (const row of fresh) {
          if (sameVariation && row.variation !== request.variation) continue;
          if (targets.some((t) => t.boothId === row.boothId && t.variation === row.variation && t.filename === row.filename)) continue;
          targets.push({ boothId: row.boothId, variation: row.variation, filename: row.filename, title });
        }
      }
      return targets as T;
    }
    case "open_local_path": {
      const path = String(args.path ?? "");
      const known =
        store.downloads.some((item) => item.localPath === path) ||
        store.files.some((item) => item.path === path);
      if (!known) throw new Error("ライブラリに登録されていない場所は開けません");
      if (isUnityPackageName(path)) {
        const inside =
          isInsideRoot(path, store.settings.libraryFolder) ||
          isInsideRoot(path, store.settings.remoteLibraryFolder);
        throw new Error(
          inside
            ? "Unity パッケージは検査してから開きます。「Unityで開く」から開いてください"
            : "ライブラリの外にある Unity パッケージは、ここからは直接開けません。保存先のフォルダで確認してください",
        );
      }
      return undefined as T;
    }
    case "pull_remote_file": {
      const row = store.downloads.find(
        (item) =>
          item.boothId === args.boothId &&
          item.variation === String(args.variation ?? "") &&
          item.filename === args.filename,
      );
      if (!row || row.state !== "remote") throw new Error("リモートにファイルがありません");
      if (!store.settings.remoteLibraryFolder.trim() || !store.remoteReachable) {
        throw new Error("リモートのフォルダに届きません。接続を確認してからもう一度");
      }
      if (!store.settings.libraryFolder.trim()) {
        throw new Error("先にフォルダをスキャンして、ライブラリの場所を決めてください");
      }
      row.state = "local";
      row.localPath = `${store.settings.libraryFolder}\\${row.boothId}\\${row.filename}`;
      return { status: "copied", sourceSize: null, existingSize: null } as T;
    }
    case "push_remote_file": {
      const row = store.downloads.find(
        (item) =>
          item.boothId === args.boothId &&
          item.variation === String(args.variation ?? "") &&
          item.filename === args.filename,
      );
      if (!row || row.state !== "local" || !row.localPath) throw new Error("ローカルにファイルがありません");
      if (!store.settings.remoteLibraryFolder.trim() || !store.remoteReachable) {
        throw new Error("リモートのフォルダに届きません。接続を確認してからもう一度");
      }
      row.remotePath = `${store.settings.remoteLibraryFolder}\\${row.boothId}\\${row.filename}`;
      return { status: "copied", sourceSize: null, existingSize: null } as T;
    }
    case "mark_owned_avatar": {
      const boothId = String(args.boothId ?? "");
      const product = store.products.find((item) => item.boothId === boothId);
      if (!product) throw new Error("商品が見つかりません");
      if (product.category && product.category !== "avatar") {
        throw new Error("この商品はアバター本体ではない分類です");
      }
      let avatarId = store.links.find((link) => link.productId === boothId)?.avatarId;
      if (!avatarId) {
        avatarId = `owned-${boothId}`;
        store.avatars.push({
          id: avatarId,
          displayName: product.title,
          aliases: [],
          baseBody: null,
          notes: "",
          isBuiltin: false,
          owned: true,
        });
        store.links.push({ productId: boothId, avatarId });
      }
      const avatar = store.avatars.find((item) => item.id === avatarId);
      if (avatar) avatar.owned = true;
      product.category = "avatar";
      product.needsReview = false;
      product.userConfirmed = true;
      return avatarId as T;
    }
    case "refresh_avatar_catalog":
      return { added: 0, total: 932 } as T;
    case "booth_browser_log":
      return { path: "", text: "見本では記録はありません" } as T;
    case "browser_state": return previewBrowserState() as T;
    case "browser_panel_snapshot": return previewBrowserPanelSnapshot() as T;
    case "browser_action": return previewBrowserAction(args.action as BrowserAction) as T;
    case "save_browser_bookmark": return previewSaveBookmark(args.originalUrl as string | null, String(args.title ?? ""), String(args.url ?? "")) as T;
    case "delete_browser_bookmark": return previewDeleteBookmark(String(args.url ?? "")) as T;
    case "open_booth_browser": previewOpenBrowser(); return undefined as T;
    case "show_booth_library": previewBrowserAction({ kind: "navigate", url: "https://accounts.booth.pm/library" }); return undefined as T;
    case "browse_booth_history": previewBrowserAction({ kind: args.forward ? "forward" : "back" }); return undefined as T;
    case "import_booth_library": return (await previewLibraryWalk(Boolean(args.incremental))) as T;
    case "close_booth_browser": previewCloseBrowser(); return undefined as T;
    case "cancel_booth_library":
      previewLibraryCancel = true;
      return undefined as T;
    case "booth_accounts":
      return previewAccountsState() as T;
    case "create_booth_account": {
      if (previewAccounts.length >= 5) throw new Error("登録できる BOOTH アカウントは最大 5 件までです");
      const usedColors = new Set(previewAccounts.map((a) => a.color));
      const nextColor =
        (BOOTH_ACCOUNT_COLORS.includes(args.color as BoothAccountColor) ? (args.color as BoothAccountColor) : undefined) ??
        BOOTH_ACCOUNT_COLORS.find((c) => !usedColors.has(c)) ??
        BOOTH_ACCOUNT_COLORS[previewAccounts.length % BOOTH_ACCOUNT_COLORS.length];
      const sortOrder = previewAccounts.reduce((max, a) => Math.max(max, a.sortOrder), -1) + 1;
      const id = `acc_${(Date.now() + sortOrder).toString(16).slice(-12)}`;
      const label = String(args.label ?? "").trim();
      previewAccounts.push({
        id,
        label,
        name: label || `アカウント ${sortOrder + 1}`,
        color: nextColor,
        displayName: "",
        avatarUrl: "",
        isDefault: true,
        libraryWalkComplete: false,
        purchaseHistoryComplete: false,
        lastLibraryImportAt: null,
        lastPurchaseImportAt: null,
        sortOrder,
      });
      previewDefaultAccountId = id;
      emitPreviewAccountsChanged();
      return previewAccountsState() as T;
    }
    case "update_booth_account": {
      const accountId = String(args.accountId ?? "");
      const target = previewAccounts.find((a) => a.id === accountId);
      if (!target) throw new Error("BOOTH アカウントが見つかりません");
      if (args.label !== undefined) target.label = String(args.label ?? "").trim();
      if (args.color !== undefined && BOOTH_ACCOUNT_COLORS.includes(args.color as BoothAccountColor)) {
        target.color = args.color as BoothAccountColor;
      }
      emitPreviewAccountsChanged();
      return previewAccountsState() as T;
    }
    case "set_default_booth_account": {
      const accountId = String(args.accountId ?? "");
      if (!previewAccounts.some((a) => a.id === accountId)) throw new Error("BOOTH アカウントが見つかりません");
      previewDefaultAccountId = accountId;
      emitPreviewAccountsChanged();
      return previewAccountsState() as T;
    }
    case "delete_booth_account": {
      const accountId = String(args.accountId ?? "");
      if (previewAccounts.length <= 1) throw new Error("最後の BOOTH アカウントは削除できません");
      const index = previewAccounts.findIndex((a) => a.id === accountId);
      if (index < 0) throw new Error("BOOTH アカウントが見つかりません");
      previewAccounts.splice(index, 1);
      previewLoggedInAccounts.delete(accountId);
      if (previewDefaultAccountId === accountId) previewDefaultAccountId = previewAccounts[0].id;
      emitPreviewAccountsChanged();
      return previewAccountsState() as T;
    }
    case "clear_booth_session": {
      const clearAll = args.all === true;
      const targetId =
        typeof args.accountId === "string" && args.accountId.trim()
          ? args.accountId.trim()
          : previewDefaultAccountId;
      for (const acc of previewAccounts) {
        if (!clearAll && acc.id !== targetId) continue;
        acc.displayName = "";
        acc.avatarUrl = "";
        acc.libraryWalkComplete = false;
        acc.purchaseHistoryComplete = false;
        previewLoggedInAccounts.delete(acc.id);
      }
      if (clearAll || targetId === "default") {
        previewBoothLoggedIn = false;
      }
      if (clearAll || previewLoggedInAccounts.size === 0) {
        previewAccountUnknown = false;
        previewSessionStored = false;
      }
      emitPreviewAccountsChanged();
      return undefined as T;
    }
    case "booth_session_stored": return (previewSessionStored || store.settings.builtinBrowser) as T;
    case "cache_product_preview": {
      const boothId = String(args.boothId ?? "");
      if (!/^\d{4,12}$/.test(boothId)) throw new Error("商品IDが不正です");
      const item = store.products.find((row) => row.boothId === boothId);
      if (!item) return null as T;
      if (item.isAdult && (!store.settings.showAdultImages || args.reveal !== true)) return null as T;
      if (!item.thumbnailUrl) return null as T;
      const hit = previewImageCache.get(boothId);
      if (hit) return hit as T;
      if (args.download !== true) return null as T;
      previewImageCache.set(boothId, item.thumbnailUrl);
      return item.thumbnailUrl as T;
    }
    case "import_booth_page":
    case "cache_thumbnails":
    case "route_staged_download":
      desktopOnly();
    case "take_extension_route": return null as T;
    case "take_extension_unity_open": return null as T;
    case "browser_auto_pending": return [] as T;
    case "browser_auto_finish": return undefined as T;
    case "list_staged_downloads":
      // 見本: 移せるファイルと、除外した商品のため移せないファイル。
      return [
        { path: "/見本/Downloads/VRCLibMan/123456/outfit_v2.zip", boothId: "123456", filename: "outfit_v2.zip", title: "見本の衣装", reason: "ライブラリへ移せます", ready: true },
        { path: "/見本/Downloads/VRCLibMan/123457/hair_v2.zip", boothId: "123457", filename: "hair_v2.zip", title: "見本の髪", reason: "自動整理がオフのため、ここに残っています", ready: true },
        { path: "/見本/Downloads/VRCLibMan/999999/extra.zip", boothId: "999999", filename: "extra.zip", title: null, reason: "この商品は除外されています", ready: false },
      ] as T;
    case "list_directory":
      return previewListDirectory(
        String(args.path ?? ""),
        store.settings.libraryFolder,
        store.settings.remoteLibraryFolder,
      ) as T;
    case "list_zip_entries":
      return previewListZip(String(args.path ?? ""), store.settings.libraryFolder, store.settings.remoteLibraryFolder) as T;
    default: {
      const purchase = await previewPurchaseDispatch(command, args, {
        builtinBrowser: store.settings.builtinBrowser,
        emitProgress: emitPreviewProgress,
      });
      if (purchase.handled) return purchase.value as T;
      throw new Error(`未対応の操作です: ${command}`);
    }
  }
}
