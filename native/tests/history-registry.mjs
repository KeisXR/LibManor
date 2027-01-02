// node native/tests/history-registry.mjs <Debug history host> [git.exe] [--fixture <new profile>]
// All corruption is introduced between host runs in a new, isolated profile.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { historySession } from "./history-session.mjs";

const key = () => randomUUID().replaceAll("-", "");
const { values, positionals } = parseArgs({ allowPositionals:true, options:{fixture:{type:"string"}} });
assert.ok(positionals.length >= 1 && positionals.length <= 2 && positionals[0] === process.argv[2],
  "Specify the isolated Debug host first");
const host = await readFile(resolve(positionals[0]));
for (const marker of ["LIBMANOR_UNO_TEST_NAME", "LibManor-Uno-", "historyWork", "repairRegistry", "relinkKey"])
  assert.ok(host.includes(marker), "Use a Debug host with trial history registry repair");
const root = values.fixture ?? join(tmpdir(), "LibManor-Uno-" + key());
assert.ok(isAbsolute(root) && root === resolve(root));
assert.equal(relative(tmpdir(), dirname(root)), "");
assert.match(basename(root), /^LibManor-Uno-[a-fA-F0-9]{32}$/);
const trial = join(root, "trial", "uno-live");
const regular = join(root, "app.libmanor.desktop");
const registry = join(trial, "history_projects.json");
const ledger = join(trial, "import_ledger.json");
const project = join(root, "Azure Atelier");
const asset = join(project, "Assets", "colors.txt");
const session = run => historySession(root, run, positionals[1] ?? null);
const confirmed = {confirmed:true};
const repair = work => work(undefined, "repairRegistry", confirmed);
const json = async path => JSON.parse(await readFile(path, "utf8"));
const broken = Buffer.from('{"truncated":');

async function damage(path) {
  assert.equal(dirname(path), trial);
  for (const dir of [root, join(root, "trial"), trial]) assert.ok((await lstat(dir)).isDirectory());
  const file = await lstat(path);
  assert.ok(file.isFile() && file.nlink === 1);
  await writeFile(path, broken);
}

async function checkArchive(path) {
  const copies = (await readdir(trial)).filter(name =>
    name.startsWith(basename(path) + ".") && name.endsWith(".damaged"));
  assert.equal(copies.length, 1);
  assert.deepEqual(await readFile(join(trial, copies[0])), broken);
}

async function checkRepairable(work, path) {
  const settings = await work(undefined, "settings");
  assert.equal(settings.supported, true);
  assert.equal(settings.enabled, true);
  assert.match(settings.registryError, /^\[履歴修復\]/);
  await assert.rejects(work(undefined, "repairRegistry"), /確認/);
  await assert.rejects(work(undefined, "repairRegistry", {...confirmed, storePath:regular}));
  assert.deepEqual(await readFile(path), broken);
  assert.match((await repair(work)).message, /修復/);
  await checkArchive(path);
  assert.ok(!(await work(undefined, "settings")).registryError);
}

async function exercise() {
  // Keep editor and project discovery local to this test, even while recording is on.
  process.env.HOME = process.env.USERPROFILE = join(root, "profile");
  process.env.APPDATA = join(root, "profile", "Roaming");
  process.env.LOCALAPPDATA = join(root, "profile", "Local");
  await mkdir(regular);
  await writeFile(join(regular, "sentinel"), "untouched");
  for (const dir of ["Assets", "ProjectSettings", "Packages"])
    await mkdir(join(project, dir), {recursive:true});
  await writeFile(join(project, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 2022.3.22f1\n");
  await writeFile(join(project, "Packages", "manifest.json"), '{"dependencies":{}}\n');
  await writeFile(asset, "azure");
  let id, point, store;
  await session(async ({call, work}) => {
    await call("trialStart", {mode:"empty"});
    const {projects} = await call("projectAdd", {path:project});
    id = projects.find(p => p.name === basename(project) && relative(p.path, project) === "").id;
    await work(undefined, "enable", {enabled:true, ...confirmed});
    const {capture} = await work(id, "start", {automatic:true, jobKey:key(), ...confirmed});
    assert.ok(capture.published, capture.message);
    point = capture.pointId;
    const status = await work(id, "status");
    assert.equal(status.automatic, true);
    store = status.storePath;
    assert.equal(dirname(store), join(trial, "local-history"));
    await assert.rejects(repair(work));
    assert.equal((await work(id, "status")).state, "active");
  });

  const [record] = (await json(registry + ".bak")).projects;
  assert.equal(record.storePath, store);
  assert.equal(record.trialAutomatic, true);
  await damage(registry);
  if (values.fixture) return;

  await session(async ({work}) => {
    await assert.rejects(work(id, "repairRegistry", confirmed));
    await work(undefined, "enable", {enabled:false,...confirmed});
    assert.equal((await work(undefined, "settings")).enabled, false);
    await assert.rejects(repair(work));
    assert.deepEqual(await readFile(registry), broken);
    await work(undefined, "enable", {enabled:true,...confirmed});
    await checkRepairable(work, registry);
    const waiting = await work(id, "status");
    assert.equal(waiting.state, "needs_relink");
    assert.equal(waiting.storePath, store);
    assert.ok(typeof waiting.relinkKey === "string" && waiting.relinkKey);
    await assert.rejects(work(id, "capture", {jobKey:key()}));
    await assert.rejects(work(id, "resumeRecording", confirmed));
    const link = {expectedLocation:waiting.relinkKey};
    await assert.rejects(work(id, "relink", link), /確認/);
    await assert.rejects(work(id, "relink", confirmed));
    const changed = (waiting.relinkKey[0] === "0" ? "1" : "0") + waiting.relinkKey.slice(1);
    await assert.rejects(work(id, "relink", {...confirmed, expectedLocation:changed}));
    await assert.rejects(work(id, "relink", {...link, ...confirmed, storePath:regular}));
    assert.equal((await work(id, "status")).state, "needs_relink");
    await work(id, "relink", {...link, ...confirmed});
    await assert.rejects(work(id, "relink", {...link, ...confirmed}));
    const active = await work(id, "status");
    assert.equal(active.state, "active");
    assert.equal(active.automatic, false);
    assert.equal(active.storePath, store);
    const {points} = await work(id, "points", {verify:true});
    assert.deepEqual(points.map(p => [p.pointId, p.available]), [[point, true]]);
    await writeFile(asset, "indigo");
    const captured = await work(id, "capture", {jobKey:key()});
    assert.ok(captured.published, captured.message);
    assert.notEqual(captured.pointId, point);
  });

  // Do not invoke Unity or send packages. Model three possible states of the
  // ledger's last known good copy, then corrupt just the current ledger.
  const entries = ["planned", "started", "completed"].map(phase => ({
    importId:"test-" + phase, projectPath:project, trackingId:record.trackingId,
    storePath:store, beforePointId:point, packageNames:["test.unitypackage"],
    phase, updatedAt:"2026-12-01T12:00:00Z", acknowledged:false
  }));
  const backup = JSON.stringify({version:1, entries});
  await writeFile(ledger, backup);
  await writeFile(ledger + ".bak", backup);
  await damage(ledger);
  await session(async ({work}) => {
    await checkRepairable(work, ledger);
    const state = await work(id, "status");
    assert.equal(state.state, "active");
    assert.equal(state.automatic, false);
    assert.deepEqual(state.alerts.map(a => [a.importId, a.state, a.beforePointId]).sort(),
      [["test-planned", "unknown", point], ["test-started", "unknown", point]]);
    assert.deepEqual((await json(ledger)).entries.map(e => e.phase), ["unknown", "unknown", "completed"]);
    assert.equal((await work(id, "points")).points.length, 2);
    await assert.rejects(repair(work));
  });

  // When neither backup parses, the verified trial directory name is the
  // tracking id. A replacement id would make the next status check fail.
  for (const suffix of ["", ".bak", ".prev"]) await damage(registry + suffix);
  await session(async ({work}) => {
    await repair(work);
    const waiting = await work(id, "status");
    assert.equal(waiting.state, "needs_relink");
    assert.equal(waiting.storePath, store);
    assert.equal((await json(registry)).projects[0].trackingId, basename(store));
    assert.ok(waiting.relinkKey);
    await work(id, "relink", {...confirmed,expectedLocation:waiting.relinkKey});
    assert.equal((await work(id, "points", {verify:true})).points.length, 2);
  });

  // Newer formats must not be replaced by an older backup.
  const future = JSON.stringify({...await json(registry), version:999});
  await writeFile(registry, future);
  await session(async ({work}) => {
    await assert.rejects(repair(work));
    assert.equal(await readFile(registry, "utf8"), future);
  });
  assert.equal(await readFile(asset, "utf8"), "indigo");
  assert.deepEqual(await readdir(regular), ["sentinel"]);
  assert.equal(await readFile(join(regular, "sentinel"), "utf8"), "untouched");
  await assert.rejects(lstat(join(root, "outside")), {code:"ENOENT"});
}

await mkdir(root); // Exclusive for both temporary tests and retained UI fixtures.
try {
  await exercise();
  if (values.fixture) console.log("Trial repair fixture: Azure Atelier, broken registry with valid backup", basename(root));
  else console.log("Isolated history: registry repair, consent, manual relink, ledger recovery and future format protection OK");
} finally {
  if (!values.fixture) await rm(root, {recursive:true, force:true, maxRetries:4});
}
