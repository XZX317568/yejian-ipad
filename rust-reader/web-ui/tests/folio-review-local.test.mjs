import test from 'node:test';
import assert from 'node:assert/strict';
import {api} from '../js/api.js';
const storage={length:0,getItem:()=>null};
Object.defineProperty(globalThis,'localStorage',{value:storage});
globalThis.window=Object.assign(new EventTarget(),{localStorage:storage});
globalThis.document=Object.assign(new EventTarget(),{getElementById:()=>null,documentElement:{dataset:{}}});
const { initializeVault, getVaultBookIds }=await import('../js/views/library-vault.js');
const { downloadVisible }=await import('../js/views/reader-offline.js');

test('旧库待核对时普通卷可读，私密书和导出仍拒绝',async t=>{
  t.mock.method(api,'privateShelf',async()=>({ids:['secret','online::s::private'],revision:1,
    review_required:true,lock:null}));
  await initializeVault();
  const visible=(id,mangaKey)=>downloadVisible(getVaultBookIds,{sourceId:'s',mangaKey},{localBookId:id});
  assert.equal(visible('book','a'),true);
  assert.equal(visible('secret','a'),false);
  assert.equal(visible('book','private'),false);
  assert.throws(()=>getVaultBookIds({strict:true}),/核对/);
});
