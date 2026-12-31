import { esc, formatBytes } from '../state.js';

const readingLabels = {
  works: '在线作品', chapters: '章节状态', editions: '版本关联',
  anchors: '画面特征', follows: '追更', skipped: '跳过', conflicts: '冲突',
};
const count = n => Number.isSafeInteger(n) && n >= 0;
const number = n => count(n) ? n.toLocaleString('zh-CN') : '—';
const size = value => Array.isArray(value) ? value.length : value;
const readingValid = r => r == null || (Object.keys(readingLabels).every(key => count(r[key]))
  && (r.unchanged == null || count(r.unchanged)));

export const reconnectNote = '来源扩展需另行安装，账号需重新登录。恢复记录不会下载在线漫画。';

function metrics(rows) {
  return `<dl class="bk-metrics">${rows.map(([label, n]) =>
    `<div><dt>${label}</dt><dd>${number(n)}</dd></div>`).join('')}</dl>`;
}

function readingSection(reading, phase, expected) {
  if (reading == null && !expected) return '<p>此备份不含在线收藏和阅读记录。</p>';
  if (reading == null || !readingValid(reading)) {
    return '<p class="bk-alert">在线记录的分项数量不完整，无法确认处理结果。</p>';
  }
  const verb = { export: '已导出', preview: '预计新增', restore: '实际新增' }[phase];
  const rows = Object.entries(readingLabels).map(([key, label]) => [label, reading[key]]);
  return `<h4>在线收藏和阅读记录 · ${verb}</h4>${metrics(rows.slice(0, 5))}
    ${reading.unchanged ? `<p>已有 ${number(reading.unchanged)} 条相同记录，无需重复写入。</p>` : ''}
    ${reading.skipped || reading.conflicts ? `<p class="bk-alert">跳过 ${number(reading.skipped)} · 冲突 ${number(reading.conflicts)}${reading.conflicts ? ' · 保留本机记录' : ''}</p>` : ''}
    ${phase === 'preview' ? '<p>只补入缺失的在线记录，不覆盖本机已有进度。</p>' : ''}`;
}

// 后端原因可能带绝对路径、来源键或请求信息。仅显示本地化的原因类别。
function reason(entry, fallback) {
  const text = entry?.reason || entry?.error || '';
  if (/chapter identity is not portable/i.test(text)) return '已备份原卷，未导出含临时或敏感信息的章节关联';
  if (/metadata is not portable/i.test(text)) return '书籍信息含临时或敏感内容，未导出';
  if (/already present|same reading state/i.test(text)) return '已存在，阅读进度相同';
  if (/newer|kept local state/i.test(text)) return '本机进度较新，已保留';
  if (/already linked|kept the local link/i.test(text)) return '章节关联冲突，已保留本机关联';
  if (/missing|not found|no such file|does not exist|unavailable/i.test(text)) return '缺少本地文件，请补齐原卷';
  if (/hash|checksum|corrupt|mismatch/i.test(text)) return '校验失败，请检查原卷';
  return fallback;
}

function details(label, items, fallback = '') {
  if (!Array.isArray(items) || !items.length) return '';
  return `<details><summary>${label} · ${number(items.length)}</summary><ul>${items.map(item =>
    `<li>${esc(item?.title || '未命名作品')}${fallback ? ` · ${reason(item, fallback)}` : ''}</li>`
  ).join('')}</ul></details>`;
}

const pendingFields = [
  ['needs_media', '缺少原卷', '请补齐原卷'], ['conflicts', '冲突', '请核对本机记录'],
  ['skipped', '跳过', '未写入，请检查原卷'], ['failures', '失败', '无法导入，请检查备份'],
  ['link_failures', '关联失败', '章节关联未写入'],
];

function pendingSummary(data) {
  const rows = pendingFields.filter(([key]) => size(data[key]) > 0);
  if (!rows.length) return '';
  return `<p class="bk-alert">${rows.map(([key, label]) => `${label} ${number(size(data[key]))}`).join(' · ')}</p>`
    + rows.map(([key, label, hint]) => details(label, data[key], hint)).join('');
}

function report(phase, data, local, expected) {
  const pending = pendingSummary(data);
  const reading = data.reading;
  const warning = data.success === false || data.valid === false || Boolean(data.error || data.reading_error || pending || data.warnings?.length || reading?.skipped || reading?.conflicts)
    || data.complete === false || data.is_complete === false || data.is_fully_restored === false
    || !readingValid(reading) || (expected && reading == null);
  const titles = {
    preview: warning ? '请先核对待处理项' : '预览清单 · 尚未写入',
    export: warning ? '导出结果 · 有待核对项' : '备份已导出',
    restore: warning ? '恢复结果 · 有待处理项' : '恢复完成',
  };
  return {
    warning,
    html: `<section class="bk-report"><h3 class="${warning ? 'bk-alert' : ''}">${titles[phase]}</h3>
      ${local}${pending}
      ${data.warnings?.length ? `<p class="bk-alert">备份提示 · ${number(data.warnings.length)} 项，请核对原卷及记录。</p>` : ''}
      ${data.reading_error ? '<p class="bk-alert">阅读记录未写入，已保留本机进度。检查存储空间后可重试。</p>' : readingSection(reading, phase, expected)}
      <p>${reconnectNote}</p></section>`,
  };
}

export function previewReport(data) {
  const books = data?.book_count ?? data?.books;
  const native = data?.source === 'native';
  const legacy = data?.source === 'legacy_mangayomi';
  const supported = legacy || (native && (data.format == null || data.format === 'yejian-library-backup')
    && (data.version == null || data.version === 1));
  if (!supported || data.valid !== true || data.success === false || data.error || !count(books) || !readingValid(data.reading)
    || data.needs_password || data.requires_password || data.unsupported === true) {
    return { valid: false, html: '<p class="bk-alert">无法恢复此备份。请检查格式、版本和阅读记录，或改用未加密的备份。</p>' };
  }
  const samples = Array.isArray(data.sample_books) ? data.sample_books.slice(0, 5) : [];
  const local = legacy
    ? `<h4>旧版 Mangayomi${books ? ` · ${number(books)} 条记录` : ''}</h4>
      <p>旧备份可能不含原图，缺少原卷的记录会跳过。实际数量以恢复结果为准。</p>`
    : `<h4>页间 ZIP${data.version ? ` · v${data.version}` : ''}</h4>`
      + metrics([['本地书', books], ['设置', data.settings_count], ['章节关联', data.links_count]]);
  const examples = samples.length ? `<p>示例：${esc(samples.join('、'))}</p>` : '';
  return { ...report('preview', data, local + examples, false), valid: true };
}

export function exportReport(data, expected) {
  if (!count(data?.books_exported) || data.error || data.success === false || typeof data.path !== 'string' || !data.path.trim() || !Array.isArray(data.skipped)) {
    throw new Error('导出结果不完整');
  }
  return report('export', data,
    `<p><span class="diag-title">${esc(data.file_name || '页间 ZIP')}</span> · 本地书 ${number(data.books_exported)} 册${count(data.size_bytes) ? ` · ${esc(formatBytes(data.size_bytes))}` : ''}</p>`, expected);
}

export function restoreReport(data, expected) {
  if (!['imported', 'updated', 'skipped', 'failures', 'link_failures'].every(key => Array.isArray(data?.[key]))
    || !count(data.settings_restored) || !count(data.links_restored)) {
    throw new Error('恢复结果不完整');
  }
  const rows = [
    ['新增', data.imported.length], ['更新', data.updated.length],
    ['设置', data.settings_restored], ['章节关联', data.links_restored],
  ];
  if (data.already_present != null) rows.push(['已有', size(data.already_present)]);
  const local = `<h4>${data.source === 'legacy_mangayomi' ? '旧版 Mangayomi' : '本地书'} · 恢复结果</h4>
    ${metrics(rows)}${data.raw_preserved ? '<p>已保留旧版原始记录。</p>' : ''}
    ${details('新增作品', data.imported)}${details('更新作品', data.updated)}`;
  return report('restore', data, local, expected);
}
