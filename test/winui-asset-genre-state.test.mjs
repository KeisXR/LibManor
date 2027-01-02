import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const routes = read("Routes");
const navigation = read("Navigation");

test("Back and Forward restore filters as a unit and keep the current asset sort", () => {
  const restore = routes.slice(routes.indexOf("private void Restore(Stack<Entry>"), routes.indexOf("private void GoBack("));
  assert.match(restore, /if \(route.Kind != Screen.Assets\) workspace.Sort = entry.Sort;/);
  assert.match(restore, /workspace.ApplyFilters\(entry.Genre, entry.Avatar, entry.Query, entry.Scope\);\s*workspace.RestoreSelection\(entry.Selected, entry.SelectionAnchor\)/);
  assert.doesNotMatch(restore, /workspace\.(Genre|Avatar|Query|Scope) = entry\./);
});

test("asset genre column, chips and pins return to the target genre's own view", () => {
  const open = routes.slice(routes.indexOf("private void OpenAssetGenre"), routes.indexOf("private void SwitchGenre"));
  assert.match(open, /new Route\(Screen\.Assets\)[\s\S]*?browseStates\.TryGetValue\(\(target, name\), out var saved\)/);
  assert.match(open, /workspace\.ApplyFilters\(name, saved\?\.Avatar \?\? "", saved\?\.Query \?\? "", saved\?\.Scope \?\? AssetScope\.All\)/);
  assert.match(open, /RestoreSelection\(saved\?\.Selected \?\? \[\], saved\?\.SelectionAnchor\)[\s\S]*?saved\?\.Position/);
  assert.doesNotMatch(open, /workspace\.(Avatar|Scope|Sort)\b|saved\?\.Sort/);
  assert.match(routes, /if \(route\.Kind == Screen\.Assets\) \{ OpenAssetGenre\(name\); return; \}/);
  assert.match(navigation, /foreach \(var genre in PinnedGenres\)[\s\S]*?OpenAssetGenre\(genre\)/);
  assert.match(navigation, /GenreLink\(Genres, genre, icon, \(\) => SwitchGenre\(genre\)/);
  assert.match(navigation, /chip\.Click \+= [^\n]*action\(\)/);
});

test("an asset avatar filter cannot hide other genre chips or change their counts", () => {
  assert.match(navigation, /var countAvatar = workspace\.IsWorld \? workspace\.Avatar : ""/);
  assert.match(navigation, /BuildGenres\(countAvatar\)[\s\S]*?countAvatar == "" \? workspace\.Source/);
});

test("empty genres are offered from the live catalog and the pin tracks only its asset list", () => {
  const pins = read("Pins");
  assert.match(pins, /owner.Host != null\s*\? LibrarySearch.GenreLocations\(workspace.State, false\)/);
  assert.match(pins, /genres.Concat\(PinnedGenres\).Distinct\(\)/);
  assert.match(pins, /Choice\(title, pinned\)[^\n]*PinGenreAsync\(genre\)/);
  assert.match(navigation, /genrePins.Clear\(\)[^]*?GenreGlyph\(genre\)[^]*?genrePins\[genre\] = item/);
  assert.match(navigation, /route.Kind == Screen.Assets && !ProductLink \? genrePins.GetValueOrDefault\(workspace.Genre\) : null/);
  assert.match(navigation, /current \?\?= destinations.GetValueOrDefault\(route\)/);
});

test("the pin editor filters all project fields without replacing the checked rows", () => {
  const pins = read("Pins");
  assert.match(pins, /ProjectBrowseModel.FolderHints\(choices\)[^]*?ProjectDiscovery.PinTitle\(project, hints\)[^]*?Local\(project.Id, title, projectIds, projects\)/);
  assert.match(pins, /box.Tag = ProjectBrowseModel.Index\(project, avatars\)/);
  assert.match(pins, /row.Visibility = If\(row.Tag is string index && terms.All\(index.Contains\)\)/);
});

test("clearing an empty asset search keeps its genre just like clearing from the filter bar", () => {
  const page = read("MainPage.xaml");
  assert.match(page, /Screen\.Assets && HasAssetFilters\) ClearFilters\(sender, e\)/);
  assert.match(read("Interactions"), /ClearFilters\(object sender, RoutedEventArgs e\)[\s\S]*?workspace\.ApplyFilters\(workspace\.Genre\)/);
  assert.match(page, /!HasAssetFilters \? "すべてのアセットを表示" : "条件をクリア"/);
});
