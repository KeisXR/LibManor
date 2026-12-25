import { useEffect, useState } from "react";
import { api, assetUpdates, isTauri, openBoothLink } from "../api";
import { useShell } from "../App";
import { formatLogTime } from "../classificationLog";
import { copyWithFeedback } from "../clipboard";
import { contextMenuProps, useContextMenu } from "../components/ContextMenu";
import { productName } from "../desktopProduct";
import { libraryHref } from "../purchases";
import type { AssetUpdateFile, AssetUpdateRecord, AssetUpdateStatus } from "../types";
import { errorText } from "../ui";
import { SettingsLink } from "../components/SettingsLink";

/** 検出履歴が空のときの案内。確認対象が無ければ、まず対象を決める設定へ案内する。 */
export function assetUpdateEmptyText(status: Pick<AssetUpdateStatus, "rows"> | null): { text: string; needsTargets: boolean } {
  const watched = status?.rows.filter((row) => row.enabled).length ?? 0;
  if (watched === 0) {
    return { text: "更新を確認する商品がまだありません。設定の「アセットの更新」で確認対象を選ぶと、見つけた変更がここに残ります。", needsTargets: true };
  }
  return { text: `確認対象 ${watched} 件で、まだ変更は見つかっていません。`, needsTargets: false };
}

function Files({ files }: { files: AssetUpdateFile[] }) {
  const { notify, fail } = useShell();
  const menu = useContextMenu();
  if (!files.length) return <>なし</>;
  return <ul>{files.map(file => {
    const downloadUrl = file.downloadableId ? `https://booth.pm/downloadables/${file.downloadableId}` : null;
    return <li key={JSON.stringify(file)} {...contextMenuProps(menu, () => {
      if (downloadUrl) {
        const url = downloadUrl;
        return [
          {
            label: "ダウンロード URL を開く",
            onSelect: () => void openBoothLink(url).catch(err => fail(errorText(err))),
          },
          {
            label: "ダウンロード URL をコピー",
            onSelect: () => copyWithFeedback(url, "ダウンロード URL をコピーしました", notify, fail),
          },
          { kind: "separator" },
          {
            label: "ファイル名をコピー",
            onSelect: () => copyWithFeedback(file.filename, "ファイル名をコピーしました", notify, fail),
          },
        ];
      }
      return [
        {
          label: "ファイル名をコピー",
          onSelect: () => copyWithFeedback(file.filename, "ファイル名をコピーしました", notify, fail),
        },
      ];
    }, { label: `${file.filename} の操作` })}>
      {file.filename}{file.variation && `（${file.variation}）`}
      {downloadUrl && <div><code>{downloadUrl}</code></div>}
    </li>;
  })}</ul>;
}

export function AssetUpdateLogPage({ onAcknowledge }: { onAcknowledge: () => void }) {
  const { fail, notify, revision } = useShell();
  const menu = useContextMenu();
  const [status, setStatus] = useState<AssetUpdateStatus | null>(null);
  const [records, setRecords] = useState<AssetUpdateRecord[] | null>(null);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let alive = true;
    let request = 0;
    let stop = () => {};
    const refresh = async () => {
      const id = ++request;
      try {
        const [next, history] = await Promise.all([assetUpdates.status(), assetUpdates.history()]);
        if (alive && id === request) { setStatus(next); setRecords(history); setError(null); }
      } catch (err) { if (alive && id === request) setError(errorText(err)); }
    };
    void refresh();
    if (isTauri()) void import("@tauri-apps/api/event").then(({ listen }) => listen("asset-updates-changed", () => void refresh())).then(unlisten => { if (alive) stop = unlisten; else unlisten(); });
    return () => { alive = false; stop(); };
  }, [revision, reload]);
  const candidates = status?.rows.filter(row => row.enabled && row.changes.length) ?? [];
  const titles = new Map(status?.rows.map(row => [row.boothId, row.title]));
  const openProduct = (id: string) => void openBoothLink(`https://booth.pm/ja/items/${id}`).catch(err => fail(errorText(err)));
  const openInApp = (boothId: string) => {
    void api.productLibraryLink(boothId).then(
      (link) => {
        const target = link ? libraryHref(link, boothId) : null;
        window.location.hash = target ?? `#/import/item/${encodeURIComponent(boothId)}`;
      },
      () => {
        window.location.hash = `#/import/item/${encodeURIComponent(boothId)}`;
      },
    );
  };
  async function acknowledge(boothId: string) {
    setSaving(true);
    try {
      setStatus(await assetUpdates.configure({ boothId, acknowledge: true }));
      setReload(n => n + 1);
      onAcknowledge();
    }
    catch (err) { fail(errorText(err)); }
    finally { setSaving(false); }
  }
  async function unwatch(boothId: string, title: string) {
    setSaving(true);
    try {
      setStatus(await assetUpdates.configure({ boothId, enabled: false }));
      setReload(n => n + 1);
      notify(`「${title}」を更新確認の対象から外しました`);
    }
    catch (err) { fail(errorText(err)); }
    finally { setSaving(false); }
  }
  return <section className="log-page">
    <div className="page-head"><div><h1>アセット更新記録</h1>
      <p className="meta">{productName}が差分を見つけた日時を表示します。BOOTHでの公開日時とは異なります。</p></div></div>
    {status?.running && <p role="status">アセットの更新を確認中… {status.progress ? `${status.progress.done} / ${status.progress.total} 件` : "確認の準備中です。"}</p>}
    {error && <div className="banner error" role="alert">{error} <button className="button secondary" type="button" onClick={() => setReload(n => n + 1)}>再読み込み</button></div>}
    {candidates.length > 0 && <details open id="asset-update-pending">
      <summary>未確認の更新 <span className="label-detail">{candidates.length} 件</span></summary>
      <ul className="log-entries">{candidates.map(row => {
        const itemUrl = `https://booth.pm/ja/items/${row.boothId}`;
        return <li className="log-entry" key={row.boothId} {...contextMenuProps(menu, () => [
          {
            label: "BOOTH で確認",
            onSelect: () => openProduct(row.boothId),
          },
          {
            label: "アプリ内で商品を開く",
            restoreFocus: false,
            onSelect: () => openInApp(row.boothId),
          },
          {
            label: "確認済みにする",
            disabled: saving || status?.running,
            onSelect: () => void acknowledge(row.boothId),
          },
          { kind: "separator" },
          {
            label: "商品名をコピー",
            onSelect: () => copyWithFeedback(row.title, "商品名をコピーしました", notify, fail),
          },
          {
            label: "BOOTH URL をコピー",
            onSelect: () => copyWithFeedback(itemUrl, "BOOTH URL をコピーしました", notify, fail),
          },
          {
            label: "商品ID をコピー",
            onSelect: () => copyWithFeedback(row.boothId, "商品ID をコピーしました", notify, fail),
          },
          {
            label: "更新確認の対象から外す",
            disabled: saving || status?.running,
            onSelect: () => void unwatch(row.boothId, row.title),
          },
        ], { label: `${row.title} の操作` })}>
          <strong>{row.title}</strong><p className="meta">{row.changes.join("・")}</p>
          <div className="row-actions"><button type="button" className="button secondary" onClick={() => openProduct(row.boothId)}>BOOTH で確認</button>
            <button type="button" className="button secondary" disabled={saving || status?.running} onClick={() => void acknowledge(row.boothId)}>確認済みにする</button></div>
        </li>;
      })}</ul>
    </details>}
    <h2 id="asset-update-history">検出履歴</h2>
    {records === null && !error && <p role="status">読み込み中…</p>}
    {records?.length === 0 && (() => {
      const empty = assetUpdateEmptyText(status);
      return <div className="empty">
        <p>{empty.text}</p>
        {empty.needsTargets && <SettingsLink section="settings-asset-updates">アセットの更新の設定を開く</SettingsLink>}
      </div>;
    })()}
    <ul className="log-entries">{records?.map((record, index) => {
      const title = titles.get(record.boothId) ?? `商品 ${record.boothId}`;
      const itemUrl = `https://booth.pm/ja/items/${record.boothId}`;
      return <li className="log-entry" key={`${record.boothId}:${record.detectedAt}:${index}`} {...contextMenuProps(menu, () => [
        {
          label: "BOOTH で確認",
          onSelect: () => openProduct(record.boothId),
        },
        {
          label: "アプリ内で商品を開く",
          restoreFocus: false,
          onSelect: () => openInApp(record.boothId),
        },
        { kind: "separator" },
        {
          label: "商品名をコピー",
          onSelect: () => copyWithFeedback(title, "商品名をコピーしました", notify, fail),
        },
        {
          label: "BOOTH URL をコピー",
          onSelect: () => copyWithFeedback(itemUrl, "BOOTH URL をコピーしました", notify, fail),
        },
        {
          label: "商品ID をコピー",
          onSelect: () => copyWithFeedback(record.boothId, "商品ID をコピーしました", notify, fail),
        },
      ], { label: `${title} の操作` })}>
        <div className="log-entry-head"><strong>{title}</strong>
          <button className="button secondary" type="button" onClick={() => openProduct(record.boothId)}>BOOTH で確認</button></div>
        <p className="meta"><time dateTime={record.detectedAt}>{formatLogTime(record.detectedAt)}</time> ・{record.source === "library" ? "ライブラリの読み込み" : "公開情報の確認"}</p>
        {record.descriptionChanged && <p>商品説明が変更されました。</p>}
        {(record.removed.length > 0 || record.added.length > 0) && <dl className="log-changes">
          <dt>変更前（外れたファイル）</dt><dd><Files files={record.removed} /></dd>
          <dt>変更後（追加されたファイル）</dt><dd><Files files={record.added} /></dd>
        </dl>}
      </li>;
    })}</ul>
  </section>;
}
