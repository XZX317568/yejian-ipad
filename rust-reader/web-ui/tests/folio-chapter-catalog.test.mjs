import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { openOnlineMangaModal } from '../js/views/discover.js';
import { api } from '../js/api.js';
import { store } from '../js/state.js';
import assert from 'node:assert/strict';
import { bindCatalog, catalogHtml } from '../js/views/folio-discover-detail.js';
import { createCatalog, createChapterQueue, filterRows, nextUnread, PAGE_SIZE, taskIndex } from '../js/views/folio-chapter-catalog.js';

const chapters = Array.from({ length: 1200 }, (_, i) => ({
  key: String(i + 1), chapter_number: i + 1, title: i === 1176 ? '夜航 <END>' : '海',
}));
const rows = chapters.map((ch, idx) => ({ ch, idx }));
const keys = items => items.map(ch => ch.key);
const task = (chapter_key, status, source_id = 'a', manga_key = 'm') =>
  ({ chapter_key, status, source_id, manga_key });

test('检索全目录：全角章节号、名称、未读与已下载交集，保留原索引', () => {
  const catalog = createCatalog(taskIndex([task('1177', 'completed'), task('177', 'queued')], 'a', 'm'));
  catalog.query = '第 １１７７ 话';
  assert.deepEqual(filterRows(rows, {}, catalog).map(row => row.idx), [1176]);
  catalog.query = '夜 航 <end>';
  catalog.unread = catalog.downloaded = true;
  assert.equal(filterRows(rows, { 1177: { completed: true } }, catalog).length, 0);
  const html = catalogHtml(rows, { 1177: { completed: true, explicitly_unread: true } }, null, catalog);
  assert.match(html, /data-online-read-idx="1176"/);
  assert.match(html, /夜航 &lt;END&gt;/);
  assert.match(html, /data-online-dl-idx="1176"[^>]*disabled/);
  catalog.query = '';
  assert.equal(filterRows(rows, {}, catalog).length, 1);
});

test('同版本任务去重，取消可重下，失败暂停不自动重试；按阅读方向接续未读', () => {
  const tasks = taskIndex([task('4', 'queued'), task('5', 'downloading'), task('6', 'paused'),
    task('7', 'failed'), task('8', 'completed'), task('8', 'queued'), task('9', 'cancelled'),
    task('10', 'completed', 'b'), task('11', 'completed', 'a', 'other')], 'a', 'm');
  assert.equal(tasks.get('8'), 'completed');
  assert.equal(tasks.size, 5);
  const states = { 2: { current_page: 3 }, 3: { completed: true }, 9: { completed: true, explicitly_unread: true } };
  for (const list of [chapters, [...chapters].reverse()]) {
    assert.deepEqual(keys(nextUnread(list, '2', states, tasks)), ['2', '9', '10', '11', '12']);
    assert.deepEqual(keys(nextUnread(list, '3', states, tasks)), ['9', '10', '11', '12', '13']);
    assert.deepEqual(keys(nextUnread(list, '1200', { 1200: { completed: true } }, tasks)), []);
    assert.equal(nextUnread(list, 'missing', {}, tasks)[0].key, '1');
  }
});

test('长目录首屏限制、追加一批、检索后重置；跨搜索选择不按倒序索引误下', async () => {
  const catalog = createCatalog();
  const host = {}, search = {}, next = {}, batch = {}, counter = {};
  let added = '', submitted;
  const list = { insertAdjacentHTML(where, html) { assert.equal(where, 'beforeend'); added = html; } };
  const nodes = { '.fd-catalog': host, '.fd-catalog-search': search, '#online-dl-all': next,
    '.fd-chapters': list, '.fd-catalog-count': counter, '[data-fd-action="batch"]': batch };
  search.addEventListener = next.addEventListener = function (type, fn) { this[type] = fn; };
  const body = { querySelector: key => nodes[key] };
  host.querySelector = body.querySelector;
  host.querySelectorAll = () => [];
  const paint = bindCatalog({ body, chapters, orderedChapters: [...rows].reverse(), catalog,
    queue: { submit: get => { submitted = keys(get()); } }, current: () => true, states: {}, last: '19' });
  const click = dataset => host.onclick({ target: { closest: () => ({ dataset }) } });
  paint();
  assert.equal(host.innerHTML.match(/data-online-read-idx=/g).length, PAGE_SIZE);
  await click({ fdAction: 'more' });
  assert.equal(added.match(/data-online-read-idx=/g).length, PAGE_SIZE);
  assert.match(added, /data-online-read-idx="1139"/);
  await click({ fdAction: 'selecting' });
  await click({ fdSelect: '1199' });
  search.value = '夜航';
  search.input();
  assert.equal(catalog.limit, PAGE_SIZE);
  await click({ fdSelect: '1176' });
  assert.equal(batch.textContent, '下载所选 · 2');
  await click({ fdAction: 'batch' });
  assert.deepEqual(submitted, ['1177', '1200']);
  await click({ fdAction: 'selecting' });
  next.click();
  assert.deepEqual(submitted, ['19', '20', '21', '22', '23']);
});

test('提交前刷新，连点与重复键只提交一次；部分失败保留选择，重试不重复', async () => {
  const catalog = createCatalog();
  catalog.selected = new Set(['1', '2', '3', '4']);
  const sent = [];
  const notes = [];
  const queue = createChapterQueue({ catalog, source: 'a', manga: 'm', current: () => true,
    paint() {}, notify: msg => notes.push(msg), fetchTasks: async () => [task('2', 'paused')],
    enqueue: async ch => {
      sent.push(ch.key);
      if (ch.key === '3' && sent.length === 2) throw Error('offline');
    } });
  const get = () => [...chapters.slice(0, 4), chapters[0]];
  await Promise.all([queue.submit(get), queue.submit(get)]);
  assert.deepEqual(sent, ['1', '3', '4']);
  assert.deepEqual([...catalog.selected], ['3']);
  assert.match(notes[0], /2 话，1 话失败/);
  await queue.submit(get);
  assert.deepEqual(sent, ['1', '3', '4', '3']);
  assert.equal(catalog.selected.size, 0);
});

test('队列暂不可用保留已知任务，切源后旧请求不再提交', async () => {
  const catalog = createCatalog(new Map([['1', 'completed']]));
  let active = true;
  const sent = [];
  const queue = createChapterQueue({ catalog, source: 'a', manga: 'm', current: () => active,
    paint() {}, notify() {}, fetchTasks: async () => { throw Error('offline'); },
    enqueue: async ch => sent.push(ch.key) });
  await queue.submit(() => chapters.slice(0, 2));
  assert.equal(catalog.stale, true);
  assert.deepEqual(sent, ['2']);
  const pending = queue.submit(() => [chapters[2]]);
  active = false;
  await pending;
  assert.deepEqual(sent, ['2']);
});

test('详情到阅读器：章节锚点优先，作品锚点仅回退到上次阅读章节', async t => {
  const oldConfig = store.networkConfig;
  store.networkConfig = {};
  t.after(() => { store.networkConfig = oldConfig; });
  const body = { isConnected: true, classList: { add() {} }, addEventListener() {},
    querySelector: () => ({ addEventListener() {} }) };
  const panel = { addEventListener() {}, removeEventListener() {}, querySelector: key => key === '#online-manga-body' ? body : null };
  const modal = { appendChild() {}, querySelector: () => null };
  for (const [key, value] of Object.entries({
    window: { matchMedia: () => ({ matches: false }) },
    document: { addEventListener() {}, removeEventListener() {},
      getElementById: id => id === 'modal-root' ? modal : null,
      createElement: () => ({ classList: { contains: () => false }, addEventListener() {}, querySelector: () => panel }) },
  })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
  }
  const manga = { key: 'm', title: '山' };
  t.mock.method(api, 'getSourceManga', async () => manga);
  t.mock.method(api, 'getSourceChapters', async () => chapters.slice(0, 3));
  t.mock.method(api, 'getDownloads', async () => ({ tasks: [] }));
  t.mock.method(api, 'linkEditions', async () => ({}));
  t.mock.method(api, 'getOnlineWorkState', async () => ({
    work: { last_chapter_key: '1', visual_anchor: { x: 1 } },
    chapters: { 2: { visual_anchor: { x: 2 } } },
  }));
  const opened = [];
  for (const idx of [0, 1, 2]) {
    openOnlineMangaModal('a', manga, { openReader: opts => opened.push(opts.visualAnchor) });
    await tick();
    await body.onclick({ target: { closest: selector => selector === '[data-online-read-idx]'
      ? { getAttribute: () => String(idx) } : null } });
    await tick();
  }
  assert.deepEqual(opened, [{ x: 1 }, { x: 2 }, null]);
});
