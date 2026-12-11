/* ==========================================================================
   页间 v6.9 · 阅读器左侧边缘滑动无级调光（Edge Brightness Swipe）
   - 舞台最左侧 36px 边缘带垂直拖动，实时调节独立画面暗度遮罩（35%~100%）
   - 持久化至 localStorage (`yejian_edge_brightness_v1`)
   - 顶部居中毛玻璃「亮度 XX%」微胶囊指示条（松手 900ms 后平滑淡出，支持双击复位）
   - 零破坏现有翻页拖拽、缩放平移、放大镜与单手热区
   ========================================================================== */

export const EDGE_BRIGHTNESS_STORAGE_KEY = 'yejian_edge_brightness_v1';
export const EDGE_BRIGHTNESS_MIN = 35;
export const EDGE_BRIGHTNESS_MAX = 100;
export const EDGE_BRIGHTNESS_DEFAULT = 100;
export const EDGE_ZONE_WIDTH_PX = 36;

const VERTICAL_ACTIVATE_PX = 8;
const PILL_HIDE_DELAY_MS = 900;
const JUST_USED_GUARD_MS = 360;

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

export function loadEdgeBrightness() {
  try {
    const raw = window.localStorage.getItem(EDGE_BRIGHTNESS_STORAGE_KEY);
    if (raw === null || raw === '') return EDGE_BRIGHTNESS_DEFAULT;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return EDGE_BRIGHTNESS_DEFAULT;
    return clamp(Math.round(parsed), EDGE_BRIGHTNESS_MIN, EDGE_BRIGHTNESS_MAX);
  } catch {
    return EDGE_BRIGHTNESS_DEFAULT;
  }
}

export function saveEdgeBrightness(value) {
  const normalized = clamp(Math.round(Number(value) || EDGE_BRIGHTNESS_DEFAULT), EDGE_BRIGHTNESS_MIN, EDGE_BRIGHTNESS_MAX);
  try {
    window.localStorage.setItem(EDGE_BRIGHTNESS_STORAGE_KEY, String(normalized));
  } catch {
    /* ignore storage errors */
  }
  return normalized;
}

function sunSvg() {
  return `<svg class="reader-edge-brightness-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>`;
}

/**
 * 挂载左侧边缘无级调光控制器
 * @param {object} opts
 * @param {HTMLElement} opts.root 阅读器根节点 (#reader-root)
 * @param {HTMLElement} opts.stage 阅读器舞台节点 (#reader-stage)
 * @param {() => boolean} [opts.isZoomed] 是否处于放大态
 * @param {() => boolean} [opts.isLoupeActive] 是否处于放大镜态
 * @param {() => boolean} [opts.isSelecting] 是否处于文本/框选态
 * @param {(brightness: number) => void} [opts.onChange] 亮度变化回调
 * @param {(kind: string) => void} [opts.onHaptic] 触觉反馈回调
 */
export function attachEdgeBrightness(opts = {}) {
  const {
    root,
    stage,
    isZoomed = () => false,
    isLoupeActive = () => false,
    isSelecting = () => false,
    onChange = null,
    onHaptic = null,
  } = opts;

  if (!root || !stage) {
    return {
      getBrightness: () => EDGE_BRIGHTNESS_DEFAULT,
      setBrightness: () => EDGE_BRIGHTNESS_DEFAULT,
      reset: () => EDGE_BRIGHTNESS_DEFAULT,
      isActive: () => false,
      wasJustUsed: () => false,
      destroy: () => {},
    };
  }

  let brightness = loadEdgeBrightness();
  let hideTimer = null;
  let justUsedUntil = 0;

  // 手势状态
  let pointerId = null;
  let pending = false;
  let active = false;
  let startX = 0;
  let startY = 0;
  let startBrightness = brightness;
  let stageHeight = 600;

  // 1. 独立画面暗度遮罩层
  const dimmer = document.createElement('div');
  dimmer.className = 'reader-edge-dimmer';
  dimmer.setAttribute('aria-hidden', 'true');
  root.appendChild(dimmer);

  // 2. 顶部居中毛玻璃「亮度 XX%」微胶囊指示条
  const pill = document.createElement('div');
  pill.className = 'reader-edge-brightness-pill';
  pill.setAttribute('role', 'status');
  pill.setAttribute('aria-live', 'polite');
  pill.setAttribute('title', '双击复位亮度至 100%');
  pill.innerHTML = `
    ${sunSvg()}
    <span class="reader-edge-brightness-text">亮度 ${brightness}%</span>
    <span class="reader-edge-brightness-bar" aria-hidden="true">
      <span class="reader-edge-brightness-fill"></span>
    </span>
  `;
  root.appendChild(pill);

  const textEl = pill.querySelector('.reader-edge-brightness-text');
  const fillEl = pill.querySelector('.reader-edge-brightness-fill');

  function applyVisual() {
    const dimAlpha = clamp((100 - brightness) / 100, 0, 0.65);
    dimmer.style.backgroundColor = dimAlpha > 0 ? `rgba(0, 0, 0, ${dimAlpha.toFixed(3)})` : 'rgba(0, 0, 0, 0)';
    if (textEl) textEl.textContent = `亮度 ${brightness}%`;
    if (fillEl) {
      const ratio = (brightness - EDGE_BRIGHTNESS_MIN) / (EDGE_BRIGHTNESS_MAX - EDGE_BRIGHTNESS_MIN);
      fillEl.style.transform = `scaleX(${clamp(ratio, 0, 1).toFixed(4)})`;
    }
    if (typeof onChange === 'function') {
      onChange(brightness);
    }
  }

  function showPill(autoHide = false) {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    pill.classList.add('is-visible');
    if (autoHide) {
      scheduleHidePill();
    }
  }

  function scheduleHidePill() {
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      hideTimer = null;
      pill.classList.remove('is-visible');
    }, PILL_HIDE_DELAY_MS);
  }

  function setBrightness(nextVal, { show = false, persist = true, autoHide = true } = {}) {
    const clamped = clamp(Math.round(Number(nextVal) || EDGE_BRIGHTNESS_DEFAULT), EDGE_BRIGHTNESS_MIN, EDGE_BRIGHTNESS_MAX);
    const changed = clamped !== brightness;
    brightness = clamped;
    if (persist) saveEdgeBrightness(brightness);
    applyVisual();
    if (show) showPill(autoHide);
    return { brightness, changed };
  }

  function reset({ show = true } = {}) {
    const prev = brightness;
    setBrightness(EDGE_BRIGHTNESS_DEFAULT, { show, persist: true, autoHide: true });
    if (prev !== EDGE_BRIGHTNESS_DEFAULT && typeof onHaptic === 'function') {
      onHaptic('light');
    }
    return brightness;
  }

  function shouldBlockStart(e) {
    if (e.isPrimary === false) return true;
    if (e.pointerType === 'mouse' && e.button !== 0) return true;
    if (isZoomed() || isLoupeActive() || isSelecting()) return true;
    if (e.target?.closest?.('.translate-bubble, .reader-topbar, .reader-bottombar, .reader-aa-popover, button, input, a')) {
      return true;
    }
    return false;
  }

  const onPointerDown = (e) => {
    if (shouldBlockStart(e)) return;
    const rect = stage.getBoundingClientRect();
    const offsetX = e.clientX - rect.left;
    if (offsetX < 0 || offsetX > EDGE_ZONE_WIDTH_PX) return;

    pointerId = e.pointerId;
    pending = true;
    active = false;
    startX = e.clientX;
    startY = e.clientY;
    startBrightness = brightness;
    stageHeight = Math.max(240, rect.height || window.innerHeight || 600);
  };

  const onPointerMove = (e) => {
    if (pointerId === null || e.pointerId !== pointerId) return;
    if (isZoomed() || isLoupeActive() || isSelecting()) {
      cancelGesture();
      return;
    }

    const dx = e.clientX - startX;
    const dy = e.clientY - startY;

    if (pending && !active) {
      // 水平位移优先，让给水平翻页手势
      if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.15) {
        pending = false;
        pointerId = null;
        return;
      }
      if (Math.abs(dy) >= VERTICAL_ACTIVATE_PX && Math.abs(dy) >= Math.abs(dx) * 1.25) {
        active = true;
        pending = false;
        justUsedUntil = Date.now() + JUST_USED_GUARD_MS;
        stage.classList.add('is-edge-dimming');
        if (typeof onHaptic === 'function') onHaptic('light');
      } else {
        return;
      }
    }

    if (!active) return;

    e.preventDefault();
    e.stopPropagation();

    const travelPx = clamp(stageHeight * 0.45, 200, 360);
    const deltaPct = Math.round((-dy / travelPx) * (EDGE_BRIGHTNESS_MAX - EDGE_BRIGHTNESS_MIN));
    const next = clamp(startBrightness + deltaPct, EDGE_BRIGHTNESS_MIN, EDGE_BRIGHTNESS_MAX);
    justUsedUntil = Date.now() + JUST_USED_GUARD_MS;

    if (next !== brightness) {
      brightness = next;
      applyVisual();
    }
    showPill(false);
  };

  function cancelGesture() {
    const wasActive = active;
    pointerId = null;
    pending = false;
    active = false;
    stage.classList.remove('is-edge-dimming');
    if (wasActive) {
      saveEdgeBrightness(brightness);
      justUsedUntil = Date.now() + JUST_USED_GUARD_MS;
      scheduleHidePill();
    }
  }

  const onPointerUp = (e) => {
    if (pointerId === null || e.pointerId !== pointerId) return;
    const wasActive = active;
    cancelGesture();
    if (wasActive) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const onPointerCancel = (e) => {
    if (pointerId === null || e.pointerId !== pointerId) return;
    cancelGesture();
  };

  const onPillDblClick = (e) => {
    e.stopPropagation();
    reset({ show: true });
  };

  const onPillClick = (e) => {
    e.stopPropagation();
  };

  // 使用 capture 阶段监听，确保在激活边缘调光时优先拦截，不干扰普通翻页与点击
  stage.addEventListener('pointerdown', onPointerDown, true);
  stage.addEventListener('pointermove', onPointerMove, { capture: true, passive: false });
  stage.addEventListener('pointerup', onPointerUp, true);
  stage.addEventListener('pointercancel', onPointerCancel, true);
  pill.addEventListener('dblclick', onPillDblClick);
  pill.addEventListener('click', onPillClick);

  // 初始化应用已保存亮度
  applyVisual();

  return {
    getBrightness: () => brightness,
    setBrightness: (val, options) => setBrightness(val, options).brightness,
    reset,
    isActive: () => active,
    wasJustUsed: () => Date.now() < justUsedUntil,
    destroy: () => {
      if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }
      stage.classList.remove('is-edge-dimming');
      stage.removeEventListener('pointerdown', onPointerDown, true);
      stage.removeEventListener('pointermove', onPointerMove, true);
      stage.removeEventListener('pointerup', onPointerUp, true);
      stage.removeEventListener('pointercancel', onPointerCancel, true);
      pill.removeEventListener('dblclick', onPillDblClick);
      pill.removeEventListener('click', onPillClick);
      dimmer.remove();
      pill.remove();
    },
  };
}
