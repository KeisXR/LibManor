// Run only against a Debug host with isolated test profile support.
// node native/tests/trial.mjs <host> --copy-project  (offline copy/restart checks only)
// Add --fixture <absolute %TEMP%/LibManor-Uno-<32 hex MVID>> to seed only the simulated 2.x profile.
// node native/tests/trial.mjs <host> --existing-files  (offline copy, retry and move checks)
// node native/tests/trial.mjs <host> --first-library  (offline first use and restart)
// node native/tests/trial.mjs <host> --download-bridge  (isolated extension and MCP downloads)
// node native/tests/trial.mjs <host> --first-library --batch-unity  (one local batch and restart)
// node native/tests/trial.mjs <host> --editor-batch  (isolated Unity editor installation plans)
// node native/tests/trial.mjs <host> --sync-registration  (local tool probe and isolated registration guards)
// node native/tests/trial.mjs <host> --copy-sources  (installed profiles, offline)
// node native/tests/trial.mjs <host> --source-changes  (post-copy checks, offline)
// Add --fixture <absolute %TEMP%/LibManor-Uno-<32 hex MVID>> for the startup comparison UI.
// node native/tests/trial.mjs <host> --same-name  (Windows, read-only Unity detection)
// node native/tests/trial.mjs <host> --fixture <absolute %TEMP%/LibManor-Uno-<32 hex MVID>>
// With --first-library, seed the four-product library before file registration.
// Add --unity-files only with --first-library --fixture for Coat.obj and
// Palette_Red.obj. Pick the red edition manually in the Windows review.
// Use --partial-editions instead of --unity-files to seed two registered
// Palette.zip editions and one missing edition for the filename shortcut.
// With --fixture alone, seed the simulated 2.x profile and zero free space.
// Do not send a single write until the child confirms the isolated test profile.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { firstLibraryFlow } from "./first-library-flow.mjs";
import { registerUnityBatch } from "./first-library-batch.mjs";
import { once } from "node:events";
import { copyFile, link, lstat, mkdir, mkdtemp, open, readFile, readdir, rm, rmdir, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, toNamespacedPath } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import "../../extension/shared.js";
import { dressPng } from "./history-photo.mjs";
import { unityLink } from "./unity-link.mjs";
import { unityEditor } from "./unity-editor.mjs";
import { editorBatch } from "./editor-batch.mjs";
import { unityPackage } from "./saved-avatars.mjs";
import { agentLink } from "./agent-link.mjs";

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  "first-library": { type: "boolean" }, "unity-files": { type: "boolean" }, "batch-unity": { type: "boolean" },
  "partial-editions": { type: "boolean" }, "download-bridge": { type: "boolean" },
  fixture: { type: "string" }, "unity-editor": { type: "string" }, "copy-project": { type: "boolean" },
  "same-name": { type: "boolean" }, "existing-files": { type: "boolean" }, "sync-registration": { type: "boolean" },
  "copy-sources": { type: "boolean" }, "source-changes": { type: "boolean" }, "editor-batch": { type: "boolean" }
} });
assert.equal(positionals.length, 1, "Specify the Debug host");
if (values["partial-editions"]) assert.ok(values["first-library"] && values.fixture && Object.keys(values).length === 3,
  "Use --partial-editions only with --first-library --fixture");
if (values["batch-unity"]) assert.ok(values["first-library"] && Object.keys(values).length === 2,
  "Use --batch-unity only with --first-library and no other options");
if (values["unity-files"]) assert.ok(values["first-library"] && values.fixture,
  "--unity-files requires --first-library --fixture");
assert.ok(values.fixture === undefined || values["unity-editor"] === undefined, "Choose either fixture or Unity editor mode");
if (values["copy-project"]) assert.ok(Object.keys(values).every(k => k === "copy-project" || k === "fixture"));
if (values["same-name"]) assert.equal(Object.keys(values).length, 1, "Run --same-name alone");
if (values["download-bridge"]) assert.equal(Object.keys(values).length, 1, "Run --download-bridge alone");
if (values["existing-files"]) assert.equal(Object.keys(values).length, 1, "Run --existing-files alone");
if (values["editor-batch"]) assert.equal(Object.keys(values).length, 1, "Run --editor-batch alone");
const debugHost = resolve(positionals[0]);
// The host takes its lease before hello. Refuse a release or an older Debug build.
{
  assert.ok((await lstat(debugHost)).isFile());
  const binary = await readFile(debugHost);
  for (const marker of ["LIBMANOR_UNO_TEST_NAME", "LibManor-Uno-", "VRCLIBMAN_DEV_DATA_DIR", ".test-free-bytes"])
    assert.ok(binary.includes(marker), "Use the isolated Debug host with trial capacity checks");
}

const version = JSON.parse(await readFile(new URL("../../package.json", import.meta.url))).version;
const fixture = JSON.stringify({ products: [{
  boothId: "7331411", title: "試着用ワンピース", boothCategoryName: "3D衣装", description: "試験用の花柄",
  files: [{ filename: "Dress.zip", size: 3 }]
}] });
const db = dir => join(dir, "library.sqlite");
function useDb(dir, run) {
  const conn = new DatabaseSync(db(dir), { open: true });
  try { return run(conn); } finally { conn.close(); }
}

async function host(root, trial, test, { locked = false, interrupt, timeout = 60000, projectProfile = false } = {}) {
  const profile = join(root, "profile");
  const child = spawn(debugHost, [trial ? "--uno-trial" : "--uno-host"], {
    env: { ...process.env, LIBMANOR_UNO_TEST_NAME: basename(root), VRCLIBMAN_DEV_DATA_DIR: root,
      // Match avatar-hero's private VCC, Hub and editor discovery paths.
      ...(projectProfile ? { APPDATA: join(profile, "Roaming"), LOCALAPPDATA: join(profile, "Local"),
        ProgramFiles: join(profile, "Programs"), HOME: profile, USERPROFILE: profile,
        XDG_CONFIG_HOME: join(profile, "Config"), XDG_DATA_HOME: join(profile, "Local") } : {}) },
    windowsHide: true, stdio: ["pipe", "pipe", "ignore"]
  });
  const exit = once(child, "exit");
  const timer = setTimeout(() => child.kill(), timeout);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const events = [];
  const changes = [];
  let interrupted = false;
  let seq = 0;
  async function call(op, fields = {}) {
    child.stdin.write(JSON.stringify({ seq: ++seq, request: { op, ...fields } }) + "\n");
    for (;;) {
      const { value, done } = await lines.next();
      assert.ok(!done, op + " ended without response");
      if (!value.startsWith("{")) continue;
      const message = JSON.parse(value);
      for (const key of ["changed","connectionChanged","unityIndexChanged","inspectionIndexChanged","historyChanged"]) {
        if (!(key in message)) continue;
        assert.deepEqual(message, { [key]:true }, "only the refresh flag should cross the pipe");
        changes.push(key);
      }
      if (message.progress) {
        const allowed = ["job","state","current","total","extractId","background"];
        assert.ok(Object.keys(message.progress).every(key => allowed.includes(key)), "unexpected job detail");
        assert.ok(["running","done","cancelled","error"].includes(message.progress.state));
        events.push(message.progress);
      }
      if (message.downloadProgress) {
        assert.deepEqual(Object.keys(message.downloadProgress).sort(),["phase","received","total"]);
        events.push(message.downloadProgress);
      }
      if (message.agentDownload) {
        assert.deepEqual(Object.keys(message.agentDownload).sort(), ["id","phase","received","total"]);
        events.push({ agent: true, ...message.agentDownload });
      }
      if (interrupt && op === "trialStart" && message.progress?.job === "trial") {
        const { state, current, total } = message.progress;
        // The first image notification precedes the first write. Wait for a
        // later batch. Done follows publication, before the client reads ready.
        if ((interrupt === "copying" && state === "running" && current > 1 && current < total) ||
            (interrupt === "published" && state === "done" && current === total && total > 1)) {
          // Only terminate the disposable child returned by spawn.
          interrupted = child.kill();
          return;
        }
      }
      if (!("result" in message || "error" in message)) continue;
      assert.equal(message.seq, seq, op);
      if (message.error) throw Error(message.error);
      return message.result;
    }
  }
  try {
    const hello = () => call("hello", { protocol: 1, version, trial });
    if (locked) {
      await assert.rejects(hello, /同じライブラリ/);
      return;
    }
    if (trial) {
      await assert.rejects(call("hello", { protocol: 1, version: "0.0.0", trial }), /版が異なります/);
      await assert.rejects(call("load"), /接続/);
      await assert.rejects(call("trialEditions"), /接続/);
    }
    const info = await hello();
    assert.equal(info.isolated, true, "Use a current Debug host. Refusing writes outside a test profile.");
    assert.equal(info.version, version);
    assert.equal(info.trial, trial);
    assert.equal(info.protocol, 1);
    await test(call, info, events, fields => child.stdin.write(JSON.stringify({ op:"cancel", ...fields }) + "\n"), changes);
    if (interrupt) {
      assert.ok(interrupted, "the child did not stop at the requested copy stage: " + interrupt);
      return;
    }
    assert.equal((await call("shutdown")).stopped, true);
  } finally {
    child.stdin.end();
    const [code] = await exit;
    clearTimeout(timer);
    if (!interrupted) assert.equal(code, 0);
  }
}

async function withProfile(test) {
  const root = await mkdtemp(join(tmpdir(), "LibManor-Uno-"));
  try { await test(root, join(root, "app.libmanor.desktop"), join(root, "trial", "uno-live")); }
  finally { await rm(root, { recursive: true, force: true, maxRetries: 4 }); }
}

async function newFixture(root) {
  assert.ok(isAbsolute(root) && root === resolve(root));
  assert.equal(relative(tmpdir(), dirname(root)), "");
  assert.match(basename(root), /^LibManor-Uno-[a-fA-F0-9]{32}$/);
  await mkdir(root); // Exclusive, never reuse a previous trial, even an empty one.
  return root;
}

if (values["first-library"]) {
  async function editions(call) {
    const data = await call("trialEditions");
    assert.deepEqual(Object.keys(data).sort(), ["github", "msstore"]);
    for (const [key, fields] of [["github", 3], ["msstore", 4]]) {
      const channel = data[key];
      if (channel.state === "installed") {
        assert.deepEqual(Object.keys(channel).sort(), ["state", "version"]);
        const parts = channel.version.split(".");
        assert.equal(parts.length, fields);
        assert.ok(parts.every(p => /^(0|[1-9]\d{0,4})$/.test(p) && Number(p) <= 65535));
      } else {
        assert.deepEqual(Object.keys(channel), ["state"]);
        assert.ok(["absent", "unknown"].includes(channel.state));
      }
    }
  }
  const batch = values["batch-unity"];
  const partial = values["partial-editions"];
  assert.ok(Object.keys(values).every(k => ["first-library", "fixture", "unity-files", "batch-unity", "partial-editions"].includes(k)));
  async function run(root, seedOnly) {
    await prepareProjectProfile(root);
    const sample = JSON.parse(execFileSync(process.execPath,
      [fileURLToPath(new URL("first-library.mjs", import.meta.url)), values["unity-files"] || batch || partial ? "--unity" : "--review",
        ...(partial ? ["--editions"] : [])], {
        encoding: "utf8", env: { ...process.env, TEMP: root, TMP: root, TMPDIR: root }
      }));
    const { prepare, create, verify } = firstLibraryFlow(await readFile(sample.json, "utf8"), sample.wardrobe);
    let afterRestart = verify;
    await host(root, true, async (call, info) => {
      assert.equal(info.ready, false);
      await editions(call);
      if (partial) {
        const library = JSON.parse(await readFile(sample.json, "utf8"));
        const id = "999970011", filename = "Palette.zip";
        const files = library.products.find(p => p.boothId === id).files;
        files.push({ ...files.find(f => f.filename === filename), variation: "紫" });
        const blue = join(sample.wardrobe, "Blue");
        await mkdir(blue);
        await writeFile(join(blue, filename), await readFile(join(sample.root, "Blue", filename)), { flag: "wx" });
        await call("trialStart", { mode: "empty" });
        assert.equal((await call("json", { json: JSON.stringify(library), extractAfter: true })).result.inserted, 4);
        await call("folder", { path: sample.wardrobe });
        for (const [path, variation] of [[sample.wardrobe, "赤"], [blue, "青"]]) {
          const { entries } = await call("previewFiles", { path });
          const row = entries.find(e => e.filename === filename && basename(dirname(e.path)) === basename(path));
          assert.ok(row.choices.some(c => c.boothId === id && c.variation === variation && !c.registered));
          const selections = [{ path: row.path, size: row.size, boothId: id, filename, variation }];
          assert.deepEqual(await call("registerFiles", { path, selections }), { registered: 1, errors: [] });
        }
        const rows = (await call("files", { id })).filter(f => f.file === filename);
        assert.deepEqual(rows.filter(f => f.saved && f.canUnityOpen).map(f => f.variation).sort(), ["赤", "青"].sort());
        assert.deepEqual(rows.filter(f => !f.saved).map(f => f.variation), ["紫"]);
        const item = (await call("load")).items.find(p => p.id === id);
        const detail = item.fileDetails.find(f => f.name === filename);
        assert.deepEqual(detail.sharedEditions.filter(e => e.status === "保存済み").map(e => e.variation).sort(),
          ["赤", "青"].sort());
        assert.equal(detail.status, "保存済み");
        assert.deepEqual(detail.sharedEditions.filter(e => e.status === "未取得").map(e => e.variation), ["紫"]);
      } else if (seedOnly) {
        const { palette } = await prepare(call);
        if (values["unity-files"]) {
          assert.equal(palette.status, "review");
          assert.ok(palette.choices.every(choice => choice.boothId === "999970011" && !choice.registered));
          console.log("Palette.zip contains Palette_Red.obj. Select 赤 in the review.");
        }
      } else if (batch) {
        afterRestart = await registerUnityBatch(call, sample.wardrobe, await prepare(call));
      } else await create(call);
    }, { projectProfile: true });
    if (seedOnly) return;
    await host(root, true, async (call, info) => {
      assert.equal(info.ready, true);
      await editions(call);
      await afterRestart(call);
    }, { projectProfile: true });
  }
  if (values.fixture !== undefined) {
    await run(await newFixture(values.fixture), true);
    console.log(partial ? "Search Palette.zip to choose 赤 or 青. 紫 is not saved."
      : "Isolated trial ready for file review. No files registered.");
    process.exit(0);
  }
  await withProfile(root => run(root, false));
  console.log(batch ? "Batch registration, red edition, Unity candidates and restart OK"
    : "Empty trial, JSON preview, avatar, edition, pin and restart OK");
  process.exit(0);
}

async function seedSource(root, old, { extend, ...options } = {}) {
  await host(root, false, async call => {
    await call("json", { json: fixture });
    await call("prices", { show: false });
    const ids = ["7331411"];
    await call("classify", { ids, genre: "髪型" });
    await call("create", { name: "いつもの衣装", ids });
    if (extend) await extend(call);
  }, options);
  await mkdir(join(old, "thumbs"), { recursive: true });
  // Include committed WAL pages even on an abrupt host exit.
  useDb(join(root, "uno-live"), conn => conn.prepare("VACUUM INTO ?").run(db(old)));
}

async function prepareProjectProfile(root) {
  for (const dir of ["Roaming", "Local"]) {
    await mkdir(join(root, "profile", dir), { recursive: true });
    await mkdir(join(root, "profile", "AppData", dir), { recursive: true });
  }
}

// The general copy smoke test has 205 orders with no detail rows. Here the
// 200th and 201st orders are gifts, and the latter has two distinct items.
function seedCopiedPurchases(conn) {
  assert.equal(conn.prepare("SELECT count(*) AS n FROM purchase_orders").get().n, 0);
  conn.exec(`
    BEGIN IMMEDIATE;
    INSERT INTO product_exclusions(booth_id,excluded_at) VALUES('7333913','2026-06-01');
    UPDATE products SET received_gift=1 WHERE booth_id='7331411';
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 205)
      INSERT INTO purchase_orders(order_id,ordered_at,total_yen,gift_detected,gift_override,
                                 source,recorded_at,updated_at,detail_read_at)
        SELECT CAST(100000+i AS TEXT),'2026-06-01',1400+i,i IN (156,6,4),
               CASE i WHEN 5 THEN 1 WHEN 4 THEN 0 END,
               'history','2026-06-01','2026-06-01','2026-06-01' FROM n;
    INSERT INTO purchase_items(order_id,position,booth_id,name,shop,price_yen,boost_yen)
      SELECT order_id,0,'9'||order_id,'月夜の布 '||order_id,'若葉工房',total_yen-200,200
      FROM purchase_orders;
    INSERT INTO purchase_items(order_id,position,booth_id,name,shop,price_yen,boost_yen)
      VALUES('100005',1,'7333913','特典の花飾り','若葉工房',0,0);
    COMMIT;
  `);
}

async function verifyCopiedPurchases(call, requestedLimit) {
  const limit = Math.min(requestedLimit, 200);
  const pages = [];
  for (let offset = 0; offset < 205; offset += limit) {
    const page = await call("orders", { query: { offset, limit: requestedLimit } });
    assert.deepEqual([page.total, page.offset, page.limit, page.orders.length],
      [205, offset, limit, Math.min(limit, 205 - offset)]);
    assert.deepEqual([page.status.orders, page.status.items, page.status.pendingDetails, page.status.showPrices],
      [205, 206, 0, false]);
    pages.push(...page.orders);
  }
  // All dates tie. Check the ID tie-breaker at every boundary and verify
  // that no order or detail vanishes, repeats or moves to a different order.
  assert.deepEqual(pages.map(o => o.orderId), Array.from({ length: 205 }, (_, i) => String(100205 - i)));
  for (const order of pages) {
    assert.equal(order.detailRead, true);
    assert.equal(order.items.length, order.orderId === "100005" ? 2 : 1);
    const item = order.items[0];
    const price = 1200 + Number(order.orderId) - 100000;
    assert.deepEqual([item.boothId, item.name, item.priceYen, item.boostYen, item.amountYen, order.totalYen],
      ["9" + order.orderId, "月夜の布 " + order.orderId, price, 200, price + 200, price + 200]);
  }
  assert.deepEqual(pages.slice(199, 202).map(o => [o.giftDetected, o.giftOverride, o.gift]),
    [[true, null, true], [false, true, true], [true, false, false]]);
  const extra = pages[200].items[1];
  assert.deepEqual([extra.boothId, extra.excluded, extra.amountYen], ["7333913", true, 0]);
  const gifts = await call("orders", { query: { gift: true, offset: 200, limit: 50 } });
  assert.deepEqual([gifts.total, gifts.offset, gifts.status.showPrices], [3, 0, false]);
  assert.deepEqual(gifts.orders.map(o => o.orderId), ["100156", "100006", "100005"]);
  const match = await call("orders", { query: { query: "花飾り 若葉工房", gift: true } });
  assert.deepEqual(match.orders.map(o => [o.orderId, o.items.length]), [["100005", 2]]);
  const summary = await call("summary");
  assert.deepEqual([summary.orders, summary.items, summary.showPrices, summary.totalYen],
    [205, 206, false, 205 * 1400 + 205 * 206 / 2]);
  assert.deepEqual([summary.giftItems, summary.giftYen, summary.receivedItems, summary.receivedUncheckedItems],
    [4, 1556 + 1406 + 1405, 1, 1]);
}

// Both the original manual project and the download live outside either DB.
// A copy must preserve the registrations, not move the files or automatically
// authorize the old folder as the trial's destination.
async function copiedProject(root, old, dest, seedOnly = false) {
  const folder = join(root, "Wardrobe");
  const filename = "Clover.unitypackage", variation = "若葉版", boothId = "7333911";
  const path = join(folder, filename);
  const payload = unityPackage("3".repeat(32), "Assets/Clover/Clover.txt", "Clover\n");
  const project = join(root, "若葉の試着室");
  const contents = new Map([
    ["ProjectSettings/ProjectVersion.txt", "m_EditorVersion: 2022.3.22f1\n"],
    ["Packages/manifest.json", JSON.stringify({ dependencies: {} })],
    ["Packages/vpm-manifest.json", JSON.stringify({ locked: { "com.vrchat.avatars": { version: "3.10.6" } } })],
    ["Assets/Notes.txt", "Fixture\n"],
    ["Assets/Notes.txt.meta", "fileFormatVersion: 2\nguid: " + "4".repeat(32) + "\n"]
  ]);
  await mkdir(folder);
  await writeFile(path, payload, { flag: "wx" });
  for (const [file, body] of contents) {
    await mkdir(dirname(join(project, file)), { recursive: true });
    await writeFile(join(project, file), body, { flag: "wx" });
  }
  const projectEntries = async () => (await readdir(project, { recursive: true })).sort();
  const initialEntries = await projectEntries();
  const options = { projectProfile: true };
  await prepareProjectProfile(root);
  let avatarId, id, originalStamp;
  await seedSource(root, old, { ...options, async extend(call) {
    assert.equal((await call("projects")).projects.length, 0);
    await call("json", { json: JSON.stringify({ products: [
      { boothId: "7333912", title: "若葉の試着用素体", boothCategoryName: "3D衣装" },
      { boothId: "7333913", title: "特典の花飾り", boothCategoryName: "3D衣装" },
      { boothId, title: "若葉のクローバー", boothCategoryName: "3D衣装",
        files: [{ filename, variation, downloadableId: "650391", sizeBytes: payload.length }] }
    ] }) });
    const owned = await call("owned", { id: "7333912", name: "若葉の試着用素体" });
    assert.equal(owned.kind, "registered");
    avatarId = owned.avatarId;
    await call("productUpdate", { update: { boothId, avatarIds: [avatarId], purchasedEditions: { mode: "all" } } });
    await call("folder", { path: folder });
    const [entry] = (await call("previewFiles", { path: folder })).entries;
    assert.equal(entry.status, "matched");
    assert.equal(toNamespacedPath(entry.path), toNamespacedPath(path));
    assert.equal(entry.choices[0].boothId, boothId);
    const selections = [{ path: entry.path, size: entry.size, boothId, filename, variation }];
    assert.equal((await call("registerFiles", { path: folder, selections })).registered, 1);
    const [saved] = await call("files", { id: boothId });
    assert.ok(saved.saved && saved.canUnityOpen && saved.stamp);
    originalStamp = saved.stamp;
    const [added] = (await call("projectAdd", { path: project })).projects;
    assert.equal(added.path, project);
    assert.match(added.id, /^[0-9a-f]{16}$/);
    id = added.id;
    await call("projectAvatar", { id, avatarId, linked: true });
  } });
  useDb(old, seedCopiedPurchases);
  if (seedOnly) {
    await writeFile(join(old, "thumbs", "7331411.png"), dressPng(true), { flag: "wx" });
    await assert.rejects(lstat(dest), { code: "ENOENT" });
    return;
  }
  // VACUUM INTO creates a rollback-mode database. Real 2.x installations
  // normally exit with a checkpointed WAL-mode database and no sidecars.
  if (process.platform === "win32") {
    useDb(old, conn => assert.equal(conn.prepare("PRAGMA journal_mode=WAL").get().journal_mode, "wal"));
  }
  const original = await readFile(db(old));
  const originalFiles = (await readdir(old)).sort();
  const thumbnails = Array.from({ length: 128 }, (_, i) => String(i)).sort();
  for (const name of thumbnails) await writeFile(join(old, "thumbs", name), "fixture", { flag: "wx" });
  async function unchanged() {
    assert.ok((await readFile(db(old))).equals(original), "the 2.x database changed");
    if (process.platform === "win32")
      assert.deepEqual((await readdir(old)).sort(), originalFiles, "SQLite created sidecars in the 2.x profile");
    assert.deepEqual((await readdir(join(old, "thumbs"))).sort(), thumbnails);
    assert.deepEqual(await readdir(folder), [filename]);
    assert.ok((await readFile(path)).equals(payload), "the original package changed");
    assert.deepEqual(await projectEntries(), initialEntries);
    for (const [file, body] of contents) assert.equal(await readFile(join(project, file), "utf8"), body);
  }
  async function findReferences(call) {
    const state = await call("load");
    const item = state.items.find(row => row.id === boothId);
    assert.ok(item?.saved && item.coverage.eligible.includes(avatarId));
    assert.deepEqual(item.files, [filename]);
    const { projects } = await call("projects");
    assert.equal(projects.length, 1);
    const [row] = projects;
    assert.equal(row.id, id);
    assert.equal(row.source, "manual");
    assert.equal(row.path, project);
    assert.equal(row.state, "ok");
    assert.equal(row.kind, "avatar");
    assert.deepEqual(row.avatars.map(a => a.id), [avatarId]);
    const files = await call("files", { id: boothId });
    assert.equal(files.length, 1);
    const [file] = files;
    assert.ok(file.saved);
    assert.equal(file.path, path);
    assert.equal(file.file, filename);
    assert.equal(file.variation, variation);
    assert.equal(file.verifiedBytes, payload.length);
    assert.equal(file.stamp, originalStamp);
    return { id: boothId, path: file.path, stamp: file.stamp };
  }
  // Stop during the first copy. Retry only after a fresh review, then drop
  // the reply to the successful retry to exercise both sides of publication.
  for (const interrupt of ["copying", "published"]) {
    await host(root, true, async (call, info) => {
      assert.equal(info.ready, false);
      await assert.rejects(call("trialStart", { mode: "copy" }), /確認/);
      const review = await call("trialInspect", { source: "libmanor", includeCounts: true });
      assert.equal(review.source, "libmanor");
      assert.deepEqual(review.counts, { orders: 205, items: 206, sets: 1, projects: 1, excluded: 1, localFiles: 1 });
      assert.ok(review.canCopy);
      assert.equal(review.files, thumbnails.length + 1);
      assert.equal(review.imageBytes, thumbnails.length * Buffer.byteLength("fixture"));
      assert.equal(await call("trialStart", { mode: "copy", source: "libmanor" }), undefined);
    }, { ...options, interrupt });
    await unchanged();
    if (interrupt === "copying") await assert.rejects(lstat(dest), { code: "ENOENT" });
  }
  assert.ok((await lstat(db(dest))).isFile());
  assert.deepEqual((await readdir(join(dest, "thumbs"))).sort(), thumbnails);
  await host(root, true, async (call, info) => {
    assert.equal(info.ready, true);
    await assert.rejects(call("trialStart", { mode: "copy" }), /上書き/);
    await assert.rejects(call("trialInspect"), /上書き/);
    const request = await findReferences(call);
    await verifyCopiedPurchases(call, 50);
    assert.equal((await call("status")).folder, "");
    await assert.rejects(call("packages", request), /ライブラリ.*中のファイル/);
    assert.deepEqual(await call("packages", { ...request, checkFolder: true }), { needsFolder: true });
    // Both choices are existing directories, but only Wardrobe contains
    // the verified local package. Failed recovery must leave roots untouched.
    const other = join(root, "Empty");
    await mkdir(other);
    const choice = { path: folder, unitySource: request };
    const recovery = { ...choice, confirmed: true };
    for (const denied of [
      choice, { ...recovery, path: other },
      { ...recovery, unitySource: { ...request, stamp: null } },
      { ...recovery, unitySource: { ...request, remoteSource: {} } },
      { ...recovery, unitySource: { ...request, stamp: "outdated" } },
      { ...recovery, unitySource: { ...request, id: "7331411" } }
    ]) {
      await assert.rejects(call("folder", denied));
      const status = await call("status");
      assert.equal(status.folder, "");
      assert.equal(status.remote, "");
    }
    await call("folder", recovery);
    assert.equal((await call("status")).folder, folder);
    await assert.rejects(call("folder", recovery));
  }, options);
  await unchanged();
  await host(root, true, async (call, info) => {
    assert.equal(info.ready, true);
    assert.equal((await call("status")).folder, folder);
    const request = await findReferences(call);
    await verifyCopiedPurchases(call, 205);
    await assert.rejects(call("folder", { path: folder, unitySource: request, confirmed: true }));
    const listing = await call("packages", { ...request, checkFolder: true });
    assert.equal(listing.kind, "package");
    assert.equal(listing.stamp, originalStamp);
    assert.deepEqual(listing.packages.map(p => [p.entry, p.name, p.size]), [["", filename, payload.length]]);
    // The index is regenerated in the isolated profile. Check that the saved
    // edition can actually be found under this project's missing products.
    const scan = await call("projectScan", { id });
    assert.ok(scan.complete && !scan.stale && scan.scannedAt);
    const result = await call("projectContents", { id, suggestions: true });
    assert.deepEqual(result.suggestedIds, [boothId]);
    assert.equal(result.suggestions[0].localFiles, 1);
    const product = result.products.find(p => p.boothId === boothId);
    assert.equal(product?.verdict, "missing");
    assert.deepEqual(product.packages.map(p => p.sourcePath), [path]);
    const needs = await call("projectNeeds", { id, boothId });
    assert.deepEqual(needs.files.map(f => [f.name, f.variation, f.count]), [[filename, variation, 1]]);
  }, options);
  await unchanged();
}

async function retryExistingFiles(root) {
  await prepareProjectProfile(root);
  const source = join(root, "Downloads"), library = join(root, "Wardrobe");
  const boothId = "7333921", destination = join(library, boothId);
  // Interleave two successful copies with two collisions. Even a collision
  // of the same size must preserve the existing bytes and remain unregistered.
  const editions = [
    { filename: "A.zip", variation: "春", body: "spring" },
    { filename: "B.zip", variation: "夏", body: "blue", existing: "pink" },
    { filename: "C.zip", variation: "秋", body: "autumn" },
    { filename: "D.zip", variation: "冬", body: "snow", existing: "keep this file" }
  ];
  const names = editions.map(e => e.filename);
  const collisions = editions.filter(e => e.existing).map(e => e.filename);
  const unknown = "Unknown.zip";
  await mkdir(source);
  await mkdir(destination, { recursive: true });
  for (const { filename, body, existing } of editions) {
    await writeFile(join(source, filename), body, { flag: "wx" });
    if (existing) await writeFile(join(destination, filename), existing, { flag: "wx" });
  }
  await writeFile(join(source, unknown), "unmatched", { flag: "wx" });

  await host(root, true, async call => {
    await call("trialStart", { mode: "empty" });
    const catalog = await call("catalogInfo");
    assert.ok(catalog.count > 0 && catalog.credit && catalog.author, "拡張を接続せずに対応表を確認できる");
    const files = editions.map(({ filename, variation, body }) => ({ filename, variation, sizeBytes: Buffer.byteLength(body) }));
    await call("json", { json: JSON.stringify({ products: [
      { boothId, title: "季節の衣装", boothCategoryName: "3D衣装", files }
    ] }) });
    await call("folder", { path: library });
    async function preview(remaining) {
      const { entries, truncated } = await call("previewFiles", { path: source });
      assert.equal(truncated, false);
      assert.deepEqual(entries.map(e => e.filename).sort(), [...names, unknown]);
      const other = entries.find(e => e.filename === unknown);
      assert.equal(other.status, "unmatched");
      assert.deepEqual(other.choices, []);
      for (const { filename, variation, sizeBytes } of files) {
        const entry = entries.find(e => e.filename === filename);
        const registered = !remaining.includes(filename);
        assert.equal(entry.status, registered ? "registered" : "matched");
        assert.equal(entry.size, sizeBytes);
        assert.equal(entry.choices.length, 1);
        assert.equal(entry.choices[0].registered, registered);
        assert.equal(entry.choices[0].boothId, boothId);
        assert.equal(entry.choices[0].variation, variation);
        assert.equal(entry.choices[0].filename, filename);
      }
      // Build the next request only from the new preview, never from an
      // error message or the selections submitted on the preceding attempt.
      const selections = entries.filter(e => e.status === "matched").map(({ path, size, stamp, choices }) => {
        const { boothId, filename, variation } = choices[0];
        return { path, size, stamp, boothId, filename, variation };
      });
      assert.deepEqual(selections.map(s => s.filename).sort(), remaining);
      return selections;
    }
    async function verify(retried) {
      const registered = await call("files", { id: boothId });
      assert.deepEqual(registered.map(f => f.file).sort(), names);
      assert.deepEqual((await readdir(source)).sort(), [...names, unknown]);
      assert.deepEqual((await readdir(destination)).sort(), names);
      assert.equal(await readFile(join(source, unknown), "utf8"), "unmatched");
      for (const { filename, body, existing } of editions) {
        assert.equal(await readFile(join(source, filename), "utf8"), body);
        assert.equal(await readFile(join(destination, filename), "utf8"), existing ?? body);
        const row = registered.find(f => f.file === filename);
        const expected = existing ? (retried ? join(source, filename) : "") : join(destination, filename);
        assert.equal(row.saved, expected !== "");
        assert.equal(toNamespacedPath(row.path), toNamespacedPath(expected));
      }
    }
    const report = await call("registerFiles", { path: source, folder: library, copy: true,
      placementReceipts: true, selections: await preview(names) });
    assert.equal(report.registered, 2);
    assert.equal(report.errors.length, collisions.length);
    assert.deepEqual(report.placements, []);
    for (const filename of collisions)
      assert.ok(report.errors.some(error => error.startsWith(filename + ": ") && error.includes("同名")));
    await verify(false);
    const pending = await preview(collisions);
    assert.deepEqual(await call("registerFiles", { path: source, copy: false, selections: pending }),
      { registered: 2, errors: [] });
    await verify(true);
    await preview([]);
  }, { projectProfile: true });
}

async function moveExistingFiles(root) {
  await prepareProjectProfile(root);
  const source = join(root, "Downloads"), library = join(root, "Wardrobe"), other = join(root, "Other");
  const boothId = "7333922", destination = join(library, boothId);
  const originals = new Map([
    ["A.zip", "first"], ["B.zip", "blue"], ["C.zip", "unchanged"], ["D.zip", "local"], ["E.zip", "last"]
  ]);
  const names = [...originals.keys()];
  await mkdir(source);
  await mkdir(other);
  await mkdir(destination, { recursive: true });
  for (const [name, body] of originals) await writeFile(join(source, name), body, { flag: "wx" });
  await writeFile(join(destination, "B.zip"), "pink", { flag: "wx" });
  await host(root, true, async call => {
    await call("trialStart", { mode: "empty" });
    const files = [...originals].map(([filename, body]) => ({ filename, sizeBytes: Buffer.byteLength(body) }));
    await call("json", { json: JSON.stringify({ products: [
      { boothId, title: "移動用の衣装", boothCategoryName: "3D衣装", files }
    ] }) });
    await call("folder", { path: library });
    const preview = async () => (await call("previewFiles", { path: source })).entries;
    const local = (await preview()).find(e => e.filename === "D.zip");
    assert.equal(local.status, "matched");
    const { filename, variation } = local.choices[0];
    assert.deepEqual(await call("registerFiles", { path: source, selections: [
      { path: local.path, size: local.size, boothId, filename, variation }
    ] }), { registered: 1, errors: [] });

    // Include a registered row deliberately to exercise the host independently
    // of the UI, which never offers it for a move.
    const entries = await preview();
    assert.deepEqual(entries.map(e => e.filename), names);
    const selections = entries.map(({ path, size, stamp, status, choices }) => {
      assert.equal(typeof stamp, "string");
      assert.ok(stamp.length > 0);
      assert.equal(choices.length, 1);
      const { filename, variation, registered } = choices[0];
      assert.equal(registered, filename === "D.zip");
      assert.equal(status, registered ? "registered" : "matched");
      return { path, size, stamp, boothId, filename, variation };
    });
    async function verify(moved) {
      const rows = await call("files", { id: boothId });
      assert.deepEqual(rows.map(row => row.file).sort(), names);
      assert.deepEqual((await readdir(source)).sort(), names.filter(name => !moved.includes(name)));
      assert.deepEqual((await readdir(destination)).sort(), [...moved, "B.zip"].sort());
      assert.deepEqual(await readdir(other), []);
      assert.equal(await readFile(join(destination, "B.zip"), "utf8"), "pink");
      for (const [name, body] of originals) {
        const location = join(moved.includes(name) ? destination : source, name);
        assert.equal(await readFile(location, "utf8"), body);
        const row = rows.find(f => f.file === name);
        const saved = moved.includes(name) || name === "D.zip";
        assert.equal(row.saved, saved);
        assert.equal(toNamespacedPath(row.path), saved ? toNamespacedPath(location) : "");
      }
    }
    const request = { path: source, folder: library, selections };
    const confirmed = { ...request, confirmed: true };
    // A malformed final row must not cause the earlier valid row to move.
    const missing = { ...selections.at(-1) };
    delete missing.stamp;
    for (const denied of [request, { ...request, confirmed: false }, { ...confirmed, folder: other },
      { ...confirmed, selections: [...selections.slice(0, -1), missing] }]) {
      await assert.rejects(call("moveFiles", denied));
      await verify([]);
    }

    // Change just the mtime. Keep the original selection for the stale request.
    const changed = join(source, "C.zip");
    await utimes(changed, (await lstat(changed)).atime, new Date("2001-02-03T04:05:06Z"));
    const fresh = (await preview()).find(e => e.filename === "C.zip");
    const stale = selections.find(s => s.filename === "C.zip");
    assert.equal(fresh.size, stale.size);
    assert.ok(typeof fresh.stamp === "string" && fresh.stamp.length > 0);
    assert.notEqual(fresh.stamp, stale.stamp);
    const report = await call("moveFiles", { ...confirmed, placementReceipts: true });
    assert.equal(report.registered, 2);
    assert.equal(report.errors.length, 3);
    assert.deepEqual(report.placements, []);
    for (const [name, reason] of [["B.zip", /同じ名前|同名/], ["C.zip", /変更|変わ/], ["D.zip", /登録済み/]])
      assert.ok(report.errors.some(error => error.startsWith(name + ": ") && reason.test(error)), name);
    await verify(["A.zip", "E.zip"]);
  }, { projectProfile: true });
}

async function existingPlacements(root, move) {
  await prepareProjectProfile(root);
  const source = join(root, "Downloads"), library = join(root, "Wardrobe");
  const boothId = "7333923", destination = join(library, boothId);
  // The browser suffix must disappear on placement. Two editions of the
  // same filename and size must still resolve to just the selected edition.
  const selected = [
    { disk: "Coat.zip", filename: "Coat.zip", variation: "通常", body: "coat" },
    { disk: "Palette (1).zip", filename: "Palette.zip", variation: "赤", body: "scarlet" }
  ];
  const legacy = { disk: "Legacy.zip", filename: "Legacy.zip", variation: "旧", body: "legacy" };
  const inputs = [...selected, legacy];
  await mkdir(source);
  await mkdir(library);
  for (const { disk, body } of inputs) await writeFile(join(source, disk), body, { flag: "wx" });
  await host(root, true, async call => {
    await call("trialStart", { mode: "empty" });
    const files = inputs.map(({ filename, variation, body }) => ({ filename, variation, sizeBytes: Buffer.byteLength(body) }));
    files.push({ ...files[1], variation: "青" });
    await call("json", { json: JSON.stringify({ products: [
      { boothId, title: "配色の衣装", boothCategoryName: "3D衣装", files }
    ] }) });
    await call("folder", { path: library });
    const op = move ? "moveFiles" : "registerFiles";
    const request = move ? { path: source, folder: library, confirmed: true } : { path: source, copy: true };
    const confirmed = { ...request, folder: library, placementReceipts: true };
    async function preview(items) {
      const { entries } = await call("previewFiles", { path: source });
      return items.map(({ disk, filename, variation }) => {
        const { path, size, stamp, choices } = entries.find(e => e.filename === disk);
        assert.ok(stamp.startsWith(size + ":"));
        assert.ok(choices.some(c => !c.registered && c.boothId === boothId &&
          c.filename === filename && c.variation === variation));
        return { path, size, stamp, boothId, filename, variation };
      });
    }
    if (!move) {
      const [stale, last] = await preview(selected);
      await assert.rejects(call(op, { ...confirmed, folder: source, selections: [stale] }));
      await assert.rejects(call(op, { ...confirmed, selections: [stale, { ...last, stamp: null }] }));
      await utimes(stale.path, (await lstat(stale.path)).atime, new Date("2001-02-03T04:05:06Z"));
      const [fresh] = await preview(selected);
      assert.equal(stale.size, fresh.size);
      assert.notEqual(stale.stamp, fresh.stamp);
      const rejected = await call(op, { ...confirmed, selections: [stale] });
      assert.equal(rejected.registered, 0);
      assert.equal(rejected.errors.length, 1);
      assert.match(rejected.errors[0], /変更|変わ/);
      assert.deepEqual(rejected.placements, []);
      assert.deepEqual(await readdir(library), []);
      assert.ok((await call("files", { id: boothId })).every(row => !row.saved));
    }
    const report = await call(op, { ...confirmed, selections: await preview(selected) });
    assert.deepEqual(report.errors, []);
    assert.equal(report.registered, selected.length);
    assert.equal(report.placements.length, selected.length);
    const rows = await call("files", { id: boothId });
    const placed = (await call("previewFiles", { path: destination })).entries;
    assert.deepEqual(placed.map(e => e.filename).sort(), selected.map(e => e.filename).sort());
    assert.equal(rows.filter(row => row.saved).length, selected.length);
    const blue = rows.find(row => row.file === "Palette.zip" && row.variation === "青");
    assert.ok(blue && !blue.saved && !blue.path && !blue.stamp);
    for (const { disk, filename, variation, body } of selected) {
      const receipt = report.placements.find(p => p.filename === filename && p.variation === variation);
      const row = rows.find(f => f.file === filename && f.variation === variation);
      const { stamp, size } = placed.find(e => e.filename === filename);
      assert.deepEqual(receipt, { boothId, variation, filename, path: row.path, stamp });
      assert.ok(row.saved && isAbsolute(receipt.path));
      assert.equal(toNamespacedPath(receipt.path), toNamespacedPath(join(destination, filename)));
      assert.equal(await readFile(receipt.path, "utf8"), body);
      assert.equal(row.verifiedBytes, Buffer.byteLength(body));
      assert.ok(stamp.startsWith(size + ":"));
      assert.equal(row.stamp, size + ":Some(" + stamp.slice(String(size).length + 1) + ")");
      if (move) await assert.rejects(lstat(join(source, disk)), { code: "ENOENT" });
      else assert.equal(await readFile(join(source, disk), "utf8"), body);
    }
    // Old callers opt out of paths and stamps in either result.
    const [old] = await preview([legacy]);
    if (!move) delete old.stamp;
    assert.deepEqual(await call(op, { ...request, selections: [old] }), { registered: 1, errors: [] });
    assert.equal(await readFile(join(destination, legacy.filename), "utf8"), legacy.body);
    assert.deepEqual((await readdir(source)).sort(), move ? [] : inputs.map(e => e.disk).sort());
    if (!move) {
      // The missing red file's path is still registered, even though a
      // filesystem-only check would permit writing a blue file here.
      const redPath = join(destination, selected[1].filename);
      await unlink(redPath);
      const other = { ...selected[1], disk: "Palette (2).zip", variation: "青" };
      await writeFile(join(source, other.disk), "skyblue", { flag: "wx" });
      const conflict = await call(op, { ...confirmed, selections: await preview([other]) });
      assert.equal(conflict.registered, 0);
      assert.match(conflict.errors[0], /コピー先は別/);
      assert.deepEqual(conflict.placements, []);
      await assert.rejects(lstat(redPath), { code: "ENOENT" });
      assert.equal(await readFile(join(source, other.disk), "utf8"), "skyblue");
      const after = await call("files", { id: boothId });
      assert.ok(after.some(f => f.file === other.filename && f.variation === "青" && !f.path && !f.saved));
    }
  }, { projectProfile: true });
}

async function checkCopySpace(call, root, old, original) {
  const trial = join(root, "trial");
  const cap = join(trial, ".test-free-bytes");
  const limit = bytes => writeFile(cap, String(bytes), { flag: "wx" });
  const copy = () => call("trialStart", { mode: "copy" });
  async function inspect(expectedFree) {
    const review = await call("trialInspect");
    assert.equal(review.products, 1);
    assert.equal(review.files, 2);
    assert.equal(review.imageBytes, Buffer.byteLength("image"));
    assert.ok(Number.isSafeInteger(review.bytes) && review.bytes >= original.length + review.imageBytes);
    assert.ok(Number.isSafeInteger(review.availableBytes) && review.availableBytes >= 0);
    if (expectedFree !== undefined) assert.equal(review.availableBytes, expectedFree);
    assert.equal(review.shortfallBytes, Math.max(0, review.bytes - review.availableBytes));
    assert.equal(review.canCopy, review.availableBytes >= review.bytes);
    return review;
  }
  async function stillUnstarted() {
    await unlink(cap);
    // Recovering space alone must not revive an old confirmation.
    await assert.rejects(copy(), /確認/);
    await assert.rejects(call("load"), /準備/);
    assert.deepEqual(await readdir(trial), [".uno-host.lock"]);
    assert.ok((await readFile(db(old))).equals(original));
  }

  await limit(0);
  const blocked = await inspect(0);
  assert.equal(blocked.canCopy, false);
  assert.equal(blocked.shortfallBytes, blocked.bytes);
  await assert.rejects(copy(), /確認/);
  await stillUnstarted();

  // An insufficient review supersedes the previous, sufficient one.
  const ready = await inspect();
  assert.equal(ready.canCopy, true);
  assert.equal(ready.bytes, blocked.bytes);
  await limit(ready.bytes - 1);
  assert.equal((await inspect(ready.bytes - 1)).shortfallBytes, 1);
  await stillUnstarted();

  // Recheck free space at the moment of copying, not only on trialInspect.
  assert.equal((await inspect()).canCopy, true);
  await limit(ready.bytes - 1);
  await assert.rejects(copy(), /空き容量|不足/);
  await stillUnstarted();

  // The Debug override must fail closed on invalid input or a linked file.
  await inspect();
  await limit("-1");
  await assert.rejects(call("trialInspect"), /確認/);
  await stillUnstarted();
  await inspect();
  const alias = join(root, "space-alias");
  await writeFile(alias, "0", { flag: "wx" });
  await link(alias, cap);
  await assert.rejects(call("trialInspect"), /リンク/);
  await stillUnstarted();
  assert.equal(await readFile(alias, "utf8"), "0");
  await unlink(alias);

  await limit(ready.bytes);
  assert.equal((await inspect(ready.bytes)).canCopy, true);
  await unlink(cap);
}

async function copyFromProfile(root, installed, dest, selected) {
  await seedSource(root, installed);
  const profiles = { libmanor: installed, legacy: join(root, "app.vrclibman.desktop"),
    preview: join(root, "app.libmanor.preview") };
  const originals = new Map();
  await host(root, true, async (call, info) => {
    assert.equal(info.ready, false);
    const inspect = source => call("trialInspect", { source });
    await assert.rejects(call("trialCompare", { source: selected }), /準備/);
    const copy = source => call("trialStart", { mode: "copy", source });
    await assert.rejects(inspect("legacy"), /VRCLibMan.*見つかりません/);
    await assert.rejects(inspect("preview"), /Preview.*見つかりません/);
    for (const [key, dir] of Object.entries(profiles)) {
      if (dir !== installed) {
        await mkdir(join(dir, "thumbs"), { recursive: true });
        await copyFile(db(installed), db(dir));
      }
      useDb(dir, conn => {
        conn.prepare("UPDATE products SET title=?").run(key);
        conn.exec("INSERT OR REPLACE INTO settings(key,value) VALUES ('extension_key','fixture-only'),('remote_library_folder','fixture-only')");
      });
      await writeFile(join(dir, "thumbs", "7331411.png"), key, { flag: "wx" });
      originals.set(dir, await readFile(db(dir)));
    }
    for (const invalid of [null, 1, "", "../app.libmanor.preview", "unknown", { name: "preview" }]) {
      await inspect(selected);
      await assert.rejects(inspect(invalid), /コピー元/);
      await assert.rejects(copy(selected), /確認/);
    }
    const other = selected === "legacy" ? "preview" : "legacy";
    await inspect(selected);
    await assert.rejects(copy(other), /コピー元/);
    await assert.rejects(copy(selected), /確認/);
    await assert.rejects(call("trialStart", { mode: "empty", source: selected }), /開始方法/);
    await assert.rejects(readFile(db(dest)), { code: "ENOENT" });
    const review = await inspect(selected);
    assert.equal(review.source, selected);
    assert.equal(review.products, 1);
    assert.equal(review.imageBytes, selected.length);
    assert.equal((await copy(selected)).ready, true);
    await assert.rejects(inspect(other), /上書き/);
    assert.equal((await call("status")).remote, "");
  });
  await host(root, true, async (call, info) => {
    assert.equal(info.ready, true);
    assert.equal((await call("status")).listening, false);
    await assert.rejects(call("trialStart", { mode: "copy", source: "libmanor" }), /上書き/);
  });
  useDb(dest, conn => {
    assert.equal(conn.prepare("SELECT title FROM products").get().title, selected);
    assert.equal(conn.prepare("SELECT value FROM settings WHERE key='extension_key' AND value='fixture-only'").get(), undefined);
  });
  assert.equal(await readFile(join(dest, "thumbs", "7331411.png"), "utf8"), selected);
  for (const [dir, original] of originals)
    assert.ok((await readFile(db(dir))).equals(original), "installation was modified");
  return profiles;
}

async function sourceChanges(root, profiles, dest, source) {
  const dir = profiles[source];
  const original = await readFile(db(dir));
  const other = source === "legacy" ? "preview" : "legacy";
  const status = async (call, expected) => {
    const result = await call("trialSourceStatus");
    const keys = expected === "changed" ? ["reviewId", "source", "state"] : ["source", "state"];
    assert.deepEqual(Object.keys(result).sort(), keys);
    assert.equal(result.source, source);
    assert.equal(result.state, expected);
    if (expected === "changed") assert.match(result.reviewId, /^[0-9a-f]{32}$/);
    return result.reviewId;
  };
  const accept = (call, reviewId, fields) =>
    call("trialSourceAcknowledge", { source, reviewId, confirmed: true, ...fields });
  let pending;
  let edited;
  await host(root, true, async call => {
    await status(call, "unchanged");
    const compare = source => call("trialCompare", { source });
    for (const unknown of [undefined, null, "", "other", "../app.libmanor.preview", 2])
      await assert.rejects(compare(unknown));
    const pair = await compare(source);
    assert.deepEqual(Object.keys(pair).sort(), ["current", "selected", "source"]);
    assert.equal(pair.source, source);
    assert.deepEqual(Object.keys(pair.current).sort(), ["assets", "avatars", "orders", "sets"]);
    assert.deepEqual(pair.current, pair.selected);
    assert.equal(pair.current.sets, 1);
    assert.deepEqual(await compare("current"), { source: "current", current: pair.current, selected: null });
    // The other two candidates must never be used as a fallback.
    await unlink(db(dir));
    await assert.rejects(compare(source), /見つかりません/);
    assert.equal((await compare(other)).source, other);
    await status(call, "missing");
    await assert.rejects(readFile(db(dir)), { code: "ENOENT" });
    await writeFile(db(dir), original, { flag: "wx" });
    if (process.platform === "win32") {
      const writer = await open(db(dir), "r+");
      try {
        await status(call, "unavailable");
        await assert.rejects(compare(source));
      }
      finally { await writer.close(); }
    }
    await status(call, "unchanged");
    // A same-count edit must not invalidate the source binding or be imported.
    useDb(dir, conn => conn.exec("UPDATE products SET title='edited'"));
    const first = await status(call, "changed");
    assert.deepEqual(await compare(source), pair, "same counts must not acknowledge a changed library");
    await assert.rejects(accept(call, first));
    const second = await status(call, "changed");
    assert.notEqual(first, second);
    await assert.rejects(accept(call, first));
    await assert.rejects(accept(call, second));
    for (const invalid of [{ confirmed: false }, { confirmed: "true" }, { source: other }]) {
      const review = await status(call, "changed");
      await assert.rejects(accept(call, review, invalid));
      await assert.rejects(accept(call, review));
    }
    const stale = await status(call, "changed");
    useDb(dir, conn => conn.exec("UPDATE products SET title='edited again'"));
    edited = await readFile(db(dir));
    await assert.rejects(accept(call, stale));
    pending = await status(call, "changed");
  });
  await host(root, true, async call => {
    await assert.rejects(accept(call, pending));
    // Also check a manual review once the app has opened its trial database.
    const data = await call("load");
    await call("rename", { setId: data.sets[0].id, name: "試用版の編集" });
    const review = await status(call, "changed");
    assert.deepEqual(await accept(call, review), { acknowledged: true });
    await assert.rejects(accept(call, review));
    await status(call, "unchanged");
  });
  await host(root, true, async call => {
    await status(call, "unchanged");
    assert.equal((await call("load")).sets[0].name, "試用版の編集");
    assert.ok((await readFile(db(dir))).equals(edited), "acknowledgement changed the source");
    // Replacing the source with the original snapshot is itself a new change.
    await writeFile(db(dir), original);
    const review = await status(call, "changed");
    await unlink(db(dir));
    await assert.rejects(accept(call, review));
    await status(call, "missing");
    await writeFile(db(dir), edited, { flag: "wx" });
    await status(call, "unchanged");
  });
  useDb(dest, conn => assert.equal(conn.prepare("SELECT title FROM products").get().title, source));
}

if (values["source-changes"] && values.fixture !== undefined) {
  assert.equal(Object.keys(values).length, 2);
  const root = await newFixture(values.fixture);
  const installed = join(root, "app.libmanor.desktop");
  await seedSource(root, installed);
  await host(root, true, async (call, info) => {
    assert.equal(info.ready, false);
    const source = "libmanor";
    assert.equal((await call("trialInspect", { source })).canCopy, true);
    assert.equal((await call("trialStart", { mode: "copy", source })).ready, true);
    assert.equal((await call("trialSourceStatus")).state, "unchanged");
    useDb(installed, conn => conn.exec("UPDATE products SET title='花柄ワンピース（変更後）'"));
    const changed = await call("trialSourceStatus");
    assert.equal(changed.state, "changed");
    const counts = await call("trialCompare", { source });
    assert.deepEqual(counts.selected, counts.current);
    assert.equal((await call("trialSourceStatus")).state, "changed");
  });
  console.log("Simulated 2.x changed after copy, counts unchanged, review still pending");
  process.exit(0);
}

if (values["copy-sources"] || values["source-changes"] || !Object.keys(values).length) {
  assert.ok(Object.keys(values).length <= 1, "Run --copy-sources or --source-changes alone");
  for (const selected of ["libmanor", "legacy", "preview"]) {
    await withProfile(async (root, installed, dest) => {
      const profiles = await copyFromProfile(root, installed, dest, selected);
      if (!values["copy-sources"]) await sourceChanges(root, profiles, dest, selected);
    });
  }
  if (!values["copy-sources"]) {
    await withProfile(async (root, installed) => {
      await seedSource(root, installed);
      await host(root, true, async call => {
        await assert.rejects(call("trialSourceStatus"));
        await call("trialStart", { mode: "empty" });
        assert.deepEqual(await call("trialSourceStatus"), { state: "none" });
        const { selected, current } = await call("trialCompare", { source: "libmanor" });
        assert.equal(selected.sets, 1);
        assert.equal(current.sets, 0);
        assert.deepEqual(await call("trialSourceStatus"), { state: "none" });
      });
    });
    console.log("Post-copy checks, missing source, stale review, acknowledgement and restart OK");
  }
  console.log("Three isolated trial sources, source-bound review, settings and restart OK");
  if (values["copy-sources"] || values["source-changes"]) process.exit(0);
}

// Use only a short, validated folder name from the host's public response.
// All writes are below a fresh test root. Never open Unity, inspect a
// package, or show a window title, project name or actual project path.
if (values["sync-registration"]) {
  assert.equal(Object.keys(values).length, 1, "Run --sync-registration alone");
  await withProfile(syncRegistration);
  console.log("Project sync: environment, isolated registration and local launch guards OK");
  process.exit(0);
}
if (values["same-name"]) {
  assert.equal(process.platform, "win32");
  await withProfile(async root => {
    await mkdir(join(root, "profile", "Local"), { recursive: true });
    await mkdir(join(root, "profile", "Roaming"));
    await host(root, true, async call => {
      await call("trialStart", { mode: "empty" });
      assert.equal((await call("projects")).projects.length, 0);
      const windows = await call("instances");
      const candidate = windows.find(w =>
        typeof w.project === "string" && /^[\p{L}\p{N}_ -]{1,64}$/u.test(w.project) &&
        w.project === w.project.trim() && !/^(?:CON|AUX|NUL|PRN|(?:COM|LPT)[\d¹²³])$/i.test(w.project) &&
        /^\d+\.\d+\.\d+f\d+$/.test(w.version) &&
        windows.filter(other => other.project === w.project && other.version === w.version).length === 1);
      assert.ok(candidate, "This check requires one uniquely named Unity editor window.");
      const parent = join(root, "Synthetic");
      const path = join(parent, candidate.project);
      assert.ok(dirname(path) === parent && basename(path) === candidate.project);
      await mkdir(parent);
      await mkdir(path);
      for (const dir of ["Assets", "Packages", "ProjectSettings"]) await mkdir(join(path, dir));
      await writeFile(join(path, "ProjectSettings", "ProjectVersion.txt"),
        "m_EditorVersion: " + candidate.version + "\n", { flag: "wx" });
      await writeFile(join(path, "Packages", "manifest.json"), '{"dependencies":{}}', { flag: "wx" });
      const created = await call("projectAdd", { path });
      const [added] = created.projects;
      assert.ok(added && added.name === candidate.project && added.version === candidate.version);
      const { id } = added;
      const check = list => {
        const row = list.projects.find(p => p.id === id);
        assert.ok(row && row.state === "ok" && row.running === added.running);
        assert.ok(["closed", "maybe"].includes(row.running), "The disposable folder cannot be open");
      };
      check(created);
      check(await call("projects"));
      const name = "試着用素体";
      await call("json", { json: JSON.stringify({ products: [
        { boothId: "7333912", title: name, boothCategoryName: "3D衣装" }
      ] }) });
      const { avatarId } = await call("owned", { id: "7333912", name });
      assert.ok(avatarId);
      for (const linked of [true, false]) check(await call("projectAvatar", { id, avatarId, linked }));
      check(await call("projectHide", { id, hidden: true }));
      check(await call("projectHide", { id, hidden: false }));
      const catalog = await call("instances", { includeProjects: true });
      assert.ok(catalog.instances.every(w => w.projectId !== id));
      const scoped = await call("instances", { includeProjects: true, projectId: id });
      assert.equal(scoped.instances.length, 0);
      assert.equal(scoped.projectStatus, added.running === "closed" ? "different" : "unknown");
      const other = join(root, "ExtraProject");
      for (const dir of ["Assets", "Packages", "ProjectSettings"]) {
        await mkdir(join(other, dir), { recursive: true });
      }
      for (const file of ["ProjectSettings/ProjectVersion.txt", "Packages/manifest.json"]) {
        await copyFile(join(path, file), join(other, file));
      }
      const addedOther = await call("projectAdd", { path: other });
      check(addedOther);
      const secondId = addedOther.projects.find(row => row.id !== id)?.id;
      assert.ok(secondId);
      check(await call("projectRemove", { id: secondId }));
      assert.equal((await call("projectRemove", { id })).projects.length, 0);
      assert.equal((await readdir(join(path, "Assets"))).length, 0);
      console.log("Same-name check passed: %s / %s. No launch or handoff.", added.running, scoped.projectStatus);
    }, { projectProfile: true });
  });
  process.exit(0);
}

async function checkEditorBatch() {
  await withProfile(root => host(root, true, call => editorBatch(call, root), { projectProfile: true }));
}
if (values["editor-batch"]) {
  await checkEditorBatch();
  console.log("Isolated Unity editor installation and repair checks passed.");
  process.exit(0);
}

if (values["download-bridge"]) {
  await withProfile(checkExtensionBridge);
  await withProfile(concurrentDownloads);
  console.log("Isolated extension restart, retry, missing / stale reports, replaced ID and overlapping MCP download OK");
  process.exit(0);
}

if (values.fixture !== undefined) {
  const root = await newFixture(values.fixture);
  const old = join(root, "app.libmanor.desktop");
  if (values["copy-project"]) {
    await copiedProject(root, old, join(root, "trial", "uno-live"), true);
    console.log("2.x source prepared with 205 orders, 206 items, one avatar project, one set and one saved file.");
    process.exit(0);
  }
  // Keep the helper host's database and lock in a separate disposable profile.
  await withProfile(seed => seedSource(seed, old));
  await mkdir(join(old, "previews"));
  await writeFile(join(old, "thumbs", "7331411.png"), dressPng(true), { flag: "wx" });
  await writeFile(join(old, "previews", "7331411.png"), dressPng(false), { flag: "wx" });
  await mkdir(join(root, "trial"));
  await writeFile(join(root, "trial", ".test-free-bytes"), "0", { flag: "wx" });
  assert.deepEqual(await readdir(join(root, "trial")), [".test-free-bytes"]);
  console.log("Created a 2.x source with two images and zero trial space. Trial not started.");
  process.exit(0);
}

if (!values["copy-project"]) {
  await withProfile(retryExistingFiles);
  await withProfile(moveExistingFiles);
  await withProfile(root => existingPlacements(root, false));
  await withProfile(root => existingPlacements(root, true));
  if (values["existing-files"]) {
    console.log("Offline existing files: exact copy/move placements and editions, legacy replies, partial errors, rescan, stale files and existing links protected OK");
    process.exit(0);
  }
}
await withProfile(copiedProject);
if (values["copy-project"]) {
  console.log("Offline 2.x copy: preview counts, interruption, fresh approval, lost reply, overwrite refusal, manual project, avatar, saved edition, 205 orders / 206 items, gifts, hidden prices, pagination, restart, suggestions and original files OK");
  process.exit(0);
}

await withProfile(async (root, old, dest) => {
  await seedSource(root, old);
  await writeFile(join(old, "thumbs", "fixture.png"), "image");
  await writeFile(join(old, "other.txt"), "not part of the library");
  useDb(old, conn => conn.exec(`
    INSERT OR REPLACE INTO settings(key, value) VALUES ('extension_key','fixture-only'),
      ('mcp_enabled','1'),('background_mode','1'),('future_setting','fixture-only'),
      ('remote_library_folder','fixture-only'),('remote_auto_sync','1');
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 205)
      INSERT INTO purchase_orders(order_id,ordered_at,total_yen,source,recorded_at,updated_at)
        SELECT CAST(100000+i AS TEXT),'2026-06-01',1400,'history','2026-06-01','2026-06-01' FROM n;
  `));
  await host(root, true, async (call, info, events) => {
    assert.equal(info.ready, false);
    assert.ok(info.capabilities.includes("jsonPreview"));
    assert.ok(!info.capabilities.includes("connect"));
    await assert.rejects(call("load"), /準備/);
    await host(root, true, null, { locked: true });
    await assert.rejects(call("trialStart", { mode: "copy" }), /確認/);
    if (process.platform === "win32") {
      // Windows share-mode conflict is independent of the application lease.
      const writer = await open(db(old), "r+");
      try { await assert.rejects(call("trialInspect"), /使われています/); }
      finally { await writer.close(); }
    }
    assert.equal((await call("trialInspect")).products, 1);
    await assert.rejects(readFile(db(dest)), { code: "ENOENT" });
    useDb(old, conn => conn.exec("UPDATE settings SET value='fixture-edit' WHERE key='future_setting'"));
    await assert.rejects(call("trialStart", { mode: "copy" }), /変更|使われています/);
    assert.deepEqual(await readdir(join(root, "trial")), [".uno-host.lock"]);
    // The image becomes unsafe after review. The already staged database must
    // be discarded and a fresh confirmation required.
    await call("trialInspect");
    const alias = join(root, "other-image");
    await link(join(old, "thumbs", "fixture.png"), alias);
    await assert.rejects(call("trialStart", { mode: "copy" }), /リンク/);
    assert.equal(events.at(-1).state, "error");
    assert.deepEqual(await readdir(join(root, "trial")), [".uno-host.lock"]);
    await unlink(alias);
    await assert.rejects(call("trialStart", { mode: "copy" }), /確認/);
    const original = await readFile(db(old));
    await checkCopySpace(call, root, old, original);
    const review = await call("trialInspect");
    assert.equal(review.files, 2);
    assert.ok(review.bytes >= original.length);
    assert.equal(review.canCopy, true);
    assert.equal(review.shortfallBytes, 0);
    assert.equal((await call("trialStart", { mode: "copy" })).ready, true);
    assert.equal(events.at(-1).state, "done");
    assert.equal(events.at(-1).current, events.at(-1).total);
    assert.equal((await readFile(db(old))).equals(original), true);
    assert.equal(await readFile(join(dest, "thumbs", "fixture.png"), "utf8"), "image");
    await assert.rejects(readFile(join(dest, "other.txt")), { code: "ENOENT" });
    await assert.rejects(call("trialStart", { mode: "empty" }), /上書き/);
    for (const op of ["pending","connect","pairingCode","renew","library","purchases","interval","free","fileCheck","fetchFiles",
        "thumbnails","fetchProductPreview","updates","staged",
        "moveStaged","download","futureOperation"]) {
      assert.ok(!info.capabilities.includes(op));
      await assert.rejects(call(op), /試用版/);
    }
    assert.equal((await call("status")).listening, false);
    assert.equal((await call("status")).remote, "");
    for (const op of ["remote","remoteFiles","compareRemote","push","pull"]) assert.ok(info.capabilities.includes(op));
    for (const op of ["updateStatus","updateTargets","updateHistory"]) assert.ok(info.capabilities.includes(op));
    for (const op of ["productPreview","adultImages"]) assert.ok(info.capabilities.includes(op));
    await assert.rejects(call("adultImages",{enabled:true,confirmed:false}), /18歳/);
    assert.equal((await call("load")).showAdultImages,false);
    assert.equal(await call("adultImages",{enabled:true,confirmed:true}),true);
    assert.equal((await call("load")).showAdultImages,true);
    assert.equal(await call("adultImages",{enabled:false,confirmed:false}),false);
    const data = await call("load");
    assert.equal(data.items[0].genre, "髪型");
    assert.deepEqual(data.sets[0].ids, ["7331411"]);
    assert.equal((await call("orders", { query: { limit: 50 } })).status.showPrices, false);
    assert.equal((await call("summary")).orders, 205);
    await call("rename", { setId: data.sets[0].id, name: "試用中" });
  });
  assert.equal((await readFile(db(dest))).includes("fixture-only"), false);
  useDb(dest, conn => {
    assert.equal(conn.prepare("SELECT count(*) AS n FROM settings WHERE key IN ('extension_key','future_setting')").get().n, 0);
    assert.equal(conn.prepare("SELECT genre_locked FROM products").get().genre_locked, 1);
  });
  await host(root, true, async (call, info) => {
    assert.equal(info.ready, true);
    assert.equal((await call("load")).sets[0].name, "試用中");
  });
  await host(root, false, async call => assert.equal((await call("load")).sets[0].name, "いつもの衣装"));
  useDb(dest, conn => conn.exec("PRAGMA wal_checkpoint(TRUNCATE)"));
  await copyFile(db(old), db(dest));
  const foreign = await readFile(db(dest));
  await assert.rejects(host(root, true, null), /試用版以外/);
  assert.ok((await readFile(db(dest))).equals(foreign));
});

await withProfile(async (root, old, dest) => {
  await host(root, true, async call => {
    await assert.rejects(call("trialInspect"), /見つかりません/);
    await mkdir(old);
    await writeFile(db(old), "broken");
    await assert.rejects(call("trialInspect"), /整合性/);
    await writeFile(db(old), "");
    useDb(old, conn => conn.exec("PRAGMA user_version=99999"));
    await assert.rejects(call("trialInspect"), /整合性/);
    await assert.rejects(readFile(db(dest)), { code: "ENOENT" });
    await call("trialStart", { mode: "empty" });
    assert.equal((await call("jsonPreview", { json: fixture })).count, 1);
    assert.deepEqual((await call("load")).items, []);
  });
  await host(root, true, async (call, info) => {
    assert.equal(info.ready, true);
    assert.deepEqual((await call("load")).items, []);
    await call("json", { json: fixture });
    assert.equal((await call("load")).items[0].id, "7331411");
    const [description] = await call("searchProducts", { query: "花柄" });
    assert.deepEqual(description.descriptions, ["7331411"]);
    const dir = join(root, "downloads");
    await mkdir(dir);
    const path = join(dir, "Dress.zip");
    await writeFile(path, "abc");
    const [entry] = (await call("previewFiles", { path: dir })).entries;
    assert.equal(entry.status, "matched");
    const { boothId, variation, filename } = entry.choices[0];
    const result = await call("registerFiles", { path: dir,
      selections: [{ path: entry.path, size: entry.size, boothId, variation, filename }] });
    assert.equal(result.registered, 1);
    assert.equal((await call("files", { id: boothId }))[0].path, path);
    assert.equal(await readFile(path, "utf8"), "abc");
    const item = await call("create", { name: "新規", ids: [boothId] });
    await call("pin", { setId: item.changedId });
  });
  await host(root, true, async call => {
    const state = await call("load");
    assert.equal(state.sets[0].pinned, true);
    assert.deepEqual(state.sets[0].ids, ["7331411"]);
    assert.equal(state.items[0].saved, true);
    const result = await call("owned", { id: "7331411", name: "試験用素体" });
    assert.equal(result.kind, "registered");
    assert.ok((await call("ownedManual", { id: result.avatarId }))[0].canUndo);
  });
  await host(root, true, async call => {
    const avatarId = "owned-7331411";
    const [manual] = await call("ownedManual", { id: avatarId });
    assert.equal(manual.canUndo, false);
    const fields = { avatarId, id: manual.id, revision: manual.revision };
    await assert.rejects(call("ownedUndo", fields), /直前/);
    await call("ownedRelease", fields);
    assert.deepEqual(await call("ownedManual", { id: avatarId }), []);
    assert.equal((await call("load")).items[0].saved, true);
  });
});
// Use the shipped verifier against the ephemeral loopback receiver. No browser
// profile, real key, BOOTH request, public product lookup or fixed port is used.
// Opening a remote-only Unity package cannot register it or authorize a local open.
await withProfile(async root => {
  // The Debug host reserves root/local for its own logs (edition::local).
  const remote = join(root,"share"), folder = join(root,"Wardrobe"), id = "7331411", file = "Body.unitypackage";
  const path = join(remote,id,file);
  await mkdir(folder);
  await mkdir(join(remote,id),{recursive:true});
  const build = text => unityPackage("33113311331133113311331133113311","Assets/Example/Body.txt",text);
  await writeFile(path,build("First"));
  await host(root,true,async call => {
    await call("trialStart",{mode:"empty"});
    await call("json",{json:JSON.stringify({products:[{boothId:id,title:"リモートの服",boothCategoryName:"3D衣装",
      files:[{filename:file,variation:"青",downloadableId:"5522"}]}]})});
    await call("folder",{path:folder});
    assert.equal((await call("load")).remoteConfigured,false);
    await call("remote",{previous:"",path:remote,confirmed:true});
    assert.equal((await call("load")).remoteConfigured,true);
    for (const ids of [[id,id],[".."],Array(17).fill(id),[]])
      await assert.rejects(call("remoteHints",{ids}));
    const hints = () => call("remoteHints",{ids:[id]});
    assert.deepEqual(await hints(),{available:true,items:{[id]:"unity"}});
    assert.deepEqual((await call("remoteHints",{ids:[id],includeFiles:true})).unityFiles,{[id]:[file]});
    const [found] = await call("remoteFiles",{id,remote});
    assert.equal(found.canRemoteUnityOpen,true);
    assert.equal(found.verifiedBytes,(await lstat(path)).size);
    assert.equal(found.path,"");
    const remoteSource = {root:remote,file,variation:found.variation,downloadId:found.downloadId};
    const request = {id,path,stamp:found.remoteStamp,remoteSource};
    await assert.rejects(call("local",request),/未登録/);
    await assert.rejects(call("packages",{id,path,stamp:found.remoteStamp}),/未登録/);
    for(const changes of [{root:folder},{file:"wrong.zip"},{variation:"赤"},{downloadId:"9876"}])
      await assert.rejects(call("packages",{...request,remoteSource:{...remoteSource,...changes}}),/配布ファイル/);
    for(const changes of [{id:"7331412"},{path:join(folder,file)},{stamp:"stale"}])
      await assert.rejects(call("packages",{...request,...changes}),/配布ファイル/);
    const listing = await call("packages",request);
    assert.equal(listing.packages.length,1);
    assert.equal(listing.stamp,found.remoteStamp);
    // No target auto-selects a sole running editor. A nonexistent window is
    // deterministic on machines with zero, one or multiple open projects.
    const inspect = {...request,requestId:"remote-edition",entries:[""],target:{window:"0",pid:0}};
    assert.equal((await call("inspectionDetails",{path,requestId:"read-remote"})).total,1);
    await assert.rejects(call("inspect",inspect),/渡す先の Unity または設定が変わりました/);
    await writeFile(path,build("Another version of the package"));
    await assert.rejects(call("inspect",{...inspect,requestId:"remote-changed"}),/配布ファイル/);
    await unlink(path);
    assert.equal((await hints()).items[id],"missing");
    assert.deepEqual((await call("remoteHints",{ids:[id],includeFiles:true})).unityFiles,{[id]:[]});
    assert.deepEqual(await readdir(folder),[]);
    assert.equal((await call("files",{id}))[0].path,"");
    const twin={boothId:"7331412",title:"別の商品",files:[{filename:file}]};
    await call("json",{json:JSON.stringify({products:[twin]})});
    await writeFile(join(remote,file),build("Legacy flat share"));
    assert.equal((await call("remoteFiles",{id,remote}))[0].canRemoteUnityOpen,false);
    await call("remote",{previous:remote,path:"",confirmed:true});
    assert.equal((await hints()).available,false);
    await assert.rejects(call("packages",request),/配布ファイル/);
  });
});

// Explicit, single-file remote copies. Both roots are ordinary temporary directories.
await withProfile(async (root, old, dest) => {
  const remote = join(root, "share"), folder = join(root, "Wardrobe");
  const id = "7331411", file = "Dress.zip";
  const source = join(remote,id,file), target = join(folder,id,file);
  await mkdir(folder);
  await mkdir(join(remote,id), { recursive:true });
  await writeFile(source, "abc");
  const configure = {path:remote, confirmed:true, previous:""};
  const transfer = choice => ({id, file, remote, folder, confirmed:true,
    variation:choice.variation, path:choice.path, stamp:choice.stamp,
    remotePath:choice.remotePath, remoteStamp:choice.remoteStamp});
  await host(root,true,async call => {
    await call("trialStart",{mode:"empty"});
    await call("json",{json:fixture});
    await call("folder",{path:folder});
    await assert.rejects(call("remote",{...configure,confirmed:false}),/確認/);
    for (const path of [dest,old,folder,root,join(folder,"nested"),"relative"])
      await assert.rejects(call("remote",{...configure,path}));
    assert.equal((await call("status")).remote,"");
    await call("remote",configure);
    await assert.rejects(call("remote",configure),/変わり/);
    await assert.rejects(call("remoteFiles",{id,remote:folder}),/確認/);
    const probe = async () => (await call("remoteFiles",{id,remote}))[0];
    const found = await probe();
    assert.equal(found.path,"");
    assert.equal(found.remoteState,"remote");
    assert.equal(found.remotePath,source);
    assert.equal(found.verifiedBytes,3);
    assert.equal(found.canUnityOpen,false);
    await assert.rejects(call("local",{id,path:source,stamp:found.remoteStamp}),/未登録/);
    await assert.rejects(readFile(target),{code:"ENOENT"});
    const pull = transfer(found);
    for (const changes of [{confirmed:false},{folder:remote},{remote:folder},{overwrite:true},
                          {remotePath:target},{remoteStamp:"changed"}])
      await assert.rejects(call("pull",{...pull,...changes}));
    await writeFile(source,"wrong size");
    assert.equal((await probe()).remoteState,"mismatch");
    assert.equal((await probe()).verifiedBytes,undefined);
    await assert.rejects(call("pull",pull),/変わり/);
    await writeFile(source,"abc");
    await mkdir(join(folder,id));
    await writeFile(target,"xyz");
    assert.equal((await call("pull",transfer(await probe()))).status,"conflict");
    assert.equal(await readFile(target,"utf8"),"xyz");
    await unlink(target);
    assert.equal((await call("pull",transfer(await probe()))).status,"copied");
    assert.equal(await readFile(target,"utf8"),"abc");
    const local = await probe();
    assert.equal(local.path,target);
    assert.equal(local.remoteState,"both");
    assert.equal(local.verifiedBytes,3);
    assert.equal((await call("files",{id}))[0].verifiedBytes,3);
    await assert.rejects(call("pull",pull));
    const push = transfer(local);
    assert.deepEqual(await call("compareRemote",push),{equal:true});
    for (const changes of [{confirmed:false},{remotePath:target},{remoteStamp:"changed"},{stamp:"changed"},{path:source}])
      await assert.rejects(call("compareRemote",{...push,...changes}));
    assert.equal((await call("push",push)).status,"already");
    await assert.rejects(call("push",{...push,overwrite:true}));
    await writeFile(source,"XYZ");
    assert.deepEqual(await call("compareRemote",transfer(await probe())),{equal:false});
    assert.equal(await readFile(target,"utf8"),"abc");
    assert.equal((await call("push",push)).status,"conflict");
    assert.equal(await readFile(source,"utf8"),"XYZ");
    await unlink(source);
    assert.equal((await probe()).remoteState,"local");
    await assert.rejects(call("compareRemote",push));
    await assert.rejects(readFile(source),{code:"ENOENT"});
    await assert.rejects(call("push",{...push,confirmed:false}));
    assert.equal((await call("push",push)).status,"copied");
    assert.equal(await readFile(source,"utf8"),"abc");
    assert.equal((await call("status")).listening,false);
  });
  await host(root,true,async call => {
    assert.equal((await call("status")).remote,remote);
    const disconnected = join(root,"removed");
    await mkdir(disconnected);
    await call("remote",{previous:remote,path:disconnected,confirmed:true});
    await rmdir(disconnected);
    const local = (await call("remoteFiles",{id,remote:disconnected}))[0];
    assert.equal(local.remoteState,"unreachable");
    assert.equal(local.path,target);
    await call("remote",{previous:disconnected,path:remote,confirmed:true});
    await call("remote",{previous:remote,path:"",confirmed:true});
    assert.equal((await call("status")).remote,"");
    await assert.rejects(call("remoteFiles",{id,remote}));
    assert.equal(await readFile(source,"utf8"),"abc");
  });
});

async function pairTrialExtension(call, status) {
  assert.ok(status.listening && Number.isInteger(status.port) && status.port > 0 && status.port !== 17321);
  const base = "http://127.0.0.1:" + status.port;
  const origin = "chrome-extension://ljogdbanapchdibbojckfaifjceffigj";
  const post = async (path, token, body, expected = 200) => {
    const response = await fetch(base + path, {
      method: "POST", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { Origin: origin, Authorization: "Bearer " + token, "Content-Type": "application/json",
        "X-VRCLibMan-Extension-Version": version },
      body: JSON.stringify(body)
    });
    assert.equal(response.status, expected, path + " response");
    return response.json();
  };
  const shared = globalThis.VrcLibManShared;
  // Test only booleans so failed assertions never print a code or key.
  const copy = await call("pairingCode");
  assert.ok(Object.keys(copy).length === 1 && typeof copy.code === "string");
  assert.ok((await call("connect")).code === copy.code);
  const { key } = await post("/pair", shared.normalizeToken(copy.code), {});
  assert.ok((await call("pairingCode")).code === copy.code);
  const verifier = shared.createVerifier({ crypto: globalThis.crypto,
    fetch: (_url, opts) => fetch(base + "/extension/hello", { ...opts, redirect: "error", headers: { ...opts.headers, Origin: origin } })
  });
  assert.equal(await verifier.verify(key), "ok");
  return { post, key };
}

await withProfile(checkExtensionBridge);
await withProfile(concurrentDownloads);
async function checkExtensionBridge(root, _old, dest) {
  const id = "7331411";
  const folder = join(root, "files");
  const other = join(root, "other");
  await Promise.all([mkdir(folder), mkdir(other)]);
  await host(root, true, async (call, info, events, _cancel, changes) => {
    assert.ok(info.capabilities.includes("enableExtension"));
    await call("trialStart", { mode: "empty" });
    await assert.rejects(call("enableExtension"), /確認/);
    await assert.rejects(call("giftPrices", { confirmed:true, refresh:false }), /試用版|受信/);
    await assert.rejects(call("routeDownloads", { enabled: true }), /試用版/);
    const status = await call("enableExtension", { confirmed: true });
    assert.ok(status.listening && Number.isInteger(status.port) && status.port > 0 && status.port !== 17321);
    assert.ok((await call("hello", { protocol:1, version, trial:true })).capabilities.includes("pairingCode"));
    const initial = await call("status", { connectionOnly:true });
    assert.equal(initial.listening, true);
    assert.equal(initial.integration.extensionBridgeConnected, false);
    assert.equal(status.routeDownloads, false);
    assert.equal(status.canIncremental, false);
    // No product exists yet. This reaches the connected operation without
    // ever contacting an image server.
    await assert.rejects(call("fetchProductPreview", {id}), /商品の画像/);
    await assert.rejects(call("giftPrices", { refresh:true }), /確認/);
    await assert.rejects(call("giftPrices", { confirmed:true }), /取得範囲/);
    await assert.rejects(call("giftPrices", { confirmed:true, refresh:false }), /金額表示/);
    await call("prices",{show:true});
    assert.equal((await call("giftPrices", { confirmed:true, refresh:false })).checked, 0);
    await call("prices",{show:false});
    await assert.rejects(call("library", { full: false }), /全件/);
    await assert.rejects(call("library", { full: true }), /接続/);
    await assert.rejects(call("remote", { path: folder }), /確認/);
    await call("folder", { path: folder });
    await assert.rejects(call("routeDownloads", { enabled: true, folder }), /確認/);
    await assert.rejects(call("routeDownloads", { enabled: true, folder: other, confirmed: true }), /確認/);
    assert.ok((await call("routeDownloads", { enabled: true, folder, confirmed: true })).enabled);
    assert.ok((await call("folder", { path: other })).routeDisabled);
    await assert.rejects(call("download", { id }), /自動整理/);
    await assert.rejects(call("moveStaged", { path:"unverified", folder: other }), /確認/);
    await assert.rejects(call("moveStaged", { path:"unverified", folder, confirmed:true }), /確認/);
    const { post, key } = await pairTrialExtension(call, status);
    const clientId = "isolated-test";
    let sessionId = "test-run";
    const poll = (waitMs = 0, activeCommandIds) =>
      post("/extension/bridge/poll", key, { waitMs, clientId, sessionId, activeCommandIds });
    await poll();
    const connected = (await call("status")).integration;
    assert.equal(connected.extensionBridgeConnected, true);
    assert.equal(connected.extensionVersion, version);
    const live = await call("status", { connectionOnly:true });
    assert.equal(live.listening, true);
    assert.equal(live.integration.extensionBridgeConnected, true);
    assert.equal(live.integration.extensionVersion, version);
    assert.ok(changes.includes("connectionChanged"));
    // An older host used to make a public request inside "free". Check for
    // the new protocol first. Never send a confirmed public lookup in tests.
    await assert.rejects(call("fileCheck", { id: "" }), /商品のID/);
    const fileId = "7331599";
    const lookupKind = async () => (await call("fileCheck", { id: fileId })).kind;
    const address = { url: `https://sample.booth.pm/items/${fileId}?ref=discard#fragment` };
    for (const url of ["https://booth.pm.invalid/items/7331599", "https://user@booth.pm/items/7331599",
      "http://booth.pm/items/7331599", "https://booth.pm/items/7331599/other"])
      await assert.rejects(call("free", { url }), /BOOTH/);
    assert.deepEqual(await call("free", address), { id: fileId, existing: false, kind: "free" });
    assert.equal(useDb(dest, conn => conn.prepare("SELECT url FROM products WHERE booth_id=?").get(fileId).url),
      `https://booth.pm/ja/items/${fileId}`);
    await assert.rejects(call("fetchFiles", { id: fileId, kind: "free" }), /確認/);
    assert.equal(await lookupKind(), "free");
    useDb(dest, conn => conn.prepare("UPDATE products SET unpublished=1,is_free=0 WHERE booth_id=?").run(fileId));
    assert.deepEqual(await call("free", address), { id: fileId, existing: true, kind: "unpublished" });
    assert.equal(useDb(dest, conn => conn.prepare("SELECT is_free FROM products WHERE booth_id=?").get(fileId).is_free), 0);
    useDb(dest, conn => conn.exec(`
      INSERT INTO purchase_orders(order_id,ordered_at,total_yen,source,recorded_at,updated_at)
        VALUES('123459','2026-06-02',250,'history','2026-06-02','2026-06-02');
      INSERT INTO purchase_items(order_id,position,booth_id,name,shop,price_yen,boost_yen,quantity)
        VALUES('123459',0,'${fileId}','試験用','サンプル',250,0,1);`));
    assert.equal(await lookupKind(), "unverified");
    await assert.rejects(call("fetchFiles", { id: fileId, kind: "purchased", confirmed: true }), /状態/);
    useDb(dest, conn => conn.exec("UPDATE purchase_orders SET gift_override=0 WHERE order_id='123459'"));
    assert.equal(await lookupKind(), "purchased");
    // Only the local, paired test extension is connected. An error and an
    // empty result must both leave the registered entry available for retry.
    const replyToLookup = async (fields, insert = false) => {
      const pending = call("fetchFiles", { id: fileId, kind: "purchased", confirmed: true });
      const result = fields.ok ? pending : assert.rejects(pending, /試験用エラー/);
      const [cmd] = (await poll(2000)).commands;
      assert.equal(cmd.kind, "fetch-purchased-files");
      assert.equal(cmd.boothId, fileId);
      if (insert) useDb(dest, conn => conn.prepare(
        "INSERT INTO product_files(booth_id,variation,filename) VALUES (?,?,?)").run(fileId, "", "sample.zip"));
      await post("/extension/bridge/report", key, { clientId, commandId: cmd.id, kind: "result", ...fields });
      return result;
    };
    await replyToLookup({ ok: false, error: "試験用エラー" });
    assert.equal(await lookupKind(), "purchased");
    const empty = await replyToLookup({ ok: true, files: 0 });
    assert.equal(empty.files, 0);
    assert.ok(empty.notice);
    assert.equal(await lookupKind(), "purchased");
    const beforeFiles = changes.length;
    assert.equal((await replyToLookup({ ok: true, files: 1 }, true)).files, 1);
    assert.deepEqual(changes.slice(beforeFiles).filter(key=>key==="changed"), ["changed"]);
    assert.equal(await lookupKind(), "present");
    await assert.rejects(call("fetchFiles", { id: fileId, kind: "purchased", confirmed: true }), /状態/);
    assert.deepEqual((await poll()).commands, []);
    const product = JSON.parse(fixture).products[0];
    product.files[0].downloadableId = "650001";
    await post("/import-download", key, product);
    assert.equal((await call("classificationQueue"))[0].boothId, id);
    const options = await call("classificationOptions", { id });
    assert.ok(options.genres.some(row => row.kind === "asset" && row.key === "outfit"));
    const choice = { id, kind: "asset", genre: "outfit" };
    await assert.rejects(call("confirmClassification", { ...choice, genre: "invalid" }));
    assert.equal((await call("status")).classificationCount, 1);
    useDb(dest, conn => conn.exec(`UPDATE products SET links_locked=1;
      INSERT OR REPLACE INTO settings(key,value) VALUES ('library_walk_complete','1')`));
    assert.ok((await call("classificationOptions", { id })).linksLocked);
    await assert.rejects(call("confirmClassification", { ...choice, avatarIds: [] }), /手動/);
    assert.equal((await call("status")).canIncremental, true);
    const walk = call("library", { full: true });
    const [command] = (await poll(2000)).commands;
    assert.equal(command.kind, "import-library");
    assert.equal(command.mode, "full");
    await post("/extension/bridge/report", key, { clientId, commandId: command.id, kind: "result", cancelled: true });
    assert.equal((await walk).cancelled, true);
    await assert.rejects(call("library", { full: false }), /全件/);
    const [file] = await call("files", { id });
    assert.equal(file.downloadId, "650001");
    const item = { id, variation: file.variation, file: file.file, downloadId: file.downloadId, confirmed: true, folder: other };
    await call("routeDownloads", { enabled: true, folder: other, confirmed: true });
    await assert.rejects(call("download", { ...item, folder }), /保存先/);
    await assert.rejects(call("download", { ...item, downloadId: "99999" }), /配布情報/);
    // Simulate a worker replacement while receiving this file. The new
    // session must not inherit the old request or start another download.
    const interrupted = assert.rejects(call("download", item), /拡張機能が再起動または更新/);
    const first = (await poll(2000)).commands;
    assert.equal(first.length, 1);
    assert.equal(first[0].kind, "download-file");
    const stale = { clientId, commandId: first[0].id };
    await post("/extension/bridge/report", key, { ...stale, kind: "download-progress", received: 1, totalBytes: 3 });
    sessionId = "test-run-restarted";
    assert.deepEqual((await poll(0, [])).commands, []);
    await interrupted;
    assert.ok(events.some(e => e.phase === "receiving" && e.received === 1 && e.total === 3));
    assert.equal((await call("status")).integration.extensionBridgeConnected, true);
    assert.equal((await call("files", { id }))[0].saved, false);
    assert.deepEqual((await poll(0, [])).commands, []);
    assert.deepEqual(await readdir(other), []);

    // A new, explicitly confirmed retry has its own command ID. A delayed
    // report for the old command cannot move this one into the placement phase.
    const retryStart = events.length;
    const cancelled = assert.rejects(call("download", { ...item, retry: true }), /中止/);
    const { commands } = await poll(2000);
    assert.equal(commands.length, 1);
    assert.equal(commands[0].kind, "download-file");
    assert.equal(commands[0].downloadableId, "650001");
    const report = { clientId, commandId: commands[0].id };
    assert.notEqual(report.commandId, stale.commandId);
    await post("/extension/bridge/report", key, { ...stale, kind: "download-progress", phase: "moving" });
    await post("/extension/bridge/report", key, { ...stale, kind: "result", ok: true });
    await post("/extension/bridge/report", key, { ...report, kind: "download-progress", received: 2, totalBytes: 3 });
    await post("/extension/bridge/report", key, { ...report, kind: "download-progress", received: 3 });
    await post("/extension/bridge/report", key, { ...report, kind: "download-progress", totalBytes: 3 });
    await post("/extension/bridge/report", key, { ...report, kind: "result", ok: false, errorKind: "cancelled" });
    await cancelled;
    const retryEvents = events.slice(retryStart);
    assert.ok(retryEvents.some(e => e.phase === "receiving" && e.received === 2 && e.total === 3));
    assert.ok(retryEvents.some(e => e.phase === "receiving" && e.received === 3 && e.total == null));
    assert.ok(retryEvents.some(e => e.phase === "receiving" && e.received == null && e.total === 3));
    assert.ok(!retryEvents.some(e => e.phase === "moving"));
    assert.equal((await call("files", { id }))[0].saved, false);
    assert.deepEqual((await poll()).commands, []);
    assert.deepEqual(await readdir(other), []);

    // Losing just the last report also requires confirmation before retry.
    // Keep the worker session and wait past MISSING_ACTIVE_GRACE (four seconds).
    const missing = assert.rejects(call("download", { ...item, retry: true }), /完了の報告が届きません/);
    const last = (await poll(2000)).commands;
    assert.equal(last.length, 1);
    assert.equal(last[0].kind, "download-file");
    assert.deepEqual((await poll(0, [last[0].id])).commands, []);
    await new Promise(resolve => setTimeout(resolve, 4200));
    assert.deepEqual((await poll(0, [])).commands, []);
    await missing;
    assert.deepEqual((await poll(0, [])).commands, []);
    assert.equal((await call("files", { id }))[0].saved, false);
    assert.deepEqual(await readdir(other), []);
    await call("routeDownloads", { enabled: false });
    const beforeStop = changes.length;
    const stopped = await call("disableExtension", { confirmed:true });
    assert.deepEqual(changes.slice(beforeStop).filter(key=>key==="connectionChanged"), ["connectionChanged"]);
    assert.equal(stopped.listening, false);
    assert.equal(stopped.integration.extensionBridgeConnected, false);
    await assert.rejects(call("connect"), /試用版/);
    await assert.rejects(call("pairingCode"), /試用版|受信/);
    await assert.rejects(poll(), error => error.cause?.code === "ECONNREFUSED");
    const resumed = await call("enableExtension", { confirmed:true });
    assert.equal(resumed.listening, true);
    assert.equal(resumed.integration.extensionBridgeConnected, false);
  });
  await host(root, true, async call => {
    const status = await call("status");
    assert.equal(status.listening, false);
    assert.equal(status.routeDownloads, false);
    assert.equal(status.classificationCount, 1);
    await assert.rejects(call("connect"), /試用版/);
    const choice = { id, kind: "asset", genre: "outfit" };
    await call("confirmClassification", choice);
    assert.deepEqual(await call("classificationQueue"), []);
    await assert.rejects(call("confirmClassification", choice), /分類済み/);

    // A disappeared file must not start another transfer. Replay a full library
    // read with the same edition and filename but a replacement download ID.
    const enabled = await call("enableExtension", { confirmed: true });
    const { post, key } = await pairTrialExtension(call, enabled);
    const clientId = "replacement-test";
    const poll = async (waitMs = 0) => (await post("/extension/bridge/poll", key,
      { waitMs, clientId, sessionId: "replacement-session" })).commands;
    assert.deepEqual(await poll(), []);
    await call("routeDownloads", { enabled: true, folder: other, confirmed: true });
    const [original] = await call("files", { id });
    assert.equal(original.downloadId, "650001");
    const oldFile = { id, downloadId: original.downloadId, variation: original.variation, file: original.file,
      folder: other, confirmed: true, retry: true };
    const gone = assert.rejects(call("download", oldFile), /BOOTH にこのファイルがありません/);
    const [transfer] = await poll(2000);
    assert.equal(transfer.kind, "download-file");
    await post("/extension/bridge/report", key, { clientId, commandId: transfer.id, kind: "result",
      ok: false, errorKind: "gone" });
    await gone;
    assert.deepEqual(await poll(), []);
    // Mark the synthetic product as enriched so import never requests public BOOTH details.
    useDb(dest, conn => conn.prepare("UPDATE products SET booth_detail_at=unixepoch() WHERE booth_id=?").run(id));
    const refresh = call("library", { full: true });
    const [read] = await poll(2000);
    assert.equal(read.kind, "import-library");
    assert.equal(read.mode, "full");
    const replacement = JSON.parse(fixture).products[0];
    replacement.files[0].downloadableId = "650002";
    await post("/import", key, { format: "vrclibman.booth-export", version: 1, source: "library",
      complete: true, products: [replacement] });
    await post("/extension/bridge/report", key, { clientId, commandId: read.id, kind: "result",
      ok: true, pages: 1, products: 1, updated: 1 });
    assert.equal((await refresh).cancelled, false);
    assert.equal((await call("status")).canIncremental, true);
    const rows = await call("files", { id });
    assert.deepEqual(rows.map(row => row.downloadId), ["650002"]);
    assert.equal(rows[0].file, oldFile.file);
    assert.equal(rows[0].saved, false);
    await assert.rejects(call("download", oldFile), /配布情報/);
    assert.deepEqual(await poll(), []);
    assert.deepEqual(await readdir(other), []);
  });
}

// The desktop command and the MCP relay share a real Debug host, but only
// the local fake extension receives the commands. Neither writes a file.
async function concurrentDownloads(root, _old, dest) {
  const folder = join(root, "files");
  await mkdir(folder);
  await host(root, true, async (call, _info, events) => {
    await call("trialStart", { mode: "empty" });
    const status = await call("enableExtension", { confirmed: true });
    const { post, key } = await pairTrialExtension(call, status);
    const clientId = "concurrent-test";
    const poll = async (waitMs = 0) => (await post("/extension/bridge/poll", key,
      { waitMs, clientId, sessionId: "concurrent-session" })).commands;
    const report = (command, fields) => post("/extension/bridge/report", key,
      { clientId, commandId: command.id, ...fields });
    await poll();
    await call("folder", { path: folder });
    await call("routeDownloads", { enabled: true, folder, confirmed: true });
    const product = JSON.parse(fixture).products[0];
    const id = product.boothId;
    product.files[0].downloadableId = "650001";
    product.files.push({ filename: "Ribbon.zip", size: 11, downloadableId: "650002" });
    await post("/import-download", key, product);
    await call("confirmClassification", { id, kind: "asset", genre: "outfit" });
    const { permissions } = await call("mcpStatus");
    const active = await call("mcpSettings", { enabled: true, confirmed: true, permissions: { ...permissions, download: "ask" } });
    assert.equal(active.port, status.port);
    // A copied 2.x preference must not redirect either request to a WebView.
    useDb(dest, conn => conn.exec("INSERT OR REPLACE INTO settings(key,value) VALUES ('builtin_browser','1')"));
    const relay = spawn(debugHost, ["--mcp"], { windowsHide: true, stdio: ["pipe","pipe","ignore"],
      env: { ...process.env, LIBMANOR_UNO_TEST_NAME: basename(root), LIBMANOR_UNO_TEST_PORT: String(status.port) } });
    const exited = once(relay, "exit");
    const lines = createInterface({ input: relay.stdout })[Symbol.asyncIterator]();
    const timeout = setTimeout(() => relay.kill(), 20000);
    try {
      const cancelled = assert.rejects(call("download", { id, variation: "", file: "Dress.zip", downloadId: "650001",
        folder, confirmed: true }), /中止/);
      const [screen] = await poll(3000);
      assert.equal(screen?.downloadableId, "650001");
      relay.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id: 1,
        params: { name: "download_file", arguments: { boothId: id, filename: "Ribbon.zip" } } }) + "\n");
      const [agent] = await poll(4000);
      assert.equal(agent?.downloadableId, "650002");
      assert.notEqual(agent.id, screen.id);
      await report(agent, { kind: "download-progress", received: 9, totalBytes: 11 });
      await report(agent, { kind: "download-progress", phase: "moving" });
      await report(agent, { kind: "result", ok: false, errorKind: "cancelled" });
      const result = JSON.parse((await lines.next()).value);
      assert.equal(result.result?.isError, true);
      await report(screen, { kind: "download-progress", received: 2, totalBytes: 3 });
      await report(screen, { kind: "result", ok: false, errorKind: "cancelled" });
      await cancelled;
      const agentEvents = events.filter(e => e.agent);
      assert.equal(new Set(agentEvents.map(e => e.id)).size, 1);
      assert.ok(agentEvents.some(e => e.phase === "receiving" && e.received === 9 && e.total === 11));
      assert.deepEqual(agentEvents.slice(-2).map(e => e.phase), ["moving","end"]);
      const direct = events.filter(e => !e.agent && e.phase);
      assert.ok(direct.some(e => e.received === 2 && e.total === 3));
      assert.ok(!direct.some(e => e.phase === "moving" || e.received === 9 || e.total === 11));
      assert.deepEqual(await poll(), []);
      assert.deepEqual(await readdir(folder), []);
    } finally {
      relay.stdin.end();
      await exited;
      clearTimeout(timeout);
    }
  });
}
await withProfile(async (root, old, dest) => {
  await host(root, true, async (call, info) => {
    for (const op of ["classificationFeedback", "saveClassificationFeedback"])
      assert.ok(info.capabilities.includes(op));
    await call("trialStart", { mode: "empty" });
    assert.equal((await call("status")).listening, false);
    useDb(dest, conn => conn.exec(`
      INSERT INTO products (booth_id,title,shop,description_snippet,category,is_adult,thumbnail_path,imported_at,updated_at)
      VALUES ('8301','その他の小物','工房','通常の説明','other',0,'private-path','t','t'),
        ('8302','秘密の題','秘密の店','秘密の説明','other',1,NULL,'t','t'),
        ('8303','未分類の商品','工房','説明',NULL,0,NULL,'t','t'),
        ('8304','手動で移す商品','工房','説明','other',0,NULL,'t','t'),
        ('8305','除外の商品','工房','説明','other',0,NULL,'t','t');
      INSERT OR REPLACE INTO settings(key,value) VALUES ('extension_key','private-key');
    `));
    await call("classify", { ids: ["8304"], genre: "髪型" });
    await call("exclude", { id: "8305", excluded: true });
    const path = join(root, "feedback.json");
    const save = { scope: "both", confirmed: true, path };
    await assert.rejects(call("classificationFeedback", { scope: "all" }), /対象/);
    await assert.rejects(call("saveClassificationFeedback", { scope: "both", path }), /確認/);
    await assert.rejects(call("saveClassificationFeedback", { ...save, scope: "all" }), /対象/);
    await assert.rejects(readFile(path), { code: "ENOENT" });
    await mkdir(old, { recursive: true });
    for (const bad of ["relative.json", join(root, "data.txt"), join(dest, "data.json"), join(old, "data.json")])
      await assert.rejects(call("saveClassificationFeedback", { ...save, path: bad }), /保存先/);
    const original = join(root, "untouched.json");
    await writeFile(original, "existing");
    await link(original, path);
    for (const [scope, ids] of Object.entries({
      other: ["8301", "8302"], unclassified: ["8303"], both: ["8301", "8302", "8303"]
    })) {
      const body = await call("classificationFeedback", { scope });
      assert.doesNotMatch(body, /秘密|private-|除外の商品/);
      const report = JSON.parse(body);
      assert.equal(report.scope, scope);
      assert.deepEqual(report.products.map(row => row.boothId), ids);
      assert.equal(report.manualClassifications[0].boothId, "8304");
      assert.equal(report.corrections[0].boothId, "8304");
      await call("saveClassificationFeedback", { ...save, scope, body: "ignored" });
      assert.equal(await readFile(path, "utf8"), body);
      assert.equal(await readFile(original, "utf8"), "existing");
    }
    assert.equal((await call("status")).listening, false);
  });
});
await withProfile(syncRegistration);
async function syncRegistration(root, old, dest) {
  await host(root, true, async (call, info) => {
    assert.ok(info.capabilities.includes("projectSyncStatus"));
    await call("trialStart", { mode: "empty" });
    const project = join(root, "SyncGuardProbe");
    for (const dir of ["Assets","Packages","ProjectSettings"])
      await mkdir(join(project, dir), { recursive:true });
    await writeFile(join(project,"ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 2022.3.22f1\n");
    await writeFile(join(project,"Packages/manifest.json"), '{"dependencies":{}}');
    const { projects } = await call("projectAdd", { path:project });
    const { id } = projects.find(p => p.name === "SyncGuardProbe");
    const directory = join(dest, "project-sync");
    const config = join(directory, "config.toml");
    const read = () => call("projectSyncStatus", { id });
    const listBlocked = async () => !!(await call("projects")).projects.find(p => p.id === id).syncBlocked;
    assert.equal(await listBlocked(), false);
    assert.deepEqual(await read(), { readable:true, blocked:false, projects:[] });
    await assert.rejects(readdir(directory), { code:"ENOENT" });
    await assert.rejects(call("projectSyncStatus", { id:"../../bad" }), /プロジェクト/);
    await mkdir(directory);
    const source = '[[project]]\npath = ' + JSON.stringify(project) +
      '\nenabled = true\nremote = "https://example.invalid/private.git"\n' +
      '[[project]]\npath = ' + JSON.stringify(join(root,"MissingFolder")) + '\nenabled = false\n';
    await writeFile(config, source);
    const all = await call("projectSyncStatus");
    assert.equal(all.projects.length, 2);
    assert.ok(all.projects.some(p => p.name === "MissingFolder" && !p.available));
    const missing = all.projects.find(p => p.name === "MissingFolder");
    assert.equal(missing.canRelocate, true);
    assert.match(missing.relocateKey, /^[a-f0-9]{64}$/);
    for (const action of ["relocatePlan","relocateApply"]) {
      await assert.rejects(call("syncWork", { action, key:missing.relocateKey,
        confirmed:true, revision:"a".repeat(32), dest:project }), /分離/);
    }
    assert.equal(await readFile(config, "utf8"), source);
    assert.doesNotMatch(JSON.stringify(all), /example\.invalid|LibManor-Uno|config\.toml/);
    assert.equal(all.projects.find(p => p.available).relocateKey, null);
    const duplicate = source + '[[project]]\npath = ' +
      JSON.stringify(join(root,"Elsewhere","MissingFolder")) + '\nenabled = true\n';
    await writeFile(config, duplicate);
    const again = await call("projectSyncStatus");
    const keys = again.projects.filter(p => p.name === "MissingFolder").map(p => p.relocateKey);
    assert.equal(new Set(keys).size, 2);
    for (const key of keys) {
      assert.match(key, /^[a-f0-9]{64}$/);
      assert.notEqual(key, missing.relocateKey);
    }
    assert.doesNotMatch(JSON.stringify(again), /Elsewhere|example\.invalid|LibManor-Uno|config\.toml/);
    await writeFile(config, source);
    const row = await read();
    assert.equal(row.projects.length, 1);
    assert.equal(row.projects[0].name, "SyncGuardProbe");
    assert.ok(row.blocked && row.projects[0].enabled);
    assert.ok(info.capabilities.includes("syncWork"));
    const work = (action, fields = {}) => call("syncWork", { id, action, ...fields });
    const tools = await work("environment");
    assert.deepEqual(Object.keys(tools).sort(),["git","gitLfs"]);
    for (const version of Object.values(tools))
      if (version !== null) assert.match(version,/^\d{1,5}\.\d{1,5}\.\d{1,5}$/);
    const session = await work("status");
    assert.equal(session.isolated,true);
    assert.equal(session.registration,undefined);
    for (const action of ["receiveCheck","receiveList","receivePlan","receiveApply"]) {
      await assert.rejects(call("syncWork", { action, confirmed:true, revision:"a".repeat(32),
        key:"b".repeat(32), dest:join(root,"ReceiveGuard") }), /分離/);
    }
    await assert.rejects(readdir(join(root,"ReceiveGuard")), {code:"ENOENT"});
    for (const action of ["serverState","serverPreview","serverPair","serverConnect","serverSave","serverForget"]) {
      await assert.rejects(call("syncWork", { action, confirmed:true, revision:"a".repeat(32),
        serverUrl:"https://example.invalid", username:"user", allowPlainHttp:false }), /分離/);
    }
    for (const operation of ["add","remove"]) {
      await assert.rejects(work("registrationPlan",{operation}));
      await assert.rejects(work("registrationApply",{operation,revision:session.revision,confirmed:true}));
    }
    assert.equal(session.active, false);
    assert.equal(session.canStart, false);
    assert.equal(session.canLaunch, false);
    assert.doesNotMatch(JSON.stringify(session), /example\.invalid|LibManor-Uno|config\.toml/);
    await assert.rejects(work("progress", { revision:session.revision }), /確認/);
    await assert.rejects(work("onboardCheck"));
    await assert.rejects(work("onboardPlan", { confirmed:true, revision:session.revision, inPlace:true }));
    for (const action of ["onboardRecheck","onboardPrepare","onboardApply","onboardAbandon","switchPlan","switchApply","lockPlan","lockApply"]) {
      await assert.rejects(work(action, { revision:"a".repeat(32), confirmed:true, dest:join(root,"CopyGuard") }), /分離/);
    }
    await assert.rejects(readdir(join(root,"CopyGuard")), {code:"ENOENT"});
    assert.equal(await readFile(config, "utf8"), source);
    assert.equal((await work("status")).active, false);
    await assert.rejects(work("start"), /確認/);
    for (const action of ["history", "restoreView", "restoreApply", "conflictView", "conflictApply",
      "recoverView", "recoverOpen", "nameRepairView", "nameRepairApply"]) {
      await assert.rejects(work(action, { confirmed:true, targetIndex:0, revision:session.revision,
        review:"expired", target:"a".repeat(40), paths:[] }), /先に同期を開始/);
    }
    for (const action of ["start", "launch"])
      await assert.rejects(work(action, { confirmed:true, revision:session.revision }), /分離/);
    assert.deepEqual(await work("stop", { confirmed:true }), { active:false });
    assert.equal((await work("status")).active, false);
    assert.equal(await listBlocked(), true);
    assert.equal(await readFile(config,"utf8"), source);
    assert.deepEqual(await readdir(directory), ["config.toml"]);
    assert.deepEqual((await readdir(project)).sort(), ["Assets","Packages","ProjectSettings"]);
    await writeFile(config, "[[project]]\nenabled = true\n");
    assert.deepEqual(await read(), { readable:false, blocked:true, projects:[] });
    assert.equal(await listBlocked(), true);
    await writeFile(config, source.replace("enabled = true", "enabled = false"));
    assert.equal((await read()).blocked, false);
    assert.equal(await listBlocked(), false);
    assert.equal((await call("status")).listening, false);
  });
}
if (process.platform === "win32") await withProfile(async (root, old) => {
  await host(root, true, async (call, info) => {
    assert.ok(info.capabilities.includes("projectHistory"));
    await call("trialStart", { mode: "empty" });
    const project = join(root, "HistoryTrial");
    for (const dir of ["Assets", "Packages", "ProjectSettings"])
      await mkdir(join(project, dir), { recursive: true });
    await writeFile(join(project, "ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 2022.3.22f1\n");
    await writeFile(join(project, "Packages/manifest.json"), '{"dependencies":{}}');
    const { projects } = await call("projectAdd", { path: project });
    const { id } = projects.find(p => p.name === "HistoryTrial");
    const read = () => call("projectHistory", { id });
    await assert.rejects(call("projectHistory", { id: "../bad" }), /プロジェクト/);
    assert.deepEqual(await read(), { state: "untracked" });
    await mkdir(old, { recursive: true });
    const registry = join(old, "history_projects.json");
    const row = {
      trackingId: "fixture", projectPath: project, displayName: "HistoryTrial",
      state: "active", fingerprint: { dirFileId: "a different folder" }, unityWasRunning: false
    };
    const source = JSON.stringify({ version: 1, projects: [row] });
    await writeFile(registry, source);
    assert.deepEqual(await read(), { state: "needs_relink" });
    assert.equal(await readFile(registry, "utf8"), source);
    await writeFile(registry, JSON.stringify({ version: 1, projects: [row, row] }));
    await assert.rejects(read(), /登録/);
    assert.deepEqual(await readdir(old), ["history_projects.json"]);
    assert.deepEqual((await readdir(project)).sort(), ["Assets", "Packages", "ProjectSettings"]);
    assert.equal((await call("status")).listening, false);
  });
});
await withProfile(async (root, old, dest) => {
  const editor = values["unity-editor"];
  if (editor !== undefined) assert.ok(editor, "Supply the full Unity.exe path");
  await host(root, true, async call => {
    await unityLink(call, root);
    if (editor) await unityEditor(call, root, editor);
  }, { timeout:editor ? 240000 : 60000 });
  await assert.rejects(readFile(join(dest, "unity-token")), {code:"ENOENT"});
  await assert.rejects(readFile(join(old, "unity-token")), {code:"ENOENT"});
  await host(root, true, async call => {
    assert.equal((await call("editorStatus")).enabled, false);
    await assert.rejects(call("editorDrafts"));
  });
});
await withProfile(async (root, old, dest) => {
  const boothId = "7331411";
  await host(root, true, async call => {
    await call("trialStart", { mode:"empty" });
    await call("json", { json:fixture });
    await call("updateTargets", { patch:{ boothId, enabled:true } });
  });
  useDb(dest, conn => conn.exec(`
    INSERT OR REPLACE INTO settings(key,value) VALUES('asset_update_state_v2','{"automatic":true}');
    UPDATE asset_watch SET new_files='["650001"]', attempted_at=unixepoch() WHERE booth_id='7331411';
    UPDATE product_files SET downloadable_id='650001', local_path='fixture-local-only'
       WHERE booth_id='7331411' AND filename='Dress.zip';
    INSERT INTO asset_watch_history(booth_id,detected_at,source,description_changed,removed,added)
       VALUES('7331411','2026-12-28T02:03:04Z','library',0,'[]',
              '[{"downloadableId":"650001","variation":"","filename":"Dress.zip"},
                {"downloadableId":"650002","variation":"","filename":"Dress.zip"},
                {"downloadableId":"650001","variation":"Other","filename":"Dress.zip"}]');
  `));
  await host(root, true, async call => {
    const status = await call("updateStatus");
    assert.equal(status.automatic,false);
    const row = status.rows.find(row => row.boothId === boothId);
    assert.ok(row.enabled && row.changes.length && row.candidateKey);
    const ack = { patch:{ boothId, acknowledge:true }, candidateKey:row.candidateKey, revision:row.revision };
    await assert.rejects(call("updateTargets", { ...ack, revision:row.revision + 1 }), /記録/);
    await assert.rejects(call("updateTargets", { ...ack, candidateKey:"changed" }), /記録/);
    assert.equal((await call("updateTargets", ack)).rows[0].changes.length, 0);
    const history = (await call("updateHistory")).find(r => r.added[0]?.filename === "Dress.zip");
    assert.equal(history.title, "試着用ワンピース");
    assert.deepEqual(history.added.map(f => !!f.saved), [true, false, false]);
    assert.doesNotMatch(JSON.stringify(history), /fixture-local-only/);
    await assert.rejects(call("updateTargets", { patch:{ automatic:true }}), /確認/);
    await assert.rejects(call("updateTargets", { patch:{ allProducts:true }}), /確認/);
    assert.equal((await call("updateTargets", { patch:{ automatic:true }, confirmed:true })).automatic,true);
    await assert.rejects(call("updates", { automatic:true }), /試用版/);
    await call("enableExtension", { confirmed:true });
    await assert.rejects(call("updates", { automatic:false, id:boothId }), /受信/);
    await assert.rejects(call("updates", { automatic:true, id:boothId }), /商品/);
    await assert.rejects(call("updates", { automatic:false, confirmed:true, id:"9999999" }), /対象/);
    assert.equal((await call("updates", { automatic:true })).started,false); // not due, no network
    await call("disableExtension", { confirmed:true });
    assert.equal((await call("updateTargets", { patch:{ automatic:false }})).automatic,false);
    assert.equal((await call("status")).listening,false);
  });
});
await withProfile(async (root, old, dest) => {
  await host(root, true, call => agentLink(call,root,dest,fixture));
  for (const folder of [old,dest]) await assert.rejects(readFile(join(folder,"mcp-token")),{code:"ENOENT"});
  await host(root, true, async call => {
    assert.equal((await call("mcpStatus")).enabled,false);
    assert.equal((await call("status")).listening,false);
  });
});
await withProfile(async root => {
  await host(root, true, async (call, info, events, cancel) => {
    for (const op of ["inspectionDetails","inspectionSummaries","projectNeeds","editorPlan","editorApply"])
      assert.ok(info.capabilities.includes(op), op);
    await call("trialStart", {mode:"empty"});
    const dir = join(root,"inspect");
    await mkdir(dir);
    const path = join(dir,"Readme.unitypackage");
    const other = join(root,"Outside.unitypackage");
    const build = value => unityPackage("22112211221122112211221122112211", "Assets/Example/Readme.txt", value);
    const first = build("First");
    await writeFile(path, first);
    await writeFile(other, first);
    await call("folder", {path:dir});
    const read = fields => call("inspectionDetails", {path,...fields});
    assert.equal((await read()).state, "missing");
    await assert.rejects(read({path:other, requestId:"outside"}));
    await assert.rejects(read({requestId:1234}));
    await assert.rejects(read({baseline:"bad"}));
    await assert.rejects(call("inspectionSummaries", {paths:Array(513).fill(path)}));
    cancel({inspectionId:"stop-early"});
    await assert.rejects(read({requestId:"stop-early"}), /中止/);
    const initial = await read({requestId:"test-first"});
    assert.equal(initial.state,"ready");
    assert.equal(initial.total,1);
    assert.ok(initial.items[0].comparable);
    const baseline = initial.items[0].id;
    assert.match(baseline, /^[a-f0-9]{64}$/i);
    assert.deepEqual(await call("inspectionSummaries",{paths:[other,path]}),["","前回 1 件"]);
    assert.deepEqual((await read({baseline})).items[0].changes, []);
    await writeFile(path,build("Second version of this example file."));
    assert.equal((await read()).freshness,"changed");
    const next = await read({requestId:"test-second",baseline});
    assert.notEqual(next.items[0].id,baseline);
    assert.equal(next.previous[0].id,baseline);
    assert.ok(Array.isArray(next.items[0].changes));
    assert.deepEqual((await readdir(dir)),["Readme.unitypackage"]);
    await unlink(path);
    assert.equal((await read()).freshness,"offline");
    assert.equal((await call("status")).listening,false);
  });
});
await checkEditorBatch();
console.log("Trial checks passed (capacity, copy, conflicts, restart, search, files, body release, opt-in pairing, cancelled walk/download, worker restart, missing and delayed reports, classification, Unity editor, MCP).");
