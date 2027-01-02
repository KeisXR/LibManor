import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const history = read("native/LibManor/ProjectSyncHistory.cs");
const react = read("src/components/projectSync/ProjectSyncHistory.tsx");
const resolve = read("src/projectSyncResolve.ts");

test("Sync history uses the 2.x marks, pages one authorized list and drops a moved head", () => {
  const pageSize = resolve.match(/const HISTORY_PAGE = (\d+)/)[1];
  assert.ok(history.includes("const int PageSize = " + pageSize));
  for (const label of ["いまの状態", "未送信", "に戻した", "自動でまとめた", "競合の解決", "名前の重複をまとめた"]) {
    assert.ok(resolve.includes(label) && history.includes(label));
  }
  for (const label of ["履歴を読み直す", "もっと読む", "この時点といまを比べる"]) {
    assert.ok(react.includes(label) && history.includes(label));
  }
  assert.match(history, /target\.Read\("history"[\s\S]*?history\.Text\("head"\) != head[\s\S]*?FirstPage\(Moved\)/);
  assert.match(history, /DistinctBy\(e => e\.Text\("id"\)\)/);
  assert.match(history, /!entry\.Flag\("current"\) && entry\.Text\("id"\) != head/);
  assert.match(history, /files\.Take\(5\)/);
  assert.match(history, /history\.Number\("next_skip"\)[\s\S]*?previous\.Push\(skip\)[\s\S]*?previous\.TryPop/);
});

test("Selecting then clearing must stay in selection mode, never turn into a whole-project restore", () => {
  assert.match(history, /draft\.Typed = typed\.Text;\s*draft\.Editing = true/);
  assert.match(history, /draft\.Picks\.Remove\(path\);\s*draft\.Editing = true/);
  assert.match(history, /whole && draft\.Editing[\s\S]*?IsPrimaryButtonEnabled = paths\.Length > 0 && problem == null/);
  assert.match(history, /choice == Choice\.Select[\s\S]*?selection\.Length == 0 \|\| selection\.Any\(path => PathProblem\(path\) != null\)\) continue;[\s\S]*?paths = selection/);
  assert.match(history, /choice == Choice\.Whole\) draft = new Draft\(\)/);
  assert.match(history, /"restoreView"[\s\S]*?\["target"\] = commitId, \["paths"\] = ProjectTransfer\.Values\(paths\)/);
  assert.match(history, /view\.Flag\("whole"\) != \(paths\.Length == 0\)/);
  assert.match(history, /part\.Trim\(\) is "" or "\." or "\.\."/);
  assert.match(history, /"selected"\)\.Length == 0/);
  assert.ok(history.includes("選んだものだけで確かめる"));
  assert.ok(history.includes(".meta とフォルダーの中身"));
});

test("Restore requires a valid, current preview and a separate explicit confirmation bound to its one-use review", () => {
  const compare = history.slice(history.indexOf("private async Task<string?> Compare("));
  assert.match(compare, /view\.Text\("head"\) != historyHead\) return Moved/);
  assert.match(compare, /Object\(view, "target"\)\.Text\("id"\) != commitId/);
  for (const field of ["head", "blocking", "changes", "review"]) {
    assert.ok(history.slice(history.indexOf("private static string? Block("), history.indexOf("private async Task<Choice> Preview(")).includes('"' + field + '"'));
  }
  assert.match(history, /dialog\.DefaultButton = ContentDialogButton\.Close/);
  assert.match(compare, /Block\(view, target\.RestoreBlock\)[\s\S]*?if \(!await Confirm\(view\)\) continue;[\s\S]*?!page\.IsLoaded[\s\S]*?await target\.Apply\("restoreApply", view\.Text\("review"\)\)/);
  assert.equal((history.match(/target\.Apply\(/g) || []).length, 1);
  assert.doesNotMatch(compare.slice(0, compare.indexOf("await target.Apply(")), /target\.Read\("history"|"expectedHead"|"confirmed"/);
  assert.match(compare, /await target\.Apply\([\s\S]*?await Result\(result, view\)[\s\S]*?await target\.Read\("history"[\s\S]*?current\.Text\("head"\) != historyHead[\s\S]*?view = default;\s*continue;/);
  assert.match(compare, /dialog\.ShowAsync\(\) == ContentDialogResult\.Primary && outcome == "refused"/);
});

test("The result keeps non-synced warnings, engine details, changed counts and the previous commit", () => {
  assert.match(history, /report\.Text\("phase"\) == "synced" && outcome is "restored" or "nothing"/);
  assert.match(history, /clean \? InfoBarSeverity\.Success : InfoBarSeverity\.Warning/);
  assert.match(history, /foreach \(var message in ResolutionMessages\(report\)\)/);
  assert.match(read("native/LibManor/ProjectSyncResolution.cs"), /ResolutionLines\(report, "messages"\)[\s\S]*?!line\.StartsWith\("unity:"/);
  assert.match(history, /Counts\(viewed\) != Counts\(plan\)/);
  assert.match(history, /result\.Text\("before"\)[\s\S]*?Short\(before\)/);
});
