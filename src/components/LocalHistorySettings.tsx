import { useEffect, useState } from "react";
import { api } from "../api";
import type { LocalHistoryStatus } from "../localHistory";
import { errorText } from "../ui";
import { LocalHistoryRecovery } from "./LocalHistoryRecovery";
import { SettingRow } from "./SettingRow";

/**
 * 設定の「Unity」節の「ローカル履歴（試験的）」。既定オフ（対応する Windows 版のみ）。
 * 全体オンは「この PC で改変履歴を使えるようにする」だけで、選んだプロジェクトごとに
 * 「プロジェクト詳細 → 改変履歴」で開始するまで自動記録は始まらない。
 * オフへ戻しても保存済み履歴は消えず、下の独立救出から別フォルダへ取り出せる。
 */
export function LocalHistorySettings({
  onFail,
  onChanged,
}: {
  onFail: (message: string) => void;
  onChanged: () => void;
}) {
  const [status, setStatus] = useState<LocalHistoryStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [showRecovery, setShowRecovery] = useState(false);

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

  const unsupported = status != null && !status.supported;
  return (
    <>
      <SettingRow
        id="settings-unity-local-history"
        label="ローカル履歴（試験的）"
        badge={<span className="badge">試験的</span>}
        help="プロジェクトごとに Assets・Packages・ProjectSettings の改変履歴を元フォルダへ書き込まずに別領域へ自動記録し、必要な時点を新規の別フォルダへ復元できる Windows 向けの試験機能です。このスイッチをオンにするだけでは記録は始まらず、各プロジェクト詳細の「改変履歴」から開始したプロジェクトだけを記録します。"
        note={
          unsupported
            ? "このビルドでは利用できません。改変履歴に対応した Windows 版が必要です。"
            : status?.enabled
              ? `各プロジェクト詳細の「改変履歴」タブ、またはサイドバーの「改変履歴」から対象プロジェクトを開始します。既定の保存先: ${status.historyRoot}`
              : "オフの間は何も動きません。オフに戻しても保存済みの履歴は消えず、下の「保存済み履歴を別フォルダへ救出」から取り出せます。"
        }
      >
        <label className="switch-label">
          <input
            aria-label="ローカル履歴（試験的）"
            role="switch"
            type="checkbox"
            disabled={busy || status == null || unsupported}
            checked={status?.enabled ?? false}
            onChange={(e) => void toggle(e.target.checked)}
          />
        </label>
      </SettingRow>
      {status?.supported && (
        <div className="project-sync-card">
          <p className="meta">以前の Unity 拡張では取り込みを開始できません。Unity を閉じて本体を更新し、同梱版を読み込み直してください。ALCOM で追加した場合は「エディタ拡張のフォルダ」の最新版を適用してから開き直してください。</p>
          <div className="row-actions">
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
