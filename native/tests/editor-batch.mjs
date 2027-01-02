// Only explicitly chosen synthetic IDs below may ever enter editorApply.
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stageUnity } from "../../scripts/stage-unity.mjs";

export async function editorBatch(call, root) {
  await call("trialStart", { mode: "empty" });
  await assert.rejects(call("editorPlan"), /有効/);
  stageUnity("trial", join(root, "trial"));
  const confirmed = { confirmed: true };
  const status = await call("editorEnable", { ...confirmed, enabled: true });
  const pkg = "app.vrclibman.unity";
  const trial = join(root, "trial", "uno-live", "unity-package", pkg);
  const reference = "file:" + trial.replaceAll("\\", "/");
  assert.equal(status.folder, trial);
  const foreign = "file:/Users/fixture/Library/Application Support/app.libmanor.desktop/unity-package/" + pkg;
  const windows = "file:C:/Users/fixture/AppData/Local/app.libmanor.desktop/unity-package/" + pkg;
  const original = value => JSON.stringify({ dependencies: { other: "1.2.3", [pkg]: value } });
  const created = new Set();
  async function project(name, source = original()) {
    const path = join(root, name);
    const manifest = join(path, "Packages", "manifest.json");
    for (const dir of ["Assets", "ProjectSettings", "Packages"]) await mkdir(join(path, dir), { recursive: true });
    await writeFile(join(path, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 2022.3.22f1\n");
    await writeFile(manifest, source);
    const list = await call("projectAdd", { path });
    const { id } = list.projects.find(row => row.path === path);
    created.add(id);
    return { id, path, manifest, source, read: () => readFile(manifest, "utf8") };
  }
  const a = await project("Editor A");
  const b = await project("Editor B");
  const c = await project("Editor C");
  const repair = await project("Editor Foreign", "\uFEFF" + original(foreign) + "\r\n");
  const local = await project("Editor Normal", original(windows));
  const custom = await project("Editor Custom", original("file:../local"));
  const hidden = await project("Editor Hidden");
  await call("projectHide", { id: hidden.id, hidden: true });
  const vpm = await project("Editor VPM");
  const vpmJson = JSON.stringify({ dependencies: { [pkg]: {} } });
  await writeFile(join(vpm.path, "Packages", "vpm-manifest.json"), vpmJson);
  const row = (review, target) => review.projects.find(r => r.id === target.id);
  const one = p => call("editorPlan", { id: p.id });
  function apply(review, targets, repair = false, confirm = true) {
    assert.ok(targets.every(p => created.has(p.id)));
    return call("editorApply", {
      confirmed: confirm, ids: targets.map(p => p.id), plan: review.plan, repair
    });
  }
  const review = await call("editorPlan");
  assert.equal(review.reference, reference);
  assert.ok(review.projects.every(p => created.has(p.id)));
  for (const item of [a, b, c]) assert.equal(row(review, item).action, "add");
  for (const item of [hidden, vpm, custom, local]) {
    assert.equal(row(review, item).action, "skip");
    assert.ok(row(review, item).reason);
  }
  assert.equal(row(review, repair).action, "repair");
  await assert.rejects(apply(review, [a, b], false, false), /確認/);
  await assert.rejects(apply(review, [repair], true), /確認/);
  await assert.rejects(apply(await call("editorPlan"), [a, repair]), /確認/);
  await assert.rejects(apply(await one(a), [b]), /確認/);
  await assert.rejects(apply(await one(b), [b, b]), /確認/);
  for (const item of [a, b, c, hidden, vpm, custom, local, repair]) assert.equal(await item.read(), item.source);

  const plan = await call("editorPlan");
  const concurrent = original("9.0.0");
  await writeFile(c.manifest, concurrent);
  const outcome = await apply(plan, [a, b, c]);
  assert.equal(outcome.changed, 2);
  assert.equal(row(outcome, c).changed, false);
  assert.ok(row(outcome, c).reason);
  await assert.rejects(apply(plan, [a, b, c]), /確認/);
  for (const item of [a, b]) {
    assert.deepEqual(JSON.parse(await item.read()), JSON.parse(original(reference)));
    assert.deepEqual(await readdir(join(item.path, "Packages")), ["manifest.json"]);
    assert.equal(row(await one(item), item).action, "skip");
  }
  assert.equal(await c.read(), concurrent);

  const first = await one(repair);
  assert.equal(row(first, repair).previous, foreign);
  const alternate = repair.source.replace("app.libmanor.desktop", "app.vrclibman.desktop");
  await writeFile(repair.manifest, alternate);
  assert.equal((await apply(first, [repair], true)).changed, 0);
  assert.equal(await repair.read(), alternate);
  await assert.rejects(apply(await one(repair), [repair]), /確認/);
  assert.equal((await apply(await one(repair), [repair], true)).changed, 1);
  assert.equal(await repair.read(), alternate.replace(foreign.replace("app.libmanor.desktop", "app.vrclibman.desktop"), reference));
  for (const item of [hidden, vpm, custom, local]) assert.equal(await item.read(), item.source);

  await writeFile(c.manifest, c.source);
  const final = await one(c);
  const packageJson = join(trial, "package.json");
  const newer = JSON.stringify({ name: pkg, version: "99.0.0" });
  await writeFile(packageJson, newer);
  await assert.rejects(apply(final, [c]), /新しい/);
  assert.equal(await readFile(packageJson, "utf8"), newer);
  assert.equal(await c.read(), c.source);
  assert.equal((await call("status")).listening, false);
}
