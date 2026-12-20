/**
 * クリップボードへテキストを書き込む。Clipboard API が使えない・拒否されたときは日本語の例外を投げる。
 */
export async function copyToClipboard(text: string): Promise<void> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
    throw new Error("クリップボードにコピーできませんでした");
  }
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    throw new Error("クリップボードにコピーできませんでした");
  }
}

/**
 * テキストをコピーして通知またはエラーを出す補助関数。
 */
export function copyWithFeedback(
  text: string,
  message: string,
  notify: (message: string) => void,
  fail: (message: string) => void,
): void {
  void copyToClipboard(text).then(
    () => notify(message),
    (err: unknown) => fail(err instanceof Error ? err.message : "クリップボードにコピーできませんでした"),
  );
}
