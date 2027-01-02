// node native/tests/trial-transfer.mjs <Debug host>
// node native/tests/trial-transfer.mjs --fixture <new absolute ZIP path>  (no host)
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { dressPng } from "./history-photo.mjs";
import { archive } from "./stored-archive.mjs";

const version = JSON.parse(await readFile(new URL("../../package.json", import.meta.url))).version;
const counts = { assets: 2, avatars: 1, sets: 1, orders: 1 };
const dress = "999880001", ribbon = "999880002", body = "999880003";
const avatar = "user-transfer-ao", set = "1".repeat(32);
const date = "2026-01-13T09:00:00Z";
const image = dressPng(false);
const thumbnail = "thumbs/" + dress + ".png";
const original = "湖畔のワンピース";
const setName = "湖畔のお出かけ";
const digest = data => createHash("sha256").update(data).digest("hex");

// Version 1 is a fixed array of rows in the fresh schema 19 column order.
// No SQL, tokens, absolute paths or existing library data enter this fixture.
function transfer(title = original, corrupt = false) {
  function product(id, label, category, photo = null) {
    return [
      id, label, "見本の仕立屋", "", "", null, photo, category, 1, null, 0, "[]", "[]", 0,
      1, 1, 1, 0, date, date, null, 0, 0, 1, 0, null, null, null, null, null, 0
    ];
  }
  const data = [
    [product(dress, title, "outfit", thumbnail), product(ribbon, "湖畔のリボン", "accessory"),
      product(body, "あお", "avatar")],
    [], // base_bodies
    [[avatar, "あお", null, "[]", 0, 1, "", null]],
    [dress, ribbon, body].map(id => [id, avatar, "manual"]),
    [[body, avatar]],
    [], // product_variations
    [[dress, "", "Dress.zip", 1024, 0, null, "123456"]],
    [], [], [], // exclusions, purchased_editions, prices
    [["default", "", "blue", "", "", "", "default", 0, 0, null, null, 0, date]],
    [dress, ribbon, body].map(id => ["default", id, 0, date]),
    [], // booth_account_files
    [["10420", date, 500, 0, null, title, date, "test", date, date, "default"]],
    [[1, "10420", 0, dress, title, "見本の仕立屋", 500, 0, 1]],
    [], [], // purchase_labels, purchase_item_labels
    [["initialized", "1"], ["default_booth_account", "default"],
      ["asset-set.v1:" + set, JSON.stringify({
        id: set, name: setName, avatarIds: [avatar], pinned: true, updated: 1, folders: [],
        entries: [dress, ribbon].map(boothId => ({ boothId, files: [] }))
      })]]
  ];
  const files = [["library.json", Buffer.from(JSON.stringify(data))], [thumbnail, image]];
  const entries = files.map(([name, bytes]) => ({ name, size: bytes.length, sha256: digest(bytes) }));
  if (corrupt) entries[1].sha256 = "0".repeat(64); // Valid CRC, invalid image digest.
  const manifest = { format: "libmanor-transfer", version: 1, schema: 19, created: date, app: version, store: false, counts, entries };
  return archive([...files, ["manifest.json", Buffer.from(JSON.stringify(manifest))]]);
}

const id = () => randomUUID().replaceAll("-", "");

async function session(host, root, run) {
  const profile = join(root, "profile");
  const child = spawn(host, ["--uno-trial"], {
    env: { ...process.env, LIBMANOR_UNO_TEST_NAME: basename(root), VRCLIBMAN_DEV_DATA_DIR: root,
      APPDATA: join(profile, "Roaming"), LOCALAPPDATA: join(profile, "Local"), USERPROFILE: profile,
      HOME: profile, ProgramFiles: join(profile, "Programs"), XDG_CONFIG_HOME: join(profile, "Config"),
      XDG_DATA_HOME: join(profile, "Local") },
    windowsHide: true, stdio: ["pipe", "pipe", "ignore"]
  });
  const exit = once(child, "exit");
  const timer = setTimeout(() => child.kill(), 90000);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const progress = [];
  let seq = 0;
  const send = packet => child.stdin.write(JSON.stringify(packet) + "\n");
  async function call(op, fields = {}) {
    send({ seq: ++seq, request: { op, ...fields } });
    for (;;) {
      const { done, value } = await lines.next();
      assert.ok(!done, op + " ended without a response");
      if (!value.startsWith("{")) continue;
      const message = JSON.parse(value);
      if (message.progress?.job === "trial-transfer") progress.push(message.progress);
      if (!("result" in message || "error" in message)) continue;
      assert.equal(message.seq, seq, op);
      if (message.error) throw Error(message.error);
      return message.result;
    }
  }
  try {
    const info = await call("hello", { trial: true, version, protocol: 1 });
    assert.ok(info.isolated === true && info.trial === true && info.version === version && info.protocol === 1,
      "Refusing requests outside the isolated Debug trial");
    const inspect = (path, transferId = id()) => call("trialTransferInspect", { path, transferId });
    const restore = (reviewId, extra = {}) => call("trialTransferRestore",
      { reviewId, transferId: id(), confirmed: true, ...extra });
    const exportZip = (folder, extra = {}) => call("trialTransferExport",
      { folder, transferId: id(), confirmed: true, ...extra });
    const cancel = transferId => send({ op: "cancel", transferId });
    await run({ call, ready: info.ready, progress, inspect, restore, exportZip, cancel });
    assert.equal((await call("shutdown")).stopped, true);
  } finally {
    child.stdin.end();
    try { assert.equal((await exit)[0], 0); } finally { clearTimeout(timer); }
  }
}

async function removeProfile(root) {
  assert.equal(dirname(root), resolve(tmpdir()));
  assert.match(basename(root), /^LibManor-Uno-[A-Za-z0-9]+$/);
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}

async function run(host) {
  // Session::new acquires a lease before hello, so verify isolation support
  // before allowing even the first process to start.
  assert.ok((await lstat(host)).isFile());
  const binary = await readFile(host);
  for (const marker of ["LIBMANOR_UNO_TEST_NAME", "LibManor-Uno-", "VRCLIBMAN_DEV_DATA_DIR",
    ".test-free-bytes", "trialTransferInspect", "trialTransferRestore", "trialTransferExport"]) {
    assert.ok(binary.includes(marker), "Use the isolated Debug host with transfer support");
  }
  const root = await mkdtemp(join(tmpdir(), "LibManor-Uno-"));
  const trial = join(root, "trial"), dest = join(trial, "uno-live");
  // The only output folder exempt from the temp-directory guard on an isolated Debug host.
  const folder = join(root, "export"), ordinaryTemp = join(root, "temporary");
  const path = join(root, "引き継ぎ用.zip");
  const cap = join(trial, ".test-free-bytes");
  const source = transfer();
  const changed = transfer("夕凪のワンピース");
  assert.equal(source.length, changed.length, "same-size replacement");
  async function clean(empty = true) {
    if (empty) await assert.rejects(lstat(dest), { code: "ENOENT" });
    assert.deepEqual((await readdir(trial)).filter(name => name.startsWith(".trial-transfer-")), []);
  }
  async function review(inspect, archivePath = path) {
    const { reviewId, ...summary } = await inspect(archivePath);
    assert.deepEqual(summary, counts);
    assert.match(reviewId, /^[a-f0-9]{32}$/);
    return reviewId;
  }
  async function checkLibrary(call, name, destination = dest) {
    const state = await call("load");
    const product = state.items.find(item => item.id === dress);
    assert.equal(product.title, original);
    assert.equal(product.saved, false);
    assert.equal(product.thumbnail, join(destination, thumbnail));
    assert.deepEqual(await readFile(product.thumbnail), image);
    assert.ok(state.avatars.some(row => row.id === avatar && row.owned && row.name === "あお"));
    assert.deepEqual(state.sets[0].ids, [dress, ribbon]);
    assert.equal(state.sets[0].name, name);
    assert.equal((await call("summary")).orders, counts.orders);
    assert.equal((await call("status")).listening, false);
  }
  async function publish(exportZip) {
    const { filename, ...summary } = await exportZip(folder);
    assert.deepEqual(summary, counts);
    assert.match(filename, /^LibManor-Transfer-\d{8}-\d{6}-[a-f0-9]{8}\.zip$/);
    const file = join(folder, filename);
    assert.ok((await lstat(file)).isFile());
    const bytes = await readFile(file);
    // Transfer v1 stores its JSON uncompressed, so these checks see the actual data.
    assert.ok(bytes.includes("library.json") && bytes.includes("manifest.json"));
    assert.ok(!bytes.includes(basename(root)) && !bytes.includes("uno_trial"));
    return { file, hash: digest(bytes) };
  }
  const edited = "試用版で編集済み";
  let liveExport, stale;
  try {
    await mkdir(folder);
    await mkdir(ordinaryTemp);
    await writeFile(path, source, { flag: "wx" });
    await session(host, root, async ({ ready, inspect, restore, exportZip, cancel, progress }) => {
      assert.equal(ready, false);
      await assert.rejects(exportZip(folder));
      assert.deepEqual(await readdir(folder), []);
      await clean();
      await writeFile(cap, "0", { flag: "wx" });
      await assert.rejects(inspect(path), /空き容量/);
      await rm(cap);
      const stop = id();
      cancel(stop);
      await assert.rejects(inspect(path, stop), /中止/);
      await clean();

      const first = await review(inspect);
      await assert.rejects(restore(first, { confirmed: undefined }), /確認/);
      await assert.rejects(restore(first), /確認/);
      await assert.rejects(restore(await review(inspect), { path }), /確認/);
      await assert.rejects(restore(id()), /確認/);
      const prior = await review(inspect);
      await writeFile(path, transfer(original, true));
      await assert.rejects(inspect(path), /破損/);
      await writeFile(path, source);
      await assert.rejects(restore(prior), /確認/);
      await clean();

      const before = await review(inspect);
      await writeFile(path, changed);
      await assert.rejects(restore(before), /変わり/);
      await writeFile(path, source);
      await assert.rejects(restore(before), /確認/);
      const stoppedReview = await review(inspect);
      const stoppedId = id();
      cancel(stoppedId);
      await assert.rejects(restore(stoppedReview, { transferId: stoppedId }), /中止/);
      await assert.rejects(restore(stoppedReview), /確認/);
      stale = await review(inspect);
      await clean();
      assert.ok(progress.some(msg => msg.state === "done" && msg.current === msg.total && msg.total > 0));
      assert.ok(!JSON.stringify(progress).includes(root));
    });
    await session(host, root, async ({ call, ready, inspect, restore, exportZip, cancel, progress }) => {
      assert.equal(ready, false);
      await assert.rejects(restore(stale), /確認/);
      await clean();
      const accepted = await review(inspect);
      assert.deepEqual(await restore(accepted), { ready: true });
      await checkLibrary(call, setName);
      await call("rename", { setId: set, name: edited });
      for (const invalid of [{ confirmed: undefined }, { confirmed: false }, { confirmed: "true" },
        { transferId: "invalid" }, { folder: undefined }, { filename: "manual.zip" }, { path }]) {
        await assert.rejects(exportZip(folder, invalid));
      }
      for (const blocked of [ordinaryTemp, root, trial, dest, join(dest, "thumbs")]) {
        const before = (await readdir(blocked)).sort();
        await assert.rejects(exportZip(blocked));
        assert.deepEqual((await readdir(blocked)).sort(), before);
      }
      // The otherwise valid destination is inside a synthetic project.
      // Remove only the fixture markers before testing a normal export.
      const versionDir = join(root, "ProjectSettings"), assetsDir = join(root, "Assets");
      await mkdir(versionDir);
      await mkdir(assetsDir);
      const versionFile = join(versionDir, "ProjectVersion.txt");
      await writeFile(versionFile, "m_EditorVersion: 2022.3.22f1\n", { flag: "wx" });
      await assert.rejects(exportZip(folder), /Unity/);
      assert.deepEqual(await readdir(folder), []);
      await rm(versionFile);
      await writeFile(cap, "0", { flag: "wx" });
      await assert.rejects(exportZip(folder), /空き容量/);
      await rm(cap);
      const transferId = id();
      cancel(transferId);
      await assert.rejects(exportZip(folder, { transferId }), /中止/);
      assert.deepEqual(await readdir(folder), []);

      // Export the still-open library before a shutdown can checkpoint recent edits.
      progress.length = 0;
      liveExport = await publish(exportZip);
      await checkLibrary(call, edited);
      assert.ok(progress.some(msg => msg.state === "done" && msg.current === msg.total && msg.total > 0));
      assert.ok(!JSON.stringify(progress).includes(basename(root)));
      assert.deepEqual(await readdir(folder), [basename(liveExport.file)]);
      await clean(false);
    });
    await session(host, root, async ({ call, ready, inspect, restore, exportZip }) => {
      assert.equal(ready, true);
      // An existing profile can export before loading the workspace. Earlier ZIPs must survive.
      const restartedExport = await publish(exportZip);
      assert.notEqual(restartedExport.file, liveExport.file);
      assert.deepEqual((await readdir(folder)).sort(), [basename(liveExport.file), basename(restartedExport.file)].sort());
      assert.equal(digest(await readFile(liveExport.file)), liveExport.hash);
      await review(inspect, restartedExport.file);
      // Settings can inspect a ZIP but cannot replace a previously restored library.
      await assert.rejects(restore(await review(inspect)), /確認|上書き/);
      await checkLibrary(call, edited);
      const inspected = await review(inspect, liveExport.file);
      assert.deepEqual(await call("trialCompare", { source: "current" }),
        { source: "current", current: counts, selected: null });
      await assert.rejects(restore(inspected), /確認|上書き/);
      await checkLibrary(call, edited);
      await clean(false);
    });
    const other = await mkdtemp(join(tmpdir(), "LibManor-Uno-"));
    try {
      const target = join(other, "trial", "uno-live");
      await session(host, other, async ({ call, ready, inspect, restore }) => {
        assert.equal(ready, false);
        const accepted = await review(inspect, liveExport.file);
        await assert.rejects(lstat(target), { code: "ENOENT" });
        assert.deepEqual(await restore(accepted), { ready: true });
        await checkLibrary(call, edited, target);
      });
      await session(host, other, async ({ call, ready }) => {
        assert.equal(ready, true);
        await checkLibrary(call, edited, target);
      });
      assert.equal(digest(await readFile(liveExport.file)), liveExport.hash);
      await assert.rejects(lstat(join(other, "app.libmanor.desktop")), { code: "ENOENT" });
    } finally {
      await removeProfile(other);
    }
    assert.deepEqual(await readFile(path), source);
    await assert.rejects(lstat(join(root, "app.libmanor.desktop")), { code: "ENOENT" });
    console.log("Trial ZIP checks passed: capacity, cancellation, corruption, stale review, restart, live export, fresh-profile restore, image, set, order and overwrite guards");
  } finally {
    await removeProfile(root);
  }
}

const { values, positionals } = parseArgs({ allowPositionals: true, options: { fixture: { type: "string" } } });
if (values.fixture !== undefined) {
  assert.equal(positionals.length, 0, "Fixture mode does not start a host");
  assert.ok(isAbsolute(values.fixture) && extname(values.fixture).toLowerCase() === ".zip");
  await writeFile(values.fixture, transfer(), { flag: "wx" });
  console.log("2.x transfer ZIP fixture", counts);
} else {
  assert.equal(positionals.length, 1, "Specify the Debug host");
  await run(resolve(positionals[0]));
}
