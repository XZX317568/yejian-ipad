// This is a user-selected slice of the reader's actual sequence. It is not
// the full catalogue and must never be sent back as a replacement catalogue.
import { chapterCaption, offlineChapters, offlineManifest, withChapterAliases } from './folio-offline.js';
import { downloadGroupKeys, groupName } from './reading-group.js';

const visibleKey = s => 'online::' + s.sourceId + '::' + s.mangaKey;
const active = new Set(['queued','downloading','paused','failed']);

export function canPack(s, incognito) {
  return Boolean(s.online && !s.offlineOnly && !s.privateReading && !incognito
    && !s.migrationId && s.sourceId && s.mangaKey && s.chapterKey);
}

export function packRoute(s) {
  const rows = s.chapters || [];
  const start = s.chapterIndex;
  const segment = rows[start]?.key === s.chapterKey
    ? rows.slice(start, start + 12)
    : [{key:s.chapterKey, title:s.chapterTitle, chapter_number:s.chapterNumber, volume_number:s.chapterVolume}];
  const seen = new Set();
  const route = [];
  for (const ch of segment) {
    if (!ch?.key?.trim() || ch.key !== ch.key.trim() || seen.has(ch.key)) break;
    seen.add(ch.key);
    route.push(ch);
  }
  return route;
}

export function packSizes(n) {
  if (n===3 || n===4) return Array.from({length:n},(_,i)=>i+1);
  return n > 0 ? [...new Set([1,3,6,12].map(k=>Math.min(k,n)))] : [];
}

// A chapter number can be shared by two parts or translators. Select by
// position in the reader's frozen route, never by parsing a display title.
export function packEndpoints(route) {
  return route.map((ch,i)=>{
    const title=chapterCaption(ch.title,ch.chapter_number,ch.volume_number);
    return [i===0?'本话':'共 '+(i+1)+' 话',title,ch.scanlator].filter(Boolean).join(' · ');
  });
}

const belongs = (s,t) => t?.source_id === s.sourceId && t.manga_key === s.mangaKey;
const unavailable = () => new Error('暂时无法核对下载，请刷新后重试。');

export async function packInventory(api, hidden, s, route, signal) {
  const opts = {silent:true, signal};
  const [queue, library, state] = await Promise.all([
    api.getDownloads(opts), api.getLibrary({},opts),
    api.getOnlineWorkState(s.sourceId,s.mangaKey,{...opts,fromUpdates:true}),
  ]);
  const tasks = queue?.tasks ?? queue;
  if (!Array.isArray(tasks) || !Array.isArray(library?.books)
      || state?.work_key !== s.sourceId+'::'+s.mangaKey || signal.aborted) throw unavailable();
  const vault = hidden();
  if (vault.has(visibleKey(s))) throw new Error('私密作品不能在这里下载。');
  const local = offlineChapters(withChapterAliases(library.books,tasks),vault,s.sourceId,s.mangaKey);
  const copies = new Map();
  for (const ch of local) if (!copies.has(ch.key)) copies.set(ch.key,ch);
  const pending = new Map();
  for (const t of tasks) {
    if (!belongs(s,t) || !active.has(t.status)) continue;
    if (!pending.has(t.chapter_key) || ['queued','downloading'].includes(t.status)) pending.set(t.chapter_key,t);
  }
  const group = state.reading_group;
  const groupKeys = downloadGroupKeys(state);
  return route.map(ch=>{
    const copy = copies.get(ch.key);
    const task = pending.get(ch.key);
    const allowed = !group?.name || (groupKeys.has(ch.key) && (!groupName(ch) || groupName(ch)===group.name));
    return {ch,copy,task,status:!allowed?'changed':copy?'ready':task?.status || 'missing'};
  });
}

export function packRequest(s,rows) {
  return {chapters:rows.filter(row=>row.status==='missing').map(({ch})=>({
    source_id:s.sourceId,manga_key:s.mangaKey,manga_title:s.title,
    chapter_key:ch.key,chapter_title:ch.title || chapterCaption('',ch.chapter_number,ch.volume_number) || ch.key,
    chapter_number:ch.chapter_number ?? null, volume_number:ch.volume_number ?? null,
    priority_read:false,
  }))};
}

export async function enqueuePack(api,s,rows,signal) {
  const payload = packRequest(s,rows);
  if (!payload.chapters.length || signal.aborted) return 0;
  const result = await api.enqueueDownload(payload,{silent:true,signal});
  const accepted = new Set();
  for (const task of result?.tasks || []) {
    if (belongs(s,task) && ['queued','downloading','completed'].includes(task.status)) accepted.add(task.chapter_key);
  }
  return payload.chapters.filter(c=>accepted.has(c.chapter_key)).length;
}

export async function verifyPack(api, hidden, s, rows, signal) {
  const files = new Map();
  const chapters = [];
  for (const {copy,ch,status} of rows) {
    if (signal.aborted || status !== 'ready' || !copy || ch.key !== copy.key || !belongs(s,copy)) throw unavailable();
    const id = copy.localBookId;
    if (!files.has(id)) {
      const pages = await api.getReaderPages(id,{silent:true,signal});
      files.set(id,pages);
    }
    if (!offlineManifest(copy,files.get(id))) throw new Error('下载页表不完整，仍留在原页。');
    chapters.push({...copy, title:chapterCaption(ch.title,ch.chapter_number,ch.volume_number)});
  }
  const vault = hidden();
  if (signal.aborted || !chapters.length || chapters[0].key!==s.chapterKey
    || vault.has(visibleKey(s)) || chapters.some(ch=>vault.has(ch.localBookId))) throw unavailable();
  return chapters;
}
