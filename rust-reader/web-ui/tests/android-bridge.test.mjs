// node --test rust-reader/web-ui/tests/android-bridge.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import { handleReaderVolumePage } from '../js/views/reader-controls.js';

const ANDROID_JAVA_DIR = path.resolve(
  import.meta.dirname,
  '../../platform/android/app/src/main/java/app/yejian/reader',
);

async function loadFreshBridge() {
  return import(`../js/bridge.js?android-test=${Date.now()}_${Math.random().toString(36).slice(2)}`);
}

async function loadFreshMotion() {
  return import(`../js/motion.js?android-test=${Date.now()}_${Math.random().toString(36).slice(2)}`);
}

function createWindowStub(extra = {}) {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      for (const fn of listeners.get(event.type) || []) fn(event);
      return true;
    },
    ...extra,
  };
}

test('Android openWebVerify invokes sumiNative and auto-syncs cookies to /api/sources/cookies', async () => {
  const nativeCalls = [];
  const fetchCalls = [];
  const prevWindow = globalThis.window;
  const prevFetch = globalThis.fetch;

  globalThis.window = createWindowStub({
    sumiNative: {
      openWebVerify(url, userAgent, sourceId, callbackId) {
        nativeCalls.push({ url, userAgent, sourceId, callbackId });
        queueMicrotask(() => {
          globalThis.window.__yejianNativeCallback(callbackId, true, {
            url: 'https://manga.example.com/browse',
            cookies: ['cf_clearance=token_abc', 'session=xyz123'],
            user_agent: 'SumiAndroidWebView/1.0',
            cancelled: false,
          });
        });
      },
    },
  });

  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, init });
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ ok: true, stored_cookies: 2 }),
      text: async () => JSON.stringify({ ok: true, stored_cookies: 2 }),
    };
  };

  try {
    const { bridge } = await loadFreshBridge();
    assert.equal(bridge.isAndroidNative(), true);
    assert.equal(bridge.isIosNative(), false);

    const res = await bridge.openWebVerify('https://manga.example.com/', 'InitialUA', 'src.demo');
    assert.equal(nativeCalls.length, 1);
    assert.equal(nativeCalls[0].url, 'https://manga.example.com/');
    assert.equal(nativeCalls[0].userAgent, 'InitialUA');
    assert.equal(nativeCalls[0].sourceId, 'src.demo');
    assert.ok(nativeCalls[0].callbackId.startsWith('cb_'));

    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, '/api/sources/cookies');
    assert.equal(fetchCalls[0].init.method, 'POST');
    const body = JSON.parse(fetchCalls[0].init.body);
    assert.equal(body.url, 'https://manga.example.com/browse');
    assert.deepEqual(body.cookies, ['cf_clearance=token_abc', 'session=xyz123']);
    assert.equal(body.user_agent, 'SumiAndroidWebView/1.0');

    assert.equal(res.native, true);
    assert.equal(res.cancelled, false);
    assert.equal(res.synced, true);
    assert.equal(res.url, 'https://manga.example.com/browse');
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = prevFetch;
  }
});

test('Android openWebVerify handles cancellation and empty cookies without calling /api/sources/cookies', async () => {
  const fetchCalls = [];
  let mode = 'cancel';
  const prevWindow = globalThis.window;
  const prevFetch = globalThis.fetch;

  globalThis.window = createWindowStub({
    sumiNative: {
      openWebVerify(_url, _ua, _sid, callbackId) {
        queueMicrotask(() => {
          if (mode === 'cancel') {
            globalThis.window.__yejianNativeCallback(callbackId, true, { cancelled: true });
          } else {
            globalThis.window.__yejianNativeCallback(callbackId, true, {
              url: 'https://manga.example.com/',
              cookies: [],
              user_agent: 'UA',
              cancelled: false,
            });
          }
        });
      },
    },
  });

  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, init });
    throw new Error('should not call fetch');
  };

  try {
    const { bridge } = await loadFreshBridge();

    const cancelled = await bridge.openWebVerify('https://manga.example.com/', '', 'src.demo');
    assert.equal(cancelled.native, true);
    assert.equal(cancelled.cancelled, true);
    assert.equal(fetchCalls.length, 0);

    mode = 'empty';
    const empty = await bridge.openWebVerify('https://manga.example.com/', '', 'src.demo');
    assert.equal(empty.native, true);
    assert.equal(empty.cancelled, false);
    assert.equal(empty.synced, false);
    assert.equal(fetchCalls.length, 0);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = prevFetch;
  }
});

test('Android setKeepAwake, setStatusBarHidden, setReaderActive, and haptic forward to sumiNative', async () => {
  const calls = [];
  const prevWindow = globalThis.window;

  globalThis.window = createWindowStub({
    sumiNative: {
      setKeepAwake: (awake) => calls.push(['keepAwake', awake]),
      setStatusBarHidden: (hidden) => calls.push(['statusBar', hidden]),
      setReaderActive: (active) => calls.push(['readerActive', active]),
      haptic: (style) => calls.push(['haptic', style]),
    },
  });

  try {
    const { bridge } = await loadFreshBridge();
    bridge.setKeepAwake(true);
    bridge.setKeepAwake(false);
    bridge.setStatusBarHidden(true);
    bridge.setStatusBarHidden(false);
    bridge.setReaderActive(true);
    bridge.setReaderActive(false);
    bridge.haptic('light');
    bridge.haptic('success');

    assert.deepEqual(calls, [
      ['keepAwake', true],
      ['keepAwake', false],
      ['statusBar', true],
      ['statusBar', false],
      ['readerActive', true],
      ['readerActive', false],
      ['haptic', 'light'],
      ['haptic', 'success'],
    ]);

    // Verify motion.js haptic() routes through Android native bridge instead of navigator.vibrate
    const { haptic } = await loadFreshMotion();
    haptic('medium');
    assert.deepEqual(calls[calls.length - 1], ['haptic', 'medium']);
    const lastLog = globalThis.window.__yejianHapticsLog.at(-1);
    assert.equal(lastLog.bridged, true);
    assert.equal(lastLog.via, 'sumiNative');
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('Android savePageImage converts Data URL and Blob and resolves gallery location', async () => {
  const calls = [];
  const prevWindow = globalThis.window;

  globalThis.window = createWindowStub({
    sumiNative: {
      saveImageToGallery(base64Data, mimeType, filename, callbackId) {
        calls.push({ base64Data, mimeType, filename, callbackId });
        queueMicrotask(() => {
          if (filename.includes('legacy')) {
            globalThis.window.__yejianNativeCallback(callbackId, true, {
              ok: true,
              saved: false,
              shared: true,
              location: 'share',
              filename,
            });
          } else if (filename.includes('fail')) {
            globalThis.window.__yejianNativeCallback(callbackId, true, {
              ok: false,
              saved: false,
              error: '存储空间不足',
            });
          } else {
            globalThis.window.__yejianNativeCallback(callbackId, true, {
              ok: true,
              saved: true,
              location: 'Pictures/Sumi',
              filename,
            });
          }
        });
      },
    },
  });

  try {
    const { bridge } = await loadFreshBridge();

    // 1. Data URL input
    const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
    const res1 = await bridge.savePageImage(dataUrl, 'OnePiece-P1.png');
    assert.equal(res1.native, true);
    assert.equal(res1.ok, true);
    assert.equal(res1.saved, true);
    assert.equal(res1.location, 'Pictures/Sumi');
    assert.equal(calls[0].mimeType, 'image/png');
    assert.equal(calls[0].base64Data, 'iVBORw0KGgo=');
    assert.equal(calls[0].filename, 'OnePiece-P1.png');

    // 2. Blob input
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const blob = new Blob([bytes], { type: 'image/jpeg' });
    const res2 = await bridge.savePageImage(blob, 'Chapter-P2.jpg');
    assert.equal(res2.native, true);
    assert.equal(res2.saved, true);
    assert.equal(calls[1].mimeType, 'image/jpeg');
    assert.equal(calls[1].base64Data, Buffer.from(bytes).toString('base64'));

    // 3. API 24-28 share fallback status
    const res3 = await bridge.savePageImage(blob, 'legacy-P3.jpg');
    assert.equal(res3.native, true);
    assert.equal(res3.saved, false);
    assert.equal(res3.shared, true);
    assert.equal(res3.location, 'share');

    // 4. Native error rejects cleanly
    await assert.rejects(() => bridge.savePageImage(blob, 'fail-P4.jpg'), /存储空间不足/);

    // 5. Oversized blob rejected before hitting JNI bridge
    const oversized = {
      size: 33 * 1024 * 1024,
      type: 'image/jpeg',
      arrayBuffer: async () => new ArrayBuffer(0),
    };
    await assert.rejects(() => bridge.savePageImage(oversized, 'huge.jpg'), /32 MiB/);
    assert.equal(calls.length, 4);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('Non-Android browser gracefully falls back without throwing', async () => {
  const opened = [];
  const prevWindow = globalThis.window;
  globalThis.window = createWindowStub({
    open: (url, target, features) => opened.push({ url, target, features }),
  });

  try {
    const { bridge } = await loadFreshBridge();
    assert.equal(bridge.isAndroidNative(), false);
    assert.equal(bridge.isIosNative(), false);

    bridge.setKeepAwake(true);
    bridge.setStatusBarHidden(true);
    bridge.setReaderActive(true);
    bridge.haptic('light');

    const verifyRes = await bridge.openWebVerify('https://example.com/', '', 'src');
    assert.deepEqual(verifyRes, { native: false, fallback: true });
    assert.equal(opened.length, 1);
    assert.equal(opened[0].url, 'https://example.com/');

    const saveRes = await bridge.savePageImage('data:image/jpeg;base64,/9j/4AAQ', 'test.jpg');
    assert.deepEqual(saveRes, { native: false, fallback: true });
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('handleReaderVolumePage dispatches delta 1 and -1 and ignores invalid deltas', () => {
  const steps = [];
  const ctx = { stepPage: (d) => steps.push(d) };

  assert.equal(handleReaderVolumePage({ detail: { delta: 1 } }, ctx), true);
  assert.equal(handleReaderVolumePage({ detail: { delta: -1 } }, ctx), true);
  assert.equal(handleReaderVolumePage({ detail: { delta: 0 } }, ctx), false);
  assert.equal(handleReaderVolumePage({ detail: { delta: 2 } }, ctx), false);
  assert.equal(handleReaderVolumePage({}, ctx), false);
  assert.deepEqual(steps, [1, -1]);
});

test('LocalPage.BACK follows exact Android back precedence and navigates to home (not library)', () => {
  const localPageJava = fs.readFileSync(path.join(ANDROID_JAVA_DIR, 'LocalPage.java'), 'utf8');
  const match = localPageJava.match(/static final String BACK = """\r?\n([\s\S]*?)\r?\n\s*""";/);
  assert.ok(match, 'LocalPage.BACK text block should exist');
  const backScript = match[1];

  // Ensure old library fallback is removed and CSP stays strict
  assert.doesNotMatch(backScript, /data-nav="library"/);
  assert.match(localPageJava, /frame-src 'none'; object-src 'none';/);

  const runBack = (selectorMap) => {
    const events = [];
    const document = {
      querySelector(sel) {
        return selectorMap[sel] || null;
      },
      dispatchEvent(ev) {
        events.push(ev);
        return true;
      },
    };
    const sandbox = {
      document,
      KeyboardEvent: class KeyboardEvent {
        constructor(type, opts) {
          this.type = type;
          Object.assign(this, opts);
        }
      },
    };
    const handled = vm.runInNewContext(backScript, sandbox);
    return { handled, events };
  };

  // 1. Open dialog.sumi-pop close button wins first
  let clicked = '';
  const mkBtn = (name, visible = true) => ({
    offsetParent: visible ? {} : null,
    click() { clicked = name; },
  });

  let r = runBack({
    'dialog.sumi-pop[open] .sumi-close': mkBtn('pop-close'),
    '#modal-root > :not(.is-closing)': {},
  });
  assert.equal(r.handled, true);
  assert.equal(clicked, 'pop-close');

  // 2. Active modal (excluding .is-closing) dispatches Escape
  r = runBack({
    '#modal-root > :not(.is-closing)': {},
  });
  assert.equal(r.handled, true);
  assert.equal(r.events[0]?.key, 'Escape');

  // 3. Open reader dispatches Escape (unless showing err/empty close button)
  r = runBack({
    '#reader-root:not([hidden])': { querySelector: () => null },
  });
  assert.equal(r.handled, true);
  assert.equal(r.events[0]?.key, 'Escape');

  // 4. Lookup clear-search beats leave-source
  clicked = '';
  r = runBack({
    '#sumi-lookup:not([hidden]) [data-action="clear-search"]': mkBtn('clear-search'),
    '[data-action="leave-source"]': mkBtn('leave-source'),
  });
  assert.equal(r.handled, true);
  assert.equal(clicked, 'clear-search');

  // 5. leave-source returns to all sources in discover
  clicked = '';
  r = runBack({
    '[data-action="leave-source"]': mkBtn('leave-source'),
    '#view-root [data-action="back"]': mkBtn('view-back'),
  });
  assert.equal(r.handled, true);
  assert.equal(clicked, 'leave-source');

  // 6. view-root back button
  clicked = '';
  r = runBack({
    '#view-root [data-action="back"]': mkBtn('view-back'),
    '#bottom-nav [data-nav="home"][aria-selected="false"]': mkBtn('nav-home'),
  });
  assert.equal(r.handled, true);
  assert.equal(clicked, 'view-back');

  // 7. Bottom nav or sidebar home tab (prefers visible)
  clicked = '';
  r = runBack({
    '#bottom-nav [data-nav="home"][aria-selected="false"]': mkBtn('bottom-home', false),
    '#sidebar-links [data-nav="home"][aria-selected="false"]': mkBtn('sidebar-home', true),
  });
  assert.equal(r.handled, true);
  assert.equal(clicked, 'sidebar-home');

  // 8. On home screen with nothing open -> returns false so Android exits cleanly
  r = runBack({});
  assert.equal(r.handled, false);
});
