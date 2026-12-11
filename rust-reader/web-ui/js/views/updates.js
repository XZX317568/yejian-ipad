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
        message: item.lastError || '该漫画源触发了站点验证/过盾，请先完成网页验证。',
      });
    } else if (fault) {
      faultCount += 1;
      issues.push({
        ...item,
        kind: 'fault',
        message: item.lastError || '该漫画源连接超时或暂不可用，建议一键搜索替代源无损换源。',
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
            <span>源健康体检摘要</span>
          </div>
          <div class="health-audit-sub">
            共检查 ${totalSources} 个源 · ${esc(formatRelativeTime(checkedAt) || '刚刚')}
          </div>
        </div>
        <div class="health-audit-head-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-action="run-health-audit" ${isAuditingHealth ? 'disabled' : ''}>
            ${isAuditingHealth ? '<span class="spinner"></span>' : iconHtml('refresh', 'icon-sm')}
            <span>重新体检</span>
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
          <div class="health-metric-label">需过盾源</div>
        </div>
        <div class="health-metric is-fault">
          <div class="health-metric-value">${faultCount}</div>
          <div class="health-metric-label">故障源</div>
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
                  ${worksText ? `<div class="health-issue-works">${esc(worksText)}</div>` : ''}
                </div>
                <div class="health-issue-actions">
                  ${issue.kind === 'challenge' ? `
                    <button type="button" class="btn btn-primary btn-sm"
                            data-action="verify-source"
                            data-source-id="${esc(issue.sourceId)}"
                            data-url="${esc(issue.actionUrl)}">
                      ${iconHtml('shield-alert', 'icon-sm')}<span>前往过盾</span>
                    </button>
                  ` : ''}
                  ${firstWork ? `
                    <button type="button" class="btn btn-secondary btn-sm"
                            data-action="find-alternative"
                            data-title="${esc(firstWork.title)}">
                      ${iconHtml('swap', 'icon-sm')}<span>一键找替代源</span>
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
        <div class="diag-title">${esc(hb.text)} · ${esc(group.source_id || '未知来源')}</div>
        <p class="diag-msg">${esc(group.last_error || '该漫画源暂时不可用，已为你隔离故障，不影响其他追更与本地书库。')}</p>
      </div>
      <div class="page-actions">
        ${isChallenge ? `
          <button type="button" class="btn btn-primary btn-sm"
                  data-action="verify-source"
                  data-source-id="${esc(group.source_id || '')}"
                  data-url="${esc(group.action_url || '')}">
            ${iconHtml('shield-alert', 'icon-sm')}<span>前往过盾</span>
          </button>
        ` : ''}
        ${group.title ? `
          <button type="button" class="btn btn-secondary btn-sm"
                  data-action="find-alternative"
                  data-title="${esc(group.title)}">
            ${iconHtml('swap', 'icon-sm')}<span>一键找替代源</span>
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
            <span>${isAuditingHealth ? '正在体检…' : '源健康体检'}</span>
          </button>
          <button type="button" class="btn btn-primary" data-action="check-updates" ${isChecking ? 'disabled' : ''}>
            ${isChecking ? '<span class="spinner"></span>' : iconHtml('refresh', 'icon-sm')}
            <span>${isChecking ? '正在检查…' : '检查更新'}</span>
          </button>
        </div>
      </header>

      <div class="updates-segment-wrap" role="tablist" aria-label="追更动态与阅读历史切换">
        <div class="updates-segment">
          <button type="button"
                  class="updates-segment-btn ${!isHistoryTab ? 'is-active' : ''}"
                  role="tab"
                  aria-selected="${!isHistoryTab}"
                  data-action="switch-updates-tab"
                  data-tab="updates">
            <span>追更动态</span>
          </button>
          <button type="button"
                  class="updates-segment-btn ${isHistoryTab ? 'is-active' : ''}"
                  role="tab"
                  aria-selected="${isHistoryTab}"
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
        bridge.haptic('light');
        await renderUpdatesView(container, actions, { skipFetch: true });
      }
      return;
    } else if (act === 'history-resume') {
      const bookId = actBtn.getAttribute('data-book-id');
      if (!bookId) return;
      bridge.haptic('light');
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
      bridge.haptic('light');
      jumpToAlternativeSearch(title);
    } else if (act === 'dismiss-health-audit') {
      healthAuditReport = null;
      renderUpdatesView(container, actions, { skipFetch: true });
    } else if (act === 'run-health-audit' && !isAuditingHealth) {
      isAuditingHealth = true;
      renderUpdatesView(container, actions, { skipFetch: true });
      try {
        const report = await runSourceHealthAudit();
        bridge.haptic('light');
        const problemCount = report.challengeCount + report.faultCount;
        showToast(
          problemCount > 0
            ? `体检完成：${report.healthyCount} 正常，${problemCount} 项待处理`
            : `体检完成：共 ${report.totalSources} 个源，全部正常`,
          problemCount > 0 ? 'info' : 'success',
        );
      } catch {
        showToast('源健康体检失败，请稍后重试', 'error');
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
        bridge.haptic('light');
        showToast('追更检查完成', 'success');
      } finally {
        isChecking = false;
        renderUpdatesView(container, actions, { skipFetch: true });
      }
    }
  };
}
