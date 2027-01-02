import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const cs = file => read("native/LibManor/" + file + ".cs");
const products = cs("ImportProducts");
const settings = cs("SettingsPage");
const updates = cs("AssetUpdateLog");

test("managed and excluded products can open their exact classification log from the keyboard, touch or row menu", () => {
  const react = read("src/components/ProductExclusions.tsx");
  const menu = products.slice(products.indexOf("var menu = new MenuFlyout()"), products.indexOf("items.Children.Add(row)"));
  for (const action of ["分類記録を見る", "BOOTH で開く", "商品名をコピー", "商品IDをコピー"]) {
    assert.ok(react.replaceAll(" ", "").includes(action.replaceAll(" ", "")), action);
    assert.ok(menu.replaceAll(" ", "").includes(action.replaceAll(" ", "")), action);
  }
  assert.match(menu, /menu.Opening \+=[^]*if \(!Current\(\)\) return;[^]*"分類記録を見る", \(\) =>\s*\{\s*if \(!Current\(\)\) return;\s*view.ManagedProduct = id;\s*OpenClassificationLog\(id\);/);
  assert.match(menu, /BoothProductUrl\(link\) != null\)\s*ActionItem\(menu, "BOOTH で開く", \(\) => OpenBoothProduct\(link\)\)/);
  assert.match(menu, /Content = "⋯"[^;]*Flyout = menu[^]*AutomationProperties.SetName\(more,[^]*row.ContextFlyout = menu/);
  assert.doesNotMatch(menu, /if \(!removed|entrySearch|PickOne|\.Send\(/);
});

test("each active managed product opens the single-product editor, including avatars and products with no card", () => {
  const react = read("src/components/ProductExclusions.tsx");
  assert.match(react, /editing && products != null && !editingProduct\?\.excluded[^]*?<ProductEditDialog boothId=\{editing\}/);
  assert.match(products, /bool Current\(\) => body.IsLoaded && host == client.Host && view == importView/);
  assert.match(products, /Action\? editClassification = null;\s*if \(!removed\)[^]*assets.GetValueOrDefault\(id\) \?\? new Asset \{ Id = id, Title = title \}/);
  assert.match(products, /editClassification = \(\) =>[^]*if \(Current\(\)\) LiveWork\("分類を編集", \(\) => EditProductClassification\(item\)[^]*LiveButton\("編集", editClassification\)[^]*if \(editClassification != null\) ActionItem\(menu, "分類を編集…", editClassification/);
  assert.doesNotMatch(products, /Classify\(|product.Text\("category"\) != "avatar"|workspace.Selected|"productUpdate"/);
  assert.match(cs("ProductEditor"), /Request\("product", asset.Id\)[^]*"productUpdate", \["revision"\] = item.Text\("revision"\)/);
});

test("exclusion offers immediate undo on the same library, even after filtering the product out of the list", () => {
  assert.match(read("src/components/ProductExclusions.tsx"), /else notify\([^\n]*restoreExcluded\(product.boothId/);
  assert.match(products, /async Task ChangeExclusion\(\)[^]*await ConfirmLive\([^;]*;\s*if \(!Current\(\)\) return;\s*await host.Send\([^;]*"exclude"/);
  assert.match(products, /Operation\(removed \? "元に戻す" : "除外", ChangeExclusion\)[^]*LiveWork\(toggle, ChangeExclusion\)/);
  assert.match(products, /await ReloadLive\(\);\s*if \(host != client.Host\) return;\s*if \(removed\) LiveMessage\("除外を解除しました。"\);\s*else LiveMessage\([^;]*actions: \[new\("元に戻す", \(\) => ExcludeFromMenu\(new Asset \{ Id = id, Title = title \}, false\)\)/);
  assert.match(cs("Notices"), /item.Value.Owner != client\) return;\s*Notice.IsOpen = false;\s*action.Run\(\)/);
  assert.match(cs("ProductMenu"), /void ExcludeFromMenu\(Asset item, bool exclude\)[^]*"exclude", \["id"\] = item.Id, \["excluded"\] = exclude[^]*await ReloadLive\(\)/);
});

test("managed search uses the shared whitespace tokenizer and Escape clears only committed search text", () => {
  assert.match(products, /Header = "商品を検索"[^]*Header = "表示する商品"/);
  assert.match(products, /var terms = new LibrarySearch\(view.Query\).Terms;[^]*terms.All\(t => p.Text.Contains\(t, StringComparison.Ordinal\)\)/);
  assert.match(cs("LibrarySearch"), /Terms = Workspace.Fold\(text\)\s*\.Split\(\(char\[\]\?\)null, StringSplitOptions.RemoveEmptyEntries\)/);
  const keyboard = products.slice(products.indexOf("query.KeyDown +="), products.indexOf("scope.SelectionChanged +="));
  assert.match(keyboard, /input.Composing \|\| e.Key != Windows.System.VirtualKey.Escape[^]*query.Text = ""/);
  assert.doesNotMatch(keyboard, /view.Filter|scope.SelectedIndex|\.Send\(/);
});

test("returning from a product log reloads managed rows and restores only navigation data", () => {
  const routes = cs("Routes");
  assert.match(routes, /record ManagedStep\(string Query, int Filter, int Limit, string\? Product\);/);
  assert.match(routes, /ReferenceEquals\(view.Owner, route\) && view.Expanded.Contains\("import-exclusions"\)[^]*?Managed = CaptureManagedStep\(\)/);
  assert.match(routes, /entry.Managed is \{ \} managed[^]*?new ImportView\(route, false\)[^]*?Query = managed.Query, Filter = managed.Filter, ManagedLimit = managed.Limit,[^]*?ManagedProduct = managed.Product[^]*?importView.Go\("import-exclusions"\)/);
  assert.match(products, /Request\("managed"\)[^]*?shown == 0 \? view.ManagedLimit : shown \+ 40/);
  assert.match(products, /if \(view.ManagedProduct == id\) FocusRecordTarget\(more, verticalAlignment: 0\.5\);[^]*?query.WatchFilter[^]*?view.ManagedLimit = 40;[^]*?view.ManagedProduct = null;/);
  assert.match(cs("RecordSearch"), /FocusRecordTarget\(Control control, double verticalAlignment = 0\)[^]*?VerticalAlignmentRatio = verticalAlignment/);
});

test("catalog shortcut opens the available maintenance section without running a repair", () => {
  assert.match(read("src/pages/SettingsPage.tsx"), /jumpToAppLocation\("#\/settings", "settings-maintenance", "settings-debug"\)/);
  assert.match(settings, /SettingIndex\(\) => WithSettingLinks\(/);
  assert.match(settings, /var entries = SettingIndex\(\);[^]*category == "対応表" && entries.Any\(s => s.Key == "maintenance-tools"\)[^]*LiveButton\("「メンテナンス」へ", \(\) => Navigate\(new\(Screen.Settings, "maintenance-tools"\)\)/);
  assert.match(cs("LibrarySearch"), /"maintenance-tools", "maintenance", "メンテナンス"/);
  assert.match(cs("ClassificationFeedback"), /section.IsExpanded = shortcut != null[^]*"maintenance-tools" => \(Button\)maintenance.Children\[0\]/);
});

test("pending updates can fold independently of errors and history, preserving the disclosure while filtering", () => {
  assert.match(read("src/pages/AssetUpdateLogPage.tsx"), /<details open id="asset-update-pending">/);
  assert.match(updates, /bool pendingExpanded = true;[^]*new Expander[^]*Content = cards, IsExpanded = pendingExpanded/);
  assert.match(updates, /foreach \(var row in pending.Take\(pendingLimit\)\) cards.Children.Add\(Record\(row, false, true\)\)/);
  assert.match(updates, /section.Expanding \+= [^]*pendingExpanded = true; FillPending\(\);[^]*section.Collapsed \+= [^]*pendingExpanded = false;[^]*if \(pendingExpanded\) FillPending\(\);/);
  assert.match(updates, /body.Children.Add\(section\);\s*\}\s*if \(errors.Length > 0\)[^]*body.Children.Add\(RecordHeading\(\$"検出履歴/);
  assert.match(updates, /var input = search.WatchFilter\(\);[^]*Workspace.Fold\(input.Text.Trim\(\)\)[^]*input.Changed \+= _ => \{ pendingLimit = limit = 20; Render\(\); \}/);
});
