import test from 'node:test';
import assert from 'node:assert/strict';
import { queueProgress, afterProgress } from '../js/online-writes.js';
test('旧请求延迟，后续保存和书架读取按顺序执行',async()=>{
  const events=[];
  let release;
  const first=queueProgress(()=>new Promise(resolve=>{release=()=>{events.push(1); resolve();};}));
  const second=queueProgress(()=>events.push(2));
  const read=afterProgress().then(()=>events.push('read'));
  await Promise.resolve();
  assert.deepEqual(events,[]);
  release();
  await Promise.all([first,second,read]);
  assert.deepEqual(events,[1,2,'read']);
});
test('上一请求失败不会阻塞后续写入',async()=>{
  const bad=queueProgress(()=>{throw Error('offline');});
  const ok=queueProgress(()=>2);
  await assert.rejects(bad,/offline/);
  assert.equal(await ok,2);
  await afterProgress();
});

