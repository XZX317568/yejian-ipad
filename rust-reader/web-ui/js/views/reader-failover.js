// 自动恢复只用既有候选。读者手选的新版本要另行核对画面。页码从 0 开始。
import { groupRows } from './reading-group.js';

const MAX_BACKUPS = 3;
const identity = (source, key) => JSON.stringify([source, key]);
const candidateId = (c) => identity(c.source_id, c.manga.key);

export function readerCandidates(items, sourceId, mangaKey) {
  const seen = new Set([identity(sourceId, mangaKey)]);
  return (Array.isArray(items) ? items : []).filter((c) => {
    if (!c?.source_id?.trim?.() || !c.manga?.key?.trim?.() || seen.has(candidateId(c))) return false;
    seen.add(candidateId(c));
    return true;
  });
}

export function switchLinks(next) {
  const active = {
    source_id: next.sourceId, source_name: next.sourceName || next.sourceId,
    manga: { ...next.sourceManga, key: next.mangaKey, title: next.title },
  };
  const candidates = next.backupCandidates.map(c => ({
    source_id: c.source_id, source_name: c.source_name || c.source_id,
    manga: { ...c.manga, title: c.manga.title || next.title },
  }));
  const origin = [active, ...candidates].find(c =>
    c.source_id === next.stableSourceId && c.manga.key === next.stableMangaKey)
    || { source_id: next.stableSourceId, source_name: next.stableSourceId,
      manga: { key: next.stableMangaKey, title: next.title } };
  return { origin, active, candidates };
}

// 只留一层快照。撤销不再按当前页比例反算，也不依赖重新匹配目录。
export function switchSnapshot(session) {
  const { sourceId, sourceName, sourceManga, mangaKey, chapterKey, workId, title, author,
    coverUrl, viewerHint, chapters, chapterIndex, chapterTitle, chapterNumber, chapterVolume,
    knownChapterKeys, backupCandidates, pageFraction, recovery } = session;
  return {
    online: true, sourceId, sourceName, sourceManga, mangaKey, chapterKey, workId, title, author,
    coverUrl, viewerHint, chapters, chapterIndex, chapterTitle, chapterNumber, chapterVolume,
    knownChapterKeys, backupCandidates, pageFraction, recovery,
    stableSourceId: session.stableSourceId || sourceId,
    stableMangaKey: session.stableMangaKey || mangaKey,
    startPage: session.currentPage, onlinePages: session.switchPages,
    expectedPageCount: session.switchPages?.length || session.pages.length || session.resumeAnchor?.count,
    visualAnchor: session.pages.length ? undefined : session.restoreVisualAnchor,
    resumeSecondHalf: session.splitHalf === 'second',
  };
}

export function mapReaderPage(page, fromCount, toCount) {
  const last = Math.max(0, toCount - 1);
  const index = Math.max(0, Math.round(Number(page) || 0));
  if (!fromCount) return Math.min(index, last);
  if (fromCount === 1 || !last) return 0;
  return Math.round(Math.min(index, fromCount - 1) * last / (fromCount - 1));
}

function number(value) {
  if (!/^\d+(?:\.\d+)?$/.test(String(value ?? '').trim())) return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

function titleKey(value) {
  const title = String(value || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
  // 保留小数点、上下篇等区别。空标题、编号占位符和泛称不能单独作为证据。
  if (!/\p{L}/u.test(title) || /^(?:无标题|未命名|未知|正篇|正文|番外篇?|特别篇|序章|终章|完结|untitled|unknown|extra|special|chapter|第?[\d.一二三四五六七八九十百零〇]+[话話章节卷巻集]|(?:ch(?:apter)?|vol(?:ume)?)\.?[\d.]+)$/.test(title)) return '';
  return title;
}

function chapterKind(value) {
  const title = String(value || '').normalize('NFKC').toLowerCase();
  if (/番外|外传|外傳|特别篇|特別篇|附录|附錄|加笔|加筆|\b(extra|special|bonus)\b/u.test(title)) return 'extra';
  if (/合刊|合本|合集|合订|合訂|\d+\s*[-~至]\s*\d+\s*[话話章]/u.test(title)) return 'combined';
  if (/上篇|上篇章|[（(]上[）)]/.test(title)) return 'first';
  if (/下篇|下篇章|[（(]下[）)]/.test(title)) return 'last';
  return 'main';
}

export function matchChapter(target, chapters) {
  const num = number(target.chapter_number);
  const volume = number(target.volume_number);
  const title = titleKey(target.title);
  const rows = chapters.map((ch, index) => ({
    index, num: number(ch?.chapter_number), volume: number(ch?.volume_number), title: titleKey(ch?.title),
  }));
  const kind = chapterKind(target.title);
  const byNumber = rows.filter((r) => num != null && r.num === num && chapterKind(chapters[r.index]?.title) === kind);
  const exact = byNumber.filter((r) => r.volume === volume);
  if (exact.length === 1 && (volume != null || byNumber.length === 1)) return exact[0].index;

  // 卷号缺失或同号多条时只接受唯一同名；标题不能推翻已知的卷号或话号冲突。
  const named = rows.filter((r) => title && r.title === title);
  if (named.length !== 1) return -1;
  const row = named[0];
  if (num != null && row.num != null && num !== row.num) return -1;
  if (volume != null && row.volume != null && volume !== row.volume) return -1;
  return row.index;
}

// 只在读者明确切章时读取目标版本的进度，不将书架的稳定身份或上一话的锚点带过来。
export async function chapterPosition(api, source, manga, chapter, signal, { offlineOnly = false } = {}) {
  const state = await api.getOnlineWorkState(source, manga, { silent: true, signal });
  return savedChapterPosition(state, source, manga, chapter, offlineOnly);
}

// Identity is checked by the caller. A chapter's own zero must win over the
// recent-work hint; unknown old fractions may use only the same page/count.
export function savedChapterFraction(row, last, page, count) {
  const valid = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
  if (row?.page_fraction != null) return valid(row.page_fraction) ? row.page_fraction : 0;
  if (!last || last.last_page !== page ||
      (count > 0 && last.last_page_count > 0 && last.last_page_count !== count)) return 0;
  return valid(last.last_page_fraction) ? last.last_page_fraction : 0;
}

export function savedChapterPosition(state, source, manga, chapter, offlineOnly = false) {
  const first = { page: 0, count: 0, fraction: 0 };
  const key = source.trim() + '::' + manga.trim();
  const work = state?.work;
  const row = Object.prototype.hasOwnProperty.call(state?.chapters ?? {}, chapter) ? state.chapters[chapter] : null;
  if (offlineOnly && (state?.work_key !== key || !state.chapters
      || (work && (work.work_key !== key || work.source_id !== source || work.manga_key !== manga))
      || (row && (row.work_key !== key || row.chapter_key !== chapter)))) {
    throw new Error('无法核对离线章节进度，请重试');
  }
  if (!state || [state.work_key, work?.work_key, row?.work_key].some(k => k != null && k !== key)
      || (work?.source_id != null && work.source_id !== source)
      || (work?.manga_key != null && work.manga_key !== manga)
      || (row?.chapter_key != null && row.chapter_key !== chapter)) {
    throw new Error('无法核对本话进度，请重试');
  }
  if (row?.completed || row?.explicitly_unread) return first;
  const last = work?.last_chapter_key === chapter ? work : null;
  if (!row && !last) return first;
  const page = row?.current_page ?? last?.last_page ?? 0;
  const count = row?.page_count || last?.last_page_count || 0;
  if (offlineOnly && (!Number.isSafeInteger(page) || page < 0 || !Number.isSafeInteger(count) || count < 0)) {
    throw new Error('离线章节进度异常，已保留原位置');
  }
  const fraction = savedChapterFraction(row, last, page, count);
  return { page, count, fraction, visualAnchor: row?.visual_anchor };
}

export function validateResumePages(pages, page, savedCount) {
  const count = Number(savedCount);
  if (page >= pages.length || (count > 0 && pages.length < count)) {
    throw new Error('来源返回的页数不足，已保留上次阅读位置。请稍后重试或换源。');
  }
}

export async function loadOnlinePages(api, source, manga, chapter, signal, anchor) {
  if (!chapter) throw new Error('该话缺少章节标识');
  const res = await api.getSourcePages(source, manga, chapter, { silent: true, preferOffline: true, signal });
  const pages = Array.isArray(res) ? res : res?.pages;
  if (!Array.isArray(pages) || !pages.some(hasImage)) throw new Error('该话暂无可显示图片');
  if (anchor && !hasImage(pages[mapReaderPage(anchor.page, anchor.count, pages.length)])) {
    throw new Error('该话对应页缺图');
  }
  return pages;
}

function hasImage(page) {
  return Boolean(page?.url?.trim?.() || page?.base64_data?.trim?.());
}

// 只在明确切章时新建预算。换源重开阅读器（包括手动切换后图片再次失败）继承访问记录。
export function recoveryChain(session) {
  return { visited: new Set([identity(session.sourceId, session.mangaKey)]), attempts: 0 };
}

export async function findReplacement(api, session, { index, manual, chain, anchor, signal, isCurrent }) {
  if (session.offlineOnly) return null;
  const ch = session.chapters[index];
  const current = index === session.chapterIndex;
  const target = {
    chapter_number: number(ch?.chapter_number) ?? (current ? number(session.chapterNumber) : null),
    volume_number: number(ch?.volume_number) ?? (current ? number(session.chapterVolume) : null),
    title: ch ? ch.title : session.chapterTitle,
  };
  // 原目录中反复使用的同名标题，也不能用作唯一证据。
  const title = titleKey(target.title);
  if (title && session.chapters.filter((c) => titleKey(c?.title) === title).length > 1) target.title = '';
  const candidates = manual ? [manual] : session.backupCandidates;
  let uncertain = false;
  let failure = '暂无更多可用备选源';
  for (const cand of candidates) {
    if (!isCurrent()) return null;
    const id = candidateId(cand);
    if (!manual) {
      if (chain.attempts >= MAX_BACKUPS) break;
      if (chain.visited.has(id)) continue;
      chain.attempts++;
      chain.visited.add(id);
    }
    const { source_id: sourceId, manga } = cand;
    try {
      const res = await api.getSourceChapters(sourceId, manga.key, { silent: true, signal });
      if (!isCurrent()) return null;
      const all = Array.isArray(res) ? res : res?.chapters || [];
      const state = await api.getOnlineWorkState?.(sourceId, manga.key, { silent:true, signal });
      if (!isCurrent()) return null;
      const chapters = [...groupRows(all, state?.reading_group)];
      // Sources disagree on whether the first row is the newest chapter.
      // Preserve the active reader's navigation direction across editions.
      const order = rows => {
        const numbered = rows.map(ch=>number(ch?.chapter_number)).filter(n=>n!=null);
        return Math.sign(numbered.at(-1)-numbered[0]);
      };
      if (order(chapters) * order(session.chapters) < 0) chapters.reverse();
      const chapterIndex = matchChapter(target, chapters);
      if (chapterIndex < 0) {
        uncertain = true;
        continue;
      }
      const next = chapters[chapterIndex];
      const chapterKey = next.key || next.id;
      const onlinePages = await loadOnlinePages(api, sourceId, manga.key, chapterKey, signal);
      if (!isCurrent()) return null;
      const startPage = mapReaderPage(anchor.page, anchor.count, onlinePages.length);
      chain.visited.add(id);
      const previous = {
        source_id: session.sourceId, source_name: session.sourceName || session.sourceId,
        manga: { ...session.sourceManga, key: session.mangaKey, title: session.title, viewer: session.viewerHint },
      };
      return {
        online: true, sourceId, mangaKey: manga.key, chapterKey, workId: `${sourceId}::${manga.key}`,
        sourceName: cand.source_name || sourceId, sourceManga: manga,
        stableSourceId: session.stableSourceId || session.sourceId,
        stableMangaKey: session.stableMangaKey || session.mangaKey,
        title: manga.title || session.title,
        author: manga.authors?.join(' / ') || manga.author || session.author,
        coverUrl: manga.cover_url || '',
        chapterNumber: number(next.chapter_number) ?? target.chapter_number,
        chapterVolume: number(next.volume_number) ?? target.volume_number,
        chapterTitle: next.title || (next.chapter_number != null ? `第 ${next.chapter_number} 话` : ''),
        chapters, chapterIndex, knownChapterKeys: all.map(c => c.key), viewerHint: manga.viewer || session.viewerHint,
        backupCandidates: readerCandidates([previous, ...session.backupCandidates], sourceId, manga.key),
        onlinePages, startPage, pageFraction: anchor.fraction, recovery: chain, resumeAnchor: anchor,
      };
    } catch (err) {
      if (!isCurrent()) return null;
      failure = err?.message || '备选源加载失败';
    }
  }
  throw new Error(uncertain ? '无法确认同一话，请返回作品详情手动选话' : failure);
}
