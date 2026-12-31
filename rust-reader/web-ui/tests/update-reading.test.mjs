import test from 'node:test';
import assert from 'node:assert/strict';
import {localTarget, onlineTarget} from '../js/views/update-target.js';
import {prepareUpdate} from '../js/views/update-reading.js';

const identity={source_id:'s',manga_key:'m'};
const id='s::m';
const card={...identity,work_key:id,reading_group:{name:'A'}};
const rows=['31','30','21','20','11','10'].map(key=>({
  key,scanlator:key[1]==='0'?'A':'B',chapter_number:Number(key[0]),title:'同名',
}));
const directory={...identity,chapters:rows};
const entry=(chapter_key,extras={})=>({work_key:id,chapter_key,current_page:1,page_count:3,
  updated_at:10,completed:false,...extras});
function snapshot() {
  return {work_key:id,work:{...identity,work_key:id,title:'书',in_library:true,total_chapters:6,
    last_chapter_key:'11',last_page:2,last_page_fraction:0.75,last_page_count:4},
    chapters:{'11':entry('11',{updated_at:20,current_page:2,page_count:4,visual_anchor:'B'})},
    reading_group:{name:'A',chapter_keys:['10','20','30']},
    follow:{known_keys:rows.map(c=>c.key),latest_key:'31',revision:7,
      group:{name:'A',keys:['30','20','10'],latest_key:'30',current:true}}};
}
const download=key=>({id:'book'+key,page_count:3,offline_available:true,
  chapter_link:{book_id:'book'+key,metadata:{source_id:'s',manga_id:'m',chapter_id:key,
    chapter_number:Number(key[0]),chapter_title:'同名'}}});
const local=(state,keys=['10','20','30'],hidden=new Set())=>localTarget(card,state,keys.map(download),hidden);

test('正序和倒序都从首个未读开始；同名、最新和另一译组均不能覆盖身份',()=>{
  for(const ascending of [false,true]) {
    const state=snapshot();
    const list=ascending?[...rows].reverse():rows;
    state.follow.known_keys=list.map(c=>c.key);
    for(const opts of [local(state),onlineTarget(card,state,{...directory,chapters:list})]) {
      assert.deepEqual(opts.chapters.map(c=>c.key),['10','20','30']);
      assert.equal(opts.chapterKey,'10');
      assert.equal(opts.startPage,0);
      assert.equal(opts.pageFraction,0);
      assert.equal(opts.visualAnchor,undefined);
      assert.deepEqual(opts.knownChapterKeys,[]);
      assert.deepEqual(opts.backupCandidates,[]);
    }
    state.chapters['10']=entry('10',{completed:true});
    assert.equal(local(state).chapterKey,'20');
  }
});

test('异组进度更新时仍续读本组最近半读；明确标未读则不沿用画面与页码',()=>{
  const state=snapshot();
  state.chapters['20']=entry('20',{visual_anchor:'night'});
  state.chapters['30']=entry('30',{updated_at:5});
  const a=onlineTarget(card,state,directory);
  assert.deepEqual([a.chapterKey,a.startPage,a.pageFraction,a.visualAnchor],['20',1,0,'night']);
  state.work.last_chapter_key='20';
  state.work.last_page=1;
  assert.equal(local(state).pageFraction,0); // Same page but different known count is not a position match.
  state.work.last_page_count=3;
  assert.equal(local(state).pageFraction,0.75);
  state.chapters['10']=entry('10',{completed:true});
  state.chapters['30'].completed=true;
  state.chapters['20'].explicitly_unread=true;
  const b=local(state);
  assert.deepEqual([b.chapterKey,b.startPage,b.expectedPageCount,b.pageFraction,b.visualAnchor],['20',0,0,0,undefined]);
  state.chapters['20']=entry('20',{completed:true});
  assert.throws(()=>local(state),/已经读完/);
  assert.throws(()=>onlineTarget(card,state,directory),/已经读完/);
});

test('无选组时用完整追更清单；范围之外的新话不混入阅读器',()=>{
  const state=snapshot();
  state.follow.group=null;
  state.reading_group=null;
  const opts=onlineTarget({...card,reading_group:null},state,{...directory,chapters:[{key:'new'},...rows]});
  assert.equal(opts.chapterKey,'11');
  assert.equal(opts.chapters.length,6);
  assert.equal(opts.visualAnchor,'B');
});

test('目录截断、重复键、其他作品、移架、译组改名或章节转组均不打开',()=>{
  for(const mutate of [
    s=>{s.follow.known_keys.pop();},s=>{s.follow.known_keys[0]='30';},
    s=>{s.work.in_library=false;},s=>{s.work.source_id='other';},
    s=>{s.reading_group.name='B';},s=>{s.follow.group.keys=['20','20'];},
    s=>{s.chapters['10']=entry('10',{work_key:'s::else'});},
    s=>{s.follow=null;},s=>{s.work_key='x';},
  ]) {
    const state=snapshot(); mutate(state);
    assert.throws(()=>onlineTarget(card,state,directory),/范围/);
    assert.throws(()=>local(state),/范围/);
  }
  for(const dir of [
    {...directory,manga_key:'m2'}, {...directory,chapters:rows.slice(1)},
    {...directory,chapters:rows.concat(rows[1])},
    {...directory,chapters:rows.map(c=>c.key==='10'?{...c,scanlator:'B'}:c)},
    {...directory,chapters:rows.map(c=>c.key==='10'?{...c,localBookId:'fake'}:c)},
  ]) assert.throws(()=>onlineTarget(card,snapshot(),dir),/范围/);
});

test('只认目标下载与连续相邻话：缺口、私密、回收站、页数不足均不跳读',()=>{
  const state=snapshot();
  assert.deepEqual(local(state,['10','30']).chapters.map(c=>c.key),['10']);
  assert.equal(local(state,['11','20','30']),null);
  assert.equal(local(state,['10'],new Set(['book10'])),null);
  for(const flags of [{offline_private:true},{offline_available:false},{removed:true},{deleted_at:1}]) {
    assert.equal(localTarget(card,state,[{...download('10'),...flags}],new Set()),null);
  }
  state.chapters['20']=entry('20',{page_count:4});
  assert.throws(()=>local(state),/页数/);
});

test('新发布范围可补上未曾浏览的新话，但选择版本失效或旧缓存不能覆盖更正过的下载提示',()=>{
  const state=snapshot();
  state.chapters['10']=entry('10',{completed:true});
  state.chapters['20']=entry('20',{completed:true});
  state.reading_group.chapter_keys=['10','20'];
  assert.equal(local(state).localBookId,'book30');
  state.follow.group.current=false;
  assert.equal(local(state),null);
  delete state.follow.group.current;
  assert.equal(local(state),null);
});

test('最新话位于中间时不可用零散下载猜方向，明确半读仍可就地打开',()=>{
  const state=snapshot();
  state.follow.group.latest_key='20';
  assert.equal(local(state),null);
  state.chapters['20']=entry('20');
  assert.deepEqual(local(state).chapters.map(c=>c.key),['20']);
});

function setup() {
  const state=snapshot(),controller=new AbortController(),ids=new Set(),calls=[];
  const result={...identity,chapter_key:'10',pages:[{url:'1'},{url:'2'},{url:'3'}]};
  const api={
    getOnlineWorkState:async(s,m,o)=>{
      assert.equal(o.fromUpdates,true);
      return structuredClone(state);
    },
    getLibrary:async()=>({books:[]}),
    getSourceChapters:async(s,m,o)=>{calls.push('directory');assert.equal(o.fromUpdates,true);return directory;},
    getSourcePages:async(s,m,key)=>{calls.push(key);return result;},
  };
  const run=()=>prepareUpdate(card,{api,signal:controller.signal,hidden:()=>ids});
  return {run,api,state,result,controller,ids,calls};
}

test('直读下载不请求来源；已隐藏作品不发起线上请求',async()=>{
  const f=setup();
  f.api.getLibrary=async()=>({books:[download('10')]});
  assert.equal((await f.run()).offlineOnly,true);
  f.ids.add('online::'+id);
  await assert.rejects(f.run(),/移出追更/);
  assert.deepEqual(f.calls,[]);
});

test('取页前拦截译组 A→B→A；页表返回前进度、选择、隐私或取消均能废弃结果',async()=>{
  const first=setup();
  first.api.getSourceChapters=async()=>{first.state.follow.revision+=2;return directory;};
  await assert.rejects(first.run(),/范围/);
  assert.deepEqual(first.calls,[]);
  for(const change of [
    f=>{f.state.chapters['10']=entry('10');},
    f=>{f.state.follow.revision+=2;},
    f=>{f.state.follow=null;},
    f=>f.ids.add('online::'+id),
    f=>f.controller.abort(),
  ]) {
    const f=setup();
    let release,entered;
    const waiting=new Promise(done=>{entered=done;});
    f.api.getSourcePages=()=>new Promise(done=>{release=done;entered();});
    const pending=f.run();
    await waiting;
    change(f); release(f.result);
    await assert.rejects(pending,/范围|移出|取消/);
  }
});

test('确认页使用阅读器的取消信号，再核对原译组版本、私密与页码，不重取来源',async()=>{
  for (const local of [true,false]) {
    for (const edit of [f=>f.state.follow.revision+=2, f=>f.ids.add('online::'+id),
      f=>f.state.chapters['10']=entry('10'), f=>f.state.work.in_library=false]) {
      const f=setup();
      if (local) f.api.getLibrary=async()=>({books:[download('10')]});
      const next=await f.run();
      f.controller.abort(); // Retiring the feed ticket must not reject a valid preview.
      const reader=new AbortController();
      await next.verifyUpdate(reader.signal);
      edit(f);
      await assert.rejects(next.verifyUpdate(reader.signal),/范围|移出/);
      assert.deepEqual(f.calls,local?[]:['directory','10']);
    }
  }
});

test('线上页表核对三元组、目标图、整话页数；正常结果只请求一次目录和页表',async()=>{
  for (const invalid of [{source_id:'other'},{manga_key:'x'},{chapter_key:'11'},
    {pages:[{url:' '},{url:'next'}]},{pages:[{url:'1'}]}]) {
    const f=setup();
    f.state.chapters['10']=entry('10',{current_page:0});
    Object.assign(f.result,invalid);
    await assert.rejects(f.run(),/无法读取|页数/);
  }
  const ok=setup();
  assert.equal((await ok.run()).onlinePages.length,3);
  assert.deepEqual(ok.calls,['directory','10']);
});
