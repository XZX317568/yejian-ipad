/* ==========================================================================
   页间 v6 · 全局状态、主题/临时夜读(E22)、Toast、Modal/Sheet 与通用工具
   ========================================================================== */

import { api } from './api.js';
import { iconHtml } from './icons.js';

export const VALID_THEMES = ['pure_white', 'warm_paper', 'soft_gray', 'oled_black'];
const UI_PREFS_STORAGE = 'yejian_v6_ui_prefs';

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

export const store = {
  // 主路由：library | updates | discover | settings | detail
  route: 'library',
  routeParams: {},
  previousRoute: 'library',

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
  root.setAttribute('data-theme', theme);
  root.setAttribute('data-night-override', store.appSettings.night_override ? '1' : '0');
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

// ── 全局 Toast 轻提示 ──
export function showToast(message, type = 'info', durationMs = 2800) {
  const root = document.getElementById('toast-root');
  if (!root || !message) return;
  const el = document.createElement('div');
  el.className = `toast is-${type}`;
  const iconName = type === 'error' ? 'alert' : (type === 'success' ? 'check-circle' : 'info');
  el.innerHTML = `${iconHtml(iconName, 'icon-sm')}<span>${esc(message)}</span>`;
  root.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(-8px)';
    el.style.transition = 'opacity 180ms ease, transform 180ms ease';
    setTimeout(() => el.remove(), 200);
  }, durationMs);
}

// ── 全局 Modal / Sheet 管理器 ──
let activeModalClose = null;

export function closeModal() {
  const root = document.getElementById('modal-root');
  if (root) root.innerHTML = '';
  if (activeModalClose) {
    const fn = activeModalClose;
    activeModalClose = null;
    fn();
  }
}

export function openModal({ title, bodyHtml = '', footerHtml = '', sheet = false, wide = false, onMount = null, onClose = null }) {
  closeModal();
  const root = document.getElementById('modal-root');
  if (!root) return null;

  const backdrop = document.createElement('div');
  backdrop.className = `modal-backdrop ${sheet ? 'is-sheet' : ''}`;
  backdrop.innerHTML = `
    <div class="modal-panel ${wide ? 'is-wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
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
    if (onClose) onClose();
  };

  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop || e.target.closest('[data-modal-close]')) {
      closeModal();
    }
  });

  root.appendChild(backdrop);
  const panel = backdrop.querySelector('.modal-panel');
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
    case 'degraded': return { text: '限流/降级', cls: 'badge-amber' };
    case 'offline': return { text: '离线', cls: 'badge-red' };
    case 'broken': return { text: '源异常', cls: 'badge-red' };
    default: return { text: '就绪', cls: 'badge-neutral' };
  }
}
