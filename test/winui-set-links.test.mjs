import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const page = read("src/pages/AssetSetsPage.tsx");
const sync = read("native/LibManor/SetSync.cs");
const plan = read("native/LibManor/SetSyncPlan.cs");
const react = read("src/assetSets.tsx");

test("folder headers support the React context gesture and never edit unsupported or deleted links", () => {
  assert.match(page, /const isLinked = folder.parentId !== null && !folder.parentDeleted;[^]*?as-section-head[^]*?contextMenuProps\(/);
  const folders = read("native/LibManor/SetFolders.cs");
  assert.match(folders, /if \(set.ReadOnly \|\| busy \|\| !workspace.State.Sets.Contains\(set\)\) return;[^]*?if \(!folder.ParentDeleted && folder.ParentId is \{ \} id\)[^]*?CompareSet\(set, folder\), parent is \{ ReadOnly: false \}[^]*?DetachSet\(set, folder\)/);
  assert.match(folders, /if \(set.ReadOnly\)[^]*?return section;[^]*?header.RightTapped[^]*?FolderActions\(toggle, set, folder, compact\);[^]*?header.KeyDown[^]*?!ProductMenuKey\(e\)[^]*?e.Handled = true;\s*if \(!e.KeyStatus.WasKeyDown\) FolderActions\(toggle, set, folder, compact\)/);
  assert.match(read("native/LibManor/Interactions.cs"), /bool ProductMenuKey[^]*?VirtualKey.Application[^]*?VirtualKey.F10 && Down\(VirtualKey.Shift\)/);
});

test("fork comparison identifies the destination and whose changes are being overwritten", () => {
  for (const text of ["このフォルダに追加", "親セットに追加", "このフォルダから外す", "親セットから外す"])
    assert.ok(react.includes(text) && plan.includes(text), text);
  assert.match(sync, /row.Conflict \? "両方で変更あり" :\s*plan.Pull \? "このフォルダだけで変更" : "親セットだけで変更"/);
  assert.match(sync, /row.Conflict \|\| row.Risk && !row.Remove \? changed \+ " ・ 反映先の変更を上書き"[^]*?AutomationProperties.SetName\(check,[^]*?\{description\}　\{note\}/);
  assert.match(plan, /GetProperty\(pull \? "pullRisk" : "pushRisk"\).GetBoolean\(\)/);
});

test("the final confirmation names only selected risks, with the same five-title limit as React", () => {
  assert.match(react, /confirmed.slice\(0, 5\)[^]*?confirmed.length - 5[^]*?選んでいない商品はそのままです。/);
  assert.match(sync, /string ProductTitle[^]*?InspectionDisplay.Label\(name\)[^]*?商品 ID \{row.Id\}[^]*?title = ProductTitle\(row\)/);
  assert.match(plan, /SelectedRisks\(\) => Rows.Where\(row => row.Risk && Includes\(row\)\).ToArray\(\)/);
  assert.match(sync, /destination = plan.Pull \? location : parent[^]*?confirmed = plan.SelectedRisks\(\)[^]*?confirmed.Take\(5\)[^]*?row.Remove \? "削除" : "上書き"[^]*?ProductTitle\(row\)[^]*?ほか \{confirmed.Length - 5\} 件[^]*?選んでいない商品はそのままです。/);
  assert.match(sync, /new ScrollViewer \{ Content = Paragraph\(summary\)[^]*?if \(!await ConfirmLive\("変更を反映しますか？", review, "反映する"\)\) continue;[^]*?Host.Send\(plan.Request\(set.Id, folder.Id\)\)/);
  assert.match(plan, /var chosen = Rows.Where\(Includes\).ToArray\(\);[^]*?comparison.GetProperty\("revision"\)[^]*?confirmRisks[^]*?chosen.Where\(r => r.Risk\).Select\(r => r.Id\)/);
  assert.doesNotMatch(plan.slice(plan.indexOf("internal JsonObject Request(")), /\.Take\(5\)/);
});

test("avatar set previews use the React limit and browse order in each lane", () => {
  const preview = page.match(/const preview = sets\.slice\(0, (\d+)\)/);
  assert.ok(preview);
  const strip = read("native/LibManor/AvatarDetailView.cs").split("AvatarSetStrip(Avatar avatar)")[1];
  assert.match(strip, /SetBrowseIndex\.BrowseOrder\(state\.Sets\.Where[\s\S]*?s\.AvatarIds\.Length == 0 \|\| s\.AvatarIds\.Contains\(avatar\.Id\)/);
  assert.ok(strip.includes("lane.Take(" + preview[1] + ")"));
  assert.doesNotMatch(strip, /new SetBrowseIndex/);
});

test("pinned sidebar links follow the same stable set order without indexing products", () => {
  const nav = read("native/LibManor/Navigation.cs");
  assert.match(nav, /foreach \(var set in SetBrowseIndex\.BrowseOrder\(state\.Sets\.Where\(s => s\.Pinned\)\)\)/);
  assert.doesNotMatch(nav, /new SetBrowseIndex/);
});

test("the fork picker shares browse search and covers, excluding itself and grouping generic sets first", () => {
  const pick = read("native/LibManor/SetSync.cs").split("private void DetachSet")[0];
  assert.match(pick, /new SetBrowseIndex\(state\)[\s\S]*?void Filter\(\)/);
  assert.match(pick, /index\.Filter\(search\.Text\)\.Where\(s => s\.Id != set\.Id\)\s*\.OrderByDescending\(s => s\.AvatarIds\.Length == 0\)/);
  assert.match(pick, /Cover\(parent, index\.Products\(parent\)/);
  assert.match(pick, /Where\(f => !f\.ParentDeleted\)[\s\S]*?linked\.Contains\(parent\.Id\) \? "追加済み"/);
});
