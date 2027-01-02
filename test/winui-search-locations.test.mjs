import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../" + name, import.meta.url), "utf8");
const native = name => read("native/LibManor/" + name + ".cs");
const search = native("SearchPage");
const model = native("LibrarySearch");
const locations = search.slice(search.indexOf("private SearchHit[] SearchLocations"), search.indexOf("private void DestinationLoaded"));

test("each supported React import shortcut has the same searchable terms and a real WinUI anchor", () => {
  const index = read("src/appSearchIndex.ts");
  const anchors = ["ImportView", "ImportProducts", "ImportManagement", "ExtensionPanel"].map(native).join("\n");
  const rows = [...model.matchAll(/\("(import-[\w-]+)", "([^"]+)", "([^"]+)", "([^"]+)"\)/g)];
  const targets = new Map(rows.map(([, key, ...values]) => [key, values.join(" ")]));
  const entries = index.split("\n").filter(line => line.includes('key: "import:') && !line.includes('requires: "builtinBrowser"'));
  assert.ok(entries.length > 0);
  assert.equal(rows.length, entries.length);
  for (const line of entries) {
    const [, title, aliases, key] = line.match(/title: "([^"]+)".*keywords: (\[.*?\]).*target: "([^"]+)"/);
    const row = targets.get(key);
    assert.ok(row && anchors.includes('"' + key + '"'), key);
    for (const term of [title, ...JSON.parse(aliases)].flatMap(value => value.split(/\s+/)))
      assert.ok(row.includes(term), key + " → " + term);
  }
  assert.match(locations, /if \(client.Host != null\)\s*\{\s*foreach .*LibrarySearch.ImportLocations\)\s*Location\(title, path, keywords, \(\) => Navigate\(new\(Screen.Import, key\)\),\s*key == "import-pairing-code" \? "extension" : null\)/);
  assert.doesNotMatch(locations, /Walk\(|ClassifyLive\(|ToggleRouting\(|ReadOrders\(|showPrices|\.Send\(/);
});

test("search shortcuts select existing purchase and log tabs and expose filters without changing orders", () => {
  assert.match(locations, /"アバター別".*Navigate\(new\(Screen.Purchases, "summary"\)\)/);
  assert.match(locations, /"購入履歴の検索と絞り込み"[^;]*Navigate\(new\(Screen.Purchases\), \(\) => orders.FiltersOpen = true\)/);
  assert.match(locations, /"分類記録", "ログ"[^;]*Navigate\(new\(Screen.Log\)\)/);
  assert.match(locations, /"アセット更新", "ログ"[^;]*OpenAssetLog/);
  assert.match(native("Routes"), /orders.Summary = route.Key == "summary"/);
  assert.match(native("AssetChecks"), /OpenAssetLog\(\) => Navigate\(new\(Screen.Log, "updates"\)\)/);
});

test("purchase and log destinations have their own searchable React aliases and one-shot routes", () => {
  const index = read("src/appSearchIndex.ts");
  for (const [section, screen, keys] of [
    ["purchases", "Purchases", ["read", "prices", "labels"]],
    ["log", "Log", ["unresolved", "asset-pending", "asset-history"]],
  ]) {
    for (const key of keys) {
      const entry = index.split("\n").find(line => line.includes('key: "' + section + ":" + key + '"'));
      const [, title, keywords] = entry.match(/title: "([^"]+)".*keywords: (\[.*?\])/);
      const row = locations.split('Location("' + title + '",')[1]?.split(";")[0];
      assert.ok(row?.includes('Navigate(new(Screen.' + screen + ', "' + key + '"))'), title);
      for (const word of JSON.parse(keywords)) assert.ok(row.includes(word), word);
    }
  }
});

test("the history overview follows the trial switch and reads state without starting a recording", () => {
  const rail = native("Navigation");
  const page = native("HistoryOverview");
  assert.match(rail, /if \(IsTrial && client.Host != null && state.TrialHistoryEnabled\)\s*Entry\("改変履歴"/);
  assert.match(locations, /if \(IsTrial && state.TrialHistoryEnabled\)\s*Location\("改変履歴"[^;]*new\(Screen.History\)/);
  assert.match(native("Routes"), /Screen.History when IsTrial && client.Host != null => HistoryOverview\(\)/);
  assert.match(page, /"historyWork", \["action"\] = "overview"[^]*?if \(!Active\(\)\) return;[^]*?HistoryRows\(state.Projects, info\)/);
  assert.match(page, /host.HistoryChanged \+= Changed;[^]*?host.HistoryChanged -= Changed/);
  assert.match(page, /row.CanOpen[^]*?Active\(\) \? OpenTrialHistory\(project.Id\)/);
  assert.doesNotMatch(page, /\["action"\] = "(enable|capture|start|relink|restore)"|\.First\(.*\.Name/);
});

test("the history overview confirms a new folder and only hands off the verified live project ID", () => {
  const page = native("HistoryOverview");
  const folder = page.slice(page.indexOf("async Task OpenFolder("), page.indexOf("async Task Toggle("));
  assert.match(folder, /LocalImportPath\(input\)[^]*?HistoryFolder\(state.Projects, path\)[^]*?OpenTrialHistory\(existing.Id\);\s*return;/);
  assert.match(folder, /await ConfirmLive\([^]*?!Current\(\)[^]*?"projectAdd"[^]*?await UpdateProjects\(listing\)[^]*?route != source[^]*?HistoryFolder\(workspace.State.Projects, path\)[^]*?OpenTrialHistory\(added.Id\)/);
  assert.doesNotMatch(folder, /historyWork|projectOpen|\.First\(|"start"/);
  assert.match(page, /summary.History is uint history && summary.Backups is uint backups[^]*?履歴件数を確認できません/);
  assert.match(page, /summary.Unresolved is > 0[^]*?導入の完了を確認できない記録/);
  assert.match(page, /if \(!await ConfirmLive\([^]*?if \(!active\(\)\) return;[^]*?"status"[^]*?summary.Matches\(latest, pause\)[^]*?"pause" : "resumeRecording", \["confirmed"\] = true/);
});

test("search offers the eight settings sections only when present and uses the existing section route", () => {
  const settings = native("SettingsPage");
  const categories = [...model.matchAll(/^\s*\["([^"]+)"\] = "/gm)].map(match => match[1]);
  assert.equal(categories.length, 8);
  for (const category of categories) assert.ok(settings.includes('("' + category + '", "\\u'), category);
  assert.match(locations, /foreach \(var setting in SettingIndex\(\)\)[^]*categories.Add\(category\)[^]*Navigate\(new\(Screen.Settings, category\)\)/);
});

test("the React panel labels and aliases open the existing Files and Sets tabs", () => {
  const reference = read("src/appSearchIndex.ts");
  for (const tab of ["Files", "Sets"]) {
    const source = reference.split("\n").find(line => line.includes('key: "panel:' + tab.toLowerCase() + '"'));
    const [, title, keywords] = source.match(/title: "([^"]+)".*keywords: (\[.*?\])/);
    const aliases = locations.split("Panel." + tab + ' => "')[1].split('"')[0];
    for (const term of [title, ...JSON.parse(keywords)]) assert.ok(aliases.includes(term), term);
  }
  assert.match(locations, /Location\(TabName\(tab\), "右パネル", tab switch[^]*?\(\) => OpenPanel\(tab\)\)/);
});

test("both search surfaces retain supported React category aliases and the former App info and data links", () => {
  const reference = read("src/appSearchIndex.ts");
  const categories = [...reference.matchAll(/"settings-[\w-]+": \{ title: "([^"]+)", keywords: (\[.*?\])/g)];
  assert.equal(categories.length, 8);
  for (const [, title, keywords] of categories) {
    const key = title === "BOOTH の読み込み方" ? "BOOTH" : title;
    const terms = model.split('["' + key + '"] = "')[1].split('"')[0];
    for (const word of JSON.parse(keywords)) {
      if (key === "BOOTH" && /内蔵ブラウザ|両方/.test(word)) continue;
      assert.ok(terms.includes(word), title + " → " + word);
    }
  }
  const row = (file, key) => native(file).split('("' + key + '", "')[1].split(";")[0];
  const rows = [
    ["catalog", row("SettingsPage", "catalog")],
    ["help", row("SettingsPage", "setup") + row("SettingsPage", "guide")],
    ["version", row("AboutSettings", "version") + row("AboutSettings", "extension-version")],
  ];
  for (const [key, body] of rows) {
    const source = reference.split("\n").find(line => line.includes('", "settings-' + key + '",'));
    const aliases = JSON.parse(source.match(/, (\[.*?\])/)[1]);
    for (const word of aliases) assert.ok(body.includes(word), key + " → " + word);
  }
  assert.match(row("SettingsPage", "setup"), /初回セットアップ/);
  assert.match(row("AboutSettings", "version"), /バージョン情報/);
});

test("global settings hits match the category heading and status badges without activating a command", () => {
  const settings = native("SettingsPage");
  assert.match(settings, /query.Matches\([^)]*\{s.Command\} \{s.Badge\}/);
  for (const label of ["既定のブラウザ", "常時有効", "推奨"]) assert.ok(settings.includes('Badge: "' + label + '"'));
  assert.match(locations, /var heading = category == "BOOTH" \? "BOOTH の読み込み方" : category;/);
  assert.match(locations, /Location\(setting.Title, \$"設定 › \{heading\}",[^;]*\{setting.Command\} \{setting.Badge\}",\s*\(\) => Navigate\(new\(Screen.Settings, setting.Key\)\), setting.Parent\)/);
  assert.doesNotMatch(locations, /setting\.(Run|Write)|RunSetup\(|EditorSettings\(/);
});

test("global search explains hidden controls on visible rows only, without assuming unavailable status means off", () => {
  const hints = search.split("private sealed class SearchAvailability")[1].split("private SearchHit[] SearchLocations")[0];
  assert.match(locations, /new SearchAvailability\(this\)[^]*view == searchView && route.Kind == Screen.Search && ReferenceEquals\(state, workspace.State\)[^]*SearchLocation\(title, path, parent, availability, Current\)/);
  assert.match(hints, /TryGetProperty\("enabled", out var enabled\) \? enabled.GetBoolean\(\) : null;[^]*catch \(Exception\) \{ return null; \}/);
  assert.match(hints, /row.Loaded \+= async[^]*if \(!Active\(\)\) return;[^]*if \(!page.ExtensionEnabled\) show\("拡張機能の受信を開始すると表示されます。"\);[^]*return;[^]*Enabled\(operation\)[^]*if \(await status != false \|\| !Active\(\)\) return;/);
  assert.match(hints, /availability.Describe\(row, parent, current, hint =>[^]*where.TextWrapping = TextWrapping.Wrap[^]*where.Text = .*hint[^]*AutomationProperties.SetHelpText\(row, where.Text\)[^]*ToolTipService.SetToolTip\(row/);
  assert.doesNotMatch(hints, /StartReceiver|mcpSettings|editorEnable|editorDrafts|agentConfig|mcpRenew|editorRenew|Navigate\(/);
});

test("global search matches the project list path only after live detection", () => {
  assert.match(search, /source.Host != null && projectSource == source && Path.IsPathFullyQualified\(project.ProjectFolder\)\s*\? search.Terms.All\(ProjectBrowseModel.Index\(project, Destinations.Avatars\).Contains\)\s*: search.Matches/);
  assert.match(native("ProjectBrowseModel"), /string path = p.ProjectFolder/);
});
