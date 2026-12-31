// Keep backend group boundaries. A normalized title is a search key, not a work ID.
const list = (v) => Array.isArray(v) ? v : [];
const itemId = (sid, key) => JSON.stringify([sid, String(key)]);
const groupItems = (g) => list(g.items ?? g.entries ?? g.sources);
const sourceId = (item) => item.source_id || item.sourceId;

const ecosystemNames = {
  aidoku_wasm: 'Aidoku', suwayomi_mihon: 'Mihon', js_extension: 'JS', opds_server: 'OPDS',
};

export function buildDedupGroups(report, sources = []) {
  const metadata = new Map(sources.map((s) => [s.id, s]));
  const results = list(report?.results);
  const raw = new Map();
  const seen = new Set();
  const groups = [];
  for (const result of results) {
    for (const manga of list(result.entries)) {
      raw.set(itemId(result.source_id, manga.key), { result, manga });
    }
  }

  function addGroup(group, entries) {
    const items = [];
    for (const entry of entries) {
      const sid = sourceId(entry);
      const key = entry.manga?.key ?? entry.key ?? entry.manga_key;
      if (!sid) continue;
      const id = itemId(sid, key);
      const keyed = key != null && String(key).trim() !== '';
      if (keyed && seen.has(id)) continue;
      if (keyed) seen.add(id);
      const match = keyed && raw.get(id);
      const manga = match?.manga || entry.manga || { ...entry, key };
      const meta = metadata.get(sid);
      const ecosystem = entry.ecosystem || match?.result?.ecosystem || meta?.ecosystem;
      const status = entry.probe_status || 'unverified';
      items.push({
        source_id: sid,
        source_name: entry.source_name || entry.sourceName || match?.result?.source_name || meta?.name || sid,
        ecosystem,
        eco_short: ecosystemNames[ecosystem] || ecosystem || '其他',
        lang: meta?.lang || '',
        site_key: entry.site_key || '',
        score: Number.isFinite(entry.score) ? entry.score : null,
        is_recommended: Boolean(entry.is_recommended),
        probe_status: status,
        // Older servers used default-healthy even with no reading evidence.
        reasons: entry.probe_status ? list(entry.reasons) : ['阅读未验证'],
        manga,
      });
    }
    if (!items.length) return;
    const cover = items.find((i) => i.manga.cover_url);
    const sourceCount = new Set(items.map((i) => i.source_id)).size;
    const siteCount = items.every((i) => i.site_key)
      ? new Set(items.map((i) => i.site_key)).size
      : (Number.isInteger(group.site_count) && group.site_count > 0 ? group.site_count : null);
    groups.push({
      key: JSON.stringify([groups.length, items[0].source_id, items[0].manga.key]),
      title: group.canonical_title || group.title || items[0].manga.title || '未命名作品',
      cover_url: cover?.manga.cover_url || group.cover_url,
      cover_source_id: cover?.source_id || group.cover_source_id,
      ecosystems: [...new Set(items.map((i) => i.eco_short))],
      sourceCount, siteCount, isDuplicate: sourceCount > 1, items,
    });
  }

  for (const group of list(report?.dedup_groups)) {
    addGroup(group, groupItems(group));
  }
  // Partial/old reports, punctuation-only titles and missing keys are still
  // accessible. Never append them to an unrelated ranked failover chain.
  for (const result of results) {
    for (const manga of list(result.entries)) {
      addGroup({}, [{ source_id: result.source_id, source_name: result.source_name, ecosystem: result.ecosystem, manga }]);
    }
  }
  return groups;
}

// A retry replaces one adapter's hits. Its response cannot rank against the
// other adapters, so keep new groups separate until the next global search.
export function mergeRetry(previous, retry) {
  const updated = new Map(retry.results.map((r) => [r.source_id, r]));
  const retained = list(previous.dedup_groups).flatMap((group) => {
    const items = groupItems(group).filter((i) => !updated.has(sourceId(i)));
    if (items.length === groupItems(group).length) return [group];
    return items.length ? [{ items }] : [];
  });
  const results = new Map(previous.results.map((r) => [r.source_id, r]));
  for (const [sid, result] of updated) results.set(sid, result);
  return { ...previous, results: [...results.values()], dedup_groups: [...retained, ...list(retry.dedup_groups)] };
}

// Automatic handoff is stricter than visual grouping. Preserve numbers,
// editions, part/volume suffixes and meaningful text inside brackets.
const compact = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const workTitle = (m) => String(m?.title || '').normalize('NFKC').toLowerCase()
  .replace(/[【[(]\s*(?:完整版|高清|完结|连载中)\s*[】\])]/gu, '')
  .replace(/[\s《》〈〉「」『』]/gu, '');
const authors = (m) => list(m.authors ?? (m.author ? [m.author] : [])).map(compact)
  .filter((a) => a && !['未知', '佚名', '未知作者', 'unknown', 'na'].includes(a));
export const sourceLanguage = (s) => {
  const code = String(s || '').trim().toLowerCase().replaceAll('_', '-');
  if (['multi', 'all', 'other', 'unknown', 'und'].includes(code)) return '';
  if (['zh-cn', 'zh-sg'].includes(code)) return 'zh-hans';
  if (['zh-tw', 'zh-hk'].includes(code)) return 'zh-hant';
  return code === 'jp' ? 'ja' : code;
};

export function canTransfer(primary, candidate, detail = null) {
  if (!candidate?.manga?.key || candidate.source_id === primary.source_id) return false;
  const a = sourceLanguage(primary.lang);
  const b = sourceLanguage(candidate.lang);
  if (a && b && a !== b) return false;
  const books = [primary.manga, candidate.manga];
  if (detail) books.push(detail);
  const title = workTitle(primary.manga);
  if (!compact(title) || books.some((book) => workTitle(book) !== title)) return false;
  const known = books.map(authors).filter((names) => names.length);
  if (known.length > 1 && !known[0].some((name) => known.every((names) => names.includes(name)))) return false;
  // Separate private catalogues may both have files with a generic basename.
  if (primary.ecosystem === 'opds_server' && candidate.ecosystem === 'opds_server') {
    return authors(primary.manga).length > 0 && authors(candidate.manga).length > 0;
  }
  return true;
}
