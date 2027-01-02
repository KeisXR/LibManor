import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const projects = read("native/LibManor/LiveProjects.cs");
const panel = projects.slice(projects.indexOf("private FrameworkElement ProjectContents("),
  projects.indexOf("async Task CheckDestination()"));
const scan = panel.slice(panel.indexOf("bool TryAutomaticScan()"), panel.indexOf("Task AfterImport()"));

test("opting into project checks takes effect on the open tab and uses the non-forcing host path", () => {
  assert.match(projects, /public bool Automatic[,;]/);
  assert.match(panel, /automatic\.Click[^]*?view\.Automatic = automatic\.IsChecked == true;\s*TryAutomaticScan\(\);/);
  assert.match(panel, /panel\.Loaded[^]*?view\.AfterImport = AfterImport;\s*if \(TryAutomaticScan\(\)\) return;\s*await RefreshContents\(null, auxiliary: true\)/);
  assert.match(scan, /!view\.Automatic[^]*?return false;[^]*?LiveWork\("変更を照合", \(\) => RefreshContents\(false\)\)/);
  assert.doesNotMatch(scan, /RefreshContents\(true\)/);
  assert.match(projects, /EnsureScanFolder\(project, force == true, Active\)/);
  const host = read("src-tauri/src/uno_host/projects.rs");
  assert.match(host, /if !force && deferred\(&id\) \{\s*return contents\(app, id, false\)\.await;/);
});

test("a busy project check resumes only on the same active, detected tab and can be withdrawn", () => {
  assert.match(scan, /ClearQueuedScan\(\);[^]*?!panel\.IsLoaded[^]*?view\.AfterImport != AfterImport[^]*?client != source[^]*?projectSource != source[^]*?!workspace\.State\.Projects\.Contains\(project\)/);
  assert.match(scan, /if \(busy\)\s*\{\s*queued = true;\s*pendingProjectArrival = ResumeScan;\s*return false;/);
  assert.match(read("native/LibManor/MainPage.xaml.cs"), /!working && pendingProjectArrival is \{ \} resume[^]*?pendingProjectArrival = null;\s*DispatcherQueue\.TryEnqueue\(\(\) => resume\(\)\)/);
  assert.match(panel, /void ResumeScan\(\)[^]*?if \(queued\) TryAutomaticScan\(\);/);
  assert.match(panel, /panel\.Unloaded[^]*?ClearQueuedScan\(\);/);
  assert.match(panel, /void ClearQueuedScan\(\)\s*\{\s*queued = false;\s*if \(pendingProjectArrival == ResumeScan\) pendingProjectArrival = null;/);
});
