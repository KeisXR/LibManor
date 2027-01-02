import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const explorer = source("ExplorerCommands").split("private void DownloadSelected(")[1];
const files = source("LiveFiles");
const download = files.split("private async Task DownloadSelectedFile(")[1].split("private async Task DownloadCompletedNotice(")[0];

test("asset download chooser rechecks the original selection and host before each new choice", () => {
  assert.match(explorer, /workspace.Selected.Where\(workspace.NeedsDownload\).Select\(item => item.Id\).ToHashSet\(\)/);
  assert.match(explorer, /owner == client.Host && source == route/);
  assert.match(explorer, /while \(Current\(\)\)[\s\S]*?workspace.Selected.Where\(item => ids.Contains\(item.Id\) && workspace.NeedsDownload\(item\)\)[\s\S]*?if \(missing.Length == 0\) return;[\s\S]*?await Request\("status"\)/);
  assert.match(explorer, /Func<Task>\? selected = null;[\s\S]*?if \(!Active\(\)\) return;\s*selected = run;[\s\S]*?dialog.Hide\(\);/);
  assert.match(explorer, /await dialog.ShowAsync\(\);[\s\S]*?if \(!Current\(\) \|\| selected == null\) return;\s*await selected\(\);\s*if \(!resume\) return;/);
  assert.doesNotMatch(explorer, /Host.Send|BeginDownload|DownloadSelectedFile|Task.WhenAll/);
});

test("verified remote editions affect the missing filter and the selection bar together", () => {
  const remote = source("RemoteItems");
  assert.match(remote, /remoteUnavailable && workspace\.ClearRemoteEditions\(\)/);
  assert.match(remote, /"remoteEditions"[\s\S]*?row\.Text\("file"\), row\.Text\("variation"\)[\s\S]*?workspace\.SetRemoteEditions\(id, until, matchesByEdition\)/);
  assert.match(remote, /if \(selectionChanged\) RefreshRemoteSelection\(\)/);
  assert.match(source("Workspace"), /AssetScope\.Missing => NeedsDownload\(a\)/);
  assert.match(source("MainPage.xaml"), /DownloadSelection\.IsEnabled = selected\.Any\(workspace.NeedsDownload\)/);
  assert.match(explorer, /workspace\.Selected\.Any\(item => ids\.Contains\(item\.Id\) && workspace\.NeedsDownload\(item\)\)/);
});

test("setup restores the filtered chooser on Back once without replaying a file action", () => {
  const routes = source("Routes");
  const navigate = routes.split("private void Navigate(Route next")[1].split("private void Restore(")[0];
  assert.match(navigate, /browseStates\[.*\] = previous;[\s\S]*?if \(chooser != null\) previous = previous with \{ Chooser = chooser \};\s*history.Push\(previous\)/);
  assert.match(routes, /workspace.RestoreSelection\(entry.Selected,[\s\S]*?from == history && IsExplorer && !WorldCards && entry.Chooser is \{ \} chooser\)\s*ResumeDownloads\(chooser\)/);
  assert.match(explorer, /owner != client.Host \|\| navigation != productNavigation[\s\S]*?if \(busy\)[\s\S]*?ChooseDownloads\(ids, chooser\)/);
  assert.match(explorer, /previous\?\.Anchor[\s\S]*?previous\?\.Text[\s\S]*?previous\?\.MissingOnly[\s\S]*?previous\?\.Expanded[\s\S]*?Navigate\(next, chooser: new\(\[\.\. ids\], text, missingOnly, \[\.\. expanded\], position, file\)\)/);
  assert.match(explorer, /returnToDownloads: Return, openSetup: Setup/);
  const destinations = files.split("Route Destination) DownloadDestination")[1].split("private async Task DownloadSelectedFile")[0];
  for (const [kind, key] of [["Connection", "import-pairing-code"], ["Catalog", "import-full-confirm"], ["Folder", "library"], ["Routing", "routing"]]) {
    assert.match(destinations, new RegExp('DownloadRequirement\\.' + kind + ' => .*"' + key + '"'));
  }
  assert.match(source("ImportView"), /if \(key == "import-full-confirm"\) Full = true;/);
});

test("only cancellation and a verified single-file completion return to the asset chooser", () => {
  assert.match(explorer, /LiveFileLine\([\s\S]*?returnToDownloads: Return/);
  assert.match(files, /if \(canDownload\) Add\("ダウンロード"[\s\S]*?DownloadSelectedFile\(id, title, file, config, returnToDownloads: returnToDownloads\)/);
  assert.match(download, /if \(!await ConfirmLive\([\s\S]*?returnToDownloads\?\.Invoke\(target, false\);\s*return;\s*\}\s*if \(!await DownloadReady\([\s\S]*?BeginDownload\([\s\S]*?\["op"\] = "download"/);
  assert.match(download, /await DownloadCompletedNotice\(entry\);[\s\S]*?entry.Succeeded == true && entry.Warning.Length == 0 && downloads.Contains\(entry\)[\s\S]*?returnToDownloads\?\.Invoke\(target, true\)/);
  assert.equal(download.match(/returnToDownloads\?\.Invoke/g)?.length, 2);
  assert.match(files, /entry.Target.Resolve\(files.EnumerateArray\(\), out var file\) != DownloadMatch.Saved[\s\S]*?entry.Warning = [\s\S]*?ReturnToDownload\(entry.Target\)/);
});

test("the chooser restores a verified edition across batches and lets failed products reload independently", () => {
  assert.match(explorer, /Array.FindIndex\(matches, item => item.Id == anchor\?\.Id\)[\s\S]*?Math.Min\(position, matches.Length - 1\)/);
  assert.match(explorer, /initialCount: target \+ 1[\s\S]*?anchor.Id == item.Id[\s\S]*?anchor.Resolve\(listing.Files, out match\)[\s\S]*?Array.FindIndex\(group.Rows, r => r.File.Equals\(match\)\)/);
  assert.match(explorer, /initialCount: index \+ 1[\s\S]*?IsExpanded = index >= 0[\s\S]*?if \(index >= 0\) destination = \(FrameworkElement\)groupBody.Children\[index\];[\s\S]*?Restore\(destination\)/);
  assert.match(explorer, /if \(Active\(\) && row.IsLoaded\)\s*row.StartBringIntoView/);
  assert.match(explorer, /dialog.Closing[\s\S]*?open = false[\s\S]*?bool Active\(\) => open && selected == null && Current\(\) && section.IsLoaded/);
  assert.match(explorer, /await gate.WaitAsync\(\);[\s\S]*?if \(!Active\(\)\) return;\s*if \(!cache.TryGetValue\(item.Id, out var listing\)\)[\s\S]*?var files = \(await FileChoices\(item.Id, config\)\)[\s\S]*?if \(!Active\(\)\) return;[\s\S]*?LiveButton\("再読み込み", Load\)[\s\S]*?finally \{ gate.Release\(\); \}/);
});

test("search, disclosure and a single-file return preserve intent without starting another transfer", () => {
  assert.match(explorer, /string text = previous\?\.Text \?\? "";[\s\S]*?while \(Current\(\)\)[\s\S]*?Text = text \};[\s\S]*?var cache = new Dictionary[\s\S]*?search.WatchFilter/);
  assert.match(explorer, /int pass = \+\+generation;[\s\S]*?DownloadChoices.MightMatch\(item, query\)[\s\S]*?section.IsLoaded && pass == generation/);
  assert.match(explorer, /listing.Choices.Filter\(query, missingOnly\)[\s\S]*?LiveFileLine\(item.Id, item.Title, row.File, config,[\s\S]*?row.Bytes, Choose, returnToDownloads: Return/);
  assert.match(explorer, /"以前のファイル" : "未ダウンロード"[\s\S]*?if \(fold.IsExpanded\) Append\(\);[\s\S]*?fold.Expanding[\s\S]*?expanded.Add\(key\); Append\(\);/);
  assert.equal(explorer.match(/await FileChoices\(/g)?.length, 1);
  assert.match(explorer, /表示 \{matches.length:N0\} \/ \{missing.length:N0\} 商品/i);
  assert.match(explorer, /position = visibleIndex;[\s\S]*?FileProgress.Visibility = Visibility.Collapsed;[\s\S]*?await dialog.ShowAsync\(\);[\s\S]*?finally[\s\S]*?FileProgress.Visibility = progress;/);
});
