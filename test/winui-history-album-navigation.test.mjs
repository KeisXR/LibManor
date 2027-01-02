import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const visuals = read("native/LibManor/ProjectHistoryVisuals.cs");
const scrub = visuals.slice(visuals.indexOf("private void AlbumScrub("), visuals.indexOf("private void VisualCompare("));
const strip = read("native/LibManor/ProjectHistoryAlbumStrip.cs");
const react = read("src/components/localHistory/HistoryAlbumView.tsx");

test("album scrub keeps a single position across the slider, arrow keys and explicit steps", () => {
  assert.match(visuals, /rows\.Length == 0[\s\S]*?return;[\s\S]*?album && scrubbing[\s\S]*?AlbumScrub\(content, rows, Card\)/);
  assert.match(scrub, /FindIndex\(rows, i => i.Text\("visualId"\) == scrubId\)[\s\S]*?Show\(start\)/);
  for (const label of ["前の時点へ", "次の時点へ"]) assert.ok(react.includes(label) && scrub.includes(label));
  assert.match(scrub, /range.Value = current - 1[\s\S]*?range.Value = current \+ 1/);
  assert.match(scrub, /index = Math.Clamp\(index, 0, rows.Length - 1\);\s*if \(current == index\) return;\s*current = index;\s*range.Value = index;/);
  assert.match(scrub, /previous.IsEnabled = index > 0;\s*next.IsEnabled = index < rows.Length - 1;/);
  assert.match(scrub, /range.ValueChanged[\s\S]*?Show\(\(int\)Math.Round\(args.NewValue\)\)/);
  assert.match(scrub, /scrubId = rows\[index\].Text\("visualId"\)[\s\S]*?picture.Content = card\(rows\[index\]\);\s*highlight\(index\)/);
  assert.match(scrub, /scrub.PreviewKeyDown[\s\S]*?e.Handled \|\| rows.Length < 2 \|\| MultiKey\(\) \|\| Down\(Windows.System.VirtualKey.Menu\)/);
  for (const [key, step] of [["Left", "current - 1"], ["Right", "current + 1"], ["Home", "0"], ["End", "rows.Length - 1"]]) {
    assert.ok(react.includes('event.key === "' + (["Left", "Right"].includes(key) ? "Arrow" : "") + key + '"'));
    assert.ok(scrub.includes("VirtualKey." + key + " => " + step));
  }
});

test("the filmstrip scrolls without jumping and materializes only visible dates plus neighbors", () => {
  assert.ok(react.includes("フィルムストリップ一覧") && strip.includes("フィルムストリップ一覧"));
  assert.match(strip, /Width = pitch \* rows.Length/);
  assert.match(strip, /Math.Floor\(scroll.HorizontalOffset \/ pitch\) - 1[\s\S]*?Math.Ceiling\(\(scroll.HorizontalOffset \+ scroll.ViewportWidth\) \/ pitch\) \+ 1/);
  assert.match(strip, /strip.Children.Remove\(visible\[index\]\);\s*visible.Remove\(index\);[\s\S]*?for \(int i = first; i < end; \+\+i\)[\s\S]*?if \(visible.ContainsKey\(i\)\) continue;/);
  assert.match(strip, /button.Click \+= \(_, _\) => jump\(index\)/);
  assert.equal(strip.match(/\bjump\(/g)?.length, 1);
  assert.match(strip, /scroll.ViewChanged \+= \(_, _\) => Render\(\)/);
  assert.match(strip, /scroll.ChangeView\(Math.Clamp\([\s\S]*?0, scroll.ScrollableWidth\),\s*null, null, true\)/);
  assert.doesNotMatch(strip, /CurrentScroll\(|StartBringIntoView|\.ShowAsync\(|\.Send\(|\.Select\(.*AlbumThumbnail/);
});

test("thumbnails use cache-validated images and describe missing, favorite and protected points", () => {
  assert.match(strip, /!manual && angle == 1[\s\S]*?faceCloseupThumbPath[\s\S]*?fullBodyThumbPath[\s\S]*?HistoryVisualImage\(empty \? "" : path, 58, label\)/);
  for (const flag of ["uncapturedPoint", "starred", "protected", "manual_photo"]) assert.ok(strip.includes(flag));
  assert.match(strip, /Highlight\(button, active\)[\s\S]*?SetItemStatus\(button, active \? "選択中"/);
  assert.match(strip, /SetName\(button, label \+ "　この時点へ"\)/);
  assert.doesNotMatch(strip, /\bFile\.|new Uri\(|BitmapImage|OpenFullPhoto|Restore\(|StarPhoto\(/);
});
