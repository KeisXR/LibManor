import { useCallback, useEffect, useRef, useState } from "react";
import { api, onIndexEvent } from "../api";
import { baseName } from "../fileBrowser";
import type { InspectionEntry, InspectionPage } from "../types";
import { errorText } from "../ui";
import { createUnityRequestId, displayEntry, inspectDisplayOrder, sanitizeDisplayText } from "../unityOpen";
import { InspectFindings } from "./UnityOpenDialog";

type Baseline = { id: string; label: string };
export type InspectionControl = { open: (path: string) => void; summaries: Map<string, string>; refresh: () => void };

export function useFileInspection(paths: string[]) {
  const [selected, select] = useState("");
  const [baseline, setBaseline] = useState<Baseline | null>(null);
  const [summaries, setSummaries] = useState(new Map<string, string>());
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(n => n + 1), []);
  const trigger = useRef<HTMLElement | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = onIndexEvent("inspection-index-changed", () => {
      clearTimeout(timer);
      timer = setTimeout(refresh, 500);
    });
    return () => { stop(); clearTimeout(timer); };
  }, [refresh]);
  useEffect(() => {
    let active = true;
    const next = new Map<string, string>();
    void (async () => {
      for (let i = 0; active && i < paths.length; i += 512) {
        const group = paths.slice(i, i + 512);
        const labels = await api.inspectionSummaries(group);
        group.forEach((p, n) => { if (labels[n]) next.set(p, labels[n]); });
      }
      if (active) setSummaries(next);
    })().catch(() => { if (active) setSummaries(new Map()); });
    return () => { active = false; };
  }, [paths, revision]);
  const open = (path: string) => {
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    select(path);
  };
  const close = () => {
    select("");
    trigger.current?.focus();
  };
  const panel = (
    <>
      {baseline && (
        <div className="files-zip-head files-baseline">
          <span className="meta">比較元 ・ {baseline.label}</span>
          <button type="button" className="text-link" onClick={() => setBaseline(null)}>比較を解除</button>
        </div>
      )}
      {selected && (
        <FileInspection key={selected} path={selected} baseline={baseline} onChoose={setBaseline}
          onClose={close} onSaved={refresh} revision={revision} />
      )}
    </>
  );
  return { control: { open, summaries, refresh }, panel, dismiss: () => select("") };
}

export function InspectButton({ control, path }: { control: InspectionControl; path: string }) {
  const summary = control.summaries.get(path);
  return (
    <button type="button" className="button" onClick={() => control.open(path)}>
      静的検査{summary && <span className="label-detail"> {summary}</span>}
    </button>
  );
}

// クリック時に表示していたファイルだけを順に処理する。書庫の件数とパッケージ数は分ける。
export function BulkInspection({ paths, onSaved }: { paths: string[]; onSaved: () => void }) {
  const current = useRef<{ id: string; stopped: boolean } | null>(null);
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState("");
  const stop = () => {
    const job = current.current;
    if (!job) return;
    job.stopped = true;
    void api.cancelInspection(job.id).catch(() => {});
  };
  useEffect(() => () => { stop(); current.current = null; }, []);
  async function start() {
    if (current.current) return;
    const job = { id: "", stopped: false };
    current.current = job;
    setRunning(true);
    let total = 0, done = 0, review = 0, blocked = 0, unknown = 0, files = 0;
    const counts = () => `対象 ${total} 件 ・ 完了 ${done} 件 ・ 未完了 ${total - done} 件 ・ 要確認 ${review} 件 ・ 停止 ${blocked} 件 ・ 件数不明 ${unknown} ファイル`;
    try {
      for (const path of paths) {
        if (job.stopped) break;
        setStatus(`${files + 1} / ${paths.length} ファイルを検査中 ・ ${counts()}`);
        job.id = createUnityRequestId();
        try {
          const page = await api.inspectionDetails(path, job.id, null);
          if (page.state === "unlisted" || (!page.total && page.state !== "empty")) unknown++;
          total += page.total;
          for (const { report } of page.items) {
            if (report.coverage === "complete") done++;
            if (report.action === "review") review++;
            if (report.action === "stop") blocked++;
          }
        } catch (e) {
          if (job.stopped) break;
          unknown++;
          // ほかの操作が検査中など、続けても処理できないときは次を送らない。
          setStatus(`${counts()} ・ ${errorText(e)}`);
          return;
        }
        files++;
      }
      if (current.current === job) setStatus(`${job.stopped ? "中止" : "検査終了"}（${files} / ${paths.length} ファイル）・ ${counts()}`);
    } finally {
      if (current.current === job) {
        current.current = null;
        setRunning(false);
        onSaved();
      }
    }
  }
  return (
    <div className="files-zip-head">
      {running ? <button type="button" className="button" onClick={stop}>一括検査を中止</button>
        : <button type="button" className="button" onClick={() => void start()}>表示中の {paths.length} ファイルを静的検査</button>}
      {status && <p role="status" className="meta">{status}</p>}
    </div>
  );
}

const messages = {
  missing: "まだ静的検査の記録がありません。",
  outdated: "検査規則などが変わりました。もう一度検査してください。",
  ready: "",
  empty: "この圧縮ファイルには Unity パッケージがありません。素材をパッケージ化して渡すときは、その場で検査します。",
  unlisted: "圧縮ファイルの一覧を確認できず、パッケージ数は不明です。",
  failed: "ファイルの読み取りに失敗しました。検査は未完了です。",
  limit: "件数または容量の上限を超えたため、検査は未完了です。",
  timeout: "時間の上限に達したため、検査は未完了です。",
};
const date = (time: number) => new Date(time * 1000).toLocaleString("ja-JP");

export function FileInspection({ path, baseline, onChoose, onClose, onSaved, revision }: {
  path: string;
  baseline: Baseline | null;
  onChoose: (value: Baseline) => void;
  onClose: () => void;
  onSaved: () => void;
  revision: number;
}) {
  const [page, setPage] = useState<InspectionPage | null>(null);
  const [comparedTo, setComparedTo] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [running, setRunning] = useState(false);
  const generation = useRef(0);
  const active = useRef("");
  const heading = useRef<HTMLHeadingElement>(null);
  const source = displayEntry(baseName(path));
  const baseId = baseline?.id ?? null;
  const load = useCallback(async (manual: boolean) => {
    if (active.current) return;
    const token = ++generation.current;
    const request = manual ? createUnityRequestId() : null;
    if (request) {
      active.current = request;
      setRunning(true);
    }
    setError("");
    try {
      const result = await api.inspectionDetails(path, request, baseId);
      if (token !== generation.current) return;
      setPage(result);
      setComparedTo(baseId);
      if (manual) onSaved();
    } catch (e) {
      if (token === generation.current) setError(errorText(e));
    } finally {
      if (token === generation.current) {
        active.current = "";
        setRunning(false);
      }
    }
  }, [path, baseId, onSaved]);

  useEffect(() => {
    heading.current?.focus();
    return () => {
      generation.current++;
      if (active.current) void api.cancelInspection(active.current).catch(() => {});
    };
  }, []);
  useEffect(() => { void load(false); }, [load, revision]);

  const cancel = () => {
    if (active.current) void api.cancelInspection(active.current).catch(e => setError(errorText(e)));
  };
  const render = (item: InspectionEntry, i: number, previous: boolean) => {
    const report = item.report;
    const name = displayEntry(report.name) || source;
    const label = `${report.name ? source + " ／ " : ""}${name} ・ ${date(item.checked)} ・ ${item.id.slice(0, 10)}`;
    const status = report.action === "stop" ? "渡せません" : report.action === "review" ? "要確認" : "追加確認なし";
    return (
      <article className="files-inspection-item" key={`${i}:${item.id}`}>
        {report.name && <strong>{name}</strong>}
        <p className={report.action === "proceed" ? "meta" : "meta warn-text"}>
          {status} ・ {report.level === "high" ? "高リスク" : report.level === "notice" ? "注意" : "情報"}
          {report.coverage === "partial" ? " ・ 未確認の部分あり" : " ・ 対象範囲の検査完了"}
        </p>
        {previous && <span className="meta">{date(item.checked)}</span>}
        {item.comparable && (
          <button type="button" className="text-link" disabled={running || baseId === item.id}
            onClick={() => onChoose({ id: item.id, label })}>
            {baseId === item.id ? "比較元と同じ内容" : "比較元にする"}
          </button>
        )}
        {baseline && comparedTo === baseId && !previous && (
          <div className="files-inspection-diff">
            <strong>比較元からの変更</strong>
            {item.changes == null ? <p>比較できません。両方の検査記録が必要です。</p>
              : item.changes.length ? item.changes.map((line, n) => <p key={n}>{sanitizeDisplayText(line)}</p>)
              : <p>対象のコード・設定の追加や変更、所見の件数増加はありません。</p>}
          </div>
        )}
        {report.reason && <p className="error-text">{sanitizeDisplayText(report.reason)}</p>}
        <InspectFindings findings={report.findings} />
      </article>
    );
  };
  const items = page?.items ?? [];
  const complete = items.filter(i => i.report.coverage === "complete").length;
  const review = items.filter(i => i.report.action === "review").length;
  const stopped = items.filter(i => i.report.action === "stop").length;
  return (
    <section className="files-inspection" aria-label="静的検査の記録">
      <div className="files-zip-head">
        <h3 ref={heading} tabIndex={-1}>静的検査</h3>
        <button type="button" className="text-link" onClick={onClose}>{running ? "中止して閉じる" : "閉じる"}</button>
      </div>
      <strong>{source}</strong>
      <p className="meta">パッケージ内を端末で検査します。セキュリティ製品の追加検査は含みません。</p>
      {!source.toLowerCase().endsWith(".unitypackage") && <p className="meta">圧縮ファイル内のパッケージ以外の同梱物は対象外です。</p>}
      {page && <>
        {page.checked > 0 && <p className="meta">前回の検査 ・ {date(page.checked)}</p>}
        {page.freshness === "offline" && <p className="warn-text">現在のファイルにアクセスできません。</p>}
        {page.freshness === "changed" && <p className="warn-text">前回からファイルが変わっています。検査し直してください。</p>}
        {page.state !== "ready" && <p>{messages[page.state]}</p>}
        {page.total > 0 && <p role="status">対象 {page.total} 件 ・ 完了 {complete} 件 ・ 未完了 {page.total - complete} 件<br />要確認 {review} 件 ・ 停止 {stopped} 件</p>}
      </>}
      {error && <p role="alert" className="warn-text">{error}</p>}
      <div className="row-actions">
        {running ? <button className="button" type="button" onClick={cancel}>検査を中止</button>
          : <button className="button" type="button" disabled={page?.freshness === "offline"}
              onClick={() => void load(true)}>{page?.checked ? "もう一度検査" : "今すぐ検査"}</button>}
        {running && <span className="meta" role="status">検査中…</span>}
        {!running && <button className="text-link" type="button" onClick={() => void load(false)}>記録を再読み込み</button>}
      </div>
      {page && page.previous.length > 0 && (
        <details className="unity-inspect-more">
          <summary>ひとつ前の記録から比較元を選ぶ <span className="label-detail">{page.previous.length} 件</span></summary>
          {page.previous.map((item, i) => render(item, i, true))}
        </details>
      )}
      {inspectDisplayOrder(items.map(i => i.report)).map(i => render(items[i], i, false))}
    </section>
  );
}
