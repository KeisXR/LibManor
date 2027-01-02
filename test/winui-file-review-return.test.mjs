import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const live = read("LiveFiles");
const routes = read("Routes");

test("file setup owns a one-shot Back entry even within the same import view", () => {
  assert.match(routes, /next == route && configure == null && fileReview == null/);
  assert.match(routes, /FileReview = fileReview[\s\S]*?history.Push\(previous\)[\s\S]*?importView\?\.Go\(next.Key\)/);
  assert.match(routes, /from == history && entry.FileReview is \{ \} review\)\s*QueueDownloadReturn\(\(\) => ResumeFileReview\(review\)\)/);
  assert.match(live, /if \(journalRow != null\)[\s\S]*?Navigate\(next, fileReview: review\)/);
  assert.match(live, /Link\("インポートを開く", \(\) => Open\(new\(Screen.Import\)\)\)/);
  assert.match(read("ExplorerCommands"), /← 配布ファイルに戻る/);
});

test("returning fetches current rows and preserves the view without replaying the action", () => {
  const resume = live.slice(live.indexOf("private void ResumeFileReview("), live.indexOf("private async Task FileActions("));
  assert.match(resume, /owner == client.Host && navigation == productNavigation && state == workspace.State/);
  assert.match(resume, /project.Resolve\(route.Key, state.Projects, item\)/);
  assert.match(resume, /Request\("status"\);\s*if \(!Current\(\)\) return;\s*var available = await FileChoices[\s\S]*?if \(!Current\(\)\) return;\s*var files = review.Resolve/);
  assert.doesNotMatch(resume, /DownloadSelectedFile|UnityImport\(|OpenRemoteFile|LookupFiles\(|\.Send\(/);
  const list = read("FileActionList");
  assert.match(list, /Text = state.Query[\s\S]*?var filter = state.Scope/);
  assert.match(list, /position \+ 1\);[\s\S]*?StartBringIntoView/);
});
