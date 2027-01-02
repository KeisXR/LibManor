// Inspect only, against a named disposable Unity window. There is no launch request.
// node native/tests/inspection-direct.mjs <Debug host> <test project name> <pid>
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inspectionTrial, seedInspectionTrial, reviewExamples } from "./inspection-settings.mjs";
import { unityPackage } from "./saved-avatars.mjs";

const [host, project, pid] = process.argv.slice(2);
assert.ok(/^LibManor[0-9]+-Test[A-Za-z0-9-]+$/.test(project) && /^[1-9][0-9]*$/.test(pid));
const root = await mkdtemp(join(tmpdir(),"LibManor-Uno-"));
try {
  await inspectionTrial(root,resolve(host),false,async call=>{
    const instance = (await call("instances")).find(i=>i.pid===Number(pid) && i.project===project);
    assert.ok(instance,"The specified disposable Unity project must be open");
    const target = {pid:instance.pid,window:instance.window};
    const normal = {filename:"01_Ribbon.unitypackage",variation:"髪飾り",
      bytes:unityPackage("7".repeat(31)+"1","Assets/Starfall/Ribbon.txt","Ribbon")};
    const examples = [normal,...reviewExamples];
    const saved = await seedInspectionTrial(call,root,examples);
    const selected = example=>saved.find(f=>f.file===example.filename);
    async function inspect({op,...request},direct,expected) {
      const requestId = randomUUID().replaceAll("-","");
      const result = await call(op,{...request,direct,target,requestId});
      try {
        assert.equal(result.destinationProjectId,null);
        assert.equal(result.dependencies.uncheckedReason,"destination");
        assert.equal(result.directHandoff,expected,"Unexpected direct handoff eligibility");
        return result;
      } finally { await call("cancelReview",{requestId}); }
    }
    for (const level of ["standard","minimal","strict"]) {
      await call("inspectionSettings",{patch:{importConfirmation:level},confirmed:true});
      for (const example of examples) {
        const {id,path,stamp} = selected(example);
        const request = {op:"inspect",id,path,stamp,entries:[""]};
        const result = await inspect(request,true,example===normal || example.skip.includes(level));
        assert.equal(result.packages.length,1);
        assert.equal(result.packages[0].action,example===normal?"proceed":"review");
        if (example===normal) await inspect(request,false,false);
      }
    }
    const {id} = selected(normal);
    const setId = (await call("create",{name:"確認画面の試験",ids:[id]})).changedId;
    const files = [normal,reviewExamples[0]].map(e=>({boothId:id,path:selected(e).path,entries:[""]}));
    const set = {op:"inspectSet",setId,files};
    assert.equal((await inspect(set,true,false)).packages.length,2);
    await call("inspectionSettings",{patch:{importConfirmation:"standard"},confirmed:true});
    assert.equal((await inspect(set,true,true)).packages.length,2);
    await inspect(set,false,false);
  },Number(pid));
  console.log("Isolated Unity window checks: direct, external, strict, standard, minimal, sets and cancellation OK; no launches");
} finally {
  await rm(root,{recursive:true,force:true,maxRetries:4});
}
