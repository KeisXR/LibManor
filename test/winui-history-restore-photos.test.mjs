import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../" + name, import.meta.url), "utf8");
const cs = name => read("native/LibManor/ProjectHistory" + name + ".cs");
const restore = cs("Restore");
const header = cs("RestoreVisuals");
const react = read("src/components/localHistory/RestoreVisualHeader.tsx");

test("the destination picker and plan show the selected and latest photos with the same angle controls", () => {
  for (const label of ["見た目の確認", "選んだ頃の見た目", "直近の撮影画像", "確認アングル", "全身", "顔アップ"]) {
    assert.ok(react.includes(label) && header.includes(label), label);
  }
  assert.match(header, /Side\("選んだ頃の見た目", pair.Target, 0\);\s*Side\("直近の撮影画像", pair.Latest, 1\)/);
  assert.match(header, /if \(hasBody && hasFace\)[\s\S]*?face = index == 1; Draw\(\)/);
  assert.match(header, /HistoryVisualDisplay.RestoreImage\(photo, face\)[\s\S]*?HistoryVisualImage\(path,/);
  assert.match(header, /HistoryVisualDisplay.RestoreNote\(pair\)/);
  assert.doesNotMatch(header, /new (?:Uri|BitmapImage)\(|File\.|Directory\.|Send\(|Job\(/);
  assert.match(restore, /body.Children.Add\(RestoreHeader\(photos, point\)\)[\s\S]*?details.Children.Add\(RestoreHeader\(photos, point, missing\)\)/);
  assert.match(header, /missing.HasValue && photo.Text\("pointId"\) == point.Text\("pointId"\)[\s\S]*?missing == 0 \? "欠損なし" : "欠損あり"/);
});

test("restoring a generation only uses photos from this read and keeps plan and export tied to the point", () => {
  assert.match(cs("Trial"), /private async Task Read\(bool verify = false\)[\s\S]*?historyPhotos = \[\];/);
  assert.match(cs("Visuals"), /if \(!Current\(\)\) return;[\s\S]*?VisualViews\(area, records, points, photos, ticket\)[\s\S]*?historyPhotos = items;/);
  assert.match(restore, /RestorePhotos\(historyPhotos, point.Text\("pointId"\), photoAvatar, selectedPhoto\)/);
  assert.match(restore, /await Destination\(point, initial, error, photos\)[\s\S]*?await Send\("plan"[\s\S]*?plan.Text\("pointId"\) != point.Text\("pointId"\)[\s\S]*?answer != ContentDialogResult.Primary \|\| !allowed[\s\S]*?await Job\("export"/);
  assert.doesNotMatch(restore, /\["(?:visualId|avatarId|filePath)"\] =/);
});
