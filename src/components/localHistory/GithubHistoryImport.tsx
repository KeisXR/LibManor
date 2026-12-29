import { useState } from "react";
import { api, type GithubHistoryCandidate } from "../../api";
import { confirmAction } from "../../confirm";
import { setLeaveGuard } from "../../leaveGuard";
import { formatHistoryDate } from "../../localHistory";
import { errorText } from "../../ui";
import type { HistorySettings } from "../LocalHistorySettings";
import { SettingRow } from "../SettingRow";

export function GithubHistoryImport({ history }: { history: HistorySettings }) {
  const { status, busy, setBusy } = history;
  const [items, setItems] = useState<GithubHistoryCandidate[] | null>(null);
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState("");
  const destination = status?.standardHistoryRoot;

  async function scan() {
    setBusy(true);
    setMessage("");
    setItems(null);
    try {
      setItems(await api.localHistoryGithubCandidates());
    } catch (err) {
      setMessage(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function copy(item: GithubHistoryCandidate) {
    if (!destination || busy) return;
    if (!(await confirmAction(
      `「${item.displayName}」の改変履歴、作業中のバックアップ、画像をコピーしますか？\n\n${destination}\n\n元の履歴は残ります。自動記録は一時停止した状態で引き継ぎます。`,
    ))) return;
    const release = setLeaveGuard(() => false);
    setBusy(true);
    setPending(item.storeId);
    setMessage("");
    try {
      const count = await api.localHistoryImportGithub(item.storeId);
      setItems((prev) => prev?.map((row) =>
        row.storeId === item.storeId ? { ...row, unavailable: "引き継ぎ済みです。" } : row,
      ) ?? null);
      setMessage(`「${item.displayName}」の保存時点を ${count} 件確認して引き継ぎました。`);
    } catch (err) {
      setMessage(errorText(err));
    } finally {
      release();
      setPending("");
      setBusy(false);
    }
  }

  return (
    <SettingRow id="settings-unity-github-history" label="GitHub 版の改変履歴を引き継ぐ" stacked
      help="引き継ぎ用 ZIP に含まれない履歴を、この PC に残っている GitHub 版のデータからコピーします。Unity を閉じてから検索してください。">
      <div className="lhv-settings-stack">
        <div className="row-actions">
          <button type="button" className="button secondary" disabled={busy} onClick={() => void scan()}>
            GitHub 版の履歴を探す
          </button>
        </div>
        {items?.length === 0 && (
          <p className="meta">GitHub 版の登録情報が見つかりません。履歴フォルダが残っている場合は、下の「保存済み履歴を別フォルダへ救出」から指定できます。</p>
        )}
        {!!items?.length && <>
          <p className="meta project-sync-path">コピー先（Store 版の標準フォルダ）　{destination}</p>
          {items.map((item) => (
            <div className="project-sync-card" key={item.projectPath}>
              <strong>{item.displayName}</strong>
              <p className="meta project-sync-path">{item.projectPath}</p>
              {item.lastCapturedAt && <p className="meta">最終記録　{formatHistoryDate(item.lastCapturedAt)}</p>}
              {item.unavailable ? <p className="meta">{item.unavailable}</p> : (
                <button className="button primary" type="button" disabled={busy || !destination}
                  onClick={() => void copy(item)}>
                  {pending === item.storeId ? "コピーと検証中…" : "この履歴を引き継ぐ…"}
                </button>
              )}
            </div>
          ))}
          <p className="meta">引き継ぎ後は「改変履歴を使う」をオンにし、「改変履歴」で内容を確認してください。自動記録は「再開」を押すまで始まりません。</p>
        </>}
        <div role="status">{message}</div>
      </div>
    </SettingRow>
  );
}
