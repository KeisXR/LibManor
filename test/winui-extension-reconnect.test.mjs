import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const nav = read("native/LibManor/Navigation.cs");
const page = read("native/LibManor/ImportView.cs");
const panel = read("native/LibManor/ExtensionPanel.cs");
const manage = read("native/LibManor/ImportManagement.cs");
const check = panel.split("private Button ImportConnectionCheck(")[1].split("private static async Task OpenBoothLibrary")[0];

test("the sidebar reopens pairing after a local tab change without replacing the import session", () => {
  assert.match(read("src/anchorScroll.ts"), /if \(!here\) window.location.hash = hash;\s*scrollToAnchor\(section, \{ smooth: here \}\)/);
  const open = nav.split("private void OpenConnection(")[1].split("private void UpdateRailSummary")[0];
  assert.match(open, /route.Kind == Screen.Import[^]*?context.OpenPairing = true;\s*if \(!busy\) RefreshBooth\(\);[^]*?return;[^]*?Navigate\(new\(Screen.Import, "import-pairing-code"\)\)/);
  assert.match(page, /var view = importView!;\s*if \(context.OpenPairing\)\s*\{\s*context.OpenPairing = false;\s*view.Go\("import-pairing-code"\);\s*context.Version = null;[^]*?if \(context.Version == version\) return;/);
  assert.match(page, /var target = view.Target;\s*view.Target = "";[^]*?ImportAnchor\(contents, target\)/);
  assert.doesNotMatch(open, /new ImportView|importView = null|ReloadLive/);
});

test("a disconnected paired browser has direct retry and pairing actions, including a stopped receiver", () => {
  const first = panel.split("private void ImportFirst(")[1].split("AddExtensionVersion(")[0];
  const repeat = panel.split("private void ImportBooth(")[1].split("var commands = ImportButtons")[0];
  assert.match(first, /!listening[^]*?ImportConnectionCheck\(status\)[^]*?!connected[^]*?ImportConnectionCheck\(status\)[^]*?if \(paired\)[^\n]*ペアリング設定を開く/);
  assert.match(repeat, /if \(!connected\)\s*\{\s*actions.Add\(ImportConnectionCheck\(status\)\);\s*actions.Add\(ImportLink\("ペアリング設定を開く", \(\) => go\("import-pairing-code"\)\)\);/);
  assert.match(manage, /ImportConnectionCheck\(status, setup, DisplayConnection\);[^]*?!listening \? ImportButtons\(ImportPrimary\(StartReceiver\(\)\), checkConnection\)/);
  assert.match(check, /check.IsEnabled = true;[^]*?ShowBridge\(null, false\);[^]*?もう一度「接続を確認」/);
  const refresh = panel.split("private async void RefreshBooth()")[1].split("private Button ImportConnectionCheck")[0];
  assert.match(refresh, /context.Version = null;[^]*?Content = "再読み込み"[^]*?if \(!Current\(\) \|\| busy\) return;[^]*?RefreshBooth\(\);/);
  assert.doesNotMatch(refresh, /ReloadLive/);
});

test("a failed check clears the connected label and a same-state retry restores fresh contact and receipt details in place", () => {
  const react = read("src/components/BoothImportSettings.tsx");
  assert.match(react, /extensionLastSeenAt \? .*最後の通信[^]*?api.integrationStatus\(\)[^]*?setInterval\(update, 3000\)/);
  const details = manage.split("void DisplayConnection(JsonElement? latest)")[1].split("var checkConnection")[0];
  assert.match(check, /if \(revision != boothRevision \|\| busy\) return;[^]*?ShowBridge\(null, false\);\s*updateDetails\?\.Invoke\(null\);[^]*?if \(next != shown\) RefreshBooth\(\);\s*else updateDetails\?\.Invoke\(info\);/);
  assert.match(details, /if \(latest is not \{ \} current\)\s*\{\s*note.Text = "接続状態を確認できません。.*接続を確認.*";\s*return;/);
  assert.match(details, /ImportTime\(current.Text\("extensionLastSeenAt"\)\)[^]*?note.Text = message;[^]*?version.Text = ExtensionVersionText\(current\)/);
  assert.match(details, /current.TryGetProperty\("extensionImport"[^]*?received.Visibility = If\(hasReceipt\);[^]*?received.Text = .*最後の受信[^]*?DisplayConnection\(info\);/);
  assert.doesNotMatch(details, /RefreshBooth|Children\.Clear|Pair\(|Walk\(|Request\(/);
});

test("sidebar and visible settings check only connection state without starting the listener or changing keys", () => {
  assert.match(read("src/components/BoothImportSettings.tsx"), /if \(document.hidden\) return;[^]*?setInterval\(update, 3000\)/);
  assert.match(nav, /ReadConnectionOnly\(DesktopHost owner\) =>\s*owner.Send\(new JsonObject \{ \["op"\] = "status", \["connectionOnly"\] = true \}\);/);
  assert.match(nav, /await ReadBridgeStatus\(Current, connectionOnly: true\)/);
  assert.match(check, /check.IsLoaded && client.Host == owner && route.Kind == Screen.Import[^]*?revision = boothRevision;\s*return ReadConnectionOnly\(owner\);/);
  assert.match(check, /if \(revision != boothRevision \|\| busy\) return;[^]*?if \(next != shown\) RefreshBooth\(\);/);
  assert.match(check, /new SetupConnectionWatch\(Current, Read, Display\)[^]*?if \(settings != null\)[^]*?TimeSpan.FromSeconds\(3\)/);
  assert.match(check, /!Current\(\) \|\| busy \|\| !owner.Listening \|\| !settings.IsLoaded[^]*?IsHostVisible[^]*?context.Reading[^]*?y < context.Page.ViewportHeight && y \+ settings.ActualHeight > 0[^]*?watch.Refresh\(tick: true\)/);
  assert.match(check, /check.Unloaded \+= [^\n]+timer.Stop\(\);/);
  assert.doesNotMatch(check, /Pair\(|StartReceiver|enableExtension|renew|pairingCode|Walk\(|ReloadLive|extensionLastSeenAt/);
});
