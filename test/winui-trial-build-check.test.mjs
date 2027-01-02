import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = name => readFileSync(new URL("../native/LibManor/" + name, import.meta.url), "utf8");
const panel = read("TrialBuildPanel.cs");
const check = read("TrialBuildCheck.cs");

test("local trial checks retain manual actions and only open a picker on an explicit request", () => {
  assert.match(read("AboutSettings.cs"), /AddTrialBuildCheck\(row\)/);
  assert.match(panel, /if \(!IsTrial\) return;[\s\S]*?check.Click \+= async .*Inspect\(false\)/);
  assert.match(panel, /browse.Click \+= async .*Inspect\(true\)/);
  assert.match(panel, /choose \? await PickImportPath\(folder: true\) : null/);
  assert.match(panel, /await Task.Run\([\s\S]*?TrialBuildCheck\.Read\(path, token\)[\s\S]*?TrialBuildCheck.Nearby\(AppContext.BaseDirectory/);
  assert.match(panel, /host.Unloaded \+=[^]*?TrialCheckChanged -= Render;[^]*?if \(startupTrial == null\) checkingTrial\?\.Cancel\(\)/);
  assert.match(panel, /未署名のため配布元は確認できません/);
  assert.doesNotMatch(panel + check, /Process\.Start|HttpClient|Launcher\.|Assembly\.Load|File\.(Write|Move|Delete|Copy)|Request\(|\.Send\(/);
});

test("a single startup check waits for settings and shares the local result without storing paths", () => {
  assert.match(read("MainPage.xaml.cs"), /LoadPreferences\(\);[^]*?ready = true;[^]*?if \(IsTrial && prefs.CheckTrialOnStartup\) StartTrialBuildCheck\(\);/);
  assert.match(read("Preferences.cs"), /bool CheckTrialOnStartup \{ get; set; \} = true;/);
  assert.match(panel, /if \(checkedTrialOnStartup \|\| TrialClassic == 0 \|\| !IsLoaded\) return;[^]*?checkedTrialOnStartup = true;[^]*?await InspectTrialBuild\(null, startup: true\)/);
  assert.match(panel, /if \(!IsLoaded \|\| checkingTrial != null\) return;[^]*?if \(token.IsCancellationRequested \|\| !IsLoaded\) return;\s*checkedBuild = candidate;/);
  assert.match(panel, /prefs.DismissedTrialBuild = dismiss \? build.NoticeKey : null;\s*if \(!TrySavePreferences\(\)\) prefs.DismissedTrialBuild = previous/);
  assert.match(panel, /ShouldNotify\(TrialVersion, TrialClassic, prefs.DismissedTrialBuild\)/);
  assert.match(panel, /Navigate\(new\(Screen.Settings, "app-update"\)\)/);
  assert.match(read("SettingsPage.cs"), /if \(setting.Key == "trial-check-startup"\)[^]*?if \(!TrySavePreferences\(\)\)[^]*?setting.Write\(previous\)[^]*?CancelStartupBuildCheck\(\)/);
  assert.doesNotMatch(panel, /prefs\.\w+\s*=\s*(?:path|build\.Folder|candidate\.Folder)/);
});

test("an explicit folder can be retried after a failed or completed check, never from a cancelled selection", () => {
  assert.match(panel, /if \(!token.IsCancellationRequested && IsLoaded\)\s*\{\s*trialCheckedFolder = path;\s*trialCheckedAt = DateTime.Now/);
  assert.match(panel, /retry.Visibility = If\(!running && trialCheckedFolder != null\)/);
  assert.match(panel, /trialFailure.Length > 0 && trialCheckedFolder is \{ \} path[^]*?InspectionDisplay.Label\(path\)/);
  assert.match(panel, /retry.Click \+= async[^]*?host.IsLoaded && !picking && trialCheckedFolder is \{ \} path\)\s*await InspectTrialBuild\(path\)/);
  assert.match(panel, /if \(checkingTrial != null\)[^]*?new ProgressRing[^]*?return;[^]*?更新確認に失敗/);
  assert.doesNotMatch(read("Preferences.cs"), /trialCheckedFolder/i);
});

test("the first check shows a noninteractive indicator and only a badge click opens the candidate notes", () => {
  const badge = panel.slice(panel.indexOf("private void FitTrialUpdateBadge"), panel.indexOf("private async void OpenTrialUpdate"));
  assert.match(badge, /badge\.Visibility = If\(checkingTrial != null \|\| available \|\| trialFailure\.Length > 0\)/);
  assert.match(badge, /if \(checkingTrial != null\)[^]*?AutomationProperties\.SetName\(checking, "試用版の更新を確認中"\);[^]*?return;[^]*?LiveButton\(label, \(\) => OpenTrialUpdate\(build\)\)/);
  assert.match(badge, /if \(compact\) show\.Content = new FontIcon[^]*?AutomationProperties\.SetName\(show, hintText\)/);
  assert.equal(panel.match(/\bOpenTrialUpdate\(/g)?.length, 2, "only the click and the method declaration");
  assert.doesNotMatch(panel.slice(0, panel.indexOf("private void FitTrialUpdateBadge")), /ShowAsync\(|Navigate\(/);
});

test("only a still-current candidate can open the switch guide, with no navigation on dismissal", () => {
  const open = panel.slice(panel.indexOf("private async void OpenTrialUpdate"), panel.indexOf("private void AddTrialBuildCheck"));
  assert.match(open, /IsLoaded && ready && navigation == productNavigation && checkingTrial == null[^]*?ReferenceEquals\(checkedBuild, build\)[^]*?trialFailure\.Length > 0[^]*?build\.ShouldNotify/);
  assert.match(open, /if \(busy \|\| !Current\(\)\) return;[^]*?if \(build != null\)\s*\{[^]*?busy = true;/);
  assert.match(open, /build\.History[^]*?build\.Version[^]*?build\.Notes\.Length == 0[^]*?掲載されていません[^]*?foreach \(var note in build\.Notes\)[^]*?Paragraph\(/);
  assert.match(open, /InspectionDisplay\.Label\(build\.Folder\)[^]*?trialCheckedAt[^]*?TrialBuildWarning[^]*?Classic \{build\.Classic\} の変更点/);
  assert.match(open, /"切り替え手順を見る"[^]*?CloseButtonText = "あとで"[^]*?DefaultButton = ContentDialogButton\.Close/);
  const beforeLink = open.slice(0, open.indexOf("if (route == new Route("));
  assert.match(beforeLink, /if \(await dialog\.ShowAsync\(\) != ContentDialogResult\.Primary \|\| !Current\(\)\) return;/);
  assert.match(beforeLink, /catch \(OperationCanceledException\) \{ return; \}[^]*?catch \(Exception\)[^]*?return;[^]*?finally\s*\{\s*busy = false;[^]*?ResumeNotices\(\)[^]*?OpenFromExtension/);
  assert.doesNotMatch(beforeLink, /Refresh\(|Navigate\(/);
  assert.match(open, /if \(route == new Route\(Screen\.Settings, "app-update"\)\) Refresh\(\);\s*else Navigate\(new\(Screen\.Settings, "app-update"\)\)/);
  assert.doesNotMatch(open, /TrialReleaseNotes|SetTrialDismissed|InspectTrialBuild|workspace\.|XamlReader|RichTextBlock/);
});

test("only a published trial can claim a matching runtime Classic number", () => {
  assert.match(read("LibManor.csproj"), /Include="LibManor.TrialClassic" Value="\$\(LibManorTrialClassic\)" Condition="[^"]*LibManorTrialSmoke\)' != 'true'"/);
  assert.match(check, /Field\(props, "LibManor.TrialClassic"\)/);
  assert.match(check, /Field\(props, "LibManor.Trial"\).ValueKind != JsonValueKind.True/);
  assert.match(check, /FileMode.Open, FileAccess.Read, FileShare.Read/);
  assert.match(check, /SHA256.HashData\(file\)/);
});
