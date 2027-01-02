import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const settings = read("native/LibManor/ProjectHistorySettings.cs");
const trial = read("native/LibManor/ProjectHistoryTrial.cs");
const react = read("src/components/HistoryRegistryError.tsx");

test("registry repair stays disabled for a healthy, unsupported, disabled or non-repairable trial", () => {
  for (const caption of ["[履歴修復]", "履歴の管理情報を修復…", "再確認", "結果が不明な導入は再実行しません。"])
    assert.ok(react.includes(caption) && settings.includes(caption), caption);
  assert.match(react, /message.startsWith\(REPAIR_PREFIX\)/);
  assert.match(settings, /committed = info.Flag\("enabled"\)[\s\S]*?if \(!info.Flag\("supported"\)\)[\s\S]*?return;[\s\S]*?info.Text\("registryError"\)/);
  assert.match(settings, /IsTrial && registryError.StartsWith\(RepairPrefix, StringComparison.Ordinal\)[\s\S]*?if \(committed\)[\s\S]*?Operation\("履歴の管理情報を修復…", \(\) => Repair\(ticket\)\)/);
  const repair = settings.slice(settings.indexOf("async Task Repair("), settings.indexOf("async Task Read()"));
  assert.match(repair, /Current\(\) && ticket == revision && committed/);
  assert.match(repair, /!Ready\(\) \|\| !await ConfirmLive[\s\S]*?\|\| !Ready\(\)\) return;[\s\S]*?await Host.Send/);
  assert.match(repair, /\["action"\] = "repairRegistry", \["confirmed"\] = true[\s\S]*?result.Text\("message"\)[\s\S]*?finally \{ await Read\(\); \}/);
  assert.doesNotMatch(repair, /\["(?:id|storePath|trackingId|projectPath)"\]|"relink"|"start"|"capture"/);
});

test("trial registry exceptions and ledger warnings lead to the same settings and rescue choices", () => {
  assert.match(trial, /info.Text\("registryError"\)[\s\S]*?ShowRegistryError\(registryError\)/);
  assert.match(trial, /error.Message.StartsWith\(RepairPrefix, StringComparison.Ordinal\)[\s\S]*?ShowRegistryError\(error.Message\)/);
  assert.match(trial, /private void ShowRegistryError[\s\S]*?Screen.Settings, "unity-history"[\s\S]*?page.OpenRecovery/);
});

test("only an explicitly confirmed repaired binding can rejoin the current project", () => {
  assert.match(trial, /if \(!enabled\)[\s\S]*?return;[\s\S]*?IsTrial && state == "needs_relink" && info.Text\("registryError"\) == ""/);
  assert.match(trial, /info.Text\("relinkKey"\) is \{ Length: > 0 \} key &&[\s\S]*?info.Text\("storePath"\) is \{ Length: > 0 \} path[\s\S]*?Relink\(key, path\)/);
  const relink = trial.slice(trial.indexOf("private async Task Relink"), trial.indexOf("private static string Lines"));
  assert.match(relink, /!await page.ConfirmLive[\s\S]*?project.ProjectFolder[\s\S]*?HistoryPath\(store\)[\s\S]*?手動記録[\s\S]*?\|\| !Active\) return;/);
  assert.match(relink, /await Send\("relink", new JsonObject \{ \["expectedLocation"\] = key, \["confirmed"\] = true \}\)/);
  assert.doesNotMatch(relink, /\["(?:storePath|trackingId|projectPath)"\]|"automatic"|"capture"|"start"/);
});
