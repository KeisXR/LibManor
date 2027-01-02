import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../native/LibManor/" + file + ".cs", import.meta.url), "utf8");
const panel = read("PanelFiles");

test("archive toolbar snapshots only the matched rows before resolving the source and opening the picker", () => {
  assert.match(panel, /input\.Composing \|\| input\.Text != query\.Text \|\| history\.Visit != visit/);
  assert.match(panel, /bool filtered = visit\.UnityOnly \|\| search\.Terms\.Length > 0;[\s\S]*?resultPaths = filtered \? place\.FilteredImports\(importEntries, matches, nested\) : null/);
  assert.match(panel, /archiveAction\.IsEnabled = resultPaths is not \[\]/);
  assert.match(panel, /var matches = results\?\.Invoke\(\);\s*if \(matches is \[\]\) return;[\s\S]*?matches is \[var only\] \? only : entryName;[\s\S]*?await ResolvePanelFile/);
  assert.equal(panel.match(/archiveMatches: subset/g)?.length, 2);
  assert.match(draw, /archiveCount\.Text = "Unity 対応　" \+ scope/);
  assert.doesNotMatch(draw, /archiveAction\.Content =/);
  assert.match(read("UnityImport"), /packages = origin\.Packages\(packages\)[\s\S]*?ProjectTransfer\.DirectEntry\(data, entryName\)[\s\S]*?FilePlace\.ResolveImports\(packages, archiveMatches\)[\s\S]*?direct = -1;[\s\S]*?ProjectTransfer\.InitialEntries\(kind, choices\.Length, direct\)/);
});
const draw = panel.slice(panel.indexOf("private void DrawFolder"), panel.indexOf("private static FrameworkElement FolderActionBand"));

test("archive search uses the visible project's verified import scope and leaves ordinary browsing intact", () => {
  assert.match(draw, /place\.ImportEntries\(listing\)[\s\S]*?if \(!originCurrent\) importEntries\.Clear\(\);[\s\S]*?place\.NestedImports\(importEntries, search, visit\.UnityOnly\)/);
  assert.match(draw, /projectLinks\.Visibility = If\(!filtered\)[\s\S]*?AppendBatch\(rows, nested, NestedImport, visit\.NestedCount[\s\S]*?AppendBatch\(rows, matches,[\s\S]*?visit\.ChildCount/);
  assert.match(draw, /matches\.Length == 0 && nested\.Length == 0/);
  const model = read("PanelFilesModel").split("string[] NestedImports")[1].split("internal static bool IsArchive")[0];
  assert.doesNotMatch(model, /Path\.Combine|File\.|Directory\.|Host\./);
});

test("Unity-only filtering is per visit and narrows both bulk inspection and the archive toolbar without dispatching", () => {
  assert.match(draw, /bool UnityRow\(FileChild row\) => place\.HasUnityAction\(row, insideLibrary, importEntries\)/);
  assert.match(draw, /Content = "Unity 対応のみ", IsChecked = visit\.UnityOnly/);
  assert.match(draw, /if \(visit\.UnityOnly\) matches = matches\.Where\(UnityRow\)\.ToArray\(\);\s*targets = inspectable \? matches\.Where/);
  const click = draw.split("unityOnly.Click +=")[1].split("query.KeyDown")[0];
  assert.match(click, /!query\.IsLoaded \|\| history\.Visit != visit \|\| input\.Composing[\s\S]*?visit\.SetUnityOnly\(unityOnly\.IsChecked == true\);\s*Filter\(\)/);
  assert.doesNotMatch(click, /Host\.Send|UnityImport|LiveWork|query\.Text =/);
});

test("a nested file has distinct actions for its folder and the exact archive entry", () => {
  const shortcut = draw.split("FrameworkElement NestedImport")[1].split("var projectLinks")[0];
  assert.match(shortcut, /place\.ContainingFolder\(entry\)[\s\S]*?go\(target, null\)/);
  assert.match(shortcut, /BrowseUnityButton\(place\.Source\?\.Product, place\.DiskPath, place\.Source, entry, menu,\s*place\.Origin, place\.LibrarySource\)/);
  assert.match(shortcut, /ActionItem\(menu, "フォルダを開く", \(\) => go\(target, null\)\);\s*ArchiveCopyCommands\(menu, entry\)/);
  assert.match(shortcut, /return FileRowMenu\(line, menu\)/);
  assert.doesNotMatch(shortcut, /Host\.Send|UnityImport\(|Process\.Start/);
});

test("same-named archive results show the size of the exact path without a new lookup on disk", () => {
  const shortcut = draw.split("FrameworkElement NestedImport")[1].split("var projectLinks")[0];
  assert.match(shortcut, /nestedSizes \?\?= listing.Rows\("entries"\).Where\(row => importEntries.Contains\(row.Text\("path"\)\)\)\s*\.ToDictionary\(row => row.Text\("path"\), FileChild.SizeOf, StringComparer.Ordinal\)/);
  assert.match(shortcut, /var name = entry\[\(entry\.LastIndexOf\('\/'\) \+ 1\)\.\.\]/);
  assert.match(shortcut, /FileEntryLabel\(name, "file", nestedSizes.GetValueOrDefault\(entry\), parent: target.Inner\)/);
  assert.match(shortcut, /var label = InspectionDisplay.Label\(entry\)[^]*?AutomationProperties.SetName\(link, label \+ " のフォルダを表示"\)/);
  assert.doesNotMatch(shortcut, /Path\.Combine|File\.|Directory\.|Host\.|Request\(/);
});

test("folder arrows follow individual Unity rows in display order across visits, filters and later batches", () => {
  assert.match(panel, /folder\.Children\.Clear\(\);\s*DrawFolder\(folder, history/);
  assert.match(draw, /var folder = new StackPanel[^]*?host\.Children\.Add\(folder\)[^]*?BindFileKeys\(folder, query, input, rowButtons, \(\) => moreChildren, \(\) => \(moreNested, nestedEnd\)\)/);
  assert.doesNotMatch(draw, /BindFileKeys\(host|rowButtons\.(?:Add|Insert)\([^;]*archiveAction|VirtualKey\.Enter/);
  assert.match(draw, /var open = BrowseUnityButton\([^;]*entry, menu,[^;]*\);\s*(?:\/\/[^\n]*\n\s*)?rowButtons\.Insert\(nestedEnd\+\+, open\)/);
  assert.match(draw, /projectLinks\.Children\.Add\(NestedImport\(entry\)\)[^]*?var projectButtons = rowButtons\.ToArray\(\)/);
  const filter = draw.split("void Filter()")[1].split("input.Changed +=")[0];
  assert.match(filter, /rowButtons\.Clear\(\);\s*rows\.Children\.Clear\(\)/);
  assert.match(filter, /projectLinks\.Visibility = If\(!filtered\);\s*if \(!filtered\) rowButtons\.AddRange\(projectButtons\);\s*nestedEnd = rowButtons\.Count/);
  assert.match(filter, /AppendBatch\(rows, nested, NestedImport[^]*?AppendBatch\(rows, matches, entry => FolderEntry\([^;]*rowButtons\.Add\)/);
  assert.doesNotMatch(filter, /Host\.Send|UnityImport\(|LiveWork\(/);
});

test("Down extends nested archive results before the visible direct files, once per key and current filter", () => {
  const keys = read("FileActionList").split("panel.PreviewKeyDown")[1].split("private void AddFileActionList")[0];
  assert.match(draw, /moreNested = moreChildren = null;\s*rowButtons\.Clear\(\);[^]*?moreNested = AppendBatch\(rows, nested,[^]*?moreChildren = AppendBatch\(rows, matches,/);
  assert.match(keys, /Button\.IsLoaded: true[^]*?onMore && e\.Key == VirtualKey\.Up[^]*?unityButtons\[end - 1\]\.Focus\(/);
  assert.match(keys, /VirtualKey\.Down && \(onMore \|\| unityButtons\[end - 1\]\.FocusState != FocusState\.Unfocused\)[^]*?nested\.Append\(\);\s*panel\.UpdateLayout\(\)/);
  assert.match(keys, /ReferenceEquals\(current\.Rows, nested\) && current\.End > end && query\.IsLoaded &&\s*!input\.Composing && query\.Text == input\.Text\)\s*unityButtons\[end\]\.Focus/);
  assert.equal(keys.match(/nested\.Append\(\)/g).length, 1);
  assert.doesNotMatch(keys, /UnityImport|Host\.Send|LiveWork|\.Click\(/);
});
