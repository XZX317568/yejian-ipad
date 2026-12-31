// No catalogue request leaves the device just because the shelf was opened.
import { matchOrigins, matchManga, directKey } from './migration-match.js';

export const usable = s => Boolean(s?.id) && s.enabled !== false && s.installed !== false;
export const groupId = o => JSON.stringify([o.format, String(o.source_id || o.source || '')]);
export const localOrigin = o => String(o.source_id) === '0' || /^(?:local|本地源?)$/i.test(o.source || '');
export const originLabel = o => localOrigin(o) ? '本地漫画' : o.source || (o.source_id ? `来源 ${o.source_id}` : '未知来源');
export const siteLabel = s => [s.name || s.id, s.lang, s.server_id].filter(Boolean).join(' · ');
export const directionLabel = v => ({ rtl: '从右到左', ltr: '从左到右', vertical: '上下滚动' })[v] || '';

// A Venera shelf made by older Sumi versions may only have a ComicType number.
// Use the same algorithm as the parser. A collision must never pick a plugin.
function veneraType(key) {
  let n = 0;
  for (let i = 0; i < key.length; i++) {
    n = Math.imul(n + key.charCodeAt(i), 1025);
    n ^= n >>> 6;
  }
  n = Math.imul(n, 9);
  n ^= n >>> 11;
  return String((Math.imul(n, 32769) & 0x3fffffff) || 1);
}

function hostOf(value) {
  try { return /^https?:\/\//i.test(value) ? new URL(value).host : ''; } catch { return ''; }
}

// Cache by original source and website, never by work title. A relative URL and
// an absolute URL are different evidence, as are two sites with the same name.
export function catalogue(inventory = {}, rules = []) {
  const sources = (inventory.sources || []).filter(s => s.id && s.installed !== false);
  const byId = new Map(sources.map(s => [s.id, s]));
  const preferences = new Map(rules.map(r => [groupId(r), r.target]));
  const keys = new Map();
  for (const source of sources) {
    if (source.js_dialect !== 'yejian_venera' || !/^js:[a-zA-Z0-9_-]{1,96}$/.test(source.id)) continue;
    const key = source.id.slice(3), type = veneraType(key);
    keys.set(type, keys.has(type) ? '' : key);
  }
  const cache = new Map();
  function inspect(raw) {
    const id = groupId(raw);
    const key = raw.format === 'VeneraNext' && (!raw.source || raw.source === `Venera/${raw.source_id}`)
      ? keys.get(String(raw.source_id)) : '';
    const origin = key ? { ...raw, source: key } : raw;
    const target = preferences.get(id);
    const cacheKey = JSON.stringify([id, origin.source, hostOf(origin.url), hostOf(origin.key), Boolean(origin.url || origin.key)]);
    // Only cache ordinary relative paths or works with no public path. Absolute
    // and irregular locators always get individual validation (including queries).
    const simple = [origin.url, origin.key].every(x => !x || (/^\/?[\w-]+(?:\/[\w-]+)*\/?$/.test(x) && x !== '/'));
    let matches = simple ? cache.get(cacheKey) : null;
    if (!matches) {
      matches = matchOrigins({ origins: [origin] }, sources).map(({source,confidence,reason}) => ({source,confidence,reason}));
      if (simple) cache.set(cacheKey, matches);
    }
    const exact = matches.filter(c => c.confidence === 'exact');
    const source = target ? byId.get(target) : exact.length === 1 ? exact[0].source : null;
    const reason = target ? '已指定' : exact[0]?.reason || matches[0]?.reason || '';
    return { id, origin, target, matches, source, reason, local: localOrigin(raw) };
  }
  function resolve(work) {
    const entries = (work.origins || []).map(inspect);
    const bound = byId.get(work.binding?.source_id);
    const ready = entries.filter(c => !c.local && usable(c.source));
    const unique = new Set(ready.map(c => c.source.id));
    const preferred = ready.find(c => c.target) || ready[0];
    // A manual binding, even when offline, always gets first refusal. With two
    // valid origins show both so the person chooses which one receives the title.
    const pick = !work.binding && unique.size === 1 ? preferred : null;
    let label = '待补源';
    if (work.binding) label = usable(bound) ? `已绑定 · ${siteLabel(bound)}` : '已绑来源不可用';
    else if (pick) label = `${pick.target ? '已指定' : '已匹配'} · ${siteLabel(pick.source)}`;
    else if (ready.length) label = '多个原源可选';
    else if (entries.every(c => c.local)) label = '本地漫画';
    else if (entries.some(c => c.source)) label = '来源已停用';
    else if (entries.some(c => c.matches.some(m => m.source))) label = '待确认来源';
    return { entries, bound, pick, label, ready, missing: !usable(bound) && !pick };
  }
  return { inventory, sources, byId, inspect, resolve };
}

export async function loadCatalogue(api, signal) {
  const [inventory, choices] = await Promise.all([
    api.getSources({ signal, silent: true }),
    api.getOriginPreferences?.({ signal }),
  ]);
  return catalogue(inventory, choices?.rules || []);
}

export function sourceGroups(works, index) {
  const groups = new Map();
  for (const work of works) {
    const seen = new Set();
    for (const item of index.resolve(work).entries) {
      const { id, origin, source, matches } = item;
      let group = groups.get(id);
      if (!group) {
        group = { ...item, count: 0, boundCount: 0, candidates: new Map(), matched: true };
        groups.set(id, group);
      }
      if (!seen.has(id)) {
        group.count++;
        if (work.binding) group.boundCount++;
        seen.add(id);
      }
      if (group.source?.id !== source?.id || !usable(source)) group.matched = false;
      if (!group.origin.source && origin.source) group.origin = origin;
      for (const m of matches) if (m.source) group.candidates.set(m.source.id, m.source);
    }
  }
  return [...groups.values()].sort((a,b) => Number(a.local) - Number(b.local) || Number(a.matched) - Number(b.matched) || b.count - a.count);
}

export function alternatives(work, index) {
  const current = work.binding?.source_id;
  const matching = new Set(index.resolve(work).entries.flatMap(c => c.matches.map(m => m.source?.id)));
  const score = s => (matching.has(s.id) ? 6 : 0) + (({healthy: 3, degraded: 1, broken: -2, offline: -2})[s.health] ?? 0);
  return index.sources.filter(s => usable(s) && s.id !== current).sort((a,b) => score(b) - score(a));
}

// Called by an explicit tap. Try a verified Aidoku or Venera key first, otherwise only the
// chosen source gets the title. Ambiguity falls back to the normal result list.
export async function checkWork(work, item, api, signal) {
  const { source, origin } = item;
  if (signal.aborted || !usable(source)) return { rows: [], match: null };
  const opts = { signal, silent: true };
  const key = directKey(origin, source);
  if (key) {
    try {
      const result = await api.getSourceManga(source.id, key, opts);
      if (signal.aborted) return { rows: [], match: null };
      const manga = result?.manga || result;
      const match = matchManga(work, origin, source, [manga]);
      if (match && match.title && match.key === key) return { rows: [match], match };
    } catch (err) { if (signal.aborted || err.name === 'AbortError') throw err; }
  }
  if (signal.aborted) return { rows: [], match: null };
  const page = await api.browseSource(source.id, { query: work.title, page: 1 }, opts);
  if (signal.aborted) return { rows: [], match: null };
  const rows = (page?.entries || []).filter(m => m.key?.trim?.() && m.title && (!m.source_id || m.source_id === source.id));
  const match = matchManga(work, origin, source, rows);
  return { rows, match };
}

// Only same-site, public covers can be requested, and only after the user has
// opted in. Use the embedded image route so the WebView never leaves the app.
export function shelfCover(work, mapped, api) {
  if (!work.cover || !/^https:\/\//i.test(work.cover) || /[?#\\\s]/.test(work.cover)) return '';
  const sources = [mapped.bound, ...mapped.ready.map(r => r.source)].filter(usable);
  try {
    const url = new URL(work.cover);
    if (url.username || url.password || url.port || !url.hostname.includes('.') || /(?:^|\.)(?:local|localhost|internal|lan)$|^[.0-9]+$/i.test(url.hostname)) return '';
    const source = sources.find(s => /^https:\/\//i.test(s.base_url) && hostOf(s.base_url) === url.host);
    if (!source || !work.id) return '';
    return api.migrationCoverUrl(work.id, source.id);
  } catch { return ''; }
}
