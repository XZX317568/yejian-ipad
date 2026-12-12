/* ==========================================================================
   页间 v6.7 · Panels/Kindle 级高清放大镜（Loupe）+ Apple Books 级 ETA 预估
   - 168×168px 圆形毛玻璃边框高清放大镜，2.2x 实时放大
   - 纯 CSS background-image + background-position / background-size（零 Canvas 跨域、60fps）
   - 支持 HUD 开关按钮激活 & 长按画面 420ms 唤起，松手立即隐藏，不破坏缩放态与翻页
   - 平滑 EMA 翻页速度追踪，实时预估本话剩余阅读时间
   ========================================================================== */

const LOUPE_SIZE = 168;
const LOUPE_HALF = LOUPE_SIZE / 2;
const LOUPE_ZOOM = 2.2;
const LONG_PRESS_MS = 420;
const LONG_PRESS_MOVE_TOLERANCE = 10;
const LOUPE_OFFSET_Y = 108; // 触点上方偏移，避免手指遮挡视野

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

/**
 * Apple Books 级本话剩余时间 ETA 追踪器（EMA 平滑）
 */
export function createReadingEtaTracker({
  defaultSecPerPage = 18,
  alpha = 0.25,
  minSampleSec = 2,
  maxSampleSec = 180,
} = {}) {
  let secPerPage = defaultSecPerPage;
  let lastTurnAt = Date.now();
  let lastPage = null;

  return {
    recordPageChange(pageIdx) {
      const now = Date.now();
      if (lastPage !== null && pageIdx !== lastPage) {
        const dt = (now - lastTurnAt) / 1000;
        const pageDelta = Math.abs(pageIdx - lastPage);
        // 仅采纳单次正常翻页（1~2页）且耗时在合理区间内的样本
        if (pageDelta >= 1 && pageDelta <= 2 && dt >= minSampleSec && dt <= maxSampleSec) {
          const perPage = dt / pageDelta;
          secPerPage = alpha * perPage + (1 - alpha) * secPerPage;
        }
      }
      lastPage = pageIdx;
      lastTurnAt = now;
    },

    reset(initialPage = null) {
      lastPage = initialPage;
      lastTurnAt = Date.now();
    },

    getSecondsPerPage() {
      return secPerPage;
    },

    formatEta(remainingPages) {
      const rem = Math.max(0, Math.floor(Number(remainingPages) || 0));
      if (rem <= 0) return '本话末页';
      const mins = Math.max(1, Math.round((rem * secPerPage) / 60));
      return `约还需 ${mins} 分钟`;
    },
  };
}

/**
 * 在指定视口坐标下查找最上层的漫画图片元素
 */
function findMangaImageAt(stage, clientX, clientY) {
  if (!stage) return null;
  if (typeof document.elementsFromPoint === 'function') {
    const els = document.elementsFromPoint(clientX, clientY);
    for (const el of els) {
      if (el && el.classList && el.classList.contains('reader-page-img')) {
        return el;
      }
    }
  }
  const imgs = stage.querySelectorAll('.reader-page-img');
  for (const img of imgs) {
    const rect = img.getBoundingClientRect();
    if (
      rect.width > 0 &&
      rect.height > 0 &&
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom
    ) {
      return img;
    }
  }
  return null;
}

/**
 * Panels / Kindle 级高清放大镜控制器
 */
export function createLoupeController({
  getRoot,
  getStage,
  onStateChange = () => {},
  onHaptic = () => {},
} = {}) {
  let armed = false;           // HUD 开关是否处于开启态
  let longPressActive = false; // 是否由长按 420ms 临时唤起
  let lensVisible = false;
  let activePointerId = null;
  let longPressTimer = null;
  let pressStartX = 0;
  let pressStartY = 0;
  let activePointers = new Set();
  let lastDeactivatedAt = 0;

  let lensEl = null;
  let viewportEl = null;
  let rafId = 0;
  let pendingPoint = null;
  let destroyed = false;

  const ensureLensDom = () => {
    const root = getRoot?.();
    if (!root) return null;
    if (lensEl && root.contains(lensEl)) return lensEl;

    lensEl = document.createElement('div');
    lensEl.className = 'reader-loupe-lens';
    lensEl.id = 'reader-loupe-lens';
    lensEl.setAttribute('aria-hidden', 'true');
    lensEl.innerHTML = `
      <div class="reader-loupe-viewport"></div>
      <div class="reader-loupe-ring"></div>
      <div class="reader-loupe-crosshair"></div>
    `;
    viewportEl = lensEl.querySelector('.reader-loupe-viewport');
    root.appendChild(lensEl);
    return lensEl;
  };

  const clearLongPressTimer = () => {
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
  };

  const hideLens = () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    pendingPoint = null;
    lensVisible = false;
    if (lensEl) {
      lensEl.classList.remove('is-visible');
    }
  };

  const renderAtPoint = (clientX, clientY) => {
    const stage = getStage?.();
    const root = getRoot?.();
    if (!stage || !root) {
      hideLens();
      return;
    }

    const img = findMangaImageAt(stage, clientX, clientY);
    const src = img?.currentSrc || img?.src || '';
    if (!img || !src) {
      hideLens();
      return;
    }

    const rect = img.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) {
      hideLens();
      return;
    }

    const lens = ensureLensDom();
    if (!lens || !viewportEl) return;

    // 触点在图片渲染盒中的相对坐标
    const relX = clamp(clientX - rect.left, 0, rect.width);
    const relY = clamp(clientY - rect.top, 0, rect.height);

    const bgW = rect.width * LOUPE_ZOOM;
    const bgH = rect.height * LOUPE_ZOOM;
    const bgX = LOUPE_HALF - relX * LOUPE_ZOOM;
    const bgY = LOUPE_HALF - relY * LOUPE_ZOOM;

    const rootRect = root.getBoundingClientRect();
    const localX = clientX - rootRect.left;
    const localY = clientY - rootRect.top;

    // 默认浮现在触点上方偏移处；若靠近顶部边缘则自动翻到下方，确保 100% 落在视口内
    const margin = 12;
    let lensLeft = localX - LOUPE_HALF;
    let lensTop = localY - LOUPE_OFFSET_Y - LOUPE_HALF;
    if (lensTop < margin) {
      lensTop = localY + 42;
    }
    lensLeft = clamp(lensLeft, margin, Math.max(margin, rootRect.width - LOUPE_SIZE - margin));
    lensTop = clamp(lensTop, margin, Math.max(margin, rootRect.height - LOUPE_SIZE - margin));

    const safeUrl = src.replace(/"/g, '\\"');
    viewportEl.style.backgroundImage = `url("${safeUrl}")`;
    viewportEl.style.backgroundSize = `${bgW.toFixed(1)}px ${bgH.toFixed(1)}px`;
    viewportEl.style.backgroundPosition = `${bgX.toFixed(1)}px ${bgY.toFixed(1)}px`;
    viewportEl.style.filter = img.style.filter || '';

    lens.style.transform = `translate3d(${lensLeft.toFixed(1)}px, ${lensTop.toFixed(1)}px, 0)`;
    if (!lensVisible) {
      lensVisible = true;
      lens.classList.add('is-visible');
    }
  };

  const scheduleRender = (clientX, clientY) => {
    pendingPoint = { x: clientX, y: clientY };
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      if (destroyed || !pendingPoint) return;
      const pt = pendingPoint;
      pendingPoint = null;
      renderAtPoint(pt.x, pt.y);
    });
  };

  const setArmed = (nextArmed) => {
    const val = Boolean(nextArmed);
    if (armed === val) return;
    armed = val;
    const root = getRoot?.();
    if (root) {
      root.classList.toggle('is-loupe-armed', armed);
      // v7.5 U11 · 放大镜激活呼吸微光环（样式在 reader.css，reduced-motion 常亮）
      root.classList.toggle('is-loupe-glow', armed);
    }
    if (!armed) {
      longPressActive = false;
      activePointerId = null;
      clearLongPressTimer();
      hideLens();
    }
    onStateChange({ armed, active: armed || longPressActive });
  };

  const isInteractiveTarget = (target) => {
    if (!target || typeof target.closest !== 'function') return true;
    return Boolean(
      target.closest('.translate-bubble') ||
      target.closest('.reader-topbar') ||
      target.closest('.reader-bottombar') ||
      target.closest('.reader-popover') ||
      target.closest('.reader-chapter-end-card') ||
      target.closest('.reader-jumpback-pill') ||
      target.closest('.reader-autoread-bar')
    );
  };

  const onPointerDown = (e) => {
    if (destroyed) return;
    if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return;
    if (isInteractiveTarget(e.target)) return;

    activePointers.add(e.pointerId);
    // 多指触控（捏合缩放）时立即取消长按与放大镜
    if (activePointers.size > 1) {
      clearLongPressTimer();
      if (longPressActive) {
        longPressActive = false;
        activePointerId = null;
        hideLens();
        onStateChange({ armed, active: armed });
      }
      return;
    }

    pressStartX = e.clientX;
    pressStartY = e.clientY;

    if (armed) {
      activePointerId = e.pointerId;
      e.stopPropagation();
      scheduleRender(e.clientX, e.clientY);
      return;
    }

    // 未手动开启时，支持长按漫画画面 420ms 临时唤起
    const stage = getStage?.();
    const img = findMangaImageAt(stage, e.clientX, e.clientY);
    if (!img) return;

    clearLongPressTimer();
    const pid = e.pointerId;
    longPressTimer = setTimeout(() => {
      longPressTimer = null;
      if (destroyed || activePointers.size !== 1 || !activePointers.has(pid)) return;
      longPressActive = true;
      activePointerId = pid;
      onHaptic('light');
      onStateChange({ armed, active: true });
      scheduleRender(pressStartX, pressStartY);
    }, LONG_PRESS_MS);
  };

  const onPointerMove = (e) => {
    if (destroyed) return;

    if (armed) {
      // 桌面鼠标悬停或按住拖动均可实时跟手放大
      if (e.pointerType === 'mouse' || activePointerId === e.pointerId) {
        if (activePointerId === e.pointerId) {
          e.stopPropagation();
        }
        scheduleRender(e.clientX, e.clientY);
      }
      return;
    }

    if (longPressActive && activePointerId === e.pointerId) {
      e.stopPropagation();
      if (e.cancelable) e.preventDefault();
      scheduleRender(e.clientX, e.clientY);
      return;
    }

    if (longPressTimer && activePointers.has(e.pointerId)) {
      const dist = Math.hypot(e.clientX - pressStartX, e.clientY - pressStartY);
      if (dist > LONG_PRESS_MOVE_TOLERANCE) {
        clearLongPressTimer();
      }
    }
  };

  const finishPointer = (e) => {
    activePointers.delete(e.pointerId);
    clearLongPressTimer();

    if (longPressActive && activePointerId === e.pointerId) {
      e.stopPropagation();
      longPressActive = false;
      activePointerId = null;
      lastDeactivatedAt = Date.now();
      hideLens();
      onStateChange({ armed, active: armed });
      return;
    }

    if (armed && activePointerId === e.pointerId) {
      e.stopPropagation();
      activePointerId = null;
      lastDeactivatedAt = Date.now();
      hideLens();
    }
  };

  const onPointerLeave = (e) => {
    if (armed && e.pointerType === 'mouse' && activePointerId === null) {
      hideLens();
    }
  };

  const onContextMenu = (e) => {
    if (armed || longPressActive) {
      e.preventDefault();
    }
  };

  let boundStage = null;
  const attachToStage = (stage) => {
    if (boundStage === stage) return;
    if (boundStage) {
      boundStage.removeEventListener('pointerdown', onPointerDown, true);
      boundStage.removeEventListener('pointermove', onPointerMove, true);
      boundStage.removeEventListener('pointerup', finishPointer, true);
      boundStage.removeEventListener('pointercancel', finishPointer, true);
      boundStage.removeEventListener('pointerleave', onPointerLeave);
      boundStage.removeEventListener('contextmenu', onContextMenu);
    }
    boundStage = stage || null;
    if (boundStage) {
      // 使用捕获阶段，在放大镜激活时抢先消费指针事件，绝不破坏当前缩放态与翻页
      boundStage.addEventListener('pointerdown', onPointerDown, true);
      boundStage.addEventListener('pointermove', onPointerMove, true);
      boundStage.addEventListener('pointerup', finishPointer, true);
      boundStage.addEventListener('pointercancel', finishPointer, true);
      boundStage.addEventListener('pointerleave', onPointerLeave);
      boundStage.addEventListener('contextmenu', onContextMenu);
    }
  };

  return {
    attachToStage,
    toggle() {
      setArmed(!armed);
      return armed;
    },
    setArmed,
    close() {
      setArmed(false);
    },
    isArmed() {
      return armed;
    },
    isActive() {
      return armed || longPressActive;
    },
    wasJustUsed(withinMs = 260) {
      return Date.now() - lastDeactivatedAt < withinMs;
    },
    destroy() {
      destroyed = true;
      clearLongPressTimer();
      hideLens();
      attachToStage(null);
      if (lensEl) {
        lensEl.remove();
        lensEl = null;
        viewportEl = null;
      }
      const root = getRoot?.();
      if (root) {
        root.classList.remove('is-loupe-armed');
        root.classList.remove('is-loupe-glow');
      }
    },
  };
}
