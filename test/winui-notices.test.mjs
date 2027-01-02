import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const cs = name => read("native/LibManor/" + name + ".cs");
const notices = cs("Notices");

test("the copy receipt survives interruptions and waits for dismissal like React setup", () => {
  assert.match(read("src/App.tsx"), /notify\(landing\.message, undefined, \{ persist: true \}\)/);
  const live = cs("LiveLibrary");
  assert.match(live, /bool delivery = false, params NoticeCommand\[\] actions\)[^]*?ShowResultNotice\(message, severity, actions\);/);
  assert.match(live, /void ShowResultNotice\([^)]*bool persist = false\)[^]*?var expires = !persist && actions\.Length > 0 && severity == InfoBarSeverity\.Success\s*\? Environment\.TickCount64 \+ NoticeClock\.WithAction : \(long\?\)null;/);
  assert.match(live, /new\(client, severity, actions, Persist: persist\), expires/);
  assert.match(notices, /item\.Value\.Persist \|\| item\.Value\.Actions\.Length > 0[^]*?notices\.Save\(keep \? currentNotice : null/);
  assert.match(notices, /if \(item\.Value\.Severity == InfoBarSeverity\.Success && !item\.Value\.Persist\)\s*noticeClock = new/);
  assert.match(notices, /Notice\.IsOpen = false;\s*action\.Run\(\);/);
});

test("notice display, expiry and separate error queues match React", () => {
  const clock = cs("NoticeState");
  const react = read("src/notice.ts");
  for (const [key, field] of [["DURATION", "Normal"], ["ACTION_DURATION", "WithAction"],
    ["PIN_HOVER", "PinAfter"], ["RESUME_MIN", "ResumeMinimum"]]) {
    const duration = react.match(new RegExp("NOTICE_" + key + "_MS = (\\d+)"))[1];
    assert.ok(clock.includes(field + " = " + duration));
  }
  for (const [key, field] of [["NOTICES", "notices"], ["ERRORS", "errors"]]) {
    const count = react.match(new RegExp("MAX_QUEUED_" + key + " = (\\d+)"))[1];
    assert.ok(notices.includes(field + " = new(" + count + ")"));
  }
  assert.match(notices, /Notice.PointerEntered[\s\S]*?Notice.GotFocus[\s\S]*?Notice.LostFocus/);
  assert.match(cs("App.xaml"), /window.Activated.*NoticeWindowActive/);
  assert.match(notices, /ErrorNotice.IsOpen = true/);
  assert.match(cs("ImportPage"), /ResetNotices\(\);\s*pendingImportChecks.Clear\(\);\s*client = next/);
  assert.match(notices, /!ReferenceEquals\(item, currentNotice\) \|\| item.Value.Owner != client/);
  assert.doesNotMatch(cs("Routes"), /Notice\.IsOpen = false/);
});

test("saved notifications resolve the exact edition and recheck it again when invoked", () => {
  const files = cs("LiveFiles");
  const completion = files.slice(files.indexOf("private async Task DownloadCompletedNotice"));
  assert.match(files, /FinishDownload\(entry, DownloadOutcome.Done\)[\s\S]*?await ReloadLive\(\);\s*await DownloadCompletedNotice\(entry\)/);
  assert.match(completion, /entry.Target.Resolve[\s\S]*?SavedDownload.From\(entry.Target, file\)[\s\S]*?OpenSavedDownload\(entry, saved, unity\)/);
  assert.match(completion, /new\("保存先を開く"[\s\S]*?saved.CanUnityOpen \? \[new\("Unityで開く"[\s\S]*?reveal\] : \[reveal\]/);
  assert.doesNotMatch(completion, /DownloadSelectedFile|BeginDownload|UnityImport\(|"download"|\.Send\(/);
  assert.match(cs("SidebarDownloads"), /if \(owner != client.Host \|\| !downloads.Contains\(entry\)[\s\S]*?saved.Recheck\(files.EnumerateArray\(\), unity\)[\s\S]*?await UnityImport/);
});
