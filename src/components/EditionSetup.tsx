import { useEffect, useState } from "react";
import { edition, listenProgress, type EditionStatus } from "../api";
import { confirmAction } from "../confirm";
import { errorText } from "../ui";
import "../editionSetup.css";

const name = (store: boolean) => store ? "Microsoft Store 版" : "GitHub 版";
const count = (n: number) => n.toLocaleString("ja-JP");
const warnings = {
  export: "購入履歴やアカウント情報を含む、暗号化されていない ZIP です。本人だけが使う、同期されないフォルダを選んでください。素材、Unity プロジェクト、改変履歴、ログイン状態、接続鍵は含みません。書き出しますか？",
  import: "自分で作った LibManor 引き継ぎ用 ZIP だけを読み込んでください。登録内容と購入履歴を新しいライブラリに復元しますか？",
  new: "空のライブラリを作成しますか？ 引き継ぎ用 ZIP は新規作成前だけ読み込めます。",
  settings: "必要なデータを退避しましたか？ Store 版を削除すると内部データを失います。GitHub 版ではアプリデータの削除を選ばないでください。Windows の設定を開きますか？",
  compare: "配布元、版、確認日時、件数だけをユーザーフォルダに一時保存します。もう一方の版で 15 分間だけ確認できます。続けますか？",
};

export function EditionSetup() {
  const [status, setStatus] = useState<EditionStatus>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [progress, setProgress] = useState("");

  async function refresh() {
    const next = await edition.status();
    setStatus(old => {
      const previous = old?.previous;
      if (!next.previous && previous && old.other === next.other && previous.time * 1000 + 900000 > Date.now()) {
        return { ...next, previous };
      }
      return next;
    });
  }
  useEffect(() => {
    void refresh().catch(e => setError(errorText(e))).finally(() => setBusy(false));
    const stop = listenProgress(p => { if (p.job === "library-transfer") setProgress(p.message); });
    return () => { void stop.then(fn => fn()); };
  }, []);
  useEffect(() => {
    if (!status?.previous) return;
    const delay = status.previous.time * 1000 + 900000 - Date.now();
    const timer = window.setTimeout(() => setStatus(s => s && ({ ...s, previous: null })), Math.max(delay, 0));
    return () => clearTimeout(timer);
  }, [status?.previous]);

  async function act(action: Parameters<typeof edition.act>[0] | "refresh") {
    if (busy) return;
    if (action in warnings && !await confirmAction(warnings[action as keyof typeof warnings])) return;
    setBusy(true);
    setError("");
    setProgress("");
    try {
      if (action !== "refresh") {
        const result = await edition.act(action);
        if (result) setMessage(result);
        if (action === "exit" || action === "continue" || action === "prepare") return;
      }
      await refresh();
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  const s = status;
  const fresh = s?.fresh && !s.counts && !s.unreadable;
  const blocked = s?.other || s?.detectionFailed;
  const current = name(!!s?.store);
  const other = name(!s?.store);
  const button = (action: Parameters<typeof act>[0], label: string, primary = false) =>
    <button type="button" disabled={busy} className={primary ? "primary" : undefined} onClick={() => void act(action)}>{label}</button>;

  return <main className="edition-setup">
    <section>
      <header><img src="/libmanor.svg" alt="" width="28" height="28" />LibManor</header>
      {s && <>
        <h1>{s.detectionFailed ? "もう一方の版の登録を確認できません" :
          s.other ? "GitHub 版と Microsoft Store 版がインストールされています" :
          fresh ? "ライブラリを準備しましょう" : "ライブラリの引き継ぎ"}</h1>
        <p>今開いているのは <strong>{current}</strong> です。
          {s.detectionFailed ? "Windows の設定で登録を確認し、修復後に再確認してください。" :
           s.other ? "必要なデータをそれぞれ退避した後、使わない版をアンインストールしてください。" :
           fresh ? "乗り換える場合は、新しく始める前に ZIP を読み込んでください。" :
           "ライブラリは配布版ごとに独立しています。"}</p>
        {!fresh || blocked ? <>
          <table>
            <thead><tr><th>配布元</th><th>状態</th><th>登録アセット</th><th>所持アバター</th><th>マイセット</th><th>注文</th></tr></thead>
            <tbody>{[true, false].map(own => {
              if (!own && !blocked) return null;
              const c = own ? s.counts : s.previous?.counts;
              return <tr key={String(own)}>
                <th scope="row">{own ? current : other}<small>{own ? s.version : s.other}</small></th>
                <td>{own ? <strong>起動中（この画面）</strong> : s.other ? "インストール済み" : "判定できません"}
                  {!own && s.previous && <small>前回 {new Date(s.previous.time * 1000).toLocaleString("ja-JP")}</small>}</td>
                {c ? <><td><strong>{count(c.assets)} 件</strong></td><td>{count(c.avatars)} 体</td><td>{count(c.sets)} 件</td><td>{count(c.orders)} 件</td></> :
                  <td colSpan={4}>{own ? s.unreadable ? "確認できません" : "未作成" : "未確認"}</td>}
              </tr>;
            })}</tbody>
          </table>
          <p className="edition-note">アセットは商品ごとの登録数です。複数のファイルがある商品も 1 件です。件数だけでは削除の可否を判断できません。</p>
        </> : null}
        {s.unreadable && <p role="alert">保存先に既存のファイルがあるか、データを読み取れません。削除せず、元の版でデータを確認してください。</p>}
        {s.other && <p>{other} の件数を確認するには、この画面を終了してスタートから {other} を開きます。比較用に件数を残すと、もう一方で両方の件数を確認できます。</p>}
        <aside>
          <strong>{fresh ? "引き継げるもの" : "乗り換え前の確認"}</strong>
          <p>商品、手動分類、購入履歴、マイセット、サムネイルとカバー画像を引き継ぎます。素材と Unity プロジェクトは再指定し、BOOTH の再ログイン、拡張の再ペアリング、Unity・MCP の再設定を行ってください。</p>
          {!fresh && <p>ZIP の復元確認後、移行先が形式 v1 に対応していることを確認してください。改変履歴は別途保全してください。Store 版の削除で内部データは失われます。GitHub 版ではアプリデータを削除しないでください。</p>}
        </aside>
        <div className="edition-actions">
          {s.counts && button(s.live ? "prepare" : "export", current + (s.live ? "を退避用に再起動" : "のデータを ZIP に退避"), true)}
          {s.other && s.counts && button("compare", "比較用に件数を残す")}
          {!blocked && fresh && <>{button("import", "引き継ぎ用 ZIP を読み込む", true)}{button("new", "新しく始める")}</>}
          {!blocked && !fresh && !s.unreadable && button("continue", s.counts ? "このデータで続ける" : "初回設定に進む")}
        </div>
      </>}
      <div role="status">{busy ? progress || "確認しています…" : message}</div>
      {error && <p role="alert">{error}</p>}
      <footer>{blocked && button("settings", "Windows の設定を開く")}{button("refresh", "再確認")}{button("exit", "終了")}</footer>
    </section>
  </main>;
}
