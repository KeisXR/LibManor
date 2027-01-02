import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const source = read("native/LibManor/SetupStorage.cs");
const react = read("src/pages/SetupWizard.tsx");
const step = react.slice(react.indexOf('{step === "storage" &&'), react.indexOf('{step === "security" &&'));
const [draft, commit] = source.split("return async () =>");

test("setup storage keeps the React folder and routing choices in order and stages changes until Next", () => {
  const labels = /ライブラリのフォルダ|フォルダを選ぶ|ライブラリへ自動整理する|ダウンロード先に置いたままにする/g;
  const unique = text => [...new Set(text.match(labels))];
  assert.equal(unique(step).length, 4);
  assert.deepEqual(unique(draft), unique(step));
  assert.match(draft, /IsReadOnly = true[\s\S]*PickImportPath\(true\)[\s\S]*LocalImportPath\(path\)/);
  assert.doesNotMatch(draft, /\.Send\(|ScanLibraryFolder|ShowAsync|ConfirmLive|ToggleRouting/);
  assert.match(draft, /enableNext\(Ready\(\)\)/);
  assert.match(commit, /if \(!Ready\(\)\) return false/);
});

test("a new folder needs a fresh opt-in and a stopped receiver never gets a routing write", () => {
  assert.match(draft, /move\.IsEnabled = listening && folder\.Text\.Length > 0/);
  assert.match(draft, /keep\.IsEnabled = listening/);
  assert.match(draft, /folder\.Text = selected;[\s\S]*move\.IsChecked = !listening && routing && selected == savedFolder/);
  assert.match(commit, /current\.Text\("folder"\) != savedFolder[\s\S]*current\.Flag\("routeDownloads"\) != routing[\s\S]*current\.Flag\("listening"\) != listening[\s\S]*throw new InvalidOperationException/);
  assert.match(commit, /target\.Length > 0 && target != savedFolder[\s\S]*"folder", \["path"\] = target[\s\S]*saved\.Flag\("routeDisabled"\)/);
  assert.match(commit, /listening && enable != routing[\s\S]*"routeDownloads", \["folder"\] = target[\s\S]*\["confirmed"\] = enable/);
  assert.match(commit, /scanPending = current\.Number\("products"\) > 0[\s\S]*if \(scanPending\)[\s\S]*await ScanLibraryFolder\(false\)/);
});
