import test from 'node:test';
import assert from 'node:assert/strict';
import {offlineChapters,findLocalPages,offlineManifest} from '../js/views/folio-offline.js';
const book=(id,chapter,source='a')=>({id,page_count:2,chapter_link:{book_id:id,
  metadata:{source_id:source,manga_id:'story',chapter_id:'c'+chapter,chapter_number:chapter}}});
const manifest={book_id:'b',page_count:2,pages:[0,1].map(index=>({index,url:'/api/reader/page/b/'+index}))};
test('同书异源、回收站、私密章节、空文件不代替当前章，保留小数话',()=>{
  const rows=offlineChapters([book('b',3),book('hide',1),book('x',3,'c'),book('p',2.5),
    {...book('trash',4),removed:true},{...book('empty',2),page_count:0}],new Set(['hide']),'a','story');
  assert.deepEqual(rows.map(r=>r.key),['c2.5','c3']);
  assert(offlineManifest(rows[1],manifest).offline);
  assert.equal(offlineManifest(rows[0],manifest),null);
  assert.equal(offlineManifest(rows[1],{...manifest,pages:manifest.pages.slice(1)}),null);
});
test('读取期间转为私密也不会开启本地副本',async()=>{
  const privateIds=new Set();
  const client={getLibrary:async()=>({books:[book('b',2)]}),getReaderPages:async()=>{
    privateIds.add('b');return manifest;
  }};
  assert.equal(await findLocalPages(client,()=>privateIds,'a','story','c2'),null);
});


test('相同字节合并为一册仍按不同章节键离线读取，缺失或私密书不得暴露',async()=>{
  const tasks=[1,2,2].map(i=>({source_id:'a',manga_key:'story',chapter_key:'c'+i,
    status:'completed',book_id:'b',total_pages:2,completed_pages:2}));
  const api={getLibrary:async()=>({books:[book('b',1)]}),getDownloads:async()=>({tasks}),
    getReaderPages:async()=>manifest};
  const {localEditions}=await import('../js/views/folio-offline.js');
  assert.equal((await localEditions(api)).length,2);
  for(const key of ['c1','c2']){
    assert((await findLocalPages(api,()=>new Set(),'a','story',key)).offline);
    assert.equal(await findLocalPages(api,()=>new Set(['b']),'a','story',key),null);
  }
  api.getLibrary=async()=>({books:[]});
  assert.equal(await findLocalPages(api,()=>new Set(),'a','story','c2'),null);
});

test('同号卷与章不能互相吞掉',async()=>{
  const {chapterCaption}=await import('../js/views/folio-offline.js');
  assert.equal(chapterCaption('第2卷 终章',2,2),'第 2 话 · 第2卷 终章');
  assert.equal(chapterCaption('Vol. 2 Chapter 2',2,2),'Vol. 2 Chapter 2');
  assert.equal(chapterCaption('卷 2 · 第 1 话',1,2),'卷 2 · 第 1 话');
});
