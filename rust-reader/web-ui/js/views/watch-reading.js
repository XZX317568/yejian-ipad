import { api } from '../api.js';
import { esc, openModal, store } from '../state.js';
import { onlineChapters, samePosition, savedPosition } from './migration-core.js';
import { openMigrationWork, startReader } from './migration.js';
import { sameTicket, syncWatch, watches } from './migration-watch.js';

export function episodeText(n) {
  const label = [n.volume == null ? '' : `第 ${n.volume} 卷`, n.number == null ? '' : `第 ${n.number} 话`].filter(Boolean).join(' ');
  return [label, n.title === label ? '' : n.title, n.group, n.lang].filter(Boolean).join(' · ');
}

async function currentWork(w, notice, signal) {
  await syncWatch(w.id, signal);
  const [{ work }, status] = await Promise.all([api.getMigrationWork(w.id, { signal }), watches.status(w.id, signal)]);
  if (signal.aborted || store.incognito || !status.available || !status.instance || status.id !== w.id || !sameTicket(w, status.watch)
    || !status.watch.pending.some(n => n.id === notice.id) || work?.id !== w.id
    || work.binding?.source_id !== w.source_id || status.stamp !== work.progress?.updated_ms
    || !savedPosition(work)) throw new Error('作品已变化');
  if (notice.number != null && work.chapters.some(ch => ch.number === notice.number
      && (ch.volume ?? null) === notice.volume && hasHistory(ch))) throw new Error('已有历史');
  return { work, instance: status.instance };
}

const hasHistory = ch => ch.has_position || ch.page > 0 || ch.read || ch.bookmarked;

// Validate the specific notification before and after the server obtains pages.
// This path never opens ordinary online detail or copies a previous chapter.
export async function readNotice(w, notice, signal) {
  const { work, instance } = await currentWork(w, notice, signal);
  const response = await watches.open(w, notice.id, instance, signal);
  if (signal.aborted || response.instance !== instance || response.notice !== notice.id || !sameTicket(w, response)
      || response.stamp !== work.progress.updated_ms || response.source_id !== w.source_id
      || response.manga_key !== work.binding.manga_key) throw new Error('目录已变化');
  const chapters = onlineChapters(response);
  const matching = chapters.filter(c => c.key === response.chapter_key);
  const [c] = matching;
  const pages = response.pages;
  if (matching.length !== 1 || c?.chapter_number !== notice.number || c.volume_number !== notice.volume
      || (c.title || '').trim() !== notice.title || (c.scanlator ?? null) !== notice.group || (c.lang ?? null) !== notice.lang
      || !Array.isArray(pages) || pages[0]?.index !== 0
      || !(pages[0]?.url?.trim?.() || pages[0]?.base64_data?.trim?.())) throw new Error('无法核对章节或首页');
  const { work: current, instance: installed } = await currentWork(w, notice, signal);
  if (signal.aborted || installed !== instance || current.binding.manga_key !== work.binding.manga_key || !samePosition(work.progress, current.progress)) {
    throw new Error('进度已变化');
  }
  const index = chapters.indexOf(c);
  // A previously visited or ambiguous chapter must be resumed from history.
  if (current.chapters.some(ch => ch.key === c.key && hasHistory(ch))) throw new Error('已有历史');
  return { work: current, chapters, index, pages };
}

export function openNotice(actions, w, notice) {
  const controller = new AbortController();
  const { signal } = controller;
  openModal({ title: '核对新话', sheet: 'scroll', onClose: () => controller.abort(),
    bodyHtml: `<div class="migration"><strong>${esc(w.title)}</strong><p>${esc(episodeText(notice))}</p>
      <p role="status" aria-live="polite">只从已绑定的来源打开本话。</p>
      <button type="button" class="btn btn-primary" data-read-notice>从第 1 页阅读</button>
      <button type="button" class="btn btn-secondary" data-work-history>查看作品与历史</button></div>`,
    onMount(panel, close) {
      const read = panel.querySelector('[data-read-notice]');
      const status = panel.querySelector('[role="status"]');
      panel.querySelector('[data-work-history]').onclick = () => openMigrationWork(actions, w.id);
      read.onclick = async () => {
        if (signal.aborted || read.disabled) return;
        read.disabled = true;
        status.textContent = '正在核对最新目录和首页…';
        try {
          const { work, chapters, index, pages } = await readNotice(w, notice, signal);
          if (signal.aborted || store.route !== 'updates' || store.incognito || document.hidden
            || document.querySelector('#reader-root:not([hidden])')) return;
          close();
          return startReader({ actions, work }, { id: w.source_id },
            { key: work.binding.manga_key, title: work.title }, chapters, index, 0, pages, null);
        } catch {
          if (!signal.aborted) status.textContent = '未能安全打开新话。提醒已保留，可重试或查看作品与历史。';
        } finally { read.disabled = false; }
      };
    },
  });
}
