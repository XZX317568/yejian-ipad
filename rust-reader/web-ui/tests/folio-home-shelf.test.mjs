import test from 'node:test';
import assert from 'node:assert/strict';
import { api } from '../js/api.js';
import { bridge } from '../js/bridge.js';
import { readFileSync } from 'node:fs';


const storage = { length: 0, getItem: () => null };
Object.defineProperty(globalThis, 'localStorage', { value: storage });
globalThis.window = Object.assign(new EventTarget(), { localStorage: storage, scrollTo() {} });
globalThis.document = Object.assign(new EventTarget(), { getElementById: () => null, querySelector: () => null });
const { renderFolioHome } = await import('../js/views/folio-home.js');
const { shelfView, selectBooks, shelfTools } = await import('../js/views/folio-shelf-filter.js');
const { store } = await import('../js/state.js');
const { shelfHabit } = await import('../js/views/shelf-habit.js');

const work = { source_id: 's', manga_key: 'm', title: '连载', in_library: true };
const local = (id, source_id = 's') => ({ id, title: '本地' + id, page_count: 10,
  chapter_link: { book_id: id, metadata: { source_id, manga_id: 'm', chapter_id: id, chapter_title: '第' + id + '话' } } });

async function fixture(t, books, works = [], tasks = [], hidden = []) {
  Object.assign(store, { route: 'home', books: [], onlineWorks: [] });
  t.mock.method(storage, 'getItem', () => JSON.stringify(hidden));
  t.mock.method(api, 'getLibrary', async () => ({ books }));
  t.mock.method(api, 'listOnlineWorks', async () => ({ works }));
  t.mock.method(api, 'getMigrationOverview', async () => ({ total: 0 }));
  t.mock.method(api, 'getDownloads', async () => ({ tasks }));
  const input = { value: '', focus() {} };
  const results = {};
  const root = { querySelectorAll: () => [], querySelector: sel => sel.includes('input') ? input : results };
  const container = { querySelector: () => root };
  const opened = [];
  await renderFolioHome(container, { openReader: opts => opened.push(opts) }, { isCurrent: () => true });
  t.after(() => { store.route = 'library'; store.notify('route'); });
  const click = (action, data = {}) => {
    const btn = { dataset: { action, ...data }, closest: () => btn };
    return root.onclick({ target: btn });
  };
  return { click, html: container.innerHTML, results, opened, input };
}

test('同作品合并，异源同名与孤本保留，隐藏章节不计数也不能打开', async t => {
  const { html, click, opened } = await fixture(t, [local('2'), local('1'), local('3'), local('4', 'x'),
    { id: '5', title: '连载' }, { ...local('6'), removed: true }], [work], [], ['3']);
  assert.equal(html.match(/data-hero-open=/g).length, 3);
  assert.match(html, /已下载 2 话/);
  assert.match(html, /本地4/);
  assert.doesNotMatch(html, /第[36]话|本地[36]/);
  for (const id of ['3', '4', '2']) await click('offline-read', { heroOpen: 'online::s::m', local: id });
  assert.deepEqual(opened, [{ bookId: '2', title: '本地2' }]);
  await click('hero-read', { heroOpen: '4' });
  assert.equal(opened[1].bookId, '4');
});

test('只认完成且存在本地书的任务，离线筛选保留普通归档', async t => {
  const task = { ...work, status: 'completed', chapter_key: 'c', book_id: 'a', chapter_title: '<第一话>' };
  const { html, click, results } = await fixture(t, [{ id: 'a' }, { id: 'b' }], [work, { ...work, manga_key: 'z', title: '纯在线' }],
    [task, { ...task, book_id: 'b', status: 'failed' }, { ...task, book_id: 'missing' }]);
  assert.match(html, /已下载 · &lt;第一话&gt;/);
  assert.doesNotMatch(html, /missing|<第一话>/);
  await click('filter', { filter: 'offline' });
  assert.doesNotMatch(results.innerHTML, /纯在线/);
  assert.match(results.innerHTML, /data-hero-open="b"/);
});

test('私密在线作品的关联下载不会以孤本出现', async t => {
  const { html } = await fixture(t, [local('7')], [work], [], ['online::s::m']);
  assert.doesNotMatch(html, /本地7|连载|第7话/);
});

test('满架分批展开，跨批搜索，标记未读覆盖旧锚点，可重置无结果', async t => {
  const books = Array.from({ length: 55 }, (_, i) => ({ id: String(i), title: '普通' + i }));
  books.push({ id: 'end', title: 'ＡＢＣ' + '长'.repeat(90), author: '林', current_page: 7, explicitly_unread: true },
    { id: 'done', completed: true }, { id: 'now', current_page: 2, page_count: 5 });
  const { html, input, click, results } = await fixture(t, books);
  assert.doesNotMatch(html, /ＡＢＣ/);
  await click('more');
  assert.match(results.innerHTML, /普通47/);
  input.value = 'abc 林';
  input.oninput();
  assert.match(results.innerHTML, /ＡＢＣ/);
  await click('filter', { filter: 'unread' });
  assert.match(results.innerHTML, /ＡＢＣ/);
  await click('filter', { filter: 'done' });
  assert.match(results.innerHTML, /没有符合/);
  await click('reset');
  assert.equal(input.value, '');
  await click('filter', { filter: 'done' });
  assert.match(results.innerHTML, /data-hero-open="done"/);
  assert.doesNotMatch(results.innerHTML, /data-hero-open="now"/);
});

test('同档双章按钮各自传入所选章节标题与键',async t=>{
  const tasks=['62','64'].map(n=>({source_id:'s',manga_key:'m',chapter_key:n,chapter_title:'第'+n+'话',
    status:'completed',book_id:'64',completed_pages:10,total_pages:10}));
  const {html,click,opened}=await fixture(t,[local('64')],[work],tasks);
  assert.match(html,/已下载 2 话/);
  for (const chapter of ['62','64']) await click('offline-read',{heroOpen:'online::s::m',local:'64',chapter});
  assert.deepEqual(opened.map(x=>[x.chapterKey,x.chapterTitle]),[['62','第62话'],['64','第64话']]);
});

test('不可读的关联卷仍归原作；真正的本地书不隐藏，离线筛选只留可读项', async t => {
  const {html, click, results} = await fixture(t, [{...local('b'), offline_available:false},
    {id:'independent', title:'我的本地卷', page_count:6}], [work]);
  assert.match(html,/1 话暂不可读 · 重新检查/);
  assert.doesNotMatch(html,/本地b|data-action="offline-read"/);
  assert.equal(html.match(/data-hero-open=/g).length,2);
  await click('filter',{filter:'offline'});
  assert.match(results.innerHTML,/我的本地卷/);
  assert.doesNotMatch(results.innerHTML,/连载/);
});

test('先限定文字和离线，再按作品计算状态，不含零页与不可用卷', () => {
  const view = { ...shelfView(), query:'海 Ａ', offline:true, filter:'reading', limit:1 };
  const book = { title:'海',author:'a',page_count:2,current_page:1 };
  const books = [book,{...book,completed:true},{...book,explicitly_unread:true},{...book,page_count:0},
    {...book,offline_available:false},{...book,author:'b'}, {...book,id:'other'}];
  const selected = selectBooks(books,view);
  assert.deepEqual(selected.counts, { all:4, reading:2, done:1, unread:1 });
  assert.equal(selected.total,2);
  assert.equal(selected.recent[0],book);
  const markup = shelfTools({...view,query:'"><img src=x>'}, selected.counts);
  assert.doesNotMatch(markup,/<img/);
  assert.match(markup,/data-filter="offline"[^>]*aria-pressed="true"/);
  assert.match(markup,/data-filter="reading"[^>]*aria-pressed="true"/);
});

test('离线缺上次那话时仅显示明确选择，不把别话或同名版本当续读', async t => {
  const { click, results, opened } = await fixture(t, [local('1'),local('3')], [
    {...work,last_chapter_key:'2',last_page:1,last_page_count:5,last_read_at:7}]);
  await click('filter',{filter:'reading'});
  await click('filter',{filter:'offline'});
  assert.match(results.innerHTML,/上次阅读的章节未下载/);
  assert.match(results.innerHTML,/data-action="choose-download"/);
  assert.doesNotMatch(results.innerHTML,/data-action="(hero-read|hero-detail|reconnect)"/);
  await click('hero-read',{heroOpen:'online::s::m'});
  assert.deepEqual(opened,[]);
});

test('停用来源提示与缺失不同，离线范围仍可选已存章节', async t => {
  t.mock.method(api,'getSources',async()=>({sources:[{id:'s',enabled:false}]}));
  const { html, click, results } = await fixture(t,[local('1')],[{...work,last_chapter_key:'2'}]);
  assert.match(html,/来源已停用/);
  assert.doesNotMatch(html,/尚未安装来源/);
  await click('filter',{filter:'offline'});
  assert.match(results.innerHTML,/data-action="offline-read"/);
  assert.doesNotMatch(results.innerHTML,/data-action="reconnect"/);
});

for (const mode of ['edited', 'untouched', 'left']) {
  test(`首页初读跨重绘：${mode} 保留当前列表、控件与焦点`, async t => {
    Object.assign(store, {route:'home', books:[], onlineWorks:[], incognito:false});
    shelfHabit.privacyChanged();
    Object.assign(shelfHabit.state, {saved:null, scope:'', message:''});
    const slow = Promise.withResolvers();
    t.mock.method(bridge, 'getShelfHabit', () => slow.promise);
    const books = [{id:'reading',title:'在读本',page_count:5,current_page:2},
      {id:'done',title:'已读本',page_count:5,completed:true}];
    t.mock.method(api, 'getLibrary', async () => ({books}));
    t.mock.method(api, 'listOnlineWorks', async () => ({works:[]}));
    t.mock.method(api, 'getMigrationOverview', async () => ({total:0}));
    const results = {innerHTML:''}, habit = {innerHTML:''}, input = {value:'', focus() {document.activeElement=this;}};
    const root = {isConnected:true, querySelectorAll:()=>[], querySelector:sel =>
      sel.includes('input') ? input : sel === '.folio-habit' ? habit : results};
    const container = {querySelector:()=>root, innerHTML:''}, view = shelfView();
    let firstCurrent = true;
    const first = renderFolioHome(container, {}, {view,isCurrent:()=>firstCurrent});
    firstCurrent = false;
    await renderFolioHome(container, {}, {view,isCurrent:()=>true});
    const click = filter => {const btn={dataset:{action:'filter',filter},closest:()=>btn};return root.onclick({target:btn});};
    if (mode !== 'untouched') {await click('done'); input.focus();}
    if (mode === 'left') {store.route='discover'; root.isConnected=false;}
    const previous = results.innerHTML;
    slow.resolve({value:{filter:'reading',offline:true},scope:'设备本地'});
    await first;
    if (mode === 'left') {
      assert.equal(results.innerHTML, previous); assert.equal(habit.innerHTML.includes('常用：'), false);
      assert.equal(store.route, 'discover'); assert.equal(view.filter, 'done');
    } else {
      assert.match(habit.innerHTML, /常用：在读 · 只看离线/);
      if (mode === 'edited') {
        assert.equal(view.filter, 'done'); assert.equal(view.offline, false);
        assert.match(results.innerHTML, /data-hero-open="done"/);
        assert.doesNotMatch(results.innerHTML, /data-hero-open="reading"/);
        assert.match(habit.innerHTML, /data-action="habit-use"/);
        assert.match(habit.innerHTML, /data-action="habit-cancel"/);
        assert.equal(document.activeElement, input);
      } else {
        assert.equal(view.filter, 'reading'); assert.equal(view.offline, true);
        assert.match(results.innerHTML, /data-hero-open="reading"/);
        assert.doesNotMatch(results.innerHTML, /data-hero-open="done"/);
      }
    }
    t.after(() => {store.route='library'; store.notify('route'); document.activeElement=null; shelfHabit.privacyChanged();});
  });
}

test('零结果说明使用局部相对字号与可换行间距，不改全局字号', async t => {
  const {click, input, results} = await fixture(t, [{id:'b',title:'海灯'}]);
  input.value='没有此书'; input.oninput();
  assert.match(results.innerHTML, /class="folio-row folio-no-results"/);
  assert.match(results.innerHTML, /没有符合条件的藏书/);
  assert.match(results.innerHTML, /data-action="reset"/);
  const css=readFileSync(new URL('../css/folio-home.css', import.meta.url),'utf8');
  assert.match(css, /\.folio-no-results\s*\{[^}]*gap:\s*\.75rem\s+1rem/s);
  assert.match(css, /\.folio-no-results p\s*\{[^}]*font-size:\s*\.9375rem[^}]*line-height:\s*1\.6[^}]*overflow-wrap:\s*anywhere[^}]*text-wrap:\s*balance/s);
  await click('reset'); assert.equal(input.value, '');
});
