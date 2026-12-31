import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { api } from '../js/api.js';
import { createSearch } from '../js/views/folio-search.js';
import { renderFolioDiscover } from '../js/views/folio-discover.js';

const secret = 'https://private.invalid/?key=hidden';
const report = (id, error = null) => ({ results: [{
  source_id: id, elapsed_ms: 42, error,
  entries: [{ key: id, title: '海', authors: ['风'] }],
}] });

test('慢源未结束时可单独重试；同源不重复，全部请求共享四个并发位', async () => {
  const calls = [], gates = [];
  let peak = 0, busy = 0;
  const session = createSearch('海', Array.from('abcdef', id => ({ id })), {
    async globalSearch({ independent, source_ids }, { silent }) {
      const [id] = source_ids;
      calls.push([id, independent, silent, source_ids.length]);
      peak = Math.max(peak, ++busy);
      await new Promise(resolve => gates.push(resolve));
      busy--;
      return report(id, id === 'a' && calls.length < 7 ? { kind: 'auth', message: secret } : null);
    },
  });
  const opts = { onUpdate() {} };
  const initial = session.run(opts);
  gates[0]();
  await tick();
  assert.equal(session.snapshot().rows[0].error, '需要登录');
  const retry = () => session.run({ ...opts, retry: true, index: 0 });
  const retries = [retry(), retry()];
  gates[1](); gates[2]();
  await tick();
  assert.equal(peak, 4);
  assert.deepEqual(calls, Array.from('abcdefa', id => [id, true, true, 1]));
  gates.forEach(release => release());
  await Promise.all([initial, ...retries]);
  const state = session.snapshot();
  assert.deepEqual([state.done, state.failed, state.groups[0].candidates.length], [6, 0, 6]);
});

test('语言与复选范围共同生效；部分失败、恢复页面、单源与批量重试保留成功版本且不显示地址', async t => {
  const sources = [
    { id: 'a', name: '北', lang: 'zh_CN' }, { id: 'b', name: secret, lang: 'zh-Hans' },
    { id: 'c', name: '西', lang: 'ja' }, { id: 'd', name: '东', lang: 'zh-cn' },
    { id: 'e', name: '南', lang: 'zh-cn' }, { id: 'f', enabled: false, lang: 'zh-cn' },
  ];
  const calls = [];
  t.mock.method(api, 'globalSearch', async ({ source_ids: [id] }) => {
    const first = !calls.includes(id);
    calls.push(id);
    if (first && id === 'b') return report(id, { kind: 'rate_limit', message: secret, action_url: secret });
    if (first && id === 'd') throw Error(secret);
    return report(id);
  });
  const nodes = {};
  const root = { querySelector: key => nodes[key] ||= {} };
  const mount = () => renderFolioDiscover({ firstElementChild: root }, { sources: () => sources });
  const click = dataset => root.onclick({ target: { closest: () => ({ dataset }) } });
  await mount();
  assert.doesNotMatch(root.innerHTML, /private|https/);
  await click({ fd: 'none' });
  assert.equal(nodes['.fd-search button'].disabled, true);
  await click({ fd: 'all' });
  root.onchange({ target: { dataset: { choice: '4' }, checked: false } });
  const select = root.querySelector('.fd-language');
  select.value = '简体中文';
  root.onchange({ target: select });
  assert.doesNotMatch(nodes['.fd-choices'].innerHTML, /西|private/);
  assert.match(nodes['.fd-scope summary'].textContent, /3 个来源/);
  nodes.input.value = '海';
  nodes.form.onsubmit({ preventDefault() {} });
  await tick();
  assert.deepEqual(calls, ['a', 'b', 'd']);
  assert.match(nodes['.fd-books'].innerHTML, /海/);
  assert.match(nodes['.fd-outcomes'].innerHTML, /请求过于频繁 · 42 ms/);
  assert.match(nodes['.fd-outcomes'].innerHTML, /连接失败/);
  assert.doesNotMatch(nodes['.fd-outcomes'].innerHTML, /private|hidden|https/);
  await mount();
  assert.match(nodes['.fd-scope summary'].textContent, /简体中文 · 3 个来源/);
  const retry = click({ retrySource: '1' });
  assert.match(nodes['.fd-books'].innerHTML, /海/);
  await retry;
  assert.match(nodes['.fd-books'].innerHTML, /2 个版本/);
  assert.match(nodes['.fd-status'].textContent, /1 个失败/);
  await click({ fd: 'retry' });
  assert.deepEqual(calls, ['a', 'b', 'd', 'b', 'd']);
  assert.match(nodes['.fd-books'].innerHTML, /3 个版本/);
  assert.match(nodes['.fd-report summary'].textContent, /3 个成功/);
});
