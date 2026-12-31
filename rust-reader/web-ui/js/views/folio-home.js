import { api } from '../api.js';
import { positionNotice, comparePositions } from './position-choice.js';
import { withChapterAliases, offlineOrder, chapterCaption } from './folio-offline.js';
import { openDownloaded } from './folio-downloaded.js';
import { bridge } from '../bridge.js';
import { iconHtml } from '../icons.js';
import { store, navigate, esc, showToast } from '../state.js';
import { loadLibraryShelves, watchLibraryRefresh } from './library-data.js';
import { getVaultBookIds } from './library-vault.js';
import { isBookReading, isBookCompleted, shelfPercent } from './library-resume.js?sumi=3';
import { shelfHabit } from './shelf-habit.js';
import { shelfView, selectBooks, shelfTools, syncShelfTools } from './folio-shelf-filter.js';
import { isOnlineShelfBook, mergeUnifiedShelfBooks, resumeOnlineWork } from './online-shelf.js';
import { openMigrationLibrary, openMigrationWork, progressText, resumeMigrationWork } from './migration.js';

function edition(row) {
  const manga = row?.manga_id || row?.manga_key;
  return row?.source_id && manga ? JSON.stringify([row.source_id, manga]) : null;
}

function homeBooks({ localBooks, onlineWorks }, tasks) {
  const vault = getVaultBookIds();
  const visible = mergeUnifiedShelfBooks(withChapterAliases(localBooks,tasks), onlineWorks, { sort: 'recent' })
    .filter(book => !book.removed && !book.deleted_at && !book.offline_private && !vault.has(String(book.id)));
  const hidden = new Set();
  for (const work of onlineWorks) {
    const key = work.links?.stable_key || work.work_key || `${work.source_id}::${work.manga_key}`;
    if (vault.has('online::' + key)) {
      for (const row of [work, ...(work.links?.editions || [])]) {
        if (edition(row)) hidden.add(edition(row));
      }
    }
  }
  const owners = new Map();
  const downloads = new Map();
  for (const task of tasks) {
    if (task?.status === 'completed' && task.book_id && task.chapter_key && edition(task)) {
      downloads.set(String(task.book_id), task);
    }
  }
  for (const book of visible) {
    if (!isOnlineShelfBook(book)) continue;
    book.offline = [];
    book.unavailable = [];
    for (const row of [book, ...(book.online_work.links?.editions || [])]) {
      if (edition(row)) owners.set(edition(row), book);
    }
  }
  // A primary chapter and its aliases share the same private media boundary.
  const protectedIds = new Set(visible.filter(book => hidden.has(edition(book.chapter_link?.metadata)))
    .map(book => book.id));
  const attached = new Set();
  for (const book of visible) {
    if (isOnlineShelfBook(book) || protectedIds.has(book.id)) continue;
    const link = book.chapter_link;
    const meta = link?.metadata || link;
    const record = edition(meta) && (!link.book_id || String(link.book_id) === String(book.id))
      ? meta : !Array.isArray(book.chapter_aliases) && downloads.get(String(book.id));
    if (hidden.has(edition(record))) { protectedIds.add(book.id); continue; }
    const owner = owners.get(edition(record));
    const key = record?.chapter_id || record?.chapter_key;
    if (!owner || !key) continue;
    const source = record.source_id, manga = record.manga_id || record.manga_key;
    const info = owner.online_work.links?.editions?.find(e => edition(e) === edition(record));
    const sourceName = info?.source_name || (owner.source_id === source ? owner.source_name : '') || source;
    const target = book.offline_available === false || book.page_count === 0 ? owner.unavailable : owner.offline;
    target.push({ book, source, manga, sourceName, edition:edition(record), key,
      title:record.chapter_title || book.title || '本地章节',
      chapter_number:record.chapter_number, volume_number:record.volume_number });
    attached.add(book.id);
  }
  for (const owner of new Set(owners.values())) {
    const current = edition(owner);
    owner.offline = owner.offline.filter(row => !protectedIds.has(row.book.id));
    owner.unavailable = owner.unavailable.filter(row => !protectedIds.has(row.book.id));
    owner.offline.sort((a,b)=>Number(b.edition === current) - Number(a.edition === current)
      || a.edition.localeCompare(b.edition) || offlineOrder(a,b));
  }
  return visible.filter(book => isOnlineShelfBook(book) ||
    (!book.sharedChapter && !attached.has(book.id) && !protectedIds.has(book.id)));
}

function offlineControl(book, title) {
  const chapters = book.offline;
  const count = book.unavailable?.length;
  const retry = count ? `<div class="folio-offline"><button type="button" data-action="retry"
    aria-label="重新检查 ${title} 的 ${count} 话下载"><span>${count} 话暂不可读 · 重新检查</span></button></div>` : '';
  if (!chapters?.length) return retry;
  const single = chapters.length === 1;
  const mixed = new Set(chapters.map(c => c.edition)).size > 1;
  const buttons = chapters.map((c,i) => {
    const current = c.edition === edition(book) && c.key === book.online_work.last_chapter_key;
    const caption = [mixed && c.sourceName,chapterCaption(c.title,c.chapter_number,c.volume_number)]
      .filter(Boolean).join(' · ');
    const prev = chapters[i - 1];
    const gap = prev && prev.edition === c.edition && prev.volume_number === c.volume_number
      && Number.isInteger(prev.chapter_number) && Number.isInteger(c.chapter_number)
      && c.chapter_number > prev.chapter_number + 1;
    const skipped = gap ? (c.chapter_number === prev.chapter_number + 2
      ? '本机无第 ' + (prev.chapter_number + 1) + ' 话' : '话号不连续') : '';
    return `${gap ? `<small class="folio-offline-gap">${skipped}</small>` : ''}<button type="button" data-action="offline-read" data-local="${esc(c.book.id)}" data-chapter="${esc(c.key)}" data-position="${i}"
      aria-label="离线阅读 ${title} · ${esc(caption)}"${current ? ' aria-current="true"' : ''}>
      <span>${single ? '已下载 · ' : ''}${esc(caption)}</span>${current ? '<small>上次</small>' : ''}</button>`;
  }).join('');
  return (single ? `<div class="folio-offline">${buttons}</div>`
    : `<details class="folio-offline"><summary>已下载 ${chapters.length} 话</summary><div>${buttons}</div></details>`) + retry;
}

function paperLandscape() {
  return `<svg class="folio-landscape" viewBox="0 0 320 208" aria-hidden="true" fill="none">
    <ellipse cx="160" cy="182" rx="114" ry="8" fill="currentColor" opacity=".09"/>
    <circle cx="159" cy="99" r="90" fill="currentColor" opacity=".065"/>
    <circle cx="200" cy="48" r="23" fill="var(--amber)" opacity=".72"/>
    <g stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2">
      <path d="M100 36q9 0 15 7 4-10 14-12m1 23q6-1 10 4 2-7 9-9M48 75h27m161-12h23"/>
      <path d="M160 177Q121 158 40 166L24 93Q97 75 160 107Q221 75 296 93L280 166Q199 158 160 177Z" fill="currentColor"/>
      <path d="M160 173Q116 150 45 160L30 86Q106 74 160 103Q214 74 290 86L275 160Q204 150 160 173Z" fill="var(--ui-panel)"/>
      <path d="M160 170Q116 141 51 154L39 77Q110 68 160 102Q210 68 281 77L269 154Q204 141 160 170Z" fill="var(--bg)"/>
      <path d="M46 119Q75 71 121 118L160 143 196 116Q243 64 275 108L269 154Q204 141 160 170Q116 141 51 154Z" fill="currentColor" opacity=".18" stroke="none"/>
      <path d="M49 138Q92 105 160 150Q222 107 272 132L269 154Q204 141 160 170Q116 141 51 154Z" fill="currentColor" opacity=".52" stroke="none"/>
      <path d="M160 102v68M77 113V94l-9 12m9-12 9 12m-9-4-11 13h22l-11-13M237 121V96l-10 13m10-13 10 13m-10-5-12 16h24l-12-16"/>
      <path d="M188 158l-2 35 10-9 8 5 1-36Z" fill="var(--amber)" stroke="none"/>
    </g>
  </svg>`;
}

// A locally drawn jacket for restored records: no speculative cover requests.
function jacket(title) {
  return `<span class="folio-fallback" aria-hidden="true"><span>${title}</span>
    <svg viewBox="0 0 240 180" fill="currentColor" focusable="false">
      <circle cx="160" cy="54" r="34" fill="var(--amber)" opacity=".84"/>
      <path d="M0 94Q25 95 56 71T123 78T191 72T240 66V180H0Z" opacity=".18"/>
      <path d="M0 97Q28 74 76 98T163 94T240 83V180H0Z" opacity=".32"/>
      <path d="M0 115Q35 97 84 117T166 117T240 98V180H0Z" opacity=".56"/>
      <path d="M0 146Q43 124 106 145T240 132V180H0Z" opacity=".85"/>
      <path d="M47 33q8-1 12 6q4-10 16-11M79 47q6 0 10 5q3-7 11-7"
            fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
    </svg></span>`;
}

function volume(book, lead, offline) {
  const id = esc(book.id);
  const title = esc(book.title || '未命名漫画');
  const online = isOnlineShelfBook(book);
  const local = online ? book.offline[0]?.book : book;
  const url = local ? api.coverUrl(local.id, local.cover_url) : book.cover_url;
  const percent = shelfPercent(book);
  const reading = isBookReading(book);
  const reconnect = offline ? null : book.reconnect;
  const localList = offline && online;
  const choose = localList && !offlineTarget(book);
  const detail = localList ? 'choose-download' : reconnect ? 'reconnect' : 'hero-detail';
  const detailLabel = localList ? '查看下载' : reconnect ? '接入来源' : '查看详情';
  const label = choose ? '选已下载章节' : reconnect ? '接入来源' : reading ? '继续阅读' : '阅读';
  const action = choose ? 'choose-download' : reconnect ? 'reconnect' : 'hero-read';
  const page = Math.min(book.page_count, Number(book.current_page || 0) + 1);
  const location = online && book.last_chapter_title
    ? chapterCaption(book.last_chapter_title,book.online_work.last_chapter_number,null) : '';
  const place = online ? [location, book.online_work.last_page_count > 0 ? `${page} / ${book.page_count} 页` : ''].filter(Boolean).join(' · ')
    : book.page_count > 0 ? `第 ${page} 页，共 ${book.page_count} 页` : '';
  const caption = reading ? place || book.source_name : isBookCompleted(book) ? '已读完' : book.author || book.source_name || '未读';
  return `<article class="folio-volume${lead ? ' folio-lead' : ''}" data-hero-open="${id}">
    <button type="button" class="folio-art" data-action="${action}" aria-label="${label} ${title}">
      <span class="book-cover">
        ${jacket(title)}
        ${url && (!reconnect || local) ? `<img src="${esc(url)}" alt="" loading="${lead ? 'eager' : 'lazy'}" decoding="async">` : ''}
      </span>
    </button>
    <div class="folio-copy">
      <button type="button" class="folio-detail" title="${title}" data-action="${detail}" aria-label="${detailLabel} ${title}">
        <span class="folio-title">${title}</span>
        ${lead && book.author ? `<span class="folio-meta">${esc(book.author)}</span>` : ''}
        ${caption ? `<span class="folio-meta">${esc(caption)}</span>` : ''}
      </button>
      ${reading && percent ? `<progress max="100" value="${percent}" aria-label="已读 ${percent}%"></progress>` : ''}
      ${choose ? `<span class="folio-meta">${book.online_work.last_chapter_key ? '上次阅读的章节未下载' : '请选择已下载的版本'}</span>` : ''}
      ${offlineControl(book, title)}
      ${reconnect ? `<span class="folio-meta folio-source-state">${book.offline?.length && !book.unavailable.length && book.online_work.last_chapter_key ? '上次读到的章节未下载 · ' : ''}${reconnect === 'disabled' ? '来源已停用' : '尚未安装来源'}</span>` : ''}
      ${lead && !choose ? `<button type="button" class="folio-primary" data-action="${action}">${iconHtml(reconnect ? 'server' : 'book-open')}${label}</button>` : ''}
    </div>
  </article>`;
}

function migrationShelf({ recent, total }, failed) {
  return `<section class="folio-migration">
    <div class="folio-row"><h2>迁入书架${failed ? '' : ` · ${total}`}</h2>
      <button type="button" data-action="migrated">查看全部 ${iconHtml('chevron-right')}</button></div>
    ${recent ? `<div class="folio-row">
      <button type="button" class="folio-detail" data-action="work">${esc(recent.title)}
        <span class="folio-meta">${esc(progressText(recent.progress))}</span></button>
      <button type="button" class="folio-primary" data-action="resume">续读</button>
    </div>` : ''}
  </section>`;
}

function homeMarkup(books, view, selection, { migrated, migrationFailed, localFailed, positionsUnavailable, positionSyncIssue }) {
  const empty = !books.length && !migrated?.total;
  const failed = [localFailed && '本地书库', migrationFailed && '迁入书架'].filter(Boolean).join('、');
  return `<div class="folio-home">
    <header class="folio-row">
      <div><span class="folio-wordmark">页间</span><h1>书架</h1></div>
      <div class="folio-actions">
        <button type="button" data-action="search" aria-label="搜索">${iconHtml('search')}</button>
        ${empty && !failed ? '' : `<button type="button" data-action="import" aria-label="导入本地漫画">${iconHtml('plus')}</button>`}
      </div>
    </header>
    ${failed ? `<div role="status" class="folio-row folio-notice">${failed}未能刷新<button type="button" data-action="retry">重试</button></div>` : ''}
    ${empty && !failed ? `<section class="folio-empty">
      ${paperLandscape()}
      <h2>翻开第一本漫画</h2>
      <p>在「发现」里找一本喜欢的，或导入本地漫画。</p>
      <div class="folio-actions">
        <button type="button" class="folio-primary" data-action="discover">${iconHtml('compass')}去发现</button>
        <button type="button" class="folio-secondary" data-action="import">${iconHtml('upload')}导入漫画</button>
      </div>
    </section>` : ''}
    ${localFailed ? '' : positionNotice(books, positionsUnavailable, positionSyncIssue)}
    ${books.length || shelfHabit.state.saved ? shelfTools(view, selection.counts, shelfHabit.state) : ''}
    <div class="folio-results">${books.length || shelfHabit.state.saved ? resultsMarkup(selection) : ''}</div>
    ${migrated?.total ? migrationShelf(migrated, migrationFailed) : ''}
  </div>`;
}

function resultsMarkup({ recent, rest, remaining, total, offline }) {
  const [lead, ...next] = recent;
  if (!total) return '<div class="folio-row folio-no-results"><p role="status">没有符合条件的藏书</p><button type="button" data-action="reset">查看全部</button></div>';
  return `
    ${lead ? `<section class="folio-current" aria-label="${lead.reconnect ? '阅读记录' : '继续阅读'}">
      ${volume(lead, true, offline)}
      ${next.length ? `<div class="folio-next">${next.map(book => volume(book, false, offline)).join('')}</div>` : ''}
    </section>` : ''}

    ${rest.length ? `<section class="folio-more">
      <div class="folio-row"><h2 aria-live="polite">我的藏书 · ${total}</h2>
        <button type="button" data-action="library">进入书库 ${iconHtml('chevron-right')}</button></div>
      <div class="folio-grid">${rest.map(book => volume(book, false, offline)).join('')}</div>
    </section>` : ''}
    ${remaining ? `<button type="button" class="folio-secondary folio-more-button" data-action="more">显示更多 · 还剩 ${remaining} 本</button>` : ''}
  `;
}

async function importArchives(actions) {
  const picked = await bridge.pickFiles('archives', { multiple: true });
  if (picked?.kind === 'paths' && picked.paths.length) await actions.importPaths(picked.paths);
  if (picked?.kind === 'files' && picked.files.length) await actions.importFiles(picked.files);
}

function openVolume(book, actions, detail) {
  if (!isOnlineShelfBook(book)) {
    const bookId = String(book.id);
    if (detail) return navigate('detail', { bookId });
    return actions.openReader({ bookId, title: book.title || '' });
  }
  if (!detail) return resumeOnlineWork(book, actions);
  return actions.openOnlineMangaModal(book.source_id, {
    key: book.manga_key, title: book.title, author: book.author,
    cover_url: book.raw_cover_url, source_name: book.source_name,
  });
}

let pendingMigration;
async function continueMigration(actions, id, ticket, trigger) {
  pendingMigration = ticket;
  const { signal } = ticket;
  const stop = () => ticket.abort();
  const unsubscribe = store.subscribe(topic => { if (topic === 'route') stop(); });
  const timeout = setTimeout(() => {
    stop();
    showToast('读取超时，请重试或点书名查看详情。', 'error');
  }, 20000);
  signal.addEventListener('abort', () => clearTimeout(timeout), { once: true });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') stop();
  }, { signal });
  document.addEventListener('click', event => {
    if (!trigger.contains(event.target)) stop();
  }, { capture: true, signal });
  window.addEventListener('pagehide', stop, { signal });
  try { await resumeMigrationWork(actions, id, signal); }
  catch (error) { if (!signal.aborted) showToast(error?.message || '续读失败，请重试', 'error'); }
  finally {
    if (pendingMigration === ticket) pendingMigration = null;
    clearTimeout(timeout);
    unsubscribe();
    stop();
  }
}

function offlineTarget(book) {
  const last = book.online_work.last_chapter_key;
  return book.offline.find(c => c.edition === edition(book) && (!last || c.key === last));
}

async function renderFolioHome(container, actions, { skipFetch, isCurrent, view = shelfView() }) {
  pendingMigration?.abort();
  const current = () => isCurrent() && store.route === 'home';
  watchLibraryRefresh(true, () => {
    if (current()) return actions.refreshCurrentView();
  });
  if (!container.querySelector('.folio-home')) {
    container.innerHTML = '<div class="shelf-loading" role="status">正在整理书架…</div>';
  }
  await shelfHabit.restore(view);
  if (!current()) return;
  const shelves = await loadLibraryShelves({ skipFetch, includeMigration: true, isCurrent: current });
  if (!current()) return;
  let tasks = [], installed;
  if (shelves.onlineWorks.length) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1800);
    try {
      const opts = { silent: true, signal: controller.signal };
      const [directory, queue] = await Promise.allSettled([
        api.getSources(opts), shelves.localBooks.some(b => !Array.isArray(b.chapter_aliases)) ? api.getDownloads(opts) : null,
      ]);
      if (Array.isArray(directory.value?.sources)) installed = new Map(directory.value.sources.map(s => [s.id, s]));
      if (Array.isArray(queue.value?.tasks)) tasks = queue.value.tasks;
    }
    finally { clearTimeout(timer); }
    if (!current()) return;
  }
  const shelf = homeBooks(shelves, tasks);
  // Only a successful local inventory proves a source is missing. An exact
  // downloaded chapter still resumes even if the extension is gone.
  if (installed) for (const book of shelf) {
    if (!isOnlineShelfBook(book)) continue;
    const source = installed.get(book.source_id);
    if (source && source.enabled !== false) continue;
    if (book.offline.length) {
      book.offlineDefault = offlineTarget(book);
      if (book.offlineDefault) continue;
    }
    book.reconnect = source ? 'disabled' : 'missing';
  }
  const books = new Map(shelf.map(book => [String(book.id), book]));
  const oldSearch = container.querySelector('.folio-toolshelf input');
  const editing = oldSearch && document.activeElement === oldSearch;
  container.innerHTML = homeMarkup(shelf, view, selectBooks(shelf, view), shelves);
  const root = container.querySelector('.folio-home');
  const search = root.querySelector?.('.folio-toolshelf input');
  if (editing && search) {
    search.focus({ preventScroll:true });
    search.setSelectionRange(oldSearch.selectionStart, oldSearch.selectionEnd);
  }
  function prepareCovers() {
    for (const img of root.querySelectorAll('.folio-art img')) {
      img.addEventListener('error', () => img.remove(), { once: true });
      if (img.complete && !img.naturalWidth) img.remove();
    }
  }
  prepareCovers();

  function update(limit = 24) {
    view.limit = limit;
    view.query = search?.value || '';
    const selection = selectBooks(shelf, view);
    syncShelfTools(root, view, selection.counts, shelfHabit.state);
    root.querySelector('.folio-results').innerHTML = resultsMarkup(selection);
    prepareCovers();
  }
  if (search) search.oninput = () => {
    pending?.abort();
    shelfHabit.edited();
    update();
  };

  // The active render owns feedback; a late receipt updates the new controls,
  // not a detached root left behind by a library/SSE refresh.
  shelfHabit.observe(() => {
    if (current() && root.isConnected !== false) {
      update(view.limit);
    }
  });
  let pending;
  root.onclick = async event => {
    const btn = event.target.closest('[data-action]');
    if (!btn || !current()) return;
    const action = btn.dataset.action;
    pending?.abort();
    if (action === 'back') return;
    const ticket = pending = new AbortController();
    const live = () => current() && !ticket.signal.aborted;
    const guarded = {
      ...actions,
      openReader: opts => live() && actions.openReader(opts),
      openOnlineMangaModal: (...args) => live() && actions.openOnlineMangaModal(...args),
    };
    try {
      switch (action) {
        case 'position-choice': {
          const book = books.get(btn.dataset.book);
          if (book?.position_choice && !getVaultBookIds().has(String(book.id))) {
            comparePositions(book, () => current() && actions.refreshCurrentView());
          }
          return;
        }
        case 'habit-save': case 'habit-cancel': {
          const operation = shelfHabit.write(view, action === 'habit-cancel');
          await operation;
          return;
        }
        case 'habit-use':
          shelfHabit.use(view);
          if (search) search.value = '';
          return update();
        case 'filter':
          shelfHabit.edited();
          if (btn.dataset.filter === 'offline') view.offline = !view.offline;
          else view.filter = btn.dataset.filter;
          return update();
        case 'more': return update(view.limit + 24);
        case 'reset':
          shelfHabit.edited();
          Object.assign(view, shelfView(), {habitReady:true});
          search.value = '';
          search.focus();
          return update();
        case 'choose-download': {
          const card = btn.closest('[data-hero-open]');
          const list = card.querySelector('details.folio-offline');
          if (list) list.open = true;
          card.querySelector('.folio-offline button')?.focus();
          break;
        }
        case 'offline-read': {
          const owner = books.get(btn.closest('[data-hero-open]').dataset.heroOpen);
          const matches = owner?.offline?.filter(c => String(c.book.id) === btn.dataset.local &&
            (btn.dataset.chapter == null || c.key === btn.dataset.chapter));
          const chapter = btn.dataset.position != null ? owner?.offline?.[Number(btn.dataset.position)]
            : matches?.length === 1 ? matches[0] : null;
          if (!chapter || !matches.includes(chapter)) break;
          const vault = getVaultBookIds();
          if (chapter && !vault.has(btn.dataset.local) && !vault.has(String(owner.id))) {
            if (Array.isArray(chapter.book.chapter_aliases)) {
              await openDownloaded({api, hidden:getVaultBookIds, owner, item:chapter, actions:guarded, signal:ticket.signal});
            } else if (owner.offline.some(c=>c!==chapter && c.book.id===chapter.book.id)) {
              await guarded.openReader({bookId:chapter.book.id,title:owner.title,
                chapterTitle:chapter.title,chapterKey:chapter.key,chapterNumber:chapter.chapter_number,
                chapterVolume:chapter.volume_number,workId:owner.work_key});
            } else await openVolume(chapter.book, guarded, false);
          }
          break;
        }
        case 'discover': case 'library': return navigate(action);
        case 'search': return actions.openCommandPalette();
        case 'retry': return actions.refreshCurrentView();
        case 'import': return await importArchives(actions);
        case 'migrated': return openMigrationLibrary(actions);
        case 'work': return openMigrationWork(actions, shelves.migrated.recent.id);
        case 'resume':
          btn.textContent = '取消打开';
          btn.dataset.action = 'back';
          try { await continueMigration(actions, shelves.migrated.recent.id, ticket, btn); }
          finally {
            btn.textContent = '续读';
            btn.dataset.action = 'resume';
          }
          break;
        case 'reconnect': {
          const book = books.get(btn.closest('[data-hero-open]').dataset.heroOpen);
          if (book?.reconnect && !getVaultBookIds().has(String(book.id))) {
            navigate('discover', { reconnect: { id: book.source_id, title: book.title } });
          }
          break;
        }
        case 'hero-read': case 'hero-detail': {
          const book = books.get(btn.closest('[data-hero-open]').dataset.heroOpen);
          if (!book || getVaultBookIds().has(String(book.id))) break;
          if (action === 'hero-read' && book.offline?.length && (book.offlineDefault || view.offline)) {
            const item = book.offlineDefault || offlineTarget(book);
            if (!item) break;
            await openDownloaded({api, hidden:getVaultBookIds, owner:book, item,
              actions:guarded, signal:ticket.signal});
          } else await openVolume(book, guarded, action === 'hero-detail');
          break;
        }
      }
    } catch (error) {
      if (!live()) return;
      showToast(error?.message || '操作失败，请重试', 'error');
      if (error?.code === 'offline-unavailable') return actions.refreshCurrentView();
    }
  };
}

export { renderFolioHome };
