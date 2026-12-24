import { useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import { jumpToAppLocation } from "../../appSearchJump";
import type { LocalHistoryUnityExtension } from "../../localHistory";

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
  check, trackingId,
}: {
  check: ReturnType<typeof useHistoryExtension>;
  trackingId?: string;
}) {
  const { checking, extension, recheck } = check;
  const status = extension?.status ?? "unknown";
  const incomplete = status === "current" && !extension?.supportsHistory;
  const noCamera = status === "current" && !incomplete && !extension?.supportsVisuals;
  const mismatch = status === "older" || status === "newer" || incomplete || noCamera;
  const key = trackingId && mismatch
    ? `history-extension:${trackingId}:${extension?.version}:${extension?.bundledVersion}:${status}:${incomplete}:${noCamera}`
    : null;
  const [dismissed, setDismissed] = useState<string | null>(null);
  const hidden = useMemo(() => {
    if (!key) return false;
    try {
      return window.localStorage.getItem(key) === "1";
    } catch {
      return false;
    }
  }, [key]);

  // Already tracking: no onboarding, only warn if the installed version or capabilities differ.
  if (trackingId && (!key || hidden || dismissed === key)) return null;
  if (checking) return <p className="meta" role="status">Unity 拡張を確認中…</p>;

  const ready = status === "current" && !mismatch && extension?.enabled;
  const settingsTarget = !extension?.enabled ? "settings-unity-bridge"
    : incomplete || noCamera ? "settings-unity-bridge-folder" : "settings-unity-bridge-alcom";
  const label = status === "missing" ? "Unity 拡張は未導入です"
    : status === "unknown" ? "Unity 拡張の導入状況を確認できませんでした"
    : status === "older" ? `Unity 拡張が古いバージョンです（導入済み ${extension?.version} ／ 同梱版 ${extension?.bundledVersion}）`
    : status === "newer" ? `Unity 拡張が本体より新しいバージョンです（導入済み ${extension?.version} ／ 同梱版 ${extension?.bundledVersion}）`
    : incomplete ? `Unity 拡張 ${extension?.version} の履歴連携を確認できません`
    : noCamera ? `Unity 拡張 ${extension?.version} は自動撮影に未対応です`
    : `Unity 拡張 ${extension?.version} を導入済みです`;

  return (
    <div className="project-sync-notice" role={mismatch ? "alert" : "status"}>
      <div className="project-sync-row-title">
        <strong className={mismatch ? "warn-text" : undefined}>{label}</strong>
        {extension && !extension.enabled && <span className="badge attention">Unity 連携オフ</span>}
      </div>
      {!trackingId && !incomplete && !noCamera && (
        <p className="meta">
          {ready
            ? "Unity 拡張を使うと、作業中のバックアップやアバターの自動撮影、拡張からのパッケージ導入前の保存ができます。"
            : "このままでも開始できます。対応する Unity 拡張と連携すると、作業中のバックアップやアバターの自動撮影、拡張からのパッケージ導入前の保存もできます。"}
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
      {!ready && (
        <div className="row-actions">
          {status !== "newer" && (
            <button type="button" className="button secondary"
              onClick={() => jumpToAppLocation("#/settings", settingsTarget, "settings-unity-bridge")}>
              {!extension?.enabled ? "Unity 連携の設定を開く" : incomplete || noCamera ? "拡張のフォルダ設定を見る" : status === "older" ? "拡張の更新手順を見る" : "拡張の導入手順を見る"}
            </button>
          )}
          <button type="button" className="button secondary" onClick={recheck}>拡張を再確認</button>
          {key && (
            <button type="button" className="button secondary" onClick={() => {
              setDismissed(key);
              try { window.localStorage.setItem(key, "1"); } catch { /* session only */ }
            }}>この版の警告を閉じる</button>
          )}
        </div>
      )}
    </div>
  );
}
