import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const management = read("native/LibManor/ImportManagement.cs");
const guide = read("native/LibManor/ExtensionPanel.cs").split("private void ImportFirst(")[1].split("private void ImportBooth(")[0];

test("first import offers the same local file review as repeat import before leaving step two", () => {
  assert.match(read("src/pages/ImportPage.tsx"), /すでに PC にあるファイルを登録する[\s\S]*?<UnlinkedFiles \/>[\s\S]*?今はスキップして更新メニューへ/);
  assert.match(guide, /MatchLibraryFiles\(liveFolder\)[\s\S]*?files\.Children\.Add\(ImportButtons\(ImportFileReviewActions\(status\)\.ToArray\(\)\)\);[\s\S]*?今はスキップして更新メニューへ/);
  assert.match(management, /var options = ImportFileReviewActions\(status\);[\s\S]*?card\.Children\.Add\(ImportButtons\(options\.ToArray\(\)\)\)/);
});

test("unlinked files use the local count and only staging needs an extension receiver", () => {
  const review = management.split("private List<Button> ImportFileReviewActions(")[1].split("private void ImportLocalFiles(")[0];
  assert.match(review, /stats\.Number\("unlinkedFiles"\)[\s\S]*?未照合のファイル　\{count:N0\} 件", UnlinkedFiles\)/);
  assert.match(review, /unlinked\.IsEnabled = stats\.ValueKind == JsonValueKind\.Undefined \|\| count > 0;/);
  assert.match(review, /new List<Button> \{ unlinked \};\s*if \(status\.Flag\("listening"\)\)\s*actions\.Add\(Operation\("整理待ちのダウンロード", StagedDownloads\)\);\s*return actions;/);
});
