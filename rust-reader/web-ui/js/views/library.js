// Sumi 书库与首页共用同一份阅读记录、导入流程和私密书房过滤。

import { api } from '../api.js';
import { sse } from '../sse.js';
import { openMigrationImport, openMigrationLibrary, openMigrationWork, progressText, resumeMigrationWork } from './migration.js';
import { loadLibraryShelves, watchLibraryRefresh } from './library-data.js';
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
  vaultSaved,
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
import {
  isBookReading, isBookCompleted, shelfPercent, pickResumeBooks,
  renderHomeShelf, displayBookTitle,
} from './library-resume.js?sumi=3';
import { hydrateCoverFitAdaptive } from '../cover-fit.js';
import { frogInteractiveArt, bindFrogInteractions, shelfPeekerHtml, bindShelfPeeker } from '../mugi.js';
import { isMilkFrogSkin } from '../state.js';
import { libraryHeader, bindLibraryHeader } from './library-controls.js?sumi=3';
import {
  isOnlineShelfBook,
  mergeUnifiedShelfBooks,
  resumeOnlineWork,
  openOnlineWorkMenuModal,
} from './online-shelf.js';

export { refreshLibraryData } from './library-data.js';

/* ── v7.5 · U8 心形迸发：弹簧跳动 + 粒子 + 中触觉（取消收藏仅回落变色 + 轻触觉） ── */
export function playHeartBurst(btn) {
  if (!btn) return;
  if (!prefersReducedMotion()) {
    const iconWrap = btn.querySelector('.icon') || btn;
    iconWrap.classList.remove('heart-pop');
    void iconWrap.offsetWidth;
    iconWrap.classList.add('heart-pop');
    const colors = isMilkFrogSkin() ? ['#FFCA41', '#80AF5F', '#F76051', '#FFF0BE'] : undefined;
    burstParticles(btn, { count: 10, shape: 'dot', spread: 34, duration: 560, ...(colors ? { colors } : {}) });
  }
  // v8.0：收藏爆破是情感高峰节点，medium 级才配得上粒子绽放
  haptic('medium');
}

// Use the same book menu for touch, context click and keyboard. Bind to the
// grid itself so replacing a view also removes its gesture handlers.
function bindShelfMenus(grid) {
  let press;
  let opened;
  function cancel() {
    clearTimeout(press?.timer);
    press = null;
  }
  function show(card) {
    const held = Boolean(press);
    cancel();
    if (!card.isConnected || opened === card) return;
    opened = card;
    card.querySelector('.book-card-inline-menu')?.click();
    if (!held) return;

    // On touch release, the browser may retarget a compatibility click to
    // the newly created sheet or its backdrop, outside the original grid.
    // Only guard this gesture. A fresh press or keyboard action always wins.
    const guard = new AbortController();
    const opts = {capture: true, signal: guard.signal};
    const release = () => guard.abort();
    for (const name of ['pointerdown', 'keydown', 'pagehide', 'blur']) {
      window.addEventListener(name, release, opts);
    }
    window.addEventListener('click', event => {
      if (!event.isTrusted || (!event.detail && !event.pointerType)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      release();
    }, opts);
  }
  grid.addEventListener('pointerdown', e => {
    cancel();
    opened = null;
    if (!e.isPrimary || e.button !== 0 || e.pointerType === 'mouse') return;
    const card = e.target.closest('.sumi-book');
    if (!card || e.target.closest('.book-card-inline-menu')) return;
    press = { x: e.clientX, y: e.clientY, timer: setTimeout(() => show(card), 520) };
  });
  grid.addEventListener('pointermove', e => {
    if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10) cancel();
  });
  for (const event of ['pointerup', 'pointercancel', 'pointerleave']) grid.addEventListener(event, cancel);
  grid.addEventListener('contextmenu', e => {
    const card = e.target.closest('.sumi-book');
    if (!card) return;
    e.preventDefault();
    show(card);
  });
  grid.addEventListener('keydown', e => {
    opened = null;
    if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return;
    const card = e.target.closest('.sumi-book');
    if (!card) return;
    e.preventDefault();
    show(card);
  });
  grid.addEventListener('click', e => {
    if (opened?.contains(e.target) && e.detail) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
}

let drawTicket = 0;
let searchDebounce = null;
let isComposing = false;
let currentSeriesMap = new Map();
let currentDuplicateGroups = [];

const SMART_COLLECTION_STORAGE_KEY = 'yejian_v6_smart_collection';
const SMART_COLLECTIONS = [
  { id: 'all', label: '全部' },
  { id: 'reading', label: '在读' },
  { id: 'online', label: '在线追更' },
  { id: 'unread', label: '未开始' },
  { id: 'completed', label: '已读完' },
  { id: 'local', label: '本地' },
  { id: 'favorites', label: '收藏' },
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

function isBookUnread(book) {
  return !isBookCompleted(book) && !isBookReading(book);
}

function isBookLocal(book) {
  if (isOnlineShelfBook(book)) return false;
  const src = String(book?.source_id || book?.source || '').trim().toLowerCase();
  const eco = String(book?.ecosystem || '').trim().toLowerCase();
  if (src && src !== 'local' && src !== 'archive' && src !== 'file') return false;
  if (eco && eco !== 'local' && eco !== 'archive') return false;
  return true;
}

function matchSmartCollection(book, collectionId) {
  switch (collectionId) {
    case 'reading': return isBookReading(book);
    case 'online': return isOnlineShelfBook(book);
    case 'unread': return isBookUnread(book);
    case 'completed': return isBookCompleted(book);
    case 'local': return isBookLocal(book);
    case 'favorites': return Boolean(book.favorite);
    default: return true;
  }
}

function computeSmartCollectionCounts(books) {
  const counts = { all: books.length, reading: 0, online: 0, unread: 0, completed: 0, local: 0, favorites: 0 };
  for (const book of books) {
    if (isBookCompleted(book)) counts.completed += 1;
    else if (isBookReading(book)) counts.reading += 1;
    else counts.unread += 1;
    if (isOnlineShelfBook(book)) counts.online += 1;
    if (isBookLocal(book)) counts.local += 1;
    if (book.favorite) counts.favorites += 1;
  }
  return counts;
}

// Only a failed draw needs to listen. The local service can also reconnect
// without a browser offline/online transition.
let stopRecovery;
function watchRecovery(retry) {
  window.addEventListener('online', retry);
  const disconnect = sse.on('connected', retry);
  const unsubscribe = store.subscribe(topic => {
    if (topic === 'route') stopRecovery?.();
  });
  stopRecovery = () => {
    window.removeEventListener('online', retry);
    disconnect();
    unsubscribe();
    stopRecovery = null;
  };
}

function renderLibraryFailure(localFailed, migrationFailed, cached) {
  const name = localFailed ? migrationFailed ? '书库' : '本地书库' : '迁入书架';
  return `<div class="diag-card" style="margin-bottom:var(--sp-4)">
    <div class="diag-copy" role="status">
      <div class="diag-title">暂时无法读取${name}</div>
      <p class="diag-msg">${cached ? `${name}显示的是上次读取的内容。` : '请检查页间本地服务后重试。'}</p>
    </div>
    <button type="button" class="btn btn-secondary" data-action="retry-library">重试</button>
  </div>`;
}

function renderCover(book, extraInner = '') {
  const url = isOnlineShelfBook(book)
    ? (book.cover_url || '')
    : api.coverUrl(book.id, book.cover_url);
  return `
    <div class="book-cover">
      ${url ? `<img src="${esc(url)}" alt="${esc(book.title)}" loading="lazy"
           onerror="this.style.display='none';this.nextElementSibling.hidden=false;" />` : ''}
      <div class="book-cover-fallback" ${url ? 'hidden' : ''}>${esc(book.title)}</div>
      ${extraInner}
    </div>
  `;
}

function renderEmptyArt(kind) {
  const pose = kind === 'search' ? 'searching' : kind === 'vault' ? 'peeking' : 'sleeping';
  return '<div class="sumi-empty-art">' + frogInteractiveArt(pose, { size: 'quiet' }) + '</div>';
}

function renderMigratedShelf({ total, recent }, standalone, stale, home) {
  const summary = recent && `<strong>${esc(recent.title)}</strong><span class="sumi-caption">${esc(progressText(recent.progress))}</span>`;
  return `<section class="sumi-migrated${standalone ? ' is-standalone' : ''}" aria-label="迁入书架">
    <div class="sumi-section-heading">
      <h2 class="sumi-heading">迁入书架${stale ? '' : ` · ${total} 部`}</h2>
      ${home && recent ? '<button type="button" class="sumi-browse" data-cancel-resume hidden>取消打开</button>' : ''}
      <button type="button" class="sumi-browse" data-action="migration-library">查看全部 ${iconHtml('chevron-right', 'icon-sm')}</button>
    </div>
    ${!recent ? '' : home ? `<div class="sumi-migrated-recent">
      <button type="button" class="sumi-migrated-title" data-action="migration-recent-detail" title="作品与历史">${summary}</button>
      <button type="button" class="sumi-continue" data-action="migration-recent" aria-label="续读 ${esc(recent.title)}">续读</button>
    </div>` : `<button type="button" class="sumi-migrated-recent" data-action="migration-recent">
      <span>${summary}</span><span class="sumi-continue">续读</span>
    </button>`}
    ${standalone ? `<div class="empty-actions">
      <button type="button" class="btn btn-secondary" data-action="migration-import">导入备份</button>
      <button type="button" class="btn btn-secondary" data-action="import-local">导入本地漫画</button>
    </div>` : ''}
  </section>`;
}

let pendingResume;

async function continueFromHome(container, trigger, actions, id) {
  if (pendingResume) return;
  const controller = pendingResume = new AbortController();
  const { signal } = controller;
  const cancel = container.querySelector('[data-cancel-resume]');
  const browse = container.querySelector('[data-action="migration-library"]');
  trigger.disabled = true;
  trigger.textContent = '打开中…';
  trigger.setAttribute('aria-busy', 'true');
  // Android's system Back clicks the current view's [data-action="back"].
  cancel.dataset.action = 'back';
  cancel.hidden = false;
  browse.hidden = true;
  const stop = () => controller.abort();
  const timeout = setTimeout(() => {
    stop();
    showToast('读取超时，请再次点续读或点书名查看历史。', 'error');
  }, 20000);
  const unsubscribe = store.subscribe(topic => { if (topic === 'route') stop(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') stop(); }, { signal });
  document.addEventListener('click', e => { if (!trigger.contains(e.target)) stop(); }, { capture: true, signal });
  window.addEventListener('pagehide', stop, { signal });
  signal.addEventListener('abort', () => {
    clearTimeout(timeout);
    unsubscribe();
    pendingResume = null;
    cancel.hidden = true;
    browse.hidden = false;
    delete cancel.dataset.action;
    trigger.disabled = false;
    trigger.removeAttribute('aria-busy');
    trigger.textContent = '续读';
  });
  try { await resumeMigrationWork(actions, id, signal); }
  finally { stop(); }
}

function renderEmptyState(hasFilter, vaultMode, canMigrate) {
  if (vaultMode) {
    return `
      <div class="empty-state">
        ${renderEmptyArt('vault')}
        <h2 class="empty-title">书房里还静悄悄的</h2>
        <p class="empty-desc">在主书库点开书名旁的「···」，或用「多选」批量移入，它们就会安心住进来，未解锁时彻底隐身。</p>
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
        <h2 class="empty-title">没有找到漫画</h2>
        <p class="empty-desc">换个关键词试试，或者回到「全部」，看看书架上的所有藏书。</p>
        <div class="empty-actions">
          <button type="button" class="btn btn-primary" data-action="reset-filter">显示全部藏书</button>
        </div>
      </div>
    `;
  }
  // Multi-select queries only the local shelf, even if migrated works exist.
  if (!canMigrate) {
    return '<div class="empty-state"><h2 class="empty-title">没有可多选的本地漫画</h2></div>';
  }
  return `
    <div class="empty-state">
      ${renderEmptyArt('library')}
      <h2 class="empty-title">书库里还没有漫画</h2>
      <p class="empty-desc">从其他阅读器迁入书架，或导入本地漫画。</p>
      <div class="empty-actions">
        <button type="button" class="btn btn-primary" data-action="import-local">
          ${iconHtml('upload', 'icon-sm')}<span>导入本地漫画</span>
        </button>
        <button type="button" class="btn btn-secondary" data-action="goto-discover">
          ${iconHtml('compass', 'icon-sm')}<span>去探索</span>
        </button>
        <button type="button" class="btn btn-secondary" data-action="migration-import">
          ${iconHtml('book-open', 'icon-sm')}<span>导入备份</span>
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
              <div class="sumi-art-slot">
                ${renderCover(item.coverBook, `${badgeHtml}${progressBar}`)}
              </div>
              <div class="book-card-title">${esc(item.title)}</div>
              <div class="sumi-book-meta">
                <span>${esc(item.author || item.category || '系列合集')}</span>
                <span>${esc(metaRight)}</span>
              </div>
            </article>
          `;
        }

        const book = item.book;
        const online = isOnlineShelfBook(book);
        const selected = !online && store.selectedBookIds.has(book.id);
        const pct = shelfPercent(book);
        const selectDot = selecting && !online
          ? `<span class="book-select-dot" aria-hidden="true">${selected ? iconHtml('check', 'icon-sm') : ''}</span>`
          : '';
        const onlineBadge = !selecting && online
          ? `<span class="book-cover-badge is-online-badge">${book.unread_count > 0 ? `${book.unread_count} 话未读` : '在线'}</span>`
          : '';
        const progressBar = !selecting && pct > 0 && pct < 100
          ? `<div class="book-cover-progress"><div class="book-cover-progress-fill ${pct >= 90 ? 'is-near-done' : ''}" style="width:${pct}%"></div></div>`
          : '';
        const pageMeta = online
          ? (book.last_chapter_title || (book.unread_count > 0 ? `${book.unread_count} 话未读` : (book.latest_chapter || '在线追更')))
          : (isBookCompleted(book) ? '已读完' : pct ? pct + '%' : '未读');
        const title = esc(book.title || '未命名漫画');
        const id = esc(book.id);
        return `
          <article class="book-card sumi-book ${online ? 'is-online-work' : ''} ${selected ? 'is-selected' : ''}" role="listitem"
                   data-book-card="${id}" aria-label="${title}">
            <button class="sumi-art-slot" type="button" ${selecting ? 'aria-pressed="' + selected + '"' : 'data-action="quick-read"'} data-book-id="${id}"
                    aria-label="${selecting ? '选择' : pct && pct < 100 ? '继续阅读' : '阅读'} ${title}">
              ${renderCover(book, `${selectDot}${onlineBadge}${progressBar}`)}
            </button>
            <div class="book-card-head">
              <button type="button" title="${title}" class="sumi-book-info" aria-label="${selecting ? '选择' : '作品详情'} ${title}，${esc(book.author || '')} ${esc(pageMeta)}">
                <span class="book-card-title">${displayBookTitle(book.title)}</span>
                <span class="sumi-book-meta">${book.author ? '<span>' + esc(book.author) + '</span>' : ''}<span>${esc(pageMeta)}</span></span>
              </button>
              ${!selecting ? `<button type="button" class="book-card-inline-menu" data-action="book-menu" data-book-id="${id}" aria-label="更多操作 ${title}" title="更多操作">${iconHtml('more')}</button>` : ''}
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
        const online = isOnlineShelfBook(book);
        const selected = !online && store.selectedBookIds.has(book.id);
        const pct = shelfPercent(book);
        const statusText = online
          ? [book.last_chapter_title, book.unread_count > 0 ? `${book.unread_count} 话未读` : (book.latest_chapter || '在线追更')].filter(Boolean).join(' · ')
          : (isBookCompleted(book)
            ? '已读完'
            : (pct > 0 ? `读至第 ${(Number(book.current_page) || 0) + 1}/${book.page_count} 页 (${pct}%)` : '未开始'));
        return `
          <div class="book-list-row ${online ? 'is-online-work' : ''} ${selected ? 'is-selected' : ''}" role="listitem" data-book-card="${esc(book.id)}">
            ${selecting && !online ? `<span class="badge ${selected ? 'badge-accent' : 'badge-neutral'}">${selected ? '已选' : '选择'}</span>` : ''}
            <div class="book-list-thumb">${renderCover(book)}</div>
            <div class="book-list-info">
              <div class="book-list-title">${esc(book.title)}</div>
              <div class="book-list-sub">${esc(book.author || '未知作者')} · ${esc(online ? (book.source_name || '在线追更') : (book.category || '默认'))} · ${esc(statusText)}</div>
            </div>
            <div class="book-list-right">
              ${online && book.unread_count > 0 ? `<span class="badge badge-accent">${book.unread_count} 未读</span>` : (book.favorite ? `<span class="badge badge-amber">${online ? '追更' : '收藏'}</span>` : '')}
              <button type="button" class="btn btn-secondary btn-sm" data-action="quick-read" data-book-id="${esc(book.id)}">${online && book.last_chapter_key ? '续读' : '阅读'}</button>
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
      const pctDiff = shelfPercent(b) - shelfPercent(a);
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
  const pct = shelfPercent(book);
  if (isBookCompleted(book)) return '已读完';
  if (isBookReading(book)) {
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
  pendingResume?.abort();
  const home = store.route === 'home';
  const route = store.route;
  const draw = ++drawTicket;
  const isCurrent = () => draw === drawTicket && store.route === route;
  clearTimeout(searchDebounce);
  stopRecovery?.();
  const vaultMode = !home && isVaultViewActive();
  const selecting = !home && store.librarySelectionMode;
  const canMigrate = !vaultMode && !selecting;
  const hasFilter = !home && Boolean(store.libraryQuery || store.libraryCategory || activeSmartCollection !== 'all');
  const includeMigration = canMigrate && !hasFilter;
  watchLibraryRefresh(includeMigration, options => {
    if (!isCurrent()) return;
    const empty = container.querySelector('.library-view .empty-state');
    if (empty) {
      empty.setAttribute('role', 'status');
      empty.textContent = '正在更新书库…';
    }
    return renderLibraryView(container, actions, options);
  });
  if (!skipFetch && !container.querySelector?.('.library-view') && container.nodeType === 1) {
    container.innerHTML = '<div class="shelf-loading" role="status"><span class="spinner"></span>正在整理书架…</div>';
  }
  const shelves = await loadLibraryShelves({ skipFetch, includeMigration, isCurrent });
  if (!isCurrent()) return;
  const { localBooks, onlineWorks = [], localFailed, migrated, migrationFailed } = shelves;
  const failed = localFailed || migrationFailed;

  const vaultIds = getVaultBookIds();
  const vaultUnlocked = isVaultUnlocked();
  const filteredLocal = vaultMode
    ? localBooks.filter((b) => vaultIds.has(String(b.id)))
    : localBooks.filter((b) => !b.offline_private && !vaultIds.has(String(b.id)));
  const baseBooks = (!vaultMode && !selecting)
    ? mergeUnifiedShelfBooks(filteredLocal, onlineWorks, {
        sort: home ? 'recent' : store.librarySort,
        query: home ? '' : store.libraryQuery,
        category: home ? '' : store.libraryCategory,
        apiClient: api,
      })
    : filteredLocal;
  const shelfBookById = new Map(baseBooks.map((b) => [String(b.id), b]));
  const smartCounts = computeSmartCollectionCounts(baseBooks);
  const books = home || activeSmartCollection === 'all'
    ? baseBooks
    : baseBooks.filter((b) => matchSmartCollection(b, activeSmartCollection));
  const recent = home ? pickResumeBooks(baseBooks) : [];
  const others = home ? baseBooks.filter(book => !recent.includes(book) && !book.removed) : [];
  const pureEmptyLibrary = !vaultMode && !hasFilter && baseBooks.length === 0;
  const activeBookCats = new Set(baseBooks.map(b => String(b.category || '').trim()).filter(Boolean));
  const categories = store.categories.filter(c => c && c !== '全部' && (activeBookCats.has(c) || store.libraryCategory === c));
  const cached = (localFailed && books.length > 0) || (migrationFailed && migrated?.total > 0);
  const selectedCount = store.selectedBookIds.size;
  const seriesMode = getSeriesGroupingEnabled();
  const displayItems = home ? [] : (!selecting && seriesMode)
    ? [
        ...books.filter((b) => isOnlineShelfBook(b)).map((book) => ({ kind: 'book', book })),
        ...groupBooksIntoSeries(books.filter((b) => !isOnlineShelfBook(b))),
      ]
    : books.map((book) => ({ kind: 'book', book }));
  currentSeriesMap = new Map(
    displayItems.filter((item) => item.kind === 'series').map((item) => [item.id, item]),
  );
  currentDuplicateGroups = !home && !vaultMode && !localFailed ? detectDuplicateBookGroups(filteredLocal) : [];

  const title = home ? '我的书房' : vaultMode ? '私密书房' : selecting ? '选择漫画' : '书库';
  const subtitle = vaultMode && !localFailed ? books.length + ' 本私密藏书 · 刷新后自动上锁' : '';
  // A picker action replaces its own trigger. Restore focus only if the user
  // is still there when a sort/category request finishes.
  const refocusPicker = container.querySelector('.sumi-picker')?.contains(document.activeElement);
  const activeFilterLabel = !home && !vaultMode && !selecting && !pureEmptyLibrary
    ? [
        activeSmartCollection !== 'all' ? SMART_COLLECTIONS.find((c) => c.id === activeSmartCollection)?.label : '',
        store.libraryCategory,
      ].filter(Boolean)
    : [];
  const quickFiltersHtml = !home && !vaultMode && !selecting && !pureEmptyLibrary && baseBooks.length > 0 ? `
    <div class="sumi-shelf-chips" role="tablist" aria-label="快捷筛选">
      ${SMART_COLLECTIONS.filter((c) => c.id === 'all' || smartCounts[c.id] > 0).map((c) => `
        <button type="button"
                class="sumi-shelf-chip ${activeSmartCollection === c.id ? 'is-active' : ''}"
                data-smart-collection="${esc(c.id)}"
                aria-pressed="${activeSmartCollection === c.id}">
          <span>${esc(c.label)}</span>
          ${failed ? '' : `<span class="sumi-shelf-chip-count">${smartCounts[c.id]}</span>`}
        </button>
      `).join('')}
      ${categories.map((cat) => `
        <button type="button"
                class="sumi-shelf-chip ${store.libraryCategory === cat ? 'is-active' : ''}"
                data-category="${esc(cat)}"
                aria-pressed="${store.libraryCategory === cat}">
          <span>${esc(cat)}</span>
        </button>
      `).join('')}
    </div>
  ` : '';

  container.innerHTML = `
    <section class="library-view ${home ? 'sumi-home' : 'sumi-library'} ${vaultMode ? 'is-vault-mode' : ''}">
      ${libraryHeader({ title, home, vault: vaultMode, selecting, empty: pureEmptyLibrary,
        filters: SMART_COLLECTIONS, categories, counts: failed ? {} : smartCounts, active: activeSmartCollection, subtitle })}
      ${quickFiltersHtml}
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

      ${failed ? renderLibraryFailure(localFailed, migrationFailed, cached) : ''}
      ${migrated?.total ? renderMigratedShelf(migrated, pureEmptyLibrary, migrationFailed, home) : ''}
      ${books.length === 0
        ? failed || migrated?.total ? '' : renderEmptyState(hasFilter, vaultMode, canMigrate)
        : home ? renderHomeShelf(recent, others, renderCover)
        : (store.libraryViewMode === 'list' ? renderBookList(displayItems) : renderBookGrid(displayItems))}
      ${books.length > 0 ? shelfPeekerHtml() : ''}
    </section>
  `;

  const retry = () => {
    if (!isCurrent()) return;
    const button = container.querySelector('[data-action="retry-library"]');
    if (button) {
      button.disabled = true;
      button.textContent = '重试中…';
    }
    return renderLibraryView(container, actions);
  };
  if (failed) watchRecovery(retry);

  const searchInput = bindLibraryHeader(container);
  if (refocusPicker) container.querySelector('.sumi-picker summary')?.focus({ preventScroll: true });
  isComposing = false;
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
      if (!searchInput?.isConnected || store.route !== route || isComposing) return;
      store.libraryQuery = val.trim();
      if (home) {
        store.libraryCategory = '';
        setActiveSmartCollection('all');
        store.librarySelectionMode = false;
        store.selectedBookIds.clear();
        navigate('library', { focusQuery: true });
        return;
      }
      await renderLibraryView(container, actions);
      const nextInput = container.querySelector('#lib-search-input');
      if (nextInput) {
        nextInput.closest('#sumi-lookup').hidden = false;
        container.querySelector('.sumi-find')?.setAttribute('aria-expanded', 'true');
        nextInput.focus();
        nextInput.setSelectionRange(nextInput.value.length, nextInput.value.length);
      }
    }, 240);
  }

  container.querySelector('#lib-sort-select')?.addEventListener('change', (e) => {
    setLibrarySort(e.target.value);
    renderLibraryView(container, actions);
  });

  if (!home && store.routeParams?.focusQuery && searchInput) {
    delete store.routeParams.focusQuery;
    searchInput.focus();
  }
  const grid = container.querySelector('.sumi-library .book-grid');
  if (grid && !selecting) bindShelfMenus(grid);
  // Only outlier covers need a full-image layer. The shelf owns the frame size.
  hydrateCoverFitAdaptive(container);
  container.onkeydown = e => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[data-series-card], .book-list-row[tabindex]')) {
      e.preventDefault();
      e.target.click();
    }
  };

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

  const runLibraryShortcut = (act) => {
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
  };

  // 低频整理操作统一放入更多菜单，保留筛选、搜索、导入的直接入口。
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
          ${!vaultMode && !pureEmptyLibrary ? `
          <div class="library-flow-bar library-menu-shortcuts">
            <button type="button"
                    class="series-toggle-pill ${seriesMode ? 'is-active' : ''}"
                    data-action="toggle-series-mode"
                    aria-pressed="${seriesMode}"
                    title="自动将同系列多卷漫画合集展示">
              ${iconHtml('folder', 'icon-sm')}
              <span>系列合集</span>
            </button>
            ${renderMomentsEntryPillHtml()}
            ${currentDuplicateGroups.length > 0 ? `
              <button type="button"
                      class="series-toggle-pill"
                      data-action="open-library-dedup"
                      title="查看书库中标题重复的作品">
                ${iconHtml('alert', 'icon-sm')}
                <span>${currentDuplicateGroups.length} 组重复</span>
              </button>
            ` : ''}
            ${renderFlowBadgeHtml()}
          </div>
          ` : ''}
          ${!vaultMode ? `
            <button type="button" class="vault-menu-item" data-overflow-act="wifi-transfer">
              <span class="vault-menu-icon">${iconHtml('share', 'icon-sm')}</span>
              <span class="vault-menu-copy">
                <span class="vault-menu-title">Wi-Fi 传书</span>
                <span class="vault-menu-desc">同一局域网下从电脑或手机无线导入</span>
              </span>
            </button>
          ` : ''}
          ${canMigrate ? `
            <button type="button" class="vault-menu-item" data-overflow-act="migration-library">
              <span class="vault-menu-icon">${iconHtml('book-open', 'icon-sm')}</span>
              <span class="vault-menu-copy">
                <span class="vault-menu-title">迁入书架</span>
                <span class="vault-menu-desc">Aidoku / Mihon 等 · 收藏与续读</span>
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
              ${!localFailed && store.trashCount > 0 ? `<span class="library-overflow-count">${store.trashCount}</span>` : ''}
            </button>
          ` : ''}
        </div>
      `,
      footerHtml: `
        <button type="button" class="btn btn-secondary" data-modal-close>取消</button>
      `,
      onMount: (panel, close) => {
        panel.querySelector('#library-overflow-menu')?.addEventListener('click', (e) => {
          const shortcut = e.target.closest('.library-menu-shortcuts [data-action]');
          if (shortcut) {
            close();
            runLibraryShortcut(shortcut.dataset.action);
            return;
          }
          const item = e.target.closest('[data-overflow-act]');
          if (!item) return;
          const act = item.getAttribute('data-overflow-act');
          close();
          if (act === 'wifi-transfer') openWifiTransferModal();
          else if (act === 'migration-library' && canMigrate) openMigrationLibrary(actions);
          else if (act === 'toggle-select') doToggleSelect();
          else if (act === 'vault-entry') doVaultEntry();
          else if (act === 'open-trash') doOpenTrash();
        });
      },
    });
  };

  // ── 事件委托 ──
  container.onclick = async (e) => {
    if (home && e.target.closest('[data-sumi-library]')) {
      if (isVaultViewActive()) lockVault();
      store.libraryQuery = '';
      store.libraryCategory = '';
      store.librarySelectionMode = false;
      store.selectedBookIds.clear();
      setActiveSmartCollection('all');
      navigate('library');
      return;
    }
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
      const nextCat = catBtn.getAttribute('data-category') || '';
      store.libraryCategory = (catBtn.classList.contains('sumi-shelf-chip') && store.libraryCategory === nextCat) ? '' : nextCat;
      haptic('light');
      renderLibraryView(container, actions);
      return;
    }

    const actionEl = e.target.closest('[data-action]');
    if (actionEl) {
      e.stopPropagation();
      const act = actionEl.getAttribute('data-action');
      const bookId = actionEl.getAttribute('data-book-id');
      if (act === 'retry-library') return retry();
      if (act === 'migration-import' && canMigrate) {
        openMigrationImport(actions);
        return;
      }
      if ((act === 'migration-recent' || act === 'migration-recent-detail') && canMigrate && migrated?.recent?.id) {
        if (!isCurrent()) return;
        if (home && act === 'migration-recent') return continueFromHome(container, actionEl, actions, migrated.recent.id);
        openMigrationWork(actions, migrated.recent.id);
        return;
      }
      if (act === 'migration-library' && canMigrate) {
        openMigrationLibrary(actions);
        return;
      }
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
      const openShelfOnlineDetail = (b) => {
        if (actions.openOnlineMangaModal) {
          actions.openOnlineMangaModal(b.source_id, {
            key: b.manga_key,
            title: b.title,
            author: b.author,
            cover_url: b.raw_cover_url || b.cover_url || '',
            source_name: b.source_name || b.source_id,
          });
        } else {
          navigate('discover');
        }
      };

      if (act === 'book-menu') {
        const b = shelfBookById.get(String(bookId)) || store.books.find((x) => x.id === bookId);
        if (!b) return;
        if (isOnlineShelfBook(b)) {
          openOnlineWorkMenuModal(b, actions, () => renderLibraryView(container, actions, { skipFetch: true }));
          return;
        }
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
          onToggleVault: async (book) => {
            if (inVault) {
              if (!removeBooksFromVault([book.id]) || !await vaultSaved()) return;
              haptic('light');
              showToast(`已将「${book.title}」移出私密书房`, 'info');
              renderLibraryView(container, actions, { skipFetch: true });
              return;
            }
            const commitAdd = async () => {
              if (!addBooksToVault([book.id]) || !await vaultSaved()) return;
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
        const b = shelfBookById.get(String(bookId)) || store.books.find((x) => x.id === bookId);
        if (isOnlineShelfBook(b)) {
          resumeOnlineWork(b, actions);
          return;
        }
        actions.openReader({ bookId, title: b?.title || '' });
        return;
      }
      if (act === 'hero-detail') {
        const b = shelfBookById.get(String(bookId));
        if (isOnlineShelfBook(b)) {
          openShelfOnlineDetail(b);
          return;
        }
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
        const commitBatchAdd = async () => {
          const added = addBooksToVault(ids);
          if (!added || !await vaultSaved()) return;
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
        if (!removed || !await vaultSaved()) return;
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
      const b = shelfBookById.get(String(bookId)) || store.books.find((x) => x.id === bookId);
      if (isOnlineShelfBook(b)) {
        resumeOnlineWork(b, actions);
        return;
      }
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
      const b = shelfBookById.get(String(bookId));
      if (isOnlineShelfBook(b)) {
        if (!store.librarySelectionMode) {
          actions.openOnlineMangaModal?.(b.source_id, {
            key: b.manga_key,
            title: b.title,
            author: b.author,
            cover_url: b.raw_cover_url || b.cover_url || '',
            source_name: b.source_name || b.source_id,
          });
        }
        return;
      }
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
    bindFrogInteractions(container, { onHaptic: (style) => haptic(style) });
    bindShelfPeeker(container);
  } catch {
    // 增强失败绝不拖垮书库渲染
  }
}
