// Additional Debug-host checks for trial.mjs --first-library --batch-unity.
// No launch, inspection permission, project discovery or editor required.
import assert from "node:assert/strict";
import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";

export async function registerUnityBatch(call, folder, { entries, palette }) {
  assert.equal(palette.status, "review");
  const picks = entries.filter(e => e.status === "matched").map(e => [e, e.choices[0]]);
  picks.push([palette, palette.choices.find(c => c.variation === "赤")]);
  const selections = picks.map(([{ path, size }, { boothId, filename, variation }]) =>
    ({ path, size, boothId, filename, variation }));
  assert.deepEqual(await call("registerFiles", { path: folder, selections }), { registered: 3, errors: [] });

  // Distinguish potential ZIP sources from actual Unity import candidates.
  const expected = [
    ["999970011", "Starlight_Coat.zip", "", ["Coat.obj"]],
    ["999970011", "Palette.zip", "赤", ["Palette_Red.obj"]],
    ["999970012", "Starlight_Dress.zip", "", []],
  ];
  async function snapshot(request) {
    const byProduct = new Map();
    for (const id of ["999970011", "999970012", "999970013"])
      byProduct.set(id, await request("files", { id }));
    const rows = [...byProduct.values()].flat();
    assert.equal(rows.filter(row => row.saved).length, 3);
    const blue = byProduct.get("999970011").filter(row => row.file === "Palette.zip" && row.variation === "青");
    assert.equal(blue.length, 1);
    assert.equal(blue[0].saved, false);
    assert.ok(rows.filter(row => !row.saved).every(row =>
      !row.path && !row.stamp && !row.canUnityOpen && row.verifiedBytes === undefined));
    const registered = [];
    for (const [id, file, variation, candidates] of expected) {
      const matches = byProduct.get(id).filter(row => row.file === file && row.variation === variation);
      assert.equal(matches.length, 1, file);
      const [{ path, stamp, verifiedBytes, saved, canUnityOpen }] = matches;
      assert.ok(saved && path && stamp && canUnityOpen, file);
      const physical = await realpath(join(folder, file));
      assert.equal(await realpath(path), physical);
      assert.equal(verifiedBytes, (await stat(physical)).size);
      const selection = selections.find(s => s.boothId === id && s.filename === file && s.variation === variation);
      assert.equal(await realpath(selection.path), physical);
      assert.equal(selection.size, verifiedBytes);
      // ExistingFileSelection.RegisteredSource accepts only the Win32 drive
      // prefix difference and the optional mtime wrapper used by files.
      const plain = name => name.replace(/^\\\\\?\\(?=[a-z]:\\)/i, "");
      assert.equal(plain(selection.path), plain(path));
      assert.equal(byProduct.get(id).filter(f => plain(f.path) === plain(path)).length, 1);
      assert.ok(!matches[0].localOnly && !matches[0].sharedLocal);
      const preview = entries.find(e => e.path === selection.path);
      const prefix = selection.size + ":";
      assert.ok(preview.stamp.startsWith(prefix) && preview.stamp.length > prefix.length);
      assert.equal(stamp, prefix + "Some(" + preview.stamp.slice(prefix.length) + ")");
      const listing = await request("packages", { id, path, stamp });
      assert.equal(listing.stamp, stamp);
      assert.equal(listing.truncated, false);
      assert.equal(listing.kind, candidates.length ? "looseZip" : "zip");
      assert.deepEqual(listing.packages.map(p => p.entry), candidates);
      registered.push({ id, file, variation, path, stamp, verifiedBytes });
    }
    return registered;
  }
  const original = await snapshot(call);
  return async restarted => {
    assert.deepEqual(await snapshot(restarted), original);
    for (const [i, { file, variation, verifiedBytes }] of original.entries())
      console.log(file, variation, verifiedBytes, "bytes ->", expected[i][3].join(", ") || "no Unity entries");
  };
}
