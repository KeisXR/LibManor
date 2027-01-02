import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = name => readFileSync(new URL(`../native/LibManor/${name}.cs`, import.meta.url), "utf8");

test("multiple selection sends only the clicked local edition, without replacing the selection", () => {
  const inspector = source("Inspector");
  const row = inspector.slice(inspector.indexOf("private FrameworkElement SelectedFileLine"), inspector.indexOf("private void DrawFiles"));
  assert.match(row, /row\.File is not[\s\S]*?FileActionFolder[\s\S]*?return line/);
  assert.match(row, /row\.Direct\(UnityMenuName\)[\s\S]*?RunFileShortcut\(item, row.Name, true, source: FileMenuSource.Local, directMatch: file\)/);
  assert.match(row, /else RunFileShortcut\(item, row.Name, false\)/);
  assert.doesNotMatch(row, /workspace\.Select|UnityImport\(|Request\(|Host\.Send/);
  assert.match(inspector, /SelectedFile\.From\(item, PanelFileMatch\(item\)\)[\s\S]*?selection.Where\(row => row.Matches\(query\)\)[\s\S]*?SelectedFileLine\(row, first, unityButtons.Add\)/);
  assert.match(source("QuickFiles"), /scope\?\.CheckDirectMatch\(files\)[\s\S]*?var sources = ProjectTransfer.Sources\(files\)/);
});

test("keyboard navigation only registers directly openable files from the current multi-product batch", () => {
  const inspector = source("Inspector");
  const row = inspector.split("private FrameworkElement SelectedFileLine(")[1].split("private void DrawFiles")[0];
  assert.match(row, /FileActionFolder[^]*?return line;\s*}\s*bool direct = row.Direct\(UnityMenuName\)/);
  assert.match(row, /if \(direct\)\s*\{\s*button.Style = \(Style\)Resources\["FileShortcutStyle"\];\s*registerUnity\(button\);\s*\}/);
  assert.equal(row.match(/registerUnity\(/g).length, 1);
  assert.match(inspector, /moreFiles = null;\s*unityButtons.Clear\(\);\s*result.Children.Clear\(\);[^]*?if \(multiple\)[^]*?FileActionFilter.InScope\(row, status, UnityMenuName\)[^]*?moreFiles = AppendBatch\(result, matches, row =>[^]*?SelectedFileLine\(row, first, unityButtons.Add\);\s*\}, initialCount, Shown\)/);
});

test("an unfiltered selection includes each product's folders without merging them with like-named packages", () => {
  const selection = source("ExplorerFiles").split("internal sealed record SelectedFile(")[1].split("internal sealed class ExplorerShortcut")[0];
  assert.match(selection, /match != null && !ReferenceEquals\(match.Asset, item\)\) return \[\];[^]*?var scope = ExplorerEntry.From\(match\);[^]*?var rows = FromScope\(item, scope\);/);
  assert.match(selection, /if \(scope.Length != 0 \|\| match is \{ Variation: true \}\) return rows;\s*return rows.Concat\(item.FolderNames.Select\(name => new SelectedFile\(item, null, name, false\)\)\)/);
  assert.match(selection, /foreach \(var folder in scope.Where\(e => e.Folder\)\)\s*yield return new\(item, null, folder.Name, false\)/);
  assert.match(selection, /!Shared && File is \{ Status: "保存済み" \} && supported\(Name\)/);
  assert.match(source("Inspector"), /if \(row.File is not \{ \} file\)[^]*?FileActionFolder\(item, row.Name,[^]*?return line;[^]*?row.Direct\(UnityMenuName\)/);
});

test("an explicit edition is rechecked before opening, even when a sibling is saved", () => {
  assert.match(source("Inspector"), /if \(file.IsEdition\) OpenEdition\(item, file, direct\)/);
  const quick = source("QuickFiles");
  assert.match(quick, /OpenVerifiedEdition\(item, edition, unity, null\)/);
  const verify = quick.slice(quick.indexOf("private async Task OpenVerifiedEdition(")).split("\n    private ")[0];
  assert.match(verify, /FileChoices\(item.Id, default\)[\s\S]*await OpenResolvedEdition\(item, edition, available, unity, origin, offered, localMenu\)/);
  const action = quick.slice(quick.indexOf("private async Task OpenResolvedEdition(")).split("\n    private ")[0];
  assert.match(action, /ExplorerEntry.ResolveEdition\(available, edition\)[\s\S]*edition.Status == "保存済み"[\s\S]*ProjectTransfer.Sources\([\s\S]*UnitySourceChoice.VerifiedBytes\(file\) == edition.Bytes/);
  assert.match(action, /UnityImport\(item.Id, file.Text\("path"\), file.Text\("stamp"\)[\s\S]*FileEdition.From\(item.Title, file\)/);
  assert.match(action, /FileActions\(item.Id, item.Title, \[file\]/);
  assert.doesNotMatch(verify + action, /RunFileShortcut|PickUnityFile|MatchingFiles/);
});

test("edition rows on cards use the chosen file for reveal, browsing and Unity", () => {
  const world = source("WorldFiles");
  assert.match(world, /!repeated.Contains\(file.Name\) && file.Editions\(\)/);
  assert.match(world, /else if \(file is \{ IsEdition: true \} edition\)[\s\S]*if \(saved\)[\s\S]*OpenEditionPlace\(item, edition, true\)[\s\S]*OpenEditionPlace\(item, edition, false\)[\s\S]*OpenEdition\(item, edition, true\)[\s\S]*else Add\("配布ファイルを確認", \(\) => OpenEdition\(item, edition, false\)/);
});

test("reselecting a launch destination refreshes candidates and does not open or transfer by itself", () => {
  const projects = source("UnityImportProjects");
  const change = projects.slice(projects.indexOf("again.Click +="), projects.indexOf("AppendBatch(rows, projects, Draw)"));
  assert.match(change, /await Candidates\(\)[\s\S]*?if \(!panel.IsLoaded\) return;[\s\S]*?reselect\(\)/);
  assert.doesNotMatch(change, /projectOpen|InspectAndDeliver|\.Hide\(|\.Choose\(/);
  assert.match(projects, /choose\?\.Invoke\(project\)[\s\S]*?await Candidates\(\)[\s\S]*?Request\("projectOpen", project.Id\)/);
  assert.match(source("UnityImport"), /reselect: set == null && launch.Project == null \? ReselectProject : null/);
});
