import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/ProjectHistory" + name + ".cs", import.meta.url), "utf8");
const visuals = read("Visuals");
const compare = visuals.slice(visuals.indexOf("private void VisualCompare("));
const nearby = read("NearbyPoints");
const trial = read("Trial");
const restore = read("Restore");

test("comparison restores the selected side only after matching its result and point", () => {
  assert.match(compare, /first.Text\("pointId"\) != leftItem.Text\("pointId"\).*second.Text\("pointId"\) != rightItem.Text\("pointId"\)[\s\S]*?throw new InvalidOperationException[\s\S]*?Button RestoreSide/);
  assert.match(compare, /PhotoCanRestore\(item, attached\) && PhotoCanRestore\(result, attached\)/);
  assert.match(compare, /if \(!Current\(\) \|\| !comparison.IsLoaded\) return;\s*if \(linked\) await Restore\(attached\[item.Text\("pointId"\)\], item\);\s*else await ChooseNearbyPoint\(item, attached\)/);
  assert.match(compare, /RestoreSide\("左", leftItem, first\)[\s\S]*?RestoreSide\("右", rightItem, second\)/);
});

test("album, scrub, timeline and its menu route unlinked photos to the same explicit picker", () => {
  assert.match(visuals, /if \(restorable\) actions.Children.Add\(Action\("別フォルダへ復元…"[\s\S]*?else actions.Children.Add\(Action\("前後の復元点を探す…", \(\) => ChooseNearbyPoint\(item, attached\)/);
  assert.match(trial, /if \(linked\) Work\("別フォルダへ復元…"[\s\S]*?else Work\("前後の復元点を探す…", \(\) => ChooseNearbyPoint\(item, attached\)/);
  assert.match(visuals, /picture.Content = card\(rows\[index\]\)/);
});

test("catalog neighbors win, with chronological fallback only for an absent side", () => {
  assert.match(nearby, /HistoryVisualDisplay.CanOfferNeighbor\(point, sourceId\)/);
  assert.match(nearby, /point.Text\("status"\) == "verified" \? "　検証済み" : "　未検証"/);
  assert.match(nearby, /attached.TryGetValue\(item.Text\(field\), out var point\) && Eligible\(point\)/);
  assert.match(nearby, /Hint\("nearbyBeforePointId"\)[\s\S]*?Hint\("nearbyAfterPointId"\)[\s\S]*?findBefore = before == null, findAfter = after == null/);
  assert.match(nearby, /foreach \(var point in attached.Values\)[\s\S]*?!Eligible\(point\)[\s\S]*?findBefore && time <= at && time > latestBefore[\s\S]*?findAfter && time > at && time < earliestAfter/);
});

test("candidate photos are scoped to both IDs and prefer a captured automatic photo over an attachment", () => {
  const photo = nearby.slice(nearby.indexOf("private JsonElement? NearbyPhoto"), nearby.indexOf("private static Grid NearbyRecord"));
  assert.match(photo, /if \(avatarId == "" \|\| pointId == ""\) return null;/);
  assert.match(photo, /foreach \(var photo in historyPhotos\)[\s\S]*?photo.Text\("avatarId"\) != avatarId \|\| photo.Text\("pointId"\) != pointId \|\|\s*photo.Text\("pointStatus"\) == "missing" \|\| photo.Text\("visualId"\) == "" \|\|\s*NearbyThumbnailPath\(photo\) == ""\) continue;/);
  assert.match(photo, /"auto_capture"\) return photo;[\s\S]*?"manual_photo"\) manual \?\?= photo;[\s\S]*?return manual;/);
  assert.match(nearby, /if \(photo.Flag\("uncapturedPoint"\)\) return "";[\s\S]*?"fullBodyThumbPath", "fullBodyPath", "faceCloseupThumbPath", "faceCloseupPath"/);
  assert.match(nearby, /var photo = NearbyPhoto\(item.Text\("avatarId"\), point.Text\("pointId"\)\)/);
});

test("both candidates use the guarded image viewer and keep unverified generations selectable without a photo", () => {
  assert.match(nearby, /photo is \{ \} image \? NearbyThumbnailPath\(image\) : "";[\s\S]*?HistoryVisualImage\(path,/);
  assert.match(nearby, /NearbyRecord\(item, "選択した記録"[\s\S]*?前後の復元点が見つかりませんでした/);
  assert.match(nearby, /世代 \{point.Number\("generation"\)\}[\s\S]*?HistoryTime\(point.Text\("capturedAt"\)\)[\s\S]*?HistoryReason\(point\)[\s\S]*?NearbyRecord\(photo, label, date, detail, true\)/);
  assert.doesNotMatch(nearby, /new (?:Uri|BitmapImage)\(|File\.|Directory\.|IsEnabled =|"available"/);
});

test("only an explicit selection passes the chosen generation and its photo to restore confirmation", () => {
  assert.match(nearby, /JsonElement\? selected = null;\s*JsonElement\? candidatePhoto = null;[\s\S]*?button.Click \+=[\s\S]*?if \(selected != null \|\| !Current\(\)\) return;\s*selected = point;\s*candidatePhoto = photo;\s*dialog.Hide\(\)/);
  assert.match(nearby, /if \(hasCandidates\)\s*\{\s*Offer\("直前", before\);\s*Offer\("直後", after\);\s*\}\s*await dialog.ShowAsync\(\);\s*if \(selected is \{ \} chosen && Current\(\)\) await Restore\(chosen, candidatePhoto\)/);
  assert.doesNotMatch(nearby + compare, /Job\(|Send\("(?:plan|export)"|"confirmed"/);
  assert.match(restore, /await Destination\([\s\S]*?await Send\("plan"[\s\S]*?if \(answer != ContentDialogResult.Primary \|\| !allowed\) return;[\s\S]*?await Job\("export"/);
});
