// node --test rust-reader/web-ui/tests/reader-gestures.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeDragOffset,
  shouldCommitPageSwipe,
  computePinchTransform,
} from '../js/views/reader-gestures.js';
import { DEFAULT_PRO_PREFS, normalizeProPrefs } from '../js/views/reader-ambient.js';

test('默认开启 0ms 瞬发翻页，且显式关闭时仍尊重用户选择', () => {
  assert.equal(DEFAULT_PRO_PREFS.disableDoubleTapZoom, true);
  assert.equal(normalizeProPrefs({}).disableDoubleTapZoom, true);
  assert.equal(normalizeProPrefs({ disableDoubleTapZoom: false }).disableDoubleTapZoom, false);
  assert.equal(normalizeProPrefs({ disableDoubleTapZoom: true }).disableDoubleTapZoom, true);
});

test('computeDragOffset 非边界提供真跟手大位移，边界启用克制橡皮筋阻尼', () => {
  // 划过 200px，非边界应接近 1:1（不再被锁死在 56px！）
  const free = computeDragOffset(-200, 390, false);
  assert.ok(free <= -180 && free >= -200, `expected near 1:1 drag, got ${free}`);

  // 划过 500px，受 88% 视口宽夹紧
  const clamped = computeDragOffset(500, 390, false);
  assert.ok(Math.abs(clamped - 390 * 0.88) < 1);

  // 首末页边界：克制阻尼 <= 54px
  const edge = computeDragOffset(300, 390, true);
  assert.ok(edge > 0 && edge <= 54, `expected damped edge <= 54, got ${edge}`);
});

test('shouldCommitPageSwipe 兼顾拖过阈值与短距离快速轻甩（flick）', () => {
  // 长距离慢拖超过阈值 -> 翻页
  assert.equal(shouldCommitPageSwipe({ dx: -80, dy: 8, velocityX: -0.05, viewportWidth: 390 }), true);
  // 短距离快速轻甩 -> 翻页
  assert.equal(shouldCommitPageSwipe({ dx: 32, dy: 5, velocityX: 0.55, viewportWidth: 820 }), true);
  // 短距离慢划 -> 回弹不翻页
  assert.equal(shouldCommitPageSwipe({ dx: 28, dy: 4, velocityX: 0.08, viewportWidth: 390 }), false);
  // 纵向滑动主导 -> 不误触横向翻页
  assert.equal(shouldCommitPageSwipe({ dx: 40, dy: 90, velocityX: 0.6, viewportWidth: 390 }), false);
});

test('computePinchTransform 以双指中点为焦点精准缩放不漂移', () => {
  // 画布中心 (200, 400)，双指在左上角 (100, 200) 放大 2 倍
  const res = computePinchTransform({
    startZoom: 1,
    startPanX: 0,
    startPanY: 0,
    startMidX: 100,
    startMidY: 200,
    curMidX: 100,
    curMidY: 200,
    ratio: 2,
    centerX: 200,
    centerY: 400,
    stageWidth: 400,
    stageHeight: 800,
  });
  assert.equal(res.zoom, 2);
  // 向右下方补偿 (+100, +200)，保证原 (100, 200) 处的点仍停在手指中点下！
  assert.equal(res.panX, 100);
  assert.equal(res.panY, 200);

  // 缩回 <= 1.02 时自动归零
  const reset = computePinchTransform({
    startZoom: 2,
    startPanX: 80,
    startPanY: 120,
    startMidX: 200,
    startMidY: 400,
    curMidX: 200,
    curMidY: 400,
    ratio: 0.5,
    centerX: 200,
    centerY: 400,
    stageWidth: 400,
    stageHeight: 800,
  });
  assert.deepEqual(reset, { zoom: 1, panX: 0, panY: 0 });
});
