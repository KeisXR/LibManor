import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const native = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const focus = native("RecordSearch");
const page = native("LivePurchases");
const updates = native("AssetUpdateLog");

test("record search focuses once on navigation, never again on refresh or history restoration", () => {
  const routes = native("Routes");
  assert.match(routes, /pendingRecordTarget = next.Kind is Screen.Purchases or Screen.Log \? next.Key : null;/);
  assert.match(focus, /var target = pendingRecordTarget;\s*pendingRecordTarget = null;\s*return target;/);
  assert.match(focus, /control.Loaded -= Ready;[^]*if \(!control.IsLoaded\) return;\s*control.Focus\(FocusState.Keyboard\);\s*control.StartBringIntoView/);
  assert.doesNotMatch(focus, /ReadOrders|SavePrices|Toggled|Click|ChangeUpdateTargets|\.Send\(/);
});

test("order shortcuts focus the existing controls without revealing prices or bypassing receiver state", () => {
  assert.match(page, /var target = TakeRecordTarget\(\);[^]*var shortcut = target;\s*target = null;/);
  assert.match(page, /read.IsEnabled = false;\s*if \(shortcut == "read"\)\s*\{[^{}]*read.AllowFocusWhenDisabled = true;\s*FocusRecordTarget\(read\);\s*\}/);
  assert.match(page, /if \(shortcut == "prices"\) FocusRecordTarget\(prices\);/);
  assert.match(page, /if \(shortcut == "labels"\) FocusRecordTarget\(manage\);/);
  assert.match(page, /if \(empty\)\s*\{\s*if \(shortcut is "prices" or "labels"\)\s*content.Children.Add\(RecordHeading/);
  assert.doesNotMatch(page, /read.IsEnabled = true/);
});

test("log shortcuts stop at the unresolved-names button and update headings, even with no records", () => {
  assert.match(native("LiveLogs"), /Operation\("未収録の名前", UnresolvedNames\);\s*var target = TakeRecordTarget\(\);\s*if \(target == "unresolved"\) FocusRecordTarget\(unresolved\);/);
  assert.match(native("SettingsPage"), /"classification-history"[^;]+Navigate\(new\(Screen.Log, "classification-search"\)\)/);
  assert.match(native("ClassificationLogPage"), /var search = new TextBox[^]*LogActions\(search\)/);
  assert.match(native("LiveLogs"), /if \(target == "classification-search" && search != null\) FocusRecordTarget\(search\);/);
  assert.match(updates, /Key: "updates" or "asset-pending" or "asset-history"/);
  assert.match(native("AssetChecks"), /if \(ViewingAssetUpdates\) Refresh\(\);/);
  assert.match(updates, /var caption = \$"未確認の更新[^\n]*\s*if \(pending.Length == 0\)\s*\{\s*body.Children.Add\(RecordHeading\(caption, target == "asset-pending"\)\)/);
  assert.match(updates, /Header = caption, Content = cards[^]*if \(target == "asset-pending"\) FocusRecordTarget\(section\)/);
  assert.match(updates, /RecordHeading\(\$"検出履歴[^\n]*target == "asset-history"\)\);\s*target = null;[^]*if \(history.Length == 0\)/);
});
