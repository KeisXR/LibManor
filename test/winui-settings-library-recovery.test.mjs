import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const page = read("native/LibManor/SettingsPage.cs");
const status = read("native/LibManor/SettingsLibraryStatus.cs");
const load = status.slice(status.indexOf("internal async Task Read()"));

test("folder rows use inline paths and suppress commits during IME and on cancelled input", () => {
  assert.match(status, /ImportRow\(field, ImportButtons\(apply, browse, clear\)/);
  assert.match(status, /field.PreviewKeyDown[^]*?if \(input.Composing\) return;[^]*?VirtualKey.Enter[^]*?Commit\(\);[^]*?VirtualKey.Escape[^]*?draft.Reset\(draft.Saved\)/);
  assert.match(status, /if \(!remote\) field.LostFocus[^]*?GetFocusedElement[^]*?focus != row[^]*?if \(focus == null\) Commit/);
  assert.match(status, /remote && target.Length == 0 && !await page.ConfirmLive/);
  assert.match(status, /!remote && IsTrial && Routing.IsOn && !await page.ConfirmLive/);
  assert.match(status, /current.Text\(remote \? "remote" : "folder"\) != draft.Saved[^]*?await Read\(\);[^]*?throw new InvalidOperationException/);
  assert.match(status, /await page.SaveRemotePath\(draft.Saved, target, draft\)/);
  assert.match(status, /field.TextWrapping = TextWrapping.Wrap/);
  assert.match(page, /activeSettingsCategory is not \("対応表" or "ライブラリ"\)/);
  assert.match(read("native/LibManor/LiveLibrary.cs"), /\["op"\] = "remote"[^]*?\["previous"\] = previous, \["confirmed"\] = true[^]*?fileSessions.Remove\(owner\)/);
  assert.match(status, /\["op"\] = "folder"[^]*?draft.Reset\(target\);[^]*?page.ScanLibraryFolder\(false, saved.Flag\("routeDisabled"\)\)/);
  assert.match(read("native/LibManor/Routes.cs"), /if \(next.Kind != Screen.Settings\)\s*\{\s*folderDrafts = null;\s*heroGuideOpen = false/);
});

test("the library, remote folder and automatic filing settings share one read per visit", () => {
  const rows = page.slice(page.indexOf('else if (setting.Key == "library")'), page.indexOf('else if (setting.Key == "trial-url"'));
  assert.match(rows, /status.Editor\(status.Folder[\s\S]*status.Retry[\s\S]*status.Editor\(status.Remote[\s\S]*status.Routing/);
  assert.equal(rows.match(/libraryStatus \?\?= new SettingsLibraryStatus\(this\)/g)?.length, 3);
  assert.doesNotMatch(rows, /Request\("status"\)|\.Loaded \+=/);
  assert.match(status, /Folder.Loaded \+= async .*await Read\(\)/);
  assert.equal(load.match(/host.Send\(/g)?.length, 1);
  assert.match(load, /\["op"\] = "status"/);
  for (const key of ["folder", "remote", "routeDownloads", "listening"])
    assert.ok(load.includes('GetProperty("' + key + '")'));
});

test("the React read deadline bounds both queued and in-flight requests without replaying a write", () => {
  const seconds = Number(read("src/ipcRecovery.ts").match(/READ_TIMEOUT_MS = (\d+)/)[1]) / 1000;
  assert.ok(load.includes("new CancellationTokenSource(TimeSpan.FromSeconds(" + seconds + "))"));
  assert.match(load, /host.Send\([^;]*deadline.Token\)\s*\.WaitAsync\(deadline.Token\)/);
  assert.ok(read("src/pages/SettingsPage.tsx").includes("もう一度読み込む"));
  assert.match(status, /Content = "もう一度読み込む", Visibility = Visibility.Collapsed/);
  assert.match(status, /Retry.Click \+= async [^}]*if \(pending == null\) await Read\(\)/);
  assert.match(load, /Retry.IsEnabled = Routing.IsEnabled = false[\s\S]*Retry.Visibility = Visibility.Collapsed[\s\S]*catch \(Exception\)[\s\S]*Retry.IsEnabled = true;\s*Retry.Visibility = Visibility.Visible/);
  assert.doesNotMatch(load, /ToggleRouting|LibraryFolder|SetRemoteFolder|LiveWork|ReloadLive|\.Message|Refresh\(/);
});

test("switching category, searching or unloading invalidates a delayed reply and its error", () => {
  assert.match(page, /void PageHeader\(bool searching\)[\s\S]*?libraryStatus\?\.CancelRead\(\);\s*libraryStatus = null;\s*content.Children.Clear\(\)/);
  assert.match(status, /Folder.IsLoaded && page.route.Kind == Screen.Settings &&\s*page.client == owner && owner.Host == host/);
  assert.match(status, /Folder.Unloaded \+= .*CancelRead\(\)/);
  assert.match(status, /var prior = pending;\s*pending = null;\s*prior\?\.Cancel\(\)/);
  assert.match(load, /pending == deadline && Active[\s\S]*if \(!Current\(\)\) return;\s*deadline.Token.ThrowIfCancellationRequested\(\)/);
  assert.match(load, /catch \(Exception\)\s*\{\s*if \(!Current\(\)\) return;[\s\S]*if \(pending == deadline\) pending = null/);
});

test("rendering the routing switch cannot trigger the confirmation or alter settings", () => {
  assert.match(status, /rendering = true;\s*try \{ Routing.IsOn = value; \}\s*finally \{ rendering = false; \}/);
  assert.match(status, /if \(rendering \|\| !Active \|\| !Routing.IsEnabled\) return;[\s\S]*DisplayRouting\(!requested\);[\s\S]*page.Request\("status"\);\s*if \(!Active\) return;\s*if \(status.Flag\("routeDownloads"\) != requested\) await page.ToggleRouting\(status\);/);
  assert.match(load, /DisplayRouting\(enabled\);\s*Routing.IsEnabled = listening && \(enabled \|\| !string.IsNullOrEmpty\(folder\)\)/);
});
