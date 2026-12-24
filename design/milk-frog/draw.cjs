const fs=require('node:fs');
const {mask,svg,group,word}=require('../sumi-icon-20261213/sumi.cjs');
process.chdir(__dirname);
const face=fs.readFileSync('../sumi-naiwa-v2/export/Sumi-Naiwa.svg','utf8').match(/<g transform="rotate[\s\S]+?<\/g>/)[0];
const p=(d,c)=>`<path fill="${c}" d="${d}"/>`;
const line=(d,c,w)=>`<path fill="none" stroke="${c}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round" d="${d}"/>`;
const dot=(x,y,r,c)=>`<circle cx="${x}" cy="${y}" r="${r}" fill="${c}"/>`;
const oval=(x,y,rx,ry,deg,c)=>`<ellipse cx="${x}" cy="${y}" rx="${rx}" ry="${ry}" transform="rotate(${deg} ${x} ${y})" fill="${c}"/>`;
const rect=(x,y,w,h,c,r=0)=>`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${c}"/>`;
const star=(x,y,r,c)=>group(x,y,r/10,p('M0 -10Q1 -1 9 0Q1 1 0 10Q-1 1 -9 0Q-1 -1 0 -10Z',c));
const yellow='#FFCA41',white='#FFFDF3',ink='#29243A',pink='#FF968C',lemon='#FFDB79';
const body=p('M52 125C29 148 31 178 59 195Q128 211 192 196C222 189 225 146 198 118L177 111L75 116Z',yellow)+p('M78 177C78 141 96 118 128 118C161 118 178 143 178 178L168 190Q128 204 88 190Z','#FFF0BE');
const arm=p('M55 140Q28 150 35 186Q39 207 67 209C94 211 98 181 74 179L60 178Q52 164 55 140Z',yellow);
const hands=arm+`<g transform="translate(256 -10) scale(-1 1)">${arm}</g>`;
const jacket=(c,sp,motif)=>`<g transform="rotate(-10 128 170)">`+rect(65,116,124,104,sp,10)+rect(70,120,115,98,white,7)+rect(65,127,124,93,c,9)+p('M75 127H86V220H75Q65 220 65 210V137Q65 127 75 127Z',sp)+line('M75 144V161','#FFF0CC',4.8)+motif+'</g>';
const eyes=(y,c=ink)=>dot(122,y,4,c)+dot(150,y,4,c);
const motifs=[
 ['Cosmos','小宇宙','#F76051','#D53B33',`<g transform="translate(136 172) rotate(-17)">`+dot(0,0,22,lemon)+p('M-20 -9C-53 -4 -49 12 0 11S52 -6 21 -9L22 -5C44 -1 28 3 0 3S-44 -1 -22 -5Z',white)+'</g>'+star(165,142,10,white)+dot(105,143,3.8,white)+dot(151,203,2.7,white)],
 ['Bunny','小兔子','#F47B84','#D54C56',p('M96 220Q95 195 109 182C90 144 107 125 127 171Q134 169 142 171C153 126 173 137 161 182Q178 195 176 220Z',white)+eyes(198)+line('M133 204L139 210M133 210L139 204',ink,2.7)],
 ['Whale','蓝鲸','#4387E3','#2754AB',p('M96 161C112 156 119 165 119 173C137 145 170 157 172 179C172 199 148 206 127 198Q110 190 110 176Q97 174 96 161Z','#C0ECFF')+p('M117 175Q117 156 130 157Q132 172 117 175M117 185Q141 199 172 179C172 204 135 210 117 185',white)+dot(157,173,3.4,ink)+line('M141 150Q140 143 135 141M148 149Q149 141 156 139',white,4)+dot(103,147,3.3,'#B9E7FF')],
 ['Daisy','雏菊','#389879','#176E5A',Array.from({length:8},(_,i)=>`<g transform="rotate(${45*i} 136 173)">${oval(136,152,9.5,15,0,white)}</g>`).join('')+dot(136,173,14,yellow)],
 ['Moon','月夜','#383B79','#252551',dot(133,172,31,lemon)+dot(147,161,28,'#383B79')+star(154,155,13,white)+star(109,141,6,white)+dot(165,174,3.3,white)+dot(100,187,3.3,white)],
 ['Cat','黑猫','#96DBCD','#429F99',p('M100 220L100 154Q100 145 106 149L121 159Q135 154 149 159L163 149Q169 145 169 153L172 220Z','#23243B')+eyes(182,'#F9DF7A')+p('M131 190H141L136 195Z',pink)+line('M104 190L114 193M104 200L114 198M157 192L165 190M157 198L165 200',white,2.4)],
 ['Berry','草莓','#FFC5D0','#E87E99',p('M135 206C92 176 99 148 134 151C172 148 176 174 145 203Q140 208 135 206Z','#E8394D')+p('M110 144Q125 142 131 150Q129 142 135 135Q143 139 143 149Q151 141 163 145Q160 154 147 156L156 163Q144 165 137 158Q132 166 120 166L125 157Q115 157 110 144Z','#27835C')+[119,132,147,156,127,142,138].map((x,i)=>oval(x,[173,171,170,178,185,183,196][i],2.1,3.1,0,white)).join('')],
 ['Peak','雪山','#78CBE5','#3496BD',dot(157,152,13,'#FFF09C')+p('M86 205L129 147Q132 143 135 147L183 208L170 220H86Z','#3157A0')+p('M110 173L129 147Q132 143 135 147L157 175L142 170L136 177L126 170L120 175Z',white)+p('M86 181Q123 201 164 205L168 220H86Z','#1F4079')+p('M86 209Q137 201 171 181L176 216L169 220H86Z','#337C86')+line('M97 151H111',white,4)],
 ['Pudding','布丁','#AD6849','#784233',oval(136,196,34,7,0,white)+p('M111 190L117 161Q136 150 156 161L162 190Q138 202 111 190Z','#FFDB80')+p('M114 173L117 161Q135 149 156 161L158 170C154 176 148 165 145 176Q143 187 137 177C135 169 124 176 114 173Z','#8C3D26')+p('M124 157Q118 154 124 150Q122 144 134 142C154 149 157 163 124 157Z',white)+dot(143,144,7.5,'#FF6157')],
 ['Ghost','幽灵','#9877D6','#64439F',p('M105 199V169A30 30 0 0 1 165 169V197Q165 205 158 202L149 196L140 203Q136 207 132 203L123 196L112 203Q105 206 105 199Z',white)+oval(125,165,4,6,0,ink)+oval(145,165,4,6,0,ink)+oval(135,179,4,5,0,ink)+star(100,145,8,lemon)+star(169,143,6,lemon)],
 ['Egg','荷包蛋','#F68B39','#CD572C',p('M100 170C103 157 114 161 119 149C124 135 148 139 152 150C156 161 172 156 172 175C172 187 158 187 153 198C148 210 129 208 121 199C111 190 93 191 100 170Z',white)+dot(136,173,17,'#FFA811')+oval(130,165,5,3,-35,'#FFDC69')],
 ['Letter','情书','#496F9D','#2C4E7C',rect(101,151,69,48,'#FFE7C3',5)+p('M102 197L136 169L169 197Q169 199 165 199H106Q103 199 102 197Z','#FFF2D9')+p('M101 155Q101 151 106 151H165Q170 151 170 155L139 179Q136 182 133 179Z',white)+p('M136 170C125 160 114 174 136 188C158 174 146 160 136 170Z','#FA5263')+star(111,139,6,lemon)+star(155,140,8,lemon)],
];
function art([id,name,c,sp,m],dark=false,round=false){const bg=dark?'#20222C':'#FFFCF5';return [round?p(mask,bg):rect(0,0,256,256,bg),face,body,jacket(c,sp,m),hands].join('\n  ')}
function master(row,dark=false){return svg(1024,1024,`\n  <title>奶蛙抱书 · ${row[1]}</title>\n  ${art(row,dark)}\n`,'0 0 256 256')+'\n'}
const sharp=require('sharp');sharp.concurrency(1);
async function draw(){
 const folder='../../rust-reader/web-ui/icons';fs.mkdirSync(folder,{recursive:true});
 const catalog=motifs.map(([id,name])=>[id,name]);
 fs.writeFileSync(folder+'/catalog.mjs','// First entry is the primary iOS icon. Subsequent keys match the alternate asset names.\nexport const covers = '+JSON.stringify(Object.fromEntries(catalog),null,2)+';\n');
 for(const dark of [false,true]){
  let sheet=rect(0,0,1120,1000,dark?'#33343B':'#EEEEE9');
  for(const [i,row] of motifs.entries()){
   const n=row[0]+(dark?'-dark':'');fs.writeFileSync(folder+'/'+n+'.svg',master(row,dark));
   const x=42+i%4*266,y=40+Math.floor(i/4)*321;
   sheet+=group(x,y,236/256,art(row,dark,true))+`<text x="${x+118}" y="${y+276}" fill="${dark?'#F7F7F4':'#25262B'}" text-anchor="middle" font-family="Microsoft YaHei" font-weight="bold" font-size="24">${row[1]}</text>`;
  }
  await sharp(Buffer.from(svg(1120,1000,sheet)),{density:144}).resize(1120).removeAlpha().png().toFile(dark?'Night.png':'Covers.png');
 }
 console.log('12 jackets × 2 appearances. '+catalog.map(r=>r[1]).join(' / '));
}
if(require.main===module)draw().catch(e=>{console.error(e);process.exitCode=1});
module.exports={master,art,motifs};
