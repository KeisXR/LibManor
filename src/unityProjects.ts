import { ownString } from "./lookup";
import { mediaSrc } from "./media";
import type { ProgressBoard, ProgressEntry } from "./progress";
import { matchesSearchTokens, searchTokens } from "./searchUtils";
import type { AvatarCard, InstallVerdict, ProjectContents, ProjectProduct, UnityProject } from "./types";

/** 判断だけの補助。業務の判定（開けるか、どの Unity か）は Rust の `unity_projects.rs` が持つ。 */

export type ProjectKindFilter = "all" | "avatar" | "world";
export type ProjectGroupMode = "recent" | "avatar";
export type ProjectViewMode = "list" | "card";

export function normalizeProjectsView(value?: string | null): ProjectViewMode {
  return value === "card" ? "card" : "list";
}

export const PROJECT_KIND_LABEL: Record<UnityProject["kind"], string> = {
  avatar: "アバター",
  world: "ワールド",
  unknown: "種類不明",
};

/** 同梱している Unity エディタ拡張のパッケージ名（Rust の `unity_bridge::PACKAGE_NAME` と一致）。 */
export const UNITY_BRIDGE_PACKAGE = "app.vrclibman.unity";

/** 登録済みの参照は、修復が必要な場合も一括追加の対象から外す。 */
export function hasUnityBridgePackage(project: Pick<UnityProject, "bridgeInstalled" | "bridgeNeedsRepair" | "packages">): boolean {
  return project.bridgeNeedsRepair === true || project.bridgeInstalled === true || project.packages.some((item) => item.name === UNITY_BRIDGE_PACKAGE);
}

/** 名前・パス・結び付けたアバターと種類で絞る。空白区切りはすべてを含むもの。 */
export function filterProjects(
  projects: UnityProject[],
  query: string,
  showHidden: boolean,
  kind: ProjectKindFilter = "all",
): UnityProject[] {
  const words = searchTokens(query);
  return projects.filter((project) => {
    if (project.hidden && !showHidden) return false;
    if (kind !== "all" && project.kind !== kind) return false;
    if (words.length === 0) return true;
    const text = [project.name, project.path, ...project.avatars.map((avatar) => avatar.name)].join("\n");
    return matchesSearchTokens(text, words);
  });
}

export interface ProjectGroup {
  key: string;
  title: string;
  items: UnityProject[];
}

/**
 * プロジェクト一覧のまとめ方。
 * - `recent`: 開いているプロジェクトがあれば先頭へ分け、残りを並べる。
 * - `avatar`: 結び付けたアバター別（ワールドは「ワールド」、未結び付けは「アバター未設定」）。
 */
export function groupProjects(projects: UnityProject[], mode: ProjectGroupMode): ProjectGroup[] {
  if (projects.length === 0) return [];
  if (mode === "avatar") {
    const order: string[] = [];
    const map = new Map<string, ProjectGroup>();
    for (const project of projects) {
      const key =
        project.kind === "world"
          ? "__world__"
          : project.avatars.length > 0
            ? `avatar:${project.avatars[0].id}`
            : "__unlinked__";
      const title =
        project.kind === "world"
          ? "ワールド"
          : project.avatars.length > 0
            ? project.avatars[0].name
            : "アバター未設定";
      const existing = map.get(key);
      if (existing) existing.items.push(project);
      else {
        order.push(key);
        map.set(key, { key, title, items: [project] });
      }
    }
    const rank = (key: string) => (key === "__unlinked__" ? 1 : key === "__world__" ? 2 : 0);
    return order
      .map((key) => map.get(key)!)
      .sort((a, b) => rank(a.key) - rank(b.key) || a.title.localeCompare(b.title, "ja"));
  }
  const opened = projects.filter((project) => project.running === "open");
  const others = projects.filter((project) => project.running !== "open");
  const groups: ProjectGroup[] = [];
  if (opened.length > 0) groups.push({ key: "open", title: "いま開いているプロジェクト", items: opened });
  if (others.length > 0) {
    groups.push({ key: "others", title: opened.length > 0 ? "そのほかのプロジェクト" : "", items: others });
  }
  return groups;
}

export interface ResolvedProjectThumb {
  src: string | null;
  source: "manual" | "unity" | "avatar" | "none";
  label: string;
}

/**
 * プロジェクトのサムネイル解決順:
 * 1. プロジェクトのサムネイル（手動設定 / Unity で撮影 / Unity 拡張から取得）
 * 2. 結び付けたアバターのサムネイル
 * 3. 未設定（プレースホルダ）
 */
export function resolveProjectThumb(
  project: Pick<UnityProject, "thumbnailPath" | "thumbnailVersion" | "thumbnailSource" | "avatars">,
  avatarsById: ReadonlyMap<string, Pick<AvatarCard, "thumbnailPath" | "thumbnailUrl">>,
): ResolvedProjectThumb {
  if (project.thumbnailPath) {
    const base = mediaSrc(project.thumbnailPath, null);
    if (base) {
      const src = project.thumbnailVersion != null ? `${base}?v=${project.thumbnailVersion}` : base;
      if (project.thumbnailSource === "unity") return { src, source: "unity", label: "Unity 拡張で取得" };
      if (project.thumbnailSource === "unity_manual") return { src, source: "unity", label: "Unity で撮影" };
      return { src, source: "manual", label: "手動設定" };
    }
  }
  for (const linked of project.avatars) {
    const card = avatarsById.get(linked.id);
    if (!card) continue;
    const src = mediaSrc(card.thumbnailPath, card.thumbnailUrl);
    if (src) return { src, source: "avatar", label: "アバター画像" };
  }
  return { src: null, source: "none", label: "サムネイル未設定" };
}

/** プロジェクトの詳細（中身）の画面。 */
export type ProjectView = "assets" | "manage" | "history";

export function projectDetailHref(projectId: string, view?: ProjectView): string {
  return `#/projects/${encodeURIComponent(projectId)}${view ? "/" + view : ""}`;
}

export function projectAvatarHref(projectId: string, key: string): string {
  return `${projectDetailHref(projectId)}/avatar/${encodeURIComponent(key)}`;
}

/** 一覧の行に添える、いまの状態の短い言葉。無ければ null。 */
export function projectStateNote(project: UnityProject): string | null {
  if (project.state === "missing") return "フォルダが見つかりません";
  if (project.state === "timeout") return "確認できません";
  if (project.running === "open") return "開いています";
  if (project.running === "maybe") return "開いているかもしれません";
  if (!project.editorAvailable && project.version) return `Unity ${project.version} が見つかりません`;
  return null;
}

/** 「開く」を押せるか。版の合う Unity が無いときも押せるようにし、押したときに理由を出す。 */
export function canOpenProject(project: UnityProject): boolean {
  return project.state === "ok";
}

/** 最後に触った日。今日・昨日・n 日前、それより前は日付。 */
export function modifiedLabel(modified: number | null, now: number = Date.now()): string {
  if (modified == null) return "";
  const days = Math.floor((now / 1000 - modified) / 86400);
  if (days <= 0) return "今日";
  if (days === 1) return "昨日";
  if (days < 30) return `${days} 日前`;
  const date = new Date(modified * 1000);
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}

export const VERDICT_LABEL: Record<InstallVerdict, string> = {
  installed: "導入済み",
  partial: "一部が入っています",
  missing: "入っていません",
  unknown: "判定できません",
  bundled: "同梱版",
};

/**
 * 入っている版の知らせ。判定は Rust（`unity_index::version_report`）で、ここは言い方だけ。
 * `note` は版について言えること、`adjusted` はマテリアルなどの違い（改変とは言わずに数だけ）。
 */
export function versionLines(product: Pick<ProjectProduct, "version" | "adjusted">): { note: string | null; adjusted: string | null } {
  const version = product.version;
  let note: string | null = null;
  if (version?.kind === "older") {
    note = `古いバージョンが入っています。新しいファイル（${version.newer}）があります`;
  } else if (version?.kind === "differs") {
    note =
      version.versions >= 2
        ? `ローカルのどのバージョンとも違うテクスチャ・モデルなどが ${version.files} 個あります。改変したか、ローカルにないバージョンです`
        : `ローカルのファイルと違うテクスチャ・モデルなどが ${version.files} 個あります。古いバージョンか、改変した可能性があります`;
  }
  const adjusted =
    product.adjusted > 0
      ? `マテリアル・プレハブなど ${product.adjusted} 個は配布物から変わっています（色や設定の調整、Unity の保存し直しでも変わります）`
      : null;
  return { note, adjusted };
}

/** プロジェクトの詳細の節。入っていないものは並べない（ライブラリ全部が並ぶので）。 */
export interface ProjectSections {
  installed: ProjectProduct[];
  partial: ProjectProduct[];
  unknown: ProjectProduct[];
  /** 同梱版だけの商品（商品の zip に入っていた lilToon など）。 */
  bundled: ProjectProduct[];
}

export function projectSections(contents: ProjectContents): ProjectSections {
  const by = (verdict: InstallVerdict) =>
    contents.products
      .filter((product) => product.verdict === verdict)
      .sort((a, b) => a.title.localeCompare(b.title, "ja"));
  return { installed: by("installed"), partial: by("partial"), unknown: by("unknown"), bundled: by("bundled") };
}

/** 商品をアプリの中で開く先。購入履歴と同じ形（Rust の `library_link`）。 */
export function projectProductHref(product: Pick<ProjectProduct, "link" | "boothId">): string | null {
  const link = product.link;
  if (!link) return null;
  if (link.kind === "avatar") return link.avatarId ? `#/avatar/${encodeURIComponent(link.avatarId)}` : null;
  return `#/${link.kind === "world" ? "worlds" : "assets"}/item/${encodeURIComponent(product.boothId)}`;
}

/** 調べた日時の言い方。 */
export function scannedLabel(scannedAt: number | null, now: number = Date.now()): string {
  if (scannedAt == null) return "まだスキャンしていません";
  const minutes = Math.floor((now / 1000 - scannedAt) / 60);
  if (minutes < 1) return "たった今スキャンしました";
  if (minutes < 60) return `${minutes} 分前にスキャンしました`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 時間前にスキャンしました`;
  return `${modifiedLabel(scannedAt, now)} にスキャンしました`;
}

/** 開いたときに調べ直すか。結果が無い・古いとき。 */
export function needsScan(contents: ProjectContents | null): boolean {
  return contents == null || contents.scannedAt == null || contents.stale;
}

/** 商品カードの「導入済み」の印に使う、商品ごとの判定（導入済みと一部だけ）。 */
export function installMarks(contents: ProjectContents | null): Map<string, "installed" | "partial"> {
  const marks = new Map<string, "installed" | "partial">();
  // 調べていない・調べたあとに索引が変わった（古い）結果からは印を出さない。
  if (!contents || contents.scannedAt == null || contents.stale) return marks;
  for (const product of contents.products) {
    if (product.verdict === "installed" || product.verdict === "partial") marks.set(product.boothId, product.verdict);
  }
  return marks;
}

/** 印を出すプロジェクト。選んでいたものが結び付けに残っていればそれ、無ければ最初の 1 つ。 */
export function markProjectId(linked: UnityProject[], current: string | null): string | null {
  if (current && linked.some((project) => project.id === current)) return current;
  return linked[0]?.id ?? null;
}

/** 入っているアバター本体のうち、プロジェクトにまだ結び付けていないもの（結び付けの候補）。 */
export function bodySuggestions(contents: ProjectContents | null, project: UnityProject | null): ProjectProduct[] {
  // 古い結果からは言わない（調べ直すまで何も言わない）。
  if (!contents || !project || contents.scannedAt == null || contents.stale) return [];
  const linked = new Set(project.avatars.map((avatar) => avatar.id));
  return contents.products.filter(
    (product) =>
      product.verdict === "installed" && product.link?.kind === "avatar" && product.link.avatarId != null && !linked.has(product.link.avatarId),
  );
}

/** アバターに結び付けられるプロジェクト（隠しておらず、ワールドのプロジェクトでなく、まだ結び付けていないもの）。 */
export function linkableProjects(projects: UnityProject[], avatarId: string): UnityProject[] {
  return projects.filter(
    (project) => !project.hidden && project.kind !== "world" && !project.avatars.some((avatar) => avatar.id === avatarId),
  );
}

/** VPM パッケージの見せ方。読みやすい名前を知っていれば「lilToon（jp.lilxyzw.liltoon）」、知らなければ名前そのもの。 */
export function vpmPackageLabel(name: string, names: Record<string, string> | undefined): string {
  const display = ownString(names, name)?.trim();
  return display && display !== name ? `${display}（${name}）` : name;
}

/** 裏で走っている Unity パッケージ索引作り・プロジェクト照合の進捗。動いていなければ null。 */
export function backgroundSyncProgress(board: ProgressBoard | undefined): ProgressEntry | null {
  if (!board) return null;
  for (const job of ["unity-project-sync", "unity-index"]) {
    const entry = board.jobs[job];
    if (entry && entry.state === "running") return entry;
  }
  return null;
}
