// node --test rust-reader/web-ui/tests/source-manager.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const storage = { length: 0, getItem: () => null, setItem() {}, removeItem() {} };
Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
Object.defineProperty(globalThis, 'sessionStorage', { value: storage, configurable: true });
globalThis.window = Object.assign(new EventTarget(), {
  localStorage: storage,
  location: { href: 'http://127.0.0.1:8787/' },
  history: { replaceState() {} },
  scrollTo() {},
});
globalThis.document = Object.assign(new EventTarget(), {
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  documentElement: {
    dataset: {},
    setAttribute() {},
    removeAttribute() {},
    classList: { toggle() {} },
  },
});
globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };

const { api } = await import('../js/api.js');
const { bridge } = await import('../js/bridge.js');
const { store } = await import('../js/state.js');
const {
  SOURCE_MANAGER_TABS,
  resolveTabForFocusId,
  resolveFoldForFocusId,
  ecosystemToManagerTab,
  normalizeRepoItem,
  extractAidokuEntries,
  extractJsEntries,
  isAidokuEntryInstalled,
  isJsEntryInstalled,
  resolveAidokuPackageUrl,
  resolveJsScriptUrl,
  mountSourceManager,
} = await import('../js/views/source-manager.js');
const { renderDiscoverView, openWebVerifyDialog } = await import('../js/views/discover.js');

// ── 轻量级 DOM 树模拟器（驱动真实 mountSourceManager 与 extensionList） ──
const VOID_TAGS = new Set(['input', 'img', 'br', 'hr', 'meta', 'link', 'path', 'circle', 'rect', 'polygon', 'line']);

function decodeHtml(str) {
  return String(str || '')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

function camelCase(name) {
  return name.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

class FakeElement extends EventTarget {
  constructor(tagName) {
    super();
    this.tagName = String(tagName || 'div').toUpperCase();
    this.attrs = new Map();
    this.children = [];
    this.parentNode = null;
    this._text = '';
    this._value = undefined;
    this.focused = false;
    this.scrolled = false;
    this.open = false;
    this.classList = {
      add: (...cls) => {
        const set = new Set(this._classes());
        for (const c of cls) if (c) set.add(c);
        this.attrs.set('class', [...set].join(' '));
      },
      remove: (...cls) => {
        const set = new Set(this._classes());
        for (const c of cls) set.delete(c);
        this.attrs.set('class', [...set].join(' '));
      },
      toggle: (c, force) => {
        const has = this._classes().includes(c);
        const next = force === undefined ? !has : Boolean(force);
        if (next) this.classList.add(c);
        else this.classList.remove(c);
        return next;
      },
      contains: (c) => this._classes().includes(c),
    };
  }

  _classes() {
    return String(this.attrs.get('class') || '').split(/\s+/).filter(Boolean);
  }

  get id() {
    return this.attrs.get('id') || '';
  }

  set id(v) {
    this.attrs.set('id', String(v || ''));
  }

  get hidden() {
    return this.attrs.has('hidden');
  }

  set hidden(v) {
    if (v) this.attrs.set('hidden', '');
    else this.attrs.delete('hidden');
  }

  get disabled() {
    return this.attrs.has('disabled');
  }

  set disabled(v) {
    if (v) this.attrs.set('disabled', '');
    else this.attrs.delete('disabled');
  }

  get value() {
    if (this._value !== undefined) return this._value;
    if (this.tagName === 'SELECT') {
      const selected = this.children.find((c) => c.tagName === 'OPTION' && c.attrs.has('selected')) || this.children[0];
      return selected ? (selected.attrs.get('value') ?? selected.textContent) : '';
    }
    return this.attrs.get('value') ?? this._text;
  }

  set value(v) {
    this._value = String(v ?? '');
    this.attrs.set('value', this._value);
  }

  get dataset() {
    const out = {};
    for (const [k, v] of this.attrs.entries()) {
      if (k.startsWith('data-')) out[camelCase(k.slice(5))] = v;
    }
    return out;
  }

  get textContent() {
    if (!this.children.length) return this._text;
    return [this._text, ...this.children.map((c) => c.textContent)].join('');
  }

  set textContent(v) {
    this.children = [];
    this._text = String(v ?? '');
  }

  get innerHTML() {
    return this.children.map((c) => c.outerHTML).join('') || this._text;
  }

  set innerHTML(html) {
    this.children = [];
    this._text = '';
    appendParsedHtml(this, html);
  }

  get outerHTML() {
    const tag = this.tagName.toLowerCase();
    const attrText = [...this.attrs.entries()]
      .map(([k, v]) => (v === '' ? k : `${k}="${v}"`))
      .join(' ');
    const open = attrText ? `<${tag} ${attrText}>` : `<${tag}>`;
    if (VOID_TAGS.has(tag)) return open;
    const inner = this.children.length
      ? `${this._text}${this.children.map((c) => c.outerHTML).join('')}`
      : this._text;
    return `${open}${inner}</${tag}>`;
  }

  setAttribute(k, v) {
    const key = String(k).toLowerCase();
    this.attrs.set(key, String(v ?? ''));
    if (key === 'open') this.open = true;
  }

  getAttribute(k) {
    const key = String(k).toLowerCase();
    return this.attrs.has(key) ? this.attrs.get(key) : null;
  }

  removeAttribute(k) {
    const key = String(k).toLowerCase();
    this.attrs.delete(key);
    if (key === 'open') this.open = false;
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  replaceChildren(...nodes) {
    this.children = [];
    this._text = '';
    for (const n of nodes) this.appendChild(n);
  }

  insertAdjacentHTML(pos, html) {
    if (pos === 'beforeend') appendParsedHtml(this, html);
  }

  focus() {
    this.focused = true;
  }

  scrollIntoView() {
    this.scrolled = true;
  }

  matches(selector) {
    const parts = String(selector || '').split(',').map((s) => s.trim()).filter(Boolean);
    return parts.some((sel) => matchSimpleSelector(this, sel));
  }

  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  querySelectorAll(selector) {
    const result = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.matches(selector)) result.push(child);
        walk(child);
      }
    };
    walk(this);
    return result;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function matchSimpleSelector(el, selector) {
  let rem = selector.trim();
  if (!rem) return false;
  // 支持基础单段复合选择器（如 #id, .cls, [attr], [attr="v"], tag.cls[attr="v"]）
  const tagMatch = rem.match(/^([a-zA-Z][a-zA-Z0-9-]*)/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[1].toUpperCase()) return false;
    rem = rem.slice(tagMatch[0].length);
  }
  while (rem.length) {
    const idM = rem.match(/^#([a-zA-Z0-9_-]+)/);
    if (idM) {
      if (el.id !== idM[1]) return false;
      rem = rem.slice(idM[0].length);
      continue;
    }
    const clsM = rem.match(/^\.([a-zA-Z0-9_-]+)/);
    if (clsM) {
      if (!el.classList.contains(clsM[1])) return false;
      rem = rem.slice(clsM[0].length);
      continue;
    }
    const attrM = rem.match(/^\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/);
    if (attrM) {
      const key = attrM[1].toLowerCase();
      const expected = attrM[2] ?? attrM[3] ?? attrM[4];
      if (!el.attrs.has(key)) return false;
      if (expected !== undefined && el.attrs.get(key) !== expected) return false;
      rem = rem.slice(attrM[0].length);
      continue;
    }
    return false;
  }
  return true;
}

function appendParsedHtml(root, rawHtml) {
  const html = String(rawHtml || '').replace(/<!--[\s\S]*?-->/g, '');
  const stack = [root];
  const tokenRe = /<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)((?:\s+[^<>]*?)?)\s*(\/?)>|([^<]+)/g;
  let match;
  while ((match = tokenRe.exec(html))) {
    const parent = stack[stack.length - 1];
    if (match[1]) {
      const closing = match[1].toUpperCase();
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tagName === closing) {
          stack.length = i;
          break;
        }
      }
    } else if (match[2]) {
      const tag = match[2].toLowerCase();
      const attrRaw = match[3] || '';
      const selfClose = Boolean(match[4]) || VOID_TAGS.has(tag);
      const el = new FakeElement(tag);
      const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      let aMatch;
      while ((aMatch = attrRe.exec(attrRaw))) {
        const k = aMatch[1].toLowerCase();
        const v = aMatch[2] ?? aMatch[3] ?? aMatch[4] ?? '';
        el.setAttribute(k, decodeHtml(v));
      }
      parent.appendChild(el);
      if (!selfClose) stack.push(el);
    } else if (match[5]) {
      const txt = decodeHtml(match[5]);
      if (txt.trim()) {
        parent._text += (parent._text ? ' ' : '') + txt.trim();
      }
    }
  }
}

async function clickEl(controller, el) {
  assert.ok(el, '期望点击的元素必须存在');
  await controller.handleClick({ target: el, stopPropagation() {}, preventDefault() {} });
}

// ── 1. API 客户端契约测试（4 个新方法） ──
test('api.js 新增的 4 个仓库接口严格符合 REST 契约与 URL 编码', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (path, opts) => {
    calls.push([opts.method, path]);
    return Response.json({ ok: true, repos: [], sources: [], entries: [] });
  });

  const aidokuUrl = 'https://repo.example/index.min.json?v=1&lang=zh';
  const jsUrl = 'https://js.example/catalog.json?branch=main';

  await api.deleteAidokuRepo(aidokuUrl);
  await api.fetchAidokuRepoEntries(aidokuUrl);
  await api.deleteJsRepo(jsUrl);
  await api.fetchJsRepoEntries(jsUrl);

  assert.deepEqual(calls, [
    ['DELETE', `/api/sources/aidoku/repos?url=${encodeURIComponent(aidokuUrl)}`],
    ['GET', `/api/sources/aidoku/repos/entries?url=${encodeURIComponent(aidokuUrl)}`],
    ['DELETE', `/api/sources/js/repos?url=${encodeURIComponent(jsUrl)}`],
    ['GET', `/api/sources/js/repos/entries?url=${encodeURIComponent(jsUrl)}`],
  ]);
});

// ── 2. 纯函数：标签映射、条目提取与已安装判定 ──
test('工具函数准确完成 focusId 映射、扩展提取与已安装去重检测', () => {
  assert.equal(SOURCE_MANAGER_TABS.length, 5);
  assert.equal(resolveTabForFocusId('aidoku-repo-url'), 'aidoku');
  assert.equal(resolveTabForFocusId('aidoku-aix-url'), 'aidoku');
  assert.equal(resolveTabForFocusId('js-script-body'), 'js');
  assert.equal(resolveTabForFocusId('suw-url'), 'mihon');
  assert.equal(resolveTabForFocusId('opds-url'), 'selfhosted');
  assert.equal(resolveTabForFocusId('unknown-id', 'quick'), 'quick');
  assert.equal(resolveFoldForFocusId('js-script-body'), 'js-manual-details');
  assert.equal(resolveFoldForFocusId('pick-aidoku-file'), 'aidoku-manual-details');
  assert.equal(ecosystemToManagerTab('aidoku_wasm'), 'aidoku');
  assert.equal(ecosystemToManagerTab('js_extension'), 'js');
  assert.equal(ecosystemToManagerTab('suwayomi_mihon'), 'mihon');
  assert.equal(ecosystemToManagerTab('opds_server'), 'selfhosted');

  assert.deepEqual(normalizeRepoItem('https://aidoku.test/cn/index.min.json'), {
    url: 'https://aidoku.test/cn/index.min.json',
    name: 'aidoku.test · cn',
  });
  assert.deepEqual(extractAidokuEntries({ index: { sources: [{ id: 'a' }] } }), [{ id: 'a' }]);
  assert.deepEqual(extractAidokuEntries({ sources: [{ id: 'b' }] }), [{ id: 'b' }]);
  assert.deepEqual(extractJsEntries({ entries: [{ id: 'j1' }] }), [{ id: 'j1' }]);
  assert.deepEqual(extractJsEntries({ sources: [{ id: 'j2' }] }), [{ id: 'j2' }]);

  const installedSources = [
    { id: 'aidoku:zh.Star', enabled: true },
    { id: 'js:moon_reader', enabled: false },
  ];
  assert.equal(isAidokuEntryInstalled({ id: 'zh.star' }, installedSources), true);
  assert.equal(isAidokuEntryInstalled({ id: 'en.other' }, installedSources), false);
  assert.equal(isJsEntryInstalled({ id: 'Moon Reader' }, installedSources), true);
  assert.equal(isJsEntryInstalled({ id: 'new.script' }, installedSources), false);

  assert.equal(
    resolveAidokuPackageUrl({ downloadURL: 'sources/star.aix' }, 'https://aidoku.test/repo/index.min.json'),
    'https://aidoku.test/repo/sources/star.aix',
  );
  assert.equal(
    resolveJsScriptUrl({ script_url: 'scripts/moon.js' }, 'https://js.test/sub/repo.json'),
    'https://js.test/sub/scripts/moon.js',
  );
});

// ── 3. 5 标签切换、全既有选择器兼容与 focusId 自动定位 ──
test('5 生态标签自由切换，保留全部既有选择器，且 focusId 自动切标签、展折叠区并聚焦', async () => {
  const container = new FakeElement('div');
  const testStore = {
    sources: [],
    aidokuRepos: [],
    jsRepos: [],
    suwayomiServers: [],
    opdsServers: [],
  };
  const ctrl = mountSourceManager(container, {
    store: testStore,
    api: {},
    showToast() {},
    haptic() {},
    options: { focusId: 'js-script-body' },
  });

  // 1) focusId: js-script-body 自动定位到 JS 标签、展开折叠区并聚焦
  assert.equal(ctrl.getActiveTab(), 'js');
  assert.equal(container.querySelector('#sm-panel-js').hidden, false);
  assert.equal(container.querySelector('#sm-panel-quick').hidden, true);
  assert.equal(container.querySelector('#js-manual-details').open, true);
  assert.equal(container.querySelector('#js-script-body').focused, true);

  // 2) 验证全部 20 个向后兼容关键选择器全部保留
  const requiredSelectors = [
    '#aidoku-repo-url', '#add-aidoku-repo', '#aidoku-repo-entries',
    '#aidoku-aix-url', '#install-aidoku-url', '#pick-aidoku-file',
    '#js-repo-url', '#add-js-repo', '#js-repo-entries',
    '#js-script-name', '#js-script-body', '#pick-js-file', '#import-js-btn',
    '#suw-name', '#suw-url', '#save-suw-btn',
    '#opds-name', '#opds-url', '#save-opds-btn',
    '[data-public-comic]',
  ];
  for (const sel of requiredSelectors) {
    assert.ok(container.querySelector(sel), `缺少向后兼容选择器：${sel}`);
  }

  // 3) 逐个点击 5 个顶部标签并核对显隐与 aria-selected
  for (const tab of SOURCE_MANAGER_TABS) {
    const tabBtn = container.querySelector(`[data-sm-tab="${tab.id}"]`);
    await clickEl(ctrl, tabBtn);
    assert.equal(ctrl.getActiveTab(), tab.id);
    assert.equal(tabBtn.getAttribute('aria-selected'), 'true');
    for (const other of SOURCE_MANAGER_TABS) {
      const panel = container.querySelector(`[data-sm-panel="${other.id}"]`);
      assert.equal(panel.hidden, other.id !== tab.id);
    }
  }

  // 4) 在快速试读页点击场景导航卡片跳至 Aidoku 标签
  await clickEl(ctrl, container.querySelector('[data-sm-tab="quick"]'));
  await clickEl(ctrl, container.querySelector('[data-sm-jump="aidoku"]'));
  assert.equal(ctrl.getActiveTab(), 'aidoku');
  assert.equal(container.querySelector('#sm-panel-aidoku').hidden, false);

  // 5) focusControl 定位到 Aidoku 折叠区和 Mihon 表单
  ctrl.focusControl('aidoku-aix-url');
  assert.equal(ctrl.getActiveTab(), 'aidoku');
  assert.equal(container.querySelector('#aidoku-manual-details').open, true);
  assert.equal(container.querySelector('#aidoku-aix-url').focused, true);

  ctrl.focusControl('suw-url');
  assert.equal(ctrl.getActiveTab(), 'mihon');
  assert.equal(container.querySelector('#suw-url').focused, true);
});

// ── 4. 已订阅 Aidoku & JS 仓库渲染「浏览扩展/删除」、拉取筛选、已安装去重与安装联动 ──
test('已订阅 Aidoku 与 JS 仓库均渲染浏览扩展与删除按钮，拉取扩展正确标记已安装并支持搜索筛选与一键安装', async () => {
  const aidokuRepoUrl = 'https://aidoku.test/cn/index.min.json';
  const jsRepoUrl = 'https://js.test/community/repo.json';
  const toasts = [];
  let updatedCount = 0;

  const testStore = {
    sources: [
      { id: 'aidoku:zh.already', name: '已装 Aidoku 源', enabled: true },
      { id: 'js:installed_comic', name: '已装 JS 源', enabled: true },
    ],
    aidokuRepos: [aidokuRepoUrl],
    jsRepos: [jsRepoUrl],
    suwayomiServers: [],
    opdsServers: [],
  };

  const apiCalls = [];
  const mockApi = {
    async getSources() {
      return {
        sources: testStore.sources,
        aidoku_repos: testStore.aidokuRepos,
        js_repos: testStore.jsRepos,
        suwayomi_servers: testStore.suwayomiServers,
      };
    },
    async getOpdsServers() {
      return { servers: testStore.opdsServers };
    },
    async fetchAidokuRepoEntries(url) {
      apiCalls.push(['fetchAidoku', url]);
      return {
        url,
        index: {
          name: '中文漫画仓库',
          sources: [
            { id: 'zh.already', name: '星尘漫画', languages: ['zh'], version: 2, downloadURL: 'pkgs/star.aix' },
            { id: 'en.fresh', name: 'Fresh Manga', languages: ['en'], version: 1, download_url: 'pkgs/fresh.aix' },
          ],
        },
      };
    },
    async installAidokuSource(payload) {
      apiCalls.push(['installAidoku', payload]);
      testStore.sources = [...testStore.sources, { id: 'aidoku:en.fresh', name: 'Fresh Manga', enabled: true }];
      return { ok: true };
    },
    async fetchJsRepoEntries(url) {
      apiCalls.push(['fetchJs', url]);
      return {
        url,
        entries: [
          { id: 'Installed Comic', name: '旧站漫画', lang: 'zh', dialect: 'Venera', script_url: 'old.js' },
          { id: 'brand.new', name: '新锐条漫', lang: 'zh', dialect: 'JS', download_url: 'scripts/new.js' },
        ],
      };
    },
    async importJsSource(payload) {
      apiCalls.push(['importJs', payload]);
      testStore.sources = [...testStore.sources, { id: 'js:brand.new', name: '新锐条漫', enabled: true }];
      return { ok: true };
    },
  };

  const container = new FakeElement('div');
  const ctrl = mountSourceManager(container, {
    store: testStore,
    api: mockApi,
    showToast: (msg, type) => toasts.push([type, msg]),
    haptic() {},
    onUpdated: () => { updatedCount += 1; },
    options: { initialTab: 'aidoku' },
  });

  // 1) 校验 Aidoku & JS 已订阅仓库均渲染了「浏览扩展」和「删除」按钮
  const browseAidokuBtn = container.querySelector(`[data-browse-aidoku-repo="${aidokuRepoUrl}"]`);
  const delAidokuBtn = container.querySelector(`[data-delete-aidoku-repo="${aidokuRepoUrl}"]`);
  const browseJsBtn = container.querySelector(`[data-browse-js-repo="${jsRepoUrl}"]`);
  const delJsBtn = container.querySelector(`[data-delete-js-repo="${jsRepoUrl}"]`);
  assert.ok(browseAidokuBtn && browseAidokuBtn.textContent.includes('浏览扩展'));
  assert.ok(delAidokuBtn && delAidokuBtn.textContent.includes('删除'));
  assert.ok(browseJsBtn && browseJsBtn.textContent.includes('浏览扩展'));
  assert.ok(delJsBtn && delJsBtn.textContent.includes('删除'));

  // 2) 点击 Aidoku「浏览扩展」→ 拉取清单并区分已安装/未安装
  await clickEl(ctrl, browseAidokuBtn);
  assert.deepEqual(apiCalls[0], ['fetchAidoku', aidokuRepoUrl]);

  const aidokuInstalledBtn = container.querySelector('[data-aidoku-installed="zh.already"]');
  const aidokuInstallBtn = container.querySelector('[data-install-aidoku-id="en.fresh"]');
  assert.ok(aidokuInstalledBtn, '已安装的 Aidoku 源应渲染已安装标识');
  assert.equal(aidokuInstalledBtn.disabled, true);
  assert.match(aidokuInstalledBtn.textContent, /已安装/);
  assert.ok(aidokuInstallBtn, '未安装的 Aidoku 源应渲染安装按钮');
  assert.equal(aidokuInstallBtn.disabled, false);
  assert.equal(aidokuInstallBtn.getAttribute('data-install-aidoku-url'), 'https://aidoku.test/cn/pkgs/fresh.aix');

  // 3) 验证复用的 extensionList 搜索筛选（按「中文」筛选只剩星尘漫画）
  const aidokuSearch = container.querySelector('#aidoku-repo-entries').querySelector('input');
  assert.ok(aidokuSearch);
  aidokuSearch.value = '中文';
  aidokuSearch.dispatchEvent(new Event('input'));
  assert.ok(container.querySelector('[data-aidoku-installed="zh.already"]'));
  assert.equal(container.querySelector('[data-install-aidoku-id="en.fresh"]'), null);
  aidokuSearch.value = '';
  aidokuSearch.dispatchEvent(new Event('input'));

  // 4) 安装未安装的 Aidoku 扩展 → 按钮变「已安装」并禁用
  const freshBtn = container.querySelector('[data-install-aidoku-id="en.fresh"]');
  await clickEl(ctrl, freshBtn);
  assert.deepEqual(apiCalls[1], ['installAidoku', { url: 'https://aidoku.test/cn/pkgs/fresh.aix' }]);
  assert.equal(freshBtn.disabled, true);
  assert.equal(freshBtn.textContent, '已安装');
  assert.equal(updatedCount, 1);

  // 5) 切换到 JS 标签并浏览已订阅 JS 仓库
  await clickEl(ctrl, container.querySelector('[data-sm-tab="js"]'));
  await clickEl(ctrl, browseJsBtn);
  assert.deepEqual(apiCalls[2], ['fetchJs', jsRepoUrl]);

  const jsInstalledBtn = container.querySelector('[data-js-installed="Installed Comic"]');
  const jsInstallBtn = container.querySelector('[data-install-js-id="brand.new"]');
  assert.ok(jsInstalledBtn && jsInstalledBtn.disabled === true && /已安装/.test(jsInstalledBtn.textContent));
  assert.ok(jsInstallBtn && jsInstallBtn.disabled === false);
  assert.equal(jsInstallBtn.getAttribute('data-install-js-url'), 'https://js.test/community/scripts/new.js');

  await clickEl(ctrl, jsInstallBtn);
  assert.deepEqual(apiCalls[3], ['importJs', { url: 'https://js.test/community/scripts/new.js' }]);
  assert.equal(jsInstallBtn.disabled, true);
  assert.equal(jsInstallBtn.textContent, '已安装');
  assert.equal(updatedCount, 2);
});

// ── 5. 删除 Aidoku & JS 仓库联动刷新 + 失败重试 ──
test('删除 Aidoku 与 JS 仓库调用删除接口并联动刷新列表与关闭对应扩展区，拉取失败支持重试', async () => {
  const aidokuUrl = 'https://aidoku.test/del/index.json';
  const jsUrl = 'https://js.test/del/repo.json';
  let aidokuAttempt = 0;
  let updatedCount = 0;
  const deletedCalls = [];

  const testStore = {
    sources: [],
    aidokuRepos: [aidokuUrl],
    jsRepos: [jsUrl],
    suwayomiServers: [],
    opdsServers: [],
  };

  const mockApi = {
    async getSources() {
      return {
        sources: testStore.sources,
        aidoku_repos: [...testStore.aidokuRepos],
        js_repos: [...testStore.jsRepos],
        suwayomi_servers: [],
      };
    },
    async getOpdsServers() {
      return { servers: [] };
    },
    async fetchAidokuRepoEntries() {
      aidokuAttempt += 1;
      if (aidokuAttempt === 1) throw new Error('上游仓库暂时超时');
      return { sources: [{ id: 'zh.recovered', name: '重试恢复源', downloadURL: 'https://aidoku.test/r.aix' }] };
    },
    async fetchJsRepoEntries() {
      return { entries: [{ id: 'js.one', name: 'JS 源一', script_url: 'https://js.test/one.js' }] };
    },
    async deleteAidokuRepo(url) {
      deletedCalls.push(['aidoku', url]);
      testStore.aidokuRepos = testStore.aidokuRepos.filter((u) => u !== url);
      return { ok: true, removed: true, repos: [...testStore.aidokuRepos] };
    },
    async deleteJsRepo(url) {
      deletedCalls.push(['js', url]);
      testStore.jsRepos = testStore.jsRepos.filter((u) => u !== url);
      return { ok: true, removed: true, repos: [...testStore.jsRepos] };
    },
  };

  const container = new FakeElement('div');
  const ctrl = mountSourceManager(container, {
    store: testStore,
    api: mockApi,
    showToast() {},
    haptic() {},
    onUpdated: () => { updatedCount += 1; },
    options: { initialTab: 'aidoku' },
  });

  // 1) 首次拉取失败展示错误和重试按钮，点击重试后恢复
  await clickEl(ctrl, container.querySelector(`[data-browse-aidoku-repo="${aidokuUrl}"]`));
  const retryBtn = container.querySelector(`[data-retry-aidoku-repo="${aidokuUrl}"]`);
  assert.ok(retryBtn, '失败时应提供重试按钮');
  await clickEl(ctrl, retryBtn);
  assert.ok(container.querySelector('[data-install-aidoku-id="zh.recovered"]'));

  // 2) 删除当前正在浏览的 Aidoku 仓库 → 列表刷新为空且扩展区自动清空
  await clickEl(ctrl, container.querySelector(`[data-delete-aidoku-repo="${aidokuUrl}"]`));
  assert.deepEqual(deletedCalls[0], ['aidoku', aidokuUrl]);
  assert.equal(testStore.aidokuRepos.length, 0);
  assert.equal(container.querySelector(`[data-aidoku-repo-row="${aidokuUrl}"]`), null);
  assert.equal(container.querySelector('#aidoku-repo-entries').innerHTML, '');
  assert.equal(container.querySelector('[data-sm-tab-count="aidoku"]').hidden, true);
  assert.equal(updatedCount, 1);

  // 3) 切到 JS 标签，浏览后再删除 JS 仓库 → 联动刷新
  await clickEl(ctrl, container.querySelector('[data-sm-tab="js"]'));
  await clickEl(ctrl, container.querySelector(`[data-browse-js-repo="${jsUrl}"]`));
  assert.ok(container.querySelector('[data-install-js-id="js.one"]'));

  await clickEl(ctrl, container.querySelector(`[data-delete-js-repo="${jsUrl}"]`));
  assert.deepEqual(deletedCalls[1], ['js', jsUrl]);
  assert.equal(testStore.jsRepos.length, 0);
  assert.equal(container.querySelector(`[data-js-repo-row="${jsUrl}"]`), null);
  assert.equal(container.querySelector('#js-repo-entries').innerHTML, '');
  assert.equal(container.querySelector('[data-sm-tab-count="js"]').hidden, true);
  assert.equal(updatedCount, 2);
});

// ── 6. 探索主视图空态入口 & Android 原生过盾分流检查 ──
test('探索空态直接提供「一键添加试读漫画」和「添加漫画来源」入口，且过盾兼容 Android 原生桥', async (t) => {
  store.sources = [];
  store.aidokuRepos = [];
  store.jsRepos = [];
  store.suwayomiServers = [];
  store.opdsServers = [];

  const root = new FakeElement('div');
  await renderDiscoverView(root, {}, { skipFetch: true });

  const empty = root.querySelector('.discover-empty');
  assert.ok(empty, '零来源时应渲染探索空态');
  const sampleBtn = empty.querySelector('[data-action="quick-add-sample"]');
  const manageBtn = empty.querySelector('[data-action="manage-sources"]');
  assert.ok(sampleBtn && sampleBtn.textContent.includes('一键添加试读漫画'));
  assert.ok(manageBtn && manageBtn.textContent.includes('添加漫画来源'));

  // Android 原生环境调用 openWebVerifyDialog 应直接走原生桥
  let verifiedWith = null;
  let retried = false;
  t.mock.method(bridge, 'isIosNative', () => false);
  const hadAndroid = Object.prototype.hasOwnProperty.call(bridge, 'isAndroidNative');
  const origAndroid = bridge.isAndroidNative;
  bridge.isAndroidNative = () => true;
  t.after(() => {
    if (hadAndroid) bridge.isAndroidNative = origAndroid;
    else delete bridge.isAndroidNative;
  });
  t.mock.method(bridge, 'openWebVerify', async (url, ua, sourceId) => {
    verifiedWith = { url, sourceId };
    return { native: true, cancelled: false, synced: true };
  });

  await openWebVerifyDialog(
    { kind: 'cloudflare', action_url: 'https://cf.example/manga' },
    'aidoku:zh.demo',
    () => { retried = true; },
  );
  assert.deepEqual(verifiedWith, { url: 'https://cf.example/manga', sourceId: 'aidoku:zh.demo' });
  assert.equal(retried, true);
});
