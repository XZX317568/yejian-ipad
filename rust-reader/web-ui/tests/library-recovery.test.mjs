// node --test rust-reader/web-ui/tests/library-recovery.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { api } from '../js/api.js';
import { sse } from '../js/sse.js';
import { MigrationBatch } from '../js/views/migration-core.js';

// Use the production ESM view, header, progress outbox and event delegation.
// Only the request results, DOM surface and storage are synthetic.
const storage = { length: 0, getItem: () => null };
Object.defineProperty(globalThis, 'localStorage', { value: storage });
globalThis.window = Object.assign(new EventTarget(), { localStorage: storage });
globalThis.document = Object.assign(new EventTarget(), { getElementById: () => null });
const { store } = await import('../js/state.js');
const { refreshLibraryData, renderLibraryView } = await import('../js/views/library.js');

const tick = () => new Promise(resolve => setImmediate(resolve));
const offline = new Error('offline');
const local = (...titles) => ({
  books: titles.map(title => ({ id: title, title, category: '样本' })),
  categories: titles.length ? ['样本'] : [], trash_count: titles.length,
});
const migrated = (total, title) => ({
  total, recent: title ? { id: 'sample', title, progress: { number: 2, page: 2, total: 7 } } : null,
});

function fixture(t) {
  Object.assign(store, {
    route: 'library', libraryQuery: '', libraryCategory: '', librarySelectionMode: false,
    books: [], categories: [], trashCount: 0,
  });
  const calls = [];
  const responses = { local: local(), overview: migrated(0) };
  for (const [name, method] of [['local', 'getLibrary'], ['overview', 'getMigrationOverview']]) {
    t.mock.method(api, method, async () => {
      calls.push(name);
      if (responses[name] instanceof Error) throw responses[name];
      return responses[name];
    });
  }
  const retryButton = {
    closest: selector => selector === '[data-action]' ? retryButton : null,
    getAttribute: key => key === 'data-action' ? 'retry-library' : null,
  };
  const root = {
    querySelector(selector) {
      if (selector === '[data-action="retry-library"]') return retryButton;
      if (selector === '.library-view .empty-state' && this.innerHTML.includes('class="empty-state"')) {
        return { setAttribute() {}, set textContent(text) { root.innerHTML = text; } };
      }
      return null;
    },
    querySelectorAll: () => [],
  };
  function leave() {
    store.route = 'settings';
    store.notify('route');
  }
  t.after(leave);
  return {
    root, calls, responses, leave,
    render: (skipFetch = false) => renderLibraryView(root, {}, { skipFetch }),
    retry() {
      assert.match(root.innerHTML, /data-action="retry-library">重试/);
      return root.onclick({ target: retryButton, stopPropagation() {} });
    },
  };
}

function assertFailure(root, name) {
  assert.ok(root.innerHTML.includes(`暂时无法读取${name}`));
  assert.match(root.innerHTML, /data-action="retry-library"/);
  assert.doesNotMatch(root.innerHTML, /书库里还没有漫画|没有找到漫画|书房里还静悄悄的|sumi-shelf-chip-count|class="sumi-count"/);
}

// state.js replaces the single backdrop when switching sheets, and removes
// the last one after the close animation (button, swipe, Escape or backdrop).
function modalFixture(t) {
  const observers = new Set();
  const modal = { firstElementChild: null };
  t.mock.method(document, 'getElementById', id => id === 'modal-root' ? modal : null);
  globalThis.MutationObserver = class {
    constructor(callback) { this.callback = callback; }
    observe(root, options) {
      assert.equal(root, modal);
      assert.deepEqual(options, { childList: true });
      observers.add(this);
    }
    disconnect() { observers.delete(this); }
  };
  t.after(() => { delete globalThis.MutationObserver; });
  return async function replaceSheet(marker) {
    const previous = modal.firstElementChild;
    modal.firstElementChild = marker ? { querySelector: selector => selector.includes(marker) ? {} : null } : null;
    const records = [{ removedNodes: previous ? [previous] : [] }];
    for (const observer of [...observers]) observer.callback(records);
    await tick();
  };
}

function tapTab(nav) {
  const event = new Event('click');
  const tab = { dataset: { nav }, closest: selector => selector === '[data-nav]' ? tab : null };
  Object.defineProperty(event, 'target', { value: tab });
  document.dispatchEvent(event);
}

test('首次两边都失败时可原地重试，只有两边确认空才显示导入引导', async t => {
  const f = fixture(t);
  f.responses.local = f.responses.overview = offline;
  await f.render();
  assertFailure(f.root, '书库');
  assert.doesNotMatch(f.root.innerHTML, /迁入书架 ·|上次读取/);
  f.responses.local = local();
  await f.retry();
  assertFailure(f.root, '迁入书架');
  f.responses.overview = migrated(0);
  await f.retry();
  assert.match(f.root.innerHTML, /书库里还没有漫画/);
  assert.match(f.root.innerHTML, /data-action="migration-import"/);
  assert.doesNotMatch(f.root.innerHTML, /retry-library/);
});

test('退出阅读 skipFetch 断链保留迁入续读，联网自动取回新数量并撤销监听', async t => {
  const f = fixture(t);
  f.responses.overview = migrated(3, '合成旧作');
  await f.render();
  assert.match(f.root.innerHTML, /迁入书架 · 3 部/);
  f.responses.overview = offline;
  await f.render(true);
  assert.deepEqual(f.calls, ['local', 'overview', 'overview']);
  assertFailure(f.root, '迁入书架');
  assert.match(f.root.innerHTML, /上次读取/);
  assert.match(f.root.innerHTML, /合成旧作/);
  assert.match(f.root.innerHTML, /第 3 页/);
  assert.doesNotMatch(f.root.innerHTML, /迁入书架 ·/);
  f.responses.overview = migrated(4, '合成新作');
  window.dispatchEvent(new Event('online'));
  sse._emit('connected');
  await tick();
  assert.match(f.root.innerHTML, /迁入书架 · 4 部/);
  assert.match(f.root.innerHTML, /合成新作/);
  assert.doesNotMatch(f.root.innerHTML, /合成旧作|retry-library/);
  window.dispatchEvent(new Event('online'));
  await tick();
  assert.deepEqual(f.calls.slice(3), ['local', 'overview']);
});

test('本地与迁入先后单独失败，另一侧照常更新，服务重连后清除旧数据', async t => {
  const f = fixture(t);
  f.responses.local = local('合成本地');
  await f.render();
  const saved = store.books;
  f.responses.local = offline;
  f.responses.overview = migrated(2, '合成迁入');
  await f.render();
  assertFailure(f.root, '本地书库');
  assert.match(f.root.innerHTML, /合成本地/);
  assert.match(f.root.innerHTML, /迁入书架 · 2 部/);
  assert.equal(store.books, saved);
  assert.deepEqual(store.categories, ['样本']);
  assert.equal(store.trashCount, 1);
  f.responses.local = local('本地新作');
  f.responses.overview = offline;
  await f.retry();
  assertFailure(f.root, '迁入书架');
  assert.match(f.root.innerHTML, /本地新作/);
  assert.match(f.root.innerHTML, /合成迁入/);
  assert.doesNotMatch(f.root.innerHTML, /合成本地|迁入书架 ·/);
  f.responses.overview = migrated(0);
  sse._emit('connected');
  await tick();
  assert.match(f.root.innerHTML, /sumi-shelf-chip-count">1/);
  assert.doesNotMatch(f.root.innerHTML, /合成迁入|retry-library/);
});

test('迁入请求无响应时本地书架仍能显示，重试成功后多选只描述本地状态', async t => {
  const f = fixture(t);
  f.responses.local = local('可见本地');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  api.getMigrationOverview.mock.mockImplementationOnce(({ signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const render = f.render();
  await tick();
  t.mock.timers.tick(12000);
  await render;
  assertFailure(f.root, '迁入书架');
  assert.match(f.root.innerHTML, /可见本地/);
  f.responses.local = local();
  f.responses.overview = migrated(3);
  await f.retry();
  assert.match(f.root.innerHTML, /迁入书架 · 3 部/);
  store.librarySelectionMode = true;
  await f.render(true);
  assert.match(f.root.innerHTML, /没有可多选的本地漫画/);
  assert.doesNotMatch(f.root.innerHTML, /书库里还没有漫画|迁入书架/);
});

test('无效回包与外部刷新失败不改写书库或冒充空结果，筛选不串用旧内容', async t => {
  const f = fixture(t);
  f.responses.local = local('原始本地');
  f.responses.overview = migrated(3, '原始迁入');
  await f.render();
  f.responses.local = { books: null };
  f.responses.overview = { total: -1 };
  await assert.rejects(refreshLibraryData());
  await f.render(true);
  assertFailure(f.root, '书库');
  assert.match(f.root.innerHTML, /原始本地/);
  assert.match(f.root.innerHTML, /原始迁入/);
  store.libraryQuery = '另外一部';
  await f.render();
  assertFailure(f.root, '本地书库');
  assert.doesNotMatch(f.root.innerHTML, /原始本地|原始迁入/);
  assert.equal(store.books[0].title, '原始本地');
  f.responses.local = local();
  await f.retry();
  assert.match(f.root.innerHTML, /没有找到漫画/);
  assert.doesNotMatch(f.root.innerHTML, /retry-library/);
  assert.equal(f.calls.filter(c => c === 'overview').length, 2);
});

test('首页迟到的成功与失败均不能覆盖新视图，也不能污染下次断线快照', async t => {
  const f = fixture(t);
  store.route = 'home';
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  f.responses.local = first.promise;
  f.responses.overview = second.promise;
  const old = f.render();
  await tick();
  f.responses.local = local('新本地');
  f.responses.overview = migrated(5, '新迁入');
  await f.render();
  const current = f.root.innerHTML;
  first.resolve(local('过期本地'));
  second.resolve(migrated(7, '过期迁入'));
  await old;
  assert.equal(f.root.innerHTML, current);
  assert.equal(store.books[0].title, '新本地');
  f.responses.local = f.responses.overview = offline;
  await f.render();
  assertFailure(f.root, '书库');
  assert.match(f.root.innerHTML, /新本地/);
  assert.match(f.root.innerHTML, /新迁入/);
  assert.doesNotMatch(f.root.innerHTML, /过期|迁入书架 ·/);
  const delayed = Promise.withResolvers();
  f.responses.local = f.responses.overview = delayed.promise;
  const late = f.retry();
  await tick();
  f.responses.local = local();
  f.responses.overview = migrated(0);
  await f.render();
  delayed.reject(offline);
  await late;
  await f.render(true);
  assert.match(f.root.innerHTML, /书库里还没有漫画/);
  assert.doesNotMatch(f.root.innerHTML, /retry-library|新迁入/);
});

test('离开书库后，重连和迟到的重试回包均不接管其他页面', async t => {
  const f = fixture(t);
  f.responses.local = offline;
  await f.render();
  assertFailure(f.root, '本地书库');
  const pending = Promise.withResolvers();
  f.responses.local = pending.promise;
  const retry = f.retry();
  await tick();
  f.leave();
  f.root.innerHTML = '其他页面';
  const before = f.calls.length;
  window.dispatchEvent(new Event('online'));
  sse._emit('connected');
  pending.resolve(local('过期'));
  await retry;
  assert.equal(f.root.innerHTML, '其他页面');
  assert.deepEqual(store.books, []);
  assert.equal(f.calls.length, before);
});

test('合并回包丢失后查看迁入书架，关闭即重读概览，再点当前页签可刷新，均不重提批次', async t => {
  const f = fixture(t);
  const sheet = modalFixture(t);
  const commit = t.mock.method(api, 'commitMigration', async () => { throw offline; });
  const forecast = t.mock.method(api, 'forecastMigration', async () => assert.fail('不应重核批次'));
  await f.render();
  assert.match(f.root.innerHTML, /书库里还没有漫画/);
  await sheet('.migration-import-panel');
  const batch = new MigrationBatch();
  batch.previews = [{ id: 'ticket', works: 3 }];
  await batch.commit(ids => api.commitMigration(ids));
  assert.equal(batch.awaitingResult, true);
  const overview = Promise.withResolvers();
  f.responses.overview = overview.promise;
  await sheet('#migration-works');
  assert.deepEqual(f.calls, ['local', 'overview']);
  await sheet(null);
  assert.match(f.root.innerHTML, /正在更新书库/);
  assert.doesNotMatch(f.root.innerHTML, /书库里还没有漫画/);
  overview.resolve(migrated(3, '回读到的作品'));
  await tick();
  assert.ok(f.root.innerHTML.includes('迁入书架 · 3 部'));
  assert.match(f.root.innerHTML, /回读到的作品/);
  assert.doesNotMatch(f.root.innerHTML, /书库里还没有漫画|合并已完成/);
  assert.deepEqual(f.calls.slice(2), ['overview']);
  f.responses.overview = migrated(4, '重读到的作品');
  tapTab('home');
  tapTab('library');
  await tick();
  assert.match(f.root.innerHTML, /迁入书架 · 4 部/);
  assert.deepEqual(f.calls.slice(3), ['local', 'overview']);
  assert.equal(batch.done, false);
  assert.equal(commit.mock.callCount(), 1);
  assert.equal(forecast.mock.callCount(), 0);
});

test('直接退出未确认的导入，概览失败可重试，重选页签后迟到的空结果不回写', async t => {
  const f = fixture(t);
  const sheet = modalFixture(t);
  await f.render();
  await sheet('.migration-import-panel');
  f.responses.overview = offline;
  await sheet(null);
  assertFailure(f.root, '迁入书架');
  const late = Promise.withResolvers();
  f.responses.overview = late.promise;
  await sheet('#migration-works');
  await sheet(null);
  f.responses.overview = migrated(3, '最新回读');
  f.responses.local = offline;
  tapTab('library');
  await tick();
  assertFailure(f.root, '本地书库');
  assert.match(f.root.innerHTML, /迁入书架 · 3 部/);
  const current = f.root.innerHTML;
  late.resolve(migrated(0));
  await tick();
  assert.equal(f.root.innerHTML, current);
  f.responses.local = local('本地恢复');
  f.responses.overview = offline;
  await f.retry();
  assertFailure(f.root, '迁入书架');
  assert.match(f.root.innerHTML, /最新回读/);
  assert.match(f.root.innerHTML, /本地恢复/);
  assert.doesNotMatch(f.root.innerHTML, /迁入书架 ·/);
});

test('普通弹层、筛选期间或离开书库后关闭弹层都不会刷新迁入概览', async t => {
  const f = fixture(t);
  const sheet = modalFixture(t);
  await f.render();
  await sheet('#library-overflow-menu');
  await sheet(null);
  store.libraryQuery = '查找';
  await f.render();
  await sheet('#migration-works');
  await sheet(null);
  store.libraryQuery = '';
  await f.render();
  await sheet('.migration-import-panel');
  f.leave();
  await sheet(null);
  tapTab('settings');
  await tick();
  assert.deepEqual(f.calls, ['local', 'overview', 'local', 'local', 'overview']);
});
