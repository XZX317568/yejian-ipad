import { api } from '../api.js';
import { esc, navigate, openModal, showToast, store } from '../state.js';
import { loadOnlinePages } from './reader-failover.js';
import {
  MigrationBatch, filterWorks, formatName, installedResults, onlineChapters, originNames, resumeIndex,
  savedPosition, savedChapterIndex, samePosition,
} from './migration-core.js';
import { waitForMigration } from './migration-progress.js';
import { mountWatchToggle } from './migration-watch.js';

import { catalogue, loadCatalogue, sourceGroups, siteLabel, originLabel, directionLabel, checkWork, alternatives, shelfCover, usable } from './migration-recovery.js';
import { sourceManager } from './migration-sources.js';

// 每一级都使用应用的单一弹层。返回、关闭或更换作品都会使旧请求失效。
function sheet(title, html, mount, footerHtml = '') {
  const controller = new AbortController();
  const { signal } = controller;
  openModal({
    title, sheet: 'scroll', bodyHtml: `<div class="migration">${html}</div>`, footerHtml,
    onClose: () => controller.abort(),
    onMount(panel, close) {
      const $ = (selector) => panel.querySelector(selector);
      const status = (text, error = false) => {
        if (signal.aborted) return;
        const node = $('[role="status"]');
        node.textContent = text;
        node.classList.toggle('migration-error', error);
      };
      mount({ $, panel, close, signal, status }).catch((err) => status(err.message, true));
    },
  });
}

const feedback = '<p role="status" aria-live="polite"></p>';
const button = (id, label, primary = false) =>
  `<button type="button" id="${id}" class="btn btn-${primary ? 'primary' : 'secondary'}">${esc(label)}</button>`;
const options = (values) => [...new Set(values)].sort().map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join('');
const back = (label) => button('migration-back', `‹ ${label}`);

export function openMigrationImport(actions) {
  const footer = `<div class="migration migration-import-actions">
    ${button('migration-reset', '重新选择')}
    ${button('migration-recheck', '重新核对', true)}
    ${button('migration-commit', '确认合并', true)}
  </div>`;
  sheet('导入备份', `
    <div id="migration-intro">
      <strong>从其他阅读器迁入</strong>
      <dl class="migration-dialects">
        <div><dt>Aidoku</dt><dd>.aib · 旧版 JSON</dd></div>
        <div><dt>Mihon / Komikku</dt><dd>.tachibk · .proto.gz</dd></div>
        <div><dt>VeneraNext</dt><dd>.venera</dd></div>
      </dl>
      <p>可以一起选择。先在本机预览，确认后再合并。</p>
    </div>
    ${feedback}
    <div id="migration-forecast" aria-live="polite"></div>
    <div class="migration" id="migration-post"></div>
    <div class="migration-list" id="migration-previews"></div>
    <input type="file" id="migration-files" multiple accept="*/*" hidden>
    ${button('migration-pick', '选择备份', true)}
    <details class="migration-help"><summary>支持的内容和大小限制</summary>
      <small>最多 4 份。Aidoku 不超过 64 MiB；Mihon / Komikku 不超过 128 MiB，解压后不超过 64 MiB。VeneraNext 文件不超过 96 MiB，单个数据库不超过 32 MiB。</small>
      <small>保留收藏、分类、进度和可识别的来源、封面地址与阅读方向。补装兼容源需要你确认。不会搬入账号、脚本、离线正文或私有封面。</small>
    </details>
    ${button('migration-view', '查看迁入书架')}
  `, async ({ $, panel, signal, status }) => {
    panel.classList.add('migration-import-panel');
    const batch = new MigrationBatch();
    const files = $('#migration-files');
    const pick = $('#migration-pick');
    const commit = $('#migration-commit');
    const reset = $('#migration-reset');
    const view = $('#migration-view');
    const recheck = $('#migration-recheck');
    const cards = $('#migration-previews');
    const forecast = ids => api.forecastMigration(ids, { signal });
    function render(message = '') {
      if (signal.aborted) return;
      const n = batch.previews.length;
      const plan = batch.plan;
      $('#migration-intro').hidden = n > 0;
      files.disabled = pick.disabled = batch.locked || n >= 4;
      pick.hidden = batch.done || batch.awaitingResult || n >= 4;
      pick.textContent = batch.failedName ? '补选备份' : n ? `追加备份（${n}/4）` : '选择备份';
      pick.classList.toggle('btn-primary', !n || !!batch.failedName);
      pick.classList.toggle('btn-secondary', !!n && !batch.failedName);
      recheck.hidden = !batch.error || !n || batch.busy || batch.done;
      recheck.textContent = batch.failedName ? `只核对 ${n} 份` : '重新核对';
      commit.disabled = !batch.ready || !plan;
      commit.hidden = batch.done || batch.awaitingResult || !n || !!batch.error;
      $('.modal-footer').hidden = !n && !batch.error;
      reset.disabled = batch.busy;
      reset.textContent = batch.done ? '再导入一批' : '重新选择';
      view.disabled = batch.busy;
      if (batch.done) {
        $('#migration-post').innerHTML = button('migration-recover', '找回漫画源', true);
        $('#migration-recover').onclick = () => sourceManager(sheet, () => openMigrationLibrary(actions));
      }
      cards.innerHTML = batch.previews.map((p, index) => `
        <article class="migration-file"><div><strong>${esc(formatName(p.format))}</strong>
          <small>${esc(p.name)}</small></div>
          ${batch.locked ? '' : `<button type="button" data-remove-preview="${index}" aria-label="移除 ${esc(p.name)}">移除</button>`}
          <small>${p.works} 部作品 · ${p.favorites} 收藏 · ${p.chapters} 话</small>
          ${Number.isInteger(p.source_count) ? `<small>${p.source_count} 个来源 · ${p.cover_count} 个封面地址 · ${p.viewer_count} 部有阅读方向</small><small class="migration-hint">缺少的兼容源只会在你确认后处理，不会自动安装。</small>` : ''}
          ${directionLabel(p.viewer_hint) ? `<small>原默认方向 · ${esc(directionLabel(p.viewer_hint))}，不覆盖本机设置</small>` : ''}
          ${p.repo_hints?.length ? `<details class="migration-help"><summary>${p.repo_hints.length} 个原仓库地址（仅供核对）</summary>
            ${p.repo_hints.map(repo => `<small class="origin-repo">${esc(repo)}</small>`).join('')}
            <small>原仓库格式可能不兼容，未自动订阅。可以在发现中添加兼容的仓库。</small></details>` : ''}
          <small>${esc(p.examples.slice(0, 3).join('、'))}</small></article>`).join('');
      $('#migration-forecast').innerHTML = plan && !batch.done && !batch.error ? `
        <section class="migration-plan">
          <strong>合并后预计 ${plan.total} 部</strong><small>现有 ${plan.existing} 部，尚未写入</small>
          <dl>${[['新增作品',plan.imported],['合并记录',plan.merged],['未变化',plan.unchanged]].map(([label,num]) =>
            `<div><dt>${label}</dt><dd>${num}</dd></div>`).join('')}</dl>
          ${plan.examples.length ? `<small>将合并 · ${esc(plan.examples.slice(0,5).join('、'))}</small>` : ''}
        </section>` : '';
      if (batch.error) {
        const file = batch.failedName ? `「${batch.failedName}」` : '';
        const skipped = batch.skipped ? `另外 ${batch.skipped} 份尚未读取，请一起补选。` : '';
        const keep = n && batch.failedName ? '已选好的备份仍在，可以补选。' : '';
        status(`${file}${batch.error.replace(/[。.!！]+$/u,'')}。${keep}${skipped}`, true);
      } else status(message || (batch.ready ? '预览保留 15 分钟。' : ''));
      // Reveal the new plan or error, even after adding a file from the end of a long list.
      if (!batch.busy) $('.modal-body').scrollTop = 0;
    }
    function showResult(result, recovered = false) {
      if (result && ['home', 'library'].includes(store.route)) actions.refreshCurrentView?.();
      const message = result ? `${recovered ? '合并已完成 · ' : ''}新增 ${result.imported} · 合并 ${result.merged} · 未变 ${result.unchanged} · 共 ${result.total} 部` : '';
      if (signal.aborted) showToast(message || '合并结果尚未确认，请查看迁入书架', result ? 'success' : 'error');
      else render(message);
    }
    pick.onclick = () => files.click();
    reset.onclick = () => openMigrationImport(actions);
    view.onclick = () => openMigrationLibrary(actions);
    recheck.onclick = async () => {
      if (batch.busy || !batch.error) return;
      const result = await batch.recalculate(forecast, render);
      if (!signal.aborted) showResult(result, true);
    };
    cards.onclick = async (event) => {
      const el = event.target.closest('[data-remove-preview]');
      if (!el || batch.locked) return;
      const selected = batch.previews[Number(el.getAttribute('data-remove-preview'))];
      if (!selected) return;
      await batch.remove(selected.id, forecast, render);
      render();
    };
    files.onchange = async () => {
      const selected = Array.from(files.files);
      files.value = '';
      await batch.append(selected, file => api.previewMigrationFile(file, { signal }), render, forecast);
      render();
    };
    commit.onclick = async () => {
      if (!batch.ready || !batch.plan) return;
      const saving = batch.commit(ids => api.commitMigration(ids));
      render('正在合并到本机书架…');
      showResult(await saving);
    };
    render();
  }, footer);
}

function chapterText(c) {
  const label = [c.volume == null ? '' : `第 ${c.volume} 卷`, c.number == null ? '' : `第 ${c.number} 话`].filter(Boolean).join(' ');
  return [label, c.title === label ? '' : c.title].filter(Boolean).join(' · ') || '未编号章节';
}
const onlineText = (ch) => chapterText({ number: ch.chapter_number, volume: ch.volume_number, title: ch.title });
function editionText(ch) {
  const details = [ch.scanlator, ch.lang, ch.date_uploaded ? new Date(ch.date_uploaded).toLocaleDateString() : ''];
  return [onlineText(ch), ...details].filter(Boolean).join(' · ');
}
const pageText = (c) => `第 ${c.page + 1} 页${c.total > 0 ? ` / 共 ${c.total} 页` : ''}`;
export const progressText = (c) => c ? `${chapterText(c)} · ${pageText(c)}` : '暂无续读进度';
const counts = (w) => `${w.favorite ? '已收藏 · ' : ''}已读 ${w.read_count}/${w.chapter_count} 话 · 书签 ${w.bookmark_count}`;
const authors = (w) => w.authors?.join('、') || w.author || '作者未知';

// 长书架和目录只创建一批按钮，过滤和选中始终使用同一批数据。
function list(host, rows, attr, render, choose) {
  host.replaceChildren();
  let offset = 0;
  function more() {
    const next = rows.slice(offset, offset + 50);
    host.insertAdjacentHTML('beforeend', next.map((row, i) =>
      `<button type="button" data-migration-${attr}="${offset + i}">${render(row, offset + i)}</button>`).join(''));
    offset += next.length;
    if (offset < rows.length) host.insertAdjacentHTML('beforeend', `<button type="button" data-more>显示更多（余 ${rows.length - offset}）</button>`);
  }
  host.onclick = (event) => {
    const btn = event.target.closest('button');
    if (!btn) return;
    if (btn.hasAttribute('data-more')) { btn.remove(); more(); return; }
    const idx = Number(btn.getAttribute(`data-migration-${attr}`));
    choose(rows[idx], idx);
  };
  more();
}

export function openMigrationLibrary(actions, filters = {}) {
  sheet('迁入书架', `
    ${button('migration-add', '从其他阅读器导入')}
    ${button('migration-recover', '找回漫画源', true)}
    <input type="search" id="migration-query" aria-label="搜索迁入书架" placeholder="搜索书名、作者或分类" autocomplete="off">
    <div class="migration-pair">
      <select id="migration-origin" aria-label="备份来源"><option value="">全部来源</option></select>
      <select id="migration-category" aria-label="分类"><option value="">全部分类</option></select>
    </div>
    <select id="migration-status" aria-label="阅读状态">
      <option value="">全部作品</option><option value="favorite">已收藏</option><option value="read">有已读章节</option>
      <option value="bookmark">有书签</option><option value="progress">有续读进度</option>
      <option value="unresolved">待确认或缺少来源</option><option value="linked">已匹配或已绑定</option>
    </select>
    <label class="origin-option" id="migration-cover-label" hidden><input type="checkbox" id="migration-covers">
      <span>本次加载同站封面<small>只请求已匹配漫画源的公开图片</small></span></label>
    ${feedback}<div class="migration-list" id="migration-works"></div>
  `, async ({ $, signal, status }) => {
    $('#migration-add').onclick = () => openMigrationImport(actions);
    status('正在读取书架…');
    await waitForMigration();
    if (signal.aborted) return;
    const [{ works }, installed] = await Promise.all([
      api.getMigrationLibrary({ signal }), loadCatalogue(api, signal).catch(() => null),
    ]);
    if (signal.aborted) return;
    works.sort((a, b) => Number(Boolean(b.binding)) - Number(Boolean(a.binding))
      || Number(Boolean(b.progress)) - Number(Boolean(a.progress))
      || (b.progress?.updated_ms || 0) - (a.progress?.updated_ms || 0) || b.updated_ms - a.updated_ms);
    const index = installed || catalogue();
    const resolved = new Map(works.map(w => [w.id, index.resolve(w)]));
    const groups = sourceGroups(works, index);
    const missing = groups.filter(g => !g.local && !g.matched).length;
    const recover = $('#migration-recover');
    recover.hidden = !works.length;
    recover.textContent = !installed ? '重新检查漫画源' : missing ? `找回漫画源 · ${missing} 个待处理` : '找回漫画源 · 查看匹配';
    recover.onclick = () => sourceManager(sheet, () => openMigrationLibrary(actions, filters));
    const covers = $('#migration-covers');
    $('#migration-cover-label').hidden = store.incognito || !works.some(w => shelfCover(w, resolved.get(w.id), api));
    covers.checked = Boolean(filters.covers && !store.incognito);
    covers.onchange = () => { filters.covers = covers.checked; render(); };
    $('#migration-works').addEventListener?.('error', e => {
      if (e.target.tagName === 'IMG') e.target.hidden = true;
    }, true);
    $('#migration-origin').insertAdjacentHTML('beforeend', options(works.flatMap(originNames)));
    $('#migration-category').insertAdjacentHTML('beforeend', options(works.flatMap((w) => w.categories)));
    function render() {
      const bySource = ['unresolved', 'linked'].includes(filters.status);
      const visible = bySource ? filterWorks(works, { ...filters, status: '' })
        .filter(w => resolved.get(w.id).missing === (filters.status === 'unresolved')) : filterWorks(works, filters);
      status(!works.length ? '书架还是空的，先导入一份备份。' : !installed ? '来源清单暂时不可用，仍可查看历史。'
        : visible.length ? `共 ${visible.length} 部 · 最近阅读优先` : '没有符合条件的作品');
      list($('#migration-works'), visible, 'work', w => {
        const mapped = resolved.get(w.id);
        const src = covers.checked && !store.incognito && shelfCover(w, mapped, api);
        return `${src ? `<img class="migration-cover" loading="lazy" decoding="async" alt="" src="${esc(src)}">` : ''}
          <strong>${esc(w.title)}</strong><small>${esc([authors(w), ...w.categories].join(' · '))}</small>
          <small>${esc(originNames(w).join(' / '))}</small><small>${counts(w)}</small>
          ${installed ? `<small>${esc(mapped.label)}</small>` : ''}<b>${esc(progressText(w.progress))}</b>`;
      }, w => openMigrationWork(actions, w.id, filters));
    }
    for (const key of ['query', 'origin', 'category', 'status']) {
      const input = $(`#migration-${key}`);
      if (filters[key]) input.value = filters[key];
      input[key === 'query' ? 'oninput' : 'onchange'] = () => { filters[key] = input.value; render(); };
    }
    render();
  });
}

async function readMigrationWork(id, signal) {
  const synced = await waitForMigration(id);
  if (signal.aborted || synced === false) return { pending: true };
  const [detail, index] = await Promise.all([
    api.getMigrationWork(id, { signal }).catch(() => null), loadCatalogue(api, signal).catch(() => null),
  ]);
  const work = detail?.work;
  return { work: work?.id === id && Array.isArray(work.chapters) ? work : null, index };
}

export function openMigrationWork(actions, id, filters = {}, snapshot) {
  sheet('迁入作品', `${back('迁入书架')}${feedback}<div class="migration" id="migration-detail"></div>`, async ({ $, signal, status }) => {
    $('#migration-back').onclick = () => openMigrationLibrary(actions, filters);
    status('正在读取最新进度…');
    const { pending, work, index } = snapshot || await readMigrationWork(id, signal);
    if (signal.aborted) return;
    if (!work) {
      status(pending ? (store.incognito ? '还有页码未同步。请退出无痕模式后重试。' : '本机服务还没确认最新页码。同步后即可继续阅读。')
        : '暂时无法读取这部作品，请重试。', true);
      $('#migration-detail').innerHTML = button('migration-progress-retry', pending ? '重试同步' : '重试', true);
      $('#migration-progress-retry').onclick = () => openMigrationWork(actions, id, filters);
      return;
    }
    status(index ? '' : '来源清单暂时不可用，可以手动选择。');
    const mapped = (index || catalogue()).resolve(work);
    const preferred = mapped.pick;
    const needsSource = index && !index.sources.some(usable);
    const primary = needsSource ? '找回漫画源' : work.binding && usable(mapped.bound) ? '从已绑来源续读' : preferred ? `从 ${siteLabel(preferred.source)} 续读`
      : mapped.ready.length ? '选择原漫画源' : '搜索已安装来源';
    const hasPosition = ch => ch.has_position ?? ch.page > 0;
    const hasRecord = ch => Number(!!(hasPosition(ch) || ch.read || ch.bookmarked));
    const history = [...work.chapters].sort((a, b) => (b.last_read_ms || 0) - (a.last_read_ms || 0) || hasRecord(b) - hasRecord(a));
    $('#migration-detail').innerHTML = `
      <strong>${esc(work.title)}</strong><p>${esc([authors(work), ...work.categories].join(' · '))}</p>
      <p>${esc(originNames(work).join(' / '))}</p><p>${counts(work)}</p>
      <article><small>上次读到</small><strong>${esc(progressText(work.progress))}</strong></article>
      ${button('migration-resume', primary, true)}
      <small>${esc(mapped.label)}${directionLabel(work.viewer) ? ` · 备份方向 ${esc(directionLabel(work.viewer))}` : ''}</small>
      ${work.binding && !store.incognito ? work.binding.source_id.startsWith('js:') ? '<div class="migration" id="watch-detail"></div>' : '<small>迁入追更暂只支持可核对目录的 JS 来源。</small>' : ''}
      ${preferred ? '<small>只向此源核对作品，不会向其他网站发送书名。</small>' : ''}
      ${needsSource ? '<small>备份不含漫画正文。指定兼容来源后，即可核对章节并续读。</small>' : `<div class="migration-pair">${button('migration-manage', '找回漫画源')}${button('migration-switch', '换源 / 手动搜')}</div>`}
      <strong>章节历史</strong>
      <select id="migration-history-filter" aria-label="筛选章节历史"><option value="">全部章节</option><option value="read">已读</option><option value="bookmarked">书签</option></select>
      <div class="migration-list" id="migration-history"></div>`;
    const start = (target, bound) => openSources({ work, actions, filters, target }, bound, !bound ? preferred?.source.id : '');
    const manage = () => sourceManager(sheet, () => openMigrationLibrary(actions, filters),
      mapped.entries.length === 1 ? mapped.entries[0].id : null);
    $('#migration-resume').onclick = needsSource ? manage : () => start(work.progress, !!work.binding);
    if ($('#watch-detail')) mountWatchToggle($('#watch-detail'), work, mapped.bound, signal);
    if (!needsSource) {
      $('#migration-switch').onclick = () => openSources({ work, actions, filters, target: work.progress }, false);
      $('#migration-manage').onclick = manage;
    }
    const filter = $('#migration-history-filter');
    filter.onchange = () => {
      const rows = history.filter((ch) => !filter.value || ch[filter.value]);
      const host = $('#migration-history');
      list(host, rows, 'history', (ch) => `<strong>${esc(chapterText(ch))}</strong>
        <small>${ch.bookmarked ? '书签 · ' : ''}${ch.read ? '已读' : hasPosition(ch) ? '未读完' : '未读'}${hasPosition(ch) ? ` · ${esc(pageText(ch))}` : ''}</small>
        ${ch.last_read_ms ? `<small>${esc(new Date(ch.last_read_ms).toLocaleString())}</small>` : ''}`, (ch) => start(ch, !!work.binding));
      if (!rows.length) host.textContent = '暂无对应记录';
    };
    filter.onchange();
  });
}

// 阅读器内换源时使用当前页快照，绝不重新套用导入时的进度。
export function switchMigrationSource(session, target, leaveReader) {
  const work = {
    id: session.migrationId, title: session.title, progress: target, viewer: session.migrationViewer,
    binding: { source_id: session.sourceId, manga_key: session.mangaKey },
  };
  openSources({ actions: session.actions, work, target, leaveReader }, false);
}

function returnToWork(context) {
  context.leaveReader?.();
  openMigrationWork(context.actions, context.work.id, context.filters);
}

function openSources(context, bound, requested = '', avoid = '') {
  const { work, target } = context;
  sheet(bound ? '已绑来源' : '搜索已安装来源', `
    ${back('作品与历史')}<strong>${esc(work.title)}</strong><p>${esc(progressText(target))}</p>
    ${feedback}<div class="migration" id="migration-sources"></div>
    <div class="migration-list" id="migration-results"></div>
  `, async ({ $, close, signal, status }) => {
    $('#migration-back').onclick = () => returnToWork(context);
    status('正在读取已安装来源…');
    const index = await loadCatalogue(api, signal);
    if (signal.aborted) return;
    const sources = index.sources.filter(usable);
    const mapped = index.resolve(work);
    const form = $('#migration-sources');
    if (!sources.length) {
      status('暂无可用来源，请先在「探索」添加或启用漫画源。');
      form.innerHTML = button('migration-discover', '去探索添加来源', true);
      $('#migration-discover').onclick = () => { close(); context.leaveReader?.(); navigate('discover'); };
      return;
    }
    const linked = sources.find((s) => s.id === work.binding?.source_id);
    if (bound && linked && work.binding.manga_key) {
      openChapters(context, linked, { key: work.binding.manga_key, title: work.title });
      return;
    }
    const original = mapped.ready.filter(item => item.source.id !== avoid && item.source.id !== work.binding?.source_id);
    const seen = new Set(original.map(item => item.source.id));
    const backups = alternatives(work, index).filter(s => s.id !== avoid && !seen.has(s.id)).slice(0, 3);
    const choices = [...original, ...backups.map(source => ({ source, origin: null }))];
    status(bound ? '已绑来源不可用，试试其他来源。' : '点选来源后只向该源查询本书，也可手动搜索。');
    form.innerHTML = `
      <div id="migration-priority" class="migration-list"></div>
      <input id="migration-keyword" type="search" aria-label="作品搜索词" autocomplete="off" value="${esc(work.title)}">
      <select id="migration-source" aria-label="搜索范围"><option value="">全部已启用来源</option>
        ${sources.map((s) => `<option value="${esc(s.id)}">${esc(siteLabel(s))}</option>`).join('')}
      </select>${button('migration-search', '搜索', true)}`;
    const keyword = $('#migration-keyword');
    const scope = $('#migration-source');
    const results = $('#migration-results');
    let generation = 0;
    const clear = () => { generation++; results.replaceChildren(); status(''); };
    function showRows(rows) {
      list(results, rows, 'result', ({ manga, source }, i) => {
        // A resolver may return a complete URL as its key. Display only short
        // public identifiers and never expose a query string or opaque payload.
        const id = /^\/?[\p{L}\p{N}_.-]{1,30}\/?$/u.test(manga.key) ? ` · ${manga.key}` : '';
        const edition = [manga.status === 'completed' ? '已完结' : manga.status === 'ongoing' ? '连载中' : '',
          directionLabel(manga.viewer), ...(Array.isArray(manga.tags) ? manga.tags.slice(0, 2) : [])].filter(Boolean).join(' · ');
        return `<strong>${esc(manga.title)}</strong><small>${esc(authors(manga))}</small>
          <small>版本 ${i + 1}${esc(id)}${edition ? ` · ${esc(edition)}` : ''}</small><b>${esc(siteLabel(source))}</b>`;
      },
        ({ source, manga }) => openChapters(context, source, manga));
    }
    async function check(item) {
      clear();
      const current = generation;
      scope.value = item.source.id;
      keyword.value = work.title;
      status(`正在向 ${siteLabel(item.source)} 核对这部作品…`);
      try {
        const { match, rows } = await checkWork(work, item, api, signal);
        if (signal.aborted || current !== generation) return;
        if (match) return openChapters(context, item.source, match);
        status(rows.length ? '有多个版本或证据不足，请点选同一作品。' : '没有找到这部作品，可尝试其他来源或修改书名。');
        showRows(rows.map(manga => ({ source: item.source, manga })));
      } catch {
        if (!signal.aborted && current === generation) status('此来源暂时无法核对，可改选下面的备用来源。', true);
      }
    }
    list($('#migration-priority'), choices, 'priority', item => `
      <strong>${esc(siteLabel(item.source))}</strong><small>${item.origin ? esc(`${originLabel(item.origin)} · ${item.reason}`) : '备用来源 · 查找这部漫画'}</small>`, check);
    keyword.oninput = scope.onchange = clear;
    keyword.onkeydown = (e) => { if (!e.isComposing && e.key === 'Enter') $('#migration-search').click(); };
    $('#migration-search').onclick = async () => {
      clear();
      const current = generation;
      const query = keyword.value.trim();
      if (!query) return status('请输入作品名');
      const selected = sources.filter((s) => !scope.value || s.id === scope.value);
      if (!selected.length) return status('请选择可用来源');
      status('正在搜索…');
      try {
        const report = await api.globalSearch({ generation: 0, query, source_ids: selected.map((s) => s.id) }, { signal, silent: true });
        if (signal.aborted || current !== generation) return;
        const rows = installedResults(report, selected);
        status(rows.length ? `找到 ${rows.length} 项，请点选同一作品。` : '没有可用结果，请修改搜索词或更换来源。');
        showRows(rows);
      } catch (err) {
        if (current === generation) status(err.message, true);
      }
    };
    // Only contact the source that was named on the button. A changed or
    // disabled choice must never fall through to a search of all sources.
    if (requested && mapped.pick?.source.id === requested) await check(mapped.pick);
    else if (requested) status('来源已变化，请重新选择。');
  });
}

function readChapters(source, manga, signal) {
  return api.getSourceChapters(source.id, manga.key, { signal, silent: true })
    .then(onlineChapters).catch(() => []);
}

async function readPages(source, manga, chapter, savedPage, signal, startPage = savedPage) {
  const pages = await loadOnlinePages(api, source.id, manga.key, chapter.key, signal);
  // 从头读也会保存进度。发现此版本不含原页时，先留在核对面板。
  if (savedPage >= pages.length) return { shortCount: pages.length };
  if (!pages[startPage]?.url?.trim?.() && !pages[startPage]?.base64_data?.trim?.()) throw new Error('对应页缺图，请换源或从首页阅读');
  return { pages };
}

export function startReader({ actions, work }, source, manga, chapters, index, startPage, pages, migrationChapter) {
  const chapter = chapters[index];
  const binding = work.binding;
  const resumesSavedPosition = migrationChapter && binding?.source_id === source.id
    && binding.manga_key === manga.key && migrationChapter.key === chapter.key
    && Number.isSafeInteger(migrationChapter.page) && migrationChapter.page === startPage
    && startPage >= 0 && startPage < pages.length
    && Number.isSafeInteger(migrationChapter.total) && migrationChapter.total === pages.length
    && (pages[startPage]?.index ?? startPage) === startPage
    && (migrationChapter.number ?? null) === (chapter.chapter_number ?? null)
    && (migrationChapter.volume ?? null) === (chapter.volume_number ?? null)
    && migrationChapter.has_position !== false;
  return actions.openReader({
    online: true, migrationId: work.id, migrationChapter,
    migrationBinding: binding ? { source_id: binding.source_id, manga_key: binding.manga_key } : null,
    migrationSavedPosition: resumesSavedPosition ? {
      source_id: binding.source_id, manga_key: binding.manga_key, chapter_key: chapter.key,
      page: startPage, total: pages.length, number: chapter.chapter_number ?? null,
      volume: chapter.volume_number ?? null, read: Boolean(migrationChapter.read), keep_position: false,
    } : null,
    sourceId: source.id, mangaKey: manga.key, chapterKey: chapter.key,
    title: manga.title, workId: `${source.id}:${manga.key}`, viewerHint: work.viewer || manga.viewer || '',
    migrationViewer: work.viewer || '',
    chapterTitle: chapter.title || onlineText(chapter), chapterNumber: chapter.chapter_number,
    chapterVolume: chapter.volume_number, chapters, chapterIndex: index, startPage, onlinePages: pages,
  }).catch((err) => showToast(err.message || '阅读器打开失败', 'error'));
}

function boundSource({ work, index }) {
  if (!work?.binding?.manga_key?.trim?.() || !index) return null;
  const matches = index.sources.filter(s => s.id === work.binding.source_id);
  if (matches.length !== 1 || matches[0].enabled !== true) return null;
  const [source] = matches;
  if (!source.id.startsWith('js:')) return source;
  // Installed scripts can change without changing any public source metadata.
  // An older service has no installation IDs, so keep manual review available.
  const instance = index.inventory.js_instances?.[source.id];
  return typeof instance === 'string' && instance.trim() ? { ...source, instance } : null;
}

function resumeInterrupted(signal) {
  return signal.aborted || document.querySelector('#modal-root .modal-backdrop:not(.is-closing), #reader-root:not([hidden])');
}

// Only the Home resume action can bypass chapter confirmation. Never search
// alternative sources or submit a position while preparing the reader.
export async function resumeMigrationWork(actions, id, signal) {
  if (resumeInterrupted(signal)) return;
  const initial = await readMigrationWork(id, signal);
  if (resumeInterrupted(signal)) return;
  const source = boundSource(initial);
  const { work } = initial;
  const target = source && savedPosition(work);
  if (!target) return openMigrationWork(actions, id, {}, initial);
  const manga = { key: work.binding.manga_key, title: work.title };
  const chapters = await readChapters(source, manga, signal);
  if (resumeInterrupted(signal)) return;
  const index = savedChapterIndex(chapters, target);
  let pages, shortCount, warning;
  if (index >= 0) {
    try {
      ({ pages, shortCount } = await readPages(source, manga, chapters[index], target.page, signal));
      if (pages && (pages.length !== target.total || (pages[target.page].index ?? target.page) !== target.page)) {
        warning = '这一话的页数或顺序有变化，请核对后再继续。';
      }
    } catch (err) { warning = err.message || '暂时无法加载，请重试。'; }
  }
  if (resumeInterrupted(signal)) return;
  // A source request may finish after a newer local read or a change of edition.
  const latest = await readMigrationWork(id, signal);
  if (resumeInterrupted(signal)) return;
  const current = boundSource(latest);
  if (!current || current.id !== source.id || current.instance !== source.instance
      || current.base_url !== source.base_url || current.version !== source.version
      || latest.work.binding.manga_key !== manga.key || !samePosition(target, savedPosition(latest.work))) {
    return openMigrationWork(actions, id, {}, latest);
  }
  const context = { actions, work: latest.work, target: latest.work.progress };
  if (index < 0 || shortCount || warning) return openChapters(context, current, manga, { chapters, index, shortCount, warning });
  startReader(context, current, manga, chapters, index, target.page, pages, context.target);
}

function openChapters(context, source, manga, review) {
  const { work, target } = context;
  sheet('核对章节', `
    <div class="migration-pair">${back('作品历史')}${button('migration-change', '换源 / 重选')}</div>
    <strong>${esc(manga.title)} · ${esc(source.name || source.id)}</strong>
    <article><small>保留的进度</small>${esc(progressText(target))}</article>
    ${feedback}<div id="migration-choice" class="migration"></div>
    <div id="migration-catalog" class="migration"></div>
  `, async ({ $, close, signal, status }) => {
    $('#migration-back').onclick = () => returnToWork(context);
    const retry = () => openSources(context, false, '', source.id);
    $('#migration-change').onclick = retry;
    status('正在读取在线目录…');
    const chapters = review?.chapters ?? await readChapters(source, manga, signal);
    if (signal.aborted) return;
    if (!chapters.length) {
      status('没有读到目录。原来的阅读进度已保留。', true);
      $('#migration-choice').innerHTML = button('migration-retry-chapters', '重试目录', true) + button('migration-alternate', '查看备用来源');
      $('#migration-retry-chapters').onclick = () => review ? openSources(context, true) : openChapters(context, source, manga);
      $('#migration-alternate').onclick = retry;
      return;
    }
    // 历史记录可能来自另一份备份，只有当前进度可借助绑定的章节键消歧。
    const sameBinding = work.binding?.source_id === source.id && work.binding?.manga_key === manga.key
      && target === work.progress;
    // An unmerged Aidoku backup retains the actual extension's chapter keys.
    // Never borrow them after a manual rebind, or across mixed-origin histories.
    const original = !work.binding && work.origins?.length === 1 && work.origins[0];
    const sameArchive = original?.format === 'Aidoku' && source.id === 'aidoku:' + original.source_id
      && manga.key === original.key;
    const suggested = review?.index ?? resumeIndex(chapters, target, sameBinding || sameArchive);
    const catalog = $('#migration-catalog');
    const choice = $('#migration-choice');
    catalog.innerHTML = `<input type="search" id="migration-chapter-query" placeholder="手选章节 · 搜索话号或标题" aria-label="搜索在线章节">
      <div class="migration-list" id="migration-chapters"></div>`;
    const query = $('#migration-chapter-query');
    // 只记本次核对中已确认的短版，手选同一话也不能绕过，换源后重新判断。
    const shortCounts = new Map();
    if (review?.shortCount) shortCounts.set(chapters[suggested].key, review.shortCount);
    let choiceGeneration = 0;
    const choose = (chapter) => {
      const generation = ++choiceGeneration;
      const index = chapters.indexOf(chapter);
      // 手选另一话时，不能把原话的页码、已读或书签带过去。
      const conflicting = target && ((target.number != null && chapter.chapter_number != null && target.number !== chapter.chapter_number)
        || (target.volume != null && chapter.volume_number != null && target.volume !== chapter.volume_number));
      const page = !conflicting && Number.isSafeInteger(target?.page) && target.page > 0 ? target.page : 0;
      const selected = `<strong>在线 · ${esc(editionText(chapter))}</strong>`;
      const load = async (action) => {
        if (choice.hidden || signal.aborted || generation !== choiceGeneration) return;
        catalog.hidden = choice.hidden = true;
        status(action === 'check' ? '正在核对这一话的页数…' : '正在读取本话页面…');
        try {
          const startPage = action === 'first' ? 0 : page;
          const { pages, shortCount } = await readPages(source, manga, chapter, page, signal, startPage);
          if (signal.aborted || generation !== choiceGeneration) return;
          if (shortCount || action === 'check') {
            if (shortCount) shortCounts.set(chapter.key, shortCount);
            else shortCounts.delete(chapter.key);
            catalog.hidden = choice.hidden = false;
            return choose(chapter);
          }
          close();
          return startReader(context, source, manga, chapters, index, startPage, pages,
            !conflicting && (action === 'resume' || index === suggested) ? target : null);
        } catch (err) {
          if (signal.aborted || generation !== choiceGeneration) return;
          status(action === 'check' ? '暂时无法核对原页，进度已保留。请重试或换源。' : err.message, true);
          catalog.hidden = choice.hidden = false;
        }
      };
      $('.modal-body').scrollTop = 0;
      const count = shortCounts.get(chapter.key);
      if (count && page >= count) {
        status(`此版本仅 ${count} 页，原第 ${page + 1} 页进度已保留。可返回作品历史或换源。`, true);
        choice.innerHTML = `${selected}${button('migration-check-pages', '重新核对页数')}`;
        $('#migration-check-pages').onclick = () => load('check');
        return;
      }
      status(conflicting ? '卷号或话号与原记录不同，将从本话首页开始。'
        : index === suggested ? '请核对卷号与话号，确认后续读。' : '已手选，请确认是否为同一话。');
      choice.innerHTML = `${selected}
        ${button('migration-read', page ? `从第 ${page + 1} 页续读` : '从第 1 页阅读', true)}
        ${page ? button('migration-first', '从本话第 1 页开始') : ''}
        <p>${store.incognito ? '无痕模式下不保存绑定和进度。' : '打开后保存来源绑定与阅读进度。'}</p>`;
      $('#migration-read').onclick = () => load('resume');
      if (page) $('#migration-first').onclick = () => load('first');
    };
    query.oninput = () => {
      const text = query.value.trim().toLowerCase();
      const rows = chapters.filter((ch) => onlineText(ch).toLowerCase().includes(text));
      list($('#migration-chapters'), rows, 'chapter', (ch) => esc(editionText(ch)), choose);
      if (!rows.length) $('#migration-chapters').textContent = '未找到章节';
    };
    query.oninput();
    if (suggested >= 0) choose(chapters[suggested]);
    else status(target ? '无法唯一核对卷号与话号，请手选对应章节。' : '请手选起读章节。');
    if (review?.warning) status(review.warning, true);
  });
}
