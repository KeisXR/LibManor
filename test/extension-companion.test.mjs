import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {stageExtension} from '../scripts/stage-extension.mjs';
import {stageTrialExtension} from '../scripts/uno/trial-extension.mjs';
import {createRequire} from 'node:module';
import vm from 'node:vm';
import {webcrypto,createHmac} from 'node:crypto';
import test from 'node:test';
const require=createRequire(import.meta.url);
const extensionDir=fileURLToPath(new URL('../extension/',import.meta.url));
const helper=require('../extension/companion.js');
const shared=require('../extension/shared.js');
// The connection key the fake app hands out on POST /pair, and the pending-notification mark made from it.
const KEY='0123456789abcdef0123456789abcdef';
const OTHER_KEY='fedcba9876543210fedcba9876543210';
const CID=await shared.connectionId(webcrypto.subtle,KEY);
const OTHER_CID=await shared.connectionId(webcrypto.subtle,OTHER_KEY);
const PAIRED={extensionKey:KEY,connectionId:CID,extensionKeyObtained:true,pairingToken:''};
const UNPAIRED={extensionKey:'',connectionId:'',extensionKeyObtained:false,pairingToken:''};
const LEGACY={extensionKey:'',connectionId:'',extensionKeyObtained:false,pairingToken:'ABCD-2345'};
const proofFor=(key,nonceHex)=>createHmac('sha256',key).update(Buffer.concat([Buffer.from('vrclibman-extension-server-proof-v1'),Buffer.from(nonceHex,'hex')])).digest('hex');
const product={boothId:'123456',title:'テスト衣装',downloads:[{filename:'sample.zip',variation:'見本A用',downloadableId:'555555'}]};
const EXT='a'.repeat(32);
const page=(url='https://booth.pm/ja/items/123456')=>({id:EXT,url,tab:{id:1}});
const popup={id:EXT,url:`chrome-extension://${EXT}/popup.html`};
const offscreenPage={id:EXT,url:`chrome-extension://${EXT}/offscreen.html`};
function event(){const listeners=[];return {listeners,addListener(fn){listeners.push(fn);}};}
// Requests other than the periodic version check, which may interleave with retries.
const local=w=>w.sent.filter(row=>row.path!=='/health');
const HANDSHAKE=['/extension/hello','/pair'];

// Service worker under test with an in-memory browser. Local requests are answered by options.app.
function worker(initial={}, previousItems=[], options={}) {
  const data={...PAIRED,routeDownloads:true,...structuredClone(initial)};
  const session={...structuredClone(options.session||{})};
  const items=structuredClone(previousItems);const sent=[];const opened=[];const removed=[];const offscreenMessages=[];const savedFiles=[];const reloads=[];
  let online=options.online!==false;let httpStatus=200;let rejectId='';let offscreen=false;
  // The fake listener: a real VRCLibMan by default. options.hello: 404 | 'wrong'; options.pair: 404.
  let appKey=options.appKey||KEY;const all=[];
  const app=options.app||{};
  const changes=event();const erased=event();const messages=event();const filenames=event();const alarms=event();const startup=event();const installed=event();
  const area=(store)=>({async get(defaults){const base=typeof defaults==='string'?{[defaults]:undefined}:defaults;return {...base,...structuredClone(store)};},async set(values){Object.assign(store,structuredClone(values));}});
  const chrome={runtime:{id:EXT,onMessage:messages,onStartup:startup,onInstalled:installed,getManifest:()=>({key:"dev",version:'0.8.3'}),getURL:p=>`chrome-extension://${EXT}/${p}`,reload(){reloads.push(true);},
      async getContexts(){return offscreen?[{contextType:'OFFSCREEN_DOCUMENT'}]:[];},
      async sendMessage(message){offscreenMessages.push(message);if(!offscreen)throw new Error('Receiving end does not exist.');
        if(message.type==='blob-url')return {url:'blob:chrome-extension://test/1'};
        if(message.type==='status')return {active:options.offscreenActive||null};
        if(message.type==='walk-cancel')return {ok:true};
        if(message.type==='order-detail')return {value:{href:`https://accounts.booth.pm/orders/${message.orderId}`,detail:{orderId:message.orderId}}};
        return {ok:true};}},
    management:{async getSelf(){return {installType:"development"};}},
    offscreen:{async createDocument(){offscreen=true;},async closeDocument(){offscreen=false;}},
    storage:{local:area(data),session:area(session)},
    alarms:{onAlarm:alarms,create(){}},
    scripting:{async executeScript(){return [{result:[product]}];}},
    tabs:{async get(){return {id:1,url:options.tabUrl||'https://booth.pm/ja/items/123456'};},async sendMessage(tabId,message){if(options.tabReply&&message.type!=='extract-page')return options.tabReply(message);return {products:options.products||[product]};},
      async create(options){opened.push(options);if(app.wakeStartsApp)online=true;return {id:99};},async remove(id){removed.push(id);}},
    downloads:{onChanged:changes,onErased:erased,onDeterminingFilename:filenames,
      async search(q){return items.filter(row=>q.id!=null?row.id===q.id:row.url===q.url);},
      async download(options){if(options.url.startsWith('blob:')){savedFiles.push(options);return 900;}const id=items.length+1;const item={id,url:options.url,filename:`/Downloads/${options.filename}`,state:'in_progress',mime:'application/zip',fileSize:42};items.push(item);return id;}}
  };
  const context=vm.createContext({chrome,URL,AbortSignal,crypto:webcrypto,setTimeout:(fn,ms)=>setTimeout(fn,Math.min(ms,5)),clearTimeout,Date,
    async fetch(url,request){if(!online)throw new TypeError('Failed to fetch');const body=request.body ? JSON.parse(request.body) : {};const path=url.replace('http://127.0.0.1:17321','');
      all.push({url,path,body,options:request});
      if(path==='/extension/hello'){
        if(options.hello===404)return {ok:false,status:404,async json(){return {error:'偽の受信口の文'};}};
        const proof=options.hello==='wrong'?proofFor(OTHER_KEY,body.nonce):proofFor(appKey,body.nonce);
        return {ok:true,status:200,async json(){return {proof};}};
      }
      if(path==='/pair'){
        if(options.pair===404)return {ok:false,status:404,async json(){return {};}};
        const ok=request.headers.Authorization==='Bearer ABCD-2345';
        return {ok,status:ok?200:401,async json(){return ok?{key:appKey}:{error:'x'};}};
      }
      sent.push({url,path,body,options:request});
      const status=body.notificationId===rejectId?400:httpStatus;
      const reply=app[path]?app[path](body):{ok:true,products:[]};
      return {ok:status===200,status,async json(){return reply;}};}});
  const loadScript=name=>vm.runInContext(readFileSync(join(options.extensionDir??extensionDir,name),'utf8'),context);
  context.VrcLibManStorage=chrome.storage; // Test the worker above the storage boundary.
  context.importScripts=(...paths)=>{for(const p of paths)if(p!=='secure-storage.js')loadScript(p);};
  loadScript('background.js');
  return {data,session,items,erased,sent,all,opened,removed,offscreenMessages,savedFiles,reloads,context,chrome,
    offline(){online=false;},online(){online=true;},status(value){httpStatus=value;},reject(value){rejectId=value;},setAppKey(value){appKey=value;},
    async idle(){await vm.runInContext('serial',context);await vm.runInContext('jobSerial',context);},
    async message(message,sender=popup){return new Promise(resolve=>{const result=messages.listeners[0](message,sender,resolve);if(result!==true)resolve(undefined);});},
    async finish(index=0){items[index].state='complete';changes.listeners[0]({id:items[index].id,state:{current:'complete'}});await vm.runInContext('serial',context);},
    async retry(){alarms.listeners[0]({name:'retry-deliveries'});await vm.runInContext('serial',context);}
  };
}

test('a page download imports one product without opening a launch tab when the app is running', async()=>{
  const w=worker({routeDownloads:false});
  assert.equal((await w.message({type:'import-download',downloadableId:'555555'},page())).ok,true);
  assert.equal(w.opened.length,0);
  assert.deepEqual(w.sent.map(r=>r.path),['/health','/import-download']);
  assert.deepEqual(w.sent[1].body,product);
  assert.equal(w.items.length,0);
  for(const request of w.sent){assert.equal(request.options.credentials,'omit');assert.equal(request.options.headers.Cookie,undefined);assert.equal(request.options.headers['X-VRCLibMan-Extension-Version'],'0.8.3');assert.equal(request.options.method,'POST',`${request.path} is sent as POST so that Chrome adds Origin`);}
  assert.equal(await w.message({type:'import-download',downloadableId:'555555'},{...page(),url:'https://evil.example/'}),undefined);
});

test('a stopped app is woken with a visible launch tab, which closes once the app answers', async()=>{
  const w=worker({routeDownloads:false},[],{online:false,app:{wakeStartsApp:true}});
  assert.equal((await w.message({type:'import-download',downloadableId:'555555'},page())).ok,true);
  assert.deepEqual(structuredClone(w.opened),[{url:'vrclibman://import',active:true}]);
  assert.deepEqual(w.removed,[99]);
  assert.deepEqual(w.sent.map(r=>r.path),['/health','/import-download']);
});

test('the staged trial wakes only the trial, waits for consent and delivers one product through the authenticated receiver', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'LibManor-trial-wake-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const extensionDir=stageTrialExtension(dir);
  const open={type:'open-in-app',id:'123456'};
  for(const readyAfter of [0,12000,Infinity]){
    const w=worker({},[],{extensionDir,online:readyAfter===0});
    let waited=0;
    // Advance the worker's clock, without touching the real browser or timer queue.
    w.context.Date=class extends Date {static now(){return 1700000000000+waited;}};
    const timer=w.context.setTimeout;
    w.context.setTimeout=(fn,ms)=>{
      if(ms!==500)return timer(fn,ms);
      waited+=ms;
      if(waited>=readyAfter)w.online();
      queueMicrotask(fn);
    };
    const result=await w.message(open);
    assert.equal(waited,Math.min(readyAfter,30000));
    assert.deepEqual(structuredClone(w.opened),readyAfter===0?[]:[{url:'libmanor-trial://import',active:true}]);
    assert.deepEqual(w.removed,readyAfter===12000?[99]:[]);
    if(readyAfter===Infinity){
      assert.ok(result.error);
      assert.deepEqual(w.sent,[]);
    }else{
      assert.equal(result.ok,true);
      assert.deepEqual(w.sent.map(r=>r.path),readyAfter===0?['/library/open']:['/health','/library/open']);
      assert.deepEqual(w.sent.at(-1).body,{id:'123456'});
    }
  }
});

test('ambiguous file or missing pairing does not launch the app or import', async()=>{
  for (const [initial,id] of [[UNPAIRED,'555555'],[{},'999999']]) {
    const w=worker(initial);
    assert.ok((await w.message({type:'import-download',downloadableId:id},page())).error);
    assert.equal(w.opened.length,0);assert.equal(w.sent.length,0);
  }
});

test('registering a product from the library sends exactly that product', async()=>{
  const other={boothId:'234567',title:'別の商品'};
  const w=worker({},[],{products:[other,product],tabUrl:'https://accounts.booth.pm/library'});
  const sender=page('https://accounts.booth.pm/library');
  assert.equal((await w.message({type:'import-product',boothId:'234567'},sender)).ok,true);
  assert.deepEqual(w.sent.at(-1).body,other);
  assert.ok((await w.message({type:'import-product',boothId:'999999'},sender)).error);
});

test('strict BOOTH URLs, exact file mapping and short state marks',()=>{
  assert.equal(helper.downloadId('https://booth.pm/downloadables/555555'),'555555');
  for(const url of ['https://booth.pm.evil.test/downloadables/555555','https://booth.pm@evil.test/downloadables/555555','http://booth.pm/downloadables/555555','https://booth.pm:444/downloadables/555555'])assert.equal(helper.downloadId(url),'');
  assert.equal(helper.choose([product],'555555').file.variation,'見本A用');
  assert.equal(helper.choose([product,product],'555555'),null);
  assert.equal(helper.choose([product],'123456'),null);
  assert.deepEqual(helper.labels({registered:true,owned:false,filesKnown:true}),['登録のみ','保存記録なし']);
  assert.deepEqual(helper.labels({registered:true,owned:true,localRecorded:true}),['所持','保存記録あり']);
  assert.deepEqual(helper.labels(undefined),['未登録']);
  assert.deepEqual(helper.avatarNames({avatars:[{name:'A',viaBaseBody:false},{name:'B',viaBaseBody:true}]}),['A','B・共通素体']);
  assert.equal(helper.saved({savedFiles:['555555']},'555555'),true);
  assert.equal(helper.matches(undefined,'avatar-a'),true);
  assert.equal(helper.matches({avatars:[{id:'b'}]},'a'),false);
});

test('only an explicit file button starts one download, from our popup or our page button',async()=>{
  const w=worker();
  assert.equal(await w.message({type:'start-download',tabId:1,downloadableId:'555555'},{id:EXT,url:'https://evil.example/'}),undefined);
  assert.equal(w.items.length,0);
  assert.equal((await w.message({type:'start-download',tabId:1,downloadableId:'555555'})).ok,true);
  assert.equal(w.items.length,1);assert.equal(w.items[0].url,'https://booth.pm/downloadables/555555');
  assert.match(w.items[0].filename,/VRCLibMan\/123456\/sample.zip$/);
  assert.equal(w.data.downloadIntents[0].file.variation,'見本A用');
  assert.match((await w.message({type:'start-download',downloadableId:'555555'},page())).error,/すでに取得中/);
  const fromPage=worker();
  assert.equal((await fromPage.message({type:'start-download',downloadableId:'555555'},page())).ok,true);
  assert.equal(fromPage.items.length,1);
});

test('completion survives offline and worker restart, preserving exact variation and delivery ID',async()=>{
  const w=worker();await w.message({type:'start-download',tabId:1,downloadableId:'555555'});w.offline();await w.finish();
  assert.equal(w.data.pendingDeliveries.length,1);assert.equal(w.data.downloadIntents.length,0);
  assert.equal(w.data.downloadLog[0].state,'pending');
  const id=w.data.pendingDeliveries[0].id;
  const restarted=worker(w.data,w.items);await restarted.retry();
  assert.equal(restarted.data.pendingDeliveries.length,0);
  assert.deepEqual(local(restarted).map(r=>r.path),['/import','/download-finished']);
  assert.equal(local(restarted)[1].body.variation,'見本A用');
  assert.equal(local(restarted)[1].body.notificationId,id);
  assert.equal(restarted.data.downloadLog[0].state,'done');
  for(const request of restarted.sent){assert.equal(request.options.credentials,'omit');assert.equal(request.options.headers.Cookie,undefined);}
});
test('the packaged LibManor worker resumes a paired legacy delivery exactly once',async t=>{
  const work=mkdtempSync(join(tmpdir(),'libmanor-delivery-'));
  t.after(()=>rmSync(work,{recursive:true,force:true}));
  const dest=join(work,'extension');
  stageExtension({source:extensionDir,dest,channel:'libmanor'});
  const legacy=worker();
  await legacy.message({type:'start-download',tabId:1,downloadableId:'555555'});
  legacy.offline();
  await legacy.finish();
  const {id}=legacy.data.pendingDeliveries[0];
  const next=worker(legacy.data,legacy.items,{extensionDir:dest});
  await next.retry();
  await next.retry();
  assert.equal(next.data.connectionId,CID);
  assert.equal(next.data.pendingDeliveries.length,0);
  assert.ok(next.all.some(r=>r.path==='/extension/hello'));
  assert.ok(!next.all.some(r=>r.path==='/pair'));
  assert.deepEqual(local(next).map(r=>r.path),['/import','/download-finished']);
  for(const request of local(next))assert.equal(request.options.headers.Authorization,'Bearer '+KEY);
  assert.equal(local(next)[1].body.notificationId,id);
});
test('non-2xx replies keep notification pending and token changes do not send to another pairing',async()=>{
  const w=worker();await w.message({type:'start-download',tabId:1,downloadableId:'555555'});w.status(400);await w.finish();
  assert.equal(w.data.pendingDeliveries.length,1);w.status(200);w.setAppKey(OTHER_KEY);Object.assign(w.data,{extensionKey:OTHER_KEY,connectionId:OTHER_CID});const count=local(w).length;await w.retry();
  assert.equal(local(w).length,count);assert.equal(w.data.pendingDeliveries.length,1);
});
test('one rejected notification does not block later deliveries',async()=>{
  const entries=['bad','good'].map(id=>({id,token:CID,notice:{notificationId:id}}));
  const w=worker({pendingDeliveries:entries});w.reject('bad');await w.retry();
  assert.deepEqual(w.data.pendingDeliveries.map(row=>row.id),['bad']);
  assert.deepEqual(local(w).map(row=>row.body.notificationId),['bad','good']);
  assert.match(w.data.deliveryError,/400/);
});
test('a stale delivery warning clears on the next retry once nothing is waiting',async()=>{
  const w=worker({deliveryError:'取得が中断しました。ブラウザのダウンロード画面で再開してください。'});await w.retry();
  assert.equal(w.data.deliveryError,'');
});
test('reconcile recovers complete downloads after shutdown before the completion event',async()=>{
  const w=worker();await w.message({type:'start-download',tabId:1,downloadableId:'555555'});w.items[0].state='complete';
  const restarted=worker(w.data,w.items);await restarted.retry();
  assert.equal(restarted.data.downloadIntents.length,0);assert.equal(local(restarted)[1].body.variation,'見本A用');
});
test('HTML login responses are not registered as asset files',async()=>{
  const w=worker();await w.message({type:'start-download',tabId:1,downloadableId:'555555'});w.items[0].mime='text/html';await w.finish();
  assert.equal(w.sent.length,0);assert.equal(w.data.pendingDeliveries?.length || 0,0);assert.equal(w.data.deliveryError || '','');
  assert.equal(w.data.downloadLog[0].state,'error');assert.match(w.data.downloadLog[0].message,/ログイン画面などが届きました/);
});
test('status queries come from our BOOTH page or our own pages, and the token never goes to the page',async()=>{
  const w=worker({},[],{app:{'/product-status':()=>({products:[{boothId:'123456',registered:true}]})}});
  const answer=await w.message({type:'product-status',ids:['123456']},page());
  assert.equal(answer.products.length,1);
  assert.equal(JSON.stringify(answer).includes('ABCD'),false);
  assert.equal(await w.message({type:'product-status',ids:['123456']},{...page(),url:'https://booth.pm.evil.test/'}),undefined);
  assert.equal((await w.message({type:'product-status',ids:['123456']})).products.length,1);
  const state=await w.message({type:'page-state'},page());
  assert.deepEqual(structuredClone(state),{paired:true,routeDownloads:true,showBadges:true,autoPurchase:false});
});

test('duplicate complete events keep one stable receipt even after successful delivery',async()=>{
  const w=worker();await w.message({type:'start-download',tabId:1,downloadableId:'555555'});await w.finish();
  const first=w.sent.find(row=>row.path==='/download-finished').body.notificationId;
  await w.finish();
  const notices=w.sent.filter(row=>row.path==='/download-finished');
  assert.equal(notices[1].body.notificationId,first);
});

test('two enabled extensions can both suggest a filename and report the same browser download under separate receipt IDs',async()=>{
  const item={id:42,url:'https://booth.pm/downloadables/555555',filename:'/Downloads/sample.zip',state:'in_progress',mime:'application/zip'};
  const receipts=[];
  for(const id of ['ljogdbanapchdibbojckfaifjceffigj','gngehcinnoepbclfdenmnicbdbhpchol']){
    const w=worker();
    w.chrome.runtime.id=id;
    await w.message({type:'remember-download',downloadableId:'555555'},{...page(),id});
    const decision=await new Promise(resolve=>w.chrome.downloads.onDeterminingFilename.listeners[0](item,resolve));
    await w.idle();
    assert.equal(decision.filename,'VRCLibMan/123456/sample.zip');
    assert.equal(w.items.length,0,'neither observer starts a second download');
    w.items.push({...item,filename:`/Downloads/${decision.filename}`});
    await w.finish();
    const notices=w.sent.filter(row=>row.path==='/download-finished');
    assert.equal(notices.length,1);
    receipts.push(notices[0].body.notificationId);
  }
  assert.notEqual(receipts[0],receipts[1],'the receiver cannot deduplicate different profiles by notification ID');
});

test('native user click mapping follows filename determination without starting another download',async()=>{
  const w=worker();
  await w.message({type:'remember-download',downloadableId:'555555'},page());
  assert.equal(w.items.length,0);
  const item={id:42,url:'https://booth.pm/downloadables/555555',filename:'/Downloads/sample.zip',state:'in_progress',mime:'application/zip'};
  let decision;
  await new Promise(resolve=>w.chrome.downloads.onDeterminingFilename.listeners[0](item,result=>{decision=result;resolve();}));
  await w.idle();
  assert.equal(decision.filename,'VRCLibMan/123456/sample.zip');
  w.items.push({...item,filename:`/Downloads/${decision.filename}`});
  await w.finish();
  assert.equal(w.sent[1].body.variation,'見本A用');
});

test('page notes from the content script reach the worker and title unmatched routed downloads',async()=>{
  const w=worker();
  await w.message({type:'page-notes',notes:[{boothId:'123456',title:'メモの題',isFree:true},{boothId:'../1',title:'x'}]},page());
  await w.idle();
  assert.deepEqual(w.session.pageNotes.map(note=>note.boothId),['123456']);
  w.items.push({id:7,url:'https://booth.pm/downloadables/777777',referrer:'https://booth.pm/ja/items/123456',filename:'/Downloads/VRCLibMan/123456/free.zip',state:'complete',mime:'application/zip',fileSize:10});
  await w.finish(0);
  const notice=w.sent.find(row=>row.path==='/download-finished').body;
  assert.equal(notice.title,'メモの題');
  assert.equal(notice.isFree,true);
});

test('canceled downloads release their mapping so the user can retry explicitly',async()=>{
  const w=worker();await w.message({type:'start-download',tabId:1,downloadableId:'555555'});
  w.items[0].state='interrupted';w.items[0].canResume=false;await w.retry();
  assert.equal(w.data.downloadIntents.length,0);assert.equal(w.sent.filter(row=>row.path!=='/health').length,0);
  assert.equal(w.data.downloadLog[0].state,'error');assert.match(w.data.downloadLog[0].message,/取得が中止されました/);
  assert.equal(w.data.deliveryError || '','');
  assert.equal((await w.message({type:'start-download',tabId:1,downloadableId:'555555'})).ok,true);
  assert.equal(w.items.length,2);
});
test('resumable interruptions retain correlation without an automatic redownload',async()=>{
  const w=worker();await w.message({type:'start-download',tabId:1,downloadableId:'555555'});
  w.items[0].state='interrupted';w.items[0].canResume=true;await w.retry();
  assert.equal(w.data.downloadIntents.length,1);assert.equal(w.items.length,1);assert.equal(w.sent.filter(row=>row.path!=='/health').length,0);
  assert.equal(w.data.deliveryError || '','',"the in-progress row reports the interruption; no warning that outlives it");
  await w.finish();assert.equal(w.sent.find(row=>row.path==='/download-finished').body.variation,'見本A用');
});

const checkout={type:'checkout',href:'https://checkout.booth.pm/orders/90000003',orderId:'90000003',products:[{boothId:'123456',title:'見本の衣装',shop:'見本の店'},{boothId:'abc',title:'壊れた商品'}]};
const checkoutPage={id:EXT,url:'https://checkout.booth.pm/orders/90000003',tab:{id:2}};

test('a checkout page sends only page-extracted data once without starting extra authenticated reads',async()=>{
  const w=worker({autoPurchase:true},[],{app:{'/purchases/checkout':()=>({recorded:true,registered:1,needsDetail:true})}});
  await w.chrome.offscreen.createDocument();
  await w.message(checkout,checkoutPage);
  const posted=w.sent.find(row=>row.path==='/purchases/checkout');
  assert.deepEqual(posted.body.products.map(row=>row.boothId),['123456']);
  assert.equal(posted.body.orderId,'90000003');
  await new Promise(r=>setTimeout(r,20));
  assert.equal(w.offscreenMessages.some(m=>m.type==='order-detail'||m.type==='fetch-purchased-files'),false,'checkout must not trigger automatic authenticated reads');
  assert.equal(w.sent.some(row=>row.path==='/purchases/detail'),false);
  assert.equal(w.data.pendingDeliveries.length,0);
  const count=w.sent.length;
  await w.message(checkout,checkoutPage);
  assert.equal(w.sent.length,count,'the same order is not sent twice');
});

test('a checkout waits for the app and is not read when automatic registration is off or the page does not match',async()=>{
  const w=worker({autoPurchase:true},[],{online:false});
  await w.message(checkout,checkoutPage);
  assert.equal(w.data.pendingDeliveries[0].kind,'checkout');
  w.online();await w.retry();
  assert.equal(w.data.pendingDeliveries.length,0);
  const off=worker({autoPurchase:false});
  await off.message(checkout,checkoutPage);
  assert.equal(off.sent.length,0);
  const elsewhere=worker({autoPurchase:true});
  assert.equal((await elsewhere.message(checkout,{...checkoutPage,url:'https://checkout.booth.pm/orders/90000004'})).ok,false);
  assert.equal((await elsewhere.message({...checkout,href:'https://booth.pm/orders/90000003'},{...checkoutPage,url:'https://booth.pm/orders/90000003'})).ok,false);
  assert.equal(elsewhere.sent.length,0);
});

test('an order history page the user opened is passed on once, only while registration is on',async()=>{
  const w=worker({autoPurchase:true});
  const sender={id:EXT,url:'https://accounts.booth.pm/orders?page=2',tab:{id:3}};
  await w.message({type:'orders-page',kind:'list',href:'https://accounts.booth.pm/orders?page=2',orders:[{orderId:'90000001',state:'confirmed',orderedAt:null,title:''}]},sender);
  assert.equal(w.sent.at(-1).path,'/purchases/list');
  assert.equal(w.sent.at(-1).body.passive,true);
  assert.deepEqual(w.sent.at(-1).body.orders,[{orderId:'90000001',state:'confirmed',orderedAt:null,title:''}]);
  const off=worker({autoPurchase:false});
  await off.message({type:'orders-page',kind:'list',href:'https://accounts.booth.pm/orders',orders:[]},{...sender,url:'https://accounts.booth.pm/orders'});
  assert.equal(off.sent.length,0);
});

test('an order history page is relayed only from the orders pages, with checked and bounded values',async()=>{
  const list={type:'orders-page',kind:'list',href:'https://accounts.booth.pm/orders',orders:[
    {orderId:'90000001',state:'confirmed',orderedAt:'2026-11-02T09:30:20+09:00',title:'あ'.repeat(5000),extra:'x'},
    {orderId:'../1',state:'confirmed',orderedAt:null,title:'不正な番号'},
    {orderId:'90000002',state:'gift-for-attacker',orderedAt:null,title:'知らない状態'},
    {orderId:'90000003',state:'cancelled',orderedAt:'not a date',title:42},
    ...Array.from({length:300},(_,i)=>({orderId:String(91000000+i),state:'pending',orderedAt:null,title:''})),
  ]};
  const w=worker({autoPurchase:true});
  const sender={id:EXT,url:'https://accounts.booth.pm/orders',tab:{id:3}};
  assert.equal((await w.message(list,sender)).ok,true);
  const sent=w.sent.filter(row=>row.path==='/purchases/list');
  assert.equal(sent.length,1);
  assert.equal(sent[0].body.passive,true);
  const orders=sent[0].body.orders;
  assert.ok(orders.length<=100,'the count is capped');
  assert.deepEqual(orders[0],{orderId:'90000001',state:'confirmed',orderedAt:'2026-11-02T09:30:20+09:00',title:'あ'.repeat(1000)});
  assert.deepEqual(orders[1],{orderId:'90000003',state:'cancelled',orderedAt:null,title:''});
  assert.equal(orders.some(order=>order.orderId==='../1'||order.orderId==='90000002'),false);

  // Other pages, other hosts and a sender that is not the page named are not relayed.
  for (const [href,url] of [
    ['https://booth.pm/orders','https://booth.pm/orders'],
    ['https://accounts.booth.pm/library','https://accounts.booth.pm/library'],
    ['https://accounts.booth.pm/orders/90000001','https://accounts.booth.pm/orders/90000001'],
    ['https://accounts.booth.pm/orders','https://accounts.booth.pm/orders/90000002'],
    ['https://accounts.booth.pm.evil.test/orders','https://accounts.booth.pm.evil.test/orders'],
  ]) {
    const other=worker({autoPurchase:true});
    const answer=await other.message({...list,href},{...sender,url});
    assert.notEqual(answer?.ok,true,href);
    assert.equal(other.sent.filter(row=>row.path.startsWith('/purchases/')).length,0,href);
  }

  const detailPage={id:EXT,url:'https://accounts.booth.pm/orders/90000001',tab:{id:4}};
  const detail={type:'orders-page',kind:'detail',href:'https://accounts.booth.pm/orders/90000001',detail:{
    orderId:'90000001',state:'confirmed',orderedAt:'2026-11-02T09:30:20+09:00',totalYen:-5,gift:'yes',address:'送ってはいけない',
    items:[
      {boothId:'1234567',name:'見本',shop:'店',priceYen:2000,boostYen:Number.NaN,quantity:1,downloadUrl:'https://evil.example/'},
      {boothId:'x',name:'不正な商品',shop:'',priceYen:1,boostYen:null,quantity:1},
      {boothId:'7654321',name:'',shop:'',priceYen:1,boostYen:null,quantity:1},
      {boothId:'7654322',name:'個数が変',shop:'',priceYen:1.5,boostYen:Infinity,quantity:0},
    ],
  }};
  const d=worker({autoPurchase:true});
  assert.equal((await d.message(detail,detailPage)).ok,true);
  const posted=d.sent.find(row=>row.path==='/purchases/detail').body;
  assert.equal(posted.href,'https://accounts.booth.pm/orders/90000001');
  assert.deepEqual(posted.detail,{orderId:'90000001',state:'confirmed',orderedAt:'2026-11-02T09:30:20+09:00',totalYen:null,gift:false,items:[
    {boothId:'1234567',name:'見本',shop:'店',priceYen:2000,boostYen:null,quantity:1},
    {boothId:'7654322',name:'個数が変',shop:'',priceYen:null,boostYen:null,quantity:1},
  ]});
  // A detail whose order number is not the page's own is dropped.
  const mismatch=worker({autoPurchase:true});
  await mismatch.message({...detail,detail:{...detail.detail,orderId:'90000009'}},detailPage);
  assert.equal(mismatch.sent.filter(row=>row.path.startsWith('/purchases/')).length,0);
  const listAsDetail=worker({autoPurchase:true});
  await listAsDetail.message({...detail,href:'https://accounts.booth.pm/orders'},{...detailPage,url:'https://accounts.booth.pm/orders'});
  assert.equal(listAsDetail.sent.filter(row=>row.path.startsWith('/purchases/')).length,0);
});

test('a BOOTH page gets only the per-product marks it draws, for checked product IDs',async()=>{
  const reply={products:[{boothId:'123456',registered:true,owned:true,localRecorded:false,filesKnown:true,savedFiles:['555555','../x'],
    avatars:[{id:'a1',name:'見本アバター',viaBaseBody:true,path:'C:/secret'}],title:'返してはいけない題',localPath:'C:/Users/secret/file.zip'}],note:'返さない'};
  const w=worker({},[],{app:{'/product-status':()=>reply}});
  const ids=['123456','../1','abc',123457,...Array.from({length:200},(_,i)=>String(200000+i))];
  const answer=await w.message({type:'product-status',ids},page());
  const asked=w.sent.find(row=>row.path==='/product-status').body.ids;
  assert.ok(asked.length<=100);
  assert.ok(asked.every(id=>/^\d{4,12}$/.test(id)));
  assert.deepEqual(asked.slice(0,2),['123456','123457']);
  assert.deepEqual(structuredClone(answer),{products:[{boothId:'123456',registered:true,owned:true,localRecorded:false,filesKnown:true,
    avatars:[{id:'a1',name:'見本アバター',viaBaseBody:true}],savedFiles:['555555']}]});
  // Nothing valid to ask: the app is not asked.
  const none=worker({},[],{app:{'/product-status':()=>reply}});
  assert.deepEqual(structuredClone(await none.message({type:'product-status',ids:['x','../1']},page())),{products:[]});
  assert.equal(none.sent.some(row=>row.path==='/product-status'),false);
  // The extension's own pages still get the whole answer.
  const own=worker({},[],{app:{'/product-status':()=>reply}});
  assert.equal((await own.message({type:'product-status',ids:['123456']})).products[0].title,'返してはいけない題');
});

test('a file from another site saved in a folder named like ours is not reported to the app',async()=>{
  const w=worker();
  w.items.push({id:9,url:'https://evil.example/items/5058077/pack.zip',referrer:'https://evil.example/',filename:'/Downloads/VRCLibMan/5058077/pack.zip',state:'complete',mime:'application/zip',fileSize:10});
  await w.finish(0);
  assert.equal(w.sent.some(row=>row.path==='/download-finished'),false);
  assert.equal(w.data.pendingDeliveries?.length||0,0);
});

test('a new-purchase job asks for known IDs, hands the walk to the offscreen document and delivers the result',async()=>{
  const w=worker({},[],{app:{'/known-ids':()=>({ids:['9001']}),'/import':(body)=>({inserted:body.products.length,updated:0,unchanged:0})}});
  const started=await w.message({type:'job-start',kind:'library-new'});
  assert.equal(started.ok,true);
  const walk=w.offscreenMessages.find(m=>m.type==='walk');
  assert.equal(walk.target,'offscreen');
  assert.deepEqual(walk.job.knownIds,['9001']);
  assert.equal(walk.job.token,undefined,'library walks do not carry the code');
  assert.equal(w.session.job.state,'running');
  await w.message({type:'walk-progress',id:started.id,line:'購入ライブラリ 2 / 3 ページ',current:2,total:3,count:4},offscreenPage);
  assert.equal(w.session.job.current,2);
  await w.message({type:'walk-result',id:started.id,kind:'library-new',products:[{boothId:'9003',title:'新しい服'}],pages:3,stopped:true,complete:false},offscreenPage);
  await w.idle();
  const imported=w.sent.find(row=>row.path==='/import').body;
  assert.equal(imported.source,'library-update');
  assert.equal(imported.complete,undefined);
  assert.equal(w.session.job.state,'done');
  assert.match(w.session.job.line,/追加 1 件.*3 ページを確認.*前に取り込んだ商品まで来たので、そこで止めました/);
  assert.equal(w.data.importHistory[0].kind,'library-new');
  await w.message({type:'walk-progress',id:started.id,line:'遅れて届いた進み具合'},offscreenPage);
  assert.equal(w.session.job.state,'done','a late progress note never revives a finished job');
  assert.equal(await w.message({type:'walk-result',id:started.id,kind:'library',products:[]},page()),undefined,'only the offscreen document reports results');
});

test('a finished full library walk is sent as a complete file list; without pairing it is saved as JSON',async()=>{
  const w=worker();
  const started=await w.message({type:'job-start',kind:'library'});
  await w.message({type:'walk-result',id:started.id,kind:'library',products:[{boothId:'9003'}],pages:5,complete:true},offscreenPage);
  const imported=w.sent.find(row=>row.path==='/import').body;
  assert.equal(imported.complete,true);
  assert.equal(imported.source,'library');
  // 「アプリで開く」 sends one product ID and nothing else.
  assert.equal((await w.message({type:'open-in-app',id:'123456',route:'#/settings'})).ok,true);
  assert.deepEqual(w.sent.at(-1).path+JSON.stringify(w.sent.at(-1).body),'/library/open{"id":"123456"}');
  const unpaired=worker(UNPAIRED);
  const job=await unpaired.message({type:'job-start',kind:'library'});
  await unpaired.message({type:'walk-result',id:job.id,kind:'library',products:[{boothId:'9003'}],pages:1,complete:true},offscreenPage);
  assert.equal(unpaired.sent.length,0);
  assert.equal(unpaired.savedFiles[0].saveAs,true);
  assert.match(unpaired.savedFiles[0].filename,/^vrclibman-booth-.*\.json$/);
  assert.match(unpaired.session.job.line,/商品情報をファイルに保存しました/);
});

test('a purchase-history job needs the app, relays the walker\'s requests itself and records the summary',async()=>{
  const w=worker({},[],{app:{'/purchases/state':()=>({complete:true})}});
  const started=await w.message({type:'job-start',kind:'purchases'});
  const walk=w.offscreenMessages.find(m=>m.type==='walk');
  assert.equal(walk.job.complete,true);
  assert.equal(walk.job.app,true);
  assert.equal(walk.job.token,undefined);
  assert.equal(JSON.stringify(walk).includes(KEY),false,'the offscreen document never gets the key');
  // The walker's app requests come back to the worker, only for this running purchase walk and its four routes.
  const relayed=await w.message({type:'walk-app',id:started.id,path:'/purchases/pending'},offscreenPage);
  assert.equal(relayed.ok,true);
  assert.equal(w.sent.at(-1).path,'/purchases/pending');
  assert.equal(w.sent.at(-1).options.headers.Authorization,`Bearer ${KEY}`);
  assert.match((await w.message({type:'walk-app',id:started.id,path:'/library/open',body:{id:'1'}},offscreenPage)).error,/対応していません/);
  assert.match((await w.message({type:'walk-app',id:'other',path:'/purchases/pending'},offscreenPage)).error,/対応していません/);
  assert.equal(await w.message({type:'walk-app',id:started.id,path:'/purchases/pending'},popup),undefined);
  await w.message({type:'walk-result',id:started.id,kind:'purchases',purchases:{pages:2,added:3,details:3,notice:''}},offscreenPage);
  assert.equal(w.session.job.state,'done');
  assert.match(w.session.job.line,/購入履歴 2 ページ、新しい注文 3 件、詳細 3 件/);
  // 「アプリで開く」 sends one product ID and nothing else.
  assert.equal((await w.message({type:'open-in-app',id:'123456',route:'#/settings'})).ok,true);
  assert.deepEqual(w.sent.at(-1).path+JSON.stringify(w.sent.at(-1).body),'/library/open{"id":"123456"}');
  const unpaired=worker(UNPAIRED);
  assert.match((await unpaired.message({type:'job-start',kind:'purchases'})).error,/ペアリング/);
  assert.equal(unpaired.session.job.state,'error');
});

test('cancel reaches the walker, and a job left running without a walker is closed as interrupted',async()=>{
  const w=worker();
  const started=await w.message({type:'job-start',kind:'library'});
  await w.message({type:'job-cancel'});
  assert.ok(w.offscreenMessages.some(m=>m.type==='walk-cancel'&&m.id===started.id));
  const stale={id:'old',kind:'library',label:'x',state:'running',line:'',current:0,total:0,count:0,startedAt:new Date(Date.now()-60000).toISOString()};
  const restarted=worker({},[],{session:{job:stale}});
  await restarted.message({type:'connection'});
  await restarted.idle();
  for(let i=0;i<20&&restarted.session.job.state==='running';i++)await new Promise(r=>setTimeout(r,5));
  assert.equal(restarted.session.job.state,'error');
  assert.match(restarted.session.job.line,/中断/);
});


const settle=async()=>{for(let i=0;i<30;i++)await new Promise(r=>setTimeout(r,2));};

test('the extension reloads itself once into a newer version the app placed, and stops if the reload changed nothing',async()=>{
  const app={'/health':()=>({ok:true,extension:'0.9.0'})};
  const w=worker({},[],{app});
  await w.retry();await settle();
  assert.equal(w.reloads.length,1);
  assert.equal(w.data.reloadedFor,'0.9.0');
  // Still 0.8.3 after the reload: the extension is loaded from another folder.
  const again=worker({...w.data,lastVersionCheck:0},[],{app});
  await again.retry();await settle();
  assert.equal(again.reloads.length,0,'no reload loop');
  assert.deepEqual(structuredClone(again.data.extensionUpdate),{version:'0.9.0',stuck:true});
  const checked=again.sent.filter(row=>row.path==='/health').length;
  await again.retry();await settle();
  assert.equal(again.sent.filter(row=>row.path==='/health').length,checked,'the app is asked at most every ten minutes');
});

test('a running walk delays the reload, and opening the popup only offers it',async()=>{
  const app={'/health':()=>({ok:true,extension:'0.9.0'})};
  const running={id:'job',kind:'library',label:'x',state:'running',line:'',current:0,total:0,count:0,startedAt:new Date().toISOString()};
  const busy=worker({},[],{app,session:{job:running},offscreenActive:'job'});
  await busy.retry();await settle();
  assert.equal(busy.reloads.length,0);
  assert.deepEqual(structuredClone(busy.data.extensionUpdate),{version:'0.9.0',stuck:false});
  assert.match((await busy.message({type:'reload-extension'})).error,/読み込みが終わってから/);
  const idle=worker({},[],{app});
  await idle.message({type:'connection'});
  assert.equal(idle.reloads.length,0,'opening the popup does not close it by reloading');
  assert.equal(idle.data.extensionUpdate.version,'0.9.0');
  await idle.message({type:'reload-extension'});
  assert.equal(idle.reloads.length,1);
});

test('the same or an older version in the app folder never reloads the extension',async()=>{
  for(const extension of ['0.8.3','0.8.2',null,'1.0.0-beta']){
    const w=worker({extensionUpdate:{version:'0.9.0',stuck:true}},[],{app:{'/health':()=>({ok:true,extension})}});
    await w.retry();await settle();
    assert.equal(w.reloads.length,0,String(extension));
    assert.equal(w.data.extensionUpdate,null);
  }
});

test('the side panel library is answered to the extension\'s own pages only, never to a BOOTH page', async()=>{
  const w=worker({},[],{app:{
    '/library/avatars':()=>({avatars:[{id:'a',displayName:'見本A',thumbnailId:null,itemCount:1}],assetCount:1,worldCount:0}),
    '/library/items':body=>({sections:[{key:'outfit',label:'衣装',items:[{boothId:'123456',title:body.avatar||body.kind,shop:'店'}]}]}),
    '/library/product':body=>({boothId:body.id,historyRead:true,orderCount:0,orders:[],edition:null})}});
  for(const message of [{type:'library-avatars'},{type:'library-items',avatar:'a'},{type:'library-product',id:'123456'},{type:'open-in-app',id:'123456'}]){
    assert.equal(await w.message(message,page()),undefined,`${message.type} is not answered to a BOOTH page`);
  }
  assert.equal(w.sent.some(row=>row.path.startsWith('/library/')),false);
  assert.equal((await w.message({type:'library-avatars'})).avatars[0].displayName,'見本A');
  assert.equal((await w.message({type:'library-items',avatar:'a'})).sections[0].items[0].title,'a');
  // Anything but an avatar asks for a kind, and only the two the app knows.
  assert.equal((await w.message({type:'library-items',kind:'world'})).sections[0].items[0].title,'world');
  assert.equal((await w.message({type:'library-items',kind:'../x'})).sections[0].items[0].title,'asset');
  assert.equal((await w.message({type:'library-product',id:123456})).boothId,'123456');
  const sent=w.sent.filter(row=>row.path.startsWith('/library/'));
  assert.deepEqual(sent.map(row=>row.body),[{},{avatar:'a'},{kind:'world'},{kind:'asset'},{id:'123456'}]);
  for(const request of sent){assert.equal(request.options.method,'POST');assert.equal(request.options.credentials,'omit');assert.equal(request.options.headers.Authorization,`Bearer ${KEY}`);}
  // 「アプリで開く」 sends one product ID and nothing else.
  assert.equal((await w.message({type:'open-in-app',id:'123456',route:'#/settings'})).ok,true);
  assert.deepEqual(w.sent.at(-1).path+JSON.stringify(w.sent.at(-1).body),'/library/open{"id":"123456"}');
  const unpaired=worker(UNPAIRED);
  assert.match((await unpaired.message({type:'library-avatars'})).error,/接続を設定/);
  assert.equal(unpaired.sent.some(row=>row.path.startsWith('/library/')),false);
});

test('an app that refuses a delivery (4xx) is not retried every minute; the side panel can resend or dismiss it',async()=>{
  const entries=['bad','good'].map(id=>({id,token:CID,notice:{notificationId:id,filename:`${id}.zip`}}));
  const w=worker({pendingDeliveries:entries,downloadLog:[{id:'bad',state:'pending'}]});w.reject('bad');await w.retry();
  assert.deepEqual(w.data.pendingDeliveries.map(row=>row.id),['bad']);
  assert.match(w.data.pendingDeliveries[0].permanentError,/400/);
  const count=local(w).length;
  await w.retry();
  assert.equal(local(w).length,count,'the alarm leaves a refused delivery alone');
  // 本人の「再送」は送る。直れば消える。
  w.reject('');
  assert.equal((await w.message({type:'retry-delivery',id:'bad'})).ok,true);
  assert.equal(w.data.pendingDeliveries.length,0);
  // 認証や回数制限の失敗は、自動の送り直しを続ける。
  for(const status of [401,408,429,500]){
    const t=worker({pendingDeliveries:[{id:'x',token:CID,notice:{notificationId:'x'}}]});t.status(status);await t.retry();
    assert.equal(t.data.pendingDeliveries[0].permanentError,undefined,String(status));
  }
  const d=worker({pendingDeliveries:[{id:'bad',token:CID,permanentError:'x',notice:{notificationId:'bad'}}],downloadLog:[{id:'bad',state:'pending'}]});
  assert.equal((await d.message({type:'dismiss-delivery',id:'bad'})).ok,true);
  assert.equal(d.data.pendingDeliveries.length,0);
  assert.equal(local(d).length,0,'dismissing sends nothing');
  assert.equal(d.data.downloadLog[0].state,'error');
  assert.equal(await d.message({type:'dismiss-delivery',id:'bad'},page()),undefined,'BOOTH pages cannot dismiss');
});

test('stale download records are cleaned: unbound after 5 minutes, gone or finished downloads, and erased ones',async()=>{
  const old=new Date(Date.now()-6*60*1000).toISOString();
  const fresh=new Date().toISOString();
  const intent=(id,extra)=>({id,token:CID,product:{boothId:'123456'},file:{downloadableId:id,filename:`${id}.zip`},url:`https://booth.pm/downloadables/${id}`,...extra});
  const w=worker({downloadIntents:[
    intent('100001',{startedAt:old}),
    intent('100002',{startedAt:fresh}),
    intent('100003',{startedAt:fresh,downloadId:9}),
    intent('100004',{startedAt:fresh,downloadId:1}),
    intent('100005',{startedAt:fresh,downloadId:2}),
  ]},[{id:1,url:'https://booth.pm/downloadables/100004',state:'in_progress'},{id:2,url:'https://booth.pm/downloadables/100005',state:'interrupted',canResume:true}]);
  await w.retry();
  assert.deepEqual(w.data.downloadIntents.map(row=>row.id),['100002','100004','100005'],'an unbound old record and a download missing from the browser go; running and resumable ones stay');
  w.erased.listeners[0](1);await w.idle();
  assert.deepEqual(w.data.downloadIntents.map(row=>row.id),['100002','100005']);
  // 片付けたあとは、同じファイルをまた取得できる。
  const again=worker({downloadIntents:[intent('555555',{startedAt:old})]});
  assert.equal((await again.message({type:'start-download',tabId:1,downloadableId:'555555'})).ok,true);
});

test('「この購入を登録」 sends the open checkout page once by hand, even with automatic registration off',async()=>{
  const reply={href:'https://checkout.booth.pm/orders/90000003/',orderId:'90000003',products:[{boothId:'123456',title:'見本の衣装',shop:'見本の店'}]};
  const w=worker({autoPurchase:false},[],{tabUrl:'https://checkout.booth.pm/orders/90000003/',tabReply:(m)=>m.type==='manual-checkout'?reply:undefined,app:{'/purchases/checkout':()=>({registered:1})}});
  const result=await w.message({type:'manual-checkout',tabId:1});
  assert.equal(result.ok,true);
  const posted=w.sent.find(row=>row.path==='/purchases/checkout').body;
  assert.equal(posted.orderId,'90000003');
  assert.deepEqual(posted.products.map(row=>row.boothId),['123456']);
  assert.equal(w.data.importHistory[0].kind,'manual-checkout');
  assert.deepEqual(w.data.checkoutSeen,['90000003']);
  const other=worker({},[],{tabUrl:'https://booth.pm/ja/items/123456',tabReply:()=>reply});
  assert.match((await other.message({type:'manual-checkout',tabId:1})).error,/購入完了ページ/);
  const mismatch=worker({},[],{tabUrl:'https://checkout.booth.pm/orders/90000004',tabReply:()=>reply});
  assert.ok((await mismatch.message({type:'manual-checkout',tabId:1})).error);
  assert.equal(mismatch.sent.filter(row=>row.path==='/purchases/checkout').length,0);
  assert.equal(await w.message({type:'manual-checkout',tabId:1},page()),undefined,'only our own pages may ask');
});

test('「この注文だけを送る」 sends the open order detail and the downloadable products on it, never for a sent gift',async()=>{
  const href='https://accounts.booth.pm/orders/90000003';
  const withFiles={boothId:'123456',title:'見本の衣装',downloads:[{filename:'a.zip',downloadableId:'555555',variation:''}]};
  const noFiles={boothId:'234567',title:'見本の小物',downloads:[]};
  const item={boothId:'123456',name:'見本の衣装',shop:'見本の店',priceYen:500,boostYen:null,quantity:1};
  const detail={orderId:'90000003',state:'confirmed',orderedAt:'2026-01-02T03:04:05+09:00',totalYen:500,gift:false,items:[item]};
  // 自動で送るときと同じ形の確かめを通る。ページから余計な値が届いても送らない。
  const w=worker({},[],{tabUrl:href,products:[withFiles,noFiles],tabReply:()=>({href,detail:{...detail,address:'見本の住所'}}),app:{'/import':(body)=>({inserted:body.products.length,updated:0})}});
  const result=await w.message({type:'manual-order-detail',tabId:1});
  assert.equal(result.ok,true);
  assert.deepEqual(w.sent.find(row=>row.path==='/purchases/detail').body,{href,detail});
  assert.deepEqual(w.sent.find(row=>row.path==='/import').body.products.map(row=>row.boothId),['123456']);
  assert.equal(w.data.importHistory[0].kind,'manual-order-detail');
  const gift=worker({},[],{tabUrl:href,products:[withFiles],tabReply:()=>({href,detail:{...detail,gift:true}})});
  assert.equal((await gift.message({type:'manual-order-detail',tabId:1})).ok,true);
  assert.equal(gift.sent.some(row=>row.path==='/import'),false);
  const wrong=worker({},[],{tabUrl:href,tabReply:()=>({href,detail:{orderId:'90000009'}})});
  assert.ok((await wrong.message({type:'manual-order-detail',tabId:1})).error);
  assert.equal(wrong.sent.some(row=>row.path==='/purchases/detail'),false);
});

test('「最初から読み直す」 starts a full purchase-history walk and records it as such',async()=>{
  const w=worker({},[],{app:{'/purchases/state':()=>({complete:true})}});
  const started=await w.message({type:'job-start',kind:'purchases-full'});
  assert.equal(started.ok,true);
  const walk=w.offscreenMessages.find(m=>m.type==='walk');
  assert.equal(walk.job.kind,'purchases-full');
  assert.equal(walk.job.token,undefined,'the hidden document never gets the key or the code');
  assert.equal(walk.job.app,true);
  // 走っている読み直しの送信は、通常の購入履歴の読み込みと同じく代わりに送る。
  assert.equal((await w.message({type:'walk-app',id:started.id,path:'/purchases/pending'},offscreenPage)).ok,true);
  await w.message({type:'walk-result',id:started.id,kind:'purchases-full',purchases:{pages:4,added:1,details:0,notice:''}},offscreenPage);
  assert.equal(w.session.job.state,'done');
  assert.equal(w.data.importHistory[0].kind,'purchases-full');
});

test('a library walk clamped at 200 pages tells why in the result line',async()=>{
  const w=worker();
  const started=await w.message({type:'job-start',kind:'library'});
  await w.message({type:'walk-result',id:started.id,kind:'library',products:[{boothId:'9003'}],pages:200,complete:false,notice:'一覧が 200 ページを超えていたため、200 ページ目までで止めました'},offscreenPage);
  assert.equal(w.sent.find(row=>row.path==='/import').body.complete,undefined);
  assert.match(w.session.job.line,/200 ページ/);
});

test('reconcile with multiple finished intents flushes them in a single pass and manual-order-detail serializes with deliveries',async()=>{
  const w=worker({
    downloadIntents:[
      {id:'i1',token:CID,downloadId:1,url:'https://booth.pm/downloadables/111111',startedAt:'2026-01-01T00:00:00Z',product:{boothId:'123456',title:'品1'},file:{downloadableId:'111111',filename:'a.zip',variation:'通常'}},
      {id:'i2',token:CID,downloadId:2,url:'https://booth.pm/downloadables/222222',startedAt:'2026-01-01T00:00:00Z',product:{boothId:'234567',title:'品2'},file:{downloadableId:'222222',filename:'b.zip',variation:'限定'}},
    ],
  },[
    {id:1,url:'https://booth.pm/downloadables/111111',filename:'/Downloads/VRCLibMan/123456/a.zip',state:'complete',mime:'application/zip',fileSize:10},
    {id:2,url:'https://booth.pm/downloadables/222222',filename:'/Downloads/VRCLibMan/234567/b.zip',state:'complete',mime:'application/zip',fileSize:20},
  ]);
  await w.retry();
  assert.equal(w.data.downloadIntents.length,0);
  const finished=w.sent.filter(row=>row.path==='/download-finished');
  assert.equal(finished.length,2);
  assert.deepEqual(finished.map(row=>row.body.variation),['通常','限定']);
});

// ---- 接続鍵と、受信口が本物かの確かめ（/pair・/extension/hello） ----

const bearers=w=>w.all.map(row=>row.options.headers?.Authorization).filter(Boolean);

test('after an upgrade the stored code is exchanged once for a key, and the code is never sent again',async()=>{
  const old={id:'old',token:'ABCD2345',notice:{notificationId:'old'}};
  const w=worker({...LEGACY,pendingDeliveries:[old]},[],{app:{'/product-status':()=>({products:[]})}});
  await w.retry();
  const pairs=w.all.filter(row=>row.path==='/pair');
  assert.equal(pairs.length,1);
  assert.equal(pairs[0].options.headers.Authorization,'Bearer ABCD-2345');
  assert.equal(pairs[0].options.credentials,'omit');
  assert.equal(w.data.extensionKey,KEY);
  assert.equal(w.data.connectionId,CID);
  assert.equal(w.data.extensionKeyObtained,true);
  assert.equal(w.data.pairingToken,'','the code is not kept once a key is obtained');
  // The notification recorded under that code belongs to the new connection and is delivered with the key.
  assert.equal(w.data.pendingDeliveries.length,0);
  const delivered=w.sent.find(row=>row.path==='/download-finished');
  assert.equal(delivered.body.notificationId,'old');
  assert.equal(delivered.options.headers.Authorization,`Bearer ${KEY}`);
  // Every key-bearing request follows a hello; nothing after the exchange carries the code.
  const index=w.all.indexOf(pairs[0]);
  assert.equal(w.all[index+1].path,'/extension/hello');
  assert.equal(w.all[index+1].options.headers.Authorization,undefined);
  assert.equal(w.all[index+1].options.credentials,'omit');
  await w.message({type:'connection'});
  await w.message({type:'product-status',ids:['123456']});
  assert.equal(w.all.filter(row=>row.path==='/pair').length,1);
  assert.deepEqual([...new Set(bearers(w))],['Bearer ABCD-2345',`Bearer ${KEY}`]);
  assert.equal(bearers(w).filter(value=>value.includes('ABCD')).length,1);
});

test('a listener that cannot prove the key gets no request with credentials, and the fixed message is shown',async()=>{
  for(const hello of [404,'wrong']){
    const pending={id:'p',token:CID,notice:{notificationId:'p'}};
    const w=worker({pendingDeliveries:[pending]},[],{hello,app:{'/product-status':()=>({products:[]})}});
    const answer=await w.message({type:'product-status',ids:['123456']});
    assert.equal(answer.error,'アプリに接続できません',String(hello));
    const status=await w.message({type:'connection'});
    assert.equal(status.status,shared.UNVERIFIED);
    assert.equal(status.hasToken,true);
    const view=shared.connectionState(status.status,status.hasToken);
    assert.equal(view.paired,false,'the code field is offered again');
    assert.ok(view.message.startsWith('127.0.0.1:17321 で応答しているのは VRCLibMan ではない可能性があります。VRCLibMan を起動し直してください'));
    assert.equal(view.message.includes('偽の受信口の文'),false);
    await w.retry();
    assert.equal(w.data.pendingDeliveries.length,1,'the notification stays pending');
    assert.match(w.data.deliveryError,/VRCLibMan ではない可能性があります/);
    assert.equal(w.data.deliveryError.includes('偽の受信口の文'),false);
    assert.match((await w.message({type:'library-avatars'})).error,/VRCLibMan ではない可能性があります/);
    assert.deepEqual(w.sent,[],'only hellos were sent');
    assert.deepEqual(bearers(w),[],'no request carried an Authorization header');
    assert.ok(w.all.length>0&&w.all.every(row=>row.path==='/extension/hello'));
    assert.equal(w.data.extensionKey,KEY,'the key is kept; the real app may come back');
  }
});

test('once a key was obtained, a 404 on /pair never falls back to sending the code',async()=>{
  // The user typed a code again after having had a key, and the listener answers like an old app.
  const w=worker({...LEGACY,extensionKeyObtained:true},[],{pair:404});
  const status=await w.message({type:'connection'});
  assert.equal(status.status,shared.UNVERIFIED);
  assert.match((await w.message({type:'product-status',ids:['123456']})).error,/接続できません/);
  assert.deepEqual(w.sent,[]);
  assert.ok(w.all.every(row=>row.path==='/pair'),'the code went only to /pair, as the user asked');
});

test('before any key was obtained, an old app without /pair is used the legacy way and /pair is retried later',async()=>{
  const w=worker(LEGACY,[],{pair:404,app:{'/product-status':()=>({products:[]})}});
  assert.ok((await w.message({type:'product-status',ids:['123456']})).products);
  const request=w.sent.find(row=>row.path==='/product-status');
  assert.equal(request.options.headers.Authorization,'Bearer ABCD-2345');
  assert.equal(w.all.some(row=>row.path==='/extension/hello'),false,'an old app has no hello');
  await w.message({type:'product-status',ids:['123456']});
  assert.equal(w.all.filter(row=>row.path==='/pair').length,1,'not retried on every request');
  // A restarted worker (or ten minutes later) tries /pair again; against a new app it then switches to the key.
  const upgraded=worker(w.data,[],{app:{'/product-status':()=>({products:[]})}});
  await upgraded.message({type:'product-status',ids:['123456']});
  assert.equal(upgraded.data.extensionKey,KEY);
  assert.equal(upgraded.sent.at(-1).options.headers.Authorization,`Bearer ${KEY}`);
});

test('a 401 on a key-bearing request after a good hello drops the key and asks for the code again',async()=>{
  const w=worker();
  w.status(401);
  assert.ok((await w.message({type:'product-status',ids:['123456']})).error);
  assert.equal(w.data.extensionKey,'');
  assert.equal(w.data.connectionId,'');
  const status=await w.message({type:'connection'});
  assert.equal(status.hasToken,false);
  assert.equal(shared.connectionState(status.status,status.hasToken).paired,false);
  const count=w.all.length;
  await w.message({type:'product-status',ids:['123456']});
  assert.equal(w.all.length,count,'nothing is sent without a key or a code');
});

test('a verified listener is trusted for a few seconds only, and a network error forgets it',async()=>{
  const w=worker({},[],{app:{'/product-status':()=>({products:[]})}});
  await w.message({type:'product-status',ids:['123456']});
  await w.message({type:'product-status',ids:['123456']});
  const hellos=()=>w.all.filter(row=>row.path==='/extension/hello');
  assert.equal(hellos().length,1,'reused within a few seconds');
  for(const code of [404,500]){
    w.status(code);
    await w.message({type:'product-status',ids:['123456']});
  }
  w.status(200);
  await w.message({type:'product-status',ids:['123456']});
  assert.equal(hellos().length,1,'an error answer from the verified listener keeps the verification');
  w.offline();
  await w.message({type:'product-status',ids:['123456']});
  w.online();
  await w.message({type:'product-status',ids:['123456']});
  assert.equal(hellos().length,2,'a network error forgets it');
  const nonces=hellos().map(row=>row.body.nonce);
  assert.ok(nonces.every(nonce=>/^[0-9a-f]{64}$/.test(nonce)));
  assert.notEqual(nonces[0],nonces[1],'each hello has a fresh nonce');
  // The cache itself expires.
  let now=1000;
  let calls=0;
  const verifier=shared.createVerifier({crypto:webcrypto,now:()=>now,fetch:async(url,request)=>{calls+=1;const {nonce}=JSON.parse(request.body);return {ok:true,status:200,async json(){return {proof:proofFor(KEY,nonce)};}};}});
  assert.equal(await verifier.verify(KEY),'ok');
  now+=4999;assert.equal(await verifier.verify(KEY),'ok');assert.equal(calls,1);
  now+=1;assert.equal(await verifier.verify(KEY),'ok');assert.equal(calls,2);
  assert.equal(await verifier.verify('not-a-key'),shared.UNVERIFIED);
  assert.equal(calls,2,'a malformed key is never sent anywhere');
});

test('review #2: cancelling while waiting for /known-ids reports cancellation once and skips offscreen',async()=>{
  let resolveKnown;
  const w=worker({},[],{app:{
    '/known-ids':()=>new Promise(resolve=>{resolveKnown=resolve;}),
    '/extension/bridge/report':()=>({ok:true}),
  }});
  const run=w.context.handleBridgeCommand({id:'lib-cancel-1',kind:'import-library',mode:'new'});
  for(let i=0;i<20&&!resolveKnown;i++)await new Promise(r=>setTimeout(r,5));
  assert.ok(resolveKnown,'/known-ids request is in flight');
  await w.context.handleBridgeCommand({id:'cancel-1',kind:'cancel-job',targetCommandId:'lib-cancel-1'});
  resolveKnown({ids:['123456'],files:{}});
  await run;
  const reports=w.sent.filter(r=>r.path==='/extension/bridge/report'&&r.body.commandId==='lib-cancel-1'&&r.body.kind==='result');
  assert.equal(reports.length,1,'exactly one final cancellation report is sent');
  assert.equal(reports[0].body.cancelled,true);
  assert.equal(w.offscreenMessages.some(m=>m.type==='walk-start'),false,'walk must not start after cancellation');
});

test('review #3 & placeholder name: duplicate downloadableId is blocked across popup/app/panel and numeric placeholder starts without /import',async()=>{
  const w=worker({},[],{app:{'/extension/bridge/report':()=>({ok:true})}});
  assert.equal((await w.message({type:'start-download',tabId:1,downloadableId:'555555'})).ok,true);
  assert.equal(w.items.length,1);
  // アプリ（ブリッジ）から同じ配布 ID を要求しても二重 DL にならない。
  await w.context.handleBridgeCommand({
    id:'dl-dup-1',kind:'download-file',boothId:'123456',downloadableId:'555555',variation:'見本A用',filename:'sample.zip',
  });
  assert.equal(w.items.length,1);
  const dupReport=w.sent.find(r=>r.path==='/extension/bridge/report'&&r.body.commandId==='dl-dup-1'&&r.body.kind==='result');
  assert.equal(dupReport.body.errorKind,'duplicate');
  // サイドパネルから同じ配布 ID を要求しても二重 DL にならない。
  const panelDup=await w.message({type:'start-recorded-download',boothId:'123456',downloadableId:'555555',variation:'見本A用',filename:'sample.zip'});
  assert.equal(panelDup.ok,false);
  assert.equal(w.items.length,1);

  // 数字だけの仮ファイル名は開始を許可し、記録済み商品の再 /import は送らない。
  const numRes=await w.message({type:'start-recorded-download',boothId:'123456',downloadableId:'777777',variation:'',filename:'777777'});
  assert.equal(numRes.ok,true);
  assert.equal(w.items.length,2);
  w.items[1].filename='/Downloads/VRCLibMan/123456/real_asset.zip';
  await w.finish(1);
  assert.equal(w.sent.some(r=>r.path==='/import'),false,'recorded download must not overwrite product via /import');
  assert.ok(w.sent.some(r=>r.path==='/download-finished'&&r.body.downloadableId==='777777'));
});

test('route revisions restart with the desktop, including after worker suspension',async()=>{
  const w=worker({routeDownloads:true,lastRouteRev:5,lastRouteInstance:'old'},[],{app:{
    '/route-downloads/state':()=>({enabled:false,routeRev:2,instanceId:'new'}),
    '/route-downloads':body=>({enabled:body.enabled,routeRev:1,instanceId:'third'}),
  }});
  await w.message({type:'connection'});
  assert.equal(w.data.routeDownloads,false);
  assert.equal(w.data.lastRouteRev,2);
  assert.equal(w.data.lastRouteInstance,'new');
  await w.context.applyRemoteRoute(true,6,w.data,'old','old');
  await w.context.applyRemoteRoute(true,1,w.data,'new','new');
  assert.equal(w.data.routeDownloads,false);
  await w.message({type:'set-route',enabled:true});
  assert.equal(w.data.lastRouteRev,1);
  assert.equal(w.data.lastRouteInstance,'third');
  await w.context.applyRemoteRoute(false,1,w.data,'fourth','third');
  assert.equal(w.data.routeDownloads,false);
  assert.equal(w.data.lastRouteInstance,'fourth');
});

test('review #4: stale poll routeRev does not revert routeDownloads off and dirty route is never sent to another pairing',async()=>{
  const w=worker({routeDownloads:true},[],{app:{
    '/route-downloads':(body)=>({enabled:body.enabled,routeRev:5}),
    '/route-downloads/state':()=>({enabled:false,routeRev:5}),
  }});
  await w.message({type:'set-route',enabled:false});
  assert.equal(w.data.routeDownloads,false);
  // 古い routeRev (4) で true を受け取ってもオフが戻らない。
  await w.context.applyRemoteRoute(true,4,await w.chrome.storage.local.get({}));
  assert.equal(w.data.routeDownloads,false);
  // 新しい routeRev (6) なら反映される。
  await w.context.applyRemoteRoute(true,6,await w.chrome.storage.local.get({}));
  assert.equal(w.data.routeDownloads,true);

  // 接続 A（CID）でオフライン中にオフへ変更し、別接続 B（OTHER_CID）へ切り替えても /route-downloads を送らない。
  const other=worker({
    ...PAIRED,
    extensionKey:OTHER_KEY,
    connectionId:OTHER_CID,
    routeDownloads:false,
    routeDownloadsDirty:true,
    routeDownloadsDirtyToken:CID,
  },[],{appKey:OTHER_KEY,app:{
    '/route-downloads/state':()=>({enabled:true,routeRev:2}),
  }});
  await other.message({type:'connection'});
  assert.equal(other.sent.some(r=>r.path==='/route-downloads'),false,'must not push dirty route to another pairing');
  assert.equal(other.data.routeDownloads,true);
  assert.equal(other.data.routeDownloadsDirty,false);
});

test('review #5 (2026-12-18 ex 3): normal link where onDeterminingFilename fires before rememberDownload logs unrouted status and location',async()=>{
  const shown=[];
  const w=worker({routeDownloads:true},[]);
  w.chrome.downloads.show=(id)=>{shown.push(id);};
  const item={
    id:42,
    url:'https://booth.pm/downloadables/555555',
    finalUrl:'https://booth.pm/downloadables/555555',
    referrer:'https://accounts.booth.pm/library',
    filename:'sample.zip',
    state:'in_progress',
    mime:'application/zip',
    fileSize:1234,
  };
  w.items.push(item);
  // 1) rememberDownload より先に onDeterminingFilename が発火 → ID 特定できず提案なし
  let suggested=null;
  w.chrome.downloads.onDeterminingFilename.listeners[0](item,(value)=>{suggested=value;});
  assert.equal(suggested,null);
  // 2) 後から rememberDownload が到着し、そのままダウンロード完了
  await w.message({type:'remember-download',downloadableId:'555555'},page('https://accounts.booth.pm/library'));
  item.filename='/Downloads/sample.zip';
  await w.finish(0);
  const entry=w.data.downloadLog.find(row=>row.status==='unrouted'||row.state==='unrouted');
  assert.ok(entry,'unrouted normal download must be recorded for user guidance');
  assert.equal(entry.downloadId,42);
  assert.match(entry.message,/自動整理の対象外/);
  const showRes=await w.message({type:'show-browser-download',downloadId:42});
  assert.equal(showRes.ok,true);
  assert.deepEqual(shown,[42]);
});

test('onInstalled migrates legacy 500ms/250ms/unknown boothIntervalMs to 1000ms and preserves 750ms',async()=>{
  for (const legacy of [500, 250, 'invalid', undefined]) {
    const initial = legacy === undefined ? {} : { boothIntervalMs: legacy };
    const w = worker(initial);
    w.chrome.runtime.onInstalled.listeners[0]({ reason: 'update' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(w.data.boothIntervalMs, 1000, `legacy ${legacy} should migrate to 1000`);
  }
  const wFast = worker({ boothIntervalMs: 750 });
  wFast.chrome.runtime.onInstalled.listeners[0]({ reason: 'update' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(wFast.data.boothIntervalMs, 750, '750ms must stay preserved across updates');
  // Starting a job passes the normalized interval (750 or 1000) to offscreen.
  await wFast.message({ type: 'job-start', kind: 'library' });
  const walkMsg = wFast.offscreenMessages.find((m) => m.type === 'walk');
  assert.equal(walkMsg?.job?.intervalMs, 750);
});

test('browser-managed, unpacked CWS, unknown and unavailable install types never offer or reload a folder',async()=>{
  for (const type of ['normal','admin','unpacked-cws','missing','error',undefined]) {
    const w=worker({extensionUpdate:{stuck:true,version:'0.9.0'},reloadedFor:'0.9.0'},[],{app:{'/health':()=>({extension:'0.9.0'})}});
    if(type==='missing') delete w.chrome.management;
    else if(type==='unpacked-cws') w.chrome.runtime.getManifest=()=>({version:'0.8.3'});
    else w.chrome.management.getSelf=async()=>{if(type==='error') throw Error();return {installType:type};};
    await w.message({type:'connection'});
    assert.equal(w.data.extensionUpdate,null);
    assert.equal(w.data.reloadedFor,'');
    w.data.extensionUpdate={version:'0.9.0'};
    await w.message({type:'reload-extension'});
    await w.retry();await settle();
    assert.equal(w.data.extensionUpdate,null);
    assert.deepEqual(w.reloads,[]);
  }
});

test('no default consent, opt-out pauses queued orders through restarts, only an explicit single retry sends',async()=>{
  for (const initial of [{},{autoPurchase:false},{...UNPAIRED,autoPurchase:true}]) {
    const w=worker(initial);
    await w.message(checkout,checkoutPage);
    assert.equal(w.sent.length,0);
    assert.equal(w.data.pendingDeliveries,undefined);
  }
  const first=worker({autoPurchase:true},[],{online:false});
  await first.message(checkout,checkoutPage);
  const w=worker({...first.data,autoPurchase:false});
  await w.retry();
  assert.equal(local(w).length,0);
  assert.equal(w.data.pendingDeliveries.length,1);
  await w.message({type:'retry-delivery',id:w.data.pendingDeliveries[0].id});
  assert.deepEqual(local(w).map(row=>row.path),['/purchases/checkout']);
  assert.equal(w.data.pendingDeliveries.length,0);
});

test('a change of consent or connection while verifying the receiver stops the queued purchase',async()=>{
  for (const change of [{autoPurchase:false},{connectionId:'other'}]) {
    const w=worker({autoPurchase:true});
    const fetch=w.context.fetch;
    w.context.fetch=async(...args)=>{const res=await fetch(...args);Object.assign(w.data,change);return res;};
    await w.message(checkout,checkoutPage);
    assert.equal(local(w).length,0);
    assert.equal(w.data.pendingDeliveries.length,1);
  }
});

test('a non-BOOTH download cannot use a BOOTH referrer, final URL or folder to trigger recording',async()=>{
  const item={id:5,url:'https://example.org/file.zip',referrer:page().url,finalUrl:'https://booth.pm/downloadables/555555',filename:'/Downloads/VRCLibMan/123456/file.zip',state:'complete'};
  const w=worker({},[item]);
  const before=structuredClone(w.data);
  const decision=await new Promise(resolve=>w.chrome.downloads.onDeterminingFilename.listeners[0](item,resolve));
  assert.equal(decision,undefined);
  await w.finish();
  assert.deepEqual(w.data,before);
  assert.equal(w.all.length,0);
});

test('an offline order is held while disabled, isolated across pairing changes and resumed once with consent',async()=>{
  const href='https://accounts.booth.pm/orders?page=2&private=omit';
  const sender=page(href);
  const msg={type:'orders-page',kind:'list',href,orders:[{orderId:'90000001',state:'confirmed',title:'見本'}]};
  const w=worker({autoPurchase:true},[],{online:false});
  await w.message(msg,sender);
  await w.message(msg,sender);
  assert.equal(w.data.pendingDeliveries.length,1);
  assert.equal(w.data.pendingDeliveries[0].body.href,'https://accounts.booth.pm/orders');
  const next=worker({...w.data,autoPurchase:false});
  await next.retry();
  assert.equal(local(next).length,0);
  next.data.autoPurchase=true;
  next.data.connectionId='different';
  await next.retry();
  assert.equal(local(next).length,0);
  next.data.connectionId=CID;
  await next.retry();await next.retry();
  assert.deepEqual(local(next).map(r=>r.path),['/purchases/list']);
});

test('the first exchange covers both product and completion in the same delivery and later notices',async()=>{
  const rows=['old-1','old-2'].map(id=>({id,token:'ABCD2345',product,notice:{notificationId:id}}));
  const w=worker({...LEGACY,pendingDeliveries:rows});
  await w.retry();
  assert.equal(w.data.pendingDeliveries.length,0);
  assert.deepEqual(local(w).map(r=>r.path),['/import','/download-finished','/import','/download-finished']);
});

test('sending a held checkout manually removes its automatic duplicate',async()=>{
  const w=worker({autoPurchase:true},[],{online:false,tabUrl:checkout.href,tabReply:()=>checkout});
  await w.message(checkout,checkoutPage);
  assert.equal(w.data.pendingDeliveries.length,1);
  w.online();
  assert.equal((await w.message({type:'manual-checkout',tabId:1})).ok,true);
  assert.equal(w.data.pendingDeliveries.length,0);
  await w.retry();
  assert.equal(local(w).filter(r=>r.path==='/purchases/checkout').length,1);
});

test('revisiting the same order on a different connection preserves the first queue and coalesces its own',async()=>{
  const href='https://accounts.booth.pm/orders';
  const message={type:'orders-page',kind:'list',href,orders:[{orderId:'90000002',state:'confirmed',title:'見本'}]};
  const w=worker({autoPurchase:true},[],{online:false});
  await w.message(message,page(href));
  w.data.connectionId=OTHER_CID;
  await w.message(message,page(href));
  await w.message(message,page(href));
  assert.equal(w.data.pendingDeliveries.length,2);
  w.online();
  await w.message(message,page(href));
  await w.retry();
  assert.equal(w.data.pendingDeliveries.length,1);
  assert.equal(w.data.pendingDeliveries[0].token,CID);
  assert.equal(local(w).length,1);
});
