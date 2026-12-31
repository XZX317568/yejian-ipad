import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canSeekEdition, checkRescue, rescueHits, rescueScope,
} from '../js/views/reader-rescue.js';

const book = {online:true,sourceId:'home',mangaKey:'old',title:'海港来信',author:'桑野 / 雾羽',
  sourceManga:{key:'old',title:'海港来信',aliases:['Letters'],authors:[]}};
const enabled = [{id:'home',lang:'zh-cn'},{id:'other',lang:'zh-Hans',name:'潮汐书局'}];
const item = (key, title='海港来信', authors=['雾羽']) =>
  ({source_id:'other',manga:{key,title,authors}});
const {original,others}=rescueScope(book,enabled);
const candidates = (entries,linked=[]) =>
  rescueHits(original,others,[{id:'other',entries}],linked);

test('普通在线书可从零备选找版本，离线、迁入、无痕和没有标题不开放',()=>{
  assert.equal(canSeekEdition(book,false),true);
  for(const opts of [{online:false},{offlineOnly:true},{privateReading:true},{migrationId:'old'},
    {title:' '},{title:'阅读器'},{mangaKey:''},{sourceId:''}]) {
    assert.equal(canSeekEdition({...book,...opts},false),false);
  }
  assert.equal(canSeekEdition(book,true),false);
});

test('限定来源范围，剔除原源、重复、停用和冲突语种；不因重名服务器混用键',()=>{
  const all=[...enabled,...enabled,{id:'off',enabled:false},{id:'ja',lang:'jp'},
    {id:'tw',lang:'zh-TW'},{id:'more',name:'潮汐书局',lang:'multi'}];
  assert.deepEqual(rescueScope(book,all).others.map(s=>s.id),['other','more']);
  const forged={...item('other'),source_id:'more'};
  assert.deepEqual(candidates([forged]),[]);
  assert.deepEqual(rescueHits(original,others,[{id:'off',entries:[item('x')]}],[]),[]);
  assert.deepEqual(candidates([item('x'),item('x'),item('already')],[item('already')])
    .map(({hit})=>hit.manga.key),['x']);
});

test('只保留作者一致的别名；弱证据只保留同名候选，排除异作和番外',()=>{
  const hits=candidates([
    item('alias','Letters'),item('same','《海港来信》'),item('other','海港来信',['雨']),
    item('extra','海港来信 番外'),item('vol','海港来信 2'),item('weak','海港来信',['未知']),
    item('weakAlias','Letters',[]),
  ]);
  assert.deepEqual(hits.map(({hit,match})=>[hit.manga.key,match]),[
    ['alias','author'],['same','author'],['weak','title'],
  ]);
  assert.deepEqual(original.manga.authors,['桑野','雾羽']);
  assert.deepEqual(book.sourceManga.authors,[]);
});

test('同名来源即使仅勾选一个也保留区分标识，不污染关联用的原名',()=>{
  const {original,others}=rescueScope(book,[...enabled,{id:'west',name:'潮汐书局'}]);
  const [entry]=rescueHits(original,[others[0]],[{id:'other',entries:[item('K')]}],[]);
  assert.equal(entry.displayName,'潮汐书局 · other');
  assert.equal(others[1].displayName,'潮汐书局 · west');
  assert.equal(entry.hit.source_name,'潮汐书局');
});

test('点选时二次核对：详情不能切书、改作者或覆盖失败前的身份',async()=>{
  const hit=item('new');
  const lookup=(change,initial=hit)=>checkRescue({
    async getSourceManga(source,key,{signal,silent}){
      assert.equal(source,'other');assert.equal(key,'new');assert.ok(silent && !signal.aborted);
      return {manga:{...initial.manga,...change}};
    },
  },original,initial,new AbortController().signal);
  for(const change of [{key:'hijack'},{title:'海港来信 番外'},{authors:['雨']},{title:''}]){
    await assert.rejects(lookup(change),/不符|不一致/);
  }
  await assert.rejects(lookup({authors:['雨']},item('new','海港来信',[])),/不一致/);
  const result=await lookup({authors:[],viewer:'rtl'});
  assert.deepEqual(result.manga.authors,['雾羽']);
  assert.equal(result.manga.viewer,'rtl');
  assert.equal(hit.manga.viewer,undefined);
});
