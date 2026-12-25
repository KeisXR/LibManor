import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, chooseFolder, isTauri, listenLocalHistoryChanged } from "../api";
import { useOptionalShell } from "../App";
import { HistoryRegistryError } from "../components/HistoryRegistryError";
import { BackupWarning } from "../components/BackupRecoveryNotice";
import { LocalHistoryTimeline } from "../components/LocalHistoryTimeline";
import { SettingRow } from "../components/SettingRow";
import { SettingsLink } from "../components/SettingsLink";
import { productName } from "../desktopProduct";
import {
  formatHistoryDate,
  historyReasonLabel,
  normalizeHistoryPathKey,
  trackingStateLabel,
  type ImportLedgerEntry,
  type LocalHistoryStatus,
  type LocalHistoryStoreSummary,
  type LocalHistoryUnreadableStore,
  type TrackedProjectRecord,
} from "../localHistory";
import type { UnityProject } from "../types";
import { ProgressTrack, errorText } from "../ui";
import { PROJECT_KIND_LABEL, projectDetailHref } from "../unityProjects";

interface ProjectHistoryRow {
  key: string;
  name: string;
  projectPath: string | null;
  project: UnityProject | null;
  tracked: TrackedProjectRecord | null;
  store: LocalHistoryStoreSummary | null;
}

/**
 * プロジェクト横断の「改変履歴（試験的）」一覧画面（案A: プロジェクト詳細タブと併用）。
 * どのプロジェクトが自動記録中・一時停止中・再紐付け待ち・未開始かを一覧でき、
 * 詳細を開いて開始・一時停止・再開・再紐付け・別フォルダ復元を行える。
 */
export function LocalHistoryPage({ focus }: { focus?: string } = {}) {
  const shell = useOptionalShell();
  const shellRef = useRef(shell);
  shellRef.current = shell;

  const [status, setStatus] = useState<LocalHistoryStatus | null>(null);
  const [projects, setProjects] = useState<UnityProject[]>([]);
  const [tracked, setTracked] = useState<TrackedProjectRecord[]>([]);
  const [unresolvedImports, setUnresolvedImports] = useState<ImportLedgerEntry[]>([]);
  const [stores, setStores] = useState<LocalHistoryStoreSummary[]>([]);
  const [unreadableStores, setUnreadableStores] = useState<LocalHistoryUnreadableStore[]>([]);
  const [selectedKey, setSelectedKey] = useState<string | null>(focus ? "tracked:" + focus : null);
  useEffect(() => {
    setSelectedKey(focus ? "tracked:" + focus : null);
  }, [focus]);

  const openProjectRow = useCallback((row: ProjectHistoryRow) => {
    setSelectedKey(row.key);
    if (row.tracked?.trackingId) {
      const targetHash = `#/local-history/item/${encodeURIComponent(row.tracked.trackingId)}`;
      if (window.location.hash !== targetHash) window.location.hash = targetHash;
    }
  }, []);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [customFolderPath, setCustomFolderPath] = useState<string | null>(null);
  const [manualPath, setManualPath] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const [localNotice, setLocalNotice] = useState<string | null>(null);

  const reportError = useCallback((msg: string) => {
    setLocalError(msg);
    shellRef.current?.fail(msg);
  }, []);

  const reportNotice = useCallback((msg: string, persist = false) => {
    setLocalNotice(msg);
    shellRef.current?.notify(msg, undefined, persist ? { persist: true } : undefined);
  }, []);

  const loadId = useRef(0);
  const [scan, setScan] = useState<{ done: number; total: number } | null>({ done: 0, total: 0 });
  const [registryError, setRegistryError] = useState("");
  const [registryReady, setRegistryReady] = useState(false);
  const loadAll = useCallback(async () => {
    const id = ++loadId.current;
    const current = () => loadId.current === id;
    setScan({ done: 0, total: 0 });
    setLocalError(null);
    let scanning = true;
    // Render each source as it arrives. Preserve the previous rows while refreshing.
    const tasks = [
      api.localHistoryStatus().then((st) => { if (current()) setStatus(st); }),
      api.localHistoryStores(([done, total, store]) => {
        if (!current() || !scanning) return;
        setScan({ done, total });
        if (store) setStores((old) => [...old.filter((s) => s.storePath !== store.storePath), store]);
      }).then((reply) => {
        scanning = false;
        if (!current()) return;
        setStores(reply.stores);
        setUnreadableStores(reply.unreadableStores);
        setScan({ done: 0, total: 0 });
      }),
      api.localHistoryTrackedProjects().then((reply) => {
        if (!current()) return;
        setTracked(reply.projects);
        setUnresolvedImports(reply.unresolvedImports);
        setRegistryError("");
        setRegistryReady(true);
      }).catch((err) => {
        if (!current()) return;
        setTracked([]);
        setUnresolvedImports([]);
        setRegistryReady(false);
        setRegistryError(errorText(err));
      }),
      api.unityProjects().then((list) => { if (current()) setProjects(list.projects); }),
    ];
    const results = await Promise.allSettled(tasks);
    if (!current()) return;
    scanning = false;
    setScan(null);
    const failed = results.find((r) => r.status === "rejected");
    if (failed?.status === "rejected") reportError(errorText(failed.reason));
  }, [reportError]);

  useEffect(() => {
    void loadAll();
    let alive = true;
    const stop = listenLocalHistoryChanged(() => { if (alive) void loadAll(); });
    return () => {
      alive = false;
      ++loadId.current;
      void stop.then((unlisten) => unlisten());
    };
  }, [loadAll]);

  const { registeredRows, standaloneRows } = useMemo(() => {
    const storeByStorePath = new Map<string, LocalHistoryStoreSummary>();
    const storeBySourcePath = new Map<string, LocalHistoryStoreSummary>();
    for (const s of stores) {
      storeByStorePath.set(normalizeHistoryPathKey(s.storePath), s);
      const srcKey = normalizeHistoryPathKey(s.sourcePath);
      if (srcKey && !storeBySourcePath.has(srcKey)) storeBySourcePath.set(srcKey, s);
    }
    const trackedByPath = new Map<string, TrackedProjectRecord>();
    for (const t of tracked) {
      trackedByPath.set(normalizeHistoryPathKey(t.projectPath), t);
    }

    const matchedStorePaths = new Set<string>();
    const matchedTrackedIds = new Set<string>();
    const registered: ProjectHistoryRow[] = [];

    for (const proj of projects) {
      const key = normalizeHistoryPathKey(proj.path);
      const t = trackedByPath.get(key) ?? null;
      const matched =
        (t?.storePath ? storeByStorePath.get(normalizeHistoryPathKey(t.storePath)) : storeBySourcePath.get(key)) ?? null;
      if (proj.hidden && !matched && !t) continue;
      if (matched) matchedStorePaths.add(matched.storePath);
      if (t) matchedTrackedIds.add(t.trackingId);
      registered.push({
        key: `project:${proj.id}`,
        name: proj.name,
        projectPath: proj.path,
        project: proj,
        tracked: t,
        store: matched,
      });
    }

    const stateOrder = (row: ProjectHistoryRow): number => {
      switch (row.tracked?.state) {
        case "needs_relink":
          return 0;
        case "initializing":
          return 1;
        case "active":
          return 2;
        case "paused":
          return 3;
        default:
          return row.store ? 4 : 5;
      }
    };
    registered.sort((a, b) => {
      const diff = stateOrder(a) - stateOrder(b);
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name, "ja");
    });

    const standalone: ProjectHistoryRow[] = [];
    for (const t of tracked) {
      if (matchedTrackedIds.has(t.trackingId)) continue;
      const matched = t.storePath
        ? storeByStorePath.get(normalizeHistoryPathKey(t.storePath)) ?? null
        : null;
      if (matched) matchedStorePaths.add(matched.storePath);
      standalone.push({
        key: `tracked:${t.trackingId}`,
        name: t.displayName,
        projectPath: t.projectPath,
        project: null,
        tracked: t,
        store: matched,
      });
    }
    for (const s of stores) {
      if (matchedStorePaths.has(s.storePath)) continue;
      standalone.push({
        key: `store:${s.storePath}`,
        name: s.displayName,
        projectPath: s.sourcePath,
        project: null,
        tracked: null,
        store: s,
      });
    }

    return { registeredRows: registered, standaloneRows: standalone };
  }, [projects, stores, tracked]);

  const allRows = useMemo(
    () => [...registeredRows, ...standaloneRows],
    [registeredRows, standaloneRows],
  );
  // A streamed store can become a registered row after the Unity list arrives.
  const selectedRow = useMemo(() => {
    if (!selectedKey) return null;
    return allRows.find((r) => r.key === selectedKey ||
      (r.tracked && selectedKey === "tracked:" + r.tracked.trackingId) ||
      (r.store && selectedKey === "store:" + r.store.storePath)) ?? null;
  }, [allRows, selectedKey]);

  async function quickStateToggle(row: ProjectHistoryRow, action: "pause" | "resume") {
    if (!row.tracked) return;
    setBusyKey(row.key);
    setLocalError(null);
    try {
      await api.localHistorySetProjectState(row.tracked.trackingId, action);
      reportNotice(
        action === "pause"
          ? `「${row.name}」の自動記録を一時停止しました`
          : `「${row.name}」の自動記録を再開しました`,
      );
      await loadAll();
    } catch (err) {
      reportError(errorText(err));
      await loadAll();
    } finally {
      setBusyKey(null);
    }
  }

  async function pickFolderToSetup() {
    if (!isTauri()) {
      reportNotice("ブラウザ見本では OS のフォルダ選択を開けません。下の「プロジェクト一覧にないフォルダを指定」を使ってください。");
      return;
    }
    const picked = await chooseFolder("改変履歴を開始する Unity プロジェクトフォルダを選択");
    if (!picked) return;
    setCustomFolderPath(picked);
  }

  // ---- 一覧外フォルダの初回設定・タイムライン ----
  if (customFolderPath && registryReady) {
    const norm = normalizeHistoryPathKey(customFolderPath);
    const matchedTracked = tracked.find((t) => normalizeHistoryPathKey(t.projectPath) === norm) ?? null;
    const matchedStore =
      (matchedTracked?.storePath
        ? stores.find((s) => normalizeHistoryPathKey(s.storePath) === normalizeHistoryPathKey(matchedTracked.storePath))
        : stores.find((s) => normalizeHistoryPathKey(s.sourcePath) === norm)) ??
      null;
    const folderName = customFolderPath.split(/[\\/]/).filter(Boolean).pop() ?? "Unity プロジェクト";
    const rowAlerts = unresolvedImports.filter(
      (e) => normalizeHistoryPathKey(e.projectPath) === norm,
    );
    return (
      <section className="import-page local-history-page">
        <p className="back-link-row">
          <button
            className="button back-link"
            type="button"
            onClick={() => setCustomFolderPath(null)}
          >
            改変履歴一覧へ戻る
          </button>
        </p>
        <div className="page-head">
          <div>
            <h1>
              {folderName} の改変履歴 <span className="badge">試験的</span>
            </h1>
            <p className="meta">選択した Unity プロジェクトフォルダ</p>
          </div>
        </div>
        <LocalHistoryTimeline
          key={customFolderPath}
          projectName={folderName}
          projectPath={customFolderPath}
          storePath={matchedStore?.storePath ?? null}
          trackedRecord={matchedTracked}
          unresolvedImports={rowAlerts}
          onStoresChanged={() => void loadAll()}
        />
      </section>
    );
  }

  // ---- 選択中プロジェクトの詳細（タイムライン） ----
  if (selectedRow && registryReady) {
    const norm = normalizeHistoryPathKey(selectedRow.projectPath);
    const rowAlerts = unresolvedImports.filter(
      (e) =>
        (selectedRow.tracked && e.trackingId === selectedRow.tracked.trackingId) ||
        (norm && normalizeHistoryPathKey(e.projectPath) === norm),
    );
    return (
      <section className="import-page local-history-page">
        <p className="back-link-row">
          <button
            className="button back-link"
            type="button"
            onClick={() => {
              if (focus || window.location.hash.startsWith("#/local-history/item/")) {
                window.location.hash = "#/local-history";
              }
              setSelectedKey(null);
            }}
          >
            改変履歴一覧へ戻る
          </button>
        </p>
        <div className="page-head">
          <div>
            <h1>
              {selectedRow.name} の改変履歴 <span className="badge">試験的</span>
            </h1>
            <p className="meta">
              {selectedRow.project
                ? `${PROJECT_KIND_LABEL[selectedRow.project.kind]}${selectedRow.project.version ? `・Unity ${selectedRow.project.version}` : ""}`
                : "保存済み履歴"}
            </p>
          </div>
          {selectedRow.project && (
            <a className="button secondary" href={projectDetailHref(selectedRow.project.id)}>
              プロジェクト詳細を開く
            </a>
          )}
        </div>

        <LocalHistoryTimeline
          key={selectedKey}
          projectId={selectedRow.project?.id ?? null}
          projectName={selectedRow.name}
          projectPath={selectedRow.projectPath}
          storePath={selectedRow.store?.storePath ?? selectedRow.tracked?.storePath ?? null}
          trackedRecord={selectedRow.tracked}
          unresolvedImports={rowAlerts}
          unityRunning={selectedRow.project?.running === "open"}
          onStoresChanged={() => void loadAll()}
        />
      </section>
    );
  }

  // ---- プロジェクト横断一覧（既定ビュー） ----
  return (
    <section className="import-page local-history-page" aria-busy={busyKey !== null || undefined}>
      <div className="page-head">
        <div>
          <h1>
            改変履歴 <span className="badge">試験的</span>
          </h1>
          <p className="meta">
            記録を開始したプロジェクトを自動でバックアップし、選んだ時点を別フォルダへ復元できます。{" "}
            <SettingsLink section="settings-unity-history-root" className="text-link">バックアップ先の変更・一括移動</SettingsLink>
          </p>
        </div>
        <div className="row-actions">
          <button
            className="button secondary"
            type="button"
            disabled={busyKey !== null || !registryReady}
            onClick={() => void pickFolderToSetup()}
          >
            別のフォルダを選ぶ…
          </button>
          <button
            className="button secondary"
            type="button"
            disabled={busyKey !== null}
            onClick={() => void loadAll()}
          >
            一覧を更新
          </button>
        </div>
      </div>

      {scan && (
        <div className="project-sync-card">
          <p className="meta" role="status">
            {scan.total ? '履歴の保存先を確認中　' + scan.done + ' / ' + scan.total + ' 件' : 'プロジェクトと履歴を読み込み中…'}
          </p>
          <ProgressTrack current={scan.done} total={scan.total} label="履歴の読み込み" />
        </div>
      )}
      {unresolvedImports.length > 0 && (
        <div className="project-sync-card" role="alert">
          <p className="note-strong error-text">
            パッケージ導入の完了を確認できなかった記録が {unresolvedImports.length} 件あります。該当プロジェクトを開いて導入前の時点を確認・救出してください（自動再投入は行いません）。
          </p>
        </div>
      )}

      {registryError && (
        <HistoryRegistryError message={registryError} reload={loadAll} onRepaired={(msg) => reportNotice(msg, true)} />
      )}
      {localError && (
        <p className="note-strong error-text" role="alert">
          {localError}
        </p>
      )}
      {localNotice && (
        <p className="meta" role="status">
          {localNotice}
        </p>
      )}

      <div className="settings-sections">
        <section className="settings-section">
          <h2>プロジェクト別の改変履歴</h2>
          {registeredRows.length === 0 && scan ? null : registeredRows.length === 0 ? (
            <div className="project-sync-card">
              <p className="meta">
                登録済みの Unity プロジェクトがまだありません。「プロジェクト」画面でプロジェクトを追加するか、右上の「別のフォルダを選ぶ…」から履歴を開始できます。
              </p>
              <div className="row-actions">
                <a className="button secondary" href="#/projects">
                  プロジェクト画面を開く
                </a>
                <button
                  className="button primary"
                  type="button"
                  disabled={busyKey !== null || !registryReady}
                  onClick={() => void pickFolderToSetup()}
                >
                  プロジェクトフォルダを選ぶ…
                </button>
              </div>
            </div>
          ) : (
            <ul className="project-sync-list">
              {registeredRows.map((row) => {
                const running = row.project?.running === "open";
                const count = row.store?.livePoints ?? 0;
                const state = row.tracked?.state ?? "untracked";
                const rowBusy = busyKey === row.key;
                return (
                  <li key={row.key} className="project-sync-row">
                    <div className="project-sync-row-head">
                      <div className="project-sync-row-title">
                        <strong>{row.name}</strong>
                        <span
                          className={
                            state === "needs_relink" || state === "initializing"
                              ? "badge lhv-warn-label"
                              : state === "active"
                                ? "badge new-file"
                                : "badge"
                          }
                        >
                          {registryReady ? trackingStateLabel(state) : registryError ? "確認できません" : "確認中"}
                        </span>
                        {row.project && (
                          <span className="badge">{PROJECT_KIND_LABEL[row.project.kind]}</span>
                        )}
                        {count > 0 && <span className="badge">履歴 {count} 件</span>}
                        {row.store?.workingBackups ? <span className="badge">バックアップ {row.store.workingBackups} 件</span> : null}
                        {running && <span className="badge">Unity 起動中</span>}
                      </div>
                      <div className="row-actions">
                        {state === "active" && (
                          <button
                            className="button secondary"
                            type="button"
                            disabled={busyKey !== null}
                            onClick={() => void quickStateToggle(row, "pause")}
                          >
                            {rowBusy ? "処理中…" : "一時停止"}
                          </button>
                        )}
                        {state === "paused" && (
                          <button
                            className="button secondary"
                            type="button"
                            disabled={busyKey !== null}
                            onClick={() => void quickStateToggle(row, "resume")}
                          >
                            {rowBusy ? "処理中…" : "再開"}
                          </button>
                        )}
                        <button
                          className={state === "needs_relink" ? "button primary" : "button secondary"}
                          type="button"
                          disabled={busyKey !== null || !registryReady}
                          onClick={() => openProjectRow(row)}
                        >
                          {!registryReady ? (registryError ? "履歴を開けません" : "確認中…") : state === "untracked"
                            ? "履歴を開始…"
                            : state === "needs_relink"
                              ? "再紐付け・救出…"
                              : `履歴を開く${count > 0 ? `（${count}）` : ""}`}
                        </button>
                      </div>
                    </div>
                    <BackupWarning project={row.tracked} />
                    {row.projectPath && (
                      <p className="meta project-sync-path">{row.projectPath}</p>
                    )}
                    {row.tracked?.lastCapturedAt && (
                      <p className="meta">
                        最終記録: {formatHistoryDate(row.tracked.lastCapturedAt)}（
                        {historyReasonLabel(row.tracked.lastReason ?? "manual")}）
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {standaloneRows.length > 0 && (
          <section className="settings-section">
            <h2>移動済み・一覧外の履歴</h2>
            <p className="meta">
              プロジェクト一覧に登録されていないフォルダ、または移動・管理解除された履歴です。再紐付けや別フォルダへの救出を行えます。
            </p>
            <ul className="project-sync-list">
              {standaloneRows.map((row) => {
                const count = row.store?.livePoints ?? 0;
                const state = row.tracked?.state ?? "untracked";
                return (
                  <li key={row.key} className="project-sync-row">
                    <div className="project-sync-row-head">
                      <div className="project-sync-row-title">
                        <strong>{row.name}</strong>
                        {row.tracked && (
                          <span
                            className={state === "needs_relink" ? "badge lhv-warn-label" : "badge"}
                          >
                            {trackingStateLabel(state)}
                          </span>
                        )}
                        <span className="badge">履歴 {count} 件</span>
                        {row.store?.workingBackups ? <span className="badge">バックアップ {row.store.workingBackups} 件</span> : null}
                      </div>
                      <div className="row-actions">
                        <button
                          className="button secondary"
                          type="button"
                          disabled={busyKey !== null || !registryReady}
                          onClick={() => openProjectRow(row)}
                        >
                          履歴を開く・救出（{count}）
                        </button>
                      </div>
                    </div>
                    <BackupWarning project={row.tracked} />
                    {row.projectPath && (
                      <p className="meta project-sync-path">{row.projectPath}</p>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {unreadableStores.length > 0 && (
          <section className="settings-section">
            <h2>読み込めない履歴ストア</h2>
            <div className="project-sync-card" role="alert">
              <p className="note-strong error-text">
                読み込めないストアが {unreadableStores.length} 件あります（健全な他ストアの操作は継続できます）:
              </p>
              {unreadableStores.map((u) => (
                <p key={u.storePath} className="meta">
                  {u.storePath}: {u.error}
                </p>
              ))}
              <div className="row-actions">
                <SettingsLink section="settings-unity-local-history">独立救出の設定を開く</SettingsLink>
              </div>
            </div>
          </section>
        )}

        <section className="settings-section">
          <details className="settings-details">
            <summary>プロジェクト一覧にないフォルダをパスで指定・保存先を確認</summary>
            <div className="project-sync-card">
              {status?.historyRoot && (
                <p className="meta project-sync-path">既定の保存先: {status.historyRoot}</p>
              )}
              <label className="field">
                <span>Unity プロジェクトフォルダ</span>
                <input
                  type="text"
                  value={manualPath}
                  onChange={(e) => setManualPath(e.target.value)}
                  placeholder="例: D:\Projects\MyAvatar"
                  aria-label="履歴を開始するプロジェクトのフォルダパス"
                />
                <span className="meta">Assets と ProjectSettings を含む絶対パスを入力します</span>
              </label>
              <div className="row-actions">
                <button
                  className="button secondary"
                  type="button"
                  disabled={busyKey !== null || !registryReady || !manualPath.trim()}
                  onClick={() => setCustomFolderPath(manualPath.trim())}
                >
                  このフォルダの履歴画面を開く
                </button>
              </div>
            </div>
          </details>
        </section>

        <section className="settings-section">
          <h2>この機能を止める</h2>
          <SettingRow
            id="local-history-switch"
            label={`${productName} の改変履歴をオフにする`}
            help="オフに戻しても保存済みの履歴は消えず、設定の「Unity」→「改変履歴」の独立救出から別フォルダへ復元できます。"
          >
            <SettingsLink section="settings-unity-local-history">設定を開く</SettingsLink>
          </SettingRow>
        </section>
      </div>
    </section>
  );
}
