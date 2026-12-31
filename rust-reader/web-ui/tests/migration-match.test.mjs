// node --test rust-reader/web-ui/tests/migration-match.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { directKey, matchManga, matchOrigins } from '../js/views/migration-match.js';

const base_url = 'https://books.example/';
const source_id = '9223372036854775807';
const komikku = Object.freeze({ format: 'Komikku', source_id, source: 'Books', key: '/comic/A', url: '/comic/A' });
const venera = Object.freeze({ format: 'VeneraNext', source_id: '81723', source: 'Ink_Box', key: '42', url: '' });
const mihon = Object.freeze({ id: `mihon:one:${source_id}`, server_id: 'one', ecosystem: 'suwayomi_mihon',
  name: '书屋', base_url, lang: 'zh', enabled: false });
const js = Object.freeze({ id: 'js:ink_box', ecosystem: 'js_extension', js_dialect: 'yejian_venera',
  name: '墨盒', base_url, enabled: true });
const aidoku = Object.freeze({ id: 'aidoku:en.books', name: 'Books', base_url, lang: 'en' });
const work = Object.freeze({ title: 'North 第１卷', authors: ['Alice', 'Bob'] });
const book = Object.freeze({ key: '730', title: 'NORTH 第1卷', authors: ['Bob', 'alice'] });
const link = url => ({ ...komikku, key: url, url });
const rows = (origin, ...sources) => matchOrigins({ origins: [origin] }, sources);

test('每个原记录都有结果，保留停用源、原对象和中文原因', () => {
  const absent = { ...komikku, source: '没有', source_id: '3' };
  const result = matchOrigins({ origins: [komikku, absent, venera] }, [js, mihon]);
  assert.deepEqual(result.map(r => r.confidence), ['exact', 'none', 'exact']);
  assert.equal(result[0].source, mihon);
  assert.equal(result[1].source, null);
  assert.equal(result[2].source, js);
  assert.equal(result[0].origin, komikku);
  assert.ok(result.every(r => /\p{Script=Han}/u.test(r.reason)));
  assert.deepEqual(matchOrigins({}, []), []);
});

test('完整比较有符号 64 位 Mihon ID，拒绝截断、溢出、舍入和错误命名空间', () => {
  for (const id of ['-9223372036854775808', '-7', '9007199254740993', 42]) {
    const origin = { ...komikku, source_id: id };
    assert.equal(rows(origin, { id: `mihon:s:${id}` })[0].confidence, 'exact');
  }
  for (const id of ['9223372036854775808', '-9223372036854775809', '1e8', '002', Number(source_id)]) {
    assert.equal(rows({ ...komikku, source_id: id }, { id: `mihon:s:${id}` })[0].confidence, 'none');
  }
  for (const id of ['mihon:one:9223372036854775806', `mihon:one:x:${source_id}`, `js:${source_id}`, `aidoku:${source_id}`]) {
    assert.equal(rows(komikku, { id })[0].source, null);
  }
  assert.equal(rows(komikku, { ...mihon, server_id: 'two' })[0].source, null);
});

test('多服务器原 ID 相同都需要选择，大小写或宽度不同的同名仅建议', () => {
  const other = { ...mihon, id: `mihon:two:${source_id}`, server_id: 'two', enabled: true };
  const name = { ...aidoku, name: ' ＢＯＯＫＳ ', base_url: null };
  const result = rows(komikku, mihon, other, name);
  assert.deepEqual(result.map(r => r.source), [mihon, other, name]);
  assert.deepEqual(result.map(r => r.confidence), ['suggested', 'suggested', 'suggested']);
  assert.equal(rows(komikku, name)[0].confidence, 'suggested');
});

test('本地、未解析的哈希和错误脚本方言不会被当成原源', () => {
  for (const origin of [{ ...venera, source: 'local' }, { ...venera, source_id: '0' }, { ...komikku, source_id: 0 }]) {
    assert.equal(rows(origin, js, aidoku, { id: 'mihon:s:0' })[0].confidence, 'none');
    assert.equal(directKey(origin, js), '');
  }
  const fallback = { ...venera, source: 'Venera/81723' };
  assert.equal(rows(fallback, { ...js, id: 'js:81723' }, { id: 'mihon:s:81723' })[0].source, null);
  for (const js_dialect of [null, 'mangayomi', 'paperback_suwatte']) {
    const source = { ...js, js_dialect };
    assert.notEqual(rows(venera, source)[0].confidence, 'exact');
    assert.equal(directKey(venera, source), '');
  }
});

test('按完整主机与端口判断同站，多个语言不可任取', () => {
  const origin = { ...link('https://BOOKS.example/comic/A'), source: '旧名' };
  assert.equal(rows(origin, aidoku)[0].confidence, 'exact');
  assert.deepEqual(rows(origin, aidoku, js).map(r => r.confidence), ['suggested', 'suggested']);
  assert.deepEqual(rows(origin, mihon, aidoku).map(r => r.confidence), ['exact', 'suggested']);
  assert.equal(rows(origin, { ...aidoku, base_url: null })[0].confidence, 'none');
  for (const url of ['https://books.example.evil.test/a', 'https://books.example:8443/a',
    'https://evil.test@books.example/a', 'https://books.example@evil.test/a', 'javascript://books.example/a',
    'https:///books.example/a', 'file://books.example/a', 'https://books.example\\@evil.test/a']) {
    assert.notEqual(rows(link(url), aidoku)[0].confidence, 'exact', url);
    assert.notEqual(rows(link(url), mihon)[0].confidence, 'exact', url);
  }
});

test('只允许原兼容插件的普通作品 key 用于详情核验', () => {
  for (const key of ['42', 'a-1_X', '/comic/A']) assert.equal(directKey({ ...venera, key }, js), key);
  assert.equal(directKey(komikku, mihon), '');
  assert.equal(directKey(null, js), '');
  assert.equal(directKey(venera, { ...js, id: 'js:other', name: venera.source }), '');
  assert.equal(directKey({ ...venera, url: 'https://other.example/42' }, js), '');
  for (const key of ['', ' ', '/', '..', '/comic/../foo', 'https://books.example/42', '//other.example/42',
    'https:\\other.example', 'data:,42', 'file:///abc', 'javascript:alert(1)', '%2f%2fother.example',
    '/%2e%2e/x', '42?url=https://other.example/', '42\n', 42]) {
    assert.equal(directKey({ ...venera, key }, js), '', String(key));
  }
});

test('Suwayomi 只比较原作品地址，不能复用数据库编号', () => {
  const candidate = { source_id: mihon.id, key: '876', url: 'https://BOOKS.example/comic/A/?utm_source=feed#x' };
  assert.equal(matchManga(work, komikku, mihon, [candidate]), candidate);
  assert.equal(matchManga(work, komikku, { ...mihon, base_url: null }, [{ ...candidate, url: '/comic/A' }])?.key, '876');
  for (const url of [null, '/comic/a', '/comic/A/2', 'https://other.example/comic/A']) {
    assert.equal(matchManga(work, komikku, mihon, [{ ...candidate, url, key: komikku.key }]), null);
  }
  assert.equal(matchManga(work, link('42'), mihon, [{ key: '42' }]), null);
  assert.equal(matchManga(work, komikku, mihon, [candidate, { ...candidate, key: '999' }]), null);
});

test('相同站点与路径可以跨适配器，异站、无站点的相同相对路径不能', () => {
  const origin = link(`${base_url}reader?mid=9007199254740993`);
  const item = { key: 'abc', url: '/reader?mid=9007199254740993' };
  assert.equal(matchManga(work, origin, aidoku, [item]), item);
  for (const url of ['/reader', '/reader?mid=9007199254740992', `https://other.example${item.url}`]) {
    assert.equal(matchManga(work, origin, aidoku, [{ ...item, url }]), null);
  }
  assert.equal(matchManga(work, origin, { ...aidoku, base_url: null }, [item]), null);
  assert.equal(matchManga(work, komikku, aidoku, [{ key: 'x', url: komikku.url }]), null);
  assert.equal(matchManga(work, origin, { ...aidoku, base_url: 'https://other.example' }, [item]), null);
});

test('原 JS 插件可按原 key 识别，拒绝其他站或错误 source_id 的同号作品', () => {
  const item = { key: '42', url: `${base_url}comic/42` };
  assert.equal(matchManga(work, venera, js, [item]), item);
  assert.equal(matchManga(work, venera, js, [{ key: '42' }])?.key, '42');
  assert.equal(matchManga(work, venera, js, [{ ...item, url: 'https://other.example/comic/42' }]), null);
  assert.equal(matchManga(work, venera, js, [{ ...item, source_id: 'js:other' }]), null);
  assert.equal(matchManga(work, venera, aidoku, [item]), null);
  assert.equal(matchManga(work, null, js, [item]), null);
});

test('原地址与卷号、其他记录的资料冲突或地址被复用时不选', () => {
  const first = { ...book, url: komikku.url };
  const second = { ...first, title: 'North 第2卷', key: '731' };
  assert.equal(matchManga(work, komikku, mihon, [first]), first);
  assert.equal(matchManga(work, komikku, mihon, [second]), null);
  assert.equal(matchManga(work, komikku, mihon, [first, second]), null);
  assert.equal(matchManga({ ...work, title: 'North' }, komikku, mihon,
    [{ ...second, title: 'South' }, { ...book, title: 'North' }]), null);
  assert.equal(matchManga(work, komikku, mihon, [{ ...first, key: ' ' }]), null);
});

test('无原源时只接受唯一、有 key、全标题及完整作者集合一致的记录', () => {
  const second = { ...book, title: 'North 第2卷' };
  assert.equal(matchManga(work, null, aidoku, [second, book]), book);
  assert.equal(matchManga(work, null, aidoku, [second]), null);
  assert.equal(matchManga(work, null, aidoku, [book, { ...book, key: 'b' }]), null);
  for (const changes of [{ key: ' ' }, { key: 42 }, { authors: ['Alice'] }, { authors: ['Alex', 'Bob'] },
    { authors: [] }, { title: 'North 第1卷 番外' }, { source_id: 'js:other' }]) {
    assert.equal(matchManga(work, null, aidoku, [{ ...book, ...changes }]), null);
  }
  for (const authors of [[], ['未知'], ['佚名'], ['unknown'], ['N/A'], ['-']]) {
    assert.equal(matchManga({ ...work, authors }, null, aidoku, [{ ...book, authors }]), null);
  }
});

test('Aidoku 原源大小写、站点、作品键逐一核对，不以同名或同域重绑', () => {
  const item = {format:'Aidoku',source_id:'en.books',source:'en.books',key:'730',url:base_url+'title/730'};
  const installed = {...aidoku, ecosystem:'aidoku_wasm'};
  assert.equal(rows(item,installed)[0].confidence,'exact');
  assert.equal(directKey(item,installed),'730');
  assert.equal(matchManga(work,item,installed,[book]),book);
  assert.equal(matchManga(work,item,installed,[{...book,key:'731'}]),null);
  assert.equal(matchManga(work,item,installed,[book,book]),null);
  for (const wrong of [{...installed,id:'aidoku:EN.books'},js,{...installed,ecosystem:'js_extension'},
    {...installed,base_url:'https://another.example/'}]) {
    assert.notEqual(rows(item,wrong)[0].confidence,'exact');
    assert.equal(directKey(item,wrong),'');
    assert.equal(matchManga(work,item,wrong,[book]),null);
  }
  for (const key of ['https://books.example/title/730','a/./b','a/../b','//user','/w?id=3','%2e%2e/foo']) {
    assert.equal(directKey({...item,key},installed),'');
  }
});
