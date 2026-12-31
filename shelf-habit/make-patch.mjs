import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve, relative } from 'node:path';
import { execFileSync } from 'node:child_process';
const here=resolve('shelf-habit');
const base=resolve(here,'base'), candidate=resolve(here,'candidate');
const paths=[];
function collect(dir) {
  for(const entry of readdirSync(dir,{withFileTypes:true})) {
    const path=resolve(dir,entry.name);
    if(entry.isDirectory()) collect(path); else paths.push(relative(candidate,path).replaceAll('\\','/'));
  }
}
collect(candidate);
let patch='',changed=[];
for(const path of paths.sort()) {
  const old=resolve(base,path), next=resolve(candidate,path);
  if(existsSync(old)&&readFileSync(old).equals(readFileSync(next))) continue;
  if (!existsSync(old)) {
    const text=readFileSync(next,'utf8').replaceAll('\r\n','\n');
    const lines=text.split('\n'); if(text.endsWith('\n')) lines.pop();
    patch+='diff --git a/'+path+' b/'+path+'\nnew file mode 100644\n--- /dev/null\n+++ b/'+path+'\n@@ -0,0 +1,'+lines.length+' @@\n'+lines.map(line=>'+'+line+'\n').join('');
    if(!text.endsWith('\n')) patch+='\\ No newline at end of file\n';
    changed.push(path); continue;
  }
  const args=['diff','--no-index','--binary','--',existsSync(old)?'base/'+path:'/dev/null','candidate/'+path];
  let output;
  try {output=execFileSync('git',args,{cwd:here,encoding:'utf8',stdio:['ignore','pipe','pipe']});}
  catch(error) {if(error.status!==1) throw error;output=error.stdout;}
  output=output.replaceAll('a/base/','a/').replaceAll('b/candidate/','b/').replaceAll('a/candidate/','a/');
  patch+=output;changed.push(path);
}
writeFileSync(resolve(here,'changes.patch'),patch);
writeFileSync(resolve(here,'evidence/changed-files.json'),JSON.stringify(changed,null,2)+'\n');
console.log('incremental patch files='+changed.length+' bytes='+Buffer.byteLength(patch));
