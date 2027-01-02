import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../native/LibManor/" + file, import.meta.url), "utf8");
const panel = read("PanelSets.cs");
const menus = read("Menus.cs");
const tabs = read("PanelTabs.cs");
const begin = tabs.slice(tabs.indexOf("private void BeginEditing("), tabs.indexOf("private void PinEditor("));

test("The shared set menu copies the clicked name even for empty or read-only sets", () => {
  const react = read("../../src/pages/AssetSetsPage.tsx");
  assert.match(react, /label: "セット名をコピー",[\s\S]*?copyToClipboard\(set\.name\)/);
  const copy = 'ActionItem(menu, "セット名をコピー", () => CopyLibraryText("セット名", set.Name));';
  assert.ok(read("SearchDestinations.cs").includes(copy));
  const parts = menus.split(copy);
  assert.equal(parts.length, 2);
  assert.match(parts[0], /OpenSetUnity\(set\)\);\s*$/);
  assert.match(parts[1], /^\s*if \(set\.ReadOnly\)/);
});

test("Set tab actions start editing in place from the list, set header and folder", () => {
  const react = read("../../src/components/AssetSetPanel.tsx");
  assert.match(react, /label: "商品を追加",\s*onSelect: \(\) => onStartEdit\(target\)/);
  assert.match(react, /label: "下に固定"[\s\S]*?panel\.pinEditingSet\(\)/);
  assert.match(panel, /row\.RightTapped .*ShowSetMenu\(row, set, stayOnPage: true\)/);
  assert.match(panel, /InspectorIcon\(.*ShowSetMenu\(row, set, stayOnPage: true\)/);
  assert.match(panel, /ShowSetMenu\(more, current, stayOnPage: true\)/);
  assert.match(panel, /"商品を追加", \(\) => BeginEditing\(current, stayOnPage: true\)/);
  assert.match(menus, /if \(!set\.ReadOnly\)\s*\{\s*ActionItem\(menu, "商品を追加", \(\) => BeginEditing\(set, stayOnPage: stayOnPage\)\)/);
  assert.match(panel, /FolderSection\(current, folder, true, section\)/);
  assert.match(read("SetFolders.cs"), /BeginEditing\(set, folder\.Id, stayOnPage: compact\)/);
});

test("Pinning the active set preserves the folder, undo and original tab", () => {
  assert.match(menus, /if \(stayOnPage\)\s*ActionItem\(menu, "下に固定", \(\) => BeginEditing\(set, editingSetId == set\.Id \? editingFolderId : null,\s*stayOnPage: true\), editingSetId != set\.Id \|\| !editorPinned\)/);
  assert.match(begin, /if \(set\.ReadOnly\) return;[\s\S]*?!workspace\.State\.Sets\.Contains\(set\)[\s\S]*?!set\.Folders\.Any\(f => f\.Id == folderId\)\) return;/);
  assert.match(begin, /if \(editingSetId == set\.Id && editingFolderId == folderId\)\s*\{\s*PinEditor\(\);\s*return;\s*\}[\s\S]*?if \(editingSetId == null\) beforeEdit = [\s\S]*?editUndo = null;/);
  assert.match(tabs, /beforeEdit\.Tab is \{ \} prior && tabs\.Contains\(prior\)\) panel = prior/);
});

test("Panel pinning keeps live search and selection, while page commands still browse for items", () => {
  assert.match(menus, /ShowSetMenu\(anchor, set, stayOnPage: false\)/);
  assert.match(begin, /bool stayOnPage = false/);
  const navigation = begin.slice(begin.indexOf("if (!stayOnPage)"), begin.lastIndexOf("PinEditor();"));
  assert.match(navigation, /OpenAvatar\(avatar\)[\s\S]*?Navigate\(new\(Screen\.Assets\)\)/);
  const inPlace = begin.replace(navigation, "");
  assert.match(inPlace, /KeepVisibleSelection\(\);[\s\S]*?SyncSetIndicator\(\);\s*SyncQuickActions\(\);[\s\S]*?PinEditor\(\);/);
  assert.doesNotMatch(inPlace, /Refresh\(|OpenAvatar\(|Navigate\(|ClearSelection\(|\.Query\s*=|panelProduct\s*=/);
  assert.match(read("ExplorerCommands.cs"), /searchView != null \? searchView\.Products : rows;[\s\S]*?row\.SetEditor\(/);
});
