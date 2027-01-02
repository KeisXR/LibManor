import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const ui = read("native/LibManor/ProjectSyncProgress.cs");
const status = read("native/LibManor/ProjectSyncStatus.cs");
const host = read("src-tauri/src/uno_host/sync.rs");

test("a single in-flight poll updates the reviewed rows and stops when the dialog closes", () => {
  const monitor = ui.split("private async Task<ContentDialogResult> ShowSyncMonitor")[1];
  assert.match(monitor, /observers\.Count == 0 \|\| revision\.Length == 0/);
  assert.match(monitor, /timer\.Stop\(\)[\s\S]*?await owner\.Send[\s\S]*?"progress"[\s\S]*?\["revision"\] = revision[\s\S]*?closed \|\| owner != client.Host[\s\S]*?targetIndex[\s\S]*?timer\.Start\(\)/);
  assert.match(monitor, /finally \{ closed = true; timer\.Stop\(\); timer\.Tick -= Poll; \}/);
  assert.doesNotMatch(monitor, /"status"|"confirmed"/);
  assert.match(host, /if action == "progress" \{[\s\S]*?progress::check_review[\s\S]*?running\.statuses\(None\)/);
  assert.match(status, /await ShowSyncMonitor\(dialog, panel, selected, session, observers\)/);
});

test("foreground status is scoped to its command and does not leak into the next operation", () => {
  const desktop = read("native/LibManor/DesktopHost.cs");
  assert.match(desktop, /TryGetProperty\("syncProgress", out var step\)[\s\S]*?SyncProgress\?\.Invoke\(step\.Clone\(\)\);\s*continue;/);
  assert.match(ui, /if \(finished \|\| owner != client.Host \|\| !IsLoaded \|\| step.Flag\("background"\)\) return/);
  assert.match(ui, /owner\.SyncProgress \+= Report;[\s\S]*?await owner\.Send\(request\)[\s\S]*?finally[\s\S]*?owner\.SyncProgress -= Report;[\s\S]*?FileProgress\.Visibility = prior/);
  assert.match(read("native/LibManor/ProjectSyncReview.cs"), /await SendSyncCommand\(request/);
});

test("the initial send preview requires a local review followed by an explicit server check", () => {
  const dialog = read("native/LibManor/ProjectSyncIntake.cs");
  const preflight = read("src-tauri/src/uno_host/sync_preflight.rs").split("#[cfg(test)]")[0];
  assert.match(status, /!active && selected != null && rows\.Length == 1 && row.Flag\("canInspectIntake"\)/);
  assert.match(dialog, /SyncWork\("onboardCheck", project\)[\s\S]*?unencrypted[\s\S]*?await ConfirmLive[\s\S]*?"サーバーに問い合わせる"[\s\S]*?"onboardPlan"[\s\S]*?\["confirmed"\] = true/);
  assert.match(preflight, /pending\.take\(\)[\s\S]*?isolated\(\)[\s\S]*?approved_mode\([\s\S]*?sync_lease\([\s\S]*?target\(app, id, &opts\)\? != review.target[\s\S]*?\.onboard_plan_with_choices\([\s\S]*?target\(app, id, &opts\)\? != expected/);
  assert.doesNotMatch(preflight, /\.onboard_(run|copy|in_place)|\.start\(\)|\.switch_on\(|\.set_server\(/);
  assert.doesNotMatch(dialog, /"path"|"serverUrl"|"onboardRun"|"onboardCopy"/);
});

test("first send rechecks changed choices, then confirms the reviewed destination exactly once", () => {
  const dialog = read("native/LibManor/ProjectSyncIntake.cs");
  const model = read("native/LibManor/SyncFirstSend.cs");
  assert.match(dialog, /dialog\.IsPrimaryButtonEnabled = !different && plan\.CanSend/);
  assert.match(dialog, /plan\.Recheck\(repo\.Text, InPlace\(\), selected\)[\s\S]+?plan\.Changed\([\s\S]+?plan\.Prepare\(destination\)[\s\S]+?plan\.Apply\(confirmation, destination\)[\s\S]+?ConfirmLive\("この内容で初回送信しますか？"[\s\S]+?await SendSyncCommand\(request/);
  assert.match(dialog, /summary\.Children\.Add\(InspectorNote\(BackupHint\)\)/);
  assert.match(model, /confirmation\.Text\("dest"\) != dest[\s\S]+?Request\("onboardApply", revision\)/);
  assert.doesNotMatch(model.slice(model.indexOf('Request("onboardApply"')), /"dest"|"repoName"|"choices"/);
});

test("only a fresh confirmed first upload may enter a writing engine operation", () => {
  const prepare = read("src-tauri/src/uno_host/sync_preflight.rs");
  const send = read("src-tauri/src/uno_host/sync/first_send.rs");
  assert.match(prepare, /"onboardApply" if review\.draft[\s\S]+?draft\.revalidate\([\s\S]+?target\(app, id, &opts\)\? != review\.target[\s\S]+?draft\.run\(/);
  assert.match(send, /if !self\.approved\(req\)[\s\S]+?checked\.pin\(\)[\s\S]+?folder::check\(&dest, opts\)\? != checked[\s\S]+?onboard_copy_with_choices\(/);
  assert.doesNotMatch(send, /\.start\(|\.switch_on\(|req\["remote"\]|req\["path"\]/);
});

test("abandon uses a fresh local check and confirms before touching the reviewed journal", () => {
  const dialog = read("native/LibManor/ProjectSyncIntake.cs");
  const preflight = read("src-tauri/src/uno_host/sync_preflight.rs");
  assert.match(dialog, /check\.Text\("mode"\) == "retry" && !check\.Flag\("abandoned"\)[\s\S]+?ConfirmLive\("取り込みをやめますか？"[\s\S]+?"onboardAbandon"[\s\S]+?\["confirmed"\] = true/);
  assert.match(preflight, /"onboardAbandon"[\s\S]*?review\.draft\.is_none\(\)[\s\S]*?req\["confirmed"\] == true[\s\S]*?req\["revision"\] == review\.revision[\s\S]*?sync_lease\([\s\S]*?target\(app, id, &opts\)\? != review\.target[\s\S]*?\.onboard_abandon\(path\)/);
  assert.match(preflight, /valid_journal\(settings, &journal\)/);
  assert.doesNotMatch(preflight, /remove_(file|dir)|delete_repo/);
});

test("a project switch prompts before applying and consumes a fresh review after the unsent choice", () => {
  const dialog = read("native/LibManor/ProjectSyncSwitch.cs");
  const rust = read("src-tauri/src/uno_host/sync/switch.rs");
  assert.match(status, /registration\.Text\("switch"\) is "on" or "off"[\s\S]+?ShowProjectSwitch\(selected, operation\)/);
  assert.match(dialog, /"switchPlan"[\s\S]*?ConfirmLive\([\s\S]*?"switchApply"[\s\S]*?SwitchRevision\(result\)[\s\S]*?ChooseSwitchOff\(project\.Name/);
  assert.match(rust, /pending\.take\(\)[\s\S]+?req\["confirmed"\] == true[\s\S]+?sync_lease\([\s\S]+?head != review\.head[\s\S]+?perform\(&service[\s\S]+?revision\(\)\?/);
});
