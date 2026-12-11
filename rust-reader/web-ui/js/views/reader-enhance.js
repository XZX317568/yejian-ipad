/* ==========================================================================
   页间 v6.3 · 智能图像增强与护眼滤镜模块（reader-enhance.js）
   - 精准自动裁白边/黑边（离屏 Canvas 降采样异步检测，单边上限 18%，按 URL 缓存）
   - 深夜防刺眼压白底（关闭 / 柔和 / 深度，非反色不毁画风）
   - 老漫画质增强（可逆对比度 90%~130%、暖色护眼 0%~40%、画面亮度 60%~115%）
   - localStorage 持久化（yejian_reader_enhance_v1），实时无闪烁生效
   ========================================================================== */

export const ENHANCE_STORAGE_KEY = 'yejian_reader_enhance_v1';

export const DEFAULT_ENHANCE_STATE = Object.freeze({
  autoCrop: false,
  nightDim: 'off', // 'off' | 'soft' | 'deep'
  contrast: 100,   // 90..130
  warmth: 0,       // 0..40
  brightness: 100, // 60..115
});

const NIGHT_DIM_PRESETS = Object.freeze({
  off: {
    label: '关闭',
    brightnessFactor: 1.0,
    contrastFactor: 1.0,
    sepia: 0,
    dimAlpha: 0,
    warmthBonus: 0,
  },
  soft: {
    label: '柔和',
    brightnessFactor: 0.86,
    contrastFactor: 0.98,
    sepia: 6,
    dimAlpha: 0.10,
    warmthBonus: 4,
  },
  deep: {
    label: '深度',
    brightnessFactor: 0.72,
    contrastFactor: 0.95,
    sepia: 12,
    dimAlpha: 0.22,
    warmthBonus: 8,
  },
});

const MAX_CROP_RATIO = 0.18;       // 安全单边最大裁切上限 18%，绝不误切漫画主体与气泡
const MIN_EFFECTIVE_CROP = 0.012;  // 极小边距忽略，避免无意义缩放
const CROP_SAFE_BACKOFF = 0.004;   // 向外回退 0.4% 保护漫画黑框线条
const SAMPLE_MAX_DIM = 160;        // 离屏降采样最大边长，兼顾精度与零阻塞性能
const CROP_CACHE_LIMIT = 240;      // URL 裁切结果 LRU 缓存上限

const ZERO_CROP = Object.freeze({ top: 0, right: 0, bottom: 0, left: 0 });
const cropCache = new Map();
const pendingDetections = new Map();

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

export function normalizeEnhanceState(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const nightDim = ['off', 'soft', 'deep'].includes(src.nightDim) ? src.nightDim : 'off';
  const contrastRaw = Number(src.contrast);
  const warmthRaw = Number(src.warmth);
  const brightnessRaw = Number(src.brightness);

  return {
    autoCrop: Boolean(src.autoCrop),
    nightDim,
    contrast: Number.isFinite(contrastRaw) ? clamp(Math.round(contrastRaw), 90, 130) : DEFAULT_ENHANCE_STATE.contrast,
    warmth: Number.isFinite(warmthRaw) ? clamp(Math.round(warmthRaw), 0, 40) : DEFAULT_ENHANCE_STATE.warmth,
    brightness: Number.isFinite(brightnessRaw) ? clamp(Math.round(brightnessRaw), 60, 115) : DEFAULT_ENHANCE_STATE.brightness,
  };
}

export function loadEnhanceState() {
  try {
    const raw = window.localStorage?.getItem(ENHANCE_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_ENHANCE_STATE };
    return normalizeEnhanceState(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_ENHANCE_STATE };
  }
}

export function saveEnhanceState(state) {
  const normalized = normalizeEnhanceState(state);
  try {
    window.localStorage?.setItem(ENHANCE_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // 忽略隐私模式或配额异常
  }
  return normalized;
}

export function isEnhanceDefault(state) {
  const s = normalizeEnhanceState(state);
  return !s.autoCrop
    && s.nightDim === 'off'
    && s.contrast === 100
    && s.warmth === 0
    && s.brightness === 100;
}

export function getEnhanceBadges(state) {
  const s = normalizeEnhanceState(state);
  const badges = [];
  if (s.autoCrop) badges.push('自动裁边');
  if (s.nightDim !== 'off') {
    const preset = NIGHT_DIM_PRESETS[s.nightDim];
    badges.push(`深夜${preset ? preset.label : ''}`);
  }
  if (s.contrast !== 100) badges.push(`对比 ${s.contrast}%`);
  if (s.warmth > 0) badges.push(`暖色 ${s.warmth}%`);
  if (s.brightness !== 100) badges.push(`亮度 ${s.brightness}%`);
  return badges;
}

/**
 * 计算组合后的图片 CSS filter 字符串（深夜压白 + 对比度 + 亮度，非反色不毁画风）
 */
export function buildEnhanceFilterCss(state) {
  const s = normalizeEnhanceState(state);
  const dim = NIGHT_DIM_PRESETS[s.nightDim] || NIGHT_DIM_PRESETS.off;

  const effBrightness = clamp(Math.round(s.brightness * dim.brightnessFactor), 45, 125);
  const effContrast = clamp(Math.round(s.contrast * dim.contrastFactor), 80, 135);

  const parts = [];
  if (effBrightness !== 100) parts.push(`brightness(${effBrightness}%)`);
  if (effContrast !== 100) parts.push(`contrast(${effContrast}%)`);
  if (dim.sepia > 0) parts.push(`sepia(${dim.sepia}%)`);
  return parts.length ? parts.join(' ') : 'none';
}

/**
 * 应用护眼滤镜、暖色叠层、深夜压白底与自动裁边开关到整个阅读器根节点
 */
export function applyEnhanceToRoot(root, state) {
  if (!root) return;
  const s = normalizeEnhanceState(state);
  const dim = NIGHT_DIM_PRESETS[s.nightDim] || NIGHT_DIM_PRESETS.off;

  root.classList.toggle('is-crop', s.autoCrop);
  root.dataset.nightDim = s.nightDim;

  // 暖色纸色调叠层（用户暖色滑块 + 深夜压白微暖加成）
  const warmthTint = root.querySelector('.reader-warmth-tint');
  if (warmthTint) {
    const totalWarmth = clamp(s.warmth + dim.warmthBonus, 0, 46);
    const alpha = clamp(totalWarmth / 100, 0, 0.44);
    warmthTint.style.backgroundColor = `rgba(255, 178, 86, ${alpha.toFixed(3)})`;
  }

  // 深夜柔和压白底蒙层（温和压低高光，不改变暗部线条层次）
  const dimTint = root.querySelector('.reader-dim-tint');
  if (dimTint) {
    dimTint.style.backgroundColor = dim.dimAlpha > 0
      ? `rgba(22, 19, 16, ${dim.dimAlpha.toFixed(3)})`
      : 'rgba(22, 19, 16, 0)';
  }

  const filterCss = buildEnhanceFilterCss(s);
  root.querySelectorAll('.reader-page-img').forEach((img) => {
    img.style.filter = filterCss;
    applyCropToImage(img, s.autoCrop);
  });
}

function setCropCache(url, box) {
  if (!url) return;
  if (cropCache.has(url)) {
    cropCache.delete(url);
  } else if (cropCache.size >= CROP_CACHE_LIMIT) {
    const oldestKey = cropCache.keys().next().value;
    if (oldestKey !== undefined) cropCache.delete(oldestKey);
  }
  cropCache.set(url, box);
}

function scheduleIdle(fn) {
  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(() => fn(), { timeout: 120 });
  } else {
    setTimeout(fn, 0);
  }
}

/**
 * 判断像素是否近似纯白或纯黑（支持白底漫画与黑底条漫/扫描页）
 */
function classifyEdgeTone(r, g, b, a) {
  if (a < 24) return 'transparent';
  const maxC = Math.max(r, g, b);
  const minC = Math.min(r, g, b);
  if (maxC - minC > 18) return 'content';
  const lum = (r * 299 + g * 587 + b * 114) / 1000;
  if (lum >= 240) return 'white';
  if (lum <= 18) return 'black';
  return 'content';
}

function isPixelMatchingEdge(data, offset, edgeMode) {
  const r = data[offset];
  const g = data[offset + 1];
  const b = data[offset + 2];
  const a = data[offset + 3];
  if (a < 24) return true;
  const maxC = Math.max(r, g, b);
  const minC = Math.min(r, g, b);
  if (maxC - minC > 20) return false;
  const lum = (r * 299 + g * 587 + b * 114) / 1000;
  if (edgeMode === 'white') return lum >= 236;
  if (edgeMode === 'black') return lum <= 22;
  return false;
}

/**
 * 检测图像四边外缘的主色调（white / black / null）
 */
function detectEdgeMode(data, w, h) {
  let whiteCount = 0;
  let blackCount = 0;
  let total = 0;

  const samplePoint = (x, y) => {
    const off = (y * w + x) * 4;
    const tone = classifyEdgeTone(data[off], data[off + 1], data[off + 2], data[off + 3]);
    if (tone === 'white') whiteCount += 1;
    else if (tone === 'black') blackCount += 1;
    total += 1;
  };

  const stepX = Math.max(1, Math.floor(w / 16));
  const stepY = Math.max(1, Math.floor(h / 16));
  for (let x = 0; x < w; x += stepX) {
    samplePoint(x, 0);
    samplePoint(x, h - 1);
  }
  for (let y = 0; y < h; y += stepY) {
    samplePoint(0, y);
    samplePoint(w - 1, y);
  }

  if (total === 0) return null;
  if (whiteCount / total >= 0.65) return 'white';
  if (blackCount / total >= 0.65) return 'black';
  return null;
}

/**
 * 同步在离屏 Canvas 上降采样扫描四边均匀白边/黑边
 */
function computeCropBoxSync(img) {
  const natW = img.naturalWidth || 0;
  const natH = img.naturalHeight || 0;
  if (natW < 32 || natH < 32) return ZERO_CROP;

  const scale = Math.min(1, SAMPLE_MAX_DIM / Math.max(natW, natH));
  const w = Math.max(16, Math.round(natW * scale));
  const h = Math.max(16, Math.round(natH * scale));

  let data;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return ZERO_CROP;
    ctx.drawImage(img, 0, 0, w, h);
    data = ctx.getImageData(0, 0, w, h).data;
  } catch {
    // 跨域图片无法读取像素时安全降级，绝不抛错
    return ZERO_CROP;
  }

  const edgeMode = detectEdgeMode(data, w, h);
  if (!edgeMode) return ZERO_CROP;

  const maxRowOutliers = Math.max(1, Math.floor(w * 0.012));
  const maxColOutliers = Math.max(1, Math.floor(h * 0.012));
  const maxTopBottom = Math.floor(h * MAX_CROP_RATIO);
  const maxLeftRight = Math.floor(w * MAX_CROP_RATIO);

  const isRowBlank = (y) => {
    let outliers = 0;
    const rowOff = y * w * 4;
    for (let x = 0; x < w; x++) {
      if (!isPixelMatchingEdge(data, rowOff + x * 4, edgeMode)) {
        outliers += 1;
        if (outliers > maxRowOutliers) return false;
      }
    }
    return true;
  };

  const isColBlank = (x) => {
    let outliers = 0;
    for (let y = 0; y < h; y++) {
      if (!isPixelMatchingEdge(data, (y * w + x) * 4, edgeMode)) {
        outliers += 1;
        if (outliers > maxColOutliers) return false;
      }
    }
    return true;
  };

  let topPx = 0;
  while (topPx < maxTopBottom && isRowBlank(topPx)) topPx += 1;

  let bottomPx = 0;
  while (bottomPx < maxTopBottom && isRowBlank(h - 1 - bottomPx)) bottomPx += 1;

  let leftPx = 0;
  while (leftPx < maxLeftRight && isColBlank(leftPx)) leftPx += 1;

  let rightPx = 0;
  while (rightPx < maxLeftRight && isColBlank(w - 1 - rightPx)) rightPx += 1;

  const refine = (px, total) => {
    const ratio = px / total;
    if (ratio < MIN_EFFECTIVE_CROP) return 0;
    return clamp(Number((ratio - CROP_SAFE_BACKOFF).toFixed(4)), 0, MAX_CROP_RATIO);
  };

  const box = {
    top: refine(topPx, h),
    right: refine(rightPx, w),
    bottom: refine(bottomPx, h),
    left: refine(leftPx, w),
  };

  if (box.top + box.right + box.bottom + box.left < MIN_EFFECTIVE_CROP) {
    return ZERO_CROP;
  }
  return box;
}

/**
 * 异步检测图片白边/黑边并按 URL 缓存
 */
export function detectAutoCrop(img) {
  const url = img?.currentSrc || img?.src || '';
  if (!url) return Promise.resolve(ZERO_CROP);
  if (cropCache.has(url)) return Promise.resolve(cropCache.get(url));
  if (pendingDetections.has(url)) return pendingDetections.get(url);

  const promise = new Promise((resolve) => {
    scheduleIdle(() => {
      const box = computeCropBoxSync(img);
      setCropCache(url, box);
      pendingDetections.delete(url);
      resolve(box);
    });
  });
  pendingDetections.set(url, promise);
  return promise;
}

function clearImageCropStyles(img) {
  if (!img) return;
  img.style.clipPath = '';
  img.style.webkitClipPath = '';
  img.style.transform = '';
  img.dataset.cropApplied = '0';
}

function applyCropBoxToImg(img, box) {
  if (!img || !box) return;
  const sum = box.top + box.right + box.bottom + box.left;
  if (sum < MIN_EFFECTIVE_CROP) {
    clearImageCropStyles(img);
    return;
  }

  const effW = Math.max(0.64, 1 - box.left - box.right);
  const effH = Math.max(0.64, 1 - box.top - box.bottom);
  const scale = clamp(Math.min(1 / effW, 1 / effH), 1, 1.32);
  const tx = ((box.right - box.left) / 2) * 100;
  const ty = ((box.bottom - box.top) / 2) * 100;

  const clipCss = `inset(${(box.top * 100).toFixed(2)}% ${(box.right * 100).toFixed(2)}% ${(box.bottom * 100).toFixed(2)}% ${(box.left * 100).toFixed(2)}%)`;
  img.style.clipPath = clipCss;
  img.style.webkitClipPath = clipCss;
  img.style.transform = `scale(${scale.toFixed(4)}) translate(${tx.toFixed(2)}%, ${ty.toFixed(2)}%)`;
  img.dataset.cropApplied = '1';
}

/**
 * 对单张阅读器图片无损应用或关闭自动裁边（支持单页/双页/条漫）
 */
export function applyCropToImage(img, enabled) {
  if (!img) return;
  if (!enabled) {
    clearImageCropStyles(img);
    return;
  }
  if (!img.complete || !img.naturalWidth) {
    return;
  }

  const url = img.currentSrc || img.src || '';
  if (url && cropCache.has(url)) {
    applyCropBoxToImg(img, cropCache.get(url));
    return;
  }

  detectAutoCrop(img).then((box) => {
    if (!img.isConnected) return;
    const root = img.closest('#reader-root');
    if (root && !root.classList.contains('is-crop')) return;
    applyCropBoxToImg(img, box);
  });
}
