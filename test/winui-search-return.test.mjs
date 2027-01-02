import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const page = read("native/LibManor/SearchPage.cs");

test("search starts set editing in place and updates the badge only on realized rows", () => {
  const react = read("src/pages/SearchPage.tsx");
  assert.match(react, /const handleStartSetEditing[\s\S]*?assetSets\?\.start\(\{ setId \}\)/);
  const destinations = read("native/LibManor/SearchDestinations.cs");
  assert.match(destinations, /void Edit\(\) => BeginEditing\(set, stayOnPage: true\)/);
  assert.match(page, /badge\.Visibility = If\(editingSetId == setId\)/);
  assert.match(page, /row\.Loaded \+= .*ProductPreviewChanged \+= Update; Update\(\);/);
  assert.match(page, /row\.Unloaded \+= .*ProductPreviewChanged -= Update;/);
  assert.match(read("native/LibManor/ExplorerCommands.cs"), /searchView != null \? searchView\.Products : rows;[\s\S]*?row\.SetEditor\(/);
});

test("a search refresh after a set edit remembers the scroll without recording the list reset", () => {
  assert.match(page, /scroll\.ViewChanged \+=[\s\S]*?if \(!restoring && Current\(\)\) saved\.Offset = scroll\.VerticalOffset/);
  assert.match(page, /restoring = target != null \|\| saved\.Offset > 0;\s*list\.ItemsSource = entries;/);
  assert.match(page, /!ReferenceEquals\(list\.ItemsSource, entries\)[\s\S]*?ChangeView\(null, saved\.Offset, null, true\);\s*restoring = false;/);
});

test("refining global search keeps a selected product only after its current hit is available", () => {
  const react = read("src/pages/SearchPage.tsx");
  assert.match(react, /const selectedProduct = useMemo[^]*?combinedProducts\.find\(\(item\) => item\.boothId === selectedId\)[^]*?previewOpen \? selectedProduct : null/);
  assert.match(page, /view\.Selected\?\.SearchMatch is \{ \} match[^]*?position\.Preview = LibrarySearch\.AvatarScope\.Capture\(match\)/);
  assert.match(page, /active && panelProduct is \{ SetLocation: null \} direct && direct.Source == route/);
  assert.match(page, /if \(search\.Terms\.Length == 0\)[^]*?return page;[^]*?ProductPreviewActive && panelProduct is \{ Source.Kind: Screen.Search, Target: null, SetFiles: null, SetLocation: null, Avatar: null \} prior/);
  assert.match(page, /prior\.Source != current && searchPositions\.TryGetValue\(prior.Source, out var before\)[^]*?selection\.Id == prior\.Id[^]*?saved\.PendingPreview = panelProduct = new PanelChoice\(current, prior\.Id, FileSearch: true\)/);
  assert.match(read("native/LibManor/Inspector.cs"), /if \(direct\.FileSearch && !HasPanelFiles\(PanelFileMatch\(item\)\)\) return \[\]/);
  const restore = page.slice(page.indexOf("view.Products = [.. assets, .. worlds]"), page.indexOf("total = locations.Length"));
  assert.match(restore, /ReferenceEquals\(panelProduct, saved\.PendingPreview\)[^]*?saved\.PendingPreview = null;[^]*?if \(resumingPreview\)[^]*?ProductPreviewActive && saved\.Preview is \{ \} previous[^]*?r\.Item\.Id == previous\.Id[^]*?KeepsSearchPreview\(previous, match\)[^]*?new PanelChoice\(current, previous\.Id, HasPanelFiles\(match\)\) : null/);
  assert.doesNotMatch(restore, /ShowPanelProduct|OpenPanel|\.Focus\(|\.Send\(|UnityImport|FileActions/);
});

test("a search refinement can narrow files but cannot broaden, swap an edition or lose a folder constraint", () => {
  const scope = page.slice(page.indexOf("private static bool KeepsSearchPreview("), page.indexOf("private static Grid SearchLocation("));
  assert.match(scope, /prior\.Id != match\.Asset\.Id \|\| prior\.CatalogOnly \|\| match\.Variation && !HasPanelFiles\(match\)/);
  assert.match(scope, /prior\.Files\.Length == 0 && prior\.Folders\.Length == 0\) return true/);
  assert.match(scope, /!HasPanelFiles\(match\) \|\| prior\.Resolve\(match\.Asset\) == null\) return false/);
  assert.match(scope, /prior\.File != null \|\| prior\.Edition != null\) return prior\.Matches\(match\)/);
  assert.match(scope, /!match\.MatchedFiles\.Except\(prior\.Files\)\.Any\(\) && !match\.MatchedFolders\.Except\(prior\.Folders\)\.Any\(\)/);
});

test("an inline filename or status filter survives refining the global query without reusing a preferred ZIP", () => {
  const carry = page.slice(page.indexOf("if (ProductPreviewActive && panelProduct is"), page.indexOf("var list = new ListView"));
  assert.match(carry, /new PanelChoice\(current, prior\.Id, FileSearch: true\)[^]*?CapturePanelFiles\(\) is \{ Tab: Panel\.Preview, Products: \[var product\] \} files && product == prior\.Id/);
  assert.match(carry, /\(files\.Query\.Length != 0 \|\| files\.Scope != FileActionScope\.All\)\)\s*RestorePanelFiles\(files\);/);
  assert.doesNotMatch(carry, /panelFile\b|Preferred|\.Path\b|\.Stamp\b|RestorePanelFiles\(null\)/);
  const panel = read("native/LibManor/Inspector.cs");
  assert.match(panel, /bool wait = selected\.Length == 0 && route\.Kind == Screen\.Search && panelProduct is \{ FileSearch: true \} hit\s*&& saved\.Products is \[var id\] && id == hit\.Id/);
  assert.match(panel, /if \(resume != null\) filter\.Text = resume\.Query;[^]*?var status = resume\?\.Scope[^]*?checkedFiles\.Where\(f => FileActionFilter\.Matches\(f, query, status, single\.Title\)\)[^]*?matches is \[var unique\]\)\s*panelFile = preview with \{ Preferred = FileEdition\.From\(single\.Title, unique\)/);
});
