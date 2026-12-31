import { loadOnlinePages } from './reader-failover.js';
import { pageUrl } from './reader-page-match.js';

// 当前画布独占一个槽位。只存一份短期页表和一个可移交给画布的 Image，不触发阅读/翻译逻辑。
const MAX_PAGES = 512;
const MAX_CHARS = 512 * 1024;
const MAX_PIXELS = 12_000_000;
const keyOf = ch => ch?.key || ch?.id;

export function nextTarget(session, network, through = session.currentPage) {
  const { online, privateReading, pageHidden, destroyed, proPrefs, sourceId, mangaKey,
    chapters, chapterIndex, chapterKey, pages } = session;
  const connection = network?.connection;
  if (!online || privateReading || pageHidden || destroyed || proPrefs?.prefetchNext === false
      || connection?.saveData || session.checkingDownload) return null;
  if (!session.offlineOnly && (network?.onLine === false || connection?.type === 'none'
      || ['slow-2g', '2g', '3g'].includes(connection?.effectiveType))) return null;
  // 最后 20%，最多三页；短章不能刚打开就跨章请求。
  const remaining = pages.length - through;
  if (remaining < 1 || remaining > Math.min(3, Math.ceil(pages.length / 5))) return null;
  const next = chapters[chapterIndex + 1];
  const key = keyOf(next);
  if (chapterIndex < 0 || keyOf(chapters[chapterIndex]) !== chapterKey || key === chapterKey
      || ![sourceId, mangaKey, chapterKey, key].every(v => typeof v === 'string' && v.trim())
      || (next.source_id != null && next.source_id !== sourceId)
      || (next.manga_key != null && next.manga_key !== mangaKey)) return null;
  if (session.offlineOnly) {
    if (!next.localBookId || !next.pageCount) return null;
    return { sourceId, mangaKey, chapterKey: key, offlineOnly: true, localBookId: next.localBookId,
      id: JSON.stringify([sourceId, mangaKey, chapterKey, key, next.localBookId, next.pageCount]) };
  }
  return { sourceId, mangaKey, chapterKey: key, id: JSON.stringify([sourceId, mangaKey, chapterKey, key]) };
}

function bounded(pages) {
  if (pages.length > MAX_PAGES) return false;
  let size = 0;
  for (const p of pages) {
    if (!p?.url?.trim() || p.base64_data || /^(data|blob):/i.test(p.url.trim())) return false;
    size += p.url.length;
    if (size > MAX_CHARS) return false;
  }
  return true;
}

export function createChapterPrefetch({ api, target, createImage, localPages }) {
  let slot;
  let attempted;

  function clear() {
    const job = slot;
    slot = null;
    if (!job) return;
    clearTimeout(job.timer);
    job.controller.abort();
    if (job.image) {
      job.image.onload = job.image.onerror = null;
      job.image.removeAttribute('src');
    }
  }

  const valid = job => slot === job && job.id === target()?.id;

  async function warm(job) {
    const { sourceId, mangaKey, chapterKey, controller } = job;
    try {
      const pages = job.offlineOnly
        ? (await localPages(sourceId, mangaKey, chapterKey, controller.signal))?.pages
        : await loadOnlinePages(api, sourceId, mangaKey, chapterKey, controller.signal, { page: 0 });
      if (!valid(job) || !pages?.length || !bounded(pages)) return;
      const first = pages[0];
      if (first.width * first.height > MAX_PIXELS) return;
      const image = job.image = createImage();
      job.url = job.offlineOnly ? api.readerPageUrl(job.localBookId, 0) : pageUrl(api, sourceId, first);
      image.fetchPriority = 'low';
      image.decoding = 'async';
      image.onerror = () => { if (slot === job) clear(); };
      image.onload = () => {
        if (slot !== job) return;
        const pixels = image.naturalWidth * image.naturalHeight;
        if (!valid(job) || !pixels || pixels > MAX_PIXELS) return clear();
        clearTimeout(job.timer);
        job.timer = setTimeout(clear, 60_000);
      };
      image.src = job.url;
      if (valid(job)) {
        // 不持有源附带的扩展字段、请求上下文等不参与显示的数据。
        return pages.map(({ index, url, width, height }) => ({ index, url, width, height }));
      }
    } catch {
      // 预取没有错误提示、换源或重试预算，显式切章仍按正常路径重试。
    }
    return null;
  }

  function update(ready) {
    const next = target();
    if (slot && slot.id !== next?.id) {
      clear();
      attempted = null;
    }
    if (!next || !ready || slot || attempted === next.id) return;
    attempted = next.id;
    const job = slot = { ...next, controller: new AbortController() };
    job.timer = setTimeout(clear, 12_000);
    job.pages = warm(job).then(pages => {
      if (!pages && slot === job) clear();
      return pages;
    });
  }

  async function consume(chapterKey, signal) {
    const job = slot;
    if (!job || !valid(job) || chapterKey !== job.chapterKey || signal.aborted) return null;
    // 已经在途的页表只短暂合并，不让慢请求卡住显式切章。
    let timer;
    try {
      const timeout = new Promise(resolve => { timer = setTimeout(resolve, 400); });
      const pages = await Promise.race([job.pages, timeout]);
      if (!pages || !valid(job) || signal.aborted) return null;
      // 下载可能刚完成，或已被移除/移入私密书房。不能用旧快照决定离线身份。
      const local = await localPages(job.sourceId, job.mangaKey, chapterKey, signal);
      if (signal.aborted || !valid(job)) return null;
      if (local) return local.pages;
      if (job.offlineOnly || pages[0].url.startsWith('/api/reader/page/')) return null;
      return pages;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  // 只在新会话通过最后一次安装检查后移交；旧会话销毁不能再取消已接管的图片。
  function takeImage(source, manga, chapter, url) {
    const job = slot;
    if (!job?.image || !valid(job) || job.sourceId !== source || job.mangaKey !== manga
        || job.chapterKey !== chapter || url !== job.url) return null;
    const image = job.image;
    image.onload = image.onerror = null;
    image.fetchPriority = 'auto';
    job.image = null;
    clear();
    return image;
  }

  return { update, clear, consume, takeImage };
}
