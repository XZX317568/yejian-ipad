/* ==========================================================================
   页间 v6 · 全局状态、主题/临时夜读(E22)、Toast、Modal/Sheet 与通用工具
   ========================================================================== */

import { api } from './api.js';
import { iconHtml } from './icons.js';
import { milkFrogHeadMark } from './mugi.js';
import { bridge } from './bridge.js';
import { attachSheetDrag, enhanceSegmented, haptic } from './motion.js';

export const VALID_THEMES = ['pure_white', 'warm_paper', 'soft_gray', 'oled_black'];
const UI_PREFS_STORAGE = 'yejian_v6_ui_prefs';
const MILK_FROG_SKIN_STORAGE = 'sumi.skin.milkFrog';

export function isMilkFrogSkin() {
  try {
    return localStorage.getItem(MILK_FROG_SKIN_STORAGE) === '1';
  } catch {
    return false;
  }
}

export function setMilkFrogSkin(enabled) {
  const on = Boolean(enabled);
  try {
    if (on) localStorage.setItem(MILK_FROG_SKIN_STORAGE, '1');
    else localStorage.removeItem(MILK_FROG_SKIN_STORAGE);
  } catch { /* ignore */ }
  applyThemeDom();
  store.notify('theme');
  return on;
}

/**
 * v8.0 · 暗色/OLED 主题统一判定（根治 `theme === 'oled'` 漏判 'oled_black' 一类 bug）。
 * 按项目真实主题枚举（VALID_THEMES）精确核实：
 *   - 'oled_black' 是唯一的 OLED 枚举值；同时宽容历史/未来以 'oled' 开头的值。
 *   - isOledTheme 只管主题名本身，不看临时夜读覆盖；
 *   - isDarkReading 是「当前视觉为暗色」的合成判定（OLED 主题 或 临时夜读开启）。
 */
export function isOledTheme(theme) {
  const t = String(theme ?? store.appSettings?.theme ?? '').trim().toLowerCase();
  return t === 'oled_black' || t === 'oled' || t.startsWith('oled_') || t.startsWith('oled-');
}

export function isDarkReading(theme = store.appSettings?.theme) {
  return isOledTheme(theme) || Boolean(store.appSettings?.night_override);
}

function loadLocalUi() {
  try {
    return JSON.parse(localStorage.getItem(UI_PREFS_STORAGE) || '{}') || {};
  } catch {
    return {};
  }
}

function saveLocalUi(partial) {
  try {
    const next = { ...loadLocalUi(), ...partial };
    localStorage.setItem(UI_PREFS_STORAGE, JSON.stringify(next));
  } catch {
    // ignore
  }
}

const initialLocal = loadLocalUi();

// This is a device preference, not part of the shared AppSettings contract.
export function resolveUiSystem(value, android) {
  if (value === 'apple' || value === 'google') return value;
  return android ? 'google' : 'apple';
}

let systemChosen = false;

function applyUiSystem(value) {
  store.uiSystem = value;
  saveLocalUi({ uiSystem: value });
  applyThemeDom();
  store.notify('theme');
}

export async function restoreUiSystem() {
  // Never delay rendering for a native callback, or undo a newer selection.
  const saved = await bridge.getUiSystem().catch(() => null);
  if (!systemChosen && (saved === 'apple' || saved === 'google') && saved !== store.uiSystem) {
    applyUiSystem(saved);
  }
}

export function setUiSystem(value) {
  if ((value !== 'apple' && value !== 'google') || store.uiSystem === value) return;
  systemChosen = true;
  applyUiSystem(value);
  bridge.setUiSystem(value).catch(() => {
    showToast('界面已切换，但暂时无法保存到设备。', 'info');
  });
}

export const store = {
  // 主路由：home | library | updates | discover | settings | detail
  route: 'home',
  routeParams: {},
  previousRoute: 'home',
  uiSystem: resolveUiSystem(initialLocal.uiSystem, bridge.isAndroidNative()),

  // 应用级主题设置（严格区分 dayTheme 与临时夜读 nightOverride，根治 E22）
  appSettings: {
    theme: VALID_THEMES.includes(initialLocal.theme) ? initialLocal.theme : 'warm_paper',
    night_override: Boolean(initialLocal.night_override),
    default_translate_mode: initialLocal.default_translate_mode || 'original',
    auto_update_hours: Number(initialLocal.auto_update_hours) || 12,
  },

  // 书库视图状态（严格仅限 'grid' | 'list'，彻底无书脊模式！）
  libraryViewMode: initialLocal.libraryViewMode === 'list' ? 'list' : 'grid',
  libraryQuery: '',
  libraryCategory: '',
  librarySort: initialLocal.librarySort || 'recent',
  librarySelectionMode: false,
  selectedBookIds: new Set(),

  // 缓存的真实后端数据
  health: null,
  incognito: false,
  books: [],
  onlineWorks: [],
  onlineHistory: [],
  categories: [],
  opdsServers: [],
  trashCount: 0,
  updates: [],
  sources: [],
  suwayomiServers: [],
  aidokuRepos: [],
  jsRepos: [],
  downloads: [],
  translateConfig: null,

  // 订阅通知
  _subs: new Set(),
  subscribe(fn) {
    this._subs.add(fn);
    return () => this._subs.delete(fn);
  },
  notify(topic = 'all') {
    for (const fn of this._subs) {
      try { fn(topic); } catch (err) { console.error(err); }
    }
  },
};

/**
 * 应用主题到 <html>：
 * - data-theme 永远保持用户选定的主主题（pure_white/warm_paper/soft_gray/oled_black）
 * - data-night-override 独立控制临时夜读，关闭后立即无损回到原日间主题（根治 E22）
 */
export function applyThemeDom() {
  const root = document.documentElement;
  const theme = VALID_THEMES.includes(store.appSettings.theme) ? store.appSettings.theme : 'warm_paper';
  root.setAttribute('data-ui-system', store.uiSystem);
  root.setAttribute('data-theme', theme);
  root.setAttribute('data-night-override', store.appSettings.night_override ? '1' : '0');
  if (isMilkFrogSkin()) root.setAttribute('data-skin', 'milk_frog');
  else root.removeAttribute('data-skin');
  const metaStatus = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
  if (metaStatus) {
    const isDark = theme === 'oled_black' || store.appSettings.night_override;
    metaStatus.setAttribute('content', isDark ? 'black-translucent' : 'default');
  }
}

export async function updateAppSettings(patch, { syncServer = true } = {}) {
  const next = { ...store.appSettings };
  if (patch.theme && VALID_THEMES.includes(patch.theme)) {
    next.theme = patch.theme;
  }
  if (typeof patch.night_mode_override === 'boolean') {
    next.night_override = patch.night_mode_override;
  } else if (typeof patch.night_override === 'boolean') {
    next.night_override = patch.night_override;
  } else if (typeof patch.temp_night_mode === 'boolean') {
    next.night_override = patch.temp_night_mode;
  }
  if (patch.default_translate_mode) {
    next.default_translate_mode = patch.default_translate_mode;
  }
  if (patch.auto_update_interval_hours !== undefined) {
    next.auto_update_hours = Number(patch.auto_update_interval_hours) || 12;
  } else if (patch.auto_update_hours !== undefined) {
    next.auto_update_hours = Number(patch.auto_update_hours) || 12;
  }
  store.appSettings = next;
  saveLocalUi(next);
  applyThemeDom();
  store.notify('theme');

  if (syncServer) {
    try {
      await api.putAppSettings({
        theme: next.theme,
        night_mode_override: next.night_override,
        default_translate_mode: next.default_translate_mode,
        auto_update_interval_hours: next.auto_update_hours,
        library_view: store.libraryViewMode,
        library_sort: store.librarySort,
      });
    } catch {
      // 本地已生效，静默容忍离线
    }
  }
}

export function setLibraryViewMode(mode, { syncServer = true } = {}) {
  const safe = mode === 'list' ? 'list' : 'grid';
  store.libraryViewMode = safe;
  saveLocalUi({ libraryViewMode: safe });
  store.notify('library_prefs');
  if (syncServer) {
    api.putAppSettings({ library_view: safe }).catch(() => {});
  }
}

export function setLibrarySort(sort, { syncServer = true } = {}) {
  store.librarySort = sort || 'recent';
  saveLocalUi({ librarySort: store.librarySort });
  store.notify('library_prefs');
  if (syncServer) {
    api.putAppSettings({ library_sort: store.librarySort }).catch(() => {});
  }
}

export function navigate(route, params = {}) {
  if (route !== 'detail') {
    store.previousRoute = route;
  }
  store.route = route;
  store.routeParams = params || {};
  store.notify('route');
  const vp = document.getElementById('main-viewport');
  if (vp) vp.scrollTop = 0;
  window.scrollTo({ top: 0, behavior: 'instant' });
}

// ── 全局 Toast 轻提示（v7.5 U5 · 有语义的活物） ──
const toastExitTimers = new WeakMap();

function removeToast(el) {
  if (!el || !el.isConnected) return;
  const timer = toastExitTimers.get(el);
  if (timer) clearTimeout(timer);
  el.classList.add('is-exiting');
  el.style.pointerEvents = 'none';
  setTimeout(() => el.remove(), 220);
}

function syncToastStack() {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const toasts = Array.from(root.querySelectorAll('.toast:not(.is-exiting)'));
  const total = toasts.length;
  toasts.forEach((t, i) => {
    const depth = total - 1 - i; // 0 = 最新（栈底，最前）
    t.style.setProperty('--ts', String(Math.min(depth, 3)));
    t.style.zIndex = String(10 - depth);
  });
}

/**
 * 语义化 Toast：弹簧入场 + 描边画出 ✓ / 轻摇 / 暖点图标 +
 * 多条层叠纵深 + 横滑滑走 + 成功触感（haptic）。
 */
export function showToast(message, type = 'info', durationMs = 2800, signal) {
  const root = document.getElementById('toast-root');
  if (!root || !message || signal?.aborted) return;
  const el = document.createElement('div');
  el.className = `toast is-${type}`;
  if (isMilkFrogSkin()) {
    const frogPose = type === 'error' ? 'serious' : (type === 'success' ? 'laughing' : 'reading');
    el.classList.add('is-frog-toast');
    el.innerHTML = `<span class="toast-frog-icon" aria-hidden="true">${milkFrogHeadMark(frogPose)}</span><span>${esc(message)}</span>`;
  } else {
    const iconName = type === 'error' ? 'alert' : (type === 'success' ? 'check-circle' : 'info');
    const iconMarkup = iconHtml(iconName, 'icon-sm');
    // 用自定义 .toast-icon 容器承载，便于描边画出/轻摇等语义动效精确命中
    el.innerHTML = `${iconMarkup.replace('class="icon icon-sm"', 'class="toast-icon"')}<span>${esc(message)}</span>`;
  }
  root.appendChild(el);

  // v7.5 U5：成功反馈联动触感（iOS 原生桥存在时生效，其余环境静默）
  // v8.0：错误 Toast 同样给 error 级触觉——失败必须能被「指尖」感知
  if (type === 'success' || type === 'error') {
    try {
      haptic(type === 'error' ? 'error' : 'success');
    } catch {
      // 桥不可用时静默
    }
  }

  // 横滑滑走（横轴 1:1 跟手，松手过阈值甩出，否则弹簧回位）
  let dragX = 0;
  let startX = 0;
  let dragging = false;
  el.addEventListener('pointerdown', (e) => {
    dragging = true;
    dragX = 0;
    startX = e.clientX;
    try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  });
  el.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    dragX = e.clientX - startX;
    el.style.transition = 'none';
    el.style.setProperty('--tx-instant', `${dragX}px`);
    el.style.opacity = String(Math.max(0.25, 1 - Math.abs(dragX) / 180));
  });
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    el.style.transition = '';
    if (Math.abs(dragX) > 64) {
      // 顺方向甩出屏幕并移除
      const out = dragX > 0 ? '180px' : '-180px';
      el.style.setProperty('--tx-instant', out);
      el.style.opacity = '0';
      const timer = toastExitTimers.get(el);
      if (timer) clearTimeout(timer);
      setTimeout(() => el.remove(), 180);
    } else {
      el.style.setProperty('--tx-instant', '0px');
      el.style.opacity = '';
    }
    dragX = 0;
  };
  el.addEventListener('pointerup', endDrag);
  el.addEventListener('pointercancel', endDrag);

  const dismiss = () => removeToast(el);
  signal?.addEventListener('abort', dismiss, {once:true});
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', dismiss);
    removeToast(el);
  }, durationMs);
  toastExitTimers.set(el, timer);
  syncToastStack();
}

// ── 全局 Modal / Sheet 管理器（v7.5 U4 · 有纵深的弹簧 Sheet） ──
let activeModalClose = null;
let modalCloseTimer = 0;
let closingBackdrop = null;
let sheetDragCleanup = null;

function syncSheetDepth() {
  const app = document.getElementById('app');
  if (!app) return;
  const hasModal = Boolean(document.querySelector('#modal-root .modal-backdrop:not(.is-closing)'));
  // 阅读器开启时不做 scale-back（阅读器本身覆盖全屏，缩放会造成穿帮）
  const readerOpen = Boolean(document.getElementById('reader-root') && !document.getElementById('reader-root').hidden);
  app.classList.toggle('is-sheet-present', hasModal && !readerOpen);
}

/** 立即终结进行中的退场动画（供 openModal 抢占调用，保证新模态不被误清） */
function finalizeClosingModal() {
  if (modalCloseTimer) {
    clearTimeout(modalCloseTimer);
    modalCloseTimer = 0;
  }
  if (closingBackdrop) {
    closingBackdrop.remove();
    closingBackdrop = null;
  }
  sheetDragCleanup?.();
  sheetDragCleanup = null;
  // 退场收尾被取消时其 depth 同步也被取消，这里立即补一次，绝不残留 scale-back
  syncSheetDepth();
}

export function closeModal() {
  const root = document.getElementById('modal-root');
  const backdrop = root?.querySelector('.modal-backdrop:not(.is-closing)');
  if (!root || !backdrop) {
    // 无活跃模态：清掉残留回调即可
    if (activeModalClose) {
      const fn = activeModalClose;
      activeModalClose = null;
      try { fn(); } catch { /* ignore */ }
    }
    return;
  }

  // v7.5 U4：退场动画先行（淡出 + 滑出 240ms），结束后才清空 DOM
  finalizeClosingModal();
  closingBackdrop = backdrop;
  backdrop.classList.add('is-closing');
  sheetDragCleanup?.();
  sheetDragCleanup = null;

  if (activeModalClose) {
    const fn = activeModalClose;
    activeModalClose = null;
    try { fn(); } catch (err) { console.error(err); }
  }

  modalCloseTimer = setTimeout(() => {
    modalCloseTimer = 0;
    if (closingBackdrop === backdrop) {
      closingBackdrop = null;
      root.innerHTML = '';
    }
    syncSheetDepth();
  }, 250);
  syncSheetDepth();
}

export function openModal({ title, bodyHtml = '', footerHtml = '', sheet = false, wide = false, onMount = null, onClose = null }) {
  // 关键契约：若旧模态正在退场，立即终结其收尾计时器——新模态绝不抢救不及被清空
  finalizeClosingModal();
  const root = document.getElementById('modal-root');
  if (!root) return null;
  // 单模态架构：清掉任何仍活跃的旧模态 DOM（不走动画，直接替换）
  root.innerHTML = '';
  if (activeModalClose) {
    const fn = activeModalClose;
    activeModalClose = null;
    try { fn(); } catch { /* ignore */ }
  }

  const backdrop = document.createElement('div');
  // Long, changing lists need a real scrolling viewport. A translated half-sheet
  // leaves the bottom of its scroll range outside the phone's visible area.
  const scrollSheet = sheet === 'scroll';
  backdrop.className = `modal-backdrop ${sheet ? 'is-sheet' : ''}${scrollSheet ? ' is-scroll-sheet' : ''}`;
  backdrop.innerHTML = `
    <div class="modal-panel ${wide ? 'is-wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="modal-grabber" aria-hidden="true"></div>
      <div class="modal-header">
        <h2 class="modal-title">${esc(title)}</h2>
        <button type="button" class="icon-btn" data-modal-close aria-label="关闭">${iconHtml('close')}</button>
      </div>
      <div class="modal-body">${bodyHtml}</div>
      ${footerHtml ? `<div class="modal-footer">${footerHtml}</div>` : ''}
    </div>
  `;

  const onKeyDown = (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      closeModal();
    }
  };
  document.addEventListener('keydown', onKeyDown);

  activeModalClose = () => {
    document.removeEventListener('keydown', onKeyDown);
    sheetDragCleanup?.();
    sheetDragCleanup = null;
    if (onClose) onClose();
  };

  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop || e.target.closest('[data-modal-close]')) {
      closeModal();
    }
  });

  root.appendChild(backdrop);
  const panel = backdrop.querySelector('.modal-panel');

  // v7.5 U4：拖拽关闭（抓取条/头部/面板顶缘起手，橡皮筋阻力 + 速度/位移判定）
  if (panel) {
    sheetDragCleanup = attachSheetDrag(backdrop, panel, () => closeModal());
  }

  // v7.5 U13b：模态内分段控件自动获得液态滑动指示
  if (panel) {
    try { enhanceSegmented(panel); } catch { /* ignore */ }
  }

  syncSheetDepth();
  if (onMount) onMount(panel, closeModal);
  return panel;
}

// ── 安全转义与格式化工具 ──
export function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = n / 1024;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)} ${units[i]}`;
}

export function formatRelativeTime(tsMs) {
  if (!tsMs) return '';
  const n = Number(tsMs);
  const ms = n < 1e12 ? n * 1000 : n;
  const diff = Date.now() - ms;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function bookProgressPercent(book) {
  const total = Number(book?.page_count) || 0;
  if (total <= 0) return 0;
  if (book?.completed) return 100;
  const cur = Number(book?.current_page) || 0;
  if (cur <= 0 && !book?.last_read_at) return 0;
  return Math.min(100, Math.round(((cur + 1) / total) * 100));
}

export function ecosystemLabel(eco) {
  switch (eco) {
    case 'aidoku_wasm': return 'Aidoku (.aix)';
    case 'suwayomi_mihon': return 'Mihon (Suwayomi)';
    case 'js_extension': return 'JS 扩展源';
    case 'opds_server': return 'OPDS 自建库';
    default: return eco || '本地';
  }
}

export function syncIncognitoBanner() {
  if (typeof document === 'undefined') return;
  const active = Boolean(store.incognito);
  document.documentElement.classList.toggle('is-incognito', active);
  store.notify('incognito');
  let bar = document.getElementById('incognito-banner');
  if (!active) {
    bar?.remove();
    return;
  }
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'incognito-banner';
    bar.className = 'incognito-banner';
    bar.setAttribute('role', 'status');
    bar.setAttribute('aria-live', 'polite');
    bar.innerHTML = `
      <span class="incognito-banner-dot" aria-hidden="true"></span>
      <span class="incognito-banner-text">无痕阅读已开启 · 暂不记录阅读历史与进度</span>
      <button type="button" class="incognito-banner-exit" id="incognito-banner-exit">退出无痕</button>
    `;
    bar.querySelector('#incognito-banner-exit')?.addEventListener('click', () => {
      setGlobalIncognito(false);
    });
    document.body.appendChild(bar);
  }
}

export async function setGlobalIncognito(next, { syncServer = true } = {}) {
  const target = Boolean(next);
  store.incognito = target;
  syncIncognitoBanner();
  if (syncServer) {
    try {
      await api.setIncognito(target);
    } catch {
      // ignore transient network errors
    }
  }
  return target;
}

export function healthBadge(health) {
  switch (health) {
    case 'healthy': return { text: '正常', cls: 'badge-green' };
    case 'challenge_required': return { text: '需网页验证', cls: 'badge-amber' };
    case 'auth_required': return { text: '需登录', cls: 'badge-amber' };
    case 'incomplete': return { text: '目录不全', cls: 'badge-amber' };
    case 'disabled': return { text: '已停用', cls: 'badge-neutral' };
    case 'degraded': return { text: '限流/降级', cls: 'badge-amber' };
    case 'offline': return { text: '离线', cls: 'badge-red' };
    case 'broken': return { text: '源异常', cls: 'badge-red' };
    default: return { text: '就绪', cls: 'badge-neutral' };
  }
}
