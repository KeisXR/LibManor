import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const flow = read("UnityImport");
const files = read("LiveFiles");
const review = read("PackageReview");

test("preview can filter multiple editions without changing the file tab selection", () => {
  const panel = read("Inspector");
  assert.match(panel, /DrawFiles\(\[item\], revision, inline: true\)/);
  assert.match(panel, /filter.Visibility = If\(!inline \|\| many \|\| input.Text.Length > 0/);
  assert.match(panel, /if \(!inline && panelFile is .*prior.Name != text\) panelFile = null/);
  assert.match(panel, /host.Children.Add\(InspectorLine\(header, refresh\)\);\s*\}\s*if \(project != null\)[\s\S]*?渡す先[\s\S]*?対象のパッケージ[\s\S]*?input.Changed[\s\S]*?fileList.Children.Add\(filter\)[\s\S]*?host.Children.Add\(fileList\)/);
});

test("standalone package name and association action share a checked local request", () => {
  assert.match(files, /archiveOrigin == null && ProjectTransfer\.CanOpenAssociated\(file\)/);
  assert.match(files, /OpenAssociated\(Button source\) => pickUnity\?\.Invoke\(file, true, source\)[\s\S]*?UnityImport\(id, path, file.Text\("stamp"\)[\s\S]*?association: true/);
  assert.match(files, /link.Click .*execute\("関連付けで開く", \(\) => OpenAssociated\(link\)\)/);
  assert.match(files, /if \(associated\) AddAction\("関連付けで開く", OpenAssociated\);\s*else if \(!path.EndsWith\("\.unitypackage"/);
  assert.match(files, /AddAction\("Unityで開く", button => pickUnity\?\.Invoke\(file, false, button\)/);
  assert.match(files, /AutomationProperties.SetName\(button, edition \+ "　" \+ caption\)/);
});

test("only a verified single local file can request a direct association after inspection", () => {
  assert.match(flow, /association && \(origin != null \|\| launch.Project != null \|\| remoteSource != null/);
  assert.match(flow, /association && !ProjectTransfer.SinglePackage\(data, stamp\)[\s\S]*?throw new InvalidOperationException/);
  assert.match(flow, /bool useSystem = association \|\| systemChoice\?\.Requested == true;\s*var pick = useSystem\s*\? \(Accepted: true, Target: \(JsonObject\?\)null[\s\S]*?useAssociation: useSystem/);
  assert.match(flow, /bool fileNameOpen = association && allowDirect && edition is \{ SharedLocal: false \} &&\s*!launch\.Files\.NeedsPicker && launch\.Files\.Targets == null/);
  assert.match(flow, /command\["direct"\] = useAssociation \? fileNameOpen : allowDirect;\s*if \(fileNameOpen\) command\["fileNameOpen"\] = true/);
  assert.match(flow, /\(useAssociation \? fileNameOpen : allowDirect\) &&\s*ProjectTransfer.CanDeliverDirectly[\s\S]*?canBack, setPackages, useAssociation,\s*includedBundles\)/);
  assert.match(flow, /useAssociation: useSystem, fileNameOpen: fileNameOpen\);\s*fileNameOpen = false/);
  assert.match(files, /ToolTipService\.SetToolTip\(link, AssociatedPackageHint\)/);
  assert.match(read("QuickFiles"), /if \(package\) ToolTipService\.SetToolTip\(link, AssociatedPackageHint\)/);
  assert.match(flow, /\["confirmed"\] = !direct/);
  assert.match(review, /useAssociation \? "関連付けで開く前に" : "Unity に渡す前に"/);
  assert.match(review, /useAssociation \? "関連付けで開けません" : "Unity に渡せません"/);
  assert.match(review, /!ProjectTransfer.CanSend\(item\)[\s\S]*?停止 .*要確認/);
  assert.match(review, /DLL・ネイティブプラグインの内部は静的解析の対象外/);
});

test("the optional association action follows the current local picker selection without bypassing review", () => {
  const setup = read("UnityPickerSettings");
  const picker = read("UnityArchivePicker");
  assert.match(flow, /while \(true\)\s*\{\s*UnityPickerAssociation\? systemChoice = null;[^]*?checkEditor && remoteSource == null && librarySource == null && !launch.Files.NeedsPicker/);
  assert.match(flow, /!string.IsNullOrEmpty\(stamp\) && data.Text\("stamp"\) == stamp &&\s*\(materials \|\| kind == "zip" && choices.Length > 1\)\)\s*systemChoice = new\(\)/);
  assert.match(setup, /if \(advice == null\) return await dialog.ShowAsync\(\);[^]*?if \(systemChoice != null\)[^]*?Content = "関連付けで開く", IsEnabled = dialog.IsPrimaryButtonEnabled/);
  assert.match(setup, /RegisterPropertyChangedCallback\(ContentDialog.IsPrimaryButtonEnabledProperty[^]*?associated.Click[^]*?client.Host != owner[^]*?!systemChoice.Select\(dialog.IsPrimaryButtonEnabled\)\) return;\s*dialog.Hide/);
  assert.match(picker, /ContentDialogResult.None when systemChoice\?.Requested == true => \[0\]/);
  assert.match(picker, /result == ContentDialogResult.None && systemChoice\?.Requested == true && dialog.IsPrimaryButtonEnabled\)\s*return selection.Chosen\(\)/);
  assert.match(flow, /inspect\["entries"\] = ProjectTransfer.Values\(entries\);[^]*?await InspectAndDeliver\(inspect, pick.Target,[^]*?allowDirect: allowDirect && pick.Target != null,[^]*?useAssociation: useSystem/);
});
