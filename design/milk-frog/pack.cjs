const fs = require('node:fs');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const JSZip = require('jszip');
sharp.concurrency(1);
const root = '../../rust-reader/';
const assets = root+'platform/ios/Yejian/Assets.xcassets/';
const zip = new JSZip();
const png = 'icon-ios-marketing-1024x1024@1x.png';
async function pack() {
  const {covers} = await import('../../rust-reader/web-ui/icons/catalog.mjs');
  const list = Object.entries(covers);
  assert.equal(list.length,12);
  zip.file('日间总览.png', fs.readFileSync('Covers.png'));
  zip.file('夜读总览.png', fs.readFileSync('Night.png'));
  zip.file('使用说明.txt', '奶蛙抱书 · 12 款应用图标\r\n\r\n在新版页间打开「设置 → 外观与护眼主题 → 应用图标」，点选封面预览，点「使用此图标」保存。选「恢复默认」后再确认即可换回小宇宙。\r\n\r\n日间和夜读文件夹各含 12 份可编辑 SVG 和 12 张 1024×1024 不透明 PNG。\r\niOS 资源位于 Assets.xcassets，AppIcon 是小宇宙，其余 11 套为替代图标，各含 18 张 PNG。圆角由系统添加。夜读深色版用于应用内和浏览器展示。\r\n\r\n这是图标素材包，iPad 主屏幕切换功能需要包含新代码的应用版本。\r\n\r\n'+list.map(([id,name],i)=>`${name} — ${i?id:'AppIcon'}`).join('\r\n'));
  zip.file('Assets.xcassets/Contents.json',fs.readFileSync(assets+'Contents.json'));
  for(const [i,[id,name]] of list.entries()) {
    const dir = (i?id:'AppIcon')+'.appiconset/';
    const index = fs.readFileSync(assets+dir+'Contents.json');
    const slots = JSON.parse(index).images;
    assert.equal(slots.length,18);
    zip.file('Assets.xcassets/'+dir+'Contents.json',index);
    for(const slot of slots) zip.file('Assets.xcassets/'+dir+slot.filename,fs.readFileSync(assets+dir+slot.filename));
    for (const night of [false,true]) {
      const svg=fs.readFileSync(root+'web-ui/icons/'+id+(night?'-dark':'')+'.svg');
      const filename=(night?'夜读/':'日间/')+String(i+1).padStart(2,'0')+'-'+name;
      zip.file(filename+'.svg',svg);
      zip.file(filename+'.png',night?await sharp(svg).removeAlpha().png().toBuffer():fs.readFileSync(assets+dir+png));
    }
  }
  const out='Sumi-12-Covers.zip';
  fs.writeFileSync(out,await zip.generateAsync({type:'nodebuffer',compression:'DEFLATE',compressionOptions:{level:3}}));
  const read=await JSZip.loadAsync(fs.readFileSync(out),{checkCRC32:true});
  assert.equal(read.file(/^Assets\.xcassets\/.*\.png$/).length,216);
  for(const category of ['日间','夜读']) {
    const group=read.file(new RegExp('^'+category+'/.*\\.png$'));
    assert.equal(group.length,12);
    for(const file of group){
      const m=await sharp(await file.async('nodebuffer')).metadata();
      assert.deepEqual([m.width,m.height,m.channels,m.hasAlpha],[1024,1024,3,false]);
      assert(read.file(file.name.replace(/\.png$/,'.svg')));
    }
  }
  console.log(out,fs.statSync(out).size,'bytes; CRC OK; 24 SVG/PNG pairs at 1024px; 216 iOS PNGs; 2 overview sheets + README');
}
pack().catch(e=>{console.error(e);process.exitCode=1});
