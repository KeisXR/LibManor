import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const folder = read("native/LibManor/PanelFiles.cs").split("private void DrawFolder(")[1].split("private static FrameworkElement FolderActionBand")[0];
const clear = folder.split("void ClearFilters()")[1].split("if (currentCrumb != null)")[0];

test("the active file breadcrumb clears both filters in place, without changing the visit or ZIP scope", () => {
  const react = read("src/components/FilesTab.tsx");
  assert.match(react, /setDir\(listing\)[^]*?setFilter\(""\)/);
  assert.match(react, /const openZipInner[^]*?setFilter\(""\)/);
  assert.match(folder, /if \(target == place\)[^]*?currentCrumb = crumb;[^]*?else crumb.Click \+= .*go\(target, null\)/);
  assert.match(folder, /currentCrumb.Click \+=[^]*?if \(visit.UnityOnly \|\| query.Text.Length > 0\) ClearFilters\(\);\s*else go\(place, null\)/);
  assert.match(clear, /!query.IsLoaded \|\| history.Visit != visit \|\| input.Composing \|\| query.Text != input.Text\) return/);
  assert.match(clear, /input.Restore\(""\);\s*query.Text = "";\s*visit.SetFilter\(""\);\s*visit.SetUnityOnly\(false\);[^]*?unityOnly.IsChecked = false;\s*Filter\(\);\s*query.Focus\(FocusState.Keyboard\)/);
  assert.doesNotMatch(clear, /Host\.|Request\(|go\(|UnityImport\(|history.Commit|\.Source\s*=/);
});

test("empty filtered folder and archive results offer one keyboard-reachable reset after both sections are checked", () => {
  const filter = folder.split("void Filter()")[1].split("input.Changed +=")[0];
  assert.match(filter, /rowButtons.Clear\(\);[^]*?bool filtered = visit.UnityOnly \|\| search.Terms.Length > 0;/);
  assert.match(filter, /matches.Length == 0 && nested.Length == 0[^]*?if \(filtered\)\s*\{\s*var reset = FileLink\("条件をクリア", ClearFilters\);\s*rows.Children.Add\(reset\);\s*rowButtons.Add\(reset\);/);
  assert.match(filter, /resultPaths = filtered \? place.FilteredImports\(importEntries, matches, nested\) : null;/);
});
