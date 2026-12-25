import type { LibraryWalkReport } from "./types";

export type ImportViewMode = "first" | "repeat";
export type ImportTab = "main" | "manage";

/**
 * インポート画面の表示モード（初回 2 ステップ / 2 回目以降の更新メニュー）を決める。
 * 初回ウィザード中に商品が入っても、本人が完了・スキップするまでは初回画面のまま進める（`stickyFirst`）。
 * 別画面から特定商品の分類編集へ飛んできたときは必ず更新メニュー（`repeat`）を開く。
 */
export function resolveImportViewMode({
  override,
  stickyFirst,
  products,
  focusBoothId,
}: {
  override: ImportViewMode | null;
  stickyFirst: boolean;
  products: number | null;
  focusBoothId?: string;
}): ImportViewMode {
  if (focusBoothId) return "repeat";
  if (override !== null) return override;
  if (stickyFirst) return "first";
  if (products === 0) return "first";
  return "repeat";
}

const MANAGE_TARGET_IDS = new Set([
  "import-manage",
  "import-exclusions",
  "import-reclassify-all",
  "import-json",
  "import-thumbnails",
  "import-other",
  "import-pairing-code",
  "import-extension-help",
]);

const MAIN_TARGET_IDS = new Set([
  "import-booth",
  "import-builtin-browser",
  "import-library-walk",
  "import-asset-updates",
  "import-free-product",
  "import-existing-files",
  "import-register-existing",
  "import-unlinked-files",
]);

/** 要素 id が「取り込み・更新」タブと「管理・詳細」タブのどちらにあるかを返す。動的に移る項目は null。 */
export function importTargetTab(targetId?: string | null): ImportTab | null {
  if (!targetId) return null;
  if (MANAGE_TARGET_IDS.has(targetId)) return "manage";
  if (MAIN_TARGET_IDS.has(targetId)) return "main";
  return null;
}

/** ライブラリ取得（全取得／新着確認）の完了メッセージを組み立てる。 */
export function walkResultSummary(result: LibraryWalkReport): string {
  const counts = `追加 ${result.inserted} 件、更新 ${result.updated} 件`;
  const linked = result.linkedFiles ?? 0;
  const scanNote = linked > 0 ? `、ローカルファイル ${linked} 件を紐づけ` : "";
  const earlyNote = result.incremental && result.stoppedEarly ? "（登録済みまで確認）" : "";
  if (result.notice) return `${counts}${scanNote}。${result.notice}`;
  if (result.cancelled) return `中止しました。${counts}`;
  if (
    result.incremental &&
    result.inserted === 0 &&
    result.updated === 0 &&
    !result.classifying &&
    linked === 0
  ) {
    return `新しい商品はありませんでした${earlyNote}`;
  }
  if (result.classifying) {
    return `${counts}${earlyNote}${scanNote}。続けて未分類の商品を分類しています`;
  }
  return `${counts}${earlyNote}${scanNote}`;
}
