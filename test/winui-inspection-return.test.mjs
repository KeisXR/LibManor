import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const files = read("LiveFiles");
const inspect = read("FileInspection");
const chooser = files.slice(files.indexOf("private async Task FileActions("), files.indexOf("private StackPanel LiveFileLine("));

test("closing a nested inspection restores the original filtered edition, including a remote file", () => {
  assert.match(files, /InspectionButton\(path, execute, returnToFiles, edition\)/);
  assert.match(files, /InspectionButton\(shared, execute, returnToFiles, edition\)/);
  assert.match(chooser, /openSetup: Setup, returnToFiles: AfterInspection/);
  assert.match(chooser, /void AfterInspection\(Button button\)[^]*?if \(!CanResume\(\)\) return;\s*returnButton = button;\s*back = true;/);
  assert.match(chooser, /client\.Host == owner &&\s*current\?\.Invoke\(\) != false && \(explorer == null \|\| CurrentFileRow\(explorer\)\)/);
  assert.match(chooser, /dialog.Opened[^]*?returnButton = null;[^]*?!button.IsLoaded[^]*?button.Focus\(FocusState.Keyboard\);[^]*?button.StartBringIntoView/);
  assert.match(chooser, /void RestoreFocus\(\) => DispatcherQueue\.TryEnqueue\(Microsoft\.UI\.Dispatching\.DispatcherQueuePriority\.Low/);
  assert.match(chooser, /button\.Loaded -= Attached;\s*RestoreFocus\(\);[^]*?if \(button\.IsLoaded\) RestoreFocus\(\);\s*else button\.Loaded \+= Attached;/);
  assert.match(chooser, /AddFileActionList\([^]*?do\s*\{\s*back = false;\s*selected = null;[^]*?await dialog.ShowAsync\(\);[^]*?if \(selected != null\) await selected\(\);\s*\} while \(back\)/);
});

test("only Back from Unity targeting restores the exact launcher in the current file dialog", () => {
  assert.match(chooser, /PickUnity\(JsonElement file, bool association, Button source\)[^]*?back = result == ImportNavigation.Back && CanResume\(\);\s*if \(back\) returnButton = source;/);
  assert.match(files, /button.Click .*execute\(caption, \(\) => run\(button\)\)/);
  assert.equal(files.match(/pickUnity\?\.Invoke\(file, false, button\)/g)?.length, 2);
  assert.match(chooser, /if \(returnButton is not \{ \} button\) return;\s*returnButton = null;/);
});

test("inspection waits for cancellation and never submits a Unity operation when returning", () => {
  assert.match(inspect, /await InspectSavedFile\(path, returnToFiles != null, edition\);\s*returnToFiles\?\.Invoke\(button\)/);
  assert.match(inspect, /nested \? "配布ファイルに戻る" : "閉じる"/);
  assert.match(inspect, /nested \? "中止して戻る" : "中止して閉じる"/);
  assert.match(inspect, /dialog\.Closing[^]*?closed = true; Cancel\(\);[^]*?await dialog.ShowAsync\(\);\s*await pending;/);
  assert.doesNotMatch(inspect, /UnityImport\(|InspectAndDeliver\(|"launch"/);
});
