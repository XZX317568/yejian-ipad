// Run real product navigation/reader/anchor modules; only DOM, pixels and API are synthetic.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SqlStore, sources } from './sql-store.mjs';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { options, identity, statePath, assertOwnedBackend } from './sequence-options.mjs';

const { root, direction, noAnchors, backend } = options(process.argv.slice(2));
if (backend) assertOwnedBackend(backend, root, process.env);
const backendToken = process.env.YEJIAN_TEST_TOKEN;
async function request(path, method = 'GET', body) {
  assert(path.startsWith('/api/online/works/'), 'only synthetic online state endpoints are permitted');
  console.log(JSON.stringify({ action: 'http', method, path,
    ...(body ? { source: body.source_id, manga: body.manga_key } : {}) }));
  const response = await fetch(backend + path, {method, headers:{'Content-Type':'application/json',
    ...(backendToken ? {'Authorization':'Bearer '+backendToken} : {})}, body:body ? JSON.stringify(body) : undefined,
    redirect: 'error', signal: AbortSignal.timeout(10000) });
  assert(response.ok, 'synthetic backend request failed: '+response.status);
  return response.json();
}
const file = path => resolve(root, 'rust-reader/web-ui', path);
const url = path => pathToFileURL(file(path)).href;

// Align with the candidate's real schema, write call and GET projection.
// SQL runs in Node here; --backend runs the real newly compiled Rust contract.
sources(root);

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
      await f.waitRequests?.(); // In --backend mode, await real HTTP without a timing guess.
      // The sheet's real callback deliberately does not return the async switch.
      for (let i = 0; i < 12 && f.session()?.chapterKey !== chapters[index].key; i++) await tick();
      assert.equal(f.session()?.chapterKey, chapters[index].key, 'real chapter switch did not settle');
    },
    page(page) { open('pages'); modal.input.value = String(page + 1); modal.form.onsubmit({ preventDefault() {} });
      assert(modal.closed, 'page selection did not close sheet'); },
  };
}

const misses = [], results = [], finished = [];
async function sequence(mode) {
  const id = identity(mode);
  const f = fixture({ direction: mode, spread: 'single' });
  const storage = backend ? null : new SqlStore(root);
  const refresh = async () => state = backend ? await request(statePath(id)) : storage.state(id.source, id.manga);
  let state;
  await refresh();
  assert.equal(state.work, null, 'synthetic mode must start with no existing work; never clear a library');
  assert.deepEqual(Object.keys(state.chapters), [], 'synthetic mode inherited chapter state');
  console.log(JSON.stringify({ mode, action: 'identity', ...id, empty: true }));
  if (backend) for (const previous of finished) {
    assert.deepEqual(await request(statePath(previous.id)), previous.state, 'prior mode changed before next mode');
  }
  const anchorReads = [];
  f.ui.loadProPrefs = () => ({ prefetchNext: false });
  f.api.getLibrary = async () => ({ books: [] });
  f.api.getSourcePages = async (source, manga, chapter) => {
    assert.deepEqual([source, manga], [id.source, id.manga]); return pages(chapter);
  };
  const pending = new Set(), errors = [];
  const track = promise => {
    pending.add(promise);
    promise.then(() => pending.delete(promise), error => { pending.delete(promise); errors.push(error); });
    return promise;
  };
  f.waitRequests = async () => { await Promise.all([...pending]); if (errors.length) throw errors[0]; };
  f.api.getOnlineWorkState = (source, manga) => {
    assert.deepEqual([source, manga], [id.source, id.manga]);
    return track(refresh().then(value => structuredClone(value)));
  };
  f.api.saveOnlineProgress = payload => track((async () => {
    assert.deepEqual([payload.source_id, payload.manga_key], [id.source, id.manga]);
    f.writes.push(structuredClone(payload));
    const input = {...payload, ...(noAnchors ? {visual_anchor:undefined} : {})};
    if (backend) await request('/api/online/works/progress', 'PUT', input);
    else storage.save(input);
    await refresh();
    return {work:structuredClone(state.work)};
  })());
  f.ui.locateAnchor = async (...args) => {
    anchorReads.push({ anchor: args[0], urls: [...args[1]], page: args[2] });
    return anchorModule.locateAnchor(...args);
  };
  const nav = navigation(f);
  const open = opts => f.open({ sourceId: id.source, mangaKey: id.manga,
    migrationId: null, migrationChapter: null, chapters,
    chapterKey: 'one', chapterIndex: 0, title: '同一合成作品', onlinePages: pages('one'), ...opts });
  const stage = f.root.querySelector('#reader-stage');
  function warm() {
    for (const image of f.session().preloadedImages.values()) image.load();
    if (mode === 'webtoon') for (const image of f.images.values()) if (!image.complete) image.load();
  }
  async function settle() { warm(); await tick(); f.run(750); await tick(); await f.waitRequests(); await tick(); }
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
    if (!noAnchors) assert.notEqual(upperAnchor, state.chapters['two-lower'].visual_anchor, 'split chapters reused an anchor');
    const beforeLate = JSON.stringify(f.writes);
    late.resolve(); await tick(); f.run(750); await tick();
    assert(old.destroyed, 'old session remained active');
    assert.equal(JSON.stringify(f.writes), beforeLate, 'late old decode changed saved progress');
    console.log(JSON.stringify({ mode, action: 'late-old-decode', oldKey: old.chapterKey, activeKey: f.session().chapterKey,
      writesBefore: JSON.parse(beforeLate).length, writesAfter: f.writes.length }));
    await f.ui.closeReader();
    const latestKey = state.work.last_chapter_key;
    const anchor = await f.ui.chapterPosition(f.api, id.source, id.manga, latestKey, new AbortController().signal);
    await open({ chapterKey: latestKey, chapterIndex: 2, onlinePages: pages(latestKey), startPage: anchor.page,
      expectedPageCount: anchor.count, pageFraction: anchor.fraction, visualAnchor: anchor.visualAnchor });
    f.images.get(2).load(); await settle(); position('two-lower', 2, mode === 'webtoon' ? 0.625 : 0);
    console.log(JSON.stringify({ mode, action: 'before-return-to-upper', workLastKey: state.work.last_chapter_key,
      upper: state.chapters['two-upper'], latest: state.work }));
    await nav.chapter(1); f.images.get(2).load(); await settle(); position('two-upper', 2, mode === 'webtoon' ? 0.375 : 0);
    assert.deepEqual(anchorReads.map(row => row.urls), noAnchors ? [] : [pages('two-lower').map(p => p.url), pages('two-upper').map(p => p.url)]);
    assert.deepEqual(anchorReads.map(row => row.anchor), noAnchors ? [] : [expectedAnchor('two-lower', 2), upperAnchor]);
    assert.deepEqual(anchorReads.map(row => row.page), noAnchors ? [] : [2, 2]);
    console.log(JSON.stringify({ mode, action: 'anchor-inputs', anchorReads }));
    await f.ui.closeReader();
    if (backend) await request('/api/online/works/chapters','PATCH', {
      source_id:id.source,manga_key:id.manga,chapters:[{chapter_key:'two-upper'}],explicitly_unread:true,completed:false});
    else {
      storage.db.prepare('UPDATE chapter_read_states SET current_page=0,completed=0,explicitly_unread=1,updated_at=? WHERE work_key=? AND chapter_key=?').run(Date.now(),id.workKey,'two-upper');
      storage.db.prepare('UPDATE online_works SET last_page=0,last_page_fraction=0 WHERE work_key=? AND last_chapter_key=?').run(id.workKey,'two-upper');
    }
    const unread = await f.ui.chapterPosition(f.api,id.source,id.manga,'two-upper',new AbortController().signal);
    assert.deepEqual(unread,{page:0,count:0,fraction:0});
    await open({chapterKey:'two-upper',chapterIndex:1,onlinePages:pages('two-upper'),startPage:unread.page,
      pageFraction:unread.fraction});
    f.images.get(0).load(); await settle(); position('two-upper',0,0);
    console.log(JSON.stringify({mode,action:'manual-unread',position:unread}));
    await f.ui.closeReader(); await f.waitRequests(); await refresh();
    assert.equal(state.work.work_key, id.workKey);
    assert.deepEqual([state.work.source_id, state.work.manga_key], [id.source, id.manga]);
    if (backend) for (const previous of finished) {
      assert.deepEqual(await request(statePath(previous.id)), previous.state, 'next mode polluted prior mode online state');
      console.log(JSON.stringify({ mode, action: 'mode-isolation', priorWork: previous.id.workKey, unchanged: true }));
    }
    finished.push({ id, state: structuredClone(state) });
    console.log(JSON.stringify({ mode, action: 'online-state', ...id, state }));
  } finally { await f.ui.closeReader(); await f.waitRequests(); storage?.close(); }
}

try {
  for (const mode of direction === 'both' ? ['ltr', 'webtoon'] : [direction]) await sequence(mode);
  console.log(JSON.stringify({ summary: { checkpoints: results.length, misses, realModules: ['reader.js', 'reader-navigation.js',
    'reader-visual-anchor.js', 'reader-failover.js', 'reader-page-match.js', 'reader-webtoon-restore.js'],
    identities: finished.map(row => row.id), sourceRoot: root, synthetic: true,
    backend: backend ? "real-Rust-owned-loopback" : "Node-SQL-model", noAnchors } }));
  assert.deepEqual(misses, [], 'return must restore the saved per-chapter fraction');
} finally { delete globalThis.document; delete globalThis.Image; }
