// node --test rust-reader/web-ui/tests/migration.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { api, ApiError } from '../js/api.js';
import * as migration from '../js/views/migration-core.js';
import { createProgressOutbox } from '../js/views/migration-outbox.js';
import * as recovery from '../js/views/migration-recovery.js';
import * as reader from '../js/views/reader-failover.js';

const preview = (id) => ({ id, format: 'Komikku', works: 2, favorites: 1, chapters: 4, examples: ['示例'] });
const file = (name) => new File(['sample'], name);
const tick = () => new Promise((resolve) => setImmediate(resolve));
const chapter = (key, chapter_number, volume_number = 1) => ({ key, chapter_number, volume_number, title: key });
const target = { key: 'old', title: '原记录', number: 2.5, volume: 1, page: 4, total: 9, read: false, bookmarked: true, updated_ms: 42 };
const work = {
  id: 'w', title: '小城', authors: ['甲'], favorite: true, categories: ['日常'],
  origins: [{ format: 'Komikku', source: '原站', source_id: 'unknown', url: 'invalid', key: 'untrusted' }],
  chapter_count: 1, read_count: 0, bookmark_count: 1, progress: target, chapters: [target], binding: null,
};

test('本机 API 逐文件 raw body、无文件名、禁止重定向，进度和合并仅发送契约字段', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (path, opts) => {
    calls.push({ path, ...opts });
    return Response.json({ ok: true });
  });
  const backup = file('sample.any');
  await api.previewMigrationFile(backup);
  await api.commitMigration(['a', 'b']);
  await api.getMigrationLibrary();
  await api.getMigrationWork('a/b');
  await api.saveMigrationProgress('a/b', { chapter: target, source_id: 'S', manga_key: 'M', ignored: true });
  assert.deepEqual(calls.map((c) => [c.method, c.path]), [
    ['POST', '/api/migration/preview'], ['POST', '/api/migration/commit'], ['GET', '/api/migration/library'],
    ['GET', '/api/migration/library/a%2Fb'], ['POST', '/api/migration/library/a%2Fb/progress'],
  ]);
  assert.ok(calls.every((c) => c.redirect === 'error'));
  assert.equal(calls[0].body, backup);
  assert.equal(calls[0].headers['Content-Type'], 'application/octet-stream');
  assert.deepEqual(JSON.parse(calls[1].body), { ids: ['a', 'b'] });
  assert.deepEqual(JSON.parse(calls[4].body), { chapter: target, source_id: 'S', manga_key: 'M' });
});

test('多选、分次追加、128 MiB 边界、串行预览、只提交一次', async () => {
  const batch = new migration.MigrationBatch();
  const order = [];
  const append = (...files) => batch.append(files, async (f) => {
    order.push(f.name);
    await tick();
    order.push(`/${f.name}`);
    return preview(f.name);
  }, () => {});
  const loading = append(file('A'), file('B'));
  assert.equal(batch.ready, false);
  await loading;
  await append(file('C'), { name: 'D', size: 128 * 1024 ** 2 });
  assert.deepEqual(order, ['A', '/A', 'B', '/B', 'C', '/C', 'D', '/D']);
  const commits = [];
  const save = async (ids) => { commits.push(ids); return { imported: 2, merged: 1, total: 2, unchanged: 5 }; };
  await Promise.all([batch.commit(save), batch.commit(save)]);
  await batch.commit(save);
  assert.deepEqual(commits, [['A', 'B', 'C', 'D']]);
  assert.equal(batch.done, true);
});

test('超限、损坏、重复、空预览都阻断整批确认', async () => {
  for (const more of [[{ size: 128 * 1024 ** 2 + 1 }], Array(4).fill(file('B')), [file('bad')], [file('A')], [file('empty')]]) {
    const batch = new migration.MigrationBatch();
    const append = (files) => batch.append(files, async (f) => {
      if (f.name === 'bad') throw new Error('损坏');
      return f.name === 'empty' ? {} : preview(f.name);
    }, () => {});
    await append([file('A')]);
    await append(more);
    assert.ok(batch.error);
    let called = false;
    await batch.commit(() => { called = true; });
    assert.equal(called, false);
  }
});

test('筛选叠加、卷话歧义和同一绑定内的章节键', () => {
  const filters = { query: '甲', category: '日常', origin: '原站', status: 'bookmark' };
  assert.equal(migration.filterWorks([work], filters).length, 1);
  assert.equal(migration.filterWorks([work], { ...filters, status: 'read' }).length, 0);
  const rows = migration.onlineChapters([chapter('later', 3), chapter('old', 2.5), chapter('earlier', 0)]);
  assert.equal(rows[0].chapter_number, 0);
  assert.equal(migration.resumeIndex(rows, target, false), 1);
  rows.push(chapter('two', 2.5));
  assert.equal(migration.resumeIndex(rows, target, false), -1);
  assert.equal(migration.resumeIndex(rows, target, true), 1);
  assert.equal(migration.resumeIndex(rows, { ...target, volume: 2 }, true), -1);
  assert.equal(migration.resumeIndex([chapter('old', 2.5, null)], target, false), -1);
  assert.equal(migration.resumeIndex(rows, { ...target, number: null }, false), -1);
});

// 同现有 reader-failover 测试，执行真实视图函数，替换外部依赖及弹层 DOM，不启动浏览器。
function view(name, globals) {
  const script = readFileSync(new URL(`../js/views/${name}.js`, import.meta.url), 'utf8')
    .replace(/^import [^;]+;/gm, '').replace(/^export /gm, '');
  const context = vm.createContext({ ...reader, ...migration, ...recovery, AbortController, waitForMigration() {}, ...globals });
  vm.runInContext(script, context);
  return context;
}

function uiFixture() {
  let nodes, cleanup;
  const opens = [], calls = [], progressWrites = [];
  const actions = { async openReader(opts) { opens.push(opts); } };
  const $ = (key) => nodes.get(key);
  function node() {
    return {
      value: '', html: '', classList: { toggle() {} },
      set innerHTML(html) {
        for (const match of this.html.matchAll(/id="([^"]+)"/g)) nodes.delete(`#${match[1]}`);
        this.html = html;
        for (const match of html.matchAll(/id="([^"]+)"/g)) nodes.set(`#${match[1]}`, node());
      },
      replaceChildren() { this.html = ''; },
      insertAdjacentHTML(_, html) { this.html += html; },
    };
  }
  function openModal({ bodyHtml, footerHtml, onMount, onClose }) {
    cleanup?.();
    cleanup = onClose;
    const panel = { querySelector: $, classList: new Set() };
    nodes = new Map([['.modal-panel', panel], ['[role="status"]', node()], ['.modal-body', node()]]);
    $('.modal-body').innerHTML = bodyHtml;
    if (footerHtml) {
      nodes.set('.modal-footer', node());
      $('.modal-footer').innerHTML = footerHtml;
    }
    onMount(panel, onClose);
  }
  const mock = {
    async forecastMigration(ids) {
      return { existing: 0, imported: 2, merged: ids.length - 1, unchanged: ids.length - 1, total: 2, examples: ids.length > 1 ? ['小城'] : [] };
    },
    async getMigrationLibrary() { return { works: [work] }; },
    async getMigrationWork() { return { work }; },
    async getSources() { return { sources: [{ id: 'S' }, { id: 'disabled', enabled: false }] }; },
    async globalSearch(payload) {
      calls.push(payload);
      return { results: ['unknown', 'disabled', 'S'].map((source_id) => ({ source_id, entries: [{ key: 'M', title: work.title }] })) };
    },
    async getSourceChapters(id, key) {
      calls.push([id, key]);
      return { chapters: [chapter('wrong', 2.5, 2), chapter('right', 2.5)] };
    },
    async getSourcePages(id, key, ch) { calls.push([id, key, ch]); return { pages: Array(20).fill({ url: 'page' }) }; },
    async saveMigrationProgress(...args) { progressWrites.push(args); return { ok: true }; },
  };
  const ui = view('migration', { openModal, api: mock, store: {}, esc: String, showToast() {} });
  const pick = (id, index = 0) => $(id).onclick({ target: { closest: () => ({ hasAttribute: () => false, getAttribute: () => String(index) }) } });
  return { $, pick, ui, mock, actions, calls, opens, progressWrites };
}

function boundHome() {
  const f = uiFixture();
  const { ui, mock, calls, actions } = f;
  ui.document = { querySelector: () => null };
  const state = {
    record: { ...work, binding: { source_id: 'S', manga_key: 'M' } },
    sources: [{ id: 'S', enabled: true }],
    chapters: [chapter('old', 2.5)],
    pages: Array.from({ length: target.total }, (_, index) => ({ index, url: `page-${index}` })),
  };
  mock.getMigrationWork = async () => ({ work: structuredClone(state.record) });
  mock.getSources = async () => ({ sources: structuredClone(state.sources) });
  mock.getSourceChapters = async (id, key) => { calls.push([id, key]); return state.chapters; };
  mock.getSourcePages = async (id, key, ch) => { calls.push([id, key, ch]); return state.pages; };
  const resume = () => ui.resumeMigrationWork(actions, work.id, new AbortController().signal);
  return { ...f, state, resume };
}

test('首页未绑定或已绑来源缺失、重复、停用时只进入作品历史，不自动搜源', async () => {
  for (const sources of [null, [], [{ id: 'S', installed: false, enabled: true }],
    [{ id: 'S', enabled: false }, { id: 'other', enabled: true }], [{ id: 'S' }],
    [{ id: 'S', enabled: true }, { id: 'S', enabled: true }]]) {
    const { state, resume, calls, opens, $ } = boundHome();
    if (sources) state.sources = sources;
    else state.record.binding = null;
    await resume();
    assert.ok($('#migration-history'));
    assert.ok($('#migration-resume'));
    assert.deepEqual(calls, []);
    assert.deepEqual(opens, []);
  }
});

test('首页不按同话号猜章节。缺键、重复键或卷话冲突时停在手选目录', async () => {
  const old = chapter('old', 2.5);
  for (const chapters of [
    [chapter('replacement', 2.5)], [old, old], [old, chapter('old', 2.5, 2)],
    [chapter('old', 2.5, 2)], [chapter('old', 2.5, null)], [chapter('old', 3)],
  ]) {
    const { state, resume, calls, opens, $ } = boundHome();
    state.chapters = chapters;
    await resume();
    assert.deepEqual(calls, [['S', 'M']]);
    assert.deepEqual(opens, []);
    assert.ok($('#migration-chapters'));
    assert.equal($('#migration-read'), undefined);
    assert.ok($('#migration-change'));
  }
});

test('保存页无效或章节历史冲突时进入历史，只有确实打开过的第 1 页可直达', async () => {
  for (const change of [{ key: '' }, { page: -1 }, { page: 0.5 }, { total: 0 }, { total: target.page },
    { page: 0, read: true }, { page: 0, has_position: false }, { page: 0, has_position: true }]) {
    const { state, resume, opens, calls, $ } = boundHome();
    const { has_position, ...progress } = { ...target, ...change };
    state.record.progress = progress;
    state.record.chapters = [{ ...progress, has_position }];
    await resume();
    if (has_position) {
      assert.equal(opens[0].startPage, 0);
      continue;
    }
    assert.deepEqual(calls, []);
    assert.deepEqual(opens, []);
    assert.ok($('#migration-history'));
  }
  for (const history of [[], [target, { ...target, volume: 2 }], [{ ...target, page: 2 }]]) {
    const { state, resume, calls, $ } = boundHome();
    state.record.chapters = history;
    await resume();
    assert.deepEqual(calls, []);
    assert.ok($('#migration-history'));
  }
});

test('目标页未确认越界时，缺图、页数变化、乱序或加载失败仍可手动核对和重试', async () => {
  for (const [invalid, notice] of [
    [pages => pages.slice(0, 5), /页数或顺序/],
    [pages => [...pages, { url: 'new' }], /页数或顺序/],
    [pages => pages.with(target.page, { index: 0, url: 'wrong' }), /页数或顺序/],
    [pages => pages.with(target.page, { url: ' ', base64_data: '' }), /缺图/],
    [() => [], /暂无可显示图片/],
    [() => { throw new Error('网络暂时不可用'); }, /网络暂时不可用/],
  ]) {
    const { state, resume, mock, calls, opens, $ } = boundHome();
    const load = mock.getSourcePages;
    mock.getSourcePages = async (...args) => invalid(await load(...args));
    await resume();
    assert.deepEqual(calls, [['S', 'M'], ['S', 'M', 'old']]);
    assert.equal(opens.length, 0);
    assert.match($('[role="status"]').textContent, notice);
    assert.ok($('#migration-first'));
    mock.getSourcePages = load;
    await $('#migration-read').onclick();
    assert.equal(opens.length, 1);
    assert.equal(opens[0].startPage, target.page);
    assert.equal(opens[0].onlinePages, state.pages);
  }
});

test('首页目录失败可重试或换源，重试后仍需本人确认', async () => {
  const { state, resume, opens, $, mock } = boundHome();
  mock.getSourceChapters = async () => { throw new Error('offline'); };
  await resume();
  assert.ok($('#migration-alternate'));
  mock.getSourceChapters = async () => state.chapters;
  $('#migration-retry-chapters').onclick();
  await tick();
  assert.equal(opens.length, 0);
  await $('#migration-read').onclick();
  assert.equal(opens[0].startPage, target.page);
});

test('首页待写未确认或作品读取失败，不拿旧快照直达，保留重试', async () => {
  for (const pending of [true, false]) {
    const { ui, mock, resume, calls, opens, $ } = boundHome();
    const read = mock.getMigrationWork;
    ui.waitForMigration = async id => (assert.equal(id, work.id), !pending);
    let reads = 0;
    mock.getMigrationWork = async () => { reads++; throw new Error('offline'); };
    await resume();
    assert.equal(reads, pending ? 0 : 1);
    assert.match($('[role="status"]').textContent, pending ? /还没确认最新页码/ : /暂时无法读取/);
    assert.deepEqual(calls, []);
    assert.equal(opens.length, 0);
    ui.waitForMigration = async () => true;
    mock.getMigrationWork = read;
    $('#migration-progress-retry').onclick();
    await tick();
    assert.ok($('#migration-resume'));
  }
});

test('首页页表迟到，期间改绑、更新进度、停用来源或出现待写均阻断旧位置', async () => {
  for (const update of [
    state => { state.record.binding.manga_key = 'new'; },
    state => { state.record.chapters = [state.record.progress = { ...target, page: 7 }]; },
    state => { state.record.chapters = [state.record.progress = { ...target, updated_ms: 43 }]; },
    state => { state.sources[0].enabled = false; },
    (state, ui) => { ui.waitForMigration = async () => false; },
  ]) {
    const { state, ui, mock, resume, opens, $ } = boundHome();
    mock.getSourcePages = async () => { update(state, ui); return state.pages; };
    await resume();
    assert.deepEqual(opens, []);
    assert.ok($('#migration-history') || $('#migration-progress-retry'));
  }
});

test('追加中和追加失败后禁用确认，重选后才可提交新批次', async () => {
  const { ui, $, mock, actions, calls } = uiFixture();
  mock.previewMigrationFile = async (f) => {
    await tick();
    if (f.name === 'bad') throw new Error('无法识别');
    return preview(f.name);
  };
  mock.commitMigration = async (ids) => { calls.push([...ids]); return { imported: 2, merged: 1, unchanged: 1, total: 2 }; };
  const add = (...files) => {
    const input = $('#migration-files');
    input.files = files;
    return input.onchange();
  };
  ui.openMigrationImport(actions);
  assert.match($('.modal-body').html, /type="file"[^>]+multiple accept="\*\/\*"/);
  await add(file('A'));
  assert.equal($('#migration-commit').disabled, false);
  const pending = add(file('bad'));
  assert.equal($('#migration-commit').disabled, true);
  await pending;
  assert.equal($('#migration-commit').disabled, true);
  await $('#migration-commit').onclick();
  assert.equal(calls.length, 0);
  $('#migration-reset').onclick();
  await add(file('A'), file('B'));
  await $('#migration-commit').onclick();
  assert.deepEqual(calls, [['A', 'B']]);
  assert.equal($('#migration-commit').disabled, true);
  assert.match($('[role="status"]').textContent, /新增 2/);
});

test('导入操作独立于滚动预览；追加后先显示合并统计，保留全部文件', async () => {
  const { ui, $, mock, actions } = uiFixture();
  mock.previewMigrationFile = async f => preview(f.name);
  ui.openMigrationImport(actions);
  const body = $('.modal-body'), footer = $('.modal-footer');
  assert.ok($('.modal-panel').classList.has('migration-import-panel'));
  assert.equal(footer.hidden, true);
  assert.doesNotMatch(body.html, /id="migration-(?:reset|recheck|commit)"/);
  assert.match(footer.html, /id="migration-reset".*\s+.*id="migration-recheck".*\s+.*id="migration-commit"/);
  assert.match(body.html, /id="migration-forecast"[\s\S]+id="migration-previews"/);
  const input = $('#migration-files');
  input.files = [file('A'), file('B'), file('C')];
  await input.onchange();
  body.scrollTop = 560;
  input.files = [file('D')];
  await input.onchange();
  assert.equal(body.scrollTop, 0);
  assert.equal(footer.hidden, false);
  assert.equal($('#migration-previews').html.match(/class="migration-file"/g).length, 4);
  assert.equal($('#migration-pick').hidden, true);
  assert.equal($('#migration-commit').hidden, false);
  assert.equal($('#migration-commit').disabled, false);
  assert.equal($('#migration-recheck').hidden, true);
});

test('预演、提交先后失败：保留原预览，重新核对不写库，重新确认不重复提交', async () => {
  const { ui, $, mock, actions } = uiFixture();
  const reads = [], checks = [], writes = [];
  const forecast = mock.forecastMigration;
  const pending = Promise.withResolvers();
  mock.previewMigrationFile = async f => { reads.push(f.name); return preview('original'); };
  mock.forecastMigration = async ids => {
    checks.push([...ids]);
    if (checks.length === 1) throw new Error('未能预演合并');
    if (checks.length === 2) await pending.promise;
    return forecast(ids);
  };
  mock.commitMigration = async ids => {
    writes.push([...ids]);
    if (writes.length === 1) throw new Error('本批未合并');
    return { imported: 2, merged: 0, unchanged: 0, total: 2 };
  };
  ui.openMigrationImport(actions);
  const body = $('.modal-body'), input = $('#migration-files');
  const recheck = $('#migration-recheck'), commit = $('#migration-commit');
  const failed = message => {
    assert.equal(body.scrollTop, 0);
    assert.match($('[role="status"]').textContent, message);
    assert.match($('#migration-previews').html, /原备份\.tachibk/);
    assert.equal($('#migration-forecast').html, '');
    assert.equal($('.modal-footer').hidden, false);
    assert.equal($('#migration-reset').disabled, false);
    assert.equal(recheck.hidden, false);
    assert.equal(commit.hidden, true);
    assert.equal(commit.disabled, true);
  };
  input.files = [file('原备份.tachibk')];
  await input.onchange();
  failed(/未能预演合并/);
  const checking = recheck.onclick();
  assert.equal(commit.disabled, true);
  assert.equal(recheck.hidden, true);
  await commit.onclick();
  pending.resolve();
  await checking;
  assert.equal(commit.disabled, false);
  assert.equal(writes.length, 0);
  body.scrollTop = 400;
  await commit.onclick();
  failed(/本批未合并/);
  await commit.onclick();
  await recheck.onclick();
  assert.equal(writes.length, 1);
  assert.equal(commit.disabled, false);
  assert.match($('#migration-forecast').html, /合并后预计 2 部/);
  await Promise.all([commit.onclick(), commit.onclick()]);
  assert.deepEqual(reads, ['原备份.tachibk']);
  assert.deepEqual(checks, [['original'], ['original'], ['original']]);
  assert.deepEqual(writes, [['original'], ['original']]);
  assert.match($('[role="status"]').textContent, /新增 2/);
  assert.ok(commit.hidden && recheck.hidden);
});

test('合并回包丢失时只核对原批次，用已提交回执完成，不重传或再写', async () => {
  const { ui, $, mock, actions } = uiFixture();
  const reads = [], checks = [], writes = [];
  const receipt = { imported: 3, merged: 0, unchanged: 0, total: 3 };
  let refreshes = 0;
  ui.store.route = 'library';
  actions.refreshCurrentView = () => { refreshes++; };
  mock.previewMigrationFile = async f => { reads.push(f.name); return { ...preview('original'), works: 3 }; };
  mock.forecastMigration = async ids => {
    checks.push([...ids]);
    return writes.length ? { committed: receipt } : { ...receipt, existing: 0, examples: [] };
  };
  mock.commitMigration = async ids => {
    writes.push([...ids]);
    throw new ApiError('无法连接 Sumi 本地服务', 0, 'network_error');
  };
  ui.openMigrationImport(actions);
  const input = $('#migration-files');
  input.files = [file('原备份.tachibk')];
  await input.onchange();
  await $('#migration-commit').onclick();
  assert.match($('[role="status"]').textContent, /合并结果.*未确认/);
  assert.doesNotMatch($('[role="status"]').textContent, /新增|已完成/);
  assert.equal($('#migration-pick').hidden, true);
  assert.doesNotMatch($('#migration-previews').html, /data-remove-preview/);
  assert.equal($('#migration-recheck').hidden, false);
  assert.equal($('#migration-commit').disabled, true);
  assert.equal(refreshes, 0);

  await Promise.all([$('#migration-recheck').onclick(), $('#migration-recheck').onclick()]);
  assert.match($('[role="status"]').textContent, /合并已完成 · 新增 3 · 合并 0 · 未变 0 · 共 3 部/);
  assert.equal($('#migration-forecast').html, '');
  assert.equal($('#migration-reset').textContent, '再导入一批');
  assert.ok($('#migration-commit').hidden && $('#migration-recheck').hidden);
  assert.ok($('#migration-recover'));
  assert.equal(refreshes, 1);
  await $('#migration-commit').onclick();
  assert.deepEqual(reads, ['原备份.tachibk']);
  assert.deepEqual(checks, [['original'], ['original']]);
  assert.deepEqual(writes, [['original']]);
});

test('提交未送达时，书架已有相同作品和全未变的预演都不能代替回执', async () => {
  const batch = new migration.MigrationBatch();
  const notify = () => {};
  const forecast = { existing: 2, imported: 0, merged: 0, unchanged: 2, total: 2, examples: [] };
  await batch.append([file('A')], async () => preview('a'), notify, async () => forecast);
  await batch.commit(async () => { throw new ApiError('连接中断', 0, 'network_error'); });
  await batch.recalculate(async () => ({ committed: forecast }), notify);
  assert.equal(batch.done, false);
  assert.equal(batch.ready, false);
  const result = await batch.recalculate(async () => forecast, notify);
  assert.equal(result, undefined);
  assert.equal(batch.done, false);
  assert.equal(batch.ready, true);
  assert.equal(batch.plan.unchanged, 2);
});

test('回执统计不符或过期不报成功，允许重选原档取得新预览', async () => {
  const { ui, $, mock, actions } = uiFixture();
  let reads = 0, writes = 0, checks = 0;
  const unchanged = { imported: 0, merged: 0, unchanged: 2, total: 2 };
  mock.previewMigrationFile = async () => preview(`ticket-${++reads}`);
  mock.commitMigration = async () => {
    if (++writes === 1) return { ...unchanged, unchanged: 0 }; // 响应不完整，不能视为成功。
    return unchanged;
  };
  mock.forecastMigration = async () => {
    if (++checks === 2) return { committed: { ...unchanged, unchanged: -1 } };
    if (checks === 3) throw new ApiError('核对凭据已过期，请重选备份', 422, 'migration_failed');
    return { ...unchanged, existing: 2, examples: [] };
  };
  const select = async () => {
    const input = $('#migration-files');
    input.files = [file('原备份.tachibk')];
    await input.onchange();
  };
  ui.openMigrationImport(actions);
  await select();
  await $('#migration-commit').onclick();
  assert.match($('[role="status"]').textContent, /未收到完整合并结果/);
  await $('#migration-recheck').onclick();
  assert.match($('[role="status"]').textContent, /未收到完整合并结果/);
  assert.equal($('#migration-commit').disabled, true);
  await $('#migration-recheck').onclick();
  assert.match($('[role="status"]').textContent, /已过期.*重选/);
  assert.doesNotMatch($('[role="status"]').textContent, /已完成/);
  assert.equal($('#migration-reset').disabled, false);
  assert.equal($('#migration-reset').textContent, '重新选择');
  assert.equal($('#migration-recover'), undefined);
  assert.equal(writes, 1);
  $('#migration-reset').onclick();
  await select();
  assert.match($('#migration-forecast').html, /现有 2 部，尚未写入/);
  assert.equal($('#migration-commit').disabled, false);
  await $('#migration-commit').onclick();
  assert.match($('[role="status"]').textContent, /新增 0 · 合并 0 · 未变 2 · 共 2 部/);
  assert.deepEqual([reads, writes], [2, 2]);
});

test('减少动态效果的导入弹层规则不依赖屏宽或两档吸附', () => {
  const css = readFileSync(new URL('../css/modals.css', import.meta.url), 'utf8');
  const rule = css.match(/^@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\.modal-backdrop\.is-sheet\.is-scroll-sheet \.migration-import-panel\s*\{([^}]+)\}/m)?.[1];
  assert.match(rule ?? '', /\banimation:\s*none;/);
  assert.match(rule ?? '', /\btransition:\s*none;/);
});

test('第二份坏档可单独补选，移除文件会重算，确认只提交当前完整批次', async () => {
  const { ui, $, mock, actions, calls, pick } = uiFixture();
  const reads = [], plans = [];
  const calculate = mock.forecastMigration;
  mock.previewMigrationFile = async f => {
    reads.push(f.name);
    if (f.name === 'bad.venera') throw new Error('文件损坏。');
    return { ...preview(f.name), format: f.name.endsWith('.venera') ? 'VeneraNext' : 'Komikku' };
  };
  mock.forecastMigration = async ids => { plans.push([...ids]); return calculate(ids); };
  mock.commitMigration = async ids => { calls.push([...ids]); return { imported: 2, merged: 0, unchanged: 0, total: 2 }; };
  const add = async (...names) => {
    const control = $('#migration-files');
    control.files = names.map(file);
    await control.onchange();
  };
  ui.openMigrationImport(actions);
  await add('A.tachibk', 'bad.venera');
  assert.match($('#migration-previews').html, /A\.tachibk/);
  assert.match($('[role="status"]').textContent, /bad\.venera/);
  assert.doesNotMatch($('[role="status"]').textContent, /。。/);
  assert.equal($('#migration-pick').disabled, false);
  assert.equal($('#migration-commit').disabled, true);
  assert.equal($('#migration-forecast').html, '');
  await add('B.venera');
  assert.deepEqual(reads, ['A.tachibk', 'bad.venera', 'B.venera']);
  assert.match($('#migration-forecast').html, /合并后预计 2 部/);
  assert.match($('#migration-forecast').html, /将合并 · 小城/);
  assert.equal($('#migration-commit').disabled, false);
  await pick('#migration-previews', 0);
  assert.doesNotMatch($('#migration-forecast').html, /小城/);
  assert.deepEqual(plans, [['A.tachibk', 'B.venera'], ['B.venera']]);
  assert.deepEqual(calls, []);
  await $('#migration-commit').onclick();
  assert.deepEqual(calls, [['B.venera']]);
});

test('预演统计不一致或过期时禁止写库，主动核对成功后才恢复', async () => {
  const batch = new migration.MigrationBatch();
  const plan = { existing: 8, imported: 1, merged: 1, unchanged: 0, total: 9, examples: [] };
  const notify = () => {};
  await batch.append([file('A')], async () => preview('a'), notify, async () => ({ ...plan, total: 10 }));
  assert.equal(batch.ready, false);
  assert.equal(batch.plan, null);
  await batch.recalculate(async () => { throw new Error('已过期'); }, notify);
  assert.equal(batch.ready, false);
  let writes = 0;
  await batch.commit(() => { writes++; });
  assert.equal(writes, 0);
  const gate = Promise.withResolvers();
  const checking = batch.recalculate(() => gate.promise, notify);
  assert.equal(batch.ready, false);
  gate.resolve(plan);
  await checking;
  assert.equal(batch.ready, true);
  assert.equal(batch.plan.total, 9);
});

test('坏档在前时告知有几份未读取，不因删除正常文件而自动放行', async () => {
  const batch = new migration.MigrationBatch();
  const previewFile = async f => { if (f.name === 'bad') throw new Error('损坏'); return preview(f.name); };
  const plan = async ids => ({ existing: 0, total: 2 * ids.length, imported: 2 * ids.length, merged: 0, unchanged: 0, examples: [] });
  const notify = () => {};
  await batch.append(['A', 'B', 'bad', 'C'].map(file), previewFile, notify, plan);
  assert.equal(batch.skipped, 1);
  assert.equal(batch.failedName, 'bad');
  await batch.remove('A', plan, notify);
  assert.equal(batch.ready, false);
  await batch.recalculate(plan, notify);
  assert.equal(batch.ready, true);
  assert.deepEqual(batch.previews.map(p => p.id), ['B']);
});

test('重选来源后，迟到的页表不会打开上一部作品', async () => {
  const { ui, $, pick, mock, actions, opens } = uiFixture();
  let release;
  mock.getSourcePages = () => new Promise((resolve) => { release = resolve; });
  ui.switchMigrationSource({ migrationId: work.id, actions, title: work.title }, target);
  await tick();
  $('#migration-keyword').value = work.title;
  await $('#migration-search').onclick();
  pick('#migration-results');
  await tick();
  const pending = $('#migration-read').onclick();
  $('#migration-change').onclick();
  release({ pages: [{ url: 'late' }] });
  await pending;
  assert.equal(opens.length, 0);
  assert.ok($('#migration-search'));
});

test('从书架到显式搜索、点选作品、确认同卷话、原页续读，全程不访问备份来源', async () => {
  const { ui, $, pick, mock, actions, opens, calls } = uiFixture();
  ui.openMigrationLibrary(actions);
  await tick();
  pick('#migration-works');
  await tick();
  $('#migration-resume').onclick();
  await tick();
  assert.equal(calls.length, 0);
  $('#migration-keyword').value = '小城';
  await $('#migration-search').onclick();
  assert.deepEqual([...calls[0].source_ids], ['S']);
  assert.equal(calls.length, 1);
  assert.doesNotMatch($('#migration-results').html, /unknown|disabled/);
  pick('#migration-results');
  await tick();
  assert.deepEqual(calls[1], ['S', 'M']);
  assert.equal(opens.length, 0);
  await $('#migration-read').onclick();
  assert.deepEqual(calls[2], ['S', 'M', 'right']);
  assert.equal(opens[0].startPage, 4);
  assert.equal(opens[0].migrationId, 'w');
  mock.getSources = async () => ({ sources: [] });
  ui.switchMigrationSource({ ...opens[0], actions }, target);
  await tick();
  assert.match($('[role="status"]').textContent, /探索/);
  assert.ok($('#migration-discover'));
});

test('手选后首次取到短版时，续读和从头读都停在核对页，返回历史或换源不写进度', async () => {
  for (const [start, leave, destination] of [
    ['#migration-read', '#migration-back', '#migration-history'],
    ['#migration-first', '#migration-change', '#migration-search'],
  ]) {
    const { ui, $, mock, actions, opens, progressWrites } = uiFixture();
    mock.getMigrationWork = async () => ({ work: { ...work, binding: { source_id: 'S', manga_key: 'M' } } });
    mock.getSourcePages = async () => ({ pages: Array(3).fill({ url: 'page' }) });
    ui.openMigrationWork(actions, work.id);
    await tick(); $('#migration-resume').onclick(); await tick();
    await $(start).onclick();
    assert.match($('[role="status"]').textContent, /仅 3 页.*第 5 页进度已保留/);
    assert.equal($('#migration-read'), undefined);
    assert.equal($('#migration-first'), undefined);
    $(leave).onclick();
    await tick();
    assert.ok($(destination));
    assert.deepEqual(opens, []);
    assert.deepEqual(progressWrites, []);
  }
});

test('首页第 3/7 页遇到 2 页短版只读核对，恢复 7 页后才显示并执行原页续读', async () => {
  const f = boundHome();
  const saved = { ...target, page: 2, total: 7 };
  f.state.record.progress = saved;
  f.state.record.chapters = [{ ...saved, has_position: true }];
  const full = f.state.pages.slice(0, 7);
  f.state.pages = full.slice(0, 2);

  await f.resume();
  const { $, pick, calls, opens, progressWrites } = f;
  const checkShort = () => {
    assert.match($('[role="status"]').textContent, /此版本仅 2 页.*第 3 页进度已保留/);
    assert.match($('.modal-body').html, /第 3 页 \/ 共 7 页/);
    assert.equal($('#migration-read'), undefined);
    assert.equal($('#migration-first'), undefined);
    assert.doesNotMatch($('#migration-choice').html, /续读|打开后保存/);
    assert.ok($('#migration-check-pages'));
    assert.deepEqual(opens, []);
    assert.deepEqual(progressWrites, []);
  };
  checkShort();
  pick('#migration-chapters');
  checkShort();
  assert.deepEqual(calls, [['S', 'M'], ['S', 'M', 'old']]);
  await $('#migration-check-pages').onclick();
  checkShort();

  f.state.pages = full;
  await $('#migration-check-pages').onclick();
  assert.equal($('#migration-check-pages'), undefined);
  assert.match($('#migration-choice').html, /id="migration-read"[^>]*>从第 3 页续读<\/button>/);
  assert.match($('#migration-choice').html, /id="migration-first"[^>]*>从本话第 1 页开始<\/button>/);
  assert.deepEqual(opens, []);
  await $('#migration-read').onclick();
  assert.equal(opens.length, 1);
  assert.equal(opens[0].startPage, 2);
  assert.equal(opens[0].onlinePages, full);
  assert.deepEqual(opens[0].migrationChapter, saved);
  assert.equal(opens[0].migrationSavedPosition.read, false);
  assert.deepEqual(progressWrites, []);
});

test('重新核对失败仍只读，原页恰在末页时可续读，点击时再次缩短则拦截', async () => {
  const { $, state, resume, opens, progressWrites } = boundHome();
  const full = state.pages;
  state.pages = full.slice(0, target.page);
  await resume();
  state.pages = [];
  await $('#migration-check-pages').onclick();
  assert.match($('[role="status"]').textContent, /暂时无法核对.*进度已保留/);
  assert.equal($('#migration-read'), undefined);
  assert.equal($('#migration-first'), undefined);
  state.pages = full.slice(0, target.page + 1);
  await $('#migration-check-pages').onclick();
  assert.match($('#migration-choice').html, /从第 5 页续读/);
  state.pages = full.slice(0, target.page);
  await $('#migration-read').onclick();
  assert.equal($('#migration-read'), undefined);
  assert.ok($('#migration-check-pages'));
  assert.deepEqual(opens, []);
  assert.deepEqual(progressWrites, []);
});

test('手选不同卷的话不继承原话的页码、书签和已读状态', async () => {
  const { ui, $, mock, actions, pick, opens } = uiFixture();
  mock.getMigrationWork = async () => ({ work: { ...work, progress: { ...target, read: true }, binding: { source_id: 'S', manga_key: 'M' } } });
  ui.openMigrationWork(actions, work.id);
  await tick(); $('#migration-resume').onclick(); await tick();
  pick('#migration-chapters', 1); // onlineChapters 按卷号排序，第二项为另一卷。
  await $('#migration-read').onclick();
  assert.equal(opens[0].chapterVolume, 2);
  assert.equal(opens[0].startPage, 0);
  assert.equal(opens[0].migrationChapter, null);
});

test('有绑定时直接核对目录，无唯一同话只能手选，换源使用实时页码', async () => {
  const { ui, $, pick, mock, actions, opens, calls } = uiFixture();
  mock.getMigrationWork = async () => ({ work: { ...work, binding: { source_id: 'S', manga_key: 'M' } } });
  mock.getSourceChapters = async () => [chapter('a', 2.5), chapter('b', 2.5)];
  ui.openMigrationLibrary(actions);
  await tick();
  pick('#migration-works');
  await tick();
  $('#migration-resume').onclick();
  await tick();
  assert.equal($('#migration-read'), undefined);
  pick('#migration-chapters', 1);
  await $('#migration-read').onclick();
  assert.deepEqual(calls, [['S', 'M', 'b']]);
  ui.switchMigrationSource({ ...opens[0], actions }, { ...target, key: 'b', page: 12 });
  await tick();
  $('#migration-keyword').value = '小城';
  await $('#migration-search').onclick();
  pick('#migration-results');
  await tick();
  await $('#migration-read').onclick();
  assert.equal(opens[1].startPage, 12);
});

test('旧版 Venera 数字源重开后找到已安装插件，点击前不请求详情，不做全局搜索', async () => {
  const { ui, $, mock, calls, opens, pick, actions } = uiFixture();
  const item = { ...work, viewer: 'vertical', origins: [{ format: 'VeneraNext', source: 'Venera/812034350', source_id: '812034350', key: '19', url: '' }] };
  mock.getMigrationLibrary = async () => ({ works: [item] });
  mock.getMigrationWork = async () => ({ work: item });
  mock.getSources = async () => ({ sources: [{ id: 'js:paper', name: '纸页', js_dialect: 'yejian_venera' }, { id: 'js:other' }] });
  mock.getSourceManga = async (id, key) => { calls.push([id, key]); return { key, title: work.title, authors: work.authors }; };
  ui.openMigrationLibrary(actions);
  await tick();
  assert.match($('#migration-works').html, /已匹配 · 纸页/);
  pick('#migration-works');
  await tick();
  assert.match($('#migration-detail').html, /从 纸页 续读/);
  assert.equal(calls.length, 0);
  $('#migration-resume').onclick();
  await tick();
  assert.deepEqual(calls, [['js:paper', '19'], ['js:paper', '19']]);
  assert.equal(opens.length, 0);
  await $('#migration-read').onclick();
  assert.equal(opens[0].startPage, 4);
  assert.equal(opens[0].migrationViewer, 'vertical');
  assert.equal(opens[0].chapterKey, 'right');
});

test('两份档案各有可用原源，明确选择后重开沿用绑定和最新进度', async () => {
  const { ui, $, mock, calls, opens, pick, actions } = uiFixture();
  let item = { ...work, origins: [
    { format: 'Komikku', source: '第一站', source_id: '9100000000000000021', key: '/a', url: '/a' },
    { format: 'VeneraNext', source: 'paper', source_id: '812034350', key: '19', url: '' },
  ] };
  const source = 'mihon:local:9100000000000000021';
  mock.getMigrationLibrary = async () => ({ works: [item] });
  mock.getMigrationWork = async () => ({ work: item });
  mock.getSources = async () => ({ sources: [{ id: 'js:paper', js_dialect: 'yejian_venera' }, { id: source }] });
  mock.browseSource = async (id, { query }) => { calls.push([id, query]); return { entries: [{ key: '123', url: '/a', title: item.title }] }; };
  const resume = async () => {
    ui.openMigrationLibrary(actions);
    await tick();
    pick('#migration-works');
    await tick();
    $('#migration-resume').onclick();
    await tick();
  };
  await resume();
  assert.equal(calls.length, 0);
  assert.match($('#migration-priority').html, /第一站/);
  assert.match($('#migration-priority').html, /paper/);
  pick('#migration-priority');
  await tick();
  assert.deepEqual(calls, [[source,'小城'], [source,'123']]);
  await $('#migration-read').onclick();
  assert.equal(opens[0].startPage, 4);
  item = { ...item, progress: { ...target, key: 'right', page: 8 }, binding: { source_id: source, manga_key: '123' } };
  calls.length = 0;
  await resume();
  assert.deepEqual(calls, [[source,'123']]);
  await $('#migration-read').onclick();
  assert.equal(opens[1].startPage, 8);
});

test('来源在续读前被停用，禁止向其他来源自动搜索', async () => {
  const { ui, $, mock, calls, pick, actions } = uiFixture();
  let enabled = true;
  const origin = { format: 'Komikku', source: '灰', source_id: '99', key: '/gray/1' };
  mock.getMigrationWork = async () => ({ work: { ...work, origins: [origin] } });
  mock.getSources = async () => ({ sources: [{ id: 'mihon:relay:99', enabled }, { id: 'js:other' }] });
  mock.browseSource = async id => { calls.push(id); return { entries: [] }; };
  ui.openMigrationLibrary(actions);
  await tick(); pick('#migration-works'); await tick();
  enabled = false;
  $('#migration-resume').onclick(); await tick();
  assert.equal(calls.length, 0);
  assert.match($('[role="status"]').textContent, /来源已变化/);
});

test('读取单本偏好时只覆盖内置方向，不改变已有 Sumi 设置', () => {
  const ui = view('reader', { store: {}, document: {} });
  const session = { migrationId: '42', migrationViewer: 'vertical' };
  const effective = { reading_mode: 'paged_rtl' };
  assert.equal(ui.migratedPrefs(session, { effective, layers: {} }).direction, 'vertical');
  assert.deepEqual(effective, { reading_mode: 'paged_rtl' });
  for (const scope of ['book_override','source_override','user_default']) {
    assert.equal(ui.migratedPrefs(session, { effective, layers: { [scope]: { reading_mode: 'paged_rtl' } } }), effective);
  }
  assert.equal(ui.migratedPrefs({}, {effective}),effective);
});

test('章节历史区分已打开首页、已读、仅书签和未打开的章节', async () => {
  const { ui, $, mock, actions } = uiFixture();
  mock.getMigrationWork = async () => ({ work: { ...work, chapters: [
    { ...target, title: '未打开', page: 0, bookmarked: false, has_position: false, updated_ms: 999 },
    { ...target, title: '首页开始', page: 0, bookmarked: false, has_position: true, last_read_ms: 42 },
    { ...target, title: '仅加书签', page: 0, has_position: false },
    { ...target, title: '已读章节', page: 0, read: true, bookmarked: false, has_position: false },
  ] } });
  ui.openMigrationWork(actions, work.id);
  await tick();
  const html = $('#migration-history').html;
  assert.match(html, /首页开始.*<\/strong>\s*<small>未读完 · 第 1 页/);
  assert.match(html, /未打开.*<\/strong>\s*<small>未读<\/small>/);
  assert.match(html, /仅加书签.*<\/strong>\s*<small>书签 · 未读<\/small>/);
  assert.match(html, /已读章节.*<\/strong>\s*<small>已读<\/small>/);
  assert.ok(html.indexOf('首页开始') < html.indexOf('未打开'));
});

test('待写未确认时不从旧历史续读，重试成功才读新锚点', async () => {
  const { ui, $, mock, actions } = uiFixture();
  let synced = false, reads = 0;
  ui.waitForMigration = async id => (assert.equal(id, work.id), synced);
  mock.getMigrationWork = async () => { reads++; return { work }; };
  ui.openMigrationWork(actions, work.id);
  await tick();
  assert.equal(reads, 0);
  assert.match($('[role="status"]').textContent, /还没确认最新页码/);
  synced = true;
  $('#migration-progress-retry').onclick();
  await tick();
  assert.equal(reads, 1);
  assert.ok($('#migration-resume'));
});

test('在线翻页与切章按序写入，后续阅读不回退到导入页，无痕模式不写入', async () => {
  const calls = [], opens = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const session = {
    online: true, migrationId: 'w', migrationChapter: target, chapterKey: 'right', chapterNumber: 2.5, chapterVolume: 1,
    chapterTitle: '本话', sourceId: 'S', mangaKey: 'M', currentPage: 6, pages: Array(10), prefs: { direction: 'webtoon' },
    chapterIndex: 0, chapters: [chapter('right', 2.5), chapter('next', 3)], backupCandidates: [], onlineImages: new Map(),
  };
  const store = { incognito: false };
  const document = { visibilityState: 'visible', getElementById: () => null };
  const progress = createProgressOutbox({
    storage: { read: () => [], write: () => true, remove() {} },
    paused: () => store.incognito,
    async send(id, payload) { calls.push([id, payload]); await gate; return { ok: true }; },
  });
  const context = view('reader', {
    session, store, opens, document, setTimeout, clearTimeout,
    waitForMigration: progress.flush, stageMigrationProgress: progress.stage,
    api: { async getSourcePages() { return [{ url: 'page' }]; } },
  });
  vm.runInContext('activeSession = session; openReader = opts => opens.push(opts);', context);
  async function showPage(page) {
    session.currentPage = page;
    const img = Object.assign(new EventTarget(), {
      src: `image-${page}`, isConnected: true, naturalWidth: 400, naturalHeight: 800, decode: async () => {},
    });
    const frame = { classList: { remove() {} }, querySelector: () => null };
    context.attachResilientImageLoader(img, frame, page, img.src, session);
    img.dispatchEvent(new Event('load'));
    await tick();
  }
  await showPage(6);
  context.persistProgressNow(session);
  await showPage(8);
  context.persistProgressNow(session);
  await tick();
  assert.equal(calls.length, 1);
  release();
  await progress.flush('w');
  assert.deepEqual(calls.map(([id, p]) => [id, p.chapter.page, p.chapter.bookmarked, p.source_id, p.manga_key]),
    [['w', 6, true, 'S', 'M'], ['w', 8, true, 'S', 'M']]);
  assert.ok(calls[1][1].chapter.updated_ms > calls[0][1].chapter.updated_ms);
  await context.tryOnlineNavigation(session, { index: 1 });
  assert.equal(opens[0].migrationId, 'w');
  assert.equal(opens[0].chapterKey, 'next');
  assert.equal(opens[0].startPage, 0);
  assert.equal(opens[0].migrationChapter, null);
  assert.equal(opens[0].migrationPassiveEntry, true);
  store.incognito = true;
  await showPage(9);
  context.persistProgressNow(session);
  await progress.flush('w');
  assert.equal(calls.length, 2);
});
