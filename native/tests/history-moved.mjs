// node native/tests/history-moved.mjs <Debug history host> [git.exe] [--fixture <new profile>]
// --fixture stops after the rename so the actual WinUI confirmation can be exercised.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { historySession } from "./history-session.mjs";

const key = () => randomUUID().replaceAll("-", "");
const { values, positionals } = parseArgs({ allowPositionals:true, options:{fixture:{type:"string"}} });
assert.ok(positionals.length >= 1 && positionals.length <= 2 && positionals[0] === process.argv[2],
  "Specify the isolated Debug host first");
const host = await readFile(resolve(positionals[0]));
for (const marker of ["LIBMANOR_UNO_TEST_NAME", "LibManor-Uno-", "historyWork", "movedProjects", "relinkMoved"])
  assert.ok(host.includes(marker), "Use a Debug host with trial history relocation support");
const root = values.fixture ?? join(tmpdir(), "LibManor-Uno-" + key());
assert.ok(isAbsolute(root) && root === resolve(root));
assert.equal(relative(tmpdir(), dirname(root)), "");
assert.match(basename(root), /^LibManor-Uno-[a-fA-F0-9]{32}$/);
const trial = join(root, "trial", "uno-live");
const regular = join(root, "app.libmanor.desktop");
const original = join(root, "Azure Atelier");
const moved = join(root, "Azure Studio");
const clone = join(root, "Copies", basename(moved));
const other = join(root, "Amber Atelier");
const asset = folder => join(folder, "Assets", "palette.txt");
const session = run => historySession(root, run, positionals[1] ?? null);
const confirmed = {confirmed:true};
const settings = work => work(undefined, "settings");
const guid = key();

async function setGuid(folder, id) {
  await writeFile(join(folder, "ProjectSettings", "ProjectSettings.asset"),
    "PlayerSettings:\n  productGUID: " + id + "\n");
}

async function create(folder, id) {
  await mkdir(folder);
  for (const name of ["Assets", "Packages", "ProjectSettings"]) await mkdir(join(folder, name));
  await writeFile(join(folder, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 2022.3.22f1\n");
  await writeFile(join(folder, "Packages", "manifest.json"), '{"dependencies":{}}\n');
  await setGuid(folder, id);
  await writeFile(asset(folder), "first");
}

async function add(call, path) {
  const {projects} = await call("projectAdd", {path});
  const project = projects.find(p => relative(path, p.path) === "");
  assert.equal(project?.state, "ok");
  return project.id;
}

async function exercise() {
  process.env.HOME = process.env.USERPROFILE = join(root, "profile");
  process.env.APPDATA = join(root, "profile", "Roaming");
  process.env.LOCALAPPDATA = join(root, "profile", "Local");
  await mkdir(regular);
  await writeFile(join(regular, "sentinel"), "untouched");
  await create(original, guid);
  let originalId, movedId, store, first, second;
  await session(async ({call, work}) => {
    await call("trialStart", {mode:"empty"});
    originalId = await add(call, original);
    await work(undefined, "enable", {enabled:true, ...confirmed});
    const {capture} = await work(originalId, "start", {automatic:true, jobKey:key(), ...confirmed});
    assert.ok(capture.published, capture.message);
    first = capture.pointId;
    await work(originalId, "protect", {pointId:first, protected:true, ...confirmed});
    await writeFile(asset(original), "second");
    const next = await work(originalId, "capture", {jobKey:key()});
    assert.ok(next.published, next.message);
    second = next.pointId;
    assert.notEqual(first, second);
    const status = await work(originalId, "status");
    assert.equal(status.automatic, true);
    store = status.storePath;
    assert.equal(dirname(store), join(trial, "local-history"));
    assert.equal((await settings(work)).movedProjects?.length ?? 0, 0);
  });

  await rename(original, moved);
  const candidate = async work => {
    const {movedProjects} = await settings(work);
    assert.equal(movedProjects.length, 1);
    const [row] = movedProjects;
    assert.equal(row.projectPath, original);
    assert.equal(row.storePath, store);
    assert.deepEqual(row.targets.map(t => [t.id, t.name, t.path]), [[movedId, basename(moved), moved]]);
    const {relinkKey} = row.targets[0];
    assert.ok(typeof relinkKey === "string" && relinkKey);
    return {expectedLocation:relinkKey, ...confirmed};
  };
  await session(async ({call, work}) => {
    movedId = await add(call, moved);
    assert.notEqual(originalId, movedId);
    const initial = await candidate(work);
    assert.equal((await work(movedId, "status")).movedProjects[0].targets[0].relinkKey, initial.expectedLocation);
    if (values.fixture) return;

    await work(undefined, "enable", {enabled:false,...confirmed});
    assert.deepEqual((await settings(work)).movedProjects, []);
    await assert.rejects(work(movedId, "relinkMoved", initial));
    await work(undefined, "enable", {enabled:true,...confirmed});
    // An outstanding import must not be lost by transferring the old binding.
    const ledger = join(trial, "import_ledger.json");
    const entry = {importId:"move-pending", projectPath:original, trackingId:basename(store),
      storePath:store, beforePointId:first, packageNames:["synthetic.unitypackage"],
      phase:"unknown", updatedAt:"2026-12-01T12:00:00Z", acknowledged:false};
    await writeFile(ledger, JSON.stringify({version:1,entries:[entry]}), {flag:"wx"});
    const [blocked] = (await settings(work)).movedProjects;
    assert.match(blocked.blockedReason, /導入/);
    assert.deepEqual(blocked.targets, []);
    await assert.rejects(work(movedId, "relinkMoved", initial), /導入/);
    await writeFile(ledger, JSON.stringify({version:1,entries:[{...entry,acknowledged:true}]}));

    // A different directory on this volume may have both the same name and
    // a copied productGUID. Neither authorizes using the old store.
    await mkdir(dirname(clone));
    await create(clone, guid);
    const cloneId = await add(call, clone);
    await create(other, key());
    const otherId = await add(call, other);
    const {capture} = await work(otherId, "start", {jobKey:key(), ...confirmed});
    assert.ok(capture.published, capture.message);
    const otherStore = (await work(otherId, "status")).storePath;
    const link = await candidate(work);
    await assert.rejects(work(movedId, "relinkMoved", {expectedLocation:link.expectedLocation}));
    await assert.rejects(work(movedId, "relinkMoved", confirmed));
    await assert.rejects(work(movedId, "relinkMoved", {...link, expectedLocation:key()}));
    await assert.rejects(work(movedId, "relinkMoved", {...link, storePath:regular}));
    await assert.rejects(work(movedId, "relinkMoved", {...link, projectPath:clone}));
    for (const id of [undefined, originalId, cloneId, otherId])
      await assert.rejects(work(id, "relinkMoved", link));
    assert.equal((await work(otherId, "status")).storePath, otherStore);

    // Invalidate an already displayed confirmation, then restore the same
    // original directory and request fresh choices before the next mutation.
    await call("projectHide", {id:movedId, hidden:true});
    await assert.rejects(work(movedId, "relinkMoved", link));
    await call("projectHide", {id:movedId, hidden:false});
    const beforeGuidChange = await candidate(work);
    await setGuid(moved, key());
    await assert.rejects(work(movedId, "relinkMoved", beforeGuidChange));
    await setGuid(moved, guid);
    const beforeReturn = await candidate(work);
    await create(original, key());
    await assert.rejects(work(movedId, "relinkMoved", beforeReturn));
    await rename(original, join(root, "Unrelated project"));
    assert.equal((await work(movedId, "status")).state, "none");
    await work(movedId, "relinkMoved", await candidate(work));
    await assert.rejects(work(movedId, "relinkMoved", link));
    assert.equal((await settings(work)).movedProjects?.length ?? 0, 0);
    assert.equal((await work(otherId, "status")).storePath, otherStore);
    assert.equal(await readFile(asset(clone), "utf8"), "first");
  });
  if (values.fixture) return;

  await session(async ({work}) => {
    const status = await work(movedId, "status");
    assert.equal(status.state, "active");
    assert.equal(status.automatic, false);
    assert.equal(status.storePath, store);
    const {points} = await work(movedId, "points", {verify:true});
    assert.equal(points.length, 2);
    assert.ok(points.some(p => p.pointId === first && p.available && p.protected));
    assert.ok(points.some(p => p.pointId === second && p.available));
    assert.equal(await readFile(asset(moved), "utf8"), "second");
    await writeFile(asset(moved), "third");
    const third = await work(movedId, "capture", {jobKey:key()});
    assert.ok(third.published, third.message);
    assert.equal((await work(movedId, "points")).points.length, 3);
  });
  await assert.rejects(lstat(original), {code:"ENOENT"});
  assert.deepEqual(await readdir(regular), ["sentinel"]);
  assert.equal(await readFile(join(regular, "sentinel"), "utf8"), "untouched");
  await assert.rejects(lstat(join(root, "outside")), {code:"ENOENT"});
}

await mkdir(root);
try {
  await exercise();
  if (values.fixture) console.log("Trial history ready: Azure Atelier moved to Azure Studio, two generations", basename(root));
  else console.log("Isolated moved history: consent, stale choices, duplicate GUID, hidden and tracked targets, verified points and manual capture OK");
} finally {
  if (!values.fixture) await rm(root, {recursive:true, force:true, maxRetries:4});
}
