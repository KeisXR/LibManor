import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const tabs = read("native/LibManor/PanelTabs.cs");
const input = tabs.slice(tabs.indexOf("private void TabInput"), tabs.indexOf("private readonly Dictionary<Panel"));
const strip = read("src/tabStrip.ts");

test("panel drags mark a gap at tab midpoints before removing the source", () => {
  const threshold = strip.match(/TAB_DRAG_THRESHOLD_PX = (\d+)/)[1];
  assert.ok(input.includes("dx * dx + dy * dy < " + threshold + " * " + threshold));
  assert.match(strip, /pointerX < rect\.left \+ rect\.width \/ 2/);
  assert.match(input, /GetCurrentPoint\(Tabs\)[\s\S]*?TransformToVisual\(Tabs\).*frame\.ActualWidth \/ 2\) return i;[\s\S]*?return tabs\.Count;/);
  assert.match(read("src/rightPanel.ts"), /if \(target > from\) target -= 1;/);
  assert.ok(input.includes("MoveTab(tab, gap > tabs.IndexOf(tab) ? gap - 1 : gap)"));
  assert.match(input, /Mark\(Gap\(e\)\)/);
  assert.match(input, /gap == tabs\.Count \? HorizontalAlignment\.Right : HorizontalAlignment\.Left/);
  assert.match(tabs, /var marker = new Border[\s\S]*?Width = 2,[\s\S]*?IsHitTestVisible = false/);
  assert.doesNotMatch(input, /RenderTransform/);
});

test("fixed tabs do not reorder outside the window or on a cancelled gesture", () => {
  assert.match(strip, /if \(input\.insideWindow\) return "reorder";[\s\S]*?return "cancel";/);
  assert.match(input, /p\.X >= 0 && p\.X <= Root\.ActualWidth && p\.Y >= 0 && p\.Y <= Root\.ActualHeight[\s\S]*?source\.Button != button\) return -1;/);
  assert.match(input, /PointerReleasedEvent[\s\S]*?pointer != e\.Pointer\.PointerId[\s\S]*?int gap = moved \? Gap\(e\) : -1;\s+End\(\);[\s\S]*?if \(gap >= 0\) MoveTab/);
  assert.match(input, /void End\(\)\s*\{\s*pointer = null;\s*Mark\(-1\);\s*button\.Opacity = 1;/);
  assert.match(input, /PointerCanceledEvent[\s\S]*?if \(pointer == e\.Pointer\.PointerId\) End\(\)/);
  assert.match(input, /PointerCaptureLostEvent[\s\S]*?captured == press && pointer != null\) End\(\)/);
  assert.match(input, /VirtualKey\.Escape[\s\S]*?e\.Handled = moved;\s*End\(\);\s*button\.ReleasePointerCaptures\(\)/);
  assert.match(input, /if \(completed == press\) moved = false/);
  assert.match(input, /if \(!moved\) SelectPanelTab\(tab\)/);
});

test("reselecting the active tab keeps file filters and preview scroll while explicit requests still redraw", () => {
  const select = tabs.slice(tabs.indexOf("private void SelectPanelTab"), tabs.indexOf("private static void ActionItem"));
  // An empty tab strip still has Preview as its default enum value.
  assert.match(select, /if \(!details \|\| panel != tab \|\| !tabs\.Contains\(tab\)\) OpenPanel\(tab\);\s*else if \(tabsChanged\) RenderTabs\(\);/);
  assert.doesNotMatch(select, /DrawPanel|ChangeView|ClearLargePreview/);
  assert.match(tabs, /TabName\(tab\).*表示中[^]*?bool adding = tab == Panel.Files && !tabs.Contains\(tab\);\s*SelectPanelTab\(tab\);\s*if \(adding\) enterFiles = panelRevision;/);
  assert.match(input, /tabs\.RemoveAll[\s\S]*?SelectPanelTab\(tab, tabsChanged: true\);\s*FocusTab\(tab\);\s*SavePreferences\(\)/);
  assert.match(input, /VirtualKey\.Home or VirtualKey\.End[\s\S]*?SelectPanelTab\(next\);\s*FocusTab\(next\)/);
  assert.match(input, /% tabs\.Count;\s*SelectPanelTab\(tabs\[index\]\);\s*FocusTab\(tabs\[index\]\)/);
  assert.doesNotMatch(input, /OpenPanel\(|DrawPanel\(/);
  assert.match(tabs, /private void OpenPanel\(Panel tab, bool draw = true\)[\s\S]*?if \(draw\) DrawPanel\(\);/);
  assert.match(read("native/LibManor/PanelFiles.cs"), /FileSession\.Navigate\(new\(place\)\);\s*OpenPanel\(Panel\.Files\);/);
});
