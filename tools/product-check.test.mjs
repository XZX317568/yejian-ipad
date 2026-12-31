import test from 'node:test';
import assert from 'node:assert/strict';
import { board, check } from './product-check.mjs';

const text = board();
test('看板可解析；不能漏掉维度、出处或本地证据', () => {
  check(text);
  assert.throws(() => check(text.replace('| 阅读体验 |','| 离线能力 |')), /各出现一次/);
  assert.throws(() => check(text.replace(/\]\[\w+\]/, '][missing]')), /官方出处/);
  assert.throws(() => check(text + '\n[证据](not-a-file.md)'), /证据不存在/);
});
test('禁止凭空打分或把局部第二轮延长', () => {
  const row = /^(\| 阅读体验 \| )[^|]+/m;
  assert.throws(() => check(text.replace(row, '$1优秀 ')), /状态非法/);
  assert.throws(() => check(text.replace(row, '$1领先 ')), /同条件对照/);
  const parked = text.replace('## 阶段复盘','| 单图 | 2 | 推进 | 宿主 | 新样本 |\n\n## 阶段复盘');
  assert.throws(() => check(parked), /两轮未解决/);
});
test('开工要有收益，收尾要有前后对比与独立证据', () => {
  assert.throws(() => check(text.replace(/^- 用户收益：.*$/m,'')), /用户收益/);
  const active = text.split('## 阶段复盘')[0] + '## 阶段复盘\n\n## 竞品资料' + text.split('## 竞品资料')[1];
  check(active);
  assert.throws(() => check(active,true), /改前/);
  const fake = active.replace('## 阶段复盘','## 阶段复盘\n- 改前：[前](10-current-state-and-gaps.md#L1)\n- 改后：[后](10-current-state-and-gaps.md#L3)\n- 独立证伪：自己看过');
  assert.throws(() => check(fake,true), /独立证伪报告/);
  assert.throws(() => check(fake.replace('#L3)','#L1)'),true), /不同的文件或证据行/);
});
test('不能颠倒竞品、并列相反状态，或用规格索引冒充对照报告', () => {
  assert.throws(() => check(text.replace('对 Aidoku | 对 Mihon', '对 Mihon | 对 Aidoku')), /列序/);
  const row = /^(\| 阅读体验 \| )[^|]+/m;
  assert.throws(() => check(text.replace(row, '$1未验证 领先 ')), /状态非法/);
  assert.throws(() => check(text.replace(row, '$1领先 [对照](../../reports/../docs/spec/00-index.md#L1) ')), /同条件对照/);
});
test('只准一个主验收；同一根因换标题或重复写第一轮都拒绝', () => {
  assert.throws(() => check(text.replace('## 当前主验收','## 当前主验收\n- 阶段：另一个')), /重复：阶段/);
  const row = '| LOCAL-9 · 同一个问题 | 1 | 推进 | 书架 | 新样本 |\n';
  for (const extra of [row, row.replace('同一个问题','新题目'), row.replace('LOCAL-9','LOCAL-8')]) {
    assert.throws(() => check(text.replace('## 阶段复盘',row + extra + '## 阶段复盘')), /根因重复/);
  }
});
