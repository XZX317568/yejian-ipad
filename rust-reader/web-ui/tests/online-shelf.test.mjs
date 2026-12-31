// node --test rust-reader/web-ui/tests/online-shelf.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const storage = { length: 0, getItem: () => null, setItem() {}, removeItem() {} };
Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
globalThis.window = Object.assign(new EventTarget(), { localStorage: storage });
globalThis.document = Object.assign(new EventTarget(), {
  getElementById: () => null,
  documentElement: { dataset: {} },
});

const { store } = await import('../js/state.js');
const {
  makeOnlineWorkKey,
  pickFirstChapterIndex,
  latestChapter,
  normalizeChaptersForReading,
  resolveOnlineResumeTarget,
  onlineWorkToShelfBook,
  mergeUnifiedShelfBooks,
  syncOnlineWorkInStore,
  removeOnlineWorkFromStore,
} = await import('../js/views/online-shelf.js');

test('pickFirstChapterIndex 与 normalizeChaptersForReading 正确统一倒序与正序目录', () => {
  const desc = [
    { key: 'c3', chapter_number: 3 },
    { key: 'c2', chapter_number: 2 },
    { key: 'c1', chapter_number: 1 },
  ];
  assert.equal(pickFirstChapterIndex(desc), 2);
  const normDesc = normalizeChaptersForReading(desc, 2);
  assert.deepEqual(normDesc.chapters.map((c) => c.key), ['c1', 'c2', 'c3']);
  assert.equal(normDesc.chapterIndex, 0);

  const asc = [
    { key: 'c1', chapter_number: 1 },
    { key: 'c2', chapter_number: 2 },
    { key: 'c3', chapter_number: 3 },
  ];
  assert.equal(pickFirstChapterIndex(asc), 0);
  const normAsc = normalizeChaptersForReading(asc, 0);
  assert.deepEqual(normAsc.chapters.map((c) => c.key), ['c1', 'c2', 'c3']);
  assert.equal(normAsc.chapterIndex, 0);

  // 2 话里第 1 话读到 2/4 页 -> 折算进度为 25%
  const weightedBook = onlineWorkToShelfBook({
    source_id: 'js:demo',
    manga_key: 'm-w',
    title: '进度折算',
    in_library: true,
    total_chapters: 2,
    unread_count: 2,
    last_chapter_key: 'c1',
    last_page: 1,
    last_page_count: 4,
    last_read_at: 1000,
  });
  assert.equal(weightedBook.progress_percent, 25);

  // 2 话里第 1 话读完末页 (4/4 页, unread_count=1) -> 精确为 50%，不叠加二次话内进度
  const halfDoneBook = onlineWorkToShelfBook({
    source_id: 'js:demo',
    manga_key: 'm-w2',
    title: '单话读完',
    in_library: true,
    total_chapters: 2,
    unread_count: 1,
    last_chapter_key: 'c1',
    last_page: 3,
    last_page_count: 4,
    last_read_at: 2000,
  });
  assert.equal(halfDoneBook.progress_percent, 50);
});

test('resolveOnlineResumeTarget 精准区分首读、页内续读与读完自动衔接下一话', () => {
  const desc = [
    { key: 'c3', title: '第3话', chapter_number: 3 },
    { key: 'c2', title: '第2话', chapter_number: 2 },
    { key: 'c1', title: '第1话', chapter_number: 1 },
  ];

  // 未读过 -> 第 1 话第 1 页
  const fresh = resolveOnlineResumeTarget(desc, null, {});
  assert.equal(fresh.mode, 'start');
  assert.equal(fresh.chapter.key, 'c1');
  assert.equal(fresh.startPage, 0);

  // c1 读到第 5 页未读完 -> 回到 c1 第 5 页
  const mid = resolveOnlineResumeTarget(
    desc,
    { last_chapter_key: 'c1', last_page: 4, last_page_fraction: 0.42 },
    { c1: { current_page: 4, page_count: 18, completed: false, explicitly_unread: false } },
  );
  assert.equal(mid.mode, 'resume');
  assert.equal(mid.chapter.key, 'c1');
  assert.equal(mid.startPage, 4);
  assert.equal(mid.pageFraction, 0.42);

  // c1 已读完 -> 自动衔接下一话 c2
  const next = resolveOnlineResumeTarget(
    desc,
    { last_chapter_key: 'c1', last_page: 17 },
    { c1: { current_page: 17, page_count: 18, completed: true, explicitly_unread: false } },
  );
  assert.equal(next.mode, 'next');
  assert.equal(next.chapter.key, 'c2');
  assert.equal(next.startPage, 0);
});

test('mergeUnifiedShelfBooks 统一混排本地与在架在线作品并排除仅历史记录', () => {
  const localBooks = [
    { id: 'b1', title: '本地旧书', last_read_at: 1000, updated_at: 1000, page_count: 20, current_page: 3 },
  ];
  const onlineWorks = [
    {
      work_key: makeOnlineWorkKey('js:demo', 'm1'),
      source_id: 'js:demo',
      source_name: '测试源',
      manga_key: 'm1',
      title: '在线热漫',
      author: '作者甲',
      cover_url: 'https://img.invalid/1.jpg',
      in_library: true,
      total_chapters: 10,
      unread_count: 7,
      last_chapter_key: 'c3',
      last_chapter_title: '第 3 话',
      last_page: 5,
      last_page_count: 20,
      last_read_at: 5000,
      updated_at: 5000,
    },
    {
      work_key: makeOnlineWorkKey('js:demo', 'm2'),
      source_id: 'js:demo',
      manga_key: 'm2',
      title: '仅历史未加书架',
      in_library: false,
      last_read_at: 9000,
      updated_at: 9000,
    },
  ];
  const mockApi = { proxyImageUrl: (sid, url) => `/proxy?s=${sid}&u=${url}` };

  const merged = mergeUnifiedShelfBooks(localBooks, onlineWorks, { sort: 'recent', apiClient: mockApi });
  assert.equal(merged.length, 2);
  assert.equal(merged[0].title, '在线热漫');
  assert.equal(merged[0].is_online, true);
  assert.equal(merged[0].cover_url, '/proxy?s=js:demo&u=https://img.invalid/1.jpg');
  assert.equal(merged[1].id, 'b1');

  // 搜索筛选同样命中在线作品
  const searched = mergeUnifiedShelfBooks(localBooks, onlineWorks, { query: '热漫', apiClient: mockApi });
  assert.equal(searched.length, 1);
  assert.equal(searched[0].manga_key, 'm1');
});

test('syncOnlineWorkInStore 与 removeOnlineWorkFromStore 实时更新书架和保留历史', () => {
  store.onlineWorks = [];
  store.onlineHistory = [];

  const wk = makeOnlineWorkKey('js:demo', 'm9');
  syncOnlineWorkInStore({
    work_key: wk,
    source_id: 'js:demo',
    manga_key: 'm9',
    title: '星轨',
    in_library: true,
    last_chapter_key: 'c1',
    last_page: 2,
    last_read_at: 12345,
  });
  assert.equal(store.onlineWorks.length, 1);
  assert.equal(store.onlineHistory.length, 1);

  removeOnlineWorkFromStore(wk, { keepHistory: true });
  assert.equal(store.onlineWorks.length, 0);
  assert.equal(store.onlineHistory.length, 1);
  assert.equal(store.onlineHistory[0].in_library, false);

  const book = onlineWorkToShelfBook(store.onlineHistory[0]);
  assert.equal(book.is_online, true);
  assert.equal(book.id, `online::${wk}`);
});

test('收藏、续读与追更按卷、话、小数与日期判断，不把空话号当作零', () => {
  const chapters = [{key:'a', volume_number:1, chapter_number:9},
    {key:'b', volume_number:2, chapter_number:1}, {key:'c', volume_number:2, chapter_number:1.5}];
  for (const rows of [chapters, [...chapters].reverse()]) {
    assert.equal(latestChapter(rows).key,'c');
    assert.deepEqual(normalizeChaptersForReading(rows).chapters.map(c=>c.key), ['a','b','c']);
    assert.equal(resolveOnlineResumeTarget(rows,{last_chapter_key:'a'},{a:{completed:true}}).chapter.key,'b');
  }
  const rows = [{key:'full',chapter_number:100,date_uploaded:10}, {key:'extra',chapter_number:null,date_uploaded:20}];
  assert.equal(latestChapter(rows).key,'extra');
  assert.equal(pickFirstChapterIndex(rows),0);
  assert.equal(latestChapter([{key:'first'},{key:'second'}]).key,'first');
  assert.equal(latestChapter([]),null);
});
