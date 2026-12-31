// Run from any directory. Only validate checkable claims, never score product quality.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(import.meta.url);
const root = resolve(dirname(here), '..');
const spec = resolve(root, 'docs/spec');
const file = '14-product-gaps.md';
export const board = () => readFileSync(resolve(spec, file), 'utf8');
const axes = ['真实漫画源兼容广度','阅读体验','界面设计','书架与追更','离线能力','双端原生体验'];
const link = /\[[^\]]+\]\(([^)]+)\)/g;
const normalize = text => text.normalize('NFKC').replace(/\s+/g, '').toLowerCase();

function inside(dir, path) {
  const rel = relative(dir, path);
  return !rel.startsWith('..') && !isAbsolute(rel);
}
function report(target) {
  if (!target || !/^\.\.\/\.\.\/reports\/[^#\\]+\.md(?:#L\d+)?$/.test(target)) return false;
  const path = resolve(spec, target.split('#')[0]);
  const reports = resolve(root,'reports');
  return inside(reports,path) && statSync(path,{throwIfNoEntry:false})?.isFile() &&
    inside(realpathSync(reports),realpathSync(path));
}

function requireThat(valid, why) {
  if (!valid) throw Error(why);
}
function table(section, header) {
  const lines = section.split('\n').map(l => l.trim()).filter(l => l.startsWith('|'));
  requireThat(lines[0] === header && /^\|(?: *:?-{3,}:? *\|){5}$/.test(lines[1]), '表头缺失或列序不符：' + header);
  return lines.slice(2).map(line => {
    const cells = line.split('|').slice(1,-1).map(s => s.trim());
    requireThat(cells.length === 5 && cells.every(Boolean), '五列须填全：' + line);
    return cells;
  });
}
function field(section, key) {
  const prefix = '- ' + key + '：';
  const fields = section.split('\n').map(l => l.trim()).filter(l => l.startsWith(prefix));
  requireThat(fields.length === 1, '缺少或重复：' + key);
  const value = fields[0].slice(prefix.length).trim();
  requireThat(value && !/^(待填|待补|待定|TODO|[-—])$/i.test(value), '缺少：' + key);
  return value;
}

export function check(text, review = false) {
  const sections = text.replaceAll('\r','').split(/^## /m);
  const section = name => {
    const parts = sections.filter(s => s.startsWith(name));
    requireThat(parts.length === 1, '缺少或重复：' + name);
    return parts[0];
  };
  const rows = table(section('六项对照'), '| 维度 | 对 Aidoku | 对 Mihon | 竞品锚点与页间证据 | 下一决定性动作 |');
  requireThat(rows.length === axes.length && axes.every(axis => rows.some(r => r[0] === axis)), '六项维度必须各出现一次');
  const refs = new Map([...text.matchAll(/^\[(\w+)\]: (https:\/\/\S+)/gm)].map(([,k,url]) => [k,url]));
  for (const [axis, a, m, evidence] of rows) {
    for (const status of [a,m]) {
      if (status === '未验证' || status === '落后') continue;
      const verdict = status.match(/^(持平|领先)(?: \[[^\]]+\]\(([^)]+)\))?$/);
      requireThat(verdict, axis + '：状态非法');
      requireThat(report(verdict[2]), axis + '：持平或领先须附同条件对照报告');
    }
    const citations = [...evidence.matchAll(/\]\[(\w+)\]/g)].map(([,k]) => refs.get(k));
    requireThat(citations.every(Boolean) && citations.some(x => x.startsWith('https://aidoku.app/')) &&
      citations.some(x => /^https:\/\/(mihon\.app\/|github\.com\/mihonapp\/mihon\/)/.test(x)), axis + '：须引用双方官方出处');
    requireThat([...evidence.matchAll(link)].some(([,path]) => !path.includes(':')), axis + '：缺页间证据');
  }
  const focus = section('当前主验收');
  const current = ['阶段','维度','最大差距','用户收益','验收动作'].map(k => field(focus,k));
  requireThat(axes.includes(current[1]), '主验收须落到六项维度之一');
  const issues = new Set();
  const backlog = table(section('局部待办池'), '| 问题 | 连续轮次 | 处置 | 责任模块 | 恢复条件 |');
  for (const [issue, turns, state] of backlog) {
    // A stable ID survives rewording. Also catch the same text filed under a second ID.
    const keys = issue.split(' · ').map(normalize);
    requireThat(keys.every(k => k && !issues.has(k)), issue + '：根因重复，合并轮次');
    keys.forEach(k => issues.add(k));
    requireThat(/^(历史|[1-9]\d*)$/.test(turns) && /^(推进|待办)$/.test(state), issue + '：轮次或处置非法');
    requireThat(turns === '1' || state === '待办', issue + '：两轮未解决须转待办');
    requireThat(state !== '待办' || !keys.some(k => normalize(current[0]).includes(k)), issue + '：待办不得充当主验收');
  }
  const recap = section('阶段复盘');
  if (review) {
    const inputs = new Set();
    for (const key of ['改前','改后','独立证伪','剩余差距','下一步']) {
      const value = field(recap, key);
      const targets = [...value.matchAll(link)].map(m => m[1]);
      if (key === '独立证伪') requireThat(targets.some(report), '缺独立证伪报告');
      if (key.startsWith('改')) {
        const local = targets.filter(t => !t.includes(':')).map(t => resolve(spec,t));
        requireThat(local.length, key + '缺本地对照证据');
        if (key === '改前') local.forEach(t => inputs.add(t));
        else requireThat(local.some(t => !inputs.has(t)), '改前和改后须有不同的文件或证据行');
      }
    }
  }
  for (const [,target] of text.matchAll(link)) {
    if (target.startsWith('https://')) continue;
    const [name,line] = target.split('#L');
    const path = resolve(spec, name);
    requireThat(inside(root,path) && statSync(path,{throwIfNoEntry:false})?.isFile(), '证据不存在：' + target);
    if (line !== undefined) requireThat(/^[1-9]\d*$/.test(line) &&
      readFileSync(path,'utf8').split('\n')[Number(line)-1]?.trim(), '证据行无效：' + target);
  }
  return current;
}

if (process.argv[1] && resolve(process.argv[1]) === here) {
  try {
    requireThat(process.argv.slice(2).every(v => v === '--review'), '用法：node tools/product-check.mjs [--review]');
    for (const name of ['AGENTS.md','docs/spec/00-index.md','docs/spec/09-build-test-and-acceptance.md']) {
      const entry = readFileSync(resolve(root,name),'utf8');
      requireThat(entry.includes('product-check.mjs') && entry.includes(file), name + ' 未接入看板与检查');
    }
    const review = process.argv.includes('--review');
    const text = board();
    const [stage,axis,gap,value,path] = check(text, review);
    console.log((review ? '复盘' : '开工') + '结构检查通过 · ' + axis + ' / ' + stage);
    const next = text.match(/^- 下一步：(.+)$/m);
    if (next && !review) console.log('上阶段已有复盘。先重读目标和看板，核对下一步：' + next[1]);
    else console.log('差距：' + gap + '\n收益：' + value + '\n验证：' + path);
  } catch (error) {
    console.error('产品门禁：' + error.message);
    process.exitCode = 1;
  }
}
