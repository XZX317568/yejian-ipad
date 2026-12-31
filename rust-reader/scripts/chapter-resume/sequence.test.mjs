import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultRoot, options, identity, statePath, assertOwnedBackend } from './sequence-options.mjs';
import { SqlStore } from './sql-store.mjs';

const script = fileURLToPath(new URL('./reader-sequence.mjs', import.meta.url));
const run = args => spawnSync(process.execPath, [script, ...args], {
  encoding: 'utf8', timeout: 30000, windowsHide: true,
});
const rows = output => output.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));

test('CLI retains root, both/single direction and no-anchors; rejects gaps and malformed inputs', () => {
  assert.equal(defaultRoot, resolve(defaultRoot));
  assert.equal(options([]).direction, 'both');
  assert.equal(options(['--root', defaultRoot]).root, defaultRoot);
  for (const direction of ['both', 'ltr', 'webtoon']) {
    assert.equal(options(['--direction', direction, '--no-anchors']).direction, direction);
  }
  assert(options(['--no-anchors']).noAnchors);
  assert.equal(options(['--backend', 'http://127.0.0.1:1']).backend, 'http://127.0.0.1:1');
  for (const args of [['--expect-gap'], ['--direction', 'rtl'], ['--root'],
    ['--backend', '--no-anchors'], ['--no-anchors', '--no-anchors'], ['--unknown']]) {
    assert.throws(() => options(args));
  }
});

test('mode identities differ; all state URLs use the corresponding real identity', () => {
  const ltr = identity('ltr'), webtoon = identity('webtoon');
  assert.notEqual(ltr.workKey, webtoon.workKey);
  assert.deepEqual(identity('ltr'), ltr);
  assert.equal(ltr.workKey, `${ltr.source}::${ltr.manga}`);
  for (const id of [ltr, webtoon]) {
    const url = new URL(statePath(id), 'http://127.0.0.1');
    assert.equal(url.searchParams.get('source_id'), id.source);
    assert.equal(url.searchParams.get('manga_key'), id.manga);
  }
  assert.throws(() => identity('both'));
});

test('shared SQL model retains independent mode state, including a manual-unread update', () => {
  const store = new SqlStore(defaultRoot);
  try {
    const ltr = identity('ltr'), webtoon = identity('webtoon');
    const save = (id, fraction) => store.save({ source_id: id.source, manga_key: id.manga,
      chapter_key: 'two-upper', page: 2, page_count: 5, page_fraction: fraction });
    save(ltr, 0);
    const previous = store.state(ltr.source, ltr.manga);
    save(webtoon, 0.375);
    assert.deepEqual(store.state(ltr.source, ltr.manga), previous);
    assert.equal(store.state(webtoon.source, webtoon.manga).chapters['two-upper'].page_fraction, 0.375);
    store.save({ source_id: webtoon.source, manga_key: webtoon.manga, chapter_key: 'two-upper',
      page: 2, page_count: 5, page_fraction: 0.375, explicitly_unread: true });
    assert.equal(store.state(webtoon.source, webtoon.manga).chapters['two-upper'].current_page, 0);
    assert.deepEqual(store.state(ltr.source, ltr.manga), previous);
  } finally { store.close(); }
});

test('backend guard rejects ordinary, non-loopback, redirected and credential-bearing targets', () => {
  const backend = 'http://127.0.0.1:54321';
  const env = { YEJIAN_SEQUENCE_BACKEND: backend, YEJIAN_SEQUENCE_ROOT: defaultRoot,
    YEJIAN_SEQUENCE_OWNER: String(process.ppid), YEJIAN_TEST_TOKEN: 'synthetic-only-in-memory' };
  assert.doesNotThrow(() => assertOwnedBackend(backend, defaultRoot, env));
  assert.throws(() => assertOwnedBackend(backend, defaultRoot, {}), /only allowed as a child/);
  for (const target of ['https://127.0.0.1:54321', 'http://localhost:54321',
    'http://192.168.1.2:54321', 'http://127.0.0.1:54321/api',
    'http://127.0.0.1:54321/?token=example', 'http://user:pass@127.0.0.1:54321']) {
    assert.throws(() => assertOwnedBackend(target, defaultRoot, { ...env, YEJIAN_SEQUENCE_BACKEND: target }));
  }
  assert.throws(() => assertOwnedBackend(backend, defaultRoot, { ...env, YEJIAN_SEQUENCE_OWNER: '0' }));
  const rejected = run(['--backend', backend]);
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /only allowed as a child/);
  assert.equal(rows(rejected.stdout).length, 0, 'guard must reject before making requests');
});

for (const noAnchors of [false, true]) {
  test(`strict synthetic both keeps 14 checkpoints and old assertions (noAnchors=${noAnchors})`, () => {
    const result = run(['--direction', 'both', ...(noAnchors ? ['--no-anchors'] : [])]);
    assert.equal(result.status, 0, result.stderr);
    const output = rows(result.stdout), summary = output.find(row => row.summary).summary;
    assert.equal(summary.checkpoints, 14);
    assert.deepEqual(summary.misses, []);
    assert.equal(summary.backend, 'Node-SQL-model');
    assert(summary.realModules.includes('reader-webtoon-restore.js'));
    assert.deepEqual(summary.identities, [identity('ltr'), identity('webtoon')]);
    for (const mode of ['ltr', 'webtoon']) {
      assert.equal(output.filter(row => row.mode === mode && row.step).length, 7);
      const late = output.find(row => row.mode === mode && row.action === 'late-old-decode');
      assert.equal(late.writesAfter, late.writesBefore);
      const anchors = output.find(row => row.mode === mode && row.action === 'anchor-inputs').anchorReads;
      assert.equal(anchors.length, noAnchors ? 0 : 2);
      if (!noAnchors) {
        assert.deepEqual(anchors.map(row => row.page), [2, 2]);
        assert(anchors[0].urls.every(url => url.startsWith('synthetic/two-lower/')));
        assert(anchors[1].urls.every(url => url.startsWith('synthetic/two-upper/')));
      }
      assert.deepEqual(output.find(row => row.mode === mode && row.action === 'manual-unread').position,
        { page: 0, count: 0, fraction: 0 });
    }
  });
}

test('single-direction CLI still runs only the chosen seven checkpoints', () => {
  for (const mode of ['ltr', 'webtoon']) {
    const result = run(['--direction', mode, '--root', defaultRoot]);
    assert.equal(result.status, 0, result.stderr);
    const summary = rows(result.stdout).find(row => row.summary).summary;
    assert.equal(summary.checkpoints, 7);
    assert.deepEqual(summary.identities, [identity(mode)]);
  }
});
