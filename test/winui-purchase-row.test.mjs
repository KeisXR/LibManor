import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const page = read("native/LibManor/LivePurchases.cs");
const react = read("src/pages/PurchasesPage.tsx");
const unity = read("native/LibManor/PurchaseUnity.cs");

test("a purchase item narrows the current order search and Back restores the original page", () => {
  assert.match(react, /purchasesHref\("history", groupKey, null\)/);
  const row = page.split("void FilterItems(")[1].split("void ApplyFilters()")[0];
  assert.match(row, /Navigate\(new\(Screen.Purchases\), \(\) =>[\s\S]*?if \(group != null\) filter.Group = group;/);
  assert.match(row, /if \(label.HasValue\)\s*\{[^}]*filter.Gift = null;\s*filter.Label = label;\s*\}/);
  assert.match(row, /filter.Offset = 0;\s*filter.FiltersOpen = true;[\s\S]*?return;/);
  assert.doesNotMatch(row, /filter\.(?:Reset\(|(?:Search|Year|PendingOnly)\s*=)|Load\(/);
  const routes = read("native/LibManor/Routes.cs");
  assert.match(routes, /Screen.Purchases \? orders with \{ \}/);
  assert.match(routes, /history.Push\(previous\);[\s\S]*?configure\?\.Invoke\(\);/);
  assert.match(routes, /if \(entry.Orders is \{ \} filter\) orders = filter;/);
});

test("purchase artwork uses the local image allowed by the order, even outside the asset lists", () => {
  assert.match(react, /<Thumb path=\{item.thumbnailPath\}/);
  const items = page.split('foreach (var order in data.Rows("orders"))')[1].split("Pager();")[0];
  assert.match(items, /Title = productName, Thumbnail = item.Text\("thumbnailPath"\)[\s\S]*?AssetRow.Artwork\(art, 42\)/);
  assert.doesNotMatch(items, /local.GetValueOrDefault|thumbnailUrl|HttpClient/);
  assert.match(read("native/LibManor/AssetRow.cs"), /uri.IsFile && !uri.IsUnc[\s\S]*?image.ImageFailed[\s\S]*?Placeholder\(/);
});

test("a purchase shortcut requires a personal order and the exact saved variation of its linked item", () => {
  const linked = page.split('if (item.TryGetProperty("libraryLink"')[1].split('else if (item.Flag("inLibrary")')[0];
  assert.match(linked, /OpenLinkedProduct\(productId, link\)/);
  assert.match(linked, /!order.Flag\("gift"\) && \(order.Flag\("detailRead"\) \|\| selected == false\)/);
  assert.match(linked, /PurchaseDisplay.Destination\(workspace.State, productId, link\).Item is \{ \} product\)\s+AddPurchaseUnity\(actions, itemMenu, product, item.Text\("variation"\)\)/);
  assert.match(unity, /!repeated.Contains\(file.Name\) && UnityMenuName\(file.Name\)/);
  assert.match(unity, /file.SharedName \? file.Editions\(\) : new\[\] \{ file \}/);
  assert.match(unity, /\.Where\(file => file.Status == "保存済み" && file.Variation == variation\)/);
  assert.match(unity, /if \(candidates.Length == 0\) return;/);
  assert.doesNotMatch(unity, /FileChoices\(|Host.Send|OpenProductFiles\(|UnityImport\(|TrackRemoteItem|Navigate\(/);
});

test("purchase actions use the same local checks for the visible button and context menu", () => {
  assert.match(unity, /busy \|\| !actions.IsLoaded \|\| host != client.Host \|\| state != workspace.State/);
  assert.match(unity, /CurrentFileChecks.ForFile\(product.Id, file\) is \{ \} missing\)\s*\{\s*RecheckCard\(product, missing\);\s*return;/);
  assert.match(unity, /else if \(file.IsEdition\)\s+OpenEdition\(product, file, true\);\s+else\s+RunFileShortcut\(product, file.Name, true, source: FileMenuSource.Local, directMatch: file\)/);
  assert.match(unity, /candidates is \[var only\][\s\S]*LiveButton\(title, \(\) => Open\(only\)\)[\s\S]*ActionItem\(menu, hint, \(\) => Open\(only\)\)/);
  assert.match(unity, /file.Name \+ "（" \+ variation \+ "）"/);
  assert.match(unity, /foreach \(var file in candidates\)[\s\S]*ActionItem\(choices, label, \(\) => Open\(file\)\);\s+ProductCommand\(submenu, label, \(\) => Open\(file\)\)/);
  assert.match(unity, /menu.Items.Add\(submenu\)[\s\S]*Flyout = choices/);
});

test("Back from either kind of purchase ZIP restores only the original variation and not missing files", () => {
  const quick = read("native/LibManor/QuickFiles.cs");
  const available = unity.split("void Open(AssetFile file)")[0];
  assert.match(available, /file.Variation == variation\)\s*\.OrderBy\(file => file.Superseded\)[^]*?file.IsEdition \? file : new AssetFile[^]*?Bytes = file.Bytes, Superseded = file.Superseded/);
  assert.match(unity, /file.Superseded \? "　以前のファイル"[^]*?FormatSize\(file.Bytes.Value\)/);
  assert.match(unity, /var offered = candidates.Where\(f => CurrentFileChecks.ForFile\(product.Id, f\) == null\).ToArray\(\);\s*if \(offered.Length > 1\)/);
  assert.match(unity, /if \(file.IsEdition\)\s*OpenMenuEdition\(product, file, offered, localMenu: true\);\s*else\s*RunFileShortcut\(product, file.Name, true, source: FileMenuSource.Local,\s*previous: offered.Select\(f => f.Name\).ToArray\(\), directMatch: file, menuSnapshot: offered\)/);
  assert.match(quick, /if \(localMenu\)[^]*?RestoreSavedMenu\(item.Id, item.Title, available, offered, launch\)/);
  assert.match(quick, /if \(savedMenu != null\)[^]*?RestoreSavedMenu\(id, title, listing.EnumerateArray\(\).ToArray\(\), savedMenu, launch\)/);
});
