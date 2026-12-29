import { useCallback, useEffect, useRef, useState } from "react";
import type { ExistingImportMode, ExistingImportPreview } from "../api";
import {
  api,
  assetUpdates,
  chooseFolder,
  isTauri,
  listenExtensionBridgeChanged,
  listenProgress,
  openExternal,
  saveLibraryAndScan,
} from "../api";
import { useShell } from "../App";
import { activeJob } from "../progress";
import type {
  AssetUpdateStatus,
  ExtractReport,
  ImportReport,
  IntegrationStatus,
  JobProgress,
  LibraryStats,
  LibraryWalkReport,
  StagedDownload,
} from "../types";
import { ProgressTrack, errorText } from "../ui";
import { NOTICE_DURATION_MS } from "../notice";
import { SettingRow } from "../components/SettingRow";
import { SettingsLink } from "../components/SettingsLink";
import { ProductExclusions, type ManagedProductFilter } from "../components/ProductExclusions";
import { scrollToAnchor } from "../anchorScroll";
import { UnlinkedFiles } from "../components/UnlinkedFiles";
import { ExistingImportPanel, type ExistingImportResult } from "../components/ExistingImportPanel";
import { StagedDownloads } from "../components/StagedDownloads";
import { ExtensionVersion } from "../components/ExtensionVersion";
import { ExtensionInstructions, LIBRARY_URL, StoreLink } from "../components/BoothImportSettings";
import { confirmAction } from "../confirm";
import {
  importTargetTab,
  resolveImportViewMode,
  walkResultSummary,
  type ImportTab,
  type ImportViewMode,
} from "../importFlow";
import { consumePendingImportTarget, subscribeImportTarget } from "../importNav";

function extractNotice(result: ExtractReport): string {
  const head = result.cancelled ? "分類を中止しました" : `${result.processed} 件を分類しました`;
  return `${head}。カテゴリとタグで ${result.boothSettled} 件、タイトルと説明で ${result.ruleFilled} 件`;
}

function formatReceiptTime(value?: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("ja-JP");
}

function latestReceiptTime(integration: IntegrationStatus | null): string | null {
  const times = [integration?.browserImport?.at, integration?.extensionImport?.at].filter(
    (value): value is string => Boolean(value),
  );
  if (times.length === 0) return null;
  const latest = times.reduce((left, right) => (right > left ? right : left));
  return formatReceiptTime(latest);
}

/**
 * シェルが持つアセット更新の状態・確認実行を優先して使い、単体テスト等で未提供のときだけ
 * この画面内で `assetUpdates` を直接読む。
 */
function useImportAssetUpdate() {
  const shell = useShell();
  const [localStatus, setLocalStatus] = useState<AssetUpdateStatus | null>(null);
  const [localChecking, setLocalChecking] = useState(false);
  const mounted = useRef(true);
  const managedByShell = Boolean(shell.assetUpdate);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (managedByShell) return;
    let alive = true;
    void assetUpdates.status().then(
      (next) => {
        if (alive) setLocalStatus(next);
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [managedByShell, shell.revision]);

  const localRun = useCallback(async () => {
    if (localChecking || localStatus?.running) return;
    setLocalChecking(true);
    try {
      const next = await assetUpdates.check();
      if (mounted.current) setLocalStatus(next);
      const changed = next.rows.filter((row) => row.enabled && row.changes.length > 0).length;
      if (changed > 0) shell.notify(`確認が完了しました。${changed} 件のアセットに更新候補があります`);
      else shell.notify("確認が完了しました。新しい更新はありません");
    } catch (err) {
      if (mounted.current) shell.fail(errorText(err));
    } finally {
      if (mounted.current) setLocalChecking(false);
    }
  }, [localChecking, localStatus?.running, shell]);

  if (shell.assetUpdate) return shell.assetUpdate;
  return {
    status: localStatus,
    running: localChecking || Boolean(localStatus?.running),
    run: localRun,
    refresh: () => {
      void assetUpdates.status().then(
        (next) => {
          if (mounted.current) setLocalStatus(next);
        },
        () => undefined,
      );
    },
  };
}

export function ImportPage({
  focusBoothId,
  focusRequest = 0,
}: {
  focusBoothId?: string;
  /** 同じ `focusBoothId` でもう一度開くよう頼まれるたびに変わる値（拡張の「アプリで開く」の押し直し）。 */
  focusRequest?: number;
} = {}) {
  const { revision, refresh, notify, fail, builtinBrowser, progressBoard, refreshAccount, boothAccounts, accountView } = useShell();
  const multiAccounts = (boothAccounts?.accounts.length ?? 0) > 1;
  const activeAccount =
    boothAccounts?.accounts.find((slot) => slot.id === boothAccounts.defaultAccountId) ??
    boothAccounts?.accounts[0] ??
    null;
  const activeAccountId = activeAccount?.id ?? null;
  const assetUpdate = useImportAssetUpdate();

  const [stats, setStats] = useState<LibraryStats | null>(null);
  const [staleCount, setStaleCount] = useState(0);
  const [classificationLoaded, setClassificationLoaded] = useState(false);
  const [pendingTarget, setPendingTarget] = useState<string | null>(null);
  const [libraryFolder, setLibraryFolder] = useState("");
  const [existingRoot, setExistingRoot] = useState("");
  const [existingPreview, setExistingPreview] = useState<ExistingImportPreview | null>(null);
  const [selectedExisting, setSelectedExisting] = useState<Record<string, number>>({});
  const [existingMode, setExistingMode] = useState<ExistingImportMode | null>(null);
  const [existingResult, setExistingResult] = useState<ExistingImportResult | null>(null);
  const [over, setOver] = useState(false);
  const [extractAfter, setExtractAfter] = useState(isTauri());
  const [report, setReport] = useState<ImportReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [freeUrl, setFreeUrl] = useState("");
  const [freeUrlOpen, setFreeUrlOpen] = useState(false);
  const [confirmFullOpen, setConfirmFullOpen] = useState(false);
  const [integration, setIntegration] = useState<IntegrationStatus | null>(null);
  const [extractProgress, setExtractProgress] = useState<JobProgress | null>(null);
  const [walkProgress, setWalkProgress] = useState<JobProgress | null>(null);
  const [walking, setWalking] = useState(false);
  const [walkReport, setWalkReport] = useState<LibraryWalkReport | null>(null);
  const [extracting, setExtracting] = useState(false);
  const [extractStats, setExtractStats] = useState<{ boothSettled: number; ruleFilled: number } | null>(null);
  const [receiverError, setReceiverError] = useState("");
  const [pairingCode, setPairingCode] = useState("");
  const [codeCopied, setCodeCopied] = useState(0);
  const [staged, setStaged] = useState<StagedDownload[]>([]);

  // 初回 / 更新メニューの切替とタブ・開閉状態
  const [viewOverride, setViewOverride] = useState<ImportViewMode | null>(null);
  const [stickyFirst, setStickyFirst] = useState(false);
  const [openStep, setOpenStep] = useState<0 | 1 | 2>(1);
  const [tab, setTab] = useState<ImportTab>("main");
  const [manageOpen, setManageOpen] = useState(false);
  const [manageFilter, setManageFilter] = useState<ManagedProductFilter>("all");
  const [reclassifyOpen, setReclassifyOpen] = useState(false);
  const [jsonOpen, setJsonOpen] = useState(false);
  const [extHelpOpen, setExtHelpOpen] = useState(false);

  const unextracted = stats?.unextracted ?? null;
  const productsCount = stats?.products ?? null;

  const boardExtract = activeJob(progressBoard, "extract");
  const extractRunning =
    extracting ||
    boardExtract !== null ||
    (extractProgress !== null && (extractProgress.state ?? "running") === "running");
  const activeExtractProgress = boardExtract ?? extractProgress;

  const boardWalk = activeJob(progressBoard, "browser-library");
  const walkRunning =
    walking ||
    boardWalk !== null ||
    (walkProgress !== null && (walkProgress.state ?? "running") === "running");
  const activeWalkProgress = boardWalk ?? walkProgress;

  useEffect(() => {
    if (productsCount === 0 && !focusBoothId && viewOverride === null) {
      setStickyFirst(true);
    }
  }, [productsCount, focusBoothId, viewOverride]);

  const viewMode = resolveImportViewMode({
    override: viewOverride,
    stickyFirst,
    products: productsCount,
    focusBoothId,
  });

  useEffect(() => {
    if (!codeCopied) return;
    const timer = window.setTimeout(() => setCodeCopied(0), NOTICE_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [codeCopied]);

  // 全体検索や他画面のアンカーリンクから飛んできたとき、該当タブ・セクションを開く。
  // 統計・分類状態の読み込み前に届いた動的ターゲット（分類・BOOTH）は読み込み後に確定する。
  const applyJumpTarget = useCallback(
    (target: string) => {
      if (target === "import-booth") {
        if (stats === null) {
          setPendingTarget(target);
          return;
        }
        if (stats.products === 0) {
          setViewOverride(null);
          setStickyFirst(true);
          setOpenStep(1);
          return;
        }
      }
      if (target === "import-classification" && (stats === null || !classificationLoaded)) {
        setPendingTarget(target);
        return;
      }
      const nextTab = importTargetTab(target);
      const hasWork = (unextracted ?? 0) > 0 || staleCount > 0 || extractRunning;
      const resolvedTab: ImportTab = nextTab ?? (hasWork ? "main" : "manage");
      setViewOverride("repeat");
      setStickyFirst(false);
      setTab(resolvedTab);
      if (target === "import-exclusions" || target === "import-manage") setManageOpen(true);
      if (target === "import-reclassify-all" || (target === "import-classification" && !hasWork)) {
        setReclassifyOpen(true);
      }
      if (target === "import-json") setJsonOpen(true);
      if (target === "import-extension-help") setExtHelpOpen(true);
      if (target === "import-free-product") setFreeUrlOpen(true);
    },
    [stats, classificationLoaded, unextracted, staleCount, extractRunning],
  );

  useEffect(() => {
    const pending = consumePendingImportTarget();
    if (pending) applyJumpTarget(pending);
    return subscribeImportTarget(applyJumpTarget);
  }, [applyJumpTarget]);

  useEffect(() => {
    if (!pendingTarget || stats === null) return;
    if (pendingTarget === "import-classification" && !classificationLoaded) return;
    const target = pendingTarget;
    setPendingTarget(null);
    applyJumpTarget(target);
    if (target !== "import-booth" || stats.products > 0) {
      scrollToAnchor(target);
    }
  }, [pendingTarget, stats, classificationLoaded, applyJumpTarget]);

  /** 残作業・未分類の商品の編集を「管理・詳細」タブで開く。 */
  function showUnclassified() {
    setViewOverride("repeat");
    setStickyFirst(false);
    setTab("manage");
    setManageFilter("uncategorized");
    setManageOpen(true);
    scrollToAnchor("import-exclusions", { smooth: true });
  }

  useEffect(() => {
    if (!focusBoothId) return;
    setViewOverride("repeat");
    setStickyFirst(false);
    setTab("manage");
    setManageFilter("all");
    setManageOpen(true);
    scrollToAnchor("import-exclusions", { smooth: true });
  }, [focusBoothId, focusRequest]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      api.integrationStatus(),
      api.stats(),
      api.extensionLink(),
    ]).then(
      ([next, statsValue, link]) => {
        if (cancelled) return;
        setIntegration(next);
        setStats(statsValue);
        setPairingCode(link.token);
        setReceiverError(link.listening ? "" : link.error || "受信できません");
      },
      (err: unknown) => {
        if (!cancelled) fail(errorText(err));
      },
    );
    api.classificationStatus().then(
      (status) => {
        if (!cancelled) {
          setStaleCount(status.staleCount);
          setClassificationLoaded(true);
        }
      },
      () => {
        if (!cancelled) {
          setStaleCount(0);
          setClassificationLoaded(true);
        }
      },
    );
    api.settings().then(
      (value) => {
        if (!cancelled) {
          setLibraryFolder(value.libraryFolder);
        }
      },
      () => undefined,
    );
    api.stagedDownloads().then(
      (value) => {
        if (!cancelled) setStaged(value);
      },
      () => {
        if (!cancelled) setStaged([]);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [revision]);

  useEffect(() => {
    let alive = true;
    let stop = () => {};
    void listenProgress((next) => {
      if (!alive) return;
      if (next.job === "extract") setExtractProgress(next);
      if (next.job === "browser-library") setWalkProgress(next);
    }).then((unlisten) => {
      if (!alive) unlisten();
      else stop = unlisten;
    });
    return () => {
      alive = false;
      stop();
    };
  }, []);

  useEffect(() => {
    let alive = true;
    let stop = () => {};
    void listenExtensionBridgeChanged((connected) => {
      if (!alive) return;
      setIntegration((prev) => (prev ? { ...prev, paired: prev.paired || connected, extensionBridgeConnected: connected } : prev));
      if (connected) {
        void api.integrationStatus().then((next) => {
          if (alive) setIntegration((prev) => prev?.extensionBridgeConnected ? next : prev);
        }, () => undefined);
      }
    }).then((unlisten) => {
      if (!alive) unlisten();
      else stop = unlisten;
    });
    return () => {
      alive = false;
      stop();
    };
  }, []);

  async function walk(incremental: boolean) {
    setWalking(true);
    setBusy(true);
    setWalkReport(null);
    setWalkProgress(null);
    setConfirmFullOpen(false);
    try {
      const result = await api.importBoothLibrary(incremental, activeAccountId);
      setWalkReport(result);
      const message = walkResultSummary(result);
      if (result.notice) fail(message);
      else notify(message);
      if (!incremental && !result.cancelled && !result.notice && result.products + result.inserted + result.updated > 0) {
        setOpenStep(2);
      }
      refresh();
      refreshAccount();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(false);
      setWalking(false);
      setWalkProgress(null);
    }
  }

  async function runBrowserAction(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function importText(json: string) {
    setBusy(true);
    try {
      const result = await api.importExport(json);
      setReport(result);
      notify(`${result.inserted} 件追加、${result.updated} 件更新しました`);
      refresh();
      if (extractAfter && result.inserted + result.updated > 0) {
        setExtracting(true);
        const extracted = await api.extractProducts("unclassified");
        notify(extractNotice(extracted));
        setExtractStats({ boothSettled: extracted.boothSettled, ruleFilled: extracted.ruleFilled });
        refresh();
      }
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(false);
      setExtracting(false);
      setExtractProgress(null);
    }
  }

  async function onFile(file: File | undefined) {
    if (!file) return;
    try {
      await importText(await file.text());
    } catch (err) {
      fail(errorText(err));
    }
  }

  async function findExisting() {
    try {
      const path = isTauri() ? await chooseFolder() : "/見本/Downloads";
      if (!path) return;
      setBusy(true);
      setExistingPreview(null);
      setExistingResult(null);
      await loadExisting(path);
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  /** フォルダを照合し、商品が分かったファイルを最初から選んでおく（同じ配布ファイルは 1 件だけ）。 */
  async function loadExisting(path: string) {
    const result = await api.previewExistingImport(path);
    setExistingRoot(path);
    setExistingPreview(result);
    const chosen: Record<string, number> = {};
    const targets = new Set<string>();
    for (const e of result.entries) {
      const c = e.choices[0];
      if (e.status !== "matched" || !c) continue;
      const key = JSON.stringify([c.boothId, c.variation, c.filename]);
      if (!targets.has(key)) {
        chosen[e.path] = 0;
        targets.add(key);
      }
    }
    setSelectedExisting(chosen);
  }

  async function registerExisting(mode: ExistingImportMode) {
    if (!existingPreview) return;
    const selections = existingPreview.entries.flatMap((e) => {
      const c = e.choices[selectedExisting[e.path]];
      return c ? [{ path: e.path, boothId: c.boothId, variation: c.variation, filename: c.filename, size: e.size }] : [];
    });
    try {
      setBusy(true);
      const result = await api.registerExistingImport(existingRoot, selections, mode);
      setExistingResult({ registered: result.registered, mode, errors: result.errors });
      refresh();
      // 結果はパネルに出したまま、一覧だけ照合し直す（登録したものは「対象外」に移る）。
      try {
        await loadExisting(existingRoot);
      } catch {
        setExistingPreview(null);
      }
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function scan(forcePick = false) {
    try {
      const path = (!forcePick && libraryFolder) || (await chooseFolder());
      if (!path) return;
      setBusy(true);
      const result = await saveLibraryAndScan(path);
      setLibraryFolder(path);
      notify(
        `${result.indexed} 件をスキャンし、${result.linked} 件を商品と紐づけました${result.truncated ? "。上限に達したため途中です" : ""}`,
        undefined,
        { persist: result.truncated },
      );
      refresh();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function extract(target: "unclassified" | "stale" | "all") {
    if (
      target === "all" &&
      !(await confirmAction(
        "すべて再分類すると、既存の分類結果を上書きすることがあります。手動で固定した情報は維持します。続けますか？",
      ))
    ) {
      return;
    }
    if (target === "stale") {
      const status = await api.classificationStatus();
      if (
        !(await confirmAction(
          `古い分類ルールで分類された ${status.staleCount} 件を再分類します。手動で固定したカテゴリや対応アバターは維持します。続けますか？`,
        ))
      ) {
        return;
      }
    }
    setBusy(true);
    setExtracting(true);
    setExtractStats(null);
    setExtractProgress(null);
    try {
      const result = await api.extractProducts(target);
      notify(extractNotice(result));
      setExtractStats({ boothSettled: result.boothSettled, ruleFilled: result.ruleFilled });
      refresh();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(false);
      setExtracting(false);
      setExtractProgress(null);
    }
  }

  async function routeStaged(path: string) {
    setBusy(true);
    try {
      await api.routeStagedDownload(path);
      setStaged((items) => items.filter((item) => item.path !== path));
      refresh();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function routeAllStaged() {
    const targets = staged.filter((item) => item.ready);
    if (targets.length === 0) return;
    setBusy(true);
    let moved = 0;
    const errors: string[] = [];
    try {
      for (const item of targets) {
        try {
          await api.routeStagedDownload(item.path);
          moved += 1;
          setStaged((items) => items.filter((row) => row.path !== item.path));
        } catch (err) {
          errors.push(`${item.filename}: ${errorText(err)}`);
        }
      }
      if (errors.length) fail(`${moved} 件を移しました。${errors.length} 件は移せませんでした。\n${errors.join("\n")}`);
      refresh();
    } finally {
      setBusy(false);
    }
  }

  async function cache() {
    setBusy(true);
    try {
      const saved = await api.cacheThumbnails();
      notify(`${saved} 件のサムネイルを保存しました`);
      refresh();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  function finishFirstWizard(hash?: string) {
    setStickyFirst(false);
    setViewOverride("repeat");
    if (hash) window.location.hash = hash;
  }

  const mode = integration?.mode ?? (builtinBrowser ? "both" : "extension");
  const browserActive = mode !== "extension" && builtinBrowser;
  const extensionConnected = Boolean(integration?.extensionBridgeConnected);
  const paired = Boolean(integration?.paired || extensionConnected);
  const receiverStatus = receiverError || (!integration ? "確認中" : paired ? "ペアリング済み" : "未接続");
  const canDirectWalk = browserActive || (mode === "extension" && extensionConnected);
  const latestImport = latestReceiptTime(integration);
  const assetStatus = assetUpdate.status;
  const watchedCount = assetStatus?.rows.filter((row) => row.enabled).length ?? 0;
  const pendingUpdates = assetStatus?.rows.filter((row) => row.enabled && row.changes.length > 0).length ?? 0;
  const assetProgress = assetStatus?.progress;
  const hasClassifyWork = (unextracted ?? 0) > 0 || staleCount > 0 || extractRunning;
  const canIncrementalWalk =
    builtinBrowser && activeAccount
      ? activeAccount.libraryWalkComplete && (stats?.products ?? 0) > 0
      : Boolean(integration?.libraryComplete) && (stats?.products ?? 0) > 0;
  const step1Done = (stats?.products ?? 0) > 0;
  const step2Done = (stats?.registeredFiles ?? 0) > 0;
  const loggedIn = accountView?.account?.loggedIn === true && accountView.phase !== "checking";

  const existingPreviewNode = existingPreview ? (
    <ExistingImportPanel
      existingRoot={existingRoot}
      existingPreview={existingPreview}
      selectedExisting={selectedExisting}
      setSelectedExisting={setSelectedExisting}
      mode={existingMode ?? (libraryFolder ? "move" : "register")}
      setMode={setExistingMode}
      libraryFolder={libraryFolder}
      busy={busy}
      result={existingResult}
      onRegister={() => void registerExisting(existingMode ?? (libraryFolder ? "move" : "register"))}
      onClose={() => {
        setExistingPreview(null);
        setExistingResult(null);
      }}
    />
  ) : null;

  const stagedNode = (
    <StagedDownloads
      staged={staged}
      busy={busy}
      onMove={(path) => void routeStaged(path)}
      onMoveAll={() => void routeAllStaged()}
    />
  );

  const copyPairingCode = () => {
    if (!pairingCode) return;
    void navigator.clipboard.writeText(pairingCode).then(
      () => setCodeCopied((count) => count + 1),
      (err: unknown) => fail(errorText(err)),
    );
  };

  return (
    <section className="import-page">
      {viewMode === "first" ? (
        <div className="page-head import-page-head">
          <div>
            <h1>インポート</h1>
            <p>初回のみ BOOTH の全商品を取り込みます（次回からは新しい商品だけ数秒で更新できます）。</p>
          </div>
          <div className="row-actions">
            <button
              className="button import-text-action"
              type="button"
              onClick={() => finishFirstWizard()}
            >
              更新メニューへ切替
            </button>
          </div>
        </div>
      ) : (
        <div className="page-head import-page-head">
          <div>
            <h1>インポート</h1>
            <p>
              {stats ? `登録済み ${stats.products} 商品` : "読み込み状況を確認中"}
              {latestImport ? ` ・最終更新 ${latestImport}` : ""}
            </p>
          </div>
          <div className="tabs" role="tablist" aria-label="インポートの表示">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "main"}
              className={tab === "main" ? "tab active" : "tab"}
              onClick={() => setTab("main")}
            >
              取り込み・更新
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "manage"}
              className={tab === "manage" ? "tab active" : "tab"}
              onClick={() => setTab("manage")}
            >
              管理・詳細
            </button>
          </div>
        </div>
      )}

      {!isTauri() && (
        <p className="note">
          見本データを表示しています。実際の分類やファイル操作はデスクトップアプリで利用できます。
        </p>
      )}

      {/* ======== 初回 2 ステップガイド ======== */}
      {viewMode === "first" && (
        <div className="import-stack">
          {hasClassifyWork && (
            <div className="import-hint-strip">
              <div className="import-hint-copy">
                <span className="import-hint-dot" aria-hidden="true" />
                <div>
                  <strong>
                    {extractRunning
                      ? activeExtractProgress?.message || "商品を分類しています…"
                      : (unextracted ?? 0) > 0 && staleCount > 0
                        ? `未分類 ${unextracted} 件・古い分類 ${staleCount} 件があります`
                        : (unextracted ?? 0) > 0
                          ? `未分類の商品が ${unextracted} 件あります`
                          : `古い分類ルールで分類された商品が ${staleCount} 件あります`}
                  </strong>
                  {extractStats && !extractRunning && (
                    <p className="meta">
                      カテゴリとタグで {extractStats.boothSettled} 件、タイトルと説明で {extractStats.ruleFilled} 件
                    </p>
                  )}
                </div>
              </div>
              <div className="row-actions">
                {(unextracted ?? 0) > 0 && (
                  <button className="button secondary" type="button" onClick={showUnclassified}>
                    未分類の商品を見る
                  </button>
                )}
                <button
                  className="button primary"
                  type="button"
                  disabled={busy || extractRunning}
                  onClick={() => void extract((unextracted ?? 0) > 0 ? "unclassified" : "stale")}
                >
                  {(unextracted ?? 0) > 0 ? "まとめて分類" : <>古い分類を再分類 <span className="label-detail">{staleCount} 件</span></>}
                </button>
                {extractRunning && (
                  <button
                    className="button secondary"
                    type="button"
                    onClick={() => void api.cancelExtract().catch((err: unknown) => fail(errorText(err)))}
                  >
                    中止
                  </button>
                )}
              </div>
              {extractRunning && (
                <div className="import-hint-progress" role="status">
                  <ProgressTrack
                    current={activeExtractProgress?.current ?? 0}
                    total={activeExtractProgress?.total ?? 0}
                    state={activeExtractProgress?.state}
                    label={activeExtractProgress?.message ?? "分類中"}
                  />
                </div>
              )}
            </div>
          )}
          <div className="import-checklist">
            <article
              className={`import-step-card${openStep === 1 ? " is-open" : ""}${step1Done ? " is-done" : ""}`}
            >
              <button
                type="button"
                className="import-step-head"
                aria-expanded={openStep === 1}
                onClick={() => setOpenStep((current) => (current === 1 ? 0 : 1))}
              >
                <span className="import-step-title">
                  <span className="import-step-num" aria-hidden="true">
                    {step1Done ? "✓" : "1"}
                  </span>
                  <strong>BOOTH の商品をまとめて取り込む</strong>
                </span>
                <span
                  className={`state-chip ${
                    step1Done
                      ? "done"
                      : browserActive
                        ? loggedIn
                          ? "running"
                          : "todo"
                        : extensionConnected
                          ? "running"
                          : integration?.paired
                            ? "running"
                            : "todo"
                  }`}
                >
                  {step1Done
                    ? `${stats?.products ?? 0} 件 完了`
                    : browserActive
                      ? loggedIn
                        ? "ログイン済み"
                        : "ログインが必要"
                      : extensionConnected
                        ? "拡張接続中"
                        : integration?.paired
                          ? "ペアリング済み"
                          : "未接続"}
                </span>
              </button>
              {openStep === 1 && (
                <div className="import-step-body">
                  {browserActive ? (
                    <>
                      <p>
                        {loggedIn
                          ? "購入・ギフト・無料ダウンロードの商品一覧を読み込み、分類まで自動で行います（ファイルはダウンロードしません）。"
                          : "はじめに内蔵ブラウザで BOOTH にログインし、そのまま商品一覧を取り込んで自動分類します（ファイルはダウンロードしません）。"}
                      </p>
                      <div className="row-actions">
                        {!loggedIn ? (
                          <>
                            <button
                              className="button primary"
                              type="button"
                              disabled={busy}
                              onClick={() => void runBrowserAction(() => api.openBoothBrowser(activeAccountId))}
                            >
                              ブラウザを開いてログイン
                            </button>
                            <button
                              className="button secondary"
                              type="button"
                              disabled={busy || walkRunning}
                              onClick={() => void walk(false)}
                            >
                              すべて取り込んで分類する
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              className="button primary"
                              type="button"
                              disabled={busy || walkRunning}
                              onClick={() => void walk(false)}
                            >
                              すべて取り込んで分類する
                            </button>
                            <button
                              className="button secondary"
                              type="button"
                              disabled={busy}
                              onClick={() => void runBrowserAction(() => api.openBoothBrowser(activeAccountId))}
                            >
                              ブラウザを開く
                            </button>
                          </>
                        )}
                        {walkRunning && (
                          <button
                            className="button secondary"
                            type="button"
                            onClick={() =>
                              void api.cancelBoothLibrary().catch((err) => fail(errorText(err)))
                            }
                          >
                            中止
                          </button>
                        )}
                      </div>
                      {walkRunning && (
                        <div className="inline-progress" role="status">
                          <p className="meta">
                            {activeWalkProgress?.message || "ライブラリを読み込んでいます"}
                          </p>
                          <ProgressTrack
                            current={activeWalkProgress?.current ?? 0}
                            total={activeWalkProgress?.total ?? 0}
                            state={activeWalkProgress?.state}
                            label={activeWalkProgress?.message || "ライブラリを読み込んでいます"}
                          />
                        </div>
                      )}
                      {walkReport && (
                        <p className="meta">
                          {walkResultSummary(walkReport)}
                        </p>
                      )}
                      <div className="import-step-meta">
                        <span>初回は100件あたり約5分かかります（公開情報を1件ずつ確認するため）。</span>
                        {mode === "browser" && <SettingsLink section="settings-booth">拡張機能で読み込む</SettingsLink>}
                      </div>
                    </>
                  ) : (
                    <>
                      <p>
                        {extensionConnected
                          ? "接続中の Chrome / Edge の拡張機能を使って、購入・ギフト・無料ダウンロードの商品一覧を読み込み、分類まで自動で行います（ファイルはダウンロードしません）。"
                          : paired ? "接続した Chrome / Edge を開き、BOOTH にログインしてください。"
                          : "拡張機能を追加して接続したら、同じブラウザで BOOTH にログインしてください。"}
                      </p>
                      {integration && (
                        <ExtensionInstructions paired={paired}>
                          {pairingCode && (
                            <div className="import-pairing-inline">
                              <span className="meta">ペアリングコード</span>
                              <code className="pairing-code">{pairingCode}</code>
                              <button className="button secondary" type="button" onClick={copyPairingCode}>
                                {codeCopied > 0 ? "コピーしました" : "コードをコピー"}
                              </button>
                            </div>
                          )}
                        </ExtensionInstructions>
                      )}
                      {receiverError && <p className="error-text" role="alert">{receiverError}</p>}
                      {integration?.extensionLastSeenAt && <p className="meta">最後の通信　<ExtensionVersion state={integration} /></p>}
                      <div className="row-actions">
                        <button
                          className={extensionConnected ? "button primary" : "button secondary"}
                          type="button"
                          disabled={!extensionConnected || busy || walkRunning}
                          title={!extensionConnected ? "Chrome / Edge を開くとアプリから直接取り込めます" : undefined}
                          onClick={() => void walk(false)}
                        >
                          すべて取り込んで分類する
                        </button>
                        <button
                          className={paired && !extensionConnected ? "button primary" : "button secondary"}
                          type="button"
                          onClick={() => void openExternal(LIBRARY_URL)}
                        >
                          BOOTH ライブラリを開く
                        </button>
                        {walkRunning && (
                          <button
                            className="button secondary"
                            type="button"
                            onClick={() =>
                              void api.cancelBoothLibrary().catch((err) => fail(errorText(err)))
                            }
                          >
                            中止
                          </button>
                        )}
                        <SettingsLink section="settings-booth">読み込み方の変更</SettingsLink>
                      </div>
                      {walkRunning && (
                        <div className="inline-progress" role="status">
                          <p className="meta">
                            {activeWalkProgress?.message || "ライブラリを読み込んでいます"}
                          </p>
                          <ProgressTrack
                            current={activeWalkProgress?.current ?? 0}
                            total={activeWalkProgress?.total ?? 0}
                            state={activeWalkProgress?.state}
                            label={activeWalkProgress?.message || "ライブラリを読み込んでいます"}
                          />
                        </div>
                      )}
                      {walkReport && (
                        <p className="meta">
                          {walkResultSummary(walkReport)}
                        </p>
                      )}
                    </>
                  )}
                  {step1Done && stats && (
                    <div className="import-result-summary">
                      <div>
                        <span className="meta">所持アバター</span>
                        <strong>{stats.ownedAvatars} 体</strong>
                      </div>
                      <div>
                        <span className="meta">取り込んだ商品</span>
                        <strong>{stats.products} 件</strong>
                      </div>
                      <div>
                        <span className="meta">未分類</span>
                        <strong>{stats.unextracted} 件</strong>
                      </div>
                      {stats.unextracted > 0 && (
                        <button
                          className="button secondary"
                          type="button"
                          disabled={busy || extractRunning}
                          onClick={() => void extract("unclassified")}
                        >
                          まとめて分類
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </article>

            <article
              className={`import-step-card${openStep === 2 ? " is-open" : ""}${step2Done ? " is-done" : ""}`}
            >
              <button
                type="button"
                className="import-step-head"
                aria-expanded={openStep === 2}
                onClick={() => setOpenStep((current) => (current === 2 ? 0 : 2))}
              >
                <span className="import-step-title">
                  <span className="import-step-num" aria-hidden="true">
                    {step2Done ? "✓" : "2"}
                  </span>
                  <strong>すでに PC にあるファイルを登録する</strong>
                </span>
                <span className={`state-chip ${step2Done ? "done" : ""}`}>
                  {step2Done ? `${stats?.registeredFiles ?? 0} 件 登録済み` : "あとからでも可"}
                </span>
              </button>
              {openStep === 2 && (
                <div className="import-step-body">
                  <p>
                    Downloads や保存済みアセットのフォルダを選ぶと、取り込んだ BOOTH 商品と照合して紐づけます。
                  </p>
                  <div className="row-actions">
                    {libraryFolder && (
                      <button
                        className="button secondary"
                        type="button"
                        disabled={busy}
                        onClick={() => void scan(false)}
                      >
                        保存先フォルダをスキャン
                      </button>
                    )}
                    <button
                      className={step1Done ? "button primary" : "button secondary"}
                      type="button"
                      disabled={busy}
                      onClick={() => void findExisting()}
                    >
                      別のフォルダから取り込む
                    </button>
                  </div>
                  {existingPreviewNode}
                  {stagedNode}
                  <UnlinkedFiles />
                  <p className="meta">
                    分類の手直しは商品カード右上の「⋯」や「ログ → 分類記録」からいつでも行えます。
                  </p>
                  <div className="import-step-actions">
                    <button
                      className="button secondary"
                      type="button"
                      onClick={() => finishFirstWizard("#/")}
                    >
                      アバター一覧を見る
                    </button>
                    <button
                      className="button import-text-action"
                      type="button"
                      onClick={() => finishFirstWizard()}
                    >
                      今はスキップして更新メニューへ
                    </button>
                  </div>
                </div>
              )}
            </article>
          </div>
        </div>
      )}

      {/* ======== 2 回目以降（通常）：2 タブ構成 ======== */}
      <div className="import-tab-panel import-stack" hidden={viewMode !== "repeat" || tab !== "main"}>
        {hasClassifyWork && (
          <div className="import-hint-strip" id="import-classification">
            <div className="import-hint-copy">
              <span className="import-hint-dot" aria-hidden="true" />
              <div>
                <strong>
                  {extractRunning
                    ? activeExtractProgress?.message || "商品を分類しています…"
                    : (unextracted ?? 0) > 0 && staleCount > 0
                      ? `未分類 ${unextracted} 件・古い分類 ${staleCount} 件があります`
                      : (unextracted ?? 0) > 0
                        ? `未分類の商品が ${unextracted} 件あります`
                        : `古い分類ルールで分類された商品が ${staleCount} 件あります`}
                </strong>
                {extractStats && !extractRunning && (
                  <p className="meta">
                    カテゴリとタグで {extractStats.boothSettled} 件、タイトルと説明で {extractStats.ruleFilled} 件
                  </p>
                )}
              </div>
            </div>
            <div className="row-actions">
              {(unextracted ?? 0) > 0 && (
                <button className="button secondary" type="button" onClick={showUnclassified}>
                  未分類の商品を見る
                </button>
              )}
              <button
                className="button primary"
                type="button"
                disabled={busy || extractRunning}
                onClick={() => void extract((unextracted ?? 0) > 0 ? "unclassified" : "stale")}
              >
                {(unextracted ?? 0) > 0 ? "まとめて分類" : <>古い分類を再分類 <span className="label-detail">{staleCount} 件</span></>}
              </button>
              {extractRunning && tab === "main" && (
                <button
                  className="button secondary"
                  type="button"
                  onClick={() => void api.cancelExtract().catch((err: unknown) => fail(errorText(err)))}
                >
                  中止
                </button>
              )}
            </div>
            {extractRunning && (
              <div className="import-hint-progress" role="status">
                <ProgressTrack
                  current={activeExtractProgress?.current ?? 0}
                  total={activeExtractProgress?.total ?? 0}
                  state={activeExtractProgress?.state}
                  label={activeExtractProgress?.message ?? "分類中"}
                />
              </div>
            )}
          </div>
        )}

        {/* 枠 1：BOOTH からの取得（新着取り込み ＋ アセットの更新確認） */}
        <section className="import-card" aria-labelledby="import-booth">
          <div className="import-card-head">
            <div>
              <h2 id="import-booth">BOOTH からの取得</h2>
              <p className="import-card-sub">
                {!integration ? "読み込み方を確認しています。" : mode !== "extension"
                  ? canIncrementalWalk
                    ? "前回よりあとに増えた商品だけを取り込み、分類・保存先フォルダとの紐づけまで自動で行います。"
                    : "BOOTH から商品を取り込み、分類まで自動で行います（一度すべて取り込むと、次回から新着だけ高速更新できます）。"
                  : extensionConnected
                    ? canIncrementalWalk
                      ? "前回よりあとに増えた商品だけを取り込み、分類・保存先フォルダとの紐づけまで自動で行います。"
                      : "接続中の拡張機能から BOOTH の商品を取り込み、分類まで自動で行います（一度すべて取り込むと、次回から新着だけ高速更新できます）。"
                    : integration?.paired
                      ? "Chrome / Edge を開くとアプリから直接取り込めます。普段のブラウザで BOOTH を開き、拡張機能から送ることもできます。"
                      : "Chrome / Edge に拡張機能を追加し、「ペアリング設定を開く」でコードを確認してください。"}
              </p>
            </div>
            {integration && mode === "extension" && (
              <span className={`state-chip ${extensionConnected ? "done" : integration?.paired ? "running" : "todo"}`}>
                {extensionConnected ? "拡張接続中" : integration?.paired ? "ペアリング済み" : "未接続"}
              </span>
            )}
            {mode !== "extension" && multiAccounts && activeAccount && (
              <span className="account-tag" title="読み込み対象のアカウント（左下のメニューから切り替えられます）">
                <span className="account-color-dot" data-account-color={activeAccount.color} aria-hidden="true" />
                <span>{activeAccount.name}</span>
              </span>
            )}
          </div>

          {mode === "extension" && integration && !paired && <StoreLink />}
          <div className="row-actions" id="import-library-walk">
            {mode !== "extension" ? (
              <>
                <button
                  className="button primary"
                  type="button"
                  disabled={!builtinBrowser || busy || walkRunning}
                  onClick={() => void walk(canIncrementalWalk)}
                >
                  {canIncrementalWalk ? "新しい商品を取り込む" : "すべて取り込む"}
                </button>
                <button
                  id="import-builtin-browser"
                  className="button secondary"
                  type="button"
                  disabled={!builtinBrowser || busy}
                  onClick={() => void runBrowserAction(() => api.openBoothBrowser(activeAccountId))}
                >
                  ブラウザを開く
                </button>
                {walkRunning && (
                  <button
                    className="button secondary"
                    type="button"
                    onClick={() => void api.cancelBoothLibrary().catch((err) => fail(errorText(err)))}
                  >
                    中止
                  </button>
                )}
              </>
            ) : (
              <>
                <button
                  className={extensionConnected ? "button primary" : "button secondary"}
                  type="button"
                  disabled={!extensionConnected || busy || walkRunning}
                  title={!extensionConnected ? "Chrome / Edge を開くとアプリから直接取り込めます" : undefined}
                  onClick={() => void walk(canIncrementalWalk)}
                >
                  {canIncrementalWalk ? "新しい商品を取り込む" : "すべて取り込む"}
                </button>
                <button
                  className={paired && !extensionConnected ? "button primary" : "button secondary"}
                  type="button"
                  onClick={() => void openExternal(LIBRARY_URL)}
                >
                  BOOTH ライブラリを開く
                </button>
                {integration && !paired && (
                  <button
                    className="button secondary"
                    type="button"
                    onClick={() => {
                      setTab("manage");
                      scrollToAnchor("import-pairing-code", { smooth: true });
                    }}
                  >
                    ペアリング設定を開く
                  </button>
                )}
                {walkRunning && (
                  <button
                    className="button secondary"
                    type="button"
                    onClick={() => void api.cancelBoothLibrary().catch((err) => fail(errorText(err)))}
                  >
                    中止
                  </button>
                )}
              </>
            )}
          </div>

          {mode === "extension" && paired && !extensionConnected && (
            <p className="meta">
              接続した Chrome / Edge を開いてください。
            </p>
          )}

          {!builtinBrowser && mode !== "extension" && (
            <p className="meta">
              内蔵ブラウザが無効です。
              <SettingsLink section="settings-booth">読み込み方を選ぶ</SettingsLink>
            </p>
          )}

          {walkRunning && (
            <div className="inline-progress" role="status">
              <p className="meta">{activeWalkProgress?.message || "ライブラリを読み込んでいます"}</p>
              <ProgressTrack
                current={activeWalkProgress?.current ?? 0}
                total={activeWalkProgress?.total ?? 0}
                state={activeWalkProgress?.state}
                label={activeWalkProgress?.message || "ライブラリを読み込んでいます"}
              />
            </div>
          )}

          {walkReport && !walkRunning && (
            <p className="meta">
              {walkResultSummary(walkReport)}
              <span className="label-detail"> 確認したページ {walkReport.pages} 件・商品 {walkReport.products} 件</span>
            </p>
          )}

          {/* 枠 1 中段：持っているアセットの更新を確認 */}
          <div className="import-card-subrow" id="import-asset-updates">
            <div className="import-card-subcopy">
              <strong>
                持っているアセットの更新を確認
                {pendingUpdates > 0 && <span className="badge">未確認 {pendingUpdates} 件</span>}
              </strong>
              <p className="meta">
                {watchedCount === 0
                  ? "更新を確認する商品がまだ設定されていません。設定で対象を選ぶと新しいファイルや変更を確認できます。"
                  : pendingUpdates > 0
                    ? `確認対象 ${watchedCount} 件のうち ${pendingUpdates} 件に新しいファイルや変更が見つかりました。`
                    : `確認対象 ${watchedCount} 件の新しいファイルや説明変更を確認します。`}
              </p>
            </div>
            <div className="row-actions">
              {watchedCount === 0 ? (
                <SettingsLink section="settings-asset-updates">確認対象を設定</SettingsLink>
              ) : (
                <>
                  {pendingUpdates > 0 && (
                    <a className="button secondary" href="#/asset-update-log">
                      更新記録を見る
                    </a>
                  )}
                  <button
                    className="button secondary"
                    type="button"
                    disabled={assetUpdate.running || walkRunning}
                    onClick={() => void assetUpdate.run()}
                  >
                    {assetUpdate.running ? "確認中…" : "更新を確認"}
                  </button>
                  <SettingsLink section="settings-asset-updates">対象設定</SettingsLink>
                </>
              )}
            </div>
            {assetUpdate.running && (
              <div className="import-hint-progress" role="status">
                <p className="meta">
                  アセットの更新を確認中…{" "}
                  {assetProgress ? `${assetProgress.done} / ${assetProgress.total} 件` : "準備中"}
                </p>
                <ProgressTrack
                  current={assetProgress?.done ?? 0}
                  total={assetProgress?.total ?? 0}
                  label="アセットの更新を確認中"
                />
              </div>
            )}
          </div>

          {freeUrlOpen && (
            <form
              className="import-inline-drawer"
              id="import-free-product"
              onSubmit={(event) => {
                event.preventDefault();
                const url = freeUrl.trim();
                if (!url) return;
                setBusy(true);
                void api
                  .addFreeProduct(url)
                  .then(
                    (id) => {
                      notify(`商品 ${id} を無料商品として登録しました。「まとめて分類」で分類できます`);
                      setFreeUrl("");
                      setFreeUrlOpen(false);
                      refresh();
                    },
                    (err: unknown) => fail(errorText(err)),
                  )
                  .finally(() => setBusy(false));
              }}
            >
              <div className="import-drawer-head">
                <strong>ライブラリにない無料商品を追加</strong>
                <button
                  className="button import-text-action"
                  type="button"
                  onClick={() => setFreeUrlOpen(false)}
                >
                  閉じる
                </button>
              </div>
              <p className="meta">
                商品 URL を登録します。商品名や説明を読み込むには、拡張機能から商品ページを送ってください。
              </p>
              <div className="inline-control">
                <input
                  aria-label="無料商品の URL"
                  value={freeUrl}
                  placeholder="https://booth.pm/ja/items/1234567"
                  onChange={(event) => setFreeUrl(event.target.value)}
                />
                <button
                  className="button primary"
                  type="submit"
                  disabled={busy || freeUrl.trim() === ""}
                >
                  無料商品を登録
                </button>
              </div>
            </form>
          )}

          {confirmFullOpen && (
            <div className="import-inline-drawer">
              <div className="import-drawer-head">
                <strong>ライブラリをすべて再取得しますか？</strong>
                <button
                  className="button import-text-action"
                  type="button"
                  onClick={() => setConfirmFullOpen(false)}
                >
                  閉じる
                </button>
              </div>
              <p className="meta">
                取りこぼしの回収や、既存商品の新しいファイル一覧をまとめて見直すときに使います（公開情報を未取得の商品が多い場合は時間がかかります）。
              </p>
              <div className="row-actions">
                <button
                  className="button primary"
                  type="button"
                  disabled={!canDirectWalk || busy || walkRunning}
                  onClick={() => void walk(false)}
                >
                  全ページを再取得する
                </button>
                <button
                  className="button secondary"
                  type="button"
                  onClick={() => setConfirmFullOpen(false)}
                >
                  キャンセル
                </button>
              </div>
            </div>
          )}

          <div className="import-card-foot">
            <span>
              {mode !== "extension" ? "内蔵ブラウザ" : `拡張機能・${extensionConnected ? "接続中" : receiverStatus}`}
              {(mode !== "extension" || extensionConnected) && <span className="label-detail"> ファイルはダウンロードしません</span>}
            </span>
            <div className="import-foot-links">
              <button
                id={!freeUrlOpen ? "import-free-product" : undefined}
                className="button import-text-action"
                type="button"
                onClick={() => setFreeUrlOpen((open) => !open)}
              >
                無料 URL を追加
              </button>
              <span aria-hidden="true">·</span>
              <button
                className="button import-text-action"
                type="button"
                disabled={!canDirectWalk || busy || walkRunning}
                title={mode === "extension" && !extensionConnected ? "Chrome / Edge を開くと実行できます" : undefined}
                onClick={() => setConfirmFullOpen((open) => !open)}
              >
                すべて再取得
              </button>
            </div>
          </div>
        </section>

        {/* 枠 2：PC のファイルを結び付ける */}
        <section className="import-card" aria-labelledby="import-existing-files">
          <div className="import-card-head">
            <div>
              <h2 id="import-existing-files">PC のファイルを紐づける</h2>
              <p className="import-card-sub">
                BOOTH には触れず、ローカルにある ZIP・7z・RAR・.unitypackage・OBJ・EXR・HDR・MP4 を商品と紐づけます。
              </p>
            </div>
          </div>

          <div className="row-actions" id="import-register-existing">
            <button
              className="button secondary"
              type="button"
              disabled={busy}
              onClick={() => void scan(false)}
            >
              {libraryFolder ? "保存先フォルダをスキャン" : "ライブラリのフォルダを選んでスキャン"}
            </button>
            <button
              className="button secondary"
              type="button"
              disabled={busy}
              onClick={() => void findExisting()}
            >
              別のフォルダから取り込む
            </button>
          </div>

          {existingPreviewNode}
          {stagedNode}
          {viewMode === "repeat" && <UnlinkedFiles />}

          <div className="import-card-foot">
            <span>保存先フォルダ: {libraryFolder || "未設定"}</span>
            {libraryFolder && (
              <button
                className="button import-text-action"
                type="button"
                disabled={busy}
                onClick={() => void scan(true)}
              >
                ライブラリのフォルダを変える
              </button>
            )}
          </div>
        </section>
      </div>

      {/* ======== 2 回目以降：「管理・詳細」タブ（DOM は維持して hidden で切替） ======== */}
      <div
        className="import-tab-panel settings-sections"
        hidden={viewMode !== "repeat" || tab !== "manage"}
      >
        <section className="settings-section">
          <header>
            <h2 id="import-manage">商品の管理</h2>
            <p>管理対象から外す（除外）・元に戻す操作と、カードの無い未分類の商品の分類の編集です。</p>
          </header>
          <details
            className="settings-details"
            id="import-exclusions"
            open={manageOpen}
            onToggle={(event) => {
              const next = event.currentTarget.open;
              setManageOpen(next);
              if (next) {
                setViewOverride("repeat");
                setStickyFirst(false);
                setTab("manage");
              }
            }}
          >
            <summary>商品を管理・除外</summary>
            <ProductExclusions
              filter={manageFilter}
              onFilterChange={setManageFilter}
              focusBoothId={focusBoothId}
              focusRequest={focusRequest}
              active={manageOpen || Boolean(focusBoothId)}
            />
          </details>
        </section>

        <section className="settings-section">
          <header>
            <h2 id="import-other">詳細・メンテナンス</h2>
          </header>

          <SettingRow
            label="ライブラリをすべて再取得"
            help={
              mode === "extension" && !extensionConnected
                ? "BOOTH の全ページを再読み込みし、取りこぼしや既存商品の配布ファイル一覧を更新します。Chrome / Edge を開くと実行できます。"
                : "BOOTH の全ページを再読み込みし、取りこぼしや既存商品の配布ファイル一覧を更新します。"
            }
          >
            <div className="inline-control">
              <button
                className="button secondary"
                type="button"
                disabled={!canDirectWalk || busy || walkRunning}
                onClick={() =>
                  void (async () => {
                    if (
                      await confirmAction(
                        "BOOTH の全ページを再読み込みし、取りこぼしや既存商品の配布ファイル一覧を更新します。続けますか？",
                      )
                    ) {
                      await walk(false);
                    }
                  })()
                }
              >
                すべて再取得
              </button>
              {walkRunning && (
                <button
                  className="button secondary"
                  type="button"
                  onClick={() => void api.cancelBoothLibrary().catch((err) => fail(errorText(err)))}
                >
                  中止
                </button>
              )}
            </div>
          </SettingRow>

          <details
            className="settings-details"
            id="import-reclassify-all"
            open={reclassifyOpen}
            onToggle={(event) => setReclassifyOpen(event.currentTarget.open)}
          >
            <summary id={!hasClassifyWork ? "import-classification" : undefined}>すべて再分類</summary>
            <p className="note-strong">
              既存の分類結果を上書きすることがあります。手動で固定した情報は維持します。
            </p>
            <div className="row-actions">
              <button
                className="button secondary"
                type="button"
                disabled={busy || extractRunning}
                onClick={() => void extract("all")}
              >
                すべて再分類
              </button>
              {extractRunning && tab === "manage" && (
                <button
                  className="button secondary"
                  type="button"
                  onClick={() => void api.cancelExtract().catch((err: unknown) => fail(errorText(err)))}
                >
                  中止
                </button>
              )}
            </div>
            {extractRunning && tab === "manage" && (
              <div className="inline-progress" role="status">
                <p className="meta">{activeExtractProgress?.message || "商品を分類しています…"}</p>
                <ProgressTrack
                  current={activeExtractProgress?.current ?? 0}
                  total={activeExtractProgress?.total ?? 0}
                  state={activeExtractProgress?.state}
                  label={activeExtractProgress?.message ?? "分類中"}
                />
              </div>
            )}
            {extractStats && !extractRunning && (
              <p className="meta">
                カテゴリとタグで {extractStats.boothSettled} 件、タイトルと説明で {extractStats.ruleFilled} 件
              </p>
            )}
          </details>

          <details
            className="settings-details"
            id="import-json"
            open={jsonOpen}
            onToggle={(event) => setJsonOpen(event.currentTarget.open)}
          >
            <summary>JSON ファイルから読み込む</summary>
            <div
              className={over ? "drop over" : "drop"}
              onDragOver={(event) => {
                event.preventDefault();
                setOver(true);
              }}
              onDragLeave={() => setOver(false)}
              onDrop={(event) => {
                event.preventDefault();
                setOver(false);
                if (!busy) void onFile(event.dataTransfer.files[0]);
              }}
            >
              <p>書き出した JSON をここにドロップ</p>
              <label className="button secondary">
                ファイルを選ぶ
                <input
                  type="file"
                  disabled={busy}
                  accept="application/json,.json"
                  hidden
                  onChange={(event) => void onFile(event.target.files?.[0])}
                />
              </label>
            </div>
            <label className="check-row" style={{ marginTop: 12 }}>
              <input
                type="checkbox"
                checked={extractAfter}
                disabled={busy}
                onChange={(event) => setExtractAfter(event.target.checked)}
              />
              <span>読み込み後に未分類の商品を分類する</span>
            </label>
            {report && (
              <div className="section-body">
                <strong>直前の JSON インポート結果</strong>
                <p>
                  {report.inserted} 件追加、{report.updated} 件更新しました。
                </p>
                {report.warnings.length > 0 && (
                  <p className="warn-text">{report.warnings.slice(0, 3).join(" ")}</p>
                )}
                <details className="settings-details">
                  <summary>読み込み結果の詳細</summary>
                  <p
                    className={
                      report.variations === 0 && report.downloads === 0
                        ? "meta warn-text"
                        : "meta"
                    }
                  >
                    追加 {report.inserted} / 更新 {report.updated} / 変化なし{" "}
                    {report.unchanged} / スキップ {report.skipped}
                    {" / "}バリエーション {report.variations} / ファイル情報{" "}
                    {report.downloads}
                    {report.unnamedDownloads > 0 ? `（名前なし ${report.unnamedDownloads}）` : ""}
                  </p>
                </details>
              </div>
            )}
          </details>

          <SettingRow
            id="import-thumbnails"
            label="サムネイル"
            help="登録済み商品のサムネイルをローカルに保存します。"
          >
            <button
              className="button secondary"
              type="button"
              disabled={busy}
              onClick={() => void cache()}
            >
              サムネイルを保存
            </button>
          </SettingRow>

          <SettingRow label="BOOTH の読み込み方" help="拡張機能と内蔵ブラウザの切り替えや、それぞれの設定ができます。">
            <SettingsLink section="settings-booth">読み込み方の変更</SettingsLink>
          </SettingRow>

          {mode !== "browser" && (
            <>
              {pairingCode && (
                <SettingRow
                  id="import-pairing-code"
                  label="ペアリングコード"
                  help="拡張機能のボタン（ツールバーのパズル型アイコンの中）を押し、ポップアップの「ペアリングコード」に貼って「接続する」を押します。"
                >
                  <div className="inline-control">
                    <code className="pairing-code">{pairingCode}</code>
                    <button
                      className="button secondary"
                      type="button"
                      onClick={copyPairingCode}
                    >
                      {codeCopied > 0 ? "コピーしました" : "コードをコピー"}
                    </button>
                  </div>
                </SettingRow>
              )}
              <details
                className="settings-details"
                id="import-extension-help"
                open={extHelpOpen}
                onToggle={(event) => setExtHelpOpen(event.currentTarget.open)}
              >
                <summary>拡張機能の使い方・受信履歴</summary>
                <ExtensionInstructions paired={paired} />
                {integration?.extensionLastSeenAt && (
                  <p className="section-note">
                    最後の通信　{new Date(integration.extensionLastSeenAt).toLocaleString("ja-JP")}　<ExtensionVersion state={integration} />
                  </p>
                )}
                {integration?.extensionImport && (
                  <p className="section-note">
                    最後の受信:{" "}
                    {new Date(integration.extensionImport.at).toLocaleString("ja-JP")}{" "}
                    ・{integration.extensionImport.products} 件（追加{" "}
                    {integration.extensionImport.inserted} / 更新{" "}
                    {integration.extensionImport.updated} / 変化なし{" "}
                    {integration.extensionImport.unchanged}）
                  </p>
                )}
              </details>
            </>
          )}

          {mode !== "extension" && integration?.browserImport && (
            <details className="settings-details">
              <summary>内蔵ブラウザの受信履歴</summary>
              <p className="section-note">
                内蔵ブラウザの最終読み込み:{" "}
                {new Date(integration.browserImport.at).toLocaleString("ja-JP")}{" "}
                ・{integration.browserImport.products} 件
              </p>
            </details>
          )}

          <SettingRow
            label="初回ガイド"
            help="BOOTH の全取得とローカルファイルの初期登録を順に進めるガイドを開きます。"
          >
            <button
              className="button secondary"
              type="button"
              onClick={() => {
                setStickyFirst(true);
                setViewOverride("first");
                setOpenStep(1);
              }}
            >
              初回ガイドを開く
            </button>
          </SettingRow>
        </section>
      </div>
    </section>
  );
}
