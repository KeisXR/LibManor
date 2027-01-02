import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../native/LibManor/" + path, import.meta.url), "utf8");
const live = read("LiveLibrary.cs");
const view = read("ClassificationProgressView.cs");

test("manual and automatic classification share independent progress even after a walk completes", () => {
  assert.match(live, /host\.ClassificationChanged \+=[\s\S]*?client.Host == host\) ShowClassification\(\)/);
  assert.doesNotMatch(live, /続けて未分類の商品を分類しています/);
  assert.match(read("MainPage.xaml"), /x:Name="ClassificationBand"[\s\S]*?ClassificationProgress[\s\S]*?Click="StopClassification"/);
  assert.match(view, /"running" when run.Current >= run.Total => .*分類結果を整理しています/);
  assert.match(view, /StopClassification\(shown.Id\)/);
  assert.doesNotMatch(view, /Host\.Cancel\(/);
});

test("final resolution cannot be stopped and manual cancellation keeps only the detailed notice", () => {
  assert.match(read("DesktopHost.cs"), /CanStop => Running && !Stopping && Current < Total/);
  assert.match(view, /IsIndeterminate = run.Total <= 0 \|\| run.Current >= run.Total/);
  assert.match(view, /run.Stopping && run.Total > 0 && run.Current >= run.Total =>\s*"中止を受け付けました。処理済みの分類結果/);
  assert.match(live, /result.Flag\("cancelled"\) && Host.Classification is \{ State: "cancelled" \} stopped[\s\S]*?dismissedClassification = stopped;\s*ShowClassification\(\);[\s\S]*?LiveMessage\(ClassificationDisplay.Summary\(result\)/);
});

test("all manual classification buttons follow the active run and detach with the view", () => {
  for (const page of ["ImportView.cs", "ImportManagement.cs"]) {
    assert.match(read(page), /ClassificationButton\(/);
    assert.doesNotMatch(read(page), /ClassifyLive\(/);
  }
  assert.match(view, /button\.Loaded[\s\S]*?ClassificationRunning \+= Update;[\s\S]*?button\.Unloaded [^\n]*ClassificationRunning -= Update/);
  assert.match(live, /if \(Host.Classification is \{ Running: true \}\) return;\s*var result = await Host.Send\(.*"reclassify"/);
});
