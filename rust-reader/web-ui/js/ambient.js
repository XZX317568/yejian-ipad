/* ==========================================================================
   页间 v8.0 · 封面氛围漫射取色引擎（纯原生 ES Module · 零依赖）
   - 离屏小 Canvas 低成本采样，加权主色聚合（过滤纯黑/纯白/极低饱和背景噪声）
   - 严格色度钳制：暖纸模式低透明漫射，OLED 深夜模式克制的微暗氛围光
     —— 永远是静谧高级感，绝不做杀马特高饱和霓虹
   - LRU 内存缓存（64 条）+ 并发 in-flight 去重
   - 跨域 taint / 加载失败 / 纯黑白漫画封面：优雅回退页间暖金，绝不抛异常
   ========================================================================== */

/** 页间品牌暖金 —— 任何异常路径的统一回退色（与 tokens 暖纸主题同族） */
const FALLBACK_RGB = { r: 176, g: 132, b: 72 };

const CACHE_LIMIT = 64;

/** url -> palette（LRU：命中即刷新到最新位置） */
const paletteCache = new Map();
/** url -> in-flight Promise（并发去重：同一封面 N 个节点同时请求只采样一次） */
const inflight = new Map();

/* ── 内部工具 ── */

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

/** sRGB [0,255] -> 相对亮度 WCAG 0..1 */
function relativeLuminance(r, g, b) {
  const conv = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * conv(r) + 0.7152 * conv(g) + 0.0722 * conv(b);
}

/** RGB -> HSL（h 0..360, s/l 0..1） */
function rgbToHsl(r, g, b) {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0));
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return { h: h * 60, s, l };
}

/** HSL -> RGB 0..255 */
function hslToRgb(h, s, l) {
  const hn = ((h % 360) + 360) % 360 / 360;
  if (s === 0) {
    const v = Math.round(l * 255);
    return { r: v, g: v, b: v };
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const conv = (tIn) => {
    let t = tIn;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return {
    r: Math.round(conv(hn + 1 / 3) * 255),
    g: Math.round(conv(hn) * 255),
    b: Math.round(conv(hn - 1 / 3) * 255),
  };
}

function rgbToHex(r, g, b) {
  const hex = (n) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, '0');
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

/**
 * 氛围漫射成品色：
 * - clampSat/clampLum 封顶饱和度与亮度，先驯服主色，再以低 alpha 溶于基底；
 *   最终视觉饱和度 = 主色饱和 × alpha，天然不可能刺眼。
 */
function composeGlow(r, g, b, { alpha, maxSat, minLum, maxLum }) {
  const { h, s, l } = rgbToHsl(r, g, b);
  const tamed = hslToRgb(h, clamp(s, 0, maxSat), clamp(l, minLum, maxLum));
  return `rgba(${tamed.r}, ${tamed.g}, ${tamed.b}, ${alpha.toFixed(3)})`;
}

/** 从采样结果聚合主色。返回 null 表示「无可辨识色彩」（纯黑白漫画等）。 */
function aggregateDominant(pixels) {
  // pixels: Uint8ClampedArray RGBA 序列
  let wr = 0, wg = 0, wb = 0, wTotal = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
    const a = pixels[i + 3];
    if (a < 96) continue; // 透明像素无意义
    const lum = relativeLuminance(r, g, b);
    if (lum < 0.08 || lum > 0.92) continue; // 过暗 / 过亮近白 = 背景噪声
    const { s, l } = rgbToHsl(r, g, b);
    if (s < 0.06) continue; // 灰白灰黑一律滤掉
    // 权重：中等饱和度最忠诚（极高饱和往往是印刷噪点）× 避开极端明暗
    const satScore = s >= 0.14 ? 1.4 : 1.0;
    const lumScore = 1 - Math.abs(l - 0.5) * 1.1; // 明度居中者最可靠
    const w = s * satScore * clamp(lumScore, 0.25, 1);
    wr += r * w;
    wg += g * w;
    wb += b * w;
    wTotal += w;
  }
  if (wTotal <= 0) return null; // 纯黑白漫画：无任何有色像素，诚实放弃 → 暖金回退
  return {
    r: Math.round(wr / wTotal),
    g: Math.round(wg / wTotal),
    b: Math.round(wb / wTotal),
  };
}

/**
 * v8.0 P0-3 · 亮度感知衰减核心：
 * meanLum 是封面「全图平均亮度」（含黑白像素，不再只统计有色像素）。
 * 白封面/高亮度封面在 OLED 下绝不允许泛光洗屏——
 * 漫射 alpha 随封面亮度反向强烈衰减，亮度 1.0 → 0.10，亮度 0.2 → 0.29。
 */
function oledAlphaFor(meanLum, sat) {
  const lum = clamp(Number.isFinite(meanLum) ? meanLum : 0.5, 0, 1);
  const base = 0.30 - 0.20 * Math.pow(lum, 1.3);
  const satBoost = 0.02 * clamp(sat, 0, 1);
  return clamp(base + satBoost, 0.09, 0.32);
}

/** 浅色模式同样做轻量反向衰减：亮封面在暖纸上也不再盖掉卡片边界 */
function lightAlphaFor(meanLum, sat) {
  const lum = clamp(Number.isFinite(meanLum) ? meanLum : 0.5, 0, 1);
  const base = 0.22 - 0.10 * Math.pow(lum, 1.6);
  const satBoost = 0.02 * clamp(sat, 0, 1);
  return clamp(base + satBoost, 0.10, 0.22);
}

function buildPalette(base, fallback, stats = {}) {
  const { r, g, b } = base;
  const hex = rgbToHex(r, g, b);
  const luminance = relativeLuminance(r, g, b);
  const meanLum = clamp(Number.isFinite(stats.meanLum) ? stats.meanLum : luminance, 0, 1);
  const meanSat = clamp(Number.isFinite(stats.meanSat) ? stats.meanSat : rgbToHsl(r, g, b).s, 0, 1);

  // 暖纸浅色：主色混暖纸基底 #FAF7F2，alpha 0.10–0.22（亮度感知），饱和封顶 0.42
  const sat = rgbToHsl(r, g, b).s;
  const cssLight = composeGlow(r, g, b, {
    alpha: lightAlphaFor(meanLum, sat),
    maxSat: 0.42,
    minLum: 0.24,
    maxLum: 0.72,
  });

  // OLED 深色：饱和封顶 0.55、亮度钳制 0.30–0.62，alpha 亮度感知 0.09–0.32
  const cssDark = composeGlow(r, g, b, {
    alpha: oledAlphaFor(meanLum, sat),
    maxSat: 0.55,
    minLum: 0.30,
    maxLum: 0.62,
  });

  // 强调色：亮度拉进可读区间（浅底用深一档，深底用亮一档由消费端自行选择）
  const { h, s } = rgbToHsl(r, g, b);
  const accent = hslToRgb(h, clamp(s, 0.24, 0.62), 0.46);
  const accentCss = rgbToHex(accent.r, accent.g, accent.b);

  return {
    r, g, b,
    hex,
    cssLight,
    cssDark,
    accentCss,
    luminance,
    meanLum,
    meanSat,
    fallback: Boolean(fallback),
  };
}

function paletteFromImage(img, { sampleW = 24, sampleH = 36 } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = sampleW;
  canvas.height = sampleH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  // 居中 cover 裁切采样：封面边缘常是纯色边框/出版社条带
  const iw = img.naturalWidth || img.width || sampleW;
  const ih = img.naturalHeight || img.height || sampleH;
  const insetX = iw * 0.12, insetY = ih * 0.08;
  const sw = Math.max(1, iw - insetX * 2), sh = Math.max(1, ih - insetY * 2);
  ctx.drawImage(img, insetX, insetY, sw, sh, 0, 0, sampleW, sampleH);
  let data;
  try {
    data = ctx.getImageData(0, 0, sampleW, sampleH).data;
  } catch {
    // cross-origin taint —— 调用方回退
    return null;
  }

  // v8.0 P0-3：全图平均亮度/饱和度统计（含黑白像素）——亮度感知衰减的依据
  let lumSum = 0;
  let satSum = 0;
  let counted = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 32) continue;
    lumSum += relativeLuminance(data[i], data[i + 1], data[i + 2]);
    satSum += rgbToHsl(data[i], data[i + 1], data[i + 2]).s;
    counted += 1;
  }
  const stats = counted > 0
    ? { meanLum: lumSum / counted, meanSat: satSum / counted }
    : { meanLum: 0.5, meanSat: 0 };

  const dominant = aggregateDominant(data);
  return { dominant, stats };
}

function loadImageElement(img, timeoutMs) {
  if (img.complete && (img.naturalWidth || img.width) > 2) {
    return Promise.resolve(img);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ambient: image load timeout')), timeoutMs);
    const onLoad = () => { clearTimeout(timer); resolve(img); };
    const onErr = () => { clearTimeout(timer); reject(new Error('ambient: image failed to load')); };
    img.addEventListener('load', onLoad, { once: true });
    img.addEventListener('error', onErr, { once: true });
  });
}

/* ── 公开 API ── */

/**
 * extractCoverAmbient(source, opts?) -> Promise<palette>
 *
 * @param {HTMLImageElement|string} source 已加载/加载中的 <img> 或图片 URL
 * @param {object} [opts]
 * @param {number} [opts.sampleW=24]   采样宽度（越小越省）
 * @param {number} [opts.sampleH=36]   采样高度
 * @param {boolean} [opts.crossOrigin=false] URL 来源跨域且服务端允许 CORS 时置 true
 * @param {number} [opts.timeoutMs=6000]     URL 加载超时
 *
 * resolve: {
 *   r, g, b,        // 加权主色 0-255
 *   hex,            // 主色十六进制
 *   cssLight,       // 暖纸浅色模式氛围色 rgba(...)（alpha 0.14-0.22）
 *   cssDark,        // OLED 深色模式氛围色 rgba(...)（alpha 0.22-0.32）
 *   accentCss,      // 低饱和强调色十六进制（徽章/进度等点缀用）
 *   luminance,      // 主色 WCAG 相对亮度 0-1
 *   fallback,       // true = 走了品牌暖金回退（加载失败/跨域/纯黑白封面）
 * }
 * 任何失败路径都 resolve（绝不 reject、绝不未捕获异常），fallback=true。
 */
export function extractCoverAmbient(source, opts = {}) {
  const { sampleW = 24, sampleH = 36, crossOrigin = false, timeoutMs = 6000 } = opts;
  const fallbackPalette = () => buildPalette(FALLBACK_RGB, true);

  // 纯黑白封面也共享 fallback 缓存位即可——按 url 缓存足够，fallback 结果本身稳定
  let cacheKey = null;
  if (typeof source === 'string') {
    cacheKey = `url:${source}`;
  } else if (source && typeof source === 'object' && source.currentSrc) {
    cacheKey = `url:${source.currentSrc}`;
  } else if (source && typeof source === 'object' && source.src) {
    cacheKey = `url:${source.src}`;
  }

  if (cacheKey && paletteCache.has(cacheKey)) {
    const hit = paletteCache.get(cacheKey);
    paletteCache.delete(cacheKey);
    paletteCache.set(cacheKey, hit); // LRU 刷新
    return Promise.resolve(hit);
  }
  if (cacheKey && inflight.has(cacheKey)) {
    return inflight.get(cacheKey);
  }

  const work = (async () => {
    try {
      let img = null;
      if (typeof source === 'string') {
        img = new Image();
        if (crossOrigin) img.crossOrigin = 'anonymous';
        img.decoding = 'async';
        const loaded = loadImageElement(img, timeoutMs);
        img.src = source;
        await loaded;
      } else if (source && typeof source === 'object' && typeof source.naturalWidth === 'number') {
        img = source;
        await loadImageElement(img, timeoutMs);
      } else {
        return fallbackPalette();
      }

      if (!img || (img.naturalWidth || img.width) <= 2) return fallbackPalette();
      const sampled = paletteFromImage(img, { sampleW, sampleH });
      if (!sampled || !sampled.dominant) {
        // 纯黑白/无彩封面：暖金回退，但带上真实亮度统计——
        // 白封面在 OLED 下依旧强烈衰减成克制的微光，绝不泛白
        const fallback = buildPalette(FALLBACK_RGB, true, sampled?.stats || {});
        return fallback;
      }
      return buildPalette(sampled.dominant, false, sampled.stats);
    } catch {
      return fallbackPalette();
    }
  })();

  const tracked = work.then((palette) => {
    if (cacheKey) {
      inflight.delete(cacheKey);
      paletteCache.set(cacheKey, palette);
      if (paletteCache.size > CACHE_LIMIT) {
        // LRU 淘汰最旧条目（Map 保持插入序）
        const oldest = paletteCache.keys().next().value;
        paletteCache.delete(oldest);
      }
    }
    return palette;
  }).catch(() => fallbackPalette()); // 双保险，永远不会向上抛

  if (cacheKey) inflight.set(cacheKey, tracked);
  return tracked;
}

/**
 * applyAmbientGlow(containerEl, palette) -> boolean
 *
 * 给容器写入氛围色 CSS 变量并平滑启用 .has-ambient-glow：
 *   --ambient-rgb    "r, g, b"   供消费端自由组合
 *   --ambient-light  浅色模式成品 rgba(...)
 *   --ambient-dark   深色模式成品 rgba(...)
 *   --ambient-accent 低饱和强调色 #rrggbb
 *
 * palette 传 null/undefined 时平滑撤掉氛围层。返回是否实际生效。
 * 容器内若不存在 .ambient-glow-backdrop 子层会自动补建（见 css/motion.css）。
 */
export function applyAmbientGlow(containerEl, palette) {
  if (!containerEl || !containerEl.style) return false;
  try {
    if (!palette) {
      containerEl.classList.remove('has-ambient-glow');
      containerEl.style.removeProperty('--ambient-rgb');
      containerEl.style.removeProperty('--ambient-light');
      containerEl.style.removeProperty('--ambient-dark');
      containerEl.style.removeProperty('--ambient-accent');
      containerEl.style.removeProperty('--ambient-lum');
      containerEl.style.removeProperty('--ambient-alpha-dark');
      containerEl.style.removeProperty('--ambient-alpha-light');
      return false;
    }
    const { r, g, b } = palette;
    containerEl.style.setProperty('--ambient-rgb', `${r}, ${g}, ${b}`);
    containerEl.style.setProperty('--ambient-light', palette.cssLight);
    containerEl.style.setProperty('--ambient-dark', palette.cssDark);
    containerEl.style.setProperty('--ambient-accent', palette.accentCss);
    // v8.0 P0-3：把封面真实亮度与亮度感知 alpha 暴露给 CSS，
    // 漫射强度随封面亮度反向衰减（亮封面克制微光，暗封面才允许氤氲氛围）
    const lum = clamp(Number.isFinite(palette.meanLum) ? palette.meanLum : palette.luminance, 0, 1);
    containerEl.style.setProperty('--ambient-lum', lum.toFixed(3));
    const sat = clamp(Number.isFinite(palette.meanSat) ? palette.meanSat : rgbToHsl(r, g, b).s, 0, 1);
    containerEl.style.setProperty('--ambient-alpha-dark', oledAlphaFor(lum, rgbToHsl(r, g, b).s + sat * 0.5).toFixed(3));
    containerEl.style.setProperty('--ambient-alpha-light', lightAlphaFor(lum, sat).toFixed(3));

    // backdrop 是 absolute 定位：容器若还是 static 才内联补 relative，
    // sticky/fixed/absolute 容器原样保留，绝不破坏既有定位语义
    containerEl.classList.add('ambient-glow-surface');
    if (getComputedStyle(containerEl).position === 'static') {
      containerEl.style.position = 'relative';
    }

    // 确保 backdrop 层存在（容器首个子元素，absolute inset 0，绝不干涉布局）
    if (!containerEl.querySelector(':scope > .ambient-glow-backdrop')) {
      const backdrop = document.createElement('div');
      backdrop.className = 'ambient-glow-backdrop';
      backdrop.setAttribute('aria-hidden', 'true');
      containerEl.insertBefore(backdrop, containerEl.firstChild);
    }

    if (!containerEl.classList.contains('has-ambient-glow')) {
      // 双 rAF：变量先落位，类名下一帧再加 —— opacity 从 0 平滑滑入，绝无闪跳
      const el = containerEl;
      requestAnimationFrame(() => {
        if (!el.isConnected) return;
        requestAnimationFrame(() => {
          if (!el.isConnected) return;
          el.classList.add('has-ambient-glow');
        });
      });
    }
    return true;
  } catch {
    return false;
  }
}

/** 清空取色缓存（主题大切换/内存紧张时可选调用）。 */
export function clearAmbientCache() {
  paletteCache.clear();
}
