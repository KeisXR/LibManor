// Windows Sandbox guest only. The normal Debug host fixtures intentionally
// reject this binary. Never use a production profile for release acceptance.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { firstLibraryFlow } from "./first-library-flow.mjs";

const kit = "C:\\LibManorKit", app = "C:\\LibManor";
assert.equal(process.platform, "win32");
assert.equal(userInfo().username.toLowerCase(), "wdagutilityaccount");
assert.equal(fileURLToPath(import.meta.url), join(kit, "published-trial.mjs"));
assert.equal(process.execPath.toLowerCase(), join(kit, "node.exe").toLowerCase());
const profile = join(process.env.LOCALAPPDATA, "app.libmanor.uno.trial");
const fixture = join(kit, "Data");
const folder = "C:\\Wardrobe";
const release = "C:\\LibManorRelease";
const version = JSON.parse(readFileSync(join(release, "trial-unity/app.vrclibman.unity/package.json"), "utf8")).version;
const json = readFileSync(join(fixture, "Library.json"), "utf8");
let step = "start";
const completed = [];
const { create, verify } = firstLibraryFlow(json, folder, completed);
async function session(ready, run) {
  const child = spawn(join(app, "LibManor.Host.exe"), ["--uno-trial"], {
    cwd: app, windowsHide: true, stdio: ["pipe", "pipe", "ignore"]
  });
  const exit = once(child, "exit");
  const timer = setTimeout(() => child.kill(), 60000);
  const lines = createInterface({ input: child.stdout });
  let seq = 0;
  const replies = lines[Symbol.asyncIterator]();
  async function call(op, args = {}) {
    step = op;
    child.stdin.write(JSON.stringify({ seq: ++seq, request: { op, ...args } }) + "\n");
    for (;;) {
      const { value, done } = await replies.next();
      assert.ok(!done, "no response");
      if (!value.startsWith("{")) continue;
      const message = JSON.parse(value);
      if (!("result" in message || "error" in message)) continue;
      assert.equal(message.seq, seq);
      if (message.error) throw new Error("host rejected operation");
      return message.result;
    }
  }
  try {
    const hello = await call("hello", { trial: true, version, protocol: 1 });
    assert.equal(hello.version, version);
    assert.equal(hello.isolated, false);
    assert.equal(hello.trial, true);
    assert.equal(hello.ready, ready);
    assert.ok(hello.capabilities.includes("jsonPreview"));
    await run(call);
    assert.equal((await call("shutdown")).stopped, true);
  } finally {
    child.stdin.end();
    const [code] = await exit;
    clearTimeout(timer);
    assert.equal(code, 0);
  }
}

const result = "C:\\TrialResult\\acceptance.json";
try {
  assert.equal(existsSync(profile), false);
  assert.equal(existsSync(folder), false);
  assert.equal(existsSync(result), false);
  assert.equal(existsSync(app), false);
  step = "stage-release";
  cpSync(release, app, { recursive: true, force: false, errorOnExist: true });
  cpSync(join(fixture, "Wardrobe"), folder, { recursive: true, force: false, errorOnExist: true });
  step = "check-release";
  for (const file of ["LibManor.Host.exe", "LibManor.exe", "LibManor.dll"])
    assert.ok(readFileSync(join(app, file)).equals(readFileSync(join(release, file))));
  step = "child-stdio";
  const probe = spawnSync(join(process.env.SystemRoot, "System32", "whoami.exe"), [], {
    cwd: app, windowsHide: true, stdio: ["pipe", "pipe", "ignore"]
  });
  if (probe.error) throw probe.error;
  assert.equal(probe.status, 0);
  step = "spawn";
  await session(false, create);
  await session(true, verify);
  step = "passed";
} catch (err) {
  // Report only the failed assertion location and operation. Host data, file
  // paths and credentials never cross the guest boundary in diagnostics.
  if (step === "spawn" && err.code === "UNKNOWN") {
    // Node may report UNKNOWN for CreateProcess error 4551. The log lookup
    // only identifies a block in this disposable guest, never retries launch.
    const check = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$denied = Get-WinEvent -FilterHashtable @{LogName='Microsoft-Windows-CodeIntegrity/Operational';Id=3077} " +
      "-MaxEvents 80 -ErrorAction SilentlyContinue | Where-Object { $_.Message -like '*LibManor.Host.exe*' }; " +
      "if ($denied) { exit 42 }"], { stdio: "ignore", timeout: 10000, windowsHide: true });
    if (check.status === 42) step = "application-control-3077";
  }
  step += " " + (err.stack?.match(/(?:published-trial|first-library-flow)\.mjs:(\d+)/)?.[1] ?? "unknown");
  if (/^[A-Z_]+$/.test(err.code)) step += " " + err.code;
  if (Number.isSafeInteger(err.actual)) step += " " + err.actual;
  process.exitCode = 1;
}
writeFileSync(result, JSON.stringify({ version, step, completed }), { flag: "wx" });
