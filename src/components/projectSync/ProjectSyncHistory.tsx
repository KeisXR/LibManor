import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../api";
import {
  HISTORY_MOVED,
  HISTORY_NOTES,
  HISTORY_PAGE,
  RESTORE_HEAD_MOVED,
  RESTORE_NO_HEAD,
  RESTORE_VIEW_CHANGED,
  RESTORING,
  countsLine,
  historyFiles,
  historyLine,
  historyMarks,
  rangeLines,
  relativePathProblem,
  restoreBlockedText,
  restoreConfirmText,
  restoreResultText,
  targetLine,
  typedPaths,
  type ProjectSyncHistory as HistoryPage,
  type ProjectSyncHistoryEntry,
  type ProjectSyncRestorePlan,
} from "../../projectSyncResolve";
import { progressTrackProps, type ProjectSyncProgressEvent } from "../../projectSyncProgress";
import { ProgressTrack, errorText } from "../../ui";
import type { ProjectSyncResolveDeps } from "./ProjectSyncConflict";
import { ProjectSyncDialog } from "./ProjectSyncDialog";

/** 変わるファイルの一覧に出す数。残りは件数だけ出す（CLI は 40 件）。 */
const SHOWN_CHANGES = 300;

interface Viewed {
  /** 確かめた時点（履歴の id）と範囲。戻すときは、これと同じものだけを送る。 */
  target: string;
  paths: string[];
  /**
   * `plan.head` は、エンジンがこの確認で比べた履歴の先頭。戻す直前に読み直して、違えば送らない。送るときは
   * これもエンジンに渡す（違う状態では戻さずに断る）。無いときは戻せない。
   */
  plan: ProjectSyncRestorePlan;
}

/** 履歴のページを、既に並べたものに足す（同じ id は 1 回だけ）。 */
function appendEntries(current: ProjectSyncHistoryEntry[], next: ProjectSyncHistoryEntry[]): ProjectSyncHistoryEntry[] {
  const seen = new Set(current.map((entry) => entry.id));
  return [...current, ...next.filter((entry) => !seen.has(entry.id))];
}

/**
 * 履歴と、過去の状態に戻す（エンジンの `history` / `restore_view` / `restore_apply_expecting`。エンジンに画面は
 * 無く、言い方は CLI の `sync history` / `show` / `restore` に合わせた）。
 *
 * 戻す操作はプロジェクトのファイルを書き換えるので、次を守る。
 * - 戻すのは、いま画面に出ている確認（`restore_view`）と同じ時点・同じ範囲・同じ履歴の先頭だけ。確認を
 *   待っている間・履歴を読み直したあと・選び直したあと・画面を閉じたあと（別の行で開き直したときも）は、
 *   確かめ直すまで戻せない。遅れて届いた古い確認は出さない。確認に履歴の先頭が無いときは戻すボタンを出さない。
 * - 送る直前に履歴の先頭を読み直し、確認のときと違えば送らない。送るときは確認の先頭も渡し、エンジンは、
 *   それと違う状態のときと、戻す前の同期でほかの PC の変更を受け取ったときは、戻さずに断る。断ったあとに
 *   先頭が動いていれば（その確認ではもう戻せない）、エンジンの文をそのまま出し、確認を捨てて履歴を読み直す。
 * - 確認のダイアログに、プロジェクト・時点・増える / 減る / 変わる件数を出す。
 * - 動いている間は、どの行の操作も押せない。結果はエンジンの文のまま出す。
 * - 行の状態から、エンジンが必ず断ると分かるとき（競合・復帰待ち・Unity 起動中など）は、戻すボタンを出さない。
 */
export function ProjectSyncHistory({
  path,
  name,
  state,
  busy,
  deps,
  liveProgress = null,
  onClose,
}: {
  path: string;
  name: string;
  /** 行のいまの同期の状態（`ProjectStatus.state`）。 */
  state: string;
  busy: boolean;
  deps: ProjectSyncResolveDeps;
  liveProgress?: ProjectSyncProgressEvent | null;
  onClose: () => void;
}) {
  const [page, setPage] = useState<HistoryPage | null>(null);
  const [entries, setEntries] = useState<ProjectSyncHistoryEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [moved, setMoved] = useState(false);
  const [viewed, setViewedState] = useState<Viewed | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);
  const [picks, setPicks] = useState<string[]>([]);
  const [typed, setTyped] = useState("");
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [running, setRunning] = useState(false);
  // 描画を待たずに分かるように、最新の値は ref にも持つ。`view` は確認を頼むたびと、出ている確認を捨てるたびに
  // 進め、古い確認の答えを捨てる。`load` は履歴を読むたびに進め、古いページを捨てる。`head` は並べている履歴の先頭。
  const live = useRef({
    alive: true,
    running: false,
    viewing: false,
    viewed: null as Viewed | null,
    view: 0,
    load: 0,
    head: null as string | null,
    pending: 0,
  });

  const setViewed = useCallback((next: Viewed | null) => {
    live.current.viewed = next;
    setViewedState(next);
  }, []);

  /** 出ている確認と選びかけのものを捨て、待っている確認の答えも捨てる。確かめ直すまで戻せない。 */
  const dropView = useCallback(() => {
    live.current.view += 1;
    live.current.viewing = false;
    setViewing(null);
    setViewed(null);
    setPicks([]);
    setTyped("");
  }, [setViewed]);

  const loadPage = useCallback(async (skip: number) => {
    const ticket = ++live.current.load;
    if (skip === 0) dropView();
    setLoading(true);
    setMoved(false);
    try {
      let next = await api.projectSyncHistory(path, skip, HISTORY_PAGE);
      if (ticket !== live.current.load) return;
      let from = skip;
      if (skip > 0 && next.head !== live.current.head) {
        // 前のページを読んだあとに先頭が動いた（ずれたページになる）。確認も捨てて最初から読み直す。
        dropView();
        next = await api.projectSyncHistory(path, 0, HISTORY_PAGE);
        if (ticket !== live.current.load) return;
        from = 0;
        setMoved(true);
      }
      live.current.head = next.head;
      setPage(next);
      setEntries((current) => (from === 0 ? appendEntries([], next.entries) : appendEntries(current, next.entries)));
      setLoadError(null);
    } catch (err) {
      if (ticket === live.current.load) setLoadError(errorText(err));
    } finally {
      if (ticket === live.current.load) setLoading(false);
    }
  }, [path, dropView]);

  useEffect(() => {
    live.current.alive = true;
    setEntries([]);
    setPage(null);
    setResult(null);
    void loadPage(0);
    return () => {
      // 閉じたら、確認のダイアログの答えや遅れて届いた確認では何もしない。
      live.current.alive = false;
      live.current.view += 1;
      live.current.load += 1;
    };
  }, [loadPage]);

  async function view(target: string, paths: string[]) {
    if (live.current.running || live.current.viewing) return;
    for (const item of paths) {
      const problem = relativePathProblem(item);
      if (problem) {
        setResult({ ok: false, text: problem });
        return;
      }
    }
    const ticket = ++live.current.view;
    live.current.viewing = true;
    setViewing(target);
    setResult(null);
    try {
      const plan = await api.projectSyncRestoreView(path, target, paths);
      if (ticket !== live.current.view || live.current.running) return;
      setViewed({ target, paths, plan });
      setPicks([]);
      setTyped("");
    } catch (err) {
      if (ticket === live.current.view) setResult({ ok: false, text: errorText(err) });
    } finally {
      if (ticket === live.current.view) {
        live.current.viewing = false;
        setViewing(null);
      }
    }
  }

  /** いま出ている確認のまま戻してよいか（確認を待っていない・選び直していない・閉じていない）。 */
  function stillShowing(current: Viewed, ticket: number) {
    const now = live.current;
    return now.alive && !now.viewing && now.viewed === current && now.view === ticket && now.pending === 0;
  }

  /** 履歴の先頭が `expected` から動いたか（1 件だけ読む。サーバーには問い合わせない）。読めないときは動いたとみなす。 */
  async function headMoved(expected: string) {
    try {
      const now = await api.projectSyncHistory(path, 0, 1);
      return (now.head ?? null) !== expected;
    } catch {
      return true;
    }
  }

  async function restore() {
    const current = live.current.viewed;
    if (live.current.running || !current || deps.isBusy() || !stillShowing(current, live.current.view)) return;
    const { target, paths, plan } = current;
    const expectedHead = plan.head;
    if (!expectedHead || plan.blocking.length > 0 || plan.changes.length === 0 || restoreBlockedText(state)) return;
    const ticket = live.current.view;
    if (!await deps.confirm(restoreConfirmText(name, plan))) return;
    if (!live.current.alive) return;
    // 確認の間に、確認を頼み直した・読み直した・選び直したときは送らない。
    if (live.current.running || !stillShowing(current, ticket)) {
      setResult({ ok: false, text: RESTORE_VIEW_CHANGED });
      return;
    }
    if (!deps.begin(path, RESTORING)) return;
    live.current.running = true;
    setRunning(true);
    setResult(null);
    try {
      // 確認のあとに履歴の先頭が動いていたら（別の PC の変更を取り込んだ、このPCで記録した）、送らない。
      const now = await api.projectSyncHistory(path, 0, 1);
      if (!live.current.alive) return;
      if ((now.head ?? null) !== expectedHead || !stillShowing(current, ticket)) {
        setResult({ ok: false, text: RESTORE_HEAD_MOVED });
        await loadPage(0);
        return;
      }
      const report = await api.projectSyncRestoreApply(path, target, paths, expectedHead);
      setResult(restoreResultText(report, plan));
      if (report.outcome === "restored" || report.outcome === "nothing") {
        await loadPage(0);
      } else if (report.outcome === "refused" && live.current.alive && await headMoved(expectedHead)) {
        // 断った理由（ほかの PC の変更を受け取った・確認のあとに履歴が進んだ、など）はエンジンの文のまま出してある。
        // 先頭が動いたので、この確認ではもう戻せない（エンジンが断る）。確認を捨てて、比べ直せるように読み直す。
        await loadPage(0);
      }
    } catch (err) {
      setResult({ ok: false, text: errorText(err) });
    } finally {
      live.current.running = false;
      setRunning(false);
      deps.end();
      deps.refreshSync();
    }
  }

  const locked = busy || running;
  const plan = viewed?.plan ?? null;
  const blockedText = restoreBlockedText(state) ?? (plan && !plan.head ? RESTORE_NO_HEAD : null);
  const pending = viewed?.plan.whole ? [...picks, ...typedPaths(typed)] : [];
  live.current.pending = pending.length;
  // 確認を待っている間は、選ぶことも戻すこともできない。
  const frozen = locked || Boolean(viewing);
  const canRestore = Boolean(plan?.head) && !frozen && !loading && pending.length === 0 && plan!.blocking.length === 0 && plan!.changes.length > 0;
  const resultClassName = running || result
    ? "project-sync-message project-sync-dialog-alert"
    : "project-sync-message";

  return (
    <ProjectSyncDialog
      id="project-sync-history"
      titleId="project-sync-history-title"
      title={`履歴・過去の状態に戻す：${name}`}
      size="wide"
      busy={running || loading || Boolean(viewing)}
      canClose={!running}
      onClose={onClose}
      footer={(
        <div className="project-sync-dialog-foot-stack">
          <div className={resultClassName} id="project-sync-restore-result" role="status" aria-live="polite">
            {running && (
              <>
                <p className="note-strong">{RESTORING}</p>
                <ProgressTrack {...progressTrackProps(liveProgress, RESTORING)} />
                {liveProgress?.detail && (
                  <p className="meta project-sync-progress-detail">{liveProgress.detail}</p>
                )}
              </>
            )}
            {result?.text.split("\n").map((line, index) => (
              <p key={`${index}-${line}`} className={result.ok ? "note-strong" : "note-strong error-text"}>{line}</p>
            ))}
          </div>
          {!running && (loading || viewing) && (
            <ProgressTrack current={0} total={0} label={viewing ? "変更点を確かめています" : "履歴を読み込んでいます"} />
          )}
          <div className="row-actions">
            <button className="button secondary" type="button" id="project-sync-history-close" disabled={running} onClick={onClose}>
              閉じる
            </button>
          </div>
        </div>
      )}
    >
      <ul className="project-sync-lines" id="project-sync-history-notes">
        {HISTORY_NOTES.map((line) => <li key={line}>{line}</li>)}
      </ul>
      {loadError && <p className="note-strong error-text" role="alert">{loadError}</p>}
      {moved && <p className="note-strong" id="project-sync-history-moved" role="status">{HISTORY_MOVED}</p>}
      {(page?.messages ?? []).map((line) => <p key={line} className="meta">{line}</p>)}
      <ul className="project-sync-list" id="project-sync-history-list" aria-label="履歴">
        {page && entries.length === 0 && <li className="meta">履歴はありません。</li>}
        {entries.map((entry) => {
          const marks = historyMarks(entry);
          const chosen = viewed?.target === entry.id;
          return (
            <li key={entry.id} className={chosen ? "project-sync-history-entry is-focused" : "project-sync-history-entry"} data-id={entry.id} aria-current={chosen ? "true" : undefined}>
              <div className="project-sync-row-title">
                <strong className="project-sync-history-line">{historyLine(entry)}</strong>
                {marks.map((mark) => <span key={mark} className="badge">{mark}</span>)}
              </div>
              {entry.files.length > 0 && <p className="meta project-sync-path">{historyFiles(entry)}</p>}
              {!entry.current && (
                <div className="row-actions">
                  <button
                    className="button secondary"
                    type="button"
                    data-action="view"
                    aria-label={`${entry.time}（${entry.short_id}）の時点といまを比べる`}
                    disabled={frozen || loading}
                    onClick={() => void view(entry.id, [])}
                  >
                    {viewing === entry.id ? "確かめています…" : "この時点といまを比べる"}
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <div className="row-actions project-sync-section-actions">
        {page?.next_skip != null && (
          <button className="button secondary" type="button" id="project-sync-history-more" disabled={loading || frozen} onClick={() => void loadPage(page.next_skip ?? 0)}>
            {loading ? "読み込んでいます…" : "もっと読む"}
          </button>
        )}
        <button className="button secondary" type="button" id="project-sync-history-reload" disabled={loading || frozen} onClick={() => void loadPage(0)}>
          履歴を読み直す
        </button>
      </div>

      {plan && viewed && (
        <div className="project-sync-plan" id="project-sync-restore">
          <h4>{`戻す先：${targetLine(plan)}`}</h4>
          {plan.target.message && <p className="meta">{plan.target.message}</p>}
          {rangeLines(plan).map((line) => <p key={line} id={line.startsWith("範囲") ? "project-sync-restore-range" : undefined}>{line}</p>)}
          <p className="note-strong" id="project-sync-restore-counts">{countsLine(plan)}</p>
          {!plan.whole && plan.selected.length > 0 && (
            <>
              <h4>戻す範囲</h4>
              <p className="meta">.meta ファイルとフォルダの中身を含みます。</p>
              <ul className="project-sync-lines" id="project-sync-restore-selected">
                {plan.selected.map((item) => <li key={item}>{item}</li>)}
              </ul>
            </>
          )}
          {plan.changes.length > 0 && (
            <>
              <h4>変わるもの</h4>
              {plan.whole && <p className="meta">一部だけ戻す場合は、対象を選択してください。</p>}
              <ul className="project-sync-lines project-sync-restore-changes" id="project-sync-restore-changes">
                {plan.changes.slice(0, SHOWN_CHANGES).map((item) => (
                  <li key={item.path}>
                    {plan.whole ? (
                      <label className="check">
                        <input
                          type="checkbox"
                          className="project-sync-restore-pick"
                          data-path={item.path}
                          checked={picks.includes(item.path)}
                          disabled={frozen}
                          onChange={(event) => {
                            const on = event.target.checked;
                            setPicks((current) => (on ? [...current, item.path] : current.filter((value) => value !== item.path)));
                          }}
                        />
                        {`${item.change}：${item.path}`}
                      </label>
                    ) : (
                      `${item.change}：${item.path}`
                    )}
                  </li>
                ))}
                {plan.changes.length > SHOWN_CHANGES && <li className="meta">{`ほか ${plan.changes.length - SHOWN_CHANGES} 件`}</li>}
              </ul>
            </>
          )}
          {plan.whole && (
            <label className="field">
              <span>パスで選ぶ</span>
              <small className="meta">プロジェクトのフォルダからの相対パスを 1 行に 1 つ入力してください。例：Assets/Prefabs</small>
              <textarea id="project-sync-restore-paths" rows={2} spellCheck={false} value={typed} disabled={frozen} onChange={(event) => setTyped(event.target.value)} />
            </label>
          )}
          <div className="row-actions">
            {plan.whole ? (
              <button className="button secondary" type="button" id="project-sync-restore-view-selected" disabled={frozen || pending.length === 0} onClick={() => void view(viewed.target, pending)}>
                選んだものだけで確かめる
              </button>
            ) : (
              <button className="button secondary" type="button" id="project-sync-restore-view-whole" disabled={frozen} onClick={() => void view(viewed.target, [])}>
                プロジェクト全体で確かめ直す
              </button>
            )}
          </div>
          {pending.length > 0 && (
            <p className="meta" id="project-sync-restore-pending">選んだものだけを戻すときは、「選んだものだけで確かめる」を押してから戻してください。</p>
          )}
          <ul className="project-sync-lines" id="project-sync-restore-notes">
            {plan.notes.map((line) => <li key={line}>{line}</li>)}
          </ul>
          {plan.blocking.length > 0 && (
            <ul className="project-sync-lines error-text" id="project-sync-restore-blocking">
              {plan.blocking.map((line) => <li key={line}>{`戻せません：${line}`}</li>)}
            </ul>
          )}
          {blockedText ? (
            <p className="note-strong error-text" id="project-sync-restore-blocked">{blockedText}</p>
          ) : (
            <div className="row-actions">
              <button className="button primary" type="button" id="project-sync-restore-apply" disabled={!canRestore} onClick={() => void restore()}>
                {plan.whole ? "この時点に戻す…" : "選んだものをこの時点に戻す…"}
              </button>
            </div>
          )}
        </div>
      )}
    </ProjectSyncDialog>
  );
}
