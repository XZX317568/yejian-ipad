/* ==========================================================================
   页间 v6 · 追更视图（按作品分组 + 清晰可行动的源故障诊断卡）
   ========================================================================== */

import { api } from '../api.js';
import { bridge } from '../bridge.js';
import { iconHtml } from '../icons.js';
import {
  store,
  navigate,
  showToast,
  esc,
  formatRelativeTime,
  healthBadge,
} from '../state.js';

let isChecking = false;

export async function refreshUpdatesData() {
  const res = await api.getUpdates({ silent: true });
  store.updates = Array.isArray(res?.groups) ? res.groups : [];
  return store.updates;
}

function renderDiagnosisBanner(group) {
  const badHealth = group.health && group.health !== 'healthy';
  if (!badHealth && !group.last_error) return '';
  const hb = healthBadge(group.health);
  const isChallenge = group.health === 'challenge_required' || /cloudflare|verify|盾|挑战/i.test(group.last_error || '');
  const isError = group.health === 'offline' || group.health === 'broken';

  return `
    <div class="diag-card ${isError ? 'is-error' : ''}" style="margin-top:10px;width:100%;">
      <div class="diag-copy">
        <div class="diag-title">${esc(hb.text)} · ${esc(group.source_id || '未知来源')}</div>
        <p class="diag-msg">${esc(group.last_error || '该漫画源暂时不可用，已为你隔离故障，不影响其他追更与本地书库。')}</p>
      </div>
      <div class="page-actions">
        ${isChallenge ? `
          <button type="button" class="btn btn-primary btn-sm"
                  data-action="verify-source"
                  data-source-id="${esc(group.source_id || '')}"
                  data-url="${esc(group.action_url || '')}">
            ${iconHtml('shield-alert', 'icon-sm')}<span>网页验证</span>
          </button>
        ` : ''}
        <button type="button" class="btn btn-secondary btn-sm" data-action="check-updates">重试</button>
      </div>
    </div>
  `;
}

export async function renderUpdatesView(container, actions, { skipFetch = false } = {}) {
  if (!skipFetch) {
    try {
      await refreshUpdatesData();
    } catch {
      // 容错
    }
  }

  const groups = store.updates;
  const totalUnread = groups.reduce((acc, g) => acc + (Number(g.unread_count) || 0), 0);
  const problemGroups = groups.filter((g) => (g.health && g.health !== 'healthy') || g.last_error);

  container.innerHTML = `
    <section class="updates-view">
      <header class="page-header">
        <div class="page-title-group">
          <h1 class="page-title">追更</h1>
          <p class="page-subtitle">
            按作品分组展示未读更新${totalUnread > 0 ? ` · 共 ${totalUnread} 话未读` : ''}
            ${problemGroups.length ? ` · ${problemGroups.length} 项源待处理` : ''}
          </p>
        </div>
        <div class="page-actions">
          <button type="button" class="btn btn-primary" data-action="check-updates" ${isChecking ? 'disabled' : ''}>
            ${isChecking ? '<span class="spinner"></span>' : iconHtml('refresh', 'icon-sm')}
            <span>${isChecking ? '正在检查…' : '检查更新'}</span>
          </button>
        </div>
      </header>

      ${groups.length === 0 ? `
        <div class="empty-state">
          <div class="empty-icon">${iconHtml('updates', 'icon-lg')}</div>
          <h2 class="empty-title">暂无追更新章节</h2>
          <p class="empty-desc">从多源探索将连载作品加入书库或下载章节后，点击「检查更新」即可按作品聚合提醒，源异常时也会直接给出诊断与修复入口。</p>
          <div class="empty-actions">
            <button type="button" class="btn btn-primary" data-action="goto-discover">
              ${iconHtml('compass', 'icon-sm')}<span>前往探索中心</span>
            </button>
            <button type="button" class="btn btn-secondary" data-action="check-updates">立即检查</button>
          </div>
        </div>
      ` : `
        <div class="update-groups">
          ${groups.map((g) => {
            const hb = healthBadge(g.health);
            const cover = g.cover_url
              ? (g.source_id ? api.proxyImageUrl(g.source_id, g.cover_url) : api.coverUrl(g.book_id, g.cover_url))
              : (g.book_id ? api.coverUrl(g.book_id) : '');
            const unread = Number(g.unread_count) || 0;
            return `
              <article class="update-group-card">
                <div class="update-cover">
                  <div class="book-cover">
                    ${cover ? `<img src="${esc(cover)}" alt="${esc(g.title)}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.hidden=false;" />` : ''}
                    <div class="book-cover-fallback" ${cover ? 'hidden' : ''}>${esc(g.title)}</div>
                  </div>
                </div>
                <div class="update-body">
                  <div class="update-title">${esc(g.title || g.work_key)}</div>
                  <div class="update-meta">
                    ${g.latest_chapter ? `最新：${esc(g.latest_chapter)}` : '已同步最新状态'}
                    ${g.updated_at ? ` · ${esc(formatRelativeTime(g.updated_at))}` : ''}
                  </div>
                  <div class="detail-tags" style="margin:8px 0 0;">
                    ${unread > 0 ? `<span class="badge badge-accent">${unread} 话未读</span>` : '<span class="badge badge-neutral">已追平</span>'}
                    <span class="badge ${hb.cls}">${esc(hb.text)}</span>
                    ${g.source_id ? `<span class="badge badge-neutral">${esc(g.source_id)}</span>` : ''}
                  </div>
                </div>
                <div class="update-actions">
                  ${g.book_id ? `
                    <button type="button" class="btn btn-primary btn-sm" data-open-book="${esc(g.book_id)}">查看详情</button>
                  ` : `
                    <button type="button" class="btn btn-secondary btn-sm"
                            data-open-remote-source="${esc(g.source_id || '')}"
                            data-open-remote-key="${esc(g.manga_key || g.work_key || '')}"
                            data-open-remote-title="${esc(g.title || '')}">
                      浏览章节
                    </button>
                  `}
                </div>
                ${renderDiagnosisBanner(g)}
              </article>
            `;
          }).join('')}
        </div>
      `}
    </section>
  `;

  container.onclick = async (e) => {
    const openBook = e.target.closest('[data-open-book]');
    if (openBook) {
      navigate('detail', { bookId: openBook.getAttribute('data-open-book') });
      return;
    }

    const openRemote = e.target.closest('[data-open-remote-source]');
    if (openRemote) {
      const sourceId = openRemote.getAttribute('data-open-remote-source');
      const mangaKey = openRemote.getAttribute('data-open-remote-key');
      const title = openRemote.getAttribute('data-open-remote-title');
      if (sourceId && mangaKey && actions.openOnlineMangaModal) {
        actions.openOnlineMangaModal(sourceId, { key: mangaKey, title });
      } else {
        navigate('discover');
      }
      return;
    }

    const actBtn = e.target.closest('[data-action]');
    if (!actBtn) return;
    const act = actBtn.getAttribute('data-action');
    if (act === 'goto-discover') {
      navigate('discover');
    } else if (act === 'verify-source') {
      actions.openWebVerifyDialog(
        {
          kind: 'cloudflare',
          message: '该漫画源需要完成网页验证以同步最新章节。',
          action_url: actBtn.getAttribute('data-url') || '',
        },
        actBtn.getAttribute('data-source-id') || '',
        () => renderUpdatesView(container, actions),
      );
    } else if (act === 'check-updates' && !isChecking) {
      isChecking = true;
      renderUpdatesView(container, actions, { skipFetch: true });
      try {
        const res = await api.checkUpdates();
        if (Array.isArray(res?.groups)) store.updates = res.groups;
        else await refreshUpdatesData();
        bridge.haptic('light');
        showToast('追更检查完成', 'success');
      } finally {
        isChecking = false;
        renderUpdatesView(container, actions, { skipFetch: true });
      }
    }
  };
}
