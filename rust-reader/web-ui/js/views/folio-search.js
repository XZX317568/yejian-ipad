import { api } from '../api.js';
import { buildDedupGroups, canTransfer } from './discover-aggregation.js';

const normalized = value => String(value || '').normalize('NFKC').toLowerCase()
  .replace(/[\s《》〈〉「」『』]/gu, '');
const names = manga => [manga.title, ...(Array.isArray(manga.aliases) ? manga.aliases : [])]
  .map(normalized).filter(name => /[\p{L}\p{N}]/u.test(name));
const writers = manga => (Array.isArray(manga.authors) ? manga.authors : [manga.author])
  .map(normalized).filter(name => name && !/^(未知|未知作者|佚名|unknown|n\/?a|-)$/.test(name));

export { writers as editionWriters, normalized as editionName };

function compatible(a, b, title) {
  // An alias cannot erase volume, sequel, language or extra markers on the actual title.
  if (normalized(a.manga.title) !== normalized(b.manga.title)) {
    const annotated = /番外|外[傳传]|[特別别]+篇|合刊|合本|续篇|續篇|[上下]篇|[0-9]+|第[一二三四五六七八九十百]+[卷部話话季]|[（(【[]|\b(?:special|extra|part|vol|volume|season|side story)\b/iu;
    if ([a,b].some(c=>annotated.test(String(c.manga.title).normalize('NFKC')))) return false;

  }
  return canTransfer({...a, manga:{...a.manga, title}}, {...b, manga:{...b.manga, title}});
}

export function groupEditions(entries, query = '') {
  const seen = new Set(), byTitle = new Map(), groups = [];
  const rank = (a,b) => (b.score ?? -1) - (a.score ?? -1)
    || a.source_id.localeCompare(b.source_id) || a.manga.key.localeCompare(b.manga.key);
  for (const entry of [...entries].sort(rank)) {
    const {manga,source_id} = entry;
    if (!source_id || !manga?.key) continue;
    const id = JSON.stringify([source_id,manga.key]);
    if (seen.has(id)) continue;
    seen.add(id);
    const titles = names(manga), authors = writers(manga);
    let group;
    for (const name of titles) {
      group = byTitle.get(name)?.find(g =>
        g.writers.some(w=>authors.includes(w)) && g.candidates.every(e=>compatible(e,entry,name))
        && g.candidates.some(e=>names(e.manga).includes(name)
          && [normalized(e.manga.title),normalized(manga.title)].includes(name)));
      if (group) break;
    }
    if (!group) {
      group = {title:manga.title, candidates:[], writers:authors, titles};
      groups.push(group);
    }
    group.writers = group.writers.filter(w=>authors.includes(w));
    group.candidates.push(entry);
    for (const name of titles) {
      if (!byTitle.has(name)) byTitle.set(name,[]);
      const bucket = byTitle.get(name);
      if (!bucket.includes(group)) bucket.push(group);
    }
  }
  const term = normalized(query);
  const relevance = g => g.candidates.some(c=>names(c.manga).includes(term)) ? 1 : 0;
  return groups.sort((a,b)=>relevance(b)-relevance(a) || b.candidates.length-a.candidates.length)
    .map(({title,candidates})=>({title,candidates}));
}

const failures = new Map([
  ['network', '连接失败'], ['cloudflare', '需要网页验证'], ['auth', '需要登录'],
  ['rate_limit', '请求过于频繁'], ['broken', '来源异常'], ['not_found', '资源不存在'],
]);

async function lookup(client, term, source, signal) {
  const { id } = source;
  const ctrl = new AbortController();
  const cancel = () => ctrl.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, 20000);
  let elapsed;
  try {
    const report = await client.globalSearch({ query: term, source_ids: [id], independent: true },
      { silent: true, signal: ctrl.signal });
    const result = report?.results?.find(r => r.source_id === id);
    if (ctrl.signal.aborted) return { error: '搜索超时' };
    if (Number.isFinite(result?.elapsed_ms) && result.elapsed_ms >= 0) elapsed = result.elapsed_ms;
    if (result?.error) return { error: failures.get(result.error.kind) || '搜索失败', elapsed };
    if (!Array.isArray(result?.entries)) return { error: '返回异常', elapsed };
    const entries = buildDedupGroups(report, [source]).flatMap(g => g.items)
      .filter(c => c.source_id === id && c.manga?.key);
    return { entries, elapsed };
  } catch {
    return { error: ctrl.signal.aborted ? '搜索超时' : '连接失败' };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

// One queue per query. Retries share the four slots, even while slower sources are running.
export function createSearch(query, sources, client = api) {
  const term = query.trim();
  const enabled = new Map();
  for (const source of sources) {
    if (term && source.id && source.enabled !== false && !enabled.has(source.id)) enabled.set(source.id, source);
  }
  const rows = Array.from(enabled.keys(), id => ({ id }));
  const queue = [];
  let running = 0;
  let groups = [];
  function snapshot() {
    const failed = rows.filter(row => row.error).length;
    const done = failed + rows.filter(row => row.entries).length;
    return { groups, done, failed, total: rows.length, rows: rows.slice() };
  }

  async function run({ signal, onUpdate, retry = false, index }) {
    if (signal?.aborted) return;
    rows.forEach((row, i) => {
      if (retry && (!row.error || (index != null && index !== i))) return;
      if (!retry && (row.pending || row.entries || row.error)) return;
      rows[i] = { id: row.id, pending: true };
      queue.push(i);
    });
    onUpdate(snapshot());
    async function worker() {
      running++;
      try {
        while (queue.length && !signal?.aborted) {
          const i = queue.shift();
          const { id } = rows[i];
          const start = performance.now();
          const result = await lookup(client, term, enabled.get(id), signal);
          if (signal?.aborted) return;
          rows[i] = { id, ...result, elapsed: result.elapsed ?? Math.round(performance.now() - start) };
          if (result.entries?.length) groups = groupEditions(rows.flatMap(r => r.entries || []), term);
          onUpdate(snapshot());
        }
      } finally {
        running--;
      }
    }
    await Promise.all(Array.from({ length: Math.min(4 - running, queue.length) }, worker));
    if (!signal?.aborted) return snapshot();
  }
  return { run, snapshot };
}

export function searchWorks({ query, sources, client, signal, onUpdate }) {
  return createSearch(query, sources, client).run({ signal, onUpdate });
}
