import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const files = readFileSync(new URL("../native/LibManor/QuickFiles.cs", import.meta.url), "utf8");
const open = files.slice(files.indexOf("private async Task OpenProductFiles("), files.indexOf("private static string SourceName("));

test("a single recorded set file uses the final scoped edition before skipping selection", () => {
  assert.match(open, /setFiles\?\.CheckListing\(workspace.State, id, files\)[\s\S]*?setFiles\?\.CheckListing\(workspace.State, id, current\)[\s\S]*?files = current;[\s\S]*?UnitySourceChoice.From\(files, sources,/);
  assert.match(open, /showPicker = sources.Length > 1 \|\| multipleNames \|\| choices\[0\].SharedName/);
  assert.match(open, /recorded == null[\s\S]*?IsOnlySharedFile\(files, single\) == true\) showPicker = false/);
  assert.match(open, /bool changedSetFile = !showPicker && name == null && setFiles\?\.Names is \[_\] &&\s*scope\?\.ChangedSetFile\(sources\[0\]\) != false;/);
  assert.match(open, /if \(changedSetFile \|\| [^\n]+\)\s*\{\s*await FileActions\(id, title, \[sources\[0\]\], probed: config,[\s\S]*?return;\s*\}[\s\S]*?await PickUnityFile[\s\S]*?await OpenRemoteFile[\s\S]*?await UnityImport/);
});
