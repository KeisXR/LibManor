import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const page = read("native/LibManor/SearchPage.cs");
const keys = page.slice(page.indexOf("private void SearchKeys("));

test("Shift+F10 and the menu key open the same destination menu as right-click on the focused result", () => {
  assert.match(read("src/components/ContextMenu.tsx"), /event\.key === "ContextMenu" \|\| \(event\.key === "F10" && event\.shiftKey\)/);
  assert.match(read("native/LibManor/SearchDestinations.cs"), /row\.ContextFlyout = menu/);
  assert.match(page, /list\.PreviewKeyDown[^]*?if \(Current\(\)\) SearchKeys\(list, view\.Products, e\)/);
  assert.match(keys, /e\.Handled \|\| MultiKey\(\) \|\| Down\(VirtualKey\.Menu\)[^]*?Ancestor<ListViewItem>\(source\)/);
  assert.match(keys, /e\.Key == VirtualKey\.Application \|\| Down\(VirtualKey\.Shift\) && e\.Key == VirtualKey\.F10/);
  assert.match(keys, /container\.Content is SearchHit hit[^]*?if \(!context \|\| SearchDestinationMenu\(container, hit\) is not \{ \} menu\) return;\s*e\.Handled = true;\s*menu\.ShowAt\(container\)/);
  assert.doesNotMatch(keys, /hit\.Open|ProjectActions\(|projectOpen|revealPath|UnityImport\(/);
});

test("a recycled destination cannot expose a different result's commands", () => {
  assert.match(page, /body\.Tag = hit;[^]*?body\.Children\.Clear\(\);\s*if \(hit != null\) body\.Children\.Add\(hit\.Draw\(\)\)/);
  const lookup = page.slice(page.indexOf("private static MenuFlyout? SearchDestinationMenu("), page.indexOf("private void SearchKeys("));
  assert.match(lookup, /ReferenceEquals\(body\.Tag, hit\)\)\s*return body\.Children\.FirstOrDefault\(\)\?\.ContextFlyout as MenuFlyout/);
  assert.match(lookup, /SearchDestinationMenu\(VisualTreeHelper\.GetChild\(root, i\), hit\)[^]*?return null/);
  assert.doesNotMatch(lookup, /hit\.Draw\(|new MenuFlyout|\.Key ==/);
});

test("file buttons keep ordinary keys and native menus, otherwise expose the matched product menu", () => {
  assert.match(keys, /var button = Ancestor<ButtonBase>\(source\)[^]*?if \(context \? ChildOwnsContext\(source, container\) : button != null\) return/);
  assert.match(keys, /container\.Content is not AssetRow row\) return;\s*if \(context\)\s*ShowProductMenu\(container, row\.Item\);\s*else if \(e\.Key == VirtualKey\.Enter/);
  assert.match(read("native/LibManor/Menus.cs"), /route\.Kind == Screen\.Search[^]*?fileMatch: \(anchor\.DataContext as AssetRow\)\?\.SearchMatch/);
});
