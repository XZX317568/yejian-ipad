import test from 'node:test';
import assert from 'node:assert/strict';
import { api, setApiErrorNotifier } from '../js/api.js';
import { bridge } from '../js/bridge.js';
import { backupRow, bindBackup, bindRestore } from '../js/views/backup.js';
import { previewReport, restoreReport, exportReport } from '../js/views/backup-report.js';

const reading = { works: 11, chapters: 22, editions: 33, anchors: 44, follows: 55, skipped: 0, conflicts: 0 };
const preview = { valid: true, source: 'native', format: 'yejian-library-backup', version: 1,
  book_count: 3, settings_count: 4, links_count: 2, sample_books: ['<示例>'], reading };
const exported = { path: 'saved', file_name: 'sample.zip', size_bytes: 1200, books_exported: 3, skipped: [], is_complete: true };
const restored = { source: 'native', imported: [{title: '新书'}], updated: [{title: '旧书'}],
  skipped: [], failures: [], link_failures: [], settings_restored: 2, links_restored: 1, raw_preserved: false, reading };

function elements() {
  const nodes = new Map();
  function get(id) {
    if (!nodes.has(id)) {
      const events = {};
      nodes.set(id, { value: '', checked: false, disabled: false, textContent: '', innerHTML: '',
        querySelector: get, addEventListener: (name, fn) => { events[name] = fn; },
        fire: (name = 'click') => events[name](), focus() {}, blur() {}, scrollIntoView() {} });
    }
    return nodes.get(id);
  }
  return get;
}

function modal(initial = '') {
  const get = elements();
  const done = [];
  bindRestore(get('panel'), initial, () => false, (...args) => done.push(args));
  return { path: get('#bk-path-input'), pick: get('#bk-pick-file'), run: get('#bk-run-preview'),
    confirm: get('#bk-confirm-restore'), host: get('#bk-preview-host'), done };
}

test('旧 export 不传 body，路径与二进制保持原样，错误不转发原文', async t => {
  const calls = [];
  const notices = [];
  setApiErrorNotifier(msg => notices.push(msg));
  t.after(() => setApiErrorNotifier(null));
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    calls.push({url, ...opts});
    if (calls.length === 7) return Response.json({error: 'sensitive'}, {status: 400});
    return Response.json({reading});
  });
  const raw = new Blob(['synthetic']);
  assert.deepEqual((await api.exportBackup()).reading, reading);
  await api.exportBackup({path:'custom'});
  for (const method of [api.previewBackup, api.restoreBackup]) {
    assert.deepEqual((await method(raw)).reading, reading);
    await method('sample');
  }
  assert.equal(calls[0].body, undefined);
  assert.deepEqual(JSON.parse(calls[1].body), {path:'custom'});
  for (const i of [2,4]) {
    assert.equal(calls[i].body, raw);
    assert.equal(calls[i].headers['Content-Type'], 'application/octet-stream');
    assert.deepEqual(JSON.parse(calls[i+1].body), {path:'sample'});
  }
  assert.ok(calls.every(c => c.redirect === 'error' && c.method === 'POST'));
  await assert.rejects(api.restoreBackup('bad'));
  assert.deepEqual(notices, []);
});

test('开关默认关，两次导出都读取最新私密键，保留原生分享和结果入口', async t => {
  assert.doesNotMatch(backupRow(), /checked/);
  assert.match(backupRow(), /包含在线收藏和阅读记录/);
  const get = elements();
  let ids = ['private', 'private', 12];
  const saved = { window:globalThis.window, document:globalThis.document };
  t.after(() => Object.assign(globalThis, saved));
  globalThis.document = {getElementById: () => true};
  globalThis.window = {localStorage: {getItem: () => JSON.stringify(ids)}};
  const calls = [];
  t.mock.method(bridge, 'isIosNative', () => true);
  const share = t.mock.method(bridge, 'shareFile', async () => ({shared:true}));
  t.mock.method(api, 'exportBackup', async payload => {
    calls.push(payload);
    return {...exported, reading:payload.include_reading ? reading : null};
  });
  bindBackup(get('panel'), {});
  await get('#backup-export-btn').fire();
  assert.match(get('#backup-export-result').innerHTML, /不含在线收藏/);
  ids = [];
  get('#bk-include-reading').checked = true;
  await get('#backup-export-btn').fire();
  assert.deepEqual(calls, [{excluded_book_ids:['private','12']}, {excluded_book_ids:[], include_reading:true}]);
  assert.deepEqual(share.mock.calls.map(c => c.arguments), [['saved','sample.zip'], ['saved','sample.zip']]);
  assert.match(get('#backup-export-result').innerHTML, /预览这份备份/);
  // Android WebShare.java reads only the trusted action's filename node.
  assert.match(get('#backup-export-result').innerHTML, /class="diag-title">sample\.zip<\/span>/);
  ids = {};
  await get('#backup-export-btn').fire();
  assert.equal(calls.length, 2);
  assert.match(get('#backup-export-result').textContent, /停止导出/);
});

test('导出、预览和实际新增分开显示；旧包、无效和缺项响应', () => {
  for (const [result, label] of [[exportReport({...exported, reading},true), '已导出'],
    [previewReport(preview),'预计新增'], [restoreReport(restored,true),'实际新增']]) {
    assert.equal(result.warning,false);
    assert.ok(result.html.includes(label));
    for (const n of [11,22,33,44,55]) assert.ok(result.html.includes(`<dd>${n}</dd>`));
    assert.match(result.html,/扩展需另行安装，账号需重新登录/);
  }
  assert.match(previewReport(preview).html,/&lt;示例&gt;/);
  assert.equal(previewReport({...preview, source:'legacy_mangayomi', reading:null}).valid,true);
  assert.equal(restoreReport({...restored, reading:null},false).warning,false);
  assert.equal(restoreReport({...restored, reading:null},true).warning,true);
  const partial = restoreReport({...restored, reading:null, reading_error:'detail'}, true);
  assert.equal(partial.warning, true);
  assert.match(partial.html, /阅读记录未写入/);
  assert.equal(exportReport({...exported, reading:null},true).warning,true);
  for (const bad of [null, {}, {...preview, valid:false}, {...preview, version:2},
    {...preview, needs_password:true}, {...preview, reading:{...reading, follows:-1}}]) {
    assert.equal(previewReport(bad).valid,false);
  }
  assert.throws(() => restoreReport({},false));
});

test('逐本结果、缺卷、关联失败与在线冲突均不误报成功，不展示原始原因', () => {
  const item = {title:'<测试>',reason:'archive is missing: sensitive'};
  assert.equal(exportReport({...exported, skipped:[item]},false).warning,true);
  for (const key of ['failures','skipped','link_failures','needs_media','conflicts']) {
    const result = restoreReport({...restored, [key]:[item]},true);
    assert.equal(result.warning,true);
    assert.match(result.html,/缺少本地文件/);
    assert.doesNotMatch(result.html,/恢复完成|sensitive|<测试>/);
    assert.match(result.html,/新书/);
  }
  for (const key of ['skipped','conflicts']) {
    const changed = {...reading,[key]:3};
    assert.equal(restoreReport({...restored,reading:changed},true).warning,true);
    assert.equal(previewReport({...preview,reading:changed}).warning,true);
    assert.equal(exportReport({...exported,reading:changed},true).warning,true);
  }
  assert.equal(restoreReport({...restored,complete:false},true).warning,true);
  assert.equal(restoreReport({...restored,success:false},true).warning,true);
  assert.throws(() => exportReport({...exported,error:'failed'},false));
});

test('路径编辑作废旧预览，乱序响应不覆盖新选择，确认只能执行一次',async t => {
  const calls = [];
  const first = Promise.withResolvers();
  t.mock.method(api, 'previewBackup', path => path === 'A' ? first.promise : Promise.resolve(preview));
  t.mock.method(api, 'restoreBackup',async target => { calls.push(target); return restored; });
  const {path,run,confirm,done,host} = modal();
  path.value = 'A'; path.fire('input');
  const stale = run.fire();
  path.value = 'B'; path.fire('input');
  assert.equal(confirm.disabled,true);
  await run.fire();
  first.resolve({...preview,staged_path:'old'});
  await stale;
  assert.deepEqual(calls,[]);
  assert.equal(confirm.disabled,false);
  path.value = 'C'; path.fire('input');
  await confirm.fire();
  assert.deepEqual(calls,[]);
  await run.fire();
  await Promise.all([confirm.fire(),confirm.fire()]);
  assert.deepEqual(calls,['C']);
  assert.equal(done.length,1);
  assert.match(host.innerHTML,/实际新增/);
  assert.equal(confirm.hidden,true);
});

test('上传优先用预览暂存路径，未暂存时复用原文件，不复用预填路径；原生路径自动预览',async t => {
  const blob = new File(['synthetic'],'file.zip');
  const picked = [{files:[blob]}, {files:[blob]}, {kind:'paths',paths:['native']}];
  t.mock.method(bridge,'pickFiles',async () => picked.shift());
  const inputs = [], targets = [];
  t.mock.method(api,'previewBackup',async input => {
    inputs.push(input);
    return {...preview, staged_path: inputs.length === 1 ? 'staged' : null};
  });
  t.mock.method(api,'restoreBackup',async input => { targets.push(input); return {...restored, failures:[{title:'坏卷'}]}; });
  for (let i=0; i<3; i++) {
    const {path,pick,confirm,done,host} = modal();
    path.value = 'old';
    await pick.fire();
    assert.equal(targets.length,i);
    await confirm.fire();
    assert.equal(done[0][1],true);
    assert.match(host.innerHTML,/坏卷/);
  }
  assert.deepEqual(inputs,[blob,blob,'native']);
  assert.deepEqual(targets,['staged',blob,'native']);
});

test('预览异常、无效与恢复异常均需重新预览，不能显示异常原文', async t => {
  let tries=0;
  t.mock.method(api,'previewBackup',async () => {
    if (++tries === 1) throw Error('sensitive');
    return {...preview, valid:tries>2};
  });
  const write=t.mock.method(api,'restoreBackup', async () => { throw Error('sensitive'); });
  const {path,run,confirm,host,done}=modal();
  path.value='A'; path.fire('input');
  for (let i=0; i<2; i++) {
    await run.fire();
    assert.equal(confirm.disabled,true);
    await confirm.fire();
    assert.doesNotMatch(host.textContent,/sensitive/);
  }
  await run.fire();
  await confirm.fire();
  await confirm.fire();
  assert.equal(write.mock.callCount(),1);
  assert.equal(done[0][1],true);
  assert.equal(confirm.disabled,true);
  assert.doesNotMatch(host.textContent,/sensitive|恢复完成/);
});

test('相同的在线记录不算故障，遇到冲突明确保留本机', () => {
  const copy = { ...reading, unchanged: 8 };
  const existing = previewReport({ ...preview, reading: copy });
  assert.equal(existing.warning, false);
  assert.match(existing.html, /已有 8 条相同记录/);
  const different = restoreReport({ ...restored, reading: { ...copy, conflicts: 1 } }, true);
  assert.equal(different.warning, true);
  assert.match(different.html, /保留本机记录/);
});
