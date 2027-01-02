// View contracts. native/tests/inspection-settings.mjs covers the trial host.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const setup = read("native/LibManor/SetupSecurity.cs");
const settings = read("native/LibManor/SecuritySettings.cs");
const react = read("src/pages/SetupWizard.tsx");
const form = setup.slice(0, setup.indexOf("private async Task<bool> CommitSetup"));
const commit = setup.slice(form.length);

test("setup stages the shared confirmation selector and shows AMSI privacy before Next", () => {
  assert.match(react, /<ImportConfirmation[\s\S]*security.windowsAvScanSupported &&[\s\S]*AV_SCAN_PRIVACY/);
  assert.match(form, /new SecuritySettings\(this, Host, staged: true\)/);
  assert.match(settings, /if \(staged\) return;[\s\S]*levelPanel.Loaded[\s\S]*scan.Toggled/);
  assert.match(settings, /requested = index;\s*RenderLevel\(\);\s*if \(staged \|\| saving\) return;/);
  assert.match(form, /initial = await Send\(\)[\s\S]*"security-confirmation"[\s\S]*Row\(confirmation, out _\)/);
  assert.match(form, /if \(initial.Supported\)[\s\S]*Windows の追加検査（AMSI）[\s\S]*InspectorNote\(Privacy \+ Contents\)[\s\S]*InspectorNote\(Terms\)/);
  assert.ok(react.includes("「次へ」で保存します。") && form.includes("「次へ」で保存します。"));
  assert.match(form, /Show\(initial\);\s*return CommitSetup;/);
  assert.doesNotMatch(form, /Send\(new|ConfirmLive|Save\(/);
});

test("Next reconciles host state and awaits each changed field independently", () => {
  assert.match(commit, /!Active \|\| saving \|\| saved == null[\s\S]*var current = await Send\(\);\s*if \(!Active\) return false;/);
  assert.match(commit, /if \(current != saved\)\s*\{\s*Show\(current\);\s*throw new InvalidOperationException/);
  assert.match(commit, /level != current.Level[\s\S]*await Send\(new JsonObject \{ \["importConfirmation"\] = Levels\[level\].Value \}\);\s*if \(!Active\) return false;/);
  assert.match(commit, /current with \{ Level = level \}[\s\S]*saved = current = next;[\s\S]*current.Supported && scanOn != current.Scan/);
  assert.match(commit, /await Send\(new JsonObject \{ \["windowsAvScan"\] = scanOn \}\);\s*if \(!Active\) return false;[\s\S]*current with \{ Scan = scanOn \}/);
  assert.equal((commit.match(/Send\(new JsonObject/g) ?? []).length, 2);
  assert.doesNotMatch(commit, /\bcatch\b|Task.WhenAll|ConfirmLive/);
});
