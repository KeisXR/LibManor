import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const react = read("src/components/UnityOpenDialog.tsx");
const launch = read("native/LibManor/UnityImportProjects.cs");
const picker = read("native/LibManor/UnityTargetPicker.cs");

test("launch success replaces the idle heading only after a reply and keeps the set refresh action", () => {
  const titles = react.match(/state\.alreadyOpen \? "([^"]+)" : "([^"]+)"/);
  assert.ok(titles);
  const open = launch.slice(launch.indexOf("open.Click +="));
  assert.match(open, /var result = await Request\("projectOpen", project.Id\);\s*if \(!panel.IsLoaded\) return;[^]*?bool alreadyOpen = result.Flag\("alreadyOpen"\);/);
  assert.ok(open.includes('string waiting = alreadyOpen ? "' + titles[1] + '" : "' + titles[2] + '";'));
  assert.match(open, /if \(refresh != null\) heading.Text = waiting;\s*else\s*\{\s*dialog.Title = waiting;\s*heading.Visibility = Visibility.Collapsed;/);
  assert.match(open, /nextAction = refresh\?\.Content as string \?\? dialog.PrimaryButtonText;[^]*?準備ができたら「\{nextAction\}」/);
  assert.doesNotMatch(open, /InspectAndDeliver|dialog\.Hide\(|\.Confirm\(/);
});

test("choosing a project removes the outdated setup warning and reselection restores launch choices", () => {
  const retry = read("native/LibManor/UnityImport.cs");
  assert.match(retry, /var editorHint = Paragraph\(hint\);[^]*?void ChooseProject\(UnityProject project\)\s*\{\s*editorHint.Visibility = Visibility.Collapsed;\s*launch.Choose\(project\);/);
  assert.match(launch, /var originalTitle = dialog.Title;[^]*?again.Click \+=[^]*?var available = await Candidates\(\);[^]*?dialog.Title = originalTitle;\s*heading.Visibility = Visibility.Visible;\s*reselect\(\);/);
  assert.match(picker, /string files = entries.Length > 1 \? .*件のファイル" : "ファイル";[^]*?\{files\}を渡すプロジェクトを選んでください。/);
  const hint = "ここから候補のプロジェクトを開けます。選んだファイルはそのまま引き継ぎます。";
  assert.ok(react.includes(hint));
  assert.ok(picker.slice(picker.indexOf("if (projects != null)")).includes(hint));
});
