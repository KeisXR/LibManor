import { formatBytes } from "./media";
import type { CopyResult } from "./types";
import { confirmAction } from "./confirm";

/** 「リモートへコピー」（push）と「ローカルへコピー」（pull）。 */
export type CopyDirection = "push" | "pull";

function size(value: number | null): string {
  return value == null ? "サイズ不明" : formatBytes(value);
}

/** 同じ名前の別のファイルがあったときに、上書きしてよいかを尋ねる文。 */
export function conflictQuestion(direction: CopyDirection, filename: string, result: CopyResult): string {
  return direction === "push"
    ? `リモートに「${filename}」という別のファイルがあります（リモート ${size(result.existingSize)}、ローカル ${size(result.sourceSize)}）。\nリモートのファイルをローカルのファイルで置き換えますか？置き換えたファイルは元に戻せません。`
    : `ローカルのフォルダに「${filename}」という別のファイルがあります（ローカル ${size(result.existingSize)}、リモート ${size(result.sourceSize)}）。\nローカルのファイルをリモートのファイルで置き換えますか？置き換えたファイルは元に戻せません。`;
}

export function copyDoneMessage(direction: CopyDirection, filename: string, result: CopyResult): string {
  if (result.status === "already") {
    return direction === "push" ? `${filename} はリモートに同じファイルがあります` : `${filename} はローカルのフォルダに同じファイルがあります`;
  }
  if (result.status === "conflict") return `${filename} はコピーしませんでした。同じ名前の別のファイルを残しています`;
  return direction === "push" ? `${filename} をリモートへコピーしました` : `${filename} をローカルのフォルダへコピーしました`;
}

/**
 * まず上書きなしでコピーし、同じ名前の別のファイルがあれば尋ねてから上書きする。
 * 上書きは利用者が確認した 1 件だけ。戻り値は通知に出す文。
 */
export async function copyWithConfirm(
  direction: CopyDirection,
  filename: string,
  run: (overwrite: boolean) => Promise<CopyResult>,
  confirm: (message: string) => boolean | Promise<boolean> = confirmAction,
): Promise<string> {
  const first = await run(false);
  if (first.status !== "conflict" || !await confirm(conflictQuestion(direction, filename, first))) {
    return copyDoneMessage(direction, filename, first);
  }
  return copyDoneMessage(direction, filename, await run(true));
}

