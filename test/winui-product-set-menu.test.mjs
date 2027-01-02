// Actual ranking and creation-order ties are exercised in WorkspaceTests.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const react = read("src/components/ProductContextMenu.tsx");
const menu = read("native/LibManor/ProductSetMenu.cs");
const workspace = read("native/LibManor/Workspace.cs");

test("The menu uses the same six ranked destinations as 2.x without changing tray limits", () => {
  assert.match(react, /selectDropTrayDestinations\(\{[\s\S]*?limit: 6/);
  assert.match(menu, /route\.Kind == Screen\.Avatar \? route\.Key : null/);
  assert.match(menu, /Workspace\.DropTargets\(state\.Sets, editing\?\.Id, avatarId, compatible, limit: 6\)/);
  assert.match(workspace, /limit \?\? [^\r\n]+width < 460 \? 2 : width < 680 \? 3 : 4/);
  assert.match(workspace, /Where\(s => !s\.ReadOnly\)\.OrderByDescending\(Priority\)[\s\S]*?ThenByDescending\(s => s\.Created\)\.ThenBy\(s => s\.Name, SetNames\)[\s\S]*?ThenBy\(s => s\.Id, StringComparer\.Ordinal\)/);
  assert.match(read("native/core/src/lib.rs"), /created: s\.created/);
  assert.match(read("native/LibManor/LibraryClient.cs"), /class AssetSet\b[\s\S]*?public long Created/);
});

test("Editing uses its own folder, with a toggle and a checked submenu item before the chooser", () => {
  for (const label of ["マイセットに追加", "ほかのセットから選ぶ…", "新規セットを作成して追加…"]) {
    assert.ok(react.includes(label) && menu.includes(label));
  }
  assert.match(menu, /!s\.ReadOnly && s\.Id == editingSetId[\s\S]*?s\.Folders\.Any\(f => f\.Id == editingFolderId\)/);
  assert.match(menu, /isEditing \? set\.Folders\.FirstOrDefault\(f => f\.Id == editFolder\) : null/);
  assert.match(menu, /if \(isEditing\) ActionItem\(menu, action,[\s\S]*?new ToggleMenuFlyoutItem[\s\S]*?IsChecked = all[\s\S]*?new MenuFlyoutSeparator\(\)[\s\S]*?await AddItems\(products\)[\s\S]*?menu\.Items\.Add\(group\)/);
  assert.doesNotMatch(menu, /BeginEditing\(|EndEditing\(|client\.(Add|Remove)Async\(/);
});

test("Only a fully included selection toggles off and unrelated products or sections stay untouched", () => {
  assert.match(menu, /selected\.Any\(a => a\.Id == item\.Id\) \? selected\.DistinctBy\(a => a\.Id\)\.ToArray\(\) : \[item\]/);
  assert.match(menu, /set\.IdsIn\(folderId\)[\s\S]*?included == products\.Length[\s\S]*?if \(all\) await RemoveSetEntries\(set, ids, folderId, quick: true\);\s*else await AddProductsToSet\(set, folderId, products\)/);
  assert.match(menu, /ReferenceEquals\(state, workspace\.State\)/);
  assert.match(menu, /route\.Kind != Screen\.Set \|\| workspace\.CurrentSet is not \{ ReadOnly: false \} current[\s\S]*?selectedSetSection[\s\S]*?!ids\.All\(currentIds\.Contains\)[\s\S]*?RemoveProducts\(current, products, section\)/);
  assert.match(read("native/LibManor/SetDrag.cs"), /Where\(id => included\.Add\(id\)\)[\s\S]*?SetChangeNotice\(/);
});
