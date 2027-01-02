import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const pins = read("native/LibManor/Pins.cs");
const drag = pins.slice(pins.indexOf("private void StartProductDrag("), pins.indexOf("private void FinishProductDrag("));

test("a press inside a row action, including its icon or checkbox, cannot drag the selection", () => {
  const react = read("src/pages/AvatarDetailPage.tsx");
  assert.match(react, /onDragStart=[^]*?target\?\.closest\("button, a, input, textarea, select, summary, label"\)[^]*?event\.preventDefault\(\);/);
  const templates = read("native/LibManor/MainPage.xaml");
  assert.equal(templates.match(/CanDrag="True" DragStarting="StartProductDrag"/g)?.length, 3);
  assert.match(templates, /<CheckBox [^>]*Click="CheckItem"/);
  assert.match(templates, /<Button [^>]*Click="OpenRowFiles"/);
  assert.match(read("native/LibManor/ExplorerPosition.cs"),
    /Root.AddHandler\(UIElement.PointerPressedEvent, new PointerEventHandler\(RememberProductPress\), true\)/);
  const press = pins.slice(pins.indexOf("private void RememberProductPress("), pins.indexOf("private void StartProductDrag("));
  assert.match(press, /blockedProductDrag = null;[^]*?e.OriginalSource[^]*?Ancestor<ButtonBase>\(source\)/);
  assert.match(press, /VisualTreeHelper.GetParent\(parent\)[^]*?CanDrag: true, DataContext: AssetRow[^]*?blockedProductDrag = new\(row\)/);
  assert.doesNotMatch(press, /\.Handled =|\.Cancel =|\.Focus\(|\.Select\(/);
  assert.match(drag, /press.TryGetTarget\(out var blocked\) && blocked == sender\)\s*\{\s*e.Cancel = true;\s*return;/);
  assert.ok(drag.indexOf("e.Cancel = true") < drag.indexOf("StartSetDrag("));
});

test("dragging the content still sends the selected products, or just the search result", () => {
  assert.match(drag, /SearchMatch: not null[^]*?StartSetDrag\(e, hit.Item, \[hit.Item\], false\);\s*return;/);
  assert.match(drag, /StartSetDrag\(e, row.Item, workspace.IsSelected\(row.Item.Id\) \? workspace.Selected : \[row.Item\], true\)/);
});

test("avatar items drag from their main artwork and title, outside the strip of action buttons", () => {
  const avatar = read("native/LibManor/AvatarDetailView.cs");
  assert.match(avatar, /var preview = InspectorRow\(LibraryPages.Line\(AssetRow.Artwork\(item,[^]*?actions.Children.Add\(BoothButton\(item\)\)[^]*?LibraryPages.Band\(preview, actions,[^]*?BindProductDrag\(preview, item\);/);
  assert.doesNotMatch(avatar, /BindProductDrag\((?:row|actions), item\)/);
});
