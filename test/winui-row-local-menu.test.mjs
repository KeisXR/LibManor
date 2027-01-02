import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = file => readFileSync(new URL("../native/LibManor/" + file + ".cs", import.meta.url), "utf8");
const quick = read("QuickFiles");
const menu = quick.split("private bool ShowRowUnityMenu(")[1].split("private void OpenRowFiles(")[0];

test("the row offers named local files and keeps the searchable picker last", () => {
  assert.match(menu, /Count: 2 or 3/);
  assert.match(menu, /foreach \(var file in files\)[^]*SavedMenuLabel\(file\)[^]*ActionItem\(menu, caption[^]*AddSavedUnityPicker\(menu[^]*menu.ShowAt\(button\)/);
  assert.match(menu, /ReferenceEquals\(button.DataContext, row\).*CurrentFileRow\(row\)[^]*ReferenceEquals\(snapshot, workspace.State\)/);
  assert.doesNotMatch(menu, /Host.Send|FileChoices\(|UnityImport\(|File\.Exists/);
  assert.match(quick, /row.RemoteRetry[^]*ShowRowUnityMenu\(button, row\)[^]*row.LocalOnlyChoices/);
});

test("named rows revalidate before using a one-shot selection and Back leads to the picker", () => {
  assert.match(menu, /ForSavedMatches\(row.Item, UnityMenuName, files\)[^]*rowChoice: \(file, Current\)/);
  assert.match(quick, /await FileChoices\(id, default, previewEntries\)[^]*!request.Current\(\)[^]*CheckSavedPicker\(files\)[^]*RowMenuIndex\(files, sources, menu.File\)/);
  assert.match(quick, /initial >= 0 \? initial[^]*PickUnityFile\(title[^]*initial = -1;[^]*await UnityImport\(id, selected[^]*if \(showPicker\) continue;/);
});
