import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../" + name, import.meta.url), "utf8");
const visual = read("native/LibManor/ProjectHistoryVisuals.cs");
const trial = read("native/LibManor/ProjectHistoryTrial.cs");
const react = read("src/components/localHistory/VisualTimelineView.tsx");

test("the timeline groups filtered looks before paging, leaving album photos independent", () => {
  assert.ok(react.includes("同じ見た目をまとめる") && react.includes("collapseIdenticalLooks(filteredItems)"));
  assert.match(visual, /bool collapseLooks = true/);
  assert.match(visual, /Content = "同じ見た目をまとめる"[\s\S]*?collapseLooks = collapse.IsChecked == true;[\s\S]*?photoOffset = 0/);
  assert.match(visual, /Where\(Matches\)[\s\S]*?!album && collapseLooks \? HistoryVisualDisplay.GroupLooks\(rows\)[\s\S]*?int total = groups\?\.Length \?\? rows.Length;[\s\S]*?end < total/);
  assert.match(trial, /collapseLooks, new\(expandedLooks\)/);
  assert.match(trial, /collapseLooks = saved.CollapseLooks;\s*expandedLooks = new\(saved.ExpandedLooks\)/);
});

test("only open groups render older actions, addressed by the actual hidden photo", () => {
  assert.match(visual, /SameLookDetails\(rows, group, item => RenderCard\(item, true\)\)/);
  assert.match(visual, /if \(compact\) return WithMenu[\s\S]*?var thumb = PhotoThumb/);
  assert.match(visual, /group.HiddenFavorite \? " · ★\/保護あり"[\s\S]*?if \(!open\) return;[\s\S]*?Math.Min\(count, start \+ size\)[\s\S]*?compactCard\(rows\[group.Start \+ 1 \+ i\]\)/);
  assert.match(visual, /expandedLooks.Remove\(key\)/);
});

test("comparison presets change both sides before sending a comparison request", () => {
  const compare = read("src/components/localHistory/HistoryCompareView.tsx");
  for (const label of ["比較のクイック切替", "直前と比較", "初期状態と比較", "最新と比較"])
    assert.ok(compare.includes(label) && visual.includes(label), label);
  assert.match(visual, /ComparisonOrder\(scoped\)[\s\S]*?IsEnabled = order.Length >= 2[\s\S]*?ComparisonPair\(order,[\s\S]*?swapping = true;\s*\(left.SelectedIndex, right.SelectedIndex\) = pair;\s*swapping = false;\s*_ = CompareSelection\(\)/);
});
