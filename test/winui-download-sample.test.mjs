import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const samples = read("native/tests/TransferSamples.cs");
const replay = samples.slice(samples.indexOf("private DownloadEntry? InterruptedCape()"),
  samples.indexOf("private void TransferSamples("));

test("only the offline smoke build can replay the interrupted Cape Lite fixture", () => {
  const project = read("native/LibManor/LibManor.csproj");
  const fixture = read("native/tests/avatar-hero.mjs");
  assert.match(project, /<ItemGroup Condition="'\$\(LibManorTrialSmoke\)' == 'true' and '\$\(LibManorTrial\)' == 'true'">[^]*?TransferSamples\.cs/);
  assert.match(samples, /^#if LIBMANOR_TRIAL_SMOKE\b[^]*#endif\s*$/);
  assert.match(replay, /Listening: false[^]*DesktopHost\.TrialDirectory, "uno-live\.downloads\.json"/);
  assert.match(replay, /d\.Previous && d\.Id == "999220011"[^]*"650221"[^]*DownloadOutcome\.Done[^]*"650222"[^]*DownloadOutcome\.Interrupted/);
  assert.match(fixture, /if \(values\["interrupted-download"\]\) history\[1\]\.state = "Interrupted"/);
  for (const value of ["Cape_Lite.zip", "軽量版", "650222"]) {
    assert.ok(fixture.includes(value) && replay.includes(value), value);
  }
  assert.match(replay, /Target\.Resolve\(files, out var file\) != DownloadMatch\.Available[^]*sample\.Bind\(file\)/);
  assert.deepEqual([...replay.matchAll(/\bRequest\("([^"]+)"/g)].map(m => m[1]), ["files"]);
  assert.doesNotMatch(replay, /Host\.Send|BeginDownload\(|FinishDownload\(|DownloadSelectedFile|RecoverDownload|OpenBoothProduct/);
});

test("partial progress keeps the active attempt's previous counts through the host pipe", () => {
  const host = read("native/LibManor/DesktopHost.cs");
  const live = read("native/LibManor/LiveLibrary.cs");
  assert.match(host, /DownloadProgress\?\.Invoke\(download.Text\("phase"\), DownloadBytes.Read\(download, "received"\),\s*DownloadBytes.Read\(download, "total"\)/);
  assert.match(live, /DownloadOutcome.Moving && phase != "moving"\) return;[\s\S]*?new DownloadBytes\(entry.Received, entry.Total\).Apply\(phase, reportedReceived, reportedTotal\)[\s\S]*?SetDownloadProgress\(entry, phase, message, received, total\)/);
  assert.match(replay, /step % 4 == 3 \? null[\s\S]*?step == 1 \? total : null/);
});

test("a late registration rechecks the exact edition locally without requesting another download", () => {
  const live = read("native/LibManor/LiveLibrary.cs");
  const recovery = read("native/LibManor/DownloadRecovery.cs");
  const check = recovery.slice(recovery.indexOf("void ScheduleDownloadCheck"), recovery.indexOf("void RestoreDownloads"));
  for (const event of ["ConnectionChanged", "Changed"]) {
    const callback = live.split("host." + event + " +=")[1].split("});")[0];
    assert.match(callback, /if \(client.Host != host\) return;[\s\S]*ScheduleDownloadCheck\(\)/);
  }
  assert.match(check, /checkingDownloads \|\| busy \|\| checkingAssets/);
  assert.match(check, /owner == client && revision == downloadRevision[\s\S]*?refreshDownloads\(\);[\s\S]*?ResolveDownloads\([\s\S]*?failedOnly: true/);
  assert.match(check, /owner.LoadAsync\(\)[\s\S]*?page != route[\s\S]*?ReferenceEquals\(previous, workspace.State\)[\s\S]*?workspace.Update\(state\)/);
  assert.doesNotMatch(check, /Host.Send|RecoverDownload\(|DownloadSelectedFile\(|BeginDownload\(/);
  assert.match(samples, /InterruptedCape\(\) != interrupted\) return;[\s\S]*?Target.DownloadId == "650221"[\s\S]*?placed.Outcome = DownloadOutcome.Connection;[\s\S]*?ScheduleDownloadCheck\(\)/);
});

test("the replay uses the live event handler and restores the journal entry on exit", () => {
  const live = read("native/LibManor/LiveLibrary.cs");
  const bridge = read("src-tauri/src/extension_bridge.rs");
  const extension = read("extension/background.js");
  assert.match(live, /host\.DownloadProgress \+=[^]*?ReportDownloadProgress\(phase, received, total\)/);
  assert.match(samples, /LiveWork\("ダウンロード進捗の見本（取得なし）", \(\) => ReplayCapeProgress\(interrupted\)\)/);
  assert.match(bridge, /phase: "queued"/);
  for (const phase of ["receiving", "moving"])
    assert.ok(extension.includes('phase: "' + phase + '"'));
  assert.deepEqual([...replay.matchAll(/ReportDownloadProgress\("(\w+)"/g)].map(m => m[1]),
    ["queued", "receiving", "receiving", "moving"]);
  assert.match(replay, /"receiving", 4096, 0[^]*step <= 72[^]*Task\.Delay\(500\)/);
  assert.match(replay, /sample\.Outcome = DownloadOutcome\.Moving;\s*ReportDownloadProgress\("moving"/);
  assert.match(replay, /finally[^]*owner == client && downloads\.Remove\(sample\)[^]*downloads\.Insert\(Math\.Min\(index, downloads\.Count\), interrupted\)[^]*UpdateDownloadCount\(\)/);
  assert.doesNotMatch(replay.split("finally")[0], /SaveDownloads\(/);
});
