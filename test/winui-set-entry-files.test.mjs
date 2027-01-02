import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const react = read("src/pages/AssetSetsPage.tsx");
const editor = read("native/LibManor/SetFileEditor.cs");

test("The same context menu covers the entire product row and the expanded file choices", () => {
  const detail = read("native/LibManor/SetDetailPage.cs");
  assert.match(detail, /options.Flyout = menu;[^]*?var card = LibraryPages.Band\(LibraryPages.Line\(check, preview, false\), itemActions, 680\);[^]*?card.Background = .*Transparent[^]*?card.ContextFlyout = menu;[^]*?fileEditor.ContextFlyout = menu;/);
  assert.match(detail, /row.ContextFlyout = menu;\s*if \(fileEditor == null\) return row;\s*fileEditor.ContextFlyout = menu;/);
});

test("Set rows identify restricted and unpublished products and show each recorded filename separately", () => {
  for (const label of ["R-18", "非公開", "指定した使用ファイル"])
    assert.ok(react.includes(label) && editor.includes(label), label);
  assert.match(editor, /SetEntryInfo\(Asset item, string\[\] recorded\)[\s\S]*?item.IsAdult[\s\S]*?item.Unpublished/);
  assert.match(editor, /foreach \(var name in recorded\)[\s\S]*?CardBadge\(name\)[\s\S]*?chips.Children.Add\(chip\)/);
});

test("set thumbnails match the small React size and use all siblings before filtering", () => {
  const detail = read("native/LibManor/SetDetailPage.cs");
  assert.match(read("src/styles.css"), /\.thumb\.small \{ width: 44px; height: 44px/);
  assert.match(detail, /ExplorerLabels.SetInitials\(members\)[^]*?AssetRow.Artwork\(item, 44, initials.GetValueOrDefault\(id\)\)/);
  const panel = read("native/LibManor/PanelSets.cs");
  assert.match(panel, /ExplorerLabels.SetInitials\(set.Ids[^]*?AssetRow.Artwork\(item, 32, initials.GetValueOrDefault\(id\)\)/);
  assert.match(panel, /ExplorerLabels.SetInitials\(current.Ids[^]*?DrawSetEntries\(entries, current, products, initials\)[^]*?DrawSetEntries\(section, current, products, initials, folder.Id/);
  assert.match(detail, /LibraryPages.Strip\(pin, more\)/);
});

test("Set file options combine edition labels, prioritize local names and retain missing records", () => {
  for (const label of ["ローカル", "未ダウンロード", "記録済み", "リモート"])
    assert.ok(react.includes(label) && editor.includes(label), label);
  assert.match(editor, /OrderByDescending\(f => f.Status is "保存済み" or "一部あり"\)[\s\S]*?Concat\(recorded.Select[\s\S]*?DistinctBy\(f => f.Name, StringComparer.Ordinal\)/);
  assert.match(editor, /file.EditionLabels[\s\S]*?\{file.Name\}（\{editions\}）/);
  assert.match(editor, /TrackRemoteItem\(status, id,[\s\S]*?"unity" => "リモート"[\s\S]*?\}, \[file.Name\]\)/);
  assert.match(editor, /file.Status != "記録済み"[\s\S]*?FileShortcut\(item, file.Name, compact: true\)/);
  assert.match(editor, /Content = choices, MaxHeight = 220/);
  assert.match(editor, /Math\.Max\(focused, firstRecorded\) \+ 1[^]*?recordedRow = choices.Children\[firstRecorded\]/);
  assert.match(editor, /void SetOpen\(bool open\)[^]*?if \(open && recordedRow is [^]*?view.IsLoaded[^]*?view.UpdateLayout\(\)[^]*?row.StartBringIntoView[^]*?row.Loaded \+= Ready/);
});

test("recorded files stay first in their saved order, including missing names, without changing how checks are saved", () => {
  assert.match(react, /const next = exists[^]*?entry.files.filter[^]*?\.\.\.entry.files, filename/);
  assert.match(editor, /recorded.Distinct\(StringComparer.Ordinal\).Select\(\(name, index\) => \(name, index\)\)[^]*?Concat\(recorded.Select[^]*?DistinctBy\(f => f.Name, StringComparer.Ordinal\)\s*\.OrderBy\(f => order.GetValueOrDefault\(f.Name, int.MaxValue\)\)/);
  assert.match(editor, /var chosen = order.ContainsKey\(file.Name\)[^]*?chosen \? recorded.Where\(n => n != file.Name\).ToArray\(\) : \[\.\. recorded, file.Name\];\s*if \(!await Save\(files\)\) check.IsChecked = chosen;/);
  assert.match(editor, /FileLink\("すべての指定を解除"[^]*?await Save\(\[\]\)/);
});

test("set file search filters all names and editions before batching and leaves nonmatches assigned", () => {
  const filter = editor.slice(editor.indexOf("void Filter()"), editor.indexOf("body.Children.Add(scroll)"));
  assert.match(filter, /new LibrarySearch\(query\)[^]*?options.Where\(file => \(!onlyRecorded \|\| order.ContainsKey\(file.Name\)\)[^]*?search.Matches\(file.Name \+ "\\n" \+ file.EditionLabels\)[^]*?visible.Length:N0[^]*?options.Length:N0[^]*?AppendBatch\(choices, visible, file => DrawFile\(file, search\)/);
  assert.match(filter, /visible.Length == 0[^]*?一致するファイルはありません。[^]*?scroll.ChangeView\(null, 0, null, true\)/);
  assert.match(filter, /search.WatchSetFilter\(text =>[^]*?query = text;\s*Filter\(\);[^]*?指定済みのみ[^]*?onlyRecorded = only.IsChecked == true;\s*Filter\(\);/);
  assert.doesNotMatch(filter, /SetProductFilesAsync|Save\(|Change\(|RunFileShortcut\(/);
});

test("filters survive a checkbox refresh only in their own expanded set, folder and product", () => {
  assert.match(editor, /var key = \(set.Id, folderId, id\)[^]*?setFileFilters.GetValueOrDefault\(key,[^]*?recorded.Length == 0 \|\| options.Length == 1\) onlyRecorded = false;[^]*?setFileFilters\[key\] = \(query, onlyRecorded\)/);
  assert.match(editor, /expandedSetFiles.Remove\(key\);\s*setFileFilters.Remove\(key\);\s*view.Child = null;\s*recordedRow = null;/);
  const detail = read("native/LibManor/SetDetailPage.cs");
  assert.match(detail, /expandedSetFiles.RemoveWhere[^]*?setFileFilters.Keys.Where\(k => !expandedSetFiles.Contains\(k\)\).ToArray\(\)\)\s*setFileFilters.Remove\(key\)/);
});

test("replacement labels distinguish a confirmed remote filename from an offline or unverified share", () => {
  const action = editor.slice(editor.indexOf("var replacements ="), editor.indexOf("FrameworkElement DrawFile("));
  assert.match(action, /RemoteConfigured && !RemoteUnresolved\(id\)[^]*?OfferedRemoteFiles\(id\)\?\.ToHashSet\(StringComparer.Ordinal\)/);
  assert.match(action, /"保存済み" => "ローカル"[^]*?remote\?\.Contains\(candidate.Name\) == true \? "リモート"[^]*?RemoteOffline\(id\)[^]*?接続なし[^]*?RemoteUnresolved\(id\)[^]*?リモート未確認[^]*?Location\(candidate\)/);
  assert.doesNotMatch(action, /ReadRemoteBatch|File\.Exists|Directory\.Exists|Host.Send/);
});

test("one recorded filename can be replaced in place, even if missing or filtered, with no intermediate empty selection", () => {
  const action = editor.slice(editor.indexOf("var replacements ="), editor.indexOf("FrameworkElement DrawFile("));
  assert.match(action, /options.Where\(file => !order.ContainsKey\(file.Name\)\)[^]*?owner == client && check.IsLoaded && expandedSetFiles.Contains\(key\)[^]*?ReferenceEquals\(workspace.CurrentSet, set\)[^]*?recorded.SequenceEqual\(set.FilesFor\(folderId, id\), StringComparer.Ordinal\)/);
  assert.match(action, /await PickOne\("使用ファイルの指定を変更", replacements.Select\(Label\).ToArray\(\), "指定を変更", -1,[^]*?if \(index < 0 \|\| !Current\(\)\) return;[^]*?var next = replacements\[index\];[^]*?SetBrowseIndex.ReplaceRecordedFile\(recorded, file.Name, next.Name\)[^]*?await Save\(files, next\)/);
  assert.equal(action.match(/await Save\(/g)?.length, 1);
  assert.doesNotMatch(action, /SetProductFilesAsync|UnityImport|RunFileShortcut|Host.Send|Save\(\[\]/);
  assert.match(editor, /if \(chosen && replacements.Length > 0\)[^]*?FileLink\("指定を変更", async \(\) => await Replace\(file, check\)\)/);
  assert.match(editor, /await client.SetProductFilesAsync\(set, folderId, id, files\)[^]*?SetEquals\(updated.FilesFor\(folderId, id\)\)[^]*?if \(replacement != null\)[^]*?setFileFilters\[key\] = \("", prior.OnlyRecorded\);[^]*?position.FocusKey = scope \+ replacement.Name/);
  assert.match(read("native/LibManor/LibraryClient.cs"), /SendAsync\("setProductFiles"[^]*?expectedFiles: set.FilesFor\(folderId, id\)/);
});

test("a search hiding saved choices can reveal every recorded filename or the full list without writing", () => {
  const filter = editor.slice(editor.indexOf("var shortcuts = new CommandStrip"), editor.indexOf("body.Children.Add(scroll)"));
  assert.match(editor, /"記録済み" => "記録のみ・配布情報なし"/);
  assert.match(filter, /order.Count - visible.Count\(file => order.ContainsKey\(file.Name\)\)[^]*?指定分をすべて表示[^]*?reveal.Visibility = If\(hidden > 0\);\s*clear.Visibility = If\(visible.Length == 0\)/);
  assert.match(filter, /void ResetFilter\(bool recordedOnly\)[^]*?!search.IsLoaded[^]*?!ReferenceEquals\(workspace.CurrentSet, set\)[^]*?!expandedSetFiles.Contains\(key\)[^]*?only.IsChecked = onlyRecorded = recordedOnly;\s*query = "";\s*search.Text = "";\s*Filter\(\);\s*search.Focus\(FocusState.Keyboard\)/);
  assert.match(filter, /reveal.Click \+= .*ResetFilter\(true\);\s*clear.Click \+= .*ResetFilter\(false\);/);
  assert.doesNotMatch(filter, /Save\(|SetProductFilesAsync|Change\(|RunFileShortcut\(/);
});

test("smoke libraries require review even with a single running Unity window", () => {
  const flow = read("native/LibManor/UnityImport.cs");
  const delivery = flow.slice(flow.indexOf("private async Task<ImportNavigation> InspectAndDeliver"));
  assert.match(delivery, /#if LIBMANOR_TRIAL_SMOKE\s+\/\/[^\n]+\s+allowDirect = false;\s*fileNameOpen = false;\s*#endif[^]*?command\["direct"\] = useAssociation \? fileNameOpen : allowDirect/);
  assert.match(delivery, /bool direct = \(useAssociation \? fileNameOpen : allowDirect\) &&\s*ProjectTransfer.CanDeliverDirectly[^]*?await ChooseInspectedPackages/);
});

test("one filename checkbox offers separate saved editions without changing the set on launch", () => {
  const buttons = editor.slice(editor.indexOf("private FrameworkElement SetEditionButtons"), editor.indexOf("private (ToggleButton Toggle"));
  assert.match(editor, /ExplorerEntry.SetEditions\(file, DuplicateFileNames\(item\).Contains\(file.Name\), UnityMenuName\)/);
  assert.match(buttons, /set.IdsIn\(folderId\).Contains\(item.Id\)[^]*?expandedSetFiles.Contains\(\(set.Id, folderId, item.Id\)\)/);
  assert.match(buttons, /foreach \(var edition in offered\)[^]*?if \(!Current\(\)\) return;[^]*?await FileChoices\(item.Id, default\)[^]*?if \(!Current\(\)\) return;[^]*?OpenResolvedEdition\(item, edition, listing.EnumerateArray\(\).ToArray\(\), true, null, offered\)/);
  assert.match(buttons, /すべての版[^]*?RunFileShortcut\(item, file.Name, false\)/);
  assert.doesNotMatch(buttons, /SetProductFilesAsync|Save\(|UnityImport\(/);
});

test("a successful save refreshes only the same checked or previewed set location", () => {
  assert.match(editor, /await client.SetProductFilesAsync[^]*?SetEquals\(updated.FilesFor\(folderId, id\)\)[^]*?SetFiles.Capture\(updated, folderId, item\)/);
  assert.match(editor, /workspace.IsSelected\(id\) && selectedSetSection == \(set.Id, folderId\)[^]*?checkedSetFiles = new\(checkedSetFiles[^]*?checkedSetFiles.Remove\(id\)[^]*?checkedSetFiles\[id\] = saved/);
  assert.match(editor, /direct.Source == route && direct.Id == id &&\s*direct.SetLocation == \(set.Id, folderId\)\)\s*panelProduct = direct with \{ SetFiles = saved \}/);
  assert.doesNotMatch(editor, /panelProduct is \{ SetFiles: \{ \} prior \}/);
});

test("the first designation and a new choice after clearing follow only the previewed set row", () => {
  const detail = read("native/LibManor/SetDetailPage.cs");
  const show = detail.slice(detail.indexOf("private void ShowSetProduct("), detail.indexOf("private void AddSetFileActions("));
  assert.match(show, /var files = LibrarySearch.SetFiles.Capture\(set, folderId, item\);/);
  assert.doesNotMatch(show, /ShowPanelProduct\(|workspace.Select\(|route.Kind/);
  assert.match(show, /panelProduct = new\(route, item.Id, false\) \{ SetLocation = \(set.Id, folderId\), SetFiles = files \};/);
  assert.match(detail, /if \(panelProduct\?\.SetLocation is \{ \} location && location != \(set.Id, folderId\)\) return false;\s*if \(PanelSetFiles\(item\)/);
  const inspector = read("native/LibManor/Inspector.cs");
  assert.match(inspector, /workspace.IsSelected\(item.Id\) && selectedSetSection is \{ \} section\)\s*\{\s*panelProduct = new\(route, item.Id, false\) \{ SetLocation = section, SetFiles = PanelSetFiles\(item\) \}/);
  assert.match(inspector, /SetLocation: \{ \} location, SetFiles: null \} unassigned\)\s*staleCheck = !workspace.State.Sets.Any\(set => set.Id == location.SetId &&\s*set.IdsIn\(location.FolderId\).Contains\(unassigned.Id\) &&\s*set.FilesFor\(location.FolderId, unassigned.Id\).Length == 0\);[^]*?if \(staleCheck\)[^]*?return;[^]*?DrawFileBrowser/);
});

test("an unassigned pinned row ignores the edition filter on the page behind it", () => {
  const inspector = read("native/LibManor/Inspector.cs");
  const match = inspector.slice(inspector.indexOf("private LibrarySearch.Product? PanelFileMatch"), inspector.indexOf("private static bool HasPanelFiles"));
  assert.match(match, /panelProduct.SetFiles is \{ \} set => set.Resolve\(workspace.State.Sets, item\),[^]*?panelProduct\?\.Source == route && panelProduct.SetLocation != null && panelProduct.Id == item.Id => null,[^]*?Screen.Assets => workspace.MatchFor\(item\),[^]*?Screen.Search => searchView/);
  const fromPanel = read("native/LibManor/PanelSets.cs");
  const jump = fromPanel.slice(fromPanel.indexOf("private void OpenSetEntryFiles("), fromPanel.indexOf("private void AddMissingEntryActions("));
  assert.match(jump, /Navigate\(new\(Screen.Set, set.Id\),[^]*?selectedSetSection = \(set.Id, folderId\);[^]*?panelProduct = null;\s*panelFile = null;\s*checkedSetFiles = new\(\);\s*workspace.ClearSelection\(\);\s*workspace.Select\(id\);/);
  assert.match(jump, /if \(panel == Panel.Files && client.Host != null && workspace.IsSelected\(id\)\) FileSession.FollowProducts\(\);\s*expandedSetFiles.Add\(\(set.Id, folderId, id\)\);/);
  assert.doesNotMatch(jump, /checkedSetFiles.Clear\(\)|editingFolderId =|editingSetId =/);
});

test("Set row and menu toggle the same section without reloading or altering the recorded names", () => {
  assert.match(editor, /var key = \(set.Id, folderId, id\)/);
  const toggle = editor.slice(editor.indexOf("void SetOpen(bool open)"));
  assert.match(toggle, /ReferenceEquals\(workspace.CurrentSet, set\)[\s\S]*?expandedSetFiles.Add\(key\)[\s\S]*?expandedSetFiles.Remove\(key\)/);
  assert.match(toggle, /button.Click \+= .*SetOpen\(button.IsChecked == true\)[\s\S]*?SetOpen\(button.IsChecked != true\)/);
  assert.doesNotMatch(toggle, /\b(?:Change|Save|Refresh|Display)\(/);
  assert.match(editor, /SetProductFilesAsync\(set, folderId, id, files\)/);
});
