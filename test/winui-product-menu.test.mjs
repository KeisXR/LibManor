import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const native = file => read("native/LibManor/" + file + ".cs");
const menu = native("ProductMenu");
const react = read("src/components/ProductContextMenu.tsx");

test("the product menu tracks the React command order and keeps row actions separate from batches", () => {
  for (const text of ["プレビューで見る", "分類を編集…", "ジャンルを変更", "ワールドへ移動", "アセットへ移動",
    "対応アバターを見る", "整理・その他", "分類記録を見る", "自動分類に戻す", "アバター本体として登録",
    "BOOTH で開く", "BOOTH URL をコピー", "商品名をコピー", "商品ID をコピー", "管理対象から除外"]) {
    assert.ok(react.includes(text), text);
    assert.ok(menu.includes(text.replace("ワールドへ移動","ワールド").replace("アセットへ移動","アセット")), text);
  }
  const order = ["プレビューで見る", "分類を編集…", "AddProductFileActions", "AddProductSetActions",
    "if (!single) return", "AddProductGenres", "AddCompatibleAvatars", "AddProductTools", "AddProductLinks", "管理対象から除外"];
  const opening = menu.slice(0, menu.indexOf("return menu;"));
  let cursor = 0;
  for (const command of order) {
    const position = opening.indexOf(command, cursor);
    assert.notEqual(position, -1, command);
    cursor = position + command.length;
  }
  assert.match(menu, /useSelection && workspace.IsSelected\(item.Id\)/);
  assert.match(menu, /menu\.Opening[\s\S]*?menu\.Items\.Clear\(\)/);
  for (const file of ["Menus", "AvatarDetailView", "Inspector"]) assert.match(native(file), /\bProductMenu\(/,file);
  assert.match(native("Menus"), /route.Kind == Screen.Search\s*\? ProductMenu\(item, \(\) => ShowPanelProduct\(item\), showLocation: true,\s*fileMatch: \(anchor.DataContext as AssetRow\)\?\.SearchMatch, cardActions: cardActions\)/);
  assert.match(native("AvatarDetailView"), /ShowAvatarProduct\(item, fileMatch\)[\s\S]*?ProductMenu\(item, Preview, showLocation: true/);
  assert.match(menu, /if \(showLocation && single\)\s*ActionItem\(menu, world \? "ワールド一覧で見る" : "アセット一覧で見る", \(\) => OpenProduct\(item.Id\)\)/);
  assert.match(menu, /if \(BoothProductUrl\(item\) is \{ \} url\)/);
  assert.match(menu, /OpenProductLog\(Asset item\) => OpenClassificationLog\(item.Id\)/);
  assert.match(native("ClassificationLogPage"), /classificationView = ClassificationView.Product\(id\)[^]*?Where\(e => view.Includes\(e.Text\("boothId"\)\)\)/);
  assert.match(native("ClassificationView"), /Product\(string id\) => new\(\) \{ Query = id, Exact = true \}[^]*?Includes\(string id\) => !Exact \|\| Query == id/);
});

test("multi-selection scopes preview and Unity editions to the clicked row, then groups batch actions", () => {
  assert.match(menu, /if \(!single\)\s*menu.Items.Add\(new MenuFlyoutItem \{ Text = \$"この商品のみ　\{InspectionDisplay.Label\(item.Title\)\}", IsEnabled = false/);
  const files = menu.slice(menu.indexOf("var match = useSelection"), menu.indexOf("{selected.Length} 件の分類")).split("new MenuFlyoutSeparator")[0];
  assert.match(files, /workspace.MatchFor\(item\)[\s\S]*?ReferenceEquals\(match\?\.Asset, item\)[\s\S]*?AddMatchingEntries\(menu, item, entries, context: true\)[\s\S]*?AddProductFileActions\(menu, item\)/);
  assert.doesNotMatch(files, /\bsingle\b|\bselected\b/);
  assert.match(menu, /AddProductFileActions\(menu, item\);\s*menu.Items.Add\(new MenuFlyoutSeparator\(\)\);\s*if \(!single\)[\s\S]*?\{selected.Length\} 件の分類を編集…[\s\S]*?Classify\(selected\)[\s\S]*?AddProductSetActions\(menu, item, selected, chooserVisible: cardActions && single\);\s*if \(!single\) return/);
});

test("while selecting several products, avatar and BOOTH shortcuts still use only the clicked row", () => {
  assert.match(react, /label: "対応アバターを見る"[^]*?label: "BOOTH で開く"[^]*?openBoothLink\(item.url\)[^]*?copyWithFeedback\(item.url,[^]*?copyWithFeedback\(item.title,[^]*?copyWithFeedback\(item.boothId,/);
  const multi = menu.split("else AddProductFileActions(menu, item);")[1].split("if (!single) return;")[0];
  assert.match(multi, /if \(!single\)\s*\{\s*[^]*?AddCompatibleAvatars\(menu, item\);\s*AddProductLinks\(menu, item\);\s*menu.Items.Add\(new MenuFlyoutSeparator\(\)\);\s*ActionItem\(menu, \$"\{selected.Length\} 件の分類を編集…", async \(\) => await Classify\(selected\)\);\s*\}\s*AddProductSetActions\(menu, item, selected, chooserVisible: cardActions && single\);/);
  const links = menu.split("private void AddProductLinks(")[1].split("private void AddProductUpdateAction(")[0];
  assert.match(links, /if \(BoothProductUrl\(item\) is \{ \} url\)\s*\{\s*ActionItem\(menu, "BOOTH で開く", \(\) => OpenBoothProduct\(item\)\);\s*ActionItem\(menu, "BOOTH URL をコピー", \(\) => CopyLibraryText\("BOOTH URL ", url\)\);\s*\}/);
  assert.match(links, /CopyLibraryText\("商品名", item.Title\)[^]*?CopyLibraryText\("商品ID ", item.Id\)[^]*?if \(item.Shop.Length > 0\)[^]*?CopyLibraryText\("ショップ名", item.Shop\)/);
  const avatars = menu.split("private void AddCompatibleAvatars(")[1].split("private void AddProductTools(")[0];
  assert.match(avatars, /item.Coverage\?\.Linked \?\? item.Avatars[^]*?keys.Contains\(workspace.State.KeyFor\(a\)\)[^]*?OpenAvatar\(avatar\)/);
  assert.doesNotMatch(links + avatars, /workspace\.Select|\bselected\b|SelectProduct\(|ShowPanelProduct\(/);
  assert.doesNotMatch(multi + links + avatars, /AddProductGenres|AddProductTools|AddProductUpdateAction|ExcludeFromMenu|EditProductClassification/);
});

test("moving or unpinning a single item uses the exact host revision, and exclusions have an inverse", () => {
  assert.match(menu, /MoveFromMenu\(item, toWorld \? "world" : "asset", genre\)/);
  assert.match(menu, /MoveFromMenu\(item, null, null\)/);
  assert.match(menu, /\["canUndo"\] = true[\s\S]*?result.Text\("revision"\)[\s\S]*?"classifyUndo", \["id"\] = item.Id, \["revision"\] = revision/);
  assert.match(menu, /"exclude"[\s\S]*?ExcludeFromMenu\(item, false\)/);
  assert.match(read("native/host/src/session.rs"), /"classifyUndo"/);
  assert.match(native("Menus"), /kind\.SelectedIndex == origin \? null[\s\S]*?ClassifyAsync\(ids, choice, targetKind\)/);
  assert.match(native("LibraryClient"), /string\? TargetKind = null/);
});
