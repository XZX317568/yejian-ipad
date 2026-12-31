import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { api } from '../js/api.js';
import { bridge } from '../js/bridge.js';
import { groupUpdatePeriods } from '../js/views/updates.js';
import { resolveUiSystem, restoreUiSystem, setUiSystem, store, updateAppSettings } from '../js/state.js';
import { pickResumeBooks } from '../js/views/library-resume.js';

test('首页先呈现；非法偏好按原生壳恢复，手动选择优先', () => {
  assert.equal(store.route, 'home');
  assert.equal(store.previousRoute, 'home');
  assert.equal(resolveUiSystem(null, true), 'google');
  assert.equal(resolveUiSystem('bad', false), 'apple');
  assert.equal(resolveUiSystem('apple', true), 'apple');
  assert.equal(resolveUiSystem('google', false), 'google');
});

test('界面系统只保存在设备上；切纸张和临时夜读不会重置它', async t => {
  const prefs = new Map();
  const attrs = new Map();
  const calls = [];
  const original = { system: store.uiSystem, app: store.appSettings };
  const oldStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const oldDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    store.uiSystem = original.system;
    store.appSettings = original.app;
    for (const [key, old] of [['localStorage', oldStorage], ['document', oldDocument]]) {
      if (old) Object.defineProperty(globalThis, key, old);
      else delete globalThis[key];
    }
  });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: k => prefs.get(k), setItem: (k, v) => prefs.set(k, v)
  }});
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    documentElement: {setAttribute: (k, v) => attrs.set(k, v), removeAttribute: k => attrs.delete(k)},
    querySelector: () => null,
  }});
  t.mock.method(api, 'putAppSettings', async body => calls.push(body));
  store.uiSystem = 'apple';
  t.mock.method(bridge, 'getUiSystem', async () => 'google');
  const writes = t.mock.method(bridge, 'setUiSystem', async () => {});
  await restoreUiSystem();
  assert.equal(store.uiSystem, 'google');
  assert.equal(writes.mock.callCount(), 0);
  const pendingRestore = restoreUiSystem();
  setUiSystem('apple');
  await pendingRestore;
  assert.equal(store.uiSystem, 'apple');
  setUiSystem('google');
  assert.deepEqual(writes.mock.calls.map(c => c.arguments[0]), ['apple', 'google']);
  setUiSystem('anything');
  assert.equal(calls.length, 0);
  await updateAppSettings({ theme: 'soft_gray', night_override: true });
  assert.equal(attrs.get('data-ui-system'), 'google');
  assert.equal(attrs.get('data-theme'), 'soft_gray');
  assert.equal(attrs.get('data-night-override'), '1');
  await updateAppSettings({ night_override: false });
  assert.equal(attrs.get('data-theme'), 'soft_gray');
  assert.equal(JSON.parse(prefs.get('yejian_v6_ui_prefs')).uiSystem, 'google');
  assert.equal(calls.length, 2);
  for (const body of calls) assert.doesNotMatch(JSON.stringify(body), /ui[_-]?system|google/i);
});

test('续读只取三个有效在读项，不把标为未读或已移除的记录放上首页', () => {
  const books = Array.from({length: 7}, (_, i) => ({id: i, page_count: 20, current_page: 3, last_read_at: i + 1}));
  books[6].removed = true;
  books[5].explicitly_unread = true;
  books[4].completed = true;
  assert.deepEqual(pickResumeBooks(books).map(b => b.id), [3, 2, 1]);
});

test('追更按本地自然日分组，兼容秒和毫秒，缺时间单列，不改原数组', () => {
  const now = new Date(2026, 11, 29, 15);
  const date = d => new Date(2026, 11, d, 12).getTime();
  const rows = [{}, {updated_at: date(23)}, {updated_at: date(29)/1000}, {updated_at: date(22)}];
  assert.deepEqual(groupUpdatePeriods(rows, now).map(([label, items]) => [label, rows.indexOf(items[0])]),
    [['今天', 2], ['过去六天', 1], ['更早', 3], ['其他追更', 0]]);
});

test('两端只通过专用桥保存界面系统，旧壳仍可使用', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else delete globalThis.window;
  });
  const values = [];
  globalThis.window = { sumiNative: {
    getUiSystem() { return 'apple'; },
    setUiSystem(value) { values.push(value); },
  }};
  assert.equal(await bridge.getUiSystem(), 'apple');
  await bridge.setUiSystem('unrecognized');
  await bridge.setUiSystem('google');
  assert.deepEqual(values, ['google']);
  globalThis.window = { webkit: {messageHandlers: {yejianNative: {
    postMessage({action, params, callbackId}) {
      values.push([action, params]);
      window.__yejianNativeCallback(callbackId, true, {value: 'google'});
    }
  }}}};
  assert.equal(await bridge.getUiSystem(), 'google');
  await bridge.setUiSystem('apple');
  assert.deepEqual(values.slice(1), [['getUiSystem', {}], ['setUiSystem', {value: 'apple'}]]);
  globalThis.window = {sumiNative: {}};
  assert.equal(await bridge.getUiSystem(), null);
  await bridge.setUiSystem('apple');
});

test('详情页先显示章节，再显示个人书评', () => {
  const template = readFileSync(new URL('../js/views/detail.js', import.meta.url), 'utf8');
  assert.match(template, /id="detail-chapter-list"[\s\S]*id="detail-archive-slot"/);
});
