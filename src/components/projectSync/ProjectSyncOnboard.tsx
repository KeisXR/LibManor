import { useCallback, useRef, useState } from "react";
import { api } from "../../api";
import { confirmAction } from "../../confirm";
import {
  ONBOARD_BACKUP_NOTE,
  ONBOARD_TITLES,
  actionNoteText,
  addOnboardChoice,
  emptyOnboardChoices,
  formatSize,
  groupOnboardBlocks,
  hasOnboardChoices,
  ignoredLabel,
  issuePlace,
  onboardChoiceItems,
  onboardConfirm,
  removeOnboardChoice,
  reportText,
  splitOnboardIssues,
  type OnboardChoiceItem,
  type OnboardIssueGroup,
  type ProjectSyncOnboardAction,
  type ProjectSyncOnboardChoices,
  type ProjectSyncOnboardIssue,
  type ProjectSyncPlanView,
} from "../../projectSyncProjects";
import { progressTrackProps, type ProjectSyncProgressEvent } from "../../projectSyncProgress";
import { ProgressTrack, errorText } from "../../ui";
import { ProjectSyncDialog } from "./ProjectSyncDialog";

const RUNNING = "取り込んでいます。初回送信は大きなプロジェクトだと時間がかかります。終わるまでこの画面を閉じずにお待ちください。";
const PLANNING = "確認しています…";
const CHANGED = "確認の内容が変わったので、送っていません。内容を確認してから、もう一度押してください。";

export interface OnboardDeps {
  /** 結果の文を出す（`ok` が false ならエラーの色）。 */
  say: (text: string, ok?: boolean) => void;
  /** 一覧を読み直し、`keep` を結果の文として残す。 */
  reload: (keep?: string, ok?: boolean) => Promise<void>;
  refreshSync: () => void;
  /** ほかの操作（行の操作・clone・設定の保存）が動いているか。動いている間は確認も送信も始めない。 */
  blocked?: () => boolean;
}

export interface OnboardState {
  path: string | null;
  view: ProjectSyncPlanView | null;
  busy: boolean;
  /** 確認（`onboard_plan`）を待っている。 */
  loading: boolean;
  progress: string;
  /** ダイアログを開いたまま残るエラー・確認の文。 */
  error: string | null;
  name: string;
  dest: string;
  /** いま画面に出ている確認に含めた「初回送信で書き足すもの」。 */
  choices: ProjectSyncOnboardChoices;
  setName: (value: string) => void;
  setDest: (value: string) => void;
  /**
   * 確認を頼む。`nextChoices` を省くと、同じフォルダなら今の選択のまま、別のフォルダなら空で確かめる。
   */
  open: (
    path: string,
    name?: string | null,
    keepMessage?: boolean,
    inPlace?: boolean,
    nextChoices?: ProjectSyncOnboardChoices,
    keepError?: boolean,
  ) => Promise<void>;
  /** 止める理由・注意に付いた操作（clone と登録の欄へ移るのは画面の側で扱う）。 */
  applyAction: (action: ProjectSyncOnboardAction) => Promise<void>;
  /** 選んだものを 1 件取り消して、確かめ直す。 */
  removeChoice: (item: Pick<OnboardChoiceItem, "kind" | "target">) => Promise<void>;
  run: () => Promise<void>;
  close: () => void;
  setBusy: (busy: boolean, text?: string) => void;
  /** いま動いているか（確認のダイアログの間も含む。描画を待たずに分かる）。 */
  isBusy: () => boolean;
  /** いま開いているフォルダ（描画を待たずに分かる）。 */
  openPath: () => string | null;
}

/**
 * 取り込みの確認の画面（同期エンジンの画面の `openOnboard` / `runOnboard` と同じ流れ）。
 * 確認（`onboard_plan`）は何も書かない。「初回送信」は確認のダイアログのあと 1 回だけ送る。
 * エンジンは途中経過を返さないので、終わるまで画面を止めて「取り込んでいます」と出す。
 * 止める理由の直し方（LFS で送る・送らない・雛形を足す）は、選んだものとして持っておき、確認に含めて
 * 確かめ直す。書くのは「初回送信」のときだけ。
 */
export function useOnboard(deps: OnboardDeps): OnboardState {
  const [path, setPath] = useState<string | null>(null);
  const [view, setView] = useState<ProjectSyncPlanView | null>(null);
  const [busy, setBusyState] = useState(false);
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [dest, setDest] = useState("");
  const [choices, setChoices] = useState<ProjectSyncOnboardChoices>(emptyOnboardChoices);
  // 二重送信を同じ描画の中でも止めるため、最新の値は ref にも持つ。
  // `confirming` は「初回送信」の確認のダイアログの間。`plan` は確認を頼むたびと閉じるたびに進め、
  // 古い確認の答え（先に押した別の行、閉じたあと）を捨てる。
  const live = useRef({
    path: null as string | null,
    view: null as ProjectSyncPlanView | null,
    busy: false,
    confirming: false,
    loading: false,
    plan: 0,
    name: "",
    dest: "",
    suggested: "",
    choices: emptyOnboardChoices(),
  });
  live.current.name = name;
  live.current.dest = dest;

  const setBusy = useCallback((next: boolean, text = "") => {
    live.current.busy = next;
    setBusyState(next);
    setProgress(text);
  }, []);

  const close = useCallback(() => {
    live.current.plan += 1;
    live.current.loading = false;
    setLoading(false);
    if (!live.current.busy) setProgress("");
    live.current.path = null;
    live.current.view = null;
    live.current.suggested = "";
    live.current.choices = emptyOnboardChoices();
    setPath(null);
    setView(null);
    setError(null);
    setDest("");
    setName("");
    setChoices(live.current.choices);
  }, []);

  const open = useCallback(async (
    target: string,
    repoName: string | null = null,
    keepMessage = false,
    inPlace?: boolean,
    nextChoices?: ProjectSyncOnboardChoices,
    keepError = false,
  ) => {
    if (live.current.busy || live.current.confirming || deps.blocked?.()) return;
    if (!keepMessage) deps.say("");
    if (!keepError) setError(null);
    // 別の名前で確かめ直すときは、「この場所で始める」の画面のまま。
    const keepInPlace = inPlace === undefined && target === live.current.path && live.current.view?.mode === "in-place";
    // 同じフォルダを確かめ直すときは、選んだものを持ち越す。別のフォルダでは空から。
    const sending = nextChoices ?? (target === live.current.path ? live.current.choices : emptyOnboardChoices());
    // 後から頼んだ確認だけを画面に出す（先に頼んだ別の行の答えが遅れて届いても、上書きしない）。
    const ticket = ++live.current.plan;
    live.current.loading = true;
    setLoading(true);
    setProgress(PLANNING);
    try {
      const planInPlace = Boolean(inPlace) || keepInPlace;
      // 何も選んでいないときは、選択を送らない（古いエンジンと同じ呼び方）。
      const next = hasOnboardChoices(sending)
        ? await api.projectSyncOnboardPlan(target, repoName || null, planInPlace, sending)
        : await api.projectSyncOnboardPlan(target, repoName || null, planInPlace);
      if (ticket !== live.current.plan) return;
      // 手で書き換えていないコピー先は、新しい提案に合わせる。
      if (target !== live.current.path || !live.current.dest || live.current.dest === live.current.suggested) {
        setDest(next.suggested_dest || "");
        live.current.dest = next.suggested_dest || "";
      }
      live.current.suggested = next.suggested_dest || "";
      live.current.view = next;
      live.current.path = target;
      live.current.choices = sending;
      setView(next);
      setPath(target);
      setChoices(sending);
      setName(next.plan.repo_name);
      live.current.name = next.plan.repo_name;
    } catch (err) {
      if (ticket === live.current.plan) {
        const text = errorText(err);
        if (live.current.view) setError(text);
        else deps.say(text, false);
      }
    } finally {
      if (ticket === live.current.plan) {
        live.current.loading = false;
        setLoading(false);
        if (!live.current.busy) setProgress("");
      }
    }
  }, [deps]);

  const applyAction = useCallback(async (action: ProjectSyncOnboardAction) => {
    const target = live.current.path;
    if (!target) return;
    const current = live.current.choices;
    const typed = live.current.name.trim();
    const added = addOnboardChoice(current, action);
    if (added) {
      await open(target, typed, true, undefined, added);
      return;
    }
    switch (action.kind) {
      case "open-in-folder":
        try {
          await api.projectSyncRevealPath(target, action.target);
        } catch (err) {
          setError(errorText(err));
        }
        return;
      case "switch-to-copy":
        await open(target, typed, true, false, current);
        return;
      case "use-alternative-name":
        if (action.target) await open(target, action.target, false, undefined, current);
        return;
      case "recheck":
        await open(target, typed, true, undefined, current);
        return;
      default:
        return;
    }
  }, [open]);

  const removeChoice = useCallback(async (item: Pick<OnboardChoiceItem, "kind" | "target">) => {
    const target = live.current.path;
    if (!target) return;
    await open(target, live.current.name.trim(), true, undefined, removeOnboardChoice(live.current.choices, item));
  }, [open]);

  const run = useCallback(async () => {
    const current = live.current;
    // 確認のダイアログの前に、送る先・やり方・名前・選んだものを決めておく（ダイアログの間に別の確認が
    // 届いたり、閉じられたりしても、確かめた内容と違うものは送らない）。
    const view = current.view;
    const plan = view?.plan;
    const target = current.path;
    if (current.busy || current.confirming || deps.blocked?.() || !view || !plan?.can_run || !target) return;
    if (current.loading) return;
    const repoName = current.name.trim();
    if (repoName !== plan.repo_name) {
      setError("名前を変えたときは「この名前でもう一度確認」を押してください。");
      return;
    }
    setError(null);
    const mode = view.mode;
    const dest = current.dest.trim();
    const chosen = current.choices;
    const ticket = current.plan;
    current.confirming = true;
    setProgress("");
    setBusyState(true);
    let confirmed = false;
    try {
      confirmed = await confirmAction(onboardConfirm(mode));
    } finally {
      current.confirming = false;
      setBusyState(current.busy);
    }
    if (!confirmed) return;
    if (current.busy || deps.blocked?.() || !current.view) return;
    if (ticket !== current.plan || current.view !== view || current.path !== target || current.choices !== chosen) {
      setError(CHANGED);
      return;
    }
    deps.say("");
    setBusy(true, RUNNING);
    let result = "";
    let ok = true;
    let reopen: string | null = null;
    const withChoices = hasOnboardChoices(chosen);
    try {
      const report = mode === "copy"
        ? await (withChoices ? api.projectSyncOnboardCopy(target, dest, repoName, chosen) : api.projectSyncOnboardCopy(target, dest, repoName))
        : mode === "in-place"
          ? await (withChoices ? api.projectSyncOnboardInPlace(target, repoName, chosen) : api.projectSyncOnboardInPlace(target, repoName))
          : await (withChoices ? api.projectSyncOnboardRun(target, repoName, chosen) : api.projectSyncOnboardRun(target, repoName));
      result = reportText(report);
      ok = report.status === "done";
      if (report.status === "done") {
        close();
      } else if (report.status === "partial") {
        // コピーができた（またはここに作った）ので、そのフォルダの続きとして開き直す。
        reopen = report.path;
        setError(result);
      } else if (report.plan && current.view === view) {
        const next = { ...view, plan: report.plan };
        live.current.view = next;
        setView(next);
        setError(result);
      } else {
        setError(result);
      }
    } catch (err) {
      result = errorText(err);
      ok = false;
      setError(result);
    } finally {
      setBusy(false);
    }
    await deps.reload(ok || reopen ? result : undefined, ok);
    if (reopen) await open(reopen, null, true, false, undefined, true);
    deps.refreshSync();
  }, [close, deps, open, setBusy]);

  const isBusy = useCallback(() => live.current.busy || live.current.confirming, []);
  const openPath = useCallback(() => live.current.path, []);

  return {
    path, view, busy, loading, progress, error, name, dest, choices,
    setName, setDest, open, applyAction, removeChoice, run, close, setBusy, isBusy, openPath,
  };
}

function Lines({ title, items, stop = false }: { title: string; items: string[] | undefined; stop?: boolean }) {
  if (!items || items.length === 0) return null;
  return (
    <>
      <h4>{title}</h4>
      <ul className={stop ? "project-sync-lines error-text" : "project-sync-lines"}>
        {items.map((text, index) => <li key={`${index}-${text}`}>{text}</li>)}
      </ul>
    </>
  );
}

/** 止める理由・注意の 1 行（直し方と操作つき）。 */
function IssueRow({
  issue,
  disabled,
  onAction,
  hideTitle = false,
  hideDetail = false,
  hideGuidance = false,
  suppressedNotes,
}: {
  issue: ProjectSyncOnboardIssue;
  disabled: boolean;
  onAction: (action: ProjectSyncOnboardAction) => void;
  hideTitle?: boolean;
  hideDetail?: boolean;
  hideGuidance?: boolean;
  suppressedNotes?: Set<string>;
}) {
  const place = issuePlace(issue);
  const actions = issue.actions ?? [];
  const rowNotes = actions
    .map(actionNoteText)
    .filter((text): text is string => Boolean(text))
    .filter((text) => !suppressedNotes?.has(text));
  const block = issue.severity === "block";
  return (
    <li className={block ? "project-sync-issue is-block" : "project-sync-issue"} data-code={issue.code} data-issue-id={issue.id}>
      <div className="project-sync-issue-head">
        <div className="project-sync-issue-main">
          {hideTitle ? (
            <span className="project-sync-issue-path">{place || issue.title}</span>
          ) : (
            <>
              <span className={block ? "project-sync-issue-title error-text" : "project-sync-issue-title"}>{issue.title}</span>
              {place && <span className="meta project-sync-path">{place}</span>}
            </>
          )}
        </div>
        {actions.length > 0 && (
          <div className="row-actions project-sync-issue-actions">
            {actions.map((action, index) => (
              <button
                key={`${action.kind}-${action.target ?? ""}-${index}`}
                className="button secondary"
                type="button"
                data-action={action.kind}
                data-target={action.target ?? undefined}
                disabled={disabled}
                onClick={() => onAction(action)}
              >
                {action.label}
              </button>
            ))}
          </div>
        )}
      </div>
      {!hideDetail && issue.detail && <p className="project-sync-issue-detail">{issue.detail}</p>}
      {!hideGuidance && issue.guidance && (
        <p className="project-sync-issue-guidance">
          <span className="project-sync-issue-label">対処方法</span>
          <span>{issue.guidance}</span>
        </p>
      )}
      {rowNotes.map((text, index) => (
        <p className="meta project-sync-issue-note" key={`note-${index}`}>{text}</p>
      ))}
    </li>
  );
}

/** 数の多い同じ種類の注意を、種類ごとに畳んだもの。 */
function FoldedGroup({ group }: { group: OnboardIssueGroup }) {
  const guidance = group.issues.find((issue) => issue.guidance)?.guidance ?? "";
  const firstDetail = group.issues[0]?.detail ?? "";
  const sharedDetail = group.issues.length >= 2 && Boolean(firstDetail) && group.issues.every((issue) => issue.detail === firstDetail)
    ? firstDetail
    : "";
  return (
    <details className="project-sync-issue-group" data-code={group.code}>
      <summary>{`${group.label} · ${group.issues.length} 件`}</summary>
      {sharedDetail && <p className="project-sync-issue-detail">{sharedDetail}</p>}
      {guidance && (
        <p className="project-sync-issue-guidance">
          <span className="project-sync-issue-label">対処方法</span>
          <span>{guidance}</span>
        </p>
      )}
      <ul className="project-sync-lines">
        {group.issues.map((issue) => (
          <li key={issue.id} data-issue-id={issue.id}>
            {sharedDetail ? (issuePlace(issue) || issue.title) : [issuePlace(issue) || issue.title, issue.detail].filter(Boolean).join("：")}
          </li>
        ))}
      </ul>
    </details>
  );
}

function detailsSummary(writesCount: number, ignoredCount: number): string {
  if (writesCount > 0 && ignoredCount > 0) {
    return `詳細：このフォルダに書くもの ${writesCount} 件・送らないもの ${ignoredCount} 件`;
  }
  if (writesCount > 0) return `詳細：このフォルダに書くもの ${writesCount} 件`;
  return `詳細：送らないもの ${ignoredCount} 件`;
}

/** 取り込みの確認の画面。 */
export function ProjectSyncOnboardPanel({ onboard, onClone, onOpenRegistration, cloneBusy, disabled = false, liveProgress = null }: {
  onboard: OnboardState;
  onClone: () => void;
  /** 「サーバーに登録」の欄へ移る（止める理由の「登録の欄を開く」）。 */
  onOpenRegistration?: () => void;
  cloneBusy: boolean;
  /** ほかの操作（行の操作・clone・設定の保存）が動いている間は、確認も送信も押せない。 */
  disabled?: boolean;
  liveProgress?: ProjectSyncProgressEvent | null;
}) {
  const { view, busy, loading } = onboard;
  const locked = busy || cloneBusy || disabled;
  if (!view) {
    if (!loading) return null;
    const progressLabel = onboard.progress || PLANNING;
    return (
      <ProjectSyncDialog
        id="project-sync-onboard-loading-dialog"
        titleId="project-sync-onboard-loading-title"
        title="取り込みの確認"
        size="compact"
        busy
        canClose={!locked}
        onClose={onboard.close}
        footer={(
          <div className="row-actions">
            <button className="button secondary" type="button" disabled={locked} onClick={onboard.close}>
              キャンセル
            </button>
          </div>
        )}
      >
        <div className="project-sync-dialog-progress">
          <p className="note-strong" id="project-sync-onboard-loading" role="status" aria-live="polite">{progressLabel}</p>
          <ProgressTrack current={0} total={0} label={progressLabel} />
        </div>
      </ProjectSyncDialog>
    );
  }
  const plan = view.plan;
  const copy = view.mode === "copy";
  const taken = Boolean(plan.name_taken);
  const destLabel = copy && taken
    ? "コピー先、または clone 先のフォルダ"
    : taken
      ? "clone 先のフォルダ"
      : "コピー先のフォルダ";
  // 確認を待っている間は、表示中の古い確認で送らない（閉じるのはできる）。
  const planLocked = locked || loading;

  // 直し方つきの一覧があればそれを出し、無いとき（古いエンジン）は文の一覧を出す。
  const structured = Array.isArray(plan.issues);
  const split = splitOnboardIssues(plan.issues ?? []);
  const findingBlocks = (plan.integrity?.findings ?? [])
    .filter((item) => item.severity === "block")
    .map((item) => `${item.code}: ${item.path}（${item.detail}）`);
  const stopLines = structured
    ? (split.blocks.length ? [] : plan.stop_reasons ?? [])
    : [...(plan.stop_reasons ?? []), ...findingBlocks];
  const warnLines = structured
    ? (split.warnings.length || split.folded.length ? [] : plan.warnings)
    : plan.warnings;
  const hasWarnings = split.warnings.length > 0 || split.folded.length > 0 || (warnLines?.length ?? 0) > 0;
  const baseNote = view.mode === "in-place"
    ? "確認中はファイルを書き換えません。コピーを作らず、下の設定と作成ファイルだけを初回送信で反映します。"
    : "確認中はファイルを書き換えません。リポジトリ作成と設定の反映は初回送信のときだけ行います。";
  const overviewNote = hasWarnings ? `${baseNote}確認事項はそのままでも送信できます。` : baseNote;
  const issueActions = (plan.issues ?? []).flatMap((issue) => issue.actions ?? []);
  const offerCopy = view.mode === "in-place" && !issueActions.some((action) => action.kind === "switch-to-copy");
  // 名前が使われているときの選び方は、一覧の操作にあればそちらだけを出す。
  const legacyNameChoices = plan.name_taken
    && !issueActions.some((action) => action.kind === "use-alternative-name" || action.kind === "clone-instead");
  const chosen = onboardChoiceItems(onboard.choices);
  const blockGroups = groupOnboardBlocks(split.blocks);
  const writes = view.mode !== "copy" ? (plan.writes ?? []) : [];
  const ignored = (plan.ignored ?? []).map(ignoredLabel);

  const act = (action: ProjectSyncOnboardAction) => {
    if (planLocked) return;
    if (action.kind === "clone-instead") onClone();
    else if (action.kind === "open-registration") onOpenRegistration?.();
    else void onboard.applyAction(action);
  };

  return (
    <ProjectSyncDialog
      id="project-sync-onboard"
      titleId="project-sync-onboard-title"
      title={`${ONBOARD_TITLES[view.mode] ?? "取り込み"}：${plan.folder_name}`}
      size="wide"
      busy={planLocked}
      canClose={!locked}
      onClose={onboard.close}
      footer={(
        <div className="project-sync-dialog-foot-stack">
          <div className="project-sync-dialog-progress">
            <p className="note-strong" id="project-sync-onboard-progress" role="status" aria-live="polite">{onboard.progress}</p>
            {onboard.progress && <ProgressTrack {...progressTrackProps(busy ? liveProgress : null, onboard.progress)} />}
            {busy && liveProgress?.detail && (
              <p className="meta project-sync-progress-detail">{liveProgress.detail}</p>
            )}
          </div>
          {legacyNameChoices && (
            <div className="row-actions" id="project-sync-onboard-choices">
              <button className="button secondary" type="button" id="project-sync-onboard-rename" disabled={planLocked || !plan.alternative_name} onClick={() => { if (plan.alternative_name && onboard.path) void onboard.open(onboard.path, plan.alternative_name); }}>
                別の名前で登録する
              </button>
              <button className="button secondary" type="button" id="project-sync-onboard-clone-instead" disabled={planLocked} onClick={onClone}>
                サーバー側を別のフォルダに clone する
              </button>
            </div>
          )}
          <div className="row-actions">
            <button className="button primary" type="button" id="project-sync-onboard-run" disabled={planLocked || !plan.can_run} onClick={() => void onboard.run()}>
              {view.mode === "in-place" ? "この場所で始める" : "初回送信"}
            </button>
            <button className="button secondary" type="button" id="project-sync-onboard-close" disabled={locked} onClick={onboard.close}>
              閉じる
            </button>
          </div>
        </div>
      )}
    >
      <div className="project-sync-plan" id="project-sync-onboard-body">
        <div className="project-sync-dialog-alert" id="project-sync-onboard-backup">
          <p className="note-strong">{ONBOARD_BACKUP_NOTE}</p>
          {copy && <p className="meta">元のフォルダは変更せず、コピー先だけを同期します。</p>}
          {offerCopy && (
            <div className="row-actions">
              <button
                className="button secondary"
                type="button"
                disabled={planLocked}
                onClick={() => { if (onboard.path) void onboard.open(onboard.path, onboard.name.trim(), true, false); }}
              >
                元のフォルダを残してコピーを同期する…
              </button>
            </div>
          )}
        </div>
        <p className="meta project-sync-onboard-note">{overviewNote}</p>
        <div className="field">
          <label htmlFor="project-sync-onboard-name" className="project-sync-field-head">
            <span>リポジトリ名</span>
            <span className="meta">英数字と - _ .</span>
          </label>
          <div className="project-sync-onboard-name-row">
            <input id="project-sync-onboard-name" type="text" spellCheck={false} autoComplete="off" value={onboard.name} disabled={planLocked} onChange={(event) => onboard.setName(event.target.value)} />
            <button className="button secondary" type="button" id="project-sync-onboard-check" disabled={planLocked} onClick={() => { if (onboard.path) void onboard.open(onboard.path, onboard.name.trim()); }}>
              この名前でもう一度確認
            </button>
          </div>
        </div>
        {(copy || taken) && (
          <label className="field project-sync-onboard-dest">
            <span className="project-sync-field-head">
              <span>{destLabel}</span>
              <span className="meta">存在しないか空のフォルダ</span>
            </span>
            <input id="project-sync-onboard-dest" type="text" spellCheck={false} value={onboard.dest} disabled={planLocked} onChange={(event) => onboard.setDest(event.target.value)} />
          </label>
        )}
        <div className="project-sync-onboard-summary">
          <span>
            <strong>{`送るファイル ${plan.files} 件・${formatSize(plan.bytes)}`}</strong>
            {` · LFS ${plan.lfs_files} 件・${formatSize(plan.lfs_bytes)}`}
          </span>
          <span className="meta">{`Unity ${plan.unity_version || "不明"}`}</span>
          <span className="meta">{`サーバー：${view.server_url} · ${plan.owner || "未確認"}`}</span>
        </div>
        {(split.blocks.length > 0 || stopLines.length > 0) && (
          <div className="project-sync-onboard-block-section">
            {split.blocks.length > 0 && (
              <>
                <h4>開始できない理由</h4>
                <div className="project-sync-issue-groups" id="project-sync-onboard-issues">
                  {blockGroups.map((group) => {
                    const hasHead = Boolean(group.sharedTitle || group.sharedDetail || group.sharedGuidance);
                    return (
                      <div className={hasHead ? "project-sync-block-group has-head" : "project-sync-block-group no-head"} key={group.code} data-code={group.code}>
                        {hasHead && (
                          <div className="project-sync-block-group-head">
                            {group.sharedTitle && (
                              <p className="project-sync-block-group-title">
                                <span className="project-sync-issue-title error-text">{group.sharedTitle}</span>
                                <span className="meta">{`${group.issues.length} 件`}</span>
                              </p>
                            )}
                            {group.sharedDetail && <p className="project-sync-issue-detail">{group.sharedDetail}</p>}
                            {group.sharedGuidance && (
                              <p className="project-sync-issue-guidance">
                                <span className="project-sync-issue-label">対処方法</span>
                                <span>{group.sharedGuidance}</span>
                              </p>
                            )}
                          </div>
                        )}
                        <ul className="project-sync-issues">
                          {group.issues.map((issue, index) => (
                            <IssueRow
                              key={issue.id}
                              issue={issue}
                              disabled={planLocked}
                              onAction={act}
                              hideTitle={Boolean(group.sharedTitle)}
                              hideDetail={Boolean(group.sharedDetail)}
                              hideGuidance={Boolean(group.sharedGuidance) || (index > 0 && Boolean(issue.guidance) && issue.guidance === group.issues[index - 1].guidance)}
                              suppressedNotes={new Set(group.sharedNotes)}
                            />
                          ))}
                        </ul>
                        {group.sharedNotes.map((note, index) => (
                          <p className="meta project-sync-issue-note" key={`note-${index}`}>{`※ ${note}`}</p>
                        ))}
                      </div>
                    );
                  })}
                </div>
              </>
            )}
            <Lines title="開始できない理由" items={stopLines} stop />
          </div>
        )}
        {chosen.length > 0 && (
          <div className="project-sync-draft" id="project-sync-onboard-draft">
            <h4>初回送信で追加する設定</h4>
            <ul className="project-sync-draft-list">
              {chosen.map((item) => (
                <li key={`${item.kind}-${item.target ?? ""}`} data-choice-kind={item.kind} data-choice-target={item.target ?? undefined}>
                  <span className="project-sync-draft-label">
                    {item.label}
                    {item.meta && <span className="meta">{` · ${item.meta}`}</span>}
                  </span>
                  <button className="button secondary" type="button" disabled={planLocked} onClick={() => void onboard.removeChoice(item)}>
                    取り消す
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
        {(split.warnings.length > 0 || split.folded.length > 0) && (
          <div className="project-sync-onboard-warnings" id="project-sync-onboard-warnings">
            <h4>確認事項</h4>
            {split.warnings.length > 0 && (
              <ul className="project-sync-issues">
                {split.warnings.map((issue) => <IssueRow key={issue.id} issue={issue} disabled={planLocked} onAction={act} />)}
              </ul>
            )}
            {split.folded.map((group) => <FoldedGroup key={group.code} group={group} />)}
          </div>
        )}
        <Lines title="確認事項" items={warnLines} />
        <Lines title="前回の取り込みで残っているもの" items={plan.leftovers} />
        {plan.name_taken && (
          <p className="note-strong error-text">{`サーバーに同じ名前のリポジトリ「${plan.name_taken.name}」があります。自動では紐づけず、どちらも変更していません。`}</p>
        )}
        {(writes.length > 0 || ignored.length > 0) && (
          <details className="project-sync-onboard-details" id="project-sync-onboard-details">
            <summary>{detailsSummary(writes.length, ignored.length)}</summary>
            <div className="project-sync-onboard-details-grid">
              {writes.length > 0 && <div><Lines title="このフォルダに書くもの" items={writes} /></div>}
              {ignored.length > 0 && <div><Lines title="送らないもの" items={ignored} /></div>}
            </div>
          </details>
        )}
        {onboard.error && (
          <div className="project-sync-dialog-alert" id="project-sync-onboard-error" role="alert">
            {onboard.error.split("\n").map((line, index) => (
              <p key={`${index}-${line}`} className="note-strong error-text">{line}</p>
            ))}
          </div>
        )}
      </div>
    </ProjectSyncDialog>
  );
}
