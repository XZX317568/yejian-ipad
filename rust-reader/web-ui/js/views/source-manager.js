/* ==========================================================================
   Sumi · 5 生态分段式漫画来源管理抽屉
   生态标签：快速试读 / Aidoku (.aix) / JS 扩展源 / Mihon / 自建库
   - 彻底替代旧版一整屏工程师表单墙
   - 支持已订阅 Aidoku / JS 仓库的实时浏览扩展、搜索筛选、已安装去重与删除
   - 向后兼容全部既有选择器 ID 与 options.focusId 自动切标签定位
   ========================================================================== */

import { api as defaultApi } from '../api.js';
import { bridge as defaultBridge } from '../bridge.js';
import { iconHtml } from '../icons.js';
import { haptic as defaultHaptic } from '../motion.js';
import {
  store as defaultStore,
  openModal,
  showToast as defaultShowToast,
  esc,
} from '../state.js';
import {
  publicComics,
  installPublicComic,
  extensionList,
} from './source-directory.js';

export const SOURCE_MANAGER_TABS = Object.freeze([
  { id: 'quick', label: '快速试读', icon: 'sparkles' },
  { id: 'aidoku', label: 'Aidoku (.aix)', icon: 'globe' },
  { id: 'js', label: 'JS 扩展源', icon: 'code' },
  { id: 'mihon', label: 'Mihon', icon: 'server' },
  { id: 'selfhosted', label: '自建库', icon: 'folder' },
]);

const VALID_TAB_IDS = new Set(SOURCE_MANAGER_TABS.map((t) => t.id));

const FOCUS_ID_TO_TAB = Object.freeze({
  'aidoku-repo-url': 'aidoku',
  'add-aidoku-repo': 'aidoku',
  'aidoku-repo-entries': 'aidoku',
  'aidoku-aix-url': 'aidoku',
  'install-aidoku-url': 'aidoku',
  'pick-aidoku-file': 'aidoku',
  'js-repo-url': 'js',
  'add-js-repo': 'js',
  'js-repo-entries': 'js',
  'js-script-name': 'js',
  'js-script-body': 'js',
  'pick-js-file': 'js',
  'import-js-btn': 'js',
  'suw-name': 'mihon',
  'suw-url': 'mihon',
  'suw-auth': 'mihon',
  'suw-secret': 'mihon',
  'suw-user': 'mihon',
  'save-suw-btn': 'mihon',
  'suw-ext-list': 'mihon',
  'opds-name': 'selfhosted',
  'opds-url': 'selfhosted',
  'opds-user': 'selfhosted',
  'opds-pass': 'selfhosted',
  'opds-apikey': 'selfhosted',
  'save-opds-btn': 'selfhosted',
});

const FOCUS_ID_TO_FOLD = Object.freeze({
  'aidoku-aix-url': 'aidoku-manual-details',
  'install-aidoku-url': 'aidoku-manual-details',
  'pick-aidoku-file': 'aidoku-manual-details',
  'js-script-name': 'js-manual-details',
  'js-script-body': 'js-manual-details',
  'pick-js-file': 'js-manual-details',
  'import-js-btn': 'js-manual-details',
  'opds-user': 'opds-auth-details',
  'opds-pass': 'opds-auth-details',
  'opds-apikey': 'opds-auth-details',
});

const QUICK_NAV_CARDS = Object.freeze([
  {
    tab: 'aidoku',
    icon: 'globe',
    title: 'Aidoku 漫画源',
    desc: '订阅社区仓库逛扩展商店，或导入本地 .aix 包',
  },
  {
    tab: 'js',
    icon: 'code',
    title: 'JS 扩展源',
    desc: '订阅社区 JS 仓库一键安装，或直接导入 .js 脚本',
  },
  {
    tab: 'mihon',
    icon: 'server',
    title: 'Mihon / Suwayomi',
    desc: '连接电脑或 NAS 上的 Suwayomi，同步全部扩展',
  },
  {
    tab: 'selfhosted',
    icon: 'folder',
    title: '自建漫画库',
    desc: '接入 Komga、Kavita、LANraragi 或 OPDS 书库',
  },
]);

function basenameFromPath(filePath) {
  const clean = String(filePath || '').trim();
  if (!clean) return '';
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || clean;
}

export function ecosystemToManagerTab(eco) {
  switch (eco) {
    case 'aidoku_wasm': return 'aidoku';
    case 'js_extension': return 'js';
    case 'suwayomi_mihon': return 'mihon';
    case 'opds_server': return 'selfhosted';
    default: return 'quick';
  }
}

export function resolveTabForFocusId(focusId, fallbackTab = 'quick') {
  const clean = String(focusId || '').trim().replace(/^#/, '');
  if (clean && FOCUS_ID_TO_TAB[clean]) return FOCUS_ID_TO_TAB[clean];
  return VALID_TAB_IDS.has(fallbackTab) ? fallbackTab : 'quick';
}

export function resolveFoldForFocusId(focusId) {
  const clean = String(focusId || '').trim().replace(/^#/, '');
  return FOCUS_ID_TO_FOLD[clean] || '';
}

function friendlyRepoName(url) {
  const raw = String(url || '').trim();
  if (!raw) return '未命名仓库';
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.replace(/^www\./i, '');
    const segments = parsed.pathname
      .split('/')
      .filter(Boolean)
      .filter((seg) => !/^index(?:\.min)?\.json$/i.test(seg) && !/\.json$/i.test(seg));
    if (segments.length) {
      const tail = segments.slice(-2).join(' / ');
      return `${host} · ${tail}`;
    }
    return host || raw;
  } catch {
    return raw;
  }
}

export function normalizeRepoItem(raw) {
  if (typeof raw === 'string') {
    const url = raw.trim();
    if (!url) return null;
    return { url, name: friendlyRepoName(url) };
  }
  if (raw && typeof raw === 'object') {
    const url = String(raw.url || raw.repo_url || '').trim();
    if (!url) return null;
    const name = String(raw.name || '').trim() || friendlyRepoName(url);
    return { url, name };
  }
  return null;
}

export function extractAidokuEntries(res) {
  if (Array.isArray(res?.index?.sources)) return res.index.sources;
  if (Array.isArray(res?.sources)) return res.sources;
  if (Array.isArray(res?.entries)) return res.entries;
  if (Array.isArray(res)) return res;
  return [];
}

export function extractJsEntries(res) {
  if (Array.isArray(res?.entries)) return res.entries;
  if (Array.isArray(res?.sources)) return res.sources;
  if (Array.isArray(res?.index?.sources)) return res.index.sources;
  if (Array.isArray(res)) return res;
  return [];
}

export function sanitizeJsId(raw) {
  return String(raw || '')
    .replace(/[^a-zA-Z0-9._\s/:-]/g, '')
    .toLowerCase()
    .replace(/_?[\s/:]+/g, '_')
    .replace(/^[_.-]+|[_.-]+$/g, '');
}

export function isAidokuEntryInstalled(entry, sources = []) {
  if (!entry) return false;
  if (entry.installed === true || entry.is_installed === true) return true;
  const rawId = String(entry.id || '').trim();
  if (!rawId) return false;
  const stripped = rawId.toLowerCase().replace(/^aidoku:/, '');
  const prefixed = `aidoku:${stripped}`;
  return (Array.isArray(sources) ? sources : []).some((s) => {
    if (!s || s.installed === false) return false;
    const sid = String(s.id || '').trim().toLowerCase();
    return sid === prefixed || sid === stripped;
  });
}

export function isJsEntryInstalled(entry, sources = []) {
  if (!entry) return false;
  if (entry.installed === true || entry.is_installed === true) return true;
  const rawId = String(entry.id || '').trim();
  if (!rawId) return false;
  const stripped = rawId.replace(/^js:/i, '');
  const lower = stripped.toLowerCase();
  const sanitized = sanitizeJsId(stripped);
  return (Array.isArray(sources) ? sources : []).some((s) => {
    if (!s || s.installed === false) return false;
    const sid = String(s.id || '').trim();
    const sidLower = sid.toLowerCase();
    if (sidLower === `js:${lower}` || sidLower === lower) return true;
    if (sanitized && sidLower.startsWith('js:')) {
      return sanitizeJsId(sid.slice(3)) === sanitized;
    }
    return false;
  });
}

function resolveRelativeUrl(rawUrl, repoUrl) {
  const clean = String(rawUrl || '').trim();
  if (!clean) return '';
  if (/^https?:\/\//i.test(clean)) return clean;
  const base = String(repoUrl || '').trim();
  if (!base) return clean;
  try {
    return new URL(clean.replace(/^\/+/, ''), base.replace(/\/[^/]*$/, '/')).href;
  } catch {
    const dir = base.replace(/\/[^/]*$/, '/');
    return `${dir}${clean.replace(/^\/+/, '')}`;
  }
}

export function resolveAidokuPackageUrl(entry, repoUrl = '') {
  const rawPkg = entry?.downloadURL || entry?.download_url || entry?.file || '';
  return resolveRelativeUrl(rawPkg, repoUrl);
}

export function resolveJsScriptUrl(entry, repoUrl = '') {
  const raw = entry?.script_url || entry?.download_url || entry?.downloadURL || entry?.url || entry?.file || '';
  return resolveRelativeUrl(raw, repoUrl);
}

export async function refreshAllSourcesData(apiClient = defaultApi, storeObj = defaultStore) {
  const [res, opdsRes] = await Promise.all([
    apiClient.getSources({ silent: true }),
    typeof apiClient.getOpdsServers === 'function'
      ? apiClient.getOpdsServers({ silent: true }).catch(() => null)
      : Promise.resolve(null),
  ]);
  storeObj.sources = Array.isArray(res?.sources) ? res.sources : [];
  storeObj.suwayomiServers = Array.isArray(res?.suwayomi_servers) ? res.suwayomi_servers : [];
  storeObj.aidokuRepos = Array.isArray(res?.aidoku_repos) ? res.aidoku_repos : [];
  storeObj.jsRepos = Array.isArray(res?.js_repos) ? res.js_repos : [];
  storeObj.opdsServers = Array.isArray(opdsRes?.servers) ? opdsRes.servers : (storeObj.opdsServers || []);
  return res;
}

function tabBadgeCount(tabId, storeObj) {
  switch (tabId) {
    case 'aidoku': return (storeObj.aidokuRepos || []).length;
    case 'js': return (storeObj.jsRepos || []).length;
    case 'mihon': return (storeObj.suwayomiServers || []).length;
    case 'selfhosted': return (storeObj.opdsServers || []).length;
    default: return 0;
  }
}

function quickCardMeta(tabId, storeObj) {
  const count = tabBadgeCount(tabId, storeObj);
  if (!count) return '';
  switch (tabId) {
    case 'aidoku': return `已订阅 ${count} 个仓库`;
    case 'js': return `已订阅 ${count} 个仓库`;
    case 'mihon': return `已保存 ${count} 台服务`;
    case 'selfhosted': return `已连接 ${count} 个书库`;
    default: return '';
  }
}

function renderAidokuEntryHtml(entry, repoUrl, sources) {
  const pkgUrl = resolveAidokuPackageUrl(entry, repoUrl);
  const installed = isAidokuEntryInstalled(entry, sources);
  const langs = Array.isArray(entry.languages)
    ? entry.languages.join(', ')
    : (entry.lang || '');
  const version = entry.version != null && entry.version !== '' ? `v${entry.version}` : '';
  const sub = [langs, version].filter(Boolean).join(' · ');
  const label = entry.name || entry.id || '未命名扩展';
  return `
    <div class="ext-item sm-ext-item">
      <div class="ext-item-info">
        <div class="ext-item-name">${esc(label)}</div>
        ${sub ? `<div class="ext-item-sub">${esc(sub)}</div>` : ''}
      </div>
      ${installed ? `
        <button type="button" class="btn btn-secondary btn-sm sm-ext-action is-installed"
                disabled aria-disabled="true" data-aidoku-installed="${esc(entry.id || '')}">
          ${iconHtml('check', 'icon-sm')}<span>已安装</span>
        </button>
      ` : (pkgUrl ? `
        <button type="button" class="btn btn-primary btn-sm sm-ext-action"
                data-install-aidoku-url="${esc(pkgUrl)}"
                data-install-aidoku-id="${esc(entry.id || '')}"
                data-install-aidoku-name="${esc(label)}">
          <span>安装</span>
        </button>
      ` : '<span class="badge badge-neutral">无安装包</span>')}
    </div>
  `;
}

function renderJsEntryHtml(entry, repoUrl, sources) {
  const scriptUrl = resolveJsScriptUrl(entry, repoUrl);
  const installed = isJsEntryInstalled(entry, sources);
  const sub = [entry.lang || '', entry.version ? `v${entry.version}` : '', entry.dialect || 'JS']
    .filter(Boolean)
    .join(' · ');
  const label = entry.name || entry.id || '未命名扩展';
  return `
    <div class="ext-item sm-ext-item">
      <div class="ext-item-info">
        <div class="ext-item-name">${esc(label)}</div>
        ${sub ? `<div class="ext-item-sub">${esc(sub)}</div>` : ''}
      </div>
      ${installed ? `
        <button type="button" class="btn btn-secondary btn-sm sm-ext-action is-installed"
                disabled aria-disabled="true" data-js-installed="${esc(entry.id || '')}">
          ${iconHtml('check', 'icon-sm')}<span>已安装</span>
        </button>
      ` : (scriptUrl ? `
        <button type="button" class="btn btn-primary btn-sm sm-ext-action"
                data-install-js-url="${esc(scriptUrl)}"
                data-install-js-id="${esc(entry.id || '')}"
                data-install-js-name="${esc(label)}">
          <span>安装</span>
        </button>
      ` : '<span class="badge badge-neutral">无脚本链接</span>')}
    </div>
  `;
}

function renderSuwayomiExtHtml(serverId, ext) {
  const installed = Boolean(ext?.is_installed || ext?.installed);
  const pkg = ext?.pkg_name || ext?.pkgName || ext?.name || '';
  const sub = [ext?.lang || '', ext?.version_name || ext?.version ? `v${ext.version_name || ext.version}` : '']
    .filter(Boolean)
    .join(' · ');
  return `
    <div class="ext-item sm-ext-item">
      <div class="ext-item-info">
        <div class="ext-item-name">${esc(ext?.name || pkg || '未命名扩展')}</div>
        ${sub ? `<div class="ext-item-sub">${esc(sub)}</div>` : ''}
      </div>
      ${installed ? `
        <button type="button" class="btn btn-secondary btn-sm sm-ext-action is-installed"
                disabled aria-disabled="true">
          ${iconHtml('check', 'icon-sm')}<span>已安装</span>
        </button>
      ` : `
        <button type="button" class="btn btn-primary btn-sm sm-ext-action"
                data-install-suw-srv="${esc(serverId)}"
                data-install-suw-pkg="${esc(pkg)}">
          <span>安装</span>
        </button>
      `}
    </div>
  `;
}

/**
 * 将 5 生态分段来源管理界面挂载到指定容器（同时服务于抽屉与单元测试）
 */
export function mountSourceManager(body, deps = {}) {
  const api = deps.api || defaultApi;
  const bridge = deps.bridge || defaultBridge;
  const store = deps.store || defaultStore;
  const showToast = deps.showToast || defaultShowToast;
  const haptic = deps.haptic || defaultHaptic;
  const onUpdated = typeof deps.onUpdated === 'function' ? deps.onUpdated : () => {};
  const refreshSources = deps.refreshSources || (() => refreshAllSourcesData(api, store));
  const installPublic = deps.installPublicComic || installPublicComic;
  const renderExtensionList = deps.extensionList || extensionList;
  const options = deps.options || {};

  const initialTab = resolveTabForFocusId(options.focusId, options.initialTab || 'quick');

  const state = {
    activeTab: initialTab,
    aidoku: {
      activeRepoUrl: '',
      baseUrl: '',
      repoName: '',
      loading: false,
      error: '',
      entries: null,
      token: 0,
    },
    js: {
      activeRepoUrl: '',
      baseUrl: '',
      repoName: '',
      loading: false,
      error: '',
      entries: null,
      token: 0,
    },
    suwayomi: {
      activeServerId: '',
      serverName: '',
      loading: false,
      error: '',
      entries: null,
      token: 0,
    },
  };

  body.innerHTML = `
    <div class="sm-shell">
      <div class="sm-tabs-sticky">
        <div class="sm-tabs-scroll">
          <div class="sm-tabs" role="tablist" aria-label="来源分类">
            ${SOURCE_MANAGER_TABS.map((t) => `
              <button type="button"
                      class="sm-tab ${t.id === state.activeTab ? 'is-active' : ''}"
                      id="sm-tab-${t.id}"
                      role="tab"
                      aria-selected="${t.id === state.activeTab ? 'true' : 'false'}"
                      aria-controls="sm-panel-${t.id}"
                      data-sm-tab="${t.id}">
                <span>${esc(t.label)}</span>
                <span class="sm-tab-count" data-sm-tab-count="${t.id}" hidden></span>
              </button>
            `).join('')}
          </div>
        </div>
      </div>

      <!-- 1. 快速试读 -->
      <section class="sm-panel" id="sm-panel-quick" role="tabpanel" aria-labelledby="sm-tab-quick" data-sm-panel="quick" ${state.activeTab === 'quick' ? '' : 'hidden'}>
        <p class="sm-lead">不用折腾任何配置，点一下就能添加公开漫画立即试读；也可以按你的习惯选择其他来源。</p>
        <div id="sm-quick-public" class="sm-quick-public"></div>
        <div class="sm-subhead">按你的方式添加更多来源</div>
        <div id="sm-quick-cards" class="sm-nav-grid"></div>
      </section>

      <!-- 2. Aidoku (.aix) -->
      <section class="sm-panel" id="sm-panel-aidoku" role="tabpanel" aria-labelledby="sm-tab-aidoku" data-sm-panel="aidoku" ${state.activeTab === 'aidoku' ? '' : 'hidden'}>
        <p class="sm-lead">粘贴 Aidoku 社区仓库地址，随时打开扩展商店搜索并一键安装漫画源。</p>
        <div class="sm-card">
          <div class="field-group sm-field-tight">
            <label class="field-label" for="aidoku-repo-url">订阅 Aidoku 仓库</label>
            <div class="sm-input-row">
              <input id="aidoku-repo-url" class="input" type="url" placeholder="https://.../index.min.json" autocomplete="off" />
              <button type="button" class="btn btn-primary btn-sm" id="add-aidoku-repo">订阅</button>
            </div>
          </div>
        </div>

        <div class="sm-subhead-row">
          <span class="sm-subhead">已订阅仓库</span>
          <span class="sm-subhead-meta" id="aidoku-repo-count"></span>
        </div>
        <div id="aidoku-repo-list" class="sm-repo-list"></div>

        <div id="aidoku-repo-entries" class="sm-entries-box"></div>

        <details class="sm-fold" id="aidoku-manual-details">
          <summary class="sm-fold-summary">
            <span>手动通过链接或本地文件安装 .aix 包</span>
            ${iconHtml('chevron-down', 'icon-sm sm-fold-chevron')}
          </summary>
          <div class="sm-fold-body">
            <div class="field-group sm-field-tight">
              <label class="field-label" for="aidoku-aix-url">.aix 文件下载地址</label>
              <div class="sm-input-row">
                <input id="aidoku-aix-url" class="input" type="url" placeholder="https://.../source.aix" autocomplete="off" />
                <button type="button" class="btn btn-secondary btn-sm" id="install-aidoku-url">安装</button>
              </div>
            </div>
            <div class="sm-fold-actions">
              <button type="button" class="btn btn-secondary btn-sm" id="pick-aidoku-file">
                ${iconHtml('upload', 'icon-sm')}<span>选择本地 .aix 文件</span>
              </button>
            </div>
          </div>
        </details>
      </section>

      <!-- 3. JS 扩展源 -->
      <section class="sm-panel" id="sm-panel-js" role="tabpanel" aria-labelledby="sm-tab-js" data-sm-panel="js" ${state.activeTab === 'js' ? '' : 'hidden'}>
        <p class="sm-lead">订阅社区 JS 扩展仓库并一键安装，兼容常见 JS 漫画源格式，随时浏览或移除仓库。</p>
        <div class="sm-card">
          <div class="field-group sm-field-tight">
            <label class="field-label" for="js-repo-url">订阅 JS 扩展仓库</label>
            <div class="sm-input-row">
              <input id="js-repo-url" class="input" type="url" placeholder="https://.../js-repo.json" autocomplete="off" />
              <button type="button" class="btn btn-primary btn-sm" id="add-js-repo">订阅</button>
            </div>
          </div>
        </div>

        <div class="sm-subhead-row">
          <span class="sm-subhead">已订阅仓库</span>
          <span class="sm-subhead-meta" id="js-repo-count"></span>
        </div>
        <div id="js-repo-list" class="sm-repo-list"></div>

        <div id="js-repo-entries" class="sm-entries-box"></div>

        <details class="sm-fold" id="js-manual-details">
          <summary class="sm-fold-summary">
            <span>粘贴或导入本地 .js 漫画源脚本</span>
            ${iconHtml('chevron-down', 'icon-sm sm-fold-chevron')}
          </summary>
          <div class="sm-fold-body">
            <div class="field-group">
              <label class="field-label" for="js-script-name">脚本名称或本地文件</label>
              <div class="sm-input-row">
                <input id="js-script-name" class="input" placeholder="例如 my_source.js" autocomplete="off" />
                <button type="button" class="btn btn-secondary btn-sm" id="pick-js-file">选文件</button>
              </div>
            </div>
            <div class="field-group">
              <label class="field-label" for="js-script-body">脚本内容</label>
              <textarea id="js-script-body" class="textarea" placeholder="在此粘贴 .js 漫画源脚本源码…"></textarea>
            </div>
            <button type="button" class="btn btn-primary btn-sm" id="import-js-btn">导入并启用</button>
          </div>
        </details>
      </section>

      <!-- 4. Mihon (Suwayomi) -->
      <section class="sm-panel" id="sm-panel-mihon" role="tabpanel" aria-labelledby="sm-tab-mihon" data-sm-panel="mihon" ${state.activeTab === 'mihon' ? '' : 'hidden'}>
        <p class="sm-lead">连接家里电脑或 NAS 上运行的 Suwayomi 服务，自动同步里面的 Mihon 漫画扩展。</p>
        <div class="sm-card">
          <div class="field-group">
            <label class="field-label" for="suw-name">名称</label>
            <input id="suw-name" class="input" placeholder="例如：家里的电脑" autocomplete="off" />
          </div>
          <div class="field-group">
            <label class="field-label" for="suw-url">服务地址</label>
            <input id="suw-url" class="input" type="url" placeholder="http://192.168.1.10:4567" autocomplete="off" />
          </div>
          <div class="field-group">
            <label class="field-label" for="suw-auth">登录验证</label>
            <select id="suw-auth" class="select">
              <option value="none">无需验证</option>
              <option value="basic">账号密码</option>
              <option value="bearer">访问令牌</option>
            </select>
          </div>
          <div id="sm-suw-auth-fields" class="sm-auth-fields" hidden>
            <div class="field-group" id="sm-suw-user-group">
              <label class="field-label" for="suw-user">用户名</label>
              <input id="suw-user" class="input" placeholder="账号名称" autocomplete="off" />
            </div>
            <div class="field-group">
              <label class="field-label" for="suw-secret">密码或访问令牌</label>
              <input id="suw-secret" class="input" type="password" placeholder="留空表示不修改" />
            </div>
          </div>
          <button type="button" class="btn btn-primary btn-sm sm-submit-btn" id="save-suw-btn">保存并同步来源</button>
        </div>

        <div class="sm-subhead-row">
          <span class="sm-subhead">已保存的服务器</span>
          <span class="sm-subhead-meta" id="suw-server-count"></span>
        </div>
        <div id="sm-suw-servers" class="sm-repo-list"></div>
        <div id="suw-ext-list" class="sm-entries-box"></div>
      </section>

      <!-- 5. 自建库 (OPDS / Komga / Kavita) -->
      <section class="sm-panel" id="sm-panel-selfhosted" role="tabpanel" aria-labelledby="sm-tab-selfhosted" data-sm-panel="selfhosted" ${state.activeTab === 'selfhosted' ? '' : 'hidden'}>
        <p class="sm-lead">把你自己搭的 Komga、Kavita、LANraragi 或其他 OPDS 书库接入页间，随时翻阅收藏。</p>
        <div class="sm-card">
          <div class="field-group">
            <label class="field-label" for="opds-name">书库名称</label>
            <input id="opds-name" class="input" placeholder="例如：家里的 Komga 书库" autocomplete="off" />
          </div>
          <div class="field-group">
            <label class="field-label" for="opds-url">书库目录地址</label>
            <input id="opds-url" class="input" type="url" placeholder="http://192.168.1.10:25600/opds/v1.2/catalog" autocomplete="off" />
          </div>
          <details class="sm-fold sm-fold-inline" id="opds-auth-details">
            <summary class="sm-fold-summary">
              <span>需要账号密码或 API 密钥？展开填写（可选）</span>
              ${iconHtml('chevron-down', 'icon-sm sm-fold-chevron')}
            </summary>
            <div class="sm-fold-body">
              <div class="sm-form-row-2">
                <div class="field-group">
                  <label class="field-label" for="opds-user">用户名</label>
                  <input id="opds-user" class="input" placeholder="可选" autocomplete="off" />
                </div>
                <div class="field-group">
                  <label class="field-label" for="opds-pass">密码</label>
                  <input id="opds-pass" class="input" type="password" placeholder="可选" />
                </div>
              </div>
              <div class="field-group sm-field-tight">
                <label class="field-label" for="opds-apikey">API 密钥 / 访问令牌</label>
                <input id="opds-apikey" class="input" type="password" placeholder="Komga / LANraragi 可选" />
              </div>
            </div>
          </details>
          <button type="button" class="btn btn-primary btn-sm sm-submit-btn" id="save-opds-btn">保存自建书库</button>
        </div>

        <div class="sm-subhead-row">
          <span class="sm-subhead">已配置书库</span>
          <span class="sm-subhead-meta" id="opds-server-count"></span>
        </div>
        <div id="sm-opds-servers" class="sm-repo-list"></div>
      </section>
    </div>
  `;

  const syncSuwAuthFields = () => {
    const authSel = body.querySelector('#suw-auth');
    const authBox = body.querySelector('#sm-suw-auth-fields');
    const userGroup = body.querySelector('#sm-suw-user-group');
    if (!authSel || !authBox) return;
    const mode = authSel.value || 'none';
    authBox.hidden = mode === 'none';
    if (userGroup) userGroup.hidden = mode !== 'basic';
  };

  const syncTabs = () => {
    for (const tab of SOURCE_MANAGER_TABS) {
      const btn = body.querySelector(`[data-sm-tab="${tab.id}"]`);
      const panel = body.querySelector(`[data-sm-panel="${tab.id}"]`);
      const active = tab.id === state.activeTab;
      if (btn) {
        btn.classList?.toggle('is-active', active);
        btn.setAttribute?.('aria-selected', active ? 'true' : 'false');
      }
      if (panel) {
        panel.hidden = !active;
      }
      const badge = body.querySelector(`[data-sm-tab-count="${tab.id}"]`);
      if (badge) {
        const count = tabBadgeCount(tab.id, store);
        badge.textContent = count > 0 ? String(count) : '';
        badge.hidden = count <= 0;
      }
    }
  };

  const renderQuickPanel = () => {
    const pubBox = body.querySelector('#sm-quick-public');
    if (pubBox) {
      pubBox.innerHTML = publicComics(store.sources);
    }
    const cardBox = body.querySelector('#sm-quick-cards');
    if (cardBox) {
      cardBox.innerHTML = QUICK_NAV_CARDS.map((card) => {
        const meta = quickCardMeta(card.tab, store);
        return `
          <button type="button" class="sm-nav-card" data-sm-jump="${card.tab}">
            <span class="sm-nav-card-icon">${iconHtml(card.icon, 'icon-sm')}</span>
            <span class="sm-nav-card-copy">
              <span class="sm-nav-card-title-row">
                <span class="sm-nav-card-title">${esc(card.title)}</span>
                ${meta ? `<span class="badge badge-neutral">${esc(meta)}</span>` : ''}
              </span>
              <span class="sm-nav-card-desc">${esc(card.desc)}</span>
            </span>
            <span class="sm-nav-card-arrow" aria-hidden="true">${iconHtml('chevron-right', 'icon-sm')}</span>
          </button>
        `;
      }).join('');
    }
  };

  const renderAidokuRepoList = () => {
    const repos = (store.aidokuRepos || []).map(normalizeRepoItem).filter(Boolean);
    const countEl = body.querySelector('#aidoku-repo-count');
    if (countEl) countEl.textContent = repos.length ? `${repos.length} 个` : '';
    const box = body.querySelector('#aidoku-repo-list');
    if (!box) return;
    if (!repos.length) {
      box.innerHTML = '<p class="sm-empty-hint">还没有订阅 Aidoku 仓库，在上方粘贴地址后即可浏览并安装扩展。</p>';
      return;
    }
    box.innerHTML = repos.map((repo) => {
      const isBrowsing = state.aidoku.activeRepoUrl === repo.url;
      return `
        <div class="sm-repo-item ${isBrowsing ? 'is-active' : ''}" data-aidoku-repo-row="${esc(repo.url)}">
          <div class="sm-repo-lead">
            <span class="sm-repo-icon" aria-hidden="true">${iconHtml('globe', 'icon-sm')}</span>
            <div class="sm-repo-info">
              <div class="sm-repo-name-row">
                <div class="sm-repo-name">${esc(repo.name)}</div>
                ${isBrowsing ? '<span class="sm-repo-active-pill">浏览中</span>' : ''}
              </div>
              <div class="sm-repo-url" title="${esc(repo.url)}">${esc(repo.url)}</div>
            </div>
          </div>
          <div class="sm-repo-actions">
            <button type="button"
                    class="btn ${isBrowsing ? 'btn-primary' : 'btn-secondary'} btn-sm"
                    data-browse-aidoku-repo="${esc(repo.url)}"
                    data-repo-name="${esc(repo.name)}">
              <span>${isBrowsing ? '刷新扩展' : '浏览扩展'}</span>
            </button>
            <button type="button"
                    class="btn btn-danger btn-sm"
                    data-delete-aidoku-repo="${esc(repo.url)}"
                    aria-label="删除仓库 ${esc(repo.name)}">
              <span>删除</span>
            </button>
          </div>
        </div>
      `;
    }).join('');
  };

  const renderAidokuEntries = () => {
    const box = body.querySelector('#aidoku-repo-entries');
    if (!box) return;
    const { activeRepoUrl, repoName, loading, error, entries } = state.aidoku;
    if (!activeRepoUrl && !loading && !error && !entries) {
      box.innerHTML = '';
      return;
    }
    const header = `
      <div class="sm-entries-head">
        <div class="sm-entries-title-wrap">
          <div class="sm-entries-title">${esc(repoName || friendlyRepoName(activeRepoUrl))}</div>
          ${Array.isArray(entries) ? `<span class="badge badge-neutral">${entries.length} 个扩展</span>` : ''}
        </div>
        <button type="button" class="btn btn-ghost btn-sm" data-close-aidoku-entries>收起</button>
      </div>
    `;
    if (loading) {
      box.innerHTML = `
        <div class="sm-entries-card">
          ${header}
          <div class="sm-entries-status">
            <span class="spinner"></span>
            <span>正在获取仓库扩展列表…</span>
          </div>
        </div>
      `;
      return;
    }
    if (error) {
      box.innerHTML = `
        <div class="sm-entries-card">
          ${header}
          <div class="diag-card is-error">
            <div class="diag-copy">
              <div class="diag-title">获取扩展列表失败</div>
              <p class="diag-msg">${esc(error)}</p>
            </div>
            <button type="button" class="btn btn-secondary btn-sm" data-retry-aidoku-repo="${esc(activeRepoUrl)}">重试</button>
          </div>
        </div>
      `;
      return;
    }
    if (!Array.isArray(entries) || entries.length === 0) {
      box.innerHTML = `
        <div class="sm-entries-card">
          ${header}
          <p class="sm-empty-hint">这个仓库暂未返回可安装的 Aidoku 扩展。</p>
        </div>
      `;
      return;
    }
    box.innerHTML = `
      <div class="sm-entries-card">
        ${header}
        <div class="sm-ext-list-host" data-aidoku-ext-host></div>
      </div>
    `;
    const host = box.querySelector('[data-aidoku-ext-host]');
    if (host) {
      const resolveBase = state.aidoku.baseUrl || activeRepoUrl;
      renderExtensionList(host, entries, (s) => renderAidokuEntryHtml(s, resolveBase, store.sources));
    }
  };

  const renderJsRepoList = () => {
    const repos = (store.jsRepos || []).map(normalizeRepoItem).filter(Boolean);
    const countEl = body.querySelector('#js-repo-count');
    if (countEl) countEl.textContent = repos.length ? `${repos.length} 个` : '';
    const box = body.querySelector('#js-repo-list');
    if (!box) return;
    if (!repos.length) {
      box.innerHTML = '<p class="sm-empty-hint">还没有订阅 JS 扩展仓库，在上方粘贴地址后就能浏览并一键安装。</p>';
      return;
    }
    box.innerHTML = repos.map((repo) => {
      const isBrowsing = state.js.activeRepoUrl === repo.url;
      return `
        <div class="sm-repo-item ${isBrowsing ? 'is-active' : ''}" data-js-repo-row="${esc(repo.url)}">
          <div class="sm-repo-lead">
            <span class="sm-repo-icon" aria-hidden="true">${iconHtml('code', 'icon-sm')}</span>
            <div class="sm-repo-info">
              <div class="sm-repo-name-row">
                <div class="sm-repo-name">${esc(repo.name)}</div>
                ${isBrowsing ? '<span class="sm-repo-active-pill">浏览中</span>' : ''}
              </div>
              <div class="sm-repo-url" title="${esc(repo.url)}">${esc(repo.url)}</div>
            </div>
          </div>
          <div class="sm-repo-actions">
            <button type="button"
                    class="btn ${isBrowsing ? 'btn-primary' : 'btn-secondary'} btn-sm"
                    data-browse-js-repo="${esc(repo.url)}"
                    data-repo-name="${esc(repo.name)}">
              <span>${isBrowsing ? '刷新扩展' : '浏览扩展'}</span>
            </button>
            <button type="button"
                    class="btn btn-danger btn-sm"
                    data-delete-js-repo="${esc(repo.url)}"
                    aria-label="删除 JS 仓库 ${esc(repo.name)}">
              <span>删除</span>
            </button>
          </div>
        </div>
      `;
    }).join('');
  };

  const renderJsEntries = () => {
    const box = body.querySelector('#js-repo-entries');
    if (!box) return;
    const { activeRepoUrl, repoName, loading, error, entries } = state.js;
    if (!activeRepoUrl && !loading && !error && !entries) {
      box.innerHTML = '';
      return;
    }
    const header = `
      <div class="sm-entries-head">
        <div class="sm-entries-title-wrap">
          <div class="sm-entries-title">${esc(repoName || friendlyRepoName(activeRepoUrl))}</div>
          ${Array.isArray(entries) ? `<span class="badge badge-neutral">${entries.length} 个扩展</span>` : ''}
        </div>
        <button type="button" class="btn btn-ghost btn-sm" data-close-js-entries>收起</button>
      </div>
    `;
    if (loading) {
      box.innerHTML = `
        <div class="sm-entries-card">
          ${header}
          <div class="sm-entries-status">
            <span class="spinner"></span>
            <span>正在获取 JS 仓库扩展列表…</span>
          </div>
        </div>
      `;
      return;
    }
    if (error) {
      box.innerHTML = `
        <div class="sm-entries-card">
          ${header}
          <div class="diag-card is-error">
            <div class="diag-copy">
              <div class="diag-title">获取 JS 扩展列表失败</div>
              <p class="diag-msg">${esc(error)}</p>
            </div>
            <button type="button" class="btn btn-secondary btn-sm" data-retry-js-repo="${esc(activeRepoUrl)}">重试</button>
          </div>
        </div>
      `;
      return;
    }
    if (!Array.isArray(entries) || entries.length === 0) {
      box.innerHTML = `
        <div class="sm-entries-card">
          ${header}
          <p class="sm-empty-hint">这个仓库暂未返回可安装的 JS 扩展源。</p>
        </div>
      `;
      return;
    }
    box.innerHTML = `
      <div class="sm-entries-card">
        ${header}
        <div class="sm-ext-list-host" data-js-ext-host></div>
      </div>
    `;
    const host = box.querySelector('[data-js-ext-host]');
    if (host) {
      const resolveBase = state.js.baseUrl || activeRepoUrl;
      renderExtensionList(host, entries, (en) => renderJsEntryHtml(en, resolveBase, store.sources));
    }
  };

  const renderMihonServers = () => {
    const servers = store.suwayomiServers || [];
    const countEl = body.querySelector('#suw-server-count');
    if (countEl) countEl.textContent = servers.length ? `${servers.length} 台` : '';
    const box = body.querySelector('#sm-suw-servers');
    if (!box) return;
    if (!servers.length) {
      box.innerHTML = '<p class="sm-empty-hint">尚未添加 Suwayomi 服务器。</p>';
      return;
    }
    box.innerHTML = servers.map((srv) => {
      const isBrowsing = state.suwayomi.activeServerId === srv.id;
      return `
        <div class="sm-repo-item ${isBrowsing ? 'is-active' : ''}">
          <div class="sm-repo-lead">
            <span class="sm-repo-icon" aria-hidden="true">${iconHtml('server', 'icon-sm')}</span>
            <div class="sm-repo-info">
              <div class="sm-repo-name-row">
                <div class="sm-repo-name">${esc(srv.name || srv.id)}</div>
                ${isBrowsing ? '<span class="sm-repo-active-pill">浏览中</span>' : ''}
              </div>
              <div class="sm-repo-url" title="${esc(srv.base_url || '')}">${esc(srv.base_url || '')}</div>
            </div>
          </div>
          <div class="sm-repo-actions">
            <button type="button" class="btn btn-secondary btn-sm" data-suw-sync="${esc(srv.id)}">同步来源</button>
            <button type="button" class="btn btn-secondary btn-sm" data-suw-test="${esc(srv.id)}">测通</button>
            <button type="button" class="btn ${isBrowsing ? 'btn-primary' : 'btn-secondary'} btn-sm"
                    data-suw-exts="${esc(srv.id)}" data-suw-name="${esc(srv.name || srv.id)}">
              ${isBrowsing ? '刷新扩展' : '浏览扩展'}
            </button>
            <button type="button" class="btn btn-danger btn-sm" data-suw-del="${esc(srv.id)}" aria-label="删除服务器">删除</button>
          </div>
        </div>
      `;
    }).join('');
  };

  const renderSuwayomiEntries = () => {
    const listBox = body.querySelector('#suw-ext-list');
    if (!listBox) return;
    const { activeServerId, serverName, loading, error, entries } = state.suwayomi;
    if (!activeServerId && !loading && !error && !entries) {
      listBox.innerHTML = '';
      return;
    }
    const header = `
      <div class="sm-entries-head">
        <div class="sm-entries-title-wrap">
          <div class="sm-entries-title">${esc(serverName || activeServerId)}</div>
          ${Array.isArray(entries) ? `<span class="badge badge-neutral">${entries.length} 个扩展</span>` : ''}
        </div>
        <button type="button" class="btn btn-ghost btn-sm" data-close-suw-entries>收起</button>
      </div>
    `;
    if (loading) {
      listBox.innerHTML = `
        <div class="sm-entries-card">
          ${header}
          <div class="sm-entries-status">
            <span class="spinner"></span>
            <span>正在拉取远程 Mihon 扩展…</span>
          </div>
        </div>
      `;
      return;
    }
    if (error) {
      listBox.innerHTML = `
        <div class="sm-entries-card">
          ${header}
          <div class="diag-card is-error">
            <div class="diag-copy">
              <div class="diag-title">获取远程扩展失败</div>
              <p class="diag-msg">${esc(error)}</p>
            </div>
            <button type="button" class="btn btn-secondary btn-sm" data-suw-exts="${esc(activeServerId)}" data-suw-name="${esc(serverName)}">重试</button>
          </div>
        </div>
      `;
      return;
    }
    if (!Array.isArray(entries) || entries.length === 0) {
      listBox.innerHTML = `
        <div class="sm-entries-card">
          ${header}
          <p class="sm-empty-hint">该服务器暂未返回可安装扩展。</p>
        </div>
      `;
      return;
    }
    listBox.innerHTML = `
      <div class="sm-entries-card">
        ${header}
        <div class="sm-ext-list-host" data-suw-ext-host></div>
      </div>
    `;
    const host = listBox.querySelector('[data-suw-ext-host]');
    if (host) {
      renderExtensionList(host, entries, (ext) => renderSuwayomiExtHtml(activeServerId, ext));
    }
  };

  const renderOpdsServers = () => {
    const servers = store.opdsServers || [];
    const countEl = body.querySelector('#opds-server-count');
    if (countEl) countEl.textContent = servers.length ? `${servers.length} 个` : '';
    const box = body.querySelector('#sm-opds-servers');
    if (!box) return;
    if (!servers.length) {
      box.innerHTML = '<p class="sm-empty-hint">尚未配置 Komga / Kavita / OPDS 自建书库。</p>';
      return;
    }
    box.innerHTML = servers.map((srv) => `
      <div class="sm-repo-item">
        <div class="sm-repo-lead">
          <span class="sm-repo-icon" aria-hidden="true">${iconHtml('folder', 'icon-sm')}</span>
          <div class="sm-repo-info">
            <div class="sm-repo-name">${esc(srv.name || srv.id)}</div>
            <div class="sm-repo-url" title="${esc(srv.base_url || '')}">${esc(srv.base_url || '')}</div>
          </div>
        </div>
        <div class="sm-repo-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-opds-test="${esc(srv.id)}">测通</button>
          <button type="button" class="btn btn-danger btn-sm" data-opds-del="${esc(srv.id)}" aria-label="删除自建书库">删除</button>
        </div>
      </div>
    `).join('');
  };

  const syncAllDynamic = () => {
    syncTabs();
    renderQuickPanel();
    renderAidokuRepoList();
    renderJsRepoList();
    renderMihonServers();
    renderOpdsServers();
  };

  const switchTab = (nextTab) => {
    if (!VALID_TAB_IDS.has(nextTab)) return;
    state.activeTab = nextTab;
    syncTabs();
    const tabBtn = body.querySelector(`[data-sm-tab="${nextTab}"]`);
    if (tabBtn && typeof tabBtn.scrollIntoView === 'function') {
      try {
        tabBtn.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
      } catch { /* ignore */ }
    }
  };

  const focusControl = (focusId) => {
    const clean = String(focusId || '').trim().replace(/^#/, '');
    if (!clean) return;
    const targetTab = resolveTabForFocusId(clean, state.activeTab);
    switchTab(targetTab);
    const foldId = resolveFoldForFocusId(clean);
    if (foldId) {
      const details = body.querySelector(`#${foldId}`);
      if (details) details.open = true;
    }
    if (clean === 'suw-user' || clean === 'suw-secret') {
      const authBox = body.querySelector('#sm-suw-auth-fields');
      if (authBox) authBox.hidden = false;
    }
    const doFocus = () => {
      const targetEl = body.querySelector(`#${clean}`);
      if (!targetEl) return;
      try { targetEl.scrollIntoView?.({ behavior: 'smooth', block: 'center' }); } catch { /* ignore */ }
      try { targetEl.focus?.({ preventScroll: true }); } catch { /* ignore */ }
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(doFocus);
    } else {
      doFocus();
    }
  };

  const browseAidokuRepo = async (url, repoName = '') => {
    const cleanUrl = String(url || '').trim();
    if (!cleanUrl) return;
    const token = ++state.aidoku.token;
    state.aidoku = {
      ...state.aidoku,
      activeRepoUrl: cleanUrl,
      repoName: repoName || friendlyRepoName(cleanUrl),
      loading: true,
      error: '',
      entries: null,
      token,
    };
    renderAidokuRepoList();
    renderAidokuEntries();
    try {
      const res = await api.fetchAidokuRepoEntries(cleanUrl, { silent: true });
      if (token !== state.aidoku.token) return;
      const entries = extractAidokuEntries(res);
      state.aidoku = {
        ...state.aidoku,
        baseUrl: res?.index?.index_url || res?.url || cleanUrl,
        repoName: res?.index?.name || res?.name || state.aidoku.repoName,
        loading: false,
        error: '',
        entries,
      };
      renderAidokuEntries();
    } catch (err) {
      if (token !== state.aidoku.token) return;
      state.aidoku = {
        ...state.aidoku,
        loading: false,
        error: err?.message || '无法读取该仓库，请检查地址或网络',
        entries: null,
      };
      renderAidokuEntries();
    }
  };

  const browseJsRepo = async (url, repoName = '') => {
    const cleanUrl = String(url || '').trim();
    if (!cleanUrl) return;
    const token = ++state.js.token;
    state.js = {
      ...state.js,
      activeRepoUrl: cleanUrl,
      repoName: repoName || friendlyRepoName(cleanUrl),
      loading: true,
      error: '',
      entries: null,
      token,
    };
    renderJsRepoList();
    renderJsEntries();
    try {
      const res = await api.fetchJsRepoEntries(cleanUrl, { silent: true });
      if (token !== state.js.token) return;
      const entries = extractJsEntries(res);
      state.js = {
        ...state.js,
        baseUrl: res?.url || cleanUrl,
        repoName: res?.name || state.js.repoName,
        loading: false,
        error: '',
        entries,
      };
      renderJsEntries();
    } catch (err) {
      if (token !== state.js.token) return;
      state.js = {
        ...state.js,
        loading: false,
        error: err?.message || '无法读取该 JS 仓库，请检查地址或网络',
        entries: null,
      };
      renderJsEntries();
    }
  };

  const browseSuwayomiExts = async (serverId, serverName = '') => {
    const id = String(serverId || '').trim();
    if (!id) return;
    const token = ++state.suwayomi.token;
    state.suwayomi = {
      ...state.suwayomi,
      activeServerId: id,
      serverName: serverName || id,
      loading: true,
      error: '',
      entries: null,
      token,
    };
    renderMihonServers();
    renderSuwayomiEntries();
    try {
      const res = await api.getSuwayomiExtensions(id, { silent: true });
      if (token !== state.suwayomi.token) return;
      const exts = Array.isArray(res?.extensions) ? res.extensions : (Array.isArray(res) ? res : []);
      state.suwayomi = {
        ...state.suwayomi,
        loading: false,
        error: '',
        entries: exts,
      };
      renderSuwayomiEntries();
    } catch (err) {
      if (token !== state.suwayomi.token) return;
      state.suwayomi = {
        ...state.suwayomi,
        loading: false,
        error: err?.message || '获取远程 Mihon 扩展失败',
        entries: null,
      };
      renderSuwayomiEntries();
    }
  };

  const submitAidokuRepo = async () => {
    const input = body.querySelector('#aidoku-repo-url');
    const btn = body.querySelector('#add-aidoku-repo');
    const url = String(input?.value || '').trim();
    if (!url) {
      showToast('请输入 Aidoku 仓库地址', 'error');
      return;
    }
    if (btn) btn.disabled = true;
    try {
      const res = await api.addAidokuRepo(url, '', { silent: true });
      await refreshSources();
      if (input) input.value = '';
      const entries = extractAidokuEntries(res);
      state.aidoku = {
        activeRepoUrl: url,
        baseUrl: res?.index?.index_url || res?.repo_url || url,
        repoName: res?.index?.name || res?.name || friendlyRepoName(url),
        loading: false,
        error: '',
        entries,
        token: state.aidoku.token + 1,
      };
      syncAllDynamic();
      renderAidokuEntries();
      showToast(`已订阅 Aidoku 仓库${entries.length ? `（共 ${entries.length} 个扩展）` : ''}`, 'success');
      onUpdated();
    } catch (err) {
      if (err?.message) showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  };

  const submitJsRepo = async () => {
    const input = body.querySelector('#js-repo-url');
    const btn = body.querySelector('#add-js-repo');
    const url = String(input?.value || '').trim();
    if (!url) {
      showToast('请输入 JS 扩展仓库地址', 'error');
      return;
    }
    if (btn) btn.disabled = true;
    try {
      const res = await api.addJsRepo(url, { silent: true });
      await refreshSources();
      if (input) input.value = '';
      const entries = extractJsEntries(res);
      state.js = {
        activeRepoUrl: url,
        baseUrl: res?.repo_url || res?.url || url,
        repoName: res?.name || friendlyRepoName(url),
        loading: false,
        error: '',
        entries,
        token: state.js.token + 1,
      };
      syncAllDynamic();
      renderJsEntries();
      showToast(`已订阅 JS 仓库${entries.length ? `（共 ${entries.length} 个扩展）` : ''}`, 'success');
      onUpdated();
    } catch (err) {
      if (err?.message) showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  };

  const deleteAidokuRepo = async (url, btnEl) => {
    const cleanUrl = String(url || '').trim();
    if (!cleanUrl) return;
    if (btnEl) btnEl.disabled = true;
    try {
      const res = await api.deleteAidokuRepo(cleanUrl, { silent: true });
      if (Array.isArray(res?.repos)) {
        store.aidokuRepos = res.repos;
      }
      await refreshSources();
      if (state.aidoku.activeRepoUrl === cleanUrl) {
        state.aidoku = {
          activeRepoUrl: '',
          repoName: '',
          loading: false,
          error: '',
          entries: null,
          token: state.aidoku.token + 1,
        };
        renderAidokuEntries();
      }
      syncAllDynamic();
      haptic('light');
      showToast('已删除 Aidoku 仓库', 'info');
      onUpdated();
    } catch (err) {
      if (btnEl) btnEl.disabled = false;
      if (err?.message) showToast(err.message, 'error');
    }
  };

  const deleteJsRepo = async (url, btnEl) => {
    const cleanUrl = String(url || '').trim();
    if (!cleanUrl) return;
    if (btnEl) btnEl.disabled = true;
    try {
      const res = await api.deleteJsRepo(cleanUrl, { silent: true });
      if (Array.isArray(res?.repos)) {
        store.jsRepos = res.repos;
      }
      await refreshSources();
      if (state.js.activeRepoUrl === cleanUrl) {
        state.js = {
          activeRepoUrl: '',
          repoName: '',
          loading: false,
          error: '',
          entries: null,
          token: state.js.token + 1,
        };
        renderJsEntries();
      }
      syncAllDynamic();
      haptic('light');
      showToast('已删除 JS 扩展仓库', 'info');
      onUpdated();
    } catch (err) {
      if (btnEl) btnEl.disabled = false;
      if (err?.message) showToast(err.message, 'error');
    }
  };

  // 初次渲染全部动态区域
  syncSuwAuthFields();
  syncAllDynamic();

  if (options.focusId) {
    focusControl(options.focusId);
  }

  // 事件监听
  const handleChange = (e) => {
    if (e.target?.id === 'suw-auth' || e.target?.closest?.('#suw-auth')) {
      syncSuwAuthFields();
    }
  };

  const handleKeydown = (e) => {
    if (e.key !== 'Enter') return;
    if (e.target?.id === 'aidoku-repo-url') {
      e.preventDefault?.();
      submitAidokuRepo();
    } else if (e.target?.id === 'js-repo-url') {
      e.preventDefault?.();
      submitJsRepo();
    }
  };

  const handleClick = async (e) => {
    const target = e.target;
    if (!target || typeof target.closest !== 'function') return;

    // 1. 顶部分段标签切换
    const tabBtn = target.closest('[data-sm-tab]');
    if (tabBtn) {
      const next = tabBtn.getAttribute('data-sm-tab');
      haptic('light');
      switchTab(next);
      return;
    }

    // 2. 快速试读页场景卡片跳转
    const jumpBtn = target.closest('[data-sm-jump]');
    if (jumpBtn) {
      const next = jumpBtn.getAttribute('data-sm-jump');
      haptic('light');
      switchTab(next);
      return;
    }

    // 3. 一键试读公开漫画
    const addPublic = target.closest('[data-public-comic]');
    if (addPublic) {
      addPublic.disabled = true;
      try {
        const key = addPublic.dataset?.publicComic || addPublic.getAttribute('data-public-comic');
        const name = await installPublic(key, api);
        await refreshSources();
        addPublic.textContent = '已添加';
        addPublic.setAttribute?.('aria-label', `已添加 ${name}`);
        syncAllDynamic();
        showToast(`已添加 ${name}，回到探索即可试读`, 'success');
        onUpdated();
      } catch (err) {
        addPublic.disabled = false;
        showToast(err?.message || '添加失败', 'error');
      }
      return;
    }

    // 4. Aidoku 仓库：订阅 / 浏览 / 重试 / 收起 / 删除
    if (target.closest('#add-aidoku-repo')) {
      await submitAidokuRepo();
      return;
    }
    const browseAidokuBtn = target.closest('[data-browse-aidoku-repo]');
    if (browseAidokuBtn) {
      const url = browseAidokuBtn.getAttribute('data-browse-aidoku-repo');
      const name = browseAidokuBtn.getAttribute('data-repo-name') || '';
      await browseAidokuRepo(url, name);
      return;
    }
    const retryAidokuBtn = target.closest('[data-retry-aidoku-repo]');
    if (retryAidokuBtn) {
      await browseAidokuRepo(retryAidokuBtn.getAttribute('data-retry-aidoku-repo'), state.aidoku.repoName);
      return;
    }
    if (target.closest('[data-close-aidoku-entries]')) {
      state.aidoku = { activeRepoUrl: '', repoName: '', loading: false, error: '', entries: null, token: state.aidoku.token + 1 };
      renderAidokuRepoList();
      renderAidokuEntries();
      return;
    }
    const delAidokuBtn = target.closest('[data-delete-aidoku-repo]');
    if (delAidokuBtn) {
      await deleteAidokuRepo(delAidokuBtn.getAttribute('data-delete-aidoku-repo'), delAidokuBtn);
      return;
    }

    // 5. Aidoku 扩展安装（仓库列表 / 直链 / 本地 .aix）
    const instAixItem = target.closest('[data-install-aidoku-url]');
    if (instAixItem) {
      const pkgUrl = instAixItem.getAttribute('data-install-aidoku-url');
      instAixItem.disabled = true;
      try {
        await api.installAidokuSource({ url: pkgUrl });
        await refreshSources();
        instAixItem.textContent = '已安装';
        instAixItem.classList?.add('is-installed');
        instAixItem.setAttribute?.('aria-disabled', 'true');
        syncTabs();
        renderQuickPanel();
        showToast('Aidoku 扩展源已安装', 'success');
        onUpdated();
      } catch {
        instAixItem.disabled = false;
      }
      return;
    }
    if (target.closest('#install-aidoku-url')) {
      const input = body.querySelector('#aidoku-aix-url');
      const url = String(input?.value || '').trim();
      if (!url) {
        showToast('请输入 .aix 下载地址', 'error');
        return;
      }
      await api.installAidokuSource({ url });
      await refreshSources();
      if (input) input.value = '';
      syncAllDynamic();
      if (state.aidoku.entries) renderAidokuEntries();
      showToast('已安装 Aidoku 扩展源', 'success');
      onUpdated();
      return;
    }
    const pickAidokuBtn = target.closest('#pick-aidoku-file');
    if (pickAidokuBtn) {
      const picked = await bridge.pickFiles('aix', { multiple: false });
      if (picked?.kind === 'paths' && picked.paths?.[0]) {
        const path = picked.paths[0];
        pickAidokuBtn.disabled = true;
        try {
          await api.installAidokuSource({ path });
          await refreshSources();
          syncAllDynamic();
          if (state.aidoku.entries) renderAidokuEntries();
          showToast(`已安装本地 Aidoku 源：${basenameFromPath(path)}`, 'success');
          onUpdated();
        } catch {
          // 错误提示已由 api.js 展示
        } finally {
          pickAidokuBtn.disabled = false;
        }
        return;
      }
      const file = picked?.files?.[0];
      if (!file) return;
      pickAidokuBtn.disabled = true;
      try {
        await api.installAidokuSource(file);
        await refreshSources();
        syncAllDynamic();
        if (state.aidoku.entries) renderAidokuEntries();
        showToast(`已安装本地 Aidoku 源：${file.name}`, 'success');
        onUpdated();
      } catch {
        // 错误提示已由 api.js 展示
      } finally {
        pickAidokuBtn.disabled = false;
      }
      return;
    }

    // 6. JS 仓库：订阅 / 浏览 / 重试 / 收起 / 删除
    if (target.closest('#add-js-repo')) {
      await submitJsRepo();
      return;
    }
    const browseJsBtn = target.closest('[data-browse-js-repo]');
    if (browseJsBtn) {
      const url = browseJsBtn.getAttribute('data-browse-js-repo');
      const name = browseJsBtn.getAttribute('data-repo-name') || '';
      await browseJsRepo(url, name);
      return;
    }
    const retryJsBtn = target.closest('[data-retry-js-repo]');
    if (retryJsBtn) {
      await browseJsRepo(retryJsBtn.getAttribute('data-retry-js-repo'), state.js.repoName);
      return;
    }
    if (target.closest('[data-close-js-entries]')) {
      state.js = { activeRepoUrl: '', repoName: '', loading: false, error: '', entries: null, token: state.js.token + 1 };
      renderJsRepoList();
      renderJsEntries();
      return;
    }
    const delJsBtn = target.closest('[data-delete-js-repo]');
    if (delJsBtn) {
      await deleteJsRepo(delJsBtn.getAttribute('data-delete-js-repo'), delJsBtn);
      return;
    }

    // 7. JS 扩展安装（仓库列表 / 本地文件 / 粘贴脚本）
    const instJsUrl = target.closest('[data-install-js-url]');
    if (instJsUrl) {
      const url = instJsUrl.getAttribute('data-install-js-url');
      instJsUrl.disabled = true;
      try {
        await api.importJsSource({ url });
        await refreshSources();
        instJsUrl.textContent = '已安装';
        instJsUrl.classList?.add('is-installed');
        instJsUrl.setAttribute?.('aria-disabled', 'true');
        syncTabs();
        renderQuickPanel();
        showToast('JS 扩展源已安装', 'success');
        onUpdated();
      } catch {
        instJsUrl.disabled = false;
      }
      return;
    }
    const pickJsBtn = target.closest('#pick-js-file');
    if (pickJsBtn) {
      const picked = await bridge.pickFiles('js', { multiple: false });
      if (picked?.kind === 'paths' && picked.paths?.[0]) {
        const path = picked.paths[0];
        pickJsBtn.disabled = true;
        try {
          await api.importJsSource({ path });
          await refreshSources();
          syncAllDynamic();
          if (state.js.entries) renderJsEntries();
          showToast(`已导入 JS 源：${basenameFromPath(path)}`, 'success');
          onUpdated();
        } catch {
          // 错误提示已由 api.js 展示
        } finally {
          pickJsBtn.disabled = false;
        }
        return;
      }
      const file = picked?.files?.[0];
      if (file) {
        const nameEl = body.querySelector('#js-script-name');
        const bodyEl = body.querySelector('#js-script-body');
        if (nameEl) nameEl.value = file.name;
        if (bodyEl) bodyEl.value = await file.text();
      }
      return;
    }
    if (target.closest('#import-js-btn')) {
      const nameEl = body.querySelector('#js-script-name');
      const bodyEl = body.querySelector('#js-script-body');
      const filename = String(nameEl?.value || '').trim() || 'custom_source.js';
      const script = String(bodyEl?.value || '').trim();
      if (!script) {
        showToast('请粘贴或选择 JS 脚本内容', 'error');
        return;
      }
      await api.importJsSource({ script, filename });
      await refreshSources();
      if (bodyEl) bodyEl.value = '';
      syncAllDynamic();
      if (state.js.entries) renderJsEntries();
      showToast(`已导入 JS 源：${filename}`, 'success');
      onUpdated();
      return;
    }

    // 8. Mihon / Suwayomi 服务器与远程扩展
    if (target.closest('#save-suw-btn')) {
      const nameEl = body.querySelector('#suw-name');
      const urlEl = body.querySelector('#suw-url');
      const authEl = body.querySelector('#suw-auth');
      const secretEl = body.querySelector('#suw-secret');
      const userEl = body.querySelector('#suw-user');
      const name = String(nameEl?.value || '').trim() || 'Suwayomi';
      const base_url = String(urlEl?.value || '').trim();
      const auth_mode = authEl?.value || 'none';
      const secret = String(secretEl?.value || '');
      const username = String(userEl?.value || '').trim();
      if (!base_url) {
        showToast('请输入 Suwayomi 服务地址', 'error');
        return;
      }
      const submit = target.closest('#save-suw-btn');
      if (submit.disabled) return;
      submit.disabled = true;
      let saved;
      try {
        saved = await api.upsertSuwayomiServer({
          id: `suw_${Date.now()}`,
          name,
          base_url,
          auth_mode,
          username: auth_mode === 'basic' ? username : null,
          password: auth_mode === 'basic' ? secret : null,
          token: auth_mode === 'bearer' ? secret : null,
          sync: true,
        });
      } catch {
        return;
      } finally {
        submit.disabled = false;
      }
      if (nameEl) nameEl.value = '';
      if (urlEl) urlEl.value = '';
      if (secretEl) secretEl.value = '';
      if (userEl) userEl.value = '';
      try { await refreshSources(); } catch {
        showToast('地址已保存，请重新打开来源列表。', 'info');
        return;
      }
      syncAllDynamic();
      const count = saved?.synced_count;
      if (Number.isInteger(count)) {
        showToast(count ? `已同步 ${count} 个漫画来源` : '已连接，服务器上还没有漫画来源', count ? 'success' : 'info');
      } else showToast('地址已保存，未能同步。请检查连接后点「同步来源」。', 'error');
      onUpdated();
      return;
    }
    const sync = target.closest('[data-suw-sync]');
    if (sync) {
      if (sync.disabled) return;
      sync.disabled = true;
      const reread = sync.dataset?.reread === 'true';
      sync.textContent = reread ? '读取中…' : '同步中…';
      let synced = reread;
      try {
        const result = reread ? null : await api.syncSuwayomiServer(sync.getAttribute('data-suw-sync'), {silent:true});
        if (!reread && !Array.isArray(result?.sources)) throw Error('invalid list');
        synced = true;
        await refreshSources();
        syncAllDynamic();
        showToast(reread ? '来源列表已刷新' : `已同步 ${result.sources.length} 个漫画来源`, 'success');
        onUpdated();
      } catch {
        if (synced) sync.dataset.reread = 'true';
        showToast(synced ? '已同步，列表刷新失败。请点「重新读取」。' : '未能同步来源，请检查服务地址和登录信息。', 'error');
      } finally {
        sync.disabled = false;
        sync.textContent = sync.dataset?.reread === 'true' ? '重新读取' : '同步来源';
      }
      return;
    }
    const testSuwBtn = target.closest('[data-suw-test]');
    if (testSuwBtn) {
      const id = testSuwBtn.getAttribute('data-suw-test');
      testSuwBtn.disabled = true;
      try {
        const r = await api.testSuwayomiServer(id);
        showToast(r?.message || 'Suwayomi 连接正常', 'success');
      } finally {
        testSuwBtn.disabled = false;
      }
      return;
    }
    const delSuwBtn = target.closest('[data-suw-del]');
    if (delSuwBtn) {
      const id = delSuwBtn.getAttribute('data-suw-del');
      delSuwBtn.disabled = true;
      try {
        await api.deleteSuwayomiServer(id);
        await refreshSources();
        if (state.suwayomi.activeServerId === id) {
          state.suwayomi = { activeServerId: '', serverName: '', loading: false, error: '', entries: null, token: state.suwayomi.token + 1 };
          renderSuwayomiEntries();
        }
        syncAllDynamic();
        showToast('已移除 Suwayomi 服务器', 'info');
        onUpdated();
      } catch {
        delSuwBtn.disabled = false;
      }
      return;
    }
    const extsBtn = target.closest('[data-suw-exts]');
    if (extsBtn) {
      const id = extsBtn.getAttribute('data-suw-exts');
      const name = extsBtn.getAttribute('data-suw-name') || '';
      await browseSuwayomiExts(id, name);
      return;
    }
    if (target.closest('[data-close-suw-entries]')) {
      state.suwayomi = { activeServerId: '', serverName: '', loading: false, error: '', entries: null, token: state.suwayomi.token + 1 };
      renderMihonServers();
      renderSuwayomiEntries();
      return;
    }
    const instSuw = target.closest('[data-install-suw-pkg]');
    if (instSuw) {
      const srvId = instSuw.getAttribute('data-install-suw-srv');
      const pkg = instSuw.getAttribute('data-install-suw-pkg');
      instSuw.disabled = true;
      try {
        const result = await api.installSuwayomiExtension(srvId, { pkg_name: pkg }, {silent:true});
        const refreshed = await refreshSources().then(() => true, () => false);
        instSuw.textContent = '已安装';
        instSuw.classList?.add('is-installed');
        instSuw.setAttribute?.('aria-disabled', 'true');
        syncTabs();
        if (!refreshed || result?.synced_count === null) showToast('扩展已安装，请点「同步来源」刷新列表。', 'info');
        else showToast(`已安装：${pkg}`, 'success');
        onUpdated();
      } catch {
        instSuw.disabled = false;
        showToast('未确认扩展安装结果，请刷新扩展列表核对。', 'error');
      }
      return;
    }

    // 9. 自建库（OPDS / Komga / Kavita）
    if (target.closest('#save-opds-btn')) {
      const nameEl = body.querySelector('#opds-name');
      const urlEl = body.querySelector('#opds-url');
      const userEl = body.querySelector('#opds-user');
      const passEl = body.querySelector('#opds-pass');
      const keyEl = body.querySelector('#opds-apikey');
      const name = String(nameEl?.value || '').trim() || 'OPDS 书库';
      const base_url = String(urlEl?.value || '').trim();
      const username = String(userEl?.value || '').trim() || undefined;
      const password = String(passEl?.value || '').trim() || undefined;
      const api_key = String(keyEl?.value || '').trim() || undefined;
      if (!base_url) {
        showToast('请输入书库目录地址', 'error');
        return;
      }
      await api.saveOpdsServer({ name, base_url, username, password, api_key });
      await refreshSources();
      if (nameEl) nameEl.value = '';
      if (urlEl) urlEl.value = '';
      if (userEl) userEl.value = '';
      if (passEl) passEl.value = '';
      if (keyEl) keyEl.value = '';
      syncAllDynamic();
      showToast('自建书库已保存', 'success');
      onUpdated();
      return;
    }
    const testOpds = target.closest('[data-opds-test]');
    if (testOpds) {
      const id = testOpds.getAttribute('data-opds-test');
      testOpds.disabled = true;
      try {
        const r = await api.testOpdsServer(id);
        showToast(
          r?.catalog_title ? `连接成功：${r.catalog_title}（${r.entry_count ?? 0} 条目）` : '自建书库连接正常',
          'success',
        );
      } catch (err) {
        showToast(err?.message || '自建书库连接失败', 'error');
      } finally {
        testOpds.disabled = false;
      }
      return;
    }
    const delOpds = target.closest('[data-opds-del]');
    if (delOpds) {
      const id = delOpds.getAttribute('data-opds-del');
      delOpds.disabled = true;
      try {
        await api.deleteOpdsServer(id);
        await refreshSources();
        syncAllDynamic();
        showToast('已移除自建书库', 'info');
        onUpdated();
      } catch {
        delOpds.disabled = false;
      }
    }
  };

  body.addEventListener('click', handleClick);
  body.addEventListener('change', handleChange);
  body.addEventListener('keydown', handleKeydown);

  return {
    getActiveTab: () => state.activeTab,
    switchTab,
    focusControl,
    browseAidokuRepo,
    browseJsRepo,
    browseSuwayomiExts,
    deleteAidokuRepo,
    deleteJsRepo,
    syncAllDynamic,
    handleClick,
    handleChange,
    handleKeydown,
    destroy() {
      body.removeEventListener('click', handleClick);
      body.removeEventListener('change', handleChange);
      body.removeEventListener('keydown', handleKeydown);
    },
  };
}

/**
 * 打开「添加漫画来源」5 生态分段抽屉
 */
export function openManageSourcesDrawer(onUpdated, options = {}) {
  let controller = null;
  return openModal({
    title: '添加漫画来源',
    sheet: 'scroll',
    bodyHtml: '<div id="eco-manage-body"></div>',
    onMount: (panel) => {
      const body = panel.querySelector('#eco-manage-body');
      if (!body) return;
      controller = mountSourceManager(body, {
        onUpdated,
        options,
      });
    },
    onClose: () => {
      controller?.destroy?.();
      controller = null;
    },
  });
}
