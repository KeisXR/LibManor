import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const page = read("SettingsPage");
const about = read("AboutSettings");
const guides = about.slice(about.indexOf("private Border TrialUpdateRow"), about.indexOf("private Border AboutDetails"));
const links = page.slice(page.indexOf("void FollowGuide("), page.indexOf('if (setting.Key is "extension-version"'));

test("ZIP restoration guidance is available from both settings searches with the trial host", () => {
  assert.match(page, /\.\. AboutSettings\(\),\s*\.\. TrialRestoreSettings\(\)/);
  assert.match(guides, /if \(IsTrial && client.Host != null\)\s*yield return new\("trial-after-restore", "アプリ情報", "引き継ぎ用 ZIP を復元した後の確認"/);
  assert.match(guides, /復元後 移行後 引き継ぎ後/);
  assert.match(page, /"trial-transfer-export" or "trial-transfer" => -3,\s*"trial-after-restore" => -3/);
  assert.match(page, /var entries = SettingIndex\(\)[\s\S]*?hits = entries.Where/);
  assert.match(read("SearchPage"), /foreach \(var setting in SettingIndex\(\)\)/);
  assert.match(links, /"trial-after-restore" && IsTrial\)\s*return TrialRestoreRow/);
  assert.match(guides, /var guide = new Expander[\s\S]*?action = guide;/);
});

test("manual switching and ZIP restoration link only to startup options offered on this machine", () => {
  assert.match(guides, /AddTrialStartupReview\(startup, details, showSetting\);/);
  assert.match(guides, /private Border TrialRestoreRow[^]*?AddTrialStartupLinks\(body, showSetting\);/);
  assert.match(guides, /if \(showSetting\("launch-at-login"\) is \{ \} login\)\s*links.Children.Add\(LiveButton\("[^"]+", login\)\)/);
  assert.match(guides, /if \(showSetting\("trial-url"\) is \{ \} protocol\)\s*links.Children.Add\(LiveButton\("[^"]+", protocol\)\)/);
  assert.match(links, /entries.Any\(item => item.Key == key\)\s*\? \(\) => FollowGuide\(new\(Screen.Settings, key\)\) : null/);
  assert.match(guides, /if \(links.Children.Count != 0\) body.Children.Add\(links\)/);
});

test("post-restore shortcuts preserve the guide for Back without running any command or changing registrations", () => {
  assert.match(links, /route = new\(Screen.Settings, setting.Key\);\s*Navigate\(next\)/);
  assert.match(links, /\(\) => FollowGuide\(new\(Screen.Projects\)\)/);
  assert.match(page, /if \(setting.Key != target\?\.Key\) continue;\s*if \(action is Expander expander\) expander.IsExpanded = true/);
  for (const key of ["library", "register", "extension", "unity-bridge", "agent"]) {
    assert.ok(guides.includes('showSetting("' + key + '")'), key);
    assert.ok(page.includes('("' + key + '", "'), key);
  }
  assert.match(guides, /改変履歴は含まれません[\s\S]*?ペアリングし直します[\s\S]*?MCP の接続先/);
  assert.doesNotMatch(guides + links, /\.Run|\.Write|\.Invoke|LiveWork|Request\(|\.Send\(|ApplyStartup|StartReceiver|RestoreRequest|ExportTransfer|Pair\(/);
});
