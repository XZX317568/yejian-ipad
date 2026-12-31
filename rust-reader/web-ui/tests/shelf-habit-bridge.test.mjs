import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const value = {filter:'reading',offline:true};
let number = 0;
const fresh = async () => (await import('../js/bridge.js?habit='+ ++number)).bridge;

test('Android 窄桥按回执确认，绝不镜像到端口存储', async () => {
  let disk = null; const writes = [];
  globalThis.localStorage = {getItem() { throw Error('must not use browser'); },setItem() { throw Error('must not use browser'); }};
  globalThis.window = {sumiNative:{
    getShelfHabit(id) { window.__yejianNativeCallback(id,true,{value:disk}); },
    setShelfHabit(raw,id) { disk = raw ? JSON.parse(raw) : null; writes.push(disk); window.__yejianNativeCallback(id,true,{value:disk,saved:true}); },
  }};
  const bridge = await fresh(); assert.equal((await bridge.getShelfHabit()).value,null);
  assert.equal((await bridge.setShelfHabit(value)).scope,'设备本地');
  assert.deepEqual((await bridge.getShelfHabit()).value,value);
  await assert.rejects(() => bridge.setShelfHabit({...value,query:'secret'}));
  await bridge.setShelfHabit(null); assert.deepEqual(writes,[value,null]);
});
test('iPad 消息窄桥与换端口后的新页面共享同一设备记录', async () => {
  let disk = value; const calls = [];
  function windowForPort(port) { return {location:{port},webkit:{messageHandlers:{yejianNative:{postMessage({action,params,callbackId}) {
    calls.push([action,params]); if(action==='setShelfHabit') disk=params.value;
    window.__yejianNativeCallback(callbackId,true,{value:disk,...(action==='setShelfHabit'?{saved:true}:{})});
  }}}}}; }
  globalThis.window = windowForPort('10001'); const one = await fresh();
  assert.deepEqual((await one.getShelfHabit()).value,value); await one.setShelfHabit({filter:'done',offline:false});
  globalThis.window = windowForPort('10002'); const two = await fresh();
  assert.deepEqual((await two.getShelfHabit()).value,{filter:'done',offline:false});
  assert(calls.every(([action])=>['getShelfHabit','setShelfHabit'].includes(action)));
});
test('支持桥的失败不回退 localStorage，不接受虚假或非法回执', async () => {
  let mirror = 0;
  globalThis.localStorage = {setItem() {mirror++;}};
  globalThis.window = {sumiNative:{getShelfHabit(id) {window.__yejianNativeCallback(id,true,{value:null});},
    setShelfHabit(raw,id) {window.__yejianNativeCallback(id,false,{error:'disk'});} }};
  const bridge = await fresh(); await assert.rejects(() => bridge.setShelfHabit(value)); assert.equal(mirror,0);
  window.sumiNative.setShelfHabit = (raw,id) => window.__yejianNativeCallback(id,true,{saved:true,value:{...value,progress:2}});
  await assert.rejects(() => bridge.setShelfHabit(value)); assert.equal(mirror,0);
});
test('浏览器/旧壳仅同源；写失败或读回不同都不能报成功', async () => {
  const data = new Map(); globalThis.window = {sumiNative:{}};
  globalThis.localStorage = {getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)};
  const bridge = await fresh(); assert.equal((await bridge.getShelfHabit()).value,null);
  assert.match((await bridge.setShelfHabit(value)).scope,/当前/);
  assert.deepEqual(JSON.parse(data.get('reader.shelfHabit')),value);
  localStorage.setItem = () => {throw Error('quota');}; await assert.rejects(() => bridge.setShelfHabit(value));
  localStorage.getItem = () => null; localStorage.setItem = () => {}; await assert.rejects(() => bridge.setShelfHabit(value));
});
test('原生源码拒绝额外字段、非法布尔、非本机页面，并只存专用键', () => {
  const java = readFileSync(new URL('../../platform/android/app/src/main/java/app/yejian/reader/NativeUiBridge.java',import.meta.url),'utf8');
  const swift = readFileSync(new URL('../../platform/ios/Yejian/NativeBridge.swift',import.meta.url),'utf8');
  assert.match(java,/value.length\(\) != 2/); assert.match(java,/offline instanceof Boolean/);
  assert.match(java,/if \(!editor.commit\(\)\)/); assert.match(java,/!activity.isOnHomeOrigin\(\)/);
  assert.match(swift,/value.count == 2/); assert.match(swift,/CFBooleanGetTypeID/);
  assert.match(swift,/message.frameInfo.isMainFrame/); assert.match(swift,/prefs.synchronize\(\)/);
  // These are source-contract checks, not a mobile runtime acceptance.
});
