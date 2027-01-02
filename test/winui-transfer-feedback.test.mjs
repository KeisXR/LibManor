import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const [write, inspect] = read("TrialTransfer").split("private async Task InspectTransferInSettings()");
const panel = read("TrialComparisonPanel");

test("refresh rereads the explicitly chosen profile without showing stale counts on failure", () => {
  assert.match(panel, /TrialComparison\.CurrentOnly\(await owner\.Send\(TrialComparison\.Request\(null\)\)\)[^]*?dialog\.IsSecondaryButtonEnabled = false;[^]*?TrialCopySource\? selected = null;/);
  assert.match(panel, /if \(reading \|\| !Current\(\)\) return;[^]*?selected = source;[^]*?result\.Child = null;[^]*?owner\.Send\(TrialComparison\.Request\(source\)\)[^]*?if \(!Current\(\)\) return;[^]*?TrialComparison\.Parse\(reply, source\)[^]*?ComparisonTable\(counts.Current, counts.Selected, source.Label\)[^]*?CheckedAt\(\)/);
  assert.match(panel, /dialog\.SecondaryButtonClick \+=[^]*?e\.Cancel = true;[^]*?if \(selected != null\) await ReadCounts\(selected\)/);
  assert.match(panel, /RegistrationSummary.ComparedCount\(current, selected, unit\)[^]*?件数だけで削除を判断しない/);
  assert.doesNotMatch(panel, /RestoreRequest|ExportRequest|trialStart|trialSourceAcknowledge|Clipboard|Preferences/);
});

test("the Store comparison explicitly asks for a ZIP after closing the profile dialog", () => {
  assert.match(panel, /GitHub 版の保存先[^]*?Microsoft Store 版[^]*?if \(route.Kind == Screen.Settings\)[^]*?ZIP と比較…[^]*?inspectZip = true;\s*dialog.Hide\(\);[^]*?await dialog.ShowAsync\(\);[^]*?if \(inspectZip && IsLoaded && client.Host == owner && ready && !InRecovery && route.Kind == Screen.Settings\)\s*await InspectTransferInSettings\(\)/);
  assert.match(inspect, /形式 v1　検査日時[^]*?新規作成前だけ[^]*?暗号化されていません[^]*?改変履歴[^]*?ログイン状態や接続鍵/);
});

test("the export confirmation identifies the running trial and its latest four counts before consent", () => {
  const review = write.split("private async Task ExportTransferInSettings()")[1];
  assert.match(review, /while \(true\)[^]*?PickImportPath\(folder: true\)[^]*?folder = selected;\s*before = null;[^]*?TrialComparison\.CurrentOnly\(await owner\.Send\(TrialComparison\.Request\(null\)\)\)[^]*?if \(!Current\(\)\) return;[^]*?AboutVersion\.Display[^]*?before\?\.Summary[^]*?Prompt\([^]*?TrialTransferReview\.ExportRequest\(folder\)/);
  assert.match(review, /confirm\.SecondaryButtonText = "保存先を選び直す…";\s*var decision = await confirm\.ShowAsync\(\);\s*if \(!Current\(\)\) return;\s*if \(decision == ContentDialogResult\.Secondary\) continue;\s*if \(decision != ContentDialogResult\.Primary\) return;\s*break;\s*\}\s*TrialExportReceipt receipt;/);
  assert.equal(review.match(/ExportRequest\(/g)?.length, 1);
  assert.doesNotMatch(review, /TrialCopySource|TrialComparison\.Parse|RestoreRequest/);
});

test("an export compares typed counts from the verified receipt, never writing a second ZIP", () => {
  assert.match(write, /ParseExport\(await SendSettingsTransfer\(owner, request\)\)[^]*?if \(before != null && before != receipt\.Counts\)[^]*?ComparisonTable\(before, receipt\.Counts, "作成した ZIP"\)[^]*?else[^]*?receipt\.Summary/);
  assert.match(read("TrialTransferReview"), /登録アセット \{Assets:N0\} 件[^]*?所持アバター \{Avatars:N0\} 体[^]*?マイセット \{Sets:N0\} 件[^]*?注文 \{Orders:N0\} 件/);
  assert.match(write, /Path\.Combine\(folder, receipt\.Filename\)[^]*?切り替える前に[^]*?上書きや統合はできません[^]*?改変履歴は別に保管[^]*?再ペアリング[^]*?Unity 連携と MCP/);
});

test("checking another transfer requires another user choice and rechecks both columns", () => {
  assert.match(inspect, /while \(Current\(\)\)[^]*?PickTrialTransferZip\(\)[^]*?InspectRequest\(path\)[^]*?SendSettingsTransfer\(owner, request, \(\) => stopping = true\)[^]*?InspectionDisplay.Label\(path\)[^]*?TrialComparison\.Request\(null\)[^]*?ComparisonTable\([^]*?SecondaryButtonText = "別の ZIP を検査…";[^]*?await dialog\.ShowAsync\(\) != ContentDialogResult\.Secondary\) return;/);
  assert.doesNotMatch(inspect, /RestoreRequest|ExportRequest|trialStart|Preferences|Clipboard|\.Launch/);
});

test("a failed ZIP inspection offers a fresh selection, but stopping leaves the picker closed", () => {
  assert.match(write, /stopping\?\.Invoke\(\);\s*owner\.CancelTransfer\(transferId\)/);
  assert.match(inspect, /catch \(InvalidOperationException error\)\s*\{\s*if \(!Current\(\) \|\| stopping\) return;[^]*?InspectionDisplay\.Label\(path\)[^]*?error\.Message[^]*?if \(!await ConfirmLive\([^]*?"別の ZIP を検査…"\)\) return;\s*continue;\s*\}/);
  assert.equal(inspect.match(/InspectRequest\(/g)?.length, 1);
});
