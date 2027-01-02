import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const cs = name => read("native/LibManor/" + name + ".cs");
const settings = cs("SettingsPage");
const links = cs("LibrarySearch").split("SettingLink[] SettingLinks =")[1].split("];")[0];
const rows = [...links.matchAll(/new\("([^"]+)", "([^"]+)", "([^"]+)", "([^"]+)", "([^"]+)"\)/g)];

test("each settings shortcut accepts every keyword from the corresponding React search entry", () => {
  const reference = read("src/appSearchIndex.ts").split("\n");
  assert.equal(new Set(rows.map(row => row[1])).size, 28);
  for (const [, key, parent, title, terms] of rows) {
    const match = reference.find(line => (line.match(/setting\("[^"]+", "[^"]+", "([^"]+)"/)
      ?? line.match(/key: "agent-perm:[^"]+", title: "([^"]+)"/))?.[1] === title);
    assert.ok(match, key);
    const aliases = JSON.parse(match.match(/(?:keywords: |, )(\[[^\]]*\])/)[1]);
    for (const term of aliases) assert.ok(terms.includes(term), key + " " + term);
    assert.ok([settings, cs("StartupSettings")].some(page => page.includes('("' + parent + '", "')), parent);
  }
  assert.doesNotMatch(links, /リモートへ自動同期|バックグラウンドでの先読み/);
});

test("both searches use child links only when a parent exists, without duplicating rows or inheriting commands", () => {
  const build = settings.split("private static Setting[] WithSettingLinks")[1].split("private static void FocusSettingsDialog")[0];
  assert.match(build, /row.Key == link.Parent[^]*continue;[^]*entries.Add\(new\(link.Key, parent.Category,[^]*Parent: link.Parent/);
  assert.doesNotMatch(build, /Run|Command|Write|Send\(|Request\(/);
  assert.match(settings, /s.Category == category && s.Parent == null/);
  assert.match(settings, /if \(link != null\) target = entries.FirstOrDefault\(s => s.Key == link.Parent\);[^]*route = new\(Screen.Settings, target\?\.Key/);
  assert.match(settings, /OrderByDescending\(s => Workspace.Fold\(s.Title\) == query.Query\)/);
  assert.match(cs("SearchPage"), /foreach \(var setting in SettingIndex\(\)\)[^]*Navigate\(new\(Screen.Settings, setting.Key\)\)/);
  assert.match(settings, /if \(!ExtensionEnabled\)\s*yield return new\("pair"[^;]*Parent: "extension"/);
});

test("asset checks, project sync and maintenance require deliberate activation", () => {
  const updates = cs("AssetUpdateSettings");
  assert.match(updates, /"asset-updates-all" => all,\s*"asset-updates-auto" => automatic,\s*"asset-updates-check" => check,\s*_ => edit/);
  assert.match(updates, /target.AllowFocusWhenDisabled = true;\s*action = target;/);
  assert.match(settings, /if \(IsTrial\)\s*yield return Command\("unity-project-sync", "Unity", "プロジェクト同期"[^;]*Git LFS Forgejo[^;]*\(\) => ShowProjectSync\(null\)/);
  assert.match(cs("ClassificationFeedback"), /section.IsExpanded = shortcut != null;[^]*"classification-feedback" => [^;]*"maintenance-tools" => /);
  const select = settings.split("void Select(string category")[1].split("Setting[] hits")[0];
  assert.doesNotMatch(select, /ShowProjectSync|ChangeUpdateTargets|AssetCheckClicked|\.Run|\.Write|\.Send|LiveWork\(/);
});

test("agent permissions focus their individual editor control only while enabled and save after explicit confirmation", () => {
  const agent = cs("AgentSettings");
  assert.match(agent, /if \(!toggle.IsOn\)[^]*toggle.Focus\(FocusState.Keyboard\);[^]*return;[^]*Change\(true, jump\)/);
  assert.match(agent, /if \(permission != null && !before.Flag\("enabled"\)\) return;[^]*await ChooseAccess\(before, permission\);[^]*if \(access == null\) return;[^]*access.Save\(\)/);
  for (const [, key] of rows.filter(row => row[1].startsWith("agent-perm-"))) assert.ok(agent.includes('"' + key + '"'), key);
  assert.match(agent, /FocusSettingsDialog\(dialog, target\);[^]*if \(await dialog.ShowAsync\(\) != ContentDialogResult.Primary\) return null;/);
  const unity = cs("UnityEditor");
  for (const [, key] of rows.filter(row => row[2] === "unity-bridge")) assert.ok(unity.includes('"' + key + '"'), key);
  assert.match(settings, /action = Operation\("接続設定", async \(\) =>[^]*EditorSettings\(shortcut: link.Key\)/);
});
