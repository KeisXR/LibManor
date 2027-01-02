import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const host = read("native/LibManor/DesktopHost.cs");
const alerts = read("native/LibManor/ProjectSyncAlerts.cs");
const sync = read("src-tauri/src/uno_host/sync.rs");
const stream = read("src-tauri/src/uno_host/sync/notice.rs").split("#[cfg(test)]")[0];

test("sync notices share the confirmed plan lifetime and use the numbered engine log", () => {
  assert.match(sync, /with_notice_hook[\s\S]+running\.plan\.verify[\s\S]+running\s*\.notices\s*\.start/);
  assert.match(sync, /self\.notices\.stop\(\);[\s\S]*?self\.service\.stop\(\)/);
  assert.match(stream, /Weak<AppService>/);
  assert.match(stream, /notify::notifies\(kind\)[\s\S]*?ledger\.take_new\(&service\.notices\(\)\)/);
  const payload = stream.slice(stream.indexOf("fn event("));
  assert.match(payload, /"targetIndex":\s*index/);
  assert.doesNotMatch(payload, /notice\.(message|path)|"path"|"detail"/);
});

test("host notices cannot fulfill an outstanding command or survive a child replacement", () => {
  assert.match(host, /TryGetProperty\("syncNotice"[\s\S]*?process != child \|\| disposed[\s\S]*?ReceiveSyncNotice\(notice\);[\s\S]*?continue;[\s\S]*?pendingId/);
  assert.equal(host.match(/child = null;\s*SetIndexProgress\(null\);\s*EndSyncNotices\(\);/g)?.length, 2);
  assert.match(host, /disposed = true;\s*SetIndexProgress\(null\);\s*EndSyncNotices\(\);/);
  assert.match(alerts, /Task\.Delay\(2500\)[\s\S]*?client\.Host != owner \|\| owner\.TakeSyncAlert\(session\)/);
});

test("the tray and banner share a one-use action and never replace a foreground operation", () => {
  assert.match(alerts, /if \(opened \|\| busy [^\n]+owner\.SyncSession != alert\.Session\) return;\s*opened = true;/);
  assert.match(alerts, /if \(busy \|\| Notice\.IsOpen\)[\s\S]*?notices\.Save[\s\S]*?else PresentNotice/);
  assert.match(alerts, /new NoticeCommand\([^\n]+, Open\)[\s\S]*?NotifyDesktop\([^\n]+, Open\)/);
  assert.match(alerts, /#if LIBMANOR_TRIAL_SMOKE\s+if \(alert\.Session == SampleNoticeSession\) return;\s*#endif\s*NotifyDesktop/);
  assert.doesNotMatch(alerts, /vrclibman:|Process\.Start|syncWork|\.Apply\(/);
});
