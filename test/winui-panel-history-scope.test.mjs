import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const panel = readFileSync(new URL("../native/LibManor/PanelFiles.cs", import.meta.url), "utf8");
const selection = panel.slice(panel.indexOf("private HashSet<FileSearchHit> FileHits"), panel.indexOf("var products = new StackPanel"));
const model = readFileSync(new URL("../native/LibManor/PanelFilesModel.cs", import.meta.url), "utf8");

test("file history distinguishes editions and same-named folders for every selected product", () => {
  assert.match(selection, /foreach \(var item in selected\)\s*\{\s*if \(PanelFileMatch\(item\) is not \{ \} match\) continue;/);
  assert.match(selection, /foreach \(var name in match\.MatchedFiles\)\s*hits\.Add\(new\(item\.Id, name, false, match\.MatchedEdition\?\.Variation\)\)/);
  assert.match(selection, /foreach \(var name in match\.MatchedFolders\)\s*hits\.Add\(new\(item\.Id, name, true, null\)\)/);
  assert.match(selection, /session.UpdateSelection\(selected.Length > 0, hits, panelProduct\?\.Target, panelFile != null\)/);
  assert.match(model, /!hits.SetEquals\(searchHits\)[\s\S]*?fileTarget \|\| scopeChanged \|\| !browsing\) FollowProducts\(\)/);
  assert.doesNotMatch(selection, /\.Query|\.Status|\.Rank/);
});

test("a different destination or package selection invalidates a restored archive even with identical file hits", () => {
  assert.match(model, /!ReferenceEquals\(project, projectTarget\)[\s\S]*?projectTarget = project;/);
  assert.match(panel, /var importEntries = place.ImportEntries\(listing\);\s*bool originCurrent = place.CanUseOrigin\(panelProduct\?\.Target\);\s*if \(!originCurrent\) importEntries.Clear\(\);/);
  assert.match(panel, /await ResolvePanelFile\(id, path, expected\)[\s\S]*?!ReferenceEquals\(destination, panelProduct\?\.Target\)[\s\S]*?throw new InvalidOperationException[\s\S]*?await UnityImport/);
  assert.match(panel, /ProjectPanelTarget.ForArchive\(item, archiveOrigin, file\)[\s\S]*?target.Resolve\(route.Key, workspace.State.Projects, item\)[\s\S]*?panelProduct = new\(route, product, false, target\)[\s\S]*?Origin = archiveOrigin/);
});

test("an explicit destination wins over a changed search without clearing file history", () => {
  assert.match(selection, /var requested = session.Pending;/);
  assert.match(model, /if \(Pending != null \|\| !selected\) ShowProducts = false;/);
  assert.doesNotMatch(selection, /history\.|session\.History\s*=/);
  assert.match(panel, /if \(session.ShowProducts\) DrawFiles\(selected, revision, host: products\);\s*else if \(requested != null\) Load\(requested\);\s*else Load\(new\(history.Current \?\? new\(""\)\)\);/);
  assert.match(panel, /history.Commit\(place, delta\);\s*session.Finish\(request, success: true\)/);
  assert.match(panel, /if \(Current\(\)\)\s*\{\s*session.Finish\(request, success: false\)/);
});

test("only deliberate product file commands interrupt independent folder navigation", () => {
  const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
  const explicit = /if \(tab == Panel.Files && client.Host != null\) FileSession.FollowProducts\(\);/g;
  assert.equal(read("Inspector").match(explicit)?.length, 2);
  assert.match(read("SetDetailPage"), explicit);
  assert.match(panel, /void SwitchMode\(\)[\s\S]*?session.FollowProducts\(\);/);
  assert.match(panel, /keepFolderListing = next =>[\s\S]*?!ReferenceEquals\(state, workspace.State\)[\s\S]*?history.Current\?\.Origin != null[\s\S]*?!session.CanKeepListing\(FileHits\(next\)\)/);
  assert.match(read("Inspector"), /keepFolderListing\?\.Invoke\(selected\) == true\) return;[\s\S]*?Detail.Children.Clear/);
  assert.match(panel, /source\.EditionLabel[\s\S]*?product\?\.Title, edition/);
  assert.match(read("PanelFilesModel"), /EditionLabel => Group == null \? Edition\.Variation : SharedLocalFile\.Label/);
  assert.match(panel, /location\?\.InArchive == true \? "書庫に戻る"/);
  assert.match(panel, /if \(!Current\(\) \|\| history.Current != place[\s\S]*?DetailScroll.ChangeView\(null, offset, null, true\)/);
  assert.doesNotMatch(read("Preferences"), /FilePlace|FileSession|FileNavigation/);
});

test("recovering from a bad path restores the same visit and resumes tracking future scroll changes", () => {
  const restore = panel.split("void RestorePath()")[1].split("void ShowStatus")[0];
  assert.match(panel, /button\.FocusState == FocusState\.Keyboard && InListing\(button\)[^]*?y >= 0 && y < DetailScroll\.ActualHeight\) priorRow = button/);
  const scrolled = restore.split("if (returning && previousOffset > 0)")[1].split("else")[0];
  assert.match(scrolled, /!InListing\(row\) \|\| !row\.Focus\(FocusState\.Keyboard\)[^]*?DetailScroll\.Focus\(FocusState\.Programmatic\)/);
  assert.doesNotMatch(scrolled, /path\.Focus|\.Invoke\(/);
  assert.match(restore, /bool returning = failed;\s*failed = false;[^]*?Update\(\);[^]*?if \(!returning\) return;/);
  assert.match(restore, /distributionReturns\.TryGetValue\(client, out var saved\)[^]*?products\.UpdateLayout\(\);\s*DetailScroll\.ChangeView\(null, saved\.View\.Offset, null, true\);[^]*?history\.Current is \{ \} place\) RestoreFolderPosition\(place\)/);
  assert.match(panel, /if \(!failed\)\s*\{\s*if \(session\.ShowProducts\) RememberDistribution\(CaptureDistribution\(\)\);\s*rememberFolderPosition\?\.Invoke\(\)/);
  assert.equal(panel.match(/RestoreFolderPosition\(place\);/g).length, 2);
  const folder = panel.split("void RestoreFolderPosition(FilePlace place)")[1].split("private void DrawFolder")[0];
  assert.match(folder, /history\.Visit != visit \|\| ticket != navigation[^]*?folder\.UpdateLayout\(\);\s*DetailScroll\.ChangeView\(null, offset, null, true\);[^]*?rememberFolderPosition = \(\) => visit\.Offset = DetailScroll\.VerticalOffset/);
  assert.doesNotMatch(restore + folder, /history\.Commit|session\.Navigate|UnityImport/);
});
