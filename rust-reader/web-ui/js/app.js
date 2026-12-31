/* ==========================================================================
   页间 v6 · 主应用路由、自适应导航壳层、SSE 实时联动与拖拽导入编排
   - 平板侧栏，窄屏底部五项导航；classic=1 保留原顶栏
   - 独立临时夜读快捷按钮（绝不覆盖日间主题，根治 E22）
   - 全局多文件拖拽导入（单文件损坏绝不中断其余导入，根治 E02）
   ========================================================================== */

import { api, initAuthToken, setApiErrorNotifier } from './api.js';
import { afterProgress } from './online-writes.js';
import { sse } from './sse.js';
import { bridge } from './bridge.js';
import { iconHtml } from './icons.js';
import { playMugiIntro, signalIntroReady, milkFrogMark, pulseHeaderFrog } from './mugi.js';
import { initAppIcon } from './app-icons.js';
import { initializeVault } from './views/library-vault.js';
import { watchMigrationProgress } from './views/migration-progress.js';
import { renderFolioHome } from './views/folio-home.js';
import { shelfHabit } from './views/shelf-habit.js';
import { shelfView } from './views/folio-shelf-filter.js';
import { prepareHomeShelf } from './views/library-resume.js?sumi=3';
import { detachLibraryHeader } from './views/library-controls.js?sumi=3';
import {
  morphPill,
  staggerIn,
  enhanceSegmented,
  prefersReducedMotion,
  haptic,
  captureHeroCover,
  playHeroCoverTransition,
  getLastHeroKey,
  clearHeroCover,
} from './motion.js';

/* v8.0 · 底层引擎样式层动态装配（modals.css 两档吸附 + motion.css 飞跃克隆/氛围漫射）
   index.html 属于下一线程的业务接线范围，这里以运行时 link 注入确保引擎即刻生效，
   幂等防重，静态服务无需任何服务端改动。 */
function ensureEngineStylesheet(href, id) {
  if (document.getElementById(id)) return;
  try {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.id = id;
    document.head.appendChild(link);
  } catch { /* 样式注入失败绝不阻断应用 */ }
}
ensureEngineStylesheet('/css/motion.css', 'yejian-motion-css');
ensureEngineStylesheet('/css/modals.css', 'yejian-modals-css');
import {
  store,
  VALID_THEMES,
  applyThemeDom,
  restoreUiSystem,
  updateAppSettings,
  setLibraryViewMode,
  setLibrarySort,
  syncIncognitoBanner,
  setGlobalIncognito,
  navigate,
  showToast,
  esc,
} from './state.js';
import { renderLibraryView, refreshLibraryData } from './views/library.js?sumi=7';
import { renderDetailView } from './views/detail.js';
import { renderUpdatesView, refreshUpdatesData } from './views/updates.js';
import {
  renderDiscoverView,
  openWebVerifyDialog,
  openOnlineMangaModal,
  openMigrationModal,
} from './views/discover.js';
import { openReader, isReaderOpen } from './views/reader.js?sumi=7';
import { openGlossaryDrawer, openCharactersDrawer } from './views/translate-overlay.js';
import { renderSettingsView, updateDownloadsInSettings } from './views/settings.js';
import {
  initCommandPalette,
  openCommandPalette,
  getShortcutLabel,
} from './views/command-palette.js';

const classic = new URLSearchParams(location.search).get('classic') === '1';
const NAV_ITEMS = [
  { id: 'home', label: classic ? '首页' : '书架', icon: 'book-open', activeIcon: 'book-open' },
  { id: 'library', label: '书库', icon: 'library', activeIcon: 'library-fill' },
  { id: 'updates', label: '追更', icon: 'updates', activeIcon: 'updates-fill' },
  { id: 'discover', label: classic ? '探索' : '发现', icon: 'compass', activeIcon: 'compass-fill' },
  { id: 'settings', label: '设置', icon: 'settings', activeIcon: 'settings-fill' },
];

let renderSeq = 0;

/* ── v7.5 U2 · 液态导航指示器状态 ── */
let lastNavTab = null;
let lastUnreadBadgeText = '';


/* ── v7.6 · 分段液态 pill 自愈哨兵 ──
   书库/追更/设置等视图存在大量「内层重渲染」（container.innerHTML 整体重建），
   重建出来的 .segmented 是全新裸节点：没有 pill、没有监听器。
   这里的 MutationObserver 盯守 #view-root 子树任何节点替换，rAF 合帧去抖后
   幂等扫描增强——任何内层重渲染都会自动复活液态 pill，绝不依赖各视图记得手动补调。 */
let segmentedWatchRaf = 0;
function scheduleSegmentedReEnhance() {
  if (segmentedWatchRaf) return;
  segmentedWatchRaf = requestAnimationFrame(() => {
    segmentedWatchRaf = 0;
    const viewRoot = document.getElementById('view-root');
    if (!viewRoot) return;
    try {
      enhanceSegmented(viewRoot);
    } catch {
      // 增强失败绝不拖垮渲染
    }
  });
}

let segmentedWatchInstalled = false;
function installSegmentedViewWatcher() {
  if (segmentedWatchInstalled) return;
  const viewRoot = document.getElementById('view-root');
  if (!viewRoot) return;
  segmentedWatchInstalled = true;
  new MutationObserver(scheduleSegmentedReEnhance)
    .observe(viewRoot, { childList: true, subtree: true });
}

/** 小图标 1→1.12→1 轻弹（WAAPI，reduced-motion 自动略过） */
function popIcon(el) {
  if (!el || prefersReducedMotion() || typeof el.animate !== 'function') return;
  try {
    el.animate(
      [
        { transform: 'scale(1)' },
        { transform: 'scale(1.12)', offset: 0.45 },
        { transform: 'scale(1)' },
      ],
      { duration: 240, easing: 'cubic-bezier(0.5, 1.6, 0.4, 1)' },
    );
  } catch {
    // ignore
  }
}

/** 未读角标数字弹簧跳动（Threads counter spring 语义） */
function bounceBadge(el) {
  if (!el || prefersReducedMotion() || typeof el.animate !== 'function') return;
  try {
    el.animate(
      [
        { transform: 'scale(1)' },
        { transform: 'scale(1.28)', offset: 0.4 },
        { transform: 'scale(1)' },
      ],
      { duration: 260, easing: 'cubic-bezier(0.5, 1.6, 0.4, 1)' },
    );
  } catch {
    // ignore
  }
}

/**
 * 渲染后驱动共享液态胶囊/指示条滑向激活项。
 * 状态存于容器 WeakMap——HTML 重建后仍能衔接上次位置，形成连贯滑行。
 */
let indicatorFrame = 0;
function syncLiquidNavIndicators() {
  if (!classic || store.uiSystem !== 'apple' || indicatorFrame) return;
  indicatorFrame = requestAnimationFrame(() => {
    indicatorFrame = 0;
    for (const id of ['sidebar-links', 'bottom-nav']) {
      const bar = document.getElementById(id);
      if (!bar || !bar.offsetWidth) continue;
      const active = bar.querySelector('[data-nav].active');
      if (active) morphPill(bar, '.nav-liquid-pill', active, {stretch: 1.035});
    }
  });
}

// Store positions only while navigating into a book. A fresh tab visit
// should show its top, whereas Back should land on the same cover.
let shelfPosition;
// Only this visit: reader refresh and Back keep scope, a different tab does not.
let homeView = shelfView();
function rememberShelf(container, from, to) {
  if (to !== 'detail' && to !== 'home') homeView = shelfView();
  if (to === 'detail' && (from === 'home' || from === 'library')) {
    shelfPosition = { from, y: window.scrollY, x: container.querySelector('.sumi-arrivals')?.scrollLeft || 0 };
  } else if (from !== 'detail') shelfPosition = null;
}
function restoreShelf(container, from, to) {
  if (from !== 'detail' || to === 'detail') return;
  const match = shelfPosition;
  shelfPosition = null;
  if (match?.from !== to) return;
  const rail = container.querySelector('.sumi-arrivals');
  if (rail) rail.scrollLeft = match.x;
  window.scrollTo({top: match.y, behavior: 'instant'});
}

function getUnreadUpdatesTotal() {
  return (store.updates || []).reduce((sum, g) => sum + (Number(g.unread_count) || 0), 0);
}

function mountFolioNav() {
  document.documentElement.dataset.entry = 'folio';
  const side = document.getElementById('sidebar-nav');
  side.id = 'folio-side';
  side.className = 'folio-side';
  side.querySelector('.sidebar-brand').className = 'folio-logo';
  const links = document.getElementById('sidebar-links');
  links.className = 'folio-links';
  links.setAttribute('aria-orientation', 'vertical');
  document.getElementById('bottom-nav').className = 'folio-dock';
  side.querySelector('.sidebar-footer').outerHTML = `
    <div class="folio-tools">
      <div class="folio-connection" id="sidebar-sse-status" role="status"><span class="status-text"></span></div>
      <button type="button" data-cmd-open>${iconHtml('search')}搜索</button>
      <button type="button" data-nav="downloads">${iconHtml('download')}下载</button>
      <button type="button" id="sidebar-night-toggle"></button>
    </div>`;
}

function renderFolioNav(activeTab, badgeText) {
  const tabs = NAV_ITEMS.map(({ id, label, icon, activeIcon }) => {
    const selected = id === activeTab;
    const badge = id === 'updates' && badgeText
      ? `<span class="folio-badge">${badgeText}</span>` : '';
    return `<button type="button" class="folio-tab" data-nav="${id}" role="tab" aria-selected="${selected}">
      <span class="folio-glyph">${iconHtml(selected ? activeIcon : icon)}${badge}</span>${label}
    </button>`;
  }).join('');
  for (const id of ['sidebar-links', 'bottom-nav']) {
    const bar = document.getElementById(id);
    const focused = bar.contains(document.activeElement) && document.activeElement.dataset.nav;
    bar.innerHTML = tabs;
    if (focused) bar.querySelector(`[data-nav="${focused}"]`)?.focus({ preventScroll: true });
  }
  const night = document.getElementById('sidebar-night-toggle');
  const on = Boolean(store.appSettings.night_override);
  night.setAttribute('aria-pressed', String(on));
  night.innerHTML = iconHtml(on ? 'sun' : 'moon') + (on ? '恢复日间' : '临时夜读');
}

function renderNavigation() {
  const activeTab = store.route === 'detail' ? (store.previousRoute || 'library') : store.route;
  const unreadCount = getUnreadUpdatesTotal();
  const badgeText = unreadCount > 99 ? '99+' : (unreadCount > 0 ? String(unreadCount) : '');

  if (!classic) return renderFolioNav(activeTab, badgeText);

  const sidebarLinks = document.getElementById('sidebar-links');
  if (sidebarLinks) {
    sidebarLinks.innerHTML = NAV_ITEMS.filter(item => item.id !== 'settings').map((item) => {
      const isActive = activeTab === item.id;
      return `
        <button type="button"
                class="sidebar-item ${isActive ? 'active' : ''}"
                data-nav="${item.id}"
                role="tab"
                aria-selected="${isActive}">
          ${iconHtml(isActive ? item.activeIcon : item.icon)}
          <span>${item.label}</span>
          ${item.id === 'updates' && badgeText ? `<span class="nav-badge">${badgeText}</span>` : ''}
        </button>
      `;
    }).join('');
  }

  if (sidebarLinks) {
    sidebarLinks.insertAdjacentHTML('beforeend',
      `<button type="button" class="sumi-command" data-cmd-open aria-label="搜索" title="搜索（${esc(getShortcutLabel())}）">${iconHtml('search')}</button>`);
  }
  const bottomNav = document.getElementById('bottom-nav');
  if (bottomNav) {
    const navHtml = NAV_ITEMS.map((item) => {
      const isActive = activeTab === item.id;
      return `
        <button type="button"
                class="bottom-nav-item ${isActive ? 'active' : ''}"
                data-nav="${item.id}"
                role="tab"
                aria-selected="${isActive}">
          ${iconHtml(isActive ? item.activeIcon : item.icon)}
          <span>${item.label}</span>
          ${item.id === 'updates' && badgeText ? `<span class="nav-badge">${badgeText}</span>` : ''}
        </button>
      `;
    }).join('');
    bottomNav.innerHTML = navHtml;
  }

  const settings = document.querySelector('.sumi-settings');
  if (settings) {
    settings.innerHTML = iconHtml(activeTab === 'settings' ? 'settings-fill' : 'settings');
    settings.setAttribute('aria-pressed', String(activeTab === 'settings'));
  }

  // 夜间阅读只临时切换显示，不覆盖已选主题。
  const nightBtn = document.getElementById('sidebar-night-toggle');
  const nightIcon = document.getElementById('sidebar-night-icon');
  if (nightBtn) {
    const on = Boolean(store.appSettings.night_override);
    nightBtn.setAttribute('aria-pressed', String(on));
    const labelEl = nightBtn.querySelector('.night-label');
    if (labelEl) labelEl.textContent = on ? '日间' : '夜读';
    nightBtn.title = on ? '恢复日间主题' : '临时夜读（不覆盖日间主题）';
  }
  if (nightIcon) {
    nightIcon.innerHTML = iconHtml(store.appSettings.night_override ? 'sun' : 'moon', 'icon-sm');
  }

  // ── v7.5 U2 · 液态胶囊滑行 + 图标轻弹 + 角标弹簧 ──
  const tabChanged = lastNavTab !== null && lastNavTab !== activeTab;
  if (tabChanged) {
    document.querySelectorAll(`.bottom-nav-item[data-nav="${activeTab}"] .icon, .sidebar-item[data-nav="${activeTab}"] .icon`)
      .forEach((icon) => popIcon(icon));
  }
  lastNavTab = activeTab;
  if (badgeText && badgeText !== lastUnreadBadgeText) {
    document.querySelectorAll('.bottom-nav-item .nav-badge, .sidebar-item .nav-badge')
      .forEach((b) => bounceBadge(b));
  }
  lastUnreadBadgeText = badgeText;
  syncLiquidNavIndicators();
}

/**
 * v7.5 U3 · 视图转场编排辅助：转场类清理（防快速连点残留卡死 pointer-events）
 */
function clearViewTransitionClasses(container) {
  container.classList.remove('is-view-exiting', 'is-view-entering', 'view-enter-forward', 'view-enter-back');
}

/** 主列表错峰入场的目标卡片选择器（最多前 12 个参与，其余直接显示） */
const STAGGER_SELECTOR = '.book-card, .manga-tile, .series-card, .surface-card, [data-book-id], .update-row';

async function renderActiveView({ skipFetch = false } = {}) {
  const container = document.getElementById('view-root');
  if (!container) return;
  const seq = ++renderSeq;
  renderNavigation();

  // ── v7.5 U3 · 编辑级转场：方向感明确（前进升入 / 后退沉降 / 平级轻起） ──
  const prevRoute = container.dataset.renderedRoute || '';
  const targetRoute = store.route;
  const routeChanged = prevRoute && prevRoute !== targetRoute;
  const canChoreograph = Boolean(routeChanged && container.firstElementChild && !prefersReducedMotion());
  const peer = targetRoute !== 'detail' && prevRoute !== 'detail';
  if (routeChanged) {
    rememberShelf(container, prevRoute, targetRoute);
    detachLibraryHeader();
    container.onclick = null;
    container.onkeydown = null;
  }

  if (canChoreograph && !peer) {
    // 旧内容更快离场（140ms, 4px），随后新内容进入——绝不两方向共用同一动画
    clearViewTransitionClasses(container);
    container.classList.add('is-view-exiting');
    await new Promise((r) => setTimeout(r, 150));
    if (seq !== renderSeq) return; // 被更新的导航接管：类清理由新流程负责
  }
  clearViewTransitionClasses(container);
  container.dataset.renderedRoute = targetRoute;

  if (canChoreograph) {
    const kind = targetRoute === 'detail' ? 'forward' : (prevRoute === 'detail' ? 'back' : 'peer');
    container.classList.add('is-view-entering');
    if (kind === 'forward') container.classList.add('view-enter-forward');
    else if (kind === 'back') container.classList.add('view-enter-back');
    container.addEventListener('animationend', () => clearViewTransitionClasses(container), { once: true });
    // 保险丝：animationend 万一丢失也绝不残留类名
    setTimeout(() => clearViewTransitionClasses(container), 460);
  }

  try {
    switch (store.route) {
      case 'home':
        if (classic) await renderLibraryView(container, actions, { skipFetch });
        else await renderFolioHome(container, actions, { skipFetch, view: homeView, isCurrent: () => seq === renderSeq });
        break;
      case 'library':
        await renderLibraryView(container, actions, { skipFetch });
        break;
      case 'detail':
        await renderDetailView(container, actions, store.routeParams?.bookId);
        break;
      case 'updates':
        await renderUpdatesView(container, actions, { skipFetch });
        renderNavigation();
        break;
      case 'discover':
        await renderDiscoverView(container, actions, { skipFetch });
        break;
      case 'settings':
        await renderSettingsView(container, actions);
        if (seq === renderSeq && store.routeParams?.pane === 'storage') {
          delete store.routeParams.pane;
          container.querySelector('[data-open-pane="storage"]')?.click();
        }
        break;
      default:
        store.route = 'library';
        await renderLibraryView(container, actions, { skipFetch });
        break;
    }
  } catch (err) {
    if (seq !== renderSeq) return;
    container.innerHTML = `
      <div class="diag-card is-error">
        <div class="diag-copy">
          <div class="diag-title">页面渲染遇到异常</div>
          <p class="diag-msg">${esc(err?.message || '请稍后重试')}</p>
        </div>
        <button type="button" class="btn btn-secondary btn-sm" id="view-retry-btn">重试</button>
      </div>
    `;
    container.querySelector('#view-retry-btn')?.addEventListener('click', () => renderActiveView());
    return;
  }

  // ── v7.5 U3 · 新视图主卡片错峰入场 + 分段控件自动液态指示 ──
  if (seq !== renderSeq) return;
  if (classic && targetRoute === 'home') prepareHomeShelf(container);
  if (routeChanged) restoreShelf(container, prevRoute, targetRoute);
  if (canChoreograph && targetRoute === 'detail') {
    staggerIn(container, STAGGER_SELECTOR, { dy: 12, step: 28, maxItems: 12, duration: 260 });
  }
  try {
    enhanceSegmented(container);
  } catch {
    // ignore
  }

  // ── v8.0 · Hero 封面共享飞跃落位（快照由点击捕获/路由离场捕获写入，
  //    900ms 内未消费自动过期；reduced-motion 下引擎内部静默放弃） ──
  tryPlayHeroFlight(container);
}

/* ── v8.0 · Hero 封面共享飞跃的壳层钩子 ─────────────────────────────────
   前向（书架 → 详情）：点击封面瞬间在捕获阶段记录源封面 rect+src+direction；
   反向（详情 → 书架/其他视图）：路由变更通知在旧 DOM 卸载前同步执行，
   此时捕获详情页主封面作为反向飞跃的源。
   目标视图的播放统一在 renderActiveView 渲染完成后进行。
   ─────────────────────────────────────────────────────────────────────── */

/** 最近一次详情页 bookId（反向飞跃时用于在书库里定位目标卡片） */
let lastDetailBookId = null;

/** 路由通知同步钩子：旧 DOM 尚在，捕获「反向」飞跃源（或清理前向残留）。 */
function captureHeroForRouteExit() {
  try {
    if (store.route === 'detail') {
      // 正在「进入」详情：快照本应来自点击捕获；若缺失（键盘回车/程序化导航），
      // 下一条规则兜底——从书库/追更里按 bookId 找卡片封面补拍一张
      if (getLastHeroKey()) {
        lastDetailBookId = store.routeParams?.bookId ? String(store.routeParams.bookId) : lastDetailBookId;
        return;
      }
      const bookId = store.routeParams?.bookId ? String(store.routeParams.bookId) : null;
      if (bookId) {
        lastDetailBookId = bookId;
        const viewRoot = document.getElementById('view-root');
        const card = viewRoot?.querySelector(`[data-book-card="${cssEscapeSafe(bookId)}"]`);
        const cover = card?.querySelector('.book-cover');
        if (cover) captureHeroCover(bookId, cover, { direction: 'forward' });
      }
      return;
    }
    // 正在「离开」详情：捕获详情主封面作为反向飞跃源
    if (lastDetailBookId) {
      const viewRoot = document.getElementById('view-root');
      const hero = viewRoot?.querySelector('.detail-hero-cover');
      if (hero) {
        captureHeroCover(lastDetailBookId, hero, { direction: 'back' });
      }
    }
  } catch { /* 捕获失败静默降级为无飞跃 */ }
}

/** CSS.escape 兜底（旧 WKWebView 无 CSS.escape 时用宽松转义） */
function cssEscapeSafe(value) {
  try {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(String(value));
  } catch { /* ignore */ }
  return String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
}

/** 飞跃播放后校验：引擎失败/放弃时把预先隐藏的真实封面还原（绝不残留 hidden）。 */
function restoreHiddenCoverIfFlightAborted(cover) {
  try {
    if (cover instanceof HTMLElement && cover.classList.contains('hero-flight-target-hidden')) {
      cover.classList.remove('hero-flight-target-hidden');
      cover.style.visibility = '';
    }
  } catch { /* ignore */ }
}

/** 渲染完成后尝试播放共享飞跃（无任何过期匹配时静默跳过）。 */
function tryPlayHeroFlight(container) {
  try {
    const key = getLastHeroKey();
    if (!key) return;
    if (store.route === 'detail') {
      const bookId = store.routeParams?.bookId ? String(store.routeParams.bookId) : null;
      if (!bookId || String(bookId) !== String(key)) return;
      const target = container.querySelector('.detail-hero-cover');
      if (!target) {
        clearHeroCover();
        return;
      }
      // 首帧渲染前先把真实封面藏起（playHeroCoverTransition 的失败兜底/成功收尾
      // 都会还原可见性——快照过期时这里直接短路返回，封面保持可见）
      target.classList.add('hero-flight-target-hidden');
      target.style.visibility = 'hidden';
      // 布局稳定需要一至两帧：双 rAF 后测量落位，仍在 900ms 有效期内
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (!playHeroCoverTransition(key, target)) restoreHiddenCoverIfFlightAborted(target);
        });
      });
      return;
    }
    // 反向：回到书架（或其他列表视图）→ 用最后查看的 bookId 定位卡片
    if (lastDetailBookId && String(lastDetailBookId) === String(key)) {
      const targetCard = container.querySelector(`[data-book-card="${cssEscapeSafe(key)}"], [data-hero-open="${cssEscapeSafe(key)}"]`);
      const cover = targetCard?.querySelector('.book-cover');
      if (!cover) {
        clearHeroCover();
        return;
      }
      cover.classList.add('hero-flight-target-hidden');
      cover.style.visibility = 'hidden';
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (!playHeroCoverTransition(key, cover)) restoreHiddenCoverIfFlightAborted(cover);
        });
      });
    }
  } catch { /* 播放失败静默降级 */ }
}

/** 捕获阶段点击钩子：前向飞跃的源记录（书架卡片/继续阅读大卡封面）。 */
function bindHeroCapture() {
  const viewRoot = document.getElementById('view-root');
  if (!viewRoot) return;
  viewRoot.addEventListener('click', (e) => {
    try {
      if (store.librarySelectionMode) return; // 多选模式的点击不触发导航飞跃
      const target = e.target;
      if (!(target instanceof Element)) return;
      const card = target.closest('[data-book-card]');
      const heroOpen = target.closest('[data-hero-open]');
      const host = card || heroOpen;
      if (!host || target.closest('[data-action="hero-read"], [data-action="quick-read"]')) return;
      // 按钮/菜单操作不视为「打开详情」的封面飞跃起点
      if (target.closest('button') && !target.closest('[data-hero-open]')) {
        if (!card || target.closest('.book-card-inline-menu')) return;
      }
      const bookId = host.getAttribute(card ? 'data-book-card' : 'data-hero-open');
      if (!bookId) return;
      const cover = host.querySelector('.book-cover');
      if (cover) captureHeroCover(bookId, cover, { direction: 'forward' });
    } catch { /* 捕获失败静默降级 */ }
  }, true);
}

/**
 * 顺序导入本地归档文件（E02：单本损坏绝不中断其余文件，最终汇总成功/失败明细）
 */
async function importFiles(files) {
  const list = Array.from(files || []).filter(Boolean);
  if (!list.length) return;

  showToast(`开始导入 ${list.length} 个文件…`, 'info', 2200);
  let okCount = 0;
  const failedNames = [];

  for (const file of list) {
    try {
      const res = await api.importFileUpload(file, { silent: true });
      const imported = Array.isArray(res?.imported) ? res.imported.length : 1;
      const failed = Array.isArray(res?.failed) ? res.failed.length : 0;
      if (imported > 0) okCount += imported;
      if (failed > 0 && imported === 0) failedNames.push(file.name || '未知文件');
    } catch (err) {
      failedNames.push(`${file.name || '未知文件'}（${err?.message || '导入失败'}）`);
    }
  }

  if (okCount > 0 && failedNames.length === 0) {
    haptic('success');
    showToast(`成功导入 ${okCount} 本漫画`, 'success');
  } else if (okCount > 0 && failedNames.length > 0) {
    showToast(`已导入 ${okCount} 本；${failedNames.length} 个文件跳过：${failedNames[0]}`, 'info', 4200);
  } else {
    showToast(`导入失败：${failedNames[0] || '请确认为有效 CBZ/CBR/CBT/ZIP 归档'}`, 'error', 4200);
  }

  try {
    await refreshLibraryData();
  } catch { /* ignore */ }
  if (store.route === 'library' || store.route === 'home') {
    await renderActiveView({ skipFetch: true });
  }
}

async function importPaths(paths) {
  const list = Array.from(paths || []).filter(Boolean);
  if (!list.length) return;
  const res = await api.importPaths(list);
  const okCount = Array.isArray(res?.imported) ? res.imported.length : 0;
  const failCount = Array.isArray(res?.failed) ? res.failed.length : 0;
  if (okCount > 0) {
    haptic('success');
    showToast(`成功导入 ${okCount} 本漫画${failCount ? `（${failCount} 项跳过）` : ''}`, 'success');
  } else if (failCount > 0) {
    showToast(`导入失败 ${failCount} 项，请检查文件格式`, 'error');
  }
  try {
    await refreshLibraryData();
  } catch { /* ignore */ }
  if (store.route === 'library' || store.route === 'home') {
    await renderActiveView({ skipFetch: true });
  }
}

// 供所有子视图共享的能力集（彻底避免循环依赖）
const actions = {
  openReader(opts) {
    return openReader(opts, actions);
  },
  openGlossaryDrawer(workId, workTitle, extra) {
    return openGlossaryDrawer(workId, workTitle, extra);
  },
  openCharactersDrawer(workId, workTitle, extra) {
    return openCharactersDrawer(workId, workTitle, extra);
  },
  openMigrationModal(opts) {
    return openMigrationModal(opts);
  },
  openOnlineMangaModal(sourceId, mangaSummary, options) {
    return openOnlineMangaModal(sourceId, mangaSummary, actions, options);
  },
  openWebVerifyDialog(diag, sourceId, onDone) {
    return openWebVerifyDialog(diag, sourceId, onDone);
  },
  openCommandPalette() {
    return openCommandPalette();
  },
  importFiles,
  importPaths,
  refreshCurrentView() {
    return renderActiveView({ skipFetch: false });
  },
};

function bindShellEvents() {
  initCommandPalette();
  // 只在真正从阅读器返回列表时刷新进度，保持当前滚动位置。
  const reader = document.getElementById('reader-root');
  if (reader) new MutationObserver(() => {
    if (reader.hidden && store.route === 'updates') {
      const seq = renderSeq;
      // Saving the final page emits library_changed, not updates_changed.
      // Read the projected group counters only after the last write settles.
      afterProgress().then(() => {
        if (seq === renderSeq && store.route === 'updates' && !isReaderOpen()) renderActiveView();
      });
      return;
    }
    if (reader.hidden && ['library', 'home'].includes(store.route)) {
      // Per-source progress callbacks do not contain the projected cross-edition shelf.
      renderActiveView({ skipFetch: classic });
    }
  }).observe(reader, { attributes: true, attributeFilter: ['hidden'] });

  // v8.0 · 前向 Hero 封面捕获（点击书架/继续阅读封面的瞬间记录飞跃源）
  bindHeroCapture();

  // v8.0 · 分段胶囊切换触觉：document 级捕获委托一次绑定全局生效
  // （液态 pill 自愈的 MutationObserver 不处理触觉，避免重复监听）
  document.addEventListener('click', (e) => {
    try {
      const item = e.target instanceof Element ? e.target.closest('.segmented-item') : null;
      if (item) haptic('selection');
    } catch { /* 触觉失败静默 */ }
  }, true);

  const onNavClick = (e) => {
    const cmdBtn = e.target.closest('[data-cmd-open]');
    if (cmdBtn) {
      const shelfSearch = document.querySelector('#view-root .sumi-find');
      if (shelfSearch && ['library', 'home'].includes(store.route)) shelfSearch.click();
      else openCommandPalette();
      return;
    }
    const btn = e.target.closest('[data-nav]');
    if (!btn) return;
    const target = btn.dataset.nav;
    haptic('light');
    if (target === 'downloads') return navigate('settings', { pane: 'storage' });
    if (target === store.route) {
      if (target === 'home' || target === 'library') {
        window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'instant' : 'smooth' });
        return;
      }
      renderActiveView();
    } else {
      navigate(target);
    }
  };

  document.querySelector('.sidebar-brand')?.addEventListener('click', onNavClick);
  document.getElementById(classic ? 'sidebar-links' : 'folio-side')?.addEventListener('click', onNavClick);
  window.addEventListener('resize', syncLiquidNavIndicators, { passive: true });
  if (classic) {
    const updateEdge = () => document.documentElement.classList.toggle('sumi-scrolled', window.scrollY > 8);
    updateEdge();
    window.addEventListener('scroll', updateEdge, { passive: true });
  }

  document.querySelector('.sumi-settings')?.addEventListener('click', onNavClick);
  document.getElementById('bottom-nav')?.addEventListener('click', onNavClick);

  document.getElementById('sidebar-night-toggle')?.addEventListener('click', async () => {
    await updateAppSettings({ night_override: !store.appSettings.night_override });
    haptic('light');
    renderNavigation();
  });

  // 订阅路由与主题变更
  store.subscribe((topic) => {
    if (topic === 'route') {
      captureHeroForRouteExit();
      renderActiveView();
    } else if (topic === 'update-count') {
      renderNavigation();
    } else if (topic === 'incognito') {
      shelfHabit.privacyChanged();
      homeView = shelfView();
      if (store.route !== 'home') return;
      if (store.incognito) document.querySelectorAll('.position-notice, .position-status').forEach(node => node.remove());
      if (!isReaderOpen()) renderActiveView();
    } else if (topic === 'theme') {
      renderNavigation();
      pulseHeaderFrog('wink');
    }
  });

  // 全局拖拽导入 CBZ / CBR / CBT / ZIP
  const dropOverlay = document.getElementById('dropzone-overlay');
  const dropIcon = document.getElementById('dropzone-icon');
  if (dropIcon) dropIcon.innerHTML = milkFrogMark('welcoming');

  let dragDepth = 0;
  const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');

  window.addEventListener('dragenter', (e) => {
    if (isReaderOpen() || !hasFiles(e)) return;
    e.preventDefault();
    dragDepth += 1;
    if (dropOverlay) dropOverlay.hidden = false;
  });

  window.addEventListener('dragover', (e) => {
    if (isReaderOpen() || !hasFiles(e)) return;
    e.preventDefault();
  });

  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0 && dropOverlay) dropOverlay.hidden = true;
  });

  window.addEventListener('drop', async (e) => {
    if (isReaderOpen() || !hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    if (dropOverlay) dropOverlay.hidden = true;
    const files = e.dataTransfer?.files;
    if (files && files.length > 0) {
      await importFiles(files);
    }
  });
}

function bindSseEvents() {
  const statusEl = document.getElementById('sidebar-sse-status');
  sse.onStatus((connected) => {
    if (!statusEl) return;
    statusEl.classList.toggle('is-offline', !connected);
    const txt = statusEl.querySelector('.status-text');
    if (txt) txt.textContent = connected ? '已连接' : '重连中…';
    statusEl.title = connected ? '书库实时同步已连接' : '正在重新连接书库';
  });

  sse.on('library_changed', async () => {
    try {
      await refreshLibraryData();
      if (['library', 'home'].includes(store.route) && !isReaderOpen()) {
        await renderActiveView({ skipFetch: classic });
      }
    } catch { /* ignore */ }
  });

  const syncUpdatesFromSse = async () => {
    try {
      await refreshUpdatesData();
      if (store.route === 'updates' && !isReaderOpen()) {
        await renderActiveView({ skipFetch: true });
      }
    } catch { /* ignore */ }
  };
  sse.on('updates_checked', syncUpdatesFromSse);
  sse.on('updates_changed', syncUpdatesFromSse);

  sse.on('download_updated', async (payload) => {
    if (Array.isArray(payload?.tasks)) {
      updateDownloadsInSettings(payload.tasks);
      return;
    }
    if (payload && payload.id) {
      const idx = store.downloads.findIndex((t) => t.id === payload.id);
      if (idx >= 0) store.downloads[idx] = { ...store.downloads[idx], ...payload };
      else store.downloads.unshift(payload);
      updateDownloadsInSettings(store.downloads);
      return;
    }
    try {
      const fresh = await api.getDownloads();
      updateDownloadsInSettings(Array.isArray(fresh?.tasks) ? fresh.tasks : []);
    } catch { /* ignore */ }
  });

  sse.on('incognito_changed', (payload) => {
    if (payload && typeof payload.incognito === 'boolean') {
      store.incognito = payload.incognito;
      syncIncognitoBanner();
    }
  });

  sse.connect();
}

async function hydrateAppSettings() {
  try {
    const [appCfg, health, trCfg] = await Promise.all([
      api.getAppSettings().catch(() => null),
      api.getHealth().catch(() => null),
      api.getTranslateConfig().catch(() => null),
    ]);
    if (trCfg && typeof trCfg === 'object') {
      store.translateConfig = trCfg;
    }
    if (health) {
      store.health = health;
      if (typeof health.incognito === 'boolean') {
        store.incognito = health.incognito;
        syncIncognitoBanner();
      }
      const brand = document.querySelector('.sidebar-brand');
      if (brand) brand.title = '页间';
    }
    if (appCfg && typeof appCfg === 'object') {
      const patch = {};
      if (appCfg.theme && VALID_THEMES.includes(appCfg.theme)) patch.theme = appCfg.theme;
      if (typeof appCfg.night_mode_override === 'boolean') patch.night_mode_override = appCfg.night_mode_override;
      else if (typeof appCfg.night_override === 'boolean') patch.night_override = appCfg.night_override;
      else if (typeof appCfg.temp_night_mode === 'boolean') patch.night_override = appCfg.temp_night_mode;
      if (appCfg.default_translate_mode) patch.default_translate_mode = appCfg.default_translate_mode;
      if (appCfg.auto_update_interval_hours !== undefined) {
        patch.auto_update_interval_hours = appCfg.auto_update_interval_hours;
      } else if (appCfg.auto_update_hours !== undefined) {
        patch.auto_update_hours = appCfg.auto_update_hours;
      }
      if (appCfg.library_view === 'grid' || appCfg.library_view === 'list') {
        setLibraryViewMode(appCfg.library_view, { syncServer: false });
      }
      if (appCfg.library_sort) {
        setLibrarySort(appCfg.library_sort, { syncServer: false });
      }
      if (Object.keys(patch).length > 0) {
        await updateAppSettings(patch, { syncServer: false });
      }
    }
  } catch {
    // 离线容错，沿用本地偏好
  }

  // 静默拉取追更未读数角标
  refreshUpdatesData().catch(() => {});
}

async function bootstrap() {
  initAuthToken();
  setApiErrorNotifier(showToast);
  applyThemeDom();
  // Do not briefly render a private cover while the library changes origin.
  try {
    await initializeVault();
  } catch {
    const root = document.getElementById('view-root');
    root.innerHTML = '<section class="shelf-loading" role="alert"><p>暂时无法核对私密书房，书架已隐藏。</p><button class="btn btn-primary" type="button">重新加载</button></section>';
    root.querySelector('button').onclick = () => window.location.reload();
    return;
  }
  void restoreUiSystem();
  initAppIcon();
  if (classic) playMugiIntro();
  else mountFolioNav();
  bindShellEvents();
  installSegmentedViewWatcher();
  renderNavigation();
  bindSseEvents();
  watchMigrationProgress();

  // 先并行拉取应用设置与首屏书库，做到毫秒级呈现
  await Promise.all([
    hydrateAppSettings(),
    renderActiveView().finally(() => { if (classic) signalIntroReady(); }),
  ]);
}

bootstrap();
