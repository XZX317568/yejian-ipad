import assert from 'node:assert/strict';
import { pack, unpack } from './portable-zip.mjs';

export const attachment = 'folio/reading-v1.json';
export const marker = 'FOLIO_PRIVATE_CANARY';
const counts = { works: 2, chapters: 2, editions: 2, anchors: 1, follows: 1 };

export function checkReading({ reading }, mode = 'first') {
  if (mode === 'old' && reading == null) return;
  for (const name of [...Object.keys(counts), 'skipped', 'conflicts']) {
    const n = reading?.[name];
    assert(Number.isSafeInteger(n) && n >= 0, '缺失或非法计数 reading.' + name);
    if (mode === 'first' || mode === 'old') {
      assert.equal(n, mode === 'old' ? 0 : counts[name] ?? 0, 'reading.' + name);
    }
  }
  if (mode === 'conflict') assert(reading.conflicts > 0, '未报告本机进度冲突');
}

function checkFields(value) {
  if (typeof value === 'string') {
    assert(!/(?:https?|file|data):|(?:^|[?&])(?:token|key|sig)=|bearer\s|registerSource\s*\(|[a-z]:[\\/]|(?:^\/(?:home|Users|data)\/)/i.test(value),
      '备份含网络配置、本机路径、脚本或凭据');
  } else if (value && typeof value === 'object') {
    for (const [name, child] of Object.entries(value)) {
      assert(!/(?:token|cookie|password|secret|authorization|headers?|proxy|credential|api_?key|private_?key|base_?url|^script$|peer_?key)/i.test(name),
        '备份含敏感字段');
      checkFields(child);
    }
  }
}

export function inspect(bytes, bookId, { old = false, excluded = [] } = {}) {
  const entries = unpack(bytes);
  const manifest = JSON.parse(entries.get('manifest.json'));
  assert.equal(manifest.version, 1);
  assert.deepEqual(manifest.books.map(b => b.id), [bookId]);
  const book = manifest.books[0];
  const names = ['manifest.json', book.archive_entry];
  if (book.cover_entry) names.push(book.cover_entry);
  if (!old) names.push(attachment);
  assert.deepEqual([...entries.keys()].sort(), names.sort(), '备份文件清单不符');
  for (const [name, data] of entries) {
    for (const needle of [marker, ...excluded]) {
      assert(!name.includes(needle) && !data.includes(needle), '备份泄露私密标记或被排除的书');
    }
  }
  for (const json of old ? [manifest] : [manifest, JSON.parse(entries.get(attachment))]) {
    checkFields(json);
  }
  return entries;
}

export function invalidCopies(entries) {
  const original = JSON.parse(entries.get(attachment));
  return [
    ['截断 JSON', '{'],
    ['不支持的版本', JSON.stringify({ ...original, version: 999 })],
  ].map(([name, text]) => [name, pack(new Map(entries).set(attachment, Buffer.from(text)), true)]);
}
