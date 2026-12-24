import test from 'node:test';
import assert from 'node:assert/strict';
import { api as client } from '../js/api.js';
import { installationOptions, installOptions } from '../js/views/migration-install.js';

const aixRepo = 'https://aidoku.test/index.json';
const jsRepo = 'https://js.test/entries.json';
const aix = { id: 'en.star', name: 'Star', languages: ['en', 'zh'], base_url: 'https://star.test', download_url: 'https://cdn.test/star.aix' };
const js = { id: 'MOON', name: '月亮', lang: 'zh', download_url: 'https://js.test/moon.js' };
const ext = { name: 'Tachiyomi: Sun', pkg_name: 'org.test.sun', lang: 'en', is_installed: false, is_obsolete: false };
const server = { id: 'home', name: '家中服务器', base_url: 'https://relay.test' };
const inventory = () => ({ sources: [], supports_create_only: true, aidoku_repos: [aixRepo], js_repos: [jsRepo], suwayomi_servers: [server] });
const origin = (source, extra = {}) => ({ format: 'Komikku', source, source_id: '12345', key: '/private', url: '', ...extra });
const origins = [origin('Star'), origin('月亮'), origin('Sun (EN)')];
const catalog = inv => ({
  getSources: async () => inv,
  addAidokuRepo: async () => ({ ok: true, repo_url: aixRepo, index: { name: '星空', sources: [aix] } }),
  addJsRepo: async () => ({ ok: true, repo_url: jsRepo, entries: [js] }),
  getSuwayomiExtensions: async id => ({ server_id: id, extensions: [ext] }),
});

test('真实客户端仅向本机提交已配置目录，不发送书名、历史、源 ID 或作品 URL', async t => {
  const inv = inventory();
  inv.aidoku_repos.push(aixRepo, 'file:///ignored');
  const calls = [];
  const { signal } = new AbortController();
  const replies = [await catalog(inv).addAidokuRepo(), await catalog(inv).addJsRepo(), await catalog(inv).getSuwayomiExtensions('home')];
  t.mock.method(globalThis, 'fetch', async (path, opts) => {
    calls.push([opts.method, path, opts.body && JSON.parse(opts.body), opts.signal, opts.redirect]);
    return Response.json(replies.shift());
  });
  const bySite = origin('旧站', { url: 'https://www.star.test/private?read=5', title: '私密', script: 'bad', history: [5] });
  const byId = origin('', { source_id: 'js:moon' });
  const options = await installationOptions([bySite, ...origins, byId], inv, client, signal);
  assert.deepEqual(calls, [
    ['POST', '/api/sources/aidoku/repos', { url: aixRepo }, signal, 'error'],
    ['POST', '/api/sources/js/repos', { url: jsRepo }, signal, 'error'],
    ['GET', '/api/sources/suwayomi/servers/home/extensions', undefined, signal, 'error'],
  ]);
  assert.deepEqual(options.map(o => o.name), ['Star', '月亮', ext.name]);
  assert.deepEqual(options.map(o => o.origins), [[bySite, origins[0]], [origins[1], byId], [origins[2]]]);
  assert.equal(options[0].origins[0], bySite);
  assert.match(options[0].detail, /Aidoku.*en, zh.*星空.*aidoku\.test.*cdn\.test/);
  assert.match(options[1].detail, /JS.*zh.*js\.test/);
  assert.match(options[2].detail, /Suwayomi.*en.*家中服务器/);
  assert.equal(new Set(options.map(o => o.id)).size, 3);
  assert.deepEqual(options.map(o => o.id), (await installationOptions(origins, inv, catalog(inv))).map(o => o.id));
});

test('空来源不查询，拒绝子串、伪域名、作品 key、下载站和无关数字 ID', async () => {
  const inv = inventory();
  const api = catalog(inv);
  api.addJsRepo = async () => ({ entries: [js, { ...js, id: '12345', name: '无关' }] });
  assert.deepEqual(await installationOptions([], inv, {}), []);
  const input = [origin('Starry', { url: 'https://star.test.example/book' }), origin('Su', { key: 'org.test.sun' }),
    origin('unknown', { url: 'https://cdn.test/star.aix' }), origin('local', { key: 'xkcd' }),
    origin('Venera/12345', { url: 'https://xkcd.com@other.test/' })];
  assert.deepEqual(await installationOptions(input, inv, api), []);
});

test('已装、停用、过期或缺少可靠安装参数的条目均不出现', async () => {
  const inv = inventory();
  inv.sources.push({ id: 'aidoku:en.star' }, { id: 'js:moon', enabled: false }, { id: 'js:live.xkcd', enabled: false });
  const api = catalog(inv);
  const unsafe = ['file:///foo.js', 'data:,x', 'javascript:foo', 'https://u:p@js.test/script', '//bad.test', '/local.js'];
  api.addJsRepo = async () => ({ entries: [js, { id: 'other', name: js.name, script: 'bad', url: js.download_url },
    ...unsafe.map((download_url, i) => ({ ...js, id: `bad${i}`, download_url }))] });
  api.getSuwayomiExtensions = async () => ({ extensions: [
    { ...ext, is_installed: true, has_update: true }, { ...ext, is_obsolete: true },
    { ...ext, pkg_name: '' }, { ...ext, is_installed: undefined },
  ] });
  assert.deepEqual(await installationOptions([...origins, origin('xkcd')], inv, api), []);
  inv.sources[1].installed = false;
  assert.deepEqual((await installationOptions(origins, inv, api)).map(o => o.name), ['月亮']);
});

test('随包源按站点和名称匹配，仅获取选中的固定脚本，忽略备份与伪造选项', async t => {
  const inv = { sources: [], supports_create_only: true };
  const calls = [];
  const api = { getSources: async () => inv, importJsSource: async body => {
    calls.push(body);
    return { ok: true, source: { id: 'js:live.peppercarrot' } };
  } };
  const { signal } = new AbortController();
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    calls.push([url.href, opts.signal, opts.redirect]);
    return new Response('trusted', { headers: { 'content-type': 'text/javascript; charset=utf-8' } });
  });
  const input = [origin('ＸＫＣＤ'), origin('', { key: 'https://peppercarrot.com/book', script: 'bad', filename: 'other.js' })];
  const options = await installationOptions(input, inv, api, signal);
  assert.deepEqual(options.map(o => o.name), ['xkcd', 'Pepper&Carrot']);
  assert.deepEqual(calls, []);
  const selected = options[1];
  assert.deepEqual(await installOptions([{ ...selected, url: 'https://bad.test' }, input[1]], api), []);
  assert.deepEqual(await installOptions([selected], api, signal), [{ item: selected, ok: true, error: '' }]);
  assert.deepEqual(calls, [[new URL('../sources/peppercarrot.js', import.meta.url).href, signal, 'error'],
    { script: 'trusted', filename: 'peppercarrot.js', expected_source_id: 'js:live.peppercarrot', create_only: true }]);
});

test('用户子集按勾选顺序串行安装，跨查询去重，失败后继续，参数来自原目录快照', async () => {
  const inv = inventory();
  const api = catalog(inv);
  const { signal } = new AbortController();
  const calls = [];
  const entry = { ...js };
  api.addJsRepo = async () => ({ entries: [entry, entry] });
  api.importJsSource = async (body, opts) => {
    calls.push(['js', body, opts.signal]);
    await Promise.resolve();
    calls.push('完成');
    return { ok: true, source: { id: 'js:moon' } };
  };
  api.installAidokuSource = async (body, opts) => { calls.push(['aix', body, opts.signal]); throw new Error('安装失败示例'); };
  api.installSuwayomiExtension = async (id, body, opts) => {
    calls.push([id, body, opts.signal]);
    return { ok: true, server_id: id, sources: [] };
  };
  const options = await installationOptions([...origins, origin('xkcd')], inv, api);
  const a = options.find(o => o.id === 'aidoku:en.star');
  const j = options.find(o => o.id === 'js:moon');
  const s = options.find(o => o.name === ext.name);
  const [duplicate] = await installationOptions([origins[1]], inv, api);
  entry.download_url = 'https://other.test/changed.js';
  const result = await installOptions([j, a, duplicate, s, a], api, signal, (item, i, n) => calls.push([item.name, i, n]));
  assert.deepEqual(calls, [
    [j.name, 0, 3], ['js', { url: js.download_url, expected_source_id: 'js:moon', create_only: true }, signal], '完成',
    [a.name, 1, 3], ['aix', { url: aix.download_url, expected_source_id: 'aidoku:en.star', create_only: true }, signal],
    [s.name, 2, 3], ['home', { pkg_name: ext.pkg_name }, signal],
  ]);
  assert.deepEqual(result, [{ item: j, ok: true, error: '' }, { item: a, ok: false, error: '安装失败示例' },
    { item: s, ok: true, error: '' }]);
});

test('真实客户端传递清单 ID 和只新建约束，服务端拒绝后不重试普通安装', async t => {
  const inv = inventory();
  const selected = await installationOptions(origins.slice(0, 2), inv, catalog(inv));
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (path, opts) => {
    if (path === '/api/sources') return Response.json(inv);
    calls.push([path, JSON.parse(opts.body)]);
    return Response.json({ error: '来源 ID 不符' }, { status: 400 });
  });
  const results = await installOptions(selected, client);
  assert.deepEqual(calls, [
    ['/api/sources/aidoku/install', { url: aix.download_url, expected_source_id: 'aidoku:en.star', create_only: true }],
    ['/api/sources/js/import', { url: js.download_url, expected_source_id: 'js:moon', create_only: true }],
  ]);
  assert.deepEqual(results.map(r => r.ok), [false, false]);
});

test('复查时服务端未明确支持只新建，不提交 JS、随包或 Aidoku 安装', async t => {
  const inv = inventory();
  const api = catalog(inv);
  const selected = await installationOptions([origin('xkcd'), ...origins.slice(0, 2)], inv, api);
  delete inv.supports_create_only;
  const calls = [];
  api.importJsSource = api.installAidokuSource = async () => calls.push('安装');
  t.mock.method(globalThis, 'fetch', async () => calls.push('读取脚本'));
  const results = await installOptions(selected, api);
  assert.equal(results.length, 3);
  assert.ok(results.every(r => !r.ok && /手动安装/.test(r.error)));
  assert.deepEqual(calls, []);
});

test('安装前复查目录和服务器状态，避免覆盖刚安装、停用或被移除的来源', async () => {
  const inv = inventory();
  const api = catalog(inv);
  const selected = await installationOptions(origins, inv, api);
  inv.sources.push({ id: 'js:moon', enabled: false });
  inv.aidoku_repos = [];
  api.getSuwayomiExtensions = async () => ({ extensions: [{ ...ext, is_installed: true }] });
  const calls = [];
  api.installSuwayomiExtension = api.installAidokuSource = api.importJsSource = async () => calls.push('安装');
  const results = await installOptions(selected, api);
  assert.deepEqual(calls, []);
  assert.deepEqual(results.map(r => r.ok), [false, false, false]);
  assert.match(results[0].error, /仓库/);
  assert.match(results[1].error, /停用/);
  assert.match(results[2].error, /已安装/);
});

test('部分目录失败保留其他服务器，按服务器区分相同扩展并忽略停用服务器', async () => {
  const inv = inventory();
  inv.suwayomi_servers.push({ id: 'off', enabled: false }, { id: 'bad' }, { id: 'two' });
  const api = catalog(inv);
  const calls = [];
  api.addAidokuRepo = async () => { throw new Error('secret'); };
  api.getSuwayomiExtensions = async id => {
    calls.push(id);
    if (id === 'bad') throw new Error('secret');
    return { server_id: id, extensions: [ext, ext] };
  };
  const options = await installationOptions([origin('', { source_id: ext.pkg_name })], inv, api);
  assert.deepEqual(calls, ['home', 'bad', 'two']);
  assert.equal(options.length, 2);
  assert.notEqual(options[0].id, options[1].id);
  assert.equal(options.warnings.length, 2);
  assert.doesNotMatch(options.warnings.join(''), /secret/);
});

test('取消查询会中止后续请求，取消批次保留已完成的逐项结果', async () => {
  const inv = inventory();
  const api = catalog(inv);
  const selected = await installationOptions(origins, inv, api);
  const lookup = new AbortController();
  const calls = [];
  api.addAidokuRepo = async () => { lookup.abort(); };
  api.addJsRepo = async () => calls.push('不应查询');
  await assert.rejects(installationOptions(origins, inv, api, lookup.signal), { name: 'AbortError' });
  const batch = new AbortController();
  api.installAidokuSource = async () => ({ ok: true, source: { id: 'aidoku:en.star' } });
  api.importJsSource = async () => calls.push('不应安装');
  const results = await installOptions(selected, api, batch.signal, (_, i) => {
    calls.push(i);
    if (i === 1) batch.abort();
  });
  assert.deepEqual(results, [{ item: selected[0], ok: true, error: '' }]);
  assert.deepEqual(await installOptions(selected, api, batch.signal), []);
  assert.deepEqual(calls, [0, 1]);
});

test('并发批次仅提交一次，撤销进行中的请求后停止后续安装并释放占用', async () => {
  const inv = inventory();
  const api = catalog(inv);
  const selected = await installationOptions(origins, inv, api);
  const batch = new AbortController();
  const calls = [];
  api.installAidokuSource = async (_, opts) => {
    calls.push(opts.signal);
    batch.abort();
    opts.signal.throwIfAborted();
  };
  api.importJsSource = async () => calls.push('不应继续');
  const first = installOptions(selected, api, batch.signal);
  const duplicate = installOptions([selected[0]], api);
  assert.deepEqual(await first, []);
  assert.match((await duplicate)[0].error, /正在安装/);
  assert.deepEqual(calls, [batch.signal]);
  api.installAidokuSource = async () => ({ ok: true, source: { id: 'aidoku:en.star' } });
  assert.equal((await installOptions([selected[0]], api))[0].ok, true);
});

test('仓库无法借用随包源 ID，Aidoku 大小写冲突也不覆盖', async () => {
  const inv = inventory();
  inv.sources.push({ id: 'aidoku:EN.STAR', enabled: false });
  const api = catalog(inv);
  api.addJsRepo = async () => ({ entries: [{ ...js, id: 'LIVE.XKCD' }] });
  assert.deepEqual(await installationOptions(origins.slice(0, 2), inv, api), []);
  const options = await installationOptions([origin('xkcd')], inv, api);
  assert.equal(options.length, 1);
  assert.match(options[0].detail, /随包/);
});

test('HTTP 成功但未确认或返回了其他 ID 时报告失败', async () => {
  const inv = inventory();
  const api = catalog(inv);
  const selected = await installationOptions(origins, inv, api);
  api.installAidokuSource = async () => ({ ok: false });
  api.importJsSource = async () => ({ ok: true, source: { id: 'js:other' } });
  api.installSuwayomiExtension = async () => null;
  const results = await installOptions(selected, api);
  assert.equal(results.length, 3);
  assert.ok(results.every(r => !r.ok && r.error));
});
