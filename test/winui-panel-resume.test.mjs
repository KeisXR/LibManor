import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const prefs = read("Preferences");
const tabs = read("PanelTabs");
const routes = read("Routes");

test("restore panel visibility independently of tab count and auto-preview", () => {
  assert.match(prefs, /public bool PanelOpen \{ get; set; \}\r?\n/);
  assert.match(tabs, /details = prefs.PanelOpen;\s*tabs.Clear\(\);/);
  assert.match(tabs, /else \{ details = true; Fit\(\); DrawPanel\(\); SchedulePreferences\(\); \}/);
  assert.match(tabs, /bool save = !details \|\| panel != tab \|\| !tabs.Contains\(tab\)/);
  assert.match(tabs, /maximized = details = false;\s*SchedulePreferences\(\);/);
  assert.match(routes, /if \(previous.Details != details \|\| previous.Tab != panel\) SchedulePreferences\(\);/);
});

test("temporary preview during set edits never replaces the normal layout", () => {
  assert.match(prefs, /prefs.PanelOpen = editing \? beforeEdit.Open : details;/);
  assert.match(prefs, /!editing \|\| !beforeEdit.AddedPreview \|\| t != Panel.Preview/);
  assert.match(prefs, /editing && beforeEdit.Tab is \{ \} prior && tabs.Contains\(prior\) \? prior : panel/);
  assert.match(tabs, /private void EndEditing\(\)[\s\S]*?RestorePanelAfterEdit\(\);/);
  assert.match(read("SetIndicator"), /if \(editingSetId != null\) RestorePanelAfterEdit\(\);/);
});

test("world management and card selection survive a link before settings flush", () => {
  assert.match(prefs, /regularWorldManagement = prefs.WorldManagement \|\| \(prefs.LastWorld && prefs.Selection is \{ Length: > 1 \}\);\s*linkedWorldManagement = false;[\s\S]*?workspace.RestoreSelection/);
  const update = read("MainPage.xaml").split("private void UpdateSelection(")[1];
  assert.match(update.split("if (WorldCards)")[0], /IsTrial && IsExplorer && !ProductLink[\s\S]*?prefs.WorldManagement != regularWorldManagement[\s\S]*?prefs.WorldManagement = regularWorldManagement;[\s\S]*?prefs.Selection = [^\n]+;\s*SchedulePreferences\(\)/);
  assert.match(routes, /if \(normal\?\.ManageWorlds != regularWorldManagement\) normal = null;[\s\S]*?normal\?\.Scope \?\? AssetScope.All/);
});
