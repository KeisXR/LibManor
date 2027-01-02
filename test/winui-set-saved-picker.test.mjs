import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = name => readFileSync(new URL(`../native/LibManor/${name}.cs`, import.meta.url), "utf8");
const detail = read("SetDetailPage");
const picker = detail.slice(detail.indexOf("private void AddSetSavedPicker("), detail.indexOf("private Button? ReadOnlySetUnity("));

test("editable set and panel menus search only saved Unity files recorded on this row", () => {
  for (const view of [detail, read("PanelSets")]) {
    assert.match(view, /SetFiles.Capture\(set, folderId, item\);\s*AddSetFileActions\(menu, item, setFiles, set.ReadOnly\)/);
  }
  assert.match(detail, /if \(!readOnly && setFiles != null\) AddSetSavedPicker\(menu, item, setFiles\)/);
  assert.match(picker, /selection.Resolve\(state.Sets, item\) == null\) return null;[^]*?selection.Names.Where\(name => ExplorerEntry.SavedUnity\(item, UnityMenuName, name\)\)[^]*?ExplorerEntry.SavedMenuFiles\(item, names\)[^]*?if \(offered.Length < 2\) return null;[^]*?指定分を検索してUnityで開く/);
  assert.doesNotMatch(picker, /workspace.CurrentSet|ForSavedPicker\(|SetProductFilesAsync/);
});

test("the expanded editor and menu share one recorded picker without offering extra files on a filtered view", () => {
  const editor = read("SetFileEditor");
  assert.match(picker, /SetSavedPicker\(item, selection\) is not \{ \} picker\) return;\s*ActionItem\(menu, picker.Label, picker.Open\)/);
  assert.match(editor, /order.Count > 1 && client.Host != null && item != null[^]*?LibrarySearch.SetFiles.Capture\(set, folderId, item\) is \{ \} selection[^]*?SetSavedPicker\(item, selection\) is \{ \} picker[^]*?指定分を検索してUnityで開く[^]*?IsLoaded: true, Visibility: Visibility.Visible[^]*?ReferenceEquals\(workspace.CurrentSet, set\) && expandedSetFiles.Contains\(key\)\) picker.Open\(\)/);
  assert.match(editor, /if \(pick != null\) pick.Visibility = If\(search.Terms.Length == 0\)/);
  assert.match(editor, /options.Any\(file => file.SharedName\)[^]*?同名の版はファイル名でまとめて記録/);
});

test("a stale set or edition cannot expand the picker to all product files", () => {
  assert.match(picker, /!IsLoaded \|\| busy[^]*?client.Host != owner[^]*?!ReferenceEquals\(state, workspace.State\) \|\| selection.Resolve\(state.Sets, item\) == null[^]*?return;[^]*?OpenProductFiles\(item.Id, item.Title, recorded: selection.Names,\s*scope: ExplorerShortcut.ForSavedMatches\(item, UnityMenuName, offered\), setFiles: selection\)/);
  assert.match(read("ExplorerFiles"), /ForSavedMatches\(Asset item,[^]*?recorded: names, source: FileMenuSource.Local[^]*?scope.savedPicker = offered;/);
  assert.match(read("QuickFiles"), /MatchingFiles\(listing, name, recorded, update\);\s*setFiles\?\.CheckListing\(workspace.State, id, files\);[^]*?scope\?\.CheckSavedPicker\(files\);[^]*?scope.Local\(sources\)[^]*?await PickUnityFile\(/);
});

test("an expanded duplicate filename can search its saved editions without assigning the file", () => {
  const editor = read("SetFileEditor");
  const buttons = editor.slice(editor.indexOf("private FrameworkElement SetEditionButtons("), editor.indexOf("private (ToggleButton Toggle"));
  assert.match(buttons, /check.IsLoaded && expandedSetFiles.Contains\(\(set.Id, folderId, item.Id\)\)[^]*?if \(offered.Length > 1 && offered.Length == saved.Length\)\s*actions.Children.Add\(SavedPickerButton\(item,[^]*?版を検索[^]*?ExplorerShortcut.ForSavedMatches\(item, UnityMenuName, offered\), Current\)\);\s*foreach \(var edition in offered\)/);
  assert.doesNotMatch(buttons, /SetProductFilesAsync|Save\(|check.IsChecked\s*=/);
});

test("one recorded archive with several editions remains searchable without a redundant filename filter", () => {
  const editor = read("SetFileEditor");
  assert.match(editor, /bool searchable = options.Length > 1 \|\| options\[0\].SharedName;\s*if \(!searchable\) query = ""/);
  assert.match(editor, /if \(searchable\)[^]*?ファイル名・版名で検索[^]*?search.WatchSetFilter[^]*?options.Length > 1 \? LibraryPages.Line\(search, LibraryPages.Strip\(count, only\)\) : search/);
});

test("edition search scopes direct actions and Back to the same matches, even when a label has no saved file", () => {
  const editor = read("SetFileEditor");
  const buttons = editor.slice(editor.indexOf("private FrameworkElement SetEditionButtons("), editor.indexOf("private (ToggleButton Toggle"));
  assert.match(buttons, /var offered = filter.Terms.Length == 0 \? saved :\s*saved.Where\(edition => filter.Matches\(file.Name \+ "\\n" \+ edition.Variation\)\).ToArray\(\)/);
  assert.match(buttons, /offered.Length == 0[^]*?検索に一致する保存済みの版はありません。[^]*?foreach \(var edition in offered\)[^]*?OpenResolvedEdition\(item, edition, [^\n]+, true, null, offered\)/);
  assert.match(editor, /saved.Length > 0 \|\| filter.Terms.Length > 0 && !filter.Matches\(file.Name\) && UnityMenuName\(file.Name\)[^]*?SetEditionButtons\(set, folderId, item, file, saved, filter, check, statusActions\)[^]*?FileShortcut\(item, file.Name, compact: true\)/);
  assert.doesNotMatch(buttons, /RunFileShortcut\(item, file.Name, true|foreach \(var edition in saved\)/);
});
