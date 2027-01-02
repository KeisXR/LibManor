import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const menu = source("ProjectProductMenu");

test("project results keep saved and verified remote Unity actions in the main batch like ItemCard", () => {
  const card = readFileSync(new URL("../src/pages/AvatarDetailPage.tsx", import.meta.url), "utf8");
  assert.match(card, /const present = item\.downloads\.filter\(\(file\) => file\.state !== "missing"\)[^]*?present\.map\(row\)[^]*?foldMissing \?/);
  const rows = source("ProjectFileRows");
  assert.match(rows, /var local = rows\.Where\(r => r\.Saved\)[^]*?WorldFileRows\(local, r => Row\(r, r\.File\.Status\), overflow: null\)/);
  assert.match(rows, /var shared = rows\.Where\(r => r\.Shared\)[^]*?WorldFileRows\(shared,[^]*?"ほかの版を確認"\)/);
  assert.match(rows, /remaining = rows\.Where\(r => !r\.Saved && !r\.Shared\)[^]*?available = remaining\.Where\(Found\)[^]*?WorldFileRows\(available, r => Row\(r, "リモート", true\), overflow: null\)/);
  assert.match(rows, /rest = remaining\.Where\(r => !Found\(r\)\)[^]*?rest\.Length < 4 \|\| origin\.Hit != null[^]*?SavedDetails\(/);
  assert.match(source("WorldFiles"), /if \(overflow == null \|\| files\.Length <= visible\)\s*\{\s*AppendBatch\(rows, files, draw\);/);
});

test("saved project rows probe on demand and only offer a confirmed push for a unique local edition", () => {
  const page = readFileSync(new URL("../src/pages/ProjectDetailPage.tsx", import.meta.url), "utf8");
  const card = readFileSync(new URL("../src/pages/AvatarDetailPage.tsx", import.meta.url), "utf8");
  assert.match(page, /shownSuggestionItems\.map[\s\S]*?<ItemCard/);
  assert.match(card, /file\.state === "local" && item\.remoteConfigured && item\.remoteReachable[\s\S]*?push\(file\)/);
  const rows = source("ProjectFileRows");
  assert.match(source("ProjectDistribution"), /Saved => !Shared && File\.Status == "保存済み"/);
  assert.match(rows, /if \(file.IsEdition\)[\s\S]*?return;\s*\}[\s\S]*?if \(row.Saved && library.RemoteConfigured && owner.Host != null && BoothProductUrl\(item\) != null\)\s*Add\("リモートへコピー…"/);
  const push = rows.split('Add("リモートへコピー…"')[1].split("if (row.Shared")[0];
  assert.match(push, /panel.IsLoaded && client == owner[\s\S]*?route.Key == origin.Project.Id[\s\S]*?Request\("status"\)[\s\S]*?FileChoices\(item.Id, config\);\s*if \(!Current\(\)\) return;\s*var files = selected.Files/);
  assert.match(push, /files is not \[var one\][\s\S]*?!one.Flag\("copyAllowed"\)[\s\S]*?one.Flag\("sharedLocal"\)[\s\S]*?one.Text\("stamp"\) == ""[\s\S]*?!= file.Variation[\s\S]*?VerifiedBytes\(one\) != file.Bytes/);
  assert.match(push, /if \(one.Text\("remoteState"\) == "local"\)\s*await CopyFile\(item.Id, one, true, config, selected\);\s*else\s*await FileActions\(item.Id, item.Title, files, probed: config, origin: selected[\s\S]*?== "both"[\s\S]*?内容を照合/);
  assert.doesNotMatch(push, /Host.Send|CompareRemote\(|UnityImport\(/);
  assert.match(source("LiveFiles"), /if \(!await ConfirmLive\(push[\s\S]*?return;\s*var result = await Host.Send\(TransferRequest\(push/);
});

test("project menu keeps the project, limits locations to matched distributions and re-resolves paths", () => {
  assert.match(menu, /!origin\.Unresolved[\s\S]*?FileActions\(id, title, origin: origin\)/);
  assert.match(menu, /origin\.Hit == null \|\| origin\.Hit\.Names\.Contains\(file\.Name\)/);
  assert.match(menu, /FolderNames\.Where\(_ => origin\.Hit == null\)/);
  assert.match(menu, /ShowProductFile\(asset, name, source, revealSelection: reveal,\s*origin: reveal \|\| source == FileMenuSource.Folder \? null : origin\)/);
  assert.match(menu, /else if \(origin\.Hit == null && [^\n]+[\s\S]*?ShowProductFile\(target, null, FileMenuSource\.Local/);
  assert.doesNotMatch(menu, /sourcePath|Host\.Send|RunFileShortcut|AddProductFileActions|UnityImport\(/);
});

test("opening a project archive from the row or menu keeps that project and only its matching entries", () => {
  const open = source("ProductFileMenu");
  assert.match(source("ProjectFileRows"), /ShowProductFile\(item, name, source, origin: origin\)/);
  assert.match(open, /ProjectImport\? origin = null\)[\s\S]*?scope = ProjectShortcut\(item, origin, name, source\);\s*origin = origin.Narrow\(name\)/);
  assert.match(open, /ProjectTransfer.MatchingFiles\(listing, name\);\s*scope\?\.CheckProject\(item.Id, origin, name, matches\)/);
  assert.match(open, /BrowseSavedArchive\(item.Id, selected, remote \? config.Text\("remote"\) : null, origin\)/);
  const panel = source("PanelFiles");
  assert.match(panel, /var archiveOrigin = origin\?\.Narrow\(file.Text\("file"\)\)[\s\S]*?Origin = archiveOrigin/);
  assert.match(panel, /importEntries.Contains\(inner\)[\s\S]*?BrowseUnityButton\(place\.Source\?\.Product, place\.DiskPath, place\.Source, inner, menu,\s*place\.Origin, place\.LibrarySource\)/);
  assert.match(panel, /BrowseUnityButton\(archive\?\.Product, place\.DiskPath, archive, origin: place\.Origin,\s*librarySource: place\.LibrarySource, results: CurrentResults\)/);
});

test("project edition actions retain their target and ignore name-only remote hints", () => {
  const rows = source("ProjectFileRows");
  assert.match(rows, /origin.Narrow\(name, file\)[\s\S]*OpenVerifiedEdition\(item, file, true, selected\)[\s\S]*ShowEditionPlace\(item, file, false, selected\)/);
  assert.match(rows, /remaining.Where\(r => !r.File.IsEdition\)/);
  assert.match(menu, /MatchedEdition is \{ \} chosen[\s\S]*chosen.Status == "保存済み"[\s\S]*OpenEditionPlace\(asset, chosen, false, origin\)/);
  const quick = source("QuickFiles");
  assert.match(quick, /BrowseSavedArchive\(item.Id, file, origin: origin\)/);
  assert.match(quick, /OpenVerifiedEdition\(Asset item[\s\S]*?UnityImport\(item.Id, file.Text\("path"\), file.Text\("stamp"\),\s*origin: origin/);
  const suggestions = source("ProjectSuggestions");
  assert.match(suggestions, /if \(origin.Hit\?\.MatchedEdition != null\) return null;[\s\S]*?ProjectSavedButton\(asset, origin,[\s\S]*?var unity = FileLink\("Unityで開く"/);
  assert.match(suggestions, /f.Text\("variation"\) == chosen.Variation[\s\S]*matching.Length == 1 \? matching : \[\]/);
});

test("installed and suggested rows expose the same scoped Unity menu to keyboard and more buttons", () => {
  const rows = source("ProjectSuggestions");
  const installed = source("LiveProjects").split("Button AddProduct(StackPanel target, ProjectMatch row)")[1];
  assert.match(installed, /ProjectProductMenu\(button, product, asset, origin, Open, menu =>[\s\S]*?if \(asset != null && state.Complete && RowCurrent\(\)\)\s*{\s*ProjectUnityMenu\(menu, asset, origin, state, product, RowCurrent, Recheck, allSources\)/);
  assert.match(installed, /Flyout = button\.ContextFlyout/);
  assert.match(rows, /ProjectProductMenu\(item, product, hit\.Asset, origin, OpenSuggestion, menu =>[\s\S]*?ProjectUnityMenu\(menu, hit.Asset, origin, scan, product, Current, Recheck, allSources\)/);
  assert.match(rows, /Flyout = item\.ContextFlyout/);
  assert.match(menu, /button\.ContextFlyout = menu/);
  assert.match(menu, /VirtualKey\.Application[\s\S]*?VirtualKey\.F10[\s\S]*?Down\(VirtualKey\.Shift\)[\s\S]*?menu\.ShowAt\(button\)/);
  assert.match(menu, /BoothProductUrl\(target\)[\s\S]*?OpenBoothProduct\(target\)/);
  assert.match(menu, /AddProductSetActions\(menu, asset, \[asset\]\)/);
});

test("a scan row cannot hand off after a filter, project or result change, or while a delivery is pending", () => {
  const page = source("LiveProjects").split("void DrawProducts(StackPanel results")[1];
  assert.match(page, /bool Current\(\) => panel\.IsLoaded && client == source && request == version &&\s*ReferenceEquals\(resultHost.Content, results\)/);
  const guard = page.split("bool RowCurrent() =>")[1].split(";")[0];
  assert.match(guard, /Current\(\) && button\.IsLoaded &&\s*!input\.Composing/);
  assert.match(guard, /search\.Text == rowQuery && view\.Query == rowQuery && activeFilter == rowFilter/);
  assert.match(guard, /route.Kind == Screen.Project && route.Key == project.Id && source == projectSource/);
  assert.match(guard, /source.Host != null && workspace.State == library && project.State == "ok" &&\s*library.Projects.Contains\(project\) && !source.Discovery.Deliveries.Pending\(project.Id\)/);
  assert.doesNotMatch(guard, /verdict|sourcePath/);
});

test("detached suggestion actions stop before opening files, resolving dependencies or launching an import", () => {
  const candidates = source("ProjectSuggestions");
  assert.match(candidates, /ProjectFileButtons\(commands, origin, hit.Asset, product, hit.Local > 0, hit.Probe, scan, Recheck, Current\)[^]*?ProjectProductMenu\(item[^]*?current: Current\);[^]*?NeedsButton\(project, product, origin.Hit, Current\)/);
  assert.match(candidates, /void Open\(bool unity\)[^]*?if \(!current\(\)\) return;\s*await OpenProductFiles/);
  assert.match(candidates, /private Button NeedsButton\([^]*?if \(current\?\.Invoke\(\) == false\) return;[^]*?"projectNeeds"[^]*?client.Host != owner \|\| current\?\.Invoke\(\) == false/);
  assert.match(menu, /if \(current != null\)[^]*?menu.Opening[^]*?if \(!current\(\)\) menu.Items.Clear\(\);[^]*?button.Unloaded[^]*?menu.Hide\(\)/);
  assert.match(source("ProjectFileRows"), /!panel.IsLoaded \|\| client != owner \|\| workspace.State != library[^]*?route.Key != origin.Project.Id[^]*?!library.Projects.Contains\(origin.Project\)[^]*?owner.Discovery.Deliveries.Pending\(origin.Project.Id\)\) return;\s*await run\(\);/);
});

test("a project menu can choose a saved or verified remote Unity file without losing the project or search", () => {
  const react = readFileSync(new URL("../src/components/ProductContextMenu.tsx", import.meta.url), "utf8");
  assert.match(react, /unityCandidates\.length === 1[\s\S]*?unityCandidates\.length > 1[\s\S]*?label: "Unityで開く"[\s\S]*?children: unityCandidates\.map/);
  const suggestions = source("ProjectSuggestions");
  assert.match(suggestions, /bool Attached\(\) => section.IsLoaded && client == owner && workspace.State == library &&\s*route.Kind == Screen.Project && route.Key == project.Id && library.Projects.Contains\(project\)/);
  assert.match(suggestions, /bool Active\(\) => Attached\(\) && section.IsExpanded && view.SuggestionsOpen &&\s*snapshot\?\.Current\(\) == true && owner.Host != null &&\s*project.State == "ok" && !owner.Discovery.Deliveries.Pending/);
  assert.match(suggestions, /bool Valid\(\) => ticket == generation && owner == projectSource && !input.Composing && query.Text == rowQuery &&\s*view.SuggestionQuery == rowQuery && Active\(\);[^]*?bool Current\(\) => Valid\(\) && item.IsLoaded/);
  assert.match(menu, /menu\.Opening[\s\S]*?!origin.Unresolved[\s\S]*?addUnity\?\.Invoke\(menu\);\s*ActionItem\(menu, "配布ファイルを見る"/);
  const shortcut = menu.split("private void ProjectUnityMenu(")[1].split("private void ProjectProductMenu(")[0];
  assert.match(shortcut, /!remoteUnavailable[\s\S]*?hint.Status == "unity" && hint.Until > Environment.TickCount64[\s\S]*?ProjectDistribution.UnityChoices\(item, origin, scan, product, UnityMenuName, remote\)/);
  assert.match(shortcut, /choices.Length > 1 \? new MenuFlyoutSubItem[\s\S]*?var expected = \(file.Name, file.Variation, file.Bytes, file.IsEdition\)/);
  assert.match(shortcut, /!current\(\) \|\| Choices\(\).Where\(c => c.Source == source[\s\S]*?== expected\).ToArray\(\) is not \[var chosen\][\s\S]*?await OpenProjectDistribution\(item, origin, chosen.File, source\)/);
  assert.doesNotMatch(shortcut, /"launch"|sourcePath|UnityImport\(|Host\.Send|RunFileShortcut|ProjectScan\.Read|Request\(/);
  const rows = source("ProjectFileRows");
  assert.equal(rows.match(/=> OpenProjectDistribution\(item, origin, file, source\)/g)?.length, 2);
  assert.match(rows, /Task OpenProjectDistribution\([\s\S]*?origin.Narrow\(name, file\) : origin.Narrow\(name\)[\s\S]*?OpenVerifiedEdition\(item, file, true, selected\)[\s\S]*?OpenProductFiles\([\s\S]*?origin: selected,[\s\S]*?ProjectShortcut\(item, origin, name, source\)/);
});

test("mixed project results replace the two product buttons with one primary saved shortcut", () => {
  const installed = source("LiveProjects").split("Button AddProduct(StackPanel target, ProjectMatch row)")[1];
  const suggestions = source("ProjectSuggestions");
  assert.match(installed, /var allSources = asset == null \? null :\s*ProjectFileButtons\(commands, origin, asset, product, asset.Saved, false, state, Recheck, RowCurrent\)/);
  assert.match(suggestions, /var allSources = ProjectFileButtons\(commands, origin, hit.Asset, product, hit.Local > 0, hit.Probe, scan, Recheck, Current\)/);
  const primary = suggestions.split("private Action? ProjectFileButtons(")[1].split("private Button NeedsButton(")[0];
  assert.match(primary, /if \(origin.Unresolved\) return null;[^]*?origin.Hit\?\.MatchedEdition != null\) return null;[^]*?ExplorerEntry.SavedUnity\(asset, UnityMenuName, recorded: origin.Hit\?\.Names\)/);
  assert.match(primary, /if \(saved && asset != null && ProjectSavedButton\(asset, origin, scan, product, current, refresh\) is \{ \} shortcut\)[^]*?shortcut.Style = \(Style\)Resources\["FileShortcutStyle"\];\s*commands.Children.Add\(shortcut\);[^]*?return \(\) => Open\(true\);\s*\}\s*var files = FileLink\("ファイル"[^]*?FileLink\("Unityで開く"/);
  assert.match(primary, /commands.Children.Add\(files\);\s*return null;/);
  const button = menu.split("private Button? ProjectSavedButton(")[1].split("private void ProjectProductMenu(")[0];
  assert.match(button, /!scan.Complete \|\| !workspace.State.RemoteConfigured \|\|[^]*?!ExplorerEntry.RemoteNames\(item, \[\], UnityMenuName\).Any\(name => origin.Hit == null \|\| origin.Hit.Names.Contains\(name\)\)\)\s*return null;/);
  assert.match(button, /ProjectUnityCommands\(new MenuFlyout\(\), item, origin, scan, product, current, recheck, savedOnly: true\)/);
});

test("the project overflow menu keeps all sources, distribution review and individual file actions", () => {
  assert.match(menu, /ProjectUnityCommands\(menu, item, origin, scan, product, current, recheck, savedOnly: false\);\s*if \(allSources != null\)\s*ActionItem\(menu, "リモートも含めてUnityで開く…", allSources\);/);
  assert.match(source("ProjectSuggestions"), /if \(!current\(\)\) return;\s*await OpenProductFiles\(id, name, unity: unity, origin: origin,\s*scope: unity && asset\?\.FileDetails.Length > 0 \? ProjectShortcut\(asset, origin\) : null\)/);
  assert.match(menu, /addUnity\?\.Invoke\(menu\);\s*ActionItem\(menu, "配布ファイルを見る"[^]*?FileActions\(id, title, origin: origin\)/);
  assert.match(source("ProjectFileRows"), /if \(!row.Shared && \(row.Saved \|\| remote\) && UnityMenuName\(name\)\)\s*Add\("Unityで開く"/);
});

test("the saved shortcut opens one local file or a flat list, and rechecks its identity on selection", () => {
  const open = menu.split("private Button? ProjectUnityCommands(")[1].split("private Button? ProjectSavedButton(")[0];
  assert.match(open, /var remote = !savedOnly && workspace.State.RemoteConfigured[^]*?\? hint.UnityFiles : null;\s*return ProjectDistribution.UnityChoices\(item, origin, scan, product, UnityMenuName, remote\)/);
  assert.match(open, /choices.Length == 0 \|\| choices.Select[^]*?Distinct\(\).Count\(\) != choices.Length\)\s*return null;/);
  assert.match(open, /var group = !savedOnly && choices.Length > 1 \? new MenuFlyoutSubItem/);
  assert.match(open, /void Open\(\)[^]*?!current\(\) \|\| Choices\(\).Where\(c => c.Source == source &&\s*\(c.File.Name, c.File.Variation, c.File.Bytes, c.File.IsEdition\) == expected\)[^]*?await OpenProjectDistribution\(item, origin, chosen.File, source\);/);
  assert.match(open, /savedOnly && choices.Length == 1[^]*?FileLink\("手元→Unity", Open\)[^]*?return direct;/);
  assert.match(open, /command.Click [^]*?=> Open\(\);[^]*?if \(group == null\) menu.Items.Add\(command\);[^]*?手元→Unity…[^]*?picker.Flyout = menu;[^]*?picker.Unloaded[^]*?menu.Hide\(\)/);
  assert.doesNotMatch(open, /Request\(|FileChoices\(|OpenRemoteFile\(|FileActions\(|OpenProductFiles\(/);
});

test("project results use set gestures and classification without borrowing unscoped file commands", () => {
  assert.match(source("ProjectSuggestions"), /AvatarSetAction\(hit.Asset\)[\s\S]*?BoothButton\(hit.Asset\)/);
  assert.match(menu, /if \(asset != null\)\s*\{\s*BindProductDrag\(button, asset\)/);
  assert.match(menu, /AddProductSetActions[\s\S]*?if \(client.Host != null\)[\s\S]*?EditProductClassification\(asset\)[\s\S]*?AddProductGenres\(menu, asset,[\s\S]*?AddCompatibleAvatars\(menu, asset\)/);
  assert.doesNotMatch(menu, /AddProductTools\(/);
});

test("project result highlighting follows the visible preview and releases unloaded rows", () => {
  for (const file of ["Inspector", "Layout"]) assert.match(source(file), /ProductPreviewChanged\?\.Invoke\(\)/);
  assert.match(menu, /BindPreviewSelection\(button[\s\S]*?target.MatchesRow\(asset, origin\) && PanelProject\(asset\) != null/);
  const binding = source("Inspector");
  assert.match(binding, /ProductPreviewActive && matches\(\)[\s\S]*?Highlight\(button, selected\)[\s\S]*?SetItemStatus\(button, selected/);
  assert.match(binding, /button.Loaded[\s\S]*?ProductPreviewChanged \+= Update; Update\(\);[\s\S]*?button.Unloaded[\s\S]*?ProductPreviewChanged -= Update;/);
});
