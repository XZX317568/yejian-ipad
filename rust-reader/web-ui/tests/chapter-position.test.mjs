import assert from 'node:assert/strict';
import test from 'node:test';
import { savedChapterPosition } from '../js/views/reader-failover.js';
import { resolveOnlineResumeTarget } from '../js/views/online-shelf.js';
import { openDownloaded } from '../js/views/folio-downloaded.js';
import { onlineTarget } from '../js/views/update-target.js';

const row = (key, fraction) => ({work_key:'S::M',chapter_key:key,current_page:2,page_count:5,
  completed:false,explicitly_unread:false,updated_at:10,
  ...(fraction === undefined ? {} : {page_fraction:fraction})});
const work = {work_key:'S::M',source_id:'S',manga_key:'M',title:'合成作品',in_library:true,
  total_chapters:3,last_chapter_key:'two-lower',last_page:2,last_page_count:5,last_page_fraction:0.625};
const state = () => ({work_key:'S::M',work:{...work},chapters:{
  one:{...row('one'),completed:true},'two-upper':row('two-upper',0.375),'two-lower':row('two-lower',0.625)}});
const chapters = [{key:'one',chapter_number:1},{key:'two-upper',chapter_number:2,title:'上篇'},
  {key:'two-lower',chapter_number:2,title:'下篇'}];

test('逐话比例优先，分篇同页不借最近话；无锚点也保留 37.5%',()=>{
  const s=state();
  assert.deepEqual(savedChapterPosition(s,'S','M','two-upper'),{page:2,count:5,fraction:0.375,visualAnchor:undefined});
  assert.equal(savedChapterPosition(s,'S','M','two-lower',true).fraction,0.625);
  s.chapters['two-lower'].page_fraction=0;
  assert.equal(savedChapterPosition(s,'S','M','two-lower').fraction,0);
});

test('旧记录只能同一话且页号、已知页数匹配时用最近值，不猜旧进度',()=>{
  const s=state(); delete s.chapters['two-upper'].page_fraction; delete s.chapters['two-lower'].page_fraction;
  assert.equal(savedChapterPosition(s,'S','M','two-upper').fraction,0);
  assert.equal(savedChapterPosition(s,'S','M','two-lower').fraction,0.625);
  s.work.last_page=3;
  assert.equal(savedChapterPosition(s,'S','M','two-lower').fraction,0);
  s.work.last_page=2; s.work.last_page_count=6;
  assert.equal(savedChapterPosition(s,'S','M','two-lower').fraction,0);
  delete s.work.last_page_count; // Old clients/records without count keep their original contract.
  assert.equal(savedChapterPosition(s,'S','M','two-lower').fraction,0.625);
});

test('未读/已完成回首页，来源、作品、原章节键不符拒绝，异常比例不兜回最近值',()=>{
  const s=state();
  for (const flag of ['completed','explicitly_unread']) {
    const marked=structuredClone(s); marked.chapters['two-upper'][flag]=true;
    assert.deepEqual(savedChapterPosition(marked,'S','M','two-upper'),{page:0,count:0,fraction:0});
  }
  for(const mutate of [s=>s.work.source_id='T',s=>s.work.manga_key='N',
    s=>s.chapters['two-upper'].chapter_key='two-lower',s=>s.chapters['two-upper'].work_key='T::M']) {
    const bad=structuredClone(s); mutate(bad);
    assert.throws(()=>savedChapterPosition(bad,'S','M','two-upper'),/核对/);
  }
  for(const fraction of [-1,2,NaN,Infinity,'0.375']) {
    const bad=structuredClone(s); bad.chapters['two-lower'].page_fraction=fraction;
    assert.equal(savedChapterPosition(bad,'S','M','two-lower').fraction,0);
  }
});

test('续读已完成前话的下一条半读话也恢复本话比例，译组投影不带别组的值',()=>{
  const s=state(); s.work.last_chapter_key='one';
  const next=resolveOnlineResumeTarget(chapters,s.work,s.chapters);
  assert.equal(next.chapter.key,'two-upper'); assert.equal(next.startPage,2); assert.equal(next.pageFraction,0.375);
  const projected={...s.work,last_chapter_key:'two-upper',last_page:0,last_page_fraction:0,last_page_count:0};
  assert.equal(resolveOnlineResumeTarget(chapters,projected,s.chapters).pageFraction,0.375);
  s.chapters['two-upper'].page_fraction=0;
  assert.equal(resolveOnlineResumeTarget(chapters,projected,s.chapters).pageFraction,0);
});

test('下载入口按本话恢复，不拿同一归档别名的下篇进度',async()=>{
  const s=state(), calls=[];
  const book={id:'synthetic-cbz',page_count:5,chapter_aliases:[],chapter_link:{book_id:'synthetic-cbz',metadata:{
    source_id:'S',manga_id:'M',chapter_id:'two-upper',chapter_number:2,chapter_title:'上篇'}}};
  await openDownloaded({api:{getLibrary:async()=>({books:[book]}),getOnlineWorkState:async()=>s},
    hidden:()=>new Set(),owner:{id:'online::S::M',title:'合成作品'},item:{source:'S',manga:'M',key:'two-upper',book},
    actions:{openReader:p=>calls.push(p)},signal:new AbortController().signal});
  assert.equal(calls[0].pageFraction,0.375); assert.equal(calls[0].startPage,2); assert.equal(calls[0].offlineOnly,true);
});

test('追更按既有选话规则选择上篇，恢复其比例而非最近的其他译组值',()=>{
  const s=state(); s.work.last_chapter_key='other-group';
  s.chapters['two-lower'].completed=true;
  s.follow={known_keys:chapters.map(c=>c.key),latest_key:'two-lower',revision:1};
  const card={source_id:'S',manga_key:'M',work_key:'S::M'};
  const next=onlineTarget(card,s,{source_id:'S',manga_key:'M',chapters});
  assert.equal(next.chapterKey,'two-upper'); assert.equal(next.pageFraction,0.375);
});
