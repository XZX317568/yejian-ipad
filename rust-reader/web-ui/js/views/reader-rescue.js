// Unlinked search results never enter the automatic failover queue. Only the
// reader's explicit choice can be promoted, after a separate page preview.
import { sourceLanguage } from './discover-aggregation.js';
import { editionName, editionWriters, groupEditions } from './folio-search.js';

export function canSeekEdition(session, incognito) {
  return Boolean(session.online && !session.offlineOnly && !session.migrationId
    && !session.privateReading && !incognito && session.sourceId && session.mangaKey
    && session.title?.trim() && session.title !== '阅读器');
}

export function rescueScope(session, sources) {
  const rows = new Map(sources.filter(s => s.id && s.enabled !== false).map(s => [s.id,s]));
  const base = rows.get(session.sourceId);
  const names = new Map();
  for (const s of rows.values()) {
    const name = s.name?.trim() || s.id;
    names.set(name, (names.get(name) || 0) + 1);
  }
  const lang = sourceLanguage(base?.lang);
  rows.delete(session.sourceId);
  const manga = { ...session.sourceManga, key:session.mangaKey, title:session.title };
  if (!editionWriters(manga).length && session.author) manga.authors = session.author.split(' / ');
  const original = { source_id:session.sourceId, lang, ecosystem:base?.ecosystem, manga };
  return { original, others:[...rows.values()].filter(s => {
    const other = sourceLanguage(s.lang);
    return !lang || !other || lang === other;
  }).map(s => {
    const name = s.name?.trim() || s.id;
    return {...s, displayName: names.get(name) > 1 ? name+' · '+s.id : name};
  }) };
}

function relation(original, hit) {
  const a = original.manga, b = hit.manga;
  if (!b?.key || !b.title || original.source_id === hit.source_id) return null;
  if (editionWriters(a).length && editionWriters(b).length) {
    return groupEditions([original,hit])[0]?.candidates.length === 2 ? 'author' : null;
  }
  const name = editionName(a.title);
  if (!/[\p{L}\p{N}]/u.test(name) || name !== editionName(b.title)) return null;
  return 'title';
}

export function rescueHits(original, sources, rows, linked) {
  const hits = [];
  const scope = new Map(sources.map(s => [s.id,s]));
  const key = c => JSON.stringify([c.source_id,c.manga.key]);
  const seen = new Set(linked.map(key));
  for (const row of rows) {
    const source = scope.get(row.id);
    if (!source) continue;
    for (const item of row.entries || []) {
      if (item.source_id !== row.id || !item.manga?.key || seen.has(key(item))) continue;
      const hit = {...item, lang:source.lang, source_name:source.name || item.source_name || row.id};
      const match = relation(original,hit);
      if (!match) continue;
      seen.add(key(item));
      hits.push({hit,match,displayName:source.displayName});
    }
  }
  return hits;
}

export async function checkRescue(client, original, hit, signal) {
  const result = await client.getSourceManga(hit.source_id,hit.manga.key,{signal,silent:true});
  const detail = result?.manga || result;
  const writers = detail && editionWriters(detail);
  const known = editionWriters(hit.manga);
  if (!detail?.title || detail.key !== hit.manga.key
      || editionName(detail.title) !== editionName(hit.manga.title)
      || (known.length && writers.length && !known.some(w=>writers.includes(w)))) {
    throw new Error('来源详情与搜索结果不符，请选择其他版本');
  }
  const manga = {...hit.manga,...detail};
  if (!writers.length && known.length) {
    manga.authors = hit.manga.authors;
    manga.author = hit.manga.author;
  }
  const candidate = {...hit,manga};
  if (!relation(original,candidate)) throw new Error('作者或书名不一致，请选择其他版本');
  return candidate;
}
