import { useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import { jumpToAppLocation } from "../../appSearchJump";
import type { LocalHistoryUnityExtension } from "../../localHistory";
import { errorText } from "../../ui";

// A failed check must not block the independent on-exit backup.
export function useHistoryExtension(projectPath: string | null) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    path: string;
    attempt: number;
    data: LocalHistoryUnityExtension | null;
  } | null>(null);

  useEffect(() => {
    if (!projectPath) return;
    let live = true;
    void api.localHistoryUnityExtension(projectPath).catch(() => null).then((data) => {
      if (live) setResult({ path: projectPath, attempt, data });
    });
    return () => { live = false; };
  }, [projectPath, attempt]);

  const ready = result?.path === projectPath && result.attempt === attempt;
  return {
    checking: Boolean(projectPath) && !ready,
    extension: ready ? result.data : null,
    recheck: () => setAttempt((n) => n + 1),
  };
}

export function HistoryExtensionNotice({
  check, trackingId, projectId,
}: {
  check: ReturnType<typeof useHistoryExtension>;
  trackingId?: string;
  projectId?: string | null;
}) {
  const { checking, extension, recheck } = check;
  const status = extension?.status ?? "unknown";
  const incomplete = status === "current" && !extension?.supportsHistory;
  const noCamera = status === "current" && !incomplete && !extension?.supportsVisuals;
  const bridgeDisabled = Boolean(extension && !extension.enabled);
  const missing = status === "missing";
  const mismatch = status === "older" || status === "newer" || incomplete || noCamera;
  const needsAttentionWhileTracking = mismatch || missing || bridgeDisabled;
  const key = trackingId && needsAttentionWhileTracking
    ? `history-extension:${trackingId}:${extension?.version}:${extension?.bundledVersion}:${status}:${incomplete}:${noCamera}:${bridgeDisabled}`
    : null;
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<"enable" | "install" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const hidden = useMemo(() => {
    if (!key) return false;
    try {
      return window.localStorage.getItem(key) === "1";
    } catch {
      return false;
    }
  }, [key]);

  // Already tracking: stay quiet when ready, or show concise actionable bar when capabilities / bridge are off.
  if (trackingId && (!key || hidden || dismissed === key)) return null;
  if (checking) return <p className="meta" role="status">Unity 拡張を確認中…</p>;

  const ready = status === "current" && !mismatch && extension?.enabled;
  const settingsTarget = bridgeDisabled ? "settings-unity-bridge"
    : incomplete || noCamera ? "settings-unity-bridge-folder" : "settings-unity-bridge-alcom";

  const label = trackingId && bridgeDisabled && status === "current" && !mismatch
    ? "作業中バックアップと自動撮影は停止中"
    : missing ? "Unity 拡張は未導入です"
    : status === "unknown" ? "Unity 拡張の導入状況を確認できませんでした"
    : status === "older" ? `Unity 拡張が古いバージョンです · 導入済み ${extension?.version} / 同梱版 ${extension?.bundledVersion}`
    : status === "newer" ? `Unity 拡張が本体より新しいバージョンです · 導入済み ${extension?.version} / 同梱版 ${extension?.bundledVersion}`
    : incomplete ? `Unity 拡張 ${extension?.version} の履歴連携を確認できません`
    : noCamera ? `Unity 拡張 ${extension?.version} は自動撮影に未対応です`
    : `Unity 拡張 ${extension?.version} を導入済みです`;

  async function enableUnityBridge() {
    if (actionBusy) return;
    setActionBusy("enable");
    setActionError(null);
    try {
      await api.setUnityBridge(true);
      recheck();
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setActionBusy(null);
    }
  }

  async function installBridgeHere() {
    if (actionBusy || !projectId) return;
    setActionBusy("install");
    setActionError(null);
    try {
      await api.installUnityBridgeToProject(projectId);
      recheck();
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setActionBusy(null);
    }
  }

  const canEnableInline = bridgeDisabled;
  const canInstallInline = Boolean(projectId && missing);

  return (
    <div className="project-sync-notice" role={mismatch ? "alert" : "status"}>
      <div className="project-sync-row-title">
        <strong className={mismatch ? "warn-text" : undefined}>{label}</strong>
        {bridgeDisabled && <span className="badge lhv-badge-strong">Unity 連携オフ</span>}
      </div>
      {!trackingId && !incomplete && !noCamera && (
        <p className="meta">
          {ready
            ? "Unity 拡張を使うと、作業中のバックアップやアバターの自動撮影、拡張からのパッケージ導入前の保存ができます。"
            : "このままでも開始できます。対応する Unity 拡張と連携すると、作業中のバックアップやアバターの自動撮影、拡張からのパッケージ導入前の保存もできます。"}
        </p>
      )}
      {trackingId && !mismatch && (bridgeDisabled || missing) && (
        <p className="meta">
          Unity 終了後の記録は動いています。編集中のバックアップと自動撮影を使うには、Unity 連携とエディタ拡張を有効にしてください。
        </p>
      )}
      {mismatch && (
        <p className="meta">
          {incomplete || noCamera
            ? <>
                {noCamera ? "作業中のバックアップと導入前の保存には対応しています。" : "拡張のファイルが不足しているか、異なる版が混在している可能性があります。"}
                Unity 終了後の記録は使えます。自動撮影を使うには、Unity を閉じて、このアプリの「設定 → Unity → エディタ拡張のフォルダ」にあるパッケージ全体を適用してください。同じ版番号でも内容が異なる場合があります。
              </>
            : status === "older"
            ? "自動撮影や導入前の保存が使えないことがあります。Unity を閉じて、拡張を同梱版に更新してください。"
            : "一部の連携機能が使えないことがあります。本体の更新を確認してください。"}
        </p>
      )}
      {actionError && <p className="meta error-text" role="alert">{actionError}</p>}
      {!ready && (
        <div className="row-actions">
          {canEnableInline && (
            <button
              type="button"
              className="button primary"
              disabled={actionBusy !== null}
              onClick={() => void enableUnityBridge()}
            >
              {actionBusy === "enable" ? "有効化中…" : "Unity 連携をオンにする"}
            </button>
          )}
          {canInstallInline && (
            <button
              type="button"
              className={canEnableInline ? "button secondary" : "button primary"}
              disabled={actionBusy !== null}
              onClick={() => void installBridgeHere()}
            >
              {actionBusy === "install" ? "追加中…" : "このプロジェクトに拡張を追加"}
            </button>
          )}
          {status !== "newer" && !canEnableInline && !canInstallInline && (
            <button type="button" className="button secondary"
              onClick={() => jumpToAppLocation("#/settings", settingsTarget, "settings-unity-bridge")}>
              {incomplete || noCamera ? "拡張のフォルダ設定を見る" : status === "older" ? "拡張の更新手順を見る" : "拡張の導入手順を見る"}
            </button>
          )}
          <button type="button" className="button secondary" disabled={actionBusy !== null} onClick={recheck}>拡張を再確認</button>
          {key && (
            <button type="button" className="button secondary" disabled={actionBusy !== null} onClick={() => {
              setDismissed(key);
              try { window.localStorage.setItem(key, "1"); } catch { /* session only */ }
            }}>この案内を閉じる</button>
          )}
        </div>
      )}
    </div>
  );
}
