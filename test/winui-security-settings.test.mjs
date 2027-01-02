// View contracts only. The host tests own the inspection settings and review rules.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const index = read("native/LibManor/SettingsPage.cs");
const policy = read("native/LibManor/SecuritySettings.cs");
const selector = read("native/LibManor/SecurityLevelSelector.cs");
const react = read("src/components/ImportConfirmation.tsx");

test("Windows inspection hint shares setup state and leaves the Import scan available", () => {
  const flow = read("native/LibManor/UnityImport.cs");
  const setup = read("native/LibManor/SetupSecurity.cs");
  assert.match(setup, /if \(initial\.Supported\)[\s\S]*?page\.RememberWindowsAvHint\(\);/);
  assert.match(flow, /finished && !prefs\.WindowsAvHintSeen && ordered\.Any\(item => ProjectTransfer\.NeedsWindowsAvHint\(item\.Report\)\)/);
  const actions = flow.slice(flow.indexOf("private void SetImportCheckAction"), flow.indexOf("private async void OpenDeliveryReceipt"));
  ordered(actions, "new CommandStrip", "Tag = check", "actions.Children.Add(button);",
    'actions.Children.Add(LiveButton("送信の内訳"', "OpenDeliveryReceipt(check.Receipt)", "if (check.AvHint)",
    'actions.Children.Add(LiveButton("追加検査の設定"', "ReferenceEquals(CurrentImportCheck, check)",
    "OpenWindowsAvSettings();", "Notice.Content = actions;");
  assert.match(flow, /canCheck \? \[\] : hint \? \[details, new NoticeCommand\("追加検査の設定"/);
  assert.match(flow, /Navigate\(new\(Screen\.Settings, "security-amsi"\)\)/);
});

function ordered(text, ...parts) {
  let at = 0;
  for (const part of parts) {
    const next = text.indexOf(part, at);
    assert.notEqual(next, -1, part);
    at = next + part.length;
  }
}

test("the live trial connects the local prefetch setting to the same search terms and background progress", () => {
  const react = read("src/appSearchIndex.ts").split("\n").find(line => line.includes('"settings-security-prefetch"'));
  const entry = index.split('yield return new("security-prefetch"')[1].split(");")[0];
  assert.ok(entry.includes("バックグラウンドでの先読み") && entry.includes('Badge: "自動"'));
  for (const term of JSON.parse(react.match(/, (\[[^\]]*\])/)[1])) assert.ok(entry.includes(term), term);
  assert.match(index, /setting.Key == "security-prefetch"\) copy.Children.Add\(IndexStatus\(prefetch: true\)\)/);
});

test("security options appear in the live trial only, in the same order as the React settings", () => {
  const settings = read("src/pages/SettingsPage.tsx");
  ordered(settings, "settings-security-inspection", "settings-security-confirmation", "settings-unity-av-scan");
  ordered(index, "if (client.Host == null)", "yield break", '"アセットの事前検査"', 'Badge: "常時有効"',
    "if (IsTrial && client.Host != null)", '"security-confirmation"', '"インポート時の確認レベル"',
    '"security-amsi"', '"Windows のセキュリティ製品による追加検査（AMSI）"');
  assert.ok(index.includes(react.match(/const CONFIRMATION_LIMITS = "([^"]+)"/)[1]));
  assert.match(index, /security \?\?= new SecuritySettings\(this, Host\)/);
  assert.match(index, /void Select\(string category[\s\S]*?security = null/);
  assert.doesNotMatch(policy + selector, /update_settings|SavePreferences\(|File\.Write|launchUnity/);
});

test("the scale, descriptions and highlighted comparison reflect the React levels and all sample outcomes", () => {
  const levels = [...react.matchAll(/value: "([^"]+)", label: "([^"]+)", summary: "([^"]+)",\s*help: "([^"]+)"/g)];
  assert.equal(levels.length, 3);
  ordered(policy, ...levels.flatMap(match => match.slice(1)));
  ordered(selector, "Minimum = 0, Maximum = 2, StepFrequency = 1", "slider.ValueChanged", "pick.Click",
    "3段階の違いを見る", "slider.Value = requested", "Levels[requested]", "Comparison(requested, saved.Supported)");
  const examples = [...react.matchAll(/\["([^"]+)", "([^"]+)", "([^"]+)", "([^"]+)"\]/g)]
    .map(match => match.slice(1));
  const rows = [...selector.matchAll(/Row\("([^"]+)", "([^"]+)", "([^"]+)", "([^"]+)"\)/g)]
    .map(match => match.slice(1));
  assert.equal(examples.length, 8);
  assert.deepEqual(rows, [["検査結果の例", "最小限", "標準", "厳格"], ...examples]);
  assert.match(selector, /if \(windows\) Row\("AMSI/);
  assert.match(selector, /if \(selected\) cell.Background = SettingsBrush\("SelectedBrush"\)/);
  for (const note of ["省略するのは確認画面だけです。", "「手動選択」は初めからチェックが外れています。"])
    assert.ok(selector.includes(note) && react.includes(note));
});

test("AMSI needs a supported host and an explicit opt-in after the disclosure", () => {
  const privacy = react.match(/const AV_SCAN_PRIVACY = "([^"]+)"/)[1];
  assert.ok(policy.includes(privacy));
  ordered(policy, "scan.Toggled", "scan.IsOn == saved.Scan", "scan.IsOn = saved.Scan", "!saved.Supported",
    "Save(enabled)", "AutomationProperties.SetHelpText(scan, Privacy + Terms)");
  ordered(policy, "scan.IsEnabled = value.Supported", "scan.IsOn = value.Scan", "Privacy + Terms", "if (av == true",
    'ConfirmLive("Windows の追加検査をオンにしますか？"', "Contents +", "Privacy +", 'Terms, "オンにする")) return',
    "if (!Current(ticket)) return", "if (av is bool enabled)", "!saved.Supported || enabled == saved.Scan",
    'await Send(new JsonObject { ["windowsAvScan"] = enabled })', "next.Scan != enabled", "Show(next)", "return;");
  assert.doesNotMatch(policy, /\["windowsAvScan"\]\s*=\s*true/);
  assert.ok(policy.includes("中身はそのままセキュリティ製品に渡します"));
  assert.ok(policy.includes("利用規約と製品の設定"));
});

test("reads are unconfirmed, writes change one field at a time and uncertain results only trigger a read", () => {
  const send = policy.slice(policy.indexOf("private async Task<Policy> Send"), policy.indexOf("private void Show"));
  ordered(send, 'new JsonObject { ["op"] = "inspectionSettings" }', "if (patch != null)",
    'request["patch"] = patch', 'request["confirmed"] = true', "await host.Send(request)",
    "level < 0", 'TryGetProperty("windowsAvScan"', 'TryGetProperty("windowsAvScanSupported"');
  const readSettings = policy.slice(policy.indexOf("private async Task Read"), policy.indexOf("private void Choose"));
  ordered(readSettings, "if (!Active) return", "++revision", "saved = null", "scan.IsEnabled = false",
    "await Send()", "if (Current(ticket)) Show(value, message)", "retry.Visibility = Visibility.Visible");
  assert.doesNotMatch(readSettings, /Save\(|Send\(new/);
  assert.match(policy, /levelPanel.IsLoaded && page.client.Host == host/);
  assert.match(policy, /levelPanel.Unloaded \+= .*revision\+\+/);
  const save = policy.slice(policy.indexOf("private async Task Save"));
  ordered(save, "saved == null || saving", "saving = true", "scan.IsEnabled = false",
    "while (Current(ticket) && requested != saved.Level)", "int target = requested",
    'await Send(new JsonObject { ["importConfirmation"] = Levels[target].Value })',
    "if (!Current(ticket)) return", "next.Level != target", "saved = next", "catch (Exception ex)", "await Read(", "saving = false");
  assert.equal((save.match(/await Send\(/g) ?? []).length, 2);
  assert.doesNotMatch(save.slice(save.indexOf("catch (Exception ex)")), /await (?:Send|Save)\(/);
});
