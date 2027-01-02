import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../native/LibManor/" + file + ".cs", import.meta.url), "utf8");
const source = read("ProductFileMenu");
const menu = source.slice(0, source.indexOf("private async Task ShowProductFile"));
const quick = read("QuickFiles");

test("shared paths are grouped before a shortcut and rechecked before inspection without direct delivery", () => {
  assert.match(quick, /SharedLocalFile\.Choices\(files, sources\)[\s\S]*?scope\.Local\(sources\)[\s\S]*?UnitySourceChoice\.From/);
  assert.match(quick, /origin == null && recorded == null && update == null && sources is \[var single\][\s\S]*?scope\?\.IsOnlySharedFile\(files, single\) == true\) showPicker = false/);
  const flow = read("UnityImport").split("if (edition is { SharedLocal: true })")[1];
  assert.match(flow, /await FileChoices\(id, default\)[\s\S]*?edition\.MatchesLocal\(current, path, stamp\)[\s\S]*?allowDirect = false;[\s\S]*?sourceLabel = edition\.DisplayLabel;[\s\S]*?await owner.Send\(listing\)/);
  assert.match(read("UnitySourcePicker"), /if \(choice.SharedLocal\) details.Add\(SharedLocalFile.Label\)/);
});

test("a verified shared ZIP can only inspect a single named entry with a fresh group and mandatory review", () => {
  const choice = read("UnitySourceChoice");
  const picker = read("UnitySourcePicker");
  const flow = read("UnityImport");
  assert.match(quick, /UnitySourceChoice\.From\(files, sources, origin\?\.Hit, id, listing\)/);
  assert.match(quick, /sharedPreview: filter.ShortcutEntry != null && choices\[chosen\].SharedLocal \? choices\[chosen\] : null/);
  assert.match(choice, /CanPickEntry => !Remote && !ReviewArchive && \(!SharedLocal \|\| Archive != null\)/);
  assert.match(choice, /CanPickBatch => CanPickEntry && !SharedLocal/);
  assert.match(read("UnityArchiveSelection"), /if \(!choice\.CanPickBatch \|\| count is < 2 or > 256\) return null;\s*if \(drafts\.TryGetValue/);
  assert.match(picker, /state\.Draft\(choice, search, preview\.Count, actions\)[^]*?if \(draft is \{ ArchiveOnly: false \}\)\s*\{\s*batch = LiveButton[^]*?draft\.Batch\(actions\)/);
  assert.match(flow, /if \(previewBatch != null\)[^]*?edition is not \{ SharedLocal: false \}[^]*?throw new InvalidOperationException/);
  assert.match(flow, /sharedPreview != null && \(edition is not \{ SharedLocal: true \}[^]*?entryName == null[^]*?previewBatch != null[^]*?throw new InvalidOperationException/);
  assert.match(flow, /FileChoices\(id, default, includePackageEntries: true\)[^]*?ConfirmSharedIndex[^]*?allowDirect = false;[^]*?owner.Send\(listing\)[^]*?MatchesSharedArchive\(data\)[^]*?origin.Packages\(packages\)[^]*?ConfirmsEntry[^]*?DirectEntry/);
  assert.match(flow, /verifySharedSource: sharedPreview == null \? null : VerifySharedSource/);
  assert.match(flow, /await verifySharedSource\(\);[^]*?channel = owner.BeginReview\(\)[^]*?await ChooseInspectedPackages[^]*?CanConfirm\(review[^]*?await verifySharedSource\(\);[^]*?channel.Send\(new JsonObject \{ \["op"\] = "launch"/);
  const verify = flow.slice(flow.indexOf("async Task VerifySharedSource()"), flow.indexOf("data = await owner.Send(listing)"));
  assert.match(verify, /FileChoices\(id, default, includePackageEntries: true\)[^]*?!sharedPreview.ConfirmSharedIndex[^]*?throw new InvalidOperationException/);
  assert.doesNotMatch(verify, /RecheckFile|UnityImport\(|FileActions|RunFileShortcut/);
});

test("a sole local file must still be the displayed edition before skipping the picker", () => {
  assert.match(quick, /!showPicker && scope\?\.ChangedSingleLocal\(sources\[0\]\) == true[\s\S]*?await FileActions\(id, title, \[sources\[0\]\][\s\S]*?return;[\s\S]*?await UnityImport\(id,/);
});

test("back from an edition menu refreshes the offered siblings and retains the destination", () => {
  assert.match(quick, /origin == null && offered is \{ Length: > 1 \}[\s\S]*?canChooseSource: canReturn, launch: launch[\s\S]*?result == ImportNavigation.Back[\s\S]*?await FileChoices\(item.Id, default\)[\s\S]*?ExplorerEntry.MenuEditions\([\s\S]*?previous, destination: launch/);
});

test("Back after a saved edition restores the exact local flyout, including separately named files", () => {
  assert.match(menu, /saved = candidates.Where\(f => f.Source == FileMenuSource.Local\)[^]*?names = saved.Select\(f => f.Name\)[^]*?ExplorerEntry.SavedMenuFiles\(item, names, savedEditions\)/);
  assert.match(menu, /savedMenu.Contains\(edition\) \? savedMenu : savedEditions\[edition.Name\].ToArray\(\), localMenu: true/);
  const back = quick.split("if (canReturn && result == ImportNavigation.Back")[1].split("var fresh =")[0];
  assert.match(back, /if \(localMenu\)[^]*?!offered.Contains\(edition\)[^]*?RestoreSavedMenu\(item.Id, item.Title, available, offered, launch\);[^]*?return;/);
  assert.doesNotMatch(back, /MenuEditions\(|RunFileShortcut\(|UnityImport\(/);
  assert.match(menu, /localReturn = saved.Length == candidates.Length && names.Any\(savedEditions.Contains\) \? savedMenu : null;[^]*?if \(!CurrentMenu\(\)\) return;[^]*?source: source, previous: previous, menuSnapshot: localReturn/);
  assert.match(quick, /if \(menuSnapshot is \[\]\) previous = null;[^]*?new ExplorerShortcut[^]*?savedMenu: saved/);
});

test("only complete, saved editions of one local catalog entry can expand into menu choices", () => {
  assert.match(menu, /f\.SharedName && local\.Contains\(f\.Name\) && !DuplicateFileNames\(item\)\.Contains\(f\.Name\)/);
  assert.match(menu, /SelectMany\(f => f\.Editions\(\)\)\.Where\(f => f\.Status == "保存済み"\)\s*\.ToLookup\(f => f\.Name, StringComparer\.Ordinal\)/);
  assert.match(menu, /source == FileMenuSource\.Local && versions != null && versions\.Saved\.Contains\(name\)/);
  assert.doesNotMatch(menu, /SharedVariations|SharedEditions|\.Text\("path"\)|Host\.Send/);
});

test("file search offers only verified saved editions and retains the complete review", () => {
  assert.match(read("AssetRow"), /ExplorerEntry.SoleSavedEdition\(value, MainPage.UnityMenuName\)[\s\S]*?ChooseEdition = value is \[var single\] && MainPage.UnityMenuName\(single.Name\) && single.SavedEditions\(\).Length > 1/);
  assert.match(quick, /row.DirectMatch is \{ IsEdition: true \} exact\) OpenEdition\(row.Item, exact, true\)/);
  assert.match(read("DownloadStatusActions"), /"Unity　" \+ variation[\s\S]*?SoleSavedEdition\(entries, UnityMenuName\)[\s\S]*?OpenEdition\(item, saved, true\)[\s\S]*?DescribeEdition\(open, saved\)/);
  assert.match(quick, /row.ChooseEdition \|\| row.Entries.Length > 1[\s\S]*?AddMatchingEntries\(menu, row.Item, row.Entries\)/);
  assert.match(quick, /bool CurrentMenu\(\)[^]*?client.Host != owner[^]*?ReferenceEquals\(snapshot, workspace.State\)[^]*?var offered = matched\[entry.Name\].ToArray\(\);\s*foreach \(var saved in offered\)[^]*?saved.Variation[^]*?if \(!CurrentMenu\(\)\) return;[^]*?OpenMenuEdition\(item, saved, savedMenu.Contains\(saved\) \? savedMenu : offered, localMenu: true\)[^]*?entry.Ambiguous \? "版を確認"/);
  assert.match(read("DownloadStatusActions"), /entry.SavedEditions\(\).Length > 0[\s\S]*?AddMatchingEntries\(menu, item, entries\)/);
});

test("the file search row opens a scoped picker directly only when all choices are saved Unity files", () => {
  const row = quick.slice(quick.indexOf("else if (row.ChooseEdition ||"), quick.indexOf("private void OpenMatchedEntry"));
  assert.match(row, /!button.IsLoaded \|\| !CurrentFileRow\(row\)[^]*?client.Host != null && ExplorerEntry.SavedRowChoices\(row.Item, row.Entries, UnityMenuName\) is \{ Length: > 1 \} saved/);
  assert.match(row, /OpenProductFiles\(row.Item.Id, row.Item.Title,\s*scope: ExplorerShortcut.ForSavedMatches\(row.Item, UnityMenuName, saved\)\)[^]*?return;\s*\}\s*var menu = new MenuFlyout\(\);[^]*?AddMatchingEntries\(menu, row.Item, row.Entries\)/);
  assert.doesNotMatch(row, /UnityImport\(|ShowPanelProduct\(|workspace.Selected/);
  assert.match(quick, /scope\?\.CheckSavedPicker\(files\);[^]*?scope\.Local\(sources\)[^]*?scope\?\.SavedPicker == true[^]*?await PickUnityFile\(/);
});

test("matching file menus offer a searchable local picker and a scoped way back", () => {
  assert.match(quick, /ExplorerEntry.SavedMatches\(item, entries, UnityMenuName, matched\)[^]*?savedMenu.Length > 1[^]*?AddSavedUnityPicker\(menu, item, savedMenu, CurrentMenu\)/);
  const picker = quick.split("private void AddSavedUnityPicker(")[1].split("private void AddMatchingEntries(")[0];
  assert.match(picker, /検索してUnityで開く（保存済み \{savedMenu.Length:N0\} 件）…[^]*?if \(!current\(\)\) return;[^]*?scope: ExplorerShortcut.ForSavedMatches\(item, UnityMenuName, savedMenu\)/);
  assert.doesNotMatch(picker, /RunFileShortcut|UnityImport|FileActions\(|remoteHints|workspace\.Selected/);
  assert.match(quick, /menuSnapshot: !hasRemote && entry.Saved && savedMenu.Length > 1 \? savedMenu : null/);
});

test("even a single saved variant of a shared filename is identified before a click", () => {
  assert.match(menu, /versions\.Saved\[choices\[0\]\.Name\]\.Take\(2\)\.ToArray\(\) is \[var only\][\s\S]*?InspectionDisplay\.Label\(only\.Variation\)[\s\S]*?versions\.Open\(only\)[\s\S]*?return;[\s\S]*?new MenuFlyoutSubItem/);
  assert.match(menu, /choices\.Length == 1[\s\S]*?choices\[0\]\.Source != FileMenuSource\.Local \|\| versions\?\.Saved\.Contains\(choices\[0\]\.Name\) != true[\s\S]*?new MenuFlyoutSubItem/);
  assert.match(menu, /foreach \(var saved in versions\.Saved\[name\]\)[\s\S]*?InspectionDisplay\.Label\(name\)[\s\S]*?InspectionDisplay\.Label\(saved\.Variation\)[\s\S]*?AutomationProperties\.SetName\(entry, text\)[\s\S]*?entry\.Click \+= \(_, _\) => versions\.Open\(saved\)/);
  assert.match(menu, /if \(!IsLoaded \|\| busy \|\| client\.Host != owner\) return false;\s*if \(ReferenceEquals\(snapshot, workspace\.State\)\) return true;[^]*?if \(CurrentMenu\(\)\) open\(edition\)/);
});

test("search reveals or browses only the saved editions within the matched filenames", () => {
  const places = quick.slice(quick.indexOf("var matched = entries.SelectMany"), quick.indexOf("private void RunFileShortcut"));
  assert.match(places, /entries\.SelectMany\(e => e\.SavedEditions\(\)\)[\s\S]*?client\.Host != owner[\s\S]*?ReferenceEquals\(snapshot, workspace\.State\)\) OpenEditionPlace\(item, edition, reveal\)/);
  assert.match(places, /matched\.Contains\(e\.Name\)[\s\S]*?e\.Folder \? FileMenuSource\.Folder[\s\S]*?MatchedPlaces\(true\)[\s\S]*?FilePlace\.IsArchive\(p\.Name\)[\s\S]*?MatchedPlaces\(false\)/);
  assert.doesNotMatch(places, /item\.FileDetails|Host\.Send/);
});

test("Unity, reveal and file-tab commands reuse verified edition lookups without widening project or search scope", () => {
  assert.match(menu, /ForEditions\(edition => OpenMenuEdition\(item, edition,[^]*?savedEditions\[edition.Name\].ToArray\(\), localMenu: true\)\)/);
  assert.equal(menu.match(/item, sendEdition\)/g)?.length, 2);
  assert.match(menu, /checkRemote && RemoteUnresolved\(item\.Id\)[\s\S]*?RunFileShortcut\(item, null, true\)[\s\S]*?FileMenuChoices\(menu, unity/);
  assert.match(menu, /files\.Where\(f => f\.Source == FileMenuSource\.Local\)[\s\S]*?FileMenuChoices\(menu, reveal, locations[\s\S]*?OpenEditionPlace\(item, edition, true\)/);
  assert.match(menu, /FileMenuChoices\(menu, inspect, places[\s\S]*?OpenEditionPlace\(item, edition, false\)/);
  assert.match(menu, /EditionMenu\? versions = null/);
  assert.doesNotMatch(read("ProjectProductMenu"), /ForEditions\(|new EditionMenu/);
  // The filename submenu is scoped to the displayed editions. Never take
  // its choices from the complete product's edition lookup.
  assert.doesNotMatch(quick, /ForEditions\(|new EditionMenu(?!\(matched, )/);
  assert.match(quick, /var matched = entries\.SelectMany\(e => e\.SavedEditions\(\)\)[^]*?new EditionMenu\(matched, edition =>[^]*?CurrentMenu\(\) && savedMenu\.Contains\(edition\)[^]*?OpenMenuEdition\(item, edition, savedMenu, localMenu: true\)/);
  assert.match(quick, /OpenEditionPlace\([\s\S]*?ExplorerEntry\.ResolveEdition\(files\.EnumerateArray\(\)\.ToArray\(\), edition\)/);
  assert.match(quick, /OpenVerifiedEdition\([\s\S]*?var available = files\.EnumerateArray\(\)\.ToArray\(\);[\s\S]*?ExplorerEntry\.ResolveEdition\(available, edition\)/);
  assert.doesNotMatch(menu, /UnityImport\(|BrowseSavedArchive\(/);
});
