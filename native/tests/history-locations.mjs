// node native/tests/history-locations.mjs <Debug history host> [git.exe] [--fixture [<new profile>]]
// --fixture stops after two standard captures and leaves Backups empty for CUA.
// A normal run moves only stores and simulates a DB failure in its own profile.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { dressPng } from "./history-photo.mjs";
import { historySession } from "./history-session.mjs";

const key = () => randomUUID().replaceAll("-","");
const fresh = () => join(tmpdir(),"LibManor-Uno-"+key());
const args = process.argv.slice(2);
if (args.at(-1)==="--fixture") args.push(fresh());
const {values,positionals} = parseArgs({args,allowPositionals:true,options:{fixture:{type:"string"}}});
assert.ok(positionals.length>=1 && positionals.length<=2 && positionals[0]===process.argv[2],"Specify the Debug host first");
const binary = await readFile(resolve(positionals[0]));
for (const marker of ["LIBMANOR_UNO_TEST_NAME","LibManor-Uno-","historyWork","historyRecovery","setDefaultRoot","moveStore"])
  assert.ok(binary.includes(marker),"Use the isolated Debug history host with location support");
const keep = values.fixture!==undefined;
const root = values.fixture ?? fresh();
assert.ok(isAbsolute(root) && root===resolve(root));
assert.equal(relative(tmpdir(),dirname(root)),"");
assert.match(basename(root),/^LibManor-Uno-[a-fA-F0-9]{32}$/);
await mkdir(root); // exclusive, including for --fixture
const trial = join(root,"trial","uno-live");
const standard = join(trial,"local-history");
const regular = join(root,"app.libmanor.desktop");
const backups = join(root,"Backups");
const personal = join(root,"Individual Backups");
const cobalt = join(root,"Cobalt Wardrobe");
const silver = join(root,"Silver Atelier");
const linen = join(root,"Linen Gallery");
const asset = dir => join(dir,"Assets","Palette.txt");
const session = run => historySession(root,run,positionals[1] ?? null);
const confirmed = {confirmed:true};
const job = () => ({...confirmed,jobKey:key()});
const absent = path => assert.rejects(lstat(path),{code:"ENOENT"});
const digest = data => createHash("sha256").update(data).digest("hex");

// Keep Unity Hub and ALCOM discovery in this profile as well.
process.env.APPDATA = join(root,"profile","Roaming");
process.env.LOCALAPPDATA = join(root,"profile","Local");
process.env.HOME = process.env.USERPROFILE = join(root,"profile");

async function add(call,path,color) {
  await mkdir(path);
  for (const dir of ["Assets","Packages","ProjectSettings","Library"]) await mkdir(join(path,dir));
  await writeFile(join(path,"ProjectSettings","ProjectVersion.txt"),"m_EditorVersion: 2022.3.22f1\n");
  await writeFile(join(path,"Packages","manifest.json"),'{"dependencies":{}}\n');
  await writeFile(join(path,"Library","TempCache"),"excluded");
  await writeFile(asset(path),color);
  const {projects} = await call("projectAdd",{path});
  const project = projects.find(p=>p.name===basename(path) && relative(path,p.path)==="");
  assert.ok(project);
  return project.id;
}

function privateRoot(parent,path) {
  assert.equal(path,join(parent,"LibManor-Trial-History"));
}

function checkDefault(settings,parent,historyRoot) {
  assert.equal(settings.standardRoot,standard);
  assert.equal(settings.defaultParent,parent);
  assert.equal(settings.historyRoot,historyRoot);
  if (parent) privateRoot(parent,historyRoot);
  else assert.equal(historyRoot,standard);
}

const settings = (work) => work(undefined,"settings");
const choose = (work,parent) => work(undefined,"setDefaultRoot",{parent,...confirmed});

async function checkProject(work,list,id,store) {
  const row = list.projects.find(p=>p.id===id);
  assert.ok(row);
  assert.equal(row.state,"active");
  assert.equal(row.automatic,false);
  assert.equal(row.storePath,store);
  assert.equal(row.atDefault,dirname(store)===list.historyRoot);
  assert.ok(typeof row.locationKey==="string" && row.locationKey);
  const status = await work(id,"status");
  checkDefault(status,list.defaultParent,list.historyRoot);
  for (const field of ["state","automatic","storePath","atDefault","locationKey"])
    assert.equal(status[field],row[field],field);
  assert.ok((await lstat(join(store,"store.json"))).isFile());
  return row;
}

async function start(work,id,options={}) {
  const {capture} = await work(id,"start",{...options,...job()});
  assert.ok(capture.published,capture.message);
  return capture;
}

async function move(work,row,destinationRoot,options={},withImage=false) {
  const request = {expectedLocation:row.locationKey,...options,...confirmed};
  const moved = await work(row.id,"moveStore",request);
  assert.ok(!moved.warning,moved.warning);
  assert.equal(moved.oldStorePath,row.storePath);
  assert.equal(moved.newStorePath,join(destinationRoot,basename(row.storePath)));
  assert.equal(moved.verifiedPoints,1);
  assert.ok(withImage ? moved.verifiedVisualBlobs>=1 : moved.verifiedVisualBlobs===0);
  await absent(row.storePath);
  const current = await checkProject(work,await settings(work),row.id,moved.newStorePath);
  assert.notEqual(current.locationKey,row.locationKey);
  // Swap to an otherwise legal *different* destination so the rejection has
  // to come from checking the stale selection, not a redundant move.
  await assert.rejects(work(row.id,"moveStore",{...request,parent:destinationRoot===standard ? backups : ""}),/移動元/);
  assert.equal((await work(row.id,"status")).storePath,current.storePath);
  return current;
}

async function verifyCopy(path,color) {
  assert.equal(await readFile(asset(path),"utf8"),color);
  assert.equal(await readFile(join(path,"Packages","manifest.json"),"utf8"),'{"dependencies":{}}\n');
  await absent(join(path,"Library","TempCache"));
}

async function breakTrialDatabase() {
  // Called only after a clean shutdown in a disposable, auto-created profile.
  assert.equal(keep,false);
  for (const dir of [root,join(root,"trial"),trial]) assert.ok((await lstat(dir)).isDirectory());
  const backup = join(root,"Healthy trial DB");
  await mkdir(backup);
  const names = await readdir(trial);
  assert.ok(names.includes("library.sqlite"));
  for (const suffix of ["","-wal","-shm","-journal"]) {
    const name = "library.sqlite"+suffix;
    if (!names.includes(name)) continue;
    const path = join(trial,name);
    const meta = await lstat(path);
    assert.ok(meta.isFile() && meta.nlink===1);
    if (!suffix) assert.equal((await readFile(path)).toString("ascii",0,16),"SQLite format 3\0");
    await rename(path,join(backup,name));
  }
  const database = join(trial,"library.sqlite");
  const broken = Buffer.from("Isolated history locations test: malformed SQLite\n".repeat(32));
  await writeFile(database,broken,{flag:"wx"});
  return async () => {
    assert.deepEqual(await readFile(database),broken);
    for (const suffix of ["-wal","-shm","-journal"]) await absent(database+suffix);
  };
}

async function exercise() {
  await mkdir(regular);
  await writeFile(join(regular,"sentinel"),"untouched");
  await mkdir(backups);
  let blueId,silverId,first,second,privateStore,bluePhoto;
  const invalid = [regular,trial,join(cobalt,"Assets"),silver,join(root,"Missing"),"relative"];
  await session(async ({info,call,work})=>{
    assert.equal(info.ready,false);
    assert.ok(info.capabilities.includes("historyRecovery"));
    await call("trialStart",{mode:"empty"});
    blueId = await add(call,cobalt,"Cobalt");
    silverId = await add(call,silver,"Silver");
    if (!keep) {
      // A default is also configurable before recording is enabled.
      const off = join(root,"While disabled");
      await mkdir(off);
      const selected = await choose(work,off);
      assert.equal(selected.enabled,false);
      assert.deepEqual(selected.projects,[]);
      checkDefault(selected,off,selected.historyRoot);
      checkDefault(await choose(work,""),"",standard);
    }
    await work(blueId,"enable",{enabled:true,...confirmed});
    checkDefault(await settings(work),"",standard);
    assert.equal((await work(blueId,"preview")).historyRoot,standard);
    first = await start(work,blueId);
    assert.equal(dirname(first.storePath),standard);
    const filePath = join(root,"Cobalt.png");
    await writeFile(filePath,dressPng(false));
    bluePhoto = await work(blueId,"visualAttach",{filePath,avatarId:"",pointId:first.pointId,...confirmed});
    if (!keep) {
      const patch = {workingBackupLimit:30};
      assert.equal((await work(blueId,"visualSettings",{patch,...confirmed})).enabled,false);
      await work(blueId,"visualClearCache",confirmed);
      await mkdir(personal);
      await assert.rejects(work(undefined,"setDefaultRoot",{parent:backups}));
      for (const parent of [...invalid,first.storePath]) {
        await assert.rejects(choose(work,parent));
        await assert.rejects(work(silverId,"preview",{parent}));
      }
      await assert.rejects(work(silverId,"start",{parent:regular,...job()}));
      await assert.rejects(work(silverId,"start",{parent:personal,jobKey:key()}));
      const preview = await work(silverId,"preview",{parent:personal});
      privateRoot(personal,preview.historyRoot);
      await absent(preview.historyRoot);
      assert.deepEqual(await readdir(personal),[]);
      second = await start(work,silverId,{parent:personal});
      assert.equal(dirname(second.storePath),preview.historyRoot);
    } else {
      second = await start(work,silverId);
      assert.equal(dirname(second.storePath),standard);
    }
    assert.notEqual(first.storeId,second.storeId);
    const list = await settings(work);
    checkDefault(list,"",standard);
    assert.equal(list.projects.length,2);
    await checkProject(work,list,blueId,first.storePath);
    await checkProject(work,list,silverId,second.storePath);
    assert.deepEqual(await readdir(backups),[]);
    if (!keep) {
      const changed = await choose(work,backups);
      privateStore = changed.historyRoot;
      checkDefault(changed,backups,privateStore);
      for (const [id,capture] of [[blueId,first],[silverId,second]])
        assert.equal((await checkProject(work,changed,id,capture.storePath)).atDefault,false);
    }
  });
  if (keep) return;

  let blue,silverRow,third,thirdId;
  await session(async ({call,work})=>{
    const list = await settings(work);
    checkDefault(list,backups,privateStore);
    const original = await checkProject(work,list,blueId,first.storePath);
    silverRow = await checkProject(work,list,silverId,second.storePath);
    thirdId = await add(call,linen,"Linen");
    // Simulate a disconnected drive, then an unrelated folder with the same
    // name. Neither case permits recreating or adopting a new storage root.
    const detached = join(root,"Disconnected");
    await rename(privateStore,detached);
    assert.deepEqual((await settings(work)).unavailableRoots,[privateStore]);
    const offline = await call("historyRecovery",{action:"stores"});
    assert.ok(offline.unreadableStores.some(s=>s.storePath===privateStore && s.error.includes("ドライブ")));
    await assert.rejects(work(thirdId,"preview"));
    await absent(privateStore);
    await mkdir(privateStore);
    await writeFile(join(privateStore,"sentinel"),"untouched");
    await assert.rejects(work(thirdId,"start",job()));
    await assert.rejects(choose(work,backups));
    assert.deepEqual(await readdir(privateStore),["sentinel"]);
    await rename(privateStore,join(root,"Unrelated"));
    await rename(detached,privateStore);
    assert.deepEqual((await settings(work)).unavailableRoots,[]);
    assert.deepEqual((await call("historyRecovery",{action:"stores"})).unreadableStores,[]);
    assert.equal((await work(thirdId,"preview")).historyRoot,privateStore);
    third = await start(work,thirdId);
    assert.equal(dirname(third.storePath),privateStore);
    const expectedLocation = original.locationKey;
    await assert.rejects(work(blueId,"moveStore",{expectedLocation}));
    await assert.rejects(work(blueId,"moveStore",confirmed));
    await assert.rejects(work(blueId,"moveStore",{expectedLocation:silverRow.locationKey,...confirmed}));
    for (const parent of [...invalid,first.storePath,second.storePath])
      await assert.rejects(work(blueId,"moveStore",{parent,expectedLocation,...confirmed}));
    // Never replace an unrelated folder at the intended destination.
    const occupied = join(privateStore,basename(first.storePath));
    await mkdir(occupied);
    await writeFile(join(occupied,"sentinel"),"keep");
    await assert.rejects(work(blueId,"moveStore",{expectedLocation,...confirmed}));
    assert.equal(await readFile(join(occupied,"sentinel"),"utf8"),"keep");
    await rename(occupied,join(root,"Occupied"));
    const prior = {pointId:first.pointId,destination:join(root,"Old plan")};
    const {exportId} = await work(blueId,"plan",prior);
    blue = await move(work,original,privateStore,{},true);
    await assert.rejects(work(blueId,"export",{...prior,exportId,...job()}));
    await absent(prior.destination);
    assert.ok(blue.atDefault);
    const after = await settings(work);
    await checkProject(work,after,silverId,second.storePath);
    await checkProject(work,after,thirdId,third.storePath);
  });

  let updated;
  await session(async ({call,work,cancel})=>{
    const list = await settings(work);
    checkDefault(list,backups,privateStore);
    await checkProject(work,list,blueId,blue.storePath);
    silverRow = await checkProject(work,list,silverId,second.storePath);
    const restoredSettings = await work(blueId,"visualSettings");
    assert.equal(restoredSettings.enabled,false);
    assert.equal(restoredSettings.workingBackupLimit,30);
    const paths = await work(blueId,"visualFullCache",{visualId:bluePhoto.visualId,...confirmed});
    assert.equal(relative(join(trial,"local_history_visual_cache",first.storeId),dirname(paths.manualPath)),"");
    assert.equal(digest(await readFile(paths.manualPath)),bluePhoto.fullBodySha256);
    await writeFile(asset(cobalt),"Cobalt after move");
    updated = await work(blueId,"capture",{jobKey:key()});
    assert.ok(updated.published,updated.message);
    assert.equal(updated.storePath,blue.storePath);
    assert.equal(updated.storeId,first.storeId);
    assert.notEqual(updated.pointId,first.pointId);
    const {points} = await work(blueId,"points",{verify:true});
    assert.equal(points.length,2);
    for (const capture of [first,updated]) assert.ok(points.some(p=>p.available && p.pointId===capture.pointId));
    const timeline = await call("projectHistory",{id:blueId,trialHistory:true});
    assert.equal(timeline.timeline?.points.length,2,timeline.warning);
    const destination = join(root,"Cobalt restored");
    const pointId = first.pointId;
    const {exportId} = await work(blueId,"plan",{pointId,destination});
    await work(blueId,"export",{pointId,destination,exportId,...job()});
    await verifyCopy(destination,"Cobalt");
    // Explicit empty parent means standard even when the default is custom.
    silverRow = await move(work,silverRow,standard,{parent:""});
    assert.equal(silverRow.atDefault,false);
    checkDefault(await settings(work),backups,privateStore);
    const reset = await choose(work,"");
    checkDefault(reset,"",standard);
    assert.equal((await checkProject(work,reset,silverId,silverRow.storePath)).atDefault,true);
    assert.equal((await checkProject(work,reset,blueId,blue.storePath)).atDefault,false);
    // Move a different store explicitly without changing the default.
    const thirdRow = await checkProject(work,reset,thirdId,third.storePath);
    const copy = {pointId:third.pointId,destination:join(root,"Linen restored")};
    const planned = await work(thirdId,"plan",copy);
    const interrupted = job();
    cancel(interrupted.jobKey);
    await assert.rejects(work(thirdId,"export",{...copy,exportId:planned.exportId,...interrupted}),/取消|取り消|中止|キャンセル/);
    await absent(copy.destination);
    await assert.rejects(work(thirdId,"moveStore",{
      expectedLocation:thirdRow.locationKey,parent:personal,...confirmed
    }),/復元/);
    assert.equal((await work(thirdId,"status")).storePath,thirdRow.storePath);
    await work(thirdId,"resume",{exportId:planned.exportId,destination:copy.destination,...job()});
    await verifyCopy(copy.destination,"Linen");
    third = await move(work,thirdRow,dirname(second.storePath),{parent:personal});
  });

  await session(async ({work})=>{
    const list = await settings(work);
    checkDefault(list,"",standard);
    await checkProject(work,list,blueId,blue.storePath);
    await checkProject(work,list,silverId,silverRow.storePath);
    await checkProject(work,list,thirdId,third.storePath);
  });
  await writeFile(asset(cobalt),"Unsaved after both captures");
  const catalog = join(trial,"trial-history-locations.json");
  const saved = await readFile(catalog);
  await writeFile(catalog,"{");
  await session(async ({work,call})=>{
    const damaged = await settings(work);
    assert.ok(damaged.enabled && damaged.locationError);
    assert.equal(damaged.historyRoot,undefined);
    assert.ok((await call("historyRecovery",{action:"status"})).locationError);
    await assert.rejects(choose(work,""));
  });
  await writeFile(catalog,saved);
  const verifyBroken = await breakTrialDatabase();
  await session(async ({info,call})=>{
    assert.equal(info.recoveryOnly,true);
    await assert.rejects(call("load"));
    const rescue = (action,args={}) => call("historyRecovery",{action,...args});
    assert.equal((await rescue("status")).standaloneMode,true);
    const inventory = await rescue("stores");
    assert.deepEqual(inventory.unreadableStores,[]);
    assert.deepEqual(inventory.stores.map(s=>s.storePath).sort(),[blue.storePath,silverRow.storePath,third.storePath].sort());
    const storeId = first.storeId;
    const {points} = await rescue("points",{storeId,verify:true});
    assert.equal(points.length,2);
    for (const capture of [first,updated])
      assert.ok(points.some(p=>p.available && p.pointId===capture.pointId && p.contentId===capture.contentId));
    const request = {storeId,pointId:updated.pointId,destination:join(root,"Cobalt rescued")};
    const {exportId} = await rescue("plan",request);
    await rescue("export",{...request,exportId,...job()});
    await verifyCopy(request.destination,"Cobalt after move");
  });
  await verifyBroken();
  assert.equal(await readFile(asset(cobalt),"utf8"),"Unsaved after both captures");
  assert.equal(await readFile(asset(silver),"utf8"),"Silver");
  assert.equal(await readFile(asset(linen),"utf8"),"Linen");
  assert.deepEqual(await readdir(regular),["sentinel"]);
  assert.equal(await readFile(join(regular,"sentinel"),"utf8"),"untouched");
  await absent(join(root,"outside"));
  await absent(join(root,"Missing"));
}

try {
  await exercise();
  if (keep) console.log("Standard history fixture: Cobalt Wardrobe, Silver Atelier, empty Backups",basename(root));
  else console.log("Isolated history locations: custom start, defaults, protected moves, restart, photos, capture, restore and external rescue OK");
} finally {
  if (!keep) await rm(root,{recursive:true,force:true,maxRetries:4});
}
