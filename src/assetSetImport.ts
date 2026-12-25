import type { AssetSet } from "./assetSetTypes";
import type {
  AssetSetImportEntry,
  AssetSetImportFile,
  AssetSetImportItem,
  AssetSetImportPlan,
  AssetSetImportPrepareFile,
  AssetSetImportStatus,
  PackageCheck,
  PackageNeed,
} from "./types";

export const ASSET_SET_IMPORT_STATUS_LABEL: Record<AssetSetImportStatus, string> = {
  ready: "送信候補",
  review: "要確認",
  unknown: "判定不能",
  installed: "導入済み",
  missing: "未取得",
};

export const ASSET_SET_IMPORT_STATUS_ORDER: readonly AssetSetImportStatus[] = [
  "ready",
  "review",
  "unknown",
  "installed",
  "missing",
];

function isValidStatus(value: unknown): value is AssetSetImportStatus {
  return (
    value === "installed" ||
    value === "ready" ||
    value === "missing" ||
    value === "unknown" ||
    value === "review"
  );
}

/** 選択状態・DOM の識別子に使う一意なキー。 */
export function assetSetImportEntryKey(itemIndex: number, fileIndex: number, entryIndex: number): string {
  return `${itemIndex}:${fileIndex}:${entryIndex}`;
}

/**
 * `plan_asset_set_import` の応答を安全側で検証・正規化する。
 * 未知の状態は `review`（未選択）へ倒し、同一ファイル内の重複 entry は先勝ちでまとめる。
 */
export function normalizeAssetSetImportPlan(raw: unknown): AssetSetImportPlan | null {
  if (!raw || typeof raw !== "object") return null;
  const body = raw as Record<string, unknown>;
  if (!Array.isArray(body.items)) return null;
  if (body.projectName !== null && body.projectName !== undefined && typeof body.projectName !== "string") {
    return null;
  }
  const items: AssetSetImportItem[] = [];
  for (const rawItem of body.items) {
    if (!rawItem || typeof rawItem !== "object") return null;
    const item = rawItem as Record<string, unknown>;
    if (
      typeof item.boothId !== "string" ||
      !item.boothId.trim() ||
      typeof item.title !== "string" ||
      typeof item.reason !== "string" ||
      !Array.isArray(item.files)
    ) {
      return null;
    }
    const status: AssetSetImportStatus = isValidStatus(item.status) ? item.status : "review";
    const validStatus = isValidStatus(item.status);
    const reason = validStatus
      ? item.reason
      : item.reason || "判定結果を確認できなかったため、内容を確認してから選んでください";
    const files: AssetSetImportFile[] = [];
    for (const rawFile of item.files) {
      if (!rawFile || typeof rawFile !== "object") return null;
      const file = rawFile as Record<string, unknown>;
      if (
        typeof file.path !== "string" ||
        !file.path.trim() ||
        typeof file.name !== "string" ||
        !Array.isArray(file.entries)
      ) {
        return null;
      }
      const seenEntries = new Set<string>();
      const entries: AssetSetImportEntry[] = [];
      for (const rawEntry of file.entries) {
        if (!rawEntry || typeof rawEntry !== "object") return null;
        const entry = rawEntry as Record<string, unknown>;
        if (
          typeof entry.entry !== "string" ||
          typeof entry.name !== "string" ||
          typeof entry.selected !== "boolean"
        ) {
          return null;
        }
        if (seenEntries.has(entry.entry)) continue;
        seenEntries.add(entry.entry);
        entries.push({
          entry: entry.entry,
          name: entry.name || file.name,
          selected: validStatus ? entry.selected : false,
        });
      }
      if (entries.length > 0) {
        files.push({
          path: file.path,
          pathKey: typeof file.pathKey === "string" && file.pathKey ? file.pathKey : file.path,
          name: file.name,
          entries,
        });
      }
    }
    items.push({
      boothId: item.boothId,
      title: item.title,
      status,
      reason,
      files,
    });
  }
  return {
    items,
    projectName: typeof body.projectName === "string" && body.projectName.trim() ? body.projectName : null,
  };
}

/** Rust の推奨（`selected: true`）に一致する選択キー集合を返す。 */
export function recommendedSelection(plan: AssetSetImportPlan): Set<string> {
  const keys = new Set<string>();
  plan.items.forEach((item, itemIndex) => {
    item.files.forEach((file, fileIndex) => {
      file.entries.forEach((entry, entryIndex) => {
        if (entry.selected) keys.add(assetSetImportEntryKey(itemIndex, fileIndex, entryIndex));
      });
    });
  });
  return keys;
}

/** 選択可能な全エントリーのキーを計画順で返す。 */
export function selectableKeys(
  plan: AssetSetImportPlan,
  predicate?: (item: AssetSetImportItem, itemIndex: number) => boolean,
): string[] {
  const keys: string[] = [];
  plan.items.forEach((item, itemIndex) => {
    if (predicate && !predicate(item, itemIndex)) return;
    item.files.forEach((file, fileIndex) => {
      file.entries.forEach((_, entryIndex) => {
        keys.push(assetSetImportEntryKey(itemIndex, fileIndex, entryIndex));
      });
    });
  });
  return keys;
}

export interface AssetSetPlanSummary {
  totalItems: number;
  selectablePackages: number;
  recommendedPackages: number;
  counts: Record<AssetSetImportStatus, number>;
}

export function summarizeAssetSetPlan(plan: AssetSetImportPlan): AssetSetPlanSummary {
  const counts: Record<AssetSetImportStatus, number> = {
    ready: 0,
    review: 0,
    unknown: 0,
    installed: 0,
    missing: 0,
  };
  let selectablePackages = 0;
  let recommendedPackages = 0;
  for (const item of plan.items) {
    counts[item.status] += 1;
    for (const file of item.files) {
      for (const entry of file.entries) {
        selectablePackages += 1;
        if (entry.selected) recommendedPackages += 1;
      }
    }
  }
  return {
    totalItems: plan.items.length,
    selectablePackages,
    recommendedPackages,
    counts,
  };
}

export interface AssetSetImportPackageMeta {
  /** 対応する `setPlan` 内のキー。 */
  key: string;
  boothId: string;
  title: string;
  path: string;
  fileName: string;
  entry: string;
  entryName: string;
}

export interface AssetSetPreparePayload {
  files: AssetSetImportPrepareFile[];
  packageMeta: AssetSetImportPackageMeta[];
  /** 選択キーごとの 1 始まり送信順（重複除外された2件目以降は最初に割り当てられた番号を共有）。 */
  orderByKey: Map<string, number>;
  /** 同一 (path, entry) が複数行で選ばれていた重複件数。送信時は 1 回にまとめる。 */
  duplicateCount: number;
  productCount: number;
  packageCount: number;
}

/**
 * 選択中の項目から `prepare_asset_set_import` の `files` 配列と送信順情報を組み立てる。
 * 順番は `plan.items` -> `item.files` -> `file.entries` の昇順を保ち、同じ `(path, entry)` の重複送信を防ぐ。
 */
export function buildAssetSetPreparePayload(
  plan: AssetSetImportPlan,
  selected: ReadonlySet<string>,
): AssetSetPreparePayload {
  const files: AssetSetImportPrepareFile[] = [];
  const packageMeta: AssetSetImportPackageMeta[] = [];
  const orderByKey = new Map<string, number>();
  const seenPackages = new Map<string, number>();
  const productIds = new Set<string>();
  let duplicateCount = 0;

  plan.items.forEach((item, itemIndex) => {
    item.files.forEach((file, fileIndex) => {
      const pickedEntries: string[] = [];
      file.entries.forEach((entry, entryIndex) => {
        const key = assetSetImportEntryKey(itemIndex, fileIndex, entryIndex);
        if (!selected.has(key)) return;
        const dedupeKey = JSON.stringify([file.pathKey ?? file.path, entry.entry]);
        const existingOrder = seenPackages.get(dedupeKey);
        if (existingOrder !== undefined) {
          duplicateCount += 1;
          orderByKey.set(key, existingOrder);
          return;
        }
        const order = packageMeta.length + 1;
        seenPackages.set(dedupeKey, order);
        orderByKey.set(key, order);
        productIds.add(item.boothId);
        pickedEntries.push(entry.entry);
        packageMeta.push({
          key,
          boothId: item.boothId,
          title: item.title,
          path: file.path,
          fileName: file.name,
          entry: entry.entry,
          entryName: entry.name,
        });
      });
      if (pickedEntries.length > 0) {
        files.push({
          boothId: item.boothId,
          path: file.path,
          entries: pickedEntries,
        });
      }
    });
  });

  return {
    files,
    packageMeta,
    orderByKey,
    duplicateCount,
    productCount: productIds.size,
    packageCount: packageMeta.length,
  };
}

/**
 * セット直下と派生フォルダから、商品ごとの指定ファイル名と重複登録されている商品 ID を抽出する。
 * 集約・推奨判定は Rust が担うが、画面で「指定ファイル」「セット内の重複」を分かりやすく示すために使う。
 */
export function extractSetMetadata(set: AssetSet): {
  recordedFilesByBoothId: Record<string, string[]>;
  duplicateBoothIds: string[];
} {
  const counts = new Map<string, number>();
  const filesByBooth = new Map<string, Set<string>>();
  const visit = (boothId: string, files: readonly string[]) => {
    counts.set(boothId, (counts.get(boothId) ?? 0) + 1);
    if (files.length > 0) {
      let bucket = filesByBooth.get(boothId);
      if (!bucket) {
        bucket = new Set<string>();
        filesByBooth.set(boothId, bucket);
      }
      for (const name of files) {
        const trimmed = name.trim();
        if (trimmed) bucket.add(trimmed);
      }
    }
  };
  for (const entry of set.entries) visit(entry.boothId, entry.files);
  for (const folder of set.folders) {
    for (const entry of folder.entries) visit(entry.boothId, entry.files);
  }
  const recordedFilesByBoothId: Record<string, string[]> = {};
  for (const [boothId, names] of filesByBooth) {
    recordedFilesByBoothId[boothId] = [...names];
  }
  const duplicateBoothIds = [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([boothId]) => boothId);
  return { recordedFilesByBoothId, duplicateBoothIds };
}

/** 複数ファイルや複数パッケージ候補があり、利用者の確認が必要な商品か。 */
export function hasAmbiguousCandidates(item: AssetSetImportItem): boolean {
  if (item.status === "review") return true;
  if (item.files.length > 1) return true;
  const totalEntries = item.files.reduce((sum, file) => sum + file.entries.length, 0);
  return totalEntries > 1;
}

/** 商品内で表示名が重複するエントリーがあるか（書庫内パスを出して区別するため）。 */
export function hasDuplicateEntryNames(item: AssetSetImportItem): boolean {
  const seen = new Set<string>();
  for (const file of item.files) {
    for (const entry of file.entries) {
      const normalized = entry.name.trim().toLowerCase();
      if (seen.has(normalized)) return true;
      seen.add(normalized);
    }
  }
  return false;
}

export interface BundledSetEntry {
  key: string;
  boothId: string;
  title: string;
  path: string;
  fileName: string;
  entry: string;
  entryName: string;
  owner: string;
}

export interface MergedSetPackageCheck {
  projectName: string;
  missing: PackageNeed[];
  bundled: BundledSetEntry[];
  installedTitles: string[];
}

/**
 * 複数ファイルに対する `unity_package_check` の結果を 1 つの依存関係確認画面にまとめる。
 * `missing` は種類・名前で重複を除き、`bundled` は各選択パッケージのキーへ結び付ける。
 */
export function mergeSetPackageChecks(
  results: readonly {
    file: AssetSetImportPrepareFile;
    check: PackageCheck;
  }[],
  packageMeta: readonly AssetSetImportPackageMeta[],
  fallbackProjectName: string | null,
): MergedSetPackageCheck | null {
  if (results.length === 0) return null;
  let projectName = fallbackProjectName ?? "";
  const missingMap = new Map<string, PackageNeed>();
  const bundled: BundledSetEntry[] = [];
  const bundledKeys = new Set<string>();
  const installedTitleSet = new Set<string>();

  for (const { file, check } of results) {
    if (!projectName && check.projectName.trim()) projectName = check.projectName;
    if (check.installed) {
      const meta = packageMeta.find((item) => item.boothId === file.boothId && item.path === file.path);
      if (meta) installedTitleSet.add(meta.title);
    }
    for (const need of check.missing) {
      const needKey = `${need.kind}:${(need.package ?? need.boothId ?? need.name).toLowerCase()}`;
      if (!missingMap.has(needKey)) missingMap.set(needKey, need);
    }
    for (const item of check.bundled) {
      const meta = packageMeta.find(
        (candidate) =>
          candidate.boothId === file.boothId &&
          candidate.path === file.path &&
          candidate.entry === item.entry,
      );
      if (!meta || bundledKeys.has(meta.key)) continue;
      bundledKeys.add(meta.key);
      bundled.push({
        key: meta.key,
        boothId: meta.boothId,
        title: meta.title,
        path: meta.path,
        fileName: meta.fileName,
        entry: meta.entry,
        entryName: meta.entryName,
        owner: item.name,
      });
    }
  }

  const missing = [...missingMap.values()];
  if (missing.length === 0 && bundled.length === 0) return null;
  return {
    projectName: projectName || "選択した Unity",
    missing,
    bundled,
    installedTitles: [...installedTitleSet],
  };
}

/** 受け渡しを途中で止めた・失敗したときの、送信済み／未送信件数が明確なメッセージ。 */
export function stoppedBatchMessage(
  reason: "failed" | "cancelled" | "manual_cancel" | "error",
  sentCount: number,
  totalCount: number,
  detail?: string,
): string {
  const remaining = Math.max(0, totalCount - sentCount);
  if (reason === "manual_cancel") {
    if (sentCount > 0) {
      return `受け渡しを途中で止めました（${totalCount} 件中 ${sentCount} 件を渡し済み、残り ${remaining} 件は未送信です。すでに Unity へ渡した分は自動では戻りません）`;
    }
    return "Unity への受け渡しを中止しました（まだ何も渡していません）";
  }
  if (reason === "failed" || reason === "cancelled") {
    const label = reason === "failed" ? "失敗した" : "キャンセルされた";
    const base = `Unity で Import が${label}ため、残りの受け渡しを停止しました`;
    if (sentCount > 0 && remaining > 0) {
      return `${base}（${totalCount} 件中 ${sentCount} 件目まで渡し、残り ${remaining} 件は未送信です。すでに渡した分は自動では戻りません）`;
    }
    return base;
  }
  const prefix = detail?.trim() || "Unity への受け渡しを続けられませんでした";
  if (sentCount > 0 && remaining > 0) {
    return `${prefix}（${totalCount} 件中 ${sentCount} 件目まで渡し、残り ${remaining} 件は未送信です。やり直す場合は導入済みの項目を確認してください）`;
  }
  return prefix;
}
