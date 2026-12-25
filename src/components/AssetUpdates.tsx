import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, assetUpdates, openExternal } from "../api";
import { useShell } from "../App";
import { assetUpdateListStartsOpen, assetUpdateListSummary } from "../assetUpdatesUi";
import type { AssetUpdateConfigure, AssetUpdateStatus, ProductOption } from "../types";
import { errorText } from "../ui";
import { SettingRow } from "./SettingRow";

export function AssetUpdates({ hidden = false }: { hidden?: boolean }) {
  const { fail } = useShell();
  const [status, setStatus] = useState<AssetUpdateStatus | null>(null);
  const [products, setProducts] = useState<ProductOption[]>([]);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState("");
  const [listQuery, setListQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [page, setPage] = useState(0);
  const [pending, setPending] = useState(false);
  const [checking, setChecking] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const statusRequest = useRef(0);
  const checkRequest = useRef(0);
  const observedRunning = useRef(false);
  const wasHidden = useRef(hidden);
  const load = useCallback(async () => {
    const request = ++statusRequest.current;
    const next = await assetUpdates.status();
    if (request !== statusRequest.current) return;
    setStatus(next);
    if (next.running) observedRunning.current = true;
    else if (observedRunning.current) setChecking(false);
  }, []);
  useEffect(() => {
    let alive = true;
    void Promise.all([assetUpdates.status(), api.productOptions()]).then(([s, p]) => {
      if (!alive) return;
      setStatus(s);
      setProducts(p);
      setListOpen(assetUpdateListStartsOpen(s.rows.length));
    }, (err: unknown) => { if (alive) fail(errorText(err)); });
    return () => { alive = false; };
  }, [fail]);
  useEffect(() => {
    if (hidden) {
      wasHidden.current = true;
      return;
    }
    let alive = true;
    let timer: number | undefined;
    const start = () => {
      if (timer !== undefined || pending || document.visibilityState === "hidden") return;
      timer = window.setInterval(() => {
        if (alive && document.visibilityState !== "hidden") void load().catch(() => {});
      }, 5000);
    };
    const stop = () => {
      if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
    };
    if (wasHidden.current && !pending && document.visibilityState !== "hidden") {
      wasHidden.current = false;
      void load().catch(() => {});
    }
    start();
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        stop();
      } else {
        wasHidden.current = false;
        if (alive && !pending) void load().catch(() => {});
        start();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      alive = false;
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [hidden, pending, load]);
  async function configure(input: AssetUpdateConfigure) {
    statusRequest.current++;
    setPending(true);
    try { setStatus(await assetUpdates.configure(input)); }
    catch (err) { fail(errorText(err)); }
    finally { setPending(false); }
  }
  async function check() {
    const request = ++checkRequest.current;
    observedRunning.current = false;
    setChecking(true);
    try {
      const next = await assetUpdates.check();
      if (request === checkRequest.current) { statusRequest.current++; setStatus(next); }
    }
    catch (err) { if (request === checkRequest.current) fail(errorText(err)); }
    finally { if (request === checkRequest.current) setChecking(false); }
  }
  const trackedIds = useMemo(
    () => new Set((status?.rows ?? []).map((r) => r.boothId)),
    [status?.rows],
  );
  const options = useMemo(() => {
    if (hidden) return [];
    const needle = query.toLowerCase();
    const out: ProductOption[] = [];
    for (const p of products) {
      if (trackedIds.has(p.boothId)) continue;
      if (needle && !`${p.title} ${p.boothId}`.toLowerCase().includes(needle)) continue;
      out.push(p);
      if (out.length >= 50) break;
    }
    return out;
  }, [hidden, products, trackedIds, query]);
  const matching = useMemo(() => {
    if (hidden || !listOpen) return [];
    const needle = listQuery.toLowerCase();
    return (status?.rows ?? []).filter(
      (r) =>
        (!needle || `${r.title} ${r.boothId}`.toLowerCase().includes(needle)) &&
        (filter === "all" || (filter === "changed" ? r.changes.length > 0 : Boolean(r.error))),
    );
  }, [hidden, listOpen, status?.rows, listQuery, filter]);
  const lastPage = Math.max(0, Math.ceil(matching.length / 50) - 1);
  const currentPage = Math.min(page, lastPage);
  const visible = matching.slice(currentPage * 50, (currentPage + 1) * 50);
  const summary = useMemo(() => assetUpdateListSummary(status), [status]);
  const enabledCount = useMemo(() => status?.rows.filter((r) => r.enabled).length ?? 0, [status?.rows]);
  return (
    <div className="settings-subsection" id="settings-asset-updates">
      <h3 className="settings-subhead">アセットの更新</h3>
      <p className="settings-subsection-note">公開情報（商品説明・無料ファイル一覧）の変更を確認します。内蔵ブラウザが有効なときや、Chrome / Edge の拡張機能が接続されているときは、手動確認で最新の配布ファイル一覧も再読み込みします（同じ名前・番号のファイル差し替えは検出できません）。</p>
      <SettingRow
        id="settings-asset-updates-all"
        label="全商品をまとめて確認対象にする"
        badge={status ? <span className="badge">{enabledCount} / {status.totalProducts} 件対象</span> : undefined}
        help="今後追加する商品も含めて対象にします。一覧のスイッチをオフにすると、その商品だけ対象から外せます。このスイッチをオフにすると、全商品が確認対象から外れます。"
      >
        <label className="switch-label">
          <input
            aria-label="全商品をまとめて確認対象にする"
            role="switch"
            type="checkbox"
            checked={status?.allProducts ?? false}
            disabled={!status || pending}
            onChange={(e) => void configure({ allProducts: e.target.checked })}
          />
        </label>
      </SettingRow>
      <SettingRow
        id="settings-asset-updates-auto"
        label="1日1回自動で確認する"
        help="アプリ起動中、確認対象の商品を自動で比較します。ファイルの自動ダウンロードや適用は行いません。"
      >
        <label className="switch-label">
          <input
            aria-label="1日1回自動で確認する"
            role="switch"
            type="checkbox"
            checked={status?.automatic ?? false}
            disabled={!status || pending}
            onChange={(e) => void configure({ automatic: e.target.checked })}
          />
        </label>
      </SettingRow>
      <SettingRow
        id="settings-asset-updates-check"
        label="確認対象と実行"
        help="「今すぐ確認」では、内蔵ブラウザが有効なときや拡張機能が接続されているとき、BOOTH ライブラリから最新のファイル情報も再読み込みして商品カードへ反映し、あわせて商品説明と無料ファイル一覧を比較します。"
        note={<span role="status">{summary}</span>}
      >
        <div className="inline-control">
          {Boolean(status?.rows.length) && (
            <button
              type="button"
              className="button secondary"
              aria-expanded={listOpen}
              aria-controls="asset-update-list-panel"
              onClick={() => setListOpen((open) => !open)}
            >
              {listOpen ? "一覧を閉じる" : "一覧を表示"}
            </button>
          )}
          <button
            type="button"
            className="button primary"
            disabled={pending || checking || status?.running || !status?.rows.some((r) => r.enabled)}
            onClick={() => void check()}
          >
            {checking || status?.running ? "確認中…" : "今すぐ確認"}
          </button>
          {(checking || status?.running) && (
            <button type="button" className="button secondary" disabled={pending} onClick={() => void configure({ automatic: false })}>
              {status?.automatic ? "自動確認をオフ" : "確認を中止"}
            </button>
          )}
        </div>
      </SettingRow>
      <SettingRow
        id="settings-asset-updates-add"
        label="確認対象に個別追加"
        help="特定の商品だけを確認対象に追加したいときに選べます。"
        stacked
      >
        <div className="inline-control asset-update-add-row">
          <input type="search" aria-label="更新確認する商品を検索" placeholder="商品名・BOOTH ID で検索" value={query} onChange={(e) => { setQuery(e.target.value); setSelected(""); }} />
          <select aria-label="更新確認する商品" value={selected} onChange={(e) => setSelected(e.target.value)}>
            <option value="">登録済みの商品を選択</option>
            {options.map((p) => <option key={p.boothId} value={p.boothId}>{p.title}</option>)}
          </select>
          <button type="button" className="button secondary" disabled={!selected || pending || !status} onClick={() => { void configure({ boothId: selected, enabled: true }); setSelected(""); }}>確認対象に追加</button>
        </div>
      </SettingRow>
      {Boolean(status?.rows.length) && listOpen && (
        <div id="asset-update-list-panel" className="asset-update-panel">
          <div className="inline-control asset-update-filters">
            <input type="search" aria-label="確認対象の商品を絞り込む" placeholder="確認対象の商品名・BOOTH ID" value={listQuery} onChange={(e) => { setListQuery(e.target.value); setPage(0); }} />
            <select aria-label="確認結果で絞り込む" value={filter} onChange={(e) => { setFilter(e.target.value); setPage(0); }}>
              <option value="all">すべての結果</option>
              <option value="changed">更新あり</option>
              <option value="error">確認失敗</option>
            </select>
            <span className="meta">{matching.length} 件</span>
          </div>
          <ul className="asset-update-list">
            {visible.map((r) => (
              <li key={r.boothId}>
                <label className="switch-label">
                  <input role="switch" type="checkbox" checked={r.enabled} disabled={pending} onChange={(e) => void configure({ boothId: r.boothId, enabled: e.target.checked })} />
                  <span className="asset-update-title" title={r.title}>{r.title}</span>
                </label>
                <p role="status">{r.error ? `確認失敗：${r.error}` : r.changes.length ? `更新あり：${r.changes.join("・")}` : r.checkedAt ? "比較できる公開情報に変更なし" : "未確認"}</p>
                {r.error && r.changes.length > 0 && <p>前回の更新：{r.changes.join("・")}</p>}
                <p>最終確認：{r.checkedAt ? new Date(r.checkedAt).toLocaleString() : "未確認"}</p>
                <div className="inline-control">
                  <button type="button" className="button secondary" onClick={() => void openExternal(`https://booth.pm/ja/items/${r.boothId}`).catch((err: unknown) => fail(errorText(err)))}>BOOTH で確認</button>
                  {r.changes.length > 0 && (
                    <button type="button" className="button secondary" disabled={pending || checking || status?.running} onClick={() => void configure({ boothId: r.boothId, acknowledge: true })}>確認済みにする</button>
                  )}
                </div>
              </li>
            ))}
          </ul>
          {matching.length > 50 && (
            <div className="inline-control">
              <button type="button" className="button secondary" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>前の50件</button>
              <span className="meta">{currentPage + 1} / {lastPage + 1} ページ</span>
              <button type="button" className="button secondary" disabled={currentPage === lastPage} onClick={() => setPage(currentPage + 1)}>次の50件</button>
            </div>
          )}
        </div>
      )}
      <details className="settings-details" id="settings-asset-updates-about">
        <summary>確認のしかたについて</summary>
        <p>自動確認をオフにすると、次からの確認は行いません。実行中の確認は、その時点で始まっていた通信だけ完了することがあります。</p>
        <p>ログインや年齢確認が必要な商品は、確認できなかったものとして扱います。BOOTH に届かなかったときは、自動確認を1時間以上あけてから続けます。</p>
      </details>
    </div>
  );
}
