import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const read = file => readFileSync(new URL("../native/LibManor/" + file + ".cs", import.meta.url), "utf8");

test("project lists and cards update installed counts without discovery, rescanning or resetting filters", () => {
  const react = readFileSync(new URL("../src/components/UnityProjects.tsx", import.meta.url), "utf8");
  assert.match(react, /onUnityIndexChanged\(reload\)/);
  const library = read("LiveLibrary").split("host.UnityIndexChanged +=")[1].split("host.Changed +=")[0];
  assert.match(library, /client.Host != host[\s\S]*?client\.Discovery\.CountsPending = true;\s*_ = visibleProjectCounts\?\.Changed\(\)/);
  assert.match(read("MainPage.xaml"), /if \(!working\)[\s\S]*?visibleProjectCounts\?\.Resume\(\)/);
  const projects = read("LiveProjects");
  const watch = projects.split("private void WatchProjectCounts(")[1].split("\n    private ")[0];
  assert.match(projects, /WatchProjectCounts\(line\);\s*return DetectOnArrival\(line\)/);
  assert.match(watch, /route.Kind == Screen.Projects[\s\S]*?ReferenceEquals\(workspace.State.Projects, projects\)/);
  assert.match(watch, /"op"\] = "projects", \["countsOnly"\] = true[\s\S]*?if \(!latest\(\) \|\| !Current\(\)\) return;[\s\S]*?ApplyCounts\(projects, response\)/);
  assert.match(watch, /toolbar.Loaded[\s\S]*?new\(\(\) => busy, ReadCounts\)[\s\S]*?owner.Discovery.CountsPending[\s\S]*?toolbar.Unloaded[\s\S]*?watcher\?\.Stop\(\)/);
  assert.doesNotMatch(watch, /"projectContents"|"projectScan"|ReloadLive|DetectProjects|SetProjects|Draw\(|ChangeView|Focus\(/);
  const host = readFileSync(new URL("../src-tauri/src/uno_host.rs", import.meta.url), "utf8");
  const counts = host.split('"projects" if flag("countsOnly")')[1].split('"projects" =>')[0];
  assert.match(counts, /unity_index_store::project_installed_counts/);
  assert.doesNotMatch(counts, /unity_projects\(|projects::list|project_scan\(/);
  assert.match(read("ProjectRowContent"), /project\.InstalledCountChanged \+= UpdateInstalled/);
});

test("Unity index notifications refresh the visible project and preview without scanning or navigating", () => {
  const library = read("LiveLibrary");
  const event = library.slice(library.indexOf("host.UnityIndexChanged +="), library.indexOf("host.Changed +="));
  assert.match(event, /if \(client.Host != host\) return;[\s\S]*?previewInstalls\?\.Changed\(\)[\s\S]*?visibleContents\?\.Changed\(\)/);
  assert.doesNotMatch(event, /ReloadLive|OfferRefresh|DrawPanel|projectScan|Navigate/);
  const detail = read("LiveProjects");
  const refresh = detail.slice(detail.indexOf("Task<JsonElement> CachedContents"), detail.indexOf("async Task CheckDestination"));
  assert.match(refresh, /"projectContents"[\s\S]*?await CachedContents\(suggest\)[\s\S]*?!latest\(\)[\s\S]*?request != version/);
  assert.match(refresh, /ProjectScan.SameContents\(displayed, snapshot, suggest\)\) return;\s*await RefreshContents\(null, auxiliary: true, snapshot: snapshot\)/);
  assert.doesNotMatch(refresh, /"projectScan"|RefreshContents\(true/);
  assert.match(refresh, /panel.Unloaded[\s\S]*?watcher\?\.Stop\(\)/);
});

test("cancelling a project file picker retains unchanged controls, while reopening suggestions rebuilds cleared rows", () => {
  const detail = read("LiveProjects");
  assert.match(detail, /Task Recheck\(\) => Current\(\) \? CheckContents\(Current, afterAction: true\)/);
  assert.match(detail, /Task ReopenSuggestions\(\) => Current\(\) \? RefreshContents\(null, auxiliary: true\)/);
  assert.match(detail, /!afterAction && busy[^]*?!source.Discovery.Deliveries.Pending\(project.Id\)[^]*?ProjectScan.SameContents\(displayed, snapshot, suggest\)\) return;/);
  assert.match(read("ProjectSuggestions"), /section.IsLoaded && section.IsExpanded \? recheckFiles\(\)/);
});

test("preview updates only installation links, masks unconfirmed deliveries and leaves file controls alone", () => {
  const inspector = read("Inspector");
  const load = inspector.slice(inspector.indexOf("private void LoadPreviewProjects"), inspector.indexOf("private static AssetFile[] FilesOf"));
  assert.match(load, /revision == panelRevision && client == source/);
  assert.match(load, /shown.SequenceEqual\(places\)\) return/);
  assert.match(load, /facts.Children.Remove\(fact\)[\s\S]*?places.Length == 0[\s\S]*?facts.Children.Add\(fact\)/);
  assert.match(load, /await Request\("installs", item.Id\)[\s\S]*?!latest\(\) \|\| !Current\(\)[\s\S]*?holds.VisibleInstalls\(places\)/);
  assert.doesNotMatch(load, /DrawPanel\(|Detail.Children.Clear|ChangeView\(|projectScan/);
  assert.match(read("ProductPreview"), /previewInstalls\?\.Stop\(\);\s*previewInstalls = null;\s*hidePendingInstalls = null/);
  assert.match(read("LiveProjects"), /holds.Mask\(workspace.State.Projects\);\s*hidePendingInstalls\?\.Invoke\(\)/);
});
