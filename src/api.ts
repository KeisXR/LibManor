import type { AssetSet, AvatarPortrait, AvatarSetDraft, AvatarSetSelection, SavedAvatarList, SetAction, SetDiff, SetMutation } from "./assetSetTypes";
import { Channel, invoke } from "@tauri-apps/api/core";
import { readWithTimeout } from "./ipcRecovery";
import { createPanelReporter } from "./panelReporter";
import type {
  AppUpdateStatus,
  AssetUpdateStatus,
  AssetUpdateRecord,
  AssetUpdateConfigure,
  AssetUpdateTarget,
  AvatarCard,
  BrowserState,
  BrowserAction,
  ManagedProduct,
  BoothImportMode,
  IntegrationStatus,
  AvatarDetail,
  AvatarInput,
  CatalogInfo,
  CatalogRefresh,
  ExtractReport,
  ExtractTarget,
  ClassificationStatus,
  ClassificationSnapshot,
  RegisterOwnedBodyResult,
  ExtensionLink,
  ExtensionPackage,
  ExtensionUnityOpen,
  BrowserDiagnostic,
  BoothAccount,
  BoothAccountColor,
  BoothAccountsState,
  ImportReport,
  LibraryWalkReport,
  PurchaseLabel,
  PurchasePage,
  PurchaseQuery,
  PurchaseStatus,
  PurchaseSummary,
  GiftPriceReport,
  PurchaseWalkReport,
  BoothFileStatus,
  FreeFilesReport,
  GenreSuggestion,
  JobProgress,
  Knowledge,
  LibraryStats,
  SetupStatus,
  ProductOption,
  ProductUpdate,
  ProductEditView,
  PurchaseLibraryLink,
  UnlinkedFilesPage,
  ClassificationRunPage,
  ClassificationEntry,
  UnresolvedNameCount,
  ScanReport,
  Settings,
  RemoteSyncStatus,
  CopyResult,
  StagedDownload,
  DirListing,
  ZipListing,
  ItemView,
  GenreKind,
  GenreProducts,
  UnityStatus,
  McpPermissions,
  McpStatus,
  UnityBridgeStatus,
  AgentClient,
  AgentChange,
  UnityPackageList,
  InspectionPage,
  PreparedUnityPackages,
  AssetSetImportPlan,
  AssetSetImportPrepareFile,
  UnityLaunchResult,
  UnityLaunchMode,
  UnityInstance,
  UnityTarget,
  UnityProject,
  UnityProjectList,
  BulkInstallBridgeResult,
  ProjectContents,
  PackageCheck,
  ProductInstallPlace,
  ProjectSuggestions,
} from "./types";
import type {
  HistoryFolderSize,
  LocalHistoryCapacityView,
  LocalHistoryCaptureResult,
  LocalHistoryDiffReply,
  LocalHistoryExportPlanView,
  LocalHistoryInitPreview,
  LocalHistoryUnityExtension,
  LocalHistoryPointView,
  LocalHistoryPointsReply,
  LocalHistoryRecoveryStatus,
  LocalHistoryStartResult,
  LocalHistoryStatus,
  LocalHistoryStoresReply,
  LocalHistoryStoreSummary,
  LocalHistoryTrackedReply,
  TrackedProjectRecord,
} from "./localHistory";
import {
  toVisualSettingsWirePatch,
  type VisualAvatarSummary,
  type VisualCacheClearResult,
  type VisualCompareReply,
  type VisualSettings,
  type VisualStorageBreakdown,
  type VisualTimelineItem,
  type VisualTimelineReply,
  type VisualUpdateAvatarOptions,
} from "./localHistoryVisuals";
import type {
  ProjectSyncEnvironment,
  ProjectSyncPairOutcome,
  ProjectSyncStatus,
  ProjectSyncTokenState,
} from "./projectSync";
import type {
  ProjectSyncCloneOutcome,
  ProjectSyncEngineSettings,
  ProjectSyncLaunchOutcome,
  ProjectSyncMutation,
  ProjectSyncNotice,
  ProjectSyncOnboardChoices,
  ProjectSyncOnboardReport,
  ProjectSyncPlanView,
  ProjectSyncRegistry,
  ProjectSyncServerView,
  ProjectSyncSessionLock,
  ProjectSyncSnapshot,
  ProjectSyncSwitched,
  ProjectSyncSwitchOff,
  ProjectSyncSwitchOn,
} from "./projectSyncProjects";
import type {
  ProjectSyncChoice,
  ProjectSyncConflictView,
  ProjectSyncEngineReport,
  ProjectSyncHistory,
  ProjectSyncRecoverView,
  ProjectSyncRestorePlan,
  ProjectSyncRestoreReport,
} from "./projectSyncResolve";
import type { ProjectSyncProgressEvent } from "./projectSyncProgress";
import type {
  ProjectSyncNameChoice,
  ProjectSyncNameRepairPlan,
  ProjectSyncNameRepairReport,
} from "./projectSyncNames";

export type ClassificationFeedbackScope = "other" | "unclassified" | "both";

const CLASSIFICATION_FEEDBACK_FILENAME = "vrclibman-classification-feedback.json";

export async function appVersion(): Promise<string> {
  if (isTauri()) {
    const { getVersion } = await import("@tauri-apps/api/app");
    return getVersion();
  }
  return (await import("../package.json")).version;
}

export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

const assetUpdateBus = new EventTarget();

/**
 * The update-check targets changed in this window (settings, the update log). The Rust side
 * sends no event for a configuration change, so the sidebar button listens here instead of
 * reading the status again on every page change.
 */
export function notifyAssetUpdatesConfigured(): void {
  assetUpdateBus.dispatchEvent(new Event("configured"));
}

export function onAssetUpdatesConfigured(listener: () => void): () => void {
  assetUpdateBus.addEventListener("configured", listener);
  return () => assetUpdateBus.removeEventListener("configured", listener);
}

export const assetUpdates = {
  status: () => readWithTimeout(() => call<AssetUpdateStatus>("asset_update_status"), "アセット更新の状態"),
  history: () => readWithTimeout(() => call<AssetUpdateRecord[]>("asset_update_history"), "アセット更新の記録"),
  configure: (input: AssetUpdateConfigure) =>
    call<AssetUpdateStatus>("configure_asset_updates", { input }).then((status) => {
      notifyAssetUpdatesConfigured();
      return status;
    }),
  check: () => call<AssetUpdateStatus>("check_asset_updates"),
};

export const appUpdater = {
  openStore: () => call<void>("open_store_listing"),
  status: () => call<AppUpdateStatus>("updater_status"),
  check: (manual = true) => call<AppUpdateStatus>("check_app_update", { manual }),
  download: () => call<AppUpdateStatus>("download_app_update"),
  install: () => call<AppUpdateStatus>("install_app_update"),
};

export type LibrarySource = "legacy" | "preview";

interface LibraryChoice {
  source: LibrarySource;
  bytes: number;
  files: number;
  error: string | null;
}

export interface LibraryMigrationStatus {
  kind: "ready" | "blocked" | "diverged" | "complete";
  message: string;
  choices: LibraryChoice[];
}

export type LibmanorBridgePlatform = "windows" | "macos" | null;

type EditionCounts = { assets: number; avatars: number; sets: number; orders: number };
export type EditionStatus = {
  store: boolean;
  version: string;
  other: string | null;
  detectionFailed: boolean;
  counts: EditionCounts | null;
  unreadable: boolean;
  previous: { time: number; counts: EditionCounts } | null;
  fresh: boolean;
  live: boolean;
};
export const edition = {
  supported: () => "__LIBMANOR_TRANSFER__" in window,
  status: () => invoke<EditionStatus>("edition_status"),
  act: (action: "exit" | "prepare" | "settings" | "compare" | "continue" | "new" | "import" | "export") =>
    invoke<string | null>("edition_action", { action }),
};

export const libraryMigration = {
  status: (): Promise<LibraryMigrationStatus> =>
    isTauri()
      ? invoke<LibraryMigrationStatus>("library_migration_status")
      : Promise.resolve({
          kind: "blocked",
          message: "データの引き継ぎはデスクトップアプリで行えます。",
          choices: [],
        }),
  migrate: (source: LibrarySource): Promise<void> =>
    isTauri()
      ? invoke<void>("migrate_library", { source })
      : Promise.reject(new Error("データの引き継ぎはデスクトップアプリで行えます。")),
  acknowledgeLegacyChanges: (): Promise<void> =>
    isTauri()
      ? invoke<void>("acknowledge_legacy_changes")
      : Promise.reject(new Error("データの確認はデスクトップアプリで行えます。")),
  restart: (): Promise<void> =>
    isTauri()
      ? invoke<void>("restart_after_migration")
      : Promise.reject(new Error("再起動はデスクトップアプリで行えます。")),
  closeWindow: (): Promise<void> =>
    isTauri()
      ? invoke<void>("close_migration_window")
      : Promise.resolve(),
};

export const libmanorMigration = {
  bridgePlatform: (): Promise<LibmanorBridgePlatform> =>
    isTauri()
      ? invoke<LibmanorBridgePlatform>("libmanor_bridge_platform")
      : Promise.resolve(null),
  start: (): Promise<void> =>
    isTauri()
      ? invoke<void>("start_libmanor_migration")
      : Promise.reject(new Error("移行はデスクトップアプリで行えます。")),
};

export function listenUpdaterChanged(onStatus: (status: AppUpdateStatus) => void): Promise<() => void> {
  if (!isTauri()) {
    return import("./preview/api").then((preview) => preview.listenPreviewUpdaterChanged(onStatus));
  }
  return import("@tauri-apps/api/event").then(({ listen }) =>
    listen<AppUpdateStatus>("updater-changed", (event) => onStatus(event.payload)),
  );
}

const refreshBus = new EventTarget();

export function requestRefresh(): void {
  refreshBus.dispatchEvent(new Event("refresh"));
}

export function onRefresh(listener: () => void): () => void {
  refreshBus.addEventListener("refresh", listener);
  return () => refreshBus.removeEventListener("refresh", listener);
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) {
    const preview = await import("./preview/api");
    return preview.dispatch<T>(command, args ?? {});
  }
  return invoke<T>(command, args);
}

/**
 * Saving settings runs off the app's UI thread, where two calls may start in either order. Settings
 * calls from this window therefore run one after another, in the order they were made, so a quick
 * second change of the same setting cannot be overwritten by the first.
 */
let settingsQueue: Promise<unknown> = Promise.resolve();
export function inSettingsOrder<T>(run: () => Promise<T>): Promise<T> {
  const next = settingsQueue.then(run);
  settingsQueue = next.catch(() => undefined);
  return next;
}

export const reportBrowserPanel = createPanelReporter((report) =>
  call<BrowserState>("browser_action", { action: { kind: "panelArea", ...report } }),
);

export function listenBoothUsed(onUsed: (accountId?: string) => void): Promise<() => void> {
  if (!isTauri()) {
    return Promise.resolve(() => undefined);
  }
  return import("@tauri-apps/api/event").then(({ listen }) =>
    listen<unknown>("booth-browser-used", (event) => {
      const accountId =
        typeof event.payload === "string" && event.payload.trim() ? event.payload.trim() : undefined;
      onUsed(accountId);
    }),
  );
}

export function listenBoothAccountsChanged(onChanged: (state: BoothAccountsState) => void): Promise<() => void> {
  if (!isTauri()) {
    return import("./preview/api").then((preview) => preview.listenPreviewBoothAccountsChanged(onChanged));
  }
  return import("@tauri-apps/api/event").then(({ listen }) =>
    listen<BoothAccountsState>("booth-accounts-changed", (event) => onChanged(event.payload)),
  );
}

export function listenBoothAccountNotice(onNotice: (message: string) => void): Promise<() => void> {
  if (!isTauri()) {
    return Promise.resolve(() => undefined);
  }
  return import("@tauri-apps/api/event").then(({ listen }) =>
    listen<string>("booth-account-notice", (event) => onNotice(event.payload)),
  );
}

/** 購入履歴が変わった（読み込みの途中、購入完了の記録、注文詳細の取得）。 */
export function listenPurchasesChanged(onChange: () => void): Promise<() => void> {
  if (!isTauri()) {
    return import("./preview/purchases").then((preview) => preview.listenPreviewPurchases(onChange));
  }
  return import("@tauri-apps/api/event").then(({ listen }) => listen("purchases-changed", () => onChange()));
}

/**
 * Unity の索引か、プロジェクトを調べた結果が変わった（Rust の `unity_index_jobs::CHANGED_EVENT`）。
 * 返す関数で聞くのをやめる。見本では何も届かない。
 */
export function onUnityIndexChanged(onChange: () => void): () => void {
  return onIndexEvent("unity-index-changed", onChange);
}

export function onIndexEvent(event: "unity-index-changed" | "inspection-index-changed", onChange: () => void): () => void {
  if (!isTauri()) return () => {};
  let stopped = false;
  let unlisten: (() => void) | null = null;
  void import("@tauri-apps/api/event")
    .then(({ listen }) => event === "unity-index-changed"
      ? listen("unity-index-changed", onChange)
      : listen("inspection-index-changed", onChange))
    .then((stop) => {
      if (stopped) stop();
      else unlisten = stop;
    });
  return () => {
    stopped = true;
    unlisten?.();
  };
}

/**
 * 「プロジェクト同期」の中身の無いイベント（`project-sync-open-route`: 押された OS の通知の行き先がある、
 * `project-sync-close-notice`: 初めて閉じたときの案内を出す）。返す関数で聞くのをやめる。見本では何も届かない。
 */
export function onProjectSyncEvent(name: string, run: () => void): () => void {
  if (!isTauri()) return () => {};
  let stopped = false;
  let unlisten: (() => void) | null = null;
  void import("@tauri-apps/api/event")
    .then(({ listen }) => {
      // 読み込みを待つ間に聞くのをやめていたら、登録しない。
      if (stopped) return null;
      return listen(name, () => {
        // 聞くのをやめたあと（機能をオフにしたあとなど）に届いたものは渡さない。
        if (!stopped) run();
      });
    })
    .then((stop) => {
      if (!stop) return;
      if (stopped) stop();
      else unlisten = stop;
    })
    // 聞けなかったときは届かないだけ（行き先は画面を作り直したときにも受け取る）。
    .catch(() => {});
  return () => {
    stopped = true;
    unlisten?.();
  };
}

/**
 * 「プロジェクト同期」の知らせ（競合・ロック・オフライン・エラー。Rust の `project_sync::NOTICE_EVENT`）。
 * 返す関数で聞くのをやめる。見本では何も届かない。
 */
export function onProjectSyncNotice(onNotice: (notice: Omit<ProjectSyncNotice, "id">) => void): () => void {
  if (!isTauri()) return () => {};
  let stopped = false;
  let unlisten: (() => void) | null = null;
  void import("@tauri-apps/api/event")
    .then(({ listen }) => listen<Omit<ProjectSyncNotice, "id">>("project-sync-notice", (event) => {
      // 聞くのをやめたあとに届いた知らせは渡さない。
      if (!stopped) onNotice(event.payload);
    }))
    .then((stop) => {
      if (stopped) stop();
      else unlisten = stop;
    })
    // 聞けなかったときは知らせが届かないだけ（画面は数秒ごとに状態を読む）。
    .catch(() => {});
  return () => {
    stopped = true;
    unlisten?.();
  };
}

/** 「プロジェクト同期」の詳細進捗（`project_sync::progress::PROGRESS_EVENT`）。見本では届かない。 */
export function onProjectSyncProgress(onProgress: (progress: ProjectSyncProgressEvent) => void): () => void {
  if (!isTauri()) return () => {};
  let stopped = false;
  let unlisten: (() => void) | null = null;
  void import("@tauri-apps/api/event")
    .then(({ listen }) => listen<ProjectSyncProgressEvent>("project-sync-progress", (event) => {
      if (!stopped) onProgress(event.payload);
    }))
    .then((stop) => {
      if (stopped) stop();
      else unlisten = stop;
    })
    .catch(() => {});
  return () => {
    stopped = true;
    unlisten?.();
  };
}

/** Unity 拡張からサムネイルを受け取ったなど、プロジェクト一覧が変わった知らせ。 */
export function onUnityProjectsChanged(onChange: () => void): () => void {
  if (!isTauri()) return () => {};
  let stopped = false;
  let unlisten: (() => void) | null = null;
  void import("@tauri-apps/api/event")
    .then(({ listen }) => listen("unity-projects-changed", () => onChange()))
    .then((stop) => {
      if (stopped) stop();
      else unlisten = stop;
    });
  return () => {
    stopped = true;
    unlisten?.();
  };
}

export async function onAvatarPortraitChanged(onChange: (projectId: string, portraitId: string | null) => void): Promise<() => void> {
  if (!isTauri()) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen<[string, string | null]>("avatar-portrait-changed", event => onChange(...event.payload));
}

export function listenBoothFile(onStatus: (status: BoothFileStatus) => void): Promise<() => void> {
  if (!isTauri()) {
    return import("./preview/api").then((preview) => preview.listenPreviewBoothFile(onStatus));
  }
  return import("@tauri-apps/api/event").then(({ listen }) =>
    listen<BoothFileStatus>("booth-file-download", (event) => onStatus(event.payload)),
  );
}

export function listenProgress(onProgress: (progress: JobProgress) => void): Promise<() => void> {
  if (!isTauri()) {
    return import("./preview/api").then((preview) => preview.listenPreviewProgress(onProgress));
  }
  return import("@tauri-apps/api/event").then(({ listen }) =>
    listen<JobProgress>("job-progress", (event) => onProgress(event.payload)),
  );
}

/** ブラウザ拡張との常駐接続（extension_bridge）がつながった・切れた知らせ。 */
export function listenExtensionBridgeChanged(cb: (connected: boolean) => void): Promise<() => void> {
  if (!isTauri()) {
    return Promise.resolve(() => undefined);
  }
  return import("@tauri-apps/api/event").then(({ listen }) =>
    listen<boolean>("extension-bridge-changed", (event) => cb(Boolean(event.payload))),
  );
}

/** 拡張のサイドパネルから「Unityで開く」が頼まれた知らせ。 */
export function listenExtensionUnityOpen(cb: () => void): Promise<() => void> {
  if (!isTauri()) {
    return Promise.resolve(() => undefined);
  }
  return import("@tauri-apps/api/event").then(({ listen }) =>
    listen("extension-unity-open", () => cb()),
  );
}

export const api = {
  assetSets: () => call<AssetSet[]>("list_asset_sets"),
  pendingAvatarSets: () => call<AvatarSetDraft[]>("pending_avatar_sets"),
  listSavedAvatars: (projectId: string) => call<SavedAvatarList>("list_saved_avatars", { projectId }),
  inspectSavedAvatar: (projectId: string, avatarKey: string) =>
    call<AvatarSetDraft>("inspect_saved_avatar", { projectId, avatarKey }),
  avatarPortraits: (projectId: string, portraitIds: string[]) =>
    call<AvatarPortrait[]>("avatar_portraits", { projectId, portraitIds }),
  setAvatarPortrait: (projectId: string, portraitId: string, sourcePath: string | null) =>
    call<AvatarPortrait>("set_avatar_portrait", { projectId, portraitId, sourcePath }),
  requestAvatarPortrait: (projectId: string, portraitId: string) =>
    call<void>("request_avatar_portrait", { projectId, portraitId }),
  prepareSavedAvatarSet: (projectId: string, avatarKey: string) =>
    call<string>("prepare_saved_avatar_set", { projectId, avatarKey }),
  createAvatarSet: (selection: AvatarSetSelection) => call<SetMutation>("create_avatar_set", { selection }),
  dismissAvatarSet: (id: string) => call<void>("dismiss_avatar_set", { id }),
  assetSetItems: (ids: string[]) => call<ItemView[]>("asset_set_items", { ids }),
  assetSetDiff: (setId: string, folderId: string) => call<SetDiff>("asset_set_diff", { setId, folderId }),
  changeAssetSet: (action: SetAction) => call<SetMutation>("change_asset_set", { action }),
  stats: () => call<LibraryStats>("library_stats"),
  avatars: () => call<AvatarCard[]>("list_avatars"),
  avatar: (id: string) => call<AvatarDetail>("get_avatar", { id }),
  productsByCategory: (category: string) => call<ItemView[]>("list_products_by_category", { category }),
  productsByGenre: (kind: GenreKind, genre?: string | null) => call<GenreProducts>("list_products_by_genre", { kind, genre: genre ?? null }),
  probeRemoteFiles: (id: string) => call<AvatarDetail>("probe_remote_files", { id }),
  probeRemoteProducts: (ids: string[]) => call<import("./types").RemoteProductProbe[]>("probe_remote_products", { ids }),
  productForEdit: (boothId: string) => call<ProductEditView>("product_for_edit", { boothId }),
  /** 商品のアプリ内の行き先。除外中・分類未定・ライブラリに無い商品は null。 */
  productLibraryLink: (boothId: string) =>
    call<PurchaseLibraryLink | null>("product_library_link", { boothId }),
  unlinkedFiles: (offset = 0, limit = 50) =>
    call<UnlinkedFilesPage>("list_unlinked_files", { offset, limit }),
  classificationRuns: (offset = 0, limit = 50) =>
    call<ClassificationRunPage>("classification_log_runs", { offset, limit }),
  classificationEntries: (runId: number, offset = 0, limit = 100) =>
    call<ClassificationEntry[]>("classification_log_entries", { runId, offset, limit }),
  searchClassificationEntries: (query: string, limit = 200) =>
    call<ClassificationEntry[]>("classification_log_search", { query, limit }),
  unresolvedNames: () => call<UnresolvedNameCount[]>("classification_unresolved_names"),
  undoClassificationEntry: (entryId: number) =>
    call<void>("undo_classification_entry", { entryId }),
  managedProducts: () => call<ManagedProduct[]>("list_managed_products"),
  setProductExcluded: (boothId: string, excluded: boolean) => call<void>("set_product_excluded", { boothId, excluded }),
  productOptions: () => call<ProductOption[]>("list_product_options"),
  knowledge: () => call<Knowledge>("list_knowledge"),
  settings: () => inSettingsOrder(() => call<Settings>("get_settings")),
  remoteSyncStatus: () => call<RemoteSyncStatus>("remote_sync_status"),
  /** 自動同期のワーカーを今すぐ起こす。2 本目は作らない。 */
  retryRemoteSync: () => call<void>("retry_remote_sync"),
  /** 説明の全文まで含めた検索。一致した商品の BOOTH ID を返す。 */
  searchProductIds: (query: string) => call<string[]>("search_product_ids", { query }),
  integrationStatus: () => call<IntegrationStatus>("integration_status"),
  setBoothImportMode: (mode: BoothImportMode) => call<void>("set_booth_import_mode", { mode }),
  extensionLink: () => call<ExtensionLink>("extension_link"),
  extensionPackage: () => call<ExtensionPackage>("extension_package_status"),
  installExtensionPackage: () => call<ExtensionPackage>("install_extension_package"),
  regenerateExtensionToken: () => call<ExtensionLink>("regenerate_extension_token"),
  updateSettings: (patch: Partial<Settings>) => inSettingsOrder(() => call<Settings>("update_settings", { patch })),
  boothPageInterval: () => call<number>("get_booth_page_interval"),
  setBoothPageInterval: (intervalMs: number) => call<void>("set_booth_page_interval", { intervalMs }),
  browserState: () => readWithTimeout(() => call<BrowserState>("browser_state"), "ブラウザの状態"),
  browserPanelSnapshot: () => call<string | null>("browser_panel_snapshot"),
  browserAction: (action: BrowserAction) => call<BrowserState>("browser_action", { action }),
  saveBrowserBookmark: (originalUrl: string | null, title: string, url: string) => call<BrowserState>("save_browser_bookmark", { originalUrl, title, url }),
  deleteBrowserBookmark: (url: string) => call<BrowserState>("delete_browser_bookmark", { url }),
  openBoothBrowser: (accountId?: string | null) =>
    call<void>("open_booth_browser", accountId ? { accountId } : {}),
  boothAccount: (accountId?: string | null) =>
    call<BoothAccount>("booth_account", accountId ? { accountId } : {}),
  boothAccounts: () => call<BoothAccountsState>("booth_accounts"),
  createBoothAccount: (label?: string, color?: BoothAccountColor) =>
    call<BoothAccountsState>("create_booth_account", {
      ...(label !== undefined ? { label } : {}),
      ...(color !== undefined ? { color } : {}),
    }),
  updateBoothAccount: (accountId: string, label?: string, color?: BoothAccountColor) =>
    call<BoothAccountsState>("update_booth_account", {
      accountId,
      ...(label !== undefined ? { label } : {}),
      ...(color !== undefined ? { color } : {}),
    }),
  setDefaultBoothAccount: (accountId: string) =>
    call<BoothAccountsState>("set_default_booth_account", { accountId }),
  deleteBoothAccount: (accountId: string) =>
    call<BoothAccountsState>("delete_booth_account", { accountId }),
  showBoothLibrary: () => call<void>("show_booth_library"),
  browseBoothHistory: (forward: boolean) => call<void>("browse_booth_history", { forward }),
  importBoothPage: () => call<ImportReport>("import_booth_page"),
  importBoothLibrary: (incremental = false, accountId?: string | null, expectedGeneration?: number | null) =>
    call<LibraryWalkReport>("import_booth_library", {
      incremental,
      ...(accountId ? { accountId } : {}),
      ...(expectedGeneration !== undefined && expectedGeneration !== null ? { expectedGeneration } : {}),
    }),
  cancelBoothLibrary: () => call<void>("cancel_booth_library"),
  importBoothPurchases: (options?: { forceFull?: boolean; accountId?: string | null }) =>
    call<PurchaseWalkReport>("import_booth_purchases", {
      forceFull: options?.forceFull ?? false,
      ...(options?.accountId ? { accountId: options.accountId } : {}),
    }),
  cancelBoothPurchases: () => call<void>("cancel_booth_purchases"),
  purchaseHistory: (query: PurchaseQuery) =>
    readWithTimeout(() => call<PurchasePage>("purchase_history", { query }), "購入履歴"),
  purchaseStatus: () => readWithTimeout(() => call<PurchaseStatus>("purchase_status"), "購入履歴の状態"),
  purchaseSummary: (year: number | null) =>
    readWithTimeout(() => call<PurchaseSummary>("purchase_summary", { year }), "購入履歴の集計"),
  setPurchaseShowPrices: (show: boolean) => call<void>("set_purchase_show_prices", { show }),
  fetchReceivedGiftPrices: (refresh: boolean) => call<GiftPriceReport>("fetch_received_gift_prices", { refresh }),
  createPurchaseLabel: (name: string) => call<PurchaseLabel>("create_purchase_label", { name }),
  renamePurchaseLabel: (id: number, name: string) => call<void>("rename_purchase_label", { id, name }),
  deletePurchaseLabel: (id: number) => call<void>("delete_purchase_label", { id }),
  setPurchaseItemLabels: (itemId: number, labelIds: number[]) =>
    call<void>("set_purchase_item_labels", { itemId, labelIds }),
  setPurchaseGift: (orderId: string, gift: boolean | null) => call<void>("set_purchase_gift", { orderId, gift }),
  clearBoothSession: (accountId?: string | null, all = false) =>
    call<void>("clear_booth_session", {
      ...(accountId ? { accountId } : {}),
      ...(all ? { all: true } : {}),
    }),
  boothSessionStored: () => call<boolean>("booth_session_stored"),
  closeBoothBrowser: () => call<void>("close_booth_browser"),
  boothBrowserLog: () => call<BrowserDiagnostic>("booth_browser_log"),
  importExport: (json: string) => call<ImportReport>("import_export", { json }),
  updateProduct: (update: ProductUpdate) => call<void>("update_product", { update }),
  /** 拡張の「アプリで開く」で頼まれた行き先。1 回読むと消える。 */
  takeExtensionRoute: () => call<string | null>("take_extension_route"),
  /** 拡張のサイドパネルから「Unityで開く」で頼まれたファイル。1 回読むと消える。 */
  takeExtensionUnityOpen: () => call<ExtensionUnityOpen | null>("take_extension_unity_open"),
  browserAutoPending: () => call<{ boothId: string; title: string }[]>("browser_auto_pending"),
  browserAutoFinish: (boothId: string) => call<void>("browser_auto_finish", { boothId }),
  productAvatarSuggestions: (boothId: string) => call<{ avatarIds: string[]; unresolvedNames: string[] }>("product_avatar_suggestions", { boothId }),
  productGenreSuggestion: (boothId: string) => call<GenreSuggestion>("product_genre_suggestion", { boothId }),
  moveProductGenre: (boothId: string, kind: GenreKind, genre: string, avatarIds?: string[]) =>
    call<ClassificationSnapshot>("move_product_genre", { boothId, kind, genre, avatarIds: avatarIds ?? null }),
  restoreProductClassification: (snapshot: ClassificationSnapshot) =>
    call<void>("restore_product_classification", { snapshot }),
  unpinProductClassification: (boothId: string) =>
    call<ClassificationSnapshot>("unpin_product_classification", { boothId }),
  registerOwnedBody: (boothId: string, name?: string | null) =>
    call<RegisterOwnedBodyResult>("register_owned_body", { boothId, name: name ?? null }),
  attachProductToAvatar: (avatarId: string, boothId: string) =>
    call<void>("attach_product_to_avatar", { avatarId, boothId }),
  linkFile: (path: string, productId: string | null) =>
    call<void>("link_file", { path, productId }),
  saveAvatar: (avatar: AvatarInput) => call<string>("save_avatar", { avatar }),
  deleteAvatar: (id: string) => call<void>("delete_avatar", { id }),
  setAvatarHeroImage: (avatarId: string, sourcePath: string) =>
    call<string>("set_avatar_hero_image", { avatarId, sourcePath }),
  clearAvatarHeroImage: (avatarId: string) => call<void>("clear_avatar_hero_image", { avatarId }),
  saveBaseBody: (body: { id?: string | null; displayName: string; note: string }) =>
    call<string>("save_base_body", { body }),
  deleteBaseBody: (id: string) => call<void>("delete_base_body", { id }),
  mergeAvatars: (fromId: string, intoId: string) =>
    call<void>("merge_avatars", { fromId, intoId }),
  restoreSeed: () => call<number>("restore_seed"),
  reresolve: () => call<number>("reresolve"),
  previewExistingImport: (path: string) => call<ExistingImportPreview>("preview_existing_import", { path }),
  registerExistingImport: (path: string, selections: ExistingImportSelection[], mode: ExistingImportMode) => call<{ registered: number; errors: string[] }>("register_existing_import", { path, selections, mode }),
  scanLibrary: (path: string) => call<ScanReport>("scan_library", { path }),
  classificationStatus: () => call<ClassificationStatus>("classification_status"),
  extractProducts: (target: ExtractTarget) => call<ExtractReport>("extract_products", { target }),
  cancelExtract: () => call<void>("cancel_extract"),
  unityEditors: () => call<UnityStatus>("unity_editors"),
  /** 空文字で未設定に戻す。Unity 本体でないファイルは Rust 側で拒否する。 */
  setUnityEditor: (path: string) => call<UnityStatus>("set_unity_editor", { path }),
  mcpStatus: () => call<McpStatus>("mcp_status"),
  setMcpSettings: (enabled: boolean, permissions: McpPermissions) =>
    call<McpStatus>("set_mcp_settings", { enabled, permissions }),
  regenerateMcpToken: () => call<void>("regenerate_mcp_token"),
  unityBridgeStatus: () => call<UnityBridgeStatus>("unity_bridge_status"),
  setUnityBridge: (enabled: boolean) => call<UnityBridgeStatus>("set_unity_bridge", { enabled }),
  setUnityBridgeAutoThumb: (enabled: boolean) =>
    call<UnityBridgeStatus>("set_unity_bridge_auto_thumb", { enabled }),
  regenerateUnityBridgeToken: () => call<void>("regenerate_unity_bridge_token"),
  // 「プロジェクト同期」（src-tauri/src/project_sync.rs）。オフの間は status 以外がエラーを返す。
  projectSyncStatus: () => call<ProjectSyncStatus>("project_sync_status"),
  setProjectSyncEnabled: (enabled: boolean) => call<ProjectSyncStatus>("project_sync_set_enabled", { enabled }),
  projectSyncEnvironment: () => call<ProjectSyncEnvironment>("project_sync_environment"),
  projectSyncTokenState: () => call<ProjectSyncTokenState>("project_sync_token_state"),
  /** 合言葉は保存しない。呼んだ側も入力欄を空にする。 */
  projectSyncPair: (serverUrl: string, username: string | null, passphrase: string, allowPlainHttp: boolean) =>
    call<ProjectSyncPairOutcome>("project_sync_pair", { serverUrl, username, passphrase, allowPlainHttp }),
  projectSyncConnect: (connection: string, allowPlainHttp: boolean) =>
    call<ProjectSyncTokenState>("project_sync_connect", { connection, allowPlainHttp }),
  projectSyncTokenForget: () => call<ProjectSyncTokenState>("project_sync_token_forget"),
  // プロジェクトの一覧・同期・受け取り（src-tauri/src/project_sync/projects.rs）。パスは一覧にあるものか、選んだフォルダ。
  projectSyncProjects: () => call<ProjectSyncRegistry>("project_sync_projects"),
  projectSyncSyncStatus: () => call<ProjectSyncSnapshot>("project_sync_sync_status"),
  projectSyncDismiss: (id: number | null) => call<void>("project_sync_dismiss", { id }),
  projectSyncAdd: (path: string) => call<ProjectSyncMutation>("project_sync_add", { path }),
  projectSyncRemove: (path: string) => call<ProjectSyncMutation>("project_sync_remove", { path }),
  projectSyncSwitchOn: (path: string) => call<ProjectSyncSwitched<ProjectSyncSwitchOn>>("project_sync_switch_on", { path }),
  projectSyncSwitchOff: (path: string, mode: "ask" | "push" | "keep") =>
    call<ProjectSyncSwitched<ProjectSyncSwitchOff>>("project_sync_switch_off", { path, mode }),
  projectSyncRelocate: (path: string, newPath: string) =>
    call<ProjectSyncSwitched<ProjectSyncMutation>>("project_sync_relocate", { path, newPath }),
  projectSyncOnboardPlan: (path: string, repoName: string | null, inPlace: boolean, choices?: ProjectSyncOnboardChoices) =>
    call<ProjectSyncPlanView>("project_sync_onboard_plan", { path, repoName, inPlace, choices }),
  projectSyncOnboardRun: (path: string, repoName: string, choices?: ProjectSyncOnboardChoices) =>
    call<ProjectSyncOnboardReport>("project_sync_onboard_run", { path, repoName, choices }),
  projectSyncOnboardInPlace: (path: string, repoName: string, choices?: ProjectSyncOnboardChoices) =>
    call<ProjectSyncOnboardReport>("project_sync_onboard_in_place", { path, repoName, choices }),
  projectSyncOnboardCopy: (source: string, dest: string, repoName: string, choices?: ProjectSyncOnboardChoices) =>
    call<ProjectSyncOnboardReport>("project_sync_onboard_copy", { source, dest, repoName, choices }),
  /** 取り込みの確認の対象をフォルダの画面で見せる（`relativePath` はプロジェクトのフォルダからの相対）。 */
  projectSyncRevealPath: (path: string, relativePath: string | null) =>
    call<void>("project_sync_reveal_path", { path, relativePath }),
  projectSyncOnboardAbandon: (path: string) => call<ProjectSyncOnboardReport>("project_sync_onboard_abandon", { path }),
  projectSyncServerProjects: () => call<ProjectSyncServerView>("project_sync_server_projects"),
  projectSyncClone: (repoName: string, dest: string | null) =>
    call<ProjectSyncCloneOutcome>("project_sync_clone", { repoName, dest }),
  projectSyncSetServer: (serverUrl: string, username: string, allowPlainHttp: boolean) =>
    call<ProjectSyncTokenState>("project_sync_set_server", { serverUrl, username, allowPlainHttp }),
  projectSyncSettings: () => call<ProjectSyncEngineSettings>("project_sync_settings"),
  projectSyncSaveSettings: (settings: ProjectSyncEngineSettings) =>
    call<ProjectSyncEngineSettings>("project_sync_save_settings", { settings }),
  projectSyncLaunchUnity: (path: string) => call<ProjectSyncLaunchOutcome>("project_sync_launch_unity", { path }),
  projectSyncStartWaitLaunch: (path: string) => call<void>("project_sync_start_wait_launch", { path }),
  projectSyncCancelWaitLaunch: (path: string) => call<void>("project_sync_cancel_wait_launch", { path }),
  projectSyncTakeoverLock: (path: string, observedOid: string) =>
    call<ProjectSyncSessionLock>("project_sync_takeover_lock", { path, observedOid }),
  projectSyncAcknowledgeLockLost: (path: string) => call<void>("project_sync_acknowledge_lock_lost", { path }),
  projectSyncOpenFolder: (path: string) => call<void>("project_sync_open_folder", { path }),
  // 競合の解決・復帰・履歴から戻す（src-tauri/src/project_sync/resolve.rs）。戻す範囲はプロジェクトの中の相対パス。
  projectSyncConflictView: (path: string) => call<ProjectSyncConflictView>("project_sync_conflict_view", { path }),
  projectSyncConflictApply: (path: string, choices: ProjectSyncChoice[]) =>
    call<ProjectSyncEngineReport>("project_sync_conflict_apply", { path, choices }),
  projectSyncRecoverView: (path: string) => call<ProjectSyncRecoverView>("project_sync_recover_view", { path }),
  projectSyncRecoverOpen: (path: string, choice: "retry" | "record") =>
    call<ProjectSyncEngineReport>("project_sync_recover_open", { path, choice }),
  projectSyncHistory: (path: string, skip: number, limit: number) =>
    call<ProjectSyncHistory>("project_sync_history", { path, skip, limit }),
  projectSyncRestoreView: (path: string, target: string, paths: string[]) =>
    call<ProjectSyncRestorePlan>("project_sync_restore_view", { path, target, paths }),
  /** `expectedHead` は画面で確かめた確認の `head`。エンジンは、それと違う状態では戻さずに断る。 */
  projectSyncRestoreApply: (path: string, target: string, paths: string[], expectedHead: string) =>
    call<ProjectSyncRestoreReport>("project_sync_restore_apply", { path, target, paths, expectedHead }),
  /** 同じ名前に見えるファイル（濁点などの文字コード・大文字小文字だけが違う名前）をまとめる確認。書き換えない。 */
  projectSyncNameRepairView: (path: string) => call<ProjectSyncNameRepairPlan>("project_sync_name_repair_view", { path }),
  /** `fingerprint` は確認の `fingerprint`。エンジンは、確認のあとにフォルダが変わっていたらまとめずに断る。 */
  projectSyncNameRepairApply: (path: string, fingerprint: string, choices: ProjectSyncNameChoice[]) =>
    call<ProjectSyncNameRepairReport>("project_sync_name_repair_apply", { path, fingerprint, choices }),
  /** フォルダ・Unity を選ぶ OS のダイアログ（テストで差し替えられるよう、ここからも呼べる）。 */
  projectSyncChooseFolder: (title: string) => chooseFolder(title),
  projectSyncChooseUnity: () => chooseUnityEditor(),
  /** 同期の知らせを聞く。返す関数でやめる（テストで差し替えられるよう、ここからも呼べる）。 */
  onProjectSyncNotice: (onNotice: (notice: Omit<ProjectSyncNotice, "id">) => void) => onProjectSyncNotice(onNotice),
  onProjectSyncProgress: (onProgress: (progress: ProjectSyncProgressEvent) => void) => onProjectSyncProgress(onProgress),
  projectSyncProgress: () => call<ProjectSyncProgressEvent[]>("project_sync_progress"),
  // OS の通知を押したときの行き先と、初めて閉じたときの案内（src-tauri/src/project_sync/notify.rs・background.rs）。
  projectSyncTakeRoute: () => call<string | null>("project_sync_take_route"),
  projectSyncCloseWindow: () => call<void>("project_sync_close_window"),
  /** Rust のイベントを聞く。返す関数でやめる（テストで差し替えられるよう、ここからも呼べる）。 */
  onProjectSyncEvent: (name: "project-sync-open-route" | "project-sync-close-notice", run: () => void) => onProjectSyncEvent(name, run),
  agentClients: () => call<AgentClient[]>("agent_clients"),
  changeAgentConfig: (id: string, add: boolean) => call<AgentChange>("change_agent_config", { id, add }),
  changeAgentSkill: (id: string, add: boolean) => call<AgentChange>("change_agent_skill", { id, add }),
  catalogInfo: () => call<CatalogInfo>("catalog_info"),
  refreshAvatarCatalog: () => call<CatalogRefresh>("refresh_avatar_catalog"),
  setupStatus: () => call<SetupStatus>("setup_status"),
  completeSetup: () => call<void>("complete_setup"),
  reopenSetup: () => call<void>("reopen_setup"),
  markOwnedAvatar: (boothId: string) => call<string>("mark_owned_avatar", { boothId }),
  addFreeProduct: (url: string) => call<string>("add_free_product", { url }),
  pullRemoteFile: (boothId: string, variation: string, filename: string, overwrite = false) =>
    call<CopyResult>("pull_remote_file", { boothId, variation, filename, overwrite }),
  downloadBoothFile: (
    boothId: string,
    variation: string,
    filename: string,
    options?: { accountId?: string | null; generation?: number | null; downloadableId?: string | null },
  ) =>
    call<string>("download_booth_file", {
      boothId,
      variation,
      filename,
      ...(options?.accountId ? { accountId: options.accountId } : {}),
      ...(options?.generation !== undefined && options?.generation !== null ? { generation: options.generation } : {}),
      ...(options?.downloadableId ? { downloadableId: options.downloadableId } : {}),
    }),
  /** BOOTH に無かったファイルの代わりに受け取る、新しく見つかったファイル。読むだけ。 */
  assetUpdateDownloads: (
    requests: { boothId: string; variation: string; accountId?: string | null; generation?: number | null }[],
  ) => call<AssetUpdateTarget[]>("asset_update_downloads", { requests }),
  fetchFreeFiles: (boothId: string) => call<FreeFilesReport>("fetch_free_files", { boothId }),
  fetchPurchasedFiles: (boothId: string) => call<FreeFilesReport>("fetch_purchased_files", { boothId }),
  pushRemoteFile: (boothId: string, variation: string, filename: string, overwrite = false) =>
    call<CopyResult>("push_remote_file", { boothId, variation, filename, overwrite }),
  cacheThumbnails: () => call<number>("cache_thumbnails"),
  cacheProductPreview: (boothId: string, download: boolean, reveal: boolean) =>
    call<string | null>("cache_product_preview", { boothId, download, reveal }),
  stagedDownloads: () => call<StagedDownload[]>("list_staged_downloads"),
  /** 右パネルのファイルタブ。空のパスはライブラリフォルダ。読み取りのみ。 */
  listDirectory: (path: string) => call<DirListing>("list_directory", { path }),
  /** zip の中身を一覧だけ読む。展開しない。 */
  listZipEntries: (path: string) => call<ZipListing>("list_zip_entries", { path }),
  /** requestId がない場合は保存済みの静的検査結果だけを読む。 */
  inspectionDetails: (path: string, requestId: string | null, baseline: string | null) =>
    call<InspectionPage>("inspection_details", { path, requestId, baseline }),
  inspectionSummaries: (paths: string[]) => call<string[]>("inspection_summaries", { paths }),
  cancelInspection: (requestId: string) => call<void>("cancel_inspection", { requestId }),
  /** ライブラリ内の Unity パッケージや素材を展開せずに一覧する。
   * 素材は単体（loose）でも zip 内（looseZip）でも、Unity の中で入る場所を添えて返す。 */
  unityPackages: (path: string, boothId: string | null = null) =>
    call<UnityPackageList>("unity_packages", { path, boothId }),
  /** 選んだものだけを専用キャッシュへ用意して検査する。実体パスは返さない。 */
  prepareUnityPackages: (
    path: string,
    entries: string[],
    boothId: string | null,
    mode: UnityLaunchMode,
    target: UnityTarget | null,
    requestId: string,
  ) =>
    call<PreparedUnityPackages>("prepare_unity_packages", { path, entries, boothId, mode, target, requestId }),
  /** マイセットの商品を渡す先の Unity プロジェクトと照合し、状態と .unitypackage 候補を返す。 */
  planAssetSetImport: (setId: string, target: UnityTarget | null = null) =>
    call<AssetSetImportPlan>("plan_asset_set_import", { setId, target }),
  /** マイセットから選んだ複数商品の .unitypackage を専用キャッシュへ用意して検査する。 */
  prepareAssetSetImport: (
    setId: string,
    target: UnityTarget | null,
    requestId: string,
    files: AssetSetImportPrepareFile[],
  ) =>
    call<PreparedUnityPackages>("prepare_asset_set_import", { setId, target, requestId, files }),
  /** 起動中の Unity エディタの窓。2 つ以上あれば渡す先を選ばせる。 */
  unityInstances: () => call<UnityInstance[]>("unity_instances"),
  /** 準備済みの操作 ID と選択番号（0 始まり昇順）で Unity へ渡す。Unity の起動を待つときは途中で止まる。 */
  unityImportStatus: (operationId: string, nextIndex: number) =>
    call<"manual" | "pending" | "completed" | "cancelled" | "failed">("unity_import_status", { operationId, nextIndex }),
  launchUnityPackages: (
    operationId: string,
    indices: number[],
    confirmed: boolean,
    mode: UnityLaunchMode,
    target: UnityTarget | null = null,
  ) =>
    call<UnityLaunchResult>("launch_unity_packages", { operationId, indices, confirmed, mode, target }),
  /** 準備中または保留中の Unity 受け渡し操作を放棄する。 */
  cancelUnityPackages: (requestId: string) =>
    call<void>("cancel_unity_packages", { requestId }),
  /** ALCOM / VCC の一覧と、手で足した・結び付けたプロジェクト。フォルダは読むだけ。 */
  unityProjects: () => call<UnityProjectList>("unity_projects"),
  /** 商品の対応アバターに結び付けたプロジェクト。 */
  productUnityProjects: (boothId: string) => call<UnityProject[]>("product_unity_projects", { boothId }),
  addUnityProject: (path: string) => call<UnityProjectList>("add_unity_project", { path }),
  /** 手で足したもの・覚えているものだけ消せる。ALCOM の一覧にあるものは隠す。 */
  removeUnityProject: (projectId: string) => call<UnityProjectList>("remove_unity_project", { projectId }),
  setUnityProjectHidden: (projectId: string, hidden: boolean) =>
    call<UnityProjectList>("set_unity_project_hidden", { projectId, hidden }),
  linkUnityProjectAvatar: (projectId: string, avatarId: string, linked: boolean) =>
    call<UnityProjectList>("link_unity_project_avatar", { projectId, avatarId, linked }),
  setUnityProjectThumbnail: (projectId: string, sourcePath: string) =>
    call<UnityProjectList>("set_unity_project_thumbnail", { projectId, sourcePath }),
  clearUnityProjectThumbnail: (projectId: string) =>
    call<UnityProjectList>("clear_unity_project_thumbnail", { projectId }),
  /** 同梱の Unity エディタ拡張を有効化し、参照を追加する。修復を確認したときだけ既存の参照を更新する。 */
  installUnityBridgeToProject: (projectId: string, repair = false) =>
    call<UnityProjectList>("install_unity_bridge_to_project", repair ? { projectId, repair } : { projectId }),
  /** 隠していない未導入のプロジェクトすべてに Unity エディタ拡張を一括追加する。 */
  installUnityBridgeToAllProjects: () =>
    call<BulkInstallBridgeResult>("install_unity_bridge_to_all_projects"),
  /** プロジェクトと同じ版の Unity で開く。開いていれば起動しない。 */
  openUnityProject: (projectId: string) => call<{ alreadyOpen: boolean }>("open_unity_project", { projectId }),
  /** プロジェクトを調べる。ライブラリの索引を新しくしてから Assets を歩く。読むだけ。 */
  scanUnityProject: (projectId: string, force = true) =>
    call<ProjectContents>("scan_unity_project", { projectId, force }),
  /** 前に調べた結果。調べ直さない。 */
  unityProjectContents: (projectId: string) => call<ProjectContents>("unity_project_contents", { projectId }),
  /** 商品が入っていると分かったプロジェクト（調べたものだけ）。 */
  productUnityInstalls: (boothId: string) => call<ProductInstallPlace[]>("product_unity_installs", { boothId }),
  /**
   * 「Unityで開く」の前の確かめ。渡す先のプロジェクトが決まるとき、もう入っているか、足りないもの、
   * 要らない同梱版を返す。言うことが無い・渡す先が決まらないときは null。
   */
  unityPackageCheck: (path: string, entries: string[], boothId: string | null, target: UnityTarget | null) =>
    call<PackageCheck | null>("unity_package_check", { path, entries, boothId, target }),
  /** 結び付けたアバターに対応していて、プロジェクトに入っていないと分かった商品。 */
  unityProjectSuggestions: (projectId: string) =>
    call<ProjectSuggestions>("unity_project_suggestions", { projectId }),
  routeStagedDownload: (path: string) => call<void>("route_staged_download", { path }),
  classificationFeedback: (scope: ClassificationFeedbackScope) =>
    call<string>("classification_feedback", { scope }),
  saveClassificationFeedback: (scope: ClassificationFeedbackScope, path: string) =>
    call<void>("save_classification_feedback", { scope, path }),
  /** ローカル履歴（Windows 向け・既定オフの試験統合 + 独立復旧）。 */
  localHistoryStatus: () => call<LocalHistoryStatus>("local_history_status"),
  setLocalHistoryEnabled: (enabled: boolean) =>
    call<LocalHistoryStatus>("local_history_set_enabled", { enabled }),
  localHistoryRepairRegistry: () => call<string>("local_history_repair_registry"),
  localHistoryTrackedProjects: () =>
    call<LocalHistoryTrackedReply>("local_history_tracked_projects"),
  localHistoryUnityExtension: (projectPath: string) =>
    call<LocalHistoryUnityExtension>("local_history_unity_extension", { projectPath }),
  localHistoryPreviewInit: (projectPath: string, customRoot: string | null = null) =>
    call<LocalHistoryInitPreview>("local_history_preview_init", {
      projectPath,
      ...(customRoot ? { customRoot } : {}),
    }),
  localHistoryStartProject: (
    projectPath: string,
    displayName: string | null = null,
    customRoot: string | null = null,
    mode: "new" | "relink" = "new",
    relinkStorePath: string | null = null,
    jobKey: string | null = null,
  ) =>
    call<LocalHistoryStartResult>("local_history_start_project", {
      projectPath,
      displayName,
      ...(customRoot ? { customRoot } : {}),
      mode,
      ...(relinkStorePath ? { relinkStorePath } : {}),
      ...(jobKey ? { jobKey } : {}),
    }),
  localHistorySetProjectState: (
    trackingId: string,
    action: "pause" | "resume" | "untrack" | "relink",
    newPath: string | null = null,
  ) =>
    call<TrackedProjectRecord>("local_history_set_project_state", {
      trackingId,
      action,
      ...(newPath ? { newPath } : {}),
    }),
  localHistoryAckImportAlert: (importId: string) =>
    call<boolean>("local_history_ack_import_alert", { importId }),
  localHistoryCancelJob: (jobKey: string) =>
    call<boolean>("local_history_cancel_job", { jobKey }),
  localHistoryStores: (onStore?: (update: [number, number, LocalHistoryStoreSummary | null]) => void) =>
    call<LocalHistoryStoresReply>("local_history_stores", {
      updates: isTauri() ? new Channel(onStore) : undefined,
    }),
  localHistoryCapture: (
    projectPath: string,
    displayName: string | null = null,
    reason: string = "manual",
    jobKey: string | null = null,
  ) =>
    call<LocalHistoryCaptureResult>("local_history_capture", {
      projectPath,
      displayName,
      reason,
      ...(jobKey ? { jobKey } : {}),
    }),
  localHistoryPoints: (
    storePath: string,
    verify = false,
    onPoint?: (update: [number, number, LocalHistoryPointView]) => void,
  ) => call<LocalHistoryPointsReply>("local_history_points", {
    storePath, verify, updates: isTauri() ? new Channel(onPoint) : undefined,
  }),
  localHistoryDescribe: (storePath: string, pointId: string) =>
    call<LocalHistoryPointView>("local_history_describe", { storePath, pointId }),
  localHistoryPromoteBackup: (storePath: string, pointId: string) =>
    call<void>("local_history_promote_backup", { storePath, pointId }),
  localHistoryDismissBackupRecovery: (trackingId: string, backupRecoveryId?: string) =>
    call<void>("local_history_dismiss_backup_recovery", { trackingId, backupRecoveryId }),
  localHistoryProtect: (storePath: string, pointId: string, isProtected: boolean) =>
    call<LocalHistoryPointView>("local_history_protect", { storePath, pointId, protected: isProtected }),
  localHistoryLogicalDelete: (storePath: string, pointId: string) =>
    call<void>("local_history_logical_delete", { storePath, pointId }),
  localHistoryDiff: (storePath: string, fromPointId: string, toPointId: string) =>
    call<LocalHistoryDiffReply>("local_history_diff", { storePath, fromPointId, toPointId }),
  localHistoryFolderSize: (storePath: string) =>
    call<HistoryFolderSize>("local_history_folder_size", { storePath }),
  localHistoryProjectSize: (storePath: string) =>
    call<number | null>("local_history_project_size", { storePath }),
  localHistoryReachability: (storePath: string) =>
    call<LocalHistoryCapacityView>("local_history_reachability", { storePath }),
  localHistoryPlanExport: (storePath: string, pointId: string, destination: string) =>
    call<LocalHistoryExportPlanView>("local_history_plan_export", { storePath, pointId, destination }),
  localHistoryExport: (
    storePath: string,
    pointId: string,
    destination: string,
    exportId: string,
    jobKey: string | null = null,
  ) =>
    call<LocalHistoryExportPlanView>("local_history_export", {
      storePath,
      pointId,
      destination,
      exportId,
      ...(jobKey ? { jobKey } : {}),
    }),
  localHistoryRestoreTargets: (storePath: string) =>
    call<{ exportId: string; destination: string; registrationFailed?: boolean; editorVersion?: string; blockedReason?: string; missingPackages?: string[] }[]>("local_history_restore_targets", { storePath }),
  localHistoryRetryRegistration: (storePath: string, exportId: string) =>
    call<void>("local_history_retry_registration", { storePath, exportId }),
  localHistoryRestoreDependencies: (exportId: string, confirmed: string[] | null, editorVersion: string) =>
    call<string[]>("local_history_restore_dependencies", { exportId, confirmed, editorVersion }),
  localHistoryResumeExport: (storePath: string, exportId: string, jobKey: string) =>
    call<string>("local_history_resume_export", { storePath, exportId, jobKey }),
  localHistoryCancelExport: (storePath: string, exportId: string) =>
    call<void>("local_history_cancel_export", { storePath, exportId }),
  /** DB 非依存・機能オフ時でも到達可能な独立復旧経路。 */
  localHistoryRecoveryConfirmInput: (storePath: string, source: string | null, rescueOnly: string | null = null) =>
    call<void>("local_history_recovery_confirm_input", { storePath, source, rescueOnly }),
  localHistoryRecoveryStatus: () => call<LocalHistoryRecoveryStatus>("local_history_recovery_status"),
  localHistoryRecoveryAddRoot: (storePath: string) =>
    call<string>("local_history_recovery_add_root", { storePath }),
  localHistoryRecoveryStores: (onStore?: (update: [number, number, LocalHistoryStoreSummary | null]) => void) =>
    call<LocalHistoryStoresReply>("local_history_recovery_stores", {
      updates: isTauri() ? new Channel(onStore) : undefined,
    }),
  localHistoryRecoveryPoints: (
    storePath: string,
    verify = false,
    onPoint?: (update: [number, number, LocalHistoryPointView]) => void,
  ) => call<LocalHistoryPointsReply>("local_history_recovery_points", {
    storePath, verify, updates: isTauri() ? new Channel(onPoint) : undefined,
  }),
  localHistoryRecoveryDescribe: (storePath: string, pointId: string) =>
    call<LocalHistoryPointView>("local_history_recovery_describe", { storePath, pointId }),
  localHistoryRecoveryPlanExport: (storePath: string, pointId: string, destination: string) =>
    call<LocalHistoryExportPlanView>("local_history_recovery_plan_export", { storePath, pointId, destination }),
  localHistoryRecoveryExport: (
    storePath: string,
    pointId: string,
    destination: string,
    exportId: string,
    jobKey: string | null = null,
  ) =>
    call<LocalHistoryExportPlanView>("local_history_recovery_export", {
      storePath,
      pointId,
      destination,
      exportId,
      ...(jobKey ? { jobKey } : {}),
    }),
  localHistoryRecoveryResumeExport: (storePath: string, exportId: string, jobKey: string) =>
    call<string>("local_history_recovery_resume_export", { storePath, exportId, jobKey }),
  localHistoryRecoveryCancelExport: (storePath: string, exportId: string) =>
    call<void>("local_history_recovery_cancel_export", { storePath, exportId }),
  /** ローカル履歴ビジュアル（タイムライン・2 時点比較・お気に入り写真・設定・容量）。 */
  localHistoryVisualList: (
    storePath: string,
    avatarId: string | null = null,
    filter: string | null = null,
  ) =>
    call<VisualTimelineReply>("local_history_visual_list", {
      storePath,
      avatarId: avatarId ?? null,
      filter: filter ?? null,
    }),
  localHistoryVisualCompare: (
    storePath: string,
    leftId: string,
    rightId: string,
    avatarId: string | null = null,
  ) =>
    call<VisualCompareReply>("local_history_visual_compare", {
      storePath,
      leftId,
      rightId,
      avatarId: avatarId ?? null,
    }),
  localHistoryVisualSetStar: (
    storePath: string,
    visualId: string,
    starred: boolean,
    promoteWorkingBackup?: boolean,
    note: string | null = null,
  ) =>
    call<VisualTimelineItem>("local_history_visual_set_star", {
      storePath,
      visualId,
      starred,
      promoteWorkingBackup: promoteWorkingBackup ?? null,
      note: note ?? null,
    }),
  localHistoryVisualAttachPhoto: (
    storePath: string,
    avatarId: string,
    filePath: string,
    targetPointId: string | null = null,
    note: string | null = null,
    takenAt: string | null = null,
  ) =>
    call<VisualTimelineItem>("local_history_visual_attach_photo", {
      storePath,
      avatarId,
      targetPointId: targetPointId ?? null,
      filePath,
      note: note ?? null,
      takenAt: takenAt ?? null,
    }),
  localHistoryVisualUpdateAvatar: (
    storePath: string,
    avatarId: string,
    opts: VisualUpdateAvatarOptions,
  ) =>
    call<VisualAvatarSummary>("local_history_visual_update_avatar", {
      storePath,
      avatarId,
      ...opts,
    }),
  localHistoryVisualSettings: (
    storePath: string,
    patch: Partial<VisualSettings> | null = null,
  ) =>
    call<VisualSettings>("local_history_visual_settings", {
      storePath,
      patch: patch ? toVisualSettingsWirePatch(patch) : null,
    }),
  localHistoryVisualStorage: (storePath: string) =>
    call<VisualStorageBreakdown>("local_history_visual_storage", { storePath }),
  localHistoryVisualClearCache: (storePath: string) =>
    call<VisualCacheClearResult>("local_history_visual_clear_cache", { storePath }),
  localHistoryVisualRequestRecapture: (
    storePath: string,
    avatarId: string,
    evalMode?: "saved_assets" | "post_build" | null,
  ) =>
    call<unknown>("local_history_visual_request_recapture", {
      storePath,
      avatarId,
      evalMode: evalMode ?? null,
    }),
  localHistoryVisualEnsureFullCache: (storePath: string, visualId: string) =>
    call<VisualFullCachePaths>("local_history_visual_ensure_full_cache", {
      storePath,
      visualId,
    }),
  localHistoryGithubCandidates: () =>
    call<GithubHistoryCandidate[]>("local_history_github_candidates"),
  localHistoryImportGithub: (storeId: string) =>
    call<number>("local_history_import_github", { storeId }),
  localHistoryMoveStore: (storePath: string, newParentDir: string) =>
    call<LocalHistoryMoveStoreResult>("local_history_move_store", {
      storePath,
      newParentDir,
    }),
  listenLocalHistoryChanged: (onChanged: () => void) => listenLocalHistoryChanged(onChanged),
};

export interface VisualFullCachePaths {
  fullBodyPath?: string | null;
  facePath?: string | null;
  manualPath?: string | null;
}

export interface GithubHistoryCandidate {
  storeId: string;
  displayName: string;
  projectPath: string;
  lastCapturedAt: string | null;
  unavailable: string | null;
}

export interface LocalHistoryMoveStoreResult {
  oldStorePath: string;
  newStorePath: string;
  verifiedPoints: number;
  verifiedVisualBlobs: number;
  warning?: string | null;
}

export async function listenLocalHistoryChanged(onChanged: () => void): Promise<() => void> {
  if (!isTauri()) return () => undefined;
  const { listen } = await import("@tauri-apps/api/event");
  return listen("local-history-changed", () => onChanged());
}

export async function copyClassificationFeedback(scope: ClassificationFeedbackScope): Promise<void> {
  const json = await api.classificationFeedback(scope);
  if (!navigator.clipboard?.writeText) {
    throw new Error("クリップボードにコピーできません");
  }
  await navigator.clipboard.writeText(json);
}

export async function saveClassificationFeedback(
  scope: ClassificationFeedbackScope,
): Promise<"saved" | "cancelled"> {
  if (!isTauri()) {
    downloadJson(CLASSIFICATION_FEEDBACK_FILENAME, await api.classificationFeedback(scope));
    return "saved";
  }
  const { save } = await import("@tauri-apps/plugin-dialog");
  const selected = await save({
    title: "分類改善用データを保存",
    defaultPath: CLASSIFICATION_FEEDBACK_FILENAME,
    filters: [{ name: "JSON", extensions: ["json"] }],
  });
  if (typeof selected !== "string") return "cancelled";
  await api.saveClassificationFeedback(scope, selected);
  return "saved";
}

function downloadJson(filename: string, json: string) {
  const blob = new Blob([json], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export async function saveLibraryAndScan(folder: string): Promise<ScanReport> {
  const saved = await api.updateSettings({ libraryFolder: folder });
  return api.scanLibrary(saved.libraryFolder);
}

export async function revealInFolder(path: string): Promise<void> {
  if (!isTauri()) return;
  const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
  await revealItemInDir(path);
}

/** フォルダを選ぶ OS のダイアログ。`title` はダイアログの題（何のためのフォルダか）。 */
export async function chooseFolder(title = "アセットのフォルダを選ぶ"): Promise<string | null> {
  if (!isTauri()) {
    throw new Error("フォルダ選択はデスクトップアプリで使えます");
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const selected = await open({
    directory: true,
    multiple: false,
    title,
  });
  return typeof selected === "string" ? selected : null;
}

/** Unity 本体を選ぶ。Windows は Unity.exe、Mac は Unity.app、Linux は Unity。 */
export async function chooseUnityEditor(): Promise<string | null> {
  if (!isTauri()) {
    throw new Error("Unity の選択はデスクトップアプリで使えます");
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const windows = navigator.userAgent.includes("Windows");
  const selected = await open({
    directory: false,
    multiple: false,
    title: "Unity 本体を選ぶ",
    ...(windows ? { filters: [{ name: "Unity", extensions: ["exe"] }] } : {}),
  });
  return typeof selected === "string" ? selected : null;
}

/** アバターのヒーロー画像を選ぶ。読み込みと検証は Rust 側で行う。 */
export async function chooseHeroImage(): Promise<string | null> {
  if (!isTauri()) {
    throw new Error("画像の選択はデスクトップアプリで使えます");
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const selected = await open({
    directory: false,
    multiple: false,
    title: "ヒーロー画像を選ぶ",
    filters: [{ name: "画像", extensions: ["png", "jpg", "jpeg", "webp"] }],
  });
  return typeof selected === "string" ? selected : null;
}

/** プロジェクトのサムネイル画像を選ぶ。読み込みと検証は Rust 側で行う。 */
export async function chooseProjectThumbnail(): Promise<string | null> {
  if (!isTauri()) {
    throw new Error("画像の選択はデスクトップアプリで使えます");
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const selected = await open({
    directory: false,
    multiple: false,
    title: "プロジェクトのサムネイルを選ぶ",
    filters: [{ name: "画像", extensions: ["png", "jpg", "jpeg", "webp"] }],
  });
  return typeof selected === "string" ? selected : null;
}

/** 改変アルバムに追加するお気に入り写真を選ぶ。読み込みと検証は Rust 側で行う。 */
export async function chooseHistoryPhoto(): Promise<string | null> {
  if (!isTauri()) {
    throw new Error("写真の選択はデスクトップアプリで使えます");
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const selected = await open({
    directory: false,
    multiple: false,
    title: "お気に入り写真を選ぶ",
    filters: [{ name: "画像", extensions: ["png", "jpg", "jpeg", "webp"] }],
  });
  return typeof selected === "string" ? selected : null;
}

/** 改変履歴の移動先フォルダを選ぶ（L07）。 */
export function chooseHistoryMoveDestination(): Promise<string | null> {
  return chooseFolder("バックアップ先を選択 · この中に現在と同じ名前の履歴フォルダを作成します");
}

export async function openExternal(url: string): Promise<void> {
  if (!isTauri()) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  const { openUrl } = await import("@tauri-apps/plugin-opener");
  await openUrl(url);
}

export interface BoothLinkDeps {
  settings: () => Promise<Pick<Settings, "builtinBrowser" | "boothLinkTarget">>;
  openBuiltin: (url: string) => Promise<unknown>;
  openExternal: (url: string) => Promise<void>;
}

/** Product links only. Other URLs stay on openExternal. */
export async function openBoothLinkWith(url: string, deps: BoothLinkDeps): Promise<"builtin" | "external"> {
  let useBuiltin = false;
  try {
    const settings = await deps.settings();
    useBuiltin = settings.builtinBrowser && settings.boothLinkTarget === "builtin";
  } catch {
    useBuiltin = false;
  }
  if (useBuiltin) {
    try {
      await deps.openBuiltin(url);
      return "builtin";
    } catch {
      // Busy, disabled, or any other failure opens the system browser.
    }
  }
  await deps.openExternal(url);
  return "external";
}

export async function openBoothLink(url: string): Promise<void> {
  await openBoothLinkWith(url, {
    settings: () => api.settings(),
    openBuiltin: (target) => api.browserAction({ kind: "newTab", url: target }),
    openExternal,
  });
}

/** スキャン済み・記録済みのファイルだけを Rust 側で確かめてから開く。 */
export async function openLocal(path: string): Promise<void> {
  await call<void>("open_local_path", { path });
}

/**
 * The built-in browser changed. The app sends the new numbered state with the event; `null` means
 * "read it again" (the browser preview, or a state the app could not build). Use `src/browserStore.ts`.
 */
export function listenBrowserChanged(onChanged: (state: BrowserState | null) => void): Promise<() => void> {
  if (!isTauri()) return import("./preview/browser").then(({ onPreviewBrowserChanged }) => onPreviewBrowserChanged(() => onChanged(null)));
  return import("@tauri-apps/api/event").then(({ listen }) =>
    listen<BrowserState | null>("browser-state-changed", (event) => onChanged(event.payload ?? null)),
  );
}

/** The app moved the browser into the right panel (or opened it there) and wants the tab shown. */
export function listenBrowserPanelRequested(onRequested: (tabId?: string) => void): Promise<() => void> {
  if (!isTauri()) return import("./preview/browser").then(({ onPreviewBrowserPanelRequested }) => onPreviewBrowserPanelRequested(onRequested));
  return import("@tauri-apps/api/event").then(({ listen }) =>
    listen<string>("browser-panel-requested", (event) => onRequested(event.payload)),
  );
}

export async function listenBrowserControlEvents(onFocus: () => void, onError: (message: string) => void): Promise<() => void> {
  if (!isTauri()) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  const [focus, error] = await Promise.all([listen("browser-focus-address", onFocus), listen<string>("browser-operation-error", (event) => onError(event.payload))]);
  return () => { focus(); error(); };
}

export interface ExistingImportChoice { boothId: string; title: string; variation: string; filename: string; sizeBytes: number | null; registered: boolean }
export interface ExistingImportEntry { path: string; filename: string; size: number; status: "matched" | "review" | "unmatched" | "registered"; choices: ExistingImportChoice[] }
export interface ExistingImportPreview { entries: ExistingImportEntry[]; truncated: boolean }
/** 選んだファイルの扱い。register は元の場所のまま、move はライブラリへ移す、copy はライブラリへ写す。 */
export type ExistingImportMode = "register" | "move" | "copy";
export interface ExistingImportSelection { path: string; boothId: string; variation: string; filename: string; size: number }
