import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const detail = read("native/LibManor/SetDetailPage.cs");
const panel = read("native/LibManor/PanelSets.cs");

test("set product navigation stays in the library and keeps the external BOOTH action separate", () => {
  assert.match(read("src/productNavigation.ts"), /window.location.hash = productRoute\(id, await api.productLibraryLink\(id\)\)/);
  for (const source of [detail, panel]) {
    assert.match(source, /ActionItem\(menu, "商品ページを開く", \(\) => OpenProduct\((?:item.Id|id)\)\)/);
    assert.match(source, /ActionItem\(menu, "BOOTH で開く", \(\) => OpenBoothProduct\(item\), BoothProductUrl\(item\) != null\)/);
  }
  assert.match(read("native/LibManor/Routes.cs"), /void OpenProduct\(string id\)[\s\S]*?Screen.Worlds : Screen.Assets[\s\S]*?workspace.Select\(id\)/);
});

test("set title clicks follow the preview tab while the editor always previews and modifier clicks select", () => {
  assert.match(read("src/pages/AssetSetsPage.tsx"), /if \(previewActive && onSelectPreview\)[\s\S]*?onSelectPreview\(entry.boothId\)[\s\S]*?else[\s\S]*?openProductByBoothId/);
  const click = detail.slice(detail.indexOf("preview.Click +="), detail.indexOf("var menu = new MenuFlyout();", detail.indexOf("preview.Click +=")));
  assert.match(click, /additive = MultiKey\(\)[\s\S]*?additive \|\| Down\(VirtualKey.Shift\)[\s\S]*?Select\(id, additive\);\s*Selection\(true\)/);
  assert.match(click, /else if \(ProductPreviewActive\)[\s\S]*?ShowSetProduct\(set, folderId, item\);\s*}\s*else OpenProduct\(id\)/);
  assert.doesNotMatch(click, /OpenBoothProduct|Selection\(\);/);
  assert.match(panel, /BindSetPreview\(row, item, set, folderId\);\s*row.Click \+= .*ShowSetProduct\(set, folderId, item\)/);
});

test("set preview status, title hints and direct open button track panel changes without stale subscriptions", () => {
  assert.match(detail, /bool previewing = ProductPreviewActive;[\s\S]*?openProduct.Visibility = If\(previewing\);[\s\S]*?"右パネルでプレビュー" : "商品ページを開く"/);
  assert.match(detail, /BindPreviewSelection\(row,[\s\S]*?if \(!candidate\) return false;[\s\S]*?selection.FolderId == folderId[\s\S]*?PanelSelection\(\) is \[var single\] && single.Id == item.Id;/);
  assert.match(detail, /row.Loaded[\s\S]*?ProductPreviewChanged \+= Update; Update\(\);[\s\S]*?row.Unloaded[\s\S]*?ProductPreviewChanged -= Update/);
  assert.match(detail, /openProduct.Click \+= .*OpenProduct\(id\);[\s\S]*?BindSetPreview\(preview, item, set, folderId, openProduct\)/);
});

test("set preview and file commands retain the recorded folder's distribution choices", () => {
  for (const source of [detail, panel]) {
    assert.match(source, /"プレビューで見る", \(\) => ShowSetProduct\(set, folderId, item\)/);
    assert.match(source, /"ファイルタブで見る", \(\) => ShowSetProduct\(set, folderId, item, Panel.Files\)/);
  }
  const inspector = read("native/LibManor/Inspector.cs");
  assert.match(inspector, /panelProduct.SetFiles is \{ \} set => set.Resolve\(workspace.State.Sets, item\)/);
  assert.match(inspector, /entry.Resolve\(workspace.State.Sets, member\) == null[\s\S]*?セットの使用ファイルが変わりました[\s\S]*?return;[\s\S]*?DrawFileBrowser/);
  assert.match(inspector, /tab == Panel.Files && file == null && project == null && panelProduct\?\.Source == route &&\s*panelProduct.SetLocation != null && panelProduct.Id == item.Id\)\s*\{\s*OpenPanel\(tab\);\s*return;/);
});

test("checked set rows preserve each product's folder selection across navigation and file tabs", () => {
  const inspector = read("native/LibManor/Inspector.cs");
  const routes = read("native/LibManor/Routes.cs");
  const preferences = read("native/LibManor/Preferences.cs");
  assert.match(detail, /TrySection\(set, workspace.SelectedIds, SelectedSetFolder, out var selectedFolder\)\)\s*workspace.ClearSelection\(\)/);
  assert.match(detail, /checkedSetFiles = LibrarySearch.SetFiles.Checked\(set, selectedFolder, workspace.Selected, checkedSetFiles\)/);
  assert.match(routes, /SetFolder = SelectedSetFolder,[\s\S]*?RestoreSetSection\(entry.SetFolder\);\s*checkedSetFiles = entry.CheckedFiles/);
  assert.match(preferences, /LastSetFolder = SelectedSetFolder/);
  assert.match(inspector, /Screen.Set => PanelSetFiles\(item\)\?\.Resolve\(workspace.State.Sets, item\)/);
  assert.match(inspector, /!staleCheck && panel == Panel.Files[\s\S]*?if \(staleCheck\)[\s\S]*?return;[\s\S]*?DrawFileBrowser/);
  assert.match(inspector, /selected.SelectMany\(item => SelectedFile.From\(item, PanelFileMatch\(item\)\)\)/);
});

test("Back and Forward restore a pinned set row separately from the explorer selection", () => {
  const routes = read("native/LibManor/Routes.cs");
  const page = read("native/LibManor/MainPage.xaml.cs");
  assert.match(routes, /workspace.RestoreSelection\(entry.Selected, entry.SelectionAnchor\);[\s\S]*?RestorePanelFiles\(entry.PanelResume\);\s*Refresh\(entry.Position,[^\n]+\s*restoredSetRow: entry.Product\?\.SetLocation != null \? entry.Product : null\);/);
  assert.equal(routes.match(/restoredSetRow:/g)?.length, 1);
  assert.match(page, /private void Refresh\(ExplorerPosition\? position, double\? loadedOffset = null, PanelChoice\? restoredSetRow = null\)[\s\S]*?DisplayRows\(position, restoredSetRow: restoredSetRow\);/);
  assert.match(page, /private void DisplayRows\(ExplorerPosition\? position = null, bool filtering = false, PanelChoice\? restoredSetRow = null\)[\s\S]*?UpdateSelection\(restoredSetRow: restoredSetRow\);/);
  assert.match(page, /private void UpdateSelection\(bool fromList = false, PanelChoice\? restoredSetRow = null\)[\s\S]*?panelProduct = restoredSetRow;\s*var selected = workspace.Selected;/);
  assert.match(page, /workspace.RestoreSelection\(ActiveList.SelectedItems[^\n]+\s*UpdateSelection\(fromList: true\);/);
  assert.match(page, /workspace.Query = text;\s*DisplayRows\(filtering: true\);/);
});

test("set menu and row keep their own files through local checks and remote rechecks", () => {
  for (const source of [detail, panel]) {
    assert.match(source, /LibrarySearch\.SetFiles\.Capture\(set, folderId, item\);\s*AddSetFileActions\(menu, item, setFiles, set.ReadOnly\);\s*ActionItem\(menu, "ファイルタブで見る"/);
  }
  assert.match(detail, /SavedUnity\(item, UnityMenuName, recorded: setFiles\?\.Names\)[\s\S]*?"Unityで開く".*RunFileShortcut\(item, null, true, setFiles: setFiles\)/);
  assert.match(detail, /"指定した配布ファイル・Unity".*RunFileShortcut\(item, null, false, setFiles: setFiles\)[\s\S]*?"商品の全ファイルを見る"/);
  const actions = read("native/LibManor/QuickFiles.cs");
  assert.match(actions, /recorded = setFiles\?\.Names \?\? recorded;[\s\S]*?setFiles\?\.CheckListing\(workspace.State, id, files\);[\s\S]*?setFiles\?\.CheckListing\(workspace.State, id, current\);[\s\S]*?PickUnityFile/);
  assert.match(actions, /RunFileShortcut\(item, name, action == "unity", setFiles: setFiles\)/);
});

test("read-only detail and panel offer only the explicitly recorded local file without enabling set editing", () => {
  assert.match(detail, /if \(!readOnly && ExplorerEntry\.SavedUnity[^\n]*\n\s*ActionItem\(menu, "Unityで開く"[^\n]*\n\s*if \(setFiles != null\)\s*ActionItem\(menu, "指定した配布ファイル・Unity"/);
  assert.match(detail, /ReadOnlySetUnity\(menu, set, folderId, item, setFiles\) \?\?\s*LiveButton\("ファイル"/);
  assert.match(panel, /if \(set\.ReadOnly\)\s*\{\s*var unity = ReadOnlySetUnity\(menu, set, folderId, item, setFiles, compact: true\);[\s\S]*?return InspectorLine\(row, unity == null \? options : LibraryPages\.Strip\(unity, options\)\);/);
  const button = detail.slice(detail.indexOf("private Button? ReadOnlySetUnity("), detail.indexOf("private void BindSetPreview("));
  assert.match(button, /ReadOnlySetFile\.Resolve\(set, folderId, item, selection\) is not \{ \} file \|\| !UnityMenuName\(file.Name\)/);
  assert.match(button, /state != workspace\.State[\s\S]*?ReadOnlySetFile\.Resolve\(set, folderId, item, selection\) != file[\s\S]*?return;[\s\S]*?RunFileShortcut\(item, file\.Name, true, source: FileMenuSource\.Local, directMatch: file, setFiles: selection\);/);
  assert.match(button, /FileLink\(compact \? "Unity" : "Unityで開く", Open\)[\s\S]*?ActionItem\(menu, "Unityで開く", Open\)/);
  assert.doesNotMatch(button, /OpenSetUnity|SetFileEditor|RemoveProducts|Change\(/);
});
