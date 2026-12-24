// node --test --test-concurrency=1 rust-reader/web-ui/tests/migration-batch-preview.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

// bridge.js only registers its native callback here. Use the real ES modules and API client.
globalThis.window = {};
const { sourceManager } = await import('../js/views/migration-sources.js');
const { store } = await import('../js/state.js');
delete globalThis.window;

const sourceId = '5148895169070562838';
const dex = `mihon:nas:${sourceId}`;
const other = 'opds:example';
const dexGuard = 'a'.repeat(64), otherGuard = 'b'.repeat(64), replacementGuard = 'c'.repeat(64);
const sourcesURL = '/api/sources?batch_preview=1';
const browse = id => `/api/sources/${encodeURIComponent(id)}/batch-preview`;
const tick = () => new Promise(resolve => setImmediate(resolve));
const uuid = i => `e6143ba3-16cb-4014-aa21-${String(i).padStart(12, '0')}`;
const path = i => `/manga/${uuid(i)}`;
const title = i => `作品 ${i}`;
const row = (i, change = {}) => ({ source_id: dex, title: title(i), key: String(i), url: path(i), ...change });
const page = (...entries) => ({ entries, has_next_page: false });
function work(i, change = {}) {
  return { id: `w${i}`, title: title(i), binding: null, updated_ms: i,
    origins: [{ format: 'Komikku', source_id: sourceId, source: '原站', key: path(i), url: path(i) }], ...change };
}

// Match migration.js: each replacement/close aborts the previous panel, whose DOM stays
// independently inspectable so a stale write cannot be hidden by replacing the screen.
function fixture(t, works = [work(1)]) {
  const inventory = {
    sources: [
      { id: dex, server_id: 'nas', name: 'MangaDex', ecosystem: 'suwayomi_mihon', lang: 'zh-Hans',
        base_url: 'https://mangadex.org', enabled: true },
      { id: other, name: '备选源', enabled: true }, { id: 'js:disabled', name: '停用源', enabled: false },
      { id: 'js:extension', name: '本地扩展', enabled: true },
    ], suwayomi_servers: [{ id: 'nas', base_url: 'http://example.invalid:4567' }],
    batch_preview_guards: { [dex]: dexGuard, [other]: otherGuard },
  };
  const calls = [], queries = [];
  const f = { works, inventory, calls, queries, rules: [], respond: () => page(), returned: false, pending: 0, peak: 0 };
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    calls.push(`${opts.method} ${url}`);
    if (url === '/api/migration/library') return Response.json({ works: f.works });
    if (url === sourcesURL) return f.readSources ? f.readSources(opts.signal) : Response.json(f.inventory);
    if (url === '/api/migration/source-preferences') return Response.json({ rules: f.rules });
    if (url.endsWith('/batch-preview')) {
      const payload = JSON.parse(opts.body);
      queries.push({ url, payload, signal: opts.signal, redirect: opts.redirect });
      f.peak = Math.max(f.peak, ++f.pending);
      try {
        const reply = await f.respond(payload, queries.length);
        return reply instanceof Response ? reply : Response.json(reply);
      } finally { f.pending--; }
    }
    throw new Error(`unexpected request: ${url}`);
  });
  function sheet(title, html, mount) {
    f.close?.();
    const c = new AbortController();
    const nodes = new Map();
    function parse(markup) {
      for (const [, id, tail] of markup.matchAll(/<[^>]*?\sid="([^"]+)"([^>]*)>/g)) {
        nodes.set(id, { value: '', dataset: {}, hidden: /\bhidden\b/.test(tail),
          get innerHTML() { return this.markup || ''; },
          set innerHTML(value) { this.markup = value; parse(value); } });
      }
    }
    parse(html);
    const panel = { title, html, messages: [], signal: c.signal, node: id => nodes.get(id) };
    f.panel = panel;
    f.close = () => c.abort();
    f.mounted = mount({ signal: c.signal, $: selector => selector === '.modal-body'
      ? { querySelectorAll: () => [...nodes.values()] } : nodes.get(selector.slice(1)),
      status: (text, error = false) => { panel.messages.push(text); panel.error = error; }, close: f.close });
  }
  f.node = id => f.panel.node(id);
  f.click = id => f.node(id).onclick();
  f.open = async (origin = works[0].origins[0]) => {
    sourceManager(sheet, () => { f.returned = true; f.close(); }, JSON.stringify([origin.format, origin.source_id]));
    await f.mounted;
    assert.equal(f.panel.title, '选择兼容源');
  };
  f.select = target => { const el = f.node('origin-select'); el.value = target; el.onchange(); };
  f.preview = async (target = dex) => {
    await f.open();
    f.select(target);
    f.click('origin-preview');
    await f.mounted;
    assert.equal(f.panel.title, '批量核对预览');
    assert.equal(queries.length, 0);
  };
  t.after(() => { f.close?.(); store.incognito = false; });
  return f;
}

test('从来源列表进入：已有偏好和自动匹配都不能代选；只查明确选择的单一源，预览不会保存组偏好', async t => {
  const f = fixture(t);
  f.rules = [{ format: 'Komikku', source_id: sourceId, target: dex }];
  await f.open();
  f.click('origin-return');
  await f.mounted;
  f.node('origin-groups').onclick({ target: { closest: () => ({ dataset: { origin: '0' } }) } });
  await f.mounted;
  assert.equal(f.node('origin-preview').disabled, true);
  f.click('origin-preview');
  assert.equal(f.panel.title, '选择兼容源');
  f.select('js:disabled');
  assert.equal(f.node('origin-preview').disabled, true);
  f.select('js:extension');
  assert.equal(f.node('origin-preview').disabled, true);
  f.select(dex);
  f.select(other);
  f.click('origin-preview');
  assert.equal(f.queries.length, 0);
  assert.match(f.panel.html, /备选源/);
  f.respond = () => page(row(1, { source_id: other }));
  await f.click('batch-start');
  assert.deepEqual(f.queries.map(q => [q.url, q.payload, q.redirect]), [[browse(other), { query: title(1), guard: otherGuard }, 'error']]);
  assert.equal(f.node('batch-item-0').dataset.result, 'manual');
  assert.deepEqual(f.calls.filter(c => !c.startsWith('GET ')), [`POST ${browse(other)}`]);
  assert.ok(f.calls.every(c => [`GET ${sourcesURL}`, 'GET /api/migration/library', 'GET /api/migration/source-preferences',
    `POST ${browse(other)}`].includes(c)));
  f.click('batch-shelf');
  assert.equal(f.returned, true);
});

test('整库 1200 部，优先最近进度；跳过已绑、本地、非本组，精确上限 50，双击不重复，串行查询', async t => {
  const works = Array.from({ length: 1200 }, (_, i) => work(i + 1));
  works[0].progress = { updated_ms: 480 };
  works[3].progress = { updated_ms: 900 };
  works[1199].binding = { source_id: dex, manga_key: '5000' };
  works[1198].origins[0].source_id = '0';
  works[1197].origins[0].source_id = '5148895169070562839';
  const f = fixture(t, works);
  await f.preview();
  assert.match(f.panel.html, /1197 部，本次只查前 50 部/);
  assert.ok(f.node('batch-item-49'));
  assert.equal(f.node('batch-item-50'), undefined);
  f.respond = async () => { await tick(); return page(); };
  await Promise.all([f.click('batch-start'), f.click('batch-start')]);
  const ids = [4, 1, ...Array.from({ length: 48 }, (_, i) => 1197 - i)];
  assert.deepEqual(f.queries.map(q => q.payload), ids.map(i => ({ query: `id:${uuid(i)}`, guard: dexGuard })));
  assert.ok(f.queries.every(q => q.url === browse(dex)));
  assert.equal(f.peak, 1);
  assert.equal(f.node('batch-missing').textContent, 50);
  assert.equal(f.calls.filter(c => c.startsWith('POST ')).length, 50);
  assert.match(f.panel.messages.at(-1), /已完成 50\/50 部.*0 部未完成.*当前显示 50 部.*未保存结果/);
  assert.equal(f.panel.error, false);
});

test('50 部中 1 部失败，筛选再切回全部时保留整批完成数、失败提醒和未保存提示，不重查', async t => {
  const f = fixture(t, Array.from({ length: 50 }, (_, i) => work(i + 1)));
  f.respond = (_, n) => {
    if (n === 50) return Response.json({}, { status: 502 });
    if (n === 49) return page();
    return page(row(51 - n, n <= 41 ? {} : { url: null }));
  };
  await f.preview();
  await f.click('batch-start');
  const requests = [...f.calls];
  const filter = f.node('batch-filter');
  for (const [key, shown] of [['', 50], ['manual', 7], ['failed', 1], ['missing', 1], ['ready', 41], ['', 50]]) {
    if (filter.value !== key) { filter.value = key; filter.onchange(); }
    const message = f.panel.messages.at(-1);
    assert.match(message, /核对结束.*已完成 49\/50 部.*1 部未完成/);
    assert.ok(message.includes(`当前显示 ${shown} 部`), message);
    assert.match(message, /未保存结果/);
    assert.equal(f.panel.error, true);
    assert.equal(f.works.filter((_, i) => !f.node(`batch-item-${i}`).hidden).length, shown);
  }
  assert.deepEqual(f.calls, requests);
});

test('只显示严格确证；分页、异源、缺原址和仅同名降为手选，空页和请求失败不混淆，结果可筛选', async t => {
  const f = fixture(t, [7,6,5,4,3,2,1].map(i => work(i)));
  f.works[4].origins[0].url = '';
  f.works[5].title = '<img src="x">';
  const replies = [page(row(7)), { ...page(row(6)), has_next_page: true }, page(row(5, { source_id: other })),
    page(row(4, { url: null })), page(row(3, { title: '<b>异名</b>' })), page(), Response.json({ error: 'secret' }, { status: 502 })];
  f.respond = (_, n) => replies[n - 1];
  await f.preview();
  assert.doesNotMatch(f.node('batch-list').innerHTML, /<img/);
  await f.click('batch-start');
  assert.deepEqual(['ready','manual','missing'].map(k => f.node(`batch-${k}`).textContent), [1, 4, 1]);
  assert.deepEqual(replies.map((_, i) => f.node(`batch-item-${i}`).dataset.result),
    ['ready','manual','manual','manual','manual','missing','failed']);
  assert.match(f.node('batch-result-4').innerHTML, /&lt;b&gt;异名/);
  assert.doesNotMatch(f.node('batch-result-6').innerHTML, /secret/);
  assert.match(f.panel.messages.at(-1), /1 部未完成/);
  const filter = f.node('batch-filter');
  filter.value = 'manual'; filter.onchange();
  assert.deepEqual(replies.map((_, i) => f.node(`batch-item-${i}`).hidden), [true,false,false,false,false,true,true]);
});

test('点击开始前来源停用、换址、连接凭据改变、绑定或书单改变，都不发送书名', async t => {
  for (const change of [f => { f.inventory.sources[0].enabled = false; }, f => { f.inventory.sources[0].installed = false; },
    f => { f.inventory.suwayomi_servers[0].base_url = 'https://other.invalid'; },
    f => { f.inventory.batch_preview_guards[dex] = replacementGuard; },
    f => { f.works[0].binding = { source_id: dex, manga_key: '1' }; }, f => { f.works[0].title = '新书名'; }]) {
    await t.test(change.toString(), async t => {
      const f = fixture(t);
      await f.preview();
      change(f);
      await f.click('batch-start');
      assert.equal(f.queries.length, 0);
      assert.match(f.panel.messages.at(-1), /重新选择/);
    });
  }
});

test('清单快照仍旧、服务端拒绝下一部时，停止而不回落逐本接口，并隐藏旧结果', async t => {
  const f = fixture(t, [work(1), work(2), work(3)]);
  await f.preview();
  let changed = false;
  f.readSources = () => {
    const snapshot = Response.json(f.inventory);
    if (f.queries.length === 1) {
      f.inventory.sources[0].enabled = false;
      delete f.inventory.batch_preview_guards[dex];
      changed = true;
    }
    return snapshot;
  };
  f.respond = (_, n) => n === 1 ? page(row(3)) : Response.json({ code: 'batch_source_changed' }, { status: 409 });
  await f.click('batch-start');
  assert.equal(changed, true);
  assert.deepEqual(f.queries.map(q => q.payload), [3, 2].map(i => ({ query: `id:${uuid(i)}`, guard: dexGuard })));
  assert.deepEqual(f.calls.filter(c => c.startsWith('POST ')), [1, 2].map(() => `POST ${browse(dex)}`));
  assert.equal(f.node('batch-list').hidden, true);
  assert.equal(f.node('batch-counts').hidden, true);
  assert.match(f.panel.messages.at(-1), /已停止核对.*重新选择/);
});

test('旧后端或不能固定连接的来源不显示批量入口，原逐本和组偏好入口仍可用', async t => {
  const f = fixture(t);
  delete f.inventory.batch_preview_guards;
  await f.open();
  f.select(dex);
  assert.equal(f.node('origin-preview'), undefined);
  assert.equal(typeof f.node('origin-save').onclick, 'function');
  assert.equal(typeof f.node('origin-find-one').onclick, 'function');
  assert.match(f.panel.html, /仍可逐本/);
  assert.equal(f.calls.some(c => c.startsWith('POST ')), false);
});

test('关闭或返回立即取消：忽略不理会取消信号的迟到响应和错误，不发下一部', async t => {
  for (const back of [false, true]) await t.test(back ? '返回选择源' : '关闭弹层', async t => {
    const f = fixture(t, [work(1), work(2)]);
    const late = Promise.withResolvers();
    f.respond = () => late.promise;
    await f.preview();
    const old = f.panel;
    const pending = f.click('batch-start');
    await tick();
    assert.equal(f.queries.length, 1);
    const messages = [...old.messages];
    if (back) f.click('batch-back'); else f.close();
    assert.ok(f.queries[0].signal.aborted);
    if (back) late.reject(new Error('late')); else late.resolve(page(row(2)));
    await pending;
    assert.equal(f.queries.length, 1);
    assert.deepEqual(old.messages, messages);
    assert.equal(old.node('batch-result-0').innerHTML, '');
    if (back) { await f.mounted; assert.equal(f.panel.title, '选择兼容源'); }
  });
});

test('读取核对清单时关闭，迟到的本机响应不触发作品请求', async t => {
  const f = fixture(t);
  await f.preview();
  const late = Promise.withResolvers();
  const entered = Promise.withResolvers();
  f.readSources = signal => { entered.resolve(signal); return late.promise; };
  const pending = f.click('batch-start');
  const signal = await Promise.race([entered.promise, pending]);
  assert.equal(signal?.aborted, false);
  const messages = [...f.panel.messages];
  f.close();
  assert.equal(signal.aborted, true);
  late.resolve(Response.json(f.inventory));
  await pending;
  assert.equal(f.queries.length, 0);
  assert.deepEqual(f.panel.messages, messages);
});

test('第一部查询期间停用或替换同编号服务器：丢弃在途结果，不向变更后的目标派发第二部', async t => {
  for (const mode of ['停用', '换址', '失败后换址']) await t.test(mode, async t => {
    const f = fixture(t, [work(1), work(2)]);
    await f.preview();
    f.respond = () => {
      if (mode === '停用') f.inventory.sources[0].enabled = false;
      else f.inventory.suwayomi_servers[0].base_url = 'https://other.invalid';
      return mode === '失败后换址' ? Response.json({}, { status: 502 }) : page(row(2));
    };
    await f.click('batch-start');
    assert.equal(f.queries.length, 1);
    assert.notEqual(f.node('batch-item-0').dataset.result, 'ready');
    assert.match(f.panel.messages.at(-1), /来源.*重新选择/);
  });
});

test('上游限流即停止，区分未查询与查不到；既有来源设置和逐本入口保留', async t => {
  const f = fixture(t, [work(1), work(2)]);
  f.respond = () => Response.json({ code: 'browse_failed', error: 'HTTP 429: rate limited' }, { status: 502 });
  await f.preview();
  await f.click('batch-start');
  assert.equal(f.queries.length, 1);
  assert.match(f.panel.messages.at(-1), /限流.*2 部未完成/);
  assert.match(f.node('batch-result-1').innerHTML, /未查询/);
  const filter = f.node('batch-filter');
  filter.value = 'ready'; filter.onchange();
  assert.match(f.panel.messages.at(-1), /限流.*已完成 0\/2 部.*2 部未完成.*当前显示 0 部.*未保存结果/);
  assert.equal(f.panel.error, true);
  filter.value = 'failed'; filter.onchange();
  assert.match(f.panel.messages.at(-1), /限流.*2 部未完成.*当前显示 2 部.*未保存结果/);
  assert.equal(f.queries.length, 1);
  f.click('batch-back');
  await f.mounted;
  assert.ok(f.node('origin-save').onclick);
  assert.ok(f.node('origin-find-one').onclick);
  assert.equal(f.node('origin-preview').disabled, true);
});
