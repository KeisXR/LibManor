import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const picker = readFileSync(new URL("../native/LibManor/UnitySourcePicker.cs", import.meta.url), "utf8");
const choice = readFileSync(new URL("../native/LibManor/UnitySourceChoice.cs", import.meta.url), "utf8");
const searchKeys = picker.slice(picker.indexOf("query.PreviewKeyDown"), picker.indexOf("options.PreviewKeyDown"));
const rowKeys = picker.slice(picker.indexOf("options.PreviewKeyDown"), picker.indexOf("if (mixed)", picker.indexOf("options.PreviewKeyDown")));

test("checked packages stay in their own ZIP draft and arrows never inspect them", () => {
  assert.match(picker, /state\.ResetPackages\(\);/);
  assert.match(picker, /state\.Draft\(choice, search, preview.Count, actions\)/);
  assert.match(picker, /if \(draft is \{ ArchiveOnly: false \}\)\s*\{\s*var mark = new CheckBox[^]*?Content = name, IsChecked = draft.Contains\(path\)/);
  const click = picker.split("mark.Click +=")[1].split("marks.Add(open, mark)")[0];
  assert.match(click, /current != generation[^]*?input.Composing \|\| query.Text != state.Query[^]*?draft.Check\(path, mark.IsChecked == true\)[^]*?UpdateBatch\(\)/);
  assert.doesNotMatch(click, /Choose\(|dialog.Hide\(/);
  assert.match(rowKeys, /VirtualKey.Left && !OnMark\(row\)[^]*?mark.Focus[^]*?VirtualKey.Right && OnMark\(row\)[^]*?row.Focus/);
  assert.match(rowKeys, /OnMark\(keys\[index\].Row\) && marks.TryGetValue\(keys\[next\].Row[^]*?nextMark.Focus/);
});

test("ZIP bulk selection changes only this draft and never runs the neighboring inspection action", () => {
  const bulk = picker.slice(picker.indexOf("Button CheckAction("), picker.indexOf("if (state.Previous == choice.Index && previousBatch"));
  assert.match(bulk, /current != generation \|\| selected >= 0 \|\| input.Composing \|\| query.Text != state.Query \|\|\s*!draft.TrySetChecks\(actions, value\)\) return;/);
  assert.match(bulk, /checks\[i\].IsChecked = draft.Contains\(actions\[i\]\);[^]*?if \(keyboard\) checks\[0\].Focus\(FocusState.Keyboard\);\s*UpdateBatch\(\)/);
  assert.match(bulk, /clearChecks = CheckAction\("選択を解除", false\);\s*if \(!more\)\s*\{\s*checkAll = CheckAction\("すべて選択", true\);/);
  assert.doesNotMatch(bulk, /Choose\(|dialog.Hide\(|ResetPackages\(|Restart\(|draft.Batch\(/);
  assert.match(picker, /clearChecks.Visibility = If\(!more \|\| n > 0\)[^]*?Children = \{ expand, clearChecks, batch \}/);
  const model = readFileSync(new URL("../native/LibManor/UnityArchiveSelection.cs", import.meta.url), "utf8");
  assert.match(model, /bool TrySetChecks[^]*?ArchiveOnly[^]*?!visible.SequenceEqual\(expected.Take\(visible.Length\)\)[^]*?value \? visible.Length != expected.Length : !selected.IsSubsetOf\(visible\)[^]*?Edited = true;/);
});

test("source arrows wait for the committed query and never confirm a Unity file", () => {
  for (const keys of [searchKeys, rowKeys]) {
    assert.match(keys, /input\.Composing[^]*?query\.Text != state\.Query[^]*?return;[^]*?Focus\(FocusState\.Keyboard\)/);
    assert.doesNotMatch(keys, /Choose\(|dialog\.Hide\(|state\.ShortcutEntry\s*=/);
  }
});

test("the source picker shows and searches the product menu's file-first edition label", () => {
  assert.match(choice, /Caption => Edition.Length == 0 \? Name : \$"\{Name\}（\{Edition\}）"/);
  assert.match(choice, /SearchLabel => Caption \+/);
  assert.match(picker, /InspectorHeading\(choice.Caption\)[^]*?SetName\(row, string.Join\("　", new\[\] \{ choice.Caption \}/);
  assert.match(picker, /choice.Caption\}　\{entry\} だけを検査して Unity で開く/);
  assert.doesNotMatch(picker, /details.Add\(choice.Name\)/);
  assert.match(picker, /selected = state.Previous = choice.Index;/);
});

test("one clear action resets both location and query, including a partially composed filter", () => {
  assert.match(picker, /clear = FileLink\("条件をクリア"\)[^]*?InspectorLine\(query, clear\)/);
  assert.match(picker, /clear.IsEnabled = state.Query.Length > 0 \|\| state.RemoteOnly != null;/);
  assert.match(picker, /if \(visible.Length == 0\)[^]*?keys.Add\(\(clear, null\)\)/);
  assert.doesNotMatch(picker, /絞り込みを解除/);
  assert.match(picker, /void ClearFilters\(\)[^]*?state.RemoteOnly = null;\s*state.Query = "";\s*input.Restore\(""\);\s*query.Text = "";\s*Restart\(\);\s*query.Focus/);
  assert.match(picker, /clear.Click \+= \(_, _\) => ClearFilters\(\);/);
});

test("arrow navigation from clear lets users edit an unmatched query without resetting it", () => {
  const clearKeys = picker.slice(picker.indexOf("clear.PreviewKeyDown"), picker.indexOf("dialog.PreviewKeyDown"));
  assert.match(clearKeys, /input\.Composing \|\| selected >= 0 \|\| query.Text != state.Query[^]*?MultiKey\(\)[^]*?VirtualKey.Shift[^]*?return;/);
  assert.match(clearKeys, /VirtualKey.Up\) e.Handled = query.Focus\(FocusState.Keyboard\);/);
  assert.match(clearKeys, /VirtualKey.Down && visibleCount > 0 && keys.Count > 0\)\s*e.Handled = keys\[0\].Row.Focus\(FocusState.Keyboard\);/);
  assert.doesNotMatch(clearKeys, /ClearFilters\(|Choose\(|Restart\(|dialog.Hide\(/);
});

test("find and horizontal keys keep the archive row and single matched entry as distinct actions", () => {
  const findKeys = picker.slice(picker.indexOf("dialog.PreviewKeyDown"), picker.indexOf("query.PreviewKeyDown"));
  assert.match(findKeys, /!searchable \|\| input.Composing[^]*?query.Text != state.Query[^]*?VirtualKey.F \|\| !MultiKey\(\)[^]*?query.Focus\(FocusState.Keyboard\)[^]*?query.SelectAll\(\)/);
  assert.doesNotMatch(findKeys, /Choose\(|dialog.Hide\(|state.Query\s*=/);
  assert.match(rowKeys, /if \(shortcut == null\) return;[^]*?VirtualKey.Right && row.FocusState[^]*?shortcut.Focus\(FocusState.Keyboard\)[^]*?VirtualKey.Left && shortcut.FocusState[^]*?row.Focus\(FocusState.Keyboard\)/);
  assert.match(picker, /void Choose\([^]*?if \(input.Composing \|\| current != generation \|\| selected >= 0 \|\| query.Text != state.Query\) return;/);
});

test("Down past a batch of 40 distributions focuses the next row, counting package actions separately", () => {
  assert.match(picker, /var visible = matches\.Where\(c => c\.AtLocation\(state\.RemoteOnly\)\)\.ToArray\(\);[^]*?visible = \[pinned, \.\. visible\.Where\(c => c\.Index != pinned\.Index\)\];[^]*?visibleCount = visible\.Length;/);
  assert.match(picker, /AppendBatch\(options, visible, choice =>\s*\{\s*state\.Rendered\+\+;[^]*?keys\.Add\(\(row, null\)\);[^]*?keys\.Add\(\(open, null\)\);[^]*?keys\.Add\(\(expand, null\)\);/);
  assert.match(rowKeys, /k\.Shortcut is [^]*?int next = index \+ [^]*?if \(next == keys\.Count && state\.Rendered < visibleCount\)[^]*?state\.Rendered \+= 40;\s*Draw\(\);[^]*?next < keys\.Count[^]*?keys\[next\]\.Row\.Focus\(FocusState\.Keyboard\)/);
  assert.doesNotMatch(rowKeys, /keys\.Count < visibleCount|next == state\.Rendered|keys\[state\.Rendered\]|Restart\(\)|ShowMorePackages\(/);
});

test("Down expands an inline package preview before crossing into the next edition", () => {
  assert.match(picker, /keys\.Clear\(\);\s*packagePages\.Clear\(\);/);
  const expand = picker.split("void Expand(FocusState focusState)")[1].split("expand.Tag = choice;")[0];
  assert.match(expand, /input\.Composing \|\| current != generation[^]*?state\.ShowMorePackages\(choice\.Index\);\s*Draw\(\);/);
  assert.match(expand, /ReferenceEquals\(keys\[next\]\.Row\.Tag, choice\)[^]*?focus\.Focus\(focusState\)[^]*?packagePages\.Add\(expand, Expand\)/);
  assert.doesNotMatch(expand, /Choose\(|dialog\.Hide\(|UnityImport\(/);
  assert.match(rowKeys, /VirtualKey\.Down &&\s*\(packagePages\.TryGetValue\(keys\[index\]\.Row[^]*?next < keys\.Count && packagePages\.TryGetValue\(keys\[next\]\.Row[^]*?expand\(FocusState\.Keyboard\);\s*return;[^]*?next == keys\.Count/);
});

test("Down from a ZIP check keeps Space on the next check after each expansion", () => {
  const expand = picker.split("void Expand(FocusState focusState)")[1].split("expand.Tag = choice;")[0];
  assert.match(expand, /bool followChecks = focusState == FocusState.Keyboard && OnMark\(keys\[next - 1\].Row\);[^]*?Draw\(\);[^]*?var focus = next < keys.Count/);
  assert.match(expand, /if \(followChecks && marks.TryGetValue\(focus, out var nextMark\)\) nextMark.Focus\(focusState\);\s*else focus.Focus\(focusState\);/);
  assert.doesNotMatch(expand, /draft\.Check\(|\.IsChecked =|Choose\(|dialog.Hide\(/);
});
