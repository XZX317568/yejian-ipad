import test from 'node:test';
import assert from 'node:assert/strict';
import { rememberSwitch, rememberEditions, linkedReaderOptions } from '../js/views/folio-links.js';
const a={source_id:'a',source_name:'甲',manga:{key:'1',title:'星海',url:'transient'}};
const b={source_id:'b',source_name:'乙',manga:{key:'2',title:'星海'}};
test('首次关联只写来源身份，不保存来源附加数据，不切换阅读位置',async()=>{
  const req=await rememberEditions({active:a,candidates:[a,b]},{linkEditions:x=>x});
  assert.equal(req.confirmed,false);
  assert.deepEqual(req.origin,{source_id:'a',source_name:'甲',title:'星海',manga_key:'1'});
  assert.equal(req.candidates.length,1);
});
test('切换后重启保留原身份，当前版本及可回退版本各自有独立的键',async()=>{
  const req=await rememberSwitch({origin:a,active:b,candidates:[a]},{linkEditions:x=>x});
  assert.equal(req.confirmed,true);
  const opts=linkedReaderOptions(req.active,{stable_key:'a::1',editions:[req.active,req.origin]});
  assert.equal(opts.stableSourceId,'a');
  assert.equal(opts.sourceManga.key,'2');
  assert.deepEqual(opts.backupCandidates,[{...a,manga:{key:'1',title:'星海'}}]);
});

