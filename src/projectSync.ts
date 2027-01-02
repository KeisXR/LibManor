import { ownString } from "./lookup";
/**
 * 「プロジェクト同期」（docs/project-sync.md）の型と、表示の文の組み立て。
 * 同期エンジン（vcc-git-sync）が返す `TokenState` / `PairOutcome` は、エンジンの形（snake_case）のまま受け取る。
 * ペアリングコード・トークン・接続文字列は、ここでは保持しない。
 */

/** 設定の「プロジェクト同期」の状態。オフの間はサイドバーにも出さない。 */
export interface ProjectSyncStatus {
  enabled: boolean;
}

/** Git と Git LFS が見つかるか。見つかったときは `--version` の 1 行目、見つからなければ null。 */
export interface ProjectSyncEnvironment {
  git: string | null;
  gitLfs: string | null;
}

/** 登録時にサーバーへ確かめた結果（エンジンの `AccessReport`）。 */
export interface ProjectSyncAccessReport {
  reachable: boolean;
  token_valid: boolean | null;
  login: string | null;
  can_read_repository: boolean | null;
  can_write_repository: boolean | null;
  can_create_repository: boolean | null;
  root_url_status: "ok" | "mismatch" | "unknown";
  server_root_url: string | null;
  problems: string[];
  notes: string[];
}

/** エンジンの `TokenState`。トークン自体は含まない。 */
export interface ProjectSyncTokenState {
  server_url: string;
  username: string;
  registered: boolean;
  signed_in: boolean;
  helper_problem: string | null;
  transport: "https" | "lan-http" | "allowed-http" | "";
  unencrypted_note: string | null;
  plain_http_allowed: boolean;
  check: ProjectSyncAccessReport | null;
}

/** エンジンの `PairOutcome`（`TokenState` に、サーバーに作ったトークンの名前が付く）。 */
export interface ProjectSyncPairOutcome extends ProjectSyncTokenState {
  token_name: string;
}

/** 登録の状態の 1 行（同期エンジンの画面と同じ言い方）。 */
export function tokenStateText(state: ProjectSyncTokenState): string {
  if (state.registered) return "登録済みです（トークン自体は表示しません）。";
  if (state.signed_in) {
    return "このサーバーにはブラウザでサインイン済みです。同期はこのサインインを使うので、トークンの登録は不要です。";
  }
  return "まだ登録されていません。";
}

const TRANSPORT_LABELS: Record<string, string> = {
  https: "https（暗号化あり）",
  "lan-http": "http（LAN・VPN の中のアドレス）",
  "allowed-http": "http（このサーバーに限って許可）",
};

/** 接続の方式。URL が無いときや、許可されていない http のときは null。 */
export function transportText(transport: string): string | null {
  return ownString(TRANSPORT_LABELS, transport) ?? null;
}

/** 要対応・未確認・接続不可・認証不可など、自動で消さずに残すべき確認結果か。 */
export function checkHasAttention(check: ProjectSyncAccessReport | null | undefined): boolean {
  if (!check) return false;
  return (
    !check.reachable ||
    check.token_valid === false ||
    (check.problems ?? []).length > 0 ||
    (check.notes ?? []).length > 0 ||
    check.root_url_status === "unknown"
  );
}

/** 登録でわかったこと（届くか、トークン、権限、ROOT_URL）。同期エンジンの画面の `checkText` と同じ言い方。 */
export function checkLines(check: ProjectSyncAccessReport | null | undefined): string[] {
  if (!check) return [];
  const lines: string[] = [];
  if (check.reachable && check.token_valid && !(check.problems ?? []).length) {
    const base = check.can_create_repository
      ? "サーバーに届き、トークンが有効で、取り込み（リポジトリの作成）と同期に要る権限があることを確かめました。"
      : "サーバーに届き、トークンが有効なことを確かめました。";
    const rootOk = check.root_url_status === "ok" ? "サーバーのアドレスの設定も合っています。" : "";
    lines.push(base + rootOk);
  }
  for (const problem of check.problems ?? []) lines.push(`要対応：${problem}`);
  const notes = [...(check.notes ?? [])];
  if (check.root_url_status === "unknown" && !notes.some((note) => note.includes("FORGEJO_ROOT_URL"))) {
    notes.push("サーバーのアドレスの設定（FORGEJO_ROOT_URL）は確かめられませんでした。");
  }
  for (const note of notes) lines.push(`未確認：${note}`);
  return lines;
}

/** ペアリングコードで登録できたときの 1 行（同期エンジンの画面と同じ言い方）。 */
export function pairedText(outcome: ProjectSyncPairOutcome): string {
  const problems = outcome.check?.problems ?? [];
  return problems.length
    ? `この PC のトークン「${outcome.token_name}」を登録しましたが、直すところがあります（下の「登録の状態」）。`
    : `この PC のトークン「${outcome.token_name}」を登録しました。ペアリングコードはもう要りません。`;
}

/** 接続文字列で登録できたときの 1 行。 */
export function connectedText(state: ProjectSyncTokenState): string {
  const problems = state.check?.problems ?? [];
  return problems.length
    ? "接続文字列で登録しましたが、直すところがあります（下の「登録の状態」）。"
    : "接続文字列で登録しました。";
}
