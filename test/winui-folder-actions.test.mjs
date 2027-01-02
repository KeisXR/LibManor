import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const react = read("src/components/FilesTab.tsx");
const panel = read("native/LibManor/PanelFiles.cs");
const row = panel.slice(panel.indexOf("private FrameworkElement FolderEntry("));
const entryHeading = panel.split("private static FrameworkElement FileEntryHeading(")[1].split("private static Grid FileEntryLabel(")[0];
const entryLabel = panel.split("private static Grid FileEntryLabel(")[1].split("private FrameworkElement FolderEntry(")[0];
const folder = row.slice(row.indexOf('if (entry.Kind != "link")'), row.indexOf('"ファイル名をコピー"'));
const header = panel.slice(panel.indexOf("var importEntries = place.ImportEntries"), panel.indexOf("bool inspectable ="));

test("folder search navigates names when no individual Unity action exists, including unrendered results", () => {
  assert.match(header, /else folder\.Children\.Add\(query\);\s*BindFileKeys\(folder, query, input, rowButtons,/);
  const filter = panel.split("void Filter()")[1].split("input.Changed +=")[0];
  assert.match(filter, /nestedEnd = rowButtons\.Count;[^]*?registerFolder = nestedEnd == 0 && nested\.Length == 0 && !matches\.Any\(UnityRow\)\s*\? rowButtons\.Add : null/);
  assert.match(filter, /AppendBatch\(rows, matches, entry => FolderEntry\([^;]*?registerFolder, rowButtons\.Add\)/);
  assert.match(row, /if \(entry\.Opens is \{ \} target\)[^]*?var open = InspectorRow\(main, name \+ note\);\s*open\.Click \+= .*Open\(\);\s*registerFolder\?\.Invoke\(open\)/);
  assert.equal(row.match(/registerFolder\?\.Invoke/g).length, 1);
  const keys = read("native/LibManor/FileActionList.cs").split("private static void BindFileKeys")[1].split("private void AddFileActionList")[0];
  assert.match(keys, /input\.Composing \|\| query\.Text != input\.Text[^]*?VirtualKey.F[^]*?query.SelectAll\(\)[^]*?VirtualKey.Down\) e.Handled = FocusNext\(0\)/);
  assert.doesNotMatch(keys, /VirtualKey.Enter|UnityImport\(|\.Click\(|Host.Send/);
});

test("file and archive menus accept React's context keys without replacing a child menu", () => {
  assert.match(react, /contextMenuProps\(contextMenu, buildRowMenu,[^]*?contextMenuProps\(contextMenu, buildZipMenu,/);
  const menu = panel.split("private static FrameworkElement FileRowMenu(")[1].split("private void ArchiveCopyCommands")[0];
  assert.match(menu, /line\.ContextFlyout = menu;[^]*?line.KeyDown \+=[^]*?e.Handled \|\| !ProductMenuKey\(e\)[^]*?ChildOwnsContext\(source, line\)\) return;\s*e.Handled = true;\s*menu.ShowAt\(source as FrameworkElement \?\? line\)/);
  assert.doesNotMatch(menu, /UnityImport|Host.Send|\.Click\(/);
});

test("a local folder can open one verified shared file from its button and inside the archive", () => {
  assert.match(panel, /target\.InArchive && localProduct != null[\s\S]*?FilePanelSource\.SharedFromFolder\(localProduct, target\.DiskPath, files\)[\s\S]*?Source = shared \?\? FilePanelSource\.Capture/);
  assert.match(panel, /expected \?\?= FilePanelSource\.SharedFromFolder\(id, path, choices\);\s*return FilePanelSource\.Resolve\(id, path, choices, expected\)/);
  assert.match(panel, /expected == null && \(entryName != null \|\| origin != null \|\| results != null\)/);
  assert.match(panel, /FilePanelSource\.FromHint\(diskPath, hint, files\)/);
});

test("the Files tab mirrors the active inspection comparison and clears it without leaving the folder", () => {
  assert.match(read("src/components/FileInspection.tsx"), /比較元 ・ [\s\S]*?setBaseline\(null\).*比較を解除/);
  assert.match(panel, /FileLink\("比較を解除", \(\) => session\.Baseline = null\)/);
  assert.match(panel, /比較元 ・ [\s\S]*?session\.BaselineChanged \+= UpdateComparison[\s\S]*?Unloaded [^\n]*session\.BaselineChanged -= UpdateComparison/);
  assert.match(panel, /ToolTipService\.SetToolTip\(button, UnityFileHint\(entryName \?\? path\)\)/);
});

// Compare the visible controls separately from their context menus. Both
// implementations may hide individual actions for a given file.
function actions(source, pattern) {
  const names = {
    show: "商品を開く", showFolder: "保存先を開く",
    InspectButton: "静的検査", InspectionButton: "静的検査",
    UnityOpenButton: "Unityで開く", BrowseUnityButton: "Unityで開く", unity: "Unityで開く",
  };
  return Array.from(source.matchAll(pattern), ([match, key = match]) => names[key] ?? key);
}

test("the Files tab keeps the React action order and wraps the buttons below long filenames", () => {
  const native = actions(folder, /commands\.Children\.Add\((\w+)/g);
  const reference = react.slice(react.indexOf('{kind !== "link"'), react.indexOf("function ZipView("));
  assert.deepEqual(native, ["商品を開く", "静的検査", "Unityで開く", "保存先を開く"]);
  assert.deepEqual(native, actions(reference, /商品を開く|InspectButton|UnityOpenButton|保存先を開く/g));
  assert.match(entryLabel, /filename\.TextWrapping = TextWrapping\.Wrap/);
  assert.match(entryHeading, /product\.TextTrimming = TextTrimming\.CharacterEllipsis/);
  assert.match(row, /new CommandStrip .*HorizontalAlignment\.Right/);
  assert.match(row, /FolderActionBand\(content, commands\)/);
  assert.match(panel, /LibraryPages\.Band\(main, actions,/);
});

test("Unity packages use the FilesTab cube and file details even in archive search results", () => {
  assert.match(react, /case "unitypackage":[^]*?<path d="M7 1\.5 12 4\.2v5\.6L7 12\.5/);
  assert.match(panel, /if \(package\)\s*return new Microsoft\.UI\.Xaml\.Shapes\.Polyline[^]*?Stroke = SettingsBrush\("MutedBrush"\)/);
  assert.match(entryLabel, /bool package = kind == "file" && name\.EndsWith\("\.unitypackage", StringComparison\.OrdinalIgnoreCase\)/);
  assert.match(entryLabel, /_ when package => "Unity パッケージ"[^]*?FormatSize\(bytes\)[^]*?FileEntryIcon\(kind, package\)/);
  assert.match(row, /FileEntryLabel\(entry.Name, entry.Kind, entry.Size, note, entry.Label.Flag\("adult"\)\)/);
  assert.match(entryLabel, /details.Children.Add\(FileEntryHeading\(filename, note, adult\)\)[^]*?details.Children.Add\(meta\)[^]*?InspectorNote\("›　" \+ InspectionDisplay.Label\(parent\)\)/);
  assert.doesNotMatch(entryLabel, /UnityImport|BrowseUnityButton|Host\.Send/);
});

test("the folder file name shares a line with its product note and age badge, leaving size on its own line", () => {
  const label = react.split("function EntryLabel(")[1].split("function sizeText(")[0];
  assert.match(label, /files-name-line[^]*?files-name[^]*?NameNote label=[^]*?files-detail/);
  assert.match(react, /className="meta files-note" title=\{label.title\}[^]*?label.adult && <span className="badge adult">R-18/);
  assert.match(entryHeading, /if \(note.Length == 0 && !adult\) return filename/);
  assert.match(entryHeading, /InspectorNote\(note\)[^]*?TextWrapping.NoWrap[^]*?ToolTipService.SetToolTip\(product, note\)[^]*?Line\(filename, product, stretchLeft: false\)/);
  assert.match(entryHeading, /names.SizeChanged[^]*?filename.MaxWidth = width - Math.Min\(width \* 0.4, 4 \* product.FontSize\)/);
  assert.match(entryHeading, /if \(!adult\) return heading;[^]*?CardBadge\("R-18"\)[^]*?Line\(heading, badge\)/);
  assert.match(entryLabel, /var meta = InspectorNote\(info\)/);
  assert.doesNotMatch(entryLabel, /info \+ note|R-18|meta.TextTrimming/);
  assert.doesNotMatch(entryHeading, /UnityImport|Host.Send|\.Click|FilePanelSource/);
});

test("a narrow package row can wrap before the suffix without changing the accessible name or path", () => {
  assert.match(entryLabel, /int suffix = package \? displayName.LastIndexOf\('\.'\) : -1;/);
  assert.ok(entryLabel.includes('displayName.Insert(suffix, "\\u200B")'));
  assert.match(entryLabel, /AutomationProperties.SetName\(filename, displayName\)/);
  assert.doesNotMatch(row, /\\u200B/);
});

test("right-clicking anywhere on a file row prioritizes Unity in the same order as FilesTab", () => {
  const reference = react.split("canUnityRow && {")[1].split('{ kind: "separator" }')[0];
  const native = actions(folder, /BrowseUnityButton|ActionItem\(menu, "([^"]+)"/g);
  assert.deepEqual(native, ["Unityで開く", "静的検査の詳細を見る", "商品を開く", "保存先フォルダを開く"]);
  assert.deepEqual(native, actions(reference, /label: "([^"]+)"/g));
  assert.match(panel, /var button = FileLink\("Unityで開く"\);[^]*?if \(menu != null\) ActionItem\(menu, "Unityで開く", Open\);\s*button\.Click \+= \(_, _\) => Open\(\)/);
  assert.match(row, /ActionItem\(menu, place\.InArchive \? "フォルダを開く" : entry\.Kind == "archive" \? "中身を見る" : "開く", Open\);[\s\S]*?if \(entry\.Kind != "link"\)/);
  assert.match(row, /FolderActionBand\(content, commands\);\s*return FileRowMenu\(line, menu\)/);
  assert.match(panel, /if \(line is Grid grid && grid\.Background == null\)\s*grid\.Background = .*Colors\.Transparent\);\s*line\.ContextFlyout = menu/);
});

test("reselecting after Unity review returns to the same live folder action without submitting or reloading", () => {
  const shortcut = panel.split("private Button BrowseUnityButton(")[1].split("return button;")[0];
  const flow = read("native/LibManor/UnityImport.cs");
  const restore = shortcut.split("void ReturnToRow(")[1].split("void Open()")[0];
  assert.match(read("src/components/UnityOpenDialog.tsx"), /useModalFocus\(panel\)/);
  assert.match(shortcut, /bool Current\(\) => client\.Host == owner && revision == panelRevision && details && panel == Panel.Files &&\s*button.IsLoaded && button.IsEnabled/);
  assert.match(shortcut, /if \(!Current\(\)\) return;[^]*?ReturnToRow\(await UnityImport\(null, path,[^;]*canChooseSource: true, librarySource: librarySource/);
  assert.match(shortcut, /await ResolvePanelFile\(id, path, expected\);\s*if \(!Current\(\)\) return;[^]*?ReturnToRow\(await UnityImport\(id, path,[^;]*canChooseSource: true, origin: origin/);
  assert.match(flow, /new UnityFileReview\(canChooseEntry \|\| canChooseSource, pick.HadChoice[^]*?if \(result == ImportNavigation.ReselectFiles\)\s*\{\s*if \(canChooseEntry\) continue;\s*if \(canChooseSource\) return ImportNavigation.Back;/);
  assert.match(restore, /if \(result != ImportNavigation.Back\) return;[^]*?DispatcherQueuePriority.Low[^]*?!busy && Current\(\) && button.Focus\(FocusState.Keyboard\)[^]*?button.StartBringIntoView/);
  assert.doesNotMatch(restore, /UnityImport|\.Click|OpenPanel|DrawFileBrowser|Host\.Send|\.Navigate\(/);
});

test("folder product buttons and menus use known labels independently of Unity ownership", () => {
  const lookup = panel.slice(panel.indexOf("string? KnownProduct("), panel.indexOf("var importEntries ="));
  assert.match(lookup, /label\.Text\("boothId"\)[\s\S]*id.Length is > 0 and <= 20 && id.All\(char.IsAsciiDigit\)/);
  assert.doesNotMatch(lookup, /workspace\.State\.(Items|Worlds)/);
  assert.match(panel, /KnownProduct\(entry\.Label\)/);
  assert.match(folder, /if \(knownProduct is \{ \} id\)[\s\S]*ShowProduct\(\) => OpenProduct\(id\)/);
  assert.match(folder, /FileLink\("商品を開く", ShowProduct\)/);
  assert.match(folder, /ActionItem\(menu, "商品を開く", ShowProduct\)/);
  assert.match(row, /product = entry\.UnityProduct;\s*bool linked = entry\.LinkedForUnity\(insideLibrary\)/);
  assert.match(read("native/LibManor/PanelFilesModel.cs"), /bool LinkedForUnity\(bool insideLibrary\) =>\s*\(insideLibrary \|\| RemoteSource != null\) && UnityProduct\.Length > 0/);
  assert.match(folder, /var unity = linked \|\| entry\.LibrarySource != null\s*\? BrowseUnityButton\(linked \? product : null, path, entry\.RemoteSource,\s*menu: menu, librarySource: entry\.LibrarySource\)\s*: null;/);
  assert.match(folder, /if \(unity != null\)\s*{\s*commands\.Children\.Add\(unity\);\s*registerUnity\(unity\)/);
  assert.doesNotMatch(row, /BrowseUnityButton\((?:knownProduct|id),/);
});

test("library file actions keep the exact source through listing and inspection without a product", () => {
  const flow = read("native/LibManor/UnityImport.cs");
  assert.match(panel, /await UnityImport\(null, path, librarySource.Stamp, selected,\s*allowDirect: !librarySource.Remote && matches == null && entryName == null/);
  assert.match(flow, /allowDirect &= !librarySource.Remote && entryName == null && archiveMatches == null/);
  assert.match(flow, /if \(librarySource != null && filter.Query.Length > 0\) allowDirect = false/);
  assert.match(flow, /if \(librarySource != null && materials\) allowDirect = false/);
  assert.match(flow, /librarySource\?\.Request\("packages"\)[\s\S]*?data.Text\("stamp"\) != librarySource.Stamp[\s\S]*?librarySource\?\.Request\("inspect"\)/);
  assert.match(flow, /set == null && noEditor && command\["librarySource"\] == null/);
  assert.match(panel, /target\.LibrarySource != null && target\.LibrarySource != source[\s\S]*?throw new InvalidOperationException/);
});

test("archive controls stay grouped and respect the source, project and inner path", () => {
  // Inner-file search results have their own button above the archive toolbar.
  const toolbar = header.slice(header.indexOf("var actions = new CommandStrip"));
  const native = actions(toolbar, /InspectionButton|BrowseUnityButton|圧縮ファイルの保存先を開く/g);
  const reference = react.slice(react.indexOf('className="files-zip-head"'), react.indexOf("{allChildren.length"));
  assert.deepEqual(native, ["静的検査", "Unityで開く", "圧縮ファイルの保存先を開く"]);
  assert.deepEqual(native, actions(reference, /InspectButton|UnityOpenButton|圧縮ファイルの保存先を開く/g));
  assert.match(header, /WithinInspectionRoots\(place.DiskPath, listing\);\s*if \(inRoots\) actions.Children.Add\(InspectionButton/);
  assert.match(header, /importEntries\.Count > 0\)\s*\{\s*var archive = place\.Source;[\s\S]*BrowseUnityButton\(archive\?\.Product, place\.DiskPath, archive, origin: place\.Origin,\s*librarySource: place\.LibrarySource, results: CurrentResults\)/);
  assert.match(header, /FolderActionBand\(heading, actions, header: true\)/);
  assert.match(header, /origin\.Hit is \{ Packages.Length: > 0 \}[\s\S]*place\.Inner == ""[\s\S]*importEntries\.Order\(StringComparer\.Ordinal\)\.Take\(2\)/);
  assert.match(header, /target = place\.ContainingFolder\(entry\)[\s\S]*FileLink\(label, \(\) => go\(target, null\)\)/);
  assert.match(row, /entry\.Kind == "file" && importEntries\.Contains\(inner\)\)\s*{\s*var unity = BrowseUnityButton\(place\.Source\?\.Product, place\.DiskPath, place\.Source, inner, menu,\s*place\.Origin, place\.LibrarySource\);\s*commands.Children.Add\(unity\);\s*registerUnity\(unity\)/);
  assert.match(row, /ArchiveCopyCommands\(menu, inner\)/);
  const copies = panel.split("private void ArchiveCopyCommands")[1].split("private async Task")[0];
  assert.match(copies, /menu\.Items\.Count > 0[\s\S]*?MenuFlyoutSeparator/);
  assert.match(copies, /var name = entry\[\(entry\.LastIndexOf\('\/'\) \+ 1\)\.\.\];/);
  assert.match(copies, /ActionItem\(menu, "名前をコピー", \(\) => CopyLibraryText\("名前", name\)\)/);
  assert.match(copies, /ActionItem\(menu, "書庫内パスをコピー", \(\) => CopyLibraryText\("書庫内パス", entry\)\)/);
});
