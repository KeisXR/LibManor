// Exercise a real pinned history engine, a throwaway Unity folder and an
// isolated Debug profile. Never start a service or read a personal library.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { historySession } from "./history-session.mjs";

const key = () => randomUUID().replaceAll("-", "");
const root = await mkdtemp(join(tmpdir(), "LibManor-Uno-"));
const trial = join(root, "trial", "uno-live");
const regular = join(root, "app.libmanor.desktop");
const project = join(root, "TestWardrobe");
const text = join(project, "Assets", "sample.txt");
const restored = join(root, "Wardrobe copy");
const resumed = join(root, "Wardrobe resumed");
const never = join(root, "outside");
const exists = path => stat(path).then(() => true, e => { if (e.code === "ENOENT") return false; throw e; });
const session = run => historySession(root, run);

try {
  for (const dir of ["Assets","ProjectSettings","Packages","Library"])
    await mkdir(join(project,dir),{recursive:true});
  await mkdir(regular);
  await writeFile(join(regular,"sentinel"),"keep");
  await writeFile(join(project,"ProjectSettings","ProjectVersion.txt"),"m_EditorVersion: 2022.3.22f1\n");
  await writeFile(join(project,"Packages","manifest.json"),'{"dependencies":{}}\n');
  await writeFile(join(project,"Packages","vpm-manifest.json"),
    JSON.stringify({locked:{"test.wardrobe.cape":{version:"1.2.3"}}}));
  await writeFile(join(project,"Library","ignore"),"regenerated");
  await writeFile(text,"first");
  let id, first, initialOperation, interrupted;
  await session(async ({call,work,events}) => {
    await call("trialStart",{mode:"empty"});
    const result = await call("projectAdd",{path:project});
    id = result.projects.find(p=>p.name===basename(project)).id;
    const status = await work(id,"status");
    assert.equal(status.enabled,false);
    assert.equal((await call("load")).trialHistoryEnabled,false);
    await assert.rejects(work(id,"overview"));
    await assert.rejects(call("historyWork",{action:"overview",projectPath:project}));
    const overview = () => call("historyWork",{action:"overview"});
    assert.equal((await overview()).enabled,false);
    assert.equal(status.historyRoot,join(trial,"local-history"));
    await assert.rejects(work(id,"preview"),/有効/);
    await assert.rejects(work(id,"enable",{enabled:true}),/確認/);
    await assert.rejects(work(id,"enable",{enabled:true,confirmed:true,storePath:never}));
    await work(id,"enable",{enabled:true,confirmed:true});
    assert.equal((await call("load")).trialHistoryEnabled,true);
    const preview = await work(id,"preview");
    assert.equal(preview.projectPath,project);
    assert.equal(preview.historyRoot,status.historyRoot);
    assert.equal(preview.unityRunning,false);
    await assert.rejects(work(id,"start",{confirmed:true,jobKey:"invalid"}));
    const start = await work(id,"start",{confirmed:true,jobKey:key()});
    assert.ok(start.capture.published,start.capture.message);
    first = start.capture.pointId;
    initialOperation = start.capture.opId;
    assert.ok(initialOperation);
    assert.ok(first);
    assert.equal((await work(id,"status")).state,"active");
    const firstSummary = (await overview()).projects.find(p=>p.id===id);
    const single = await work(id,"describe",{pointId:first});
    assert.equal(single.pointId,first);
    assert.equal(single.status,"verified");
    assert.equal(single.available,true);
    await assert.rejects(work(id,"describe",{pointId:key()}));
    await assert.rejects(work(id,"describe",{pointId:first,storePath:regular}));
    assert.deepEqual((await work(id,"restoreTargets")).targets,[]);
    assert.equal(firstSummary.history,1);
    assert.equal(firstSummary.backups,0);
    assert.equal(firstSummary.unresolved,0);
    assert.ok(firstSummary.lastCapturedAt);
    assert.equal(firstSummary.lastReason,"initial");
    assert.equal(firstSummary.captureWarning,false);
    assert.equal(firstSummary.locationKey,(await work(id,"status")).locationKey);
    assert.equal((await call("historyWork",{action:"settings"})).projects.find(p=>p.id===id).history,undefined);
    await assert.rejects(work(id,"start",{confirmed:true,jobKey:key()}));
    await work(id,"pause",{confirmed:true});
    assert.equal((await work(id,"status")).state,"paused");
    assert.equal((await overview()).projects.find(p=>p.id===id).history,1);
    await assert.rejects(work(id,"capture",{jobKey:key()}));
    await work(id,"resumeRecording",{confirmed:true});
    await writeFile(text,"second generation");
    const next = await work(id,"capture",{jobKey:key()});
    assert.ok(next.published,next.message);
    assert.notEqual(next.pointId,first);
    const secondSummary = (await overview()).projects.find(p=>p.id===id);
    assert.equal(secondSummary.history,2);
    assert.equal(secondSummary.backups,0);
    assert.equal(secondSummary.lastReason,"manual");
    assert.equal(secondSummary.state,"active");
    await assert.rejects(work(id,"protect",{pointId:first,protected:true}));
    await work(id,"protect",{pointId:first,protected:true,confirmed:true});
    const all = await work(id,"points",{verify:true});
    assert.ok(all.points.some(p=>p.pointId===first && p.protected && p.available));
    assert.ok(all.points.some(p=>p.pointId===next.pointId && p.available));
    assert.ok(events.some(e=>e.job==="local-history-capture"));
    assert.equal((await call("projectHistory",{id})).state,"untracked");
  });
  // Simulate a published first point followed by a crash before registry save.
  // A different operation must never be mistaken for that first point.
  const registry = join(trial, "history_projects.json");
  const pending = JSON.parse(await readFile(registry, "utf8"));
  const row = pending.projects[0];
  row.state = "initializing";
  row.pendingOpId = key();
  await writeFile(registry, JSON.stringify(pending));
  await session(async ({work}) => {
    assert.equal((await work(id,"status")).state,"initializing");
    await assert.rejects(work(id,"capture",{jobKey:key()}));
  });
  row.pendingOpId = initialOperation;
  await writeFile(registry, JSON.stringify(pending));
  await session(async ({call,work,cancel}) => {
    assert.equal((await work(id,"status")).state,"active");
    assert.equal((await work(id,"points")).points.length,2);
    const state = await call("projectHistory",{id,trialHistory:true});
    assert.equal(state.trialHistory,true);
    assert.ok(state.timeline,state.warning);
    const {revision,points} = state.timeline;
    const diff = await call("projectHistory",{id,trialHistory:true,compare:{revision,to:points[0].generation}});
    assert.ok(diff.timeline?.comparison,diff.warning);
    assert.ok(diff.timeline.comparison.entries.some(e=>e.path==="Assets/sample.txt" && e.change==="changed"));
    const comparison = {revision,from:points[1].generation,to:points[0].generation,backups:false};
    const summary = await work(id,"summary",{comparison});
    assert.equal(summary.trialHistory,true);
    assert.equal(summary.revision,revision);
    assert.ok(summary.highlights.some(s=>s.includes("その他のファイル")));
    assert.equal(summary.entries,undefined);
    assert.ok(!JSON.stringify(summary).includes("second generation"));
    for (const patch of [{revision:"stale"},{to:comparison.from},{backups:true},{pointId:first}])
      await assert.rejects(work(id,"summary",{comparison:{...comparison,...patch}}));
    await assert.rejects(work(id,"summary",{comparison,storePath:regular}));
    await assert.rejects(work(id,"summary",{comparison,confirmed:true}));
    const plan = destination=>work(id,"plan",{pointId:first,destination});
    for (const path of [project,join(project,"Assets","copy"),join(trial,"copy"),join(regular,"copy"),
      join(root,"missing","path"),"relative","C:\\Windows\\..\\escape"]) {
      await assert.rejects(plan(path));
    }
    const before = await plan(restored);
    assert.equal(before.missingCount,0);
    assert.equal(await exists(restored),false);
    const apply = (exportId,destination=restored) => work(id,"export",{pointId:first,destination,exportId,confirmed:true,jobKey:key()});
    await assert.rejects(apply(before.exportId,join(root,"wrong")));
    assert.equal(await exists(join(root,"wrong")),false);
    const ok = await plan(restored);
    // Make the receipt directory unavailable without interfering with the
    // restored files. Retry must only write the app's own local receipt.
    const marker = join(trial,"history-restores");
    await writeFile(marker,"receipt test",{flag:"wx"});
    const result = await apply(ok.exportId);
    assert.match(result.vpmNotice,/記録に失敗/);
    assert.equal(await readFile(marker,"utf8"),"receipt test");
    await unlink(marker);
    const targets = async () => (await work(id,"restoreTargets")).targets;
    const [retry] = await targets();
    assert.equal(retry.exportId,ok.exportId);
    assert.equal(retry.registrationFailed,true);
    assert.deepEqual(retry.missingPackages,["test.wardrobe.cape 1.2.3"]);
    assert.equal(retry.editorVersion,"2022.3.22f1");
    const registration = options=>work(id,"retryRegistration",{exportId:ok.exportId,confirmed:true,...options});
    await assert.rejects(registration({confirmed:false}));
    await assert.rejects(registration({destination:restored}));
    await assert.rejects(registration({exportId:key()}));
    // The same directory can now contain another store. A directory ID
    // alone must never authorize a read or a new receipt for the old one.
    const settings = await call("historyWork",{action:"settings"});
    const metadata = join(settings.projects.find(p=>p.id===id).storePath,"store.json");
    const original = await readFile(metadata);
    try {
      await writeFile(metadata,JSON.stringify({...JSON.parse(original),store_id:key()}));
      await assert.rejects(targets());
      await assert.rejects(registration({}));
      await assert.rejects(work(id,"describe",{pointId:first}));
    } finally { await writeFile(metadata,original); }
    assert.equal((await targets())[0].registrationFailed,true);
    await registration({});
    assert.equal((await targets())[0].registrationFailed,false);
    await assert.rejects(registration({}));
    assert.equal(await exists(join(restored,"Packages","test.wardrobe.cape")),false);
    assert.equal(await readFile(join(restored,"Assets","sample.txt"),"utf8"),"first");
    assert.equal(await readFile(text,"utf8"),"second generation");
    assert.equal(await exists(join(restored,"Library","ignore")),false);
    await assert.rejects(apply(ok.exportId));
    await assert.rejects(plan(restored));
    await assert.rejects(work(id,"resume",{jobKey:key(),confirmed:true,destination:restored,exportId:ok.exportId}));
    await writeFile(text,"unsaved third");
    const jobKey = key();
    cancel(jobKey);
    await assert.rejects(work(id,"capture",{jobKey}),/取消|取り消|中止/);
    assert.equal((await work(id,"points")).points.length,2);
    const discarded = join(root,"Wardrobe discarded");
    const planned = await plan(discarded);
    const stopped = key();
    cancel(stopped);
    await assert.rejects(work(id,"export",{destination:discarded,pointId:first,exportId:planned.exportId,
      confirmed:true,jobKey:stopped}),/取消|取り消|中止|キャンセル/);
    const discard = fields=>work(id,"cancelExport",{exportId:planned.exportId,destination:discarded,confirmed:true,...fields});
    await assert.rejects(discard({confirmed:false}));
    await assert.rejects(discard({pointId:first}));
    await assert.rejects(discard({exportId:"../other"}));
    await assert.rejects(discard({destination:resumed}));
    await assert.rejects(discard({destination:project}));
    assert.equal((await work(id,"points")).incompleteExports[0].exportId,planned.exportId);
    await discard({});
    await assert.rejects(discard({}));
    assert.deepEqual((await work(id,"points")).incompleteExports,[]);
    assert.equal(await exists(discarded),false);
    assert.equal(await readFile(text,"utf8"),"unsaved third");
    assert.equal(await readFile(join(restored,"Assets","sample.txt"),"utf8"),"first");
    const { exportId } = await plan(resumed);
    interrupted = exportId;
    const restoreKey = key();
    cancel(restoreKey);
    await assert.rejects(work(id,"export",{destination:resumed,pointId:first,exportId,
      confirmed:true,jobKey:restoreKey}),/取消|取り消|中止|キャンセル/);
    assert.equal(await exists(resumed),false);
  });
  await session(async ({call,work,cancel}) => {
    const pending = async () => (await work(id,"points")).incompleteExports;
    assert.equal((await work(id,"restoreTargets")).targets.length,1);
    const row = (await pending()).find(e=>e.exportId===interrupted);
    assert.equal(row?.pointId,first);
    assert.equal(row.destination,resumed);
    const resume = (fields={}) => work(id,"resume",{confirmed:true,jobKey:key(),
      destination:row.destination,exportId:row.exportId,...fields});
    await assert.rejects(resume({confirmed:false}),/確認/);
    await assert.rejects(resume({destination:"\\\\?\\" + resumed}));
    await assert.rejects(resume({destination:"\\\\?\\UNC\\invalid\\share\\copy"}));
    await assert.rejects(resume({destination:join(root,"different")}),/保存先/);
    assert.equal(await exists(join(root,"different")),false);
    const resumeKey = key();
    cancel(resumeKey);
    await assert.rejects(resume({jobKey:resumeKey}),/取消|取り消|中止|キャンセル/);
    assert.equal(await exists(resumed),false);
    await resume();
    assert.equal(await readFile(join(resumed,"Assets","sample.txt"),"utf8"),"first");
    assert.equal(await readFile(text,"utf8"),"unsaved third");
    assert.deepEqual(await pending(),[]);
    await assert.rejects(resume());
    const version = join(project,"ProjectSettings","ProjectVersion.txt");
    await writeFile(version,"m_EditorVersion: 6000.0.67f1\n");
    const migrated = await work(id,"capture",{jobKey:key()});
    assert.ok(migrated.published,migrated.message);
    const {timeline} = await call("projectHistory",{id,trialHistory:true});
    const comparison = {revision:timeline.revision,from:timeline.points[1].generation,
      to:timeline.points[0].generation,backups:false};
    // The current working copy must not supply evidence for either side.
    await writeFile(version,"m_EditorVersion: 6000.0.68f1\n");
    const {migration} = await work(id,"summary",{comparison});
    assert.equal(migration.fromVersion,"2022.3.22f1");
    assert.equal(migration.toVersion,"6000.0.67f1");
    assert.equal(migration.settingsFiles,1);
    await work(id,"enable",{enabled:false,confirmed:true});
    await assert.rejects(work(id,"restoreTargets"));
    await assert.rejects(work(id,"describe",{pointId:first}));
    await assert.rejects(work(id,"summary",{comparison}));
    assert.equal((await call("load")).trialHistoryEnabled,false);
    await assert.rejects(work(id,"points"));
    await assert.rejects(call("projectHistory",{id,trialHistory:true}));
    assert.equal((await work(id,"status")).enabled,false);
  });
  assert.equal(await exists(never),false);
  assert.deepEqual(await readdir(regular),["sentinel"]);
  assert.equal(await readFile(join(regular,"sentinel"),"utf8"),"keep");
  console.log("Isolated history: recording, comparison, protection, cancellation, restart, fresh restore, interrupted restore and original profile isolation OK");
} finally {
  await rm(root,{recursive:true,force:true,maxRetries:4});
}
