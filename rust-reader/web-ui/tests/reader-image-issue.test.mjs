import test from 'node:test';
import assert from 'node:assert/strict';
import {pageIssue} from '../js/views/reader-image-issue.js';

const origin='http://127.0.0.1:12345';
const src=origin+'/api/sources/proxy-image?source_id=aidoku%3Aexample&url=yejian-page%3Aone';
const signal=(description,responseStatus=502)=>({responseStatus,serverTiming:[{name:'yejian-image',description}]});
const scope=(...entries)=>({location:{origin},performance:{getEntriesByName:(url,type)=>
  url===src&&type==='resource'?entries:[]}});

test('同一地址只在明确的 Mihon 正文请求上读取超时信号',()=>{
  const timing={location:{origin},performance:{getEntriesByName:()=>[signal('timeout')]}};
  const cover=origin+'/api/sources/proxy-image?source_id=mihon%3As%3A1&url=img';
  const page=cover+'&page_image=1';
  assert.equal(pageIssue(cover,timing),null);
  assert.equal(pageIssue(page,timing).timeout,true);
  assert.equal(pageIssue(page.replace('mihon','js'),timing),null);
  assert.equal(pageIssue(page.replace('12345','12346'),timing),null);
});

test('超时只认本机当前临时页、当前请求和固定错误枚举',()=>{
  for(const code of ['timeout','connect_timeout']){
    const info=pageIssue(src,scope(signal(code)));
    assert.equal(info.timeout,true);
    assert.match(info.message,/超时/);
  }
  for(const code of ['interrupted','connect'])assert.equal(pageIssue(src,scope(signal(code))).timeout,false);
  assert.equal(pageIssue(src,scope(signal('timeout'),signal('timeout',200))),null);
  assert.equal(pageIssue(src,scope(signal('untrusted body'))),null);
  assert.equal(pageIssue(src,scope(signal('timeout',404))),null);
  assert.equal(pageIssue(src,scope(signal('timeout'),{serverTiming:[]})),null);
});

test('其他来源、非临时图片和旧 WebView 走原断图流程',()=>{
  const timing={location:{origin},performance:{getEntriesByName:()=>[signal('timeout')]}};
  for (const url of [src.replace('12345','12346'),src.replace('yejian-page','file'),
    src.replace('proxy-image','other'),'data:image/png;base64,AA','invalid']){
    assert.equal(pageIssue(url,timing),null);
  }
  assert.equal(pageIssue(src,{}),null);
  assert.equal(pageIssue(src,scope()),null);
  assert.equal(pageIssue(src,scope({})),null);
});
