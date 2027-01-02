import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = name => readFileSync(new URL("../" + name, import.meta.url), "utf8");
const react = read("src/components/ProductExclusions.tsx").split('role="menu"')[1];
const menu = read("native/LibManor/ProductMenu.cs");
const card = menu.split("if (cardActions && single)")[1].split("if (!single)")[0];
const tools = menu.split("private void AddProductTools(")[1].split("private void AddClassificationShortcuts(")[0];
const shortcuts = menu.split("private void AddClassificationShortcuts(")[1].split("private void OpenProductLog(")[0];

function ordered(source, ...commands) {
  let cursor = 0;
  for (const command of commands) {
    const pos = source.indexOf(command, cursor);
    assert.ok(pos >= 0, command);
    cursor = pos + command.length;
  }
}

test("the row ellipsis keeps React's direct classification actions beside the set chooser", () => {
  ordered(react, "別のセットに追加", "分類を編集", "分類記録を見る", "移動", "アバター本体として登録", "自動分類に戻す");
  ordered(card, "別のセットに追加", 'ActionItem(menu, "分類を編集", EditClassification)', "if (live)",
    'ActionItem(menu, "分類記録を見る", () => OpenProductLog(item))',
    'AddProductGenres(menu, item, world, "移動")', "AddClassificationShortcuts(item, world",
    "ActionItem(menu, text, action)", "new MenuFlyoutSeparator()");
  assert.doesNotMatch(card, /ProductCommand\(|AddProductTools\(|Classify\(selected\)/);
  assert.match(menu, /if \(live\)\s*LiveWork\("分類を編集", \(\) => EditProductClassification\(item\)[^]*?else\s*await Classify\(selected\)/);
});

test("quick destinations never duplicate the chooser or create an empty submenu", () => {
  const sets = read("native/LibManor/ProductSetMenu.cs");
  assert.match(menu, /AddProductSetActions\(menu, item, selected, chooserVisible: cardActions && single\)/);
  assert.match(sets, /chooserVisible \? "セットに直接追加・解除"/);
  assert.match(sets, /if \(!chooserVisible\)[^]*?group.Items.Add\(choose\);\s*\}\s*if \(group.Items.Count > 0\) menu.Items.Add\(group\)/);
});

test("right-click keeps its original submenus without duplicating the card commands", () => {
  assert.match(menu, /if \(!cardActions\) ActionItem\(menu, "分類を編集…", EditClassification\)/);
  assert.match(menu, /if \(live && !cardActions\) AddProductGenres\(menu, item, world\)/);
  assert.match(menu, /AddProductGenres\(MenuFlyout menu, Asset item, bool world, string label = "ジャンルを変更"\)[^]*?Text = label/);
  assert.match(menu, /if \(!single\) return;[^]*?AddProductTools\(menu, item, world, entries, cardActions\)/);
  assert.match(tools, /if \(!cardActions\)\s*\{\s*AddClassificationShortcuts\(item, world,[^]*?ProductCommand\(tools, "分類記録を見る", \(\) => OpenProductLog\(item\)\);[^]*?\}\s*if \(entries\.Length == 0\)/);
  assert.match(shortcuts, /if \(!world\)\s*add\("アバター本体として登録"[^]*?RegisterOwnedBody\(item\.Id, item\.Title\)/);
  assert.match(shortcuts, /if \(item\.Manual\)\s*add\("自動分類に戻す", \(\) => MoveFromMenu\(item, null, null\)\)/);
});
