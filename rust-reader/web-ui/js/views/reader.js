/* ==========================================================================
   Sumi v6 · Apple Books 级沉浸式漫画阅读器画布
   - 日漫 RTL / 美漫 LTR 单双页（智能跨页检测 + spreadOffset 校正，根治 E20）
   - 条漫连续纵滚（虚拟窗口仅渲染当前 ±3 页及时卸载释放内存 E03 + 旋转/分屏锚点恢复 E05）
   - 单指双击缩放 / 双指捏合缩放 / 拖曳平移 / 键盘快捷键 (←/→/Space/G/T/Esc)
   - Aa 四级预设继承浮层（切模式保留生效图像项可见可关，根治 E21）
   - 缩略图抽屉(G)、快速回跳胶囊、书签与摘录、沉浸式 AI 翻译三态叠层
   ========================================================================== */

import { api, withTokenUrl } from '../api.js';
import { pageIssue, pageIssuePanel } from './reader-image-issue.js';
import { canSeekEdition } from './reader-rescue.js';
import { showSourceSheet } from './reader-source-sheet.js';
import { canPack } from './reader-pack.js';
import { openPackSheet } from './reader-pack-sheet.js';
import { migrationChapter } from './migration-core.js';
import { stageMigrationProgress, waitForMigration } from './migration-progress.js';
import { openMigrationLibrary, switchMigrationSource } from './migration.js';
import {
  chapterPosition, findReplacement, loadOnlinePages, mapReaderPage, readerCandidates, recoveryChain,
  switchLinks, switchSnapshot, validateResumePages,
} from './reader-failover.js';
import { confirmReplacement, previewPage } from './reader-source-preview.js';
import { visualAnchor, locateAnchor } from './reader-visual-anchor.js';
import { createWebtoonRestore, confirmedResumeFraction } from './reader-webtoon-restore.js';
import { decodePage, pageUrl } from './reader-page-match.js';
import { bridge } from '../bridge.js';
import { sse } from '../sse.js';
import { iconHtml } from '../icons.js';
import { milkFrogMark, milkFrogHeadMark, updateFrogScrubberHead } from '../mugi.js';
import { linkedChapters, openReaderNavigation } from './reader-navigation.js';
import { syncOnlineWorkInStore } from './online-shelf.js';
import { isBookInVault, getVaultBookIds } from './library-vault.js';
import { findLocalPages } from './folio-offline.js';
import { downloadTitle, downloadVisible, localPageBinding, readDownload, watchDownload } from './reader-offline.js';
import { nextTarget, createChapterPrefetch } from './reader-prefetch.js';
import {
  store,
  updateAppSettings,
  openModal,
  showToast,
  esc,
  navigate,
  isDarkReading,
  isMilkFrogSkin,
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
  handleReaderVolumePage,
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
import {
  attachPagedGestures,
  attachWebtoonGestures,
} from './reader-gestures.js';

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

// A split spread is a horizontal view preference. Keep it out of the
// vertical scroll fraction, and never remember private or online pages.
function splitMarker(session, mode) {
  if (session.online || !session.bookId || store.incognito || isBookInVault(session.bookId)) return false;
  const key = 'sumi.split.v1.' + session.bookId;
  const value = session.currentPage + '/' + session.pages.length + '/' + session.prefs.direction;
  try {
    if (mode === 'read') return localStorage.getItem(key) === value;
    if (session.prefs.direction !== 'webtoon' && session.splitHalf === 'second') {
      localStorage.setItem(key, value);
    } else if (session.pendingHalfPage == null) {
      localStorage.removeItem(key);
    }
  } catch { /* Storage may be unavailable; the server still owns page progress. */ }
  return false;
}

export function isReaderOpen() {
  return Boolean(activeSession);
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function syncTopbarHeight(root) {
  const topbarEl = root?.querySelector?.('#reader-topbar');
  if (topbarEl && topbarEl.offsetHeight > 0 && root?.style?.setProperty) {
    root.style.setProperty('--reader-topbar-h', `${topbarEl.offsetHeight}px`);
  }
}

function syncRangeFill(el, { isRtl = false } = {}) {
  if (!el || !el.style?.setProperty) return;
  const min = Number(el.min) || 0;
  const max = Number(el.max) || 0;
  const raw = Number(el.value);
  const span = max - min;
  const ratio = span > 0 ? clamp(((Number.isFinite(raw) ? raw : min) - min) / span, 0, 1) : 0;
  el.style.setProperty('--slider-fill', `${(ratio * 100).toFixed(2)}%`);
  el.style.setProperty('--slider-dir', isRtl ? 'to left' : 'to right');
}

// Only override the built-in direction. A person's saved Sumi choices win at every scope.
function migratedPrefs(session, resolved) {
  const effective = resolved.effective || resolved;
  const direction = session.migrationId ? session.migrationViewer : session.viewerHint;
  if (!['rtl', 'ltr', 'vertical', 'webtoon'].includes(direction)) return effective;
  const layer = resolved.explanations?.reading_mode?.source_layer;
  if ((!layer && !session.migrationId) || (layer && layer !== 'preset')) return effective;
  if (['user_default', 'source_override', 'book_override'].some(key => {
    const data = resolved.layers?.[key];
    return data?.preset || data?.reading_mode || data?.direction;
  })) return effective;
  return { ...effective, direction };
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

function disposeSessionRuntime(session) {
  if (!session || session.destroyed) return;
  session.destroyed = true;
  session.webtoonRestore?.release();
  session.webtoonCleanup?.();
  session.onlineImages?.clear();
  cancelNavigation(session);
  if (session.saveTimer) { clearTimeout(session.saveTimer); session.saveTimer = null; }
  if (session.jumpBackTimer) { clearTimeout(session.jumpBackTimer); session.jumpBackTimer = null; }
  if (session.resizeTimer) { clearTimeout(session.resizeTimer); session.resizeTimer = null; }
  if (session.zoomAnimTimer) { clearTimeout(session.zoomAnimTimer); session.zoomAnimTimer = null; }
  if (session.scrollRaf) { cancelAnimationFrame(session.scrollRaf); session.scrollRaf = 0; }
  session.edgeBrightness?.destroy();
  session.edgeBrightness = null;
  session.gestureCleanup?.();
  session.gestureCleanup = null;
  session.preloadedImages?.clear();
  session.scrubberPreview?.destroy();
  session.scrubberPreview = null;
  session.loupe?.destroy();
  session.loupe = null;
  session.autoRead?.destroy();
  session.autoRead = null;
  session.flowTracker?.stop();
  session.flowTracker = null;
  session.translator?.destroy();
  for (const fn of session.cleanups || []) {
    try { fn(); } catch { /* ignore */ }
  }
  session.cleanups = [];
}

function setChapterLoadingPill(root, text) {
  if (!root) return;
  root.querySelector('#reader-chapter-loading-pill')?.remove();
  if (!text) return;
  const pill = document.createElement('div');
  pill.id = 'reader-chapter-loading-pill';
  pill.className = 'reader-chapter-loading-pill';
  pill.setAttribute('role', 'status');
  pill.textContent = text;
  root.appendChild(pill);
}

// 下载清单和截断目录不是追更快照。每次打开时核对一次，避免翻页重复遍历长目录。
function progressCatalog(opts, chapters) {
  if (!opts.online || opts.migrationId || !chapters.length || chapters.some(ch => ch?.localBookId)) return [];
  const keys = Array.isArray(opts.knownChapterKeys) ? opts.knownChapterKeys : chapters.map(ch => ch?.key);
  const unique = new Set(keys);
  if (keys.length !== chapters.length || keys.length !== unique.size || !unique.has(opts.chapterKey)
      || chapters.some(ch => !ch?.key || !unique.has(ch.key))) return [];
  for (const list of [store.onlineWorks, store.onlineHistory]) {
    const saved = list?.find(w => w.source_id === opts.sourceId && w.manga_key === opts.mangaKey);
    if (saved?.total_chapters > keys.length || (saved?.latest_chapter_key && !unique.has(saved.latest_chapter_key))) return [];
  }
  return keys;
}

function canDisplayDownload(session) {
  if (!session.download && !session.offlineOnly) return true;
  if (session.destroyed || activeSession !== session) return false;
  if (downloadVisible(getVaultBookIds, session)) return true;
  revokeDownload(session);
  return false;
}

function readerImageUrl(session, page) {
  if (!session.offlineOnly) return pageUrl(api, session.sourceId, page);
  return api.readerPageUrl(session.chapters[session.chapterIndex].localBookId, page.index);
}

function revokeDownload(session) {
  if (session.destroyed || activeSession !== session) return;
  session.checkingDownload = true;
  closeReader({ silent: true });
  showToast('这份下载已不可用，已保留上次阅读位置。', 'info');
}

export async function openReader(opts = {}, actions = {}) {
  const root = document.getElementById('reader-root');
  if (!root) return;

  const prevSession = activeSession;
  const seamless = Boolean(
    opts.seamlessTransition
    && prevSession
    && !prevSession.destroyed
    && !root.hidden
    && root.querySelector('#reader-stage'),
  );

  if (!seamless && prevSession) {
    // closeReader 同步完成清理；在新会话注册前不让出执行权，防止并发打开互相覆盖。
    closeReader({ silent: true });
  }

  // Only preserve an open tool bar across an in-place chapter change.
  const keepHudVisible = seamless && Boolean(prevSession.hudVisible);
  if (!seamless) {
    root.hidden = false;
    root.innerHTML = `
      <div class="empty-state" style="margin:auto;">
        <div class="sumi-frog-loader">${typeof milkFrogMark === 'function' ? milkFrogMark('reading') : '<div class="spinner" style="width:28px;height:28px;"></div>'}</div>
        <p class="empty-desc" style="margin-top:10px;">正在打开漫画…</p>
      </div>
    `;
  } else if (!opts.onlinePages) {
    const sameChapter = opts.offlineOnly && opts.sourceId === prevSession.sourceId
      && opts.mangaKey === prevSession.mangaKey && opts.chapterKey === prevSession.chapterKey;
    setChapterLoadingPill(root, sameChapter ? '正在核对本话下载…' : `正在切换到 ${opts.chapterTitle || '下一话'}…`);
  }

  bridge.setKeepAwake(true);
  bridge.setStatusBarHidden(!keepHudVisible);
  bridge.setReaderActive?.(true);

  const offlineOnly = opts.offlineOnly === true;
  const chapters = Array.isArray(opts.chapters) ? opts.chapters : [];
  const session = {
    online: offlineOnly || Boolean(opts.online),
    offlineOnly,
    privateReading: Boolean(store.incognito || opts.privateReading),
    migrationId: opts.online && !offlineOnly ? opts.migrationId : null,
    migrationChapter: opts.migrationChapter,
    migrationBinding: opts.migrationBinding || null,
    migrationSavedPosition: opts.migrationSavedPosition || null,
    migrationPassiveEntry: Boolean(opts.migrationPassiveEntry),
    migrationViewer: opts.migrationViewer || '',
    bookId: opts.bookId || '',
    sourceId: opts.sourceId || '',
    mangaKey: opts.mangaKey || '',
    stableSourceId: opts.stableSourceId || opts.sourceId || '',
    stableMangaKey: opts.stableMangaKey || opts.mangaKey || '',
    sourceName: opts.sourceName || opts.sourceId,
    sourceManga: opts.sourceManga,
    undoSwitch: opts.undoSwitch,
    chapterKey: opts.chapterKey || '',
    workId: opts.workId || opts.mangaKey || opts.bookId || 'default',
    title: opts.title || '阅读器',
    author: opts.author || '',
    coverUrl: opts.coverUrl || '',
    chapterTitle: opts.chapterTitle || '',
    chapters: offlineOnly ? chapters.map(ch => ({ ...ch, title: downloadTitle(ch) })) : chapters,
    knownChapterKeys: offlineOnly ? [] : progressCatalog(opts, chapters),
    chapterIndex: Number.isInteger(opts.chapterIndex) ? opts.chapterIndex : -1,
    chapterNumber: opts.chapterNumber ?? null,
    chapterVolume: opts.chapterVolume ?? null,
    backupCandidates: opts.online && !offlineOnly && !opts.migrationId ? readerCandidates(opts.backupCandidates, opts.sourceId, opts.mangaKey) : [],
    recovery: opts.recovery,
    resumeAnchor: opts.resumeAnchor || (opts.expectedPageCount > 0 ? {
      page: Number(opts.startPage) || 0, count: opts.expectedPageCount, fraction: Number(opts.pageFraction) || 0,
    } : null),
    restoreVisualAnchor: opts.visualAnchor,
    navigation: null,
    viewerHint: opts.viewerHint || '',
    actions,

    pages: [],
    currentPage: Math.max(0, Math.round(Number(opts.startPage) || 0)),
    pageFraction: clamp(Number(opts.pageFraction) || 0, 0, 0.99),
    prefs: { ...DEFAULT_PREFS },
    enhance: loadEnhanceState(),
    tapZonePreset: loadTapZonePreset(),
    prefsLayers: {},
    prefsExplanations: null,
    activeScope: opts.bookId ? 'book' : (opts.sourceId ? 'source' : 'user_default'),

    hudVisible: keepHudVisible,
    aaOpen: false,
    aaAdvancedOpen: false,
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

    // 只保留画布内的图片实例，同一页重挂载后必须重新确认。
    onlineImages: new Map(),
    seenChapter: null, // 本次会话实际看过的最后一页，与导入记录和当前翻页位置分开
    seenKeepPosition: false,
    pageHidden: false,
    saveTimer: null,
    lastSavedKey: '',
    destroyed: false,

    // 事件清理函数集
    cleanups: [],
    gestureCleanup: null,
    preloadedImages: new Map(),
    translator: null,
    flowTracker: null,
    autoRead: null,
    loupe: null,
    edgeBrightness: null,
    scrubberPreview: null,
    etaTracker: createReadingEtaTracker(),
    proPrefs: loadProPrefs(),
    splitHalf: null,            // null | 'first' | 'second'
    pendingHalfPage: null,      // images can report their dimensions after first paint
    fullSpreadBypassPage: null, // 单页临时查看完整跨页
    lastBoundaryHitAt: 0,
    lastBoundaryDir: 0,
    comicInfo: null,
    comicInfoDoubleSet: new Set(),
    comicInfoToc: [],
    bookmarkPages: [],
  };

  if (!seamless) {
    activeSession = session;
  }
  if (session.online) {
    // 目录可能已按阅读顺序反转；以真实章节键重新定位，不沿用旧下标。
    if (session.chapterKey && !session.migrationId) {
      session.chapterIndex = session.chapters.findIndex(ch => (ch?.key || ch?.id) === session.chapterKey);
    }
    session.recovery ??= recoveryChain(session);
    if (!seamless) {
      const back = document.createElement('button');
      back.className = 'btn btn-secondary';
      back.textContent = '返回';
      back.onclick = () => { if (activeSession === session) closeReader(); };
      root.querySelector('.empty-state')?.appendChild(back);
    }
  }

  const owner = seamless ? prevSession : session;
  const cancelled = () => {
    if (owner.destroyed || activeSession !== owner) return true;
    if (!opts.canInstall || opts.canInstall()) return false;
    if (offlineOnly && !seamless) closeReader({ silent: true });
    return true;
  };
  function watchPendingDownload() {
    // 首开画面确认也可能停留在弹层中，此时还没有已安装画布的书库监听。
    const stop = sse.on('library_changed', event => {
      if (event?.action === 'online_progress' || session.pages.length) return;
      const chapter = session.download || (session.offlineOnly && session.chapters[session.chapterIndex]);
      if (chapter && (!event?.book_id || event.book_id === chapter.localBookId)) revokeDownload(session);
    });
    session.cleanups.push(stop);
  }
  if (offlineOnly && !seamless) watchPendingDownload();
  if (offlineOnly && seamless) {
    owner.navigation?.signal.addEventListener('abort', () => setChapterLoadingPill(root, ''), { once: true });
  }
  try {
    // Also runs when retrying a rejected preview: do not contact a source
    // that has been disabled while the reader was open.
    if (opts.verifyServer && !offlineOnly) {
      await opts.verifyServer();
      if (cancelled()) return;
    }
    // 并行拉取页面列表、四级预设与本地 ComicInfo.xml 元数据（非阻塞）
    // 只有关联作品才需要拉取本地章节表，普通归档直接使用 ComicInfo 卷内目录。
    const local = store.books.find(book => book.id === session.bookId);
    const loadChapters = !session.online && !session.chapters.length && session.bookId
      && (!local || local.chapter_link || session.sourceId);
    const [initialPages, prefsRes, comicInfoRes, bmRes, localChapters] = await Promise.all([
      offlineOnly ? null : session.online
        ? opts.onlinePages ?? loadOnlinePages(api, session.sourceId, session.mangaKey, session.chapterKey)
        : api.getReaderPages(session.bookId),
      api.getReaderPrefs({ bookId: session.bookId, sourceId: session.sourceId }, { silent: true }).catch(() => null),
      !session.online && session.bookId
        ? api.getComicInfo(session.bookId, { silent: true }).catch(() => null)
        : Promise.resolve(null),
      !session.online && session.bookId
        ? api.getBookmarks(session.bookId, { silent: true }).catch(() => null)
        : Promise.resolve(null),
      loadChapters ? linkedChapters(session.bookId).catch(() => []) : null,
    ]);

    let pagesRes = initialPages;
    if (session.offlineOnly) {
      if (cancelled()) return;
      const chapter = session.chapters[session.chapterIndex];
      if (!chapter || chapter.key !== session.chapterKey || (opts.localBookId != null && opts.localBookId !== chapter.localBookId)) throw new Error();
      session.chapterTitle = opts.chapterTitle || chapter.title;
      session.chapterNumber = chapter.chapter_number ?? session.chapterNumber;
      session.chapterVolume = chapter.volume_number ?? session.chapterVolume;
      session.download = chapter;
    } else if (session.online && !session.migrationId) {
      session.download = localPageBinding(session, pagesRes);
      if (session.download && !seamless && !cancelled()) watchPendingDownload();
    }
    if (session.download) {
      if (cancelled()) return;
      const request = owner.navigation ??= new AbortController();
      pagesRes = await readDownload(api, getVaultBookIds, session, session.download, request.signal);
      if (request.signal.aborted || cancelled()) return;
    }
    if (session.online && !session.migrationId) {
      if (opts.verifyServer) {
        await opts.verifyServer();
        if (cancelled()) return;
      }
      validateResumePages(pagesRes, session.currentPage, opts.expectedPageCount);
      const countChanged = opts.expectedPageCount > 0 && pagesRes.length > opts.expectedPageCount;
      if (countChanged || opts.visualAnchor) {
        if (cancelled()) return;
        const request = owner.navigation ??= new AbortController();
        const { signal } = request;
        const stale = () => signal.aborted || cancelled();
        const urls = pagesRes.map(p => readerImageUrl(session, p));
        const match = countChanged ? null : await locateAnchor(opts.visualAnchor, urls, session.currentPage, signal);
        if (stale()) return;
        if (match?.confident) {
          session.currentPage = match.page;
        } else {
          if (seamless) setChapterLoadingPill(root, '');
          const chosen = await previewPage({
            openModal, urls, page: session.currentPage, source: session.sourceName,
            countChanged, restoring: true, serverResume: opts.serverResume, signal,
          });
          if (stale()) return;
          if (chosen == null) {
            if (!seamless) await closeReader({ silent: true });
            return;
          }
          if (opts.verifyServer) {
            await opts.verifyServer(signal);
            if (stale()) return;
          }
          session.pageFraction = confirmedResumeFraction({
            page: session.currentPage, fraction: session.pageFraction, count: opts.expectedPageCount,
          }, chosen, pagesRes);
          session.currentPage = chosen;
        }
        if (!seamless && !session.download) session.navigation = null;
      }
      if (session.download) {
        const signal = owner.navigation?.signal;
        if (!signal || signal.aborted) return;
        // 切章或重载不能让断图抢走现有画布。预览可能停留很久，安装前再次核对。
        if (cancelled()) return;
        if (!downloadVisible(getVaultBookIds, session)) throw new Error();
        if (seamless && session.offlineOnly) {
          await decodePage(readerImageUrl(session, pagesRes[session.currentPage]), signal);
          if (signal.aborted || cancelled()) return;
        }
        if (seamless || opts.visualAnchor || countChanged) {
          await readDownload(api, getVaultBookIds, session, session.download, signal);
        }
        if (signal.aborted || cancelled()) return;
        if (!seamless) session.navigation = null;
      }
      // A confirmation sheet may have stayed open while another window
      // changed the translation or position. No canvas or progress yet.
      if (opts.verifyUpdate && !seamless) {
        if (cancelled()) return;
        const request = session.navigation = new AbortController();
        try {
          await opts.verifyUpdate(request.signal);
        } catch {
          if (request.signal.aborted || cancelled()) return;
          await closeReader({ silent: true });
          showToast('未能确认当前译组和进度，请从追更重新打开。', 'info');
          return;
        }
        if (request.signal.aborted || cancelled()) return;
        session.navigation = null;
      }
    }
    if (localChapters?.length) {
      const idx = localChapters.findIndex(ch => ch.book_id === session.bookId);
      if (idx >= 0) {
        session.chapterIndex = idx;
        session.chapters = localChapters;
        session.chapterNumber = localChapters[idx].chapter_number;
        if (!session.chapterTitle && localChapters[idx].title !== session.title) {
          session.chapterTitle = localChapters[idx].title || '';
        }
      }
    }
    if (!session.online && !opts.title && pagesRes?.title) session.title = pagesRes.title;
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
    if (seamless) {
      // 如果旧会话已关闭或被别的打开操作替代，放弃本次无缝切章
      if (activeSession !== prevSession || prevSession.destroyed || (opts.canInstall && !opts.canInstall())) {
        setChapterLoadingPill(root, '');
        return;
      }
      setChapterLoadingPill(root, '');
      // 只在安装已确认的新画布前提交旧画布，避免撤销或快速换源吞掉防抖中的进度。
      if (prevSession.online && !prevSession.migrationId && prevSession.saveTimer) persistProgressNow(prevSession);
      if (session.online && session.currentPage === 0 && prevSession.nextChapter) {
        session.firstImage = prevSession.nextChapter.takeImage(session.sourceId, session.mangaKey,
          session.chapterKey, readerImageUrl(session, pagesRes[0]));
      }
      disposeSessionRuntime(prevSession);
      activeSession = session;
    }

    if (session.online) {
      if (session.backupCandidates.length || canSeekEdition(session, store.incognito)) session.switchPages = pagesRes;
      if (opts.expectedPageCount || opts.visualAnchor) session.resumeAnchor = null;
      session.pages = pagesRes.map((entry, idx) => {
        const p = entry || {};
        const directUrl = readerImageUrl(session, p);
        return {
          index: Number.isInteger(p.index) ? p.index : idx,
          url: directUrl,
          rawUrl: p.url || '',
          thumb_url: directUrl,
          width: (idx === 0 && session.firstImage?.naturalWidth) || Number(p.width) || 0,
          height: (idx === 0 && session.firstImage?.naturalHeight) || Number(p.height) || 0,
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
        session.pageFraction = clamp(Number(pagesRes?.page_fraction) || 0, 0, 1);
        if (Object.hasOwn(pagesRes || {}, 'last_read_at')) {
          session.openedPosition = {
            page: session.currentPage, fraction: session.pageFraction, lastRead: pagesRes.last_read_at,
          };
        }
      }
    }

    if (prefsRes && typeof prefsRes === 'object') {
      session.prefsLayers = prefsRes.layers || {};
      session.prefsExplanations = prefsRes.explanations || null;
      const effective = migratedPrefs(session, prefsRes);
      session.prefs = normalizePrefs(effective, session.viewerHint);
    } else {
      session.prefs = normalizePrefs({}, session.viewerHint);
    }
    if (opts.resumeSecondHalf) session.pendingHalfPage = session.currentPage;
    if (opts.startPage == null && !pagesRes?.explicitly_unread && session.prefs.direction !== 'webtoon'
        && session.proPrefs.splitWideSpreads && splitMarker(session, 'read')) {
      session.pendingHalfPage = session.currentPage;
    }
  } catch (err) {
    if (session.offlineOnly) {
      if (cancelled() || (seamless && !canDisplayDownload(prevSession))) return;
      err = new Error('无法读取这条下载，已保留原进度。请重试或返回书架核对。');
    }
    setChapterLoadingPill(root, '');
    if (seamless) {
      showToast(`切换章节失败：${err?.message || '请稍后重试'}`, 'error', 3200);
      return;
    }
    if (session.destroyed) return;
    if (session.online && !opts.verifyServer && !session.pages.length && session.backupCandidates.length) {
      await tryOnlineNavigation(session);
      if (session.destroyed || activeSession !== session) return;
    }
    root.innerHTML = `
      <div class="empty-state" style="margin:auto;max-width:460px;">
        <div class="empty-icon">${iconHtml('alert', 'icon-lg')}</div>
        <h2 class="empty-title">无法加载章节页面</h2>
        <p class="empty-desc">${esc(err?.message || '请检查网络连接或返回重试。')}</p>
        <div class="empty-actions">
          ${session.online ? '<button type="button" class="btn btn-secondary" id="reader-err-retry">重试本话</button>' : ''}
          <button type="button" class="btn btn-primary" id="reader-err-close">返回</button>
        </div>
      </div>
    `;
    root.querySelector('#reader-err-retry')?.addEventListener('click', () => {
      if (activeSession === session) openReader(opts, actions);
    });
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
  const savedPosition = session.migrationSavedPosition;
  const savedChapter = session.migrationChapter;
  if (session.online && savedPosition && savedChapter
      && savedPosition.source_id === session.sourceId && savedPosition.manga_key === session.mangaKey
      && savedPosition.source_id === session.migrationBinding?.source_id
      && savedPosition.manga_key === session.migrationBinding?.manga_key
      && savedPosition.chapter_key === session.chapterKey && savedPosition.chapter_key === savedChapter.key
      && savedPosition.page === session.currentPage && savedPosition.page === savedChapter.page
      && savedPosition.total === session.pages.length && savedPosition.total === savedChapter.total
      && (savedPosition.number ?? null) === (session.chapterNumber ?? null)
      && (savedPosition.number ?? null) === (savedChapter.number ?? null)
      && (savedPosition.volume ?? null) === (session.chapterVolume ?? null)
      && (savedPosition.volume ?? null) === (savedChapter.volume ?? null)
      && savedPosition.read === Boolean(savedChapter.read)
      && savedPosition.keep_position === (session.migrationPassiveEntry && session.currentPage === 0)) {
    // 首屏解码和可见性自动保存只确认这份精确恢复位置；用户翻页或读完仍会写入新状态。
    session.seenChapter = {
      ...migrationChapter(session, false), read: savedPosition.read,
      bookmarked: Boolean(savedChapter.bookmarked),
    };
    session.seenKeepPosition = savedPosition.keep_position;
  }

  if (session.download) {
    session.cleanups.push(watchDownload(session, root, {
      api, getVaultBookIds, sse, document, revoke: () => revokeDownload(session),
    }));
  }
  // 来源导航仍可用；只有明确选择离线阅读时才禁止外部功能。
  if (!session.offlineOnly) {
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
  }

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
        haptic('light');
        showToast('已滚到本话底部，自动阅读已暂停', 'info', 1800);
      } else if (state.reason === 'reached_end') {
        showToast('已读到末页，自动阅读已暂停', 'info', 1800);
      } else if (state.reason === 'sleep_timer') {
        haptic('light');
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
    onHaptic: (kind) => haptic(kind),
    onStateChange: ({ armed }) => {
      const btn = root.querySelector('#reader-loupe-btn');
      if (btn) {
        btn.classList.toggle('is-active', armed);
        btn.setAttribute('aria-pressed', armed ? 'true' : 'false');
      }
    },
  });

  if (session.online && !session.migrationId && session.chapters.length > 1) bindChapterPrefetch(session);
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
    onHaptic: (kind) => haptic(kind),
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
  if (session.translator && session.translator.getMode() !== 'original') {
    session.translator.ensurePagesTranslated(getVisiblePages(session));
  }
  return session;
}

export async function closeReader({ silent = false } = {}) {
  const session = activeSession;
  if (!session) return;
  const canPersistOnline = session.online && !session.migrationId && session.sourceId && session.mangaKey && session.chapterKey;
  if (session.migrationId || (!silent && session.pages.length > 0 && (canPersistOnline || (!session.online && session.bookId)))) {
    persistProgressNow(session);
  }
  activeSession = null;
  session.webtoonRestore?.release();
  session.webtoonCleanup?.();
  session.destroyed = true;
  session.onlineImages.clear();
  cancelNavigation(session);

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

  session.edgeBrightness?.destroy();
  session.edgeBrightness = null;
  session.gestureCleanup?.();
  session.gestureCleanup = null;
  session.preloadedImages?.clear();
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
  bridge.setReaderActive?.(false);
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
  const theme = store.appSettings?.theme || 'warm_paper';
  // v8.0 P0-1：统一暗色判定——'oled'/'oled_black'/夜读覆盖 全部命中（根治 OLED 白边开手电）
  const oledClamp = isDarkReading(theme) || (session.enhance?.nightDim && session.enhance.nightDim !== 'off');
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

function chapterButton(session, delta) {
  const target = session.chapters[session.chapterIndex + delta];
  const action = delta < 0 ? 'prev-chapter' : 'next-chapter';
  const label = session.offlineOnly ? (delta < 0 ? '上一条下载' : '下一条下载') : (delta < 0 ? '上一话' : '下一话');
  const title = session.offlineOnly && target ? `${label}：${target.title}` : label;
  return `<button type="button" class="btn btn-secondary btn-sm" data-rd="${action}"
    aria-label="${esc(title)}" title="${esc(title)}" ${!target || session.chapterIndex < 0 ? 'disabled' : ''}>${label}</button>`;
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
          <div class="reader-chapter-sub" id="reader-sub-text" role="status">${esc([session.offlineOnly ? '离线' : '', session.chapterTitle || (session.online ? '在线阅读' : '本地离线'), session.backupCandidates.length ? session.sourceName : ''].filter(Boolean).join(' · '))}</div>
        </div>
      </div>
      <div class="reader-top-right">
        ${!session.offlineOnly ? `
          <div id="reader-tr-pill-host"></div>
          <button type="button" class="icon-btn" data-rd="tr-drawer" title="翻译与术语表抽屉" aria-label="翻译与术语表">
            ${iconHtml('sparkles')}
          </button>` : ''}
        <button type="button" class="icon-btn" data-rd="aa" title="阅读设置 (Aa)" aria-label="阅读设置" aria-expanded="false">
          ${iconHtml('aa')}
        </button>
      </div>
    </header>

    <div id="reader-aa-host"></div>

    <footer class="reader-bottombar" id="reader-bottombar">
      <div class="reader-scrubber-row">
        <div class="reader-scrubber-wrap">
          <input id="reader-scrubber" class="reader-scrubber" type="range"
                 min="0" max="${Math.max(0, session.pages.length - 1)}"
                 value="${session.currentPage}" aria-label="阅读进度条" />
          <span class="frog-scrubber-rider" id="frog-scrubber-rider" aria-hidden="true">${typeof milkFrogHeadMark === 'function' ? milkFrogHeadMark('reading') : ''}</span>
        </div>
        <div class="reader-page-meta">
          <span class="reader-page-label" id="reader-page-label"></span>
          <span class="reader-eta-label" id="reader-eta-label"></span>
        </div>
      </div>
      <div class="reader-bottom-actions${session.migrationId ? ' migration-reader-actions' : session.offlineOnly ? ' offline-reader-actions' : ''}">
        <div class="reader-quick-group">
          <button type="button" class="btn btn-ghost btn-sm" data-rd="toc" aria-label="目录与页面" aria-haspopup="dialog">
            ${iconHtml('list', 'icon-sm')}<span>目录</span>
          </button>
          ${hasSourceSwitch(session) ? `
            <button type="button" class="btn btn-ghost btn-sm" data-rd="switch-source" aria-label="换源" title="选择同作品的其他来源">
              ${iconHtml('server', 'icon-sm')}<span>换源</span>
            </button>
          ` : `
          <button type="button" class="btn btn-ghost btn-sm" data-rd="quick-layout" aria-label="切换单双页"></button>
          `}
          ${!session.online ? `
            <button type="button" class="btn btn-ghost btn-sm" data-rd="bookmarks" title="书签与摘录 (B)" aria-label="书签与摘录" aria-haspopup="dialog">
              ${iconHtml('bookmark', 'icon-sm')}<span>书签</span>
            </button>
          ` : ''}
          <button type="button" class="btn btn-ghost btn-sm" data-rd="tools" aria-expanded="false" aria-controls="reader-tools" aria-label="更多阅读工具">
            ${iconHtml('more','icon-sm')}<span>更多</span>
          </button>
        </div>
        <div class="reader-quick-group">
          ${session.chapters.length > 1 ? `
            ${chapterButton(session, -1)}
            ${chapterButton(session, 1)}
          ` : `
            <button type="button" class="icon-btn" data-rd="prev-page" aria-label="上一页">${iconHtml('chevron-left', 'icon-sm')}</button>
            <button type="button" class="icon-btn" data-rd="next-page" aria-label="下一页">${iconHtml('chevron-right', 'icon-sm')}</button>
          `}
        </div>
      </div>
      <div class="reader-tools" id="reader-tools" role="group" aria-label="阅读工具" hidden>
          ${canPack(session, store.incognito) ? `
          <button type="button" class="btn btn-ghost btn-sm" data-rd="pack" aria-haspopup="dialog">
            ${iconHtml('download', 'icon-sm')}<span>离线备读</span>
          </button>` : ''}
          ${hasSourceSwitch(session) ? `
          <button type="button" class="btn btn-ghost btn-sm" data-rd="quick-layout" aria-label="切换单双页"></button>
          ` : ''}
          <button type="button" class="btn btn-ghost btn-sm" data-rd="thumbs" title="页面缩略图 (G)">
            ${iconHtml('grid','icon-sm')}<span>缩略图</span>
          </button>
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
  root.querySelector('[data-rd="toc"]').addEventListener('click', () => openNavigation(session, root, 'chapters'));
  root.querySelector('[data-rd="tools"]').addEventListener('click', () => {
    session.aaOpen = false;
    renderAaPopover(session, root);
    setToolsVisible(root, root.querySelector('#reader-tools').hidden);
  });
  const dismissTools = (event) => {
    if (!event.target.closest('#reader-tools,[data-rd="tools"]')) setToolsVisible(root, false);
  };
  root.addEventListener('pointerdown', dismissTools, true);
  session.cleanups.push(() => root.removeEventListener('pointerdown', dismissTools, true));
  root.querySelector('#reader-tools').addEventListener('click', event => {
    if (event.target.closest('button')) setToolsVisible(root, false);
  });
  root.querySelector('[data-rd="quick-layout"]').addEventListener('click', async event => {
    const button = event.currentTarget;
    const spread = isDoubleSpreadActive(session.prefs) ? 'single' : 'double';
    haptic('light');
    button.disabled = true;
    try {
      await savePrefPatch(session, root, { spread }, { rerenderStage: true, scope: session.bookId ? 'book' : (session.sourceId ? 'source' : session.activeScope) });
    } finally { button.disabled = false; }
  });
  root.querySelector('[data-rd="thumbs"]')?.addEventListener('click', () => openNavigation(session, root, 'pages'));
  root.querySelector('[data-rd="pack"]')?.addEventListener('click', () => {
    const current = () => activeSession === session && !session.destroyed && canPack(session, store.incognito);
    if (!current() || !canDisplayDownload(session)) return;
    setToolsVisible(root, false);
    session.autoRead?.pause('navigation');
    session.nextChapter?.clear();
    cancelNavigation(session);
    openPackSheet(session, current, chapters => {
      if (!current()) return;
      cancelNavigation(session);
      const request = session.navigation = new AbortController();
      const canInstall = () => current() && !request.signal.aborted;
      openReader({
        online:true, offlineOnly:true, seamlessTransition:true, canInstall,
        sourceId:session.sourceId, sourceName:session.sourceName, mangaKey:session.mangaKey,
        stableSourceId:session.stableSourceId, stableMangaKey:session.stableMangaKey,
        title:session.title, workId:session.workId, author:session.author, coverUrl:session.coverUrl,
        viewerHint:session.viewerHint, chapters, chapterIndex:0, knownChapterKeys:[],
        chapterKey:session.chapterKey, chapterTitle:session.chapterTitle,
        localBookId:chapters[0].localBookId,
        startPage:session.currentPage, expectedPageCount:session.pages.length,
        pageFraction:session.pageFraction, visualAnchor:visualAnchor(session),
        resumeSecondHalf:session.splitHalf==='second',
      },session.actions).finally(() => {
        if (session.navigation === request) session.navigation = null;
        if (activeSession === session) setChapterLoadingPill(root, '');
      });
    });
  });
  root.querySelector('[data-rd="switch-source"]')?.addEventListener('click', () => {
    if (session.destroyed || session !== activeSession) return;
    if (!session.migrationId) return openSwitchSourceModal(session);
    session.autoRead?.pause('chapter_switch');
    cancelNavigation(session);
    persistProgressNow(session);
    // 换源定位到用户正在尝试的页（可能断图），只继承历史或实际看过的已读状态。
    const target = migrationChapter(session);
    target.read = Boolean(session.migrationChapter?.read || isOnLastPage(session));
    switchMigrationSource(session, target, () => {
      if (activeSession === session) closeReader();
    });
  });
  root.querySelector('[data-rd="bookmarks"]')?.addEventListener('click', () => openNavigation(session, root, 'bookmarks'));
  root.querySelector('[data-rd="save-page"]')?.addEventListener('click', () => saveCurrentPageImage(session, root));
  root.querySelector('[data-rd="spread-offset"]')?.addEventListener('click', async () => {
    if (!isDoubleSpreadActive(session.prefs)) return;
    const nextOffset = session.prefs.spread_offset ? 0 : 1;
    haptic('light');
    await savePrefPatch(session, root, { spread_offset: nextOffset }, { rerenderStage: true });
    showToast(nextOffset ? '跨页对齐：首页单页偏移' : '跨页对齐：标准双页配对', 'info', 1600);
  });
  root.querySelector('[data-rd="autoread"]')?.addEventListener('click', () => {
    haptic('light');
    session.autoRead?.toggle();
  });
  root.querySelector('[data-rd="loupe"]')?.addEventListener('click', () => {
    haptic('light');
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
    haptic('light');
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
  let lastScrubVal = session.currentPage;
  let lastScrubTs = 0;
  let scrubSnapTimer = 0;
  const syncFrogRiderPos = (val) => {
    syncRangeFill(scrubber, { isRtl: session.prefs.direction === 'rtl' });
    const rider = root.querySelector('#frog-scrubber-rider');
    if (!rider) return;
    const max = Math.max(1, session.pages.length - 1);
    const ratio = clamp((Number(val) || 0) / max, 0, 1);
    const pct = (session.prefs.direction === 'rtl' ? (1 - ratio) : ratio) * 100;
    rider.style.setProperty('--frog-scrub-pct', `${pct.toFixed(2)}%`);
  };
  syncRangeFill(scrubber, { isRtl: session.prefs.direction === 'rtl' });
  syncTopbarHeight(root);
  scrubber?.addEventListener('pointerdown', () => {
    scrubOrigin = session.currentPage;
    lastScrubVal = session.currentPage;
    lastScrubTs = Date.now();
  });
  scrubber?.addEventListener('touchstart', () => {
    scrubOrigin = session.currentPage;
    lastScrubVal = session.currentPage;
    lastScrubTs = Date.now();
  }, { passive: true });
  scrubber?.addEventListener('blur', () => {
    scrubOrigin = null;
  });
  scrubber?.addEventListener('input', () => {
    if (scrubOrigin === null) scrubOrigin = session.currentPage;
    const target = clamp(Number(scrubber.value) || 0, 0, session.pages.length - 1);
    const label = root.querySelector('#reader-page-label');
    if (label) label.textContent = `${target + 1} / ${session.pages.length}`;
    syncFrogRiderPos(target);
    const rider = root.querySelector('#frog-scrubber-rider');
    if (rider && typeof isMilkFrogSkin === 'function' && isMilkFrogSkin()) {
      const now = Date.now();
      const delta = target - lastScrubVal;
      const fast = Math.abs(delta) >= 2 || (Math.abs(delta) >= 1 && (now - lastScrubTs) < 85);
      lastScrubVal = target;
      lastScrubTs = now;
      window.clearTimeout(scrubSnapTimer);
      rider.classList.remove('is-scrub-snap', 'is-battle-snap', 'is-tilt-l', 'is-tilt-r');
      if (fast) {
        if (typeof updateFrogScrubberHead === 'function') updateFrogScrubberHead(rider, 'laughing');
        rider.classList.add('is-scrub-laugh', 'is-convulse');
      } else {
        rider.classList.remove('is-scrub-laugh', 'is-convulse');
        if (typeof updateFrogScrubberHead === 'function') updateFrogScrubberHead(rider, 'reading');
        if (delta !== 0) {
          const goRight = session.prefs.direction === 'rtl' ? delta < 0 : delta > 0;
          rider.classList.add(goRight ? 'is-tilt-r' : 'is-tilt-l');
        }
      }
    }
  });
  scrubber?.addEventListener('change', () => {
    const target = clamp(Number(scrubber.value) || 0, 0, session.pages.length - 1);
    const fromPage = scrubOrigin !== null ? scrubOrigin : session.currentPage;
    scrubOrigin = null;
    syncFrogRiderPos(target);
    const rider = root.querySelector('#frog-scrubber-rider');
    if (rider && typeof isMilkFrogSkin === 'function' && isMilkFrogSkin()) {
      rider.classList.remove('is-scrub-laugh', 'is-convulse', 'is-tilt-l', 'is-tilt-r');
      if (typeof updateFrogScrubberHead === 'function') updateFrogScrubberHead(rider, 'serious');
      rider.classList.add('is-scrub-snap', 'is-battle-snap');
      window.clearTimeout(scrubSnapTimer);
      scrubSnapTimer = window.setTimeout(() => {
        if (!rider.isConnected) return;
        rider.classList.remove('is-scrub-snap', 'is-battle-snap');
        if (typeof updateFrogScrubberHead === 'function') updateFrogScrubberHead(rider, 'reading');
      }, 480);
    }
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
    const isRtl = session.prefs.direction === 'rtl';
    scrubber.style.direction = isRtl ? 'rtl' : 'ltr';
    syncRangeFill(scrubber, { isRtl });
    const rider = root.querySelector('#frog-scrubber-rider');
    if (rider) {
      const max = Math.max(1, session.pages.length - 1);
      const ratio = clamp((Number(session.currentPage) || 0) / max, 0, 1);
      const pct = (isRtl ? (1 - ratio) : ratio) * 100;
      rider.style.setProperty('--frog-scrub-pct', `${pct.toFixed(2)}%`);
    }
  }

  // 更新顶栏三态翻译胶囊（未启用翻译且在原图态时，窄屏隐藏第二行以免挤厚顶栏）
  const trHost = root.querySelector('#reader-tr-pill-host');
  if (trHost && session.translator) {
    const trMode = typeof session.translator.getMode === 'function' ? session.translator.getMode() : 'original';
    const trActive = Boolean(store.translateConfig?.enabled || store.health?.translator_ready || trMode !== 'original');
    trHost.classList.toggle('is-tr-idle', !trActive);
    trHost.innerHTML = session.translator.renderModePillHtml();
    trHost.querySelectorAll('[data-tr-mode]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        session.translator.setMode(btn.dataset.trMode);
      });
    });
  }
  syncTopbarHeight(root);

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

  const layoutBtn = root.querySelector('[data-rd="quick-layout"]');
  if (layoutBtn) {
    layoutBtn.hidden = session.prefs.direction === 'webtoon';
    const double = isDoubleSpreadActive(session.prefs);
    const label = double ? '单页' : '双页';
    if (layoutBtn.dataset.target !== label) {
      layoutBtn.dataset.target = label;
      layoutBtn.setAttribute('aria-label', '切换至' + label);
      layoutBtn.innerHTML = `${iconHtml(double ? 'page-single' : 'page-spread', 'icon-sm')}<span>${label}</span>`;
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
    haptic('light');
    session.autoRead?.stepSpeed(-1);
  });
  bar?.querySelector('[data-ar="faster"]')?.addEventListener('click', () => {
    haptic('light');
    session.autoRead?.stepSpeed(1);
  });
  bar?.querySelector('[data-ar="sleep"]')?.addEventListener('click', () => {
    haptic('light');
    const mins = session.autoRead?.cycleSleepTimer() || 0;
    showToast(mins > 0 ? `自动阅读将在 ${mins} 分钟后静默停止` : '已关闭睡前定时', 'info', 1600);
  });
  bar?.querySelector('[data-ar="pause"]')?.addEventListener('click', () => {
    haptic('light');
    session.autoRead?.pause('manual');
  });
}

function sanitizeFilenamePart(raw) {
  const cleaned = String(raw || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || 'Sumi').slice(0, 60);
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
  if (!session || session.destroyed || session.isSavingPage || !session.pages.length || !canDisplayDownload(session)) return;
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
      if (bridge.isAndroidNative?.() && typeof bridge.savePageImage === 'function') {
        const res = await bridge.savePageImage(imgUrl, filename);
        if (res?.native) {
          haptic(res.saved ? 'success' : 'light');
          showToast(
            res.saved ? `已保存到相册（${res.location || 'Pictures/Sumi'}）` : '已打开图片分享面板',
            'success',
            2200,
          );
          return;
        }
      }
      triggerAnchorDownload(imgUrl, filename);
      haptic('light');
      showToast(`已保存 ${filename}`, 'success', 2000);
      return;
    }

    const res = await fetch(imgUrl, { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    if (bridge.isAndroidNative?.() && typeof bridge.savePageImage === 'function') {
      const saved = await bridge.savePageImage(blob, filename);
      if (saved?.native) {
        haptic(saved.saved ? 'success' : 'light');
        showToast(
          saved.saved ? `已保存到相册（${saved.location || 'Pictures/Sumi'}）` : '已打开图片分享面板',
          'success',
          2200,
        );
        return;
      }
    }
    const objectUrl = URL.createObjectURL(blob);
    try {
      triggerAnchorDownload(objectUrl, filename);
    } finally {
      setTimeout(() => {
        try { URL.revokeObjectURL(objectUrl); } catch { /* ignore */ }
      }, 1500);
    }
    haptic('light');
    showToast(`已保存 ${filename}`, 'success', 2000);
  } catch (err) {
    if (bridge.isAndroidNative?.()) {
      haptic('error');
      showToast(err?.message || '保存当前页原图失败，请稍后重试', 'error', 2200);
    } else {
      try {
        triggerAnchorDownload(imgUrl, filename, { openNewTab: true });
        haptic('light');
        showToast(`已尝试下载 ${filename}`, 'info', 2000);
      } catch {
        showToast('保存当前页原图失败，请稍后重试', 'error', 2200);
      }
    }
  } finally {
    session.isSavingPage = false;
    if (btn) btn.removeAttribute('aria-busy');
  }
}

function bindChapterPrefetch(session) {
  const network = window.navigator;
  const connection = network?.connection;
  const cache = session.nextChapter = createChapterPrefetch({
    api,
    createImage: () => new Image(),
    target: () => {
      if (activeSession !== session || store.incognito || document.visibilityState === 'hidden') return null;
      // 双页取已经看得见的后一页；条漫虚拟窗口里的相邻图不算阅读位置。
      const page = session.currentPage;
      const paired = session.prefs.direction !== 'webtoon' && hasReadablePage(session, page + 1);
      if (session.offlineOnly && (!downloadVisible(getVaultBookIds, session)
          || !downloadVisible(getVaultBookIds, session, getNextChapter(session)))) return null;
      return nextTarget(session, network, paired ? page + 1 : page);
    },
    localPages: (source, manga, chapter, signal) => {
      if (session.offlineOnly) {
        const next = getNextChapter(session);
        if (next?.key !== chapter) return null;
        return readDownload(api, getVaultBookIds, session, next, signal).then(pages => ({ pages }));
      }
      if (new URLSearchParams(window.location?.search).get('classic') === '1') return null;
      return findLocalPages(api, getVaultBookIds, source, manga, chapter, signal);
    },
  });
  const refresh = () => refreshChapterPrefetch(session);
  connection?.addEventListener?.('change', refresh);
  window.addEventListener('offline', cache.clear);
  window.addEventListener('online', refresh);
  session.cleanups.push(sse.on('incognito_changed', event => {
    if (event?.incognito) cache.clear();
  }));
  session.cleanups.push(() => {
    connection?.removeEventListener?.('change', refresh);
    window.removeEventListener('offline', cache.clear);
    window.removeEventListener('online', refresh);
    cache.clear();
  });
}

function refreshChapterPrefetch(session) {
  session.nextChapter?.update(!session.navigation && hasReadablePage(session, session.currentPage));
}

// A temporary URL is no-store. Transfer its in-flight Image exactly once
// rather than starting a second fetch when the user turns the page.
function adjacentImage(session, index) {
  const page = session.pages[index];
  return page?.rawUrl?.startsWith('yejian-page:') &&
    (session.inflightImages?.get(page.url)?.img || session.preloadedImages?.get(page.url));
}

// The page table's URL identifies exactly one temporary image. Keep a
// pending node across layout changes, not the bytes of a completed page.
function trackImageRequest(session, url, img, manual) {
  const pending = session.inflightImages ??= new Map();
  const job = {img, manual};
  pending.set(url, job);
  const release = () => {
    if (pending.get(url) === job) pending.delete(url);
    img.removeEventListener('load', release);
    img.removeEventListener('error', release);
  };
  img.addEventListener('load', release);
  img.addEventListener('error', release);
}

// Never replay a timed-out request simply because the viewport changed.
// An explicit reload obtains a new page table in a fresh reader session.
function heldImageIssue(session, index) {
  const failure = session.imageTimeouts?.get(index);
  return failure && failure.url === session.pages[index]?.url ? failure.issue : null;
}

function mountPageImage(session, placeholder) {
  const index = Number(placeholder.dataset.imgPage);
  const first = index === 0 && session.firstImage;
  const img = first || adjacentImage(session, index);
  if (!img) return placeholder;
  if (first) session.firstImage = null;
  else session.preloadedImages.delete(session.pages[index].url);
  for (const { name, value } of placeholder.attributes) {
    if (name !== 'src') img.setAttribute(name, value);
  }
  placeholder.replaceWith(img);
  return img;
}

function getNextChapter(session) {
  if (!Array.isArray(session.chapters) || session.chapters.length <= 1) return null;
  if (session.chapterIndex < 0 || session.chapterIndex >= session.chapters.length - 1) return null;
  return session.chapters[session.chapterIndex + 1] || null;
}

function hasReadablePage(session, index) {
  const image = session.onlineImages?.get(index);
  return Boolean(image?.ready && image.img.isConnected && image.img.src === image.src
    && image.img.naturalWidth > 0 && image.img.naturalHeight > 0);
}

function isOnLastPage(session) {
  const last = session.pages.length - 1;
  if (last < 0 || !getVisiblePages(session).includes(last)) return false;
  return !session.online || (hasReadablePage(session, session.currentPage) && hasReadablePage(session, last));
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

  const nextAction = session.offlineOnly ? '下一条下载' : '进入下一话';
  const nextLabel = nextCh
    ? (nextCh.title || `第 ${nextCh.chapter_number ?? (session.chapterIndex + 2)} 话`)
    : session.offlineOnly ? '已到最后一条下载' : (session.chapterTitle || session.title || '本册已全部读完');

  slot.innerHTML = `
    <div class="reader-chapter-end-card" id="reader-chapter-end-card" role="region" aria-label="章节末尾过渡卡">
      <div class="reader-chapter-end-meta">
        <span class="reader-chapter-end-eyebrow">本章已读完</span>
        <span class="reader-chapter-end-title">${esc(nextLabel)}</span>
      </div>
      <div class="reader-chapter-end-actions">
        ${nextCh ? `
          <button type="button" class="reader-chapter-end-btn is-primary" id="reader-next-chapter-btn" aria-label="${nextAction}：${esc(nextLabel)}">
            <span>${nextAction}</span>
            ${iconHtml('chevron-right', 'icon-sm')}
          </button>
        ` : ''}
        <button type="button" class="reader-chapter-end-btn ${nextCh ? 'is-ghost' : 'is-primary'}" id="reader-end-library-btn">
          <span>${session.migrationId ? '返回迁入书架' : '返回书库'}</span>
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
    haptic('light');
    switchChapter(session, 1);
  });

  const libBtn = slot.querySelector('#reader-end-library-btn');
  libBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    haptic('light');
    closeReader();
    if (session.migrationId) openMigrationLibrary(session.actions);
  });
}

function showJumpBack(session, root, fromPage, targetPage = session.currentPage, fromNavigation = false) {
  if (fromPage === null || fromPage === undefined) return;
  if (Math.abs(targetPage - fromPage) < (fromNavigation ? 1 : 3)) return;
  const fromFraction = session.pageFraction;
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
      haptic('light');
      jumpToPage(session, root, target, { fraction: fromFraction });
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
  if (session.hudVisible) syncTopbarHeight(root);
  if (!session.hudVisible) setToolsVisible(root, false);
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

  // 奶蛙皮肤专属：撞到首末页边界时，进度条奶蛙头同步轻震并闪一下战斗脸
  const rider = root.querySelector('#frog-scrubber-rider');
  if (rider && typeof isMilkFrogSkin === 'function' && isMilkFrogSkin()) {
    rider.classList.remove('is-edge-bonk', 'is-battle-snap');
    void rider.offsetWidth;
    if (typeof updateFrogScrubberHead === 'function') updateFrogScrubberHead(rider, 'serious');
    rider.classList.add('is-edge-bonk', 'is-battle-snap');
    setTimeout(() => {
      if (!rider.isConnected) return;
      rider.classList.remove('is-edge-bonk', 'is-battle-snap');
      if (typeof updateFrogScrubberHead === 'function') updateFrogScrubberHead(rider, 'reading');
    }, 340);
  }
}

function renderStage(session, root, { restoreAnchor = false } = {}) {
  const stage = root.querySelector('#reader-stage');
  if (!stage) return;

  session.webtoonRestore?.release();
  session.webtoonCleanup?.();
  if (session.scrollRaf) { cancelAnimationFrame(session.scrollRaf); session.scrollRaf = 0; }

  // 先回收旧画布图片内存
  stage.querySelectorAll('img').forEach((img) => { img.src = ''; });
  session.mountedStripPages.clear();
  resetZoom(session, root);

  if (session.prefs.direction === 'webtoon') {
    session.onlineImages.clear();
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
  if (!canDisplayDownload(session)) return;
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
  if (session.pendingHalfPage !== session.currentPage) session.pendingHalfPage = null;
  if (isVirtualSplit) {
    if (session.pendingHalfPage === session.currentPage) session.splitHalf = 'second';
    else if (session.splitHalf !== 'second') session.splitHalf = 'first';
    session.pendingHalfPage = null;
  } else {
    session.splitHalf = null;
    if (!pro.splitWideSpreads || visiblePages.every(i => session.pages[i]?.width > 0 && session.pages[i]?.height > 0)) {
      session.pendingHalfPage = null;
    }
  }
  const splitInfo = isVirtualSplit ? resolveSplitHalfSide(session.splitHalf, isRtl) : null;

  let enterClass = '';
  if (transitionDir === 'next') {
    enterClass = isRtl ? 'is-enter-from-left' : 'is-enter-from-right';
  } else if (transitionDir === 'prev') {
    enterClass = isRtl ? 'is-enter-from-right' : 'is-enter-from-left';
  }

  session.onlineImages.clear();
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
                     data-img-page="${pgIdx}" ${heldImageIssue(session, pgIdx) || (pgIdx === 0 && session.firstImage) || adjacentImage(session, pgIdx) ? '' : `src="${esc(page.url)}"`}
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
    resetReadingAnchor(session);
    session.fullSpreadBypassPage = visiblePages[0];
    session.splitHalf = null;
    haptic('light');
    renderPagedStage(session, root, stage);
  });
  stage.querySelector('#reader-split-resume-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    session.fullSpreadBypassPage = null;
    resetReadingAnchor(session);
    session.splitHalf = 'first';
    haptic('light');
    renderPagedStage(session, root, stage);
  });

  // 监听图片实际尺寸，若在双页状态下发现某页实为横版宽跨页，立即自动独享整页（根治 E20）
  stage.querySelectorAll('.reader-page-img').forEach((placeholder, idxInSpread) => {
    const img = mountPageImage(session, placeholder);
    const pgIdx = Number(img.dataset.imgPage);
    const frame = img.closest('.page-media-frame');
    const onImgReady = () => {
      if (session.destroyed || !img.isConnected) return;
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
    attachResilientImageLoader(img, frame, pgIdx, session.pages[pgIdx]?.url || '', session);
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
  const minV = Math.min(...visiblePages);
  const maxV = Math.max(...visiblePages);
  // 双向预热：前 1 页 + 后 2 页，并保留在有限 LRU Map 内防止浏览器 GC 导致回翻闪白
  const targets = [maxV + 1, maxV + 2, minV - 1].filter((i) => i >= 0 && i < session.pages.length);
  if (!session.preloadedImages) session.preloadedImages = new Map();
  for (const idx of targets) {
    const url = session.pages[idx]?.url;
    if (!url || session.preloadedImages.has(url) || session.inflightImages?.has(url) || heldImageIssue(session, idx)) continue;
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    session.preloadedImages.set(url, img);
  }
  while (session.preloadedImages.size > 8) {
    const oldest = session.preloadedImages.keys().next().value;
    session.preloadedImages.delete(oldest);
  }
}

function bindPagedGestures(session, root, stage) {
  session.gestureCleanup?.();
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
  if (typeof attachPagedGestures === 'function') {
    session.gestureCleanup = attachPagedGestures(stage, {
      session,
      root,
      isBoundaryDelta,
      applyCanvasTransform,
      resetZoom,
      stepPage,
      setHudVisible,
      closeAaIfOpen: () => {
        if (!session.aaOpen) return false;
        session.aaOpen = false;
        renderAaPopover(session, root);
        return true;
      },
      resolveTapZoneAction,
      haptic,
      prefersReducedMotion,
    });
  }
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
      ${(() => {
        const nextCh = getNextChapter(session);
        if (!nextCh) return '';
        const nextTitle = nextCh.title || `第 ${nextCh.chapter_number ?? (session.chapterIndex + 2)} 话`;
        return `
          <div class="reader-strip-next-card">
            <div class="reader-strip-next-eyebrow">${session.offlineOnly ? '离线阅读' : '本章已读完'}</div>
            <div class="reader-strip-next-title">${esc(nextTitle)}</div>
            <button type="button" class="btn btn-primary" id="reader-strip-next-btn">
              <span>${session.offlineOnly ? '下一条下载' : '无缝进入下一话'}</span>${iconHtml('chevron-right', 'icon-sm')}
            </button>
          </div>
        `;
      })()}
    </div>
  `;

  stage.querySelector('#reader-strip-next-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    haptic('light');
    switchChapter(session, 1);
  });

  session.gestureCleanup?.();
  if (typeof attachWebtoonGestures === 'function') {
    session.gestureCleanup = attachWebtoonGestures(stage, {
      session,
      root,
      setHudVisible,
      closeAaIfOpen: () => {
        if (!session.aaOpen) return false;
        session.aaOpen = false;
        renderAaPopover(session, root);
        return true;
      },
      haptic,
    });
  }

  const syncScrollState = () => {
    if (session.destroyed || session.prefs.direction !== 'webtoon') return;
    if (session.webtoonRestore?.handlesScroll()) return;
    // The page at the viewport top owns the saved fraction and HUD. Looking
    // a quarter-screen ahead can label page 4 while still showing page 3.
    const anchorY = stage.scrollTop;
    const slots = stage.querySelectorAll('.strip-page-slot');
    let foundIdx = session.currentPage;
    let foundFrac = 0;

    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i];
      const top = slot.offsetTop;
      const height = Math.max(1, slot.offsetHeight);
      if (anchorY >= top && anchorY < top + height) {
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
    if (pageChanged) session.migrationPassiveEntry = false;
    if (pageChanged || Math.abs(foundFrac - session.pageFraction) > 0.001) resetReadingAnchor(session);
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

  const release = () => session.webtoonRestore?.release();
  const drag = event => { if (event.buttons) release(); };
  const key = event => {
    if (event.target?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) release();
  };
  stage.addEventListener('wheel', release, { passive: true });
  stage.addEventListener('touchmove', release, { passive: true });
  stage.addEventListener('pointermove', drag, { passive: true });
  document.addEventListener('keydown', key);
  const observer = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => session.webtoonRestore?.sync()) : null;
  stage.querySelectorAll('.strip-page-slot').forEach(slot => observer?.observe(slot));
  session.webtoonCleanup = () => {
    observer?.disconnect();
    stage.removeEventListener('wheel', release);
    stage.removeEventListener('touchmove', release);
    stage.removeEventListener('pointermove', drag);
    document.removeEventListener('keydown', key);
  };
  if (restoreAnchor) {
    scrollWebtoonToAnchor(session, stage, session.currentPage, session.pageFraction);
  } else updateWebtoonWindow(session, stage);
  updateHud(session);
  session.translator?.ensurePagesTranslated([session.currentPage]);
}

function scrollWebtoonToAnchor(session, stage, pageIdx, fraction = 0) {
  const slot = stage.querySelector(`.strip-page-slot[data-strip-idx="${pageIdx}"]`);
  if (!slot) return;
  session.webtoonRestore?.release();
  const restore = createWebtoonRestore({
    stage, fraction: clamp(fraction, 0, 0.99),
    isCurrent: () => !session.destroyed && activeSession === session
      && session.prefs.direction === 'webtoon' && session.webtoonRestore === restore,
    geometry: () => {
      if (stage.querySelector(`.strip-page-slot[data-strip-idx="${pageIdx}"]`) !== slot) return null;
      const img = slot.querySelector('.reader-page-img');
      if (img?.naturalWidth > 0 && typeof img.getBoundingClientRect === 'function') {
        const image = img.getBoundingClientRect(), viewport = stage.getBoundingClientRect();
        if (image.height > 0) return { top: image.top - viewport.top + stage.scrollTop, height: image.height };
      }
      return { top: slot.offsetTop, height: slot.offsetHeight };
    },
  });
  session.webtoonRestore = restore;
  restore.sync();
  updateWebtoonWindow(session, stage);
  restore.sync();
}

function updateWebtoonWindow(session, stage) {
  if (!canDisplayDownload(session)) return;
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
      session.onlineImages.delete(mountedIdx);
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
             data-img-page="${idx}" ${heldImageIssue(session, idx) || (idx === 0 && session.firstImage) || adjacentImage(session, idx) ? '' : `src="${esc(page.url)}"`}
             alt="第 ${idx + 1} 页"
             decoding="async"
             draggable="false"
             style="filter:${filterCss};" />
      </div>
    `;
    session.mountedStripPages.add(idx);

    const frame = slot.querySelector('.page-media-frame');
    const img = mountPageImage(session, slot.querySelector('.reader-page-img'));
    const onLoad = () => {
      if (session.destroyed || !img.isConnected) return;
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
      session.webtoonRestore?.sync();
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
  if (!img || !frame || !img.isConnected) return;
  let retries = 0;
  let pending = false;
  let decodeFailed = false;
  let attempt = 0;
  const image = { img, src: img.src, ready: false };
  const trackDecoded = session.migrationId || (session.online && session.onlineImages instanceof Map);
  if (trackDecoded) session.onlineImages.set(pageIdx, image);
  const mounted = () => !session.destroyed && img.isConnected
    && (!trackDecoded || (activeSession === session && session.onlineImages.get(pageIdx) === image));
  const live = () => mounted() && (decodeFailed || !img.naturalWidth);
  // Avoid a blank page on slow image processors. Only a mounted, decoded
  // image may clear the wait state and participate in progress saving.
  const temporary = session.pages?.[pageIdx]?.rawUrl?.startsWith('yejian-page:');
  const chapterImage = session.online && !session.offlineOnly && session.sourceId?.startsWith('mihon:')
    && /[?&]page_image=1(?:&|$)/.test(baseUrl);
  const monitored = temporary || chapterImage;
  let held = monitored && heldImageIssue(session, pageIdx);
  const transfer = temporary && session.inflightImages?.get(baseUrl);
  if (transfer?.manual) retries = 2;
  if (temporary && !held && !transfer && !img.complete && baseUrl) {
    trackImageRequest(session, baseUrl, img, false);
  }
  let waiting;
  if (monitored && !held && !img.naturalWidth) {
    setTimeout(() => {
      if (!mounted() || image.ready || waiting || frame.querySelector('.reader-img-retry-pill')) return;
      waiting = document.createElement('span');
      waiting.className = 'reader-page-wait';
      waiting.setAttribute('role', 'status');
      waiting.textContent = transfer?.manual ? `正在重试第 ${pageIdx + 1} 页…` : `正在加载第 ${pageIdx + 1} 页…`;
      frame.appendChild(waiting);
    }, 400);
  }
  const retry = (manual = false) => {
    pending = false;
    if (!live()) return;
    attempt++;
    decodeFailed = false;
    // 内联图片、blob 地址不能追加查询参数。
    const sep = baseUrl.includes('?') ? '&' : '?';
    if (temporary) trackImageRequest(session, baseUrl, img, manual);
    img.src = /^(data|blob):/i.test(baseUrl) ? baseUrl : `${baseUrl}${sep}_r=${retries}&_t=${Date.now()}`;
    image.src = img.src;
  };

  const onError = () => {
    if (trackDecoded) {
      if (!mounted() || img.src !== image.src) return;
      attempt++;
      image.ready = false;
      decodeFailed = true;
    }
    if (!live()) return;
    if (session.online && !session.migrationId) (session.failedPages ??= new Set()).add(pageIdx);
    frame.classList.add('is-image-error');
    if (pending || frame.querySelector('.reader-img-retry-pill')) return;
    const issue = held || (monitored && !session.offlineOnly ? pageIssue(img.src) : null);
    if (issue?.timeout && !held) {
      (session.imageTimeouts ??= new Map()).set(pageIdx, {url:baseUrl, issue});
    }
    if (!issue?.timeout && !session.offlineOnly && baseUrl && retries < 2) {
      pending = true;
      retries++;
      setTimeout(retry, retries === 1 ? 450 : 1100);
      return;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    waiting?.remove();
    btn.className = 'btn reader-img-retry-pill';
    btn.textContent = `第 ${pageIdx + 1} 页加载失败 · 点此重试`;
    btn.addEventListener('pointerdown', (e) => e.stopPropagation());
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!live()) return;
      cancelNavigation(session);
      if (issue?.timeout && baseUrl) {
        frame.querySelector('.reader-img-issue')?.remove();
        // The engine still knows this exact page. Don't fetch a new chapter
        // or request a visual match for an image that never arrived.
        held = null;
        session.imageTimeouts?.delete(pageIdx);
        waiting = document.createElement('span');
        waiting.className = 'reader-page-wait';
        waiting.setAttribute('role', 'status');
        waiting.textContent = `正在重试第 ${pageIdx + 1} 页…`;
        frame.appendChild(waiting);
        retries = 2;
        retry(true);
        return;
      }
      // Aidoku page references expire with their native engine or page list.
      // A manual retry must renew the list, not replay a dead URL forever.
      if (temporary || session.offlineOnly || !baseUrl || /^(data|blob):/i.test(baseUrl)) {
        if (session.online) return tryOnlineNavigation(session, { reload: true });
      }
      frame.querySelector('.reader-img-issue')?.remove();
      btn.remove();
      retries = 0;
      retry();
    });
    const seek = !session.migrationId && hasSourceSwitch(session)
      ? () => openSwitchSourceModal(session, pageIdx) : null;
    frame.appendChild(issue || seek ? pageIssuePanel(issue, btn, pageIdx + 1, live, seek) : btn);
    if (!held && session.online && !session.offlineOnly && getVisiblePages(session).includes(pageIdx)) {
      tryOnlineNavigation(session, { failedImage: img });
    }
  };
  const showDecoded = () => {
    waiting?.remove();
    if (session.failedPages?.delete(pageIdx) && getVisiblePages(session).includes(pageIdx)) {
      scheduleSaveProgress(session);
    }
    frame.classList.remove('is-image-error');
    if (monitored) {
      session.imageTimeouts?.delete(pageIdx);
      frame.querySelector('.reader-img-issue')?.remove();
    }
    frame.querySelector('.reader-img-retry-pill')?.remove();
  };
  img.addEventListener('error', onError);
  if (held || !baseUrl || (img.complete && !img.naturalWidth)) queueMicrotask(onError);
  if (trackDecoded) {
    // load 后仍可能解码失败。同一节点重试（包括同 URL 的内联图）也要作废旧回调。
    const confirm = async () => {
      if (!mounted() || img.src !== image.src || image.ready) return;
      const current = ++attempt;
      const valid = () => mounted() && current === attempt && img.src === image.src;
      try {
        if (typeof img.decode === 'function') await img.decode();
      } catch {
        if (valid()) onError();
        return;
      }
      if (!valid()) return;
      if (!canDisplayDownload(session)) return;
      if (!(img.naturalWidth > 0 && img.naturalHeight > 0)) return onError();
      decodeFailed = false;
      image.ready = true;
      showDecoded();
      if (pageIdx === session.currentPage || isOnLastPage(session)) {
        scheduleSaveProgress(session);
        updateHud(session);
      } else if (session.prefs.direction !== 'webtoon') {
        refreshChapterPrefetch(session);
      }
    };
    img.addEventListener('load', confirm);
    if (img.complete && img.naturalWidth > 0) confirm();
  } else {
    img.addEventListener('load', () => { if (mounted()) showDecoded(); });
    if (img.complete && img.naturalWidth && mounted()) showDecoded();
  }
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
    session.webtoonRestore?.release();
    stage.scrollBy({ top: delta * Math.round(stage.clientHeight * 0.82), behavior: 'smooth' });
    return true;
  }

  // 竖屏/分屏宽跨页虚拟半页先在页内流转（first → second / second → first）
  if (session.splitHalf === 'first' && delta > 0) {
    session.migrationPassiveEntry = false;
    resetReadingAnchor(session);
    session.splitHalf = 'second';
    haptic('light');
    renderPagedStage(session, root, stage, { transitionDir: 'next' });
    return true;
  }
  if (session.splitHalf === 'second' && delta < 0) {
    session.migrationPassiveEntry = false;
    resetReadingAnchor(session);
    session.splitHalf = 'first';
    haptic('light');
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
      haptic('light');
      triggerEdgeBump(root, delta, session.prefs.direction === 'rtl');
      showToast('已是第一页', 'info', 1300);
      return false;
    }
  }
  if (nextSpreadIdx >= spreads.length) {
    const completed = isOnLastPage(session);
    if (completed) session.flowTracker?.recordChapterFinished();
    if (session.chapters.length > 1 && session.chapterIndex >= 0 && session.chapterIndex < session.chapters.length - 1) {
      switchChapter(session, 1);
      return true;
    } else {
      persistProgressNow(session, { completed });
      haptic('light');
      triggerEdgeBump(root, delta, session.prefs.direction === 'rtl');
      if (completed && session.offlineOnly) showToast('已到最后一条下载', 'info', 1500);
      else if (completed) showCompletionCelebration(session, root);
      return false;
    }
  }

  resetReadingAnchor(session);
  session.migrationPassiveEntry = false;
  session.currentPage = spreads[nextSpreadIdx][0];
  session.splitHalf = delta < 0 ? 'second' : 'first';
  session.fullSpreadBypassPage = null;
  session.pageFraction = 0;
  session.etaTracker?.recordPageChange(session.currentPage);
  haptic('light');
  resetZoom(session, root);
  renderPagedStage(session, root, stage, { transitionDir: delta > 0 ? 'next' : 'prev' });
  return true;
}

function jumpToPage(session, root, targetPage, { recordJumpBackFrom = null, fromNavigation = false, fraction = 0 } = {}) {
  if (session.autoRead?.isRunning()) {
    session.autoRead.notifyUserInteraction('manual');
  }
  const clamped = clamp(Number(targetPage) || 0, 0, Math.max(0, session.pages.length - 1));
  resetReadingAnchor(session);
  session.migrationPassiveEntry = false;
  session.currentPage = clamped;
  session.pendingHalfPage = null;
  session.splitHalf = 'first';
  session.fullSpreadBypassPage = null;
  session.etaTracker?.recordPageChange(clamped);
  if (recordJumpBackFrom !== null && recordJumpBackFrom !== undefined) {
    showJumpBack(session, root, recordJumpBackFrom, clamped, fromNavigation);
  }
  session.pageFraction = fraction;
  const stage = root.querySelector('#reader-stage');
  if (!stage) return;

  if (session.prefs.direction === 'webtoon') {
    scrollWebtoonToAnchor(session, stage, clamped, fraction);
    updateHud(session);
    session.translator?.ensurePagesTranslated([clamped]);
    scheduleSaveProgress(session);
  } else {
    resetZoom(session, root);
    renderPagedStage(session, root, stage);
  }
}

function cancelNavigation(session) {
  session.switchWarning?.abort();
  session.switchWarning = null;
  session.navigation?.abort();
  session.navigation = null;
}

function resetReadingAnchor(session) {
  cancelNavigation(session);
  session.resumeAnchor = null;
}

// 保留旧画布直到拿到目标页表。每次 await 后检查会话和本次操作，即使请求忽略 abort 也不能抢回阅读器。
async function tryOnlineNavigation(session, { index = session.chapterIndex, manual, failedImage, reload = false, undo = false, page, verify = false } = {}) {
  if (!session.online || activeSession !== session || session.destroyed || !canDisplayDownload(session)) return;
  const changing = index !== session.chapterIndex;
  const autoImage = Boolean(failedImage);
  const blocked = () => document.visibilityState === 'hidden'
    || document.querySelector('#modal-root .modal-backdrop:not(.is-closing)')
    || session.aaOpen || session.loupe?.isActive();
  if (autoImage && (session.navigation || blocked() || !session.backupCandidates.length)) return;
  cancelNavigation(session);
  if (!changing || index !== session.chapterIndex + 1) session.nextChapter?.clear();
  const request = new AbortController();
  session.navigation = request;
  const { signal } = request;
  const isCurrent = () => activeSession === session && !session.destroyed && !signal.aborted
    && (!autoImage || (failedImage.isConnected && !failedImage.naturalWidth && !blocked()
      && getVisiblePages(session).includes(Number(failedImage.dataset.imgPage))));
  let anchor = changing ? { page: 0, count: 0, fraction: 0 } : session.resumeAnchor || {
    page: session.currentPage, count: session.pages.length, fraction: session.pageFraction,
  };
  if (manual && Number.isInteger(page) && session.pages[page]) {
    anchor = { page, count: session.pages.length, fraction: page === session.currentPage ? session.pageFraction : 0 };
  }
  const chain = changing ? recoveryChain(session) : session.recovery;
  const ch = session.chapters[index];
  session.autoRead?.pause('chapter_switch');
  try {
    if (session.offlineOnly) {
      if (!ch || manual || undo || (!changing && !reload) || session.checkingDownload) return;
      if (changing) {
        anchor = await chapterPosition(api, session.sourceId, session.mangaKey, ch.key, signal, { offlineOnly: true });
        if (!isCurrent()) return;
      }
      return await openReader({
        online: true, offlineOnly: true, seamlessTransition: true, canInstall: isCurrent,
        sourceId: session.sourceId, mangaKey: session.mangaKey, chapterKey: ch.key,
        privateReading: session.privateReading, sourceName: session.sourceName,
        title: session.title, author: session.author, coverUrl: session.coverUrl, viewerHint: session.viewerHint,
        workId: session.workId, chapters: session.chapters, chapterTitle: downloadTitle(ch),
        startPage: anchor.page, pageFraction: anchor.fraction, expectedPageCount: anchor.count,
        visualAnchor: anchor.visualAnchor, resumeSecondHalf: !changing && session.splitHalf === 'second',
      }, session.actions);
    }
    if (undo) {
      if (!session.undoSwitch) return;
      const next = { ...session.undoSwitch };
      next.onlinePages ??= await loadOnlinePages(api, next.sourceId, next.mangaKey, next.chapterKey, signal);
      if (!isCurrent()) return;
      validateResumePages(next.onlinePages, next.startPage, next.expectedPageCount);
      if (!next.visualAnchor && !(next.onlinePages.length > next.expectedPageCount)) {
        await decodePage(pageUrl(api, next.sourceId, next.onlinePages[next.startPage]), signal);
      }
      if (!isCurrent()) return;
      return await installSwitch(session, next, isCurrent);
    }
    if (changing || reload) {
      const chapterKey = changing ? ch.key || ch.id : session.chapterKey;
      if (changing && !session.migrationId && api.getOnlineWorkState) {
        anchor = await chapterPosition(api, session.sourceId, session.mangaKey, chapterKey, signal);
        if (!isCurrent()) return;
      }
      let onlinePages;
      try {
        if (changing && session.nextChapter) {
          onlinePages = await session.nextChapter.consume(chapterKey, signal);
          if (!isCurrent()) return;
          if (onlinePages && (anchor.page >= onlinePages.length || anchor.count > onlinePages.length)) onlinePages = null;
          if (!onlinePages) session.nextChapter.clear();
        }
        onlinePages ??= await loadOnlinePages(api, session.sourceId, session.mangaKey, chapterKey, signal, anchor);
        if (reload && !session.migrationId) validateResumePages(onlinePages,anchor.page,anchor.count);
      } catch (err) {
        if (!isCurrent()) return;
        if (reload || !session.backupCandidates.length) throw err;
      }
      if (!isCurrent()) return;
      if (onlinePages) {
        const startPage = changing ? anchor.page : mapReaderPage(anchor.page, anchor.count, onlinePages.length);
        return await openReader({
          canInstall: isCurrent, privateReading: session.privateReading,
          online: true, sourceId: session.sourceId, mangaKey: session.mangaKey, chapterKey,
          stableSourceId: session.stableSourceId, stableMangaKey: session.stableMangaKey,
          sourceName: session.sourceName, sourceManga: session.sourceManga, undoSwitch: session.undoSwitch,
          migrationId: session.migrationId, migrationViewer: session.migrationViewer, migrationChapter: changing ? null : session.migrationChapter,
          migrationBinding: session.migrationBinding,
          migrationSavedPosition: changing ? null : migrationSavedPositionFor(session, startPage, onlinePages),
          migrationPassiveEntry: changing || session.migrationPassiveEntry,
          workId: session.workId, title: session.title, author: session.author, coverUrl: session.coverUrl, viewerHint: session.viewerHint,
          chapterTitle: changing ? ch.title || `第 ${ch.chapter_number ?? index + 1} 话` : session.chapterTitle,
          chapterNumber: changing ? ch.chapter_number ?? null : session.chapterNumber,
          chapters: session.chapters, knownChapterKeys: session.knownChapterKeys, chapterIndex: index, backupCandidates: session.backupCandidates,
          chapterVolume: changing ? ch.volume_number ?? null : session.chapterVolume,
          onlinePages, recovery: chain, startPage,
          expectedPageCount: !session.migrationId ? anchor.count : undefined,
          visualAnchor: reload && !session.migrationId && session.onlineImages instanceof Map
            ? visualAnchor(session) : anchor.visualAnchor,
          pageFraction: anchor.fraction,
          seamlessTransition: !session.migrationId,
        }, session.actions);
      }
    }
    session.nextChapter?.clear();
    const next = await findReplacement(api, session, { index, manual, chain, anchor, signal, isCurrent });
    if (!next || !isCurrent()) return;
    const reference = changing ? [] : session.pages.map((p,i) => session.failedPages?.has(i) ? null : p);
    const chosen = await confirmReplacement(api, next, reference,
      changing ? 0 : (page ?? session.currentPage), signal, isCurrent, options => {
        setChapterLoadingPill(document.getElementById('reader-root'), '');
        return openModal(options);
      }, verify);
    if (chosen == null || !isCurrent()) return;
    next.resumeSecondHalf = !changing && (page ?? session.currentPage) === session.currentPage
      && chosen === next.startPage && session.splitHalf === 'second';
    next.startPage = chosen;
    next.resumeAnchor = null;
    next.undoSwitch = switchSnapshot(session);
    await installSwitch(session, next, isCurrent);
  } catch (err) {
    if (isCurrent()) {
      if (!changing && !reload) session.switchWarning = new AbortController();
      showToast(`${changing ? '切章' : reload ? '重试' : '换源'}失败：${err.message}`, 'error', 3500, session.switchWarning?.signal);
    }
  } finally {
    if (session.navigation === request) {
      session.navigation = null;
      session.nextChapter?.clear();
    }
  }
}

async function installSwitch(session, next, isCurrent) {
  const installed = await openReader({
    ...next, seamlessTransition: true, canInstall: isCurrent, privateReading: session.privateReading,
  }, session.actions);
  if (!installed || activeSession !== installed || installed.destroyed) return;
  haptic('success');
  // 来源由标题栏呈现，页码只由实时 HUD 呈现，避免浮层遮挡和翻页后过时。
  if (store.incognito || installed.privateReading) return;
  try {
    const { rememberSwitch } = await import('./folio-links.js');
    if (store.incognito || installed.destroyed || activeSession !== installed) return;
    await rememberSwitch(switchLinks(next));
  } catch {
    if (activeSession === installed) showToast('已换源，但未能保存来源关联', 'error', 3000);
  }
}

async function switchChapter(session, delta) {
  if (session.destroyed) return;
  session.autoRead?.pause('chapter_switch');
  const nextIdx = session.chapterIndex + delta;
  if (nextIdx < 0 || nextIdx >= session.chapters.length) return;
  const ch = session.chapters[nextIdx];
  if (!ch) return;

  if (session.online) {
    if (!session.offlineOnly && !session.migrationId && session.sourceId && session.mangaKey && session.chapterKey) {
      persistProgressNow(session);
    }
    await tryOnlineNavigation(session, { index: nextIdx });
  } else if (ch.book_id || ch.id) {
    // 切章会走 silent 关闭，先提交尚未结束的进度节流。
    persistProgressNow(session);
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
      seamlessTransition: true,
    }, session.actions);
  }
}

function hasSourceSwitch(session) {
  return session.online && (session.migrationId || session.backupCandidates.length > 0
    || canSeekEdition(session, store.incognito));
}

function openSwitchSourceModal(session, page = session.currentPage) {
  if (!hasSourceSwitch(session) || session.migrationId || session !== activeSession || session.destroyed) return;
  session.nextChapter?.clear();
  cancelNavigation(session);
  session.autoRead?.pause('chapter_switch');
  const current = () => activeSession === session && !session.destroyed;
  showSourceSheet(session, page, current, async action => {
    const root = document.getElementById('reader-root');
    setChapterLoadingPill(root, '正在匹配画面…');
    try {
      await tryOnlineNavigation(session, action);
    } finally {
      if (current() && !session.navigation) setChapterLoadingPill(root, '');
    }
  });
}

function migrationSavedPositionFor(session, page, pages) {
  const binding = session.migrationBinding;
  const chapter = session.seenChapter;
  const total = pages.length;
  const keep_position = session.migrationPassiveEntry && page === 0;
  if (!Number.isSafeInteger(page) || page < 0 || page >= total || (pages[page]?.index ?? page) !== page
      || !session.migrationId || !binding || binding.source_id !== session.sourceId
      || binding.manga_key !== session.mangaKey || !chapter || page !== session.currentPage
      || chapter.key !== session.chapterKey || chapter.page !== page || chapter.total !== total
      || (chapter.number ?? null) !== (session.chapterNumber ?? null)
      || (chapter.volume ?? null) !== (session.chapterVolume ?? null)
      || session.seenKeepPosition !== keep_position) return null;
  return {
    source_id: binding.source_id, manga_key: binding.manga_key, chapter_key: chapter.key,
    page, total, number: chapter.number ?? null, volume: chapter.volume ?? null,
    read: Boolean(chapter.read), keep_position,
  };
}

function scheduleSaveProgress(session) {
  refreshChapterPrefetch(session);
  const isNormalOnline = Boolean(session.online && !session.migrationId && session.sourceId && session.mangaKey && session.chapterKey);
  if (session.destroyed || (session.online ? (!session.migrationId && !isNormalOnline) : !session.bookId)) return;
  if (isNormalOnline && (session.privateReading || (typeof store !== 'undefined' && store.incognito))) return;
  if (session.migrationId) {
    if (session !== activeSession || (typeof store !== 'undefined' && store.incognito) || session.pageHidden || document.visibilityState === 'hidden'
      || !hasReadablePage(session, session.currentPage)) return;
    // 防抖只延迟写入。翻到断图或卸载旧画布时，仍能提交最后看到的页和当时的已读状态。
    const read = Boolean(session.migrationChapter?.read || isOnLastPage(session));
    const keep_position = session.migrationPassiveEntry && session.currentPage === 0;
    if (session.seenChapter?.page === session.currentPage && session.seenChapter.read === read
      && session.seenKeepPosition === keep_position) return;
    session.seenChapter = migrationChapter(session, read);
    session.migrationChapter = session.seenChapter;
    session.seenKeepPosition = keep_position;
    stageMigrationProgress(session.migrationId, {
      chapter: session.seenChapter, source_id: session.sourceId, manga_key: session.mangaKey, keep_position,
    });
  }
  if (session.saveTimer) clearTimeout(session.saveTimer);
  session.saveTimer = setTimeout(() => {
    session.saveTimer = null;
    persistProgressNow(session);
  }, 750);
}

function persistProgressNow(session, extra = {}) {
  if (!session.pages.length) return;
  if (session.download && (session.destroyed || session !== activeSession || session.checkingDownload
      || !downloadVisible(getVaultBookIds, session))) return;
  if (session.online) {
    if (session.migrationId) {
      if (!session.seenChapter || (typeof store !== 'undefined' && store.incognito) || session.destroyed || session !== activeSession) return;
      if (session.saveTimer) {
        clearTimeout(session.saveTimer);
        session.saveTimer = null;
      }
      waitForMigration(session.migrationId);
      return;
    }
    if (session.privateReading || (typeof store !== 'undefined' && store.incognito) || !session.sourceId || !session.mangaKey || !session.chapterKey) return;
    if (typeof api === 'undefined' || typeof api.saveOnlineProgress !== 'function') return;
    // 重试、预览和退出时都不能把已知断图写成已读；加载恢复后沿用原保存逻辑。
    if (session.failedPages?.size && getVisiblePages(session).some(i => session.failedPages.has(i))) return;
    if (session.onlineImages instanceof Map && !hasReadablePage(session, session.currentPage)) return;
    if (session.saveTimer) {
      clearTimeout(session.saveTimer);
      session.saveTimer = null;
    }
    const visible = getVisiblePages(session);
    const maxVisible = visible.length ? Math.max(...visible) : session.currentPage;
    const firstHalf = session.prefs.direction !== 'webtoon' && session.splitHalf === 'first';
    const completed = extra.completed ?? (!firstHalf && maxVisible >= session.pages.length - 1 && isOnLastPage(session));
    const key = `online:${session.chapterKey}:${session.currentPage}:${session.pageFraction.toFixed(2)}:${completed ? 1 : 0}`;
    if (key === session.lastSavedKey && !extra.completed) return;
    session.lastSavedKey = key;

    const payload = {
      source_id: session.sourceId,
      manga_key: session.mangaKey,
      title: session.title || '',
      author: session.author || '',
      cover_url: session.coverUrl || '',
      viewer: session.viewerHint || '',
      chapter_key: session.chapterKey,
      chapter_title: session.chapterTitle || '',
      chapter_number: session.chapterNumber ?? null,
      page: session.currentPage,
      page_count: session.pages.length,
      page_fraction: Number(session.pageFraction.toFixed(3)),
      completed: Boolean(completed),
    };
    if (session.download) payload.offline_book_id = session.download.localBookId;
    if (!session.offlineOnly && session.knownChapterKeys?.length) {
      payload.total_chapters = session.knownChapterKeys.length;
      payload.known_chapter_keys = session.knownChapterKeys;
    }

    if (session.onlineImages instanceof Map) payload.visual_anchor = visualAnchor(session);
    api.saveOnlineProgress(payload).then((res) => {
      if (res?.work && typeof syncOnlineWorkInStore === 'function') syncOnlineWorkInStore(res.work);
    }).catch(error => {
      if (session.download && (error?.code === 'download_unavailable' || error?.status === 409)) {
        revokeDownload(session);
        return;
      }
      if (session.lastSavedKey !== key) return;
      session.lastSavedKey = null;
      if (!session.destroyed && activeSession === session && !store.incognito && !session.saveTimer) {
        if (session.retryKey !== key) {
          session.retryKey = key;
          session.saveTimer = setTimeout(() => {
            session.saveTimer = null;
            if (activeSession === session && !session.destroyed) persistProgressNow(session);
          }, 1000);
        } else showToast('阅读进度未保存，退出时会再试一次', 'error');
      } else if (session.destroyed && !store.incognito) showToast('进度保存失败，请检查本机存储', 'error');
    });
    return;
  }
  if (!session.bookId || store.incognito) return;
  const visible = getVisiblePages(session);
  const maxVisible = visible.length ? Math.max(...visible) : session.currentPage;
  const firstHalf = session.prefs.direction !== 'webtoon' && session.splitHalf === 'first';
  const completed = extra.completed ?? (!firstHalf && maxVisible >= session.pages.length - 1);
  splitMarker(session, 'write');
  const key = `${session.currentPage}:${session.pageFraction}:${completed ? 1 : 0}`;
  if (key === session.lastSavedKey && !extra.completed) return;
  session.lastSavedKey = key;

  // The debounce can fire after another device made a choice. A passive
  // render is only a conditional touch, even when closing or backgrounding.
  const opened = session.openedPosition;
  const passive = !extra.completed && opened && opened.page === session.currentPage
    && opened.fraction === session.pageFraction;
  if (!passive) session.openedPosition = null;
  api.saveProgress(session.bookId, {
    page: session.currentPage,
    page_fraction: session.pageFraction,
    ...(passive ? { passive_open: true, opened_at: opened.lastRead } : {}),
    completed: Boolean(completed),
    explicitly_unread: false,
  }).catch(() => {
    // 离线容错
  });

  // A stale initial render must not replace a freshly refreshed shelf either.
  if (passive) return;
  // 同步更新本地内存书库进度，回到书库立刻呈现最新进度
  const localBook = store.books.find((b) => b.id === session.bookId);
  if (localBook) {
    localBook.current_page = session.currentPage;
    localBook.explicitly_unread = false;
    localBook.page_fraction = session.pageFraction;
    localBook.completed = Boolean(completed);
    localBook.last_read_at = Date.now();
  }
}

async function savePrefPatch(session, root, patch, { rerenderStage = false, reset = false, scope = session.activeScope } = {}) {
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
    if (session.destroyed) return;
    if (res?.layers) session.prefsLayers = res.layers;
    if (res?.explanations) session.prefsExplanations = res.explanations;
    if (res?.effective) {
      const nextEffective = normalizePrefs(migratedPrefs(session, res), session.viewerHint);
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
  const aaBtn = root.querySelector('[data-rd="aa"]');
  if (aaBtn) {
    aaBtn.classList.toggle('active', Boolean(session.aaOpen));
    aaBtn.setAttribute('aria-expanded', String(Boolean(session.aaOpen)));
  }
  if (!session.aaOpen) {
    host.innerHTML = '';
    return;
  }
  syncTopbarHeight(root);

  const p = session.prefs;
  const enh = session.enhance || loadEnhanceState();
  const activeLayer = resolveLayerLabel(session.prefsLayers);
  const isWebtoon = p.direction === 'webtoon';
  const activeImageBadges = getEnhanceBadges(enh);
  const enhIsDefault = isEnhanceDefault(enh);
  const sharpenVal = Number(session.proPrefs.sharpen) || 0;
  const activeOpticalPreset = (enhIsDefault && sharpenVal === 0)
    ? 'raw'
    : ((enh.colorMode === 'deyellow' && enh.contrast === 112 && enh.nightDim === 'off' && sharpenVal === 50)
      ? 'crisp'
      : ((enh.nightDim === 'soft' && enh.warmth === 16 && enh.brightness === 90 && sharpenVal === 0)
        ? 'night'
        : ''));

  host.innerHTML = `
    <div class="reader-popover" role="dialog" aria-label="阅读显示设置">
      <!-- 1. 高频核心：阅读方式 -->
      <div class="pop-section">
        <div class="pop-section-title">阅读方式</div>
        <div class="segmented pop-seg-full" id="aa-dir-seg">
          <button type="button" class="segmented-item ${p.direction === 'rtl' ? 'active' : ''}" data-dir="rtl">日漫 RTL</button>
          <button type="button" class="segmented-item ${p.direction === 'ltr' ? 'active' : ''}" data-dir="ltr">美漫 LTR</button>
          <button type="button" class="segmented-item ${p.direction === 'webtoon' ? 'active' : ''}" data-dir="webtoon">条漫纵滚</button>
        </div>

        ${!isWebtoon ? `
          <div class="pop-row pop-row-spaced">
            <span class="pop-label">单 / 双页排布</span>
            <div class="segmented" id="aa-spread-seg">
              <button type="button" class="segmented-item ${p.spread === 'auto' ? 'active' : ''}" data-spread="auto">自动</button>
              <button type="button" class="segmented-item ${p.spread === 'single' ? 'active' : ''}" data-spread="single">单页</button>
              <button type="button" class="segmented-item ${p.spread === 'double' ? 'active' : ''}" data-spread="double">双页</button>
            </div>
          </div>
        ` : `
          <div class="pop-slider-field pop-row-spaced">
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

      <!-- 2. 高频核心：画面与护眼 -->
      <div class="pop-section">
        <div class="pop-row pop-section-head">
          <span class="pop-section-title">画面与护眼</span>
          <div class="pop-enhance-actions">
            <span id="aa-enhance-badge">${activeImageBadges.length ? `<span class="badge badge-amber">${esc(activeImageBadges.join(' · '))}</span>` : '<span class="pop-status-quiet">原画未修饰</span>'}</span>
            ${!enhIsDefault ? '<button type="button" class="pop-enhance-reset" id="aa-enhance-reset-btn">恢复默认</button>' : ''}
          </div>
        </div>
        <div class="segmented pop-seg-full" id="aa-optical-preset-seg" aria-label="快捷光学预设">
          <button type="button" class="segmented-item ${activeOpticalPreset === 'raw' ? 'active' : ''}" data-optical-preset="raw">原画</button>
          <button type="button" class="segmented-item ${activeOpticalPreset === 'crisp' ? 'active' : ''}" data-optical-preset="crisp">清晰线稿</button>
          <button type="button" class="segmented-item ${activeOpticalPreset === 'night' ? 'active' : ''}" data-optical-preset="night">深夜护眼</button>
        </div>
        <div class="pop-slider-field">
          <div class="pop-row"><span class="pop-label">画面亮度</span><span class="pop-value-num" id="aa-brightness-val">${enh.brightness}%</span></div>
          <input type="range" class="pop-slider" id="aa-brightness" min="60" max="115" step="5" value="${enh.brightness}" />
        </div>
        <div class="pop-row">
          <div class="pop-copy">
            <div class="pop-label">精准自动裁白边</div>
            <div class="pop-desc">智能收紧漫画白/黑边距，不误切气泡</div>
          </div>
          <label class="switch">
            <input type="checkbox" id="aa-crop-chk" ${enh.autoCrop ? 'checked' : ''} />
            <span class="switch-track"></span>
          </label>
        </div>
      </div>

      <!-- 3. 高频核心：手感 -->
      <div class="pop-section">
        <div class="pop-section-title">翻页与沉浸手感</div>
        <div class="pop-row">
          <div class="pop-copy">
            <div class="pop-label">0ms 瞬发翻页</div>
            <div class="pop-desc">点击立刻翻页，双指捏合缩放始终可用</div>
          </div>
          <label class="switch">
            <input type="checkbox" id="aa-instanttap-chk" ${session.proPrefs.disableDoubleTapZoom ? 'checked' : ''} />
            <span class="switch-track"></span>
          </label>
        </div>
        <div class="pop-row">
          <div class="pop-copy">
            <div class="pop-label">翻页自动隐藏工具栏</div>
            <div class="pop-desc">翻页即沉浸，无需再点中央收起</div>
          </div>
          <label class="switch">
            <input type="checkbox" id="aa-hidehud-chk" ${session.proPrefs.hideHudOnTurn ? 'checked' : ''} />
            <span class="switch-track"></span>
          </label>
        </div>
        ${session.online && !session.migrationId ? `
        <div class="pop-row">
          <div class="pop-copy">
            <label class="pop-label" for="aa-prefetch-next">${session.offlineOnly ? '预取下一条下载' : '预取下一话'}</label>
            <div class="pop-desc">${session.offlineOnly ? '接近章末时只预读本机下载。' : '接近章末时加载下一话页表和首图。'}无痕或省流量时暂停。</div>
          </div>
          <label class="switch">
            <input type="checkbox" id="aa-prefetch-next" ${session.proPrefs.prefetchNext ? 'checked' : ''} />
            <span class="switch-track"></span>
          </label>
        </div>
        ` : ''}
      </div>

      <!-- 4. 低频高级设置折叠抽屉（零删减能力，首屏极简降噪） -->
      <details class="aa-advanced-details" id="aa-advanced-details" ${session.aaAdvancedOpen ? 'open' : ''}>
        <summary class="aa-advanced-summary">
          <span>更多画面、排版与操控选项</span>
          <span class="pop-source-tag">${esc(activeLayer)}</span>
        </summary>
        <div class="aa-advanced-body">
          <div class="pop-section">
            <div class="pop-row pop-section-head">
              <span class="pop-section-title">设置生效范围</span>
              <span class="pop-source-tag">当前：${esc(activeLayer)}</span>
            </div>
            <div class="inherit-chain" aria-label="四级预设继承链">
              <span class="inherit-step ${activeLayer === '内置预设' ? 'badge badge-accent' : ''}">内置预设</span>
              <span class="inherit-arrow" aria-hidden="true">›</span>
              <span class="inherit-step ${activeLayer === '用户默认' ? 'badge badge-accent' : ''}">用户默认</span>
              <span class="inherit-arrow" aria-hidden="true">›</span>
              <span class="inherit-step ${activeLayer === '来源覆盖' ? 'badge badge-accent' : ''}">来源覆盖</span>
              <span class="inherit-arrow" aria-hidden="true">›</span>
              <span class="inherit-step ${activeLayer === '作品覆盖' ? 'badge badge-accent' : ''}">作品覆盖</span>
            </div>
            <div class="pop-row pop-row-compact">
              <div class="segmented pop-seg-full" id="aa-scope-seg">
                ${session.bookId ? `<button type="button" class="segmented-item ${session.activeScope === 'book' ? 'active' : ''}" data-scope="book">仅本书</button>` : ''}
                ${session.sourceId ? `<button type="button" class="segmented-item ${session.activeScope === 'source' ? 'active' : ''}" data-scope="source">此来源</button>` : ''}
                <button type="button" class="segmented-item ${session.activeScope === 'user_default' ? 'active' : ''}" data-scope="user_default">全局默认</button>
              </div>
            </div>
          </div>

          ${!isWebtoon ? `
            <div class="pop-section">
              <div class="pop-section-title">双页与跨页</div>
              <div class="pop-row">
                <div class="pop-copy">
                  <div class="pop-label">双页偏移校正</div>
                  <div class="pop-desc">跨页错位时切换，自动保护横版大跨页</div>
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
                <div class="pop-copy">
                  <div class="pop-label">竖屏宽跨页自动拆页</div>
                  <div class="pop-desc">竖屏单页时自动分右/左两半读</div>
                </div>
                <label class="switch">
                  <input type="checkbox" id="aa-splitwide-chk" ${session.proPrefs.splitWideSpreads ? 'checked' : ''} />
                  <span class="switch-track"></span>
                </label>
              </div>
            </div>
          ` : ''}

          <div class="pop-section">
            <div class="pop-section-title">光学精调</div>
            <div class="pop-row">
              <div class="pop-copy">
                <div class="pop-label">动态页缘环境色</div>
                <div class="pop-desc">采样页边融化留白，暗页更沉浸</div>
              </div>
              <label class="switch">
                <input type="checkbox" id="aa-ambient-chk" ${session.proPrefs.ambientBg ? 'checked' : ''} />
                <span class="switch-track"></span>
              </label>
            </div>
            <div class="pop-slider-field">
              <div class="pop-row"><span class="pop-label">高清线稿锐化</span><span class="pop-value-num" id="aa-sharpen-val">${session.proPrefs.sharpen}%</span></div>
              <input type="range" class="pop-slider" id="aa-sharpen" min="0" max="100" step="10" value="${session.proPrefs.sharpen}" />
            </div>
            <div class="pop-row">
              <div class="pop-copy">
                <div class="pop-label">深夜防刺眼压白</div>
                <div class="pop-desc">柔和压低高光，不反色不毁画风</div>
              </div>
              <div class="segmented" id="aa-nightdim-seg">
                <button type="button" class="segmented-item ${enh.nightDim === 'off' ? 'active' : ''}" data-night-dim="off">关闭</button>
                <button type="button" class="segmented-item ${enh.nightDim === 'soft' ? 'active' : ''}" data-night-dim="soft">柔和</button>
                <button type="button" class="segmented-item ${enh.nightDim === 'deep' ? 'active' : ''}" data-night-dim="deep">深度</button>
              </div>
            </div>
            <div class="pop-slider-field">
              <div class="pop-row"><span class="pop-label">对比度增强</span><span class="pop-value-num" id="aa-contrast-val">${enh.contrast}%</span></div>
              <input type="range" class="pop-slider" id="aa-contrast" min="90" max="130" step="2" value="${enh.contrast}" />
            </div>
            <div class="pop-slider-field">
              <div class="pop-row"><span class="pop-label">暖色护眼</span><span class="pop-value-num" id="aa-warmth-val">${enh.warmth}%</span></div>
              <input type="range" class="pop-slider" id="aa-warmth" min="0" max="40" step="2" value="${enh.warmth}" />
            </div>
          </div>

          <div class="pop-section">
            <div class="pop-row pop-section-head">
              <span class="pop-section-title">触控热区</span>
              <button type="button" class="pop-enhance-reset" id="aa-shortcuts-btn" title="查看外接键盘与蓝牙翻页器快捷键 (?)">快捷键 ?</button>
            </div>
            <div class="segmented pop-seg-full" id="aa-tapzone-seg">
              ${TAP_ZONE_PRESETS.map((preset) => `
                <button type="button" class="segmented-item ${session.tapZonePreset === preset.id ? 'active' : ''}" data-tap-zone="${preset.id}">${esc(preset.label)}</button>
              `).join('')}
            </div>
            <div class="pop-desc">
              ${esc((TAP_ZONE_PRESETS.find((item) => item.id === session.tapZonePreset) || TAP_ZONE_PRESETS[0]).desc)}
            </div>
          </div>
        </div>
      </details>

      <div class="pop-row pop-footer">
        <button type="button" class="btn btn-secondary btn-sm" id="aa-reset-btn">
          ${iconHtml('restore', 'icon-sm')}<span>恢复默认</span>
        </button>
        <button type="button" class="btn btn-primary btn-sm" id="aa-done-btn">完成</button>
      </div>
    </div>
  `;

  const pop = host.querySelector('.reader-popover');
  pop?.querySelectorAll('.pop-slider').forEach((el) => syncRangeFill(el));
  pop?.querySelector('#aa-advanced-details')?.addEventListener('toggle', (e) => {
    session.aaAdvancedOpen = Boolean(e.currentTarget?.open);
  });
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
      : '<span class="pop-status-quiet">原画未修饰</span>';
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
      syncRangeFill(el);
      if (valEl) valEl.textContent = `${nextVal}%`;
      commitEnhance({ [key]: nextVal }, { rerenderPop: false });
    });
    el.addEventListener('change', () => {
      syncRangeFill(el);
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
      haptic('light');
      commitProPrefs({ doublePageGutter: btn.dataset.gutter }, { rerenderStage: true });
    });
  });
  pop?.querySelector('#aa-prefetch-next')?.addEventListener('change', (e) => {
    commitProPrefs({ prefetchNext: e.target.checked }, { rerenderPop: false });
    refreshChapterPrefetch(session);
  });
  pop?.querySelector('#aa-splitwide-chk')?.addEventListener('change', (e) => {
    session.splitHalf = e.target.checked ? 'first' : null;
    session.fullSpreadBypassPage = null;
    commitProPrefs({ splitWideSpreads: e.target.checked }, { rerenderStage: true });
  });
  pop?.querySelector('#aa-wt-width')?.addEventListener('input', (e) => {
    const val = Number(e.target.value);
    syncRangeFill(e.target);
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
    syncRangeFill(e.target);
    const valEl = pop.querySelector('#aa-sharpen-val');
    if (valEl) valEl.textContent = `${val}%`;
    commitProPrefs({ sharpen: val }, { rerenderStage: false, rerenderPop: false });
  });
  pop?.querySelectorAll('#aa-optical-preset-seg [data-optical-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const kind = btn.dataset.opticalPreset;
      haptic('light');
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
      haptic('light');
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

function setToolsVisible(root, visible) {
  const tools = root.querySelector('#reader-tools');
  if (!tools) return;
  tools.hidden = !visible;
  root.querySelector('[data-rd="tools"]')?.setAttribute('aria-expanded', String(visible));
}

function openNavigation(session, root, tab) {
  if (session.destroyed || !canDisplayDownload(session)) return;
  session.autoRead?.pause('navigation');
  session.aaOpen = false;
  renderAaPopover(session, root);
  setToolsVisible(root, false);
  openReaderNavigation(session, {
    tab, visible: getVisiblePages(session),
    jump: (page, from) => jumpToPage(session, root, page, { recordJumpBackFrom: from, fromNavigation: true }),
    chapter: delta => switchChapter(session, delta),
    saved: () => showBookmarkRibbon(session, root),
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
  const frogSkin = typeof isMilkFrogSkin === 'function' && isMilkFrogSkin();
  ribbon.className = frogSkin ? 'reader-bookmark-ribbon is-frog-ribbon' : 'reader-bookmark-ribbon';
  ribbon.setAttribute('aria-hidden', 'true');
  ribbon.innerHTML = frogSkin ? `<svg viewBox="0 0 28 42" width="28" height="42" aria-hidden="true">
    <path d="M1 0h26v40l-13-8.5L1 40V0z" fill="currentColor"/>
    <circle cx="14" cy="18" r="8.2" fill="#FFCA41"/>
    <circle cx="10.8" cy="15.8" r="2.2" fill="#80AF5F"/><circle cx="10.8" cy="15.8" r="1.2" fill="#101416"/>
    <circle cx="17.2" cy="15.8" r="2.2" fill="#80AF5F"/><circle cx="17.2" cy="15.8" r="1.2" fill="#101416"/>
    <path d="M11.6 19.6Q14 20.6 16.4 19.6" stroke="#191A18" stroke-width="1.2" stroke-linecap="round" fill="none"/>
  </svg>` : `<svg viewBox="0 0 22 34" width="22" height="34" aria-hidden="true">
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
  const frogSkin = typeof isMilkFrogSkin === 'function' && isMilkFrogSkin();
  const layer = document.createElement('div');
  layer.className = 'reader-complete-layer';
  layer.setAttribute('role', 'status');
  layer.setAttribute('aria-label', '本册已读完');
  const sealInner = frogSkin ? `
      <div class="reader-complete-seal is-frog-seal" aria-hidden="true">
        <svg class="frog-seal-ring" viewBox="0 0 120 120" width="118" height="118">
          <defs>
            <filter id="seal-rough" x="-20%" y="-20%" width="140%" height="140%">
              <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" result="noise"/>
              <feDisplacementMap in="SourceGraphic" in2="noise" scale="2.6"/>
            </filter>
          </defs>
          <g filter="url(#seal-rough)">
            <circle cx="60" cy="60" r="54" fill="none" stroke="currentColor" stroke-width="4.2" opacity="0.9"/>
            <circle cx="60" cy="60" r="46" fill="none" stroke="currentColor" stroke-width="1.4" opacity="0.48"/>
          </g>
        </svg>
        <div class="frog-seal-face is-convulse" id="frog-seal-face">${typeof milkFrogMark === 'function' ? milkFrogMark('laughing') : ''}</div>
        <span class="frog-seal-tag">读完</span>
      </div>
  ` : `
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
        <span class="reader-complete-seal-frog">${typeof milkFrogMark === 'function' ? milkFrogMark('celebrating') : ''}</span>
      </div>
  `;
  layer.innerHTML = `
    <div class="reader-complete-glow" aria-hidden="true"></div>
    <div class="reader-complete-stack">
      ${sealInner}
      <div class="reader-complete-caption">${esc(session.chapterTitle || session.title || '本册')} · 读完啦</div>
      <div class="reader-complete-pills">
        ${nextCh ? `<button type="button" class="reader-complete-pill is-primary" data-celebrate="next"><span>下一卷</span>${iconHtml('chevron-right', 'icon-sm')}</button>` : ''}
        <button type="button" class="reader-complete-pill" data-celebrate="note"><span>写句读后感</span></button>
        <button type="button" class="reader-complete-pill" data-celebrate="library"><span>${session.migrationId ? '返回迁入书架' : '回到书库'}</span></button>
      </div>
    </div>
  `;
  root.appendChild(layer);

  if (!reduced) {
    haptic('success');
    const seal = layer.querySelector('.reader-complete-seal');
    const sealColors = frogSkin
      ? ['#FFCA41', '#80AF5F', '#F76051', '#FFF0BE']
      : ['#E8B94A', '#D9644A', '#F5D98B', '#C74B36'];
    setTimeout(() => {
      if (seal?.isConnected) {
        burstParticles(seal, {
          count: frogSkin ? 16 : 12,
          colors: sealColors,
          spread: 48,
          duration: 900,
          shape: 'dot',
        });
      }
    }, 360);
    // 奶蛙皮肤专属：狂笑 0.9s 后 0.05s 秒开战斗脸定格
    if (frogSkin) {
      setTimeout(() => {
        const face = layer.querySelector('#frog-seal-face');
        if (face?.isConnected && typeof milkFrogMark === 'function') {
          face.classList.remove('is-convulse');
          face.innerHTML = milkFrogMark('serious');
          face.classList.add('is-battle-snap');
        }
      }, 920);
    }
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
        closeReader().then(() => session.migrationId ? openMigrationLibrary(session.actions) : navigate('library'));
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

function bindGlobalListeners(session, root) {
  if (session.online) {
    // 点击、键盘、滚轮和拖进度条均优先于先前发出的换源/切章请求。
    const interrupt = event => {
      if (event.target?.closest?.('[data-reader-preview]')) return;
      cancelNavigation(session);
    };
    const events = ['pointerdown', 'keydown', 'wheel', 'input', 'pagehide'];
    for (const type of events) window.addEventListener(type, interrupt, true);
    session.cleanups.push(() => {
      for (const type of events) window.removeEventListener(type, interrupt, true);
    });
  }
  const onKeyDown = (e) => {
    if (session.destroyed) return;
    // 若模态框已打开（排除正在退场消散中的 .is-closing），让模态框自己的 Escape 处理
    const modalRoot = document.getElementById('modal-root');
    if (modalRoot && modalRoot.querySelector(':scope > :not(.is-closing)')) return;

    const tag = (e.target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable) {
      return;
    }

    handleReaderKeyDown(e, {
      isRtl: session.prefs.direction === 'rtl',
      online: session.online,
      onEscape: () => {
        if (root.querySelector('#reader-tools:not([hidden])')) {
          setToolsVisible(root, false);
        } else if (session.loupe?.isArmed()) {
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
      openThumbs: () => openNavigation(session, root, 'pages'),
      cycleTranslate: () => session.translator?.cycleMode(),
      openBookmarks: () => openNavigation(session, root, 'bookmarks'),
    });
  };

  // 旋转与 iPad 分屏切换监听：条漫按页内锚点精确恢复(E05)，双页自动模式重新计算单/双页
  let lastWidth = window.innerWidth;
  let lastHeight = window.innerHeight;
  const onResize = () => {
    if (session.destroyed) return;
    if (session.resizeTimer) clearTimeout(session.resizeTimer);
    session.resizeTimer = setTimeout(() => {
      if (session.destroyed) return;
      // Read at consumption time: a user may scroll/jump during the resize.
      const anchorPage = session.currentPage;
      const anchorFraction = session.pageFraction;
      const wChanged = Math.abs(window.innerWidth - lastWidth) > 20;
      const hChanged = Math.abs(window.innerHeight - lastHeight) > 20;
      if (!wChanged && !hChanged) return;
      lastWidth = window.innerWidth;
      lastHeight = window.innerHeight;
      syncTopbarHeight(root);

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
    session.pageHidden = true;
    refreshChapterPrefetch(session);
    session.autoRead?.pause('hidden');
    persistProgressNow(session);
  };
  const onPageShow = () => {
    session.pageHidden = false;
    refreshChapterPrefetch(session);
    if (session.migrationId) scheduleSaveProgress(session);
  };

  const onVisibilityChange = () => {
    refreshChapterPrefetch(session);
    if (document.visibilityState === 'hidden') {
      if (session.online) cancelNavigation(session);
      session.autoRead?.pause('hidden');
      if (session.migrationId) persistProgressNow(session);
    } else if (session.migrationId) {
      scheduleSaveProgress(session);
    }
  };

  const onWheel = () => {
    if (session.autoRead?.isRunning()) {
      session.autoRead.notifyUserInteraction('user');
    }
  };

  const onVolumePage = (e) => {
    if (session.destroyed) return;
    const modalRoot = document.getElementById('modal-root');
    if (modalRoot && modalRoot.querySelector(':scope > :not(.is-closing)')) return;
    if (document.querySelector('dialog.sumi-pop[open], .cmd-palette-overlay[role="dialog"]')) return;
    handleReaderVolumePage(e, {
      stepPage: (delta) => stepPage(session, root, delta),
    });
  };

  const stageEl = root.querySelector('#reader-stage');
  document.addEventListener('keydown', onKeyDown);
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('sumi-volume-page', onVolumePage);
  window.addEventListener('resize', onResize);
  window.addEventListener('orientationchange', onResize);
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', onPageShow);
  stageEl?.addEventListener('wheel', onWheel, { passive: true });

  session.cleanups.push(() => {
    document.removeEventListener('keydown', onKeyDown);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('sumi-volume-page', onVolumePage);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('orientationchange', onResize);
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('pageshow', onPageShow);
    stageEl?.removeEventListener('wheel', onWheel);
  });
}
