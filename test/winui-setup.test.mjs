import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const native = file => read("native/LibManor/" + file + ".cs");
const wizard = native("SetupWizard");
const react = read("src/pages/SetupWizard.tsx");

test("only a newly created empty trial or an unfinished wizard starts setup automatically", () => {
  assert.match(native("Trial"), /TrialCopyReview\.RequireReady\(result\);\s*createdEmptyForSetup = !copy/);
  assert.match(native("MainPage.xaml"), /LoadPreferences\(\);[\s\S]*ready = true;[\s\S]*IsTrial && ResumeSetup\(\)/);
  assert.match(wizard, /SetupFlow\.OnLoad\(createdEmptyForSetup, prefs.PendingSetup\)/);
  assert.match(wizard, /RememberSetup\(null\);\s*if \(finished\) await FinishSetup/);
  assert.match(native("SettingsPage"), /"setup", "アプリ情報", "使い方"[\s\S]*"セットアップを再表示", \(\) => RunSetup\(new\(\)\)/);
  assert.match(native("SettingsPage"), /SetName\(action, setting\.Key is "setup" or "guide"(?: or "[\w-]+")*\s*\? setting\.Command! : setting\.Title\)/);
});

test("setup keeps the four React pages and commits only the active step on Next", () => {
  const titles = ["BOOTH の購入リストをどう取り込みますか？", "ダウンロードしたファイルの置き場所", "Unity に渡す前のセキュリティ", "終了と起動の設定"];
  for (const code of [react, wizard]) {
    let last = -1;
    for (const title of titles) {
      assert.ok(code.indexOf(title) > last, title);
      last = code.indexOf(title);
    }
  }
  assert.match(wizard, /Change\(flow\.Back\(\)\)/);
  assert.match(wizard, /"あとで設定する", \(\) => Change\(flow\.Next\(\)\)/);
  assert.match(wizard, /forward.Click \+= .*Change\(flow.Next\(\), save\)/);
  assert.match(wizard, /if \(commit != null && !await commit\(\)\) return;[\s\S]*await Render\(target\)/);
  assert.match(wizard, /SetupStep.Intro\) forward.Focus/);
  assert.equal(wizard.match(/dialog\.ShowAsync\(/g).length, 1);
});

test("extension consent remains separate and setup routes to existing import surfaces without sending data", () => {
  assert.match(wizard, /Separate\("受信を開始", StartExtension\)/);
  assert.match(wizard, /Separate\("ペアリングコードを表示", \(\) => Pair\(false\)\)/);
  assert.doesNotMatch(wizard, /"enableExtension"|"connect"|"renew"|Host\.Send|Clipboard|trialStart/);
  for (const key of ["import-json", "import-booth", "import-classification"])
    assert.ok(wizard.includes('new(Screen.Import, "' + key + '")'));
});

test("the first BOOTH step shares the store, Edge and bundled installer without nesting foreground jobs", () => {
  const install = native("ExtensionInstallation");
  assert.match(wizard, /ExtensionInstallation\(null, out manualSection, InstallAction, resumeManual, paired\)/);
  assert.match(wizard, /InstallAction[^]*?Separate\(text, async[^]*?resumeManual = manual;\s+await work\(\)/);
  assert.match(install, /setupAction == null \? Operation\(title, run\) : setupAction\(title, run, manual\)/);
  assert.match(install, /SavedDetails\(ManualExtensionTitle, content, resumeManual\)/);
  assert.match(install, /client.Host != owner[^]*?expectedVersion[^]*?if \(setupAction == null\) await Load\(request\);\s+else await owner.Send\(request\)/);
  assert.match(wizard, /manualSection\?\.IsLoaded == true\) manualSection.StartBringIntoView\(\)/);
  assert.match(install, /Presence != null && setupAction == null/);
  assert.match(install, /upToDate[^]*?の準備ができました/);
  assert.match(wizard, /methods.Children.Add\(extension\);\s+methods.Children.Add\(json\);\s+heading.Children.Add\(methods\);/);
  assert.match(wizard, /flow = flow with \{ Json = useJson \};\s+connect.Visibility = If\(!useJson\);\s+jsonHint.Visibility = If\(useJson\)/);
});

test("setup distinguishes last contact from an active connection and gates pairing reset and BOOTH", () => {
  const purchase = wizard.split("case SetupStep.Purchase:")[1].split("case SetupStep.Storage:")[0];
  assert.match(purchase, /listening && integration.Flag\("extensionBridgeConnected"\)/);
  assert.match(purchase, /if \(listening\)[^]*?if \(paired\)\s*\{\s*tools.Children.Add\(Separate\("BOOTH ライブラリを開く", OpenBoothLibrary\)/);
  assert.match(purchase, /installation.Children.Insert\(0, ImportButtons\(copyCode, showCode\)\)[^]*?else\s*\{\s*tools.Children.Add\(copyCode\)/);
  assert.match(purchase, /paired \? SavedDetails\(listening \?\s*"ペアリングコード・拡張機能の切り替え"/);
  assert.match(purchase, /ExtensionRecovery\(listening \? Separate\("コードを作り直す", \(\) => Pair\(true\)\) : null\)/);
  assert.match(native("LiveLibrary"), /if \(renew && !await ConfirmLive[^]*?return;[^]*?var info = await Request\(renew \? "renew" : IsTrial \|\| ExtensionEnabled \? "pairingCode" : "connect"\)/);
  assert.match(purchase, /lastSeen.Visibility = If\(known && integration.Text\("extensionLastSeenAt"\) != ""\)[^]*?version.Text = ExtensionVersionText\(integration\)/);
  assert.match(native("ExtensionPanel"), /AddExtensionVersion\(booth, status.GetProperty\("integration"\)\)/);
  assert.match(native("ExtensionInstallation"), /extensionLastSeenAt[^]*?ExtensionVersionText\(integration\)/);
});

test("setup follows the bridge without reopening the modal, polling the whole library or re-enabling the receiver", () => {
  const step = wizard.split("case SetupStep.Purchase:")[1].split("case SetupStep.Storage:")[0];
  assert.match(step, /\["op"\] = "status", \["connectionOnly"\] = true/);
  assert.match(step, /TimeSpan.FromSeconds\(3\)/);
  assert.match(step, /ReferenceEquals\(frame.Content, panel\)[^]*?client.Host == owner && separate == null && !flow.Json/);
  assert.match(step, /if \(controls != \(listening, paired\)\)[^]*?if \(listening\)[^]*?CopyPairingCodeButton\(Current\)/);
  assert.match(step, /Content = "接続を確認"[^]*?checkNow.Click \+= \(_, _\) => _ = watch.Refresh\(\);[^]*?tools.Children.Add\(checkNow\)/);
  assert.match(step, /timer.Stop\(\);\s*if \(!Current\(\) \|\| !listening\) return;\s*timer.Start\(\)/);
  assert.match(step, /panel.Loaded[^]*?owner.ConnectionChanged \+= ConnectionChanged;[^]*?panel.Unloaded[^]*?owner.ConnectionChanged -= ConnectionChanged;\s*timer.Stop\(\)/);
  assert.match(step, /void SelectMethod[^]*?Observe\(refresh: true\)/);
  assert.doesNotMatch(step, /Separate\("接続を確認"|Request\("status"\)|"pairingCode"/);
});
