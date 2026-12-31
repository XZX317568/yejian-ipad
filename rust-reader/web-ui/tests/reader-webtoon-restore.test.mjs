import assert from 'node:assert/strict';
import test from 'node:test';
import { createWebtoonRestore, confirmedResumeFraction } from '../js/views/reader-webtoon-restore.js';

function fixture(fraction = 0.625, limit = Infinity) {
  let top = 900, height = 555, current = true, scroll = 0, writes = 0;
  const stage = {
    get scrollTop() { return scroll; },
    set scrollTop(value) { scroll = Math.min(limit, value); writes++; },
  };
  const restore = createWebtoonRestore({ stage, fraction, geometry: () => ({ top, height }), isCurrent: () => current });
  return { stage, restore, change(t, h) { top = t; height = h; }, stale() { current = false; }, get writes() { return writes; } };
}

test('解码、前页迟到、占位缩高和零比例均按同一语义位置校正', () => {
  for (const fraction of [0, 0.137, 0.375, 0.625, 0.99]) {
    const f = fixture(fraction);
    f.restore.sync();
    for (const [top, height] of [[900, 1172], [1660, 1172], [720, 300], [0, 2000]]) {
      f.change(top, height); f.restore.sync();
      assert.equal(f.stage.scrollTop, top + height * fraction);
      assert.equal(f.restore.handlesScroll(), true);
    }
  }
});

test('原生锚定先发滚动也属于重排，不改语义；重复通知及亚像素噪声不反复写滚动', () => {
  const f = fixture(); f.restore.sync();
  f.change(1400, 1172); f.stage.scrollTop = 1800;
  assert.equal(f.restore.handlesScroll(), true);
  assert.equal(f.stage.scrollTop, 1400 + 1172 * 0.625);
  const writes = f.writes;
  for (let i = 0; i < 30; i++) { f.change(1400 + Number.EPSILON * i, 1172); f.restore.sync(); }
  assert.equal(f.writes, writes);
});

test('用户接管后解码/重排不拉回，也不吞掉紧接着的后续滚动', () => {
  const f = fixture(); f.restore.sync(); f.restore.release();
  f.stage.scrollTop = 77;
  f.change(1800, 1172); f.restore.sync();
  assert.equal(f.stage.scrollTop, 77);
  assert.equal(f.restore.handlesScroll(), false);
  f.stage.scrollTop = 99;
  assert.equal(f.restore.handlesScroll(), false);
  assert.equal(f.stage.scrollTop, 99);
});

test('没有重排的非恢复滚动也是新输入；旧会话及旧窗口回调失效', () => {
  const f = fixture(); f.restore.sync(); f.stage.scrollTop += 80;
  assert.equal(f.restore.handlesScroll(), false);
  f.change(1800, 1172); f.restore.sync();
  assert.notEqual(f.stage.scrollTop, 1800 + 1172 * 0.625);
  const old = fixture(); old.restore.sync(); old.stale(); old.change(1000, 2000);
  const before = old.stage.scrollTop; old.restore.sync();
  assert.equal(old.stage.scrollTop, before); assert.equal(old.restore.handlesScroll(), false);
});

test('位置边界按真实浏览器限位，不轮询纠偏；高度增长后重新计算', () => {
  const f = fixture(0.99, 1000); f.restore.sync();
  assert.equal(f.stage.scrollTop, 1000); assert.equal(f.restore.handlesScroll(), true);
  const writes = f.writes; f.restore.sync(); assert.equal(f.writes, writes);
  f.change(0, 400); f.restore.sync(); assert.equal(f.stage.scrollTop, 396);
});

test('同页确认需要原页数与可信索引，零不是缺值，改页或未知身份不借比例', () => {
  const pages = Array.from({ length: 5 }, (_, index) => ({ index }));
  const saved = { page: 2, count: 5, fraction: 0.625 };
  assert.equal(confirmedResumeFraction(saved, 2, pages), 0.625);
  assert.equal(confirmedResumeFraction({ ...saved, fraction: 0 }, 2, pages), 0);
  for (const chosen of [0, 1, 3, 4, -1, 5, 2.5]) assert.equal(confirmedResumeFraction(saved, chosen, pages), 0);
  for (const count of [0, 4, 6]) assert.equal(confirmedResumeFraction({ ...saved, count }, 2, pages), 0);
  pages[2].index = 9; assert.equal(confirmedResumeFraction(saved, 2, pages), 0);
});
