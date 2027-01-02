import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../native/LibManor/" + file, import.meta.url), "utf8");
const react = read("../../src/assetSets.tsx");
const bar = read("SetIndicator.cs");
const xaml = read("MainPage.xaml");

test("The editing indicator stays above page content independently of the inspector", () => {
  const header = xaml.slice(xaml.indexOf('x:Name="Stage"'), xaml.indexOf('x:Name="Explorer"'));
  for (const label of ["編集中", "編集中の追加先", "元に戻す", "完了"]) {
    assert.ok(header.includes(label) && react.includes(label), label);
  }
  assert.match(header, /EditLink[\s\S]*?OpenEditingSet[\s\S]*?TextDecorations="Underline"/);
  assert.match(bar, /OpenSet\(set.Id\)/);
  assert.match(bar, /FinishFromIndicator.*EndEditing\(\)/);
  assert.doesNotMatch(bar, /if \(!details\)|editorPinned|browsedSetId|OpenPanel\(/);
  assert.match(read("MainPage.xaml.cs"), /SyncSetIndicator\(\);[\s\S]*?PageHost.Children.Add\(WithDownloadReturn\(BuildPage\(\)\)\)/);
  assert.match(read("ExplorerCommands.cs"), /WithDownloadReturn\(FrameworkElement page\)[\s\S]*?route.Kind is not \(Screen.Import or Screen.Settings\)[\s\S]*?return page;/);
});

test("Folder changes from either surface update the same section and its quick actions", () => {
  const panel = read("PanelSets.cs");
  assert.match(bar, /セット直下　\{set.RootIds.Length\} 点/);
  assert.match(bar, /Tag = folder.Id, Content = .*folder.Name.*folder.Ids.Length/);
  assert.match(bar, /syncingEditFolder \|\|[\s\S]*?SelectEditSection\(indicatorSet, item.Tag as string\)/);
  assert.match(panel, /SelectTarget\(\) => SelectEditSection\(set, id\)/);
  assert.match(panel, /editingFolderId = id;\s*editUndo = null;[\s\S]*?SyncSetIndicator\(\);\s*SyncQuickActions\(\);/);
  assert.match(read("ExplorerCommands.cs"), /SyncAvatarQuickActions\(\);\s*SetEditingChanged\?\.Invoke\(\);\s*if \(!IsExplorer/);
  assert.match(bar, /editingFolderId != null && index < 0[\s\S]*?editingSetId = editingFolderId = null/);
});

test("Only changes in the current section get persistent undo, with host revision validation", () => {
  const menus = read("Menus.cs");
  assert.match(react, /editing\?\.setId === target.setId && editing.folderId === target.folderId/);
  for (const source of [menus, read("SetDrag.cs")])
    assert.match(source, /SetChangeNotice\(state, folderId, ids,/);
  assert.match(menus, /id == editingSetId && folderId == editingFolderId[\s\S]*?SetEditUndo.Capture[\s\S]*?SyncSetIndicator\(\);\s*return;[\s\S]*?LiveMessage\(message, actions:/);
  assert.match(bar, /undo.Matches\(client, set, editingFolderId\)[\s\S]*?client.UndoSetChangeAsync\(undo.SetId, undo.Revision\)/);
  assert.match(read("Inspector.cs"), /if \(state.ChangedId != null\) editUndo = null/);
  assert.match(bar, /AutomationProperties.SetHelpText\(EditUndo, EditMessage.Text\)/);
});
