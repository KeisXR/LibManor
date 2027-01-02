import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const native = name => read("native/LibManor/" + name + ".cs");
const settings = native("ImportManagement").split('Tag = "import-pairing-code"')[1].split("var toggle =")[0];
const installation = native("ExtensionInstallation");
const react = read("src/components/BoothImportSettings.tsx");

test("the extension pill names its destination even when compact, disconnected or stopped", () => {
  const pill = read("src/App.tsx").split("function ExtensionPill(")[1].split("</button>")[0];
  const show = native("Navigation").split("private void ShowBridge(")[1].split("private int bridgeRevision")[0];
  for (const label of ["拡張接続中", "拡張未接続", "Chrome / Edge", "ブラウザを開くと接続", "「BOOTH の読み込み方」を開く"]) {
    assert.ok(pill.includes(label) && show.includes(label), label);
  }
  assert.match(show, /var detail = !listening \? "受信停止中"[^]*?paired \? "ブラウザを開くと接続" : "ペアリングを設定"/);
  assert.match(show, /var hint = title \+ .* \+ "（「BOOTH の読み込み方」を開く）";[^]*?bridgeHint.Content = hint;\s*AutomationProperties.SetName\(ConnectionButton, hint\)/);
  assert.match(settings, /ImportCaption\("BOOTH の読み込み方", note\)/);
});

test("pairing and switching fold together, while the library link and last contact remain visible", () => {
  assert.match(react, /paired \? \([^]*?ペアリングコード・拡張機能の切り替え[^]*?: setup[^]*?ライブラリを開く/);
  assert.match(settings, /bool paired = connected \|\| info.Flag\("paired"\);[^]*?if \(paired && seen != ""\) message \+= .*最後の通信[^]*?note.Text = message;/);
  assert.match(settings, /if \(listening\)\s*\{[^]*?CopyPairingCodeButton\(\)[^]*?if \(paired\) installation.Children.Insert\(0, code\);\s*else installation.Children.Add\(code\);/);
  assert.match(settings, /setup.Children.Add\(paired\s*\? ImportDisclosure\(view, "import-extension-switch",\s*listening \? "ペアリングコード・拡張機能の切り替え" : "拡張機能の切り替え", installation\)\s*: installation\);/);
  assert.match(settings, /if \(listening && paired\) setup.Children.Add\(ImportButtons\(Operation\("BOOTH ライブラリを開く", OpenBoothLibrary\)/);
  assert.match(settings, /ExtensionVersionText\(current\)/);
  assert.doesNotMatch(settings, /Request\(|"pairingCode"|"renew"|OpenBoothLibrary\(\)/);
});

test("regeneration is only offered while listening, inside a separate recovery section after the warning", () => {
  assert.match(react, /接続できない場合[^]*?コードを作り直すと[^]*?onClick=\{onRegenerate\}/);
  assert.equal(settings.match(/Pair\(true\)/g)?.length, 1);
  assert.match(settings, /setup.Children.Add\(ExtensionRecovery\(listening \? Operation\("コードを作り直す", \(\) => Pair\(true\)\) : null, view, reconnect\)\);/);
  assert.match(installation, /if \(setupAction == null && view == null\) setup.Children.Add\(ExtensionRecovery\(\)\)/);
  assert.match(installation, /コードを作り直す必要はありません[^]*?すべての拡張機能で再接続が必要です[^]*?if \(reset != null\) details.Children.Add\(reset\);[^]*?ImportDisclosure\(view, "import-extension-recovery", "接続できない場合", details\)/);
});

test("a paired disconnected browser can use the current code from recovery before considering regeneration", () => {
  assert.match(react, /接続できない場合[^]*?未接続なら現在のコードで接続します。/);
  assert.match(settings, /StackPanel\? reconnect = null;[^]*?if \(listening\)\s*\{\s*StackPanel CodeActions\(\) => ImportButtons\(CopyPairingCodeButton\(\), Operation\("ペアリングコードを表示", \(\) => Pair\(false\)\)\);[^]*?if \(paired && !connected\) reconnect = CodeActions\(\);\s*\}/);
  assert.match(installation, /未接続なら現在のペアリングコードで接続します。[^]*?if \(reconnect != null\) details.Children.Add\(reconnect\);[^]*?すべての拡張機能で再接続が必要です[^]*?if \(reset != null\) details.Children.Add\(reset\);/);
});
