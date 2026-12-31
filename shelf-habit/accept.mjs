// Same synthetic shelf, read-only Rust binary, real browser process restarts.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture, title, identity, first, last, alias, downloads, catalog, count } from './base/rust-reader/scripts/offgrid-fixture.mjs';
import { reader } from './base/rust-reader/scripts/offgrid-reader.mjs';
import { pack } from './base/rust-reader/scripts/portable-zip.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const kind = process.argv[2] || 'android';
assert(['android','ipad','browser'].includes(kind));
const {chromium} = createRequire(import.meta.url)(process.env.FOLIO_PLAYWRIGHT || 'playwright-core');
const binary = process.env.FOLIO_BINARY || 'D:/Documents/aidoku-next/rust-reader/target/debug/yejian-desktop.exe';
mkdirSync(join(here,'runtime'), {recursive:true});
const run = mkdtempSync(join(here,'runtime',kind+'-'));
const report = mkdtempSync(join(here,'evidence',kind+'-'));
const data = join(run,'data'); mkdirSync(data);
const deviceFile = join(run,'device-preference.json');
const profile = join(run,'browser-profile');
let child, context, page, entry, api, source;
let failNext = false, slowNext = false, slowReadNext = false;
let device = null, requests = [], issues = [], writes = [], ids, local;
const log = (name,value) => console.log(name,JSON.stringify(value));
const snapshot = () => page.evaluate(() => ({
  query:document.querySelector('.folio-toolshelf input')?.value,
  filters:[...document.querySelectorAll('[data-filter][aria-pressed="true"]')].map(e=>e.dataset.filter).sort(),
  titles:[...document.querySelectorAll('.folio-results .folio-title')].map(e=>e.textContent),
  counts:[...document.querySelectorAll('.folio-toolshelf [role=group] span')].map(e=>e.textContent),
  habit:document.querySelector('.folio-habit')?.textContent.replace(/\s+/g,' ').trim(),
}));
const selected = (state,titles,query='') => { assert.equal(state.query,query); assert.deepEqual(state.filters,['offline','reading']); assert.deepEqual(state.titles.sort(),titles.sort()); };
const filter = key => page.locator('[data-filter="'+key+'"]').click();
const action = key => page.locator('.folio-habit [data-action="'+key+'"]').click();
const shot = async name => {await delay(150); await page.screenshot({path:join(report,name+'.png'),fullPage:true});};
async function start(ui) {
  child = spawn(binary,['--port','0','--no-open','--data-dir',data,'--ui-dir',join(here,ui,'rust-reader/web-ui')],{cwd:run,windowsHide:true,stdio:['ignore','pipe','pipe']});
  child.stderr.resume();
  entry = await new Promise((a,b) => {
    let text=''; const timer=setTimeout(()=>b(Error('startup timeout')),20000);
    child.once('error',b); child.once('exit',code=>{clearTimeout(timer);b(Error('backend early exit '+code));});
    child.stdout.on('data',bytes=>{text=(text+bytes).slice(-4096); const url=text.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+(?=\s)/); if(url){clearTimeout(timer);a(new URL(url[0]));}});
  });
  const token=entry.searchParams.get('token');
  api = async (path,body,method=body===undefined?'GET':'POST') => {
    const raw = Buffer.isBuffer(body);
    const response=await fetch(entry.origin+path,{method,headers:{'x-yejian-token':token,...(body===undefined?{}:{'content-type':raw?'application/octet-stream':'application/json'})},body:body===undefined?undefined:raw?body:JSON.stringify(body),signal:AbortSignal.timeout(12000)});
    if(!response.ok) throw Error(path.split('?')[0]+' HTTP '+response.status);
    return response.json();
  };
  await api('/api/health');
  log('backend',{ui,pid:child.pid,port:entry.port});
}
async function close() {
  if(context) {await context.close();context=undefined;}
  if(child && child.exitCode===null) {const exit=once(child,'exit');child.kill();await exit;child=undefined;}
}
async function browser(native = false) {
  context = await chromium.launchPersistentContext(profile,{executablePath:process.env.FOLIO_BROWSER,headless:true,viewport:{width:390,height:844},hasTouch:true});
  page = context.pages()[0]; page.setDefaultTimeout(10000);
  page.on('pageerror',e=>issues.push(e.name));
  page.on('request',req=>{
    const url=new URL(req.url());
    if(url.origin===entry?.origin && url.pathname.startsWith('/api/')) requests.push(url.pathname);
  });
  if(native) {
    // This is a bridge simulation backed by an isolated host file, NOT a device.
    await context.exposeFunction('__habitDevice', async (action,value) => {
      if(action==='write' && failNext) { failNext=false; return {value:device,saved:false}; }
      if(action==='write') { device=value; writes.push(value); writeFileSync(deviceFile,JSON.stringify(device)); if(slowNext) {slowNext=false; await delay(1300);} }
      else if(existsSync(deviceFile)) device=JSON.parse(readFileSync(deviceFile,'utf8'));
      if(action==='read' && slowReadNext) {slowReadNext=false; await delay(1300);}
      return {value:device,...(action==='write'?{saved:true}:{})};
    });
    await context.addInitScript(kind => {
      if(kind==='android') window.sumiNative={
        getShelfHabit:id=>window.__habitDevice('read').then(p=>window.__yejianNativeCallback(id,true,p)),
        setShelfHabit:(raw,id)=>window.__habitDevice('write',raw?JSON.parse(raw):null).then(p=>window.__yejianNativeCallback(id,true,p)),
      };
      if(kind==='ipad') window.webkit={messageHandlers:{yejianNative:{postMessage({action,params,callbackId}) {
        if(action==='getShelfHabit' || action==='setShelfHabit') window.__habitDevice(action==='setShelfHabit'?'write':'read',params.value).then(p=>window.__yejianNativeCallback(callbackId,true,p));
        else if(callbackId) window.__yejianNativeCallback(callbackId,true,{value:action==='getUiSystem'?'apple':null});
      }}}};
    },kind);
  }
}
async function home() {await page.goto(entry.href,{waitUntil:'domcontentloaded'}); await page.locator('.folio-toolshelf input').waitFor();}
async function seed() {
  source = await fixture(page);
  await api('/api/sources/js/import',{script:source.script,filename:'offgrid.js'});
  const {chapters}=await api('/api/sources/'+encodeURIComponent(identity.source_id)+'/chapters?key='+identity.manga_key);
  assert.deepEqual(chapters.map(c=>c.key).sort(),catalog.map(c=>c.key));
  await api('/api/online/works',{...identity,title,viewer:'ltr',in_library:true,total_chapters:4,known_chapter_keys:catalog.map(c=>c.key)});
  ids={};
  for(const ch of downloads) {
    const {task}=await api('/api/downloads',{...identity,manga_title:title,chapter_key:ch.key,chapter_title:ch.title,chapter_number:ch.chapter_number});
    let done; const end=Date.now()+45000;
    do {const row=(await api('/api/downloads')).tasks.find(t=>t.id===task.id); if(row.status==='completed'){done=row;break;} assert(['queued','downloading'].includes(row.status));await delay(120);} while(Date.now()<end);
    assert(done); ids[ch.key]=done.book_id;
  }
  assert.equal(ids[first.key],ids[alias.key]);
  const archive=pack([0,1,2].map(i=>[i+'.png',source.png(last.key,4-i)]));
  const imported=await api('/api/library/import?filename='+encodeURIComponent('海岸漫游.cbz'),archive);
  [local]=imported.imported;
  const online={...identity,manga_key:'sky'};
  await api('/api/online/works',{...online,title:'海上来信',in_library:true,total_chapters:4});
  for(const [id,name] of [[identity,title],[online,'海上来信']]) await api('/api/online/works/progress',{...id,title:name,chapter_key:first.key,chapter_title:first.title,chapter_number:1,page:1,page_count:count,completed:false});
  source.disconnect();
  log('seed',{works:3,localVolumes:(await api('/api/library')).books.length,aliasSameArchive:true});
}
try {
  log('output',{run:run.replace(here,''),report:report.replace(here,''),kind});
  if(process.argv.includes('--fault-only')) {
    await start('candidate'); await browser(true); await seed(); await home();
    await filter('reading'); await filter('offline'); await action('habit-save');
    await page.getByText('已记住；重开使用这组筛选',{exact:true}).waitFor();
    await filter('done'); failNext=true; await action('habit-save');
    await page.getByText('未能记住，当前筛选仅本次有效；请重试',{exact:true}).waitFor();
    assert.deepEqual(device,{filter:'reading',offline:true});
    assert.deepEqual((await snapshot()).filters,['done','offline']);
    log('write-failed-ui',await snapshot()); await shot('01-write-failed');
    failNext=true; await action('habit-cancel');
    await page.getByText('取消失败，原常用保留；请重试',{exact:true}).waitFor();
    assert.deepEqual(device,{filter:'reading',offline:true});
    log('cancel-failed-ui',await snapshot()); await shot('02-cancel-failed');
    await action('habit-use'); selected(await snapshot(),[title]);
    await filter('done'); slowNext=true;
    const saving = action('habit-save'); await page.getByText('正在记住筛选…',{exact:true}).waitFor();
    await page.evaluate(async ()=>(await import('/js/state.js')).store.notify('route'));
    await saving; await page.getByText('已记住；重开使用这组筛选',{exact:true}).waitFor();
    assert.deepEqual(device,{filter:'done',offline:true});
    log('late-receipt-new-render',await snapshot()); await shot('03-late-receipt');
    await context.close(); context=undefined; slowReadNext=true; await browser(true);
    const opening=home();
    while(slowReadNext) await delay(20);
    await page.evaluate(async ()=>(await import('/js/state.js')).store.notify('route'));
    await opening;
    await page.waitForFunction(()=>document.querySelector('[data-filter=done]')?.getAttribute('aria-pressed')==='true');
    assert.deepEqual((await snapshot()).filters,['done','offline']);
    log('late-read-new-render',await snapshot());
    assert.deepEqual(issues,[]); log('fault-finish',{falseSuccess:false,originalSavedPreserved:true});
  } else {
  await start('base'); await browser(); await seed(); await home();
  await filter('reading'); await filter('offline');
  selected(await snapshot(),[title]); await shot('01-before-selected');
  const previousPort=entry.port;
  await close(); await start('base'); assert.notEqual(entry.port,previousPort); await browser(); await home();
  const before=await snapshot(); assert.deepEqual(before.filters,['all']); assert.equal(before.titles.length,3);
  log('before-cold',{...before,filterClicks:2}); await shot('02-before-cold');
  await filter('reading'); await filter('offline'); selected(await snapshot(),[title]);
  await close(); await start('candidate'); await browser(kind!=='browser'); await home();
  assert.deepEqual((await snapshot()).filters,['all']);
  await filter('reading'); await filter('offline');
  await page.locator('.folio-toolshelf input').fill('海');
  await action('habit-save'); await page.getByText('已记住；重开使用这组筛选',{exact:true}).waitFor();
  if(kind!=='browser') assert.deepEqual(device,{filter:'reading',offline:true});
  log('saved',{...await snapshot(),payload:kind==='browser'?await page.evaluate(()=>JSON.parse(localStorage.getItem('reader.shelfHabit'))):device});
  await shot('03-candidate-saved');
  const ui=reader(page,entry,ids,report,()=>{},issues);
  await page.locator('[data-hero-open="online::'+identity.source_id+'::'+identity.manga_key+'"] .folio-art').click();
  await ui.frame(first,1); await ui.turn(first,1,2); await ui.exit();
  await page.locator('.folio-toolshelf input').waitFor();
  selected(await snapshot(),[title],'海'); log('reader-return',{page:3,...await snapshot()});
  await shot('04-reader-return');
  if(kind==='browser') {
    await page.reload(); await page.locator('.folio-toolshelf input').waitFor(); selected(await snapshot(),[title]);
    log('browser-same-origin',{restored:true,scope:'same origin only'});
    await close(); await start('candidate'); await browser(); await home();
    assert.deepEqual((await snapshot()).filters,['all']); log('browser-new-port',{restored:false,expected:true});
  } else {
    const comparisonPort=entry.port; await close(); await start('candidate'); assert.notEqual(entry.port,comparisonPort);
    await browser(true); await home();
    selected(await snapshot(),[title]);
    log('candidate-same-shelf-cold',{...await snapshot(),filterClicks:0,portChanged:true}); await shot('05a-same-shelf-cold');
    // Change real Rust inventory before cold restart: a previously unread local
    // volume now qualifies, proving the saved object was not a cached book list.
    await api('/api/reader/'+encodeURIComponent(local.id)+'/progress',{page:1,completed:false},'PUT');
    const oldPort=entry.port; await close(); await start('candidate'); assert.notEqual(entry.port,oldPort);
    await browser(true); await home();
    const cold=await snapshot(); selected(cold,[title,local.title]);
    log('candidate-cold',{...cold,filterClicks:0,freshlyMatchingLocal:true,portChanged:true}); await shot('05-candidate-cold');
    const coldReader=reader(page,entry,ids,report,()=>{},issues);
    await page.locator('[data-hero-open="online::'+identity.source_id+'::'+identity.manga_key+'"] .folio-art').click();
    await coldReader.frame(first,2); await coldReader.exit();
    await page.locator('.folio-toolshelf input').waitFor(); selected(await snapshot(),[title,local.title]);
    await action('reset'); assert.deepEqual((await snapshot()).filters,['all']); assert.equal((await snapshot()).titles.length,3);
    assert.deepEqual(device,{filter:'reading',offline:true}); log('one-step-all',{clicks:1,savedUnchanged:true}); await shot('06-temporary-all');
    await action('habit-use'); selected(await snapshot(),[title,local.title]);
    // Local detail return remains on the same scope.
    await page.locator('[data-hero-open="'+local.id+'"] .folio-detail').click(); await page.locator('.detail-back-btn').click();
    await page.locator('.folio-toolshelf input').waitFor(); selected(await snapshot(),[title,local.title]); log('detail-return',{scopeKept:true});
    await filter('done'); assert.equal((await snapshot()).titles.length,0);
    await action('habit-save'); await page.getByText('已记住；重开使用这组筛选',{exact:true}).waitFor();
    await close(); await start('candidate'); await browser(true); await home();
    assert.deepEqual((await snapshot()).filters,['done','offline']); assert.equal((await snapshot()).titles.length,0);
    log('empty-cold',await snapshot()); await shot('07-empty-cold');
    await action('reset'); assert.equal((await snapshot()).titles.length,3);
    await action('habit-cancel'); await page.getByText('已取消常用；重开显示全部，本次筛选保留',{exact:true}).waitFor(); assert.equal(device,null);
    await filter('reading'); await filter('offline'); await action('habit-save');
    await page.getByText('已记住；重开使用这组筛选',{exact:true}).waitFor();
    await action('habit-cancel'); await page.getByText('已取消常用；重开显示全部，本次筛选保留',{exact:true}).waitFor();
    selected(await snapshot(),[title,local.title]);
    await close(); await start('candidate'); await browser(true); await home();
    assert.deepEqual((await snapshot()).filters,['all']); log('cancel-cold',{...await snapshot(),payload:device});
    // Both visual systems and 200% controls, using live candidate UI.
    for(const system of ['apple','google']) {
      await page.evaluate(async system=>(await import('/js/state.js')).setUiSystem(system),system);
      await page.setViewportSize({width:320,height:700});
      await page.evaluate(()=>document.documentElement.style.fontSize='200%');
      await filter('reading'); await filter('offline');
      if (await page.locator('[data-action=habit-save]').isEnabled()) {
        await action('habit-save'); await page.getByText('已记住；重开使用这组筛选',{exact:true}).waitFor();
      }
      const metrics=await page.evaluate(()=>({overflow:document.documentElement.scrollWidth-innerWidth,
        buttons:[...document.querySelectorAll('.folio-toolshelf button')].filter(b=>!b.disabled).map(b=>({text:b.textContent.trim(),w:b.offsetWidth,h:b.offsetHeight,overflow:b.scrollWidth-b.clientWidth}))}));
      assert(metrics.overflow<=1); assert(metrics.buttons.every(b=>b.w>=44&&b.h>=44&&b.overflow<=1));
      log('narrow-'+system,metrics); await shot('08-narrow-'+system);
      await action('reset');
    }
    await page.setViewportSize({width:820,height:1180}); await page.evaluate(()=>document.documentElement.style.fontSize='100%');
    await action('habit-use'); await shot('09-tablet');
    // Only ephemeral query, never stored on either bridge, localStorage or UI settings.
    await page.locator('.folio-toolshelf input').fill('不持久化的私密检索');
    assert.equal(await page.locator('[data-action=habit-save]').isEnabled(),false); // query is not part of the saved pair
    const keys=await page.evaluate(()=>Object.keys(localStorage).map(k=>[k,localStorage.getItem(k)]));
    assert(!JSON.stringify(keys).includes('不持久化的私密检索')); assert.deepEqual(device,{filter:'reading',offline:true});
    const writeCount=writes.length;
    await api('/api/system/incognito',{incognito:true});
    await page.waitForFunction(async ()=>(await import('/js/state.js')).store.incognito);
    await page.reload(); await page.locator('.folio-toolshelf input').waitFor();
    assert.deepEqual((await snapshot()).filters,['all']); assert.equal(await page.locator('[data-action="habit-save"]').count(),0);
    assert.equal(writes.length,writeCount); log('private-cold',{noRestore:true,noWrites:true});
    await api('/api/system/incognito',{incognito:false});
    await page.reload(); await page.locator('.folio-toolshelf input').waitFor(); selected(await snapshot(),[title,local.title]);
  }
  assert.deepEqual(issues,[]); assert.deepEqual(source.blocked,[]);
  log('offline',{upstreamAfterDisconnect:0,sourceReadRequests:requests.filter(p=>/\/api\/sources\/.+\/(chapters|pages|manga|browse)$/.test(p)).length});
  log('finish',{kind,report:report.replace(here,''),writes:writes.length});
  }
  if(process.argv.includes('--preview')) {
    // Temporary test entry is consumed by the browser tool, never printed.
    writeFileSync(join(run,'preview-entry.txt'),entry.href);
    writeFileSync(join(here,'runtime','preview-path.txt'),join(run,'preview-entry.txt'));
    console.log('preview-ready; press Enter on this owned process to close');
    await Promise.race([delay(60000), new Promise(a=>{process.stdin.resume();process.stdin.once('data',a);process.stdin.once('end',a);})]);
  }
} finally {await close(); await source?.close();}
