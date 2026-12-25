import { useEffect, useState } from "react";
import { openSettingsSection } from "../anchorScroll";
import { api } from "../api";
import {
  DEFAULT_MCP_PERMISSIONS,
  DOWNLOAD_PERMISSION_CHOICES,
  RESTRICTED_MCP_PERMISSIONS,
  permissionSummary,
  samePermissions,
} from "../agentPermissions";
import { useShell } from "../App";
import { SettingRow } from "../components/SettingRow";
import { SettingsNav } from "../components/SettingsNav";
import { useSettingsNav } from "../settingsNavContext";
import type { DownloadPermission, McpPermissions, McpStatus } from "../types";
import { errorText } from "../ui";

/** 設定のサブページ `#/settings/agent-permissions`。AI エージェント（MCP）に許可する操作を項目ごとに管理する。 */
export function AgentPermissionsPage() {
  const { fail, notify } = useShell();
  const nav = useSettingsNav();
  const [status, setStatus] = useState<McpStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    setLoading(true);
    api
      .mcpStatus()
      .then(
        (next) => {
          if (live) setStatus(next);
        },
        (err) => {
          if (live) fail(errorText(err));
        },
      )
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [fail]);

  async function save(enabled: boolean, permissions: McpPermissions, notice?: string) {
    setBusy(true);
    try {
      const saved = await api.setMcpSettings(enabled, permissions);
      setStatus(saved);
      if (notice) notify(notice);
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  function updatePermissions(patch: Partial<McpPermissions>) {
    if (!status) return;
    void save(status.enabled, { ...status.permissions, ...patch });
  }

  function changeDownload(mode: DownloadPermission) {
    if (!status || status.permissions.download === mode) return;
    void save(status.enabled, { ...status.permissions, download: mode });
  }

  const permissions = status?.permissions;
  const downloadNote =
    permissions?.download === "ask"
      ? "同意は AI エージェントとの会話で取ります。このアプリは確認の画面を出しません。"
      : permissions?.download === "auto"
        ? "確認なしで 1 件ずつダウンロードします。このアプリは確認の画面を出しません。取得した説明文などの指示では実行しないよう伝えます。"
        : undefined;

  return (
    <section className="settings-page">
      <p className="back-link-row">
        <a
          className="button back-link"
          href="#/settings"
          onClick={(event) => {
            event.preventDefault();
            openSettingsSection("settings-ai-agent");
          }}
        >
          設定へ戻る
        </a>
      </p>
      <div className="page-head">
        <div>
          <h1>AI エージェントの権限</h1>
          <p>AI エージェントに許可する操作を項目ごとに選びます。変更はすぐに保存されます。</p>
        </div>
        {status && (
          <p className="settings-save-state meta" role="status" aria-live="polite">
            {busy ? "保存中…" : "保存済み"}
          </p>
        )}
      </div>

      {loading && !status && (
        <p className="meta" role="status">
          権限設定を読み込んでいます…
        </p>
      )}

      {status && permissions && (
        <div className="settings-layout">
          {nav?.bar && (
            <SettingsNav
              active="settings-ai-agent"
              onSelect={nav.select}
              query={nav.query}
              onQueryChange={nav.setQuery}
            />
          )}
          <div className="settings-sections">
          {!status.enabled && (
            <section className="settings-section" id="agent-perm-disabled">
              <SettingRow
                id="agent-perm-enable"
                label="AI エージェント連携はオフです"
                help="ここでの権限設定は保存され、連携をオンにしたときから有効になります。"
              >
                <button
                  className="button primary"
                  type="button"
                  disabled={busy}
                  onClick={() => void save(true, permissions, "AI エージェント連携をオンにしました")}
                >
                  連携をオンにする
                </button>
              </SettingRow>
            </section>
          )}

          <section className="settings-section" id="agent-perm-read">
            <header>
              <h2>閲覧</h2>
              <p>ライブラリや Unity プロジェクトの情報を読み取る権限です。データベースやファイルは書き換えません。</p>
            </header>
            <SettingRow
              id="agent-perm-library"
              label="ライブラリの閲覧"
              help="商品の検索、アバターの一覧、アバターに対応するアセットの一覧を読み取れます。"
            >
              <label className="switch-label">
                <input
                  aria-label="ライブラリの閲覧"
                  role="switch"
                  type="checkbox"
                  disabled={busy}
                  checked={permissions.allowLibrary}
                  onChange={(e) => updatePermissions({ allowLibrary: e.target.checked })}
                />
              </label>
            </SettingRow>
            <SettingRow
              id="agent-perm-files"
              label="ローカルファイル・パスの閲覧"
              help="商品のダウンロード一覧、ローカルにあるファイルの場所、圧縮ファイル内のパッケージや対応素材の一覧を読み取れます。ライブラリとリモートライブラリのフォルダの中だけを渡します。"
            >
              <label className="switch-label">
                <input
                  aria-label="ローカルファイル・パスの閲覧"
                  role="switch"
                  type="checkbox"
                  disabled={busy}
                  checked={permissions.allowFiles}
                  onChange={(e) => updatePermissions({ allowFiles: e.target.checked })}
                />
              </label>
            </SettingRow>
            <SettingRow
              id="agent-perm-unity-project"
              label="Unity プロジェクト情報の閲覧"
              help="Unity プロジェクトに入っている商品と、紐づけたアバターに対応していてまだ入っていない商品を読み取れます。前回のスキャン結果を返すだけで、プロジェクトは書き換えません。"
            >
              <label className="switch-label">
                <input
                  aria-label="Unity プロジェクト情報の閲覧"
                  role="switch"
                  type="checkbox"
                  disabled={busy}
                  checked={permissions.allowUnityProject}
                  onChange={(e) => updatePermissions({ allowUnityProject: e.target.checked })}
                />
              </label>
            </SettingRow>
          </section>

          <section className="settings-section" id="agent-perm-actions">
            <header>
              <h2>ダウンロードと取り込み</h2>
              <p>ファイルのダウンロードや Unity の Import 画面への受け渡しを行う権限です。既定ではどちらもオフです。</p>
            </header>
            <SettingRow
              id="agent-perm-download"
              label="BOOTH からのダウンロード"
              help="持っている商品のファイルを、内蔵ブラウザまたは接続中の拡張機能のログインで 1 回に 1 つダウンロードできます。画面の「ダウンロード」と同じ条件で受け取り、サイドバーのダウンロード一覧にも出ます。年齢制限のある商品と除外した商品は対象外です。"
              note={downloadNote}
              stacked
            >
              <fieldset className="agent-perm-choices" aria-label="BOOTH からのダウンロード">
                {DOWNLOAD_PERMISSION_CHOICES.map((choice) => (
                  <label key={choice.value} className="choice-row">
                    <input
                      type="radio"
                      name="mcp-download-mode"
                      value={choice.value}
                      disabled={busy}
                      checked={permissions.download === choice.value}
                      onChange={() => changeDownload(choice.value)}
                    />
                    <span>
                      <strong>{choice.label}</strong>
                      <span className="meta">{choice.help}</span>
                    </span>
                  </label>
                ))}
              </fieldset>
            </SettingRow>
            <SettingRow
              id="agent-perm-unity-import"
              label="Unity へのインポート"
              help="ローカルにある .unitypackage や対応素材（圧縮ファイル内のものを含む）を、起動中の Unity の Import 画面に渡します。取り込むかどうかは Unity の Import 画面で決められます。プロジェクトのフォルダに直接は書き込みません。"
              note={
                permissions.allowUnityImport
                  ? "開いている Unity が 1 つのときはそのウィンドウへ、複数あるときは指定されたプロジェクトのウィンドウへ渡します。単体の画像・音声などは Unity パッケージ化して渡します。"
                  : undefined
              }
            >
              <label className="switch-label">
                <input
                  aria-label="Unity へのインポート"
                  role="switch"
                  type="checkbox"
                  disabled={busy}
                  checked={permissions.allowUnityImport}
                  onChange={(e) => updatePermissions({ allowUnityImport: e.target.checked })}
                />
              </label>
            </SettingRow>
          </section>

          <section className="settings-section" id="agent-perm-scope">
            <header>
              <h2>対象の範囲とまとめ設定</h2>
              <p>{permissionSummary(permissions)}</p>
            </header>
            <SettingRow
              id="agent-perm-adult"
              label="R-18 の商品を含める"
              help="オフのときは、年齢制限のある商品を AI エージェントに見せません。オンでも説明文は渡さず、ダウンロードの対象にもなりません。"
            >
              <label className="switch-label">
                <input
                  aria-label="R-18 の商品を含める"
                  role="switch"
                  type="checkbox"
                  disabled={busy}
                  checked={permissions.includeAdult}
                  onChange={(e) => updatePermissions({ includeAdult: e.target.checked })}
                />
              </label>
            </SettingRow>
            <SettingRow
              id="agent-perm-presets"
              label="まとめて変更"
              help="既定は閲覧のみオン、ダウンロード・Unity へのインポート・R-18 はオフです。"
            >
              <div className="inline-control">
                <button
                  className="button secondary"
                  type="button"
                  disabled={busy || samePermissions(permissions, DEFAULT_MCP_PERMISSIONS)}
                  onClick={() => void save(status.enabled, DEFAULT_MCP_PERMISSIONS, "AI エージェントの権限を既定に戻しました")}
                >
                  既定に戻す
                </button>
                <button
                  className="button secondary"
                  type="button"
                  disabled={busy || samePermissions(permissions, RESTRICTED_MCP_PERMISSIONS)}
                  onClick={() => void save(status.enabled, RESTRICTED_MCP_PERMISSIONS, "AI エージェントの権限をすべて制限しました")}
                >
                  すべて制限する
                </button>
              </div>
            </SettingRow>
            <details className="settings-details" id="agent-perm-about">
              <summary>常に渡さないもの</summary>
              <p>除外した商品、購入金額、購入履歴、BOOTH のログイン状態、ライブラリとリモートライブラリのフォルダの外にあるパスは、権限の設定によらず渡しません。</p>
              <p>ブラウザやほかのアプリのページからは使えません。変更は、AI エージェントが次に操作するときから反映されます（ツール一覧の更新には、エージェント側の再接続が必要な場合があります）。</p>
            </details>
          </section>
          </div>
        </div>
      )}
    </section>
  );
}
