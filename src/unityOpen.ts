import type {
  PackageNeed,
  PreparedUnityPackage,
  PreparedUnityPackages,
  UnityAvScan,
  UnityInstance,
  UnityLaunchResult,
  UnityPackageAction,
  UnityPackageFinding,
  UnityPackageList,
  UnityProject,
  UnityStatus,
} from "./types";

/**
 * 「Unityで開く」の純粋な判断。圧縮ファイルは展開せずに一覧し、選んだものだけを取り出して
 * 設定の既定 Unity に `-openfile` で 1 件ずつ渡す（ダブルクリックと同じ仕組み）。
 */

/** Unity パッケージに包んで渡せる単体のファイル。Rust の `unity_wrap::LOOSE_EXTENSIONS` と同じ並び。 */
const LOOSE = /.\.(mp3|wav|ogg|aif|aiff|png|jpg|jpeg|psd|tga|fbx|blend|obj|exr|hdr|mp4)$/i;

export function isUnityLooseName(name: string): boolean {
  return LOOSE.test(name.trim());
}

export function isUnityPackageName(name: string): boolean {
  return /\.unitypackage$/i.test(name.trim());
}

export function isUnityOpenableName(name: string): boolean {
  return /\.(zip|7z|rar|unitypackage)$/i.test(name.trim()) || isUnityLooseName(name);
}

/** 設定の既定 Unity が使えるか。 */
export function unityEditorReady(status: Pick<UnityStatus, "selectedPath" | "selectedMissing"> | null): boolean {
  return Boolean(status && status.selectedPath.trim() && !status.selectedMissing);
}

export type UnityOpenPlan =
  /** Unity パッケージが無い。 */
  | { kind: "none" }
  /** 1 件で、既定の Unity もある。ダイアログを出さずに開く。 */
  | { kind: "direct"; entries: string[] }
  /** 複数のパッケージ、または圧縮ファイル内の素材。選ぶダイアログを出す。 */
  | { kind: "choose" }
  /** 1 件だが既定の Unity が無い。設定への誘導と関連付けで開く案内を出す。 */
  | { kind: "setup"; entries: string[] }
  /** mp3・png などの単体のファイル。入る場所を見せてから渡す。 */
  | { kind: "loose"; entries: string[] };

type PackageListing = Pick<UnityPackageList, "packages" | "truncated">;

/** 表示名は重複し得る。完全な一覧の中で取り出し用のパスが一意なときだけ選べる。 */
export function selectableListing(list: PackageListing): boolean {
  return list.truncated === false && new Set(list.packages.map((item) => item.entry)).size === list.packages.length;
}

export function unityOpenPlan(list: PackageListing & { kind?: UnityPackageList["kind"] }, ready: boolean): UnityOpenPlan {
  if (!selectableListing(list)) return { kind: "none" };
  const count = list.packages.length;
  if (list.kind === "loose" && count === 1) return { kind: "loose", entries: [list.packages[0]!.entry] };
  if (count === 0) return { kind: "none" };
  if (count >= 2 || list.kind === "looseZip") return { kind: "choose" };
  const entries = [list.packages[0]!.entry];
  return ready ? { kind: "direct", entries } : { kind: "setup", entries };
}

/** チェックした項目を、一覧の順に並べる。 */
export function selectedEntries(list: Pick<UnityPackageList, "packages">, checked: ReadonlySet<string>): string[] {
  return list.packages.filter((item) => checked.has(item.entry)).map((item) => item.entry);
}

/** 一覧の中の 1 件だけに絞る（圧縮ファイルの中の 1 件を指したとき）。見つからなければ null。 */
export function onlyEntry<T extends PackageListing>(list: T, entry: string): T | null {
  if (!selectableListing(list)) return null;
  const found = list.packages.filter((item) => item.entry === entry);
  return found.length ? { ...list, packages: found } : null;
}

const SEPARATORS = /[\\/]+/;

function parts(path: string): string[] {
  return path.trim().split(SEPARATORS).filter(Boolean);
}

/** `path` が `root` の中か。Windows の大文字小文字と区切り文字の違いは無視する。 */
export function isInsideRoot(path: string, root: string | null | undefined): boolean {
  if (!root || !root.trim()) return false;
  const inner = parts(path).map((part) => part.toLowerCase());
  const outer = parts(root).map((part) => part.toLowerCase());
  if (outer.length === 0 || inner.length <= outer.length) return false;
  if (path.trim().startsWith("\\\\") !== root.trim().startsWith("\\\\")) return false;
  return outer.every((part, index) => inner[index] === part);
}

/** パスの中の商品 ID らしいフォルダ名（4〜12 桁の数字）。取り出し先のフォルダ名に使う。 */
export function boothIdFromPath(path: string): string | null {
  const folders = parts(path).slice(0, -1);
  for (let index = folders.length - 1; index >= 0; index -= 1) {
    if (/^\d{4,12}$/.test(folders[index]!)) return folders[index]!;
  }
  return null;
}

/** 入る場所のうち、フォルダの部分（`Assets/VRCLibMan/<商品名>/`）。 */
export function destinationFolder(destination: string): string {
  const cut = destination.lastIndexOf("/");
  return cut < 0 ? destination : destination.slice(0, cut + 1);
}

export function launchedMessage(count: number, mode: "unity" | "system"): string {
  return mode === "unity"
    ? `Unity に ${count} 件渡しました。Unity の Import 画面で確認してください`
    : `関連付けで ${count} 件開きました。Unity の Import 画面で確認してください`;
}

export const UNITY_NOT_SET =
  "既定の Unity が設定されていません。設定の「Unity」で選ぶと、その Unity で開きます。今回は OS の関連付けでも開けます。";
export const UNITY_MISSING =
  "設定した Unity が見つかりません。設定の「Unity」で選び直してください。今回は OS の関連付けでも開けます。";

/** 渡す先を選ばせるか。Unity が 2 つ以上開いているときだけ選ぶ。0〜1 つならこれまでどおり渡す。 */
/** Rust の `EDITOR_NOT_RUNNING`（unity_import.rs）。設定した Unity のエディタが 1 つも開いていない。 */
export function isUnityNotRunning(message: string): boolean {
  return message.includes("Unity が起動していません");
}

/** Rust の `OUTSIDE`（unity_import.rs）。ライブラリ・リモートライブラリの外のファイルは検査対象外。 */
export function isOutsideLibraryError(message: string): boolean {
  return message.includes("ライブラリ") && message.includes("中のファイル");
}

/** `prepare_unity_packages` / `cancel_unity_packages` で使う操作ごとの要求 ID。 */
export function createUnityRequestId(): string {
  return crypto.randomUUID();
}

const DISPLAY_CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]/g;

/** ファイル由来の表示文字列から制御文字と双方向制御文字を除き、改行・タブを空白にする。 */
export function sanitizeDisplayText(text: string): string {
  return text.replace(DISPLAY_CONTROL_CHARS, "").replace(/[\r\n\t]+/g, " ");
}

/** Rust の表示名と同様に文字単位で省略する。選択・取り出しには元の文字列を使う。 */
export function displayEntry(text: string): string {
  const safe = sanitizeDisplayText(text);
  if (safe.length <= 400) return safe;
  const chars = Array.from(safe.slice(0, 801));
  return chars.length > 400 ? chars.slice(0, 400).join("") + "…" : safe;
}

function isValidAction(value: unknown): value is UnityPackageAction {
  return value === "proceed" || value === "review" || value === "stop";
}

export const AV_SCAN_LABELS: Record<UnityAvScan, string> = {
  disabled: "オフ",
  unsupported: "この OS は非対応",
  noTargets: "対象なし",
  clean: "問題の報告なし",
  notDetected: "検出なし",
  review: "要確認",
  detected: "脅威を検出",
  blocked: "管理者のポリシーでブロック",
  partial: "一部を検査できませんでした",
  unavailable: "利用できませんでした",
};

function isAvScan(value: unknown): value is UnityAvScan {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(AV_SCAN_LABELS, value);
}

const AV_HINT_SEEN = "vrclibman.unity.windowsAvHintSeen";
const CODE_FINDINGS = new Set([
  "csharp_script", "editor_script", "dll", "native_plugin", "executable", "binary_header", "build_config",
]);
let avHintShown = false;

/** 非対応 OS は unsupported。案内の表示済みフラグだけを保存し、検査の設定は変更しない。 */
export function takeWindowsAvHint(packages: readonly PreparedUnityPackage[]): boolean {
  if (avHintShown || !packages.some((pkg) =>
    pkg.avScan === "disabled" && pkg.findings.some((finding) => CODE_FINDINGS.has(finding.kind))
  )) return false;
  return claimWindowsAvHint();
}

/** 初回セットアップ・既存ユーザーへの案内・初回検査で二重に勧めない。 */
export function claimWindowsAvHint(): boolean {
  if (avHintShown) return false;
  avHintShown = true;
  try {
    if (window.localStorage.getItem(AV_HINT_SEEN) === "1") return false;
    window.localStorage.setItem(AV_HINT_SEEN, "1");
  } catch {
    // WebView の保存領域が使えなくても、起動中は一度に限る。
  }
  return true;
}

function normalizeFinding(raw: unknown): UnityPackageFinding | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  if (
    typeof item.kind !== "string" || !item.kind.trim() ||
    typeof item.label !== "string" || !item.label.trim() ||
    typeof item.count !== "number" ||
    !Number.isSafeInteger(item.count) ||
    item.count <= 0 ||
    !Array.isArray(item.paths) ||
    !item.paths.every((path) => typeof path === "string") ||
    typeof item.review !== "boolean"
  ) {
    return null;
  }
  return {
    kind: item.kind,
    label: item.label,
    count: item.count,
    paths: item.paths,
    review: item.review,
  };
}

/**
 * `prepare_unity_packages` の応答を安全側で検証・正規化する。
 * 欠落や不正な形は null を返して中止させる。未知の action や不正な findings は `stop` に倒し、
 * `review: true` の所見があるのに `proceed` だった場合も `review` に引き上げる。
 */
export function normalizePreparedPackages(raw: unknown): PreparedUnityPackages | null {
  if (!raw || typeof raw !== "object") return null;
  const body = raw as Record<string, unknown>;
  if (typeof body.operationId !== "string" || !body.operationId.trim()) return null;
  if (!Array.isArray(body.packages) || body.packages.length === 0) return null;
  const packages: PreparedUnityPackage[] = [];
  for (const entry of body.packages) {
    if (!entry || typeof entry !== "object") return null;
    const item = entry as Record<string, unknown>;
    if (typeof item.name !== "string" || !item.name.trim()) return null;
    const { size, level, coverage, avScan } = item;
    if (
      typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 ||
      typeof item.reason !== "string" ||
      (level !== "info" && level !== "notice" && level !== "high") ||
      (coverage !== "complete" && coverage !== "partial") ||
      !isAvScan(avScan)
    ) return null;
    let reason = item.reason;
    let action: UnityPackageAction = isValidAction(item.action) ? item.action : "stop";
    if (!isValidAction(item.action) && !reason) {
      reason = "検査結果を判定できなかったため、このパッケージは渡せません";
    }
    let findings: UnityPackageFinding[] = [];
    if (!Array.isArray(item.findings)) {
      action = "stop";
      if (!reason) reason = "検査結果を正しく確認できなかったため、このパッケージは渡せません";
    } else {
      let validFindings = true;
      for (const finding of item.findings) {
        const parsed = normalizeFinding(finding);
        if (!parsed) {
          validFindings = false;
          break;
        }
        findings.push(parsed);
      }
      if (!validFindings) {
        action = "stop";
        findings = [];
        if (!reason) reason = "検査結果を正しく確認できなかったため、このパッケージは渡せません";
      }
    }
    if ((avScan === "detected" || avScan === "blocked") && action !== "stop") return null;
    if (action === "proceed" && (
      level === "high" || coverage === "partial" || findings.some((finding) => finding.review) ||
      avScan === "review" || avScan === "partial" || avScan === "unavailable"
    )) {
      action = "review";
    }
    packages.push({ name: item.name, size, action, level, coverage, avScan, reason, findings });
  }
  if (body.skipReview !== undefined && typeof body.skipReview !== "boolean") return null;
  if (body.skipReview === true && packages.some((pkg, index) =>
    pkg.action !== (body.packages as PreparedUnityPackage[])[index]?.action
  )) return null;
  return { operationId: body.operationId, packages, skipReview: body.skipReview === true };
}

/** 旧版では skipReview がないため、全件通常のときだけ進む。省略時も confirmed は送らない。 */
export function canAutoLaunchPrepared(prepared: PreparedUnityPackages): boolean {
  return (
    prepared.packages.length > 0 &&
    prepared.packages.every((pkg) =>
      pkg.coverage === "complete" &&
      ["disabled", "unsupported", "noTargets", "clean", "notDetected"].includes(pkg.avScan) &&
      (pkg.action === "proceed"
        ? pkg.level === "info" && !pkg.findings.some((f) => f.review)
        : prepared.skipReview === true && pkg.action === "review" && pkg.level === "notice" &&
          pkg.findings.some((f) => f.review))
    )
  );
}

/** 並べ替えるのは表示順だけ。チェック・送信・再開に用いる番号は Rust の応答順を保持する。 */
export function inspectDisplayOrder(packages: readonly PreparedUnityPackage[]): number[] {
  const rank = (pkg: PreparedUnityPackage) => {
    if (pkg.action === "stop") return 0;
    if (pkg.level === "high") return 1;
    if (pkg.action === "review") return 2;
    return pkg.level === "notice" ? 3 : 4;
  };
  return packages.map((_, index) => index).sort((a, b) => rank(packages[a]) - rank(packages[b]) || a - b);
}

/** 高リスクは明示的に選んだものだけを渡す。`stop` は選択できない。 */
export function initialInspectSelection(packages: readonly PreparedUnityPackage[]): Set<number> {
  const selected = new Set<number>();
  for (let index = 0; index < packages.length; index += 1) {
    const { action, level } = packages[index]!;
    if (level !== "high" && (action === "proceed" || action === "review")) selected.add(index);
  }
  return selected;
}

/** 選択済みの 0 始まり番号を昇順で返す。`stop` や範囲外は必ず除く。 */
export function selectedInspectIndices(
  packages: readonly PreparedUnityPackage[],
  selected: ReadonlySet<number>,
): number[] {
  const indices: number[] = [];
  for (let index = 0; index < packages.length; index += 1) {
    const action = packages[index]!.action;
    if ((action === "proceed" || action === "review") && selected.has(index)) {
      indices.push(index);
    }
  }
  return indices;
}

/** 選択中に `review` が 1 件でもあれば、人の確認（`confirmed: true`）が必要。 */
export function selectionNeedsConfirmation(
  packages: readonly PreparedUnityPackage[],
  indices: readonly number[],
): boolean {
  return indices.some((index) => packages[index]?.action === "review");
}

/** 既存の Import 画面を閉じるまで待つ場合は 0 件のまま再開できる。 */
export function validateLaunchResult(raw: unknown, requestedCount: number): UnityLaunchResult | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  if (
    typeof item.launched !== "number" ||
    !Number.isInteger(item.launched) ||
    requestedCount <= 0 ||
    item.launched < 0 ||
    item.launched > requestedCount ||
    item.waiting !== (item.launched < requestedCount)
  ) {
    return null;
  }
  return { launched: item.launched, waiting: item.waiting };
}

/**
 * 渡す先に足りないもの（段階 3）を文にする部品。VPM パッケージは名前を「、」でつなぎ、
 * ライブラリの商品は題を「」で囲む。どちらも無ければ空文字。
 */
export function missingNeedsText(needs: readonly PackageNeed[]): { packages: string; versions: string; products: string } {
  return {
    packages: needs
      .filter((need) => need.kind === "vpm")
      .map((need) => need.name)
      .join("、"),
    versions: needs
      .filter((need) => need.kind === "vpmVersion")
      .map((need) => need.name)
      .join("、"),
    products: needs
      .filter((need) => need.kind === "product")
      .map((need) => `「${need.name}」`)
      .join("、"),
  };
}

export function needsUnityTarget(instances: readonly unknown[]): boolean {
  return instances.length >= 2;
}

/** 渡す先の一覧で、同じプロジェクト名が並ぶときに見分ける補足。 */
export function unityInstanceDetail(instance: Pick<UnityInstance, "scene" | "version">): string {
  return [instance.scene, instance.version && `Unity ${instance.version}`].filter(Boolean).join(" ・ ");
}

/**
 * 複数 Unity 起動時の初期選択候補。商品に対応するプロジェクト（`productUnityProjects`）のうち
 * いま起動中のものに一致するインスタンスを返す。同名で複数版がある場合は版も一致するものを優先する。
 */
export function preferredUnityInstance(
  instances: readonly Pick<UnityInstance, "window" | "project" | "version">[],
  projects: readonly Pick<UnityProject, "name" | "version" | "state">[],
): string | null {
  const usable = projects.filter((project) => project.state === "ok");
  if (usable.length === 0 || instances.length === 0) return null;
  for (const project of usable) {
    const targetName = project.name.trim().toLowerCase();
    if (!targetName) continue;
    const matches = instances.filter((instance) => instance.project.trim().toLowerCase() === targetName);
    if (matches.length === 0) continue;
    if (project.version) {
      const exactVersion = matches.find((instance) => instance.version === project.version);
      if (exactVersion) return exactVersion.window;
    }
    return matches[0]!.window;
  }
  return null;
}
