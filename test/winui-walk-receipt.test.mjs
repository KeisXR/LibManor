import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const view = read("native/LibManor/ImportView.cs");
const panel = read("native/LibManor/ExtensionPanel.cs");
const walk = read("native/LibManor/LiveLibrary.cs").split("private async Task<bool> Walk(")[1]
  .split("private async Task ScanLibraryFolder")[0];

test("both BOOTH views retain the last completion, cancellation or partial walk plus the checked counts", () => {
  assert.match(walk, /result.Flag\("cancelled"\) \|\| notice != ""[^]*?中止しました。/);
  assert.match(walk, /"op"\] = "library"[^]*?linkedFiles[^]*?checkedCounts = .*Number\("pages"\).*Number\("products"\)/);
  assert.match(walk, /!incremental \|\| \(full && result.Flag\("stoppedEarly"\)\)[^]*?incomplete = true;[^]*?次回もすべて取り込んでください。[^]*?!full && !incomplete[^]*?新しい商品はありませんでした/);
  assert.match(walk, /var receipt = .*\{done\} \{summary\}　\{checkedCounts\}[^]*?receipt \+= .*notice;[^]*?RecordWalk\(receipt, incomplete\);[^]*?await ReloadLive\(\);/);
  assert.match(panel, /booth.Children.Add\(BrowseControls.Text\(view.LastWalk, 13\)\)/);
  assert.match(panel, /card.Children.Add\(BrowseControls.Text\(view.LastWalk, 13\)\)/);
});

test("an incomplete import leaves step one visible even when some products arrived or a previous full import exists", () => {
  assert.match(view, /LastWalk = receipt;\s*WalkIncomplete = incomplete;\s*WalkRevision\+\+;[^]*?if \(First\) Step = incomplete \? 1 : 2;/);
  assert.match(view, /var version = .*view.WalkRevision;\s*if \(context.Version == version\) return;/);
  assert.match(panel, /libraryComplete = status.Flag\("canIncremental"\) && !view.WalkIncomplete;[^]*?n == 1 \? libraryComplete : registered > 0/);
  assert.match(panel, /view.WalkIncomplete \? "前回の取得は未完了" : libraryComplete \? .* 件 完了/);
});

test("a failed reply never replays a walk or preserves exception details, raw bridge notices or a previous success", () => {
  const truncated = read("extension/walker.js").match(/const TRUNCATED_NOTICE = "([^"]+)"/)[1];
  assert.ok(walk.includes('const string truncated = "' + truncated + '";'));
  assert.match(walk, /notice != "" && notice != truncated\) notice = "一部のページを読み込めませんでした/);
  assert.match(walk, /catch\s*\{[^]*?RecordWalk\("読み込み結果を確認できませんでした。[^"]+未送信分[^"]+", true\);\s*throw;/);
  assert.match(walk, /Request\("status"\)[^]*?catch[^]*?RecordWalk\(.*checkedCounts.*次回の取得方法を確認できませんでした。[^"]+", true\);\s*throw;/);
  assert.equal(walk.match(/Host.Send\(/g).length, 1);
  assert.doesNotMatch(walk, /GetRawText|\.Message|\.StackTrace|Text\("error"\)|\.WriteAll/);
});
