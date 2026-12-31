import { api } from '../api.js';
import { sourceReadingSheet } from './source-reading.js';
import { serverDoors, serverLabels, openServerShelf } from './server-shelf.js';
import { filterRequest, typedFilters } from './source-filter-sheet.js';
import { findBarHtml, findOnPage } from './catalog-find.js';
import { esc, ecosystemLabel, showToast, navigate } from '../state.js';
import { installPublicComic } from './source-directory.js';
import { iconHtml } from '../icons.js';

export const classicDiscover = () => new URLSearchParams(globalThis.location?.search).get('classic') === '1';

export function mountDiscoverStyle() {
  if (typeof document === 'undefined' || !document.head || document.getElementById('folio-discover-style')) return;
  const link = document.createElement('link');
  link.id = 'folio-discover-style';
  link.rel = 'stylesheet';
  link.href = new URL('../../css/folio-discover.css', import.meta.url).href;
  document.head.append(link);
}

export function coverHtml(source, manga) {
  const url = manga.cover_url && api.proxyImageUrl(source, manga.cover_url);
  return `<span class="fd-cover"><span>${esc(manga.title)}</span>${url
    ? `<img loading="lazy" alt="" src="${esc(url)}" onerror="this.hidden=true">` : ''}</span>`;
}

function sourceLabel(source, index) {
  const name = String(source.name || '').trim();
  return name && !/(?:\/\/|@|[?=]|::|localhost|\b(?:\d{1,3}\.){3}\d|[\w-]+\.[a-z]{2,}\b)/i.test(name)
    ? name : index == null ? '漫画来源' : `来源 ${index + 1}`;
}

function language(source) {
  const code = String(source.lang || '').trim().toLowerCase().replaceAll('_', '-');
  if (/^zh-(hans|cn|sg)\b/.test(code)) return '简体中文';
  if (/^zh-(hant|tw|hk|mo)\b/.test(code)) return '繁体中文';
  const base = code.split('-')[0];
  const labels = { zh: '中文', ja: '日语', jp: '日语', en: '英语', ko: '韩语', fr: '法语',
    es: '西班牙语', multi: '多语言', all: '多语言', und: '未标注', other: '其他' };
  return Object.hasOwn(labels, base) ? labels[base] : /^[a-z]{2,3}$/.test(code) ? code.toUpperCase() : '未标注';
}

export function resultsHtml(groups, singleSource = false) {
  return groups.map(({ title, candidates }, i) => {
    const first = candidates[0];
    const authors = first.manga.authors;
    const byline = singleSource && Array.isArray(authors) ? authors.filter(Boolean).join(' / ') : '';
    return `<button type="button" class="fd-book" data-work="${i}">
      ${coverHtml(first.source_id, first.manga)}
      <strong>${esc(title || first.manga.title)}</strong>
      <small>${esc([byline || sourceLabel({ name: first.source_name }), candidates.length > 1 ? candidates.length+' 个版本' : ''].filter(Boolean).join(' · '))}</small>
    </button>`;
  }).join('');
}

// Ignore late updates even from adapters that do not support AbortSignal.
export function requestSlot() {
  let active;
  return () => {
    active?.abort();
    active = new AbortController();
    return active.signal;
  };
}

let lastSearch;
let dispose;
export async function renderFolioDiscover(container, deps) {
  mountDiscoverStyle();
  dispose?.();
  const begin = requestSlot();
  container.innerHTML = '<section class="fd" aria-label="发现"><p role="status">正在读取来源…</p></section>';
  const currentRoot = () => container.firstElementChild || container.querySelector('.fd');
  const root = currentRoot();
  const valid = signal => !signal.aborted && currentRoot() === root;
  const initial = begin();
  let unavailable = false;
  if (deps.refresh) {
    try { await deps.refresh(); } catch { unavailable = true; }
  }
  if (!valid(initial)) return;
  const servers = serverLabels(deps.servers?.() || [], sourceLabel);
  const installed = deps.sources().map(source => {
    if (source.ecosystem !== 'suwayomi_mihon') return source;
    const host = servers.find(server => server.id === source.server_id);
    const local = source.id === 'mihon:' + source.server_id + ':0';
    const label = local ? '服务器本地漫画' : sourceLabel(source);
    return { ...source, name: host && servers.length > 1 ? host.label + ' · ' + label : label };
  });
  const sources = [...new Map(installed.filter(s => s.id && s.enabled !== false).map(s => [s.id, s])).values()];
  const signature = JSON.stringify(sources.map(s => [s.id, s.name, s.lang]));
  if (lastSearch?.signature !== signature) lastSearch = null;
  let single, groups = [], listings, specs, filters, listing, page, term, sheet;
  let filterLoad, catalog;
  const observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver(() => {
    if (currentRoot() !== root) teardown();
  });
  function teardown() {
    observer?.disconnect();
    filterLoad?.abort();
    begin();
  }
  observer?.observe(container, { childList: true });
  dispose = teardown;
  const get = selector => root.querySelector(selector);
  const action = (name, label, css = '') => `<button type="button" class="${css}" data-fd="${name}">${label}</button>`;

  const labels = new Map(sources.map((s, i) => [s.id, sourceLabel(s, i)]));
  const languages = [...new Set(sources.map(language))];
  let lang = lastSearch?.lang || '';
  let selected = new Set(lastSearch?.selected || sources.map(s => s.id));
  const matches = s => !lang || language(s) === lang;
  const scoped = () => sources.filter(s => matches(s) && selected.has(s.id));
  let session, searchSignal;

  function scopeHtml() {
    if (single || !sources.length) return '';
    return `<details class="fd-scope">
      <summary></summary>
      <div class="fd-scope-bar">
        <select aria-label="来源语言" class="fd-language">
          <option value="">全部语言</option>
          ${languages.map(l => `<option ${l === lang ? 'selected' : ''}>${esc(l)}</option>`).join('')}
        </select>
        ${action('all', '全选')}${action('none', '取消全选')}
      </div>
      <div class="fd-choices"></div>
    </details>`;
  }

  function updateScope(rebuild = true) {
    const count = scoped().length;
    get('.fd-scope summary').textContent = `搜索范围 · ${lang || '全部语言'} · ${count} 个来源`;
    get('.fd-search button').disabled = !count;
    if (rebuild) get('.fd-choices').innerHTML = sources.map((s, i) => matches(s) ?
      `<label><input type="checkbox" data-choice="${i}" ${selected.has(s.id) ? 'checked' : ''}>
        <span>${esc(sourceLabel(s, i))}</span><small>${esc(language(s))}</small></label>` : '').join('');
  }

  function changeScope(rebuild) {
    begin();
    lastSearch = session = null;
    term = '';
    updateScope(rebuild);
    get('.fd-report').hidden = true;
    show([], scoped().length ? '点击搜索，按新范围查找。' : '请至少选择一个来源。');
  }

  root.onchange = ({ target }) => {
    if (single) return;
    if (target === get('.fd-language')) {
      lang = target.value;
      changeScope(true);
    } else if (target.dataset.choice != null) {
      const id = sources[target.dataset.choice].id;
      if (target.checked) selected.add(id);
      else selected.delete(id);
      changeScope(false);
    }
  };

  function reconnectPrompt() {
    const target = deps.reconnect;
    if (!target?.id || single) return '';
    const index = installed.findIndex(s => s.id === target.id);
    const disabled = installed[index]?.enabled === false;
    const ready = !unavailable && index >= 0 && !disabled;
    const message = unavailable ? '未能读取来源列表' : ready ? '来源已接入，可以回到书架续读'
      : disabled ? '启用原来的来源即可续读' : '安装相同来源后，可从上次的位置续读';
    const button = unavailable ? action('refresh', '重试', 'fd-primary')
      : ready ? action('shelf', '回到书架', 'fd-primary')
      : disabled ? `<button class="fd-primary" data-toggle="${index}">启用来源</button>`
      : action('manage', '添加来源', 'fd-primary');
    return `<section class="fd-reconnect">
      <div><h2>${esc(target.title)}</h2><p>${message}</p><small>${esc(target.id)}</small></div>
      ${button}</section>`;
  }

  function shell(query) {
    root.innerHTML = `<header class="fd-line">
      ${single ? action('back', '返回发现') : '<h1>发现</h1>'}
      <div>${action('settings', '源设置')}${deps.reconnect?.id && !single ? '' : action('manage', '添加来源')}</div>
    </header>
    ${reconnectPrompt()}
    <section class="fd-settings" hidden>
      <div class="fd-line"><h2>管理来源</h2>${action('network', '来源排序与网络')}</div>
      ${installed.map((s, i) => `<div class="fd-line"><span>${esc(sourceLabel(s, i))}</span><div>
        <button data-toggle="${i}" aria-pressed="${s.enabled !== false}">${s.enabled === false ? '启用' : '停用'}</button>
        <button data-remove="${i}">移除</button></div></div>`).join('')}
    </section>
    ${single ? `<div class="fd-line"><h2>${esc(sourceLabel(single, sources.indexOf(single)))} · ${esc(language(single))}</h2>
      ${single.id.startsWith('aidoku:') ? '<button type="button" data-fd="reading-options" hidden>阅读偏好</button>' : ''}
      </div>` : ''}
    <form role="search" class="fd-search">
      ${iconHtml('search', 'icon-sm')}
      <input id="${single ? 'single-source-search' : 'global-search-input'}" type="search" autocomplete="off"
        aria-label="搜索漫画或作者" placeholder="${single ? '在这个来源中搜索' : '搜索漫画或作者'}" value="${esc(query)}">
      <button type="submit" class="fd-primary" ${single ? '' : 'data-action="run-global-search"'} ${sources.length ? '' : 'disabled'}>搜索</button>
    </form>
    ${scopeHtml()}
      <div class="fd-tools"></div>
    <div class="fd-line fd-result-line"><p class="fd-status" role="status"></p><div class="fd-options"></div></div>
    ${single ? findBarHtml() : ''}
    ${single ? '' : '<details class="fd-report" hidden><summary></summary><div class="fd-outcomes"></div></details>'}
      <div class="fd-books"></div><div class="fd-pager"></div>
    ${single ? '' : serverDoors(servers)}
    ${single ? '' : sources.length ? `<section class="fd-directory">
      <h2>按来源浏览</h2><div>${sources.map((s, i) => `<button data-source="${i}">
      <span>${esc(sourceLabel(s, i))}<small class="fd-source-meta">${esc(language(s))} · ${esc(ecosystemLabel(s.ecosystem))}</small></span>
      <span aria-hidden="true">›</span></button>`).join('')}</div></section>`
      : deps.reconnect?.id ? '' : `<section class="discover-empty">
        <h2>${unavailable ? '无法读取来源' : installed.length ? '还没有启用的来源' : '从第一部漫画开始'}</h2>
        <p>${installed.length ? '在源设置中启用已有来源，或添加新的漫画来源。' : '试读简体中文版《小辣椒与萝卜头》，或接入常用漫画源。'}</p>
        <div class="fd-actions">
          ${unavailable ? action('refresh', '重新加载') : ''}
          ${installed.length ? action('settings', '启用来源') : ''}
          <button class="fd-primary" data-fd="sample-cn" data-action="quick-add-sample">一键添加试读漫画</button>
          <button data-fd="manage" data-action="manage-sources">添加漫画来源</button>
        </div>
      </section>`}`;
    const input = get('input');
    if (!single && sources.length) updateScope();
    let composing = false;
    input.oncompositionstart = () => { composing = true; };
    input.oncompositionend = () => { composing = false; };
    input.oninput = () => {
      if (!composing && !input.value && !single) home(true);
    };
    get('form').onsubmit = e => {
      e.preventDefault();
      if (composing || (!single && !scoped().length) || input.disabled) return;
      term = input.value.trim();
      if (single) browse(1);
      else if (term) search(term);
      else home(true);
    };
  }

  function show(items, status, options = '') {
    get('.fd-books').hidden = false;
    if (groups !== items) get('.fd-books').innerHTML = resultsHtml(items, Boolean(single));
    groups = items;
    get('.fd-status').textContent = status;
    get('.fd-options').innerHTML = options;
    get('.fd-pager').innerHTML = '';
  }

  function home(clear = false) {
    root.onclick = onDiscoverClick;
    searchSignal = begin();
    filterLoad?.abort();
    catalog = null;
    single = null;
    if (clear) lastSearch = null;
    session = lastSearch?.session;
    term = lastSearch?.query || '';
    shell(term);
    if (session) renderSearch(session.snapshot());
    else show([], !sources.length ? '' : scoped().length ? '同一作品的版本放在一起。' : '请至少选择一个来源。');
    if (clear) get('input').focus();
  }

  function renderSearch({ groups: items, rows, done, total, failed }) {
    const status = [items.length ? `${items.length} 部作品` : done < total ? '正在搜索' :
      failed === total ? '来源暂不可用' : '没有找到作品', `${done}/${total} 个来源`,
      failed ? `${failed} 个失败` : ''].filter(Boolean).join(' · ');
    const options = (failed ? action('retry', failed > 1 ? '重试失败源' : '重试') : '') + action('clear', '清空');
    show(items, status, options);
    get('.fd-report').hidden = false;
    get('.fd-report summary').textContent = `来源耗时 · ${done - failed} 个成功${failed ? ' · 查看失败原因' : ''}`;
    get('.fd-outcomes').innerHTML = rows.map((row, i) => {
      const name = esc(labels.get(row.id));
      const result = row.pending ? '搜索中…' : `${row.error || row.entries.length + ' 条'} · ${row.elapsed} ms`;
      return `<div class="fd-outcome"><span>${name}</span><small>${result}</small>
        ${row.error ? `<button type="button" data-retry-source="${i}" aria-label="重试 ${name}">重试</button>` : ''}</div>`;
    }).join('');
    if (done === total) lastSearch = { query: term, session, signature, selected: [...selected], lang };
  }

  async function search(query, retry = false, index) {
    const active = scoped();
    if (!active.length) return;
    if (!retry) searchSignal = begin();
    const signal = searchSignal;
    lastSearch = null;
    if (!retry) {
      session = null;
      get('.fd-scope').open = false;
      get('.fd-report').hidden = true;
      get('.fd-report').open = false;
      show([], '正在搜索…', action('clear', '清空'));
    }
    try {
      if (!retry) {
        const { createSearch } = await import('./folio-search.js');
        if (!valid(signal)) return;
        session = createSearch(query, active);
      }
      await session.run({ signal, retry, index, onUpdate(state) {
        if (valid(signal)) renderSearch(state);
      } });
    } catch {
      if (valid(signal)) show(groups, '搜索未完成', action('retry', '重试') + action('clear', '清空'));
    }
  }

  async function enter(source) {
    const signal = begin();
    catalog = null;
    single = source;
    filters = {};
    listings = specs = [];
    sheet = undefined;
    listing = null;
    term = '';
    shell('');
    show([], '正在读取目录…');
    const options=get('[data-fd="reading-options"]');
    if(options)api.getReadingOptions(source.id).then(result=>{
      if(options.isConnected && result.source_id===source.id && result.fields?.length)options.hidden=false;
    }).catch(()=>{ if(options.isConnected)options.hidden=false; });
    loadFilters(source);
    const ls = await api.getSourceListings(source.id, {signal}).catch(() => []);
    if (!valid(signal)) return;
    listings = ls?.listings || (Array.isArray(ls) ? ls : []);
    listing = listings[0]?.id;
    return browse(1);
  }

  async function loadFilters(source) {
    filterLoad?.abort();
    filterLoad = new AbortController();
    const {signal} = filterLoad;
    sheet = undefined;
    drawTools();
    const fs = await api.getSourceFilters(source.id, {signal}).catch(() => null);
    if (!valid(signal) || single !== source) return;
    sheet = fs ?? null;
    specs = fs?.filters || (Array.isArray(fs) ? fs : []);
    drawTools();
  }

  function drawTools() {
    const params = filterRequest(sheet, filters, term, listing);
    const count = Object.keys(filters).length;
    const paused = term && sheet?.hides_while_searching;
    const button = sheet === undefined ? '<button type="button" disabled>加载筛选…</button>'
      : sheet === null ? action('retry-filters', '重试筛选')
      : (sheet.controls?.length ?? specs.length) ? paused
        ? action('filter-only', '清空搜索再筛选')
        : action('filters', count ? '筛选 · ' + count : '筛选', count ? 'fd-primary' : '') : '';
    get('.fd-tools').innerHTML = listings.map((l, i) =>
      `<button data-listing="${i}" aria-pressed="${params.listing_id === l.id}">${esc(l.name || l.title || l.id)}</button>`
    ).join('') + button + (count && !paused ? action('clear-filters','清除筛选') : '');
  }

  function showCatalog() {
    const { items, prompt, hasNext } = catalog;
    show(items, prompt + (items.length ? `第 ${page} 页 · ${items.length} 部` : '没有符合条件的作品'),
      items.length ? action('find-page', '本页查找') : '');
    get('.fd-pager').innerHTML = (page > 1 ? action('prev', '上一页') : '') + (hasNext ? action('next', '下一页') : '');
  }

  function sameServer() {
    if (single?.ecosystem !== 'suwayomi_mihon' || !single.server_id ||
        !single.id.startsWith('mihon:' + single.server_id + ':')) return;
    const matches = servers.filter(s => s.id === single.server_id);
    if (matches.length === 1) return matches[0];
  }

  // Keep one successful page mounted while a text search is in flight.
  // A change of filters/listing cannot revive results from the previous scope.
  function browseNotice(message, options = '', findQuery) {
    if (catalog) {
      options += `<button type="button" data-fd="find-page"${findQuery === undefined ? '' : ` data-find-query="${esc(findQuery)}"`}>回到第 ${catalog.page} 页查找</button>`;
      show(catalog.items, message, options);
      get('.fd-books').hidden = true;
    } else show([], message, options);
  }

  async function browse(next) {
    const signal = begin();
    page = next;
    if (!term || catalog?.filters !== filters || catalog?.listing !== listing) catalog = null;
    const params = filterRequest(sheet, filters, term, listing);
    const paused = term && sheet?.hides_while_searching;
    const count = Object.keys(filters).length;
    drawTools();
    browseNotice(term ? '正在搜索来源…' : '正在加载…');
    try {
      const data = await api.browseSource(single.id, { ...params, page }, { silent:true, signal });
      if (!valid(signal)) return;
      const items = (data.entries || []).map(manga => ({ title: manga.title,
        candidates: [{ source_id: single.id, source_name: sourceLabel(single), manga }] }));
      const prompt = paused && count ? '文字搜索时已暂停筛选 · ' : '';
      if (term && !items.length) {
        browseNotice(prompt + '来源搜索没有找到作品。', '', term);
        return;
      }
      catalog = { items, prompt, page, term, filters, listing, hasNext: data.has_next_page };
      showCatalog();
      if (!items.length) catalog = null;
    } catch (error) {
      if (!valid(signal)) return;
      const challenge = /cloudflare|challenge_required|captcha/i.test(error?.message || '');
      const message = challenge ? '此来源需要网页验证。' : /缺少标识/.test(error?.message || '')
        ? '来源返回的作品缺少标识，请重试。' : term ? '来源搜索失败。' : '加载失败，请重试。';
      const host = sameServer();
      const shelf = host && term.length <= 200
        ? action('find-shelf', term ? `在「${esc(host.label)}」的收藏中查找` : `打开「${esc(host.label)}」的收藏`) : '';
      browseNotice(message, (challenge ? action('verify', '网页验证') : '') + action('reload', '重试') + shelf);
    }
  }

  const onDiscoverClick = e => {
    const b = e.target.closest('button');
    if (!b) return;
    const { fd, source, work, listing: index } = b.dataset;
    if (b.dataset.retrySource != null && session) return search(term, true, Number(b.dataset.retrySource));
    if (b.dataset.shelf != null || fd === 'find-shelf') {
      const server = fd === 'find-shelf' ? sameServer() : servers[b.dataset.shelf];
      if (!server) return;
      const initialQuery = fd === 'find-shelf' ? get('input').value.trim() : '';
      if (initialQuery.length > 200) {
        get('.fd-status').textContent = '搜索服务器收藏时，请将关键词缩短到 200 个字符以内。';
        return;
      }
      filterLoad?.abort();
      catalog = null;
      return openServerShelf(root,server,{
        initialQuery,
        begin,valid,detail:deps.detail,home,cover:coverHtml,
        manage:()=>deps.manage(()=>{ if(currentRoot()===root) deps.reload(); }),
      });
    }
    if (source != null) return enter(sources[source]);
    if (work != null) {
      if (get('.fd-books').hidden || b.hidden || !groups[work]) return;
      const [first, ...rest] = groups[work].candidates;
      return deps.detail(first.source_id, first.manga, { primaryMeta: first, backupCandidates: rest });
    }
    if (index != null) {
      listing = listings[index].id;
      if (sheet?.controls) filters = {};
      get('input').value = term = '';
      return browse(1);
    }
    const updated = () => {
      lastSearch = null;
      if (currentRoot() === root) deps.reload();
    };
    if (b.dataset.toggle != null || b.dataset.remove != null) {
      const removing = b.dataset.remove != null;
      const item = installed[b.dataset.toggle ?? b.dataset.remove];
      if (removing && !window.confirm(`确认移除漫画源「${sourceLabel(item, Number(b.dataset.remove))}」？本地已下载漫画不受影响。`)) return;
      b.disabled = true;
      const change = removing ? api.removeSource(item.id) : api.toggleSource(item.id, item.enabled === false);
      return change.then(updated).catch(() => {
        b.disabled = false;
        showToast('未能更新来源，请重试', 'error');
      });
    }
    switch (fd) {
      case 'find-page': {
        if (!catalog) return;
        const input = get('input');
        const initial = b.dataset.findQuery ?? ((get('.fd-books').hidden || input.value.trim() !== term) ? input.value.trim() : '');
        begin();
        page = catalog.page;
        filters = catalog.filters;
        listing = catalog.listing;
        input.value = term = catalog.term;
        drawTools();
        showCatalog();
        return findOnPage(root, catalog, initial);
      }
      case 'reading-options': {
        const target=single;
        b.disabled=true;
        return api.getReadingOptions(target.id).then(schema=>{
          if(!b.isConnected || single!==target)return;
          if(!schema.fields?.length)return showToast('这个来源没有可调整的阅读选项');
          sourceReadingSheet(target,schema,()=>{
            if(currentRoot()===root && single===target && b.isConnected){
              lastSearch=null;
              enter(target);
            }
          });
        }).catch(()=>showToast('无法读取来源偏好，请重试','error'))
          .finally(()=>{b.disabled=false;});
      }
      case 'shelf': return navigate('home');
      case 'sample-cn':
      case 'sample': {
        const key = fd === 'sample-cn' ? 'peppercarrot-zh' : 'peppercarrot';
        b.disabled = true;
        return installPublicComic(key, api).then(name => {
          showToast(`已添加试读漫画 ${name}`, 'success');
          lastSearch = null;
          if (currentRoot() === root) return deps.reload('js:live.' + key);
        }).catch(error => {
          b.disabled = false;
          showToast(error.message || '添加试读漫画失败，请重试', 'error');
        });
      }
      case 'manage': return deps.manage(updated);
      case 'settings': {
        const panel = get('.fd-settings');
        panel.hidden = !panel.hidden;
        b.setAttribute('aria-expanded', String(!panel.hidden));
        return;
      }
      case 'network': return deps.settings({ onUpdated: () => {
        if (currentRoot() !== root) return;
        lastSearch = null;
        if (!single && term) search(term);
      } });
      case 'refresh': return updated();
      case 'back': return home();
      case 'clear': return home(true);
      case 'all':
      case 'none':
        for (const s of sources.filter(matches)) {
          if (fd === 'all') selected.add(s.id);
          else selected.delete(s.id);
        }
        return changeScope(true);
      case 'retry': return search(term, Boolean(session));
      case 'reload': return browse(page);
      case 'prev': return browse(page - 1);
      case 'next': return browse(page + 1);
      case 'verify': {
        const source = single;
        return deps.verify({ kind: 'cloudflare', action_url: source.base_url || '' }, source.id, () => {
          if (b.isConnected && currentRoot() === root && single === source) return browse(page);
        });
      }
      case 'retry-filters': return loadFilters(single);
      case 'clear-filters': filters = {}; return browse(1);
      case 'filter-only':
      case 'filters': {
        const source = single;
        const apply = (next, reset = false) => {
          if (single !== source || currentRoot() !== root) return;
          if (reset || fd === 'filter-only') get('input').value = term = '';
          filters = next;
          browse(1);
        };
        return sheet?.controls ? typedFilters(sheet, filters, apply) : deps.filters(specs, filters, apply);
      }
    }
  };
  home();
  const sample = sources.find(s => s.id === deps.openSample);
  if (sample) return enter(sample);
  if (deps.initialQuery?.trim() && sources.length) {
    get('input').value = term = deps.initialQuery.trim();
    await search(term);
  }
}
