import test from 'node:test';
import assert from 'node:assert/strict';
import {filterRequest} from '../js/views/source-filter-sheet.js';

test('Aidoku: ID、排除、空上限、排序方向、默认值不提交、文字搜索限制',()=>{
  const sheet={controls:[
    {id:'text',kind:'text',placeholder:'作者'},
    {id:'n',kind:'note',text:'only display'},
    {id:'status',kind:'check',exclude:true,default:2},
    {id:'a',kind:'select',options:['全部','漫游'],values:['','travel'],default:''},
    {id:'tags',kind:'multi',default:{included:['hot','city'],excluded:[]}},
    {id:'year',kind:'range',default:{from:null,to:null}},
    {id:'sort',kind:'sort',default:{index:0,ascending:false}}
  ]};
  const draft={0:'',1:'unused',2:0,3:'travel',4:{included:['city','hot'],excluded:[]},
    5:{from:1999,to:null},6:{index:0,ascending:true}};
  assert.deepEqual(filterRequest(sheet,draft,'','latest'),{listing_id:null,query:null,filters:[
    {kind:'check',id:'status',value:0},{kind:'select',id:'a',value:'travel'},
    {kind:'range',id:'year',from:1999,to:null},{kind:'sort',id:'sort',index:0,ascending:true}
  ]});
  assert.deepEqual(filterRequest({...sheet,hides_while_searching:true},draft,'test','latest').filters,[]);
  assert.equal(filterRequest(sheet,{},'','latest').listing_id,'latest');
});
test('Suwayomi: 多层位置、三态、布尔及排序按类型提交',()=>{
  const controls=[{kind:'check',path:[5,0,2],default:1},{kind:'select',path:[6],default:2},
    {kind:'sort',path:[7],default:null},{kind:'toggle',path:[9],default:true}];
  assert.deepEqual(filterRequest({controls},{0:2,1:0,2:{index:3,ascending:true},3:false},'  灯  ','popular'),{
    query:'灯',listing_id:null,filters:[
      {position:5,groupChange:{position:0,groupChange:{position:2,triState:'EXCLUDE'}}},
      {position:6,selectState:0},{position:7,sortState:{index:3,ascending:true}},{position:9,checkBoxState:false}
    ]
  });
});
test('JS 保持原对象输入，不把零或 false 当作空值',()=>{
  const draft={on:false,index:0};
  assert.deepEqual(filterRequest({controls:null},draft,'','latest'),{query:null,listing_id:'latest',filters:draft});
});

test('Suwayomi 含 /api/ 的完整图址仍通过来源适配器；原卷相对地址不二次代理', async()=>{
  const {api,withTokenUrl}=await import('../js/api.js');
  const remote='https://fixture.invalid/library/api/v1/manga/42/chapter/3/page/1';
  const url=new URL(api.proxyImageUrl('mihon:test:42',remote),'https://localhost');
  assert.equal(url.pathname,'/api/sources/proxy-image');
  assert.equal(url.searchParams.get('url'),remote);
  assert.equal(url.searchParams.get('source_id'),'mihon:test:42');
  assert.equal(url.searchParams.has('page_image'),false);
  const {pageUrl}=await import('../js/views/reader-page-match.js');
  const body=new URL(pageUrl(api,'mihon:test:42',{url:remote}),'https://localhost');
  assert.equal(body.searchParams.get('page_image'),'1');
  assert.equal(body.searchParams.get('url'),remote);
  assert.equal(pageUrl(api,'js:test',{url:remote}),api.proxyImageUrl('js:test',remote));
  assert.equal(withTokenUrl(remote),remote);
  assert.equal(api.proxyImageUrl('mihon:test:42','/api/reader/page/b/1'),'/api/reader/page/b/1');
});
