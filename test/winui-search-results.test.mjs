import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const native = file => read("native/LibManor/" + file + ".cs");
const page = native("SearchPage");
const mixed = native("QuickFiles").split("private Button? MixedSavedShortcut(")[1].split("private void OpenRowFiles")[0];
const files = native("WorldFiles");
const react = read("src/pages/SearchPage.tsx");
const xaml = read("native/LibManor/MainPage.xaml");

function ordered(text, ...parts) {
  let start = 0;
  for (const part of parts) {
    const i = text.indexOf(part, start);
    assert.ok(i >= 0, part);
    start = i + part.length;
  }
}

test("global search follows React group order and uses the same virtualized product cards as Worlds", () => {
  const names = ["画面と設定", "アバター", "マイセット", "プロジェクト", "アセット", "ワールド"];
  ordered(react, ...names.map(name => "<h2>" + name + " "));
  ordered(page, ...names.map(name => 'Section("' + name + '"'));
  assert.ok(page.includes('Section("画面と設定", locations, 8)'));
  assert.ok(page.includes('Section("マイセット", sets, 8)'));
  assert.match(page, /ItemTemplateSelector = new SearchTemplates.*"ProductCard".*"SearchDestination"/);
  assert.match(xaml, /ItemTemplate="\{StaticResource ProductCard\}"/);
  assert.match(page, /BindDestination\(body, e.NewValue as SearchHit\)/);
  assert.match(page, /ChangeView\(null, saved.Offset/);
});

test("one expansion reveals every remaining match of the chosen group and keeps its place on return", () => {
  ordered(react, "appExpanded ? foundApp : foundApp.slice", "setsExpanded ? foundSets : foundSets.slice");
  ordered(page, "searchPositions.GetValue(current", "saved.Expanded.Contains(name) ? hits.Length : Math.Min(hits.Length, batch)",
    "entries.AddRange(hits.Take(take))", "if (take == hits.Length) return", "hits.Length - take",
    "if (!Current() || !saved.Expanded.Add(name)) return", "saved.Focus = Key(hits[take])", "saved.Offset", "Display();",
    "list.ItemsSource = entries", "!ReferenceEquals(list.ItemsSource, entries)", "ChangeView(null, saved.Offset");
});

test("nonempty searches share live project discovery across keystrokes without exposing stale paths", () => {
  ordered(react, "api.unityProjects()", "setProjects(value)", "filterProjects(projects.projects");
  ordered(page, "if (search.Terms.Length == 0)", "return page;", "view.Results = list",
    "source.Host != null && projectSource == source", "ProjectBrowseModel.Index",
    "source.Host != null && projectSource != source ? DetectOnArrival(page) : page");
  const arrival = native("LiveProjects").split("FrameworkElement DetectOnArrival(")[1].split("private FrameworkElement ProjectActions")[0];
  ordered(arrival, "projectSource == source", "if (busy)", "pendingProjectArrival = Detect", "bool searching = route.Kind == Screen.Search",
    "var snapshot = workspace.State", 'source.Discovery.ReadAsync(() => Request("projects"))',
    "client != source || projectSource == source || result == null || workspace.State != snapshot",
    "route.Kind != Screen.Search || searchView?.Results is not { IsLoaded: true } list",
    "searchPositions.TryGetValue(route, out var position)", "position.Offset = scroll.VerticalOffset", "await UpdateProjects(result)");
  assert.doesNotMatch(arrival, /projectOpen|GlobalSearch\.Text\s*=|SearchNow\(|Navigate\(/);
});

test("an empty path lookup waits for discovery and has a fallback if the host fails", () => {
  ordered(page, "bool pendingProjects = source.Host != null && projectSource != source",
    'pendingProjects ? "プロジェクトを検索しています…"', "projectError ?", "に一致するものがありません。",
    "view.ProjectLookupFailed =", "if (!Current() || projectError) return", "pendingProjects = false",
    "プロジェクトの保存先を検索できません", "UpdateSummary();");
  ordered(native("LiveProjects"), "if (searching) searchView?.ProjectLookupFailed?.Invoke()",
    "await UpdateProjects(result)", "finally", "workspace.State == snapshot", "searchView?.ProjectLookupFailed?.Invoke()");
});

test("early saved pickers keep their count while discovery owns the host, and recover on failure or recycling", () => {
  const picker = native("DownloadStatusActions").split("private Button SavedPickerButton(")[1].split("private Button? DownloadStatusAction(")[0];
  ordered(picker, "FileLink(caption)", "route.Kind == Screen.Search && current == null",
    "current = BindSearchPicker(button, item, hint)", "button.Click +=", "busy || !button.IsLoaded",
    "owner != client.Host", "!ReferenceEquals(state, workspace.State)", "current?.Invoke() == false", "OpenProductFiles(");
  const binding = page.split("private Func<bool> BindSearchPicker(")[1].split("private Button? SearchSavedShortcut(")[0];
  ordered(binding, "view == searchView", "view.ProjectLookupFailed == null", "ReferenceEquals(source, route)",
    "!composingSearch", "GlobalSearch.Text == source.Key", "button.DataContext is AssetRow row",
    "ReferenceEquals(row.Item, item)", "CurrentFileRow(row)");
  ordered(binding, "bool ready = view.ProjectLookupFailed == null", "プロジェクトの確認中", "button.IsEnabled = ready",
    "AutomationProperties.SetName(button, label)", "ToolTipService.SetToolTip(button, label)",
    "Update();", "button.Loaded +=", "Update();", "view.ProjectLookupFinished += Update",
    "button.Unloaded +=", "view.ProjectLookupFinished -= Update");
  assert.doesNotMatch(binding, /button\.Content\s*=|OpenProductFiles\(|LiveWork\(|DispatcherQueue/);
  ordered(page, "ProjectLookupFailed = null", "ProjectLookupFinished?.Invoke()", "ProjectLookupFinished = null",
    "if (pendingProjects) view.ProjectLookupFailed =", "if (!Current() || projectError) return", "view.FinishProjectLookup()");
});

test("the completed lookup is attached only to its original page, route, host and snapshot", () => {
  ordered(page, "page.IsLoaded", "searchView == view", "ReferenceEquals(current, route)",
    "ReferenceEquals(state, workspace.State)", "ReferenceEquals(client, source)", '["op"] = "searchProducts"',
    "search.FindInStages(state, fullText, returning ? null : Present, token)",
    "page.Unloaded += Cancel", "(found, partial) = await Lookup(pending.Token)", "catch (OperationCanceledException)", "if (!Current()) return;",
    "LibrarySearch.SameRows(displayed, found)", "void Present(", "if (!Current()) return;", "SearchLocations(search, state)", "list.ItemsSource");
  ordered(native("LibrarySearch"), "await Task.WhenAny(fullText", "local = await Match()", "token.ThrowIfCancellationRequested()",
    "showLocal(local)", "await fullText", "catch (Exception error)", "local ?? await Match()");
  assert.match(native("MainPage.xaml"), /searchView = null;\s*PageHost.Children.Clear\(\)/);
});

test("matching files and folders use separate exact names and keep other versions behind a disclosure", () => {
  ordered(native("ProductCards"), "row.SearchMatch?.Description", "row.SearchMatch?.Variation", "CardFiles(item, row.SearchMatch)");
  ordered(files, "match.MatchedFiles.ToHashSet(StringComparer.Ordinal)", "match.MatchedFolders.ToHashSet(StringComparer.Ordinal)",
    "names.Contains(file.Name)", "file.Variation == match.MatchedEdition.Variation", "files.Where(Matched)", "folders.Where(paths.Contains)", "files.Where(f => !Matched(f))",
    "folders.Where(f => !paths.Contains(f))", "ほかのファイル・フォルダー", "fold.Expanding", "AddCardFiles(body, item, other, remaining, compact)",
    "return list;", "FileShortcut(item)");
  assert.ok(!page.includes("match.File"));
  assert.ok(files.includes("ShowProductFile(item, name, source)"));
  assert.ok(files.includes("FileShortcut(item, name)"));
});

test("search cards offer saved Unity sources before long listings without widening a file or edition match", () => {
  const cards = native("ProductCards");
  ordered(cards, "row.SearchMatch is { } match", "SearchSavedShortcut(match)", "badges.Children.Add(shortcut)",
    "foreach (var variation in item.Variations)", "AddCardAvatars(content, item)", "CardFiles(item, row.SearchMatch)");
  const shortcut = page.split("private Button? SearchSavedShortcut(")[1].split("\n    }")[0];
  ordered(shortcut, "client.Host == null || route.Kind != Screen.Search", "if (match.MatchedFiles.Length > 0) return AvatarSavedMatches(item, match);",
    "if (match.Variation || match.MatchedFolders.Length > 0) return null;", "SharedName: false",
    "!ExplorerEntry.SavedUnity(item, UnityMenuName)", "return DownloadStatusAction(item, []);");
  assert.doesNotMatch(shortcut, /workspace\.Selected|UnityImport\(|RunFileShortcut\(/);
});

test("a whole-product search hit retains its named local file after a remote sibling appears", () => {
  ordered(react, "const ProductSearchChunk", "<ItemCard", "item={probed.get(item.boothId) ?? item}");
  ordered(read("src/pages/AvatarDetailPage.tsx"), "const unityPath = savedPath ?? remoteOpenPath",
    "isUnityOpenableName(unityPath)", "target={{ path: unityPath, boothId: item.boothId }}");
  const shortcut = page.split("private Button? SearchSavedShortcut(")[1].split("private void BindSearchEditBadge")[0];
  ordered(shortcut, "return AvatarSavedMatches(item, match)", "match.Variation || match.MatchedFolders.Length > 0",
    "MixedSavedShortcut(item,", "return DownloadStatusAction(item, [])");
  ordered(mixed, "!workspace.State.RemoteConfigured", "ExplorerEntry.RemoteNames(item, [], UnityMenuName) is not { Length: > 0 } names",
    "var shortcut = ExplorerLabels.LocalShortcut.Read(item, UnityMenuName)", "var (local, options) = shortcut");
  ordered(mixed, "InspectionDisplay.Label((local.Name", "local.Variation", "手元→Unity", "リモートは確認しません",
    "AutomationProperties.SetName(button, hint)", "ToolTipService.SetToolTip(button, hint)",
    "Update(item.Id)", "checks.Changed += Update", "checks.Changed -= Update", "TrackRemoteItem(button, item.Id",
    "localOnly = shortcut.ForStatus(status) != default", "Update(item.Id)", "}, names)");
  ordered(native("ExplorerLabels"), "record struct LocalShortcut", "ExplorerEntry.OfflineLocalFile(item, supported)",
    "file == null ? SavedUnityChoices(item, supported, remoteConfigured: false)", "ForStatus(string status)",
    'status is "" or "pending" or "offline" or "unity" ? this : default');
  ordered(native("QuickFiles"), "bool CanUseLocalAction(string id, string[] names) => RemoteUnresolved(id)",
    "ReferenceEquals(hintLibrary, workspace.State)", 'hint.Status == "unity"', "hint.UnityFiles?.Overlaps(names) == true");
});

test("mixed search hits count local choices and always use the explorer's saved-only picker for multiple editions", () => {
  ordered(mixed, "ExplorerLabels.LocalShortcut.Read(item, UnityMenuName)", "if (shortcut == default) return null",
    "bool localOnly = true", "手元→Unity…　{options.Count:N0} 件",
    'button.Content = localOnly ? caption : general', "options.Hint", "手元のみ（リモートは確認しません）",
    "localOnly = shortcut.ForStatus(status) != default", "button.Click +=", "!current(button)",
    "if (!localOnly)", "!CanUseLocalAction(item.Id, names)", "if (options != null)", "OpenProductFiles(item.Id, item.Title",
    "scope: ExplorerShortcut.ForSavedPicker(item, UnityMenuName, options)", "else if (local != null)");
  const picker = mixed.split("if (options != null)")[1].split("else if (local != null)")[0];
  assert.doesNotMatch(picker, /RunFileShortcut|FirstOrDefault|\[0\]|UnityImport|RemoteSources/);
});

test("the local search shortcut rejects recycled cards or changed editions and keeps inspection on the normal path", () => {
  ordered(page, "MixedSavedShortcut(item, button => button.DataContext is AssetRow row &&",
    "ReferenceEquals(row.SearchMatch, match) && CurrentFileRow(row)");
  ordered(mixed, "button.Click +=", "!button.IsLoaded", "client != owner", "checks != CurrentFileChecks",
    "!current(button)", "if (!localOnly) { RunFileShortcut(item, null, true); return; }",
    "!CanUseLocalAction(item.Id, names)", "ExplorerEntry.OfflineLocalFile(item, UnityMenuName)", "fresh.Name != local.Name",
    "fresh.Variation != local.Variation", "fresh.Bytes != local.Bytes", "LiveMessage(", "return;",
    "checks.ForFile(item.Id, local)", "RecheckCard(item, missing)",
    "RunFileShortcut(item, local.Name, true, source: FileMenuSource.Local, directMatch: local)");
  assert.doesNotMatch(mixed, /workspace\.Selected|UnityImport\(|FileActions\(|RetryRemoteItem|remoteFiles/);
});

test("only a current whole-product search result can offer the combined local and remote picker", () => {
  ordered(native("ProductMenu"), "var match = useSelection ? workspace.MatchFor(item) : fileMatch",
    "if (entries.Length > 0) AddMatchingEntries(menu, item, entries, context: true)",
    "Variation: true, MatchedFiles.Length: 0, MatchedFolders.Length: 0", "else AddProductFileActions(menu, item)");
  const menu = native("ProductFileMenu").split("private void AddProductFileActions(")[1];
  ordered(menu, "route.Kind == Screen.Search ? searchView?.Products.FirstOrDefault", "ReferenceEquals(row.Item, item)",
    "row.SearchMatch is", "Variation: false, MatchedFiles.Length: 0, MatchedFolders.Length: 0", "bool CurrentMenu()",
    "if (searchRow != null && !CurrentFileRow(searchRow)) return false", "ReferenceEquals(snapshot, workspace.State)",
    "checkRemote && RemoteUnresolved(item.Id)", "リモートも確認してUnityで開く…",
    "FileMenuChoices(menu, unity, candidates", "if ((IsExplorer || searchRow != null || avatarPage != null) && saved.Length > 0 && saved.Length < candidates.Length)",
    "リモートも含めてUnityで開く…", "if (CurrentMenu()) RunFileShortcut(item, null, true)");
});

test("a search matching only a catalog variation needs an explicit expansion before showing unrelated files", () => {
  ordered(native("ProductCards"), "row.SearchMatch is { Variation: true, MatchedFiles.Length: 0, MatchedFolders.Length: 0 }",
    "該当する配布ファイルは特定できません", 'Header = "商品の全ファイルを見る"',
    "all.Expanding +=", "all.Content ??= CardFiles(item, null)", "else content.Children.Add(CardFiles(item, row.SearchMatch))");
});

test("preview and drag use the individual search hit even if the explorer has a batch selection", () => {
  ordered(page, "e.ClickedItem is AssetRow row && ProductPreviewActive", "ShowPanelProduct(row.Item)");
  ordered(page, "Ancestor<ButtonBase>(source)", "VirtualKey.Application", "ShowProductMenu(container, row.Item)",
    "VirtualKey.Enter", "ShowPanelProduct(row.Item)", "VirtualKey.Up", "ShowPanelProduct(next.Item)");
  assert.ok(!page.includes("SelectProduct("));
  ordered(native("Inspector"), "void PreviewRow", "if (row.SearchMatch != null) ShowPanelProduct(row.Item)", "else SelectProduct");
  ordered(native("Pins"), "SearchMatch: not null", "StartSetDrag(e, hit.Item, [hit.Item], false)", "return;", "workspace.IsSelected");
  assert.ok(native("ExplorerCommands").includes("searchView != null ? searchView.Products : rows"));
});
