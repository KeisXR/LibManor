import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const page = read("native/LibManor/LivePurchases.cs");
const lookup = page.slice(page.indexOf("private async Task GiftPrices("), page.indexOf("private void ManagePurchasedProduct"));

test("gift lookup mirrors the inline purchase progress with only the current gift job's counts", () => {
  const react = read("src/pages/PurchasesPage.tsx");
  assert.match(react, /activeJob\(progressBoard, GIFT_PRICE_JOB\)[^]*?className="purchase-progress inline-progress"[^]*?current=\{giftProgress\?\.current[^]*?total=\{giftProgress\?\.total/);
  const rust = read("src-tauri/src/received_gifts.rs");
  assert.match(rust, /JOB: &str = "gift-prices"[^]*?progress\.update\(\s*index as u32,\s*total,[^]*?index \+ 1/);
  assert.match(lookup, /new ProgressBar \{[^}]*IsIndeterminate = true[^]*?AutomationProperties.SetName\(bar,[^]*?received\.Children\.Add\(text\);\s*received\.Children\.Add\(bar\);/);
  assert.match(lookup, /job != "gift-prices" \|\| state != "running" \|\| total <= 0[^]*?queue\.TryEnqueue[^]*?if \(!running \|\| !Active\(\)\) return;/);
  assert.match(lookup, /Math\.Clamp\(current, 0, total - 1\);[^]*?\{index \+ 1:N0\} \/ \{total:N0\} 件[^]*?bar\.Maximum = total;\s*bar\.Value = index;/);
});

test("gift lookup requires a live visible summary, disables both actions and recovers on failure", () => {
  assert.match(lookup, /client == owner && route is \{ Kind: Screen\.Purchases, Key: "summary" \}\s*&& actions\.IsLoaded && !prices\.HidePending && prices == orders\.Prices/);
  assert.match(lookup, /await ConfirmLive[^]*?if \(!Active\(\) \|\| prices\.CheckingGifts \|\| !GiftPriceSourceReady\(\) \|\| checkingAssets\) return;/);
  assert.match(lookup, /actions\.Children\.OfType<Button>\(\)[^]*?button\.IsEnabled = false;[^]*?prices\.CheckingGifts = true;\s*host\.Progress \+= Progress;/);
  assert.match(lookup, /try\s*\{[^]*?"op"\] = "giftPrices"[^]*?finally\s*\{\s*running = prices\.CheckingGifts = false;\s*host\.Progress -= Progress;/);
  assert.match(lookup, /else if \(Active\(\)\)[^]*?received\.Children\.Remove\(bar\);[^]*?button\.IsEnabled = true;[^]*?await reload\(\);/);
  assert.equal(lookup.match(/"op"\] = "giftPrices"/g)?.length, 1);
});

test("the isolated offline smoke sample exercises the actual callback and error path before any lookup", () => {
  const release = page.replace(/#if LIBMANOR_TRIAL_SMOKE\b[^]*?#endif/g, "");
  assert.doesNotMatch(release, /GiftProgressSample|\.test-gift-progress|動作確認用の見本|Progress\("gift-prices"/);
  assert.match(page, /GiftProgressSample => DesktopHost\.IsTrial &&\s*File\.Exists\(Path\.Combine\(DesktopHost\.TrialDirectory, "\.test-gift-progress"\)\)/);
  assert.match(page, /if \(GiftProgressSample\) return client\.Host is \{ Listening: false \};/);
  assert.match(lookup, /bool sample = GiftProgressSample;[^]*?BOOTH には接続せず[^]*?await ConfirmLive[^]*?if \(sample != GiftProgressSample\) return;/);
  const beforeSend = lookup.slice(lookup.indexOf("host.Progress += Progress;"), lookup.indexOf("result = await host.Send"));
  assert.match(beforeSend, /if \(sample\)\s*\{\s*const int count = 20;\s*for \(int i = 0; i < count; i\+\+\)\s*\{\s*Progress\("gift-prices", i, count, "running"\);\s*await Task\.Delay\(1000\);\s*\}\s*throw new InvalidOperationException/);
  assert.doesNotMatch(beforeSend, /\.Send\(|HttpClient/);
});

test("switching off while prices are being checked hides immediately and waits for the single queued save", () => {
  assert.match(page, /filter\.Prices\.HidePending = true;\s*if \(!reveal\) results\.Children\.Clear\(\);[^]*?await Host\.Send\(.+"prices"/);
  assert.match(page, /if \(!prices\.IsOn && filter\.Prices\.CheckingGifts\)\s*\{\s*filter\.Prices\.HideDuringGiftCheck \?\?= SavePrices\(false\);\s*return;\s*\}\s*if \(busy\)/);
  assert.match(lookup, /host\.Progress -= Progress;\s*if \(prices\.HideDuringGiftCheck is \{ \} hide\)\s*\{\s*prices\.HideDuringGiftCheck = null;\s*await hide;\s*\}\s*else if \(Active\(\)\)/);
  assert.match(lookup, /if \(!report \|\| client != owner \|\| prices\.HidePending[^]*?return;\s*LiveMessage\(PurchaseDisplay\.GiftReport/);
});
