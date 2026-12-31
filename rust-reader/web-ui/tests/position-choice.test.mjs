import test from 'node:test';
import assert from 'node:assert/strict';
const storage = { length:0, getItem:()=>null };
Object.defineProperty(globalThis,'localStorage',{value:storage});
globalThis.window=Object.assign(new EventTarget(),{localStorage:storage});
globalThis.document=Object.assign(new EventTarget(),{getElementById:()=>null,querySelector:()=>null});
const {caption,decision,positionNotice,progressLine}=await import('../js/views/position-choice.js');
const {store}=await import('../js/state.js');
const sample={conflict_id:'fork',revision:'9007199254740995',local:{page:2,page_fraction:0.375},remote:null,host:false,waiting:false};
const book={id:'a',title:'<script>测试 & 漫画</script>',position_choice:sample};
test('横页、长图和旋转后按画面标页内位置，不把留白算进进度',()=>{
  assert.deepEqual(progressLine(120,200,800,400,0.25),{width:120,left:0,top:85});
  assert.deepEqual(progressLine(120,200,400,1600,0.75),{width:50,left:35,top:150});
  assert.deepEqual(progressLine(200,120,400,1600,0.75),{width:30,left:85,top:90});
});
test('断线和部分同步可区分，不能挡住冲突；隐身不显示连接状态',()=>{
  assert.match(positionNotice([],false,'partial'),/部分漫画/);
  assert.match(positionNotice([book],false,'unavailable'),/进度保留在本机.*position-choice/s);
  store.incognito=true;
  try { assert.equal(positionNotice([book],false,'partial'),''); } finally { store.incognito=false; }
});
test('进度分叉：长条页内偏移、清除与第一页明确区分',()=>{
  assert.equal(caption(sample.local),'第 3 页 · 页内 37.5%');
  assert.equal(caption(sample.remote),'清除进度');
  assert.equal(caption({page:0,page_fraction:0}),'第 1 页');
});
test('保留两边的比较依据，版本号不用浮点数，另选位置从 1 开始',()=>{
  const pick=decision(sample,'edit',6,6);
  assert.deepEqual(pick,{conflict_id:'fork',revision:sample.revision,local:sample.local,
    remote:null,pick:'edit',edited:{page:5,page_fraction:0}});
  for(const bad of [NaN,0,0.75,2.5,7,Infinity]) assert.equal(decision(sample,'edit',bad,6),null);
  assert.equal(decision(sample,'auto'),null);
  assert.equal(decision(sample,'keep_remote').remote,null);
});
test('无冲突无占位，隐身及私密不露出，待确认项不能挡住可选项',()=>{
  assert.equal(positionNotice([],false),'');
  for(const key of ['deleted_at','removed','offline_private'])assert.equal(positionNotice([{...book,[key]:true}]),'');
  const waiting={...book,id:'b',position_choice:{...sample,waiting:true}};
  const html=positionNotice([waiting,book]);
  assert.match(html,/data-book="a"/);assert.doesNotMatch(html,/<script>/);
  assert.match(positionNotice([waiting]),/等待/);
  store.incognito=true;
  try{assert.equal(positionNotice([book]),'')}finally{store.incognito=false}
});
