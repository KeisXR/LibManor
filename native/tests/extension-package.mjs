// node native/tests/extension-package.mjs <Debug history host> [git.exe]
// The staged LibManor trial-extension beside the executable is read-only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { historySession } from "./history-session.mjs";

assert.ok(process.argv.length === 3 || process.argv.length === 4, "Specify an isolated Debug history host");
const host = resolve(process.argv[2]);
const binary = await readFile(host);
for (const marker of ["LIBMANOR_UNO_TEST_NAME", "LibManor-Uno-", "historyWork", "prepareExtensionPackage"])
  assert.ok(binary.includes(marker), "Use a Debug trial host with bundled browser extension support");
const bundle = join(dirname(host), "trial-extension");
const version = JSON.parse(await readFile(new URL("../../package.json", import.meta.url))).version;
const root = join(tmpdir(), "LibManor-Uno-" + randomUUID().replaceAll("-", ""));
const trial = join(root, "trial", "uno-live");
const target = join(trial, "browser-extension");
const regular = join(root, "app.libmanor.desktop", "browser-extension");
const manifest = join(target, "manifest.json");
const inventory = join(target, ".vrclibman-files");
const notes = join(target, "personal.txt");
const absent = file => assert.rejects(lstat(file), {code:"ENOENT"});
const session = run => historySession(root, run, process.argv[3] ?? null);
const request = expectedVersion => ({confirmed:true, expectedVersion});
const current = call => call("extensionPackage");
const prepare = (call, expected) => call("prepareExtensionPackage", request(expected));

// Compare every staged file, including nested icons and the license. Never
// edit a file linked to the real build or outside the disposable profile.
const staged = new Map();
async function collect(dir) {
  assert.ok((await lstat(dir)).isDirectory());
  for (const entry of await readdir(dir, {withFileTypes:true})) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) await collect(file);
    else {
      assert.ok(entry.isFile());
      staged.set(relative(bundle, file), await readFile(file));
    }
  }
}
await collect(bundle);
const source = JSON.parse(staged.get("manifest.json"));
assert.equal(source.name, "LibManor");
assert.equal(source.version, version);
assert.equal(source.manifest_version, 3);
assert.ok(staged.has("LICENSE") && staged.has("background.js"));

function checkStatus(status, installed) {
  assert.equal(relative(target, status.path), "");
  assert.equal(status.bundledVersion, version);
  assert.equal(status.installedVersion ?? "", installed);
  assert.equal(status.upToDate, installed === version);
}

async function checkCopy() {
  for (const dir of [root, dirname(trial), trial, target, join(target, "icons")])
    assert.ok((await lstat(dir)).isDirectory());
  assert.ok((await lstat(inventory)).isFile());
  for (const [file, expected] of staged) {
    const path = join(target, file);
    const meta = await lstat(path);
    assert.ok(meta.isFile() && meta.nlink === 1, file);
    assert.ok((await readFile(path)).equals(expected), file);
  }
}

const older = "0.0.1", newer = "65535.0.0";
const changeVersion = value => writeFile(manifest, JSON.stringify({...source, version:value}));
async function exercise() {
  process.env.HOME = process.env.USERPROFILE = join(root, "profile");
  process.env.APPDATA = join(root, "profile", "Roaming");
  process.env.LOCALAPPDATA = join(root, "profile", "Local");
  await mkdir(regular, {recursive:true});
  await writeFile(join(regular, "sentinel"), "original profile");
  await session(async ({call, info}) => {
    assert.equal(info.ready, false);
    for (const op of ["extensionPackage", "prepareExtensionPackage", "revealExtensionPackage"])
      assert.ok(info.capabilities.includes(op), op);
    await call("trialStart", {mode:"empty"});
    assert.equal((await call("status")).listening, false);
    checkStatus(await current(call), "");
    await absent(target);
    for (const fields of [{}, {expectedVersion:""}, {confirmed:true}, {confirmed:false, expectedVersion:""},
      request(older), {...request(""), path:regular}, {...request(""), source:regular}])
      await assert.rejects(call("prepareExtensionPackage", fields));
    await assert.rejects(call("extensionPackage", {path:regular}));
    await assert.rejects(call("revealExtensionPackage", {path:regular}));
    await absent(target);
    checkStatus(await prepare(call, ""), version);
    await checkCopy();
    await writeFile(notes, "keep me", {flag:"wx"});
    await assert.rejects(prepare(call, "")); // A stale dialog cannot replace an existing install.
    // An explicit re-prepare must restore a missing file even at the same version.
    await rename(join(target, "background.js"), join(root, "saved-background.js"));
    checkStatus(await prepare(call, version), version);
    await checkCopy();
    assert.equal((await call("status")).listening, false);
  });

  await changeVersion(older);
  await session(async ({call}) => {
    assert.equal((await call("status")).listening, false);
    await checkCopy(); // Already updated during initialization, before querying the package.
    checkStatus(await current(call), version);
    assert.equal(await readFile(notes, "utf8"), "keep me");
  });
  await changeVersion(newer);
  await session(async ({call}) => {
    assert.equal((await call("status")).listening, false);
    checkStatus(await current(call), newer);
    await assert.rejects(prepare(call, version));
    assert.equal(JSON.parse(await readFile(manifest)).version, newer);
    checkStatus(await prepare(call, newer), version);
    await checkCopy();
    assert.equal(await readFile(notes, "utf8"), "keep me");
  });

  // A matching path and an older manifest alone do not confer ownership.
  await changeVersion(older);
  await rename(inventory, join(root, "saved-inventory"));
  await session(async ({call}) => {
    assert.equal((await call("status")).listening, false);
    assert.equal(JSON.parse(await readFile(manifest)).version, older);
    await assert.rejects(prepare(call, older));
    await absent(inventory);
    assert.equal(await readFile(notes, "utf8"), "keep me");
  });
  assert.deepEqual(await readdir(regular), ["sentinel"]);
  assert.equal(await readFile(join(regular, "sentinel"), "utf8"), "original profile");
  await absent(join(root, "browser-extension"));
  for (const [file, expected] of staged) assert.ok((await readFile(join(bundle, file))).equals(expected), file);
}

await mkdir(root);
try {
  await exercise();
  console.log("Isolated extension package: offline setup, staged files, confirmation, restart updates and ownership OK");
} finally {
  await rm(root, {recursive:true, force:true, maxRetries:4});
}
