// node --test rust-reader/web-ui/tests/reader-progress.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import * as migration from '../js/views/migration-core.js';
import { createProgressOutbox } from '../js/views/migration-outbox.js';
import { pageUrl } from '../js/views/reader-page-match.js';
import { visualAnchor, locateAnchor } from '../js/views/reader-visual-anchor.js';
import { findLocalPages } from '../js/views/folio-offline.js';
import * as prefetch from '../js/views/reader-prefetch.js';
import * as failover from '../js/views/reader-failover.js';
import { canSeekEdition } from '../js/views/reader-rescue.js';
import { canPack } from '../js/views/reader-pack.js';
import { pageIssue } from '../js/views/reader-image-issue.js';
import * as offline from '../js/views/reader-offline.js';
import { createWebtoonRestore, confirmedResumeFraction } from '../js/views/reader-webtoon-restore.js';

const script = readFileSync(new URL('../js/views/reader.js', import.meta.url), 'utf8')
  .replace(/^import [^;]+;/gm, '').replace(/^export /gm, '');
const tick = () => new Promise(resolve => setImmediate(resolve));
const pages = n => Array.from({ length: n }, (_, i) => ({ index: i + 10, url: `image-${i}` }));
const noop = () => {};
const node = () => Object.assign(new EventTarget(), { style: {}, classList: { add: noop, remove: noop } });

// 执行真实 openReader、两种画布的挂载/卸载、重试和保存。只模拟 DOM、时钟和外部服务。
function fixture(prefs = { spread: 'single' }, journal = new Map(), geometry = false) {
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
    for (const [, index, src] of html.matchAll(/data-img-page="(\d+)"(?:\s+src="([^"]*)")?/g)) {
      const flags = new Set();
      const frame = {
        classList: { add: value => flags.add(value), remove: value => flags.delete(value), contains: value => flags.has(value) },
        querySelector: () => frame.button,
        appendChild(btn) { frame.button = btn; btn.remove = () => { frame.button = null; }; },
      };
      const img = Object.assign(node(), {
        dataset: { imgPage: index }, src, isConnected: true, closest: () => frame, frame,
        load(decode, width = 400, height = 800) {
          Object.assign(img, { naturalWidth: width, naturalHeight: height, complete: true, decode });
          img.dispatchEvent(new Event('load'));
        },
        fail() { img.naturalWidth = 0; img.dispatchEvent(new Event('error')); },
      });
      img.attributes = [{ name: 'data-img-page', value: index }];
      img.replaceWith = other => {
        img.isConnected = false;
        Object.assign(other, { closest: () => frame, frame, isConnected: true });
        images.set(+index, other);
      };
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
    if (geometry) {
      const heights = [...html.matchAll(/data-strip-idx="\d+" style="min-height:([\d.]+)px/g)].map(m => Number(m[1]));
      slots.forEach((slot, i) => {
        slot.dataset = { stripIdx: String(i) };
        slot.style.minHeight = `${heights[i]}px`;
        Object.defineProperties(slot, {
          offsetHeight: { get: () => Math.max(parseFloat(slot.style.minHeight) || 0,
            images.get(i)?.naturalWidth ? stage.clientWidth * images.get(i).naturalHeight / images.get(i).naturalWidth : 0) },
          offsetTop: { get: () => 12 + slots.slice(0, i).reduce((sum, s) => sum + s.offsetHeight + 8, 0) },
        });
      });
    }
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
    ...migration, ...failover, ...prefetch, ...offline, createWebtoonRestore, confirmedResumeFraction,
    URLSearchParams, findLocalPages, getVaultBookIds: () => new Set(),
    canSeekEdition, canPack, pageIssue, pageIssuePanel: (_, button) => button,
    pageUrl, visualAnchor, locateAnchor, openModal: noop, stageMigrationProgress: outbox.stage, waitForMigration: outbox.flush,
    AbortController, queueMicrotask, api, store, document, window,
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; }, clearTimeout: fn => timers.delete(fn),
    requestAnimationFrame(fn) { timers.set(fn, 16); return fn; }, cancelAnimationFrame: fn => timers.delete(fn),
    Image: class extends EventTarget {
      constructor() { super(); preloads.push(this); }
      set src(url) { this.url = url; if (this.breakOnSet) this.onerror?.(); }
      get src() { return this.url; }
      setAttribute(name, value) { if (name === 'data-img-page') this.dataset = { imgPage: value }; }
      removeAttribute() { this.url = ''; }
      load() {
        Object.assign(this, { naturalWidth: 400, naturalHeight: 800, complete: true });
        this.onload?.();
        this.dispatchEvent(new Event('load'));
      }
    },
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
  return { ui, api, store, session, open, images, run, writes, requests, preloads, jump, hide, show, window, scroll, saved, changeSource, root, outbox, journal, stage };
}

test('短话双页要等末页解码才跨章预取；已载首图挂载后再确认进度', async () => {
  const f = onlineReader();
  f.api.getReaderPrefs = async () => ({ direction: 'rtl', spread: 'double' });
  await f.openOnline({ onlinePages: pages(4), startPage: 2 });
  f.images.get(2).load();
  f.run(750);
  assert.equal(f.writes[0].completed, false);
  assert.deepEqual(f.requests, []);
  f.images.get(3).load();
  await tick();
  const first = f.preloads.find(img => img.fetchPriority === 'low');
  first.load();
  const decode = Promise.withResolvers();
  first.decode = () => decode.promise;
  await f.turn();
  assert.equal(f.images.get(0), first);
  assert.equal(first.src, 'image-0');
  f.run(750);
  assert.deepEqual(f.writes.map(p => [p.chapter_key, p.completed]), [['first', false], ['first', true]]);
  decode.resolve();
  await tick();
  f.run(750);
  assert.equal(f.writes.at(-1).chapter_key, 'next');
  assert.equal(f.writes.at(-1).completed, false);
  await f.ui.closeReader();
});

test('后台打断切章后，迟到的进度请求不能安装下一话或额外拉取页表', async () => {
  const f = onlineReader();
  const pending = Promise.withResolvers();
  f.api.getOnlineWorkState = () => pending.promise;
  await f.openOnline({ startPage: 9 });
  f.images.get(9).load();
  await tick();
  const first = f.preloads.find(img => img.fetchPriority === 'low');
  const turn = f.turn();
  f.hide();
  pending.resolve({ chapters: {} });
  await turn;
  assert.equal(first.src, '');
  assert.equal(f.session().chapterKey, 'first');
  assert.equal(f.requests.length, 1);
  f.show();
  await tick();
  assert.equal(f.requests.length, 2);
  await f.ui.closeReader();
});

function onlineReader(direction = 'ltr', prefs = {}, geometry = false) {
  const f = fixture({ direction, spread: 'single' }, new Map(), geometry);
  f.window.navigator = { connection: new EventTarget() };
  f.api.getLibrary = async () => ({ books: [] });
  f.ui.loadProPrefs = () => ({ prefetchNext: true, ...prefs });
  f.api.getOnlineWorkState = async () => ({ chapters: {} });
  f.api.saveOnlineProgress = async p => { f.writes.push(p); };
  f.openOnline = opts => f.open({ migrationId: null, onlinePages: pages(10), ...opts });
  f.turn = () => f.ui.switchChapter(f.session(), 1);
  return f;
}

test('条漫占位换高与前页迟到：原第3页37.5%/62.5%不回写估高进度，退出再开仍稳', async () => {
  for (const fraction of [0.375, 0.625, 0]) {
    for (const order of [[2, 0, 1], [0, 1, 2]]) {
      const f = onlineReader('webtoon', {}, true);
      const input = { onlinePages: pages(5), startPage: 2, pageFraction: fraction };
      await f.openOnline(input);
      f.run(16);
      for (const i of order) {
        f.images.get(i).load(undefined, 800, 2344);
        await tick();
        f.stage.onscroll(); f.run(16); f.run(750);
        assert.equal(f.session().currentPage, 2);
        assert.equal(f.session().pageFraction, fraction);
      }
      const slot = f.stage.querySelector('.strip-page-slot[data-strip-idx="2"]');
      assert(Math.abs(f.stage.scrollTop - (slot.offsetTop + fraction * slot.offsetHeight)) <= 1);
      assert(f.writes.every(p => p.page === 2 && p.page_fraction === fraction));
      await f.ui.closeReader();
      const saved = f.writes.at(-1);
      await f.openOnline({ ...input, startPage: saved.page, pageFraction: saved.page_fraction });
      for (const i of order) { f.images.get(i).load(undefined, 800, 2344); await tick(); }
      const reopened = f.stage.querySelector('.strip-page-slot[data-strip-idx="2"]');
      assert(Math.abs(f.stage.scrollTop - (reopened.offsetTop + fraction * reopened.offsetHeight)) <= 1);
      await f.ui.closeReader();
    }
  }
});

test('原页显式确认保留比例，换页/页数变化/不可信页索引不用原比例；取消无写入', async () => {
  for (const kind of ['same', 'different', 'count', 'index', 'cancel']) {
    const f = onlineReader('webtoon', {}, true);
    const original = Array.from({ length: kind === 'count' ? 6 : 5 }, (_, i) => ({ index: i, url: `image-${i}` }));
    if (kind === 'index') original[2].index = 9;
    f.ui.locateAnchor = async () => ({ confident: false });
    f.ui.previewPage = async () => kind === 'cancel' ? null : kind === 'different' ? 3 : 2;
    await f.openOnline({ onlinePages: original, expectedPageCount: 5, startPage: 2,
      pageFraction: 0.625, visualAnchor: { synthetic: true } });
    if (kind === 'cancel') { assert.deepEqual(f.writes, []); assert.equal(f.session(), null); continue; }
    assert.equal(f.session().currentPage, kind === 'different' ? 3 : 2);
    assert.equal(f.session().pageFraction, kind === 'same' ? 0.625 : 0);
    await f.ui.closeReader();
  }
});

test('条漫用户先滚走或跳出虚拟窗口：迟到解码不拉回；后续滚动和保存属于新输入', async () => {
  for (const input of ['wheel', 'touchmove', 'pointermove', 'step', 'jump']) {
    const f = onlineReader('webtoon', {}, true);
    await f.openOnline({ onlinePages: pages(12), startPage: 2, pageFraction: 0.625 });
    const old = f.images.get(2);
    if (input === 'jump') f.jump(9);
    else if (input === 'step') {
      f.stage.scrollBy = ({ top }) => { f.stage.scrollTop += top; };
      f.ui.stepPage(f.session(), f.root, 1);
    } else {
      const event = new Event(input);
      if (input === 'pointermove') Object.defineProperty(event, 'buttons', { value: 1 });
      f.stage.dispatchEvent(event);
      f.stage.scrollTop = 800;
    }
    f.stage.onscroll(); f.run(16);
    const newPage = f.session().currentPage, newFraction = f.session().pageFraction;
    old.load(undefined, 800, 2344); await tick();
    assert.equal(f.session().currentPage, newPage);
    assert.equal(f.session().pageFraction, newFraction);
    if (input !== 'jump') {
      f.stage.scrollTop = 100; f.stage.onscroll(); f.run(16);
      assert.equal(f.session().currentPage, 0);
    } else {
      assert.deepEqual([...f.session().mountedStripPages], [6, 7, 8, 9, 10, 11]);
      f.images.get(9).load(undefined, 800, 2344); await tick();
      assert.equal(f.session().currentPage, 9);
      assert.equal(f.session().pageFraction, 0);
    }
    await f.ui.closeReader();
  }
});

test('旧解码、退出和重建回调不动新画布；坏图重试保留原恢复意图', async () => {
  const f = onlineReader('webtoon', {}, true);
  const input = { onlinePages: pages(5), startPage: 2, pageFraction: 0.375 };
  await f.openOnline(input);
  const old = f.images.get(2), pending = Promise.withResolvers();
  old.load(() => pending.promise, 800, 2344);
  f.ui.renderStage(f.session(), f.root, { restoreAnchor: true });
  const current = f.images.get(2);
  pending.resolve(); await tick();
  assert.equal(f.session().onlineImages.get(2).ready, false);
  current.fail(); f.run(450);
  current.load(undefined, 800, 2344); await tick(); f.run(750);
  assert.equal(f.writes.at(-1).page_fraction, 0.375);
  await f.ui.closeReader();
  await f.openOnline({ ...input, chapterKey: 'next', startPage: 1, pageFraction: 0.625 });
  const before = f.stage.scrollTop;
  old.load(undefined, 800, 2344); await tick();
  assert.equal(f.stage.scrollTop, before);
  assert.equal(f.session().chapterKey, 'next');
  assert.equal(f.session().currentPage, 1);
  await f.ui.closeReader();
});

test('条漫窗口重建消费最新跳页而非延迟前旧锚点，缓存尺寸也能重算', async () => {
  const f = onlineReader('webtoon', {}, true);
  Object.assign(f.window, { innerWidth: 400, innerHeight: 600 });
  await f.openOnline({ onlinePages: pages(5), startPage: 2, pageFraction: 0.625 });
  for (let i = 0; i < 5; i++) { f.images.get(i).load(undefined, 800, 2344); await tick(); }
  f.stage.clientWidth = 300; f.window.innerWidth = 300;
  f.window.dispatchEvent(new Event('resize'));
  f.jump(3); f.run(120);
  assert.equal(f.session().currentPage, 3);
  assert.equal(f.session().pageFraction, 0);
  const slot = f.stage.querySelector('.strip-page-slot[data-strip-idx="3"]');
  assert.equal(slot.offsetHeight, 879);
  assert.equal(f.stage.scrollTop, slot.offsetTop);
  await f.ui.closeReader();
});

test('追更预览确认才核对最终选择；失效时不安装、不写入，正常确认仍尊重选中页', async () => {
  for (const changed of [true,false]) {
    const f=onlineReader();
    const preview=Promise.withResolvers();
    let checked=0,revision=1;
    f.ui.previewPage=()=>preview.promise;
    const opening=f.openOnline({onlinePages:pages(4),expectedPageCount:3,startPage:1,
      async verifyUpdate(signal) {
        checked++;
        if (signal.aborted || revision!==1) throw Error('changed');
      },
    });
    await tick();
    assert.equal(checked,0);
    if (changed) revision++;
    preview.resolve(2);
    await opening;
    assert.equal(checked,1);
    if (changed) {
      assert.equal(f.session(),null);
      assert(f.root.hidden);
      assert.equal(f.images.size,0);
    } else {
      assert.equal(f.session().currentPage,2);
      assert(f.images.has(2));
      await f.ui.closeReader();
    }
    f.run(750);
    assert.deepEqual(f.writes,[]);
  }
});

test('在追更落地复核中切书，旧响应不能关闭新书', async () => {
  const f=onlineReader();
  const gate=Promise.withResolvers();
  let checking;
  const opening=f.openOnline({verifyUpdate:signal=>{checking=signal;return gate.promise;}});
  await tick();
  await f.openOnline({chapterKey:'next'});
  assert(checking.aborted);
  gate.reject(Error('late'));
  await opening;
  assert.equal(f.session().chapterKey,'next');
  await f.ui.closeReader();
});

test('单页和条漫：只在章末已解码后预取，切章接管首图节点，不提前写下一话', async () => {
  for (const direction of ['rtl', 'webtoon']) {
    const f = onlineReader(direction);
    await f.openOnline();
    f.images.get(0).load();
    f.jump(7);
    f.images.get(7).load();
    await tick();
    assert.deepEqual(f.requests, []);
    if (direction === 'webtoon') f.scroll(8); else f.jump(8);
    assert.deepEqual(f.requests, []);
    f.images.get(8).load();
    await tick();
    const first = f.preloads.find(img => img.fetchPriority === 'low');
    assert.equal(first.src, 'image-0');
    f.jump(9);
    f.images.get(9).load();
    await f.turn();
    assert.equal(f.session().chapterKey, 'next');
    assert.equal(f.images.get(0), first);
    assert.deepEqual(f.requests, [['S', 'M', 'next']]);
    assert.deepEqual(f.writes.map(p => [p.chapter_key, p.page, p.completed, p.visual_anchor]),
      [['first', 9, true, 'v1.9.10.-.-.-']]);
    first.load();
    f.run(750);
    assert.deepEqual(f.writes.map(p => p.chapter_key), ['first', 'next']);
    await f.ui.closeReader();
  }
});

test('翻页与预取共用在途请求；预取失败、坏图或关闭预取后仍能手动重试', async () => {
  for (const mode of ['merge', 'reject', 'image', 'disable']) {
    const f = onlineReader();
    const deferred = Promise.withResolvers();
    const calls = [];
    f.api.getSourcePages = async (...args) => {
      calls.push(args);
      return calls.length === 1 ? deferred.promise : pages(4);
    };
    await f.openOnline({ startPage: 9 });
    f.images.get(9).load();
    assert.equal(calls.length, 1);
    assert.equal(calls[0][3].preferOffline, true);
    const pending = f.turn();
    await tick();
    if (mode === 'reject') deferred.reject(new Error('offline'));
    else {
      if (mode === 'disable') {
        f.session().proPrefs.prefetchNext = false;
        f.ui.refreshChapterPrefetch(f.session());
      }
      if (mode === 'image') f.ui.Image.prototype.breakOnSet = true;
      deferred.resolve(pages(2));
    }
    await pending;
    assert.equal(f.session().chapterKey, 'next');
    assert.equal(calls.length, mode === 'merge' ? 1 : 2, mode);
    assert.equal(f.session().pages.length, mode === 'merge' ? 2 : 4);
    assert.ok(calls.every(c => c[3].preferOffline));
    await f.ui.closeReader();
  }
});

test('已缓存远端也要复查下载，按目标话进度、锚点和页内位置打开本地副本', async () => {
  const f = onlineReader('webtoon');
  const local = pages(5).map((_, index) => ({ index, url: '/api/reader/page/volume/' + index }));
  const history = [];
  f.api.getOnlineWorkState = async (source, manga) => {
    history.push([source, manga]);
    return {
      work_key: 'S::M', work: { source_id: 'S', manga_key: 'M', last_chapter_key: 'next', last_page: 2, last_page_fraction: 0.33 },
      chapters: { next: { chapter_key: 'next', work_key: 'S::M', current_page: 2, page_count: 5, visual_anchor: 'v1.saved' } },
    };
  };
  const checks = [];
  f.ui.locateAnchor = async (anchor, urls, page) => {
    checks.push([anchor, ...urls, page]);
    return { page: 3, confident: true };
  };
  await f.openOnline({ startPage: 9 });
  f.images.get(9).load();
  await tick();
  assert.deepEqual(history, []);
  f.api.getLibrary = async () => ({ books: [{ id: 'volume', page_count: 5, chapter_link: {
    book_id: 'volume', metadata: { source_id: 'S', manga_id: 'M', chapter_id: 'next' },
  } }] });
  f.api.getReaderPages = async () => ({ book_id: 'volume', page_count: 5, pages: local });
  await f.turn();
  assert.deepEqual(history, [['S', 'M']]);
  assert.deepEqual(checks, [['v1.saved', ...local.map(p => p.url), 2]]);
  assert.deepEqual(f.requests, [['S', 'M', 'next']]);
  assert.equal(f.session().currentPage, 3);
  assert.equal(f.session().pageFraction, 0.33);
  assert.equal(f.images.get(3).src, local[3].url);
  assert.equal(f.session().download.localBookId,'volume');
  assert.deepEqual(f.writes.map(p => p.chapter_key), ['first']);
  await f.ui.closeReader();
});

test('切章预览取消、进度不属本源或读取失败：保留画布和锚点，可再点下一话', async () => {
  const f = onlineReader();
  await f.openOnline({ startPage: 9 });
  const before = f.session();
  f.images.get(9).load();
  f.ui.previewPage = async () => null;
  for (const state of [null, { work_key: 'other::M' },
    { chapters: { next: { current_page: 1, page_count: 2, visual_anchor: 'ambiguous' } } }]) {
    f.api.getOnlineWorkState = async () => { if (!state) throw new Error('offline'); return state; };
    await f.turn();
    assert.equal(f.session(), before);
    assert.equal(f.images.get(9).isConnected, true);
  }
  f.api.getOnlineWorkState = async () => ({ chapters: { next: { explicitly_unread: true, current_page: 1 } } });
  await f.turn();
  assert.equal(f.session().chapterKey, 'next');
  assert.equal(f.session().currentPage, 0);
  assert.deepEqual(f.writes.map(p => p.chapter_key), ['first']);
  await f.ui.closeReader();
});

test('迟到的页表不能跨退出、后台、无痕、省流、换书或换源创建图片', async () => {
  for (const action of ['close', 'hide', 'pagehide', 'private', 'saveData', 'switch', 'book']) {
    const f = onlineReader();
    const deferred = Promise.withResolvers();
    let signal;
    f.api.getSourcePages = async (source, manga, chapter, opts) => {
      signal = opts.signal;
      return deferred.promise;
    };
    await f.openOnline({ startPage: 9 });
    f.images.get(9).load();
    if (action === 'close') await f.ui.closeReader();
    if (action === 'hide') f.hide();
    if (action === 'pagehide') f.window.dispatchEvent(new Event('pagehide'));
    if (action === 'private') { f.store.incognito = true; f.ui.refreshChapterPrefetch(f.session()); }
    if (action === 'saveData') {
      const { connection } = f.window.navigator;
      connection.saveData = true;
      connection.dispatchEvent(new Event('change'));
    }
    if (action === 'switch') {
      f.api.getSourceChapters = async () => [];
      await f.ui.tryOnlineNavigation(f.session(), { manual: { source_id: 'B', manga: { key: 'M' } } });
    }
    if (action === 'book') await f.openOnline({ mangaKey: 'other' });
    assert.ok(signal.aborted, action);
    deferred.resolve(pages(2));
    await tick();
    assert.equal(f.preloads.filter(img => img.fetchPriority === 'low').length, 0);
    assert.ok(f.writes.every(p => p.chapter_key === 'first'));
    await f.ui.closeReader();
  }
});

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

test('在线本地复用：同一话先校验画面，再挂载目标页并按实际位置保存', async () => {
  const f = fixture();
  const local = pages(5).map((_, index) => ({ index, url: '/api/reader/page/volume/' + index }));
  f.api.getLibrary = async () => ({books:[{id:'volume',page_count:5,chapter_aliases:[],
    chapter_link:{book_id:'volume',metadata:{source_id:'S',manga_id:'M',chapter_id:'first'}}}]});
  f.api.getReaderPages = async () => ({book_id:'volume',page_count:5,pages:local});
  const calls = [], writes = [];
  f.api.getSourcePages = async (...args) => { calls.push(args); return { pages: local }; };
  f.api.saveOnlineProgress = async payload => writes.push(payload);
  const checks = [];
  f.ui.locateAnchor = async (anchor, urls, page) => {
    checks.push([anchor, ...urls, page]);
    return { page: 3, confident: true };
  };
  await f.open({ migrationId: null, onlinePages: undefined, startPage: 1, expectedPageCount: 5,
    visualAnchor: 'v1.test', pageFraction: 0.42, chapterIndex: 1 });
  assert.equal(calls[0][3].preferOffline, true);
  assert.deepEqual(checks, [['v1.test', ...local.map(p => p.url), 1]]);
  assert.equal(f.session().chapterIndex, 0);
  assert.equal(f.images.get(3).src, local[3].url);
  assert.equal(writes.length, 0);
  f.images.get(3).load();
  await f.saved();
  assert.deepEqual(writes.map(p => [p.page, p.page_fraction, p.visual_anchor, p.offline_book_id]),
    [[3, 0.42, 'v1.3.5.-.-.-','volume']]);
});

test('同页数替换和加页均须确认，取消不写；缩页保留旧位置', async () => {
  for (const count of [3, 4, 2]) {
    const f = fixture();
    const writes = [], previews = [];
    f.api.saveOnlineProgress = async payload => writes.push(payload);
    f.ui.previewPage = async opts => { previews.push(opts.countChanged); return null; };
    await f.open({ migrationId: null, onlinePages: pages(count), startPage: 1,
      expectedPageCount: 3, visualAnchor: 'v1.1.3.-.-.-' });
    await f.saved();
    assert.deepEqual(previews, count === 2 ? [] : [count === 4]);
    assert.equal(f.images.size, 0);
    assert.equal(writes.length, 0);
    if (count !== 2) assert.equal(f.session(), null);
    else assert.match(f.root.innerHTML, /页数不足/);
  }
});

test('无锚点按旧页打开；无痕打开后即使退出无痕也不能补写', async () => {
  const f = fixture();
  const writes = [];
  f.api.saveOnlineProgress = async payload => writes.push(payload);
  f.store.incognito = true;
  await f.open({ migrationId: null, onlinePages: pages(3), startPage: 1, expectedPageCount: 3 });
  f.images.get(1).load();
  f.store.incognito = false;
  await f.saved();
  await f.ui.closeReader();
  assert.deepEqual(writes, []);
});

test('在线切章等待预设时翻页使切章失效，不让迟到的安装抢回画布', async () => {
  const f = fixture();
  await f.open({ migrationId: null, onlinePages: pages(3) });
  const before = f.session();
  let finish;
  f.api.getReaderPrefs = () => new Promise(resolve => { finish = resolve; });
  const pending = f.ui.switchChapter(before, 1);
  await tick();
  f.jump(2);
  finish({ spread: 'single' });
  await pending;
  assert.equal(f.session(), before);
  assert.equal(before.currentPage, 2);
  assert.equal(before.chapterKey, 'first');
  assert.equal(before.destroyed, false);
});

// 用真实 findLocalPages 和本机 manifest；任何源请求、代理图或翻译初始化均计入越界。
function downloadedReader(direction = 'ltr') {
  const f = onlineReader(direction);
  const events = new EventTarget(), hidden = new Set(), decoded = [], order = [];
  const chapters = [
    { key: 'first', title: '第 2 话', pageCount: 4, localBookId: 'vol' },
    { key: 'next', title: '第 9 话 · 月光', pageCount: 4, localBookId: 'vol' },
  ];
  const books = chapters.map(ch => ({
    id: ch.localBookId, page_count: ch.pageCount, chapter_link: { book_id: ch.localBookId,
      metadata: { source_id: 'S', manga_id: 'M', chapter_id: ch.key } },
  }));
  const url = (id, i) => '/api/reader/page/' + id + '/' + i;
  const manifest = id => ({ book_id: id, page_count: 4, pages: pages(4).map((_, index) => ({ index, url: url(id, index) })) });
  const unexpected = () => { f.requests.push('unexpected'); throw Error('不应发起请求'); };
  f.window.navigator.onLine = false;
  f.root.appendChild = noop;
  f.ui.document.createElement = () => Object.assign(node(), { setAttribute: noop });
  f.ui.sse.on = (name, callback) => {
    events.addEventListener(name, callback);
    return () => events.removeEventListener(name, callback);
  };
  f.ui.getVaultBookIds = () => hidden;
  f.ui.createTranslateController = unexpected;
  f.ui.decodePage = async link => { decoded.push(link); };
  const state = {
    work_key: 'S::M', work: { work_key: 'S::M', source_id: 'S', manga_key: 'M',
      last_chapter_key: 'next', last_page: 2, last_page_fraction: 0.4 },
    chapters: {
      first: { work_key: 'S::M', chapter_key: 'first', current_page: 3, page_count: 4, explicitly_unread: true },
      next: { work_key: 'S::M', chapter_key: 'next', current_page: 2, page_count: 4 },
    },
  };
  Object.assign(f.api, {
    getSourceChapters: unexpected, proxyImageUrl: unexpected, readerPageUrl: url,
    async getLibrary() { order.push('library'); return { books }; },
    async getReaderPages(id) { order.push('manifest'); return manifest(id); },
    async getOnlineWorkState(s, m) { order.push(s + '/' + m); return state; },
  });
  const start = opts => f.openOnline({
    offlineOnly: true, chapters, knownChapterKeys: [], onlinePages: manifest('vol').pages,
    backupCandidates: [{ source_id: 'B', manga: { key: 'B' } }], ...opts,
  });
  const prompt = () => {
    const slot = { querySelector: () => null };
    f.ui.updateNextChapterPrompt(f.session(), { querySelector: sel => sel === '#reader-next-chapter-slot' ? slot : null });
    return slot.innerHTML;
  };
  return { ...f, events, hidden, decoded, order, start, chapters, books, state, manifest, url, prompt };
}

test('离线限定：同一原卷的非连续两话，断网只预读本机，按话恢复和重读，不提交子集目录', async () => {
  for (const direction of ['ltr', 'webtoon']) {
    const f = downloadedReader(direction);
    await f.start({ startPage: 3 });
    assert.match(f.root.innerHTML, /离线 · 第 2 话/);
    assert.match(f.root.innerHTML, /下一条下载：第 9 话 · 月光/);
    assert.doesNotMatch(f.root.innerHTML, /下一话|切换来源|tr-drawer/);
    f.images.get(3).load();
    await tick();
    const warm = f.preloads.find(img => img.fetchPriority === 'low');
    assert.equal(warm?.src, f.url('vol', 0));
    assert.match(f.prompt(), /下一条下载：第 9 话 · 月光/);
    assert.equal(f.writes.length, 0);
    f.order.length = 0;
    await f.turn();
    assert.equal(f.order[0], 'S/M');
    assert.equal(f.session().offlineOnly, true);
    assert.equal(f.session().currentPage, 2);
    assert.equal(f.session().pageFraction, 0.4);
    assert.equal(f.images.get(2).src, f.url('vol', 2));
    assert.deepEqual(f.decoded, [f.url('vol', 2)]);
    assert.deepEqual(f.writes.map(w => w.chapter_key), ['first']);
    f.images.get(2).load();
    f.run(750);
    f.jump(3);
    f.images.get(3).load();
    assert.match(f.prompt(), /已到最后一条下载/);
    await f.ui.switchChapter(f.session(), -1);
    assert.equal(f.session().currentPage, 0);
    assert.deepEqual(f.writes.map(w => [w.chapter_key, w.page, w.completed]),
      [['first', 3, true], ['next', 2, false], ['next', 3, true]]);
    for (const row of f.writes) {
      assert.deepEqual([row.source_id, row.manga_key, row.page_count], ['S', 'M', 4]);
      for (const field of ['known_chapter_keys','total_chapters','latest_chapter','latest_chapter_key','in_library']) {
        assert.equal(Object.hasOwn(row, field), false);
      }
    }
    await f.ui.closeReader();
    assert.deepEqual(f.requests, []);
  }
});

test('同档别名来自原卷 chapter_aliases，跨话使用目标锚点，不使用传入的过期首屏 URL', async () => {
  const f = downloadedReader();
  const alias = f.books.pop();
  f.books[0].chapter_aliases = [alias.chapter_link];
  f.state.chapters.next.visual_anchor = 'v1.next';
  const lookups = [];
  f.ui.locateAnchor = async (anchor, urls, seed) => {
    lookups.push([anchor, ...urls, seed]);
    return { confident: true, page: 1 };
  };
  await f.start({ onlinePages: [{ url: 'https://example.invalid/old' }] });
  assert.equal(f.images.get(0).src, f.url('vol', 0));
  await f.turn();
  assert.deepEqual(lookups, [['v1.next', ...f.manifest('vol').pages.map(p => p.url), 2]]);
  assert.equal(f.session().chapterKey, 'next');
  assert.equal(f.images.get(1).src, f.url('vol', 1));
  await f.ui.closeReader();
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.requests, []);
});

test('离线首开清单晚到：书架撤销、退出或作品转私密均不挂图', async () => {
  for (const action of ['cancel', 'close', 'private']) {
    const f = downloadedReader();
    const wait = Promise.withResolvers();
    let allowed = true;
    f.api.getReaderPages = () => wait.promise;
    const opening = f.start({ canInstall: () => allowed });
    await tick();
    if (action === 'close') await f.ui.closeReader();
    if (action === 'cancel') allowed = false;
    if (action === 'private') f.hidden.add('online::S::M');
    wait.resolve(f.manifest('vol'));
    await opening;
    if (action !== 'private') assert.equal(f.session(), null);
    assert.equal(f.images.size, 0);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.requests, []);
    await f.ui.closeReader();
  }
});

test('下一条下载使用不同原卷；转私密后即使预读成功也不接管首图，恢复后可重试', async () => {
  const f = downloadedReader();
  f.chapters[1].localBookId = f.books[1].id = f.books[1].chapter_link.book_id = 'second';
  f.state.chapters.next.completed = true;
  await f.start({ startPage: 3 });
  const before = f.session();
  f.images.get(3).load();
  await tick();
  const warm = f.preloads.find(img => img.fetchPriority === 'low');
  assert.equal(warm.src, f.url('second', 0));
  warm.load();
  f.hidden.add('second');
  await f.turn();
  assert.equal(f.session(), before);
  assert.equal(warm.src, '');
  assert.deepEqual(f.writes, []);
  f.hidden.clear();
  await f.turn();
  assert.equal(f.session().chapterKey, 'next');
  assert.equal(f.images.get(0).src, f.url('second', 0));
  assert.notEqual(f.images.get(0), warm);
  assert.deepEqual(f.writes.map(p => p.chapter_key), ['first']);
  await f.ui.closeReader();
  assert.deepEqual(f.requests, []);
});

test('离线首开不信任旧页表：私密、错卷、移除、缺页、远端 URL 都不挂图或换源', async () => {
  for (const reason of ['hidden', 'other', 'removed', 'short', 'url', 'stale']) {
    const f = downloadedReader();
    if (reason === 'hidden') f.hidden.add('vol');
    if (reason === 'other') f.chapters[0].localBookId = 'wrong';
    if (reason === 'removed') f.books.splice(0, 1);
    if (reason === 'short') f.chapters[0].pageCount = 5;
    if (reason === 'url') f.api.getReaderPages = async id => {
      const m = f.manifest(id);
      m.pages[1].url = 'https://example.invalid/wrong';
      return m;
    };
    await f.start(reason === 'stale' ? { expectedPageCount: 8 } : {});
    assert.match(f.root.innerHTML, /已保留原进度/, reason);
    assert.equal(f.images.size, 0);
    assert.deepEqual(f.requests, []);
    await f.ui.closeReader();
    assert.deepEqual(f.writes, []);
  }
});

test('离线切章拒绝坏图、失效缓存和异常进度，不替换原画布；退出时忽略迟到解码', async () => {
  for (const reason of ['removed', 'moved', 'wrong-work', 'short', 'decode', 'closed', 'private']) {
    const f = downloadedReader();
    await f.start({ startPage: 3 });
    const before = f.session();
    f.images.get(3).load();
    await tick();
    if (reason === 'removed') f.books.pop();
    if (reason === 'moved') Object.assign(f.books[1], { id: 'changed', chapter_link: { ...f.books[1].chapter_link, book_id: 'changed' } });
    if (reason === 'wrong-work') f.state.work_key = 'Other::M';
    if (reason === 'short') f.state.chapters.next.page_count = 6;
    if (reason === 'decode') f.ui.decodePage = async () => { throw Error('bad'); };
    if (reason === 'closed') f.ui.decodePage = () => f.ui.closeReader();
    if (reason === 'private') f.ui.decodePage = async () => { f.hidden.add('vol'); };
    await f.turn();
    assert.equal(f.session(), ['closed', 'private'].includes(reason) ? null : before, reason);
    assert.ok(f.writes.every(row => row.chapter_key === 'first'));
    assert.deepEqual(f.requests, []);
    await f.ui.closeReader();
  }
});

test('离线断图点重试只重新核对本卷，失败不写，恢复后等实际图解码再写', async () => {
  const f = downloadedReader();
  await f.start({ startPage: 1 });
  const img = f.images.get(1);
  img.fail();
  f.run(750);
  const retry = () => img.frame.button.dispatchEvent(new Event('click'));
  const before = f.session();
  f.books[0].removed = true;
  retry();
  await tick();
  assert.equal(f.session(), before);
  assert.deepEqual(f.writes, []);
  f.books[0].removed = false;
  retry();
  await tick();
  assert.notEqual(f.session(), before);
  assert.equal(f.session().currentPage, 1);
  assert.deepEqual(f.writes, []);
  f.images.get(1).load();
  await f.ui.closeReader();
  assert.deepEqual(f.writes.map(w => [w.chapter_key, w.page]), [['first', 1]]);
  assert.deepEqual(f.requests, []);
});

test('原卷转私密或被移除后撤下画面，取消在途预读和延迟保存', async () => {
  for (const reason of ['hidden', 'removed']) {
    const f = downloadedReader();
    await f.start({ startPage: 3 });
    f.images.get(3).load();
    await tick();
    const warm = f.preloads.find(img => img.fetchPriority === 'low');
    if (reason === 'hidden') f.hidden.add('vol');
    else f.books.splice(0);
    f.events.dispatchEvent(new Event('library_changed'));
    assert.equal(f.root.style.visibility, 'hidden');
    await tick();
    f.run(750);
    assert.equal(f.session(), null);
    assert.equal(f.root.hidden, true);
    assert.equal(warm.src, '');
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.requests, []);
  }
});

test('常规阅读仅提交完整目录，显式空目录、缓存子集、少于历史总数或丢失最新章均只写进度', async () => {
  for (const reason of ['normal', 'empty', 'subset', 'short', 'latest']) {
    const f = onlineReader();
    const chapters = [{ key: 'first' }, { key: 'next' }];
    if (reason === 'subset') chapters[0].localBookId = 'local';
    f.store.onlineWorks = [{ source_id: 'S', manga_key: 'M', total_chapters: reason === 'short' ? 3 : 2,
      latest_chapter_key: reason === 'latest' ? 'other' : 'next' }];
    await f.openOnline({ chapters, knownChapterKeys: reason === 'empty' ? [] : ['first', 'next'] });
    f.images.get(0).load();
    await f.ui.closeReader();
    assert.equal(f.writes[0].total_chapters, reason === 'normal' ? 2 : undefined);
    assert.deepEqual(f.writes[0].known_chapter_keys, reason === 'normal' ? ['first', 'next'] : undefined);
  }
});

test('在线目录命中原卷时保留全目录，原卷失效的缓存末页被拒后立即退出且不重复保存', async () => {
  const f = onlineReader();
  const local = [0,1].map(index => ({index,url:'/api/reader/page/vol/'+index}));
  const volume = {id:'vol',page_count:2,chapter_aliases:[],
    chapter_link:{book_id:'vol',metadata:{source_id:'S',manga_id:'M',chapter_id:'first'}}};
  f.api.getLibrary = async () => ({books:[volume]});
  f.api.getReaderPages = async () => ({book_id:'vol',page_count:2,pages:local});
  f.api.getSourcePages = async () => ({offline:true,pages:local});
  f.api.saveOnlineProgress = async p => {
    f.writes.push(p);
    if (p.completed) throw Object.assign(Error('unavailable'),{status:409,code:'download_unavailable'});
  };
  await f.openOnline({onlinePages:undefined,knownChapterKeys:['first','next']});
  assert.equal(f.session().offlineOnly,false);
  f.images.get(0).load();
  await tick();
  f.run(750);
  volume.offline_available=false;
  f.jump(1);
  f.images.get(1).load();
  await tick();
  f.run(750);
  await tick();
  f.run(1000);
  assert.equal(f.session(),null);
  assert.deepEqual(f.writes.map(p=>[p.page,p.completed,p.offline_book_id,p.total_chapters]),
    [[0,false,'vol',2],[1,true,'vol',2]]);
});

test('本话临时引用一次性接管预读 Image；预读不能代替当前页解码', async () => {
  const f = fixture();
  await f.open({ onlinePages: [0, 1, 2].map(index => ({ index, url: 'yejian-page:test:' + index })) });
  const next = f.preloads.find(img => img.src === 'yejian-page:test:1');
  const ready = f.preloads.find(img => img.src === 'yejian-page:test:2');
  assert.ok(next && ready);
  const pending = Promise.withResolvers();
  ready.decode = () => pending.promise;
  ready.load();
  assert.deepEqual(await f.saved(), []);
  f.jump(1);
  assert.equal(f.images.get(1), next);
  assert.equal(f.session().preloadedImages.has(next.src), false);
  next.load();
  assert.deepEqual(await f.saved(), [position(1)]);
  f.jump(2);
  assert.equal(f.images.get(2), ready);
  assert.deepEqual(await f.saved(), [position(1)]);
  pending.resolve();
  assert.deepEqual(await f.saved(), [position(1), position(2, true)]);
});
