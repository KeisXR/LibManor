import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const tray = read("native/LibManor/WindowsTray.cs");
const presence = read("native/LibManor/WindowsPresence.cs");
const rules = read("native/LibManor/PresenceRules.cs");
const update = tray.slice(tray.indexOf("internal void SetSyncSummary("), tray.indexOf("internal bool Ensure()"));

test("the sync hint keeps the trial title, 2.x wording and the native tooltip buffer limit", () => {
  const original = read("src-tauri/src/project_sync/background.rs");
  assert.ok(original.includes("{product}（プロジェクト同期：{label}）"));
  assert.match(tray, /TrialTitle = "LibManor  ·  " \+ DesktopHost\.TrialTitle/);
  assert.match(tray, /SizeConst = 128\)\] public string Tooltip;/);
  assert.match(rules, /SyncTooltip\(string title, string\? label\)[^]*?limit = 127;[^]*?"（プロジェクト同期："[^]*?IsNullOrWhiteSpace\(label\)[^]*?ShellText\(label\.Trim\(\), room\) \+ "）"/);
  assert.match(rules, /char\.IsHighSurrogate\(value\[end - 1\]\)/);
});

test("an update remembers the newest hint while background mode is off without adding an icon", () => {
  const forward = presence.slice(presence.indexOf("internal void SetSyncSummary("), presence.indexOf("internal bool HideOnClose()"));
  assert.match(forward, /if \(!disposed\) tray\.SetSyncSummary\(label\);/);
  assert.doesNotMatch(forward, /tray\.Ensure\(|SetBackground\(|if \(!Background/);
  assert.match(update, /if \(disposed\) return;\s*tooltip = PresenceRules\.SyncTooltip\(TrialTitle, label\);\s*if \(!requested \|\| !added \|\| tooltip == appliedTooltip\) return;/);
  assert.doesNotMatch(update, /Ensure\(|Remove\(|Shell_NotifyIconW\(Add|notification\s*=|clickSequence/);
});

test("only successful shell updates are deduplicated and progress never replaces a pending balloon action", () => {
  assert.match(update, /Data\(Tip \| ShowTip\);\s*if \(Shell_NotifyIconW\(Modify, ref data\)\) appliedTooltip = data\.Tooltip;/);
  assert.match(update, /else if \(retry && !retryPending\) _ = RetryTooltip\(\);/);
  assert.match(update, /await Task\.Delay\(500\);\s*retryPending = false;\s*if \(!disposed && requested && added && tooltip != appliedTooltip\)\s*ApplyTooltip\(retry: false\);/);
  assert.match(tray, /Data\(Info\);[^]*?ShellText\(title, 63\)[^]*?ShellText\(text, 255\)[^]*?if \(Shell_NotifyIconW\(Modify, ref data\)\) notification = open;/);
  assert.match(tray, /case BalloonClick:\s*var open = notification;\s*notification = null;\s*Post\(\(\) => \{ restore\(\); open\?\.Invoke\(\); \}\);/);
});

test("background re-enable and taskbar recovery reuse the latest tooltip through the normal icon lifecycle", () => {
  const remove = tray.split("internal void Remove()")[1].split("\n    }")[0];
  assert.match(remove, /requested = false;[^]*?appliedTooltip = null;[^]*?Shell_NotifyIconW\(Delete/);
  assert.doesNotMatch(remove, /\btooltip\s*=/);
  assert.match(tray, /Tooltip = tooltip,[^]*?Data\(Message \| Icon \| Tip \| ShowTip\);[^]*?Shell_NotifyIconW\(Add, ref data\)[^]*?Shell_NotifyIconW\(SetVersion, ref data\)[^]*?appliedTooltip = data\.Tooltip;/);
  assert.match(tray, /message == restarted && restarted != 0 && requested[^]*?added = false;\s*appliedTooltip = null;[^]*?if \(requested && !Ensure\(\)\) restore\(\)/);
});

test("only the isolated sample may briefly check the shell while background mode is off", () => {
  for (const code of [presence, tray]) {
    assert.match(code, /#if LIBMANOR_TRIAL_SMOKE\s*internal bool CheckTrialTray/);
  }
  assert.match(presence, /!Quitting && !Background && tray.CheckTrialTray/);
  assert.match(tray, /if \(disposed \|\| added \|\| requested\) return false;[^]*?finally\s*\{\s*Remove\(\);\s*tooltip = saved;/);
});
