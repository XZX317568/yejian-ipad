// Keep historical links at their original, read-only root. No report copies,
// dummy files or relaxed checker; --review belongs to independent completion.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
const baseline=process.argv[2] || 'D:/Documents/aidoku-next';
const {check}=await import(pathToFileURL(resolve(baseline,'tools/product-check.mjs')));
const stage=check(readFileSync('shelf-habit/candidate/docs/spec/14-product-gaps.md','utf8'));
console.log('候选阶段结构/历史引用核验（历史链接按只读产品根解析）：'+stage.slice(0,2).join(' / '));
console.log('独立证伪与 --review 等待用户另派；未自签最终验收。');
