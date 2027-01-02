import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const detail = read("native/LibManor/SetDetailPage.cs");
const panel = read("native/LibManor/PanelSets.cs");
const entry = detail.slice(detail.indexOf("private FrameworkElement MissingSetEntry"), detail.indexOf("private FrameworkElement SetDetailPage"));
const actions = panel.slice(panel.indexOf("private void AddMissingEntryActions"), panel.indexOf("private void DrawSetEntries"));
const row = panel.slice(panel.indexOf("if (products[id].FirstOrDefault() is not"), panel.indexOf("return missing;"));

test("Unresolved set entries retain ID actions without inventing a preview or external product URL", () => {
  for (const source of [entry, row]) {
    assert.match(source, /AddMissingEntryActions\(menu, set, folderId, id\)/);
    assert.match(source, /ContextFlyout = menu/);
    assert.match(source, /new Button \{ Flyout = menu \}/);
    assert.doesNotMatch(source, /ShowSetProduct|OpenBoothProduct|FileShortcut/);
  }
  assert.match(actions, /if \(client.Host != null\) ActionItem\(menu, "アプリ内で商品を開く", \(\) => OpenProduct\(id\)\)/);
  assert.match(actions, /"商品ID をコピー".*CopyLibraryText\("商品ID", id\)[\s\S]*?if \(set.ReadOnly\) return;[\s\S]*?"セットから外す".*RemoveSetEntries\(set, \[id\], folderId\)/);
});

test("Missing rows preserve recorded files and expose the same folder-specific controls as React", () => {
  const react = read("src/pages/AssetSetsPage.tsx");
  const reactPanel = read("src/components/AssetSetPanel.tsx");
  assert.match(react, /使用ファイルを指定[\s\S]*?商品ID をコピー[\s\S]*?セットからは自動で削除されません/);
  assert.match(reactPanel, /ファイル\$\{entry.files.length\}件[\s\S]*?詳細ページでファイル指定[\s\S]*?onRemove\(target, entry\)/);
  assert.match(entry, /セットからは自動で削除されません[\s\S]*?string.Join\(" ・ ", recorded\)/);
  assert.match(entry, /if \(!set.ReadOnly\)[\s\S]*?SetFileEditor\(set, folderId, id, null, pos, recorded\)[\s\S]*?AddSetEditorToggle\(menu, editor\)/);
  assert.match(row, /FileMenu\(\)[\s\S]*?ファイル\{recorded.Length\}件/);
  for (const source of [entry, row])
    assert.match(source, /if \(!set.ReadOnly\)[\s\S]*?RemoveSetEntries\(set, \[id\], folderId\)[\s\S]*?buttons.Children.Add\(forget\)/);
});
