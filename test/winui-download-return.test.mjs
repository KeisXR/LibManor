import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const cs = name => read("native/LibManor/" + name + ".cs");
const navigation = cs("Navigation");
const journal = cs("SidebarDownloads");
const recovery = cs("DownloadRecovery");
const files = cs("LiveFiles");

test("selecting the parent during navigation cannot invoke an extra route over the targeted page", () => {
  assert.match(navigation, /void RailInvoked\([^]*?if \(selectingRailParent\) return;\s*if \(ready && e.InvokedItemContainer is NavigationViewItem \{ Tag: Action action \}\) action\(\);/);
  assert.match(navigation, /if \(!ReferenceEquals\(Rail.SelectedItem, current\)\)\s*\{\s*selectingRailParent = true;\s*try \{ Rail.SelectedItem = current; \}\s*finally \{ selectingRailParent = false; \}/);
});

test("receiver settings in the download popup can reopen the pairing section after switching import tabs", () => {
  assert.match(read("src/anchorScroll.ts"), /if \(!here\) window.location.hash = hash;\s*scrollToAnchor\(section/);
  assert.match(journal, /FileLink\("受信設定を開く"[^]*?if \(!CurrentFlyout\(\)\) return;\s*flyout.Hide\(\);\s*ShowConnectionSettings\(\);/);
  assert.match(navigation, /void OpenConnection\([^)]+\) => ShowConnectionSettings\(\);[^]*?void ShowConnectionSettings\(\)[^]*?context.OpenPairing = true;[^]*?RefreshBooth\(\);[^]*?Navigate\(new\(Screen.Import, "import-pairing-code"\)\)/);
});

test("a rechecked file and the library walk retain the journal row when reopening the same anchor", () => {
  assert.match(files, /if \(journalRow != null\) \{ OpenDownloadSetup\(journalRow, next\); return; \}/);
  assert.match(recovery, /choice == 1\) OpenDownloadSetup\(entry.Target, new\(Screen.Import, "import-library-walk"\)\)/);
  assert.match(recovery, /void OpenDownloadSetup\([^]*?importView\?\.Go\(destination.Key\);[^]*?Navigate\(destination, destination == route \? Reopen : null, journalRow: target\)/);
  assert.doesNotMatch(files + recovery, /Navigate\((?:next|new\(Screen.Import[^)]*\)), journalRow:/);
});

test("unverified placement messages reopen that exact history row without repeating the transfer", () => {
  const completion = files.split("private async Task DownloadCompletedNotice(")[1].split("private void SavedDownloadNotice(")[0];
  const saved = recovery.split("private void AlreadySaved(")[1].split("private async Task RecoverDownload(")[0];
  assert.match(completion, /catch \(InvalidOperationException\)\s*\{\s*if \(owner == client && downloads.Contains\(entry\) && entry.Succeeded == true\)/);
  assert.equal(completion.match(/"ダウンロード履歴を見る", ReturnToDownload\(entry.Target\)/g)?.length, 2);
  assert.match(saved, /"ダウンロード履歴を見る", ReturnToDownload\(entry.Target\)/);
  assert.doesNotMatch(completion + saved, /ShowDownloads|BeginDownload|DownloadSelectedFile|\.Send\(/);
});
