/* ==========================================================================
   页间 v6.6 · Apple Spotlight / Raycast 级全局命令与极速检索面板 (⌘K / Ctrl+K)
   - 全局快捷键 ⌘K / Ctrl+K 唤起（输入法或输入框内不误抢），Esc / 点击遮罩关闭
   - ↑ / ↓ 键盘选择，Enter 执行
   - 实时模糊检索：书库作品（自动过滤私密书房 yejian_vault_ids_v1）+ 系统指令
   - 全部动态文本严格使用 textContent 防 XSS
   ========================================================================== */

import { store, navigate, updateAppSettings, setGlobalIncognito, showToast } from '../state.js';
import { bridge } from '../bridge.js';
import { iconHtml } from '../icons.js';

const VAULT_STORAGE_KEY = 'yejian_vault_ids_v1';
const PALETTE_OVERLAY_ID = 'cmd-palette-overlay';

const THEME_COMMANDS = [
  {
    id: 'theme:pure_white',
    theme: 'pure_white',
    title: '切换主题：纯净白',
    subtitle: '高对比度日间纸白 · pure_white',
    keywords: 'theme zhuti chunjingbai white light 主题 纯净白 白天',
    icon: 'sun',
  },
  {
    id: 'theme:warm_paper',
    theme: 'warm_paper',
    title: '切换主题：暖纸白',
    subtitle: '长时静读黄金纸色 · warm_paper',
    keywords: 'theme zhuti nuanzhibai warm paper sepia 主题 暖纸白 护眼',
    icon: 'sun',
  },
  {
    id: 'theme:soft_gray',
    theme: 'soft_gray',
    title: '切换主题：柔灰',
    subtitle: '低眩光柔和浅灰 · soft_gray',
    keywords: 'theme zhuti rouhui gray grey 主题 柔灰 护眼',
    icon: 'sliders',
  },
  {
    id: 'theme:oled_black',
    theme: 'oled_black',
    title: '切换主题：OLED 纯黑',
    subtitle: '暗光深邃纯黑画布 · oled_black',
    keywords: 'theme zhuti oled black dark 主题 纯黑 暗黑 夜间',
    icon: 'moon',
  },
];

const NAV_COMMANDS = [
  {
    id: 'nav:library',
    route: 'library',
    title: '前往书库',
    subtitle: '查看本地与已收藏漫画',
    keywords: 'library shuku books 书库 首页',
    icon: 'library',
  },
  {
    id: 'nav:updates',
    route: 'updates',
    title: '前往追更',
    subtitle: '查看最新章节更新动态',
    keywords: 'updates zhuigeng recent 追更 更新',
    icon: 'updates',
  },
  {
    id: 'nav:discover',
    route: 'discover',
    title: '前往探索',
    subtitle: '浏览漫画源与在线目录',
    keywords: 'discover tansuo sources 探索 书源',
    icon: 'compass',
  },
  {
    id: 'nav:settings',
    route: 'settings',
    title: '前往设置',
    subtitle: '外观、翻译模型与系统偏好',
    keywords: 'settings shezhi preferences 设置 偏好',
    icon: 'settings',
  },
];

let overlayEl = null;
let inputEl = null;
let listEl = null;
let activeIndex = 0;
let currentItems = [];
let keydownBound = false;
let lastFocusedEl = null;

function isMacLike() {
  try {
    const plat = navigator.platform || navigator.userAgent || '';
    return /Mac|iPhone|iPad|iPod/i.test(plat);
  } catch {
    return false;
  }
}

function isEditableElement(el) {
  if (!el || el === document.body || el === document.documentElement) return false;
  if (el.isContentEditable) return true;
  const tag = (el.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return Boolean(el.closest && el.closest('[contenteditable="true"]'));
}

function getVaultHiddenIds() {
  try {
    const raw = localStorage.getItem(VAULT_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return new Set(parsed.map((id) => String(id)));
    }
    if (parsed && typeof parsed === 'object') {
      return new Set(Object.keys(parsed).filter((k) => parsed[k]));
    }
    return new Set();
  } catch {
    return new Set();
  }
}

/**
 * 轻量级模糊匹配：支持连续子串（高分）与按序散落字符（子序列）匹配
 */
function fuzzyScore(text, query) {
  if (!query) return 1;
  const hay = String(text || '').toLowerCase();
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return 1;

  const exactIdx = hay.indexOf(needle);
  if (exactIdx === 0) return 100;
  if (exactIdx > 0) return 75 - Math.min(exactIdx, 40);

  let qi = 0;
  let consecutive = 0;
  let score = 0;
  for (let i = 0; i < hay.length && qi < needle.length; i += 1) {
    if (hay[i] === needle[qi]) {
      qi += 1;
      consecutive += 1;
      score += 4 + consecutive * 2;
    } else {
      consecutive = 0;
    }
  }
  return qi === needle.length ? score : 0;
}

function buildSystemCommands() {
  const nightOn = Boolean(store.appSettings?.night_override);
  const currentTheme = store.appSettings?.theme || 'warm_paper';

  const nightCmd = {
    id: 'sys:night_override',
    group: '系统指令',
    title: nightOn ? '关闭临时夜读' : '开启临时夜读',
    subtitle: nightOn ? '恢复原日间护眼主题' : '不覆盖当前日间主题，随时可退回',
    keywords: 'night yedu dark mode 临时夜读 夜间 护眼',
    icon: nightOn ? 'sun' : 'moon',
    badge: nightOn ? '已开启' : '',
    run: async () => {
      const next = !Boolean(store.appSettings?.night_override);
      await updateAppSettings({ night_override: next });
      bridge.haptic('light');
      showToast(next ? '已开启临时夜读' : '已退出临时夜读', 'info', 1800);
    },
  };

  const navList = NAV_COMMANDS.map((cmd) => ({
    id: cmd.id,
    group: '快速跳转',
    title: cmd.title,
    subtitle: cmd.subtitle,
    keywords: cmd.keywords,
    icon: cmd.icon,
    badge: store.route === cmd.route ? '当前' : '',
    run: () => {
      bridge.haptic('light');
      navigate(cmd.route);
    },
  }));

  const themeList = THEME_COMMANDS.map((cmd) => ({
    id: cmd.id,
    group: '护眼主题',
    title: cmd.title,
    subtitle: cmd.subtitle,
    keywords: cmd.keywords,
    icon: cmd.icon,
    badge: currentTheme === cmd.theme ? '使用中' : '',
    run: async () => {
      await updateAppSettings({ theme: cmd.theme });
      bridge.haptic('light');
      showToast(`已切换至${cmd.title.replace('切换主题：', '')}`, 'info', 1800);
    },
  }));

  const incognitoOn = Boolean(store.incognito);
  const incognitoCmd = {
    id: 'sys:incognito',
    group: '系统指令',
    title: incognitoOn ? '关闭全局无痕阅读' : '开启全局无痕阅读',
    subtitle: incognitoOn ? '恢复正常记录阅读进度与历史' : '开启后不记录翻页进度、历史时间线与统计',
    keywords: 'incognito wuhen private 隐私 无痕 隐身',
    icon: 'lock',
    badge: incognitoOn ? '无痕中' : '',
    run: async () => {
      const next = !Boolean(store.incognito);
      await setGlobalIncognito(next);
      bridge.haptic('light');
      showToast(next ? '已开启全局无痕阅读' : '已退出全局无痕阅读', 'info', 1800);
    },
  };

  return [nightCmd, incognitoCmd, ...navList, ...themeList];
}

function buildBookItems(query) {
  const rawBooks = Array.isArray(store.books)
    ? store.books
    : (Array.isArray(store.library) ? store.library : []);
  if (!rawBooks.length) return [];

  const hiddenIds = getVaultHiddenIds();
  const matched = [];

  for (const book of rawBooks) {
    if (!book || book.id == null) continue;
    if (hiddenIds.has(String(book.id))) continue;

    const title = String(book.title || '未命名作品');
    const author = String(book.author || '');
    const sourceName = String(book.source_name || book.source || '');
    const score = query
      ? Math.max(
          fuzzyScore(title, query) * 1.2,
          fuzzyScore(`${title} ${author} ${sourceName}`, query),
        )
      : 10;

    if (score > 0) {
      const subParts = [];
      if (author) subParts.push(author);
      if (sourceName) subParts.push(sourceName);
      if (book.chapter_count) subParts.push(`${book.chapter_count} 话`);
      matched.push({
        id: `book:${book.id}`,
        group: '书库作品',
        title,
        subtitle: subParts.join(' · ') || '本地书库作品',
        icon: 'book-open',
        badge: '直达',
        _score: score,
        run: () => {
          bridge.haptic('light');
          navigate('detail', { bookId: book.id });
        },
      });
    }
  }

  if (query) {
    matched.sort((a, b) => b._score - a._score);
  }
  return matched.slice(0, query ? 12 : 6);
}

function queryItems(rawQuery) {
  const query = String(rawQuery || '').trim();
  const books = buildBookItems(query);
  const sysAll = buildSystemCommands();

  const sysMatched = [];
  for (const cmd of sysAll) {
    const score = query
      ? Math.max(
          fuzzyScore(cmd.title, query) * 1.2,
          fuzzyScore(`${cmd.title} ${cmd.subtitle} ${cmd.keywords}`, query),
        )
      : 1;
    if (score > 0) {
      sysMatched.push({ ...cmd, _score: score });
    }
  }
  if (query) {
    sysMatched.sort((a, b) => b._score - a._score);
  }

  return [...books, ...sysMatched];
}

function renderList() {
  if (!listEl) return;
  listEl.replaceChildren();

  if (!currentItems.length) {
    const empty = document.createElement('div');
    empty.className = 'cmd-palette-empty';
    empty.textContent = '未找到匹配的书库作品或系统指令';
    listEl.appendChild(empty);
    return;
  }

  if (activeIndex < 0) activeIndex = 0;
  if (activeIndex >= currentItems.length) activeIndex = currentItems.length - 1;

  let lastGroup = null;
  currentItems.forEach((item, index) => {
    if (item.group !== lastGroup) {
      lastGroup = item.group;
      const groupEl = document.createElement('div');
      groupEl.className = 'cmd-palette-group';
      groupEl.textContent = item.group;
      listEl.appendChild(groupEl);
    }

    const row = document.createElement('button');
    row.type = 'button';
    row.className = index === activeIndex ? 'cmd-palette-item is-active' : 'cmd-palette-item';
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(index === activeIndex));
    row.dataset.index = String(index);

    const iconWrap = document.createElement('span');
    iconWrap.className = 'cmd-palette-item-icon';
    iconWrap.innerHTML = iconHtml(item.icon || 'info', 'icon-sm');
    row.appendChild(iconWrap);

    const copy = document.createElement('span');
    copy.className = 'cmd-palette-item-copy';

    const titleEl = document.createElement('span');
    titleEl.className = 'cmd-palette-item-title';
    titleEl.textContent = item.title;
    copy.appendChild(titleEl);

    if (item.subtitle) {
      const subEl = document.createElement('span');
      subEl.className = 'cmd-palette-item-sub';
      subEl.textContent = item.subtitle;
      copy.appendChild(subEl);
    }
    row.appendChild(copy);

    if (item.badge) {
      const badgeEl = document.createElement('span');
      badgeEl.className = 'cmd-palette-item-badge';
      badgeEl.textContent = item.badge;
      row.appendChild(badgeEl);
    }

    row.addEventListener('mouseenter', () => {
      if (activeIndex !== index) {
        activeIndex = index;
        syncActiveSelection({ scroll: false });
      }
    });

    row.addEventListener('click', () => {
      executeItem(index);
    });

    listEl.appendChild(row);
  });
}

function syncActiveSelection({ scroll = true } = {}) {
  if (!listEl) return;
  const rows = listEl.querySelectorAll('.cmd-palette-item');
  rows.forEach((row) => {
    const idx = Number(row.dataset.index);
    const isSel = idx === activeIndex;
    row.classList.toggle('is-active', isSel);
    row.setAttribute('aria-selected', String(isSel));
    if (isSel && scroll && typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'nearest' });
    }
  });
}

async function executeItem(index) {
  const item = currentItems[index];
  if (!item) return;
  closeCommandPalette();
  try {
    await item.run();
  } catch (err) {
    showToast(err?.message || '指令执行失败', 'error');
  }
}

function buildPaletteDom() {
  const overlay = document.createElement('div');
  overlay.id = PALETTE_OVERLAY_ID;
  overlay.className = 'cmd-palette-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', '全局命令与极速检索');

  const panel = document.createElement('div');
  panel.className = 'cmd-palette-panel';

  const header = document.createElement('div');
  header.className = 'cmd-palette-header';

  const searchIcon = document.createElement('span');
  searchIcon.className = 'cmd-palette-search-icon';
  searchIcon.innerHTML = iconHtml('search', 'icon-sm');
  header.appendChild(searchIcon);

  const input = document.createElement('input');
  input.type = 'search';
  input.className = 'cmd-palette-input';
  input.placeholder = '搜索书库作品、切换主题或快速跳转…';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.setAttribute('aria-label', '搜索书库作品或系统指令');
  header.appendChild(input);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'cmd-palette-close';
  closeBtn.setAttribute('aria-label', '关闭命令面板');
  closeBtn.innerHTML = iconHtml('close', 'icon-sm');
  closeBtn.addEventListener('click', () => closeCommandPalette());
  header.appendChild(closeBtn);

  const list = document.createElement('div');
  list.className = 'cmd-palette-list';
  list.setAttribute('role', 'listbox');

  const footer = document.createElement('div');
  footer.className = 'cmd-palette-footer';

  const hintNav = document.createElement('span');
  hintNav.className = 'cmd-palette-hint';
  hintNav.textContent = '↑↓ 选择';
  footer.appendChild(hintNav);

  const hintEnter = document.createElement('span');
  hintEnter.className = 'cmd-palette-hint';
  hintEnter.textContent = 'Enter 执行';
  footer.appendChild(hintEnter);

  const hintEsc = document.createElement('span');
  hintEsc.className = 'cmd-palette-hint';
  hintEsc.textContent = 'Esc 关闭';
  footer.appendChild(hintEsc);

  panel.appendChild(header);
  panel.appendChild(list);
  panel.appendChild(footer);
  overlay.appendChild(panel);

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) {
      closeCommandPalette();
    }
  });

  input.addEventListener('input', () => {
    activeIndex = 0;
    currentItems = queryItems(input.value);
    renderList();
  });

  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!currentItems.length) return;
      activeIndex = (activeIndex + 1) % currentItems.length;
      syncActiveSelection();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!currentItems.length) return;
      activeIndex = (activeIndex - 1 + currentItems.length) % currentItems.length;
      syncActiveSelection();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      executeItem(activeIndex);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeCommandPalette();
    }
  });

  overlayEl = overlay;
  inputEl = input;
  listEl = list;
  return overlay;
}

export function isCommandPaletteOpen() {
  return Boolean(overlayEl && overlayEl.isConnected);
}

export function openCommandPalette() {
  if (isCommandPaletteOpen()) {
    if (inputEl) inputEl.focus();
    return;
  }

  lastFocusedEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const overlay = buildPaletteDom();
  document.body.appendChild(overlay);

  activeIndex = 0;
  currentItems = queryItems('');
  renderList();

  bridge.haptic('light');
  requestAnimationFrame(() => {
    if (inputEl) inputEl.focus();
  });
}

export function closeCommandPalette() {
  if (!overlayEl) return;
  overlayEl.remove();
  overlayEl = null;
  inputEl = null;
  listEl = null;
  currentItems = [];
  activeIndex = 0;

  if (lastFocusedEl && lastFocusedEl.isConnected) {
    try {
      lastFocusedEl.focus({ preventScroll: true });
    } catch {
      // ignore
    }
  }
  lastFocusedEl = null;
}

export function toggleCommandPalette() {
  if (isCommandPaletteOpen()) {
    closeCommandPalette();
  } else {
    openCommandPalette();
  }
}

export function getShortcutLabel() {
  return isMacLike() ? '⌘K' : 'Ctrl+K';
}

export function initCommandPalette() {
  if (keydownBound) return;
  keydownBound = true;

  document.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;

    const isCmdK = (e.metaKey || e.ctrlKey) && !e.altKey && (e.key === 'k' || e.key === 'K');
    if (isCmdK) {
      if (isCommandPaletteOpen()) {
        e.preventDefault();
        closeCommandPalette();
        return;
      }
      if (isEditableElement(e.target) || isEditableElement(document.activeElement)) {
        return;
      }
      e.preventDefault();
      openCommandPalette();
      return;
    }

    if (e.key === 'Escape' && isCommandPaletteOpen()) {
      e.preventDefault();
      e.stopPropagation();
      closeCommandPalette();
    }
  });
}
