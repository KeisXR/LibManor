/**
 * 「プロジェクト同期」の、Windows や macOS で同じ名前に見えるファイルをまとめる操作
 * （docs/project-sync.md の「名前の重複を直す」）の型と、表示の文の組み立て。
 * 同期エンジン（vcc-git-sync）の `AppService::name_repair_view` / `name_repair_apply` が返すものを、
 * エンジンの形（snake_case）のまま受け取る。何をまとめるか・どの GUID を残すかはエンジンが決める。
 */

import { formatLocalTime, formatSize } from "./projectSyncProjects";

/** 1 つの書き方（`engine::NameCandidate`）。 */
export interface ProjectSyncNameCandidate {
  path: string;
  /** `NFC`・`NFD`・`混在`。 */
  form: string;
  on_disk: boolean;
  tracked: boolean;
  in_head: boolean;
  size: number | null;
  /** 最後に変わった時刻（UTC）。 */
  modified: string | null;
  /** Git が記録する中身の id の先頭 12 文字。同じなら中身も同じ。 */
  content: string | null;
  /** この PC で同じファイルを開く、別の書き方。 */
  alias_of: string | null;
}

export interface ProjectSyncNameMetaCandidate {
  path: string;
  on_disk: boolean;
  guid: string | null;
  head_guid: string | null;
  alias_of: string | null;
}

/** 残す `.meta`（`engine::NameMetaPlan`）。 */
export interface ProjectSyncNameMetaPlan {
  path: string;
  /** 残す GUID。選んだ方で決まるときは null。 */
  guid: string | null;
  /** `head`（記録にある GUID）か `chosen`（選んだ方の GUID）。 */
  guid_source: string;
  candidates: ProjectSyncNameMetaCandidate[];
  note: string | null;
}

/** 1 つにまとめる名前（`engine::NameGroup`）。 */
export interface ProjectSyncNameGroup {
  id: string;
  /** 残す名前（`.meta` を除く）。 */
  path: string;
  /** `unicode`・`case`・`both`。 */
  kind: string;
  candidates: ProjectSyncNameCandidate[];
  same_content: boolean;
  needs_choice: boolean;
  take: string | null;
  meta: ProjectSyncNameMetaPlan | null;
}

export interface ProjectSyncNameRename {
  from: string;
  to: string;
}

/** 確認（`engine::NameRepairPlan`）。何も書き換えない。 */
export interface ProjectSyncNameRepairPlan {
  head: string | null;
  fingerprint: string;
  groups: ProjectSyncNameGroup[];
  renames: ProjectSyncNameRename[];
  blocking: string[];
  notes: string[];
}

export interface ProjectSyncNameChoice {
  id: string;
  take: string;
}

/** 結果（`engine::NameRepairReport`）。 */
export interface ProjectSyncNameRepairReport {
  /** `repaired`・`nothing`・`refused`。 */
  outcome: string;
  reason: string | null;
  commit: string | null;
  backup: string | null;
  merged: number;
  renamed: number;
  messages: string[];
  plan: ProjectSyncNameRepairPlan;
}

/** 行の状態（`ProjectStatus::repair`）が、この操作で直せるものか。 */
export const REPAIR_NAMES = "names";

export const NAME_REPAIR_NOTES = [
  "Windows は、濁点などの文字コード（NFC と NFD）だけが違う名前を別のファイルとして持てますが、macOS は同じファイルとして扱います。大文字・小文字だけが違う名前は、どちらも同じファイルとして扱います。そのため、こうした名前が 2 つあると、同期を止めています。",
  "まとめると、名前を 1 つ（濁点などは NFC）にそろえ、中身が同じものは 1 つだけ残します。.meta は、記録にある GUID を残します（Unity が複製ファイルに付け直した GUID ではなく、ほかのアセットが参照している方です）。",
  "外したファイルは、まとめる前に、このプロジェクトの .git の中にバックアップとして残します。結果は新しい記録になり、まとめる前の時点にも「履歴・過去に戻す」で戻せます。ほかの PC には、いつもの同期で届きます。",
  "Unity を閉じてから実行してください（開いている間は実行しません）。",
];

export const NAME_REPAIRING = "名前をまとめています。終わるまでお待ちください。";

export function kindLabel(kind: string): string {
  if (kind === "unicode") return "濁点などの文字コードだけが違う";
  if (kind === "case") return "大文字・小文字だけが違う";
  return "文字コードと大文字・小文字が違う";
}

/** 候補の書き方の説明（読み上げでも区別できるように、形と状態を言葉で書く）。 */
export function candidateLabel(candidate: ProjectSyncNameCandidate): string {
  const parts = [candidate.form === "NFD" ? "macOS 形式（NFD）" : candidate.form === "NFC" ? "通常の形式（NFC）" : "混在した形式"];
  if (!candidate.on_disk) parts.push("フォルダに無い");
  else if (candidate.alias_of) parts.push("この PC では上と同じファイル");
  if (candidate.size != null) parts.push(formatSize(candidate.size));
  if (candidate.modified) parts.push(`更新 ${formatLocalTime(candidate.modified)}`);
  if (!candidate.in_head) parts.push("未記録");
  return parts.join("・");
}

/** 残す .meta の説明。 */
export function metaLabel(meta: ProjectSyncNameMetaPlan): string {
  if (meta.guid && meta.guid_source === "head") return `.meta は記録にある GUID（${meta.guid}）を残します。`;
  if (meta.guid) return `.meta は GUID ${meta.guid} を残します。`;
  return ".meta は、選んだ方の GUID を残します。";
}

/** まとめるボタンを押せるか。中身が違うものは、すべて選ぶまで押せない。 */
export function nameRepairReady(plan: ProjectSyncNameRepairPlan | null, choices: Record<string, string>): boolean {
  if (!plan || plan.blocking.length > 0) return false;
  if (plan.groups.length === 0 && plan.renames.length === 0) return false;
  return plan.groups.every((group) => !group.needs_choice || group.candidates.some((c) => c.on_disk && c.path === choices[group.id]));
}

/** エンジンに送る選択。選ぶ必要のあるものだけ。 */
export function nameChoices(plan: ProjectSyncNameRepairPlan, choices: Record<string, string>): ProjectSyncNameChoice[] {
  return plan.groups
    .filter((group) => group.needs_choice && choices[group.id])
    .map((group) => ({ id: group.id, take: choices[group.id] }));
}

export function nameRepairConfirmText(name: string, plan: ProjectSyncNameRepairPlan): string {
  const lines = [`「${name}」で、同じ名前に見えるファイルをまとめます。`];
  if (plan.groups.length > 0) lines.push(`まとめるもの：${plan.groups.length} 件`);
  if (plan.renames.length > 0) lines.push(`名前をそろえるもの：${plan.renames.length} 件`);
  lines.push("外したファイルは .git の中にバックアップとして残し、結果は新しい記録として次の同期で送ります。");
  return lines.join("\n");
}

/** 結果の文。まとめられなかったときは ok: false（画面を閉じない）。 */
export function nameRepairResultText(report: ProjectSyncNameRepairReport): { ok: boolean; text: string } {
  if (report.outcome === "refused") {
    return { ok: false, text: report.reason || report.messages.join("\n") || "まとめられませんでした。" };
  }
  if (report.outcome === "nothing") {
    return { ok: true, text: "同じ名前に見えるファイルはありませんでした。" };
  }
  const left = report.messages.filter((line) => line.startsWith("まだ同じ名前に見えるもの"));
  const text = report.messages.join("\n") || "まとめました。次の同期で送ります。";
  return { ok: left.length === 0, text };
}
