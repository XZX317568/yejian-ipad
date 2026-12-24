// node --test rust-reader/web-ui/tests/reader-progress.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import * as migration from '../js/views/migration-core.js';
import { createProgressOutbox } from '../js/views/migration-outbox.js';
import * as failover from '../js/views/reader-failover.js';

const script = readFileSync(new URL('../js/views/reader.js', import.meta.url), 'utf8')
  .replace(/^import [^;]+;/gm, '').replace(/^export /gm, '');
const tick = () => new Promise(resolve => setImmediate(resolve));
const pages = n => Array.from({ length: n }, (_, i) => ({ index: i + 10, url: `image-${i}` }));
const noop = () => {};
const node = () => Object.assign(new EventTarget(), { style: {}, classList: { add: noop, remove: noop } });

// 执行真实 openReader、两种画布的挂载/卸载、重试和保存。只模拟 DOM、时钟和外部服务。
function fixture(prefs = { spread: 'single' }, journal = new Map()) {
  const images = new Map(), timers = new Map(), writes = [], requests = [], preloads = [];
  const window = node(), document = node(), changeSource = node();
  const store = { books: [], appSettings: {}, incognito: false };
  const stage = Object.assign(node(), { clientWidth: 400, clientHeight: 600, scrollTop: 0 });
  let slots = [];
  function unmount(i) {
    const img = images.get(i);
    if (img) img.isConnected = false;
    images.delete(i);
  }
  function mount(html) {
    for (const [, index, src] of html.matchAll(/data-img-page="(\d+)"\s+src="([^"]*)"/g)) {
      const flags = new Set();
      const frame = {
        classList: { add: value => flags.add(value), remove: value => flags.delete(value), contains: value => flags.has(value) },
        querySelector: () => frame.button,
        appendChild(btn) { frame.button = btn; btn.remove = () => { frame.button = null; }; },
      };
      const img = Object.assign(node(), {
        dataset: { imgPage: index }, src, isConnected: true, closest: () => frame, frame,
        load(decode) {
          Object.assign(img, { naturalWidth: 400, naturalHeight: 800, complete: true, decode });
          img.dispatchEvent(new Event('load'));
        },
        fail() { img.naturalWidth = 0; img.dispatchEvent(new Event('error')); },
      });
      images.set(+index, img);
    }
  }
  Object.defineProperty(stage, 'innerHTML', { set(html) {
    images.forEach((_, i) => unmount(i));
    slots = Array.from(html.matchAll(/data-strip-idx="(\d+)"/g), ([, index]) => ({
      offsetHeight: 800, offsetTop: index * 800, style: {},
      set innerHTML(text) { unmount(+index); mount(text); },
      querySelector: sel => sel === '.page-media-frame' ? images.get(+index).frame : images.get(+index),
      querySelectorAll: () => [images.get(+index)],
    }));
    mount(html);
  } });
  stage.querySelectorAll = sel => sel === '.strip-page-slot' ? slots : [...images.values()];
  stage.querySelector = sel => slots[sel.match(/data-strip-idx="(\d+)"/)?.[1]];
  const controls = {
    '#reader-stage': stage, '[data-rd="switch-source"]': changeSource,
    '[data-rd="toc"]': node(), '[data-rd="quick-layout"]': node(),
    '[data-rd="tools"]': Object.assign(node(), { setAttribute: noop }),
    '#reader-tools': Object.assign(node(), { hidden: true }),
  };
  const root = Object.assign(node(), {
    dataset: {}, querySelectorAll: () => [...images.values()],
    querySelector: sel => controls[sel],
  });
  document.getElementById = () => root;
  document.createElement = node;
  document.querySelector = () => null;
  const api = {
    proxyImageUrl: (_, url) => url || '', getReaderPrefs: async () => prefs,
    async getSourcePages(source, manga, chapter) { requests.push([source, manga, chapter]); return pages(2); },
    async saveMigrationProgress(id, payload) { writes.push([id, payload]); return { ok: true }; },
  };
  const outbox = createProgressOutbox({
    storage: {
      read: () => journal.entries(),
      write: (key, value) => Boolean(journal.set(key, value)),
      remove: key => journal.delete(key),
    },
    paused: () => store.incognito,
    send: (id, payload) => api.saveMigrationProgress(id, payload),
  });
  function run(ms) {
    for (const [fn, delay] of [...timers]) if (delay === ms && timers.delete(fn)) fn();
  }
  const ui = vm.createContext({
    ...migration, ...failover, stageMigrationProgress: outbox.stage, waitForMigration: outbox.flush,
    AbortController, queueMicrotask, api, store, document, window,
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; }, clearTimeout: fn => timers.delete(fn),
    requestAnimationFrame(fn) { timers.set(fn, 16); return fn; }, cancelAnimationFrame: fn => timers.delete(fn),
    Image: class extends EventTarget { constructor() { super(); preloads.push(this); } },
    bridge: { setKeepAwake: noop, setStatusBarHidden: noop }, sse: { on: () => noop },
    createReadingEtaTracker: () => ({ reset: noop, recordPageChange: noop }),
    createLoupeController: () => ({ attachToStage: noop, destroy: noop, isActive: () => false }),
    createTranslateController: () => ({ getMode: () => 'original', renderOverlayInto: noop, ensurePagesTranslated: noop, destroy: noop }),
    loadEnhanceState: noop, loadTapZonePreset: noop, loadProPrefs: () => ({}), attachScrubberPreview: noop,
    createAutoReadController: noop, startReadingFlowTracker: noop, attachEdgeBrightness: noop,
    iconHtml: noop, esc: String, haptic: noop, showToast: noop, shouldSplitPageVirtually: () => false,
  });
  vm.runInContext(`${script}\napplyVisualPrefs = resetZoom = updateHud = bindPagedGestures = () => {};
    getImageFilterCss = () => 'none';`, ui);
  const session = () => vm.runInContext('activeSession', ui);
  const open = (opts = {}) => ui.openReader({
    online: true, sourceId: 'S', mangaKey: 'M', migrationId: 'work', migrationChapter: { bookmarked: true },
    chapters: [{ key: 'first' }, { key: 'next' }], chapterKey: 'first', chapterIndex: 0, onlinePages: pages(1), ...opts,
  });
  const jump = i => ui.jumpToPage(session(), root, i);
  const visibility = state => { document.visibilityState = state; document.dispatchEvent(new Event('visibilitychange')); };
  const hide = () => visibility('hidden');
  const show = () => visibility('visible');
  const scroll = i => { run(16); stage.scrollTop = i * 800; stage.onscroll(); run(16); };
  async function saved() {
    await tick();
    run(750);
    await outbox.flush('work');
    return writes.map(([id, { chapter: c, source_id, manga_key }]) => [id, source_id, manga_key, c.key, c.page, c.read]);
  }
  return { ui, api, store, session, open, images, run, writes, requests, preloads, jump, hide, show, window, scroll, saved, changeSource, root, outbox, journal };
}
const position = (page, read = false, key = 'first') => ['work', 'S', 'M', key, page, read];

test('一页话仅有页表，断图、后台和关闭均不写绑定或读完', async () => {
  const f = fixture();
  await f.open();
  assert.deepEqual(f.requests, []);
  f.images.get(0).fail();
  f.hide();
  await f.ui.closeReader();
  assert.deepEqual(await f.saved(), []);
});

test('翻页预热、旧图迟解码和未加载的末页都不能推进进度', async () => {
  const f = fixture();
  await f.open({ onlinePages: pages(3) });
  const slow = Promise.withResolvers();
  f.images.get(0).load(() => slow.promise);
  f.preloads[0].dispatchEvent(new Event('load'));
  f.jump(1);
  slow.resolve();
  assert.deepEqual(await f.saved(), []);
  f.images.get(1).load();
  assert.deepEqual(await f.saved(), [position(1)]);
  f.ui.stepPage(f.session(), f.root, 1);
  await f.ui.closeReader();
  assert.deepEqual(await f.saved(), [position(1)]);
});

test('恢复绑定内完全相同的已保存页不刷新进度；之后解码的新页仍写入', async () => {
  const f = fixture();
  const saved = {
    key: 'first', number: 3.5, volume: null, page: 2, total: 5, read: false, bookmarked: true,
  };
  await f.open({
    sourceId: 'S', mangaKey: 'M', chapterKey: 'first', chapterNumber: 3.5, chapterVolume: null,
    migrationChapter: saved, migrationBinding: { source_id: 'S', manga_key: 'M' },
    migrationSavedPosition: {
      source_id: 'S', manga_key: 'M', chapter_key: 'first',
      page: 2, total: 5, number: 3.5, volume: null, read: false, keep_position: false,
    },
    startPage: 2, onlinePages: pages(5),
  });
  f.images.get(2).load();
  f.hide();
  f.show();
  assert.deepEqual(await f.saved(), []);
  assert.equal(f.journal.size, 0);

  f.jump(3);
  f.images.get(3).load();
  assert.deepEqual(await f.saved(), [position(3)]);
});

test('同源重载沿用已确认快照，不因新阅读会话重复保存同页', async () => {
  const f = fixture();
  const saved = { key: 'first', number: null, volume: null, page: 1, total: 2, read: true };
  f.api.getSourcePages = async () => Array.from({ length: 2 }, (_, index) => ({ index, url: `online-${index}` }));
  await f.open({
    migrationChapter: saved, migrationBinding: { source_id: 'S', manga_key: 'M' },
    migrationSavedPosition: {
      source_id: 'S', manga_key: 'M', chapter_key: 'first',
      page: 1, total: 2, number: null, volume: null, read: true, keep_position: false,
    },
    startPage: 1, onlinePages: pages(2),
  });
  f.images.get(1).load();
  assert.deepEqual(await f.saved(), []);

  const previous = f.session();
  await f.ui.tryOnlineNavigation(previous, { reload: true });
  assert.notEqual(f.session(), previous);
  assert.equal(f.session().migrationSavedPosition?.chapter_key, 'first');
  f.images.get(1).load();
  assert.deepEqual(await f.saved(), []);
});

test('相同话号但章节键不同的已保存位置不抑制当前章节的解码保存', async () => {
  const f = fixture();
  await f.open({
    sourceId: 'S', mangaKey: 'M', chapterKey: 'current-key', chapterNumber: 3.5,
    migrationChapter: { key: 'saved-key', number: 3.5, volume: null, page: 1, total: 3, read: false },
    migrationBinding: { source_id: 'S', manga_key: 'M' },
    migrationSavedPosition: {
      source_id: 'S', manga_key: 'M', chapter_key: 'saved-key',
      page: 1, total: 3, number: 3.5, volume: null, read: false, keep_position: false,
    },
    startPage: 1, onlinePages: pages(3),
  });
  f.images.get(1).load();
  assert.deepEqual(await f.saved(), [position(1, false, 'current-key')]);
});

test('恢复页所在章节的总页数变化时不能抑制新版本页面的保存', async () => {
  const f = fixture();
  await f.open({
    sourceId: 'S', mangaKey: 'M', chapterKey: 'first', chapterNumber: 3.5,
    migrationChapter: { key: 'first', number: 3.5, volume: null, page: 1, total: 2, read: false },
    migrationBinding: { source_id: 'S', manga_key: 'M' },
    migrationSavedPosition: {
      source_id: 'S', manga_key: 'M', chapter_key: 'first',
      page: 1, total: 2, number: 3.5, volume: null, read: false, keep_position: false,
    },
    startPage: 1, onlinePages: pages(3),
  });
  f.images.get(1).load();
  assert.deepEqual(await f.saved(), [position(1)]);
});

test('恢复的末页仅在成功解码后补上已读状态', async () => {
  const f = fixture();
  await f.open({
    sourceId: 'S', mangaKey: 'M', chapterKey: 'first',
    migrationChapter: { key: 'first', number: null, volume: null, page: 1, total: 2, read: false },
    migrationBinding: { source_id: 'S', manga_key: 'M' },
    migrationSavedPosition: {
      source_id: 'S', manga_key: 'M', chapter_key: 'first',
      page: 1, total: 2, number: null, volume: null, read: false, keep_position: false,
    },
    startPage: 1, onlinePages: pages(2),
  });
  f.images.get(1).load();
  assert.deepEqual(await f.saved(), [position(1, true)]);
});

test('明确从本话首页开始没有恢复快照，成功解码照常保存', async () => {
  const f = fixture();
  await f.open({ startPage: 0, migrationChapter: null, onlinePages: pages(3) });
  f.images.get(0).load();
  assert.deepEqual(await f.saved(), [position(0)]);
});

test('双页仅当前逻辑页可保存，末页解码成功才读完', async () => {
  const f = fixture({ spread: 'double' });
  await f.open({ onlinePages: pages(2) });
  const slow = Promise.withResolvers();
  f.images.get(1).load(() => slow.promise);
  assert.deepEqual(await f.saved(), []);
  f.images.get(0).load();
  assert.deepEqual(await f.saved(), [position(0)]);
  slow.resolve();
  assert.deepEqual(await f.saved(), [position(0), position(0, true)]);
});

test('条漫预载仅在进入当前页后生效，移出窗口再次挂载须重新确认', async () => {
  const f = fixture({ direction: 'webtoon' });
  await f.open({ onlinePages: pages(9) });
  f.images.get(1).load();
  assert.deepEqual(await f.saved(), []);
  f.scroll(1);
  assert.deepEqual(await f.saved(), [position(1)]);
  f.scroll(7);
  f.images.get(7).load();
  assert.deepEqual(await f.saved(), [position(1), position(7)]);
  f.jump(1);
  f.hide();
  await f.ui.closeReader();
  assert.deepEqual(await f.saved(), [position(1), position(7)]);
});

test('空白切章不会读完，旧会话解码晚到不能覆盖新话', async () => {
  const f = fixture();
  await f.open();
  const slow = Promise.withResolvers();
  f.images.get(0).load(() => slow.promise);
  await f.ui.switchChapter(f.session(), 1);
  assert.deepEqual(await f.saved(), []);
  f.images.get(0).load();
  slow.resolve();
  assert.deepEqual(await f.saved(), [position(0, false, 'next')]);
});

test('防抖期间翻到坏图，计时到点、切章或关闭都只写最后看见的成功页一次', async () => {
  for (const action of ['timer', 'chapter', 'close']) {
    const f = fixture();
    await f.open({ onlinePages: pages(3) });
    f.images.get(0).load();
    f.jump(1);
    f.images.get(1).load(async () => {});
    await tick();
    f.jump(2);
    f.images.get(2).fail();
    assert.deepEqual(f.writes, []);
    if (action === 'timer') f.run(750);
    if (action === 'chapter') await f.ui.switchChapter(f.session(), 1);
    if (action === 'close') await f.ui.closeReader();
    await f.outbox.flush('work');
    assert.equal(f.writes.length, 1, action);
    f.hide();
    f.window.dispatchEvent(new Event('pagehide'));
    await f.ui.closeReader();
    assert.deepEqual(await f.saved(), [position(1)], action);
  }
});

test('主动换源按当前断图定位，旧源只写已看页，新源解码前不改绑定或已读', async () => {
  const f = fixture();
  let target;
  f.ui.switchMigrationSource = (_, chapter) => { target = chapter; };
  await f.open({ onlinePages: pages(4), migrationChapter: { page: 1, bookmarked: true } });
  f.jump(2);
  f.images.get(2).load();
  f.jump(3);
  f.images.get(3).fail();
  f.changeSource.dispatchEvent(new Event('click'));
  assert.deepEqual([target.key, target.page, target.read, target.bookmarked], ['first', 3, false, true]);
  assert.deepEqual(await f.saved(), [position(2)]);
  await f.open({ sourceId: 'B', mangaKey: 'other', migrationChapter: target, startPage: target.page, onlinePages: pages(5) });
  const img = f.images.get(3);
  img.load(async () => { throw new Error('无法解码'); });
  assert.deepEqual(await f.saved(), [position(2)]);
  f.run(450);
  assert.match(img.src, /_r=1/);
  img.load(async () => {});
  assert.deepEqual(await f.saved(), [position(2), ['work', 'B', 'other', 'first', 3, false]]);
});

test('后台完成的解码，只有恢复前台时仍为当前页才记账', async () => {
  const f = fixture();
  await f.open({ onlinePages: pages(2) });
  const slow = Promise.withResolvers();
  f.images.get(0).load(() => slow.promise);
  f.hide();
  slow.resolve();
  assert.deepEqual(await f.saved(), []);
  f.show();
  assert.deepEqual(await f.saved(), [position(0)]);
  f.jump(1);
  f.window.dispatchEvent(new Event('pagehide'));
  f.images.get(1).load();
  await f.ui.closeReader();
  f.window.dispatchEvent(new Event('pageshow'));
  assert.deepEqual(await f.saved(), [position(0)]);
});

test('双页末图断图时继续翻动，保留已显示的逻辑页且不触发读完', async () => {
  const f = fixture({ spread: 'double' });
  await f.open({ onlinePages: pages(2), chapters: [{ key: 'first' }] });
  const events = [];
  f.session().flowTracker = { recordChapterFinished: () => events.push('finished'), stop: noop };
  f.ui.showCompletionCelebration = () => events.push('celebration');
  f.images.get(0).load();
  f.images.get(1).fail();
  f.ui.stepPage(f.session(), f.root, 1);
  assert.deepEqual(events, []);
  assert.deepEqual(await f.saved(), [position(0)]);
  f.run(450);
  f.images.get(1).load();
  f.ui.stepPage(f.session(), f.root, 1);
  assert.deepEqual(events, ['finished', 'celebration']);
  assert.deepEqual(await f.saved(), [position(0), position(0, true)]);
});

test('同一内联图重试，旧解码迟到不能替新请求确认已读', async () => {
  const f = fixture();
  await f.open({ onlinePages: [{ base64_data: 'abc' }] });
  const img = f.images.get(0);
  const first = Promise.withResolvers(), retry = Promise.withResolvers();
  img.load(() => first.promise);
  img.fail();
  f.run(450);
  img.load(() => retry.promise);
  first.resolve();
  assert.deepEqual(await f.saved(), []);
  retry.resolve();
  assert.deepEqual(await f.saved(), [position(0, true)]);
  f.hide();
  await f.ui.closeReader();
  assert.deepEqual(await f.saved(), [position(0, true)]);
});

test('被动回看首页后翻到坏图，只能补写带保留标记的首页；明确翻回首页可重读', async () => {
  const f = fixture();
  await f.open({ onlinePages: pages(2), chapterIndex: 1, chapterKey: 'next' });
  await f.ui.switchChapter(f.session(), -1);
  f.images.get(0).load();
  f.jump(1);
  f.images.get(1).fail();
  await f.saved();
  assert.deepEqual(f.writes.map(([, p]) => [p.chapter.page, p.keep_position, p.chapter.read]), [[0, true, false]]);
  f.jump(0);
  f.images.get(0).load();
  await f.saved();
  assert.deepEqual(f.writes.map(([, p]) => [p.chapter.page, p.keep_position, p.chapter.read]), [[0, true, false], [0, false, false]]);
});

test('断线期间已解码页在防抖前落盘；快速退出、重新加载仍补写原始位置', async () => {
  const f = fixture();
  f.api.saveMigrationProgress = async () => { throw new Error('offline'); };
  await f.open({ onlinePages: pages(4), startPage: 2 });
  f.images.get(2).load(async () => {});
  await tick();
  const pending = [...f.journal.values()].map(JSON.parse);
  assert.deepEqual(pending.map(e => [e.id, e.payload.chapter.page, e.payload.chapter.read]), [['work', 2, false]]);
  f.jump(3);
  f.images.get(3).fail();
  await f.ui.closeReader();
  await f.outbox.flush('work');
  const reloaded = fixture({ spread: 'single' }, f.journal);
  assert.deepEqual(await reloaded.saved(), [position(2)]);
  assert.equal(reloaded.writes[0][1].chapter.updated_ms, pending[0].payload.chapter.updated_ms);
  assert.equal(f.journal.size, 0);
});

test('图损坏时显示重试控件，实际解码成功后移除控件并更新已读', async () => {
  const f = fixture();
  await f.open({ onlinePages: pages(2) });
  f.images.get(0).load();
  await f.saved();
  f.jump(1);
  const img = f.images.get(1);
  img.fail(); f.run(450);
  img.fail(); f.run(1100);
  img.fail();
  assert.ok(img.frame.classList.contains('is-image-error'));
  assert.match(img.frame.button.textContent, /第 2 页加载失败 · 点此重试/);
  assert.deepEqual(await f.saved(), [position(0)]);
  img.frame.button.dispatchEvent(new Event('click'));
  img.load(async () => {});
  assert.deepEqual(await f.saved(), [position(0), position(1, true)]);
  assert.equal(img.frame.classList.contains('is-image-error'), false);
  assert.equal(img.frame.button, null);
});
