// node native/tests/history-visual-settings.mjs <Debug history host> [git.exe] [--fixture <empty smoke profile>]
// Reuse the real, two-colour album test as setup. No Unity, receiver or user
// photos are needed. A retake request is queued; it is never a new photo.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { historySession } from "./history-session.mjs";

const { values, positionals } = parseArgs({allowPositionals:true, options:{fixture:{type:"string"}}});
assert.ok(positionals.length>=1 && positionals.length<=2 && positionals[0]===process.argv[2],"Specify the Debug host first");
const keep = values.fixture!==undefined;
if (keep) assert.ok(isAbsolute(values.fixture));
const root = keep ? resolve(values.fixture) : await mkdtemp(join(tmpdir(),"LibManor-Uno-"));
const trial = join(root,"trial","uno-live");
const session = run => historySession(root,run,positionals[1] ?? null);
const confirmed = {confirmed:true};
const absent = path => assert.rejects(lstat(path),{code:"ENOENT"});
const sha = data => createHash("sha256").update(data).digest("hex");

async function seed() {
  // The fixture checks the Debug binary markers and refuses links, non-empty
  // directories and paths other than a new LibManor-Uno-* under TEMP.
  assert.equal(relative(tmpdir(),dirname(root)),"");
  assert.match(basename(root),/^LibManor-Uno-[a-zA-Z0-9-]+$/);
  // Project discovery also consults Unity Hub and ALCOM. Redirect their
  // settings for all child processes before starting the first test host.
  process.env.APPDATA = join(root,"profile","Roaming");
  process.env.LOCALAPPDATA = join(root,"profile","Local");
  process.env.HOME = process.env.USERPROFILE = join(root,"profile");
  const script = fileURLToPath(new URL("./history-visuals.mjs",import.meta.url));
  await promisify(execFile)(process.execPath,[script,...positionals,"--fixture",root],{windowsHide:true});
}

// Check the stored originals and their metadata, not just the PNGs we
// supplied. Losing a blob while retaining the record count is also a failure.
async function originals(storePath) {
  const stores = join(trial,"local-history");
  assert.equal(relative(stores,dirname(storePath)),"");
  assert.ok((await lstat(storePath)).isDirectory());
  const visuals = join(storePath,"visuals");
  assert.ok((await lstat(visuals)).isDirectory());
  const files = new Map();
  async function scan(path) {
    const meta = await lstat(path,{bigint:true});
    if (meta.isDirectory()) {
      for (const child of await readdir(path)) await scan(join(path,child));
    } else {
      assert.ok(meta.isFile());
      files.set(relative(visuals,path),[meta.ino,meta.mtimeNs,sha(await readFile(path))]);
    }
  }
  for (const name of await readdir(visuals)) if (name!=="thumbs") await scan(join(visuals,name));
  return files;
}

async function checkSettings(run,album) {
  const read = () => run("visualSettings");
  const save = patch => run("visualSettings",{patch,...confirmed});
  const defaults = await read();
  assert.deepEqual(defaults,album.settings);
  assert.equal(defaults.enabled,false);
  assert.equal(defaults.workingBackupLimit,100);
  assert.equal(defaults.evalMode,"saved_assets");
  await assert.rejects(run("visualSettings",{patch:{enabled:false}}));
  await assert.rejects(run("visualSettings",{patch:{workingBackupLimit:30},confirmed:false}));
  for (const invalid of [{workingBackupLimit:-1},{workingBackupLimit:1001},{evalMode:"ndmf_preview"},
    {debounceSeconds:3601},{minIntervalSeconds:86401},{warnBytes:100,maxBytes:99},
    {maxCaptureDurationMs:49},{enabled:"false"},{enabled:null},{autoCaptureEnabled:true},
    {maxFreezeMs:700,maxCaptureDurationMs:600},{storePath:join(root,"outside")}]) {
    await assert.rejects(save({enabled:false,...invalid}));
    assert.deepEqual(await read(),defaults);
  }
  // Tiny thresholds only change the storage warnings. Manual photos remain
  // protected and the partial patches below must not alter other settings.
  assert.equal((await save({warnBytes:1,maxBytes:2})).enabled,false);
  const over = await run("visualStorage");
  assert.ok(over.overWarnLimit && over.overMaxLimit);
  assert.equal(over.manualPhotoCount,2);
  assert.equal(over.reclaimableVisualOnlyBytes,0);
  const changes = {enabled:false,captureInactiveAvatars:true,workingBackupLimit:30,
    debounceSeconds:5,minIntervalSeconds:60,evalMode:"post_build",
    warnBytes:256*1024*1024,maxBytes:512*1024*1024,maxCaptureDurationMs:750};
  let expected = {...defaults,...changes};
  assert.deepEqual(await save(changes),expected);
  // 0 means unlimited. Retention stays editable with automatic photos off.
  for (const workingBackupLimit of [0,1000,10]) {
    expected = {...expected,workingBackupLimit};
    assert.deepEqual(await save({workingBackupLimit}),expected);
  }
  // The 2.x wire names and the view-facing names address the same settings.
  expected = {...expected,enabled:true,maxBytes:768*1024*1024,maxCaptureDurationMs:500};
  assert.deepEqual(await save({autoCaptureEnabled:true,limitBytes:expected.maxBytes,maxFreezeMs:500}),expected);
  assert.deepEqual(await read(),expected);
  return expected;
}

async function checkAvatar(run,avatar,blue) {
  const {avatarId} = avatar;
  const edit = fields => run("visualUpdateAvatar",{avatarId,...confirmed,...fields});
  const retake = fields => run("visualRecapture",{avatarId,...confirmed,...fields});
  await assert.rejects(run("visualUpdateAvatar",{avatarId,displayName:"No confirmation"}));
  await assert.rejects(run("visualRecapture",{avatarId}));
  await assert.rejects(edit({displayName:"   "}));
  await assert.rejects(edit({avatarId:"av_unknown",setPrimary:true}));
  await assert.rejects(edit({displayName:"Discard",coverVisualId:"missing_photo"}));
  await assert.rejects(retake({avatarId:"av_unknown"}));
  await assert.rejects(retake({evalMode:"invalid"}));
  await assert.rejects(retake({evalMode:"ndmf_preview"}));
  const [unchanged] = (await run("visuals")).avatars;
  assert.equal(unchanged.displayName,avatar.displayName);
  assert.equal(unchanged.recaptureRequested,false);

  const displayName = "星降るアトリエ";
  const chosen = {coverVisualId:blue.visualId,setPrimary:true,resetFraming:true};
  const updated = await edit({displayName,...chosen});
  assert.equal(updated.displayName,displayName);
  assert.equal(updated.coverVisualId,blue.visualId);
  assert.equal(updated.coverImagePath,blue.fullBodyThumbPath);
  assert.ok(updated.isPrimary && updated.needsFramingReset);
  const unpinned = await edit({setPrimary:false});
  assert.equal(unpinned.isPrimary,false);
  assert.equal(unpinned.coverVisualId,blue.visualId);
  const cleared = await edit({coverVisualId:"",resetFraming:false});
  assert.equal(cleared.coverVisualId,null);
  assert.equal(cleared.isPrimary,false);
  assert.equal(cleared.needsFramingReset,false);
  assert.equal(cleared.displayName,displayName);
  await edit(chosen);
  assert.equal((await retake()).recaptureRequested,true);
  const requested = await retake({evalMode:"saved_assets"});
  assert.equal(requested.recaptureRequested,true);
  assert.equal(requested.requestedEvalMode,"saved_assets");
  assert.equal(requested.recordCount,2);
  assert.equal(requested.avatarId,avatarId);
  return requested;
}

async function checkCache(run,album,photos,events) {
  const storage = () => run("visualStorage");
  const clear = () => run("visualClearCache",confirmed);
  const full = visualId => run("visualFullCache",{visualId,...confirmed});
  const before = await storage();
  assert.equal(before.recordCount,2);
  assert.equal(before.manualPhotoCount,2);
  assert.equal(before.autoCaptureCount,0);
  assert.equal(before.reclaimableVisualOnlyCount,0);
  assert.ok(before.historyBodyBytes>0 && before.manualPhotoBytes>0 && before.cacheBytes>0);
  await assert.rejects(run("visualStorage",{storePath:join(root,"outside")}));
  await assert.rejects(run("visualClearCache"));
  await assert.rejects(run("visualClearCache",{...confirmed,storeId:"another"}));
  await assert.rejects(full("../another"));
  await assert.rejects(full("unknown_photo"));
  assert.equal((await storage()).cacheBytes,before.cacheBytes);
  const kept = await originals(album.storePath);
  for (const item of photos) assert.ok([...kept.values()].some(([, ,hash])=>hash===item.fullBodySha256));
  events.length = 0;
  const cleared = await clear();
  assert.ok(cleared.removedFiles>=4 && cleared.removedThumbBytes>0 && cleared.removedMirrorBytes>0);
  assert.equal(cleared.removedThumbBytes+cleared.removedMirrorBytes,before.cacheBytes);
  const after = await storage();
  assert.equal(after.cacheBytes,0);
  assert.equal(after.recordCount,before.recordCount);
  assert.equal(after.manualPhotoBytes,before.manualPhotoBytes);
  assert.equal(after.totalVisualBytes,before.totalVisualBytes-before.cacheBytes);
  assert.deepEqual(await clear(),{removedFiles:0,removedThumbBytes:0,removedMirrorBytes:0});
  assert.ok(!events.some(e=>e.historyChanged),"Clearing caches must not trigger an automatic thumbnail reload");
  assert.deepEqual(await originals(album.storePath),kept);

  assert.match(album.storeId,/^[a-zA-Z0-9_-]+$/);
  const mirror = join(trial,"local_history_visual_cache",album.storeId);
  for (const {visualId,fullBodySha256,fullBodyThumbPath} of photos) {
    const original = join(mirror,fullBodySha256+".webp");
    assert.equal(relative(mirror,dirname(fullBodyThumbPath)),"");
    await absent(fullBodyThumbPath);
    await absent(original);
    await assert.rejects(run("visualFullCache",{visualId}));
    await absent(original);
    const paths = await full(visualId);
    assert.equal(paths.visualId,visualId);
    assert.equal(paths.fullBodyPath,null);
    assert.equal(paths.facePath,null);
    assert.equal(paths.manualPath,original);
    assert.equal(sha(await readFile(original)),fullBodySha256);
    await absent(fullBodyThumbPath);
  }
  assert.equal((await storage()).cacheBytes,before.manualPhotoBytes);
  assert.deepEqual(await originals(album.storePath),kept);
}

async function exercise() {
  await seed();
  let id,settings,avatar,photos;
  await session(async ({call,work,events})=>{
    const {projects} = await call("projects");
    const project = projects.find(p=>p.name==="Starfall Atelier");
    assert.ok(project);
    assert.equal(relative(join(root,"Starfall Atelier"),project.path),"");
    id = project.id;
    const run = (action,args) => work(id,action,args);
    const album = await run("visuals");
    photos = album.items.filter(p=>!p.uncapturedPoint);
    assert.equal(photos.length,2);
    settings = await checkSettings(run,album);
    avatar = await checkAvatar(run,album.avatars[0],photos.find(p=>p.starred));
    await checkCache(run,album,photos,events);
  });

  await session(async ({work})=>{
    const run = (action,args) => work(id,action,args);
    assert.deepEqual(await run("visualSettings"),settings);
    const album = await run("visuals");
    assert.deepEqual(album.settings,settings);
    assert.deepEqual(album.avatars,[avatar]);
    const loaded = album.items.filter(p=>!p.uncapturedPoint);
    assert.equal(loaded.length,2);
    for (const {visualId,fullBodySha256,starred} of photos) {
      const photo = loaded.find(p=>p.visualId===visualId);
      assert.equal(photo.fullBodySha256,fullBodySha256);
      assert.equal(photo.starred,starred);
      assert.ok((await lstat(photo.fullBodyThumbPath)).isFile());
    }
    assert.equal((await run("points")).points.length,1);
    const status = await run("status");
    assert.equal(status.automatic,false);
    assert.equal(status.unityListening,false);
    if (!keep) {
      await run("enable",{enabled:false,...confirmed});
      await assert.rejects(run("visualSettings"));
      await assert.rejects(run("visualStorage"));
      await assert.rejects(run("visualClearCache",confirmed));
      await assert.rejects(run("visualFullCache",{visualId:photos[0].visualId,...confirmed}));
    }
  });
  assert.deepEqual(await readdir(join(root,"app.libmanor.desktop")),["sentinel"]);
  assert.equal(await readFile(join(root,"Starfall Atelier","Assets","Wardrobe.txt"),"utf8"),"Cobalt");
  await absent(join(root,"outside"));
}

try {
  await exercise();
  console.log("Isolated visual settings: retention, avatar, retake request, cache clearing, full photos and restart OK");
  if (keep) console.log("Starfall Atelier / 星降るアトリエ / Cobalt and Coral, retake pending");
} finally {
  if (!keep) await rm(root,{recursive:true,force:true,maxRetries:4});
}
