// Run with both the seed host and the trial closed. The original library
// is never opened with SQLite. Even a read transaction could touch its WAL.
// node native/tests/unity-copy-check.mjs LibManor-Uno-<32 hex MVID> before|pinned|after
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const [fixture, phase, ...rest] = process.argv.slice(2);
assert.equal(rest.length, 0);
assert.match(fixture, /^LibManor-Uno-[a-f0-9]{32}$/);
assert.ok(["before", "pinned", "after"].includes(phase));
const root = join(await realpath(tmpdir()), fixture);
const project = join(root, "Projects", "Studio13 木の実のアトリエ");
const trial = join(root, "trial");
const snapshot = join(root, "studio13-copy-check.json");

async function ordinary(path, directory = false) {
  const stat = await lstat(path);
  assert.equal(await realpath(path), path, "Unexpected link in test data");
  assert.ok(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1);
  return stat;
}

await ordinary(root, true);
await ordinary(project, true);
const marker = join(project, "Assets", "Notes.txt");
await ordinary(marker);
assert.equal(await readFile(marker, "utf8"), "Fixture\n");
const source = join(root, "app.libmanor.desktop");
const wardrobe = join(root, "Wardrobe");
await ordinary(join(source, "library.sqlite"));
await ordinary(join(wardrobe, "Cape_Colors.zip"));
const hash = createHash("sha256");
let count = 0;
async function digest(folder) {
  await ordinary(folder, true);
  for (const name of (await readdir(folder)).sort()) {
    const file = join(folder, name);
    if ((await lstat(file)).isDirectory()) {
      await digest(file);
      continue;
    }
    const info = await ordinary(file);
    hash.update(JSON.stringify([file.slice(root.length), info.size, info.mtimeMs]));
    hash.update(await readFile(file));
    ++count;
  }
}
await digest(source);
await digest(wardrobe);
const before = { count, digest: hash.digest("hex") };
const live = join(trial, "uno-live");
if (phase === "before") {
  await assert.rejects(lstat(live), { code: "ENOENT" });
  await writeFile(snapshot, JSON.stringify(before), { flag: "wx" });
  console.log("Synthetic 2.x source and registered files recorded:", count);
} else {
  await ordinary(snapshot);
  assert.deepEqual(JSON.parse(await readFile(snapshot, "utf8")), before, "Source or registered files changed");
  await ordinary(trial, true);
  await ordinary(live, true);
  const prefs = join(trial, "uno-live.ui.json");
  await ordinary(prefs);
  const { Projects } = JSON.parse(await readFile(prefs, "utf8"));
  const library = join(live, "library.sqlite");
  await ordinary(library);
  const db = new DatabaseSync(library, { readOnly: true });
  try {
    const setting = key => db.prepare("SELECT value FROM settings WHERE key=?").get(key)?.value;
    assert.equal(setting("uno_trial"), "1");
    const rows = db.prepare("SELECT id FROM unity_projects WHERE path=? AND manual=1 AND hidden=0").all(project);
    assert.equal(rows.length, 1);
    assert.deepEqual(Projects, [rows[0].id], "Expected only the exact Studio13 registration to be pinned");
    const cape = db.prepare("SELECT local_path FROM product_files WHERE booth_id='999220011' AND filename='Cape_Colors.zip'").all();
    assert.equal(cape.length, 1);
    assert.equal(cape[0].local_path, join(wardrobe, "Cape_Colors.zip"));
    if (phase === "after") assert.equal(await realpath(setting("library_folder")), wardrobe);
    console.log(phase, "OK. Studio13 pinned, original ZIP referenced, source unchanged:", count);
  } finally { db.close(); }
}
