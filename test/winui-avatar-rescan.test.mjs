import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = file => readFileSync(new URL("../native/LibManor/" + file + ".cs", import.meta.url), "utf8");
const scope = read("AvatarItemContext");
const chooser = scope.slice(scope.indexOf("internal FrameworkElement? ProjectChooser("), scope.indexOf("private string? Hint("));
const projects = read("LiveProjects");

test("the visible avatar follows index changes, manual scans and busy work without starting a scan", () => {
  const react = readFileSync(new URL("../src/pages/AvatarDetailPage.tsx", import.meta.url), "utf8");
  assert.match(react, /api\.unityProjectContents\(markId\)[\s\S]*?onUnityIndexChanged\(\(\) => void load\(\)\)/);
  assert.match(read("LiveLibrary"), /host\.UnityIndexChanged \+=[\s\S]*?client\.Host != host[\s\S]*?avatarInstalls\?\.Changed\(\)/);
  assert.match(projects, /void ApplyCompletedScan\([\s\S]*?\.Deliveries\.Accept\([^\n]+return;\s*RefreshInstallIndicators\(\);/);
  assert.match(projects, /void RefreshInstallIndicators\(\)[\s\S]*?avatarInstalls\?\.Changed\(\)/);
  assert.match(read("MainPage.xaml"), /if \(!working\)[\s\S]*?avatarInstalls\?\.Resume\(\)/);
  assert.match(chooser, /row\.Loaded[\s\S]*?watcher = page\.avatarInstalls = new\(\(\) => page\.busy \|\| !refresh\.IsEnabled, latest => Read\(latest\)\)/);
  assert.equal(chooser.match(/"projectContents"/g)?.length, 1);
  assert.doesNotMatch(chooser, /"projectScan"|ReloadLive\(|Navigate\(/);
});

test("pending deliveries invalidate older reads and only a verified scan can restore the marks", () => {
  assert.match(projects, /void MarkProjectDeliveryPending\([\s\S]*?holds\.Mark\([\s\S]*?hidePendingAvatarInstalls\?\.Invoke\(\)/);
  assert.match(chooser, /page\.hidePendingAvatarInstalls = HidePending/);
  assert.match(chooser, /void HidePending\(\)[\s\S]*?!holds\.Pending\(project\.Id\)\) return;[\s\S]*?revision\+\+;\s*ClearMarks\(waiting\)/);
  assert.match(chooser, /void ClearMarks\([\s\S]*?verdicts\.Clear\(\);\s*complete = false;\s*updateFilter\(project\.Id, null, true\)/);
  assert.match(chooser, /holds\.Cooling\(project\.Id,[^\n]+HidePending\(\); return;[\s\S]*?"projectContents"[\s\S]*?if \(!Active\(\)\) return;/);
  assert.match(chooser, /!scan\.Current \|\| data\.Flag\("deferred"\) \|\|\s*!holds\.Accept\(project\.Id, data, false,[\s\S]*?ClearMarks\([\s\S]*?return;[\s\S]*?scan\.Apply\(project, data\);[\s\S]*?previewInstalls\?\.Changed\(\)/);
  assert.match(scope, /4 => complete && verdicts\.GetValueOrDefault\(item\.Id\) == "missing"/);
});

test("unrelated events keep the current filter, and stale replies cannot update a different avatar", () => {
  assert.match(chooser, /request == revision && Current && row\.IsLoaded && page\.avatarInstalls == watcher &&\s*\(latest == null \|\| latest\(\)\)/);
  assert.match(chooser, /latest != null && page\.busy[\s\S]*?watcher\?\.Changed\(\); return;/);
  assert.match(chooser, /complete == scan\.Complete && next\.Count == verdicts\.Count &&\s*next\.All\([^\n]+return;\s*if \(latest != null\) updateFilter\(project\.Id, null, true\);[\s\S]*?verdicts = next;[\s\S]*?updateFilter\(project\.Id, complete \? project\.Name : null, false\)/);
  assert.match(chooser, /row\.Unloaded[\s\S]*?revision\+\+;\s*watcher\?\.Stop\(\);\s*if \(page\.avatarInstalls != watcher\) return;\s*page\.avatarInstalls = null;\s*page\.hidePendingAvatarInstalls = null;/);
});
