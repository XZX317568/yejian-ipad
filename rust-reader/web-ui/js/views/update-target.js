import { isRead } from './folio-chapter-catalog.js';
import { normalizeChaptersForReading } from './online-shelf.js';
import { downloadGroupKeys, groupRows } from './reading-group.js';
import { chapterCaption, offlineChapters } from './folio-offline.js';
import { savedChapterPosition } from './reader-failover.js';
import { linkedReaderOptions } from './folio-links.js';

export const changed = '追更范围已变化，请重新检查更新或打开章节。';
const invalid = () => { throw new Error(changed); };
const unique = keys => Array.isArray(keys) && keys.length &&
  keys.every(key => typeof key === 'string' && key.trim() === key && key.length) &&
  new Set(keys).size === keys.length;

function readScope(card, state) {
  const { source_id:source, manga_key:manga, work_key:id } = card;
  const { work, follow, chapters, reading_group:selection } = state || {};
  const group = follow?.group;
  if (!source || !manga || id !== source+'::'+manga || state?.work_key !== id ||
      work?.source_id !== source || work.manga_key !== manga || work.work_key !== id ||
      !work.in_library || !chapters || Array.isArray(chapters) || typeof chapters !== 'object' ||
      !unique(follow?.known_keys) || work.total_chapters !== follow.known_keys.length ||
      group?.name !== selection?.name || group?.name !== card.reading_group?.name) invalid();
  const known = new Set(follow.known_keys);
  if (follow.latest_key && !known.has(follow.latest_key)) invalid();
  if (group && (!group.name || !unique(group.keys) || group.keys.some(k => !known.has(k)) ||
      !Array.isArray(selection.chapter_keys) || !Number.isSafeInteger(follow.revision))) invalid();
  const selected = new Set(group ? group.keys : follow.known_keys);
  if (group?.latest_key && !selected.has(group.latest_key)) invalid();
  const keys = follow.known_keys.filter(k => selected.has(k));
  // Preserve source order, not the order of a possibly stale download hint.
  // If only the keys are available, the latest endpoint determines direction.
  const latest = group?.latest_key || follow.latest_key;
  const descending = keys[0] === latest || (latest === follow.latest_key && follow.known_keys[0] === latest);
  const ascending = keys[keys.length-1] === latest ||
    (latest === follow.latest_key && follow.known_keys[follow.known_keys.length-1] === latest);
  if (descending) keys.reverse();
  return { work, follow, states:chapters, keys, ordered:descending || ascending, selected };
}

function target(scope, keys, ordered) {
  const { work, states } = scope;
  let partial, first, unread = 0;
  for (const key of keys) {
    const row = Object.prototype.hasOwnProperty.call(states,key) ? states[key] : null;
    if (row && (row.work_key !== work.work_key || row.chapter_key !== key)) invalid();
    if (isRead(row)) continue;
    first ??= key;
    unread++;
    if (row?.explicitly_unread) continue;
    if (key === work.last_chapter_key) return key;
    if (row && row.page_count > 0 && (!partial || row.updated_at > partial.updated_at)) partial = row;
  }
  if (!unread) throw Error('已经读完了，请刷新追更。');
  return partial?.chapter_key || (ordered || unread === 1 ? first : null);
}

function options(card, state, chapters, key, offline) {
  const { source_id:source, manga_key:manga, work_key:id } = card;
  const { work } = state;
  const index = chapters.findIndex(c => c.key === key);
  const ch = chapters[index];
  if (!ch) invalid();
  const pos = savedChapterPosition(state,source,manga,key,offline);
  if (!Number.isSafeInteger(pos.page) || pos.page < 0 || !Number.isSafeInteger(pos.count) || pos.count < 0 ||
      (offline && (pos.page >= ch.pageCount || pos.count > ch.pageCount))) {
    throw Error('章节页数与进度不符，已保留阅读位置。');
  }
  return {
    ...linkedReaderOptions({...work,source_name:card.source_name},state.links),
    online:true, sourceId:source, mangaKey:manga, workId:id,
    title:work.title, author:work.author, coverUrl:work.cover_url || '', viewerHint:work.viewer,
    chapterKey:key, chapterTitle:chapterCaption(ch.title,ch.chapter_number,ch.volume_number),
    chapterNumber:ch.chapter_number, chapterVolume:ch.volume_number, chapterIndex:index, chapters,
    startPage:pos.page, expectedPageCount:pos.count, pageFraction:pos.fraction, visualAnchor:pos.visualAnchor,
    // Reading a notification is not a catalogue update or an edition switch.
    knownChapterKeys:[], backupCandidates:[], offlineOnly:offline, localBookId:ch.localBookId,
  };
}

export function localTarget(card, state, books, hidden) {
  const scope = readScope(card,state);
  const key = target(scope,scope.keys,scope.ordered);
  if (!key) return null;
  const downloads = offlineChapters(books,hidden,card.source_id,card.manga_key);
  const hints = downloadGroupKeys(state);
  const rows = new Map(downloads.filter(c=>!hints || hints.has(c.key)).map(c=>[c.key,c]));
  if (!rows.has(key)) return null;
  // Never offer the chapter beyond a hole as the automatic next chapter.
  const keys = scope.ordered ? scope.keys : [key];
  let start = keys.indexOf(key), end = start;
  while (start > 0 && rows.has(keys[start-1])) start--;
  while (end+1 < keys.length && rows.has(keys[end+1])) end++;
  return options(card,state,keys.slice(start,end+1).map(k=>rows.get(k)),key,true);
}

export function onlineTarget(card, state, directory) {
  const scope = readScope(card,state);
  const rows = directory?.chapters;
  if (directory?.source_id !== card.source_id || directory.manga_key !== card.manga_key ||
      !Array.isArray(rows) || !unique(rows.map(c=>c?.key))) invalid();
  const received = new Set(rows.map(c=>c.key));
  if (scope.follow.known_keys.some(k=>!received.has(k))) invalid();
  const known = new Set(scope.follow.known_keys);
  const selected = groupRows(rows,state.reading_group).filter(c=>known.has(c.key));
  if (selected.length !== scope.selected.size || selected.some(c=>!scope.selected.has(c.key) ||
      c.localBookId || (c.source_id != null && c.source_id !== card.source_id) ||
      (c.manga_key != null && c.manga_key !== card.manga_key))) invalid();
  const {chapters} = normalizeChaptersForReading(selected);
  const key = target(scope,chapters.map(c=>c.key),true);
  return options(card,state,chapters,key,false);
}
