// Node >=22.2. All upstream traffic stays on our ephemeral loopback listener.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { crc32, deflateSync } from 'node:zlib';

const join = (...parts) => Buffer.concat(parts.map(p => Buffer.from(p)));
const le = n => [n & 255, n >>> 8 & 255, n >>> 16 & 255, n >>> 24];
const be = n => le(n).reverse();
function png(color) {
  const chunk = (name, data) => join(be(data.length), name, data, be(crc32(join(name, data))));
  return join([137,80,78,71,13,10,26,10], chunk('IHDR', [...be(1), ...be(1), 8,2,0,0,0]),
    chunk('IDAT', deflateSync(Buffer.from([0, color, 111, 207]))), chunk('IEND', []));
}
export const kinds = ['aidoku','suwayomi','js','opds'];
export const pages = kind => [0,1].map(i => png(20 + kinds.indexOf(kind)*50 + i*25));
export const urls = (base, kind) => [0,1].map(i => base + '/' + kind + '/' + i);

// Stored ZIP, ASCII Payload/ paths as in source-engine/src/catalog.rs.
export function aix(files) {
  let body = Buffer.alloc(0), directory = Buffer.alloc(0);
  for (const [name, bytes] of files) {
    const path = 'Payload/' + name;
    const fields = join([20,0,0,0,0,0,0,0,33,0], le(crc32(bytes)), le(bytes.length),
      le(bytes.length), [path.length,0,0,0]);
    directory = join(directory, [80,75,1,2,20,0], fields, Buffer.alloc(10), le(body.length), path);
    body = join(body, [80,75,3,4], fields, path, bytes);
  }
  return join(body, directory, [80,75,5,6,0,0,0,0,files.length,0,files.length,0],
    le(directory.length), le(body.length), [0,0]);
}

function leb(n) {
  return n < 128 ? [n] : [(n & 127) | 128, ...leb(n >>> 7)];
}

// The committed browser fixture has search/detail but no get_page_list.
// Append one function using its existing (i32,i32)->i32 type and one active
// data segment. Keep the original search and chapter implementations intact.
function withPages(wasm, links) {
  const str = value => join(leb(Buffer.byteLength(value)), value);
  const payload = join(leb(links.length), ...links.map(page =>
    typeof page === 'string' ? join([0], str(page), [0,0,0,0])
      : join([3], str(page.url), str(page.file_path), [0,0,0])));
  const result = join(le(payload.length+8), le(0), payload);
  const ptr = [0x41, ...leb(32768), 0x0b]; // i32.const 32768; end
  const name = 'get_page_list';
  const module = new WebAssembly.Module(wasm);
  const imports = WebAssembly.Module.imports(module).filter(x => x.kind === 'function').length;
  const sections = [wasm.subarray(0,8)];
  let index;
  for (let pos=8; pos<wasm.length;) {
    const id = wasm[pos++];
    let size=0, shift=0, byte;
    do {
      byte = wasm[pos++];
      size += (byte & 127) << shift;
      shift += 7;
    } while (byte & 128);
    let section = wasm.subarray(pos, pos+size);
    pos += size;
    const append = suffix => {
      assert(section[0] < 127);
      section = join([section[0]+1], section.subarray(1), suffix);
    };
    if (id === 3) {
      index = imports + section[0];
      append([3]); // same type as get_manga_list
    }
    if (id === 7) append(join([name.length], name, [0], leb(index)));
    if (id === 10) append([ptr.length+1, 0, ...ptr]);
    if (id === 11) append(join([0], ptr, leb(result.length), result));
    sections.push(join([id], leb(section.length), section));
  }
  const extended = join(...sections);
  const {exports: api} = new WebAssembly.Instance(new WebAssembly.Module(extended),
    {std:{buffer_len:()=>1, read_buffer:()=>0}});
  const memory = Buffer.from(api.memory.buffer);
  assert.equal(api.get_page_list(0,0), 32768);
  assert.deepEqual(memory.subarray(32768,32768+result.length), result);
  assert(memory.subarray(api.get_search_manga_list(0,1,0), 32768).includes('fx-plain'));
  return extended;
}

export function aidoku(base, links = urls(base,'aidoku')) {
  const read = file => readFileSync(new URL('../crates/source-engine/tests/fixtures/browser/'+file, import.meta.url));
  return aix([['source.json',read('source.json')], ['filters.json',read('filters.json')],
    ['main.wasm',withPages(read('main.wasm'),links)]]);
}

export function extension(base) {
  return 'registerSource({id:"venera.demo", name:"Venera Demo", lang:"zh", version:"1.2.0", baseUrl:' +
    JSON.stringify(base) + ', search(query,page){return {entries:query==="Folio"?[this.manga("v1")]:[],has_next_page:false}},' +
    'manga(key){return {key:key,title:"Folio JS"}},' +
    'chapters(key){return key==="v1"?[{key:"c1",title:"Start",chapter_number:1}]:[]},' +
    'pages(key,chapter){return key==="v1"&&chapter==="c1"?' + JSON.stringify(urls(base,'js')) + ':[]}});';
}

function graphql({query, variables},base) {
  const input = variables?.input;
  const manga = {id:77,title:'GraphQL Dragon Quest',status:'COMPLETED'};
  if (query.includes('sources {')) return {sources:{nodes:[{id:'9001',name:'MockDex',lang:'en',isNsfw:false,supportsLatest:true}]}};
  if (query.includes('fetchSourceManga') && input.type==='SEARCH' && input.query==='Dragon')
    return {fetchSourceManga:{mangas:[manga],hasNextPage:false}};
  if (query.includes('fetchManga(')) return {fetchManga:{manga}};
  if (query.includes('fetchChapters') && Number(input.mangaId)===77)
    return {fetchChapters:{chapters:[{id:501,index:1,name:'Ch. 1 - Start',chapterNumber:1}]}};
  if (query.includes('fetchChapterPages') && Number(input.chapterId)===501)
    return {fetchChapterPages:{chapter:{id:501,mangaId:77,pageCount:2},pages:urls(base,'suwayomi')}};
  throw Error('unexpected GraphQL operation');
}

export async function upstream(images = {}) {
  let base;
  const server = createServer(async (req,res) => {
    function send(type, data) { res.writeHead(200,{'Content-Type':type}); res.end(data); }
    try {
      const match = /^\/(aidoku|suwayomi|js|opds)\/([01])$/.exec(req.url);
      if (match) return send('image/png',(images[match[1]] || pages(match[1]))[Number(match[2])]);
      if (req.url==='/api/graphql' && req.method==='POST') {
        let body='';
        for await (const part of req) body+=part;
        return send('application/json',JSON.stringify({data:graphql(JSON.parse(body),base)}));
      }
      if (req.url==='/catalog' || req.url==='/catalog/') return send('application/atom+xml',
        '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:pse="http://vaemendis.net/opds-pse/ns">' +
        '<title>Home Komga Library</title><entry><id>book-1</id><title>Folio OPDS</title>' +
        '<link rel="http://vaemendis.net/opds-pse/stream" href="/opds/{pageNumber}" pse:count="2" type="image/png"/>' +
        '</entry></feed>');
      res.writeHead(404).end();
    } catch { res.writeHead(400).end(); }
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  base = 'http://127.0.0.1:'+server.address().port;
  return {base,close:()=>new Promise(resolve=>{
    server.close(resolve);
    server.closeAllConnections();
  })};
}
