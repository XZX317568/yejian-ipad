/* ==========================================================================
   页间 v6 · 作品详情视图
   - 横屏双栏 / 竖屏居中清爽布局（零 3D 书脊）
   - 封面、作者、简介、标签、进度、清晰操作按钮（继续阅读 / 换源迁移 / 本书术语表 / 软删）
   - 章节列表清晰区分：已读 / 读到第 X 页 / 手动标未读 / 本地离线 vs 在线
   - 长中文标题绝不挤坏按钮（根治 E17）
   ========================================================================== */

import { api } from '../api.js';
import { bridge } from '../bridge.js';
import { iconHtml } from '../icons.js';
import {
  store,
  navigate,
  openModal,
  showToast,
  esc,
  bookProgressPercent,
  formatRelativeTime,
  isMilkFrogSkin,
} from '../state.js';
import { burstParticles, springTo, haptic } from '../motion.js';
import { extractCoverAmbient, applyAmbientGlow } from '../ambient.js';
import { hydrateCoverFitAdaptive } from '../cover-fit.js';
import { mountPersonalArchiveCard } from './detail-archive.js';

// 当前会话按 work_id 缓存 AI 防剧透前情提要，避免重复请求
const recapSessionCache = new Map();

function createEl(tag, className = '', text = null) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== null && text !== undefined) el.textContent = String(text);
  return el;
}

function renderRecapLoading(host) {
  host.replaceChildren();
  const wrap = createEl('div', 'recap-state-card recap-loading');
  wrap.appendChild(createEl('div', 'spinner'));
  const copy = createEl('div', 'recap-state-copy');
  copy.appendChild(createEl('div', 'recap-state-title', '正在整理防剧透前情提要…'));
  copy.appendChild(createEl('p', 'recap-state-desc', '仅汇总你已阅读并翻译过的页面上下文，绝不剧透未读章节。'));
  wrap.appendChild(copy);
  host.appendChild(wrap);
}

function renderRecapError(host, message, onRetry) {
  host.replaceChildren();
  const wrap = createEl('div', 'recap-state-card recap-error');
  wrap.appendChild(createEl('div', 'recap-state-title', '前情提要生成失败'));
  wrap.appendChild(createEl('p', 'recap-state-desc', message || '无法获取前情提要，请稍后重试。'));
  const retryBtn = createEl('button', 'btn btn-secondary recap-retry-btn', '重试');
  retryBtn.type = 'button';
  retryBtn.addEventListener('click', onRetry);
  wrap.appendChild(retryBtn);
  host.appendChild(wrap);
}

function renderRecapEmpty(host, message) {
  host.replaceChildren();
  const wrap = createEl('div', 'recap-state-card recap-empty');
  wrap.appendChild(createEl('div', 'recap-state-title', '暂无可回顾的已读剧情'));
  wrap.appendChild(createEl(
    'p',
    'recap-state-desc',
    message || '目前还没有足够的已读 AI 翻译记录。请先开启 AI 翻译阅读若干页后，再来查看防剧透前情提要与已出场角色速览。',
  ));
  host.appendChild(wrap);
}

function renderRecapContent(host, data) {
  host.replaceChildren();
  const root = createEl('div', 'recap-modal-content');

  // 防剧透安全提示条
  const banner = createEl('div', 'recap-spoiler-banner');
  banner.appendChild(createEl('span', 'recap-spoiler-dot'));
  banner.appendChild(createEl('span', 'recap-spoiler-text', '防剧透模式 · 仅基于当前已读与已译页面整理'));
  root.appendChild(banner);

  // 1. 剧情回顾
  const storyText = typeof data.story_recap === 'string' ? data.story_recap.trim() : '';
  if (storyText) {
    const sec = createEl('section', 'recap-section');
    sec.appendChild(createEl('h3', 'recap-section-title', '剧情回顾'));
    const card = createEl('div', 'recap-story-card');
    card.appendChild(createEl('p', 'recap-story-text', storyText));
    sec.appendChild(card);
    root.appendChild(sec);
  }

  // 2. 关键事件时间线
  const events = Array.isArray(data.key_events) ? data.key_events.filter(Boolean) : [];
  if (events.length > 0) {
    const sec = createEl('section', 'recap-section');
    sec.appendChild(createEl('h3', 'recap-section-title', '关键事件时间线'));
    const list = createEl('ol', 'recap-timeline');
    events.forEach((ev) => {
      const li = createEl('li', 'recap-timeline-item');
      li.appendChild(createEl('span', 'recap-timeline-dot'));
      const body = createEl('div', 'recap-timeline-body');
      if (typeof ev === 'string') {
        body.appendChild(createEl('div', 'recap-timeline-text', ev));
      } else if (ev && typeof ev === 'object') {
        const heading = ev.title || ev.chapter || ev.label || '';
        const detailText = ev.summary || ev.event || ev.description || ev.text || '';
        if (heading) body.appendChild(createEl('div', 'recap-timeline-heading', heading));
        if (detailText) body.appendChild(createEl('div', 'recap-timeline-text', detailText));
      }
      li.appendChild(body);
      list.appendChild(li);
    });
    sec.appendChild(list);
    root.appendChild(sec);
  }

  // 3. 已出场角色速览
  const chars = Array.isArray(data.characters) ? data.characters.filter(Boolean) : [];
  if (chars.length > 0) {
    const sec = createEl('section', 'recap-section');
    sec.appendChild(createEl('h3', 'recap-section-title', '已出场角色速览'));
    const grid = createEl('div', 'recap-char-grid');
    chars.forEach((ch) => {
      const card = createEl('div', 'recap-char-card');
      if (typeof ch === 'string') {
        card.appendChild(createEl('div', 'recap-char-name', ch));
      } else if (ch && typeof ch === 'object') {
        const head = createEl('div', 'recap-char-head');
        head.appendChild(createEl('div', 'recap-char-name', ch.name || '未命名角色'));
        const roleTag = ch.role || ch.identity || ch.affiliation || '';
        if (roleTag) {
          head.appendChild(createEl('span', 'recap-char-role', roleTag));
        }
        card.appendChild(head);
        const descText = ch.summary || ch.description || ch.status || ch.relationship || '';
        if (descText) {
          card.appendChild(createEl('p', 'recap-char-desc', descText));
        }
      }
      grid.appendChild(card);
    });
    sec.appendChild(grid);
    root.appendChild(sec);
  }

  // 4. 当前悬念
  const cliffhanger = typeof data.last_cliffhanger === 'string' ? data.last_cliffhanger.trim() : '';
  if (cliffhanger) {
    const sec = createEl('section', 'recap-section');
    sec.appendChild(createEl('h3', 'recap-section-title', '当前悬念'));
    const card = createEl('div', 'recap-cliffhanger-card');
    card.appendChild(createEl('p', 'recap-cliffhanger-text', cliffhanger));
    sec.appendChild(card);
    root.appendChild(sec);
  }

  host.appendChild(root);
}

function openRecapModal({ workId, workTitle }) {
  let controller = null;
  let closed = false;

  openModal({
    title: 'AI 前情提要（防剧透）',
    sheet: true,
    wide: true,
    bodyHtml: '<div class="recap-modal-body" id="recap-modal-body"></div>',
    footerHtml: `
      <div class="recap-footer-actions">
        <button type="button" class="btn btn-secondary recap-regenerate-btn" id="recap-regenerate-btn">
          ${iconHtml('refresh', 'icon-sm')}<span>重新生成</span>
        </button>
        <button type="button" class="btn btn-primary recap-close-btn" data-modal-close>完成</button>
      </div>
    `,
    onClose: () => {
      closed = true;
      if (controller) {
        controller.abort();
        controller = null;
      }
    },
    onMount: (panel) => {
      const host = panel.querySelector('#recap-modal-body');
      const regenBtn = panel.querySelector('#recap-regenerate-btn');
      if (!host) return;

      const loadRecap = async ({ force = false } = {}) => {
        if (!force && recapSessionCache.has(workId)) {
          const cached = recapSessionCache.get(workId);
          if (cached && cached.has_data) {
            renderRecapContent(host, cached);
          } else {
            renderRecapEmpty(host, cached?.message);
          }
          return;
        }

        if (controller) controller.abort();
        controller = new AbortController();
        if (regenBtn) regenBtn.disabled = true;
        renderRecapLoading(host);

        try {
          const res = await api.getWorkRecap(
            {
              work_id: workId,
              work_title: workTitle || '',
              read_summary_limit: 20,
            },
            { signal: controller.signal },
          );
          if (closed) return;
          recapSessionCache.set(workId, res);
          if (res && res.has_data) {
            renderRecapContent(host, res);
          } else {
            renderRecapEmpty(host, res?.message);
          }
        } catch (err) {
          if (closed || err?.name === 'AbortError') return;
          renderRecapError(host, err?.message, () => loadRecap({ force: true }));
        } finally {
          if (!closed && regenBtn) regenBtn.disabled = false;
        }
      };

      regenBtn?.addEventListener('click', () => {
        haptic('light');
        loadRecap({ force: true });
      });

      loadRecap({ force: false });
    },
  });
}

function normalizeChapters(detail) {
  const book = detail.book || {};
  const list = Array.isArray(detail.chapters) ? detail.chapters : [];
  if (list.length > 0) return list;
  // 本地单册 CBZ 若后端未展开章节数组，则合成主卷行
  return [{
    id: book.id,
    book_id: book.id,
    title: detail.chapter_link?.metadata?.chapter_title || book.title || '正文',
    chapter_number: detail.chapter_link?.metadata?.chapter_number ?? 1,
    volume_number: detail.chapter_link?.metadata?.volume_number ?? null,
    current_page: Number(book.current_page) || 0,
    page_count: Number(book.page_count) || 0,
    completed: Boolean(detail.reading_state?.completed || book.completed),
    explicitly_unread: Boolean(detail.reading_state?.explicitly_unread),
    local: true,
    updated_at: book.updated_at,
  }];
}

function renderChapterStatus(ch) {
  const parts = [];
  if (ch.local !== false && ch.downloaded !== false) {
    parts.push('<span class="chapter-meta-chip is-local">本地离线</span>');
  } else {
    parts.push('<span class="chapter-meta-chip is-online">在线</span>');
  }
  if (ch.explicitly_unread) {
    parts.push('<span class="badge badge-amber chapter-state-badge">手动标未读</span>');
  } else if (ch.completed) {
    parts.push('<span class="chapter-meta-status is-read">已读</span>');
  } else if (Number(ch.current_page) > 0) {
    const total = Number(ch.page_count) || 0;
    parts.push(`<span class="badge badge-accent chapter-state-badge">读到第 ${Number(ch.current_page) + 1}${total ? `/${total}` : ''} 页</span>`);
  }
  return parts.join('');
}

export async function renderDetailView(container, actions, bookId) {
  if (!bookId) {
    navigate('library');
    return;
  }

  if (typeof container.__yejianDetailCleanup === 'function') {
    container.__yejianDetailCleanup();
    container.__yejianDetailCleanup = null;
  }

  container.innerHTML = `<div class="empty-state detail-loading-state"><div class="spinner"></div><p class="empty-desc detail-loading-desc">正在加载作品详情…</p></div>`;

  let detail;
  try {
    detail = await api.getBookDetail(bookId);
  } catch (err) {
    container.innerHTML = `
      <div class="detail-backbar">
        <button type="button" class="btn btn-secondary" data-action="back">${iconHtml('chevron-left', 'icon-sm')}<span>返回书库</span></button>
      </div>
      <div class="diag-card is-error">
        <div class="diag-copy">
          <div class="diag-title">无法加载作品</div>
          <p class="diag-msg">${esc(err.message)}</p>
        </div>
      </div>
    `;
    container.querySelector('[data-action="back"]')?.addEventListener('click', () => navigate('library'));
    return;
  }

  const book = detail.book || detail;
  const chapters = normalizeChapters(detail);
  const bookmarks = Array.isArray(detail.bookmarks) ? detail.bookmarks : [];
  const readingState = detail.reading_state || {};
  const chapterLink = detail.chapter_link || null;
  const pct = bookProgressPercent({ ...book, completed: readingState.completed || book.completed });
  const coverUrl = api.coverUrl(book.id, book.cover_url);
  const tags = Array.isArray(book.tags)
    ? [...new Set(book.tags.map((t) => String(t ?? '').trim()).filter(Boolean))]
    : [];
  const sourceId = chapterLink?.metadata?.source_id || book.source_id || '';
  const workId = chapterLink?.metadata?.manga_id || book.id;

  const isCompleted = Boolean(readingState.completed || book.completed);
  const isExplicitUnread = Boolean(readingState.explicitly_unread);
  const currentPage = Math.min((Number(book.current_page) || 0) + 1, Number(book.page_count) || 1);
  const continuing = currentPage > 1 && !isCompleted && !isExplicitUnread;
  const primaryReadText = continuing ? '继续阅读' : isCompleted ? '重新阅读' : '开始阅读';
  const readLabel = continuing ? `继续阅读（第 ${currentPage} 页）` : primaryReadText;

  const sourceLabel = sourceId ? sourceId : '本地归档';
  const hasTagStrip = isCompleted || isExplicitUnread || tags.length > 0;
  const descText = typeof book.description === 'string' ? book.description.trim() : '';

  container.innerHTML = `
    <section class="detail-view">
      <div class="detail-backbar">
        <button type="button" class="btn btn-ghost detail-back-btn" data-action="back">
          ${iconHtml('chevron-left', 'icon-sm')}<span>返回</span>
        </button>
        <div class="page-actions">
          <button type="button" class="icon-btn detail-edit-btn" data-action="edit-meta" aria-label="编辑信息" title="编辑标题与分类">
            ${iconHtml('edit')}
          </button>
        </div>
      </div>

      <div class="detail-hero-card">
        <div class="detail-hero-inner">
          <div class="detail-cover-col">
            <div class="detail-cover-box">
              <div class="book-cover detail-hero-cover">
                <img src="${esc(coverUrl)}" alt="${esc(book.title)}"
                     onerror="this.style.display='none';this.nextElementSibling.hidden=false;" />
                <div class="book-cover-fallback" hidden>${esc(book.title)}</div>
              </div>
            </div>
            <div class="detail-cover-progress">
              <div class="progress-track detail-progress-track">
                <div class="progress-fill ${isCompleted || pct >= 100 ? 'is-done' : ''}" style="width:${pct}%"></div>
              </div>
              <div class="hero-progress-text detail-progress-meta">
                <span>${continuing ? `${currentPage} / ${book.page_count} 页` : book.page_count ? `共 ${book.page_count} 页` : '阅读进度'}</span>
                <span class="detail-progress-pct">${pct}%</span>
              </div>
            </div>
          </div>

          <div class="detail-meta-col">
            <h1 class="detail-title">${esc(book.title)}</h1>
            <div class="detail-author">${esc(book.author || '未知作者')}</div>

            <div class="detail-meta-pills">
              ${book.category ? `
                <span class="detail-meta-pill">
                  ${iconHtml('folder', 'icon-sm')}
                  <span>${esc(book.category)}</span>
                </span>
              ` : ''}
              <span class="detail-meta-pill">
                ${iconHtml(sourceId ? 'globe' : 'library', 'icon-sm')}
                <span>${esc(sourceLabel)}</span>
              </span>
              ${book.last_read_at ? `
                <span class="detail-meta-pill">
                  ${iconHtml('updates', 'icon-sm')}
                  <span>上次阅读 ${esc(formatRelativeTime(book.last_read_at))}</span>
                </span>
              ` : ''}
            </div>

            ${hasTagStrip ? `
              <div class="detail-tags">
                ${isCompleted ? '<span class="badge badge-green">已读完</span>' : ''}
                ${isExplicitUnread ? '<span class="badge badge-amber">手动标未读</span>' : ''}
                ${tags.map((t) => `<span class="badge badge-neutral">${esc(t)}</span>`).join('')}
              </div>
            ` : ''}

            ${descText ? `
              <div class="detail-desc-wrap" id="detail-desc-wrap">
                <p class="detail-desc is-clamped" id="detail-desc-text">${esc(descText)}</p>
                <button type="button"
                        class="detail-desc-toggle"
                        data-action="toggle-desc"
                        aria-expanded="false"
                        aria-controls="detail-desc-text"
                        hidden>
                  <span class="detail-desc-toggle-label">展开全部</span>
                  ${iconHtml('chevron-down', 'icon-sm')}
                </button>
              </div>
            ` : ''}

            <div class="detail-actions">
              <button type="button" class="btn btn-primary detail-read-cta" data-action="read-now" aria-label="${esc(readLabel)}">
                ${iconHtml('book-open', 'icon-sm')}<span>${esc(primaryReadText)}</span>
              </button>
              <button type="button" class="icon-btn detail-fav-btn ${book.favorite ? 'is-fav' : ''}"
                      data-action="toggle-fav"
                      aria-label="${book.favorite ? '取消收藏' : '收藏'}"
                      aria-pressed="${book.favorite ? 'true' : 'false'}"
                      title="${book.favorite ? '取消收藏' : '收藏'}">
                ${iconHtml(book.favorite ? 'heart-fill' : 'heart')}
              </button>
              <button type="button" class="icon-btn detail-overflow-btn" data-action="overflow-menu"
                      aria-label="更多操作" aria-haspopup="menu" title="更多操作">
                ${iconHtml('more')}
              </button>
            </div>
          </div>
        </div>
      </div>

      <div class="detail-body">
        <div class="detail-section-title">
          <span class="detail-section-heading">章节与卷册<span class="detail-section-count" id="detail-chapter-count">${chapters.length}</span></span>
          <div class="page-actions detail-section-actions">
            <button type="button" class="btn btn-ghost btn-sm" data-action="mark-all-read">标已读</button>
            <button type="button" class="btn btn-ghost btn-sm" data-action="mark-all-unread">标未读</button>
          </div>
        </div>

        <div id="detail-scanlator-bar-slot"></div>
        <div class="chapter-list" id="detail-chapter-list" role="list">
          ${chapters.map((ch, idx) => {
            const targetBookId = ch.book_id || book.id;
            const isRead = Boolean(ch.completed) && !ch.explicitly_unread;
            const isUnread = !isRead && !(Number(ch.current_page) > 0);
            const titleText = ch.title || (ch.chapter_number != null ? `第 ${ch.chapter_number} 话` : `章节 ${idx + 1}`);
            const toggleLabel = isRead ? '标为未读' : '标为已读';
            return `
              <div class="chapter-row ${isRead ? 'is-read' : ''} ${isUnread ? 'is-unread' : ''}" role="listitem">
                <div class="chapter-main"
                     role="button"
                     tabindex="0"
                     data-chapter-read="${esc(targetBookId)}"
                     data-chapter-page="${Number(ch.current_page) || 0}"
                     aria-label="阅读 ${esc(titleText)}">
                  <div class="chapter-copy">
                    <div class="chapter-title" title="${esc(titleText)}">${esc(titleText)}</div>
                    <div class="chapter-sub">
                      ${renderChapterStatus(ch)}
                      ${ch.page_count ? `<span class="chapter-meta-text">${ch.page_count} 页</span>` : ''}
                      ${ch.updated_at ? `<span class="chapter-meta-text">${esc(formatRelativeTime(ch.updated_at))}</span>` : ''}
                    </div>
                  </div>
                  <span class="chapter-read-cue" aria-hidden="true">${iconHtml('chevron-right', 'icon-sm')}</span>
                </div>
                <div class="chapter-btns">
                  <button type="button"
                          class="chapter-toggle-btn ${isRead ? 'is-read' : ''}"
                          data-chapter-toggle-unread="${esc(targetBookId)}"
                          data-next-unread="${isRead ? '1' : '0'}"
                          aria-label="${toggleLabel}"
                          aria-pressed="${isRead ? 'true' : 'false'}"
                          title="${toggleLabel}">
                    ${iconHtml(isRead ? 'check-circle' : 'check', 'icon-sm')}
                  </button>
                </div>
              </div>
            `;
          }).join('')}
        </div>

        <div id="detail-comicinfo-slot"></div>
        <div class="detail-archive-slot" id="detail-archive-slot"></div>

        ${bookmarks.length ? `
          <div class="detail-section-title">
            <span class="detail-section-heading">书签与摘录<span class="detail-section-count">${bookmarks.length}</span></span>
          </div>
          <div class="detail-bookmark-list">
            ${bookmarks.map((bm) => `
              <div class="bookmark-row">
                <div class="bookmark-body" role="button" tabindex="0" data-bm-open="${Number(bm.page) || 0}">
                  <div class="bookmark-page">第 ${(Number(bm.page) || 0) + 1} 页</div>
                  ${bm.note || bm.excerpt ? `<div class="bookmark-note">${esc(bm.note || bm.excerpt)}</div>` : ''}
                </div>
                <button type="button" class="icon-btn" data-bm-del="${esc(bm.id)}" aria-label="删除书签">
                  ${iconHtml('trash', 'icon-sm')}
                </button>
              </div>
            `).join('')}
          </div>
        ` : ''}
      </div>
    </section>
  `;

  // 简介 3 行折叠溢出检测：短简介绝不显示折叠按钮，长简介优雅切换展开/收起
  const descWrap = container.querySelector('#detail-desc-wrap');
  const descEl = container.querySelector('#detail-desc-text');
  const descToggleBtn = container.querySelector('[data-action="toggle-desc"]');
  let descResizeObserver = null;
  let descRafId = 0;

  const syncDescOverflow = () => {
    if (!descWrap || !descEl || !descToggleBtn || !descEl.isConnected) return;
    const isExpanded = descWrap.classList.contains('is-expanded');
    if (isExpanded) {
      descToggleBtn.hidden = false;
      descWrap.classList.add('has-overflow');
      return;
    }
    const overflows = descEl.scrollHeight > descEl.clientHeight + 2;
    descToggleBtn.hidden = !overflows;
    descWrap.classList.toggle('has-overflow', overflows);
  };

  if (descWrap && descEl && descToggleBtn) {
    if (typeof requestAnimationFrame === 'function') {
      descRafId = requestAnimationFrame(() => syncDescOverflow());
    } else {
      syncDescOverflow();
    }
    if (typeof ResizeObserver === 'function') {
      descResizeObserver = new ResizeObserver(() => syncDescOverflow());
      descResizeObserver.observe(descEl);
    }
    container.__yejianDetailCleanup = () => {
      if (descRafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(descRafId);
        descRafId = 0;
      }
      if (descResizeObserver) {
        descResizeObserver.disconnect();
        descResizeObserver = null;
      }
    };
  }

  if (typeof container.__yejianArchiveCleanup === 'function') {
    container.__yejianArchiveCleanup();
    container.__yejianArchiveCleanup = null;
  }
  const archiveSlot = container.querySelector('#detail-archive-slot');
  if (archiveSlot) {
    container.__yejianArchiveCleanup = mountPersonalArchiveCard(archiveSlot, {
      bookId: String(book.id),
      onToast: showToast,
    });
  }

  // v7.5 U12a：溢出菜单内的动作与既有 data-action 复用同一批函数，功能零删减
  const openGlossary = () => actions.openGlossaryDrawer(workId, book.title);
  const openCharacters = () => actions.openCharactersDrawer(workId, book.title);
  const openRecap = () => {
    haptic('light');
    openRecapModal({ workId, workTitle: book.title });
  };
  const openMigration = () => {
    actions.openMigrationModal({
      fromSourceId: sourceId || 'local',
      fromMangaKey: chapterLink?.metadata?.manga_id || book.id,
      mangaTitle: book.title,
      bookId: book.id,
      chapters: chapters.map((ch) => ({
        chapter_id: String(ch.id || ch.book_id || book.id),
        title: ch.title || book.title,
        chapter_number: ch.chapter_number ?? null,
        volume_number: ch.volume_number ?? null,
        current_page: Number(ch.current_page) || 0,
        page_count: Number(ch.page_count) || 0,
        completed: Boolean(ch.completed),
        explicitly_unread: Boolean(ch.explicitly_unread),
      })),
    });
  };
  const softDelete = async () => {
    await api.softDeleteBook(book.id);
    showToast('已移入回收站，可随时恢复', 'info');
    navigate('library');
  };

  // 溢出菜单 action sheet：常用动作依次排列，「移入回收站」danger 红钉在最底部
  const openDetailOverflowMenu = () => {
    haptic('light');
    const items = [
      { act: 'migrate', icon: 'swap', label: '换源迁移' },
      { act: 'glossary', icon: 'glossary', label: '本书术语表' },
      { act: 'characters', icon: 'users', label: '角色人设' },
      { act: 'recap', icon: 'sparkles', label: 'AI 前情提要（防剧透）', cls: 'detail-recap-btn' },
    ];
    openModal({
      title: book.title,
      sheet: true,
      bodyHtml: `
        <div class="detail-overflow-menu" role="menu">
          ${items.map((it) => `
            <button type="button" class="detail-overflow-item${it.cls ? ` ${it.cls}` : ''}" role="menuitem" data-overflow-act="${it.act}">
              <span class="detail-overflow-icon" aria-hidden="true">${iconHtml(it.icon, 'icon-sm')}</span>
              <span>${esc(it.label)}</span>
            </button>
          `).join('')}
          <div class="detail-overflow-divider" aria-hidden="true"></div>
          <button type="button" class="detail-overflow-item is-danger" role="menuitem" data-overflow-act="soft-delete">
            <span class="detail-overflow-icon" aria-hidden="true">${iconHtml('trash', 'icon-sm')}</span>
            <span>移入回收站</span>
          </button>
        </div>
      `,
      onMount: (panel, close) => {
        panel.querySelectorAll('[data-overflow-act]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const act = btn.getAttribute('data-overflow-act');
            haptic('light');
            close();
            setTimeout(() => {
              if (act === 'migrate') openMigration();
              else if (act === 'glossary') openGlossary();
              else if (act === 'characters') openCharacters();
              else if (act === 'recap') openRecap();
              else if (act === 'soft-delete') softDelete();
            }, 140);
          });
        });
      },
    });
  };

  container.onclick = async (e) => {
    const bmOpen = e.target.closest('[data-bm-open]');
    if (bmOpen) {
      actions.openReader({
        bookId: book.id,
        title: book.title,
        sourceId,
        workId,
        startPage: Number(bmOpen.getAttribute('data-bm-open')) || 0,
      });
      return;
    }

    const bmDel = e.target.closest('[data-bm-del]');
    if (bmDel) {
      await api.deleteBookmark(bmDel.getAttribute('data-bm-del'));
      showToast('已删除书签', 'info');
      renderDetailView(container, actions, bookId);
      return;
    }

    const toggleUnread = e.target.closest('[data-chapter-toggle-unread]');
    if (toggleUnread) {
      const targetId = toggleUnread.getAttribute('data-chapter-toggle-unread');
      const toUnread = toggleUnread.getAttribute('data-next-unread') === '1';
      await api.patchBook(targetId, toUnread ? { mark_unread: true } : { mark_read: true });
      haptic('light');
      showToast(toUnread ? '已手动标为未读' : '已标为已读', 'success');
      renderDetailView(container, actions, bookId);
      return;
    }

    const chRead = e.target.closest('[data-chapter-read]');
    if (chRead) {
      const targetId = chRead.getAttribute('data-chapter-read');
      const startPage = Number(chRead.getAttribute('data-chapter-page')) || 0;
      actions.openReader({
        bookId: targetId,
        title: book.title,
        sourceId,
        workId,
        startPage,
      });
      return;
    }

    const actionEl = e.target.closest('[data-action]');
    if (!actionEl) return;
    const act = actionEl.getAttribute('data-action');
    if (act === 'back') {
      navigate(store.previousRoute || 'library');
    } else if (act === 'toggle-desc') {
      if (descWrap && descEl && descToggleBtn) {
        const nextExpanded = !descWrap.classList.contains('is-expanded');
        descWrap.classList.toggle('is-expanded', nextExpanded);
        descEl.classList.toggle('is-clamped', !nextExpanded);
        descToggleBtn.setAttribute('aria-expanded', nextExpanded ? 'true' : 'false');
        const labelSpan = descToggleBtn.querySelector('.detail-desc-toggle-label');
        if (labelSpan) labelSpan.textContent = nextExpanded ? '收起简介' : '展开全部';
        haptic('selection');
      }
    } else if (act === 'read-now') {
      actions.openReader({
        bookId: book.id,
        title: book.title,
        sourceId,
        workId,
      });
    } else if (act === 'toggle-fav') {
      // v7.5 U8a：在重渲染前的旧按钮元素上立即触发弹簧+粒子（粒子层挂 body，替换不影响飞行）
      const favBtn = actionEl;
      const willFav = !book.favorite;
      if (willFav) {
        springTo(1, 1, { stiffness: 260, damping: 11, velocity: 5.5 }, (v) => {
          favBtn.style.transform = `scale(${v})`;
        });
        const favColors = isMilkFrogSkin() ? ['#FFCA41', '#80AF5F', '#F76051', '#FFF0BE'] : undefined;
        burstParticles(favBtn, { count: 10, shape: 'dot', spread: 34, duration: 560, ...(favColors ? { colors: favColors } : {}) });
        // v8.0：收藏心形爆破是明确的成功级情感节点，medium 才配得上粒子绽放
        haptic('medium');
      } else {
        haptic('light');
      }
      // v7.6 · 乐观翻转 UI（图标/按压态即时跟手）；失败必须回滚并明示，绝不静默吞错
      const applyFavUi = (fav) => {
        favBtn.classList.toggle('is-fav', fav);
        favBtn.setAttribute('aria-pressed', fav ? 'true' : 'false');
        favBtn.innerHTML = iconHtml(fav ? 'heart-fill' : 'heart');
      };
      const prevFav = Boolean(book.favorite);
      book.favorite = willFav;
      applyFavUi(willFav);
      try {
        await api.patchBook(book.id, { favorite: willFav });
      } catch {
        // 回滚乐观状态：按钮还原、数据还原、整视图重绘兜底，并明确告知用户
        book.favorite = prevFav;
        if (document.contains(favBtn)) applyFavUi(prevFav);
        showToast('收藏状态更新失败', 'error');
        renderDetailView(container, actions, bookId);
        return;
      }
      renderDetailView(container, actions, bookId);
    } else if (act === 'overflow-menu') {
      openDetailOverflowMenu();
    } else if (act === 'mark-all-read') {
      await api.patchBook(book.id, { mark_read: true });
      showToast('已标记为已读', 'success');
      renderDetailView(container, actions, bookId);
    } else if (act === 'mark-all-unread') {
      await api.patchBook(book.id, { mark_unread: true });
      showToast('已手动标为未读', 'success');
      renderDetailView(container, actions, bookId);
    } else if (act === 'glossary') {
      openGlossary();
    } else if (act === 'characters') {
      openCharacters();
    } else if (act === 'recap') {
      openRecap();
    } else if (act === 'migrate') {
      openMigration();
    } else if (act === 'soft-delete') {
      await softDelete();
    } else if (act === 'edit-meta') {
      openModal({
        title: '编辑作品信息',
        bodyHtml: `
          <div class="field-group">
            <label class="field-label" for="edit-book-title">书名</label>
            <input id="edit-book-title" class="input" value="${esc(book.title)}" />
          </div>
          <div class="field-group">
            <label class="field-label" for="edit-book-cat">分类</label>
            <input id="edit-book-cat" class="input" value="${esc(book.category || '')}" placeholder="默认" />
          </div>
        `,
        footerHtml: `
          <button type="button" class="btn btn-secondary" data-modal-close>取消</button>
          <button type="button" class="btn btn-primary" id="save-book-meta">保存</button>
        `,
        onMount: (panel, close) => {
          panel.querySelector('#save-book-meta')?.addEventListener('click', async () => {
            const title = panel.querySelector('#edit-book-title').value.trim();
            const category = panel.querySelector('#edit-book-cat').value.trim();
            await api.patchBook(book.id, { title: title || undefined, category });
            close();
            showToast('作品信息已更新', 'success');
            renderDetailView(container, actions, bookId);
          });
        },
      });
    }
  };

  container.onkeydown = (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const interactive = e.target.closest('.chapter-main[data-chapter-read], .bookmark-body[data-bm-open]');
    if (!interactive) return;
    e.preventDefault();
    interactive.click();
  };

  // v8.0 · P0-3：详情页氛围漫射统一走 ambient.js 取色管线（亮度感知衰减）。
  // 取代旧的 32x32 手工采样与整图 blur 漫射层——白封面/黑白封面在 OLED 下
  // 强烈衰减成克制的暖纸金微光，绝不把卡片上 2/3 洗成灰雾。
  const detailHeroCard = container.querySelector('.detail-hero-card');
  const coverImg = container.querySelector('.detail-cover-box img');
  if (detailHeroCard && coverImg) {
    extractCoverAmbient(coverImg).then((palette) => {
      if (!detailHeroCard.isConnected) return;
      applyAmbientGlow(detailHeroCard, palette);
    }).catch(() => { /* 静默 */ });
  }

  // v8.0 · P0-4：异形宽高比封面双层适配（宽画集/窄书脊不再硬裁毁容）
  hydrateCoverFitAdaptive(container);

  // v7.0-B: 异步拉取本地归档 ComicInfo.xml 元数据与卷内书签目录（Komga/Kavita/Mihon 规范）
  api.getComicInfo(book.id).then((ci) => {
    const slot = container.querySelector('#detail-comicinfo-slot');
    if (!slot || !ci?.available || !ci.comic_info) return;
    const info = ci.comic_info;
    const metaPairs = [];
    if (info.localized_series || info.series) metaPairs.push(['系列', info.localized_series || info.series]);
    if (info.writer) metaPairs.push(['编剧', info.writer]);
    if (info.penciller && info.penciller !== info.writer) metaPairs.push(['作画', info.penciller]);
    if (info.year) metaPairs.push(['年份', info.year]);
    if (info.format) metaPairs.push(['装帧', info.format]);
    if (ci.inferred_direction) {
      const dirMap = { rtl: '日漫从右向左', ltr: '美漫从左向右', webtoon: '长条漫' };
      metaPairs.push(['推荐方向', dirMap[ci.inferred_direction] || ci.inferred_direction]);
    }
    const tocList = Array.isArray(ci.toc_bookmarks) ? ci.toc_bookmarks : [];
    // v8.0 · P0-5：genre 与 tags 落库常是同一份数据，合并展示前必须去重
    // （trim + 忽略重复项，保持原有顺序——消灭「科幻 校园 科幻 校园」）
    const ciTags = [];
    const seenTags = new Set();
    for (const raw of [...(info.genre || []), ...(info.tags || [])]) {
      const t = String(raw ?? '').trim();
      if (!t || seenTags.has(t)) continue;
      seenTags.add(t);
      ciTags.push(t);
      if (ciTags.length >= 10) break;
    }

    slot.innerHTML = `
      <div class="comicinfo-card" id="detail-comicinfo-card">
        <div class="comicinfo-head">
          <span class="comicinfo-title">关于这本书</span>
          <div class="comicinfo-head-badges">
            ${ci.is_oneshot ? '<span class="badge badge-amber">短篇 One-Shot</span>' : ''}
            ${ci.double_page_indices?.length ? `<span class="badge badge-neutral">含 ${ci.double_page_indices.length} 处标注跨页</span>` : ''}
          </div>
        </div>
        ${metaPairs.length ? `
          <dl class="comicinfo-meta-grid">
            ${metaPairs.map(([k, v]) => `
              <div class="comicinfo-meta-item">
                <dt class="comicinfo-meta-key">${esc(k)}</dt>
                <dd class="comicinfo-meta-val">${esc(v)}</dd>
              </div>
            `).join('')}
          </dl>
        ` : ''}
        ${info.summary && !book.description ? `<p class="detail-desc comicinfo-summary">${esc(info.summary)}</p>` : ''}
        ${ciTags.length ? `<div class="chip-row">${ciTags.map((t) => `<span class="badge badge-neutral">${esc(t)}</span>`).join('')}</div>` : ''}
        ${tocList.length ? `
          <div>
            <div class="comicinfo-toc-caption">卷内目录（点选直达对应页）</div>
            <div class="comicinfo-toc-list">
              ${tocList.map((item) => `
                <button type="button" class="btn btn-secondary btn-sm" data-ci-jump-page="${Number(item.page) || 0}">
                  <span>${esc(item.title)} · P${(Number(item.page) || 0) + 1}</span>
                </button>
              `).join('')}
            </div>
          </div>
        ` : ''}
      </div>
    `;
    slot.querySelectorAll('[data-ci-jump-page]').forEach((btn) => {
      btn.addEventListener('click', () => {
        haptic('light');
        actions.openReader({
          bookId: book.id,
          title: book.title,
          startPage: Number(btn.dataset.ciJumpPage) || 0,
        });
      });
    });
  }).catch(() => {});

  // v7.0-C: 汉化组筛选与同话重复章节自动折叠（Mihon / Komikku / Yōkai）
  const scanlators = [...new Set(chapters.map((c) => String(c.scanlator || '').trim()).filter(Boolean))];
  const chNums = chapters.map((c) => c.chapter_number).filter((n) => n !== null && n !== undefined && Number(n) >= 0);
  const hasDupChapters = new Set(chNums).size < chNums.length;
  if (scanlators.length > 1 || hasDupChapters) {
    const prefKey = `yejian_scanlator_pref_${workId}`;
    let pref = { preferred: '', skipDuplicates: true };
    try {
      const saved = JSON.parse(localStorage.getItem(prefKey) || 'null');
      if (saved && typeof saved === 'object') pref = { ...pref, ...saved };
    } catch { /* ignore */ }

    const barSlot = container.querySelector('#detail-scanlator-bar-slot');
    const listEl = container.querySelector('#detail-chapter-list');
    const countEl = container.querySelector('#detail-chapter-count');

    const applyScanlatorFilter = () => {
      try { localStorage.setItem(prefKey, JSON.stringify(pref)); } catch { /* ignore */ }
      const seenNums = new Set();
      let visibleCount = 0;
      const rows = listEl?.querySelectorAll('.chapter-row') || [];
      chapters.forEach((ch, idx) => {
        const row = rows[idx];
        if (!row) return;
        const sc = String(ch.scanlator || '').trim();
        let hide = false;
        if (pref.preferred && sc && sc !== pref.preferred) hide = true;
        if (!hide && pref.skipDuplicates && ch.chapter_number != null && Number(ch.chapter_number) >= 0) {
          const numKey = String(ch.chapter_number);
          if (seenNums.has(numKey)) hide = true;
          else seenNums.add(numKey);
        }
        row.hidden = hide;
        if (!hide) visibleCount += 1;
      });
      if (countEl) countEl.textContent = String(visibleCount);
    };

    if (barSlot) {
      barSlot.innerHTML = `
        <div class="scanlator-filter-bar">
          <div class="scanlator-filter-group">
            <label class="text-muted scanlator-filter-label" for="detail-scanlator-select">汉化组筛选</label>
            <select id="detail-scanlator-select" class="select scanlator-select">
              <option value="">全部汉化组（${scanlators.length}）</option>
              ${scanlators.map((s) => `<option value="${esc(s)}" ${pref.preferred === s ? 'selected' : ''}>${esc(s)}</option>`).join('')}
            </select>
          </div>
          <label class="scanlator-dup-toggle">
            <input type="checkbox" id="detail-skip-dup-chk" ${pref.skipDuplicates ? 'checked' : ''} />
            <span>自动跳过同话重复章</span>
          </label>
        </div>
      `;
      barSlot.querySelector('#detail-scanlator-select')?.addEventListener('change', (e) => {
        pref.preferred = e.target.value;
        applyScanlatorFilter();
      });
      barSlot.querySelector('#detail-skip-dup-chk')?.addEventListener('change', (e) => {
        pref.skipDuplicates = e.target.checked;
        applyScanlatorFilter();
      });
      applyScanlatorFilter();
    }
  }
}
