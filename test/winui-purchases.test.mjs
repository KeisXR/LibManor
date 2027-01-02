import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const view = read("native/LibManor/LivePurchases.cs");
const react = read("src/pages/PurchasesPage.tsx");

test("WinUI purchases exposes the order, product, and avatar actions next to their original rows", () => {
  for (const action of ["注文詳細 URL をコピー", "BOOTH の注文詳細ページを開く", "商品の管理",
    "商品名をコピー", "BOOTH URL をコピー", "この枠の購入履歴を見る", "アバター詳細を開く", "枠名をコピー"])
    assert.ok(react.includes(action) && view.includes(action), action);
  assert.match(view, /FilterItems\(group:group\.Text\("key"\)\)/);
  assert.match(view, /FilterItems\(label:assigned\.Number\("id"\)\)/);
  assert.match(view, /FilterItems\(pending:true\)/);
  assert.match(view, /続きから読み込む".+ReadOrders\(false\)/);
  assert.match(view, /"pendingOnly"\] = filter\.PendingOnly/);
  assert.match(view, /"limit"\] = 50/);
  assert.doesNotMatch(view, /thumbnailUrl|HttpClient|https?:\/\//);
});

test("a purchase management link opens the editor once for an uncategorized item and leaves excluded items in management", () => {
  const management = read("src/components/ProductExclusions.tsx");
  assert.match(react, /item.inLibrary && \(item.excluded \|\| item.uncategorized\)[^]*?#\/import\/item\//);
  assert.match(management, /setQuery\(focusBoothId\);\s*setEditing\(focusBoothId\);[^]*?!editingProduct\?\.excluded[^]*?<ProductEditDialog/);
  assert.match(view, /var art = new Asset \{ Id = productId, Title = productName, Thumbnail = item.Text\("thumbnailPath"\)/);
  assert.match(view, /LiveButton\(text, run\)[^]*?ActionItem\(itemMenu, "アプリ内で商品を開く", run\)/);
  const action = view.slice(view.indexOf('else if (item.Flag("inLibrary")'), view.indexOf("string quantity ="));
  assert.match(action, /ProductAction\("商品の管理"[^]*?!itemInfo.IsLoaded \|\| current != client[^]*?ManagePurchasedProduct\(productId\);/);
  assert.match(action, /item.Flag\("excluded"\) \|\| !item.Flag\("uncategorized"\) \|\| importView is not \{ \} targetView\) return;/);
  assert.match(action, /DispatcherQueue.TryEnqueue[^]*?current != client \|\| importView != targetView \|\| !ReferenceEquals\(targetView.Owner, route\)[^]*?!targetView.Manage[^]*?targetView.Query != productId\) return;[^]*?EditProductClassification\(art\)/);
  assert.doesNotMatch(action, /productUpdate|\.Send\(|Classify\(|markOwnedAvatar/);
  const fallback = view.slice(view.indexOf("private void ManagePurchasedProduct("), view.indexOf("private void OpenPurchaseLink("));
  assert.match(fallback, /Navigate\(new\(Screen.Import, "import-exclusions"\)[^]*?Query = id[^]*?importView.Go\("import-exclusions"\)/);
  assert.doesNotMatch(fallback, /EditProductClassification|LiveWork/);
});

test("the empty purchase guide links to BOOTH settings without starting a read or connecting the extension", () => {
  assert.match(react, /<SettingsLink section="settings-booth">\s*設定を開く/);
  const guide = view.slice(view.indexOf('if (shortcut is "prices" or "labels")'), view.indexOf("var tabs = new SelectorBar()"));
  assert.match(guide, /途中で中止しても、次回は続きから再開できます。[^]*?LiveButton\("設定を開く", \(\) => Navigate\(new\(Screen.Settings, "BOOTH"\)\)\)/);
  assert.doesNotMatch(guide, /StartReceiver|ReadOrders|CopyPairingCode|\.Send\(/);
});

test("WinUI gift prices are explicit public metadata lookups gated on both sides", () => {
  const fetch = view.split("private async Task GiftPrices(")[1].split("private void ManagePurchasedProduct")[0];
  assert.match(view, /今の価格を取得".+GiftPrices\(false, reload, filter\.Prices, received, actions\)/);
  assert.match(view, /価格を取り直す".+GiftPrices\(true, reload, filter\.Prices, received, actions\)/);
  assert.match(view, /PurchaseDisplay\.CanQueryGiftPrices\(data, show\)/);
  const release = view.replace(/#if LIBMANOR_TRIAL_SMOKE\b[^]*?#endif/g, "");
  assert.match(release, /private bool GiftPriceSourceReady\(\)\s*\{\s*return ExtensionEnabled;\s*\}/);
  assert.match(fetch, /await ConfirmLive\([\s\S]*?!GiftPriceSourceReady\(\)[\s\S]*?"giftPrices".+?"confirmed"\] = true.+?"refresh"\] = refresh/);
  const host = read("src-tauri/src/uno_host.rs").split('"giftPrices" => {')[1].split('"labelCreate" =>')[0];
  for (const check of ["extension::listening(app)", 'flag("confirmed")', "purchases::show_prices",
    "library_walk_running()", "purchase_walk_running()", "received_gifts::fetch(app, refresh)"])
    assert.ok(host.includes(check), check);
  const protocol = read("native/host/src/session.rs").split("const CONNECTED:");
  assert.ok(!protocol[0].includes('"giftPrices"'));
  assert.ok(protocol[1].split("];")[0].includes('"giftPrices"'));
});

test("WinUI purchase labels save per item and keep creation outside the scrollable list", () => {
  const picker = read("native/LibManor/PurchaseLabels.cs");
  assert.match(view, /PurchaseLabelPicker\(productName, item.Number\("id"\)/);
  assert.match(picker, /new ScrollViewer \{ Content = choices[\s\S]*?panel.Children.Add\(form\)/);
  assert.match(picker, /option.Click[\s\S]*?Save\(changed\)/);
  assert.match(picker, /"labelCreate"[\s\S]*?next.Add\(added.GetProperty\("id"\)[\s\S]*?"itemLabels".*?"item"\] = item/);
  assert.match(picker, /flyout.Closed[\s\S]*?ReloadIfClosed\(\)/);
  assert.doesNotMatch(picker, /ConfirmLive|ContentDialog/);
});
