import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const app = read("native/LibManor/App.xaml.cs");
const notice = read("native/LibManor/ProjectSyncCloseNotice.cs");
const react = read("src/projectSyncBackground.ts") + read("src/components/projectSync/ProjectSyncCloseNotice.tsx");

test("tray hiding and exit guards take priority, and another close can proceed while the notice is open", () => {
  assert.match(app, /if \(finished \|\| !DesktopHost.IsTrial\) return;[\s\S]*HideOnClose\(\)[\s\S]*await page.HoldFirstProjectSyncClose\(\(\) => window.Close\(\)\)[\s\S]*closing = true;[\s\S]*await page.PrepareClose\(\)/);
  assert.match(notice, /ready && !busy && !recoveryBusy && !InRecovery && XamlRoot != null,\s*ProjectSyncRunning, Presence\?\.Quitting == true,/);
  assert.match(notice, /pending\.Hide\(\);\s*return false;/);
  assert.doesNotMatch(notice, /Host\.|Request\(|LoadPreferences|SetBackground\(/);
});

test("remember the first hold before awaiting the dialog, even if the profile cannot be saved", () => {
  assert.match(read("native/LibManor/Preferences.cs"), /public bool ProjectSyncCloseTold \{ get; set; \}/);
  assert.match(notice, /projectSyncCloseTold \|\| prefs\.ProjectSyncCloseTold[\s\S]*projectSyncCloseTold = prefs\.ProjectSyncCloseTold = true;\s*SavePreferences\(\);[\s\S]*await dialog.ShowAsync\(\)/);
});

test("React close notice offers settings without enabling anything and only closes on an explicit choice", () => {
  for (const label of ["ウィンドウを閉じると、プロジェクト同期も止まります", "この案内は 1 回だけ表示します。",
    "このまま閉じる", "設定を開く", "project-sync-close-notice"])
    assert.ok(react.includes(label) && notice.includes(label), label);
  assert.match(notice, /dialog.SecondaryButtonText = "このまま閉じる";/);
  assert.match(notice, /result == ContentDialogResult.Secondary\) DispatcherQueue.TryEnqueue\(\(\) => closeAgain\(\)\);/);
  assert.match(notice, /result == ContentDialogResult.Primary\)[\s\S]*Navigate\(new\(Screen.Settings, "startup"\)\)/);
});
