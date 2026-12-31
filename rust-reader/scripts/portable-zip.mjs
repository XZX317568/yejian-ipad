// 只处理本测试生成的小型 ZIP；在内存中改附件，绝不解压到磁盘。
import assert from 'node:assert/strict';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

const LOCAL = 0x04034b50, CENTRAL = 0x02014b50, END = 0x06054b50;
const limit = 4 * 1024 * 1024;

export function unpack(zip) {
  const end = zip.length - 22;
  assert.equal(zip.readUInt32LE(end), END, '需要无注释 ZIP32');
  let offset = zip.readUInt32LE(end + 16);
  const entries = new Map();
  for (let i = 0; i < zip.readUInt16LE(end + 10); i++) {
    assert.equal(zip.readUInt32LE(offset), CENTRAL);
    const method = zip.readUInt16LE(offset + 10);
    assert([0, 8].includes(method), '仅支持 stored / deflate');
    const length = zip.readUInt16LE(offset + 28);
    const name = zip.toString('utf8', offset + 46, offset + 46 + length);
    assert(!entries.has(name), '重复的 ZIP 条目');
    const local = zip.readUInt32LE(offset + 42);
    assert.equal(zip.readUInt32LE(local), LOCAL);
    const localEnd = local + 30 + zip.readUInt16LE(local + 26);
    assert.equal(zip.toString('utf8', local + 30, localEnd), name);
    const start = localEnd + zip.readUInt16LE(local + 28);
    // The Rust writer reserves ZIP64 sizes for each archived book even if it
    // happens to be only a few hundred bytes. The outer test ZIP stays small.
    let compressed = zip.readUInt32LE(offset + 20), original = zip.readUInt32LE(offset + 24);
    const extraEnd = offset + 46 + length + zip.readUInt16LE(offset + 30);
    for (let pos = offset + 46 + length; pos < extraEnd;) {
      const kind = zip.readUInt16LE(pos), len = zip.readUInt16LE(pos + 2);
      pos += 4;
      assert(pos + len <= extraEnd);
      if (kind === 1) {
        let next = pos;
        const size = () => {
          assert(next + 8 <= pos + len);
          next += 8;
          return Number(zip.readBigUInt64LE(next - 8));
        };
        if (original === 0xffffffff) original = size();
        if (compressed === 0xffffffff) compressed = size();
      }
      pos += len;
    }
    assert(original <= limit && compressed <= limit && start + compressed <= offset);
    const data = zip.subarray(start, start + compressed);
    const bytes = method === 0 ? data : inflateRawSync(data, { maxOutputLength: limit });
    assert.equal(bytes.length, original);
    assert.equal(crc32(bytes), zip.readUInt32LE(offset + 16), '条目 CRC 不符');
    entries.set(name, bytes);
    offset += 46 + length + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
  }
  assert.equal(offset, end);
  return entries;
}

// 重写中央目录和 CRC，让非法样本只在阅读附件内容上有错。
export function pack(entries, deflate = false) {
  const files = [], directory = [];
  let offset = 0;
  for (const [name, bytes] of entries) {
    const path = Buffer.from(name);
    const data = deflate ? deflateRawSync(bytes) : bytes;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(LOCAL);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(deflate ? 8 : 0, 8);
    header.writeUInt16LE(33, 12); // 1980-01-01
    header.writeUInt32LE(crc32(bytes), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(path.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(CENTRAL);
    record.writeUInt16LE(20, 4);
    header.copy(record, 6, 4);
    record.writeUInt32LE(offset, 42);
    files.push(header, path, data);
    directory.push(record, path);
    offset += header.length + path.length + data.length;
  }
  const index = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END);
  end.writeUInt16LE(directory.length / 2, 8);
  end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, index, end]);
}
