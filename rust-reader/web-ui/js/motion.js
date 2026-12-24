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

/* ── 触觉反馈统一封装（v8.0） ─────────────────────────────────────────────
   链路优先级：
     1) window.webkit.messageHandlers.yejianHaptic（iOS 原生专用触觉通道）
     2) window.webkit.messageHandlers.yejianNative（action:'haptic' 旧通道）
     3) navigator.vibrate（安卓/其他平台的温和降级）
     4) 桌面浏览器：什么都不做，绝不报错
   无论走哪条链路，都会：
     - 派发 window 事件 'yejian:haptic'（detail: { style, ts, bridged, via, deduped }）
     - 写入 window.__yejianHapticsLog（环形记录最近 50 条）
   便于在桌面 Chrome CDP 独立证伪各交互节点的触发时机与级别。
   去重：同一 style 在 40ms 内重复触发直接折叠（deduped 记录仍会写日志）。
   prefers-reduced-motion 下不阻断轻触觉，仅按同样的 40ms 窗口防抖去重。
   ─────────────────────────────────────────────────────────────────────── */

const HAPTIC_STYLES = new Set([
  'light', 'medium', 'heavy', 'soft', 'rigid',
  'selection', 'success', 'warning', 'error',
]);
const HAPTIC_DEDUP_MS = 40;
const HAPTIC_LOG_LIMIT = 50;
const hapticLastFireAt = new Map(); // style -> ts

function getHapticDedicatedHandler() {
  try {
    return window.webkit?.messageHandlers?.yejianHaptic || null;
  } catch {
    return null;
  }
}

function writeHapticLog(entry) {
  try {
    if (!Array.isArray(window.__yejianHapticsLog)) {
      window.__yejianHapticsLog = [];
    }
    window.__yejianHapticsLog.push(entry);
    if (window.__yejianHapticsLog.length > HAPTIC_LOG_LIMIT) {
      window.__yejianHapticsLog.splice(0, window.__yejianHapticsLog.length - HAPTIC_LOG_LIMIT);
    }
    window.dispatchEvent(new CustomEvent('yejian:haptic', { detail: entry }));
  } catch { /* 日志/事件绝不影响触觉本体 */ }
}

/**
 * 触觉反馈统一入口。
 * @param {string} style 'light'|'medium'|'heavy'|'soft'|'rigid'|'selection'|'success'|'warning'|'error'
 *                       未知风格折叠为 'light'
 */
export function haptic(style = 'light') {
  const normalized = HAPTIC_STYLES.has(String(style).toLowerCase()) ? String(style).toLowerCase() : 'light';
  const now = Date.now();

  // 40ms 内同风格重复触发折叠（reduced-motion 下同样生效——不阻断轻触觉，只防抖去重）
  const lastAt = hapticLastFireAt.get(normalized) || 0;
  if (now - lastAt < HAPTIC_DEDUP_MS) {
    writeHapticLog({ style: normalized, ts: now, bridged: false, via: 'deduped', deduped: true });
    return;
  }
  hapticLastFireAt.set(normalized, now);

  let bridged = false;
  let via = 'none';
  try {
    const dedicated = getHapticDedicatedHandler();
    if (dedicated) {
      try {
        dedicated.postMessage({ style: normalized });
        bridged = true;
        via = 'yejianHaptic';
      } catch { /* 专用通道写入失败，继续往下降级 */ }
    }
    if (!bridged && bridge && typeof bridge.haptic === 'function' && (bridge.isIosNative?.() || bridge.isAndroidNative?.())) {
      try {
        bridge.haptic(normalized);
        bridged = true;
        via = bridge.isAndroidNative?.() ? 'sumiNative' : 'yejianNative';
      } catch { /* 旧通道写入失败，继续往下降级 */ }
    }
    if (!bridged) {
      // navigator.vibrate 温和降级：Android Chrome 等环境可用；桌面端调用为空操作也绝不报错
      try {
        if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
          const pattern = normalized === 'success' || normalized === 'warning' || normalized === 'error'
            ? 22
            : (normalized === 'selection' ? 6 : 12);
          if (navigator.vibrate(pattern)) via = 'vibrate';
        }
      } catch { /* 降级失败静默 */ }
    }
  } catch { /* 任何意外都绝不冒泡 */ }

  writeHapticLog({ style: normalized, ts: now, bridged, via, deduped: false });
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
  const posEpsilon = Number(opts.posEpsilon) || 0.15;
  const velEpsilon = Number(opts.velEpsilon) || 0.02;
  let x = Number(from) || 0, v = Number(opts.velocity) || 0, last = 0, raf = 0, dead = false;
  const step = (now) => {
    if (dead) return;
    const dt = Math.min(0.032, last ? (now - last) / 1000 : 1 / 120);
    last = now;
    v += (-stiffness * (x - target) - damping * v) * dt;
    x += v * dt;
    onUpdate?.(x);
    if (Math.abs(v) < velEpsilon && Math.abs(x - target) < posEpsilon) {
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

/* ── Hero 封面共享飞跃转场（v8.0 · Shared-Element FLIP） ──────────────────
   不依赖 View Transitions API（兼容 iPad WKWebView），纯 2D FLIP：
   只动 transform / border-radius / box-shadow / opacity，零 layout reflow。
   协议：
     进入详情前（或返回书架前）对源封面调用 captureHeroCover(key, el, meta)
     → 目标视图渲染完成后调用 playHeroCoverTransition(key, targetEl)
   快照有效期 900ms，超时/异常/丢帧一律静默放弃并保证真实封面绝不卡
   visibility:hidden（600ms 安全兜底）。
   ─────────────────────────────────────────────────────────────────────── */

const HERO_SNAPSHOT_TTL = 900;
const HERO_FLIGHT_DURATION = 360; // 落在 340–380ms 区间的精确曲线
const HERO_SAFETY_TIMEOUT = 600;
let lastHeroSnapshot = null;

function captureRectOf(el) {
  try {
    if (!el || !(el instanceof Element)) return null;
    const r = el.getBoundingClientRect();
    if (!r || r.width < 8 || r.height < 8) return null;
    return {
      left: r.left, top: r.top, width: r.width, height: r.height,
    };
  } catch {
    return null;
  }
}

function rectWithinViewport(rect, slack = 48) {
  const vw = window.innerWidth || 0;
  const vh = window.innerHeight || 0;
  return Boolean(rect)
    && rect.left < vw + slack
    && rect.top < vh + slack
    && rect.left + rect.width > -slack
    && rect.top + rect.height > -slack;
}

function parseRadiusPx(value, fallback = 10) {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * 记录一张封面的飞跃源快照。
 * @param {string} key 共享元素键（建议 bookId / seriesId 字符串）
 * @param {Element} imgOrCardEl 封面 <img>、.book-cover 或整张卡片（内部自动定位 img）
 * @param {object} [meta] { direction: 'forward'|'back', src?: string }
 */
export function captureHeroCover(key, imgOrCardEl, meta = {}) {
  try {
    if (!key || !imgOrCardEl || !(imgOrCardEl instanceof Element)) return false;
    const img = imgOrCardEl instanceof HTMLImageElement
      ? imgOrCardEl
      : (imgOrCardEl.querySelector?.('.book-cover img') || imgOrCardEl.querySelector?.('img'));
    const coverBox = imgOrCardEl instanceof HTMLImageElement
      ? (imgOrCardEl.closest('.book-cover') || imgOrCardEl)
      : (imgOrCardEl.classList?.contains('book-cover')
        ? imgOrCardEl
        : (imgOrCardEl.querySelector?.('.book-cover') || imgOrCardEl));
    const rect = captureRectOf(coverBox);
    if (!rect) return false;
    if (!rectWithinViewport(rect, 24)) return false; // 源已滚出视口的飞跃没有意义

    const cs = getComputedStyle(coverBox);
    const src = meta.src || img?.currentSrc || img?.src || '';
    lastHeroSnapshot = {
      key: String(key),
      rect,
      src: src ? String(src) : '',
      borderRadius: parseRadiusPx(cs.borderTopLeftRadius, 10),
      direction: meta.direction === 'back' ? 'back' : 'forward',
      ts: Date.now(),
    };
    return true;
  } catch {
    return false;
  }
}

/** 最近一次捕获的共享键（供路由侧匹配目标，绝不修改快照本身）。 */
export function getLastHeroKey() {
  if (!lastHeroSnapshot) return null;
  if (Date.now() - lastHeroSnapshot.ts > HERO_SNAPSHOT_TTL) return null;
  return lastHeroSnapshot.key;
}

/** 主动丢弃快照（目标缺失/用户已滚远等场景防止误配）。 */
export function clearHeroCover() {
  lastHeroSnapshot = null;
}

/**
 * 在目标视图渲染完成后播放封面飞跃。
 * @param {string} key 共享元素键（与 captureHeroCover 一致）
 * @param {Element} targetEl 目标封面（img / .book-cover / 卡片）
 * @param {object} [opts] { onDone?: Function }
 * @returns {boolean} 是否真的播放了飞跃
 */
export function playHeroCoverTransition(key, targetEl, opts = {}) {
  const fail = () => false;
  try {
    const shot = lastHeroSnapshot;
    lastHeroSnapshot = null; // 一次性消费品，绝不复用
    if (!shot || String(shot.key) !== String(key)) return fail();
    if (Date.now() - shot.ts > HERO_SNAPSHOT_TTL) return fail();
    if (prefersReducedMotion()) return fail();
    if (!targetEl || !(targetEl instanceof Element)) return fail();
    if (!shot.src) return fail();

    const img = targetEl instanceof HTMLImageElement
      ? targetEl
      : (targetEl.querySelector?.('.book-cover img') || targetEl.querySelector?.('img'));
    const coverBox = targetEl instanceof HTMLImageElement
      ? (targetEl.closest('.book-cover') || targetEl)
      : (targetEl.classList?.contains('book-cover')
        ? targetEl
        : (targetEl.querySelector?.('.book-cover') || targetEl));

    const fromRect = shot.rect;
    const toRect = captureRectOf(coverBox);
    if (!toRect) return fail();
    if (!rectWithinViewport(fromRect) || !rectWithinViewport(toRect)) return fail();
    if (toRect.width < 8 || toRect.height < 8) return fail();

    const csTarget = getComputedStyle(coverBox);
    const targetRadius = parseRadiusPx(csTarget.borderTopLeftRadius, shot.borderRadius);

    // 隐藏真实封面（visibility 不动布局）；优先隐藏整个 .book-cover 盒子，
    // 徽章/进度条等叠层同属飞跃单元，一起让位给克隆层
    const hiddenHost = coverBox || targetEl;
    hiddenHost.classList.add('hero-flight-target-hidden');
    hiddenHost.style.visibility = 'hidden';

    // 克隆层：固定定位、origin 00、尺寸=目标尺寸，缩放/位移纯 transform
    const ghost = document.createElement('div');
    ghost.className = 'hero-fly-ghost';
    ghost.setAttribute('aria-hidden', 'true');
    ghost.style.left = `${toRect.left}px`;
    ghost.style.top = `${toRect.top}px`;
    ghost.style.width = `${toRect.width}px`;
    ghost.style.height = `${toRect.height}px`;
    ghost.style.borderRadius = `${shot.borderRadius}px`;
    const ghostImg = document.createElement('img');
    ghostImg.src = shot.src;
    ghostImg.alt = '';
    ghostImg.decoding = 'async';
    ghost.appendChild(ghostImg);

    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      hiddenHost.classList.remove('hero-flight-target-hidden');
      hiddenHost.style.visibility = '';
      ghost.remove();
      try {
        opts.onDone?.();
      } catch { /* ignore */ }
    };
    // 600ms 安全兜底：任何异常/超时都绝不把真实封面卡在 visibility:hidden
    const safetyTimer = setTimeout(cleanup, HERO_SAFETY_TIMEOUT);

    document.body.appendChild(ghost);

    const dx = fromRect.left - toRect.left;
    const dy = fromRect.top - toRect.top;
    const sx = fromRect.width / toRect.width;
    const sy = fromRect.height / toRect.height;

    try {
      const animation = ghost.animate(
        [
          {
            transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`,
            borderRadius: `${shot.borderRadius}px`,
            opacity: 1,
          },
          {
            transform: 'translate3d(0px, 0px, 0) scale(1, 1)',
            borderRadius: `${targetRadius}px`,
            opacity: 1,
          },
        ],
        {
          duration: HERO_FLIGHT_DURATION,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)', // 柔和落位、零过冲的精确曲线
          fill: 'both',
        },
      );
      animation.finished
        .then(() => { clearTimeout(safetyTimer); cleanup(); })
        .catch(() => { clearTimeout(safetyTimer); cleanup(); });
    } catch {
      clearTimeout(safetyTimer);
      cleanup();
      return fail();
    }

    try {
      window.dispatchEvent(new CustomEvent('yejian:hero-flight', {
        detail: {
          key: String(shot.key),
          direction: shot.direction,
          fromRect: { ...fromRect },
          toRect: { ...toRect },
        },
      }));
    } catch { /* 事件失败无碍飞跃本体 */ }

    return true;
  } catch {
    // 终极兜底：哪怕上面的逻辑整个炸掉，也要把可能存在的隐藏宿主还原
    try {
      if (targetEl instanceof Element) {
        const host = targetEl.closest?.('.book-cover') || targetEl;
        host.classList?.remove('hero-flight-target-hidden');
        if (host instanceof HTMLElement) host.style.visibility = '';
      }
    } catch { /* ignore */ }
    return false;
  }
}

/**
 * U4/v8 Sheet 拖拽关闭 + 半开/全开两档阻尼吸附。
 *
 * 非吸附路径保持原语义：抓取条/头部/面板顶缘起手，1:1 跟手 + 橡皮筋阻力，
 * 松手按速度+位移决定「加速甩出关闭」或「弹簧回原位」；scrollTop>0 时绝不动手。
 *
 * 窄屏纵向底部抽屉（is-sheet + ≤600px）额外进入两档吸附：
 *   - 内容自然高度 ≤ peek 档位：短小 Sheet 永远保持自然高度（绝不硬拉成
 *     55vh 空盒子），仅保留向下的拖出关闭手势；
 *   - 更长内容：面板高度钉为 full 档（≈90vh，内部滚动），静止在
 *     peek 档（translateY = full − peek，纯 transform 零 reflow）；
 *   - 拖拽 1:1 跟手，越界顶部做橡胶阻尼；松手按位移+速度弹簧吸附到
 *     peek/full/dismiss，落档 light 触觉、关闭 soft 触觉；
 *   - 点击抓取条 pill 在 peek ↔ full 间切换；
 *   - prefers-reduced-motion 全部瞬时切档，零动画残留。
 */
export function attachSheetDrag(backdropEl, panelEl, onDismiss) {
  if (!backdropEl || !panelEl) return () => {};
  const vertical = window.matchMedia('(max-width: 600px)').matches || !backdropEl.classList.contains('is-sheet');
  const isSheet = backdropEl.classList.contains('is-sheet');
  const header = panelEl.querySelector('.modal-header');
  const body = panelEl.querySelector('.modal-body');
  const grabber = panelEl.querySelector('.modal-grabber');
  let dragging = false, startPos = 0, lastPos = 0, lastTime = 0, velocity = 0, offset = 0, spring = null;
  let startOffset = 0;
  let movedDistance = 0;

  /* ── v8 两档吸附状态（仅窄屏纵向底部抽屉启用） ── */
  const isScrollSheet = backdropEl.classList.contains('is-scroll-sheet');
  const snapActive = vertical && isSheet && !isScrollSheet;
  let snapCfg = null;          // { mode:'snap'|'natural', fullH, peekH, naturalH, top, peekOffset }
  let snapMeasured = false;
  let snapRestOffset = 0;      // 当前吸附静止档位对应的 translateY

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

  /** 测量内容自然高度并决定档位模式。返回 false = 本面板不进入吸附。 */
  const measureSnap = () => {
    try {
      if (!panelEl.isConnected || !vertical || !isSheet) return false;
      const vh = window.innerHeight || 800;
      if (vh < 320) return false; // 横放小手机/极端高度：保持自然模式避免误伤

      const rectBefore = panelEl.getBoundingClientRect();
      if (!rectBefore || rectBefore.height < 8) return false;
      const top = rectBefore.top;

      const savedHeight = panelEl.style.height;
      const savedMaxHeight = panelEl.style.maxHeight;
      panelEl.style.height = 'auto';
      panelEl.style.maxHeight = 'none';
      const naturalH = panelEl.getBoundingClientRect().height || 0;
      panelEl.style.height = savedHeight;
      panelEl.style.maxHeight = savedMaxHeight;

      const peekH = Math.round(clampSnapRatio(0.55) * vh);
      const fullH = Math.round(clampSnapRatio(0.9) * vh);

      // 短小 Sheet：自然高度 ≤ peek 档，绝不硬拉成空盒子（留 10px 余量防抖）
      const applyNaturalMode = () => {
        snapCfg = { mode: 'natural', fullH: 0, peekH, naturalH, top, peekOffset: 0 };
        snapRestOffset = 0;
        panelEl.dataset.sheetSnap = 'natural';
        panelEl.classList.add('is-sheet-natural');
        panelEl.style.height = 'auto';
        panelEl.style.maxHeight = 'min(86vh, 760px)';
        return true;
      };

      if (naturalH <= peekH + 10) {
        return applyNaturalMode();
      }

      const modeFullH = naturalH >= fullH - 2 ? fullH : Math.round(naturalH);
      const peekOffset = Math.max(0, modeFullH - peekH);
      if (peekOffset < 48) {
        // 档位差太小没有吸附意义
        return applyNaturalMode();
      }

      snapCfg = { mode: 'snap', fullH: modeFullH, peekH, naturalH, top, peekOffset };
      snapRestOffset = peekOffset;

      panelEl.classList.remove('is-sheet-natural');
      panelEl.dataset.sheetSnap = 'peek';
      panelEl.style.setProperty('--sheet-rest-y', `${peekOffset}px`);
      panelEl.style.height = `${modeFullH}px`;
      panelEl.style.maxHeight = `${modeFullH}px`;

      if (prefersReducedMotion()) {
        applyOffset(peekOffset);
      } else {
        // 入场：从面板下方 40px 处滑入 peek 档（与原 slideUp 情绪一致，纯 transform）
        const enterFrom = peekOffset + 40;
        panelEl.style.transform = `translateY(${enterFrom}px)`;
        panelEl.style.animation = 'none';
        const enterSpring = springTo(
          enterFrom,
          peekOffset,
          { stiffness: 300, damping: 27, posEpsilon: 0.5, velEpsilon: 12 },
          (v) => applyOffset(v),
          () => {
            applyOffset(peekOffset);
            spring = null;
          },
        );
        spring = enterSpring;
      }
      return true;
    } catch {
      return false;
    }
  };

  if (snapActive) {
    // 等 openModal 的 onMount 填完内容后再测量（首帧 DOM 已渲染）
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (!snapMeasured && panelEl.isConnected) {
          snapMeasured = true;
          measureSnap();
        }
      });
    });
  }

  const ensureSnapMeasured = () => {
    if (!snapActive) return false;
    if (!snapMeasured) {
      snapMeasured = true;
      return measureSnap();
    }
    if (!snapCfg) {
      // 上次测量时视口/布局尚未就绪（或刚经历旋转），重测一次
      return measureSnap();
    }
    return true;
  };

  /** 弹簧吸附到目标档位，落定写 data-sheet-snap / --sheet-rest-y / 触觉。 */
  const settleSnap = (targetOffset, snapName, withVelocity = 0) => {
    if (!snapCfg || snapCfg.mode !== 'snap') return;
    const onDone = () => {
      spring = null;
      snapRestOffset = targetOffset;
      panelEl.style.setProperty('--sheet-rest-y', `${targetOffset}px`);
      if (panelEl.dataset.sheetSnap !== snapName) {
        panelEl.dataset.sheetSnap = snapName;
        haptic('light'); // 落档瞬间的确认触感
      }
    };
    if (prefersReducedMotion()) {
      applyOffset(targetOffset);
      onDone();
      return;
    }
    spring = springTo(
      offset,
      targetOffset,
      { stiffness: 320, damping: 28, velocity: withVelocity, posEpsilon: 0.5, velEpsilon: 12 },
      (v) => applyOffset(Math.max(-24, v)),
      onDone,
    );
  };

  /** 甩出关闭：transform+opacity 同补间谢幕，绝不回跳。 */
  const dismissFlick = (exitLen) => {
    const exit = exitLen + 40;
    const ms = Math.min(220, Math.max(90, ((exit - offset) / Math.max(1, Math.abs(velocity))) * 1000));
    panelEl.style.transition = `transform ${ms}ms cubic-bezier(0.32, 0.72, 0, 1), opacity ${ms}ms ease-out`;
    panelEl.style.opacity = '0';
    panelEl.style.transform = vertical ? `translateY(${exit}px)` : `translateX(${exit}px)`;
    haptic('soft');
    setTimeout(() => onDismiss?.(), ms + 20);
  };

  const canStart = (e) => {
    const t = e.target;
    if (t.closest('.modal-grabber')) return true;
    if (t.closest('button, a, input, label, select, textarea, summary, [role="radio"], [role="button"]')) return false;
    if (header && header.contains(t)) return true;
    // Dynamic lists and file inputs must retain their native touch targets,
    // even when the list is at its top. Only the header may start a drag.
    if (isScrollSheet && body?.contains(t)) return false;
    if (body && body.contains(t) && body.scrollTop <= 0) return true;
    return t === panelEl;
  };
  const onDown = (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    if (!canStart(e)) return;
    ensureSnapMeasured();
    spring?.cancel();
    spring = null;
    dragging = true;
    startPos = axisPos(e);
    lastPos = startPos;
    lastTime = performance.now();
    velocity = 0;
    movedDistance = 0;
    // 起始基准 = 当前吸附静止档（吸附模式）或 0（普通拖拽）
    startOffset = (snapActive && snapCfg?.mode === 'snap') ? snapRestOffset : 0;
    offset = 0;
    try {
      panelEl.setPointerCapture(e.pointerId);
    } catch { /* 某些环境不支持捕获 */ }
  };
  const onMove = (e) => {
    if (!dragging) return;
    const now = performance.now();
    const pos = axisPos(e);
    const delta = pos - startPos;
    movedDistance = Math.max(movedDistance, Math.abs(delta));
    velocity = 0.75 * velocity + 0.25 * (((pos - lastPos) / Math.max(1, now - lastTime)) * 1000);
    lastPos = pos;
    lastTime = now;

    if (snapActive && snapCfg?.mode === 'snap') {
      // 吸附模式：档位内 1:1 跟手，越界顶部（向上超出 full 档）做橡胶阻尼
      const raw = startOffset + delta;
      offset = raw < 0 ? raw * 0.3 : raw;
      if (Math.abs(delta) > 2) {
        e.preventDefault();
        applyOffset(offset);
      }
      return;
    }

    const raw = delta;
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

    /* ── 吸附模式释放：位移 + 速度联合判定 peek / full / dismiss ── */
    if (snapActive && snapCfg?.mode === 'snap') {
      const FLICK = 320;         // 快拂阈值（px/s，略低于纯关闭手势，吸附里更易触发）
      const peek = snapCfg.peekOffset;
      const naturalDismissLen = Math.max(len, snapCfg.peekH + 60);
      if (velocity > FLICK && offset >= snapRestOffset - 8) {
        // 快速下滑 → 直接关闭
        offset = Math.max(offset, 0);
        dismissFlick(naturalDismissLen);
      } else if (velocity < -FLICK) {
        // 快速上滑 → 吸附到 full
        settleSnap(0, 'full', velocity);
      } else {
        const halfway = peek / 2;
        if (offset > peek * 1.45) {
          // 深拖越过 dismiss 阈值 → 关闭
          offset = Math.max(offset, 0);
          dismissFlick(naturalDismissLen);
        } else if (offset <= halfway) {
          settleSnap(0, 'full', velocity);
        } else {
          settleSnap(peek, 'peek', velocity);
        }
      }
      offset = 0;
      velocity = 0;
      return;
    }

    /* ── 短小自然高度 Sheet / 居中模态 / 宽屏横向抽屉：保持原关闭语义 ── */
    if ((offset > len * 0.26 || velocity > 420) && offset > 4) {
      dismissFlick(len);
    } else if (offset > 1 && !prefersReducedMotion()) {
      spring = springTo(offset, 0, { stiffness: 320, damping: 26, velocity, posEpsilon: 0.5, velEpsilon: 12 }, (v) => applyOffset(Math.max(0, v)), clearInline);
    } else {
      clearInline();
    }
    offset = 0;
    velocity = 0;
  };

  /** 点击抓取条 pill 在 peek ↔ full 间切换（拖拽后的 click 用位移量挡掉） */
  const onGrabberClick = () => {
    if (!snapActive || snapCfg?.mode !== 'snap') return;
    if (movedDistance > 8) return;
    const peek = snapCfg.peekOffset;
    const atPeek = Math.abs(snapRestOffset - peek) < 24;
    const target = atPeek ? 0 : peek;
    const targetName = atPeek ? 'full' : 'peek';
    offset = snapRestOffset; // 弹簧从当前静止档出发
    settleSnap(target, targetName, 0);
  };

  panelEl.addEventListener('pointerdown', onDown);
  panelEl.addEventListener('pointermove', onMove);
  panelEl.addEventListener('pointerup', finish);
  panelEl.addEventListener('pointercancel', finish);
  grabber?.addEventListener('click', onGrabberClick);
  return () => {
    spring?.cancel();
    panelEl.removeEventListener('pointerdown', onDown);
    panelEl.removeEventListener('pointermove', onMove);
    panelEl.removeEventListener('pointerup', finish);
    panelEl.removeEventListener('pointercancel', finish);
    grabber?.removeEventListener('click', onGrabberClick);
    // 注意：绝不在这里把 transform/height 重置为 ''——退场动画的
    // sheet-exit-y-snap 依赖 --sheet-rest-y 从当前吸附档位无缝滑出。
  };
}

/** 吸附档位视口比例钳制（peek 52–58vh / full 88–92vh 规范区间） */
function clampSnapRatio(ratio) {
  if (ratio <= 0.56) return 0.55;   // peek 档取区间中值 55vh
  return 0.9;                        // full 档取区间中值 90vh
}
