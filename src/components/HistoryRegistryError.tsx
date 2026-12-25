import { useState } from "react";
import { api } from "../api";
import { confirmAction } from "../confirm";
import { errorText } from "../ui";
import { SettingsLink } from "./SettingsLink";

const REPAIR_PREFIX = "[履歴修復]";

export function HistoryRegistryError({ message, reload, onRepaired }: {
  message: string;
  reload: () => Promise<void>;
  onRepaired: (result: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const repairable = message.startsWith(REPAIR_PREFIX);

  async function repair() {
    if (busy || !repairable || !await confirmAction(
      "履歴の管理情報を修復しますか？\n\n破損したファイルは退避し、控えや保存済みの履歴から登録候補を復元します。" +
      "修復した候補は、再紐付けするまで自動記録とパッケージ導入を保留します。結果が不明な導入は再実行しません。",
    )) return;
    setBusy(true);
    setError("");
    try {
      onRepaired(await api.localHistoryRepairRegistry());
      await reload();
    } catch (err) {
      setError(errorText(err).replace(REPAIR_PREFIX, ""));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="project-sync-card" aria-busy={busy}>
      <p className="note-strong error-text" role="alert">
        履歴の管理情報を確認できません。{message.replace(REPAIR_PREFIX, "")}
      </p>
      <p className="meta">保存済みのデータは、設定の「Unity」から別フォルダへ救出できます。</p>
      {error && <p className="note-strong error-text" role="alert">{error}</p>}
      <div className="row-actions">
        {repairable && (
          <button type="button" className="button primary" disabled={busy} onClick={() => void repair()}>
            {busy ? "修復中…" : "履歴の管理情報を修復…"}
          </button>
        )}
        <button type="button" className="button secondary" disabled={busy} onClick={() => void reload()}>再確認</button>
        <SettingsLink section="settings-unity-local-history">独立救出の設定を開く</SettingsLink>
      </div>
    </div>
  );
}
