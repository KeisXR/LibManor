import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const react = read("src/pages/AssetSetsPage.tsx");
const detail = read("native/LibManor/SetDetailPage.cs");
const copy = read("native/LibManor/SetEntryCopy.cs");

test("The panel opens the exact set section even when the product occurs at the root too", () => {
  const panel = read("native/LibManor/PanelSets.cs");
  const reactPanel = read("src/components/AssetSetPanel.tsx");
  for (const label of ["プレビューで見る", "商品ページを開く", "詳細ページでファイル指定", "商品名をコピー", "商品ID をコピー"])
    assert.ok(panel.includes(label) && reactPanel.includes(label));
  assert.match(panel, /OpenSetEntryFiles\(set, folderId, id\)/);
  assert.match(panel, /row.ContextFlyout = menu;\s*var options = new Button \{ Flyout = menu \}/);
  assert.match(panel, /actions.Children.Add\(remove\);\s*actions.Children.Add\(options\)/);
  assert.match(panel, /workspace.ResetFilters\(\);\s*selectedSetSection = \(set.Id, folderId\)/);
  assert.match(panel, /expandedSetFiles.Add\(\(set.Id, folderId, id\)\)[\s\S]*?position.FocusKey = .*folderId.*id/);
});

test("Set entries toggle the file editor and copy the source section from the React menu position", () => {
  assert.match(react, /使用ファイルを指定[\s\S]*?別セットへコピー[\s\S]*?files: \[\.\.\.entry.files\][\s\S]*?onlyIfMissing: true/);
  assert.match(detail, /使用ファイルを指定[\s\S]*?files.IsChecked = editor.Toggle.IsChecked[\s\S]*?editor.ToggleOpen\(\)[\s\S]*?AddSetCopyMenu\(menu, set, folderId, item\)[\s\S]*?商品名をコピー/);
  assert.match(copy, /MenuFlyoutSubItem \{ Text = "別セットへコピー"/);
  assert.match(copy, /excludeSetId: source.Id/);
  assert.match(copy, /Where\(d => d.Folder == null\)[\s\S]*?IsEnabled = !row.Added, IsChecked = row.Added/);
  assert.match(copy, /ChooseDestination\(destinations, \[item\],[\s\S]*?source.FilesFor\(folderId, item.Id\)\)/);
  assert.doesNotMatch(copy, /AddItems\(|AddAsync\(|SetProductFilesAsync\(|MoveSetProductAsync\(/);
});

test("Both copy paths use one host request with explicit roots and stale-selection protection", () => {
  const client = read("native/LibManor/LibraryClient.cs");
  assert.match(client, /SendAsync\("copySetProduct", source.Id, id: id, folderId: folderId \?\? "", destinationId: destinationId,\s*destinationFolderId: destinationFolderId \?\? "", expectedFiles: source.FilesFor\(folderId, id\)\)/);
  assert.match(copy, /ReferenceEquals\(owner, client\) && ReferenceEquals\(state, workspace.State\)/);
  assert.match(copy, /!Current\(\) \|\| destination.Added[\s\S]*?CopySetProductAsync\(source, folderId, item.Id, target.Id, destination.FolderId\)[\s\S]*?SetChangeNotice\(result, destination.FolderId,/);
  for (const path of ["src-tauri/src/uno_host.rs", "native/host/src/session.rs"])
    assert.ok(read(path).includes('"copySetProduct"'));
});
