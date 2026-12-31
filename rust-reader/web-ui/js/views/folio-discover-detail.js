import { esc } from '../state.js';
import { iconHtml } from '../icons.js';
import { coverHtml } from './folio-discover.js';
import { serverResumeHtml } from './server-shelf.js';
import { groupOptions } from './reading-group.js';
import { chapterName, createCatalog, filterRows, isRead, nextUnread, PAGE_SIZE, taskLabels } from './folio-chapter-catalog.js';

export function mountDetailStyle() {
  if (typeof document === 'undefined' || !document.head || document.getElementById('fd-detail-style')) return;
  const link = document.createElement('link');
  link.id = 'fd-detail-style';
  link.rel = 'stylesheet';
  link.href = new URL('../../css/folio-discover-detail.css', import.meta.url).href;
  document.head.append(link);
}

export function editionPicker(candidates, active, counts) {
  return `<div class="fd-editions" role="group" aria-label="选择阅读来源">
    ${candidates.map((c, i) => `<button type="button" data-switch-candidate="${i}"
      aria-pressed="${active === i}" ${active === i ? 'disabled' : ''}>
      ${i === 0 && candidates.length > 1 ? '推荐 · ' : ''}${esc(c.source_name || c.source_id)}
      ${counts.has(i) ? ` · ${counts.get(i)} 章` : ''}</button>`).join('')}
  </div>`;
}

function chapterRow({ ch, idx }, states, last, catalog) {
  const name = esc(chapterName(ch, idx));
  const state = states[ch.key];
  const read = isRead(state);
  const status = taskLabels.get(catalog.tasks.get(ch.key));
  const current = ch.key === last;
  const page = (Number(state?.current_page) || 0) + 1;
  const progress = read ? '已读' : state && !state.explicitly_unread && (page > 1 || state.updated_at)
    ? `第 ${page}${state.page_count ? '/' + Number(state.page_count) : ''} 页` : '';
  const number = ch.title && ch.chapter_number != null && !String(ch.title).includes(String(ch.chapter_number))
    ? `第 ${ch.chapter_number} 话` : '';
  const meta = [number, current ? '上次阅读' : '', progress, status, ch.scanlator].filter(Boolean).join(' · ');
  const text = `<span>${name}${meta ? `<small>${esc(meta)}</small>` : ''}</span>`;
  if (catalog.selecting) {
    const selected = catalog.selected.has(ch.key);
    return `<li class="fd-row"><button data-fd-select="${idx}" aria-pressed="${selected}"
      ${status || catalog.busy ? 'disabled' : ''}>
      <span class="fd-choice" aria-hidden="true">${iconHtml('check', 'icon-sm')}</span>${text}</button></li>`;
  }
  const toggle = read ? '标为未读' : '标为已读';
  return `<li class="fd-row${current ? ' fd-current' : ''}">
    <button data-online-read-idx="${idx}">${text}</button>
    <button data-online-toggle-read="${esc(ch.key)}" data-is-read="${read ? 1 : 0}"
      aria-label="${toggle} ${name}" aria-pressed="${read}">${iconHtml(read ? 'check-circle' : 'check', 'icon-sm')}</button>
    <button data-online-dl-idx="${idx}" aria-label="${status || '下载'} ${name}" ${status || catalog.busy ? 'disabled' : ''}>
      ${iconHtml(status === '已下载' ? 'check-circle' : 'download', 'icon-sm')}</button>
  </li>`;
}

export function catalogHtml(rows, states, last, catalog, stateError, chapters) {
  const matches = filterRows(rows, states, catalog);
  const visible = matches.slice(0, catalog.limit);
  const remaining = matches.length - visible.length;
  const count = catalog.selected.size;
  const busy = catalog.busy ? 'disabled' : '';
  const nextCount = stateError || catalog.selecting ? 0 :
    nextUnread(chapters ?? rows.map(row => row.ch), last, states, catalog.tasks).length;
  return `<div class="fd-catalog-tools">
    <button data-fd-action="unread" aria-pressed="${catalog.unread}" ${stateError ? 'disabled' : ''}>未读</button>
    <button data-fd-action="downloaded" aria-pressed="${catalog.downloaded}">已下载</button>
    <button data-fd-action="selecting" aria-pressed="${catalog.selecting}" ${busy}>${catalog.selecting ? '取消选章' : '选章'}</button>
    ${catalog.selecting
      ? `<button data-fd-action="batch" class="fd-primary" ${count && !busy ? '' : 'disabled'}>下载所选 · ${count}</button>`
      : `<button id="online-dl-all" class="fd-primary" ${nextCount ? busy : 'disabled'}>
        ${stateError ? '进度不可用' : nextCount ? `下载后续未读 · ${nextCount} 话` : '后续暂无可下载章节'}</button>`}
  </div>
  ${catalog.stale ? '<p>下载状态未更新。<button data-fd-action="refresh">重试</button></p>' : ''}
  <small class="fd-catalog-count" role="status">${catalog.busy ? '正在加入队列…' : `显示 ${visible.length} / ${matches.length} 话`}</small>
  ${visible.length ? `<ol class="fd-chapters">${visible.map(item => chapterRow(item, states, last, catalog)).join('')}</ol>`
    : '<p class="fd-empty">没有匹配章节。<button data-fd-action="reset">清除筛选</button></p>'}
  ${remaining ? `<button class="fd-more" data-fd-action="more">再显示 ${Math.min(PAGE_SIZE, remaining)} 话 · 剩余 ${remaining}</button>` : ''}`;
}

export function bindCatalog({ body, chapters, orderedChapters, catalog, queue, current, states, last, stateError, reading = chapters }) {
  const search = body.querySelector('.fd-catalog-search');
  const host = body.querySelector('.fd-catalog');
  if (!host || !search) return () => {};
  function bindNext() {
    body.querySelector('#online-dl-all')?.addEventListener('click', () => {
      if (!stateError && !catalog.changing) return queue.submit(() => nextUnread(reading, last, states, catalog.tasks));
    });
  }
  function paint() {
    if (!current() || !host) return;
    host.innerHTML = catalogHtml(orderedChapters, states, last, catalog, stateError, reading);
    const select = body.querySelector('[data-fd-voice]');
    if (select) select.disabled = catalog.busy || catalog.changing;
    bindNext();
  }
  bindNext();
  search.addEventListener('input', () => {
    catalog.query = search.value;
    catalog.limit = PAGE_SIZE;
    paint();
  });
  host.onclick = async event => {
    const button = event.target.closest('[data-fd-action], [data-fd-select]');
    if (!button || button.disabled || catalog.changing || !current()) return;
    const { fdSelect, fdAction } = button.dataset;
    if (fdSelect != null) {
      const key = chapters[Number(fdSelect)].key;
      if (catalog.busy || catalog.tasks.has(key)) return;
      if (!catalog.selected.delete(key)) catalog.selected.add(key);
      for (const item of host.querySelectorAll('[data-fd-select]')) {
        if (chapters[item.dataset.fdSelect].key === key) {
          item.setAttribute('aria-pressed', String(catalog.selected.has(key)));
        }
      }
      const batch = host.querySelector('[data-fd-action="batch"]');
      batch.disabled = !catalog.selected.size;
      batch.textContent = `下载所选 · ${catalog.selected.size}`;
      return;
    } else if (fdAction === 'batch') {
      return queue.submit(() => reading.filter(ch => catalog.selected.has(ch.key)));
    } else if (fdAction === 'more') {
      const matches = filterRows(orderedChapters, states, catalog);
      const extra = matches.slice(catalog.limit, catalog.limit + PAGE_SIZE);
      host.querySelector('.fd-chapters').insertAdjacentHTML('beforeend',
        extra.map(item => chapterRow(item, states, last, catalog)).join(''));
      catalog.limit += extra.length;
      const remaining = matches.length - catalog.limit;
      host.querySelector('.fd-catalog-count').textContent = `显示 ${catalog.limit} / ${matches.length} 话`;
      if (remaining) button.textContent = `再显示 ${Math.min(PAGE_SIZE, remaining)} 话 · 剩余 ${remaining}`;
      else button.remove();
      return;
    } else if (fdAction === 'selecting') {
      catalog.selecting = !catalog.selecting;
      catalog.selected.clear();
    } else if (fdAction === 'reset') {
      catalog.query = search.value = '';
      catalog.unread = catalog.downloaded = false;
      catalog.limit = PAGE_SIZE;
    } else if (fdAction === 'unread' || fdAction === 'downloaded') {
      catalog[fdAction] = !catalog[fdAction];
      catalog.limit = PAGE_SIZE;
      if (fdAction === 'downloaded' && catalog.downloaded && !catalog.busy) {
        paint();
        await queue.refresh();
      }
    } else if (fdAction === 'refresh' && !catalog.busy) {
      await queue.refresh();
    }
    paint();
  };
  return paint;
}

function voicePicker(chapters, catalog) {
  const selected = catalog.group?.name;
  const groups = groupOptions(chapters, selected);
  if (!groups.length) return '';
  const active = groups.find(g => g.name === selected);
  const title = active ? active.name : '全部译组';
  const count = active ? active.count : chapters.length;
  return `<label class="fd-voices">
    <span>连读译组</span>
    <span class="fd-voice-choice">
    <span aria-hidden="true">${esc(title)} <span>· ${count ? count+' 话' : '暂无章节'}</span></span>
    ${iconHtml('chevron-down','icon-sm')}
    <select aria-label="连读译组" data-fd-voice ${catalog.busy || catalog.changing ? 'disabled' : ''}>
      <option value="">全部译组 · ${chapters.length} 话</option>
      ${groups.map(({name,count})=>`<option value="${esc(name)}" ${name===selected?'selected':''} ${count?'':'disabled'}>${esc(name)} · ${count ? count+' 话' : '暂无章节'}</option>`).join('')}
    </select>
    </span>
  </label>`;
}

export function workHtml({ cur, manga, authors, tags, picker, inLibrary, orderedChapters,
  reverseList, resumeTarget, savedWork, chapterStates, detailError, stateError, pinned, chapters, serverTarget,
  serverUnavailable, catalog = createCatalog(), reading = chapters, groupLast = savedWork?.last_chapter_key }) {
  const count = orderedChapters.length;
  const target = resumeTarget;
  const label = { resume: '继续阅读', next: '阅读下一话', reread: '重新阅读' }[target?.mode] || '开始阅读';
  const location = target ? chapterName(target.chapter, target.index) +
    (target.startPage > 0 || (serverTarget && target.mode === 'resume') ? ` · 第 ${target.startPage + 1} 页` : '') : '';
  return `<section class="fd-intro">
    ${coverHtml(cur.source_id, manga)}
    <div><h2>${esc(manga.title)}</h2>
      <p>${esc([authors, ({ ongoing:'连载中', completed:'已完结', hiatus:'休刊中', cancelled:'已停载' })[manga.status]].filter(Boolean).join(' · '))}</p>
      <small>${esc(tags.slice(0, 4).join(' / '))}</small>
    </div>
    <div class="fd-actions">
      ${count ? `<button id="online-read-first" class="fd-primary">
        ${serverTarget && target?.mode === 'resume' ? '本机继续阅读' : label}<span>${esc(location)}</span></button>` : ''}
      <button id="online-toggle-shelf" aria-pressed="${inLibrary}" ${stateError ? 'disabled' : ''}>
        ${iconHtml(inLibrary ? 'heart-fill' : 'heart', 'icon-sm')} ${inLibrary ? '已收藏' : '收藏'}</button>
    </div>
  </section>
  ${serverResumeHtml(serverTarget, serverUnavailable)}
  ${stateError ? '<p role="alert">无法读取收藏和阅读进度。<button id="fd-state-retry">重试</button></p>' : ''}
  ${detailError ? '<p>详情暂不可用，显示搜索摘要。</p>' : ''}
  ${manga.description ? `<details><summary>作品简介</summary><p>${esc(manga.description)}</p></details>` : ''}
  <div class="fd-line"><h3>阅读来源</h3>
    <button id="fd-pin" aria-pressed="${pinned}">${pinned ? '取消首选' : '设为首选'}</button>
  </div>${picker}
  <div class="fd-line"><h3>章节 · ${count}</h3><div>
    ${count > 1 ? `<button id="online-sort-chapters">${reverseList ? '恢复原序' : '反转顺序'}</button>` : ''}
  </div></div>
    ${voicePicker(chapters || [], catalog)}
    ${count ? `<input class="fd-catalog-search" type="search" placeholder="搜索章节号或名称"
    aria-label="搜索章节号或名称" value="${esc(catalog.query)}" autocomplete="off">
      <div class="fd-catalog">${catalogHtml(orderedChapters, chapterStates, groupLast, catalog, stateError, reading)}</div>`
      : catalog.group ? '<p role="status">这个译组暂时没有章节，请选择其他译组。</p>' : '<p>这个来源暂未提供章节。</p>'}`;
}
