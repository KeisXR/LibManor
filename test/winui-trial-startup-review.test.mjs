import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(new URL("../native/LibManor/TrialStartupReview.cs", import.meta.url), "utf8");
const about = readFileSync(new URL("../native/LibManor/AboutSettings.cs", import.meta.url), "utf8");

test("the update guide passes the Back-aware setting navigation to the registration rows", () => {
  const guide = about.split("private Border TrialUpdateRow(")[1].split("private void AddTrialStartupLinks(")[0];
  assert.match(guide, /body\.Children\.Add\(startup\);/);
  assert.doesNotMatch(guide, /AddTrialStartupLinks\(/);
  assert.match(guide, /var details = new Expander[^]*?Content = body[^]*?AddTrialStartupReview\(startup, details, showSetting\);/);
});

test("opening the Windows trial switch guide and rechecking read both current registrations", () => {
  assert.match(source, /#if WINDOWS\s*if \(!IsTrial\) return;/);
  assert.match(source, /void Refresh\(\)\s*\{\s*var login = WindowsLogin\.Read\(\);\s*var protocol = WindowsTrialProtocol\.Read\(\);/);
  assert.match(source, /rows\.Children\.Clear\(\);\s*bool hasLogin = AddRegistration\("ログイン時に起動", login, "launch-at-login", "ログイン時の起動設定を開く"\);\s*bool hasProtocol = AddRegistration\("同梱拡張から試用版を起動", protocol, "trial-url", "同梱拡張からの起動設定を開く"\);/);
  assert.match(source, /LiveButton\("起動先を再確認", Refresh\)/);
  assert.match(source, /details\.Expanding \+= \(_, _\) => Refresh\(\);\s*#endif/);
});

test("each owned or unreadable registration offers only its available setting and a way back", () => {
  assert.match(source, /if \(entry is \(LoginEntry.Current or LoginEntry.Unavailable\) && showSetting\(key\) is \{ \} open\)/);
  assert.match(source, /Paragraph\(\$"\{title\}　\{Describe\(entry\)\}", 13\)[^]*?LibraryPages.Band\(status, LiveButton\(link, open\), 520\)[^]*?rows.Children.Add\(status\)/);
  assert.match(source, /if \(hasLogin \|\| hasProtocol\)\s*rows.Children.Add\(InspectorNote\(".+「戻る」/);
});

test("the guide distinguishes unowned and unreadable entries without changing or running them", () => {
  assert.match(source, /LoginEntry\.Current => "この試用版に登録済み。切り替える前にオフ/);
  assert.match(source, /LoginEntry\.Missing => "登録なし"/);
  assert.match(source, /LoginEntry\.Different => "別の起動先が登録されています。登録元で確認してください。"/);
  assert.match(source, /_ => "Windows の登録を確認できません。"/);
  assert.doesNotMatch(source, /WindowsLogin\.Change|WindowsTrialProtocol\.Set|ApplyStartup|StartExtension|Registry\.|Process\.|Launcher\.|\.Run\(/);
});
