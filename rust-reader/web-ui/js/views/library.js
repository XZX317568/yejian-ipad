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
  const coverUrl = book.has_cover ? api.coverUrl(book.id) : '';

  return `
    <article class="hero-resume ${coverUrl ? 'has-ambient' : ''}" data-hero-open="${esc(book.id)}" tabindex="0" role="button" aria-label="继续阅读 ${esc(book.title)}">
      ${coverUrl ? `<div class="hero-resume-ambient" aria-hidden="true" style="background-image:url('${esc(coverUrl)}');"></div>` : ''}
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

function renderEmptyState(hasFilter, vaultMode = false) {
  if (vaultMode) {
    return `
      <div class="empty-state">
        <div class="empty-icon">${iconHtml('lock', 'icon-lg')}</div>
        <h2 class="empty-title">私密书房为空</h2>
        <p class="empty-desc">在主书库点击作品封面左上角菜单，或使用「多选」批量将作品移入私密书房，即可在未解锁时彻底隐身。</p>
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
        <div class="empty-icon">${iconHtml('search', 'icon-lg')}</div>
        <h2 class="empty-title">未找到匹配的漫画</h2>
        <p class="empty-desc">尝试清空检索词或切换回「全部」分类查看书库中的所有藏书。</p>
        <div class="empty-actions">
          <button type="button" class="btn btn-primary" data-action="reset-filter">显示全部藏书</button>
        </div>
      </div>
    `;
  }
  return `
    <div class="empty-state">
      <div class="empty-icon">${iconHtml('book-open', 'icon-lg')}</div>
      <h2 class="empty-title">你的安静书房已就绪</h2>
      <p class="empty-desc">支持导入本地 CBZ / CBR / CBT / ZIP 漫画归档，或前往探索中心接入 Aidoku、Mihon (Suwayomi) 与 JS 扩展源。</p>
      <div class="empty-actions">
        <button type="button" class="btn btn-primary" data-action="import-local">
          ${iconHtml('upload', 'icon-sm')}<span>导入本地漫画</span>
        </button>
        <button type="button" class="btn btn-secondary" data-action="goto-discover">
          ${iconHtml('compass', 'icon-sm')}<span>前往多源探索</span>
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
            ? `<div class="book-cover-progress"><div class="book-cover-progress-fill" style="width:${pct}%"></div></div>`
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
                <span>${esc(metaRight)}</span>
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
          ? `<div class="book-cover-progress"><div class="book-cover-progress-fill" style="width:${pct}%"></div></div>`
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
              <span>${esc(pageMeta)}</span>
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
            bridge.haptic('light');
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
            bridge.haptic('light');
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
            bridge.haptic('light');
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

  container.innerHTML = `
    <section class="library-view ${vaultMode ? 'is-vault-mode' : ''}">
      <header class="page-header">
        <div class="page-title-group">
          <h1 class="page-title">${vaultMode ? '私密书房' : '书库'}</h1>
          <p class="page-subtitle">${vaultMode
            ? `${books.length} 本私密藏书 · 刷新后自动上锁`
            : `${books.length} 本藏书${store.trashCount > 0 ? ` · 回收站 ${store.trashCount} 本` : ''}`}</p>
        </div>
        <div class="page-actions">
          ${!vaultMode ? `
            <button type="button" class="btn btn-primary" data-action="import-local">
              ${iconHtml('upload', 'icon-sm')}<span>导入</span>
            </button>
            <button type="button" class="btn btn-secondary wifi-transfer-btn" data-action="wifi-transfer">
              ${iconHtml('share', 'icon-sm')}<span>Wi-Fi 传书</span>
            </button>
          ` : ''}
          <button type="button" class="btn btn-secondary" data-action="toggle-select" aria-pressed="${selecting}">
            <span>${selecting ? '完成' : '多选'}</span>
          </button>
          <button type="button"
                  class="icon-btn filled vault-entry-btn ${vaultMode ? 'is-active' : ''}"
                  data-action="vault-entry"
                  aria-label="${vaultMode ? '锁定私密书房' : '私密书房'}"
                  title="${vaultMode ? '锁定私密书房' : '私密书房'}">
            ${iconHtml(vaultUnlocked ? 'unlock' : 'lock')}
          </button>
          ${!vaultMode ? `
            <button type="button" class="icon-btn filled" data-action="open-trash" aria-label="回收站" title="回收站">
              ${iconHtml('trash')}
              ${store.trashCount > 0 ? `<span class="badge badge-neutral" style="margin-left:4px;">${store.trashCount}</span>` : ''}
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
            <button type="button" class="segmented-item" data-view-mode="grid" aria-pressed="${store.libraryViewMode === 'grid'}" title="网格视图">
              ${iconHtml('grid', 'icon-sm')}
            </button>
            <button type="button" class="segmented-item" data-view-mode="list" aria-pressed="${store.libraryViewMode === 'list'}" title="列表视图">
              ${iconHtml('list', 'icon-sm')}
            </button>
          </div>
        </div>
      </div>

      ${categories.length > 1 ? `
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
        bridge.haptic('light');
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
        bridge.haptic('light');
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
        bridge.haptic('light');
        openMomentsGalleryModal({
          onOpenMoment: ({ bookId: targetBookId, title, startPage }) => {
            actions.openReader({ bookId: targetBookId, title, startPage });
          },
        });
        return;
      }
      if (act === 'open-library-dedup') {
        bridge.haptic('light');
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
      if (act === 'toggle-select') {
        store.librarySelectionMode = !store.librarySelectionMode;
        if (!store.librarySelectionMode) store.selectedBookIds.clear();
        renderLibraryView(container, actions, { skipFetch: true });
        return;
      }
      if (act === 'open-trash') {
        openTrashDrawer(() => renderLibraryView(container, actions));
        return;
      }
      if (act === 'vault-entry') {
        bridge.haptic('light');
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
        return;
      }
      if (act === 'vault-lock') {
        bridge.haptic('light');
        lockVault();
        store.selectedBookIds.clear();
        store.librarySelectionMode = false;
        showToast('私密书房已上锁', 'info');
        renderLibraryView(container, actions, { skipFetch: true });
        return;
      }
      if (act === 'vault-exit-view') {
        bridge.haptic('light');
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
          onToggleVault: (book) => {
            if (inVault) {
              removeBooksFromVault([book.id]);
              bridge.haptic('light');
              showToast(`已将「${book.title}」移出私密书房`, 'info');
              renderLibraryView(container, actions, { skipFetch: true });
              return;
            }
            const commitAdd = () => {
              addBooksToVault([book.id]);
              bridge.haptic('light');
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
          bridge.haptic('light');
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
        bridge.haptic('light');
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
        bridge.haptic('light');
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
        bridge.haptic('light');
        renderLibraryView(container, actions, { skipFetch: true });
      } else {
        navigate('detail', { bookId });
      }
    }
  };
}
