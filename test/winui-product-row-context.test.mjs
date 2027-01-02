import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const input = read("Interactions");
const menus = read("Menus");
const cards = read("AvatarDetailView").split("private FrameworkElement AvatarItem(")[1];

test("asset list, grid and world action buttons share a single menu shortcut without taking over Enter or Space", () => {
  const page = read("MainPage.xaml");
  for (const list of ["Rows", "Tiles", "WorldList"])
    assert.ok(page.includes(list + ".PreviewKeyDown += ListKeys;"));
  assert.match(input, /VirtualKey.Application \|\| e.Key == VirtualKey.F10 && Down\(VirtualKey.Shift\)[^]*?!MultiKey\(\) && !Down\(VirtualKey.Menu\)/);
  const keys = input.split("private void ListKeys(")[1].split("private void SelectProduct(")[0];
  assert.match(keys, /bool context = ProductMenuKey\(e\);\s*if \(!context && Ancestor<ButtonBase>\(source\) != null\) return;/);
  const branch = keys.split("if (context)")[1].split("if (WorldCards)")[0];
  assert.match(branch, /ChildOwnsContext\(source, container\)\) return;\s*e.Handled = true;\s*ShowProductMenu\(Ancestor<ButtonBase>\(source\) \?\? container, row.Item\);\s*return;/);
  assert.doesNotMatch(branch, /SelectProduct|workspace\.Select|OpenRowFiles|UnityImport/);
  assert.equal(keys.match(/ShowProductMenu\(/g).length, 1);
  assert.doesNotMatch(read("WorldBrowser").split("private void WorldKeys(")[1], /ShowProductMenu/);
  assert.match(menus, /ProductMenu\(item,[^\n]+useSelection: true, cardActions: cardActions\)/);
});

test("the avatar card delegates whitespace and sibling actions to the existing file-scoped menu once", () => {
  assert.match(cards, /more.Flyout = ProductMenu\([^\n]+cardActions: true\);\s*preview.ContextFlyout = ProductMenu\([^\n]+fileMatch: fileMatch\);/);
  assert.match(cards, /frame.RightTapped \+= [^]*?e.Handled = true;\s*menu.ShowAt\(frame, e.GetPosition\(frame\)\)/);
  assert.match(cards, /frame.PreviewKeyDown \+= [^]*?!ProductMenuKey\(e\)[^]*?e.Handled = true;\s*menu.ShowAt\(Ancestor<ButtonBase>\(source\)/);
  assert.equal(cards.match(/ChildOwnsContext\(source, frame\) \|\|\s*preview.ContextFlyout is not MenuFlyout menu\) return;/g).length, 2);
  assert.doesNotMatch(cards, /frame\.(?:Click|ContextFlyout|KeyDown|Tapped)\b/);
});

test("a text control or its own context flyout takes priority over the product menu", () => {
  const guard = input.split("private static bool ChildOwnsContext(")[1].split("private void ListKeys(")[0];
  assert.match(guard, /child != root[^]*?VisualTreeHelper.GetParent\(child\)/);
  for (const control of ["TextBox", "PasswordBox", "RichEditBox", "ComboBox", "TextBlock", "RichTextBlock"])
    assert.ok(guard.includes(control), control);
  assert.match(guard, /IsTextSelectionEnabled: true[^]*?ContextFlyout: not null/);
  assert.match(menus, /void RowMenu\([^]*?e.Handled \|\|[^]*?ChildOwnsContext\(source, element\)\) return;\s*e.Handled = true;\s*ShowProductMenu/);
});
