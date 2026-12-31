import test from 'node:test';
import assert from 'node:assert/strict';
import { shelfHabitValue, parseShelfHabit } from '../js/shelf-habit-value.js';
import { createShelfHabit } from '../js/views/shelf-habit.js';
import { habitTools, shelfView } from '../js/views/folio-shelf-filter.js';
import { store } from '../js/state.js';

const reading = {filter:'reading', offline:true};
const unread = {filter:'unread', offline:false};
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => {resolve=a;reject=b;}); return {promise,resolve,reject}; };
const ack = value => ({saved:true,value,scope:'设备本地'});
function fixture(value = reading) {
  let saved = value, privateMode = false;
  const writes = [];
  const storage = {getShelfHabit:async () => ({value:saved,scope:'设备本地'}),
    setShelfHabit:async value => { saved = value; writes.push(value); return ack(value); }};
  return {storage, writes, controller:createShelfHabit(storage, () => privateMode),
    private(on) { privateMode = on; }, get saved() { return saved; }};
}

test('严格只接受两字段；未知枚举、伪布尔及额外输入不能落盘', () => {
  assert.deepEqual(parseShelfHabit(JSON.stringify(reading)),reading);
  for (const bad of [null,[],{}, {filter:'READING',offline:true},{filter:'reading',offline:1},
    {...reading, query:'秘密'}, {...reading,bookId:'x'}, {...reading,progress:1}]) assert.throws(() => shelfHabitValue(bad));
  assert.equal(parseShelfHabit(''),null);
  assert.throws(() => parseShelfHabit('bad'));
});
test('恢复仅组合；明确保存投影，不存查询或书目；取消本次不变', async () => {
  const f = fixture(), view = shelfView();
  await f.controller.restore(view);
  assert.equal(view.query,''); assert.equal(view.filter,'reading'); assert.equal(view.offline,true);
  Object.assign(view, unread, {query:'绝不持久化',bookId:'x',progress:20});
  f.controller.edited(); await f.controller.write(view);
  assert.deepEqual(f.saved,unread);
  await f.controller.write(view,true);
  assert.equal(f.saved,null); assert.equal(view.query,'绝不持久化'); assert.equal(view.filter,'unread');
  const cold = createShelfHabit(f.storage, () => false), next = shelfView();
  await cold.restore(next); assert.equal(next.filter,'all'); assert.equal(next.offline,false);
});
test('无保存者默认不变，暂看全部不删常用，可再用常用', async () => {
  const none = fixture(null), view = shelfView(); await none.controller.restore(view);
  assert.equal(view.filter,'all'); assert.equal(none.writes.length,0);
  const f = fixture(); delete view.habitReady; await f.controller.restore(view);
  Object.assign(view,shelfView()); f.controller.edited();
  assert.deepEqual(f.saved,reading); f.controller.use(view);
  assert.equal(view.filter,'reading'); assert.equal(view.query,''); assert.equal(f.writes.length,0);
});
test('迟到读取不覆盖更新的选择或其回执', async () => {
  const f = fixture(), slow = deferred(), view = shelfView();
  f.storage.getShelfHabit = () => slow.promise;
  const load = f.controller.restore(view);
  Object.assign(view,unread); f.controller.edited(); await f.controller.write(view);
  slow.resolve({value:reading}); await load;
  assert.equal(view.filter,'unread'); assert.deepEqual(f.controller.state.saved,unread);
});
test('在途保存串行；旧回执不能覆盖更新选择或误报当前成功', async () => {
  const f = fixture(null), first = deferred(), calls = [], view = {...shelfView(),...reading};
  f.storage.setShelfHabit = async value => { calls.push(value); return calls.length === 1 ? first.promise : ack(value); };
  const one = f.controller.write(view); await Promise.resolve(); await Promise.resolve();
  Object.assign(view,unread); f.controller.edited(); const two = f.controller.write(view);
  first.resolve(ack(reading)); await one; await two;
  assert.deepEqual(calls,[reading,unread]); assert.deepEqual(f.controller.state.saved,unread);
  assert.equal(view.filter,'unread'); assert.match(f.controller.state.message,/已记住/);
});
test('回执时仅临时改了组合，准确报告所记的之前选择，不改新视图', async () => {
  const f = fixture(null), slow = deferred(), view = {...shelfView(),...reading};
  f.storage.setShelfHabit = () => slow.promise;
  const saving = f.controller.write(view); await Promise.resolve(); await Promise.resolve();
  Object.assign(view,unread); f.controller.edited(); slow.resolve(ack(reading)); await saving;
  assert.equal(view.filter,'unread'); assert.deepEqual(f.controller.state.saved,reading);
  assert.match(f.controller.state.message,/当前筛选未保存/);
});
test('无痕不读不写；切无痕使在途读取和回执失效', async () => {
  const f = fixture(), slow = deferred(), view = shelfView();
  f.private(true); await f.controller.restore(view); await f.controller.write(view,true);
  assert.equal(f.writes.length,0); assert.equal(view.filter,'all');
  f.private(false); f.storage.getShelfHabit = () => slow.promise;
  const loading = f.controller.restore(view); f.private(true); f.controller.privacyChanged();
  slow.resolve({value:reading}); await loading; assert.equal(view.filter,'all');
  const g = fixture(null), late = deferred(), draft = {...shelfView(),...reading};
  g.storage.setShelfHabit = () => late.promise;
  const writing = g.controller.write(draft); await Promise.resolve(); await Promise.resolve();
  g.private(true); g.controller.privacyChanged(); late.resolve(ack(reading)); await writing;
  assert.equal(g.controller.state.saved,null); assert.doesNotMatch(g.controller.state.message,/已记住/);
});
test('失败或缺确认不冒充已保存/已取消；原常用保留', async () => {
  for (const result of [undefined,{value:unread,saved:false},ack(reading)]) {
    const f = fixture(); f.storage.setShelfHabit = async () => result;
    const view = {...shelfView(),...unread}; await f.controller.restore(view);
    Object.assign(view,unread); await f.controller.write(view);
    assert.deepEqual(f.controller.state.saved,reading); assert.match(f.controller.state.message,/未能记住/);
    f.storage.setShelfHabit = async () => { throw Error('disk'); };
    await f.controller.write(view,true); assert.match(f.controller.state.message,/取消失败/);
  }
});
test('紧凑控件语义分开；临时查看全部仍显示原常用；无痕不提供保存', () => {
  const f = fixture(); f.controller.state.saved = reading;
  const html = habitTools(shelfView(),f.controller.state);
  assert.match(html,/常用：在读 · 只看离线/); assert.match(html,/当前临时查看/);
  assert.match(html,/更新常用/); assert.match(html,/不再记住/); assert.match(html,/使用常用/);
  assert.match(habitTools({...shelfView(),...reading},f.controller.state),/暂看全部/);
  store.incognito = true; assert.doesNotMatch(habitTools(shelfView(),f.controller.state),/data-action=/); store.incognito = false;
});

test('控件重渲染后由新观察者显示回执，不留正在保存的旧状态', async () => {
  const f = fixture(null), slow = deferred(), view = {...shelfView(),...reading};
  f.storage.setShelfHabit = () => slow.promise;
  const old = [], current = [];
  f.controller.observe(() => old.push(f.controller.state.busy));
  const writing = f.controller.write(view);
  f.controller.observe(() => current.push(f.controller.state.busy));
  await Promise.resolve(); await Promise.resolve(); slow.resolve(ack(reading)); await writing;
  assert.deepEqual(old,[true]); assert.deepEqual(current,[false]);
});

test('回执超时只报未确认，不推断设备一定没写入或原常用一定保留', async () => {
  const f = fixture(); const view = {...shelfView(),...unread};
  f.storage.setShelfHabit = async () => {throw Error('原生桥接响应超时');};
  await f.controller.write(view); assert.match(f.controller.state.message,/保存未获确认/);
  assert.doesNotMatch(f.controller.state.message,/已记住|仅本次|原常用保留/);
  await f.controller.write(view,true); assert.match(f.controller.state.message,/取消未获确认/);
  assert.equal(view.filter,'unread');
});

test('迟到初读完成时通知当前控件重筛，而非只改隐藏视图', async () => {
  const f = fixture(), slow = deferred(), view = shelfView();
  f.storage.getShelfHabit = () => slow.promise;
  const loading = f.controller.restore(view), values = [];
  f.controller.observe(() => values.push(view.filter));
  slow.resolve({value:reading,scope:'设备本地'}); await loading;
  assert.deepEqual(values,['reading']);
});

test('初读迟到且已手选：只通知重绘后的控件，不冲掉条件、查询或列表', async () => {
  const f = fixture(), slow = deferred(), view = shelfView();
  f.storage.getShelfHabit = () => slow.promise;
  const old = [], current = [];
  f.controller.observe(() => old.push(habitTools(view, f.controller.state)));
  const loading = f.controller.restore(view);
  await f.controller.restore(view); // Same visit's route redraw is already ready.
  Object.assign(view, {filter:'done', offline:false, query:'山海', limit:48});
  f.controller.edited();
  f.controller.observe(() => current.push({view:{...view}, html:habitTools(view, f.controller.state)}));
  slow.resolve({value:reading,scope:'设备本地'}); await loading;
  assert.deepEqual(old, []);
  assert.equal(current.length, 1);
  assert.equal(current[0].view.filter, 'done');
  assert.equal(current[0].view.offline, false);
  assert.equal(current[0].view.query, '山海');
  assert.equal(current[0].view.limit, 48);
  assert.match(current[0].html, /常用：在读 · 只看离线/);
  assert.match(current[0].html, /当前临时查看/);
  assert.match(current[0].html, /data-action="habit-use"/);
  assert.match(current[0].html, /data-action="habit-cancel"/);
  assert.doesNotMatch(current[0].html, /把这组筛选留到下次|已记住/);
  f.controller.use(view);
  assert.equal(view.filter, 'reading'); assert.equal(view.offline, true); assert.equal(view.query, '');
  await f.controller.write(view, true);
  assert.equal(f.controller.state.saved, null);
  assert.deepEqual(f.writes, [null]);
  assert.equal(view.filter, 'reading'); assert.equal(view.offline, true);
});

test('迟到初读失败保留手动条件，当前控件收到失败而非暂看全部', async () => {
  const f = fixture(), slow = deferred(), view = shelfView(), messages = [];
  f.storage.getShelfHabit = () => slow.promise;
  const loading = f.controller.restore(view);
  Object.assign(view, {filter:'done', offline:true, query:'山海'}); f.controller.edited();
  f.controller.observe(() => messages.push(f.controller.state.message));
  slow.reject(Error('synthetic read failure')); await loading;
  assert.equal(messages.length, 1);
  assert.match(messages[0], /无法读取常用/);
  assert.doesNotMatch(messages[0], /暂看全部|已记住|已取消/);
  assert.equal(view.filter, 'done'); assert.equal(view.offline, true); assert.equal(view.query, '山海');
});

test('较新的保存、取消和无痕使旧初读通知失效', async () => {
  for (const action of ['save', 'cancel', 'privacy']) {
    const f = fixture(), slow = deferred(), view = shelfView(), notifications = [];
    f.storage.getShelfHabit = () => slow.promise;
    const loading = f.controller.restore(view);
    Object.assign(view, unread); f.controller.edited();
    if (action === 'privacy') { f.private(true); f.controller.privacyChanged(); }
    else await f.controller.write(view, action === 'cancel');
    f.controller.observe(() => notifications.push(habitTools(view, f.controller.state)));
    slow.resolve({value:reading,scope:'设备本地'}); await loading;
    assert.deepEqual(notifications, []);
    assert.equal(view.filter, 'unread');
    assert.deepEqual(f.controller.state.saved, action === 'save' ? unread : null);
  }
});
