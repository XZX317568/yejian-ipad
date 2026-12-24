/* ==========================================================================
   Sumi · 阅读器手势与物理交互引擎（reader-gestures.js）
   - 分页模式：真 1:1 跟手横向滑页 + 速度轻甩（Flick）翻页 + 边缘苹果级橡皮筋阻尼
   - 双指捏合：精准以双指中点为焦点缩放（指哪放哪不漂移）+ 放大态惯性滑行平移
   - 默认 0ms 瞬发单点翻页（零 220ms 等待延迟）；放大态双击一键回 1×
   - 条漫模式：1.0× 零干扰原生 60fps 纵滚 + 双指捏合 1.0×~3.5× 自由放大 + 复位胶囊
   ========================================================================== */

const ZOOM_ACTIVE = 1.05;
const MAX_PAGED_ZOOM = 4;
const MAX_WEBTOON_ZOOM = 3.5;

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function dist2(a, b) {
  return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
}

function mid2(a, b) {
  return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 };
}

/**
 * 纯函数：计算分页模式未放大时的水平跟手拖拽位移。
 * - 非边界：近 1:1 真实跟手（0.94 阻尼，上限 ±88% 屏宽）
 * - 首末页边界：克制橡皮筋阻尼（上限 54px）
 */
export function computeDragOffset(dx, viewportWidth, atBoundary) {
  if (!Number.isFinite(dx) || dx === 0) return 0;
  if (atBoundary) {
    return Math.sign(dx) * Math.min(54, Math.pow(Math.abs(dx), 0.72));
  }
  const limit = Math.max(120, (Number(viewportWidth) || 390) * 0.88);
  return clamp(dx * 0.94, -limit, limit);
}

/**
 * 纯函数：判定水平轻扫/拖拽松手后是否触发翻页。
 * 支持「长距离拖过阈值」和「短距离快速轻甩（flick）」。
 */
export function shouldCommitPageSwipe({ dx, dy, velocityX = 0, viewportWidth = 390 }) {
  const absX = Math.abs(dx || 0);
  const absY = Math.abs(dy || 0);
  if (absX < 22 || absX <= absY * 1.15) return false;
  const distThreshold = clamp((Number(viewportWidth) || 390) * 0.18, 48, 92);
  if (absX >= distThreshold) return true;
  if (Math.abs(velocityX || 0) >= 0.32 && absX >= 24) return true;
  return false;
}

/**
 * 纯函数：双指捏合缩放变换（严格以双指中点为焦点，防止放大时画面漂移）。
 */
export function computePinchTransform({
  startZoom,
  startPanX,
  startPanY,
  startMidX,
  startMidY,
  curMidX,
  curMidY,
  ratio,
  centerX,
  centerY,
  stageWidth,
  stageHeight,
  minZoom = 1,
  maxZoom = MAX_PAGED_ZOOM,
}) {
  const safeStartZoom = Math.max(1, Number(startZoom) || 1);
  const zoom = clamp(safeStartZoom * (Number(ratio) || 1), minZoom, maxZoom);
  if (zoom <= 1.02) {
    return { zoom: 1, panX: 0, panY: 0 };
  }
  const scaleFactor = zoom / safeStartZoom;
  // 双指起点相对画布中心的偏移
  const relStartX = startMidX - centerX;
  const relStartY = startMidY - centerY;
  const relCurX = curMidX - centerX;
  const relCurY = curMidY - centerY;

  let panX = relCurX - (relStartX - startPanX) * scaleFactor;
  let panY = relCurY - (relStartY - startPanY) * scaleFactor;

  const maxX = Math.max(0, (stageWidth * (zoom - 1)) / 2 + 40);
  const maxY = Math.max(0, (stageHeight * (zoom - 1)) / 2 + 40);
  panX = clamp(panX, -maxX, maxX);
  panY = clamp(panY, -maxY, maxY);

  return { zoom, panX, panY };
}

/**
 * 分页模式手势引擎：1:1 跟手滑页、速度轻甩、双指中点缩放、放大惯性平移、0ms 瞬发点按。
 * 返回清理函数 `destroy()`。
 */
export function attachPagedGestures(stage, ctx) {
  if (!stage) return () => {};
  const {
    session,
    root,
    isBoundaryDelta,
    applyCanvasTransform,
    resetZoom,
    stepPage,
    setHudVisible,
    closeAaIfOpen,
    resolveTapZoneAction,
    haptic,
    prefersReducedMotion,
  } = ctx;

  const pointers = new Map();
  let pinchStartDist = 0;
  let pinchStartZoom = 1;
  let pinchStartMidX = 0;
  let pinchStartMidY = 0;
  let pinchStartPanX = 0;
  let pinchStartPanY = 0;
  let dragStartX = 0;
  let dragStartY = 0;
  let panStartX = 0;
  let panStartY = 0;
  let moved = false;
  let gestureHadMultiTouch = false;
  let isHorizontalSwipe = false;
  let swipeDragOffset = 0;
  let singleTapTimer = null;
  let swipeCommitTimer = null;
  let momentumRaf = 0;
  let samples = []; // { x, y, t } for velocity calculation

  const cancelMomentum = () => {
    if (momentumRaf) {
      cancelAnimationFrame(momentumRaf);
      momentumRaf = 0;
    }
  };

  const clampPan = () => {
    const maxX = Math.max(0, (stage.clientWidth * (session.zoom - 1)) / 2 + 40);
    const maxY = Math.max(0, (stage.clientHeight * (session.zoom - 1)) / 2 + 40);
    session.panX = clamp(session.panX, -maxX, maxX);
    session.panY = clamp(session.panY, -maxY, maxY);
  };

  const recordSample = (x, y) => {
    const now = performance.now();
    samples.push({ x, y, t: now });
    while (samples.length > 6 || (samples.length > 2 && now - samples[0].t > 90)) {
      samples.shift();
    }
  };

  const getVelocity = () => {
    if (samples.length < 2) return { vx: 0, vy: 0 };
    const first = samples[0];
    const last = samples[samples.length - 1];
    const dt = Math.max(8, last.t - first.t);
    return {
      vx: (last.x - first.x) / dt,
      vy: (last.y - first.y) / dt,
    };
  };

  const startPanMomentum = (vx, vy) => {
    cancelMomentum();
    if (prefersReducedMotion?.() || session.zoom <= ZOOM_ACTIVE) return;
    if (Math.hypot(vx, vy) < 0.22) return;
    let curVx = clamp(vx, -2.4, 2.4);
    let curVy = clamp(vy, -2.4, 2.4);
    let lastTs = performance.now();

    const tick = (now) => {
      if (session.destroyed || session.zoom <= ZOOM_ACTIVE) {
        momentumRaf = 0;
        return;
      }
      const dt = Math.min(32, Math.max(4, now - lastTs));
      lastTs = now;
      const decay = Math.pow(0.92, dt / 16);
      curVx *= decay;
      curVy *= decay;
      if (Math.hypot(curVx, curVy) < 0.03) {
        momentumRaf = 0;
        return;
      }
      const prevX = session.panX;
      const prevY = session.panY;
      session.panX += curVx * dt;
      session.panY += curVy * dt;
      clampPan();
      if (Math.abs(session.panX - prevX) < 0.1 && Math.abs(session.panY - prevY) < 0.1) {
        momentumRaf = 0;
        return;
      }
      applyCanvasTransform(session, root, { animate: false });
      momentumRaf = requestAnimationFrame(tick);
    };
    momentumRaf = requestAnimationFrame(tick);
  };

  stage.onpointerdown = (e) => {
    if (session.loupe?.isActive() || session.edgeBrightness?.isActive()) return;
    if (e.target.closest('.translate-bubble')) return;
    if (swipeCommitTimer) return;
    cancelMomentum();
    if (session.autoRead?.isRunning()) {
      session.autoRead.notifyUserInteraction('user');
    }
    pointers.set(e.pointerId, e);
    try { stage.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }

    if (pointers.size === 1) {
      moved = false;
      gestureHadMultiTouch = false;
      isHorizontalSwipe = false;
      swipeDragOffset = 0;
      dragStartX = e.clientX;
      dragStartY = e.clientY;
      panStartX = session.panX;
      panStartY = session.panY;
      samples = [];
      recordSample(e.clientX, e.clientY);
      stage.classList.toggle('is-dragging', session.zoom > ZOOM_ACTIVE);
    } else if (pointers.size === 2) {
      gestureHadMultiTouch = true;
      isHorizontalSwipe = false;
      swipeDragOffset = 0;
      moved = true;
      const [a, b] = Array.from(pointers.values());
      const m = mid2(a, b);
      pinchStartDist = Math.max(10, dist2(a, b));
      pinchStartZoom = session.zoom;
      pinchStartMidX = m.x;
      pinchStartMidY = m.y;
      pinchStartPanX = session.panX;
      pinchStartPanY = session.panY;
    }
  };

  stage.onpointermove = (e) => {
    if (session.edgeBrightness?.isActive()) return;
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, e);

    if (pointers.size === 2) {
      const [a, b] = Array.from(pointers.values());
      const ratio = dist2(a, b) / pinchStartDist;
      const m = mid2(a, b);
      const rect = stage.getBoundingClientRect();
      const next = computePinchTransform({
        startZoom: pinchStartZoom,
        startPanX: pinchStartPanX,
        startPanY: pinchStartPanY,
        startMidX: pinchStartMidX,
        startMidY: pinchStartMidY,
        curMidX: m.x,
        curMidY: m.y,
        ratio,
        centerX: rect.left + rect.width / 2,
        centerY: rect.top + rect.height / 2,
        stageWidth: stage.clientWidth || rect.width,
        stageHeight: stage.clientHeight || rect.height,
        maxZoom: MAX_PAGED_ZOOM,
      });
      session.zoom = next.zoom;
      session.panX = next.panX;
      session.panY = next.panY;
      moved = true;
      applyCanvasTransform(session, root, { animate: false });
      return;
    }

    if (pointers.size === 1) {
      recordSample(e.clientX, e.clientY);
      const dx = e.clientX - dragStartX;
      const dy = e.clientY - dragStartY;
      if (Math.hypot(dx, dy) > 8) moved = true;

      if (session.zoom > ZOOM_ACTIVE) {
        session.panX = panStartX + dx;
        session.panY = panStartY + dy;
        clampPan();
        applyCanvasTransform(session, root, { animate: false });
        return;
      }

      if (!gestureHadMultiTouch && (isHorizontalSwipe || (Math.abs(dx) > 9 && Math.abs(dx) > Math.abs(dy) * 1.15))) {
        isHorizontalSwipe = true;
        const isRtl = session.prefs.direction === 'rtl';
        const delta = dx < 0 ? (isRtl ? -1 : 1) : (isRtl ? 1 : -1);
        const atBoundary = isBoundaryDelta(delta);
        swipeDragOffset = computeDragOffset(dx, stage.clientWidth || window.innerWidth, atBoundary);
        applyCanvasTransform(session, root, { animate: false, dragOffsetX: swipeDragOffset });
      }
    }
  };

  const endPointer = (e) => {
    if (!pointers.has(e.pointerId)) return;
    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;
    const wasSingle = pointers.size === 1;
    pointers.delete(e.pointerId);
    try { stage.releasePointerCapture?.(e.pointerId); } catch { /* ignore */ }

    if (!wasSingle) {
      if (pointers.size === 1) {
        const remaining = Array.from(pointers.values())[0];
        dragStartX = remaining.clientX;
        dragStartY = remaining.clientY;
        panStartX = session.panX;
        panStartY = session.panY;
        samples = [];
        recordSample(remaining.clientX, remaining.clientY);
      }
      return;
    }

    stage.classList.remove('is-dragging');

    if (gestureHadMultiTouch) {
      if (session.zoom <= ZOOM_ACTIVE) {
        resetZoom(session, root, { animate: true });
      }
      return;
    }

    // 放大状态下平移松手 -> 惯性滑行
    if (session.zoom > ZOOM_ACTIVE && moved) {
      const { vx, vy } = getVelocity();
      startPanMomentum(vx, vy);
      return;
    }

    // 未放大水平拖拽松手 -> 判定真滑页或弹性回弹
    if (session.zoom <= ZOOM_ACTIVE && isHorizontalSwipe) {
      isHorizontalSwipe = false;
      const { vx } = getVelocity();
      const vw = stage.clientWidth || window.innerWidth || 390;
      const shouldTurn = shouldCommitPageSwipe({ dx, dy, velocityX: vx, viewportWidth: vw });
      if (shouldTurn) {
        const isRtl = session.prefs.direction === 'rtl';
        const delta = dx < 0 ? (isRtl ? -1 : 1) : (isRtl ? 1 : -1);
        if (isBoundaryDelta(delta)) {
          applyCanvasTransform(session, root, { animate: true, dragOffsetX: 0 });
          stepPage(session, root, delta);
          return;
        }
        // 非边界：先让画布顺手滑出再秒切新页，形成 Apple Books 级跟手衔接感
        const canvas = root.querySelector('.reader-paged-canvas');
        if (canvas && !prefersReducedMotion?.()) {
          const exitX = Math.sign(dx) * Math.min(vw * 0.48, Math.abs(swipeDragOffset) + 120);
          canvas.classList.add('is-swipe-committing');
          canvas.style.transform = `translate3d(${exitX.toFixed(1)}px, 0, 0) scale(1)`;
          canvas.style.opacity = '0.28';
          swipeCommitTimer = setTimeout(() => {
            swipeCommitTimer = null;
            if (session.destroyed) return;
            stepPage(session, root, delta);
          }, 115);
        } else {
          stepPage(session, root, delta);
        }
      } else {
        applyCanvasTransform(session, root, { animate: true, dragOffsetX: 0 });
      }
      return;
    }

    if (moved || session.loupe?.isActive() || session.loupe?.wasJustUsed() || session.edgeBrightness?.isActive() || session.edgeBrightness?.wasJustUsed()) return;

    const instantTap = Boolean(session.proPrefs?.disableDoubleTapZoom);
    const now = Date.now();
    // 放大态始终允许双击快速回 1×；未放大态根据 instantTap 决定是否跳过等待
    const allowDoubleTap = session.zoom > ZOOM_ACTIVE || !instantTap;
    const isDoubleTap = allowDoubleTap
      && (now - session.lastTapAt < 280)
      && Math.hypot(e.clientX - session.lastTapX, e.clientY - session.lastTapY) < 34;
    session.lastTapAt = now;
    session.lastTapX = e.clientX;
    session.lastTapY = e.clientY;

    if (isDoubleTap) {
      if (singleTapTimer) {
        clearTimeout(singleTapTimer);
        singleTapTimer = null;
      }
      if (session.zoom > ZOOM_ACTIVE) {
        resetZoom(session, root, { animate: true });
      } else {
        const rect = stage.getBoundingClientRect();
        session.zoom = 2.2;
        session.panX = (rect.width / 2 - (e.clientX - rect.left)) * 0.9;
        session.panY = (rect.height / 2 - (e.clientY - rect.top)) * 0.9;
        clampPan();
        applyCanvasTransform(session, root, { animate: true });
      }
      haptic?.('light');
      return;
    }

    const tapX = e.clientX;
    const tapY = e.clientY;
    const rect = stage.getBoundingClientRect();
    const relX = (tapX - rect.left) / Math.max(1, rect.width);
    const relY = (tapY - rect.top) / Math.max(1, rect.height);

    const runSingleTap = () => {
      singleTapTimer = null;
      if (session.destroyed) return;
      if (closeAaIfOpen?.()) return;
      if (session.zoom > ZOOM_ACTIVE) {
        setHudVisible(session, root, !session.hudVisible);
        return;
      }
      const action = resolveTapZoneAction(relX, relY, session.tapZonePreset, session.prefs.direction === 'rtl');
      if (action === 'prev') {
        stepPage(session, root, -1);
      } else if (action === 'next') {
        stepPage(session, root, 1);
      } else {
        setHudVisible(session, root, !session.hudVisible);
      }
    };

    if (instantTap && session.zoom <= ZOOM_ACTIVE) {
      // 0ms 瞬发单点翻页！彻底消除 220ms 延迟感
      runSingleTap();
    } else {
      singleTapTimer = setTimeout(runSingleTap, 210);
    }
  };

  stage.onpointerup = endPointer;
  stage.onpointercancel = (e) => {
    pointers.delete(e.pointerId);
    stage.classList.remove('is-dragging');
    if (isHorizontalSwipe && session.zoom <= ZOOM_ACTIVE) {
      isHorizontalSwipe = false;
      applyCanvasTransform(session, root, { animate: true, dragOffsetX: 0 });
    }
  };

  return () => {
    cancelMomentum();
    if (singleTapTimer) clearTimeout(singleTapTimer);
    if (swipeCommitTimer) clearTimeout(swipeCommitTimer);
    stage.onpointerdown = null;
    stage.onpointermove = null;
    stage.onpointerup = null;
    stage.onpointercancel = null;
  };
}

/**
 * 条漫模式手势与缩放引擎：
 * - 1.0× 时完全不拦截浏览器原生 60fps 惯性纵滚
 * - 双指捏合可平滑放大 1.0× ~ 3.5×，单指可自由平移查看小字与细节
 * - 放大时顶部自动浮现「缩放复位」轻胶囊，双指缩回即自动还原
 */
export function attachWebtoonGestures(stage, ctx) {
  if (!stage) return () => {};
  const { session, root, setHudVisible, closeAaIfOpen, haptic } = ctx;
  const track = stage.querySelector('#reader-strip-track');
  if (!track) return () => {};

  let wtZoom = 1;
  let wtPanX = 0;
  let touchStartDist = 0;
  let touchStartZoom = 1;
  let touchStartPanX = 0;
  let touchStartMidX = 0;
  let touchStartScrollTop = 0;
  let touchStartFocalY = 0;
  let panStartX = 0;
  let panDragOriginX = 0;
  let isPinching = false;
  let isPanningX = false;
  let lastTouchMoved = false;

  const ensureResetPill = () => {
    let pill = root.querySelector('#reader-wt-zoom-pill');
    if (!pill) {
      pill = document.createElement('button');
      pill.type = 'button';
      pill.id = 'reader-wt-zoom-pill';
      pill.className = 'reader-wt-zoom-pill';
      pill.hidden = true;
      pill.setAttribute('aria-label', '还原条漫缩放');
      pill.addEventListener('pointerdown', (ev) => ev.stopPropagation());
      pill.addEventListener('click', (ev) => {
        ev.stopPropagation();
        resetWebtoonZoom(true);
        haptic?.('light');
      });
      root.appendChild(pill);
    }
    return pill;
  };

  const clampWtPanX = () => {
    const maxPan = Math.max(0, (track.clientWidth * (wtZoom - 1)) / 2 + 24);
    wtPanX = clamp(wtPanX, -maxPan, maxPan);
  };

  const applyWebtoonTransform = (animate = false) => {
    const pill = ensureResetPill();
    track.classList.toggle('is-wt-zoom-animating', animate);
    if (wtZoom <= 1.02) {
      wtZoom = 1;
      wtPanX = 0;
      track.style.transform = '';
      track.style.transformOrigin = '';
      stage.classList.remove('is-webtoon-zoomed');
      pill.hidden = true;
      return;
    }
    clampWtPanX();
    track.style.transformOrigin = 'center top';
    track.style.transform = `translate3d(${wtPanX.toFixed(1)}px, 0, 0) scale(${wtZoom.toFixed(3)})`;
    stage.classList.add('is-webtoon-zoomed');
    pill.textContent = `${wtZoom.toFixed(1)}× · 复位`;
    pill.hidden = false;
  };

  const resetWebtoonZoom = (animate = true) => {
    wtZoom = 1;
    wtPanX = 0;
    applyWebtoonTransform(animate);
  };

  const onTouchStart = (e) => {
    if (session.destroyed || session.prefs.direction !== 'webtoon') return;
    if (session.autoRead?.isRunning()) {
      session.autoRead.notifyUserInteraction('user');
    }
    if (e.touches.length === 2) {
      isPinching = true;
      isPanningX = false;
      lastTouchMoved = true;
      const [a, b] = [e.touches[0], e.touches[1]];
      touchStartDist = Math.max(10, dist2(a, b));
      touchStartZoom = wtZoom;
      touchStartPanX = wtPanX;
      touchStartMidX = (a.clientX + b.clientX) / 2;
      touchStartScrollTop = stage.scrollTop;
      const rect = stage.getBoundingClientRect();
      touchStartFocalY = (a.clientY + b.clientY) / 2 - rect.top;
    } else if (e.touches.length === 1 && wtZoom > ZOOM_ACTIVE) {
      isPanningX = true;
      panStartX = wtPanX;
      panDragOriginX = e.touches[0].clientX;
      lastTouchMoved = false;
    }
  };

  const onTouchMove = (e) => {
    if (session.destroyed || session.prefs.direction !== 'webtoon') return;
    if (isPinching && e.touches.length === 2) {
      e.preventDefault();
      const [a, b] = [e.touches[0], e.touches[1]];
      const ratio = dist2(a, b) / touchStartDist;
      const nextZoom = clamp(touchStartZoom * ratio, 1, MAX_WEBTOON_ZOOM);
      const midX = (a.clientX + b.clientX) / 2;
      const scaleChange = nextZoom / Math.max(1, touchStartZoom);
      wtZoom = nextZoom;
      wtPanX = touchStartPanX * scaleChange + (midX - touchStartMidX);
      applyWebtoonTransform(false);
      // 保持垂直缩放焦点的阅读位置
      const newScroll = (touchStartScrollTop + touchStartFocalY) * scaleChange - touchStartFocalY;
      stage.scrollTop = Math.max(0, Math.round(newScroll));
      return;
    }
    if (isPanningX && e.touches.length === 1 && wtZoom > ZOOM_ACTIVE) {
      const dx = e.touches[0].clientX - panDragOriginX;
      if (Math.abs(dx) > 6) lastTouchMoved = true;
      wtPanX = panStartX + dx;
      applyWebtoonTransform(false);
    }
  };

  const onTouchEnd = (e) => {
    if (e.touches.length < 2 && isPinching) {
      isPinching = false;
      if (wtZoom <= ZOOM_ACTIVE) resetWebtoonZoom(true);
    }
    if (e.touches.length === 0) {
      isPanningX = false;
    }
  };

  // 桌面端 Ctrl + 滚轮也可在条漫中平滑缩放
  const onWheel = (e) => {
    if (!e.ctrlKey || session.destroyed || session.prefs.direction !== 'webtoon') return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 0.89;
    const prevZoom = wtZoom;
    wtZoom = clamp(wtZoom * factor, 1, MAX_WEBTOON_ZOOM);
    if (wtZoom <= ZOOM_ACTIVE) {
      resetWebtoonZoom(true);
    } else {
      const ratio = wtZoom / prevZoom;
      wtPanX *= ratio;
      applyWebtoonTransform(false);
    }
  };

  stage.onpointerdown = (e) => {
    if (session.loupe?.isActive() || session.edgeBrightness?.isActive()) return;
    if (e.target.closest('.translate-bubble')) return;
    if (session.autoRead?.isRunning()) {
      session.autoRead.notifyUserInteraction('user');
    }
  };
  stage.onpointermove = null;
  stage.onpointerup = null;
  stage.onpointercancel = null;

  // 条漫单击：点击中部切换 HUD；放大时单点只切换 HUD；未放大态点击底缘/顶缘可顺滑翻屏
  stage.onclick = (e) => {
    if (lastTouchMoved) {
      lastTouchMoved = false;
      return;
    }
    if (session.loupe?.isActive() || session.loupe?.wasJustUsed() || session.edgeBrightness?.isActive() || session.edgeBrightness?.wasJustUsed()) return;
    if (e.target.closest('.translate-bubble, button, a')) return;
    if (closeAaIfOpen?.()) return;
    if (wtZoom > ZOOM_ACTIVE || session.hudVisible) {
      setHudVisible(session, root, !session.hudVisible);
      return;
    }
    const rect = stage.getBoundingClientRect();
    const relY = (e.clientY - rect.top) / Math.max(1, rect.height);
    if (relY >= 0.78) {
      stage.scrollBy({ top: Math.round(stage.clientHeight * 0.8), behavior: 'smooth' });
    } else if (relY <= 0.18) {
      stage.scrollBy({ top: -Math.round(stage.clientHeight * 0.8), behavior: 'smooth' });
    } else {
      setHudVisible(session, root, true);
    }
  };

  stage.addEventListener('touchstart', onTouchStart, { passive: true });
  stage.addEventListener('touchmove', onTouchMove, { passive: false });
  stage.addEventListener('touchend', onTouchEnd, { passive: true });
  stage.addEventListener('touchcancel', onTouchEnd, { passive: true });
  stage.addEventListener('wheel', onWheel, { passive: false });

  return () => {
    stage.removeEventListener('touchstart', onTouchStart);
    stage.removeEventListener('touchmove', onTouchMove);
    stage.removeEventListener('touchend', onTouchEnd);
    stage.removeEventListener('touchcancel', onTouchEnd);
    stage.removeEventListener('wheel', onWheel);
    stage.onpointerdown = null;
    stage.onclick = null;
    root.querySelector('#reader-wt-zoom-pill')?.remove();
    stage.classList.remove('is-webtoon-zoomed');
  };
}
