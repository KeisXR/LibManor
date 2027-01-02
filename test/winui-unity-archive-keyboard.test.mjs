import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const picker = readFileSync(new URL("../native/LibManor/UnityArchivePicker.cs", import.meta.url), "utf8");
const keyboard = picker.slice(picker.indexOf("filter.PreviewKeyDown"), picker.indexOf("await ShowUnityPicker"));

test("ZIP search moves to the first visible check and clears only committed search text on Escape", () => {
  assert.match(picker, /var input = filter\.WatchFilter\(\);[^]*?input\.Changed \+= text =>[^]*?selection\.Filter\(text\);[^]*?Draw\(\);/);
  assert.match(picker, /bool PendingSearch\(\) => input\.Composing \|\| filter\.Text != filterState\.Query;/);
  assert.match(picker, /bool IgnoreNavigation\(\) => direct >= 0 \|\| PendingSearch\(\) \|\| MultiKey\(\) \|\| Down\(VirtualKey\.Menu\) \|\| Down\(VirtualKey\.Shift\)/);
  assert.match(keyboard, /if \(e\.Handled \|\| IgnoreNavigation\(\) \|\| selection\.SelectedOnly\) return;[^]*?VirtualKey\.Down && selection\.Visible\.Length > 0[^]*?FocusMark\(selection\.Visible\[0\]\)/);
  assert.match(keyboard, /VirtualKey\.Escape && filter\.Text\.Length > 0\)\s*\{\s*e\.Handled = true;\s*filter\.Text = "";/);
  assert.match(picker, /DefaultButton = ContentDialogButton\.None/);
  assert.doesNotMatch(keyboard, /selection\.(Check|SetVisible|ClickName|TrySelectOnlyMaterial|TrySelectResultsOnly|TryClearHidden)\(|\.Hide\(|OpenOne\(|VirtualKey\.Enter/);
});

test("empty ZIP results let users return to the search field without dropping hidden checks", () => {
  assert.match(picker, /bool CanResetSearch\(\) => multiple && selection.Filtering && !selection.SelectedOnly && selection.Visible.Length == 0;/);
  assert.match(picker, /FileLink\("検索語をクリア"\)[^]*?if \(CanResetSearch\(\)\) options.Children.Add\(resetSearch\);/);
  assert.match(keyboard, /VirtualKey.Down && CanResetSearch\(\)\)\s*e.Handled = resetSearch.Focus\(FocusState.Keyboard\);/);
  assert.match(keyboard, /VirtualKey.Up && resetSearch.FocusState != FocusState.Unfocused\)\s*\{\s*e.Handled = filter.Focus\(FocusState.Keyboard\);/);
  const reset = picker.slice(picker.indexOf("resetSearch.Click"), picker.indexOf("var more ="));
  assert.match(reset, /direct >= 0 \|\| PendingSearch\(\) \|\| !CanResetSearch\(\)\) return;\s*filter.Focus\(FocusState.Keyboard\);\s*filter.Text = "";/);
  assert.doesNotMatch(reset, /selection\.|\.Hide\(|OpenOne\(|\.Submit\(/);
});

test("Ctrl+F restores the original ZIP search and horizontal keys only focus available actions", () => {
  const find = picker.slice(picker.indexOf("dialog.PreviewKeyDown"), picker.indexOf("filter.PreviewKeyDown"));
  assert.match(find, /!multiple \|\| direct >= 0 \|\| PendingSearch\(\)[^]*?VirtualKey.F \|\| !MultiKey\(\)[^]*?selection.SelectedOnly[^]*?selection.ShowSelected\(false\);\s*RestoreSearch\(\);[^]*?filter.Focus\(FocusState.Keyboard\)[^]*?filter.SelectAll\(\)/);
  assert.doesNotMatch(find, /selection\.(Check|SetVisible|Filter|TrySelect)|\.Hide\(|OpenOne\(/);
  assert.match(keyboard, /VirtualKey.Right && row.Mark.FocusState != FocusState.Unfocused &&\s*row.Shortcut.Visibility == Visibility.Visible && row.Shortcut.IsEnabled\)\s*e.Handled = row.Shortcut.Focus\(FocusState.Keyboard\);/);
  assert.match(keyboard, /VirtualKey.Left && row.Shortcut.FocusState != FocusState.Unfocused\)\s*e.Handled = FocusMark\(index\);/);
  assert.doesNotMatch(keyboard.slice(keyboard.indexOf("int next =")), /\.Shortcut\.Focus\(/);
});

test("only an explicit action beside the hidden-selection warning replaces the ZIP checks", () => {
  assert.match(picker, /Children = \{ clearHidden, resultsOnly \}[^]*?Children = \{ warningText, warningActions \}[^]*?検索結果の \{visible:N0\} 件だけを選択[^]*?resultsOnly.Visibility = If\(selection.CanSelectResultsOnly\)/);
  const click = picker.slice(picker.indexOf("resultsOnly.Click"), picker.indexOf("select.Click"));
  assert.match(click, /direct >= 0 \|\| PendingSearch\(\) \|\| !selection.TrySelectResultsOnly\(\)\) return;\s*Update\(\);[^]*?filter.Focus\(FocusState.Programmatic\)/);
  assert.doesNotMatch(click, /\.Hide\(|OpenOne\(|\.Submit\(|\.Query =|Draw\(/);
  assert.equal(picker.match(/selection.TrySelectResultsOnly\(/g)?.length, 1);
  assert.match(picker, /dialog.PrimaryButtonClick[^]*?if \(PendingSearch\(\)\) e.Cancel = true;/);
  assert.match(picker, /void OpenOne\(\)[^]*?current != generation \|\| direct >= 0 \|\| PendingSearch\(\)\) return;/);
});

test("ZIP search can discard hidden checks without selecting additional packages or submitting", () => {
  const model = readFileSync(new URL("../native/LibManor/UnityArchiveSelection.cs", import.meta.url), "utf8");
  assert.match(model, /CanClearHidden => !SelectedOnly && HiddenCount > 0 && VisibleSelected > 0;/);
  assert.match(model, /if \(!CanClearHidden\) return false;\s*selected.IntersectWith\(Visible\);\s*HiddenCount = 0;/);
  assert.match(picker, /検索外の \{selection.HiddenCount:N0\} 件を解除[^]*?clearHidden.Visibility = If\(selection.CanClearHidden && \(selection.CanSelect \|\| !selection.CanSelectResultsOnly\)\)/);
  const click = picker.slice(picker.indexOf("clearHidden.Click"), picker.indexOf("resultsOnly.Click"));
  assert.match(click, /direct >= 0 \|\| PendingSearch\(\) \|\| !selection.TryClearHidden\(\)\) return;\s*Update\(\);\s*filter.Focus\(FocusState.Programmatic\)/);
  assert.doesNotMatch(click, /TrySelectResultsOnly|SetVisible|\.Hide\(|OpenOne\(|\.Submit\(|\.Query =|Draw\(/);
  assert.equal(picker.match(/selection.TryClearHidden\(/g)?.length, 1);
});

test("ZIP arrow keys follow filtered indices from either row control across batch boundaries", () => {
  assert.match(keyboard, /options\.PreviewKeyDown[^]*?IgnoreNavigation\(\)[^]*?VirtualKey\.Up or VirtualKey\.Down/);
  assert.match(keyboard, /row\.Mark\.FocusState == FocusState\.Unfocused && row\.Shortcut\.FocusState == FocusState\.Unfocused/);
  assert.match(keyboard, /Array\.BinarySearch\(selection\.Visible, index\)[^]*?next < 0[^]*?selectedOnly\.Focus\(FocusState\.Keyboard\) : filter\.Focus\(FocusState\.Keyboard\)/);
  assert.match(keyboard, /next >= selection\.Visible\.Length\) return;[^]*?next >= filterState\.Rendered\) appendNext\?\.Invoke\(\);[^]*?FocusMark\(selection\.Visible\[next\]\)/);
  assert.doesNotMatch(keyboard.slice(0, keyboard.indexOf("e.Handled = FocusMark(selection.Visible[next])")), /Draw\(restore: true\)|options\.Children\.Clear/);
  assert.match(keyboard, /selectedOnly\.PreviewKeyDown[^]*?!IgnoreNavigation\(\) && selection\.SelectedOnly && e\.Key == VirtualKey\.Down[^]*?FocusMark\(selection\.Visible\[0\]\)/);
});

test("scrolling through ZIP entries appends to the same filtered rows without authorizing a selection", () => {
  assert.match(picker, /bool FocusMark\(int index\)[^]*?ActualHeight == 0[^]*?list\.UpdateLayout\(\)[^]*?row\.Mark\.Focus\(FocusState\.Keyboard\)[^]*?row\.Mark\.StartBringIntoView\(/);
  const append = picker.slice(picker.indexOf("void Append(int limit)"), picker.indexOf("void RestoreSearch()"));
  assert.match(append, /current != generation \|\| direct >= 0[^]*?Math\.Min\(selection\.Visible\.Length, limit\)[^]*?options\.Children\.Insert\(position, Row\(selection\.Visible\[position\]\)\)/);
  assert.match(append, /if \(remaining == 0\)[^]*?appendNext = null;[^]*?options\.Children\.Remove\(more\)/);
  assert.match(append, /Append\(Math\.Max\(batch, initial\)\)/);
  assert.match(append, /list\.ViewChanged \+=[^]*?pending == generation[^]*?TryEnqueue[^]*?current != generation[^]*?!list\.IsLoaded[^]*?before != filterState\.Rendered[^]*?more\.FocusState != FocusState\.Unfocused[^]*?list\.ScrollableHeight - list\.VerticalOffset > list\.ViewportHeight[^]*?appendNext\?\.Invoke\(\)/);
  assert.doesNotMatch(append, /options\.Children\.Clear|\.Focus\(|selection\.(Check|SetVisible|ClickName|TrySelectOnlyMaterial)\(|\.Hide\(|OpenOne\(/);
  assert.match(picker, /more\.Click \+=[^]*?int first = selection\.Visible\[filterState\.Rendered\];\s*appendNext\(\);\s*FocusMark\(first\)/);
});

test("ZIP check focus survives Back, and a removed review row hands focus to a remaining check or search", () => {
  const focus = picker.slice(picker.indexOf("bool FocusMark("), picker.indexOf("int direct = -1;", picker.indexOf("bool FocusMark(")));
  assert.match(focus, /if \(!rendered\.TryGetValue\(index, out var row\)\) return false;/);
  assert.match(focus, /if \(!row\.Mark\.Focus\(FocusState\.Keyboard\)\) return false;[^]*?return true;/);
  assert.doesNotMatch(focus, /Shortcut\.Focus|\.IsChecked\s*=/);
  for (const control of ["mark", "shortcut"])
    assert.ok(picker.includes(control + ".GotFocus += (_, _) => filterState.Previous = index;"));
  assert.match(picker, /selection\.Check\(index, mark\.IsChecked == true\);[^]*?if \(!reviewing\) \{ Update\(\); return; \}[^]*?else RestoreSearch\(\);[^]*?if \(!FocusMark\(selection\.FocusAfterRemoval\(index\)\)\) filter\.Focus\(FocusState\.Keyboard\)/);
  assert.match(keyboard, /dialog\.Opened \+= [^\n]*FocusMark\(filterState\.Previous\)/);
});
