import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = name => readFileSync(new URL(`../native/LibManor/${name}.cs`, import.meta.url), "utf8");
const preview = source("ProductPreview").split("private Action PreviewFilesAction")[1].split("private static bool LocalPicture")[0];
const inspector = source("Inspector").split("private void DrawFiles(")[1].split("private static string FormatSize")[0];

test("a multi-hit preview uses the current unique archive at click time, never a default ZIP", () => {
  const multi = preview.slice(preview.indexOf("scope.Length != 1"), preview.indexOf("void OpenArchive("));
  assert.match(multi, /return \(\) =>\s*\{\s*if \(PreviewTarget\(item\) is \{ Preferred: \{ \} edition \} filter && FilePlace.IsArchive\(edition.Name\)\)\s*OpenArchive\(filter\);\s*else list\(\);/);
  const open = preview.split("void OpenArchive(")[1].split("if (scope is [var entry])")[0];
  assert.match(open, /revision == panelRevision && PreviewTarget\(item\) == filtered/);
  assert.match(open, /await FileChoices\(item.Id, config\);\s*if \(!Current\(\)\) return;[\s\S]*?filtered.Archive\(listing\)[\s\S]*?BrowseSavedArchive\(item.Id, match\)[\s\S]*?ShowPanelProduct\(item, Panel.Files, target: filtered\);\s*return;/);
  assert.doesNotMatch(open, /FirstOrDefault|GetDirectoryName|UnityImport/);
});

test("the selected edition must still be the only filtered file in the latest scoped response", () => {
  const check = preview.split("bool StillUnique(")[1].split("void OpenArchive(")[0];
  assert.match(check, /ExplorerEntry.ForStatus\(listing.EnumerateArray\(\).ToArray\(\), item.FolderNames, scope\)/);
  assert.match(check, /FileActionFilter.Matches\(file, query, filter.Scope, item.Title\)[\s\S]*?Take\(2\)[\s\S]*?\[var only\] && only.Equals\(match\)/);
  assert.match(preview, /filtered.Archive\(listing\) is \{ \} match && !match.Flag\("ambiguous"\) && StillUnique\(listing, filtered, match\)/);
});

test("both file refresh actions keep the current filter and position, then probe the host again", () => {
  assert.equal(inspector.match(/LiveButton\("再読み込み", RefreshFiles\)/g)?.length, 2);
  assert.match(inspector, /void RefreshFiles\(\)\s*\{\s*if \(!Visible\(\)\) return;\s*RestorePanelFiles\(CapturePanelFiles\(\)\);\s*DrawPanel\(\);/);
  assert.match(inspector, /filter.Text = resume.Query;[\s\S]*?resume\?\.Scope[\s\S]*?await FileChoices\(single!.Id, config\)/);
});
