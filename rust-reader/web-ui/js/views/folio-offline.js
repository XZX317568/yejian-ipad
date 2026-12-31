// A local chapter is usable only when its complete identity matches.
// Never infer from display titles or a completed but stale queue record.
// Byte-identical chapters share one archive. Its primary chapter_link can only
// describe one of them; the native alias inventory survives queue cleanup and backup restore.
// Completed tasks are a compatibility input for pre-inventory servers only.
export function withChapterAliases(books=[],tasks=[]) {
  const byBook=new Map(books.map(b=>[b.id,b]));
  const output=[...books];
  const linked=new Set(books.map(b=>b.chapter_link?.metadata).filter(Boolean)
    .map(m=>JSON.stringify([m.source_id,m.manga_id,m.chapter_id])));
  for (const book of books) {
    if (!Array.isArray(book.chapter_aliases)) continue;
    for (const link of book.chapter_aliases) {
      const m = link?.metadata;
      if (!book.id || link?.book_id !== book.id || !m?.source_id || !m.manga_id || !m.chapter_id) continue;
      const id = JSON.stringify([m.source_id, m.manga_id, m.chapter_id]);
      if (linked.has(id)) continue;
      linked.add(id);
      output.push({ ...book, sharedChapter:true, chapter_link:link });
    }
  }
  for (const task of tasks) {
    const b=byBook.get(task.book_id);
    if (!b || Array.isArray(b.chapter_aliases) || task.status!=='completed' || !task.source_id || !task.manga_key || !task.chapter_key
        || b.page_count!==task.total_pages || task.completed_pages!==task.total_pages || !b.page_count) continue;
    const id=JSON.stringify([task.source_id,task.manga_key,task.chapter_key]);
    if (linked.has(id)) continue;
    linked.add(id);
    output.push({...b,sharedChapter:true,chapter_link:{book_id:b.id,metadata:{
      source_id:task.source_id,manga_id:task.manga_key,chapter_id:task.chapter_key,
      chapter_number:task.chapter_number,volume_number:task.volume_number,chapter_title:task.chapter_title,
    }}});
  }
  return output;
}

export async function localEditions(client,signal) {
  const {books}=await client.getLibrary({}, {silent:true,signal});
  if (!books?.length) return books;
  if (!client.getDownloads || books.every(book => Array.isArray(book.chapter_aliases))) {
    return withChapterAliases(books);
  }
  const {tasks}=await client.getDownloads({silent:true,signal}).catch(()=>({tasks:[]}));
  return withChapterAliases(books,tasks);
}

export function offlineChapters(books, hidden, source, manga) {
  const rows=[];
  for (const book of books ?? []) {
    const link=book.chapter_link, meta=link?.metadata;
    if (!book.id || book.removed || book.deleted_at || book.offline_private || book.offline_available===false
      || hidden.has(String(book.id)) || hidden.has('online::'+source+'::'+manga)
      || link?.book_id !== book.id || !(book.page_count > 0)
      || meta?.source_id !== source || meta?.manga_id !== manga || !meta.chapter_id) continue;
    rows.push({key:meta.chapter_id, source_id:source, manga_key:manga,
      title:meta.chapter_title, chapter_number:meta.chapter_number,
      volume_number:meta.volume_number, localBookId:book.id, pageCount:book.page_count});
  }
  return rows.sort(offlineOrder);
}

// A total order shared by shelf buttons and the offline reader. Unknown
// volumes stay distinct from explicit volumes, including decimal extras.
export function chapterCaption(title, number, volume) {
  const text = String(title || '').trim();
  const prefix = [];
  if (volume != null && !/(?:第\s*\d+(?:\.\d+)?\s*[卷冊册]|(?:卷|vol(?:ume)?\.?)\s*\d)/iu.test(text)) prefix.push('卷 ' + volume);
  const digits = number == null ? '' : String(number).replace('.', '\\.');
  const withoutVolume = text.replace(/(?:第\s*\d+(?:\.\d+)?\s*[卷冊册]|(?:卷|vol(?:ume)?\.?)\s*\d+(?:\.\d+)?)/giu, ' ');
  if (digits && !new RegExp('(?:^|[^0-9.])'+digits+'(?:$|[^0-9.])').test(withoutVolume)) prefix.push('第 ' + number + ' 话');
  if (text) prefix.push(text);
  return prefix.join(' · ') || '未命名章节';
}

export function offlineOrder(a, b) {
  const order = (x,y) => x == null ? Number(y != null) : y == null ? -1 : x-y;
  return order(a.volume_number,b.volume_number) || order(a.chapter_number,b.chapter_number)
    || String(a.title).localeCompare(String(b.title),'zh',{numeric:true})
    || String(a.key).localeCompare(String(b.key),'zh',{numeric:true});
}

export function offlineManifest(book, manifest) {
  if (!book || manifest?.book_id !== book.localBookId || !Array.isArray(manifest.pages)
      || manifest.pages.length !== book.pageCount || manifest.page_count !== book.pageCount) return null;
  const prefix='/api/reader/page/'+encodeURIComponent(book.localBookId)+'/';
  if (!manifest.pages.every((p,i)=>p.index===i && p.url===prefix+i)) return null;
  return {pages:manifest.pages, offline:true};
}

export async function findLocalPages(client, hidden, source, manga, chapter, signal) {
  const books=await localEditions(client,signal);
  const local=offlineChapters(books,hidden(),source,manga).find(row=>row.key===chapter);
  if (!local || signal?.aborted) return null;
  const manifest=await client.getReaderPages(local.localBookId,{silent:true,signal});
  const hiddenNow=hidden();
  if (signal?.aborted || hiddenNow.has(local.localBookId) || hiddenNow.has('online::'+source+'::'+manga)) return null;
  return offlineManifest(local,manifest);
}

