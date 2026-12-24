import { api } from '../api.js';
import { esc, store } from '../state.js';
import { batchMatcher } from './migration-batch-match.js';
import { originLabel, siteLabel } from './migration-recovery.js';

const limit = 50;
const labels = { ready: '确证候选', manual: '需手选', missing: '查不到', failed: '未完成' };
const readSources = signal => api.getBatchPreviewSources({ signal });

export function batchPreviewGuard(inventory, target) {
  const guard = inventory?.batch_preview_guards?.[target];
  return typeof guard === 'string' && /^[0-9a-f]{64}$/.test(guard) ? guard : '';
}

// 只认手选的那个目标。相同的服务器 ID 可能已指向另一台设备。
function destination(inventory, target) {
  const matches = inventory.sources.filter(s => s.id === target);
  const [source] = matches;
  const guard = batchPreviewGuard(inventory, target);
  if (!guard || matches.length !== 1 || source.enabled !== true || source.installed === false) return null;
  const { id, name, ecosystem, server_id, base_url, lang, version, js_dialect } = source;
  let relay = null;
  if (id.startsWith('mihon:') || ecosystem === 'suwayomi_mihon') {
    const servers = inventory.suwayomi_servers?.filter(s => s.id === server_id) || [];
    if (!server_id || !id.startsWith(`mihon:${server_id}:`) || servers.length !== 1 || !servers[0].base_url) return null;
    // 另一服务器刚同步出同一原源时，先前的唯一性也已失效。
    const raw = id.slice(`mihon:${server_id}:`.length);
    const sameId = inventory.sources.filter(s => /^mihon:[^:\s]+:(-?\d+)$/.exec(s.id)?.[1] === raw).length;
    const { base_url: endpoint, auth_mode, username } = servers[0];
    relay = [endpoint, auth_mode, username, sameId];
  }
  return { source, guard, identity: JSON.stringify([id, guard, name, ecosystem, server_id, relay, base_url, lang, version, js_dialect]) };
}

function plan(works, inventory, choice) {
  const dest = destination(inventory, choice.target);
  if (!dest) return null;
  // 先索引整库（包括已绑定和未展示的作品），再从可查询记录中取最近的 50 部。
  const batch = batchMatcher(works, inventory, choice);
  const eligible = works.map(work => ({ work, payload: batch.request(work) })).filter(item => item.payload);
  eligible.sort(({ work: a }, { work: b }) => Number(!!b.progress) - Number(!!a.progress)
    || (b.progress?.updated_ms || 0) - (a.progress?.updated_ms || 0) || b.updated_ms - a.updated_ms);
  const items = eligible.slice(0, limit);
  const scope = JSON.stringify([dest.identity, items.map(({ work, payload }) => [work.id, work.title, payload.query])]);
  return { batch, items, scope, ...dest, count: eligible.length };
}

function describe(result) {
  if (result.status === 'ready') return '原来源与作品地址唯一一致';
  if (result.status === 'missing') return '所选来源未返回作品';
  if (!result.rows.length) return result.reason;
  const titles = result.rows.slice(0, 2).map(row => row.title).join('、');
  const more = result.rows.length > 2 ? `等 ${result.rows.length} 条` : '';
  return `${result.reason}。候选：${titles}${more}`;
}

// 不调用逐本 checkWork：它会筛掉不完整行，且允许按书名建议匹配。
async function run(current, signal, publish) {
  for (const [i, { work, payload }] of current.items.entries()) {
    if (signal.aborted || store.incognito) return '核对已停止';
    let page, error;
    try {
      page = await api.browseBatchPreviewSource(current.batch.target, payload.query, current.guard, { signal });
    } catch (err) {
      error = err;
    }
    if (signal.aborted || store.incognito) return '核对已停止';
    if (error?.code === 'batch_source_changed') throw error;
    // 服务端守住派发；再检查本机清单里的原源唯一性等匹配前提，过期结果不展示。
    const inventory = await readSources(signal);
    if (signal.aborted || store.incognito) return '核对已停止';
    if (destination(inventory, current.batch.target)?.identity !== current.identity) {
      throw new Error('来源已变化，请返回重新选择。');
    }
    if (error) {
      // 本机 /browse 也会把上游 HTTP 429 包进 502 browse_failed。
      const limited = error.status === 429 || /\b429\b|rate.?limit|too many requests/i.test(error.message);
      publish(i, 'failed', limited ? '来源限制了请求频率' : '查询失败，请稍后再试');
      if (limited) return '来源限流，已停止其余查询';
      if ([0, 401, 403, 404].includes(error.status)) return '来源暂不可用，已停止核对';
      continue;
    }
    const result = current.batch.match(work, payload, page);
    if (result.status === 'skip') return '作品状态已变化，请重新选择';
    publish(i, result.status, describe(result));
  }
}

export function previewBatch(sheet, works, inventory, origin, target, back, shelf) {
  const choice = { format: origin.format, source_id: origin.source_id, target };
  const initial = plan(works, inventory, choice);
  const total = initial?.items.length || 0;
  sheet('批量核对预览', `
    <button type="button" id="batch-back" class="btn btn-secondary">‹ 选择兼容源</button>
    ${total ? `<section class="migration-plan">
      <strong>${esc(originLabel(origin))} → ${esc(siteLabel(initial.source))}</strong>
      <small>最近阅读优先 · ${initial.count > total ? `共 ${initial.count} 部，本次只查前 ${total} 部` : `本次 ${total} 部`}</small>
      <dl id="batch-counts" hidden>${['ready','manual','missing'].map(key =>
        `<div><dt>${labels[key]}</dt><dd id="batch-${key}">0</dd></div>`).join('')}</dl>
    </section>
    <small>只向所选来源发送下列作品的书名或编号。仅预览，不绑定、不改进度。</small>
    <button type="button" id="batch-start" class="btn btn-primary">开始核对 ${total} 部</button>` : ''}
    <p role="status" aria-live="polite"></p>
    <select id="batch-filter" aria-label="筛选核对结果" hidden><option value="">全部结果</option>
      ${Object.entries(labels).map(([key, name]) => `<option value="${key}">${name}</option>`).join('')}</select>
    <button type="button" id="batch-shelf" class="btn btn-secondary" hidden>回迁入书架逐本选择</button>
    <div class="migration-list" id="batch-list"></div>
  `, async ({ $, signal, status }) => {
    const exit = $('#batch-back');
    exit.onclick = back;
    if (!total) return status(initial ? '本组没有待核对的作品。' : '来源不可用，请重新选择。');
    const list = $('#batch-list');
    const start = $('#batch-start');
    const filter = $('#batch-filter');
    const counts = { ready: 0, manual: 0, missing: 0, failed: 0 };
    let done = 0;
    list.innerHTML = initial.items.map(({ work }, i) =>
      `<article id="batch-item-${i}"><strong>${esc(work.title)}</strong><div id="batch-result-${i}"></div></article>`).join('');
    const rows = initial.items.map((_, i) => $(`#batch-item-${i}`));
    function applyFilter() {
      let shown = 0;
      for (const row of rows) {
        row.hidden = !!filter.value && row.dataset.result !== filter.value;
        if (!row.hidden) shown++;
      }
      return shown;
    }
    function publish(i, key, detail) {
      rows[i].dataset.result = key;
      $(`#batch-result-${i}`).innerHTML = `<b>${labels[key]}</b><small>${esc(detail)}</small>`;
      counts[key]++;
      if (key !== 'failed') $(`#batch-${key}`).textContent = counts[key];
      status(`正在核对 ${++done}/${total} 部`);
    }
    start.onclick = async () => {
      if (start.disabled || signal.aborted || store.incognito) return;
      start.disabled = true;
      start.hidden = true;
      exit.textContent = '停止核对并返回';
      status('正在确认来源与作品清单…');
      try {
        const fresh = await api.getMigrationLibrary({ signal });
        if (signal.aborted || store.incognito) return;
        const sources = await readSources(signal);
        if (signal.aborted || store.incognito) return;
        const current = plan(fresh.works, sources, choice);
        if (current?.scope !== initial.scope) return status('来源或作品清单已变化，请返回重新选择。', true);
        $('#batch-counts').hidden = false;
        status(`正在核对 0/${total} 部`);
        const stopped = await run(current, signal, publish);
        if (signal.aborted) return;
        for (let i = done; i < total; i++) {
          rows[i].dataset.result = 'failed';
          $(`#batch-result-${i}`).innerHTML = '<small>未查询</small>';
        }
        const completed = done - counts.failed;
        const pending = total - completed;
        const summary = `${stopped || '核对结束'} · 已完成 ${completed}/${total} 部，${pending} 部未完成。`;
        const showResults = () => {
          const shown = applyFilter();
          status(`${summary}当前显示 ${shown} 部。未保存结果。`, pending > 0);
        };
        filter.onchange = showResults;
        showResults();
        filter.hidden = false;
        $('#batch-shelf').hidden = false;
        $('#batch-shelf').onclick = shelf;
      } catch {
        if (signal.aborted) return;
        $('#batch-counts').hidden = true;
        list.hidden = true;
        status('无法确认当前来源或书单，已停止核对。请返回重新选择。', true);
      } finally {
        if (!signal.aborted) exit.textContent = '‹ 选择兼容源';
      }
    };
  });
}
