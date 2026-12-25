import { useEffect, useState } from "react";
import { api } from "../api";
import { permissionSummary } from "../agentPermissions";
import type { McpStatus } from "../types";
import { errorText } from "../ui";
import type { NotifyOptions } from "../notice";
import { SettingRow } from "./SettingRow";
import { AgentClients } from "./AgentClients";
import { confirmAction } from "../confirm";

/** 設定の「AI エージェント」節。Unity を操作中の AI エージェントと連携する。 */
export function AgentSettings({ onNotify, onFail }: { onNotify: (message: string, action?: undefined, options?: NotifyOptions) => void; onFail: (message: string) => void }) {
  const [status, setStatus] = useState<McpStatus | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    api.mcpStatus().then((next) => { if (live) setStatus(next); }, (err) => onFail(errorText(err)));
    return () => { live = false; };
  }, [onFail]);

  async function toggleEnabled(enabled: boolean) {
    if (!status) return;
    setBusy(true);
    try {
      setStatus(await api.setMcpSettings(enabled, status.permissions));
    } catch (err) {
      onFail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function regenerate() {
    if (!await confirmAction("接続用のコードを作り直します。つながっている AI エージェントは、次の問い合わせから新しいコードを使います。")) return;
    setBusy(true);
    try {
      await api.regenerateMcpToken();
      onNotify("接続用のコードを作り直しました");
    } catch (err) {
      onFail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <SettingRow
        id="settings-ai-agent-enable"
        label="AI エージェント連携"
        badge={<span className="badge">ローカルのみ</span>}
        help="Unity を操作中の AI エージェント（Claude Code、Cursor など）と連携します。読み取り・ダウンロード・Unity へのインポート・R-18 の扱いは、権限画面で個別に許可・制限できます。"
        note={status?.enabled ? "このアプリを起動している間だけ使えます。" : undefined}
      >
        <label className="switch-label"><input aria-label="AI エージェント連携" role="switch" type="checkbox" disabled={busy || status == null} checked={status?.enabled ?? false} onChange={(e) => void toggleEnabled(e.target.checked)} /></label>
      </SettingRow>
      {status?.enabled && <div className="settings-sub-panel">
        <SettingRow
          id="settings-ai-agent-permissions"
          label="AI エージェントの権限"
          help="ライブラリの閲覧、ローカルファイル・パス、Unity プロジェクト情報、ダウンロード、Unity へのインポート、R-18 の扱いを個別に許可・制限します。"
          note={permissionSummary(status.permissions)}
        >
          <a className="button secondary" href="#/settings/agent-permissions">権限を管理</a>
        </SettingRow>
        <AgentClients onNotify={onNotify} onFail={onFail} />
        <SettingRow id="settings-ai-agent-config" label="接続用のコード" help="AI エージェントは、このアプリが用意したコードで接続します。作り直すと、つながっているエージェントは次の問い合わせから新しいコードを使います。">
          <div className="inline-control">
            <button className="button secondary" type="button" disabled={busy} onClick={() => void regenerate()}>接続用のコードを作り直す</button>
          </div>
        </SettingRow>
        <details className="settings-details" id="settings-ai-agent-about">
          <summary>AI エージェントに渡すもの</summary>
          <p>許可した範囲で、商品名・ショップ・種類とジャンル・対応アバター・説明の冒頭、ローカルにあるファイルの場所と圧縮ファイル内のパッケージや対応素材の名前、Unity プロジェクトの導入状況を渡します。ファイルの場所は、ライブラリとリモートライブラリのフォルダの中にあるものだけです。</p>
          <p>除外した商品、購入金額、BOOTH のログイン状態は渡しません。ブラウザやほかのアプリのページからは使えません。</p>
        </details>
      </div>}
    </>
  );
}
