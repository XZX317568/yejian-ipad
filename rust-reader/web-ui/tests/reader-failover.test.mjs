// node --test rust-reader/web-ui/tests/reader-failover.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import * as helpers from '../js/views/reader-failover.js';
import { canSeekEdition } from '../js/views/reader-rescue.js';
import { canPack } from '../js/views/reader-pack.js';
import { pageIssue } from '../js/views/reader-image-issue.js';

const { mapReaderPage, matchChapter, readerCandidates, recoveryChain } = helpers;
const candidate = (source_id) => ({ source_id, manga: { key: 'comic', title: 'Book' } });
const chapter = (n, vol, title) => ({ key: `ch${n}`, chapter_number: n, volume_number: vol, title });
const pages = (n) => Array.from({ length: n }, (_, i) => ({ url: `image-${i}` }));

test('逻辑页等长原位，异长按首末页比例映射，未知总长只夹紧', () => {
  for (const [page, from, to, expected] of [
    [4, 11, 11, 4], [5, 11, 21, 10], [7, 11, 4, 2], [9, 10, 25, 24],
    [99, 10, 5, 4], [-1, 20, 11, 0], [7, 0, 15, 7], [7, 0, 2, 1], [0, 1, 23, 0], [2, 5, 1, 0],
  ]) assert.equal(mapReaderPage(page, from, to), expected);
});

test('同卷同号优先，保留零和小数话，拒绝跨卷、重复、缺卷歧义', () => {
  const target = chapter(2.5, 2, '落日');
  assert.equal(matchChapter(target, [chapter(2.5, 1), chapter(2, 2), chapter('2.50', '2')]), 2);
  assert.equal(matchChapter(chapter(0), [chapter(''), chapter(0)]), 1);
  assert.equal(matchChapter(target, [chapter(2.5, 1, '落日')]), -1);
  assert.equal(matchChapter(target, [chapter(2.5)]), -1);
  assert.equal(matchChapter(chapter(2.5), [chapter(2.5, 1), target]), -1);
  assert.equal(matchChapter(target, [target, target]), -1);
});

test('唯一可靠标题可匹配，不能覆盖不同话号，拒绝泛称或占位标题', () => {
  const target = { title: 'ＡＢＣ 归来' };
  assert.equal(matchChapter(target, [{ title: '其他' }, { title: 'abc归来' }]), 1);
  assert.equal(matchChapter(target, [target, target]), -1);
  assert.equal(matchChapter(chapter(5, 1, '归来'), [chapter(6, 1, '归来')]), -1);
  for (const title of ['', '12', '第 1 话', 'Chapter 02', '番外', '无标题']) {
    assert.equal(matchChapter({ title }, [{ title }]), -1);
  }
});

test('discover 候选按来源与漫画键去重，保留顺序和元数据', () => {
  const b = { ...candidate('B'), score: 42 };
  const alt = { source_id: 'A', manga: { key: 'other' } };
  assert.deepEqual(readerCandidates([null, {}, candidate('A'), b, candidate('B'), alt], 'A', 'comic'), [b, alt]);
});

// 在隔离上下文中运行 reader.js 内部事件处理，替换浏览器依赖、计时器和最终画布挂载。
const reader = readFileSync(new URL('../js/views/reader.js', import.meta.url), 'utf8')
  .replace("await import('./folio-links.js')", "links")
  .replace(/^import [^;]+;/gm, '').replace(/^export /gm, '');
function fixture(sources = ['B']) {
  const session = {
    online: true, sourceId: 'A', mangaKey: 'comic', chapterKey: 'ch5',
    chapters: [chapter(5, 1), chapter(6, 1)], chapterIndex: 0,
    prefs: { direction: 'webtoon' }, pages: pages(11), currentPage: 5, pageFraction: 0.4,
    backupCandidates: sources.map(candidate),
  };
  session.recovery = recoveryChain(session);
  const opens = [], calls = [], messages = [], timers = [], remembered = [];
  const api = {
    async getSourceChapters(source) {
      calls.push(source);
      return { chapters: [chapter(6, 1), chapter(5, 1)] };
    },
    async getSourcePages(source, key, ch) {
      calls.push(`${source}/${ch}`);
      return { pages: pages(21) };
    },
  };
  const context = vm.createContext({
    ...helpers, session, api, AbortController, queueMicrotask, opens, haptic() {},
    canSeekEdition, canPack, pageIssue,
    // The fake frame models the retry button only; retain its real handlers.
    pageIssuePanel: (_, button, page, live, seek) => Object.assign(button, {page,live,seek}),
    openModal() {}, store: { books: [] },
    links: { async rememberSwitch(payload) { remembered.push(payload); } },
    // 导航单测模拟读者在预览中确认；真实解码与交互由 reader-page-match 单测覆盖。
    confirmReplacement: async (_, next) => next.startPage,
    decodePage: async () => ({}), pageUrl: (_, id, p) => p.url,
    showToast: (message) => messages.push(message), setTimeout: (fn, ms) => timers.push({ fn, ms }),
    document: { querySelector: () => null, createElement: () => Object.assign(new EventTarget(), { style: {} }) },
  });
  vm.runInContext(`${reader}\nactiveSession = session; const start = openReader; openReader = opts => { opens.push(opts); return activeSession; };`, context);
  function image(index = 5, url = '/image?x=1') {
    const img = Object.assign(new EventTarget(), { isConnected: true, dataset: { imgPage: index }, src: url });
    const frame = {
      classList: { add() {}, remove() {} },
      querySelector: () => frame.button,
      appendChild(button) { frame.button = button; button.remove = () => { frame.button = null; }; },
    };
    context.attachResilientImageLoader(img, frame, index, url, session);
    const fail = () => img.dispatchEvent(new Event('error'));
    const exhaust = () => {
      for (const delay of [450, 1100]) {
        fail();
        const timer = timers.shift();
        assert.equal(timer.ms, delay);
        timer.fn();
      }
      fail();
    };
    return { img, frame, fail, exhaust };
  }
  return { session, api, context, opens, calls, messages, image, timers, remembered };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('未绑定的断图不触发检索；只在主动选择后用实际断页定位且预览取消不写关联', async () => {
  const { session, context, image, calls, opens, remembered } = fixture([]);
  session.title = 'Book';
  const { exhaust, frame } = image(6);
  exhaust();
  await flush();
  assert.deepEqual(calls, []);
  let selected;
  context.showSourceSheet = (_, page) => {selected=page;};
  assert.equal(typeof frame.button.seek, 'function');
  frame.button.seek();
  assert.equal(selected,6);
  assert.equal(session.currentPage,5);
  let seen;
  context.confirmReplacement = async (_, next, originals, index, signal, live, open, verify) => {
    seen={index,verify,seed:next.startPage,excluded:originals[index]===null};
    return null;
  };
  await context.tryOnlineNavigation(session,{manual:candidate('B'),verify:true,page:selected});
  assert.deepEqual(seen,{index:6,verify:true,seed:12,excluded:true});
  assert.deepEqual(calls,['B','B/ch5']);
  assert.equal(remembered.length,0);
  assert.equal(opens.length,0);
  assert.equal(session.backupCandidates.length,0);
});

test('首开在线空页表时寻找同话，未知原总页数时保留指定页', async () => {
  const { context, api, opens } = fixture();
  const root = { classList: { add() {} }, querySelector: () => null };
  context.document.getElementById = () => root;
  Object.assign(context, {
    bridge: { setKeepAwake() {}, setStatusBarHidden() {} }, iconHtml() {}, esc: String,
    loadEnhanceState() {}, loadTapZonePreset() {}, createReadingEtaTracker() {}, loadProPrefs() {},
    store: { books: [] },
  });
  api.getReaderPrefs = async () => null;
  const pageRequests = [];
  api.getSourcePages = async (source) => {
    pageRequests.push(source);
    return source === 'A' ? [] : pages(9);
  };
  await vm.runInContext('activeSession = null; start({ ...session, startPage: 6 })', context);
  assert.deepEqual(pageRequests, ['A', 'B']);
  assert.equal(opens[0].sourceId, 'B');
  assert.equal(opens[0].chapterKey, 'ch5');
  assert.equal(opens[0].startPage, 6);
});

test('缺少 URL 时手动重试重新拉取本源页表并保留位置', async () => {
  const { image, opens, calls } = fixture([]);
  const { frame } = image(5, '');
  await flush();
  frame.button.dispatchEvent(new Event('click'));
  await flush();
  assert.deepEqual(calls, ['A/ch5']);
  assert.equal(opens[0].startPage, 10);
});

test('手动指定来源，匹配倒序目录，携带页内进度和可切回来源，只请求一次页表', async () => {
  const { context, session, calls, opens } = fixture(['B', 'C']);
  await context.tryOnlineNavigation(session, { manual: session.backupCandidates[1] });
  assert.deepEqual(calls, ['C', 'C/ch5']);
  assert.equal(opens[0].chapterIndex, 0);
  assert.equal(opens[0].chapters[opens[0].chapterIndex].key, 'ch5');
  assert.equal(opens[0].chapters[opens[0].chapterIndex+1].key, 'ch6');
  assert.equal(opens[0].startPage, 10);
  assert.equal(opens[0].pageFraction, 0.4);
  assert.deepEqual(opens[0].backupCandidates.map(c => c.source_id), ['A', 'B']);
});

test('匹配失败留在旧画布，明确提示手动选话，绝不按目录下标请求', async () => {
  const { context, session, api, opens, messages, calls } = fixture();
  api.getSourceChapters = async () => [chapter(99, 1)];
  await context.tryOnlineNavigation(session, { manual: session.backupCandidates[0] });
  assert.equal(calls.length, 0);
  assert.equal(opens.length, 0);
  assert.match(messages.at(-1), /手动选话/);
});

test('切章无图或请求失败，恢复目标话首页，全部失败保留原位置', async () => {
  for (const response of [[], { pages: [{}] }, [null, { url: 'second-page' }], null]) {
    const { session, context, api, opens } = fixture();
    api.getSourcePages = async (source) => {
      if (source === 'B') return [{ base64_data: 'abc' }];
      if (!response) throw new Error('offline');
      return response;
    };
    await context.switchChapter(session, 1);
    assert.equal(opens[0].sourceId, 'B');
    assert.equal(opens[0].chapterKey, 'ch6');
    assert.equal(opens[0].startPage, 0);
    api.getSourcePages = async () => [];
    await context.switchChapter(session, 1);
    assert.equal(opens.length, 1);
    assert.equal(session.currentPage, 5);
  }
});

test('图片退避两次再换源，A→B 后同话故障不回跳 A', async () => {
  const { context, session, calls, opens, image } = fixture();
  const { exhaust, frame } = image();
  exhaust();
  await flush();
  assert.match(frame.button.textContent, /点此重试/);
  assert.equal(opens[0].startPage, 10);
  Object.assign(session, opens[0]);
  await context.tryOnlineNavigation(session);
  assert.equal(opens.length, 1);
  assert.deepEqual(calls, ['B', 'B/ch5']);
});

test('连续换源保留原卷号和原始进度，中间源缺卷、页数很少也不串话', async () => {
  const { context, session, api, opens } = fixture(['B', 'C']);
  session.chapters[0].title = '归来';
  api.getSourceChapters = async (source) => source === 'B'
    ? [chapter(5, null, '归来')]
    : [chapter(5, 2, '归来'), chapter(5, 1, '归来')];
  api.getSourcePages = async (source) => pages(source === 'B' ? 2 : 11);
  await context.tryOnlineNavigation(session);
  Object.assign(session, opens[0], { currentPage: 1, pages: pages(2) });
  context.confirmReplacement = async () => 5;
  await context.tryOnlineNavigation(session);
  assert.equal(opens[1].sourceId, 'C');
  assert.equal(opens[1].chapterIndex, 1);
  assert.equal(opens[1].startPage, 5);
});

test('双页任一张断图可恢复，比例对应页缺图时仍可手选偏移页', async () => {
  const { session, image, api, opens, context } = fixture(['B', 'C']);
  context.confirmReplacement = async (_, next) => next.onlinePages[5] ? 5 : 6;
  session.prefs = { direction: 'rtl', spread: 'double' };
  api.getSourcePages = async (source) => {
    const result = pages(11);
    if (source === 'B') result[5] = null;
    return result;
  };
  image(4).exhaust();
  await flush();
  assert.equal(opens[0].sourceId, 'B');
  assert.equal(opens[0].startPage, 6);
});

test('跳过失败来源，每话最多三个自动候选，包括连续错误', async () => {
  const { context, session, api, opens, calls } = fixture(['B', 'C', 'D', 'E']);
  api.getSourcePages = async () => [];
  await context.tryOnlineNavigation(session);
  await context.tryOnlineNavigation(session);
  assert.deepEqual(calls, ['B', 'C', 'D']);
  assert.equal(opens.length, 0);
});

test('本地图片、条漫预载和已卸载的旧图不触发换源', async () => {
  const { image, session, calls, timers } = fixture();
  image(4).exhaust();
  const { img, fail } = image();
  fail();
  img.isConnected = false;
  timers.shift().fn();
  assert.equal(img.src, '/image?x=1');
  session.online = false;
  image().exhaust();
  await flush();
  assert.deepEqual(calls, []);
});

test('重试、离开当前页、关闭或新操作使旧请求失效，即使接口忽略 abort', async () => {
  for (const action of ['retry', 'page', 'close', 'manual']) {
    const { session, context, image, api, opens } = fixture(['B', 'C']);
    const slow = Promise.withResolvers();
    api.getSourcePages = (source) => source === 'B' ? slow.promise : pages(6);
    const { frame, img, exhaust } = image();
    exhaust();
    await flush();
    if (action === 'retry') {
      frame.button.dispatchEvent(new Event('click'));
      assert.match(img.src, /&_r=0/);
    } else if (action === 'page') session.currentPage++;
    else if (action === 'close') session.destroyed = true;
    else await context.tryOnlineNavigation(session, { manual: session.backupCandidates[1] });
    slow.resolve(pages(9));
    await flush();
    assert.deepEqual(opens.map(o => o.sourceId), action === 'manual' ? ['C'] : []);
  }
});

test('跨源与撤销保留首源身份；仅在成功安装后关联，原进度不被待选页覆盖', async () => {
  const { session, context, opens, remembered } = fixture(['B', 'C']);
  session.sourceName = '甲';
  session.title = 'Book';
  session.switchPages = session.pages;
  session.backupCandidates[0].manga.key = 'b';
  session.backupCandidates[1].manga.key = 'c';
  context.confirmReplacement = async () => null;
  await context.tryOnlineNavigation(session, { manual: session.backupCandidates[0] });
  assert.equal(opens.length, 0);
  assert.equal(remembered.length, 0);
  context.confirmReplacement = async () => 7;
  await context.tryOnlineNavigation(session, { manual: session.backupCandidates[0] });
  assert.equal(session.currentPage, 5);
  assert.equal(remembered[0].origin.source_name, '甲');
  assert.equal(remembered[0].active.manga.key, 'b');
  Object.assign(session, opens[0], { currentPage: 7, switchPages: opens[0].onlinePages });
  await context.tryOnlineNavigation(session, { manual: session.backupCandidates[1] });
  assert.equal(opens[1].stableSourceId, 'A');
  assert.equal(opens[1].stableMangaKey, 'comic');
  assert.equal(opens[1].sourceId, 'C');
  assert.equal(opens[1].mangaKey, 'c');
  assert.equal(remembered[1].origin.source_id, 'A');
  assert.equal(remembered[1].active.source_id, 'C');
  assert.deepEqual(remembered[1].candidates.map(c => c.source_id), ['B', 'A']);
  Object.assign(session, opens[1], { currentPage: 10 });
  context.decodePage = async () => { throw Error('offline'); };
  await context.tryOnlineNavigation(session, { undo: true });
  assert.equal(opens.length, 2);
  assert.equal(remembered.length, 2);
  context.decodePage = async () => ({});
  await context.tryOnlineNavigation(session, { undo: true });
  assert.equal(opens[2].sourceId, 'B');
  assert.equal(opens[2].startPage, 7);
  assert.equal(remembered[2].origin.source_id, 'A');
});

test('取消、读者翻页、安装失败及隐私模式不记关联', async () => {
  for (const reason of ['abort', 'failed', 'private']) {
    const { session, context, remembered, opens } = fixture();
    if (reason === 'abort') context.confirmReplacement = async () => {
      context.resetReadingAnchor(session);
      return 3;
    };
    if (reason === 'failed') context.openReader = () => undefined;
    if (reason === 'private') context.store.incognito = true;
    await context.tryOnlineNavigation(session);
    assert.equal(remembered.length, 0);
    assert.equal(opens.length, Number(reason === 'private'));
  }
});

test('断图重试期间不提交失败页，恢复后仍按实际源与漫画键写入', async () => {
  const { context, session, api, image } = fixture();
  session.stableSourceId = 'first';
  session.stableMangaKey = 'firstKey';
  const saved = [];
  api.saveOnlineProgress = async row => saved.push(row);
  const { fail, img } = image();
  fail();
  context.persistProgressNow(session);
  assert.equal(saved.length, 0);
  context.clearTimeout = () => {};
  img.naturalWidth = 100;
  img.dispatchEvent(new Event('load'));
  context.persistProgressNow(session);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].source_id, 'A');
  assert.equal(saved[0].manga_key, 'comic');
  assert.equal(saved[0].page, 5);
});

test('同号不误跳番外、上下篇或合刊',()=>{
  for (const other of ['番外篇', '合刊', '第 5 话（上）', 'Extra 5', '5-6话']) {
    assert.equal(matchChapter(chapter(5,1,'第5话'), [chapter(5,1,other)]), -1);
  }
  assert.equal(matchChapter(chapter(5,1,'下篇'),[chapter(5,1,'上篇')]), -1);
});

test('缺页不能把原进度夹到末页、误记已读；完整恢复后允许续读',()=>{
  const {validateResumePages}=helpers;
  assert.throws(()=>validateResumePages(pages(2),4,6),/页数不足/);
  assert.throws(()=>validateResumePages(pages(2),1,6),/页数不足/);
  assert.throws(()=>validateResumePages(pages(2),2,undefined),/页数不足/);
  assert.doesNotThrow(()=>validateResumePages(pages(6),4,6));
});

test('成功换源和撤销不弹旧页码；撤销使用原章节和页内位置', async () => {
  const { context, session, opens, messages } = fixture();
  session.switchPages = session.pages;
  session.splitHalf = 'second';
  await context.tryOnlineNavigation(session, { manual: session.backupCandidates[0] });
  Object.assign(session, opens[0], { currentPage: 12, pageFraction: 0.1, chapterKey: 'ch6' });
  await context.tryOnlineNavigation(session, { undo: true });
  assert.equal(opens[1].chapterKey, 'ch5');
  assert.equal(opens[1].startPage, 5);
  assert.equal(opens[1].pageFraction, 0.4);
  assert.equal(opens[1].resumeSecondHalf, true);
  assert.deepEqual(messages, []);
});
