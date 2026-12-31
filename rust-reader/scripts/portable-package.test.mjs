// 轻量检查：不创建目录，不启动桌面端或合成 HTTP 服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import { pages } from './folio-fixtures.mjs';
import { pack, unpack } from './portable-zip.mjs';
import { attachment, checkReading, inspect, invalidCopies, marker } from './portable-package.mjs';

const json = value => Buffer.from(JSON.stringify(value));
const book = { id: 'demo', archive_entry: 'archives/demo.cbz' };
const cbz = pack(pages('js').map((png, i) => [i + '.png', png]));
const native = new Map([
  ['manifest.json', json({ version: 1, books: [book] })],
  [book.archive_entry, cbz],
]);
const entries = new Map(native).set(attachment, json({ version: 1, works: [{ description: '合成漫画' }] }));

test('读取 stored 和 deflate，保留 CBZ 字节，旧格式不带附件', () => {
  assert.deepEqual(inspect(pack(native), 'demo', { old: true }), native);
  assert.deepEqual(inspect(pack(entries, true), 'demo'), entries);
  const damaged = pack(entries);
  damaged[damaged.indexOf(cbz)] ^= 1;
  assert.throws(() => unpack(damaged), /CRC/);
});

test('变造样本只有附件改变，ZIP 目录和 CRC 仍有效', () => {
  const [[, broken], [, future]] = invalidCopies(entries);
  for (const zip of [broken, future]) {
    const files = unpack(zip);
    assert.deepEqual(files.get(book.archive_entry), cbz);
    assert.deepEqual(files.get('manifest.json'), native.get('manifest.json'));
  }
  assert.throws(() => JSON.parse(unpack(broken).get(attachment)), SyntaxError);
  assert.equal(JSON.parse(unpack(future).get(attachment)).version, 999);
});

test('阻止私密项、配置、凭据和额外文件混入', () => {
  for (const item of [{ title: marker }, { api_key: 'fake' }, { url: 'https://invalid.test' }, { headers: {} }]) {
    const copy = new Map(entries).set(attachment, json({ works: [item] }));
    assert.throws(() => inspect(pack(copy), 'demo'));
  }
  assert.throws(() => inspect(pack(new Map(entries).set('db.sqlite', cbz)), 'demo'));
  assert.throws(() => inspect(pack(entries), 'demo', { excluded: ['demo'] }));
});

test('只有旧格式可省略阅读摘要，冲突必须显式计数', () => {
  checkReading({}, 'old');
  assert.throws(() => checkReading({}));
  const reading = { works: 2, chapters: 2, editions: 2, anchors: 1, follows: 1, skipped: 0, conflicts: 0 };
  checkReading({ reading });
  assert.throws(() => checkReading({ reading }, 'conflict'));
  checkReading({ reading: { ...reading, conflicts: 2 } }, 'conflict');
});
