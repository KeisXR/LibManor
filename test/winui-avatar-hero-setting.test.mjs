import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const react = read("src/avatarHero.ts");
const page = read("native/LibManor/SettingsPage.cs");
const row = page.slice(page.indexOf("private Border AvatarHeroSetting("), page.indexOf("private Setting[] SettingIndex("));

test("the three WinUI radio options use the React sizes, labels and per-option help", () => {
  const choices = Array.from(react.matchAll(/\{ value: "(small|large|off)", label: "([^"]+)", help: "([^"]+)" \}/g),
    ([, value, label, help]) => [value === "off" ? 0 : Number(react.match(new RegExp(value + ": (\\d+),"))[1]), label, help]);
  assert.equal(choices.length, 3);
  assert.deepEqual(Array.from(row.matchAll(/\((\d+), "([^"]+)", "([^"]+)"\)/g),
    ([, height, label, help]) => [Number(height), label, help]), choices);
  assert.match(row, /Math.Max\(0, Array.FindIndex\(sizes, size => size.Height == prefs.AvatarHeroHeight\)\)/);
  assert.match(row, /new RadioButton [\s\S]*GroupName = setting.Key[\s\S]*IsChecked = index == selected/);
  assert.match(row, /InspectorNote\(sizes\[selected\].Help\)[\s\S]*SetHelpText\(option, help\)[\s\S]*selected = index;\s*description.Text = help/);
});

test("search focuses the checked size, arrows cycle and failed writes restore the previous option", () => {
  const aliases = read("src/appSearchIndex.ts").match(/"settings-avatar-hero", "[^"]+", (\[[^\]]+\])/);
  for (const alias of JSON.parse(aliases[1])) assert.ok(page.slice(0, page.indexOf("private Border AvatarHeroSetting(")).includes(alias));
  assert.match(page, /setting.Key == "hero"\) return AvatarHeroSetting\(setting, out action, heroGuideOpen,[\s\S]*control.Focus\(FocusState.Keyboard\)/);
  assert.match(row, /action = options\[selected\]/);
  assert.match(row, /VirtualKey.Left or VirtualKey.Up => -1,[\s\S]*VirtualKey.Right or VirtualKey.Down => 1,[\s\S]*% options.Count\].IsChecked = true;\s*options\[selected\].Focus\(FocusState.Keyboard\)/);
  assert.match(row, /!option.IsLoaded \|\| index == selected\) return;\s*prefs.AvatarHeroHeight = height;\s*if \(!TrySavePreferences\(\)\)[\s\S]*prefs.AvatarHeroHeight = sizes\[selected\].Height;\s*options\[selected\].IsChecked = true;\s*return;/);
  assert.doesNotMatch(row, /Host.Send|OpenFile|ChangePicture/);
});

test("the checked size is one Tab stop and the next control is the guide, even after changing the size", () => {
  assert.match(read("src/pages/SettingsPage.tsx"), /type="radio"\s*name="avatar-hero"[\s\S]*?id="settings-avatar-hero-about"/);
  assert.match(row, /IsChecked = index == selected, IsTabStop = index == selected/);
  assert.match(row, /!TrySavePreferences\(\)[\s\S]*?options\[selected\].IsChecked = true;\s*return;\s*}\s*option.IsTabStop = true;\s*options\[selected\].IsTabStop = false;\s*selected = index;/);
  assert.match(row, /options\[selected\].Focus\(FocusState.Keyboard\)[\s\S]*?LibraryPages.Band\(copy, choices, 600\)[\s\S]*?body.Children.Add\(guide\)/);
});

test("category and search changes remember the guide only for the current settings page", () => {
  assert.match(read("src/pages/SettingsPage.tsx"), /const isHidden = .*searching \|\| activeCategory !== id;[\s\S]*?hidden=\{isHidden\("settings-general"\)\}[\s\S]*?id="settings-avatar-hero-about"/);
  assert.match(page, /private bool heroGuideOpen;\s*private FrameworkElement PreferencesPage\(\)[\s\S]*?Border SettingRow[\s\S]*?AvatarHeroSetting\(setting, out action, heroGuideOpen, open => heroGuideOpen = open\)/);
  assert.match(row, /IsExpanded = guideOpen[\s\S]*?RegisterPropertyChangedCallback\(Expander.IsExpandedProperty,[\s\S]*?rememberGuide\(\(\(Expander\)sender\).IsExpanded\)/);
  assert.doesNotMatch(row, /prefs\.\w*Guide|guide\.(?:Focus|StartBringIntoView)\(/);
});

test("the collapsible guide uses the hero renderer’s low-resolution threshold and responsive height rules", () => {
  const layout = read("native/LibManor/AvatarHeroLayout.cs");
  const [, width, height] = react.match(/AVATAR_HERO_BASE = \{ width: (\d+), height: (\d+)/);
  assert.ok(row.includes("横 " + width + " × 縦 " + height));
  assert.ok(layout.includes("LowResolutionWidth = " + react.match(/AVATAR_HERO_LOW_RES_WIDTH = (\d+)/)[1]));
  assert.match(row, /if \(client.Host != null\)[^;]*画像を変更できます。/);
  assert.match(row, /AvatarHeroLayout.LowResolutionWidth[\s\S]*「小」と「大」が同じ高さ[\s\S]*new Expander \{ Header = "見出し画像について", Content = about/);
  assert.match(layout, /double height = low \?.*narrow \? 220 : size == 400 \? 400 : 320/);
});
