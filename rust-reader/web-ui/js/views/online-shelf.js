/* ==========================================================================
   Sumi · 在线书架与在线阅读历史统一适配层（online-shelf.js）
   - 将后端 `/api/online/works` 记录平滑映射为书库/首页/历史统一的书目模型
   - 一键续读：自动定位上次阅读章节与页码（若该话已读完则无缝衔接下一话）
   - 保持与本地 CBZ 书库、迁入书架、私密书房与现有单测 100% 兼容
   ========================================================================== */

import { api } from '../api.js';
import { linkedReaderOptions } from './folio-links.js';
import { offlineChapters, localEditions } from './folio-offline.js';
import { groupRows, groupWork } from './reading-group.js';
import { savedChapterFraction } from './reader-failover.js';
import { getVaultBookIds } from './library-vault.js';
import { iconHtml } from '../icons.js';
import { store, openModal, showToast, esc } from '../state.js';
import { haptic } from '../motion.js';

export const ONLINE_BOOK_ID_PREFIX = 'online::';

export function makeOnlineWorkKey(sourceId, mangaKey) {
  return `${String(sourceId || '').trim()}::${String(mangaKey || '').trim()}`;
}

export function isOnlineShelfBook(book) {
  return Boolean(book && (book.is_online || String(book.id || '').startsWith(ONLINE_BOOK_ID_PREFIX)));
}

// Mirrors updates/catalog.rs. Compare only complete columns; a null number
// must never be treated as chapter zero. Keep source order when tied.
function chapterOrder(rows) {
  const columns = ['volume_number', 'chapter_number', 'date_uploaded'].filter(key =>
    rows.every(row => row?.[key] != null && row[key] !== '' && Number.isFinite(Number(row[key]))
      && (key !== 'date_uploaded' || Number(row[key]) > 0)));
  return (a, b) => {
    for (const key of columns) {
      const delta = Number(a[key]) - Number(b[key]);
      if (delta) return delta;
    }
    return 0;
  };
}

export function latestChapter(rows) {
  if (!rows?.length) return null;
  const compare = chapterOrder(rows);
  return rows.reduce((best, row) => compare(row, best) > 0 ? row : best);
}

/**
 * 智能判断章节列表的「第 1 话」索引：
 * 多数漫画源为倒序（最新话在 index 0），但部分源（如 xkcd/OPDS）为正序。
 */
export function pickFirstChapterIndex(chapters) {
  if (!Array.isArray(chapters) || chapters.length <= 1) return 0;
  // Local rows are already sorted by volume, decimal chapter, then title.
  if (chapters.every(ch => ch?.localBookId)) return 0;
  const compare = chapterOrder(chapters);
  // The first different pair also handles an equal-number translation at each end.
  for (let i = 1; i < chapters.length; i++) {
    const order = compare(chapters[0], chapters[i]);
    if (order) return order < 0 ? 0 : chapters.length - 1;
  }
  return chapters.length - 1;
}

/**
 * 将章节目录统一归一化为阅读正序（第 1 话在 index 0 → 最新话在末尾），
 * 并精确映射当前选中话的索引。保证阅读器内「上一话 / 下一话 / 末页过渡 / 边界阻尼 / 目录」
 * 在倒序源与正序源下全部 100% 行为一致。
 */
export function normalizeChaptersForReading(chapters, currentIndex = 0) {
  const list = Array.isArray(chapters) ? chapters : [];
  const safeIdx = Math.max(0, Math.min(Math.max(0, list.length - 1), Number(currentIndex) || 0));
  if (list.length <= 1) {
    return { chapters: [...list], chapterIndex: safeIdx };
  }
  const firstIdx = pickFirstChapterIndex(list);
  if (firstIdx === list.length - 1) {
    return {
      chapters: [...list].reverse(),
      chapterIndex: list.length - 1 - safeIdx,
    };
  }
  return { chapters: [...list], chapterIndex: safeIdx };
}

/**
 * 判断在线详情中的主 CTA 应该打开哪一话与哪一页：
 * - 优先定位上次阅读的话；若上次那一话未读完则回到原页；
 * - 若上次那一话已读完，自动尝试衔接下一话（按目录方向推算）；
 * - 若从未读过则从第 1 话第 1 页开始。
 */
export function resolveOnlineResumeTarget(chapters, work, chapterStates = {}) {
  if (!Array.isArray(chapters) || chapters.length === 0) {
    return null;
  }
  const firstIdx = pickFirstChapterIndex(chapters);
  const descending = firstIdx === chapters.length - 1 && chapters.length > 1;
  const lastKey = work?.last_chapter_key || '';

  if (lastKey) {
    const idx = chapters.findIndex((c) => String(c?.key ?? '') === String(lastKey));
    if (idx >= 0) {
      const st = chapterStates?.[lastKey];
      const done = Boolean(st?.completed && !st?.explicitly_unread);
      if (done) {
        const nextIdx = descending ? idx - 1 : idx + 1;
        if (nextIdx >= 0 && nextIdx < chapters.length) {
          const nextCh = chapters[nextIdx];
          const nextSt = chapterStates?.[nextCh.key];
          const nextPage = nextSt && !nextSt.completed && !nextSt.explicitly_unread
            ? Math.max(0, Number(nextSt.current_page) || 0)
            : 0;
          return {
            index: nextIdx,
            chapter: nextCh,
            startPage: nextPage,
            pageFraction: nextSt && !nextSt.completed && !nextSt.explicitly_unread
              ? savedChapterFraction(nextSt, null, nextPage, nextSt.page_count || 0) : 0,
            mode: 'next',
          };
        }
        return {
          index: idx,
          chapter: chapters[idx],
          startPage: 0,
          pageFraction: 0,
          mode: 'reread',
        };
      }
      const savedPage = st?.explicitly_unread ? 0 : Math.max(0, Number(st?.current_page ?? work?.last_page) || 0);
      const savedFrac = st?.explicitly_unread ? 0
        : savedChapterFraction(st, work, savedPage, st?.page_count || work?.last_page_count || 0);
      return {
        index: idx,
        chapter: chapters[idx],
        startPage: savedPage,
        pageFraction: savedFrac,
        mode: 'resume',
      };
    }
  }

  return {
    index: firstIdx,
    chapter: chapters[firstIdx],
    startPage: 0,
    pageFraction: 0,
    mode: 'start',
  };
}

/**
 * 将后端 OnlineWorkRecord 转换为与书库/首页/阅读历史通用的书目卡片结构。
 */
export function onlineWorkToShelfBook(work, apiClient = api) {
  if (!work || !work.source_id || !work.manga_key) return null;
  const workKey = work.work_key || makeOnlineWorkKey(work.source_id, work.manga_key);
  const pageCount = Math.max(0, Number(work.last_page_count) || 0);
  const currentPage = Math.max(0, Number(work.last_page) || 0);
  const totalChapters = Math.max(0, Number(work.total_chapters) || 0);
  const unreadCount = Math.max(0, Number(work.unread_count) || 0);
  const hasRead = Boolean(work.last_read_at || work.last_chapter_key);
  const allDone = hasRead && totalChapters > 0 && unreadCount === 0 && (
    pageCount === 0 || currentPage + 1 >= pageCount
  );

  let coverUrl = '';
  if (work.cover_url) {
    if (/^\/api\//.test(work.cover_url) || /^data:|^blob:/.test(work.cover_url)) {
      coverUrl = work.cover_url;
    } else if (typeof apiClient?.proxyImageUrl === 'function') {
      coverUrl = apiClient.proxyImageUrl(work.source_id, work.cover_url);
    } else {
      coverUrl = work.cover_url;
    }
  }

  let progressPercent = 0;
  if (allDone) {
    progressPercent = 100;
  } else if (totalChapters > 0 && hasRead) {
    const readChapters = Math.max(0, totalChapters - unreadCount);
    const inChapterRatio = (unreadCount > 0 && pageCount > 0 && currentPage + 1 < pageCount)
      ? Math.min(0.95, (currentPage + 1) / pageCount)
      : 0;
    const weighted = ((readChapters + inChapterRatio) / totalChapters) * 100;
    progressPercent = Math.max(1, Math.min(99, Math.round(weighted)));
  } else if (pageCount > 0 && hasRead) {
    progressPercent = Math.max(1, Math.min(99, Math.round(((currentPage + 1) / pageCount) * 100)));
  }

  const chapterLabel = work.last_chapter_title
    || (work.last_chapter_number != null ? `第 ${work.last_chapter_number} 话` : '');

  return {
    id: `${ONLINE_BOOK_ID_PREFIX}${work.links?.stable_key || workKey}`,
    is_online: true,
    work_key: workKey,
    source_id: work.source_id,
    source_name: work.source_name || work.source_id,
    manga_key: work.manga_key,
    title: work.title || work.manga_key,
    author: work.author || work.source_name || '',
    category: work.category || '',
    cover_url: coverUrl,
    raw_cover_url: work.cover_url || '',
    viewer: work.viewer || '',
    page_count: pageCount || (hasRead ? Math.max(1, currentPage + 1) : 1),
    current_page: currentPage,
    page_fraction: Number(work.last_page_fraction) || 0,
    completed: allDone,
    explicitly_unread: false,
    favorite: Boolean(work.in_library),
    in_library: Boolean(work.in_library),
    removed: false,
    last_read_at: work.last_read_at || null,
    updated_at: work.updated_at || work.added_at || 0,
    progress_percent: progressPercent,
    unread_count: unreadCount,
    total_chapters: totalChapters,
    latest_chapter: work.latest_chapter || '',
    last_chapter_key: work.last_chapter_key || '',
    last_chapter_title: chapterLabel,
    last_chapter_number: work.last_chapter_number ?? null,
    health: work.health || 'healthy',
    online_work: work,
  };
}

/**
 * 合并本地书架与在线书架（按当前排序规则排序）。
 */
export function mergeUnifiedShelfBooks(localBooks, onlineWorks, {
  sort = 'recent',
  query = '',
  category = '',
  apiClient = api,
} = {}) {
  const qLower = String(query || '').trim().toLowerCase();
  const cat = String(category || '').trim();
  const local = (Array.isArray(localBooks) ? localBooks : []).filter((b) => {
    if (cat && cat !== 'all' && cat !== '全部' && b.category !== cat) return false;
    if (qLower) {
      const hay = `${b.title || ''} ${b.author || ''} ${b.category || ''}`.toLowerCase();
      if (!hay.includes(qLower)) return false;
    }
    return true;
  });

  const mappedOnline = (Array.isArray(onlineWorks) ? onlineWorks : [])
    .filter((w) => w && w.in_library)
    .map((w) => onlineWorkToShelfBook(w, apiClient))
    .filter(Boolean)
    .filter((b) => {
      if (cat && cat !== 'all' && cat !== '全部' && b.category !== cat) return false;
      if (qLower) {
        const hay = `${b.title} ${b.author} ${b.category} ${b.source_name}`.toLowerCase();
        if (!hay.includes(qLower)) return false;
      }
      return true;
    });

  if (!mappedOnline.length) return local;
  const merged = [...local, ...mappedOnline];

  const ts = (v) => {
    const n = Number(v) || 0;
    return n > 0 && n < 1e12 ? n * 1000 : n;
  };

  merged.sort((a, b) => {
    if (sort === 'title') {
      return String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN', { numeric: true });
    }
    if (sort === 'updated') {
      const diff = ts(b.updated_at) - ts(a.updated_at);
      if (diff !== 0) return diff;
      return String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN', { numeric: true });
    }
    if (sort === 'unread') {
      const aDone = a.completed ? 1 : 0;
      const bDone = b.completed ? 1 : 0;
      if (aDone !== bDone) return aDone - bDone;
      return ts(b.updated_at) - ts(a.updated_at);
    }
    // default 'recent'
    const aHas = ts(a.last_read_at) > 0 ? 1 : 0;
    const bHas = ts(b.last_read_at) > 0 ? 1 : 0;
    if (bHas !== aHas) return bHas - aHas;
    const lrDiff = ts(b.last_read_at) - ts(a.last_read_at);
    if (lrDiff !== 0) return lrDiff;
    const upDiff = ts(b.updated_at) - ts(a.updated_at);
    if (upDiff !== 0) return upDiff;
    return String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN', { numeric: true });
  });

  return merged;
}

/**
 * 原地同步内存中的 `store.onlineWorks` 与 `store.onlineHistory`，
 * 避免从阅读器返回书库/首页时出现一帧旧进度或闪烁。
 */
export function syncOnlineWorkInStore(work) {
  if (!work || !work.source_id || !work.manga_key) return;
  const key = work.work_key || makeOnlineWorkKey(work.source_id, work.manga_key);
  const normalized = { ...work, work_key: key };

  const shelf = Array.isArray(store.onlineWorks) ? [...store.onlineWorks] : [];
  const sIdx = shelf.findIndex((w) => (w.work_key || makeOnlineWorkKey(w.source_id, w.manga_key)) === key);
  if (normalized.in_library) {
    if (sIdx >= 0) shelf[sIdx] = { ...shelf[sIdx], ...normalized };
    else shelf.unshift(normalized);
  } else if (sIdx >= 0) {
    shelf.splice(sIdx, 1);
  }
  store.onlineWorks = shelf;

  const hist = Array.isArray(store.onlineHistory) ? [...store.onlineHistory] : [];
  const hIdx = hist.findIndex((w) => (w.work_key || makeOnlineWorkKey(w.source_id, w.manga_key)) === key);
  if (normalized.last_read_at || normalized.last_chapter_key) {
    if (hIdx >= 0) hist[hIdx] = { ...hist[hIdx], ...normalized };
    else hist.unshift(normalized);
  }
  store.onlineHistory = hist;
}

export function removeOnlineWorkFromStore(workKey, { keepHistory = true } = {}) {
  store.onlineWorks = (store.onlineWorks || []).filter((w) => w.work_key !== workKey);
  if (!keepHistory) {
    store.onlineHistory = (store.onlineHistory || []).filter((w) => w.work_key !== workKey);
  } else {
    store.onlineHistory = (store.onlineHistory || []).map((w) =>
      w.work_key === workKey ? { ...w, in_library: false } : w,
    );
  }
}

/**
 * 一键续读在线作品：拉取章节列表与已读状态，直接打开阅读器至上次页码。
 * 若远程拉取失败则回退到在线详情弹窗以便换源、过盾或手动重试。
 */
export async function resumeOnlineWork(bookOrWork, actions = {}) {
  const work = bookOrWork?.online_work || bookOrWork;
  if (!work?.source_id || !work?.manga_key) return false;
  const sourceId = work.source_id;
  const mangaKey = work.manga_key;
  const title = work.title || mangaKey;

  const opening = setTimeout(()=>showToast('正在读取章节…', 'info', 1000), 900);
  try {
    const [downloads, stateRes] = await Promise.all([
      new URLSearchParams(globalThis.location?.search).get('classic')==='1' ? null :
        localEditions(api).catch(()=>null),
      typeof api.getOnlineWorkState === 'function'
        ? api.getOnlineWorkState(sourceId, mangaKey, { silent: true }).catch(() => null)
        : Promise.resolve(null),
    ]);
    if (!stateRes && typeof api.getOnlineWorkState === 'function') {
      throw new Error('无法核对译组和阅读进度');
    }
    const latestWork = stateRes?.work || work;
    const unverified = !stateRes && !!latestWork.last_chapter_key;
    const group = stateRes?.reading_group;
    const local = groupRows(offlineChapters(downloads,getVaultBookIds(),sourceId,mangaKey), group);
    const last = group
      ? groupWork(group.chapter_keys.map(key => ({key})), latestWork, stateRes.chapters).last_chapter_key
      : latestWork.last_chapter_key;
    const hasCurrent = local.some(ch=>ch.key===last);
    const canResume = hasCurrent && !stateRes?.chapters?.[last]?.completed;
    const directory = canResume ? {value:local} :
      await api.getSourceChapters(sourceId,mangaKey,{silent:true})
        .then(value=>({value}),error=>({error,value:local}));
    clearTimeout(opening);
    const options = linkedReaderOptions(work,stateRes?.links || work.links);
    const rows = directory.value?.chapters ?? directory.value;
    let chapters = Array.isArray(rows) ? rows.filter((c) => String(c?.key ?? '').trim()) : [];
    if (last && !chapters.some(c=>c.key===last)) {
      if (group) throw directory.error || new Error('该译组的上次阅读章节已不可用');
      if (!options.backupCandidates.length) throw directory.error || new Error('上次阅读的章节已不可用');
      // The directory may be offline while its saved chapter is still accessible.
      // Keep the original anchor and let the reader request a verified replacement.
      chapters = [{key:latestWork.last_chapter_key, title:latestWork.last_chapter_title,
        chapter_number:latestWork.last_chapter_number}];
    }
    if (!chapters.length) throw directory.error || new Error('该来源暂未返回章节列表');
    const chapterStates = stateRes?.chapters || {};
    const reading = groupRows(chapters,group);
    if (!reading.length) throw new Error('所选译组暂时没有章节');
    const target = resolveOnlineResumeTarget(reading, group ? groupWork(reading, latestWork, chapterStates) : latestWork, chapterStates);
    if (!target) throw new Error('未能定位可阅读章节');

    const ch = target.chapter;
    const offlineOnly = Boolean(ch.localBookId);
    const ordered = offlineOnly ? {chapters:reading, chapterIndex:target.index} :
      normalizeChaptersForReading(reading, target.index);
    actions.openReader?.({
      ...options,
      ...(offlineOnly ? {offlineOnly:true,localBookId:ch.localBookId,backupCandidates:[]} : {}),
      online: true,
      sourceId,
      mangaKey,
      chapterKey: ch.key,
      title: latestWork.title || title,
      author: latestWork.author || '',
      coverUrl: latestWork.cover_url || work.raw_cover_url || '',
      chapterTitle: ch.title || (ch.chapter_number != null ? `第 ${ch.chapter_number} 话` : ''),
      chapterNumber: ch.chapter_number ?? null,
      chapterVolume: ch.volume_number ?? null,
      workId: makeOnlineWorkKey(sourceId, mangaKey),
      chapters: ordered.chapters,
      chapterIndex: ordered.chapterIndex,
      startPage: target.startPage,
      visualAnchor: unverified ? 'unverified' :
        target.mode==='reread' || chapterStates[ch.key]?.explicitly_unread ? null : chapterStates[ch.key]?.visual_anchor,
      expectedPageCount: chapterStates[ch.key]?.page_count ||
        (ch.key === latestWork.last_chapter_key ? latestWork.last_page_count : 0),
      pageFraction: target.pageFraction,
      viewerHint: latestWork.viewer || '',
      knownChapterKeys: offlineOnly ? [] : chapters.map((c) => c.key),
    });
    return true;
  } catch (err) {
    clearTimeout(opening);
    showToast(err?.message ? `直达失败：${err.message}，正在打开详情…` : '正在打开在线详情…', 'info', 2200);
    if (actions.openOnlineMangaModal) {
      actions.openOnlineMangaModal(sourceId, {
        key: mangaKey,
        title,
        author: work.author || '',
        cover_url: work.cover_url || work.raw_cover_url || '',
        source_name: work.source_name || sourceId,
      });
    }
    return false;
  }
}

/**
 * 书库中在线作品卡片的快捷操作菜单
 */
export function openOnlineWorkMenuModal(book, actions = {}, onChanged = null) {
  const work = book?.online_work || book;
  if (!work?.source_id || !work?.manga_key) return;
  const title = work.title || work.manga_key;
  const sub = [
    work.source_name || work.source_id,
    work.last_chapter_title ? `上次：${work.last_chapter_title}` : '',
    Number(work.unread_count) > 0 ? `${work.unread_count} 话未读` : '',
  ].filter(Boolean).join(' · ');

  openModal({
    title,
    sheet: true,
    bodyHtml: `
      <div class="vault-book-menu" id="online-work-quick-menu">
        ${sub ? `<p class="field-hint" style="margin:0 0 10px;">${esc(sub)}</p>` : ''}
        <button type="button" class="vault-menu-item" data-ow-act="read">
          <span class="vault-menu-icon">${iconHtml('book-open', 'icon-sm')}</span>
          <span class="vault-menu-copy">
            <span class="vault-menu-title">${work.last_chapter_key ? '继续阅读' : '开始阅读'}</span>
            <span class="vault-menu-desc">${esc(work.last_chapter_title || '直达当前在线章节')}</span>
          </span>
        </button>
        <button type="button" class="vault-menu-item" data-ow-act="detail">
          <span class="vault-menu-icon">${iconHtml('list', 'icon-sm')}</span>
          <span class="vault-menu-copy">
            <span class="vault-menu-title">作品详情与章节列表</span>
            <span class="vault-menu-desc">查看全部章节、切换已读状态或离线下载</span>
          </span>
        </button>
        <button type="button" class="vault-menu-item" data-ow-act="remove-keep">
          <span class="vault-menu-icon">${iconHtml('heart', 'icon-sm')}</span>
          <span class="vault-menu-copy">
            <span class="vault-menu-title">移出书架（保留阅读记录）</span>
            <span class="vault-menu-desc">停止追更，但保留已读章节与阅读历史</span>
          </span>
        </button>
        <button type="button" class="vault-menu-item" data-ow-act="remove-all" style="color:var(--red);">
          <span class="vault-menu-icon">${iconHtml('trash', 'icon-sm')}</span>
          <span class="vault-menu-copy">
            <span class="vault-menu-title">移出书架并清除历史</span>
            <span class="vault-menu-desc">同时清空该作品的在线阅读记录</span>
          </span>
        </button>
      </div>
    `,
    onMount: (panel, close) => {
      panel.querySelector('#online-work-quick-menu')?.addEventListener('click', async (ev) => {
        const btn = ev.target.closest('[data-ow-act]');
        if (!btn) return;
        const act = btn.getAttribute('data-ow-act');
        close();
        if (act === 'read') {
          haptic('light');
          resumeOnlineWork(work, actions);
        } else if (act === 'detail') {
          actions.openOnlineMangaModal?.(work.source_id, {
            key: work.manga_key,
            title: work.title,
            author: work.author,
            cover_url: work.cover_url || book.raw_cover_url || '',
            source_name: work.source_name || work.source_id,
          });
        } else if (act === 'remove-keep' || act === 'remove-all') {
          const keepHistory = act === 'remove-keep';
          try {
            await api.removeOnlineWork(work.source_id, work.manga_key, { keepHistory });
            removeOnlineWorkFromStore(work.work_key || makeOnlineWorkKey(work.source_id, work.manga_key), { keepHistory });
            haptic('light');
            showToast(keepHistory ? `已将「${title}」移出书架` : `已移出「${title}」并清除历史`, 'info');
            onChanged?.();
          } catch {
            showToast('移出失败，请稍后重试', 'error');
          }
        }
      });
    },
  });
}
