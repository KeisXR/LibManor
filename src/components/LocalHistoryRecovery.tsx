import { useRestoreTargets } from "./useRestoreTargets";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, isTauri, listenProgress } from "../api";
import { confirmAction } from "../confirm";
import { contextMenuProps, useContextMenu } from "./ContextMenu";
import { productName } from "../desktopProduct";
import type {
  LocalHistoryExportPlanView,
  LocalHistoryIncompleteExportView,
  LocalHistoryPointView,
  LocalHistoryRecoveryStatus,
  LocalHistoryStoreSummary,
  LocalHistoryUnreadableStore,
} from "../localHistory";
import { historyReasonLabel } from "../localHistory";
import type { JobProgress } from "../types";
import { ProgressTrack, errorText } from "../ui";

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function pointStatusText(status: LocalHistoryPointView["status"]): string {
  switch (status) {
    case "verified":
      return "復元可";
    case "missing":
      return "破損・不足";
    default:
      return "未検証";
  }
}

/**
 * 本体 DB（library.sqlite）が開けない場合、またはローカル履歴オフ後でも
 * 保存済みの健全な時点を別フォルダへ救出するための独立復旧画面。
 */
export function LocalHistoryRecovery({ embedded = false, historyEnabled = false }: { embedded?: boolean; historyEnabled?: boolean }) {
  const menu = useContextMenu();
  const [status, setStatus] = useState<LocalHistoryRecoveryStatus | null>(null);
  const [stores, setStores] = useState<LocalHistoryStoreSummary[]>([]);
  const [unreadableStores, setUnreadableStores] = useState<LocalHistoryUnreadableStore[]>([]);
  const scanRef = useRef(0);
  const [scan, setScan] = useState<{ done: number; total: number } | null>(null);
  const [checking, setChecking] = useState<{ done: number; total: number } | null>(null);
  const [selectedStorePath, setSelectedStorePath] = useState("");
  const [points, setPoints] = useState<LocalHistoryPointView[]>([]);
  const [incompleteExports, setIncompleteExports] = useState<LocalHistoryIncompleteExportView[]>([]);
  const [destinationPath, setDestinationPath] = useState("");
  const [planned, setPlanned] = useState<LocalHistoryExportPlanView | null>(null);
  const [busy, setBusy] = useState(false);
  const [activeJobKey, setActiveJobKey] = useState<string | null>(null);
  const [progress, setProgress] = useState<JobProgress | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const repairs = useRestoreTargets([selectedStorePath]);
  const pointsReqRef = useRef(0);

  useEffect(() => {
    let alive = true;
    let stop: (() => void) | null = null;
    void listenProgress((next) => {
      if (!alive || next.job !== "local-history-export") return;
      setProgress(next);
    })
      .then((unlisten) => {
        if (!alive) unlisten();
        else stop = unlisten;
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      stop?.();
    };
  }, []);

  const loadStores = useCallback(async (preferred = "") => {
    const id = ++scanRef.current;
    setError(null);
    setScan({ done: 0, total: 0 });
    setStores([]);
    setUnreadableStores([]);
    setPlanned(null);
    setSelectedStorePath("");
    try {
      const st = await api.localHistoryRecoveryStatus();
      if (id !== scanRef.current) return;
      setStatus(st);
      if (!st.supported) return;
      const reply = await api.localHistoryRecoveryStores(([done, total, store]) => {
        if (id !== scanRef.current) return;
        setScan({ done, total });
        if (store) {
          setStores((rows) => [...rows, store]);
          if (!preferred || preferred === store.storePath) {
            setSelectedStorePath((prev) => prev || store.storePath);
          }
        }
      });
      if (id !== scanRef.current) return;
      setStores(reply.stores);
      setUnreadableStores(reply.unreadableStores);
      setSelectedStorePath((prev) => {
        const desired = prev || preferred;
        if (desired && reply.stores.some((s) => s.storePath === desired)) return desired;
        return reply.stores[0]?.storePath ?? "";
      });
    } catch (err) {
      if (id === scanRef.current) setError(errorText(err));
    } finally {
      if (id === scanRef.current) {
        ++scanRef.current;
        setScan(null);
      }
    }
  }, []);

  async function locateStore() {
    if (busy || scan || !isTauri()) return;
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const folder = await open({ directory: true, multiple: false, title: "store.json がある履歴フォルダを選択" });
      if (!folder || typeof folder !== "string") return;
      if (!await confirmAction("この履歴と同じ保存先の履歴を、アプリを閉じるまで一覧に追加します。自動記録は開始しません。\n\n" + folder)) return;
      await loadStores(await api.localHistoryRecoveryAddRoot(folder));
    } catch (err) {
      setError(errorText(err));
    }
  }

  const loadPoints = useCallback(async (storePath: string, verify: boolean) => {
    const reqId = ++pointsReqRef.current;
    setPlanned(null);
    setChecking(null);
    if (!storePath) {
      setPoints([]);
      setIncompleteExports([]);
      setBusy(false);
      return;
    }
    setBusy(true);
    setError(null);
    setProgress(null);
    if (verify) {
      setChecking({ done: 0, total: 0 });
      setPoints((rows) => rows.map((p) => ({ ...p, status: "unverified", available: false })));
    }
    try {
      const reply = await api.localHistoryRecoveryPoints(storePath, verify, ([done, total, point]) => {
        if (pointsReqRef.current !== reqId) return;
        setChecking({ done, total });
        setPoints((rows) => rows.some((p) => p.pointId === point.pointId)
          ? rows.map((p) => p.pointId === point.pointId ? point : p)
          : [...rows, point].sort((a, b) => b.generation - a.generation));
      });
      if (pointsReqRef.current !== reqId) return;
      setPoints(reply.points);
      setIncompleteExports(reply.incompleteExports);
    } catch (err) {
      if (pointsReqRef.current !== reqId) return;
      setPoints([]);
      setIncompleteExports([]);
      setError(errorText(err));
    } finally {
      if (pointsReqRef.current === reqId) {
        ++pointsReqRef.current;
        setBusy(false);
        setChecking(null);
      }
    }
  }, []);

  useEffect(() => {
    void loadStores();
    return () => { ++scanRef.current; ++pointsReqRef.current; };
  }, [loadStores]);

  useEffect(() => {
    setPoints([]);
    setIncompleteExports([]);
    void loadPoints(selectedStorePath, false);
  }, [selectedStorePath, loadPoints]);

  async function confirmInput() {
    if (!selectedStorePath || busy || !isTauri()) return;
    setBusy(true);
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const source = await open({ directory: true, multiple: false, title: "元の Unity プロジェクトを選択" });
      if (typeof source !== "string") return;
      if (!await confirmAction("次のフォルダを元のプロジェクトとして保護し、この中への復元を禁止します。\n" +
        source + "\n\n履歴の保存先　" + selectedStorePath + "\n追跡は開始しません。続けますか？")) return;
      await api.localHistoryRecoveryConfirmInput(selectedStorePath, source);
      setError(null);
      setPlanned(null);
      setNotice("元のプロジェクトを保護しました。救出先を選び、復元計画を再確認してください。");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function confirmLostSource() {
    const dest = destinationPath.trim();
    if (!selectedStorePath || !dest || busy) return;
    if (!await confirmAction("元のプロジェクトが消失した場合のみ続けてください。過去の移動先はすべて確認できない場合があります。破損した保護情報は退避し、次の新規フォルダだけを救出先に設定します。\n" + dest + "\n\n既存の Unity プロジェクト内には救出できません。")) return;
    setBusy(true);
    try {
      await api.localHistoryRecoveryConfirmInput(selectedStorePath, null, dest);
      setError(null);
      setPlanned(null);
      setNotice("救出先を限定しました。取り出したい時点の復元を計画してください。");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function retryRegistration(id: string) {
    setBusy(true);
    setError(null);
    try {
      await api.localHistoryRetryRegistration(selectedStorePath, id);
      setNotice("復元先を再確認し、VPM 取得先に登録しました。");
    } catch (err) {
      setError(errorText(err));
    } finally {
      repairs.refresh();
      setBusy(false);
    }
  }

  async function pickDestination(limited = false) {
    if (!isTauri()) {
      setNotice("ブラウザ見本では OS フォルダ選択を開けません。復元先パスを直接入力してください。");
      return;
    }
    const { open } = await import("@tauri-apps/plugin-dialog");
    const picked = await open({
      directory: true,
      multiple: false,
      title: limited ? "新しい救出先を作る親フォルダを選択" : "救出先の新規または空フォルダを選択（元プロジェクトとは別）",
    });
    if (typeof picked === "string") {
      const dest = limited ? picked.replace(/[\\/]+$/, "") + "\\LibManor-Rescue-" + Date.now() : picked;
      setDestinationPath(dest);
      if (limited) setNotice("新しい救出先を提案しました。パスを確認して「この新規パスだけ許可」を押してください。");
      setPlanned(null);
    }
  }

  async function handleVerifyPoint(pointId: string) {
    if (!selectedStorePath) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await api.localHistoryRecoveryDescribe(selectedStorePath, pointId);
      setPoints((prev) => prev.map((p) => (p.pointId === pointId ? updated : p)));
      setNotice(`時点 ${pointId.slice(0, 8)} の確認結果: ${pointStatusText(updated.status)}`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function handlePlanExport(pointId: string) {
    if (!selectedStorePath) return;
    const dest = destinationPath.trim();
    if (!dest) {
      setError("先に救出先の空フォルダを指定してください");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const plan = await api.localHistoryRecoveryPlanExport(selectedStorePath, pointId, dest);
      setPlanned(plan);
      if (plan.missingCount > 0) {
        setError(`原本不足・破損が ${plan.missingCount} 件あるため、この時点は復元できません。健全な別時点を選んでください`);
      } else {
        setNotice(`復元計画を確認しました（必要容量 ${formatBytes(plan.requiredBytes)} / 欠損 0 件）。「確認済み計画で復元」を押して実行してください。`);
      }
    } catch (err) {
      setPlanned(null);
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleExecuteExport() {
    if (!planned || planned.missingCount > 0) return;
    if (
      planned.storePath !== selectedStorePath ||
      planned.destination.toLowerCase() !== destinationPath.trim().toLowerCase()
    ) {
      setPlanned(null);
      setError("復元先または対象が変更されたため、もう一度復元計画を確認してください");
      return;
    }
    const ok = await confirmAction(
      `時点 ${planned.pointId.slice(0, 8)}（必要容量 ${formatBytes(planned.requiredBytes)}）を次の空フォルダへ救出します。\n${planned.destination}\n\n元のプロジェクトフォルダおよび本体 DB は変更しません。続けますか？`,
    );
    if (!ok) return;
    const jobKey = `recovery-export:${planned.exportId}`;
    setBusy(true);
    setProgress(null);
    setActiveJobKey(jobKey);
    setError(null);
    try {
      const result = await api.localHistoryRecoveryExport(
        planned.storePath,
        planned.pointId,
        planned.destination,
        planned.exportId,
        jobKey,
      );
      repairs.refresh();
      setNotice("別フォルダへ救出しました　" + planned.destination + "　" + (result.vpmNotice ?? ""));
      setPlanned(null);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
      setActiveJobKey(null);
    }
  }

  async function handleCancelActive() {
    if (!activeJobKey) return;
    await api.localHistoryCancelJob(activeJobKey);
  }

  async function handleResumeExport(exportId: string) {
    if (!selectedStorePath) return;
    const jobKey = `recovery-export:${exportId}`;
    setBusy(true);
    setProgress(null);
    setActiveJobKey(jobKey);
    setError(null);
    try {
      const note = await api.localHistoryRecoveryResumeExport(selectedStorePath, exportId, jobKey);
      repairs.refresh();
      setNotice("中断していた復元を完了しました。" + (note ?? ""));
      setActiveJobKey(null);
      await loadPoints(selectedStorePath, false);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setActiveJobKey(null);
      setProgress(null);
      setBusy(false);
    }
  }

  async function handleCancelExport(exportId: string) {
    if (!selectedStorePath) return;
    const ok = await confirmAction("中断中の復元ステージを安全に取り消しますか？");
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      await api.localHistoryRecoveryCancelExport(selectedStorePath, exportId);
      setNotice("中断中の復元を取り消しました");
      await loadPoints(selectedStorePath, false);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const body = (
    <section
      className={embedded ? "project-sync-card" : "import-page local-history-page local-history-recovery-body"}
      aria-busy={busy || undefined}
      id="local-history-recovery-panel"
    >
      <div className="page-head">
        <div>
          <h1>{status?.standaloneMode ? `${productName} 履歴の独立復旧モード` : "保存済み履歴の独立救出"}</h1>
          <p className="meta">
            本体 DB（library.sqlite）を初期化・削除せず、保存済みの健全な時点を確認して新規の別フォルダへ救出します。
            {status?.historyRoot ? ` 保存先: ${status.historyRoot}` : ""}
          </p>
        </div>
        <button className="button secondary" type="button" disabled={busy || !!scan} onClick={() => void locateStore()}>
          履歴フォルダを指定…
        </button>
        <button className="button secondary" type="button" disabled={busy || !!scan} onClick={() => { repairs.refresh(); void loadStores(selectedStorePath); }}>
          一覧を更新
        </button>
      </div>

      {status?.registryError && <p className="note-strong error-text" role="alert">{status.registryError}</p>}
      {repairs.error && <p role="alert">{repairs.error}</p>}
      {repairs.targets.map((t) => (
        <div key={t.exportId} className="project-sync-card">
          <p>ファイル救出済み・VPM 取得待ち　{t.destination}</p>
          {t.missingPackages?.length ? <p>不足分　{t.missingPackages.join("、")}</p> : null}
          {t.registrationFailed && <p>VPM 取得先の記録に失敗しました。</p>}
          {t.blockedReason ? (
            <>
              <p role="alert">{t.blockedReason}</p>
              <button className="button secondary" type="button" disabled={busy} onClick={() => { setError(null); repairs.refresh(); }}>復元先を再検査</button>
            </>
          ) : t.registrationFailed ? (
            <button className="button secondary" type="button" disabled={busy}
              onClick={() => void retryRegistration(t.exportId)}>復元先を再確認して登録</button>
          ) : (
            <p>{!embedded ? "独立復旧中は通信しません。本体の復旧後、" : !historyEnabled ? "ローカル履歴を有効にすると、" : ""}
              {embedded && historyEnabled ? <a href="#/local-history">改変履歴</a> : "「改変履歴」"}の
              「{stores.find((s) => s.storePath === t.storePath)?.displayName}」から不足パッケージを取得できます。</p>
          )}
        </div>
      ))}
      {status?.dbError && (
        <p className="note-strong error-text" role="alert">
          本体データベース（library.sqlite）を開けませんでした（元のファイルは変更・削除していません）: {status.dbError}
        </p>
      )}
      {error && !repairs.targets.some((t) => t.blockedReason === error) && (
        <p className="note-strong error-text" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="meta" role="status">
          {notice}
        </p>
      )}
      {busy && activeJobKey && (
        <div className="project-sync-card">
          <p className="meta">
            {progress?.message || "復元を準備中…"}
            {progress && progress.total > 0 && `　${progress.current.toLocaleString()} / ${progress.total.toLocaleString()}`}
          </p>
          <ProgressTrack
            current={progress?.current ?? 0}
            total={progress?.total ?? 0}
            label={progress?.message || "復元を準備中…"}
            state={progress?.state}
          />
          <div className="row-actions">
            <button className="button secondary" type="button" onClick={() => void handleCancelActive()}>
              処理を中断
            </button>
          </div>
        </div>
      )}

      <div className="settings-sections">
        <section className="settings-section">
          <h2>保存済み履歴ストア</h2>
          {scan && (
            <div className="project-sync-card">
              <p className="meta" role="status">保存先を確認中{scan.total ? "　" + scan.done + " / " + scan.total + " 件" : "…"}</p>
              <ProgressTrack current={scan.done} total={scan.total} label="救出できる履歴の確認" />
            </div>
          )}
          {stores.length === 0 && scan ? null : stores.length === 0 ? (
            <p className="meta">読み込める履歴ストアがありません。</p>
          ) : (
            <div className="project-sync-card">
              <div className="row-actions">
                {stores.map((s) => (
                  <button
                    key={s.storePath}
                    disabled={busy}
                    type="button"
                    className={s.storePath === selectedStorePath ? "button primary" : "button secondary"}
                    onClick={() => {
                      setSelectedStorePath(s.storePath);
                      setPlanned(null);
                    }}
                  >
                    {s.displayName}（履歴 {s.livePoints} 件{s.workingBackups ? "・バックアップ " + s.workingBackups + " 件" : ""}）
                  </button>
                ))}
              </div>
            </div>
          )}
          {unreadableStores.length > 0 && (
            <div className="project-sync-card" role="alert">
              <p className="note-strong error-text">読み込めないストアが {unreadableStores.length} 件あります（他ストアの救出は継続できます）:</p>
              {unreadableStores.map((u) => (
                <p key={u.storePath} className="meta">
                  {u.storePath}: {u.error}
                </p>
              ))}
            </div>
          )}
        </section>

        {selectedStorePath && (
          <section className="settings-section">
            <h2>救出先の空フォルダ</h2>
            <p className="meta">元のプロジェクトが消失した場合は、限定救出の親フォルダを選択し、新しい救出先を確認してください。</p>
            <div className="project-sync-card">
              <p>元フォルダが未登録・移動済みの場合や保護情報が壊れている場合は、元のプロジェクトを指定してください。壊れた情報は退避します。過去の移動先はすべて確認できない場合があります。</p>
              <button className="button secondary" type="button" disabled={busy}
                onClick={() => void confirmInput()}>元のプロジェクトを指定して保護…</button>
            </div>
            <div className="project-sync-card">
              <label className="field">
                <span>復元先フォルダ</span>
                <input
                  type="text"
                  value={destinationPath}
                  onChange={(e) => {
                    setDestinationPath(e.target.value);
                    setPlanned(null);
                  }}
                  placeholder="例: C:\Temp\RestoredProject"
                  aria-label="救出先フォルダパス"
                />
                <span className="meta">元のプロジェクトとは別の新規または空フォルダを指定します</span>
              </label>
              <div className="row-actions">
                <button className="button secondary" type="button" disabled={busy} onClick={() => void pickDestination()}>
                  フォルダを選択…
                </button>
              </div>
              <details className="settings-details">
                <summary>元のプロジェクトが見つからない場合（限定救出）</summary>
                <div className="row-actions">
                  <button className="button secondary" type="button" disabled={busy} onClick={() => void pickDestination(true)}>
                    限定救出の親フォルダを選択…
                  </button>
                  <button className="button secondary" type="button" disabled={busy || !destinationPath.trim()}
                    onClick={() => void confirmLostSource()}>この新規パスだけ許可…</button>
                </div>
              </details>
            </div>
          </section>
        )}

        {planned && (
          <section className="settings-section">
            <h2>確認済みの復元計画</h2>
            <div className="project-sync-card">
              <p className="meta">
                時点 <code>{planned.pointId.slice(0, 8)}</code> / 必要容量: {formatBytes(planned.requiredBytes)} / 欠損: {planned.missingCount} 件 / 復元先: {planned.destination}
              </p>
              <div className="row-actions">
                <button
                  className="button primary"
                  type="button"
                  disabled={busy || planned.missingCount > 0}
                  onClick={() => void handleExecuteExport()}
                >
                  確認済み計画で復元
                </button>
              </div>
            </div>
          </section>
        )}

        {incompleteExports.length > 0 && (
          <section className="settings-section">
            <h2>中断中の復元</h2>
            <ul className="project-sync-list">
              {incompleteExports.map((ex) => (
                <li key={ex.exportId} className="project-sync-row">
                  <p className="meta">
                    時点 {ex.pointId.slice(0, 8)} → {ex.destination}（{ex.status}）
                  </p>
                  <div className="row-actions">
                    <button className="button secondary" type="button" disabled={busy} onClick={() => void handleResumeExport(ex.exportId)}>
                      続きから復元
                    </button>
                    <button className="button secondary" type="button" disabled={busy} onClick={() => void handleCancelExport(ex.exportId)}>
                      取り消す
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        {selectedStorePath && (
          <section className="settings-section">
            <div className="page-head">
              <h2>保存時点の一覧</h2>
              {checking && (
                <div className="project-sync-card">
                  <p className="meta" role="status">検証済み　{checking.done} / {checking.total} 時点</p>
                  <ProgressTrack current={checking.done} total={checking.total} label="救出できる時点の検証" />
                </div>
              )}
              <button className="button secondary" type="button" disabled={busy} onClick={() => void loadPoints(selectedStorePath, true)}>
                全時点を検証
              </button>
            </div>
            {points.length === 0 ? (
              <p className="meta">{busy ? "時点を読み込み中…" : error ? "一覧を確認できません。" : "保存済みの時点がありません。"}</p>
            ) : (
              <ul className="project-sync-list">
                {points.map((pt) => (
                  <li
                    key={pt.pointId}
                    className="project-sync-row"
                    tabIndex={0}
                    {...contextMenuProps(
                      menu,
                      () => [
                        {
                          label: "この時点を検証",
                          disabled: busy,
                          onSelect: () => void handleVerifyPoint(pt.pointId),
                        },
                        {
                          label: "別フォルダへの復元を計画",
                          disabled: busy || pt.status === "missing",
                          onSelect: () => void handlePlanExport(pt.pointId),
                        },
                      ],
                      { label: `世代 ${pt.generation} の操作` },
                    )}
                  >
                    <div className="project-sync-row-head">
                      <div className="project-sync-row-title">
                        <strong>世代 {pt.generation}</strong>
                        <span className="badge">{historyReasonLabel(pt.reason)}</span>
                        <code>{pt.pointId.slice(0, 8)}</code>
                        <span className="meta">{pt.capturedAt}</span>
                        <span className="badge">{pointStatusText(pt.status)}</span>
                      </div>
                    </div>
                    <div className="row-actions">
                      <button className="button secondary" type="button" disabled={busy} onClick={() => void handleVerifyPoint(pt.pointId)}>
                        この時点を検証
                      </button>
                      <button
                        className="button secondary"
                        type="button"
                        disabled={busy || pt.status === "missing"}
                        onClick={() => void handlePlanExport(pt.pointId)}
                      >
                        別フォルダへの復元を計画
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>
    </section>
  );

  return embedded ? body : <div className="local-history-recovery-standalone">{body}</div>;
}
