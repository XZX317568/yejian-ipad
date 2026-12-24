// 在线阅读只在 discover 提供的同作品候选中查找。所有页码均为逻辑页（从 0 开始）。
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

export function matchChapter(target, chapters) {
  const num = number(target.chapter_number);
  const volume = number(target.volume_number);
  const title = titleKey(target.title);
  const rows = chapters.map((ch, index) => ({
    index, num: number(ch?.chapter_number), volume: number(ch?.volume_number), title: titleKey(ch?.title),
  }));
  const byNumber = rows.filter((r) => num != null && r.num === num);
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

export async function loadOnlinePages(api, source, manga, chapter, signal, anchor) {
  if (!chapter) throw new Error('该话缺少章节标识');
  const res = await api.getSourcePages(source, manga, chapter, { silent: true, signal });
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
      const chapters = Array.isArray(res) ? res : res?.chapters;
      const chapterIndex = Array.isArray(chapters) ? matchChapter(target, chapters) : -1;
      if (chapterIndex < 0) {
        uncertain = true;
        continue;
      }
      const next = chapters[chapterIndex];
      const chapterKey = next.key || next.id;
      const onlinePages = await loadOnlinePages(api, sourceId, manga.key, chapterKey, signal, anchor);
      if (!isCurrent()) return null;
      const startPage = mapReaderPage(anchor.page, anchor.count, onlinePages.length);
      chain.visited.add(id);
      const previous = {
        source_id: session.sourceId, source_name: session.sourceId,
        manga: { key: session.mangaKey, title: session.title, viewer: session.viewerHint },
      };
      return {
        online: true, sourceId, mangaKey: manga.key, chapterKey, workId: `${sourceId}:${manga.key}`,
        title: manga.title || session.title,
        chapterNumber: number(next.chapter_number) ?? target.chapter_number,
        chapterVolume: number(next.volume_number) ?? target.volume_number,
        chapterTitle: next.title || (next.chapter_number != null ? `第 ${next.chapter_number} 话` : ''),
        chapters, chapterIndex, viewerHint: manga.viewer || session.viewerHint,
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
