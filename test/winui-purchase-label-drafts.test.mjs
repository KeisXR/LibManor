import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../native/LibManor/" + file + ".cs", import.meta.url), "utf8");
const page = read("LivePurchases");
const labels = read("PurchaseLabelManager");

test("history, avatar summary and back share label drafts until the library changes", () => {
  assert.match(page, /record OrderFilter[^]*?readonly PurchaseLabelEditor LabelEditor = new\(\)/);
  assert.match(page, /var filter = orders;[^]*?var manager = filter.LabelEditor;/);
  assert.match(read("Routes"), /Screen.Purchases \? orders with \{ \} : null/);
  assert.match(read("ImportPage"), /client = next;[^]*?orders = new\(\);[^]*?history.Clear\(\);\s*future.Clear\(\);/);
  assert.match(page, /manager.Reconcile\(labels\);[^]*?IsChecked = manager.Open[^]*?未保存 \{manager.Drafts.Count\} 件[^]*?if \(manager.Open && editor.Content == null\)[^]*?PurchaseLabelManager\(manager, labels, filter, .*ShowDraftCount\)/);
  assert.doesNotMatch(labels, /WriteAll|Preferences|SetValueAsync/);
});

test("drafts bind to the same label ID and original name, and reset on Escape", () => {
  assert.match(labels, /id != 0 && !labels.Any\(l => l.Number\("id"\) == id && l.Text\("name"\) == draft.Original\)[^]*?Drafts.Remove\(id\)/);
  assert.match(labels, /editor.Drafts.GetValueOrDefault\(id\)\?\.Value \?\? original/);
  assert.match(labels, /pending.Visibility = If\(dirty\)[^]*?save.IsEnabled = !submitting && dirty && !string.IsNullOrWhiteSpace\(value\)/);
  assert.match(labels, /name.WatchFilter\(value =>[^]*?!body.IsLoaded \|\| client.Host != owner \|\| submitting[^]*?if \(value.Trim\(\) == original\) editor.Drafts.Remove\(id\);[^]*?editor.Drafts\[id\] = new\(original, value\);[^]*?showDraftCount\(\);/);
  assert.match(labels, /if \(submitting \|\| input.Composing \|\| e.Handled\) return;[^]*?VirtualKey.Escape[^]*?name.Text = original;/);
});

test("explicit save and delete never submit twice on focus loss, IME composition or a failed operation", () => {
  const submit = labels.slice(labels.indexOf("void Submit(bool delete)"));
  assert.doesNotMatch(labels, /LostFocus|LosingFocus/);
  assert.match(submit, /busy \|\| submitting[^]*?input.Composing[^]*?delete && !await ConfirmLive[^]*?client.Host != owner \|\| input.Composing\) return;/);
  assert.match(submit, /submitting = name.IsReadOnly = true;[^]*?await owner.Send\(request\);[^]*?finally[^]*?submitting = name.IsReadOnly = false;/);
  assert.match(submit, /if \(client.Host != owner\) return;\s*if \(delete \|\| editor.Drafts.GetValueOrDefault\(id\) == submitted\) editor.Drafts.Remove\(id\);[^]*?await reload\(\);/);
  assert.equal(submit.match(/owner.Send\(/g).length, 1);
});
