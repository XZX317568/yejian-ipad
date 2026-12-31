import test from 'node:test';
import assert from 'node:assert/strict';
import {api} from '../js/api.js';
import {openServerShelf, serverPosition, serverResumeHtml, serverDoors, serverLabels, shelfSourceReady} from '../js/views/server-shelf.js';
import {requestSlot} from '../js/views/folio-discover.js';

const book={manga:{source_id:'mihon:desk:0',key:'54',title:'<夏>'},available:true,
  source_name:'本地漫画',unread:3,resume:{chapter_key:'2',title:'秋',page:1,count:3,next:false}};
const chapters=[{key:'4',title:'冬'},{key:'2',title:'<秋>'}];

test('服务器进度按原版本与唯一章节键定位，拒绝错书、重复键、越界和停用来源',()=>{
  const target=entry=>serverPosition(entry,'mihon:desk:0','54',chapters);
  assert.deepEqual(target(book),{...book.resume,index:1,title:'<秋>'});
  for(const [source,key,list] of [['mihon:other:0','54',chapters],['mihon:desk:0','55',chapters],
    ['mihon:desk:0','54',chapters.concat(chapters)],['mihon:desk:0','54',chapters.slice(0,1)]])
    assert.equal(serverPosition(book,source,key,list),null);
  for(const entry of [{...book,available:false},{...book,position_unavailable:true},
    ...[3,-1,1.2,NaN].map(page=>({...book,resume:{...book.resume,page}}))])assert.equal(target(entry),null);
  assert.match(serverResumeHtml(target(book)),/&lt;秋&gt; · 第 2\/3 页/);
  assert.doesNotMatch(serverDoors([{label:'<海>',base_url:'private'}]),/<海>|private/);
  assert.equal(serverDoors([]),'');
});

test('分页失败保留已有书，重试原游标；新查询和退出均丢弃迟到结果',async t=>{
  const el=()=>({innerHTML:'',value:'',replaceChildren(){this.innerHTML=''},insertAdjacentHTML(_,s){this.innerHTML+=s}});
  const nodes={},root={querySelector:key=>nodes[key]??=el()};
  let tries=0, opened;
  const slow=Promise.withResolvers(),leave=Promise.withResolvers();
  t.mock.method(api,'getSuwayomiLibrary',async (server,{q,after})=>{
    assert.equal(server,'desk');
    if(q==='早')return slow.promise;
    if(q==='晚')return leave.promise;
    if(!after)return {entries:[book],total:2,next:'54'};
    assert.equal(after,'54');
    if(!tries++)throw Object.assign(Error('private'),{code:'shelf_offline'});
    return {entries:[{...book,manga:{...book.manga,title:'冬',key:'56'}}],total:2,next:null};
  });
  const begin=requestSlot();
  await openServerShelf(root,{id:'desk',label:'试读'},{begin,valid:s=>!s.aborted,home:()=>begin(),
    cover:()=>'',detail:(...args)=>opened=args});
  t.mock.method(api,'getSources',async()=>({suwayomi_servers:[{id:'desk'}],
    sources:[{id:'mihon:desk:0',server_id:'desk',enabled:true}]}));
  const click=dataset=>root.onclick({target:{closest:()=>({dataset,setAttribute(){},removeAttribute(){}})}});
  const search=q=>{nodes.input.value=q;nodes.form.onsubmit({preventDefault(){}})};
  const grid=nodes['.fd-server-list'];
  await click({shelfMore:''});
  assert.match(grid.innerHTML,/&lt;夏&gt;/);assert.doesNotMatch(nodes['[role=status]'].textContent,/private/);
  await click({shelfRetry:''});assert.equal(tries,2);assert.match(grid.innerHTML,/冬/);
  await click({shelfWork:'1'});assert.equal(opened[1].key,'56');
  search('早');search('夏');await new Promise(r=>setImmediate(r));
  slow.resolve({entries:[],total:0});await new Promise(r=>setImmediate(r));
  assert.match(grid.innerHTML,/夏/);
  search('晚');await click({shelfBack:''});
  leave.resolve({entries:[book],total:1});await new Promise(r=>setImmediate(r));
  assert.equal(grid.innerHTML,'');
});

test('重名书架始终区分；停用、移除、异服的旧行不能打开',async t=>{
  const rows=[{id:'A',name:'书柜'},{id:'B',name:'书柜'},{id:'C',name:'书柜 · 1'}];
  const labels=serverLabels(rows,s=>s.name);
  assert.equal(new Set(labels.map(row=>row.label)).size,3);
  assert.deepEqual(serverLabels(rows,s=>s.name),labels);
  const item={...book,serverId:'desk'};
  let inventory={sources:[{id:'mihon:desk:0',server_id:'desk',enabled:true}],suwayomi_servers:[{id:'desk'}]};
  t.mock.method(api,'getSources',async()=>inventory);
  assert.equal(await shelfSourceReady(item),true);
  inventory.sources[0].enabled=false;
  assert.equal(await shelfSourceReady(item),false);
  inventory.sources[0].enabled=true;
  inventory.sources[0].server_id='other';
  assert.equal(await shelfSourceReady(item),false);
  inventory.sources=[];
  assert.equal(await shelfSourceReady(item),false);
});
