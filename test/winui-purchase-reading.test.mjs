import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const panel = read("native/LibManor/PurchaseReading.cs");
const page = read("native/LibManor/LivePurchases.cs");
const live = read("native/LibManor/LiveLibrary.cs");
const receiver = page.split("private FrameworkElement PurchaseReceiver(")[1].split("private FrameworkElement PurchasePage(")[0];

test("the purchase page offers only the recovery actions for the receiver's current state", () => {
  assert.match(receiver, /!status\.TryGetProperty\("integration"[^]*?\? PurchaseConnection\.Unknown/);
  assert.match(receiver, /!owner\.Listening \|\| !status\.Flag\("listening"\) \? PurchaseConnection\.Stopped/);
  assert.match(receiver, /"extensionBridgeConnected"\) \? PurchaseConnection\.Connected[^]*?"paired"\) \? PurchaseConnection\.Offline : PurchaseConnection\.Unpaired/);
  assert.match(receiver, /if \(next == PurchaseConnection\.Stopped\) actions.Children.Add\(StartReceiver\(\)\)/);
  assert.match(receiver, /if \(next == PurchaseConnection\.Unpaired\) actions.Children.Add\(CopyPairingCodeButton\(Current\)\)/);
  assert.match(receiver, /PurchaseConnection\.Offline => "ペアリングした Chrome \/ Edge/);
  assert.match(receiver, /if \(next != PurchaseConnection\.Unknown\)[^]*?"読み込みの設定"[^]*?"import-pairing-code"/);
  assert.match(read("native/LibManor/ExtensionPanel.cs"), /StartReceiver\(\) => Operation[^]*?IsTrial \? StartExtension[^]*?await ConfirmLive[^]*?"enableExtension"/);
});

test("receiver notifications and manual rechecks keep purchase search and do not start another read", () => {
  assert.match(receiver, /panel\.IsLoaded && owner == client\.Host && job == purchaseRead/);
  assert.match(receiver, /new SetupConnectionWatch\(Current[^]*?"op"\] = "status", \["connectionOnly"\] = true/);
  assert.match(receiver, /"接続を確認"[^]*?check.Click \+=[^]*?await watch\.Refresh\(\)/);
  assert.match(receiver, /void ConnectionChanged\(\) => queue\.TryEnqueue\(\(\) => _ = watch\.Refresh\(\)\)/);
  assert.match(receiver, /owner\.ConnectionChanged \+= ConnectionChanged[^]*?job\.Changed \+= EnableReading[^]*?owner\.ConnectionChanged -= ConnectionChanged[^]*?job\.Changed -= EnableReading/);
  assert.doesNotMatch(receiver, /if \(busy|ReadOrders|ReadPurchaseHistory|Load\(|"purchases"|Pair\(|"renew"|"enableExtension"/);
  assert.match(receiver, /read\.IsEnabled = connected && !running && !job\.Running[^]*?full\.IsEnabled = read\.IsEnabled[^]*?resume\.IsEnabled = read\.IsEnabled/);
  assert.match(page, /read\.IsEnabled = false[^]*?fullRead\.IsEnabled = false[^]*?PurchaseReadPanel\(actions\)[^]*?PurchaseReceiver\(read, fullRead, resume, status.Flag\("running"\)\)/);
});

test("full order reads require confirmation and only track the active host's purchase job", () => {
  assert.match(panel, /full && !await ConfirmLive[^]*?library != client[^]*?await ReadPurchaseReport\(read, full\)/);
  assert.doesNotMatch(live, /"op"\] = "purchases"/);
  assert.match(page, /await ReadPurchaseHistory\(full\)/);
  assert.equal(panel.match(/owner.Send\(/g).length, 1);
  assert.match(panel, /job != "booth-purchases" \|\| state != "running"[^]*?client.Host == owner && purchaseRead == read/);
  assert.match(panel, /read.Start\([^]*?client.Host != owner \|\| purchaseRead != read[^]*?owner.Cancel\(\)/);
  assert.match(panel, /owner.Progress \+= Progress[^]*?"op"\] = "purchases"[^]*?finally[^]*?owner.Progress -= Progress[^]*?read.Finish\(report\)/);
  assert.match(read("src-tauri/src/extension_bridge.rs"), /ProgressGuard::new\(app_for_wait.clone\(\), "booth-purchases"\)/);
});

test("order results appear before the empty-state return and clear on library change", () => {
  assert.match(page, /PurchaseReadPanel\(actions\)[^]*?if \(empty\)[^]*?購入履歴の読み込みは任意/);
  assert.match(read("native/LibManor/ImportManagement.cs"), /"購入履歴を更新"[^]*?PurchaseReadPanel\(\)/);
  assert.match(read("native/LibManor/ImportPage.cs"), /orders = new\(\);\s+purchaseRead = new\(\);/);
  assert.match(panel, /read.Changed \+= Render[^]*?read.Changed -= Render/);
  const demo = page.split(".test-purchase-read")[1].split("#endif")[0];
  assert.match(page, /#if LIBMANOR_TRIAL_SMOKE\s+if \(File.Exists[^]*?\.test-purchase-read/);
  assert.doesNotMatch(demo, /Host|owner|\.Send\(|\.Cancel\(|Walk\(/);
});
