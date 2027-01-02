// Order and discoverability of the controls in the two renderers. Actual
// selection, filtering and navigation boundaries are tested by WorkspaceTests.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const xaml = read("native/LibManor/MainPage.xaml");
const assetPage = read("src/pages/AssetsPage.tsx");

test("asset Enter follows row selection and keeps the preview preference and active tab", () => {
  const source = read("native/LibManor/Interactions.cs");
  assert.match(assetPage, /checkbox \|\| e\.ctrlKey \|\| e\.metaKey, e\.shiftKey/);
  assert.match(source, /VirtualKey\.Enter\) SelectProduct\(id, ctrl, shift\);/);
  assert.match(source, /VirtualKey\.Space\) SelectProduct\(id, true, shift\);/);
  assert.match(source, /if \(!toggle && !range\)[\s\S]*?if \(force \|\| !details && AutoShow\.IsChecked == true\) OpenPanel/);
  assert.match(source, /if \(reordered\)[\s\S]*?DisplayRows\(\);[\s\S]*?if \(!keyboard\) FocusRow\(id\)/);
});

test("Ctrl+A is local to the active results list and Escape recognizes the clear-filter button", () => {
  const source = read("native/LibManor/Interactions.cs");
  const root = source.slice(source.indexOf("private void OnKey"), source.indexOf("private void ListKeys"));
  assert.doesNotMatch(root, /workspace\.SelectAll|VirtualKey\.A\b/);
  assert.match(root, /button == ClearFilterButton[\s\S]*?Filters\.Focus\(FocusState\.Keyboard\)/);
  const list = source.slice(source.indexOf("private void ListKeys"));
  assert.match(list, /!ReferenceEquals\(sender, ActiveList\)[\s\S]*?Down\(VirtualKey\.Menu\)[\s\S]*?Ancestor<ButtonBase>\(source\) != null\) return;/);
  assert.match(list, /if \(WorldCards\)[\s\S]*?return;[\s\S]*?ctrl && e\.Key == VirtualKey\.A\) \{ workspace\.SelectAll\(\);/);
});

test("IME candidates stay outside explorer selection, pending file results and the Escape shortcut", () => {
  const source = file => read("native/LibManor/" + file + ".cs");
  const watch = source("FilterTextBox");
  assert.match(watch, /TextCompositionStarted .*input\.Begin\(\)/);
  assert.match(watch, /TextCompositionEnded .*input\.End\(field\.Text\)/);
  assert.match(watch, /TextChanged .*input\.Edit\(field\.Text\)/);
  const page = source("MainPage.xaml");
  assert.doesNotMatch(xaml, /TextChanged="SearchChanged"/);
  for (const box of ["Search", "WorldSearch"]) {
    assert.ok(page.includes(box + ".WatchFilter(text => SearchChanged(" + box + ", text))"));
  }
  assert.match(page, /!ExplorerInput\.Composing \|\| ExplorerInput\.Text != workspace\.Query/);
  assert.match(source("Interactions"), /field == ExplorerSearch && ExplorerInput\.Composing[\s\S]*?VirtualKey\.Escape/);
  assert.match(source("Routes"), /LeaveSearch\(\);[\s\S]*?Restore\(Stack<Entry>[\s\S]*?LeaveSearch\(\);/);
  const inspector = source("Inspector");
  assert.match(inspector, /filter\.WatchFilter\(\)[\s\S]*?LibrarySearch\(input\.Text\)[\s\S]*?input\.Changed[\s\S]*?revision != panelRevision[\s\S]*?panelFile = null/);
  assert.match(inspector, /input\.Composing \|\| e\.Key != VirtualKey\.Escape/);
  assert.match(source("PanelFiles"), /query\.WatchFilter\(\)[^]*?LibrarySearch\(input\.Text\)[^]*?query.KeyDown[^]*?e.Key != VirtualKey.Escape \|\| input\.Composing \|\| query.Text != input.Text \|\|[^]*?return;[^]*?query.Text = ""/);
  assert.match(source("SetDetailPage"), /query\.WatchFilter\(text =>[\s\S]*?workspace\.Query = text;/);
});

test("WinUI reviews the destination and set together and rechecks it before inspection", () => {
  const dialog = read("native/LibManor/UnitySetDialog.cs");
  const imports = read("native/LibManor/UnityImport.cs");
  const flow = imports.slice(imports.indexOf("private async Task UnitySetImport("),
    imports.indexOf("private async Task<ImportNavigation> InspectAndDeliver("));
  assert.match(dialog, /ClearPlan\(\);[\s\S]*await session\.Load\(index\)[\s\S]*SetPackageList\(dialog, set, ready\.Selection/);
  assert.match(dialog, /PrimaryButtonClick[\s\S]*loading \|\| session\.Ready == null \|\| candidates\.Child == null/);
  assert.match(dialog, /dialog\.Closed[\s\S]*session\.CancelPending\(\)/);
  assert.doesNotMatch(flow, /await UnityTarget\(/);
  assert.match(flow, /await AwaitUnityPreparation\(owner, session\.StillCurrent\(\)[\s\S]*?if \(check\.Back\) continue;\s*if \(check\.Stopped\) return;[\s\S]*?if \(!current\)[\s\S]*continue;[\s\S]*await InspectAndDeliver\(/);
  assert.match(flow, /ready\.Window\?\.Target[\s\S]*allowDirect: ready\.Window != null/);
  assert.match(flow, /ImportNavigation\.Refresh[\s\S]*UnitySetPicker\(/);
});

test("WinUI keeps the set creation routes in 2.x order and provides the saved avatar picker", () => {
  const page = read("src/pages/AssetSetsPage.tsx");
  const native = read("native/LibManor/SetPages.cs");
  const review = read("native/LibManor/SavedAvatarReview.cs");
  const names = ["保存済みアバターから", "Unity から作成", "新規セット"];
  const positions = names.map(label => page.indexOf(`<span>${label}</span>`));
  assert.ok(positions[0] >= 0 && positions[0] < positions[1] && positions[1] < positions[2]);
  for (const label of names) assert.ok(native.includes(label));
  assert.match(native, /actions.Children.Add\(saved\)[\s\S]*actions.Children.Add\(showGuide\)[\s\S]*actions.Children.Add\(createButton\)/);
  assert.match(review, /対象アバターを検索/);
  assert.match(review, /Choice\(null, "汎用"\)/);
  assert.match(review, /savedAvatarDismiss/);
});

const explorerTemplates = () => [...xaml.matchAll(/<DataTemplate\b[^>]*x:Key="(?:Row|Tile)"[^>]*x:DataType="local:AssetRow"[^>]*>([\s\S]*?)<\/DataTemplate>/g)];
const controls = text => [...text.matchAll(/<(?:Button|ComboBox|CheckBox)\b[^>]*?\bx:Name="([^"]+)"/g)].map(m => m[1]);
const contents = text => [...text.matchAll(/<ComboBoxItem Content="([^"]+)"/g)].map(m => m[1]);

test("WinUI keeps 2.x browse controls in place while the selection strip opens", () => {
  const bars = [...xaml.matchAll(/<local:CommandStrip\b[^>]*>([\s\S]*?)<\/local:CommandStrip>/g)];
  const primary = bars.find(m => m[0].includes('x:Name="Actions"'))[1];
  assert.deepEqual(controls(primary), ["ImportButton", "SortBy", "ListMode", "GridMode", "Filters", "Pin", "DetailsButton", "AutoShow"]);
  const sort = assetPage.match(/<select aria-label="並べ替え"[^>]*>([\s\S]*?)<\/select>/)[1];
  assert.deepEqual(contents(primary), [...sort.matchAll(/<option [^>]*>([^<]+)</g)].map(m => m[1]));
  const selected = bars.find(m => m[0].includes('x:Name="AddSelection"'))[1];
  assert.deepEqual(controls(selected), ["AddSelection", "DownloadSelection", "EditSelection", "ClearSelection"]);
  const labels = [...assetPage.split('className="asset-selection"')[1].split("</div>")[1].matchAll(/>([^<>]+)<\/button>/g)].map(m => m[1]);
  assert.deepEqual(labels, ["セットに追加", "ダウンロード", "分類", "選択解除"]);
  for (const label of labels) assert.ok(selected.includes('"' + label + '"'), label);
});

test("WinUI list and grid use the 2.x edit-only set action and the same product action order", () => {
  const quick = read("src/components/AssetSetActions.tsx").split("function ProductSetQuickAction")[1];
  assert.ok(quick.includes("if (!controller?.editing) return null"));
  const templates = explorerTemplates();
  assert.equal(templates.length, 2);
  for (const [, template] of templates) {
    const actions = [...template.matchAll(/<Button\b[^>]*RowAction\}"[^>]*Click="([^"]+)"[^>]*>/g)];
    assert.deepEqual(actions.map(m => m[1]), ["QuickAddRow", "PreviewRow", "BoothRow", "RowActions"]);
    assert.match(actions[0][0], /Visibility="\{x:Bind ShowQuick,Mode=OneWay\}"/);
    assert.match(actions[0][0], /AutomationProperties.Name="\{x:Bind QuickHint,Mode=OneWay\}"/);
  }
});

test("Explorer restores the visible product across view modes, history and panel close", () => {
  const page = read("native/LibManor/MainPage.xaml.cs");
  const position = read("native/LibManor/ExplorerPosition.cs");
  const routes = read("native/LibManor/Routes.cs");
  const mode = page.split("private void SwitchMode(")[1].split("private void Choose(")[0];
  assert.match(mode, /CapturePosition\(\)[\s\S]*grid = ReferenceEquals[\s\S]*DisplayRows\(position\)/);
  assert.doesNotMatch(mode, /FocusRow|workspace.Selected/);
  assert.match(routes, /RestoreSelection\(entry.Selected, entry.SelectionAnchor\)/);
  assert.match(routes, /Refresh\(entry\.Position, deferred && entry\.Offset > 0 \? entry\.Offset : null,\s*restoredSetRow: entry\.Product\?\.SetLocation != null \? entry\.Product : null\)/);
  assert.match(routes, /FocusRow\(id, center: true\)/);
  assert.match(position, /anchor\?\.Resolve\(rows.Count/);
  assert.match(position, /list != ActiveList \|\| rows != source/);
  assert.match(position, /PointerWheelChangedEvent/);
  assert.match(position, /PointerPressedEvent/);
  assert.match(position, /timer != positionTimer/);
  assert.match(position, /pendingPosition \?\? settledTiles/);
  // Focus can keep a virtualized container alive offscreen during a resize.
  const realize = position.indexOf("top >= viewport || top + height <= 0");
  const track = position.indexOf("index / explorerColumns.Columns * wrap.ItemHeight");
  const measured = position.indexOf("offsetNow + top - target");
  assert.ok(realize >= 0 && realize < track && track < measured);
  assert.match(position.slice(track, measured), /scroll.ChangeView\(null, Math.Clamp\(track - at/);
  assert.match(read("native/LibManor/PanelTabs.cs"), /RestorePosition\(position with \{ Focus = returnToRow \}\)/);
  const keys = read("native/LibManor/Interactions.cs");
  assert.doesNotMatch(keys, /CloseDetails\(sender, e\);[^\n]*FocusRow/);
  assert.match(keys, /pendingFocus \?\? row\?\.Item.Id/);
});

test("Worlds opens the genre browser and keeps management and file actions available", () => {
  const react = read("src/components/GenreBrowser.tsx");
  const card = xaml.split('x:Key="ProductCard"')[1].split("</DataTemplate>")[0];
  const world = read("native/LibManor/WorldBrowser.cs");
  assert.match(react, /selectable=\{previewOpen\}/);
  assert.match(world, /Screen.Worlds && !manageWorlds/);
  assert.ok(world.includes("!WorldCards || !ProductPreviewActive || e.ClickedItem"));
  assert.match(xaml, /x:Name="WorldList"[^>]+SelectionMode="None"/);
  for (const label of ["商品名・ショップ名で絞り込み", "プレビュー"]) {
    assert.ok(react.includes(label) && xaml.includes(label));
  }
  assert.equal(xaml.match(/Click="ChangeWorldView"/g).length, 2);
  assert.deepEqual([...card.matchAll(/<Button\b[^>]*Click="([^"]+)"/g)].map(m => m[1]),
    ["OpenRowStatus", "QuickAddRow", "PreviewRow", "BoothRow", "RowActions"]);
  const product = read("native/LibManor/ProductCards.cs");
  assert.match(card, /Visibility="\{x:Bind ShowPreview\}"/);
  assert.match(card, /DataContextChanged="CardBodyChanged"/);
  assert.match(product, /BindCardBody\(body, e.NewValue as AssetRow\)/);
  assert.match(product, /CardFiles\(item, row.SearchMatch\)/);
  assert.match(product, /item.Variations/);
  assert.match(product, /!item.IsAdult/);
  assert.match(world, /workspace.NextPreviewId/);
});

test("WinUI keeps the extension state with the navigation footer and the React column breakpoints", () => {
  const footer = xaml.split("<NavigationView.FooterMenuItems>")[1].split("</NavigationView.FooterMenuItems>")[0];
  assert.deepEqual(controls(footer), ["ConnectionButton"]);
  assert.match(footer, /x:Name="RailVersion"/);
  const nav = read("native/LibManor/Navigation.cs");
  assert.match(nav, /FooterMenuItems\.Insert\(Rail\.FooterMenuItems\.IndexOf\(RailFooterItem\), item\)/);
  assert.doesNotMatch(nav, /FooterMenuItems\.(?:Clear\(|Remove\(RailFooterItem)/);
  assert.match(nav, /if \(rebuildFooter\)[\s\S]*?Entry\("ダウンロード"[\s\S]*?footerSettings = Entry\("設定"[\s\S]*?else destinations\[new\(Screen.Settings\)\]/);
  const layout = read("native/LibManor/ShellLayout.cs");
  const css = read("src/assetExplorer.css");
  for (const cap of [540, 730]) {
    assert.ok(css.includes("@container explorer (max-width: " + cap + "px)"));
    assert.ok(layout.includes("> " + cap + " =>"));
  }
});

test("WinUI has a direct Unity action alongside the original preview and file routes", () => {
  const templates = explorerTemplates();
  assert.equal(templates.length, 2);
  for (const [, template] of templates) {
    assert.match(template, /Click="OpenRowFiles"[^>]*Visibility="\{x:Bind ShowFiles,Mode=OneWay\}"[^>]*AutomationProperties.Name="\{x:Bind FileHint,Mode=OneWay\}"/);
    assert.match(template, /Loaded="WatchFileStatus"/);
    assert.match(template, /Click="PreviewRow"/);
  }
  const shortcuts = read("native/LibManor/QuickFiles.cs");
  assert.match(shortcuts, /RunFileShortcut\(row.Item, null, true\)/);
  assert.match(shortcuts, /await UnityImport\(id, selected.Text\("path"\), selected.Text\("stamp"\)/);
  assert.doesNotMatch(shortcuts, /"launch"|SelectProduct\(|ShowPanelProduct\(/);
  assert.match(read("native/LibManor/WorldFiles.cs"), /FileShortcut\(item, name\)/);
  assert.match(read("native/LibManor/SearchPage.cs"), /SearchMatch = m/);
  const panel = read("native/LibManor/PanelFiles.cs");
  assert.match(panel, /BrowseUnityButton\(place\.Source\?\.Product, place\.DiskPath, place\.Source, inner, menu,\s*place\.Origin, place\.LibrarySource\)/);
  assert.match(panel, /BrowseUnityButton\(archive\?\.Product, place\.DiskPath, archive, origin: place\.Origin,\s*librarySource: place\.LibrarySource, results: CurrentResults\)/);
  assert.match(read("native/LibManor/AvatarDetailView.cs"), /AvatarFiles\(item\)/);
  assert.match(read("native/LibManor/SetDetailPage.cs"), /FileShortcut\(item, setFiles: setFiles\)/);
});

test("explorer filename hits keep the same action in list, grid and product menus", () => {
  const native = name => read("native/LibManor/" + name + ".cs");
  const [list, grid] = explorerTemplates().map(([, template]) => template);
  assert.match(list, /Text="\{x:Bind MatchCaption,Mode=OneWay\}"/);
  assert.match(grid, /Text="\{x:Bind TileSubtitle,Mode=OneWay\}"/);
  assert.match(read("native/LibManor/AssetRow.cs"), /TileSubtitle => ShowMatch == Visibility.Collapsed \? Shop : MatchCaption \+ "　" \+ Shop/);
  assert.match(native("ExplorerRows"), /create\(item, ExplorerEntry.From\(workspace.MatchFor\(item\)\)\)/);
  assert.match(native("MainPage.xaml"), /AssetRow Create\(Asset item, ExplorerEntry\[\] entries\)[\s\S]*?Entries = entries/);
  assert.match(native("MainPage.xaml"), /一致したファイル・フォルダー \{matched\}件/);
  const quick = native("QuickFiles");
  assert.match(quick, /row.Entries is \[var entry\] && !row.ChooseEdition\) OpenMatchedEntry\(row.Item, entry, row.CanUnity\)[\s\S]*?AddMatchingEntries\(menu, row.Item, row.Entries\)[\s\S]*?else if \(row.CanUnity\) RunFileShortcut\(row.Item, null, true\)/);
  assert.match(quick, /ShowProductFile\(item, entry.Name, FileMenuSource.Folder\)[\s\S]*?else RunFileShortcut\(item, entry.Name, unity\)/);
  assert.match(quick, /ShowProductFile\(item, name, kind, revealSelection: true\)/);
  assert.match(native("ProductMenu"), /useSelection \? workspace.MatchFor\(item\) : fileMatch[\s\S]*?ReferenceEquals\(match\?\.Asset, item\) \? ExplorerEntry.From\(match\)[\s\S]*?AddMatchingEntries\(menu, item, entries, context: true\)/);
  assert.match(native("RemoteItems"), /ProbeRemote: true[\s\S]*?row.SetRemote, row.RemoteFilter/);
  assert.match(native("AssetRow"), /ExplorerEntry\.RemoteNames\(Item, Entries, MainPage.UnityMenuName\)/);
});

test("WinUI file actions use the registered path and keep inspection independent of the Unity handoff", () => {
  const panel = read("native/LibManor/PanelFiles.cs");
  const model = read("native/LibManor/PanelFilesModel.cs");
  const inspection = read("native/LibManor/FileInspection.cs");
  assert.match(panel, /product = entry\.UnityProduct/);
  assert.match(model, /f\.Text\(key\) == path\).Take\(2\).ToArray\(\) is \[var file\]/);
  assert.match(model, /ProjectTransfer\.IsRemoteSource\(file\)[\s\S]*?file\.Flag\("canUnityOpen"\)/);
  assert.match(model, /expected == null \|\| expected == current/);
  assert.match(panel, /remote == null \? await Request\("files", id\)[\s\S]*?"remoteFiles"[\s\S]*?FilePanelSource.Resolve\(id, path, choices, expected\)/);
  assert.match(panel, /UnityImport\(id, path, match.Text\(remote == null \? "stamp" : "remoteStamp"\), selected,[\s\S]*?ProjectTransfer.RemoteSelection\(match, remote\)/);
  assert.match(panel, /var button = FileLink\("Unityで開く"\);[\s\S]*?ActionItem\(menu, "Unityで開く", Open\);\s*button\.Click \+= \(_, _\) => Open\(\)/);
  assert.match(panel, /ActionItem\(menu, "静的検査の詳細を見る"/);
  assert.match(read("native/LibManor/LiveFiles.cs"), /BrowseSavedArchive\(id, file, config.Text\("remote"\), archiveOrigin\)/);
  assert.match(panel, /targets = inspectable \? matches\.Where/);
  assert.match(panel, /InspectVisibleFiles\(visible\)/);
  assert.match(inspection, /"inspectionSummaries"/);
  assert.match(inspection, /"inspectionDetails"/);
  assert.match(inspection, /比較元からの変更/);
  assert.match(inspection, /host\.CancelInspection\(active\)/);
  assert.doesNotMatch(inspection, /"launch"|UnityImport\(/);
});

test("file tab submissions bind a registered archive before reading it and preserve a scoped refresh", () => {
  const panel = read("native/LibManor/PanelFiles.cs");
  const find = panel.slice(panel.indexOf("async Task<FilePanelSource?> FindArchiveSource"), panel.indexOf("void Go(FilePlace?"));
  assert.match(find, /WithinInspectionRoots\(diskPath, config\)[\s\S]*?"directory"[\s\S]*?FilePanelSource\.ArchiveHint[\s\S]*?FilePanelSource\.FromHint/);
  assert.doesNotMatch(find, /UnityImport\(|"packages"|"launch"|OpenLocal|Process\.Start/);
  assert.match(panel, /FilePlace\.Submitted\(path\.Text, session\.ShowProducts \? null : history\.Current\), reload: true/);
  assert.match(panel, /reload && target\.Source is [^\n]*expected[\s\S]*?await ResolvePanelFile\(expected\.Product, target\.DiskPath, expected\)/);
  assert.match(panel, /var match = await ResolvePanelFile\(id, path, expected\)[\s\S]*?await UnityImport\(id, path/);
  assert.match(panel, /VirtualKey\.Escape[\s\S]*?RestorePath\(\)[\s\S]*?folder\.Visibility = If\(!loading && !failed && !session\.ShowProducts\)/);
  assert.match(panel, /reload && target\.CanLookUpArchive[\s\S]*?await FindArchiveSource[\s\S]*?"zipEntries"[\s\S]*?bound\.DiskPath != next\.Text\("path"\)[\s\S]*?history\.Commit/);
  assert.match(panel, /trail\.Take\(start\)[\s\S]*?go\(target, null\)[\s\S]*?trail\.Skip\(start\)/);
});

test("list and grid status open only the clicked product's editions without selecting or sending", () => {
  for (const [, template] of explorerTemplates()) {
    assert.match(template, /Click="OpenRowStatus" Loaded="WatchFileStatus"[\s\S]*?StatusHint,Mode=OneWay/);
    assert.match(template, /Click="OpenRowFiles"/);
  }
  const quick = read("native/LibManor/QuickFiles.cs");
  const action = quick.split("void OpenRowStatus")[1].split("\n    }")[0];
  assert.match(action, /CurrentFileRow\(row\)[\s\S]*?pendingPreview = null[\s\S]*?FileActions\(row\.Item\.Id, row\.Item\.Title, explorer: row\)/);
  assert.doesNotMatch(action, /SelectProduct|OpenProductFiles|UnityImport|SelectedIds|PanelLauncher|ShowPanel/);
  const files = read("native/LibManor/LiveFiles.cs");
  assert.match(files, /ExplorerEntry\.ForStatus\(files, explorer.Item.FolderNames, explorer.Entries\)/);
  assert.match(files, /selectedOrigin = origin\?\.Narrow\(file.Text\("file"\)\)[\s\S]*?UnityImport\(id, file.Text\("path"\), file.Text\("stamp"\)[\s\S]*?canChooseSource: true, origin: selectedOrigin/);
  assert.match(files, /back = result == ImportNavigation.Back[\s\S]*?selected = null;[\s\S]*?await dialog.ShowAsync\(\)[\s\S]*?while \(back\)/);
  const chooser = read("native/LibManor/FileActionList.cs");
  assert.match(chooser, /query\.WatchFilter\(\)[\s\S]*?input\.Text\.Trim\(\)[\s\S]*?FileActionFilter\.Matches\(file, term, filter\)/);
  assert.match(chooser, /FileActionScope.All[\s\S]*?FileActionFilter.MatchesName\(name, term\)/);
  assert.match(chooser, /ShowProductFile\(item, name, FileMenuSource.Folder, revealSelection: reveal\)/);
  assert.doesNotMatch(chooser, /Host\.Send|FileChoices\(|UnityImport\(|CopyFile\(|DownloadSelectedFile\(/);
});

test("WinUI opens remote editions without copying and rechecks them before review", () => {
  const quick = read("native/LibManor/QuickFiles.cs");
  const files = read("native/LibManor/LiveFiles.cs");
  const flow = read("native/LibManor/UnityImport.cs");
  const hints = read("native/LibManor/RemoteItems.cs");
  assert.match(quick, /sources = ProjectTransfer\.Sources\(files\)[\s\S]*?scope\.NeedsRemote\(files\)[\s\S]*?ProjectTransfer\.RemoteSources\(files\)/);
  assert.match(quick, /UnityImport\(id, file\.Text\("remotePath"\), file\.Text\("remoteStamp"\)/);
  assert.match(files, /AddAction\("Unityで開く", button => pickUnity\?\.Invoke\(file, false, button\) \?\? OpenRemoteFile\(id, title, file, config, origin: origin\)\)/);
  assert.match(files, /await OpenRemoteFile\(id, title, file, config, canChooseSource: true, origin: selectedOrigin, launch: launch\)/);
  assert.match(flow, /listing\["remoteSource"\][\s\S]*?inspect\["remoteSource"\]/);
  assert.doesNotMatch(quick, /"pull"|CopyFile\(/);
  assert.match(hints, /InView\(p\.Key\)[\s\S]*?Take\(16\)/);
  assert.match(hints, /generation != remoteGeneration/);
  assert.match(hints, /UnityFiles\?\.Overlaps\(item.Filter\)/);
  for (const page of ["SetDetailPage", "PanelSets"])
    assert.match(read("native/LibManor/" + page + ".cs"), /CanOfferFileShortcut\(/);
  assert.match(read("native/LibManor/ProjectSuggestions.cs"), /TrackRemoteItem\(commands, id, Availability, origin.Hit\?\.Names\)/);
});

test("background remote checks retain the bound shortcut and only redraw changed availability", () => {
  const hints = read("native/LibManor/RemoteItems.cs");
  const binding = hints.slice(hints.indexOf("record RemoteItem("), hints.indexOf("record RemoteHint("));
  const batch = hints.slice(hints.indexOf("private async Task ReadRemoteBatch("));
  assert.match(binding, /if \(retry \|\| displayed is null or "offline"\) Update\("pending"\)/);
  assert.match(binding, /displayed == status && displayedMissing == confirmedMissing[\s\S]*?displayedFiles\?\.SetEquals\(files\)[\s\S]*?return;[\s\S]*?Render\(status, confirmedMissing\)/);
  assert.match(hints, /item\.Checking\(retry: true\)/);
  assert.match(batch, /item\.Checking\(\);[\s\S]*?await host\.Send/);
  assert.doesNotMatch(batch, /Update\("pending"\)|\.Render\(/);
  const row = read("native/LibManor/AssetRow.cs");
  const change = row.slice(row.indexOf("internal void SetRemote("), row.indexOf("public ExplorerColumns Columns"));
  assert.match(change, /remote == status && RequiresMissingHint == confirmedMissing\) return;/);
  for (const key of ["Status", "ShowFiles", "FileCaption", "FileHint"])
    assert.ok(change.includes("if (before." + key + " != " + key + ")"), key);
});

test("remote displays do not transfer to recycled rows, another host or an unverified edition", () => {
  const hints = read("native/LibManor/RemoteItems.cs");
  assert.match(hints, /ReferenceEquals\(owner\.Host, client\.Host\)[\s\S]*?\? owner\.Library : null/);
  assert.match(hints, /remoteOwner = \(host, workspace\.State\);[\s\S]*?remoteViews\.Clear\(\);[\s\S]*?remoteHints\.Clear\(\);[\s\S]*?remoteGeneration\+\+/);
  assert.match(hints, /DataContextChanged \+= Recycled[\s\S]*?remoteViews\.Remove\(text\)[\s\S]*?row\.SetRemote, row\.RemoteFilter/);
  assert.match(hints, /remoteViews\[element\] = new\(id, update, filter\);[\s\S]*?cached\.AppliesTo\(item\)/);
  assert.match(hints, /Until > Environment\.TickCount64 &&[\s\S]*?item\.Filter == null \|\| UnityFiles != null/);
  assert.match(hints, /UnityFiles\?\.Overlaps\(item\.Filter\) != true;[\s\S]*?otherEdition \? "missing" : Status/);
  assert.match(hints, /await host\.Send[\s\S]*?client\.Host != host \|\| generation != remoteGeneration \|\|[\s\S]*?!ReferenceEquals\(hintLibrary, workspace\.State\)\) return;[\s\S]*?remoteHints\[id\] =/);
});

test("project search keeps the destination and package filter on installed, suggested and remote rows", () => {
  const native = name => read("native/LibManor/" + name + ".cs");
  const installed = native("LiveProjects"), suggestions = native("ProjectSuggestions");
  assert.match(installed, /ProjectMatch.Read\(data, shops, assets\)/);
  assert.match(installed, /new ProjectImport\(project, row.MatchFiles\(view.Query\)\)[\s\S]*?ProjectFileButtons\(commands, origin/);
  assert.match(suggestions, /new ProjectImport\(project, hit.Row.MatchFiles\(view.SuggestionQuery\)\)[\s\S]*?ProjectFileButtons\(commands, origin/);
  assert.match(suggestions, /if \(origin.Unresolved\) return null;[\s\S]*?if \(!current\(\)\) return;\s*await OpenProductFiles\(id, name, unity: unity, origin: origin,[\s\S]*?ProjectShortcut\(asset, origin\)/);
  const quick = native("QuickFiles"), files = native("LiveFiles");
  assert.match(quick, /origin.Files\(files\)[\s\S]*?origin.Files\(current\)[\s\S]*?selectedOrigin = origin\?\.Narrow\(selected.Text\("file"\)\)[\s\S]*?OpenRemoteFile\(id, title, selected, remote, chooseSource, selectedOrigin, launch, packageQuery,\s*choices\[chosen\].ReviewArchive\)/);
  assert.match(files, /LiveFileLine\(id, title, file, config, null, Choose, origin, PickUnity, launch,\s*openSetup:/);
  assert.match(files, /UnityImport\(id, path, stamp, origin: origin,\s*edition: FileEdition.From\(title, file\)\)/);
  assert.match(files, /CopyFile\(id, file, false, config, origin\)/);
  const flow = native("UnityImport");
  assert.match(flow, /packages = origin.Packages\(packages\)[\s\S]*?if \(project != null\) request\["projectId"\] = project.Id;[\s\S]*?UnityTarget\(launch, Discover,/);
  assert.match(native("UnityTargetPicker"), /launch.Project is \{ \} expected[\s\S]*?ProjectTarget\(expected,/);
  assert.match(flow, /launch.ScopeInspection\(command, target, useAssociation\)[\s\S]*?launch.CheckReview\(review\)[\s\S]*?ProjectTransfer.CanDeliverDirectly/);
  assert.match(flow, /launch.Choose\(project\)[\s\S]*?choose: ChooseProject[\s\S]*?return ImportNavigation.Refresh;/);
  assert.match(flow, /ImportNavigation.Refresh or ImportNavigation.DestinationChanged[\s\S]*?revisitTarget = true;[\s\S]*?continue;/);
  const target = native("UnityImportProjects");
  assert.match(target, /UnityDestination.ProjectWindow\(data, expected\)[\s\S]*?ImportProjectOptions\(null, null, dialog, expected, choose: _ => status.Visibility = Visibility.Collapsed\)/);
  assert.match(target, /choose\?\.Invoke\(project\)[\s\S]*?await Candidates\(\)[\s\S]*?Request\("projectOpen"/);
  assert.doesNotMatch(target, /\["op"\] = "(?:inspect|launch)"|useAssociation/);
  assert.match(target, /if \(expected != null\) request\["projectId"\] = expected.Id/);
});

test("project destination status is read-only and a transfer checks the folder again", () => {
  const project = read("native/LibManor/LiveProjects.cs");
  const check = project.slice(project.indexOf("async Task CheckDestination()"), project.indexOf("async Task RefreshContents("));
  assert.match(project, /LiveButton\("渡す先を確認",.*CheckDestination/);
  assert.match(check, /"instances".*includeProjects.*projectId.*project\.Id/);
  assert.match(check, /panel\.IsLoaded[\s\S]*?UnityDestination.ProjectStatusMessage/);
  assert.doesNotMatch(check, /includeLaunchProjects|projectOpen|UnityImport|"(?:inspect|launch)"/);
  const commands = read("src-tauri/src/commands.rs");
  assert.match(commands, /project_destination\([\s\S]*?unity_project_process::verify/);
  assert.match(commands, /project_scoped: true[\s\S]*?Self::capture\(app, LaunchMode::Unity, target, expected\)/);
  assert.match(commands, /batch\.verify\(indices\[i\]\)\?;\s*self\.confirm\(app\)\?;/);
});

test("WinUI keeps the file choice on the set row and scopes the Unity shortcuts to that section", () => {
  const react = read("src/pages/AssetSetsPage.tsx");
  const editor = read("native/LibManor/SetFileEditor.cs");
  for (const label of ["ファイル指定", "使用ファイルを任意で記録", "指定を解除"]) {
    assert.ok(react.includes(label) && editor.includes(label), label);
  }
  for (const page of ["SetDetailPage", "PanelSets"]) {
    const source = read("native/LibManor/" + page + ".cs");
    assert.match(source, /set\.FilesFor\(folderId, id\)/);
    assert.match(source, /LibrarySearch\.SetFiles\.Capture\(set, folderId, item\)[\s\S]*?FileShortcut\(item, .*setFiles: setFiles\)/);
  }
  assert.match(editor, /SetProductFilesAsync\(set, folderId, id,/);
  assert.doesNotMatch(editor, /"launch"|ShowPanelProduct\(/);
});

test("project candidates and installed results expose scoped file actions even without a query", () => {
  const suggested = read("native/LibManor/ProjectSuggestions.cs");
  const installed = read("native/LibManor/LiveProjects.cs");
  const rows = read("native/LibManor/ProjectFileRows.cs");
  assert.match(read("src/pages/ProjectDetailPage.tsx"), /shownSuggestionItems\.map[\s\S]*?<ItemCard/);
  assert.match(suggested, /ProjectFileRows\(hit.Asset, origin, ProjectScan.Read\(data\), product, Recheck\)/);
  assert.match(installed, /if \(asset != null && !origin.Unresolved\)\s*target.Children.Add\(ProjectFileRows\(asset, origin, state, product, Recheck\)/);
  assert.match(rows, /origin.Hit == null && item.FolderNames.Length > 0[\s\S]*?WorldFileLine\(item, name, "登録フォルダ", null\)/);
  assert.match(suggested, /ExplorerEntry.SavedUnity\(asset, UnityMenuName, recorded: origin.Hit\?\.Names\)/);
  assert.match(suggested, /view.SuggestionLimit \+= 30[\s\S]*?query\.WatchFilter\([\s\S]*?view.SuggestionLimit = 30/);
  assert.match(rows, /!row.File.IsEdition && remote\?\.Contains[\s\S]*?remaining.Where\(r => !r.File.IsEdition\)[\s\S]*?TrackRemoteItem\(missing, item.Id, Render, probeNames\)/);
  assert.match(rows, /selected = file.IsEdition \? origin.Narrow\(name, file\) : origin.Narrow\(name\)[\s\S]*?origin: selected,[\s\S]*?ProjectShortcut\(item, origin, name, source\)/);
  assert.match(rows, /scope.CheckProject[\s\S]*?ProjectTransfer.IsRemoteSource\(one\)[\s\S]*?CopyFile\(item.Id, one, false, config, selected\)/);
  assert.doesNotMatch(rows, /RunFileShortcut|\bUnityImport\(|"launch"|"projectOpen"/);
});

test("WinUI keeps ZIP paths attached to the inspection index across severity sorting and delivery", () => {
  const flow = read("native/LibManor/UnityImport.cs");
  const review = read("native/LibManor/PackageReview.cs");
  assert.match(flow, /new UnityFileReview\(canChooseEntry \|\| canChooseSource, pick.HadChoice, kind == "zip" \? entries : null\)/);
  assert.match(review, /OrderBy\(i => InspectionDisplay.Order\(reports\[i\]\)\)[\s\S]*?fileReview\?\.Entry\(i, expected\)[\s\S]*?"書庫内　" \+ archivePath/);
  assert.match(flow, /selected\.Select\(index => new TransferItem\(reports\[index\][\s\S]*?fileReview\?\.Entry\(index, reports.Length\)/);
  assert.match(flow, /ArchivePath \?\? InspectionDisplay.Label[\s\S]*?items\[i\]\.Label/);
});

test("WinUI returns to the previous picker without keeping the old inspection or authorization", () => {
  const flow = read("native/LibManor/UnityImport.cs");
  const picker = read("native/LibManor/UnityArchivePicker.cs");
  const review = read("native/LibManor/PackageReview.cs");
  assert.match(picker, /selection\.SetVisible\(true\)/);
  assert.match(picker, /selection\.SetVisible\(false\)/);
  assert.match(picker, /selection\.HiddenCount/);
  assert.match(picker, /selection\.ShowSelected\(filterState\.SelectedOnly\)/);
  assert.match(picker, /filter\.IsEnabled = !selection\.SelectedOnly/);
  assert.match(picker, /selection\.ShowSelected\(selectedOnly\.IsChecked == true\)/);
  assert.match(flow, /if \(canChooseEntry && !revisitTarget\)[\s\S]*?await PickUnityArchive/);
  assert.match(flow, /previous: chosen,[\s\S]*?filterState: filter/);
  assert.match(review, /if \(canBack\) dialog\.SecondaryButtonText = "戻る"/);
  assert.match(flow, /await ChooseInspectedPackages[\s\S]*?if \(choice\.Navigation is \{ \} navigation\) return navigation;[\s\S]*?finally\s*\{\s*if \(!finished\)[\s\S]*?"cancelReview"/);
  assert.match(review, /fileReview\?\.OfferFileShortcut == true[\s\S]*?ファイルを選び直す[\s\S]*?reselect = true;[\s\S]*?dialog\.Hide\(\)/);
  assert.match(review, /reselect \? ImportNavigation\.ReselectFiles :\s*result == ContentDialogResult.Secondary \? ImportNavigation.Back : null/);
  assert.match(review, /Navigation\(await dialog.ShowAsync\(\)\)[\s\S]*?Navigation\(result\)/);
  assert.match(flow, /if \(back\) return fileReview\?\.HasFilePicker == true \? ImportNavigation\.ReselectFiles : ImportNavigation\.Back/);
  assert.match(review, /ProjectTransfer\.InitiallyChecked\(item\) &&\s*\(!bundled\.ContainsKey\(i\) \|\| ExplicitlyIncluded\(i\)\)/);
  assert.doesNotMatch(picker, /"launch"|OpenLocal|Process\.Start/);
});

test("Unity source filtering keeps the host identity, including a single available edition of a shared name", () => {
  const flow = read("native/LibManor/QuickFiles.cs");
  const picker = read("native/LibManor/UnitySourcePicker.cs");
  assert.match(flow, /current\.Select\(Identity\)\.SequenceEqual\(files\.Select\(Identity\)\)/);
  assert.match(flow, /UnitySourceChoice\.From\(files, sources, origin\?\.Hit, id, listing\)[\s\S]*?choices\[0\]\.SharedName[\s\S]*?await PickUnityFile[\s\S]*?var selected = sources\[chosen\]/);
  assert.match(picker, /choices\.Where\(c => c\.Matches\(search\)\)/);
  assert.match(picker, /matches\.Where\(c => c\.AtLocation\(state\.RemoteOnly\)\)/);
  assert.match(picker, /if \(mixed\)[\s\S]*AddLocation\(false, "ローカル"\)[\s\S]*AddLocation\(true, "リモート"\)/);
  assert.match(picker, /query\.WatchFilter\([\s\S]*if \(input\.Composing\) return;[\s\S]*VirtualKey\.Down[\s\S]*VirtualKey\.Escape[\s\S]*ClearFilters\(\)/);
  assert.match(picker, /dialog\.Opened \+= [^\n]*previous\?\.Focus\(FocusState\.Keyboard\)/);
  assert.match(picker, /selected = state\.Previous = choice\.Index/);
  assert.match(picker, /state\.Offset = list\.VerticalOffset/);
  assert.match(picker, /list\.ChangeView\(null, state\.Offset/);
  assert.doesNotMatch(picker, /Host\.Send|UnityImport\(|"launch"|OpenLocal|Process\.Start/);
});

test("back preserves only an unchanged, scoped archive's picker state during this import", () => {
  const flow = read("native/LibManor/UnityImport.cs");
  const picker = read("native/LibManor/UnityArchivePicker.cs");
  assert.match(picker, /canBack && result == ContentDialogResult.Secondary[^]*?filterState.Checked = selection.Chosen\(\);\s*return \[-1\]/);
  assert.match(flow, /await owner.Send\(listing\)[^]*?data.Text\("stamp"\) == stamp[^]*?launch.Archives.Take\(page, packages\)[^]*?chosen = restored.Checked;[^]*?await PickUnityArchive[^]*?launch.Archives.Save\(page, packages, filter\);\s*return ImportNavigation.Back/);
});

test("only an explicit shortcut picks an indexed entry after a fresh listing and requires review", () => {
  const quick = read("native/LibManor/QuickFiles.cs");
  const picker = read("native/LibManor/UnitySourcePicker.cs");
  const flow = read("native/LibManor/UnityImport.cs");
  assert.match(quick, /previewEntries = unity && name == null && update == null/);
  assert.match(quick, /choices\[chosen\].Preview\(new LibrarySearch\(filter.Query\)\).Query[\s\S]*?FileEdition.From\(title, selected\), packageQuery: packageQuery/);
  assert.match(picker, /preview = choice.Preview\(search\)[\s\S]*?InspectorNote\(preview.Summary\)/);
  assert.match(picker, /state.ShortcutEntry = null;[^]*?row.Click \+= .*Choose\(null\)[^]*?choice.CanPickEntry && choice.SingleEntry\(search\)[^]*?LiveButton\("Unityで開く", \(\) => Choose\(entry\)\)/);
  assert.match(quick, /entryName: filter.ShortcutEntry, allowDirect: filter.ShortcutEntry == null/);
  assert.match(flow, /data.Text\("stamp"\) != stamp[^]*?!UnityArchiveSelection.ConfirmsEntry\(packages, packageQuery, entryName\)[^]*?return ImportNavigation.PreviewChanged;[^]*?throw new InvalidOperationException[^]*?DirectEntry\(data, entryName\)/);
  assert.match(flow, /if \(packageQuery.Length > 0 && entryName == null\)[\s\S]*?!choices.Any\(c => search.Matches\(c.Label\)\)[\s\S]*?throw new InvalidOperationException[\s\S]*?direct = -1;[\s\S]*?new UnityFileFilter \{ Query = packageQuery \}/);
  assert.doesNotMatch(flow, /packageEntries|\["entry"\] = packageQuery/);
});

test("the source picker can expand an indexed ZIP and review any visible unique package in place", () => {
  const picker = read("native/LibManor/UnitySourcePicker.cs");
  const quick = read("native/LibManor/QuickFiles.cs");
  const source = read("native/LibManor/UnitySourceChoice.cs");
  assert.match(picker, /limit = state.PackageLimit\(choice.Index\)[^]*?actions = choice\.PreviewActions\(search, limit\)[^]*?foreach \(string path in actions\)[^]*?LiveButton\("Unityで開く", \(\) => Choose\(path\)\)[^]*?keys\.Add\(\(open, null\)\)/);
  assert.match(picker, /void Restart\(\)[^]*?state.ResetPackages\(\)[^]*?state.ShowMorePackages\(choice.Index\);\s*Draw\(\);[^]*?list.ChangeView\(null, offset, null, true\)/);
  assert.match(picker, /previousEntry = state.ShortcutEntry;[^]*?state.Previous == choice.Index && previousEntry == path\) previous = open/);
  assert.match(picker, /current != generation \|\| selected >= 0 \|\| query.Text != state.Query[^]*?state.ShortcutEntry = entry/);
  assert.match(quick, /filter.ShortcutEntry is \{ \} shortcut[^]*?packageQuery = choices\[chosen\].ShortcutQuery\(new LibrarySearch\(filter.Query\), shortcut, filter.PackageLimit\(chosen\)\)[^]*?allowDirect: filter.ShortcutEntry == null/);
  assert.match(source, /!CanPickEntry \|\| Entries.Length < 2[^]*?matches.Take\(limit\)[^]*?entry.Raw != entry.Label[^]*?Take\(2\).Count\(\) == 1/);
  assert.match(source, /PreviewActions\(search, limit\).Contains\(requested, StringComparer.Ordinal\)\) return requested;/);
});

test("a fully displayed local ZIP group can start inspection with the visible matches only", () => {
  const picker = read("native/LibManor/UnitySourcePicker.cs");
  const quick = read("native/LibManor/QuickFiles.cs");
  const flow = read("native/LibManor/UnityImport.cs");
  assert.match(picker, /bool searchable = choices.Length > 1 \|\| indexed \|\| state.Query.Length > 0;/);
  assert.match(picker, /state.PreviewBatch = null;[^]*?state.PreviewBatch = batch;/);
  const model = read("native/LibManor/UnityArchiveSelection.cs");
  assert.match(model, /!choice.CanPickBatch \|\| count is < 2 or > 256[^]*?choice.PreviewActions\(search, count\)[^]*?expected.Length != count/);
  assert.match(model, /!selected.IsSubsetOf\(visible\)[^]*?if \(Count > 0\) return new\(expected, selected.ToArray\(\)\);[^]*?visible.SequenceEqual\(expected\) \? new\(expected, null\) : null/);
  assert.match(picker, /batch.Visibility = If\(!more \|\| n > 0\);[^]*?if \(draft.Batch\(actions\) is \{ \} request\) Choose\(null, request\);[^]*?keys.Add\(\(batch, null\)\)/);
  assert.match(quick, /allowDirect: filter.ShortcutEntry == null && filter.PreviewBatch == null,\s+previewBatch: filter.PreviewBatch/);
  assert.match(flow, /packages = origin.Packages\(packages\)[^]*?if \(previewBatch != null\)[^]*?kind != "zip" \|\| remoteSource != null[^]*?SharedLocal: false[^]*?data.Text\("stamp"\) != stamp[^]*?chosen = UnityArchiveSelection.ConfirmPreviewBatch\(packages, packageQuery, previewBatch\); \}\s*catch \(InvalidOperationException\) when \(sameArchive\) \{ return ImportNavigation.PreviewChanged; \}\s*allowDirect = false;/);
  assert.match(flow, /previewBatch == null && launch.Archives.Take[^]*?bool revisitTarget = previewBatch != null && !folderConfirmed;/);
});

test("a missing result updates its own row and offers recheck in place of Unity", () => {
  const row = read("native/LibManor/AssetRow.cs");
  const quick = read("native/LibManor/QuickFiles.cs");
  const files = read("native/LibManor/LiveFiles.cs");
  assert.match(row, /Status => HasTransfer \? transfer : PendingLocalCheck != null \? "要再確認"/);
  assert.match(row, /FileCaption => PendingLocalCheck != null \? "再確認"/);
  assert.match(quick, /row\.PendingLocalCheck is \{ \} edition[\s\S]*?RecheckFile\(row.Item.Id, edition, null, null, "", localCheck: true\)[\s\S]*?else if \(row.RemoteRetry\)/);
  assert.match(files, /CurrentFileChecks\.Observe\(id, title, files\)/);
  assert.match(read("native/LibManor/WorldDownloads.cs"), /checks\.Changed \+= Review[\s\S]*?row.SetLocalCheck\(checks.ForRow\(row.Item, row.Entries\)\)[\s\S]*?checks\.Changed -= Review/);
});

test("a missing saved shortcut offers an edition-scoped recheck before any new action", () => {
  const quick = read("native/LibManor/QuickFiles.cs");
  const files = read("native/LibManor/LiveFiles.cs");
  assert.match(quick, /scope\?\.NeedsLocalReview\(files\) == true[\s\S]*?await FileActions\(id, title, files, origin: origin\);\s*return;[\s\S]*?scope\?\.CheckDirectMatch\(files\)/);
  assert.match(quick, /FileEdition\.NeedsLocalCheck\(selected\)[\s\S]*?await FileActions\(item.Id, item.Title, \[selected\]\);\s*return;[\s\S]*?ExplorerEntry.ResolveCardFile/);
  assert.match(files, /FileEdition\.NeedsLocalCheck\(file\)[\s\S]*?Add\("登録先を再確認", [^\n]*origin, launch, "", localCheck: true/);
  const recheck = files.slice(files.indexOf("private async Task RecheckFile"), files.indexOf("private async Task FileActions"));
  assert.match(recheck, /localCheck \? edition\.Resolve\(await FileChoices\(id, default\)\)[\s\S]*?if \(current is not \{ \} file\)[\s\S]*?return;[\s\S]*?await FileActions\(id, edition.Title, \[file\]/);
  assert.doesNotMatch(recheck.slice(recheck.indexOf("var current")), /Request\("scan"\)|UnityImport\(|OpenRemoteFile|DownloadSelectedFile|registerFiles/);
});

test("a changed file reopens only its fresh edition before any launch", () => {
  const flow = read("native/LibManor/UnityImport.cs");
  const files = read("native/LibManor/LiveFiles.cs");
  const early = flow.slice(0, flow.indexOf("launch.CheckReview(review)"));
  assert.equal(early.match(/ProjectTransfer\.SourceChanged\(ex.Message\)/g)?.length, 2);
  assert.doesNotMatch(flow.slice(early.length), /SourceChanged|RecheckFile|await recheck/);
  const recovery = files.slice(files.indexOf("private async Task RecheckFile"), files.indexOf("private async Task FileActions"));
  assert.match(recovery, /if \(rescan\)[\s\S]*?Request\("scan"\)[\s\S]*?ReloadLive\(\)[\s\S]*?edition.Resolve\(await FileChoices\(id, config\)\)/);
  assert.match(recovery, /FileActions\(id, edition.Title, \[file\],[\s\S]*?destination: launch/);
  assert.doesNotMatch(recovery, /UnityImport\(|"inspect"|"launch"|RunFileShortcut|OpenProductFiles/);
  assert.match(files, /Add\("保存先を再スキャン", \(\) => RecheckFile\(id, FileEdition.From\(title, file\)[^\n]*rescan: true/);
  assert.match(recovery, /liveOperation = "保存先を再スキャン"[\s\S]*?finally \{ liveOperation = previous; \}/);
  assert.match(read("native/LibManor/AvatarPages.cs"), /void ResetItemFilter\(\)[\s\S]*?pos.Reset\(\);\s*pos.OtherOffset = null;\s*pos.Top = page.VerticalOffset;[\s\S]*?search\.WatchFilter\(text =>[\s\S]*?pos.Query = text;\s*ResetItemFilter\(\);/);
});

test("archive names toggle the React-style checkbox while the one-package shortcut respects hidden checks", () => {
  const picker = read("native/LibManor/UnityArchivePicker.cs");
  const model = read("native/LibManor/UnityArchiveSelection.cs");
  assert.match(read("src/components/UnityOpenDialog.tsx"), /unity-open-choice[\s\S]*?onToggle\(item.entry\)/);
  assert.match(picker, /info = InspectorLine\(caption, size\);\s*info.IsHitTestVisible = false;[\s\S]*?new CheckBox[\s\S]*?Content = info,[\s\S]*?mark.Click[\s\S]*?selection.Check\(index, mark.IsChecked == true\)/);
  assert.match(picker, /row.Shortcut.Visibility = If\(selection.CanOpenSingle\(index\)\)/);
  assert.match(picker, /void OpenOne\(\)[\s\S]*?current != generation[\s\S]*?!selection.CanOpenSingle\(index\)[\s\S]*?direct = index/);
  assert.match(model, /CanOpenSingle\(int index\) =>\s*!materials && searchable.Length > 1 && Count == 0 && Array.BinarySearch\(Visible, index\) >= 0/);
});

test("project hints come from the verified listing and do not authorize archive selection or inspection", () => {
  const flow = read("native/LibManor/UnityImport.cs");
  const picker = read("native/LibManor/UnityArchivePicker.cs");
  assert.match(flow, /if \(origin != null\) listing\["projectId"\] = origin.Project.Id/);
  assert.match(flow, /launch.Project\?\.Id == origin.Project.Id[\s\S]*?data.Text\("projectId"\) == origin.Project.Id && data.Number\("scannedAt"\) > 0/);
  assert.match(flow, /showVerdicts \? UnityArchiveSelection.ProjectLabel\(p.Text\("projectVerdict"\)\) : ""/);
  assert.doesNotMatch(flow.slice(flow.indexOf("int[] chosen =")), /projectVerdict|showVerdicts/);
  assert.match(picker, /choice.ProjectLabel.Length > 0[\s\S]*?InspectorNote\(choice.ProjectLabel\)/);
  assert.doesNotMatch(picker, /choice.ProjectLabel\s*==|\bHost.Send\b/);
});

test("loose assets display the Unity destination and preserve checked material choices", () => {
  const flow = read("native/LibManor/UnityImport.cs");
  const picker = read("native/LibManor/UnityArchivePicker.cs");
  assert.match(flow, /kind is "loose" or "looseZip"[\s\S]*?ProjectTransfer.InitialEntries[\s\S]*?await ConfirmUnityMaterial[\s\S]*?await PickUnityArchive[\s\S]*?destination: importPath/);
  assert.match(picker, /ShowMaterialDestination\(body, path, archive\)[\s\S]*?ContentDialogResult.Primary => \[0\]/);
  assert.match(picker, /if \(materials\) ShowMaterialDestination\(header, destination, true\)/);
});

test("Only a direct user action may send the complete inspection without asserting confirmation", () => {
  const flow = read("native/LibManor/UnityImport.cs");
  const host = read("src-tauri/src/uno_host.rs");
  assert.match(read("native/LibManor/LiveLibrary.cs"), /await UnityImport\([^;]*allowDirect: false\)/);
  assert.match(flow, /\(useAssociation \? fileNameOpen : allowDirect\) &&\s*ProjectTransfer\.CanDeliverDirectly\(review, count, command\["librarySource"\] != null\)/);
  assert.match(flow, /if \(direct\)\s*\{\s*selected = Enumerable\.Range\(0, count\)\.ToArray\(\);/);
  assert.match(flow, /\["confirmed"\] = !direct/);
  assert.match(host, /let mut direct = flag\("direct"\) && !flag\("useAssociation"\);[\s\S]*?else if flag\("fileNameOpen"\) \{\s*direct = files::file_name_direct\([\s\S]*?desktop_review\(app, review, sources, direct, project, request_id\)/);
  assert.match(host, /req.get\("fileNameOpen"\).is_some\(\) && !file_name_request\(&req\)/);
  assert.match(host, /no_dependency_warning[\s\S]*?offer_direct_desktop/);
  assert.match(host, /permits_direct_desktop\(&operation, &indices\)[\s\S]*?launch_unity_packages_native/);
  assert.doesNotMatch(read("native/LibManor/UnityArchivePicker.cs"), /件を検査"/);
});

test("OS association is explicit and goes through the same inspection as a selected Unity window", () => {
  const flow = read("native/LibManor/UnityImport.cs");
  const host = read("src-tauri/src/uno_host.rs");
  assert.match(flow, /bool useAssociation = false\)[\s\S]*?if \(useAssociation\) command\["useAssociation"\] = true;/);
  assert.match(flow, /set == null && noEditor[\s\S]*?association\.Click[\s\S]*?useAssociation = true/);
  assert.match(flow, /"launch"[\s\S]*?\["useAssociation"\] = useAssociation/);
  assert.equal(host.match(/launch_mode\(\)\?/g).length, 2);
  assert.match(host, /Some\(Value::Bool\(true\)\) if req\["target"\]\.is_null\(\)/);
});

test("WinUI sends single files and selected set packages through the same review", () => {
  const flow = read("native/LibManor/UnityImport.cs");
  for (const page of ["SetDetailPage", "Menus"])
    assert.match(read("native/LibManor/" + page + ".cs"), /"Unity に渡す", \(\) => OpenSetUnity\(set\)/);
  assert.match(flow, /"setImportPlan"/);
  assert.match(flow, /"inspectSet"/);
  assert.match(flow, /"entries"/);
  assert.equal(flow.match(/await InspectAndDeliver\(/g).length, 2);
  const review = read("native/LibManor/PackageReview.cs");
  assert.match(flow, /await ChooseInspectedPackages[\s\S]*?ProjectTransfer\.CanConfirm[\s\S]*?ProjectTransfer\.Deliver/);
  assert.match(review, /Prompt\(useAssociation \? "関連付けで開く前に" : "Unity に渡す前に"/);
  assert.match(review, /ProjectTransfer\.InitiallyChecked/);
  assert.match(review, /IsPrimaryButtonEnabled = ProjectTransfer\.CanConfirm/);
  assert.match(flow, /left\.Select\(i => selected\[i\]\)/);
  assert.match(flow, /WaitForImport\(channel, operation, destination, ordered, i, selected\[i\], until\)/);
  assert.match(flow, /"indices"/);
  assert.match(flow, /"importStatus"/);
  assert.doesNotMatch(read("native/LibManor/SetDetailPage.cs"), /"launch"/);
});

test("the set picker and severity-sorted review use the original transmission order", () => {
  const react = read("src/components/AssetSetImportViews.tsx");
  const picker = read("native/LibManor/UnitySetPicker.cs");
  const flow = read("native/LibManor/UnityImport.cs");
  const review = read("native/LibManor/PackageReview.cs");
  for (const label of ["送信順", "推奨を選択", "商品名・ファイル名で検索"])
    assert.ok(picker.includes(label) && react.includes(label), label);
  assert.match(picker, /search\.WatchFilter\(\)[\s\S]*?selection\.FilterProducts\(input\.Text, state.Status, state.SelectedOnly\)[\s\S]*?input\.Changed \+= text => \{ state.Query = text; Draw\(\);/);
  assert.match(picker, /selection\.Summarize\(visible\)[\s\S]*?current\.HiddenCount/);
  assert.match(picker, /IsPrimaryButtonEnabled = count > 0 && current\.LimitMessage\.Length == 0/);
  assert.match(picker, /AppendBatch\(list, current\.Ordered, PackageRow, state\.QueueRendered,\s*count => state\.QueueRendered = count\)/);
  assert.doesNotMatch(picker, /Host\.Send|\.Deliver\(/);
  assert.match(flow, /setPackages: selection\.Summarize\(selection\.Groups\)\.Ordered/);
  assert.match(flow, /await ChooseInspectedPackages\([\s\S]*?canBack, setPackages, useAssociation,\s*includedBundles\)/);
  assert.match(review, /setPackages\?\[i\][\s\S]*?source\.Title[\s\S]*?source\.File[\s\S]*?source\.Entry/);
});

test("the active project clears its old destination and refreshes after a manual Import check", () => {
  const page = read("native/LibManor/LiveProjects.cs");
  const flow = read("native/LibManor/UnityImport.cs");
  assert.match(page, /data\.Flag\("deferred"\)[\s\S]*?ShowDeferred\(results\);[\s\S]*?void ShowDeferred[\s\S]*?destination\.IsOpen = false;[\s\S]*?自動照合を保留/);
  const apply = page.match(/void ApplyCompletedScan[\s\S]*?\n    \}/)?.[0] ?? "";
  assert.match(apply, /client != owner[\s\S]*?p\.Id == id[\s\S]*?Apply\(project, data\);/);
  assert.doesNotMatch(apply, /\bRefresh\(|\bNavigate\(/);
  assert.match(page, /if \(force == true\) ApplyCompletedScan\(source, project.Id, data\);\s*if \(!Active\(\)\) return;/);
  assert.match(page, /"projectContents", \["id"\] = project.Id, \["suggestions"\] = suggest[\s\S]*?if \(force == false\) ApplyCompletedScan\(source, project.Id, data\)/);
  assert.match(page, /AfterImport\(\) => RefreshContents\(null, auxiliary: true\)[\s\S]*?view\.AfterImport = AfterImport/);
  assert.match(page, /panel\.Unloaded[\s\S]*?if \(view\.AfterImport == AfterImport\) view\.AfterImport = null/);
  const action = flow.slice(flow.indexOf("private async Task<JsonElement> ScanAfterImport"), flow.indexOf("private void RecheckDelivery"));
  assert.match(flow, /scan \?\?= \(\) => ScanAfterImport\(owner, project, products\)/);
  assert.match(action, /\["deliveryProducts"\] = ProjectTransfer.Values\(products\)/);
  assert.match(action, /client != owner[\s\S]*?"projectScan"[\s\S]*?client == owner[\s\S]*?views\.TryGetValue\(project,[\s\S]*?await refresh\(\)/);
  assert.equal(action.match(/Host\.Send/g)?.length, 1);
  assert.match(action, /ApplyCompletedScan\(owner, project, data\)/);
});

test("a completed scan updates mounted project rows, cards and tabs without replacing the list", () => {
  const page = read("native/LibManor/LiveProjects.cs");
  const rescan = page.match(/async Task Rescan\(\)[\s\S]*?\n        \}/)?.[0] ?? "";
  assert.match(rescan, /scan\.Apply\(project, data\);\s*RefreshInstallIndicators\(\);\s*if \(!Active\(\)\) return;/);
  assert.match(page, /void RefreshInstallIndicators\(\)[^]*?previewInstalls\?\.Changed\(\);[^]*?avatarInstalls\?\.Changed\(\);/);
  assert.match(read("native/LibManor/SavedAvatars.cs"), /"projectScan"[^]*?ApplyCompletedScan\(source, project.Id, data\);\s*if \(Current\(job\)\) await Load\(\)/);
  assert.doesNotMatch(rescan, /\bRefresh\(/);
  const row = read("native/LibManor/ProjectRowContent.cs");
  assert.match(row, /SetToolTip\(installed, installedHint\);[\s\S]*?void UpdateInstalled\(\)[\s\S]*?project\.InstalledCount is long[\s\S]*?caption\.Text = label;[\s\S]*?SetName\(installed,[\s\S]*?installedHint\.Content = hint;/);
  assert.match(row, /void ObserveInstalled\(\)[^]*?if \(observing \|\| !frame\.IsLoaded\) return;\s*observing = true;\s*project\.InstalledCountChanged \+= UpdateInstalled;\s*UpdateInstalled\(\);/);
  assert.match(row, /frame\.Loaded .*ObserveInstalled\(\);\s*frame\.Unloaded[^]*?observing = false;\s*project\.InstalledCountChanged -= UpdateInstalled;[^]*?frame\.DispatcherQueue\.TryEnqueue\(ObserveInstalled\);/);
  const entry = read("native/LibManor/ProjectEntry.cs");
  const update = entry.split("void UpdateScanTime()")[1].split("frame.Loaded")[0];
  assert.match(update, /Description\(\)[\s\S]*?SetHelpText\(surface, description\)[\s\S]*?if \(!canInspect\) AutomationProperties.SetHelpText\(more, description\)/);
  assert.doesNotMatch(update, /ToolTip|tooltip\.Content/);
  assert.match(entry, /frame\.Loaded[\s\S]*?project\.ScannedAtChanged \+= UpdateScanTime;\s*UpdateScanTime\(\);[\s\S]*?frame\.Unloaded .*project\.ScannedAtChanged -= UpdateScanTime;/);
  assert.match(entry, /header\.Loaded[\s\S]*?project\.InstalledCountChanged \+= UpdateLabels;[\s\S]*?header\.Unloaded .*project\.InstalledCountChanged -= UpdateLabels;/);
});

test("navigating, background scans and compact jobs preserve pending Import checks only in their library", () => {
  const flow = read("native/LibManor/UnityImport.cs");
  const live = read("native/LibManor/LiveLibrary.cs");
  assert.doesNotMatch(read("native/LibManor/Routes.cs"), /Notice\.IsOpen = false/);
  assert.match(read("native/LibManor/ImportPage.cs"), /pendingImportChecks.Clear\(\);\s*client = next/);
  assert.match(live, /if \(compact\)[\s\S]*?DeferImportCheck\(\);\s*Notice.IsOpen = false/);
  assert.match(live, /private void LiveMessage[\s\S]*?DeferImportCheck\(\);/);
  assert.match(live, /liveJob = busy = false;\s*ResumeNotices\(\);/);
  assert.match(read("native/LibManor/Notices.cs"), /void ResumeNotices\(\)[\s\S]*?ResumeImportCheck\(\);/);
  assert.match(flow, /busy \|\| Notice.IsOpen \|\| pendingImportChecks.Count == 0/);
  assert.deepEqual(flow.match(/pendingImportChecks\.RemoveAll[^\n;]+/g),
    ["pendingImportChecks.RemoveAll(check => ReferenceEquals(check.Receipt, receipt))"],
    "only a check with the same receipt instance may be consumed by a scan from history");
  assert.match(flow, /pendingImportChecks\.Add\(check with[\s\S]*?pendingImportChecks\[\^1\][\s\S]*?SetImportCheckAction\(check\)/);
  assert.match(flow, /DeliveryReceipt\.From\(destination, ordered.Select\(item => item.Label\).ToArray\(\), sent,[\s\S]*?ordered\[0\]\.Label/);
  assert.match(flow, /client != check.Owner[\s\S]*?Notice.IsOpen = false;\s*LiveWork\(check.Label, check.Run\)/);
});

test("post-Import results distinguish distributions and show a single handoff without expanding", () => {
  const flow = read("native/LibManor/UnityImport.cs");
  const check = flow.slice(flow.indexOf("private async Task CheckImported"), flow.indexOf("private sealed record TransferItem"));
  assert.match(check, /InspectorNote\(receipt.Distribution\)[^]*?receipt.EntryLabels\(data\)[^]*?AddReceiptRows\(body, receipt, showAll: false, statuses\)[^]*?商品全体の導入状況/);
  assert.match(flow, /acknowledged is \[var single\][^]*?WithStatus\(0, single\)[^]*?InspectorNote\("今回 Unity に渡したパッケージ　" \+ acknowledged\[0\]\)/);
  assert.match(flow, /receipt.WithScanTarget\(project, products,\s*ordered.Select\(item => item.Report.Text\("deliveryKey"\)\).ToArray\(\)\)/);
  assert.match(check, /ProjectMatch\.SourceCaption\(package, multiple\)[\s\S]*?source != previous[\s\S]*?InspectorHeading\(source/);
  assert.match(check, /state\.Label\(package\.Text\("verdict"\)\)[\s\S]*?InspectionDisplay\.Label\(package\.Text\("name"\)\)/);
  assert.doesNotMatch(check, /sourcePath|GroupBy\(/);
});

test("an uncertain handoff can only retry the scan and never counts as an acknowledgement", () => {
  const flow = read("native/LibManor/UnityImport.cs");
  assert.match(flow, /sent, stopped\?\.Unconfirmed == true\)[\s\S]*?unconfirmed = receipt.Unconfirmed[\s\S]*?selected\[\.\.\(sent \+ 1\)\][\s\S]*?OfferImportCheck\("送信せずに照合"/);
  const scan = flow.slice(flow.indexOf("private void OfferImportCheck"), flow.indexOf("private sealed record TransferItem"));
  assert.match(scan, /SetImportCheckAction\(new ImportCheck\(client, Notice.Message[\s\S]*?CheckImported\(scan, receipt, products\), hint, receipt/);
  assert.match(scan, /await scan\(\)[\s\S]*?OfferImportCheck\("照合をやり直す", scan, receipt, products\)/);
  assert.match(flow, /acknowledged.Length > 1[\s\S]*?送信結果が未確認のパッケージ[\s\S]*?未送信のパッケージ/);
  assert.doesNotMatch(scan, /"launch"|\.Deliver\(|InspectAndDeliver/);
});

test("the delivery breakdown needs no host read and preserves the scan action for success and interruption", () => {
  const flow = read("native/LibManor/UnityImport.cs");
  const details = flow.slice(flow.indexOf("private async void OpenDeliveryReceipt"), flow.indexOf("private void ShowDeliveryResult"));
  assert.match(flow, /new CommandStrip \{[^\n]*Tag = check[\s\S]*?ReferenceEquals\(CurrentImportCheck, check\)[\s\S]*?OpenDeliveryReceipt\(check.Receipt\)[\s\S]*?Notice.Content = actions/);
  assert.match(flow, /CurrentImportCheck =>\s*\(Notice.Content as CommandStrip\)\?\.Tag as ImportCheck/);
  assert.match(details, /AddReceiptRows\(details, receipt, showAll: true\)[\s\S]*?finally \{ busy = false; ResumeNotices\(\);/);
  assert.match(details, /Group\("未送信のパッケージ", receipt.Unsent, acknowledged.Length \+ \(receipt.Unconfirmed == null \? 0 : 1\)/);
  assert.doesNotMatch(details, /Host.Send|\.Deliver\(|InspectAndDeliver|scan\(|LiveWork\(|Notice.IsOpen = false/);
  assert.match(details, /current = receipt;[^]*?receipt\.Target != null && owner\.Host != null[^]*?action = await dialog\.ShowAsync\(\);[^]*?busy = false;[^]*?if \(action == ContentDialogResult\.Primary\) RecheckDelivery\(owner, current\)/);
  const recheck = flow.slice(flow.indexOf("private void RecheckDelivery"), flow.indexOf("private async void OpenDeliveryReceipt"));
  assert.match(recheck, /client != owner[^]*?receipt\.Target is not[^]*?ReferenceEquals\(check\.Receipt, receipt\)[^]*?ScanAfterImport\(owner, target\.Project, target\.Products\), receipt, target\.Products/);
  assert.doesNotMatch(recheck, /"launch"|\.Deliver\(|InspectAndDeliver|Host.Send/);
  assert.match(flow, /new NoticeCommand\("送信の内訳", \(\) => OpenDeliveryReceipt\(receipt\)\)[^]*?actions: canCheck \? \[\] : hint \? \[details,[^]*? : \[details\]/);
  assert.match(flow, /project.Length > 0 && \(sent > 0 \|\| unconfirmed != null\)\) MarkProjectDeliveryPending\(project\)/);
});

test("a completed Unity handoff remains reviewable in the project menu for this library session only", () => {
  const flow = read("native/LibManor/UnityImport.cs");
  assert.match(flow, /Distribution = edition\?\.DisplayLabel[^]*?distribution: fileReview\?\.Distribution/);
  assert.match(flow, /recentDeliveries.Record\(receipt\)[^]*?Unity の Import 画面で確認してください。/);
  assert.match(flow, /recentDeliveries.Snapshot\(\)[^]*?Show\(entries\[chooser.SelectedIndex\]\)[^]*?chooser.SelectedIndex = 0/);
  assert.match(read("native/LibManor/LiveProjects.cs"), /"Unity への送信履歴", \(\) => OpenDeliveryReceipt\(\)/);
  assert.match(read("native/LibManor/Notices.cs"), /void ResetNotices\(\)[^]*?recentDeliveries.Clear\(\)/);
  assert.match(read("native/LibManor/ImportPage.cs"), /void SwitchLibrary\([^]*?ResetNotices\(\);[^]*?client = next/);
  assert.doesNotMatch(read("native/LibManor/Preferences.cs"), /recentDeliveries|DeliveryReceipt/);
});

test("a Unity inspection, its launch, pending receipt and cleanup share one child process", () => {
  const flow = read("native/LibManor/UnityImport.cs");
  assert.match(flow, /channel = owner\.BeginReview\(\)[\s\S]*?channel\.Send\(command\)[\s\S]*?channel\.Send\(new JsonObject \{ \["op"\] = "launch"/);
  for (const op of ["importStatus", "cancelReview"])
    assert.ok(flow.includes('channel.Send(new JsonObject { ["op"] = "' + op + '"'));
  assert.match(read("native/LibManor/DesktopHost.cs"), /host.child != inspected \|\| !host.negotiated\) throw new NotSentException\(\)/);
});

test("WinUI keeps the file selection and the remaining queue visible when changing Unity targets", () => {
  const flow = read("native/LibManor/UnityImport.cs");
  const host = read("src-tauri/src/uno_host/projects.rs");
  assert.match(host, /project_for_heading\([\s\S]*?projectId/);
  assert.match(flow, /previous: chosen[\s\S]*?if \(pick.Back\)\s*\{\s*if \(librarySource != null\) allowDirect = false;\s*continue;/);
  const picker = read("native/LibManor/UnityTargetPicker.cs");
  assert.match(read("native/LibManor/UnityDestination.cs"), /UnityDestination\.ForSet[\s\S]*?UnityDestination\.ForProduct/);
  assert.match(picker, /結び付けたプロジェクト/);
  assert.match(flow, /await UnityTarget\(launch, Discover, source, entries,/);
  assert.match(picker, /var state = launch\.Files;/);
  assert.match(picker, /entries\.Where\(s => s.Length > 0\)\.Select\(UnityArchiveSelection.DisplayEntry\)[\s\S]*?選択したファイル/);
  assert.match(picker, /IsPrimaryButtonEnabled = state.Selected != null/);
  assert.match(picker, /Refresh\(true\)/);
  assert.match(picker, /bool same = state.Update\(response\);[\s\S]*?confirm && same && state.Selected[\s\S]*?accepted = selected.Target/);
  assert.match(flow, /if \(pick.HadChoice\) revisitTarget = true;/);
  assert.match(flow, /Enumerable\.Range\(sent, items\.Length - sent\)/);
  assert.match(flow, /Import とコンパイル[\s\S]*?WaitForReceipt/);
  assert.equal(flow.match(/= RemainingPackages\(/g).length, 2);
  assert.match(read("native/LibManor/PackageReview.cs"), /検査結果の有効期限が切れました/);
  assert.match(read("native/LibManor/PackageReview.cs"), /DefaultButton = ContentDialogButton\.None;[\s\S]*?dialog\.PrimaryButtonStyle/);
  assert.match(flow, /!finished && sent > 0 \? InfoBarSeverity\.Warning/);
});

test("the Unity row action checks its rendered window again without submitting a radio change", () => {
  const picker = read("native/LibManor/UnityTargetPicker.cs");
  const radio = picker.slice(picker.indexOf("radio.Checked +="), picker.indexOf("if (!shortcuts)"));
  assert.match(radio, /state\.TrySelectRow\(targets, index\)/);
  assert.doesNotMatch(radio, /Refresh\(|dialog\.Hide\(/);
  assert.match(picker, /targets\.Windows\.Length > 1 && !state\.Missing/);
  assert.match(picker, /send\.Click \+=[\s\S]*?loading \|\| closed \|\| !Visible\(index\) \|\| !state\.TrySelectRow\(targets, index\)[\s\S]*?await Refresh\(true\)/);
  assert.match(picker, /controls.Add\(radio\)[\s\S]*?controls.Add\(send\)[\s\S]*?foreach \(var control in controls\) control.IsEnabled = false/);
  assert.match(picker, /await discover\(\);\s*if \(closed\) return;\s*bool same = state.Update\(response\)/);
});

test("WinUI reopens a changed destination only on a failed inspection, never during delivery", () => {
  const flow = read("native/LibManor/UnityImport.cs");
  const error = read("src-tauri/src/commands.rs").match(/const DESTINATION_CHANGED: &str = "([^"]+)"/)[1];
  assert.ok(flow.includes(`const string ChangedBeforeInspection = "${error}"`));
  assert.match(flow, /allowDirect: allowDirect && pick.Target != null/);
  assert.match(flow, /launch.Files.RequireChoice\(\);[\s\S]*?revisitTarget = true;[\s\S]*?continue;/);
  const inspect = flow.slice(flow.indexOf("private async Task<ImportNavigation> InspectAndDeliver("), flow.indexOf("launch.CheckReview(review)"));
  assert.match(inspect, /ex.Message == ChangedBeforeInspection\)[\s\S]*?return ImportNavigation.DestinationChanged;/);
  assert.doesNotMatch(flow.slice(flow.indexOf("launch.CheckReview(review)")), /ChangedBeforeInspection|ImportNavigation.DestinationChanged/);
  assert.doesNotMatch(read("native/LibManor/UnityTargetPicker.cs"), /"(?:inspect|launch|projectOpen)"|InspectAndDeliver/);
});

test("WinUI exposes the React cover and derived-folder actions and looks beyond the open set", () => {
  const menus = read("native/LibManor/Menus.cs");
  const page = read("src/pages/AssetSetsPage.tsx");
  for (const label of ["表紙画像を選ぶ…", "商品画像を表紙に戻す", "派生フォルダを追加"]) {
    assert.ok(page.includes(label) && menus.includes(label), label);
  }
  const sync = read("native/LibManor/SetSync.cs");
  const react = read("src/assetSets.tsx");
  for (const label of ["親から取り込む", "親に反映する", "安全な変更をすべて選択", "削除・上書きは個別に確認"]) {
    assert.ok(react.includes(label) && sync.includes(label), label);
  }
  assert.doesNotMatch(sync, /workspace\.Source/);
  assert.match(sync, /ConfirmLive\("変更を反映しますか？"[\s\S]*?Host\.Send\(plan\.Request/);
  assert.match(read("native/LibManor/SetFolders.cs"), /差分・同期[\s\S]+切り離す/);
  for (const file of ["PanelSets", "SetPages", "SetDetailPage", "AvatarDetailView"]) {
    assert.match(read("native/LibManor/" + file + ".cs"), /Cover\((s|set),/);
  }
});

test("WinUI keeps the classification feedback scopes and only copies on explicit request", () => {
  const react = read("src/components/ClassificationFeedback.tsx");
  const native = read("native/LibManor/ClassificationFeedback.cs");
  const scopes = [...react.matchAll(/\{ value: "([^"]+)", label: "([^"]+)" \}/g)];
  assert.equal(scopes.length, 3);
  for (const field of [1, 2]) assert.ok(native.includes(scopes.map(m => '"' + m[field] + '"').join(", ")));
  for (const label of ["書き出す対象", "分類改善用データを書き出す", "クリップボードにコピー"])
    assert.ok(react.includes(label) && native.includes(label), label);
  assert.match(native, /int selected = 2;/);
  assert.match(native, /PickSaveFileAsync\(\)[\s\S]*?if \(file == null\) return;[\s\S]*?"saveClassificationFeedback"/);
  assert.match(native, /IsAllowedInHistory = false, IsRoamable = false/);
  assert.match(native, /Clipboard\.SetContentWithOptions/);
  assert.doesNotMatch(native, /Clipboard\.SetContent\(|HttpClient|File\.Write/);
});

test("WinUI separates URL registration and explicit file lookup, with a way back from the managed list", () => {
  const react = read("src/freeFiles.ts");
  const native = read("native/LibManor/LiveFiles.cs");
  for (const label of ["無料配布のファイルを探す", "購入したファイルを読み込む"])
    assert.ok(react.includes(label) && native.includes(label), label);
  const registration = read("native/LibManor/LiveLibrary.cs").split("private async Task RegisterFree(")[1].split("private async Task")[0];
  assert.match(registration, /new\(FindFreeFiles, \(\) => LiveWork\(FindFreeFiles, \(\) => LookupFiles/);
  assert.doesNotMatch(registration, /await LookupFiles|"fetchFiles"/);
  assert.match(read("native/LibManor/Inspector.cs"), /MissingFileActions\(result,/);
  assert.match(read("native/LibManor/ImportProducts.cs"), /Operation\("配布ファイル", \(\) => FileActions\(id, title\)\)/);
  assert.match(native, /"もう一度確認"/);
});

test("WinUI settings categories and sidebar follow the primary 2.x routes", () => {
  const labels = [...read("src/settingsNav.ts").matchAll(/\{ id: "settings-[^"]+", label: "([^"]+)"/g)].map(m => m[1]);
  assert.equal(labels.length, 8);
  const categories = read("native/LibManor/SettingsPage.cs").split("[] categories =")[1].split("];")[0];
  assert.deepEqual([...categories.matchAll(/\("([^"]+)",/g)].map(m => m[1]), labels);
  const nav = read("native/LibManor/Navigation.cs");
  const app = read("src/App.tsx");
  const routes = [...app.matchAll(/label: "([^"]+)", icon: "(?:avatars|assets|worlds|sets|projects|purchases|log|import|settings)", active:/g)].map(m => m[1]);
  assert.equal(routes.length, 9);
  assert.deepEqual([...nav.matchAll(/Entry\("([^"]+)"/g)].map(m => m[1]).filter(label => routes.includes(label)), routes);
});

test("WinUI opens pending asset changes from the log badge and preserves a separate detection history", () => {
  const nav = read("native/LibManor/Navigation.cs");
  const checks = read("native/LibManor/AssetChecks.cs");
  const settings = read("native/LibManor/AssetUpdateSettings.cs");
  const log = read("native/LibManor/AssetUpdateLog.cs");
  const react = read("src/pages/AssetUpdateLogPage.tsx");
  for (const label of ["未確認の更新", "確認済みにする", "検出履歴", "更新確認の対象から外す", "ダウンロード URL をコピー"])
    assert.ok(react.includes(label) && log.includes(label), label);
  assert.match(nav, /Entry\("ログ".*pendingUpdates > 0 \? "updates" : ""/);
  assert.match(checks, /compactGraphics == true \? -1 : pendingUpdates/);
  assert.match(checks, /NotifyDesktop\("アセットの更新".*OpenAssetLog/);
  assert.match(checks, /!ExtensionEnabled \|\| !assetStatus\.Flag\("automatic"\)/);
  assert.match(checks, /request\["candidateKey"\] = row\.Text\("candidateKey"\)/);
  assert.match(settings, /ConfirmLive\("自動確認をオンにしますか/);
  assert.match(log, /"removed", "added"/);
  assert.match(log, /StartAssetCheck\(id\)/);
  assert.match(log, /LiveButton\("配布ファイル", Files\)/);
  assert.match(log, /field == "added".*file.Flag\("saved"\)[\s\S]*OpenProductFiles\(id, name, fileName, update: \(number, file.Text\("variation"\)\)/);
  assert.doesNotMatch(log, /"download"|"library" *\}/);
});

test("WinUI rechecks the selected edition and staging area before one confirmed download", () => {
  const recovery = read("native/LibManor/DownloadRecovery.cs");
  const files = read("native/LibManor/LiveFiles.cs");
  const sidebar = read("native/LibManor/SidebarDownloads.cs");
  const start = files.split("private async Task DownloadSelectedFile(")[1];
  const order = ["await ConfirmLive(", "await DownloadReady(", "BeginDownload(", '["op"] = "download"'].map(s => start.indexOf(s));
  assert.ok(order[0] >= 0 && order[0] < order[1] && order[1] < order[2] && order[2] < order[3]);
  assert.match(start, /\["retry"\] = retry/);
  assert.match(recovery, /DownloadSelectedFile\(entry.Id, entry.Title, file, config, retry: true, returnToDownloads:/);
  assert.match(recovery, /await HasStagedDownload\(target.Id\)/);
  assert.match(recovery, /config\.Text\("folder"\) != folder/);
  assert.match(files, /"moveStaged", \["path"\][^\n]*\n\s*\["confirmed"\] = true, \["folder"\] = folder/);
  assert.match(sidebar, /RecoverDownload\(entry\)/);
  const restore = recovery.split("private async Task RecoverDownload(")[0];
  assert.doesNotMatch(restore, /DownloadSelectedFile|RecoverDownload|Host.Send|"download"|"moveStaged"/);
});

test("download history opens only the freshly verified local edition in Unity or its folder", () => {
  const sidebar = read("native/LibManor/SidebarDownloads.cs");
  const react = read("src/components/SidebarDownloads.tsx");
  for (const label of ["Unityで開く", "保存先を開く", "一覧から消す", "ファイル名をコピー", "エラー内容をコピー"]) {
    assert.ok(react.includes(label) && sidebar.includes(label), label);
  }
  assert.match(sidebar, /entry.Succeeded == true && saved.TryGetValue\(entry, out var local\)/);
  assert.match(sidebar, /if \(local.CanUnityOpen\) AddLocal\("Unityで開く", true\)/);
  assert.match(sidebar, /ActionItem\(menu, label, Open\)/);
  const open = sidebar.split("private async Task OpenSavedDownload(")[1].split("private void ShowDownloads()")[0];
  assert.match(open, /await Request\("files", entry.Id\)[\s\S]*owner != client.Host[\s\S]*saved.Recheck\(files.EnumerateArray\(\), unity\)/);
  assert.match(open, /UnityImport\(entry.Id, saved.Path, saved.Stamp,[\s\S]*FileEdition.From\(entry.Title, file\)/);
  assert.match(open, /\["op"\] = "local"[\s\S]*\["stamp"\] = saved.Stamp, \["reveal"\] = true/);
  assert.doesNotMatch(open, /OpenProductFiles|RemoteFile|DownloadSelectedFile|ShowPanelProduct/);
  assert.match(sidebar, /flyout.Closed \+=[\s\S]*saved.Clear\(\)/);
});

test("WinUI uses the two 2.x startup switches and keeps the launch guard visible", () => {
  const react = read("src/pages/SettingsPage.tsx");
  const startup = read("native/LibManor/StartupSettings.cs");
  const projects = read("native/LibManor/LiveProjects.cs");
  for (const label of ["バックグラウンドで動作", "ログイン時に起動"])
    assert.ok(react.includes(label) && startup.includes(label), label);
  assert.match(startup, /!login \|\| presence.Background/);
  assert.match(startup, /LoginEntry.Current && !WindowsLogin.Change\(false\)/);
  assert.match(projects, /project.SyncBlocked[\s\S]*"同期を確認"/);
  assert.match(projects, /if \(blocked\)\s*\{\s*await ShowProjectSync\(project\);\s*return;/);
  assert.match(projects, /Request\("projectOpen"[\s\S]*ShowProjectSync\(project, onlyBlocked: true\)/);
});
