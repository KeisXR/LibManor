import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const settings = read("UnityEditorSettings");
const picker = read("LiveProjects").split("private async Task<bool> SelectUnityEditor()")[1].split("private sealed class ContentsOptions")[0];

test("Unity settings show the current executable, discovery sources and Hub search locations", () => {
  assert.match(read("SettingsPage"), /setting.Key == "unity-editor"\) return UnityEditorSettings\(setting, out action, link\?\.Key\)/);
  assert.match(read("LibrarySearch"), /"unity-detect", "unity-editor", "Unity を探す", "[^"]*Unity\.exe[^"]*再検出/);
  assert.match(settings, /shortcut == "unity-detect" \? detect : select/);
  assert.match(settings, /"hub" => "Unity Hub", "folder" => "インストール先", "manual" => "手動で指定"/);
  assert.match(settings, /バージョン不明/);
  assert.match(settings, /path.Text = [^\n]*保存した Unity が見つかりません[^\n]*next.SelectedPath/);
  assert.match(settings, /next.Editors.Length:N0[^]*status.Rows\("searched"\)[^]*!status.Flag\("hubFound"\)/);
});

test("initial discovery and re-detection are read only, scoped to the visible page and host", () => {
  const detect = settings.split("async Task Detect()")[1].split("void Save(")[0];
  assert.match(settings, /bool Active\(\) => body.IsLoaded && client.Host == owner/);
  assert.match(detect, /if \(pending \|\| !Active\(\)\) return;[^]*\["op"\] = "editors"[^]*Active\(\) && request == revision\) Draw\(status, false\)/);
  assert.match(detect, /catch \(Exception\)[^]*再検出[^]*finally[^]*pending = false; Enable\(\)/);
  assert.doesNotMatch(detect, /SaveUnityEditor|BrowseUnityEditor|DetectProjects|Refresh\(/);
  assert.match(settings, /detect.Click \+= [^;]*await Detect\(\);[^]*body.Loaded \+= [^;]*await Detect\(\);[^]*body.Unloaded \+= [^]*revision\+\+/);
});

test("a missing editor is distinct from unset and a failed save leaves the previous selection visible", () => {
  assert.match(settings, /PathAt\(int index\) => index == 0 \? "" : Editors\[index - 1\]/);
  assert.match(settings, /SelectedPath.Length == 0\) return 0;[^]*status.Flag\("selectedMissing"\)\) return -1;[^]*StringComparison.OrdinalIgnoreCase/);
  assert.match(settings, /if \(rendering \|\| choices == null \|\| select.SelectedIndex < 0\) return;[^]*select.SelectedIndex = choices.SelectedIndex;[^]*Save\(choices.PathAt\(index\)\)/);
  assert.match(settings, /!string.IsNullOrWhiteSpace\(manual.Text\)\) Save\(manual.Text.Trim\(\)\)/);
  assert.match(settings, /SaveUnityEditor\(owner, target\);[^]*projectSource = null;[^]*Active\(\) && request == revision\) Draw\(status, true\)/);
  assert.match(picker, /choices.SelectedIndex,[^]*choices.SelectedIndex < 0[^]*choices.PathAt\(index\)/);
});

test("both entry points allow browsing without saving on cancellation or bypassing the host", () => {
  assert.match(settings, /new FileOpenPicker\(\)[^]*FileTypeFilter.Add\("\.exe"\)[^]*InitializeWithWindow.Initialize\(picker, pickerOwner\)[^]*PickSingleFileAsync\(\)/);
  assert.match(settings, /string.IsNullOrWhiteSpace\(chosen\) \? null : chosen;[^]*catch \(OperationCanceledException\) \{ return null; \}/);
  assert.match(settings, /chosen \?\? await BrowseUnityEditor\(\);[^]*if \(target == null \|\| !Active\(\) \|\| request != revision\) return;[^]*await SaveUnityEditor\(owner, target\)/);
  assert.match(picker, /参照…（Unity.exe）[^]*パスを指定[^]*await BrowseUnityEditor\(\) is not \{ Length: > 0 \} selected\) return false;[^]*client.Host != owner\) return false;[^]*await SaveUnityEditor\(owner, path\)/);
  assert.match(settings, /owner.Send\(new JsonObject \{ \["op"\] = "editor", \["path"\] = path \}\)/);
  assert.doesNotMatch(settings + picker, /Process\.Start|Launcher\.|File\.(Write|Move|Delete|Copy)|\["op"\] = "launch"/);
});
