import test from 'node:test';
import assert from 'node:assert/strict';
import { searchWorks, groupEditions } from '../js/views/folio-search.js';

const item = (id, title='星海', author='雨', lang='zh', score=20) => ({
  source_id: id, lang, score, manga: { key: id + '1', title, authors: [author] },
});
test('分组保留同名异作、语言、番外和身份不明项；精确作者和别名允许合并', () => {
  const a = item('a');
  a.manga.aliases = ['Starsea'];
  const items = [a, item('b','《星海》','雨','zh',80), item('c','星海','雪'),
    item('d','星海','雨','ja'), item('e','星海 番外'), item('f','星海','未知'),
    item('g','Starsea'), a];
  const groups = groupEditions(items);
  assert.equal(groups.length,5);
  assert.deepEqual(groups.find(g => g.candidates.length > 1).candidates.map(x=>x.source_id), ['b','a','g']);
});
test('慢源不挡快源，故障只计本源，同一请求不重复搜索，禁用源不发出', async () => {
  const snapshots = [], calls = [];
  let release;
  const slow = new Promise(r => { release=r; });
  const client = {async globalSearch({source_ids:[id]}) {
    calls.push(id);
    if (id === 'a') await slow;
    if (id === 'bad') throw Error('offline');
    return {results:[{source_id:id,entries:[item(id).manga]}]};
  }};
  const p = searchWorks({query:' 星海 ',sources:[{id:'a'},{id:'b'},{id:'bad'},{id:'b'},{id:'off',enabled:false}],
    client,onUpdate:x=>snapshots.push(x)});
  await new Promise(r=>setTimeout(r,0));
  assert.equal(snapshots.at(-1).groups[0].candidates[0].source_id,'b');
  release(); await p;
  const last=snapshots.at(-1);
  assert.deepEqual([last.done,last.failed,last.total,last.groups[0].candidates.length],[3,1,3,2]);
  assert.equal(calls.length,3);
});
test('取消搜索后不发送过期回调', async () => {
  const c=new AbortController(), snapshots=[];
  await searchWorks({query:'星海',sources:[{id:'a'}],signal:c.signal,
    client:{async globalSearch(){c.abort(); return {results:[]};}},
    onUpdate:x=>snapshots.push(x)});
  assert.ok(snapshots.every(x=>x.done===0));
});

test('共同别名不能覆盖实际标题中的卷号、番外和版本',()=>{
  for (const title of ['星海 番外','星海 第2卷','星海 第三部','星海（英文版）','星海 Special']) {
    const b=item('b',title);
    b.manga.aliases=['星海'];
    assert.equal(groupEditions([item('a'),b]).length,2,title);
  }
});
