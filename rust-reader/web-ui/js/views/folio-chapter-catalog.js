import { normalizeChaptersForReading } from './online-shelf.js';

export const PAGE_SIZE = 60;
export const taskLabels = new Map([
  ['completed', '已下载'], ['queued', '排队中'], ['downloading', '下载中'],
  ['paused', '已暂停'], ['failed', '下载失败'],
]);

export function isRead(state) {
  return !!state?.completed && !state.explicitly_unread;
}

export function chapterName(ch, idx) {
  return ch.title || (ch.chapter_number != null ? `第 ${ch.chapter_number} 话` : `第 ${idx + 1} 章`);
}

export function taskIndex(tasks, source, manga) {
  const index = new Map();
  for (const task of tasks) {
    if (task?.source_id !== source || task.manga_key !== manga) continue;
    const key = task.chapter_key;
    const status = task.status === 'done' ? 'completed' : task.status;
    if (!taskLabels.has(status) || index.get(key) === 'completed') continue;
    if (!index.has(key) || status === 'completed') index.set(key, status);
  }
  return index;
}

const fold = value => String(value).normalize('NFKC').toLowerCase().replace(/\s+/g, '');

export function filterRows(rows, states, catalog) {
  const query = fold(catalog.query);
  return rows.filter(({ ch, idx }) => {
    if (catalog.unread && isRead(states[ch.key])) return false;
    if (catalog.downloaded && catalog.tasks.get(ch.key) !== 'completed') return false;
    return !query || fold(chapterName(ch, idx)).includes(query) ||
      (ch.chapter_number != null && fold(`第${ch.chapter_number}话`).includes(query));
  });
}

// Presentation order, search and filters must never change the reader's next chapters.
export function nextUnread(chapters, lastKey, states, tasks, limit = 5) {
  const ordered = normalizeChaptersForReading(chapters).chapters;
  const start = Math.max(0, ordered.findIndex(ch => ch.key === lastKey));
  const result = new Map();
  for (let i = start; i < ordered.length && result.size < limit; i++) {
    const ch = ordered[i];
    if (!isRead(states[ch.key]) && !tasks.has(ch.key)) result.set(ch.key, ch);
  }
  return [...result.values()];
}

export function createCatalog(tasks = new Map()) {
  return { query: '', unread: false, downloaded: false, selecting: false,
    selected: new Set(), limit: PAGE_SIZE, tasks, busy: false, stale: false };
}

export function createChapterQueue({ catalog, source, manga, fetchTasks, enqueue, current, paint, notify, requireInventory = false }) {
  let pending;
  const acknowledged = new Set();
  async function refresh() {
    if (pending) return pending;
    pending = (async () => {
      try {
        const tasks = await fetchTasks();
        catalog.tasks = taskIndex(tasks, source, manga);
        for (const key of acknowledged) {
          if (catalog.tasks.has(key) || tasks.some(task => task?.source_id === source &&
            task.manga_key === manga && task.chapter_key === key && task.status === 'cancelled')) {
            acknowledged.delete(key);
          } else {
            catalog.tasks.set(key, 'queued');
          }
        }
        catalog.stale = false;
        for (const key of catalog.selected) {
          if (catalog.tasks.has(key)) catalog.selected.delete(key);
        }
      } catch {
        // Keep the last known snapshot when the queue is unavailable.
        catalog.stale = true;
      }
    })();
    try { await pending; } finally { pending = null; }
  }

  async function submit(getChapters) {
    if (catalog.busy || !current()) return;
    catalog.busy = true;
    let queued = 0;
    let failed = 0;
    try {
      paint();
      await refresh();
      if (!current()) return;
      if (requireInventory && catalog.stale) {
        notify('暂时无法核对已下载章节，请刷新后重试', 'error');
        return;
      }
      const unique = new Map(getChapters().map(ch => [ch.key, ch]));
      for (const [key, ch] of unique) {
        if (!current()) return;
        if (catalog.tasks.has(key)) continue;
        try {
          const task = await enqueue(ch);
          acknowledged.add(key);
          catalog.tasks.set(key, task?.status || 'queued');
          catalog.selected.delete(key);
          queued++;
        } catch {
          failed++;
        }
      }
      if (!current()) return;
      if (failed) notify(`已加入 ${queued} 话，${failed} 话失败，可重试`, 'error');
      else if (queued) notify(`已将 ${queued} 话加入下载队列`, 'success');
      else notify('没有需要新增的下载任务', 'info');
    } finally {
      catalog.busy = false;
      if (current()) paint();
    }
  }
  return { refresh, submit };
}
