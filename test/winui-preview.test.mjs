import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const native = name => read("native/LibManor/" + name + ".cs");
const preview = native("ProductPreview");
const inspector = native("Inspector");

test("the native preview waits like PreviewPane and does not put a URL in a WinUI image", () => {
  const [_, settle] = read("src/previewPane.ts").match(/PREVIEW_SETTLE_MS = (\d+)/);
  const host = native("DesktopHost");
  assert.ok(host.includes("await Task.Delay(" + settle + ", token)"));
  assert.match(host, /if \(path != null \|\| !Listening\) return path;[\s\S]*?if \(!Listening\) return null;/);
  assert.match(preview, /Path\.IsPathFullyQualified\(path\)[\s\S]*?!local\.IsFile \|\| local\.IsUnc/);
  assert.match(preview, /Path\.GetFileNameWithoutExtension\(uri\.LocalPath\) == item\.Id/);
  assert.match(preview, /await picture\.SetSourceAsync\(stream\);\s*if \(!Current\(\)\) return;/);
  assert.match(preview, /frame\.Child != thumb/);
  assert.doesNotMatch(preview, /https?:|HttpClient|thumbnailUrl/i);
});

test("image replacement is scoped to the active library, tab and selection", () => {
  assert.match(preview, /!token\.IsCancellationRequested && details && panel == Panel\.Preview/);
  assert.match(preview, /panelRevision == revision && client\.Host == host && !PreviewHidden\(item\)/);
  assert.match(preview, /if \(PreviewHidden\(item\)\)[\s\S]*?return frame;[\s\S]*?LocalPicture\(item\.Thumbnail/);
  assert.match(inspector, /void DrawPanel\(\)[\s\S]*?ClearLargePreview\(\);[\s\S]*?if \(!details\) \{ panelRevision\+\+; return; \}/);
  assert.match(native("PanelTabs"), /void CloseDetails[\s\S]*?ClearLargePreview\(\);/);
  assert.match(native("LiveLibrary"), /void Shutdown\(\)[\s\S]*?ClearLargePreview\(\);/);
  assert.match(native("ImportPage"), /ClearLargePreview\(\);[\s\S]*?client = next;/);
});

test("the preview keeps the React labels and direct archive and folder navigation", () => {
  const react = read("src/components/PreviewPane.tsx");
  for (const text of ["R-18","無料","非公開","画像の表示設定を開く","ファイルタブで見る","読み込み中",
    "年齢制限のある商品の画像は非表示です。","大きい画像は表示できないため、小さい画像を出しています。"]) {
    assert.ok(react.includes(text) && preview.includes(text), text);
  }
  assert.match(inspector, /files = PreviewFilesAction\(item\)/);
  assert.match(preview, /BrowseSavedArchive\(item\.Id, archive\)/);
  assert.match(preview, /ProjectTransfer.RemoteSources\(files\)[\s\S]*?BrowseSavedArchive\(item\.Id, remote, config\.Text\("remote"\)\)/);
  assert.match(preview, /Request\("productFolders", item\.Id\)[\s\S]*?if \(!Current\(\)\) return;/);
  assert.match(native("ProductMenu"), /PreviewHidden\(item\).*画像の表示設定を開く/);
});

test("the image context menu follows the React preview and reuses the footer's scoped action", () => {
  const react = read("src/components/PreviewPane.tsx").split("const paneMenuProps")[1].split("return (")[0];
  const menu = preview.split("private MenuFlyout PreviewImageMenu")[1].split("private Action PreviewFilesAction")[0];
  const labels = [...react.matchAll(/label: "([^"]+)"/g)].map(match => match[1]);
  assert.equal(labels.length, 7);
  const actual = [...menu.matchAll(/\bAdd\((?:"([^"]+)"|filesLabel),/g)].map(match => match[1] ?? "ファイルタブで見る");
  assert.deepEqual(actual, labels);
  assert.match(menu, /details && panel == Panel\.Preview && panelRevision == revision/);
  assert.match(menu, /PreviewHidden\(item\)[\s\S]*?BoothProductUrl\(item\)[\s\S]*?if \(files != null\) Add\(filesLabel, files\)/);
  assert.match(menu, /if \(url != null\) Add\("BOOTH URL をコピー"/);
  assert.match(menu, /if \(item\.Shop\.Length > 0\) Add\("ショップ名をコピー"/);
  assert.doesNotMatch(menu, /ShowPanelProduct\(|MenuFlyoutSubItem|FileChoices\(|UnityImport\(/);
  assert.match(inspector, /string filesLabel = "ファイルタブで見る"[\s\S]*?files = PreviewFilesAction\(item\)[\s\S]*?LiveButton\(filesLabel, files\)[\s\S]*?frame\.ContextFlyout = PreviewImageMenu\(item, files, filesLabel, revision\)/);
});

test("a scoped match shows both the product-wide file badge and the number of hits", () => {
  assert.match(read("src/components/PreviewPane.tsx"), /FileMark presence=\{filePresence\(item\.downloads, item\.localFileCount\)\}/);
  assert.match(inspector, /scoped \? "商品全体　" \+ item\.Status : item\.Status/);
  assert.match(inspector, /if \(scoped\) presence\.Children\.Add\(InspectorNote\(\$"\{matchCount\} 件一致"\)\);[\s\S]*?PreviewFact\("ファイル", presence\)/);
});

test("a preview filter or download never falls through to a sibling or the first product archive", () => {
  assert.match(inspector, /places.length == 0 && matches is \[var unique\][\s\S]*?Preferred = FileEdition.From\(single.Title, unique\)/i);
  assert.match(preview, /filtered.Archive\(listing\)[\s\S]*?BrowseSavedArchive\(item.Id, match\)[\s\S]*?ShowPanelProduct\(item, Panel.Files, target: filtered\);\s*return;/);
  assert.match(native("SidebarDownloads"), /ShowPanelProduct\(item, Panel.Files, target: new\(item.Id, query, Download: entry.Target\)\)/);
  assert.match(inspector, /download.DownloadRow\(checkedFiles\)[\s\S]*?履歴にある版を特定できません[\s\S]*?return;[\s\S]*?InScope\(current, status\) \? \[current\] : \[\]/);
});

test("empty filters and stale download pins can be cleared explicitly without another lookup or handoff", () => {
  const draw = inspector.split("private void DrawFiles(")[1].split("private static string FormatSize")[0];
  const clear = draw.split("void ClearFileFilters()")[1].split("void AddScope(")[0];
  assert.match(clear, /!Visible\(\) \|\| input.Composing \|\| input.Text != filter.Text\) return;/);
  assert.match(clear, /panelFile = null;\s*input.Restore\(""\);\s*filter.Text = "";\s*if \(status == FileActionScope.All\) Refilter\(\);\s*else SetScope\(FileActionScope.All\);[^]*?filter.Focus\(FocusState.Keyboard\)/);
  assert.doesNotMatch(clear, /DrawPanel|Load\(|Request\(|FileChoices|Host.Send|UnityImport|ShowPanelProduct|\.Click/);
  assert.match(draw, /if \(count == 0 && probing\) return;[^]*?if \(count == 0 && \(input.Text.Length > 0 \|\| status != FileActionScope.All\)\)\s*result.Children.Add\(FileLink\("条件をクリア", ClearFileFilters\)\)/);
  assert.match(draw, /download.DownloadRow\(checkedFiles\) is not[^]*?if \(!probing\)[^]*?履歴にある版を特定できません[^]*?FileLink\("条件をクリア", ClearFileFilters\)\);\s*\}\s*return;/);
});

test("a filename hit keeps the current search row's scope in the preview and both file menus", () => {
  const menu = native("ProductMenu");
  assert.match(inspector, /Screen.Assets => workspace.MatchFor\(item\)/);
  assert.match(inspector, /Screen.Search => searchView\?\.Products\.FirstOrDefault\(row => ReferenceEquals\(row.Item, item\)\)\?\.SearchMatch/);
  assert.match(inspector, /direct\.FileSearch && !HasPanelFiles\(PanelFileMatch\(item\)\)\) return \[\]/);
  assert.match(native("SearchPage"), /view.Products = \[\.\. assets, \.\. worlds\][\s\S]*?FileSearch: true[\s\S]*?DrawPanel\(\)/);
  assert.match(inspector, /var match = PanelFileMatch\(item\)[\s\S]*?ContextFlyout = project != null \? ProjectContextMenu[\s\S]*?: ProductMenu\(item, .*fileMatch: match\)/);
  assert.match(inspector, /if \(explorerDetails \|\| scoped \|\| project != null\)[\s\S]*?DrawFiles\(\[item\], revision, inline: true\)/);
  assert.match(menu, /AddMatchingEntries\(menu, item, entries, context: true\)[\s\S]*?AddProductTools\(menu, item, world, entries, cardActions\)/);
  assert.match(menu, /if \(entries.Length == 0\)[\s\S]*?FileActions\(item.Id, item.Title\)[\s\S]*?else if \(entries.Any\(entry => !entry.Folder\)\)[\s\S]*?ExplorerEntry.ForStatus\([^\n]*entries\)[\s\S]*?FileActions\(item.Id, item.Title, scope.Files, probed: config\)/);
});

test("installed and suggested results keep the destination, package restriction and edition through the preview", () => {
  for (const page of ["LiveProjects", "ProjectSuggestions"])
    assert.match(native(page), /ProductPreviewActive && !origin.Unresolved[\s\S]*?ShowPanelProduct\([^,]+, project: origin\)/);
  assert.match(native("ProjectProductMenu"), /プレビューで見る[\s\S]*?ShowPanelProduct\(asset, project: origin\)/);
  assert.match(inspector, /Screen.Project => PanelProject\(item\)\?\.PanelMatch\(item\)/);
  assert.match(inspector, /LiveFileLine\(single.Id[\s\S]*?origin: project\?\.Narrow\(file.Text\("file"\)\)/);
  assert.match(preview, /project.Files\(listing.EnumerateArray\(\).ToArray\(\)\)[\s\S]*?BrowseSavedArchive\(item.Id, file, origin: project\)/);
  assert.match(preview, /BrowseSavedArchive\(item.Id, file, config.Text\("remote"\), project\)/);
});

test("the preview opens a single matched archive directly and never falls back to the first unrelated zip", () => {
  const button = preview.slice(preview.indexOf("private Action PreviewFilesAction"), preview.indexOf("private static bool LocalPicture"));
  assert.match(button, /ExplorerEntry.From\(PanelFileMatch\(item\)\)[\s\S]*?Folder: true[\s\S]*?ShowProductFile\(item, folderEntry.Name, FileMenuSource.Folder\)/);
  assert.match(button, /scope.Length != 1 \|\| scope\[0\].Ambiguous \|\| !FilePlace.IsArchive[\s\S]*?return PanelFilesAction\(item\)/);
  const scoped = button.slice(button.indexOf("if (scope is [var entry])"), button.indexOf("var local ="));
  assert.match(scoped, /ExplorerEntry.ForStatus\(files, item.FolderNames, scope\).Files[\s\S]*?matched is \[var file\]/);
  assert.match(scoped, /entry.Saved && file.Text\("stamp"\) != ""[\s\S]*?BrowseSavedArchive\(item.Id, file\);/);
  assert.match(scoped, /entry.Probe && ProjectTransfer.IsRemoteSource\(file\)[\s\S]*?BrowseSavedArchive\(item.Id, file, config.Text\("remote"\)\)/);
  assert.match(scoped, /ShowPanelProduct\(item, Panel.Files\);\s*return;\s*}\s*$/);
  assert.doesNotMatch(scoped, /FirstOrDefault|GetDirectoryName/);
});

test("clearing the panel text filter cannot widen the matched editions or turn a folder into a package", () => {
  const files = inspector.slice(inspector.indexOf("private void DrawFiles("), inspector.indexOf("private static string FormatSize"));
  assert.match(files, /scope.Where\(e => !e.Folder\)[\s\S]*?ToHashSet\(StringComparer.Ordinal\)/);
  assert.match(files, /scope.Where\(e => e.Folder\)[\s\S]*?scope.Length == 0 \|\| names.Contains\(file.Name\)/);
  assert.match(files, /checkedFiles = scope.Length == 0 \? resolved : ExplorerEntry.ForStatus\(resolved, single.FolderNames, scope\).Files/);
  assert.match(files, /checkedFiles.Where\(f => FileActionFilter.Matches\(f, query, status, single.Title\)\)[\s\S]*?LiveFileLine\(single.Id, single.Title, file, config/);
  assert.match(files, /places = status == FileActionScope.All \? folders.Where\(Matches\)[\s\S]*?AppendBatch\(result, places,[\s\S]*?FileActionFolder\(single, name,/);
});

test("a whole product shows registered folders even when no individual file has been recorded", () => {
  const files = inspector.split("private void DrawFiles(")[1].split("private static string FormatSize")[0];
  assert.match(read("src/components/PreviewPane.tsx"), /for \(const file of item.localFiles\)[^]*?file.isDir \? file.path : parentOf\(file.path\)/);
  assert.match(files, /single != null && scope.Length == 0 && project == null && setFiles == null &&\s*\(initial == null \|\| initial is \{ Preview: true, Download: null, Preferred: null \}\) &&\s*panelProduct\?\.Avatar is not \{ CatalogOnly: true \}\s*\? single.FolderNames : scope.Where\(e => e.Folder\)/);
  assert.match(files, /selection.Length == 0 && folders.Length == 0[^]*?var places = status == FileActionScope.All \? folders.Where\(Matches\).ToArray\(\) : \[\]/);
  assert.match(files, /AppendBatch\(result, places, name => live\s*\? FileActionFolder\(single, name,[^]*?if \(checkedFiles.Length == 0 && folders.Length == 0\) missing = await FileCheckKind/);
  const folder = native("FileActionList").split("private StackPanel FileActionFolder(")[1];
  assert.match(folder, /Add\("ファイルタブで見る", false\);[^]*?Add\("保存先を開く", true\);[^]*?ShowProductFile\(item, name, FileMenuSource.Folder, revealSelection: reveal\)/);
  assert.doesNotMatch(folder, /UnityImport|FileShortcut|BrowseSavedArchive/);
});

test("single and multi-product file panels share edition search and status filters", () => {
  const files = inspector.slice(inspector.indexOf("private void DrawFiles("), inspector.indexOf("private static string FormatSize"));
  assert.match(files, /商品名・ファイル名・版名で絞り込み/);
  for (const label of ["すべて", "保存済み", "Unity 対応", "未取得"]) assert.ok(files.includes('AddScope("' + label + '"'));
  assert.match(files, /selection.Where\(row => row.Matches\(query\)\)[\s\S]*?FileActionFilter.InScope\(row, status, UnityMenuName\)/);
  assert.match(files, /input.Composing[\s\S]*?filter.Text = ""[\s\S]*?SetScope\(FileActionScope.All\)[\s\S]*?FocusTab\(panel\)/);
  assert.doesNotMatch(files.slice(files.indexOf("void Apply("), files.indexOf("async Task Load(")), /Request\(|FileChoices\(|UnityImport\(/);
});

test("the panel can present scoped local files first without assuming remote editions are missing", () => {
  const load = inspector.slice(inspector.indexOf("async Task Load()", inspector.indexOf("private void DrawFiles(")), inspector.indexOf("private static string FormatSize"));
  assert.match(load, /revision == panelRevision && client.Host == owner/);
  assert.match(load, /FileChoices\(single.Id, default\);\s*if \(!Current\(\)\) return;[\s\S]*?ExplorerEntry.ForStatus\(local[\s\S]*?single.FolderNames, scope\)/);
  assert.match(load, /FileActionFilter.InScope\(f, FileActionScope.Local\)[\s\S]*?checkedFiles = saved;\s*probing = true;\s*Apply\(\);/);
  assert.match(load, /FileChoices\(single!.Id, config\);\s*if \(!Current\(\)\) return;[\s\S]*?if \(Current\(\)\) Apply\(result.Children.Count\)/);
  assert.doesNotMatch(load, /workspace.Select\(|ChangeView\(|filter.Text =/);
});
