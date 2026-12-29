export type Category = "avatar" | "outfit" | "hair" | "accessory" | "texture" | "gimmick" | "world" | "other";

export const CATEGORY_LABEL: Record<string, string> = {
  avatar: "アバター",
  outfit: "衣装",
  hair: "髪",
  accessory: "アクセサリ",
  texture: "テクスチャ",
  gimmick: "ギミック",
  world: "ワールド",
  other: "その他",
  uncategorized: "未分類",
};

export const CATEGORIES: Category[] = ["avatar", "outfit", "hair", "accessory", "texture", "gimmick", "world", "other"];

export const ASSET_GENRES = ["outfit", "shoes_socks", "hair", "accessory", "head_ears_tail", "makeup_skin", "eye_texture", "expression_animation", "pose", "gimmick", "particle_effect", "shader", "tool_editor", "other"] as const;
export const WORLD_GENRES = ["world", "furniture_props", "world_gimmick", "texture_material", "skybox", "lighting_postprocess", "world_shader", "building_terrain", "audio_bgm", "tool_other"] as const;
export const GENRE_LABEL: Record<string, string> = {
  outfit: "衣装", shoes_socks: "靴・靴下", hair: "髪型", accessory: "アクセサリ", head_ears_tail: "頭・耳・しっぽ", makeup_skin: "メイク・肌テクスチャ", eye_texture: "アイテクスチャ", expression_animation: "表情・アニメーション", pose: "ポーズ", gimmick: "ギミック", particle_effect: "パーティクル・エフェクト", shader: "シェーダー", tool_editor: "ツール・エディタ拡張", other: "その他", world: "ワールド本体", furniture_props: "家具・小物（ベッドなど）", world_gimmick: "ワールドギミック（Udon）", texture_material: "テクスチャ置換・マテリアル", skybox: "Skybox", lighting_postprocess: "ライティング・ポストプロセス", world_shader: "ワールド用シェーダー", building_terrain: "建物・地形パーツ", audio_bgm: "音・BGM", tool_other: "ツール・その他", unset: "ジャンル未設定", free: "無料",
};
/** Route / query key for products whose genre is missing or belongs to the other kind. Same as genre::UNSET in Rust. */
export const GENRE_UNSET = "unset";
/** Browse key for free products that are not on disk. Same as genre::FREE in Rust. Not a stored genre. */
export const GENRE_FREE = "free";
export function genresForCategory(category: Category | string): readonly string[] { return category === "world" ? WORLD_GENRES : ASSET_GENRES; }
export type GenreKind = "asset" | "world";
export function genresForKind(kind: GenreKind): readonly string[] { return kind === "world" ? WORLD_GENRES : ASSET_GENRES; }

export interface GenreProducts {
  items: ItemView[];
  counts: Record<string, number>;
  total: number;
}

export interface AvatarCard {
  id: string;
  displayName: string;
  baseBody: string | null;
  baseBodyName: string | null;
  aliases: string[];
  isBuiltin: boolean;
  isPlaceholder: boolean;
  owned: boolean;
  thumbnailPath: string | null;
  thumbnailUrl: string | null;
  outfitCount: number;
  hairCount: number;
  gimmickCount: number;
  genericCount: number;
}

export interface FileBrief {
  path: string;
  filename: string;
  isDir: boolean;
  size: number;
  matchScore: number;
}

export type FilePlace = "local" | "remote" | "missing";

export interface VariationView {
  name: string;
  owned: boolean;
}

export interface DownloadView {
  variation: string;
  filename: string;
  sizeBytes: number | null;
  state: FilePlace;
  localPath: string | null;
  remotePath: string | null;
  downloadableId?: string | null;
  accountId?: string | null;
  accountColor?: BoothAccountColor | null;
  accountName?: string | null;
  isNew?: boolean;
  superseded?: boolean;
}

export interface RemoteProductProbe {
  boothId: string;
  remoteChecked: boolean;
  remoteReachable: boolean;
  downloads: DownloadView[];
}

export interface AvatarLink {
  id: string;
  displayName: string;
}

export interface ItemView {
  purchasedEditions: PurchasedEditions;
  /** 「対応版未設定」の印を出すか（Rust が決める）。対応先があって、買った対応版を判定できないときだけ。 */
  editionUnset: boolean;
  /** 対応先として登録されているアバター（所持アバター先頭・表示名順）。 */
  compatibleAvatars?: AvatarLink[];
  boothId: string;
  title: string;
  shop: string;
  url: string;
  descriptionSnippet: string;
  thumbnailUrl: string | null;
  thumbnailPath: string | null;
  category: Category | null;
  genre: string | null;
  /** Both category and genre were locked by a manual placement. */
  classificationPinned: boolean;
  isGeneric: boolean;
  confidence: number | null;
  viaBaseBody: boolean;
  localFiles: FileBrief[];
  localFileCount: number;
  variations: VariationView[];
  downloads: DownloadView[];
  isFree: boolean;
  isAdult: boolean;
  /** Library badge「非公開」. Distinct from 公開終了. */
  unpublished: boolean;
  /** 購入履歴に、贈ったギフトでない注文として載っている。ファイル情報が無ければ「購入したファイルを読み込む」を出す。 */
  purchased: boolean;
  /** 購入完了だけを記録し、ギフトかどうかをまだ確かめていない注文に載っている。無料配布を探す操作は出さない。 */
  purchaseUnverified: boolean;
  remoteConfigured: boolean;
  remoteChecked: boolean;
  remoteReachable: boolean;
}

export interface Section {
  category: string;
  items: ItemView[];
}

export interface Sibling {
  id: string;
  displayName: string;
}

export interface AvatarDetail {
  id: string;
  displayName: string;
  baseBody: string | null;
  baseBodyName: string | null;
  baseBodyNote: string | null;
  aliases: string[];
  isBuiltin: boolean;
  isPlaceholder: boolean;
  owned: boolean;
  thumbnailUrl: string | null;
  thumbnailPath: string | null;
  /** カスタムのヒーロー画像だけ。未指定は null で、サムネイルへフォールバックする。 */
  heroImagePath: string | null;
  /** 同じパスのまま差し替えても画面が気付けるよう、ファイルの更新時刻を持つ。 */
  heroImageVersion: number | null;
  siblings: Sibling[];
  ownedProducts: ItemView[];
  sections: Section[];
  genericItems: ItemView[];
  unsupportedOutfits: ItemView[];
  unsetEditionItems: ItemView[];
}

export interface PurchasedEditions { mode: "auto" | "specific" | "all" | "unknown"; avatarIds: string[]; }

export interface ProductEditView {
  purchasedEditions: PurchasedEditions;
  boothId: string;
  title: string;
  shop: string;
  url: string;
  thumbnailUrl: string | null;
  thumbnailPath: string | null;
  category: Category | null;
  genre: string | null;
  /** ジャンルを手で固定している。false のときは「自動」で決まったジャンル。 */
  genreLocked: boolean;
  isGeneric: boolean;
  linkedAvatarIds: string[];
}

export interface UnlinkedFile {
  path: string;
  filename: string;
  isDir: boolean;
  size: number;
  matchScore: number;
  candidateProductId: string | null;
  candidateTitle: string | null;
}

export interface UnlinkedFilesPage {
  total: number;
  files: UnlinkedFile[];
}

export interface ClassificationRunView {
  id: number;
  startedAt: string;
  kind: string;
  classifier: string;
  note: string | null;
  changedCount: number;
}

export interface ClassificationRunPage {
  total: number;
  runs: ClassificationRunView[];
}

export interface ClassificationLink {
  id: string;
  name: string;
}

export interface ClassificationEntry {
  id: number;
  runId: number;
  startedAt: string;
  kind: string;
  classifier: string;
  boothId: string;
  title: string | null;
  beforeCategory: string | null;
  afterCategory: string | null;
  beforeLinks: ClassificationLink[];
  afterLinks: ClassificationLink[];
  confidence: number | null;
  unresolvedNames: string[];
  undone: boolean;
  /** 元に戻せない理由。null なら戻せる。 */
  undoBlocked: string | null;
}

export interface UnresolvedNameCount {
  name: string;
  productCount: number;
}

export interface ProductOption {
  boothId: string;
  title: string;
  shop: string;
  category: Category | null;
}

export interface AvatarRecord {
  id: string;
  displayName: string;
  baseBody: string | null;
  aliases: string[];
  isBuiltin: boolean;
  owned: boolean;
  notes: string;
}

export interface BaseBody {
  id: string;
  displayName: string;
  note: string;
}

export interface Knowledge {
  avatars: AvatarRecord[];
  baseBodies: BaseBody[];
}

export interface ExtensionLink {
  token: string;
  port: number;
  listening: boolean;
  error: string | null;
}

/** アプリが用意した拡張機能のフォルダ。版は拡張の manifest.json のもの。 */
export interface ExtensionPackage {
  path: string;
  bundledVersion: string | null;
  installedVersion: string | null;
  upToDate: boolean;
}

/** 拡張のサイドパネルから「Unityで開く」を頼まれたファイル。 */
export interface ExtensionUnityOpen {
  path: string;
  boothId: string;
}

export type BoothImportMode = "extension" | "browser" | "both";

export interface ImportReceipt {
  at: string;
  products: number;
  inserted: number;
  updated: number;
  unchanged: number;
  skipped: number;
}

export interface IntegrationStatus {
  mode: BoothImportMode;
  paired: boolean;
  extensionBridgeConnected?: boolean;
  libraryComplete?: boolean;
  expectedExtensionVersion: string;
  extensionVersion: string | null;
  extensionSource?: "manual" | "chromeWebStore" | null;
  extensionLastSeenAt: string | null;
  extensionImport: ImportReceipt | null;
  browserImport: ImportReceipt | null;
}

export type ExtractTarget = "unclassified" | "stale" | "all";

export interface ClassificationStatus {
  classifierVersion: number;
  staleCount: number;
}

export interface Settings {
  confidenceThreshold: number;
  localHistoryDefaultRoot: string;
  libraryFolder: string;
  builtinBrowser: boolean;
  /** 内蔵ブラウザの強制ダークモード。背景と文字だけを暗くし、画像・動画・キャンバスは元の色のまま。既定はオフ。 */
  browserForceDark: boolean;
  browserAutoRegister: boolean;
  boothLinkTarget: "external" | "builtin";
  remoteLibraryFolder: string;
  remoteAutoSync: boolean;
  routeDownloads: boolean;
  /** 実行環境が常駐とログイン起動を利用できるか。設定では変更しない。 */
  backgroundSupported: boolean;
  /** Windows 版のみ。セキュリティ製品の検査可否は検査時に確認する。 */
  importConfirmation: "strict" | "standard" | "minimal";
  windowsAvScanSupported: boolean;
  windowsAvScan: boolean;
  backgroundMode: boolean;
  launchAtLogin: boolean;
  classificationDismissedVersion: number;
  uiRailWidth: number;
  /** 左サイドバーをアイコンだけの細い列にする。幅 uiRailWidth は開いたときの値として残す。 */
  uiRailCollapsed: boolean;
  uiGenreWidth: number;
  /** The genre column shows icons only. */
  uiGenreCollapsed: boolean;
  /** プロジェクト一覧の表示形式（list | card）。既定は list。 */
  uiProjectsView: "list" | "card";
  /** アセットとワールドの大きい画像欄。列幅と同じく設定に残す。 */
  previewPane: boolean;
  previewPaneWidth: number;
  /** アバター詳細のヒーロー。large | small | off（旧デザイン）。既定は small。 */
  avatarHero: "large" | "small" | "off";
  showAdultImages: boolean;
  /** 右パネルのタブの種類と並び、選択中の位置（JSON）。URL は含めない。開閉は previewPane、幅は previewPaneWidth を引き継ぐ。 */
  rightPanelTabs: string;
  /** サイドバーの「よく使うアバター」に入れたアバターの id。追加した順。 */
  sidebarAvatars: string[];
  checkUpdateOnStartup: boolean;
  startupUpdateNotice: boolean;
  uiUpdateDismissedVersion: string;
}

export interface RemoteSyncStatus {
  running: boolean;
  copied: number;
  /** リモートの同じ場所に既にあったファイル（記録済みで残っている、または同じ名前・同じ大きさ）。 */
  skipped: number;
  /** コピー済みと記録したが、リモートの元の場所に無いファイル。自動ではコピーし直さない。 */
  missing: number;
  /** missing の最初の 20 件（商品ID/ファイル名）。 */
  missingFiles: string[];
  /** 同じ名前で大きさの違うファイルがリモートにあり、コピーしなかったもの。記録しないので次の確認でまた見る。 */
  conflicts: number;
  conflictFiles: { file: string; localSize: number; remoteSize: number }[];
  /** 登録した手元のファイルが見つからず、コピーできなかったもの。 */
  sourceMissing: number;
  sourceMissingFiles: string[];
  /** コピーに失敗したもの。1 件ずつの理由を持つ。 */
  failed: number;
  failures: { file: string; error: string }[];
  lastCompletedAt: string | null;
  /** 確認全体の問題（リモートのフォルダに届かないなど）。 */
  error: string | null;
}

/** 「リモートへコピー」「ローカルへコピー」の結果。conflict は何も書かず、上書きは確認してから。 */
export interface CopyResult {
  status: "copied" | "already" | "conflict";
  sourceSize: number | null;
  existingSize: number | null;
}

/** 右パネル「ファイル」タブ。読み取り専用の一覧で、書き込み・削除・移動はしない。 */
export type FileEntryKind = "dir" | "file" | "link";

export interface FileEntry {
  name: string;
  kind: FileEntryKind;
  /** バイト数。フォルダとリンクは null。 */
  size: number | null;
  /** 表示だけの補足。`名前（商品名）` のように添える。ディスク上の名前は変えない。 */
  label?: FileLabel;
}

/** ローカル DB の商品名。外部へ送らない。 */
export interface FileLabel {
  title: string;
  /** BOOTH の年齢制限。ライブラリ一覧と同じ「R-18」バッジを出す。 */
  adult: boolean;
  /** 該当商品へジャンプするための商品 ID。 */
  boothId?: string;
}

export interface DirListing {
  /** 解決済みのフォルダ（Windows の \\?\ は付けない）。 */
  path: string;
  parent: string | null;
  /** 設定のライブラリフォルダ。存在するときだけ。 */
  library: string | null;
  /** 設定のリモートライブラリ。応答したときだけ。 */
  remote: string | null;
  insideLibrary: boolean;
  entries: FileEntry[];
  truncated: boolean;
  /** 開いているフォルダ自体が商品フォルダのときの補足。 */
  label?: FileLabel;
}

export interface ZipEntry {
  /** zip 内の / 区切りのパス。展開はしない。 */
  path: string;
  dir: boolean;
  size: number;
  /** パッケージを含まない zip で、Unity に包んで渡せる素材。 */
  unityLoose?: boolean;
}

export interface ZipListing {
  path: string;
  library: string | null;
  remote: string | null;
  entries: ZipEntry[];
  truncated: boolean;
}

export interface StagedDownload {
  path: string;
  boothId: string;
  filename: string;
  /** 商品名（取り込み済みの商品のとき）。 */
  title?: string | null;
  reason: string;
  /** 「移す」を押せば移せるか。false のときは `reason` が移せない理由。 */
  ready: boolean;
}

export interface LibraryStats {
  products: number;
  ownedAvatars: number;
  unextracted: number;
  unlinkedFiles: number;
  /** 商品に結び付いた手元のファイル（スキャンして結び付いたもの、ダウンロード先を記録したもの）。 */
  registeredFiles: number;
}

export interface BrowserDiagnostic {
  path: string;
  text: string;
}

export type BoothAccountColor = "blue" | "amber" | "purple" | "green" | "teal";

export const BOOTH_ACCOUNT_COLORS: readonly BoothAccountColor[] = ["blue", "amber", "purple", "green", "teal"];

export const BOOTH_ACCOUNT_COLOR_LABEL: Record<BoothAccountColor, string> = {
  blue: "青",
  amber: "琥珀",
  purple: "紫",
  green: "緑",
  teal: "青緑",
};

export interface BoothAccountInfo {
  id: string;
  label: string;
  name: string;
  color: BoothAccountColor;
  displayName: string;
  avatarUrl: string;
  isDefault: boolean;
  libraryWalkComplete: boolean;
  purchaseHistoryComplete: boolean;
  lastLibraryImportAt: string | null;
  lastPurchaseImportAt: string | null;
  sortOrder: number;
}

export interface BoothAccountsState {
  defaultAccountId: string;
  accounts: BoothAccountInfo[];
}

export interface BoothAccount {
  loggedIn: boolean;
  displayName: string;
  pixivId: string;
  avatarUrl: string;
}

export interface ImportReport {
  inserted: number;
  updated: number;
  unchanged: number;
  skipped: number;
  variations: number;
  downloads: number;
  unnamedDownloads: number;
  warnings: string[];
}

export interface LibraryWalkReport {
  products: number;
  files: number;
  namedFiles: number;
  unnamedFiles: number;
  pages: number;
  cancelled: boolean;
  notice: string;
  inserted: number;
  updated: number;
  unchanged: number;
  /** 最後まで読めたので、続けて未分類の分類を始めた。 */
  classifying: boolean;
  /** 既知商品で打ち切る差分確認として実行したか。 */
  incremental?: boolean;
  /** 既知商品に当たって途中で停止したか。 */
  stoppedEarly?: boolean;
  /** 差分確認後にスキャンしたファイル件数。 */
  scannedFiles?: number;
  /** 差分確認後のスキャンで結び付いた件数。 */
  linkedFiles?: number;
}

export type PurchaseGroupKind = "avatar" | "generic" | "world" | "unclassified" | "multiple" | "unset";

/** アバター別の枠。`key` は `avatar:<id>`、`generic`、`unclassified`。 */
export interface PurchaseGroup {
  key: string;
  kind: PurchaseGroupKind;
  label: string;
  avatarId: string | null;
  /** アバター本体の購入。 */
  body: boolean;
}

/** アプリの中で購入した商品を開く先。ライブラリにあり、除外しておらず、分類が決まっている商品だけ。 */
export interface PurchaseLibraryLink {
  kind: "asset" | "world" | "avatar";
  avatarId: string | null;
}

export interface PurchaseItemView {
  id: number;
  boothId: string;
  name: string;
  variation: string | null;
  shop: string;
  priceYen: number | null;
  boostYen: number | null;
  amountYen: number | null;
  quantity: number;
  inLibrary: boolean;
  excluded?: boolean;
  uncategorized?: boolean;
  libraryLink: PurchaseLibraryLink | null;
  thumbnailPath: string | null;
  thumbnailUrl: string | null;
  groups: PurchaseGroup[];
  labelIds: number[];
}

export interface PurchaseOrderView {
  orderId: string;
  /** BOOTH の表示どおりの日本時間（`YYYY-MM-DDTHH:MM:SS+09:00`）。詳細を読むまで null のことがある。 */
  orderedAt: string | null;
  recordedAt: string;
  totalYen: number | null;
  gift: boolean;
  giftDetected: boolean;
  giftOverride: boolean | null;
  detailRead: boolean;
  source: string;
  accountId?: string | null;
  accountColor?: BoothAccountColor | null;
  accountName?: string | null;
  title: string;
  items: PurchaseItemView[];
}

export interface PurchaseLabel {
  id: number;
  name: string;
  items: number;
}

export interface PurchaseGroupOption {
  key: string;
  kind: PurchaseGroupKind;
  label: string;
  items: number;
}

export interface PurchaseStatus {
  orders: number;
  items: number;
  pendingDetails: number;
  complete: boolean;
  lastReadAt: string | null;
  showPrices: boolean;
  running: boolean;
}

export interface PurchasePage {
  orders: PurchaseOrderView[];
  total: number;
  offset: number;
  limit: number;
  labels: PurchaseLabel[];
  groups: PurchaseGroupOption[];
  years: number[];
  status: PurchaseStatus;
}

export interface PurchaseQuery {
  query?: string;
  labelId?: number | null;
  group?: string | null;
  gift?: boolean | null;
  year?: number | null;
  offset?: number;
  limit?: number;
}

export interface PurchaseSummaryGroup {
  key: string;
  kind: PurchaseGroupKind;
  label: string;
  avatarId: string | null;
  owned: boolean;
  items: number;
  bodyItems: number;
  amountYen: number;
  unknownAmountItems: number;
  receivedItems: number;
  receivedYen: number;
  receivedUnknownItems: number;
}

export interface PurchaseSummary {
  year: number | null;
  years: number[];
  orders: number;
  items: number;
  totalYen: number;
  unknownAmountItems: number;
  giftItems: number;
  giftYen: number;
  receivedIncluded: boolean;
  receivedItems: number;
  receivedYen: number;
  receivedUnknownItems: number;
  receivedUncheckedItems: number;
  receivedRunning: boolean;
  groups: PurchaseSummaryGroup[];
  showPrices: boolean;
}

export interface GiftPriceReport {
  checked: number;
  unknown: number;
  failed: number;
  notice: string;
}

export interface PurchaseWalkReport {
  pages: number;
  added: number;
  removed: number;
  details: number;
  skippedDetails?: number;
  cancelled: boolean;
  notice: string;
}

export interface ScanReport {
  indexed: number;
  linked: number;
  truncated: boolean;
  root: string;
}

export interface ExtractReport {
  processed: number;
  cancelled: boolean;
  /** BOOTH のカテゴリとタグで決まった件数。 */
  boothSettled: number;
  /** カテゴリとタグで決まらず、タイトルと説明の規則で決めた件数。 */
  ruleFilled: number;
}

export interface CatalogInfo {
  count: number;
  fetchedOn: string;
  upstreamUpdated: string;
  sourceUrl: string;
  termsUrl: string;
  author: string;
  credit: string;
}

export interface CatalogRefresh {
  added: number;
  total: number;
  upstreamUpdated: string;
}

export interface SetupStatus {
  complete: boolean;
}

/** 進捗の状態。省略時は running（古い送り方との互換。`src/progress.ts` の `progressState`）。 */
export type JobProgressState = "running" | "done" | "error" | "cancelled";

/** `job-progress` の中身。決まりは docs/design/README.md#進捗。 */
export interface JobProgress {
  job: string;
  current: number;
  /** 0 は終わりが分からない（不定）。 */
  total: number;
  /** 件数（current / total）を必ず書く。対象の名前は付けてよい。検索語や URL は書かない。 */
  message: string;
  state?: JobProgressState;
  /** true の仕事は上部の帯に出さず、その設定の欄だけで見せる。 */
  background?: boolean;
}

/** 「無料配布のファイルを探す」の結果。保存後の商品のファイル行の数と、見つからなかったときの理由。 */
export interface FreeFilesReport {
  files: number;
  /** 有料・一覧なしのように、失敗ではなく「無かった」とき。何も保存していない。 */
  notice?: string | null;
}

/** 「取得した商品の分類」で最初に選んでおく候補。候補が無いときは kind が null。 */
export interface GenreSuggestion {
  kind: "asset" | "world" | "avatar" | null;
  genre: string | null;
  source: "classified" | "booth" | "rules" | null;
}

export interface BoothFileStatus {
  boothId: string;
  variation: string;
  filename: string;
  phase: "queued" | "receiving" | "moving" | "error" | "done";
  message: string;
  /** 完了時だけ、ライブラリへ移した先の絶対パス。 */
  path?: string | null;
  /** 受け取り中だけ、書いたバイト数。 */
  received?: number | null;
  /** 受け取り中で、大きさが分かるときだけ、全体のバイト数。 */
  total?: number | null;
  /** この受け取りを行った BOOTH アカウント枠 ID と世代。 */
  accountId?: string | null;
  generation?: number | null;
}

export interface ManagedProduct {
  boothId: string;
  title: string;
  shop: string;
  category: Category | null;
  excluded: boolean;
}

export interface SnapshotLink {
  avatarId: string;
  source: string;
}

export interface OwnedAvatarRestore {
  id: string;
  displayName: string;
  aliases: string[];
  owned: boolean;
  removeIfUnused: boolean;
}

export interface ClassificationSnapshot {
  boothId: string;
  category: string | null;
  genre: string | null;
  categoryLocked: boolean;
  genreLocked: boolean;
  userConfirmed: boolean;
  needsReview: boolean;
  linksLocked?: boolean | null;
  links?: SnapshotLink[] | null;
  ownedAvatars?: OwnedAvatarRestore[];
  compatibleAvatars?: string[];
  unresolvedNames?: string[];
  isGeneric?: boolean;
}

export type RegisterOwnedBodyResult =
  | {
      kind: "registered";
      snapshot: ClassificationSnapshot;
      avatarId: string;
      displayName: string;
    }
  | {
      kind: "needsName";
      suggestedName: string;
      candidates: string[];
    };

export interface ProductUpdate {
  purchasedEditions?: PurchasedEditions;
  boothId: string;
  category?: string | null;
  genre?: string | null;
  /** 「自動」に戻す。ジャンルの固定を外し、カテゴリ・タグ・文面から選び直す。genre と同時には送らない。 */
  resetGenre?: boolean;
  isGeneric?: boolean | null;
  avatarIds?: string[] | null;
}

export interface AvatarInput {
  id?: string | null;
  displayName: string;
  baseBody?: string | null;
  aliases: string[];
  notes: string;
}

export interface BrowserBookmark { title: string; url: string; }
export interface BrowserTab {
  id: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  zoomFactor: number;
  /** Which panel or window currently shows this page. Omitted only by older callers. */
  hostId?: string;
  /** BOOTH account slot owning this container tab. */
  accountId?: string;
  accountColor?: BoothAccountColor | null;
  accountName?: string | null;
}
/** Where the browser pages are shown: their own window, the main window's right panel, or nowhere. */
export type BrowserHostKind = "window" | "panel";
/** One open panel or window and the pages that belong to it, in strip order. */
export interface BrowserHostState {
  id: string;
  kind: BrowserHostKind;
  tabIds: string[];
  activeId: string | null;
}
export interface BrowserState {
  /**
   * Increases with every state the app hands out, so an older state can be told apart and dropped
   * (`src/browserStore.ts`). The browser preview leaves it out.
   */
  revision?: number;
  open: boolean;
  tabs: BrowserTab[];
  /** Active page of the focused host. Each host also has `hosts[].activeId`. */
  activeId: string | null;
  hosts: BrowserHostState[];
  bookmarks: BrowserBookmark[];
  busy: boolean;
  /** "panel" when the right panel has pages, otherwise "window" when a separate window does. */
  host: BrowserHostKind | null;
  /** The right panel can host the pages on this OS (Windows). Elsewhere the separate window is used. */
  panelSupported: boolean;
}
/** A rectangle in the main window, in CSS pixels. */
export interface BrowserPanelRect { left: number; top: number; width: number; height: number; }
export type BrowserAction =
  | { kind: "newTab"; url?: string; hostId?: string }
  | { kind: "navigate"; url: string; tabId?: string; hostId?: string }
  | { kind: "selectTab" | "closeTab"; tabId: string }
  | { kind: "back" | "forward" | "reload" | "stop"; tabId?: string; hostId?: string }
  | { kind: "zoom"; action: "in" | "out" | "reset"; tabId?: string; hostId?: string }
  | { kind: "toolbarHeight"; height: number; hostId?: string }
  | { kind: "dock"; area: BrowserPanelRect | null; hostId?: string }
  | { kind: "undock" }
  | { kind: "panelArea"; area: BrowserPanelRect | null; visible: boolean }
  | { kind: "reorderTabs"; hostId: string; tabIds: string[] }
  | { kind: "detachTab"; tabId: string; x: number; y: number }
  | { kind: "dockTab"; tabId: string; index?: number };

export interface AppUpdateStatus {
  revision: number;
  phase: "unavailable" | "idle" | "checking" | "current" | "available" | "downloading" | "ready" | "installing";
  version: string | null;
  notes: string | null;
  downloaded: number;
  total: number | null;
  error: string | null;
  message: string | null;
}

/** "hub"：Unity Hub の記録、"folder"：インストール先のフォルダ、"manual"：「参照…」で指定 */
export type UnityEditorSource = "hub" | "folder" | "manual";

export interface UnityEditor {
  /** 例：2022.3.22f1。パスから読めないときは空文字 */
  version: string;
  path: string;
  source: UnityEditorSource;
}

/** Unity のエディタ拡張（Rust の `unity_bridge::UnityBridgeStatus`）。 */
export interface UnityBridgeStatus {
  enabled: boolean;
  /** アップロード時に Unity 拡張からプロジェクトサムネイルを自動取得するか（既定オフ） */
  autoThumb: boolean;
  /** ALCOM のユーザーパッケージに足すフォルダ。オフ・用意できないときは空文字 */
  folder: string;
  /** 同梱したエディタ拡張の版（アプリと同じ） */
  version: string;
  error?: string;
}

/** AI エージェントからの BOOTH ダウンロードの許可段階。 */
export type DownloadPermission = "off" | "ask" | "auto";

/** AI エージェントに許可する操作ごとの権限。 */
export interface McpPermissions {
  /** ライブラリの閲覧（検索・アバター一覧・対応アセット） */
  allowLibrary: boolean;
  /** 手元ファイル・パスの閲覧（保存パスと zip の中身） */
  allowFiles: boolean;
  /** Unity プロジェクト情報の閲覧（導入済み・未導入の確認） */
  allowUnityProject: boolean;
  /** BOOTH からの 1 ファイルダウンロード（許可しない / 確認してから / 確認なし） */
  download: DownloadPermission;
  /** Unity へのインポート（Import 画面へ渡す） */
  allowUnityImport: boolean;
  /** R-18（年齢制限のある商品）を閲覧対象に含める */
  includeAdult: boolean;
}

/** AI エージェント連携（MCP）の設定。 */
export interface McpStatus {
  enabled: boolean;
  permissions: McpPermissions;
  /** エージェントの MCP 設定に書く実行ファイル。分からないときは空文字 */
  command: string;
}

/** AI エージェントごとの設定と SKILL の状態。 */
export interface AgentClient {
  id: string;
  label: string;
  /** その PC に入っているらしい */
  installed: boolean;
  /** この PC で書いて動きを確かめた */
  verified: boolean;
  /** アプリが書ける（false は手動だけ） */
  automatic: boolean;
  config: "none" | "current" | "otherPath" | "unreadable" | "manual" | "unknown";
  skill: "unsupported" | "none" | "current" | "outdated" | "foreign";
  configPath: string;
  manual: string;
  note: string;
}

export interface AgentChange {
  label: string;
  changed: string[];
  backups: string[];
}

export interface UnityStatus {
  editors: UnityEditor[];
  /** 保存している既定の Unity。未設定なら空文字 */
  selectedPath: string;
  /** 保存したパスに Unity 本体が見つからない */
  selectedMissing: boolean;
  hubFound: boolean;
  searched: string[];
}

/** 「Unityで開く」: zip か .unitypackage の中の Unity パッケージ。展開せずに読んだ一覧。 */
export interface UnityPackageEntry {
  /** zip 内のパス（`/` 区切り）。単体の .unitypackage では空文字 */
  entry: string;
  name: string;
  size: number;
}

export interface UnityPackageList {
  path: string;
  /** "loose" は mp3・png などの単体のファイル。Unity パッケージに包んで渡す */
  kind: "zip" | "package" | "loose" | "looseZip";
  packages: UnityPackageEntry[];
  truncated: boolean;
  /** 素材が Unity に入る場所。looseZip は末尾が / のフォルダ。 */
  destination?: string;
}

/** 検査結果による受け渡しの扱い。proceed のみ追加確認なしで渡せる。stop は選択不可。 */
export type UnityPackageAction = "proceed" | "review" | "stop";
export type UnityPackageLevel = "info" | "notice" | "high";
export type UnityPackageCoverage = "complete" | "partial";
export type UnityAvScan =
  | "disabled" | "unsupported" | "noTargets"
  | "clean" | "notDetected" | "review" | "detected" | "blocked"
  | "partial" | "unavailable";

/** 準備時の事前検査で見つかった所見。ファイル由来の文字列はテキストとしてのみ表示する。 */
export interface UnityPackageFinding {
  kind: string;
  label: string;
  count: number;
  paths: string[];
  review: boolean;
}

/** 準備・検査済みの Unity パッケージ。実体パスは画面へ返さない。 */
export interface PreparedUnityPackage {
  name: string;
  size: number;
  action: UnityPackageAction;
  level: UnityPackageLevel;
  coverage: UnityPackageCoverage;
  avScan: UnityAvScan;
  reason: string;
  findings: UnityPackageFinding[];
}

export interface InspectionEntry {
  id: string;
  checked: number;
  report: PreparedUnityPackage;
  comparable: boolean;
  changes: string[] | null;
}

export interface InspectionPage {
  state: "missing" | "outdated" | "ready" | "empty" | "limit" | "timeout" | "unlisted" | "failed";
  freshness: "available" | "changed" | "offline";
  checked: number;
  total: number;
  items: InspectionEntry[];
  previous: InspectionEntry[];
}

/** `prepare_unity_packages` の応答。受け渡しはこの `operationId` と 0 始まりの番号で行う。 */
export interface PreparedUnityPackages {
  skipReview?: boolean;
  operationId: string;
  packages: PreparedUnityPackage[];
}

/** マイセットの一括 Import 計画における商品ごとの状態（Rust の `plan_asset_set_import`）。 */
export type AssetSetImportStatus = "installed" | "ready" | "missing" | "unknown" | "review";

export interface AssetSetImportEntry {
  /** 書庫内のパス（`/` 区切り）。単体の `.unitypackage` では空文字。 */
  entry: string;
  name: string;
  selected: boolean;
}

export interface AssetSetImportFile {
  /** Rust が実行環境のファイル規則で照合したキー。送信には元の path を使う。 */
  pathKey?: string;
  path: string;
  name: string;
  entries: AssetSetImportEntry[];
}

export interface AssetSetImportItem {
  boothId: string;
  title: string;
  status: AssetSetImportStatus;
  reason: string;
  files: AssetSetImportFile[];
}

export interface AssetSetImportPlan {
  items: AssetSetImportItem[];
  projectName: string | null;
}

export interface AssetSetImportPrepareFile {
  boothId: string;
  path: string;
  entries: string[];
}

export interface UnityLaunchResult {
  /** 先頭から渡し終えた件数 */
  launched: number;
  /** Unity の処理中、または渡したパッケージの完了確認待ち */
  waiting: boolean;
}

/** "unity" は設定の既定 Unity で -openfile、"system" は OS の関連付け */
export type UnityLaunchMode = "unity" | "system";

/** 起動中の Unity エディタの窓（プロジェクトごと）。Windows だけ並ぶ */
export interface UnityInstance {
  /** 窓の番号。渡すときに pid と一緒に返す */
  window: string;
  pid: number;
  project: string;
  /** 開いているシーン。読めなければ空文字 */
  scene: string;
  /** 例：2022.3.22f1。読めなければ空文字 */
  version: string;
  /** エディタ本体のパス。読めなければ空文字 */
  editorPath: string;
}

/** 渡す先として選んだ Unity の窓 */
export interface UnityTarget {
  window: string;
  pid: number;
}

/** Unity プロジェクト（docs/unity-projects.md）。フォルダは読むだけ */
export interface UnityProject {
  /** パスから決めた 16 桁の 16 進 */
  id: string;
  /** フォルダ名 */
  name: string;
  path: string;
  /** missing: プロジェクトのフォルダが無い。timeout: 読めなかった */
  state: "ok" | "missing" | "timeout";
  /** 例：2022.3.22f1。読めなければ空文字 */
  version: string;
  kind: "avatar" | "world" | "unknown";
  packages: { name: string; version: string }[];
  /** alcom: ALCOM / VCC の一覧。manual: 手で足した。linked: 結び付けたときに覚えた */
  source: "alcom" | "manual" | "linked";
  hidden: boolean;
  /** maybe: 同じ名前と版のプロジェクトがほかにもある。unknown: 調べられない OS */
  running: "open" | "maybe" | "closed" | "unknown";
  /** プロジェクトと同じ版の Unity が見つかった */
  editorAvailable: boolean;
  avatars: { id: string; name: string }[];
  /** Assets の更新日時（UNIX 秒） */
  modified: number | null;
  /** プロジェクト専用のサムネイル（project_thumbs）。無ければ null */
  thumbnailPath?: string | null;
  /** サムネイルの更新時刻（UNIX ミリ秒） */
  thumbnailVersion?: number | null;
  /** サムネイルの出どころ（manual: アプリの画面で選んだ / unity_manual: Unity 窓の「サムネを撮影」 / unity: Unity 拡張が自動で取得） */
  thumbnailSource?: "manual" | "unity" | "unity_manual" | null;
  /** 調べ済みの導入済み・一部導入済みの商品数。未調査・古い結果のときは null */
  installedCount?: number | null;
  /** Unity エディタ拡張の登録があるか。参照先の修復が必要な場合も true */
  bridgeInstalled?: boolean;
  /** 同梱の Unity エディタ拡張の参照先が別の環境のままになっている */
  bridgeNeedsRepair?: boolean;
}

export interface UnityProjectList {
  projects: UnityProject[];
  alcomFound: boolean;
  alcomPath: string;
}

export interface BulkInstallBridgeResult {
  list: UnityProjectList;
  added: number;
  failed: { name: string; error: string }[];
}

/**
 * 導入済みの判定（Rust の `unity_index::verdict`）。installed: 固有のファイルの 80% 以上。
 * partial: 5% 以上。missing: それ未満。unknown: 固有のファイルが無い。bundled: VPM パッケージの同梱版。
 */
export type InstallVerdict = "installed" | "partial" | "missing" | "unknown" | "bundled";

export interface PackageInstall {
  /** zip の中のパスか、単体のファイル名 */
  name: string;
  sourcePath: string;
  verdict: InstallVerdict;
  uniqueTotal: number;
  uniqueMatched: number;
  /** 同梱版のとき、その持ち主の VPM パッケージ */
  bundledWith?: string;
  /** 同じ商品の導入済みのパッケージが 2 つ以上あるとき、大きさがいちばん合うもの */
  closest: boolean;
  /** unitypackage の無い zip の単体のファイル（png・fbx など）を、名前と大きさで照らした */
  loose: boolean;
}

export interface ProjectProduct {
  boothId: string;
  title: string;
  thumbnailPath: string | null;
  thumbnailUrl: string | null;
  category: string | null;
  /** アプリの中で開く先（購入履歴と同じ規則）。無ければリンクしない */
  link: { kind: "asset" | "world" | "avatar"; avatarId: string | null } | null;
  verdict: InstallVerdict;
  packages: PackageInstall[];
  /** 入っている版の見込み（Rust の `unity_index::version_report`）。言えることが無ければ無い */
  version?: VersionNote;
  /** マテリアル・プレハブなどで、配布物と大きさの違う数 */
  adjusted: number;
}

/**
 * older: 手元の古いファイルと同じ版で、同じバリエーションに新しいファイルがある。
 * differs: 手元のどの版とも大きさの違うテクスチャ・モデルなどが files 個ある（versions は比べたファイルの数）。
 */
export type VersionNote = { kind: "older"; newer: string } | { kind: "differs"; files: number; versions: number };

export interface ProjectContents {
  /** 調べた日時（UNIX 秒）。まだ調べていなければ null */
  scannedAt: number | null;
  /** 最後まで歩けた。途中までのときは「入っていない」と言わない */
  complete: boolean;
  /** 調べたあとに索引が変わった */
  stale: boolean;
  products: ProjectProduct[];
  /** 歩いた VPM パッケージの読みやすい名前（jp.lilxyzw.liltoon → lilToon） */
  packageNames: Record<string, string>;
}

export interface ProductInstallPlace {
  projectId: string;
  name: string;
  verdict: InstallVerdict;
}

/** 渡す先のプロジェクトに足りないもの（Rust の `PackageNeedView`、段階 3） */
export interface PackageNeed {
  /** "vpm" は ALCOM で足すパッケージ、"vpmVersion" は入っているが入っている版にそのファイルが無い、"product" はライブラリのほかの商品 */
  kind: "vpm" | "vpmVersion" | "product";
  /** 見せる名前（VPM は displayName、商品は題） */
  name: string;
  /** VPM パッケージの名前（jp.lilxyzw.liltoon） */
  package?: string;
  boothId?: string;
}

/** 「Unityで開く」の前の確かめ（Rust の `unity_package_check`）。言うことが無ければ null */
export interface PackageCheck {
  projectId: string;
  projectName: string;
  /** その商品がもう入っている（前に調べた結果） */
  installed: boolean;
  missing: PackageNeed[];
  /** 選んだもののうち、渡す先に同じ VPM パッケージが入っている同梱版 */
  bundled: { entry: string; name: string }[];
}

/** プロジェクトの「まだ入っていない対応アセット」（Rust の `project_suggestions`） */
export interface ProjectSuggestions {
  /** 調べたことがある。無ければ候補を出さない */
  scanned: boolean;
  /** 結び付けたアバターに対応していて、入っていないと分かった商品。手元にファイルがある順 */
  items: ItemView[];
}

export interface AssetUpdateRow {
  revision: number;
  candidateKey?: string | null;
  boothId: string;
  title: string;
  enabled: boolean;
  checkedAt: string | null;
  error: string | null;
  changes: string[];
}
export interface AssetUpdateStatus {
  automatic: boolean;
  allProducts: boolean;
  totalProducts: number;
  running: boolean;
  progress?: { done: number; total: number } | null;
  rows: AssetUpdateRow[];
}
export interface AssetUpdateFile { downloadableId: string | null; variation: string; filename: string }
export interface AssetUpdateRecord {
  boothId: string;
  detectedAt: string;
  source: "library" | "public";
  descriptionChanged: boolean;
  removed: AssetUpdateFile[];
  added: AssetUpdateFile[];
}
export interface AssetUpdateConfigure {
  allProducts?: boolean;
  automatic?: boolean;
  boothId?: string;
  enabled?: boolean;
  acknowledge?: boolean;
}

/** Rust の `view::UpdateTarget`。消えていたファイルの代わりに受け取るファイル。 */
export interface AssetUpdateTarget {
  boothId: string;
  variation: string;
  filename: string;
  title: string;
  accountId?: string | null;
  downloadableId?: string | null;
  generation?: number | null;
}
