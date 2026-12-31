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
import { resumeOnlineWork } from './online-shelf.js';
import { enhanceSegmented, haptic, burstParticles, prefersReducedMotion } from '../motion.js';
import { frogInteractiveArt, bindFrogInteractions } from '../mugi.js';
import { mountWatches, unmountWatches } from './watch-updates.js';
import { prepareUpdate } from './update-reading.js';
import { getVaultBookIds } from './library-vault.js';

let isChecking = false;
let lastCheck = '';
let updatesRequest = 0;
let isAuditingHealth = false;
let healthAuditReport = null;
let activeSubTab = 'updates'; // 'updates' | 'history'
let viewGeneration = 0;
let pendingRead;

// Keep the original API records intact. Navigation badges and the feed
// must both consume the selected group's count, latest chapter and date.
export function readingUpdates(groups) {
  if (!Array.isArray(groups)) return [];
  return groups.map(work => {
    const group = work.reading_group;
    if (!group) return work;
    return {
      ...work, unread_count: group.unread_count, updated_at: group.updated_at,
      latest_chapter_key: group.latest_chapter_key,
      latest_chapter: group.latest_chapter || (!group.checked ? '待检查最新话' :
        group.total === 0 ? '所选译组暂无章节' : '待核对目录'),
    };
  });
}

export async function refreshUpdatesData() {
  const ticket = ++updatesRequest;
  const res = await api.getUpdates({ silent: true });
  if (ticket !== updatesRequest) return store.updates;
  store.updates = readingUpdates(res?.groups);
  store.notify('update-count');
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
    health === 'incomplete' ||
    health === 'disabled' ||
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
        message: '未能完成检查。可稍后重试，或手动查找其他来源。',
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
  if (new URLSearchParams(globalThis.location?.search).get('classic') !== '1') return;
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
          <div class="health-metric-label">待处理</div>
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
  const incomplete = group.health === 'incomplete';
  const isChallenge = isChallengeIssue(group.health, group.last_error);
  const isError = group.health === 'offline' || group.health === 'broken';

  return `
    <div class="diag-card update-diag-card ${isError ? 'is-error' : ''}">
      <div class="diag-copy">
        <div class="diag-title">${incomplete ? '目录不完整' : isChallenge ? '需要网页验证'
          : group.health === 'disabled' ? '来源已停用' : group.health === 'auth_required' ? '请先登录来源' : '未能检查更新'}</div>
        <p class="diag-msg">${isChallenge ? '完成来源验证后，再检查更新。' : incomplete
          ? '已保留上次的章节和阅读位置。稍后重试。' : group.health === 'disabled'
          ? '在来源管理中重新启用后即可继续追更。' : '仍在追原来源。已下载的章节可以继续阅读。'}</p>
      </div>
      <div class="page-actions update-diag-actions">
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
        ${group.work_key ? `<button type="button" class="btn btn-secondary btn-sm" data-action="retry-update"
          data-work="${esc(group.work_key)}" aria-label="重试检查 ${esc(group.title || '这本漫画')}" ${isChecking ? 'disabled' : ''}>重试</button>` : ''}
      </div>
    </div>
  `;
}

// Preserve API order for equal dates. Missing timestamps are not "today".
export function groupUpdatePeriods(groups, now = new Date()) {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const week = new Date(day);
  week.setDate(day.getDate() - 6);
  const periods = new Map();
  const timestamp = item => {
    const n = Number(item.updated_at);
    return n > 0 && Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : 0;
  };
  for (const group of [...groups].sort((a, b) => timestamp(b) - timestamp(a))) {
    const t = timestamp(group);
    const label = !t ? '其他追更' : t >= day ? '今天' : t >= week ? '过去六天' : '更早';
    if (!periods.has(label)) periods.set(label, []);
    periods.get(label).push(group);
  }
  return [...periods];
}

// Keep the feed usable during a slow catalogue fetch. A second tap cancels;
// another card, a sheet, or leaving the view supersedes this request.
async function readUpdate(card, button, actions, generation) {
  const ticket = pendingRead = new AbortController();
  const {signal} = ticket;
  const cancel = () => ticket.abort();
  const privacy = store.incognito;
  const isCurrent = () => generation === viewGeneration && store.route === 'updates' &&
    button.isConnected && privacy === store.incognito;
  const visible = () => isCurrent() && !document.querySelector('#modal-root .modal-backdrop:not(.is-closing), #reader-root:not([hidden])');
  const live = () => !signal.aborted && visible();
  const notice = button.closest('article').querySelector('[data-read-notice]');
  const label = button.querySelector('[data-read-label]');
  const original = button.getAttribute('aria-label');
  const stop = store.subscribe(topic => {
    if (topic === 'route' || topic === 'incognito') cancel();
  });
  notice.hidden = true;
  button.setAttribute('aria-busy','true');
  button.setAttribute('aria-label','取消打开 ' + card.title);
  label.textContent = '取消';
  const timer = setTimeout(() => {
    if (live()) {
      notice.textContent = '暂时无法打开，请稍后再试。';
      notice.hidden = false;
    }
    cancel();
  }, 20000);
  const clear = () => {
    stop();
    clearTimeout(timer);
    if (pendingRead === ticket) pendingRead = null;
    button.removeAttribute('aria-busy');
    button.setAttribute('aria-label',original);
    label.textContent = '接着读';
  };
  signal.addEventListener('abort',clear,{once:true});
  document.addEventListener('keydown',event => { if (event.key === 'Escape') cancel(); },{signal});
  window.addEventListener('pagehide', cancel, {signal});
  try {
    const next = await prepareUpdate(card,{api,signal,isCurrent,
      hidden:()=>getVaultBookIds({strict:true,localRead:true})});
    if (!live()) return;
    cancel();
    try {
      await actions.openReader(next);
    } catch {
      if (visible() && !pendingRead) {
        notice.textContent = '无法打开阅读器，请重试或查看章节。';
        notice.hidden = false;
      }
    }
  } catch (error) {
    if (live()) {
      notice.textContent = error.message || '无法打开，请查看章节。';
      notice.hidden = false;
    }
  } finally { cancel(); }
}

export async function renderUpdatesView(container, actions, { skipFetch = false } = {}) {
  pendingRead?.abort();
  const generation = ++viewGeneration;
  if (!skipFetch) {
    try {
      await refreshUpdatesData();
    } catch {
      store.updates = [];
      lastCheck = '未能读取追更，稍后再试。';
    }
  }
  if (activeSubTab === 'history') {
    await ensureHistoryBooksLoaded();
  }
  if (generation !== viewGeneration || store.route !== 'updates') return;
  unmountWatches();

  const groups = store.updates;
  const folio = document.documentElement?.dataset?.entry === 'folio';
  const targets = new Map();
  const totalUnread = groups.reduce((acc, g) => acc + (Number(g.unread_count) || 0), 0);
  const problemGroups = groups.filter((g) => (g.health && g.health !== 'healthy') || g.last_error);
  const isHistoryTab = activeSubTab === 'history';

  container.innerHTML = `
    <section class="updates-view sumi-updates">
      <header class="sumi-heading-row page-header updates-header">
        <div class="page-title-group">
          <h1 class="page-title">追更</h1>
          ${(!isHistoryTab && (totalUnread > 0 || problemGroups.length > 0 || lastCheck)) ? `
            <p class="updates-status-line" role="status" aria-live="polite">
              ${totalUnread > 0 ? `<span class="is-unread">${totalUnread} 话未读</span>` : ''}
              ${problemGroups.length ? `<span class="is-warn">${problemGroups.length} 部待处理</span>` : ''}
              ${lastCheck && !isChecking && (!problemGroups.length || lastCheck === '检查未完成') ? `<span>${esc(lastCheck)}</span>` : ''}
            </p>
          ` : ''}
        </div>
        <div class="sumi-actions updates-header-actions">
          <button type="button" class="updates-icon-btn updates-health-btn ${problemGroups.length ? 'has-issue' : ''}"
                  data-action="run-health-audit" ${isAuditingHealth ? 'disabled' : ''}
                  title="检查来源状态" aria-label="检查来源状态">
            ${isAuditingHealth ? '<span class="spinner"></span>' : iconHtml('shield-alert', 'icon-sm')}
          </button>
          <button type="button" class="updates-check-btn sumi-done" data-action="check-updates" ${isChecking ? 'disabled' : ''}>
            ${isChecking ? '<span class="spinner"></span>' : iconHtml('refresh', 'icon-sm')}
            <span>${isChecking ? '检查中…' : '检查更新'}</span>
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
            ${totalUnread > 0 ? `<span class="updates-tab-badge">${totalUnread}</span>` : ''}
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
      <section class="migration" data-watch-feed aria-label="迁入追更"><small>正在读取迁入追更…</small></section>
      ${renderHealthAuditCard()}

      ${groups.length === 0 ? `
        <div class="empty-state updates-empty" hidden>
          <div class="sumi-empty-art">${frogInteractiveArt('sipping', { size: 'quiet' })}</div>
          <h2 class="empty-title">追的漫画都看完啦</h2>
          <p class="empty-desc">去探索新漫画，或从书库添加追更。</p>
          <div class="empty-actions">
            <button type="button" class="btn btn-primary" data-action="goto-discover">
              ${iconHtml('compass', 'icon-sm')}<span>前往探索</span>
            </button>
            <button type="button" class="btn btn-secondary" data-action="check-updates">立即检查</button>
          </div>
        </div>
      ` : `
        ${groupUpdatePeriods(groups).map(([label, works]) => `
          <h2 class="update-period">${label}</h2>
        <div class="update-groups" role="list" aria-label="${label}">
          ${works.map((g) => {
            const hb = healthBadge(g.health);
            const hasIssue = (g.health && g.health !== 'healthy') || Boolean(g.last_error);
            const localCover = g.book_id ? api.coverUrl(g.book_id) : '';
            const cover = !g.cover_url || (folio && localCover) ? localCover
              : g.source_id ? api.proxyImageUrl(g.source_id, g.cover_url) : api.coverUrl(g.book_id, g.cover_url);
            const unread = Number(g.unread_count) || 0;
            const latestLabel = g.latest_chapter || '暂无章节信息';
            const group = g.reading_group;
            const missing = group?.checked && group.total === 0;
            const subParts = [
              g.updated_at ? formatRelativeTime(g.updated_at) : '',
              g.source_name || g.source_id || '',
            ].filter(Boolean);
            // An attached volume is a cover fallback, not the destination of a series update.
            const remote = g.source_id && g.manga_key;
            const direct = folio && remote && g.can_read && unread > 0 && !missing;
            if (direct) targets.set(g.work_key,g);
            const openTargetAttrs = remote
              ? `data-open-remote-source="${esc(g.source_id)}" data-open-remote-key="${esc(g.manga_key)}" data-open-remote-title="${esc(g.title || '')}"`
              : `data-open-book="${esc(g.book_id || '')}"`;
            return `
              <article class="update-group-card ${unread > 0 ? 'has-unread' : ''} ${hasIssue ? 'has-issue' : ''}" role="listitem">
                <div class="update-row-top${direct ? ' update-direct' : ''}">
                  <div class="update-cover" role="button" tabindex="0" aria-label="查看 ${esc(g.title || g.work_key || '作品')}" ${openTargetAttrs}>
                    <div class="book-cover">
                      ${cover ? `<img src="${esc(cover)}" alt="${esc(g.title)}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.hidden=false;" />` : ''}
                      <div class="book-cover-fallback" aria-hidden="true" ${cover ? 'hidden' : ''}>${iconHtml('book-open','icon-sm')}</div>
                    </div>
                  </div>
                  <div class="update-body" role="button" tabindex="0" ${openTargetAttrs}>
                    <div class="update-title-line">
                      ${unread > 0 ? '<span class="update-status-dot is-unread" aria-hidden="true"></span>' : ''}
                      <span class="update-title">${esc(g.title || g.work_key)}</span>
                    </div>
                    <div class="update-meta">
                      <span class="update-meta-chapter">${direct && g.latest_chapter_key ? '更新至 ' : ''}${esc(latestLabel)}</span>
                      ${subParts.length ? `<span class="update-meta-sub">${esc(subParts.join(' · '))}</span>` : ''}
                    </div>
                    ${(unread > 0 || hasIssue || group) ? `
                      <div class="update-pills">
                        ${group ? `<span class="update-byline">${esc(group.name)}</span>` : ''}
                        ${unread > 0 ? `<span class="update-pill is-unread">${unread} 话未读</span>` : ''}
                        ${hasIssue ? `<span class="update-pill is-warn">${esc(hb.text)}</span>` : ''}
                      </div>
                    ` : ''}
                  </div>
                  <div class="update-actions">
                    ${direct ? `<button type="button" class="update-read" data-read-update="${esc(g.work_key)}"
                      aria-label="接着读 ${esc(g.title)}${group ? ' · '+esc(group.name) : ''}">${iconHtml('book-open','icon-sm')}<span data-read-label>接着读</span></button>` : ''}
                    <button type="button" class="update-open-btn" ${openTargetAttrs}
                            ${missing ? 'data-choose-group' : ''}
                            aria-label="${missing ? '换译组' : remote ? '查看章节' : '查看本地卷'} ${esc(g.title || '')}">${missing ? '换译组' : remote ? '章节' : '本地卷'}</button>
                  </div>
                </div>
                ${direct ? '<p role="status" data-read-notice hidden></p>' : ''}
                ${renderDiagnosisBanner(g)}
              </article>
            `;
          }).join('')}
        </div>
        `).join('')}
      `}
      `}
    </section>
  `;

  const feed = container.querySelector('[data-watch-feed]');
  if (feed) mountWatches(feed, actions, container.querySelector('.updates-empty'), container.querySelector('.updates-check-btn'));

  container.onclick = async (e) => {
    const read = e.target.closest('[data-read-update]');
    const cancelling = read?.getAttribute('aria-busy') === 'true';
    pendingRead?.abort();
    if (read) {
      const card = targets.get(read.dataset.readUpdate);
      if (!cancelling && card && generation === viewGeneration && store.route === 'updates') {
        haptic('selection');
        await readUpdate(card, read, actions, generation);
      }
      return;
    }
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
        actions.openOnlineMangaModal(sourceId, { key: mangaKey, title }, {
          chooseGroup: openRemote.hasAttribute('data-choose-group'),
        });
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
    } else if (act === 'history-resume-online') {
      const workKey = actBtn.getAttribute('data-work-key');
      const work = (store.onlineHistory || []).find((w) => w.work_key === workKey)
        || (store.onlineWorks || []).find((w) => w.work_key === workKey);
      if (work) {
        haptic('light');
        resumeOnlineWork(work, actions);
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
    } else if ((act === 'check-updates' || act === 'retry-update') && !isChecking) {
      const retry = act === 'retry-update';
      const key = retry ? actBtn.getAttribute('data-work') : null;
      if (retry && (!key || !store.updates.some(g => g.work_key === key))) return;
      isChecking = true;
      lastCheck = '';
      healthAuditReport = null;
      renderUpdatesView(container, actions, { skipFetch: true });
      try {
        const opts = { silent: true };
        if (retry) await api.retryUpdate(key, opts);
        else await api.checkUpdates(opts);
        // A preference or progress event can overtake the check response.
        await refreshUpdatesData();
        haptic('light');
        const failed = store.updates.some(g => (!retry || g.work_key === key) &&
          ((g.health && g.health !== 'healthy') || g.last_error));
        if (!failed) lastCheck = retry ? '已重新检查' : '检查完成';
      } catch {
        lastCheck = '检查未完成';
        await refreshUpdatesData().catch(() => { store.updates = []; });
      } finally {
        isChecking = false;
        renderUpdatesView(container, actions, { skipFetch: true });
      }
    }
  };

  container.onkeydown = (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const interactive = e.target.closest('[role="button"][data-open-book], [role="button"][data-open-remote-source]');
    if (!interactive) return;
    e.preventDefault();
    interactive.click();
  };

  // v7.6 · 内层重渲染自愈（幂等）：追更/历史切换等交互整体重建后，
  // 立即为新生的 .segmented 补回液态 pill 与激活项定位（与 #view-root 哨兵双保险）
  try {
    enhanceSegmented(container);
    bindFrogInteractions(container, { onHaptic: (style) => haptic(style) });
  } catch {
    // 增强失败绝不拖垮追更渲染
  }
}
