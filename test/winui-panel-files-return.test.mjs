import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const inspector = read("Inspector");
const browser = read("PanelFiles");
const routes = read("Routes");
const draw = inspector.slice(inspector.indexOf("private void DrawFiles("), inspector.indexOf("private static string FormatSize"));

test("Back and Forward restore only the visible panel file filters, limits and position", () => {
  assert.match(inspector, /record PanelFilesReturn\(Panel Tab, string\[\] Products, string Query, FileActionScope Scope,\s*int FileCount, int FolderCount, double Offset\);/);
  assert.match(routes, /Entry Capture\(\)[\s\S]*?PanelResume = CapturePanelFiles\(\)/);
  const reset = routes.match(/void SetSource\(Route next\)\s*\{([\s\S]*?)route = next;/)?.[1] ?? "";
  assert.match(reset, /RestorePanelFiles\(null\);\s*$/);
  assert.match(routes, /panel = entry.Tab;[\s\S]*?RestorePanelFiles\(entry.PanelResume\);\s*Refresh\(entry.Position/);
  assert.match(draw, /panelFilesSnapshot = \(\) => Visible\(\)[\s\S]*?selected.Select\(item => item.Id\).ToArray\(\), input.Text, status,[\s\S]*?DetailScroll.VerticalOffset/);
  assert.match(draw, /inline \|\| owner == null \|\| FileSession is \{ ShowProducts: true, Pending: null \}/);
});

test("restoring a file tab waits for scoped search results and rejects changed products or tabs", () => {
  assert.match(inspector, /selected.Length == 0 && route.Kind == Screen.Search && panelProduct is \{ FileSearch: true \} hit\s*&& saved.Products is \[var id\] && id == hit.Id/);
  assert.match(inspector, /staleCheck \|\| saved.Tab != panel \|\| !wait && !saved.Products.SequenceEqual\(selected.Select\(item => item.Id\)\)\)\s*pendingPanelFiles = null;/);
  assert.match(inspector, /!wait && panel == Panel.Files && client.Host != null\)\s*FileSession.FollowProducts\(\);[\s\S]*?DrawFileBrowser\(selected, revision\)/);
  assert.match(draw, /var resume = pendingPanelFiles;\s*pendingPanelFiles = null;/);
  assert.match(draw, /filter.Text = resume.Query;[\s\S]*?filter.WatchFilter\(\)[\s\S]*?status = resume\?\.Scope \?\? initial\?\.Scope/);
  assert.match(draw, /download.DownloadRow\(checkedFiles\)[\s\S]*?FileChoices\(single!.Id, config\)/);
});

test("a short local batch does not consume the saved limits or scroll before remote checks finish", () => {
  assert.match(draw, /if \(fileCount > 0\) initialCount = fileCount;\s*void Shown\(int count\) => fileCount = probing \? Math.max\(fileCount, count\) : count;/i);
  assert.equal(draw.match(/initialCount, Shown\)/g)?.length, 3);
  assert.match(draw, /AppendBatch\(result, places,[\s\S]*?folderCount, count => folderCount = count/);
  assert.match(draw, /if \(probing \|\| restoreOffset == null\) return;[\s\S]*?if \(!Visible\(\) \|\| !result.IsLoaded \|\| restoreOffset is not double offset\) return;\s*result.UpdateLayout\(\);\s*DetailScroll.ChangeView\(null, offset, null, true\)/);
  assert.match(draw, /bool Visible\(\) => details && panel == tab && revision == panelRevision && client.Host == owner/);
  assert.match(draw, /void Refilter\(\)\s*{\s*restoreOffset = null;\s*fileCount = folderCount = 0;\s*Apply\(\)/);
  assert.match(draw, /status = next;[\s\S]*?Refilter\(\);[\s\S]*?input.Changed \+=[\s\S]*?Refilter\(\);/);
});

test("opening an archive or folder remembers the distribution filters before the panel changes", () => {
  const capture = browser.slice(browser.indexOf("private sealed record DistributionReturn"), browser.indexOf("private void RestoreDistribution"));
  assert.match(capture, /ConditionalWeakTable<LibraryClient, DistributionReturn>/);
  assert.match(capture, /CapturePanelFiles\(\) is \{ Tab: Panel.Files \} view[\s\S]*?FileHits\(PanelSelection\(\)\), panelFile, view/);
  assert.doesNotMatch(capture, /JsonElement|FilePlace|FilePanelSource|DiskPath|Stamp|UnityImport/);
  assert.match(browser, /var previous = CaptureDistribution\(\);[\s\S]*?panelProduct = new\(route, product,[\s\S]*?ProjectTarget = archiveTarget\s*\}, previous\);/);
  assert.match(browser, /BrowseSavedFile\(FilePlace place\) => BrowseSavedFile\(place, CaptureDistribution\(\)\)/);
  assert.match(browser, /RememberDistribution\(previous\);\s*FileSession.Navigate\(new\(place\)\)/);
  assert.match(browser, /if \(session.ShowProducts\) RememberDistribution\(CaptureDistribution\(\)\);[\s\S]*?session.Navigate\(request\)/);
});

test("returning to distribution checks the current selection, edition and destination, then reuses the normal reload", () => {
  const restore = browser.slice(browser.indexOf("private void RestoreDistribution"), browser.indexOf("private Task BrowseSavedArchive"));
  assert.match(restore, /distributionReturns.TryGetValue\(client, out var saved\)[\s\S]*?distributionReturns.Remove\(client\)/);
  assert.match(restore, /current = PanelSelection\(\)[\s\S]*?saved.Page != route \|\| !ReferenceEquals\(saved.Choice, panelProduct\)/);
  assert.match(restore, /!saved.View.Products.SequenceEqual\(current.Select\(item => item.Id\)\) \|\|\s*!saved.Hits.SetEquals\(FileHits\(current\)\)\) return;/);
  assert.match(restore, /panelFile = saved.Target;\s*RestorePanelFiles\(saved.View\)/);
  assert.match(browser, /session.FollowProducts\(\);[\s\S]*?RestoreDistribution\(\);\s*DrawPanel\(\);/);
  assert.doesNotMatch(restore, /history\.|UnityImport|FileChoices|panelProduct\s*=/);
  assert.match(draw, /resume\?\.Scope[\s\S]*?await FileChoices\(single!.Id, config\)/);
});

test("the configured remote can be reached before the first local directory has loaded", () => {
  const open = browser.slice(browser.indexOf("async void OpenRemote"), browser.indexOf("async void Choose"));
  assert.match(browser, /remote.Visibility = If\(listing.ValueKind == JsonValueKind.Object\s*\? listing.Text\("remote"\) != "" : state.RemoteConfigured\)/);
  assert.match(open, /listing.Text\("remote"\) is \{ Length: > 0 \} root[\s\S]*?Go\(new\(root\)\);\s*return;/);
  assert.match(open, /int ticket = \+\+navigation;[\s\S]*?await Request\("status"\);\s*if \(!Current\(\) \|\| loading \|\| ticket != navigation\) return;/);
  assert.match(browser, /void Go\(FilePlace\? target,[\s\S]*?navigation\+\+;[\s\S]*?session.Navigate\(request\)/);
  assert.match(open, /config.Text\("remote"\) is \{ Length: > 0 \} configured\) Go\(new\(configured\)\);\s*else ShowStatus/);
  assert.doesNotMatch(open, /Go\(new\(""\)\)|FileChoices|UnityImport/);
});
