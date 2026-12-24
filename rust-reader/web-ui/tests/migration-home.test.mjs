// node --test rust-reader/web-ui/tests/migration-home.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { api } from '../js/api.js';

// Exercise the real Home renderer, click handler, progress queue and resume path.
// The DOM surface, source responses and the final reader action are synthetic.
const storage = { length: 0, getItem: () => null };
Object.defineProperty(globalThis, 'localStorage', { value: storage });
globalThis.window = Object.assign(new EventTarget(), { localStorage: storage });
globalThis.document = Object.assign(new EventTarget(), { querySelector: () => null, getElementById: () => null });
const { store } = await import('../js/state.js');
const { renderLibraryView } = await import('../js/views/library.js');
const tick = () => new Promise(resolve => setImmediate(resolve));

function button(action) {
  return {
    dataset: { action },
    closest(selector) { return selector === '[data-action]' && this.dataset.action ? this : null; },
    getAttribute(name) { return name === 'data-action' ? this.dataset.action : this[name]; },
    setAttribute(name, value) { this[name] = value; },
    removeAttribute(name) { delete this[name]; },
    contains(target) { return target === this; },
  };
}

async function home(t) {
  store.route = 'home';
  const progress = { key: 'online-3.5', number: 3.5, volume: null, page: 2, total: 7, bookmarked: true, read: false, updated_ms: 120 };
  const work = { id: 'w', title: '合成连载', progress, chapters: [{ ...progress, has_position: true }],
    viewer: 'rtl', binding: { source_id: 'js:paper', manga_key: 'M' } };
  const chapters = [4, 3.5, 3].map(n => ({ key: `online-${n}`, title: `在线第 ${n} 话`, chapter_number: n }));
  const pages = Array.from({ length: 7 }, (_, index) => ({ index, base64_data: `page${index}` }));
  const source = { id: 'js:paper', enabled: true, base_url: 'https://serial-qa.invalid', version: '1.0.0' };
  const instances = { 'js:paper': 'boot-1', 'js:other': 'boot-2' };
  const calls = [], opens = [], modals = [], writes = [];
  t.mock.method(document, 'getElementById', id => { if (id === 'modal-root') modals.push(id); return null; });
  t.mock.method(api, 'getLibrary', async () => ({ books: [] }));
  t.mock.method(api, 'getMigrationOverview', async () => ({ total: 1, recent: { id: work.id, title: work.title, progress: { ...progress, page: 0 } } }));
  t.mock.method(api, 'getMigrationWork', async id => { calls.push([id]); return { work: structuredClone(work) }; });
  t.mock.method(api, 'getSources', async () => ({ sources: [source, { id: 'js:other', enabled: true }], js_instances: { ...instances } }));
  t.mock.method(api, 'getOriginPreferences', async () => ({ rules: [] }));
  t.mock.method(api, 'getSourceChapters', async (id, key) => { calls.push([id, key]); return { chapters }; });
  t.mock.method(api, 'getSourcePages', async (id, key, ch) => { calls.push([id, key, ch]); return { pages }; });
  t.mock.method(api, 'saveMigrationProgress', async (...args) => { writes.push(args); return { ok: true }; });
  const trigger = button('migration-recent'), cancel = button(), browse = button('migration-library');
  const root = {
    querySelector: selector => ({ '[data-cancel-resume]': cancel, '[data-action="migration-library"]': browse })[selector],
    querySelectorAll: () => [],
  };
  const render = () => renderLibraryView(root, { async openReader(options) { opens.push(options); } });
  const click = (target = trigger) => {
    const event = new Event('click');
    Object.defineProperty(event, 'target', { value: target });
    document.dispatchEvent(event);
    return root.onclick(event);
  };
  const leave = () => { store.route = 'settings'; store.notify('route'); };
  t.after(() => { leave(); assert.deepEqual(writes, []); });
  await render();
  return { progress, pages, instances, calls, opens, modals, root, trigger, cancel, browse, render, click, leave };
}

test('首页只在明确点续读后取最新记录，双点只开一次原页，保留小数话、方向、书签和整本目录', async t => {
  const f = await home(t);
  assert.match(f.root.innerHTML, /migration-recent-detail[\s\S]*第 1 页[\s\S]*data-action="migration-recent"[^>]*>续读/);
  assert.deepEqual(f.calls, []);
  const pending = f.click();
  assert.equal(f.trigger.disabled, true);
  assert.equal(f.cancel.dataset.action, 'back');
  await f.click();
  await pending;
  assert.equal(f.trigger.disabled, false);
  assert.equal(f.cancel.hidden, true);
  assert.deepEqual(f.calls, [['w'], ['js:paper', 'M'], ['js:paper', 'M', 'online-3.5'], ['w']]);
  assert.deepEqual(f.modals, []);
  assert.equal(f.opens.length, 1);
  const [opts] = f.opens;
  assert.equal(opts.online, true);
  assert.equal(opts.migrationId, 'w');
  assert.equal(opts.workId, 'js:paper:M');
  assert.equal(opts.chapterKey, 'online-3.5');
  assert.equal(opts.chapterIndex, 1);
  assert.deepEqual(opts.chapters.map(ch => ch.chapter_number), [3, 3.5, 4]);
  assert.equal(opts.startPage, 2);
  assert.equal(opts.onlinePages, f.pages);
  assert.equal(opts.migrationViewer, 'rtl');
  assert.deepEqual(opts.migrationChapter, f.progress);
  assert.deepEqual(opts.migrationBinding, { source_id: 'js:paper', manga_key: 'M' });
  assert.deepEqual(opts.migrationSavedPosition, {
    source_id: 'js:paper', manga_key: 'M', chapter_key: 'online-3.5',
    page: 2, total: 7, number: 3.5, volume: null, read: false, keep_position: false,
  });
});

test('首页点书名和书库点原卡片仍进作品历史', async t => {
  const f = await home(t);
  await f.click(button('migration-recent-detail'));
  store.route = 'library';
  await f.render();
  assert.doesNotMatch(f.root.innerHTML, /migration-recent-detail|data-cancel-resume/);
  await f.click();
  assert.equal(f.modals.length, 2);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.opens, []);
});

test('同 ID、地址和版本的脚本从 7 页换成 2 页，扣住的第 3 页不能打开或写回', async t => {
  const f = await home(t);
  const held = Promise.withResolvers();
  api.getSourcePages.mock.mockImplementationOnce(() => held.promise);
  const pending = f.click();
  await tick();
  assert.equal(api.getSourcePages.mock.callCount(), 1);
  const live = f.pages.slice(0, 2);
  f.instances['js:paper'] = 'boot-3';
  api.getSourcePages.mock.mockImplementation(async () => ({ pages: live }));
  held.resolve({ pages: f.pages });
  await pending;
  assert.deepEqual(f.opens, []);
  assert.equal(f.modals.length, 1);
  assert.equal(api.getSourcePages.mock.callCount(), 1);
  await f.click();
  assert.equal(api.getSourcePages.mock.callCount(), 2);
  assert.equal(f.modals.length, 2);
  assert.deepEqual(f.opens, []);
  assert.equal(api.saveMigrationProgress.mock.callCount(), 0);
});

test('仅替换其他来源，首页仍一次直达原书第 3/7 页', async t => {
  const f = await home(t);
  api.getSourcePages.mock.mockImplementationOnce(async () => {
    f.instances['js:other'] = 'boot-3';
    return { pages: f.pages };
  });
  await f.click();
  assert.equal(f.opens.length, 1);
  assert.equal(f.opens[0].startPage, 2);
  assert.equal(f.opens[0].onlinePages, f.pages);
  assert.deepEqual(f.opens[0].migrationSavedPosition, {
    source_id: 'js:paper', manga_key: 'M', chapter_key: 'online-3.5',
    page: 2, total: 7, number: 3.5, volume: null, read: false, keep_position: false,
  });
  assert.equal(api.getSourcePages.mock.callCount(), 1);
  assert.deepEqual(f.modals, []);
});

test('旧后端未提供 JS 实例标识时只允许手动核对', async t => {
  const f = await home(t);
  api.getSources.mock.mockImplementation(async () => ({ sources: [{ id: 'js:paper', enabled: true }] }));
  await f.click();
  assert.deepEqual(f.calls, [['w']]);
  assert.equal(f.modals.length, 1);
  assert.deepEqual(f.opens, []);
});

for (const [name, stop] of [
  ['Android 返回或取消按钮', f => f.click(f.cancel)],
  ['Escape', () => document.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }))],
  ['路由切换', f => f.leave()],
  ['首页重绘', f => f.render()],
  ['离开页面', () => window.dispatchEvent(new Event('pagehide'))],
]) {
  test(`目录未回包时${name}，迟到目录不能请求图片或弹窗`, async t => {
    const f = await home(t);
    const late = Promise.withResolvers();
    let signal;
    api.getSourceChapters.mock.mockImplementation((id, key, opts) => { signal = opts.signal; return late.promise; });
    const pending = f.click();
    await tick();
    await stop(f);
    assert.equal(signal.aborted, true);
    assert.equal(f.trigger.disabled, false);
    assert.equal(f.cancel.dataset.action, undefined);
    assert.equal(f.browse.hidden, false);
    late.resolve([{ key: 'online-3.5', chapter_number: 3.5 }]);
    await pending;
    assert.deepEqual(f.calls, [['w']]);
    assert.deepEqual(f.opens, []);
    assert.deepEqual(f.modals, []);
  });
}

test('取消再点，旧页表不能抢回阅读器或解除新请求的忙碌状态', async t => {
  const f = await home(t);
  const old = Promise.withResolvers(), current = Promise.withResolvers();
  api.getSourcePages.mock.mockImplementationOnce(() => old.promise);
  api.getSourcePages.mock.mockImplementation(() => current.promise);
  const first = f.click();
  await tick();
  await f.click(f.cancel);
  const next = f.click();
  await tick();
  old.resolve({ pages: f.pages });
  await first;
  assert.equal(f.trigger.disabled, true);
  assert.deepEqual(f.opens, []);
  current.resolve({ pages: f.pages });
  await next;
  assert.equal(f.opens.length, 1);
  assert.equal(f.trigger.disabled, false);
  assert.deepEqual(f.modals, []);
});

test('首页请求超时解除等待，迟到页表不弹窗，立即可重试', async t => {
  const f = await home(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const late = Promise.withResolvers();
  api.getSourcePages.mock.mockImplementationOnce(() => late.promise);
  const pending = f.click();
  await tick();
  t.mock.timers.tick(20000);
  assert.equal(f.trigger.disabled, false);
  late.resolve({ pages: f.pages });
  await pending;
  assert.deepEqual(f.modals, []);
  assert.deepEqual(f.opens, []);
  await f.click();
  assert.equal(f.opens.length, 1);
});

test('页表返回前已出现另一弹层或阅读器时不抢占', async t => {
  const f = await home(t);
  const late = Promise.withResolvers();
  api.getSourcePages.mock.mockImplementationOnce(() => late.promise);
  const pending = f.click();
  await tick();
  t.mock.method(document, 'querySelector', selector => selector.includes('#modal-root') ? {} : null);
  late.resolve({ pages: f.pages });
  await pending;
  assert.deepEqual(f.modals, []);
  assert.deepEqual(f.opens, []);
  assert.equal(f.trigger.disabled, false);
});
