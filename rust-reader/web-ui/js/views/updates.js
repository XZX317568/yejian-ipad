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
import {
  ensureHistoryBooksLoaded,
  renderReadingHistoryHtml,
} from './library-history.js';
import { enhanceSegmented, haptic } from '../motion.js';

let isChecking = false;
let isAuditingHealth = false;
let healthAuditReport = null;
let activeSubTab = 'updates'; // 'updates' | 'history'

export async function refreshUpdatesData() {
  const res = await api.getUpdates({ silent: true });
  store.updates = Array.isArray(res?.groups) ? res.groups : [];
  return store.updates;
}

function isChallengeIssue(health, lastError) {
  return (
    health === 'challenge_required' ||
    /cloudflare|verify|captcha|challenge|403|盾|挑战|验证/i.test(String(lastError || ''))
  );
}

function isFaultIssue(health, lastError) {
  return (
    health === 'offline' ||
    health === 'broken' ||
    health === 'degraded' ||
    Boolean(String(lastError || '').trim())
  );
}

async function fetchInstalledSources() {
  const fetcher = typeof api.listSources === 'function' ? api.listSources : api.getSources;
  if (typeof fetcher !== 'function') return Array.isArray(store.sources) ? store.sources : [];
  const res = await fetcher.call(api, { silent: true });
  const list = Array.isArray(res?.sources) ? res.sources : (Array.isArray(res) ? res : []);
  store.sources = list;
  return list;
}

async function runSourceHealthAudit() {
  const [sources, updates] = await Promise.all([
    fetchInstalledSources().catch(() => (Array.isArray(store.sources) ? store.sources : [])),
    (store.updates.length ? Promise.resolve(store.updates) : refreshUpdatesData().catch(() => store.updates)),
  ]);

  const sourceMap = new Map();
  for (const s of sources) {
    if (!s || !s.id) continue;
    sourceMap.set(s.id, {
      sourceId: s.id,
      sourceName: s.name || s.id,
      health: s.health || 'healthy',
      lastError: s.last_error || '',
      actionUrl: s.action_url || s.base_url || '',
      affectedWorks: [],
    });
  }

  for (const g of updates) {
    const sid = g?.source_id;
    if (!sid) continue;
    if (!sourceMap.has(sid)) {
      sourceMap.set(sid, {
        sourceId: sid,
        sourceName: g.source_name || sid,
        health: g.health || 'healthy',
        lastError: g.last_error || '',
        actionUrl: g.action_url || '',
        affectedWorks: [],
      });
    }
    const entry = sourceMap.get(sid);
    if (g.health && g.health !== 'healthy') {
      entry.health = g.health;
    }
    if (g.last_error && !entry.lastError) {
      entry.lastError = g.last_error;
    }
    if (g.action_url && !entry.actionUrl) {
      entry.actionUrl = g.action_url;
    }
    if (g.title) {
      const exists = entry.affectedWorks.some((w) => w.title === g.title);
      if (!exists) {
        entry.affectedWorks.push({
          title: g.title,
          bookId: g.book_id || '',
        });
      }
    }
  }

  let healthyCount = 0;
  let challengeCount = 0;
  let faultCount = 0;
  const issues = [];

  for (const item of sourceMap.values()) {
    const challenge = isChallengeIssue(item.health, item.lastError);
    const fault = !challenge && isFaultIssue(item.health, item.lastError);
    if (challenge) {
      challengeCount += 1;
      issues.push({
        ...item,
        kind: 'challenge',
        message: '这个来源想确认你是真人读者，去完成一次网页验证就好。',
      });
    } else if (fault) {
      faultCount += 1;
      issues.push({
        ...item,
        kind: 'fault',
        message: '暂时连不上，已自动重试；也可以找找别的来源无损换过去。',
      });
    } else {
      healthyCount += 1;
    }
  }

  issues.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'challenge' ? -1 : 1;
    return a.sourceName.localeCompare(b.sourceName);
  });

  healthAuditReport = {
    checkedAt: new Date().toISOString(),
    totalSources: sourceMap.size,
    healthyCount,
    challengeCount,
    faultCount,
    issues,
  };
  return healthAuditReport;
}

function jumpToAlternativeSearch(title) {
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) {
    navigate('discover');
    return;
  }
  navigate('discover', { query: cleanTitle });
  let attempts = 0;
  const tryTrigger = () => {
    attempts += 1;
    const leaveBtn = document.querySelector('[data-action="leave-source"]');
    const input = document.getElementById('global-search-input');
    if (!input && leaveBtn) {
      leaveBtn.click();
    }
    if (input) {
      input.value = cleanTitle;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const searchBtn = document.querySelector('[data-action="run-global-search"]');
      if (searchBtn) {
        searchBtn.click();
      } else {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      }
      return;
    }
    if (attempts < 20) {
      setTimeout(tryTrigger, 60);
    }
  };
  setTimeout(tryTrigger, 60);
}

function renderHealthAuditCard() {
  if (!healthAuditReport) return '';
  const { checkedAt, totalSources, healthyCount, challengeCount, faultCount, issues } = healthAuditReport;

  return `
    <section class="health-audit-card" aria-label="源健康体检摘要">
      <div class="health-audit-head">
        <div class="health-audit-title-wrap">
          <div class="health-audit-title">
            ${iconHtml('shield-alert', 'icon-sm')}
            <span>来源状态摘要</span>
          </div>
          <div class="health-audit-sub">
            共检查 ${totalSources} 个源 · ${esc(formatRelativeTime(checkedAt) || '刚刚')}
          </div>
        </div>
        <div class="health-audit-head-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-action="run-health-audit" ${isAuditingHealth ? 'disabled' : ''}>
            ${isAuditingHealth ? '<span class="spinner"></span>' : iconHtml('refresh', 'icon-sm')}
            <span>重新检查</span>
          </button>
          <button type="button" class="btn btn-ghost btn-sm" data-action="dismiss-health-audit" aria-label="收起体检摘要">
            ${iconHtml('close', 'icon-sm')}
            <span>收起</span>
          </button>
        </div>
      </div>

      <div class="health-audit-metrics">
        <div class="health-metric is-healthy">
          <div class="health-metric-value">${healthyCount}</div>
          <div class="health-metric-label">正常源</div>
        </div>
        <div class="health-metric is-challenge">
          <div class="health-metric-value">${challengeCount}</div>
          <div class="health-metric-label">需要验证</div>
        </div>
        <div class="health-metric is-fault">
          <div class="health-metric-value">${faultCount}</div>
          <div class="health-metric-label">连不上</div>
        </div>
      </div>

      ${issues.length === 0 ? `
        <div class="health-audit-ok">
          ${iconHtml('check-circle', 'icon-sm')}
          <span>${totalSources > 0 ? '所有已安装源与在追源状态正常，无需处理。' : '当前尚未安装漫画源，可前往探索中心添加。'}</span>
        </div>
      ` : `
        <div class="health-audit-issues">
          ${issues.map((issue) => {
            const hb = healthBadge(issue.health);
            const firstWork = issue.affectedWorks[0] || null;
            const worksText = issue.affectedWorks.length
              ? `受影响作品：${issue.affectedWorks.slice(0, 3).map((w) => w.title).join('、')}${issue.affectedWorks.length > 3 ? ` 等 ${issue.affectedWorks.length} 部` : ''}`
              : '';
            return `
              <div class="health-issue-row ${issue.kind === 'fault' ? 'is-fault' : 'is-challenge'}">
                <div class="health-issue-copy">
                  <div class="health-issue-top">
                    <span class="health-issue-name">${esc(issue.sourceName)}</span>
                    <span class="badge ${hb.cls}">${esc(hb.text)}</span>
                  </div>
                  <p class="health-issue-msg">${esc(issue.message)}</p>
                  ${issue.lastError ? `<details class="tech-details"><summary>查看技术详情</summary><code class="tech-details-body">${esc(issue.lastError)}</code></details>` : ''}
                  ${worksText ? `<div class="health-issue-works">${esc(worksText)}</div>` : ''}
                </div>
                <div class="health-issue-actions">
                  ${issue.kind === 'challenge' ? `
                    <button type="button" class="btn btn-primary btn-sm"
                            data-action="verify-source"
                            data-source-id="${esc(issue.sourceId)}"
                            data-url="${esc(issue.actionUrl)}">
                      ${iconHtml('shield-alert', 'icon-sm')}<span>去完成验证</span>
                    </button>
                  ` : ''}
                  ${firstWork ? `
                    <button type="button" class="btn btn-secondary btn-sm"
                            data-action="find-alternative"
                            data-title="${esc(firstWork.title)}">
                      ${iconHtml('swap', 'icon-sm')}<span>找找别的来源</span>
                    </button>
                  ` : (issue.kind === 'fault' ? `
                    <button type="button" class="btn btn-secondary btn-sm" data-action="goto-discover">
                      ${iconHtml('compass', 'icon-sm')}<span>前往探索中心</span>
                    </button>
                  ` : '')}
                </div>
              </div>
            `;
          }).join('')}
        </div>
      `}
    </section>
  `;
}

function renderDiagnosisBanner(group) {
  const badHealth = group.health && group.health !== 'healthy';
  if (!badHealth && !group.last_error) return '';
  const hb = healthBadge(group.health);
  const isChallenge = isChallengeIssue(group.health, group.last_error);
  const isError = group.health === 'offline' || group.health === 'broken';

  return `
    <div class="diag-card ${isError ? 'is-error' : ''}" style="margin-top:10px;width:100%;">
      <div class="diag-copy">
        <div class="diag-title">${esc(group.source_name || group.source_id || '这个来源')}${isChallenge ? '需要验证一下' : '暂时连不上，已自动重试'}</div>
        <p class="diag-msg">${isChallenge ? '它想确认一下你是真人读者，去完成一次验证就能继续追更。' : '不影响其他追更和已下载的章节，稍后再来看看就好。'}</p>
        ${group.last_error ? `<details class="tech-details"><summary>查看技术详情</summary><code class="tech-details-body">${esc(group.last_error)}</code></details>` : ''}
      </div>
      <div class="page-actions">
        ${isChallenge ? `
          <button type="button" class="btn btn-primary btn-sm"
                  data-action="verify-source"
                  data-source-id="${esc(group.source_id || '')}"
                  data-url="${esc(group.action_url || '')}">
            ${iconHtml('shield-alert', 'icon-sm')}<span>去完成验证</span>
          </button>
        ` : ''}
        ${group.title ? `
          <button type="button" class="btn btn-secondary btn-sm"
                  data-action="find-alternative"
                  data-title="${esc(group.title)}">
            ${iconHtml('swap', 'icon-sm')}<span>找找别的来源</span>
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
  if (activeSubTab === 'history') {
    await ensureHistoryBooksLoaded();
  }

  const groups = store.updates;
  const totalUnread = groups.reduce((acc, g) => acc + (Number(g.unread_count) || 0), 0);
  const problemGroups = groups.filter((g) => (g.health && g.health !== 'healthy') || g.last_error);
  const isHistoryTab = activeSubTab === 'history';

  container.innerHTML = `
    <section class="updates-view">
      <header class="page-header">
        <div class="page-title-group">
          <h1 class="page-title">追更</h1>
          <p class="page-subtitle">
            ${isHistoryTab
              ? '按时间段回顾最近读过的作品，一键接续上次页码'
              : `按作品分组展示未读更新${totalUnread > 0 ? ` · 共 ${totalUnread} 话未读` : ''}${problemGroups.length ? ` · ${problemGroups.length} 项源待处理` : ''}`
            }
          </p>
        </div>
        <div class="page-actions">
          <button type="button" class="btn btn-secondary updates-health-btn" data-action="run-health-audit" ${isAuditingHealth ? 'disabled' : ''}>
            ${isAuditingHealth ? '<span class="spinner"></span>' : iconHtml('shield-alert', 'icon-sm')}
            <span>${isAuditingHealth ? '正在检查…' : '检查来源状态'}</span>
          </button>
          <button type="button" class="btn btn-primary" data-action="check-updates" ${isChecking ? 'disabled' : ''}>
            ${isChecking ? '<span class="spinner"></span>' : iconHtml('refresh', 'icon-sm')}
            <span>${isChecking ? '正在检查…' : '检查更新'}</span>
          </button>
        </div>
      </header>

      <div class="updates-segment-wrap" role="tablist" aria-label="追更动态与阅读历史切换">
        <div class="segmented updates-tabs">
          <button type="button"
                  class="segmented-item updates-tab-item ${!isHistoryTab ? 'active' : ''}"
                  role="tab"
                  aria-selected="${!isHistoryTab}"
                  aria-pressed="${!isHistoryTab}"
                  data-action="switch-updates-tab"
                  data-tab="updates">
            <span>追更动态</span>
          </button>
          <button type="button"
                  class="segmented-item updates-tab-item ${isHistoryTab ? 'active' : ''}"
                  role="tab"
                  aria-selected="${isHistoryTab}"
                  aria-pressed="${isHistoryTab}"
                  data-action="switch-updates-tab"
                  data-tab="history">
            <span>阅读历史</span>
          </button>
        </div>
      </div>

      ${isHistoryTab ? renderReadingHistoryHtml(store.books) : `
      ${renderHealthAuditCard()}

      ${groups.length === 0 ? `
        <div class="empty-state">
          <div class="updates-empty-art" role="img" aria-label="桂冠花环环绕着一本摊开的书">
            <svg viewBox="0 0 200 160" width="200" height="160" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
              <!-- v8.0 · 追更专属手绘感阅读花环：桂冠枝叶环抱摊开的书，
                   语义=「追更全读完的完成与荣誉」；线条用主题 ink 色，淡彩用 accent 柔色 -->
              <!-- 左枝桂冠（主茎 + 五片叶，手绘微抖曲线） -->
              <path d="M52 118 q-14 -18 -8 -42 q4 -16 16 -26"
                    stroke="var(--ink-2, #7a7264)" stroke-width="2" stroke-linecap="round" fill="none"/>
              <path d="M47 100 q-12 -4 -16 -14 q12 -2 18 8 z" fill="var(--accent-soft, rgba(0,122,255,0.11))" stroke="var(--ink-2, #7a7264)" stroke-width="1.5" stroke-linejoin="round"/>
              <path d="M43 82 q-12 -6 -14 -17 q12 0 17 11 z" fill="var(--accent-soft, rgba(0,122,255,0.11))" stroke="var(--ink-2, #7a7264)" stroke-width="1.5" stroke-linejoin="round"/>
              <path d="M47 63 q-10 -9 -10 -20 q11 2 15 13 z" fill="var(--accent-soft, rgba(0,122,255,0.11))" stroke="var(--ink-2, #7a7264)" stroke-width="1.5" stroke-linejoin="round"/>
              <path d="M57 49 q-7 -11 -4 -22 q9 5 11 16 z" fill="var(--accent-soft, rgba(0,122,255,0.11))" stroke="var(--ink-2, #7a7264)" stroke-width="1.5" stroke-linejoin="round"/>
              <!-- 右枝桂冠（镜像手绘） -->
              <path d="M148 118 q14 -18 8 -42 q-4 -16 -16 -26"
                    stroke="var(--ink-2, #7a7264)" stroke-width="2" stroke-linecap="round" fill="none"/>
              <path d="M153 100 q12 -4 16 -14 q-12 -2 -18 8 z" fill="var(--accent-soft, rgba(0,122,255,0.11))" stroke="var(--ink-2, #7a7264)" stroke-width="1.5" stroke-linejoin="round"/>
              <path d="M157 82 q12 -6 14 -17 q-12 0 -17 11 z" fill="var(--accent-soft, rgba(0,122,255,0.11))" stroke="var(--ink-2, #7a7264)" stroke-width="1.5" stroke-linejoin="round"/>
              <path d="M153 63 q10 -9 10 -20 q-11 2 -15 13 z" fill="var(--accent-soft, rgba(0,122,255,0.11))" stroke="var(--ink-2, #7a7264)" stroke-width="1.5" stroke-linejoin="round"/>
              <path d="M143 49 q7 -11 4 -22 q-9 5 -11 16 z" fill="var(--accent-soft, rgba(0,122,255,0.11))" stroke="var(--ink-2, #7a7264)" stroke-width="1.5" stroke-linejoin="round"/>
              <!-- 底部缎带结（两枝收束处） -->
              <path d="M94 126 q6 -4 12 0 q-6 5 -12 0 z" fill="var(--accent, #b98a4a)" opacity="0.8"/>
              <path d="M100 127 l-4 10 l5 -3 l5 3 l-4 -10 z" fill="var(--accent, #b98a4a)" opacity="0.55"/>
              <!-- 中央摊开的书 -->
              <path d="M100 108 q-16 -10 -34 -6 l-1 -32 q18 -4 35 6 q17 -10 35 -6 l-1 32 q-18 -4 -34 6 z"
                    fill="var(--bg-elevated, #fffdf8)" stroke="var(--ink-2, #7a7264)" stroke-width="2.2" stroke-linejoin="round"/>
              <path d="M100 78 l0 30" stroke="var(--ink-2, #7a7264)" stroke-width="1.6" opacity="0.55"/>
              <path d="M72 82 q11 -3 20 2 M72 91 q11 -3 20 2 M108 82 q11 -3 20 2 M108 91 q11 -3 20 2"
                    stroke="var(--ink-3, #a89f8d)" stroke-width="1.4" stroke-linecap="round" fill="none" opacity="0.55"/>
              <!-- 书签缎带从书页间垂落 -->
              <path d="M114 76 l0 22 l3.5 -3.5 l3.5 4 l0 -22 z" fill="var(--accent, #b98a4a)" opacity="0.7"
                    stroke="var(--ink-2, #7a7264)" stroke-width="0.8" stroke-linejoin="round"/>
              <!-- 顶部三颗完成星点（追更清零的闪烁时刻） -->
              <circle cx="100" cy="30" r="2.4" fill="var(--accent, #b98a4a)" opacity="0.7"/>
              <circle cx="82" cy="38" r="1.6" fill="var(--ink-3, #a89f8d)" opacity="0.5"/>
              <circle cx="118" cy="38" r="1.6" fill="var(--ink-3, #a89f8d)" opacity="0.5"/>
              <!-- 桌面线 -->
              <path d="M40 148 q60 8 120 0" stroke="var(--ink-3, #a89f8d)" stroke-width="2" stroke-linecap="round" fill="none" opacity="0.45"/>
            </svg>
          </div>
          <h2 class="empty-title">追的漫画都看完啦</h2>
          <p class="empty-desc">泡杯茶歇一歇，养肥了再来——去逛逛探索，或在书库里添几部想追的连载。</p>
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
                  <div class="update-title">
                    ${unread > 0 ? '<span class="update-status-dot is-unread" aria-hidden="true"></span>' : ''}
                    ${esc(g.title || g.work_key)}
                  </div>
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
    if (act === 'switch-updates-tab') {
      const nextTab = actBtn.getAttribute('data-tab') === 'history' ? 'history' : 'updates';
      if (nextTab !== activeSubTab) {
        activeSubTab = nextTab;
        haptic('light');
        await renderUpdatesView(container, actions, { skipFetch: true });
      }
      return;
    } else if (act === 'history-resume') {
      const bookId = actBtn.getAttribute('data-book-id');
      if (!bookId) return;
      haptic('light');
      if (actions && typeof actions.openReader === 'function') {
        actions.openReader({ bookId });
      } else {
        navigate('detail', { bookId });
      }
      return;
    } else if (act === 'goto-library') {
      navigate('library');
      return;
    } else if (act === 'goto-discover') {
      navigate('discover');
    } else if (act === 'find-alternative') {
      const title = actBtn.getAttribute('data-title') || '';
      haptic('light');
      jumpToAlternativeSearch(title);
    } else if (act === 'dismiss-health-audit') {
      healthAuditReport = null;
      renderUpdatesView(container, actions, { skipFetch: true });
    } else if (act === 'run-health-audit' && !isAuditingHealth) {
      isAuditingHealth = true;
      renderUpdatesView(container, actions, { skipFetch: true });
      try {
        const report = await runSourceHealthAudit();
        haptic('light');
        const problemCount = report.challengeCount + report.faultCount;
        showToast(
          problemCount > 0
            ? `检查完成：${report.healthyCount} 个来源正常，${problemCount} 项待处理`
            : `检查完成：共 ${report.totalSources} 个来源，全部顺顺当当`,
          problemCount > 0 ? 'info' : 'success',
        );
      } catch {
        showToast('检查失败，请稍后再试', 'error');
      } finally {
        isAuditingHealth = false;
        renderUpdatesView(container, actions, { skipFetch: true });
      }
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
        haptic('light');
        showToast('追更检查完成', 'success');
      } finally {
        isChecking = false;
        renderUpdatesView(container, actions, { skipFetch: true });
      }
    }
  };

  // v7.6 · 内层重渲染自愈（幂等）：追更/历史切换等交互整体重建后，
  // 立即为新生的 .segmented 补回液态 pill 与激活项定位（与 #view-root 哨兵双保险）
  try {
    enhanceSegmented(container);
  } catch {
    // 增强失败绝不拖垮追更渲染
  }
}
