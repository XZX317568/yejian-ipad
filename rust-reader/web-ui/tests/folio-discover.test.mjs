import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { api } from '../js/api.js';
import { store } from '../js/state.js';
import { openOnlineMangaModal } from '../js/views/discover.js';
import { classicDiscover, renderFolioDiscover, resultsHtml } from '../js/views/folio-discover.js';
import { editionPicker, workHtml } from '../js/views/folio-discover-detail.js';

const sources = [{ id: 'a', name: '北' }, { id: 'b', name: '南' }, { id: 'c', enabled: false }];
const editions = sources.slice(0, 2).map(({ id, name }) => ({
  source_id: id, source_name: name, manga: { title: '江河', authors: ['水'], key: id + '1' },
}));
function globalFor(t, key, value) {
  const old = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, value });
  t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
}

test('经典入口仅匹配 classic=1；版本汇总转义站点内容', t => {
  const location = { search: '?classic=0' };
  globalFor(t, 'location', location);
  assert.equal(classicDiscover(), false);
  location.search = '?page=1&classic=1';
  assert.equal(classicDiscover(), true);
  const html = resultsHtml([{ title: '<img>', candidates: editions }]);
  assert.match(html, /&lt;img&gt;/);
  assert.match(html, /2 个版本/);
  assert.equal(html.match(/data-work=/g).length, 1);
});

test('详情选中版本、倒序原索引、进度失败时禁止覆盖收藏', () => {
  const picker = editionPicker(editions, 1, new Map([[1, 12]]));
  assert.match(picker, /推荐 · 北/);
  assert.match(picker, /aria-pressed="true" disabled>\s*南\s*· 12 章/);
  const html = workHtml({ cur: editions[1], manga: editions[1].manga, tags: [], picker,
    orderedChapters: [{ ch: { key: 'x', title: '<序章>' }, idx: 7 }], chapterStates: {},
    stateError: true, inLibrary: false });
  assert.match(html, /data-online-read-idx="7"/);
  assert.match(html, /data-online-dl-idx="7"/);
  assert.match(html, /&lt;序章&gt;/);
  assert.match(html, /id="online-toggle-shelf"[^>]+disabled/);
});

test('真实搜索聚合只用启用源，旧查询晚到不能污染新结果，单源筛选保留', async t => {
  globalFor(t, 'MutationObserver', class { observe() {} disconnect() {} });
  const elements = new Map();
  const root = { querySelector(key) {
    if (!elements.has(key)) elements.set(key, {});
    return elements.get(key);
  } };
  const container = { firstElementChild: root, contains: node => node === root };
  const seen = [], browsed = [];
  let finish, detail, filter;
  const slow = new Promise(resolve => { finish = resolve; });
  t.mock.method(api, 'globalSearch', async ({ query, source_ids: [id] }) => {
    seen.push(id);
    if (query === '旧') await slow;
    return { results: [{ source_id: id, entries: [{ title: query, authors: ['水'], key: id }] }] };
  });
  t.mock.method(api, 'getSourceListings', async () => [{ id: 'hot', name: '人气' }]);
  t.mock.method(api, 'getSourceFilters', async () => ({ filters: [{ id: 'tag' }] }));
  t.mock.method(api, 'browseSource', async (id, params) => { browsed.push([id, params]); return { entries: [] }; });
  await renderFolioDiscover(container, { sources: () => sources, detail: (...args) => { detail = args; },
    filters: (specs, values, apply) => { filter = apply; } });
  const click = dataset => root.onclick({ target: { closest: () => ({ dataset }) } });
  const submit = value => {
    elements.get('input').value = value;
    elements.get('form').onsubmit({ preventDefault() {} });
  };
  submit('旧');
  await tick();
  submit('江河');
  await tick();
  finish();
  await tick();
  assert.deepEqual(seen, ['a', 'b', 'a', 'b']);
  assert.match(elements.get('.fd-books').innerHTML, /江河/);
  click({ work: '0' });
  assert.equal(detail[0], 'a');
  assert.equal(detail[2].backupCandidates[0].source_id, 'b');
  await click({ source: '1' });
  click({ fd: 'filters' });
  filter({ tag: '行旅' });
  assert.deepEqual(browsed.at(-1), ['b', { query: null, listing_id: 'hot', filters: { tag: '行旅' }, page: 1 }]);
});

test('零来源点击试读，安装随包脚本后刷新；添加来源打开管理器', async t => {
  const calls = [];
  const nodes = {};
  const root = { querySelector: key => nodes[key] ||= {} };
  const container = { firstElementChild: root };
  globalFor(t, 'document', { getElementById: () => null });
  t.mock.method(globalThis, 'fetch', async url => {
    assert.ok(url.pathname.endsWith('/sources/peppercarrot.js'));
    return new Response('sample', { headers: { 'content-type': 'application/javascript' } });
  });
  t.mock.method(api, 'importJsSource', async body => calls.push(body));
  await renderFolioDiscover(container, {
    sources: () => [], reload: () => calls.push('reload'), manage: () => calls.push('manage'),
  });
  const click = fd => root.onclick({ target: { closest: () => ({ dataset: { fd } }) } });
  await click('sample');
  await click('manage');
  assert.deepEqual(calls, [{ script: 'sample', filename: 'peppercarrot.js' }, 'reload', 'manage']);
});

test('详情与章节须同一作品：拒绝错源、错键及宿主身份错误；普通断网仍可用原摘要', async t => {
  const body = { isConnected:true, classList:{ add(){} }, addEventListener(){},
    querySelector:() => ({ addEventListener(){} }) };
  const panel = { addEventListener(){}, removeEventListener(){},
    querySelector:key => key === '#online-manga-body' ? body : null };
  const modal = { appendChild(){}, querySelector:() => null };
  globalFor(t,'window',{ matchMedia:() => ({matches:false}) });
  globalFor(t,'document',{
    addEventListener(){}, removeEventListener(){},
    getElementById:id => id === 'modal-root' ? modal : id === 'folio-discover-style' ? {} : null,
    createElement:() => ({classList:{contains:()=>false},addEventListener(){},querySelector:()=>panel}),
  });
  const work = { key:'204', title:'原作' };
  let response;
  t.mock.method(api,'getSourceManga',async () => {
    if (response instanceof Error) throw response;
    return response;
  });
  t.mock.method(api,'getSourceChapters',async () => [{key:'2041',title:'原章'}]);
  t.mock.method(api,'getOnlineWorkState',async () => ({in_library:false,chapters:{}}));
  t.mock.method(api,'getDownloads',async () => ({tasks:[]}));
  t.mock.method(api,'getLibrary',async () => ({books:[]}));
  const open = async result => {
    response = result;
    openOnlineMangaModal('mihon:east:42',work,{});
    await tick();
  };
  for (const result of [{key:'777',title:'错书'}, {manga:{...work,source_id:'mihon:west:42'}},
    Object.assign(Error('conflict'),{code:'manga_identity_mismatch'})]) {
    await open(result);
    assert.match(body.innerHTML,/作品与所选作品不符/);
    assert.match(body.innerHTML,/online-retry/);
    assert.doesNotMatch(body.innerHTML,/错书|原章|data-online-read|data-online-dl|online-toggle-shelf/);
  }
  await open(Error('ordinary network error'));
  assert.match(body.innerHTML,/data-online-read-idx="0"/);
  assert.match(body.innerHTML,/原章/);
});

test('书架进入后按链接补齐版本，按实际来源续读；等待关联完成再交给阅读器', async t => {
  let remember, release, opened, switchSource;
  const waiting = new Promise(resolve => { release = resolve; });
  t.mock.method(api, 'linkEditions', value => { remember = value; return waiting; });
  const buttons = {};
  const body = { isConnected: true, classList: { add() {} },
    addEventListener(type, fn) { switchSource = fn; },
    querySelector(id) { return { addEventListener(type, fn) { buttons[id] = fn; } }; } };
  const panel = { addEventListener() {}, removeEventListener() {},
    querySelector: key => key === '#online-manga-body' ? body : null };
  const modal = { appendChild() {}, querySelector: () => null };
  globalFor(t, 'window', { matchMedia: () => ({ matches: false }) });
  globalFor(t, 'document', {
    addEventListener() {}, removeEventListener() {},
    getElementById: id => id === 'modal-root' ? modal : id === 'folio-discover-style' ? {} : null,
    createElement: () => ({ classList: { contains: () => false }, addEventListener() {}, querySelector: () => panel }),
  });
  const config = store.networkConfig;
  store.networkConfig = {};
  t.after(() => { store.networkConfig = config; });
  const calls = [];
  t.mock.method(api, 'getSourceManga', async id => editions.find(e => e.source_id === id).manga);
  t.mock.method(api, 'getSourceChapters', async id => [{ key: id + '-ch', title: '秋' }]);
  t.mock.method(api, 'getOnlineWorkState', async (id, key) => {
    calls.push([id, key]);
    return { in_library: true, links: { stable_key: 'a::a1', editions: editions.map(e => ({
      source_id: e.source_id, source_name: e.source_name, manga_key: e.manga.key, title: e.manga.title,
    })) }, work: { last_chapter_key: id + '-ch', last_page: id === 'b' ? 8 : 2,
      last_page_fraction: 0.32 } };
  });
  openOnlineMangaModal('a', editions[0].manga, { openReader: opts => { opened = opts; } });
  await tick();
  assert.match(body.innerHTML, /南/);
  switchSource({ target: { closest: () => ({ getAttribute: () => '1' }) } });
  await tick();
  assert.deepEqual(calls, [['a', 'a1'], ['b', 'b1']]);
  assert.match(body.innerHTML, /已收藏/);
  assert.match(body.innerHTML, /第 9 页/);
  const queue = [];
  t.mock.method(api, 'getDownloads', async () => ({ tasks:[] }));
  t.mock.method(api, 'getLibrary', async () => ({ books:[] }));
  t.mock.method(api, 'enqueueDownload', async data => {
    queue.push(data);
    return {task:{...data,status:'queued',id:'download-1'}};
  });
  await buttons['#online-dl-all']({ currentTarget: {} });
  assert.equal(queue[0].source_id, 'b');
  assert.equal(queue[0].chapter_key, 'b-ch');
  assert.equal(queue[0].manga_key, 'b1');
  buttons['#online-read-first']();
  await tick();
  assert.equal(remember.active.source_id, 'b');
  assert.deepEqual(remember.candidates.map(e => e.source_id), ['a']);
  assert.equal(opened, undefined);
  release();
  await tick();
  assert.equal(opened.sourceId, 'b');
  assert.equal(opened.stableSourceId, 'a');
  assert.equal(opened.stableMangaKey, 'a1');
  assert.equal(opened.startPage, 8);
  assert.equal(opened.pageFraction, 0.32);
  assert.deepEqual(opened.backupCandidates.map(c => c.source_id), ['a']);
});


test('普通来源名保留与号，不把查询串或域名带进结果', () => {
  const html = source_name => resultsHtml([{title:'T',candidates:[{...editions[0],source_name}]}]);
  assert.match(html('Pepper&Carrot'), /Pepper&amp;Carrot/);
  for(const name of ['local?token=ignored','user@example.org','api.example.org','127.0.0.1']) {
    assert.match(html(name),/漫画来源/);
  }
});


test('中英文试读包分开安装，只替换内置语言标记', async () => {
  const { chineseEdition } = await import('../js/views/source-directory.js');
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../sources/peppercarrot.js',import.meta.url),'utf8');
  const read = text => {
    let result;
    Function('registerSource',text)(value=>{result=value;});
    return [result.id, result.lang];
  };
  assert.deepEqual(read(source),['live.peppercarrot','en']);
  assert.deepEqual(read(chineseEdition(source)),['live.peppercarrot-zh','zh-Hans']);
  assert.throws(()=>chineseEdition(''));
  assert.throws(()=>chineseEdition(source+source));
});
