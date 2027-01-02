// Keep the UI/host boundary explicit. The lock, registry and launch decision
// tests in uno_host::sync use temporary local fixtures, never a live remote.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const ui = read("native/LibManor/ProjectSyncStatus.cs");
const rust = read("src-tauri/src/uno_host/sync.rs").split("#[cfg(test)]")[0];
const host = read("src-tauri/src/uno_host.rs");

test("the sync prompt previews every automatic target and confirms only the chosen action", () => {
  assert.match(ui, /session\.Rows\("targets"\)[\s\S]*foreach \(var target in targets\)/);
  assert.match(ui, /全 .+ 件が対象です。.+自動で送受信/);
  assert.match(ui, /次回はオフ/);
  assert.match(ui, /SyncWork\("status", selected\)[\s\S]*ConfirmProjectSync\(choice, selected, session\)[\s\S]*SyncWork\(choice, selected, session\.Text\("revision"\)\)/);
  assert.match(ui, /open\.IsEnabled = session\.Flag\("canLaunch"\)/);
  assert.doesNotMatch(ui, /"projectOpen"|\["path"\]|\["remote"\]/);
});

test("the trial has no implicit engine start, persistent activation or automatic lock takeover", () => {
  assert.match(host, /app\.manage\(sync::Session::default\(\)\)/);
  assert.match(rust, /try_state::<Trial>\(\)\.is_none\(\)/);
  const dispatch = rust.slice(rust.indexOf("fn dispatch("));
  assert.match(dispatch, /action == "status"[\s\S]*req\["confirmed"\] != true[\s\S]*if isolated\(\)[\s\S]*req\["revision"\][\s\S]*library_migration::sync_lease[\s\S]*Running::start/);
  assert.match(rust, /running\.plan\.verify[\s\S]*\.service\s*\.start\(\)[\s\S]*running\.plan\.verify/);
  assert.doesNotMatch(rust, /set_enabled\(|save_enabled\(|takeover_lock\(|allow_locked_push\(|spawn_off_retry/);
  const locks = read("src-tauri/src/uno_host/sync/locks.rs");
  const controls = read("native/LibManor/ProjectSyncLocks.cs");
  assert.match(locks, /let previous = pending\.take\(\)[\s\S]*?isolated\(\)[\s\S]*?progress::check_review[\s\S]*?allowed\(operation, &v\)[\s\S]*?req\["confirmed"\] == true[\s\S]*?v\.key == r\.key[\s\S]*?takeover_lock\(&target\.path, &v\.peer\.oid\)/);
  assert.doesNotMatch(locks, /req\["(?:oid|lockOid|owner|path|remote)"\]/);
  assert.match(controls, /target\.Read\("lockPlan"[\s\S]*?SyncLockAction\.Review[\s\S]*?operation != "cancel"[\s\S]*?ConfirmLive\([\s\S]*?target\.Apply\("lockApply", review/);
});

test("waiting for a peer routes release through the same reviewed version gate as manual launch", () => {
  const wait = read("src-tauri/src/uno_host/sync/locks/wait.rs");
  assert.match(wait, /peek_remote_lock[\s\S]*?"free" \| "mine" => Step::Open/);
  assert.match(wait, /cancel\.load\(Ordering::Acquire\)[\s\S]*?Arc::ptr_eq[\s\S]*?advance\(/);
  assert.match(wait, /!matches!\(step, Step::Open\)[\s\S]*?!valid\(approval\)[\s\S]*?\.verify\(running\.service\.registry_options\(\)\)[\s\S]*?approve\(app, running, target\)[\s\S]*?running\.launch_checked/);
  assert.doesNotMatch(wait, /Command::new|\.takeover_lock\(|\.acknowledge_lock_lost\(/);
});

test("trial exit and explicit stop apply the same safety check before joining the hub", () => {
  assert.match(host, /fn prepare_close\(&self\)[^]*?sync::can_shutdown\(&self\.app\)\?;\s*local_history::prepare_desktop_close\(&self\.app\)/);
  assert.match(host, /fn close\(&self, graceful: bool\)[^]*?shutdown_links\(&self\.app, &self\.root\)[^]*?if graceful[^]*?wal_checkpoint\(TRUNCATE\)/);
  const worker = read("native/host/src/lib.rs").split("fn work(")[1];
  assert.match(worker, /if let Err\(reason\) = worker\.prepare_close\(\)[^]*?"stopped":false[^]*?continue;\s*}\s*worker\.close\(true\);[^]*?"stopped":true[^]*?worker\.exit\(\);/);
  assert.match(host, /fn shutdown_links\([\s\S]*sync::shutdown\(app\)/);
  assert.match(rust, /action == "stop"[\s\S]*self\.check_stop\(\)\?[\s\S]*self\.active\.take\(\)/);
  assert.match(rust, /fn can_shutdown\([\s\S]*\.check_stop\(\)/);
  assert.match(rust, /impl Drop for Running[\s\S]*self\.service\.stop\(\)/);
});

test("sync server confirmation uses the resolved destination and clears input even on cancel", () => {
  const screen = read("native/LibManor/ProjectSyncServer.cs");
  assert.match(ui, /ShowSyncServer\(session\.Flag\("isolated"\)\)/);
  assert.match(screen, /isolated \? default : await SendSyncCommand\([\s\S]*"serverState"/);
  assert.match(screen, /new PasswordBox[\s\S]*?finally \{ secret\.Password = ""; \}/);
  assert.match(screen, /input\.Request\(revision, value, false\)[\s\S]*?ConfirmServer\(input\.Operation, target\) \|\| !Current\(\)[\s\S]*?input\.Request\(revision, value, true\)/);
  for (const field of ["url.TextChanged", "secret.PasswordChanged"])
    assert.ok(screen.slice(screen.indexOf(field)).split("\n")[0].includes("http.IsChecked = false"));
  const confirm = screen.slice(screen.indexOf("private Task<bool> ConfirmServer"));
  assert.match(confirm, /serverUrl[\s\S]*username[\s\S]*通信は暗号化されません/);
  assert.doesNotMatch(confirm, /Password|passphrase|connection/);
});

test("sync server access requires a stopped, non-isolated trial and never starts the engine", () => {
  const server = read("src-tauri/src/uno_host/sync/server.rs").split("#[cfg(test)]")[0];
  const handler = server.slice(server.indexOf("pub(super) fn dispatch("));
  assert.match(handler, /isolated\(\)[\s\S]*?if active[\s\S]*?sync_lease\([\s\S]*?sync_options\(\)[\s\S]*?review\.approved\([\s\S]*?apply\(/);
  assert.doesNotMatch(server, /\.start\(|\.connection_string\(|\.token_register\(|println!|dbg!|\.to_string\(\)/);
  assert.match(rust, /server::dispatch\([\s\S]*?action != "progress"[\s\S]*?self\.server = None/);
});

test("server projects use explicit listing, a host-resolved row and a second confirmation before cloning", () => {
  const receive = read("native/LibManor/ProjectSyncReceive.cs");
  const model = read("native/LibManor/SyncReceive.cs");
  assert.match(ui, /if \(selected == null\)\s+panel\.Children\.Add\(LiveButton\("サーバーにあるプロジェクト…"/);
  assert.match(receive, /"receiveCheck"[\s\S]+?ConfirmLive\("サーバーにあるプロジェクト"[\s\S]+?SendSyncCommand\(SyncReceive.List\(check\)/);
  assert.match(receive, /owner\.Send\(selected\.Plan\([\s\S]+?selected\.Apply\(plan, dest\)[\s\S]+?await ConfirmLive\("このプロジェクトを取得しますか？"[\s\S]+?await SendSyncCommand\(request/);
  assert.match(receive, /selected\.VerifiedPath\(outcome, dest\)[\s\S]+?ShowReceiveOutcome\(outcome, path\)/);
  assert.match(receive, /paths\[row\.Key\] = input\.Text/);
  assert.match(receive, /matches\.Length\} \/ \{rows\.Length/);
  assert.doesNotMatch(model, /\["(?:name|serverUrl|remote|owner|projectId|repoName)"\]\s*=/);
});

test("the reviewed clone consumes its approval before pinning the folder and resolving the server", () => {
  const receive = read("src-tauri/src/uno_host/sync/receive.rs").split("#[cfg(test)]")[0];
  assert.match(receive, /pending\.take\(\)[\s\S]*?isolated\(\)[\s\S]*?if active[\s\S]*?sync_lease\([\s\S]*?previous\.verify\(/);
  assert.match(receive, /"receiveList", Step::Check\) if req\["confirmed"\] == true[\s\S]*?service\.server_projects\(\)/);
  assert.match(receive, /req\["key"\] != key[\s\S]*?req\["confirmed"\] != true[\s\S]*?folder\.pin\(\)[\s\S]*?folder::check\([\s\S]*?pinned::factory\(settings, Some\(&project\)\)[\s\S]*?\.clone_server\(&project\.repo\.name/);
  assert.doesNotMatch(receive, /\.start\(|\.launch_unity\(|req\["remote"\]|req\["serverUrl"\]/);
});

test("the trial environment check is explicit and independent of sync or server credentials", () => {
  const check = read("src-tauri/src/uno_host/sync/environment.rs");
  assert.match(ui, /LiveButton\(environment[\s\S]*?"環境の確認"[\s\S]*?"action"\] = "environment"/);
  assert.match(rust, /req\["action"\] == "environment"[\s\S]*?environment::check\(\)[\s\S]*?app.state::<Session>/);
  assert.match(check, /env_clear\(\)[\s\S]*?GIT_CONFIG_NOSYSTEM[\s\S]*?GIT_TERMINAL_PROMPT/);
  assert.doesNotMatch(check, /CredentialStore|AppService::|\.start\(|\.connect\(/);
});

test("registration changes bind the selected project and consume a confirmed review without starting sync", () => {
  const code = read("src-tauri/src/uno_host/sync/registration.rs").split("#[cfg(test)]")[0];
  const model = read("native/LibManor/SyncRegistration.cs");
  assert.match(ui, /await owner.Send\(edit.Request\(\)\)[\s\S]*?edit.Verify\(plan\)[\s\S]*?await ConfirmLive[\s\S]*?await owner.Send\(edit.Request\(revision\)\)/);
  assert.match(model, /plan.Text\("id"\) != ProjectId[\s\S]*?plan.Text\("path"\) != Folder/);
  assert.match(code, /pending.take\(\)[\s\S]*?isolated\(\)[\s\S]*?if active[\s\S]*?req.get\("path"\)[\s\S]*?approved\([\s\S]*?sync_lease\([\s\S]*?!= review.target[\s\S]*?save\(&opts/);
  assert.doesNotMatch(code, /\.start\(|\.switch_on\(|\.set_server\(|\.onboard_run\(/);
});

test("project rows lead directly to the selected registration and retain a readable path", () => {
  const rows = ui.slice(ui.indexOf("プロジェクトごとの登録を確認"),ui.indexOf("var result = await ShowSyncMonitor"));
  assert.match(rows, /query\.WatchFilter\(Filter\)/);
  assert.match(rows, /path\.TextWrapping = TextWrapping.Wrap;[\s\S]*?path\.MaxLines = 0;/);
  assert.match(rows, /row\.Click \+= \(_, _\) => Run\(\(\) => ShowProjectSync\(project\)\)/);
  assert.doesNotMatch(rows, /PickOne\(|registrationApply|SyncWork\("start"/);
});
