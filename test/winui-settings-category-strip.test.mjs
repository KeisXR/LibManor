import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const react = read("src/components/SettingsNav.tsx");
const edges = read("src/scrollEdges.ts");
const page = read("native/LibManor/SettingsPage.cs");
const strip = page.slice(page.indexOf("const double edgeWidth"), page.indexOf("void PageHeader("));

test("the narrow settings arrows overlay the category strip and page by the React distance", () => {
  assert.match(read("src/styles.css"), /@container \(max-width: 800px\)\s*\{\s*\.settings-nav-pane/);
  assert.match(page, /narrow = e\.NewSize\.Width <= 800;/);
  for (const [direction, name] of [[-1, "前の項目を表示"], [1, "続きの項目を表示"]]) {
    assert.ok(react.includes('aria-label="' + name + '"'));
    assert.ok(strip.includes('PageButton(' + direction + ', "' + name + '")'));
  }
  assert.match(react, /Math.max\(80, nav.clientWidth \* 0.7\)/);
  assert.match(strip, /edgeWidth = 32;[\s\S]*?Width = edgeWidth[\s\S]*?IsTabStop = false/);
  assert.match(strip, /Math.Max\(80, nav.ViewportWidth \* .7\)[\s\S]*?Math.Clamp\(nav.HorizontalOffset \+ direction \* step, 0, nav.ScrollableWidth\)[\s\S]*?nav.ChangeView\(targetOffset, null, null, !Motion.Enabled\)/);
  assert.match(strip, /new Grid \{ Children = \{ nav, previous, next \} \}/);
  assert.match(strip, /new LinearGradientBrush[\s\S]*?edge.ActualThemeChanged/);
});

test("only overflowing sides show arrows, with a one-pixel tolerance after resize, scrolling and initial layout", () => {
  assert.match(edges, /start: box.scrollLeft > 1,[\s\S]*?box.scrollWidth - 1/);
  assert.match(strip, /narrow && nav.ViewportWidth > 0 && nav.ScrollableWidth > 1/);
  assert.match(strip, /previous.Visibility = If\(overflow && nav.HorizontalOffset > 1\)/);
  assert.match(strip, /next.Visibility = If\(overflow && nav.HorizontalOffset < nav.ScrollableWidth - 1\)/);
  assert.match(strip, /nav.ViewChanged \+= .*UpdateEdges\(\)/);
  for (const event of ["nav.Loaded", "nav.SizeChanged", "buttons.SizeChanged"])
    assert.ok(strip.includes(event + " += (_, _) => Remeasure()"));
});

test("selection and keyboard focus reveal the category without pulling back a manual scroll", () => {
  assert.match(strip, /button.GotFocus \+=[\s\S]*?button.FocusState == FocusState.Keyboard\) RevealCategory\(button\)/);
  assert.match(page, /activeSettingsCategory == category\) RevealCategory\(links\[category\].Button\)/);
  assert.match(strip, /offset > 1 \? edgeWidth : 0[\s\S]*?offset < nav.ScrollableWidth - 1 \? edgeWidth : 0/);
  assert.match(strip, /if \(left >= start && left \+ button.ActualWidth <= end\) return;[\s\S]*?left - \(nav.ViewportWidth - button.ActualWidth\) \/ 2/);
  assert.doesNotMatch(strip, /nav.ViewChanged [^\n]*(RevealCategory|Remeasure)/);
});

test("Ctrl-wheel is left alone and vertical wheel at either end reaches the settings body", () => {
  const wheel = strip.slice(strip.indexOf("navHost.PointerWheelChanged"));
  assert.match(wheel, /!narrow \|\| Down\(VirtualKey.Control\) \|\| wheel.MouseWheelDelta == 0\) return/);
  assert.match(wheel, /if \(canPan\)\s*nav.ChangeView[\s\S]*?else if \(!wheel.IsHorizontalMouseWheel && scroll.ScrollableHeight > 0\)[\s\S]*?scroll.ChangeView\(null, Math.Clamp\(scroll.VerticalOffset \+ delta/);
  assert.match(wheel, /else return;\s*e.Handled = true/);
});
