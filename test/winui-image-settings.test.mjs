// UI contracts only. No image files, real library or network are needed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const page = read("native/LibManor/SettingsPage.cs");
const control = read("native/LibManor/AdultImageSettings.cs");
const react = read("src/pages/SettingsPage.tsx");
const search = read("src/appSearchIndex.ts");

function ordered(text, ...parts) {
  let start = 0;
  for (const part of parts) {
    const index = text.indexOf(part, start);
    assert.notEqual(index, -1, part);
    start = index + part.length;
  }
}

test("the live library places the React image setting before the avatar hero in General / Design", () => {
  const row = react.match(/id="settings-adult-images"\s+label="([^"]+)"\s+help="([^"]+)"/);
  assert.ok(row);
  ordered(react, 'id="settings-design"', row[0], 'id="settings-avatar-hero"');
  ordered(page, "IEnumerable<Setting> DesignSettings()", "if (client.Host != null)",
    'yield return new("adult-images", "一般"', row[1], row[2], 'yield return new("hero", "一般"',
    "Setting[] SettingIndex()", ".. StartupSettings()", ".. DesignSettings()");
  ordered(page, 'setting.Key == "adult-images"', "AdultImageSwitch(setting)",
    'AutomationProperties.SetName(action, setting.Key is "setup" or "guide" or "trial-transfer-export" or "trial-transfer"',
    '? setting.Command! : setting.Title)',
    '"adult-images" => "デザイン"', '"hero" when client.Host == null => "デザイン"');
  assert.equal(page.match(/new\("adult-images",/g)?.length, 1);
});

test("settings search and global search use the React aliases and jump to the same switch", () => {
  const keywords = search.match(/"settings-adult-images", "[^"]+", (\[[^\]]+\])/);
  assert.ok(keywords);
  const entry = page.slice(page.indexOf('new("adult-images"'), page.indexOf('new("hero"'));
  for (const alias of JSON.parse(keywords[1])) assert.ok(entry.includes(alias), alias);
  ordered(page, "var entries = SettingIndex()", "s.Key == (route.Key", "setting.Key != target?.Key",
    "control.Focus(FocusState.Keyboard)", "hits = entries.Where", "{s.Keywords}", "Select(hit.Category, hit)");
  ordered(read("native/LibManor/SearchPage.cs"),
    "foreach (var setting in SettingIndex())", "{setting.Keywords}", "Navigate(new(Screen.Settings, setting.Key))");
});

test("enabling requires affirmative age confirmation on the same host and live setting", () => {
  const live = read("native/LibManor/LiveLibrary.cs");
  ordered(live, "Task<bool> ConfirmLive(", "Prompt(title, body, accept, true)", "ContentDialogResult.Primary");
  assert.match(read("native/LibManor/Menus.cs"), /DefaultButton = destructive \? ContentDialogButton.Close/);
  ordered(control, "var state = workspace.State", "var host = Host", "IsOn = state.ShowAdultImages",
    "toggle.IsLoaded && client.Host == host && workspace.State == state", "toggle.Toggled",
    "if (enabled == state.ShowAdultImages) return", "toggle.IsOn = state.ShowAdultImages", "if (!Current()) return",
    "LiveWork(", "toggle.IsEnabled = false", 'confirmed = enabled && await ConfirmLive("18歳以上ですか？"',
    "18歳以上で、年齢制限のある商品の画像を表示する場合のみ", "if ((enabled && !confirmed) || !Current()) return",
    "await SaveAdultImages(host, state, enabled, confirmed)", "finally", "toggle.IsOn = state.ShowAdultImages",
    "toggle.IsEnabled = true");
  assert.doesNotMatch(control, /SavePreferences\(|ShowAdultImages\s*=\s*true|\["confirmed"\]\s*=\s*true/);
});

test("opt-out immediately drops the preview and restricted asset and world thumbnails before saving", () => {
  ordered(control, "if (!enabled)", "state.ShowAdultImages = false", "toggle.IsOn = false",
    "ClearLargePreview()", "state.Items.Concat(state.Worlds)", "if (item.IsAdult) item.Thumbnail = null",
    "DrawPanel()", "await SaveAdultImages(");
  assert.doesNotMatch(control, /File\.|Directory\.|PreviewAsync\(|\.Thumbnail = (?!null)/);
});

test("a missing or unexpected reply causes a fresh snapshot and never a duplicate write", () => {
  ordered(control, "await host.Send(new JsonObject", '["op"] = "adultImages"', '["enabled"] = enabled',
    '["confirmed"] = confirmed', "JsonValueKind.True or JsonValueKind.False", "saved.GetBoolean() != enabled",
    "state.ShowAdultImages = enabled", "catch (Exception error) { failure = error; }", "if (client.Host != host) return",
    "await ReloadLive()", "再読み込みするまで年齢制限のある画像を非表示", "workspace.State.ShowAdultImages != enabled");
  assert.equal(control.match(/\.Send\(/g)?.length, 1);
  assert.equal(control.match(/await ReloadLive\(\)/g)?.length, 1);
});
