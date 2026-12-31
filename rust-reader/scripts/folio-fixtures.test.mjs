import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { runInNewContext } from 'node:vm';
import { aidoku, extension, kinds, pages, upstream, urls } from './folio-fixtures.mjs';

test('browser source extends in memory; original search and added page block load',()=>{
  const bytes=aidoku('http://127.0.0.1:54321');
  assert.equal(bytes.readUInt32LE(),0x04034b50);
  for(const file of ['filters.json','source.json','main.wasm']) assert(bytes.includes('Payload/'+file));
  assert(bytes.includes('get_page_list'));
});

test('synthetic Venera contract rejects unknown query and chapter',()=>{
  let source;
  const base='http://127.0.0.1:54321';
  runInNewContext(extension(base),{registerSource:s=>{source=s;}},{timeout:500});
  assert.equal(source.search('absent').entries.length,0);
  const hit=source.search('Folio').entries[0];
  assert.equal(hit.title,'Folio JS');
  assert.equal(source.pages(hit.key,'bad').length,0);
  assert.deepEqual([...source.pages(hit.key,source.chapters(hit.key)[0].key)],urls(base,'js'));
});

test('loopback GraphQL, Atom PSE and eight distinct PNG pixels',async t=>{
  const fixture=await upstream();
  t.after(()=>fixture.close());
  const {base}=fixture;
  const query=async (query,input)=>fetch(base+'/api/graphql',{method:'POST',
    body:JSON.stringify({query,variables:{input}})});
  assert.equal((await query('fetchChapterPages',{chapterId:999})).status,400);
  const response=await query('fetchChapterPages',{chapterId:501});
  assert.deepEqual((await response.json()).data.fetchChapterPages.pages,urls(base,'suwayomi'));
  assert.match(await (await fetch(base+'/catalog')).text(),/\/opds\/\{pageNumber\}.*pse:count="2"/);
  const colors=new Set();
  for(const kind of kinds) {
    for(const [i,url] of urls(base,kind).entries()) {
      const bytes=Buffer.from(await (await fetch(url)).arrayBuffer());
      assert.deepEqual(bytes,pages(kind)[i]);
      const pixel=inflateSync(bytes.subarray(41,41+bytes.readUInt32BE(33)));
      assert.equal(pixel.length,4);
      colors.add(pixel[1]);
    }
  }
  assert.equal(colors.size,8);
});
