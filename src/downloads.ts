import type { BoothFileStatus, Settings } from "./types";
import { formatBytes } from "./media";

/**
 * 商品カードの「ダウンロード」を始める前の確認。足りない設定があれば、その案内を返す。
 * 判定の正本は Rust（`download_booth_file` も同じ条件で断る）。ここは、始めてから失敗させて
 * サイドバーに失敗を残す前に、設定へ案内するためだけに見る。
 */
export function downloadBlocker(
  settings: Pick<Settings, "builtinBrowser" | "routeDownloads" | "libraryFolder">,
  options?: { extensionConnected?: boolean },
): string | null {
  if (!settings.builtinBrowser && options?.extensionConnected === false) {
    return "Chrome / Edge の拡張機能と接続されていません。ブラウザを起動した状態で、もう一度押してください";
  }
  if (!settings.libraryFolder.trim()) {
    return "ダウンロードするには、ライブラリのフォルダを選んで「ダウンロードを自動整理」をオンにしてください";
  }
  if (!settings.routeDownloads) {
    return "ダウンロードするには、設定の「ダウンロードを自動整理」をオンにしてください";
  }
  return null;
}

/**
 * 内蔵ブラウザまたは拡張機能で受け取るファイルの一覧（サイドバーの「ダウンロード」）。
 * Rust の `booth-file-download` と、画面から呼んだ結果の両方で更新する。決まりは docs/design/README.md#ダウンロード。
 */
export type DownloadPhase = "starting" | "queued" | "receiving" | "moving" | "done" | "error";

export interface DownloadEntry {
  key: string;
  boothId: string;
  variation: string;
  filename: string;
  /** 商品名。再試行後の 404 更新案内などで引き継ぐ。 */
  title?: string;
  accountId?: string | null;
  generation?: number | null;
  downloadableId?: string | null;
  phase: DownloadPhase;
  message: string;
  received: number | null;
  total: number | null;
  /** 完了時だけ、ライブラリへ移した先。 */
  path: string | null;
  /** 押した順番。大きいほど新しい。 */
  seq: number;
}

export interface DownloadBoard {
  entries: DownloadEntry[];
  seq: number;
}

export interface DownloadTarget {
  boothId: string;
  variation: string;
  filename: string;
  /** 商品名。BOOTH にファイルが無かったときの確認に出す。分からなければ省く。 */
  title?: string;
  /** 受け取りに使う BOOTH アカウント枠・世代・配布 ID。指定があれば Rust 側で照合する。 */
  accountId?: string | null;
  generation?: number | null;
  downloadableId?: string | null;
}

export const EMPTY_DOWNLOADS: DownloadBoard = { entries: [], seq: 0 };

/** 終わった項目を残す上限。古いものから落とす。 */
export const KEPT_FINISHED = 30;

export function downloadKey(target: DownloadTarget): string {
  return [target.boothId.trim(), target.variation, target.filename].join("\u001f");
}

export function isDownloadActive(entry: { phase: DownloadPhase }): boolean {
  return entry.phase !== "done" && entry.phase !== "error";
}

function trim(entries: DownloadEntry[]): DownloadEntry[] {
  let finished = 0;
  return entries.filter((entry) => isDownloadActive(entry) || ++finished <= KEPT_FINISHED);
}

function put(board: DownloadBoard, entry: Omit<DownloadEntry, "seq">, fresh: boolean): DownloadBoard {
  const seq = board.seq + 1;
  const previous = board.entries.find((item) => item.key === entry.key);
  const next: DownloadEntry = { ...entry, seq: fresh || !previous ? seq : previous.seq };
  const rest = board.entries.filter((item) => item.key !== entry.key);
  const entries = [...rest, next].sort((a, b) => b.seq - a.seq);
  return { entries: trim(entries), seq };
}

/** 押した直後。同じファイルの前の結果は置き換えて先頭に出す。 */
export function startDownload(board: DownloadBoard, target: DownloadTarget): DownloadBoard {
  const key = downloadKey(target);
  const previous = board.entries.find((item) => item.key === key);
  return put(
    board,
    {
      key,
      boothId: target.boothId,
      variation: target.variation,
      filename: target.filename,
      title: target.title ?? previous?.title,
      accountId: target.accountId ?? previous?.accountId ?? null,
      generation: target.generation ?? null,
      downloadableId: target.downloadableId ?? previous?.downloadableId ?? null,
      phase: "starting",
      message: "ダウンロード中",
      received: null,
      total: null,
      path: null,
    },
    true,
  );
}

/** Rust からの状態。終わった項目に、遅れて届いた途中の状態は反映しない。 */
export function applyFileStatus(board: DownloadBoard, status: BoothFileStatus): DownloadBoard {
  const key = downloadKey(status);
  const previous = board.entries.find((item) => item.key === key);
  const phase: DownloadPhase = status.phase;
  if (previous && !isDownloadActive(previous) && isDownloadActive({ phase })) return board;
  return put(
    board,
    {
      key,
      boothId: status.boothId,
      variation: status.variation,
      filename: status.filename,
      title: previous?.title,
      accountId: status.accountId ?? previous?.accountId ?? null,
      generation: status.generation ?? previous?.generation ?? null,
      downloadableId: previous?.downloadableId ?? null,
      phase,
      message: status.message,
      received: status.received ?? (phase === "receiving" ? previous?.received ?? null : null),
      total: status.total ?? (phase === "receiving" ? previous?.total ?? null : null),
      path: status.path ?? null,
    },
    false,
  );
}

/** 画面から呼んだ結果。イベントで先に終わっていれば、その内容を残す。 */
export function finishDownload(
  board: DownloadBoard,
  target: DownloadTarget,
  result: { ok: true; path: string | null } | { ok: false; message: string },
): DownloadBoard {
  const key = downloadKey(target);
  const previous = board.entries.find((item) => item.key === key);
  if (previous && !isDownloadActive(previous)) return board;
  return put(
    board,
    {
      key,
      boothId: target.boothId,
      variation: target.variation,
      filename: target.filename,
      title: target.title ?? previous?.title,
      accountId: target.accountId ?? previous?.accountId ?? null,
      generation: target.generation ?? null,
      downloadableId: target.downloadableId ?? previous?.downloadableId ?? null,
      phase: result.ok ? "done" : "error",
      message: result.ok ? "ライブラリに移しました" : result.message,
      received: null,
      total: null,
      path: result.ok ? result.path : null,
    },
    false,
  );
}

/** 完了した項目だけを消す。進行中と失敗した項目は残す。 */
export function clearFinishedDownloads(board: DownloadBoard): DownloadBoard {
  const entries = board.entries.filter((entry) => entry.phase !== "done");
  return entries.length === board.entries.length ? board : { entries, seq: board.seq };
}

/** 失敗した項目だけを消す。進行中と完了した項目は残す。 */
export function clearFailedDownloads(board: DownloadBoard): DownloadBoard {
  const entries = board.entries.filter((entry) => entry.phase !== "error");
  return entries.length === board.entries.length ? board : { entries, seq: board.seq };
}

/** 進行中でない 1 件を一覧から消す。 */
export function removeDownloadEntry(board: DownloadBoard, key: string): DownloadBoard {
  const entries = board.entries.filter((entry) => entry.key !== key || isDownloadActive(entry));
  return entries.length === board.entries.length ? board : { entries, seq: board.seq };
}

/**
 * BOOTH が 404 / 410 を返したときの Rust の文言（`browser.rs` の `FILE_GONE_MESSAGE`）。
 * 作者がファイルを差し替えて、古いダウンロード番号が無くなったときに出る。
 */
export const FILE_GONE_MESSAGE =
  "BOOTH にこのファイルがありません。商品が更新されて、ファイルが差し替えられた可能性があります";

export function isFileGone(message: string): boolean {
  return message.trim() === FILE_GONE_MESSAGE;
}

/** BOOTH に無かったファイル。「このアセットを更新しますか？」で順に尋ねる。 */
export interface VanishedFile extends DownloadTarget {
  /** 失敗した時刻（ms）。これより後にライブラリを読み直していれば、読み直さずに探す。 */
  at: number;
}

/** 消失ファイルの識別子。別アカウント・別世代の同名ファイルが互いを上書きしないよう枠 ID と世代を含める。 */
export function vanishedKey(
  file: Pick<VanishedFile, "boothId" | "variation" | "filename" | "accountId" | "generation">,
): string {
  return [
    file.accountId ?? "",
    file.generation !== undefined && file.generation !== null ? String(file.generation) : "",
    file.boothId.trim(),
    file.variation,
    file.filename,
  ].join("\u001f");
}

/** 同じファイルは 1 件にまとめ、商品名や所有アカウントが後から分かれば埋める。 */
export function addVanished(list: VanishedFile[], file: VanishedFile): VanishedFile[] {
  const key = vanishedKey(file);
  const previous = list.find((item) => vanishedKey(item) === key);
  if (!previous) return [...list, file];
  return list.map((item) =>
    item === previous
      ? {
          ...file,
          title: file.title || previous.title,
          accountId: file.accountId ?? previous.accountId ?? null,
          generation: file.generation ?? previous.generation ?? null,
          downloadableId: file.downloadableId ?? previous.downloadableId ?? null,
        }
      : item,
  );
}

/**
 * 消失したファイル一覧から、今回の 1 回の更新で扱う分だけを選ぶ。
 * `all` が真でも、複数アカウントやセッション世代が混在しているときは先頭と同じ `(accountId, generation)` に限り、
 * 別の枠・世代の分は残して次の確認へ回す（自動連続巡回や世代跨ぎをしない）。
 */
export function pickVanishedBatch(
  list: VanishedFile[],
  all: boolean,
): { chosen: VanishedFile[]; remaining: VanishedFile[]; accountId: string | null; generation: number | null } {
  if (list.length === 0) return { chosen: [], remaining: [], accountId: null, generation: null };
  const headAccount = list[0].accountId ?? null;
  const headGeneration = list[0].generation ?? null;
  if (!all) {
    return {
      chosen: list.slice(0, 1),
      remaining: list.slice(1),
      accountId: headAccount,
      generation: headGeneration,
    };
  }
  const sameBatch = (item: VanishedFile) =>
    (item.accountId ?? null) === headAccount && (item.generation ?? null) === headGeneration;
  const chosen = list.filter(sameBatch);
  const remaining = list.filter((item) => !sameBatch(item));
  return { chosen, remaining, accountId: headAccount, generation: headGeneration };
}

/** ライブラリ読み直し時刻のキャッシュキー。同じアカウント枠でもセッション世代が変われば別キーにする。 */
export function rereadCacheKey(accountId: string | null | undefined, generation: number | null | undefined): string | null {
  const acc = accountId?.trim();
  if (!acc) return null;
  return `${acc}\u001f${generation ?? ""}`;
}

/** ライブラリを読み直す必要があるか。どれかが最後の読み直しより後に失敗していれば読み直す。 */
export function needsLibraryReread(files: VanishedFile[], lastReread: number | null): boolean {
  return lastReread === null || files.some((file) => file.at >= lastReread);
}

/** 更新したあとに、新しいファイルが見つからなかった商品の案内。 */
export function updateResultMessage(requested: VanishedFile[], started: DownloadTarget[]): string {
  const found = new Set(started.map((target) => target.boothId));
  const missing = new Set(requested.filter((file) => !found.has(file.boothId)).map((file) => file.boothId));
  if (started.length === 0) {
    return "ライブラリを再読み込みしましたが、新しいファイルは見つかりませんでした。BOOTH の商品ページで、まだ配布されているか確認してください";
  }
  const head = `新しいファイル ${started.length} 件のダウンロードを始めました`;
  return missing.size > 0 ? `${head}。${missing.size} 件のアセットは新しいファイルが見つかりませんでした` : head;
}

export function activeDownloads(board: DownloadBoard): number {
  return board.entries.filter(isDownloadActive).length;
}

/** バーの幅（0〜100）。大きさが分からない受け取りと準備中は null（不定）。 */
export function downloadPercent(entry: DownloadEntry): number | null {
  if (entry.phase === "done") return 100;
  if (entry.phase !== "receiving" || !entry.total || entry.received === null) return null;
  return Math.min(100, Math.max(0, (entry.received / entry.total) * 100));
}

/** 一覧と行に出す状態の文言。 */
export function downloadDetail(entry: DownloadEntry): string {
  if (entry.phase === "queued") return "順番待ち";
  if (entry.phase === "receiving" && entry.received !== null && entry.received > 0) {
    if (entry.total) {
      const percent = Math.floor(downloadPercent(entry) ?? 0);
      return `${formatBytes(entry.received)} / ${formatBytes(entry.total)}（${percent}%）`;
    }
    return `${formatBytes(entry.received)} 受信`;
  }
  return entry.message;
}

/** サイドバーのボタンの文言。 */
export function downloadsLabel(board: DownloadBoard): string {
  const active = activeDownloads(board);
  if (active > 0) return `ダウンロード中 ${active}件`;
  const failed = board.entries.filter((entry) => entry.phase === "error").length;
  if (failed > 0) return `ダウンロード ${failed}件失敗`;
  return `ダウンロード ${board.entries.length}件完了`;
}

/** サイドバーのボタンの下に出す、受け取り中の合計。大きさが一つでも分からなければ null（不定）。 */
export function overallDownload(board: DownloadBoard): { current: number; total: number } {
  const active = board.entries.filter(isDownloadActive);
  if (active.length === 0 || active.some((entry) => !entry.total)) return { current: 0, total: 0 };
  return {
    current: active.reduce((sum, entry) => sum + (entry.received ?? 0), 0),
    total: active.reduce((sum, entry) => sum + (entry.total ?? 0), 0),
  };
}
