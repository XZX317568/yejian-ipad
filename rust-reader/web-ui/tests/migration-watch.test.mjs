import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { api } from '../js/api.js';

const storage = { length: 0, getItem: () => null, setItem() {}, removeItem() {} };
Object.defineProperty(globalThis, 'localStorage', { value: storage });
globalThis.window = Object.assign(new EventTarget(), { localStorage: storage });
globalThis.document = Object.assign(new EventTarget(), { querySelector: () => null, getElementById: () => null });
const { store } = await import('../js/state.js');
const { mountWatchToggle, watches } = await import('../js/views/migration-watch.js');
const { stageMigrationProgress, waitForMigration } = await import('../js/views/migration-progress.js');
const { checkSelected, mountWatches, unmountWatches } = await import('../js/views/watch-updates.js');
const { renderUpdatesView } = await import('../js/views/updates.js');
const { readNotice } = await import('../js/views/watch-reading.js');
const { startReader } = await import('../js/views/migration.js');
const headerCss = readFileSync(new URL('../css/sumi-library.css', import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const notice = { id: 6, number: 6, title: '在线第 6 话', volume: null, group: null, lang: null };
const selection = { source_id: 'js:qa.komikku', version: '1', base: 'https://serial-qa.invalid', instance: 'initial' };
const source = { id: selection.source_id, enabled: true, version: '1', base_url: selection.base };
const watch = id => ({ id, generation: `gen-${id}`, revision: 2, source_id: source.id, title: `合成${id}`, last_success: Date.now(), pending: [] });
const response = data => ({ ok: true, json: async () => structuredClone(data) });
const target = (action, id) => ({ target: { closest: () => ({ dataset: { watch: action }, closest: () => ({ dataset: { work: id } }) }) } });

test.beforeEach(t => {
  store.route = 'updates'; store.incognito = false; store.updates = [];
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected HTTP'); });
  t.after(() => unmountWatches());
});

test('详情仅读本机，点选后首次检查、失败重试、停止均固定在已选作品', async t => {
  const host = {}, signal = new AbortController().signal;
  const calls = [], work = { id: 'a/b', progress: { updated_ms: 100 } };
  let row = null;
  t.mock.method(globalThis, 'fetch', async (path, opts) => {
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.credentials, 'same-origin');
    const body = opts.body && JSON.parse(opts.body);
    calls.push([opts.method, path, body]);
    if (opts.method === 'GET') return response({ id: work.id, stamp: 100, watch: row, selection });
    if (opts.method === 'PUT') row = { ...watch(work.id), revision: 0, last_success: null };
    if (opts.method === 'DELETE') row = null;
    if (opts.method === 'POST') row = row.revision === 0 ? { ...row, revision: 2, issue: 'network' }
      : { ...watch(work.id), revision: 4 };
    return response({ watch: row });
  });
  await mountWatchToggle(host, work, source, signal);
  assert.match(host.innerHTML, /追更这部/);
  assert.equal(calls.length, 1);
  await host.onclick(target('enable'));
  assert.match(host.innerHTML, /重试检查/);
  assert.deepEqual(calls[1][2], { ...selection, stamp: 100 });
  assert.deepEqual(calls[2][2].ticket, { generation: 'gen-a/b', revision: 0 });
  await host.onclick(target('retry'));
  assert.match(host.innerHTML, /已记录当前目录/);
  await host.onclick(target('stop'));
  assert.match(host.innerHTML, /已停止追更/);
  assert.deepEqual(calls.map(c => c[0]), ['GET','PUT','POST','GET','POST','GET','DELETE','GET']);
  assert.ok(calls.every(c => c[1] === `/api/migration/library/a%2Fb/watch${c[0] === 'POST' ? '/check' : ''}`));
  assert.deepEqual(calls.at(-2)[2], { generation: 'gen-a/b' });
});

test('无痕、来源变化、缺失绑定不能开启追更', async t => {
  const host = {}, signal = new AbortController().signal;
  const status = t.mock.method(watches, 'status', async () => ({ id: 'w', stamp: 10, selection }));
  const work = { id: 'w', progress: { updated_ms: 10 } };
  store.incognito = true;
  await mountWatchToggle(host, work, source, signal);
  assert.equal(status.mock.callCount(), 0);
  store.incognito = false;
  for (const bad of [null, { ...source, enabled: false }, { ...source, base_url: 'https://else.invalid' }]) {
    await mountWatchToggle(host, work, bad, signal);
    assert.doesNotMatch(host.innerHTML, /data-watch="enable"/);
  }
});

test('真实顶层渲染保留旧追更，检查已选不调用原全量检查，新增提醒不计入未读', async t => {
  const host = { isConnected: true, querySelector() {} };
  const root = { querySelector: s => s === '[data-watch-feed]' ? host : null, querySelectorAll: () => [] };
  const legacy = t.mock.method(api, 'checkUpdates', async () => { throw new Error('legacy scan'); });
  t.mock.method(api, 'getUpdates', async () => ({ groups: [{ title: '旧关注', unread_count: 3, health: 'healthy' }] }));
  let rows = [watch('a'), watch('b')];
  const calls = [];
  t.mock.method(watches, 'list', async () => structuredClone(rows));
  t.mock.method(watches, 'check', async row => {
    calls.push(row.id);
    const updated = { ...row, revision: row.revision+2, issue: row.id === 'b' ? 'network' : null,
      pending: row.id === 'b' ? [] : [notice] };
    rows = rows.map(w => w.id === row.id ? updated : w);
    return { watch: updated };
  });
  await renderUpdatesView(root, {});
  await tick();
  assert.match(root.innerHTML,/旧关注/);
  assert.match(root.innerHTML,/3 话未读/);
  assert.match(host.innerHTML,/检查已选（2）/);
  assert.match(root.innerHTML,/class="updates-check-btn sumi-done"[^>]*>[\s\S]*检查更新/);
  assert.match(headerCss,/\.sumi-actions \.sumi-done[^}]*width:auto/);
  assert.deepEqual(calls, []);
  await host.onclick(target('all'));
  assert.deepEqual(calls, ['a','b']);
  assert.equal(legacy.mock.callCount(), 0);
  assert.match(host.innerHTML,/新增 1 话/);
  assert.match(host.innerHTML,/在线第 6 话/);
  assert.match(host.innerHTML,/暂时无法连接来源/);
  assert.match(host.innerHTML,/上次成功检查：刚刚/);
  assert.doesNotMatch(host.innerHTML,/刚刚检查成功/);
  await host.onclick(target('check','b'));
  assert.deepEqual(calls, ['a','b','b']);
  assert.equal(store.updates.length,1);
});

test('确认只发送本次看到的通知 ID，丢响应重读，不发送进度或章节原键', async t => {
  const host = { isConnected:true, querySelector() {} };
  const empty = {}, legacy = {};
  let current = { ...watch('a'), pending: [notice] };
  const requests = [];
  t.mock.method(globalThis,'fetch',async (url, options) => {
    requests.push([url, options.body && JSON.parse(options.body)]);
    if (url.endsWith('/ack')) {
      current = { ...current, revision:4, pending:[{ ...notice,id:7,title:'第七话',number:7 }] };
      throw new Error('reply lost');
    }
    return response({ watches:[current] });
  });
  await mountWatches(host,{},empty,legacy);
  assert.equal(empty.hidden,true);
  await host.onclick(target('ack','a'));
  assert.deepEqual(requests, [ ['/api/migration/updates',undefined],
    ['/api/migration/library/a/watch/ack',{ ticket:{ generation:'gen-a',revision:2 },seen:[6] }],
    ['/api/migration/updates',undefined] ]);
  assert.match(host.innerHTML,/第七话/);
  assert.doesNotMatch(host.innerHTML,/在线第 6 话/);
});

test('批量检查中停止一本并刷新列表，剩余原订阅照常检查，重选及新增项不派发', async t => {
  const host = { isConnected: true, querySelector() {} };
  let rows = ['a','b','c','d','e'].map(watch);
  const calls = [];
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  t.mock.method(watches, 'list', async () => structuredClone(rows));
  t.mock.method(watches, 'stop', async w => {
    rows = rows.filter(r => r.id !== w.id).map(r => r.id === 'd' ? { ...r,generation:'new' } : r);
    rows.push(watch('f'));
  });
  t.mock.method(watches, 'check', async w => {
    calls.push(w.id);
    await wait;
    const updated = { ...w, revision: w.revision+2 };
    rows = rows.map(r => r.id === w.id ? updated : r);
    return { watch: updated };
  });
  await mountWatches(host,{});
  const task = host.onclick(target('all'));
  await tick();
  assert.deepEqual(calls,['a','b']);
  await host.onclick(target('stop','c'));
  release();
  await task;
  assert.deepEqual(calls,['a','b','e']);
  assert.doesNotMatch(host.innerHTML,/合成c/);
  assert.match(host.innerHTML,/合成f/);
});

test('取消使两路在途结果失效，未派发作品不发请求，取消编号和原请求一致', async t => {
  const controller = new AbortController(), requests = [], reported = [];
  t.mock.method(globalThis,'fetch',async (url,opts) => {
    requests.push([url, JSON.parse(opts.body)]);
    if (url.endsWith('/cancel')) return response({ ok:true });
    return new Promise((_,reject) => opts.signal.addEventListener('abort', () => reject(new Error('cancelled'))));
  });
  const task = checkSelected(['a','b','c'].map(watch), controller.signal,w => reported.push(w), () => true);
  await tick();
  controller.abort();
  await task;
  assert.equal(requests.length,4);
  assert.deepEqual(reported,[]);
  for (const [url,body] of requests.slice(0,2)) {
    assert.match(url,/\/(a|b)\/watch\/check$/);
    assert.deepEqual(requests.find(([path]) => path === url.replace('/check','/cancel'))[1],body);
  }
});

test('坏记录及晚到的列表不会覆盖有效订阅，断链不展示空态', async t => {
  const host = { isConnected:true, querySelector() {} }, empty = {};
  let release, count = 0;
  t.mock.method(watches,'list', () => {
    count++;
    if (count === 1) return new Promise(resolve => { release = resolve; });
    if (count === 2) throw new Error('offline');
    return [{ ...watch('b'),issue:'short',held:1,held_examples:[notice] }];
  });
  const stale = mountWatches(host,{},empty);
  await mountWatches(host,{},empty);
  assert.equal(empty.hidden,true);
  assert.match(host.innerHTML,/重新读取/);
  await host.onclick(target('reload'));
  release([]); await stale;
  assert.match(host.innerHTML,/目录不完整/);
  assert.match(host.innerHTML,/待核对 · 第 6 话/);
  assert.doesNotMatch(host.innerHTML,/data-watch="notice"/);
});

const amber = { ...watch('a'), title: '琥珀列车' };
const island = { ...watch('b'), title: '远山与风', source_id: 'js:qa.island',
  pending: [{ ...notice, id: 7, number: 7, title: '旧第七话' }] };
const chapter = { key: '/episodes/b/3', number: 3, volume: null, page: 3, total: 7, read: false, bookmarked: true };

function savePage(source_id, manga_key, page = 3, id = 'b') {
  assert.equal(stageMigrationProgress(id, { source_id, manga_key, chapter: { ...chapter, page }, keep_position: false }), true);
  return waitForMigration(id);
}

test('原页换绑后只重读本机订阅，迟到的列表不能恢复旧提醒，再检查只派发剩下的一本', async t => {
  const host = { isConnected: true, querySelector() {} };
  const stale = Promise.withResolvers(), latest = Promise.withResolvers();
  const requests = [], writes = [];
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    requests.push(`${opts.method} ${url}`);
    if (url === '/api/migration/library/b/progress') {
      writes.push(JSON.parse(opts.body));
      return { ...response({ ok: true }), headers: new Headers({ 'Content-Type': 'application/json' }) };
    }
    if (url === '/api/migration/library/a/watch/check') return response({ watch: { ...amber, revision: 4 } });
    if (url !== '/api/migration/updates') throw new Error('意外访问');
    if (++reads === 1) return response({ watches: [amber, island] });
    if (reads === 2) return stale.promise;
    if (reads === 3) return latest.promise;
    return response({ watches: [{ ...amber, revision: 4 }] });
  });
  await mountWatches(host, {});
  assert.match(host.innerHTML, /检查已选（2）/);
  assert.match(host.innerHTML, /第 7 话/);
  store.notify('migration-watch');
  assert.equal(await savePage('js:qa.harbour', '/series/b'), true);
  assert.doesNotMatch(host.innerHTML, /远山与风|第 7 话|新增 1 话|检查已选（2）/);
  assert.deepEqual(writes, [{ chapter: { ...chapter, updated_ms: writes[0].chapter.updated_ms },
    source_id: 'js:qa.harbour', manga_key: '/series/b', keep_position: false }]);
  assert.ok(Number.isSafeInteger(writes[0].chapter.updated_ms));
  await savePage('js:qa.harbour', '/series/b', 4);
  latest.resolve(response({ watches: [amber] }));
  await tick();
  stale.resolve(response({ watches: [amber, island] }));
  await tick();
  assert.match(host.innerHTML, /琥珀列车/);
  assert.match(host.innerHTML, /检查已选（1）/);
  assert.doesNotMatch(host.innerHTML, /远山与风|第 7 话|新增 1 话|检查已选（2）/);
  await host.onclick(target('check', 'b'));
  await savePage('js:qa.harbour', '/series/b', 5);
  assert.deepEqual(requests, ['GET /api/migration/updates', 'GET /api/migration/updates',
    'POST /api/migration/library/b/progress', 'GET /api/migration/updates',
    'POST /api/migration/library/b/progress', 'POST /api/migration/library/b/progress']);
  await host.onclick(target('all'));
  assert.deepEqual(requests.slice(6), ['POST /api/migration/library/a/watch/check', 'GET /api/migration/updates']);
});

test('同绑定翻页不逐页查询，换作品键在补写确认后才重读，离页与未选作品不查', async t => {
  const host = { isConnected: true, querySelector() {} };
  let rows = [island], skipped = false;
  const list = t.mock.method(watches, 'list', async () => structuredClone(rows));
  const saved = t.mock.method(api, 'saveMigrationProgress', async () => ({ ok: true, skipped }));
  await mountWatches(host, {});
  await savePage(island.source_id, '/series/b');
  await savePage(island.source_id, '/series/b', 4);
  await savePage(island.source_id, '/series/b', 5);
  await savePage(island.source_id, '/series/c', 1, 'c');
  assert.equal(list.mock.callCount(), 2);
  assert.match(host.innerHTML, /旧第七话/);
  skipped = true;
  assert.equal(await savePage(island.source_id, '/series/other'), false);
  assert.equal(list.mock.callCount(), 2);
  assert.match(host.innerHTML, /远山与风/);
  skipped = false;
  rows = [];
  assert.equal(await waitForMigration('b'), true);
  assert.doesNotMatch(host.innerHTML, /远山与风|第 7 话/);
  assert.equal(list.mock.callCount(), 3);
  rows = [{ ...island, generation: 'reborn', revision: 0, pending: [] }];
  store.notify('migration-watch');
  await tick();
  assert.match(host.innerHTML, /远山与风/);
  assert.doesNotMatch(host.innerHTML, /旧第七话/);
  unmountWatches();
  await savePage(island.source_id, '/series/offstage');
  assert.equal(list.mock.callCount(), 4);
  assert.equal(saved.mock.callCount(), 7);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test('同源换作品键时被动首页可能保留旧位置，后续明确翻页仍核对订阅', async t => {
  const host = { isConnected: true, querySelector() {} };
  let rows = [island];
  const list = t.mock.method(watches, 'list', async () => structuredClone(rows));
  const writes = t.mock.method(api, 'saveMigrationProgress', async () => ({ ok: true }));
  await mountWatches(host, {});
  const binding = { source_id: island.source_id, manga_key: '/series/other' };
  stageMigrationProgress('b', { ...binding, chapter: { ...chapter, page: 0 }, keep_position: true });
  await waitForMigration('b');
  assert.match(host.innerHTML, /旧第七话/);
  assert.equal(writes.mock.calls[0].arguments[1].keep_position, true);
  rows = [];
  await savePage(binding.source_id, binding.manga_key, 1);
  assert.doesNotMatch(host.innerHTML, /远山与风|第 7 话/);
  assert.equal(list.mock.callCount(), 3);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test('检查已选前补写确认换绑，旧票据不派发，旧的初始列表也不能复活提醒', async t => {
  const host = { isConnected: true, querySelector() {} };
  const initial = Promise.withResolvers(), updated = Promise.withResolvers();
  let calls = 0;
  t.mock.method(watches, 'list', async () => ++calls === 1 ? initial.promise : calls === 2 ? [island] : updated.promise);
  t.mock.method(api, 'saveMigrationProgress', async () => ({ ok: true }));
  const check = t.mock.method(watches, 'check', async () => { throw new Error('旧订阅不应发出请求'); });
  const opening = mountWatches(host, {});
  await savePage(island.source_id, '/series/b');
  await tick();
  assert.match(host.innerHTML, /旧第七话/);
  stageMigrationProgress('b', { source_id: 'js:qa.harbour', manga_key: '/series/b', chapter });
  const checking = host.onclick(target('all'));
  await tick();
  assert.doesNotMatch(host.innerHTML, /远山与风|旧第七话/);
  updated.resolve([]);
  await checking;
  initial.resolve([island]);
  await opening;
  assert.doesNotMatch(host.innerHTML, /远山与风|旧第七话/);
  assert.equal(check.mock.callCount(), 0);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test('检查前补写的是原绑定进度，等本机确认同一票据后仍派发一次', async t => {
  const host = { isConnected: true, querySelector() {} };
  const delayed = Promise.withResolvers();
  let calls = 0, row = island;
  t.mock.method(watches, 'list', async () => ++calls === 2 ? delayed.promise : [row]);
  t.mock.method(api, 'saveMigrationProgress', async () => ({ ok: true }));
  const check = t.mock.method(watches, 'check', async w => {
    row = { ...w, revision: 4 };
    return { watch: row };
  });
  await mountWatches(host, {});
  stageMigrationProgress('b', { source_id: island.source_id, manga_key: '/series/b', chapter });
  const checking = host.onclick(target('all'));
  await tick();
  assert.equal(check.mock.callCount(), 0);
  delayed.resolve([island]);
  await checking;
  assert.equal(check.mock.callCount(), 1);
  assert.equal(check.mock.calls[0].arguments[0].generation, island.generation);
  assert.match(host.innerHTML, /旧第七话/);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test('在途检查晚于换绑，读回断线也不能复活旧卡或误报空态', async t => {
  const host = { isConnected: true, querySelector() {} }, empty = {}, legacy = {};
  const check = Promise.withResolvers(), write = Promise.withResolvers();
  let rows = [island];
  t.mock.method(watches, 'list', async () => {
    if (!rows) throw new Error('断线');
    return structuredClone(rows);
  });
  t.mock.method(watches, 'check', () => check.promise);
  t.mock.method(api, 'saveMigrationProgress', () => write.promise);
  await mountWatches(host, {}, empty, legacy);
  const batch = host.onclick(target('all'));
  await tick();
  const saving = savePage('js:qa.harbour', '/series/b');
  assert.match(host.innerHTML, /旧第七话/);
  rows = null;
  write.resolve({ ok: true });
  await saving;
  check.resolve({ watch: { ...island, revision: 4 } });
  await batch;
  assert.match(host.innerHTML, /重新读取/);
  assert.doesNotMatch(host.innerHTML, /远山与风|旧第七话/);
  assert.equal(empty.hidden, true);
  rows = [amber];
  await host.onclick(target('reload'));
  assert.match(host.innerHTML, /检查已选（1）/);
  assert.doesNotMatch(host.innerHTML, /远山与风/);
});

test('停止最后一本后才显示原追更空态和检查入口，迟到的旧列表不恢复订阅', async t => {
  const host = { isConnected: true, querySelector() {} }, empty = {}, legacy = {};
  const stale = Promise.withResolvers(), latest = Promise.withResolvers();
  let calls = 0;
  t.mock.method(watches, 'list', async () => ++calls === 1 ? [amber] : calls === 2 ? stale.promise : latest.promise);
  t.mock.method(watches, 'stop', async () => ({ watch: null }));
  await mountWatches(host, {}, empty, legacy);
  assert.equal(legacy.hidden, true);
  store.notify('migration-watch');
  const stopping = host.onclick(target('stop', 'a'));
  await tick();
  assert.equal(empty.hidden, true);
  assert.equal(legacy.hidden, true);
  assert.match(host.innerHTML, /正在读取迁入追更/);
  latest.resolve([]);
  await stopping;
  stale.resolve([amber]);
  await tick();
  assert.equal(empty.hidden, false);
  assert.equal(legacy.hidden, false);
  assert.match(host.innerHTML, /从迁入书架选择/);
  assert.doesNotMatch(host.innerHTML, /琥珀列车|检查已选/);
  assert.equal(calls, 3);
});

function reading(t) {
  const w = { ...watch('a'),pending:[notice] };
  const progress = { number:5,key:'online-5',page:3,total:7,updated_ms:101,read:false,bookmarked:true };
  const work = { id:'a',title:'琥珀列车',viewer:'rtl',progress,binding:{ source_id:source.id,manga_key:'amber' },chapters:[{ ...progress,has_position:true }] };
  const status = { id:'a', watch:w, stamp:101, available:true, instance:'first' };
  const reply = { id:'a', generation:w.generation, revision:w.revision, notice:6, stamp:101, source_id:source.id, instance:'first',
    manga_key:'amber',chapter_key:'online-6',pages:[{index:0,url:'synthetic'}],
    chapters:[6,5].map(n => ({ key:`online-${n}`,title:`在线第 ${n} 话`,chapter_number:n })) };
  t.mock.method(api,'getMigrationWork',async () => ({work:structuredClone(work)}));
  t.mock.method(watches,'status',async () => structuredClone(status));
  const fetch = t.mock.method(watches,'open',async () => structuredClone(reply));
  const controller = new AbortController();
  return { w, work, status, reply, fetch, controller, run: () => readNotice(w,notice,controller.signal) };
}

test('首话使用真实迁入阅读入口，保留目录，首页不继承旧话书签、页码或已读', async t => {
  const f = reading(t);
  const { work,chapters,index,pages } = await f.run();
  let result;
  await startReader({work,actions:{ async openReader(opts){ result=opts; } }}, source, {key:'amber',title:work.title}, chapters,index,0,pages,null);
  assert.equal(result.migrationId,'a');
  assert.equal(result.migrationChapter,null);
  assert.equal(result.migrationViewer,'rtl');
  assert.equal(result.startPage,0);
  assert.equal(result.chapterKey,'online-6');
  assert.equal(result.chapterIndex,1);
  assert.equal(result.chapters.length,2);
  assert.equal(f.work.progress.page,3);
  assert.equal(f.work.progress.bookmarked,true);
});

test('误绑、重复键、错卷、短页表、已读历史和未确认通知都禁止打开', async t => {
  const f=reading(t);
  const original=structuredClone(f.reply);
  for (const change of [r=>{r.manga_key='switched'},r=>{r.chapter_key='old'},r=>{r.chapters[0].volume_number=3},
    r=>{r.chapters.push(r.chapters[0])},r=>{r.pages=[]},r=>{r.pages[0].index=1},r=>{r.pages[0].url=''}]) {
    Object.assign(f.reply,structuredClone(original));
    change(f.reply);
    await assert.rejects(f.run());
  }
  Object.assign(f.reply,original);
  f.work.chapters.push({ key:'online-6',page:2,has_position:true });
  await assert.rejects(f.run());
  f.status.watch = { ...f.w,pending:[] };
  const calls = f.fetch.mock.callCount();
  await assert.rejects(f.run());
  assert.equal(f.fetch.mock.callCount(),calls);
});

test('打开中换绑、停止、切换无痕和取消即使有迟到成功回包也不打开', async t => {
  const f=reading(t);
  for (const change of [()=>{f.work.binding.manga_key='changed'},()=>{f.status.watch={...f.w,generation:'other'}},
    ()=>{f.status.available=false},()=>{store.incognito=true},()=>{f.controller.abort()}]) {
    f.status.watch=f.w; f.status.available=true; store.incognito=false; f.work.binding.manga_key='amber';
    f.fetch.mock.mockImplementation(async () => {change();return structuredClone(f.reply)});
    await assert.rejects(f.run());
  }
});

test('同名同版本脚本在取页或打开前被更换时，不接收旧回包', async t => {
  const f = reading(t);
  f.reply.instance = 'replaced';
  await assert.rejects(f.run());
  f.reply.instance = 'first';
  f.fetch.mock.mockImplementation(async (_, id, instance) => {
    assert.equal(id, notice.id);
    assert.equal(instance, 'first');
    f.status.instance = 'replaced';
    return structuredClone(f.reply);
  });
  await assert.rejects(f.run());
  assert.equal(f.fetch.mock.callCount(),2);
});

test('相同卷话已有阅读位置或书签时，打开前即回到历史路径，不向来源取页', async t => {
  const f = reading(t);
  f.work.chapters.push({ key: 'prior-key',number:6,volume:null,page:0,bookmarked:true });
  await assert.rejects(f.run(),/已有历史/);
  assert.equal(f.fetch.mock.callCount(),0);
});
