import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const cs = name => read("native/LibManor/" + name + ".cs");
const routes = cs("Routes");

test("Project tabs and saved avatar drills participate in the same history as pages", () => {
  const react = read("src/pages/ProjectDetailPage.tsx");
  for (const tab of ["assets", "manage", "history"])
    assert.ok(react.includes('projectDetailHref(id, "' + tab + '")'));
  assert.match(cs("ProjectEntry"), /if \(view.Tab == sections\[i\].Tab\) return;\s*rememberStep\?\.Invoke\(\);\s*view.Tab = sections\[i\].Tab;/);
  assert.match(routes, /void RememberProjectStep\(\)[\s\S]*?history.Push\(Capture\(\)\);\s*future.Clear\(\);[\s\S]*?Next.IsEnabled = false/);
  assert.match(routes, /ProjectPages.RestoreTab\(client, id, step.Tab\)/);
  assert.match(cs("SavedAvatars"), /RememberProjectStep\(\);\s*view.ProductQuery = ""[\s\S]*?Inspect\(avatar\)/);
  assert.match(cs("SavedAvatars"), /RememberProjectStep\(\);\s*List\(false\)/);
  assert.match(cs("ProjectHistory"), /!initial && panel.IsLoaded\) RememberProjectStep\(\)/);
});

test("Back restores display filters, never a scan action, transfer destination or previous results", () => {
  const step = routes.slice(routes.indexOf("record ContentsStep"), routes.indexOf("void RememberProjectStep"));
  for (const field of ["Query", "Filter", "Limits", "Expanded", "SuggestionsOpen", "SuggestionQuery", "SuggestionLimit"])
    assert.ok(step.includes("saved." + field));
  assert.match(step, /new\(view.Limits\), new\(view.Expanded\)/);
  assert.doesNotMatch(step, /AfterImport|Automatic|projectScan|\.Send\(|JsonElement/);
  assert.match(routes, /avatar with \{ \}/);
  assert.match(routes, /Screen.Purchases \? orders with \{ \}/);
  assert.match(routes, /SetSource\(entry.Route\);[\s\S]*?orders = filter;[\s\S]*?RestoreProjectStep\(entry.Route.Key, step\);[\s\S]*?Refresh\(entry.Position,/);
  for (const file of ["LiveProjects", "SavedAvatars", "ProjectHistory", "ProjectHistoryTrial", "LivePurchases"])
    assert.ok(cs(file).includes("RestoreLoadedPageOffset("), file);
});

test("Returning to a file hit keeps its exact product scope while the search is being repopulated", () => {
  assert.match(routes, /PanelChoice\? Product/);
  assert.match(cs("Inspector"), /record PanelChoice\(Route Source, string Id, bool FileSearch, ProjectPanelTarget\? Target = null\)/);
  assert.match(routes, /panelFile, manageWorlds, panelProduct, CaptureProjectStep\(\)/);
  assert.match(routes, /SetSource\(entry.Route\);[\s\S]*?panelProduct = entry.Product;[\s\S]*?Refresh\(entry.Position,/);
  assert.match(cs("Inspector"), /direct.FileSearch && !HasPanelFiles\(PanelFileMatch\(item\)\)\) return \[\]/);
  assert.match(cs("Layout"), /Highlight\(DetailsButton, ProductPreviewActive\)/);
});
