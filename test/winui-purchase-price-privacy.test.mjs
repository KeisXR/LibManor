import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../native/LibManor/" + file, import.meta.url), "utf8");
const page = read("LivePurchases.cs");
const display = read("PurchaseDisplay.cs");
const save = page.slice(page.indexOf("async Task SavePrices("), page.indexOf("prices.Toggled +="));

test("a gift-only period or an order without details is not described as no purchases", () => {
  assert.match(page, /data\.Number\("orders"\) == 0 \? "この期間の購入はありません。"[\s\S]*?data\.Number\("items"\) == 0 \? "注文の明細がありません。[\s\S]*?data\.Number\("giftItems"\) == data\.Number\("items"\) \? "贈ったギフトはアバター別の内訳に含まれません。"/);
});

test("hiding amounts invalidates searches and clears prices before the first await", () => {
  const beforeIO = save.slice(0, save.indexOf("await "));
  assert.match(beforeIO, /\+\+serial;[\s\S]*?filter\.Prices\.HidePending = true;[\s\S]*?if \(!reveal\) results\.Children\.Clear\(\);/);
  assert.match(page, /bool Active\(\) => current == client && page\.IsLoaded && serial == request;/);
  assert.match(page, /if \(show != visiblePrices\) resultsOnly = false;/);
});

test("failed saves keep prices masked with a retry across tabs, search and Back in this library", () => {
  assert.match(page, /readonly PurchasePriceState Prices = new\(\);/);
  assert.match(read("Routes.cs"), /Screen\.Purchases \? orders with \{ \}/);
  assert.match(read("ImportPage.cs"), /client = next;[\s\S]*?orders = new\(\);/);
  assert.match(page, /bool show = !filter\.Prices\.HidePending && status\.Flag\("showPrices"\) && \(!summary \|\| data\.Flag\("showPrices"\)\);/);
  assert.match(save, /await Host\.Send\(.+"prices".+"show"\] = reveal.+\);\s*filter\.Prices\.HidePending = false;\s*\}\s*finally/);
  assert.match(save, /visiblePrices = reveal && !filter\.Prices\.HidePending;\s*prices\.IsOn = visiblePrices;[\s\S]*?priceWarning\.Visibility = If\(filter\.Prices\.HidePending\);\s*await Load\(\);/);
  assert.match(page, /Operation\("非表示を保存", \(\) => SavePrices\(false\)\)/);
  assert.match(page, /prices\.IsOn == visiblePrices[\s\S]*?SavePrices\(prices\.IsOn\)/);
  assert.match(page, /priceWarning\.Visibility = If\(!empty && filter\.Prices\.HidePending\);/);
});

test("history, BOOST, gift references, amount bars and price lookup share the visibility gate", () => {
  for (const method of ["Payment", "ItemPrice", "Total", "ReceivedPrice"]) {
    const body = display.split("public static string " + method + "(")[1];
    assert.match(body, /^[^{]+\{\s*if \(!show\) return "";/);
  }
  assert.match(page, /PurchaseDisplay\.Payment\(order, show\)/);
  assert.match(page, /if \(show\) side\.Children\.Add\(.+PurchaseDisplay\.ItemPrice\(/);
  assert.match(page, /PurchaseSummary\(results, data, groups, show, filter/);
  assert.match(page, /PurchaseDisplay\.Total\(data, show, gift: true\)/);
  assert.match(page, /PurchaseDisplay\.ReceivedPrice\(data, show, group: false\)/);
  assert.match(page, /group\.Number\(show \? "amountYen" : "items"\)/);
  assert.match(display, /CanQueryGiftPrices\([^)]+\) =>\s*show &&/);
});
