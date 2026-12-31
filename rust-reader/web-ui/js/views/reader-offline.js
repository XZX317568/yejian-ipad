import { findLocalPages } from './folio-offline.js';

export function downloadTitle(chapter) {
  return chapter?.title || (chapter?.chapter_number != null ? `第 ${chapter.chapter_number} 话` : '未命名章节');
}

// A local page list can enter through an online detail, a warm chapter or an
// edition switch. Do not trust the chapter's display order or the source to
// name its volume: verify the entire list, then re-open by the bound identity.
export function localPageBinding(session, pages) {
  if (!pages?.some(p => p?.url?.trim?.().startsWith('/api/reader/page/'))) return null;
  const part = /^\/api\/reader\/page\/([^/]+)\/0$/.exec(pages[0]?.url || '')?.[1];
  const prefix = '/api/reader/page/' + part + '/';
  if (!part || !pages.every((p, i) => p?.url === prefix + i && !p.base64_data
    && (p.index == null || p.index === i))) throw new Error('本地页表不完整，已保留原进度。');
  return { key:session.chapterKey, localBookId:decodeURIComponent(part), pageCount:pages.length,
    source_id:session.sourceId, manga_key:session.mangaKey };
}

export function downloadVisible(getVaultBookIds, session, chapter = session.download || session.chapters[session.chapterIndex]) {
  try {
    const hidden = getVaultBookIds({ strict: true, localRead: true });
    return Boolean(chapter?.localBookId && !hidden.has(String(chapter.localBookId))
      && !hidden.has('online::' + session.sourceId + '::' + session.mangaKey));
  } catch {
    return false;
  }
}

// 目录和预取都只是快照。以三元组重新定位，再用原卷 ID 和页数核对本次实际读取的清单。
export async function readDownload(api, getVaultBookIds, session, chapter, signal) {
  const { sourceId, mangaKey } = session;
  const unavailable = () => new Error('此下载已不可用，请返回书架核对。');
  if (signal.aborted || !downloadVisible(getVaultBookIds, session, chapter)
      || ![sourceId, mangaKey, chapter.key].every(key => typeof key === 'string' && key.trim())
      || (chapter.source_id != null && chapter.source_id !== sourceId)
      || (chapter.manga_key != null && chapter.manga_key !== mangaKey)
      || !Number.isSafeInteger(chapter.pageCount) || chapter.pageCount < 1) throw unavailable();
  const local = await findLocalPages(api, getVaultBookIds, sourceId, mangaKey, chapter.key, signal);
  const prefix = '/api/reader/page/' + encodeURIComponent(chapter.localBookId) + '/';
  if (signal.aborted || !downloadVisible(getVaultBookIds, session, chapter)
      || local?.pages?.length !== chapter.pageCount
      || !local.pages.every((p, i) => p?.index === i && p.url === prefix + i)) throw unavailable();
  return local.pages;
}

// 收到书库变更或从后台返回，先遮住旧画面，确认下载仍可见才恢复。
export function watchDownload(session, root, { api, getVaultBookIds, sse, document, revoke }) {
  let pending;
  const check = async () => {
    if (session.destroyed) return;
    session.nextChapter?.clear();
    session.dismissDownloads?.();
    session.navigation?.abort();
    session.navigation = null;
    pending?.abort();
    const request = pending = new AbortController();
    session.checkingDownload = true;
    root.style.visibility = 'hidden';
    try {
      await readDownload(api, getVaultBookIds, session, session.download, request.signal);
    } catch {
      if (!request.signal.aborted) revoke();
    } finally {
      if (request === pending) {
        session.checkingDownload = false;
        root.style.visibility = '';
        pending = null;
      }
    }
  };
  const unsubscribe = sse.on('library_changed', event => {
    if (event?.action === 'online_progress') return;
    if (event?.book_id && event.book_id !== session.download.localBookId) {
      if (session.chapters.some(ch => ch.localBookId === event.book_id)) {
        session.nextChapter?.clear();
        session.navigation?.abort();
      }
      return;
    }
    check();
  });
  const onVisible = () => { if (document.visibilityState === 'visible') check(); };
  document.addEventListener('visibilitychange', onVisible);
  return () => {
    unsubscribe();
    document.removeEventListener('visibilitychange', onVisible);
    session.dismissDownloads?.();
    pending?.abort();
    pending = null;
    root.style.visibility = '';
  };
}
