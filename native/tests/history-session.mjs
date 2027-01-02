// Only the isolated Debug trial may run against these disposable history fixtures.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";

const version = JSON.parse(await readFile(new URL("../../package.json", import.meta.url))).version;

export async function historySession(root, run, git = process.argv[3]) {
  const isolated = { ...process.env, LIBMANOR_UNO_TEST_NAME:basename(root), VRCLIBMAN_DEV_DATA_DIR:root,
    VRCLIBMAN_LOCAL_HISTORY_ROOT:join(root,"outside") };
  if (git) isolated.VRCLIBMAN_LOCAL_HISTORY_GIT = resolve(git);
  const child = spawn(resolve(process.argv[2]), ["--uno-trial"], {
    stdio:["pipe","pipe","ignore"], windowsHide:true, env:isolated
  });
  const exited = once(child, "exit");
  const lines = createInterface({ input:child.stdout })[Symbol.asyncIterator]();
  const timer = setTimeout(() => child.kill(), 120000);
  let seq = 0;
  const events = [];
  async function call(op, fields={}) {
    child.stdin.write(JSON.stringify({seq:++seq,request:{op,...fields}})+"\n");
    for (;;) {
      const {value,done} = await lines.next();
      assert.ok(!done, op+" ended without response");
      if (!value.startsWith("{")) continue;
      const message = JSON.parse(value);
      if (message.historyChanged) {
        assert.deepEqual(message,{historyChanged:true});
        events.push(message);
      }
      if (message.progress) events.push(message.progress);
      if (!("result" in message || "error" in message)) continue;
      assert.equal(message.seq, seq);
      if (message.error) throw Error(message.error);
      return message.result;
    }
  }
  try {
    const info = await call("hello", { protocol:1, version, trial:true });
    assert.equal(info.isolated, true, "Use an isolated Debug host");
    if (info.recoveryOnly === true) {
      assert.equal(info.ready,true);
      assert.ok(info.recoveryReason);
      assert.deepEqual(info.capabilities,["historyRecovery"]);
    } else {
      assert.ok(info.capabilities.includes("historyWork"));
    }
    assert.match(info.historyBuild, /^LibManor\.Uno\.History:/);
    const work = (id,action,args={}) => call("historyWork", {id,action,...args});
    const cancel = historyId => child.stdin.write(JSON.stringify({op:"cancel",historyId})+"\n");
    await run({call,work,cancel,events,info});
    assert.equal((await call("shutdown")).stopped,true);
  } finally {
    child.stdin.end();
    const [code] = await exited;
    clearTimeout(timer);
    assert.equal(code,0);
  }
}
