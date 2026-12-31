// Run real product navigation/reader/anchor modules; only DOM, pixels and API are synthetic.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

const argv = process.argv.slice(2);
const root = resolve(argv.includes('--root') ? argv[argv.indexOf('--root') + 1] : 'D:/Documents/aidoku-next');
const direction = argv.includes('--direction') ? argv[argv.indexOf('--direction') + 1] : 'both';
const expectGap = argv.includes('--expect-gap');
assert(['both', 'ltr', 'webtoon'].includes(direction), 'direction must be both, ltr or webtoon');
const file = path => resolve(root, 'rust-reader/web-ui', path);
const url = path => pathToFileURL(file(path)).href;

// This regression models the current Rust response, not an invented richer API.
// Fail closed if its projection changes; the next owner must align the fixture
// with that new response before using it to judge a backend repair.
const anchorProjection = readFileSync(resolve(root, 'rust-reader/crates/yejian-server/src/page_anchors.rs'), 'utf8');
const progressSource = readFileSync(resolve(root, 'rust-reader/crates/yejian-server/src/online_shelf.rs'), 'utf8');
assert.match(anchorProjection, /SELECT s\.chapter_key,s\.current_page,s\.page_count,s\.completed,s\.explicitly_unread,s\.updated_at,a\.visual_anchor\s+FROM chapter_read_states/,
  'progress response changed: update the synthetic projection from real code before rerunning');
const chapterState = progressSource.match(/let ch_state = ChapterReadState \{([\s\S]*?)\};/)?.[1];
assert(chapterState && !chapterState.includes('fraction'), 'per-chapter schema changed: review API fixture');
assert.match(progressSource, /last_page_fraction: input\.page_fraction\.clamp\(0\.0, 1\.0\)/);

// Reuse the existing test's DOM fixture, not its test cases or assertions. Its VM
// reads the complete real reader.js and leaves openReader/switchChapter/jump intact.
const fixtureSource = readFileSync(file('tests/reader-progress.test.mjs'), 'utf8');
const stop = fixtureSource.indexOf("\ntest('");
assert(stop > 0, 'reader-progress fixture boundary unavailable');
const fixtureModule = fixtureSource.slice(0, stop)
  .replace(/from '(\.\.[^']+)'/g, (_, path) => `from '${pathToFileURL(resolve(file('tests'), path)).href}'`)
  .replace("new URL('../js/views/reader.js', import.meta.url)", `new URL(${JSON.stringify(url('js/views/reader.js'))})`)
  + '\nexport { fixture };';
const { fixture } = await import('data:text/javascript;base64,' + Buffer.from(fixtureModule).toString('base64'));
const anchorModule = await import(url('js/views/reader-visual-anchor.js'));
const navigationSource = readFileSync(file('js/views/reader-navigation.js'), 'utf8')
  .replace(/^import [^;]+;/gm, '').replace(/^export /gm, '');
const tick = () => new Promise(resolve => setImmediate(resolve));

const chapters = [
  { key: 'one', title: '第1话', chapter_number: 1 },
  { key: 'two-upper', title: '第2话上篇', chapter_number: 2 },
  { key: 'two-lower', title: '第2话下篇', chapter_number: 2 },
];
const pages = key => Array.from({ length: 5 }, (_, index) => ({ index, url: `synthetic/${key}/${index}` }));
const pixels = source => {
  const parts = source?.split('/') ?? [];
  const chapter = chapters.findIndex(ch => ch.key === parts.at(-2));
  assert(chapter >= 0, 'unexpected synthetic image: ' + source);
  const mask = chapter * 5 + Number(parts.at(-1)) + 1;
  return Array.from({ length: 256 }, (_, i) => (i & mask).toString(2).replaceAll('0', '').length % 2 ? 1 : -1);
};
const hex = source => {
  const values = pixels(source);
  return Array.from({ length: 64 }, (_, i) => values.slice(i * 4, i * 4 + 4)
    .reduce((n, bit) => n * 2 + Number(bit > 0), 0).toString(16)).join('');
};
const expectedAnchor = (key, page) => ['v1', page, 5, ...[-1, 0, 1].map(offset =>
  page + offset < 0 || page + offset >= 5 ? '-' : hex(pages(key)[page + offset].url))].join('.');

// A separate canvas per sample avoids sharing a mutable drawing context between
// concurrent samples. These deterministic 16x16 pixels are not browser rendering.
globalThis.document = { querySelector: () => null, createElement() {
  let image;
  return { getContext: () => ({ fillRect() {}, drawImage(value) { image = value; },
    getImageData() { const values = pixels(image.src); return {
      data: Uint8Array.from({ length: 1024 }, (_, i) => i % 4 === 3 ? 255 : 128 + values[i >> 2] * 90),
    }; },
  }) };
} };
globalThis.Image = class {
  naturalWidth = 400; naturalHeight = 800;
  set src(value) { this.url = value; queueMicrotask(() => this.onload?.()); }
  get src() { return this.url; }
  async decode() { pixels(this.src); }
  removeAttribute() { this.url = ''; }
};

// Mount the real navigation sheet on a small event/selector DOM surface. No
// chapter selection, page movement or resume algorithm is implemented here.
function navigation(f) {
  let modal;
  f.ui.openModal = opts => {
    const sections = ['chapters', 'pages'].map(name => ({ dataset: { navContent: name }, hidden: false,
      innerHTML: '', isConnected: true, querySelector: () => null }));
    const input = { value: '', select() {} }, form = {};
    const folio = Object.assign(new EventTarget(), {
      querySelector(selector) {
        if (selector === '.rd-nav-jump') return form;
        if (selector === '#rd-page-no') return input;
        return sections.find(n => selector === `[data-nav-content="${n.dataset.navContent}"]`);
      },
      querySelectorAll: selector => selector === '[data-nav-content]' ? sections : [],
    });
    const scroller = { scrollTop: 0 };
    const panel = { classList: { add() {} },
      querySelector: selector => selector === '.rd-nav' ? folio : scroller };
    const close = () => { modal.closed = true; sections.forEach(n => { n.isConnected = false; }); opts.onClose?.(); };
    modal = { opts, folio, input, form, sections, closed: false };
    opts.onMount(panel, close);
  };
  vm.runInContext(navigationSource, f.ui, { filename: file('js/views/reader-navigation.js') });
  function open(tab) { f.ui.openNavigation(f.session(), f.root, tab); assert(modal, 'real navigation did not open'); }
  return {
    async chapter(index) {
      open('chapters');
      assert.match(modal.sections[0].innerHTML, new RegExp(`data-rd-chapter="${index}"`));
      const e = new Event('click');
      Object.defineProperty(e, 'target', { value: { closest: () => ({ dataset: { rdChapter: String(index) } }) } });
      modal.folio.dispatchEvent(e);
      assert(modal.closed, 'chapter selection did not close sheet');
      // The sheet's real callback deliberately does not return the async switch.
      for (let i = 0; i < 12 && f.session()?.chapterKey !== chapters[index].key; i++) await tick();
      assert.equal(f.session()?.chapterKey, chapters[index].key, 'real chapter switch did not settle');
    },
    page(page) { open('pages'); modal.input.value = String(page + 1); modal.form.onsubmit({ preventDefault() {} });
      assert(modal.closed, 'page selection did not close sheet'); },
  };
}

const misses = [], results = [];
async function sequence(mode) {
  const f = fixture({ direction: mode, spread: 'single' });
  const state = { work_key: 'S::M', work: { work_key: 'S::M', source_id: 'S', manga_key: 'M' }, chapters: {} };
  const anchorReads = [];
  f.ui.loadProPrefs = () => ({ prefetchNext: false });
  f.api.getLibrary = async () => ({ books: [] });
  f.api.getSourcePages = async (source, manga, chapter) => {
    assert.deepEqual([source, manga], ['S', 'M']); return pages(chapter);
  };
  f.api.getOnlineWorkState = async () => structuredClone(state);
  // Model only the current server response shape, as read in online_shelf.rs
  // :625-644, :712-736 and page_anchors.rs:43-59. Do not add a per-chapter fraction.
  f.api.saveOnlineProgress = async payload => {
    f.writes.push(structuredClone(payload));
    state.chapters[payload.chapter_key] = { work_key: 'S::M', chapter_key: payload.chapter_key,
      current_page: payload.page, page_count: payload.page_count, completed: payload.completed,
      explicitly_unread: false, visual_anchor: payload.visual_anchor };
    Object.assign(state.work, { last_chapter_key: payload.chapter_key, last_page: payload.page,
      last_page_count: payload.page_count, last_page_fraction: payload.page_fraction });
    return { work: structuredClone(state.work) };
  };
  f.ui.locateAnchor = async (...args) => {
    anchorReads.push({ anchor: args[0], urls: [...args[1]], page: args[2] });
    return anchorModule.locateAnchor(...args);
  };
  const nav = navigation(f);
  const open = opts => f.open({ migrationId: null, migrationChapter: null, chapters,
    chapterKey: 'one', chapterIndex: 0, title: '同一合成作品', onlinePages: pages('one'), ...opts });
  const stage = f.root.querySelector('#reader-stage');
  function warm() {
    for (const image of f.session().preloadedImages.values()) image.load();
    if (mode === 'webtoon') for (const image of f.images.values()) if (!image.complete) image.load();
  }
  async function settle() { warm(); await tick(); f.run(750); await tick(); }
  function position(key, page, fraction) {
    const s = f.session();
    const expected = { key, page, fraction, anchor: expectedAnchor(key, page) };
    const actual = { key: s.chapterKey, page: s.currentPage, fraction: s.pageFraction, anchor: anchorModule.visualAnchor(s) };
    console.log(JSON.stringify({ mode, step: results.length + 1, expected, actual }));
    results.push({ mode, expected, actual });
    assert.equal(actual.key, key); assert.equal(actual.page, page); assert.equal(actual.anchor, expected.anchor);
    if (Math.abs(actual.fraction - fraction) > 0.0001) misses.push({ mode, key, page, expected: fraction, actual: actual.fraction });
  }
  async function read(page, fraction = 0) {
    nav.page(page);
    if (mode === 'webtoon') { f.run(16); stage.scrollTop = page * 800 + fraction * 800; stage.onscroll(); f.run(16); }
    f.images.get(page).load(); await settle();
  }
  try {
    await open(); f.images.get(0).load(); await settle(); position('one', 0, 0);
    // Hold one actual mounted Image.decode, then leave the chapter. The old
    // node must not overwrite third-chapter progress at the same page index.
    nav.page(2);
    const late = Promise.withResolvers();
    f.images.get(2).load(() => late.promise);
    const old = f.session();
    await read(4); position('one', 4, 0);
    await nav.chapter(1); await read(2, mode === 'webtoon' ? 0.375 : 0); position('two-upper', 2, mode === 'webtoon' ? 0.375 : 0);
    const upperAnchor = state.chapters['two-upper'].visual_anchor;
    await nav.chapter(2); await read(2, mode === 'webtoon' ? 0.625 : 0); position('two-lower', 2, mode === 'webtoon' ? 0.625 : 0);
    assert.notEqual(upperAnchor, state.chapters['two-lower'].visual_anchor, 'split chapters reused an anchor');
    const beforeLate = JSON.stringify(f.writes);
    late.resolve(); await tick(); f.run(750); await tick();
    assert(old.destroyed, 'old session remained active');
    assert.equal(JSON.stringify(f.writes), beforeLate, 'late old decode changed saved progress');
    console.log(JSON.stringify({ mode, action: 'late-old-decode', oldKey: old.chapterKey, activeKey: f.session().chapterKey,
      writesBefore: JSON.parse(beforeLate).length, writesAfter: f.writes.length }));
    await f.ui.closeReader();
    const latestKey = state.work.last_chapter_key;
    const anchor = await f.ui.chapterPosition(f.api, 'S', 'M', latestKey, new AbortController().signal);
    await open({ chapterKey: latestKey, chapterIndex: 2, onlinePages: pages(latestKey), startPage: anchor.page,
      expectedPageCount: anchor.count, pageFraction: anchor.fraction, visualAnchor: anchor.visualAnchor });
    f.images.get(2).load(); await settle(); position('two-lower', 2, mode === 'webtoon' ? 0.625 : 0);
    console.log(JSON.stringify({ mode, action: 'before-return-to-upper', workLastKey: state.work.last_chapter_key,
      upper: state.chapters['two-upper'], latest: state.work }));
    await nav.chapter(1); f.images.get(2).load(); await settle(); position('two-upper', 2, mode === 'webtoon' ? 0.375 : 0);
    assert.deepEqual(anchorReads.map(row => row.urls), [pages('two-lower').map(p => p.url), pages('two-upper').map(p => p.url)]);
    assert.deepEqual(anchorReads.map(row => row.anchor), [expectedAnchor('two-lower', 2), upperAnchor]);
    console.log(JSON.stringify({ mode, action: 'anchor-inputs', anchorReads }));
  } finally { await f.ui.closeReader(); }
}

try {
  for (const mode of direction === 'both' ? ['ltr', 'webtoon'] : [direction]) await sequence(mode);
  console.log(JSON.stringify({ summary: { checkpoints: results.length, misses, realModules: ['reader.js', 'reader-navigation.js',
    'reader-visual-anchor.js', 'reader-failover.js', 'reader-page-match.js'], sourceRoot: root, synthetic: true } }));
  if (expectGap) {
    assert.deepEqual(misses, direction === 'ltr' ? [] : [{ mode: 'webtoon', key: 'two-upper', page: 2, expected: 0.375, actual: 0 }]);
    console.log('OBSERVED: known cross-chapter fraction gap; this is not a product PASS.');
  } else assert.deepEqual(misses, [], 'return must restore the saved per-chapter fraction');
} finally { delete globalThis.document; delete globalThis.Image; }
