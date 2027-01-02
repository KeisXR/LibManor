import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const menu = read("native/LibManor/ProductMenu.cs");
const action = menu.slice(menu.indexOf("private void AddProductUpdateAction("), menu.indexOf("private static void ProductCommand("));
const checks = read("native/LibManor/AssetChecks.cs");
const react = read("src/components/ProductExclusions.tsx");

test("a single live product offers the React update target actions before exclusion", () => {
  assert.match(menu, /if \(!single\) return;[\s\S]*?if \(live\)\s*\{\s*menu.Items.Add\(new MenuFlyoutSeparator\(\)\);\s*AddProductUpdateAction\(menu, item\);\s*ActionItem\(menu, "管理対象から除外"/);
  for (const label of ["確認対象に追加する", "確認対象から外す", "全商品の更新確認設定を開く"])
    assert.ok(react.includes(label) && action.includes(label), label);
  assert.match(action, /assetOwner != host \|\| assetStatus.ValueKind != JsonValueKind.Object[\s\S]*?"確認対象を設定", Settings\);\s*return;/);
  assert.match(action, /assetStatus.Flag\("allProducts"\)[\s\S]*?"全商品の更新確認設定を開く", Settings\);\s*return;/);
  assert.match(action, /if \(Current\(\)\) OpenAssetSettings\(\)/);
  assert.match(action, /row.Text\("boothId"\) == item.Id && row.Flag\("enabled"\)/);
  assert.match(action, /before = Watched\(assetStatus\);\s*string label = before \? "確認対象から外す" : "確認対象に追加する"/);
});

test("only an explicit click rechecks the same host and product before updating the local target", () => {
  const click = action.indexOf("() => LiveWork(label");
  assert.ok(click >= 0 && action.indexOf('Request("updateStatus")') > click);
  assert.match(action, /host == client.Host && ReferenceEquals\(state, workspace.State\)/);
  assert.match(action, /if \(!Current\(\)\) return;\s*var latest = await Request\("updateStatus"\);\s*if \(!Current\(\)\) return;/);
  assert.match(action, /checkingAssets \|\| latest.Flag\("running"\)\)\s*throw/);
  assert.match(action, /latest.Flag\("allProducts"\) \|\| Watched\(latest\) != before[\s\S]*?return;\s*\}\s*await ChangeUpdateTargets\(new JsonObject \{ \["boothId"\] = item.Id, \["enabled"\] = !before \}\)/);
  assert.match(action, /enabled: !checkingAssets/);
  assert.match(checks, /Task ChangeUpdateTargets\([\s\S]*?"updateTargets"[\s\S]*?if \(owner == client.Host\) AcceptAssetStatus\(next, announce:false\)/);
  assert.doesNotMatch(action, /StartAssetCheck|ExtensionEnabled|Host\.Send|\["(?:automatic|allProducts|acknowledge)"\]/);
});
