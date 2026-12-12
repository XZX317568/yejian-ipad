/* ==========================================================================
   页间 v6 · 主应用路由、自适应导航壳层、SSE 实时联动与拖拽导入编排
   - 竖屏/分屏底部 Apple Books 悬浮毛玻璃胶囊导航 + 横屏极简左侧栏
   - 独立临时夜读快捷按钮（绝不覆盖日间主题，根治 E22）
   - 全局多文件拖拽导入（单文件损坏绝不中断其余导入，根治 E02）
   ========================================================================== */

import { api, initAuthToken, setApiErrorNotifier } from './api.js';
import { sse } from './sse.js';
import { bridge } from './bridge.js';
import { iconHtml } from './icons.js';
import {
  morphPill,
  staggerIn,
  enhanceSegmented,
  prefersReducedMotion,
} from './motion.js';
import {
  store,
  VALID_THEMES,
  applyThemeDom,
  updateAppSettings,
  setLibraryViewMode,
  setLibrarySort,
  syncIncognitoBanner,
  setGlobalIncognito,
  navigate,
  showToast,
  esc,
} from './state.js';
import { renderLibraryView, refreshLibraryData } from './views/library.js';
import { renderDetailView } from './views/detail.js';
import { renderUpdatesView, refreshUpdatesData } from './views/updates.js';
import {
  renderDiscoverView,
  openWebVerifyDialog,
  openOnlineMangaModal,
  openMigrationModal,
} from './views/discover.js';
import { openReader, isReaderOpen } from './views/reader.js';
import { openGlossaryDrawer, openCharactersDrawer } from './views/translate-overlay.js';
import { renderSettingsView, updateDownloadsInSettings } from './views/settings.js';
import {
  initCommandPalette,
  openCommandPalette,
  getShortcutLabel,
} from './views/command-palette.js';

const NAV_ITEMS = [
  { id: 'library', label: '书库', icon: 'library', activeIcon: 'library-fill' },
  { id: 'updates', label: '追更', icon: 'updates', activeIcon: 'updates-fill' },
  { id: 'discover', label: '探索', icon: 'compass', activeIcon: 'compass-fill' },
  { id: 'settings', label: '设置', icon: 'settings', activeIcon: 'settings-fill' },
];

let renderSeq = 0;

/* ── v7.5 U2 · 液态导航指示器状态 ── */
let lastNavTab = null;
let lastUnreadBadgeText = '';
let sidebarResizeObserved = false;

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
function syncLiquidNavIndicators() {
  requestAnimationFrame(() => {
    const activeTab = store.route === 'detail' ? (store.previousRoute || 'library') : store.route;

    const bottomNav = document.getElementById('bottom-nav');
    if (bottomNav) {
      const active = bottomNav.querySelector(`.bottom-nav-item[data-nav="${activeTab}"]`);
      if (active) morphPill(bottomNav, '.nav-liquid-pill', active, { orientation: 'horizontal', stretch: 1.12 });
    }

    const sidebarLinks = document.getElementById('sidebar-links');
    if (sidebarLinks) {
      const active = sidebarLinks.querySelector(`.sidebar-item[data-nav="${activeTab}"]`);
      if (active) morphPill(sidebarLinks, '.sidebar-liquid-bar', active, { orientation: 'vertical', stretch: 1.1, fixedCross: true });
      if (!sidebarResizeObserved && typeof ResizeObserver === 'function') {
        sidebarResizeObserved = true;
        new ResizeObserver(() => {
          const act = sidebarLinks.querySelector('.sidebar-item.active');
          if (act) morphPill(sidebarLinks, '.sidebar-liquid-bar', act, { orientation: 'vertical', stretch: 1.1, fixedCross: true });
        }).observe(sidebarLinks);
      }
    }
  });
}

function getUnreadUpdatesTotal() {
  return (store.updates || []).reduce((sum, g) => sum + (Number(g.unread_count) || 0), 0);
}

function renderNavigation() {
  const activeTab = store.route === 'detail' ? (store.previousRoute || 'library') : store.route;
  const unreadCount = getUnreadUpdatesTotal();
  const badgeText = unreadCount > 99 ? '99+' : (unreadCount > 0 ? String(unreadCount) : '');

  const sidebarLinks = document.getElementById('sidebar-links');
  if (sidebarLinks) {
    sidebarLinks.innerHTML = NAV_ITEMS.map((item) => {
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
    const cmdBtnHtml = `
      <button type="button"
              class="bottom-nav-item bottom-nav-cmd"
              data-cmd-open
              aria-label="全局命令与极速检索"
              title="快速检索 (${esc(getShortcutLabel())})">
        ${iconHtml('search')}
        <span>搜索</span>
      </button>
    `;
    bottomNav.innerHTML = navHtml + cmdBtnHtml;
  }

  // 横屏侧栏底部极克制命令面板入口（仅首次注入）
  const sidebarFooter = document.querySelector('.sidebar-footer');
  if (sidebarFooter && !document.getElementById('sidebar-cmd-trigger')) {
    const cmdBtn = document.createElement('button');
    cmdBtn.type = 'button';
    cmdBtn.id = 'sidebar-cmd-trigger';
    cmdBtn.className = 'sidebar-cmd-btn';
    cmdBtn.setAttribute('aria-label', '打开全局命令与极速检索');
    cmdBtn.title = `快速检索 (${getShortcutLabel()})`;

    const iconWrap = document.createElement('span');
    iconWrap.className = 'cmd-icon';
    iconWrap.innerHTML = iconHtml('search', 'icon-sm');

    const labelSpan = document.createElement('span');
    labelSpan.className = 'cmd-label';
    labelSpan.textContent = '快速检索';

    const kbdSpan = document.createElement('kbd');
    kbdSpan.className = 'cmd-kbd';
    kbdSpan.textContent = getShortcutLabel();

    cmdBtn.appendChild(iconWrap);
    cmdBtn.appendChild(labelSpan);
    cmdBtn.appendChild(kbdSpan);
    cmdBtn.addEventListener('click', () => openCommandPalette());
    sidebarFooter.insertBefore(cmdBtn, sidebarFooter.firstChild);
  }

  // 同步侧栏独立临时夜读开关外观
  const nightBtn = document.getElementById('sidebar-night-toggle');
  const nightIcon = document.getElementById('sidebar-night-icon');
  if (nightBtn) {
    const on = Boolean(store.appSettings.night_override);
    nightBtn.setAttribute('aria-pressed', String(on));
    const labelEl = nightBtn.querySelector('.night-label');
    if (labelEl) labelEl.textContent = on ? '退出临时夜读' : '临时夜读';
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

  if (canChoreograph) {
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
  if (canChoreograph) {
    staggerIn(container, STAGGER_SELECTOR, { dy: 12, step: 28, maxItems: 12, duration: 260 });
  }
  try {
    enhanceSegmented(container);
  } catch {
    // ignore
  }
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
    bridge.haptic('success');
    showToast(`成功导入 ${okCount} 本漫画`, 'success');
  } else if (okCount > 0 && failedNames.length > 0) {
    showToast(`已导入 ${okCount} 本；${failedNames.length} 个文件跳过：${failedNames[0]}`, 'info', 4200);
  } else {
    showToast(`导入失败：${failedNames[0] || '请确认为有效 CBZ/CBR/CBT/ZIP 归档'}`, 'error', 4200);
  }

  try {
    await refreshLibraryData();
  } catch { /* ignore */ }
  if (store.route === 'library') {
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
    bridge.haptic('success');
    showToast(`成功导入 ${okCount} 本漫画${failCount ? `（${failCount} 项跳过）` : ''}`, 'success');
  } else if (failCount > 0) {
    showToast(`导入失败 ${failCount} 项，请检查文件格式`, 'error');
  }
  try {
    await refreshLibraryData();
  } catch { /* ignore */ }
  if (store.route === 'library') {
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
  openOnlineMangaModal(sourceId, mangaSummary) {
    return openOnlineMangaModal(sourceId, mangaSummary, actions);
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

  const onNavClick = (e) => {
    const cmdBtn = e.target.closest('[data-cmd-open]');
    if (cmdBtn) {
      openCommandPalette();
      return;
    }
    const btn = e.target.closest('[data-nav]');
    if (!btn) return;
    const target = btn.dataset.nav;
    bridge.haptic('light');
    if (target === store.route) {
      renderActiveView();
    } else {
      navigate(target);
    }
  };

  document.getElementById('sidebar-links')?.addEventListener('click', onNavClick);
  document.getElementById('bottom-nav')?.addEventListener('click', onNavClick);

  document.getElementById('sidebar-night-toggle')?.addEventListener('click', async () => {
    await updateAppSettings({ night_override: !store.appSettings.night_override });
    bridge.haptic('light');
    renderNavigation();
  });

  // 订阅路由与主题变更
  store.subscribe((topic) => {
    if (topic === 'route') {
      renderActiveView();
    } else if (topic === 'theme') {
      renderNavigation();
    }
  });

  // 全局拖拽导入 CBZ / CBR / CBT / ZIP
  const dropOverlay = document.getElementById('dropzone-overlay');
  const dropIcon = document.getElementById('dropzone-icon');
  if (dropIcon) dropIcon.innerHTML = iconHtml('upload', 'icon-lg');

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
    if (txt) txt.textContent = connected ? '实时同步已连接' : '离线重连中…';
  });

  sse.on('library_changed', async () => {
    try {
      await refreshLibraryData();
      if (store.route === 'library' && !isReaderOpen()) {
        await renderActiveView({ skipFetch: true });
      }
    } catch { /* ignore */ }
  });

  sse.on('updates_checked', async () => {
    try {
      await refreshUpdatesData();
      renderNavigation();
      if (store.route === 'updates' && !isReaderOpen()) {
        await renderActiveView({ skipFetch: true });
      }
    } catch { /* ignore */ }
  });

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
      const sub = document.getElementById('sidebar-sub');
      if (sub && health.version) sub.textContent = `极简静读 · ${health.version}`;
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
  refreshUpdatesData().then(() => renderNavigation()).catch(() => {});
}

async function bootstrap() {
  initAuthToken();
  setApiErrorNotifier(showToast);
  applyThemeDom();
  bindShellEvents();
  installSegmentedViewWatcher();
  renderNavigation();
  bindSseEvents();

  // 先并行拉取应用设置与首屏书库，做到毫秒级呈现
  await Promise.all([
    hydrateAppSettings(),
    renderActiveView(),
  ]);
}

bootstrap();
