// node native/tests/extract-cancel.mjs <Debug host>
// Add --fixture LibManor-Uno-<32 hex MVID> [--count 20000] to leave only the
// unclassified trial data for a manual run. Never reuse an existing directory.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { seedUnclassified } from "./seed-unclassified.mjs";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  fixture: { type: "string" }, count: { type: "string" }
} });
assert.equal(positionals.length, 1, "Specify the isolated Debug host");
const keep = values.fixture !== undefined;
assert.ok(keep || values.count === undefined, "--count requires --fixture");
const count = keep ? Number(values.count ?? 20000) : 256;
assert.ok(Number.isInteger(count) && count >= 256 && count <= 50000);
const host = resolve(positionals[0]);
const version = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")).version;
// The host takes a lease before hello. Reject release builds before spawning.
{
  assert.ok((await lstat(host)).isFile());
  const binary = await readFile(host);
  for (const marker of ["LIBMANOR_UNO_TEST_NAME", "LibManor-Uno-", "VRCLIBMAN_DEV_DATA_DIR", "extractId"])
    assert.ok(binary.includes(marker), "Use an isolated Debug host with classification cancellation");
}

async function newProfile(name) {
  if (name === undefined) return mkdtemp(join(tmpdir(), "LibManor-Uno-"));
  if (isAbsolute(name)) {
    assert.equal(name, resolve(name));
    assert.equal(relative(tmpdir(), dirname(name)), "");
  } else assert.equal(name, basename(name));
  assert.match(basename(name), /^LibManor-Uno-[a-fA-F0-9]{32}$/);
  const root = join(tmpdir(), basename(name));
  await mkdir(root);
  return root;
}

async function session(root, ready, run) {
  const profile = join(root, "profile");
  const child = spawn(host, ["--uno-trial"], {
    windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
    env: { ...process.env, LIBMANOR_UNO_TEST_NAME: basename(root), VRCLIBMAN_DEV_DATA_DIR: root,
      APPDATA: join(profile, "Roaming"), LOCALAPPDATA: join(profile, "Local"), HOME: profile,
      USERPROFILE: profile, ProgramFiles: join(profile, "Programs"),
      XDG_CONFIG_HOME: join(profile, "Config"), XDG_DATA_HOME: join(profile, "Local") }
  });
  const exit = once(child, "close");
  const timer = setTimeout(() => child.kill(), 120000);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = packet => child.stdin.write(JSON.stringify(packet) + "\n");
  const cancel = extractId => {
    assert.notEqual(extractId, undefined); // A missing field would cancel unrelated jobs.
    send({ op: "cancel", extractId });
  };
  let seq = 0;
  async function call(op, fields = {}, onExtract) {
    send({ seq: ++seq, request: { op, ...fields } });
    for (;;) {
      const { value, done } = await lines.next();
      assert.ok(!done, op + " ended without a response");
      if (!value.startsWith("{")) continue;
      const packet = JSON.parse(value);
      if (packet.progress?.job === "extract") {
        assert.ok(onExtract, "unexpected classification outside reclassify");
        onExtract(packet.progress);
      }
      if (!("result" in packet || "error" in packet)) continue;
      assert.equal(packet.seq, seq, op);
      if (packet.error) throw Error(op + " failed: " + packet.error);
      return packet.result;
    }
  }
  try {
    const hello = await call("hello", { protocol: 1, version, trial: true });
    assert.equal(hello.isolated, true, "Refusing to use a non-test profile");
    assert.ok(hello.trial && hello.version === version && hello.protocol === 1);
    assert.equal(hello.ready, ready);
    assert.ok(hello.capabilities.includes("reclassify"));
    if (!ready) assert.equal((await call("trialStart", { mode: "empty" })).ready, true);
    assert.equal((await call("status", { connectionOnly: true })).listening, false);
    if (run) await run(call, cancel);
    assert.equal((await call("shutdown")).stopped, true);
  } finally {
    child.stdin.end();
    try { assert.equal((await exit)[0], 0); } finally { clearTimeout(timer); }
  }
}

async function verify(call, cancel) {
  async function classify(total, oldId) {
    let id, sent = false, finalState, current = 0;
    const report = await call("reclassify", { target: "unclassified" }, progress => {
      assert.equal(finalState, undefined, "unexpected progress after a terminal event");
      assert.match(progress.extractId, /^[0-9a-f]{32}$/);
      id ??= progress.extractId;
      assert.equal(progress.extractId, id);
      assert.notEqual(id, oldId);
      assert.equal(progress.total, total);
      assert.ok(progress.current >= current && progress.current <= total);
      current = progress.current;
      if (progress.state !== "running") {
        finalState = progress.state;
      } else if (!sent && current > 0 && current < total) {
        sent = true;
        if (!oldId) cancel(id);
        else for (const invalid of [oldId, null, false, 1, "", id + " ", id.slice(1), [id], { id }])
          cancel(invalid);
      }
    });
    assert.ok(sent, "expected a cancellable intermediate progress event");
    assert.equal(finalState, oldId ? "done" : "cancelled");
    assert.equal(report.cancelled, !oldId);
    // Final name resolution may report total/total even for a stopped run.
    if (oldId) assert.equal(report.processed, total);
    else assert.ok(report.processed > 0 && report.processed < total);
    return { id, processed: report.processed };
  }
  const first = await classify(count);
  const remaining = count - first.processed;
  assert.ok(remaining > 1);
  await classify(remaining, first.id);
  console.log("中止までに分類した商品", first.processed, "件、古い ID と不正値を無視して残り", remaining, "件を完了");
}

const root = await newProfile(values.fixture);
try {
  await session(root, false);
  await seedUnclassified(root, count);
  if (keep) console.log("未分類の架空商品", count, "件", root);
  else await session(root, true, verify);
} finally {
  if (!keep) await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
