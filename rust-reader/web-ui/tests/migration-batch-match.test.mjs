// node --test --test-concurrency=1 rust-reader/web-ui/tests/migration-batch-match.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { api } from '../js/api.js';
import { catalogue, sourceGroups } from '../js/views/migration-recovery.js';
import { batchMatcher } from '../js/views/migration-batch-match.js';

// 真实来源标识与相对路径格式，合成书名、作品路径及服务器数据库编号。
const dexId = '5148895169070562838';
const uuid = '14c56789-a657-48bc-b7ce-08d9997f6666';
const dexPath = `/manga/${uuid}`;
function sample(id = dexId, url = dexPath, base_url = 'https://mangadex.org', lang = 'zh-Hans') {
  const source = { id: `mihon:nas:${id}`, server_id: 'nas', base_url, lang,
    enabled: true, ecosystem: 'suwayomi_mihon', health: 'healthy' };
  const inventory = { sources: [source], suwayomi_servers: [{ id: 'nas', base_url: 'http://nas.example:4567' }] };
  const origin = { source_id: id, source: '原站', format: 'Komikku', key: url, url };
  const work = { id: 'a', origins: [origin], title: '北岸 第1卷', authors: ['甲', '乙'], binding: null };
  const manga = { source_id: source.id, key: '73', title: work.title, url, authors: ['甲'], artists: ['乙'] };
  const page = { entries: [manga], has_next_page: false };
  const choice = { format: origin.format, source_id: id, target: source.id };
  const works = [work];
  const batch = () => batchMatcher(works, inventory, choice);
  const check = () => {
    const b = batch();
    return b.match(work, b.request(work), page);
  };
  return { works, work, origin, source, manga, page, choice, inventory, batch, check };
}

function manual(result) {
  assert.equal(result.status, 'manual');
  assert.equal(result.match, null);
  assert.ok(result.reason);
}

test('沿用真实来源分组和 API 客户端，只向选定的 MangaDex 发一次作品 ID 查询，不修改迁入记录', async t => {
  const { works, work, inventory, choice, page, manga } = sample();
  const before = structuredClone({ works, inventory, choice, page });
  const [group] = sourceGroups(works, catalogue(inventory, [choice]));
  const { format, source_id } = group.origin;
  const b = batchMatcher(works, inventory, { format, source_id, target: group.target });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([options.method, url, JSON.parse(options.body)]);
    return Response.json(page);
  });
  const payload = b.request(work);
  assert.deepEqual(calls, []);
  const response = await api.browseSource(b.target, payload);
  assert.deepEqual(calls, [['POST', `/api/sources/mihon%3Anas%3A${dexId}/browse`, { query: `id:${uuid}`, page: 1 }]]);
  const result = b.match(work, payload, response);
  assert.equal(result.status, 'ready');
  assert.equal(result.match, response.entries[0]);
  assert.deepEqual(result.match, manga);
  assert.deepEqual({ works, inventory, choice, page }, before);
});

test('普通标题搜索不能自动通过，即使只返回一个原地址和资料都相同的候选', () => {
  const dex = sample(), b = dex.batch();
  manual(b.match(dex.work, { query: dex.work.title, page: 1 }, dex.page));
  for (const s of [sample('792932060924485302', '/comic/381', 'https://komiic.com', 'zh'),
    sample('7057750772596492765', '/comic/381/', 'https://www.manhuagui.com', 'zh')]) {
    assert.deepEqual(s.batch().request(s.work), { query: s.work.title, page: 1 });
    const result = s.check();
    manual(result);
    assert.deepEqual(result.rows, [s.manga]);
  }
});

test('精确地址证据不依赖作者有值；作者/画师列表拆分与实际 Rust 映射一致', () => {
  const s = sample('1493666528525752601', dexPath, 'https://mangadex.org', 'zh-Hant');
  s.work.authors = ['甲；乙', '丙'];
  s.manga.authors = ['甲', '乙'];
  s.manga.artists = ['丙'];
  assert.equal(s.check().status, 'manual'); // 未知分隔规则，不能放宽冲突。
  s.work.authors = ['甲;乙', '丙'];
  assert.equal(s.check().status, 'ready');
  s.manga.authors = s.manga.artists = [];
  const result = s.check();
  assert.equal(result.status, 'ready');
  assert.equal(result.match.key, '73');
});

test('有符号 64 位字符串不取近似值；相邻 ID、未知源仅供人工，非规范值不查询', () => {
  const next = '5148895169070562839';
  assert.equal(Number(next), Number(dexId));
  const s = sample();
  s.origin.source_id = s.choice.source_id = next;
  manual(s.check());
  for (const id of ['9223372036854775807', '-9223372036854775808', next, '-1']) {
    const item = sample(id);
    assert.equal(item.batch().target, `mihon:nas:${id}`);
    manual(item.check());
  }
  for (const id of [Number(dexId), 1, null, '', '0', '-0', '01', '+1', ' 42', '42\n', '1e9',
    '9223372036854775808', '-9223372036854775809']) {
    const item = sample(id);
    assert.equal(item.batch().request(item.work), null);
    assert.equal(item.check().status, 'skip');
  }
});

test('选定服务器、配置、命名空间、来源 ID、语言及站点必须一致且唯一', () => {
  for (const change of [
    s => { s.source.server_id = 'pc'; }, s => { delete s.source.server_id; },
    s => { s.inventory.suwayomi_servers = []; }, s => { s.inventory.suwayomi_servers.push({ id: 'nas' }); },
    s => { s.source.ecosystem = 'js_extension'; }, s => { s.source.lang = 'zh-Hant'; },
    s => { s.source.base_url = null; }, s => { s.source.base_url = 'https://mangadex.org.example'; },
    s => { s.source.base_url = 'http://nas.example:4567'; },
    s => { s.inventory.sources.push({ ...s.source, id: `mihon:pc:${dexId}`, server_id: 'pc' }); },
    s => { s.choice.target = s.source.id = s.manga.source_id = 'js:other'; },
    s => { s.choice.format = s.origin.format = 'VeneraNext'; },
    s => { s.work.origins.push({ ...s.origin, source_id: '42' }); },
  ]) {
    const s = sample();
    change(s);
    manual(s.check());
  }
  const s = sample();
  s.manga.source_id = `mihon:pc:${dexId}`;
  manual(s.check());
  assert.deepEqual(s.check().rows, []);
  delete s.manga.source_id;
  manual(s.check());
});

test('本地、已绑、非本组、停用、目标缺失或重复均跳过，不生成作品请求', () => {
  for (const change of [
    s => { s.origin.source = '本地源'; }, s => { s.origin.source = 'Local Source'; },
    s => { s.work.binding = { source_id: 'js:offline', manga_key: '1' }; },
    s => { s.choice.source_id = '123'; }, s => { s.choice.target = 'mihon:pc:1'; },
    s => { s.source.enabled = false; }, s => { s.inventory.sources.push({ ...s.source }); },
    s => { delete s.work.binding; }, s => { delete s.work.id; },
  ]) {
    const s = sample();
    change(s);
    assert.equal(s.batch().request(s.work), null);
    assert.equal(s.check().status, 'skip');
  }
  const s = sample();
  assert.equal(s.batch().request({ ...s.work }), null);
});

test('不接收详情、checkWork.rows、非首页、不同查询或未消歧分页；完整空页单列', () => {
  const s = sample();
  const b = s.batch(), payload = b.request(s.work);
  for (const input of [s.manga, { rows: [s.manga], match: s.manga }, null]) manual(b.match(s.work, payload, input));
  for (const request of [null, { ...payload, page: 2 }, { ...payload, query: '南岸' }, { ...payload, filters: [{}] }]) {
    manual(b.match(s.work, request, s.page));
  }
  for (const has_next_page of [true, undefined, null, 0, 'false']) {
    const result = b.match(s.work, payload, { entries: [s.manga], has_next_page });
    manual(result);
    assert.deepEqual(result.rows, [s.manga]);
  }
  assert.equal(b.match(s.work, payload, { entries: [], has_next_page: false }).status, 'missing');
});

test('仅标题作者相同、地址缺失、网页地址、同号数据库 key 均不能代替原作品地址', () => {
  for (const url of [null, undefined, '73', '', `/api/v1/manga/73`, `https://mangadex.org${dexPath}`,
    `https://mangadex.org${dexPath.replace('manga', 'title')}`, `${dexPath}/`, `${dexPath}?id=42`, `${dexPath}#x`]) {
    const s = sample();
    s.manga.url = url;
    const result = s.check();
    manual(result);
    assert.equal(result.rows[0], s.manga);
  }
  for (const url of ['73', '/', '/reader', '/reader?id=1', '/comic/381', '/manga/../a', `//other.example${dexPath}`,
    `${dexPath}?id=2`, `${dexPath}#x`, `https://mangadex.org${dexPath}`]) manual(sample(dexId, url).check());
  const s = sample();
  s.origin.key = '73';
  manual(s.check());
});

test('同址多条、同标题不同路径、同编号异址、混源、卷号或作者冲突都要人工核对', () => {
  for (const row of [{ key: '74', title: '别名' }, { key: '74', url: '/other' },
    { title: '南岸', url: '/other' }, { source_id: 'mihon:pc:1' }, { key: '' }]) {
    const s = sample();
    s.page.entries.push({ ...s.manga, ...row });
    manual(s.check());
  }
  for (const change of [{ title: '北岸 第2卷' }, { authors: ['丙'] }, { key: dexPath }, { key: '73\n' },
    { key: (2n ** 31n).toString() }]) {
    const s = sample();
    Object.assign(s.manga, change);
    manual(s.check());
  }
});

test('整库索引阻止被筛选掉的旧记录与同一链接重复接回；已有其他服务器同号不互斥', () => {
  const s = sample();
  const other = { ...s.work, id: 'b', title: '别名', origins: [{ ...s.origin }] };
  s.works.push(other);
  manual(s.check());
  other.origins = [];
  other.binding = { source_id: s.source.id, manga_key: s.manga.key };
  manual(s.check());
  other.binding.source_id = 'mihon:pc:123';
  assert.equal(s.check().status, 'ready');
});
