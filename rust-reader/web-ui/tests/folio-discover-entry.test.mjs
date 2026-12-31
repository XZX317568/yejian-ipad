import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setImmediate as tick } from 'node:timers/promises';
import { api } from '../js/api.js';
import { store } from '../js/state.js';
import { renderFolioDiscover } from '../js/views/folio-discover.js';
import { openOnlineMangaModal } from '../js/views/discover.js';

// Synthetic same-server, same-name sources. Language never changes the keys.
const sources = ['zh', 'en'].map((lang, i) => ({
  id: `mihon:room:${i + 20}`, server_id: 'room', name: '山与海', lang,
  ecosystem: 'suwayomi_mihon', enabled: true,
}));
const entries = [
  { key: 'river', title: '夜航', authors: ['林'] },
  { key: 'sea', title: '夜航', authors: ['夏 山'] },
  { key: 'day', title: '白昼', authors: ['秋'] },
];
const element = () => ({ value: '', hidden: false, focus() {}, select() {}, blur() {} });

function globalFor(t, key, value) {
  const old = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, value });
  t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
}

async function setup(t, respond = () => ({ entries: [] }), render = renderFolioDiscover, inventory = sources) {
  let nodes = {}, local = {}, cards = [], html = '', apply;
  const get = key => {
    if (!nodes[key]) {
      nodes[key] = element();
      if (key === '.fd-find') nodes[key].querySelector = k => local[k] ??= element();
      if (key === '.fd-books') {
        let books = '';
        Object.defineProperty(nodes[key], 'innerHTML', {
          get: () => books,
          set(value) {
            books = value;
            cards = [...value.matchAll(/data-work="(\d+)"/g)].map(([, work]) => ({ dataset: { work }, hidden: false }));
          },
        });
      }
    }
    return nodes[key];
  };
  const root = {
    get innerHTML() { return html; },
    set innerHTML(value) { html = value; nodes = {}; local = {}; cards = []; },
    querySelector: get,
    querySelectorAll: key => key.includes('[data-work]') ? cards :
      [get('form'), get('.fd-tools'), get('.fd-result-line'), get('.fd-pager')],
  };
  const container = { firstElementChild: root };
  const calls = [], details = [];
  t.mock.method(api, 'getSourceListings', async () => [{ id: 'hot', name: '热门' }, { id: 'new', name: '新作' }]);
  t.mock.method(api, 'getSourceFilters', async () => ({ filters: [{ id: 'genre' }] }));
  t.mock.method(api, 'browseSource', async (id, params, { signal }) => {
    calls.push({ id, params, signal });
    return respond(params, id) ?? { entries, has_next_page: true };
  });
  await render(container, {
    sources: () => inventory, servers: () => [{ id: 'room', name: '书室' }],
    filters: (_, draft, submit) => { apply = submit; },
    detail: (...args) => details.push(args),
  });
  const click = dataset => root.onclick({ target: { closest: () => ({
    dataset, hidden: dataset.work == null ? false : cards[dataset.work]?.hidden,
  }) } });
  const action = fd => {
    const options = get('.fd-options').innerHTML || '';
    const query = options.match(/data-find-query="([^"]*)"/)?.[1];
    // Test keywords here contain no entities; escaping is checked separately.
    return click({ fd, ...(fd === 'find-page' && query !== undefined ? { findQuery: query } : {}) });
  };
  const search = async value => {
    get('input').value = value;
    get('form').onsubmit({ preventDefault() {} });
    await tick();
  };
  const filter = async value => { action('filters'); apply(value); await tick(); };
  return { get, click, action, search, filter, calls, details, root, container,
    local: key => get('.fd-find').querySelector(key), cards: () => cards, html: () => html };
}

const normal = params => params.query ? { entries: [] } : undefined;

test('公开基线2b5b8f2同输入旧版对照：点前/页头无语言，成功空搜丢失回页入口', async t => {
  const path = 'rust-reader/web-ui/js/views/folio-discover.js';
  const source = execFileSync('git', ['show', `2b5b8f245fbc8ca44b6e4c0643789abb7dbf893e:${path}`], { encoding: 'utf8' });
  const module = source.replace(/from '([^']+)'/g, (_, specifier) =>
    `from '${new URL(specifier, new URL('../js/views/folio-discover.js', import.meta.url)).href}'`);
  const before = await import('data:text/javascript;base64,' + Buffer.from(module).toString('base64'));
  const h = await setup(t, normal, before.renderFolioDiscover);
  const directory = h.html().split('class="fd-directory"')[1];
  assert.doesNotMatch(directory, /中文|英语/);
  await h.click({ source: '0' });
  assert.match(h.html(), /<h2>山与海<\/h2>/);
  await h.action('next');
  await h.search('夏山');
  assert.equal(h.get('.fd-options').innerHTML, '');
  assert.equal(h.get('.fd-books').innerHTML, '');
  assert.match(h.get('.fd-status').textContent, /没有符合/);
  console.log('旧版同输入：第2页 → 夏山空搜 → 无回页入口，语言不可见（Node合成观察）');
});

test('同名多语点前可读、单源页头确认；zh不猜简繁，恶意名称/语言不泄露', async t => {
  const h = await setup(t, normal, renderFolioDiscover, [...sources,
    { ...sources[0], id: 'aix:cn', lang: 'zh-Hans', name: '木&雨' },
    { ...sources[0], id: 'aix:tw', lang: 'zh_Hant', name: '<画册>' },
    { ...sources[0], id: 'aix:bad', lang: 'user@example.org?secret=x', name: 'https://user@example.org?id=private' },
  ]);
  const directory = h.html().split('class="fd-directory"')[1];
  assert.match(directory, /data-source="0">\s*<span>山与海<small[^>]*>中文 ·/);
  assert.match(directory, /data-source="1">\s*<span>山与海<small[^>]*>英语 ·/);
  assert.match(directory, /木&amp;雨.*简体中文/);
  assert.match(directory, /&lt;画册&gt;.*繁体中文/);
  assert.match(directory, /漫画来源.*未标注/);
  assert.doesNotMatch(directory, /example\.org|secret|private|aix:|mihon:/);
  await h.click({ source: '0' });
  assert.match(h.html(), /<h2>山与海 · 中文<\/h2>/);
  await h.action('back');
  await h.click({ source: '1' });
  assert.match(h.html(), /<h2>山与海 · 英语<\/h2>/);
  assert.equal(h.calls.at(-1).id, sources[1].id);
});

test('成功空搜一步按作者回原第2页，保留同名键；退出不请求并恢复筛选/分页', async t => {
  const h = await setup(t, normal);
  await h.click({ source: '0' });
  await h.filter({ genre: '行旅' });
  await h.action('next');
  await h.search('夏山');
  assert.match(h.get('.fd-status').textContent, /来源搜索没有找到作品/);
  assert.doesNotMatch(h.get('.fd-status').textContent, /失败|不支持/);
  assert.equal(h.get('.fd-books').hidden, true);
  assert.match(h.get('.fd-options').innerHTML, /回到第 2 页查找/);
  const requests = h.calls.length;
  await h.action('find-page');
  assert.equal(h.local('input').value, '夏山');
  assert.deepEqual(h.cards().map(c => c.hidden), [true, false, true]);
  assert.match(h.local('[role=status]').textContent, /第 2 页 · 1 \/ 3 部/);
  await h.click({ work: '0' });
  assert.equal(h.details.length, 0);
  await h.click({ work: '1' });
  assert.equal(h.details[0][0], sources[0].id);
  assert.equal(h.details[0][1].key, 'sea');
  assert.deepEqual(h.details[0][2].backupCandidates, []);
  h.local('input').value = '夜航'; h.local('input').oninput();
  assert.deepEqual(h.cards().map(c => c.hidden), [false, false, true]);
  h.local('input').value = ''; h.local('form').onsubmit({ preventDefault() {} });
  assert.deepEqual(h.cards().map(c => c.hidden), [false, false, false]);
  h.local('button').onclick();
  assert.equal(h.get('input').value, '');
  assert.equal(h.get('.fd-pager').hidden, false);
  assert.equal(h.calls.length, requests);
  await h.action('next');
  assert.deepEqual(h.calls.at(-1).params, { query: null, listing_id: 'hot', filters: { genre: '行旅' }, page: 3 });
  console.log('修后同输入：中文点前可见，第2页 → 夏山空搜 → 一步命中sea；查找/退出新增请求0');
});

test('回页点选接现有真实详情函数：按原来源/作品请求，显示三个原章节键的目录', async t => {
  const h = await setup(t, normal);
  await h.click({ source: '0' });
  await h.search('夏山');
  await h.action('find-page');
  await h.click({ work: '1' });
  const body = { isConnected: true, classList: { add() {} }, addEventListener() {},
    querySelector: () => ({ addEventListener() {} }) };
  const panel = { addEventListener() {}, removeEventListener() {}, querySelector: () => body };
  globalFor(t, 'window', { matchMedia: () => ({ matches: false }) });
  globalFor(t, 'document', {
    addEventListener() {}, removeEventListener() {},
    getElementById: id => id === 'modal-root' ? { appendChild() {}, querySelector: () => null } : null,
    createElement: () => ({ classList: { contains: () => false }, addEventListener() {}, querySelector: () => panel }),
  });
  const config = store.networkConfig; store.networkConfig = {};
  t.after(() => { store.networkConfig = config; });
  const keys = [], chapters = ['sea/one', 'sea/two', 'sea/three'].map((key, i) => ({ key, title: `第${i + 1}话` }));
  t.mock.method(api, 'getSourceManga', async (id, key) => { keys.push(['detail', id, key]); return entries[1]; });
  t.mock.method(api, 'getSourceChapters', async (id, key) => { keys.push(['chapters', id, key]); return chapters; });
  t.mock.method(api, 'getOnlineWorkState', async () => ({ in_library: false, chapters: {} }));
  t.mock.method(api, 'getDownloads', async () => ({ tasks: [] }));
  t.mock.method(api, 'getLibrary', async () => ({ books: [] }));
  const [id, manga, options] = h.details[0];
  openOnlineMangaModal(id, manga, {}, options);
  await tick();
  assert.deepEqual(keys, [['detail', sources[0].id, 'sea'], ['chapters', sources[0].id, 'sea']]);
  for (const chapter of chapters) assert.ok(body.innerHTML.includes(chapter.key));
  assert.match(body.innerHTML, /显示 3 \/ 3 话/);
});

test('重复空搜保留最近非空搜索页；带空搜原词而非后来编辑的草稿，退出恢复该页搜索', async t => {
  const h = await setup(t, params => params.query === '夜航' ? { entries, has_next_page: true } : normal(params));
  await h.click({ source: '0' });
  await h.search('夜航');
  await h.action('next');
  await h.search('不存在');
  await h.search('夏山');
  h.get('input').value = '后来草稿';
  await h.action('find-page');
  assert.equal(h.local('input').value, '夏山');
  assert.equal(h.get('input').value, '夜航');
  assert.match(h.local('[role=status]').textContent, /第 2 页/);
  const count = h.calls.length;
  h.local('button').onclick();
  assert.equal(h.calls.length, count);
  assert.equal(h.get('input').value, '夜航');
  await h.action('next');
  assert.deepEqual(h.calls.at(-1).params, { query: '夜航', listing_id: null, filters: {}, page: 3 });
});

test('初始空页及换榜单/筛选/来源、离开后无旧快照；清空回车不借旧搜索页', async t => {
  for (const kind of ['initial', 'listing', 'filter', 'source', 'leave', 'clear']) {
    await t.test(kind, async t => {
      let empty = kind === 'initial';
      const h = await setup(t, params => empty || params.query ? { entries: [] } : undefined);
      await h.click({ source: '0' });
      await h.search('夏山');
      if (kind !== 'initial') {
        empty = true;
        if (kind === 'listing') await h.click({ listing: '1' });
        if (kind === 'filter') await h.filter({ genre: '新' });
        if (kind === 'source') { await h.action('back'); await h.click({ source: '1' }); }
        if (kind === 'leave') {
          h.container.firstElementChild = { querySelector: () => element() };
          await renderFolioDiscover(h.container, { sources: () => [] });
          h.container.firstElementChild = h.root;
          await renderFolioDiscover(h.container, { sources: () => sources, servers: () => [] });
          await h.click({ source: '0' });
        }
        if (kind === 'clear') { h.get('input').value = ''; h.get('input').oninput(); await h.search(''); }
        await h.search('夏山');
      }
      assert.doesNotMatch(h.get('.fd-options').innerHTML, /find-page/);
      assert.match(h.get('.fd-status').textContent, /来源搜索没有找到作品/);
      assert.equal(h.get('.fd-books').innerHTML, '');
    });
  }
});

test('旧请求晚到不能覆盖空搜/查找/新源；既有等待及失败仍可主动查找', async t => {
  const slow = Promise.withResolvers();
  const h = await setup(t, params => params.query === '慢' ? slow.promise :
    params.query === '失败' ? Promise.reject(Error('network')) : normal(params));
  await h.click({ source: '0' });
  await h.search('慢');
  assert.match(h.get('.fd-status').textContent, /正在搜索来源/);
  await h.search('夏山');
  slow.resolve({ entries: [{ key: 'late', title: '迟到' }] });
  await tick();
  assert.match(h.get('.fd-status').textContent, /来源搜索没有找到作品/);
  assert.doesNotMatch(h.get('.fd-books').innerHTML, /迟到/);
  await h.action('find-page');
  h.local('button').onclick();
  await h.search('失败');
  assert.match(h.get('.fd-status').textContent, /来源搜索失败/);
  assert.match(h.get('.fd-options').innerHTML, /reload.*find-shelf.*find-page/);
  await h.action('find-page');
  assert.equal(h.local('input').value, '失败');
  h.local('button').onclick();
  await h.action('back');
  await h.click({ source: '1' });
  assert.equal(h.calls.at(-1).id, sources[1].id);
  assert.equal(h.get('input').value, '');
});

test('空搜关键词转义于回页动作，不进入代码或新请求', async t => {
  const h = await setup(t, normal);
  await h.click({ source: '0' });
  await h.search('"<svg onload=bad>&');
  assert.match(h.get('.fd-options').innerHTML, /data-find-query="&quot;&lt;svg onload=bad&gt;&amp;"/);
  assert.doesNotMatch(h.get('.fd-options').innerHTML, /<svg/);
  assert.equal(h.calls.length, 2);
});
