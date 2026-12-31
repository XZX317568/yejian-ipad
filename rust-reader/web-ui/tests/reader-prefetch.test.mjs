// node --test rust-reader/web-ui/tests/reader-prefetch.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { nextTarget, createChapterPrefetch } from '../js/views/reader-prefetch.js';
import { normalizeProPrefs } from '../js/views/reader-ambient.js';
import { chapterPosition } from '../js/views/reader-failover.js';

const makeSession = () => ({
  online: true, sourceId: 'S', mangaKey: 'M', chapterKey: 'B', chapterIndex: 1,
  chapters: [{ key: 'Z' }, { key: 'B' }, { key: 'X' }, { key: 'Y' }],
  pages: Array(30), currentPage: 27, proPrefs: normalizeProPrefs({}),
});
const tick = () => new Promise(resolve => setImmediate(resolve));

test('只按阅读方向取紧邻一话，短章只在最后一页，大章不早于倒数第三页', () => {
  const s = makeSession();
  assert.equal(nextTarget(s).chapterKey, 'X');
  for (const patch of [
    { online: false }, { currentPage: 26 }, { currentPage: 30 }, { privateReading: true },
    { destroyed: true }, { pageHidden: true }, { chapterIndex: -1 }, { chapterIndex: 0 },
    { chapterIndex: 3, chapterKey: 'Y' }, { sourceId: '' }, { mangaKey: '' },
    { proPrefs: normalizeProPrefs({ prefetchNext: false, webtoonGap: 8 }) },
  ]) assert.equal(nextTarget({ ...s, ...patch }), null);
  for (const next of [{ key: 'B' }, { key: ' ' }, { key: 'X', source_id: 'other' }, { key: 'X', manga_key: 'other' }]) {
    assert.equal(nextTarget({ ...s, chapters: [{}, { key: 'B' }, next] }), null);
  }
  for (const connection of [{ saveData: true }, { type: 'none' }, ...['slow-2g','2g','3g'].map(effectiveType => ({effectiveType}))]) {
    assert.equal(nextTarget(s, { connection }), null);
  }
  assert.equal(nextTarget(s, { onLine: false }), null);
  s.pages = Array(3);
  s.currentPage = 1;
  assert.equal(nextTarget(s), null);
  s.currentPage = 2;
  assert.equal(nextTarget(s).chapterKey, 'X');
});

function cacheFixture(pages) {
  const session = makeSession(), calls = [], images = [];
  const cache = createChapterPrefetch({
    api: {
      proxyImageUrl: (id, url) => id + '/' + url,
      getSourcePages: async (...args) => { calls.push(args); return pages; },
    },
    createImage: () => {
      const img = { removeAttribute() { this.src = ''; } };
      images.push(img);
      return img;
    },
    target: () => nextTarget(session),
    localPages: async () => null,
  });
  const signal = new AbortController().signal;
  return { cache, session, images, calls, signal };
}

test('一次只热一张；临时首图不能跨来源、作品、章节或 URL 移交', async () => {
  const { cache, images, calls, signal } = cacheFixture([{ url: 'first' }, { url: 'other' }]);
  cache.update(false);
  assert.equal(calls.length, 0);
  for (let i = 0; i < 50; i++) cache.update(true);
  const pages = await cache.consume('X', signal);
  assert.equal(calls.length, 1);
  assert.equal(images.length, 1);
  assert.equal(images[0].src, 'S/first');
  assert.equal(pages.length, 2);
  for (const args of [['B','M','X','S/first'], ['S','B','X','S/first'], ['S','M','Z','S/first'], ['S','M','X','local']]) {
    assert.equal(cache.takeImage(...args), null);
  }
  assert.equal(cache.takeImage('S', 'M', 'X', 'S/first'), images[0]);
  assert.equal(await cache.consume('X', signal), null);
  assert.equal(images[0].src, 'S/first');
});

test('空表、内联大图、超限表与过大像素图不常驻；不会因滚动而重试', async () => {
  for (const pages of [[], [{base64_data:'abc'}], Array(513).fill({url:'url'}),
    [{url:'x'.repeat(524289)}], [{url:'x',width:5000,height:5000}]]) {
    const { cache, images, calls, signal } = cacheFixture(pages);
    cache.update(true);
    assert.equal(await cache.consume('X', signal), null);
    cache.update(true);
    assert.equal(calls.length, 1);
    assert.equal(images.length, 0);
    cache.clear();
  }
  const f = cacheFixture([{url:'unknown-size'}]);
  f.cache.update(true);
  await tick();
  Object.assign(f.images[0], { naturalWidth: 5000, naturalHeight: 5000 }).onload();
  assert.equal(f.images[0].src, '');
  assert.equal(await f.cache.consume('X', f.signal), null);
});

test('同键异源、失效下载及迟到响应都不得命中', async () => {
  const f = cacheFixture([{url:'/api/reader/page/removed/0'}]);
  f.cache.update(true);
  assert.equal(await f.cache.consume('X', f.signal), null);
  f.cache.clear();
  const deferred = Promise.withResolvers();
  const g = cacheFixture(deferred.promise);
  g.cache.update(true);
  g.session.sourceId = 'other';
  deferred.resolve([{url:'stale'}]);
  await tick();
  assert.equal(g.images.length, 0);
  assert.equal(await g.cache.consume('X', g.signal), null);
});

test('手动切章读取当前版本自己的章节位置，已读重看，不能使用跨版本的同键记录', async () => {
  const row = { chapter_key: 'X', current_page: 3, page_count: 5, visual_anchor: 'v1.saved' };
  const api = { getOnlineWorkState: async () => ({
    work_key: 'S::M', work: { source_id:'S', manga_key:'M', last_chapter_key:'B', last_page:3, last_page_fraction:0.8 },
    chapters: { X: row },
  }) };
  assert.deepEqual(await chapterPosition(api,'S','M','X'), { page:3, count:5, fraction:0, visualAnchor:'v1.saved' });
  row.completed = true;
  assert.deepEqual(await chapterPosition(api,'S','M','X'), { page:0, count:0, fraction:0 });
  await assert.rejects(chapterPosition(api,'S','M2','X'), /核对/);
  row.chapter_key = 'B';
  await assert.rejects(chapterPosition(api,'S','M','X'), /核对/);
});
