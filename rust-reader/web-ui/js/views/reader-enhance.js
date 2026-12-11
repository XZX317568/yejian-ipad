/* ==========================================================================
   页间 v6.6 · 智能图像增强与护眼滤镜模块（reader-enhance.js）
   - 精准自动裁白边/黑边（离屏 Canvas 降采样异步检测，单边上限 18%，按 URL 缓存）
   - 深夜防刺眼压白底（关闭 / 柔和 / 深度，非反色不毁画风）
   - Chunky/CDisplayEx 专业漫画色彩校正（原彩 / 经典黑白墨水 / 老漫去泛黄 + 饱和度 50%~140%）
   - 老漫画质增强（可逆对比度 90%~130%、暖色护眼 0%~40%、画面亮度 60%~115%）
   - localStorage 持久化（yejian_reader_enhance_v1），实时无闪烁生效
   ========================================================================== */

export const ENHANCE_STORAGE_KEY = 'yejian_reader_enhance_v1';

export const DEFAULT_ENHANCE_STATE = Object.freeze({
  autoCrop: false,
  nightDim: 'off',       // 'off' | 'soft' | 'deep'
  colorMode: 'original', // 'original' | 'eink' | 'deyellow'
  saturation: 100,       // 50..140
  contrast: 100,         // 90..130
  warmth: 0,             // 0..40
  brightness: 100,       // 60..115
});

export const COLOR_MODE_PRESETS = Object.freeze({
  original: {
    label: '原彩',
    badge: '',
    brightnessFactor: 1.0,
    contrastFactor: 1.0,
    grayscale: 0,
    saturateFactor: 1.0,
    hueRotate: 0,
  },
  eink: {
    label: '黑白墨水',
    badge: '黑白墨水',
    brightnessFactor: 1.04,
    contrastFactor: 1.12,
    grayscale: 100,
    saturateFactor: 1.0,
    hueRotate: 0,
  },
  deyellow: {
    label: '去泛黄',
    badge: '去泛黄',
    brightnessFactor: 1.06,
    contrastFactor: 1.08,
    grayscale: 0,
    saturateFactor: 0.72,
    hueRotate: -4,
  },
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
  const colorMode = ['original', 'eink', 'deyellow'].includes(src.colorMode) ? src.colorMode : 'original';
  const saturationRaw = Number(src.saturation);
  const contrastRaw = Number(src.contrast);
  const warmthRaw = Number(src.warmth);
  const brightnessRaw = Number(src.brightness);

  return {
    autoCrop: Boolean(src.autoCrop),
    nightDim,
    colorMode,
    saturation: Number.isFinite(saturationRaw) ? clamp(Math.round(saturationRaw), 50, 140) : DEFAULT_ENHANCE_STATE.saturation,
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
    && s.colorMode === 'original'
    && s.saturation === 100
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
  if (s.colorMode !== 'original') {
    const modePreset = COLOR_MODE_PRESETS[s.colorMode];
    badges.push(modePreset ? modePreset.badge : s.colorMode);
  }
  if (s.colorMode !== 'eink' && s.saturation !== 100) badges.push(`饱和 ${s.saturation}%`);
  if (s.contrast !== 100) badges.push(`对比 ${s.contrast}%`);
  if (s.warmth > 0) badges.push(`暖色 ${s.warmth}%`);
  if (s.brightness !== 100) badges.push(`亮度 ${s.brightness}%`);
  return badges;
}

/**
 * 计算组合后的图片 CSS filter 字符串（色彩模式 + 饱和度 + 深夜压白 + 对比度 + 亮度，非反色不毁画风）
 */
export function buildEnhanceFilterCss(state) {
  const s = normalizeEnhanceState(state);
  const dim = NIGHT_DIM_PRESETS[s.nightDim] || NIGHT_DIM_PRESETS.off;
  const mode = COLOR_MODE_PRESETS[s.colorMode] || COLOR_MODE_PRESETS.original;

  const effBrightness = clamp(Math.round(s.brightness * dim.brightnessFactor * mode.brightnessFactor), 45, 130);
  const effContrast = clamp(Math.round(s.contrast * dim.contrastFactor * mode.contrastFactor), 80, 145);
  const effSaturation = clamp(Math.round(s.saturation * mode.saturateFactor), 35, 160);

  const parts = [];
  if (effBrightness !== 100) parts.push(`brightness(${effBrightness}%)`);
  if (effContrast !== 100) parts.push(`contrast(${effContrast}%)`);
  if (mode.grayscale > 0) {
    parts.push(`grayscale(${mode.grayscale}%)`);
  } else if (effSaturation !== 100) {
    parts.push(`saturate(${effSaturation}%)`);
  }
  if (mode.hueRotate !== 0) parts.push(`hue-rotate(${mode.hueRotate}deg)`);
  if (dim.sepia > 0) parts.push(`sepia(${dim.sepia}%)`);
  return parts.length ? parts.join(' ') : 'none';
}

const rootEnhancerBindings = new WeakMap();

function updateBadgeAndResetInPopover(root, state) {
  const pop = root.querySelector('.reader-popover');
  if (!pop) return;

  const badgeEl = pop.querySelector('#aa-enhance-badge');
  if (badgeEl) {
    const badges = getEnhanceBadges(state);
    badgeEl.innerHTML = '';
    const span = document.createElement('span');
    if (badges.length) {
      span.className = 'badge badge-amber';
      span.textContent = badges.join(' · ');
    } else {
      span.className = 'text-muted';
      span.style.fontSize = '11px';
      span.textContent = '原画未修饰';
    }
    badgeEl.appendChild(span);
  }

  const actions = pop.querySelector('.pop-enhance-actions');
  if (!actions) return;
  const existingReset = actions.querySelector('#aa-enhance-reset-btn');
  const isDefault = isEnhanceDefault(state);

  if (!isDefault && !existingReset) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pop-enhance-reset';
    btn.id = 'aa-enhance-reset-btn';
    btn.textContent = '恢复默认';
    btn.addEventListener('click', () => {
      const binding = rootEnhancerBindings.get(root);
      const target = binding?.liveState || state;
      Object.assign(target, DEFAULT_ENHANCE_STATE);
      const saved = saveEnhanceState(target);
      Object.assign(target, saved);
      applyEnhanceToRoot(root, target);
      syncColorControlsInPopover(root, target);
      updateBadgeAndResetInPopover(root, target);
    });
    actions.appendChild(btn);
  } else if (isDefault && existingReset) {
    existingReset.remove();
  }
}

function syncColorControlsInPopover(root, state) {
  const s = normalizeEnhanceState(state);
  const seg = root.querySelector('#aa-colormode-seg');
  if (seg) {
    seg.querySelectorAll('[data-color-mode]').forEach((btn) => {
      const shouldActive = btn.dataset.colorMode === s.colorMode;
      if (btn.classList.contains('active') !== shouldActive) {
        btn.classList.toggle('active', shouldActive);
      }
    });
  }

  const satInput = root.querySelector('#aa-saturation');
  const satVal = root.querySelector('#aa-saturation-val');
  const satWrap = root.querySelector('#aa-saturation-wrap');
  const isEink = s.colorMode === 'eink';
  if (satInput) {
    const nextVal = String(s.saturation);
    if (satInput.value !== nextVal) satInput.value = nextVal;
    if (satInput.disabled !== isEink) satInput.disabled = isEink;
  }
  if (satVal) {
    const nextText = isEink ? '黑白' : `${s.saturation}%`;
    if (satVal.textContent !== nextText) satVal.textContent = nextText;
  }
  if (satWrap) {
    const nextOpacity = isEink ? '0.52' : '';
    if (satWrap.style.opacity !== nextOpacity) satWrap.style.opacity = nextOpacity;
  }
}

function mountColorControlsInPopover(root) {
  const host = root.querySelector('#reader-aa-host');
  if (!host) return;
  const brightnessEl = host.querySelector('#aa-brightness');
  if (!brightnessEl) return;
  const section = brightnessEl.closest('.pop-section');
  if (!section) return;

  const binding = rootEnhancerBindings.get(root);
  const getLiveState = () => {
    if (binding?.liveState && typeof binding.liveState === 'object') {
      return binding.liveState;
    }
    return loadEnhanceState();
  };

  if (section.querySelector('#aa-colormode-seg')) {
    syncColorControlsInPopover(root, getLiveState());
    return;
  }

  if (binding?.observer) binding.observer.disconnect();
  try {
    const s = normalizeEnhanceState(getLiveState());

    const commitLocalPatch = (patch) => {
      const live = getLiveState();
      const next = saveEnhanceState({ ...live, ...patch });
      if (live && typeof live === 'object') {
        Object.assign(live, next);
      }
      applyEnhanceToRoot(root, live);
      syncColorControlsInPopover(root, live);
      updateBadgeAndResetInPopover(root, live);
    };

    // 1. 色彩模式 3 档分段按钮（原彩 / 黑白墨水 / 去泛黄）
    const colorRow = document.createElement('div');
    colorRow.className = 'pop-row';
    colorRow.style.marginTop = '2px';
    colorRow.innerHTML = `
      <div>
        <div class="pop-label">色彩模式</div>
        <div class="text-muted" style="font-size:11px;">墨水屏高通透黑白与老漫去泛黄校正</div>
      </div>
      <div class="segmented" id="aa-colormode-seg">
        <button type="button" class="segmented-item ${s.colorMode === 'original' ? 'active' : ''}" data-color-mode="original">原彩</button>
        <button type="button" class="segmented-item ${s.colorMode === 'eink' ? 'active' : ''}" data-color-mode="eink">黑白墨水</button>
        <button type="button" class="segmented-item ${s.colorMode === 'deyellow' ? 'active' : ''}" data-color-mode="deyellow">去泛黄</button>
      </div>
    `;

    colorRow.querySelectorAll('#aa-colormode-seg [data-color-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        commitLocalPatch({ colorMode: btn.dataset.colorMode });
      });
    });

    const nightDimRow = section.querySelector('#aa-nightdim-seg')?.closest('.pop-row');
    if (nightDimRow && nightDimRow.parentNode === section) {
      nightDimRow.insertAdjacentElement('afterend', colorRow);
    } else {
      section.appendChild(colorRow);
    }

    // 2. 彩漫饱和度滑块（50%~140%，默认 100%）
    const satWrap = document.createElement('div');
    satWrap.id = 'aa-saturation-wrap';
    satWrap.innerHTML = `
      <div class="pop-row">
        <span class="pop-label">画面饱和度</span>
        <span class="pop-value-num" id="aa-saturation-val">${s.colorMode === 'eink' ? '黑白' : `${s.saturation}%`}</span>
      </div>
      <input type="range" class="pop-slider" id="aa-saturation" min="50" max="140" step="5" value="${s.saturation}" />
    `;

    const satInput = satWrap.querySelector('#aa-saturation');
    satInput?.addEventListener('input', () => {
      const val = Number(satInput.value);
      commitLocalPatch({ saturation: val });
    });

    const brightnessWrap = brightnessEl.parentElement;
    if (brightnessWrap && brightnessWrap.parentNode === section) {
      brightnessWrap.insertAdjacentElement('afterend', satWrap);
    } else {
      section.appendChild(satWrap);
    }

    syncColorControlsInPopover(root, s);
  } finally {
    if (binding?.observer && binding.observedHost && binding.observedHost.isConnected) {
      binding.observer.observe(binding.observedHost, { childList: true });
    }
  }
}

function ensurePopoverObserver(root, state) {
  if (!root || typeof MutationObserver !== 'function') return;
  const host = root.querySelector('#reader-aa-host');
  let binding = rootEnhancerBindings.get(root);

  if (!binding) {
    const observer = new MutationObserver(() => {
      mountColorControlsInPopover(root);
    });
    binding = { observer, liveState: state, observedHost: null };
    rootEnhancerBindings.set(root, binding);
  } else if (state && typeof state === 'object') {
    binding.liveState = state;
  }

  if (host && binding.observedHost !== host) {
    binding.observer.disconnect();
    binding.observedHost = host;
    binding.observer.observe(host, { childList: true });
  }

  if (host) {
    mountColorControlsInPopover(root);
  }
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
  root.dataset.colorMode = s.colorMode;

  ensurePopoverObserver(root, state);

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

  const baseFilter = buildEnhanceFilterCss(s);
  const extraFilter = String(root.dataset.extraFilter || '').trim();
  const filterCss = extraFilter
    ? (baseFilter === 'none' ? extraFilter : `${baseFilter} ${extraFilter}`)
    : baseFilter;
  root.querySelectorAll('.reader-page-img, .strip-page-img').forEach((img) => {
    img.style.filter = filterCss;
    if (!img.closest('.is-split-half')) {
      applyCropToImage(img, s.autoCrop);
    }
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
