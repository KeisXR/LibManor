import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const dialog = read("native/LibManor/UnitySetDialog.cs");
const imports = read("native/LibManor/UnityImport.cs");
const flow = imports.slice(imports.indexOf("private async Task UnitySetImport("),
  imports.indexOf("private async Task<ImportNavigation> InspectAndDeliver("));

test("a set candidate can only request its own live product, never one from the sample or a stale plan", () => {
  const react = read("src/components/AssetSetImportViews.tsx");
  assert.match(react, /item.status === "missing" \|\| item.files.length === 0[\s\S]*?onOpenProduct\(item.boothId\)[\s\S]*?商品を見る/);
  assert.match(dialog, /Action<string>\? requestProduct = null/);
  assert.match(dialog, /openProduct: requestProduct == null \? null : ViewProduct/);
  assert.match(read("native/tests/TransferSamples.cs"), /UnitySetPicker\(set, session, offerProjects: launchSample != null\);/);
  const view = dialog.slice(dialog.indexOf("void ViewProduct("), dialog.indexOf("candidates.Child = SetPackageList"));
  assert.match(view, /closed \|\| loading \|\| !ReferenceEquals\(ready, session.Ready\)/);
  assert.match(view, /!ready.Selection.Groups.Any\(group => group.Product == id\)\) return/);
  assert.match(view, /dialog.IsPrimaryButtonEnabled = false;\s*requestProduct\?\.Invoke\(id\);\s*dialog.Hide\(\);/);
  assert.doesNotMatch(view, /OpenProduct\(|InspectAndDeliver\(|Host.Send|Download/);
});

test("viewing a product exits the set dialog before navigation and never inspects other checked entries", () => {
  assert.match(read("src/components/UnityOpenDialog.tsx"), /onOpenNeedProduct=\{\(boothId\) => \{\s*close\(\);\s*void openProductByBoothId/);
  const pickers = flow.match(/UnitySetPicker\([^;]+;/g);
  assert.ok(pickers?.length);
  for (const picker of pickers) assert.ok(picker.includes("requestProduct: RequestProduct"));
  assert.match(flow, /await ShowSetPickerWithEditor\(dialog, session\);\s*if \(!IsLoaded \|\| client.Host != owner\) return;[\s\S]*?if \(requestedProduct is \{ \} product\)/);
  assert.match(flow, /if \(requestedProduct is \{ \} product\)\s*\{\s*OpenProduct\(product\);\s*return;\s*\}\s*if \(choice != ContentDialogResult.Primary/);
  assert.ok(flow.indexOf("session.StillCurrent()") > flow.indexOf("OpenProduct(product)"));
  assert.ok(flow.indexOf("await InspectAndDeliver(") > flow.indexOf("session.StillCurrent()"));
  assert.match(read("native/LibManor/LivePurchases.cs"), /void ManagePurchasedProduct\(string id\)[\s\S]*?"import-exclusions"[\s\S]*?Query = id/);
});
