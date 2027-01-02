import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const flow = read("UnityImport");
const projects = read("UnityImportProjects");
const retry = flow.slice(flow.indexOf("var retry = new StackPanel"), flow.indexOf("bool finished = false"));

test("a project launched from a file can be changed after it becomes ready, unlike a scoped project", () => {
  assert.match(projects, /if \(index >= 0 && changed == null\)[\s\S]*?\}, false, launch\.CanReselect\);/);
  const afterReview = flow.slice(flow.indexOf("ResetLaunchOnBack(launch, pick.HadChoice, result);"), flow.indexOf("private void OpenSetUnity"));
  assert.match(afterReview, /if \(canChooseEntry\) continue;\s*if \(canChooseSource\) return ImportNavigation.Back;\s*result = ImportNavigation.Back;/);
  assert.match(flow, /if \(launch.CanReselect && \(result == ImportNavigation.ReselectFiles \|\| hadChoice && result == ImportNavigation.Back\)\)\s*launch.Reselect\(\);/);
  assert.match(afterReview, /ResetLaunchOnBack\(launch, pick.HadChoice, result\);\s*if \(result == ImportNavigation.ReselectFiles\)/);
  assert.match(afterReview, /if \(result != ImportNavigation.Back\) return result;\s*if \(pick.HadChoice\) revisitTarget = true;/);
  assert.doesNotMatch(afterReview, /\.Send\(|\.Choose\(|InspectAndDeliver/);
});

test("the receipt uses the actual association mode and the inspected material selection", () => {
  assert.match(flow, /if \(useAssociation\) command\["useAssociation"\] = true/);
  assert.match(flow, /Association = command\["useAssociation"\][^]*?MaterialLayout.From\(importPath, command\["entries"\] as JsonArray\)[^]*?recentDeliveries.Record\(receipt\)/);
  assert.match(flow, /if \(receipt.Association\)\s*Group\("関連付けで開いたパッケージ", acknowledged, 0\)/);
  assert.match(flow, /Unity に取り込む場合の配置先[^]*?materials.Destination[^]*?Group\("書庫内で選んだ素材", materials.Entries, 0\)/);
  assert.match(flow, /DeliverySummary\(destination, count, sent, receipt.Association\)[^]*?materials.Folder[^]*?receipt.Association && sent > 0\) message \+= receipt.Guidance/);
});

test("Unity setup returns to the open file chooser and never confirms a transfer", () => {
  const setup = read("UnityPickerSettings");
  const picker = read("UnityArchivePicker");
  assert.match(flow, /bool checkEditor = !association && origin == null && launch.Project == null;[^]*?ConfirmUnityMaterial\([^;]*canChooseSource, checkEditor, systemChoice\)[^]*?PickUnityArchive\([^;]*checkEditor: checkEditor, systemChoice: systemChoice\)[^]*?await UnityTarget\(launch, Discover/);
  assert.match(picker, /ShowWithUnitySettings\(dialog, checkEditor \? body : null, systemChoice, singleMaterial: true\)/);
  assert.match(picker, /ShowUnityPicker\(dialog, list, filterState, checkEditor \? footer : null, systemChoice\)/);
  assert.match(setup, /if \(header == null\) return await dialog.ShowAsync\(\);/);
  assert.match(setup, /configure = true; dialog.Hide\(\)[^]*?while \(IsLoaded && client.Host == owner\)[^]*?await dialog.ShowAsync\(\)[^]*?if \(!configure\) return result;[^]*?if \(!await SelectUnityEditor\(\)\) continue;[^]*?await UnityFileDestination.EditorAdvice\(Read\)/);
  assert.doesNotMatch(setup, /return ContentDialogResult\.Primary|UnityImport\(|"launch"|"inspect"|"useAssociation"/);
  const editor = read("LiveProjects");
  assert.match(editor, /Prepend\("未設定"\)[^]*?choices.SelectedIndex,[^]*?if \(!IsLoaded \|\| client.Host != owner\) return false;\s*await SaveUnityEditor\(owner, path\);/);
  const settings = read("UnityEditorSettings");
  assert.match(settings, /if \(status.Flag\("selectedMissing"\)\) return -1;/);
  assert.match(settings, /SaveUnityEditor\(DesktopHost owner, string path\) =>\s*owner.Send\(new JsonObject \{ \["op"\] = "editor", \["path"\] = path \}\)/);
});

test("only the single material prompt replaces send with setup while no editor is available", () => {
  const setup = read("UnityPickerSettings");
  assert.match(setup, /if \(advice == null\) return await dialog.ShowAsync\(\);[^]*?if \(singleMaterial\) dialog.PrimaryButtonText = "設定を開く"/);
  assert.match(setup, /associationInFooter = singleMaterial && systemChoice != null &&\s*string.IsNullOrEmpty\(dialog.SecondaryButtonText\)/);
  assert.match(setup, /if \(singleMaterial && advice != null\)[^]*?if \(associationInFooter && result == ContentDialogResult.Secondary\)\s*\{\s*systemChoice\?\.Select\(dialog.IsPrimaryButtonEnabled\);\s*return ContentDialogResult.None;/);
  assert.match(setup, /configure = result == ContentDialogResult.Primary;[^]*?if \(!configure\) return result;[^]*?if \(!await SelectUnityEditor\(\)\) continue;[^]*?advice = await UnityFileDestination.EditorAdvice\(Read\);\s*if \(advice == null\)[^]*?if \(singleMaterial\) dialog.PrimaryButtonText = sendLabel;\s*if \(associationInFooter \|\| settingsInFooter\) dialog.SecondaryButtonText = "";/);
});

test("archive setup follows the list and keeps the current count and any existing Back action", () => {
  const setup = read("UnityPickerSettings");
  const picker = read("UnityArchivePicker");
  const react = readFileSync(new URL("../src/components/UnityOpenDialog.tsx", import.meta.url), "utf8");
  assert.match(react, /unity-open-list" aria-label=\{materials \? "圧縮ファイル内のファイル" : "Unity パッケージ"\}[^]*?検索で隠れている選択済み[^]*?mode === "system"[^]*?Unity に渡す\{chosen.length[^]*?設定を開く/);
  assert.match(picker, /AutomationProperties.SetName\(list, materials \? "圧縮ファイル内のファイル" : "Unity パッケージ"\);[^]*?footer.Children.Add\(warning\);\s*Grid.SetRow\(footer, 2\);/);
  assert.match(picker, /if \(canBack\) dialog.SecondaryButtonText = "戻る";[^]*?Unity に渡す　\{count:N0\} 件[^]*?ShowUnityPicker\(dialog, list, filterState, checkEditor \? footer : null, systemChoice\);[^]*?if \(canBack && result == ContentDialogResult.Secondary\)/);
  assert.match(setup, /settingsInFooter = !singleMaterial && string.IsNullOrEmpty\(dialog.SecondaryButtonText\);[^]*?else if \(settingsInFooter\) dialog.SecondaryButtonText = "設定を開く";\s*else actions.Children.Add\(settings\);/);
  assert.match(setup, /else if \(settingsInFooter && advice != null\)\s*configure = result == ContentDialogResult.Secondary;\s*if \(!configure\) return result;/);
  const refresh = setup.slice(setup.indexOf("if (!await SelectUnityEditor())"));
  assert.deepEqual(refresh.split("\n").map(line => line.trim()).filter(line => line.includes("dialog.PrimaryButtonText")), [
    "if (singleMaterial) dialog.PrimaryButtonText = sendLabel;",
  ]);
});

test("a required inspection shows the package paths and never promises to send before review", () => {
  const picker = read("UnityTargetPicker");
  assert.match(projects, /!allowDirect \? "検査に進む"[^]*?検査結果を確認するまで Unity には渡しません/);
  assert.match(projects, /ShowSelectedEntries\(panel, entries\)[^]*?UnityHandoffButton\(count, allowDirect\)/);
  assert.match(picker, /ShowSelectedEntries\(header, entries\)[^]*?allowDirect \? "この Unity に渡す" : "検査に進む"/);
  assert.match(flow, /await UnityTarget\([^]*?changed, id, count, allowDirect\)[^]*?allowDirect: allowDirect && pick.Target != null/);
});

test("a retry that can hand off uses the package count and explicitly offers a transfer", () => {
  assert.match(flow, /int count = data\.Text\("kind"\) == "zip" \? chosen\.Length : 1;/);
  assert.match(projects, /count > 1 \? \$"\{count:N0\} 件を渡す" : "Unity に渡す"/);
  assert.match(projects, /パッケージ \{count:N0\} 件を検査します。[^]*?allowDirect[^]*?追加の確認が不要なら、そのまま Unity に渡します/);
  assert.match(projects, /Prompt\("渡す先のプロジェクトを確認", .*UnityHandoffButton\(count, allowDirect\)[\s\S]*?UnityHandoffNote\(count, scoped: true, allowDirect\)/);
  assert.match(retry, /var primary = set == null \? UnityHandoffButton\(count, allowDirect\) : "候補を確認";[\s\S]*?Prompt\("Unity に渡す準備", .*primary\)/);
  assert.match(retry, /UnityHandoffNote\(count, scoped: false, allowDirect\)[\s\S]*?launch\.Choose\(project\)[\s\S]*?dialog\.PrimaryButtonText = primary;[\s\S]*?UnityHandoffNote\(count, scoped: true, allowDirect\)/);
  for (const view of [projects, retry]) assert.match(view, /dialog\.DefaultButton = ContentDialogButton\.None;/);
});

test("launch guidance follows the current action and keeps refresh and reselection separate from sending", () => {
  const launch = projects.slice(projects.indexOf("open.Click +="));
  assert.match(launch, /choose\?\.Invoke\(project\);[\s\S]*?nextAction = refresh\?\.Content as string \?\? dialog\.PrimaryButtonText;[\s\S]*?Request\("projectOpen", project.Id\)[\s\S]*?準備ができたら「\{nextAction\}」/);
  assert.doesNotMatch(launch, /InspectAndDeliver|\.Hide\(|\.Confirm\(/);
  assert.match(retry, /この登録先でセットの候補を確認します。ここでは送信しません/);
  assert.match(retry, /launch\.Reselect\(\);\s*dialog\.SecondaryButtonText = "Unity を選択";\s*if \(noEditor && command\["librarySource"\] == null\)\s*association.Visibility = associationNote.Visibility = Visibility.Visible;\s*dialog\.PrimaryButtonText = "渡す先を選ぶ";\s*help\.Text = ".*ここでは送信しません/);
  assert.match(read("UnitySetDialog"), /Content = "起動中を再確認"[\s\S]*?ImportProjectOptions\([\s\S]*?refresh: refresh/);
});

test("cancelling the nested editor chooser returns to setup without repeating inspection", () => {
  const picker = retry.slice(retry.indexOf("while (true)"), retry.indexOf("if (useAssociation) continue"));
  assert.match(picker, /while \(true\)[\s\S]*?dialog.ShowAsync\(\)[\s\S]*?if \(back\) return fileReview\?\.HasFilePicker == true \? ImportNavigation\.ReselectFiles : ImportNavigation\.Back;[\s\S]*?result != ContentDialogResult.Secondary\) return ImportNavigation.End;/);
  assert.match(picker, /bool configured = await SelectUnityEditor\(\);\s*if \(!IsLoaded \|\| owner != client.Host\) return ImportNavigation.End;\s*if \(configured\) break;\s*\}/);
  assert.doesNotMatch(picker, /InspectAndDeliver|\.Send\(|ImportNavigation.Refresh|projectOpen/);
});

test("when all windows close, a newly launched project still needs an explicit scoped handoff", () => {
  const picker = read("UnityTargetPicker");
  assert.match(picker, /targets.Windows.Length == 0 && IsTrial[\s\S]*?launch.Choose\(project\);[\s\S]*?UnityHandoffButton\(count, allowDirect\)[\s\S]*?launch.Reselect\(\);[\s\S]*?ImportProjectOptions\(id, null, dialog, choose: Choose, reselect: Reselect\)/);
  assert.match(picker, /result == ContentDialogResult.Primary && launch.Project != null\) return null;/);
  assert.match(picker, /while \(IsLoaded && client.Host == owner\)[\s\S]*?launch.Project is \{ \} expected\s*\? await ProjectTarget\(expected, canBack, count, launch, discover, changed, entries, allowDirect\)/);
  assert.doesNotMatch(picker, /projectOpen|InspectAndDeliver|\.Send\(/);
});

test("only a user-selected project can return to fresh window discovery while waiting", () => {
  const picker = read("UnityTargetPicker");
  assert.match(projects, /discover\(expected\)[\s\S]*?if \(launch.CanReselect\)[\s\S]*?Content = "渡す先を選び直す"[\s\S]*?!dialog.IsPrimaryButtonEnabled\) return;\s*reselect = true;\s*dialog.Hide\(\)/);
  assert.match(projects, /await dialog.ShowAsync\(\);[\s\S]*?if \(reselect\)\s*\{\s*launch.Reselect\(\);\s*return null;/);
  assert.match(picker, /PickRunningUnity\(launch, \(\) => discover\(null\), source, entries, canBack, changed, id, count, allowDirect\);\s*if \(pick.HasValue\)\s*\{[^]*?if \(pick.Value.Back && launch.CanReselect\) launch.Reselect\(\);\s*return pick.Value;/);
  assert.match(read("UnityDestination"), /CanReselect => !fixedProject && Project != null;[\s\S]*?Project = null;\s*Files.RequireChoice\(\)/);
});

test("closed Unity projects show the registered folder and never open an ambiguous row", () => {
  const draw = projects.slice(projects.indexOf("UIElement Draw(UnityDestination.LaunchOption"));
  assert.match(draw, /InspectionDisplay.Label\(project.ProjectFolder\)[\s\S]*?SetToolTip\(caption, folder\)/);
  assert.match(draw, /if \(option.Ambiguous\)[\s\S]*?InspectorNote\(folder\)[\s\S]*?return caption;[\s\S]*?var open = new Button/);
  assert.match(draw, /SetToolTip\(open, folder\)[\s\S]*?SetHelpText\(open, folder\)/);
  assert.match(draw, /await Candidates\(\)[\s\S]*?!current.Any\(p => p.Matches\(project\)\)[\s\S]*?return;[\s\S]*?Request\("projectOpen", project.Id\)/);
});

test("Back from launch and editor setup restores files and drops an unscoped destination even before review", () => {
  const react = readFileSync(new URL("../src/components/UnityOpenDialog.tsx", import.meta.url), "utf8");
  assert.match(react, /dialog.step === "launching"[^]*?step: "choose",\s*list: previous.list,\s*boothId: previous.boothId,\s*checked: new Set\(previous.entries\)/);
  const picker = read("UnityTargetPicker");
  assert.match(picker, /if \(pick.Value.Back && launch.CanReselect\) launch.Reselect\(\);/);
  assert.match(read("UnityFileDestination"), /void RequireChoice\(\)[^]*?last = null;\s*NeedsPicker = true;[^]*?if \(NeedsPicker && last == null\) current = current with \{ Selected = -1 \}/);
  assert.match(retry, /if \(!change.IsLoaded \|\| !dialog.IsPrimaryButtonEnabled\) return;\s*back = true;[^]*?if \(back\) return fileReview\?\.HasFilePicker == true \? ImportNavigation.ReselectFiles : ImportNavigation.Back;/);
  assert.match(flow, /if \(pick.Back && !canChooseEntry\) return ImportNavigation.Back;[\s\S]*?if \(pick.Back\)[^]*?continue;/);
});

test("failed file launches expose rechecked alternatives, with no automatic project switch or retry", () => {
  const react = readFileSync(new URL("../src/components/UnityOpenDialog.tsx", import.meta.url), "utf8");
  assert.match(react, /openingProjectId: null, launchError: errorText\(err\)[^]*?state.projects.map\(\(project\)[^]*?onClick=\{\(\) => onOpenProject\(project\)\}/);
  const show = projects.slice(projects.indexOf("void ShowAlternatives("), projects.indexOf("var again ="));
  assert.match(show, /if \(reselect == null \|\| !available.Any\(p => !p.Ambiguous\)\) return;[^]*?AppendBatch\(rows, available, Draw\);/);
  assert.doesNotMatch(show, /projectOpen|\.Invoke\(|\.Hide\(|InspectAndDeliver/);
  const click = projects.slice(projects.indexOf("open.Click +="));
  assert.match(click, /if \(alternatives\)[^]*?reselect\?\.Invoke\(\);[^]*?choose\?\.Invoke\(project\);[^]*?await Candidates\(\);[^]*?!current.Any\(p => p.Matches\(project\)\)[^]*?ShowAlternatives\(current\);[^]*?return;[^]*?Request\("projectOpen", project.Id\)/);
  const failure = click.slice(click.indexOf("catch (Exception ex)"));
  assert.match(failure, /if \(requested && reselect != null && panel.IsLoaded\)[^]*?var remaining = await Candidates\(\);\s*if \(panel.IsLoaded\) ShowAlternatives\(remaining\);[^]*?if \(alternatives\)\s*\{\s*opening = false;\s*choices.IsEnabled = true;/);
  assert.doesNotMatch(failure, /Request\(|\.Invoke\(|\.Hide\(|InspectAndDeliver/);
  const smoke = readFileSync(new URL("../native/tests/TransferSamples.cs", import.meta.url), "utf8");
  assert.match(smoke, /FileLaunchFailureSample\(\)[^]*?dialog.Tag = new SetLaunchSample[^]*?launch.Choose\(project\);[^]*?launch.Reselect\(\);[^]*?ImportProjectOptions\("sample", null, dialog, choose: Choose, reselect: Clear\)/);
  assert.match(click, /if \(dialog.Tag is SetLaunchSample sample\) throw sample.FailedLaunch\(\);[^]*?Request\("projectOpen", project.Id\)/);
});

test("reselecting a project restores mouse and keyboard interaction for all new rows", () => {
  const react = readFileSync(new URL("../src/components/UnityOpenDialog.tsx", import.meta.url), "utf8");
  assert.match(react, /disabled=\{state.openingProjectId != null\}[\s\S]*?state.openingProjectId === project.id \? "起動しています…"/);
  const change = projects.slice(projects.indexOf("again.Click +="), projects.indexOf("AppendBatch(rows, projects, Draw)"));
  const launch = projects.slice(projects.indexOf("open.Click +="));
  assert.match(projects, /var choices = new ContentControl\s*\{\s*Content = rows, IsTabStop = false/);
  assert.doesNotMatch(projects, /rows\.IsHitTestVisible = false/);
  assert.match(launch, /choices\.IsEnabled = false;[\s\S]*?await Candidates\(\)[\s\S]*?open\.Content = "起動しています…";[\s\S]*?Request\("projectOpen", project\.Id\)[\s\S]*?choices\.Visibility = Visibility\.Collapsed/);
  assert.match(change, /await Candidates\(\);[\s\S]*?AppendBatch\(rows, available, Draw\);[\s\S]*?reselect\(\);[\s\S]*?opening = false;[\s\S]*?choices\.IsEnabled = true;\s*choices\.Visibility = Visibility\.Visible;/);
  assert.doesNotMatch(change, /projectOpen|\.Hide\(|InspectAndDeliver/);
});

test("the Unity destination picker focuses the current or first radio without selecting after a window disappears", () => {
  const picker = read("UnityTargetPicker");
  const focus = picker.slice(picker.indexOf("void FocusDestination()"), picker.indexOf("void Note("));
  assert.match(picker, /dialog\.Opened \+= [^\n]*FocusDestination\(\)/);
  assert.match(picker, /await ShowTargets\(null\);\s*FocusDestination\(\)/);
  assert.match(focus, /Visible\(targets.Selected\) \? radios\[targets.Selected\] : FirstVisible\(\)/);
  assert.match(focus, /DispatcherQueuePriority\.Low,[^]*?!loading && radio\.IsLoaded[^]*?ReferenceEquals\(state\.Targets, targets\)/);
  assert.match(focus, /!closed && IsLoaded && client\.Host == owner[^]*?ReferenceEquals\(state\.Targets, targets\)[^]*?radio\.Focus\(FocusState\.Keyboard\)/);
  assert.match(focus, /radio\.Loaded -= AfterLoad;\s*MoveFocus\(\);[^]*?if \(radio\.IsLoaded\) MoveFocus\(\);\s*else radio\.Loaded \+= AfterLoad;/);
  assert.doesNotMatch(focus, /IsChecked|TrySelectRow|IsPrimaryButtonEnabled|Refresh\(|\.Hide\(/);
  assert.match(picker, /dialog\.DefaultButton = ContentDialogButton\.None/);
});

test("arrow keys cycle only through current Unity radios and cannot trigger a row shortcut", () => {
  const picker = read("UnityTargetPicker");
  const keys = picker.slice(picker.indexOf("radio.PreviewKeyDown +="), picker.indexOf("radio.Checked +="));
  assert.match(keys, /loading \|\| closed \|\| client\.Host != owner \|\| state\.Targets\?\.Windows != targets\.Windows/);
  assert.match(keys, /VirtualKey\.Up or VirtualKey\.Down or VirtualKey\.Left or VirtualKey\.Right[^]*?MultiKey\(\) \|\| Down\(VirtualKey\.Menu\) \|\| Down\(VirtualKey\.Shift\)/);
  assert.match(keys, /VirtualKey\.Up or VirtualKey\.Left \? -1 : 1;[^]*?int length = radios.Count;[^]*?int candidate = index;/);
  assert.match(keys, /candidate = \(candidate \+ length \+ step\) % length;[^]*?while \(candidate != index && !Visible\(candidate\)\);[^]*?if \(candidate == index\) \{ e.Handled = true; return; \}[^]*?var next = radios\[candidate\]/);
  assert.match(keys, /!next\.Focus\(FocusState\.Keyboard\)\) return;\s*e\.Handled = true;\s*next\.IsChecked = true;/);
  assert.doesNotMatch(keys, /Refresh\(|\.Hide\(|TrySelectRow|accepted =|\.Click|VirtualKey\.Enter/);
});

test("Unity destination search keeps discovery indices, never confirms a hidden selection or auto-selects a match", () => {
  const picker = read("UnityTargetPicker");
  const filter = picker.slice(picker.indexOf("void FilterTargets()"), picker.indexOf("void FocusDestination()"));
  assert.match(picker, /UnityWindowDetail\(window\)[^]*?string hint = name[^]*?\+ detail;[^]*?SetName\(option, hint\)/);
  assert.match(filter, /new LibrarySearch\(input.Text\)[^]*?filter.Matches\(AutomationProperties.GetName\(radios\[i\]\)\)[^]*?options.Children\[i\].Visibility = If\(show\)/);
  assert.match(filter, /dialog.IsPrimaryButtonEnabled = Visible\(targets.Selected\)/);
  assert.match(picker, /radios.Clear\(\)[^]*?targets is not \{ Windows.Length: > 1 \}[^]*?input.Restore\(""\)[^]*?radios.Add\(radio\)[^]*?FilterTargets\(\);/);
  assert.match(picker, /async Task Refresh\(bool confirm\)[^]*?confirm && \(state.Targets == null \|\| !Visible\(state.Targets.Selected\)\)[^]*?await discover\(\)[^]*?confirm && same/);
  assert.match(filter, /input.Composing[^]*?VirtualKey.F[^]*?query.Focus[^]*?input.Composing[^]*?VirtualKey.Down && FirstVisible\(\)[^]*?first.Focus[^]*?VirtualKey.Escape[^]*?query.Text = ""/);
  assert.doesNotMatch(filter, /TrySelectRow|IsChecked|\.Hide\(|Refresh\(|\.Send\(|discover\(|\.Select\(/);
});

test("Tab leaves running Unity choices for confirmation and still reaches individual project launch buttons", () => {
  const picker = read("UnityTargetPicker");
  const draw = picker.slice(picker.indexOf("async Task ShowTargets("), picker.indexOf("async Task Refresh("));
  assert.match(draw, /bool hasWindows = targets is \{ Windows.Length: > 0 \};[^]*?options.TabFocusNavigation = hasWindows \? KeyboardNavigationMode.Once : KeyboardNavigationMode.Local;[^]*?if \(targets == null\) return;/);
  assert.match(draw, /options.Children.Add\(projects\)[^]*?var send = new Button[^]*?IsTabStop = false,[^]*?send.Click \+=[^]*?state.TrySelectRow\(targets, index\)[^]*?await Refresh\(true\)/);
  assert.doesNotMatch(draw, /radio.IsTabStop = false|VirtualKey.Tab|VirtualKey.Enter/);
  assert.match(picker, /if \(confirm && same && state.Selected is \{ \} selected\)[^]*?accepted = selected.Target/);
});

test("an empty Unity destination picker offers a single refresh and cannot confirm on refresh", () => {
  const picker = read("UnityTargetPicker");
  assert.match(picker, /hasWindows \? "どの Unity に渡しますか" : "Unity が起動していません"/);
  assert.match(picker, /refresh\.Visibility = hasWindows \? Visibility\.Visible : Visibility\.Collapsed;\s*dialog\.PrimaryButtonText = hasWindows \? action : "起動中を再確認";/);
  assert.match(picker, /dialog\.PrimaryButtonClick \+=[\s\S]*?if \(launch\.Project != null\) return;\s*e\.Cancel = true;\s*await Refresh\(state\.Selected != null\)/);
  assert.match(picker, /if \(confirm && same && state\.Selected is \{ \} selected\)[\s\S]*?accepted = selected\.Target;/);
});
