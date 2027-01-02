import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../native/LibManor/" + file, import.meta.url), "utf8");
const folders = read("SetFolders.cs");
const page = read("SetDetailPage.cs");

test("Switching the edit target keeps only the current section's finish action and badge visible", () => {
  assert.match(page, /owner.Loaded .*SetEditingChanged \+= update; update\(\);[^]*?owner.Unloaded .*SetEditingChanged -= update/);
  assert.match(page, /TrackSetEditing\(actions,[^]*?bool root = editingSetId == set.Id && editingFolderId == null;[^]*?bool folder = editingSetId == set.Id && editingFolderId != null;/);
  assert.match(page, /rootBadge.Visibility = finish.Visibility = resume.Visibility = If\(root\);\s*add.Visibility = If\(!root\)/);
  assert.match(page, /folder \? "直下に商品を追加" : "商品を追加"[^]*?AutomationProperties.SetName\(add, label\)[^]*?追加先をセット直下に戻して商品を追加/);
  assert.match(folders, /TrackSetEditing\(actions,[^]*?EditingFolder\(set, folder\)[^]*?If\(editing \|\| folder.Pending > 0\)[^]*?editingBadge.Visibility = finish.Visibility = If\(editing\);\s*add.Visibility = If\(!editing\)/);
});

test("Set folders fold independently in the page and panel, keeping the parent accessible", () => {
  assert.match(read("PanelSets.cs"), /FolderSection\(current, folder, true, section\)/);
  assert.match(page, /FolderSection\(set, folder, false, rows,[\s\S]*?workspace\.ClearSelection\(\)/);
  assert.match(folders, /\(set\.Id, folder\.Id, compact\)/);
  assert.match(folders, /contents\.Visibility = If\(expanded\)/);
  assert.match(folders, /OpenSet\(parent\.Id\)[\s\S]*?details\.Children\.Add\(origin\)/);
  assert.match(page, /jumpFolder == null \|\| jumpFolder == folderId/);
  assert.match(page, /jumpingHere \|\| \(ids\.Length > 0 && expandMatches\)[\s\S]*?CollapsedSetFolders\.Remove/);
});

test("Folder removal reviews file assignments, rechecks context and sends the reviewed revision", () => {
  assert.match(folders, /folder\.FilesByProduct\.Values\.Sum[\s\S]*?派生元のセットも残ります/);
  assert.match(folders, /ContentDialogResult\.Primary \|\| !Current\(\)\) return;[\s\S]*?owner\.RemoveFolderAsync/);
  assert.match(read("LibraryClient.cs"), /IsNullOrWhiteSpace\(folder\.RemovalRevision\)[\s\S]*?folderId: folder\.Id, remove: true,\s*confirmed: true, expectedRevision: folder\.RemovalRevision/);
});

test("Recorded tools resolve their product through the host and discard stale navigation", () => {
  assert.match(read("SavedAvatars.cs"), /LiveButton\("商品を見る", \(\) => OpenProduct\(id\)\)/);
  assert.match(read("Routes.cs"), /request == productNavigation[\s\S]*?location == route[\s\S]*?Request\("productLink", id\)[\s\S]*?if \(Current\(\)\) OpenLinkedProduct\(id, link\)[\s\S]*?ManagePurchasedProduct\(id\)/);
});
