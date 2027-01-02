import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const react = read("src/pages/PurchasesPage.tsx");
const picker = read("native/LibManor/PurchaseLabels.cs");
const manager = read("native/LibManor/PurchaseLabelManager.cs");

test("a dismissed label picker retains only committed new-label text on its own item", () => {
  assert.match(react, /function LabelPicker\([^]*?useState\(""\)[^]*?value=\{name\}[^]*?>\s*追加/);
  assert.match(picker, /string draft = "";[^]*?button.Click[^]*?MaxLength = 30, Text = draft/);
  assert.match(picker, /title.WatchFilter\(text =>\s*\{\s*if \(closed\) return;\s*draft = text;/);
  assert.match(picker, /!input.Composing && create.IsEnabled\) Save\(new HashSet<long>\(selected\), input.Text.Trim\(\)\)/);
  assert.match(picker, /"labelCreate"[^]*?AddOption\(added\);\s*draft = title.Text = "";/);
  assert.doesNotMatch(picker, /Preferences|WriteAll|SetValueAsync/);
});

test("Escape closes the picker and returns to its own button after a pending or completed save", () => {
  assert.match(react, /event.key !== "Escape" \|\| event.isComposing[^]*?"summary"\)\?\.focus\(\)/);
  assert.match(picker, /panel.PreviewKeyDown[^]*?VirtualKey.Escape \|\| args.Handled \|\| input.Composing\) return;\s*escaped = args.Handled = true;\s*flyout.Hide\(\)/);
  assert.match(picker, /flyout.Closed[^]*?if \(escaped && button.IsLoaded && owner == client.Host\) button.Focus\(FocusState.Keyboard\);\s*ReloadIfClosed\(\);/);
  assert.match(picker, /resume.Item == item && resume.Product == product[^]*?editor.Returning = null;\s*draft = resume.Name;\s*if \(resume.Focus\) button.Loaded \+= RestoreFocus;/);
  assert.match(picker, /editor.Returning = \(item, product, draft, escaped\);\s*try \{ await reload\(\); \}\s*finally \{ editor.Returning = null; \}/);
  assert.match(picker, /LiveWork\("ラベルを更新", ReloadItem,[^]*?if \(closed && dirty && button.IsLoaded && owner == client.Host\)[^]*?await ReloadItem\(\);/);
});

test("label management distinguishes order gifts and confirms a completed deletion", () => {
  for (const code of [react, manager]) assert.match(code, /ラベルは商品ごとに付けます。[^]*?は注文ごとのラベル/);
  assert.match(manager, /await owner.Send\(request\)[^]*?await reload\(\);\s*if \(delete && client.Host == owner\) LiveMessage\([^]*?削除しました。/);
});
