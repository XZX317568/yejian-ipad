import assert from 'node:assert/strict';
import test from 'node:test';
import { openDownloaded,catalogTasks } from '../js/views/folio-downloaded.js';
import { withChapterAliases, offlineChapters, findLocalPages } from '../js/views/folio-offline.js';
import { resolveOnlineResumeTarget } from '../js/views/online-shelf.js';
import { createCatalog, createChapterQueue, taskIndex } from '../js/views/folio-chapter-catalog.js';

const source='a',manga='story';
const work={work_key:'a::story',source_id:source,manga_key:manga,title:'海',last_chapter_key:'one',last_page:3,last_page_fraction:0.41};
const owner={id:'online::a::story',title:'海',online_work:work};
const link=(chapter_id,chapter_number,volume_number=1,source_id=source)=>({
  book_id:'cbz',metadata:{source_id,manga_id:manga,chapter_id,chapter_number,volume_number,chapter_title:chapter_id}
});
const book={id:'cbz',page_count:7,offline_available:true,chapter_link:link('one',4),
  chapter_aliases:[link('extra',4.5),link('same',1,2),link('other',1,1,'b')]};
const item={source,manga,key:'extra',book,label:'extra'};
const state={work_key:work.work_key,work,chapters:{
  extra:{work_key:work.work_key,chapter_key:'extra',current_page:2,page_count:7,visual_anchor:'from-extra'},
}};
function params() {
  const calls=[], vault=new Set(), ctrl=new AbortController();
  return { item,owner,ctrl,calls,vault,signal:ctrl.signal,hidden:()=>vault,
    api:{getLibrary: async()=>({books:[book]}), getOnlineWorkState:async()=>state},
    actions:{openReader:options=>calls.push(options)} };
}

test('原生别名脱离队列后仍可读，按卷、话号排序，不把同文件的其他来源当成本版', async()=>{
  const options=params();
  await openDownloaded(options);
  const [opened]=options.calls;
  assert.equal(opened.offlineOnly,true);
  assert.equal(opened.online,true);
  assert.equal(opened.localBookId,'cbz');
  assert.deepEqual(opened.chapters.map(c=>c.key),['one','extra','same']);
  assert.equal(opened.chapterIndex,1);
  assert.equal(opened.startPage,2);
  assert.equal(opened.visualAnchor,'from-extra');
  assert.equal(opened.pageFraction,0);
  assert.deepEqual(opened.knownChapterKeys,[]);
  assert.deepEqual(opened.backupCandidates,[]);
  options.vault.add('cbz');
  assert.equal(opened.canInstall(),false);
  assert.equal(resolveOnlineResumeTarget(opened.chapters,{},{}).chapter.key,'one');
});

test('手动点下载时只连读所选组，明确点开的组外话不带其它话',async()=>{
  for (const [key, expected] of [['extra',['extra','same']], ['one',['one']]]) {
    const opts=params();
    opts.api.getOnlineWorkState=async()=>({...state,reading_group:{name:'A',chapter_keys:['extra','same']}});
    await openDownloaded({...opts,item:{...item,key}});
    const [opened]=opts.calls;
    assert.equal(opened.chapterKey,key);
    assert.deepEqual(opened.chapters.map(c=>c.key),expected);
    assert.equal(opened.chapterIndex,0);
    assert.equal(opened.startPage,key==='one'?3:2);
  }
});

test('离线复读显式未读或已读不继承锚点，跨话沿用独立位置',async()=>{
  for(const flag of ['explicitly_unread','completed']){
    const opts=params();
    opts.api.getOnlineWorkState=async()=>({...state,chapters:{extra:{...state.chapters.extra,[flag]:true}}});
    await openDownloaded(opts);
    assert.equal(opts.calls[0].startPage,0);
    assert.equal(opts.calls[0].visualAnchor,null);
  }
  const opts=params();
  await openDownloaded({...opts,item:{...item,key:'one'}});
  assert.equal(opts.calls[0].pageFraction,.41);
  assert.equal(opts.calls[0].startPage,3);
});

test('归档已移除、隐藏或状态身份不符时不落到别的话，迟到响应不得拉起',async()=>{
  for (const patch of [{removed:true},{deleted_at:1},{offline_available:false},{offline_private:true},{chapter_aliases:[]}]){
    const opts=params();
    opts.api.getLibrary=async()=>({books:[{...book,...patch}]});
    await assert.rejects(openDownloaded(opts),/已不可用/);
    assert.equal(opts.calls.length,0);
  }
  const wrong=params();
  wrong.api.getOnlineWorkState=async()=>({...state,work_key:'b::story'});
  await assert.rejects(openDownloaded(wrong),/阅读位置/);
  for(const event of ['hidden','abort']){
    const opts=params();
    opts.api.getOnlineWorkState=async()=>{if(event==='hidden')opts.vault.add(owner.id);else opts.ctrl.abort();return state};
    await openDownloaded(opts);
    assert.equal(opts.calls.length,0);
  }
});

test('下载状态基于可用原卷，不用完成日志代替媒体；隐藏或同键旧任务都不能补回',async()=>{
  const entries=[{source_id:source,manga_key:manga,chapter_key:'lost',status:'completed',book_id:book.id,total_pages:7,completed_pages:7},
    {source_id:source,manga_key:manga,chapter_key:'down',status:'downloading'}];
  const opts=params();
  opts.api.getDownloads=async()=>({tasks:entries});
  let projected=await catalogTasks(opts.api,opts.hidden,source,manga);
  assert.deepEqual([...taskIndex(projected,source,manga).keys()],['down','one','extra','same']);
  const expanded=withChapterAliases([book],entries);
  assert.equal(expanded.length,4);
  assert.equal(offlineChapters(expanded,new Set(['online::a::story']),source,manga).length,0);
  opts.vault.add('cbz');
  projected=await catalogTasks(opts.api,opts.hidden,source,manga);
  assert.deepEqual([...taskIndex(projected,source,manga).keys()],['down']);
  assert.equal(await findLocalPages(opts.api,opts.hidden,source,manga,'extra'),null);
});

test('下载前清单不可用时需重试；切换来源后终止尚未提交的批量任务',async()=>{
  let fresh=false,active=true;
  const calls=[];
  const queue=createChapterQueue({catalog:createCatalog(),source,manga,paint(){},notify(){},current:()=>active,
    requireInventory:true,fetchTasks:async()=>{if(!fresh)throw Error('offline');return [];},
    enqueue:async ch=>{calls.push(ch.key);active=false;return {status:'queued'}}});
  const selection=()=>[{key:'a'},{key:'b'}];
  await queue.submit(selection);
  assert.deepEqual(calls,[]);
  fresh=true;
  await queue.submit(selection);
  assert.deepEqual(calls,['a']);
});


test('缺失话与同名下载必须可通过话号区分，已含话号的标题不重复',async()=>{
  const { chapterCaption } = await import('../js/views/folio-offline.js');
  assert.equal(chapterCaption('夜渡',2,1),'卷 1 · 第 2 话 · 夜渡');
  assert.equal(chapterCaption('第3话 夜渡',3,null),'第3话 夜渡');
  assert.equal(chapterCaption('海 12',2,null),'第 2 话 · 海 12');
  assert.equal(chapterCaption('月光',2.5,null),'第 2.5 话 · 月光');
});
