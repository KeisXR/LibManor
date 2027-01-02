import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const files = read("LiveFiles");
const pick = files.split("private async Task PickRegisteredFile(")[1].split("private async Task ReviewExistingFiles")[0];

test("both receipt actions use verified paths from registration, copy and move, including a successful second pass", () => {
  assert.match(files, /var report = await owner.Send\(request\)[^]*?selection.RegisteredCandidates\(receipt.Registered, receipt.Mode == LocalImportMode.Register,[^]*?receipt.Errors.Length, UnityMenuName, previous\?\.Candidates \?\? \[\], report.Rows\("placements"\), destination/);
  assert.match(files, /result.CanPick[^]*?new\(result.PickLabel, \(\) => LiveWork[^]*?PickRegisteredFile\(result.Candidates\)/);
  assert.match(read("ExistingFileReview"), /receipt.CanPick[^]*?Operation\(receipt.PickLabel, \(\) => PickRegisteredFile\(receipt.Candidates\)\)/);
});

test("choose before fetching a product, resolve the selected snapshot, require review and keep the filter on Back", () => {
  assert.match(pick, /var filter = new UnityFileFilter\(\)[^]*?while \(Current\(\)[^]*?PickUnityFile[^]*?index < 0 \|\| !Current\(\)[^]*?candidates\[index\][^]*?Request\("files", option.BoothId\)[^]*?option.RegisteredSource\(files\)[^]*?FilePanelSource.Resolve[^]*?await UnityImport[^]*?canChooseSource: multiple,[^]*?allowDirect: false[^]*?result != ImportNavigation.Back/);
  assert.equal(pick.match(/Request\("files"/g)?.length, 1);
  assert.match(pick, /catch \(EmptyUnitySourceException error\) when \(multiple\)/);
  assert.doesNotMatch(pick, /catch \((InvalidOperationException|Exception)|registerFiles|moveFiles/);
  assert.match(read("UnityImport"), /if \(packages.Length == 0\)\s*throw new EmptyUnitySourceException\(\)/);
});

test("an empty or stale file explains itself only on the corresponding row, even after filtering", () => {
  assert.match(pick, /issues\[index\] = issue;[^]*?issues.Remove\(index\)[^]*?issues\[index\] = error.Message/);
  assert.match(read("UnitySourcePicker"), /AppendBatch\(options, visible, choice =>[^]*?registrationIssues.TryGetValue\(choice.Index, out var issue\)[^]*?caption.Children.Add\(warning\)[^]*?details.Add\(issue\)/);
});
