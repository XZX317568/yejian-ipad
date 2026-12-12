/* ==========================================================================
   页间 v7.5 · U1 运动物理引擎（零依赖 · <240 行）
   手写 rAF 弹簧 / FLIP 液态胶囊 / 错峰入场 / 粒子迸发 / 主题柔纱 / Sheet 拖拽
   硬约束：transform/opacity only 60fps · reduced-motion 全回退
   （去位移过冲粒子，保留 opacity/color 语义）· 零框架零 CDN
   ========================================================================== */

import { bridge } from './bridge.js';

/** 单一事实来源：用户是否要求减弱动态效果 */
export function prefersReducedMotion() {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/** 触觉反馈（安全委托既有 bridge，非 iOS 静默降级） */
export function haptic(style = 'light') {
  try {
    bridge.haptic(style);
  } catch { /* 原生桥不可用，静默 */ }
}

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const easeOutExpo = (t) => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t));
const easeOutBezier = 'cubic-bezier(0.16, 1, 0.3, 1)';

/** 真实 rAF 阻尼弹簧积分器（半隐式欧拉）——CSS 做不到的连续物理。 */
export function springTo(from, to, opts = {}, onUpdate, onDone) {
  if (prefersReducedMotion()) {
    onUpdate?.(to);
    onDone?.();
    return { cancel() {} };
  }
  const stiffness = Number(opts.stiffness) || 240;
  const damping = Number(opts.damping) || 22;
  const target = Number(to) || 0;
  let x = Number(from) || 0, v = Number(opts.velocity) || 0, last = 0, raf = 0, dead = false;
  const step = (now) => {
    if (dead) return;
    const dt = Math.min(0.032, last ? (now - last) / 1000 : 1 / 120);
    last = now;
    v += (-stiffness * (x - target) - damping * v) * dt;
    x += v * dt;
    onUpdate?.(x);
    if (Math.abs(v) < 0.02 && Math.abs(x - target) < 0.15) {
      onUpdate?.(target);
      onDone?.();
      return;
    }
    raf = requestAnimationFrame(step);
  };
  raf = requestAnimationFrame(step);
  return { cancel() { dead = true; cancelAnimationFrame(raf); } };
}

/** 错峰入场：主卡片上滑淡入，最多前 maxItems 个参与；WAAPI 结束自动归还样式。 */
export function staggerIn(container, selector, { dy = 12, step = 28, maxItems = 12, duration = 260 } = {}) {
  if (!container || prefersReducedMotion()) return;
  Array.from(container.querySelectorAll(selector)).slice(0, maxItems).forEach((el, i) => {
    if (!(el instanceof Element) || typeof el.animate !== 'function') return;
    try {
      el.animate(
        [{ opacity: 0, transform: `translateY(${dy}px)` }, { opacity: 1, transform: 'translateY(0px)' }],
        { duration, delay: 40 + i * step, easing: easeOutBezier, fill: 'backwards' },
      );
    } catch { /* 动画失败无碍功能 */ }
  });
}

/* ── FLIP 液态胶囊（U2 导航 / U13b 分段共用同一套液态语言） ── */

const pillStates = new WeakMap();

/**
 * pill 以液态形变滑向 targetEl：FLIP 位移 + 中段沿行进方向拉伸、垂直收缩，到位回弹。
 * 状态存容器 WeakMap——innerHTML 重建后仍能衔接上次位置连贯滑行。
 * fixedCross：细条类指示器（侧栏 3px bar）交叉轴尺寸/位置由 CSS 全权决定。
 */
export function morphPill(container, pillSelector, targetEl, { orientation = 'horizontal', stretch = 1.12, fixedCross = false } = {}) {
  if (!container || !targetEl) return null;
  const cls = String(pillSelector || '').replace(/^\./, '');
  if (!cls) return null;
  const horizontal = orientation !== 'vertical';

  let pill = container.querySelector(pillSelector);
  if (!pill) {
    pill = document.createElement('div');
    pill.className = cls;
    pill.setAttribute('aria-hidden', 'true');
    container.insertBefore(pill, container.firstChild);
  }

  const c = container.getBoundingClientRect();
  const t = targetEl.getBoundingClientRect();
  if (t.width === 0 || t.height === 0) return pill; // 目标隐藏（横竖屏切换）时保持原位
  const tPos = horizontal ? t.left - c.left : t.top - c.top;
  const tLen = horizontal ? t.width : t.height;

  // 只布置尺寸与交叉轴，主位移全交给 transform（GPU 友好，绝不触发布局）
  if (!fixedCross) {
    pill.style[horizontal ? 'height' : 'width'] = `${horizontal ? t.height : t.width}px`;
    pill.style[horizontal ? 'top' : 'left'] = `${horizontal ? t.top - c.top : t.left - c.left}px`;
  }
  pill.style[horizontal ? 'width' : 'height'] = `${tLen}px`;

  const snap = () => {
    pill.style.transform = horizontal ? `translate(${tPos}px, 0px)` : `translate(0px, ${tPos}px)`;
  };
  const state = pillStates.get(container) || {};
  if (state.raf) cancelAnimationFrame(state.raf);
  state.raf = 0;
  if (!state.active || state.pos === undefined || prefersReducedMotion()) {
    snap(); // 首次 / reduced-motion：瞬移到目标
    pillStates.set(container, { active: true, pos: tPos, len: tLen, curPos: tPos, curLen: tLen });
    return pill;
  }

  // v7.6 · 中断安全起点：绝不从上一次动画的「目标终值」起跳。
  // innerHTML 重建/连续点击打断在途动画时，上一粒 pill 往往只飞到半途——
  // 此时必须以其「当时的实时视觉位置」为起点，否则表现为瞬移回终点再出发（假死）。
  // 优先取 state.curPos（上一动画逐帧记录的真实插值），缺失时回退实测当前 pill 的实时矩形。
  let fromPos = Number.isFinite(state.curPos) ? state.curPos : state.pos;
  let fromLen = Number.isFinite(state.curLen) ? state.curLen : state.len;
  if ((!Number.isFinite(fromPos) || !Number.isFinite(fromLen)) && pill.isConnected) {
    try {
      const pr = pill.getBoundingClientRect();
      if (pr.width > 0 && pr.height > 0) {
        if (horizontal) {
          if (!Number.isFinite(fromPos)) fromPos = pr.left - c.left;
          if (!Number.isFinite(fromLen)) fromLen = pr.width;
        } else {
          if (!Number.isFinite(fromPos)) fromPos = pr.top - c.top;
          if (!Number.isFinite(fromLen)) fromLen = pr.height;
        }
      }
    } catch { /* 测量失败退回 state.pos */ }
  }
  if (!Number.isFinite(fromPos)) fromPos = tPos;
  if (!Number.isFinite(fromLen)) fromLen = tLen;

  if (Math.abs(fromPos - tPos) < 0.5 && Math.abs(fromLen - tLen) < 0.5) {
    snap();
    state.pos = tPos;
    state.len = tLen;
    state.curPos = tPos;
    state.curLen = tLen;
    state.active = true;
    pillStates.set(container, state);
    return pill;
  }
  const start = performance.now();
  const frame = (now) => {
    const k = clamp01((now - start) / 300);
    const e = easeOutExpo(k);
    const pos = fromPos + (tPos - fromPos) * e;
    const len = fromLen + (tLen - fromLen) * e;
    const scaleLen = len / tLen;
    const liquid = 1 + (stretch - 1) * Math.sin(Math.PI * k); // sin 包络天然起落
    const shrink = 1 / Math.sqrt(liquid);
    const sx = horizontal ? scaleLen * liquid : shrink;
    const sy = horizontal ? shrink : scaleLen * liquid;
    // 逐帧记录实时插值——被 innerHTML 重建打断时，下一次起跳从这里衔接
    state.curPos = pos;
    state.curLen = len;
    pill.style.transform = horizontal
      ? `translate(${pos}px, 0px) scale(${sx}, ${sy})`
      : `translate(0px, ${pos}px) scale(${sx}, ${sy})`;
    if (k < 1) state.raf = requestAnimationFrame(frame);
    else {
      state.raf = 0;
      snap();
    }
  };
  state.raf = requestAnimationFrame(frame);
  state.pos = tPos;
  state.len = tLen;
  state.curPos = fromPos;
  state.curLen = fromLen;
  state.active = true;
  pillStates.set(container, state);
  return pill;
}

/** 自动增强 .segmented：共享液态 pill 滑到激活按钮身后，绝不触碰既有点击处理器与 data-*。 */
export function enhanceSegmented(root = document) {
  if (!root || !root.querySelectorAll) return;
  const findActiveIn = (seg) =>
    seg.querySelector('.segmented-item.active') ||
    seg.querySelector('.segmented-item[aria-pressed="true"]') ||
    seg.querySelector('.segmented-item');
  root.querySelectorAll('.segmented').forEach((seg) => {
    if (!(seg instanceof HTMLElement)) return;
    if (seg.dataset.liquidEnhanced === '1') {
      // 已增强但子树被局部重写导致 pill 丢失：补建并复位到激活项（幂等自愈）
      if (!seg.querySelector('.segmented-liquid-pill')) {
        requestAnimationFrame(() => {
          if (!seg.isConnected) return;
          const active = findActiveIn(seg);
          if (active) morphPill(seg, '.segmented-liquid-pill', active, { orientation: 'horizontal', stretch: 1.1 });
        });
      }
      return;
    }
    seg.dataset.liquidEnhanced = '1';
    const schedule = () => requestAnimationFrame(() => {
      if (!seg.isConnected) return;
      const active = findActiveIn(seg);
      if (active) morphPill(seg, '.segmented-liquid-pill', active, { orientation: 'horizontal', stretch: 1.1 });
    });
    seg.addEventListener('click', (e) => {
      if (e.target.closest('.segmented-item')) schedule();
    });
    new MutationObserver(schedule).observe(seg, { attributes: true, subtree: true, attributeFilter: ['class', 'aria-pressed'] });
    if (typeof ResizeObserver === 'function') new ResizeObserver(schedule).observe(seg);
    schedule();
  });
}

/** 一次性粒子迸发（心形收藏 / 金粉庆祝复用），辐射飞出并淡出，结束即清理 DOM。 */
export function burstParticles(anchorEl, { count = 10, colors, spread = 34, duration = 560, shape = 'dot' } = {}) {
  if (!anchorEl || prefersReducedMotion()) return;
  const rect = anchorEl.getBoundingClientRect();
  if (rect.width === 0) return;
  const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
  const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#007AFF';
  const palette = Array.isArray(colors) && colors.length ? colors : [accent, '#FFFFFF'];
  const layer = document.createElement('div');
  layer.className = 'motion-burst-layer';
  layer.setAttribute('aria-hidden', 'true');
  const parts = [];
  for (let i = 0; i < count; i += 1) {
    const p = document.createElement('span');
    const size = 4 + Math.random() * 4;
    p.className = `motion-particle is-${shape}`;
    p.style.cssText = `width:${size}px;height:${size}px;left:${cx}px;top:${cy}px;background:${palette[i % palette.length]}`;
    layer.appendChild(p);
    parts.push(p);
  }
  document.body.appendChild(layer);
  parts.forEach((p, i) => {
    const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.9;
    const dist = spread * (0.65 + Math.random() * 0.5);
    const dx = Math.cos(angle) * dist, dy = Math.sin(angle) * dist - spread * 0.22;
    try {
      p.animate(
        [
          { opacity: 1, transform: 'translate(-50%, -50%) scale(1)' },
          { opacity: 0, transform: `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) scale(0.3)` },
        ],
        { duration: duration * (0.8 + Math.random() * 0.4), delay: Math.random() * 80, easing: easeOutBezier, fill: 'forwards' },
      );
    } catch { /* ignore */ }
  });
  setTimeout(() => layer.remove(), duration + 160);
}

/** U13a 主题柔纱：veil 淡入 150ms 掩护 → 执行切换 → 揭开淡出 220ms；reduced-motion 直接切换。 */
export function crossfadeTheme(applyFn, targetColor) {
  if (prefersReducedMotion()) {
    applyFn?.();
    return Promise.resolve();
  }
  const veil = document.createElement('div');
  veil.className = 'theme-veil';
  veil.setAttribute('aria-hidden', 'true');
  if (targetColor) veil.style.background = String(targetColor);
  document.body.appendChild(veil);
  const reveal = () => {
    veil.style.opacity = '0';
    setTimeout(() => veil.remove(), 240);
  };
  const applySafely = () => {
    try {
      applyFn?.();
    } catch { /* 切换异常也不残留 veil */ }
  };
  try {
    veil.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 150, easing: 'ease-out', fill: 'forwards' })
      .finished
      .then(() => { applySafely(); reveal(); })
      .catch(() => { applySafely(); veil.remove(); });
  } catch {
    applySafely();
    veil.remove();
  }
  return Promise.resolve();
}

/**
 * U4 Sheet 拖拽关闭：抓取条/头部/面板顶缘起手，1:1 跟手 + 反向橡皮筋阻力，
 * 松手按速度+位移决定「加速甩出关闭」或「弹簧回原位」；scrollTop>0 时绝不动手。
 */
export function attachSheetDrag(backdropEl, panelEl, onDismiss) {
  if (!backdropEl || !panelEl) return () => {};
  const vertical = window.matchMedia('(max-width: 600px)').matches || !backdropEl.classList.contains('is-sheet');
  const header = panelEl.querySelector('.modal-header');
  const body = panelEl.querySelector('.modal-body');
  let dragging = false, startPos = 0, lastPos = 0, lastTime = 0, velocity = 0, offset = 0, spring = null;

  const axisPos = (e) => (vertical ? e.clientY : e.clientX);
  const rubber = (d) => (d > 0 ? d * 0.82 : d * 0.28);
  const applyOffset = (d) => {
    panelEl.style.transition = 'none';
    panelEl.style.animation = 'none';
    panelEl.style.transform = vertical ? `translateY(${d}px)` : `translateX(${d}px)`;
  };
  const clearInline = () => {
    panelEl.style.transition = '';
    panelEl.style.animation = '';
    panelEl.style.transform = '';
  };
  const canStart = (e) => {
    const t = e.target;
    if (t.closest('.modal-grabber')) return true;
    if (header && header.contains(t) && !t.closest('button')) return true;
    if (body && body.contains(t) && body.scrollTop <= 0) return true;
    return t === panelEl;
  };
  const onDown = (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    if (!canStart(e)) return;
    spring?.cancel();
    dragging = true;
    startPos = axisPos(e);
    lastPos = startPos;
    lastTime = performance.now();
    velocity = 0;
    offset = 0;
    try {
      panelEl.setPointerCapture(e.pointerId);
    } catch { /* 某些环境不支持捕获 */ }
  };
  const onMove = (e) => {
    if (!dragging) return;
    const now = performance.now();
    const pos = axisPos(e);
    const raw = pos - startPos;
    velocity = 0.75 * velocity + 0.25 * (((pos - lastPos) / Math.max(1, now - lastTime)) * 1000);
    lastPos = pos;
    lastTime = now;
    offset = rubber(raw);
    if (raw > 2) {
      e.preventDefault();
      applyOffset(offset);
    }
  };
  const finish = () => {
    if (!dragging) return;
    dragging = false;
    const len = vertical ? panelEl.offsetHeight : panelEl.offsetWidth;
    if ((offset > len * 0.26 || velocity > 420) && offset > 4) {
      // 顺速度甩出屏幕：transform+opacity 同补间谢幕，绝无回跳
      const exit = len + 40;
      const ms = Math.min(220, Math.max(90, ((exit - offset) / Math.max(1, Math.abs(velocity))) * 1000));
      panelEl.style.transition = `transform ${ms}ms cubic-bezier(0.32, 0.72, 0, 1), opacity ${ms}ms ease-out`;
      panelEl.style.opacity = '0';
      panelEl.style.transform = vertical ? `translateY(${exit}px)` : `translateX(${exit}px)`;
      haptic('light');
      setTimeout(() => onDismiss?.(), ms + 20);
    } else if (offset > 1 && !prefersReducedMotion()) {
      spring = springTo(offset, 0, { stiffness: 320, damping: 26, velocity }, (v) => applyOffset(Math.max(0, v)), clearInline);
    } else {
      clearInline();
    }
    offset = 0;
    velocity = 0;
  };

  panelEl.addEventListener('pointerdown', onDown);
  panelEl.addEventListener('pointermove', onMove);
  panelEl.addEventListener('pointerup', finish);
  panelEl.addEventListener('pointercancel', finish);
  return () => {
    spring?.cancel();
    panelEl.removeEventListener('pointerdown', onDown);
    panelEl.removeEventListener('pointermove', onMove);
    panelEl.removeEventListener('pointerup', finish);
    panelEl.removeEventListener('pointercancel', finish);
  };
}
