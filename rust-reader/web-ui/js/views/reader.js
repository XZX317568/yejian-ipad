/* ==========================================================================
   页间 v6 · Apple Books 级沉浸式漫画阅读器画布
   - 日漫 RTL / 美漫 LTR 单双页（智能跨页检测 + spreadOffset 校正，根治 E20）
   - 条漫连续纵滚（虚拟窗口仅渲染当前 ±3 页及时卸载释放内存 E03 + 旋转/分屏锚点恢复 E05）
   - 单指双击缩放 / 双指捏合缩放 / 拖曳平移 / 键盘快捷键 (←/→/Space/G/T/Esc)
   - Aa 四级预设继承浮层（切模式保留生效图像项可见可关，根治 E21）
   - 缩略图抽屉(G)、快速回跳胶囊、书签与摘录、沉浸式 AI 翻译三态叠层
   ========================================================================== */

import { api, withTokenUrl } from '../api.js';
import { bridge } from '../bridge.js';
import { sse } from '../sse.js';
import { iconHtml } from '../icons.js';
import {
  store,
  updateAppSettings,
  openModal,
  closeModal,
  showToast,
  esc,
  formatRelativeTime,
  navigate,
} from '../state.js';
import {
  prefersReducedMotion,
  haptic,
  burstParticles,
} from '../motion.js';
import { createTranslateController } from './translate-overlay.js';
import {
  DEFAULT_ENHANCE_STATE,
  loadEnhanceState,
  saveEnhanceState,
  isEnhanceDefault,
  getEnhanceBadges,
  buildEnhanceFilterCss,
  applyEnhanceToRoot,
  applyCropToImage,
} from './reader-enhance.js';
import {
  TAP_ZONE_PRESETS,
  loadTapZonePreset,
  saveTapZonePreset,
  resolveTapZoneAction,
  showTapZonePreview,
  startReadingFlowTracker,
  handleReaderKeyDown,
  openShortcutsModal,
} from './reader-controls.js';
import {
  AUTO_READ_MIN_LEVEL,
  AUTO_READ_MAX_LEVEL,
  createAutoReadController,
} from './reader-autoread.js';
import {
  createLoupeController,
  createReadingEtaTracker,
} from './reader-loupe.js';
import {
  attachEdgeBrightness,
  EDGE_BRIGHTNESS_DEFAULT,
} from './reader-focus.js';
import {
  DEFAULT_PRO_PREFS,
  loadProPrefs,
  saveProPrefs,
  sampleAmbientBackground,
  ensureSharpenSvgFilter,
  shouldSplitPageVirtually,
  resolveSplitHalfSide,
  attachScrubberPreview,
} from './reader-ambient.js';

const DEFAULT_PREFS = {
  direction: 'rtl',     // rtl | ltr | webtoon
  spread: 'auto',       // auto | single | double
  spread_offset: 0,     // 0 | 1
  crop: false,          // 安全自动裁边（可逆）
  warmth: 0,            // 0..40
  brightness: 100,      // 60..115
  contrast: 100,        // 85..125
};

const VIRTUAL_RADIUS = 3;
const ZOOM_ACTIVE_THRESHOLD = 1.05;

let activeSession = null;

export function isReaderOpen() {
  return Boolean(activeSession);
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function normalizePrefs(raw = {}, viewerHint = '') {
  const merged = { ...DEFAULT_PREFS };
  const dir = String(raw.direction || raw.reading_mode || raw.mode || '').toLowerCase();
  if (dir === 'rtl' || dir === 'paged_rtl') {
    merged.direction = 'rtl';
  } else if (dir === 'ltr' || dir === 'paged_ltr') {
    merged.direction = 'ltr';
  } else if (dir === 'webtoon' || dir === 'vertical' || dir === 'strip' || dir === 'scroll') {
    merged.direction = 'webtoon';
  } else if (viewerHint) {
    const h = String(viewerHint).toLowerCase();
    if (h.includes('webtoon') || h.includes('vertical') || h.includes('scroll')) merged.direction = 'webtoon';
    else if (h.includes('ltr')) merged.direction = 'ltr';
    else if (h.includes('rtl')) merged.direction = 'rtl';
  }

  const spread = String(raw.spread || raw.spread_mode || raw.page_layout || '').toLowerCase();
  if (['auto', 'single', 'double'].includes(spread)) merged.spread = spread;
  else if (typeof raw.double_page === 'boolean') merged.spread = raw.double_page ? 'double' : 'single';

  if (raw.spread_offset !== undefined && raw.spread_offset !== null) {
    merged.spread_offset = Boolean(raw.spread_offset) ? 1 : 0;
  }
  if (raw.crop !== undefined && raw.crop !== null) merged.crop = Boolean(raw.crop);
  else if (raw.auto_crop !== undefined && raw.auto_crop !== null) merged.crop = Boolean(raw.auto_crop);

  if (raw.warmth !== undefined && raw.warmth !== null) {
    const w = Number(raw.warmth);
    if (Number.isFinite(w) && w >= 0) {
      merged.warmth = clamp(Math.round(w <= 1 ? w * 100 : w), 0, 40);
    }
  }
  if (raw.brightness !== undefined && raw.brightness !== null) {
    const b = Number(raw.brightness);
    if (Number.isFinite(b) && b > 0) {
      merged.brightness = clamp(Math.round(b <= 2.5 ? b * 100 : b), 60, 115);
    }
  }
  if (raw.contrast !== undefined && raw.contrast !== null) {
    const c = Number(raw.contrast);
    if (Number.isFinite(c) && c > 0) {
      merged.contrast = clamp(Math.round(c <= 2.5 ? c * 100 : c), 85, 125);
    }
  }
  return merged;
}

function toBackendPrefsPatch(patch = {}) {
  const out = {};
  if (patch.direction !== undefined) {
    const d = String(patch.direction).toLowerCase();
    out.reading_mode = d === 'ltr' ? 'paged_ltr' : (d === 'webtoon' ? 'webtoon' : 'paged_rtl');
  }
  if (patch.spread !== undefined) {
    out.page_layout = patch.spread;
  }
  if (patch.spread_offset !== undefined) {
    out.spread_offset = Boolean(patch.spread_offset);
  }
  if (patch.crop !== undefined) {
    out.auto_crop = Boolean(patch.crop);
  }
  if (patch.warmth !== undefined) {
    const w = clamp(Number(patch.warmth) || 0, 0, 100);
    out.warmth = Number((w <= 1 && w > 0 ? w : w / 100).toFixed(3));
  }
  if (patch.brightness !== undefined) {
    const b = clamp(Number(patch.brightness) || 100, 50, 130);
    out.brightness = Number((b <= 2.5 ? b : b / 100).toFixed(3));
  }
  if (patch.contrast !== undefined) {
    const c = clamp(Number(patch.contrast) || 100, 60, 150);
    out.contrast = Number((c <= 2.5 ? c : c / 100).toFixed(3));
  }
  return out;
}

function resolveLayerLabel(layers = {}) {
  const hasKeys = (obj) => obj && typeof obj === 'object' && Object.keys(obj).some((k) => obj[k] !== null && obj[k] !== undefined);
  if (hasKeys(layers.book_override)) return '作品覆盖';
  if (hasKeys(layers.source_override)) return '来源覆盖';
  if (hasKeys(layers.user_default)) return '用户默认';
  return '内置预设';
}

function isLandscapeWide() {
  return window.innerWidth >= 880 && window.innerWidth > window.innerHeight;
}

function isPageLandscape(page) {
  const w = Number(page?.width) || 0;
  const h = Number(page?.height) || 0;
  return w > 0 && h > 0 && w > h * 1.08;
}

function isDoubleSpreadActive(prefs) {
  return prefs.direction !== 'webtoon'
    && (prefs.spread === 'double' || (prefs.spread === 'auto' && isLandscapeWide()));
}

/**
 * 根据单/双页设置、spreadOffset 与智能跨页检测，将 0..N-1 划分为精确的展示分组
 */
function buildSpreads(pages, prefs) {
  const n = pages.length;
  if (n === 0) return [];
  const wantDouble = isDoubleSpreadActive(prefs);

  if (!wantDouble) {
    return pages.map((_, idx) => [idx]);
  }

  const groups = [];
  let i = 0;
  // spread_offset === 1 时首页单张作为封面独享
  if (prefs.spread_offset === 1 && n > 0) {
    groups.push([0]);
    i = 1;
  }
  while (i < n) {
    if (isPageLandscape(pages[i])) {
      groups.push([i]);
      i += 1;
      continue;
    }
    if (i + 1 < n && !isPageLandscape(pages[i + 1])) {
      groups.push([i, i + 1]);
      i += 2;
    } else {
      groups.push([i]);
      i += 1;
    }
  }
  return groups;
}

function findSpreadIndexForPage(spreads, pageIdx) {
  const idx = spreads.findIndex((g) => g.includes(pageIdx));
  return idx >= 0 ? idx : 0;
}

function formatPageRange(visiblePages, total) {
  if (!total) return '0 / 0';
  if (!visiblePages.length) return `1 / ${total}`;
  const first = visiblePages[0] + 1;
  const last = visiblePages[visiblePages.length - 1] + 1;
  if (first === last) return `${first} / ${total}`;
  return `${first}-${last} / ${total}`;
}

export async function openReader(opts = {}, actions = {}) {
  if (activeSession) {
    await closeReader({ silent: true });
  }

  const root = document.getElementById('reader-root');
  if (!root) return;

  root.hidden = false;
  root.classList.add('hud-visible');
  root.innerHTML = `
    <div class="empty-state" style="margin:auto;">
      <div class="spinner" style="width:28px;height:28px;"></div>
      <p class="empty-desc" style="margin-top:14px;">正在准备阅读画布…</p>
    </div>
  `;

  bridge.setKeepAwake(true);
  bridge.setStatusBarHidden(false);

  const session = {
    online: Boolean(opts.online),
    bookId: opts.bookId || '',
    sourceId: opts.sourceId || '',
    mangaKey: opts.mangaKey || '',
    chapterKey: opts.chapterKey || '',
    workId: opts.workId || opts.mangaKey || opts.bookId || 'default',
    title: opts.title || '阅读器',
    chapterTitle: opts.chapterTitle || '',
    chapters: Array.isArray(opts.chapters) ? opts.chapters : [],
    chapterIndex: Number.isInteger(opts.chapterIndex) ? opts.chapterIndex : -1,
    chapterNumber: opts.chapterNumber ?? null,
    backupCandidates: Array.isArray(opts.backupCandidates) ? opts.backupCandidates : [],
    viewerHint: opts.viewerHint || '',
    actions,

    pages: [],
    currentPage: Math.max(0, Number(opts.startPage) || 0),
    pageFraction: 0,
    prefs: { ...DEFAULT_PREFS },
    enhance: loadEnhanceState(),
    tapZonePreset: loadTapZonePreset(),
    prefsLayers: {},
    prefsExplanations: null,
    activeScope: opts.bookId ? 'book' : (opts.sourceId ? 'source' : 'user_default'),

    hudVisible: true,
    aaOpen: false,
    jumpBackPage: null,
    jumpBackTimer: null,

    // 缩放与平移状态（单/双页）
    zoom: 1,
    panX: 0,
    panY: 0,
    zoomAnimTimer: null,
    lastTapAt: 0,
    lastTapX: 0,
    lastTapY: 0,
    nextChapterPromptKey: '',

    // 条漫虚拟窗口状态（E03 / E05）
    pageHeights: new Map(),
    mountedStripPages: new Set(),
    scrollRaf: 0,
    resizeTimer: null,
    isRestoringAnchor: false,

    // 进度节流
    saveTimer: null,
    lastSavedKey: '',
    destroyed: false,

    // 事件清理函数集
    cleanups: [],
    translator: null,
    flowTracker: null,
    autoRead: null,
    loupe: null,
    edgeBrightness: null,
    scrubberPreview: null,
    etaTracker: createReadingEtaTracker(),
    proPrefs: loadProPrefs(),
    splitHalf: null,            // null | 'first' | 'second'
    fullSpreadBypassPage: null, // 单页临时查看完整跨页
    lastBoundaryHitAt: 0,
    lastBoundaryDir: 0,
    comicInfo: null,
    comicInfoDoubleSet: new Set(),
    comicInfoToc: [],
    bookmarkPages: [],
  };

  activeSession = session;

  try {
    // 并行拉取页面列表、四级预设与本地 ComicInfo.xml 元数据（非阻塞）
    const [pagesRes, prefsRes, comicInfoRes, bmRes] = await Promise.all([
      session.online
        ? api.getSourcePages(session.sourceId, session.mangaKey, session.chapterKey)
        : api.getReaderPages(session.bookId),
      api.getReaderPrefs({ bookId: session.bookId, sourceId: session.sourceId }, { silent: true }).catch(() => null),
      !session.online && session.bookId
        ? api.getComicInfo(session.bookId, { silent: true }).catch(() => null)
        : Promise.resolve(null),
      !session.online && session.bookId
        ? api.getBookmarks(session.bookId, { silent: true }).catch(() => null)
        : Promise.resolve(null),
    ]);

    if (comicInfoRes?.available && comicInfoRes.comic_info) {
      session.comicInfo = comicInfoRes.comic_info;
      if (Array.isArray(comicInfoRes.double_page_indices)) {
        session.comicInfoDoubleSet = new Set(comicInfoRes.double_page_indices.map(Number));
      }
      if (Array.isArray(comicInfoRes.toc_bookmarks)) {
        session.comicInfoToc = comicInfoRes.toc_bookmarks;
      }
      if (!session.viewerHint && comicInfoRes.inferred_direction) {
        session.viewerHint = comicInfoRes.inferred_direction;
      }
    }
    if (bmRes) {
      const bmList = Array.isArray(bmRes) ? bmRes : (bmRes.bookmarks || []);
      session.bookmarkPages = bmList
        .map((b) => Number(b.page ?? b.page_index))
        .filter((n) => Number.isFinite(n) && n >= 0);
    }

    if (session.destroyed) return;

    if (session.online) {
      const rawPages = Array.isArray(pagesRes) ? pagesRes : (pagesRes?.pages || []);
      session.pages = rawPages.map((p, idx) => {
        const directUrl = p.base64_data
          ? (p.base64_data.startsWith('data:') ? p.base64_data : `data:image/jpeg;base64,${p.base64_data}`)
          : api.proxyImageUrl(session.sourceId, p.url);
        return {
          index: Number.isInteger(p.index) ? p.index : idx,
          url: directUrl,
          rawUrl: p.url || '',
          thumb_url: directUrl,
          width: Number(p.width) || 0,
          height: Number(p.height) || 0,
        };
      });
    } else {
      const rawPages = Array.isArray(pagesRes?.pages) ? pagesRes.pages : [];
      session.pages = rawPages.map((p, idx) => ({
        index: Number.isInteger(p.index) ? p.index : idx,
        url: withTokenUrl(p.url || api.readerPageUrl(session.bookId, idx)),
        rawUrl: p.url || '',
        thumb_url: withTokenUrl(p.thumb_url || api.readerPageUrl(session.bookId, idx, 240)),
        width: Number(p.width) || 0,
        height: Number(p.height) || 0,
      }));
      if (opts.startPage === undefined || opts.startPage === null) {
        session.currentPage = clamp(Number(pagesRes?.current_page) || 0, 0, Math.max(0, session.pages.length - 1));
        session.pageFraction = clamp(Number(pagesRes?.page_fraction) || 0, 0, 0.99);
      }
    }

    if (prefsRes && typeof prefsRes === 'object') {
      session.prefsLayers = prefsRes.layers || {};
      session.prefsExplanations = prefsRes.explanations || null;
      const effective = prefsRes.effective || prefsRes;
      session.prefs = normalizePrefs(effective, session.viewerHint);
    } else {
      session.prefs = normalizePrefs({}, session.viewerHint);
    }
  } catch (err) {
    if (session.destroyed) return;
    root.innerHTML = `
      <div class="empty-state" style="margin:auto;max-width:460px;">
        <div class="empty-icon">${iconHtml('alert', 'icon-lg')}</div>
        <h2 class="empty-title">无法加载章节页面</h2>
        <p class="empty-desc">${esc(err?.message || '请检查网络连接或返回重试。')}</p>
        <div class="empty-actions">
          <button type="button" class="btn btn-primary" id="reader-err-close">返回</button>
        </div>
      </div>
    `;
    root.querySelector('#reader-err-close')?.addEventListener('click', () => closeReader());
    return;
  }

  if (session.pages.length === 0) {
    root.innerHTML = `
      <div class="empty-state" style="margin:auto;max-width:460px;">
        <div class="empty-icon">${iconHtml('book-open', 'icon-lg')}</div>
        <h2 class="empty-title">本章节暂无可显示页面</h2>
        <p class="empty-desc">该归档或在线章节未解析出图片文件，请返回检查源或文件完整性。</p>
        <div class="empty-actions">
          <button type="button" class="btn btn-primary" id="reader-empty-close">返回</button>
        </div>
      </div>
    `;
    root.querySelector('#reader-empty-close')?.addEventListener('click', () => closeReader());
    return;
  }

  session.currentPage = clamp(session.currentPage, 0, session.pages.length - 1);

  // 初始化沉浸式 AI 翻译控制器
  session.translator = createTranslateController({
    getWorkId: () => session.workId,
    getBookId: () => (session.online ? '' : session.bookId),
    getSourceId: () => session.sourceId,
    getTitle: () => session.title,
    getPageUrl: (idx) => session.pages[idx]?.rawUrl || session.pages[idx]?.url || '',
    getTotalPages: () => session.pages.length,
    getDirection: () => session.prefs.direction,
    getVisiblePages: () => getVisiblePages(session),
    getReaderRoot: () => root,
    onStateChange: () => updateHud(session),
    onReRenderOverlays: () => refreshVisibleOverlays(session),
    onRequestCloseReader: () => closeReader(),
  });

  // 订阅 SSE 翻译完成/失败事件
  session.cleanups.push(sse.on('translate_done', (p) => session.translator?.handleSseDone(p)));
  session.cleanups.push(sse.on('translate_failed', (p) => session.translator?.handleSseFailed(p)));

  // 初始化免手自动阅读控制器（条漫匀速纵滚 / 分页倒计时自动翻页）
  session.autoRead = createAutoReadController({
    onNextPage: () => stepPage(session, root, 1, { fromAutoRead: true }),
    getScrollContainer: () => root.querySelector('#reader-stage'),
    isWebtoonMode: () => session.prefs.direction === 'webtoon',
    onProgress: (ratio, visible) => {
      const bar = root.querySelector('#reader-autoread-progress');
      const fill = root.querySelector('#reader-autoread-progress-fill');
      if (bar) bar.classList.toggle('is-visible', visible);
      if (fill) fill.style.transform = `scaleX(${ratio.toFixed(4)})`;
    },
    onStateChange: (state) => {
      syncAutoReadUi(session, root);
      if (state.reason === 'reached_bottom') {
        bridge.haptic('light');
        showToast('已滚到本话底部，自动阅读已暂停', 'info', 1800);
      } else if (state.reason === 'reached_end') {
        showToast('已读到末页，自动阅读已暂停', 'info', 1800);
      } else if (state.reason === 'sleep_timer') {
        bridge.haptic('light');
        showToast('睡前定时已到，自动阅读已静默暂停', 'info', 2200);
      } else if (state.reason === 'user') {
        showToast('已暂停自动阅读', 'info', 1200);
      }
    },
  });

  // 初始化 Panels/Kindle 级高清放大镜控制器
  session.loupe = createLoupeController({
    getRoot: () => root,
    getStage: () => root.querySelector('#reader-stage'),
    onHaptic: (kind) => bridge.haptic(kind),
    onStateChange: ({ armed }) => {
      const btn = root.querySelector('#reader-loupe-btn');
      if (btn) {
        btn.classList.toggle('is-active', armed);
        btn.setAttribute('aria-pressed', armed ? 'true' : 'false');
      }
    },
  });

  mountReaderShell(session, root);
  const stageEl = root.querySelector('#reader-stage');
  session.loupe.attachToStage(stageEl);
  session.edgeBrightness = attachEdgeBrightness({
    root,
    stage: stageEl,
    isZoomed: () => session.zoom > ZOOM_ACTIVE_THRESHOLD,
    isLoupeActive: () => Boolean(session.loupe?.isActive() || session.loupe?.isArmed()),
    isSelecting: () => Boolean(window.getSelection?.()?.toString?.().trim()),
    onChange: (val) => syncEdgeBrightnessBtn(root, val),
    onHaptic: (kind) => bridge.haptic(kind),
  });
  session.etaTracker.reset(session.currentPage);
  applyVisualPrefs(session, root);
  renderStage(session, root, { restoreAnchor: true });
  updateHud(session);
  bindGlobalListeners(session, root);

  session.flowTracker = startReadingFlowTracker({
    isActive: () => !session.destroyed && document.visibilityState !== 'hidden',
  });

  // 如果默认开启译文/双语模式，自动触发首屏翻译
  if (session.translator.getMode() !== 'original') {
    session.translator.ensurePagesTranslated(getVisiblePages(session));
  }
}

export async function closeReader({ silent = false } = {}) {
  const session = activeSession;
  if (!session) return;
  activeSession = null;
  session.destroyed = true;

  if (session.saveTimer) {
    clearTimeout(session.saveTimer);
    session.saveTimer = null;
  }
  if (session.jumpBackTimer) {
    clearTimeout(session.jumpBackTimer);
    session.jumpBackTimer = null;
  }
  if (session.resizeTimer) {
    clearTimeout(session.resizeTimer);
    session.resizeTimer = null;
  }
  if (session.zoomAnimTimer) {
    clearTimeout(session.zoomAnimTimer);
    session.zoomAnimTimer = null;
  }
  if (session.scrollRaf) {
    cancelAnimationFrame(session.scrollRaf);
    session.scrollRaf = 0;
  }

  if (!silent && !session.online && session.bookId && session.pages.length > 0) {
    persistProgressNow(session);
  }

  session.edgeBrightness?.destroy();
  session.edgeBrightness = null;
  session.scrubberPreview?.destroy();
  session.scrubberPreview = null;
  session.loupe?.destroy();
  session.loupe = null;
  session.autoRead?.destroy();
  session.autoRead = null;
  session.flowTracker?.stop();
  session.flowTracker = null;
  session.translator?.destroy();
  for (const fn of session.cleanups) {
    try { fn(); } catch { /* ignore */ }
  }
  session.cleanups = [];

  // 主动卸载所有图片 src，立刻释放 iPad WKWebView 内存
  const root = document.getElementById('reader-root');
  if (root) {
    root.querySelectorAll('img').forEach((img) => { img.src = ''; });
    root.innerHTML = '';
    root.hidden = true;
    root.classList.remove('hud-visible', 'is-crop');
    delete root.dataset.nightDim;
  }

  bridge.setKeepAwake(false);
  bridge.setStatusBarHidden(false);
}

function getVisiblePages(session) {
  if (!session.pages.length) return [];
  if (session.prefs.direction === 'webtoon') {
    return [clamp(session.currentPage, 0, session.pages.length - 1)];
  }
  const spreads = buildSpreads(session.pages, session.prefs);
  const spreadIdx = findSpreadIndexForPage(spreads, session.currentPage);
  return spreads[spreadIdx] || [session.currentPage];
}

function getImageFilterCss(session) {
  const base = buildEnhanceFilterCss(session?.enhance || DEFAULT_ENHANCE_STATE);
  const sharpenPart = ensureSharpenSvgFilter(session?.proPrefs?.sharpen || 0);
  if (!sharpenPart) return base;
  return base === 'none' ? sharpenPart : `${base} ${sharpenPart}`;
}

function applyVisualPrefs(session, root) {
  const pro = session.proPrefs || DEFAULT_PRO_PREFS;
  root.dataset.extraFilter = ensureSharpenSvgFilter(pro.sharpen || 0);
  applyEnhanceToRoot(root, session.enhance);
  const isWebtoon = session.prefs.direction === 'webtoon';
  if (isWebtoon) {
    root.style.setProperty('--webtoon-width', `${pro.webtoonWidth}%`);
    root.style.setProperty('--webtoon-gap', `${pro.webtoonGap}px`);
    root.classList.toggle('is-webtoon-seamless', pro.webtoonGap === 0);
  } else {
    root.style.removeProperty('--webtoon-width');
    root.style.removeProperty('--webtoon-gap');
    root.classList.remove('is-webtoon-seamless');
  }
  if (!pro.ambientBg) {
    const stage = root.querySelector('#reader-stage');
    if (stage) stage.style.background = '';
  }
}

function applyAmbientForImage(session, root, img) {
  if (!session || session.destroyed || !root || !img) return;
  const stage = root.querySelector('#reader-stage');
  if (!stage) return;
  if (!session.proPrefs?.ambientBg) {
    stage.style.background = '';
    return;
  }
  const theme = store.appSettings?.theme || 'white';
  const oledClamp = Boolean(store.appSettings?.night_override) || theme === 'oled' || (session.enhance?.nightDim && session.enhance.nightDim !== 'off');
  const bg = sampleAmbientBackground(img, { oledClamp });
  if (bg) {
    stage.style.background = bg;
  }
}

function syncEdgeBrightnessBtn(root, brightness) {
  const btn = root?.querySelector('#reader-edge-brightness-btn');
  if (!btn) return;
  const isDimmed = brightness < EDGE_BRIGHTNESS_DEFAULT;
  btn.hidden = !isDimmed;
  btn.classList.toggle('is-active', isDimmed);
  const label = btn.querySelector('#reader-edge-brightness-label');
  if (label) label.textContent = `亮度 ${brightness}%`;
}

function mountReaderShell(session, root) {
  root.innerHTML = `
    <div class="reader-warmth-tint" aria-hidden="true"></div>
    <div class="reader-dim-tint" aria-hidden="true"></div>
    <div class="reader-autoread-progress" id="reader-autoread-progress" aria-hidden="true">
      <div class="reader-autoread-progress-fill" id="reader-autoread-progress-fill"></div>
    </div>
    <div class="reader-stage" id="reader-stage"></div>
    <div class="reader-corner-pill" id="reader-corner-pill"></div>
    <div id="reader-status-slot"></div>
    <div id="reader-jumpback-slot"></div>
    <div id="reader-next-chapter-slot"></div>
    <div id="reader-autoread-bar-slot"></div>

    <header class="reader-topbar" id="reader-topbar">
      <div class="reader-top-left">
        <button type="button" class="icon-btn" data-rd="close" aria-label="退出阅读器">
          ${iconHtml('chevron-left')}
        </button>
        <div class="reader-title-stack">
          <div class="reader-book-title">${esc(session.title)}</div>
          <div class="reader-chapter-sub" id="reader-sub-text">${esc(session.chapterTitle || (session.online ? '在线阅读' : '本地离线'))}</div>
        </div>
      </div>
      <div class="reader-top-right">
        <div id="reader-tr-pill-host"></div>
        <button type="button" class="icon-btn" data-rd="tr-drawer" title="翻译与术语表抽屉" aria-label="翻译与术语表">
          ${iconHtml('sparkles')}
        </button>
        <button type="button" class="icon-btn" data-rd="aa" title="阅读设置 (Aa)" aria-label="阅读设置">
          ${iconHtml('aa')}
        </button>
      </div>
    </header>

    <div id="reader-aa-host"></div>

    <footer class="reader-bottombar" id="reader-bottombar">
      <div class="reader-scrubber-row">
        <input id="reader-scrubber" class="reader-scrubber" type="range"
               min="0" max="${Math.max(0, session.pages.length - 1)}"
               value="${session.currentPage}" aria-label="阅读进度条" />
        <div class="reader-page-meta">
          <span class="reader-page-label" id="reader-page-label"></span>
          <span class="reader-eta-label" id="reader-eta-label"></span>
        </div>
      </div>
      <div class="reader-bottom-actions">
        <div class="reader-quick-group">
          <button type="button" class="btn btn-ghost btn-sm" data-rd="thumbs" title="页面缩略图 (G)">
            ${iconHtml('grid', 'icon-sm')}<span>缩略图</span>
          </button>
          ${!session.online ? `
            <button type="button" class="btn btn-ghost btn-sm" data-rd="bookmarks" title="书签与摘录 (B)">
              ${iconHtml('bookmark', 'icon-sm')}<span>书签</span>
            </button>
          ` : ''}
          <button type="button" class="btn btn-ghost btn-sm reader-pro-btn" data-rd="save-page" title="保存当前页原图" aria-label="保存当前页原图">
            ${iconHtml('download', 'icon-sm')}<span>存图</span>
          </button>
          <button type="button" class="btn btn-ghost btn-sm reader-pro-btn reader-spread-pill" id="reader-spread-offset-btn" data-rd="spread-offset" title="切换双页跨页对齐偏移" aria-label="切换双页跨页对齐" aria-pressed="${session.prefs.spread_offset ? 'true' : 'false'}" hidden>
            ${iconHtml('page-spread', 'icon-sm')}<span>跨页对齐</span>
          </button>
          <button type="button" class="btn btn-ghost btn-sm reader-pro-btn reader-autoread-btn" id="reader-autoread-btn" data-rd="autoread" title="免手自动阅读" aria-label="免手自动阅读" aria-pressed="false">
            ${iconHtml('play', 'icon-sm')}<span>自动</span>
          </button>
          <button type="button" class="btn btn-ghost btn-sm reader-pro-btn reader-loupe-btn" id="reader-loupe-btn" data-rd="loupe" title="高清放大镜（或长按画面 0.4s 唤起）" aria-label="高清放大镜" aria-pressed="false">
            ${iconHtml('zoom-in', 'icon-sm')}<span>放大镜</span>
          </button>
          <button type="button" class="btn btn-ghost btn-sm reader-pro-btn reader-edge-brightness-btn" id="reader-edge-brightness-btn" data-rd="edge-brightness-reset" title="点击复位左侧边缘调光至 100%" aria-label="复位亮度" hidden>
            ${iconHtml('sun', 'icon-sm')}<span id="reader-edge-brightness-label">亮度 100%</span>
          </button>
          <button type="button" class="btn btn-ghost btn-sm" data-rd="night-toggle" title="临时夜读（不覆盖日间主题）">
            ${iconHtml(store.appSettings.night_override ? 'sun' : 'moon', 'icon-sm')}
            <span id="reader-night-label">${store.appSettings.night_override ? '退夜读' : '夜读'}</span>
          </button>
          ${session.online && session.backupCandidates.length > 0 ? `
            <button type="button" class="btn btn-ghost btn-sm" data-rd="switch-source" title="当前源慢或缺章时一键切至同作品备选源">
              ${iconHtml('server', 'icon-sm')}<span>换源</span>
            </button>
          ` : ''}
        </div>
        <div class="reader-quick-group">
          ${session.chapters.length > 1 ? `
            <button type="button" class="btn btn-secondary btn-sm" data-rd="prev-chapter" ${session.chapterIndex <= 0 ? 'disabled' : ''}>上一话</button>
            <button type="button" class="btn btn-secondary btn-sm" data-rd="next-chapter" ${session.chapterIndex < 0 || session.chapterIndex >= session.chapters.length - 1 ? 'disabled' : ''}>下一话</button>
          ` : `
            <button type="button" class="icon-btn" data-rd="prev-page" aria-label="上一页">${iconHtml('chevron-left', 'icon-sm')}</button>
            <button type="button" class="icon-btn" data-rd="next-page" aria-label="下一页">${iconHtml('chevron-right', 'icon-sm')}</button>
          `}
        </div>
      </div>
    </footer>
  `;

  // 顶栏与底栏阻止事件冒泡至画布
  root.querySelector('#reader-topbar')?.addEventListener('click', (e) => e.stopPropagation());
  root.querySelector('#reader-bottombar')?.addEventListener('click', (e) => e.stopPropagation());

  root.querySelector('[data-rd="close"]')?.addEventListener('click', () => closeReader());
  root.querySelector('[data-rd="tr-drawer"]')?.addEventListener('click', () => {
    session.aaOpen = false;
    renderAaPopover(session, root);
    session.translator?.openTranslateDrawer();
  });
  root.querySelector('[data-rd="aa"]')?.addEventListener('click', () => {
    session.aaOpen = !session.aaOpen;
    renderAaPopover(session, root);
  });
  root.querySelector('[data-rd="thumbs"]')?.addEventListener('click', () => openThumbsDrawer(session, root));
  root.querySelector('[data-rd="switch-source"]')?.addEventListener('click', () => openSwitchSourceModal(session));
  root.querySelector('[data-rd="bookmarks"]')?.addEventListener('click', () => openBookmarksDrawer(session, root));
  root.querySelector('[data-rd="save-page"]')?.addEventListener('click', () => saveCurrentPageImage(session, root));
  root.querySelector('[data-rd="spread-offset"]')?.addEventListener('click', async () => {
    if (!isDoubleSpreadActive(session.prefs)) return;
    const nextOffset = session.prefs.spread_offset ? 0 : 1;
    bridge.haptic('light');
    await savePrefPatch(session, root, { spread_offset: nextOffset }, { rerenderStage: true });
    showToast(nextOffset ? '跨页对齐：首页单页偏移' : '跨页对齐：标准双页配对', 'info', 1600);
  });
  root.querySelector('[data-rd="autoread"]')?.addEventListener('click', () => {
    bridge.haptic('light');
    session.autoRead?.toggle();
  });
  root.querySelector('[data-rd="loupe"]')?.addEventListener('click', () => {
    bridge.haptic('light');
    const armed = session.loupe?.toggle();
    if (armed) {
      showToast('放大镜已开启：在画面上滑动查看 2.2× 细节', 'info', 1800);
    }
  });
  root.querySelector('[data-rd="edge-brightness-reset"]')?.addEventListener('click', () => {
    session.edgeBrightness?.reset({ show: true });
    showToast('已复位画面亮度至 100%', 'info', 1400);
  });
  root.querySelector('[data-rd="night-toggle"]')?.addEventListener('click', async () => {
    await updateAppSettings({ night_override: !store.appSettings.night_override });
    const btn = root.querySelector('[data-rd="night-toggle"]');
    if (btn) {
      btn.innerHTML = `${iconHtml(store.appSettings.night_override ? 'sun' : 'moon', 'icon-sm')}<span id="reader-night-label">${store.appSettings.night_override ? '退夜读' : '夜读'}</span>`;
    }
    bridge.haptic('light');
  });

  root.querySelector('[data-rd="prev-page"]')?.addEventListener('click', () => stepPage(session, root, -1, { fromHudButton: true }));
  root.querySelector('[data-rd="next-page"]')?.addEventListener('click', () => stepPage(session, root, 1, { fromHudButton: true }));
  root.querySelector('[data-rd="prev-chapter"]')?.addEventListener('click', () => switchChapter(session, -1));
  root.querySelector('[data-rd="next-chapter"]')?.addEventListener('click', () => switchChapter(session, 1));

  // 进度条拖曳（每次按下刷新起始页；支持键盘/脚本直接派发 input/change，避免拿到过期原页）
  const scrubber = root.querySelector('#reader-scrubber');
  const scrubberRow = root.querySelector('.reader-scrubber-row');
  session.scrubberPreview?.destroy();
  session.scrubberPreview = attachScrubberPreview({
    scrubber,
    rowEl: scrubberRow,
    pages: session.pages,
    onGetTickPages: () => [
      ...(session.bookmarkPages || []),
      ...(session.comicInfoToc || []).map((t) => Number(t.page)),
    ],
  });
  let scrubOrigin = null;
  scrubber?.addEventListener('pointerdown', () => {
    scrubOrigin = session.currentPage;
  });
  scrubber?.addEventListener('touchstart', () => {
    scrubOrigin = session.currentPage;
  }, { passive: true });
  scrubber?.addEventListener('blur', () => {
    scrubOrigin = null;
  });
  scrubber?.addEventListener('input', () => {
    if (scrubOrigin === null) scrubOrigin = session.currentPage;
    const target = clamp(Number(scrubber.value) || 0, 0, session.pages.length - 1);
    const label = root.querySelector('#reader-page-label');
    if (label) label.textContent = `${target + 1} / ${session.pages.length}`;
  });
  scrubber?.addEventListener('change', () => {
    const target = clamp(Number(scrubber.value) || 0, 0, session.pages.length - 1);
    const fromPage = scrubOrigin !== null ? scrubOrigin : session.currentPage;
    scrubOrigin = null;
    jumpToPage(session, root, target, { recordJumpBackFrom: fromPage });
  });
}

function updateHud(session) {
  if (session.destroyed) return;
  const root = document.getElementById('reader-root');
  if (!root) return;

  const visible = getVisiblePages(session);
  const baseRange = formatPageRange(visible, session.pages.length);
  const splitMeta = session.splitHalf
    ? resolveSplitHalfSide(session.splitHalf, session.prefs.direction === 'rtl')
    : null;
  const rangeText = splitMeta ? `${baseRange} · ${splitMeta.side === 'right' ? '右半' : '左半'}` : baseRange;

  const label = root.querySelector('#reader-page-label');
  if (label) label.textContent = rangeText;
  const etaLabel = root.querySelector('#reader-eta-label');
  if (etaLabel && session.etaTracker) {
    const maxVisible = visible.length ? Math.max(...visible) : session.currentPage;
    const remaining = Math.max(0, session.pages.length - 1 - maxVisible);
    etaLabel.textContent = session.etaTracker.formatEta(remaining);
  }
  const corner = root.querySelector('#reader-corner-pill');
  if (corner) {
    const modeTag = session.prefs.direction === 'webtoon' ? '条漫' : (session.prefs.direction === 'ltr' ? 'LTR' : 'RTL');
    corner.textContent = `${modeTag} · ${rangeText}`;
    // v7.5 U9 · 页码 pill 微变形：位数变化时横向轻伸缩（弹簧曲线），像呼吸而非跳变
    const textLen = corner.textContent.length;
    if (session.lastPillTextLen !== undefined && session.lastPillTextLen !== textLen && !prefersReducedMotion()) {
      try {
        corner.animate(
          [
            { transform: 'scaleX(1)' },
            { transform: 'scaleX(1.07) scaleY(0.96)' },
            { transform: 'scaleX(1)' },
          ],
          { duration: 340, easing: 'cubic-bezier(0.34, 1.4, 0.64, 1)', composite: 'replace' },
        );
      } catch { /* 动画失败无碍功能 */ }
    }
    session.lastPillTextLen = textLen;
  }
  // v7.5 U9 · 里程碑微光：跨过 25/50/75/100% 时 pill 边缘闪过一次极淡主色 rim（每里程碑每会话仅一次）
  if (corner && session.pages.length > 1) {
    const maxVisibleNow = visible.length ? Math.max(...visible) : session.currentPage;
    const progressRatio = maxVisibleNow / Math.max(1, session.pages.length - 1);
    if (!session.milestonesHit) session.milestonesHit = new Set();
    for (const pct of [25, 50, 75, 100]) {
      if (progressRatio * 100 >= pct && !session.milestonesHit.has(pct)) {
        session.milestonesHit.add(pct);
        if (!prefersReducedMotion()) {
          corner.classList.add('is-milestone-flash');
          setTimeout(() => corner.classList.remove('is-milestone-flash'), 560);
        }
        break;
      }
    }
  }
  // 底栏页码标签同族轻变形（与角落 pill 同一套呼吸语言）
  const pageLabelEl = root.querySelector('#reader-page-label');
  if (pageLabelEl && session.lastHudLabelLen !== undefined
      && session.lastHudLabelLen !== rangeText.length && !prefersReducedMotion()) {
    try {
      pageLabelEl.animate(
        [
          { transform: 'scale(1)' },
          { transform: 'scale(1.08)' },
          { transform: 'scale(1)' },
        ],
        { duration: 300, easing: 'cubic-bezier(0.34, 1.4, 0.64, 1)' },
      );
    } catch { /* 动画失败无碍功能 */ }
  }
  session.lastHudLabelLen = rangeText.length;
  const scrubber = root.querySelector('#reader-scrubber');
  if (scrubber) {
    scrubber.value = String(session.currentPage);
    // 日漫 RTL 下把进度条设为从右向左自然符合直觉（条漫/LTR 从左到右）
    scrubber.style.direction = session.prefs.direction === 'rtl' ? 'rtl' : 'ltr';
  }

  // 更新顶栏三态翻译胶囊
  const trHost = root.querySelector('#reader-tr-pill-host');
  if (trHost && session.translator) {
    trHost.innerHTML = session.translator.renderModePillHtml();
    trHost.querySelectorAll('[data-tr-mode]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        session.translator.setMode(btn.dataset.trMode);
      });
    });
  }

  // 更新翻译状态轻胶囊
  const statusHost = root.querySelector('#reader-status-slot');
  if (statusHost && session.translator) {
    statusHost.innerHTML = session.translator.renderStatusPillHtml();
    const retryBtn = statusHost.querySelector('[data-tr-retry]');
    if (retryBtn) {
      retryBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const pg = Number(retryBtn.dataset.trRetry);
        session.translator.ensurePagesTranslated([pg], { force: true });
      });
    }
  }

  // 更新双页「跨页对齐」快捷胶囊显隐与激活状态
  const spreadBtn = root.querySelector('#reader-spread-offset-btn');
  if (spreadBtn) {
    const doubleActive = isDoubleSpreadActive(session.prefs);
    spreadBtn.hidden = !doubleActive;
    const isOffset = Boolean(session.prefs.spread_offset);
    spreadBtn.classList.toggle('is-active', doubleActive && isOffset);
    spreadBtn.setAttribute('aria-pressed', isOffset ? 'true' : 'false');
  }

  // 章节末页「下一话无缝续读」轻提示
  updateNextChapterPrompt(session, root);
  // 同步免手自动阅读按钮与调速浮条
  syncAutoReadUi(session, root);
}

function syncAutoReadUi(session, root) {
  if (!session || session.destroyed || !root || !session.autoRead) return;
  const state = session.autoRead.getState();

  const btn = root.querySelector('#reader-autoread-btn');
  if (btn) {
    btn.classList.toggle('is-active', state.running);
    btn.setAttribute('aria-pressed', state.running ? 'true' : 'false');
    btn.innerHTML = `${iconHtml(state.running ? 'pause' : 'play', 'icon-sm')}<span>${state.running ? '暂停' : '自动'}</span>`;
  }

  const slot = root.querySelector('#reader-autoread-bar-slot');
  if (!slot) return;
  if (!state.running) {
    slot.innerHTML = '';
    return;
  }

  const canSlow = state.level > AUTO_READ_MIN_LEVEL;
  const canFast = state.level < AUTO_READ_MAX_LEVEL;
  const sleepLabel = state.sleepMinutes > 0 ? `${state.sleepMinutes}分` : '定时';
  slot.innerHTML = `
    <div class="reader-autoread-bar" id="reader-autoread-bar" role="region" aria-label="自动阅读调速控制">
      <button type="button" class="reader-autoread-ctrl" data-ar="slower" aria-label="减慢自动阅读速度" ${canSlow ? '' : 'disabled'}>−</button>
      <span class="reader-autoread-speed" id="reader-autoread-speed" aria-live="polite">${esc(state.label)}</span>
      <button type="button" class="reader-autoread-ctrl" data-ar="faster" aria-label="加快自动阅读速度" ${canFast ? '' : 'disabled'}>+</button>
      <button type="button" class="reader-autoread-ctrl reader-autoread-timer ${state.sleepMinutes > 0 ? 'is-active' : ''}" data-ar="sleep" title="睡前定时自动停止（关 / 10 / 20 / 30 分钟）" aria-label="睡前定时">${esc(sleepLabel)}</button>
      <button type="button" class="reader-autoread-ctrl is-pause" data-ar="pause" aria-label="暂停自动阅读">
        ${iconHtml('pause', 'icon-sm')}
      </button>
    </div>
  `;

  const bar = slot.querySelector('#reader-autoread-bar');
  bar?.addEventListener('pointerdown', (e) => e.stopPropagation());
  bar?.addEventListener('click', (e) => e.stopPropagation());
  bar?.querySelector('[data-ar="slower"]')?.addEventListener('click', () => {
    bridge.haptic('light');
    session.autoRead?.stepSpeed(-1);
  });
  bar?.querySelector('[data-ar="faster"]')?.addEventListener('click', () => {
    bridge.haptic('light');
    session.autoRead?.stepSpeed(1);
  });
  bar?.querySelector('[data-ar="sleep"]')?.addEventListener('click', () => {
    bridge.haptic('light');
    const mins = session.autoRead?.cycleSleepTimer() || 0;
    showToast(mins > 0 ? `自动阅读将在 ${mins} 分钟后静默停止` : '已关闭睡前定时', 'info', 1600);
  });
  bar?.querySelector('[data-ar="pause"]')?.addEventListener('click', () => {
    bridge.haptic('light');
    session.autoRead?.pause('manual');
  });
}

function sanitizeFilenamePart(raw) {
  const cleaned = String(raw || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || '页间').slice(0, 60);
}

function triggerAnchorDownload(href, filename, { openNewTab = false } = {}) {
  const link = document.createElement('a');
  link.href = href;
  link.download = filename;
  link.rel = 'noopener';
  if (openNewTab) link.target = '_blank';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

async function saveCurrentPageImage(session, root) {
  if (!session || session.destroyed || session.isSavingPage || !session.pages.length) return;
  const pageIdx = clamp(session.currentPage, 0, session.pages.length - 1);
  const page = session.pages[pageIdx];
  const imgUrl = page?.url;
  if (!imgUrl) {
    showToast('当前页暂无可保存的原图', 'error', 1800);
    return;
  }

  const filename = `${sanitizeFilenamePart(session.title)}-P${pageIdx + 1}.jpg`;
  const btn = root?.querySelector('[data-rd="save-page"]');
  session.isSavingPage = true;
  if (btn) btn.setAttribute('aria-busy', 'true');

  try {
    if (imgUrl.startsWith('data:')) {
      triggerAnchorDownload(imgUrl, filename);
      bridge.haptic('light');
      showToast(`已保存 ${filename}`, 'success', 2000);
      return;
    }

    const res = await fetch(imgUrl, { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const objectUrl = URL.createObjectURL(blob);
    try {
      triggerAnchorDownload(objectUrl, filename);
    } finally {
      setTimeout(() => {
        try { URL.revokeObjectURL(objectUrl); } catch { /* ignore */ }
      }, 1500);
    }
    bridge.haptic('light');
    showToast(`已保存 ${filename}`, 'success', 2000);
  } catch {
    try {
      triggerAnchorDownload(imgUrl, filename, { openNewTab: true });
      bridge.haptic('light');
      showToast(`已尝试下载 ${filename}`, 'info', 2000);
    } catch {
      showToast('保存当前页原图失败，请稍后重试', 'error', 2200);
    }
  } finally {
    session.isSavingPage = false;
    if (btn) btn.removeAttribute('aria-busy');
  }
}

function getNextChapter(session) {
  if (!Array.isArray(session.chapters) || session.chapters.length <= 1) return null;
  if (session.chapterIndex < 0 || session.chapterIndex >= session.chapters.length - 1) return null;
  return session.chapters[session.chapterIndex + 1] || null;
}

function isOnLastPage(session) {
  if (!session.pages.length) return false;
  const visible = getVisiblePages(session);
  if (!visible.length) return false;
  return Math.max(...visible) >= session.pages.length - 1;
}

function updateNextChapterPrompt(session, root) {
  const slot = root.querySelector('#reader-next-chapter-slot');
  if (!slot) return;
  const nextCh = getNextChapter(session);
  // v7.6 · 庆祝层存续期间（含消散动画）绝不渲染章节结束卡——两套完成语义绝不叠罗汉同屏互搏
  const celebrationActive = Boolean(session.celebrationVisible) || Boolean(root.querySelector('.reader-complete-layer'));
  const shouldShow = !session.destroyed
    && !celebrationActive
    && isOnLastPage(session)
    && session.jumpBackPage === null;

  const key = shouldShow
    ? `${session.chapterIndex}:${nextCh ? (nextCh.key || nextCh.id || nextCh.book_id || 'next') : 'end'}`
    : '';
  if (key === session.nextChapterPromptKey) return;
  session.nextChapterPromptKey = key;

  if (!shouldShow) {
    slot.innerHTML = '';
    return;
  }

  const nextLabel = nextCh
    ? (nextCh.title || `第 ${nextCh.chapter_number ?? (session.chapterIndex + 2)} 话`)
    : (session.chapterTitle || session.title || '本册已全部读完');

  slot.innerHTML = `
    <div class="reader-chapter-end-card" id="reader-chapter-end-card" role="region" aria-label="章节末尾过渡卡">
      <div class="reader-chapter-end-meta">
        <span class="reader-chapter-end-eyebrow">本章已读完</span>
        <span class="reader-chapter-end-title">${esc(nextLabel)}</span>
      </div>
      <div class="reader-chapter-end-actions">
        ${nextCh ? `
          <button type="button" class="reader-chapter-end-btn is-primary" id="reader-next-chapter-btn" aria-label="进入下一话：${esc(nextLabel)}">
            <span>进入下一话</span>
            ${iconHtml('chevron-right', 'icon-sm')}
          </button>
        ` : ''}
        <button type="button" class="reader-chapter-end-btn ${nextCh ? 'is-ghost' : 'is-primary'}" id="reader-end-library-btn" aria-label="返回书库">
          <span>返回书库</span>
        </button>
      </div>
    </div>
  `;

  const card = slot.querySelector('#reader-chapter-end-card');
  card?.addEventListener('pointerdown', (e) => e.stopPropagation());
  card?.addEventListener('click', (e) => e.stopPropagation());

  const nextBtn = slot.querySelector('#reader-next-chapter-btn');
  nextBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    bridge.haptic('light');
    switchChapter(session, 1);
  });

  const libBtn = slot.querySelector('#reader-end-library-btn');
  libBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    bridge.haptic('light');
    closeReader();
  });
}

function showJumpBack(session, root, fromPage, targetPage = session.currentPage) {
  if (fromPage === null || fromPage === undefined) return;
  if (Math.abs(targetPage - fromPage) < 3) return;
  session.jumpBackPage = fromPage;
  if (session.jumpBackTimer) clearTimeout(session.jumpBackTimer);

  const slot = root.querySelector('#reader-jumpback-slot');
  if (!slot) return;
  slot.innerHTML = `
    <button type="button" class="reader-jumpback-pill" id="reader-jumpback-btn">
      ${iconHtml('restore', 'icon-sm')}
      <span>回到第 ${fromPage + 1} 页</span>
    </button>
  `;
  const btn = slot.querySelector('#reader-jumpback-btn');
  btn?.addEventListener('pointerdown', (e) => e.stopPropagation());
  btn?.addEventListener('click', (e) => {
    e.stopPropagation();
    const target = session.jumpBackPage;
    clearJumpBack(session, root);
    if (target !== null) {
      bridge.haptic('light');
      jumpToPage(session, root, target, { recordJumpBackFrom: null });
    }
  });

  session.jumpBackTimer = setTimeout(() => clearJumpBack(session, root), 10000);
  updateNextChapterPrompt(session, root);
}

function clearJumpBack(session, root) {
  session.jumpBackPage = null;
  if (session.jumpBackTimer) {
    clearTimeout(session.jumpBackTimer);
    session.jumpBackTimer = null;
  }
  const slot = root.querySelector('#reader-jumpback-slot');
  if (slot) slot.innerHTML = '';
  updateNextChapterPrompt(session, root);
}

function setHudVisible(session, root, visible) {
  session.hudVisible = Boolean(visible);
  root.classList.toggle('hud-visible', session.hudVisible);
  if (!session.hudVisible && session.aaOpen) {
    session.aaOpen = false;
    renderAaPopover(session, root);
  }
  bridge.setStatusBarHidden(!session.hudVisible);
}

function resetZoom(session, root, { animate = false } = {}) {
  session.zoom = 1;
  session.panX = 0;
  session.panY = 0;
  applyCanvasTransform(session, root, { animate });
}

function zoomBy(session, root, delta) {
  if (session.prefs.direction === 'webtoon') return;
  const nextZoom = clamp(Number((session.zoom + delta).toFixed(2)), 1, 4);
  if (nextZoom <= ZOOM_ACTIVE_THRESHOLD) {
    resetZoom(session, root, { animate: true });
    return;
  }
  session.zoom = nextZoom;
  const stage = root.querySelector('#reader-stage');
  if (stage) {
    const maxX = Math.max(0, (stage.clientWidth * (session.zoom - 1)) / 2 + 40);
    const maxY = Math.max(0, (stage.clientHeight * (session.zoom - 1)) / 2 + 40);
    session.panX = clamp(session.panX, -maxX, maxX);
    session.panY = clamp(session.panY, -maxY, maxY);
  }
  applyCanvasTransform(session, root, { animate: true });
}

function applyCanvasTransform(session, root, { animate = false, dragOffsetX = 0 } = {}) {
  const stage = root.querySelector('#reader-stage');
  const canvas = root.querySelector('.reader-paged-canvas');
  if (stage) {
    stage.classList.toggle('is-zoomed', session.zoom > ZOOM_ACTIVE_THRESHOLD);
  }
  if (!canvas) return;

  if (session.zoomAnimTimer) {
    clearTimeout(session.zoomAnimTimer);
    session.zoomAnimTimer = null;
  }
  if (animate) {
    canvas.classList.add('is-zoom-animating');
    session.zoomAnimTimer = setTimeout(() => {
      session.zoomAnimTimer = null;
      canvas.classList.remove('is-zoom-animating');
    }, 260);
  } else {
    canvas.classList.remove('is-zoom-animating');
  }

  if (session.zoom <= 1.01) {
    const ox = Math.abs(dragOffsetX) > 0.5 ? dragOffsetX.toFixed(1) : '0';
    canvas.style.transform = `translate3d(${ox}px, 0, 0) scale(1)`;
  } else {
    canvas.style.transform = `translate3d(${session.panX.toFixed(1)}px, ${session.panY.toFixed(1)}px, 0) scale(${session.zoom.toFixed(3)})`;
  }
}

function triggerEdgeBump(root, delta, isRtl) {
  const canvas = root.querySelector('.reader-paged-canvas');
  if (!canvas) return;
  // 边缘轻弹方向与翻页意图保持直觉一致
  const bumpLeft = isRtl ? (delta < 0) : (delta > 0);
  const cls = bumpLeft ? 'is-edge-bump-left' : 'is-edge-bump-right';
  canvas.classList.remove('is-edge-bump-left', 'is-edge-bump-right');
  // 强制重排以重新触发轻弹动画
  void canvas.offsetWidth;
  canvas.classList.add(cls);
  setTimeout(() => canvas.classList.remove(cls), 280);
}

function renderStage(session, root, { restoreAnchor = false } = {}) {
  const stage = root.querySelector('#reader-stage');
  if (!stage) return;

  // 先回收旧画布图片内存
  stage.querySelectorAll('img').forEach((img) => { img.src = ''; });
  session.mountedStripPages.clear();
  resetZoom(session, root);

  if (session.prefs.direction === 'webtoon') {
    stage.classList.add('is-webtoon');
    renderWebtoonStage(session, root, stage, { restoreAnchor });
  } else {
    stage.classList.remove('is-webtoon');
    renderPagedStage(session, root, stage);
  }
  session.autoRead?.notifyModeChanged();
}

/**
 * 单/双页分页模式渲染（支持日漫 RTL / 美漫 LTR + 智能跨页检测 + 缩放平移）
 */
function renderPagedStage(session, root, stage, { transitionDir = 'none' } = {}) {
  const spreads = buildSpreads(session.pages, session.prefs);
  const spreadIdx = findSpreadIndexForPage(spreads, session.currentPage);
  const visiblePages = spreads[spreadIdx] || [session.currentPage];
  const isDouble = visiblePages.length > 1;
  const isRtl = session.prefs.direction === 'rtl';
  const filterCss = getImageFilterCss(session);
  const pro = session.proPrefs || DEFAULT_PRO_PREFS;
  const gutterClass = isDouble && pro.doublePageGutter !== 'none'
    ? `is-gutter-${pro.doublePageGutter}`
    : '';

  // 竖屏/单页宽跨页虚拟拆页判定（零额外内存）
  const activeSinglePage = !isDouble ? session.pages[visiblePages[0]] : null;
  const isVirtualSplit = shouldSplitPageVirtually({
    page: activeSinglePage,
    isDoubleSpread: isDouble,
    isWebtoon: false,
    proPrefs: pro,
    comicInfoDoubleSet: session.comicInfoDoubleSet,
    fullSpreadBypassPage: session.fullSpreadBypassPage,
  });
  if (isVirtualSplit) {
    if (session.splitHalf !== 'first' && session.splitHalf !== 'second') {
      session.splitHalf = 'first';
    }
  } else {
    session.splitHalf = null;
  }
  const splitInfo = isVirtualSplit ? resolveSplitHalfSide(session.splitHalf, isRtl) : null;

  let enterClass = '';
  if (transitionDir === 'next') {
    enterClass = isRtl ? 'is-enter-from-left' : 'is-enter-from-right';
  } else if (transitionDir === 'prev') {
    enterClass = isRtl ? 'is-enter-from-right' : 'is-enter-from-left';
  }

  stage.innerHTML = `
    <div class="reader-paged-canvas" id="reader-paged-canvas">
      <div class="reader-spread ${isRtl ? 'is-rtl' : ''} ${isDouble ? 'is-double' : ''} ${gutterClass} ${enterClass}">
        ${visiblePages.map((pgIdx) => {
          const page = session.pages[pgIdx];
          const splitCls = splitInfo ? `is-split-half is-split-${splitInfo.side}` : '';
          return `
            <div class="reader-page-slot ${splitCls}" data-page-slot="${pgIdx}">
              <div class="page-media-frame ${splitCls}" data-frame-page="${pgIdx}">
                <img class="reader-page-img ${splitCls}"
                     data-img-page="${pgIdx}"
                     src="${esc(page.url)}"
                     alt="第 ${pgIdx + 1} 页"
                     draggable="false"
                     style="filter:${filterCss};" />
              </div>
            </div>
          `;
        }).join('')}
      </div>
      ${splitInfo ? `
        <button type="button" class="reader-split-pill" id="reader-split-full-btn" title="临时查看完整双页跨页构图">
          <span>${esc(splitInfo.label)} · 看完整跨页</span>
        </button>
      ` : (session.fullSpreadBypassPage === visiblePages[0] && !isDouble ? `
        <button type="button" class="reader-split-pill" id="reader-split-resume-btn" title="恢复竖屏自动拆页阅读">
          <span>恢复拆页阅读</span>
        </button>
      ` : '')}
    </div>
  `;

  stage.querySelector('#reader-split-full-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    session.fullSpreadBypassPage = visiblePages[0];
    session.splitHalf = null;
    bridge.haptic('light');
    renderPagedStage(session, root, stage);
  });
  stage.querySelector('#reader-split-resume-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    session.fullSpreadBypassPage = null;
    session.splitHalf = 'first';
    bridge.haptic('light');
    renderPagedStage(session, root, stage);
  });

  // 监听图片实际尺寸，若在双页状态下发现某页实为横版宽跨页，立即自动独享整页（根治 E20）
  stage.querySelectorAll('.reader-page-img').forEach((img, idxInSpread) => {
    const pgIdx = Number(img.dataset.imgPage);
    const frame = img.closest('.page-media-frame');
    const onImgReady = () => {
      if (session.destroyed) return;
      const page = session.pages[pgIdx];
      if (page && img.naturalWidth > 0 && img.naturalHeight > 0) {
        const hadDims = page.width > 0 && page.height > 0;
        page.width = img.naturalWidth;
        page.height = img.naturalHeight;
        if (!hadDims && isDouble && isPageLandscape(page)) {
          // 刚探测出宽跨页，重新排布单/双页避免挤坏跨页
          renderPagedStage(session, root, stage);
          updateHud(session);
          return;
        }
        if (!hadDims && !isDouble && !isVirtualSplit && shouldSplitPageVirtually({
          page,
          isDoubleSpread: false,
          isWebtoon: false,
          proPrefs: pro,
          comicInfoDoubleSet: session.comicInfoDoubleSet,
          fullSpreadBypassPage: session.fullSpreadBypassPage,
        })) {
          session.splitHalf = 'first';
          renderPagedStage(session, root, stage);
          updateHud(session);
          return;
        }
      }
      if (idxInSpread === 0) {
        applyAmbientForImage(session, root, img);
      }
      if (session.enhance?.autoCrop && !splitInfo) {
        applyCropToImage(img, true);
      }
      if (frame && session.translator) {
        session.translator.renderOverlayInto(frame, pgIdx);
      }
    };
    if (img.complete && img.naturalWidth > 0) {
      onImgReady();
    } else {
      img.addEventListener('load', onImgReady, { once: true });
    }
    attachResilientImageLoader(img, frame, pgIdx, session.pages[pgIdx]?.url || img.src, session);
  });

  // 绑定单指点击翻页 / 中心开关HUD / 双击缩放 / 双指捏合缩放
  bindPagedGestures(session, root, stage);

  // 触发相邻页浏览器预热（仅 1~2 张轻量预热）
  preloadAdjacent(session, visiblePages);
  // 触发翻译与进度保存
  session.translator?.ensurePagesTranslated(visiblePages);
  scheduleSaveProgress(session);
  updateHud(session);
}

function preloadAdjacent(session, visiblePages) {
  if (!visiblePages.length) return;
  const maxV = Math.max(...visiblePages);
  const targets = [maxV + 1, maxV + 2].filter((i) => i >= 0 && i < session.pages.length);
  for (const idx of targets) {
    const img = new Image();
    img.decoding = 'async';
    img.src = session.pages[idx].url;
  }
}

function bindPagedGestures(session, root, stage) {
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
  let singleTapTimer = null;

  const dist2 = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  const mid2 = (a, b) => ({ x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 });

  const clampPan = () => {
    const maxX = Math.max(0, (stage.clientWidth * (session.zoom - 1)) / 2 + 40);
    const maxY = Math.max(0, (stage.clientHeight * (session.zoom - 1)) / 2 + 40);
    session.panX = clamp(session.panX, -maxX, maxX);
    session.panY = clamp(session.panY, -maxY, maxY);
  };

  const isBoundaryDelta = (delta) => {
    const spreads = buildSpreads(session.pages, session.prefs);
    const curSpreadIdx = findSpreadIndexForPage(spreads, session.currentPage);
    const nextSpreadIdx = curSpreadIdx + delta;
    if (nextSpreadIdx < 0) {
      return !(session.chapters.length > 1 && session.chapterIndex > 0);
    }
    if (nextSpreadIdx >= spreads.length) {
      return !(session.chapters.length > 1 && session.chapterIndex >= 0 && session.chapterIndex < session.chapters.length - 1);
    }
    return false;
  };

  stage.onpointerdown = (e) => {
    if (session.loupe?.isActive() || session.edgeBrightness?.isActive()) return;
    if (e.target.closest('.translate-bubble')) return;
    if (session.autoRead?.isRunning()) {
      session.autoRead.notifyUserInteraction('user');
    }
    pointers.set(e.pointerId, e);
    if (pointers.size === 1) {
      moved = false;
      gestureHadMultiTouch = false;
      isHorizontalSwipe = false;
      dragStartX = e.clientX;
      dragStartY = e.clientY;
      panStartX = session.panX;
      panStartY = session.panY;
      stage.classList.toggle('is-dragging', session.zoom > ZOOM_ACTIVE_THRESHOLD);
    } else if (pointers.size === 2) {
      gestureHadMultiTouch = true;
      isHorizontalSwipe = false;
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
      session.zoom = clamp(pinchStartZoom * ratio, 1, 4);
      if (session.zoom <= 1.02) {
        session.zoom = 1;
        session.panX = 0;
        session.panY = 0;
      } else {
        session.panX = pinchStartPanX + (m.x - pinchStartMidX);
        session.panY = pinchStartPanY + (m.y - pinchStartMidY);
        clampPan();
      }
      moved = true;
      applyCanvasTransform(session, root, { animate: false });
      return;
    }

    if (pointers.size === 1) {
      const dx = e.clientX - dragStartX;
      const dy = e.clientY - dragStartY;
      if (Math.hypot(dx, dy) > 8) moved = true;

      // 放大态（scale > 1.05）优先平移画面，防止边缘拖拽误触发翻页
      if (session.zoom > ZOOM_ACTIVE_THRESHOLD) {
        session.panX = panStartX + dx;
        session.panY = panStartY + dy;
        clampPan();
        applyCanvasTransform(session, root, { animate: false });
        return;
      }

      // 未放大态水平拖拽：提供轻盈跟手与边缘阻尼反馈
      if (!gestureHadMultiTouch && Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        isHorizontalSwipe = true;
        const isRtl = session.prefs.direction === 'rtl';
        const delta = dx < 0 ? (isRtl ? -1 : 1) : (isRtl ? 1 : -1);
        const atBoundary = isBoundaryDelta(delta);
        const damped = atBoundary
          ? Math.sign(dx) * Math.min(28, Math.pow(Math.abs(dx), 0.72))
          : clamp(dx * 0.28, -56, 56);
        applyCanvasTransform(session, root, { animate: false, dragOffsetX: damped });
      }
    }
  };

  const endPointer = (e) => {
    if (!pointers.has(e.pointerId)) return;
    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;
    const wasSingle = pointers.size === 1;
    pointers.delete(e.pointerId);

    // 双指松开其中一指时，将剩余一指平滑重锚为平移起点，避免画面跳变
    if (!wasSingle) {
      if (pointers.size === 1) {
        const remaining = Array.from(pointers.values())[0];
        dragStartX = remaining.clientX;
        dragStartY = remaining.clientY;
        panStartX = session.panX;
        panStartY = session.panY;
      }
      return;
    }

    stage.classList.remove('is-dragging');

    // 双指捏合结束时，若缩放接近 1x 则平滑复位
    if (gestureHadMultiTouch) {
      if (session.zoom <= ZOOM_ACTIVE_THRESHOLD) {
        resetZoom(session, root, { animate: true });
      }
      return;
    }

    // 未放大时支持水平轻扫翻页；未达阈值则平滑回弹
    if (session.zoom <= ZOOM_ACTIVE_THRESHOLD && (isHorizontalSwipe || (Math.abs(dx) > 54 && Math.abs(dx) > Math.abs(dy) * 1.4))) {
      isHorizontalSwipe = false;
      if (Math.abs(dx) > 54 && Math.abs(dx) > Math.abs(dy) * 1.3) {
        const isRtl = session.prefs.direction === 'rtl';
        const delta = dx < 0 ? (isRtl ? -1 : 1) : (isRtl ? 1 : -1);
        if (isBoundaryDelta(delta)) {
          applyCanvasTransform(session, root, { animate: true, dragOffsetX: 0 });
        }
        stepPage(session, root, delta);
      } else {
        applyCanvasTransform(session, root, { animate: true, dragOffsetX: 0 });
      }
      return;
    }

    if (moved || session.loupe?.isActive() || session.loupe?.wasJustUsed() || session.edgeBrightness?.isActive() || session.edgeBrightness?.wasJustUsed()) return;

    // 检测单指双击缩放（若开启「0ms 零延迟单点翻页」则跳过双击等待）
    const instantTap = Boolean(session.proPrefs?.disableDoubleTapZoom);
    const now = Date.now();
    const isDoubleTap = !instantTap
      && (now - session.lastTapAt < 280)
      && Math.hypot(e.clientX - session.lastTapX, e.clientY - session.lastTapY) < 32;
    session.lastTapAt = now;
    session.lastTapX = e.clientX;
    session.lastTapY = e.clientY;

    if (isDoubleTap) {
      if (singleTapTimer) {
        clearTimeout(singleTapTimer);
        singleTapTimer = null;
      }
      if (session.zoom > ZOOM_ACTIVE_THRESHOLD) {
        resetZoom(session, root, { animate: true });
      } else {
        const rect = stage.getBoundingClientRect();
        session.zoom = 2.2;
        session.panX = (rect.width / 2 - (e.clientX - rect.left)) * 0.9;
        session.panY = (rect.height / 2 - (e.clientY - rect.top)) * 0.9;
        clampPan();
        applyCanvasTransform(session, root, { animate: true });
      }
      bridge.haptic('light');
      return;
    }

    // 单击：按当前热区预设解析动作（开启 instantTap 时 0ms 瞬发）
    const tapX = e.clientX;
    const tapY = e.clientY;
    const rect = stage.getBoundingClientRect();
    const relX = (tapX - rect.left) / Math.max(1, rect.width);
    const relY = (tapY - rect.top) / Math.max(1, rect.height);

    const runSingleTap = () => {
      singleTapTimer = null;
      if (session.destroyed) return;
      if (session.aaOpen) {
        session.aaOpen = false;
        renderAaPopover(session, root);
        return;
      }
      // 放大态点击任意区域仅切换静谧 HUD，不误翻页
      if (session.zoom > ZOOM_ACTIVE_THRESHOLD) {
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

    if (instantTap) {
      runSingleTap();
    } else {
      singleTapTimer = setTimeout(runSingleTap, 220);
    }
  };

  stage.onpointerup = endPointer;
  stage.onpointercancel = (e) => {
    pointers.delete(e.pointerId);
    stage.classList.remove('is-dragging');
    if (isHorizontalSwipe && session.zoom <= ZOOM_ACTIVE_THRESHOLD) {
      isHorizontalSwipe = false;
      applyCanvasTransform(session, root, { animate: true, dragOffsetX: 0 });
    }
  };
}

/**
 * 条漫连续纵滚虚拟窗口（严格仅挂载当前 ±3 页 DOM 及时回收内存 E03 + 锚点恢复 E05）
 */
function estimateSlotHeight(session, pageIdx, trackWidth) {
  const remembered = session.pageHeights.get(pageIdx);
  if (remembered && remembered > 120) return remembered;
  const page = session.pages[pageIdx];
  if (page && page.width > 0 && page.height > 0) {
    return Math.max(240, Math.round((trackWidth * page.height) / page.width));
  }
  return Math.max(540, Math.round(trackWidth * 1.42));
}

function renderWebtoonStage(session, root, stage, { restoreAnchor = false } = {}) {
  // 切换至条漫时清除分页模式残留的动态页缘底色
  stage.style.background = '';
  const trackWidth = Math.min(860, stage.clientWidth || window.innerWidth || 820);
  stage.innerHTML = `
    <div class="reader-strip-track" id="reader-strip-track">
      ${session.pages.map((_, idx) => {
        const h = estimateSlotHeight(session, idx, trackWidth);
        return `
          <div class="strip-page-slot" data-strip-idx="${idx}" style="min-height:${h}px;">
            <div class="strip-placeholder" style="min-height:${h}px;">第 ${idx + 1} 页</div>
          </div>
        `;
      }).join('')}
    </div>
  `;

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

  // 条漫轻点画布开关 HUD
  stage.onclick = (e) => {
    if (session.loupe?.isActive() || session.loupe?.wasJustUsed() || session.edgeBrightness?.isActive() || session.edgeBrightness?.wasJustUsed()) return;
    if (e.target.closest('.translate-bubble')) return;
    if (session.aaOpen) {
      session.aaOpen = false;
      renderAaPopover(session, root);
      return;
    }
    setHudVisible(session, root, !session.hudVisible);
  };

  const syncScrollState = () => {
    if (session.destroyed || session.isRestoringAnchor || session.prefs.direction !== 'webtoon') return;
    const anchorY = stage.scrollTop + stage.clientHeight * 0.25;
    const slots = stage.querySelectorAll('.strip-page-slot');
    let foundIdx = session.currentPage;
    let foundFrac = 0;

    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i];
      const top = slot.offsetTop;
      const height = Math.max(1, slot.offsetHeight);
      if (anchorY >= top && anchorY <= top + height) {
        foundIdx = i;
        foundFrac = clamp((stage.scrollTop - top) / height, 0, 0.99);
        break;
      }
      if (top > anchorY) {
        foundIdx = Math.max(0, i - 1);
        const prev = slots[foundIdx];
        foundFrac = prev ? clamp((stage.scrollTop - prev.offsetTop) / Math.max(1, prev.offsetHeight), 0, 0.99) : 0;
        break;
      }
      if (i === slots.length - 1) {
        foundIdx = i;
        foundFrac = clamp((stage.scrollTop - top) / height, 0, 0.99);
      }
    }

    const pageChanged = foundIdx !== session.currentPage;
    session.currentPage = foundIdx;
    session.pageFraction = foundFrac;

    if (pageChanged) {
      session.etaTracker?.recordPageChange(foundIdx);
      updateWebtoonWindow(session, stage);
      updateHud(session);
      session.translator?.ensurePagesTranslated([foundIdx]);
    }
    scheduleSaveProgress(session);
  };

  stage.onscroll = () => {
    if (session.scrollRaf) return;
    session.scrollRaf = requestAnimationFrame(() => {
      session.scrollRaf = 0;
      syncScrollState();
    });
  };

  updateWebtoonWindow(session, stage);

  if (restoreAnchor) {
    scrollWebtoonToAnchor(session, stage, session.currentPage, session.pageFraction);
  }
  updateHud(session);
  session.translator?.ensurePagesTranslated([session.currentPage]);
}

function scrollWebtoonToAnchor(session, stage, pageIdx, fraction = 0) {
  const slot = stage.querySelector(`.strip-page-slot[data-strip-idx="${pageIdx}"]`);
  if (!slot) return;
  session.isRestoringAnchor = true;
  const targetTop = slot.offsetTop + clamp(fraction, 0, 0.99) * slot.offsetHeight;
  stage.scrollTop = Math.max(0, Math.round(targetTop));
  updateWebtoonWindow(session, stage);
  requestAnimationFrame(() => {
    session.isRestoringAnchor = false;
  });
}

function updateWebtoonWindow(session, stage) {
  const minKeep = Math.max(0, session.currentPage - VIRTUAL_RADIUS);
  const maxKeep = Math.min(session.pages.length - 1, session.currentPage + VIRTUAL_RADIUS);
  const filterCss = getImageFilterCss(session);

  // 1. 卸载离开 ±3 窗口的页面 DOM 与位图内存（根治 E03）
  for (const mountedIdx of Array.from(session.mountedStripPages)) {
    if (mountedIdx < minKeep || mountedIdx > maxKeep) {
      const slot = stage.querySelector(`.strip-page-slot[data-strip-idx="${mountedIdx}"]`);
      if (slot) {
        const measuredH = slot.offsetHeight || session.pageHeights.get(mountedIdx) || 560;
        session.pageHeights.set(mountedIdx, measuredH);
        slot.style.minHeight = `${measuredH}px`;
        slot.querySelectorAll('img').forEach((img) => { img.src = ''; });
        slot.innerHTML = `<div class="strip-placeholder" style="min-height:${measuredH}px;">第 ${mountedIdx + 1} 页</div>`;
      }
      session.mountedStripPages.delete(mountedIdx);
    }
  }

  // 2. 挂载进入 ±3 窗口的页面
  for (let idx = minKeep; idx <= maxKeep; idx++) {
    if (session.mountedStripPages.has(idx)) continue;
    const slot = stage.querySelector(`.strip-page-slot[data-strip-idx="${idx}"]`);
    const page = session.pages[idx];
    if (!slot || !page) continue;

    slot.innerHTML = `
      <div class="page-media-frame" data-frame-page="${idx}">
        <img class="reader-page-img"
             data-img-page="${idx}"
             src="${esc(page.url)}"
             alt="第 ${idx + 1} 页"
             decoding="async"
             draggable="false"
             style="filter:${filterCss};" />
      </div>
    `;
    session.mountedStripPages.add(idx);

    const frame = slot.querySelector('.page-media-frame');
    const img = slot.querySelector('.reader-page-img');
    const onLoad = () => {
      if (session.destroyed) return;
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        page.width = img.naturalWidth;
        page.height = img.naturalHeight;
        const renderedH = img.offsetHeight || slot.offsetHeight;
        if (renderedH > 80) {
          session.pageHeights.set(idx, renderedH);
          slot.style.minHeight = `${renderedH}px`;
        }
      }
      if (session.enhance?.autoCrop) {
        applyCropToImage(img, true);
      }
      if (frame && session.translator) {
        session.translator.renderOverlayInto(frame, idx);
      }
    };
    if (img.complete && img.naturalWidth > 0) onLoad();
    else img.addEventListener('load', onLoad, { once: true });
    attachResilientImageLoader(img, frame, idx, page.url, session);
  }
}

/**
 * 断图自动重试（最多 2 次退避重拉）+ 彻底失败时提供单页一键重载按钮
 */
function attachResilientImageLoader(img, frame, pageIdx, baseUrl, session) {
  if (!img || !baseUrl) return;
  let retries = 0;
  const maxRetries = 2;

  const appendRetryParam = (url, attempt) => {
    const sep = url.includes('?') ? '&' : '?';
    return `${url}${sep}_r=${attempt}&_t=${Date.now()}`;
  };

  img.addEventListener('error', () => {
    if (session?.destroyed) return;
    if (retries < maxRetries) {
      retries += 1;
      const delayMs = retries === 1 ? 450 : 1100;
      setTimeout(() => {
        if (session?.destroyed || !img.isConnected) return;
        img.src = appendRetryParam(baseUrl, retries);
      }, delayMs);
      return;
    }
    if (!frame || frame.querySelector('.reader-img-retry-pill')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-secondary btn-sm reader-img-retry-pill';
    btn.style.cssText = 'position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);z-index:8;';
    btn.textContent = `第 ${pageIdx + 1} 页加载失败 · 点此重试`;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      btn.remove();
      retries = 0;
      img.src = appendRetryParam(baseUrl, Date.now() % 10000);
    });
    frame.appendChild(btn);
  });
}

function refreshVisibleOverlays(session) {
  if (session.destroyed || !session.translator) return;
  const root = document.getElementById('reader-root');
  if (!root) return;
  root.querySelectorAll('.page-media-frame[data-frame-page]').forEach((frame) => {
    const pgIdx = Number(frame.dataset.framePage);
    session.translator.renderOverlayInto(frame, pgIdx);
  });
}

function stepPage(session, root, delta, { fromAutoRead = false, fromHudButton = false } = {}) {
  if (!session.pages.length) return false;
  if (!fromAutoRead && session.autoRead?.isRunning()) {
    session.autoRead.notifyUserInteraction('manual');
  }
  // 翻页时自动收起 HUD 工具栏（Aidoku v0.8.2；点击底栏自身翻页按钮时保持展开方便连点）
  if (!fromHudButton && !fromAutoRead && session.proPrefs?.hideHudOnTurn && session.hudVisible && !session.aaOpen) {
    setHudVisible(session, root, false);
  }
  const stage = root.querySelector('#reader-stage');
  if (session.prefs.direction === 'webtoon') {
    if (!stage) return false;
    stage.scrollBy({ top: delta * Math.round(stage.clientHeight * 0.82), behavior: 'smooth' });
    return true;
  }

  // 竖屏/分屏宽跨页虚拟半页先在页内流转（first → second / second → first）
  if (session.splitHalf === 'first' && delta > 0) {
    session.splitHalf = 'second';
    bridge.haptic('light');
    renderPagedStage(session, root, stage, { transitionDir: 'next' });
    return true;
  }
  if (session.splitHalf === 'second' && delta < 0) {
    session.splitHalf = 'first';
    bridge.haptic('light');
    renderPagedStage(session, root, stage, { transitionDir: 'prev' });
    return true;
  }

  const spreads = buildSpreads(session.pages, session.prefs);
  const curSpreadIdx = findSpreadIndexForPage(spreads, session.currentPage);
  const nextSpreadIdx = curSpreadIdx + delta;

  if (nextSpreadIdx < 0) {
    if (session.chapters.length > 1 && session.chapterIndex > 0) {
      switchChapter(session, -1);
      return true;
    } else {
      bridge.haptic('light');
      triggerEdgeBump(root, delta, session.prefs.direction === 'rtl');
      showToast('已是第一页', 'info', 1300);
      return false;
    }
  }
  if (nextSpreadIdx >= spreads.length) {
    session.flowTracker?.recordChapterFinished();
    if (session.chapters.length > 1 && session.chapterIndex >= 0 && session.chapterIndex < session.chapters.length - 1) {
      switchChapter(session, 1);
      return true;
    } else {
      persistProgressNow(session, { completed: true });
      bridge.haptic('light');
      triggerEdgeBump(root, delta, session.prefs.direction === 'rtl');
      showCompletionCelebration(session, root);
      return false;
    }
  }

  session.currentPage = spreads[nextSpreadIdx][0];
  session.splitHalf = delta < 0 ? 'second' : 'first';
  session.fullSpreadBypassPage = null;
  session.pageFraction = 0;
  session.etaTracker?.recordPageChange(session.currentPage);
  bridge.haptic('light');
  resetZoom(session, root);
  renderPagedStage(session, root, stage, { transitionDir: delta > 0 ? 'next' : 'prev' });
  return true;
}

function jumpToPage(session, root, targetPage, { recordJumpBackFrom = null } = {}) {
  if (session.autoRead?.isRunning()) {
    session.autoRead.notifyUserInteraction('manual');
  }
  const clamped = clamp(Number(targetPage) || 0, 0, Math.max(0, session.pages.length - 1));
  session.currentPage = clamped;
  session.splitHalf = 'first';
  session.fullSpreadBypassPage = null;
  session.pageFraction = 0;
  session.etaTracker?.recordPageChange(clamped);
  if (recordJumpBackFrom !== null && recordJumpBackFrom !== undefined) {
    showJumpBack(session, root, recordJumpBackFrom, clamped);
  }
  const stage = root.querySelector('#reader-stage');
  if (!stage) return;

  if (session.prefs.direction === 'webtoon') {
    scrollWebtoonToAnchor(session, stage, clamped, 0);
    updateHud(session);
    session.translator?.ensurePagesTranslated([clamped]);
    scheduleSaveProgress(session);
  } else {
    resetZoom(session, root);
    renderPagedStage(session, root, stage);
  }
}

async function switchChapter(session, delta) {
  session.autoRead?.pause('chapter_switch');
  const nextIdx = session.chapterIndex + delta;
  if (nextIdx < 0 || nextIdx >= session.chapters.length) return;
  const ch = session.chapters[nextIdx];
  if (!ch) return;

  if (session.online) {
    await openReader({
      online: true,
      sourceId: session.sourceId,
      mangaKey: session.mangaKey,
      chapterKey: ch.key || ch.id,
      workId: session.workId,
      title: session.title,
      chapterTitle: ch.title || `第 ${ch.chapter_number ?? nextIdx + 1} 话`,
      chapterNumber: ch.chapter_number ?? null,
      chapters: session.chapters,
      chapterIndex: nextIdx,
      viewerHint: session.viewerHint,
      backupCandidates: session.backupCandidates,
    }, session.actions);
  } else if (ch.book_id || ch.id) {
    await openReader({
      online: false,
      bookId: ch.book_id || ch.id,
      sourceId: session.sourceId,
      workId: session.workId,
      title: session.title,
      chapterTitle: ch.title || '',
      chapters: session.chapters,
      chapterIndex: nextIdx,
      startPage: 0,
    }, session.actions);
  }
}

/**
 * 阅读器内「跨源换源续读」：切至同作品其他备选源，并自动匹配相同话数无缝续读
 */
function openSwitchSourceModal(session) {
  if (!session.online || !session.backupCandidates.length) return;
  const targetNum = session.chapterNumber ?? session.chapters[session.chapterIndex]?.chapter_number ?? null;

  openModal({
    title: '换源续读（同作品备选源）',
    sheet: true,
    bodyHtml: `
      <p class="field-hint" style="margin:0 0 12px;">
        当前正在阅读：<strong>${esc(session.chapterTitle || session.title)}</strong>${targetNum != null ? `（自动为您匹配第 ${targetNum} 话）` : ''}。
      </p>
      <div class="chapter-list">
        ${session.backupCandidates.map((cand, idx) => `
          <div class="chapter-row">
            <div class="chapter-main" data-reader-pick-src="${idx}">
              <div class="chapter-title">${esc(cand.source_name || cand.source_id)} ${cand.score ? `<span class="badge badge-accent">${cand.score}分</span>` : ''}</div>
              <div class="chapter-sub"><span>${esc(cand.source_id)}</span>${cand.avg_latency_ms != null ? `<span>${cand.avg_latency_ms}ms</span>` : ''}</div>
            </div>
            <button type="button" class="btn btn-primary btn-sm" data-reader-pick-src="${idx}">切换</button>
          </div>
        `).join('')}
      </div>
    `,
    onMount: (panel, close) => {
      panel.querySelectorAll('[data-reader-pick-src]').forEach((el) => {
        el.addEventListener('click', async () => {
          const idx = Number(el.getAttribute('data-reader-pick-src'));
          const cand = session.backupCandidates[idx];
          if (!cand) return;
          close();
          showToast(`正在从「${cand.source_name || cand.source_id}」拉取同话章节…`, 'info', 1800);
          try {
            const res = await api.getSourceChapters(cand.source_id, cand.manga.key, { silent: true });
            const chs = Array.isArray(res?.chapters) ? res.chapters : (Array.isArray(res) ? res : []);
            if (!chs.length) {
              showToast('该备选源暂未返回章节', 'error');
              return;
            }
            let matchIdx = -1;
            if (targetNum != null) {
              matchIdx = chs.findIndex((c) => c.chapter_number != null && Number(c.chapter_number) === Number(targetNum));
            }
            if (matchIdx < 0) matchIdx = Math.min(Math.max(0, session.chapterIndex), chs.length - 1);
            const nextCh = chs[matchIdx];
            const nextBackups = [
              {
                source_id: session.sourceId,
                source_name: session.sourceId,
                manga: { key: session.mangaKey, title: session.title },
              },
              ...session.backupCandidates.filter((_, i) => i !== idx),
            ];
            openReader({
              online: true,
              sourceId: cand.source_id,
              mangaKey: cand.manga.key,
              chapterKey: nextCh.key,
              title: cand.manga.title || session.title,
              chapterTitle: nextCh.title || (nextCh.chapter_number != null ? `第 ${nextCh.chapter_number} 话` : ''),
              chapterNumber: nextCh.chapter_number ?? null,
              workId: `${cand.source_id}:${cand.manga.key}`,
              chapters: chs,
              chapterIndex: matchIdx,
              viewerHint: session.viewerHint,
              backupCandidates: nextBackups,
              startPage: 0,
            }, session.actions);
            bridge.haptic('success');
          } catch (err) {
            showToast(`换源失败：${err?.message || '请稍后再试'}`, 'error', 2400);
          }
        });
      });
    },
  });
}

function scheduleSaveProgress(session) {
  if (session.online || !session.bookId || session.destroyed) return;
  if (session.saveTimer) clearTimeout(session.saveTimer);
  session.saveTimer = setTimeout(() => {
    session.saveTimer = null;
    persistProgressNow(session);
  }, 750);
}

function persistProgressNow(session, extra = {}) {
  if (session.online || !session.bookId || !session.pages.length) return;
  const visible = getVisiblePages(session);
  const maxVisible = visible.length ? Math.max(...visible) : session.currentPage;
  const completed = extra.completed ?? (maxVisible >= session.pages.length - 1);
  const key = `${session.currentPage}:${session.pageFraction.toFixed(2)}:${completed ? 1 : 0}`;
  if (key === session.lastSavedKey && !extra.completed) return;
  session.lastSavedKey = key;

  api.saveProgress(session.bookId, {
    page: session.currentPage,
    page_fraction: Number(session.pageFraction.toFixed(3)),
    completed: Boolean(completed),
    explicitly_unread: false,
  }).catch(() => {
    // 离线容错
  });

  // 同步更新本地内存书库进度，回到书库立刻呈现最新进度
  const localBook = store.books.find((b) => b.id === session.bookId);
  if (localBook) {
    localBook.current_page = session.currentPage;
    localBook.completed = Boolean(completed);
    localBook.last_read_at = Date.now();
  }
}

async function savePrefPatch(session, root, patch, { rerenderStage = false, reset = false } = {}) {
  const prevDir = session.prefs.direction;
  const prevSpread = session.prefs.spread;
  const prevOffset = session.prefs.spread_offset;

  session.prefs = reset
    ? normalizePrefs({}, session.viewerHint)
    : normalizePrefs({ ...session.prefs, ...patch }, session.viewerHint);
  applyVisualPrefs(session, root);
  if (rerenderStage) {
    renderStage(session, root, { restoreAnchor: true });
  }
  updateHud(session);

  const scope = session.activeScope;
  const scopeId = scope === 'book' ? session.bookId : (scope === 'source' ? session.sourceId : null);
  try {
    const res = await api.putReaderPrefs({
      scope,
      scope_id: scopeId || null,
      patch: reset ? {} : toBackendPrefsPatch(patch),
      reset,
      book_id: session.bookId || null,
      source_id: session.sourceId || null,
    }, { silent: true });
    if (res?.layers) session.prefsLayers = res.layers;
    if (res?.explanations) session.prefsExplanations = res.explanations;
    if (res?.effective) {
      const nextEffective = normalizePrefs(res.effective, session.viewerHint);
      const layoutChanged = nextEffective.direction !== session.prefs.direction
        || nextEffective.spread !== session.prefs.spread
        || nextEffective.spread_offset !== session.prefs.spread_offset
        || (reset && (nextEffective.direction !== prevDir || nextEffective.spread !== prevSpread || nextEffective.spread_offset !== prevOffset));
      session.prefs = nextEffective;
      applyVisualPrefs(session, root);
      if (layoutChanged) {
        renderStage(session, root, { restoreAnchor: true });
        updateHud(session);
      }
    }
  } catch {
    // 本地即时生效，静默容忍离线
  }
  if (session.aaOpen) renderAaPopover(session, root);
}

/**
 * Aa 阅读设置浮层：四级预设继承链 + 生效项永久可见可关（根治 E21）
 */
function renderAaPopover(session, root) {
  const host = root.querySelector('#reader-aa-host');
  if (!host) return;
  if (!session.aaOpen) {
    host.innerHTML = '';
    return;
  }

  const p = session.prefs;
  const enh = session.enhance || loadEnhanceState();
  const activeLayer = resolveLayerLabel(session.prefsLayers);
  const isWebtoon = p.direction === 'webtoon';
  const activeImageBadges = getEnhanceBadges(enh);
  const enhIsDefault = isEnhanceDefault(enh);

  host.innerHTML = `
    <div class="reader-popover" role="dialog" aria-label="阅读显示设置">
      <div class="pop-section">
        <div class="pop-row">
          <span class="pop-label">四级预设继承</span>
          <span class="pop-source-tag">当前生效：${esc(activeLayer)}</span>
        </div>
        <div class="inherit-chain">
          <span class="${activeLayer === '内置预设' ? 'badge badge-accent' : ''}">内置预设</span>
          <span>→</span>
          <span class="${activeLayer === '用户默认' ? 'badge badge-accent' : ''}">用户默认</span>
          <span>→</span>
          <span class="${activeLayer === '来源覆盖' ? 'badge badge-accent' : ''}">来源覆盖</span>
          <span>→</span>
          <span class="${activeLayer === '作品覆盖' ? 'badge badge-accent' : ''}">作品覆盖</span>
        </div>
        <div class="pop-row" style="margin-top:4px;">
          <div class="segmented" style="width:100%;" id="aa-scope-seg">
            ${session.bookId ? `<button type="button" class="segmented-item ${session.activeScope === 'book' ? 'active' : ''}" data-scope="book" style="flex:1;">仅本书</button>` : ''}
            ${session.sourceId ? `<button type="button" class="segmented-item ${session.activeScope === 'source' ? 'active' : ''}" data-scope="source" style="flex:1;">此来源</button>` : ''}
            <button type="button" class="segmented-item ${session.activeScope === 'user_default' ? 'active' : ''}" data-scope="user_default" style="flex:1;">全局默认</button>
          </div>
        </div>
      </div>

      <div class="pop-section">
        <div class="pop-label">阅读方向与模式</div>
        <div class="segmented" style="width:100%;" id="aa-dir-seg">
          <button type="button" class="segmented-item ${p.direction === 'rtl' ? 'active' : ''}" data-dir="rtl" style="flex:1;">日漫 RTL</button>
          <button type="button" class="segmented-item ${p.direction === 'ltr' ? 'active' : ''}" data-dir="ltr" style="flex:1;">美漫 LTR</button>
          <button type="button" class="segmented-item ${p.direction === 'webtoon' ? 'active' : ''}" data-dir="webtoon" style="flex:1;">条漫纵滚</button>
        </div>

        ${!isWebtoon ? `
          <div class="pop-row" style="margin-top:6px;">
            <span class="pop-label">单 / 双页排布</span>
            <div class="segmented" id="aa-spread-seg">
              <button type="button" class="segmented-item ${p.spread === 'auto' ? 'active' : ''}" data-spread="auto">自动</button>
              <button type="button" class="segmented-item ${p.spread === 'single' ? 'active' : ''}" data-spread="single">单页</button>
              <button type="button" class="segmented-item ${p.spread === 'double' ? 'active' : ''}" data-spread="double">双页</button>
            </div>
          </div>
          <div class="pop-row">
            <div>
              <div class="pop-label">双页偏移校正</div>
              <div class="text-muted" style="font-size:11px;">跨页错位时切换，自动保护横版大跨页</div>
            </div>
            <label class="switch">
              <input type="checkbox" id="aa-offset-chk" ${p.spread_offset ? 'checked' : ''} />
              <span class="switch-track"></span>
            </label>
          </div>
          <div class="pop-row">
            <span class="pop-label">双页中缝效果</span>
            <div class="segmented" id="aa-gutter-seg">
              <button type="button" class="segmented-item ${session.proPrefs.doublePageGutter === 'none' ? 'active' : ''}" data-gutter="none">无缝</button>
              <button type="button" class="segmented-item ${session.proPrefs.doublePageGutter === 'paper' ? 'active' : ''}" data-gutter="paper">书脊折痕</button>
              <button type="button" class="segmented-item ${session.proPrefs.doublePageGutter === 'gap' ? 'active' : ''}" data-gutter="gap">间距</button>
            </div>
          </div>
          <div class="pop-row">
            <div>
              <div class="pop-label">竖屏宽跨页自动拆页</div>
              <div class="text-muted" style="font-size:11px;">竖屏/分屏单页时自动分右/左两半读，不缩成小条</div>
            </div>
            <label class="switch">
              <input type="checkbox" id="aa-splitwide-chk" ${session.proPrefs.splitWideSpreads ? 'checked' : ''} />
              <span class="switch-track"></span>
            </label>
          </div>
        ` : `
          <div class="text-muted" style="font-size:11px;">条漫模式已开启 ±3 页虚拟窗口内存保护与旋转锚点恢复。</div>
          <div>
            <div class="pop-row"><span class="pop-label">条漫内容宽度</span><span class="pop-value-num" id="aa-wt-width-val">${session.proPrefs.webtoonWidth}%</span></div>
            <input type="range" class="pop-slider" id="aa-wt-width" min="60" max="100" step="5" value="${session.proPrefs.webtoonWidth}" />
          </div>
          <div class="pop-row">
            <span class="pop-label">条漫页间距</span>
            <div class="segmented" id="aa-wt-gap-seg">
              <button type="button" class="segmented-item ${session.proPrefs.webtoonGap === 0 ? 'active' : ''}" data-wt-gap="0">无缝 0px</button>
              <button type="button" class="segmented-item ${session.proPrefs.webtoonGap === 8 ? 'active' : ''}" data-wt-gap="8">紧凑 8px</button>
              <button type="button" class="segmented-item ${session.proPrefs.webtoonGap === 16 ? 'active' : ''}" data-wt-gap="16">舒展 16px</button>
            </div>
          </div>
        `}
      </div>

      <div class="pop-section">
        <div class="pop-row">
          <span class="pop-label">画面与护眼</span>
          <div class="pop-enhance-actions">
            <span id="aa-enhance-badge">${activeImageBadges.length ? `<span class="badge badge-amber">${esc(activeImageBadges.join(' · '))}</span>` : '<span class="text-muted" style="font-size:11px;">原画未修饰</span>'}</span>
            ${!enhIsDefault ? '<button type="button" class="pop-enhance-reset" id="aa-enhance-reset-btn">恢复默认</button>' : ''}
          </div>
        </div>
        <div class="segmented" style="width:100%;" id="aa-optical-preset-seg" aria-label="快捷光学预设">
          <button type="button" class="segmented-item" data-optical-preset="raw" style="flex:1;">原画</button>
          <button type="button" class="segmented-item" data-optical-preset="crisp" style="flex:1;">清晰线稿</button>
          <button type="button" class="segmented-item" data-optical-preset="night" style="flex:1;">深夜护眼</button>
        </div>
        <div class="pop-row">
          <div>
            <div class="pop-label">动态页缘环境色</div>
            <div class="text-muted" style="font-size:11px;">自动采样页边融化黑/白留白，暗页更沉浸</div>
          </div>
          <label class="switch">
            <input type="checkbox" id="aa-ambient-chk" ${session.proPrefs.ambientBg ? 'checked' : ''} />
            <span class="switch-track"></span>
          </label>
        </div>
        <div>
          <div class="pop-row"><span class="pop-label">高清线稿锐化</span><span class="pop-value-num" id="aa-sharpen-val">${session.proPrefs.sharpen}%</span></div>
          <input type="range" class="pop-slider" id="aa-sharpen" min="0" max="100" step="10" value="${session.proPrefs.sharpen}" />
        </div>
        <div class="pop-row">
          <div>
            <div class="pop-label">精准自动裁白边</div>
            <div class="text-muted" style="font-size:11px;">智能识别四边白/黑边距（上限 18%），不误切气泡</div>
          </div>
          <label class="switch">
            <input type="checkbox" id="aa-crop-chk" ${enh.autoCrop ? 'checked' : ''} />
            <span class="switch-track"></span>
          </label>
        </div>

        <div class="pop-row" style="margin-top:2px;">
          <div>
            <div class="pop-label">深夜防刺眼压白</div>
            <div class="text-muted" style="font-size:11px;">柔和压低高光与微暖纸色，不反色不毁画风</div>
          </div>
          <div class="segmented" id="aa-nightdim-seg">
            <button type="button" class="segmented-item ${enh.nightDim === 'off' ? 'active' : ''}" data-night-dim="off">关闭</button>
            <button type="button" class="segmented-item ${enh.nightDim === 'soft' ? 'active' : ''}" data-night-dim="soft">柔和</button>
            <button type="button" class="segmented-item ${enh.nightDim === 'deep' ? 'active' : ''}" data-night-dim="deep">深度</button>
          </div>
        </div>

        <div>
          <div class="pop-row"><span class="pop-label">对比度增强</span><span class="pop-value-num" id="aa-contrast-val">${enh.contrast}%</span></div>
          <input type="range" class="pop-slider" id="aa-contrast" min="90" max="130" step="2" value="${enh.contrast}" />
        </div>
        <div>
          <div class="pop-row"><span class="pop-label">暖色护眼</span><span class="pop-value-num" id="aa-warmth-val">${enh.warmth}%</span></div>
          <input type="range" class="pop-slider" id="aa-warmth" min="0" max="40" step="2" value="${enh.warmth}" />
        </div>
        <div>
          <div class="pop-row"><span class="pop-label">画面亮度</span><span class="pop-value-num" id="aa-brightness-val">${enh.brightness}%</span></div>
          <input type="range" class="pop-slider" id="aa-brightness" min="60" max="115" step="5" value="${enh.brightness}" />
        </div>
      </div>

      <div class="pop-section">
        <div class="pop-row">
          <span class="pop-label">操控与热区</span>
          <button type="button" class="pop-enhance-reset" id="aa-shortcuts-btn" title="查看外接键盘与蓝牙翻页器快捷键 (?)">快捷键 ?</button>
        </div>
        <div class="segmented" style="width:100%;" id="aa-tapzone-seg">
          ${TAP_ZONE_PRESETS.map((preset) => `
            <button type="button" class="segmented-item ${session.tapZonePreset === preset.id ? 'active' : ''}" data-tap-zone="${preset.id}" style="flex:1;">${esc(preset.label)}</button>
          `).join('')}
        </div>
        <div class="text-muted" style="font-size:11px;">
          ${esc((TAP_ZONE_PRESETS.find((item) => item.id === session.tapZonePreset) || TAP_ZONE_PRESETS[0]).desc)}
        </div>
        <div class="pop-row" style="margin-top:2px;">
          <div>
            <div class="pop-label">翻页自动隐藏工具栏</div>
            <div class="text-muted" style="font-size:11px;">无需额外轻点中央收起顶底栏</div>
          </div>
          <label class="switch">
            <input type="checkbox" id="aa-hidehud-chk" ${session.proPrefs.hideHudOnTurn ? 'checked' : ''} />
            <span class="switch-track"></span>
          </label>
        </div>
        <div class="pop-row">
          <div>
            <div class="pop-label">禁用双击缩放（0ms 瞬发翻页）</div>
            <div class="text-muted" style="font-size:11px;">消除双击判定等待，双指捏合依然可用</div>
          </div>
          <label class="switch">
            <input type="checkbox" id="aa-instanttap-chk" ${session.proPrefs.disableDoubleTapZoom ? 'checked' : ''} />
            <span class="switch-track"></span>
          </label>
        </div>
      </div>

      <div class="pop-row">
        <button type="button" class="btn btn-secondary btn-sm" id="aa-reset-btn">
          ${iconHtml('restore', 'icon-sm')}<span>恢复默认</span>
        </button>
        <button type="button" class="btn btn-primary btn-sm" id="aa-done-btn">完成</button>
      </div>
    </div>
  `;

  const pop = host.querySelector('.reader-popover');
  pop?.addEventListener('click', (e) => e.stopPropagation());
  pop?.addEventListener('pointerdown', (e) => e.stopPropagation());

  pop?.querySelectorAll('#aa-scope-seg [data-scope]').forEach((btn) => {
    btn.addEventListener('click', () => {
      session.activeScope = btn.dataset.scope;
      renderAaPopover(session, root);
    });
  });

  pop?.querySelectorAll('#aa-dir-seg [data-dir]').forEach((btn) => {
    btn.addEventListener('click', () => {
      savePrefPatch(session, root, { direction: btn.dataset.dir }, { rerenderStage: true });
    });
  });

  pop?.querySelectorAll('#aa-spread-seg [data-spread]').forEach((btn) => {
    btn.addEventListener('click', () => {
      savePrefPatch(session, root, { spread: btn.dataset.spread }, { rerenderStage: true });
    });
  });

  pop?.querySelector('#aa-offset-chk')?.addEventListener('change', (e) => {
    savePrefPatch(session, root, { spread_offset: e.target.checked ? 1 : 0 }, { rerenderStage: true });
  });

  const updateEnhanceBadgeInline = () => {
    const badgeEl = pop?.querySelector('#aa-enhance-badge');
    if (!badgeEl) return;
    const badges = getEnhanceBadges(session.enhance);
    badgeEl.innerHTML = badges.length
      ? `<span class="badge badge-amber">${esc(badges.join(' · '))}</span>`
      : '<span class="text-muted" style="font-size:11px;">原画未修饰</span>';
  };

  const commitEnhance = (patch, { rerenderPop = false } = {}) => {
    session.enhance = saveEnhanceState({ ...session.enhance, ...patch });
    applyVisualPrefs(session, root);
    if (rerenderPop) {
      renderAaPopover(session, root);
    } else {
      updateEnhanceBadgeInline();
    }
  };

  pop?.querySelector('#aa-crop-chk')?.addEventListener('change', (e) => {
    commitEnhance({ autoCrop: e.target.checked }, { rerenderPop: true });
  });

  pop?.querySelectorAll('#aa-nightdim-seg [data-night-dim]').forEach((btn) => {
    btn.addEventListener('click', () => {
      commitEnhance({ nightDim: btn.dataset.nightDim }, { rerenderPop: true });
    });
  });

  const bindEnhanceSlider = (id, valId, key) => {
    const el = pop?.querySelector(id);
    const valEl = pop?.querySelector(valId);
    if (!el) return;
    el.addEventListener('input', () => {
      const nextVal = Number(el.value);
      if (valEl) valEl.textContent = `${nextVal}%`;
      commitEnhance({ [key]: nextVal }, { rerenderPop: false });
    });
    el.addEventListener('change', () => {
      commitEnhance({ [key]: Number(el.value) }, { rerenderPop: true });
    });
  };
  bindEnhanceSlider('#aa-contrast', '#aa-contrast-val', 'contrast');
  bindEnhanceSlider('#aa-warmth', '#aa-warmth-val', 'warmth');
  bindEnhanceSlider('#aa-brightness', '#aa-brightness-val', 'brightness');

  pop?.querySelector('#aa-enhance-reset-btn')?.addEventListener('click', () => {
    session.enhance = saveEnhanceState(DEFAULT_ENHANCE_STATE);
    session.proPrefs = saveProPrefs({ ...session.proPrefs, sharpen: 0 });
    applyVisualPrefs(session, root);
    renderAaPopover(session, root);
    showToast('已恢复默认画面与护眼设置', 'info');
  });

  const commitProPrefs = (patch, { rerenderStage = false, rerenderPop = true } = {}) => {
    session.proPrefs = saveProPrefs({ ...session.proPrefs, ...patch });
    applyVisualPrefs(session, root);
    if (rerenderStage) {
      const stage = root.querySelector('#reader-stage');
      if (stage) renderStage(session, root);
    }
    if (rerenderPop) renderAaPopover(session, root);
  };

  pop?.querySelectorAll('#aa-gutter-seg [data-gutter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      bridge.haptic('light');
      commitProPrefs({ doublePageGutter: btn.dataset.gutter }, { rerenderStage: true });
    });
  });
  pop?.querySelector('#aa-splitwide-chk')?.addEventListener('change', (e) => {
    session.splitHalf = e.target.checked ? 'first' : null;
    session.fullSpreadBypassPage = null;
    commitProPrefs({ splitWideSpreads: e.target.checked }, { rerenderStage: true });
  });
  pop?.querySelector('#aa-wt-width')?.addEventListener('input', (e) => {
    const val = Number(e.target.value);
    const valEl = pop.querySelector('#aa-wt-width-val');
    if (valEl) valEl.textContent = `${val}%`;
    commitProPrefs({ webtoonWidth: val }, { rerenderStage: false, rerenderPop: false });
  });
  pop?.querySelectorAll('#aa-wt-gap-seg [data-wt-gap]').forEach((btn) => {
    btn.addEventListener('click', () => {
      commitProPrefs({ webtoonGap: Number(btn.dataset.wtGap) }, { rerenderStage: false });
    });
  });
  pop?.querySelector('#aa-ambient-chk')?.addEventListener('change', (e) => {
    commitProPrefs({ ambientBg: e.target.checked }, { rerenderStage: e.target.checked });
  });
  pop?.querySelector('#aa-sharpen')?.addEventListener('input', (e) => {
    const val = Number(e.target.value);
    const valEl = pop.querySelector('#aa-sharpen-val');
    if (valEl) valEl.textContent = `${val}%`;
    commitProPrefs({ sharpen: val }, { rerenderStage: false, rerenderPop: false });
  });
  pop?.querySelectorAll('#aa-optical-preset-seg [data-optical-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const kind = btn.dataset.opticalPreset;
      bridge.haptic('light');
      if (kind === 'raw') {
        session.enhance = saveEnhanceState(DEFAULT_ENHANCE_STATE);
        commitProPrefs({ sharpen: 0 }, { rerenderStage: false });
        showToast('已切换：原画模式', 'info', 1400);
      } else if (kind === 'crisp') {
        session.enhance = saveEnhanceState({ ...session.enhance, colorMode: 'deyellow', contrast: 112, nightDim: 'off' });
        commitProPrefs({ sharpen: 50 }, { rerenderStage: false });
        showToast('已切换：清晰线稿（轻锐化 + 去泛黄）', 'info', 1600);
      } else if (kind === 'night') {
        session.enhance = saveEnhanceState({ ...session.enhance, nightDim: 'soft', warmth: 16, brightness: 90 });
        commitProPrefs({ sharpen: 0 }, { rerenderStage: false });
        showToast('已切换：深夜护眼（压白底 + 暖色）', 'info', 1600);
      }
    });
  });
  pop?.querySelector('#aa-hidehud-chk')?.addEventListener('change', (e) => {
    commitProPrefs({ hideHudOnTurn: e.target.checked }, { rerenderStage: false });
  });
  pop?.querySelector('#aa-instanttap-chk')?.addEventListener('change', (e) => {
    commitProPrefs({ disableDoubleTapZoom: e.target.checked }, { rerenderStage: false });
  });

  pop?.querySelectorAll('#aa-tapzone-seg [data-tap-zone]').forEach((btn) => {
    btn.addEventListener('click', () => {
      session.tapZonePreset = saveTapZonePreset(btn.dataset.tapZone);
      renderAaPopover(session, root);
      showTapZonePreview(root, session.tapZonePreset, session.prefs.direction === 'rtl', 1600);
      bridge.haptic('light');
    });
  });

  pop?.querySelector('#aa-shortcuts-btn')?.addEventListener('click', () => {
    session.aaOpen = false;
    renderAaPopover(session, root);
    openShortcutsModal();
  });

  pop?.querySelector('#aa-reset-btn')?.addEventListener('click', async () => {
    session.enhance = saveEnhanceState(DEFAULT_ENHANCE_STATE);
    applyVisualPrefs(session, root);
    await savePrefPatch(session, root, {}, { rerenderStage: true, reset: true });
    showToast('已恢复默认阅读设置', 'info');
  });

  pop?.querySelector('#aa-done-btn')?.addEventListener('click', () => {
    session.aaOpen = false;
    renderAaPopover(session, root);
  });
}

function openThumbsDrawer(session, root) {
  const visible = new Set(getVisiblePages(session));
  const originPage = session.currentPage;

  openModal({
    title: `页面缩略图（共 ${session.pages.length} 页）`,
    sheet: true,
    wide: true,
    bodyHtml: `
      <div class="thumb-grid">
        ${session.pages.map((p, idx) => `
          <button type="button" class="thumb-item ${visible.has(idx) ? 'active' : ''}" data-thumb-idx="${idx}">
            <div class="thumb-img-wrap">
              <img src="${esc(p.thumb_url || p.url)}" alt="第 ${idx + 1} 页" loading="lazy" />
            </div>
            <span class="thumb-num">${idx + 1}</span>
          </button>
        `).join('')}
      </div>
    `,
    onMount: (panel, close) => {
      const activeEl = panel.querySelector('.thumb-item.active');
      activeEl?.scrollIntoView({ block: 'center', behavior: 'instant' });
      panel.querySelectorAll('[data-thumb-idx]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = Number(btn.dataset.thumbIdx);
          close();
          jumpToPage(session, root, idx, { recordJumpBackFrom: originPage });
        });
      });
    },
  });
}

/**
 * v7.5 U9 · 书签缎带：一小段 2D 缎带从阅读区顶边落入（轻摆 settle）+ 触感，
 * 停留片刻后优雅收向角落淡出，结束即移除 DOM。
 * reduced-motion：无落入动画，角落指示短暂闪现。
 */
function showBookmarkRibbon(session, root) {
  if (!root || session.destroyed) return;
  root.querySelector('.reader-bookmark-ribbon')?.remove();
  root.querySelector('.reader-bookmark-corner-flash')?.remove();

  if (prefersReducedMotion()) {
    const flash = document.createElement('div');
    flash.className = 'reader-bookmark-corner-flash';
    flash.setAttribute('aria-hidden', 'true');
    root.appendChild(flash);
    setTimeout(() => flash.remove(), 1200);
    return;
  }

  const ribbon = document.createElement('div');
  ribbon.className = 'reader-bookmark-ribbon';
  ribbon.setAttribute('aria-hidden', 'true');
  ribbon.innerHTML = `<svg viewBox="0 0 22 34" width="22" height="34" aria-hidden="true">
    <path d="M1 0h20v32l-10-7.5L1 32V0z" fill="currentColor"/>
  </svg>`;
  root.appendChild(ribbon);
  haptic('light');
  // 落入 → settle 由 CSS keyframes 完成；900ms 后收向角落淡出
  setTimeout(() => {
    if (!ribbon.isConnected) return;
    ribbon.classList.add('is-retiring');
    setTimeout(() => ribbon.remove(), 420);
  }, 1300);
}

/**
 * v7.5 U10 · 读完一卷的温暖庆祝时刻：水墨印章敲章入场 + 暖金微粒 + 光晕扩散 +
 * 下一步温润 pills。非阻塞（pointer-events 透明）、点即消散、临时 DOM 全清理。
 */
function showCompletionCelebration(session, root) {
  if (!root || session.destroyed || session.celebrationShown) return;
  session.celebrationShown = true;
  root.querySelector('.reader-complete-layer')?.remove();

  // v7.6 · 庆祝独占舞台：立即清掉已渲染的章节结束卡，并阻断其生命周期内重建。
  // 提前失效 prompt 缓存 key，保证庆祝消散后能干净恢复「返回书库」出口。
  session.celebrationVisible = true;
  session.nextChapterPromptKey = '';
  const endSlot = root.querySelector('#reader-next-chapter-slot');
  if (endSlot) endSlot.innerHTML = '';

  const reduced = prefersReducedMotion();
  const nextCh = getNextChapter(session);
  const layer = document.createElement('div');
  layer.className = 'reader-complete-layer';
  layer.setAttribute('role', 'status');
  layer.setAttribute('aria-label', '本册已读完');
  layer.innerHTML = `
    <div class="reader-complete-glow" aria-hidden="true"></div>
    <div class="reader-complete-stack">
      <div class="reader-complete-seal" aria-hidden="true">
        <svg viewBox="0 0 120 120" width="104" height="104">
          <defs>
            <filter id="seal-rough" x="-20%" y="-20%" width="140%" height="140%">
              <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" result="noise"/>
              <feDisplacementMap in="SourceGraphic" in2="noise" scale="2.6"/>
            </filter>
          </defs>
          <g filter="url(#seal-rough)">
            <circle cx="60" cy="60" r="52" fill="none" stroke="currentColor" stroke-width="4.5" opacity="0.92"/>
            <circle cx="60" cy="60" r="44" fill="none" stroke="currentColor" stroke-width="1.4" opacity="0.5"/>
            <text x="60" y="52" text-anchor="middle" font-size="30" font-weight="700"
                  fill="currentColor" font-family="serif" letter-spacing="4">读</text>
            <text x="60" y="86" text-anchor="middle" font-size="30" font-weight="700"
                  fill="currentColor" font-family="serif" letter-spacing="4">完</text>
          </g>
        </svg>
      </div>
      <div class="reader-complete-caption">${esc(session.chapterTitle || session.title || '本册')} · 读完啦</div>
      <div class="reader-complete-pills">
        ${nextCh ? `<button type="button" class="reader-complete-pill is-primary" data-celebrate="next"><span>下一卷</span>${iconHtml('chevron-right', 'icon-sm')}</button>` : ''}
        <button type="button" class="reader-complete-pill" data-celebrate="note"><span>写句读后感</span></button>
        <button type="button" class="reader-complete-pill" data-celebrate="library"><span>回到书库</span></button>
      </div>
    </div>
  `;
  root.appendChild(layer);

  if (!reduced) {
    haptic('success');
    // 敲章定影瞬间迸发暖金微粒（低频罕见时刻，符合频率定律）
    const seal = layer.querySelector('.reader-complete-seal');
    setTimeout(() => {
      if (seal?.isConnected) {
        burstParticles(seal, {
          count: 12,
          colors: ['#E8B94A', '#D9644A', '#F5D98B', '#C74B36'],
          spread: 44,
          duration: 900,
          shape: 'dot',
        });
      }
    }, 380);
  }

  let dismissed = false;
  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    layer.classList.add('is-dismissing');
    setTimeout(() => {
      layer.remove();
      // v7.6 · 庆祝谢幕后恢复干净的出口：用户留在末页时章节结束卡温和回归
      session.celebrationVisible = false;
      if (!session.destroyed && root.isConnected) {
        session.nextChapterPromptKey = '';
        updateNextChapterPrompt(session, root);
      }
    }, reduced ? 40 : 260);
  };

  // 敲章定影后才允许点散，避免事件同帧误吞；点任意处立即消散，绝不阻塞
  setTimeout(() => {
    layer.addEventListener('pointerdown', dismiss);
  }, 60);
  setTimeout(dismiss, 6000); // 兜底自动消散

  layer.querySelectorAll('[data-celebrate]').forEach((btn) => {
    btn.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
    });
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const act = btn.dataset.celebrate;
      dismiss();
      haptic('light');
      if (act === 'next') {
        switchChapter(session, 1);
      } else if (act === 'library') {
        closeReader().then(() => navigate('library'));
      } else if (act === 'note') {
        // 详情页暂无独立读后感输入，先回到详情页承接后续笔记能力
        const bookId = session.bookId;
        closeReader().then(() => {
          if (bookId) navigate('detail', { bookId });
          else navigate('library');
        });
      }
    });
  });
}

async function openBookmarksDrawer(session, root) {
  if (session.online || !session.bookId) return;
  let list = [];
  try {
    const res = await api.getBookmarks(session.bookId, { silent: true });
    list = Array.isArray(res) ? res : (res?.bookmarks || []);
  } catch {
    list = [];
  }

  const originPage = session.currentPage;

  const renderListHtml = () => {
    if (!list.length) {
      return `<div class="empty-state" style="padding:28px 12px;"><p class="empty-desc" style="margin:0;">暂无书签或摘录。可一键收藏当前第 ${session.currentPage + 1} 页并写下笔记。</p></div>`;
    }
    return list.map((bm) => `
      <div class="bookmark-row" data-bm-id="${esc(bm.id)}">
        <div class="bookmark-body" data-bm-jump="${Number(bm.page) || 0}">
          <div class="bookmark-page">第 ${(Number(bm.page) || 0) + 1} 页 · <span class="text-muted" style="font-weight:400;font-size:12px;">${esc(formatRelativeTime(bm.created_at))}</span></div>
          ${bm.excerpt ? `<div class="bookmark-note" style="font-style:italic;">“${esc(bm.excerpt)}”</div>` : ''}
          ${bm.note ? `<div class="bookmark-note">${esc(bm.note)}</div>` : ''}
        </div>
        <button type="button" class="icon-btn" data-bm-del="${esc(bm.id)}" aria-label="删除书签" style="color:var(--red);">
          ${iconHtml('trash', 'icon-sm')}
        </button>
      </div>
    `).join('');
  };

  const tocEntries = Array.isArray(session.comicInfoToc) ? session.comicInfoToc : [];
  const syncBookmarkTicks = () => {
    session.bookmarkPages = list
      .map((b) => Number(b.page ?? b.page_index))
      .filter((n) => Number.isFinite(n) && n >= 0);
    session.scrubberPreview?.updateTicks();
  };

  openModal({
    title: '书签与摘录',
    sheet: true,
    bodyHtml: `
      ${tocEntries.length ? `
        <div style="padding:12px;border-radius:var(--r-md);background:var(--bg-secondary);margin-bottom:14px;">
          <div style="font-size:12px;font-weight:700;color:var(--ink-2);margin-bottom:8px;">卷内目录（ComicInfo.xml）</div>
          <div style="display:flex;flex-wrap:wrap;gap:6px;">
            ${tocEntries.map((t) => `
              <button type="button" class="btn btn-secondary btn-sm" data-bm-jump="${Number(t.page) || 0}">
                <span>${esc(t.title)} · P${(Number(t.page) || 0) + 1}</span>
              </button>
            `).join('')}
          </div>
        </div>
      ` : ''}
      <div style="padding:12px;border-radius:var(--r-md);background:var(--bg-secondary);margin-bottom:14px;">
        <div style="font-size:13px;font-weight:700;margin-bottom:8px;">收藏当前页（第 ${session.currentPage + 1} 页）</div>
        <div class="field-group" style="margin-bottom:8px;">
          <input id="bm-excerpt" class="input" type="text" placeholder="摘录台词（可选）" />
        </div>
        <div class="field-group" style="margin-bottom:10px;">
          <input id="bm-note" class="input" type="text" placeholder="写点阅读笔记（可选）" />
        </div>
        <button type="button" class="btn btn-primary btn-sm" id="bm-add-btn">
          ${iconHtml('bookmark-fill', 'icon-sm')}<span>添加到书签</span>
        </button>
      </div>
      <div id="bm-list-host">${renderListHtml()}</div>
    `,
    onMount: (panel, close) => {
      const bindRows = () => {
        panel.querySelectorAll('[data-bm-jump]').forEach((el) => {
          el.addEventListener('click', () => {
            const target = Number(el.dataset.bmJump) || 0;
            close();
            jumpToPage(session, root, target, { recordJumpBackFrom: originPage });
          });
        });
        panel.querySelectorAll('[data-bm-del]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const id = btn.dataset.bmDel;
            await api.deleteBookmark(id);
            list = list.filter((b) => String(b.id) !== String(id));
            syncBookmarkTicks();
            panel.querySelector('#bm-list-host').innerHTML = renderListHtml();
            bindRows();
            showToast('已删除书签', 'info');
          });
        });
      };

      bindRows();

      panel.querySelector('#bm-add-btn')?.addEventListener('click', async () => {
        const excerpt = panel.querySelector('#bm-excerpt').value.trim();
        const note = panel.querySelector('#bm-note').value.trim();
        const created = await api.addBookmark({
          book_id: session.bookId,
          page: session.currentPage,
          note,
          excerpt,
        });
        list.unshift(created?.bookmark || created || {
          id: `local_${Date.now()}`,
          book_id: session.bookId,
          page: session.currentPage,
          note,
          excerpt,
          created_at: Date.now(),
        });
        syncBookmarkTicks();
        panel.querySelector('#bm-excerpt').value = '';
        panel.querySelector('#bm-note').value = '';
        panel.querySelector('#bm-list-host').innerHTML = renderListHtml();
        bindRows();
        bridge.haptic('success');
        showToast('已收藏当前页书签', 'success');
        showBookmarkRibbon(session, root);
      });
    },
  });
}

function bindGlobalListeners(session, root) {
  const onKeyDown = (e) => {
    if (session.destroyed) return;
    // 若模态框已打开，让模态框自己的 Escape 处理
    const modalRoot = document.getElementById('modal-root');
    if (modalRoot && modalRoot.children.length > 0) return;

    const tag = (e.target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable) {
      return;
    }

    handleReaderKeyDown(e, {
      isRtl: session.prefs.direction === 'rtl',
      online: session.online,
      onEscape: () => {
        if (session.loupe?.isArmed()) {
          session.loupe.close();
        } else if (session.aaOpen) {
          session.aaOpen = false;
          renderAaPopover(session, root);
        } else {
          closeReader();
        }
      },
      stepPage: (delta) => stepPage(session, root, delta),
      zoomBy: (delta) => zoomBy(session, root, delta),
      resetZoom: () => resetZoom(session, root, { animate: true }),
      toggleHud: () => setHudVisible(session, root, !session.hudVisible),
      openThumbs: () => openThumbsDrawer(session, root),
      cycleTranslate: () => session.translator?.cycleMode(),
      openBookmarks: () => openBookmarksDrawer(session, root),
    });
  };

  // 旋转与 iPad 分屏切换监听：条漫按页内锚点精确恢复(E05)，双页自动模式重新计算单/双页
  let lastWidth = window.innerWidth;
  let lastHeight = window.innerHeight;
  const onResize = () => {
    if (session.destroyed) return;
    const anchorPage = session.currentPage;
    const anchorFraction = session.pageFraction;
    if (session.resizeTimer) clearTimeout(session.resizeTimer);
    session.resizeTimer = setTimeout(() => {
      if (session.destroyed) return;
      const wChanged = Math.abs(window.innerWidth - lastWidth) > 20;
      const hChanged = Math.abs(window.innerHeight - lastHeight) > 20;
      if (!wChanged && !hChanged) return;
      lastWidth = window.innerWidth;
      lastHeight = window.innerHeight;

      const stage = root.querySelector('#reader-stage');
      if (!stage) return;

      if (session.prefs.direction === 'webtoon') {
        // 宽度变化后清空旧像素高度估算，按新宽度比例重构槽位并精确恢复锚点（E05）
        session.pageHeights.clear();
        const trackWidth = Math.min(860, stage.clientWidth || window.innerWidth || 820);
        stage.querySelectorAll('.strip-page-slot').forEach((slot) => {
          const idx = Number(slot.dataset.stripIdx);
          const est = estimateSlotHeight(session, idx, trackWidth);
          slot.style.minHeight = `${est}px`;
          const ph = slot.querySelector('.strip-placeholder');
          if (ph) ph.style.minHeight = `${est}px`;
        });
        scrollWebtoonToAnchor(session, stage, anchorPage, anchorFraction);
      } else if (session.prefs.spread === 'auto') {
        renderPagedStage(session, root, stage);
      }
    }, 120);
  };

  const onPageHide = () => {
    session.autoRead?.pause('hidden');
    persistProgressNow(session);
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      session.autoRead?.pause('hidden');
    }
  };

  const onWheel = () => {
    if (session.autoRead?.isRunning()) {
      session.autoRead.notifyUserInteraction('user');
    }
  };

  const stageEl = root.querySelector('#reader-stage');
  document.addEventListener('keydown', onKeyDown);
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('resize', onResize);
  window.addEventListener('orientationchange', onResize);
  window.addEventListener('pagehide', onPageHide);
  stageEl?.addEventListener('wheel', onWheel, { passive: true });

  session.cleanups.push(() => {
    document.removeEventListener('keydown', onKeyDown);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('orientationchange', onResize);
    window.removeEventListener('pagehide', onPageHide);
    stageEl?.removeEventListener('wheel', onWheel);
  });
}
