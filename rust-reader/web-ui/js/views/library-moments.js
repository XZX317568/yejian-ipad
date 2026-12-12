/* ==========================================================================
   页间 v6.9 · 名场面剪藏与画廊（Moments Gallery）
   - 复用现有后端书签接口（api.getBookmarks / api.listBookmarks）
   - 自动过滤私密书房隐藏作品
   - Apple Books 风格毛玻璃画廊弹窗：缩略图网格、作品名、页码与摘录短句
   - 点击卡片直达阅读器对应作品与页码，支持一键删除书签，全量文本防 XSS
   ========================================================================== */

import { api } from '../api.js';
import { bridge } from '../bridge.js';
import { iconHtml } from '../icons.js';
import { haptic } from '../motion.js';
import {
  store,
  openModal,
  showToast,
  esc,
  formatRelativeTime,
} from '../state.js';
import { getVaultBookIds } from './library-vault.js';

async function fetchAllBookmarks() {
  const res = typeof api.listBookmarks === 'function'
    ? await api.listBookmarks('', { silent: true })
    : await api.getBookmarks('', { silent: true });
  if (Array.isArray(res)) return res;
  if (Array.isArray(res?.bookmarks)) return res.bookmarks;
  if (Array.isArray(res?.items)) return res.items;
  return [];
}

function normalizeMoment(raw, bookMap) {
  const bookId = String(raw?.book_id ?? raw?.bookId ?? '').trim();
  const pageRaw = raw?.page ?? raw?.page_index ?? raw?.pageIndex ?? 0;
  const pageIdx = Math.max(0, Number.isFinite(Number(pageRaw)) ? Math.floor(Number(pageRaw)) : 0);
  const book = bookMap.get(bookId) || null;
  const bookTitle = String(book?.title || raw?.book_title || raw?.title || '未命名作品').trim();
  const excerpt = String(raw?.excerpt || '').trim();
  const note = String(raw?.note || '').trim();
  const createdAt = raw?.created_at ?? raw?.createdAt ?? 0;

  return {
    id: String(raw?.id ?? `${bookId}:${pageIdx}`),
    bookId,
    bookTitle,
    pageIdx,
    excerpt,
    note,
    createdAt,
    thumbUrl: bookId ? api.readerPageUrl(bookId, pageIdx, 360) : '',
  };
}

function renderEmptyMomentsHtml() {
  return `
    <div class="moments-empty">
      <div class="moments-empty-icon">${iconHtml('bookmark', 'icon-lg')}</div>
      <h3 class="moments-empty-title">还没有收藏名场面</h3>
      <p class="moments-empty-desc">
        在阅读器中点击顶部书签按钮（或按快捷键 B）收藏精彩页面并写下台词摘录，这里会自动汇聚成你的专属漫画名场面画廊。
      </p>
    </div>
  `;
}

function renderMomentCardHtml(item) {
  const quoteText = item.excerpt || item.note;
  const timeText = item.createdAt ? formatRelativeTime(item.createdAt) : '';
  const pageLabel = `第 ${item.pageIdx + 1} 页`;

  return `
    <article class="moments-card"
             role="listitem"
             tabindex="0"
             data-moment-open="${esc(item.id)}"
             data-book-id="${esc(item.bookId)}"
             data-page-idx="${item.pageIdx}"
             aria-label="打开 ${esc(item.bookTitle)} ${esc(pageLabel)}">
      <div class="moments-thumb">
        <img src="${esc(item.thumbUrl)}"
             alt="${esc(item.bookTitle)} ${esc(pageLabel)}"
             loading="lazy"
             onerror="this.style.display='none';this.nextElementSibling.hidden=false;" />
        <div class="moments-thumb-fallback" hidden>
          ${iconHtml('book-open', 'icon-md')}
          <span>${esc(pageLabel)}</span>
        </div>
        <span class="moments-page-badge">${esc(pageLabel)}</span>
        <button type="button"
                class="moments-del-btn"
                data-moment-delete="${esc(item.id)}"
                aria-label="删除名场面 ${esc(item.bookTitle)} ${esc(pageLabel)}"
                title="删除此书签">
          ${iconHtml('trash', 'icon-sm')}
        </button>
      </div>
      <div class="moments-meta">
        <div class="moments-book-title" title="${esc(item.bookTitle)}">${esc(item.bookTitle)}</div>
        ${quoteText
          ? `<p class="moments-quote" title="${esc(quoteText)}">“${esc(quoteText)}”</p>`
          : `<p class="moments-quote is-placeholder">${timeText ? `收藏于 ${esc(timeText)}` : '点击直达该页重温'}</p>`}
        ${quoteText && timeText
          ? `<div class="moments-time">${esc(timeText)}</div>`
          : ''}
      </div>
    </article>
  `;
}

export function renderMomentsEntryPillHtml() {
  return `
    <button type="button"
            class="series-toggle-pill moments-entry-pill"
            data-action="open-moments-gallery"
            title="查看已收藏的漫画名场面与书签摘录">
      ${iconHtml('bookmark', 'icon-sm')}
      <span>名场面画廊</span>
    </button>
  `;
}

export function openMomentsGalleryModal({ onOpenMoment = null } = {}) {
  openModal({
    title: '名场面画廊',
    wide: true,
    bodyHtml: `
      <div class="moments-gallery-host" id="moments-gallery-host">
        <div class="moments-loading">
          <div class="spinner"></div>
          <span>正在加载已收藏的名场面…</span>
        </div>
      </div>
    `,
    footerHtml: `
      <span class="moments-footer-hint" id="moments-footer-hint">点击任意画面即可直达阅读器对应页码</span>
      <button type="button" class="btn btn-secondary" data-modal-close>关闭</button>
    `,
    onMount: async (panel, close) => {
      panel.classList.add('moments-modal-panel');
      const host = panel.querySelector('#moments-gallery-host');
      const footerHint = panel.querySelector('#moments-footer-hint');
      if (!host) return;

      const vaultIds = getVaultBookIds();
      const bookMap = new Map((store.books || []).map((b) => [String(b.id), b]));

      let moments = [];
      try {
        const rawList = await fetchAllBookmarks();
        moments = rawList
          .filter((bm) => {
            const bid = String(bm?.book_id ?? bm?.bookId ?? '').trim();
            return bid && !vaultIds.has(bid);
          })
          .map((bm) => normalizeMoment(bm, bookMap))
          .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
      } catch (err) {
        host.innerHTML = `
          <div class="diag-card is-error">
            <div class="diag-copy">
              <div class="diag-title">无法加载名场面画廊</div>
              <p class="diag-msg">${esc(err?.message || '请检查本地服务连接后重试')}</p>
            </div>
          </div>
        `;
        return;
      }

      const render = () => {
        if (footerHint) {
          footerHint.textContent = moments.length
            ? `共 ${moments.length} 个名场面 · 点击画面直达对应页码`
            : '在阅读器点击书签即可收藏名场面';
        }
        if (!moments.length) {
          host.innerHTML = renderEmptyMomentsHtml();
          return;
        }
        host.innerHTML = `
          <div class="moments-grid" role="list" aria-label="名场面画廊列表">
            ${moments.map((item) => renderMomentCardHtml(item)).join('')}
          </div>
        `;
      };

      const openCard = (cardEl) => {
        if (!cardEl) return;
        const id = cardEl.getAttribute('data-moment-open');
        const target = moments.find((m) => m.id === id);
        if (!target || !target.bookId) return;
        haptic('light');
        close();
        if (typeof onOpenMoment === 'function') {
          onOpenMoment({
            bookId: target.bookId,
            title: target.bookTitle,
            startPage: target.pageIdx,
          });
        }
      };

      host.addEventListener('click', async (ev) => {
        const delBtn = ev.target.closest('[data-moment-delete]');
        if (delBtn) {
          ev.stopPropagation();
          const id = delBtn.getAttribute('data-moment-delete');
          if (!id) return;
          delBtn.disabled = true;
          try {
            await api.deleteBookmark(id, { silent: true });
            moments = moments.filter((m) => m.id !== id);
            haptic('light');
            showToast('已删除该名场面书签', 'info');
            render();
          } catch (err) {
            delBtn.disabled = false;
            showToast(err?.message || '删除书签失败', 'error');
          }
          return;
        }

        const cardEl = ev.target.closest('[data-moment-open]');
        if (cardEl) {
          openCard(cardEl);
        }
      });

      host.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Enter' && ev.key !== ' ') return;
        if (ev.target.closest('[data-moment-delete]')) return;
        const cardEl = ev.target.closest('[data-moment-open]');
        if (cardEl) {
          ev.preventDefault();
          openCard(cardEl);
        }
      });

      render();
    },
  });
}
