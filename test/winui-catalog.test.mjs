import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const host = read("src-tauri/src/uno_host.rs");
const settings = read("native/LibManor/SettingsPage.cs");
const catalog = read("native/LibManor/CatalogSettings.cs");

test("the live settings index and the React catalog row share their actions", () => {
  const react = read("src/pages/SettingsPage.tsx");
  for (const label of ["同梱の対応表", "対応表を更新", "出典", "利用規約", "対応表について詳しく"]) {
    assert.ok(react.includes(label) && (settings + catalog).includes(label), label);
  }
  assert.match(settings, /if \(client\.Host == null\)[\s\S]*?yield break;[\s\S]*?new\("catalog", "対応表", "同梱の対応表"/);
  assert.match(settings, /"catalog" or "app-update" => -3, "library" or "version" or "avatars" => -2/);
  assert.match(catalog, /refresh\.Click \+= .*LiveWork\("対応表を更新中", Update\)/);
  const readOnly = catalog.slice(catalog.indexOf("async void Read()"), catalog.indexOf("async Task Update()"));
  assert.match(readOnly, /Request\("catalogInfo"\)[\s\S]*?owner != client\.Host \|\| !row\.IsLoaded/);
  assert.doesNotMatch(readOnly, /refreshAvatarCatalog|LaunchUriAsync/);
  assert.match(catalog, /await Request\("refreshAvatarCatalog"\)[\s\S]*?await ReloadLive\(\)[\s\S]*?report.Number\("added"\)[\s\S]*?report.Number\("total"\)/);
});

test("the extension-independent trial routes use the existing fixed-source catalog commands", () => {
  const offline = read("native/host/src/session.rs").split("const OFFLINE:")[1].split("];")[0];
  for (const op of ["catalogInfo", "refreshAvatarCatalog", "markOwnedAvatar"]) assert.ok(offline.includes('"' + op + '"'));
  assert.match(host, /"catalogInfo" => json!\(api::catalog_info\(app\.state\(\)\)\?\)/);
  const update = host.split('"refreshAvatarCatalog" => {')[1].split("\n        }")[0];
  assert.match(update, /api::refresh_avatar_catalog\(app.clone\(\), app.state\(\)\).await\?;[\s\S]*?notify_library_changed/);
  assert.doesNotMatch(update, /req\.|text\(|url\(/);
});

test("owned status from a managed product requires confirmation, separate from manual body assignment", () => {
  const view = read("native/LibManor/ImportProducts.cs");
  assert.match(view, /CatalogDisplay\.ShowOwnedAction\(product\)[\s\S]*?ConfirmLive\("所持アバターにしますか？"[\s\S]*?owner != client.Host \|\| importView != view\) return;[\s\S]*?Request\("markOwnedAvatar", id\)[\s\S]*?await ReloadLive\(\)/);
  assert.match(host, /"markOwnedAvatar" => \{[\s\S]*?api::mark_owned_avatar\(app.state\(\), id\(\)\?\)\?/);
  assert.match(host, /"owned" \| "ownedManual" \| "ownedRelease" \| "ownedUndo"/);
});
