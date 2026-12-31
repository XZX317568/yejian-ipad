// 范围是迁入书架的完整快照、getSources() 和用户选定的 { format, source_id, target }。
// 只在用户确认查询范围后向已校验的目标发送查询，把原 payload 和未过滤的
// 响应交给 match。换目标、服务器配置或书架快照后，旧结果作废。

import { aidokuId } from './migration-match.js';

const list = value => Array.isArray(value) ? value : [];
const text = value => typeof value === 'string' ? value.trim() : '';
const label = value => text(value).normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ');
const local = /^(?:local(?: source)?|本地源?)$/;
const decision = (status, reason, rows = [], match = null) => ({ status, reason, rows, match });

function validId(id) {
  if (typeof id !== 'string' || !/^-?[1-9]\d{0,18}$/.test(id)) return false;
  return BigInt.asIntN(64, BigInt(id)).toString() === id;
}

function validMangaKey(key) {
  // Suwayomi MangaType.id 是 Int；这个值只作后续查询参数，绝不作原作品地址。
  return validId(key) && key[0] !== '-' && BigInt(key) <= 2147483647n;
}

// keiyoushi/extensions@582c639 index.json；extensions-source@f8f1cfa MangaDex.kt:204,240,329,390。
// id:<UUID> 走 ids[]=UUID 的精确查询，旧实现 dba42a0 也支持。普通标题搜索永远不自动匹配：
// Rust 把上游缺失的分页也映射成 false。仅比较原生相对路径，绝不从网页 realUrl 倒推 key。
const dexPath = /^\/manga\/([a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})$/;
const dexLanguages = new Map([
  ['6404943692147160087', 'all'], ['5148895169070562838', 'zh-Hans'],
  ['1493666528525752601', 'zh-Hant'], ['2499283573021220255', 'en'], ['1411768577036936240', 'ja'],
]);

function mangaDexUuid(origin, source) {
  const { source_id: id, url, key } = origin;
  if (source.base_url !== 'https://mangadex.org' || !dexLanguages.has(id) || dexLanguages.get(id) !== source.lang
    || typeof url !== 'string' || url !== key || url !== url.trim()) return '';
  return dexPath.exec(url)?.[1] || '';
}

function uniqueSource(inventory, source, id) {
  const server = source.server_id;
  return source.ecosystem === 'suwayomi_mihon' && typeof server === 'string' && /^[^:\s]+$/.test(server)
    && source.id === `mihon:${server}:${id}`
    && list(inventory.suwayomi_servers).filter(s => s?.id === server).length === 1
    && inventory.sources.filter(s => /^mihon:[^:\s]+:(-?\d+)$/.exec(s?.id)?.[1] === id).length === 1;
}

// 书名和作者只能否决，不能给缺失的地址补证。Komikku 将作者和画师合存在 authors。
function compatible(work, manga) {
  const title = label(work.title);
  if (!title || title === 'untitled' || title !== label(manga.title)) return false;
  const names = new Set(list(work.authors).flatMap(n => text(n).split(/[,;]/)).map(label).filter(Boolean));
  const people = new Set([...list(manga.authors), ...list(manga.artists)].map(label).filter(Boolean));
  return !names.size || !people.size || (names.size === people.size && [...names].every(n => people.has(n)));
}

// 一个来源组建一次索引，筛选/限量在此后做，以免漏掉筛选范围外的同址记录和已绑定作品。
export function batchMatcher(works, inventory, choice) {
  const { format, source_id: id, target } = choice || {};
  const destinations = list(inventory?.sources).filter(s => s?.id === target);
  const source = destinations.length === 1 ? destinations[0] : null;
  const selectable = (format === 'Aidoku' ? aidokuId(id) : ['Komikku', 'VeneraNext'].includes(format) && validId(id))
    && text(target) && source?.enabled === true && source.installed !== false;
  const original = selectable && format === 'Komikku' && uniqueSource(inventory, source, id);
  const group = new Map(), seen = new Set(), reused = new Set(), bound = new Set();
  for (const work of list(works)) {
    if (work?.binding && work.binding.source_id === target) bound.add(work.binding.manga_key);
    for (const origin of list(work?.origins)) {
      if (!origin || origin.format !== format || origin.source_id !== id) continue;
      group.set(work, origin);
      if (seen.has(origin.url)) reused.add(origin.url);
      seen.add(origin.url);
    }
  }

  function exactUuid(work) {
    const origin = group.get(work);
    return original && work.origins.length === 1 && !reused.has(origin.url) ? mangaDexUuid(origin, source) : '';
  }

  function request(work) {
    const origin = group.get(work);
    if (!selectable || !origin || local.test(label(origin.source)) || work.binding !== null
      || !text(work.id) || !text(work.title)) return null;
    const uuid = exactUuid(work);
    return { query: uuid ? `id:${uuid}` : work.title, page: 1 };
  }

  function match(work, payload, page) {
    const expected = request(work);
    if (!expected) return decision('skip', '已绑定、非本组或来源不可用');
    if (payload?.page !== 1 || payload.query !== expected.query || Object.keys(payload).length !== 2
      || !Array.isArray(page?.entries)) {
      return decision('manual', '缺少本书的首次查询结果');
    }
    const rows = page.entries.filter(m => m?.source_id === target && text(m.key) && text(m.title));
    const manual = reason => decision('manual', reason, rows);
    if (page.has_next_page !== false || rows.length !== page.entries.length) return manual('结果不完整或来源不一致');
    if (!rows.length) return decision('missing', '暂时查不到');
    const uuid = exactUuid(work);
    if (!uuid) return manual('未能按已核实的原源和作品 ID 精确查询');
    const [manga] = rows;
    if (rows.length !== 1 || manga.url !== `/manga/${uuid}`) return manual('原作品地址未唯一命中');
    if (!validMangaKey(manga.key)) return manual('服务器作品编号不可用');
    if (bound.has(manga.key)) return manual('服务器作品已绑定其他书');
    if (!compatible(work, manga)) return manual('作品资料有冲突');
    return decision('ready', '原源、服务器与作品路径唯一一致', rows, manga);
  }

  return { target, request, match };
}
