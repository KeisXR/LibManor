import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const native = name => read("native/LibManor/" + name + ".cs");
const instructions = native("ExtensionInstallation");
const react = read("src/components/BoothImportSettings.tsx");

test("the trial exposes the same setup commands in BOOTH settings and import management even before starting the receiver", () => {
  const settings = native("SettingsPage");
  const booth = settings.slice(settings.indexOf('yield return new("extension", "BOOTH"'));
  const setup = booth.split(/if \(!?ExtensionEnabled\)/)[0];
  assert.match(setup, /if \(IsTrial\)\s*yield return new\("store", "BOOTH", ManualExtensionTitle,[^;]*;/);
  assert.match(booth, /if \(!ExtensionEnabled\)\s*yield return new\("pair"[^;]*Parent: "extension"\);\s*if \(ExtensionEnabled\)\s*\{\s*yield return Command\("pair"/);
  assert.match(settings, /setting.Key == "store" && IsTrial[\s\S]*?ExtensionInstallation\(null, out action\)/);
  assert.match(native("ImportManagement"), /var installation = ExtensionInstallation\(view, out _, paired: paired\);\s*if \(listening\)[^]*?"拡張機能の切り替え", installation\)\s*: installation\);/);
  assert.match(instructions, /"Microsoft Edge で使う場合"[^]*?if \(!IsTrial\)\s*\{\s*action = store;\s*return setup;\s*\}[^]*?ImportDisclosure\(view, "import-extension-package"/);
  for (const text of ["ストアの URL をコピー", "Microsoft Edge で使う場合", "同梱版を手動でインストールする",
    "取得中・未送信", "拡張機能を用意する", "用意し直す", "パスをコピー", "フォルダを開く",
    "接続できない場合", "ZIP でインストール", "ZIP でインストールした拡張機能は自動更新されません。",
    "chrome://extensions", "edge://extensions", "パッケージ化されていない拡張機能を読み込む"]) {
    assert.ok(react.includes(text) && instructions.includes(text), text);
  }
  assert.match(instructions, /CopyLibraryText\("ストアの URL ", ExtensionStoreUrl\)/);
  assert.match(native("ExtensionPanel"), /ExtensionStoreUrl = "https:\/\/chromewebstore.google.com\/detail\/libmanor\/gngehcinnoepbclfdenmnicbdbhpchol"/);
});

test("opening the manual section reads status only and writes are bound to the displayed version", () => {
  assert.match(instructions, /if \(loading \|\| !Current\(\) \|\| !section.IsExpanded\) return;/);
  assert.match(instructions, /request \?\? new JsonObject \{ \["op"\] = "extensionPackage" \}/);
  assert.match(instructions, /installed != "" && !status.Flag\("upToDate"\)[^;]*!await ConfirmLive\([^;]*\) return;[\s\S]*?"prepareExtensionPackage", \["confirmed"\] = true, \["expectedVersion"\] = installed/);
  assert.match(instructions, /if \(installed != "" && path != ""\)[\s\S]*?"パスをコピー"[\s\S]*?new JsonObject \{ \["op"\] = "revealExtensionPackage" \}/);
  assert.doesNotMatch(instructions, /\["path"\]\s*=|Process\.Start|\.LaunchFolderAsync|\bPair\(|"renew"|"connect"|"enableExtension"|ReloadLive/);
  assert.match(instructions, /LiveButton\("再確認"/);
});
