import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const react = read("src/pages/ProjectDetailPage.tsx");
const live = read("native/LibManor/LiveProjects.cs");
const fold = live.slice(live.indexOf("private static Action<JsonElement>? AddProjectVpmPackages("),
  live.indexOf("private FrameworkElement ProjectContents("));
const contents = live.split("private FrameworkElement ProjectContents(")[1];

test("VPM entries are the listed project's packages, independent of the BOOTH installation verdicts", () => {
  assert.match(react, /project.packages.length > 0[^]*?入っているパッケージ[^]*?project.packages.map/);
  assert.match(read("native/domain/src/unity_projects.rs"), /struct VpmPackage[^]*?name: String[^]*?version: String[^]*?struct UnityProject[^]*?packages: Vec<VpmPackage>/);
  assert.match(read("native/LibManor/LibraryClient.cs"), /ReadProjects\(JsonElement data\)[^]*?Where\(p => !p.Flag\("hidden"\)\)[^]*?VpmPackages = p.Rows\("packages"\).Select\(pkg => \(Name: pkg.Text\("name"\), Version: pkg.Text\("version"\)\)\)/);
  assert.match(fold, /packages = project.VpmPackages;\s*if \(packages.Length == 0\) return null;[^]*?SavedDetails\(\$"入っているパッケージ　\{packages.Length:N0\} 件"/);
  assert.match(contents, /project.State != "ok"[^]*?Action<JsonElement>\? updatePackageNames = null;[^]*?RefreshContents\(null\)[^]*?panel.Children.Add\(otherHost\);\s*updatePackageNames = AddProjectVpmPackages\(panel, project, view\)/);
  assert.doesNotMatch(fold, /Host\.Send|Request\(|File\.|Directory\.|\.Rows\("products"\)|view.Query|view.Filter/);
});

test("the friendly VPM display name never replaces the identifier or the listed version", () => {
  assert.match(react, /vpmPackageLabel\(item.name, contents\?\.packageNames\)[^]*?item.version/);
  assert.match(read("src/unityProjects.ts"), /display && display !== name \? /);
  assert.match(fold, /names.Text\(package.Name\).Trim\(\)[^]*?display.Length > 0 && display != package.Name \? \$"\{display\}（\{package.Name\}）" : package.Name;[^]*?InspectionDisplay.Label\(package.Version.Length > 0 \? \$"\{label\} \{package.Version\}" : label\)/);
  assert.match(fold, /vpm-manifest.json[^]*?追加や更新は ALCOM/);
});

test("the package fold stays open and keeps its visible batch as the active scan supplies names", () => {
  assert.match(fold, /view.Expanded.Contains\(key\)[^]*?rows.Children.Count != 0[^]*?AppendBatch\(rows, packages[^]*?shown.Add\(line\)[^]*?if \(fold.IsExpanded\) Fill\(\)[^]*?fold.Expanding[^]*?view.Expanded.Add\(key\)[^]*?fold.Collapsed[^]*?view.Expanded.Remove\(key\)/);
  assert.match(fold, /TryGetProperty\("packageNames", out var map\)[^]*?map.ValueKind == JsonValueKind.Object[^]*?shown\[i\].Text = Caption\(packages\[i\]\)/);
  assert.match(contents, /if \(!Active\(\)\) return;[^]*?state.Apply\(project, data\);\s*updatePackageNames\?\.Invoke\(data\);[^]*?if \(state.Time == 0\)/);
  assert.doesNotMatch(contents.split("void DetachResults()")[1].split("void ShowFilters()")[0], /updatePackageNames|VpmPackages/);
});
