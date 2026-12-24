// The server owns site identity and routing. Never infer either from labels or a prior request.
const stages = { browse:'书目', search:'搜索', details:'详情', chapters:'章节', pages:'页清单', first_page:'首图', next_page:'下一页', adapter:'扩展', route:'线路' };
const errors = {
  empty:'无匹配作品', different_sample:'两次样本不同', no_chapters:'无可用章节', no_pages:'无页面',
  no_image:'缺少图片', empty_details:'未取得详情', too_large:'超过解码限制', placeholder:'疑似占位图',
  image:'图片解码失败', no_request:'未观察到网络请求', policy:'按分流规则跳过', auth:'需要登录',
  cloudflare:'需要网页验证', rate_limit:'稍后再试', network:'网络错误', timeout:'超时', not_found:'找不到内容', broken:'扩展异常',
};

export function groupChecks(sources, checks, priorities = {}) {
  const groups = new Map();
  for (const source of sources) {
    const id = source.id;
    const key = checks?.sites?.[id] || `source:${id}`;
    if (!groups.has(key)) groups.set(key, []);
    const row = source.enabled === false ? null : checks?.rows?.[id];
    const rank = source.enabled === false ? 3 : row?.ok ? 0 : row?.status === 'failed' ? 2 : 1;
    groups.get(key).push({ source, row, rank, priority: Number(priorities[id]) || 0 });
  }
  for (const items of groups.values()) {
    items.sort((a,b) => a.rank - b.rank || b.priority - a.priority ||
      (a.row?.latency_ms ?? Infinity) - (b.row?.latency_ms ?? Infinity));
  }
  return groups;
}

export function describeCheck(r) {
  if (!r) return '尚未抽查';
  if (r.ok) return `正文可读 · ${r.pages_ok} 页`;
  const stage = stages[r.failed_stage] || '检测';
  return `${r.pages_ok ? '部分可读 · ' : ''}${stage} · ${errors[r.error_kind] || (r.status === 'unverified' ? '未验证' : '失败')}`;
}

export function renderSourceChecks({ sources, checks, cfg, busy, query, esc, ecosystemLabel, formatRelativeTime }) {
  const groups = groupChecks(sources, checks, cfg.source_priorities);
  const enabled = sources.filter((s) => s.enabled !== false);
  const verified = enabled.filter((s) => checks?.rows?.[s.id]?.ok);
  function route(label) {
    if (label === 'direct') return '直连';
    if (label === 'mixed') return '混合线路';
    if (label?.startsWith('proxy:')) {
      const profile = cfg.proxies?.find((p) => p.id === label.slice(6));
      return profile?.name ? `代理 · ${profile.name}` : '代理';
    }
    return '线路未确认';
  }
  function attempts(row) {
    if (!row) return '';
    return (row.attempts || []).map((attempt) => {
      const label = attempt.route_used ? route(attempt.route_used)
        : attempt.requested_route === 'configured' ? '未发出请求' : `${route(attempt.requested_route)}未测通`;
      const times = Object.entries(attempt.timings || {}).map(([stage,ms]) => `${stages[stage] || stage} ${ms} ms`);
      return `<details class="net-trial"><summary><span>${esc(label)}</span><span>${esc(describeCheck(attempt))}</span>
        ${attempt.ok ? `<b>${esc(attempt.latency_ms)} ms</b>` : ''}</summary>
        <p>${esc(times.join(' · ') || '无可用耗时')}${attempt.width ? ` · ${esc(attempt.width)} × ${esc(attempt.height)}` : ''}</p></details>`;
    }).join('');
  }
  function adapter({source:s, row, priority}) {
    const disabled = s.enabled === false;
    return `<div class="net-adapter" data-source-check="${esc(s.id)}">
      <div class="net-section-head"><div class="net-source-meta"><div class="net-source-name">${esc(s.name)} · ${esc(ecosystemLabel(s.ecosystem))}</div>
      <div class="net-source-id">${esc(s.id)}${row?.checked_at ? ` · ${esc(formatRelativeTime(row.checked_at))}` : ''}</div></div>
      <button type="button" class="btn btn-secondary btn-sm" data-check-source="${esc(s.id)}" ${disabled || busy ? 'disabled' : ''}>${disabled ? '已停用' : row ? '复测' : '检测'}</button></div>
      ${attempts(row)}
      <div class="segmented net-pin-seg" role="group" aria-label="${esc(s.name)} ${esc(ecosystemLabel(s.ecosystem))} 来源偏好">
        ${[[30,'优先用它'],[0,'默认'],[-25,'少用']].map(([val,label])=>`<button type="button" class="segmented-item ${Math.sign(priority) === Math.sign(val) ? 'active' : ''}" aria-pressed="${Math.sign(priority) === Math.sign(val)}" data-pin-source="${esc(s.id)}" data-pin-val="${val}">${label}</button>`).join('')}
      </div></div>`;
  }
  return `<section class="eco-section net-checks">
    <div class="net-section-head"><h3 class="eco-section-title">正文检测</h3>
      <span class="net-check-count" aria-live="polite">${groups.size} 个站点 · ${verified.length} / ${enabled.length} 个已启用来源验证可读</span></div>
    ${sources.length ? `<div class="net-check-query"><input class="input" id="net-check-query" type="search" maxlength="80" autocomplete="off" placeholder="可填书名，留空抽查首页作品" aria-label="检测书名" value="${esc(query)}" ${busy ? 'disabled' : ''}>
      <button type="button" class="btn btn-primary btn-sm" id="net-run-benchmark" ${busy || !enabled.length ? 'disabled' : ''}>${busy ? '正在检测…' : '检测全部'}</button></div>
      <p class="field-hint">每条线路最多读取两页。智能分流会对比直连与所选代理，手动规则和内网地址优先。Mihon 测到的是到服务端的线路。</p>
      <label class="net-auto"><input id="net-auto-check" type="checkbox" ${checks?.enabled ? 'checked' : ''}>运行期间约每小时抽查首页作品，会使用流量</label>
      <div class="net-source-list">${[...groups].map(([key, items]) => {
        const { source, row } = items[0];
        const hostname = key.startsWith('source:') ? '' : key.split('#')[0];
        const title = items.length > 1 && hostname ? hostname : source.name;
        const extra = items.length > 1 ? ` · ${items.length} 个适配器` : ` · ${ecosystemLabel(source.ecosystem)}`;
        const label = source.enabled === false ? '已停用' : describeCheck(row);
        const routeInfo = row?.ok ? `${items.length > 1 ? `${source.name} (${ecosystemLabel(source.ecosystem)}) · ` : ''}${route(row.route_used)} · 首图 ${row.first_page_ms} ms` : '';
        return `<details class="net-site" data-site-key="${esc(key)}" ${groups.size === 1 ? 'open' : ''}>
          <summary><span class="net-site-title">${esc(title)}<small>${esc(extra)}</small></span>
          <span class="net-result ${row?.ok ? 'is-readable' : ''}">${esc(label)}</span>
          ${routeInfo ? `<small class="net-winner">${esc(routeInfo)}</small>` : ''}</summary>
          ${items.map(adapter).join('')}</details>`;
      }).join('')}</div>` : '<p class="field-hint">先在探索页添加漫画来源，再回来检测正文。</p>'}
    </section>`;
}
