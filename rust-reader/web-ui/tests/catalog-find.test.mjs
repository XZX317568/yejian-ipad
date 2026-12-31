import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { api } from '../js/api.js';
import { renderFolioDiscover } from '../js/views/folio-discover.js';

const sources = ['west', 'east'].map(server_id => ({
  id:'mihon:' + server_id + ':102', server_id, enabled:true, name:'画册', ecosystem:'suwayomi_mihon',
}));
const entries = [
  { key:'a', title:'山下', authors:['空'] },
  { key:'b', title:'ＰＥＰＰＥＲ & Carrot', authors:['夏 山'] },
  { key:'c', title:'ＰＥＰＰＥＲ & Carrot', authors:['秋'] },
];

async function setup(t, result) {
  const element = () => ({
    value:'', focus(){}, select(){}, blur(){}, replaceChildren(){ this.innerHTML = ''; },
    insertAdjacentHTML(_, html){ this.innerHTML += html; },
  });
  const nodes = {}, local = {}, cards = entries.map((_, i) => ({ dataset:{ work:String(i) } }));
  const root = {
    querySelector: key => nodes[key] ??= element(),
    querySelectorAll: key => key.includes('[data-work]') ? cards : [nodes.form, nodes['.fd-pager']],
  };
  nodes['.fd-find'] = { querySelector:key => local[key] ??= element() };
  const calls = [], library = [], detail = [];
  t.mock.method(api, 'getSourceListings', async () => [{ id:'popular' }]);
  t.mock.method(api, 'getSourceFilters', async () => ({ filters:[{ id:'lang' }] }));
  t.mock.method(api, 'getSuwayomiLibrary', async (id, params) => {
    library.push([id, params]); return { total:0, entries:[] };
  });
  t.mock.method(api, 'browseSource', async (id, params, {signal}) => {
    calls.push({ id, params, signal });
    if (params.query) return result(params.query);
    return { entries, has_next_page:true };
  });
  let apply;
  await renderFolioDiscover({ firstElementChild:root }, {
    sources:() => sources,
    servers:() => sources.map(s => ({ id:s.server_id, name:'书室' })),
    detail:(...args) => detail.push(args),
    filters:(_, draft, submit) => { apply = submit; },
  });
  const click = dataset => root.onclick({ target:{ closest:() => ({dataset}) } });
  const action = fd => click({fd});
  const search = async q => {
    nodes.input.value = q;
    nodes.form.onsubmit({ preventDefault(){} });
    await tick();
  };
  const filter = async draft => { action('filters'); apply(draft); await tick(); };
  await click({source:'1'});
  return { nodes, local, cards, calls, library, detail, action, click, search, filter };
}

test('来源拒绝检索：按原页标题和作者就地查找，同名保留两键，完成后恢复筛选和页码', async t => {
  const { nodes, local, cards, calls, library, detail, action, click, search, filter } =
    await setup(t, () => { throw Error('No search'); });
  await filter({lang:'zh'});
  await action('next');
  assert.match(nodes['.fd-books'].innerHTML, /<small>夏 山<\/small>/);
  assert.match(nodes['.fd-books'].innerHTML, /<small>秋<\/small>/);
  await search('pepper & CARROT');
  assert.match(nodes['.fd-status'].textContent,/来源搜索失败/);
  assert.match(nodes['.fd-options'].innerHTML,/回到第 2 页查找/);
  assert.match(nodes['.fd-options'].innerHTML,/书室 · 2/);
  assert.equal(nodes['.fd-books'].hidden,true);
  await action('find-page');
  assert.equal(local.input.value,'pepper & CARROT');
  assert.deepEqual(cards.map(c=>c.hidden),[true,false,false]);
  assert.equal(nodes['.fd-pager'].hidden,true);
  await click({work:'2'});
  assert.equal(detail[0][0],sources[1].id);
  assert.equal(detail[0][1].key,'c');
  local.input.value='夏山'; local.input.oninput();
  assert.deepEqual(cards.map(c=>c.hidden),[true,false,true]);
  local.input.value='冬'; local.form.onsubmit({preventDefault(){}});
  assert.match(local['[role=status]'].textContent,/本页没有/);
  local.input.value=''; local.input.oninput();
  assert.deepEqual(cards.map(c=>c.hidden),[false,false,false]);
  local.button.onclick();
  assert.equal(nodes.input.value,'');
  assert.equal(nodes['.fd-pager'].hidden,false);
  assert.equal(calls.length,4);
  assert.equal(library.length,0);
  await action('next');
  assert.deepEqual(calls.at(-1).params,{ query:null, listing_id:'popular', filters:{lang:'zh'}, page:3 });
});

test('在途搜索可切回本页；迟到结果、切源和新的筛选不能借用旧页', async t => {
  const slow = Promise.withResolvers();
  const { action, click, search, filter, calls, nodes, local } = await setup(t, q => {
    if (q === '慢') return slow.promise;
    throw Error('no');
  });
  await search('慢');
  await action('find-page');
  assert.equal(calls.at(-1).signal.aborted,true);
  slow.resolve({ entries:[{key:'old',title:'迟到'}] });
  await tick();
  assert.doesNotMatch(nodes['.fd-books'].innerHTML,/迟到/);
  local.input.onkeydown({key:'Escape',isComposing:true});
  assert.equal(nodes['.fd-find'].hidden,false);
  local.input.onkeydown({key:'Escape',preventDefault(){}});
  assert.equal(nodes['.fd-find'].hidden,true);
  await search('拒绝');
  await filter({lang:'en'});
  assert.doesNotMatch(nodes['.fd-options'].innerHTML,/find-page/);
  await action('back');
  await click({source:'0'});
  assert.equal(calls.at(-1).id,sources[0].id);
  assert.equal(calls.at(-1).params.query,null);
  assert.deepEqual(calls.at(-1).params.filters,{});
});

test('只有主动点选同服收藏才发送当前可见词；空结果不冒充来源搜索成功', async t => {
  const { search, action, nodes, library } = await setup(t, () => { throw Error('private'); });
  await search('原词');
  assert.deepEqual(library,[]);
  nodes.input.value='现在的词';
  await action('find-shelf');
  assert.deepEqual(library,[['east',{q:'现在的词',after:null}]]);
  assert.equal(nodes.input.value,'现在的词');
  assert.match(nodes['[role=status]'].textContent,/没有匹配的收藏/);
});

test('成功空搜明确零命中，旧页只在主动查找后可见，不伪造故障', async t => {
  const { search, nodes } = await setup(t, () => ({entries:[]}));
  await search('不存在');
  assert.match(nodes['.fd-options'].innerHTML,/回到第 1 页查找/);
  assert.match(nodes['.fd-status'].textContent,/来源搜索没有找到作品/);
  assert.doesNotMatch(nodes['.fd-status'].textContent,/失败|不支持/);
  assert.equal(nodes['.fd-books'].hidden,true);
});
