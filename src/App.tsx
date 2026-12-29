import { useAssetUpdateNotice } from "./useAssetUpdateNotice";
import { Fragment, createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  api,
  appVersion,
  isTauri,
  listenBoothAccountNotice,
  listenBoothAccountsChanged,
  listenBoothUsed,
  listenExtensionBridgeChanged,
  listenProgress,
  onRefresh,
} from "./api";
import { AvatarsPage } from "./pages/AvatarsPage";
import { AvatarDetailPage } from "./pages/AvatarDetailPage";
import { ImportPage } from "./pages/ImportPage";
import { ClassificationLogPage } from "./pages/ClassificationLogPage";
import { AssetUpdateLogPage } from "./pages/AssetUpdateLogPage";
import { SettingsPage } from "./pages/SettingsPage";
import { installHashGate } from "./leaveGuard";
import { AgentPermissionsPage } from "./pages/AgentPermissionsPage";
import { WorldsPage } from "./pages/WorldsPage";
import { ProjectsPage } from "./pages/ProjectsPage";
import { ProjectSyncPage } from "./pages/ProjectSyncPage";
import { BackupRecoveryNotice } from "./components/BackupRecoveryNotice";
import { LocalHistoryPage } from "./pages/LocalHistoryPage";
import { ProjectSyncCloseNotice } from "./components/projectSync/ProjectSyncCloseNotice";
import { useProjectSyncRoute } from "./projectSyncBackground";
import { ProjectDetailPage } from "./pages/ProjectDetailPage";
import type { ProjectView } from "./unityProjects";
import { AssetsPage } from "./pages/AssetsPage";
import { AssetWorkspace, SidebarFavorites } from "./components/AssetWorkspace";
import { SearchPage } from "./pages/SearchPage";
import { PurchasesPage } from "./pages/PurchasesPage";
import { claimWindowsAvHint } from "./unityOpen";
import { SetupWizard, classificationRunning, setupLanding } from "./pages/SetupWizard";
import { AvatarGenreColumn, GenreColumn } from "./components/GenreColumn";
import { SettingsRail } from "./components/SettingsNav";
import { SettingsNavProvider } from "./settingsNavContext";
import { AvatarGenreProvider } from "./avatarGenreContext";
import { ResizeSeparator } from "./components/ResizeSeparator";
import { GenreBrowseProvider } from "./genreBrowseContext";
import { useAppLayout } from "./useAppLayout";
import { openPageSection, openSettingsSection } from "./anchorScroll";
import { UI_GENRE_WIDTH, UI_RAIL_COLLAPSED_WIDTH, UI_RAIL_WIDTH, UI_SEPARATOR_PX } from "./uiLayout";
import { AppUpdaterProvider, useStartupUpdateCheck } from "./useAppUpdater";
import { distributionLabel, isStore } from "./distribution";
import { SidebarAssetUpdateButton, useSidebarAssetUpdate } from "./components/SidebarAssetUpdateButton";
import { SidebarUpdaterBadge } from "./components/SidebarUpdaterBadge";
import { SidebarDownloads } from "./components/SidebarDownloads";
import { SidebarAvatars, useSidebarAvatars } from "./components/SidebarAvatars";
import { sidebarAvatarCurrent } from "./sidebarAvatars";
import { useUnityOpen, type UnityOpenTarget, type UnitySetOpenTarget } from "./components/UnityOpenDialog";
import { DownloadsProvider, useDownloadBoard } from "./useDownloads";
import { AssetUpdatePrompt } from "./components/AssetUpdatePrompt";
import type { AssetUpdateStatus, BoothAccountsState, LibraryStats } from "./types";
import {
  EMPTY_PROGRESS,
  applyProgress,
  nextPruneDelay,
  progressStrip,
  pruneProgress,
  workInProgress as anyWorkInProgress,
} from "./progress";
import type { ProgressBoard } from "./progress";
import {
  accountAfterLogout,
  accountLabel,
  applyAccountResult,
  checkingAccount,
  type AccountSnapshot,
} from "./accountStatus";
import { SidebarClassificationHint } from "./components/SidebarClassificationHint";
import { RailIndicator } from "./components/RailIndicator";
import { DesktopTitleBar } from "./components/DesktopTitleBar";
import { NavIcon, SidebarToggleIcon, type NavIconName } from "./components/navIcons";
import { RightPanelColumn, RightPanelLauncher, RightPanelProvider, useRightPanelState } from "./components/RightPanel";
import { ContextMenuProvider, contextMenuProps, useContextMenu, type ContextMenuEntry } from "./components/ContextMenu";
import { errorText } from "./ui";
import { AssetSetsPage } from "./pages/AssetSetsPage";
import { AssetSetsProvider, AssetSetIndicator } from "./assetSets";
import { BrowserAutoClassification } from "./components/BrowserAutoClassification";
import { useExtensionRoute, useExtensionUnityOpen } from "./extensionRoute";
import { ErrorBanner, NoticeBanner } from "./components/NoticeBanner";
import { ProgressStripBar } from "./components/ProgressStripBar";
import { AppErrorBoundary } from "./components/AppErrorBoundary";
import type { NoticeAction, NotifyOptions } from "./notice";
import { noticeAction, useBanners } from "./useBanners";
import { readScrollTop, restoreScrollTop, writeScrollTop } from "./viewState";

export type { NoticeAction, NotifyOptions } from "./notice";

type Page = "avatars" | "avatar" | "assets" | "worlds" | "sets" | "projects" | "project-sync" | "local-history" | "search" | "purchases" | "classification-log" | "asset-update-log" | "import" | "settings";

interface Route {
  avatarId?: string;
  generic?: boolean;
  page: Page;
  id?: string;
  fileBoothId?: string;
  genre?: string;
  /** アセット・ワールドの一覧で、ほかの画面から開いた商品（`#/assets/item/<商品ID>`）。 */
  focus?: string;
  /** 購入履歴のタブ（履歴 / アバター別）と、アバター別から開いたときの絞り込み。 */
  purchaseView?: "history" | "summary";
  purchaseGroup?: string;
  purchaseYear?: number | null;
  projectView?: ProjectView;
  projectAvatarKey?: string;
}

function decodePart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export { noticeAction };

interface ShellValue {
  revision: number;
  refresh: () => void;
  /** 情報通知。時間で消える。失敗や注意を含むときは `{ persist: true }` で残す。 */
  notify: (message: string, action?: NoticeAction | (() => void), options?: NotifyOptions) => void;
  fail: (message: string) => void;
  builtinBrowser: boolean;
  showAdultImages: boolean;
  accountView?: AccountSnapshot;
  refreshAccount: () => void;
  markAccountLoggedOut?: (accountId?: string | null) => void;
  boothAccounts?: BoothAccountsState | null;
  refreshBoothAccounts?: () => void;
  workInProgress: boolean;
  /** 進行中・直近の仕事の進捗（裏で動く仕事を含む）。 */
  progressBoard?: ProgressBoard;
  /** Library-wide search text, shared by the sidebar search box and the search page. */
  searchQuery: string;
  setSearchQuery: (query: string) => void;
  /** True when the title bar or expanded sidebar contains the search input. */
  sidebarSearchVisible?: boolean;
  /** アセット更新の現在の状態と手動確認（サイドバーのボタンと共有する）。 */
  assetUpdate?: {
    status: AssetUpdateStatus | null;
    running: boolean;
    run: () => Promise<void>;
    refresh: () => void;
  };
  /** 検査付きの Unity / 関連付け起動（単体 .unitypackage の「開く」経路もここへ統一する）。 */
  openInUnity?: (target: UnityOpenTarget) => Promise<void>;
  /** マイセットの一括 Import（計画・依存関係確認・検査・順次受け渡し）。 */
  openSetInUnity?: (target: UnitySetOpenTarget) => Promise<void>;
}

const ShellContext = createContext<ShellValue | null>(null);

/** Lets a single screen part be rendered on its own (tests and previews). */
export const ShellProvider = ShellContext.Provider;

export function useShell(): ShellValue {
  const value = useContext(ShellContext);
  if (!value) throw new Error("shell missing");
  return value;
}

/** ShellProvider が無い単体テストでも落ちずに通知・エラー帯へ連携するためのフック。 */
export function useOptionalShell(): ShellValue | null {
  return useContext(ShellContext);
}

/** 壊れた `#/...`（不正な `%` など）でも描画中に例外を出さず、読めないときはホームにする。 */
export function parseRoute(hash: string): Route {
  try {
    return readRoute(hash);
  } catch {
    return { page: "avatars" };
  }
}

function readRoute(hash: string): Route {
  const raw = hash.replace(/^#/, "") || "/";
  const qIndex = raw.indexOf("?");
  const pathPart = qIndex >= 0 ? raw.slice(0, qIndex) : raw;
  const queryPart = qIndex >= 0 ? raw.slice(qIndex + 1) : "";
  const parts = pathPart.split("/").filter(Boolean);
  if (parts[0] === "avatar" && parts[1]) {
    return {
      page: "avatar",
      id: decodePart(parts[1]),
      fileBoothId: parts[2] === "files" && parts[3] ? decodePart(parts[3]) : undefined,
    };
  }
  if (parts[0] === "sets") {
    const params = new URLSearchParams(queryPart);
    return { page: "sets", id: parts[1] ? decodePart(parts[1]) : undefined,
      avatarId: params.get("avatar") ?? undefined, generic: params.get("generic") === "1" };
  }
  if (parts[0] === "assets" || parts[0] === "worlds") {
    if (parts[1] === "item" && parts[2]) return { page: parts[0], focus: decodePart(parts[2]) };
    return { page: parts[0], genre: parts[1] ? decodePart(parts[1]) : undefined };
  }
  if (parts[0] === "classification-log") {
    return { page: "classification-log", id: parts[1] ? decodePart(parts[1]) : undefined };
  }
  if (parts[0] === "asset-update-log") return { page: "asset-update-log" };
  if (parts[0] === "purchases") {
    const yearParam = queryPart ? new URLSearchParams(queryPart).get("year") : null;
    const parsedYear = yearParam && /^\d{4}$/.test(yearParam) ? Number(yearParam) : undefined;
    return {
      page: "purchases",
      purchaseView: parts[1] === "summary" ? "summary" : "history",
      purchaseGroup: parts[1] === "group" && parts[2] ? decodePart(parts[2]) : undefined,
      purchaseYear: parsedYear,
    };
  }
  // The former browser page was merged into import and settings; keep old links working.
  if (parts[0] === "browser") return { page: "import" };
  if (parts[0] === "projects" && parts[1]) {
    const project: Route = { page: "projects", id: decodePart(parts[1]) };
    if (parts[2] === "assets" || parts[2] === "manage" || parts[2] === "history") project.projectView = parts[2];
    if (parts[2] === "avatar" && parts[3]) project.projectAvatarKey = decodePart(parts[3]);
    return project;
  }
  if (parts[0] === "settings" && parts[1] === "agent-permissions") {
    return { page: "settings", id: "agent-permissions" };
  }
  if (parts[0] === "import") {
    if (parts[1] === "item" && parts[2]) return { page: "import", focus: decodePart(parts[2]) };
    return { page: "import" };
  }
  if (parts[0] === "project-sync") {
    // `#/project-sync/item/<パス>` はその行を示す（知らせから開くとき）。
    if (parts[1] === "item" && parts[2]) return { page: "project-sync", focus: decodePart(parts[2]) };
    return { page: "project-sync" };
  }
  if (parts[0] === "local-history") {
    if (parts[1] === "item" && parts[2]) return { page: "local-history", focus: decodePart(parts[2]) };
    return { page: "local-history" };
  }
  if (parts[0] === "search" || parts[0] === "settings" || parts[0] === "projects") {
    return { page: parts[0] };
  }
  return { page: "avatars" };
}

function accountsDisplaySignature(state: BoothAccountsState | null): string {
  if (!state) return "";
  return `${state.accounts.length}|${state.accounts
    .map((a) => `${a.id}:${a.name}:${a.color}:${a.isDefault ? 1 : 0}:${a.libraryWalkComplete ? 1 : 0}`)
    .join(",")}`;
}

export default function App() {
  const [version, setVersion] = useState("");
  useEffect(() => { void appVersion().then(setVersion, () => setVersion("未確認")); }, []);
  const [hash, setHash] = useState(window.location.hash);
  const [stats, setStats] = useState<LibraryStats | null>(null);
  const [progressBoard, setProgressBoard] = useState<ProgressBoard>(EMPTY_PROGRESS);
  const {
    notice,
    noticeQueueCount,
    error,
    errorQueueCount,
    notify,
    fail,
    resolveFailure,
    setError,
    dismissNotice,
    dismissError,
    removeNotice,
    removeError,
    runNoticeAction,
  } = useBanners();
  useAssetUpdateNotice(notify);
  const assetUpdate = useSidebarAssetUpdate(notify, fail);
  const pendingAssetUpdates = assetUpdate.status?.rows.filter((row) => row.enabled && row.changes.length > 0).length ?? 0;
  const pendingUpdateLabel = pendingAssetUpdates > 0 ? `未確認の更新 ${pendingAssetUpdates} 件` : undefined;
  const [revision, setRevision] = useState(0);
  const [searchQuery, setSearchQuery] = useState("");
  // While an IME composition is open in the sidebar box, moving to the search page would
  // unmount the input mid-composition and drop the text being converted.
  const searchComposing = useRef(false);
  const [builtinBrowser, setBuiltinBrowser] = useState(false);
  const [showAdultImages, setShowAdultImages] = useState(false);
  const [extensionConnected, setExtensionConnected] = useState(false);
  const [boothAccounts, setBoothAccounts] = useState<BoothAccountsState | null>(null);
  const accountsSigRef = useRef<string | null>(null);
  const [accountView, setAccountView] = useState<AccountSnapshot>(checkingAccount());
  const accountReload = useRef<() => void>(() => {});
  const accountGeneration = useRef(0);
  const [setupComplete, setSetupComplete] = useState<boolean | null>(null);
  const setupBlocking = setupComplete === false;
  const [checkUpdateOnStartup, setCheckUpdateOnStartup] = useState(false);
  const updateNoticeAction = useRef<NoticeAction | null>(null);
  const updateNoticeShown = useRef(false);
  const route = useMemo(() => parseRoute(hash), [hash]);
  // 拡張の「アプリで開く」で、表示中と同じ行き先がもう一度届いた回数。同じ商品の分類編集を開き直すのに使う。
  const [routeRepeat, setRouteRepeat] = useState(0);
  const contentRef = useRef<HTMLDivElement>(null);

  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const progressRef = useRef(progressBoard);
  progressRef.current = progressBoard;

  // 画面の切り替えはすべて hash の変化から。未保存の下書きがある間は、確認が通るまで切り替えない（leaveGuard.ts）。
  useEffect(() => installHashGate(window, setHash), []);
  const repeatRoute = useCallback(() => setRouteRepeat((value) => value + 1), []);
  useExtensionRoute(repeatRoute);

  const hashRef = useRef(hash);
  hashRef.current = hash;
  // 位置を戻している間は保存しない（戻した直後のページは短く、切り詰められた位置で保存値を上書きしてしまう）。
  const restoringScroll = useRef(false);

  useEffect(() => {
    const pane = contentRef.current;
    if (!pane) return;
    const onScroll = () => {
      if (restoringScroll.current) return;
      writeScrollTop(hashRef.current, pane.scrollTop);
    };
    pane.addEventListener("scroll", onScroll, { passive: true });
    return () => pane.removeEventListener("scroll", onScroll);
  }, []);

  useLayoutEffect(() => {
    const pane = contentRef.current;
    if (!pane) return;
    const resetOnly = Boolean(route.fileBoothId || route.focus);
    const saved = resetOnly ? 0 : readScrollTop(hash);
    if (saved <= 0) {
      restoringScroll.current = false;
      pane.scrollTop = 0;
      return;
    }
    // 一覧のデータが届いて高さが足りるまで当て直す。利用者が自分で動かしたら、そこでやめて保存を再開する。
    const inputs = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    let settled = false;
    let stop = () => {};
    restoringScroll.current = true;
    stop = restoreScrollTop(pane, saved, {
      onSettled: () => {
        settled = true;
        restoringScroll.current = false;
        for (const name of inputs) window.removeEventListener(name, stop, true);
      },
    });
    if (!settled) {
      for (const name of inputs) window.addEventListener(name, stop, { capture: true, passive: true, once: true });
    }
    return stop;
  }, [hash, route.fileBoothId, route.focus]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.shiftKey) return;
      if (!(event.ctrlKey || event.metaKey)) return;
      const key = event.key.toLowerCase();
      if (key === "k") {
        event.preventDefault();
        const sidebarInput = document.querySelector<HTMLInputElement>(".sidebar-search input");
        if (sidebarInput) {
          sidebarInput.focus();
          sidebarInput.select();
          return;
        }
        window.location.hash = "#/search";
        window.setTimeout(() => {
          const pageInput = document.querySelector<HTMLInputElement>(".search-page-input");
          pageInput?.focus();
          pageInput?.select();
        }, 40);
      } else if (event.key === ",") {
        event.preventDefault();
        if (parseRoute(window.location.hash).page !== "settings") {
          openSettingsSection("settings-general");
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => onRefresh(refresh), [refresh]);

  // 画面ごとの Provider が切り替わると .main も入れ替わるため、表示中のバーに合わせて監視し直す。
  const topbarRef = useCallback((bar: HTMLDivElement | null) => {
    const pane = bar?.parentElement;
    if (!bar || !pane || typeof ResizeObserver === "undefined") return;
    const update = () => pane.style.setProperty("--topbar-height", `${Math.ceil(bar.getBoundingClientRect().height)}px`);
    const observer = new ResizeObserver(update);
    observer.observe(bar);
    update();
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let stop = () => undefined as void;
    let alive = true;
    import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen("library-changed", () => {
          if (alive) refresh();
        }),
      )
      .then((unlisten) => {
        stop = unlisten;
      });
    return () => {
      alive = false;
      stop();
    };
  }, [refresh]);

  // ほかの通知の後ろで待機している間は、まだ表示済みにしない。
  useEffect(() => {
    if (!notice || notice.action !== updateNoticeAction.current) return;
    if (!checkUpdateOnStartup) {
      dismissNotice(notice.id);
    } else if (!updateNoticeShown.current && setupComplete) {
      updateNoticeShown.current = true;
      void api.updateSettings({ startupUpdateNotice: false }).catch((err) => fail(errorText(err)));
    }
  }, [notice, checkUpdateOnStartup, setupComplete, dismissNotice, fail]);

  useEffect(() => {
    let cancelled = false;
    const settings = api.settings();
    const setup = api.setupStatus();
    void Promise.all([settings, setup]).then(([saved, status]) => {
      if (cancelled || !status.complete || !saved.windowsAvScanSupported || saved.windowsAvScan || !claimWindowsAvHint()) return;
      notify("Windows の追加検査（AMSI）を利用できます。外部へのサンプル提出に関する注意点を確認してから有効にしてください。", {
        label: "セキュリティ設定へ", run: () => openSettingsSection("settings-unity-av-scan"),
      }, { persist: true });
    }, () => undefined);
    settings.then(
      (value) => {
        if (!cancelled) {
          setBuiltinBrowser(value.builtinBrowser);
          setShowAdultImages(value.showAdultImages === true);
          setCheckUpdateOnStartup(!isStore() && value.checkUpdateOnStartup);
          if (!isStore() && value.checkUpdateOnStartup && value.startupUpdateNotice && !updateNoticeAction.current) {
            updateNoticeAction.current = {
              label: "オフに戻す",
              run: () => {
                void api.updateSettings({ checkUpdateOnStartup: false }).then(() => {
                  setCheckUpdateOnStartup(false);
                  refresh();
                  notify("起動時のアップデート確認をオフに戻しました。");
                }, (err) => fail(`オフに戻せませんでした。${errorText(err)}`));
              },
            };
            notify("起動時に GitHub でアップデートを確認する設定をオンにしました。", updateNoticeAction.current, { persist: true });
          }
        }
      },
      () => {
        if (!cancelled) {
          setBuiltinBrowser(false);
          setShowAdultImages(false);
        }
      },
    );
    setup.then(
      (value) => {
        if (!cancelled) setSetupComplete(value.complete);
      },
      () => {
        if (!cancelled) setSetupComplete(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [revision, notify, refresh, fail]);

  // 「プロジェクト同期」（既定オフ）。オンのときだけサイドバーに出す。null はまだ読んでいない。
  const [projectSyncEnabled, setProjectSyncEnabled] = useState<boolean | null>(null);
  useEffect(() => {
    let cancelled = false;
    api.projectSyncStatus().then(
      (value) => { if (!cancelled) setProjectSyncEnabled(value.enabled); },
      () => { if (!cancelled) setProjectSyncEnabled(false); },
    );
    return () => { cancelled = true; };
  }, [revision]);
  // オフのまま開かれたら（オフにした直後・古いリンク）、最初の画面へ戻す。
  useEffect(() => {
    if (projectSyncEnabled === false && route.page === "project-sync") window.location.hash = "#/";
  }, [projectSyncEnabled, route.page]);
  // OS の通知を押したときの行き先（オンのときだけ聞く）。
  // 同じ行の通知をもう一度押したとき（行き先が今と同じ）に、タブがその行を見せ直すための回数。
  const [projectSyncRepeat, setProjectSyncRepeat] = useState(0);
  const repeatProjectSyncRoute = useCallback(() => setProjectSyncRepeat((value) => value + 1), []);
  useProjectSyncRoute(projectSyncEnabled === true, repeatProjectSyncRoute);

  // 「ローカル履歴（試験的）」（Windows 向け・既定オフ）。オンのときだけサイドバーに出す。
  const [localHistoryEnabled, setLocalHistoryEnabled] = useState<boolean | null>(null);
  useEffect(() => {
    let cancelled = false;
    api.localHistoryStatus().then(
      (value) => { if (!cancelled) setLocalHistoryEnabled(value.supported && value.enabled); },
      () => { if (!cancelled) setLocalHistoryEnabled(false); },
    );
    return () => { cancelled = true; };
  }, [revision]);
  useEffect(() => {
    if (localHistoryEnabled === false && route.page === "local-history") window.location.hash = "#/";
  }, [localHistoryEnabled, route.page]);

  useEffect(() => {
    let cancelled = false;
    api.stats().then(
      (value) => {
        if (!cancelled) setStats(value);
      },
      (err: unknown) => {
        if (!cancelled) setError(errorText(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [revision, setError]);

  useEffect(() => {
    let stop = () => undefined as void;
    let alive = true;
    listenProgress((next) => {
      if (!alive) return;
      setProgressBoard((board) => applyProgress(board, next, Date.now()));
    }).then((unlisten) => {
      if (!alive) unlisten();
      else stop = unlisten;
    });
    return () => {
      alive = false;
      stop();
    };
  }, []);

  // 終わった仕事は少し残してから消す（docs/design/README.md#進捗）。
  useEffect(() => {
    const delay = nextPruneDelay(progressBoard, Date.now());
    if (delay === null) return;
    const timer = window.setTimeout(() => {
      setProgressBoard((board) => pruneProgress(board, Date.now()));
    }, delay);
    return () => window.clearTimeout(timer);
  }, [progressBoard]);

  const refreshAccount = useCallback(() => {
    accountReload.current();
  }, []);

  const refreshBoothAccounts = useCallback(() => {
    void api.boothAccounts().then(
      (state) => {
        accountsSigRef.current = accountsDisplaySignature(state);
        setBoothAccounts(state);
      },
      () => {},
    );
  }, []);

  const loadedDefaultAccountId = boothAccounts?.defaultAccountId ?? null;
  const defaultAccountId = loadedDefaultAccountId ?? "default";

  const markAccountLoggedOut = useCallback(
    (accountId?: string | null) => {
      if (!accountId || accountId === defaultAccountId) {
        accountGeneration.current += 1;
        setAccountView(accountAfterLogout());
      }
    },
    [defaultAccountId],
  );

  useEffect(() => {
    if (!builtinBrowser) {
      accountsSigRef.current = null;
      setBoothAccounts(null);
      return;
    }
    let alive = true;
    void api.boothAccounts().then(
      (state) => {
        if (alive) {
          accountsSigRef.current = accountsDisplaySignature(state);
          setBoothAccounts(state);
        }
      },
      () => {},
    );
    let stopChanged = () => undefined as void;
    let stopNotice = () => undefined as void;
    void listenBoothAccountsChanged((state) => {
      if (!alive) return;
      const nextSig = accountsDisplaySignature(state);
      const changed = accountsSigRef.current !== null && accountsSigRef.current !== nextSig;
      accountsSigRef.current = nextSig;
      setBoothAccounts(state);
      if (changed) refresh();
    }).then((unlisten) => {
      if (!alive) unlisten();
      else stopChanged = unlisten;
    });
    void listenBoothAccountNotice((message) => {
      if (alive && message) notify(message, undefined, { persist: true });
    }).then((unlisten) => {
      if (!alive) unlisten();
      else stopNotice = unlisten;
    });
    return () => {
      alive = false;
      stopChanged();
      stopNotice();
    };
  }, [builtinBrowser, notify, refresh]);

  useEffect(() => {
    if (!builtinBrowser || !loadedDefaultAccountId) {
      accountReload.current = () => {};
      setAccountView(checkingAccount());
      return;
    }
    let alive = true;
    setAccountView(checkingAccount());
    const load = () => {
      const ticket = ++accountGeneration.current;
      void api.boothAccount(loadedDefaultAccountId).then(
        (value) => {
          if (!alive) return;
          setAccountView((previous) =>
            applyAccountResult(previous, accountGeneration.current, ticket, { ok: true, account: value }),
          );
        },
        () => {
          if (!alive) return;
          setAccountView((previous) =>
            applyAccountResult(previous, accountGeneration.current, ticket, { ok: false }),
          );
        },
      );
    };
    accountReload.current = load;
    load();
    let stop = () => undefined as void;
    void listenBoothUsed((usedAccountId) => {
      if (!alive) return;
      if (!usedAccountId || usedAccountId === loadedDefaultAccountId) {
        load();
      } else {
        void api.boothAccount(usedAccountId).catch(() => undefined);
      }
    }).then((unlisten) => {
      if (!alive) unlisten();
      else stop = unlisten;
    });
    return () => {
      alive = false;
      accountReload.current = () => {};
      stop();
    };
  }, [builtinBrowser, loadedDefaultAccountId]);

  useEffect(() => {
    if (builtinBrowser) {
      setExtensionConnected(false);
      return;
    }
    let alive = true;
    let stop = () => undefined as void;
    void api.integrationStatus().then(
      (next) => {
        if (alive) setExtensionConnected(Boolean(next.extensionBridgeConnected));
      },
      () => undefined,
    );
    void listenExtensionBridgeChanged((connected) => {
      if (alive) setExtensionConnected(connected);
    }).then((unlisten) => {
      if (!alive) unlisten();
      else stop = unlisten;
    });
    return () => {
      alive = false;
      stop();
    };
  }, [builtinBrowser, revision]);

  const unityOpen = useUnityOpen({ notify, fail });
  useExtensionUnityOpen(unityOpen.open);
  const downloads = useDownloadBoard({
    notify,
    fail,
    resolveFailure,
    refresh,
    openInUnity: unityOpen.open,
    defaultAccountId: loadedDefaultAccountId,
    extensionConnected: builtinBrowser ? undefined : extensionConnected,
  });
  // BOOTH からの受け取りは上部の帯に出さず、サイドバーの「ダウンロード」に出す。アプリ更新の再起動は待つ。
  const working = anyWorkInProgress(progressBoard) || downloads.active > 0;
  const strip = progressStrip(progressBoard);
  const density =
    route.page === "settings"
      ? "density-roomy"
      : route.page === "avatars" || route.page === "avatar" || route.page === "assets" || route.page === "worlds" || route.page === "projects" || route.page === "search" || route.page === "purchases" || route.page === "classification-log" || route.page === "asset-update-log"
        ? "density-compact"
        : "";
  const browseKind = route.page === "assets" ? "asset" : route.page === "worlds" ? "world" : null;
  const browseBase = browseKind === "asset" ? "#/assets" : "#/worlds";
  const avatarGenreId = route.page === "avatar" && route.id ? route.id : null;
  // 設定画面のカテゴリも、ジャンル列と同じ 2 本目の列に置く（SettingsRail）。
  const settingsColumn = route.page === "settings";
  const rightPanel = useRightPanelState(fail, { builtinBrowser });
  const layout = useAppLayout(browseKind !== null || avatarGenreId !== null || settingsColumn, rightPanel);
  const collapsed = layout.railCollapsed;
  const frame = window.__LIBMANOR_FRAME__ ?? (document.documentElement.dataset.frame === "web" ? "web" : undefined);
  const sidebarSearchVisible = !!frame || !collapsed;
  const assetUpdateValue = useMemo(
    () => ({
      status: assetUpdate.status,
      running: assetUpdate.running,
      run: assetUpdate.run,
      refresh: assetUpdate.refresh,
    }),
    [assetUpdate.status, assetUpdate.running, assetUpdate.run, assetUpdate.refresh],
  );
  const shell = useMemo<ShellValue>(
    () => ({
      revision,
      refresh,
      notify,
      fail,
      builtinBrowser,
      showAdultImages,
      accountView,
      refreshAccount,
      markAccountLoggedOut,
      boothAccounts,
      refreshBoothAccounts,
      workInProgress: working,
      progressBoard,
      searchQuery,
      setSearchQuery,
      sidebarSearchVisible,
      assetUpdate: assetUpdateValue,
      openInUnity: unityOpen.open,
      openSetInUnity: unityOpen.openSet,
    }),
    [
      revision,
      refresh,
      notify,
      fail,
      builtinBrowser,
      showAdultImages,
      accountView,
      refreshAccount,
      markAccountLoggedOut,
      boothAccounts,
      refreshBoothAccounts,
      working,
      progressBoard,
      searchQuery,
      sidebarSearchVisible,
      assetUpdateValue,
      unityOpen.open,
      unityOpen.openSet,
    ],
  );
  const { setGenreCollapsed, genreCollapsedSaved } = layout;
  const toggleGenre = useCallback(() => setGenreCollapsed(!genreCollapsedSaved), [setGenreCollapsed, genreCollapsedSaved]);
  const showGenreIconsNow = useCallback(() => setGenreCollapsed(true), [setGenreCollapsed]);
  const showGenreIcons = layout.genreCanCollapse ? showGenreIconsNow : undefined;
  const sidebarAvatars = useSidebarAvatars(revision, fail);
  // An avatar that has its own row in 「よく使うアバター」 is marked there, not on 「アバター」.
  const sidebarAvatarId = sidebarAvatarCurrent(sidebarAvatars.ids, sidebarAvatars.cards, route.page === "avatar" ? (route.id ?? null) : null);
  const navItems: { href: string; label: string; icon: NavIconName; active: boolean; count?: number; group: 0 | 1 | 2 | 3 }[] = [
    { href: "#/search", label: "検索", icon: "search", active: route.page === "search", group: 0 },
    { href: "#/", label: "アバター", icon: "avatars", active: route.page === "avatars" || (route.page === "avatar" && sidebarAvatarId === null), count: stats?.ownedAvatars ?? 0, group: 1 },
    { href: "#/assets", label: "アセット", icon: "assets", active: route.page === "assets", group: 1 },
    { href: "#/worlds", label: "ワールド", icon: "worlds", active: route.page === "worlds", group: 1 },
    { href: "#/sets", label: "マイセット", icon: "sets", active: route.page === "sets", group: 1 },
    { href: "#/projects", label: "プロジェクト", icon: "projects", active: route.page === "projects", group: 2 },
    ...(projectSyncEnabled ? [{ href: "#/project-sync", label: "プロジェクト同期", icon: "project-sync" as const, active: route.page === "project-sync", group: 2 as const }] : []),
    ...(localHistoryEnabled ? [{ href: "#/local-history", label: "改変履歴", icon: "local-history" as const, active: route.page === "local-history", group: 2 as const }] : []),
    { href: "#/purchases", label: "購入履歴", icon: "purchases", active: route.page === "purchases", group: 2 },
    { href: pendingAssetUpdates > 0 ? "#/asset-update-log" : "#/classification-log", label: "ログ", icon: "log", active: route.page === "classification-log" || route.page === "asset-update-log", group: 2 },
    { href: "#/import", label: "インポート", icon: "import", active: route.page === "import", group: 3 },
    { href: "#/settings", label: "設定", icon: "settings", active: route.page === "settings", group: 3 },
  ];
  const visibleNavItems = navItems.filter(item => (!sidebarSearchVisible || item.icon !== "search") && item.icon !== "settings");

  // Pages read the shell and the panel through context. Dragging the right panel's edge or a
  // notice in the top bar draws the app shell again, but not the page itself.
  const acknowledgeAssetUpdate = assetUpdate.refresh;
  const routeContent = useMemo(
    () => (
      <main className={`content ${density}`}>
        <AppErrorBoundary resetKey={hash}>
          {route.page === "avatars" && <AvatarsPage />}
          {route.page === "avatar" && route.id && (
            <AvatarDetailPage id={route.id} fileBoothId={route.fileBoothId} />
          )}
          {route.page === "assets" && <AssetsPage key={hash} />}
          {route.page === "worlds" && <WorldsPage />}
          {route.page === "sets" && <AssetSetsPage id={route.id} avatarId={route.avatarId} generic={route.generic} />}
          {route.page === "projects" && (route.id
            ? <ProjectDetailPage key={route.id} id={route.id} view={route.projectView} avatarKey={route.projectAvatarKey} />
            : <ProjectsPage />)}
          {route.page === "project-sync" && projectSyncEnabled === true && <ProjectSyncPage focus={route.focus ?? null} focusRequest={projectSyncRepeat} />}
          {route.page === "local-history" && localHistoryEnabled === true && <LocalHistoryPage key={route.focus} focus={route.focus} />}
          {route.page === "search" && <SearchPage localHistoryEnabled={localHistoryEnabled === true} />}
          {route.page === "purchases" && <PurchasesPage view={route.purchaseView ?? "history"} group={route.purchaseGroup} year={route.purchaseYear} />}
          {(route.page === "classification-log" || route.page === "asset-update-log") && <nav className="tabs" aria-label="記録の種類">
            <a className={route.page === "classification-log" ? "tab active" : "tab"} href="#/classification-log" aria-current={route.page === "classification-log" ? "page" : undefined}>分類記録</a>
            <a className={route.page === "asset-update-log" ? "tab active" : "tab"} href="#/asset-update-log" aria-current={route.page === "asset-update-log" ? "page" : undefined} aria-label={pendingUpdateLabel && `アセット更新（${pendingUpdateLabel}）`}>
              アセット更新{pendingUpdateLabel && <span className="count" aria-hidden="true">{pendingAssetUpdates}</span>}
            </a>
          </nav>}
          {route.page === "classification-log" && <ClassificationLogPage boothId={route.id} />}
          {route.page === "asset-update-log" && <AssetUpdateLogPage onAcknowledge={acknowledgeAssetUpdate} />}
          {route.page === "import" && <ImportPage focusBoothId={route.focus} focusRequest={routeRepeat} />}
          {route.page === "settings" && (route.id === "agent-permissions" ? <AgentPermissionsPage /> : <SettingsPage />)}
        </AppErrorBoundary>
      </main>
    ),
    [hash, route, routeRepeat, density, pendingAssetUpdates, pendingUpdateLabel, acknowledgeAssetUpdate, projectSyncEnabled, projectSyncRepeat, localHistoryEnabled],
  );

  const cancelProgressJob = useCallback(
    (job: string) => {
      const work =
        job === "browser-library"
          ? api.cancelBoothLibrary()
          : job === "extract"
            ? api.cancelExtract()
            : job === "browser-purchases"
              ? api.cancelBoothPurchases()
              : null;
      if (work) void work.catch((err: unknown) => fail(errorText(err)));
    },
    [fail],
  );

  const topbarAlerts = (
    <>
      {error && <ErrorBanner key={error.id} error={error} queuedCount={errorQueueCount} onDismiss={dismissError} onRemoved={removeError} />}
      {notice && <NoticeBanner key={notice.id} notice={notice} queuedCount={noticeQueueCount} onDismiss={dismissNotice} onAction={runNoticeAction} onRemoved={removeNotice} />}
      {localHistoryEnabled && <BackupRecoveryNotice onError={fail} />}
      <ProgressStripBar strip={strip} onCancel={cancelProgressJob} />
    </>
  );

  const mainPane = (
    <div className="main" ref={contentRef} hidden={layout.panelMaximized}>
      <div className="topbar" ref={topbarRef}>
        {!frame && <RightPanelLauncher panel={rightPanel} />}
        <AssetSetIndicator />
        {!layout.panelMaximized && topbarAlerts}
      </div>
      {routeContent}
    </div>
  );

  // Open, the genre column can be dragged wider; closed, it keeps its icon width.
  const genreSeparator = !layout.genreVisible ? null : layout.genreCollapsed ? (
    <div className="resize-separator rail-fixed-separator" aria-hidden="true" />
  ) : (
    <ResizeSeparator
      label={settingsColumn ? "設定の項目の幅" : "ジャンル列の幅"}
      value={layout.genreWidth}
      min={UI_GENRE_WIDTH.min}
      max={UI_GENRE_WIDTH.max}
      onChange={layout.setGenreWidth}
      onCommit={layout.persistGenre}
      onReset={() => {
        layout.setGenreWidth(UI_GENRE_WIDTH.default);
        layout.persistGenre(UI_GENRE_WIDTH.default);
      }}
    />
  );

  const openAppUpdateSettings = useCallback(() => openSettingsSection("settings-app-update"), []);

  // セットアップを終えたら、ライブラリの状態に合った画面へ移る（読み込み・分類・探す画面）。
  const finishSetup = useCallback(() => {
    setSetupComplete(true);
    refresh();
    void api.stats().then(
      (latest) => {
        const landing = setupLanding(latest, classificationRunning(progressRef.current));
        if (landing.section) openPageSection(landing.hash, landing.section);
        else window.location.hash = landing.hash;
        notify(landing.message, undefined, { persist: true });
      },
      () => {
        window.location.hash = "#/import";
      },
    );
  }, [refresh, notify]);

  const dismissSetup = useCallback(() => {
    setSetupComplete(true);
    refresh();
  }, [refresh]);

  const searchBox = (
    <div className="sidebar-search">
      <input
        className="search"
        type="search"
        aria-label="ライブラリ・設定を検索"
        placeholder={frame ? "ライブラリ・設定を検索" : "検索"}
        title="ライブラリ・設定を検索"
        value={searchQuery}
        onChange={(event) => {
          setSearchQuery(event.target.value);
          if (!searchComposing.current && route.page !== "search") window.location.hash = "#/search";
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !searchComposing.current && route.page !== "search") {
            window.location.hash = "#/search";
          }
        }}
        onCompositionStart={() => { searchComposing.current = true; }}
        onCompositionEnd={() => {
          searchComposing.current = false;
          if (route.page !== "search") window.location.hash = "#/search";
        }}
      />
    </div>
  );
  const railToggle = !layout.railAuto && (
    <button
      type="button"
      className="rail-toggle"
      aria-expanded={!collapsed}
      aria-controls="main-sidebar-nav"
      aria-label={collapsed ? "サイドバーを開く" : "サイドバーを閉じる"}
      title={collapsed ? "サイドバーを開く" : "サイドバーを閉じる"}
      onClick={() => layout.setRailCollapsed(!collapsed)}
    >
      <SidebarToggleIcon collapsed={collapsed} />
    </button>
  );
  const railInset = (collapsed ? UI_RAIL_COLLAPSED_WIDTH : layout.railWidth) + UI_SEPARATOR_PX;

  return (
    <AppUpdaterProvider>
    <ShellContext.Provider value={shell}>
    <DownloadsProvider value={downloads}>
    <AssetSetsProvider>
    <AssetWorkspace>
    <RightPanelProvider value={rightPanel}>
    <ContextMenuProvider>
      <BrowserAutoClassification railInset={railInset} />
      <AssetUpdatePrompt />
      <ProjectSyncCloseNotice enabled={projectSyncEnabled === true} />
      {unityOpen.dialog}
      {setupComplete === false && (
        <SetupWizard
          onRefresh={refresh}
          onDone={finishSetup}
          onDismiss={dismissSetup}
          stats={stats}
        />
      )}
      {frame && (
        <DesktopTitleBar
          platform={frame}
          blocked={setupBlocking}
          toggle={railToggle}
          search={searchBox}
          panel={<RightPanelLauncher panel={rightPanel} />}
          onError={fail}
        />
      )}
      <div
        className="app app-shell"
        style={layout.gridStyle}
        inert={setupBlocking || undefined}
        {...layout.railMotionAttrs}
      >
        <aside
          className={collapsed ? "rail collapsed" : "rail"}
          data-collapsed={collapsed ? "true" : "false"}
          data-auto-collapsed={layout.railAuto ? "true" : undefined}
        >
          {!frame && (!collapsed || !layout.railAuto) && (
            <div className="rail-head">
              {!collapsed && searchBox}
              {railToggle}
            </div>
          )}
          <nav id="main-sidebar-nav" aria-label="メイン">
            {visibleNavItems.map((item, index) => {
              const prevGroup = index > 0 ? visibleNavItems[index - 1].group : null;
              const isNewGroup = item.group !== prevGroup;
              const groupLabel = item.group === 1 ? "ライブラリ" : item.group === 2 ? "作業・記録" : item.group === 3 ? "管理" : null;
              const updateLabel = item.icon === "log" ? pendingUpdateLabel : undefined;
              const label = updateLabel ? `${item.label}（未確認のアセット更新 ${pendingAssetUpdates} 件）` : undefined;
              return (
                <Fragment key={item.icon}>
                <div className="nav-item-slot">
                  {index > 0 && isNewGroup && (
                    <div className="nav-sep" role="separator" aria-hidden="true" />
                  )}
                  {isNewGroup && groupLabel && (
                    <div className="nav-group-label" aria-hidden="true">{groupLabel}</div>
                  )}
                  <SidebarNavLink
                    item={item}
                    label={label}
                    collapsed={collapsed}
                    pendingAssetUpdates={pendingAssetUpdates}
                    updateLabel={updateLabel}
                  />
                </div>
                {item.icon === "sets" && <SidebarAvatars state={sidebarAvatars} collapsed={collapsed} currentId={sidebarAvatarId}>
                  <SidebarFavorites collapsed={collapsed} hash={hash} />
                </SidebarAvatars>}
                </Fragment>
              );
            })}
            {frame && <RailIndicator />}
          </nav>
          <div className="rail-foot">
            <SidebarClassificationHint revision={revision} compact={collapsed} />
            <SidebarDownloads compact={collapsed} />
            <SidebarNavLink item={navItems.find(item => item.icon === "settings")!} collapsed={collapsed} pendingAssetUpdates={0} />
            <StartupUpdateCheck enabled={checkUpdateOnStartup} />
            <SidebarUpdaterBadge onOpenSettings={openAppUpdateSettings} compact={collapsed} workInProgress={working} />
            <SidebarAssetUpdateButton compact={collapsed} status={assetUpdate.status} running={assetUpdate.running} run={assetUpdate.run} />
            {builtinBrowser ? (
              <AccountPill
                view={accountView}
                accountsState={boothAccounts}
                compact={collapsed}
                onLogin={(accountId) => {
                  void api.openBoothBrowser(accountId ?? defaultAccountId).then(
                    () => refreshAccount(),
                    (err: unknown) => fail(errorText(err)),
                  );
                }}
                onLogout={async () => {
                  await api.clearBoothSession(defaultAccountId);
                  markAccountLoggedOut(defaultAccountId);
                  refresh();
                }}
                onSelectAccount={async (accountId) => {
                  const next = await api.setDefaultBoothAccount(accountId);
                  setBoothAccounts(next);
                  refresh();
                }}
                onAddAccount={async () => {
                  const next = await api.createBoothAccount();
                  setBoothAccounts(next);
                  await api.openBoothBrowser(next.defaultAccountId);
                }}
                onFail={(message) => fail(message)}
              />
            ) : (
              <ExtensionPill
                connected={extensionConnected}
                compact={collapsed}
                onOpenSettings={() => openSettingsSection("settings-booth")}
              />
            )}
            {!collapsed && (
              <div className="rail-status">
                <span className="app-version" title={distributionLabel()}>{version === "未確認" ? "バージョン未確認" : version ? `v${version}` : "バージョン確認中"}</span>
                <span className="rail-status-sep" aria-hidden="true" />
                <span className="rail-status-count">{stats ? `ライブラリ ${stats.products} 商品` : "読み込み中"}</span>
                {!isTauri() && <span className="rail-preview-chip">ブラウザ確認用</span>}
              </div>
            )}
          </div>
        </aside>
        {collapsed ? (
          // Keeps the grid's separator column; the icon rail has a fixed width.
          <div className="resize-separator rail-fixed-separator" aria-hidden="true" />
        ) : (
          <ResizeSeparator
            label="メインサイドバーの幅"
            value={layout.railWidth}
            min={UI_RAIL_WIDTH.min}
            max={UI_RAIL_WIDTH.max}
            onChange={layout.setRailWidth}
            onCommit={layout.persistRail}
            onReset={() => {
              layout.setRailWidth(UI_RAIL_WIDTH.default);
              layout.persistRail(UI_RAIL_WIDTH.default);
            }}
          />
        )}
        {browseKind ? (
          <GenreBrowseProvider
            kind={browseKind}
            genre={route.genre ?? null}
            focus={route.focus ?? null}
            basePath={browseBase}
            genreBar={layout.genreBar}
            showGenreIcons={showGenreIcons}
          >
            {layout.genreVisible && (
              <GenreColumn collapsed={layout.genreCollapsed} onToggle={toggleGenre} />
            )}
            {genreSeparator}
            {mainPane}
          </GenreBrowseProvider>
        ) : avatarGenreId ? (
          <AvatarGenreProvider
            avatarId={avatarGenreId}
            genreBar={layout.genreBar}
            showGenreIcons={showGenreIcons}
          >
            {layout.genreVisible && (
              <AvatarGenreColumn collapsed={layout.genreCollapsed} onToggle={toggleGenre} />
            )}
            {genreSeparator}
            {mainPane}
          </AvatarGenreProvider>
        ) : settingsColumn ? (
          <SettingsNavProvider bar={layout.genreBar} subpageCategory={route.id === "agent-permissions" ? "settings-ai-agent" : undefined}>
            {layout.genreVisible && (
              <SettingsRail collapsed={layout.genreCollapsed} onToggle={toggleGenre} />
            )}
            {genreSeparator}
            {mainPane}
          </SettingsNavProvider>
        ) : (
          mainPane
        )}
        <RightPanelColumn
          panel={rightPanel}
          docked={layout.panelDocked}
          canDock={!layout.narrow}
          width={layout.panelWidth}
          maxWidth={layout.panelMax}
          topbar={layout.panelMaximized ? topbarAlerts : undefined}
        />
      </div>
    </ContextMenuProvider>
    </RightPanelProvider>
    </AssetWorkspace>
    </AssetSetsProvider>
    </DownloadsProvider>
    </ShellContext.Provider>
    </AppUpdaterProvider>
  );
}

function SidebarNavLink({
  item,
  label,
  collapsed,
  pendingAssetUpdates,
  updateLabel,
}: {
  item: { href: string; label: string; icon: NavIconName; active: boolean; count?: number };
  label?: string;
  collapsed: boolean;
  pendingAssetUpdates: number;
  updateLabel?: string;
}) {
  const contextMenu = useContextMenu();
  const buildEntries = (): ContextMenuEntry[] => {
    switch (item.icon) {
      case "log":
        return [
          {
            label: "分類記録を開く",
            onSelect: () => { window.location.hash = "#/classification-log"; },
          },
          {
            label: pendingAssetUpdates > 0 ? `アセット更新を開く（未確認 ${pendingAssetUpdates} 件）` : "アセット更新を開く",
            onSelect: () => { window.location.hash = "#/asset-update-log"; },
          },
        ];
      case "purchases":
        return [
          {
            label: "購入履歴を開く",
            onSelect: () => { window.location.hash = "#/purchases"; },
          },
          {
            label: "アバター別集計を開く",
            onSelect: () => { window.location.hash = "#/purchases/summary"; },
          },
        ];
      case "assets":
        return [
          {
            label: "すべてのアセット",
            onSelect: () => { window.location.hash = "#/assets"; },
          },
          {
            label: "未分類のアセットを開く",
            onSelect: () => { window.location.hash = "#/assets/unset"; },
          },
          {
            label: "無料配布のアセットを開く",
            onSelect: () => { window.location.hash = "#/assets/free"; },
          },
        ];
      case "settings":
        return [
          { label: "ライブラリの設定", onSelect: () => openSettingsSection("settings-library") },
          { label: "BOOTH 連携設定", onSelect: () => openSettingsSection("settings-booth") },
          { label: "Unity 連携設定", onSelect: () => openSettingsSection("settings-unity") },
          { label: "アセットの更新設定", onSelect: () => openSettingsSection("settings-asset-updates") },
          { label: "アプリ更新設定", onSelect: () => openSettingsSection("settings-app-update") },
        ];
      default:
        return [];
    }
  };
  const menuBindings =
    item.icon === "log" || item.icon === "purchases" || item.icon === "assets" || item.icon === "settings"
      ? contextMenuProps(contextMenu, buildEntries, { label: `${item.label}のメニュー` })
      : {};

  return (
    <a
      className={item.active ? "nav-link active" : "nav-link"}
      href={item.href}
      aria-current={item.active ? "page" : undefined}
      aria-label={label}
      title={label ?? (collapsed ? (item.count == null ? item.label : `${item.label}（${item.count}）`) : undefined)}
      {...menuBindings}
    >
      <NavIcon name={item.icon} />
      <span className="nav-label">{item.label}</span>
      {item.count != null && <span className="count">{item.count}</span>}
      {updateLabel && <span className="count nav-log-count" aria-hidden="true">{pendingAssetUpdates}</span>}
    </a>
  );
}

function StartupUpdateCheck({ enabled }: { enabled: boolean }) {
  useStartupUpdateCheck(enabled);
  return null;
}

function safeAvatar(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.search || parsed.hash || parsed.username) return "";
    const host = parsed.hostname;
    const allowed =
      host === "booth.pm" ||
      host.endsWith(".booth.pm") ||
      host === "pximg.net" ||
      host.endsWith(".pximg.net");
    return allowed ? parsed.toString() : "";
  } catch {
    return "";
  }
}

function ExtensionPill({
  connected,
  compact = false,
  onOpenSettings,
}: {
  connected: boolean;
  compact?: boolean;
  onOpenSettings: () => void;
}) {
  const label = connected ? "拡張接続中" : "拡張未接続";
  const sub = connected ? "Chrome / Edge" : "ブラウザを開くと接続";
  const title = `${label}（設定の「BOOTH の読み込み方」を開く）`;
  return (
    <button
      className={`account-pill extension-pill${connected ? "" : " neutral"}${compact ? " compact" : ""}`}
      type="button"
      onClick={onOpenSettings}
      title={title}
      aria-label={compact ? `${label}（${sub}）` : undefined}
      data-extension-connected={connected ? "true" : "false"}
    >
      <span
        className={`extension-pill-dot${connected ? " connected" : ""}`}
        aria-hidden="true"
      />
      <span className="account-avatar" aria-hidden="true">
        <svg className="glyph" width="16" height="16" viewBox="0 0 16 16">
          <path d="M6.5 3.2a1.3 1.3 0 1 1 2.6 0V4.5h2.4a1 1 0 0 1 1 1v2.1h1.1a1.3 1.3 0 1 1 0 2.6h-1.1v2.3a1 1 0 0 1-1 1H4.5a1 1 0 0 1-1-1V5.5a1 1 0 0 1 1-1h2V3.2Z" />
        </svg>
      </span>
      <span className="account-text">
        <span className="account-name">{label}</span>
        <span className="account-sub">{sub}</span>
      </span>
    </button>
  );
}

function AccountPill({
  view,
  accountsState,
  compact = false,
  onLogin,
  onLogout,
  onSelectAccount,
  onAddAccount,
  onFail,
}: {
  view: AccountSnapshot;
  accountsState?: BoothAccountsState | null;
  /** Icon-only sidebar: show just the face; the name and state move to the tooltip and label. */
  compact?: boolean;
  onLogin: (accountId?: string) => void;
  onLogout: () => Promise<void>;
  onSelectAccount: (accountId: string) => Promise<void>;
  onAddAccount: () => Promise<void>;
  onFail: (message: string) => void;
}) {
  const [broken, setBroken] = useState(false);
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const accounts = accountsState?.accounts ?? [];
  const multi = accounts.length > 1;
  const canAdd = accounts.length < 5;
  const activeSlot = accounts.find((slot) => slot.id === accountsState?.defaultAccountId) ?? accounts[0] ?? null;
  const label = accountLabel(view);
  const signedIn = view.account?.loggedIn === true && view.phase !== "checking";
  const avatar = !broken && signedIn ? safeAvatar(view.account?.avatarUrl ?? "") : "";
  const unverified = view.phase === "unverified" ? " unverified" : "";
  const displaySource = signedIn
    ? activeSlot?.label.trim() || view.account?.displayName.trim() || view.account?.pixivId.trim() || "ログイン中"
    : multi && activeSlot
      ? activeSlot.name
      : label;
  const initial = (
    signedIn
      ? activeSlot?.label.trim() || view.account?.displayName.trim() || view.account?.pixivId.trim() || displaySource
      : displaySource
  ).slice(0, 1);

  useEffect(() => {
    setBroken(false);
  }, [view.account?.avatarUrl, activeSlot?.id]);

  const face = avatar ? (
    <img className="account-avatar" src={avatar} alt="" onError={() => setBroken(true)} />
  ) : (
    <span className="account-avatar" aria-hidden="true">
      {signedIn && initial ? (
        initial
      ) : (
        <svg className="glyph" width="16" height="16" viewBox="0 0 16 16">
          <circle cx="8" cy="5.4" r="2.6" />
          <path d="M2.8 13.6c.7-2.3 2.7-3.5 5.2-3.5s4.5 1.2 5.2 3.5" />
        </svg>
      )}
    </span>
  );
  const nameText = displaySource;
  const subText = signedIn
    ? view.phase === "unverified"
      ? "確認できません"
      : ""
    : multi
      ? view.phase === "checking"
        ? "確認中"
        : view.phase === "unverified"
          ? "確認できません"
          : "未ログイン"
      : "";
  const compactLabel = `${nameText}${subText ? `（${subText}）` : ""}`;
  const pillClass = compact ? " compact" : "";
  const pillText = (
    <>
      {multi && activeSlot && (
        <span className="account-color-dot" data-account-color={activeSlot.color} aria-hidden="true" />
      )}
      {face}
      <span className="account-text">
        <span className="account-name">{nameText}</span>
        {subText && <span className={`account-sub${view.phase === "unverified" ? " warn" : ""}`}>{subText}</span>}
      </span>
    </>
  );

  useEffect(() => {
    if (!signedIn && !multi) {
      setOpen(false);
      setConfirming(false);
    }
  }, [signedIn, multi]);

  useEffect(() => {
    if (!open || !confirming) return;
    rootRef.current?.querySelector<HTMLButtonElement>(".account-confirm button")?.focus();
  }, [open, confirming]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
        setConfirming(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        setConfirming(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (!signedIn && !multi) {
    if (view.phase === "checking") {
      return (
        <div className={`account-pill neutral${pillClass}`} title={label} data-account-phase={view.phase}>
          {pillText}
        </div>
      );
    }
    return (
      <button
        className={`account-pill neutral${unverified}${pillClass}`}
        type="button"
        onClick={() => onLogin()}
        title={compact ? `${label}（ログイン）` : label}
        data-account-phase={view.phase}
      >
        {pillText}
        <span className="account-action">ログイン</span>
      </button>
    );
  }

  async function confirmLogout() {
    if (busy) return;
    setBusy(true);
    try {
      await onLogout();
      setOpen(false);
      setConfirming(false);
    } catch (err) {
      onFail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function selectSlot(accountId: string) {
    if (busy || accountId === activeSlot?.id) {
      setOpen(false);
      return;
    }
    setBusy(true);
    try {
      await onSelectAccount(accountId);
      setOpen(false);
    } catch (err) {
      onFail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function addSlot() {
    if (busy) return;
    setBusy(true);
    try {
      await onAddAccount();
      setOpen(false);
    } catch (err) {
      onFail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="account-menu" ref={rootRef}>
      <button
        ref={triggerRef}
        className={`account-pill${!signedIn ? " neutral" : ""}${unverified}${pillClass}`}
        type="button"
        title={compact ? compactLabel : multi && activeSlot ? `${activeSlot.name}（既定のアカウント）` : label}
        data-account-phase={view.phase}
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => {
          setConfirming(false);
          setOpen((value) => !value);
        }}
      >
        {pillText}
        <span className={`account-chevron${open ? " open" : ""}`} aria-hidden="true">
          <svg className="glyph" width="12" height="12" viewBox="0 0 12 12">
            <path d="M3 7.5 6 4.5l3 3" />
          </svg>
        </span>
      </button>
      {open && (
        <div className={compact ? "account-popover compact" : "account-popover"} role="menu">
          {confirming ? (
            <div className="account-confirm">
              <p>
                {multi && activeSlot
                  ? `「${activeSlot.name}」のログイン情報と閲覧データを削除しますか？ほかのアカウントのタブやログイン状態は残ります。`
                  : "内蔵ブラウザの全サイトからログアウトし、閲覧データを削除しますか？"}
              </p>
              <button type="button" disabled={busy} onClick={() => void confirmLogout()}>
                ログアウト
              </button>
              <button type="button" disabled={busy} onClick={() => setConfirming(false)}>
                キャンセル
              </button>
            </div>
          ) : (
            <>
              {multi && (
                <>
                  <div className="account-popover-heading">既定のアカウント</div>
                  {accounts.map((slot) => (
                    <button
                      key={slot.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={slot.isDefault}
                      className={`account-popover-slot${slot.isDefault ? " active" : ""}`}
                      disabled={busy}
                      onClick={() => void selectSlot(slot.id)}
                    >
                      <span className="account-color-dot" data-account-color={slot.color} aria-hidden="true" />
                      <span className="account-popover-slot-name">{slot.name}</span>
                      {slot.isDefault && <span className="account-popover-check" aria-hidden="true">✓</span>}
                    </button>
                  ))}
                  <div className="account-popover-sep" role="separator" />
                </>
              )}
              {signedIn && (
                <button type="button" role="menuitem" disabled={busy} onClick={() => setConfirming(true)}>
                  {multi ? "このアカウントからログアウト" : "ログアウト"}
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                disabled={busy}
                onClick={() => {
                  setOpen(false);
                  onLogin(activeSlot?.id);
                }}
              >
                {signedIn ? "ブラウザを開く" : "ログイン"}
              </button>
              {canAdd && (
                <button type="button" role="menuitem" disabled={busy} onClick={() => void addSlot()}>
                  {multi ? "アカウントを追加" : "別のアカウントを追加"}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
