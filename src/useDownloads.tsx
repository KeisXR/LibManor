import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { api, listenBoothFile, revealInFolder } from "./api";
import { openSettingsSection } from "./anchorScroll";
import {
  EMPTY_DOWNLOADS,
  activeDownloads,
  addVanished,
  applyFileStatus,
  clearFailedDownloads,
  clearFinishedDownloads,
  downloadBlocker,
  downloadKey,
  finishDownload,
  isDownloadActive,
  isFileGone,
  needsLibraryReread,
  pickVanishedBatch,
  removeDownloadEntry,
  rereadCacheKey,
  startDownload,
  updateResultMessage,
  vanishedKey,
  type DownloadBoard,
  type DownloadTarget,
  type VanishedFile,
} from "./downloads";
import type { NoticeAction, NotifyOptions } from "./notice";
import { invalidateRemoteProbe } from "./remoteProductProbe";
import { errorText } from "./ui";
import { isUnityOpenableName } from "./unityOpen";
import { unityNoticeAction, type UnityOpenTarget } from "./components/UnityOpenDialog";

export interface DownloadsValue {
  board: DownloadBoard;
  active: number;
  /** 1件を受け取る。別のファイルとは並行して進み、同じファイルの受け取り中は何もしない。 */
  start: (target: DownloadTarget) => void;
  clearFinished: () => void;
  clearFailed: () => void;
  removeEntry: (key: string) => void;
  reveal: (path: string) => void;
  /** ダウンロード済みファイルを Unity へ渡す。App 側の共有ダイアログを開く。 */
  openInUnity?: (target: UnityOpenTarget) => Promise<void>;
  /** BOOTH に無かったファイル。先頭から「このアセットを更新しますか？」で尋ねる。更新中は空。 */
  vanished: VanishedFile[];
  /** 先頭の 1 件（`all` ならたまっているすべて）を更新する。ライブラリを読み直し、新しいファイルを受け取る。 */
  updateVanished: (all: boolean) => void;
  /** 先頭の 1 件（`all` が true ならすべて）の確認を閉じる。 */
  dismissVanished: (all?: boolean) => void;
}

const DownloadsContext = createContext<DownloadsValue | null>(null);

export const DownloadsProvider = DownloadsContext.Provider;

export function useDownloads(): DownloadsValue {
  const value = useContext(DownloadsContext);
  if (!value) throw new Error("downloads missing");
  return value;
}

/** App が1つだけ持つ。画面を移っても一覧と受け取りは続く。 */
export function useDownloadBoard({
  notify,
  fail,
  resolveFailure,
  refresh,
  openInUnity,
  defaultAccountId,
  extensionConnected,
}: {
  notify: (message: string, action?: NoticeAction, options?: NotifyOptions) => void;
  fail: (message: string) => void;
  /** やり直しが成功したとき、そのファイルで前に出した失敗の帯を片付ける。 */
  resolveFailure?: (message: string) => void;
  refresh: () => void;
  openInUnity?: (target: UnityOpenTarget) => Promise<void>;
  defaultAccountId?: string | null;
  extensionConnected?: boolean;
}): DownloadsValue {
  const [board, setBoard] = useState<DownloadBoard>(EMPTY_DOWNLOADS);
  const boardRef = useRef(board);
  boardRef.current = board;
  const defaultAccountIdRef = useRef<string | null>(defaultAccountId ?? null);
  defaultAccountIdRef.current = defaultAccountId ?? null;
  const extensionConnectedRef = useRef<boolean | undefined>(extensionConnected);
  extensionConnectedRef.current = extensionConnected;
  const [vanished, setVanished] = useState<VanishedFile[]>([]);
  const vanishedRef = useRef(vanished);
  vanishedRef.current = vanished;
  const [updating, setUpdating] = useState(false);
  const updatingRef = useRef(false);
  // 更新のために最後にライブラリを読み直し始めた時刻（アカウント枠＋セッション世代ごと）。
  // 同じ枠・同じ世代でそれより前に消えていたファイルは読み直さずに探す。
  const lastReread = useRef<Map<string, number>>(new Map());
  // Rust から届いた直近の (accountId, generation) をファイルキーごとに控える。
  const statusAccount = useRef<Map<string, { accountId: string | null; generation: number | null }>>(new Map());
  // 更新で始めたファイル。これも BOOTH に無ければ、もう尋ねずに失敗として出す（尋ね続けないため）。
  const fromUpdate = useRef(new Set<string>());
  // 全取得は受け取り中には始められないので、受け取りが終わるのを待つ。
  const idleWaiters = useRef<(() => void)[]>([]);
  // 設定を確かめている間の二度押しで、同じファイルを二重に始めないため。
  const checking = useRef(new Set<string>());
  // ファイルごとに最後に出した失敗の帯の文言。成功したらそれを片付ける。
  const failures = useRef(new Map<string, string>());
  const handlers = useRef({ notify, fail, resolveFailure, refresh, openInUnity });
  handlers.current = { notify, fail, resolveFailure, refresh, openInUnity };
  const failFor = useCallback((key: string, message: string) => {
    failures.current.set(key, message);
    handlers.current.fail(message);
  }, []);

  useEffect(() => {
    let alive = true;
    let stop = () => undefined as void;
    void listenBoothFile((status) => {
      if (!alive) return;
      if (status.accountId || (status.generation !== undefined && status.generation !== null)) {
        const key = downloadKey(status);
        const prev = statusAccount.current.get(key);
        statusAccount.current.set(key, {
          accountId: status.accountId ?? prev?.accountId ?? null,
          generation: status.generation ?? prev?.generation ?? null,
        });
      }
      if (status.phase === "done") invalidateRemoteProbe(status.boothId);
      setBoard((current) => applyFileStatus(current, status));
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
    if (activeDownloads(board) > 0 || idleWaiters.current.length === 0) return;
    const waiters = idleWaiters.current;
    idleWaiters.current = [];
    for (const resolve of waiters) resolve();
  }, [board]);

  const reveal = useCallback((path: string) => {
    void revealInFolder(path).catch((err: unknown) =>
      handlers.current.fail(`保存先を開けませんでした: ${errorText(err)}`),
    );
  }, []);

  const receive = useCallback(
    (target: DownloadTarget, options?: { fromUpdate?: boolean }) => {
      const key = downloadKey(target);
      if (options?.fromUpdate) {
        fromUpdate.current.add(key);
      }
      statusAccount.current.delete(key);
      setBoard((current) => startDownload(current, target));
      void api
        .downloadBoothFile(target.boothId, target.variation, target.filename, {
          accountId: target.accountId,
          generation: target.generation,
          downloadableId: target.downloadableId,
        })
        .then(
          (placed) => {
            fromUpdate.current.delete(key);
            statusAccount.current.delete(key);
            invalidateRemoteProbe(target.boothId);
            setBoard((current) => finishDownload(current, target, { ok: true, path: placed || null }));
            const failed = failures.current.get(key);
            failures.current.delete(key);
            if (failed !== undefined) handlers.current.resolveFailure?.(failed);
            const unityOpen = handlers.current.openInUnity;
            if (placed && unityOpen && isUnityOpenableName(placed)) {
              handlers.current.notify(
                `${target.filename} をライブラリに移しました`,
                unityNoticeAction(unityOpen, { path: placed, boothId: target.boothId }),
                { extraActions: [{ label: "保存先を開く", run: () => reveal(placed) }] },
              );
            } else {
              handlers.current.notify(
                `${target.filename} をライブラリに移しました`,
                placed ? { label: "保存先を開く", run: () => reveal(placed) } : undefined,
              );
            }
            handlers.current.refresh();
          },
          (err: unknown) => {
            const message = errorText(err);
            const afterUpdate = fromUpdate.current.delete(key);
            const recorded = statusAccount.current.get(key);
            statusAccount.current.delete(key);
            const resolvedAccountId = recorded?.accountId ?? target.accountId ?? null;
            const resolvedGeneration = recorded?.generation ?? target.generation ?? null;
            setBoard((current) =>
              finishDownload(
                current,
                { ...target, accountId: resolvedAccountId, generation: resolvedGeneration },
                { ok: false, message },
              ),
            );
            if (isFileGone(message) && !afterUpdate) {
              setVanished((list) =>
                addVanished(list, {
                  ...target,
                  accountId: resolvedAccountId,
                  generation: resolvedGeneration,
                  at: Date.now(),
                }),
              );
            } else if (isFileGone(message)) {
              failFor(key, `${target.filename}: 更新したファイルも BOOTH にありませんでした。商品ページで確認してください`);
            } else {
              failFor(key, message);
            }
          },
        );
    },
    [failFor, reveal],
  );

  // 設定が足りないときは始めず（サイドバーに失敗を残さず）、設定の該当する節へ案内する。
  const startInternal = useCallback(
    (target: DownloadTarget, options?: { fromUpdate?: boolean }) => {
      const key = downloadKey(target);
      const running = boardRef.current.entries.find((entry) => entry.key === key);
      if ((running && isDownloadActive(running)) || checking.current.has(key)) return;
      checking.current.add(key);
      void api
        .settings()
        .then(
          (settings) => {
            const extConnected = extensionConnectedRef.current;
            const extensionBlocked = !settings.builtinBrowser && extConnected === false;
            const blocked = downloadBlocker(settings, { extensionConnected: extConnected });
            if (!blocked) {
              receive(target, options);
              return;
            }
            const section = extensionBlocked ? "settings-booth" : "settings-library";
            handlers.current.notify(blocked, { label: "設定を開く", run: () => openSettingsSection(section) }, { persist: true });
          },
          // 設定を読めないときは Rust の判定に任せる。
          () => receive(target, options),
        )
        .finally(() => checking.current.delete(key));
    },
    [receive],
  );

  const start = useCallback(
    (target: DownloadTarget) => startInternal(target),
    [startInternal],
  );

  const clearFinished = useCallback(() => setBoard((current) => clearFinishedDownloads(current)), []);
  const clearFailed = useCallback(() => setBoard((current) => clearFailedDownloads(current)), []);
  const removeEntry = useCallback((key: string) => setBoard((current) => removeDownloadEntry(current, key)), []);

  const dismissVanished = useCallback((all = false) => {
    setVanished((current) => (all ? [] : current.slice(1)));
  }, []);

  const updateVanished = useCallback(
    (all: boolean) => {
      if (updatingRef.current) return;
      const list = vanishedRef.current;
      if (list.length === 0) return;
      const { chosen, accountId: targetAccountId, generation: targetGeneration } = pickVanishedBatch(list, all);
      const chosenKeys = new Set(chosen.map(vanishedKey));
      setVanished((current) => current.filter((item) => !chosenKeys.has(vanishedKey(item))));
      updatingRef.current = true;
      setUpdating(true);
      void (async () => {
        const { notify, fail, refresh } = handlers.current;
        try {
          const resolvedAccount = targetAccountId ?? defaultAccountIdRef.current ?? null;
          const rereadKey = rereadCacheKey(resolvedAccount, targetGeneration);
          const lastForAccount = rereadKey !== null ? (lastReread.current.get(rereadKey) ?? null) : null;
          if (needsLibraryReread(chosen, lastForAccount)) {
            if (activeDownloads(boardRef.current) > 0) {
              notify("ほかのダウンロードが終わってから、BOOTH のライブラリを再読み込みします");
              await new Promise<void>((resolve) => idleWaiters.current.push(resolve));
            }
            notify("BOOTH のライブラリを再読み込みしています。終わったら新しいファイルをダウンロードします");
            const began = Date.now();
            const report = await api.importBoothLibrary(false, resolvedAccount, targetGeneration);
            refresh();
            if (report.notice?.trim()) {
              fail(report.notice);
              return;
            }
            if (report.cancelled) {
              notify("ライブラリの再読み込みを中止したので、アセットは更新しませんでした");
              return;
            }
            if (rereadKey !== null) {
              lastReread.current.set(rereadKey, began);
            }
          }
          const targets = await api.assetUpdateDownloads(
            chosen.map((file) => ({
              boothId: file.boothId,
              variation: file.variation,
              accountId: file.accountId ?? resolvedAccount,
              generation: file.generation ?? targetGeneration,
            })),
          );
          for (const target of targets) {
            startInternal(
              {
                boothId: target.boothId,
                variation: target.variation,
                filename: target.filename,
                title: target.title,
                accountId: target.accountId ?? resolvedAccount,
                generation: target.generation ?? targetGeneration,
                downloadableId: target.downloadableId ?? null,
              },
              { fromUpdate: true },
            );
          }
          notify(updateResultMessage(chosen, targets), undefined, targets.length === 0 ? { persist: true } : undefined);
        } catch (err) {
          fail(errorText(err));
        } finally {
          updatingRef.current = false;
          setUpdating(false);
        }
      })();
    },
    [startInternal],
  );

  const shownVanished = updating ? NO_VANISHED : vanished;

  return useMemo(
    () => ({
      board,
      active: activeDownloads(board),
      start,
      clearFinished,
      clearFailed,
      removeEntry,
      reveal,
      openInUnity,
      vanished: shownVanished,
      updateVanished,
      dismissVanished,
    }),
    [board, start, clearFinished, clearFailed, removeEntry, reveal, openInUnity, shownVanished, updateVanished, dismissVanished],
  );
}

const NO_VANISHED: VanishedFile[] = [];
