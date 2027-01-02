import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");

test("the published acceptance guest refuses execution on the development desktop before any host call", () => {
  const path = fileURLToPath(new URL("../native/tests/published-trial.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [path], { encoding: "utf8", timeout: 10000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ERR_ASSERTION/);
  const guest = read("native/tests/published-trial.mjs");
  assert.match(guest, /wdagutilityaccount[^]*?fileURLToPath\(import.meta.url\)[^]*?process.execPath[^]*?spawn\(join\(app, "LibManor.Host.exe"/);
  assert.match(guest, /existsSync\(profile\), false[^]*?cpSync\(release, app[^]*?session\(false, create\)[^]*?session\(true, verify\)/);
  assert.doesNotMatch(guest, /LIBMANOR_UNO_TEST_NAME|VRCLIBMAN_DEV_DATA_DIR/);
});

test("the release test shares read-only inputs and only its own result directory with a new sandbox", () => {
  const stage = read("native/tests/published-sandbox.mjs");
  assert.match(stage, /verifyTrial\(release, version\)[^]*?mkdtempSync[^]*?mkdirSync\(result\)/);
  assert.match(stage, /<Networking>Disable[^]*?<ClipboardRedirection>Disable/);
  assert.match(stage, /map\(release, "LibManorRelease"\) \+ map\(kit, "LibManorKit"\) \+ map\(result, "TrialResult", false\)/);
  assert.match(stage, /randomUUID\(\)[^]*?"ExistingLogin"[^]*?started\.Id !== id[^]*?wsb\("stop", "--id", id\)/);
  const flow = read("native/tests/first-library-flow.mjs");
  assert.doesNotMatch(flow, /child_process|enableExtension|"launch"|"inspect"|"instances"/);
});

test("only a simulated start failure in smoke builds can replace Windows CreateProcess", () => {
  const host = read("native/LibManor/DesktopHost.cs");
  assert.match(host, /#if LIBMANOR_TRIAL_SMOKE\s+if \(File.Exists\(Path.Combine\(TrialDirectory, "\.test-host-blocked"\)\)\) throw new Win32Exception\(4551\);\s+#endif\s+process = Process.Start\(info\)/);
  assert.match(host, /catch \(Win32Exception error\)[^]*?StartProblem\(error.NativeErrorCode\)/);
  assert.match(host, /OperatingSystem.IsWindows\(\) && code == 4551[^]*?アプリケーション制御/);
});
