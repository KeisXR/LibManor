import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const react = read("src/pages/SetupWizard.tsx");
const setup = read("native/LibManor/SetupBackground.cs");
const settings = read("native/LibManor/StartupSettings.cs");

test("setup keeps the two React startup choices and only restores them for active background mode", () => {
  for (const label of ["バックグラウンドで続ける", "アプリを終了する", "自動起動する", "自動起動しない"])
    assert.ok(react.includes(label) && setup.includes(label), label);
  assert.match(react, /if \(value.backgroundMode\)[\s\S]*setLoginChoice\(value.launchAtLogin/);
  assert.match(setup, /if \(presence.Background\)[\s\S]*keep.IsChecked = true;[\s\S]*LoginEntry.Current \? start : skip/);
  assert.match(setup, /start.IsEnabled = canRegister && keep.IsChecked == true/);
  assert.match(setup, /if \(quit.IsChecked == true && canRegister\) skip.IsChecked = true/);
  assert.match(setup, /enableNext\(Complete\(\)\)/);
});

test("back and later cannot write startup choices, and Finish rechecks the registration before applying changes", () => {
  const apply = setup.indexOf("return () =>");
  assert.ok(apply > 0);
  assert.doesNotMatch(setup.slice(0, apply), /ApplyStartup|WindowsLogin.Change|SetBackground|TrySavePreferences/);
  assert.match(setup.slice(apply), /if \(!Complete\(\)\)[\s\S]*WindowsLogin.Read\(\) != entry[\s\S]*changeLogin = canRegister[\s\S]*ApplyStartup\(background, changeLogin \? login : null\)/);
  assert.match(setup, /canRegister = entry is LoginEntry.Current or LoginEntry.Missing/);
  assert.match(settings, /LoginEntry.Current && !WindowsLogin.Change\(false\)/);
  assert.match(settings, /if \(!TrySavePreferences\(\)\)[\s\S]*prefs.BackgroundMode = previous;[\s\S]*if \(starting\) presence.SetBackground\(false\)/);
  assert.match(settings, /finally \{ StartupChanged\?\.Invoke\(\); \}/);
});
