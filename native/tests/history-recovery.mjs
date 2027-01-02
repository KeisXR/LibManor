// node native/tests/history-recovery.mjs <Debug history host> [git.exe] [--fixture <empty smoke profile>]
// Only a fresh, isolated trial DB is replaced. --fixture keeps that broken
// profile, its healthy backup and the synthetic projects for a CUA smoke run.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { historySession } from "./history-session.mjs";

const { values, positionals } = parseArgs({allowPositionals:true,options:{fixture:{type:"string"}}});
assert.ok(positionals.length>=1 && positionals.length<=2 && positionals[0]===process.argv[2],"Specify the Debug host first");
const binary = await readFile(resolve(positionals[0]));
for (const marker of ["LIBMANOR_UNO_TEST_NAME","LibManor-Uno-","historyWork","historyRecovery"])
  assert.ok(binary.includes(marker),"Use the isolated Debug history host with recovery support");
const keep = values.fixture!==undefined;
if (keep) assert.ok(isAbsolute(values.fixture));
const root = keep ? resolve(values.fixture) : await mkdtemp(join(tmpdir(),"LibManor-Uno-"));
assert.equal(relative(tmpdir(),dirname(root)),"");
assert.match(basename(root),/^LibManor-Uno-[a-zA-Z0-9-]+$/);
if (keep) await mkdir(root).catch(error=>{ if (error.code!=="EEXIST") throw error; });
assert.ok((await lstat(root)).isDirectory());
assert.deepEqual(await readdir(root),[],"Refusing to reuse an existing profile");

const trial = join(root,"trial","uno-live");
const regular = join(root,"app.libmanor.desktop");
const backup = join(root,"Trial database backup");
const database = join(trial,"library.sqlite");
const project = join(root,"Cobalt Wardrobe");
const other = join(root,"Silver Atelier");
const session = run => historySession(root,run,positionals[1] ?? null);
const key = () => randomUUID().replaceAll("-","");
const confirm = {confirmed:true};
const asset = path => join(path,"Assets","Palette.txt");
const absent = path => assert.rejects(lstat(path),{code:"ENOENT"});
const rescue = call => (action,fields={}) => call("historyRecovery",{action,...fields});
const invalidDB = Buffer.from("LibManor isolated test - intentionally not a SQLite database\n".repeat(32));

async function projectFiles(path,color) {
  for (const dir of ["Assets","Packages","ProjectSettings","Library"])
    await mkdir(join(path,dir),{recursive:true});
  await writeFile(join(path,"ProjectSettings","ProjectVersion.txt"),"m_EditorVersion: 2022.3.22f1\n");
  await writeFile(join(path,"Packages","manifest.json"),'{"dependencies":{}}\n');
  await writeFile(join(path,"Library","TempCache"),"excluded");
  await writeFile(asset(path),color);
}

// Compare every file, including excluded project contents and WAL sidecars,
// without opening the database or following an unexpected link.
async function stamp(path) {
  const meta = await lstat(path,{bigint:true});
  assert.ok(meta.isFile() && meta.nlink===1n);
  return [meta.ino,meta.mtimeNs,createHash("sha256").update(await readFile(path)).digest("hex")];
}
async function snapshot(dir) {
  assert.ok((await lstat(dir)).isDirectory());
  const rows = [];
  for (const name of (await readdir(dir)).sort()) {
    const path = join(dir,name);
    rows.push([name,(await lstat(path)).isDirectory() ? await snapshot(path) : await stamp(path)]);
  }
  return rows;
}

async function simulateFailure() {
  // historySession waits for the lease owner to exit before we get here.
  for (const dir of [root,join(root,"trial"),trial]) assert.ok((await lstat(dir)).isDirectory());
  await stamp(database);
  assert.equal((await readFile(database)).toString("ascii",0,16),"SQLite format 3\0");
  await mkdir(backup);
  const names = await readdir(trial);
  for (const suffix of ["","-wal","-shm","-journal"]) {
    const name = "library.sqlite"+suffix;
    if (!names.includes(name)) continue;
    const source = join(trial,name);
    await stamp(source);
    await rename(source,join(backup,name));
  }
  // A lost database with surviving stores must never offer trial creation.
  const before = await snapshot(backup);
  await session(async ({info,call}) => {
    assert.equal(info.recoveryOnly,true);
    assert.equal(info.ready,true);
    assert.equal((await rescue(call)("stores")).stores.length,2);
    await assert.rejects(call("trialInspect"),/救出/);
    await assert.rejects(call("trialStart",{mode:"empty"}),/救出/);
    await assert.rejects(call("enableExtension",{confirmed:true}),/救出/);
    await assert.rejects(call("load"),/救出/);
  });
  for (const suffix of ["","-wal","-shm","-journal"]) await absent(database+suffix);
  assert.deepEqual(await snapshot(backup),before);
  await writeFile(database,invalidDB,{flag:"wx"});
}

async function verifyCopy(path,text) {
  assert.equal(await readFile(asset(path),"utf8"),text);
  assert.equal(await readFile(join(path,"Packages","manifest.json"),"utf8"),'{"dependencies":{}}\n');
  await absent(join(path,"Library","TempCache"));
}

async function exercise() {
  await mkdir(regular);
  await writeFile(join(regular,"sentinel"),"unchanged");
  await projectFiles(project,"Cobalt");
  await projectFiles(other,"Silver");
  let first,second,foreign;
  await session(async ({info,call,work})=>{
    assert.equal(info.ready,false);
    assert.notEqual(info.recoveryOnly,true);
    assert.ok(info.capabilities.includes("historyRecovery"));
    await call("trialStart",{mode:"empty"});
    assert.deepEqual((await call("load")).items,[]);
    const add = async path => {
      const {projects} = await call("projectAdd",{path});
      return projects.find(p=>p.name===basename(path)).id;
    };
    const id = await add(project);
    const otherId = await add(other);
    await work(id,"enable",{enabled:true,...confirm});
    const start = async id => (await work(id,"start",{...confirm,jobKey:key()})).capture;
    first = await start(id);
    assert.ok(first.published,first.message);
    await writeFile(asset(project),"Coral");
    second = await work(id,"capture",{jobKey:key()});
    assert.ok(second.published,second.message);
    assert.notEqual(second.pointId,first.pointId);
    foreign = await start(otherId);
    assert.ok(foreign.published,foreign.message);
    assert.notEqual(foreign.storeId,first.storeId);
    const recover = rescue(call);
    const status = await recover("status");
    assert.equal(status.supported,true);
    assert.equal(status.standaloneMode,false);
    assert.equal(status.historyRoot,join(trial,"local-history"));
    assert.equal((await recover("stores")).stores.length,2);
  });
  await writeFile(asset(project),"Unsaved changes after both generations");
  await simulateFailure();
  const invariants = async () => [await stamp(database),await snapshot(backup),await snapshot(project),
    await snapshot(other),await snapshot(regular)];
  const untouched = await invariants();
  const {storeId,pointId} = first;
  const restored = join(root,"Cobalt restored");
  const resumed = join(root,"Coral resumed");
  const cancelled = join(root,"Cancelled copy");
  const wrong = join(root,"Wrong folder");
  const brokenSession = async run => {
    await session(async ({call,info,cancel})=>{
      assert.equal(info.ready,true,"An existing broken DB is not an empty profile");
      assert.equal(info.recoveryOnly,true);
      await assert.rejects(call("load"),/救出/);
      await assert.rejects(call("historyWork",{action:"settings"}),/救出/);
      await assert.rejects(call("trialStart",{mode:"empty"}),/救出/);
      const recover = rescue(call);
      const status = await recover("status");
      assert.equal(status.supported,true);
      assert.equal(status.standaloneMode,true);
      assert.ok(status.dbError);
      assert.equal(status.historyRoot,join(trial,"local-history"));
      const inventory = await recover("stores");
      assert.equal(inventory.stores.length,2);
      assert.deepEqual(inventory.unreadableStores,[]);
      assert.equal(inventory.stores.find(s=>s.storeId===storeId)?.livePoints,2);
      assert.equal(inventory.stores.find(s=>s.storeId===foreign.storeId)?.livePoints,1);
      const points = (verify=false) => recover("points",{storeId,verify});
      await run({recover,points,cancel});
      await assert.rejects(call("load"));
    });
    assert.deepEqual(await invariants(),untouched);
    for (const suffix of ["-wal","-shm","-journal"]) await absent(database+suffix);
    await absent(join(root,"outside"));
  };

  let interrupted;
  await brokenSession(async ({recover,points,cancel})=>{
    const verified = await points(true);
    assert.equal(verified.points.length,2);
    for (const expected of [first,second]) {
      const point = verified.points.find(p=>p.pointId===expected.pointId);
      assert.ok(point?.available);
      assert.equal(point.contentId,expected.contentId);
      const detail = await recover("describe",{storeId,pointId:point.pointId});
      assert.ok(detail.available && detail.pointId===point.pointId);
    }
    await assert.rejects(recover("points",{storeId:key(),verify:true}));
    await assert.rejects(recover("points",{storeId,verify:true,storePath:foreign.storePath}));
    const localOnly = [first,second].find(p=>p.pointId!==foreign.pointId).pointId;
    await assert.rejects(recover("describe",{storeId:foreign.storeId,pointId:localOnly}));
    await assert.rejects(recover("confirmInput",{storeId,source:project}));
    await assert.rejects(recover("confirmInput",{storeId,source:project,rescueOnly:wrong,...confirm}));
    await assert.rejects(recover("confirmInput",{storeId,rescueOnly:join(project,"Assets","copy"),...confirm}));
    assert.deepEqual(await recover("confirmInput",{storeId,source:project,...confirm}),{});
    const plan = (destination,point=pointId) => recover("plan",{storeId,pointId:point,destination});
    for (const invalid of [project,join(project,"Assets","copy"),join(other,"Assets","copy"),
      join(trial,"copy"),join(first.storePath,"copy"),join(regular,"copy"),join(root,"missing","copy"),"relative"])
      await assert.rejects(plan(invalid));
    await assert.rejects(recover("plan",{storeId:foreign.storeId,pointId:localOnly,destination:restored}));
    const apply = (p,extra={}) => recover("export",{storeId,pointId:p.pointId,destination:p.destination,
      exportId:p.exportId,jobKey:key(),...confirm,...extra});
    // Every attempted substitution gets its own plan. An attempted export
    // may consume its in-memory confirmation even on a rejected request.
    for (const changed of [{confirmed:false},{storeId:foreign.storeId,pointId:foreign.pointId},
      {pointId:second.pointId},{destination:wrong},{exportId:key()},{jobKey:"bad"}]) {
      await assert.rejects(apply(await plan(restored),changed));
      await absent(wrong);
      await absent(restored);
    }
    const ok = await plan(restored);
    assert.equal(ok.pointId,pointId);
    assert.equal(ok.missingCount,0);
    assert.ok(ok.requiredBytes>0 && ok.exportId);
    await absent(restored);
    const result = await apply(ok);
    assert.equal(result.destination,restored);
    assert.equal(result.pointId,pointId);
    assert.equal(result.exportId,ok.exportId);
    await verifyCopy(restored,"Cobalt");
    await assert.rejects(apply(ok));
    await assert.rejects(plan(restored));

    interrupted = await plan(resumed,second.pointId);
    const jobKey = key();
    cancel(jobKey);
    await assert.rejects(apply(interrupted,{jobKey}),/取消|取り消|中止|キャンセル/);
    await absent(resumed);
  });

  await brokenSession(async ({recover,points,cancel})=>{
    const pending = async () => (await points()).incompleteExports;
    const row = (await pending()).find(e=>e.exportId===interrupted.exportId);
    assert.equal(row?.pointId,second.pointId);
    assert.equal(row.destination,resumed);
    const resume = (fields={}) => recover("resume",{storeId,destination:resumed,exportId:row.exportId,
      jobKey:key(),...confirm,...fields});
    for (const fields of [{confirmed:false},{destination:wrong},{storeId:foreign.storeId}])
      await assert.rejects(resume(fields));
    await absent(wrong);
    await absent(resumed);
    const result = await resume();
    assert.equal(result.destination,resumed);
    await verifyCopy(resumed,"Coral");
    assert.deepEqual(await pending(),[]);
    await assert.rejects(resume());

    const {exportId} = await recover("plan",{storeId,pointId,destination:cancelled});
    const jobKey = key();
    cancel(jobKey);
    await assert.rejects(recover("export",{storeId,pointId,destination:cancelled,exportId,jobKey,...confirm}),
      /取消|取り消|中止|キャンセル/);
    const discard = (fields={}) => recover("cancelExport",{storeId,exportId,destination:cancelled,...confirm,...fields});
    for (const fields of [{confirmed:false},{destination:wrong},{storeId:foreign.storeId}])
      await assert.rejects(discard(fields));
    assert.ok((await pending()).some(e=>e.exportId===exportId));
    assert.deepEqual(await discard(),{});
    await absent(cancelled);
    assert.deepEqual(await pending(),[]);
    await assert.rejects(resume({destination:cancelled,exportId}));
    assert.equal((await points(true)).points.length,2);
  });
  await verifyCopy(restored,"Cobalt");
  await verifyCopy(resumed,"Coral");
}

try {
  await exercise();
  console.log("Isolated recovery: missing and corrupt DB, two stores, verification, protected destinations, export, restart, resume and cancellation OK");
  if (keep) console.log("Recovery fixture retained: Cobalt Wardrobe (2 points) and Silver Atelier (1 point)");
} finally {
  if (!keep) await rm(root,{recursive:true,force:true,maxRetries:4});
}
