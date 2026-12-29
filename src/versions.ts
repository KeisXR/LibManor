import type { IntegrationStatus } from "./types";

export function isOlderStoreVersion(state: IntegrationStatus): boolean {
  if (state.extensionSource !== "chromeWebStore" || !state.extensionVersion) return false;
  const actual = state.extensionVersion.split(".").map(Number);
  const expected = state.expectedExtensionVersion.split(".").map(Number);
  for (let i = 0; i < Math.max(actual.length, expected.length); i++) {
    const difference = (actual[i] ?? 0) - (expected[i] ?? 0);
    if (difference !== 0) return difference < 0;
  }
  return false;
}

export function extensionLabel(state: IntegrationStatus): string {
  const source = state.extensionSource === "chromeWebStore" ? "Chrome Web Store 版"
    : state.extensionSource === "manual" ? "手動版" : "拡張機能";
  return state.extensionVersion ? `${source} v${state.extensionVersion}` : source;
}

export function extensionVersionMessage(
  expected: string,
  actual: string | null,
  source?: IntegrationStatus["extensionSource"],
): string {
  if (!actual)
    return "バージョン未確認。拡張のポップアップで確認できます。";
  if (expected === actual) return "バージョン一致";
  if (source === "chromeWebStore") return "ストア版は拡張機能に変更があったときに更新されます。ストアの審査や更新のタイミングにより、本体とバージョンが異なる場合があります。ブラウザが更新するため、手動での操作は不要です。";
  if (source === "manual") return "アプリのフォルダから入れた場合は本体の起動時に更新されます。別の ZIP から入れた場合は配布元で更新を確認してください。";
  return "本体と拡張機能の公開時期が異なることがあります。";
}
