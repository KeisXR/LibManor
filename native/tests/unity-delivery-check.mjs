// node native/tests/unity-delivery-check.mjs <history-enabled Debug host> <fixture name> <editor fixture name> <PID> [--coral-imported]
// Use --projects --source-actions in a new fixture. The already open
// Studio13 belongs to a separate --many-projects fixture from avatar-hero.mjs.
// The only registration is in the first throwaway profile. No launch or Import.
// After manually importing just Coral in Studio13, --coral-imported checks
// fresh inspection keys in this host session, including the unselected Blue.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFile, realpath} from "node:fs/promises";
import {join, relative} from "node:path";
import {tmpdir} from "node:os";
import {historySession} from "./history-session.mjs";

const [fixture, editor, raw, ...options] = process.argv.slice(3);
const coralImported = options.length===1 && options[0]==="--coral-imported";
assert.ok(!options.length || coralImported,"Expected only [--coral-imported] after PID");
const pid = Number(raw);
assert.ok(Number.isSafeInteger(pid) && pid > 0);
const base = await realpath(tmpdir());
async function directory(name, ...parts) {
  assert.match(name,/^LibManor-Uno-[a-f0-9]{32}$/);
  const folder = join(base,name,...parts);
  assert.equal(await realpath(folder),folder);
  return folder;
}
const root = await directory(fixture);
const project = await directory(editor,"Projects","Studio13 木の実のアトリエ");
assert.equal(await readFile(join(project,"Assets","Notes.txt"),"utf8"),"Fixture\n");
assert.match(await readFile(join(project,"Assets","Notes.txt.meta"),"utf8"),/guid: 4{32}\b/);
const profile = await directory(fixture,"profile");
Object.assign(process.env,{APPDATA:join(profile,"Roaming"),LOCALAPPDATA:join(profile,"Local"),
  ProgramFiles:join(profile,"Programs"),HOME:profile,USERPROFILE:profile});
await historySession(root,async ({call,info})=>{
  assert.equal(info.ready,true);
  const id = "999220011";
  const files = await call("files",{id});
  const local = files.filter(row=>row.file==="Cape_Colors.zip" && row.saved);
  assert.equal(local.length,1);
  const {path,stamp} = local[0];
  const rel = relative(root,await realpath(path));
  assert.match(rel,/^Wardrobe[\\/]/);
  const before = await call("instances",{includeProjects:true});
  assert.equal(before.instances.length,1);
  assert.equal(before.instances[0].pid,pid);
  let inventory = await call("projects");
  assert.ok(!inventory.projects.some(p=>p.name==="Studio13 木の実のアトリエ" && p.path!==project),
    "Use --projects without --many-projects to avoid a duplicate Studio13");
  if (!inventory.projects.some(p=>p.path===project)) inventory = await call("projectAdd",{path:project});
  const rows = inventory.projects.filter(p=>p.path===project);
  assert.equal(rows.length,1);
  const projectId = rows[0].id;
  const {instances,projectStatus} = await call("instances",{includeProjects:true,projectId});
  assert.equal(instances.length,1,"Editor is not a verified destination: "+projectStatus);
  assert.equal(instances[0].pid,pid);
  assert.equal(instances[0].projectId,projectId);
  const target = {pid,window:instances[0].window};
  const entries = ["Cape/Cape_Coral.unitypackage","Cape/Cape_Blue.unitypackage"];
  const requestId = randomUUID().replaceAll("-","");
  const review = await call("inspect",{id,path,stamp,entries,projectId,target,requestId,direct:false});
  try {
    assert.equal(review.destinationProjectId,projectId);
    assert.equal(review.directHandoff,false);
    assert.equal(review.packages.length,2);
    for (const row of review.packages) assert.match(row.deliveryKey,/^[0-9a-f]{64}$/);
    assert.notEqual(review.packages[0].deliveryKey,review.packages[1].deliveryKey);
  } finally {
    await call("cancelReview",{requestId});
  }
  const result = await call("projectScan",{id:projectId,force:true,deliveryProducts:[id]});
  assert.ok(result.complete && !result.stale);
  function checkCape(scan, installedName) {
    assert.ok(scan.scannedAt && scan.complete && !scan.stale && !scan.deferred);
    const products = scan.products.filter(p=>p.boothId===id);
    assert.equal(products.length,1);
    const packages = products[0].packages.filter(p=>p.sourcePath===path);
    assert.equal(packages.length,entries.length);
    for (const entry of entries) {
      const name = entry.split("/").at(-1);
      const installed = name===installedName;
      const matches = packages.filter(p=>p.name===name);
      assert.equal(matches.length,1,name);
      const item = matches[0];
      assert.equal(item.file,"Cape_Colors.zip");
      assert.equal(item.variation,"ブルー・コーラル");
      assert.equal(item.loose,false);
      assert.equal(item.uniqueTotal,1,name);
      assert.equal(item.uniqueMatched,Number(installed),name);
      assert.equal(item.verdict,installed ? "installed" : "missing",name);
    }
    return packages;
  }
  const packages = coralImported ? checkCape(result,"Cape_Coral.unitypackage")
    : result.products.find(p=>p.boothId===id).packages;
  if (coralImported) {
    assert.equal(Object.keys(result.deliveryChecks).length,entries.length);
  }
  for (const [i,row] of review.packages.entries()) {
    const packageRow = packages.find(p=>p.name===entries[i].split("/").at(-1));
    if (coralImported) {
      assert.equal(row.name,packageRow.name);
      assert.ok(Object.hasOwn(result.deliveryChecks,row.deliveryKey),row.name);
    }
    assert.equal(result.deliveryChecks[row.deliveryKey],packageRow.verdict,packageRow.name);
    console.log(packageRow.name,packageRow.verdict);
  }
  const other = inventory.projects.find(p=>p.name==="こもれびの衣装部屋");
  assert.ok(other && other.id!==projectId);
  const different = await call("projectScan",{id:other.id,force:true,deliveryProducts:[id]});
  if (coralImported) checkCape(different,"Cape_Blue.unitypackage");
  assert.deepEqual(Object.values(different.deliveryChecks).sort(),["installed","missing"]);
  for (const row of review.packages) assert.ok(!Object.hasOwn(different.deliveryChecks,row.deliveryKey));
  console.log("Real editor window matched. Inspection cancelled. Delivery comparison is scoped to the registered project.");
},null);
