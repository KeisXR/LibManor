import { useEffect, useState } from "react";
import { api } from "../api";
import { useShell } from "../App";
import { errorText } from "../ui";
import { SettingRow } from "./SettingRow";

/** Settings for the built-in browser's library walk: access interval and diagnostics. */
export function BuiltinBrowserAccessSettings() {
  const { notify, fail } = useShell();
  const [intervalMs, setIntervalMs] = useState(1000);
  const [intervalReady, setIntervalReady] = useState(false);
  const [logPath, setLogPath] = useState("");
  const [logText, setLogText] = useState("");

  async function refreshLog() {
    try {
      const diagnostic = await api.boothBrowserLog();
      setLogPath(diagnostic.path);
      setLogText(diagnostic.text);
    } catch (err) {
      setLogText(errorText(err));
    }
  }

  useEffect(() => {
    let alive = true;
    void api.boothPageInterval().then(
      (value) => {
        if (alive) {
          setIntervalMs(value);
          setIntervalReady(true);
        }
      },
      (err: unknown) => {
        if (alive) fail(errorText(err));
      },
    );
    return () => {
      alive = false;
    };
  }, []);

  async function changeInterval(value: number) {
    if (!intervalReady || value === intervalMs) return;
    try {
      await api.setBoothPageInterval(value);
      setIntervalMs(value);
      const label = value === 750 ? "高速" : "通常";
      notify(`BOOTH へのアクセス速度を「${label}」に変更しました`);
    } catch (err) {
      fail(errorText(err));
    }
  }

  return (
    <>
      <SettingRow
        id="settings-booth-interval"
        label="BOOTH へのアクセス速度"
        help="「通常」をおすすめします。「高速」にすると BOOTH へのアクセス頻度が上がります。"
      >
        <select
          aria-label="BOOTH へのアクセス速度（ライブラリの取り込み・購入履歴）"
          value={intervalMs}
          disabled={!intervalReady}
          onChange={(event) => void changeInterval(Number(event.target.value))}
        >
          <option value={1000}>通常</option>
          <option value={750}>高速</option>
        </select>
      </SettingRow>
      <details className="settings-details" id="settings-booth-interval-about">
        <summary>読み込みの仕組みについて</summary>
        <p>高速設定でもアクセス制限を回避するものではありません。ログインと年齢確認は開いたブラウザで行います。</p>
        <p>インポート画面からの取り込みは商品情報だけを読み込み、ファイルはダウンロードしません。公開の商品情報は1件ずつ十分な間隔をあけて確認します。年齢制限の商品は確認しません。</p>
      </details>
      <details className="settings-details" id="settings-browser-troubleshooting" onToggle={(event) => { if (event.currentTarget.open) void refreshLog(); }}>
        <summary>内蔵ブラウザのトラブルシューティング</summary>
        <div className="row-actions" style={{ marginTop: 12 }}>
          <button className="button secondary" type="button" onClick={() => void refreshLog()}>
            診断情報を更新
          </button>
        </div>
        <p className="meta">
          記録にパスワードやページのクエリは入れません。
          {logPath ? ` ファイルは ${logPath} です。` : ""}
        </p>
        <pre className="browser-log">{logText || "まだ記録はありません"}</pre>
      </details>
    </>
  );
}

