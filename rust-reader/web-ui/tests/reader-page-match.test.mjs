import test from 'node:test';
import assert from 'node:assert/strict';
import { visualAnchor, locateAnchor } from '../js/views/reader-visual-anchor.js';
import { alignPages, thumbnail, decodePage, pageUrl } from '../js/views/reader-page-match.js';
import { confirmReplacement, previewPage } from '../js/views/reader-source-preview.js';

const pattern = bit => Float32Array.from({ length: 256 }, (_, i) => i & bit ? 1 : -1);
const [a, b, c, d] = [1, 2, 4, 8].map(pattern);
const samples = rows => new Map(rows.map((row, i) => [i, row]));

test('插页与删页偏移必须有画面证据，比例只确定搜索中心', () => {
  assert.deepEqual(alignPages([a,b,c], samples([d,d,a,b,c]), 1), { page: 3, confident: true });
  assert.deepEqual(alignPages([a,b,c], samples([a,b,c,d]), 3), { page: 1, confident: true });
  assert.deepEqual(alignPages([a,null,c], samples([d,a,b,c]), 1), { page: 2, confident: false });
  assert.equal(alignPages([a,b,c], samples([a,b,c,b]), 1).confident, false);
  assert.equal(alignPages([a,b,c], samples([d,b,d]), 1).confident, false);
  assert.equal(alignPages([a,b,c], samples([a,null,c]), 1).confident, false);
  assert.deepEqual(alignPages([], samples([a,b,c]), 2), { page: 2, confident: false });
});

function browser(t) {
  class Image {
    naturalWidth = 120;
    naturalHeight = 200;
    style = {};
    set src(value) {
      this.url = value;
      queueMicrotask(() => this.onload?.());
    }
    removeAttribute() {}
    async decode() {
      if (this.url === 'bad') throw Error('invalid');
      if (this.url === 'slow') await new Promise(() => {});
    }
  }
  const ctx = {
    fillRect() {}, drawImage(image) { this.image = image; },
    getImageData() {
      if (this.image.url === 'tainted') throw Error('cross origin');
      const row = {a,b,c,d}[this.image.url.split('/').at(-1)];
      return { data: Uint8Array.from({ length: 1024 }, (_, i) => row ? 128 + row[i >> 2] * 90 : 255) };
    },
  };
  globalThis.Image = Image;
  globalThis.document = { querySelector: () => null, createElement: () => ({ getContext: () => ctx }) };
  t.after(() => { delete globalThis.Image; delete globalThis.document; });
}

function modal() {
  const elements = new Map();
  const get = key => {
    if (!elements.has(key)) elements.set(key, { appendChild(img) { this.image = img; } });
    return elements.get(key);
  };
  const panel = { querySelector: get, setAttribute() {} };
  let close;
  return {
    openModal(opts) { close = opts.onClose; opts.onMount(panel, close); return panel; },
    close: () => close(), get,
  };
}
const flush = () => new Promise(resolve => setImmediate(resolve));
const api = { proxyImageUrl: (_, url) => url };
const pages = (...urls) => urls.map(url => ({url}));

test('真实匹配路径：缩略图偏移命中后解码；空白、污染画布及缺少原图必须预览', async t => {
  browser(t);
  assert.equal(thumbnail({url:'white'}), null);
  assert.equal(pageUrl(api, 'src', {base64_data:'abc'}), 'data:image/jpeg;base64,abc');
  const next = { onlinePages: pages('d','d','a','b','c'), startPage: 1, sourceName: 'B' };
  const signal = new AbortController().signal;
  const run = (originals, open) => confirmReplacement(api, next, originals, 1, signal, () => true, open);
  assert.equal(await run(pages('a','b','c'), () => assert.fail('unexpected preview')), 3);
  for (const originals of [pages('a','white','c'), pages('a','tainted','c'), []]) {
    const ui = modal();
    const promise = run(originals, ui.openModal);
    await flush();
    assert.equal(ui.get('[data-use]').disabled, false);
    ui.close();
    assert.equal(await promise, null);
  }
});

test('预览坏页不能确认，翻页作废旧解码，读者可指定其他页或中止', async t => {
  browser(t);
  const controller = new AbortController();
  const ui = modal();
  const opts = { openModal: ui.openModal, urls: ['bad','slow','c'], page: 0, signal: controller.signal };
  const promise = previewPage(opts);
  await flush();
  assert.equal(ui.get('[data-use]').disabled, true);
  ui.get('[data-next]').onclick();
  await flush();
  assert.equal(ui.get('[data-use]').disabled, true);
  await ui.get('[data-next]').onclick();
  assert.equal(ui.get('[data-target]').image.url, 'c');
  ui.get('[data-use]').onclick();
  assert.equal(await promise, 2);
  const pending = previewPage(opts);
  controller.abort();
  assert.equal(await pending, null);
  await assert.rejects(decodePage('bad', new AbortController().signal));
});

test('二值锚点不保存地址或像素；同页数重排有邻页支持才自动移动', async t => {
  browser(t);
  const scene = (...names) => names.map(name => '/api/reader/page/book/' + name);
  const urls = scene('a','b','c','d','d');
  const anchor = visualAnchor({
    currentPage: 1, pages: pages(...urls),
    onlineImages: new Map([[1, { ready: true, img: { url: urls[1], naturalWidth: 10, naturalHeight: 10 } }]]),
    preloadedImages: new Map(urls.map(url => [url, { url, naturalWidth: 10, naturalHeight: 10 }])),
  });
  assert.match(anchor, /^v1\.1\.5(?:\.[0-9a-f]{64}){3}$/);
  assert.ok(Buffer.byteLength(anchor) <= 4096);
  const signal = new AbortController().signal;
  const locate = (...names) => locateAnchor(anchor, scene(...names), 1, signal);
  assert.deepEqual(await locate('d','d','a','b','c'), { page: 3, confident: true });
  assert.deepEqual(await locate('a','b','c','d','d'), { page: 1, confident: true });
  for (const other of ['white','bad','tainted','d']) {
    assert.equal((await locate('a',other,'c','d','d')).confident, false);
  }
  assert.equal((await locate('a','b','c','b','d')).confident, false);
  assert.equal((await locate('d','b','d','a','c')).confident, false);
  assert.equal((await locateAnchor(anchor, urls, 2, signal)).confident, false);
  assert.equal((await locateAnchor('x'.repeat(4097), urls, 1, signal)).confident, false);
});
