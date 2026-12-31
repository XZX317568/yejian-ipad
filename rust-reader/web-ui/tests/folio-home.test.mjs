import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { api } from '../js/api.js';
import { bridge } from '../js/bridge.js';

const storage = { length: 0, getItem: () => null };
Object.defineProperty(globalThis, 'localStorage', { value: storage });
globalThis.window = Object.assign(new EventTarget(), { localStorage: storage, scrollTo() {} });
globalThis.document = Object.assign(new EventTarget(), { getElementById: () => null, querySelector: () => null });
const { renderFolioHome } = await import('../js/views/folio-home.js');
const { store } = await import('../js/state.js');

function fixture(t) {
  Object.assign(store, { route: 'home', libraryQuery: '保留', libraryCategory: '科幻', books: [], onlineWorks: [] });
  const data = { books: [], works: [], migrated: { total: 0 } };
  const calls = [];
  const actions = Object.fromEntries(['openReader', 'openOnlineMangaModal', 'importPaths', 'importFiles',
    'refreshCurrentView', 'openCommandPalette'].map(name => [name, (...args) => calls.push([name, ...args])]));
  t.mock.method(api, 'getLibrary', async query => {
    data.query = query;
    return { books: data.books };
  });
  t.mock.method(api, 'listOnlineWorks', async () => ({ works: data.works }));
  t.mock.method(api, 'getMigrationOverview', async () => data.migrated);
  const results = { innerHTML: '' };
  const root = { isConnected: true, querySelectorAll: () => [],
    querySelector: selector => selector === '.folio-results' ? results : null };
  const container = { querySelector: () => root, innerHTML: '' };
  const render = (isCurrent = () => true) => renderFolioHome(container, actions, { isCurrent });
  const click = (action, heroOpen) => {
    const btn = { dataset: { action, heroOpen }, closest: () => btn };
    return root.onclick({ target: btn });
  };
  t.after(() => { root.isConnected = false; store.route = 'library'; store.notify('route'); });
  return { data, calls, render, click, container };
}

test('空架提供发现与导入，原生路径、浏览器文件与取消分别处理', async t => {
  const { render, container, click, calls } = fixture(t);
  await render();
  assert.match(container.innerHTML, /folio-landscape/);
  assert.doesNotMatch(container.innerHTML, /data-hero-open/);
  const picks = [{ kind: 'paths', paths: ['test.cbz'] }, { kind: 'files', files: [{}] }, null];
  t.mock.method(bridge, 'pickFiles', async (type, opts) => {
    assert.equal(type, 'archives');
    assert.equal(opts.multiple, true);
    return picks.shift();
  });
  for (let i = 0; i < 3; i++) await click('import');
  assert.deepEqual(calls, [['importPaths', ['test.cbz']], ['importFiles', [{}]]]);
  await click('discover');
  assert.equal(store.route, 'discover');
});

test('首页不继承筛选，排除私密与移除项；未读与完读不占续读位', async t => {
  const { data, render, click, calls, container } = fixture(t);
  t.mock.method(storage, 'getItem', () => '["private"]');
  data.books = [
    { id: 'private', title: '私藏' }, { id: 'gone', removed: true, title: '已删除' },
    { id: 'done', completed: true }, { id: 'unread', explicitly_unread: true },
    { id: 'visible', title: '<漫画>' },
  ].map((book, i) => ({ last_read_at: 30 - i, current_page: 4, page_count: 20, ...book }));
  await render();
  assert.deepEqual(data.query, { q: '', category: '', sort: 'updated', includeTrash: false });
  assert.equal(store.libraryCategory, '科幻');
  assert.doesNotMatch(container.innerHTML, /私藏|已删除|<漫画>/);
  assert.match(container.innerHTML, /folio-lead" data-hero-open="visible"/);
  assert.match(container.innerHTML, /&lt;漫画&gt;/);
  assert.match(container.innerHTML, /第 5 页，共 20 页/);
  await click('hero-read', 'visible');
  assert.deepEqual(calls, [['openReader', { bookId: 'visible', title: '<漫画>' }]]);
  await click('hero-detail', 'visible');
  assert.equal(store.route, 'detail');
  assert.equal(store.routeParams.bookId, 'visible');
});

test('首页续读不把作品第 2 页的比例借给章节第 5 页，详情保留来源与封面', async t => {
  const { data, render, click, calls, container } = fixture(t);
  data.works = [{ source_id: 's', manga_key: 'm', title: '连载', in_library: true,
    last_chapter_key: 'c', last_read_at: 20, last_page: 2, last_page_count: 20,
    last_page_fraction: .25, cover_url: '/api/cover/m' }];
  t.mock.method(api, 'getSourceChapters', async () => ({ chapters: [{ key: 'c' }] }));
  t.mock.method(api, 'getOnlineWorkState', async () => ({ chapters: { c: { current_page: 5 } } }));
  await render();
  assert.match(container.innerHTML, /folio-lead" data-hero-open="online::s::m"/);
  await click('hero-read', 'online::s::m');
  assert.equal(calls[0][0], 'openReader');
  assert.equal(calls[0][1].chapterKey, 'c');
  assert.equal(calls[0][1].sourceId, 's');
  assert.equal(calls[0][1].mangaKey, 'm');
  assert.equal(calls[0][1].startPage, 5);
  assert.equal(calls[0][1].pageFraction, 0);
  assert.equal(calls[0][1].expectedPageCount, 20);
  await click('hero-detail', 'online::s::m');
  assert.equal(calls[1][0], 'openOnlineMangaModal');
  assert.equal(calls[1][1], 's');
  assert.equal(calls[1][2].cover_url, '/api/cover/m');
});

for (const [label, row, fraction] of [
  ['同话同页同页数的旧记录恢复作品比例', { current_page: 2, page_count: 20 }, .25],
  ['章节自身比例优先于同页作品旧值', { current_page: 2, page_count: 20, page_fraction: .625 }, .625],
  ['章节自身零比例也是有效落点', { current_page: 2, page_count: 20, page_fraction: 0 }, 0],
]) {
  test(`首页 openReader：${label}`, async t => {
    const { data, render, click, calls } = fixture(t);
    data.works = [{ source_id: 's', manga_key: 'm', title: '连载', in_library: true,
      last_chapter_key: 'c', last_read_at: 20, last_page: 2, last_page_count: 20,
      last_page_fraction: .25 }];
    t.mock.method(api, 'getSourceChapters', async () => ({ chapters: [{ key: 'c' }] }));
    t.mock.method(api, 'getOnlineWorkState', async () => ({ chapters: { c: row } }));
    await render();
    await click('hero-read', 'online::s::m');
    assert.equal(calls.length, 1);
    const [action, options] = calls[0];
    assert.equal(action, 'openReader');
    assert.equal(options.sourceId, 's');
    assert.equal(options.mangaKey, 'm');
    assert.equal(options.chapterKey, 'c');
    assert.equal(options.startPage, 2);
    assert.equal(options.expectedPageCount, 20);
    assert.equal(options.pageFraction, fraction);
  });
}

test('迁入书架独立可见，失败可重试，不把读取失败报成空书架', async t => {
  const { data, render, click, calls, container } = fixture(t);
  data.migrated = { total: 1, recent: { id: 'm', title: '迁入样本' } };
  t.mock.method(api, 'getLibrary', async () => { throw new Error('offline'); });
  await render();
  assert.match(container.innerHTML, /迁入样本/);
  assert.match(container.innerHTML, /本地书库未能刷新/);
  assert.doesNotMatch(container.innerHTML, /folio-empty/);
  await click('retry');
  assert.deepEqual(calls, [['refreshCurrentView']]);
});

test('过期的首页请求不能写回其他页面', async t => {
  const { render, container } = fixture(t);
  const pending = render(() => false);
  container.innerHTML = '发现';
  await pending;
  assert.equal(container.innerHTML, '发现');
});

test('离开书架后返回的在线章节不会弹出阅读器', async t => {
  const { data, render, click, calls } = fixture(t);
  data.works = [{ source_id: 's', manga_key: 'm', in_library: true, last_read_at: 10 }];
  const delayed = Promise.withResolvers();
  t.mock.method(api, 'getSourceChapters', () => delayed.promise);
  t.mock.method(api, 'getOnlineWorkState', async () => null);
  await render();
  const opening = click('hero-read', 'online::s::m');
  await click('library');
  delayed.resolve({ chapters: [{ key: 'c' }] });
  await opening;
  assert.equal(store.route, 'library');
  assert.deepEqual(calls, []);
});

test('入口保留经典书架、发现、下载和原书库分派，默认挂载页间样式', () => {
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
  const app = read('../js/app.js');
  const index = read('../index.html');
  assert.match(index, /<title>页间/);
  assert.match(index, /href="\/css\/folio-home.css"/);
  assert.match(app, /get\('classic'\) === '1'/);
  assert.match(app, /case 'home':\s+if \(classic\) await renderLibraryView[^;]+;\s+else await renderFolioHome/);
  assert.match(app, /case 'library':\s+await renderLibraryView/);
  assert.match(app, /case 'discover':\s+await renderDiscoverView/);
  assert.match(app, /navigate\('settings', \{ pane: 'storage' \}\)/);
  assert.match(read('../js/views/settings.js'), /data-open-pane="storage"/);
});

test('只有确认缺少来源才引导重新接入；有对应离线章节时仍可继续', async t => {
  const {data,click,container,render} = fixture(t);
  const work = {source_id:'s',manga_key:'m',title:'海',in_library:true,last_chapter_key:'c',
    last_read_at:32, last_page:2, last_page_count:5};
  data.works = [work];
  t.mock.method(api,'getSources',async()=>({sources:[]}));
  await render();
  assert.match(container.innerHTML,/尚未安装来源/);
  assert.doesNotMatch(container.innerHTML,/data-action="hero-read"/);
  data.books=[{id:'b',page_count:5,chapter_link:{book_id:'b',metadata:{source_id:'s',manga_id:'m',chapter_id:'c'}}}];
  t.mock.method(api,'getDownloads',async()=>({tasks:[]}));
  await render();
  assert.match(container.innerHTML,/data-action="hero-read"/);
  data.books=[];
  await render();
  await click('reconnect', 'online::s::m');
  assert.deepEqual(store.routeParams.reconnect,{id:'s',title:'海'});
  assert.equal(store.route,'discover');
});
