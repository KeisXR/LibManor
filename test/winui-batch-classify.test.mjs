import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = file => readFileSync(new URL("../native/LibManor/" + file + ".cs", import.meta.url), "utf8");
const dialog = read("Menus").split("private async Task Classify(")[1];

test("an asset batch requires an explicit genre even when all selected items share one", () => {
  const react = readFileSync(new URL("../src/components/AssetBatchDialog.tsx", import.meta.url), "utf8");
  assert.match(react, /\[genre, setGenre\] = useState\(""\)/);
  assert.match(dialog, /bool assetBatch = !fromWorld && selected.Length > 1;/);
  assert.match(dialog, /target.SelectedIndex = -1;\s*target.Items.Clear\(\);[\s\S]*?手動分類の固定を解除[\s\S]*?if \(assetBatch && destination == null\) return;\s*string initial = destination \?\?/);
  assert.match(dialog, /applicable = picked \? ClassificationDisplay.Applicable\(selected, choice, moving\) : \[\];/);
  assert.match(dialog, /Prompt\(assetBatch \? "ジャンルを変更" : "分類を編集"/);
});

test("visible and later rows show which items will move, stay fixed, or be unpinned", () => {
  assert.match(dialog, /changes = applicable.ToHashSet\(\);\s*foreach \(var \(item, detail\) in labels\) detail.Text = Review\(item\)/);
  assert.match(dialog, /AppendBatch\(products, selected,[\s\S]*?InspectorNote\(Review\(item\)\)[\s\S]*?labels.Add\(\(item, detail\)\)/);
  assert.match(dialog, /item.Manual \? "（手動固定済み）" : "（自動）"[\s\S]*?!changes.Contains\(item\)[^\n]*変更なし[\s\S]*?choice == null[^\n]*固定を解除/);
  assert.match(dialog, /pinOnly = choice != null && !moving && applicable.Length > 0 && applicable.All\(a => a.Genre == choice\)[\s\S]*?件を手動で固定/);
});

test("classification counts only changes, including a new manual pin in the same genre", () => {
  assert.match(read("ClassificationDisplay"), /genre == null \|\| changeKind \? selected[\s\S]*?!item.Manual \|\| item.Genre != genre/);
  assert.match(dialog, /ClassificationDisplay.Applicable\(selected, choice, moving\)[\s\S]*?dialog.IsPrimaryButtonEnabled = applicable.Length > 0/);
  assert.match(dialog, /target.SelectionChanged \+= .*UpdateCount\(\);\s*UpdateCount\(\);/);
  assert.match(dialog, /固定済みの \{skipped:N0\} 件は変更しません/);
  assert.match(dialog, /手動分類になり、自動分類の対象から外れます/);
});

test("the submitted set matches the preview and a single remaining change can be undone", () => {
  assert.match(dialog, /owner != client \|\| applicable.Length == 0[\s\S]*?snapshot != workspace.State[\s\S]*?var ids = applicable.Select/);
  assert.match(dialog, /owner.Host != null && applicable is \[var one\][\s\S]*?MoveFromMenu\(one,[\s\S]*?return;[\s\S]*?client.ClassifyAsync\(ids, choice, targetKind\)/);
  assert.doesNotMatch(dialog, /selected.Select\(a => a.Id\)|foreach .*ClassifyAsync/);
});
