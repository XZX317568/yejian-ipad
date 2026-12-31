/* ==========================================================================
   页间 v7.0 · 阅读器光学与沉浸 Pro 引擎（reader-ambient.js）
   吸收自 Komikku / Aidoku / Yōkai / NeeView / YACReader / OpenComic / 哔哩哔哩漫画：
   1. 动态页缘环境色自适应（Komikku 8点 + 4列条纹采样 + 上下双色渐变 + OLED 柔和钳制）
   2. 竖屏/分屏宽跨页虚拟拆页（零额外内存 CSS 视图裁切，RTL 右→左 / LTR 左→右）
   3. 零内存 SVG Unsharp Mask 高清线稿锐化滤镜
   4. 自动隐藏底栏进度条缩略图浮卡 + 书签/目录刻度标注
   5. Pro 光学与操控偏好持久化（yejian_reader_pro_v7）
   ========================================================================== */

export const PRO_PREFS_STORAGE_KEY = 'yejian_reader_pro_v7';

export const DEFAULT_PRO_PREFS = Object.freeze({
  ambientBg: true,             // 动态页缘环境色自适应
  splitWideSpreads: true,      // 竖屏/分屏单页模式下自动拆宽跨页
  prefetchNext: true,         // 接近章末时预取下一话
  hideHudOnTurn: true,         // 翻页时自动收起工具栏（Aidoku v0.8.2）
  disableDoubleTapZoom: true,  // 默认 0ms 瞬发单点翻页（双指捏合缩放始终可用）
  doublePageGutter: 'paper',   // 'none' | 'paper' | 'gap'（YACReader / Tachimanga）
  webtoonWidth: 100,           // 60..100（%，仅条漫模式生效，严守 E21）
  webtoonGap: 0,               // 0 | 8 | 16（px，0px 无白缝，仅条漫模式生效）
  sharpen: 0,                  // 0..100（SVG Unsharp Mask 高清线稿锐化）
});

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

export function normalizeProPrefs(raw = {}) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const gutter = ['none', 'paper', 'gap'].includes(s.doublePageGutter)
    ? s.doublePageGutter
    : DEFAULT_PRO_PREFS.doublePageGutter;
  const wtW = Number(s.webtoonWidth);
  const wtG = Number(s.webtoonGap);
  const sh = Number(s.sharpen);
  return {
    ambientBg: s.ambientBg === undefined ? DEFAULT_PRO_PREFS.ambientBg : Boolean(s.ambientBg),
    splitWideSpreads: s.splitWideSpreads === undefined ? DEFAULT_PRO_PREFS.splitWideSpreads : Boolean(s.splitWideSpreads),
    prefetchNext: s.prefetchNext === undefined ? DEFAULT_PRO_PREFS.prefetchNext : Boolean(s.prefetchNext),
    hideHudOnTurn: s.hideHudOnTurn === undefined ? DEFAULT_PRO_PREFS.hideHudOnTurn : Boolean(s.hideHudOnTurn),
    disableDoubleTapZoom: s.disableDoubleTapZoom === undefined ? DEFAULT_PRO_PREFS.disableDoubleTapZoom : Boolean(s.disableDoubleTapZoom),
    doublePageGutter: gutter,
    webtoonWidth: Number.isFinite(wtW) ? clamp(Math.round(wtW), 60, 100) : DEFAULT_PRO_PREFS.webtoonWidth,
    webtoonGap: [0, 8, 16].includes(wtG) ? wtG : DEFAULT_PRO_PREFS.webtoonGap,
    sharpen: Number.isFinite(sh) ? clamp(Math.round(sh), 0, 100) : DEFAULT_PRO_PREFS.sharpen,
  };
}

export function loadProPrefs() {
  try {
    const raw = window.localStorage?.getItem(PRO_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PRO_PREFS };
    return normalizeProPrefs(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_PRO_PREFS };
  }
}

export function saveProPrefs(prefs) {
  const norm = normalizeProPrefs(prefs);
  try {
    window.localStorage?.setItem(PRO_PREFS_STORAGE_KEY, JSON.stringify(norm));
  } catch {
    // ignore quota/private mode errors
  }
  return norm;
}

// ===========================================================================
// 1. Komikku 8-Point Perimeter + 4-Column Vertical Streak Ambient Background
// ===========================================================================

const ambientCache = new Map();
const AMBIENT_CACHE_LIMIT = 240;
let sharedAmbientCanvas = null;

function isNearWhite(r, g, b) {
  return r >= 232 && g >= 232 && b >= 232;
}

function isNearBlack(r, g, b) {
  return r <= 34 && g <= 34 && b <= 34;
}

function colorClose(a, b, tol = 28) {
  return Math.abs(a[0] - b[0]) <= tol
    && Math.abs(a[1] - b[1]) <= tol
    && Math.abs(a[2] - b[2]) <= tol;
}

function rgbStr(rgb, { oledClamp = false } = {}) {
  let [r, g, b] = rgb;
  if (oledClamp) {
    // 深夜/OLED 模式下柔化纯白背景边缘，防止刺眼白框
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (lum > 205) {
      r = Math.round(r * 0.14);
      g = Math.round(g * 0.14);
      b = Math.round(b * 0.14);
    }
  }
  return `rgb(${clamp(r, 0, 255)}, ${clamp(g, 0, 255)}, ${clamp(b, 0, 255)})`;
}

/**
 * 同步在 64×96 离屏 Canvas 上执行 Komikku 页缘环境色采样（<1ms）
 * 返回 CSS background 字符串（纯色或上下分色渐变），或 null（跳过）
 */
export function sampleAmbientBackground(img, { oledClamp = false } = {}) {
  if (!img || !img.complete || img.naturalWidth < 50 || img.naturalHeight < 50) return null;
  const url = img.currentSrc || img.src || '';
  const cacheKey = `${url}|${oledClamp ? 1 : 0}`;
  if (url && ambientCache.has(cacheKey)) {
    return ambientCache.get(cacheKey);
  }

  try {
    const sw = 64;
    const sh = clamp(Math.round((img.naturalHeight / Math.max(1, img.naturalWidth)) * sw), 48, 128);
    if (!sharedAmbientCanvas) {
      sharedAmbientCanvas = document.createElement('canvas');
    }
    sharedAmbientCanvas.width = sw;
    sharedAmbientCanvas.height = sh;
    const ctx = sharedAmbientCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, sw, sh);
    const data = ctx.getImageData(0, 0, sw, sh).data;

    const px = (x, y) => {
      const cx = clamp(Math.round(x), 0, sw - 1);
      const cy = clamp(Math.round(y), 0, sh - 1);
      const idx = (cy * sw + cx) * 4;
      return [data[idx], data[idx + 1], data[idx + 2]];
    };

    const top = Math.min(3, sh - 1);
    const bot = Math.max(0, sh - 4);
    const left = Math.max(1, Math.floor(sw * 0.03));
    const right = Math.min(sw - 2, sw - 1 - left);
    const midX = Math.floor(sw / 2);
    const midY = Math.floor(sh / 2);
    const offX = Math.max(1, Math.floor(sw * 0.02));

    const tl = px(left, top);
    const tc = px(midX, top);
    const tr = px(right, top);
    const br = px(right, bot);
    const bc = px(midX, bot);
    const bl = px(left, bot);
    const ml = px(left, midY);
    const mr = px(right, midY);

    // 1. 均匀彩底/暖纸底快速路径
    const ring = [tl, tc, tr, br, bc, bl];
    const allNonWhite = ring.every((c) => !isNearWhite(c[0], c[1], c[2]));
    let uniform = allNonWhite;
    if (uniform) {
      for (let i = 0; i < ring.length - 1; i++) {
        if (!colorClose(ring[i], ring[i + 1], 32)) {
          uniform = false;
          break;
        }
      }
    }

    let resultCss = null;
    if (uniform) {
      resultCss = rgbStr(tl, { oledClamp });
    } else {
      // 2. 4 列 25 步纵向条纹扫描
      const cols = [left, right, Math.max(0, left - offX), Math.min(sw - 1, right + offX)];
      let whiteCount = 0;
      let blackCount = 0;
      let maxWhiteStreak = 0;
      let maxBlackStreak = 0;
      let topBlack = 0;
      let topWhite = 0;
      let botBlack = 0;
      let botWhite = 0;
      const steps = 25;

      for (const cx of cols) {
        let ws = 0;
        let bs = 0;
        for (let s = 0; s < steps; s++) {
          const y = Math.floor((s / (steps - 1)) * (sh - 1));
          const c = px(cx, y);
          const isTop = s < 12;
          if (isNearBlack(c[0], c[1], c[2])) {
            blackCount += 1;
            bs += 1;
            ws = 0;
            if (bs > maxBlackStreak) maxBlackStreak = bs;
            if (isTop) topBlack += 1;
            else botBlack += 1;
          } else if (isNearWhite(c[0], c[1], c[2])) {
            whiteCount += 1;
            ws += 1;
            bs = 0;
            if (ws > maxWhiteStreak) maxWhiteStreak = ws;
            if (isTop) topWhite += 1;
            else botWhite += 1;
          } else {
            ws = 0;
            bs = 0;
          }
        }
      }

      const topIsDark = topBlack > topWhite + 6;
      const botIsDark = botBlack > botWhite + 6;
      const topIsLight = topWhite > topBlack + 6;
      const botIsLight = botWhite > botBlack + 6;

      if ((topIsDark && botIsLight) || (topIsLight && botIsDark)) {
        const topCol = topIsDark ? rgbStr([14, 14, 16], { oledClamp }) : rgbStr(tc, { oledClamp });
        const botCol = botIsDark ? rgbStr([14, 14, 16], { oledClamp }) : rgbStr(bc, { oledClamp });
        resultCss = `linear-gradient(180deg, ${topCol} 0%, ${topCol} 44%, ${botCol} 56%, ${botCol} 100%)`;
      } else if (blackCount > 36 || maxBlackStreak >= 14) {
        const darkSample = [tl, tr, bl, br, ml, mr].find((c) => isNearBlack(c[0], c[1], c[2])) || [12, 12, 14];
        resultCss = rgbStr(darkSample, { oledClamp });
      } else if (whiteCount > 36 || maxWhiteStreak >= 14) {
        const lightSample = [tl, tr, bl, br].find((c) => isNearWhite(c[0], c[1], c[2])) || [248, 247, 244];
        resultCss = rgbStr(lightSample, { oledClamp });
      } else {
        // 柔化均值边色（防彩页强饱和刺眼）
        const avg = [
          Math.round((tl[0] + tr[0] + bl[0] + br[0]) / 4),
          Math.round((tl[1] + tr[1] + bl[1] + br[1]) / 4),
          Math.round((tl[2] + tr[2] + bl[2] + br[2]) / 4),
        ];
        resultCss = rgbStr(avg, { oledClamp });
      }
    }

    if (url && resultCss) {
      if (ambientCache.size >= AMBIENT_CACHE_LIMIT) {
        const oldest = ambientCache.keys().next().value;
        ambientCache.delete(oldest);
      }
      ambientCache.set(cacheKey, resultCss);
    }
    return resultCss;
  } catch {
    // 跨域图片 taint canvas 时安全静默回退主题默认底色
    return null;
  }
}

// ===========================================================================
// 2. 零额外内存 SVG Unsharp-Mask 高清线稿锐化滤镜
// ===========================================================================

const SHARPEN_FILTER_ID = 'yejian-unsharp-mask';

/**
 * 注入或更新共享的 SVG 3×3 卷积锐化滤镜（strength: 0..100）
 * 返回 CSS filter 片段 `url(#yejian-unsharp-mask)` 或空字符串
 */
export function ensureSharpenSvgFilter(strength) {
  const s = clamp(Math.round(Number(strength) || 0), 0, 100);
  if (s <= 0) return '';

  let svg = document.getElementById('yejian-svg-filters');
  if (!svg) {
    svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.id = 'yejian-svg-filters';
    svg.setAttribute('aria-hidden', 'true');
    svg.style.cssText = 'position:fixed;width:0;height:0;pointer-events:none;opacity:0;';
    svg.innerHTML = `
      <defs>
        <filter id="${SHARPEN_FILTER_ID}" color-interpolation-filters="sRGB">
          <feConvolveMatrix id="yejian-unsharp-matrix" order="3" preserveAlpha="true" kernelMatrix="0 0 0 0 1 0 0 0 0" />
        </filter>
      </defs>
    `;
    document.body.appendChild(svg);
  }

  // 柔和可靠的 3x3 拉普拉斯锐化核：amount 在 0..0.75 之间，避免过锐起噪点
  const amount = (s / 100) * 0.72;
  const center = (1 + 4 * amount).toFixed(3);
  const edge = (-amount).toFixed(3);
  const matrix = svg.querySelector('#yejian-unsharp-matrix');
  if (matrix) {
    matrix.setAttribute('kernelMatrix', `0 ${edge} 0 ${edge} ${center} ${edge} 0 ${edge} 0`);
  }
  return `url(#${SHARPEN_FILTER_ID})`;
}

// ===========================================================================
// 3. 竖屏/分屏宽跨页虚拟拆页判定（Portrait Wide-Page Auto-Split）
// ===========================================================================

export function isWideSpreadPage(page, comicInfoDoubleSet = null) {
  if (!page) return false;
  if (comicInfoDoubleSet && comicInfoDoubleSet.has(page.index)) return true;
  if (page.width > 0 && page.height > 0) {
    return (page.width / page.height) > 1.24;
  }
  return false;
}

/**
 * 判断当前是否应对指定页面启用虚拟双半页拆页
 */
export function shouldSplitPageVirtually({
  page,
  isDoubleSpread,
  isWebtoon,
  proPrefs,
  comicInfoDoubleSet,
  fullSpreadBypassPage,
}) {
  if (isWebtoon || isDoubleSpread) return false;
  if (!proPrefs?.splitWideSpreads) return false;
  if (fullSpreadBypassPage === page?.index) return false;
  return isWideSpreadPage(page, comicInfoDoubleSet);
}

/**
 * 返回当前半页对应的物理对齐侧（'right' | 'left'）与人类可读标签
 */
export function resolveSplitHalfSide(half, isRtl) {
  if (half !== 'first' && half !== 'second') return null;
  const side = isRtl
    ? (half === 'first' ? 'right' : 'left')
    : (half === 'first' ? 'left' : 'right');
  return {
    side,
    label: side === 'right' ? '右半跨页' : '左半跨页',
  };
}

// ===========================================================================
// 4. 自动隐藏底栏缩略图预览卡 + 书签/目录刻度标注（NeeView + 哔哩哔哩高能进度条）
// ===========================================================================

export function attachScrubberPreview({ scrubber, rowEl, pages, onGetTickPages }) {
  if (!scrubber || !rowEl || !Array.isArray(pages) || pages.length === 0) {
    return { updateTicks: () => {}, destroy: () => {} };
  }

  let wrap = rowEl.querySelector('.scrubber-track-wrap');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'scrubber-track-wrap';
    scrubber.parentNode.insertBefore(wrap, scrubber);
    wrap.appendChild(scrubber);
  }

  let ticksEl = wrap.querySelector('.scrubber-ticks');
  if (!ticksEl) {
    ticksEl = document.createElement('div');
    ticksEl.className = 'scrubber-ticks';
    ticksEl.setAttribute('aria-hidden', 'true');
    wrap.appendChild(ticksEl);
  }

  let previewEl = wrap.querySelector('.scrubber-thumb-preview');
  if (!previewEl) {
    previewEl = document.createElement('div');
    previewEl.className = 'scrubber-thumb-preview';
    previewEl.setAttribute('aria-hidden', 'true');
    previewEl.innerHTML = `
      <div class="scrubber-thumb-frame">
        <img class="scrubber-thumb-img" alt="" decoding="async" />
      </div>
      <div class="scrubber-thumb-caption">第 1 页</div>
    `;
    wrap.appendChild(previewEl);
  }

  const thumbImg = previewEl.querySelector('.scrubber-thumb-img');
  const captionEl = previewEl.querySelector('.scrubber-thumb-caption');
  let active = false;
  let lastThumbAt = 0;
  let pendingTimer = null;

  const positionAndShow = (pageIdx) => {
    const maxIdx = Math.max(1, pages.length - 1);
    const ratio = clamp(pageIdx / maxIdx, 0, 1);
    const pct = clamp(ratio * 100, 8, 92);
    previewEl.style.left = `${pct}%`;
    if (captionEl) {
      captionEl.textContent = `第 ${pageIdx + 1} / ${pages.length} 页`;
    }
    const page = pages[pageIdx];
    const thumbUrl = page?.thumb_url || page?.url || '';
    const applySrc = () => {
      if (thumbImg && thumbUrl && thumbImg.dataset.src !== thumbUrl) {
        thumbImg.dataset.src = thumbUrl;
        thumbImg.src = thumbUrl;
      }
    };
    const now = Date.now();
    if (now - lastThumbAt >= 65) {
      lastThumbAt = now;
      applySrc();
    } else {
      clearTimeout(pendingTimer);
      pendingTimer = setTimeout(() => {
        lastThumbAt = Date.now();
        applySrc();
      }, 65);
    }
    previewEl.classList.add('is-visible');
  };

  const hide = () => {
    active = false;
    clearTimeout(pendingTimer);
    previewEl.classList.remove('is-visible');
  };

  const onDown = () => {
    active = true;
    positionAndShow(Number(scrubber.value) || 0);
  };
  const onInput = () => {
    if (!active) active = true;
    positionAndShow(Number(scrubber.value) || 0);
  };

  scrubber.addEventListener('pointerdown', onDown);
  scrubber.addEventListener('touchstart', onDown, { passive: true });
  scrubber.addEventListener('input', onInput);
  scrubber.addEventListener('change', hide);
  scrubber.addEventListener('pointerup', hide);
  scrubber.addEventListener('pointercancel', hide);
  scrubber.addEventListener('touchend', hide, { passive: true });
  scrubber.addEventListener('blur', hide);

  const updateTicks = (explicitIndices = null) => {
    const total = pages.length;
    if (total <= 1) {
      ticksEl.innerHTML = '';
      return;
    }
    const rawList = Array.isArray(explicitIndices)
      ? explicitIndices
      : (typeof onGetTickPages === 'function' ? onGetTickPages() : []);
    const unique = [...new Set(rawList.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n >= 0 && n < total))];
    ticksEl.innerHTML = unique.map((idx) => {
      const leftPct = (idx / (total - 1)) * 100;
      return `<span class="scrubber-tick-dot" style="left:${leftPct.toFixed(2)}%;"></span>`;
    }).join('');
  };

  updateTicks();

  return {
    updateTicks,
    destroy: () => {
      hide();
      scrubber.removeEventListener('pointerdown', onDown);
      scrubber.removeEventListener('touchstart', onDown);
      scrubber.removeEventListener('input', onInput);
      scrubber.removeEventListener('change', hide);
      scrubber.removeEventListener('pointerup', hide);
      scrubber.removeEventListener('pointercancel', hide);
      scrubber.removeEventListener('touchend', hide);
      scrubber.removeEventListener('blur', hide);
    },
  };
}
