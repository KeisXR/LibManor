import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = file => readFileSync(new URL("../native/LibManor/" + file, import.meta.url), "utf8");
const routes = read("Routes.cs");

test("purchase and ID links land on a single centered selection in All, including same-page links", () => {
  assert.match(read("LivePurchases.cs"), /OpenLinkedProduct\(productId, link\)/);
  const open = routes.split("private void OpenCatalogProduct")[1].split("private FrameworkElement")[0];
  assert.match(open, /new Route\(target, id\)[\s\S]*Navigate\(destination,[\s\S]*panelProduct = null;\s*panelFile = null;[\s\S]*workspace\.ResetFilters\(\);[\s\S]*if \(!WorldCards \|\| ProductPreviewActive\) workspace\.Select\(id\);[\s\S]*FocusRow\(id, center: true\)/);
  assert.doesNotMatch(open, /workspace\.Genre\s*=|details = true|panel = Panel.Preview/);
});

test("catalog links keep their own list state and never become the saved ordinary selection", () => {
  assert.match(routes, /Screen.Assets or Screen.Worlds when ProductLink:[\s\S]*?workspace.OpenProductLink\(route.Key, route.Kind == Screen.Worlds\)/);
  assert.match(read("Navigation.cs"), /route.Kind == Screen.Assets && !ProductLink\) BrowseAssets\(""\);\s*else Navigate\(new\(Screen.Assets\)\)/);
  assert.match(read("Preferences.cs"), /IsTrial && !ProductLink && \(IsExplorer \|\| route.Kind == Screen.Set\)/);
  assert.match(read("MainPage.xaml.cs"), /IsTrial && IsExplorer && !ProductLink[\s\S]*?prefs.Selection = selected.Select\(a => a.Id\).ToArray\(\);/);
  assert.match(read("Interactions.cs"), /Scope.Visibility = If\(!ProductLink\)/);
  assert.equal(read("MainPage.xaml").match(/Visibility="\{x:Bind LinkCue\}"/g)?.length, 3);
});

test("a later link, navigation or history change invalidates late lookups, including A to B to A", () => {
  for (const name of ["Navigate", "Restore"]) {
    const method = routes.split("private void " + name + "(")[1].split("\n    }")[0];
    assert.match(method, /productNavigation\+\+;\s*(?:[\s\S]*?)LeaveSearch\(\)/);
  }
  assert.match(routes, /request = \+\+productNavigation[\s\S]*?host == client.Host && request == productNavigation[\s\S]*?ReferenceEquals\(state, workspace.State\)/);
});

test("a folder redraw restores the current filter without granting Unity access from its label", () => {
  const files = read("PanelFiles.cs");
  assert.match(files, /var visit = history\.Visit;\s*var query = new TextBox \{ Text = visit\.Filter[\s\S]*?history\.Visit != visit \|\| !query\.IsLoaded[\s\S]*?visit\.SetFilter\(value\)/);
  assert.match(files, /void Go\([\s\S]*?rememberFolderPosition\?\.Invoke\(\);[\s\S]*?session\.Navigate\(request\)[\s\S]*?history\.Commit\(place, delta\)[\s\S]*?visit\.Offset = DetailScroll\.VerticalOffset/);
  assert.match(files, /KnownProduct\(label\)[\s\S]*?OpenProduct\(id\)/);
});
