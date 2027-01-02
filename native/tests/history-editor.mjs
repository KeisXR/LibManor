// Simulate HistoryCoordinator and ImportQueue, using only a temporary trial
// receiver and disposable projects. No real Editor, import or user profile.
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stageUnity } from "../../scripts/stage-unity.mjs";
import { historySession } from "./history-session.mjs";
import { dressPng } from "./history-photo.mjs";

const key = () => randomUUID().replaceAll("-", "");
const confirm = { confirmed:true };
const generation = 7;
const editorSession = key();
const materialPath = "Assets/Dress.mat";
const original = "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!21 &2100000\nMaterial:\n  m_Name: Dress\n  m_Shader: {fileID: 0}\n";

async function addProject(call, project) {
  for (const dir of ["Assets","ProjectSettings","Packages","Temp"])
    await mkdir(join(project,dir),{recursive:true});
  await writeFile(join(project,"ProjectSettings","ProjectVersion.txt"),"m_EditorVersion: 2022.3.22f1\n");
  await writeFile(join(project,"Packages","manifest.json"),'{"dependencies":{}}\n');
  await writeFile(join(project,materialPath),original);
  const { projects } = await call("projectAdd",{path:project});
  return projects.find(p=>p.name===basename(project)).id;
}

async function connect(call, trial, project) {
  assert.equal((await call("editorStatus")).enabled,false);
  const { enabled, port } = await call("editorEnable",{enabled:true,...confirm});
  assert.ok(enabled && Number.isInteger(port) && port > 0 && port <= 65535 && port !== 17321);
  assert.equal((await call("status")).listening,false);
  const post = (op,body,headers={}) => fetch("http://127.0.0.1:"+port+"/unity/"+op,{
    method:"POST", body:JSON.stringify(body), redirect:"error", signal:AbortSignal.timeout(15000),
    headers:{"Content-Type":"application/json",...headers}
  });
  const token = (await readFile(join(trial,"unity-token"),"utf8")).trim();
  assert.ok(/^[0-9a-f]{32}$/.test(token));
  const nonce = randomBytes(32);
  const hello = await post("hello",{nonce:nonce.toString("hex")});
  assert.equal(hello.status,200);
  const expected = createHmac("sha256",token).update("vrclibman-unity-server-proof-v1").update(nonce).digest("hex");
  assert.ok((await hello.json()).proof === expected,"Unexpected Unity receiver");
  const auth = {Authorization:"Bearer "+token};
  assert.equal((await post("history-status",{project})).status,401);
  assert.equal((await post("history-status",{project},{...auth, Origin:"https://example.invalid"})).status,403);
  for (const name of ["visual-config","visual-capture"]) {
    assert.equal((await post(name,{project})).status,401);
    assert.equal((await post(name,{project},{...auth,Origin:"https://example.invalid"})).status,403);
  }
  assert.equal((await post("visual-unknown",{project},auth)).status,403);
  return async (op,body,blocked=false) => {
    const response = await post(op,body,auth);
    if (blocked) {
      assert.equal(response.status,409,op+" should be disabled");
      return;
    }
    assert.equal(response.status,200,op+" HTTP "+response.status);
    return response.json();
  };
}

// The editor must approve the exact generation after the scan and before
// publication. A reload changes it even when the project files look the same.
async function capture(send, body, reload=false) {
  const {sessionId,state,materialSnapshotCount} = await send("history-begin",body);
  assert.equal(state,"scanning");
  assert.ok(sessionId);
  assert.equal(materialSnapshotCount,body.materialSnapshots.length);
  let ended = false;
  const deadline = Date.now()+45000;
  while (Date.now() < deadline) {
    const poll = await send("history-poll",{sessionId});
    if (poll.state === "awaiting_end" && !ended) {
      const end = await send("history-end",{sessionId,generation:reload ? generation+1 : generation,ok:true,reason:""});
      assert.equal(end.ok,true);
      ended = true;
    } else if (poll.state === "done" || poll.state === "error") {
      assert.ok(ended,poll.error || "Capture finished before the editor approved it");
      if (reload) {
        assert.equal(poll.state,"error","A stale generation was accepted");
        return;
      }
      assert.equal(poll.state,"done",poll.error);
      assert.ok(poll.result.published,poll.result.message);
      assert.ok(poll.result.pointId && poll.result.contentId && poll.result.opId);
      return poll.result.pointId;
    } else {
      assert.ok(["scanning","awaiting_end"].includes(poll.state));
    }
    await delay(80);
  }
  assert.fail(body.reason+" timed out");
}

// --fixture keeps the simulated editor photos for WinUI testing. Only a new
// profile below TEMP may be created, never an existing trial or Unity project.
const keep = process.argv[4] === "--fixture";
if (keep) {
  assert.ok(isAbsolute(process.argv[5]));
  const host = await readFile(resolve(process.argv[2]));
  for (const marker of ["LIBMANOR_UNO_TEST_NAME","LibManor-Uno-","historyWork","visualRecapture"])
    assert.ok(host.includes(marker),"Use an isolated Debug build with editor support");
}
const root = keep ? resolve(process.argv[5]) : await mkdtemp(join(tmpdir(),"LibManor-Uno-"));
if (keep) {
  assert.equal(relative(tmpdir(),dirname(root)),"");
  assert.match(basename(root),/^LibManor-Uno-[a-f0-9]{32}$/);
  await mkdir(root);
}
const trial = join(root,"trial","uno-live");
const regular = join(root,"app.libmanor.desktop");
const project = join(root,"Wardrobe");
const manual = join(root,"ManualOnly");
const tokenFile = join(trial,"unity-token");
const ledger = async () => JSON.parse(await readFile(join(trial,"import_ledger.json"),"utf8")).entries;

try {
  await mkdir(regular);
  await writeFile(join(regular,"sentinel"),"keep");
  await historySession(root,async ({call,work}) => {
    await call("trialStart",{mode:"empty"});
    stageUnity("trial",join(root,"trial"));
    const id = await addProject(call,project);
    const other = await addProject(call,manual);
    const untracked = join(root,"NotTracked");
    await addProject(call,untracked);
    const status = () => work(id,"status");
    const points = async () => (await work(id,"points",{verify:true})).points;
    const automatic = enabled => work(id,"automatic",{enabled,...confirm});
    const initial = await status();
    assert.equal(initial.enabled,false);
    assert.equal(initial.unityListening,false);
    assert.equal(initial.historyRoot,join(trial,"local-history"));
    await assert.rejects(readFile(tokenFile),{code:"ENOENT"});
    const send = await connect(call,trial,project);
    const query = path => send("history-status",{project:path,editorSession});
    const disabled = async path => {
      const result = await query(path);
      assert.equal(result.enabled,false);
      assert.equal(result.projectState,"disabled");
      assert.ok(!result.trackingId);
    };
    // ImportQueue calls status even when history is off. A 403 here would
    // look like a lost connection and stop ordinary package imports.
    const before = {project,generation,reason:"before_import",materialSnapshots:[],
      editorSession:"",snapshotTrackingId:""};
    await disabled(project);
    await send("history-begin",before,true);
    await work(id,"enable",{enabled:true,...confirm});
    await assert.rejects(automatic(true));
    const start = await work(id,"start",{jobKey:key(),...confirm});
    assert.ok(start.capture.published);
    assert.equal((await status()).automatic,false);
    await assert.rejects(work(id,"automatic",{enabled:true}));
    await disabled(project);
    await send("history-begin",before,true);
    const second = await work(other,"start",{jobKey:key(),automatic:false,...confirm});
    assert.ok(second.capture.published);
    await automatic(true);
    assert.equal((await status()).automatic,true);
    assert.equal((await status()).unityListening,true);
    const settings = await call("historyWork",{action:"settings"});
    assert.deepEqual(settings.projects.map(p=>[p.id,p.automatic]).sort(),[[id,true],[other,false]].sort());
    const unknown = await query(untracked);
    assert.ok(!unknown.trackingId && (unknown.projectState==="untracked" || unknown.projectState==="disabled"));
    await send("history-begin",{...before,project:untracked},true);
    await disabled(manual);
    await send("history-begin",{...before,project:manual},true);
    const avatarId = "av_editor_demo";
    const config = (path=project) => send("visual-config",{project:path,avatarIds:[avatarId]});
    const setting = patch => work(id,"visualSettings",{patch,...confirm});
    const photo = {
      project,avatarId,avatarName:"青の衣装",activeInScene:true,reason:"automatic",
      evalMode:"saved_assets",fullBodyPngBase64:dressPng(false).toString("base64")
    };
    assert.equal((await config()).enabled,false);
    assert.equal((await setting({debounceSeconds:7})).enabled,false);
    assert.equal((await setting({enabled:true})).enabled,true);
    assert.equal((await config()).enabled,true);
    assert.equal((await config()).debounceSeconds,7);
    for (const path of [manual,untracked]) {
      const blocked = await config(path);
      assert.equal(blocked.enabled,false);
      assert.deepEqual(blocked.avatars,[]);
    }
    await send("visual-capture",{...photo,project:manual},true);
    const received = await send("visual-capture",photo);
    assert.ok(received.ok && received.visualId);
    assert.ok((await work(id,"visuals")).items.some(item=>item.visualId===received.visualId && item.avatarId===avatarId));
    assert.equal((await setting({enabled:false})).enabled,false);
    const retake = {...photo,reason:"manual_recapture",isManualRecapture:true,
      fullBodyPngBase64:dressPng(true).toString("base64"),faceCloseupPngBase64:photo.fullBodyPngBase64};
    assert.equal((await send("visual-capture",photo)).ok,false);
    const request = () => work(id,"visualRecapture",{avatarId,evalMode:"saved_assets",...confirm});
    await send("visual-capture",retake,true);
    await request();
    await send("visual-capture",{...retake,avatarId:"av_other"},true);
    const reserved = await config();
    assert.equal(reserved.enabled,false);
    assert.equal(reserved.avatars.find(a=>a.avatarId===avatarId)?.recaptureRequested,true);
    const retaken = await send("visual-capture",retake);
    assert.ok(retaken.ok && retaken.visualId && retaken.visualId!==received.visualId);
    assert.ok(!(await config()).avatars.some(a=>a.avatarId===avatarId && a.recaptureRequested));
    await send("visual-capture",retake,true);
    const paths = await work(id,"visualFullCache",{visualId:retaken.visualId,...confirm});
    assert.ok(paths.fullBodyPath && paths.facePath && paths.facePath !== paths.fullBodyPath);
    if (keep) {
      await call("editorEnable",{enabled:false,...confirm});
      assert.equal((await status()).unityListening,false);
      await assert.rejects(readFile(tokenFile),{code:"ENOENT"});
      return;
    }

    // Holding a write handle makes the engine's Windows share_mode(0) probe
    // fail, exactly as it would for a live Unity editor.
    const lock = await open(join(project,"Temp","UnityLockfile"),"wx");
    try {
      const active = await query(project);
      assert.ok(active.supported && active.enabled && active.workingBackups);
      assert.equal(active.projectState,"active");
      const {trackingId} = active;
      assert.ok(trackingId);
      await send("history-begin",{...before,reason:"on_exit"},true);
      const working = {project,generation,editorSession,reason:"working_backup",snapshotTrackingId:trackingId,
        materialSnapshots:[{path:materialPath,originalSha256:createHash("sha256").update(original).digest("hex"),
          yaml:original.replace("m_Name: Dress","m_Name: Edited")}]};
      await send("history-begin",{...working,editorSession:key()},true);
      const backup = await capture(send,working);
      assert.equal(await readFile(join(project,materialPath),"utf8"),original);
      assert.ok((await points()).some(p=>p.pointId===backup && p.available && p.reason==="working_backup"));
      await assert.rejects(work(id,"promote",{pointId:backup}));
      await work(id,"promote",{pointId:backup,...confirm});
      assert.ok((await points()).some(p=>p.pointId===backup && p.available && p.reason==="saved_backup"));
      // Verify the promoted backup actually contains the unsaved material.
      const copy = {pointId:backup,destination:join(root,"EditedCopy")};
      const {exportId} = await work(id,"plan",copy);
      await work(id,"export",{...copy,exportId,...confirm,jobKey:key()});
      assert.equal(await readFile(join(copy.destination,materialPath),"utf8"),working.materialSnapshots[0].yaml);
      assert.equal(await readFile(join(project,materialPath),"utf8"),original);

      // ImportQueue omits editorSession when starting before_import.
      await capture(send,before,true);
      assert.equal((await points()).length,2);
      const beforePointId = await capture(send,before);
      const recorded = await points();
      assert.equal(recorded.length,3);
      assert.deepEqual(recorded.filter(p=>p.reason==="before_import" && p.available).map(p=>p.pointId),[beforePointId]);
      const importId = key();
      const plan = {trackingId,importId,project,beforePointId,packageNames:["Outfit.unitypackage"],notSubmitted:false};
      const submit = fields => send("history-import-plan",{...plan,...fields});
      const mark = phase => send("history-import-mark",{importId,phase});
      for (const fields of [{beforePointId:key()},{beforePointId:backup},{trackingId:key()},
        {packageNames:[]},{packageNames:["A.unitypackage","B.unitypackage"]}]) {
        assert.equal((await submit(fields)).ok,false);
      }
      assert.deepEqual((await status()).alerts,[]);
      assert.equal((await submit()).ok,true);
      assert.equal((await submit()).ok,true);
      assert.equal((await submit({packageNames:["Changed.unitypackage"]})).ok,false);
      assert.equal((await mark("started")).ok,true);
      const {alerts} = await status();
      assert.equal(alerts.length,1);
      assert.equal(alerts[0].importId,importId);
      assert.equal(alerts[0].beforePointId,beforePointId);
      assert.equal(alerts[0].state,"started");
      assert.ok(alerts[0].updatedAt);
      assert.deepEqual((await work(other,"status")).alerts,[]);
      await assert.rejects(work(other,"ack",{importId,...confirm}));
      await assert.rejects(work(id,"ack",{importId}));
      assert.equal((await status()).alerts.length,1);
      await work(id,"ack",{importId,...confirm});
      assert.deepEqual((await status()).alerts,[]);
      assert.equal((await ledger())[0].phase,"started","Dismissing an alert must not claim completion");
      assert.equal((await mark("completed")).ok,true);
      assert.equal((await mark("started")).ok,false);
      assert.deepEqual((await status()).alerts,[]);
      const rows = await ledger();
      assert.equal(rows.length,1);
      assert.equal(rows[0].importId,importId);
      assert.equal(rows[0].beforePointId,beforePointId);
      assert.equal(rows[0].phase,"completed");
      assert.equal(rows[0].acknowledged,true);

      const optOut = key();
      assert.equal((await submit({importId:optOut})).ok,true);
      await automatic(false);
      assert.deepEqual((await config()).avatars,[]);
      await send("visual-capture",retake,true);
      const notice = phase => send("history-import-mark",{importId:optOut,phase});
      assert.equal((await notice("started")).ok,false);
      assert.equal((await notice("cancelled")).ok,true);
      const afterCancel = await ledger();
      assert.deepEqual(afterCancel.slice(0,1),rows);
      assert.equal(afterCancel[1].phase,"cancelled");
      await disabled(project);
      await send("history-begin",before,true);
      assert.equal((await submit({importId:key()})).ok,false);
      assert.equal((await points()).length,3);
      assert.equal((await work(other,"points")).points.length,1);
      await work(id,"enable",{enabled:false,...confirm});
      await disabled(project);
      await send("history-begin",before,true);
      const paused = await submit({importId:key()});
      assert.equal(paused.ok,false);
      assert.equal(paused.paused,true);
      assert.deepEqual(await ledger(),afterCancel);
    } finally {
      await lock.close();
    }
    await call("editorEnable",{enabled:false,...confirm});
    assert.equal((await status()).unityListening,false);
    await assert.rejects(readFile(tokenFile),{code:"ENOENT"});
  });
  assert.deepEqual(await readdir(regular),["sentinel"]);
  assert.equal(await readFile(join(regular,"sentinel"),"utf8"),"keep");
  await assert.rejects(readdir(join(root,"outside")),{code:"ENOENT"});
  console.log(keep ? "Wardrobe: simulated editor photos retained, receiver stopped"
    : "Isolated Unity history: opt-in, photos, retake, working backup, promotion, generation guard, before import, alert and completion OK");
} finally {
  if (!keep) await rm(root,{recursive:true,force:true,maxRetries:4});
}
