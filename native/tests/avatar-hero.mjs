// node native/tests/avatar-hero.mjs <Debug Uno host> [--worlds [--many-worlds]] [--many-assets] [--search] [--explorer] [--projects [--many-projects]] [--file-actions] [--unity-sources] [--materials] [--fixture LibManor-Uno-<32 hex MVID>]
// node native/tests/avatar-hero.mjs <Debug Uno host> --explorer --many-projects --materials --fixture LibManor-Uno-<32 hex MVID> --copy-source
// node native/tests/avatar-hero.mjs <Debug Uno host> --explorer --many-projects --detected-project [--fixture LibManor-Uno-<32 hex MVID>]
// node native/tests/avatar-hero.mjs <Debug Uno host> --inspect-archive
// node native/tests/avatar-hero.mjs <Debug Uno host> --auto-index [--fixture LibManor-Uno-<32 hex MVID>]
// With --fixture leave the project unscanned for the first UI launch.
// node native/tests/avatar-hero.mjs <Debug Uno host> --explorer --remote-archive [--fixture LibManor-Uno-<32 hex MVID>]
// Add --download-history to --explorer --fixture to exercise a saved edition and a missing one offline.
// Add --download-recovery with --download-history --file-actions to test returning to an older failed row.
// Add --unlinked-files --many-assets with --explorer --fixture to page through product choices on two rows.
// Add --avatar-items to --explorer --many-assets to exercise four full batches on ゆきあかり.
// Add --set-picker to --explorer --search for pinned, partial and empty destinations.
// Add --empty-world to --worlds to exercise the empty file card for こぼれ星の時計.
// Add --world-editions to --worlds to make both Observatory archives available to the Unity picker.
// Add --standalone-package to --explorer for a local, code-free inspection sample.
// Add --edition-picker to --explorer --file-actions to select a package inside the saved twin edition.
// Add --sole-edition to leave only the gold twin saved on the unfiltered product row.
// Add --shared-local to --explorer --file-actions --edition-picker --fixture to share Twin after verification.
// Omit --sole-edition to also offer Aqua and Rose in the same Unity source picker.
// With --unity-sources --fixture it also seeds one completed download for the night edition of Orbit_Twin.zip.
// Add --project-editions with --edition-picker --unity-sources --many-projects to compare Studio13 and Studio18.
// Add --missing-project with --many-projects --fixture to test a vanished Studio21 beside valid projects.
// Add --history-overview with --many-projects --fixture on a history-enabled Debug host for manual recording on Studio22.
// Add --history-diff to record two more generations for inline comparisons.
// Add --history-pending to seed a completed copy and an interrupted restore.
// Add --history-orphan to --history-overview for a verified Studio25 store with no registration in the main fixture.
// Add --same-name-projects with --many-projects --unity-sources for two closed Orbit destinations and a hidden link.
// Add --set-editions with --set-picker --edition-picker --unity-sources to compare root and folder selections.
// Use --alternate-projects with --projects if the original test editor is open.
// The closed-project assertions still apply to both alternate directories.
// Add --purchases to check two years of synthetic orders, labels, paging and gifts offline.
// --purchase-edits also checks writes and adds a classification target and a folder-only avatar.
// Add --avatar-files to --explorer for a saved package, four pending files and a previous edition.
// Add --source-actions with --explorer --file-actions --unity-sources --projects --purchases for five indexed Azure packages and edition-specific order lines.
// Add --purchase-files with --source-actions --edition-picker --fixture for two local ZIPs in the same purchased variation.
// Add --stale-source to that fixture to leave one old entry in its private index only.
// --small-window tests compact navigation and toolbars. Maximize to compare with the wide layout.
// Only the host's isolated, offline trial is used. No Unity, user photos,
// browser pairing or BOOTH requests. Never launch Unity or hand off a file.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { seedUnclassified } from "./seed-unclassified.mjs";
import { parseArgs } from "node:util";
import { crc32, deflateSync, gunzipSync, gzipSync } from "node:zlib";
import { unityPackage } from "./saved-avatars.mjs";
import { archive } from "./stored-archive.mjs";

const {values,positionals} = parseArgs({allowPositionals:true,options:{
  fixture:{type:"string"}, worlds:{type:"boolean"}, "many-worlds":{type:"boolean"}, search:{type:"boolean"},
  explorer:{type:"boolean"}, projects:{type:"boolean"}, "file-actions":{type:"boolean"}, "many-assets":{type:"boolean"},
  "unlinked-files":{type:"boolean"}, "asset-updates":{type:"boolean"},
  "unity-sources":{type:"boolean"}, "many-projects":{type:"boolean"}, "inspect-archive":{type:"boolean"},
  materials:{type:"boolean"}, "copy-source":{type:"boolean"}, "compare-source":{type:"boolean"}, "detected-project":{type:"boolean"},
  "remote-archive":{type:"boolean"}, "avatar-files":{type:"boolean"}, "download-history":{type:"boolean"}, "small-window":{type:"boolean"},
  purchases:{type:"boolean"}, "purchase-edits":{type:"boolean"}, "interrupted-download":{type:"boolean"}, "avatar-items":{type:"boolean"},
  "set-picker":{type:"boolean"}, "standalone-package":{type:"boolean"}, "edition-picker":{type:"boolean"},
  "project-editions":{type:"boolean"}, "set-editions":{type:"boolean"}, "empty-world":{type:"boolean"}, "alternate-projects":{type:"boolean"},
  "sole-edition":{type:"boolean"}, "shared-local":{type:"boolean"}, "many-materials":{type:"boolean"}, "download-recovery":{type:"boolean"},
  "missing-project":{type:"boolean"}, "same-name-projects":{type:"boolean"}, "history-overview":{type:"boolean"},
  "history-orphan":{type:"boolean"}, "history-diff":{type:"boolean"}, "auto-index":{type:"boolean"},
  "history-pending":{type:"boolean"},
  "classification-batch":{type:"boolean"}, "source-actions":{type:"boolean"}, "stale-source":{type:"boolean"},
  "purchase-files":{type:"boolean"}, "initial-layout":{type:"boolean"}, "world-editions":{type:"boolean"}
}});
if (values["empty-world"]) assert.ok(values.worlds || values["many-worlds"], "--empty-world requires --worlds");
if (values["world-editions"]) assert.ok(values.worlds || values["many-worlds"], "--world-editions requires --worlds");
const archiveOnly = values["inspect-archive"];
if (archiveOnly) assert.equal(Object.keys(values).length,1,"Run --inspect-archive alone in a new disposable trial");
const autoIndex = values["auto-index"];
if (autoIndex) assert.ok(Object.keys(values).every(k=>k==="auto-index" || k==="fixture"),
  "Run --auto-index alone or with an unused --fixture");
const copySource = values["copy-source"];
const historyOverview = values["history-overview"];
if (historyOverview) assert.ok(values.fixture && values["many-projects"] && !copySource,
  "--history-overview requires --many-projects and a new isolated --fixture");
const historyOrphan = values["history-orphan"];
const historyDiff = values["history-diff"];
const historyPending = values["history-pending"];
if (historyPending) assert.ok(historyDiff,"--history-pending requires --history-diff");
if (historyDiff) assert.ok(historyOverview,"--history-diff requires --history-overview");
if (historyOrphan) assert.ok(historyOverview,"--history-orphan requires --history-overview");
if (values["compare-source"]) assert.ok(values.fixture && values.purchases && !copySource,
  "--compare-source requires a fresh --fixture and --purchases");
if (values["classification-batch"]) assert.ok(values.fixture && values.explorer && !copySource,
  "--classification-batch requires --explorer and a new trial fixture");
const sameNameProjects = values["same-name-projects"];
if (sameNameProjects) assert.ok(values["many-projects"], "--same-name-projects requires --many-projects");
if (values["missing-project"]) assert.ok(values["many-projects"] && values.explorer && values.fixture &&
  !copySource && !values["detected-project"], "--missing-project requires --explorer --many-projects and a new trial fixture");
const editionPicker = values["edition-picker"];
const soleEdition = values["sole-edition"];
if (soleEdition) assert.ok(editionPicker, "--sole-edition requires --edition-picker");
if (editionPicker) assert.ok(values.explorer && values["file-actions"] && !copySource,
  "--edition-picker requires --explorer --file-actions and a new trial");
const sharedLocal = values["shared-local"];
if (sharedLocal) assert.ok(editionPicker && values.fixture && !values["set-editions"],
  "--shared-local requires --explorer --file-actions --edition-picker --fixture without --set-editions");
const projectEditions = values["project-editions"];
if (projectEditions) assert.ok(editionPicker && values["unity-sources"] && values["many-projects"],
  "--project-editions requires --edition-picker --unity-sources --many-projects");
const standalone = values["standalone-package"];
if (standalone) assert.ok(values.explorer && !copySource, "--standalone-package requires --explorer and a new trial");
const setPicker = values["set-picker"];
const setEditions = values["set-editions"];
if (setEditions) assert.ok(setPicker && editionPicker && !soleEdition && values["unity-sources"],
  "--set-editions requires --set-picker --edition-picker --unity-sources and both dress archives");
if (setPicker) assert.ok(values.explorer && values.search && !copySource,
  "--set-picker requires --explorer --search and a new trial");
const avatarItems = values["avatar-items"];
if (avatarItems) assert.ok(values.explorer && values["many-assets"], "--avatar-items requires --explorer --many-assets");
if (values.purchases) assert.ok(!copySource,"--purchases uses the isolated live trial, not a copy source");
if (values["avatar-files"]) assert.ok(values.explorer && !copySource,"--avatar-files requires --explorer and a new trial");
if (values["purchase-edits"]) assert.ok(values.purchases && values.explorer,"--purchase-edits requires --purchases --explorer");
if (values["asset-updates"]) assert.ok(values.fixture && values.explorer && !copySource,
  "--asset-updates needs an isolated --explorer fixture");
if (values["interrupted-download"]) assert.ok(values["download-history"], "--interrupted-download requires --download-history");
if (values["download-recovery"]) assert.ok(values["download-history"] && values["file-actions"] && !values["interrupted-download"],
  "--download-recovery requires --download-history --file-actions without --interrupted-download");
if (values["download-history"]) assert.ok(values.explorer && values.fixture && !copySource,
  "--download-history requires --explorer and a new isolated --fixture");
const remoteArchive = values["remote-archive"];
if (remoteArchive) assert.ok(values.explorer && !copySource, "--remote-archive requires --explorer and a new trial");
if (copySource) assert.ok(values.fixture,"--copy-source requires --fixture with an unused Debug MVID");
if (values["small-window"]) assert.ok(values.explorer && values.fixture && !copySource,
  "--small-window requires --explorer and a new isolated --fixture");
const detectedProject = values["detected-project"];
const withProjects = values.projects || values["many-projects"] || detectedProject;
const sourceActions = values["source-actions"];
const purchaseFiles = values["purchase-files"];
if (purchaseFiles) assert.ok(sourceActions && editionPicker && values.fixture && !soleEdition && !sharedLocal,
  "--purchase-files requires --source-actions --edition-picker --fixture without --sole-edition or --shared-local");
if (sourceActions) assert.ok(values.explorer && values["file-actions"] && values["unity-sources"] && withProjects && values.purchases,
  "--source-actions requires --explorer --file-actions --unity-sources --projects (or --many-projects) --purchases");
if (values["alternate-projects"]) assert.ok(withProjects, "--alternate-projects requires project fixtures");
assert.equal(positionals.length,1,"Specify the Debug host");
const host = resolve(positionals[0]);
const version = JSON.parse(await readFile(new URL("../../package.json",import.meta.url),"utf8")).version;
// The host takes a profile lease before hello. The archive-only path uses
// inspectionTrial's own Debug markers and restricted operation list.
if (!archiveOnly) {
  assert.ok((await lstat(host)).isFile());
  const binary = await readFile(host);
  for (const marker of ["LIBMANOR_UNO_TEST_NAME","LibManor-Uno-","VRCLIBMAN_DEV_DATA_DIR","avatarHeroImage"])
    assert.ok(binary.includes(marker),"Use the isolated Debug host");
  if (historyOverview) assert.ok(binary.includes("historyWork"),"Use a history-enabled Debug host");
  if (historyOrphan) assert.ok(binary.includes("historyRecovery"),"Use a Debug host with recovery support");
}
const keep = values.fixture!==undefined;
if (values["initial-layout"]) assert.ok(values.explorer && !copySource && !values["small-window"],
  "--initial-layout requires --explorer without --copy-source or --small-window");
if (values["unlinked-files"]) assert.ok(keep && values.explorer && !copySource && !autoIndex && !archiveOnly,
  "--unlinked-files requires --explorer and a fresh trial --fixture");
const profile = detectedProject && /^[a-f0-9]{32}$/i.test(values.fixture ?? "")
  ? "LibManor-Uno-"+values.fixture.toLowerCase()
  : values.fixture ?? "LibManor-Uno-"+randomUUID().replaceAll("-","");
if (isAbsolute(profile)) assert.equal(relative(tmpdir(),dirname(profile)),"");
else assert.equal(profile,basename(profile));
const name = basename(profile);
assert.match(name,/^LibManor-Uno-[a-fA-F0-9]{32}$/);
const root = join(tmpdir(),name);
const privateProfile = join(root,"profile");
const localData = join(privateProfile,"Local");
const vccData = process.platform==="darwin" ? join(privateProfile,"Library","Application Support") : localData;
const vccSettings = join(vccData,"VRChatCreatorCompanion","settings.json");
const trial = join(root,"trial","uno-live");
const thumbs = join(trial,"thumbs");
const heroes = join(trial,"hero_images");
const operations = autoIndex ? ["load","json","previewFiles","registerFiles","files","projectAdd",
  "projects","projectContents","inspectionSummaries","status"] :
  ["load","json","owned","avatar","productUpdate","avatarHero","avatarHeroImage",
  "previewFiles","registerFiles","files","productFolders","packages","productPreview","adultImages"];
if (values.search || copySource) operations.push("createEmpty","add","setFolder");
if (values.search) operations.push("searchProducts");
if (values.search && values["unity-sources"]) operations.push("setImportPlan");
if (values.purchases) operations.push("orders","summary");
if (values["purchase-edits"]) operations.push("labelCreate","labelRename","labelDelete","itemLabels","prices","gift");
if (values["asset-updates"]) operations.push("updateTargets","updateStatus","updateHistory");
if (copySource || setPicker) operations.push("pin");
if (setPicker) operations.push("setProductFiles");
if (values.materials && !keep) operations.push("scan");
if (remoteArchive) operations.push("remote","remoteFiles","remoteHints","zipEntries","directory");
if (withProjects) operations.push("projects","projectAdd","projectAvatar","projectScan","projectContents","projectNeeds","instances");
if (values["many-projects"]) operations.push("projectThumbnail","projectHide");
if (historyOverview) operations.push("historyWork");
if (historyDiff) operations.push("projectHistory");
if (historyOrphan) operations.push("historyRecovery");
if (sameNameProjects) operations.push("hiddenProjectContents");

async function session(ready,run,dataRoot=root) {
  const profile = join(dataRoot,"profile");
  const localData = join(profile,"Local");
  assert.equal(relative(tmpdir(),dirname(dataRoot)),"");
  assert.match(basename(dataRoot),/^LibManor-Uno-[a-fA-F0-9]{32}$/);
  const child = spawn(host,["--uno-trial"],{
    env:{...process.env,LIBMANOR_UNO_TEST_NAME:basename(dataRoot),VRCLIBMAN_DEV_DATA_DIR:dataRoot,
      APPDATA:join(profile,"Roaming"),LOCALAPPDATA:localData,
      ...(historyOverview ? {VRCLIBMAN_LOCAL_HISTORY_ROOT:join(dataRoot,"outside")} : {}),
      // Keep discovery of VCC, Unity Hub and editor installations private too.
      ...(withProjects || autoIndex ? {ProgramFiles:join(profile,"Programs"),HOME:profile,USERPROFILE:profile,
        XDG_CONFIG_HOME:join(profile,"Config"),XDG_DATA_HOME:localData} : {})},
    windowsHide:true,stdio:["pipe","pipe","ignore"]
  });
  const exit = once(child,"exit");
  const timer = setTimeout(()=>child.kill(),values["many-projects"] ? 180000 : 90000);
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const events = [];
  async function packet(op) {
    for (;;) {
      const {value,done} = await lines.next();
      assert.ok(!done,op+" ended without a response");
      if (!value.startsWith("{")) continue;
      const reply = JSON.parse(value);
      if ("result" in reply || "error" in reply) return reply;
      if (autoIndex) events.push(reply);
      return null;
    }
  }
  async function waitForEvents(complete) {
    // Wait on stdout alone. A command could wake the worker and hide a broken idle start.
    let timeout;
    const deadline = new Promise((_,reject)=>{
      timeout = setTimeout(()=>{
        const seen = events.map(e=>e.progress ? e.progress.job+"/"+e.progress.state : Object.keys(e).join(","));
        reject(Error("Missing background events. Received "+seen.join(", ")));
      },45000);
    });
    try {
      while (!complete(events)) assert.equal(await Promise.race([packet("auto-index"),deadline]),null);
    } finally { clearTimeout(timeout); }
  }
  let seq = 0;
  async function call(op,fields={}) {
    assert.ok((operations.includes(op) || ["hello","trialStart","shutdown"].includes(op)) && !("op" in fields));
    child.stdin.write(JSON.stringify({seq:++seq,request:{op,...fields}})+"\n");
    for (;;) {
      const reply = await packet(op);
      if (!reply) continue;
      assert.equal(reply.seq,seq,op);
      if (reply.error) throw Error(op+" failed: "+reply.error);
      return reply.result;
    }
  }
  try {
    const hello = await call("hello",{protocol:1,version,trial:true});
    assert.ok(hello.isolated===true && hello.trial===true && hello.version===version);
    assert.equal(hello.ready,ready);
    if (historyOrphan) assert.equal(hello.recoveryOnly,false);
    if (historyOverview) assert.match(hello.historyBuild,/^LibManor\.Uno\.History:/,"Use a history-enabled Debug host");
    if (values["empty-world"]) assert.ok(!hello.capabilities.includes("fileCheck"), "offline card must not require a listener");
    for (const op of operations) assert.ok(hello.capabilities.includes(op),op);
    if (!ready) assert.equal((await call("trialStart",{mode:"empty"})).ready,true);
    const cancel = historyId=>child.stdin.write(JSON.stringify({op:"cancel",historyId})+"\n");
    await run(call,events,waitForEvents,cancel);
    assert.equal((await call("shutdown")).stopped,true);
  } finally {
    child.stdin.end();
    const [code] = await exit;
    clearTimeout(timer);
    assert.equal(code,0);
  }
}

// Unfiltered, 8-bit truecolour PNGs, generated in memory. Each has a sky,
// an off-centre sun with fine rings, three layers of ridges and a lake.
// Distances for the disc and crop marks are in pixels to expose stretching.
function chunk(type,data) {
  const bytes = Buffer.alloc(12+data.length);
  bytes.writeUInt32BE(data.length);
  bytes.write(type,4);
  data.copy(bytes,8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4,-4)),bytes.length-4);
  return bytes;
}
function mix(a,b,t) {
  const channel = n => Math.round(((a>>>n)&255)*(1-t)+((b>>>n)&255)*t);
  return (channel(16)<<16)|(channel(8)<<8)|channel(0);
}
function landscape(width,height,palette,number="") {
  const [sky,haze,sun,hill,shore,water,ink] = palette;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height,4);
  header.set([8,2],8);
  const stride = width*3+1;
  const rows = Buffer.alloc(stride*height);
  const unit = Math.min(width,height);
  const cx = width*(width>height ? .68 : .54);
  const cy = height*.39;
  const radius = unit*.136;
  const white = 0xfff8df;
  const columns = Array.from({length:width},(_,x)=>{
    const u = x/width;
    const ridge = (center,slope)=>Math.abs(u-center)*slope;
    return {
      back:height*(.343+Math.min(ridge(.12,.62),.08+ridge(.4,.85),.03+ridge(.93,.75))),
      middle:height*(.442+Math.min(ridge(.24,.68),.04+ridge(.84,.72))),
      front:height*(.508+Math.min(ridge(.08,.44),ridge(.97,.53))),
      dx:x-cx
    };
  });
  for (let y=0;y<height;y++) {
    const v = y/height;
    const horizon = .605;
    const base = v<horizon ? mix(sky,haze,v/horizon) : mix(water,ink,(v-horizon)/(1-horizon));
    const reflected = (Math.floor(v*110)%3-1)*unit*.023;
    for (let x=0;x<width;x++) {
      const {back,middle,front,dx} = columns[x];
      let color = base;
      if (v<horizon) {
        const d = Math.sqrt(dx*dx+(y-cy)*(y-cy))/radius;
        if (d<1) color = sun;
        else if (Math.abs(d-1.12)<.018 || Math.abs(d-1.26)<.009) color = white;
        if (y>back) color = hill;
        if (y>middle) color = shore;
        if (y>front) color = ink;
      } else if ((v*110)%1<.39 && Math.abs(dx+reflected)<radius*(.99-(v-horizon)*1.8)) {
        color = sun;
      }
      // Six rows of high-contrast stars show where the wide hero crops
      // vertically and how detail fades towards its lower edge.
      const sx = Math.abs((x/width*8+.5)%1-.5)*width/8;
      const sy = Math.abs((v*6)%1-.5)*height/6;
      const star = Math.max(sx,sy)+2.6*Math.min(sx,sy);
      if (star<unit*.017) color = ink;
      if (star<unit*.012) color = white;
      // A thin inset frame and asymmetric alignment ticks at the midline
      // make the left and right limits of a portrait crop visible.
      const edge = Math.min(x,width-1-x,y,height-1-y);
      if (Math.abs(edge-unit*.036)<unit*.0015) color = white;
      const tick = Math.abs(y-height*.5);
      if (tick<unit*.008 && x<width*.095) color = white;
      if (Math.abs(tick-unit*.014)<unit*.005 && x>width*.905) color = white;
      rows.writeUIntBE(color,y*stride+1+x*3,3);
    }
  }
  if (number) {
    // A centered three-digit label survives both square and landscape crops.
    // Each octal digit is one row of a three-pixel-wide numeral.
    const glyphs = ["75557","26227","71747","71717","55711","74717","74757","71111","75757","75717"];
    const cell = Math.floor(unit/16);
    const left = Math.floor((width-cell*11)/2), top = Math.floor((height-cell*5)/2);
    for (let y=-cell;y<6*cell;y++) for (let x=-cell;x<12*cell;x++) {
      const col = Math.floor(x/cell), row = Math.floor(y/cell);
      const glyph = glyphs[number[Math.floor(col/4)]];
      const mark = glyph && (Number(glyph[row]) & (4 >> (col%4)));
      rows.writeUIntBE(mark ? white : ink,(top+y)*stride+1+(left+x)*3,3);
    }
  }
  return Buffer.concat([Buffer.from("89504e470d0a1a0a","hex"),chunk("IHDR",header),
    chunk("IDAT",deflateSync(rows)),chunk("IEND",Buffer.alloc(0))]);
}

const dawn = [0x19355d,0xf6af91,0xffe89d,0x8686b2,0x45487b,0xcc7d93,0x202341];
const pine = [0x00585d,0x98e4c7,0xffe8a1,0x4ea89c,0x157a77,0x35b4b1,0x053b50];
const amber = [0x8d3c41,0xffd992,0xfff8dc,0xe48656,0xb65235,0xf9b056,0x65263d];
const lake = [0x34316b,0xc2dafa,0xffeded,0x6686d1,0x374589,0x6eb9ef,0x1c1d53];
const avatars = [
  {name:"あさなぎ",boothId:"999220001",hero:[2400,1200,dawn],thumb:[1600,1000,lake]},
  {name:"こもれび",boothId:"999220002",hero:[900,1200,pine],thumb:[640,640,amber]},
  {name:"ゆきあかり",boothId:"999220003"}
];
const outfits = ["波間のケープ","星明かりのワンピース","木漏れ日ジャケット","夕映えのコート"].map((title,i)=>
  ({title,boothId:String(999220011+i)}));
// Keep the long list independent of saved files, projects and (by default) avatar links.
// Title order gives Look001–Look120. Each season spans 30 consecutive rows.
function lookbook() {
  const seasons = [["春の仕立室",dawn],["夏の仕立室",pine],["秋の仕立室",amber],["冬の仕立室",lake]];
  const motifs = ["春霞","桜雨","若草","青葉","海風","夕凪","木の実","金木犀","紅葉","初雪","氷花","冬星"];
  const styles = ["ワンピース","ブラウス","カーディガン","スカート","パーカー",
    "ジャケット","セーター","セットアップ","コート","ドレス"];
  return Array.from({length:120},(_,i)=>{
    const number = String(i+1).padStart(3,"0");
    const [shop,palette] = seasons[Math.floor(i/30)];
    const title = "Look"+number+" "+motifs[Math.floor(i/10)]+"の"+styles[i%10];
    const product = {boothId:String(999330001+i),title,shop,boothCategoryName:"3D衣装",isAdult:false,isFree:false,
      files:[{filename:"Atelier_"+number+".zip",variation:"通常版",sizeBytes:(i+1)*1_048_576}]};
    return {number,palette,product};
  });
}
const looks = values["many-assets"] ? lookbook() : [];
const previews = join(trial,"previews");
// Use only the generated landscapes above. Distinct palettes make a stale
// preview and an unintended fallback visible even in a small panel.
async function seedPreviews() {
  assert.ok((await lstat(previews)).isDirectory());
  const data = new DatabaseSync(join(trial,"library.sqlite"));
  try {
    for (const [i,{boothId:id}] of outfits.entries()) {
      const url = "https://booth.pximg.net/fixture/" + id + ".png";
      const image = i === 0 ? [1400,1400,lake] : [1100,1500,dawn];
      data.prepare("UPDATE products SET thumbnail_url=?, is_adult=?, is_free=?, unpublished=? WHERE booth_id=?")
        .run(url,Number(i===3),Number(i===0),Number(i===2),id);
      if (i !== 1) await imageFile(join(thumbs,id+".png"),[150,150,i===2?pine:amber]);
      await imageFile(join(previews,id+".png"),image);
      // The third product's previously saved image is from a different URL.
      await writeFile(join(previews,id+".source"), i===2 ? url+".old" : url, {flag:"wx"});
    }
    if (dressEditions.length) {
      const id = dress.boothId;
      const url = "https://booth.pximg.net/fixture/"+id+".png";
      const twilight = [0x4c247c,0xe6a5fa,0xffefb0,0x9964a8,0x462851,0xac75ce,0x2e144a];
      data.prepare("UPDATE products SET thumbnail_url=? WHERE booth_id=?").run(url,id);
      await imageFile(join(thumbs,id+".png"),[150,150,twilight]);
      await imageFile(join(previews,id+".png"),[1400,1400,twilight]);
      await writeFile(join(previews,id+".source"),url,{flag:"wx"});
    }
    if (orbitEditions.length)
      await imageFile(join(thumbs,orbit.boothId+".png"),[150,150,lake]);
    if (looks.length) {
      // A future change to title classification must not move part of the list.
      const ids = looks.map(look=>look.product.boothId);
      const sql = "UPDATE products SET category='outfit',genre='outfit',is_free=0,is_adult=0 WHERE booth_id IN ("+
        ids.map(()=>"?").join(",")+")";
      assert.equal(data.prepare(sql).run(...ids).changes,ids.length);
      for (const {number,palette,product} of looks)
        await imageFile(join(thumbs,product.boothId+".png"),[180,150,palette,number]);
    }
  } finally { data.close(); }
}

const wardrobe = join(root,"Wardrobe");
const palettes = ["Blue","Coral"].map((color,i)=>({
  entry:"Cape/Cape_"+color+".unitypackage",guid:"2".repeat(31)+(i+1),
  asset:"Assets/Cape/"+color+"/Palette.txt",text:color+"\n"
}));
const colors = palettes.map(({entry,guid,asset,text})=>[entry,unityPackage(guid,asset,text)]);
const zip = archive(colors);
const cape = {filename:"Cape_Colors.zip",variation:"ブルー・コーラル",sizeBytes:zip.length,downloadableId:"650221"};
const remoteZip = remoteArchive ? archive(colors.map(([entry,data])=>[entry.replace("Cape/","Lite/"),data])) : null;
const capeLite = {filename:"Cape_Lite.zip",variation:"軽量版",sizeBytes:remoteZip?.length ?? 256*1024,downloadableId:"650222"};
const capeFiles = values.explorer ? [cape,capeLite] : [cape];
const swatches = archiveOnly || values.materials ? [
  ["Textures/Dawn.png",landscape(96,64,dawn)],["Textures/Lake.png",landscape(64,96,lake)]
] : [];
// Two result sections: the second batch of nested hits must stay above
// the direct hit when the user expands the list, leaves it, and returns.
if (values["many-materials"]) {
  assert.ok(values.materials && !archiveOnly, "--many-materials requires --materials outside --inspect-archive");
  for (let i=1;i<=45;i++)
    swatches.push(["Textures/Sample/Sample_"+String(i).padStart(2,"0")+".png",swatches[i%2][1]]);
  swatches.push(["Z_Sample.png",swatches[0][1]]);
}
const textures = swatches.length ? archive(swatches) : null;
const fabric = {boothId:"999380001",title:"星明かりの布見本",shop:"星図仕立室",
  boothCategoryName:"3D衣装",isAdult:false,isFree:false};
const fabricFile = {filename:"Starlight_Textures.zip",variation:"朝焼け・湖水",
  sizeBytes:textures?.length,downloadableId:"650380"};
// Reuse the existing one-asset tar writer. Keep only one pair of terminal
// zero blocks. These comment-only files exercise the editor and reference groups.
function inspectionSample() {
  const paths = Array.from({length:7},(_,i)=>"Editor/Sample0"+(i+1)+".cs");
  paths.push("Runtime/Note.cs");
  const parts = paths.map((path,i)=>{
    const member = unityPackage("d".repeat(31)+i,"Assets/StarChart/"+path,"// Inspection sample only.\n");
    return gunzipSync(member).subarray(0,-1024);
  });
  return gzipSync(Buffer.concat([...parts,Buffer.alloc(1024)]));
}
const chart = {boothId:"999390001",title:"星図のブローチ",shop:"星図仕立室",
  boothCategoryName:"3D衣装",isAdult:false,isFree:false};
const chartPackage = standalone ? inspectionSample() : null;
const chartFile = {filename:"StarChart.unitypackage",variation:"星座版",
  sizeBytes:chartPackage?.length,downloadableId:"650390"};
// This product belongs only to the third avatar, so the two indexed projects
// still have exactly the same installed items and suggestions as before.
const dress = {boothId:"999320001",title:"月雫のドレス",shop:"月影仕立店",boothCategoryName:"3D衣装",
  descriptionSnippet:"月あかりに透ける裾と、星を散らした刺繍。季節に合わせて色を選べます。",isAdult:false};
const twinName = "月雫_Twin.zip";
const dressEditions = values["file-actions"] ? [
  ["Aqua",purchaseFiles ? "双子の金糸" : "水鏡の青",!soleEdition],["Rose","薔薇の赤",!soleEdition],["Amber","琥珀"],["Fog","朝霧"],
  ["Iris","花菖蒲"],["Pearl","真珠"],["Sage","若葉"],["Snow","雪白"],
  ["Twin","双子の金糸",true],["Twin","双子の銀糸"]
].map(([code,variation,saved],i)=>{
  const sample = {guid:"8".repeat(31)+i,asset:"Assets/MoonDrop/"+code+".txt",text:code+"\n"};
  const entries = saved ? [[
    "MoonDrop/"+code+".unitypackage",unityPackage(sample.guid,sample.asset,sample.text)
  ]] : [];
  if (editionPicker && saved && code==="Twin")
    entries.push(["MoonDrop/Twin_Ribbon.unitypackage",unityPackage("8".repeat(31)+"a","Assets/MoonDrop/Twin_Ribbon.txt","Ribbon\n")]);
  const payload = saved ? archive(entries) : null;
  const file = {filename:"月雫_"+code+".zip",variation,downloadableId:String(650320+i),
    sizeBytes:payload?.length ?? (i+1)*1_048_576};
  return {file,payload,sample,entries:entries.map(([entry])=>entry)};
}) : [];

// Give every choice a different real archive size, including the two versions
// of Orbit_Twin.zip. Only the third avatar is linked to this product.
const orbit = {boothId:"999340001",title:"Orbit 星めぐりのマント",shop:"星図仕立室",
  boothCategoryName:"3D衣装",isAdult:false,isFree:false};
const orbitTwin = "Orbit_Twin.zip";
const orbitEditions = values["unity-sources"] ? [
  ["Azure","青空"],["Rose","薄紅"],["Mint","若草"],["Gold","金色"],["Iris","花菖蒲"],
  ["Ash","灰色"],["Snow","雪白"],["Lake","湖水"],["Night","夜空"],["Dawn","夜明け"],
  ["TwinDay","双星・昼版"],["TwinNight","双星・夜版"]
].map(([code,variation],i)=>{
  const serial = String(i+1).padStart(2,"0");
  const shared = code.startsWith("Twin");
  const filename = shared ? orbitTwin : "Orbit_"+serial+"_"+code+".zip";
  const folder = shared ? "Orbit_"+code : "";
  const sizeBytes = (i+2)*8192;
  const sample = {guid:"9".repeat(30)+serial,asset:"Assets/Orbit/"+code+".txt",text:code+"\n"};
  const entries = [["Orbit/"+code+".unitypackage",unityPackage(sample.guid,sample.asset,sample.text)]];
  if (sourceActions && code==="Azure") {
    for (const [index,part] of ["Belt","Cape","Ribbon","Trim"].entries()) {
      const stem = "Orbit/Azure_"+part;
      entries.push([stem+".unitypackage",unityPackage("9".repeat(30)+"a"+index,"Assets/"+stem+".txt",part+"\n")]);
    }
  }
  // The archive writer stores the plain-text companion file uncompressed.
  const pack = text=>archive([...entries,["Orbit/Palette.txt",text]]);
  const payload = pack(Buffer.alloc(sizeBytes-pack(Buffer.alloc(0)).length,"Orbit "+serial+" "+code+"\n"));
  assert.equal(payload.length,sizeBytes);
  const file = {filename,variation,sizeBytes,downloadableId:String(650340+i)};
  return {file,folder,payload,sample};
}) : [];
const worlds = values.worlds || values["many-worlds"] ? worldFixtures(values["many-worlds"]) : [];

// A compact set for inspecting menus, files and badges. Expand to 30 rows to
// exercise scrolling, all ten genre filters and the free/unassigned shelves.
function worldFixtures(many) {
  const designs = [
    ["world","Observatory","あかつきの天文台","夜明け前の高台にある小さな天文台。ドームの屋根を開くと、足元の湖まで星空が続きます。",dawn],
    ["furniture_props","WindowSeat","うたたねの窓辺","窓辺の長椅子と、読みかけの本を置ける低いテーブルのセットです。",amber],
    ["world_gimmick","StarClock","こぼれ星の時計","時報に合わせて、文字盤から十二の星がこぼれます。",lake],
    ["skybox","MorningMist","しじまの湖畔","湖面から朝霧が立ちのぼる、淡い青の全天球背景です。",pine],
    ["world","MoonLibrary","月待ちの読書室","月の満ち欠けを眺めながら、本棚に囲まれた部屋でひと休み。",lake],
    ["world_gimmick","Orrery","卓上の小さな惑星儀","ハンドルを回す速さに合わせて、真鍮の惑星がゆっくり公転します。",null],
    ["audio_bgm","Chimes","潮騒と風鈴","波の音と軒先の風鈴を、部屋の奥行きに合わせて調節できます。",dawn],
    [null,"TravelNotes","旅のしおりと古い地図","机に広げた地図に、次の目的地を書き込んでみましょう。",null]
  ];
  if (many) designs.push(
    ["building_terrain","BrickLane","赤れんがの坂道","階段、踊り場、石垣をつないで路地を組み立てられます。",amber],
    ["lighting_postprocess","SunRays","木の間から差す光","林の中を歩くと、枝の隙間から柔らかな光が差し込みます。",pine],
    ["texture_material","Glass","泡入り硝子の素材集","手吹き硝子の小さな気泡を、窓やランプの表面に。",lake],
    ["world_shader","Ripples","水面に広がる雨の輪","雨の強さに応じて波紋が重なります。",pine],
    ["tool_other","LightMeter","灯りの点検ノート","室内の照明を部屋ごとに一覧で確認できます。",null],
    ["world","DuskStation","夕焼けの無人駅","最後の列車を見送ったあとの、海沿いのホームです。",dawn],
    ["world","SmallInn","雪灯りの宿","雪見窓と掘りごたつのある山あいの宿です。",lake],
    ["world","Pier","灯台守の桟橋","遠くの船を待ちながら、灯台のふもとで過ごす夜。",pine],
    ["world","GardenCafe","温室の喫茶店","花と古い家具に囲まれた昼下がりの喫茶店。",amber],
    ["world","BlueShelter","青い屋根のバス停","田園風景の向こうに入道雲が浮かぶ、夏の停留所。",pine],
    ["furniture_props","Lantern","琥珀色の読書灯","真鍮の台座に、乳白色の傘をのせた卓上灯です。",amber],
    ["furniture_props","Hammock","浜辺のハンモック","木々の間にゆるく張った、二人掛けのハンモック。",dawn],
    ["world_gimmick","Weather","空模様の切り替えスイッチ","晴れ、曇り、雨の三通りを手元で選べます。",lake],
    ["texture_material","Floor","寄せ木の床材","斜めに木目を合わせたヘリンボーン柄の床。",null],
    ["skybox","Aurora","薄明のオーロラ","北の山並みに青緑の光がたなびく夜空です。",pine],
    ["skybox","Frost","霜月の星空","冬の澄んだ空に星の帯を描きました。",lake],
    ["lighting_postprocess","Sunset","西日の差す廊下","夕方の薄い影と光だまりを演出する照明セット。",dawn],
    ["world_shader","Fog","足元を流れる霧","低いところにだけ漂う、風に流される霧。",pine],
    ["building_terrain","Canal","運河沿いの石橋","橋脚と欄干を組み合わせて、小さな石橋を架けられます。",amber],
    ["audio_bgm","Rain","軒下で聞く雨音","雨樋からしたたる滴と、瓦に当たる雨の環境音。",lake],
    ["tool_other","Guides","遠景の配置ガイド","見せたい景色に合わせて、遠くの山の位置を調整できます。",null],
    ["world","Fireflies","蛍の川辺","水草の間を蛍が飛び交う、夏の夜の散歩道。",pine]
  );
  const shops = {
    world:"夜更けの地図室", furniture_props:"灯台通りの家具店", world_gimmick:"星読み時計店",
    building_terrain:"橋の上の建築社", audio_bgm:"風の音採集室", tool_other:"景色の道具箱"
  };
  return designs.map(([genre,name,title,descriptionSnippet,palette],i)=>{
    const boothId = String(999260001+i);
    const saved = i<2 ? archive([[name+"/"+name+".unitypackage",
      unityPackage("6".repeat(31)+i,"Assets/"+name+"/Readme.txt",title+"\n")]]) : null;
    const lite = i===0 && values["world-editions"] ? archive([["Observatory/Lite.unitypackage",
      unityPackage("6".repeat(31)+"a","Assets/Observatory/Lite.txt","軽量版\n")]]) : null;
    const variations = i===0 ? ["星空版","軽量版"] : i===1 ? ["胡桃の木"] : ["通常版"];
    let files = variations.map((variation,index)=>({
      variation,filename:name+(index===0?"":"_Lite")+".zip",downloadableId:String(650260+i*2+index),
      sizeBytes:saved && index===0 ? saved.length : lite?.length ?? (3+i)*1_048_576
    }));
    // The previous skybox is still in product_files, but the most recent
    // listing contains only the new version and four companion archives.
    let watch;
    if (name==="MorningMist") {
      const release = (suffix,id,mib)=>({
        filename:name+"_"+suffix+".zip",downloadableId:String(id),sizeBytes:mib*1_048_576,variation:"通常版"
      });
      const latest = release("v2.0",659906,76);
      const previous = release("v1.0",659901,63);
      const current = [latest,release("Quest",659905,18),release("Clouds",659904,12),
        release("Night",659903,56),release("Sunset",659902,42)];
      files = [...current,previous];
      watch = {current,latest,previous};
    }
    if (values["empty-world"] && name==="StarClock") files = [];
    const product = {boothId,title,shop:shops[genre] ?? "水彩日和",descriptionSnippet,files,variations,
      boothCategoryName:"3D環境・ワールド",isAdult:false,isFree:i===2,unpublished:i===4};
    return {product,genre,palette,saved,lite,watch};
  });
}

async function seedWorlds() {
  const db = new DatabaseSync(join(trial,"library.sqlite"));
  try {
    // Keep the screenshot cases stable even if title classification changes.
    // A free item must stay unlocked to exercise its automatic shelf.
    const place = db.prepare(`UPDATE products SET category='world', genre=?, category_locked=?,
      genre_locked=?, thumbnail_url=? WHERE booth_id=?`);
    for (const {product:{boothId:id},genre,palette,saved,watch} of worlds) {
      const url = palette ? "https://booth.pximg.net/fixture/"+id+".png" : null;
      const locked = Number(genre==="furniture_props");
      assert.equal(place.run(genre,locked,locked,url,id).changes,1);
      if (watch) {
        db.prepare(`INSERT INTO asset_watch(booth_id,enabled,new_files,current_files) VALUES(?,0,?,?)
          ON CONFLICT(booth_id) DO UPDATE SET enabled=0,new_files=excluded.new_files,current_files=excluded.current_files`)
          .run(id,JSON.stringify([watch.latest.downloadableId]),JSON.stringify(watch.current.map(f=>f.downloadableId)));
      }
      if (palette) await imageFile(join(thumbs,id+".png"),[150,150,palette]);
      if (saved) {
        await imageFile(join(previews,id+".png"),[1600,900,palette]);
        await writeFile(join(previews,id+".source"),url,{flag:"wx"});
      }
    }
  } finally { db.close(); }
}

// A folder sharing an archive name and a product with only a linked folder.
// Neither may appear as an extra Unity source or change the saved count.
const linkedFolders = [
  [outfits[0].boothId,join(wardrobe,"Details",cape.filename)],
  [outfits[2].boothId,join(wardrobe,"Jacket")]
];

async function registerArchives(call) {
  const archives = [{id:outfits[0].boothId,file:cape,payload:zip}];
  if (values.materials) archives.push({id:fabric.boothId,file:fabricFile,payload:textures});
  if (standalone) archives.push({id:chart.boothId,file:chartFile,payload:chartPackage});
  for (const {file,payload} of dressEditions) if (payload)
    archives.push({id:dress.boothId,file,payload});
  for (const edition of orbitEditions)
    archives.push({id:orbit.boothId,...edition});
  for (const {product,saved,lite} of worlds) if (saved) {
    archives.push({id:product.boothId,file:product.files[0],payload:saved});
    if (lite) archives.push({id:product.boothId,file:product.files[1],payload:lite});
  }
  await mkdir(wardrobe);
  for (const {file,payload,folder=""} of archives) {
    if (folder) await mkdir(join(wardrobe,folder));
    await writeFile(join(wardrobe,folder,file.filename),payload,{flag:"wx"});
  }
  // As in inspection-settings.mjs, avoid probing installed profile paths
  // through the folder picker. Seed just the new trial's local directory.
  for (const dir of [join(root,"trial"),trial]) assert.ok((await lstat(dir)).isDirectory());
  const path = join(trial,"library.sqlite");
  const stat = await lstat(path);
  assert.ok(stat.isFile() && stat.nlink===1);
  const db = new DatabaseSync(path);
  try {
    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('library_folder',?)").run(wardrobe);
  } finally { db.close(); }
  const {entries} = await call("previewFiles",{path:wardrobe});
  assert.equal(entries.length,archives.length);
  const selections = archives.map(({id,file})=>{
    const row = entries.find(entry=>basename(entry.path)===file.filename &&
      (file.filename!==orbitTwin || entry.size===file.sizeBytes));
    const shared = file.filename===twinName || file.filename===orbitTwin;
    assert.equal(row?.status,shared ? "review" : "matched",file.filename);
    assert.equal(row.choices.length,shared ? 2 : 1);
    const choice = row.choices.find(c=>c.variation===file.variation);
    if (shared) assert.equal(choice?.sizeBytes,row.size);
    const {boothId,filename,variation} = choice;
    assert.equal(boothId,id);
    assert.equal(filename,file.filename);
    assert.equal(variation,file.variation);
    return {path:row.path,size:row.size,boothId,filename,variation};
  });
  assert.equal((await call("registerFiles",{path:wardrobe,selections})).registered,archives.length);
  for (const [,folder] of linkedFolders) await mkdir(join(folder,"Textures"),{recursive:true});
  const links = new DatabaseSync(path);
  try {
    // Mirror a folder explicitly linked by the user. Unmarked rows are
    // automatic candidates and the next full scan correctly replaces them.
    const link = links.prepare("INSERT INTO local_files(path,filename,is_dir,linked_product_id,link_source,scanned_at) VALUES(?,?,1,?,'manual','fixture')");
    for (const [id,folder] of linkedFolders) link.run(folder,basename(folder),id);
  } finally { links.close(); }
}

async function imageFile(path,[width,height,palette,number]) {
  const data = landscape(width,height,palette,number);
  assert.ok(data.length<4_000_000);
  await writeFile(path,data,{flag:"wx"});
}

// Only the second of these two projects contains Blue's GUID. The real package index must
// distinguish both entries of the same archive without any import receipt.
const wing = values["alternate-projects"] ? "別館 " : "";
const projectCases = [
  {name:wing+"あさなぎの試着室",avatar:avatars[0],kind:"avatar",blue:false,number:0},
  {name:wing+"こもれびの衣装部屋",avatar:avatars[1],kind:"avatar",blue:true,number:-1}
];

// In each group of five: one per avatar, one without an avatar and one world.
// The last four add an untyped project, a world, then two restorable entries.
const studios = values["many-projects"] ? [
  "春霞の試着室","雨音の衣装室","若葉のアトリエ","花風の作業机","桜坂の並木道",
  "海辺の試着室","波音の衣装室","木陰のアトリエ","夕凪の作業机","岬の灯台",
  "秋風の試着室","月光の衣装室","木の実のアトリエ","金木犀の作業机","紅葉の遊歩道",
  "初雪の試着室","冬空の衣装室","霜花のアトリエ","冬至の作業机","雪解けの温室",
  "下描きの保管室","夜汽車の停車場","星屑の旧衣装","星屑の旧庭園"
].map((title,i)=>{
  const number = i+1;
  const kind = number===21 ? "unknown" : number%5===0 || number===22 || number===24 ? "world" : "avatar";
  const avatar = kind==="avatar" ? avatars[i%5] : undefined;
  // Reuse two of ゆきあかり's rows. Keep the indexed Studio13/18 pair and hidden Studio23 intact.
  if (sameNameProjects && (number===3 || number===8))
    return {number,name:"双星のアトリエ",parent:number===3 ? "東館" : "西館",kind,avatar};
  return {number,name:"Studio"+String(number).padStart(2,"0")+" "+title,kind,avatar,
    thumbnail:number>=15 && number!==21,hidden:number>=23};
}) : [];
const projectFixtures = [...projectCases,...studios];
const twinProjects = projectEditions ? studios.filter(p=>p.number===13 || p.number===18) : [];
const midnight = Math.floor(Date.now()/86400000)*86400;

async function projectFiles(path,kind) {
  for (const folder of ["Assets","ProjectSettings","Packages"])
    await mkdir(join(path,folder),{recursive:true});
  const write = (file,body)=>writeFile(join(path,file),body,{flag:"wx"});
  await write("ProjectSettings/ProjectVersion.txt","m_EditorVersion: 2022.3.22f1\n");
  await write("Packages/manifest.json",JSON.stringify({dependencies:{}}));
  if (kind!=="unknown") {
    const sdk = kind==="world" ? "com.vrchat.worlds" : "com.vrchat.avatars";
    await write("Packages/vpm-manifest.json",JSON.stringify({locked:{[sdk]:{version:"3.10.6"}}}));
  }
  return write;
}

async function seedProjects(call) {
  const initial = await call("projects");
  if (detectedProject) assert.ok(initial.alcomPath===vccSettings,"VCC の検出先が合成プロファイルではありません。");
  assert.equal(initial.alcomFound,false);
  assert.equal(initial.projects.length,0);
  for (const fixture of projectFixtures) {
    const path = join(root,"Projects",fixture.parent ?? "",fixture.name);
    const write = await projectFiles(path,fixture.kind);
    const scanBeforeHiding = sameNameProjects && fixture.number===23;
    const samples = [fixture.blue || scanBeforeHiding ? palettes[0] :
      {asset:"Assets/Notes.txt",guid:"4".repeat(32),text:"Fixture\n"}];
    if (projectEditions && fixture.number===13) samples.push(
      orbitEditions.find(e=>e.file.variation==="双星・夜版").sample,
      dressEditions.find(e=>e.file.filename===twinName && e.file.variation==="双子の金糸").sample
    );
    for (const {asset,guid,text} of samples) {
      await mkdir(dirname(join(path,asset)),{recursive:true});
      await write(asset,text);
      await write(asset+".meta","fileFormatVersion: 2\nguid: "+guid+"\n");
    }
    if (studios.length) {
      // The host reads the actual Assets directory time. Set it before any
      // scan so the previously indexed test cases remain current.
      fixture.modified = midnight-(studios.length-fixture.number)*86400;
      await utimes(join(path,"Assets"),fixture.modified,fixture.modified);
    }
    const added = (await call("projectAdd",{path})).projects.find(p=>p.path===path);
    assert.equal(added?.path,path);
    assert.equal(added.name,fixture.name);
    assert.equal(added.kind,fixture.kind);
    const id = added.id;
    fixture.id = id;
    if (fixture.avatar) await call("projectAvatar",{id,avatarId:fixture.avatar.id,linked:true});
    if (fixture.thumbnail) {
      const source = join(root,"Studio"+fixture.number+".png");
      const palette = [dawn,pine,lake,amber][fixture.number%4];
      await imageFile(source,[360,300,palette,String(fixture.number).padStart(3,"0")]);
      await call("projectThumbnail",{id,path:source});
    }
    if (fixture.number<=0 || twinProjects.includes(fixture) || scanBeforeHiding) {
      assert.equal((await call("projectContents",{id,suggestions:true})).suggestions,null);
      const delivery = sourceActions && fixture.number <= 0;
      const scan = await call("projectScan",{id,...(delivery ? {deliveryProducts:[outfits[0].boothId]} : {})});
      assert.ok(scan.scannedAt && scan.complete && !scan.stale);
      if (delivery) {
        const checks = scan.deliveryChecks;
        assert.ok(checks, "fresh project scan must check both local package entries");
        assert.deepEqual(Object.values(checks).sort(),[fixture.blue ? "installed" : "missing","missing"]);
        assert.ok(Object.keys(checks).every(key=>/^[0-9a-f]{64}$/.test(key)));
        assert.equal((await call("projectContents",{id})).deliveryChecks,undefined);
      } else assert.equal(scan.deliveryChecks,undefined);
      fixture.scannedAt = scan.scannedAt;
      if (scanBeforeHiding) {
        const product = scan.products.find(p=>p.boothId===outfits[0].boothId);
        assert.equal(product?.verdict,"installed");
        for (const palette of palettes)
          assert.equal(product.packages.find(p=>p.name===basename(palette.entry))?.verdict,
            palette===palettes[0] ? "installed" : "missing");
      }
    }
    if (fixture.hidden) await call("projectHide",{id,hidden:true});
  }
  assert.ok((await lstat(join(root,"unity-index.sqlite"))).isFile());
}

// Add this only after the manual-project checks. It must be discovered on a
// fresh host without projectAdd, links, a thumbnail, a scan or a stored pin.
async function verifyDetectedProject() {
  const canonical = join(await realpath(tmpdir()),name);
  for (const folder of [root,privateProfile,vccData]) {
    assert.ok((await lstat(folder)).isDirectory());
    assert.equal(relative(canonical,await realpath(folder)),relative(root,folder));
  }
  const path = join(root,"朝霧の試着室（VCC）");
  await mkdir(path);
  await projectFiles(path,"avatar");
  // Use the exact private path supplied to the child, never the parent's
  // environment or a path obtained from a host response.
  await mkdir(dirname(vccSettings));
  await writeFile(vccSettings,JSON.stringify({userProjects:[path]}),{flag:"wx"});
  await session(true,async call=>{
    const manual = projectFixtures.filter(p=>!p.hidden).map(p=>p.id).sort();
    async function onlyManual() {
      const {projects} = await call("load");
      assert.deepEqual(projects.map(p=>p.id).sort(),manual);
      assert.ok(projects.every(p=>p.manual && p.name!==basename(path)));
    }
    await onlyManual();
    const {projects,alcomFound,alcomPath} = await call("projects");
    assert.ok(alcomFound && alcomPath===vccSettings);
    assert.equal(projects.length,projectFixtures.length+1);
    assert.deepEqual(projects.filter(p=>p.source==="manual").map(p=>p.id).sort(),
      projectFixtures.map(p=>p.id).sort());
    const found = projects.filter(p=>p.source==="alcom");
    assert.equal(found.length,1);
    const [detected] = found;
    assert.ok(detected.path===path && detected.name===basename(path) && !detected.hidden);
    assert.ok(detected.state==="ok" && detected.kind==="avatar" && !detected.avatars.length);
    assert.match(detected.id,/^[0-9a-f]{16}$/);
    assert.ok(!projectFixtures.some(p=>p.id===detected.id));
    await onlyManual();
    console.log("VCC 自動検出のみ・手動登録なし",detected.name,detected.id);
    if (keep) console.log("合成 VCC 設定",vccSettings);
  });
}

// Unrelated Unity windows may be running. Never log their details, including
// in assertion diffs or a malformed host response. Neither fixture is opened.
async function verifyProjectInstances(call) {
  const registered = new Set(projectFixtures.map(p=>p.id));
  const unknown = Array.from({length:registered.size+1},(_,i)=>i.toString(16).padStart(16,"0"))
    .find(id=>!registered.has(id));
  for (const projectId of [...projectCases.map(p=>p.id),unknown]) {
    let reply;
    try {
      reply = await call("instances",{includeProjects:true,projectId});
    } catch {
      throw Error("プロジェクトを指定した起動状態の照会に失敗しました。");
    }
    const expected = projectId===unknown ? "changed" : "closed";
    assert.ok(reply?.projectStatus===expected,"指定したプロジェクトの状態は "+expected);
    assert.ok(Array.isArray(reply.instances) && reply.instances.every(row=>
      row?.projectId===null && !("heading" in row) && !("path" in row) && !("projectPath" in row)),
    "無関係な Unity の窓を試験用プロジェクトに結び付けない");
    assert.ok(Array.isArray(reply.projects) && reply.projects.every(row=>
      registered.has(row?.id) && !("path" in row) && !("projectPath" in row)),
    "対応先を登録済みのプロジェクト ID に限定する");
    assert.ok(reply.launchProjectIds===undefined,"読み取りだけの照会で起動先を提案しない");
  }
}

function assertNoProjectHints(listing) {
  assert.ok(!("projectId" in listing) && !("scannedAt" in listing));
  assert.ok(listing.packages.every(row=>!("projectVerdict" in row)));
}

async function verifyTwinProjects(call,projects) {
  assert.equal(twinProjects.length,2);
  for (const {id,number,scannedAt} of twinProjects) {
    const installed = number===13;
    const project = projects.find(p=>p.id===id);
    assert.equal(project.scannedAt,scannedAt);
    assert.equal(project.installedCount,installed ? 2 : 0);
    const contents = await call("projectContents",{id,suggestions:true});
    assert.equal(contents.scannedAt,scannedAt);
    assert.ok(contents.complete && !contents.stale && !contents.deferred);
    assert.deepEqual(contents.suggestions.map(s=>s.boothId),contents.suggestedIds);
    // The Orbit twins have different paths. Both MoonDrop entries belong to
    // the same gold archive, and silver has no local package to index.
    for (const [product,filename,expected] of [
      [orbit,orbitTwin,[["Orbit_TwinDay","TwinDay","双星・昼版",false],["Orbit_TwinNight","TwinNight","双星・夜版",installed]]],
      [dress,twinName,[["","Twin","双子の金糸",installed],["","Twin_Ribbon","双子の金糸",false]]]
    ]) {
      const row = contents.products.find(p=>p.boothId===product.boothId);
      assert.equal(row?.verdict,installed ? "installed" : "missing",product.title);
      assert.equal(contents.suggestedIds.includes(product.boothId),!installed,product.title);
      // The product can be installed from another edition. Both Orbit
      // archives have the same basename, and the dress ZIP has two entries.
      const needs = await call("projectNeeds",{id,boothId:product.boothId});
      assert.equal(needs.scannedAt,scannedAt);
      const checkEdition = (name,variation,count,verdict) => {
        const matching = needs.files.filter(f=>f.name===name && f.variation===variation);
        assert.equal(matching.length,1,variation);
        const [file] = matching;
        assert.equal(file.count,count);
        assert.equal(file.check.checked,true);
        assert.equal(file.check.installed,installed);
        if (!installed || count!==1) assert.ok(!("selectedVerdict" in file.check));
        else assert.equal(file.check.selectedVerdict,verdict,variation);
      };
      if (product===orbit) {
        checkEdition(orbitTwin,"双星・昼版",1,"missing");
        checkEdition(orbitTwin,"双星・夜版",1,"installed");
      } else {
        checkEdition(twinName,"双子の金糸",2);
        if (!soleEdition) checkEdition("月雫_Aqua.zip","水鏡の青",1,"missing");
      }
      const twins = row.packages.filter(p=>basename(p.sourcePath)===filename);
      assert.equal(twins.length,expected.length);
      for (const [folder,code,variation,present] of expected) {
        const item = twins.find(p=>p.name===code+".unitypackage");
        assert.equal(item?.sourcePath,join(wardrobe,folder,filename));
        assert.equal(item.file,filename);
        assert.equal(item.variation,variation);
        assert.equal(item.verdict,present ? "installed" : "missing");
        assert.equal(item.uniqueTotal,1);
        assert.equal(item.uniqueMatched,Number(present));
      }
    }
  }
}

async function verifyHiddenContents(call) {
  const {id,scannedAt} = studios.find(p=>p.number===23);
  const unscanned = studios.find(p=>p.number===24).id;
  const contents = await call("hiddenProjectContents",{id});
  const {products,...summary} = contents;
  assert.deepEqual(summary,{id,scannedAt,complete:true,stale:false,deferred:false});
  assert.equal(products.length,1);
  const [product] = products;
  assert.equal(product.boothId,outfits[0].boothId);
  assert.equal(product.title,outfits[0].title);
  assert.ok(["installed","partial"].includes(product.verdict));
  assert.ok(Object.keys(product).every(key=>
    ["boothId","title","category","verdict","adjusted","versionText","packages"].includes(key)));
  // No paths or edition keys. Coral was indexed, but is absent from this project.
  assert.deepEqual(product.packages,[{name:basename(palettes[0].entry)}]);
  assert.deepEqual(await call("hiddenProjectContents",{id:unscanned}),
    {id:unscanned,scannedAt:null,complete:false,stale:false,deferred:false,products:[]});
  for (const hidden of [id,unscanned]) {
    await assert.rejects(call("projectContents",{id:hidden}),/projectContents failed: .*プロジェクト/);
    await assert.rejects(call("projectScan",{id:hidden}),/projectScan failed: .*一覧に戻して/);
  }
  await assert.rejects(call("hiddenProjectContents",{id:projectCases[1].id}),/hiddenProjectContents failed: .*非表示/);
}

async function verifyProjects(call) {
  const {projects} = await call("projects");
  assert.equal(projects.length,projectFixtures.length);
  if (studios.length) {
    const recent = projectFixtures.slice().sort((a,b)=>b.number-a.number);
    for (const [i,expected] of recent.entries()) {
      const row = projects[i];
      assert.ok(row.id===expected.id && row.name===expected.name,"更新順を維持する");
      assert.equal(row.state,"ok");
      assert.equal(row.kind,expected.kind);
      assert.equal(row.modified,expected.modified);
      assert.equal(row.hidden,Boolean(expected.hidden));
      assert.deepEqual(row.avatars.map(a=>a.id),expected.avatar ? [expected.avatar.id] : []);
      if (expected.thumbnail) {
        assert.equal(row.thumbnailSource,"manual");
        assert.equal(dirname(row.thumbnailPath),join(trial,"project_thumbs"));
      }
    }
    const visible = projects.filter(p=>!p.hidden);
    assert.equal(visible.length,24);
    assert.equal(visible.filter(p=>p.kind==="avatar").length,18);
    assert.equal(visible.filter(p=>p.kind==="world").length,5);
    assert.equal(visible.filter(p=>p.kind!=="world" && !p.avatars.length).length,5);
    assert.deepEqual(avatars.map(a=>visible.filter(p=>p.avatars[0]?.id===a.id).length),[5,5,4]);
    if (sameNameProjects) {
      const pair = visible.filter(p=>p.name==="双星のアトリエ");
      assert.equal(new Set(pair.map(p=>p.id)).size,2);
      assert.deepEqual(pair.map(p=>basename(dirname(p.path))).sort(),["東館","西館"]);
      assert.ok(pair.every(p=>p.running==="closed" && p.version==="2022.3.22f1" && p.avatars[0]?.id===avatars[2].id));
      assert.ok(projects.some(p=>p.hidden && p.name==="Studio23 星屑の旧衣装" && p.avatars[0]?.id===avatars[2].id));
      await verifyHiddenContents(call);
    }
  }
  await verifyProjectInstances(call);
  const boothId = outfits[0].boothId;
  const file = (await call("files",{id:boothId})).find(f=>f.file===cape.filename);
  assert.ok(file?.canUnityOpen && file.stamp && file.path===join(wardrobe,cape.filename));
  const source = {id:boothId,path:file.path,stamp:file.stamp};
  assert.ok(!("packageEntries" in file));
  const indexed = (await call("files",{id:boothId,includePackageEntries:true})).find(f=>f.path===file.path);
  assert.deepEqual(indexed.packageEntries,palettes.map(p=>p.entry).sort());
  const {packageEntries,...original} = indexed;
  assert.deepEqual(original,file);
  const unscoped = await call("packages",source);
  assertNoProjectHints(unscoped);
  assert.equal(unscoped.kind,"zip");
  assert.equal(unscoped.truncated,false);
  assert.deepEqual(unscoped.packages.map(p=>p.entry).sort(),palettes.map(p=>p.entry).sort());
  await assert.rejects(call("packages",{...source,projectId:"not-a-project-id"}),/packages failed/);
  for (const {id,name,avatar,blue,scannedAt} of projectCases) {
    const project = projects.find(p=>p.id===id);
    assert.equal(project?.name,name);
    assert.equal(project.state,"ok");
    assert.equal(project.scannedAt,scannedAt);
    assert.deepEqual(project.avatars.map(a=>a.id),[avatar.id]);
    assert.equal(project.installedCount,Number(blue));
    const contents = await call("projectContents",{id,suggestions:true});
    assert.equal(contents.scannedAt,scannedAt);
    assert.ok(contents.complete && !contents.stale && !contents.deferred);
    const product = contents.products.find(p=>p.boothId===boothId);
    assert.equal(product?.title,outfits[0].title);
    assert.equal(product.verdict,blue ? "installed" : "missing");
    assert.equal(product.packages.length,palettes.length);
    const listing = await call("packages",{...source,projectId:id});
    assert.equal(listing.projectId,id);
    assert.equal(listing.scannedAt,scannedAt);
    assert.equal(listing.stamp,file.stamp);
    // A hint must not change the archive's order, labels, sizes or choice of entries.
    assert.deepEqual(listing.packages.map(({projectVerdict,...row})=>row),unscoped.packages);
    for (const palette of palettes) {
      const item = product.packages.find(p=>p.name===basename(palette.entry));
      const present = blue && palette===palettes[0];
      assert.equal(item?.sourcePath,join(wardrobe,cape.filename));
      assert.equal(item.verdict,present ? "installed" : "missing");
      assert.equal(listing.packages.find(p=>p.entry===palette.entry)?.projectVerdict,item.verdict);
      assert.equal(item.uniqueTotal,1);
      assert.equal(item.uniqueMatched,Number(present));
      assert.equal(item.loose,false);
    }
    assert.deepEqual(contents.suggestedIds,blue ? [] : [boothId]);
    assert.deepEqual(contents.suggestions.map(s=>s.boothId),contents.suggestedIds);
    if (!blue) {
      const [suggestion] = contents.suggestions;
      assert.equal(suggestion.localFiles,1);
      assert.equal(suggestion.viaBaseBody,false);
      assert.equal(suggestion.probeRemote,false);
    }
    const needs = await call("projectNeeds",{id,boothId});
    assert.equal(needs.scannedAt,scannedAt);
    assert.deepEqual(needs.files.map(f=>[f.name,f.variation,f.count]),[[cape.filename,cape.variation,2]]);
  }
  // The last scoped call did see Blue. Never reuse it on an unscanned project.
  if (studios.length) {
    const pending = await call("packages",{...source,projectId:studios[0].id});
    assertNoProjectHints(pending);
    assert.deepEqual(pending.packages,unscoped.packages);
  }
  assertNoProjectHints(await call("packages",source));
  if (projectEditions) await verifyTwinProjects(call,projects);
}

// Select the cape and dress together. The root and first folder each lack
// the other's product. Adding to either must preserve the root's edition.
async function seedSetPicker(call) {
  const {changedId:setId} = await call("createEmpty",{name:"星降る夜の撮影",avatarIds:[avatars[1].id,avatars[2].id]});
  const id = outfits[0].boothId;
  await call("add",{setId,ids:[id]});
  await call("setProductFiles",{setId,id,folderId:"",files:[cape.filename],expectedFiles:[]});
  const {sets} = await call("setFolder",{setId,name:"夜空の衣装"});
  const folderId = sets.find(s=>s.id===setId).folders[0].id;
  await call("add",{setId,folderId,ids:[outfits[1].boothId]});
  await call("setFolder",{setId,name:"雪のアクセサリー"});
  await call("pin",{setId});
  await call("createEmpty",{name:"森の散歩",avatarId:avatars[1].id});
  await call("createEmpty",{name:"共通の小物"});
  if (setEditions) {
    const {changedId:target} = await call("createEmpty",{name:"星空の衣装合わせ"});
    const added = await call("setFolder",{setId:target,name:"別の配色"});
    const folder = added.sets.find(s=>s.id===target).folders[0].id;
    for (const [folderId,dressName,orbitName] of [
      ["",twinName,orbitTwin], [folder,"月雫_Rose.zip","Orbit_01_Azure.zip"]
    ]) {
      await call("add",{setId:target,folderId,ids:[dress.boothId,orbit.boothId]});
      for (const [id,filename] of [[dress.boothId,dressName],[orbit.boothId,orbitName]])
        await call("setProductFiles",{setId:target,folderId,id,files:[filename],expectedFiles:[]});
    }
    await call("pin",{setId:target});
  }
}

async function seed(call) {
  const products = [
    ...avatars.map(({name,boothId})=>({boothId,title:name+" セット"})),...outfits
  ].map(p=>({...p,shop:"星の入り江",boothCategoryName:"3D衣装",isAdult:false,
    files:p.boothId===outfits[0].boothId ? capeFiles : [{filename:"Palette_"+p.boothId+".zip",size:8192}]}));
  if (values["purchase-edits"]) products.find(p=>p.boothId===avatars[0].boothId).files = [];
  if (values.explorer)
    products.find(p=>p.boothId===outfits[0].boothId).variations = capeFiles.map(file=>file.variation);
  if (values.search) {
    products.find(p=>p.boothId===outfits[0].boothId).descriptionSnippet = "潮風にゆれる、ふた色の小さなケープです。";
    products.find(p=>p.boothId===outfits[3].boothId).descriptionSnippet = "表示対象外の説明";
  }
  if (dressEditions.length) products.push({...dress,files:dressEditions.map(e=>e.file),
    variations:[...new Set(dressEditions.map(e=>e.file.variation))]});
  if (orbitEditions.length) products.push({...orbit,files:orbitEditions.map(e=>e.file),
    variations:orbitEditions.map(e=>e.file.variation)});
  if (values.materials) products.push({...fabric,files:[fabricFile],variations:[fabricFile.variation]});
  if (standalone) products.push({...chart,files:[chartFile],variations:[chartFile.variation]});
  products.push(...looks.map(look=>look.product));
  products.push(...worlds.map(w=>w.product));
  await call("json",{json:JSON.stringify({products})});
  for (const dir of [trial,thumbs,heroes]) assert.ok((await lstat(dir)).isDirectory());
  for (const a of avatars) {
    const result = await call("owned",{id:a.boothId,name:a.name});
    assert.equal(result.kind,"registered");
    assert.equal(result.displayName,a.name);
    a.id = result.avatarId;
    assert.equal(await call("avatarHeroImage",{id:a.id}),null);
    if (!a.hero) continue;
    a.thumbnail = join(thumbs,a.boothId+".png");
    a.source = join(root,a.name+".png");
    await imageFile(a.thumbnail,a.thumb);
    await imageFile(a.source,a.hero);
    await call("avatarHero",{id:a.id,path:a.source});
    a.copy = await call("avatarHeroImage",{id:a.id});
    assert.equal(dirname(a.copy),heroes);
    assert.notEqual(a.copy,a.source);
  }
  const avatarIds = avatars.map(a=>a.id);
  for (const {boothId} of outfits)
    await call("productUpdate",{update:{boothId,avatarIds,purchasedEditions:{mode:"all"}}});
  if (avatarItems) {
    for (const {product:{boothId}} of looks)
      await call("productUpdate",{update:{boothId,avatarIds:[avatars[2].id],purchasedEditions:{mode:"all"}}});
  }
  if (dressEditions.length)
    await call("productUpdate",{update:{boothId:dress.boothId,avatarIds:[avatars[2].id],purchasedEditions:{mode:"all"}}});
  if (orbitEditions.length)
    await call("productUpdate",{update:{boothId:orbit.boothId,avatarIds:[avatars[2].id],purchasedEditions:{mode:"all"}}});
  if (values.materials)
    await call("productUpdate",{update:{boothId:fabric.boothId,avatarIds:[avatars[2].id],purchasedEditions:{mode:"all"}}});
  if (standalone)
    await call("productUpdate",{update:{boothId:chart.boothId,avatarIds:[avatars[2].id],purchasedEditions:{mode:"all"}}});
  await registerArchives(call);
  if (values.search || copySource) {
    const {changedId:setId} = await call("createEmpty",{name:"海辺のおでかけ",avatarId:avatars[0].id});
    await call("add",{setId,ids:[outfits[0].boothId]});
    if (values.search && values["unity-sources"]) {
      const missing = outfits[1].boothId;
      await call("add",{setId,ids:[missing]});
      const plan = await call("setImportPlan",{setId,target:null});
      const absent = plan.items.find(item=>item.boothId===missing);
      assert.equal(absent.status,"missing");
      assert.deepEqual(absent.files,[]);
      assert.ok(plan.items.find(item=>item.boothId===outfits[0].boothId).files.length>0);
    }
    await call("setFolder",{setId,name:"浜辺の小物"});
    if (copySource) await call("pin",{setId});
  }
  if (setPicker) await seedSetPicker(call);
  await seedPreviews();
  if (worlds.length) await seedWorlds();
  if (withProjects) await seedProjects(call);
}

async function verifyWorlds(call,state) {
  assert.equal(state.worlds.length,worlds.length);
  const db = new DatabaseSync(join(trial,"library.sqlite"),{readOnly:true});
  try {
    const description = db.prepare("SELECT description_snippet FROM products WHERE booth_id=?");
    const editions = db.prepare("SELECT name FROM product_variations WHERE booth_id=? AND owned=1");
    for (const {product,genre,palette,saved,lite,watch} of worlds) {
      const {boothId:id,title,descriptionSnippet,variations,isFree,unpublished,files} = product;
      const row = state.worlds.find(w=>w.id===id);
      assert.equal(row?.title,title);
      assert.equal(row.shop,product.shop);
      assert.equal(row.descriptionSnippet,descriptionSnippet);
      assert.deepEqual(row.variations,[...variations].sort().map(name=>({name,owned:true})));
      assert.equal(row.isFree,isFree);
      assert.equal(row.unpublished,unpublished);
      assert.equal(row.manual,genre==="furniture_props");
      assert.equal(row.saved,Boolean(saved));
      assert.equal(row.updated,Boolean(watch));
      assert.equal(row.status,watch ? "更新あり" : saved ? files.length===1 || lite ? "保存済み" : "一部あり" :
        files.length===0 ? "情報なし" : "未取得");
      if (!files.length) assert.equal(row.fileDetails.length,0);
      if (isFree) assert.equal(row.genre,"無料");
      else assert.equal(state.worldGenres.includes(row.genre),genre!==null);
      assert.equal(row.thumbnail ?? null,palette ? join(thumbs,id+".png") : null);
      assert.equal(description.get(id).description_snippet,descriptionSnippet);
      assert.deepEqual(editions.all(id).map(v=>v.name).sort(),[...variations].sort());
      assert.deepEqual(row.files.slice().sort(),files.map(f=>f.filename).sort());
      if (watch) {
        assert.equal(row.missing,true);
        assert.equal(row.fileDetails.length,6);
        assert.ok(row.fileDetails.every(f=>f.status==="未取得"));
        assert.ok(row.fileDetails.every(f=>f.variation==="通常版"));
        assert.deepEqual(row.fileDetails.filter(f=>f.superseded).map(f=>f.name),[watch.previous.filename]);
        assert.deepEqual(row.fileDetails.filter(f=>f.isNew).map(f=>f.name),[watch.latest.filename]);
        assert.equal(row.fileDetails.filter(f=>!f.superseded).length,5);
      }
      if (!saved) continue;
      assert.equal(await call("productPreview",{id}),join(previews,id+".png"));
      const choices = await call("files",{id});
      assert.equal(choices.length,files.length);
      for (const [i,file] of files.entries()) {
        const item = choices.find(c=>c.file===file.filename);
        assert.equal(item?.variation,file.variation);
        const local = i===0 || !!lite;
        assert.equal(item.saved,local);
        assert.equal(item.path,local ? join(wardrobe,file.filename) : "");
        if (!local) continue;
        assert.ok(item.canUnityOpen && item.stamp);
        const result = await call("packages",{id,path:item.path,stamp:item.stamp});
        assert.equal(result.kind,"zip");
        assert.equal(result.packages.length,1);
      }
    }
    if (values["many-worlds"]) {
      assert.equal(state.worlds.length,30);
      for (const label of state.worldGenres) assert.ok(state.worlds.some(w=>w.genre===label),label);
    }
  } finally { db.close(); }
}

function verifySharedEditions(product,editions,filename) {
  const detail = product.fileDetails.find(d=>d.name===filename);
  const expected = editions.filter(e=>e.file.filename===filename)
    .map(({file,payload})=>({variation:file.variation,status:payload ? "保存済み" : "未取得",bytes:file.sizeBytes}))
    .sort((a,b)=>a.variation<b.variation ? -1 : a.variation>b.variation ? 1 : 0);
  assert.equal(expected.length,2);
  // registerFiles also records a name-level local link. Keep that aggregate
  // separate from the explicit per-variation registrations in product_files.
  assert.equal(detail.status,"保存済み");
  assert.equal(detail.bytes,null);
  assert.equal(detail.variation ?? "","");
  assert.deepEqual(detail.sharedVariations,expected.map(e=>e.variation));
  assert.deepEqual(detail.sharedEditions,expected);
  assert.ok(product.fileDetails.every(d=>d.name===filename || d.sharedEditions===undefined));
}

async function verifyDress(call,state) {
  const id = dress.boothId;
  const product = state.items.find(row=>row.id===id);
  assert.equal(product?.title,dress.title);
  assert.equal(product.status,"一部あり");
  assert.equal(product.thumbnail,join(thumbs,id+".png"));
  assert.equal(await call("productPreview",{id}),join(previews,id+".png"));
  assert.deepEqual(product.coverage.eligible,[avatars[2].id]);
  assert.deepEqual(product.variations,[...new Set(dressEditions.map(e=>e.file.variation))].sort().map(name=>({name,owned:true})));
  const names = [...new Set(dressEditions.map(e=>e.file.filename))].sort();
  assert.equal(names.length,9);
  assert.deepEqual(product.files.slice().sort(),names);
  assert.equal(product.fileDetails.length,names.length);
  verifySharedEditions(product,dressEditions,twinName);
  const files = await call("files",{id});
  assert.equal(files.length,dressEditions.length);
  assert.equal(files.filter(f=>f.saved).length,soleEdition ? 1 : 3);
  for (const {file,payload,entries} of dressEditions) {
    const {filename,variation,downloadableId} = file;
    const shared = filename===twinName;
    const detail = product.fileDetails.find(d=>d.name===filename);
    assert.equal(detail.variation ?? "",shared ? "" : variation);
    if (!shared) assert.equal(detail.sharedVariations,undefined);
    assert.equal(detail.bytes,shared ? null : file.sizeBytes);
    if (!shared) assert.equal(detail.status,payload ? "保存済み" : "未取得");
    const choice = files.find(f=>f.file===filename && f.variation===variation);
    assert.equal(choice?.downloadId,downloadableId);
    assert.equal(choice.saved,Boolean(payload));
    assert.equal(choice.path,payload ? join(wardrobe,filename) : "");
    assert.equal(choice.canUnityOpen,Boolean(payload));
    assert.equal(Boolean(choice.stamp),Boolean(payload));
    assert.equal(choice.canRemoteUnityOpen,false);
    if (shared) assert.equal(choice.copyAllowed,false);
    if (!payload) continue;
    const result = await call("packages",{id,path:choice.path,stamp:choice.stamp});
    assert.equal(result.kind,"zip");
    assert.equal(result.truncated,false);
    assert.deepEqual(result.packages.map(p=>p.entry).sort(),entries.slice().sort());
  }
}

async function verifyUnitySources(call,state) {
  const id = orbit.boothId;
  const product = state.items.find(row=>row.id===id);
  assert.equal(product?.title,orbit.title);
  assert.equal(product.status,"保存済み");
  assert.equal(product.thumbnail,join(thumbs,id+".png"));
  assert.deepEqual(product.coverage.eligible,[avatars[2].id]);
  assert.equal(product.files.length,11);
  assert.equal(product.variations.length,12);
  verifySharedEditions(product,orbitEditions,orbitTwin);
  const choices = await call("files",{id});
  assert.equal(choices.length,12);
  assert.equal(new Set(choices.map(c=>c.path)).size,12);
  assert.equal(new Set(choices.map(c=>c.variation)).size,12);
  if (sourceActions) {
    const azure = choices.find(c=>c.file==="Orbit_01_Azure.zip" && c.variation==="青空");
    assert.ok(azure?.saved && azure.canUnityOpen && !("packageEntries" in azure));
    const indexed = (await call("files",{id,includePackageEntries:true})).find(c=>c.path===azure.path);
    assert.deepEqual(indexed?.packageEntries,[
      "Orbit/Azure.unitypackage","Orbit/Azure_Belt.unitypackage","Orbit/Azure_Cape.unitypackage",
      "Orbit/Azure_Ribbon.unitypackage","Orbit/Azure_Trim.unitypackage"
    ]);
  }
  for (const {file,folder} of orbitEditions) {
    const choice = choices.find(c=>c.file===file.filename && c.variation===file.variation);
    assert.equal(choice?.downloadId,file.downloadableId);
    assert.equal(choice.path,join(wardrobe,folder,file.filename));
    assert.equal((await lstat(choice.path)).size,file.sizeBytes);
    assert.equal(choice.verifiedBytes,file.sizeBytes);
    assert.ok(choice.saved && choice.canUnityOpen && choice.stamp);
    if (file.filename!==orbitTwin) continue;
    assert.equal(choice.copyAllowed,false);
    if (editionPicker) {
      assert.ok(choice.supported && !choice.ambiguous && !choice.localOnly);
      assert.equal(choices.filter(c=>c.downloadId===choice.downloadId).length,1);
      const listing = await call("packages",{id,path:choice.path,stamp:choice.stamp});
      assert.equal(listing.kind,"zip");
      assert.equal(listing.truncated,false);
      assert.deepEqual(listing.packages.map(p=>p.entry),[
        file.variation==="双星・夜版" ? "Orbit/TwinNight.unitypackage" : "Orbit/TwinDay.unitypackage"
      ]);
    }
  }
}

async function verify(call) {
  const state = await call("load");
  assert.equal(state.showAdultImages,false);
  if (copySource) assert.equal(state.sets.find(s=>s.name==="海辺のおでかけ")?.pinned,true);
  if (setPicker) {
    if (setEditions) {
      const paired = state.sets.find(s=>s.name==="星空の衣装合わせ");
      assert.ok(paired?.pinned);
      assert.deepEqual(paired.filesByProduct[dress.boothId],[twinName]);
      assert.deepEqual(paired.filesByProduct[orbit.boothId],[orbitTwin]);
      assert.deepEqual(paired.folders[0].filesByProduct[dress.boothId],["月雫_Rose.zip"]);
      assert.deepEqual(paired.folders[0].filesByProduct[orbit.boothId],["Orbit_01_Azure.zip"]);
    }
    const night = state.sets.find(s=>s.name==="星降る夜の撮影");
    assert.equal(night?.pinned,true);
    assert.deepEqual(night.avatarIds,[avatars[1].id,avatars[2].id]);
    assert.deepEqual(night.rootIds,[outfits[0].boothId]);
    assert.deepEqual(night.filesByProduct[outfits[0].boothId],[cape.filename]);
    assert.deepEqual(night.folders.find(f=>f.name==="夜空の衣装")?.ids,[outfits[1].boothId]);
    assert.deepEqual(night.folders.find(f=>f.name==="雪のアクセサリー")?.ids,[]);
    assert.deepEqual(state.sets.find(s=>s.name==="森の散歩")?.avatarIds,[avatars[1].id]);
    assert.deepEqual(state.sets.find(s=>s.name==="共通の小物")?.ids,[]);
  }
  if (worlds.length || looks.length || orbitEditions.length || values.materials || standalone)
    assert.equal(state.items.length,outfits.length+Number(dressEditions.length>0)+Number(orbitEditions.length>0)+
      looks.length+Number(!!values.materials)+Number(!!standalone));
  if (looks.length) {
    const rows = state.items.filter(row=>row.title.startsWith("Look")).sort((a,b)=>a.title.localeCompare(b.title));
    assert.equal(rows.length,120);
    for (const [i,{product}] of looks.entries()) {
      const row = rows[i];
      assert.equal(row.id,product.boothId);
      assert.equal(row.title,product.title);
      assert.equal(row.genre,"衣装");
      if (avatarItems) {
        assert.deepEqual(row.coverage.eligible,[avatars[2].id],row.title);
        assert.notEqual(row.coverage.generic,true,row.title);
      }
      assert.equal(row.shop,product.shop);
      assert.equal(row.thumbnail,join(thumbs,row.id+".png"));
      assert.equal(row.status,"未取得");
      assert.deepEqual(row.files,[product.files[0].filename]);
    }
  }
  if (worlds.length) await verifyWorlds(call,state);
  if (withProjects) await verifyProjects(call);
  if (dressEditions.length) await verifyDress(call,state);
  if (orbitEditions.length) await verifyUnitySources(call,state);
  if (standalone) {
    const id = chart.boothId;
    assert.ok(state.items.find(row=>row.id===id)?.saved);
    const [source] = await call("files",{id});
    assert.ok(source.saved && source.canUnityOpen && source.stamp);
    assert.equal(source.path,join(wardrobe,chartFile.filename));
    const listing = await call("packages",{id,path:source.path,stamp:source.stamp});
    assert.equal(listing.kind,"package");
    assert.equal(listing.truncated,false);
    assert.deepEqual(listing.packages.map(p=>p.entry),[""]);
  }
  if (values.materials) {
    assert.ok(state.items.find(row=>row.id===fabric.boothId)?.saved);
    const [source] = await call("files",{id:fabric.boothId});
    await checkMaterials(call,{...source,id:fabric.boothId},fabric.title,fabricFile.filename,swatches);
  }
  for (const [i,{boothId:id}] of outfits.entries()) {
    const row = state.items.find(item=>item.id===id);
    assert.equal(row.isFree,i===0);
    assert.equal(row.unpublished,i===2);
    assert.equal(row.isAdult,i===3);
    assert.equal(row.thumbnail ?? null,i===0||i===2 ? join(thumbs,id+".png") : null);
    assert.equal(await call("productPreview",{id}), i<2 ? join(previews,id+".png") : null);
  }
  assert.equal(state.avatars.filter(a=>a.owned).length,3);
  const id = outfits[0].boothId;
  for (const {boothId} of outfits)
    assert.equal(state.items.find(item=>item.id===boothId)?.saved,boothId===id);
  const capeRow = state.items.find(row=>row.id===id);
  if (values.search || values.explorer)
    assert.deepEqual(capeRow.variations,capeFiles.map(file=>file.variation).sort().map(name=>({name,owned:true})));
  if (values.search) {
    assert.equal(capeRow.descriptionSnippet,"潮風にゆれる、ふた色の小さなケープです。");
    assert.equal(state.items.find(row=>row.id===outfits[3].boothId).descriptionSnippet ?? "","");
    const [description,folder] = await call("searchProducts",{query:"潮風 浜辺の小物"});
    assert.deepEqual(description.descriptions,[id]);
    assert.deepEqual(folder.folders,[state.sets.find(s=>s.name==="海辺のおでかけ").id]);
  }
  const files = await call("files",{id});
  for (const [product,path] of linkedFolders) {
    assert.deepEqual(state.items.find(row=>row.id===product).folderNames,[basename(path)]);
    assert.deepEqual(await call("productFolders",{id:product}),[{file:basename(path),path}]);
  }
  assert.ok((await call("files",{id:outfits[2].boothId})).every(file=>!file.path));
  assert.equal(files.length,capeFiles.length);
  if (values.explorer) {
    // Both file names are searchable in the catalog. The same-name folder
    // and the unsaved edition must not provide another Unity source.
    assert.equal(capeRow.status,"一部あり");
    assert.equal(capeRow.missing,true);
    assert.equal(capeRow.fileDetails.length,2);
    for (const {filename,variation,downloadableId} of capeFiles) {
      assert.deepEqual(state.items.filter(row=>row.files.includes(filename)).map(row=>row.id),[id]);
      const detail = capeRow.fileDetails.find(d=>d.name===filename);
      assert.equal(detail?.variation,variation);
      assert.equal(detail.status,filename===cape.filename ? "保存済み" : "未取得");
      const choice = files.find(f=>f.file===filename);
      assert.equal(choice?.variation,variation);
      assert.equal(choice.downloadId,downloadableId);
    }
    const lite = files.find(f=>f.file===capeLite.filename);
    assert.equal(lite.saved,false);
    assert.equal(lite.path,"");
    assert.equal(lite.stamp,"");
    assert.equal(lite.canUnityOpen,false);
    assert.equal(lite.canRemoteUnityOpen,false);
    await assert.rejects(lstat(join(wardrobe,capeLite.filename)),{code:"ENOENT"});
  }
  const file = files.find(f=>f.file===cape.filename);
  assert.ok(file.saved && file.canUnityOpen && file.stamp);
  assert.equal(file.path,join(wardrobe,cape.filename));
  const options = await call("packages",{id,path:file.path,stamp:file.stamp});
  assert.equal(options.kind,"zip");
  assert.deepEqual(options.packages.map(p=>p.entry).sort(),colors.map(([entry])=>entry).sort());
  for (const a of avatars) {
    const row = state.avatars.find(row=>row.id===a.id);
    assert.ok(row?.owned && row.name===a.name);
    assert.equal(row.thumbnail ?? null,a.thumbnail ?? null);
    const {products,otherOutfitIds} = await call("avatar",{id:a.id});
    if (avatarItems) {
      const lookIds = looks.map(({product})=>product.boothId);
      const lookSet = new Set(lookIds);
      assert.ok(Array.isArray(otherOutfitIds),a.name);
      assert.deepEqual(otherOutfitIds.filter(id=>lookSet.has(id)),a===avatars[2] ? [] : lookIds,a.name);
    }
    assert.deepEqual(products.map(p=>p.id),[a.boothId]);
    const empty = values["purchase-edits"] && a===avatars[0];
    assert.equal(products[0].fileCount,empty ? 0 : 1);
    assert.equal(products[0].fileBytes,empty ? 0 : 8192);
    assert.deepEqual(Object.keys(products[0]).sort(),["fileBytes","fileCount","id","title"]);
    for (const {boothId} of outfits)
      assert.ok(state.items.find(item=>item.id===boothId)?.coverage.eligible.includes(a.id));
    const copy = await call("avatarHeroImage",{id:a.id});
    assert.equal(copy,a.copy ?? null);
    if (copy) {
      assert.ok((await lstat(copy)).isFile());
      const data = await readFile(copy);
      assert.ok(data.equals(await readFile(a.source)));
      assert.equal(data.readUInt32BE(16),a.hero[0]);
      assert.equal(data.readUInt32BE(20),a.hero[1]);
    }
  }
}

async function checkMaterials(call,source,title,filename,entries) {
  const {id,path,stamp} = source;
  assert.equal(path,join(wardrobe,filename));
  assert.ok(source.saved && source.canUnityOpen && stamp);
  const listing = await call("packages",{id,path,stamp});
  const packed = filename.endsWith(".zip");
  assert.equal(listing.kind,packed ? "looseZip" : "loose");
  assert.equal(listing.truncated,false);
  assert.equal(listing.stamp,stamp);
  assert.equal(listing.destination,"Assets/VRCLibMan/"+title+"/"+(packed ? basename(filename,".zip")+"/" : filename));
  assert.deepEqual(listing.packages.map(({entry,name,size})=>({entry,name,size})),
    entries.map(([entry,bytes])=>({entry,name:packed ? entry : filename,size:bytes.length})));
}

// Only the fresh archive-only profile may change a source. Recreate a valid
// ZIP of exactly the same size so the first rejection really tests the stamp.
async function checkChangedMaterials(call,source,title,scratch) {
  assert.ok(archiveOnly && !keep);
  const {id} = source;
  const path = join(wardrobe,fabricFile.filename);
  assert.equal(source.path,path);
  assert.ok((await lstat(wardrobe)).isDirectory());
  const info = await lstat(path);
  assert.ok(info.isFile() && info.nlink===1);
  assert.deepEqual(await readFile(path),textures);
  async function rejected(stamp,reason) {
    const request = {id,path,stamp};
    await assert.rejects(call("packages",request),reason);
    const requestId = randomUUID().replaceAll("-","");
    try {
      await assert.rejects(call("inspect",{...request,entries:[swatches[0][0]],useAssociation:true,requestId}),reason);
    } finally {
      await call("cancelReview",{requestId});
    }
    assert.deepEqual(await readdir(scratch),[]);
  }
  const swapped = swatches.map(([name],i)=>[name,swatches[1-i][1]]);
  const replacement = archive(swapped);
  assert.equal(replacement.length,info.size);
  assert.ok(!replacement.equals(textures));
  await writeFile(path,replacement,{flag:"r+"});
  await utimes(path,info.atime,new Date(info.mtimeMs-60000));
  await rejected(source.stamp,/ファイルが変わりました/);
  const current = async ()=>(await call("files",{id})).find(f=>f.file===fabricFile.filename);
  const updated = await current();
  assert.notEqual(updated.stamp,source.stamp);
  await checkMaterials(call,{...updated,id},title,fabricFile.filename,swapped);
  await rm(path);
  await rejected(updated.stamp,/未登録のファイルか、保存先・内容が変わりました/);
  const missing = await current();
  assert.equal(missing.path,"");
  assert.equal(missing.stamp,"");
  assert.equal(missing.canUnityOpen,false);
}

// Inspect the actual package assembled by the host, without extracting it or
// starting Unity. Compare each pathname with the bytes under the same GUID.
async function checkFilteredMaterials(call,source,entries,scratch) {
  const {id,path,stamp} = source;
  const listing = await call("packages",{id,path,stamp});
  assert.equal(listing.kind,"looseZip");
  assert.equal(listing.truncated,false);
  assert.equal(listing.packages.length,entries.length);
  const chosen = entries.filter(([name])=>name.startsWith("Blue/") || name==="Blue.png");
  assert.equal(chosen.length,2);
  const requestId = randomUUID().replaceAll("-","");
  try {
    const review = await call("inspect",{id,path,stamp,requestId,useAssociation:true,
      entries:chosen.map(([name])=>name)});
    assert.equal(review.directHandoff,false);
    assert.equal(review.packages.length,1);
    const batches = await readdir(scratch);
    assert.equal(batches.length,1);
    assert.match(batches[0],/^check-/);
    const folder = join(scratch,batches[0],"0");
    const files = await readdir(folder);
    assert.equal(files.length,1);
    assert.match(files[0],/\.unitypackage$/i);
    const tar = gunzipSync(await readFile(join(folder,files[0])));
    const records = new Map();
    for (let offset=0;offset<tar.length && tar[offset]!==0;) {
      const key = tar.toString("ascii",offset,offset+100).split("\0")[0];
      const size = Number.parseInt(tar.toString("ascii",offset+124,offset+136),8);
      assert.ok(Number.isSafeInteger(size) && size>=0 && offset+512+size<=tar.length);
      assert.ok(!records.has(key));
      records.set(key,tar.subarray(offset+512,offset+512+size));
      offset += 512+Math.ceil(size/512)*512;
    }
    assert.equal(records.size,chosen.length*3);
    const assets = new Map();
    for (const [key,body] of records) {
      if (!key.endsWith("/pathname")) continue;
      const guid = key.split("/")[0];
      assert.ok(records.has(guid+"/asset.meta"));
      assets.set(body.toString("utf8"),records.get(guid+"/asset"));
    }
    assert.deepEqual(assets,new Map(chosen.map(([name,bytes])=>[listing.destination+name,bytes])));
  } finally {
    await call("cancelReview",{requestId});
  }
  assert.deepEqual(await readdir(scratch),[]);
}

async function inspectArchive() {
  // No editor PID: the helper disallows instances, launch and targeted
  // inspections. Association is only a destination label during review.
  const {inspectionTrial,seedInspectionTrial} = await import("./inspection-settings.mjs");
  await inspectionTrial(root,host,false,async call=>{
    // Existing-file registration accepts stand-alone OBJ. PNGs are selected
    // from inside the ZIP, including the single-entry shortcut.
    const mesh = {filename:"Starlight.obj",variation:"三角形",
      bytes:Buffer.from("o Starlight\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n")};
    const single = {filename:"Starlight_Dawn.zip",variation:"朝焼け",bytes:archive([swatches[0]])};
    const layered = [["Blue.png",swatches[0][1]],["Blue/Trim.png",swatches[1][1]],["Red/Trim.png",swatches[0][1]]];
    const palette = {filename:"Palette.zip",variation:"配色",bytes:archive(layered)};
    const saved = await seedInspectionTrial(call,root,[{...cape,bytes:zip},mesh,single,{...fabricFile,bytes:textures},palette]);
    const file = name=>saved.find(f=>f.file===name);
    const {id,path,stamp} = file(cape.filename);
    const title = "Starfall Wardrobe  星空の衣装セット";
    await checkMaterials(call,file(mesh.filename),title,mesh.filename,[["",mesh.bytes]]);
    await checkMaterials(call,file(single.filename),title,single.filename,[swatches[0]]);
    await checkMaterials(call,file(fabricFile.filename),title,fabricFile.filename,swatches);
    assert.equal(path,join(wardrobe,cape.filename));
    const listing = await call("packages",{id,path,stamp});
    assert.equal(listing.kind,"zip");
    assert.equal(listing.truncated,false);
    assert.equal(listing.stamp,stamp);
    assert.deepEqual(listing.packages.map(p=>p.entry).sort(),colors.map(([entry])=>entry).sort());
    const scratch = join(trial,"unity-cache","unity-import");
    const source = {id,path,stamp:listing.stamp,useAssociation:true,direct:true};
    const payloads = new Map(colors);
    const [blue,coral] = colors.map(([entry])=>entry);
    // Choose the second entry alone, then both in reverse archive order.
    // Check the prepared bytes as well as the reports before cancelling.
    for (const entries of [[coral],[coral,blue]]) {
      const requestId = randomUUID().replaceAll("-","");
      try {
        const review = await call("inspect",{...source,entries,requestId});
        assert.ok(review.operationId);
        assert.match(review.destinationLabel,/OS の関連付け/);
        assert.equal(review.destinationProjectId,null);
        assert.equal(review.dependencies.checked,false);
        assert.equal(review.directHandoff,false);
        assert.deepEqual(review.packages.map(({name,size,action,coverage})=>({name,size,action,coverage})),
          entries.map(entry=>({name:basename(entry),size:payloads.get(entry).length,action:"proceed",coverage:"complete"})));
        const batches = await readdir(scratch);
        assert.equal(batches.length,1);
        assert.match(batches[0],/^check-/);
        const prepared = join(scratch,batches[0],"0");
        assert.deepEqual((await readdir(prepared)).sort(),entries.map(entry=>basename(entry)).sort());
        for (const entry of entries)
          assert.deepEqual(await readFile(join(prepared,basename(entry))),payloads.get(entry));
      } finally {
        await call("cancelReview",{requestId});
      }
      assert.deepEqual(await readdir(scratch),[]);
    }
    for (const [change,reason] of [
      [{entries:[coral],stamp:"outdated"},/ファイルが変わりました/],
      [{entries:[blue,blue]},/重複/],
      [{entries:[blue,"Cape/Absent.unitypackage"]},/見つかりません/]
    ]) {
      const requestId = randomUUID().replaceAll("-","");
      try {
        await assert.rejects(call("inspect",{...source,...change,requestId}),reason);
      } finally {
        await call("cancelReview",{requestId});
      }
      assert.deepEqual(await readdir(scratch),[]);
    }
    assert.deepEqual(await readFile(path),zip);
    await checkFilteredMaterials(call,file(palette.filename),layered,scratch);
    await checkChangedMaterials(call,file(fabricFile.filename),title,scratch);
  });
  console.log("Isolated archive inspection: single, ordered pair, stale stamp, duplicate, missing entry, cancellation, loose assets, replaced and deleted ZIP OK");
}

async function verifyAutoIndex() {
  const {seedInspectionTrial} = await import("./inspection-settings.mjs");
  const path = join(root,"Projects","Trial");
  const ignored = join(wardrobe,"Unregistered.zip");
  const blue = palettes[0];
  let saved, id;
  // Prepare a cold library without calling load, projectScan, inspect or inspectionDetails.
  await session(false,async call=>{
    [saved] = await seedInspectionTrial(call,root,[{...cape,bytes:zip}]);
    assert.equal(saved.path,join(wardrobe,cape.filename));
    await writeFile(ignored,zip,{flag:"wx"});
    const write = await projectFiles(path,"avatar");
    await mkdir(dirname(join(path,blue.asset)),{recursive:true});
    await write(blue.asset,blue.text);
    await write(blue.asset+".meta","fileFormatVersion: 2\nguid: "+blue.guid+"\n");
    const {projects} = await call("projectAdd",{path});
    assert.deepEqual(projects.map(p=>p.path),[path]);
    id = projects[0].id;
  });
  if (keep) {
    console.log("Cold Unity project Trial, registered ZIP and one unregistered ZIP ready for UI startup");
    return;
  }
  const index = join(root,"unity-index.sqlite");
  const paths = [saved.path,ignored];
  let scannedAt;
  await session(true,async (call,events,waitForEvents)=>{
    const offline = async ()=>assert.equal((await call("status",{connectionOnly:true})).listening,false);
    await offline();
    assert.equal((await call("projectContents",{id})).scannedAt,null);
    assert.deepEqual(await call("inspectionSummaries",{paths}),["",""]);
    const cold = new DatabaseSync(index,{readOnly:true});
    try {
      for (const table of ["project_scans","packages","inspection_sources","inspection_items"])
        assert.equal(cold.prepare("SELECT count(*) AS n FROM "+table).get().n,0,table);
    } finally { cold.close(); }
    assert.ok(!events.some(e=>e.unityIndexChanged || e.inspectionIndexChanged));
    events.length = 0;
    const state = await call("load");
    assert.equal(state.remoteConfigured,false);
    assert.ok(state.items.some(item=>item.id===saved.id));
    await waitForEvents(list=>list.some(e=>e.progress?.job==="inspection-prefetch" && e.progress.state==="done"));
    for (const key of ["unityIndexChanged","inspectionIndexChanged"]) {
      const notices = events.filter(event=>key in event);
      assert.ok(notices.length,key);
      for (const notice of notices) assert.deepEqual(notice,{[key]:true});
    }
    // The first Unity notice only covers the ZIP index. The project page also
    // needs a notification after the worker has started matching GUIDs.
    const matching = events.findIndex(e=>e.progress?.job==="unity-project-sync" && e.progress.state==="running");
    assert.ok(matching>0 && events.slice(0,matching).some(e=>e.unityIndexChanged));
    assert.ok(events.slice(matching+1).some(e=>e.unityIndexChanged));
    for (const job of ["unity-index","unity-project-sync","inspection-prefetch"]) {
      const updates = events.map(e=>e.progress).filter(p=>p?.job===job);
      assert.ok(updates.some(p=>p.state==="running"),job);
      for (const update of updates) {
        assert.equal(update.background,true,job);
        assert.ok(!("message" in update));
      }
      assert.equal(updates.at(-1).state,"done",job);
      assert.equal(updates.at(-1).current,1,job);
      assert.equal(updates.at(-1).total,1,job);
    }
    await offline();
    const contents = await call("projectContents",{id});
    assert.ok(contents.scannedAt>0 && contents.complete && !contents.stale);
    assert.deepEqual(await call("projects",{countsOnly:true}), {counts:{[id]:1}});
    scannedAt = contents.scannedAt;
    const product = contents.products.find(p=>p.boothId===saved.id);
    assert.equal(product?.verdict,"installed");
    for (const palette of palettes) {
      const file = product.packages.find(p=>p.name===basename(palette.entry));
      assert.equal(file?.sourcePath,saved.path);
      assert.equal(file.verdict,palette===blue ? "installed" : "missing");
    }
    assert.deepEqual(await call("inspectionSummaries",{paths}),["前回 2 件",""]);
  });
  // Read the persisted cache after shutdown. Check both embedded packages,
  // including the one whose GUID was absent from the project.
  const db = new DatabaseSync(index,{readOnly:true});
  try {
    assert.equal(db.prepare("SELECT scanned_at FROM project_scans WHERE project_id=? AND complete=1 AND stale=0")
      .get(id)?.scanned_at,scannedAt);
    assert.deepEqual(db.prepare("SELECT DISTINCT source_path FROM packages").all().map(p=>p.source_path),[saved.path]);
    const items = db.prepare("SELECT digest FROM inspection_items WHERE previous=0 AND length(body)>0 AND length(signature)=32").all();
    assert.deepEqual(items.map(i=>i.digest).sort(),colors.map(([,bytes])=>createHash("sha256").update(bytes).digest("hex")).sort());
  } finally { db.close(); }
  // A third process must be able to reuse both records immediately, even
  // before load starts another background pass.
  await session(true,async call=>{
    const contents = await call("projectContents",{id});
    assert.equal(contents.scannedAt,scannedAt);
    assert.equal(contents.stale,false);
    assert.deepEqual(await call("projects",{countsOnly:true}), {counts:{[id]:1}});
    assert.deepEqual(await call("inspectionSummaries",{paths}),["前回 2 件",""]);
  });
  console.log("Offline automatic Unity index, project GUID match, inspection events, ZIP cache and restart OK");
}

async function verifyHero() {
  await session(false,async call=>{
    await seed(call);
    await verify(call);
    const marked = outfits[3].boothId;
    await assert.rejects(call("adultImages",{enabled:true,confirmed:false}), /18歳/);
    assert.equal(await call("productPreview",{id:marked}),null);
    await call("adultImages",{enabled:true,confirmed:true});
    assert.equal((await call("load")).items.find(item=>item.id===marked).thumbnail,join(thumbs,marked+".png"));
    assert.equal(await call("productPreview",{id:marked}),join(previews,marked+".png"));
    await call("adultImages",{enabled:false,confirmed:false});
    assert.equal(await call("productPreview",{id:marked}),null);
    const [wide,portrait] = avatars;
    const id = wide.id;
    await assert.rejects(call("avatarHero",{id,path:portrait.source,clear:true}));
    assert.equal(await call("avatarHeroImage",{id}),wide.copy);
    await call("avatarHero",{id,clear:true});
    assert.equal(await call("avatarHeroImage",{id}),null);
    assert.equal((await call("load")).avatars.find(a=>a.id===id).thumbnail,wide.thumbnail);
    await call("avatarHero",{id,path:portrait.source});
    assert.ok((await readFile(wide.copy)).equals(await readFile(portrait.source)));
    await call("avatarHero",{id,path:wide.source});
  });
  await session(true,verify);
  if (remoteArchive) {
    // Local fixture only. A remote edition must not become another local source.
    const id = outfits[0].boothId;
    const remote = join(root,"Remote");
    const folder = join(remote,id);
    const path = join(folder,capeLite.filename);
    await mkdir(folder,{recursive:true});
    await writeFile(path,remoteZip,{flag:"wx"});
    await session(true,async call=>{
      await call("remote",{previous:"",path:remote,confirmed:true});
      const choices = await call("remoteFiles",{id,remote});
      const item = choices.find(f=>f.file===capeLite.filename);
      assert.ok(item.canRemoteUnityOpen && item.remoteStamp && !item.path && item.remotePath===path);
      const hints = await call("remoteHints",{ids:[id],includeFiles:true});
      assert.deepEqual(hints.remoteEditions[id],[{file:capeLite.filename,variation:item.variation}]);
      assert.deepEqual(hints.unityFiles[id],[capeLite.filename]);
      const directory = await call("directory",{path:folder});
      assert.equal(directory.remote,remote);
      assert.equal(directory.label?.boothId,id);
      assert.equal(directory.insideLibrary,false);
      assert.equal(directory.truncated,false);
      assert.deepEqual(directory.entries.filter(e=>e.name===capeLite.filename).map(e=>e.kind),["file"]);
      const saved = (await call("files",{id})).find(f=>f.file===cape.filename);
      assert.ok(saved.canUnityOpen && saved.path && saved.stamp);
      const parent = await call("directory",{path:dirname(saved.path)});
      assert.ok(parent.insideLibrary && !parent.truncated && parent.path===dirname(saved.path));
      assert.deepEqual(parent.entries.filter(e=>e.name===basename(saved.path)).map(e=>[e.kind,e.unityProduct]),[["file",id]]);
      const localZip = await call("zipEntries",{path:saved.path});
      assert.ok(localZip.path===saved.path && localZip.library===parent.library && !localZip.truncated);
      const localPack = await call("packages",{id,path:saved.path,stamp:saved.stamp});
      assert.deepEqual(localPack.packages.map(p=>p.entry).sort(),["Cape/Cape_Blue.unitypackage","Cape/Cape_Coral.unitypackage"]);
      await assert.rejects(call("packages",{id,path:saved.path,stamp:"stale"}));
      const listing = await call("zipEntries",{path});
      assert.ok(listing.remote===remote && listing.path===path && listing.truncated===false);
      const request = {id,path,stamp:item.remoteStamp,remoteSource:{root:remote,file:item.file,
        variation:item.variation,downloadId:item.downloadId}};
      const packages = await call("packages",request);
      const expected = ["Lite/Cape_Blue.unitypackage","Lite/Cape_Coral.unitypackage"];
      assert.deepEqual(packages.packages.map(p=>p.entry).sort(),expected);
      if (withProjects) {
        // Same leaf names and GUIDs as the local file, but this copy was added after the scan.
        const rows = await call("remoteFiles",{id,remote,includePackageEntries:true});
        assert.ok(!("packageEntries" in rows.find(f=>f.file===capeLite.filename)));
        assert.deepEqual(rows.find(f=>f.file===cape.filename).packageEntries,palettes.map(p=>p.entry).sort());
        const remoteListing = await call("packages",{...request,projectId:projectCases[1].id});
        assertNoProjectHints(remoteListing);
        assert.deepEqual(remoteListing.packages,packages.packages);
      }
      assert.deepEqual(listing.entries.filter(e=>!e.dir).map(e=>e.path).sort(),expected);
      await assert.rejects(call("packages",{...request,stamp:"stale"}),/配布ファイル/);
      assert.equal((await call("files",{id})).find(f=>f.file===capeLite.filename).path,"");
    });
    console.log("リモートの軽量版 / Cape_Lite.zip → Lite/Cape_Blue・Cape_Coral / 更新情報の不一致は拒否");
  }
  if (values.materials && !keep) await session(true,async call=>{
    const result = await call("scan");
    assert.ok(result.indexed > 0 && !result.truncated);
    const {items} = await call("load");
    for (const [id,path] of linkedFolders) {
      assert.deepEqual(items.find(row=>row.id===id).folderNames,[basename(path)]);
      assert.deepEqual(await call("productFolders",{id}),[{file:basename(path),path}]);
    }
    const capes = await call("files",{id:outfits[0].boothId});
    assert.deepEqual(capes.filter(row=>row.canUnityOpen).map(row=>row.file),[cape.filename]);
    console.log("Rescan preserved manually linked folders and the single saved cape ZIP");
  });
  assert.deepEqual((await readdir(heroes)).filter(n=>n.endsWith(".png")).sort(),
    avatars.filter(a=>a.copy).map(a=>basename(a.copy)).sort());
  await assert.rejects(lstat(join(root,"app.libmanor.desktop")),{code:"ENOENT"});
  console.log("Isolated hero and preview images: hero copies, fallback, source mismatch, visibility, folders, ZIP and restart OK");
  if (worlds.length) console.log("ワールド",worlds.length,"件 / あかつきの天文台は"+(worlds[0].lite?"両版":"星空版のみ")+"保存済み / うたたねの窓辺は全件保存済み");
  if (worlds.length) console.log("しじまの湖畔 / 未取得5件（新しいファイルは MorningMist_v2.0.zip） / 以前のファイルは MorningMist_v1.0.zip");
  if (values.explorer && !remoteArchive) console.log("波間のケープ / Cape_Colors.zip（ブルー・コーラル）は保存済み・同名フォルダーあり / Cape_Lite.zip（軽量版）は未取得");
  if (withProjects) console.log(`波間のケープ / ${projectCases[0].name}は未導入候補 / ${projectCases[1].name}は Blue のみ導入済み`);
  if (studios.length) console.log("プロジェクト26件 / 更新順は Studio22〜01 → あさなぎ → こもれび / 非表示は Studio24・23（星屑）");
  if (sameNameProjects) console.log("ゆきあかり / Studio03・08 は 東館・西館の「双星のアトリエ」 / 非表示の Studio23 にもリンク済み");
  if (projectEditions) console.log("Studio13 木の実のアトリエは Orbit 夜版・月雫 金糸の Twin のみ導入済み / Studio18 霜花のアトリエは両方とも未導入候補");
  if (purchaseFiles) console.log("月雫のドレス / 購入した金糸に月雫_Aqua・月雫_Twin / 別の版の月雫_Rose も保存済み");
  else if (dressEditions.length && !sharedLocal) console.log("月雫のドレス / 10版・9ファイル名 / "+(soleEdition ? "" : "月雫_Aqua・月雫_Rose・")+"月雫_Twin の金糸だけ保存済み。Twin の銀糸は未取得");
  if (editionPicker) console.log("双子の金糸 / 月雫_Twin.zip → MoonDrop/Twin・Twin_Ribbon の 2 件");
  if (orbitEditions.length) console.log("Orbit 星めぐりのマント / 保存済み12版 / Orbit_Twin.zip は双星・昼版 96 KB と双星・夜版 104 KB");
  if (values.materials) console.log("星明かりの布見本 / Starlight_Textures.zip → Textures/Dawn.png・Textures/Lake.png");
  if (values["many-materials"]) console.log("Sample を検索 / 下の階層 45 件・直下 1 件");
  if (standalone) console.log("星図のブローチ / 星座版 StarChart.unitypackage / コメントだけの Editor 7件、Runtime 1件");
  if (values["initial-layout"]) {
    const path = join(trial,"library.sqlite");
    for (const dir of [root,join(root,"trial"),trial]) assert.ok((await lstat(dir)).isDirectory());
    const stat = await lstat(path);
    assert.ok(stat.isFile() && stat.nlink===1);
    const db = new DatabaseSync(path);
    try {
      assert.equal(db.prepare("SELECT value FROM settings WHERE key='uno_trial'").get()?.value,"1");
      const set = db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)");
      for (const [key,value] of Object.entries({
        ui_rail_width:"234",ui_rail_collapsed:"0",ui_genre_width:"175",ui_genre_collapsed:"1",
        ui_projects_view:"card",preview_pane:"1",preview_pane_width:"350",avatar_hero:"large",
        right_panel_tabs:JSON.stringify({tabs:["sets","browser","files","preview"],active:2})
      })) set.run(key,value);
    } finally { db.close(); }
    await session(true,async call=>{
      assert.deepEqual((await call("load")).initialLayout,{
        sidebar:234,railClosed:false,genres:175,genreClosed:true,projectCards:true,panelOpen:true,
        panelWidth:350,avatarHero:"large",panel:{tabs:["sets","files","preview"],active:1}
      });
    });
    console.log("2.x layout / Files active, projects in card view, large avatar hero");
  }
  if (values["small-window"]) {
    await writeFile(join(root,"trial",".test-small-window"),"",{flag:"wx"});
    await writeFile(join(root,"trial","uno-live.ui.json"), JSON.stringify({PanelWidth:435}),{flag:"wx"});
  }
  const nightHistory = keep && editionPicker && values["unity-sources"];
  if (values["download-history"] || nightHistory) {
    function completed(product,{filename,variation,downloadableId:download}) {
      const key = `${product}:${download}:${variation.length}:${variation}${filename.length}:${filename}`;
      return {product,download,edition:createHash("sha256").update(key).digest("hex").toUpperCase(),state:"Done"};
    }
    const history = values["download-history"] ? capeFiles.map(file=>completed(outfits[0].boothId,file)) : [];
    if (values["interrupted-download"]) history[1].state = "Interrupted";
    if (values["download-recovery"]) {
      for (const [i,state] of ["Folder","Routing","Interrupted","Connection"].entries()) {
        const edition = dressEditions[2+i];
        assert.equal(edition.payload,null);
        history.push({...completed(dress.boothId,edition.file),state});
      }
    }
    if (nightHistory) {
      const night = orbitEditions.find(e=>e.file.filename===orbitTwin && e.file.variation==="双星・夜版");
      assert.ok(night);
      history.push(completed(orbit.boothId,night.file));
    }
    // UI preferences and the journal are siblings of the Rust host directory.
    await writeFile(join(root,"trial","uno-live.downloads.json"),JSON.stringify(history),{flag:"wx"});
    if (values["download-history"]) console.log("ケープのダウンロード履歴 2 件 / 通常版は保存済み、軽量版はローカルに保存なし");
    if (nightHistory) console.log("Orbit のダウンロード履歴 1 件 / 双星・夜版 → Orbit/TwinNight.unitypackage");
  }
  if (looks.length) console.log("衣装 Look001〜Look120 / 春夏秋冬の仕立室 各30件 / Look01 で10件、Look1 で21件、Look120 で末尾の1件");
  if (avatarItems) console.log("ゆきあかりの対応アイテム / Look で衣装 120 件 / 30 件ずつ「さらに表示」");
  if (setPicker) console.log("星降る夜の撮影（ピン留め、こもれび・ゆきあかり）直下は波間のケープを Cape_Colors.zip 指定 / 夜空の衣装は星明かりのワンピースのみ / 雪のアクセサリーは空");
  if (keep) console.log(name,"あさなぎ 2400×1200 / こもれび 900×1200 / ゆきあかり 画像なし");
  if (keep && !dressEditions.length && !orbitEditions.length && !values.materials && !standalone) console.log((worlds.length?"衣装の":"")+"保存済みは波間のケープのみ / Cape_Colors.zip → Cape_Blue・Cape_Coral");
}

// Keep the original registration and restart checks intact. Only after the
// host exits, point the second edition at the same physical archive.
async function sharedLocalFixture() {
  const id = dress.boothId;
  const path = join(wardrobe,twinName);
  const dbPath = join(trial,"library.sqlite");
  for (const dir of [root,join(root,"trial"),trial]) assert.ok((await lstat(dir)).isDirectory());
  const stat = await lstat(dbPath);
  assert.ok(stat.isFile() && stat.nlink===1);
  const zipStat = await lstat(path);
  assert.ok(zipStat.isFile() && zipStat.size>0);
  const db = new DatabaseSync(dbPath);
  try {
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='uno_trial'").get()?.value,"1");
    const gold = db.prepare(`SELECT local_path,size_bytes FROM product_files
      WHERE booth_id=? AND filename=? AND variation='双子の金糸' AND downloaded=1`).get(id,twinName);
    assert.equal(gold?.local_path,path);
    assert.equal(gold.size_bytes,zipStat.size);
    assert.equal(db.prepare(`UPDATE product_files SET local_path=?,size_bytes=?,downloaded=1
      WHERE booth_id=? AND filename=? AND variation='双子の銀糸' AND downloaded=0 AND COALESCE(local_path,'')=''`)
      .run(gold.local_path,gold.size_bytes,id,twinName).changes,1);
  } finally { db.close(); }
  await session(true,async call=>{
    const twins = (await call("files",{id})).filter(f=>f.file===twinName);
    assert.equal(twins.length,2);
    assert.ok(twins[0].stamp);
    for (const {file} of dressEditions.filter(e=>e.file.filename===twinName)) {
      const row = twins.find(f=>f.variation===file.variation);
      assert.equal(row?.downloadId,file.downloadableId);
      assert.equal(row.ambiguous,false);
      assert.equal(row.path,path);
      assert.equal(row.stamp,twins[0].stamp);
      assert.equal(row.verifiedBytes,zipStat.size);
      assert.equal(row.canUnityOpen,true);
      assert.equal(row.sharedLocal,true);
    }
  });
  console.log("月雫のドレス / 双子の金糸・銀糸は配布 ID が異なり、同じ月雫_Twin.zip を参照");
}

// No remote check. Give the trial host one pending change and a separate
// history row so collapsing the pending group can be tested independently.
async function assetUpdateFixture() {
  const boothId = outfits[0].boothId;
  await session(true, async call => {
    await call("updateTargets", { patch:{ boothId, enabled:true } });
  });
  const db = new DatabaseSync(join(trial,"library.sqlite"));
  try {
    db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='uno_trial'").get()?.value,"1");
    assert.equal(db.prepare("UPDATE asset_watch SET new_files=?, attempted_at=unixepoch() WHERE booth_id=?")
      .run(JSON.stringify([cape.downloadableId]),boothId).changes,1);
    db.prepare("INSERT INTO asset_watch_history(booth_id,detected_at,source,description_changed,removed,added) VALUES(?,'2026-12-28T02:03:04Z','library',0,'[]',?)")
      .run(boothId,JSON.stringify([{downloadableId:cape.downloadableId,variation:cape.variation,filename:cape.filename}]));
    db.exec("COMMIT");
  } finally { db.close(); }
  await session(true,async call => {
    const status = await call("updateStatus");
    assert.equal(status.automatic,false);
    assert.ok(status.rows.some(r => r.boothId === boothId && r.enabled && r.changes.length));
    assert.ok((await call("updateHistory")).some(r => r.boothId === boothId));
  });
}

// The isolated host has exited. Only seed this run's empty trial tables.
async function purchaseFixture() {
  // A harmless generated landscape exists on disk, but its product is hidden.
  await imageFile(join(thumbs,outfits[1].boothId+".png"),[150,150,lake]);
  const db = new DatabaseSync(join(trial,"library.sqlite"));
  try {
    db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='uno_trial'").get()?.value,"1");
    assert.equal(db.prepare("SELECT count(*) AS n FROM purchase_orders").get().n,0);
    const label = db.prepare("INSERT INTO purchase_labels(name,created_at) VALUES('撮影用','2026-06-22')").run().lastInsertRowid;
    const order = db.prepare(`INSERT INTO purchase_orders
      (order_id,ordered_at,total_yen,gift_detected,list_title,detail_read_at,source,recorded_at,updated_at)
      VALUES(?,?,?,?,?,?,'history',?,?)`);
    const line = db.prepare(`INSERT INTO purchase_items
      (order_id,position,booth_id,name,shop,price_yen,boost_yen) VALUES(?,?,?,?,?,?,?)`);
    const tag = db.prepare("INSERT INTO purchase_item_labels(item_id,label_id) VALUES(?,?)");
    let index = 0;
    function add(date,items,gift=false) {
      const id = String(999240099-index++);
      const at = date+"T17:20:09+09:00";
      const total = items.length ? items.reduce((sum,[,price,boost=0])=>sum+price+boost,0) : null;
      order.run(id,at,total,Number(gift),items[0]?.[0].title ?? "海辺の写真集",items.length ? at : null,at,at);
      for (const [i,[product,price,boost=0,tagged=false]] of items.entries()) {
        const row = line.run(id,i,product.boothId,product.title,"星の入り江",price,boost);
        if (tagged) tag.run(row.lastInsertRowid,label);
      }
    }
    const body = avatar=>({boothId:avatar.boothId,title:avatar.name+" セット"});
    const latest = [[body(avatars[0]),4500],[outfits[0],1200,200,true]];
    if (sourceActions) {
      latest[1][0] = {...outfits[0],title:outfits[0].title+" ("+cape.variation+")"};
      for (const {file} of dressEditions.filter(e=>e.file.filename===twinName))
        latest.push([{...dress,title:dress.title+" ("+file.variation+")"},1200]);
    }
    add("2026-06-22",latest);
    add("2026-06-21",[[{boothId:"999241100",title:"水色のリボン"},500]],true);
    add("2026-06-20",[]); // An order whose detail has not been read.
    // Leave two rows on the second page even after selecting only 2026.
    for (let i=1;i<=49;++i) {
      const date = new Date(Date.UTC(2026,0,i)).toISOString().slice(0,10);
      add(date,[[{boothId:String(999241000+i),title:"旅のポストカード Vol."+i},100]]);
    }
    add("2025-11-14",[[body(avatars[1]),5300]]);
    add("2025-11-13",[[outfits[1],1600,0,true]]);
    assert.equal(db.prepare("UPDATE products SET is_adult=1 WHERE booth_id=?").run(outfits[1].boothId).changes,1);
    assert.equal(db.prepare("UPDATE products SET thumbnail_path=? WHERE booth_id=?")
      .run(join(root,"former-library.png"),outfits[0].boothId).changes,1);
    assert.equal(db.prepare("UPDATE products SET received_gift=1 WHERE booth_id=?").run(outfits[2].boothId).changes,1);
    db.exec("COMMIT");
  } finally { db.close(); }
  await session(true,async call=>{
    const orders = query=>call("orders",{query});
    const page = await orders({year:2026,offset:50});
    assert.deepEqual([page.total,page.offset,page.orders.length],[52,50,2]);
    assert.equal(page.status.showPrices,false);
    assert.equal(page.status.pendingDetails,1);
    const tagged = await orders({query:"撮影用"});
    assert.equal(tagged.total,2);
    assert.equal(tagged.orders[0].items[0].libraryLink?.avatarId,avatars[0].id);
    const body = tagged.orders[0].items[0];
    assert.equal(body.thumbnailPath,avatars[0].thumbnail);
    assert.equal(body.thumbnailUrl,null);
    assert.ok(!Object.hasOwn(body,"allowCachedThumbnail"));
    assert.equal(tagged.orders[0].items[1].thumbnailPath,join(thumbs,outfits[0].boothId+".png"));
    assert.equal(tagged.orders[1].items[0].thumbnailPath,null);
    assert.equal(tagged.orders[1].items[0].thumbnailUrl,null);
    assert.equal(tagged.orders[0].items[1].amountYen,1400);
    if (sourceActions) {
      const latest = (await orders({year:2026})).orders[0];
      assert.equal(latest.orderId,"999240099");
      assert.deepEqual(latest.items.slice(1).map(item=>[item.boothId,item.name,item.variation]),[
        ["999220011","波間のケープ","ブルー・コーラル"],
        [dress.boothId,"月雫のドレス","双子の金糸"],
        [dress.boothId,"月雫のドレス","双子の銀糸"]
      ]);
      if (purchaseFiles) {
        const files = await call("files",{id:dress.boothId});
        const local = files.filter(file=>file.saved && file.canUnityOpen);
        assert.deepEqual(local.filter(file=>file.variation===latest.items[2].variation).map(file=>file.file).sort(),
          ["月雫_Aqua.zip",twinName]);
        assert.ok(local.some(file=>file.file==="月雫_Rose.zip"));
        assert.ok(!local.some(file=>file.variation===latest.items[3].variation));
      }
    }
    assert.equal((await orders({gift:true})).total,1);
    const all = await call("summary");
    assert.deepEqual([all.orders,all.giftItems,all.receivedItems],[54,1,1]);
    const last = await call("summary",{year:2025});
    assert.deepEqual([last.orders,last.totalYen,last.receivedItems],[2,6900,0]);
    const group = last.groups.find(row=>row.avatarId===avatars[1].id);
    assert.equal(group?.bodyItems,1);
    // The outfit is owned for several avatars and has its own summary row.
    assert.equal((await orders({year:2025,group:group.key})).total,1);
    assert.equal((await orders({year:2025,group:"multiple"})).total,1);
  });
  console.log("購入履歴 2026年52件・2025年2件 / 撮影用2件 / 贈ったギフト・もらったギフト・詳細未取得が各1件");
}

async function purchaseEdits() {
  const folder = join(wardrobe,"あさなぎの素材.zip");
  await mkdir(folder);
  const db = new DatabaseSync(join(trial,"library.sqlite"));
  try {
    db.exec("INSERT INTO products(booth_id,title,imported_at,updated_at) VALUES ('999241049','旅のポストカード Vol.49','','')");
    db.prepare("INSERT INTO local_files(path,filename,is_dir,linked_product_id,link_source,scanned_at) VALUES(?,?,1,?,'manual','fixture')")
      .run(folder,basename(folder),avatars[0].boothId);
  } finally { db.close(); }
  await session(true,async call=>{
    assert.deepEqual(await call("productFolders",{id:avatars[0].boothId}),[{file:basename(folder),path:folder}]);
    assert.deepEqual(await call("files",{id:avatars[0].boothId}),[]);
    const {products} = await call("avatar",{id:avatars[0].id});
    assert.equal(products[0].fileCount,1);
    const read = async () => (await call("orders",{query:{query:"旅のポストカード Vol.49"}})).orders[0];
    const order = await read(), item = order.items[0];
    assert.equal(item.uncategorized,true);
    const {id:label} = await call("labelCreate",{name:"旅先"});
    await call("labelRename",{label,name:"旅先の写真"});
    await call("itemLabels",{item:item.id,labels:[label]});
    await assert.rejects(call("itemLabels",{item:item.id,labels:[-1]}),/ラベル/);
    assert.deepEqual((await read()).items[0].labelIds,[label]);
    await call("labelDelete",{label});
    assert.deepEqual((await read()).items[0].labelIds,[]);
    const id = order.orderId;
    await call("gift",{id,gift:true});
    await assert.rejects(call("gift",{id}),/ギフト/);
    assert.equal((await read()).giftOverride,true);
    await call("gift",{id,gift:null});
    assert.equal((await read()).gift,false);
    const previous = (await call("summary")).showPrices;
    await call("prices",{show:!previous});
    await assert.rejects(call("prices",{show:"false"}),/金額/);
    assert.equal((await call("summary")).showPrices,!previous);
    await call("prices",{show:previous});
  });
  console.log("未分類明細・フォルダのみの本体・ラベル・ギフト・金額設定 OK");
}

async function avatarFileFixture() {
  const id = avatars[1].boothId;
  const filename = "Komorebi.unitypackage";
  const path = join(wardrobe,filename);
  const bytes = unityPackage("4".repeat(32),"Assets/Komorebi/Tree.txt","Morning\n");
  await writeFile(path,bytes,{flag:"wx"});
  const db = new DatabaseSync(join(trial,"library.sqlite"));
  try {
    const insert = db.prepare(`INSERT INTO product_files
      (booth_id,filename,variation,downloadable_id,size_bytes,downloaded,local_path) VALUES (?,?,?,?,?,?,?)`);
    insert.run(id,filename,"朝の森","771100",bytes.length,1,path);
    for (let i=1;i<=4;i++) insert.run(id,"Forest_"+i+".zip","葉色 "+i,"77110"+i,128,0,null);
    db.prepare(`INSERT INTO asset_watch(booth_id,enabled,new_files,current_files) VALUES(?,0,'[]',?)
      ON CONFLICT(booth_id) DO UPDATE SET current_files=excluded.current_files`)
      .run(id,JSON.stringify(["771101","771102","771103","Palette_"+id+".zip"]));
  } finally { db.close(); }
  await session(true,async call=>{
    const files = await call("files",{id});
    assert.equal(files.length,6);
    assert.deepEqual(files.filter(f=>f.superseded).map(f=>f.file),["Forest_4.zip"]);
    const body = files.find(f=>f.file===filename);
    assert.ok(body.saved && body.canUnityOpen && body.stamp && !body.superseded);
    assert.equal((await call("avatar",{id:avatars[1].id})).products[0].fileCount,6);
  });
  console.log("こもれび本体の保存済み1件・未取得4件・以前のファイル1件 OK");
}

async function manualHistory(call,id,project,historyRoot) {
  await call("historyWork",{action:"enable",enabled:true,confirmed:true});
  const preview = await call("historyWork",{action:"preview",id});
  assert.equal(preview.projectPath,project);
  assert.equal(preview.historyRoot,historyRoot);
  assert.equal(preview.unityRunning,false);
  const {capture} = await call("historyWork",{action:"start",id,automatic:false,confirmed:true,
    jobKey:randomUUID().replaceAll("-","")});
  assert.ok(capture.published,capture.message);
  assert.ok(capture.pointId && capture.storeId);
  assert.equal(dirname(capture.storePath),historyRoot);
  return capture;
}

// Make a distinct store with the real trial engine. Only its published store
// crosses into the main fixture. Neither profile's DB nor registry is edited.
async function orphanHistoryFixture(historyRoot) {
  assert.ok(historyOrphan && historyOverview && keep && !copySource);
  assert.equal(historyRoot,join(root,"trial","uno-live","local-history"));
  const temp = await realpath(tmpdir());
  async function directory(path) {
    const info = await lstat(path,{bigint:true});
    assert.ok(info.isDirectory() && !info.isSymbolicLink());
    assert.equal(await realpath(path),join(temp,relative(tmpdir(),path)));
    return info;
  }
  await directory(root);
  await directory(join(root,"Projects"));
  const project = join(root,"Projects","Studio25 星降る資料室");
  await mkdir(project);
  await directory(project);
  const write = await projectFiles(project,"avatar");
  await write("Assets/Notes.txt","Orphan history fixture\n");

  const donor = join(tmpdir(),"LibManor-Uno-"+randomUUID().replaceAll("-",""));
  assert.notEqual(donor,root);
  await mkdir(donor); // Exclusive, never reuse a second profile.
  const created = await directory(donor);
  const source = join(donor,"trial","uno-live","local-history");
  try {
    let capture;
    await session(false,async call=>{
      const initial = await call("historyWork",{action:"settings"});
      assert.equal(initial.enabled,false);
      assert.equal(initial.historyRoot,source);
      assert.deepEqual(initial.projects,[]);
      const {projects} = await call("projectAdd",{path:project});
      assert.equal(projects.length,1);
      assert.equal(projects[0].path,project);
      assert.equal(projects[0].state,"ok");
      capture = await manualHistory(call,projects[0].id,project,source);
    },donor);
    // Both hosts have exited. Move only the engine-generated directory into
    // an unused slot, keeping the store's original identity and point IDs.
    const folder = basename(capture.storePath);
    assert.match(folder,/^proj_[a-f0-9]{12}$/);
    assert.equal(capture.storePath,join(source,folder));
    await directory(source);
    await directory(capture.storePath);
    await directory(historyRoot);
    const storePath = join(historyRoot,folder);
    await assert.rejects(lstat(storePath),{code:"ENOENT"});
    await rename(capture.storePath,storePath);
    return {storePath,project,storeId:capture.storeId,pointId:capture.pointId};
  } finally {
    const current = await directory(donor);
    assert.equal(current.dev,created.dev);
    assert.equal(current.ino,created.ino);
    await rm(donor,{recursive:true,maxRetries:4});
  }
}

async function historyOverviewFixture() {
  // A real folder outside the known inventory. Only the trial UI may add it.
  const outside = join(root,"Projects","Studio00");
  await projectFiles(outside,"avatar");
  const {id,name} = studios.find(project=>project.number===22);
  assert.ok(id);
  const project = join(root,"Projects",name);
  const historyRoot = join(trial,"local-history");
  async function overview(call,enabled) {
    assert.equal((await call("load")).trialHistoryEnabled,enabled);
    const settings = await call("historyWork",{action:"settings"});
    assert.equal(settings.supported,true);
    assert.equal(settings.enabled,enabled);
    assert.equal(settings.standardRoot,historyRoot);
    assert.equal(settings.historyRoot,historyRoot);
    return settings.projects;
  }
  await session(true,async call=>{
    assert.deepEqual(await overview(call,false),[]);
    const row = (await call("projects")).projects.find(p=>p.id===id);
    assert.equal(row?.path,project);
    assert.equal(row.state,"ok");
    assert.equal(await realpath(project),join(await realpath(tmpdir()),basename(root),"Projects",name));
    await manualHistory(call,id,project,historyRoot);
    if (historyDiff) {
      for (const text of ["blue", "coral"]) {
        await writeFile(join(project,"Assets","Palette.txt"),text,{flag:text==="blue" ? "wx" : "w"});
        const red = text==="blue" ? 0 : 1;
        await writeFile(join(project,"Assets","Cape.mat"),
          `Material:\n  m_SavedProperties:\n    m_Colors:\n    - _Color: {r: ${red}, g: 0, b: 1, a: 1}\n`,
          {flag:text==="blue" ? "wx" : "w"});
        const capture = await call("historyWork",{action:"capture",id,jobKey:randomUUID().replaceAll("-","")});
        assert.ok(capture.published,capture.message);
      }
    }
  });
  const orphan = historyOrphan ? await orphanHistoryFixture(historyRoot) : null;
  // The UI opens the profile in another process. Check the persisted switch
  // and its single manually tracked project in a fresh trial session too.
  await session(true,async (call,_events,_wait,cancel)=>{
    const projects = await overview(call,true);
    assert.equal(projects.length,1);
    const [row] = projects;
    assert.equal(row.id,id);
    assert.equal(row.name,name);
    assert.equal(row.state,"active");
    assert.equal(row.automatic,false);
    assert.equal(dirname(row.storePath),historyRoot);
    const summary = await call("historyWork",{action:"overview"});
    assert.equal(summary.projects.length,1);
    assert.equal(summary.projects[0].id,id);
    assert.equal(summary.projects[0].history,historyDiff ? 3 : 1);
    if (historyDiff) {
      const read = fields=>call("projectHistory",{id,trialHistory:true,...fields});
      const {timeline:{revision,points}} = await read({});
      for (const [index,change] of [[0,"changed"],[1,"added"]]) {
        const reply = await read({compare:{revision,to:points[index].generation}});
        assert.equal(reply.trialHistory,true);
        assert.ok(reply.timeline.comparison.entries.some(e=>e.path==="Assets/Palette.txt" && e.change===change));
        const result = await call("historyWork",{id,action:"summary",comparison:{
          revision,from:points[index+1].generation,to:points[index].generation,backups:false}});
        assert.equal(result.trialHistory,true);
        assert.ok(result.highlights.some(line=>line.includes("Cape") &&
          line.includes(index===0 ? "メインカラー" : "マテリアルを追加")),JSON.stringify(result));
        assert.ok(!JSON.stringify(result).includes("m_SavedProperties"));
      }
    }
    if (historyPending) {
      const work = (action,args={})=>call("historyWork",{id,action,...args});
      const {pointId} = (await work("points")).points.find(p=>p.generation===3);
      for (const stop of [false,true]) {
        const destination = join(root,stop ? "Studio interrupted" : "Studio copy");
        const {exportId} = await work("plan",{pointId,destination});
        const jobKey = randomUUID().replaceAll("-","");
        if (stop) cancel(jobKey);
        const result = work("export",{pointId,destination,exportId,jobKey,confirmed:true});
        if (stop) await assert.rejects(result,/取消|取り消|中止|キャンセル/);
        else await result;
      }
      assert.equal((await work("points")).incompleteExports.length,1);
      assert.deepEqual((await work("restoreTargets")).targets[0].missingPackages,["com.vrchat.worlds 3.10.6"]);
    }
    assert.equal(summary.projects[0].backups,0);
    const inventory = (await call("projects")).projects;
    assert.ok(!inventory.some(p=>p.path===outside));
    if (orphan) {
      assert.ok(!inventory.some(p=>p.path===orphan.project));
      // Recovery scans stores in a healthy trial too. It never registers
      // Studio25 or authorizes a normal project action for its store.
      const status = await call("historyRecovery",{action:"status"});
      assert.equal(status.standaloneMode,false);
      assert.equal(status.historyRoot,historyRoot);
      const {stores} = await call("historyRecovery",{action:"stores"});
      assert.deepEqual(stores.map(s=>s.storePath).sort(),[row.storePath,orphan.storePath].sort());
      const store = stores.find(s=>s.storeId===orphan.storeId);
      assert.equal(store?.storePath,orphan.storePath);
      assert.equal(store.livePoints,1);
      const {points} = await call("historyRecovery",{action:"points",storeId:orphan.storeId,verify:true});
      assert.equal(points.length,1);
      assert.ok(points[0].available && points[0].pointId===orphan.pointId);
      console.log("一覧外の保存済み履歴 / 初回保存 1 件・照合済み",basename(orphan.project));
    }
  });
  console.log("一覧外の動作確認用 Unity プロジェクト",outside);
  console.log("試用版の改変履歴を有効化 / 手動記録",historyDiff ? 3 : 1,"件",name);
}

// Only after both Debug hosts have exited, turn this run's synthetic data into
// the 2.x source. The WinUI first-run dialog must perform the actual copy.
async function prepareCopySource(created) {
  assert.ok(copySource && keep && !archiveOnly);
  const old = join(root,"app.libmanor.desktop");
  const canonical = join(await realpath(tmpdir()),name);
  const dbPath = join(trial,"library.sqlite");
  const checked = new Set();
  async function validate(path) {
    const info = await lstat(path,{bigint:true});
    assert.ok(!info.isSymbolicLink());
    assert.equal(relative(canonical,await realpath(path)),relative(root,path));
    if (info.isDirectory()) {
      if (path===root) {
        assert.equal(info.dev,created.dev);
        assert.equal(info.ino,created.ino);
      }
      for (const file of await readdir(path)) await validate(join(path,file));
    } else {
      assert.ok(info.isFile() && info.nlink===1n);
      checked.add(path);
    }
  }
  await validate(root);
  assert.ok(checked.has(dbPath) && checked.has(join(wardrobe,cape.filename)));
  await assert.rejects(lstat(old),{code:"ENOENT"});
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    assert.equal(db.prepare("DELETE FROM settings WHERE key='uno_trial' AND value='1'").run().changes,1);
    const pins = [avatars[1].id,avatars[0].id];
    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('sidebar_avatars',?)").run(JSON.stringify(pins));
    // Only managed image references change. Registered archives, folders
    // and project paths remain at their original locations in the fixture.
    for (const [table,column,folder] of [
      ["products","thumbnail_path","thumbs"],["avatars","hero_image_path","hero_images"],
      ["unity_projects","thumbnail_path","project_thumbs"]
    ]) {
      const rows = db.prepare(`SELECT DISTINCT ${column} AS image FROM ${table} WHERE ${column} <> ''`).all();
      const update = db.prepare(`UPDATE ${table} SET ${column}=? WHERE ${column}=?`);
      for (const {image} of rows) {
        assert.equal(dirname(image),join(trial,folder));
        assert.ok(checked.has(image));
        update.run(join(old,folder,basename(image)),image);
      }
    }
    assert.equal(db.prepare("PRAGMA quick_check").get().quick_check,"ok");
    db.exec("COMMIT");
  } finally { db.close(); }
  // Keep the seed's disposable scan index away from the new trial host.
  for (const suffix of ["","-wal","-shm","-journal"]) {
    const file = "unity-index.sqlite"+suffix;
    if (!checked.has(join(root,file))) continue;
    await assert.rejects(lstat(join(trial,file)),{code:"ENOENT"});
    await rename(join(root,file),join(trial,file));
  }
  await validate(root);
  await assert.rejects(lstat(old),{code:"ENOENT"});
  await rename(trial,old);
  await assert.rejects(lstat(trial),{code:"ENOENT"});
  assert.ok((await lstat(join(old,"library.sqlite"))).isFile());
  console.log("初回コピー用の合成 2.x ライブラリ",old);
  console.log("固定済みのアバターはこもれび・あさなぎ、マイセットは海辺のおでかけ");
  console.log("Wardrobe",resolve(wardrobe));
}

await mkdir(root); // Exclusive. Never run against or clean up a pre-existing profile.
try {
  const created = copySource && await lstat(root,{bigint:true});
  // Windows known-folder lookup also checks the USERPROFILE layout when
  // the smoke host validates the chosen library against app data.
  if (copySource || detectedProject || remoteArchive || autoIndex) for (const dir of ["Roaming","Local"]) {
    await mkdir(join(privateProfile,dir), {recursive:true});
    await mkdir(join(privateProfile,"AppData",dir), {recursive:true});
  }
  if (detectedProject && vccData!==localData) await mkdir(vccData,{recursive:true});
  if (archiveOnly) await inspectArchive();
  else if (autoIndex) await verifyAutoIndex();
  else await verifyHero();
  if (values["compare-source"]) {
    // Snapshot only the generated sample, before adding orders on the trial side.
    const old = join(root,"app.libmanor.desktop");
    await mkdir(old);
    const data = new DatabaseSync(join(trial, "library.sqlite"), {readOnly:true});
    try { data.prepare("VACUUM INTO ?").run(join(old,"library.sqlite")); }
    finally { data.close(); }
  }
  if (values.purchases) await purchaseFixture();
  if (values["purchase-edits"]) await purchaseEdits();
  if (values["avatar-files"]) await avatarFileFixture();
  if (values["asset-updates"]) await assetUpdateFixture();
  if (detectedProject) await verifyDetectedProject();
  if (copySource) await prepareCopySource(created);
  if (sharedLocal) await sharedLocalFixture();
  if (values["unlinked-files"]) {
    // Seed only this disposable profile, after the host has finished its own scans.
    const data = new DatabaseSync(join(trial, "library.sqlite"));
    try {
      const save = data.prepare("INSERT INTO local_files(path,filename,is_dir,size,scanned_at) VALUES(?,?,0,?,'fixture')");
      for (const filename of ["Sample_A.zip","Sample_B.zip"]) {
        const path = join(wardrobe,filename);
        const payload = archive([["Sample/Readme.txt",Buffer.from(filename)]]);
        await writeFile(path,payload,{flag:"wx"});
        assert.equal(save.run(path,filename,payload.length).changes,1);
      }
      console.log("未照合のファイル Sample_A.zip / Sample_B.zip");
    } finally { data.close(); }
  }
  if (values["missing-project"]) {
    const studio = studios.find(p=>p.number===21);
    const folder = join(root,"Projects",studio.name);
    assert.equal(dirname(folder),join(root,"Projects"));
    for (const dir of [root,dirname(folder),folder]) assert.ok((await lstat(dir)).isDirectory());
    // Only the generated project inside this run's new profile can move.
    const moved = join(root,"Projects","Moved-"+randomUUID());
    await rename(folder,moved);
    await session(true,async call=>{
      const {projects} = await call("projects");
      assert.equal(projects.find(p=>p.id===studio.id)?.state,"missing");
      assert.equal(projects.find(p=>p.id===studios.find(s=>s.number===22).id)?.state,"ok");
    });
    console.log("Studio21 はフォルダなし、Studio22 は正常");
  }
  if (historyOverview) await historyOverviewFixture();
  if (values["classification-batch"]) {
    const data = new DatabaseSync(join(trial, "library.sqlite"), {readOnly:true});
    let existing;
    try { existing = data.prepare("SELECT count(*) AS n FROM products").get().n; }
    finally { data.close(); }
    assert.ok(existing > 0);
    await seedUnclassified(root, 10000, existing);
    console.log("分類の実行・中止用に架空の未分類商品を 10000 件追加");
  }
  if (values["stale-source"]) {
    assert.ok(keep && sourceActions && !copySource && !archiveOnly);
    const index = join(root,"unity-index.sqlite");
    const stat = await lstat(index);
    assert.ok(stat.isFile() && stat.nlink===1);
    const {folder,file} = orbitEditions.find(e=>e.file.filename==="Orbit_01_Azure.zip");
    const path = join(wardrobe,folder,file.filename);
    const data = new DatabaseSync(index);
    try {
      const changed = data.prepare("UPDATE packages SET entry=? WHERE source_path=? AND entry=?")
        .run("Orbit/Azure_OLD.unitypackage",path,"Orbit/Azure_Cape.unitypackage");
      assert.equal(changed.changes,1);
    } finally { data.close(); }
    console.log("青空の索引にだけ Azure_OLD、実際の書庫には Azure_Cape");
  }
} finally {
  if (!keep) await rm(root,{recursive:true,force:true,maxRetries:4});
}
