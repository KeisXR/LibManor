import { useEffect, useState } from "react";
import { api } from "../api";
import type { LocalHistoryStatus } from "../localHistory";
import { errorText } from "../ui";
import { LocalHistoryRecovery } from "./LocalHistoryRecovery";
import { SettingRow } from "./SettingRow";
import { HistoryStorageSettings } from "./localHistory/HistoryStorageSettings";
import { GithubHistoryImport } from "./localHistory/GithubHistoryImport";
import { isStore } from "../distribution";

/**
 * 設定の「Unity」節の「改変履歴」。既定オフ（対応する Windows 版のみ）。
 * 全体オンは「この PC で改変履歴を使えるようにする」だけで、選んだプロジェクトごとに
 * 「プロジェクト詳細 → 改変履歴」で開始するまで自動記録は始まらない。
 * オフへ戻しても保存済み履歴は消えず、下の独立救出から別フォルダへ取り出せる。
 */
export function useLocalHistorySettings(onFail: (message: string) => void, onChanged: () => void) {
  const [status, setStatus] = useState<LocalHistoryStatus | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    api.localHistoryStatus().then(
      (next) => {
        if (live) setStatus(next);
      },
      (err) => {
        if (live) onFail(errorText(err));
      },
    );
    return () => {
      live = false;
    };
  }, [onFail]);

  async function toggle(enabled: boolean) {
    setBusy(true);
    try {
      setStatus(await api.setLocalHistoryEnabled(enabled));
      onChanged();
    } catch (err) {
      onFail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveRoot(root: string) {
    const saved = await api.updateSettings({ localHistoryDefaultRoot: root });
    setStatus((current) => current && {
      ...current, historyRoot: saved.localHistoryDefaultRoot || current.standardHistoryRoot,
    });
    onChanged();
  }

  return { status, busy, setBusy, saveRoot, toggle, onFail };
}

export type HistorySettings = ReturnType<typeof useLocalHistorySettings>;

export function LocalHistorySettings({ history }: { history: HistorySettings }) {
  const { status, busy, toggle } = history;
  const [showRecovery, setShowRecovery] = useState(false);
  const unsupported = status != null && !status.supported;
  return (
    <>
      <SettingRow
        id="settings-unity-local-history"
        label="改変履歴を使う"
        badge={<span className="badge">試験的</span>}
        help="「改変履歴」で記録を開始したプロジェクトだけ、Assets・Packages・ProjectSettings を自動でバックアップします。"
        note={
          unsupported
            ? "このビルドでは利用できません。改変履歴に対応した Windows 版が必要です。"
            : status?.enabled
              ? null
              : "オフの間も保存済みの履歴は残り、下の「保存済み履歴を別フォルダへ救出…」から取り出せます。"
        }
      >
        <label className="switch-label">
          <input
            aria-label="改変履歴"
            role="switch"
            type="checkbox"
            disabled={busy || status == null || unsupported}
            checked={status?.enabled ?? false}
            onChange={(e) => void toggle(e.target.checked)}
          />
        </label>
      </SettingRow>
      <HistoryStorageSettings history={history} />
      {status?.supported && isStore() && <GithubHistoryImport history={history} />}
      {status?.supported && (
        <div className="project-sync-card">
          <p className="meta">以前の Unity 拡張では取り込みを開始できません。Unity を閉じて本体を更新し、同梱版を読み込み直してください。ALCOM で追加した場合は「エディタ拡張のフォルダ」の最新版を適用してから開き直してください。</p>
          <div className="row-actions">
            {status.enabled && (
              <a className="button primary" href="#/local-history">
                改変履歴を開く
              </a>
            )}
            <button
              className="button secondary"
              type="button"
              onClick={() => setShowRecovery((prev) => !prev)}
            >
              {showRecovery ? "独立救出を閉じる" : "保存済み履歴を別フォルダへ救出…"}
            </button>
          </div>
          {showRecovery && <LocalHistoryRecovery embedded historyEnabled={status?.enabled} />}
        </div>
      )}
    </>
  );
}
