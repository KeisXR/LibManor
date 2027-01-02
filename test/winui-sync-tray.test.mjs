import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const native = file => read("native/LibManor/" + file + ".cs");

test("a tray sample cannot complete a command or keep an unresponsive child alive", () => {
  const host = native("DesktopHost");
  const branch = host.split('if (root.TryGetProperty("syncTray", out var summary))')[1].split('if (root.TryGetProperty("syncProgress"')[0];
  assert.match(branch, /lock \(sync\)[^]*process != child \|\| disposed[^]*syncNotices.ReceiveTray\(summary\);[^]*PublishSyncTray\(\);[^]*continue;/);
  assert.doesNotMatch(branch, /activity|pending|Progress\?\.Invoke/);
  assert.match(host, /finally\s*\{\s*lock \(sync\)[^]*pending = null;[^]*syncNotices.EndProgress\(\);\s*PublishSyncTray/);
  assert.match(host, /EndSyncNotices\(\)\s*\{[^]*syncNotices.Reset\(\);\s*PublishSyncTray\(\)/);
});

test("deferred shell work re-reads only the current child and clears a replaced library", () => {
  const update = native("LiveLibrary").split("host.SyncTrayChanged +=")[1].split("host.SyncNoticeChanged")[0];
  assert.match(update, /Interlocked.Exchange\(ref trayQueued, 1\)[^]*queue.TryEnqueue[^]*client.Host == host\) Presence\?\.SetSyncSummary\(host.SyncTrayLabel\)/);
  assert.doesNotMatch(update, /Send\(|Request\(|Notify\(|SetBackground|SyncWork\(/);
  assert.match(native("ImportPage"), /client = next;[^]*Presence\?\.SetSyncSummary\(next.Host\?\.SyncTrayLabel\)/);
});

test("the running sync dialog links to startup settings without starting another operation", () => {
  const view = native("ProjectSyncStatus");
  const react = read("src/components/projectSync/ProjectSyncWorkspace.tsx");
  for (const label of ["起動と常駐の設定を開く", "project-sync-close-note"]) {
    assert.ok(view.includes(label) && react.includes(label));
  }
  assert.match(view, /if \(active\)[^]*Presence is \{ Background: false \}[^]*SyncCloseNote\([^]*choice = "startup"; dialog.Hide\(\)/);
  assert.match(view, /await ShowSyncMonitor[^]*if \(choice == "startup"\)\s*\{\s*OpenSyncStartupSettings\(\);\s*return true;[^]*ConfirmProjectSync\(choice/);
  assert.match(view, /OpenSyncStartupSettings\(\)[^]*Navigate\(new\(Screen.Settings, "startup"\)\)/);
  assert.doesNotMatch(view, /SetBackground\(|ApplyStartup\(/);
});
