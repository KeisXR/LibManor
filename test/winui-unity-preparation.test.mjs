import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const page = name => read("native/LibManor/" + name + ".cs");
const flow = page("UnityImport");
const progress = page("UnityPreparationDialog");

test("Back while preparing returns to file or set selections and requires a fresh inspection", () => {
  const react = read("src/components/UnityOpenDialog.tsx");
  assert.match(react, /state\.step === "working"[\s\S]*?state.phase !== "launch"[\s\S]*?onBackToChoose/);
  assert.match(flow, /if \(prepared\.Stopped\)[\s\S]*?if \(prepared.Back\) return ImportNavigation.ReselectFiles;[\s\S]*?return ImportNavigation.End;[\s\S]*?review = prepared.Value/);
  assert.match(flow, /previous: chosen[\s\S]*?filterState: filter[\s\S]*?if \(result == ImportNavigation.ReselectFiles\)[\s\S]*?if \(canChooseEntry\) continue;\s*if \(canChooseSource\) return ImportNavigation.Back/);
  assert.match(flow, /session.StillCurrent\(\)[\s\S]*?if \(check.Back\) continue;\s*if \(check.Stopped\) return;[\s\S]*?selection.Request\(\)/);
  for (const view of ["UnityTargetPicker", "UnityImportProjects"]) {
    assert.match(page(view), /await AwaitUnityPreparation\([\s\S]*?if \(check.Stopped\) return \(false, null, check.Back, false\);/);
  }
});

test("only a pending inspection receives a scoped stop signal and a late review is discarded", () => {
  assert.match(progress, /reviewId == null \? null : \(\) => owner.CancelInspection\(reviewId, review: true\)/);
  assert.match(progress, /"cancelReview", \["requestId"\] = reviewId/);
  assert.match(progress, /Task.Delay\(400\)[\s\S]*?if \(!IsLoaded \|\| client.Host != owner\) operation.Stop\(false\)/);
  assert.match(progress, /operation.Stop\(args.Result == ContentDialogResult.Secondary\)[\s\S]*?finished = true;\s*dialog.Hide\(\);\s*await shown;/);
  assert.match(page("LiveLibrary"), /job == "unity-prepare"[\s\S]*?unityPreparationProgress\?\.Invoke\(current, total\)/);
  assert.doesNotMatch(progress, /"launch"|\.Cancel\(\)|"projectOpen"/);
  assert.doesNotMatch(flow.slice(flow.indexOf("async Task<JsonElement> SendRemaining")), /AwaitUnityPreparation|CancelInspection/);
});
