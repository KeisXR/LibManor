// node native/tests/inspection-settings.mjs <Debug Uno host>
// Inspect only. No OS dispatch, Unity discovery, AV opt-in or live library.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { unityPackage } from "./saved-avatars.mjs";

const version = JSON.parse(await readFile(new URL("../../package.json",import.meta.url),"utf8")).version;
const id = "7331717";
const allowed = new Set(["hello","trialStart","json","previewFiles","registerFiles","files",
  "packages","inspectionDetails","inspectionSettings","inspect","cancelReview","shutdown"]);

export async function inspectionTrial(root,host,ready,run,testEditorPid=null) {
  const name = basename(root);
  assert.match(name,/^LibManor-Uno-[a-zA-Z0-9-]+$/);
  assert.equal(relative(tmpdir(),dirname(root)),"");
  assert.ok((await lstat(root)).isDirectory());
  if (!ready) assert.deepEqual(await readdir(root),[],"Refusing to modify an existing profile");
  // The host takes its lease before hello. Recognize the Debug-only code
  // before starting it, then require the live isolation bit as well.
  assert.ok((await lstat(host)).isFile());
  const binary = await readFile(host);
  for (const marker of ["LIBMANOR_UNO_TEST_NAME","LibManor-Uno-","VRCLIBMAN_DEV_DATA_DIR","inspectionSettings","unity-cache"])
    assert.ok(binary.includes(marker),"Use a current, isolated Debug host");
  const child = spawn(host,["--uno-trial"],{
    env:{...process.env,LIBMANOR_UNO_TEST_NAME:name,VRCLIBMAN_DEV_DATA_DIR:root},
    windowsHide:true,stdio:["pipe","pipe","ignore"]
  });
  const exited = once(child,"exit");
  const timer = setTimeout(()=>child.kill(),90000);
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  let seq = 0;
  async function call(op,fields={}) {
    const editor = Number.isInteger(testEditorPid) && testEditorPid>0;
    assert.ok((allowed.has(op) || (editor && ["instances","create","inspectSet"].includes(op))) && !("op" in fields));
    if (op==="inspect" || op==="inspectSet") {
      if (editor) assert.ok(!fields.useAssociation && fields.target?.pid===testEditorPid);
      else assert.ok(fields.useAssociation===true && !("target" in fields));
    }
    if (fields.patch && "windowsAvScan" in fields.patch) assert.equal(fields.patch.windowsAvScan,false);
    child.stdin.write(JSON.stringify({seq:++seq,request:{op,...fields}})+"\n");
    for (;;) {
      const {value,done} = await lines.next();
      assert.ok(!done,op+" ended without response");
      if (!value.startsWith("{")) continue;
      const reply = JSON.parse(value);
      if (!("result" in reply || "error" in reply)) continue;
      assert.equal(reply.seq,seq,op);
      if (reply.error) throw Error(op+" failed: "+reply.error);
      return reply.result;
    }
  }
  try {
    const hello = await call("hello",{protocol:1,version,trial:true});
    assert.ok(hello.isolated===true && hello.trial===true && hello.version===version);
    assert.equal(hello.ready,ready);
    for (const op of ["inspectionSettings","inspect","cancelReview"]) assert.ok(hello.capabilities.includes(op),op);
    if (!ready) assert.equal((await call("trialStart",{mode:"empty"})).ready,true);
    assert.equal((await call("inspectionSettings")).windowsAvScan,false);
    await run(call);
    assert.equal((await call("shutdown")).stopped,true);
  } finally {
    child.stdin.end();
    const [code] = await exited;
    clearTimeout(timer);
    assert.equal(code,0);
  }
}

// All C# here is text for the static analyzer. Nothing is compiled or run.
const source = (n,name,text) => unityPackage("7".repeat(31)+n,"Assets/Starfall/Editor/"+name+".cs",text);
export const reviewExamples = [
  {filename:"04_EditorTools.unitypackage",variation:"エディター用",finding:"editor_script",
    bytes:source(4,"EditorTools","internal static class EditorTools {}"),skip:["standard","minimal"]},
  {filename:"05_PreviewHooks.unitypackage",variation:"読み込み時の処理",finding:"editor_reload",
    bytes:source(5,"PreviewHooks","[UnityEditor.InitializeOnLoad] internal static class PreviewHooks {}"),skip:[]},
  {filename:"06_PaletteReader.unitypackage",variation:"配色の読み込み",finding:"file_read",
    bytes:source(6,"PaletteReader","class PaletteReader { string Read(string path) { return System.IO.File.ReadAllText(path); } }"),
    skip:["minimal"]},
];

export async function seedInspectionTrial(call,root,contents) {
  const folder = join(root,"Wardrobe");
  await mkdir(folder);
  const files = contents.map(({filename,variation,bytes},i)=>({
    filename,variation,sizeBytes:bytes.length,downloadableId:String(650171+i)
  }));
  for (const {filename,bytes} of contents) {
    assert.equal(basename(filename),filename);
    await writeFile(join(folder,filename),bytes,{flag:"wx"});
  }
  await call("json",{json:JSON.stringify({products:[{
    boothId:id,title:"Starfall Wardrobe  星空の衣装セット",shopName:"Starfall Atelier",boothCategoryName:"3D衣装",files
  }]})});
  // The interactive folder picker also checks installed profiles' paths.
  // Seed only this one setting in the new test database instead.
  const trial = join(root,"trial","uno-live");
  for (const dir of [join(root,"trial"),trial]) assert.ok((await lstat(dir)).isDirectory());
  const path = join(trial,"library.sqlite");
  const stat = await lstat(path);
  assert.ok(stat.isFile() && stat.nlink===1);
  const db = new DatabaseSync(path);
  try {
    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('library_folder',?)").run(folder);
  } finally { db.close(); }
  const preview = await call("previewFiles",{path:folder});
  assert.equal(preview.entries.length,files.length);
  const selections = preview.entries.map(row=>{
    assert.equal(row.status,"matched",row.filename);
    const [{boothId,filename,variation}] = row.choices;
    assert.equal(boothId,id);
    return {path:row.path,size:row.size,boothId,filename,variation};
  });
  assert.equal((await call("registerFiles",{path:folder,selections})).registered,files.length);
  const saved = await call("files",{id});
  assert.equal(saved.length,files.length);
  for (const file of saved) assert.ok(file.saved && file.canUnityOpen && file.stamp,file.file);
  return saved.map(file=>({...file,id}));
}

const expected = importConfirmation => ({
  importConfirmation, windowsAvScan:false, windowsAvScanSupported:process.platform==="win32"
});
async function checkMode(call,mode) {
  assert.deepEqual(await call("inspectionSettings"),expected(mode));
}
async function setMode(call,mode) {
  const result = await call("inspectionSettings",{patch:{importConfirmation:mode},confirmed:true});
  assert.deepEqual(result,expected(mode));
  await checkMode(call,mode);
}

async function test(root,host) {
  const cases = [
    {filename:"01_Ribbon.unitypackage",variation:"髪飾り",action:"proceed",skip:[],
      bytes:unityPackage("7".repeat(31)+"1","Assets/Starfall/Ribbon.txt","Ribbon")},
    ...reviewExamples,
    {filename:"07_Incomplete.unitypackage",variation:"破損したファイル",action:"stop",skip:[],
      finding:"inspection_stopped",bytes:Buffer.from("Incomplete package")},
  ];
  await inspectionTrial(root,host,false,async call=>{
    await checkMode(call,"standard");
    for (const change of [
      {patch:{importConfirmation:"minimal"}},
      {patch:{windowsAvScan:false}},
      {patch:{importConfirmation:"minimal"},confirmed:false},
      {patch:{importConfirmation:"strict",windowsAvScan:false},confirmed:true},
      {patch:{importConfirmation:"unknown"},confirmed:true},
      {patch:{backgroundMode:true},confirmed:true},
    ]) await assert.rejects(call("inspectionSettings",change));
    await checkMode(call,"standard");
    const saved = await seedInspectionTrial(call,root,cases);
    const scratch = join(root,"trial","uno-live","unity-cache","unity-import");
    const inspect = async (example,mode,fileNameOpen) => {
      const {path,stamp} = saved.find(f=>f.file===example.filename);
      const requestId = mode+"-"+example.filename.split("_")[0]+(fileNameOpen?"-name":"-picker");
      const review = await call("inspect",{path,stamp,id,entries:[""],requestId,useAssociation:true,direct:true,
        ...(fileNameOpen ? {fileNameOpen:true} : {})});
      assert.match(review.destinationLabel,/OS の関連付け/);
      assert.equal(review.destinationProjectId,null);
      assert.equal(review.dependencies.checked,false);
      assert.ok(review.operationId);
      assert.equal(review.packages.length,1);
      const [report] = review.packages;
      const context = mode+" "+example.filename;
      assert.ok(["disabled","unsupported"].includes(report.avScan),context);
      assert.equal(report.action,example.action || "review",context);
      if (example.finding) assert.ok(report.findings.some(f=>f.review && f.kind===example.finding),context);
      if (report.action!=="stop") assert.equal(report.coverage,"complete",context);
      // All-proceed batches also have skipReview=false. This bit only
      // exempts a known review finding, and never reclassifies its report.
      assert.equal(review.skipReview,example.skip.includes(mode),context);
      assert.equal(review.directHandoff,fileNameOpen && (report.action==="proceed" || example.skip.includes(mode)),
        (fileNameOpen?"Explicit saved filename: ":"Picker fallback: ")+context);
      assert.ok((await readdir(scratch)).some(name=>name.startsWith("check-")));
      return requestId;
    };
    // Registry revocation itself is tested in Rust. Attempting a dispatch
    // here would risk starting a real OS association on a regression.
    for (const mode of ["standard","minimal","strict"]) {
      if (mode!=="standard") await setMode(call,mode);
      for (const example of cases) for (const fileNameOpen of [false,true]) {
        const requestId = await inspect(example,mode,fileNameOpen);
        await call("cancelReview",{requestId});
        assert.deepEqual(await readdir(scratch),[]);
      }
    }
    const {path,stamp} = saved.find(f=>f.file===cases[0].filename);
    const request = {path,stamp,id,entries:[""],useAssociation:true,direct:true,fileNameOpen:true};
    for (const [i, change] of [{stamp:""}, {stamp:"expired"}, {direct:false}, {entries:["nested.unitypackage"]},
      {fileNameOpen:"true"}, {remoteSource:{}}, {librarySource:{}}, {projectId:"wrong"}].entries()) {
      await assert.rejects(call("inspect",{...request,...change,requestId:"invalid-name-"+i}));
      assert.deepEqual(await readdir(scratch),[]);
    }
    const off = await call("inspectionSettings",{patch:{windowsAvScan:false},confirmed:true});
    assert.deepEqual(off,expected("strict"));
  });
  await inspectionTrial(root,host,true,async call=>{
    await checkMode(call,"strict");
    await setMode(call,"minimal");
  });
  await inspectionTrial(root,host,true,async call=>{
    await checkMode(call,"minimal");
    await setMode(call,"standard");
  });
}

if (process.argv[1] && relative(process.argv[1],fileURLToPath(import.meta.url))==="") {
  const host = resolve(process.argv[2]);
  const root = await mkdtemp(join(tmpdir(),"LibManor-Uno-"));
  try {
    await test(root,host);
    console.log("Isolated inspection settings: persistence, confirmation, normal, editor, reload, read and stopped reports OK");
  } finally { await rm(root,{recursive:true,force:true,maxRetries:4}); }
}
