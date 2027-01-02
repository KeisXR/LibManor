import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const tabs = read("native/LibManor/PanelTabs.cs");
const sets = read("native/LibManor/PanelSets.cs");
const panel = read("src/components/RightPanel.tsx");

test("asset details keep the tab strip intact, world preview can hand off to another tab", () => {
  assert.match(read("src/pages/AssetsPage.tsx"), /previewActive \? panel\.close\(\) : panel\.openKind\("preview"\)/);
  const toggle = tabs.slice(tabs.indexOf("private void ToggleDetails"), tabs.indexOf("private void CloseDetails"));
  assert.ok(panel.includes("if (previewTab && shown.length > 1) closeTabById(previewTab.id)"));
  assert.match(toggle, /ReferenceEquals\(sender, PanelLauncher\)[\s\S]*?if \(details\) CloseDetails\(sender, e\);[\s\S]*?return;/);
  assert.match(toggle, /if \(!ProductPreviewActive\) OpenPanel\(Panel.Preview\);\s*else if \(ReferenceEquals\(sender, WorldPreview\) && tabs.Count > 1\)\s*RemoveTab\(Panel.Preview, focusTab: false\);\s*else CloseDetails\(sender, e\);/);
  assert.ok(tabs.includes("OpenPanel(tabs[Math.Min(index, tabs.Count - 1)])"));
  assert.ok(tabs.includes("if (focusTab) FocusTab(panel);"));
});

test("Escape on assets preserves selected products, unrelated tabs and a pinned editor", () => {
  const keys = read("native/LibManor/Interactions.cs");
  const branch = keys.slice(keys.indexOf("else if (e.Key == VirtualKey.Escape && route.Kind == Screen.Assets)"),
    keys.indexOf("else if (e.Key == VirtualKey.Escape && details"));
  assert.ok(keys.indexOf("else if (field != null) return;") < keys.indexOf(branch));
  assert.match(branch, /!details \|\| isFloating[\s\S]*?if \(maximized\) MaximizeDetails[\s\S]*?ProductPreviewActive && !\(editingSetId != null && editorPinned\)[\s\S]*?CloseDetails\(sender, e\);\s*else return;/);
  assert.doesNotMatch(branch, /Clear\(|RemoveTab\(/);
});

test("the sets tab uses the editing folder first and releases stale drop targets", () => {
  const drop = sets.slice(sets.indexOf("private void BindSetsTabDrop"), sets.indexOf("private void RenderEditor"));
  assert.ok(panel.includes("assetSets?.editing ?? (panel.browsedSetId"));
  assert.ok(tabs.includes("BindSetsTabDrop(setsTab.Frame)"));
  assert.match(tabs, /void RestoreTabs\(\)[\s\S]*?browsedSetId = null;\s*panelSetQuery = "";/);
  assert.ok(drop.includes("editingSetId ?? browsedSetId"));
  assert.ok(drop.includes("editingSetId == null ? null : editingFolderId"));
  assert.match(drop, /ReadOnly: false[\s\S]*?set.Folders.Any\(f => f.Id == folderId\)[\s\S]*?BindSetDrop\(frame, set, folderId\);/);
  assert.match(drop, /dropDestinations.Remove\(frame\)[\s\S]*?frame.AllowDrop = false;[\s\S]*?frame.Drop -= DropOnSet;/);
  assert.doesNotMatch(drop, /BindSetDrop\(frame, null/);
  assert.ok(sets.includes("BindSetDrop(Editing, set, editingFolderId)"));
});

test("folder changes stay accessible while editing, including pending parent updates", () => {
  const editor = sets.slice(sets.indexOf("private void RenderEditor"), sets.indexOf("private void BrowseSet"));
  assert.ok(editor.includes("folder?.Name ?? set.Name"));
  assert.match(editor, /Pending: > 0, ParentId: not null, ParentDeleted: false[\s\S]*?client.Host != null[\s\S]*?変更を確認[\s\S]*?CompareSet\(set, folder\)[\s\S]*?review.IsEnabled = !parent.ReadOnly;[\s\S]*?if \(editorCollapsed\) return;/);
  assert.ok(editor.includes('Choice(null, "セット直下")'));
  assert.ok(editor.includes("Choice(f.Id, f.Name, f.Pending)"));
  assert.match(editor, /editingFolderId = id;[\s\S]*?SyncQuickActions\(\);\s*DrawPanel\(\);/);
  assert.ok(editor.includes("button.Click += (_, _) => SelectTarget()"));
  assert.ok(editor.includes("ActionItem(menu, label, SelectTarget, !current)"));
});
