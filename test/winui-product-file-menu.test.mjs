// Intent checks for the menu boundary. Host-side registration, replacement
// and archive checks are exercised by the isolated desktop tests.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const source = read("native/LibManor/ProductFileMenu.cs");
const menu = source.slice(0, source.indexOf("private async Task ShowProductFile"));
const open = source.slice(menu.length);
const react = read("src/components/ProductContextMenu.tsx");
const quick = read("native/LibManor/QuickFiles.cs");
const host = read("src-tauri/src/uno_host.rs");

function ordered(code, ...parts) {
  let offset = 0;
  for (const part of parts) {
    const start = code.indexOf(part, offset);
    assert.notEqual(start, -1, part);
    offset = start + part.length;
  }
}

test("the product menu follows 2.x ordering and opens without probing files or the share", () => {
  const labels = ["Unityで開く", "保存先フォルダを開く", "ファイルタブで見る"];
  ordered(react, ...labels, "unityEntry,", "revealEntry,", "inspectEntry,");
  ordered(menu, "AddProductFileActions(MenuFlyout menu, Asset item)", ...labels,
    "ShowPanelProduct(item, Panel.Files)", "if (client.Host == null)", "ActionItem(menu, inspect, FilesTab)", "return;",
    'item.FileDetails.Where(f => f.Status is "保存済み" or "一部あり")', "ReferenceEquals(hintLibrary, workspace.State)",
    "remoteHints.TryGetValue(item.Id", "hint.Until > Environment.TickCount64", 'hint.Status == "unity"',
    "remote?.UnityFiles", "Distinct(StringComparer.Ordinal)", "FileMenuChoices(menu, unity",
    "if (item.Saved || item.FolderNames.Length > 0)", "ActionItem(menu, reveal",
    "FileMenuChoices(menu, inspect", "else ActionItem(menu, inspect, FilesTab)");
  assert.doesNotMatch(menu, /\bawait\b|\.Send\(|Request\(|\b(?:File|Directory)\.|QueueRemoteItems|ReadRemoteBatch|workspace\.Selected/);
});

test("Unity hints offer the same formats as the React picker and Rust host", () => {
  const ts = read("src/unityOpen.ts").split("export function unityEditorReady")[0];
  assert.match(read("src-tauri/src/extension_library.rs"), /use libmanor_domain::unity_import::is_unity_openable;/);
  const rust = read("native/domain/src/unity_import.rs").split("fn is_unity_openable(")[1].split("\n}")[0];
  const formats = menu.split("internal static bool UnityMenuName(")[1].split(";")[0];
  const offered = [...formats.matchAll(/"\.([a-z0-9]+)"/g)].map(m => m[1]).sort();
  const supported = [...rust.matchAll(/"([a-z0-9]+)"/g)].map(m => m[1]).sort();
  const reference = [...ts.matchAll(/\\\.\(([\w|]+)\)\$\/i/g)].flatMap(m => m[1].split("|")).sort();
  assert.ok(offered.length > 0);
  assert.deepEqual(offered, supported);
  assert.deepEqual(offered, reference);
});

test("single files are direct, multiple files keep exact names and the regular Unity checks", () => {
  ordered(menu, "if (choices.Length == 1 && !listNames)", "choose(choices[0].Name, choices[0].Source)", "return;", "new MenuFlyoutSubItem",
    "foreach (var (name, source) in choices)", "InspectionDisplay.Label(name)", "ToolTipService.SetToolTip",
    "option.Click += (_, _) => choose(name, source)", "files.Where(f => UnityMenuName(f.Name))",
    "else if (candidates.Length == 1)", "FileMenuChoices(menu, unity, candidates, (name, source) =>",
    "if (CurrentMenu()) RunFileShortcut(item, name, true, source: source)");
  ordered(quick, "new ExplorerShortcut(item, UnityMenuName, name, recorded, source,", "OfferedRemoteFiles(item.Id), previous)",
    "OpenProductFiles(item.Id, item.Title, name, unity, recorded, scope: scope, setFiles: setFiles,", "savedMenu: saved)",
    "var listing = await FileChoices(id, default, previewEntries)", "ProjectTransfer.MatchingFiles(listing, name", "ProjectTransfer.Sources(files)",
    "sources.Length > 1", "await PickUnityFile", 'await UnityImport(id, selected.Text("path"), selected.Text("stamp")');
  assert.doesNotMatch(source, /\bUnityImport\(|\b(?:Process|Launcher)\.|"(?:launch|inspect|packages)"/);
});

test("ordinary menus can search their saved choices without waiting on other remote editions", () => {
  ordered(menu, "bool CurrentMenu()", "client.Host != owner", "ReferenceEquals(snapshot, workspace.State)",
    "candidates.Where(f => f.Source == FileMenuSource.Local)", "var names = saved.Select(",
    "var savedMenu = ExplorerEntry.SavedMenuFiles(item, names, savedEditions)",
    "if (CurrentMenu()) RunFileShortcut(item, null, true);", "else if (candidates.Length > 1)",
    "if (CurrentMenu()) RunFileShortcut(item, null, true, source: FileMenuSource.Remote);",
    "if (savedMenu.Length > 1) AddSavedUnityPicker(menu, item, savedMenu, CurrentMenu);",
    "if (checkRemote) AddRemoteRetry");
  const scope = read("native/LibManor/ExplorerFiles.cs").split("internal static ExplorerShortcut ForSavedMatches(")[1]
    .split("private readonly AssetFile? directMatch")[0];
  ordered(scope, "recorded: names, source: FileMenuSource.Local", "offered.Length < 2", "scope.savedPicker = offered",
    "CheckSavedPicker", "ResolveCardFile(current, expected)", '!row.Flag("saved")', '!row.Flag("canUnityOpen")');
  ordered(quick, "scope?.CheckSavedPicker(files)", "scope.Local(sources)", "scope?.SavedPicker == true",
    "showPicker ? await PickUnityFile(title, choices, multipleNames, origin, filter, scope?.SavedPicker == true)");
});

test("one saved Unity match skips the matches menu while status and context retain every hit", () => {
  const row = read("native/LibManor/AssetRow.cs");
  ordered(row, "DirectMatch = ExplorerEntry.SoleLocalUnity(Item, value, MainPage.UnityMenuName, remoteConfigured)",
    "ExplorerLabels.Caption(Item, Entries, DirectMatch)", "Entries.Length > 1 ? DirectMatch != null",
    'Entries.Length > 1 && DirectMatch == null ? "選択…"', 'file.Name + "をUnityで開く"', '件一致');
  ordered(quick, "FileActions(row.Item.Id, row.Item.Title, explorer: row)", "row.Entries is [var entry]",
    "row.DirectMatch is { } file", "RunFileShortcut(row.Item, file.Name, true, source: FileMenuSource.Local, directMatch: file)",
    "AddMatchingEntries(menu, row.Item, row.Entries)", "DirectMatch = directMatch",
    "var listing = await FileChoices(id, default, previewEntries)", "ProjectTransfer.MatchingFiles(listing, name", "scope?.CheckDirectMatch(files)", "scope.Local(sources)");
  ordered(read("native/LibManor/ProductMenu.cs"), "ExplorerEntry.From(match)", "AddMatchingEntries(menu, item, entries, context: true)");
});

test("only an unexpired product-wide negative can narrow a remote search to one saved file", () => {
  const hints = read("native/LibManor/RemoteItems.cs");
  ordered(hints, "ConfirmedMissing(bool available)", 'available && Status == "missing" && Until > Environment.TickCount64',
    'otherEdition ? "missing" : Status', "ConfirmedMissing(available)");
  ordered(hints, "bool RemoteStillMissing(string id)", "ReferenceEquals(hintLibrary, workspace.State)",
    "remoteHints.TryGetValue(id, out var hint)", "hint.ConfirmedMissing(!remoteUnavailable)", "QueueRemoteItems();", "return false;");
  const row = read("native/LibManor/AssetRow.cs");
  ordered(row, "DirectMatch = confirmedMissing", "confirmedMissing: true", "RequiresMissingHint = DirectMatch != null",
    "nameof(MatchCaption)", "nameof(TileSubtitle)");
  ordered(quick, "!row.RequiresMissingHint || RemoteStillMissing(row.Item.Id)", "directMatch: file", "AddMatchingEntries(menu, row.Item");
  ordered(read("native/LibManor/DownloadStatusActions.cs"), "direct = confirmedMissing && candidate != null",
    "RemoteStillMissing(item.Id)", "source: FileMenuSource.Local, directMatch: candidate", "else menu.ShowAt(choose)");
});

test("single hits and named menu options retain the edition and source through both host lookups", () => {
  const files = read("native/LibManor/ExplorerFiles.cs");
  ordered(files, "if (name != null && (local.Contains(name) || remote.Contains(name)))",
    "choice.Name == name && !choice.SharedName", "namedChoice = Snapshot(choice)", "else SharedName = true",
    "NeedsLocalReview", "DirectMatch ?? namedChoice", "!local.Contains(expected.Name)", "FileEdition.NeedsLocalCheck(file)",
    "return SameEdition(file, expected)", "private static bool SameEdition", 'file.Text("file") == expected.Name',
    'file.Text("variation")', "== expected.Variation", "CheckDirectMatch", "DirectMatch ?? namedChoice",
    "remote.Contains(expected.Name)", "!SameEdition(file, expected)", 'file.Text("path") != ""',
    'file.Flag("copyAllowed")', "ProjectTransfer.Sources(files)");
  ordered(quick, "OpenMatchedEntry(row.Item, entry, row.CanUnity)", "RunFileShortcut(item, entry.Name, unity)",
    "file => file.EditionLabels", "source: entry.Saved ? FileMenuSource.Local : FileMenuSource.Remote",
    'FileChoices(id, default, previewEntries)', "scope?.CheckDirectMatch(files)", "await FileChoices(id, status, previewEntries)",
    "scope?.CheckDirectMatch(current)", "ProjectTransfer.RemoteSources(files)");
  ordered(menu, "f => f.EditionLabels", 'source == FileMenuSource.Folder ? ""', "InspectionDisplay.Label(edition)",
    "option.Click += (_, _) => choose(name, source)");
});

test("local and remote choices keep their origin after filtering and on retry", () => {
  const row = read("native/LibManor/AssetRow.cs");
  const files = read("native/LibManor/ExplorerFiles.cs");
  const picker = read("native/LibManor/UnitySourcePicker.cs");
  ordered(row, "ExplorerEntry.RemoteNames(Item, Entries, MainPage.UnityMenuName)", "ProbeRemote => RemoteFilter.Length > 0",
    'RemoteRetry => remote == "offline" && (Entries.Length == 0 ? !LocalUnity : Single?.Probe == true)');
  ordered(files, "source is null or FileMenuSource.Local", "source is null or FileMenuSource.Remote",
    'f.Flag("copyAllowed") && f.Text("path") == "" && remote.Contains(f.Text("file"))');
  ordered(quick, "scope.Local(sources)", "scope.NeedsRemote(files)", "if (unity && probe && workspace.State.RemoteConfigured)", "await FileChoices(id, status, previewEntries)",
    "current.Select(Identity).SequenceEqual(files.Select(Identity))", "ProjectTransfer.RemoteSources(files)",
    ".. sources, .. scope.Remote(remoteSources)", "scope?.MissingLocal(sources)", "await PickUnityFile", "sources[chosen]");
  ordered(picker, 'if (choice.Remote) details.Add("リモート")', 'else if (mixed) details.Add("ローカル")',
    "selected = state.Previous = choice.Index");
  assert.match(menu, /source == FileMenuSource.Remote \? "（リモート）"/);
  assert.match(quick, /if \(entries.Any\(e => e.Probe\)\) AddRemoteRetry\(menu, item.Id\)/);
});

test("a pending or expired remote-only hint can reopen the file list without selecting any source", () => {
  const fallback = menu.slice(menu.indexOf("else if (checkRemote && RemoteUnresolved(item.Id)"),
    menu.indexOf("if (checkRemote) AddRemoteRetry"));
  ordered(fallback, "!RemoteOffline(item.Id)", "client.Host == owner", "ReferenceEquals(snapshot, workspace.State)",
    'ActionItem(menu, "リモートの配布ファイルを確認…"', "if (!Current())", "else LiveWork(",
    "FileActions(item.Id, item.Title, current: Current)");
  assert.doesNotMatch(fallback, /RunFileShortcut|UnityImport|remoteHints|workspace\.Selected/);
  const live = read("native/LibManor/LiveFiles.cs").split("private async Task FileActions(")[1];
  ordered(live, 'Request("status")', "await FileChoices(id, config)", "if (current != null && !current()) return;",
    "AddFileActionList(", "await dialog.ShowAsync()");
});

test("an unresolved share cannot silently narrow the product action to a saved local edition", () => {
  const model = read("native/LibManor/ExplorerFiles.cs");
  ordered(menu, "checkRemote && RemoteUnresolved(item.Id)", "RunFileShortcut(item, null, true)", "FileMenuChoices(menu, unity");
  ordered(model, "ReviewRemote(JsonElement[] files)", "!offeredRemote.IsSubsetOf", 'f.Text("remoteState") != "missing"',
    "!ProjectTransfer.IsRemoteSource(f)");
  ordered(quick, "scope?.ReviewRemote(files)", "if (reviewRemote) sources = []", "await FileActions(id, title, files",
    "リモートの版を確認できません", "return;", "await PickUnityFile", "await UnityImport(");
  assert.doesNotMatch(quick, /RemoteNotFound|remoteUnavailable.*return/);
});

test("long filename searches group named Unity choices like React without relocating unrelated context commands", () => {
  ordered(react, "unityCandidates.length > 1", 'label: "Unityで開く"', "children: unityCandidates.map", "label: candidate.label");
  const branch = quick.split("private void AddMatchingEntries(")[1].split("private void RunFileShortcut(")[0];
  ordered(branch, "ExplorerEntry.SavedMatches(item, entries, UnityMenuName, matched)",
    "AddSavedUnityPicker(menu, item, savedMenu, CurrentMenu)", "if (context && savedMenu.Length > 3)",
    "savedMenu.Select(file => file.Name).Distinct(StringComparer.Ordinal)", "grouped = names.ToHashSet(StringComparer.Ordinal)",
    "Source: FileMenuSource.Local", "new EditionMenu(matched, edition", "CurrentMenu() && savedMenu.Contains(edition)",
    "OpenMenuEdition(item, edition, savedMenu, localMenu: true)",
    'FileMenuChoices(menu, hasRemote ? "Unityで開く（ローカル）" : "Unityで開く", choices',
    "if (source != FileMenuSource.Local || !CurrentMenu()) return", "previous: previous",
    "menuSnapshot: hasRemote ? null : savedMenu", "versions, listNames: true");
  ordered(branch, "foreach (var entry in display)", "if (context && entry.Folder) continue",
    "entry.Edition == null && grouped?.Contains(entry.Name) == true", "if (inGroup && entry.Saved) continue",
    "if (!inGroup && owner != null && HasEditions(entry))", "foreach (var saved in offered)",
    'entry.Ambiguous ? "版を確認"', "if (Remote(entry))", "if (!context) return",
    'FileMenuChoices(menu, "保存先フォルダを開く"', 'FileMenuChoices(menu, "ファイルタブで見る"');
  assert.doesNotMatch(branch, /workspace\.Selected|UnityImport\(|Host\.Send\(|FileChoices\(/);
});

test("mixed filename menus lead with usable local files without changing the scope or the return order", () => {
  ordered(react, "file.state === \"local\" && file.localPath", "isUnityOpenableName", "if (file.isDir ||");
  const branch = quick.split("private void AddMatchingEntries(")[1].split("private void RunFileShortcut(")[0];
  ordered(branch, "var previous = entries.Where(e => !e.Folder)", "ExplorerEntry.SavedMatches(item, entries",
    "IEnumerable<ExplorerEntry> display = entries", "if (owner != null && grouped == null && entries.Length > 1)",
    "display = entries.OrderByDescending(entry => entry.Saved && UnityMenuName(entry.Name) || HasEditions(entry))",
    "foreach (var entry in display)", 'entry.Folder ? "ファイルタブで見る"', "if (!CurrentMenu()) return",
    "RunFileShortcut(item, entry.Name, true", "previous: previous", "else OpenMatchedEntry(item, entry, unity)",
    "var places = entries.Where(");
  assert.doesNotMatch(branch, /Array\.Sort|entries\s*=\s*entries\.OrderBy|display\.First/);
});

test("a registered folder named like a shared ZIP cannot duplicate sibling edition actions", () => {
  const branch = quick.split("private void AddMatchingEntries(")[1].split("private void RunFileShortcut(")[0];
  ordered(branch, "bool HasEditions(ExplorerEntry entry) => !entry.Folder && entry.Edition == null &&",
    "UnityMenuName(entry.Name) && matched.Contains(entry.Name)", "if (!inGroup && owner != null && HasEditions(entry))",
    "var offered = matched[entry.Name].ToArray()", "OpenMenuEdition(item, saved",
    'entry.Folder ? "ファイルタブで見る"');
});

test("a pending share, named local choices and saved search have distinct labels and scopes", () => {
  const branch = menu.split("checkRemote && RemoteUnresolved(item.Id)")[1].split("else if (candidates.Length > 1)")[0];
  ordered(branch, 'ActionItem(menu, "リモートも確認してUnityで開く…"', "RunFileShortcut(item, null, true)",
    "リモートにある別の版も確認", "保存済みをUnityで開く", "FileMenuChoices(menu, title, saved",
    "手元のファイルを名前で選べます");
  const search = quick.split("private void AddSavedUnityPicker(")[1].split("private void AddMatchingEntries(")[0];
  ordered(search, "検索してUnityで開く（保存済み {savedMenu.Length:N0} 件）…",
    "ExplorerShortcut.ForSavedMatches", "手元のファイルだけを、版名・ファイル名・保存先・パッケージ名");
  ordered(quick, "private static void UnityMenuHelp", "AutomationProperties.SetHelpText(entry, text)",
    "ToolTipService.SetToolTip(entry, text)");
  ordered(quick, "var filter = new UnityFileFilter()", "while (true)", "PickUnityFile(title, choices, multipleNames, origin, filter",
    "if (chosen < 0 || !IsLoaded || client.Host != owner) return;", "result != ImportNavigation.Back", "if (showPicker) continue;");
});

test("the extra offline menu names the local source and never expands a folder or a remote hint", () => {
  const branch = menu.split("checkRemote && RemoteUnresolved(item.Id)")[1].split("else if (candidates.Length > 1)")[0];
  ordered(menu, "candidates.Where(f => f.Source == FileMenuSource.Local)", "ExplorerEntry.SavedMenuFiles(item, names, savedEditions)",
    "OpenMenuEdition(item, edition", "localMenu: true", "checkRemote && RemoteUnresolved(item.Id)");
  ordered(branch, "RunFileShortcut(item, null, true)",
    "if (saved.Length > 0)", "保存済みをUnityで開く", "if (savedMenu is [var single])",
    "ExplorerLabels.SavedMenuLabel(single)", 'ActionItem(menu, title + "　" + caption',
    "if (single.IsEdition) sendEdition.Open(single)", "else if (CurrentMenu()) RunFileShortcut(item, single.Name",
    "source: FileMenuSource.Local, directMatch: single", 'AutomationProperties.SetName(menu.Items[^1], title + "　" + full)',
    'UnityMenuHelp(menu.Items[^1], title + "　" + full)',
    "FileMenuChoices(menu, title, saved", "source != FileMenuSource.Local || !CurrentMenu()",
    "RunFileShortcut(item, name, true, source: source, previous: names, menuSnapshot: savedMenu)",
    "sendEdition, listNames: true");
  assert.doesNotMatch(branch, /single.Length|FolderNames|FileMenuSource\.Remote|FileActions\(|UnityImport\(/);
});

test("back from an explicit local choice rechecks the disk without waiting for remote files", () => {
  const restore = quick.split("private async Task RestoreSavedMenu(")[1].split("\n    private ")[0];
  ordered(restore, 'await Request("status")', "await FileChoices(id, default)", "client.Host != owner",
    "ExplorerEntry.ReturnSavedMenu(before, listing, offered)", "FileActions(id, title, previous, probed: config, destination: launch)");
  assert.doesNotMatch(restore, /FileChoices\(id, config\)|UnityImport\(|Request\("remoteFiles"/);
  ordered(quick, "if (localMenu)", "await RestoreSavedMenu(item.Id,", "source == FileMenuSource.Local && previous is { Length: > 1 }",
    "? menuSnapshot : null", "if (savedMenu != null)", "await RestoreSavedMenu(id, title,", "return;");
});

test("back from a menu choice re-reads only the offered filenames, without reusing authorization", () => {
  ordered(menu, "var previous = candidates.Select(candidate => candidate.Name)", "source: source, previous: previous");
  ordered(quick, "entries.Where(e => !e.Folder)", "if (unity && previous.Length > 1)", "previous: previous",
    "bool showPicker =", "scope?.SharedName", "showPicker || scope?.CanReturn", "showPicker ? await PickUnityFile",
    "result != ImportNavigation.Back", "if (showPicker) continue", 'var fresh = await Request("status")',
    "scope.ReturnFiles(await FileChoices(id, fresh))", "await FileActions(id, title, previous", "destination: launch");
});

test("the file tab resolves the chosen archive, prompts on duplicate paths and keeps remote data read-only", () => {
  ordered(menu, "local.Contains(name) ? FileMenuSource.Local : FileMenuSource.Remote",
    "files.Where(f => FilePlace.IsArchive(f.Name))", "ShowProductFile(item, name, source)");
  ordered(open, "if (remote && reveal)", "await FileChoices(item.Id", 'await Request("files", item.Id)',
    "ProjectTransfer.MatchingFiles(listing, name)", "ProjectTransfer.RemoteSources(matches)",
    'f.Text("path") != "" && f.Text("stamp") != ""', "FilePlace.IsArchive(f.Text(pathKey))",
    "DistinctBy(f => f.Text(pathKey), StringComparer.Ordinal)", "if (files.Length == 0) throw",
    "if (editions.Length > 1)", "await PickOne", "if (index < 0) return", "selected = editions[index]",
    "JsonElement.DeepEquals(f, selected)", 'await BrowseSavedArchive(item.Id, selected, remote ? config.Text("remote") : null, origin)');
  assert.doesNotMatch(open, /Path\.Combine|CopyFile|["']pull["']/);
});

test("Explorer only reveals a live registered local file with a matching stamp", () => {
  ordered(menu, "ActionItem(menu, reveal", "ShowProductFile(item, null, item.Saved ? FileMenuSource.Local : FileMenuSource.Folder)");
  ordered(open, "if (reveal)", '["op"] = "local"', '["id"] = item.Id',
    '["path"] = selected.Text("path")', '["stamp"] = selected.Text("stamp")', '["reveal"] = true', "return;");
  ordered(host, '"local" =>', "files::verify", 'flag("reveal")', 'text("stamp")?.is_empty()',
    "db::is_known_local_path", "tauri_plugin_opener::reveal_item_in_dir(file)");
});

test("revealing a named file keeps its source and rechecks the exact choice after disambiguation", () => {
  ordered(open, "bool revealSelection = false", "bool reveal = name == null || revealSelection",
    "if (remote && reveal) throw", "ProjectTransfer.MatchingFiles(folders, name, item.FolderNames)",
    "ProjectTransfer.MatchingFiles(listing, name)", "var files = await Resolve()",
    "if (name == null && source == FileMenuSource.Local && files.Length == 0 && item.FolderNames.Length > 0)",
    "source = FileMenuSource.Folder", "files = await Resolve()", "if (files.Length == 0) throw",
    "selected = editions[index]", "if (!(await Resolve()).Any(f => JsonElement.DeepEquals(f, selected)))",
    "throw new InvalidOperationException(changed)", "if (folder)", '"revealPath"', '"local"');
  assert.equal(open.match(/\bsource = FileMenuSource\./g)?.length, 1);
  assert.doesNotMatch(open, /if \(reveal && source|name = null;/);
});

test("folder-only products and mixed archives preserve the source kind without creating Unity candidates", () => {
  ordered(react, "function collectFileInspectCandidates", "file.isDir || isZipPath(file.path)",
    "function firstSavedLocalPath", "file.localPath", "item.localFiles[0].path");
  const beforeReveal = menu.slice(menu.indexOf("private void AddProductFileActions"), menu.indexOf("if (item.Saved ||"));
  assert.doesNotMatch(beforeReveal, /FolderNames|FileMenuSource\.Folder/);
  ordered(menu, 'source == FileMenuSource.Folder ? "（フォルダ）"', "choose(name, source)",
    "if (item.Saved || item.FolderNames.Length > 0)", "ShowProductFile(item, null, item.Saved ? FileMenuSource.Local : FileMenuSource.Folder)",
    "files.Where(f => FilePlace.IsArchive(f.Name))", "Concat(item.FolderNames.Select(name => (Name: name, Source: FileMenuSource.Folder)))",
    "FileMenuChoices(menu, inspect, places", "ShowProductFile(item, name, source)");
  ordered(open, "if (name == null && source == FileMenuSource.Local && files.Length == 0 && item.FolderNames.Length > 0)",
    "source = FileMenuSource.Folder;", "files = await Resolve()", "if (files.Length == 0) throw");
});

test("folder actions use only the current registration, including after disambiguation", () => {
  ordered(open, "if (source == FileMenuSource.Folder)", 'await Request("productFolders", item.Id)',
    "ProjectTransfer.MatchingFiles(folders, name, item.FolderNames)", 'Path.IsPathFullyQualified(f.Text("path"))',
    'DistinctBy(f => f.Text("path"), StringComparer.Ordinal)', "bool folder = source == FileMenuSource.Folder",
    'f.Text("file") == selected.Text("file")', "if (editions.Length > 1)", "同名のフォルダを選択", "if (index < 0) return",
    "selected = editions[index]", "if (!(await Resolve()).Any(f => JsonElement.DeepEquals(f, selected)))",
    "throw new InvalidOperationException(changed)", "if (folder)", 'string path = selected.Text("path")',
    'if (reveal) await Host.Send(new JsonObject { ["op"] = "revealPath", ["path"] = path })',
    "else await BrowseSavedFile(new(path))", "return;", '["op"] = "local"');
  assert.equal(open.match(/"revealPath"/g)?.length, 1);
  ordered(host, '"revealPath" =>', "crate::file_browser::requested_path", "crate::file_browser::resolve",
    "tauri_plugin_opener::reveal_item_in_dir(resolved)");
});
