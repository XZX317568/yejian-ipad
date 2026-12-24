/* ==========================================================================
   页间 v6.4 · 单手触控热区自定义 + 外接键盘/蓝牙翻页器全掌控 + 阅读心流上报
   - 3 套触控热区预设（标准 / 单手右手 / 单手左手），持久化到 localStorage
   - 1.6 秒轻透热区可视化预览（不阻塞触控）
   - 外接键盘 / 蓝牙翻页器全快捷键 + 克制的「键盘快捷键一览」轻弹窗
   - 阅读时长心流上报钩子（每 15 秒累加至 yejian_reading_flow_v1）
   ========================================================================== */

import { openModal, esc } from '../state.js';

const TAP_ZONE_STORAGE_KEY = 'yejian_reader_tap_zone_v1';
const READING_FLOW_STORAGE_KEY = 'yejian_reading_flow_v1';
const FLOW_TICK_MS = 15000;

export const DEFAULT_TAP_ZONE_PRESET = 'standard';

export const TAP_ZONE_PRESETS = [
  {
    id: 'standard',
    label: '标准',
    desc: '左 28% / 中 44% 菜单 / 右 28%，自动跟随日漫 RTL / 美漫 LTR',
  },
  {
    id: 'one_hand_right',
    label: '单手右手',
    desc: '顶部 22% 唤起菜单，下半区右/中下一页、左边缘上一页',
  },
  {
    id: 'one_hand_left',
    label: '单手左手',
    desc: '顶部 22% 唤起菜单，下半区左/中下一页、右边缘上一页',
  },
];

const VALID_PRESET_IDS = new Set(TAP_ZONE_PRESETS.map((p) => p.id));

export function normalizeTapZonePreset(raw) {
  const id = String(raw || '').trim();
  return VALID_PRESET_IDS.has(id) ? id : DEFAULT_TAP_ZONE_PRESET;
}

export function loadTapZonePreset() {
  try {
    return normalizeTapZonePreset(localStorage.getItem(TAP_ZONE_STORAGE_KEY));
  } catch {
    return DEFAULT_TAP_ZONE_PRESET;
  }
}

export function saveTapZonePreset(preset) {
  const normalized = normalizeTapZonePreset(preset);
  try {
    localStorage.setItem(TAP_ZONE_STORAGE_KEY, normalized);
  } catch {
    // 静默忽略隐私模式或配额限制
  }
  return normalized;
}

/**
 * 统一触控热区命中解析
 * @param {number} normX 0..1 归一化横坐标
 * @param {number} normY 0..1 归一化纵坐标
 * @param {'standard'|'one_hand_right'|'one_hand_left'} preset 热区预设
 * @param {boolean} isRtl 是否日漫从右向左阅读
 * @returns {'prev'|'next'|'hud'}
 */
export function resolveTapZoneAction(normX, normY, preset = DEFAULT_TAP_ZONE_PRESET, isRtl = true) {
  const x = Math.max(0, Math.min(1, Number(normX) || 0));
  const y = Math.max(0, Math.min(1, Number(normY) || 0));
  const mode = normalizeTapZonePreset(preset);

  if (mode === 'one_hand_right') {
    if (y < 0.22) return 'hud';
    return x < 0.26 ? 'prev' : 'next';
  }

  if (mode === 'one_hand_left') {
    if (y < 0.22) return 'hud';
    return x > 0.74 ? 'prev' : 'next';
  }

  // standard：左 28% / 中 44% 唤起 HUD / 右 28%
  if (x < 0.28) return isRtl ? 'next' : 'prev';
  if (x > 0.72) return isRtl ? 'prev' : 'next';
  return 'hud';
}

let previewHideTimer = null;
let previewRemoveTimer = null;

/**
 * 在阅读器画布上展示 1.6 秒轻透热区可视化预览
 */
export function showTapZonePreview(root, preset = DEFAULT_TAP_ZONE_PRESET, isRtl = true, durationMs = 1600) {
  if (!root) return;
  if (previewHideTimer) {
    clearTimeout(previewHideTimer);
    previewHideTimer = null;
  }
  if (previewRemoveTimer) {
    clearTimeout(previewRemoveTimer);
    previewRemoveTimer = null;
  }

  root.querySelector('.reader-tap-preview')?.remove();

  const mode = normalizeTapZonePreset(preset);
  const el = document.createElement('div');
  el.className = `reader-tap-preview is-${mode}`;
  el.setAttribute('aria-hidden', 'true');

  if (mode === 'standard') {
    const leftLabel = isRtl ? '下一页' : '上一页';
    const rightLabel = isRtl ? '上一页' : '下一页';
    el.innerHTML = `
      <div class="tap-zone-cell tap-zone-side tap-zone-left"><span>${leftLabel}</span></div>
      <div class="tap-zone-cell tap-zone-hud"><span>菜单 / HUD</span></div>
      <div class="tap-zone-cell tap-zone-side tap-zone-right"><span>${rightLabel}</span></div>
    `;
  } else if (mode === 'one_hand_right') {
    el.innerHTML = `
      <div class="tap-zone-cell tap-zone-top tap-zone-hud"><span>菜单 / HUD</span></div>
      <div class="tap-zone-lower">
        <div class="tap-zone-cell tap-zone-side tap-zone-edge"><span>上一页</span></div>
        <div class="tap-zone-cell tap-zone-main"><span>下一页</span></div>
      </div>
    `;
  } else {
    el.innerHTML = `
      <div class="tap-zone-cell tap-zone-top tap-zone-hud"><span>菜单 / HUD</span></div>
      <div class="tap-zone-lower">
        <div class="tap-zone-cell tap-zone-main"><span>下一页</span></div>
        <div class="tap-zone-cell tap-zone-side tap-zone-edge"><span>上一页</span></div>
      </div>
    `;
  }

  root.appendChild(el);

  const fadeStart = Math.max(400, durationMs - 260);
  previewHideTimer = setTimeout(() => {
    previewHideTimer = null;
    el.classList.add('is-fading');
    previewRemoveTimer = setTimeout(() => {
      previewRemoveTimer = null;
      el.remove();
    }, 280);
  }, fadeStart);
}

/* ── 阅读时长心流上报钩子（与 library-flow 共享标准格式） ── */

function getLocalDateKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function readReadingFlowStore() {
  try {
    const raw = localStorage.getItem(READING_FLOW_STORAGE_KEY);
    if (!raw) return { daily: {}, chaptersFinished: 0 };
    const parsed = JSON.parse(raw);
    const daily = parsed && typeof parsed.daily === 'object' && parsed.daily !== null ? parsed.daily : {};
    const chaptersFinished = Math.max(0, Number(parsed?.chaptersFinished) || 0);
    return { daily: { ...daily }, chaptersFinished };
  } catch {
    return { daily: {}, chaptersFinished: 0 };
  }
}

function writeReadingFlowStore(data) {
  try {
    localStorage.setItem(READING_FLOW_STORAGE_KEY, JSON.stringify({
      daily: data.daily || {},
      chaptersFinished: Math.max(0, Number(data.chaptersFinished) || 0),
    }));
  } catch {
    // 静默容错
  }
}

export function startReadingFlowTracker({ isActive } = {}) {
  let stopped = false;
  let chapterRecorded = false;

  const timer = setInterval(() => {
    if (stopped) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (typeof isActive === 'function' && !isActive()) return;

    const flow = readReadingFlowStore();
    const today = getLocalDateKey();
    const prev = Math.max(0, Number(flow.daily[today]) || 0);
    flow.daily[today] = prev + Math.round(FLOW_TICK_MS / 1000);
    writeReadingFlowStore(flow);
  }, FLOW_TICK_MS);

  return {
    recordChapterFinished() {
      if (stopped || chapterRecorded) return;
      chapterRecorded = true;
      const flow = readReadingFlowStore();
      flow.chaptersFinished = Math.max(0, Number(flow.chaptersFinished) || 0) + 1;
      writeReadingFlowStore(flow);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
  };
}

/* ── 外接键盘 / 蓝牙翻页器全快捷键与轻弹窗 ── */

const SHORTCUT_GROUPS = [
  {
    title: '翻页与蓝牙翻页器',
    items: [
      { keys: ['←', '→'], desc: '上一页 / 下一页（跟随 RTL / LTR）' },
      { keys: ['PageDown', 'Space'], desc: '下一页 / 条漫向下滚屏' },
      { keys: ['PageUp', 'Shift + Space'], desc: '上一页 / 条漫向上滚屏' },
    ],
  },
  {
    title: '缩放与沉浸视图',
    items: [
      { keys: ['+'], desc: '放大当前页' },
      { keys: ['-'], desc: '缩小当前页' },
      { keys: ['0'], desc: '重置缩放到 100%' },
      { keys: ['F'], desc: '显示 / 隐藏菜单 HUD' },
    ],
  },
  {
    title: '工具与导航',
    items: [
      { keys: ['G'], desc: '打开页面缩略图' },
      { keys: ['T'], desc: '切换原文 / 译文 / 双语叠层' },
      { keys: ['B'], desc: '打开书签与摘录（本地书库）' },
      { keys: ['?'], desc: '打开此快捷键一览' },
      { keys: ['Esc'], desc: '关闭浮层或退出阅读器' },
    ],
  },
];

export function openShortcutsModal() {
  openModal({
    title: '键盘与翻页器快捷键',
    bodyHtml: `
      <div class="shortcuts-grid">
        ${SHORTCUT_GROUPS.map((group) => `
          <div class="shortcut-group">
            <div class="shortcut-group-title">${esc(group.title)}</div>
            <div class="shortcut-list">
              ${group.items.map((item) => `
                <div class="shortcut-row">
                  <span class="shortcut-desc">${esc(item.desc)}</span>
                  <span class="shortcut-keys">
                    ${item.keys.map((k) => `<kbd class="shortcut-kbd">${esc(k)}</kbd>`).join('')}
                  </span>
                </div>
              `).join('')}
            </div>
          </div>
        `).join('')}
      </div>
    `,
  });
}

/**
 * 统一处理阅读器键盘与蓝牙翻页器事件
 * @returns {boolean} 是否已消费该事件
 */
export function handleReaderKeyDown(e, ctx) {
  if (!ctx) return false;
  const key = e.key;

  if (key === 'Escape') {
    e.preventDefault();
    ctx.onEscape?.();
    return true;
  }

  if (key === 'ArrowLeft') {
    e.preventDefault();
    ctx.stepPage?.(ctx.isRtl ? 1 : -1);
    return true;
  }

  if (key === 'ArrowRight') {
    e.preventDefault();
    ctx.stepPage?.(ctx.isRtl ? -1 : 1);
    return true;
  }

  if (key === 'PageDown') {
    e.preventDefault();
    ctx.stepPage?.(1);
    return true;
  }

  if (key === 'PageUp') {
    e.preventDefault();
    ctx.stepPage?.(-1);
    return true;
  }

  if (key === ' ') {
    e.preventDefault();
    ctx.stepPage?.(e.shiftKey ? -1 : 1);
    return true;
  }

  if (key === '+' || key === '=') {
    e.preventDefault();
    ctx.zoomBy?.(0.35);
    return true;
  }

  if (key === '-' || key === '_') {
    e.preventDefault();
    ctx.zoomBy?.(-0.35);
    return true;
  }

  if (key === '0') {
    e.preventDefault();
    ctx.resetZoom?.();
    return true;
  }

  if (key === 'f' || key === 'F') {
    e.preventDefault();
    ctx.toggleHud?.();
    return true;
  }

  if (key === '?' || (e.shiftKey && key === '/')) {
    e.preventDefault();
    openShortcutsModal();
    return true;
  }

  if (key === 'g' || key === 'G') {
    e.preventDefault();
    ctx.openThumbs?.();
    return true;
  }

  if (key === 't' || key === 'T') {
    e.preventDefault();
    ctx.cycleTranslate?.();
    return true;
  }

  if ((key === 'b' || key === 'B') && !ctx.online) {
    e.preventDefault();
    ctx.openBookmarks?.();
    return true;
  }

  return false;
}

/**
 * 统一处理 Android 原生实体音量键翻页事件（sumi-volume-page）
 * @returns {boolean} 是否已消费该事件
 */
export function handleReaderVolumePage(e, ctx) {
  if (!ctx) return false;
  const delta = Number(e?.detail?.delta);
  if (delta !== 1 && delta !== -1) return false;
  ctx.stepPage?.(delta);
  return true;
}
