import assert from 'node:assert/strict';
import test from 'node:test';
import { createProgressOutbox } from '../js/views/migration-outbox.js';

function journal() {
  const entries = new Map();
  return {
    entries,
    read: () => entries.entries(),
    write: (key, value) => Boolean(entries.set(key, value)),
    remove: key => entries.delete(key),
  };
}

function position(page, { key = 'same-chapter-key', source = 'A', manga = 'shared-key', keep = false } = {}) {
  return {
    chapter: { key, number: 4, volume: 1, page, total: 7, read: page === 6, bookmarked: false },
    source_id: source, manga_key: manga, keep_position: keep,
  };
}

const saved = async () => ({ ok: true });
const pending = storage => [...storage.entries.values()].map(JSON.parse);

test('old acknowledgement cannot remove a replacement or another work with identical source and chapter keys', async () => {
  const disk = journal();
  const release = Promise.withResolvers(), sends = [];
  let offline = false;
  const outbox = createProgressOutbox({ storage: disk, now: () => 100,
    async send(id, p) {
      sends.push([id, p]);
      if (p.chapter.page === 2) return release.promise;
      if (offline) throw new Error('local transport down');
      return saved();
    },
  });
  outbox.stage('one', position(2));
  const sent = outbox.flush('one');
  outbox.stage('one', position(3));
  outbox.stage('two', position(5));
  offline = true;
  release.resolve(await saved());
  await sent;
  assert.deepEqual(sends.map(([id, p]) => [id, p.chapter.page]), [['one', 2], ['one', 3]]);
  assert.deepEqual(pending(disk).map(e => [e.id, e.payload.chapter.page]), [['one', 3], ['two', 5]]);

  const replayed = [];
  const reloaded = createProgressOutbox({ storage: disk, now: () => 90,
    async send(id, p) { replayed.push([id, p.chapter.page, p.chapter.updated_ms]); return saved(); },
  });
  reloaded.stage('one', position(4, { source: 'B', manga: 'new-edition' }));
  await reloaded.flush('one');
  assert.deepEqual(replayed, [['one', 3, 101], ['one', 4, 103]]);
  assert.equal(pending(disk)[0].id, 'two');
  await reloaded.flush();
  assert.deepEqual(replayed.at(-1), ['two', 5, 102]);
  assert.equal(disk.entries.size, 0);
});

test('passive home visit does not coalesce a pending intentional read; unconfirmed sends retain both', async () => {
  const disk = journal(), sends = [];
  let result = { ok: false };
  const outbox = createProgressOutbox({ storage: disk, async send(_, p) { sends.push(p); return result; } });
  outbox.stage('one', position(3));
  outbox.stage('one', position(0, { keep: true }));
  await outbox.flush();
  assert.equal(disk.entries.size, 2);
  assert.equal(sends.length, 1);
  result = { ok: true };
  await outbox.flush('one');
  assert.deepEqual(sends.map(p => [p.chapter.page, p.keep_position]), [[3, false], [3, false], [0, true]]);
  assert.equal(sends[1].chapter.updated_ms, sends[0].chapter.updated_ms);
  assert.equal(disk.entries.size, 0);
});

test('incognito does not stage or drain; a skipped server acknowledgement retains a previously public read', async () => {
  const disk = journal(), sends = [];
  let paused = false, skip = true;
  const outbox = createProgressOutbox({ storage: disk, paused: () => paused,
    async send(_, p) { sends.push(p.chapter.page); return { ok: true, skipped: skip }; },
  });
  outbox.stage('one', position(2));
  await outbox.flush();
  paused = true;
  assert.equal(outbox.stage('one', position(6)), false);
  await outbox.flush();
  assert.equal(await outbox.flush('one'), false);
  assert.equal(await outbox.flush('two'), true);
  assert.deepEqual(sends, [2]);
  assert.equal(pending(disk)[0].payload.chapter.read, false);
  paused = skip = false;
  await outbox.flush();
  assert.deepEqual(sends, [2, 2]);
  assert.equal(disk.entries.size, 0);
});

test('pausing during an earlier write cannot signal a newer queued page is ready to resume', async () => {
  const disk = journal();
  const first = Promise.withResolvers();
  let paused = false;
  const outbox = createProgressOutbox({ storage: disk, paused: () => paused, send: () => first.promise });
  outbox.stage('one', position(2));
  const ready = outbox.flush('one');
  outbox.stage('one', position(3));
  paused = true;
  first.resolve(await saved());
  assert.equal(await ready, false);
  assert.equal(pending(disk)[0].payload.chapter.page, 3);
  paused = false;
  assert.equal(await outbox.flush('one'), true);
  assert.equal(disk.entries.size, 0);
});

test('journal keeps public locator identity but never writes signed URL components', () => {
  const disk = journal();
  const outbox = createProgressOutbox({ storage: disk, send: saved });
  assert.equal(outbox.stage('one', position(2, {
    key: '/reader?chapter_id=31&id=2&token=synthetic-signature#private',
    manga: 'https://synthetic-user@example.invalid/manga?id=1337&session=synthetic-cookie',
  })), true);
  const [{ payload }] = pending(disk);
  assert.equal(payload.chapter.key, '/reader?chapter_id=31&id=2');
  assert.equal(payload.manga_key, 'https://example.invalid/manga?id=1337');
  assert.doesNotMatch([...disk.entries.values()][0], /synthetic|private/);
});


test('Aidoku 公开标识保留问号后顺序，不能把两个原键合为同一话', async () => {
  const storage = journal(), writes = [];
  const box = createProgressOutbox({ storage, send: async (_, p) => { writes.push(p); return saved(); } });
  const source = 'aidoku:en.Star';
  const manga = 'dial/';
  const keys = ['read?mid=11&cid=22', 'read?cid=22&mid=11'];
  assert(box.stage('w',position(2,{source,manga,key:keys[0]})));
  assert(box.stage('w',position(4,{source,manga,key:keys[1]})));
  assert.equal(box.stage('w',position(4,{source,manga,key:'read?token=synthetic'})),false);
  assert.equal(pending(storage).length,2);
  await box.flush('w');
  assert.deepEqual(writes.map(p=>p.chapter.key),keys);
  assert.deepEqual(writes.map(p=>p.manga_key),[manga,manga]);
});
