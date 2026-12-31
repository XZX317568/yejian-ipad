import test from 'node:test';
import assert from 'node:assert/strict';
import {canPack,packRoute,packSizes,packEndpoints,packInventory,packRequest,enqueuePack,verifyPack} from '../js/views/reader-pack.js';

const chapters=Array.from({length:16},(_,i)=>({key:'k'+i,title:'夜渡 '+i,
  chapter_number:i===2?2.5:i,volume_number:2,scanlator:'白帆'}));
const reader={sourceId:'S',mangaKey:'M',chapterKey:'k2',chapterIndex:2,chapters,title:'海灯纪事',online:true};
const route=packRoute(reader);
const task=(k,status,source='S')=>({id:'t'+k,source_id:source,manga_key:'M',chapter_key:'k'+k,status});
const binding=(k,id='vol')=>({book_id:id,metadata:{source_id:'S',manga_id:'M',chapter_id:'k'+k}});
const book={id:'vol',page_count:2,chapter_link:binding(2),chapter_aliases:[binding(2),binding(3)]};
const visible=()=>new Set();
const {signal}=new AbortController();
function stub({tasks=[],books=[],group,work='S::M'}={}){
  return {
    async getLibrary(){return {books};},
    async getDownloads(){return {tasks};},
    async getOnlineWorkState(){return {work_key:work,reading_group:group};},
    async getReaderPages(id){
      return {book_id:id,page_count:2,pages:[0,1].map(index=>({index,url:'/api/reader/page/'+id+'/'+index}))};
    },
  };
}
const inspect=(api,hidden=visible)=>packInventory(api,hidden,reader,route,signal);

test('备读从当前话起，按真实目录顺序而非整数话号或全局索引',()=>{
  assert.equal(route[0].chapter_number,2.5);
  assert.equal(route.length,12);
  assert.deepEqual(packSizes(route.length),[1,3,6,12]);
  assert.deepEqual(packSizes(5),[1,3,5]);
  assert.deepEqual(packSizes(4),[1,2,3,4]);
  assert.deepEqual(packSizes(3),[1,2,3]);
  assert.deepEqual(packSizes(2),[1,2]);
  assert.deepEqual(packSizes(1),[1]);
  assert.deepEqual(packRoute({...reader,chapterIndex:0}).map(ch=>ch.key),['k2']);
  assert.deepEqual(packRoute({...reader,chapters:[...chapters.slice(0,4),chapters[2],chapters[7]]}),chapters.slice(2,4));
  assert.equal(canPack(reader,false),true);
  for(const opts of [{privateReading:true},{migrationId:'b'},{offlineOnly:true},{online:false},{chapterKey:''}]){
    assert.equal(canPack({...reader,...opts},false),false);
  }
  assert.equal(canPack(reader,true),false);
});

test('同号与小数分篇均按真实章节顺序截止，后一个未选条目不入队',async()=>{
  for(const numbers of [[2,2],[2.1,2.2]]){
    const halves=route.map((ch,i)=>({...ch,chapter_number:numbers[i]??i+1,title:['前篇','后篇'][i]||ch.title}));
    const options=packEndpoints(halves);
    assert.equal(options.length,12);
    assert.match(options[1],/^共 2 话.*后篇.*白帆/);
    const rows=await packInventory(stub(),visible,reader,halves,signal);
    for(const count of [1,2,4,7,11,12]){
      const payload=packRequest(reader,rows.slice(0,count));
      assert.deepEqual(payload.chapters.map(ch=>ch.chapter_key),halves.slice(0,count).map(ch=>ch.key));
    }
  }
});

test('同卷别名、队列和故障分开；仅将确实缺少的章节交给同来源，拒绝错源应答',async()=>{
  const api=stub({books:[book],tasks:[task(2,'paused'),task(4,'queued'),task(5,'downloading'),
    task(6,'paused'),task(7,'failed'),task(8,'completed'),task(9,'downloading','other')]});
  const rows=(await inspect(api)).slice(0,8);
  assert.deepEqual(rows.map(r=>r.status),['ready','ready','queued','downloading','paused','failed','missing','missing']);
  let calls=0;
  api.enqueueDownload=async ({chapters})=>{
    calls++;
    assert.deepEqual(chapters.map(c=>c.chapter_key),['k8','k9']);
    assert(chapters.every(c=>c.source_id==='S'&&c.manga_key==='M'&&c.volume_number===2));
    return {tasks:[task(8,'queued'),task(8,'queued'),task(9,'queued','other')]};
  };
  assert.equal(await enqueuePack(api,reader,rows,signal),1);
  assert.equal(await enqueuePack(api,reader,rows.slice(0,6),signal),0);
  assert.equal(calls,1);
});

test('隐藏、无效副本及过期译组不能算备好，阅读中隐私变动也要复核',async()=>{
  assert.equal((await inspect(stub({books:[{...book,offline_available:false}]})))[0].status,'missing');
  const api=stub({books:[book]});
  const rows=await inspect(api);
  assert.equal((await inspect(api,()=>new Set(['vol'])))[0].status,'missing');
  await assert.rejects(inspect(api,()=>new Set(['online::S::M'])));
  await assert.rejects(inspect(stub({work:'other::M'})));
  await assert.rejects(verifyPack(api,()=>new Set(['vol']),reader,rows.slice(0,2),signal));
  for(const group of [{name:'灯塔',chapter_keys:['k2']},{name:'白帆',chapter_keys:['k3']}]){
    assert.equal((await inspect(stub({group,books:[book]})))[0].status,'changed');
  }
});

test('新话未曾进过详情也能备读；更正过译组或旧快照不能放行',async()=>{
  const api=stub();
  const group={name:'白帆',chapter_keys:['k3','k4']};
  const follow={revision:7,known_keys:['k2','k3'],group:{name:group.name,keys:['k2'],current:true}};
  api.getOnlineWorkState=async(s,m,opts)=>{
    assert.equal(opts.fromUpdates,true);
    return {work_key:'S::M',reading_group:group,follow};
  };
  const statuses=async()=> (await inspect(api)).slice(0,3).map(r=>r.status);
  assert.deepEqual(await statuses(),['missing','changed','missing']);
  follow.group.current=false;
  assert.deepEqual(await statuses(),['changed','missing','missing']);
  follow.group.current=true;
  follow.group.name='灯塔';
  assert.equal((await statuses())[0],'changed');
});

test('切到离线前逐卷核对页表，复用同一卷不能抹掉独立话键',async()=>{
  const api=stub({books:[book]});
  const rows=await inspect(api);
  let checks=0;
  const read=api.getReaderPages;
  api.getReaderPages=id=>{checks++;return read(id);};
  const confirmed=await verifyPack(api,visible,reader,rows.slice(0,2),signal);
  assert.deepEqual(confirmed.map(ch=>ch.key),['k2','k3']);
  assert.equal(checks,1);
  await assert.rejects(verifyPack(api,visible,reader,rows.slice(0,3),signal));
  api.getReaderPages=()=>read('different');
  await assert.rejects(verifyPack(api,visible,reader,rows.slice(0,2),signal));
  await assert.rejects(verifyPack(api,visible,reader,rows.slice(0,1),AbortSignal.abort()));
});
