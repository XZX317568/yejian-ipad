/* ==========================================================================
   页间 v6 · 三大漫画源生态统一中心 + 无损跨源迁移向导
   生态：Aidoku (.aix) / Mihon (Suwayomi) / JS 扩展源 (QuickJS)
   严格遵循：IME compositionend 防护(E18) / generation 守卫 / Cloudflare 友好过盾(E19)
   ========================================================================== */

import { filterRequest, typedFilters } from './source-filter-sheet.js';
import { classicDiscover, mountDiscoverStyle, renderFolioDiscover } from './folio-discover.js';
import { serverPosition, shelfSourceReady } from './server-shelf.js';
import { linkedReaderOptions, rememberEditions } from './folio-links.js';
import { bindCatalog, editionPicker, mountDetailStyle, workHtml } from './folio-discover-detail.js';
import { createCatalog, createChapterQueue, taskIndex } from './folio-chapter-catalog.js';
import { catalogTasks, watchCatalog } from './folio-downloaded.js';
import { getVaultBookIds } from './library-vault.js';
import { api } from '../api.js';
import { buildDedupGroups, canTransfer, mergeRetry } from './discover-aggregation.js';
import { bridge } from '../bridge.js';
import { groupChoice, groupRows, groupWork } from './reading-group.js';
import { iconHtml } from '../icons.js';
import { haptic, burstParticles, prefersReducedMotion } from '../motion.js';
import { milkFrogMark, frogInteractiveArt, bindFrogInteractions } from '../mugi.js';
import {
  store,
  openModal,
  showToast,
  esc,
  ecosystemLabel,
  healthBadge,
  formatRelativeTime,
} from '../state.js';
import {
  openNetworkCenterModal,
  quickPinSourcePriority,
} from './discover-network.js';
import {
  makeOnlineWorkKey,
  latestChapter,
  normalizeChaptersForReading,
  resolveOnlineResumeTarget,
  syncOnlineWorkInStore,
  removeOnlineWorkFromStore,
} from './online-shelf.js';
import { installPublicComic } from './source-directory.js';
import {
  openManageSourcesDrawer,
  ecosystemToManagerTab,
} from './source-manager.js';

export { openManageSourcesDrawer };

const viewState = {
  ecosystem: 'all', // all | aidoku_wasm | suwayomi_mihon | js_extension
  query: '',
  generation: 0,
  searching: false,
  searchReport: null,
  searchViewMode: 'dedup', // dedup | by_source
  expandedDedupKeys: new Set(),
  activeSourceId: null,
  browseListingId: '',
  browseQuery: '',
  browseFilters: {},
  browsePage: 1,
  browseData: null,
  browseLoading: false,
  browseError: null,
  listings: [],
  filterSpecs: [],
  filterSheet: null,
};

let currentDedupGroups = [];

let isComposing = false;
let searchTimer = null;

const SAVED_SEARCHES_KEY = 'yejian_saved_searches_v1';

function loadSavedSearches() {
  try {
    const raw = JSON.parse(localStorage.getItem(SAVED_SEARCHES_KEY) || '[]');
    return Array.isArray(raw) ? raw.filter((s) => typeof s === 'string' && s.trim()).slice(0, 12) : [];
  } catch {
    return [];
  }
}

function saveSavedSearches(list) {
  const clean = [...new Set(list.map((s) => String(s || '').trim()).filter(Boolean))].slice(0, 12);
  try { localStorage.setItem(SAVED_SEARCHES_KEY, JSON.stringify(clean)); } catch { /* ignore */ }
  return clean;
}

export async function refreshSourcesData() {
  const [res, opdsRes] = await Promise.all([
    api.getSources({ silent: true }),
    api.getOpdsServers({ silent: true }).catch(() => null),
  ]);
  store.sources = Array.isArray(res?.sources) ? res.sources : [];
  store.suwayomiServers = Array.isArray(res?.suwayomi_servers) ? res.suwayomi_servers : [];
  store.aidokuRepos = Array.isArray(res?.aidoku_repos) ? res.aidoku_repos : [];
  store.jsRepos = Array.isArray(res?.js_repos) ? res.js_repos : [];
  store.opdsServers = Array.isArray(opdsRes?.servers) ? opdsRes.servers : [];
  return res;
}

/**
 * 统一的 Cloudflare / 登录验证引导对话框（根治 E19：绝不连环自动弹窗，仅用户点击触发）
 */
export async function openWebVerifyDialog(diag = {}, sourceId = '', onDone = null) {
  const url = diag.action_url || '';
  if (bridge.isIosNative?.() || bridge.isAndroidNative?.()) {
    const res = await bridge.openWebVerify(url, navigator.userAgent, sourceId);
    if (!res?.cancelled) {
      showToast('已完成网页验证并同步 Cookie', 'success');
      if (onDone) onDone();
    }
    return;
  }

  openModal({
    title: '站点网页验证 / Cookie 同步',
    bodyHtml: `
      <div class="diag-card discover-modal-diag">
        <div class="diag-copy">
          <div class="diag-title">${esc(diag.kind === 'auth' ? '该站点需要登录凭据' : '触发 Cloudflare / 人机验证')}</div>
          <p class="diag-msg">${esc(diag.message || '请先在浏览器新标签页打开目标站点完成验证，再将浏览器的 Cookie 字符串粘贴回传至页间。')}</p>
        </div>
        ${url ? `<button type="button" class="btn btn-primary btn-sm" id="verify-open-tab">打开验证页</button>` : ''}
      </div>
      <div class="field-group">
        <label class="field-label" for="verify-url-input">站点 URL</label>
        <input id="verify-url-input" class="input" type="url" value="${esc(url)}" placeholder="https://example.com" />
      </div>
      <div class="field-group">
        <label class="field-label" for="verify-cookie-input">Cookie 字符串（如 cf_clearance=...; session=...）</label>
        <textarea id="verify-cookie-input" class="textarea" placeholder="从浏览器开发者工具复制 document.cookie 或 Request Header Cookie"></textarea>
      </div>
      <div class="field-group discover-field-last">
        <label class="field-label" for="verify-ua-input">User-Agent（可选，留空沿用当前浏览器）</label>
        <input id="verify-ua-input" class="input" type="text" value="${esc(navigator.userAgent)}" />
      </div>
    `,
    footerHtml: `
      <button type="button" class="btn btn-secondary" data-modal-close>取消</button>
      <button type="button" class="btn btn-primary" id="verify-submit-cookie">写入 Cookie 并重试</button>
    `,
    onMount: (panel, close) => {
      panel.querySelector('#verify-open-tab')?.addEventListener('click', () => {
        bridge.openWebVerify(panel.querySelector('#verify-url-input').value.trim() || url, '', sourceId);
      });
      panel.querySelector('#verify-submit-cookie')?.addEventListener('click', async () => {
        const targetUrl = panel.querySelector('#verify-url-input').value.trim();
        const raw = panel.querySelector('#verify-cookie-input').value.trim();
        const ua = panel.querySelector('#verify-ua-input').value.trim();
        if (!targetUrl || !raw) {
          showToast('请填写站点 URL 与 Cookie 内容', 'error');
          return;
        }
        const cookies = raw.split(/;\s*/).map((s) => s.trim()).filter(Boolean);
        await api.submitSourceCookies({ url: targetUrl, cookies, user_agent: ua });
        close();
        showToast('Cookie 已同步到源引擎', 'success');
        if (onDone) onDone();
      });
    },
  });
}

/**
 * 在线作品详情 Modal（支持直接在线阅读、离线下载、同作品多源切换与首选源故障自动转移）
 */
export function openOnlineMangaModal(
  sourceId,
  mangaSummary,
  actions,
  { backupCandidates = [], primaryMeta = null, autoFailover = true, serverEntry = null, chooseGroup = false } = {},
) {
  const folio = !classicDiscover();
  let stopCatalog;
  if (folio) {
    mountDiscoverStyle();
    mountDetailStyle();
  }
  let closed = false;
  const candidates = [
    {
      ...primaryMeta,
      source_id: sourceId,
      source_name: primaryMeta?.source_name || mangaSummary.source_name || sourceId,
      score: Number(primaryMeta?.score) || 0,
      manga: mangaSummary,
    },
    ...(Array.isArray(backupCandidates) ? backupCandidates : []).filter(
      (c) => c && c.source_id && c.manga && (c.source_id !== sourceId || c.manga.key !== mangaSummary.key),
    ),
  ];

  openModal({
    title: folio ? '作品详情' : mangaSummary.title || '在线漫画详情',
    onClose: () => { closed = true; stopCatalog?.(); },
    wide: true,
    bodyHtml: `<div id="online-manga-body"><div class="empty-state online-modal-loading"><div class="spinner"></div><p class="empty-desc online-modal-loading-desc">正在拉取作品详情与章节…</p></div></div>`,
    onMount: async (panel, close) => {
      const body = panel.querySelector('#online-manga-body');
      if (folio) body.classList.add('fd', 'fd-detail');
      let saving = false;
      if (folio && !store.networkConfig) {
        api.getNetworkConfig().then(res => {
          if (!res?.config || store.networkConfig) return;
          store.networkConfig = res.config;
          const pin = body.querySelector('#fd-pin');
          if (!closed && pin && !pin.disabled && res.config.source_priorities?.[candidates[activeIdx].source_id] > 0) {
            pin.setAttribute('aria-pressed', 'true');
            pin.textContent = '取消首选';
          }
        }).catch(() => {});
      }
      let activeIdx = 0;
      let loadGeneration = 0;
      let primary = candidates[0];
      const attempted = new Set();
      const chapterCounts = new Map();

      const renderCandidateSwitcher = () => {
        if (folio) return editionPicker(candidates, activeIdx, chapterCounts);
        if (candidates.length <= 1) return '';
        return `
          <div class="online-backup-bar" aria-label="手动切换适配器">
            <span class="online-backup-label">同名结果 · 手动选择适配器</span>
            <div class="online-backup-chips">
              ${candidates.map((c, idx) => `
                <button type="button"
                        class="chip ${idx === activeIdx ? 'active' : ''}"
                        data-switch-candidate="${idx}">
                  <span>${esc([c.source_name || c.source_id, c.eco_short, c.lang, c.manga.title !== mangaSummary.title ? c.manga.title : ''].filter(Boolean).join(' · '))}${chapterCounts.has(idx) ? ` · ${chapterCounts.get(idx)} 章` : ''}</span>
                </button>
              `).join('')}
            </div>
          </div>
        `;
      };

      const load = async (allowAutoFailover = false) => {
        stopCatalog?.();
        const generation = ++loadGeneration;
        const current = () => !closed && generation === loadGeneration && body.isConnected;
        const cur = candidates[activeIdx];
        const curSourceId = cur.source_id;
        const curSummary = cur.manga;
        attempted.add(curSourceId);
        const nextBackup = () => {
          if (!allowAutoFailover || store.networkConfig?.cf_solver?.auto_failover_on_cf === false) return -1;
          return candidates.findIndex((c) => !attempted.has(c.source_id) && canTransfer(primary, c));
        };
        body.onclick = null;
        body.innerHTML = `${renderCandidateSwitcher()}
          <div class="empty-state online-modal-loading"><div class="spinner"></div>
            <p class="empty-desc online-modal-loading-desc">${allowAutoFailover && activeIdx ? '正在尝试备选' : '正在加载'} ${esc(cur.source_name || curSourceId)}…</p>
          </div>`;
        try {
          const [detail, chapterResult, stateResult] = await Promise.allSettled([
            api.getSourceManga(curSourceId, curSummary.key, { silent: true }),
            api.getSourceChapters(curSourceId, curSummary.key, { silent: true }),
            typeof api.getOnlineWorkState === 'function'
              ? api.getOnlineWorkState(curSourceId, curSummary.key, { silent: true })
              : Promise.resolve(null),
          ]);
          if (!current()) return;
          // Expand saved editions even when the current source cannot load chapters.
          const workState = stateResult.status === 'fulfilled' ? stateResult.value : null;
          const linked = folio ? linkedReaderOptions({
            source_id: curSourceId, source_name: cur.source_name, manga_key: curSummary.key,
            title: curSummary.title, viewer: curSummary.viewer,
          }, workState?.links) : null;
          if (linked) {
            for (const item of workState?.links?.editions || []) {
              if (!item.source_id || !item.manga_key) continue;
              const existing = candidates.find(c => c.source_id === item.source_id && c.manga.key === item.manga_key);
              if (existing) {
                if (existing.source_name === existing.source_id && item.source_name) existing.source_name = item.source_name;
              } else {
                candidates.push({
                  source_id: item.source_id, source_name: item.source_name || item.source_id,
                  manga: { key: item.manga_key, title: item.title || curSummary.title },
                });
              }
            }
          }
          const info = detail.value?.manga || detail.value;
          // Chapters and progress were already requested for curSummary. Never
          // adopt a different work from a stale or inconsistent detail response.
          if (detail.reason?.code === 'manga_identity_mismatch'
              || (info?.key && info.key !== curSummary.key)
              || (info?.source_id && info.source_id !== curSourceId)) {
            throw Object.assign(new Error('来源返回的作品与所选作品不符。请重试或返回目录重新选择。'),
              { code: 'manga_identity_mismatch' });
          }
          const detailError = !info?.title && (detail.reason || new Error('未获取到作品详情'));
          const manga = detailError ? curSummary : info;
          const automaticBackup = allowAutoFailover && activeIdx > 0;
          if (automaticBackup && (detailError || !canTransfer(primary, cur, manga))) {
            throw detailError || new Error('备选作品信息不符，请手动核对');
          }
          if (!activeIdx && !detailError) {
            primary = { ...cur, manga: { ...curSummary, authors: manga.authors?.length ? manga.authors : curSummary.authors } };
          }
          if (detailError && nextBackup() >= 0) throw detailError;
          if (chapterResult.status === 'rejected') throw chapterResult.reason;
          const chaptersRes = chapterResult.value;
          const rows = chaptersRes?.chapters ?? chaptersRes;
          const chapters = Array.isArray(rows) ? rows.filter((ch) => String(ch?.key ?? '').trim()) : [];
          chapterCounts.set(activeIdx, chapters.length);
          if (!chapters.length && (automaticBackup || nextBackup() >= 0)) {
            throw new Error('未返回可打开的章节');
          }
          if (automaticBackup) showToast(`已切换至「${cur.source_name || curSourceId}」，获取到 ${chapters.length} 章`, 'info', 2400);
          const cover = manga.cover_url ? api.proxyImageUrl(curSourceId, manga.cover_url) : '';
          const authors = Array.isArray(manga.authors) ? manga.authors.join(' / ') : (manga.author || '');
          const tags = Array.isArray(manga.tags) ? manga.tags : [];
          const mangaKey = curSummary.key;
          let inLibrary = Boolean(workState?.in_library);
          let savedWork = workState?.work || null;
          let chapterStates = { ...(workState?.chapters || {}) };
          let reverseList = false;

          async function rememberCurrent() {
            await rememberEditions({ active: cur, candidates });
          }

          const fromServer = folio && activeIdx === 0 && serverEntry;
          if (fromServer && (mangaKey !== serverEntry.manga.key || curSourceId !== serverEntry.manga.source_id))
            throw Error('作品身份已变化，请刷新服务器书架');
          const serverTarget = fromServer && serverPosition(serverEntry,curSourceId,mangaKey,chapters);
          const verifyServer = fromServer ? async signal => {
            if (!await shelfSourceReady(serverEntry, signal)) {
              throw Error('来源已停用或移除，请返回发现。');
            }
          } : null;
          if (verifyServer) {
            await verifyServer();
            if (!current()) return;
          }
          const startRead = async (idx, explicitPage = null, remote = null) => {
            const ch = chapters[idx];
            if (!ch || saving || !current()) return;
            if (folio) {
              saving = true;
              try {
                if (verifyServer) await verifyServer();
                if (!current()) return;
                if (!remote) await rememberCurrent();
              } catch (err) {
                if (current()) showToast(verifyServer ? err.message : '未能保存版本关联，请重试', 'error');
                return;
              } finally {
                saving = false;
              }
              if (!current()) return;
            }
            const st = chapterStates[ch.key];
            const autoPage = (st && !st.completed && !st.explicitly_unread)
              ? Math.max(0, Number(st.current_page) || 0)
              : 0;
            const startPage = explicitPage !== null ? explicitPage : autoPage;
            const pageFraction = savedWork?.last_chapter_key === ch.key && startPage === (savedWork?.last_page ?? -1)
              ? (Number(savedWork?.last_page_fraction) || 0)
              : 0;
            const route = groupRows(chapters, catalog?.group);
            const routeIdx = route.indexOf(ch);
            if (routeIdx < 0 && !remote) return;
            const ordered = routeIdx < 0 ? {chapters:[ch],chapterIndex:0}
              : normalizeChaptersForReading(route, routeIdx);
            close();
            actions.openReader({
              online: true,
              sourceId: curSourceId,
              mangaKey,
              chapterKey: ch.key,
              title: manga.title,
              author: authors,
              coverUrl: manga.cover_url || '',
              chapterTitle: ch.title || (ch.chapter_number != null ? `第 ${ch.chapter_number} 话` : ''),
              chapterNumber: ch.chapter_number ?? null,
              chapterVolume: ch.volume_number ?? null,
              workId: makeOnlineWorkKey(curSourceId, mangaKey),
              chapters: ordered.chapters,
              chapterIndex: ordered.chapterIndex,
              startPage,
              expectedPageCount: remote ? remote.count :
                st?.page_count || (savedWork?.last_chapter_key === ch.key ? savedWork.last_page_count : 0),
              pageFraction: remote ? 0 : pageFraction,
              serverResume: Boolean(remote),
              verifyServer,
              visualAnchor: remote ? 'server' : stateResult.status === 'rejected' ? 'unverified' :
                (st?.completed || st?.explicitly_unread ? null :
                  st?.visual_anchor || (savedWork?.last_chapter_key === ch.key ? savedWork.visual_anchor : null)),
              viewerHint: manga.viewer || '',
              knownChapterKeys: chapters.map((c) => c.key),
              ...(folio ? {
                stableSourceId: linked.stableSourceId,
                stableMangaKey: linked.stableMangaKey,
                sourceName: cur.source_name,
                sourceManga: { ...curSummary, ...manga, key: mangaKey },
              } : {}),
              backupCandidates: candidates.filter((candidate) => folio
                ? candidate !== cur : canTransfer(cur, candidate, manga)),
            });
          };

          const enqueue = async (ch, priority = false, batch = false) => {
            if (verifyServer) await verifyServer();
            if (!current()) throw Error('已离开作品详情');
            const result = await api.enqueueDownload({
              source_id: curSourceId,
              manga_key: mangaKey,
              manga_title: manga.title,
              chapter_key: ch.key,
              chapter_title: ch.title || (ch.chapter_number != null ? `第 ${ch.chapter_number} 话` : ch.key),
              chapter_number: ch.chapter_number ?? null,
              volume_number: ch.volume_number ?? null,
              priority_read: priority,
            }, { silent: batch });
            if (batch) {
              const task = result?.task;
              if (task?.source_id !== curSourceId || task.manga_key !== mangaKey || task.chapter_key !== ch.key
                || !['queued','downloading','completed'].includes(task.status)) throw Error('下载未确认');
              return task;
            }
            haptic('light');
            showToast(`已加入下载队列：${ch.title || ch.key}`, 'success');
          };

          const catalog = folio ? createCatalog(taskIndex((store.downloads || [])
            .filter(t => !['completed','done'].includes(t.status)), curSourceId, mangaKey)) : null;
          if (catalog) catalog.group = workState?.reading_group || null;
          let paintCatalog;
          const queue = folio && chapters.length ? createChapterQueue({
            catalog, source: curSourceId, manga: mangaKey, current,
            requireInventory: true,
            fetchTasks: () => catalogTasks(api, getVaultBookIds, curSourceId, mangaKey),
            enqueue: ch => enqueue(ch, false, true),
            paint: () => paintCatalog?.(), notify: showToast,
          }) : null;

          const renderLoadedDetail = () => {
            if (!current()) return;
            const reading = groupRows(chapters, catalog?.group);
            const activeWork = catalog?.group ? groupWork(reading, savedWork, chapterStates) : savedWork;
            const target = resolveOnlineResumeTarget(reading, activeWork, chapterStates);
            const resumeTarget = target && { ...target, index: chapters.indexOf(target.chapter) };
            const primaryLabel = resumeTarget?.mode === 'resume'
              ? `继续阅读 · ${resumeTarget.chapter.title || (resumeTarget.chapter.chapter_number != null ? `第 ${resumeTarget.chapter.chapter_number} 话` : `第 ${resumeTarget.index + 1} 章`)}${resumeTarget.startPage > 0 ? ` P.${resumeTarget.startPage + 1}` : ''}`
              : (resumeTarget?.mode === 'next'
                ? `续看下一话 · ${resumeTarget.chapter.title || (resumeTarget.chapter.chapter_number != null ? `第 ${resumeTarget.chapter.chapter_number} 话` : '')}`
                : '在线阅读');
            const allowed = new Set(reading);
            const orderedChapters = chapters.map((ch, idx) => ({ ch, idx })).filter(row => allowed.has(row.ch));
            if (reverseList) orderedChapters.reverse();

            const pinned = store.networkConfig?.source_priorities?.[curSourceId] > 0;
            body.innerHTML = folio ? workHtml({
              cur, manga, authors, tags, picker: renderCandidateSwitcher(), inLibrary,
              orderedChapters, reverseList, resumeTarget, savedWork, chapterStates, catalog, chapters,
              reading, groupLast: activeWork?.last_chapter_key,
              detailError, stateError: stateResult.status === 'rejected', pinned, serverTarget,
              serverUnavailable: fromServer && !serverTarget && (serverEntry.resume || serverEntry.position_unavailable),
            }) : `
              ${renderCandidateSwitcher()}
              ${detailError ? '<p class="field-hint online-detail-fallback-hint">详情获取失败，当前显示搜索摘要。</p>' : ''}
              <div class="detail-layout online-detail-layout">
                <div class="online-detail-cover-col">
                  <div class="book-cover online-detail-cover">
                    ${cover ? `<img src="${esc(cover)}" alt="${esc(manga.title)}" onerror="this.style.display='none';this.nextElementSibling.hidden=false;" />` : ''}
                    <div class="book-cover-fallback" ${cover ? 'hidden' : ''}>${esc(manga.title)}</div>
                  </div>
                </div>
                <div class="online-detail-meta">
                  <h3 class="online-detail-title">${esc(manga.title)}</h3>
                  <div class="detail-author online-detail-author">${esc(authors || '未知作者')} · ${esc(cur.source_name || curSourceId)}</div>
                  <div class="detail-tags online-detail-tags">
                    ${manga.status ? `<span class="badge badge-neutral">${esc(manga.status)}</span>` : ''}
                    ${manga.viewer && manga.viewer !== 'unknown' ? `<span class="badge badge-accent">${esc(manga.viewer.toUpperCase())}</span>` : ''}
                    ${tags.slice(0, 8).map((t) => `<span class="badge badge-neutral">${esc(t)}</span>`).join('')}
                  </div>
                  ${manga.description ? `<p class="detail-desc online-detail-desc">${esc(manga.description)}</p>` : ''}
                  <div class="page-actions online-detail-actions">
                    ${chapters.length ? `
                      <button type="button" class="btn btn-primary btn-sm online-read-cta" id="online-read-first">
                        ${iconHtml('book-open', 'icon-sm')}<span>${esc(primaryLabel)}</span>
                      </button>
                    ` : ''}
                    <button type="button"
                            class="btn ${inLibrary ? 'btn-secondary is-in-shelf' : 'btn-secondary'} btn-sm"
                            id="online-toggle-shelf"
                            aria-pressed="${inLibrary ? 'true' : 'false'}">
                      ${iconHtml(inLibrary ? 'heart-fill' : 'heart', 'icon-sm')}
                      <span>${inLibrary ? '已在书架' : '加入书架'}</span>
                    </button>
                    ${chapters.length ? `
                      <button type="button" class="btn btn-secondary btn-sm" id="online-dl-all">
                        ${iconHtml('download', 'icon-sm')}<span>下载前 5 话</span>
                      </button>
                    ` : ''}
                  </div>
                </div>
              </div>

              <div class="detail-section-title online-chapter-head">
                <span class="online-chapter-head-label">章节列表 <span class="online-chapter-count">${chapters.length}</span></span>
                ${chapters.length > 1 ? `
                  <button type="button" class="btn btn-ghost btn-sm online-sort-btn" id="online-sort-chapters">
                    ${iconHtml('swap', 'icon-sm')}<span>${reverseList ? '已切换顺序' : '倒序 / 正序'}</span>
                  </button>
                ` : ''}
              </div>
              ${chapters.length === 0 ? `<p class="field-hint online-chapter-empty">该源暂未返回章节列表。</p>` : `
                <div class="chapter-list online-chapter-list" role="list">
                  ${orderedChapters.map(({ ch, idx: i }) => {
                    const label = ch.title || (ch.chapter_number != null ? `第 ${ch.chapter_number} 话` : `第 ${i + 1} 章`);
                    const st = chapterStates[ch.key];
                    const isRead = Boolean(st?.completed && !st?.explicitly_unread);
                    const inProg = Boolean(st && !isRead && !st.explicitly_unread && (st.current_page > 0 || st.updated_at > 0));
                    const isLast = savedWork?.last_chapter_key === ch.key;
                    const progLabel = isRead
                      ? '已读'
                      : (inProg
                        ? (st.page_count > 0 ? `读至 ${st.current_page + 1}/${st.page_count} 页` : `读至第 ${st.current_page + 1} 页`)
                        : '');
                    return `
                      <div class="chapter-row online-chapter-row ${isRead ? 'is-chapter-read' : 'is-chapter-unread'} ${isLast ? 'is-chapter-current' : ''}" role="listitem">
                        <button type="button"
                                class="chapter-main online-chapter-main"
                                data-online-read-idx="${i}"
                                aria-label="${inProg ? '续读' : '直读'} ${esc(label)}">
                          <span class="chapter-title online-chapter-title" title="${esc(label)}">
                            ${isRead
                              ? '<span class="chapter-read-mark" aria-hidden="true">✓</span>'
                              : '<span class="online-unread-dot" aria-hidden="true"></span>'}
                            <span class="online-chapter-title-text">${esc(label)}</span>
                          </span>
                          <span class="chapter-sub online-chapter-sub">
                            ${progLabel ? `<span class="chapter-state-tag ${isRead ? 'is-done' : 'is-reading'}">${esc(progLabel)}</span>` : ''}
                            ${ch.chapter_number != null ? `<span>#${ch.chapter_number}</span>` : ''}
                            ${ch.scanlator ? `<span>${esc(ch.scanlator)}</span>` : ''}
                            ${ch.date_uploaded ? `<span>${esc(formatRelativeTime(ch.date_uploaded))}</span>` : ''}
                          </span>
                        </button>
                        <div class="chapter-btns online-chapter-actions">
                          <button type="button"
                                  class="online-ch-icon-btn ${isRead ? 'is-read' : ''}"
                                  data-online-toggle-read="${esc(ch.key)}"
                                  data-is-read="${isRead ? '1' : '0'}"
                                  aria-pressed="${isRead ? 'true' : 'false'}"
                                  aria-label="${isRead ? '标为未读' : '标为已读'}"
                                  title="${isRead ? '标为未读' : '标为已读'}">
                            ${iconHtml(isRead ? 'check-circle' : 'check', 'icon-sm')}
                          </button>
                          <button type="button"
                                  class="online-ch-icon-btn"
                                  data-online-dl-idx="${i}"
                                  aria-label="下载 ${esc(label)}"
                                  title="加入离线下载">
                            ${iconHtml('download', 'icon-sm')}
                          </button>
                        </div>
                      </div>
                    `;
                  }).join('')}
                </div>
              `}
            `;

            body.querySelector('#fd-state-retry')?.addEventListener('click', () => load(false));
            body.querySelector('[data-fd-voice]')?.addEventListener('change', async ({currentTarget:select}) => {
              if (!current() || catalog.busy || saving) {
                select.value = catalog.group?.name || '';
                return;
              }
              saving = catalog.changing = select.disabled = true;
              const host = body.querySelector('.fd-catalog');
              if (host) host.inert = true;
              try {
                const choice = groupChoice(chapters,select.value);
                const result = store.incognito ? {persisted:false}
                  : await api.setReadingGroup(curSourceId, mangaKey, choice);
                if (!current()) return;
                if (!result.persisted) showToast('无痕阅读，仅本次使用', 'info');
                catalog.group = choice;
                catalog.selected.clear();
                catalog.selecting = false;
                catalog.limit = createCatalog().limit;
              } catch {
                if (current()) showToast('未能切换译组，请重试', 'error');
              } finally {
                saving = catalog.changing = false;
                if (current()) renderLoadedDetail();
              }
            });
            body.querySelector('#fd-pin')?.addEventListener('click', async ({ currentTarget: btn }) => {
              const wasPinned = btn.getAttribute('aria-pressed') === 'true';
              btn.disabled = true;
              try {
                await quickPinSourcePriority(curSourceId, wasPinned ? 0 : 30);
                showToast(wasPinned ? '已取消首选' : '下次搜索将优先推荐这个来源', 'success');
                renderLoadedDetail();
              } catch {
                btn.disabled = false;
                showToast('未能更新首选来源', 'error');
              }
            });

            body.querySelector('[data-server-read]')?.addEventListener('click', () => {
              if (serverTarget) startRead(serverTarget.index, serverTarget.page, serverTarget);
            });

            body.querySelector('#online-read-first')?.addEventListener('click', () => {
              if (resumeTarget) startRead(resumeTarget.index, resumeTarget.startPage);
              else startRead(chapters.length - 1);
            });

            body.querySelector('#online-toggle-shelf')?.addEventListener('click', async (ev) => {
              const btn = ev.currentTarget;
              if (saving || !current()) return;
              saving = true;
              btn.disabled = true;
              try {
                if (!inLibrary) {
                  if (verifyServer) await verifyServer();
                  if (!current()) return;
                  if (folio) await rememberCurrent();
                  const latest = latestChapter(chapters);
                  const res = await api.upsertOnlineWork({
                    source_id: curSourceId,
                    manga_key: mangaKey,
                    title: manga.title,
                    author: authors,
                    cover_url: manga.cover_url || '',
                    description: manga.description || '',
                    tags: tags.slice(0, 16),
                    viewer: manga.viewer || '',
                    in_library: true,
                    total_chapters: chapters.length,
                    latest_chapter: latest ? (latest.title || (latest.chapter_number != null ? `第 ${latest.chapter_number} 话` : latest.key)) : null,
                    latest_chapter_key: latest?.key || null,
                    known_chapter_keys: chapters.map((c) => c.key),
                  });
                  inLibrary = true;
                  savedWork = res?.work || savedWork;
                  if (res?.work) {
                    syncOnlineWorkInStore({ ...res.work, source_name: cur.source_name || curSourceId });
                  }
                  if (!prefersReducedMotion()) {
                    burstParticles(btn, { count: 10, shape: 'dot', spread: 34, duration: 540 });
                  }
                  haptic('medium');
                  showToast(`已将「${manga.title}」加入书架并开启追更`, 'success');
                } else {
                  await api.removeOnlineWork(curSourceId, mangaKey, { keepHistory: true });
                  inLibrary = false;
                  if (savedWork) savedWork = { ...savedWork, in_library: false };
                  removeOnlineWorkFromStore(makeOnlineWorkKey(curSourceId, mangaKey), { keepHistory: true });
                  haptic('light');
                  showToast(`已将「${manga.title}」移出书架（已保留阅读记录）`, 'info');
                }
                renderLoadedDetail();
                if (['home', 'library', 'updates'].includes(store.route)) {
                  actions.refreshCurrentView?.();
                }
              } catch {
                showToast('操作失败，请稍后重试', 'error');
                btn.disabled = false;
              } finally {
                saving = false;
              }
            });

            body.querySelector('#online-sort-chapters')?.addEventListener('click', () => {
              if (catalog?.changing) return;
              reverseList = !reverseList;
              haptic('light');
              renderLoadedDetail();
            });

            if (queue) {
              paintCatalog = bindCatalog({
                body, chapters, orderedChapters, catalog, queue, current,
                states: chapterStates, reading, last: activeWork?.last_chapter_key,
                stateError: stateResult.status === 'rejected',
              });
            } else if (!folio) body.querySelector('#online-dl-all')?.addEventListener('click', async (ev) => {
              const button = ev.currentTarget;
              button.disabled = true;
              const subset = chapters.slice(0, 5);
              let queued = 0;
              try {
                for (const ch of subset) {
                  await enqueue(ch, false, true);
                  queued++;
                }
                showToast(`已将 ${queued} 话加入下载队列`, 'success');
              } catch {
                button.disabled = false;
                showToast(`已加入 ${queued} 话，余下章节下载失败`, 'error');
              }
            });

            body.onclick = async (ev) => {
              if (catalog?.changing || !current()) return;
              const toggleReadBtn = ev.target.closest('[data-online-toggle-read]');
              if (toggleReadBtn) {
                ev.stopPropagation();
                const chKey = toggleReadBtn.getAttribute('data-online-toggle-read');
                const currentlyRead = toggleReadBtn.getAttribute('data-is-read') === '1';
                toggleReadBtn.disabled = true;
                try {
                  const res = await api.markOnlineChapters({
                    source_id: curSourceId,
                    manga_key: mangaKey,
                    chapters: [{ chapter_key: chKey }],
                    completed: !currentlyRead,
                    explicitly_unread: currentlyRead,
                    known_chapter_keys: chapters.map((c) => c.key),
                  });
                  if (res?.chapters) chapterStates = res.chapters;
                  if (savedWork && typeof res?.unread_count === 'number') {
                    savedWork = { ...savedWork, unread_count: res.unread_count };
                    syncOnlineWorkInStore(savedWork);
                  }
                  haptic('light');
                  renderLoadedDetail();
                } catch {
                  toggleReadBtn.disabled = false;
                }
                return;
              }
              const dBtn = ev.target.closest('[data-online-dl-idx]');
              if (dBtn) {
                ev.stopPropagation();
                dBtn.disabled = true;
                const idx = Number(dBtn.getAttribute('data-online-dl-idx'));
                if (queue) return queue.submit(() => [chapters[idx]]);
                try {
                  await enqueue(chapters[idx], false);
                } catch {
                  showToast('未能加入下载队列', 'error');
                } finally {
                  dBtn.disabled = false;
                }
                return;
              }
              const rBtn = ev.target.closest('[data-online-read-idx]');
              if (rBtn) {
                startRead(Number(rBtn.getAttribute('data-online-read-idx')));
              }
            };
          };

          renderLoadedDetail();
          if (chooseGroup && activeIdx === 0) {
            const picker = body.querySelector('[data-fd-voice]');
            picker?.focus({preventScroll:true});
            picker?.scrollIntoView({block:'center'});
          }
          if (queue) {
            stopCatalog = watchCatalog({queue, current, catalog, source:curSourceId, manga:mangaKey, paint:()=>paintCatalog?.()});
            queue.refresh().then(() => paintCatalog?.());
          }
        } catch (err) {
          if (!current()) return;
          const mismatch = err.code === 'manga_identity_mismatch';
          const nextIdx = mismatch ? -1 : nextBackup();
          if (nextIdx >= 0) {
            activeIdx = nextIdx;
            return load(true);
          }

          const isCf = err.code === 'cloudflare' || /cloudflare|verify|挑战/i.test(err.message);
          body.innerHTML = `
            ${renderCandidateSwitcher()}
            <div class="diag-card is-error">
              <div class="diag-copy">
                <div class="diag-title">获取作品详情或章节失败</div>
                <p class="diag-msg">${esc(err.message)}</p>
              </div>
              <div class="page-actions">
                ${isCf ? `<button type="button" class="btn btn-primary btn-sm" id="online-cf-verify">网页验证</button>` : ''}
                ${mismatch ? '' : '<button type="button" class="btn btn-secondary btn-sm" id="online-open-net-center">检查网络与验证设置</button>'}
                <button type="button" class="btn btn-secondary btn-sm" id="online-retry">重试</button>
              </div>
            </div>
          `;
          body.querySelector('#online-open-net-center')?.addEventListener('click', () => {
            openNetworkCenterModal({ initialTab: isCf ? 'cf' : 'routing' });
          });
          body.querySelector('#online-retry')?.addEventListener('click', () => load(false));
          body.querySelector('#online-cf-verify')?.addEventListener('click', () => {
            openWebVerifyDialog({ kind: 'cloudflare', message: err.message, action_url: curSummary.url || '' }, curSourceId, () => load(false));
          });
        }
      };
      // Keep this listener mounted during loading, errors and successful renders.
      body.addEventListener('click', (event) => {
        const button = event.target.closest('[data-switch-candidate]');
        if (!button) return;
        const index = Number(button.getAttribute('data-switch-candidate'));
        if (!candidates[index] || saving) return;
        activeIdx = index;
        load(false);
      });
      await load(autoFailover);
    },
  });
}

/**
 * 无损跨源迁移向导 Modal（先预览匹配/未匹配与保留策略，用户确认再应用，根治 E04）
 */
export async function openMigrationModal({
  fromSourceId = 'local',
  fromMangaKey = '',
  mangaTitle = '',
  bookId = '',
  chapters = [],
} = {}) {
  try {
    if (!store.sources.length) await refreshSourcesData();
  } catch { /* ignore */ }

  const enabledSources = store.sources.filter((s) => s.enabled !== false && s.id !== fromSourceId);
  let selectedTargetSource = enabledSources[0]?.id || '';
  let searchEntries = [];
  let requestId = 0;
  let confirmedRequest = null;
  let applying = false;
  let closed = false;

  openModal({
    title: `换源迁移 · ${mangaTitle || '选择目标'}`,
    wide: true,
    bodyHtml: `
      <div id="migrate-wizard">
        <div class="field-group">
          <label class="field-label" for="mig-target-src">1. 选择目标漫画源（支持 Aidoku / Mihon / JS 任意跨生态迁移）</label>
          <select id="mig-target-src" class="select">
            ${enabledSources.length
              ? enabledSources.map((s) => `<option value="${esc(s.id)}">${esc(s.name)} (${esc(ecosystemLabel(s.ecosystem))})</option>`).join('')
              : '<option value="">请先在探索中心添加至少一个可用漫画源</option>'}
          </select>
        </div>
        <div class="discover-search-bar">
          <label class="search-field" style="flex:1;">
            ${iconHtml('search', 'icon-sm')}
            <input id="mig-query" type="search" value="${esc(mangaTitle)}" placeholder="在目标源中搜索同名作品…" />
          </label>
          <button type="button" class="btn btn-primary" id="mig-search-btn" ${enabledSources.length ? '' : 'disabled'}>搜索目标</button>
        </div>
        <div id="mig-candidates"></div>
        <div id="mig-preview-box" style="margin-top:16px;"></div>
      </div>
    `,
    footerHtml: `
      <button type="button" class="btn btn-secondary" id="mig-cancel" data-modal-close>取消</button>
      <button type="button" class="btn btn-primary" id="mig-apply-btn" disabled>追更并迁移</button>
    `,
    onClose: () => { closed = true; ++requestId; },
    onMount: (panel, close) => {
      const srcSelect = panel.querySelector('#mig-target-src');
      const queryInput = panel.querySelector('#mig-query');
      const candBox = panel.querySelector('#mig-candidates');
      const previewBox = panel.querySelector('#mig-preview-box');
      const applyBtn = panel.querySelector('#mig-apply-btn');

      const searchBtn = panel.querySelector('#mig-search-btn');
      srcSelect?.addEventListener('change', () => {
        ++requestId;
        selectedTargetSource = srcSelect.value;
        confirmedRequest = null;
        searchEntries = [];
        candBox.innerHTML = previewBox.innerHTML = '';
        applyBtn.disabled = true;
      });

      const runTargetSearch = async () => {
        const q = queryInput.value.trim();
        if (applying || !selectedTargetSource || !q) return;
        const generation = ++requestId;
        confirmedRequest = null;
        candBox.innerHTML = `<div style="display:flex;align-items:center;gap:8px;padding:10px 0;"><span class="spinner"></span><span>正在目标源搜索…</span></div>`;
        previewBox.innerHTML = '';
        applyBtn.disabled = true;
        try {
          const res = await api.browseSource(selectedTargetSource, { query: q, page: 1 });
          if (generation !== requestId) return;
          searchEntries = Array.isArray(res?.entries) ? res.entries : [];
          if (!searchEntries.length) {
            candBox.innerHTML = `<p class="field-hint">目标源未找到匹配结果，请尝试缩短关键词。</p>`;
            return;
          }
          candBox.innerHTML = `
            <div class="field-label" style="margin-bottom:8px;">2. 选择目标作品以生成章节差异预览</div>
            <div class="chip-row" style="flex-wrap:wrap;">
              ${searchEntries.slice(0, 12).map((m, idx) => `
                <button type="button" class="chip" data-mig-pick="${idx}">${esc(m.title)}</button>
              `).join('')}
            </div>
          `;
        } catch (err) {
          if (generation !== requestId) return;
          candBox.innerHTML = `<div class="diag-card is-error"><div class="diag-copy"><p class="diag-msg">${esc(err.message)}</p></div></div>`;
        }
      };

      const renderPreview = (pv) => {
        const items = Array.isArray(pv?.items) ? pv.items : [];
        const exactCount = items.filter((x) => x.match_kind === 'exact_number' || x.match_kind === 'volume_chapter').length;
        const fuzzyCount = items.filter((x) => x.match_kind === 'title_fuzzy').length;
        const unmatched = pv?.unmatched_count ?? items.filter((x) => x.match_kind === 'unmatched').length;

        const matchLabel = (k) => ({
          exact_number: ['精确匹配', 'badge-green'],
          volume_chapter: ['卷+章匹配', 'badge-green'],
          title_fuzzy: ['待核对', 'badge-amber'],
          unmatched: ['未匹配(保留原记录)', 'badge-neutral'],
        }[k] || [k, 'badge-neutral']);

        const stateLabel = (s) => ({
          completed: '已读',
          in_progress: '读到一半，位置保留在原作',
          explicitly_unread: '手动未读',
          untouched: '未读',
        }[s] || s);

        previewBox.innerHTML = `
          <div class="field-label" style="margin-bottom:8px;">3. 核对章节</div>
          <p class="field-hint">原作和原追更都会保留。只补上目标缺少的已读和手动未读标记，有歧义的章节和半读位置需重新确认。</p>
          <div class="migrate-summary">
            <div class="migrate-stat"><div class="migrate-stat-val">${exactCount}</div><div class="migrate-stat-label">精确匹配</div></div>
            <div class="migrate-stat"><div class="migrate-stat-val">${fuzzyCount}</div><div class="migrate-stat-label">待核对</div></div>
            <div class="migrate-stat"><div class="migrate-stat-val">${unmatched}</div><div class="migrate-stat-label">未匹配保留</div></div>
          </div>
          <div class="migrate-list">
            ${items.map((it) => {
              const [ml, mc] = matchLabel(it.match_kind);
              return `
                <div class="migrate-row">
                  <div class="migrate-row-copy">
                    <div><strong>${esc(it.old_chapter_id)}</strong> → ${esc(it.new_chapter_key || '保留在原源历史')}</div>
                    <div class="field-hint">原作状态：${esc(stateLabel(it.preserve_read_state))}</div>
                    ${it.warning ? `<div class="migrate-row-warn">${esc(it.warning)}</div>` : ''}
                  </div>
                  <span class="badge ${mc}">${esc(ml)}</span>
                </div>
              `;
            }).join('')}
          </div>
        `;
      };

      searchBtn?.addEventListener('click', runTargetSearch);
      candBox.addEventListener('click', async (e) => {
        const pick = e.target.closest('[data-mig-pick]');
        if (!pick || applying) return;
        const selectedManga = searchEntries[Number(pick.getAttribute('data-mig-pick'))];
        if (!selectedManga) return;
        const generation = ++requestId;
        confirmedRequest = null;
        candBox.querySelectorAll('[data-mig-pick]').forEach((el) => el.classList.remove('active'));
        pick.classList.add('active');
        previewBox.innerHTML = `<div role="status"><span class="spinner"></span> 正在核对章节…</div>`;
        applyBtn.disabled = true;
        try {
          const chRes = await api.getSourceChapters(selectedTargetSource, selectedManga.key);
          if (generation !== requestId) return;
          const targetChapters = Array.isArray(chRes?.chapters) ? chRes.chapters : chRes;
          if (!Array.isArray(targetChapters) || !targetChapters.length) {
            throw new Error('目标作品没有可用章节，请选择其他版本。');
          }
          const request = {
            from_source_id: fromSourceId,
            from_manga_key: fromMangaKey || bookId || '',
            to_source_id: selectedTargetSource,
            to_manga_key: selectedManga.key,
            to_title: selectedManga.title,
            to_cover_url: selectedManga.cover_url || null,
            old_chapters: chapters.map((ch) => ({ ...ch })),
            new_chapters: targetChapters,
            remove_old_follow: false,
          };
          const preview = await api.previewMigration(request);
          if (generation !== requestId) return;
          if (preview?.from_source_id !== request.from_source_id || preview.to_source_id !== request.to_source_id
              || !Array.isArray(preview.items) || preview.items.length !== request.old_chapters.length) {
            throw new Error('预览与当前作品不一致，请重新选择目标。');
          }
          renderPreview(preview);
          confirmedRequest = request;
          applyBtn.disabled = false;
        } catch (err) {
          if (generation !== requestId) return;
          previewBox.innerHTML = `<div role="alert" class="diag-card is-error"><p class="diag-msg">${esc(err.message)}</p></div>`;
        }
      });

      applyBtn?.addEventListener('click', async () => {
        if (!confirmedRequest || applying) return;
        const request = confirmedRequest;
        applying = true;
        applyBtn.disabled = srcSelect.disabled = searchBtn.disabled = true;
        try {
          const result = await api.applyMigration(request);
          if (!result?.ok || typeof result.complete !== 'boolean') {
            throw new Error('未收到完整的换源结果，请检查追更和阅读记录。');
          }
          const summary = [`已追更「${request.to_title}」，写入 ${result.migrated_chapters} 章`];
          if (result.already_present) summary.push(`已有相同记录 ${result.already_present} 章`);
          if (result.conflicts) summary.push(`冲突 ${result.conflicts} 章，保留现有记录`);
          if (result.needs_confirmation) summary.push(`待核对章节或画面 ${result.needs_confirmation} 章`);
          if (result.preserved_unmatched) summary.push(`未匹配 ${result.preserved_unmatched} 章`);
          if (result.omitted_source_chapters) summary.push(`本次未包含 ${result.omitted_source_chapters} 章`);
          confirmedRequest = null;
          haptic('medium');
          if (result.complete || closed) {
            if (!closed) close();
            showToast(summary.join('；'), result.complete ? 'success' : 'info');
          } else {
            previewBox.innerHTML = `
              <div role="status">
                <strong>${esc(summary[0])}</strong>
                ${summary.slice(1).map((line) => `<p>${esc(line)}</p>`).join('')}
                <p class="field-hint">原记录和追更已保留。请在目标版本中核对章节和阅读位置。</p>
              </div>`;
            candBox.querySelectorAll('[data-mig-pick]').forEach((el) => { el.disabled = true; });
            queryInput.disabled = true;
            applyBtn.hidden = true;
            panel.querySelector('#mig-cancel').textContent = '完成';
          }
        } catch (err) {
          applying = false;
          applyBtn.disabled = srcSelect.disabled = searchBtn.disabled = false;
          showToast(err.message || '换源未完成，请重新预览后重试。', 'error');
        }
      });
    },
  });
}

const MINIMAL_JS_SOURCE_TEMPLATE = `// Sumi / Venera 最小标准 JS 扩展源模板（QuickJS 沙盒可直接导入测试）
const source = {
  id: 'demo.minimal.js',
  name: '示例 JS 漫画源',
  version: '1.0.0',
  lang: 'zh-Hans',
  baseUrl: 'https://example.com',

  async getPopular(page = 1) {
    return {
      entries: [
        {
          key: 'demo-manga-1',
          title: '示例作品 · 第一卷',
          cover_url: '',
          url: this.baseUrl + '/manga/demo-manga-1',
        },
      ],
      has_next_page: false,
    };
  },

  async search(query, page = 1) {
    const q = String(query || '').trim();
    if (!q) return this.getPopular(page);
    return {
      entries: [
        {
          key: 'demo-search-1',
          title: '搜索命中：' + q,
          cover_url: '',
          url: this.baseUrl + '/search?q=' + encodeURIComponent(q),
        },
      ],
      has_next_page: false,
    };
  },

  async getMangaDetails(key) {
    return {
      key,
      title: '示例作品',
      authors: ['示例作者'],
      description: '这是一个可直接导入页间 QuickJS 沙盒测试的最小标准 JS 源骨架。',
      status: 'ongoing',
      tags: ['示例'],
    };
  },

  async getChapterList(mangaKey) {
    return [
      {
        key: mangaKey + '/ch-1',
        title: '第 1 话 · 序章',
        chapter_number: 1,
      },
    ];
  },

  async getPageList(mangaKey, chapterKey) {
    return [
      {
        index: 0,
        url: this.baseUrl + '/pages/' + encodeURIComponent(chapterKey) + '/1.jpg',
      },
    ];
  },
};

export default source;
`;

async function copyTextToClipboard(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 降级到 textarea 方案
    }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-9999px';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

/**
 * 三大漫画源生态快速上手与模板中心弹窗
 */
function openOnboardingGuideModal(onUpdated) {
  openModal({
    title: '三大生态接入指南',
    wide: true,
    bodyHtml: `
      <div class="onboarding-guide">
        <p class="onboarding-lead">页间支持多种漫画源，按需选择以下任意方式即可快速接入，之后搜一次就能找遍所有地方。</p>

        <article class="onboarding-card">
          <div class="onboarding-card-head">
            <div class="onboarding-card-title-row">
              <span class="onboarding-icon">${iconHtml('globe', 'icon-sm')}</span>
              <h3 class="onboarding-card-title">1. Aidoku (.aix) 生态</h3>
            </div>
            <span class="badge badge-neutral">WASM / .aix</span>
          </div>
          <p class="onboarding-card-desc">
            复制社区仓库的 <code class="onboarding-inline-code">index.min.json</code> 订阅地址（如
            <code class="onboarding-inline-code">https://example.com/index.min.json</code>），在源管理中粘贴并点击「添加」，即可拉取仓库清单并一键安装所需 <code class="onboarding-inline-code">.aix</code> 扩展；也支持直接导入本地 <code class="onboarding-inline-code">.aix</code> 包。
          </p>
          <div class="onboarding-card-actions">
            <button type="button" class="btn btn-secondary onboarding-action-btn" id="guide-jump-aidoku">
              ${iconHtml('plus', 'icon-sm')}<span>去订阅 Aidoku 仓库</span>
            </button>
          </div>
        </article>

        <article class="onboarding-card">
          <div class="onboarding-card-head">
            <div class="onboarding-card-title-row">
              <span class="onboarding-icon">${iconHtml('server', 'icon-sm')}</span>
              <h3 class="onboarding-card-title">2. Mihon / Tachiyomi (Suwayomi) 生态</h3>
            </div>
            <span class="badge badge-neutral">局域网同步</span>
          </div>
          <p class="onboarding-card-desc">
            在同一局域网内的电脑或 NAS 启动 Suwayomi 服务后，填入局域网地址（格式如
            <code class="onboarding-inline-code">http://192.168.1.x:4567</code>），按需选择无认证 / Basic Auth / Bearer Token，即可自动同步全部 Mihon 扩展源。
          </p>
          <div class="onboarding-card-actions">
            <button type="button" class="btn btn-primary onboarding-action-btn" id="guide-jump-suwayomi">
              ${iconHtml('server', 'icon-sm')}<span>添加 Suwayomi 服务器</span>
            </button>
          </div>
        </article>

        <article class="onboarding-card">
          <div class="onboarding-card-head">
            <div class="onboarding-card-title-row">
              <span class="onboarding-icon">${iconHtml('code', 'icon-sm')}</span>
              <h3 class="onboarding-card-title">3. JS 扩展源生态（Venera / Mangayomi / Paperback）</h3>
            </div>
            <span class="badge badge-neutral">QuickJS 沙盒</span>
          </div>
          <p class="onboarding-card-desc">
            内置安全 QuickJS 沙盒，支持订阅 JS 仓库或直接粘贴 <code class="onboarding-inline-code">.js</code> 源码导入。你可以先复制下方最小标准模板快速验证导入与搜索流程：
          </p>
          <pre class="onboarding-pre"><code>${esc(MINIMAL_JS_SOURCE_TEMPLATE.trim())}</code></pre>
          <div class="onboarding-card-actions">
            <button type="button" class="btn btn-primary onboarding-action-btn" id="guide-copy-js-tpl">
              ${iconHtml('code', 'icon-sm')}<span>复制最小标准 JS 源模板</span>
            </button>
            <button type="button" class="btn btn-secondary onboarding-action-btn" id="guide-jump-js">
              <span>去粘贴导入 JS 源</span>
            </button>
          </div>
        </article>
      </div>
    `,
    footerHtml: `
      <button type="button" class="btn btn-secondary" data-modal-close>关闭</button>
    `,
    onMount: (panel, close) => {
      panel.querySelector('#guide-jump-aidoku')?.addEventListener('click', () => {
        close();
        openManageSourcesDrawer(onUpdated, { focusId: 'aidoku-repo-url' });
      });
      panel.querySelector('#guide-jump-suwayomi')?.addEventListener('click', () => {
        close();
        openManageSourcesDrawer(onUpdated, { focusId: 'suw-url' });
      });
      panel.querySelector('#guide-jump-js')?.addEventListener('click', () => {
        close();
        openManageSourcesDrawer(onUpdated, { focusId: 'js-script-body' });
      });
      panel.querySelector('#guide-copy-js-tpl')?.addEventListener('click', async (ev) => {
        const btn = ev.currentTarget;
        const ok = await copyTextToClipboard(MINIMAL_JS_SOURCE_TEMPLATE);
        if (ok) {
          haptic('light');
          showToast('已复制最小标准 JS 源模板，可前往源管理粘贴导入', 'success');
          const span = btn.querySelector('span:last-child');
          if (span) {
            const orig = span.textContent;
            span.textContent = '已复制到剪贴板';
            setTimeout(() => {
              span.textContent = orig;
            }, 1800);
          }
        } else {
          showToast('复制失败，请手动选中上方模板代码复制', 'error');
        }
      });
    },
  });
}

/**
 * 动态筛选抽屉（支持 text / select / multi_select / sort / toggle）
 */
function openFiltersDrawer(specs, currentValues, onApply) {
  const draft = JSON.parse(JSON.stringify(currentValues || {}));
  openModal({
    title: '源动态筛选',
    sheet: true,
    bodyHtml: specs.length ? specs.map((f) => {
      const val = draft[f.id] ?? f.default_value;
      if (f.kind === 'toggle') {
        return `
          <div class="settings-row">
            <div class="settings-row-copy"><div class="settings-row-title">${esc(f.name)}</div></div>
            <label class="switch">
              <input type="checkbox" data-filter-id="${esc(f.id)}" data-filter-kind="toggle" ${val ? 'checked' : ''} />
              <span class="switch-track"></span>
            </label>
          </div>
        `;
      }
      if (f.kind === 'select' || f.kind === 'sort') {
        return `
          <div class="field-group">
            <label class="field-label">${esc(f.name)}</label>
            <select class="select" data-filter-id="${esc(f.id)}" data-filter-kind="${esc(f.kind)}">
              ${(f.options || []).map((opt, idx) => `<option value="${esc(opt)}" ${val === opt || val === idx ? 'selected' : ''}>${esc(opt)}</option>`).join('')}
            </select>
          </div>
        `;
      }
      if (f.kind === 'multi_select') {
        const chosen = new Set(Array.isArray(val) ? val : []);
        return `
          <div class="field-group">
            <label class="field-label">${esc(f.name)}</label>
            <div class="chip-row" style="flex-wrap:wrap;">
              ${(f.options || []).map((opt) => `
                <button type="button" class="chip ${chosen.has(opt) ? 'active' : ''}"
                        data-filter-id="${esc(f.id)}" data-filter-multi="${esc(opt)}">${esc(opt)}</button>
              `).join('')}
            </div>
          </div>
        `;
      }
      return `
        <div class="field-group">
          <label class="field-label">${esc(f.name)}</label>
          <input class="input" data-filter-id="${esc(f.id)}" data-filter-kind="text" value="${esc(val || '')}" />
        </div>
      `;
    }).join('') : '<p class="field-hint">该漫画源未声明动态筛选条件。</p>',
    footerHtml: `
      <button type="button" class="btn btn-secondary" id="filters-reset">重置</button>
      <button type="button" class="btn btn-primary" id="filters-apply">应用筛选</button>
    `,
    onMount: (panel, close) => {
      panel.addEventListener('click', (e) => {
        const chip = e.target.closest('[data-filter-multi]');
        if (chip) {
          const fid = chip.getAttribute('data-filter-id');
          const opt = chip.getAttribute('data-filter-multi');
          const set = new Set(Array.isArray(draft[fid]) ? draft[fid] : []);
          if (set.has(opt)) set.delete(opt);
          else set.add(opt);
          draft[fid] = Array.from(set);
          chip.classList.toggle('active', set.has(opt));
        }
      });
      panel.querySelector('#filters-reset')?.addEventListener('click', () => {
        close();
        onApply({});
      });
      panel.querySelector('#filters-apply')?.addEventListener('click', () => {
        panel.querySelectorAll('[data-filter-kind]').forEach((el) => {
          const fid = el.getAttribute('data-filter-id');
          const kind = el.getAttribute('data-filter-kind');
          draft[fid] = kind === 'toggle' ? el.checked : el.value;
        });
        close();
        onApply(draft);
      });
    },
  });
}

function renderGlobalSearchResults() {
  const report = viewState.searchReport;
  if (viewState.searching) {
    return `<div class="empty-state discover-empty"><div class="sumi-frog-loader">${milkFrogMark('searching')}</div><p class="empty-desc discover-loading-desc">正在各处搜索「${esc(viewState.query)}」…</p></div>`;
  }
  if (!report) return '';
  const groups = Array.isArray(report.results) ? report.results : [];
  const dedupGroups = buildDedupGroups(report, store.sources);
  currentDedupGroups = dedupGroups;

  if (!groups.length && !dedupGroups.length) {
    return `<div class="empty-state"><div class="sumi-empty-art">${frogInteractiveArt('searching', { size: 'quiet' })}</div><h2 class="empty-title">暂无搜索结果</h2><p class="empty-desc">请确认已启用至少一个漫画源，或更换搜索关键词。</p></div>`;
  }

  const dupGroupCount = dedupGroups.filter((g) => g.isDuplicate).length;
  const totalEntryCount = dedupGroups.reduce((acc, g) => acc + g.items.length, 0);
  const mode = viewState.searchViewMode === 'by_source' ? 'by_source' : 'dedup';
  const errorSources = groups.filter((g) => Boolean(g.error));

  const toolbarHtml = `
    <div class="global-search-toolbar">
      <div class="global-search-summary">
        ${dupGroupCount > 0 ? `
          <span class="dedup-summary-badge" role="status">
            ${iconHtml('sparkles', 'icon-sm')}
            <span>发现 ${dupGroupCount} 组多适配器结果</span>
          </span>
        ` : ''}
        <span class="badge badge-neutral">共 ${dedupGroups.length} 组 · ${totalEntryCount} 条结果</span>
      </div>
      <div class="dedup-mode-switch" role="group" aria-label="搜索结果视图切换">
        <button type="button"
                class="dedup-mode-btn ${mode === 'dedup' ? 'is-active' : ''}"
                data-search-view-mode="dedup"
                aria-pressed="${mode === 'dedup'}">
          <span>跨源聚合</span>
        </button>
        <button type="button"
                class="dedup-mode-btn ${mode === 'by_source' ? 'is-active' : ''}"
                data-search-view-mode="by_source"
                aria-pressed="${mode === 'by_source'}">
          <span>按源平铺</span>
        </button>
      </div>
    </div>
  `;

  if (mode === 'dedup') {
    const cardsHtml = dedupGroups.length ? `
      <div class="dedup-grid" role="list">
        ${dedupGroups.map((g, gIdx) => {
          const expanded = viewState.expandedDedupKeys.has(g.key);
          const cover = g.cover_url && g.cover_source_id
            ? api.proxyImageUrl(g.cover_source_id, g.cover_url)
            : '';
          const bestItem = g.items[0];
          const bestScore = bestItem.score;
          const bestReasons = bestItem.reasons;
          const readable = bestItem.probe_status === 'readable';
          const label = readable ? '抽检可读' : bestItem.probe_status === 'failed' ? '抽检失败' : '阅读未验证';
          const authors = g.items.find((i) => i.manga.authors?.length)?.manga.authors;
          return `
            <article class="dedup-card ${g.isDuplicate ? 'is-duplicate' : ''}" role="listitem">
              <div class="dedup-card-main" data-dedup-toggle="${gIdx}" role="button" tabindex="0" aria-expanded="${expanded}">
                <div class="dedup-card-cover">
                  <div class="book-cover">
                    ${cover ? `<img src="${esc(cover)}" alt="${esc(g.title)}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.hidden=false;" />` : ''}
                    <div class="book-cover-fallback" ${cover ? 'hidden' : ''}>${esc(g.title)}</div>
                  </div>
                </div>
                <div class="dedup-card-body">
                  <h3 class="dedup-card-title" title="${esc(g.title)}">${esc(g.title)}</h3>
                  <div class="dedup-eco-badges">
                    <span class="badge ${readable ? 'badge-green' : 'badge-neutral'} dedup-badge-wrap">${label} · ${esc(bestItem.source_name)}</span>
                    ${g.ecosystems.map((eco) => `<span class="badge badge-neutral">${esc(eco)}</span>`).join('')}
                    <span class="badge ${g.isDuplicate ? 'badge-accent' : 'badge-neutral'}">${g.siteCount == null ? '站点待确认' : `${g.siteCount} 个站点`} · ${g.sourceCount} 个适配器</span>
                  </div>
                  ${Array.isArray(authors) ? `<div class="dedup-source-row-title">${esc(authors.join(' / '))}</div>` : ''}
                  ${bestScore != null ? `
                    <details class="dedup-why-details">
                      <summary>${readable ? '推荐依据' : '排序依据'} · ${bestScore} 分</summary>
                      <div class="dedup-why-body">
                        <div class="dedup-why-row">${bestReasons.map((r) => esc(r)).join(' · ')}</div>
                        <div class="dedup-why-row text-muted">抽检反映适配器表现，本书章节以详情为准。</div>
                      </div>
                    </details>
                  ` : ''}
                  <div class="dedup-card-foot">
                    <button type="button"
                            class="btn btn-primary btn-sm dedup-best-btn"
                            data-dedup-open-best="${gIdx}"
                            title="优先打开排名第一的适配器">
                      <span>打开</span>
                    </button>
                    <span class="dedup-expand-hint">
                      <span>${g.items.length > 1 ? (expanded ? '收起来源' : `展开 ${g.items.length} 条`) : '查看详情'}</span>
                      ${iconHtml(g.items.length > 1 ? 'chevron-down' : 'chevron-right', 'icon-sm')}
                    </span>
                  </div>
                </div>
              </div>
              ${expanded ? `
                <div class="dedup-source-list">
                  ${g.items.map((item, iIdx) => `
                    <div class="dedup-source-row is-stacked">
                      <div class="dedup-source-row-info is-full">
                        <div class="dedup-source-row-name">
                          ${item.is_recommended && readable ? '<span class="badge badge-green">推荐</span>' : ''}
                          <span class="text-ellipsis">${esc(item.source_name)}</span>
                          <span class="badge badge-neutral">${esc(item.eco_short)}</span>
                          ${item.score != null ? `<span class="badge badge-accent">${item.score}分</span>` : ''}
                        </div>
                        <div class="dedup-source-row-title">${esc([item.manga.title, item.lang, item.source_id].filter(Boolean).join(' · '))}</div>
                        <div class="dedup-source-row-title is-wrapped">${esc(item.reasons.join(' · '))}</div>
                      </div>
                      <div class="dedup-source-row-actions">
                        <button type="button"
                                class="btn btn-ghost btn-sm"
                                data-dedup-pin-source="${esc(item.source_id)}"
                                title="相同抽检状态下优先使用此适配器">
                          优先用它
                        </button>
                        <button type="button"
                                class="btn btn-ghost btn-sm"
                                data-dedup-pin-source="${esc(item.source_id)}"
                                data-pin-val="-25"
                                title="降低该源在聚合搜索中的推荐权重">
                          少用
                        </button>
                        <button type="button"
                                class="btn btn-primary btn-sm"
                                data-dedup-open-group="${gIdx}"
                                data-dedup-open-item="${iIdx}">
                          打开
                        </button>
                      </div>
                    </div>
                  `).join('')}
                </div>
              ` : ''}
            </article>
          `;
        }).join('')}
      </div>
    ` : `<div class="empty-state"><p class="empty-desc" style="margin:0;">未找到匹配的漫画作品。</p></div>`;

    const errHtml = errorSources.length ? `
      <div class="dedup-error-section">
        ${errorSources.map((g) => `
          <div class="diag-card ${g.error.kind === 'broken' || g.error.kind === 'network' ? 'is-error' : ''}">
            <div class="diag-copy">
              <div class="diag-title">${esc(g.source_name || g.source_id)} · 源返回异常（${esc(g.error.kind)}）</div>
              <p class="diag-msg">${esc(g.error.message)}</p>
            </div>
            <div class="page-actions">
              ${g.error.kind === 'cloudflare' || g.error.kind === 'auth' ? `
                <button type="button" class="btn btn-primary btn-sm"
                        data-verify-diag="${esc(g.source_id)}"
                        data-verify-url="${esc(g.error.action_url || '')}"
                        data-verify-kind="${esc(g.error.kind)}"
                        data-verify-msg="${esc(g.error.message)}">
                  ${iconHtml('shield-alert', 'icon-sm')}<span>网页验证</span>
                </button>
              ` : ''}
              <button type="button" class="btn btn-secondary btn-sm" data-retry-source-search="${esc(g.source_id)}">单独重试</button>
            </div>
          </div>
        `).join('')}
      </div>
    ` : '';

    return `
      <div class="global-results">
        ${toolbarHtml}
        ${cardsHtml}
        ${errHtml}
      </div>
    `;
  }

  return `
    <div class="global-results">
      ${toolbarHtml}
      ${groups.map((g) => `
        <section class="search-source-group">
          <div class="search-source-head">
            <div class="search-source-title">
              <span class="text-ellipsis">${esc(g.source_name || g.source_id)}</span>
              <span class="badge badge-neutral">${esc(ecosystemLabel(g.ecosystem))}</span>
              <span class="badge badge-neutral">${g.entries?.length || 0} 条 · ${g.elapsed_ms || 0}ms</span>
            </div>
            <div class="page-actions">
              <button type="button" class="btn btn-ghost btn-sm" data-enter-source="${esc(g.source_id)}">进入源</button>
              <button type="button" class="btn btn-secondary btn-sm" data-retry-source-search="${esc(g.source_id)}">重试</button>
            </div>
          </div>

          ${g.error ? `
            <div class="diag-card ${g.error.kind === 'broken' || g.error.kind === 'network' ? 'is-error' : ''}">
              <div class="diag-copy">
                <div class="diag-title">源返回异常（${esc(g.error.kind)}）</div>
                <p class="diag-msg">${esc(g.error.message)}</p>
              </div>
              <div class="page-actions">
                ${g.error.kind === 'cloudflare' || g.error.kind === 'auth' ? `
                  <button type="button" class="btn btn-primary btn-sm"
                          data-verify-diag="${esc(g.source_id)}"
                          data-verify-url="${esc(g.error.action_url || '')}"
                          data-verify-kind="${esc(g.error.kind)}"
                          data-verify-msg="${esc(g.error.message)}">
                    ${iconHtml('shield-alert', 'icon-sm')}<span>网页验证</span>
                  </button>
                ` : ''}
                <button type="button" class="btn btn-secondary btn-sm" data-retry-source-search="${esc(g.source_id)}">单独重试</button>
              </div>
            </div>
          ` : (g.entries?.length ? `
            <div class="manga-rail">
              ${g.entries.map((m, idx) => {
                const cover = m.cover_url ? api.proxyImageUrl(g.source_id, m.cover_url) : '';
                return `
                  <article class="manga-tile" data-open-manga-source="${esc(g.source_id)}" data-open-manga-idx="${idx}" data-from-global="1">
                    <div class="book-cover">
                      ${cover ? `<img src="${esc(cover)}" alt="${esc(m.title)}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.hidden=false;" />` : ''}
                      <div class="book-cover-fallback" ${cover ? 'hidden' : ''}>${esc(m.title)}</div>
                    </div>
                    <div class="manga-tile-title">${esc(m.title)}</div>
                  </article>
                `;
              }).join('')}
            </div>
          ` : '<p class="field-hint" style="margin:0;">该源未找到匹配结果。</p>')}
        </section>
      `).join('')}
    </div>
  `;
}

function renderSingleSourceBrowse(source) {
  const entries = Array.isArray(viewState.browseData?.entries) ? viewState.browseData.entries : [];
  const hasNext = Boolean(viewState.browseData?.has_next_page);
  const filterCount = Object.values(viewState.browseFilters || {}).filter((v) =>
    v !== '' && v !== false && (!Array.isArray(v) || v.length > 0),
  ).length;

  const renderSourceBrowseHeader = (source, filterCount) => `
    <div class="source-browse-head">
      <div class="source-browse-title-group">
        <button type="button" class="source-back-btn" data-action="leave-source" aria-label="返回全部来源">
          ${iconHtml('chevron-left', 'icon-sm')}
        </button>
        <div class="source-browse-heading">
          <h2 class="source-browse-title text-ellipsis">${esc(source.name)}</h2>
          <span class="source-browse-eco">${esc(ecosystemLabel(source.ecosystem))}</span>
        </div>
      </div>
      <div class="source-browse-actions">
        ${viewState.filterSpecs.length || source.supports_filters ? `
          <button type="button" class="discover-pill-btn ${filterCount ? 'is-active' : ''}" data-action="open-filters">
            ${iconHtml('sliders', 'icon-sm')}<span>筛选${filterCount ? ` (${filterCount})` : ''}</span>
          </button>
        ` : ''}
      </div>
    </div>
  `;

  return `
    ${renderSourceBrowseHeader(source, filterCount)}

    <div class="discover-search-shell is-source-search">
      <label class="discover-search-field" aria-label="在 ${esc(source.name)} 内搜索">
        ${iconHtml('search', 'icon-sm')}
        <input id="single-source-search" type="search" value="${esc(viewState.browseQuery)}" placeholder="在 ${esc(source.name)} 内搜索…" autocomplete="off" />
      </label>
      <button type="button" class="discover-search-submit" data-action="run-single-search">搜索</button>
    </div>

    ${viewState.listings.length ? `
      <div class="discover-listing-bar" role="tablist" aria-label="源榜单">
        ${viewState.listings.map((l) => `
          <button type="button" class="discover-listing-pill ${viewState.browseListingId === l.id ? 'active' : ''}"
                  aria-pressed="${viewState.browseListingId === l.id}" data-listing-id="${esc(l.id)}">
            ${esc(l.name)}
          </button>
        `).join('')}
      </div>
    ` : ''}

    ${viewState.browseLoading ? `<div class="empty-state discover-empty"><div class="sumi-frog-loader">${milkFrogMark('searching')}</div><p class="empty-desc discover-loading-desc">正在加载目录…</p></div>` : ''}

    ${viewState.browseError ? `
      <div class="diag-card is-error discover-browse-diag">
        <div class="diag-copy">
          <div class="diag-title">加载失败</div>
          <p class="diag-msg">${esc(viewState.browseError.message || String(viewState.browseError))}</p>
        </div>
        <div class="page-actions">
          <button type="button" class="btn btn-primary btn-sm" data-action="verify-active-source">网页验证</button>
          <button type="button" class="btn btn-secondary btn-sm" data-action="reload-browse">重试</button>
        </div>
      </div>
    ` : ''}

    ${!viewState.browseLoading && entries.length ? `
      <div class="discover-cover-grid">
        ${entries.map((m, idx) => {
          const cover = m.cover_url ? api.proxyImageUrl(source.id, m.cover_url) : '';
          return `
            <article class="discover-cover-card" data-open-manga-source="${esc(source.id)}" data-open-manga-idx="${idx}">
              <div class="book-cover">
                ${cover ? `<img src="${esc(cover)}" alt="${esc(m.title)}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.hidden=false;" />` : ''}
                <div class="book-cover-fallback" ${cover ? 'hidden' : ''}>${esc(m.title)}</div>
              </div>
              <div class="discover-cover-title">${esc(m.title)}</div>
            </article>
          `;
        }).join('')}
      </div>
      <div class="discover-pager">
        <button type="button" class="discover-pill-btn" data-browse-page="${Math.max(1, viewState.browsePage - 1)}" ${viewState.browsePage <= 1 ? 'disabled' : ''}>上一页</button>
        <span class="discover-pager-indicator">第 ${viewState.browsePage} 页</span>
        <button type="button" class="discover-pill-btn" data-browse-page="${viewState.browsePage + 1}" ${hasNext ? '' : 'disabled'}>下一页</button>
      </div>
    ` : (!viewState.browseLoading && !viewState.browseError ? `<div class="empty-state discover-empty"><div class="sumi-empty-art">${frogInteractiveArt('searching', { size: 'quiet' })}</div><p class="empty-desc discover-empty-note">该榜单或关键词下暂无结果。</p></div>` : '')}
  `;
}

export async function renderDiscoverView(container, actions, { skipFetch = false, openSample } = {}) {
  if (!classicDiscover()) {
    return renderFolioDiscover(container, {
      initialQuery: store.routeParams?.query,
      reconnect: store.routeParams?.reconnect,
      refresh: skipFetch ? null : refreshSourcesData,
      sources: () => store.sources,
      servers: () => store.suwayomiServers,
      openSample,
      reload: key => renderDiscoverView(container, actions, { openSample: key }),
      manage: openManageSourcesDrawer,
      settings: openNetworkCenterModal,
      filters: openFiltersDrawer,
      verify: openWebVerifyDialog,
      detail: (id, manga, options) => openOnlineMangaModal(id, manga, actions, options),
    });
  }
  if (!skipFetch) {
    try {
      await refreshSourcesData();
    } catch { /* ignore */ }
  }

  const activeSource = viewState.activeSourceId
    ? store.sources.find((s) => s.id === viewState.activeSourceId) || null
    : null;

  const filteredSources = store.sources.filter((s) =>
    viewState.ecosystem === 'all' ? true : s.ecosystem === viewState.ecosystem,
  );

  const countOf = (eco) => store.sources.filter((s) => s.ecosystem === eco).length;
  const ecoTabs = [
    ['all', '全部', store.sources.length],
    ['aidoku_wasm', 'Aidoku', countOf('aidoku_wasm')],
    ['suwayomi_mihon', 'Mihon', countOf('suwayomi_mihon')],
    ['js_extension', 'JS 源', countOf('js_extension')],
    ['opds_server', 'OPDS', countOf('opds_server')],
  ];
  const savedSearches = loadSavedSearches();

  const sourceHealthTone = (health) => {
    switch (health) {
      case 'healthy': return 'is-ok';
      case 'challenge_required':
      case 'auth_required':
      case 'degraded': return 'is-warn';
      case 'offline':
      case 'broken': return 'is-err';
      default: return 'is-idle';
    }
  };

  const ecoShortLabel = (eco) => {
    switch (eco) {
      case 'aidoku_wasm': return 'Aidoku';
      case 'suwayomi_mihon': return 'Mihon';
      case 'js_extension': return 'JS';
      case 'opds_server': return 'OPDS';
      default: return eco || '本地';
    }
  };

  container.innerHTML = `
    <section class="discover-view sumi-discover">
      <header class="sumi-heading-row page-header discover-header">
        <div class="page-title-group">
          <h1 class="page-title">探索</h1>
        </div>
        <div class="sumi-actions discover-header-actions">
          <button type="button" class="discover-icon-btn" data-action="open-network-center"
                  title="网络与来源偏好" aria-label="网络与来源偏好">
            ${iconHtml('sliders', 'icon-sm')}
          </button>
          <button type="button" class="discover-icon-btn discover-guide-btn" data-action="open-onboarding-guide"
                  title="生态接入指南" aria-label="生态接入指南">
            ${iconHtml('info', 'icon-sm')}
          </button>
          <button type="button" class="discover-add-btn sumi-done" data-action="manage-sources" title="添加漫画来源">
            ${iconHtml('plus', 'icon-sm')}<span>添加来源</span>
          </button>
        </div>
      </header>

      ${activeSource ? renderSingleSourceBrowse(activeSource) : `
        <div class="discover-search-shell" role="search" aria-label="搜索漫画源">
          <label class="discover-search-field" aria-label="搜索全部来源">
            ${iconHtml('search', 'icon-sm')}
            <input id="global-search-input" type="search" value="${esc(viewState.query)}"
                   placeholder="搜索漫画或作者" autocomplete="off" />
            ${viewState.query ? `<button type="button" class="search-clear" data-action="clear-global-search" aria-label="清空">${iconHtml('close', 'icon-sm')}</button>` : ''}
          </label>
          ${viewState.query ? `<button type="button" class="discover-save-btn" data-action="save-search-query" title="收藏此搜索词以便一键复用" aria-label="收藏搜索">${iconHtml('bookmark', 'icon-sm')}</button>` : ''}
          <button type="button" class="discover-search-submit" data-action="run-global-search">搜索</button>
        </div>
        ${savedSearches.length ? `
          <div class="saved-searches-row" aria-label="收藏搜索">
            <span class="saved-searches-label">常用</span>
            ${savedSearches.map((sq) => `
              <span class="saved-search-chip" data-run-saved-search="${esc(sq)}">
                <span>${esc(sq)}</span>
                <button type="button" class="saved-search-del" data-del-saved-search="${esc(sq)}" aria-label="移除收藏搜索 ${esc(sq)}">×</button>
              </span>
            `).join('')}
          </div>
        ` : ''}

        <div class="eco-tabs-scroll">
          <div class="eco-tabs" role="tablist" aria-label="生态筛选">
            ${ecoTabs.map(([id, label, count]) => `
              <button type="button" class="eco-tab ${viewState.ecosystem === id ? 'active' : ''}"
                      aria-pressed="${viewState.ecosystem === id}" data-eco-tab="${id}">
                <span>${esc(label)}</span>
                ${count > 0 || id === 'all' ? `<span class="eco-tab-count">${count}</span>` : ''}
              </button>
            `).join('')}
          </div>
        </div>

        ${viewState.query && (viewState.searching || viewState.searchReport)
          ? renderGlobalSearchResults()
          : (filteredSources.length === 0 ? (store.sources.length === 0 ? `
            <div class="empty-state discover-empty">
              <div class="sumi-empty-art">${frogInteractiveArt('searching', { size: 'quiet' })}</div>
              <h2 class="empty-title">还没有添加漫画来源</h2>
              <p class="empty-desc">先读试阅漫画，或接入你常用的漫画源。</p>
              <div class="empty-actions">
                <button type="button" class="btn btn-primary" data-action="quick-add-sample">
                  ${iconHtml('sparkles', 'icon-sm')}<span>一键添加试读漫画</span>
                </button>
                <button type="button" class="btn btn-secondary" data-action="manage-sources">
                  ${iconHtml('plus', 'icon-sm')}<span>添加漫画来源</span>
                </button>
              </div>
              <button type="button" class="btn btn-ghost btn-sm discover-empty-guide" data-action="open-onboarding-guide">
                <span>查看接入指南</span>
              </button>
            </div>
          ` : `
            <div class="empty-state discover-empty">
              <div class="sumi-empty-art">${frogInteractiveArt('searching', { size: 'quiet' })}</div>
              <h2 class="empty-title">该分类下还没有来源</h2>
              <p class="empty-desc">点下方即可前往对应分类添加漫画来源，或切回「全部」浏览已有来源。</p>
              <div class="empty-actions">
                <button type="button" class="btn btn-primary" data-action="manage-sources">
                  ${iconHtml('plus', 'icon-sm')}<span>添加漫画来源</span>
                </button>
                <button type="button" class="btn btn-secondary" data-eco-tab="all">
                  <span>查看全部来源</span>
                </button>
              </div>
            </div>
          `) : `
            <div class="discover-section-bar">
              <h2 class="discover-section-title">已接入来源</h2>
              <span class="discover-section-meta">${filteredSources.filter((s) => s.enabled !== false).length} / ${filteredSources.length} 已启用</span>
            </div>
            <div class="source-list" role="list">
              ${filteredSources.map((s) => {
                const hb = healthBadge(s.health);
                const enabled = s.enabled !== false;
                const tone = sourceHealthTone(s.health);
                const metaParts = [ecoShortLabel(s.ecosystem), s.lang || 'multi', `v${s.version || '1.0'}`];
                return `
                  <article class="source-row ${enabled ? '' : 'is-disabled'}" role="listitem">
                    <button type="button" class="source-row-main" data-enter-source="${esc(s.id)}" ${enabled ? '' : 'disabled'}>
                      <div class="source-icon">
                        ${s.icon_url ? `<img src="${esc(api.proxyImageUrl(s.id, s.icon_url))}" alt="" onerror="this.remove();" />` : `<span>${esc((s.name || '?').slice(0, 1))}</span>`}
                        <span class="source-health-dot ${tone}" title="${esc(hb.text)}" aria-label="${esc(hb.text)}"></span>
                      </div>
                      <div class="source-info">
                        <div class="source-name-line">
                          <span class="source-name">${esc(s.name)}</span>
                          ${tone === 'is-warn' || tone === 'is-err' ? `<span class="source-status-pill ${tone}">${esc(hb.text)}</span>` : ''}
                        </div>
                        <div class="source-meta-line">${esc(metaParts.join(' · '))}</div>
                        ${s.last_error ? `<div class="source-error-line">${esc(s.last_error)}</div>` : ''}
                      </div>
                      <span class="source-chevron" aria-hidden="true">${iconHtml('chevron-right', 'icon-sm')}</span>
                    </button>
                    <div class="source-row-controls">
                      <label class="switch source-switch" title="启用/禁用该源">
                        <input type="checkbox" data-toggle-source="${esc(s.id)}" ${enabled ? 'checked' : ''} />
                        <span class="switch-track"></span>
                      </label>
                      <button type="button" class="source-remove-btn" data-remove-source="${esc(s.id)}" title="移除漫画源" aria-label="移除 ${esc(s.name)}">
                        ${iconHtml('trash', 'icon-sm')}
                      </button>
                    </div>
                  </article>
                `;
              }).join('')}
            </div>
          `)}
      `}
    </section>
  `;

  // ── 并发全源搜索（严格 IME compositionstart/end + 防抖 + generation 守卫，根治 E18） ──
  const executeGlobalSearch = async (queryText, onlySourceIds = null) => {
    const q = (queryText || '').trim();
    viewState.query = q;
    if (!q) {
      viewState.searchReport = null;
      viewState.searching = false;
      renderDiscoverView(container, actions, { skipFetch: true });
      return;
    }
    const gen = ++viewState.generation;
    if (!onlySourceIds) {
      viewState.searching = true;
      viewState.expandedDedupKeys.clear();
      renderDiscoverView(container, actions, { skipFetch: true });
    }
    try {
      const targetIds = onlySourceIds || (
        viewState.ecosystem === 'all'
          ? null
          : store.sources.filter((s) => s.ecosystem === viewState.ecosystem && s.enabled !== false).map((s) => s.id)
      );
      const report = await api.globalSearch({ generation: gen, query: q, source_ids: targetIds }, { silent: true });
      if (gen !== viewState.generation) return; // 丢弃过期代际响应
      if (onlySourceIds && viewState.searchReport?.results && report?.results) {
        viewState.expandedDedupKeys.clear();
        viewState.searchReport = mergeRetry(viewState.searchReport, report);
      } else {
        viewState.searchReport = report;
      }
    } catch (err) {
      if (gen !== viewState.generation) return;
      showToast(err.message, 'error');
    } finally {
      if (gen === viewState.generation) {
        viewState.searching = false;
        renderDiscoverView(container, actions, { skipFetch: true });
      }
    }
  };

  const loadSingleBrowse = async (sourceId, page = 1) => {
    viewState.browseLoading = true;
    viewState.browseError = null;
    viewState.browsePage = page;
    renderDiscoverView(container, actions, { skipFetch: true });
    try {
      const res = await api.browseSource(sourceId, {
        ...filterRequest(viewState.filterSheet, viewState.browseFilters,
          viewState.browseQuery, viewState.browseListingId),
        page,
      }, { silent: true });
      viewState.browseData = res;
    } catch (err) {
      viewState.browseError = err;
    } finally {
      viewState.browseLoading = false;
      renderDiscoverView(container, actions, { skipFetch: true });
    }
  };

  const enterSource = async (sourceId) => {
    viewState.activeSourceId = sourceId;
    viewState.browseQuery = '';
    viewState.browseFilters = {};
    viewState.browsePage = 1;
    viewState.browseData = null;
    viewState.listings = [];
    viewState.filterSpecs = [];
    viewState.filterSheet = null;
    renderDiscoverView(container, actions, { skipFetch: true });
    const [lRes, fRes] = await Promise.all([
      api.getSourceListings(sourceId).catch(() => []),
      api.getSourceFilters(sourceId).catch(() => []),
    ]);
    if (viewState.activeSourceId !== sourceId) return;
    viewState.filterSheet = fRes;
    viewState.listings = Array.isArray(lRes?.listings) ? lRes.listings : (Array.isArray(lRes) ? lRes : []);
    viewState.filterSpecs = Array.isArray(fRes?.filters) ? fRes.filters : (Array.isArray(fRes) ? fRes : []);
    viewState.browseListingId = viewState.listings[0]?.id || '';
    await loadSingleBrowse(sourceId, 1);
  };

  const gInput = container.querySelector('#global-search-input');
  if (gInput) {
    gInput.addEventListener('compositionstart', () => { isComposing = true; });
    gInput.addEventListener('compositionend', () => {
      isComposing = false;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => executeGlobalSearch(gInput.value), 360);
    });
    gInput.addEventListener('input', () => {
      if (isComposing) return;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => executeGlobalSearch(gInput.value), 360);
    });
    gInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !isComposing) {
        clearTimeout(searchTimer);
        executeGlobalSearch(gInput.value);
      }
    });
  }

  const sInput = container.querySelector('#single-source-search');
  if (sInput && activeSource) {
    let localComp = false;
    sInput.addEventListener('compositionstart', () => { localComp = true; });
    sInput.addEventListener('compositionend', () => { localComp = false; });
    sInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !localComp) {
        viewState.browseQuery = sInput.value.trim();
        loadSingleBrowse(activeSource.id, 1);
      }
    });
  }

  container.onchange = async (e) => {
    const toggle = e.target.closest('[data-toggle-source]');
    if (toggle) {
      const id = toggle.getAttribute('data-toggle-source');
      await api.toggleSource(id, toggle.checked);
      await refreshSourcesData();
      renderDiscoverView(container, actions, { skipFetch: true });
    }
  };

  container.onclick = async (e) => {
    const modeBtn = e.target.closest('[data-search-view-mode]');
    if (modeBtn) {
      const nextMode = modeBtn.getAttribute('data-search-view-mode');
      if (nextMode === 'dedup' || nextMode === 'by_source') {
        viewState.searchViewMode = nextMode;
        haptic('light');
        renderDiscoverView(container, actions, { skipFetch: true });
      }
      return;
    }

    const dedupBestBtn = e.target.closest('[data-dedup-open-best]');
    if (dedupBestBtn) {
      e.stopPropagation();
      const gIdx = Number(dedupBestBtn.getAttribute('data-dedup-open-best'));
      const group = currentDedupGroups[gIdx];
      const first = group?.items?.[0];
      if (first) {
        openOnlineMangaModal(first.source_id, first.manga, actions, {
          primaryMeta: first,
          backupCandidates: group.items.slice(1),
        });
      }
      return;
    }

    const pinSrcBtn = e.target.closest('[data-dedup-pin-source]');
    if (pinSrcBtn) {
      e.stopPropagation();
      const sid = pinSrcBtn.getAttribute('data-dedup-pin-source');
      const pinVal = Number(pinSrcBtn.getAttribute('data-pin-val') || '30') || 30;
      await quickPinSourcePriority(sid, pinVal);
      showToast(pinVal > 0 ? '已设为首选，下次搜索在相同抽检状态下优先' : '已降低该源的推荐权重', 'success', 1800);
      return;
    }

    const dedupOpenBtn = e.target.closest('[data-dedup-open-group]');
    if (dedupOpenBtn) {
      const gIdx = Number(dedupOpenBtn.getAttribute('data-dedup-open-group'));
      const iIdx = Number(dedupOpenBtn.getAttribute('data-dedup-open-item'));
      const group = currentDedupGroups[gIdx];
      const item = group?.items?.[iIdx];
      if (item) {
        const backups = (group.items || []).filter((_, idx) => idx !== iIdx);
        openOnlineMangaModal(item.source_id, item.manga, actions, {
          primaryMeta: item,
          backupCandidates: backups,
          autoFailover: false,
        });
      }
      return;
    }

    if (e.target.closest('.dedup-why-details')) return;
    const dedupToggle = e.target.closest('[data-dedup-toggle]');
    if (dedupToggle) {
      const gIdx = Number(dedupToggle.getAttribute('data-dedup-toggle'));
      const group = currentDedupGroups[gIdx];
      if (!group) return;
      if (group.items.length === 1) {
        openOnlineMangaModal(group.items[0].source_id, group.items[0].manga, actions);
        return;
      }
      if (viewState.expandedDedupKeys.has(group.key)) {
        viewState.expandedDedupKeys.delete(group.key);
      } else {
        viewState.expandedDedupKeys.add(group.key);
      }
      haptic('light');
      renderDiscoverView(container, actions, { skipFetch: true });
      return;
    }

    const ecoTab = e.target.closest('[data-eco-tab]');
    if (ecoTab) {
      viewState.ecosystem = ecoTab.getAttribute('data-eco-tab');
      renderDiscoverView(container, actions, { skipFetch: true });
      return;
    }

    const enterBtn = e.target.closest('[data-enter-source]');
    if (enterBtn) {
      await enterSource(enterBtn.getAttribute('data-enter-source'));
      return;
    }

    const remBtn = e.target.closest('[data-remove-source]');
    if (remBtn) {
      const id = remBtn.getAttribute('data-remove-source');
      if (!window.confirm(`确认移除漫画源 ${id}？本地已下载漫画不受影响。`)) return;
      await api.removeSource(id);
      await refreshSourcesData();
      showToast('已移除漫画源', 'info');
      renderDiscoverView(container, actions, { skipFetch: true });
      return;
    }

    const retrySrc = e.target.closest('[data-retry-source-search]');
    if (retrySrc) {
      executeGlobalSearch(viewState.query, [retrySrc.getAttribute('data-retry-source-search')]);
      return;
    }

    const verifyDiag = e.target.closest('[data-verify-diag]');
    if (verifyDiag) {
      const sid = verifyDiag.getAttribute('data-verify-diag');
      openWebVerifyDialog(
        {
          kind: verifyDiag.getAttribute('data-verify-kind'),
          message: verifyDiag.getAttribute('data-verify-msg'),
          action_url: verifyDiag.getAttribute('data-verify-url'),
        },
        sid,
        () => executeGlobalSearch(viewState.query, [sid]),
      );
      return;
    }

    const listingBtn = e.target.closest('[data-listing-id]');
    if (listingBtn && activeSource) {
      viewState.browseListingId = listingBtn.getAttribute('data-listing-id');
      if (viewState.filterSheet?.controls) viewState.browseFilters = {};
      viewState.browseQuery = '';
      await loadSingleBrowse(activeSource.id, 1);
      return;
    }

    const pageBtn = e.target.closest('[data-browse-page]');
    if (pageBtn && activeSource) {
      await loadSingleBrowse(activeSource.id, Number(pageBtn.getAttribute('data-browse-page')) || 1);
      return;
    }

    const mangaTile = e.target.closest('[data-open-manga-source]');
    if (mangaTile) {
      const sid = mangaTile.getAttribute('data-open-manga-source');
      const idx = Number(mangaTile.getAttribute('data-open-manga-idx'));
      let manga = null;
      if (mangaTile.getAttribute('data-from-global') === '1') {
        const g = viewState.searchReport?.results?.find((r) => r.source_id === sid);
        manga = g?.entries?.[idx];
      } else {
        manga = viewState.browseData?.entries?.[idx];
      }
      if (manga) openOnlineMangaModal(sid, manga, actions);
      return;
    }

    const delSavedBtn = e.target.closest('[data-del-saved-search]');
    if (delSavedBtn) {
      e.stopPropagation();
      const target = delSavedBtn.getAttribute('data-del-saved-search');
      saveSavedSearches(loadSavedSearches().filter((x) => x !== target));
      renderDiscoverView(container, actions, { skipFetch: true });
      return;
    }
    const runSavedChip = e.target.closest('[data-run-saved-search]');
    if (runSavedChip) {
      const sq = runSavedChip.getAttribute('data-run-saved-search') || '';
      executeGlobalSearch(sq);
      return;
    }

    const actBtn = e.target.closest('[data-action]');
    if (!actBtn) return;
    const act = actBtn.getAttribute('data-action');
    if (act === 'save-search-query') {
      const q = (container.querySelector('#global-search-input')?.value || viewState.query || '').trim();
      if (q) {
        saveSavedSearches([q, ...loadSavedSearches()]);
        haptic('light');
        showToast(`已收藏搜索「${q}」`, 'success', 1500);
        renderDiscoverView(container, actions, { skipFetch: true });
      }
      return;
    }
    if (act === 'open-network-center') {
      openNetworkCenterModal({
        onUpdated: () => {
          if (viewState.query) executeGlobalSearch(viewState.query);
        },
      });
      return;
    }
    if (act === 'open-onboarding-guide') {
      openOnboardingGuideModal(() => renderDiscoverView(container, actions, { skipFetch: true }));
    } else if (act === 'quick-add-sample') {
      actBtn.disabled = true;
      try {
        const name = await installPublicComic('peppercarrot', api);
        await refreshSourcesData();
        viewState.ecosystem = 'all';
        haptic('medium');
        showToast(`已添加试读漫画 ${name}，点进去就能马上看`, 'success');
        renderDiscoverView(container, actions, { skipFetch: true });
      } catch (err) {
        actBtn.disabled = false;
        showToast(err?.message || '添加试读漫画失败，请打开添加来源重试', 'error');
      }
    } else if (act === 'manage-sources') {
      openManageSourcesDrawer(
        () => renderDiscoverView(container, actions, { skipFetch: true }),
        { initialTab: ecosystemToManagerTab(viewState.ecosystem) },
      );
    } else if (act === 'run-global-search') {
      executeGlobalSearch(container.querySelector('#global-search-input')?.value || '');
    } else if (act === 'clear-global-search') {
      viewState.query = '';
      viewState.searchReport = null;
      viewState.searching = false;
      renderDiscoverView(container, actions, { skipFetch: true });
    } else if (act === 'leave-source') {
      viewState.activeSourceId = null;
      renderDiscoverView(container, actions, { skipFetch: true });
    } else if (act === 'run-single-search' && activeSource) {
      viewState.browseQuery = container.querySelector('#single-source-search')?.value.trim() || '';
      loadSingleBrowse(activeSource.id, 1);
    } else if (act === 'open-filters' && activeSource) {
      const apply = (nextFilters, reset = false) => {
        if (viewState.activeSourceId !== activeSource.id) return;
        viewState.browseFilters = nextFilters;
        if (reset || viewState.filterSheet?.hides_while_searching) viewState.browseQuery = '';
        loadSingleBrowse(activeSource.id, 1);
      };
      if (viewState.filterSheet?.controls) typedFilters(viewState.filterSheet, viewState.browseFilters, apply);
      else openFiltersDrawer(viewState.filterSpecs, viewState.browseFilters, apply);
    } else if (act === 'reload-browse' && activeSource) {
      loadSingleBrowse(activeSource.id, viewState.browsePage);
    } else if (act === 'verify-active-source' && activeSource) {
      openWebVerifyDialog(
        { kind: 'cloudflare', message: viewState.browseError?.message || '', action_url: activeSource.base_url || '' },
        activeSource.id,
        () => loadSingleBrowse(activeSource.id, viewState.browsePage),
      );
    }
  };

  try {
    bindFrogInteractions(container, { onHaptic: (style) => haptic(style) });
  } catch { /* ignore */ }
}
