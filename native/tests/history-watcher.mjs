// Run against the pinned Debug host. A handle to a disposable UnityLockfile
// simulates the sharing violation observed by the Windows history watcher.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { historySession } from "./history-session.mjs";

const root = await mkdtemp(join(tmpdir(),"LibManor-Uno-"));
const folder = join(root,"ExitProbe");
const trial = join(root,"trial","uno-live");
const records = join(trial,"history_projects.json");
const text = join(folder,"Assets","wardrobe.txt");
const lock = join(folder,"Temp","UnityLockfile");
const jobKey = () => randomUUID().replaceAll("-","");
const record = async () => JSON.parse(await readFile(records,"utf8")).projects[0];
const waitFor = async (match,action) => {
  const deadline = Date.now()+30000;
  while (Date.now()<deadline) {
    const state = await record();
    if (match(state)) return;
    await delay(200);
  }
  const last = await record();
  assert.fail(action+" failed. "+JSON.stringify([last.state,last.lastReason,last.unityWasRunning,last.lastError]));
};
const enter = async (edit,detected=true) => {
  const handle = await open(lock,"wx");
  try {
    await writeFile(text,edit);
    if (detected) await waitFor(p=>p.unityWasRunning,"Observe Unity session");
    return handle;
  } catch (error) { await handle.close(); throw error; }
};
async function leave(handle) {
  await handle.close();
  await unlink(lock);
}
async function after(reason) {
  await waitFor(p=>!p.unityWasRunning && p.lastReason===reason,"Record "+reason);
}

let id, running;
try {
  for (const dir of ["Assets","ProjectSettings","Packages","Temp"])
    await mkdir(join(folder,dir),{recursive:true});
  await writeFile(join(folder,"ProjectSettings","ProjectVersion.txt"),"m_EditorVersion: 2022.3.22f1\n");
  await writeFile(join(folder,"Packages","manifest.json"),'{"dependencies":{}}');
  await writeFile(text,"initial");
  await historySession(root,async ({call,work,events})=>{
    await call("trialStart",{mode:"empty"});
    id=(await call("projectAdd",{path:folder})).projects.find(p=>p.name===basename(folder)).id;
    const settings=()=>call("historyWork",{action:"settings"});
    assert.equal((await settings()).enabled,false);
    await assert.rejects(call("historyWork",{action:"enable",enabled:true}),/確認/);
    await call("historyWork",{action:"enable",enabled:true,confirmed:true});
    const initial=await work(id,"start",{jobKey:jobKey(),confirmed:true,automatic:true});
    assert.ok(initial.capture.published,initial.capture.message);
    assert.equal(initial.project.trialAutomatic,true);
    assert.equal((await settings()).projects[0].automatic,true);
    assert.equal((await work(id,"status")).unityListening,false);
    events.length=0;
    running=await enter("closed normally");
    await leave(running); running=null;
    await after("on_exit");
    const points=async ()=>(await work(id,"points",{verify:true})).points;
    assert.deepEqual((await points()).map(p=>p.reason),["on_exit","initial"]);
    assert.ok(events.some(event=>event.historyChanged),"Notify the visible timeline after automatic capture");
    running=await enter("pause during session");
    await work(id,"pause",{confirmed:true});
    await leave(running); running=null;
    await work(id,"resumeRecording",{confirmed:true});
    await delay(6100);
    assert.equal((await points()).length,2,"A paused edit must not be recorded after resume");
    running=await enter("closed with LibManor down");
  });
  await leave(running); running=null;
  await historySession(root,async ({call,work})=>{
    const settings=()=>call("historyWork",{action:"settings"});
    assert.equal((await settings()).enabled,true);
    await after("on_resume");
    const points=async ()=>(await work(id,"points")).points;
    assert.deepEqual((await points()).map(p=>p.reason),["on_resume","on_exit","initial"]);
    running=await enter("disabled with editor open");
    await call("historyWork",{action:"enable",enabled:false,confirmed:true});
    await leave(running); running=null;
    assert.equal((await settings()).enabled,false);
    await call("historyWork",{action:"enable",enabled:true,confirmed:true});
    await delay(6100);
    assert.equal((await points()).length,3,"Disabling history must forget the open session");
    running=await enter("disabling only this project");
    await work(id,"automatic",{enabled:false,confirmed:true});
    await leave(running); running=null;
    await delay(5800);
    assert.equal((await settings()).projects[0].automatic,false);
    assert.equal((await points()).length,3);
  });
  console.log("Isolated watcher: opt-in, Unity exit, restart, pause, global and per-project disable OK");
} finally {
  if(running) await running.close().catch(()=>{});
  await rm(root,{recursive:true,force:true,maxRetries:4});
}
