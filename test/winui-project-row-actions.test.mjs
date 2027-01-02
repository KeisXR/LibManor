import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const actions = read("native/LibManor/LiveProjects.cs");
const row = actions.split("if (searchMenu != null) return launch;")[1].split("launch.ContextFlyout = menu;")[0];

test("unavailable project rows and cards keep the menu as a keyboard target without opening details", () => {
  const react = read("src/pages/ProjectsPage.tsx");
  assert.match(react, /const canInspect = project\.state === "ok"/);
  assert.equal(react.match(/onClick=\{canInspect \? onInspect : undefined\}/g)?.length, 2);
  const entry = read("native/LibManor/ProjectEntry.cs");
  const page = read("native/LibManor/ProjectPages.cs");
  const content = read("native/LibManor/ProjectRowContent.cs");
  assert.match(entry, /CanInspect\(UnityProject project, bool offline\) =>\s*project\.State == "ok" \|\| \(offline && project\.State == ""\)/);
  assert.match(entry, /canInspect = CanInspect\(project, offline: launch == null\)[^]*?canInspect \? Command\(project\.Name, \(\) => navigate\(Section\.Avatars\)\)\s*: new Button \{ IsTabStop = false, IsHitTestVisible = false \}/);
  assert.match(entry, /if \(!canInspect\)[^]*?frame\.Background = Ink\(0\);[^]*?SetAccessibilityView\(opener, AccessibilityView.Raw\)/);
  assert.match(entry, /if \(canInspect\) First\("詳細を開く（中身を見る）"/);
  assert.match(entry, /if \(launch != null\) Item\("管理", [^\n]*navigate\(Section.Manage\)[^]*?frame.ContextFlyout = menu;[^]*?keyboardTarget = canInspect \? opener : more;\s*if \(!canInspect\) more.ContextFlyout = menu;/);
  assert.match(page, /Entry\(project, avatars, view\.Cards,[^]*?out button\);[^]*?targets\.Add\(\(project\.Id, entry, button\)\);[^]*?targets\[destination\]\.Button\.Focus\(FocusState\.Keyboard\)/);
  assert.match(content, /if \(CanInspect\(project, offline: true\)\) actions\.Children\.Add\(Command\("詳細"/);
  assert.match(content, /if \(project\.State == "ok" && project\.BridgeNeedsRepair\)/);
});

test("a refreshed unavailable project falls back to management even from a saved inspection tab", () => {
  const entry = read("native/LibManor/ProjectEntry.cs");
  assert.match(entry, /CanInspect\(project, offline: tools == null\);[^]*?if \(canInspect && project.Kind != "world"\)\s*sections.Add\(\(Section.Avatars,[^]*?if \(canInspect && \(tools != null \|\| inspection != null\)\) sections.Add\(\(Section.Contents,[^]*?if \(inspection == null\) sections.Add\(\(Section.Manage, "管理"\)\);/);
  assert.match(entry, /project.State == "ok"\) sections.Add\(\(Section.History,[^]*?Math.Max\(0, sections.FindIndex[^]*?view.Tab = sections\[selected\].Tab;/);
  assert.match(actions, /management.Children.Add\(Operation\("読み直す", DetectProjects\)\)/);
});

test("project cards and rows expose the React picture, folder and visibility actions in the first menu", () => {
  const react = read("src/pages/ProjectsPage.tsx");
  const labels = ["サムネイルを設定…", "サムネイルを外す", "フォルダを表示", "一覧から隠す", "一覧から消す"];
  const direct = Array.from(row.matchAll(/ActionItem\(menu, "([^"]+)"/g), match => match[1]);
  assert.deepEqual(direct.filter(label => labels.includes(label)), labels);
  for (const label of labels) {
    assert.ok(react.includes(label), label);
    assert.ok(!row.includes('ProductCommand(tools, "' + label + '"'), label);
  }
  assert.ok(direct.includes("導入済みアセットを調べ直す"));
  assert.match(row, /if \(project.Thumbnail != null\)\s+ActionItem\(menu, "サムネイルを外す".*ChangePicture\(project.Id, project, true\)/);
  assert.match(row, /if \(project.Source is "manual" or "linked"\)\s+ActionItem\(menu, "一覧から消す".*Remove\)/);
  assert.match(actions, /Task Remove\(\) => RemoveProjectRegistration\(project, Detected\)/);
});

test("hidden manual and linked registrations can be removed without first putting them back into Unity targets", () => {
  const react = read("src/pages/ProjectsPage.tsx");
  assert.match(react, /project\.source === "alcom"\s*\? \{\s*label: project\.hidden \? "一覧に戻す" : "一覧から隠す"[^]*?: \{\s*label: "一覧から消す"[^]*?onSelect: onRemove/);
  const hidden = read("native/LibManor/ProjectRowContent.cs").split("FrameworkElement HiddenEntry(")[1].split(" FillEntry")[0];
  assert.match(hidden, /Add\("一覧に戻す", info.Restore\);\s*if \(info.Remove is \{ \} remove\) Add\("一覧から消す", remove\);\s*var more = ProjectMenuButton\(project, menu\)/);
  const binding = actions.split("void RemoveHidden()")[1].split("return new Grid { Tag = hidden }")[0];
  assert.match(binding, /RemoveProjectRegistration\(display,\s*\(\) => owner == client && projectSource == owner && hiddenProjects.Contains\(entry\)\)/);
  assert.match(binding, /display.Source is "manual" or "linked" \? RemoveHidden : null/);
  assert.doesNotMatch(binding, /projectHide|projectOpen|SetProjects|Restore\(\)/);
});

test("registration removal verifies the same listing before and after confirmation and reports disappearance", () => {
  const remove = actions.split("async Task RemoveProjectRegistration(")[1].split("private FrameworkElement ProjectActions")[0];
  assert.match(remove, /project.Source is not \("manual" or "linked"\) \|\| !current\(\)[^]*?InspectionDisplay.Label\(project.ProjectFolder\)/);
  assert.match(remove, /!await ConfirmLive\("一覧から消しますか？"[^]*?\{project.Name\}\{folder\}[^]*?プロジェクトのファイルは残ります。[^]*?route != page \|\| !current\(\)\) return;\s*var result = await Request\("projectRemove", project.Id\)/);
  assert.match(remove, /if \(!current\(\)\) return;\s*await UpdateProjects\(result, list: route.Kind == Screen.Project && route.Key == project.Id\);/);
  assert.match(remove, /owner == client && projectSource == owner && route.Kind == Screen.Projects[^]*?!workspace.State.Projects.Any[^]*?!hiddenProjects.Any[^]*?LiveMessage\([^]*?を一覧から消しました/);
  assert.equal(actions.match(/Request\("projectRemove"/g)?.length, 1);
  assert.doesNotMatch(remove, /projectHide|projectOpen|Process\.Start|\.Delete\(/);
});

test("visible and hidden project menus copy name and absolute path directly from the current listing", () => {
  const react = read("src/pages/ProjectsPage.tsx");
  assert.match(react, /label: "パスをコピー"[^]*?label: "プロジェクト名をコピー"/);
  const commands = actions.split("private void AddProjectCopyCommands(")[1].split("private FrameworkElement ProjectActions")[0];
  assert.match(commands, /if \(current\(\)\) CopyLibraryText\(label, value\)/);
  assert.match(commands, /if \(Path.IsPathFullyQualified\(project.ProjectFolder\)\)\s+ActionItem\(menu, "パスをコピー", \(\) => Copy\("パス", project.ProjectFolder\)\);\s+ActionItem\(menu, "プロジェクト名をコピー", \(\) => Copy\("プロジェクト名", project.Name\)\)/);
  assert.doesNotMatch(commands, /Host\.Send|Request\(|projectOpen|revealPath/);
  assert.match(row, /if \(Detected\(\)\)\s*\{\s*AddProjectCopyCommands\(menu, project, Detected\)/);
  assert.doesNotMatch(row, /ProductCommand\(tools, "パスをコピー"/);
  assert.match(actions, /AddProjectCopyCommands\(menu, display, \(\) => owner == client && hiddenProjects.Contains\(entry\)\)/);
  const hidden = read("native/LibManor/ProjectRowContent.cs").split("FrameworkElement HiddenEntry(")[1].split(" FillEntry")[0];
  assert.match(hidden, /info.AddCopyCommands\(menu\);[^]*?ProjectMenuButton\(project, menu\)[^]*?ContextFlyout = menu/);
  assert.match(hidden, /Place\(tile, actions, 0, 2\)[^]*?LibraryPages.Band\([^]*?actions,/);
  assert.doesNotMatch(hidden, /Section.Row|Launch|navigate|projectOpen/);
  const entry = read("native/LibManor/ProjectEntry.cs");
  assert.match(entry, /if \(launch == null\)\s*\{\s*var copyVersion = 0;\s*Item\("プロジェクト名をコピー"/);
});

test("the project list offers individual and all missing editor additions with separate session and manifest consent", () => {
  const react = read("src/pages/ProjectsPage.tsx");
  const page = read("native/LibManor/ProjectPages.cs");
  const install = read("native/LibManor/UnityEditorInstall.cs");
  assert.match(react, /!project\.hidden && project\.state === "ok"[^]*?Unity エディタ拡張を管理/);
  assert.match(page, /Section\.EditorHint[^]*?header\.Children\.Add\(hint\)[^]*?var kindsBar/);
  assert.match(actions, /section == ProjectPages.Section.EditorHint\) return ProjectEditorHint\(\)/);
  assert.match(install, /!IsTrial \|\| editorHintDismissed \|\| projectSource != owner \|\| missing.Length == 0/);
  assert.match(install, /Unity エディタ拡張を管理　未導入[^]*?Add\(targets\), compact: true[^]*?選んで追加[^]*?Review\(\[missing\[index\]\]\)[^]*?すべてに追加[^]*?Review\(missing\)[^]*?editorHintDismissed = true/);
  assert.match(install, /if \(!status.Flag\("enabled"\)\)[^]*?AddEditorPermission\(permission\)[^]*?if \(!await ConfirmLive\([^]*?\|\| !Current\(\)\) return;[^]*?"editorEnable"[^]*?await InstallEditor\(projects.Length == 1/);
  assert.match(install, /Request\("editorPlan", projectId\)[^]*?ProjectBrowseModel.EditorAdditions\(rows, requestedAdditions\)[^]*?selected.Length == 0[^]*?return false;[^]*?foreach \(var row in selected\)[^]*?if \(!await ConfirmLive\([^]*?if \(client != owner\) return false;[^]*?"editorApply"/);
});

test("the project extension shortcut opens a fresh review only when receiving is already enabled", () => {
  assert.match(row, /IsTrial && Detected\(\) && \(project.BridgeNeedsRepair \|\| !project.BridgeInstalled\)/);
  assert.match(row, /project.BridgeNeedsRepair \? "Unity 拡張の参照を修復" : "Unity エディタ拡張を追加";\s+ActionItem\(menu, label,/);
  assert.match(row, /if \(!Detected\(\)\) throw [^]*?await Request\("editorStatus"\);\s+if \(!Detected\(\)\) throw [^]*?if \(status.Flag\("enabled"\)\) await InstallEditor\(project.Id\);\s+else await EditorSettings\(project\);/);
  assert.doesNotMatch(row, /editorApply|editorEnable|editorPlan|manifest\.json/);
  const install = read("native/LibManor/UnityEditorInstall.cs");
  assert.match(install, /Request\("editorPlan", projectId\)[^]*?rows\[0\].Text\("id"\) != projectId[^]*?if \(!await ConfirmLive\([^]*?return false;[^]*?"editorApply"/);
});
