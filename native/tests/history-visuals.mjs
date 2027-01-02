// node native/tests/history-visuals.mjs <Debug history host> [git.exe] [--fixture <empty smoke profile> [--same-look | --restore-pair]]
// With --fixture, retain only the newly created isolated test data for CUA.
// No Unity instance, active receiver, personal photo or library is needed.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { dressPng } from "./history-photo.mjs";
import { historySession } from "./history-session.mjs";

const { values, positionals } = parseArgs({allowPositionals:true, options:{
  fixture:{type:"string"}, "same-look":{type:"boolean"}, "restore-pair":{type:"boolean"},
}});
assert.ok(positionals.length>=1 && positionals.length<=2 && positionals[0]===process.argv[2],"Specify the Debug host first");
assert.ok(!values["same-look"] || values.fixture,"--same-look requires --fixture");
const restorePair = values["restore-pair"];
assert.ok(!restorePair || values.fixture,"--restore-pair requires --fixture");
assert.ok(!restorePair || !values["same-look"],"--restore-pair and --same-look are mutually exclusive");
const binary = await readFile(resolve(positionals[0]));
for (const marker of ["LIBMANOR_UNO_TEST_NAME","LibManor-Uno-","historyWork","visualAttach"])
  assert.ok(binary.includes(marker),"Use the isolated Debug history host with album support");
const keep = values.fixture!==undefined;
if (keep) assert.ok(isAbsolute(values.fixture));
const root = keep ? resolve(values.fixture) : await mkdtemp(join(tmpdir(),"LibManor-Uno-"));
assert.equal(relative(tmpdir(),dirname(root)),"");
assert.match(basename(root),/^LibManor-Uno-[a-zA-Z0-9-]+$/);
if (keep) await mkdir(root).catch(error=>{ if (error.code!=="EEXIST") throw error; });
assert.ok((await lstat(root)).isDirectory());
assert.deepEqual(await readdir(root),[],"Refusing to reuse an existing profile");
const trial = join(root,"trial","uno-live");
const project = join(root,"Starfall Atelier");
const session = run => historySession(root,run,positionals[1] ?? null);
const confirm = {confirmed:true};

async function checkWebp(storeId,path,digest) {
  assert.match(storeId,/^[a-zA-Z0-9_-]+$/);
  assert.ok(path && isAbsolute(path));
  const dir = join(trial,"local_history_visual_cache",storeId);
  assert.equal(relative(dir,dirname(path)),"");
  const name = basename(path);
  assert.match(name,/^[a-f0-9]{64}\.webp$/);
  if (digest) assert.equal(name,digest+".webp");
  assert.ok((await lstat(path)).isFile());
  const data = await readFile(path);
  assert.equal(data.toString("ascii",8,12),"WEBP");
  assert.equal(name,createHash("sha256").update(data).digest("hex")+".webp");
}

// Simulate Unity's visual-only records while the isolated host is stopped.
// Reuse the two test images it just encoded. Never invent a restore point.
async function seedSameLook(id,storePath,storeId,blue,pink) {
  const history = join(trial,"local-history");
  const records = join(storePath,"visuals","records");
  assert.equal(relative(history,dirname(storePath)),"");
  for (const dir of [join(root,"trial"),trial,history,storePath,dirname(records),records])
    assert.ok((await lstat(dir)).isDirectory());
  async function imageRef(photo) {
    assert.match(photo.visualId,/^vis_[0-9a-f]{24}$/);
    const path = join(records,photo.visualId+".json");
    assert.ok((await lstat(path)).isFile());
    const record = JSON.parse(await readFile(path,"utf8"));
    assert.equal(record.kind,"manual_photo");
    assert.equal(record.visualId,photo.visualId);
    assert.equal(record.avatarId,blue.avatarId);
    assert.equal(record.manualImage.sha256,photo.fullBodySha256);
    return record.manualImage;
  }
  const cobalt = await imageRef(blue);
  const coral = await imageRef(pink);
  const yesterday = Date.now()-86400000;
  const shots = [cobalt,cobalt,cobalt,coral,cobalt].map((fullBody,index)=>({
    visualId:"vis_"+randomUUID().replaceAll("-","").slice(0,24),
    avatarId:blue.avatarId, kind:"auto_capture", bindingBasis:"visual_only",
    capturedAt:new Date(yesterday-index*60000).toISOString(), fullBody, evalMode:"saved_assets",
  }));
  for (const shot of shots)
    await writeFile(join(records,shot.visualId+".json"),JSON.stringify(shot),{flag:"wx"});

  await session(async ({work})=>{
    // Let the host refresh the manifest counts as part of naming the avatar.
    await work(id,"visualUpdateAvatar",{avatarId:blue.avatarId,displayName:"星降るアトリエ",...confirm});
    await work(id,"visualStar",{visualId:shots[1].visualId,starred:true,...confirm});
    const {items,storage} = await work(id,"visuals");
    assert.equal(storage.manualPhotoCount,2);
    assert.equal(storage.autoCaptureCount,shots.length);
    const captures = items.filter(item=>!item.uncapturedPoint && item.kind==="auto_capture");
    assert.deepEqual(captures.map(c=>c.visualId),shots.map(s=>s.visualId));
    for (const [index,item] of captures.entries()) {
      assert.equal(item.pointId,null);
      assert.equal(item.fullBodySha256,shots[index].fullBody.sha256);
      await checkWebp(storeId,item.fullBodyThumbPath);
      assert.equal(item.starred,index===1);
      assert.equal(item.sameLookCount,index<3 ? 3 : 1);
      assert.equal(item.sameLookIsHead,index===0 || index>=3);
      assert.equal(item.sameLookGroupId,index<3 ? "look_"+shots[0].visualId : undefined);
    }
    assert.equal((await work(id,"points")).points.length,1);
  });
}

async function exercise() {
  const regular = join(root,"app.libmanor.desktop");
  await mkdir(regular);
  await writeFile(join(regular,"sentinel"),"keep");
  for (const dir of ["Assets","ProjectSettings","Packages"]) await mkdir(join(project,dir),{recursive:true});
  await writeFile(join(project,"ProjectSettings","ProjectVersion.txt"),"m_EditorVersion: 2022.3.22f1\n");
  await writeFile(join(project,"Packages","manifest.json"),'{"dependencies":{}}\n');
  await writeFile(join(project,"Assets","Wardrobe.txt"),"Cobalt");
  const bluePath = join(root,"Cobalt.png");
  const pinkPath = join(root,"Coral.png");
  const broken = join(root,"Incomplete.png");
  await writeFile(bluePath,dressPng(false));
  await writeFile(pinkPath,dressPng(true));
  await writeFile(broken,"Not a picture");
  let id, blue, pink, storeId, storePath;
  await session(async ({call,work})=>{
    await call("trialStart",{mode:"empty"});
    const {projects} = await call("projectAdd",{path:project});
    id = projects.find(p=>p.name===basename(project)).id;
    const album = () => work(id,"visuals");
    const attach = (filePath,extra={}) => work(id,"visualAttach",{filePath,avatarId:"",...confirm,...extra});
    const initial = await work(id,"status");
    assert.equal(initial.enabled,false);
    assert.equal(initial.historyRoot,join(trial,"local-history"));
    await assert.rejects(album());
    await work(id,"enable",{enabled:true,...confirm});
    const {capture} = await work(id,"start",{...confirm,jobKey:randomUUID().replaceAll("-","")});
    assert.ok(capture.published,capture.message);
    const {points} = await work(id,"points",{verify:true});
    assert.ok(points.length===1 && points[0].available);
    const empty = await album();
    assert.deepEqual(empty.items,[]);
    assert.deepEqual(empty.avatars,[]);
    assert.equal(empty.storage.recordCount,0);
    storeId = empty.storeId;
    storePath = empty.storePath;
    await assert.rejects(work(id,"visuals",{storePath:join(root,"outside")}));
    await assert.rejects(work(id,"visualAttach",{filePath:bluePath,avatarId:""}));
    await assert.rejects(work(id,"visualAttach",{filePath:bluePath,...confirm}));
    await assert.rejects(attach(broken));
    await assert.rejects(attach(join(project,"Assets","Wardrobe.txt")));
    await assert.rejects(attach(bluePath,{pointId:"not_a_point"}));
    await assert.rejects(attach(bluePath,{avatarId:"../other"}));
    assert.deepEqual((await album()).items,[]);

    // Attaching a photo must never create a restore point or imply an auto capture.
    blue = await attach(bluePath,{pointId:capture.pointId});
    assert.equal(blue.pointId,capture.pointId);
    assert.equal(blue.generation,points[0].generation);
    assert.equal(blue.restoreState,"manual_attached_live");
    assert.equal(blue.avatarId,"av_album");
    if (restorePair) {
      // Photo times have second precision. The restore header must consistently
      // pick the later photo, independently of randomly assigned visual ids.
      await delay(1050);
      await writeFile(join(project,"Assets","Wardrobe.txt"),"Coral");
      const next = await work(id,"capture",{jobKey:randomUUID().replaceAll("-","")});
      assert.ok(next.published,next.message);
      assert.notEqual(next.pointId,blue.pointId);
      pink = await attach(pinkPath,{avatarId:blue.avatarId,pointId:next.pointId});
      assert.equal(pink.pointId,next.pointId);
      assert.equal(pink.restoreState,"manual_attached_live");
      assert.ok(pink.generation>blue.generation);
      assert.ok(Date.parse(pink.capturedAt)>Date.parse(blue.capturedAt));
    } else {
      pink = await attach(pinkPath,{avatarId:blue.avatarId});
      assert.equal(pink.pointId,null);
      assert.equal(pink.generation,null);
      assert.equal(pink.restoreState,"manual_only");
    }
    assert.notEqual(blue.visualId,pink.visualId);
    assert.notEqual(blue.fullBodySha256,pink.fullBodySha256);
    for (const item of [blue,pink]) {
      assert.equal(item.kind,"manual_photo");
      assert.equal(item.bindingBasis,"manual_attachment");
      assert.equal(item.starred,false);
      assert.match(item.fullBodySha256,/^[0-9a-f]{64}$/);
      await checkWebp(storeId,item.fullBodyThumbPath);
      assert.notEqual(basename(item.fullBodyThumbPath),item.fullBodySha256+".webp");
    }
    const list = await album();
    assert.equal(list.storage.manualPhotoCount,2);
    assert.ok(list.storage.manualPhotoBytes>0);
    assert.equal(list.storage.autoCaptureCount,0);
    assert.equal(list.avatars.length,1);
    assert.equal(list.avatars[0].recordCount,2);
    assert.equal(list.selectedAvatarId,blue.avatarId);
    // An uncaptured placeholder can share the attached photo's point id.
    const photos = list.items.filter(item=>!item.uncapturedPoint);
    assert.deepEqual(photos.map(p=>p.visualId).sort(),[blue.visualId,pink.visualId].sort());
    // A manual photo must not be presented as the automatic shot for a
    // generation, even if both refer to the same restore point.
    const missing = list.items.find(item=>item.uncapturedPoint && item.pointId===capture.pointId);
    assert.ok(missing);
    assert.notEqual(missing.visualId,blue.visualId);
    await assert.rejects(work(id,"visualStar",{visualId:missing.visualId,starred:true,...confirm}));
    const oneSided = await work(id,"visualCompare",{
      leftId:missing.visualId,rightId:blue.visualId,avatarId:blue.avatarId,
    });
    assert.equal(oneSided.left.uncapturedPoint,true);
    assert.equal(oneSided.left.visualId,missing.visualId);
    assert.equal(oneSided.left.avatarId,blue.avatarId);
    assert.equal(oneSided.leftFullBodyPath,null);
    assert.equal(oneSided.leftFacePath,null);
    await checkWebp(storeId,oneSided.rightFullBodyPath,blue.fullBodySha256);
    assert.equal((await work(id,"points")).points.length,restorePair ? 2 : 1);
    const visualId = blue.visualId;
    await assert.rejects(work(id,"visualStar",{visualId,starred:true}));
    await assert.rejects(work(id,"visualStar",{visualId:"not_a_photo",starred:true,...confirm}));
    await assert.rejects(work(id,"visualCompare",{leftId:visualId,rightId:"not_a_photo"}));
    const starred = await work(id,"visualStar",{visualId,starred:true,...confirm});
    assert.equal(starred.starred,true);
    assert.equal(starred.visualId,visualId);
  });

  await session(async ({work})=>{
    const photos = async () => (await work(id,"visuals")).items.filter(p=>!p.uncapturedPoint);
    const saved = await photos();
    assert.equal(saved.length,2);
    if (restorePair) {
      const {points} = await work(id,"points",{verify:true});
      assert.equal(points.length,2);
      assert.deepEqual(saved.map(p=>p.visualId),[pink.visualId,blue.visualId]);
      for (const item of saved) {
        assert.equal(item.avatarId,blue.avatarId);
        assert.equal(item.restoreState,"manual_attached_live");
        assert.ok(points.some(p=>p.available && p.pointId===item.pointId && p.generation===item.generation));
      }
    }
    assert.equal(saved.find(p=>p.visualId===blue.visualId).starred,true);
    assert.equal(saved.find(p=>p.visualId===pink.visualId).starred,false);
    const star = starred => work(id,"visualStar",{visualId:blue.visualId,starred,...confirm});
    assert.equal((await star(false)).starred,false);
    assert.ok((await photos()).every(p=>!p.starred));
    for (const [left,right,extra] of [[blue,pink,{}],[pink,blue,{avatarId:blue.avatarId}]]) {
      const compared = await work(id,"visualCompare",{leftId:left.visualId,rightId:right.visualId,...extra});
      assert.equal(compared.avatarId,blue.avatarId);
      assert.equal(compared.left.visualId,left.visualId);
      assert.equal(compared.right.visualId,right.visualId);
      assert.equal(compared.leftFullBodyPath,compared.left.fullBodyPath);
      assert.equal(compared.rightFullBodyPath,compared.right.fullBodyPath);
      await checkWebp(storeId,compared.leftFullBodyPath,left.fullBodySha256);
      await checkWebp(storeId,compared.rightFullBodyPath,right.fullBodySha256);
      assert.ok(compared.warnings.some(message=>message.includes("自動定点撮影")));
    }
    if (keep) await star(true);
    else {
      await work(id,"pause",confirm);
      assert.equal((await work(id,"status")).state,"paused");
      assert.equal((await photos()).length,2);
      assert.equal((await star(true)).starred,true);
      assert.equal((await work(id,"points")).points.length,1);
      await work(id,"resumeRecording",confirm);
      await work(id,"enable",{enabled:false,...confirm});
      await assert.rejects(work(id,"visuals"));
      await assert.rejects(star(true));
      await assert.rejects(work(id,"visualAttach",{avatarId:"",filePath:bluePath,...confirm}));
      await assert.rejects(work(id,"visualCompare",{leftId:blue.visualId,rightId:pink.visualId}));
    }
  });
  if (values["same-look"]) await seedSameLook(id,storePath,storeId,blue,pink);
  assert.deepEqual(await readdir(regular),["sentinel"]);
  assert.equal(await readFile(join(regular,"sentinel"),"utf8"),"keep");
  await assert.rejects(readdir(join(root,"outside")),{code:"ENOENT"});
  assert.equal(await readFile(join(project,"Assets","Wardrobe.txt"),"utf8"),restorePair ? "Coral" : "Cobalt");
}

try {
  await exercise();
  console.log("Isolated visual history: empty album, input checks, attachments, thumbnails, restart, stars and comparison OK");
  if (restorePair) console.log("Starfall Atelier / Cobalt (first, starred) / Coral (second, current)");
  else if (keep) console.log("Starfall Atelier / Cobalt (starred, attached) / Coral (standalone)");
  if (values["same-look"]) console.log("Synthetic captures: Cobalt ×3 (middle starred), Coral, Cobalt");
} finally {
  if (!keep) await rm(root,{recursive:true,force:true,maxRetries:4});
}
