import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useOptionalShell } from "../../App";
import { api } from "../../api";
import { confirmAction } from "../../confirm";
import {
  LAUNCH_WAIT_TEXT,
  SWITCH_OFF_NOTE,
  formatLocalTime,
  launchText,
  liveStatusLock,
  localTimesInText,
  needsRelist,
  reportText,
  settledLockNoticeIds,
  type ProjectSyncCloneOutcome,
  type ProjectSyncRegistry,
  type ProjectSyncRow,
  type ProjectSyncServerView,
  type ProjectSyncSnapshot,
  type ProjectSyncSwitchOff,
} from "../../projectSyncProjects";
import { productName } from "../../desktopProduct";
import { closeStopsSync, closeStopsSyncNote } from "../../projectSyncBackground";
import {
  applyProjectSyncProgress,
  progressForOperation,
  progressForRow,
  seedProjectSyncProgress,
  type ProjectSyncProgressMap,
} from "../../projectSyncProgress";
import { anchorTarget } from "../../anchorScroll";
import { errorText } from "../../ui";
import { SettingsLink } from "../SettingsLink";
import { ProjectSyncConflict, type ProjectSyncResolveDeps } from "./ProjectSyncConflict";
import { ProjectSyncEngineSettings } from "./ProjectSyncEngineSettings";
import { ProjectSyncHistory } from "./ProjectSyncHistory";
import { ProjectSyncNotices } from "./ProjectSyncNotices";
import { ProjectSyncOnboardPanel, useOnboard } from "./ProjectSyncOnboard";
import { ProjectSyncRecover } from "./ProjectSyncRecover";
import { ProjectSyncNameRepair } from "./ProjectSyncNameRepair";
import { ProjectSyncRowItem, type BlockedPeerLock, type ProjectSyncRowActions } from "./ProjectSyncRowItem";
import { ProjectSyncServer } from "./ProjectSyncServer";
import { ProjectSyncSwitchOffPanel } from "./ProjectSyncSwitchOffPanel";

/** 同期の状態を読み直す間隔（同期エンジンの画面が状態を受け取る間隔と同じ）。画面を開いている間だけ。 */
export const PROJECT_SYNC_POLL_MS = 3000;

/** 行から開く、競合の解決・復帰・履歴の欄（一度に 1 つ）。 */
interface ResolvePanel {
  kind: "conflict" | "recover" | "history" | "names";
  path: string;
}

const CLONING = "clone しています。LFS と VPM の復元まで続けて行います。終わるまでお待ちください。";
const SWITCHING_ON = "同期を再開しています（取得して、オフの間に履歴が分かれていないか確認します）…";
const BUSY_RETRY = "ほかの操作が動いています。終わってから、もう一度押してください。";

/** 起動が相手のロックで止まったあと、そのロックの見方（引き継ぎ・待機のボタン）をやめる行の状態。 */
const BLOCKED_LOCK_ENDS = new Set([
  "unity-running",
  "waiting-launch",
  "paused-conflict",
  "paused-open-unsynced",
  "paused-missing",
  "unity-crash-suspected",
]);

/**
 * 「プロジェクト同期」のプロジェクトの一覧・通知・サーバーからの受け取り・同期の設定（docs/project-sync.md）。
 * 同期エンジンの画面（vcc-git-sync の apps/desktop/ui/app.js）と同じ流れを、このアプリの部品で組んだもの。
 * 一覧はエンジンの `registry`、状態と知らせは動いている同期のハブから読む。何ができるかの判断はエンジンが行う。
 */
export function ProjectSyncWorkspace({ focus, focusRequest = 0 }: { focus: string | null; focusRequest?: number }) {
  const shell = useOptionalShell();
  const [registry, setRegistry] = useState<ProjectSyncRegistry | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [snap, setSnap] = useState<ProjectSyncSnapshot | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [rowBusy, setRowBusy] = useState<{ path: string; text: string } | null>(null);
  const [switchOff, setSwitchOff] = useState<ProjectSyncSwitchOff | null>(null);
  const [switchOffBusy, setSwitchOffBusy] = useState("");
  const [server, setServer] = useState<ProjectSyncServerView | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [serverLoading, setServerLoading] = useState(false);
  const [cloneBusy, setCloneBusy] = useState("");
  const [cloneResult, setCloneResult] = useState<ProjectSyncCloneOutcome | null>(null);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [panel, setPanel] = useState<ResolvePanel | null>(null);
  const [blockedLocks, setBlockedLocks] = useState<Record<string, BlockedPeerLock>>({});
  const [progressMap, setProgressMap] = useState<ProjectSyncProgressMap>({});
  // 競合・復帰・履歴の画面の確認のダイアログの間（取り込みの `confirming` と同じく、ほかの操作を止める）。
  const [panelConfirming, setPanelConfirming] = useState(false);
  const closePanel = useCallback(() => setPanel(null), []);
  // 知らせから開いた行が競合で止まっていたら、一度だけ競合の画面を開く。
  const focusHandled = useRef<string | null>(null);

  // 描画を待たずに二重の操作を止めるため、動いているかは ref にも持つ。行の操作・clone・取り込み・
  // 同期の設定の保存は、どれか 1 つだけを動かす（`othersBusy` と `onboard.isBusy`）。
  const busyRef = useRef(false);
  const cloneRef = useRef(false);
  const settingsRef = useRef(false);
  const panelConfirmRef = useRef(false);
  const registryRef = useRef(registry);
  registryRef.current = registry;
  const lastStates = useRef(new Map<string, string>());
  // 消すように頼んだロックの知らせの id（同じ知らせを何度も消しに行かない）。
  const dismissedLockNotices = useRef(new Set<number>());
  const settled = useRef(new Map<string, string>());
  const relisting = useRef(false);
  // 一覧を読むたび・操作の結果で一覧を置くたびに進める。遅れて届いた古い一覧で新しい一覧を戻さない。
  const listGeneration = useRef(0);
  // 状態の読み直しは 1 本ずつ。読んでいる間に頼まれたら、終わってからもう 1 回だけ読む。
  const syncReading = useRef({ running: false, again: false });
  const mounted = useRef(true);

  const say = useCallback(
    (text: string, ok = true) => {
      const trimmed = text.trim();
      if (!trimmed || !shell) return;
      if (ok) {
        const persist = trimmed.includes("\n") || trimmed.includes("注意：") || trimmed.includes("残っているもの：");
        shell.notify(trimmed, undefined, persist ? { persist: true } : undefined);
      } else {
        shell.fail(trimmed);
      }
    },
    [shell],
  );
  const clearBlockedLock = useCallback((path: string) => {
    setBlockedLocks((current) => {
      if (!(path in current)) return current;
      const copy = { ...current };
      delete copy[path];
      return copy;
    });
  }, []);
  const othersBusy = useCallback(
    () => busyRef.current || cloneRef.current || settingsRef.current || panelConfirmRef.current,
    [],
  );

  /** 操作の結果として届いた一覧を置く（それより前に読み始めた一覧は捨てる）。 */
  const showRegistry = useCallback((next: ProjectSyncRegistry) => {
    listGeneration.current += 1;
    setRegistry(next);
    setListError(null);
  }, []);

  const loadList = useCallback(async () => {
    const ticket = ++listGeneration.current;
    try {
      const next = await api.projectSyncProjects();
      if (ticket !== listGeneration.current) return;
      setRegistry(next);
      setListError(null);
    } catch (err) {
      if (ticket === listGeneration.current) setListError(errorText(err));
    }
  }, []);

  /** 一覧を読み直し、`keep` を結果の文として残す（読み直しで結果の文を消さない）。 */
  const reload = useCallback(async (keep?: string, ok = true) => {
    await loadList();
    if (keep !== undefined) say(keep, ok);
  }, [loadList, say]);

  const refreshSync = useCallback(async () => {
    const reading = syncReading.current;
    if (reading.running) {
      reading.again = true;
      return;
    }
    reading.running = true;
    try {
      do {
        reading.again = false;
        try {
          const fetched = await api.projectSyncSyncStatus();
          if (!mounted.current) return;
          // 行がロックで止まらなくなったら（同期済みに戻った・競合などで止まった）、「ロックで送れません」などロックの知らせを消す
          // （エンジンの一覧からも消す。OS の通知は出さない種類なので、出し直しも無い）。
          const settledLocks = new Set(settledLockNoticeIds(fetched.notices, fetched.projects));
          for (const id of settledLocks) {
            if (dismissedLockNotices.current.has(id)) continue;
            dismissedLockNotices.current.add(id);
            api.projectSyncDismiss(id).catch(() => dismissedLockNotices.current.delete(id));
          }
          const next = settledLocks.size ? { ...fetched, notices: fetched.notices.filter((notice) => !settledLocks.has(notice.id)) } : fetched;
          setSnap(next);
          setSyncError(null);
          const previousStates = lastStates.current;
          setBlockedLocks((current) => {
            if (!Object.keys(current).length) return current;
            let changed = false;
            const copy = { ...current };
            for (const item of next.projects) {
              const blocked = copy[item.path];
              if (!blocked) continue;
              const live = liveStatusLock(item);
              if (BLOCKED_LOCK_ENDS.has(item.state) || item.waiting_launch) {
                // Unity が開いた・起動待ちに入った・止まった：ボタンの出番は終わり。
                delete copy[item.path];
                changed = true;
              } else if (live) {
                // いまのロックが読めている：新しいほうに置き換える（引き継ぎの oid も新しくなる）。
                if (
                  live.lock_owner !== blocked.lock_owner ||
                  live.lock_heartbeat_at !== blocked.lock_heartbeat_at ||
                  live.lock_stale !== blocked.lock_stale ||
                  live.lock_oid !== blocked.lock_oid
                ) {
                  copy[item.path] = live;
                  changed = true;
                }
              } else if (item.state === "idle" && previousStates.get(item.path) === "locked") {
                // ロック待ちから同期済みになった：このPCがロックを取って送れたので、相手はもう持っていない。
                delete copy[item.path];
                changed = true;
              }
              // 同期済みのまま（定期の取得だけ）では、相手のロックが外れたかは分からないので残す。
              // 外れていても「相手の終了を待って自動で開く」はすぐ起動し、引き継ぎはエンジンが断る。
            }
            return changed ? copy : current;
          });
          const need = needsRelist(lastStates.current, next.projects, registryRef.current?.projects ?? null, settled.current);
          lastStates.current = new Map(next.projects.map((status) => [status.path, status.state]));
          if (need && !relisting.current) {
            relisting.current = true;
            try {
              await loadList();
            } finally {
              relisting.current = false;
            }
          }
        } catch (err) {
          if (mounted.current) setSyncError(errorText(err));
        }
      } while (reading.again && mounted.current);
    } finally {
      reading.running = false;
    }
  }, [loadList]);

  const onboard = useOnboard({ say, reload, refreshSync: () => void refreshSync(), blocked: othersBusy });
  const closeOnboard = onboard.close;

  // 取り込みの確認の「登録の欄を開く」。ダイアログを閉じてから同じタブ上の「サーバーに登録」の欄へ移り、最初の入力欄に合わせる。
  const openRegistration = useCallback(() => {
    closeOnboard();
    const heading = document.getElementById("project-sync-register");
    if (!heading) {
      say("「サーバーに登録」の欄が見つかりません。プロジェクト同期のタブの上のほうを確認してください。", false);
      return;
    }
    const section = anchorTarget(heading);
    const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    section.scrollIntoView?.({ behavior: reduced ? "auto" : "smooth", block: "start" });
    const field = section.querySelector<HTMLElement>("input:not([disabled]), button:not([disabled])");
    field?.focus?.({ preventScroll: true });
  }, [closeOnboard, say]);

  // 画面を開いている間だけ、数秒ごとに状態を読む。知らせ・詳細進捗が届いたらすぐ反映する。
  useEffect(() => {
    mounted.current = true;
    void loadList();
    void refreshSync();
    void api.projectSyncProgress()
      .then((items) => {
        if (mounted.current && items.length > 0) {
          setProgressMap(seedProjectSyncProgress(items));
        }
      })
      .catch(() => {});
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void refreshSync();
    }, PROJECT_SYNC_POLL_MS);
    const stop = api.onProjectSyncNotice(() => { void refreshSync(); });
    const stopProgress = api.onProjectSyncProgress((ev) => {
      if (mounted.current) {
        setProgressMap((current) => applyProjectSyncProgress(current, ev));
      }
    });
    return () => {
      mounted.current = false;
      window.clearInterval(timer);
      stop();
      stopProgress();
    };
  }, [loadList, refreshSync]);

  // スイッチがオンの行を先頭にし、それぞれの中ではエンジンの順序を保つ。
  const rows = useMemo(() => {
    const projects = registry?.projects ?? [];
    return [...projects.filter((row) => row.enabled), ...projects.filter((row) => !row.enabled)];
  }, [registry]);
  const statuses = useMemo(() => snap?.projects ?? [], [snap]);
  const statusOf = useMemo(() => new Map(statuses.map((status) => [status.path, status])), [statuses]);
  const focusedIndex = focus ? rows.findIndex((row) => row.path === focus) : -1;

  // 知らせなどから開かれた行を見せる。
  useEffect(() => {
    if (focusedIndex < 0) return;
    const node = document.getElementById(`project-sync-row-${focusedIndex}`);
    node?.scrollIntoView?.({ block: "center" });
    node?.focus?.({ preventScroll: true });
    // 同じ行き先がもう一度届いたとき（`focusRequest` が進んだとき）も見せ直す。
  }, [focusedIndex, focusRequest]);

  /** ほかの操作（取り込みとその確認のダイアログを含む）が動いているか。 */
  const anyBusyNow = () => othersBusy() || onboard.isBusy();

  // 知らせ（「この行を表示」）から開かれた行が競合で止まっているときは、その画面を開く。
  // 一度開いたかの印は、開かれ方ごとの値（行のパスと、同じ行き先が届いた回数）で持ち、行から離れたら消す
  // （同じ行をもう一度開いたときも、同じ行の通知を続けて押したときも、また開く）。
  const focusState = focus ? statusOf.get(focus)?.state : undefined;
  const focusKey = focus ? `${focusRequest}\n${focus}` : null;
  useEffect(() => {
    if (!focus || focusKey === null) {
      focusHandled.current = null;
      return;
    }
    if (focusState === undefined || focusHandled.current === focusKey) return;
    focusHandled.current = focusKey;
    if (focusState === "paused-conflict" && !anyBusyNow()) setPanel({ kind: "conflict", path: focus });
  }, [focus, focusKey, focusState]);

  const begin = (path: string, text: string) => {
    if (anyBusyNow()) return false;
    busyRef.current = true;
    setRowBusy({ path, text });
    return true;
  };
  const end = () => {
    busyRef.current = false;
    setRowBusy(null);
  };
  /** 行のボタンから始める操作。ほかの操作が動いていて始められないときは、黙らずにそう書く。 */
  const beginRow = (path: string, text: string) => {
    if (begin(path, text)) return true;
    say(BUSY_RETRY, false);
    return false;
  };

  async function switchOn(row: ProjectSyncRow) {
    if (!begin(row.path, SWITCHING_ON)) return;
    try {
      const payload = await api.projectSyncSwitchOn(row.path);
      showRegistry(payload.registry);
      say(payload.result.message);
    } catch (err) {
      say(errorText(err), false);
    } finally {
      end();
      void refreshSync();
    }
  }

  async function runSwitchOff(path: string, mode: "ask" | "push" | "keep") {
    const text = mode === "push" ? "送信しています。終わるまで待ってください…" : "オフにしています（実行中の同期は終わるまで待ちます）…";
    if (!begin(path, text)) return;
    setSwitchOffBusy(text);
    try {
      const payload = await api.projectSyncSwitchOff(path, mode);
      showRegistry(payload.registry);
      const result = payload.result;
      if (result.state === "choose" || result.state === "failed") {
        setSwitchOff({ ...result, path: result.path || path });
      } else {
        setSwitchOff(null);
        say(result.message);
      }
    } catch (err) {
      say(errorText(err), false);
    } finally {
      setSwitchOffBusy("");
      end();
      void refreshSync();
    }
  }

  async function switchOffAsk(row: ProjectSyncRow) {
    if (anyBusyNow()) return;
    if (!await confirmAction(`「${row.name}」の同期をオフにします。${SWITCH_OFF_NOTE}`)) return;
    await runSwitchOff(row.path, "ask");
  }

  async function remove(row: ProjectSyncRow) {
    if (anyBusyNow()) return;
    if (!await confirmAction(`「${row.name}」を一覧の設定から外します。外しても、フォルダと .git、サーバーのデータは残ります。`)) return;
    if (!begin(row.path, "一覧の設定から外しています…")) return;
    try {
      const report = await api.projectSyncRemove(row.path);
      showRegistry(report.registry);
      say(report.message);
    } catch (err) {
      say(errorText(err), false);
    } finally {
      end();
      void refreshSync();
    }
  }

  async function add() {
    if (anyBusyNow()) return;
    let folder: string | null;
    try {
      folder = await api.projectSyncChooseFolder("同期に使うフォルダを選ぶ");
    } catch (err) {
      say(errorText(err), false);
      return;
    }
    if (!folder) return;
    if (!begin(folder, "追加しています…")) return;
    try {
      const report = await api.projectSyncAdd(folder);
      showRegistry(report.registry);
      say(report.message);
    } catch (err) {
      say(errorText(err), false);
    } finally {
      end();
    }
  }

  async function relocate(row: ProjectSyncRow) {
    if (anyBusyNow()) return;
    let folder: string | null;
    try {
      folder = await api.projectSyncChooseFolder(`「${row.name}」の新しい場所を選ぶ`);
    } catch (err) {
      say(errorText(err), false);
      return;
    }
    if (!folder) return;
    if (!await confirmAction(`「${row.name}」の新しい場所として、次のフォルダを記録します。同じプロジェクトか（サーバーの場所とプロジェクトの ID）を確認してから記録し、ファイルは移動も削除もしません。\n${folder}`)) return;
    if (!begin(row.path, "新しい場所を確認しています…")) return;
    try {
      const payload = await api.projectSyncRelocate(row.path, folder);
      showRegistry(payload.registry);
      say(payload.result.message);
    } catch (err) {
      say(errorText(err), false);
    } finally {
      end();
      void refreshSync();
    }
  }

  async function abandon(row: ProjectSyncRow) {
    if (anyBusyNow()) return;
    if (!await confirmAction(`「${row.name}」の途中の取り込みをやめます。作ったもの（.git など）は消さずに残します。`)) return;
    // 確認の間に始まったほかの操作とは重ねない。やめている間（Git とサーバーのロックの解放）は全部待つ。
    if (!begin(row.path, "取り込みをやめています…")) return;
    try {
      const report = await api.projectSyncOnboardAbandon(row.path);
      if (onboard.openPath() === row.path) onboard.close();
      await reload(reportText(report));
    } catch (err) {
      say(errorText(err), false);
    } finally {
      end();
      void refreshSync();
    }
  }

  function openFolder(path: string) {
    api.projectSyncOpenFolder(path).catch((err: unknown) => say(errorText(err), false));
  }

  async function launch(row: ProjectSyncRow) {
    if (!beginRow(row.path, LAUNCH_WAIT_TEXT)) return;
    try {
      const outcome = await api.projectSyncLaunchUnity(row.path);
      if (!outcome.launched && outcome.lock_owner) {
        setBlockedLocks((current) => ({
          ...current,
          [row.path]: {
            lock_owner: outcome.lock_owner!,
            lock_heartbeat_at: outcome.lock_heartbeat_at ?? null,
            lock_stale: Boolean(outcome.lock_stale),
            lock_oid: outcome.lock_oid ?? null,
          },
        }));
      } else {
        clearBlockedLock(row.path);
      }
      say(launchText(outcome), outcome.launched);
    } catch (err) {
      say(`Unity は起動していません。${localTimesInText(errorText(err))}`, false);
    } finally {
      end();
      void refreshSync();
    }
  }

  async function startWaitLaunch(row: ProjectSyncRow) {
    if (!beginRow(row.path, "起動待ちを始めています…")) return;
    try {
      await api.projectSyncStartWaitLaunch(row.path);
      clearBlockedLock(row.path);
      say("相手の PC の終了を待っています。終わり次第、自動で同期して Unity を開きます。");
    } catch (err) {
      say(errorText(err), false);
    } finally {
      end();
      void refreshSync();
    }
  }

  async function cancelWaitLaunch(row: ProjectSyncRow) {
    if (!beginRow(row.path, "起動待ちをやめています…")) return;
    try {
      await api.projectSyncCancelWaitLaunch(row.path);
      say("起動待ちをやめました。");
    } catch (err) {
      say(errorText(err), false);
    } finally {
      end();
      void refreshSync();
    }
  }

  async function takeoverLock(row: ProjectSyncRow, observedOid: string, owner: string, heartbeatAt: string | null) {
    if (anyBusyNow()) {
      say(BUSY_RETRY, false);
      return;
    }
    const timeText = heartbeatAt ? `（最後の応答：${formatLocalTime(heartbeatAt)}）` : "";
    const confirmed = await confirmAction(
      `「${row.name}」のロックを ${owner}${timeText} から引き継ぎます。\n${owner} で Unity が確実に閉じていることを確認した場合だけ実行してください（自動では奪いません）。`,
    );
    if (!confirmed) return;
    if (!beginRow(row.path, "ロックを引き継いでいます…")) return;
    try {
      const lock = await api.projectSyncTakeoverLock(row.path, observedOid);
      clearBlockedLock(row.path);
      say(lock.message || `${owner} のロックを引き継ぎました。`);
    } catch (err) {
      // 見たロックはもう当てにならない（外れた・変わった・まだ応答がある）。ボタンを下げ、確かめ直し方を書く。
      clearBlockedLock(row.path);
      say(`${localTimesInText(errorText(err))}\n「同期してから Unity を開く」をもう一度押すと、現在のロックを再確認します。`, false);
    } finally {
      end();
      void refreshSync();
    }
  }

  async function acknowledgeLockLost(row: ProjectSyncRow) {
    if (anyBusyNow()) {
      say(BUSY_RETRY, false);
      return;
    }
    const confirmed = await confirmAction(
      `「${row.name}」の同期を再開します。\nUnity を開いている間に別の PC にロックが移ったため、この PC の変更はローカルに保持しています。再開するとサーバーと比べ直し、同じファイルを両方が変えていた場合は競合の解決画面が出ます。`,
    );
    if (!confirmed) return;
    if (!beginRow(row.path, "同期を再開しています…")) return;
    try {
      await api.projectSyncAcknowledgeLockLost(row.path);
      clearBlockedLock(row.path);
      say("確認を受け付けました。同期を再開します。");
    } catch (err) {
      say(errorText(err), false);
    } finally {
      end();
      void refreshSync();
    }
  }

  const loadServer = useCallback(async (quiet = false) => {
    setServerLoading(true);
    try {
      setServer(await api.projectSyncServerProjects());
      setServerError(null);
    } catch (err) {
      if (quiet) {
        say(`サーバーの一覧を再読み込みできませんでした: ${errorText(err)}`, false);
      } else {
        setServerError(errorText(err));
      }
    } finally {
      setServerLoading(false);
    }
  }, [say]);

  async function clone(repoName: string, dest: string, fromPanel = false) {
    if (anyBusyNow()) return;
    cloneRef.current = true;
    setCloneBusy(CLONING);
    if (fromPanel) onboard.setBusy(true, CLONING);
    try {
      const outcome = await api.projectSyncClone(repoName, dest || null);
      setCloneResult(outcome);
      if (fromPanel) {
        onboard.setBusy(false);
        onboard.close();
      }
      await reload(
        [outcome.message, outcome.registry_note, ...(outcome.warnings ?? []).map((warning) => `注意：${warning}`)].filter(Boolean).join("\n"),
        outcome.status === "done",
      );
      await loadServer(true);
      void refreshSync();
    } catch (err) {
      say(errorText(err), false);
    } finally {
      if (fromPanel && onboard.isBusy()) onboard.setBusy(false);
      cloneRef.current = false;
      setCloneBusy("");
    }
  }

  function dismiss(id: number | null) {
    api.projectSyncDismiss(id).then(() => refreshSync(), (err: unknown) => say(errorText(err), false));
  }

  const actions: ProjectSyncRowActions = {
    onSwitch: (row, on) => void (on ? switchOn(row) : switchOffAsk(row)),
    onOnboard: (row, inPlace) => void onboard.open(row.path, null, false, inPlace),
    onAbandon: (row) => void abandon(row),
    onRelocate: (row) => void relocate(row),
    onRemove: (row) => void remove(row),
    onOpenFolder: (row) => openFolder(row.path),
    onLaunch: (row) => void launch(row),
    onWaitLaunch: (row) => void startWaitLaunch(row),
    onCancelWaitLaunch: (row) => void cancelWaitLaunch(row),
    onTakeoverLock: (row, observedOid, owner, heartbeatAt) => void takeoverLock(row, observedOid, owner, heartbeatAt),
    onAcknowledgeLockLost: (row) => void acknowledgeLockLost(row),
    onConflict: (row) => openPanel("conflict", row),
    onRecover: (row) => openPanel("recover", row),
    onHistory: (row) => openPanel("history", row),
    onNameRepair: (row) => openPanel("names", row),
  };

  function openPanel(kind: ResolvePanel["kind"], row: ProjectSyncRow) {
    if (anyBusyNow()) return;
    setPanel({ kind, path: row.path });
  }

  /** 画面の確認のダイアログ。出している間は、ほかの操作を始めさせない。 */
  async function confirmPanel(text: string): Promise<boolean> {
    if (anyBusyNow()) return false;
    panelConfirmRef.current = true;
    setPanelConfirming(true);
    try {
      return await confirmAction(text);
    } finally {
      panelConfirmRef.current = false;
      setPanelConfirming(false);
    }
  }

  const resolveDeps: ProjectSyncResolveDeps = {
    begin,
    end,
    say,
    refreshSync: () => void refreshSync(),
    isBusy: anyBusyNow,
    confirm: confirmPanel,
  };

  /** 同期の設定の保存を始めてよいか（始めるならほかの操作を止める）。 */
  const beginSettings = () => {
    if (anyBusyNow()) return false;
    settingsRef.current = true;
    setSettingsBusy(true);
    return true;
  };
  const endSettings = () => {
    settingsRef.current = false;
    setSettingsBusy(false);
  };

  const anyBusy = Boolean(rowBusy) || onboard.busy || Boolean(cloneBusy) || settingsBusy || panelConfirming;
  // 取り込みの画面の中の操作（取り込み自身と clone）を除いた、ほかの操作。
  const othersBusyNow = Boolean(rowBusy) || settingsBusy || panelConfirming;

  function renderPanel(open: ResolvePanel) {
    const name = rows.find((row) => row.path === open.path)?.name ?? open.path;
    const key = `${open.kind}:${open.path}`;
    const props = { path: open.path, name, busy: anyBusy, deps: resolveDeps, onClose: closePanel };
    if (open.kind === "conflict") {
      return <ProjectSyncConflict key={key} {...props} liveProgress={progressForOperation(progressMap, "conflict_apply", open.path)} />;
    }
    if (open.kind === "names") {
      return <ProjectSyncNameRepair key={key} {...props} />;
    }
    if (open.kind === "recover") {
      return <ProjectSyncRecover key={key} {...props} liveProgress={progressForOperation(progressMap, "recover", open.path)} />;
    }
    return <ProjectSyncHistory key={key} {...props} state={statusOf.get(open.path)?.state ?? ""} liveProgress={progressForOperation(progressMap, "restore", open.path)} />;
  }
  const switchOffRow = switchOff ? rows.find((row) => row.path === switchOff.path) : undefined;
  const summary = snap ? `${snap.label}。${snap.detail}` : "読み込み中…";
  const listNotes = [registry?.message, ...(registry?.warnings ?? []).map((warning) => `注意：${warning}`)].filter(Boolean) as string[];

  return (
    <>
      <section className="settings-section" aria-labelledby="project-sync-projects-title" aria-busy={anyBusy || undefined}>
        <header className="project-sync-section-head">
          <div className="project-sync-section-copy">
            <h2 id="project-sync-projects-title">プロジェクト</h2>
            <p>
              ALCOM / VCC の一覧と、手動で追加したフォルダです。スイッチをオンにしたプロジェクトは、{productName} が動いている間、変更を見つけて自動で送り、定期的に取得します（終了すると止まります。「バックグラウンドで動作」がオンなら、ウィンドウを閉じても続きます）。Unity が開いている間は何もしません。
            </p>
          </div>
          <div className="button-row project-sync-section-actions">
            <button className="button secondary" type="button" id="project-sync-add" disabled={anyBusy} onClick={() => void add()}>
              フォルダを追加…
            </button>
            <button className="button secondary" type="button" id="project-sync-reload" disabled={anyBusy} onClick={() => void reload()}>
              一覧を再読み込み
            </button>
          </div>
        </header>
        <p className="meta project-sync-unity-note" id="project-sync-unity-note">
          プロジェクト画面の「開く」は、開く前に同期しません。同期してから開くときは、この一覧の「同期してから Unity を開く」を使ってください。
        </p>
        {closeStopsSync(snap, rows) && (
          <div className="project-sync-close-note" id="project-sync-close-note">
            <p className="note-strong">{closeStopsSyncNote()}</p>
            <SettingsLink section="settings-startup">起動と常駐の設定を開く</SettingsLink>
          </div>
        )}
        {snap?.startError && (
          <p className="note-strong error-text" role="alert" id="project-sync-start-error">{`同期を始められませんでした。${snap.startError}`}</p>
        )}
        <p className="project-sync-summary-bar" id="project-sync-status" role="status" aria-live="polite">{summary}</p>
        {syncError && <p className="note-strong error-text">{syncError}</p>}
        {listError && <p className="note-strong error-text" role="alert">{listError}</p>}
        {listNotes.map((line) => <p key={line} className="meta">{line}</p>)}
        {switchOff && (
          <ProjectSyncSwitchOffPanel
            result={switchOff}
            name={switchOffRow?.name ?? switchOff.path}
            busyText={switchOffBusy}
            disabled={anyBusy}
            liveProgress={progressForOperation(progressMap, "switch_off", switchOff.path)}
            onPush={() => void runSwitchOff(switchOff.path, "push")}
            onKeep={() => void runSwitchOff(switchOff.path, "keep")}
            onCancel={() => {
              if (switchOffBusy || anyBusyNow()) return;
              setSwitchOff(null);
              say("オンのままです。");
            }}
          />
        )}
        <ProjectSyncOnboardPanel
          onboard={onboard}
          cloneBusy={Boolean(cloneBusy)}
          disabled={othersBusyNow}
          liveProgress={
            progressForOperation(progressMap, "onboard", onboard.path)
            ?? progressForOperation(progressMap, "clone", onboard.dest.trim() || onboard.view?.suggested_dest)
          }
          onOpenRegistration={openRegistration}
          onClone={() => {
            const taken = onboard.view?.plan.name_taken;
            if (!taken || !onboard.view) return;
            void clone(taken.name, onboard.dest.trim() || onboard.view.suggested_dest, true);
          }}
        />
        {panel && renderPanel(panel)}
        <ul className="project-sync-list" id="project-sync-projects" aria-label="同期するプロジェクト">
          {registry && rows.length === 0 && (
            <li className="meta">プロジェクトはありません。フォルダを追加するか、ALCOM の一覧を確認してください。</li>
          )}
          {rows.map((row, index) => {
            const rowProgress = progressForRow(progressMap, row.path, row.normalized_path);
            return (
              <ProjectSyncRowItem
                key={row.normalized_path || row.path}
                row={row}
                status={statusOf.get(row.path)}
                blockedLock={blockedLocks[row.path]}
                index={index}
                busy={anyBusy}
                busyText={rowBusy?.path === row.path ? rowBusy.text : null}
                liveProgress={rowProgress.foreground}
                bgProgress={rowProgress.background}
                focused={index === focusedIndex}
                actions={actions}
              />
            );
          })}
        </ul>
        <p className="meta project-sync-list-footnote">追加してもスイッチはオフです。外してもフォルダと .git は残ります。</p>
      </section>

      <ProjectSyncNotices notices={snap?.notices ?? []} rows={rows} statuses={statuses} onDismiss={dismiss} />

      <ProjectSyncServer
        view={server}
        loadError={serverError}
        loading={serverLoading}
        cloneBusy={cloneBusy}
        cloneResult={cloneResult}
        disabled={anyBusy}
        liveProgress={cloneBusy ? progressForOperation(progressMap, "clone") : null}
        onLoad={() => void loadServer(false)}
        onClone={(repoName, dest) => void clone(repoName, dest)}
        onOpenFolder={openFolder}
        onError={(text) => say(text, false)}
      />

      <ProjectSyncEngineSettings disabled={anyBusy && !settingsBusy} begin={beginSettings} end={endSettings} />
    </>
  );
}
