// Run the same offline scenario with the isolated Debug host or inside Windows Sandbox.
// This module has no process launcher or persistent profile of its own.
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { join } from "node:path";

export function firstLibraryFlow(json, folder, completed = []) {
  const products = JSON.parse(json).products;
  assert.deepEqual(products.map(p => p.boothId), ["999970001", "999970011", "999970012", "999970013"]);
  const ids = products.slice(1, 3).map(p => p.boothId);
  const name = "星空の着替え";
  let original;

  function avatarAndIds(state) {
    const avatar = state.avatars.find(a => a.owned && a.name.includes("プルミシエル"));
    assert.ok(avatar);
    const hits = state.items.filter(x => x.title.includes("星空"));
    assert.equal(hits.length, 3);
    const matching = hits.filter(x => (x.coverage?.eligible ?? x.avatars).includes(avatar.id));
    assert.deepEqual(matching.map(x => x.id).sort(), ids);
    return avatar.id;
  }

  async function prepare(call) {
    await call("trialStart", { mode: "empty" });
    assert.equal((await call("jsonPreview", { json })).count, 4);
    assert.equal((await call("load")).items.length, 0);
    completed.push("preview-without-write");
    assert.equal((await call("jsonPreview", { json })).count, 4);
    assert.equal((await call("json", { json, extractAfter: true })).result.inserted, 4);
    const avatarId = avatarAndIds(await call("load"));
    completed.push("four-products-two-outfits");
    await call("folder", { path: folder });
    const { entries, truncated } = await call("previewFiles", { path: folder });
    assert.equal(truncated, false);
    assert.equal(entries.length, 4);
    assert.equal(entries.filter(e => e.status === "matched").length, 2);
    const palette = entries.find(e => e.filename === "Palette.zip");
    assert.deepEqual(palette.choices.map(c => c.variation).sort(), ["赤", "青"].sort());
    assert.equal(entries.find(e => e.filename === "Unrelated.zip").choices.length, 0);
    return { avatarId, entries, palette };
  }

  async function create(call) {
    const { avatarId, entries, palette } = await prepare(call);
    function select(e, { boothId, filename, variation }) {
      return { path: e.path, size: e.size, boothId, filename, variation };
    }
    const selections = entries.filter(e => e.status === "matched").map(e => select(e, e.choices[0]));
    assert.deepEqual(await call("registerFiles", { path: folder, selections }), { registered: 2, errors: [] });
    const fresh = await call("previewFiles", { path: folder });
    assert.equal(fresh.entries.filter(e => e.status === "registered").length, 2);
    const reviews = fresh.entries.filter(e => e.status === "review");
    assert.deepEqual(reviews, [palette]);
    assert.ok((await call("files", { id: ids[0] })).every(f => f.file !== "Palette.zip" || !f.saved));
    completed.push("two-matches-one-review");
    const red = reviews[0].choices.find(c => c.variation === "赤");
    assert.deepEqual(await call("registerFiles", { path: folder, selections: [select(reviews[0], red)] }),
      { registered: 1, errors: [] });
    completed.push("registered-red-only");
    const { changedId: setId } = await call("createEmpty", { name, avatarIds: [avatarId] });
    original = { setId, avatarId, redPath: realpathSync.native(reviews[0].path) };
    await call("add", { setId, folderId: "", ids });
    await call("setProductFiles", { setId, folderId: "", id: ids[0], files: ["Palette.zip"], expectedFiles: [] });
    await call("pin", { setId });
    completed.push("pinned-set");
  }

  async function verify(call) {
    const state = await call("load");
    const avatarId = avatarAndIds(state);
    const set = state.sets.find(s => s.id === original.setId);
    assert.ok(set?.pinned);
    assert.equal(set.name, name);
    assert.equal(avatarId, original.avatarId);
    assert.deepEqual(set.ids, ids);
    assert.deepEqual(set.avatarIds, [avatarId]);
    assert.deepEqual(set.filesByProduct[ids[0]], ["Palette.zip"]);
    const files = await call("files", { id: ids[0] });
    const editions = files.filter(f => f.file === "Palette.zip");
    assert.equal(editions.length, 2);
    assert.deepEqual(editions.filter(f => f.saved && f.path && f.stamp).map(f => f.variation), ["赤"]);
    // Windows previews can use an extended-length path for the same file.
    assert.equal(realpathSync.native(editions.find(f => f.saved).path), original.redPath);
    const outfit = await call("files", { id: ids[1] });
    for (const [rows, filename] of [[files, "Starlight_Coat.zip"], [outfit, "Starlight_Dress.zip"]]) {
      const saved = rows.find(f => f.file === filename && f.saved && f.path && f.stamp);
      assert.ok(saved);
      assert.equal(realpathSync.native(saved.path), realpathSync.native(join(folder, filename)));
    }
    // A file with one unregistered edition still needs explicit review.
    // Check per-edition flags as well as the single-choice file statuses.
    const again = await call("previewFiles", { path: folder });
    assert.equal(again.truncated, false);
    assert.deepEqual(again.entries.filter(row => row.status === "registered").map(row => row.filename).sort(),
      ["Starlight_Coat.zip", "Starlight_Dress.zip"]);
    const pending = again.entries.filter(row => row.status === "review");
    assert.deepEqual(pending.map(row => row.filename), ["Palette.zip"]);
    assert.deepEqual(pending[0].choices.filter(c => c.registered).map(c => c.variation), ["赤"]);
    assert.deepEqual(pending[0].choices.filter(c => !c.registered).map(c => c.variation), ["青"]);
    assert.ok(!again.entries.some(row => row.status === "matched"));
    assert.equal(again.entries.find(row => row.filename === "Unrelated.zip").choices.length, 0);
    assert.ok((await call("files", { id: "999970013" })).every(f => !f.saved));
    completed.push("restart-and-verify");
  }
  return { prepare, create, verify };
}
