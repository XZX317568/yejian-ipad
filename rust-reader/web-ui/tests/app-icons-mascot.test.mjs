import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { covers } from '../icons/catalog.mjs';
import {
  mugiMark,
  milkFrogMark,
  milkFrogHeadMark,
  shelfPeekerHtml,
  headerFrogBadge,
  frogInteractiveArt,
  currentCoverTitle,
} from '../js/mugi.js';

const iconsDir = path.resolve(import.meta.dirname, '../icons');

test('all 12 Milk Frog covers exist in catalog with both day and dark SVGs', () => {
  const entries = Object.entries(covers);
  assert.equal(entries.length, 12);
  assert.equal(entries[0][0], 'Cosmos');
  assert.equal(entries[0][1], '小宇宙');
  for (const [id] of entries) {
    assert.ok(fs.existsSync(path.join(iconsDir, `${id}.svg`)), `missing ${id}.svg`);
    assert.ok(fs.existsSync(path.join(iconsDir, `${id}-dark.svg`)), `missing ${id}-dark.svg`);
  }
});

test('Milk Frog mascot renders all 4 poses and follows chosen cover', () => {
  const reading = mugiMark('reading', 'Cosmos');
  assert.match(reading, /sumi-frog/);
  assert.match(reading, /#FFCA41/);
  assert.match(reading, /#F76051/);

  const bunny = milkFrogMark('reading', 'Bunny');
  assert.match(bunny, /#F47B84/);

  const sleeping = mugiMark('sleeping', 'Moon');
  assert.match(sleeping, /sumi-frog-zzz/);
  assert.match(sleeping, /#383B79/);

  const searching = mugiMark('searching', 'Whale');
  assert.match(searching, /sumi-frog-loupe/);
  assert.match(searching, /#4387E3/);

  const waiting = mugiMark('waiting', 'Cat');
  assert.match(waiting, /sumi-frog-wait/);
  assert.match(waiting, /#96DBCD/);

  const celebrating = milkFrogMark('celebrating', 'Berry');
  assert.match(celebrating, /sumi-frog-confetti/);
  assert.match(celebrating, /data-frog-pose="celebrating"/);

  const sipping = milkFrogMark('sipping', 'Daisy');
  assert.match(sipping, /sumi-frog-tea/);
  assert.match(sipping, /data-frog-pose="sipping"/);

  const peeking = milkFrogMark('peeking', 'Ghost');
  assert.match(peeking, /sumi-frog-peek-spark/);
  assert.match(peeking, /data-frog-pose="peeking"/);

  const welcoming = milkFrogMark('welcoming', 'Peak');
  assert.match(welcoming, /sumi-frog-sparkle/);
  assert.match(welcoming, /data-frog-pose="welcoming"/);

  const dayFrog = milkFrogMark('reading', 'Cosmos', { dark: false });
  const nightFrog = milkFrogMark('serious', 'Cosmos', { dark: true });
  const laughFrog = milkFrogMark('laughing', 'Cosmos', { dark: false });
  const faintFrog = milkFrogMark('fainted', 'Cosmos', { dark: false });
  assert.match(dayFrog, /data-frog-mode="day"/);
  assert.match(dayFrog, /sumi-pupil-l/);
  assert.match(dayFrog, /sumi-pupil-r/);
  assert.match(nightFrog, /data-frog-mode="night"/);
  assert.match(nightFrog, /sumi-serious-eyes/);
  assert.match(laughFrog, /sumi-laugh-mouth/);
  assert.match(faintFrog, /data-frog-pose="fainted"/);

  const head = milkFrogHeadMark('laughing', false);
  assert.match(head, /sumi-frog-head-only/);
  assert.match(head, /sumi-laugh-mouth/);
  const peeker = shelfPeekerHtml();
  assert.match(peeker, /sumi-shelf-peeker/);
  assert.match(peeker, /data-frog-interactive="1"/);

  assert.equal(currentCoverTitle('Bunny'), '小兔子');
  const badge = headerFrogBadge();
  assert.match(badge, /sumi-header-frog/);
  const interactive = frogInteractiveArt('peeking', { size: 'quiet' });
  assert.match(interactive, /data-frog-interactive="1"/);
  assert.doesNotMatch(interactive, /sumi-frog-bubble/);
});

test('Android native app-icon bridge reports and switches covers cleanly', async () => {
  let active = 'Cosmos';
  const calls = [];
  globalThis.window = {
    sumiAndroid: {
      getAppIcon: () => JSON.stringify({ id: active, supported: true, platform: 'android' }),
      setAppIcon: (id) => {
        calls.push(id);
        if (!covers[id]) return JSON.stringify({ ok: false, error: '不支持的图标封面' });
        active = id;
        return JSON.stringify({ ok: true, id: active, supported: true, platform: 'android' });
      },
    },
  };
  const { bridge } = await import(`../js/bridge.js?test=${Date.now()}`);
  assert.equal(bridge.isAndroidNative(), true);
  assert.equal(bridge.hasNativeAppIcon(), true);

  const initial = await bridge.getAppIcon();
  assert.equal(initial.id, 'Cosmos');
  assert.equal(initial.supported, true);

  const changed = await bridge.setAppIcon('Bunny');
  assert.equal(changed.id, 'Bunny');
  assert.deepEqual(calls, ['Bunny']);

  await assert.rejects(() => bridge.setAppIcon('UnknownCover'), /不支持的图标封面/);
  delete globalThis.window;
});
