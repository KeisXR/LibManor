/**
 * 「プロジェクト同期」の競合の解決・同期の途中で Unity が開かれたときの復帰・履歴から過去に戻す
 * （docs/project-sync.md の段階 4）の型と、表示の文の組み立て。
 * 同期エンジン（vcc-git-sync）が返すものは、エンジンの形（snake_case）のまま受け取る。
 * 競合と復帰の言い方は同期エンジンの画面（apps/desktop/ui/app.js / index.html）に合わせ、
 * 履歴と戻す操作の言い方はエンジンの CLI（`sync history` / `show` / `restore`）に合わせている。
 */

import { ownString } from "./lookup";
import { formatSize, formatLocalTime } from "./projectSyncProjects";

const PHASE_LABELS: Record<string, string> = {
  synced: "同期済み",
  "pending-push": "送信待ち",
  "sent-resolve-incomplete": "反映未完了",
  "release-pending": "ロック解除待ち",
  "open-unsynced": "同期途中で停止",
  "paused-open-unsynced": "同期途中で停止",
  "lfs-incomplete": "LFS 取得未完了",
  "paused-conflict": "競合で停止中",
  conflict: "競合",
  "paused-offline": "オフライン",
  offline: "オフライン",
  "paused-locked": "ほかの PC が使用中",
  locked: "ほかの PC が使用中",
  "lock-lost": "ロック喪失",
  "paused-lock-lost": "ロック喪失",
  "paused-missing": "フォルダなし",
  error: "エラー",
  refused: "中止",
  nothing: "変更なし",
  restored: "復元済み",
};

/** 同期エンジンの phase / outcome 値を日本語ラベルに変換する（未知の値はそのまま）。 */
export function phaseLabel(phase: string): string {
  return ownString(PHASE_LABELS, phase) ?? phase;
}

/** 片方の PC での変更（`engine::PathChange`）。`kind` は `追加`・`変更`・`削除`。 */
export interface ProjectSyncPathChange {
  host: string;
  kind: string;
  commit: string;
  message: string;
  committed_at: string;
  mtime: string | null;
  size: number | null;
  lfs: boolean;
}

/** 競合の画面の 1 ファイル（`conflict::ConflictFileView`）。`default_take` は片側だけの変更で決まっている側。 */
export interface ProjectSyncConflictFile {
  path: string;
  conflict: boolean;
  local: ProjectSyncPathChange | null;
  remote: ProjectSyncPathChange | null;
  default_take: "local" | "remote" | null;
}

export interface ProjectSyncConflictView {
  /** 選ぶものがあるときは `paused-conflict`。 */
  phase: string;
  /** 両方の側を残してある退避ブランチ。 */
  branch: string | null;
  files: ProjectSyncConflictFile[];
  conflict_count: number;
  message: string;
}

export type ProjectSyncTake = "local" | "remote";

/** 確定に送る採用の側は、この 2 つの文字列だけ。 */
export function isProjectSyncTake(value: unknown): value is ProjectSyncTake {
  return value === "local" || value === "remote";
}

export interface ProjectSyncChoice {
  path: string;
  take: ProjectSyncTake;
}

/** エンジンの結果（`engine::EngineReport`）のうち、画面が使うもの。 */
export interface ProjectSyncEngineReport {
  operation?: string;
  phase: string;
  synced?: boolean;
  committed?: boolean;
  pushed?: boolean;
  head?: string | null;
  conflict_branch?: string | null;
  messages: string[];
}

/** 復帰の画面（`service::RecoverView`）。 */
export interface ProjectSyncRecoverView {
  open_unsynced: boolean;
  /** Unity が開いている。閉じるまでどちらの選択もエンジンが断る。 */
  unity_open: boolean;
  preview: string;
  /** `git status --short` の行（「この状態を記録する」で記録されるもの）。 */
  changes: string[];
  more_changes: number;
}

export interface ProjectSyncHistoryFile {
  path: string;
  kind: string;
}

/** 履歴の 1 件（`engine::HistoryEntry`）。 */
export interface ProjectSyncHistoryEntry {
  id: string;
  short_id: string;
  committed_at: string;
  time: string;
  committed_utc: string;
  host: string;
  /** `import`、`auto`、`auto-merge`、`restore`、`recover`、`conflict-save`、`name-repair`、`other`。 */
  kind: string;
  auto_merged?: boolean;
  restored_from: string | null;
  message: string;
  added: number;
  modified: number;
  deleted: number;
  files: ProjectSyncHistoryFile[];
  more_files: number;
  sent: boolean;
  current: boolean;
}

export interface ProjectSyncHistory {
  entries: ProjectSyncHistoryEntry[];
  skip: number;
  limit: number;
  next_skip: number | null;
  head: string | null;
  unsent: number;
  behind: number;
  messages: string[];
}

export interface ProjectSyncRestoreChange {
  path: string;
  /** `増える`・`減る`・`変わる`。 */
  change: string;
}

/** 戻すと何が変わるか（`engine::RestorePlan`）。書き換えない。 */
export interface ProjectSyncRestorePlan {
  target: ProjectSyncHistoryEntry;
  /** この確認で比べた履歴の先頭（完全な id）。戻すときにエンジンへ渡す。無いときは戻せない。 */
  head: string | null;
  whole: boolean;
  paths: string[];
  selected: string[];
  changes: ProjectSyncRestoreChange[];
  appear: number;
  disappear: number;
  change: number;
  uncommitted: string[];
  /** 戻せない理由。空なら戻せる。 */
  blocking: string[];
  notes: string[];
}

export interface ProjectSyncRestoreReport {
  /** `restored`・`nothing`・`refused`（`preview` は確認だけ）。 */
  outcome: string;
  plan: ProjectSyncRestorePlan;
  before: string | null;
  commit: string | null;
  report: ProjectSyncEngineReport;
}

/** 履歴の 1 ページの件数（エンジンの既定と同じ）。 */
export const HISTORY_PAGE = 20;

// ---- 競合の解決（同期エンジンの画面の競合の画面と同じ言い方） ----

export const CONFLICT_LOADING = "競合の内容を読み込んでいます。数秒かかることがあります…";
export const CONFLICT_NOTE =
  "ファイルごとに、この PC と相手の PC のどちらを採用するか選びます。採用しない側もバックアップ用ブランチと履歴に残ります。ファイルの中身は混ぜません。";
export const CONFLICT_APPLYING = "選んだ内容を適用しています。取得・復元・送信が終わるまでお待ちください。";
export const CONFLICT_MISSING = "まだ選んでいないファイルがあります。";

/** 片方の PC で何が起きたか（同期エンジンの画面の `sideCell` と同じ行）。 */
export function sideLines(change: ProjectSyncPathChange | null, label: string): string[] {
  if (!change) return [`${label}：変更なし`];
  return [
    `${label}：${change.host}`,
    `${change.kind}・${formatSize(change.size)}${change.lfs ? "・LFS" : ""}`,
    `変更日時 ${formatLocalTime(change.mtime || change.committed_at)}`,
    `コミット ${(change.commit || "").slice(0, 8)}`,
  ];
}

/** 片側だけの変更で、エンジンが決めた採用（同期エンジンの画面と同じ文）。 */
export function defaultTakeText(take: string | null): string {
  return take === "local" ? "この PC の変更を反映" : "相手の変更を反映";
}

/** 確定の前の確認。 */
export function conflictConfirmText(name: string, view: ProjectSyncConflictView, choices: ProjectSyncChoice[]): string {
  const local = choices.filter((choice) => choice.take === "local").length;
  const remote = choices.length - local;
  const oneSided = view.files.length - view.conflict_count;
  const lines = [
    `「${name}」の競合を、選んだ内容で確定します（この PC を採用 ${local} 件・相手を採用 ${remote} 件${oneSided > 0 ? `・片方だけの変更 ${oneSided} 件はそのまま反映` : ""}）。`,
    `採用しない側もバックアップ用ブランチ${view.branch ? `（${view.branch}）` : ""}と履歴に残ります。ファイルの中身は混ぜません。`,
    "確定すると、取得・復元・送信まで続けて行います。",
  ];
  return lines.join("\n");
}

export function lastMessage(report: Pick<ProjectSyncEngineReport, "messages">): string {
  return (report.messages || []).filter((line) => !line.startsWith("unity:")).slice(-1)[0] || "";
}

/** エンジンの文（`unity:` の行を除く）。文はそのまま。 */
export function engineMessages(report: Pick<ProjectSyncEngineReport, "messages"> | null | undefined): string[] {
  return (report?.messages || []).filter((line) => !line.startsWith("unity:"));
}

/**
 * 確定の結果。`done` は確定まで進んだか（画面を閉じる）。`ok` はそのまま成功として見せてよいか：
 * `synced` で終わったときだけ true。ほかの段階で終わったとき（`pending-push`・`sent-resolve-incomplete`・
 * `release-pending` など）は、送れていてもエンジンの文をすべて出し、成功の色にしない。
 */
export function conflictResultText(report: ProjectSyncEngineReport): { ok: boolean; text: string; done: boolean } {
  const messages = engineMessages(report);
  const phase = phaseLabel(report.phase);
  if (!["synced", "pending-push"].includes(report.phase) && !report.pushed) {
    return { ok: false, done: false, text: [`適用は完了していません（${phase}）。`, ...messages].join("\n") };
  }
  if (report.phase === "synced") {
    return {
      ok: true,
      done: true,
      text: report.pushed ? "選んだ内容で確定し、送信しました。" : `確定しました（${phase}）。${lastMessage(report)}`,
    };
  }
  const head = report.pushed ? `選んだ内容で確定し、送信しました（${phase}）。` : `確定しました（${phase}）。`;
  return { ok: false, done: true, text: [head, ...messages].join("\n") };
}

// ---- 同期の途中で Unity が開かれたときの復帰（同期エンジンの画面と同じ言い方） ----

export const RECOVER_NOTE =
  "前回の同期は、Unity が開かれたところで止めています。Unity を閉じてから、どちらかを選んでください。自動ではコミットしません。どちらの場合も、次に開いたときに Unity が Library を作り直す（再インポートする）ことがあります。";
export const RECOVER_RETRY_NOTE =
  "同期をやり直す：途中だった LFS の取得とパッケージの復元をやり直します（何度行っても同じ結果になります）。そのあと自動同期に戻ります。";
export const RECOVER_RECORD_NOTE =
  "この状態を記録する：いまのフォルダの内容を、この PC の変更として記録（コミット）します。そのあと自動同期に戻り、サーバーへ送ります。";
export const RECOVER_GONE = "復帰が必要な状態ではなくなっています。閉じてください。";
export const RECOVER_UNITY_OPEN = "Unity が開いています。閉じてから選んでください（開いている間は実行しません）。";

export function recoverProgress(choice: "retry" | "record"): string {
  return choice === "retry"
    ? "同期をやり直しています。LFS の取得とパッケージの復元が終わるまでお待ちください。"
    : "いまの状態を記録しています。";
}

/**
 * 「この状態を記録する」の前の確認。「同期をやり直す」は何度行っても同じ結果になるので確認しない
 * （記録は、いまのフォルダの内容をサーバーとほかの PC へ送るので、押し間違いを確認で止める）。
 */
export function recoverConfirmText(name: string, changes: number): string {
  return `「${name}」のいまのフォルダの内容を、この PC の変更として記録（コミット）します${changes > 0 ? `（${changes} 件）` : ""}。\nそのあと自動同期に戻り、サーバーへ送ります。`;
}

/** 復帰の結果。完了していないときは ok: false（画面を閉じない）。 */
export function recoverResultText(choice: "retry" | "record", report: ProjectSyncEngineReport): { ok: boolean; text: string } {
  if (report.phase === "open-unsynced") {
    return { ok: false, text: `復帰は完了していません。${lastMessage(report)}` };
  }
  if (choice === "record") {
    return {
      ok: true,
      text: report.committed
        ? "いまの状態を記録しました。自動同期に戻り、次の周期でサーバーへ送ります。"
        : "記録する変更はありませんでした。自動同期に戻りました。",
    };
  }
  return {
    ok: true,
    text: report.phase === "synced"
      ? "同期をやり直し、最新になりました。自動同期に戻りました。"
      : `同期をやり直しました（${phaseLabel(report.phase)}）。自動同期に戻り、続きはそちらで行います。${lastMessage(report)}`,
  };
}

// ---- 履歴と、過去の状態に戻す（エンジンの CLI の言い方に合わせ、画面の説明はこのアプリで足した） ----

export const HISTORY_NOTES = [
  "この PC が取り込んだ記録を、新しい順に並べています（読むだけで、サーバーには問い合わせません）。",
  "戻すと、選んだ時点の内容を新しい記録として一番上に積みます。履歴は書き換えないので、戻したあとでも、戻す前の時点にまた戻せます。ほかの PC には、いつもの同期で届きます。",
  "戻す前に、いつもの同期（未記録の変更の記録 → サーバーの変更の取り込み → 未送信の送信）を行います。それができないとき（オフライン、ほかの PC が使用中、競合で止まっている、Unity が開いている）は戻さずに、理由を出します。",
  "Library などの追跡していないフォルダは変えません。一部だけ戻すときは、ファイルと .meta を組で、フォルダは中身と .meta ごと戻します（.meta が欠ける戻し方は断ります）。",
];

export const RESTORING =
  "戻しています。先にいつもの同期を行い、その時点の LFS のファイルを取ってから戻して送ります。終わるまでお待ちください。";

/** 履歴の 1 件の印（CLI の `sync history` と同じ言い方）。 */
export function historyMarks(entry: ProjectSyncHistoryEntry): string[] {
  const marks: string[] = [];
  if (entry.current) marks.push("いまの状態");
  if (!entry.sent) marks.push("未送信");
  if (entry.restored_from) marks.push(`${entry.restored_from.slice(0, 7)} に戻した`);
  else if (entry.auto_merged || entry.kind === "auto-merge") marks.push("自動でまとめた");
  else if (entry.kind === "recover") marks.push("競合の解決");
  else if (entry.kind === "name-repair") marks.push("名前の重複をまとめた");
  return marks;
}

/** 履歴の 1 件の見出し（CLI の `sync history` の 1 行目と同じ並び）。 */
export function historyLine(entry: ProjectSyncHistoryEntry): string {
  return `${entry.short_id}  ${entry.time}  ${entry.host || "(不明)"}  追加 ${entry.added} / 変更 ${entry.modified} / 削除 ${entry.deleted}`;
}

/** 履歴の 1 件の変わったファイル（CLI の 2 行目と同じ）。 */
export function historyFiles(entry: ProjectSyncHistoryEntry): string {
  const files = entry.files.map((file) => `${file.kind} ${file.path}`);
  if (entry.more_files > 0) files.push(`ほか ${entry.more_files} 件`);
  return files.join(", ");
}

/** 戻す先の 1 行（CLI の `戻す先:` と同じ並び）。 */
export function targetLine(plan: ProjectSyncRestorePlan): string {
  const target = plan.target;
  return `${target.short_id}  ${target.time}  ${target.host || "(不明)"}`;
}

export function rangeLines(plan: ProjectSyncRestorePlan): string[] {
  if (plan.whole) return ["範囲：プロジェクト全体"];
  return [`範囲：${plan.paths.join(", ")}`, `（.meta とフォルダの中身を含めて ${plan.selected.length} 件）`];
}

export function countsLine(plan: ProjectSyncRestorePlan): string {
  return `いまと比べて：増える ${plan.appear} 件・減る ${plan.disappear} 件・変わる ${plan.change} 件`;
}

/** 戻す前の確認。プロジェクト・時点・件数を必ず入れる。 */
export function restoreConfirmText(name: string, plan: ProjectSyncRestorePlan): string {
  const target = plan.target;
  const who = target.host ? `・${target.host}` : "";
  const range = plan.whole
    ? "プロジェクト全体"
    : `選んだファイル・フォルダ（.meta とフォルダの中身を含めて ${plan.selected.length} 件）`;
  const lines = [
    `「${name}」を、${target.time}（${target.short_id}${who}）の状態に戻します。`,
    `範囲：${range}`,
    countsLine(plan),
  ];
  if (plan.uncommitted.length > 0) {
    lines.push(`未記録の変更 ${plan.uncommitted.length} 件は、戻す前に記録して送ります。`);
  }
  lines.push(
    "戻す前に、いつもの同期を行います。できないとき（オフライン、ほかの PC が使用中、競合、Unity が開いている）は戻しません。",
    "戻した結果は新しい記録として積み、履歴は書き換えません。戻す前の状態にも、あとで戻せます。",
    "Library などの追跡していないフォルダは変えません。",
  );
  return lines.join("\n");
}

/**
 * 戻した結果。エンジンの文はそのまま使う。`synced` で終わったときだけ成功の色にし、ほかの段階で終わったとき
 * （`open-unsynced`・`lfs-incomplete`・`pending-push` など）と断ったとき（確認のあとに履歴が進んだ・ほかの PC の
 * 変更を受け取ったときも）は、エンジンの文をすべて出す（断った理由のあとに足された文で、理由が隠れないように）。
 * `viewed` は画面で確かめた確認で、エンジンが戻す直前に確かめ直した件数（`report.plan`）がそれと違ったときは、
 * そう書き足す。
 */
export function restoreResultText(report: ProjectSyncRestoreReport, viewed?: ProjectSyncRestorePlan): { ok: boolean; text: string } {
  const messages = engineMessages(report.report);
  const clean = report.report?.phase === "synced";
  if (report.outcome === "restored") {
    const from = messages.findIndex((line) => line.includes("の状態に戻しました"));
    const lines = clean ? (from >= 0 ? messages.slice(from) : messages.slice(-1)) : [...messages];
    if (viewed && report.plan && !sameCounts(viewed, report.plan)) lines.push(restoreCountsChangedText(report.plan));
    if (report.before) lines.push(`元に戻すには、履歴の ${report.before.slice(0, 7)} の時点に戻してください。`);
    return { ok: clean, text: lines.join("\n") };
  }
  if (report.outcome === "nothing") {
    const lines = clean ? messages.slice(-1) : [...messages];
    return { ok: clean, text: lines.join("\n") || "選んだ時点と同じなので、何も変えませんでした。" };
  }
  return { ok: false, text: messages.join("\n") || `戻していません（${phaseLabel(report.report?.phase || report.outcome)}）。` };
}

function sameCounts(left: ProjectSyncRestorePlan, right: ProjectSyncRestorePlan): boolean {
  return left.appear === right.appear && left.disappear === right.disappear && left.change === right.change;
}

/**
 * エンジンが戻す直前に再確認した件数が、画面で確認した件数と違ったとき。ほかの PC の変更ではもう起きない
 * （エンジンが確認の先頭で断る）。確認は最後の記録と比べ、未記録の変更は別に数える（`uncommitted`）ので、
 * 戻す前の同期がこの PC の未記録の変更を記録すると、件数が変わることがある（記録した変更が戻す範囲の中なら、
 * それも戻す対象に入る）。そのときに、実際に戻した件数を伝える。
 */
export function restoreCountsChangedText(plan: ProjectSyncRestorePlan): string {
  return `確認したあとに状態が変わったため、戻す直前に再確認した内容で戻しました（${countsLine(plan)}）。`;
}

/** 戻す直前に読んだ履歴の先頭が、確認したときと違うとき（何も送らない）。 */
export const RESTORE_HEAD_MOVED =
  "確認したあとに履歴が進んだため、戻していません。履歴を再読み込みしたので、もう一度「この時点といまを比べる」から確認してください。";

/** 確認に、比べた履歴の先頭が無いとき（エンジンに「この先頭のときだけ戻す」を渡せないので、戻すボタンを出さない）。 */
export const RESTORE_NO_HEAD =
  "比べたいまの状態（履歴の先頭）が分からないため、戻せません。履歴を再読み込みしてから、もう一度確認してください。";

/** 確認のダイアログの間に、確認した内容・範囲が変わったとき（何も送らない）。 */
export const RESTORE_VIEW_CHANGED =
  "確認の間に表示している内容が変わったため、戻していません。いま出ている内容を確認してから、もう一度押してください。";

/** 次のページを読む間に履歴が進んだとき。 */
export const HISTORY_MOVED = "読んでいる間に履歴が進んだため、最初から再読み込みしました。";

/**
 * 行の状態から、戻す操作をエンジンが必ず断ると分かるときの理由（言い方はエンジンの断る理由に合わせた）。
 * オフライン・ロック待ちは、いまはつながっているかもしれないので止めず、エンジンに任せる。
 */
export function restoreBlockedText(state: string): string | null {
  switch (state) {
    case "paused-conflict":
      return "競合で止まっているため、いまは戻せません。先に競合を解決してください。";
    case "paused-open-unsynced":
      return "前回の同期の途中で Unity が開かれた状態のため、いまは戻せません。先に「同期をやり直す」か「この状態を記録する」を選んでください。";
    case "unity-running":
      return "Unity が開いているため、いまは戻せません。Unity を閉じてから、もう一度選んでください。";
    case "unity-crash-suspected":
      return "Unity の異常終了の疑いがあるため、いまは戻せません。先に行に書いてある対処をしてください。";
    case "paused-missing":
      return "フォルダが見つからないため、戻せません。";
    default:
      return null;
  }
}

/** 入力欄のパス（1 行に 1 つ）。空行は捨てる。 */
export function typedPaths(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

/**
 * 画面でも先に断る。理由の文。正しければ null。Rust の `relative_path`（src-tauri/src/project_sync/resolve.rs）と
 * 同じものを同じ順で断る：空・NUL・`:`（ドライブ。`.\C:\…` のように前に何か付いても）・区切りで始まるもの・
 * 先頭の `-`・`..`・`.`・空の区切り（フォルダを表す末尾の 1 つを除く）。
 */
export function relativePathProblem(raw: string): string | null {
  const path = raw.trim();
  if (!path) return "ファイル・フォルダのパスが空です。";
  if (path.includes("\0") || path.includes(":") || /^[\\/]/.test(path)) return `プロジェクトのフォルダの中の相対パスで指定してください: ${path}`;
  if (path.startsWith("-")) return `「-」で始まるパスは使えません: ${path}`;
  const parts = path.replace(/[\\/]$/, "").split(/[\\/]/);
  if (parts.some((part) => part.trim() === "..")) return `「..」を含むパスは使えません: ${path}`;
  if (parts.some((part) => part.trim() === "" || part.trim() === ".")) return `「.」や空の区切りを含むパスは使えません: ${path}`;
  return null;
}

export function sameList(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const a = [...left].sort();
  const b = [...right].sort();
  return a.every((value, index) => value === b[index]);
}
