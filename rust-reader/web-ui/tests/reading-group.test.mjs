import assert from 'node:assert/strict';
import test from 'node:test';
import {groupOptions, groupChoice, groupRows, groupWork} from '../js/views/reading-group.js';
import {nextUnread} from '../js/views/folio-chapter-catalog.js';
import {normalizeChaptersForReading, resolveOnlineResumeTarget} from '../js/views/online-shelf.js';
import {recoveryChain, findReplacement} from '../js/views/reader-failover.js';
import {workHtml} from '../js/views/folio-discover-detail.js';
import {createCatalog} from '../js/views/folio-chapter-catalog.js';

const chapter=(key,scanlator,chapter_number,volume_number=1) =>
  ({key,scanlator,chapter_number,volume_number,title:key});
const rows=[
  chapter('卷二','海',1,2), chapter('番外','海',1.5), chapter('联合','海 / 月',1.5),
  chapter('佚名',null,1), chapter('首译',' 海 ',1), chapter('再译','月',1),
];
const choice=groupChoice(rows,'海');
const keys=items=>items.map(c=>c.key);

test('全部译组保留佚名，单组不显示；完整联合署名不是单独译组',()=>{
  assert.deepEqual(groupOptions(rows),[{name:'海',count:3},{name:'海 / 月',count:1},{name:'月',count:1}]);
  assert.equal(groupRows(rows,groupChoice(rows,'')),rows);
  assert.deepEqual(groupOptions([rows[0]]),[]);
  assert.deepEqual(groupOptions([rows[3]]),[]);
  assert.deepEqual(groupOptions([rows[0],rows[3]]),[{name:'海',count:1}]);
  assert.deepEqual(groupChoice(rows,'海 / 月').chapter_keys,['联合']);
  assert.throws(()=>groupChoice(rows,'缺失'));
  assert.throws(()=>groupChoice([rows[0],rows[0]],'海'));
});

test('同号跨卷、小数番外、未读下载都依章节键，反转展示不会改连读方向',()=>{
  const selected=groupRows(rows,choice);
  assert.deepEqual(choice.chapter_keys,['卷二','番外','首译']);
  for(const list of [selected,[...selected].reverse()]) {
    const states={'首译':{completed:true}};
    assert.deepEqual(keys(normalizeChaptersForReading(list).chapters),['首译','番外','卷二']);
    assert.equal(resolveOnlineResumeTarget(list,{last_chapter_key:'首译'},states).chapter.key,'番外');
    assert.deepEqual(keys(nextUnread(list,'首译',states,new Map())),['番外','卷二']);
  }
});

test('切回首译续原页，不借其他组页码、锚点、上次位置和显式未读记录',()=>{
  const work={last_chapter_key:'再译',last_page:11,last_page_count:24,last_page_fraction:0.4,visual_anchor:'foreign'};
  const states={'首译':{updated_at:123,current_page:4},'番外':{updated_at:222,explicitly_unread:true}};
  const selected=groupRows(rows,choice);
  const current=groupWork(selected,work,states);
  assert.equal(current.last_chapter_key,'首译');
  assert.equal(current.visual_anchor,null);
  assert.equal(current.last_page_count,0);
  const resume=resolveOnlineResumeTarget(selected,current,states);
  assert.equal(resume.startPage,4);
  assert.equal(resume.pageFraction,0);
  assert.equal(groupWork(rows,work,states),work);
  assert.equal(groupWork(selected,work).last_chapter_key,null);
});

test('离线只认保存的键，在线组消失保留可切换选项且无跨组开读按钮',()=>{
  const offline=rows.map(ch=>({...ch,localBookId:ch.key,scanlator:'海'}));
  assert.deepEqual(keys(groupRows(offline,choice)),choice.chapter_keys);
  const changed=[rows[5]];
  assert.deepEqual(groupRows(changed,choice),[]);
  const html=workHtml({cur:{source_id:'s'},manga:{title:'海'},authors:'',tags:[],picker:'',
    orderedChapters:[],chapters:changed,catalog:{...createCatalog(),group:choice}});
  assert.match(html,/这个译组暂时没有章节/);
  assert.match(html,/全部译组 · 1 话/);
  assert.doesNotMatch(html,/online-read-first|online-dl-all/);
});

test('换源只用目标书的译组，保留目标全目录，目标组消失不猜话',async()=>{
  const session={sourceId:'a',mangaKey:'m',chapters:[chapter('a','月',1)],chapterIndex:0,
    backupCandidates:[{source_id:'b',manga:{key:'n',title:'海'}}]};
  const api={
    getSourceChapters:async()=>rows,
    getOnlineWorkState:async(s,m)=>{
      assert.deepEqual([s,m],['b','n']);
      return {reading_group:choice};
    },
    getSourcePages:async(s,m,k)=>{
      assert.equal(k,'首译');
      return {pages:[{url:'https://example.invalid/1'}]};
    },
  };
  const run=()=>findReplacement(api,session,{index:0,chain:recoveryChain(session),
    anchor:{page:0,count:1},isCurrent:()=>true});
  const result=await run();
  assert.equal(result.chapterKey,'首译');
  assert.deepEqual(keys(result.chapters),choice.chapter_keys);
  assert.deepEqual(result.knownChapterKeys,keys(rows));
  api.getSourceChapters=async()=>[rows[5]];
  await assert.rejects(run(),/无法确认同一话/);
});
