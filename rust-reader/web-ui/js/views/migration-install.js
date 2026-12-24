// 备份只用于本地比对。安装参数留在模块内，不能从选项 ID、展示字段或序列化对象还原。
const plans = new WeakMap();
const installing = new Set();
const bundled = [
  { key: 'xkcd', name: 'xkcd', base_url: 'https://xkcd.com' },
  { key: 'peppercarrot', name: 'Pepper&Carrot', base_url: 'https://www.peppercarrot.com' },
];
const text = value => typeof value === 'string' ? value.trim() : '';
const list = value => Array.isArray(value) ? value : [];
const request = signal => ({ silent: true, redirect: 'error', signal });

function http(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\s\\]/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.username || url.password ? null : url;
  } catch { return null; }
}

function site(value) {
  return http(value)?.host.replace(/^www\./, '');
}

function nameKey(value) {
  const key = text(value).normalize('NFKC').toLowerCase()
    .replace(/^(?:tachiyomi|mihon|komikku)\s*:\s*/, '')
    .replace(/\s*\((?:[a-z]{2}(?:[-_][a-z]{2,4})?|all|multi)\)$/, '')
    .replace(/[\s&._-]+/g, '');
  return /^(?:unknown|local|unnamedjssource|未知|本地|venera\/-?\d+)$/.test(key) ? '' : key;
}

function evidence(origins) {
  const index = new Map();
  function put(type, key, origin) {
    if (!key) return;
    const token = `${type}:${key}`;
    if (!index.has(token)) index.set(token, new Set());
    index.get(token).add(origin);
  }
  for (const origin of origins) {
    put('site', site(origin.url) || site(origin.key), origin);
    put('name', nameKey(origin.source), origin);
    // Komikku 数字源 ID 和 Venera 类型编号不是扩展包名或仓库 ID。
    const id = text(origin.source_id);
    if (!/^(?:-?\d+|unknown|local)$/i.test(id)) put('id', id, origin);
  }
  return index;
}

// 与 js_source.rs 的 sanitize_source_id 一致，避免大小写或分隔符不同导致覆盖。
function jsId(raw) {
  return raw.replace(/[^a-zA-Z0-9._\s/:-]/g, '').toLowerCase()
    .replace(/_?[\s/:]+/g, '_').replace(/^[_.-]+|[_.-]+$/g, '');
}

function occupied(sources, plan) {
  return sources.some(s => {
    if (!s || s.installed === false) return false;
    if (s.id === plan.id) return true; // enabled:false 仍然占用 ID
    if (plan.kind === 'aidoku') return text(s.id).toLowerCase() === plan.id.toLowerCase();
    if (plan.kind === 'suwayomi') {
      if (s.server_id !== plan.server && !s.id?.startsWith(`mihon:${plan.server}:`)) return false;
      return s.pkg_name === plan.pkg || (nameKey(s.name) === nameKey(plan.name)
        && (!s.lang || !plan.lang || s.lang === plan.lang || plan.lang === 'all'));
    }
    return s.id?.startsWith('js:') && jsId(s.id.slice(3)) === plan.id.slice(3);
  });
}

function extensions(response, server) {
  const entries = Array.isArray(response) ? response : response?.extensions;
  if (!Array.isArray(entries) || (response.server_id != null && response.server_id !== server)) {
    throw new Error('扩展清单无效');
  }
  return entries;
}

function available(ext) {
  return ext && (ext.is_installed ?? ext.installed) === false && !ext.installed
    && !ext.is_obsolete && ext.enabled !== false;
}

export async function installationOptions(origins, inventory, api, signal) {
  signal?.throwIfAborted();
  const index = evidence(origins);
  if (!index.size || !Array.isArray(inventory?.sources)) return [];
  const options = [];
  const warnings = [];
  const seen = new Set();
  const opts = request(signal);

  function offer(plan, entry, rawId, detail) {
    const { id, name } = plan;
    if (!name || seen.has(id) || entry.installed || entry.enabled === false) return;
    if (plan.kind === 'js' && bundled.some(b => id === `js:live.${b.key}`)) return;
    const hits = new Set();
    for (const token of [`name:${nameKey(name)}`, `site:${site(entry.base_url) || ''}`, `id:${id}`, `id:${rawId}`]) {
      for (const origin of index.get(token) || []) hits.add(origin);
    }
    if (!hits.size || occupied(inventory.sources, plan)) return;
    const item = Object.freeze({ id, name, detail, origins: origins.filter(o => hits.has(o)) });
    plans.set(item, plan);
    seen.add(id);
    options.push(item);
  }

  for (const entry of bundled) {
    const raw = `live.${entry.key}`;
    offer({ kind: 'bundle', id: `js:${raw}`, name: entry.name, key: entry.key }, entry, raw,
      `Sumi 随包 JS · en · ${site(entry.base_url)}`);
  }

  // 两种仓库均为 URL 字符串数组。现有 POST 在地址相同时刷新索引，不添加新订阅。
  for (const kind of ['aidoku', 'js']) {
    const platform = kind === 'aidoku' ? 'Aidoku' : 'JS';
    for (const repo of new Set(list(inventory[`${kind}_repos`]))) {
      const directory = http(repo);
      if (!directory) continue;
      signal?.throwIfAborted();
      try {
        const response = kind === 'aidoku' ? await api.addAidokuRepo(repo, '', opts) : await api.addJsRepo(repo, opts);
        signal?.throwIfAborted();
        const entries = kind === 'aidoku' ? response?.index?.sources : response?.entries;
        if (!Array.isArray(entries) || response.ok === false || (response.repo_url && response.repo_url !== repo)) {
          throw new Error('仓库清单无效');
        }
        for (const entry of entries) {
          const raw = text(entry?.id);
          const target = kind === 'js' ? jsId(raw) : raw;
          const download = http(entry?.download_url);
          if (!target || !download) continue;
          const id = `${kind}:${target}`;
          const name = text(entry.name) || raw;
          const lang = list(entry.languages).map(text).filter(Boolean).join(', ') || text(entry.lang) || '语言未知';
          const label = text(response.index?.name);
          const host = download.host === directory.host ? '' : ` · 下载自 ${download.host}`;
          offer({ kind, id, name, repo, url: entry.download_url }, entry, raw,
            `${platform} · ${lang} · ${label ? `${label} · ` : ''}${directory.host}${host}`);
        }
      } catch (err) {
        signal?.throwIfAborted();
        if (err?.name === 'AbortError') throw err;
        warnings.push(`${platform} 仓库 ${directory.host} 清单获取失败`);
      }
    }
  }

  const servers = new Set();
  for (const server of list(inventory.suwayomi_servers)) {
    const id = text(server?.id);
    if (!id || id === '.' || id === '..' || server.enabled === false || servers.has(id)) continue;
    servers.add(id);
    const label = text(server.name) || id;
    signal?.throwIfAborted();
    try {
      const entries = extensions(await api.getSuwayomiExtensions(id, opts), id);
      signal?.throwIfAborted();
      for (const ext of entries) {
        if (!available(ext)) continue;
        const pkg = text(ext.pkg_name || ext.pkgName);
        if (!/^[\w]+(?:\.[\w]+)*$/.test(pkg)) continue;
        const name = text(ext.name) || pkg;
        const lang = text(ext.lang);
        offer({ kind: 'suwayomi', id: `suwayomi:${encodeURIComponent(id)}:${pkg}`, name, lang,
          server: id, base: server.base_url, pkg }, ext, pkg, `Suwayomi · ${lang || '语言未知'} · ${label} · ${pkg}`);
      }
    } catch (err) {
      signal?.throwIfAborted();
      if (err?.name === 'AbortError') throw err;
      warnings.push(`Suwayomi 服务器 ${label} 扩展清单获取失败`);
    }
  }
  if (warnings.length) options.warnings = warnings;
  return options;
}

async function install(plan, api, signal) {
  const opts = request(signal);
  const inventory = await api.getSources(opts);
  signal?.throwIfAborted();
  if (!Array.isArray(inventory?.sources)) throw new Error('无法确认已安装来源');
  if (occupied(inventory.sources, plan)) throw new Error('来源已安装或已停用，已跳过以免覆盖');
  if (plan.repo && !list(inventory[`${plan.kind}_repos`]).includes(plan.repo)) throw new Error('仓库已移除，请重新查找');

  if (plan.kind === 'suwayomi') {
    const server = list(inventory.suwayomi_servers).find(s => s?.id === plan.server);
    if (!server || server.enabled === false || server.base_url !== plan.base) throw new Error('服务器配置已变更');
    const entries = extensions(await api.getSuwayomiExtensions(plan.server, opts), plan.server);
    signal?.throwIfAborted();
    const ext = entries.find(e => (e?.pkg_name || e?.pkgName) === plan.pkg);
    if (!available(ext)) throw new Error('扩展已安装或不可用');
    const res = await api.installSuwayomiExtension(plan.server, { pkg_name: plan.pkg }, opts);
    if (res?.ok !== true || res.server_id !== plan.server) throw new Error('服务器未确认安装请求');
    return;
  }

  // 旧服务端会静默忽略未知 JSON 字段，不能回退到允许升级的安装接口。
  if (inventory.supports_create_only !== true) throw new Error('服务端不支持安全补源，请升级服务端或手动安装');
  const guard = { expected_source_id: plan.id, create_only: true };
  let res;
  if (plan.kind === 'bundle') {
    // 与 source-directory.js 的随包白名单一致，额外禁止重定向并允许取消读取。
    const filename = `${plan.key}.js`;
    const response = await fetch(new URL(`../../sources/${filename}`, import.meta.url),
      { cache: 'no-store', redirect: 'error', signal });
    if (!response.ok || !response.headers.get('content-type')?.includes('javascript')) throw new Error('随包脚本不可用');
    const script = await response.text();
    signal?.throwIfAborted();
    if (!script.trim()) throw new Error('随包脚本为空');
    res = await api.importJsSource({ script, filename, ...guard }, opts);
  } else if (plan.kind === 'aidoku') {
    res = await api.installAidokuSource({ url: plan.url, ...guard }, opts);
  } else {
    res = await api.importJsSource({ url: plan.url, ...guard }, opts);
  }
  if (res?.ok !== true || res.source?.id !== plan.id) throw new Error('安装结果与清单不符，请检查来源');
}

// ok 仅表示安装接口确认。调用方须刷新 getSources 后再判断是否可读。
export async function installOptions(selected, api, signal, notify) {
  const results = [];
  const queue = new Map();
  for (const item of selected) {
    const plan = plans.get(item);
    if (plan && !queue.has(plan.id)) queue.set(plan.id, item);
  }
  for (const item of queue.values()) {
    if (signal?.aborted) break;
    notify?.(item, results.length, queue.size);
    if (signal?.aborted) break;
    const plan = plans.get(item);
    const target = plan.kind === 'aidoku' ? plan.id.toLowerCase() : plan.id;
    if (installing.has(target)) {
      results.push({ item, ok: false, error: '此来源正在安装' });
      continue;
    }
    installing.add(target);
    try {
      await install(plan, api, signal);
      results.push({ item, ok: true, error: '' });
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') break;
      results.push({ item, ok: false, error: err?.message || '安装失败' });
    } finally {
      installing.delete(target);
    }
  }
  return results;
}
