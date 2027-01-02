// node native/tests/unity-cape-assets.mjs LibManor-Uno-<32 hex MVID> Studio13 Coral before
// Repeat with "after" once Unity has finished the manual import, or "before"
// after cancelling. Only reads the isolated avatar-hero.mjs --many-projects
// fixture. No editor, host, database or project changes.
import assert from "node:assert/strict";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unityPackage } from "./saved-avatars.mjs";
import { archive } from "./stored-archive.mjs";

const args = process.argv.slice(2);
assert.equal(args.length, 4, "Expected fixture name, StudioNN, Blue or Coral, before or after");
const [fixture, studio, selected, phase] = args;
assert.match(fixture, /^LibManor-Uno-[a-f0-9]{32}$/);
assert.match(studio, /^Studio(?:0[1-9]|1[0-9]|2[0-4])$/);
assert.ok(["Blue", "Coral"].includes(selected));
assert.ok(["before", "after"].includes(phase));

async function directory(parent, name) {
  const path = join(parent, name);
  assert.ok((await lstat(path)).isDirectory() && await realpath(path) === path,
    "Expected an ordinary fixture directory");
  return path;
}

async function contents(parent, name) {
  const path = join(parent, name);
  const info = await lstat(path);
  assert.ok(info.isFile() && info.nlink === 1 && info.size <= 128 * 1024 && await realpath(path) === path,
    "Expected a small, unlinked fixture file");
  return readFile(path);
}

const root = await directory(await realpath(tmpdir()), fixture);
const palettes = ["Blue", "Coral"].map((color, index) => ({
  color, guid: "2".repeat(31) + (index + 1), asset: "Cape/" + color + "/Palette.txt", text: color + "\n"
}));
// Check the actual source, including both asset.meta files, before attributing
// an on-disk result to this run. Regeneration takes place entirely in memory.
const expectedZip = archive(palettes.map(({ color, guid, asset, text }) =>
  ["Cape/Cape_" + color + ".unitypackage", unityPackage(guid, "Assets/" + asset, text)]));
const source = await contents(await directory(root, "Wardrobe"), "Cape_Colors.zip");
assert.ok(source.equals(expectedZip), "Unexpected Cape_Colors.zip fixture contents");
const projects = await directory(root, "Projects");
const names = (await readdir(projects)).filter(name => name.startsWith(studio + " "));
assert.equal(names.length, 1, "Expected one numbered Studio fixture");
const project = await directory(projects, names[0]);
const version = await contents(await directory(project, "ProjectSettings"), "ProjectVersion.txt");
assert.match(version.toString("utf8"), /^m_EditorVersion: 2022\.3\.22f1\r?$/m);
const assets = await directory(project, "Assets");
assert.ok((await contents(assets, "Notes.txt")).equals(Buffer.from("Fixture\n")), "Missing Studio marker");

// Check top-level GUID declarations, not references from other assets. This
// also catches an imported copy renamed or moved out of the expected folder.
const files = new Map();
const guids = new Map();
async function visit(parent, prefix = "") {
  for (const entry of await readdir(parent, { withFileTypes: true })) {
    const relative = prefix + entry.name;
    if (entry.isDirectory()) {
      await visit(await directory(parent, entry.name), relative + "/");
      continue;
    }
    assert.ok(entry.isFile(), "Unexpected non-file in fixture Assets");
    files.set(relative, parent);
    if (!entry.name.endsWith(".meta")) continue;
    const meta = (await contents(parent, entry.name)).toString("utf8");
    const ids = [...meta.matchAll(/^guid:[ \t]*([a-f0-9]{32})[ \t]*\r?$/gim)];
    assert.equal(ids.length, 1, "Expected one GUID in " + relative);
    const id = ids[0][1].toLowerCase();
    assert.ok(!guids.has(id), "Duplicate GUID in fixture Assets");
    guids.set(id, relative);
  }
}
await visit(assets);
assert.equal(guids.get("4".repeat(32)), "Notes.txt.meta", "Wrong Studio marker GUID");
for (const { color, guid, asset, text } of palettes) {
  const installed = phase === "after" && color === selected;
  assert.equal(files.has(asset), installed, asset);
  assert.equal(files.has(asset + ".meta"), installed, asset + ".meta");
  assert.equal(guids.get(guid), installed ? asset + ".meta" : undefined, color + " GUID");
  if (installed)
    assert.ok((await contents(files.get(asset), "Palette.txt")).equals(Buffer.from(text)), color + " bytes differ");
  console.log(color, guid, installed ? "present, exact asset and GUID" : "absent, no asset or GUID");
}
console.log(studio, selected, phase, "OK");
