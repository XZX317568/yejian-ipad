/* ==========================================================================
   页间 v6 · 漫画翻译真排版引擎与智能视觉样式解析器
   - 独立模块化封装，服务于 translate-overlay.js
   - 二分字号拟合（基于真实 DOM scrollWidth / scrollHeight）
   - 竖排 CJK 标点规范化与纵中横（tate-chu-yoko）处理
   - 柔边椭圆/圆角补丁、描边拟声词、浮签招牌与保留原图样式解析
   - 溢出检测与纯文本精简建议字数计算
   ========================================================================== */

const VALID_RENDER_STYLES = new Set([
  'soft_patch',
  'outlined_text',
  'floating_note',
  'keep_original',
]);

/**
 * 解析 6 位 Hex 颜色为 RGB，无效时回退默认值。
 */
export function parseHexRgb(hex, fallback = [255, 255, 255]) {
  if (typeof hex !== 'string') return fallback;
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return fallback;
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

/**
 * 计算 sRGB 相对亮度（0..1），用于选择描边与边框对比色。
 */
export function hexLuminance(hex) {
  const [r, g, b] = parseHexRgb(hex);
  const toLinear = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/**
 * 将 Hex 颜色转为指定透明度的 rgba 字符串。
 */
export function hexToRgba(hex, alpha = 1, fallback = [255, 255, 255]) {
  const [r, g, b] = parseHexRgb(hex, fallback);
  const a = Math.max(0, Math.min(1, Number(alpha) || 0));
  return `rgba(${r}, ${g}, ${b}, ${a.toFixed(3)})`;
}

/**
 * 规范化气泡的渲染样式、补丁形状与视觉 CSS 参数。
 */
export function resolveBubbleVisualMeta(bubble) {
  const kind = String(bubble?.kind || 'dialogue').toLowerCase();
  const keepOriginal = Boolean(bubble?.keep_original) || bubble?.render_style === 'keep_original';

  let renderStyle = keepOriginal ? 'keep_original' : String(bubble?.render_style || '').toLowerCase();
  if (!VALID_RENDER_STYLES.has(renderStyle)) {
    renderStyle = 'soft_patch';
  }

  let patchShape = String(bubble?.patch_shape || '').toLowerCase();
  if (patchShape !== 'ellipse' && patchShape !== 'rounded_rect') {
    patchShape = (kind === 'dialogue' || kind === 'thought') ? 'ellipse' : 'rounded_rect';
  }

  const bgColor = /^#[0-9a-fA-F]{6}$/.test(String(bubble?.bg_color || ''))
    ? bubble.bg_color
    : '#FFFFFF';
  const textColor = /^#[0-9a-fA-F]{6}$/.test(String(bubble?.text_color || ''))
    ? bubble.text_color
    : '#111111';

  const uniformity = Number.isFinite(Number(bubble?.bg_uniformity))
    ? Math.max(0, Math.min(1, Number(bubble.bg_uniformity)))
    : 0.9;

  const bgIsDark = hexLuminance(bgColor) < 0.36;
  const textIsLight = hexLuminance(textColor) > 0.52;
  const strokeColor = textIsLight ? 'rgba(12, 12, 16, 0.96)' : 'rgba(255, 255, 255, 0.97)';
  const haloColor = textIsLight ? 'rgba(0, 0, 0, 0.58)' : 'rgba(255, 255, 255, 0.68)';

  // 双层柔边羽化阴影：内层紧致贴合防锯齿，外层随底色均匀度自适应柔和过渡，复杂彩漫/暗色网点收敛防脏边
  const softShadow = uniformity >= 0.72
    ? `0 0 2.5px 1.5px ${hexToRgba(bgColor, 0.95)}, 0 0 8px 3.5px ${hexToRgba(bgColor, 0.76)}`
    : `0 0 2px 1px ${hexToRgba(bgColor, 0.92)}, 0 0 5px 2px ${hexToRgba(bgColor, 0.62)}`;

  return {
    kind,
    renderStyle,
    patchShape,
    keepOriginal,
    bgColor,
    bgIsDark,
    textColor,
    uniformity,
    strokeColor,
    haloColor,
    softShadow,
  };
}

/**
 * 将竖排译文规范化为适合 CSS `writing-mode: vertical-rl` 渲染的 HTML：
 * - 连续英文点号转为中文省略号 `……`
 * - 双位阿拉伯数字（如 13、24）与双感叹/疑问组合（!?、?!、!!、！？、？！、！！）
 *   自动包裹 `<span class="tcy">` 实现日漫标准纵中横（text-combine-upright）
 * - 保留显式换行符为 `<br>`
 */
export function formatVerticalTextHtml(rawText, escFn) {
  const normalized = String(rawText ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\.{3,}/g, '……')
    .replace(/--+/g, '——')
    .replace(/~+/g, '～');

  const lines = normalized.split('\n');
  // 避免正则后行断言，确保兼容全部版本 Safari / WKWebView
  const tcyRegex = /(\d{2})|([!！?？]{2})/g;
  const isAlnum = (ch) => Boolean(ch) && /[0-9A-Za-z]/.test(ch);

  return lines.map((line) => {
    let out = '';
    let lastIndex = 0;
    tcyRegex.lastIndex = 0;
    let m;
    while ((m = tcyRegex.exec(line)) !== null) {
      if (m[1]) {
        const prevCh = m.index > 0 ? line[m.index - 1] : '';
        const nextCh = m.index + 2 < line.length ? line[m.index + 2] : '';
        if (isAlnum(prevCh) || isAlnum(nextCh)) {
          continue;
        }
      }
      if (m.index > lastIndex) {
        out += escFn(line.slice(lastIndex, m.index));
      }
      const token = m[0]
        .replace(/！/g, '!')
        .replace(/？/g, '?');
      out += `<span class="tcy">${escFn(token)}</span>`;
      lastIndex = m.index + m[0].length;
    }
    if (lastIndex < line.length) {
      out += escFn(line.slice(lastIndex));
    }
    return out;
  }).join('<br>');
}

/**
 * 横排译文 HTML 格式化（保留显式换行）。
 */
export function formatHorizontalTextHtml(rawText, escFn) {
  const normalized = String(rawText ?? '').replace(/\r\n?/g, '\n');
  return normalized.split('\n').map((line) => escFn(line)).join('<br>');
}

/**
 * 估算基于框体几何尺寸的初始保底字号（DOM 尚未完成首次布局时的回退值）。
 */
export function estimateFallbackFontPx(boxWidthPx, boxHeightPx, textLen, kind = 'dialogue') {
  const len = Math.max(1, Number(textLen) || 1);
  const area = Math.max(120, (Number(boxWidthPx) || 40) * (Number(boxHeightPx) || 40));
  const factor = kind === 'sfx' ? 0.62 : 0.56;
  const raw = Math.sqrt(area / len) * factor;
  const minPx = kind === 'sfx' ? 10 : 9.5;
  const maxPx = kind === 'sfx' ? 26 : 21;
  return Math.max(minPx, Math.min(maxPx, Math.round(raw * 2) / 2));
}

/**
 * 对已挂载到 DOM 的气泡元素执行真实二分查找字号拟合：
 * - 在保证不溢出的前提下找到最大舒适字号
 * - 若压到最小字号仍溢出或字号过小严重挤压，返回 `needsCompact: true` 与建议字数上限
 */
export function fitBubbleLayout(
  bubbleEl,
  bubble,
  { isVertical = false, renderStyle = 'soft_patch', fontScale = 1.0 } = {},
) {
  const text = String(bubble?.translated || '').trim();
  const charCount = Array.from(text).length;
  const safeScale = Math.max(0.8, Math.min(1.4, Number(fontScale) || 1.0));

  if (!bubbleEl || !text || renderStyle === 'keep_original') {
    return {
      measured: false,
      fontSize: 12,
      overflowing: false,
      needsCompact: false,
      overflowRatio: 1,
      recommendedMaxChars: charCount,
    };
  }

  // 浮签招牌自带弹性尺寸，设定清晰紧凑字号即可，无需按原框二分挤压或触发精简
  if (renderStyle === 'floating_note') {
    const px = Math.round(((charCount > 18 ? 10.5 : 11.5) * safeScale) * 2) / 2;
    bubbleEl.style.fontSize = `${px}px`;
    bubbleEl.style.lineHeight = '1.25';
    return {
      measured: true,
      fontSize: px,
      overflowing: false,
      needsCompact: false,
      overflowRatio: 1,
      recommendedMaxChars: charCount,
    };
  }

  const boxW = bubbleEl.clientWidth;
  const boxH = bubbleEl.clientHeight;
  if (boxW < 10 || boxH < 10) {
    return {
      measured: false,
      fontSize: estimateFallbackFontPx(boxW || 60, boxH || 60, charCount, bubble?.kind),
      overflowing: false,
      needsCompact: false,
      overflowRatio: 1,
      recommendedMaxChars: charCount,
    };
  }

  const cs = typeof window !== 'undefined' ? window.getComputedStyle(bubbleEl) : null;
  const padX = cs ? (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0) : 8;
  const padY = cs ? (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0) : 8;
  const availW = Math.max(10, boxW - padX);
  const availH = Math.max(10, boxH - padY);
  const textEl = bubbleEl.querySelector('.translate-bubble-text');

  const kind = String(bubble?.kind || 'dialogue').toLowerCase();
  const emotionFactor = (kind === 'shout' || kind === 'scream' || kind === 'exclamation')
    ? 1.06
    : ((kind === 'whisper' || kind === 'thought' || kind === 'aside') ? 0.94 : 1.0);
  const scaleMult = safeScale * emotionFactor;
  const minPx = Math.max(8, Math.round(((kind === 'sfx' ? 10 : 8.5) * Math.min(1.15, safeScale)) * 2) / 2);
  const maxPx = kind === 'sfx'
    ? Math.min(34, Math.max(14, Math.min(availW, availH) * 0.72 * scaleMult))
    : Math.min(26, Math.max(12, Math.min(availW, availH) * 0.56 * scaleMult));

  const fitsAt = (px) => {
    bubbleEl.style.fontSize = `${px}px`;
    bubbleEl.style.lineHeight = px <= 10.5 ? '1.12' : (isVertical ? '1.26' : '1.24');
    // 允许 1.5px 亚像素抗锯齿容差；全部使用未缩放 CSS 像素，兼容阅读器捏合缩放
    const elOk = bubbleEl.scrollWidth <= boxW + 1.5
      && bubbleEl.scrollHeight <= boxH + 1.5;
    const textOk = !textEl || (
      textEl.scrollWidth <= availW + 1.5
      && textEl.scrollHeight <= availH + 1.5
    );
    return elOk && textOk;
  };

  let lo = minPx;
  let hi = Math.max(minPx, maxPx);
  let best = minPx;
  let everFit = false;

  for (let i = 0; i < 8; i += 1) {
    const mid = Math.round(((lo + hi) / 2) * 4) / 4;
    if (fitsAt(mid)) {
      best = mid;
      everFit = true;
      lo = mid;
    } else {
      hi = mid;
    }
    if (hi - lo < 0.35) break;
  }

  const finalFits = fitsAt(best);
  const contentW = textEl ? Math.max(textEl.scrollWidth, bubbleEl.scrollWidth - padX) : (bubbleEl.scrollWidth - padX);
  const contentH = textEl ? Math.max(textEl.scrollHeight, bubbleEl.scrollHeight - padY) : (bubbleEl.scrollHeight - padY);
  const wRatio = contentW / Math.max(1, availW);
  const hRatio = contentH / Math.max(1, availH);
  const overflowRatio = Math.max(1, wRatio, hRatio);
  const overflowing = !finalFits || !everFit || overflowRatio > 1.06;

  // 若在最小字号下仍溢出，或长句被迫压至 ≤9.5px 难以阅读，则建议触发纯文本精简重译
  const severelySqueezed = best <= 9.5 && charCount >= 12;
  const canSuggestCompact = (overflowing || severelySqueezed)
    && charCount >= 8
    && kind !== 'sfx'
    && !bubble?.user_edited
    && !bubble?.compacted;

  // 估算在 11.5px 舒适字号下气泡可容纳的建议字数
  const comfortablePx = 11.5;
  const geomCapacity = Math.floor((availW * availH) / (comfortablePx * comfortablePx * 1.38));

  const shrinkFactor = overflowing ? Math.max(1.22, overflowRatio * 1.15) : 1.35;
  const ratioTarget = Math.floor(charCount / shrinkFactor);
  let recommendedMaxChars = Math.max(4, Math.min(charCount - 2, Math.max(ratioTarget, Math.min(geomCapacity, charCount - 2))));
  if (!Number.isFinite(recommendedMaxChars) || recommendedMaxChars < 4) {
    recommendedMaxChars = Math.max(4, Math.floor(charCount * 0.65));
  }

  return {
    measured: true,
    fontSize: best,
    overflowing,
    needsCompact: canSuggestCompact && recommendedMaxChars < charCount - 1,
    overflowRatio,
    recommendedMaxChars,
  };
}

/**
 * 渲染样式的人类可读中文标签（用于双语校对卡展示）。
 */
export function renderStyleLabel(renderStyle, patchShape = '') {
  switch (renderStyle) {
    case 'keep_original':
      return '保留原图';
    case 'outlined_text':
      return '透明描边';
    case 'floating_note':
      return '角落浮签';
    case 'soft_patch':
    default:
      return patchShape === 'ellipse' ? '柔边椭圆' : '柔边圆角';
  }
}
