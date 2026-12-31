// 只比较迁入书架和统一源返回的公开字段。候选保留原对象，启用状态由调用方处理。
const text = value => typeof value === 'string' ? value.trim() : '';
const normalized = value => text(value).normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ');
const list = value => Array.isArray(value) ? value : [];
const isAidoku = origin => origin?.format === 'Aidoku';
export const aidokuId = id => typeof id === 'string' && id !== '0' && id !== 'local'
  && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/.test(id);
const isVenera = origin => ['veneranext', 'venera'].includes(normalized(origin?.format));
const local = origin => origin?.source_id === '0' || origin?.source_id === 0
  || ['local', 'local source', '本地', '本地源'].includes(normalized(origin?.source));

// Komikku 的 source_id 是有符号 i64。不要把字符串途经 Number，或尝试恢复已舍入的值。
function mihonId(origin) {
  if (normalized(origin?.format) !== 'komikku') return '';
  const raw = origin.source_id;
  const id = Number.isSafeInteger(raw) ? String(raw) : text(raw);
  if (!/^-?[1-9]\d{0,18}$/.test(id)) return '';
  const n = BigInt(id);
  return BigInt.asIntN(64, n) === n ? id : '';
}

function originalSource(origin, source) {
  const id = text(source?.id);
  if (isAidoku(origin)) return aidokuId(origin.source_id) && source?.id === 'aidoku:' + origin.source_id
    && (!source.ecosystem || source.ecosystem === 'aidoku_wasm');
  const mihon = /^mihon:([^:\s]+):(-?\d+)$/.exec(id);
  if (mihon) return (!source.ecosystem || source.ecosystem === 'suwayomi_mihon')
    && (source.server_id == null || source.server_id === mihon[1]) && mihonId(origin) === mihon[2];
  // Venera 的 source_id 是 ComicType 哈希。只有 source 中已还原的原 key 可对应 js:<id>。
  const key = text(origin?.source);
  return isVenera(origin) && source?.js_dialect === 'yejian_venera'
    && (!source.ecosystem || source.ecosystem === 'js_extension')
    && /^[a-z0-9][a-z0-9_-]{0,95}$/i.test(key) && !/[-_]$/.test(key)
    && id.toLowerCase() === `js:${key.toLowerCase()}`;
}

// 区分缺失、相对路径与不可用地址。绝不把解析失败的绝对地址降格为相对路径。
function locator(value) {
  const raw = text(value);
  if (!raw) return { host: '', path: '' };
  if (/[\x00-\x1f\x7f\\]/.test(value) || /(?:^|\/)(?:\.|%2e){1,2}(?:[/?#]|$)/i.test(raw)) return null;
  const absolute = /^(?:https?:)?\/\//i.test(raw);
  if (!absolute && /^[^/?#]*[:@]/.test(raw)) return null;
  try {
    if (absolute && !/^(?:https?:)?\/\/[^\s/%@?#]+(?:[/?#]|$)/i.test(raw)) return null;
    const url = new URL(raw, 'https://relative.invalid');
    const host = absolute ? url.host : '';
    if (absolute && (!url.hostname.includes('.') || /(?:^|\.)(?:localhost|local)\.?$|^\d+\.\d+\.\d+\.\d+$/i.test(url.hostname))) return null;
    const path = url.pathname.replace(/\/+$/, '');
    // store::locator 保留这些数字参数。不得把 /reader?id=1 和 ?id=2 合并。
    const query = [];
    for (const [name, id] of url.searchParams) {
      if (/^(?:id|mid|cid|manga_id|comic_id|chapter_id)$/.test(name) && /^\d{1,20}$/.test(id)) {
        query.push(`${name}=${id}`);
      } else if (!/^(?:utm_\w+|ref|token|signature|expires)$/i.test(name)) return { host, path: '' };
    }
    return { host, path: query.length ? `${path}?${query.sort().join('&')}` : path };
  } catch {
    return null;
  }
}

function originLocator(origin) {
  const url = locator(origin.url);
  const key = origin.url === origin.key ? url : locator(origin.key);
  if (!url || !key || (url.host && key.host && url.host !== key.host)) return null;
  return { host: url.host || key.host, path: text(origin.url) ? url.path : key.path };
}

function evidence(origin, source, address = originLocator(origin)) {
  const base = locator(source.base_url);
  const host = address?.host;
  const conflict = !address || !base || (text(source.base_url) && !base.host)
    || (host && base.host && host !== base.host);
  const original = originalSource(origin, source);
  const site = !conflict && host && host === base.host;
  return { original, site, conflict, originHost: host, host: host || base?.host, path: address?.path };
}

export function matchOrigins(work, sources) {
  return list(work?.origins).flatMap(origin => {
    const none = reason => [{ origin, source: null, confidence: 'none', reason }];
    if (!origin || local(origin)) return none('本地作品没有在线原源');
    const name = normalized(origin.source);
    const address = originLocator(origin);
    const candidates = [];
    for (const source of list(sources)) {
      if (!text(source?.id)) continue;
      const info = evidence(origin, source, address);
      if (info.original || info.site || (name && name === normalized(source.name))) {
        candidates.push({ source, ...info });
      }
    }
    if (!candidates.length) return none('未找到对应的原源');
    const originals = candidates.filter(c => c.original).length;
    const sites = candidates.filter(c => c.site).length;
    return candidates.map(({ source, original, site, conflict, path }) => {
      let confidence = 'suggested';
      let reason = '仅来源同名，请核对';
      if (conflict) reason = '站点地址异常或不一致，请核对';
      else if (original) {
        if (originals === 1) {
          confidence = 'exact';
          reason = isAidoku(origin) ? 'Aidoku 原源 ID 一致'
            : isVenera(origin) ? 'Venera 原插件标识一致' : 'Mihon 原源 ID 一致';
        } else reason = '多个来源使用相同原标识，请选择';
      } else if (site) {
        const differentId = isAidoku(origin) || (normalized(origin.format) === 'komikku' && source.id.startsWith('mihon:'))
          || (isVenera(origin) && source.id.startsWith('js:'));
        if (!originals && sites === 1 && path && !differentId) confidence = 'exact';
        reason = sites > 1 ? '同站有多个来源，请核对语言和服务器' : '原作品与来源站点一致';
      }
      return { origin, source, confidence, reason };
    });
  });
}

// 仅供调用方进一步查询详情。禁止传入绝对地址、协议相对地址、转义序列和目录跳转。
export function directKey(origin, source) {
  if ((!isVenera(origin) && !isAidoku(origin)) || local(origin) || !originalSource(origin, source)) return '';
  const key = text(origin.key);
  if (!key || key !== origin.key || key.length > 1024 || !/^\/?[\w.~-]+(?:\/[\w.~-]+)*\/?$/.test(key)) return '';
  if (key.split('/').some(part => part === '.' || part === '..')) return '';
  return evidence(origin, source).conflict ? '' : key;
}

function authors(values) {
  const names = list(values).map(normalized);
  if (!names.length || names.some(n => !/[\p{L}\p{N}]/u.test(n) || /^(?:unknown|未知|未知作者|佚名|暂无|无|n\/a)$/.test(n))) return '';
  return JSON.stringify([...new Set(names)].sort());
}

function sameLocator(info, source, manga, key) {
  if (!info || info.conflict) return false;
  // Suwayomi 的 key 通常是服务器数据库 ID。即使数字相同也只能比较作品 url。
  const mihon = source.id.startsWith('mihon:') || source.ecosystem === 'suwayomi_mihon';
  const raw = text(manga.url) || (!mihon && manga.key.includes('/') ? manga.key : '');
  const item = locator(raw);
  if (!item || (item.host && info.host && item.host !== info.host)) return false;
  if (key && key === manga.key) return true;
  if (!info.path || item.path !== info.path) return false;
  return info.original || info.site || (item.host && item.host === info.originHost);
}

export function matchManga(work, origin, source, mangas) {
  if (!text(source?.id)) return null;
  const info = origin && !local(origin) ? evidence(origin, source) : null;
  const key = info?.original ? directKey(origin, source) : '';
  const title = normalized(work?.title);
  const names = authors(work?.authors);
  const located = [], described = [];
  for (const manga of list(mangas)) {
    if (!text(manga?.key) || (manga.source_id != null && manga.source_id !== source.id)) continue;
    if (key && isAidoku(origin) && manga.key !== key) continue;
    if (sameLocator(info, source, manga, key)) located.push(manga);
    if (title && title !== 'untitled' && names && title === normalized(manga.title)
      && names === authors(manga.authors)) described.push(manga);
  }
  if (isAidoku(origin) && (!info?.original || info.conflict)) return null;
  if (!located.length) return !isAidoku(origin) && described.length === 1 ? described[0] : null;
  if (located.length !== 1) return null;
  const [match] = located;
  // 同一个公开地址可能被不同卷复用。资料明确指向另一条时也不自动选择。
  if (described.length && !described.includes(match)) return null;
  const other = normalized(match.title);
  if (title && other && title !== other) {
    const volumes = value => value.match(/(?:第\s*)?[0-9一二三四五六七八九十百]+\s*[卷巻册冊]|\bvol(?:ume)?\.?\s*\d+/gu);
    if (volumes(title) || volumes(other) || title.replace(/\d+/g, '#') === other.replace(/\d+/g, '#')) return null;
  }
  return match;
}
