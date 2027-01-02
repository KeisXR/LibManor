// node native/tests/history-recovery-add.mjs <Debug history host> [git.exe] [--fixture [<new profile>]]
// The fixture keeps a disposable broken database and location catalog for WinUI.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cp, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { historySession } from "./history-session.mjs";

const key = () => randomUUID().replaceAll("-", "");
const fresh = () => join(tmpdir(), "LibManor-Uno-" + key());
const args = process.argv.slice(2);
if (args.at(-1) === "--fixture") args.push(fresh());
const { values, positionals } = parseArgs({args, allowPositionals:true, options:{fixture:{type:"string"}}});
assert.ok(positionals.length >= 1 && positionals.length <= 2 && positionals[0] === process.argv[2],
  "Specify the isolated Debug host first");
const binary = await readFile(resolve(positionals[0]));
for (const field of ["LIBMANOR_UNO_TEST_NAME", "LibManor-Uno-", "historyWork", "historyRecovery", "addedRoot"])
  assert.ok(binary.includes(field), "Use a Debug host with trial history recovery folder support");
const root = values.fixture ?? fresh();
assert.ok(isAbsolute(root) && root === resolve(root));
assert.equal(relative(tmpdir(), dirname(root)), "");
assert.match(basename(root), /^LibManor-Uno-[a-fA-F0-9]{32}$/);

const trial = join(root, "trial", "uno-live");
const catalog = join(trial, "trial-history-locations.json");
const database = join(trial, "library.sqlite");
const regular = join(root, "app.libmanor.desktop");
const backups = join(root, "Backups");
const external = join(backups, "LibManor-Trial-History");
const marker = join(external, ".libmanor-trial-history");
const project = join(root, "Azure Atelier");
const asset = dir => join(dir, "Assets", "Palette.txt");
const session = run => historySession(root, run, positionals[1] ?? null);
const recovery = call => (action, args = {}) => call("historyRecovery", {action, ...args});
const consent = {confirmed:true};
const absent = path => assert.rejects(lstat(path), {code:"ENOENT"});
const damaged = Buffer.from("Intentionally invalid SQLite in temporary trial only\n".repeat(32));

async function breakDatabase() {
  // The host has exited. Keep the original SQLite files together and ensure
  // the remaining external history is the only way to enter recovery.
  const saved = join(root, "Healthy trial DB");
  await mkdir(saved);
  assert.equal((await readFile(database)).toString("ascii", 0, 16), "SQLite format 3\0");
  const files = await readdir(trial);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const name = basename(database) + suffix;
    if (!files.includes(name)) continue;
    const source = join(trial, name);
    const meta = await lstat(source);
    assert.ok(meta.isFile() && meta.nlink === 1);
    await rename(source, join(saved, name));
  }
  if (files.includes("local-history")) {
    const standard = join(trial, "local-history");
    assert.ok((await lstat(standard)).isDirectory());
    await rename(standard, join(saved, "local-history"));
  }
  await writeFile(database, damaged, {flag:"wx"});
}

async function exercise() {
  process.env.HOME = process.env.USERPROFILE = join(root, "profile");
  process.env.APPDATA = join(root, "profile", "Roaming");
  process.env.LOCALAPPDATA = join(root, "profile", "Local");
  for (const path of [backups, regular, project]) await mkdir(path);
  await writeFile(join(regular, "sentinel"), "untouched");
  for (const name of ["Assets", "Packages", "ProjectSettings", "Library"]) await mkdir(join(project, name));
  await writeFile(join(project, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 2022.3.22f1\n");
  await writeFile(join(project, "Packages", "manifest.json"), '{"dependencies":{}}\n');
  await writeFile(join(project, "Library", "Cache"), "excluded");
  await writeFile(asset(project), "Azure");
  let id, first, second;
  await session(async ({call, work}) => {
    await call("trialStart", {mode:"empty"});
    const {projects} = await call("projectAdd", {path:project});
    id = projects.find(p => relative(project, p.path) === "").id;
    await work(undefined, "enable", {enabled:true, ...consent});
    first = (await work(id, "start", {parent:backups, jobKey:key(), ...consent})).capture;
    assert.ok(first.published, first.message);
    assert.equal(dirname(first.storePath), external);
    await writeFile(asset(project), "Coral");
    second = await work(id, "capture", {jobKey:key()});
    assert.ok(second.published, second.message);
    assert.notEqual(first.pointId, second.pointId);
  });
  await writeFile(asset(project), "Unsaved after both captures");
  const {storePath, storeId, pointId} = first;
  const token = await readFile(marker, "utf8");
  assert.match(token, /^[a-f0-9]{32}$/i);
  for (const dir of [root, join(root, "trial"), trial, external]) assert.ok((await lstat(dir)).isDirectory());
  await rename(catalog, join(root, "Healthy catalog.json"));
  await writeFile(catalog, "{", {flag:"wx"});
  const restored = join(root, "Azure restored");
  let interrupted;

  async function beforeApproval(rescue) {
    const status = await rescue("status");
    assert.ok(status.locationError);
    assert.deepEqual(status.recoveryCandidates, [external]);
    assert.deepEqual((await rescue("stores")).stores, []);
    await assert.rejects(rescue("points", {storeId, verify:true}));
  }
  async function approve(rescue, selected) {
    const added = await rescue("addRoot", {storePath:selected, ...consent});
    assert.equal(added.addedRoot, external);
    assert.deepEqual((await rescue("status")).recoveryCandidates, []);
    for (const inventory of [added, await rescue("stores")]) {
      assert.deepEqual(inventory.stores.map(s => s.storePath), [storePath]);
      assert.equal(inventory.stores[0].storeId, storeId);
    }
    const {points} = await rescue("points", {storeId, verify:true});
    assert.equal(points.length, 2);
    for (const p of [first, second])
      assert.ok(points.some(row => row.available && row.pointId === p.pointId && row.contentId === p.contentId));
  }

  if (!values.fixture) await session(async ({call, work, cancel}) => {
    const rescue = recovery(call);
    await beforeApproval(rescue);
    for (const fields of [{storePath}, {storePath, confirmed:false}, {storePath, storeId, ...consent}])
      await assert.rejects(rescue("addRoot", fields));
    for (const path of [regular, project, trial, backups, "relative", join(storePath, "store.json")])
      await assert.rejects(rescue("addRoot", {storePath:path, ...consent}));
    // A byte-for-byte copy at the original path has a different directory ID.
    const offline = join(root, "Offline");
    await rename(external, offline);
    await cp(offline, external, {recursive:true, errorOnExist:true, force:false});
    assert.deepEqual((await rescue("status")).recoveryCandidates, []);
    await assert.rejects(rescue("addRoot", {storePath:external, ...consent}));
    await rename(external, join(root, "Untrusted copy"));
    await rename(offline, external);
    await beforeApproval(rescue);
    await approve(rescue, external);
    // Approval grants rescue only, never normal access or automatic tracking.
    assert.ok((await work(undefined, "settings")).locationError);
    await assert.rejects(work(id, "points", {verify:true}));
    await assert.rejects(work(id, "capture", {jobKey:key()}));
    await writeFile(marker, key());
    await assert.rejects(rescue("points", {storeId, verify:true}));
    await assert.rejects(rescue("addRoot", {storePath, ...consent}));
    await writeFile(marker, token);
    await approve(rescue, storePath);
    assert.equal((await rescue("describe", {storeId, pointId})).available, true);
    assert.deepEqual(await rescue("confirmInput", {storeId, source:project, ...consent}), {});
    const request = {storeId, pointId, destination:restored};
    interrupted = await rescue("plan", request);
    const jobKey = key();
    cancel(jobKey);
    await assert.rejects(rescue("export", {...request, exportId:interrupted.exportId, jobKey, ...consent}),
      /取消|取り消|中止|キャンセル/);
    await absent(restored);
  });

  await breakDatabase();
  if (values.fixture) return;
  await session(async ({info, call, cancel}) => {
    assert.equal(info.recoveryOnly, true);
    await assert.rejects(call("load"));
    const rescue = recovery(call);
    await beforeApproval(rescue);
    const resume = () => rescue("resume", {storeId, destination:restored, exportId:interrupted.exportId,
      jobKey:key(), ...consent});
    await assert.rejects(resume());
    await approve(rescue, storePath);
    const {incompleteExports} = await rescue("points", {storeId, verify:false});
    assert.ok(incompleteExports.some(p => p.exportId === interrupted.exportId));
    assert.equal((await resume()).destination, restored);
    assert.equal(await readFile(asset(restored), "utf8"), "Azure");
    await absent(join(restored, "Library", "Cache"));
    for (const destination of [project, join(regular, "Copy"), join(external, "Copy"), join(storePath, "Copy")])
      await assert.rejects(rescue("plan", {storeId, pointId, destination}));
    const request = {storeId, pointId:second.pointId, destination:join(root, "Coral restored")};
    const {exportId} = await rescue("plan", request);
    await rescue("export", {...request, exportId, jobKey:key(), ...consent});
    assert.equal(await readFile(asset(request.destination), "utf8"), "Coral");
    const destination = join(root, "Cancelled");
    const discard = await rescue("plan", {storeId, pointId, destination});
    const jobKey = key();
    cancel(jobKey);
    const fields = {storeId, destination, exportId:discard.exportId, ...consent};
    await assert.rejects(rescue("export", {...fields, pointId, jobKey}), /取消|取り消|中止|キャンセル/);
    assert.deepEqual(await rescue("cancelExport", fields), {});
    assert.deepEqual((await rescue("points", {storeId, verify:false})).incompleteExports, []);
    await absent(destination);
  });
  assert.deepEqual(await readFile(database), damaged);
  assert.equal(await readFile(catalog, "utf8"), "{");
  assert.equal(await readFile(asset(project), "utf8"), "Unsaved after both captures");
  assert.equal(await readFile(marker, "utf8"), token);
  assert.deepEqual(await readdir(regular), ["sentinel"]);
  assert.equal(await readFile(join(regular, "sentinel"), "utf8"), "untouched");
  await absent(join(root, "outside"));
}

await mkdir(root); // Never replace an existing directory, even for a fixture.
try {
  await exercise();
  if (values.fixture) console.log("External recovery fixture: Azure Atelier, two captures", basename(root));
  else console.log("Isolated external recovery: rejected copies, scoped approval, damaged DB, resume and export OK");
} finally {
  if (!values.fixture) await rm(root, {recursive:true, force:true, maxRetries:4});
}
