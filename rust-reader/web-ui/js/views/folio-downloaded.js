// A downloaded button identifies an edition and a chapter, not just a CBZ.
// Never borrow another chapter's saved position when aliases share that CBZ.
import { withChapterAliases as withAliases, localEditions, offlineChapters, chapterCaption } from './folio-offline.js';
import { linkedReaderOptions } from './folio-links.js';
import { groupRows } from './reading-group.js';
import { sse } from '../sse.js';

export async function openDownloaded({ api, hidden, owner, item, actions, signal }) {
  const source = item.source, manga = item.manga, key = item.key;
  const workKey = source+'::'+manga;
  const isPrivate = () => {
    const ids = hidden();
    return [owner.id,item.book.id,'online::'+workKey].some(id => ids.has(String(id)));
  };
  if (signal.aborted || isPrivate()) return;
  const [books, state] = await Promise.all([
    localEditions(api,signal),
    api.getOnlineWorkState(source,manga,{signal,silent:true}),
  ]);
  if (signal.aborted || isPrivate()) return;
  const downloads = offlineChapters(books,hidden(),source,manga).map(ch => ({
    ...ch, title:chapterCaption(ch.title,ch.chapter_number,ch.volume_number),
  }));
  const ch = downloads.find(row => row.key === key && row.localBookId === item.book.id);
  if (!ch) throw Object.assign(Error('这份下载已不可用，正在重新检查。'), { code:'offline-unavailable' });
  const selected = groupRows(downloads, state?.reading_group);
  // Opening a single out-of-group download is not a change of preference.
  const chapters = selected.includes(ch) ? selected : [ch];
  const index = chapters.indexOf(ch);
  const work = state?.work;
  const saved = Object.hasOwn(state?.chapters || {},key) ? state.chapters[key] : null;
  if (!state || state.work_key !== workKey || (work && (work.work_key !== workKey ||
    work.source_id !== source || work.manga_key !== manga)) ||
    (saved && (saved.work_key !== workKey || saved.chapter_key !== key))) {
    throw Error('无法核对这话的阅读位置，未更改进度。');
  }
  const last = work?.last_chapter_key === key ? work : null;
  const resume = !saved?.explicitly_unread && !saved?.completed;
  const page = resume ? saved?.current_page ?? last?.last_page ?? 0 : 0;
  const count = resume ? saved?.page_count || last?.last_page_count || 0 : 0;
  // The reader validates the current binding and page manifest again just
  // before mounting. Never pass cached image URLs across the hand-off.
  if (page >= ch.pageCount || count > ch.pageCount) {
    throw Error('下载页数与进度不符，已保留阅读位置。');
  }
  const edition = {source_id:source,manga_key:manga,source_name:item.sourceName || source,
    title:work?.title || owner.title,viewer:work?.viewer || owner.viewer};
  const links = state.links || owner.online_work?.links;
  const linked = linkedReaderOptions(edition,links);
  return actions.openReader({
    ...linked, online:true, offlineOnly:true, localBookId:ch.localBookId, backupCandidates:[],
    canInstall:()=>!signal.aborted && !isPrivate(),
    sourceId:source,mangaKey:manga,workId:workKey,title:edition.title,author:work?.author || owner.author,
    chapterKey:key, chapterTitle:ch.title, chapterNumber:ch.chapter_number,
    chapterVolume:ch.volume_number, chapters, chapterIndex:index,knownChapterKeys:[],
    startPage:page,expectedPageCount:count,visualAnchor:resume ? saved?.visual_anchor : null,
    pageFraction:resume && page === last?.last_page ? last.last_page_fraction || 0 : 0,
    viewerHint:edition.viewer || '',
  });
}

// Source-of-truth completed rows are projected only while a readable copy
// exists. Active queue statuses remain queue statuses and can be retried.
export async function catalogTasks(api, hidden, source, manga) {
  const [queue,library] = await Promise.all([api.getDownloads({silent:true}),
    api.getLibrary({}, {silent:true})]);
  const tasks = queue?.tasks ?? queue;
  if (!Array.isArray(tasks) || !Array.isArray(library?.books)) throw Error('下载数据不可用');
  const books = withAliases(library.books,tasks);
  const rows = offlineChapters(books,hidden(),source,manga);
  const active = tasks.filter(t => t.status !== 'completed' && t.status !== 'done');
  return [...active, ...rows.map(ch => ({source_id:source,manga_key:manga,chapter_key:ch.key,
    book_id:ch.localBookId, status:'completed'}))];
}


// Coalesce page events, but refresh against both the durable library and queue
// when a download finishes or disappears while the detail sheet is open.
export function watchCatalog({ queue, current, catalog, source, manga, paint }) {
  let timer, disposed = false;
  const schedule = () => {
    if (disposed || !current()) return;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (disposed || !current()) return;
      if (catalog.busy) return schedule();
      await queue.refresh();
      if (!disposed && current()) paint();
    },180);
  };
  const stop = sse.on('download_updated', event => {
    if (event?.deleted || (event?.source_id === source && event?.manga_key === manga
      && event.status !== 'downloading')) schedule();
  });
  const changed = sse.on('library_changed', event => {
    if (event?.action !== 'online_progress') schedule();
  });
  return () => { disposed = true; clearTimeout(timer); stop(); changed(); };
}
