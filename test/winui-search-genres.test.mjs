import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");

test("the Rust catalogs used by WinUI retain the same 28 genre destinations as React", () => {
  const ts = source("src/types.ts");
  const labels = Object.fromEntries([...ts.split("export const GENRE_LABEL")[1].split("};")[0]
    .matchAll(/(\w+): "([^"]+)"/g)].map(([, key, label]) => [key, label]));
  const rust = source("native/domain/src/genre.rs");
  const core = source("native/core/src/lib.rs");
  let count = 0;
  for (const name of ["ASSET_GENRES", "WORLD_GENRES"]) {
    const keys = JSON.parse(ts.split("export const " + name + " = ")[1].split(" as const")[0]);
    const tuples = [...rust.split("pub const " + name)[1].split("];")[0].matchAll(/\("([^"]+)", "([^"]+)"\)/g)];
    assert.deepEqual(tuples.map(([, key, label]) => [key, label]), keys.map(key => [key, labels[key]]));
    assert.ok(core.includes(name.toLowerCase() + ": genre::" + name));
    count += keys.length + 2;
  }
  assert.equal(count, 28);
  assert.equal(labels.free, "無料");
  assert.equal(labels.unset, "ジャンル未設定");
});

test("search opens each asset genre and the all-assets page with the same filters and selection as the genre column", () => {
  const index = source("src/appSearchIndex.ts");
  assert.match(index, /key: "nav:assets"[^\n]*href: "#\/assets"/);
  assert.match(index, /function genreEntries[^]*?href: genreHref\(base, genre\)/);
  assert.match(source("src/pages/AssetsPage.tsx"), /const key = "assets\."[^\n]*selected \?\? "all"[^]*?readViewState\(key, initial\)/);
  const page = source("native/LibManor/SearchPage.cs");
  assert.match(page, /void OpenPage\(Screen screen, string\? genre = null\)[^]*?if \(screen == Screen.Assets\) OpenAssetGenre\(genre \?\? ""\);/);
  assert.match(page, /Location\(title, "メインメニュー", "サイドバー " \+ keywords, \(\) => OpenPage\(screen\)\)/);
  assert.match(page, /LibrarySearch.GenreLocations\(state, screen == Screen.Worlds\)[^;]*OpenPage\(screen, genre\)/);
  const routes = source("native/LibManor/Routes.cs");
  const open = routes.slice(routes.indexOf("private void OpenAssetGenre"), routes.indexOf("private void SwitchGenre"));
  assert.match(open, /browseStates.TryGetValue\(\(target, name\), out var saved\)[^]*?workspace.ApplyFilters\(name, saved\?\.Avatar \?\? "", saved\?\.Query \?\? "", saved\?\.Scope \?\? AssetScope.All\);\s*workspace.RestoreSelection\(saved\?\.Selected \?\? \[\], saved\?\.SelectionAnchor\);[^]*?saved\?\.Position/);
});

test("world search still selects its own catalog before applying the requested genre", () => {
  const page = source("native/LibManor/SearchPage.cs");
  assert.match(page, /else if \(genre != null\) Navigate\(new\(screen\), \(\) => workspace.ApplyFilters\(genre\)\);\s*else Navigate\(new\(screen\)\);/);
  const model = source("native/LibManor/LibrarySearch.cs");
  assert.match(model, /catalog.Append\("無料"\).Append\("未分類"\).Concat\(products.Select\(item => item.Genre\)\)/);
  assert.match(model, /yield return \(key == "未分類" \? "ジャンル未設定" : key, key\);/);
});
