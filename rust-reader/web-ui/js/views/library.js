/* ==========================================================================
   页间 v6 · 书库视图（Apple Books 级静谧陈列，彻底零物理书脊）
   - 继续阅读 Hero 卡（仅存在已读记录时展示）
   - 网格 / 列表切换、分类胶囊、本地搜索（IME 防护）、排序
   - 一键导入 / 拖拽导入 CBZ/CBR/CBT/ZIP
   - 批量选择：移动分类 / 标已读 / 软删
   - 回收站抽屉：一键恢复 / 彻底删除
   - 空书库 Apple Books 风格新手引导
   ========================================================================== */

import { api } from '../api.js';
import { bridge } from '../bridge.js';
import { iconHtml } from '../icons.js';
import {
  store,
  navigate,
  setLibraryViewMode,
  setLibrarySort,
  openModal,
  closeModal,
  showToast,
  esc,
  bookProgressPercent,
  formatRelativeTime,
} from '../state.js';
import {
  getSeriesGroupingEnabled,
  setSeriesGroupingEnabled,
  groupBooksIntoSeries,
  openSeriesModal,
  renderFlowBadgeHtml,
  openReadingFlowModal,
} from './library-flow.js';
import {
  getVaultBookIds,
  isBookInVault,
  hasVaultPin,
  isVaultUnlocked,
  isVaultViewActive,
  setVaultViewActive,
  lockVault,
  addBooksToVault,
  removeBooksFromVault,
  openVaultPinModal,
  openBookQuickMenuModal,
} from './library-vault.js';
import {
  renderMomentsEntryPillHtml,
  openMomentsGalleryModal,
} from './library-moments.js';
import {
  prefersReducedMotion,
  haptic,
  burstParticles,
  staggerIn,
  enhanceSegmented,
} from '../motion.js';
import { extractCoverAmbient, applyAmbientGlow } from '../ambient.js';
import { hydrateCoverFitAdaptive } from '../cover-fit.js';

/* ── v7.5 · U8 心形迸发：弹簧跳动 + 粒子 + 中触觉（取消收藏仅回落变色 + 轻触觉） ── */
export function playHeartBurst(btn) {
  if (!btn) return;
  if (!prefersReducedMotion()) {
    const iconWrap = btn.querySelector('.icon') || btn;
    iconWrap.classList.remove('heart-pop');
    void iconWrap.offsetWidth;
    iconWrap.classList.add('heart-pop');
    burstParticles(btn, { count: 10, shape: 'dot', spread: 34, duration: 560 });
  }
  // v8.0：收藏爆破是情感高峰节点，medium 级才配得上粒子绽放
  haptic('medium');
}

/* ── v7.5 · U7 封面主色提取（32×32 canvas 缩小采样 + URL 级缓存 + 失败静默） ── */
const coverAccentCache = new Map();
const coverAccentPending = new Set();

function extractCoverAccentRgb(img) {
  try {
    const c = document.createElement('canvas');
    c.width = 32;
    c.height = 32;
    const ctx2d = c.getContext('2d', { willReadFrequently: true });
    if (!ctx2d) return null;
    ctx2d.drawImage(img, 0, 0, 32, 32);
    const data = ctx2d.getImageData(0, 0, 32, 32).data;
    let rSum = 0; let gSum = 0; let bSum = 0; let wSum = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i]; const g = data[i + 1]; const b = data[i + 2];
      const max = Math.max(r, g, b); const min = Math.min(r, g, b);
      const sat = max === 0 ? 0 : (max - min) / max;
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      if (lum < 25 || lum > 235) continue;
      const weight = 0.25 + sat * 1.4;
      rSum += r * weight; gSum += g * weight; bSum += b * weight; wSum += weight;
    }
    if (wSum <= 0) return null;
    const mix = (v) => Math.round(v * 0.68 + 128 * 0.32);
    return `${mix(rSum / wSum)}, ${mix(gSum / wSum)}, ${mix(bSum / wSum)}`;
  } catch {
    return null; // 跨域污染等失败静默
  }
}

function applyCoverAccent(cardEl, rgb) {
  if (!cardEl || !rgb) return;
  cardEl.style.setProperty('--cover-accent-rgb', rgb);
  cardEl.classList.add('has-cover-accent');
}

/** 扫描容器内书卡封面图，已加载的立即取色，未加载的挂一次性 load 监听 */
function hydrateCoverAccents(container) {
  container.querySelectorAll('.book-card .book-cover img').forEach((img) => {
    const card = img.closest('.book-card');
    if (!card || card.classList.contains('has-cover-accent')) return;
    const url = img.currentSrc || img.src;
    if (!url) return;
    const apply = () => {
      const cached = coverAccentCache.get(url);
      if (cached) {
        applyCoverAccent(card, cached);
        return;
      }
      if (!img.complete || img.naturalWidth < 8) return;
      if (coverAccentPending.has(url)) return;
      coverAccentPending.add(url);
      const rgb = extractCoverAccentRgb(img);
      coverAccentPending.delete(url);
      if (rgb) {
        coverAccentCache.set(url, rgb);
        applyCoverAccent(card, rgb);
      }
    };
    const cached = coverAccentCache.get(url);
    if (cached) {
      applyCoverAccent(card, cached);
    } else if (img.complete && img.naturalWidth >= 8) {
      apply();
    } else {
      img.addEventListener('load', apply, { once: true });
    }
  });
}

/* ── v8.0 · P0-3 继续阅读大卡氛围漫射 ─────────────────────────────────────
   ambient.js 统一取色管线（亮度感知衰减）：替换掉旧的整图 blur 漫射层，
   当前正在读的书有自己柔和的氛围气质，白封面/黑白封面绝不泛光洗屏。 */
function hydrateHeroAmbient(container) {
  const hero = container.querySelector('.hero-resume');
  if (!hero) return;
  const img = hero.querySelector('.hero-cover img');
  if (!img) return;
  extractCoverAmbient(img).then((palette) => {
    if (!hero.isConnected) return;
    applyAmbientGlow(hero, palette);
  }).catch(() => { /* 静默 */ });
}

/* ── v8.0 · P1-1 / P1-4 问候头/继续阅读滚动收起 ────────────────────────────
   滞回防抖：滚动超过 72px 才收起、回到 24px 以内才展开——临界区间绝不反复横跳。
   零坍塌占位：收起瞬间由紧邻兄弟 .hero-collapse-spacer 同步补齐 ΔH（展开流高 - 收起流高），
   配合容器 overflow-anchor: none，保证文档总高度纹丝不动，彻底根治 Scroll Anchoring 回弹。 */
const HERO_COLLAPSE_ENTER = 72;
const HERO_COLLAPSE_EXIT = 24;

let heroCollapseCleanup = null;

function bindHeroCollapse(container) {
  // 先清掉上一张 hero 的监听——重渲染/路由往返绝不累积监听器
  if (typeof heroCollapseCleanup === 'function') {
    try { heroCollapseCleanup(); } catch { /* ignore */ }
    heroCollapseCleanup = null;
  }
  const hero = container.querySelector('.hero-resume');
  if (!hero) return;
  const spacer = container.querySelector('.hero-collapse-spacer');
  // 主内容区的真实滚动容器是 window（.main-viewport 无 overflow）——
  // 同时兼容个别内层滚动的未来形态：双通道监听，取两者较大滚动值
  const viewport = document.getElementById('main-viewport');

  const measureFlowHeight = (el) => {
    const cs = window.getComputedStyle(el);
    const mb = parseFloat(cs.marginBottom) || 0;
    return Math.max(0, el.offsetHeight + mb);
  };

  let expandedFlowH = hero.classList.contains('is-collapsed') ? 0 : measureFlowHeight(hero);
  let ticking = false;
  const readScrollY = () => Math.max(window.scrollY || 0, viewport?.scrollTop || 0);

  const setCollapsed = (next) => {
    const currently = hero.classList.contains('is-collapsed');
    if (next === currently) return;
    if (next) {
      expandedFlowH = measureFlowHeight(hero) || expandedFlowH;
      hero.classList.add('is-collapsed');
      const collapsedFlowH = measureFlowHeight(hero);
      const deltaH = Math.max(0, Math.round(expandedFlowH - collapsedFlowH));
      if (spacer) spacer.style.height = `${deltaH}px`;
    } else {
      hero.classList.remove('is-collapsed');
      if (spacer) spacer.style.height = '0px';
      expandedFlowH = measureFlowHeight(hero);
    }
  };

  const update = () => {
    ticking = false;
    if (!hero.isConnected) return;
    const y = readScrollY();
    if (!hero.classList.contains('is-collapsed') && y > HERO_COLLAPSE_ENTER) {
      setCollapsed(true);
    } else if (hero.classList.contains('is-collapsed') && y < HERO_COLLAPSE_EXIT) {
      setCollapsed(false);
    }
  };
  const onScroll = () => {
    if (!ticking) {
      ticking = true;
      requestAnimationFrame(update);
    }
  };
  const onResize = () => {
    if (!hero.isConnected) return;
    if (!hero.classList.contains('is-collapsed')) {
      expandedFlowH = measureFlowHeight(hero);
    }
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  viewport?.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onResize, { passive: true });
  heroCollapseCleanup = () => {
    window.removeEventListener('scroll', onScroll);
    viewport?.removeEventListener('scroll', onScroll);
    window.removeEventListener('resize', onResize);
  };
  update();
}

/* ── v7.5 · U6 时间感知问候（纯前端本地时段） ── */
function greetingByLocalTime(date = new Date()) {
  const h = date.getHours();
  if (h < 6) return '夜深了';
  if (h < 12) return '早安';
  if (h < 18) return '午后正好';
  return '晚上好';
}

/** 有温度的情境副标题：在读进度优先，退化为藏书本数与诗意通用句 */
function buildLibrarySubtitle(books, trashCount) {
  const total = books.length;
  let text;
  const reading = books
    .filter((b) => (Number(b.current_page) > 0 || Boolean(b.last_read_at)) && !b.completed && bookProgressPercent(b) < 99)
    .sort((a, b) => (Number(b.last_read_at) || 0) - (Number(a.last_read_at) || 0))[0];
  if (reading) {
    const pageCount = Number(reading.page_count) || 0;
    if (pageCount > 0) {
      const left = Math.max(0, pageCount - (Number(reading.current_page) || 0) - 1);
      text = left > 0
        ? `《${reading.title}》还差 ${left} 页读完 · 共 ${total} 本`
        : `《${reading.title}》马上就读完了 · 共 ${total} 本`;
    } else {
      text = `《${reading.title}》读到一半了 · 共 ${total} 本`;
    }
  } else if (total > 0) {
    text = `书架上有 ${total} 本藏书，挑一本翻开吧`;
  } else {
    text = '今天想读点什么？';
  }
  return { text, trashCount: Number(trashCount) || 0 };
}

let searchDebounce = null;
let isComposing = false;
let currentSeriesMap = new Map();
let currentDuplicateGroups = [];

const SMART_COLLECTION_STORAGE_KEY = 'yejian_v6_smart_collection';
const SMART_COLLECTIONS = [
  { id: 'all', label: '全部' },
  { id: 'reading', label: '在读中' },
  { id: 'unread', label: '未开始' },
  { id: 'completed', label: '已完结' },
  { id: 'local', label: '本地归档' },
];
const VALID_SMART_COLLECTION_IDS = new Set(SMART_COLLECTIONS.map((c) => c.id));

function loadSmartCollectionSession() {
  try {
    const saved = sessionStorage.getItem(SMART_COLLECTION_STORAGE_KEY);
    if (saved && VALID_SMART_COLLECTION_IDS.has(saved)) return saved;
  } catch {
    // ignore
  }
  return 'all';
}

let activeSmartCollection = loadSmartCollectionSession();

function setActiveSmartCollection(id) {
  const next = VALID_SMART_COLLECTION_IDS.has(id) ? id : 'all';
  activeSmartCollection = next;
  try {
    sessionStorage.setItem(SMART_COLLECTION_STORAGE_KEY, next);
  } catch {
    // ignore
  }
}

function isBookCompleted(book) {
  return Boolean(book?.completed) || bookProgressPercent(book) >= 99;
}

function isBookReading(book) {
  if (isBookCompleted(book)) return false;
  return bookProgressPercent(book) > 0 || Number(book?.current_page) > 0 || Boolean(book?.last_read_at);
}

function isBookUnread(book) {
  return !isBookCompleted(book) && !isBookReading(book);
}

function isBookLocal(book) {
  const src = String(book?.source_id || book?.source || '').trim().toLowerCase();
  const eco = String(book?.ecosystem || '').trim().toLowerCase();
  if (src && src !== 'local' && src !== 'archive' && src !== 'file') return false;
  if (eco && eco !== 'local' && eco !== 'archive') return false;
  return true;
}

function matchSmartCollection(book, collectionId) {
  switch (collectionId) {
    case 'reading': return isBookReading(book);
    case 'unread': return isBookUnread(book);
    case 'completed': return isBookCompleted(book);
    case 'local': return isBookLocal(book);
    default: return true;
  }
}

function computeSmartCollectionCounts(books) {
  const counts = { all: books.length, reading: 0, unread: 0, completed: 0, local: 0 };
  for (const book of books) {
    if (isBookCompleted(book)) counts.completed += 1;
    else if (isBookReading(book)) counts.reading += 1;
    else counts.unread += 1;
    if (isBookLocal(book)) counts.local += 1;
  }
  return counts;
}

function renderSmartCollectionsBar(counts, activeId) {
  return `
    <div class="smart-collections-bar" role="tablist" aria-label="智能动态书单">
      ${SMART_COLLECTIONS.map((item) => {
        const isActive = item.id === activeId;
        const count = counts[item.id] ?? 0;
        return `
          <button type="button"
                  class="smart-collection-pill ${isActive ? 'is-active' : ''}"
                  role="tab"
                  aria-selected="${isActive}"
                  aria-pressed="${isActive}"
                  data-smart-collection="${esc(item.id)}">
            <span class="smart-collection-label">${esc(item.label)}</span>
            <span class="smart-collection-count">${count}</span>
          </button>
        `;
      }).join('')}
    </div>
  `;
}

export async function refreshLibraryData() {
  const data = await api.getLibrary({
    q: store.libraryQuery,
    category: store.libraryCategory,
    sort: store.librarySort,
    includeTrash: false,
  });
  store.books = Array.isArray(data?.books) ? data.books : [];
  store.categories = Array.isArray(data?.categories) ? data.categories : [];
  store.trashCount = Number(data?.trash_count) || 0;
  return data;
}

function pickHeroBook(books) {
  const readBooks = books.filter((b) => Boolean(b.last_read_at) || Number(b.current_page) > 0);
  if (!readBooks.length) return null;
  return [...readBooks].sort((a, b) => (Number(b.last_read_at) || 0) - (Number(a.last_read_at) || 0))[0];
}

function renderCover(book, extraInner = '') {
  const url = api.coverUrl(book.id, book.cover_url);
  return `
    <div class="book-cover">
      <img src="${esc(url)}" alt="${esc(book.title)}" loading="lazy"
           onerror="this.style.display='none';this.nextElementSibling.hidden=false;" />
      <div class="book-cover-fallback" hidden>${esc(book.title)}</div>
      ${extraInner}
    </div>
  `;
}

function renderHeroCard(book) {
  if (!book) return '';
  const pct = bookProgressPercent(book);
  const pageText = book.page_count
    ? `第 ${(Number(book.current_page) || 0) + 1} / ${book.page_count} 页 · ${pct}%`
    : `${pct}%`;
  const lastRead = book.last_read_at ? `上次阅读 ${formatRelativeTime(book.last_read_at)}` : '正在阅读';

  return `
    <article class="hero-resume" data-hero-open="${esc(book.id)}" tabindex="0" role="button" aria-label="继续阅读 ${esc(book.title)}">
      <div class="hero-cover">${renderCover(book)}</div>
      <div class="hero-meta">
        <div class="hero-kicker">继续阅读</div>
        <h2 class="hero-title">${esc(book.title)}</h2>
        <div class="hero-sub">${esc(book.author || '本地藏书')} · ${esc(lastRead)}</div>
        <div class="hero-progress-wrap">
          <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
          <span class="hero-progress-text">${esc(pageText)}</span>
        </div>
      </div>
      <div class="hero-actions">
        <button type="button" class="btn btn-primary" data-action="hero-read" data-book-id="${esc(book.id)}">
          ${iconHtml('book-open', 'icon-sm')}<span>继续阅读</span>
        </button>
        <button type="button" class="btn btn-secondary btn-sm" data-action="hero-detail" data-book-id="${esc(book.id)}">
          <span>作品详情</span>
        </button>
      </div>
    </article>
  `;
}

/* ── v7.5 · U13c 编辑感手绘 SVG 插画（inline 零外部资源，线条+淡彩） ── */
function renderEmptyArt(kind) {
  if (kind === 'vault') {
    // 一本系缎带的闭合的书
    return `
      <div class="library-empty-art" aria-hidden="true">
        <svg viewBox="0 0 212 150">
          <path class="art-line art-tint-paper" d="M52 34 Q50 28 58 27 L152 22 Q162 21 162 31 L160 108 Q160 116 151 117 L58 122 Q50 122 50 114 Z" stroke-width="1.6"/>
          <path class="art-line" d="M58 27 L152 22 Q162 21 162 31 L160 108 Q160 116 151 117 L58 122 Q50 122 50 114 L52 34 Q52 28 58 27 Z"/>
          <path class="art-line art-tint-soft" d="M58 33 L150 28 Q156 28 156 34 L154 104 Q154 110 148 110 L60 115 Q56 115 56 110 L57 38 Q57 34 58 33 Z" stroke="none"/>
          <path class="art-line" d="M62 30 L60 118" opacity="0.5"/>
          <path class="art-line art-tint-accent" d="M104 25 L106 113 L112 104 L117 112 L115 24 Z" stroke="none"/>
          <path class="art-line" d="M104 25 L106 113 L112 104 L117 112 L115 24" opacity="0.65"/>
          <path class="art-line" d="M88 60 q12 8 30 -2" opacity="0.55"/>
          <path class="art-line" d="M90 76 q10 6 26 -2" opacity="0.4"/>
          <path class="art-line" d="M40 128 q34 -6 66 -3" opacity="0.3"/>
          <path class="art-line" d="M120 127 q26 -4 50 -1" opacity="0.3"/>
        </svg>
      </div>
    `;
  }
  if (kind === 'search') {
    // 放大镜 + 飘散的省略号
    return `
      <div class="library-empty-art" aria-hidden="true">
        <svg viewBox="0 0 212 150">
          <circle class="art-line art-tint-soft" cx="98" cy="66" r="38" stroke-width="1.6"/>
          <circle class="art-line" cx="98" cy="66" r="38"/>
          <path class="art-line" d="M125 93 L152 120" stroke-width="3.2"/>
          <circle cx="82" cy="60" r="3.2" fill="currentColor" opacity="0.5"/>
          <circle cx="98" cy="62" r="3.2" fill="currentColor" opacity="0.35"/>
          <circle cx="114" cy="60" r="3.2" fill="currentColor" opacity="0.22"/>
          <circle class="art-line" cx="48" cy="34" r="2" opacity="0.35"/>
          <circle class="art-line" cx="36" cy="52" r="1.6" opacity="0.25"/>
          <circle class="art-line" cx="164" cy="40" r="2" opacity="0.3"/>
          <circle class="art-line" cx="176" cy="58" r="1.5" opacity="0.2"/>
          <path class="art-line" d="M60 128 q40 -7 92 -4" opacity="0.3"/>
        </svg>
      </div>
    `;
  }
  // 一本摊开的书 + 飘落的书签/叶子
  return `
    <div class="library-empty-art" aria-hidden="true">
      <svg viewBox="0 0 212 150">
        <path class="art-line art-tint-paper" d="M106 118 Q80 104 48 108 L46 60 Q78 56 106 70 Q134 56 166 60 L164 108 Q132 104 106 118 Z" stroke-width="1.6"/>
        <path class="art-line" d="M106 118 Q80 104 48 108 L46 60 Q78 56 106 70 Q134 56 166 60 L164 108 Q132 104 106 118 Z"/>
        <path class="art-line" d="M106 70 L106 118" opacity="0.6"/>
        <path class="art-line" d="M58 72 q20 -5 38 2" opacity="0.4"/>
        <path class="art-line" d="M58 84 q20 -5 38 2" opacity="0.32"/>
        <path class="art-line" d="M58 96 q20 -5 38 2" opacity="0.25"/>
        <path class="art-line" d="M116 72 q20 -5 38 2" opacity="0.4"/>
        <path class="art-line" d="M116 84 q20 -5 38 2" opacity="0.32"/>
        <path class="art-line art-tint-warm" d="M136 24 q10 6 5 18 q-12 -4 -5 -18 Z" stroke="none"/>
        <path class="art-line" d="M136 24 q10 6 5 18 q-12 -4 -5 -18 Z" opacity="0.7"/>
        <path class="art-line art-tint-warm" d="M72 18 q9 5 4 15 q-10 -3 -4 -15 Z" stroke="none" opacity="0.8"/>
        <path class="art-line" d="M72 18 q9 5 4 15 q-10 -3 -4 -15 Z" opacity="0.45"/>
        <path class="art-line" d="M52 132 q50 -8 108 -2" opacity="0.3"/>
      </svg>
    </div>
  `;
}

function renderEmptyState(hasFilter, vaultMode = false) {
  if (vaultMode) {
    return `
      <div class="empty-state">
        ${renderEmptyArt('vault')}
        <h2 class="empty-title">书房里还静悄悄的</h2>
        <p class="empty-desc">在主书库点开作品封面的「···」，或用「多选」批量移入，它们就会安心住进来，未解锁时彻底隐身。</p>
        <div class="empty-actions">
          <button type="button" class="btn btn-primary" data-action="vault-exit-view">返回主书库</button>
          <button type="button" class="btn btn-secondary" data-action="vault-lock">立即上锁</button>
        </div>
      </div>
    `;
  }
  if (hasFilter) {
    return `
      <div class="empty-state">
        ${renderEmptyArt('search')}
        <h2 class="empty-title">这本书好像不在架上</h2>
        <p class="empty-desc">换个关键词试试，或者回到「全部」，看看书架上的所有藏书。</p>
        <div class="empty-actions">
          <button type="button" class="btn btn-primary" data-action="reset-filter">显示全部藏书</button>
        </div>
      </div>
    `;
  }
  return `
    <div class="empty-state">
      ${renderEmptyArt('library')}
      <h2 class="empty-title">书架还空着，等第一本住进来</h2>
      <p class="empty-desc">导入电脑里的漫画文件，或去探索页搜搜看，把喜欢的漫画带回家。</p>
      <div class="empty-actions">
        <button type="button" class="btn btn-primary" data-action="import-local">
          ${iconHtml('upload', 'icon-sm')}<span>导入本地漫画</span>
        </button>
        <button type="button" class="btn btn-secondary" data-action="goto-discover">
          ${iconHtml('compass', 'icon-sm')}<span>去探索页逛逛</span>
        </button>
      </div>
    </div>
  `;
}

function renderBookGrid(items) {
  const selecting = store.librarySelectionMode;
  return `
    <div class="book-grid" role="list">
      ${items.map((item) => {
        if (item.kind === 'series') {
          const pct = item.progressPercent;
          const badgeHtml = `<span class="book-cover-badge is-series-count ${item.allCompleted ? 'is-done' : ''}">共 ${item.volumeCount} 卷</span>`;
          const progressBar = pct > 0
            ? `<div class="book-cover-progress"><div class="book-cover-progress-fill ${pct >= 90 ? 'is-near-done' : ''}" style="width:${pct}%"></div></div>`
            : '';
          const metaRight = item.allCompleted
            ? '全部已读'
            : (pct > 0 ? `整体 ${pct}%` : `${item.volumeCount} 卷`);
          return `
            <article class="book-card is-series" role="listitem"
                     data-series-card="${esc(item.id)}" tabindex="0" aria-label="${esc(item.title)}，共 ${item.volumeCount} 卷">
              <div class="series-cover-stack">
                ${renderCover(item.coverBook, `${badgeHtml}${progressBar}`)}
              </div>
              <div class="book-card-title">${esc(item.title)}</div>
              <div class="book-card-meta">
                <span class="book-card-author">${esc(item.author || item.category || '系列合集')}</span>
                <span class="book-card-pages">${esc(metaRight)}</span>
              </div>
            </article>
          `;
        }

        const book = item.book;
        const selected = store.selectedBookIds.has(book.id);
        const pct = bookProgressPercent(book);
        const badgeHtml = book.completed
          ? `<span class="book-cover-badge is-done">已读完</span>`
          : (pct > 0 ? `<span class="book-cover-badge">${pct}%</span>` : '');
        const selectDot = selecting
          ? `<span class="book-select-dot" aria-hidden="true">${selected ? iconHtml('check', 'icon-sm') : ''}</span>`
          : '';
        const progressBar = pct > 0 && !book.completed
          ? `<div class="book-cover-progress"><div class="book-cover-progress-fill ${pct >= 90 ? 'is-near-done' : ''}" style="width:${pct}%"></div></div>`
          : '';
        const pageMeta = book.page_count ? `${book.page_count} 页` : '';
        return `
          <article class="book-card ${selected ? 'is-selected' : ''}" role="listitem"
                   data-book-card="${esc(book.id)}" tabindex="0" aria-label="${esc(book.title)}">
            ${renderCover(book, `${selectDot}${badgeHtml}${progressBar}`)}
            <div class="book-card-head">
              <div class="book-card-title" title="${esc(book.title)}">${esc(book.title)}</div>
              ${!selecting ? `<button type="button" class="book-card-inline-menu" data-action="book-menu" data-book-id="${esc(book.id)}" aria-label="更多操作 ${esc(book.title)}" title="更多操作">${iconHtml('more', 'icon-sm')}</button>` : ''}
            </div>
            <div class="book-card-meta">
              <span class="book-card-author">${esc(book.author || book.category || '默认分类')}</span>
              <span class="book-card-pages">${esc(pageMeta)}</span>
            </div>
          </article>
        `;
      }).join('')}
    </div>
  `;
}

function renderBookList(items) {
  const selecting = store.librarySelectionMode;
  return `
    <div class="book-list" role="list">
      ${items.map((item) => {
        if (item.kind === 'series') {
          const statusText = item.allCompleted
            ? '全部已读完'
            : (item.progressPercent > 0 ? `整体进度 ${item.progressPercent}%` : '未开始');
          return `
            <div class="book-list-row is-series" role="listitem" data-series-card="${esc(item.id)}">
              <div class="book-list-thumb">${renderCover(item.coverBook)}</div>
              <div class="book-list-info">
                <div class="book-list-title">${esc(item.title)}</div>
                <div class="book-list-sub">系列合集 · 共 ${item.volumeCount} 卷 · ${esc(statusText)}</div>
              </div>
              <div class="book-list-right">
                <span class="badge badge-neutral">共 ${item.volumeCount} 卷</span>
                <span class="series-list-chevron" aria-hidden="true">${iconHtml('chevron-right', 'icon-sm')}</span>
              </div>
            </div>
          `;
        }

        const book = item.book;
        const selected = store.selectedBookIds.has(book.id);
        const pct = bookProgressPercent(book);
        const statusText = book.completed
          ? '已读完'
          : (pct > 0 ? `读至第 ${(Number(book.current_page) || 0) + 1}/${book.page_count} 页 (${pct}%)` : '未开始');
        return `
          <div class="book-list-row ${selected ? 'is-selected' : ''}" role="listitem" data-book-card="${esc(book.id)}">
            ${selecting ? `<span class="badge ${selected ? 'badge-accent' : 'badge-neutral'}">${selected ? '已选' : '选择'}</span>` : ''}
            <div class="book-list-thumb">${renderCover(book)}</div>
            <div class="book-list-info">
              <div class="book-list-title">${esc(book.title)}</div>
              <div class="book-list-sub">${esc(book.author || '未知作者')} · ${esc(book.category || '默认')} · ${esc(statusText)}</div>
            </div>
            <div class="book-list-right">
              ${book.favorite ? `<span class="badge badge-amber">收藏</span>` : ''}
              <button type="button" class="btn btn-secondary btn-sm" data-action="quick-read" data-book-id="${esc(book.id)}">阅读</button>
              <button type="button" class="icon-btn book-list-menu-btn" data-action="book-menu" data-book-id="${esc(book.id)}" aria-label="更多操作 ${esc(book.title)}" title="更多操作">${iconHtml('more', 'icon-sm')}</button>
            </div>
          </div>
        `;
      }).join('')}
    </div>
  `;
}

function openTrashDrawer(onChanged) {
  openModal({
    title: '回收站',
    sheet: true,
    bodyHtml: '<div id="trash-drawer-body"><div class="empty-desc">正在加载回收站…</div></div>',
    onMount: async (panel) => {
      const body = panel.querySelector('#trash-drawer-body');
      const loadTrash = async () => {
        try {
          const data = await api.getLibrary({ includeTrash: true });
          const all = Array.isArray(data?.books) ? data.books : [];
          const trashed = all.filter((b) => b.removed || b.deleted || b.in_trash || b.deleted_at);
          if (!trashed.length) {
            body.innerHTML = `
              <div class="empty-state" style="padding:32px 16px;">
                <div class="empty-icon">${iconHtml('trash')}</div>
                <div class="empty-title" style="font-size:17px;">回收站为空</div>
                <p class="empty-desc" style="margin-bottom:0;">软删除的漫画会安全暂存在这里，可随时无损恢复。</p>
              </div>
            `;
            return;
          }
          body.innerHTML = trashed.map((b) => `
            <div class="trash-item" data-trash-id="${esc(b.id)}">
              <div class="trash-item-info">
                <div class="trash-item-title">${esc(b.title)}</div>
                <div class="trash-item-sub">${esc(b.category || '默认')} · ${b.page_count || 0} 页</div>
              </div>
              <button type="button" class="btn btn-secondary btn-sm" data-trash-restore="${esc(b.id)}">
                ${iconHtml('restore', 'icon-sm')}<span>恢复</span>
              </button>
              <button type="button" class="btn btn-danger btn-sm" data-trash-perm="${esc(b.id)}">
                <span>彻底删除</span>
              </button>
            </div>
          `).join('');
        } catch (err) {
          body.innerHTML = `<div class="diag-card is-error"><div class="diag-copy"><p class="diag-msg">${esc(err.message)}</p></div></div>`;
        }
      };

      body.addEventListener('click', async (e) => {
        const restoreBtn = e.target.closest('[data-trash-restore]');
        if (restoreBtn) {
          const id = restoreBtn.getAttribute('data-trash-restore');
          restoreBtn.disabled = true;
          try {
            await api.restoreBook(id);
            haptic('light');
            showToast('已恢复至书库', 'success');
            await loadTrash();
            onChanged();
          } catch {
            restoreBtn.disabled = false;
          }
          return;
        }
        const permBtn = e.target.closest('[data-trash-perm]');
        if (permBtn) {
          const id = permBtn.getAttribute('data-trash-perm');
          if (!window.confirm('确认彻底删除此书？删除后将无法从回收站恢复。')) return;
          permBtn.disabled = true;
          try {
            await api.permanentDeleteBook(id);
            showToast('已彻底删除', 'info');
            await loadTrash();
            onChanged();
          } catch {
            permBtn.disabled = false;
          }
        }
      });

      await loadTrash();
    },
  });
}

function openBatchCategoryModal(ids, onDone) {
  const existing = store.categories.filter(Boolean);
  openModal({
    title: `移动 ${ids.length} 本漫画到分类`,
    bodyHtml: `
      <div class="field-group">
        <label class="field-label" for="batch-cat-input">输入新分类或选择已有分类</label>
        <input id="batch-cat-input" class="input" type="text" placeholder="例如：连载中 / 经典收藏 / 短篇" list="batch-cat-list" />
        <datalist id="batch-cat-list">
          ${existing.map((c) => `<option value="${esc(c)}"></option>`).join('')}
        </datalist>
      </div>
      ${existing.length ? `
        <div class="chip-row" style="margin-top:8px;">
          ${existing.map((c) => `<button type="button" class="chip" data-pick-cat="${esc(c)}">${esc(c)}</button>`).join('')}
        </div>
      ` : ''}
    `,
    footerHtml: `
      <button type="button" class="btn btn-secondary" data-modal-close>取消</button>
      <button type="button" class="btn btn-primary" id="batch-cat-confirm">确认移动</button>
    `,
    onMount: (panel, close) => {
      const input = panel.querySelector('#batch-cat-input');
      panel.addEventListener('click', (e) => {
        const chip = e.target.closest('[data-pick-cat]');
        if (chip) input.value = chip.getAttribute('data-pick-cat');
      });
      panel.querySelector('#batch-cat-confirm')?.addEventListener('click', async () => {
        const category = (input.value || '').trim();
        if (!category) {
          showToast('请输入目标分类名称', 'error');
          return;
        }
        for (const id of ids) {
          await api.patchBook(id, { category }, { silent: true });
        }
        close();
        showToast(`已将 ${ids.length} 本书移至「${category}」`, 'success');
        onDone();
      });
    },
  });
}

async function fetchTransferInfo() {
  if (typeof api.getTransferInfo === 'function') {
    return api.getTransferInfo();
  }
  const resp = await fetch('/api/system/transfer-info', {
    method: 'GET',
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  if (!resp.ok) {
    throw new Error(`获取传书信息失败 (HTTP ${resp.status})`);
  }
  return resp.json();
}

async function copyTextToClipboard(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    await navigator.clipboard.writeText(text);
    return;
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  document.body.removeChild(ta);
  if (!ok) throw new Error('复制失败');
}

function openWifiTransferModal() {
  openModal({
    title: 'Wi-Fi 无线传书',
    sheet: true,
    bodyHtml: `
      <div class="wifi-transfer-modal" id="wifi-transfer-body">
        <div class="wifi-transfer-loading">正在获取局域网传书地址与二维码…</div>
      </div>
    `,
    footerHtml: `
      <button type="button" class="btn btn-secondary" data-modal-close>关闭</button>
    `,
    onMount: async (panel) => {
      const body = panel.querySelector('#wifi-transfer-body');
      try {
        const info = await fetchTransferInfo();
        const url = String(info?.url || '');
        const ip = String(info?.ip || '127.0.0.1');
        const qrSvg = String(info?.qr_svg || '');
        const isLoopback = ip === '127.0.0.1' || ip === 'localhost';

        body.innerHTML = `
          <div class="wifi-qr-wrap">
            <div class="wifi-qr-card" aria-label="Wi-Fi 传书二维码">${qrSvg}</div>
          </div>
          <div class="wifi-url-section">
            <div class="wifi-url-label">局域网传书网址</div>
            <div class="wifi-url-row">
              <code class="wifi-url-code" id="wifi-transfer-url">${esc(url)}</code>
              <button type="button" class="btn btn-primary wifi-copy-btn" id="wifi-copy-btn">
                <span>一键复制</span>
              </button>
            </div>
          </div>
          ${isLoopback ? `
            <div class="wifi-loopback-note">
              当前仅检测到本机回环地址（127.0.0.1），若需电脑或手机扫码上传，请确保已连接 Wi-Fi 并以局域网模式启动服务。
            </div>
          ` : ''}
          <ol class="wifi-steps">
            <li>确保电脑或手机与当前 iPad 连接在同一局域网 Wi-Fi 下。</li>
            <li>用手机扫描上方二维码，或在电脑浏览器中打开上述网址。</li>
            <li>拖拽或选择 <strong>.cbz / .zip / .cbr / .tar</strong> 文件上传，完成后书库自动刷新。</li>
          </ol>
        `;

        const copyBtn = body.querySelector('#wifi-copy-btn');
        copyBtn?.addEventListener('click', async () => {
          try {
            await copyTextToClipboard(url);
            haptic('light');
            showToast('传书网址已复制', 'success');
            const span = copyBtn.querySelector('span');
            if (span) {
              span.textContent = '已复制';
              setTimeout(() => { span.textContent = '一键复制'; }, 1800);
            }
          } catch {
            showToast('复制失败，请长按网址手动复制', 'error');
          }
        });
      } catch (err) {
        body.innerHTML = `
          <div class="diag-card is-error">
            <div class="diag-copy">
              <p class="diag-msg">${esc(err?.message || '无法获取 Wi-Fi 传书信息')}</p>
            </div>
          </div>
        `;
      }
    },
  });
}

function normalizeLibraryTitleForDedup(title) {
  const raw = String(title || '').normalize('NFKC').trim().toLowerCase();
  if (!raw) return '';
  const noExt = raw.replace(/\.(cbz|cbr|cbt|zip|rar|7z|pdf|epub)$/i, '');
  // 仅移除不含数字的纯文本修饰标签（如 [汉化]、【无修】、(Raw)），保留含卷号/话数的括号
  const noTags = noExt.replace(/\[[^\]]*\]|【[^】]*】|\([^)]*\)|（[^）]*）/g, (m) => (/\d/.test(m) ? m : ''));
  // 统一标点空白，并将纯数字前导零归一化（如 vol.01 -> vol1，但 vol1 与 vol2 仍严格区分）
  const compact = noTags
    .replace(/[\s\-_~·•.,:;!?'"/\\|+=@#$%^&*<>()（）【】[\]「」『』《》〈〉、。，：；！？]+/g, '')
    .replace(/0+(\d+)/g, '$1');
  return compact || raw;
}

function detectDuplicateBookGroups(books) {
  const map = new Map();
  for (const book of books || []) {
    const key = normalizeLibraryTitleForDedup(book?.title);
    if (!key) continue;
    let list = map.get(key);
    if (!list) {
      list = [];
      map.set(key, list);
    }
    list.push(book);
  }
  const groups = [];
  for (const [key, list] of map.entries()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => {
      const pctDiff = bookProgressPercent(b) - bookProgressPercent(a);
      if (pctDiff !== 0) return pctDiff;
      const pageDiff = (Number(b.page_count) || 0) - (Number(a.page_count) || 0);
      if (pageDiff !== 0) return pageDiff;
      return (Number(b.last_read_at) || 0) - (Number(a.last_read_at) || 0);
    });
    groups.push({
      key,
      title: sorted[0]?.title || key,
      items: sorted,
    });
  }
  groups.sort((a, b) => b.items.length - a.items.length);
  return groups;
}

function formatBookSourceLabel(book) {
  const src = String(book?.source_id || book?.source || '').trim();
  if (!src || src === 'local' || src === 'archive' || src === 'file') return '本地归档';
  return src;
}

function formatBookProgressLabel(book) {
  const pct = bookProgressPercent(book);
  if (book?.completed || pct >= 99) return '已读完';
  if (pct > 0 || Number(book?.current_page) > 0) {
    const cur = (Number(book?.current_page) || 0) + 1;
    const total = Number(book?.page_count) || 0;
    return total ? `读至第 ${cur}/${total} 页 (${pct}%)` : `进度 ${pct}%`;
  }
  return '未开始';
}

function openLibraryDedupModal(initialGroups, actions, onChanged) {
  let groups = initialGroups.map((g) => ({ ...g, items: [...g.items] }));

  openModal({
    title: '书库重复作品查重',
    wide: true,
    bodyHtml: '<div id="library-dedup-body"></div>',
    footerHtml: '<button type="button" class="btn btn-secondary" data-modal-close>关闭</button>',
    onMount: (panel, close) => {
      const body = panel.querySelector('#library-dedup-body');

      const render = () => {
        const activeGroups = groups.filter((g) => g.items.length >= 2);
        if (!activeGroups.length) {
          body.innerHTML = `
            <div class="empty-state" style="padding:32px 16px;">
              <div class="empty-icon">${iconHtml('check-circle', 'icon-lg')}</div>
              <div class="empty-title" style="font-size:17px;">书库已无重复作品</div>
              <p class="empty-desc" style="margin-bottom:0;">软删除的多余副本已安全移入回收站，可随时无损恢复。</p>
            </div>
          `;
          return;
        }

        body.innerHTML = `
          <p class="field-hint" style="margin:0 0 14px;">
            共检测到 <strong>${activeGroups.length}</strong> 组标题重复作品（已自动排除私密书房与同系列不同卷号）。移入回收站的副本可随时恢复。
          </p>
          <div style="display:flex;flex-direction:column;gap:14px;max-height:60vh;overflow-y:auto;">
            ${activeGroups.map((g) => `
              <div style="border:1px solid var(--border-hairline);border-radius:var(--r-lg);padding:12px;background:var(--bg-secondary);">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px;flex-wrap:wrap;">
                  <div style="font-weight:700;font-size:var(--text-subhead);word-break:break-word;min-width:0;">${esc(g.title)}</div>
                  <span class="badge badge-amber">共 ${g.items.length} 本副本</span>
                </div>
                <div style="display:flex;flex-direction:column;gap:8px;">
                  ${g.items.map((b, idx) => `
                    <div class="trash-item" style="margin:0;background:var(--bg-elevated);flex-wrap:wrap;" data-dedup-book-row="${esc(b.id)}">
                      <div class="trash-item-info" style="min-width:0;">
                        <div class="trash-item-title" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                          <span style="word-break:break-word;">${esc(b.title)}</span>
                          ${idx === 0 ? '<span class="badge badge-green">推荐保留</span>' : ''}
                        </div>
                        <div class="trash-item-sub">
                          ${esc(formatBookSourceLabel(b))} · ${Number(b.page_count) || 0} 页 · ${esc(formatBookProgressLabel(b))}
                        </div>
                      </div>
                      <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
                        <button type="button" class="btn btn-secondary btn-sm" data-dedup-open-book="${esc(b.id)}">打开</button>
                        <button type="button" class="btn btn-danger btn-sm" data-dedup-trash-book="${esc(b.id)}">移入回收站</button>
                      </div>
                    </div>
                  `).join('')}
                </div>
              </div>
            `).join('')}
          </div>
        `;
      };

      body.addEventListener('click', async (ev) => {
        const openBtn = ev.target.closest('[data-dedup-open-book]');
        if (openBtn) {
          const id = openBtn.getAttribute('data-dedup-open-book');
          close();
          navigate('detail', { bookId: id });
          return;
        }
        const trashBtn = ev.target.closest('[data-dedup-trash-book]');
        if (trashBtn) {
          const id = trashBtn.getAttribute('data-dedup-trash-book');
          trashBtn.disabled = true;
          try {
            await api.softDeleteBook(id);
            groups = groups.map((g) => ({
              ...g,
              items: g.items.filter((b) => String(b.id) !== String(id)),
            }));
            haptic('light');
            showToast('已移入回收站，可随时无损恢复', 'info');
            render();
            if (onChanged) onChanged();
          } catch {
            trashBtn.disabled = false;
          }
        }
      });

      render();
    },
  });
}

export async function renderLibraryView(container, actions, { skipFetch = false } = {}) {
  if (!skipFetch) {
    try {
      await refreshLibraryData();
    } catch {
      // 错误已 Toast 提示
    }
  }

  const vaultIds = getVaultBookIds();
  const vaultUnlocked = isVaultUnlocked();
  const vaultMode = isVaultViewActive();
  const baseBooks = vaultMode
    ? store.books.filter((b) => vaultIds.has(String(b.id)))
    : store.books.filter((b) => !vaultIds.has(String(b.id)));
  const smartCounts = computeSmartCollectionCounts(baseBooks);
  const books = activeSmartCollection === 'all'
    ? baseBooks
    : baseBooks.filter((b) => matchSmartCollection(b, activeSmartCollection));
  const hero = !vaultMode && !store.libraryQuery && !store.libraryCategory && activeSmartCollection === 'all'
    ? pickHeroBook(baseBooks)
    : null;
  const hasFilter = Boolean(store.libraryQuery || store.libraryCategory || activeSmartCollection !== 'all');
  // v7.6 · 纯空书库首屏（非私密书房、无搜索/分类/智能书单筛选、一本藏书都没有）：
  // 全零的筛选胶囊行与搜索框只是噪音，通统隐藏，让空态插画像 Apple Books 一样干净呼吸
  const pureEmptyLibrary = !vaultMode && !hasFilter && baseBooks.length === 0;
  const activeBookCats = new Set(baseBooks.map((b) => String(b.category || '').trim()).filter(Boolean));
  const usedCategories = store.categories.filter((c) => c && c !== '全部' && (activeBookCats.has(c) || store.libraryCategory === c));
  const categories = usedCategories.length >= 2 || store.libraryCategory ? ['', ...usedCategories] : [];
  const selecting = store.librarySelectionMode;
  const selectedCount = store.selectedBookIds.size;
  const seriesMode = getSeriesGroupingEnabled();
  const displayItems = (!selecting && seriesMode)
    ? groupBooksIntoSeries(books)
    : books.map((book) => ({ kind: 'book', book }));
  currentSeriesMap = new Map(
    displayItems.filter((item) => item.kind === 'series').map((item) => [item.id, item]),
  );
  currentDuplicateGroups = !vaultMode ? detectDuplicateBookGroups(baseBooks) : [];

  // v7.5 · U6：时间感知问候 + 有温度的情境副标题 + 头部降噪（主视觉仅 导入 + ···）
  const subtitleInfo = buildLibrarySubtitle(baseBooks, store.trashCount);
  const pageTitleText = vaultMode ? '私密书房' : greetingByLocalTime();
  const subtitleHtml = vaultMode
    ? `${books.length} 本私密藏书 · 刷新后自动上锁`
    : `${esc(subtitleInfo.text)}${subtitleInfo.trashCount > 0
      ? ` <span class="subtitle-trash-note">· 回收站 ${subtitleInfo.trashCount} 本</span>`
      : ''}`;

  container.innerHTML = `
    <section class="library-view ${vaultMode ? 'is-vault-mode' : ''}">
      <header class="page-header">
        <div class="page-title-group">
          <h1 class="page-title">${esc(pageTitleText)}</h1>
          <p class="page-subtitle">${subtitleHtml}</p>
        </div>
        <div class="page-actions">
          ${selecting ? `
            <button type="button" class="btn btn-primary" data-action="toggle-select" aria-pressed="true">
              <span>完成</span>
            </button>
          ` : ''}
          ${!vaultMode && !selecting ? `
            <button type="button" class="btn btn-primary" data-action="import-local">
              ${iconHtml('upload', 'icon-sm')}<span>导入</span>
            </button>
          ` : ''}
          ${!selecting ? `
            <button type="button"
                    class="icon-btn filled library-overflow-btn"
                    data-action="open-library-overflow"
                    aria-label="更多书库操作"
                    title="更多书库操作">
              ${iconHtml('more')}
            </button>
          ` : ''}
          ${vaultMode && !selecting ? `
            <button type="button"
                    class="icon-btn filled vault-entry-btn is-active"
                    data-action="vault-entry"
                    aria-label="锁定私密书房"
                    title="锁定私密书房">
              ${iconHtml('lock')}
            </button>
          ` : ''}
        </div>
      </header>

      ${vaultMode ? `
        <div class="vault-status-bar" role="region" aria-label="私密书房状态">
          <div class="vault-status-pill">
            ${iconHtml('unlock', 'icon-sm')}
            <span>已解锁 · 私密书房</span>
          </div>
          <div class="vault-status-actions">
            <button type="button" class="btn btn-secondary btn-sm" data-action="vault-exit-view">返回主书库</button>
            <button type="button" class="btn btn-secondary btn-sm" data-action="vault-change-pin">修改 PIN</button>
            <button type="button" class="btn btn-primary btn-sm vault-lock-pill" data-action="vault-lock">
              ${iconHtml('lock', 'icon-sm')}<span>立即上锁</span>
            </button>
          </div>
        </div>
      ` : ''}

      ${renderHeroCard(hero)}
      ${hero ? '<div class="hero-collapse-spacer" aria-hidden="true"></div>' : ''}

      ${!pureEmptyLibrary ? `
      <div class="library-unified-strip">
        ${renderSmartCollectionsBar(smartCounts, activeSmartCollection)}
        ${!vaultMode ? `
          <div class="library-flow-bar is-compact">
            <button type="button"
                    class="series-toggle-pill ${seriesMode ? 'is-active' : ''}"
                    data-action="toggle-series-mode"
                    aria-pressed="${seriesMode}"
                    title="自动将同系列多卷漫画合集展示">
              ${iconHtml('folder', 'icon-sm')}
              <span>合集</span>
            </button>
            ${renderMomentsEntryPillHtml()}
            ${currentDuplicateGroups.length > 0 ? `
              <button type="button"
                      class="series-toggle-pill"
                      data-action="open-library-dedup"
                      style="color:var(--amber);border-color:var(--amber);"
                      title="查看书库中标题重复的作品">
                ${iconHtml('alert', 'icon-sm')}
                <span>${currentDuplicateGroups.length} 组重复</span>
              </button>
            ` : ''}
            ${renderFlowBadgeHtml()}
          </div>
        ` : ''}
      </div>
      ` : ''}

      ${!pureEmptyLibrary ? `
      <div class="library-toolbar">
        <label class="search-field" aria-label="检索本地书库">
          ${iconHtml('search', 'icon-sm')}
          <input id="lib-search-input" type="search" value="${esc(store.libraryQuery)}"
                 placeholder="检索书名、作者或分类…" autocomplete="off" />
          ${store.libraryQuery ? `<button type="button" class="search-clear" data-action="clear-search" aria-label="清空">${iconHtml('close', 'icon-sm')}</button>` : ''}
        </label>
        <div class="library-toolbar-right">
          <select id="lib-sort-select" class="sort-select" aria-label="排序方式">
            <option value="recent" ${store.librarySort === 'recent' ? 'selected' : ''}>最近阅读</option>
            <option value="updated" ${store.librarySort === 'updated' ? 'selected' : ''}>最近添加</option>
            <option value="title" ${store.librarySort === 'title' ? 'selected' : ''}>按书名</option>
          </select>
          <div class="segmented" role="group" aria-label="书库显示模式">
            <button type="button" class="segmented-item ${store.libraryViewMode === 'grid' ? 'active' : ''}" data-view-mode="grid" aria-pressed="${store.libraryViewMode === 'grid'}" title="网格视图">
              ${iconHtml('grid', 'icon-sm')}
            </button>
            <button type="button" class="segmented-item ${store.libraryViewMode === 'list' ? 'active' : ''}" data-view-mode="list" aria-pressed="${store.libraryViewMode === 'list'}" title="列表视图">
              ${iconHtml('list', 'icon-sm')}
            </button>
          </div>
        </div>
      </div>
      ` : ''}

      ${categories.length > 1 && !pureEmptyLibrary ? `
        <div class="chip-row library-categories" role="tablist" aria-label="分类筛选">
          ${categories.map((cat) => `
            <button type="button" class="chip ${store.libraryCategory === cat ? 'active' : ''}"
                    aria-pressed="${store.libraryCategory === cat}" data-category="${esc(cat)}">
              ${esc(cat || '全部')}
            </button>
          `).join('')}
        </div>
      ` : ''}

      ${selecting ? `
        <div class="batch-bar">
          <div class="batch-count">已选 ${selectedCount} 本</div>
          <div class="batch-actions">
            <button type="button" class="btn btn-secondary btn-sm" data-batch="select-all">全选</button>
            <button type="button" class="btn btn-secondary btn-sm" data-batch="move" ${selectedCount ? '' : 'disabled'}>移动分类</button>
            <button type="button" class="btn btn-secondary btn-sm" data-batch="mark-read" ${selectedCount ? '' : 'disabled'}>标为已读</button>
            ${vaultMode
              ? `<button type="button" class="btn btn-secondary btn-sm" data-batch="vault-remove" ${selectedCount ? '' : 'disabled'}>移出私密书房</button>`
              : `<button type="button" class="btn btn-secondary btn-sm" data-batch="vault-add" ${selectedCount ? '' : 'disabled'}>移入私密书房</button>`}
            <button type="button" class="btn btn-danger btn-sm" data-batch="delete" ${selectedCount ? '' : 'disabled'}>移入回收站</button>
          </div>
        </div>
      ` : ''}

      ${books.length === 0
        ? renderEmptyState(hasFilter, vaultMode)
        : (store.libraryViewMode === 'list' ? renderBookList(displayItems) : renderBookGrid(displayItems))}
    </section>
  `;

  // ── 绑定搜索（带中文 IME 防护 E18） ──
  const searchInput = container.querySelector('#lib-search-input');
  if (searchInput) {
    searchInput.addEventListener('compositionstart', () => { isComposing = true; });
    searchInput.addEventListener('compositionend', () => {
      isComposing = false;
      scheduleSearch(searchInput.value);
    });
    searchInput.addEventListener('input', () => {
      if (isComposing) return;
      scheduleSearch(searchInput.value);
    });
  }

  function scheduleSearch(val) {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(async () => {
      store.libraryQuery = val.trim();
      await renderLibraryView(container, actions);
      const nextInput = container.querySelector('#lib-search-input');
      if (nextInput) {
        nextInput.focus();
        nextInput.setSelectionRange(nextInput.value.length, nextInput.value.length);
      }
    }, 240);
  }

  container.querySelector('#lib-sort-select')?.addEventListener('change', (e) => {
    setLibrarySort(e.target.value);
    renderLibraryView(container, actions);
  });

  // v7.5 · U7：封面主色提取 → 卡片环境光晕
  hydrateCoverAccents(container);

  // v8.0 · P0-4 异形封面双层适配（网格/列表/hero 全部走一遍，幂等）
  hydrateCoverFitAdaptive(container);

  // v8.0 · P0-3 继续阅读大卡接入氛围漫射取色（亮度感知衰减，白封面绝不泛光）
  hydrateHeroAmbient(container);

  // v8.0 · P1-1 问候头/继续阅读滚动收起（72px 收起 / 24px 展开，滞回防抖）
  bindHeroCollapse(container);

  // ── 可复用动作（头部按钮与 ··· 溢出菜单共用同一代码路径） ──
  const doToggleSelect = () => {
    store.librarySelectionMode = !store.librarySelectionMode;
    if (!store.librarySelectionMode) store.selectedBookIds.clear();
    renderLibraryView(container, actions, { skipFetch: true });
  };
  const doOpenTrash = () => {
    openTrashDrawer(() => renderLibraryView(container, actions));
  };
  const doVaultEntry = () => {
    haptic('light');
    if (isVaultViewActive()) {
      lockVault();
      store.selectedBookIds.clear();
      store.librarySelectionMode = false;
      showToast('私密书房已上锁', 'info');
      renderLibraryView(container, actions, { skipFetch: true });
      return;
    }
    if (isVaultUnlocked()) {
      setVaultViewActive(true);
      store.selectedBookIds.clear();
      store.librarySelectionMode = false;
      renderLibraryView(container, actions, { skipFetch: true });
      return;
    }
    openVaultPinModal({
      mode: hasVaultPin() ? 'unlock' : 'setup',
      onSuccess: () => {
        store.selectedBookIds.clear();
        store.librarySelectionMode = false;
        renderLibraryView(container, actions, { skipFetch: true });
      },
    });
  };

  // v7.5 · U6 头部降噪：Wi-Fi 传书 / 多选 / 私密书房 / 回收站 收进 action-sheet 溢出菜单
  const openLibraryOverflowMenu = () => {
    const vaultLabel = vaultMode ? '锁定私密书房' : '私密书房';
    const vaultDesc = vaultMode
      ? '立即上锁并隐藏私密藏书'
      : '输入 PIN 后查看隐藏的私密藏书';
    openModal({
      title: '书库操作',
      sheet: true,
      bodyHtml: `
        <div class="vault-book-menu library-overflow-menu" id="library-overflow-menu">
          ${!vaultMode ? `
            <button type="button" class="vault-menu-item" data-overflow-act="wifi-transfer">
              <span class="vault-menu-icon">${iconHtml('share', 'icon-sm')}</span>
              <span class="vault-menu-copy">
                <span class="vault-menu-title">Wi-Fi 传书</span>
                <span class="vault-menu-desc">同一局域网下从电脑或手机无线导入</span>
              </span>
            </button>
          ` : ''}
          <button type="button" class="vault-menu-item" data-overflow-act="toggle-select">
            <span class="vault-menu-icon">${iconHtml('check-circle', 'icon-sm')}</span>
            <span class="vault-menu-copy">
              <span class="vault-menu-title">多选管理</span>
              <span class="vault-menu-desc">批量移动分类、标已读或整理</span>
            </span>
          </button>
          <button type="button" class="vault-menu-item" data-overflow-act="vault-entry">
            <span class="vault-menu-icon">${iconHtml(vaultUnlocked && vaultMode ? 'unlock' : 'lock', 'icon-sm')}</span>
            <span class="vault-menu-copy">
              <span class="vault-menu-title">${esc(vaultLabel)}</span>
              <span class="vault-menu-desc">${esc(vaultDesc)}</span>
            </span>
          </button>
          ${!vaultMode ? `
            <button type="button" class="vault-menu-item" data-overflow-act="open-trash">
              <span class="vault-menu-icon">${iconHtml('trash', 'icon-sm')}</span>
              <span class="vault-menu-copy">
                <span class="vault-menu-title">回收站</span>
                <span class="vault-menu-desc">软删除的漫画在这里安全暂存，可无损恢复</span>
              </span>
              ${store.trashCount > 0 ? `<span class="library-overflow-count">${store.trashCount}</span>` : ''}
            </button>
          ` : ''}
        </div>
      `,
      footerHtml: `
        <button type="button" class="btn btn-secondary" data-modal-close>取消</button>
      `,
      onMount: (panel, close) => {
        panel.querySelector('#library-overflow-menu')?.addEventListener('click', (e) => {
          const item = e.target.closest('[data-overflow-act]');
          if (!item) return;
          const act = item.getAttribute('data-overflow-act');
          close();
          if (act === 'wifi-transfer') openWifiTransferModal();
          else if (act === 'toggle-select') doToggleSelect();
          else if (act === 'vault-entry') doVaultEntry();
          else if (act === 'open-trash') doOpenTrash();
        });
      },
    });
  };

  // ── 事件委托 ──
  container.onclick = async (e) => {
    const viewBtn = e.target.closest('[data-view-mode]');
    if (viewBtn) {
      setLibraryViewMode(viewBtn.getAttribute('data-view-mode'));
      renderLibraryView(container, actions, { skipFetch: true });
      return;
    }

    const smartBtn = e.target.closest('[data-smart-collection]');
    if (smartBtn) {
      const nextId = smartBtn.getAttribute('data-smart-collection') || 'all';
      if (nextId !== activeSmartCollection) {
        setActiveSmartCollection(nextId);
        haptic('light');
        renderLibraryView(container, actions, { skipFetch: true });
      }
      return;
    }

    const catBtn = e.target.closest('[data-category]');
    if (catBtn) {
      store.libraryCategory = catBtn.getAttribute('data-category') || '';
      renderLibraryView(container, actions);
      return;
    }

    const actionEl = e.target.closest('[data-action]');
    if (actionEl) {
      e.stopPropagation();
      const act = actionEl.getAttribute('data-action');
      const bookId = actionEl.getAttribute('data-book-id');
      if (act === 'import-local') {
        const picked = await bridge.pickFiles('archives', { multiple: true });
        if (picked?.kind === 'paths' && picked.paths.length) {
          await actions.importPaths(picked.paths);
        } else if (picked?.kind === 'files' && picked.files.length) {
          await actions.importFiles(picked.files);
        }
        return;
      }
      if (act === 'wifi-transfer') {
        openWifiTransferModal();
        return;
      }
      if (act === 'toggle-series-mode') {
        setSeriesGroupingEnabled(!getSeriesGroupingEnabled());
        haptic('light');
        renderLibraryView(container, actions, { skipFetch: true });
        return;
      }
      if (act === 'open-reading-flow') {
        openReadingFlowModal({
          onGoalChanged: () => renderLibraryView(container, actions, { skipFetch: true }),
        });
        return;
      }
      if (act === 'open-moments-gallery') {
        haptic('light');
        openMomentsGalleryModal({
          onOpenMoment: ({ bookId: targetBookId, title, startPage }) => {
            actions.openReader({ bookId: targetBookId, title, startPage });
          },
        });
        return;
      }
      if (act === 'open-library-dedup') {
        haptic('light');
        openLibraryDedupModal(currentDuplicateGroups, actions, () => renderLibraryView(container, actions));
        return;
      }
      if (act === 'goto-discover') {
        navigate('discover');
        return;
      }
      if (act === 'reset-filter' || act === 'clear-search') {
        store.libraryQuery = '';
        if (act === 'reset-filter') {
          store.libraryCategory = '';
          setActiveSmartCollection('all');
        }
        renderLibraryView(container, actions);
        return;
      }
      if (act === 'open-library-overflow') {
        haptic('light');
        openLibraryOverflowMenu();
        return;
      }
      if (act === 'toggle-select') {
        doToggleSelect();
        return;
      }
      if (act === 'open-trash') {
        doOpenTrash();
        return;
      }
      if (act === 'vault-entry') {
        doVaultEntry();
        return;
      }
      if (act === 'vault-lock') {
        haptic('light');
        lockVault();
        store.selectedBookIds.clear();
        store.librarySelectionMode = false;
        showToast('私密书房已上锁', 'info');
        renderLibraryView(container, actions, { skipFetch: true });
        return;
      }
      if (act === 'vault-exit-view') {
        haptic('light');
        setVaultViewActive(false);
        store.selectedBookIds.clear();
        store.librarySelectionMode = false;
        renderLibraryView(container, actions, { skipFetch: true });
        return;
      }
      if (act === 'vault-change-pin') {
        openVaultPinModal({
          mode: hasVaultPin() ? 'change' : 'setup',
          onSuccess: () => renderLibraryView(container, actions, { skipFetch: true }),
        });
        return;
      }
      if (act === 'book-menu') {
        const b = store.books.find((x) => x.id === bookId);
        if (!b) return;
        const inVault = isBookInVault(b.id);
        openBookQuickMenuModal(b, {
          inVault,
          onRead: (book) => actions.openReader({ bookId: book.id, title: book.title || '' }),
          onDetail: (book) => navigate('detail', { bookId: book.id }),
          onToggleFavorite: async (book, anchorEl) => {
            const next = !book.favorite;
            try {
              await api.patchBook(book.id, { favorite: next });
            } catch {
              showToast('收藏状态更新失败，请稍后再试', 'error');
              return;
            }
            book.favorite = next;
            const stored = store.books.find((x) => x.id === book.id);
            if (stored) stored.favorite = next;
            if (next) {
              // v7.6 · 迸发锚点绝不落在正在关闭消散的快捷菜单项上（粒子会“凭空”爆出）：
              // 一律锚定屏幕上稳定存活的书库卡片/菜单按钮，粒子才真正从书本处绽放
              const liveVisible = (el) => {
                if (!el || !document.contains(el)) return false;
                try {
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                } catch {
                  return false;
                }
              };
              const findCardAnchor = () => {
                const menuBtns = container.querySelectorAll('[data-action="book-menu"][data-book-id]');
                for (const btn of menuBtns) {
                  if (btn.getAttribute('data-book-id') === String(book.id) && liveVisible(btn)) return btn;
                }
                const cards = container.querySelectorAll('[data-book-card]');
                for (const cardEl of cards) {
                  if (cardEl.getAttribute('data-book-card') === String(book.id) && liveVisible(cardEl)) return cardEl;
                }
                return null;
              };
              const anchor = liveVisible(actionEl) ? actionEl : findCardAnchor();
              if (anchor) playHeartBurst(anchor);
              showToast(`已收藏「${book.title}」`, 'success');
            } else {
              haptic('light');
              showToast(`已取消收藏「${book.title}」`, 'info');
            }
            renderLibraryView(container, actions, { skipFetch: true });
          },
          onToggleVault: (book) => {
            if (inVault) {
              removeBooksFromVault([book.id]);
              haptic('light');
              showToast(`已将「${book.title}」移出私密书房`, 'info');
              renderLibraryView(container, actions, { skipFetch: true });
              return;
            }
            const commitAdd = () => {
              addBooksToVault([book.id]);
              haptic('light');
              showToast(`已将「${book.title}」移入私密书房`, 'success');
              renderLibraryView(container, actions, { skipFetch: true });
            };
            if (!hasVaultPin()) {
              openVaultPinModal({
                mode: 'setup',
                onSuccess: () => {
                  setVaultViewActive(false);
                  commitAdd();
                },
              });
            } else {
              commitAdd();
            }
          },
        });
        return;
      }
      if (act === 'hero-read' || act === 'quick-read') {
        const b = store.books.find((x) => x.id === bookId);
        actions.openReader({ bookId, title: b?.title || '' });
        return;
      }
      if (act === 'hero-detail') {
        navigate('detail', { bookId });
        return;
      }
    }

    const batchBtn = e.target.closest('[data-batch]');
    if (batchBtn) {
      const cmd = batchBtn.getAttribute('data-batch');
      const ids = Array.from(store.selectedBookIds);
      if (cmd === 'select-all') {
        if (ids.length === books.length) store.selectedBookIds.clear();
        else books.forEach((b) => store.selectedBookIds.add(b.id));
        renderLibraryView(container, actions, { skipFetch: true });
        return;
      }
      if (!ids.length) return;
      if (cmd === 'move') {
        openBatchCategoryModal(ids, () => {
          store.selectedBookIds.clear();
          store.librarySelectionMode = false;
          renderLibraryView(container, actions);
        });
      } else if (cmd === 'mark-read') {
        for (const id of ids) {
          await api.patchBook(id, { mark_read: true }, { silent: true });
        }
        showToast(`已标记 ${ids.length} 本为已读`, 'success');
        store.selectedBookIds.clear();
        store.librarySelectionMode = false;
        renderLibraryView(container, actions);
      } else if (cmd === 'vault-add') {
        const commitBatchAdd = () => {
          const added = addBooksToVault(ids);
          haptic('light');
          showToast(`已将 ${added || ids.length} 本移入私密书房`, 'success');
          store.selectedBookIds.clear();
          store.librarySelectionMode = false;
          renderLibraryView(container, actions, { skipFetch: true });
        };
        if (!hasVaultPin()) {
          openVaultPinModal({
            mode: 'setup',
            onSuccess: () => {
              setVaultViewActive(false);
              commitBatchAdd();
            },
          });
        } else {
          commitBatchAdd();
        }
      } else if (cmd === 'vault-remove') {
        const removed = removeBooksFromVault(ids);
        haptic('light');
        showToast(`已将 ${removed || ids.length} 本移出私密书房`, 'info');
        store.selectedBookIds.clear();
        store.librarySelectionMode = false;
        renderLibraryView(container, actions, { skipFetch: true });
      } else if (cmd === 'delete') {
        for (const id of ids) {
          await api.softDeleteBook(id, { silent: true });
        }
        showToast(`已将 ${ids.length} 本移入回收站`, 'info');
        store.selectedBookIds.clear();
        store.librarySelectionMode = false;
        renderLibraryView(container, actions);
      }
      return;
    }

    const heroEl = e.target.closest('[data-hero-open]');
    if (heroEl) {
      const bookId = heroEl.getAttribute('data-hero-open');
      const b = store.books.find((x) => x.id === bookId);
      actions.openReader({ bookId, title: b?.title || '' });
      return;
    }

    const seriesCard = e.target.closest('[data-series-card]');
    if (seriesCard) {
      const seriesId = seriesCard.getAttribute('data-series-card');
      const series = currentSeriesMap.get(seriesId);
      if (series) {
        haptic('light');
        openSeriesModal(series, {
          onReadBook: (bookId, book) => {
            actions.openReader({ bookId, title: book?.title || '' });
          },
          onOpenDetail: (bookId) => {
            navigate('detail', { bookId });
          },
        });
      }
      return;
    }

    const card = e.target.closest('[data-book-card]');
    if (card) {
      const bookId = card.getAttribute('data-book-card');
      if (store.librarySelectionMode) {
        if (store.selectedBookIds.has(bookId)) store.selectedBookIds.delete(bookId);
        else store.selectedBookIds.add(bookId);
        haptic('light');
        renderLibraryView(container, actions, { skipFetch: true });
      } else {
        navigate('detail', { bookId });
      }
    }
  };

  // v7.6 · 内层重渲染自愈（幂等）：grid/list 等任何交互触发本函数整体重建后，
  // 立即为新生的 .segmented 补回液态 pill 与激活项定位，绝不裸奔（与 #view-root 哨兵双保险）
  try {
    enhanceSegmented(container);
  } catch {
    // 增强失败绝不拖垮书库渲染
  }
}
