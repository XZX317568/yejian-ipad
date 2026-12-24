/* ==========================================================================
   页间 v6.9 · 全局阅读历史时间线（Reading History Timeline）
   - 基于 store.books（兼容 store.library）中有阅读进度或 last_read_at 的作品
   - 自动读取 localStorage 私密书房列表，隐藏私密书房作品
   - 按「今天 / 昨天 / 本周 / 更早」四个时间段清晰分组排序
   - Apple Books 级克制时间线列表，>= 44px 触控热区，全量 esc() 防 XSS
   ========================================================================== */

import { api } from '../api.js';
import { iconHtml } from '../icons.js';
import { frogInteractiveArt } from '../mugi.js';
import {
  store,
  esc,
  bookProgressPercent,
  formatRelativeTime,
} from '../state.js';
import {
  onlineWorkToShelfBook,
  isOnlineShelfBook,
} from './online-shelf.js';

const VAULT_IDS_STORAGE_KEY = 'yejian_vault_ids_v1';
const DAY_MS = 86_400_000;

const TIME_BUCKETS = [
  { id: 'today', label: '今天' },
  { id: 'yesterday', label: '昨天' },
  { id: 'week', label: '本周' },
  { id: 'earlier', label: '更早' },
];

/**
 * 读取私密书房中隐藏的作品 ID 集合
 */
export function getHiddenVaultBookIds() {
  try {
    const raw = window.localStorage.getItem(VAULT_IDS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.map((id) => String(id)).filter(Boolean));
  } catch {
    return new Set();
  }
}

/**
 * 将时间戳（秒 / 毫秒 / ISO 字符串）统一解析为毫秒时间戳
 */
function parseTimestampMs(value) {
  if (value === null || value === undefined || value === '') return 0;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return 0;
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  const str = String(value).trim();
  if (!str) return 0;
  if (/^\d+(\.\d+)?$/.test(str)) {
    const num = Number(str);
    if (!Number.isFinite(num) || num <= 0) return 0;
    return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
  }
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * 确保书库数据已加载（当用户直接进入追更页切换阅读历史时兜底拉取）
 */
export async function ensureHistoryBooksLoaded() {
  const tasks = [];
  const hasLocal = (Array.isArray(store.books) && store.books.length > 0)
    || (Array.isArray(store.library) && store.library.length > 0);
  if (!hasLocal) {
    tasks.push(
      api.getLibrary({ sort: 'recent' }, { silent: true })
        .then((res) => { if (Array.isArray(res?.books)) store.books = res.books; })
        .catch(() => {}),
    );
  }
  if (typeof api.listOnlineWorks === 'function') {
    tasks.push(
      api.listOnlineWorks({ history: true }, { silent: true })
        .then((res) => { if (Array.isArray(res?.works)) store.onlineHistory = res.works; })
        .catch(() => {}),
    );
  }
  if (tasks.length) await Promise.allSettled(tasks);
  return Array.isArray(store.books) ? store.books : [];
}

function getSourceBooks(booksInput) {
  let local = [];
  if (Array.isArray(booksInput)) local = booksInput;
  else if (Array.isArray(store.books) && store.books.length > 0) local = store.books;
  else if (Array.isArray(store.library)) local = store.library;

  const onlineList = (Array.isArray(store.onlineHistory) ? store.onlineHistory : [])
    .map((w) => onlineWorkToShelfBook(w, api))
    .filter(Boolean);
  return onlineList.length ? [...local, ...onlineList] : local;
}

function hasReadingActivity(book) {
  if (!book || !book.id) return false;
  if (book.deleted_at || book.in_trash) return false;
  const lastReadMs = parseTimestampMs(book.last_read_at);
  const currentPage = Number(book.current_page) || 0;
  const pct = bookProgressPercent(book);
  return lastReadMs > 0 || currentPage > 0 || pct > 0 || Boolean(book.completed);
}

/**
 * 将有阅读记录的作品按「今天 / 昨天 / 本周 / 更早」分组排序
 */
export function buildReadingHistoryGroups(booksInput, nowMs = Date.now()) {
  const books = getSourceBooks(booksInput);
  const vaultIds = getHiddenVaultBookIds();

  const now = new Date(nowMs);
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterdayStart = todayStart - DAY_MS;
  const weekStart = todayStart - 6 * DAY_MS;

  const grouped = {
    today: [],
    yesterday: [],
    week: [],
    earlier: [],
  };

  for (const book of books) {
    if (!hasReadingActivity(book)) continue;
    if (vaultIds.has(String(book.id))) continue;

    const lastReadMs = parseTimestampMs(book.last_read_at);
    const sortTs = lastReadMs || parseTimestampMs(book.updated_at) || 0;

    let bucketId = 'earlier';
    if (lastReadMs >= todayStart) {
      bucketId = 'today';
    } else if (lastReadMs >= yesterdayStart) {
      bucketId = 'yesterday';
    } else if (lastReadMs >= weekStart) {
      bucketId = 'week';
    }

    grouped[bucketId].push({
      book,
      lastReadMs,
      sortTs,
    });
  }

  for (const key of Object.keys(grouped)) {
    grouped[key].sort((a, b) => {
      if (b.sortTs !== a.sortTs) return b.sortTs - a.sortTs;
      return String(a.book.title || '').localeCompare(String(b.book.title || ''));
    });
  }

  return TIME_BUCKETS
    .map((bucket) => ({
      id: bucket.id,
      label: bucket.label,
      items: grouped[bucket.id],
    }))
    .filter((group) => group.items.length > 0);
}

function formatProgressMeta(book, lastReadMs) {
  const total = Number(book.page_count) || 0;
  const curIdx = Number(book.current_page) || 0;
  const pct = bookProgressPercent(book);
  const parts = [];

  if (isOnlineShelfBook(book)) {
    if (book.last_chapter_title) parts.push(book.last_chapter_title);
    if (total > 1) {
      const pageNum = Math.min(total, Math.max(1, curIdx + 1));
      parts.push(`第 ${pageNum}/${total} 页`);
    } else if (curIdx > 0) {
      parts.push(`第 ${curIdx + 1} 页`);
    }
    if (book.source_name) parts.push(book.source_name);
    if (lastReadMs > 0) {
      const rel = formatRelativeTime(lastReadMs);
      if (rel) parts.push(rel);
    }
    return parts.join(' · ') || '在线阅读';
  }

  if (book.completed || pct >= 100) {
    parts.push('已读完');
  } else if (total > 0) {
    const pageNum = Math.min(total, Math.max(1, curIdx + 1));
    parts.push(`第 ${pageNum} / ${total} 页`);
    if (pct > 0) parts.push(`${pct}%`);
  } else if (curIdx > 0) {
    parts.push(`第 ${curIdx + 1} 页`);
  } else {
    parts.push('最近打开');
  }

  if (lastReadMs > 0) {
    const rel = formatRelativeTime(lastReadMs);
    if (rel) parts.push(rel);
  }

  return parts.join(' · ');
}

function renderHistoryRow(entry) {
  const { book, lastReadMs } = entry;
  const bookId = String(book.id || '');
  const title = book.title || '未命名作品';
  const online = isOnlineShelfBook(book);
  const cover = online
    ? (book.cover_url || '')
    : (book.cover_url ? api.coverUrl(book.id, book.cover_url) : (book.id ? api.coverUrl(book.id) : ''));
  const pct = online ? (Number(book.progress_percent) || 0) : bookProgressPercent(book);
  const metaText = formatProgressMeta(book, lastReadMs);
  const clampedPct = Math.max(0, Math.min(100, pct));
  const isDone = Boolean(book.completed) || clampedPct >= 100;
  const openAttrs = online
    ? `data-open-remote-source="${esc(book.source_id || '')}" data-open-remote-key="${esc(book.manga_key || '')}" data-open-remote-title="${esc(title)}"`
    : `data-open-book="${esc(bookId)}"`;

  return `
    <article class="history-row ${isDone ? 'is-done' : ''}" role="listitem" data-history-book="${esc(bookId)}">
      <div class="history-cover" ${openAttrs} role="button" tabindex="0" aria-label="查看 ${esc(title)} 详情">
        <div class="book-cover">
          ${cover ? `<img src="${esc(cover)}" alt="${esc(title)}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.hidden=false;" />` : ''}
          <div class="book-cover-fallback" ${cover ? 'hidden' : ''}>${esc(title)}</div>
        </div>
      </div>
      <div class="history-info" ${openAttrs} role="button" tabindex="0">
        <div class="history-title-row">
          <span class="history-title">${esc(title)}</span>
          ${online ? '<span class="badge badge-neutral history-online-badge">在线</span>' : ''}
        </div>
        <div class="history-meta">${esc(metaText)}</div>
        <div class="history-progress-wrap" aria-hidden="true">
          <div class="history-progress-track">
            <div class="history-progress-fill ${isDone ? 'is-done' : ''}" style="width:${clampedPct}%"></div>
          </div>
        </div>
      </div>
      <div class="history-actions">
        <button type="button"
                class="history-resume-btn"
                data-action="${online ? 'history-resume-online' : 'history-resume'}"
                data-book-id="${esc(bookId)}"
                ${online ? `data-work-key="${esc(book.work_key || '')}"` : ''}
                aria-label="继续阅读 ${esc(title)}">
          <span>续读</span>
        </button>
      </div>
    </article>
  `;
}

/**
 * 渲染全局阅读历史时间线 HTML
 */
export function renderReadingHistoryHtml(booksInput) {
  const groups = buildReadingHistoryGroups(booksInput);

  if (groups.length === 0) {
    return `
      <div class="empty-state history-empty-state">
        <div class="sumi-empty-art">${frogInteractiveArt('welcoming', { size: 'quiet' })}</div>
        <h2 class="empty-title">暂无阅读历史</h2>
        <p class="empty-desc">在书库中打开并阅读漫画后，你的阅读进度会按时间段自动整理在这里，方便随时接续上次的页面。</p>
        <div class="empty-actions">
          <button type="button" class="btn btn-primary" data-action="goto-library">
            ${iconHtml('library', 'icon-sm')}<span>前往书库</span>
          </button>
        </div>
      </div>
    `;
  }

  return `
    <div class="history-timeline" aria-label="全局阅读历史时间线">
      ${groups.map((group) => `
        <section class="history-group" data-history-bucket="${esc(group.id)}" aria-label="${esc(group.label)}">
          <header class="history-group-head">
            <h2 class="history-group-title">${esc(group.label)}</h2>
            <span class="history-group-count">${group.items.length} 部</span>
          </header>
          <div class="history-list" role="list">
            ${group.items.map((entry) => renderHistoryRow(entry)).join('')}
          </div>
        </section>
      `).join('')}
    </div>
  `;
}
