// Read only the explicitly authorized product baseline; never write to it.
import { readdirSync, readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const source = resolve(process.argv[2] || 'D:/Documents/aidoku-next');
const scripts = ['folio-sources.mjs','folio-fixtures.mjs','offgrid-fixture.mjs',
  'offgrid-library.mjs','offgrid-reader.mjs','portable-zip.mjs','shelf-lens.mjs'];
const files = ['AGENTS.md', 'tools/product-check.mjs','tools/product-check.test.mjs',
  'rust-reader/platform/android/app/src/main/java/app/yejian/reader/NativeUiBridge.java',
  'rust-reader/platform/ios/Yejian/NativeBridge.swift', ...scripts.map(f=>'rust-reader/scripts/'+f)];
function collect(dir, extensions) {
  for (const item of readdirSync(resolve(source, dir), {withFileTypes:true})) {
    const path = dir+'/'+item.name;
    if (item.isDirectory()) collect(path, extensions);
    else if (extensions.some(ext=>path.endsWith(ext))) files.push(path);
  }
}
collect('docs/spec', ['.md']);
collect('rust-reader/web-ui', ['.js','.mjs','.css','.html','.svg']);
// No data, credentials, metadata, binaries, archives, caches or past reports.
for (const tree of ['base', 'candidate']) {
  const dest = resolve(here, tree);
  if (existsSync(dest)) throw Error(tree+' already exists; use a fresh isolated directory');
  for (const path of files) {
    const target = resolve(dest, path);
    mkdirSync(dirname(target), {recursive:true});
    writeFileSync(target, readFileSync(resolve(source, path)));
  }
}
writeFileSync(resolve(here,'evidence/copy-manifest.json'), JSON.stringify({source, files:files.sort()},null,2)+'\n');
if (process.argv.includes('--apply')) {
  execFileSync('git',['apply','--check','--unsafe-paths','--directory='+resolve(here,'candidate'),resolve(here,'changes.patch')]);
  execFileSync('git',['apply','--unsafe-paths','--directory='+resolve(here,'candidate'),resolve(here,'changes.patch')]);
}
console.log('whitelisted files='+files.length+'; base and candidate prepared');
