// Run with a debug build. The child uses only a fresh temporary Uno database.
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { link, mkdtemp, mkdir, readFile, realpath, rename, symlink, unlink, writeFile, rm } from "node:fs/promises";
import { join, basename, dirname } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { avatarFixture, savedScene } from "./saved-avatars.mjs";
const root = await mkdtemp(join(tmpdir(), "LibManor-Uno-"));
const child = spawn(process.argv[2], ["--uno-host"], {
  env: { ...process.env, LIBMANOR_UNO_TEST_NAME: basename(root), VRCLIBMAN_DEV_DATA_DIR: root },
  stdio: ["pipe", "pipe", "ignore"], windowsHide: true
});
const exit = once(child, "exit");
const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
const timer = setTimeout(()=>child.kill(), 90000);
let indexChanges = 0;
const scanUpdates = [];
async function invoke(op, fields={}) {
  child.stdin.write(JSON.stringify({op,...fields})+"\n");
  for (;;) {
    const {value,done}=await lines.next();
    if(done) throw new Error(op+" did not receive a response");
    if(!value.startsWith("{"))continue;
    const message=JSON.parse(value);
    if (message.progress?.job === "scan") {
      assert.deepEqual(Object.keys(message.progress).sort(), ["current","job","state","total"]);
      scanUpdates.push(message.progress);
      continue;
    }
    if ("unityIndexChanged" in message) {
      assert.deepEqual(message, { unityIndexChanged:true });
      ++indexChanges;
      continue;
    }
    if(message.error)throw new Error(op+" failed: "+message.error);
    if("result" in message)return message.result;
  }
}
try {
  const greeting = await invoke("hello", {protocol:1,trial:false});
  assert.equal(greeting.isolated,true,"Use a current Debug host with an isolated test profile.");
  const status=await invoke("status");
  assert.equal(status.listening,false);
  assert.equal(status.integration.mode,"extension");
  const connection = await invoke("status", { connectionOnly:true });
  assert.deepEqual(Object.keys(connection).sort(), ["integration", "listening"]);
  assert.equal(connection.listening, false);
  assert.deepEqual(connection.integration, status.integration);
  assert.ok("stats" in await invoke("status", { connectionOnly:"true" }));
  await assert.rejects(invoke("pairingCode"), /受信/);
  assert.equal((await invoke("status", { connectionOnly:true })).listening, false);
  const catalog = await invoke("catalogInfo");
  assert.ok(catalog.count > 0 && catalog.fetchedOn && catalog.credit && catalog.author);
  assert.equal(catalog.sourceUrl,"https://github.com/eringiriri/mochifitter_list");
  assert.equal(catalog.termsUrl,catalog.sourceUrl+"/blob/main/terms.html");
  await readFile(join(root,"uno-live","library.sqlite"));
  assert.equal((await invoke("load")).items.length,0);
  assert.ok(Array.isArray(await invoke("instances")), "従来の窓一覧を保つ");
  const targets = await invoke("instances", {includeProjects:true, boothId:"7331411"});
  assert.ok(Array.isArray(targets.instances) && Array.isArray(targets.projects));
  assert.deepEqual(targets.linkedProjectIds, [], "未登録の商品には接続先を提案しない");
  if (targets.instances.length <= 1) assert.deepEqual(targets.projects, []);
  for (const projectId of [null,"","not-a-project",420])
    await assert.rejects(invoke("instances", {includeProjects:true,projectId}),/プロジェクト/);
  const scoped = await invoke("instances", {includeProjects:true,projectId:"0123456789abcdef"});
  assert.ok(scoped.instances.every(instance => Object.hasOwn(instance, "projectId") && !("heading" in instance)));
  assert.equal(scoped.launchProjectIds, undefined);
  const retryTargets = await invoke("instances", {includeProjects:true,includeLaunchProjects:true,boothId:"7331411"});
  assert.deepEqual(retryTargets.projects, [], "試用版以外のホストでは未起動のプロジェクトの起動を提案しない");
  assert.equal(retryTargets.launchProjectIds, undefined);
  for (const instance of targets.instances) {
    assert.ok(!("heading" in instance));
    if (instance.projectId) {
      const linked = targets.projects.filter(project => project.id === instance.projectId);
      assert.equal(linked.length, 1);
      assert.equal(linked[0].version, instance.version);
    }
  }
  const label = await invoke("labelCreate",{name:"衣装"});
  await invoke("labelRename",{label:label.id,name:"衣装セット"});
  await invoke("prices",{show:false});
  const page = await invoke("orders",{query:{limit:50}});
  assert.equal(page.status.showPrices,false);
  assert.equal(page.labels[0].name,"衣装セット");
  assert.equal((await invoke("summary")).orders,0);
  assert.deepEqual(await invoke("pending"),{route:null,unity:null});
  await invoke("interval",{ms:750});
  assert.equal((await invoke("status")).interval,750);
  await assert.rejects(invoke("interval",{ms:10}));
  await invoke("interval",{ms:1000});
  const fixture = new DatabaseSync(join(root,"uno-live","library.sqlite"));
  try {
    fixture.exec(`
      INSERT INTO purchase_orders(order_id,ordered_at,total_yen,source,recorded_at,updated_at)
        VALUES('123456','2026-06-01',1400,'history','2026-06-01','2026-06-01');
      INSERT INTO purchase_items(order_id,position,booth_id,name,shop,price_yen,boost_yen,quantity)
        VALUES('123456',0,'7331411','ワンピース','サンプル',1200,200,1);
      INSERT INTO purchase_orders(order_id,ordered_at,total_yen,source,recorded_at,updated_at,detail_read_at)
        VALUES('123457','2026-06-02',NULL,'history','2026-06-02','2026-06-02','2026-06-02');
      INSERT INTO purchase_items(order_id,position,booth_id,name,shop,price_yen,boost_yen,quantity)
        VALUES('123457',0,'7331412','価格不明','サンプル',NULL,NULL,1),
              ('123457',1,'7331413','無料','サンプル',0,0,1);
    `);
  } finally {
    fixture.close();
  }
  const [order] = (await invoke("orders",{query:{query:"ワンピース"}})).orders;
  assert.equal(order.orderId,"123456");
  assert.equal(order.items[0].priceYen,1200);
  assert.equal(order.items[0].boostYen,200);
  assert.equal(order.items[0].amountYen,1400);
  const pending = await invoke("orders",{query:{pendingOnly:true,offset:50}});
  assert.equal(pending.status.pendingDetails,1);
  assert.equal(pending.total,1);
  assert.equal(pending.offset,0);
  assert.equal(pending.orders[0].orderId,"123456");
  const complete = (await invoke("orders",{query:{}})).orders.find(o=>o.orderId==="123457");
  assert.ok(complete.detailRead);
  assert.deepEqual(complete.items.map(item=>item.priceYen),[null,0]);
  await invoke("gift",{id:"123457",gift:true});
  assert.equal((await invoke("summary")).giftUnknownAmountItems,1);
  await invoke("gift",{id:"123457",gift:null});
  await invoke("itemLabels",{item:order.items[0].id,labels:[label.id]});
  await invoke("gift",{id:order.orderId,gift:true});
  assert.equal((await invoke("orders",{query:{labelId:label.id,gift:true}})).total,1);
  assert.equal((await invoke("summary",{year:2026})).giftItems,1);
  await invoke("gift",{id:order.orderId,gift:null});
  assert.equal((await invoke("orders",{query:{gift:true}})).total,0);
  await invoke("labelDelete",{label:label.id});
  assert.equal((await invoke("orders",{query:{}})).labels.length,0);
  const json=JSON.stringify({products:[{boothId:"7331411",title:"ライム対応 ワンピース",boothCategoryName:"3D衣装",files:[{filename:"Dress.zip",size:3}]}]});
  assert.equal((await invoke("jsonPreview",{json})).count,1);
  await assert.rejects(invoke("json",{json,extractAfter:"false"}), /読み込み後の分類/);
  assert.equal((await invoke("load")).items.length,0);
  const manual = await invoke("json",{json:json.replace("ワンピース","ドレス"),extractAfter:false});
  assert.equal(manual.result.inserted,1);
  assert.equal(manual.classification,null);
  const automatic = await invoke("json",{json,extractAfter:true});
  assert.equal(automatic.result.updated,1);
  assert.equal(automatic.classification.processed,1);
  const repeated = await invoke("json",{json,extractAfter:true});
  assert.equal(repeated.result.unchanged,1);
  assert.equal(repeated.classification,null);
  const loaded=await invoke("load");
  assert.equal(loaded.items[0].id,"7331411");
  assert.equal((await invoke("status")).stats.products,1);
  const avatar=await invoke("avatarSave",{avatar:{displayName:"サンプル衣装用",aliases:[],notes:"検証用"}});
  assert.ok((await invoke("knowledge")).avatars.some(a=>a.id===avatar));
  const image = join(root, "sample.png");
  await writeFile(image, await readFile(new URL("../../src-tauri/icons/libmanor/48x48.png", import.meta.url)));
  const invalid = join(root, "invalid.png");
  await writeFile(invalid, "not an image");
  assert.equal(await invoke("avatarHeroImage", {id:avatar}), null);
  await assert.rejects(invoke("avatarHero", {id:"missing", path:image}));
  await invoke("avatarHero", {id:avatar, path:image});
  const hero = await invoke("avatarHeroImage", {id:avatar});
  assert.equal(dirname(hero), join(root,"uno-live","hero_images"));
  await assert.rejects(invoke("avatarHero", {id:avatar, path:invalid}));
  await assert.rejects(invoke("avatarHero", {id:avatar, path:image, clear:true}));
  assert.equal(await invoke("avatarHeroImage", {id:avatar}), hero);
  await invoke("avatarHero", {id:avatar, clear:true});
  assert.equal(await invoke("avatarHeroImage", {id:avatar}), null);
  await assert.rejects(invoke("attachProduct",{id:"7331411",avatarId:"absent"}));
  await invoke("attachProduct",{id:"7331411",avatarId:avatar});
  assert.ok((await invoke("product",{id:"7331411"})).linkedAvatarIds.includes(avatar));
  await invoke("productUpdate",{update:{boothId:"7331411",avatarIds:[avatar],purchasedEditions:{mode:"specific",avatarIds:[avatar]}}});
  const edited=await invoke("product",{id:"7331411"});
  assert.deepEqual(edited.linkedAvatarIds,[avatar]);
  assert.deepEqual(edited.purchasedEditions.avatarIds,[avatar]);
  assert.equal((await invoke("load")).items[0].avatars[0],"サンプル衣装用");
  const ids=["7331411"];
  assert.equal((await invoke("productLink", {id:ids[0]})).kind, "asset");
  await assert.rejects(invoke("markOwnedAvatar", {id:ids[0]}), /アバター本体ではない分類/);
  assert.equal((await invoke("productLink", {id:ids[0]})).kind, "asset");
  assert.equal(await invoke("productLink", {id:"9999999999"}), null);
  assert.ok(Array.isArray((await invoke("runs")).runs));
  assert.ok(Array.isArray(await invoke("entrySearch",{query:"ワンピース"})));
  assert.ok(Array.isArray(await invoke("unresolved")));
  await assert.rejects(invoke("undoEntry",{entry:-1}));
  await invoke("updateTargets",{patch:{boothId:ids[0],enabled:true}});
  assert.ok((await invoke("updateStatus")).rows.some(r=>r.boothId===ids[0]&&r.enabled));
  assert.ok(Array.isArray(await invoke("updateHistory")));
  await assert.rejects(invoke("create",{name:"選択なし",ids:[]}));
  await assert.rejects(invoke("createEmpty",{name:"空",avatarId:"absent"}));
  const blank=await invoke("createEmpty",{name:"準備中",avatarId:avatar});
  const initialSet = blank.sets.find(s=>s.id===blank.changedId);
  assert.deepEqual(initialSet.ids,[]);
  assert.ok(initialSet.created > 0);
  assert.equal(initialSet.updated,initialSet.created);
  await invoke("add",{setId:blank.changedId,ids});
  const addedSet = (await invoke("load")).sets.find(s=>s.id===blank.changedId);
  assert.deepEqual(addedSet.ids,ids);
  assert.equal(addedSet.created,initialSet.created);
  assert.ok(addedSet.updated > initialSet.updated);
  const another = await invoke("avatarSave", {avatar:{displayName:"フォルダの対象",aliases:[],notes:""}});
  const setId = blank.changedId;
  const blankSet = async () => (await invoke("load")).sets.find(s=>s.id === setId);
  await invoke("rename", {setId, name:"共有", avatarIds:[avatar, another]});
  assert.deepEqual((await blankSet()).avatarIds, [avatar,another]);
  await invoke("setFolder", {setId, name:"青"});
  const folderId = (await blankSet()).folders[0].id;
  await invoke("moveSetProduct", {setId, id:ids[0], destinationId:folderId});
  assert.deepEqual((await blankSet()).rootIds, []);
  assert.deepEqual((await blankSet()).folders[0].ids, ids);
  await assert.rejects(invoke("setFolder", {setId, folderId, remove:true}));
  const addToRoot = await invoke("add", {setId, folderId:"", ids});
  assert.ok(Number.isSafeInteger(addToRoot.undoRevision));
  await invoke("undoSetChange", {setId, revision:addToRoot.undoRevision});
  assert.deepEqual((await blankSet()).rootIds, []);
  assert.deepEqual((await blankSet()).folders[0].ids,ids);
  await assert.rejects(invoke("undoSetChange", {setId, revision:addToRoot.undoRevision}),/戻せません/);
  await invoke("add", {setId, folderId:"", ids});
  assert.deepEqual((await blankSet()).rootIds, ids);
  const removal = await invoke("remove", {setId, folderId, ids});
  await invoke("undoSetChange", {setId, revision:removal.undoRevision});
  assert.deepEqual((await blankSet()).folders[0].ids, ids);
  await invoke("remove", {setId, folderId, ids});
  assert.deepEqual((await blankSet()).ids, ids);
  await invoke("setFolder", {setId, folderId, remove:true});
  assert.deepEqual((await blankSet()).folders ?? [], []);
  await invoke("delete",{setId:blank.changedId});
  const created=await invoke("create",{name:"お出かけ",ids});
  assert.ok(created.changedId);
  assert.equal((await invoke("load")).sets[0].id,created.changedId);
  assert.equal(created.sets[0].ids[0],ids[0]);
  await invoke("classify",{ids,genre:"髪型"});
  assert.equal((await invoke("load")).items[0].genre,"髪型");
  await invoke("delete",{setId:created.changedId});
  const dir=join(root,"downloads");
  await mkdir(dir);
  const file=join(dir,"Dress.zip");
  await writeFile(file,"abc");
  const preview=await invoke("previewFiles",{path:dir});
  const entry=preview.entries[0];
  assert.equal(entry.status,"matched");
  const {variation,boothId,filename}=entry.choices[0];
  const result=await invoke("registerFiles",{path:dir,selections:[{path:entry.path,size:entry.size,boothId,variation,filename}]});
  assert.equal(result.registered,1,result.errors.join(" "));
  assert.equal((await invoke("files",{id:ids[0]}))[0].path,file);
  assert.equal(await readFile(file,"utf8"),"abc");
  await assert.rejects(invoke("packages",{path:join(root,"not-registered.zip"),id:ids[0]}),/未登録/);
  await assert.rejects(invoke("local",{path:join(root,"not-registered.txt")}),/登録/);
  await invoke("folder",{path:dir});
  const listing = await invoke("directory", {path:""});
  assert.equal(listing.path, dir);
  assert.equal(listing.insideLibrary, true);
  assert.ok(listing.entries.some(e => e.name === "Dress.zip" && e.kind === "file" && e.size === 3));
  for (const op of ["directory", "zipEntries", "revealPath"]) {
    await assert.rejects(invoke(op,{path:"../unknown"}));
    await assert.rejects(invoke(op,{path:"relative.zip"}));
  }
  // A single one-byte member with an implicit parent. Listing never extracts it.
  const archive = join(root, "preview.zip");
  await writeFile(archive, Buffer.from("UEsDBBQAAAAIAGF0m12LntnTAwAAAAEAAAAOAAAAZHJlc3MvQmx1ZS50eHRzBABQSwECFAAUAAAACABhdJtdi57Z0wMAAAABAAAADgAAAAAAAAAAAAAAAAAAAAAAZHJlc3MvQmx1ZS50eHRQSwUGAAAAAAEAAQA8AAAALwAAAAAA", "base64"));
  const zip = await invoke("zipEntries", {path:archive});
  assert.equal(zip.librarySource ?? null,null,"Browsing outside the library must not grant Unity access");
  assert.equal(zip.entries[0].path, "dress/Blue.txt");
  assert.equal(zip.entries[0].size, 1);
  assert.equal(zip.truncated, false);
  await assert.rejects(readFile(join(root, "dress", "Blue.txt")), {code:"ENOENT"});
  // Each test archive contains only Bundle/ReadMe.txt with the single byte "A".
  for (const [extension, bytes] of [
    ["7z", "N3q8ryccAAPRClLuCwAAAAAAAAB6AAAAAAAAAKz5+3QAIMH7////4AAAAAEEBgABCQsABwsBAAEjAwEBBV0AAIAADAEACAoBi57Z0wAABQERJQBCAHUAbgBkAGwAZQAvAFIAZQBhAGQATQBlAC4AdAB4AHQAAAAUCgEAhZpSxImW3QESCgEAhZpSxImW3QETCgEAhZpSxImW3QEVBgEAIIC2gQAA"],
    ["rar", "UmFyIRoHAM+QcwAADQAAAAAAAAAGVHQAgDEAAQAAAAEAAAACi57Z0wAAAAAdMBEAIAAAAEJ1bmRsZS9SZWFkTWUudHh0QcQ9ewBABwA="],
  ]) {
    const path = join(root, "preview." + extension);
    await writeFile(path, Buffer.from(bytes, "base64"));
    const listing = await invoke("zipEntries", {path});
    assert.equal(listing.truncated, false);
    assert.deepEqual(listing.entries.map(e => [e.path,e.size]), [["Bundle/ReadMe.txt",1]]);
    await assert.rejects(readFile(join(root, "Bundle", "ReadMe.txt")), {code:"ENOENT"});
  }
  await assert.rejects(invoke("zipEntries", {path:file}));
  await assert.rejects(invoke("local", {path:archive}), /登録/);
  const remoteSetting = {previous:"",confirmed:true};
  await assert.rejects(invoke("remote",{...remoteSetting,path:join(root,"uno-live","thumbs")}),/アプリ/);
  assert.equal((await invoke("status")).remote,"");
  const remote=join(root,"remote");
  await mkdir(remote);
  await invoke("remote",{...remoteSetting,path:remote});
  const [copy] = await invoke("remoteFiles",{id:ids[0],remote});
  assert.equal(copy.remoteState,"local");
  const transfer={id:ids[0],file:"Dress.zip",variation,remote,folder:dir,path:file,stamp:copy.stamp,confirmed:true};
  await assert.rejects(invoke("push",{...transfer,stamp:"changed"}),/変わり/);
  const pushed=await invoke("push",transfer);
  assert.notEqual(pushed.status,"conflict");
  assert.equal((await invoke("push",transfer)).status,"already");
  await assert.rejects(invoke("moveStaged",{path:file}));
  assert.equal(await readFile(file,"utf8"),"abc");
  await rm(file);
  const missing=(await invoke("files",{id:ids[0]})).find(f=>f.file===filename);
  assert.ok(missing.saved);
  assert.equal(missing.path,"");
  await assert.rejects(invoke("packages",{id:ids[0],path:file}),/未登録/);
  await writeFile(file,"abc");
  const pkg=join(dir,"Fixture.unitypackage");
  await writeFile(pkg,"placeholder");
  scanUpdates.length = 0;
  const scanned=await invoke("scan");
  assert.ok(scanned.indexed>=1);
  assert.ok(scanUpdates.some(p=>p.state==="running" && p.current>0 && p.total===0));
  assert.ok(scanUpdates.some(p=>p.state==="running" && p.current===0 && p.total===scanned.indexed));
  assert.deepEqual(scanUpdates.filter(p=>p.state!=="running"), [
    {job:"scan",state:"done",current:scanned.indexed,total:scanned.indexed}
  ]);
  assert.equal(scanUpdates.at(-1).state,"done");
  const unlinked=(await invoke("unlinked")).files.find(f=>f.filename==="Fixture.unitypackage");
  assert.ok(unlinked);
  const shortcut = async () => (await invoke("directory", {path:dir})).entries.find(e=>e.name===unlinked.filename).unityProduct;
  assert.equal(await shortcut(), undefined);
  await invoke("link",{path:unlinked.path,id:ids[0]});
  assert.equal(await shortcut(), ids[0]);
  const editions=new DatabaseSync(join(root,"uno-live","library.sqlite"));
  try {
    editions.prepare("INSERT INTO product_files(booth_id,variation,filename) VALUES (?,?,?)").run(ids[0],"別の版",unlinked.filename);
    editions.prepare("INSERT INTO extension_current_files(booth_id,variation,filename,downloadable_id,seen_at) VALUES (?,?,?,?,?)")
      .run(ids[0],"別の版",unlinked.filename,"555555","2026-06-02");
  } finally {
    editions.close();
  }
  const variants=(await invoke("files",{id:ids[0]})).filter(f=>f.file===unlinked.filename);
  const local=variants.find(f=>f.localOnly);
  assert.equal(local.path,unlinked.path);
  assert.ok(local.canUnityOpen && local.stamp);
  assert.equal(variants.find(f=>f.variation==="別の版").path,"");
  assert.equal(variants.find(f=>f.variation==="別の版").downloadId,"555555");
  await assert.rejects(invoke("push",{...transfer,file:unlinked.filename,variation:"別の版"}),/特定できません/);
  await assert.rejects(invoke("packages",{path:unlinked.path,id:ids[0],stamp:"changed"}),/変わり/);
  await assert.rejects(invoke("local",{path:unlinked.path,id:ids[0],stamp:"changed",reveal:true}),/変わり/);
  await assert.rejects(invoke("local",{path:unlinked.path,id:"999999",stamp:local.stamp,reveal:true}),/未登録/);
  await assert.rejects(invoke("packages",{path:unlinked.path,id:"999999"}),/未登録/);
  const packages=await invoke("packages",{path:unlinked.path,id:ids[0]});
  assert.equal(packages.stamp,local.stamp);
  assert.equal(packages.packages[0].entry,"");
  assert.ok(Array.isArray(await invoke("instances")));
  const batchId = (await invoke("create", {name:"受け渡しの候補", ids:[ids[0]]})).changedId;
  const editChoice = (files,expectedFiles=[]) => invoke("setProductFiles",
    {setId:batchId,id:ids[0],folderId:"",files,expectedFiles});
  const chosen = (await editChoice([unlinked.filename])).sets.find(s=>s.id===batchId);
  assert.deepEqual(chosen.filesByProduct[ids[0]],[unlinked.filename]);
  assert.ok(!chosen.readOnly);
  await assert.rejects(editChoice([]),/変更/);
  await assert.rejects(editChoice(["other.zip"],[unlinked.filename]),/選び直/);
  const refreshed = (await invoke("add", {setId:batchId,folderId:"",ids:[ids[0]]})).sets.find(s=>s.id===batchId);
  assert.deepEqual(refreshed.filesByProduct,chosen.filesByProduct);
  {
    // The target already contains this product at the root without file choices.
    // Only its folder should change. A rejected copy must not consume the undo slot.
    const destinationId = (await invoke("create",{name:"衣装のコピー先",ids})).changedId;
    const target = state => state.sets.find(s=>s.id===destinationId);
    const before = target(await invoke("setFolder",{setId:destinationId,name:"冬"}));
    const request = {setId:batchId,folderId:"",id:ids[0],expectedFiles:[unlinked.filename],
      destinationId,destinationFolderId:before.folders[0].id};
    await assert.rejects(invoke("copySetProduct",{...request,expectedFiles:[]}),/変更/);
    assert.deepEqual(target(await invoke("load")),before);
    const copied = await invoke("copySetProduct",request);
    assert.equal(copied.changedId,destinationId);
    assert.ok(Number.isSafeInteger(copied.undoRevision));
    assert.deepEqual(target(copied).rootIds,ids);
    assert.equal(target(copied).filesByProduct,undefined);
    assert.deepEqual(target(copied).folders[0].ids,ids);
    assert.deepEqual(target(copied).folders[0].filesByProduct,chosen.filesByProduct);
    await assert.rejects(invoke("copySetProduct",request),/追加/);
    await assert.rejects(invoke("copySetProduct",{...request,destinationFolderId:""}),/追加/);
    assert.deepEqual(target(await invoke("load")),target(copied));
    const revision = copied.undoRevision;
    await assert.rejects(invoke("undoSetChange",{setId:batchId,revision}),/戻せません/);
    const undone = await invoke("undoSetChange",{setId:destinationId,revision});
    const restored = target(undone);
    assert.ok(restored.updated > target(copied).updated);
    assert.deepEqual(restored,{...before,updated:restored.updated});
    assert.deepEqual(undone.sets.find(s=>s.id===batchId),refreshed);
    await assert.rejects(invoke("undoSetChange",{setId:destinationId,revision}),/戻せません/);
    await invoke("delete",{setId:destinationId});
  }
  const undoFile = revision => invoke("undoSetChange", {setId:batchId, revision});
  const removeChosen = () => invoke("remove", {setId:batchId, folderId:"", ids:[ids[0]]});
  const removedChoice = await removeChosen();
  const restoredChoice = (await undoFile(removedChoice.undoRevision)).sets.find(s=>s.id===batchId);
  assert.deepEqual(restoredChoice.filesByProduct,chosen.filesByProduct);
  const staleChoice = await removeChosen();
  const replaceChoice = await invoke("add",{setId:batchId,folderId:"",ids:[ids[0]]});
  await assert.rejects(undoFile(staleChoice.undoRevision), /戻せません/);
  await editChoice([unlinked.filename]);
  await assert.rejects(undoFile(replaceChoice.undoRevision), /戻せません/);
  const plan = await invoke("setImportPlan", {setId:batchId,target:null});
  assert.equal(plan.items.length,1);
  assert.equal(plan.items[0].boothId,ids[0]);
  const planned = plan.items[0].files.find(f=>f.name===unlinked.filename);
  assert.equal(plan.items[0].files.length,1);
  assert.ok(planned?.pathKey);
  assert.equal(planned.entries[0].entry,"");
  assert.equal(planned.entries[0].selected,false);
  const selectedFile={boothId:ids[0],path:planned.path,entries:[""]};
  const checkTarget = {window:"1", pid:4294967295};
  const precheck = {id:ids[0],path:unlinked.path,entries:[""],stamp:local.stamp,target:checkTarget,requestId:"precheck"};
  await assert.rejects(invoke("packageCheck",{...precheck,useAssociation:true}),/登録済み/);
  await assert.rejects(invoke("packageCheck",{...precheck,target:null}),/渡す先/);
  await assert.rejects(invoke("packageCheck",{...precheck,entries:["",""]}),/登録済み/);
  await assert.rejects(invoke("packageCheck",precheck),/渡す先の Unity または設定が変わりました/);
  const setCheck = {setId:batchId,files:[selectedFile],target:checkTarget,requestId:"set-precheck"};
  await assert.rejects(invoke("packageCheck",{...setCheck,files:[{...selectedFile,boothId:"999999"}]}),/セット/);
  await assert.rejects(invoke("packageCheck",{...setCheck,files:[selectedFile,selectedFile]}),/重複/);
  await assert.rejects(invoke("packageCheck",setCheck),/渡す先の Unity または設定が変わりました/);
  await assert.rejects(invoke("inspectSet",{setId:batchId,files:[{...selectedFile,boothId:"999999"}],requestId:"outside"}),/セット/);
  await assert.rejects(invoke("inspectSet",{setId:batchId,files:[selectedFile,selectedFile],requestId:"repeat"}),/重複/);
  await invoke("delete",{setId:batchId});
  await assert.rejects(invoke("inspectSet",{setId:batchId,files:[selectedFile],requestId:"removed"}));
  await assert.rejects(invoke("inspect",{path:unlinked.path,id:ids[0],entries:["",""],stamp:local.stamp,requestId:"twice"}),/重複/);
  for (const useAssociation of [false,true])
    await assert.rejects(invoke("inspect",{path:unlinked.path,id:ids[0],entry:"",stamp:local.stamp,
      projectId:"0123456789abcdef",useAssociation,requestId:"without-window"}),/プロジェクトを開いている Unity/);
  await assert.rejects(invoke("launch",{id:"absent",indices:[0,1],confirmed:false}),/確認/);
  // Never launch an external app here. Verify the host rejects conflicting targets
  // before capture and still requires explicit confirmation for OS associations.
  const conflict={useAssociation:true,target:{window:"123",pid:1}};
  await assert.rejects(invoke("inspect",{path:unlinked.path,id:ids[0],entry:"",stamp:local.stamp,requestId:"mixed",...conflict}),/渡す先の指定/);
  await assert.rejects(invoke("launch",{id:"absent",indices:[0],confirmed:true,...conflict}),/渡す先の指定/);
  await assert.rejects(invoke("launch",{id:"absent",indices:[0],confirmed:false,useAssociation:true}),/確認/);
  await assert.rejects(invoke("importStatus",{id:"absent",nextIndex:1}));
  await assert.rejects(invoke("inspect",{path:unlinked.path,id:ids[0],entry:"",requestId:"bad-target",target:{window:"0",pid:0}}));
  await assert.rejects(invoke("projectAdd",{path:dir}));
  const project=join(root,"Example");
  for(const name of ["Assets","Packages","ProjectSettings"])await mkdir(join(project,name),{recursive:true});
  await writeFile(join(project,"ProjectSettings","ProjectVersion.txt"),"m_EditorVersion: 2022.3.22f1\n");
  await writeFile(join(project,"Packages","manifest.json"),'{"dependencies":{}}');
  const found=(await invoke("projectAdd",{path:project})).projects.find(p=>p.name==="Example");
  assert.equal((await invoke("projectContents",{id:found.id,suggestions:true})).suggestions,null);
  await assert.rejects(invoke("projectNeeds",{id:found.id,boothId:ids[0]}), /調べ直して/);
  await avatarFixture(project, dir);
  await invoke("scan");
  const outfit = (await invoke("unlinked")).files.find(f=>f.filename==="Outfit.unitypackage");
  assert.ok(outfit);
  const scanRow = {filename:outfit.filename, size:outfit.size, isDir:false};
  const standalone = {unlinked:scanRow, path:outfit.path, useAssociation:true};
  // Files tab: a verified source is enough to list Unity choices even before
  // a scan or a product link. It must never enable the association shortcut.
  const fileTabRequest = async (folder, name) => {
    const row = (await invoke("directory",{path:folder})).entries.find(e=>e.name===name);
    assert.ok(row?.librarySource,name);
    assert.equal(row.unityProduct ?? null,null);
    const {librarySource} = row;
    assert.equal(librarySource.root,await realpath(folder));
    assert.equal(librarySource.remote,folder===remote);
    assert.equal(typeof librarySource.stamp,"string");
    assert.ok(librarySource.stamp.length>0);
    return {path:join(folder,name),librarySource,stamp:librarySource.stamp};
  };
  const tabOutfit = await fileTabRequest(dir,outfit.filename);
  const packageList = await invoke("packages",tabOutfit);
  assert.equal(packageList.kind,"package");
  assert.equal(packageList.stamp,tabOutfit.stamp);
  assert.deepEqual(packageList.packages.map(p=>p.entry),[""]);
  const tabReview = {...tabOutfit,entries:[""],direct:false,target:null,requestId:"file-tab-review"};
  const {librarySource} = tabOutfit;
  for (const change of [{id:ids[0]}, {unlinked:scanRow}, {remoteSource:{}}, {checkFolder:true},
    {direct:true}, {useAssociation:true}, {stamp:"old"}, {librarySource:{...librarySource,stamp:"old"}},
    {librarySource:{...librarySource,root:remote}}, {librarySource:{...librarySource,remote:true}}]) {
    await assert.rejects(invoke("packages",{...tabOutfit,...change}),/ファイルタブ/);
    await assert.rejects(invoke("inspect",{...tabReview,...change}),/ファイルタブ/);
  }
  await assert.rejects(invoke("inspect",{...tabReview,projectId:found.id}),/プロジェクト/);
  for (const folder of [dir,remote]) {
    const name = "Loose.obj";
    await writeFile(join(folder,name),"o Hat\nv 0 0 0\n");
    const loose = await fileTabRequest(folder,name);
    const choices = await invoke("packages",loose);
    assert.equal(choices.kind,"loose");
    assert.equal(choices.stamp,loose.stamp);
    assert.deepEqual(choices.packages.map(p=>p.name),[name]);
  }
  // Reuse the single-member fixture with an equal-length member name in
  // the local and central headers. The compressed bytes and CRC stay intact.
  const meshArchive = (await readFile(archive,"latin1")).replaceAll("dress/Blue.txt","dress/Blue.obj");
  await writeFile(join(dir,"Materials.zip"),meshArchive,"latin1");
  const tabZip = await fileTabRequest(dir,"Materials.zip");
  const contents = await invoke("zipEntries",{path:tabZip.path});
  assert.deepEqual(contents.librarySource,tabZip.librarySource);
  const materials = await invoke("packages",tabZip);
  assert.equal(materials.kind,"looseZip");
  assert.deepEqual(materials.packages.map(p=>p.entry),["dress/Blue.obj"]);
  const outsideZip = join(root,"Materials.zip");
  await writeFile(outsideZip,meshArchive,"latin1");
  assert.equal((await invoke("zipEntries",{path:outsideZip})).librarySource ?? null,null);
  await assert.rejects(invoke("packages",{...tabZip,path:outsideZip}));
  await assert.rejects(readFile(join(dir,"dress","Blue.obj")),{code:"ENOENT"});
  await assert.rejects(invoke("local",{path:outfit.path,unlinked:scanRow}), /検査/);
  for (const change of [{id:ids[0]}, {path:join(dir,"Missing.unitypackage")}, {remoteSource:{}},
    {useAssociation:false}, {unlinked:{...scanRow,size:outfit.size+1}}, {unlinked:{...scanRow,isDir:true}}]) {
    await assert.rejects(invoke("packages",{...standalone,...change}), /未照合/);
  }
  const single = await invoke("packages",standalone);
  assert.ok(single.stamp);
  assert.equal(single.kind,"package");
  const inspectSingle = {...standalone,stamp:single.stamp,entries:[""],direct:false,target:null,requestId:"unlinked-review"};
  for (const change of [{stamp:"old"}, {entries:["extra"]}, {direct:true}, {target:{}}, {projectId:found.id}]) {
    await assert.rejects(invoke("inspect",{...inspectSingle,...change}));
  }
  const beforeLink = await invoke("inspect",inspectSingle);
  try {
    assert.match(beforeLink.destinationLabel,/OS の関連付け/);
    assert.equal(beforeLink.destinationProjectId,null);
    assert.equal(beforeLink.dependencies.checked,false);
    assert.equal(beforeLink.packages.length,1);
    assert.ok(beforeLink.operationId);
  } finally {
    await invoke("cancelReview",{requestId:inspectSingle.requestId});
  }
  const outfitPath = join(dir,"Outfit.unitypackage");
  const savedOutfit = await readFile(outfitPath);
  try {
    await writeFile(outfitPath,Buffer.concat([savedOutfit,Buffer.from("changed")]));
    await assert.rejects(invoke("packages",tabOutfit),/ファイルタブ/);
    await assert.rejects(invoke("inspect",tabReview),/ファイルタブ/);
    await assert.rejects(invoke("packages",standalone), /未照合/);
    await assert.rejects(invoke("inspect",inspectSingle), /未照合/);
  } finally {
    await writeFile(outfitPath,savedOutfit);
  }
  const beforeRegistration = await fileTabRequest(dir,outfit.filename);
  await invoke("link",{path:outfit.path,id:ids[0]});
  const nowLinked = (await invoke("directory",{path:dir})).entries.find(e=>e.name===outfit.filename);
  assert.equal(nowLinked.unityProduct,ids[0]);
  assert.equal(nowLinked.librarySource ?? null,null);
  await assert.rejects(invoke("packages",beforeRegistration),/ファイルタブ/);
  await assert.rejects(invoke("packages",standalone), /未照合/);
  await assert.rejects(invoke("inspect",inspectSingle), /未照合/);
  const associationFile=(await invoke("files",{id:ids[0]})).find(f=>f.path===outfit.path);
  assert.ok(associationFile.stamp);
  const associationRequest = {path:outfit.path,id:ids[0],entries:[""],stamp:associationFile.stamp,
    requestId:"association-review",useAssociation:true};
  const reviewed = await invoke("inspect",associationRequest);
  assert.match(reviewed.destinationLabel,/OS の関連付け/);
  assert.equal(reviewed.destinationProjectId,null);
  assert.equal(reviewed.dependencies.checked,false);
  assert.equal(reviewed.packages.length,1);
  assert.ok(reviewed.operationId);
  await invoke("cancelReview",{requestId:associationRequest.requestId});
  await assert.rejects(invoke("projectThumbnail", {id:"missing",path:image}));
  const projectImage = async () => (await invoke("projects")).projects.find(p=>p.id===found.id).thumbnailPath;
  await invoke("projectThumbnail", {id:found.id,path:image});
  assert.equal(dirname(await projectImage()), join(root,"uno-live","project_thumbs"));
  await assert.rejects(invoke("projectThumbnail", {id:found.id,path:invalid}));
  assert.ok(await projectImage());
  await invoke("projectThumbnail", {id:found.id,clear:true});
  assert.equal(await projectImage() ?? null, null);
  await writeFile(join(project,"Assets","Sample.meta"),"fileFormatVersion: 2\nguid: 0123456789abcdef0123456789abcdef\n");
  const changesBeforeScan = indexChanges;
  const scan = await invoke("projectScan",{id:found.id});
  assert.ok(scan.scannedAt);
  assert.equal((await invoke("projectContents",{id:found.id})).scannedAt,scan.scannedAt);
  assert.ok(indexChanges > changesBeforeScan, "照合後に索引の更新だけを通知する");
  assert.equal(found.version,"2022.3.22f1");
  const linked = await invoke("projectAvatar",{id:found.id,avatarId:avatar,linked:true});
  assert.ok(linked.projects.find(p=>p.id===found.id).avatars.some(a=>a.id===avatar));
  assert.equal(linked.projects.find(p=>p.id===found.id).scannedAt,scan.scannedAt);
  const current = await invoke("projectContents",{id:found.id,suggestions:true});
  assert.equal(current.stale,false);
  assert.ok(Array.isArray(current.suggestedIds));
  assert.deepEqual(current.suggestions.map(p=>p.boothId),current.suggestedIds);
  const dependency = await invoke("projectNeeds",{id:found.id,boothId:ids[0]});
  assert.equal(dependency.scannedAt,scan.scannedAt);
  assert.ok(dependency.files.some(f=>f.name==="Outfit.unitypackage" && f.count>=1));
  await assert.rejects(invoke("projectNeeds",{id:found.id,boothId:"99999999"}), /商品/);
  {
    const id = found.id;
    const list = async () => (await invoke("savedAvatars",{id})).avatars;
    const catalog = await list();
    assert.equal(catalog.length, 2);
    const scene = catalog.find(a=>a.kind==="scene");
    assert.equal(scene.name,"Weekend");
    assert.equal(catalog.find(a=>a.kind==="prefab").active,false);
    const choice = {id,key:scene.key};
    await assert.rejects(invoke("savedAvatarInspect",{id,key:"Assets/Weekend.unity"}));
    await assert.rejects(invoke("savedAvatarPortrait",{id,key:"not-a-key",path:image}));
    await assert.rejects(invoke("savedAvatarPortrait",{...choice,path:invalid}));
    await invoke("savedAvatarPortrait",{...choice,path:image});
    const withImage = (await list()).find(a=>a.key===scene.key);
    assert.equal(withImage.portraitManual,true);
    assert.equal(dirname(withImage.portraitPath),join(root,"uno-live","project_thumbs","avatars-"+id,scene.portraitId));
    await invoke("savedAvatarPortrait",{...choice,clear:true});
    assert.equal((await list()).find(a=>a.key===scene.key).portraitPath,null);
    const inspect = await invoke("savedAvatarInspect",choice);
    assert.equal(inspect.id,"");
    assert.deepEqual(inspect.items.map(i=>i.boothId),ids);
    assert.equal(inspect.items[0].selected,true);
    assert.deepEqual(inspect.items[0].files,["Outfit.unitypackage"]);
    assert.equal(inspect.tools[0].relation,"target");
    const prepare = () => invoke("savedAvatarPrepare",choice);
    const save = (draft,fields={}) => invoke("savedAvatarCreate",{selection:{
      id:draft.id,name:"休日",avatarId:avatar,boothIds:ids,toolKinds:["faceEmo"],...fields}});
    const cancelled = await prepare();
    await invoke("savedAvatarDismiss",{id:cancelled.id});
    await assert.rejects(save(cancelled));
    const stale = await prepare();
    const source = join(project,"Assets","Weekend.unity");
    await writeFile(source,savedScene.replace("Weekend","Changed"));
    await assert.rejects(save(stale));
    await assert.rejects(prepare());
    await invoke("savedAvatarDismiss",{id:stale.id});
    await writeFile(source,savedScene);
    const draft = await prepare();
    await assert.rejects(save(draft,{boothIds:["123"]}));
    await assert.rejects(save(draft,{toolKinds:["other"]}));
    const {id:setId} = await save(draft);
    await assert.rejects(save(draft));
    const saved = (await invoke("load")).sets.find(s=>s.id===setId);
    assert.deepEqual(saved.tools,inspect.tools);
    assert.equal(saved.readOnly,undefined);
    assert.deepEqual(saved.ids,ids);
    assert.deepEqual(saved.filesByProduct[ids[0]],["Outfit.unitypackage"]);
    const renamed = await invoke("rename",{setId,name:"春",avatarIds:[avatar]});
    assert.deepEqual(renamed.sets.find(s=>s.id===setId).tools,inspect.tools);
    const plan = await invoke("setImportPlan",{setId,target:null});
    assert.deepEqual(plan.items.map(i=>i.boothId),ids);
    assert.deepEqual(plan.items[0].files.map(f=>f.name),["Outfit.unitypackage"]);
    await invoke("delete",{setId});
    assert.equal(await readFile(source,"utf8"),savedScene);
  }
  await writeFile(join(project,"Assets","Changed.meta"),"fileFormatVersion: 2\nguid: fedcba9876543210fedcba9876543210\n");
  const old = await invoke("projectContents",{id:found.id,suggestions:true});
  assert.ok(old.stale && !old.products.length && old.suggestedIds === null);
  assert.equal(old.suggestions,null);
  await assert.rejects(invoke("projectNeeds",{id:found.id,boothId:ids[0]}), /調べ直して/);
  await invoke("projectScan",{id:found.id,force:false});
  assert.equal((await invoke("projectContents",{id:found.id})).stale,false);
  await writeFile(join(project,"Packages","vpm-manifest.json"),'{"dependencies":{"com.vrchat.worlds":{"version":"3.8.0"}}}');
  assert.equal((await invoke("projects")).projects.find(p=>p.id===found.id).kind,"world");
  await assert.rejects(invoke("savedAvatars",{id:found.id}),/ワールド/);
  await invoke("projectAvatar",{id:found.id,avatarId:avatar,linked:false});
  await assert.rejects(invoke("projectAvatar",{id:found.id,avatarId:avatar,linked:true}),/ワールド/);
  assert.ok((await invoke("projectHide",{id:found.id,hidden:true})).projects.some(p=>p.id===found.id&&p.hidden));
  await assert.rejects(invoke("projectContents",{id:found.id}));
  await assert.rejects(invoke("savedAvatars",{id:found.id}));
  await invoke("projectHide",{id:found.id,hidden:false});
  await invoke("projectRemove",{id:found.id});
  await invoke("exclude",{id:ids[0],excluded:true});
  assert.equal((await invoke("load")).items.length,0);
  await invoke("exclude",{id:ids[0],excluded:false});
  assert.equal((await invoke("load")).items.length,1);
  const pair = ["7331421", "7331422"];
  const [first, second] = pair;
  await invoke("json", {json:JSON.stringify({products:pair.map(boothId => ({
    boothId, title:"検証用ワンピース" + boothId, boothCategoryName:"3D衣装",
    files:[{filename:boothId + ".zip",size:3}]
  }))})});
  const data = new DatabaseSync(join(root,"uno-live","library.sqlite"));
  try {
    {
      const id = "7331439";
      const local = () => invoke("productPreview", {id});
      const fetch = () => invoke("fetchProductPreview", {id});
      const miss = {path:null,pending:false};
      const directory = join(root, "uno-live", "previews");
      const path = join(directory, id + ".png");
      const marker = join(directory, id + ".source");
      const original = "https://booth.pximg.net/aa11/i/" + id + "/sample.png";
      const thumbnail = original.replace("/aa11/", "/c/150x150/aa11/");
      const icon = await readFile(image);
      const others = () => data.prepare("SELECT key,value FROM settings WHERE key<>'show_adult_images' ORDER BY key").all();
      const setting = () => data.prepare("SELECT value FROM settings WHERE key='show_adult_images'").get()?.value;
      const previous = setting();
      const before = others();
      data.prepare(`INSERT INTO products(booth_id,title,thumbnail_url,is_adult,imported_at,updated_at)
        VALUES(?,'Preview',?,0,'t','t')`).run(id, thumbnail);
      try {
        await assert.rejects(invoke("productPreview",{id:"../" + id}));
        await assert.rejects(invoke("productPreview",{id:"7331438"}));
        assert.equal(await local(), null);
        assert.deepEqual(await fetch(), miss, "隔離ホストは取得を開始しない");
        await writeFile(path, icon);
        assert.equal(await local(), null);
        await writeFile(marker, original);
        assert.equal(await local(), path);
        assert.deepEqual(await fetch(), {path,pending:false});
        const changeUrl = data.prepare("UPDATE products SET thumbnail_url=? WHERE booth_id=?");
        for (const url of [thumbnail + "?v=2", "https://example.org/image", "https://a:b@booth.pximg.net/sample.png"]) {
          changeUrl.run(url, id);
          assert.equal(await local(), null);
          assert.deepEqual(await fetch(), miss);
        }
        changeUrl.run(thumbnail, id);
        await writeFile(marker, original + " ".repeat(8200));
        assert.equal(await local(), null);
        await writeFile(marker, original);
        for (const body of ["<html>no</html>", Buffer.concat([icon, Buffer.alloc(4_000_000)])]) {
          await writeFile(path, body);
          assert.equal(await local(), null);
        }
        await unlink(path);
        await link(image, path);
        assert.equal(await local(), null);
        await unlink(path);
        await writeFile(path, icon);
        const sourceLink = join(root, "preview-source-link");
        await link(marker, sourceLink);
        assert.equal(await local(), null);
        await unlink(sourceLink);
        const moved = join(root, "preview-alias");
        await rename(directory, moved);
        try {
          await symlink(moved, directory, process.platform==="win32" ? "junction" : "dir");
          assert.equal(await local(), null);
          assert.deepEqual(await fetch(), miss);
        } finally {
          await unlink(directory);
          await rename(moved, directory);
        }
        assert.equal(await local(), path);
        data.exec("DELETE FROM settings WHERE key='show_adult_images'");
        const age = data.prepare("UPDATE products SET is_adult=? WHERE booth_id=?");
        age.run(1, id);
        assert.equal(await local(), null, "表示設定がない場合は隠す");
        data.exec("INSERT INTO settings(key,value) VALUES('show_adult_images','true')");
        assert.equal(await local(), null, "値が 1 のときだけ表示する");
        assert.deepEqual(await fetch(), miss);
        for (const fields of [{enabled:true}, {enabled:true,confirmed:false}, {enabled:1,confirmed:true},
          {enabled:true,confirmed:true,showPrices:true}]) {
          await assert.rejects(invoke("adultImages",fields));
        }
        assert.equal(setting(),"true");
        assert.equal(await invoke("adultImages", {enabled:true,confirmed:true}), true);
        assert.equal(setting(),"1");
        assert.equal(await local(), path);
        for (const unknown of [null, 2]) {
          age.run(unknown, id);
          await assert.rejects(local());
          await assert.rejects(fetch());
        }
        age.run(1, id);
        assert.equal(await invoke("adultImages", {enabled:false}), false);
        assert.equal(setting(),"0");
        assert.equal(await local(), null);
        assert.deepEqual(others(), before);
        age.run(0, id);
        assert.equal(await local(), path);
        data.prepare("INSERT INTO product_exclusions(booth_id,excluded_at) VALUES(?,'preview')").run(id);
        await assert.rejects(local());
        await assert.rejects(fetch());
      } finally {
        data.prepare("DELETE FROM product_exclusions WHERE booth_id=?").run(id);
        data.prepare("DELETE FROM products WHERE booth_id=?").run(id);
        data.exec("DELETE FROM settings WHERE key='show_adult_images'");
        if (previous !== undefined) data.prepare("INSERT INTO settings(key,value) VALUES('show_adult_images',?)").run(previous);
      }
    }
    {
      const folders = id => invoke("productFolders", {id});
      assert.deepEqual(await folders(first), []);
      await assert.rejects(folders("unknown"), /見つかりません/);
      const filesBefore = await invoke("files", {id:first});
      const base = join(await realpath(root), "folder-links");
      const selected = join(base, "Dress.unitypackage");
      const child = join(selected, "Textures");
      const other = join(base, "Another");
      const shortcut = join(base, "Alias");
      const plainFile = join(base, "normal.zip");
      await mkdir(child, {recursive:true});
      await mkdir(other);
      await writeFile(plainFile, "zip");
      await symlink(selected, shortcut, process.platform==="win32" ? "junction" : "dir");
      const insert = data.prepare(`INSERT INTO local_files
        (path,filename,is_dir,linked_product_id,candidate_product_id,scanned_at)
        VALUES (?,?,?,?,?,'folder-fixture')`);
      try {
        insert.run(selected, "A 登録名", 1, first, null);
        insert.run(child, "B 登録名", 1, first, null);
        insert.run(other, "別の商品", 1, second, first);
        insert.run(base, "未確定の候補", 1, null, first);
        insert.run(plainFile, "ファイルに置き換わった", 1, first, null);
        insert.run(join(base,"missing"), "削除済み", 1, first, null);
        insert.run(".", "相対パス", 1, first, null);
        insert.run(selected+"/../Another", "上位を経由", 1, first, null);
        insert.run(shortcut, "リンク", 1, first, null);
        insert.run(shortcut+"/", "末尾が区切りのリンク", 1, first, null);
        insert.run(join(shortcut,"Textures"), "親がリンク", 1, first, null);
        const rows = await folders(first);
        assert.deepEqual(rows, [{file:"A 登録名",path:selected},{file:"B 登録名",path:child}]);
        assert.deepEqual(await folders(second), [{file:"別の商品",path:other}]);
        assert.ok((await invoke("directory", {path:rows[0].path})).entries.some(row=>row.name==="Textures"));
        assert.deepEqual(await invoke("files", {id:first}), filesBefore);
        await assert.rejects(invoke("packages", {id:first,path:selected}), /未登録/);
        data.prepare("UPDATE local_files SET is_dir=0 WHERE path=?").run(child);
        assert.deepEqual(await folders(first), [rows[0]]);
        data.prepare("INSERT INTO product_exclusions (booth_id,excluded_at) VALUES (?,'folder-fixture')").run(first);
        await assert.rejects(folders(first), /除外/);
      } finally {
        data.exec("DELETE FROM local_files WHERE scanned_at='folder-fixture'; DELETE FROM product_exclusions WHERE excluded_at='folder-fixture'");
      }
      assert.deepEqual(await folders(first), []);
    }
    {
      const version = data.prepare("SELECT classifier_version FROM products WHERE booth_id=?").get(second).classifier_version;
      data.prepare("UPDATE products SET classifier_version=0,links_locked=1 WHERE booth_id=?").run(first);
      data.prepare("UPDATE products SET classifier_version=0,category_locked=1,genre_locked=1 WHERE booth_id=?").run(second);
      assert.equal((await invoke("status")).staleCount,1);
      await assert.rejects(invoke("reclassify",{target:"stale",full:true}));
      await assert.rejects(invoke("reclassify",{target:"typo"}));
      const report = await invoke("reclassify",{target:"stale"});
      assert.equal(report.processed,1);
      assert.equal((await invoke("status")).staleCount,0);
      assert.equal(data.prepare("SELECT links_locked FROM products WHERE booth_id=?").get(first).links_locked,1);
      assert.equal(data.prepare("SELECT classifier_version FROM products WHERE booth_id=?").get(second).classifier_version,0);
      assert.equal((await invoke("reclassify",{target:"stale"})).processed,0);
      data.prepare("UPDATE products SET links_locked=0 WHERE booth_id=?").run(first);
      data.prepare("UPDATE products SET classifier_version=?,category_locked=0,genre_locked=0 WHERE booth_id=?").run(version,second);
    }
    {
      const rootSet = (await invoke("create", {name:"共通", ids:[first]})).changedId;
      const read = async id => (await invoke("load")).sets.find(s => s.id === id);
      const parent = {setId:rootSet};
      await invoke("setCover", {id:rootSet,path:image});
      const cover = (await read(rootSet)).coverPath;
      assert.equal(dirname(cover), join(root,"uno-live","hero_images","sets"));
      await assert.rejects(invoke("setCover", {id:rootSet,path:invalid}));
      await assert.rejects(invoke("setCover", {id:rootSet,path:image,clear:true}));
      const copy = (await invoke("duplicate", parent)).changedId;
      await invoke("setCover", {id:rootSet,clear:true});
      assert.equal((await read(rootSet)).hasCover, undefined);
      assert.equal((await read(copy)).coverPath, cover);
      data.prepare("UPDATE settings SET value=json_set(value,'$.coverPath',?) WHERE key=?")
        .run(image, "asset-set.v1:" + copy);
      assert.equal((await read(copy)).coverPath, undefined);
      assert.equal((await read(copy)).hasCover, true);
      await invoke("delete", {setId:copy});

      const files = [first + ".zip"];
      await invoke("setProductFiles", {...parent,id:first,folderId:"",files,expectedFiles:[]});
      await invoke("setFolder", {...parent,name:"対象外"});
      const nested = (await read(rootSet)).folders[0].id;
      await invoke("add", {...parent,folderId:nested,ids});
      const setId = (await invoke("create", {name:"外出", ids})).changedId;
      const fork = {setId,parentId:rootSet};
      await assert.rejects(invoke("setFork", {setId,parentId:setId}));
      await invoke("setFork", {...fork,type:"delete"});
      await assert.rejects(invoke("setFork", fork));
      const folder = async () => (await read(setId)).folders[0];
      assert.deepEqual((await folder()).ids, [first]);
      assert.deepEqual((await folder()).filesByProduct[first], files);
      assert.equal((await folder()).parentId, rootSet);
      const section = {setId,folderId:(await folder()).id};
      const compare = () => invoke("setDiff", section);
      assert.deepEqual((await compare()).changes, []);
      await invoke("add", {...parent,folderId:"",ids:[second]});
      const before = await compare();
      assert.equal((await folder()).pending, 1);
      assert.equal(before.changes[0].pullRisk, false);
      assert.equal(before.changes[0].pushRisk, true);
      await invoke("setProductFiles", {...section,id:first,files:[],expectedFiles:files});
      const pull = {...section,direction:"pull",boothIds:[second]};
      await assert.rejects(invoke("setSync", {...pull,revision:before.revision}));
      const changed = await compare();
      assert.equal(changed.changes.length, 2);
      assert.equal(changed.changes.find(c=>c.boothId===first).pullRisk, true);
      await assert.rejects(invoke("setSync", {...pull,boothIds:[second,first],revision:changed.revision}), /個別/);
      assert.deepEqual((await folder()).ids, [first]);
      await invoke("setSync", {...pull,revision:changed.revision});
      assert.deepEqual((await folder()).ids, pair);
      assert.equal((await folder()).pending, undefined);
      assert.equal((await compare()).changes.length, 1);
      await invoke("setSync", {...section,boothIds:[first],direction:"push",revision:(await compare()).revision});
      assert.equal((await read(rootSet)).filesByProduct, undefined);
      await invoke("remove", {...section,ids:[first]});
      const deletion = {...section,boothIds:[first],direction:"push",revision:(await compare()).revision};
      await assert.rejects(invoke("setSync", deletion), /個別/);
      await invoke("setSync", {...deletion,confirmRisks:[first]});
      assert.deepEqual((await read(rootSet)).rootIds, [second]);
      await invoke("setDetach", section);
      assert.equal((await folder()).parentId, undefined);
      assert.deepEqual((await folder()).ids, [second]);
      await assert.rejects(compare());
      await invoke("setFork", fork);
      await invoke("delete", parent);
      const orphan = (await read(setId)).folders[1];
      assert.equal(orphan.parentDeleted, true);
      assert.deepEqual(orphan.ids, [second]);
      await invoke("delete", {setId});
    }
    const locks = id => data.prepare("SELECT category_locked, genre_locked, links_locked FROM products WHERE booth_id=?").get(id);
    const update = fields => invoke("productUpdate", {update:{boothId:first,...fields}});
    const product = async id => (await invoke("load")).items.find(item => item.id===id);
    const coverage = async () => (await product(first)).coverage;
    assert.deepEqual((await invoke("product", {id:first})).linkedAvatarIds, []);
    await update({avatarIds:[]});
    assert.equal(locks(first).links_locked, 0);

    await invoke("classify", {ids:[first],genre:"髪型"});
    const before = pair.map(locks);
    assert.deepEqual(before.map(row=>row.genre_locked), [1,0]);
    for (const ids of [pair,[second,first]]) {
      await assert.rejects(invoke("classify", {ids}), /手動/);
      assert.deepEqual(pair.map(locks), before);
    }
    const moves = () => data.prepare("SELECT count(*) AS n FROM classification_moves").get().n;
    const count = moves();
    data.exec("CREATE TRIGGER reject_second BEFORE UPDATE ON products WHEN OLD.booth_id='7331422' BEGIN SELECT RAISE(ABORT,'fixture'); END");
    await assert.rejects(invoke("classify", {ids:pair,genre:"衣装"}));
    await assert.rejects(invoke("classify", {ids:pair,targetKind:"world",genre:"Skybox"}));
    data.exec("DROP TRIGGER reject_second");
    assert.equal(moves(), count);
    assert.equal((await product(first)).genre, "髪型");
    assert.deepEqual(pair.map(locks), before);
    await invoke("classify", {ids:pair,genre:"衣装"});
    await invoke("classify", {ids:pair});
    assert.deepEqual(pair.map(id=>locks(id).genre_locked), [0,0]);
    data.prepare("UPDATE products SET is_free=1 WHERE booth_id=?").run(second);
    assert.equal((await product(second)).genre, "無料");
    await invoke("classify", {ids:pair,genre:"衣装"});
    assert.equal((await product(second)).genre, "衣装");

    {
      const world = {targetKind:"world",genre:"Skybox"};
      const move = {ids:[first],...world,canUndo:true};
      const stable = moves();
      for (const fields of [
        {targetKind:"world"}, {targetKind:"asset",genre:null}, {targetKind:"world",genre:"髪型"},
        {targetKind:"asset",genre:"Skybox"}, {targetKind:null,genre:"衣装"}, {targetKind:1,genre:"衣装"},
        {targetKind:"avatar",genre:"衣装"}, {genre:"Skybox"}, {genre:"髪型",canUndo:true},
        {...world,canUndo:"true"}, {...world,ids:pair,canUndo:true}, {...world,ids:[first,first]}
      ]) await assert.rejects(invoke("classify", {ids:[first],...fields}));
      assert.equal(moves(), stable);
      const moved = await invoke("classify", move);
      assert.deepEqual(Object.keys(moved), ["revision"]);
      assert.equal(typeof moved.revision, "string");
      const loaded = await invoke("load");
      assert.equal(loaded.items.some(row => row.id===first), false);
      assert.equal(loaded.worlds.find(row => row.id===first).genre, "Skybox");
      for (const ids of [pair,[second,first]]) {
        await assert.rejects(invoke("classify", {ids,...world}), /別々/);
      }
      const undo = (result, fields={}) => invoke("classifyUndo", {id:first,...result,...fields});
      await assert.rejects(undo(moved, {id:second}));
      await assert.rejects(undo(moved, {revision:"stale"}));
      await undo(moved, {snapshot:{boothId:second,category:"avatar"}});
      await assert.rejects(undo(moved));
      assert.equal((await product(first)).genre, "衣装");
      assert.equal(moves(), stable+2);
      assert.deepEqual(await invoke("classify", {ids:[first],targetKind:"asset",genre:"衣装",canUndo:true}), {revision:null});
      const unpinned = await invoke("classify", {ids:[first],canUndo:true});
      assert.equal(locks(first).genre_locked, 0);
      await undo(unpinned);
      assert.equal(locks(first).genre_locked, 1);

      const changed = await invoke("classify", move);
      data.prepare("UPDATE products SET is_free=0 WHERE booth_id=?").run(second);
      await assert.rejects(undo(changed), /変更/);
      data.prepare("UPDATE products SET is_free=1 WHERE booth_id=?").run(second);
      assert.equal(await invoke("classify", {ids:[second],...world}), null);
      assert.equal(await invoke("classify", {ids:pair,targetKind:"asset",genre:"衣装"}), null);
      for (const id of pair) assert.equal((await product(id)).genre, "衣装");
    }

    const baseBody = await invoke("bodySave", {body:{displayName:"検証用の共通素体",note:""}});
    const makeAvatar = (id, displayName) => invoke("avatarSave", {avatar:{id,displayName,baseBody,aliases:[],notes:""}});
    const a = await makeAvatar("sample-a", "テスト同名");
    const b = await makeAvatar("sample-b", "テスト同名");
    const c = await makeAvatar("sample-c", "同じ素体");
    {
      // Same timestamps and DB version. An editor revision must still belong
      // to exactly one product and cannot stand in for an undo revision.
      const id = "7331428", peer = "7331429";
      const insert = data.prepare(`INSERT INTO products
        (booth_id,title,category,genre,is_generic,imported_at,updated_at)
        VALUES (?,'編集対象','outfit','outfit',1,'t','t')`);
      insert.run(id);
      insert.run(peer);
      const read = (idToRead=id) => invoke("product", {id:idToRead});
      const edit = (revision, fields) => invoke("productUpdate", {
        editClassification:true, revision, update:{boothId:id,...fields}
      });
      const original = await read();
      assert.ok(original.revision && typeof original.revision==="string");
      const worldGenres = original.categories.find(row=>row.key==="world").genres.map(g=>g.key);
      assert.ok(worldGenres.includes("skybox") && !worldGenres.includes("hair"));
      const other = await read(peer);
      assert.notEqual(original.revision, other.revision);
      await assert.rejects(edit(other.revision, {category:"hair"}), /開き直し/);
      await assert.rejects(edit(undefined, {category:"hair"}));
      await assert.rejects(edit(original.revision, {category:"world",genre:"hair"}), /ジャンル/);
      await assert.rejects(edit(original.revision, {genre:"skybox"}), /ジャンル/);
      for (const field of [{category:"hair"},{genre:"hair"},{resetGenre:true}]) {
        await assert.rejects(invoke("productUpdate", {update:{boothId:id,...field}}), /分類を編集/);
      }
      await edit(original.revision, {category:"outfit",avatarIds:[],isGeneric:true});
      assert.deepEqual(await read(), original);
      assert.deepEqual(Object.values(locks(id)), [0,0,0]);

      const moved = await invoke("classify", {ids:[id],genre:"髪型",targetKind:"asset",canUndo:true});
      const editor = await read();
      assert.notEqual(editor.revision, moved.revision);
      await assert.rejects(edit(moved.revision, {isGeneric:false}), /開き直し/);
      await assert.rejects(invoke("classifyUndo", {id,revision:editor.revision}));
      await invoke("classifyUndo", {id,revision:moved.revision});

      const fields = {category:"hair", genre:"hair", isGeneric:false, avatarIds:[a,b],
        purchasedEditions:{mode:"specific",avatarIds:[a]}};
      // Fail on the final write, after both the classification and the links changed.
      data.exec(`CREATE TRIGGER reject_editor_editions BEFORE INSERT ON purchased_editions
        WHEN NEW.product_id='7331428' AND (SELECT category FROM products WHERE booth_id=NEW.product_id)='hair'
          AND (SELECT count(*) FROM product_avatars WHERE product_id=NEW.product_id)=2
        BEGIN SELECT RAISE(ABORT,'fixture'); END`);
      try {
        await assert.rejects(edit((await read()).revision, fields), /fixture/);
      } finally {
        data.exec("DROP TRIGGER reject_editor_editions");
      }
      const rolledBack = await read();
      assert.deepEqual(rolledBack, {...original,revision:rolledBack.revision});
      assert.deepEqual(Object.values(locks(id)), [0,0,0]);
      await edit(rolledBack.revision, fields);
      const saved = await read();
      assert.notEqual(saved.revision, rolledBack.revision);
      assert.deepEqual([saved.category,saved.genre,saved.genreLocked,saved.isGeneric], ["hair","hair",true,false]);
      assert.deepEqual(saved.linkedAvatarIds.sort(), [a,b]);
      assert.deepEqual(saved.purchasedEditions, fields.purchasedEditions);
      assert.deepEqual(Object.values(locks(id)), [1,1,1]);
      await assert.rejects(edit(rolledBack.revision, {resetGenre:true}), /開き直し/);
      await edit(saved.revision, {category:"hair",genre:"hair",avatarIds:[b,a],isGeneric:false});
      assert.equal((await read()).revision, saved.revision);
      await edit(saved.revision, {category:"world"});
      const automatic = await read();
      assert.equal(automatic.genreLocked, false);
      assert.ok(worldGenres.includes(automatic.genre));
      assert.deepEqual(automatic.linkedAvatarIds.sort(), [a,b]);
      assert.deepEqual(automatic.purchasedEditions, fields.purchasedEditions);
      data.prepare("DELETE FROM purchased_editions WHERE product_id=?").run(id);
      data.prepare("DELETE FROM product_avatars WHERE product_id=?").run(id);
      data.prepare("DELETE FROM classification_moves WHERE booth_id=?").run(id);
      data.prepare("DELETE FROM products WHERE booth_id IN (?,?)").run(id,peer);
    }
    await update({avatarIds:[a,b],purchasedEditions:{mode:"specific",avatarIds:[a]}});
    assert.equal(locks(first).links_locked, 1);
    const direct = await coverage();
    assert.deepEqual(direct.linked.sort(), [a,b]);
    assert.deepEqual(direct.eligible.sort(), [a,c]);
    assert.deepEqual(direct.inherited, [c]);
    {
      // The body editor saves a single membership immediately, never the name or memo draft.
      const other = await invoke("bodySave",{body:{displayName:"移動先の素体",note:"作者の案内を確認"}});
      const member = (from,to,confirmed=false) => invoke("bodySave",{membership:{avatarId:c,from,to,confirmed}});
      const avatar = catalog => catalog.avatars.find(row=>row.id===c);
      await assert.rejects(invoke("bodySave",{membership:{avatarId:c,from:baseBody}}));
      await assert.rejects(invoke("bodySave",{body:{id:other,displayName:"未保存",note:""},membership:{avatarId:c,from:baseBody,to:""}}));
      await assert.rejects(member(baseBody,other),/確認/);
      await assert.rejects(member(baseBody,"missing-body",true),/見つかりません/);
      await assert.rejects(member("",other),/変更/);
      data.exec("CREATE TRIGGER reject_membership BEFORE UPDATE ON products BEGIN SELECT RAISE(ABORT,'fixture'); END");
      await assert.rejects(member(baseBody,""));
      data.exec("DROP TRIGGER reject_membership");
      assert.equal(avatar(await invoke("knowledge")).baseBody,baseBody);
      assert.equal(avatar(await member(baseBody,"")).baseBody,null);
      assert.deepEqual((await coverage()).eligible,[a]);
      const moved = await member("",other);
      assert.equal(avatar(moved).baseBody,other);
      assert.equal(moved.baseBodies.find(row=>row.id===other).note,"作者の案内を確認");
      await assert.rejects(member("",baseBody),/変更/);
      await invoke("avatarSave",{avatar:{id:c,displayName:"同じ素体",baseBody:other,aliases:["新しい別名"],notes:"残すメモ"}});
      const restored = avatar(await member(other,baseBody,true));
      assert.equal(restored.baseBody,baseBody);
      assert.deepEqual(restored.aliases,["新しい別名"]);
      assert.equal(restored.notes,"残すメモ");
      assert.deepEqual((await coverage()).inherited,[c]);
      assert.equal(locks(first).links_locked,1);
      await invoke("bodyDelete",{id:other});
    }
    data.prepare("UPDATE products SET links_locked=0 WHERE booth_id=?").run(first);
    for (const avatarIds of [[a,b],[b,a]]) {
      await update({avatarIds});
      assert.equal(locks(first).links_locked, 0);
    }
    await invoke("classify", {ids:[first],genre:"髪型"});
    assert.deepEqual((await coverage()).eligible, [a]);
    await update({purchasedEditions:{mode:"all"}});
    assert.deepEqual((await coverage()).eligible.sort(), [a,b]);
    await update({purchasedEditions:{mode:"unknown"}});
    assert.deepEqual((await coverage()).eligible, []);
    assert.deepEqual((await coverage()).unset.sort(), [a,b]);

    // Undo uses only the host's snapshot. Replaying it, changing the target,
    // or submitting the current revision for an older edit must not work.
    const pin = async () => invoke("owned", {id:first,name:"見本丸"});
    const fields = r => ({id:first, avatarId:r.avatarId, revision:r.revision});
    const manual = avatarId => invoke("ownedManual", {id:avatarId});
    const previousLocks = locks(first);
    const body = await pin();
    assert.equal(body.kind, "registered");
    await assert.rejects(invoke("classify", {ids:[second,first],targetKind:"world",genre:"Skybox"}));
    assert.equal("snapshot" in body, false);
    assert.equal(await product(first), undefined);
    assert.equal((await manual(body.avatarId))[0].canUndo, true);
    await assert.rejects(invoke("avatarReview", {id:body.avatarId}), /本体登録/);
    await assert.rejects(invoke("avatarReview", {id:body.avatarId,intoId:a}), /本体登録/);
    await assert.rejects(invoke("ownedUndo", {...fields(body),avatarId:a}));
    await assert.rejects(invoke("ownedRelease", {...fields(body),id:second}));
    await invoke("ownedUndo", {...fields(body),snapshot:{boothId:second,genre:"other"}});
    assert.deepEqual(locks(first), previousLocks);
    assert.deepEqual((await coverage()).unset.sort(), [a,b]);
    assert.equal((await product(first)).genre, "髪型");
    assert.equal((await invoke("load")).avatars.some(row=>row.id===body.avatarId), false);
    await assert.rejects(invoke("ownedUndo", fields(body)));

    const changed = await pin();
    data.prepare("UPDATE products SET title=title||' 再取得' WHERE booth_id=?").run(first);
    await assert.rejects(invoke("ownedUndo", fields(changed)));
    await assert.rejects(invoke("ownedRelease", fields(changed)));
    const [again] = await manual(changed.avatarId);
    assert.equal(again.canUndo, false);
    await assert.rejects(invoke("ownedUndo", {...fields(changed),revision:again.revision}));
    data.prepare("UPDATE products SET category_locked=0 WHERE booth_id=?").run(first);
    assert.deepEqual(await manual(changed.avatarId), []);
    await assert.rejects(invoke("ownedRelease", {...fields(changed),revision:again.revision}));
    data.prepare("UPDATE products SET category_locked=1 WHERE booth_id=?").run(first);
    const [reloaded] = await manual(changed.avatarId);
    await invoke("ownedRelease", {...fields(changed),revision:reloaded.revision});
    assert.deepEqual(await manual(changed.avatarId), []);
    assert.equal(locks(first).category_locked, 0);
    assert.equal(locks(first).genre_locked, 0);
    assert.equal(locks(first).links_locked, 0);
    assert.equal((await product(first)).genre, "髪型");
    await invoke("classify", {ids:[first],genre:"髪型"});
    await update({avatarIds:[a,b]});
    await update({avatarIds:[],isGeneric:true});
    assert.equal(locks(first).links_locked, 1);
    assert.equal((await coverage()).generic, true);
    await invoke("exclude", {id:first,excluded:true});
    assert.equal(await product(first), undefined);
    await assert.rejects(invoke("classify", {ids:[second,first],targetKind:"world",genre:"Skybox"}));
    await invoke("exclude", {id:first,excluded:false});

    const setId = (await invoke("create", {name:"構造の保護",ids:[first]})).changedId;
    await invoke("add", {setId,ids:[second]});
    await invoke("pin", {setId});
    const currentSet = async () => (await invoke("load")).sets.find(set => set.id===setId);
    assert.equal((await currentSet()).pinned, true);
    await invoke("pin", {setId});
    assert.equal((await currentSet()).pinned, false);
    const key = "asset-set.v1:" + setId;
    const stored = () => data.prepare("SELECT value FROM settings WHERE key=?").get(key).value;
    const document = JSON.parse(stored());
    const parentId = (await invoke("create", {name:"派生元",ids:[first]})).changedId;
    document.folders = ["A","B"].map(id=>({id,name:id,parentId,base:[],entries:[{boothId:first,files:[id+".zip"]}]}));
    {
      // Keep the same timestamp while changing one field of a reviewed folder.
      // The root and both folders deliberately share a product.
      const [target, other] = document.folders;
      const sibling = {...other,parentId:null,parentDeleted:false};
      const write = (changes = {}) => {
        const value = JSON.stringify({...document,folders:[{...target,...changes},sibling]});
        data.prepare("UPDATE settings SET value=? WHERE key=?").run(value,key);
        return value;
      };
      const parent = () => data.prepare("SELECT value FROM settings WHERE key=?").get("asset-set.v1:" + parentId).value;
      const parentBefore = parent();
      const original = write();
      const [reviewed, retained] = (await currentSet()).folders;
      assert.match(reviewed.removalRevision, /^[a-f0-9]{64}$/);
      assert.equal(reviewed.base, undefined);
      assert.equal(reviewed.pending, 1);
      const remove = {setId,folderId:target.id,remove:true};
      const request = {...remove,confirmed:true,expectedRevision:reviewed.removalRevision};
      await assert.rejects(invoke("setFolder", {...remove,confirmed:true}), /確認/);
      await assert.rejects(invoke("setFolder", {...request,confirmed:false}), /確認/);
      await assert.rejects(invoke("setFolder", {...request,folderId:sibling.id}), /変わりました/);
      assert.equal(stored(), original);
      for (const change of [
        {name:"改名"}, {parentId:null}, {base:target.entries}, {entries:[]},
        {entries:[{boothId:second,files:["A.zip"]}]},
        {entries:[{boothId:first,files:["別指定.zip"]}]},
      ]) {
        const before = write(change);
        await assert.rejects(invoke("setFolder", request), /変わりました/);
        assert.equal(stored(), before);
      }
      write();
      const saved = (await invoke("setFolder", request)).sets.find(s => s.id === setId);
      assert.deepEqual(saved.folders, [retained]);
      assert.deepEqual(saved.rootIds, [first,second]);
      const after = JSON.parse(stored());
      assert.deepEqual(after.entries, document.entries);
      assert.deepEqual(after.folders, [sibling]);
      assert.equal(parent(), parentBefore);
      await assert.rejects(invoke("setFolder", request), /見つかりません/);
    }
    const intact = JSON.stringify(document);
    data.prepare("UPDATE settings SET value=? WHERE key=?").run(intact,key);
    assert.equal((await currentSet()).readOnly, true);
    assert.equal((await invoke("load")).sets.find(set => set.id===parentId).readOnly, true);
    await assert.rejects(invoke("setFolder", {setId,folderId:"A",remove:true,confirmed:true,
      expectedRevision:(await currentSet()).folders[0].removalRevision}), /閲覧のみ/);
    assert.equal(stored(), intact);
    await assert.rejects(invoke("delete", {setId:parentId}), /閲覧のみ/);
    await assert.rejects(invoke("setProductFiles",
      {setId,folderId:"A",id:first,files:[],expectedFiles:["A.zip"]}), /閲覧のみ/);
    {
      const editable = (await invoke("create",{name:"保護の検証",ids:[second]})).changedId;
      const before = (await invoke("load")).sets;
      const root = {folderId:"",destinationFolderId:"",expectedFiles:[]};
      await assert.rejects(invoke("copySetProduct",
        {...root,setId:parentId,id:first,destinationId:editable}),/閲覧のみ/);
      await assert.rejects(invoke("copySetProduct",
        {...root,setId:editable,id:second,destinationId:parentId}),/閲覧のみ/);
      assert.deepEqual((await invoke("load")).sets,before);
      assert.equal(stored(),intact);
      await invoke("delete",{setId:editable});
    }
    for (const op of ["remove","add","delete","duplicate","rename","pin","setFolder","moveSetProduct"]) {
      await assert.rejects(invoke(op, {setId,id:first,ids:[first],name:"保護"}), /閲覧のみ/);
      assert.equal(stored(), intact);
    }

    // Avatar removal and merging use reviewed IDs, including when labels coincide.
    // A failed update of the links must not partially retarget sets or drop pins.
    {
      const builtin = (await invoke("load")).avatars.find(row => row.isBuiltin);
      assert.ok(builtin);
      assert.equal((await invoke("load")).avatars.find(row => row.id === a).isBuiltin, false);
      await assert.rejects(invoke("avatarReview", {id:builtin.id}), /初期データ/);
      await assert.rejects(invoke("avatarReview", {id:builtin.id,intoId:a}), /初期データ/);
      await assert.rejects(invoke("avatarReview", {id:a,intoId:a}), /同じアバター/);
      const src = await invoke("avatarSave",{avatar:{displayName:"統合元の見本",aliases:["テスト別名"],notes:"削除されるメモ"}});
      const target = await invoke("avatarSave",{avatar:{displayName:"統合先の見本",aliases:[],notes:"残すメモ"}});
      const fields = {id:src,intoId:target};
      await invoke("avatarHero",{id:src,path:image});
      const sourceImage = await invoke("avatarHeroImage",{id:src});
      await update({avatarIds:[src,target],isGeneric:false,purchasedEditions:{mode:"specific",avatarIds:[src,target]}});
      const folder = join(root,"LinkedAvatar");
      for(const name of ["Assets","Packages","ProjectSettings"]) await mkdir(join(folder,name),{recursive:true});
      await writeFile(join(folder,"ProjectSettings","ProjectVersion.txt"),"m_EditorVersion: 2022.3.22f1\n");
      await writeFile(join(folder,"Packages","manifest.json"),'{"dependencies":{}}');
      const projectId = (await invoke("projectAdd",{path:folder})).projects.find(p=>p.name==="LinkedAvatar").id;
      await invoke("projectAvatar",{id:projectId,avatarId:src,linked:true});
      const change = await invoke("createEmpty",{name:"統合の確認",avatarIds:[src,c,target]});
      const targets = async () => (await invoke("load")).sets.find(row=>row.id===change.changedId).avatarIds;
      await assert.rejects(invoke("avatarReview", {id:src}), /購入した対応版/);
      const preview = await invoke("avatarReview",fields);
      assert.equal(preview.hasImage && preview.hasNotes,true);
      assert.equal(preview.pinned,1);
      assert.equal(preview.editions,1);
      assert.equal(preview.projects,1);
      assert.equal(preview.sets,1);
      await assert.rejects(invoke("avatarMerge",{...fields,review:preview}));
      await assert.rejects(invoke("avatarDelete",{...fields,review:preview,confirmed:true}));
      await assert.rejects(invoke("avatarMerge",{...fields,intoId:c,review:preview,confirmed:true}));
      data.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('sidebar_avatars',?)").run(JSON.stringify([src,c,target]));
      const pins = () => JSON.parse(data.prepare("SELECT value FROM settings WHERE key='sidebar_avatars'").get().value);
      await assert.rejects(invoke("avatarMerge",{...fields,review:preview,confirmed:true}),/変更/);
      data.exec("CREATE TRIGGER reject_avatar_delete BEFORE DELETE ON avatars BEGIN SELECT RAISE(ABORT,'fixture'); END");
      await assert.rejects(invoke("avatarMerge",{...fields,review:await invoke("avatarReview",fields),confirmed:true}));
      data.exec("DROP TRIGGER reject_avatar_delete");
      assert.deepEqual(await targets(),[src,c,target]);
      assert.equal(await invoke("avatarHeroImage",{id:src}),sourceImage);
      assert.ok((await invoke("product",{id:first})).purchasedEditions.avatarIds.includes(src));
      const commit = {...fields,review:await invoke("avatarReview",fields),confirmed:true};
      await invoke("avatarMerge",commit);
      await assert.rejects(invoke("avatarMerge",commit));
      assert.deepEqual(await targets(),[target,c]);
      const catalog = await invoke("knowledge");
      assert.equal(catalog.avatars.some(row=>row.id===src),false);
      const saved = catalog.avatars.find(row=>row.id===target);
      assert.equal(saved.notes,"残すメモ");
      assert.ok(saved.aliases.includes("統合元の見本") && saved.aliases.includes("テスト別名"));
      assert.deepEqual((await invoke("product",{id:first})).purchasedEditions.avatarIds,[target]);
      assert.deepEqual((await invoke("product",{id:first})).linkedAvatarIds,[target]);
      assert.equal(locks(first).links_locked,1);
      assert.deepEqual(pins(),[target,c]);
      assert.deepEqual((await invoke("load")).projects.find(p=>p.id===projectId).avatarIds,[target]);
      await assert.rejects(readFile(sourceImage),{code:"ENOENT"});
      const del = {id:c,review:await invoke("avatarReview",{id:c})};
      await assert.rejects(invoke("avatarDelete",del));
      await invoke("avatarDelete",{...del,confirmed:true});
      assert.deepEqual(await targets(),[target]);
      assert.deepEqual(pins(),[target]);
      assert.equal((await invoke("knowledge")).avatars.some(row=>row.id===c),false);
      await assert.rejects(invoke("restoreSeed"));
      await invoke("bodyDelete",{id:"mamefriends"});
      assert.ok(await invoke("restoreSeed",{confirmed:true}) > 0);
      assert.equal(await invoke("restoreSeed",{confirmed:true}),0);
      assert.deepEqual((await invoke("product",{id:first})).linkedAvatarIds,[target]);
    }

    const queued = {id:second, name:"分類待ち丸", pending:true};
    await assert.rejects(invoke("owned", queued), /分類済み/);
    data.prepare("UPDATE products SET category_locked=0, genre_locked=0, user_confirmed=0 WHERE booth_id=?").run(second);
    data.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES(?,'1')").run("extension_import_pending:"+second);
    const waiting = async () => (await invoke("classificationQueue")).some(p=>p.boothId===second);
    assert.equal(await waiting(), true);
    data.exec("CREATE TRIGGER reject_finish BEFORE DELETE ON settings WHEN OLD.key='extension_import_pending:7331422' BEGIN SELECT RAISE(ABORT,'fixture'); END");
    await assert.rejects(invoke("owned", queued));
    assert.equal(await waiting(), true);
    assert.ok(await product(second));
    data.exec("DROP TRIGGER reject_finish");
    const confirmed = await invoke("owned", queued);
    assert.equal(confirmed.kind, "registered");
    assert.equal(await waiting(), false);
    await invoke("ownedUndo", {id:second,avatarId:confirmed.avatarId,revision:confirmed.revision});
    assert.equal(await waiting(), true);
    assert.ok(await product(second));
  } finally {
    data.close();
  }
  console.log("Uno host: catalog, purchases, classification, manual body registration and undo, avatars, sets, files, projects and exclusions OK");
} finally {
  child.stdin.end();
  const [code]=await exit;
  clearTimeout(timer);
  await rm(root,{recursive:true,force:true});
  assert.equal(code,0);
}
