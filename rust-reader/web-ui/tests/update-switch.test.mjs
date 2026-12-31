import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// In the product tree, use sibling public modules. In this isolated worktree,
// point explicitly at the real product tree; never copy or replace algorithms.
const moduleUrl = name => process.env.UPDATE_SWITCH_PRODUCT_ROOT
  ? pathToFileURL(resolve(process.env.UPDATE_SWITCH_PRODUCT_ROOT, 'rust-reader/web-ui/js/views', name))
  : new URL('../js/views/' + name, import.meta.url);
const { localTarget, onlineTarget, changed } = await import(moduleUrl('update-target.js'));
const { prepareUpdate } = await import(moduleUrl('update-reading.js'));
globalThis.fetch = () => { throw Error('This synthetic test must not use the network'); };

// Reuse the existing update-reading fixture's source/work, interleaved A/B
// groups, newer B progress and download metadata. Add one same-number A part.
const identity = { source_id: 's', manga_key: 'm' }, id = 's::m';
const card = { ...identity, work_key: id, reading_group: { name: 'A' } };
const rows = ['31', '30', '22', '21', '20', '11', '10'].map(key => ({
  key, scanlator: ['11', '21', '31'].includes(key) ? 'B' : 'A',
  chapter_number: Number(key[0]),
  title: key === '20' ? '第 2 话①' : key === '22' ? '第 2 话②' : '同名',
}));
const directory = { ...identity, chapters: rows };
const entry = (chapter_key, extras = {}) => ({ work_key: id, chapter_key,
  current_page: 1, page_count: 3, updated_at: 10, completed: false, ...extras });
function snapshot() {
  return {
    work_key: id,
    work: { ...identity, work_key: id, title: '书', in_library: true, total_chapters: 7,
      last_chapter_key: '21', last_page: 2, last_page_fraction: 0.75, last_page_count: 4 },
    chapters: {
      '10': entry('10', { completed: true }),
      '20': entry('20', { completed: true, visual_anchor: 'old-upper-page' }),
      '21': entry('21', { updated_at: 20, current_page: 2, page_count: 4, visual_anchor: 'B-page' }),
    },
    reading_group: { name: 'A', chapter_keys: ['10', '20', '22', '30'] },
    follow: { known_keys: rows.map(c => c.key), latest_key: '31', revision: 7,
      group: { name: 'A', keys: ['30', '22', '20', '10'], latest_key: '30', current: true } },
  };
}
const download = key => ({ id: 'book' + key, page_count: 3, offline_available: true,
  chapter_aliases: [], chapter_link: { book_id: 'book' + key, metadata: {
    source_id: 's', manga_id: 'm', chapter_id: key, chapter_number: Number(key[0]),
    chapter_title: rows.find(c => c.key === key).title,
  } } });
const pages = key => ({ ...identity, chapter_key: key,
  pages: [0, 1, 2].map(i => ({ index: i, url: 'synthetic-' + key + '-page-' + i })) });
function unreadUpper(state) {
  // A real explicit-unread state: preserve the single chapter identity, reset
  // its page/completion, clear its anchor. Do not publish a new catalogue.
  state.chapters['20'] = entry('20', {
    current_page: 0, completed: false, explicitly_unread: true, updated_at: 30,
  });
}
const tuple = next => [next.sourceId, next.mangaKey, next.workId,
  next.chapterKey, next.startPage, next.expectedPageCount, next.pageFraction, next.visualAnchor];
const expected = key => ['s', 'm', 's::m', key, 0, 0, 0, undefined];
function fixture(books = []) {
  const state = snapshot(), calls = [], controller = new AbortController();
  const api = {
    getOnlineWorkState: async (s, m, options) => {
      assert.deepEqual([s, m, options.fromUpdates], ['s', 'm', true]);
      calls.push(['state', s, m]);
      return structuredClone(state);
    },
    getLibrary: async () => { calls.push(['library']); return { books: structuredClone(books) }; },
    getSourceChapters: async (s, m) => { calls.push(['directory', s, m]); return structuredClone(directory); },
    getSourcePages: async (s, m, key) => { calls.push(['pages', s, m, key]); return pages(key); },
  };
  return { state, calls, api, controller,
    run: () => prepareUpdate(card, { api, signal: controller.signal, hidden: () => new Set() }) };
}
function hold(f, method) {
  let release, entered;
  const waiting = new Promise(done => { entered = done; });
  f.api[method] = (...args) => new Promise(done => {
    release = done;
    f.calls.push([method, ...args.slice(0, 3).filter(x => typeof x === 'string')]);
    entered();
  });
  return { waiting, release: value => release(value) };
}
const sourceCalls = f => f.calls.filter(c => ['directory', 'pages', 'getSourcePages'].includes(c[0]));

test('下篇目录页表在途，上篇标未读：拒绝旧 22；新点击原来源原作 20 第 1 页', { timeout: 2000 }, async () => {
  const f = fixture(), old = hold(f, 'getSourcePages');
  const pending = f.run();
  const rejected = assert.rejects(pending, { message: changed });
  await old.waiting;
  assert.deepEqual(sourceCalls(f), [['directory', 's', 'm'], ['getSourcePages', 's', 'm', '22']]);
  unreadUpper(f.state);
  assert.equal(f.state.follow.revision, 7); // Same catalogue version must not hide the edit.
  old.release(pages('22'));
  await rejected;
  f.api.getSourcePages = async (s, m, key) => { f.calls.push(['pages', s, m, key]); return pages(key); };
  const next = await f.run();
  assert.deepEqual(tuple(next), expected('20'));
  assert.deepEqual(next.chapters.map(c => c.key), ['10', '20', '22', '30']);
  assert.equal(next.onlinePages[0].url, 'synthetic-20-page-0');
  assert.deepEqual(sourceCalls(f).at(-1), ['pages', 's', 'm', '20']);
});

test('旧本地清单晚到，仅有下篇下载：不越过重新标未读的上篇；新点击在线补 20', { timeout: 2000 }, async () => {
  const f = fixture([download('22')]), old = hold(f, 'getLibrary');
  const pending = f.run();
  const rejected = assert.rejects(pending, { message: changed });
  await old.waiting;
  assert.deepEqual(f.calls[0], ['state', 's', 'm']);
  unreadUpper(f.state);
  old.release({ books: [download('22')] });
  await rejected;
  assert.deepEqual(sourceCalls(f), []);
  assert.equal(localTarget(card, f.state, [download('22')], new Set()), null);
  f.api.getLibrary = async () => ({ books: [download('22')] });
  const next = await f.run();
  assert.deepEqual(tuple(next), expected('20'));
  assert.equal(next.offlineOnly, false);
  assert.deepEqual(sourceCalls(f), [['directory', 's', 'm'], ['pages', 's', 'm', '20']]);
});

test('上篇无下载且来源停用：拒绝缺下载，不能把同号下篇当成上篇', async () => {
  const f = fixture([download('22')]);
  unreadUpper(f.state);
  await assert.rejects(prepareUpdate({ ...card, health: 'disabled' }, {
    api: f.api, signal: f.controller.signal, hidden: () => new Set(),
  }), /这话未下载，请先启用来源/);
  assert.deepEqual(sourceCalls(f), []);
  assert.deepEqual(tuple(onlineTarget(card, f.state, directory)), expected('20'));
});

test('不改状态的正对照：同一个迟到本地清单仍打开原作下篇 22 第 1 页，不借 B21 第 3 页', { timeout: 2000 }, async () => {
  const f = fixture([download('22')]), old = hold(f, 'getLibrary');
  const pending = f.run();
  await old.waiting;
  old.release({ books: [download('22')] });
  const next = await pending;
  assert.deepEqual(tuple(next), expected('22'));
  assert.equal(next.localBookId, 'book22');
  assert.equal(next.offlineOnly, true);
  assert.deepEqual(next.chapters.map(c => c.key), ['22']); // Gap at 20 prevents a false contiguous prefix.
  assert.deepEqual(sourceCalls(f), []);
  f.controller.abort(); // The feed ticket retires before reader confirmation.
  await next.verifyUpdate(new AbortController().signal);
  unreadUpper(f.state);
  await assert.rejects(next.verifyUpdate(new AbortController().signal), { message: changed });
  assert.deepEqual(sourceCalls(f), []);
});
