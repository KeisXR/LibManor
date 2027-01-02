import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const panel = read("native/LibManor/TrialEditionPanel.cs");

test("the Windows trial keeps the registration check separate from copying and from the startup update scan", () => {
  assert.match(read("native/LibManor/Trial.cs"), /TrialEditionCheck.Child = EditionCheck\(firstRun: true/);
  assert.match(read("native/LibManor/SettingsPage.cs"), /"trial-editions" && IsTrial && client.Host != null[^]*?EditionCheck\(false/);
  assert.match(panel, /if \(firstRun\) return;[^]*?LiveButton\(label, \(\) => Check\(status\)\)/);
  assert.doesNotMatch(panel, /trialStart|trialInspect|trialTransferRestore|Process\.Start|\.Loaded\s*\+=/);
  assert.match(panel, /check.Click \+= \(_, _\) => Check\(\)/);
  assert.match(panel, /firstRun && actual.Action == EditionTarget.Store\)\s*TrialZip.Focus\(FocusState.Programmatic\)/);
  const about = read("native/LibManor/AboutSettings.cs");
  assert.match(about, /"app-update"[^]*?"trial-check-startup"[^]*?"trial-editions"[^]*?"trial-transfer-export"/);
  assert.doesNotMatch(read("native/LibManor/TrialBuildPanel.cs"), /trialEditions|Launcher|ms-windows-store/);
});

test("edition links re-read both versions before opening only the named channel", () => {
  assert.match(panel, /await owner.Send\(new JsonObject \{ \["op"\] = "trialEditions" \}\)[^]*?if \(!Current\(\)\) return;[^]*?if \(firstRun \|\| expected == null\) return;[^]*?if \(expected != actual\)[^]*?return;[^]*?actual.Action switch[^]*?LaunchUriAsync\(new Uri\(target\)\)/);
  const id = read("docs/msstore.md").match(/製品 ID .([A-Z0-9]{12})/)[1];
  assert.ok(panel.includes('EditionTarget.Store => "ms-windows-store://pdp/?ProductId=' + id + '"'));
  assert.match(panel, /EditionTarget.WindowsSettings => "ms-settings:appsfeatures"/);
  assert.match(panel, /EditionTarget.GitHub => "https:\/\/github.com\/KeisXR\/LibManor\/releases"/);
});
