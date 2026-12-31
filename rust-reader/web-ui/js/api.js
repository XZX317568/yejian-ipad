/* ==========================================================================
   页间 v6 · 真实 HTTP API 客户端（严格对齐 rust-reader/API_CONTRACT.md 第三节）
   - 自动捕获 URL ?token= 并写入 sessionStorage，所有请求附带 X-Yejian-Token
   - 自动构造带鉴权参数的图片与 SSE URL
   - 统一错误归一化与 Toast 提示
   ========================================================================== */

import { queueProgress, afterProgress } from './online-writes.js';
const TOKEN_STORAGE_KEY = 'yejian_v6_token';
const withEditions = () => new URLSearchParams(globalThis.location?.search).get('classic') !== '1';

let authToken = '';

export function initAuthToken() {
  try {
    const url = new URL(window.location.href);
    const fromQuery = url.searchParams.get('token');
    if (fromQuery && fromQuery.trim()) {
      authToken = fromQuery.trim();
      sessionStorage.setItem(TOKEN_STORAGE_KEY, authToken);
      // 保留干净 URL，避免后续误分享或刷新泄漏 token（服务端首访也会下发 HttpOnly Cookie）
      url.searchParams.delete('token');
      window.history.replaceState({}, '', url.pathname + url.search + url.hash);
      return authToken;
    }
    const stored = sessionStorage.getItem(TOKEN_STORAGE_KEY);
    if (stored) authToken = stored;
  } catch {
    // 某些隐私模式禁用 sessionStorage
  }
  return authToken;
}

export function getAuthToken() {
  return authToken;
}

export function setAuthToken(token) {
  authToken = (token || '').trim();
  try {
    if (authToken) sessionStorage.setItem(TOKEN_STORAGE_KEY, authToken);
    else sessionStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function withTokenUrl(path) {
  if (!path) return '';
  // Only relative paths belonging to our own service may receive local auth.
  if (!/^\/api\//.test(path) || !authToken) return path;
  const sep = path.includes('?') ? '&' : '?';
  if (path.includes('token=')) return path;
  return `${path}${sep}token=${encodeURIComponent(authToken)}`;
}

let errorNotifier = null;
export function setApiErrorNotifier(fn) {
  errorNotifier = fn;
}

export class ApiError extends Error {
  constructor(message, status = 0, code = '', payload = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

async function request(method, path, { body, headers = {}, rawBody = null, silent = false, signal, redirect, keepalive } = {}) {
  const reqHeaders = { ...headers };
  if (authToken) {
    reqHeaders['X-Yejian-Token'] = authToken;
  }
  let fetchBody = undefined;
  if (rawBody !== null) {
    fetchBody = rawBody;
  } else if (body !== undefined) {
    reqHeaders['Content-Type'] = 'application/json';
    fetchBody = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(path, {
      method,
      headers: reqHeaders,
      body: fetchBody,
      ...(keepalive ? { keepalive: true } : {}),
      credentials: 'same-origin',
      redirect,
      signal,
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    const msg = '无法连接页间本地服务，请检查服务是否运行';
    if (!silent && errorNotifier) errorNotifier(msg, 'error');
    throw new ApiError(msg, 0, 'network_error');
  }

  const contentType = res.headers.get('content-type') || '';
  let data = null;
  if (contentType.includes('application/json')) {
    try {
      data = await res.json();
    } catch {
      data = null;
    }
  } else {
    const text = await res.text();
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
  }

  if (!res.ok) {
    const errMsg = (data && typeof data === 'object' && (data.error || data.message))
      || (typeof data === 'string' && data)
      || `请求失败 (${res.status})`;
    const code = (data && typeof data === 'object' && data.code) || `http_${res.status}`;
    if (!silent && errorNotifier) errorNotifier(errMsg, 'error');
    throw new ApiError(errMsg, res.status, code, data);
  }

  return data;
}

function enc(s) {
  return encodeURIComponent(String(s ?? ''));
}

export const api = {
  // ── 1. 系统与健康 ──
  getHealth(opts) {
    return request('GET', '/api/health', { silent: true, ...opts });
  },
  getStorageBreakdown(opts) {
    return request('GET', '/api/storage/breakdown', opts);
  },
  cleanCache(opts) {
    return request('POST', '/api/storage/clean-cache', opts);
  },
  getTransferInfo(opts) {
    return request('GET', '/api/system/transfer-info', { silent: true, ...opts });
  },

  // ── 2. 书库与追更 ──
  getLibrary({ q = '', category = '', sort = '', includeTrash = false } = {}, opts) {
    const qs = new URLSearchParams();
    if (q) qs.set('q', q);
    if (category) qs.set('category', category);
    if (sort) qs.set('sort', sort);
    qs.set('include_trash', includeTrash ? '1' : '0');
    return request('GET', `/api/library?${qs.toString()}`, opts);
  },
  importPaths(paths, opts) {
    return request('POST', '/api/library/import', { body: { paths }, ...opts });
  },
  importFileUpload(file, opts) {
    const filename = file?.name || 'comic.cbz';
    return request('POST', `/api/library/import?filename=${enc(filename)}`, {
      rawBody: file,
      headers: { 'Content-Type': 'application/octet-stream' },
      ...opts,
    });
  },
  previewMigrationFile(file, opts) {
    return request('POST', '/api/migration/preview', {
      silent: true, ...opts, rawBody: file, redirect: 'error',
      headers: { 'Content-Type': 'application/octet-stream' },
    });
  },
  forecastMigration(ids, opts) {
    return request('POST', '/api/migration/forecast', { silent: true, ...opts, body: { ids }, redirect: 'error' });
  },
  commitMigration(ids, opts) {
    return request('POST', '/api/migration/commit', { silent: true, ...opts, body: { ids }, redirect: 'error' });
  },
  migrationCoverUrl(id, sourceId) {
    // Images use the local WebView's same-origin cookie. Only the source ID is accepted.
    return `/api/migration/library/${enc(id)}/cover?source_id=${enc(sourceId)}`;
  },
  getOriginPreferences(opts) {
    return request('GET', '/api/migration/source-preferences', { silent: true, ...opts, redirect: 'error' });
  },
  setOriginPreference({ format, source_id }, target, opts) {
    return request('PUT', '/api/migration/source-preferences', {
      silent: true, ...opts, body: { format, source_id, target }, redirect: 'error',
    });
  },
  getMigrationOverview(opts) {
    return request('GET', '/api/migration/overview', { silent: true, ...opts, redirect: 'error' });
  },
  getMigrationLibrary(opts) {
    return request('GET', '/api/migration/library', { silent: true, ...opts, redirect: 'error' });
  },
  getMigrationWork(id, opts) {
    return request('GET', `/api/migration/library/${enc(id)}`, { silent: true, ...opts, redirect: 'error' });
  },
  saveMigrationProgress(id, { chapter, source_id, manga_key, keep_position }, opts) {
    return request('POST', `/api/migration/library/${enc(id)}/progress`, {
      silent: true, ...opts, body: { chapter, source_id, manga_key, keep_position }, redirect: 'error',
    });
  },
  getBookDetail(id, opts) {
    return request('GET', `/api/library/${enc(id)}`, opts);
  },
  patchBook(id, patch, opts) {
    return request('PATCH', `/api/library/${enc(id)}`, { body: patch, ...opts });
  },
  softDeleteBook(id, opts) {
    return request('DELETE', `/api/library/${enc(id)}`, opts);
  },
  restoreBook(id, opts) {
    return request('POST', `/api/library/${enc(id)}/restore`, opts);
  },
  permanentDeleteBook(id, opts) {
    return request('DELETE', `/api/library/${enc(id)}/permanent`, opts);
  },
  getUpdates(opts) {
    return request('GET', '/api/library/updates', opts);
  },
  retryUpdate(workKey, opts) {
    return request('POST', '/api/library/updates/retry', { ...opts, body: { work_key: workKey } });
  },
  checkUpdates(opts) {
    return request('POST', '/api/library/updates/check', opts);
  },

  // ── 3. 阅读器、页流与四级预设 ──
  getReaderPages(bookId, opts) {
    return request('GET', `/api/reader/${enc(bookId)}/pages`, opts);
  },
  readerPageUrl(bookId, index, maxW = null) {
    const base = `/api/reader/page/${enc(bookId)}/${enc(index)}`;
    const url = maxW ? `${base}?max_w=${enc(maxW)}` : base;
    return withTokenUrl(url);
  },
  coverUrl(bookId, explicitUrl = null) {
    if (explicitUrl) return withTokenUrl(explicitUrl);
    if (!bookId) return '';
    return withTokenUrl(`/api/reader/cover/${enc(bookId)}`);
  },
  choosePosition(bookId, body) {
    return request('POST', `/api/reader/${enc(bookId)}/position-choice`, { body, silent: true });
  },
  saveProgress(bookId, payload, opts) {
    return request('PUT', `/api/reader/${enc(bookId)}/progress`, {
      body: payload,
      silent: true,
      ...opts,
    });
  },
  getReaderPrefs({ bookId = '', sourceId = '' } = {}, opts) {
    const qs = new URLSearchParams();
    if (bookId) qs.set('book_id', bookId);
    if (sourceId) qs.set('source_id', sourceId);
    return request('GET', `/api/reader/prefs?${qs.toString()}`, opts);
  },
  putReaderPrefs({ scope, scope_id = null, patch = {}, reset = false, book_id = null, source_id = null }, opts) {
    const body = { scope, scope_id, patch };
    if (reset) body.reset = true;
    if (book_id) body.book_id = book_id;
    if (source_id) body.source_id = source_id;
    return request('PUT', '/api/reader/prefs', {
      body,
      ...opts,
    });
  },
  getBookmarks(bookId = '', opts) {
    const suffix = bookId ? `?book_id=${enc(bookId)}` : '';
    return request('GET', `/api/reader/bookmarks${suffix}`, opts);
  },
  addBookmark(payload, opts) {
    return request('POST', '/api/reader/bookmarks', { body: payload, ...opts });
  },
  async deleteBookmark(id, opts) {
    try {
      return await request('DELETE', `/api/reader/bookmarks?id=${enc(id)}`, { silent: true, ...opts });
    } catch (err) {
      if (err.status === 404 || err.status === 405) {
        return request('DELETE', `/api/reader/bookmarks/${enc(id)}`, opts);
      }
      if (!opts?.silent && errorNotifier) errorNotifier(err.message, 'error');
      throw err;
    }
  },

  // ── 4. 多生态漫画源 ──
  getSources(opts) {
    return request('GET', '/api/sources', opts);
  },
  getReadingOptions(id, opts) {
    return request('GET', `/api/sources/${enc(id)}/reading-options`, { silent:true, ...opts });
  },
  saveReadingOptions(id, body) {
    return request('PUT', `/api/sources/${enc(id)}/reading-options`, { silent:true, body });
  },
  getBatchPreviewSources(opts) {
    return request('GET', '/api/sources?batch_preview=1', { ...opts, silent: true, redirect: 'error' });
  },
  toggleSource(id, enabled, opts) {
    return request('PATCH', `/api/sources/${enc(id)}`, { body: { enabled }, ...opts });
  },
  removeSource(id, opts) {
    return request('DELETE', `/api/sources/${enc(id)}`, opts);
  },
  addAidokuRepo(url, name = '', opts) {
    return request('POST', '/api/sources/aidoku/repos', { body: { url, name: name || undefined }, ...opts });
  },
  deleteAidokuRepo(url, opts) {
    return request('DELETE', `/api/sources/aidoku/repos?url=${enc(url)}`, opts);
  },
  fetchAidokuRepoEntries(url, opts) {
    return request('GET', `/api/sources/aidoku/repos/entries?url=${enc(url)}`, opts);
  },
  installAidokuSource(payloadOrFile, opts) {
    if (typeof Blob !== 'undefined' && payloadOrFile instanceof Blob) {
      return request('POST', '/api/sources/aidoku/install', {
        rawBody: payloadOrFile,
        headers: { 'Content-Type': 'application/octet-stream' },
        ...opts,
      });
    }
    return request('POST', '/api/sources/aidoku/install', { body: payloadOrFile, ...opts });
  },
  upsertSuwayomiServer(config, opts) {
    return request('POST', '/api/sources/suwayomi/servers', { body: config, ...opts });
  },
  deleteSuwayomiServer(id, opts) {
    return request('DELETE', `/api/sources/suwayomi/servers/${enc(id)}`, opts);
  },
  syncSuwayomiServer(id, opts) {
    return request('POST', `/api/sources/suwayomi/servers/${enc(id)}/sync`, opts);
  },
  testSuwayomiServer(id, opts) {
    return request('POST', `/api/sources/suwayomi/servers/${enc(id)}/test`, opts);
  },
  getSuwayomiLibrary(id, { q, after, first } = {}, opts) {
    const args = new URLSearchParams();
    if (q) args.set('q', q);
    if (after != null) args.set('after', after);
    if (first != null) args.set('first', String(first));
    return request('GET', `/api/sources/suwayomi/servers/${enc(id)}/library?${args}`, opts);
  },
  getSuwayomiExtensions(id, opts) {
    return request('GET', `/api/sources/suwayomi/servers/${enc(id)}/extensions`, opts);
  },
  installSuwayomiExtension(id, payload, opts) {
    return request('POST', `/api/sources/suwayomi/servers/${enc(id)}/extensions/install`, { body: payload, ...opts });
  },
  importJsSource(payload, opts) {
    return request('POST', '/api/sources/js/import', { body: payload, ...opts });
  },
  addJsRepo(url, opts) {
    return request('POST', '/api/sources/js/repos', { body: { url }, ...opts });
  },
  deleteJsRepo(url, opts) {
    return request('DELETE', `/api/sources/js/repos?url=${enc(url)}`, opts);
  },
  fetchJsRepoEntries(url, opts) {
    return request('GET', `/api/sources/js/repos/entries?url=${enc(url)}`, opts);
  },
  getSourceListings(id, opts) {
    return request('GET', `/api/sources/${enc(id)}/listings`, { silent: true, ...opts });
  },
  getSourceFilters(id, opts) {
    return request('GET', `/api/sources/${enc(id)}/filters`, { silent: true, ...opts });
  },
  browseSource(id, payload, opts) {
    return request('POST', `/api/sources/${enc(id)}/browse`, { body: payload, ...opts });
  },
  browseBatchPreviewSource(id, query, guard, opts) {
    return request('POST', `/api/sources/${enc(id)}/batch-preview`, {
      ...opts, body: { query, guard }, silent: true, redirect: 'error',
    });
  },
  globalSearch({ generation, query, source_ids = null, independent = false }, opts) {
    const body = { generation, query };
    if (independent) body.independent = true;
    if (source_ids && source_ids.length) body.source_ids = source_ids;
    return request('POST', '/api/sources/search/global', { body, ...opts });
  },
  getSourceManga(id, key, opts) {
    return request('GET', `/api/sources/${enc(id)}/manga?key=${enc(key)}`, opts);
  },
  getSourceChapters(id, key, opts) {
    const scope = opts?.fromUpdates ? '&from_updates=1' : '';
    return request('GET', `/api/sources/${enc(id)}/chapters?key=${enc(key)}${scope}`, opts);
  },
  async getSourcePages(id, mangaKey, chapterKey, opts) {
    if (withEditions() && opts?.preferOffline) {
      const { findLocalPages } = await import('./views/folio-offline.js');
      const { getVaultBookIds } = await import('./views/library-vault.js');
      const local = await findLocalPages(api,getVaultBookIds,id,mangaKey,chapterKey,opts.signal)
        .catch(error=>{ if (opts.signal?.aborted) throw error; return null; });
      if (local) return local;
    }
    return request(
      'GET',
      `/api/sources/${enc(id)}/pages?manga_key=${enc(mangaKey)}&chapter_key=${enc(chapterKey)}`,
      opts,
    );
  },
  proxyImageUrl(sourceId, url, { pageImage = false } = {}) {
    if (!url) return '';
    if (/^(?:data:|blob:|\/api\/)/i.test(url)) return withTokenUrl(url);
    const purpose = pageImage && sourceId?.startsWith('mihon:') ? '&page_image=1' : '';
    return withTokenUrl(`/api/sources/proxy-image?source_id=${enc(sourceId)}&url=${enc(url)}${purpose}`);
  },
  submitSourceCookies({ url, cookies, user_agent = '' }, opts) {
    return request('POST', '/api/sources/cookies', {
      body: { url, cookies, user_agent: user_agent || undefined },
      ...opts,
    });
  },
  previewMigration(payload, opts) {
    return request('POST', '/api/sources/migrate/preview', { body: payload, ...opts });
  },
  applyMigration(payload, opts) {
    return request('POST', '/api/sources/migrate/apply', { body: payload, ...opts });
  },

  // ── 5. 下载队列 ──
  getDownloads(opts) {
    return request('GET', '/api/downloads', { silent: true, ...opts });
  },
  enqueueDownload(payload, opts) {
    return request('POST', '/api/downloads/enqueue', { body: payload, ...opts });
  },
  downloadAction(id, action, opts) {
    return request('POST', `/api/downloads/${enc(id)}/action`, { body: { action }, ...opts });
  },

  // ── 6. 多模态大模型翻译 ──
  getTranslateConfig(opts) {
    return request('GET', '/api/translate/config', { silent: true, ...opts });
  },
  putTranslateConfig(cfg, opts) {
    return request('PUT', '/api/translate/config', { body: cfg, ...opts });
  },
  testTranslateConnection(cfg = null, opts) {
    return request('POST', '/api/translate/test', { body: cfg || {}, silent: true, ...opts });
  },
  translatePage(payload, opts) {
    return request('POST', '/api/translate/page', { body: payload, silent: true, ...opts });
  },
  translateRegion(payload, opts) {
    return request('POST', '/api/translate/region', { body: payload, silent: true, ...opts });
  },
  prefetchTranslate(payload, opts) {
    return request('POST', '/api/translate/prefetch', { body: payload, silent: true, ...opts });
  },
  getTranslateCache(pageHash, opts = {}) {
    const { workId = '', ...reqOpts } = opts || {};
    const qs = workId ? `?work_id=${enc(workId)}` : '';
    return request('GET', `/api/translate/cache/${enc(pageHash)}${qs}`, { silent: true, ...reqOpts });
  },
  updateBubble(pageHash, bubbleId, payload, opts) {
    return request('PUT', `/api/translate/bubble/${enc(pageHash)}/${enc(bubbleId)}`, {
      body: payload,
      ...opts,
    });
  },
  compactBubbles(payload, opts) {
    return request('POST', '/api/translate/compact', {
      body: payload,
      silent: true,
      ...opts,
    });
  },
  explainBubble(payload, opts) {
    return request('POST', '/api/translate/explain', {
      body: payload,
      ...opts,
    });
  },
  getWorkRecap(payload, opts) {
    return request('POST', '/api/translate/recap', {
      body: payload,
      silent: true,
      ...opts,
    });
  },
  getGlossary(workId, opts) {
    return request('GET', `/api/translate/glossary/${enc(workId)}`, { silent: true, ...opts });
  },
  putGlossary(workId, entries, opts) {
    return request('PUT', `/api/translate/glossary/${enc(workId)}`, {
      body: { entries },
      ...opts,
    });
  },
  getCharacters(workId, opts) {
    return request('GET', `/api/translate/characters/${enc(workId)}`, { silent: true, ...opts });
  },
  putCharacters(workId, characters, opts) {
    return request('PUT', `/api/translate/characters/${enc(workId)}`, {
      body: { characters },
      ...opts,
    });
  },
  getTranslateStats(opts) {
    return request('GET', '/api/translate/stats', { silent: true, ...opts });
  },
  clearTranslateCache(opts) {
    return request('POST', '/api/translate/cache/clear', opts);
  },

  // ── 7. 备份、UI 主题与追踪 ──
  getAppSettings(opts) {
    return request('GET', '/api/settings/app', { silent: true, ...opts });
  },
  putAppSettings(patch, opts) {
    return request('PUT', '/api/settings/app', { body: patch, silent: true, ...opts });
  },
  privateShelf(body) {
    return request('POST', '/api/settings/vault', {
      body, silent: true, redirect: 'error',
      keepalive: body.action === 'edit' && JSON.stringify(body).length < 15000,
    });
  },

  exportBackup(payload = null, opts) {
    return request('POST', '/api/backup/export', {
      silent: true, redirect: 'error',
      ...(payload ? { body: payload } : {}),
      ...opts,
    });
  },
  previewBackup(payloadOrFile, opts) {
    if (typeof Blob !== 'undefined' && payloadOrFile instanceof Blob) {
      return request('POST', '/api/backup/preview', {
        silent: true, redirect: 'error',
        rawBody: payloadOrFile,
        headers: { 'Content-Type': 'application/octet-stream' },
        ...opts,
      });
    }
    const body = typeof payloadOrFile === 'string' ? { path: payloadOrFile } : payloadOrFile;
    return request('POST', '/api/backup/preview', { silent: true, redirect: 'error', body, ...opts });
  },
  restoreBackup(payloadOrFile, opts) {
    if (typeof Blob !== 'undefined' && payloadOrFile instanceof Blob) {
      return request('POST', '/api/backup/restore', {
        silent: true, redirect: 'error',
        rawBody: payloadOrFile,
        headers: { 'Content-Type': 'application/octet-stream' },
        ...opts,
      });
    }
    const body = typeof payloadOrFile === 'string' ? { path: payloadOrFile } : payloadOrFile;
    return request('POST', '/api/backup/restore', { silent: true, redirect: 'error', body, ...opts });
  },
  getTrackers(opts) {
    return request('GET', '/api/trackers', { silent: true, ...opts });
  },
  putTrackers(payload, opts) {
    return request('PUT', '/api/trackers', { body: payload, ...opts });
  },

  // ── 8. v7.0 无痕模式、ComicInfo 元数据与 OPDS/Komga/Kavita 自建库 ──
  getIncognito(opts) {
    return request('GET', '/api/system/incognito', { silent: true, ...opts });
  },
  setIncognito(enabled, opts) {
    return request('POST', '/api/system/incognito', {
      body: { incognito: Boolean(enabled) },
      silent: true,
      ...opts,
    });
  },
  getComicInfo(bookId, opts) {
    return request('GET', `/api/reader/${enc(bookId)}/comicinfo`, { silent: true, ...opts });
  },
  getOpdsServers(opts) {
    return request('GET', '/api/sources/opds/servers', { silent: true, ...opts });
  },
  saveOpdsServer(payload, opts) {
    return request('POST', '/api/sources/opds/servers', { body: payload, ...opts });
  },
  deleteOpdsServer(id, opts) {
    return request('DELETE', `/api/sources/opds/servers/${enc(id)}`, opts);
  },
  testOpdsServer(id, opts) {
    return request('POST', `/api/sources/opds/servers/${enc(id)}/test`, { silent: true, ...opts });
  },

  // ── 9. v7.1 分流代理、自动过盾与聚合选优中心 ──
  getNetworkConfig(opts) {
    return request('GET', '/api/sources/network', { silent: true, ...opts });
  },
  putNetworkConfig(cfg, opts) {
    return request('PUT', '/api/sources/network', { body: cfg, ...opts });
  },
  testProxy(payload, opts) {
    return request('POST', '/api/sources/network/test-proxy', { body: payload, silent: true, ...opts });
  },
  testCfSolver(payload = {}, opts) {
    return request('POST', '/api/sources/network/test-cf-solver', { body: payload, silent: true, ...opts });
  },
  clearNetworkCache(payload = { scope: 'all' }, opts) {
    return request('POST', '/api/sources/network/clear-cache', { body: payload, silent: true, ...opts });
  },
  setAutoCheck(enabled) {
    return request('PUT', '/api/sources/network/auto-check', { silent: true, body: { enabled } });
  },
  benchmarkSources(opts) {
    return request('POST', '/api/sources/network/benchmark', { silent: true, ...opts });
  },

  // ── 10. Sumi 在线书架、章节进度与在线阅读历史 ──
  async listOnlineWorks({ inLibrary = false, history = false, q = '', category = '' } = {}, opts) {
    await afterProgress();
    const params = new URLSearchParams();
    if (withEditions()) params.set('editions', '1');
    if (inLibrary) params.set('in_library', '1');
    if (history) params.set('history', '1');
    if (q) params.set('q', q);
    if (category) params.set('category', category);
    const qs = params.toString();
    return request('GET', `/api/online/works${qs ? `?${qs}` : ''}`, { silent: true, ...opts });
  },
  linkEditions(body, opts) {
    return request('POST', '/api/online/works/editions', { body, silent:true, ...opts });
  },
  async getOnlineWorkState(sourceId, mangaKey, opts) {
    await afterProgress();
    const params = new URLSearchParams({ source_id: sourceId, manga_key: mangaKey });
    if (withEditions()) params.set('editions','1');
    if (opts?.fromUpdates) params.set('from_updates','1');
    return request('GET', `/api/online/works/state?${params.toString()}`, { silent: true, ...opts });
  },
  upsertOnlineWork(payload, opts) {
    return request('POST', '/api/online/works', { body: payload, ...opts });
  },
  setReadingGroup(source_id, manga_key, reading_group, opts) {
    return request('PUT', '/api/online/works/reading-group', {
      body: {source_id, manga_key, reading_group}, silent: true, ...opts,
    });
  },
  saveOnlineProgress(payload, opts) {
    return queueProgress(async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(()=>ctrl.abort(),4500);
      try {
        return await request('PUT', '/api/online/works/progress', {
          body: payload, silent: true, signal:ctrl.signal, ...opts,
        });
      } finally { clearTimeout(timer); }
    });
  },
  markOnlineChapters(payload, opts) {
    return request('PATCH', '/api/online/works/chapters', { body: payload, ...opts });
  },
  removeOnlineWork(sourceId, mangaKey, { keepHistory = true } = {}, opts) {
    const params = new URLSearchParams({
      source_id: sourceId,
      manga_key: mangaKey,
      keep_history: keepHistory ? '1' : '0',
      ...(withEditions() && keepHistory ? { editions:'1' } : {}),
    });
    return request('DELETE', `/api/online/works?${params.toString()}`, opts);
  },
};
