/* ==========================================================================
   页间 v6 · 三大漫画源生态统一中心 + 无损跨源迁移向导
   生态：Aidoku (.aix) / Mihon (Suwayomi) / JS 扩展源 (QuickJS)
   严格遵循：IME compositionend 防护(E18) / generation 守卫 / Cloudflare 友好过盾(E19)
   ========================================================================== */

import { api } from '../api.js';
import { bridge } from '../bridge.js';
import { iconHtml } from '../icons.js';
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
};

let currentDedupGroups = [];

let isComposing = false;
let searchTimer = null;

function basenameFromPath(filePath) {
  const clean = String(filePath || '').trim();
  if (!clean) return '';
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || clean;
}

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
  if (bridge.isIosNative()) {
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
      <div class="diag-card" style="margin-bottom:14px;">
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
      <div class="field-group" style="margin-bottom:0;">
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
  { backupCandidates = [], primaryMeta = null } = {},
) {
  const candidates = [
    {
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
    title: mangaSummary.title || '在线漫画详情',
    wide: true,
    bodyHtml: `<div id="online-manga-body"><div class="empty-state" style="padding:36px 16px;"><div class="spinner"></div><p class="empty-desc" style="margin:12px 0 0;">正在拉取作品详情与章节…</p></div></div>`,
    onMount: async (panel, close) => {
      const body = panel.querySelector('#online-manga-body');
      let activeIdx = 0;

      const renderCandidateSwitcher = () => {
        if (candidates.length <= 1) return '';
        return `
          <div class="online-backup-bar" aria-label="同作品其他可用源">
            <span class="text-muted" style="font-size:12px;flex-shrink:0;">同作品多源（按综合评分）：</span>
            <div class="online-backup-chips">
              ${candidates.map((c, idx) => `
                <button type="button"
                        class="chip ${idx === activeIdx ? 'active' : ''}"
                        data-switch-candidate="${idx}">
                  <span>${esc(c.source_name || c.source_id)}${c.score ? ` · ${c.score}分` : ''}</span>
                </button>
              `).join('')}
            </div>
          </div>
        `;
      };

      const load = async (allowAutoFailover = true) => {
        const cur = candidates[activeIdx] || candidates[0];
        const curSourceId = cur.source_id;
        const curSummary = cur.manga;
        try {
          const [detailRes, chaptersRes] = await Promise.all([
            api.getSourceManga(curSourceId, curSummary.key, { silent: true }).catch(() => curSummary),
            api.getSourceChapters(curSourceId, curSummary.key, { silent: true }),
          ]);
          const manga = detailRes?.manga || detailRes || curSummary;
          const chapters = Array.isArray(chaptersRes?.chapters)
            ? chaptersRes.chapters
            : (Array.isArray(chaptersRes) ? chaptersRes : []);
          const cover = manga.cover_url ? api.proxyImageUrl(curSourceId, manga.cover_url) : '';
          const authors = Array.isArray(manga.authors) ? manga.authors.join(' / ') : (manga.author || '');
          const tags = Array.isArray(manga.tags) ? manga.tags : [];

          body.innerHTML = `
            ${renderCandidateSwitcher()}
            <div class="detail-layout" style="grid-template-columns: 160px minmax(0,1fr); gap: 20px;">
              <div>
                <div class="book-cover">
                  ${cover ? `<img src="${esc(cover)}" alt="${esc(manga.title)}" onerror="this.style.display='none';this.nextElementSibling.hidden=false;" />` : ''}
                  <div class="book-cover-fallback" ${cover ? 'hidden' : ''}>${esc(manga.title)}</div>
                </div>
              </div>
              <div style="min-width:0;">
                <h3 style="margin:0 0 6px;font-size:20px;line-height:1.25;word-break:break-word;">${esc(manga.title)}</h3>
                <div class="detail-author" style="margin-bottom:8px;">${esc(authors || '未知作者')} · ${esc(curSourceId)}</div>
                <div class="detail-tags" style="margin-bottom:10px;">
                  ${manga.status ? `<span class="badge badge-neutral">${esc(manga.status)}</span>` : ''}
                  ${manga.viewer && manga.viewer !== 'unknown' ? `<span class="badge badge-accent">${esc(manga.viewer.toUpperCase())}</span>` : ''}
                  ${tags.slice(0, 8).map((t) => `<span class="badge badge-neutral">${esc(t)}</span>`).join('')}
                </div>
                ${manga.description ? `<p class="detail-desc" style="margin-bottom:12px;max-height:110px;overflow-y:auto;">${esc(manga.description)}</p>` : ''}
                <div class="page-actions">
                  ${chapters.length ? `
                    <button type="button" class="btn btn-primary btn-sm" id="online-read-first">
                      ${iconHtml('book-open', 'icon-sm')}<span>在线阅读</span>
                    </button>
                    <button type="button" class="btn btn-secondary btn-sm" id="online-dl-all">
                      ${iconHtml('download', 'icon-sm')}<span>下载前 5 话</span>
                    </button>
                  ` : ''}
                </div>
              </div>
            </div>

            <div class="detail-section-title" style="margin-top:20px;">
              <span>章节列表（${chapters.length}）</span>
            </div>
            ${chapters.length === 0 ? `<p class="field-hint">该源暂未返回章节列表。</p>` : `
              <div class="chapter-list">
                ${chapters.map((ch, i) => {
                  const label = ch.title || (ch.chapter_number != null ? `第 ${ch.chapter_number} 话` : `第 ${i + 1} 章`);
                  return `
                    <div class="chapter-row">
                      <div class="chapter-main" data-online-read-idx="${i}">
                        <div class="chapter-title" title="${esc(label)}">${esc(label)}</div>
                        <div class="chapter-sub">
                          ${ch.chapter_number != null ? `<span>#${ch.chapter_number}</span>` : ''}
                          ${ch.scanlator ? `<span>${esc(ch.scanlator)}</span>` : ''}
                          ${ch.date_uploaded ? `<span>${esc(formatRelativeTime(ch.date_uploaded))}</span>` : ''}
                        </div>
                      </div>
                      <div class="chapter-btns">
                        <button type="button" class="btn btn-secondary btn-sm" data-online-dl-idx="${i}">下载</button>
                        <button type="button" class="btn btn-primary btn-sm" data-online-read-idx="${i}">直读</button>
                      </div>
                    </div>
                  `;
                }).join('')}
              </div>
            `}
          `;

          const startRead = (idx) => {
            const ch = chapters[idx];
            if (!ch) return;
            close();
            actions.openReader({
              online: true,
              sourceId: curSourceId,
              mangaKey: manga.key || curSummary.key,
              chapterKey: ch.key,
              title: manga.title,
              chapterTitle: ch.title || (ch.chapter_number != null ? `第 ${ch.chapter_number} 话` : ''),
              chapterNumber: ch.chapter_number ?? null,
              workId: `${curSourceId}:${manga.key || curSummary.key}`,
              chapters,
              chapterIndex: idx,
              viewerHint: manga.viewer || '',
              backupCandidates: candidates.filter((_, cIdx) => cIdx !== activeIdx),
            });
          };

          const enqueue = async (ch, priority = false) => {
            await api.enqueueDownload({
              source_id: curSourceId,
              manga_key: manga.key || curSummary.key,
              manga_title: manga.title,
              chapter_key: ch.key,
              chapter_title: ch.title || (ch.chapter_number != null ? `第 ${ch.chapter_number} 话` : ch.key),
              chapter_number: ch.chapter_number ?? null,
              volume_number: ch.volume_number ?? null,
              priority_read: priority,
            });
            bridge.haptic('light');
            showToast(`已加入下载队列：${ch.title || ch.key}`, 'success');
          };

          body.querySelector('#online-read-first')?.addEventListener('click', () => startRead(chapters.length - 1));
          body.querySelector('#online-dl-all')?.addEventListener('click', async (ev) => {
            ev.currentTarget.disabled = true;
            const subset = chapters.slice(0, 5);
            for (const ch of subset) {
              await api.enqueueDownload({
                source_id: curSourceId,
                manga_key: manga.key || curSummary.key,
                manga_title: manga.title,
                chapter_key: ch.key,
                chapter_title: ch.title || ch.key,
                chapter_number: ch.chapter_number ?? null,
                volume_number: ch.volume_number ?? null,
                priority_read: false,
              }, { silent: true });
            }
            showToast(`已将 ${subset.length} 话加入下载队列`, 'success');
          });

          body.onclick = async (ev) => {
            const swBtn = ev.target.closest('[data-switch-candidate]');
            if (swBtn) {
              const nextIdx = Number(swBtn.getAttribute('data-switch-candidate'));
              if (nextIdx !== activeIdx && candidates[nextIdx]) {
                activeIdx = nextIdx;
                body.innerHTML = `<div class="empty-state" style="padding:36px 16px;"><div class="spinner"></div><p class="empty-desc" style="margin:12px 0 0;">正在切换至 ${esc(candidates[activeIdx].source_name || candidates[activeIdx].source_id)}…</p></div>`;
                load(false);
              }
              return;
            }
            const rBtn = ev.target.closest('[data-online-read-idx]');
            if (rBtn) {
              startRead(Number(rBtn.getAttribute('data-online-read-idx')));
              return;
            }
            const dBtn = ev.target.closest('[data-online-dl-idx]');
            if (dBtn) {
              dBtn.disabled = true;
              const idx = Number(dBtn.getAttribute('data-online-dl-idx'));
              try {
                await enqueue(chapters[idx], false);
              } finally {
                dBtn.disabled = false;
              }
            }
          };
        } catch (err) {
          // 自动故障转移：首选源失效/撞盾时自动尝试下一个排名最高的备选源
          const failoverEnabled = store.networkConfig?.cf_solver?.auto_failover_on_cf !== false;
          if (allowAutoFailover && failoverEnabled && activeIdx + 1 < candidates.length) {
            const failedName = cur.source_name || curSourceId;
            activeIdx += 1;
            const nextCand = candidates[activeIdx];
            showToast(`「${failedName}」暂不可用，已自动切至次优源「${nextCand.source_name || nextCand.source_id}」`, 'info', 2400);
            return load(true);
          }

          const isCf = err.code === 'cloudflare' || /cloudflare|verify|挑战/i.test(err.message);
          body.innerHTML = `
            ${renderCandidateSwitcher()}
            <div class="diag-card is-error">
              <div class="diag-copy">
                <div class="diag-title">获取在线章节失败</div>
                <p class="diag-msg">${esc(err.message)}</p>
              </div>
              <div class="page-actions">
                ${isCf ? `<button type="button" class="btn btn-primary btn-sm" id="online-cf-verify">网页验证</button>` : ''}
                <button type="button" class="btn btn-secondary btn-sm" id="online-open-net-center">检查网络与验证设置</button>
                <button type="button" class="btn btn-secondary btn-sm" id="online-retry">重试</button>
              </div>
            </div>
          `;
          body.querySelector('#online-open-net-center')?.addEventListener('click', () => {
            openNetworkCenterModal({ initialTab: isCf ? 'cf' : 'routing' });
          });
          body.onclick = (ev) => {
            const swBtn = ev.target.closest('[data-switch-candidate]');
            if (swBtn) {
              const nextIdx = Number(swBtn.getAttribute('data-switch-candidate'));
              if (candidates[nextIdx]) {
                activeIdx = nextIdx;
                load(false);
              }
            }
          };
          body.querySelector('#online-retry')?.addEventListener('click', load);
          body.querySelector('#online-cf-verify')?.addEventListener('click', () => {
            openWebVerifyDialog({ kind: 'cloudflare', message: err.message, action_url: mangaSummary.url || '' }, sourceId, load);
          });
        }
      };
      await load();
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
  let selectedManga = null;
  let targetChapters = [];
  let previewData = null;

  openModal({
    title: `无损换源迁移 · ${mangaTitle || '选择目标'}`,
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
      <button type="button" class="btn btn-secondary" data-modal-close>取消</button>
      <button type="button" class="btn btn-primary" id="mig-apply-btn" disabled>确认无损迁移</button>
    `,
    onMount: (panel, close) => {
      const srcSelect = panel.querySelector('#mig-target-src');
      const queryInput = panel.querySelector('#mig-query');
      const candBox = panel.querySelector('#mig-candidates');
      const previewBox = panel.querySelector('#mig-preview-box');
      const applyBtn = panel.querySelector('#mig-apply-btn');

      srcSelect?.addEventListener('change', () => {
        selectedTargetSource = srcSelect.value;
      });

      const runTargetSearch = async () => {
        const q = queryInput.value.trim();
        if (!selectedTargetSource || !q) return;
        candBox.innerHTML = `<div style="display:flex;align-items:center;gap:8px;padding:10px 0;"><span class="spinner"></span><span>正在目标源搜索…</span></div>`;
        previewBox.innerHTML = '';
        applyBtn.disabled = true;
        try {
          const res = await api.browseSource(selectedTargetSource, { query: q, page: 1 });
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
          title_fuzzy: ['标题模糊匹配', 'badge-amber'],
          unmatched: ['未匹配(保留原记录)', 'badge-neutral'],
        }[k] || [k, 'badge-neutral']);

        const stateLabel = (s) => ({
          completed: '保持已读',
          in_progress: '保留半读页码(绝不误标已读)',
          explicitly_unread: '保留手动未读标记',
          untouched: '未读',
        }[s] || s);

        previewBox.innerHTML = `
          <div class="field-label" style="margin-bottom:8px;">3. 迁移差异预览（零丢进度保护）</div>
          <div class="migrate-summary">
            <div class="migrate-stat"><div class="migrate-stat-val">${exactCount}</div><div class="migrate-stat-label">精确匹配</div></div>
            <div class="migrate-stat"><div class="migrate-stat-val">${fuzzyCount}</div><div class="migrate-stat-label">模糊匹配</div></div>
            <div class="migrate-stat"><div class="migrate-stat-val">${unmatched}</div><div class="migrate-stat-label">未匹配保留</div></div>
          </div>
          <div class="migrate-list">
            ${items.map((it) => {
              const [ml, mc] = matchLabel(it.match_kind);
              return `
                <div class="migrate-row">
                  <div class="migrate-row-copy">
                    <div><strong>${esc(it.old_chapter_id)}</strong> → ${esc(it.new_chapter_key || '保留在原源历史')}</div>
                    <div class="field-hint">进度保留策略：${esc(stateLabel(it.preserve_read_state))}</div>
                    ${it.warning ? `<div class="migrate-row-warn">${esc(it.warning)}</div>` : ''}
                  </div>
                  <span class="badge ${mc}">${esc(ml)}</span>
                </div>
              `;
            }).join('')}
          </div>
        `;
      };

      panel.querySelector('#mig-search-btn')?.addEventListener('click', runTargetSearch);
      candBox.addEventListener('click', async (e) => {
        const pick = e.target.closest('[data-mig-pick]');
        if (!pick) return;
        const idx = Number(pick.getAttribute('data-mig-pick'));
        selectedManga = searchEntries[idx];
        candBox.querySelectorAll('[data-mig-pick]').forEach((el) => el.classList.remove('active'));
        pick.classList.add('active');
        previewBox.innerHTML = `<div style="display:flex;align-items:center;gap:8px;"><span class="spinner"></span><span>正在计算章节对照预览…</span></div>`;
        applyBtn.disabled = true;
        try {
          const chRes = await api.getSourceChapters(selectedTargetSource, selectedManga.key);
          targetChapters = Array.isArray(chRes?.chapters) ? chRes.chapters : (Array.isArray(chRes) ? chRes : []);
          previewData = await api.previewMigration({
            from_source_id: fromSourceId,
            from_manga_key: fromMangaKey || bookId || '',
            to_source_id: selectedTargetSource,
            to_manga_key: selectedManga.key,
            to_title: selectedManga.title,
            to_cover_url: selectedManga.cover_url || null,
            old_chapters: chapters,
            new_chapters: targetChapters,
          });
          renderPreview(previewData);
          applyBtn.disabled = false;
        } catch (err) {
          previewBox.innerHTML = `<div class="diag-card is-error"><div class="diag-copy"><p class="diag-msg">${esc(err.message)}</p></div></div>`;
        }
      });

      applyBtn?.addEventListener('click', async () => {
        if (!previewData || !selectedManga) return;
        applyBtn.disabled = true;
        try {
          await api.applyMigration({
            from_source_id: fromSourceId,
            from_manga_key: fromMangaKey || bookId || '',
            to_source_id: selectedTargetSource,
            to_manga_key: selectedManga.key,
            to_title: selectedManga.title,
            to_cover_url: selectedManga.cover_url || null,
            old_chapters: chapters,
            new_chapters: targetChapters,
            remove_old_follow: false,
          });
          bridge.haptic('medium');
          close();
          showToast(`已完成无损迁移至「${selectedManga.title}」`, 'success');
        } catch {
          applyBtn.disabled = false;
        }
      });
    },
  });
}

const MINIMAL_JS_SOURCE_TEMPLATE = `// Yejian / Venera 最小标准 JS 扩展源模板（QuickJS 沙盒可直接导入测试）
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
        <p class="onboarding-lead">页间原生支持三大漫画源生态，按需选择以下任意方式即可快速接入，之后搜一次就能找遍所有地方。</p>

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
          bridge.haptic('light');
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
 * 生态源管理抽屉（Aidoku 仓库 / Suwayomi 服务器与 Mihon 扩展 / JS 源与 JS 仓库）
 */
function openManageSourcesDrawer(onUpdated, options = {}) {
  openModal({
    title: '管理三大漫画源生态',
    sheet: true,
    bodyHtml: `<div id="eco-manage-body"></div>`,
    onMount: (panel) => {
      const body = panel.querySelector('#eco-manage-body');

      const render = () => {
        body.innerHTML = `
          <!-- 生态 1：Aidoku (.aix) -->
          <div class="eco-section">
            <h3 class="eco-section-title">1. Aidoku (.aix) 仓库与扩展</h3>
            <div class="field-group">
              <label class="field-label" for="aidoku-repo-url">添加 Aidoku 社区仓库 URL</label>
              <div style="display:flex;gap:8px;">
                <input id="aidoku-repo-url" class="input" type="url" placeholder="https://.../index.min.json" />
                <button type="button" class="btn btn-primary btn-sm" id="add-aidoku-repo">添加</button>
              </div>
            </div>
            <div class="field-group">
              <label class="field-label" for="aidoku-aix-url">直接通过 URL 或本地文件安装 .aix 包</label>
              <div style="display:flex;gap:8px;">
                <input id="aidoku-aix-url" class="input" type="url" placeholder="https://.../source.aix" />
                <button type="button" class="btn btn-secondary btn-sm" id="install-aidoku-url">安装</button>
                <button type="button" class="btn btn-secondary btn-sm" id="pick-aidoku-file">选文件</button>
              </div>
            </div>
            <div id="aidoku-repo-entries"></div>
            ${store.aidokuRepos.length ? store.aidokuRepos.map((r) => `
              <div class="server-item">
                <div class="server-item-info">
                  <div class="server-item-name">${esc(r.name || r.url || r)}</div>
                  <div class="server-item-sub">${esc(r.url || '')}</div>
                </div>
              </div>
            `).join('') : '<p class="field-hint">尚未订阅 Aidoku 仓库。</p>'}
          </div>

          <!-- 生态 2：Mihon / Tachiyomi (Suwayomi) -->
          <div class="eco-section">
            <h3 class="eco-section-title">2. Mihon / Tachiyomi (Suwayomi) 服务器</h3>
            <div class="field-group">
              <label class="field-label" for="suw-name">实例名称</label>
              <input id="suw-name" class="input" placeholder="例如：家里的台式机 Suwayomi" />
            </div>
            <div class="field-group">
              <label class="field-label" for="suw-url">服务器地址</label>
              <input id="suw-url" class="input" type="url" placeholder="http://192.168.1.10:4567" />
            </div>
            <div class="form-grid-2">
              <div class="field-group">
                <label class="field-label" for="suw-auth">认证方式</label>
                <select id="suw-auth" class="select">
                  <option value="none">无认证</option>
                  <option value="basic">Basic Auth</option>
                  <option value="bearer">Bearer Token</option>
                </select>
              </div>
              <div class="field-group">
                <label class="field-label" for="suw-secret">密码或 Token</label>
                <input id="suw-secret" class="input" type="password" placeholder="可选" />
              </div>
            </div>
            <div class="field-group">
              <label class="field-label" for="suw-user">用户名（仅 Basic Auth）</label>
              <input id="suw-user" class="input" placeholder="可选" />
            </div>
            <button type="button" class="btn btn-primary btn-sm" id="save-suw-btn">添加 / 同步 Suwayomi 服务器</button>

            <div style="margin-top:12px;">
              ${store.suwayomiServers.length ? store.suwayomiServers.map((srv) => `
                <div class="server-item">
                  <div class="server-item-info">
                    <div class="server-item-name">${esc(srv.name || srv.id)}</div>
                    <div class="server-item-sub">${esc(srv.base_url)}</div>
                  </div>
                  <button type="button" class="btn btn-secondary btn-sm" data-suw-test="${esc(srv.id)}">测通</button>
                  <button type="button" class="btn btn-secondary btn-sm" data-suw-exts="${esc(srv.id)}">扩展</button>
                  <button type="button" class="icon-btn" data-suw-del="${esc(srv.id)}" aria-label="删除服务器">${iconHtml('trash', 'icon-sm')}</button>
                </div>
              `).join('') : '<p class="field-hint">尚未配置 Suwayomi 服务器。</p>'}
            </div>
            <div id="suw-ext-list" style="margin-top:10px;"></div>
          </div>

          <!-- 生态 3：JS 扩展源 (QuickJS 沙盒) -->
          <div class="eco-section">
            <h3 class="eco-section-title">3. JS 扩展源（QuickJS 沙盒：Venera / Mangayomi / Paperback）</h3>
            <div class="field-group">
              <label class="field-label" for="js-repo-url">订阅 JS 扩展仓库 JSON URL</label>
              <div style="display:flex;gap:8px;">
                <input id="js-repo-url" class="input" type="url" placeholder="https://.../js-repo.json" />
                <button type="button" class="btn btn-secondary btn-sm" id="add-js-repo">拉取</button>
              </div>
            </div>
            <div id="js-repo-entries"></div>
            <div class="field-group">
              <label class="field-label" for="js-script-name">粘贴或导入本地 .js 源脚本</label>
              <div style="display:flex;gap:8px;margin-bottom:8px;">
                <input id="js-script-name" class="input" placeholder="文件名，例如 my_source.js" />
                <button type="button" class="btn btn-secondary btn-sm" id="pick-js-file">选文件</button>
              </div>
              <textarea id="js-script-body" class="textarea" placeholder="在此粘贴 Yejian/Venera、Mangayomi 或 Paperback JS 源源码…"></textarea>
            </div>
            <button type="button" class="btn btn-primary btn-sm" id="import-js-btn">导入并启用 JS 源</button>
          </div>

          <!-- 生态 4：OPDS 1.2 / 2.0 自建漫画书库（Komga / Kavita / LANraragi） -->
          <div class="eco-section">
            <h3 class="eco-section-title">4. 自建漫画库（OPDS 1.2 / OPDS-PSE / OPDS 2.0 · Komga / Kavita / LANraragi）</h3>
            <div class="form-grid-2" style="margin-bottom:8px;">
              <input id="opds-name" class="input" placeholder="名称，如：家里 Komga 漫画库" />
              <input id="opds-url" class="input" type="url" placeholder="http://192.168.x.x:25600/opds/v1.2/catalog" />
            </div>
            <div class="form-grid-2" style="margin-bottom:8px;">
              <input id="opds-user" class="input" placeholder="用户名（可选）" />
              <input id="opds-pass" class="input" type="password" placeholder="密码或留空（可选）" />
            </div>
            <div class="field-group" style="margin-bottom:8px;">
              <input id="opds-apikey" class="input" type="password" placeholder="API Key / Bearer Token（Komga/LANraragi 可选）" />
            </div>
            <button type="button" class="btn btn-primary btn-sm" id="save-opds-btn">添加 OPDS / Komga 书库</button>

            <div style="margin-top:12px;">
              ${(store.opdsServers || []).length ? store.opdsServers.map((srv) => `
                <div class="server-item">
                  <div class="server-item-info">
                    <div class="server-item-name">${esc(srv.name || srv.id)}</div>
                    <div class="server-item-sub">${esc(srv.base_url)}</div>
                  </div>
                  <button type="button" class="btn btn-secondary btn-sm" data-opds-test="${esc(srv.id)}">测通</button>
                  <button type="button" class="icon-btn" data-opds-del="${esc(srv.id)}" aria-label="删除 OPDS 书库">${iconHtml('trash', 'icon-sm')}</button>
                </div>
              `).join('') : '<p class="field-hint">尚未配置 OPDS / Komga / Kavita 自建书库。</p>'}
            </div>
          </div>
        `;
      };

      render();

      if (options?.focusId) {
        requestAnimationFrame(() => {
          const targetEl = body.querySelector(`#${options.focusId}`);
          if (targetEl) {
            targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
            targetEl.focus({ preventScroll: true });
          }
        });
      }

      body.addEventListener('click', async (e) => {
        if (e.target.closest('#add-aidoku-repo')) {
          const url = body.querySelector('#aidoku-repo-url').value.trim();
          if (!url) return showToast('请输入仓库地址', 'error');
          const res = await api.addAidokuRepo(url);
          await refreshSourcesData();
          const idxSources = Array.isArray(res?.index?.sources) ? res.index.sources : [];
          showToast(`已添加 Aidoku 仓库${idxSources.length ? `（发现 ${idxSources.length} 个源）` : ''}`, 'success');
          render();
          if (idxSources.length) {
            const box = body.querySelector('#aidoku-repo-entries');
            if (box) {
              const baseUrl = url.replace(/\/[^/]*$/, '/');
              box.innerHTML = idxSources.slice(0, 30).map((s) => {
                const rawPkg = s.downloadURL || s.download_url || s.file || '';
                const pkgUrl = /^https?:\/\//i.test(rawPkg) ? rawPkg : (rawPkg ? `${baseUrl}${rawPkg.replace(/^\/+/, '')}` : '');
                return `
                  <div class="ext-item">
                    <div class="ext-item-info">
                      <div class="ext-item-name">${esc(s.name || s.id)}</div>
                      <div class="ext-item-sub">${esc(s.lang || '')} · v${esc(s.version ?? '')}</div>
                    </div>
                    ${pkgUrl ? `<button type="button" class="btn btn-secondary btn-sm" data-install-aidoku-url="${esc(pkgUrl)}">安装</button>` : ''}
                  </div>
                `;
              }).join('');
            }
          }
          onUpdated();
          return;
        }
        const instAixItem = e.target.closest('[data-install-aidoku-url]');
        if (instAixItem) {
          const pkgUrl = instAixItem.getAttribute('data-install-aidoku-url');
          instAixItem.disabled = true;
          try {
            await api.installAidokuSource({ url: pkgUrl });
            await refreshSourcesData();
            showToast('Aidoku 扩展源已安装', 'success');
            instAixItem.textContent = '已安装';
            onUpdated();
          } catch {
            instAixItem.disabled = false;
          }
          return;
        }
        const pickAidokuBtn = e.target.closest('#pick-aidoku-file');
        if (pickAidokuBtn) {
          const picked = await bridge.pickFiles('aix', { multiple: false });
          if (picked?.kind === 'paths' && picked.paths?.[0]) {
            const path = picked.paths[0];
            pickAidokuBtn.disabled = true;
            try {
              await api.installAidokuSource({ path });
              await refreshSourcesData();
              showToast(`已安装本地 Aidoku 源：${basenameFromPath(path)}`, 'success');
              render();
              onUpdated();
            } catch {
              // 错误提示已由 api.js 统一展示
            } finally {
              pickAidokuBtn.disabled = false;
            }
            return;
          }
          const file = picked?.files?.[0];
          if (!file) return;
          pickAidokuBtn.disabled = true;
          try {
            await api.installAidokuSource(file);
            await refreshSourcesData();
            showToast(`已安装本地 Aidoku 源：${file.name}`, 'success');
            render();
            onUpdated();
          } catch {
            // 错误提示已由 api.js 统一展示
          } finally {
            pickAidokuBtn.disabled = false;
          }
          return;
        }
        if (e.target.closest('#install-aidoku-url')) {
          const url = body.querySelector('#aidoku-aix-url').value.trim();
          if (!url) return showToast('请输入 .aix 下载地址', 'error');
          await api.installAidokuSource({ url });
          await refreshSourcesData();
          showToast('已安装 Aidoku 扩展源', 'success');
          render();
          onUpdated();
          return;
        }
        if (e.target.closest('#save-suw-btn')) {
          const name = body.querySelector('#suw-name').value.trim() || 'Suwayomi';
          const base_url = body.querySelector('#suw-url').value.trim();
          const auth_mode = body.querySelector('#suw-auth').value;
          const secret = body.querySelector('#suw-secret').value;
          const username = body.querySelector('#suw-user').value.trim();
          if (!base_url) return showToast('请输入 Suwayomi 服务器地址', 'error');
          await api.upsertSuwayomiServer({
            id: `suw_${Date.now()}`,
            name,
            base_url,
            auth_mode,
            username: auth_mode === 'basic' ? username : null,
            password: auth_mode === 'basic' ? secret : null,
            token: auth_mode === 'bearer' ? secret : null,
            sync: true,
          });
          await refreshSourcesData();
          showToast('Suwayomi 服务器已保存并同步源', 'success');
          render();
          onUpdated();
          return;
        }
        const testBtn = e.target.closest('[data-suw-test]');
        if (testBtn) {
          const id = testBtn.getAttribute('data-suw-test');
          testBtn.disabled = true;
          try {
            const r = await api.testSuwayomiServer(id);
            showToast(r?.message || 'Suwayomi 连通性正常', 'success');
          } finally {
            testBtn.disabled = false;
          }
          return;
        }
        const delBtn = e.target.closest('[data-suw-del]');
        if (delBtn) {
          const id = delBtn.getAttribute('data-suw-del');
          await api.deleteSuwayomiServer(id);
          await refreshSourcesData();
          showToast('已移除 Suwayomi 服务器', 'info');
          render();
          onUpdated();
          return;
        }
        const extsBtn = e.target.closest('[data-suw-exts]');
        if (extsBtn) {
          const id = extsBtn.getAttribute('data-suw-exts');
          const listBox = body.querySelector('#suw-ext-list');
          listBox.innerHTML = `<div style="display:flex;gap:8px;align-items:center;"><span class="spinner"></span><span>正在拉取远程 Mihon 扩展…</span></div>`;
          try {
            const res = await api.getSuwayomiExtensions(id);
            const exts = Array.isArray(res?.extensions) ? res.extensions : (Array.isArray(res) ? res : []);
            if (!exts.length) {
              listBox.innerHTML = `<p class="field-hint">该服务器暂未返回可安装扩展。</p>`;
              return;
            }
            listBox.innerHTML = exts.slice(0, 30).map((ext) => `
              <div class="ext-item">
                <div class="ext-item-info">
                  <div class="ext-item-name">${esc(ext.name || ext.pkg_name)}</div>
                  <div class="ext-item-sub">${esc(ext.lang || '')} · v${esc(ext.version_name || ext.version || '')}</div>
                </div>
                <button type="button" class="btn btn-secondary btn-sm"
                        data-install-suw-srv="${esc(id)}"
                        data-install-suw-pkg="${esc(ext.pkg_name || ext.pkgName || ext.name)}">
                  ${ext.installed ? '已安装' : '安装'}
                </button>
              </div>
            `).join('');
          } catch (err) {
            listBox.innerHTML = `<div class="diag-card is-error"><div class="diag-copy"><p class="diag-msg">${esc(err.message)}</p></div></div>`;
          }
          return;
        }
        const instSuw = e.target.closest('[data-install-suw-pkg]');
        if (instSuw) {
          const srvId = instSuw.getAttribute('data-install-suw-srv');
          const pkg = instSuw.getAttribute('data-install-suw-pkg');
          instSuw.disabled = true;
          try {
            await api.installSuwayomiExtension(srvId, { pkg_name: pkg });
            await refreshSourcesData();
            showToast(`已触发远程安装：${pkg}`, 'success');
            instSuw.textContent = '已安装';
            onUpdated();
          } catch {
            instSuw.disabled = false;
          }
          return;
        }
        if (e.target.closest('#add-js-repo')) {
          const url = body.querySelector('#js-repo-url').value.trim();
          if (!url) return showToast('请输入 JS 仓库地址', 'error');
          const res = await api.addJsRepo(url);
          const entries = Array.isArray(res?.entries) ? res.entries : (Array.isArray(res) ? res : []);
          const box = body.querySelector('#js-repo-entries');
          box.innerHTML = entries.map((en) => `
            <div class="ext-item">
              <div class="ext-item-info">
                <div class="ext-item-name">${esc(en.name || en.id)}</div>
                <div class="ext-item-sub">${esc(en.lang || '')} · ${esc(en.dialect || 'JS')}</div>
              </div>
              <button type="button" class="btn btn-secondary btn-sm" data-install-js-url="${esc(en.script_url || en.url)}">安装</button>
            </div>
          `).join('') || '<p class="field-hint">仓库已订阅。</p>';
          showToast(`已拉取 ${entries.length} 个 JS 扩展源`, 'success');
          return;
        }
        const instJsUrl = e.target.closest('[data-install-js-url]');
        if (instJsUrl) {
          const url = instJsUrl.getAttribute('data-install-js-url');
          instJsUrl.disabled = true;
          try {
            await api.importJsSource({ url });
            await refreshSourcesData();
            showToast('JS 扩展源已安装', 'success');
            instJsUrl.textContent = '已安装';
            onUpdated();
          } catch {
            instJsUrl.disabled = false;
          }
          return;
        }
        const pickJsBtn = e.target.closest('#pick-js-file');
        if (pickJsBtn) {
          const picked = await bridge.pickFiles('js', { multiple: false });
          if (picked?.kind === 'paths' && picked.paths?.[0]) {
            const path = picked.paths[0];
            pickJsBtn.disabled = true;
            try {
              await api.importJsSource({ path });
              await refreshSourcesData();
              showToast(`已导入 JS 源：${basenameFromPath(path)}`, 'success');
              render();
              onUpdated();
            } catch {
              // 错误提示已由 api.js 统一展示
            } finally {
              pickJsBtn.disabled = false;
            }
            return;
          }
          const file = picked?.files?.[0];
          if (file) {
            body.querySelector('#js-script-name').value = file.name;
            body.querySelector('#js-script-body').value = await file.text();
          }
          return;
        }
        if (e.target.closest('#save-opds-btn')) {
          const name = body.querySelector('#opds-name').value.trim() || 'OPDS 书库';
          const base_url = body.querySelector('#opds-url').value.trim();
          const username = body.querySelector('#opds-user').value.trim() || undefined;
          const password = body.querySelector('#opds-pass').value.trim() || undefined;
          const api_key = body.querySelector('#opds-apikey').value.trim() || undefined;
          if (!base_url) return showToast('请输入 OPDS 目录地址', 'error');
          await api.saveOpdsServer({ name, base_url, username, password, api_key });
          await refreshSourcesData();
          showToast('OPDS 自建书库已保存', 'success');
          render();
          onUpdated();
          return;
        }
        const testOpds = e.target.closest('[data-opds-test]');
        if (testOpds) {
          const id = testOpds.getAttribute('data-opds-test');
          const r = await api.testOpdsServer(id);
          showToast(r?.catalog_title ? `连接成功：${r.catalog_title}（${r.entry_count ?? 0} 条目）` : 'OPDS 书库连通性正常', 'success');
          return;
        }
        const delOpds = e.target.closest('[data-opds-del]');
        if (delOpds) {
          const id = delOpds.getAttribute('data-opds-del');
          await api.deleteOpdsServer(id);
          await refreshSourcesData();
          showToast('已移除 OPDS 书库', 'info');
          render();
          onUpdated();
          return;
        }
        if (e.target.closest('#import-js-btn')) {
          const filename = body.querySelector('#js-script-name').value.trim() || 'custom_source.js';
          const script = body.querySelector('#js-script-body').value.trim();
          if (!script) return showToast('请粘贴或选择 JS 脚本内容', 'error');
          await api.importJsSource({ script, filename });
          await refreshSourcesData();
          showToast(`已导入 JS 源：${filename}`, 'success');
          body.querySelector('#js-script-body').value = '';
          render();
          onUpdated();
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

function shortEcoLabel(eco) {
  const key = String(eco || '').toLowerCase();
  if (key.includes('aidoku')) return 'Aidoku';
  if (key.includes('suwayomi') || key.includes('mihon')) return 'Mihon';
  if (key.includes('js')) return 'JS';
  return ecosystemLabel(eco) || '未知生态';
}

function normalizeDiscoverTitle(title) {
  const raw = String(title || '').normalize('NFKC').trim().toLowerCase();
  if (!raw) return '';
  const stripped = raw
    .replace(/\[[^\]]*\]|【[^】]*】|\([^)]*\)|（[^）]*）/g, (m) => (/\d/.test(m) ? m : ''))
    .replace(/[\s\-_~·•.,:;!?'"/\\|+=@#$%^&*<>()（）【】[\]「」『』《》〈〉、。，：；！？]+/g, '');
  return stripped || raw;
}

function buildDedupGroups(report) {
  const results = Array.isArray(report?.results) ? report.results : [];
  const sourceMetaMap = new Map();
  for (const r of results) {
    sourceMetaMap.set(r.source_id, {
      source_id: r.source_id,
      source_name: r.source_name || r.source_id,
      ecosystem: r.ecosystem || '',
    });
  }

  const groupMap = new Map();
  const seenItemKeys = new Set();

  const ensureGroup = (normKey, fallbackTitle) => {
    let g = groupMap.get(normKey);
    if (!g) {
      g = {
        key: normKey,
        title: fallbackTitle || normKey,
        cover_url: '',
        cover_source_id: '',
        items: [],
        ecosystems: [],
        sourceIds: new Set(),
      };
      groupMap.set(normKey, g);
    }
    return g;
  };

  const pushItem = (group, rawItem) => {
    const sourceId = rawItem.source_id || rawItem.sourceId || '';
    const manga = rawItem.manga || {
      key: rawItem.manga_key || rawItem.key || '',
      title: rawItem.title || group.title,
      cover_url: rawItem.cover_url || '',
      url: rawItem.url || '',
      authors: rawItem.authors,
      author: rawItem.author,
      description: rawItem.description,
      tags: rawItem.tags,
      status: rawItem.status,
      viewer: rawItem.viewer,
    };
    const dedupId = `${sourceId}::${manga.key || manga.title}`;
    if (!sourceId || seenItemKeys.has(dedupId)) return;
    seenItemKeys.add(dedupId);

    const meta = sourceMetaMap.get(sourceId);
    const sourceName = rawItem.source_name || rawItem.sourceName || meta?.source_name || sourceId;
    const ecosystem = rawItem.ecosystem || meta?.ecosystem || '';
    const coverUrl = manga.cover_url || rawItem.cover_url || '';

    if (!group.cover_url && coverUrl) {
      group.cover_url = coverUrl;
      group.cover_source_id = sourceId;
    }
    if (!group.title && manga.title) {
      group.title = manga.title;
    }
    group.sourceIds.add(sourceId);
    const ecoShort = shortEcoLabel(ecosystem);
    if (ecoShort && !group.ecosystems.includes(ecoShort)) {
      group.ecosystems.push(ecoShort);
    }
    group.items.push({
      source_id: sourceId,
      source_name: sourceName,
      ecosystem,
      eco_short: ecoShort,
      score: Number(rawItem?.score) || 0,
      is_recommended: Boolean(rawItem?.is_recommended),
      reasons: Array.isArray(rawItem?.reasons) ? rawItem.reasons : [],
      health: rawItem?.health || 'healthy',
      avg_latency_ms: rawItem?.avg_latency_ms ?? null,
      route_used: rawItem?.route_used || '',
      manga,
    });
  };

  // 1. 优先消费后端返回的 dedup_groups（已由 Rust 引擎自动综合评分并最优置顶）
  const backendGroups = Array.isArray(report?.dedup_groups) ? report.dedup_groups : [];
  for (const bg of backendGroups) {
    const rawItems = Array.isArray(bg.items)
      ? bg.items
      : (Array.isArray(bg.entries) ? bg.entries : (Array.isArray(bg.sources) ? bg.sources : []));
    const canonicalTitle = bg.canonical_title || bg.title || rawItems[0]?.title || rawItems[0]?.manga?.title || '';
    const normKey = bg.normalized_title || normalizeDiscoverTitle(canonicalTitle);
    if (!normKey || !rawItems.length) continue;
    const g = ensureGroup(normKey, canonicalTitle);
    if (bg.best_source_id) g.best_source_id = bg.best_source_id;
    if (bg.best_source_name) g.best_source_name = bg.best_source_name;
    if (bg.best_score != null) g.best_score = Number(bg.best_score) || 0;
    if (Array.isArray(bg.best_reasons)) g.best_reasons = bg.best_reasons;
    if (bg.cover_url && !g.cover_url) {
      g.cover_url = bg.cover_url;
      g.cover_source_id = bg.cover_source_id || rawItems[0]?.source_id || '';
    }
    for (const item of rawItems) {
      pushItem(g, item);
    }
  }

  // 2. 前端本地兜底归一化聚合（补齐未在 dedup_groups 中的条目或当后端未返回 dedup_groups 时全量聚合）
  for (const r of results) {
    const entries = Array.isArray(r.entries) ? r.entries : [];
    for (const m of entries) {
      const normKey = normalizeDiscoverTitle(m.title);
      if (!normKey) continue;
      const g = ensureGroup(normKey, m.title);
      pushItem(g, {
        source_id: r.source_id,
        source_name: r.source_name || r.source_id,
        ecosystem: r.ecosystem || '',
        manga: m,
      });
    }
  }

  const list = Array.from(groupMap.values())
    .filter((g) => g.items.length > 0)
    .map((g) => ({
      ...g,
      sourceCount: g.sourceIds.size,
      isDuplicate: g.sourceIds.size > 1,
    }));

  // 跨源重复作品置顶，按可用源数量降序
  list.sort((a, b) => {
    if (a.isDuplicate !== b.isDuplicate) return a.isDuplicate ? -1 : 1;
    if (b.sourceCount !== a.sourceCount) return b.sourceCount - a.sourceCount;
    return b.items.length - a.items.length;
  });

  return list;
}

function renderGlobalSearchResults() {
  const report = viewState.searchReport;
  if (viewState.searching) {
    return `<div class="empty-state"><div class="spinner"></div><p class="empty-desc" style="margin:12px 0 0;">正在各处搜索「${esc(viewState.query)}」…</p></div>`;
  }
  if (!report) return '';
  const groups = Array.isArray(report.results) ? report.results : [];
  const dedupGroups = buildDedupGroups(report);
  currentDedupGroups = dedupGroups;

  if (!groups.length && !dedupGroups.length) {
    return `<div class="empty-state"><h2 class="empty-title">暂无搜索结果</h2><p class="empty-desc">请确认已启用至少一个漫画源，或更换搜索关键词。</p></div>`;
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
            <span>发现 ${dupGroupCount} 组跨源重复作品</span>
          </span>
        ` : ''}
        <span class="badge badge-neutral">共 ${dedupGroups.length} 部作品 · ${totalEntryCount} 条源结果</span>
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
          const bestItem = g.items[0] || null;
          const bestScore = g.best_score || bestItem?.score || 0;
          const bestReasons = (Array.isArray(g.best_reasons) && g.best_reasons.length)
            ? g.best_reasons
            : (bestItem?.reasons || []);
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
                    ${bestScore > 0 ? `<span class="badge badge-green">推荐 · ${esc(g.best_source_name || bestItem?.source_name || '')}</span>` : ''}
                    ${g.ecosystems.map((eco) => `<span class="badge badge-neutral">${esc(eco)}</span>`).join('')}
                    <span class="badge ${g.isDuplicate ? 'badge-accent' : 'badge-neutral'}">共 ${g.sourceCount} 个可用源</span>
                  </div>
                  ${(bestScore > 0 || bestReasons.length) ? `
                    <details class="dedup-why-details">
                      <summary>为什么推荐它？</summary>
                      <div class="dedup-why-body">
                        ${bestScore > 0 ? `<div class="dedup-why-row">综合评分 ${bestScore} 分</div>` : ''}
                        ${bestItem?.avg_latency_ms != null ? `<div class="dedup-why-row">实测响应 ${esc(String(bestItem.avg_latency_ms))}ms</div>` : ''}
                        ${bestReasons.length ? `<div class="dedup-why-row">${bestReasons.map((r) => esc(r)).join(' · ')}</div>` : ''}
                        <div class="dedup-why-row text-muted">引擎会综合源健康度、实测延迟、近期成功率与封面完整度自动打分，推荐源不可用时自动切换次优源。</div>
                      </div>
                    </details>
                  ` : ''}
                  <div class="dedup-card-foot">
                    <button type="button"
                            class="btn btn-primary btn-sm dedup-best-btn"
                            data-dedup-open-best="${gIdx}"
                            title="直接打开综合评分第一的源，若该源不可用将自动切换次优源">
                      <span>打开</span>
                    </button>
                    <span class="dedup-expand-hint">
                      <span>${g.items.length > 1 ? (expanded ? '收起来源' : `全部 ${g.items.length} 源`) : '查看详情'}</span>
                      ${iconHtml(g.items.length > 1 ? 'chevron-down' : 'chevron-right', 'icon-sm')}
                    </span>
                  </div>
                </div>
              </div>
              ${expanded ? `
                <div class="dedup-source-list">
                  ${g.items.map((item, iIdx) => `
                    <div class="dedup-source-row">
                      <div class="dedup-source-row-info">
                        <div class="dedup-source-row-name">
                          ${item.is_recommended ? '<span class="badge badge-green">最优</span>' : ''}
                          <span class="text-ellipsis">${esc(item.source_name)}</span>
                          <span class="badge badge-neutral">${esc(item.eco_short)}</span>
                          ${item.score > 0 ? `<span class="badge badge-accent">${item.score}分</span>` : ''}
                          ${item.avg_latency_ms != null ? `<span class="text-muted" style="font-size:11px;">${item.avg_latency_ms}ms</span>` : ''}
                        </div>
                        ${item.reasons?.length ? `<div class="dedup-source-row-title">${esc(item.reasons.join(' · '))}</div>` : (item.manga?.title && item.manga.title !== g.title ? `
                          <div class="dedup-source-row-title" title="${esc(item.manga.title)}">${esc(item.manga.title)}</div>
                        ` : '')}
                      </div>
                      <div style="display:flex;gap:6px;flex-shrink:0;">
                        <button type="button"
                                class="btn btn-ghost btn-sm"
                                data-dedup-pin-source="${esc(item.source_id)}"
                                title="将该源设为全局聚合首选置顶源">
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

  return `
    <div class="source-browse-head">
      <div style="display:flex;align-items:center;gap:10px;min-width:0;">
        <button type="button" class="btn btn-secondary btn-sm" data-action="leave-source">
          ${iconHtml('chevron-left', 'icon-sm')}<span>全部源</span>
        </button>
        <h2 style="margin:0;font-size:20px;" class="text-ellipsis">${esc(source.name)}</h2>
        <span class="badge badge-neutral">${esc(ecosystemLabel(source.ecosystem))}</span>
      </div>
      <div class="page-actions">
        ${viewState.filterSpecs.length || source.supports_filters ? `
          <button type="button" class="btn btn-secondary btn-sm" data-action="open-filters">
            ${iconHtml('sliders', 'icon-sm')}<span>筛选${filterCount ? ` (${filterCount})` : ''}</span>
          </button>
        ` : ''}
      </div>
    </div>

    <div class="source-browse-controls">
      <label class="search-field">
        ${iconHtml('search', 'icon-sm')}
        <input id="single-source-search" type="search" value="${esc(viewState.browseQuery)}" placeholder="在 ${esc(source.name)} 内搜索…" />
      </label>
      <button type="button" class="btn btn-primary btn-sm" data-action="run-single-search">搜索</button>
    </div>

    ${viewState.listings.length ? `
      <div class="chip-row" style="margin-bottom:16px;">
        ${viewState.listings.map((l) => `
          <button type="button" class="chip ${viewState.browseListingId === l.id ? 'active' : ''}" data-listing-id="${esc(l.id)}">
            ${esc(l.name)}
          </button>
        `).join('')}
      </div>
    ` : ''}

    ${viewState.browseLoading ? `<div class="empty-state"><div class="spinner"></div><p class="empty-desc" style="margin-top:12px;">正在加载目录…</p></div>` : ''}

    ${viewState.browseError ? `
      <div class="diag-card is-error" style="margin-bottom:16px;">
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
      <div class="book-grid">
        ${entries.map((m, idx) => {
          const cover = m.cover_url ? api.proxyImageUrl(source.id, m.cover_url) : '';
          return `
            <article class="book-card" data-open-manga-source="${esc(source.id)}" data-open-manga-idx="${idx}">
              <div class="book-cover">
                ${cover ? `<img src="${esc(cover)}" alt="${esc(m.title)}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.hidden=false;" />` : ''}
                <div class="book-cover-fallback" ${cover ? 'hidden' : ''}>${esc(m.title)}</div>
              </div>
              <div class="book-card-title">${esc(m.title)}</div>
            </article>
          `;
        }).join('')}
      </div>
      <div style="display:flex;justify-content:center;gap:12px;margin-top:24px;">
        <button type="button" class="btn btn-secondary" data-browse-page="${Math.max(1, viewState.browsePage - 1)}" ${viewState.browsePage <= 1 ? 'disabled' : ''}>上一页</button>
        <span class="badge badge-neutral" style="padding:8px 14px;">第 ${viewState.browsePage} 页</span>
        <button type="button" class="btn btn-secondary" data-browse-page="${viewState.browsePage + 1}" ${hasNext ? '' : 'disabled'}>下一页</button>
      </div>
    ` : (!viewState.browseLoading && !viewState.browseError ? `<div class="empty-state"><p class="empty-desc" style="margin:0;">该榜单或关键词下暂无结果。</p></div>` : '')}
  `;
}

export async function renderDiscoverView(container, actions, { skipFetch = false } = {}) {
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

  const ecoTabs = [
    ['all', `全部源 (${store.sources.length})`],
    ['aidoku_wasm', `Aidoku (.aix)`],
    ['suwayomi_mihon', `Mihon (Suwayomi)`],
    ['js_extension', `JS 扩展源`],
    ['opds_server', `OPDS / Komga`],
  ];
  const savedSearches = loadSavedSearches();

  container.innerHTML = `
    <section class="discover-view">
      <header class="page-header">
        <div class="page-title-group">
          <h1 class="page-title">探索</h1>
          <p class="page-subtitle">搜一次，找遍所有地方</p>
        </div>
        <div class="page-actions">
          <button type="button" class="btn btn-secondary" data-action="open-network-center" title="网络连接与来源偏好设置">
            ${iconHtml('server', 'icon-sm')}<span>网络与偏好</span>
          </button>
          <button type="button" class="btn btn-secondary discover-guide-btn" data-action="open-onboarding-guide">
            ${iconHtml('info', 'icon-sm')}<span>生态接入指南</span>
          </button>
          <button type="button" class="btn btn-primary" data-action="manage-sources">
            ${iconHtml('plus', 'icon-sm')}<span>添加漫画来源</span>
          </button>
        </div>
      </header>

      ${activeSource ? renderSingleSourceBrowse(activeSource) : `
        <div class="discover-search-bar">
          <label class="search-field" aria-label="搜索全部来源">
            ${iconHtml('search', 'icon-sm')}
            <input id="global-search-input" type="search" value="${esc(viewState.query)}"
                   placeholder="搜索漫画名或作者…" autocomplete="off" />
            ${viewState.query ? `<button type="button" class="search-clear" data-action="clear-global-search" aria-label="清空">${iconHtml('close', 'icon-sm')}</button>` : ''}
          </label>
          ${viewState.query ? `<button type="button" class="btn btn-secondary" data-action="save-search-query" title="收藏此搜索词以便一键复用">收藏搜索</button>` : ''}
          <button type="button" class="btn btn-primary" data-action="run-global-search">搜遍全库</button>
        </div>
        ${savedSearches.length ? `
          <div class="saved-searches-row" aria-label="收藏搜索">
            <span class="text-muted" style="font-size:12px;">收藏搜索：</span>
            ${savedSearches.map((sq) => `
              <span class="saved-search-chip" data-run-saved-search="${esc(sq)}">
                <span>${esc(sq)}</span>
                <button type="button" class="saved-search-del" data-del-saved-search="${esc(sq)}" aria-label="移除收藏搜索 ${esc(sq)}">×</button>
              </span>
            `).join('')}
          </div>
        ` : ''}

        <div class="chip-row eco-tabs" role="tablist" aria-label="生态筛选">
          ${ecoTabs.map(([id, label]) => `
            <button type="button" class="chip eco-tab ${viewState.ecosystem === id ? 'active' : ''}"
                    aria-pressed="${viewState.ecosystem === id}" data-eco-tab="${id}">
              ${esc(label)}
            </button>
          `).join('')}
        </div>

        ${viewState.query && (viewState.searching || viewState.searchReport)
          ? renderGlobalSearchResults()
          : (filteredSources.length === 0 ? `
            <div class="empty-state">
              <div class="empty-icon">${iconHtml('compass', 'icon-lg')}</div>
              <h2 class="empty-title">暂无已接入的漫画源</h2>
              <p class="empty-desc">点击右上角「添加漫画来源」，可订阅 Aidoku 社区仓库、连接你的 Suwayomi 服务器获取全部 Mihon 扩展，或直接粘贴导入 JS 扩展源脚本。</p>
              <div class="empty-actions">
                <button type="button" class="btn btn-primary" data-action="manage-sources">
                  ${iconHtml('plus', 'icon-sm')}<span>配置漫画源生态</span>
                </button>
              </div>
            </div>
          ` : `
            <div class="source-grid">
              ${filteredSources.map((s) => {
                const hb = healthBadge(s.health);
                return `
                  <article class="source-card">
                    <div class="source-card-top">
                      <div class="source-icon">
                        ${s.icon_url ? `<img src="${esc(api.proxyImageUrl(s.id, s.icon_url))}" alt="" onerror="this.remove();" />` : esc((s.name || '?').slice(0, 1))}
                      </div>
                      <div class="source-info">
                        <div class="source-name">${esc(s.name)}</div>
                        <div class="source-sub">
                          <span class="badge badge-neutral">${esc(ecosystemLabel(s.ecosystem))}</span>
                          <span>${esc(s.lang || 'multi')}</span>
                          <span>v${esc(s.version || '1.0')}</span>
                          <span class="badge ${hb.cls}">${esc(hb.text)}</span>
                        </div>
                      </div>
                      <label class="switch" title="启用/禁用该源">
                        <input type="checkbox" data-toggle-source="${esc(s.id)}" ${s.enabled !== false ? 'checked' : ''} />
                        <span class="switch-track"></span>
                      </label>
                    </div>
                    ${s.last_error ? `<div class="field-hint" style="color:var(--amber);">${esc(s.last_error)}</div>` : ''}
                    <div class="source-card-actions">
                      <button type="button" class="btn btn-primary btn-sm" data-enter-source="${esc(s.id)}" ${s.enabled === false ? 'disabled' : ''}>
                        <span>浏览目录</span>
                      </button>
                      <button type="button" class="btn btn-ghost btn-sm" data-remove-source="${esc(s.id)}">移除</button>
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
        const updatedMap = new Map(report.results.map((r) => [r.source_id, r]));
        viewState.searchReport = {
          ...viewState.searchReport,
          results: viewState.searchReport.results.map((r) => updatedMap.get(r.source_id) || r),
        };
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
        query: viewState.browseQuery || null,
        listing_id: viewState.browseQuery ? null : (viewState.browseListingId || null),
        filters: viewState.browseFilters || {},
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
    renderDiscoverView(container, actions, { skipFetch: true });
    const [lRes, fRes] = await Promise.all([
      api.getSourceListings(sourceId).catch(() => []),
      api.getSourceFilters(sourceId).catch(() => []),
    ]);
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
        bridge.haptic('light');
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
      showToast(pinVal > 0 ? '已设为聚合首选源，下次搜索自动优先推荐' : '已降低该源的推荐权重', 'success', 1800);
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
        });
      }
      return;
    }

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
      bridge.haptic('light');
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
        bridge.haptic('light');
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
    } else if (act === 'manage-sources') {
      openManageSourcesDrawer(() => renderDiscoverView(container, actions, { skipFetch: true }));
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
      openFiltersDrawer(viewState.filterSpecs, viewState.browseFilters, (nextFilters) => {
        viewState.browseFilters = nextFilters;
        loadSingleBrowse(activeSource.id, 1);
      });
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
}
