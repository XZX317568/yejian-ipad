/* ==========================================================================
   页间 v7.1 · 网络分流 · 多代理线路 · CF 自动过盾与聚合选优中心
   - Tab 1：聚合选优策略（均衡/速度/自建库/画质）+ 单源置顶/降权 + 全源测速体检
   - Tab 2：HTTP/HTTPS/SOCKS5 多代理线路 + 全局/按源/按域名精准分流 + 智能直连兜底代理
   - Tab 3：Cloudflare 自动过盾（FlareSolverr /v1 兼容）+ 同源代理透传 + 已过盾域名凭证管理
   ========================================================================== */

import { api } from '../api.js';
import { bridge } from '../bridge.js';
import { iconHtml } from '../icons.js';
import {
  store,
  openModal,
  showToast,
  esc,
  ecosystemLabel,
  healthBadge,
  formatRelativeTime,
} from '../state.js';

const RANK_STRATEGIES = [
  { id: 'balanced', label: '综合均衡（推荐）', desc: '兼顾健康度、延迟、稳定性与封面完整度' },
  { id: 'speed', label: '速度优先', desc: '大幅提高低延迟响应源的排序权重' },
  { id: 'self_hosted', label: '自建库优先', desc: '优先选用本地 OPDS/Komga/Kavita 与 Suwayomi' },
  { id: 'quality', label: '完整度优先', desc: '优先选用含高清封面与完整简介作者信息的源' },
];

const GLOBAL_MODES = [
  { id: 'auto_fallback', label: '智能分流（推荐）', desc: '直连优先，超时/被阻自动切代理并记忆 30 分钟' },
  { id: 'direct', label: '全局直连', desc: '默认直连，仅命中代理规则/单源指定的源走代理' },
  { id: 'proxy', label: '全局代理', desc: '除局域网/本地与直连规则外，默认全部走默认代理' },
];

function routeBadgeText(routeUsed) {
  if (!routeUsed) return '';
  if (routeUsed === 'direct') return '直连';
  if (routeUsed.startsWith('auto->proxy:')) return `自动切代理(${routeUsed.slice(12)})`;
  if (routeUsed.startsWith('proxy:')) return `代理(${routeUsed.slice(6)})`;
  return routeUsed;
}

function defaultNetConfig() {
  return {
    default_mode: 'auto_fallback',
    default_proxy_id: null,
    auto_fallback_timeout_ms: 4500,
    proxies: [],
    source_routes: {},
    domain_rules: [],
    cf_solver: {
      enabled: false,
      solver_url: '',
      timeout_ms: 45000,
      max_auto_retries: 1,
      auto_failover_on_cf: true,
    },
    rank_strategy: 'balanced',
    source_priorities: {},
  };
}

/**
 * 快捷调整单个源的选优偏好权重（+30 首选置顶 / 0 普通 / -25 降权）
 */
export async function quickPinSourcePriority(sourceId, boost) {
  const res = await api.getNetworkConfig();
  const cfg = { ...defaultNetConfig(), ...(res?.config || {}) };
  const priorities = { ...(cfg.source_priorities || {}) };
  if (!boost) delete priorities[sourceId];
  else priorities[sourceId] = Number(boost);
  cfg.source_priorities = priorities;
  await api.putNetworkConfig(cfg);
  store.networkConfig = cfg;
  return cfg;
}

/**
 * 打开「网络分流 · 代理 · 自动过盾与选优中心」弹窗
 */
export function openNetworkCenterModal({ onUpdated = null, initialTab = 'ranking' } = {}) {
  let activeTab = initialTab; // 'ranking' | 'routing' | 'cf'
  let cfg = defaultNetConfig();
  let runtime = {
    auto_solved_total: 0,
    auto_failed_total: 0,
    cleared_hosts: {},
    learned_proxy_hosts: {},
    source_telemetry: {},
  };
  let benchResults = null;
  let benchmarking = false;

  openModal({
    title: '网络分流 · 代理 · 自动过盾与选优中心',
    sheet: true,
    wide: true,
    bodyHtml: `<div id="net-center-body"><div class="empty-state" style="padding:36px 12px;"><div class="spinner"></div><p class="empty-desc" style="margin-top:10px;">正在读取网络与选优配置…</p></div></div>`,
    onMount: async (panel) => {
      const body = panel.querySelector('#net-center-body');

      const load = async () => {
        try {
          const res = await api.getNetworkConfig();
          if (res?.config) cfg = { ...defaultNetConfig(), ...res.config };
          if (res?.runtime) runtime = res.runtime;
          store.networkConfig = cfg;
        } catch {
          // keep defaults
        }
        render();
      };

      const saveConfig = async (toastMsg = '网络与选优配置已保存') => {
        const res = await api.putNetworkConfig(cfg);
        if (res?.config) cfg = { ...defaultNetConfig(), ...res.config };
        if (res?.runtime) runtime = res.runtime;
        store.networkConfig = cfg;
        bridge.haptic('success');
        if (toastMsg) showToast(toastMsg, 'success', 1600);
        render();
        if (typeof onUpdated === 'function') onUpdated(cfg);
      };

      const renderTabsHtml = () => `
        <div class="net-center-tabs" role="tablist" aria-label="网络与选优分区">
          <button type="button" class="net-tab-btn ${activeTab === 'ranking' ? 'is-active' : ''}" role="tab" aria-selected="${activeTab === 'ranking'}" data-net-tab="ranking">
            ${iconHtml('sparkles', 'icon-sm')}<span>聚合选优与测速</span>
          </button>
          <button type="button" class="net-tab-btn ${activeTab === 'routing' ? 'is-active' : ''}" role="tab" aria-selected="${activeTab === 'routing'}" data-net-tab="routing">
            ${iconHtml('server', 'icon-sm')}<span>代理与分流</span>
          </button>
          <button type="button" class="net-tab-btn ${activeTab === 'cf' ? 'is-active' : ''}" role="tab" aria-selected="${activeTab === 'cf'}" data-net-tab="cf">
            ${iconHtml('shield-alert', 'icon-sm')}<span>CF 自动过盾</span>
          </button>
        </div>
      `;

      const renderRankingTab = () => {
        const sources = Array.isArray(store.sources) ? store.sources : [];
        const telemMap = runtime.source_telemetry || {};
        const priorities = cfg.source_priorities || {};

        return `
          <div class="eco-section">
            <h3 class="eco-section-title">智能聚合选优策略</h3>
            <p class="field-hint" style="margin:0 0 10px;">
              全源搜索遇到同一部漫画时，引擎会综合源健康度、实测延迟、历史成功率、封面完整度与你的置顶偏好自动打分（0–100），并自动选择最优源；若首选源失效或撞盾，支持一键/自动无缝切到次优源。
            </p>
            <div class="net-strategy-grid" role="radiogroup" aria-label="选优策略">
              ${RANK_STRATEGIES.map((st) => `
                <button type="button"
                        class="net-strategy-card ${cfg.rank_strategy === st.id ? 'is-active' : ''}"
                        data-rank-strategy="${st.id}"
                        role="radio"
                        aria-checked="${cfg.rank_strategy === st.id}">
                  <span class="net-strategy-name">${esc(st.label)}</span>
                  <span class="net-strategy-desc">${esc(st.desc)}</span>
                </button>
              `).join('')}
            </div>
          </div>

          <div class="eco-section">
            <div class="net-section-head">
              <h3 class="eco-section-title" style="margin:0;">各漫画源实时状态与偏好置顶（${sources.length}）</h3>
              <button type="button" class="btn btn-primary btn-sm" id="net-run-benchmark" ${benchmarking ? 'disabled' : ''}>
                ${iconHtml('refresh', 'icon-sm')}<span>${benchmarking ? '测速体检中…' : '一键全源测速体检'}</span>
              </button>
            </div>

            ${sources.length === 0 ? `<p class="field-hint">尚未接入任何漫画源，请先在「源与仓库管理」添加源。</p>` : `
              <div class="net-source-list">
                ${sources.map((s) => {
                  const hb = healthBadge(s.health);
                  const t = telemMap[s.id] || null;
                  const bRes = Array.isArray(benchResults)
                    ? benchResults.find((x) => x.source_id === s.id)
                    : null;
                  const lat = bRes?.latency_ms ?? t?.avg_latency_ms;
                  const routeLabel = routeBadgeText(bRes?.route_used || t?.last_route_used);
                  const pri = Number(priorities[s.id]) || 0;
                  const rateText = t && t.total_requests > 0
                    ? `${Math.round((t.success_count / t.total_requests) * 100)}% 成功`
                    : '';
                  return `
                    <div class="net-source-row">
                      <div class="net-source-meta">
                        <div class="net-source-name">
                          <span>${esc(s.name)}</span>
                          <span class="badge badge-neutral">${esc(ecosystemLabel(s.ecosystem))}</span>
                          <span class="badge ${hb.cls}">${esc(hb.text)}</span>
                          ${lat != null ? `<span class="badge badge-neutral">${lat}ms</span>` : ''}
                          ${routeLabel ? `<span class="badge badge-accent">${esc(routeLabel)}</span>` : ''}
                          ${rateText ? `<span class="text-muted" style="font-size:11px;">${esc(rateText)}</span>` : ''}
                        </div>
                        <div class="net-source-id">${esc(s.id)}</div>
                      </div>
                      <div class="segmented net-pin-seg" aria-label="设置 ${esc(s.name)} 选优权重">
                        <button type="button" class="segmented-item ${pri > 0 ? 'active' : ''}" data-pin-source="${esc(s.id)}" data-pin-val="30">首选</button>
                        <button type="button" class="segmented-item ${pri === 0 ? 'active' : ''}" data-pin-source="${esc(s.id)}" data-pin-val="0">默认</button>
                        <button type="button" class="segmented-item ${pri < 0 ? 'active' : ''}" data-pin-source="${esc(s.id)}" data-pin-val="-25">降权</button>
                      </div>
                    </div>
                  `;
                }).join('')}
              </div>
            `}
          </div>
        `;
      };

      const renderRoutingTab = () => {
        const proxies = Array.isArray(cfg.proxies) ? cfg.proxies : [];
        const sources = Array.isArray(store.sources) ? store.sources : [];
        const rules = Array.isArray(cfg.domain_rules) ? cfg.domain_rules : [];
        const learnedEntries = Object.entries(runtime.learned_proxy_hosts || {});

        return `
          <div class="eco-section">
            <h3 class="eco-section-title">1. 全局默认分流模式</h3>
            <div class="net-strategy-grid" role="radiogroup" aria-label="全局分流模式">
              ${GLOBAL_MODES.map((m) => `
                <button type="button"
                        class="net-strategy-card ${cfg.default_mode === m.id ? 'is-active' : ''}"
                        data-default-mode="${m.id}"
                        role="radio"
                        aria-checked="${cfg.default_mode === m.id}">
                  <span class="net-strategy-name">${esc(m.label)}</span>
                  <span class="net-strategy-desc">${esc(m.desc)}</span>
                </button>
              `).join('')}
            </div>

            <div class="form-grid-2" style="margin-top:10px;">
              <div class="field-group" style="margin:0;">
                <label class="field-label" for="net-default-proxy">默认代理线路</label>
                <select id="net-default-proxy" class="select">
                  <option value="">自动选取首条启用代理</option>
                  ${proxies.map((p) => `<option value="${esc(p.id)}" ${cfg.default_proxy_id === p.id ? 'selected' : ''}>${esc(p.name)} (${esc(p.url)})</option>`).join('')}
                </select>
              </div>
              <div class="field-group" style="margin:0;">
                <label class="field-label" for="net-fallback-timeout">智能分流直连探测超时（ms）</label>
                <input id="net-fallback-timeout" class="input" type="number" min="1000" max="20000" step="500" value="${Number(cfg.auto_fallback_timeout_ms) || 4500}" />
              </div>
            </div>
            <p class="field-hint" style="margin-top:6px;">
              内网与本地地址（localhost / 127.0.0.1 / 192.168.* / 10.* / *.local）默认永久直连，不会把家里的 Komga、Suwayomi 误送进代理。
            </p>
          </div>

          <div class="eco-section">
            <h3 class="eco-section-title">2. 代理线路管理（支持 HTTP / HTTPS / SOCKS5）</h3>
            <div class="chip-row" style="margin-bottom:8px;">
              <span class="text-muted" style="font-size:11px;align-self:center;">常用本地代理一键填入：</span>
              <button type="button" class="chip" data-proxy-preset="Clash 本地|http://127.0.0.1:7890">Clash :7890</button>
              <button type="button" class="chip" data-proxy-preset="Clash Verge|http://127.0.0.1:7897">Clash Verge :7897</button>
              <button type="button" class="chip" data-proxy-preset="v2rayN HTTP|http://127.0.0.1:10809">v2rayN HTTP :10809</button>
              <button type="button" class="chip" data-proxy-preset="v2rayN SOCKS5|socks5h://127.0.0.1:10808">SOCKS5 :10808</button>
            </div>
            <div class="form-grid-2" style="margin-bottom:8px;">
              <input id="net-proxy-name" class="input" placeholder="线路名称（如：Clash 本地 / 日本节点）" />
              <input id="net-proxy-url" class="input" placeholder="http://127.0.0.1:7890 或 socks5h://127.0.0.1:7891" />
            </div>
            <div class="form-grid-2" style="margin-bottom:8px;">
              <input id="net-proxy-user" class="input" placeholder="用户名（可选）" />
              <input id="net-proxy-pass" class="input" type="password" placeholder="密码（可选）" />
            </div>
            <button type="button" class="btn btn-primary btn-sm" id="net-add-proxy">添加代理线路</button>

            <div style="margin-top:12px;">
              ${proxies.length ? proxies.map((p) => `
                <div class="server-item">
                  <div class="server-item-info">
                    <div class="server-item-name">${esc(p.name)} ${cfg.default_proxy_id === p.id ? '<span class="badge badge-accent">默认</span>' : ''}</div>
                    <div class="server-item-sub">${esc(p.url)}${p.has_auth ? ' · 已配鉴权' : ''}</div>
                  </div>
                  <button type="button" class="btn btn-secondary btn-sm" data-test-proxy="${esc(p.id)}">测通</button>
                  <button type="button" class="icon-btn" data-del-proxy="${esc(p.id)}" aria-label="删除代理线路">${iconHtml('trash', 'icon-sm')}</button>
                </div>
              `).join('') : '<p class="field-hint">尚未添加代理线路（未添加时所有源均自动走直连）。</p>'}
            </div>
          </div>

          <div class="eco-section">
            <h3 class="eco-section-title">3. 按单个漫画源独立分流（直连 / 代理 / 智能兜底）</h3>
            ${sources.length === 0 ? `<p class="field-hint">接入漫画源后，可在这里为每个源单独指定「强制直连」或「走哪条代理线路」。</p>` : `
              <div class="net-source-list">
                ${sources.map((s) => {
                  const rule = (cfg.source_routes && cfg.source_routes[s.id]) || { mode: 'follow', proxy_id: '' };
                  return `
                    <div class="net-source-row">
                      <div class="net-source-meta">
                        <div class="net-source-name"><span>${esc(s.name)}</span><span class="badge badge-neutral">${esc(ecosystemLabel(s.ecosystem))}</span></div>
                        <div class="net-source-id">${esc(s.id)}</div>
                      </div>
                      <div class="net-route-controls">
                        <select class="select net-route-select" data-src-route-mode="${esc(s.id)}">
                          <option value="follow" ${rule.mode === 'follow' ? 'selected' : ''}>跟随全局/域名规则</option>
                          <option value="direct" ${rule.mode === 'direct' ? 'selected' : ''}>强制直连</option>
                          <option value="auto_fallback" ${rule.mode === 'auto_fallback' ? 'selected' : ''}>智能直连兜底代理</option>
                          <option value="proxy" ${rule.mode === 'proxy' ? 'selected' : ''}>强制走代理</option>
                        </select>
                        ${(rule.mode === 'proxy' || rule.mode === 'auto_fallback') && proxies.length ? `
                          <select class="select net-route-select" data-src-route-proxy="${esc(s.id)}">
                            <option value="">默认代理</option>
                            ${proxies.map((p) => `<option value="${esc(p.id)}" ${rule.proxy_id === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
                          </select>
                        ` : ''}
                      </div>
                    </div>
                  `;
                }).join('')}
              </div>
            `}
          </div>

          <div class="eco-section">
            <h3 class="eco-section-title">4. 按域名通配符分流规则</h3>
            <div class="net-domain-add-row">
              <input id="net-domain-pattern" class="input" placeholder="例如：*.mangadex.org 或 *.copymanga.*" />
              <select id="net-domain-mode" class="select" style="width:auto;min-width:130px;">
                <option value="proxy">走代理</option>
                <option value="direct">强制直连</option>
                <option value="auto_fallback">智能兜底</option>
              </select>
              <button type="button" class="btn btn-secondary btn-sm" id="net-add-domain">添加规则</button>
            </div>
            <div style="margin-top:10px;">
              ${rules.length ? rules.map((r, idx) => `
                <div class="server-item">
                  <div class="server-item-info">
                    <div class="server-item-name">${esc(r.pattern)}</div>
                    <div class="server-item-sub">${r.mode === 'direct' ? '强制直连' : (r.mode === 'proxy' ? '走代理' : '智能直连兜底代理')}</div>
                  </div>
                  <button type="button" class="icon-btn" data-del-domain="${idx}" aria-label="删除域名规则">${iconHtml('trash', 'icon-sm')}</button>
                </div>
              `).join('') : '<p class="field-hint">暂无自定义域名规则。</p>'}
            </div>

            ${learnedEntries.length ? `
              <div style="margin-top:12px;padding:10px 12px;border-radius:var(--r-md);background:var(--bg-secondary);">
                <div class="net-section-head">
                  <span style="font-size:12px;font-weight:700;color:var(--ink-2);">已自动学习走代理的域名（${learnedEntries.length}）</span>
                  <button type="button" class="btn btn-ghost btn-sm" id="net-clear-routes">清空路由记忆</button>
                </div>
                <div class="chip-row" style="margin-top:6px;">
                  ${learnedEntries.map(([host, pid]) => `<span class="badge badge-neutral">${esc(host)} → ${esc(pid)}</span>`).join('')}
                </div>
              </div>
            ` : ''}
          </div>
        `;
      };

      const renderCfTab = () => {
        const cf = cfg.cf_solver || defaultNetConfig().cf_solver;
        const cleared = Object.entries(runtime.cleared_hosts || {});

        return `
          <div class="eco-section">
            <h3 class="eco-section-title">Cloudflare 自动过盾引擎（FlareSolverr /v1 兼容）</h3>
            <p class="field-hint" style="margin:0 0 12px;">
              当任意源撞到 Cloudflare 5 秒盾（403/503）时，页间会自动把<strong>该源对应的同一条代理线路</strong>一起交给本地/NAS 上的 FlareSolverr 过盾，拿到 <code>cf_clearance</code> 与匹配的浏览器 UA 后自动注入并透明重试，全程无需人工打断。
            </p>

            <div class="pop-row" style="margin-bottom:10px;">
              <div>
                <div class="pop-label">开启自动过盾透明重试</div>
                <div class="text-muted" style="font-size:11px;">撞盾时自动调用下方过盾服务并持久化 cf_clearance Cookie</div>
              </div>
              <label class="switch">
                <input type="checkbox" id="net-cf-enabled" ${cf.enabled ? 'checked' : ''} />
                <span class="switch-track"></span>
              </label>
            </div>

            <div class="field-group">
              <label class="field-label" for="net-cf-url">FlareSolverr / 自动过盾服务地址</label>
              <div style="display:flex;gap:8px;flex-wrap:wrap;">
                <input id="net-cf-url" class="input" style="flex:1;min-width:220px;" type="url" value="${esc(cf.solver_url || '')}" placeholder="http://127.0.0.1:8191/v1" />
                <button type="button" class="btn btn-secondary btn-sm" id="net-cf-test">测通服务</button>
                <button type="button" class="btn btn-primary btn-sm" id="net-cf-save">保存过盾配置</button>
              </div>
            </div>

            <div class="pop-row" style="margin-top:8px;">
              <div>
                <div class="pop-label">硬盾 / 源失效时自动故障转移（Auto-Failover）</div>
                <div class="text-muted" style="font-size:11px;">聚合卡片点「最优直达」时，若首选源仍被 Turnstile 硬盾阻挡，自动无缝切至次优健康源</div>
              </div>
              <label class="switch">
                <input type="checkbox" id="net-cf-failover" ${cf.auto_failover_on_cf !== false ? 'checked' : ''} />
                <span class="switch-track"></span>
              </label>
            </div>

            <div class="net-cf-stats" style="margin-top:12px;">
              <span class="badge badge-green">自动过盾成功：${runtime.auto_solved_total || 0} 次</span>
              <span class="badge badge-neutral">自动过盾失败：${runtime.auto_failed_total || 0} 次</span>
            </div>
          </div>

          <div class="eco-section">
            <div class="net-section-head">
              <h3 class="eco-section-title" style="margin:0;">已持有过盾凭证的站点（${cleared.length}）</h3>
              ${cleared.length ? `<button type="button" class="btn btn-ghost btn-sm" id="net-clear-all-cf">全部清空</button>` : ''}
            </div>
            <div style="margin-top:10px;">
              ${cleared.length ? cleared.map(([host, ts]) => `
                <div class="server-item">
                  <div class="server-item-info">
                    <div class="server-item-name">${esc(host)}</div>
                    <div class="server-item-sub">过盾时间：${esc(formatRelativeTime(ts))}</div>
                  </div>
                  <button type="button" class="btn btn-secondary btn-sm" data-clear-cf-host="${esc(host)}">清除凭证</button>
                </div>
              `).join('') : '<p class="field-hint">当前暂无已缓存的 cf_clearance 过盾站点（手动网页过盾或自动过盾后会自动记录在这里）。</p>'}
            </div>
          </div>
        `;
      };

      const render = () => {
        body.innerHTML = `
          ${renderTabsHtml()}
          <div class="net-center-panel">
            ${activeTab === 'ranking' ? renderRankingTab() : (activeTab === 'routing' ? renderRoutingTab() : renderCfTab())}
          </div>
        `;
      };

      body.addEventListener('click', async (e) => {
        const tabBtn = e.target.closest('[data-net-tab]');
        if (tabBtn) {
          activeTab = tabBtn.getAttribute('data-net-tab');
          bridge.haptic('light');
          render();
          return;
        }

        const stratBtn = e.target.closest('[data-rank-strategy]');
        if (stratBtn) {
          cfg.rank_strategy = stratBtn.getAttribute('data-rank-strategy');
          await saveConfig('已切换智能聚合选优策略');
          return;
        }

        const pinBtn = e.target.closest('[data-pin-source]');
        if (pinBtn) {
          const sid = pinBtn.getAttribute('data-pin-source');
          const val = Number(pinBtn.getAttribute('data-pin-val')) || 0;
          cfg.source_priorities = { ...(cfg.source_priorities || {}) };
          if (val === 0) delete cfg.source_priorities[sid];
          else cfg.source_priorities[sid] = val;
          await saveConfig(val > 0 ? '已设为首选置顶源' : (val < 0 ? '已降权该源' : '已恢复默认权重'));
          return;
        }

        if (e.target.closest('#net-run-benchmark')) {
          benchmarking = true;
          render();
          try {
            const res = await api.benchmarkSources();
            benchResults = Array.isArray(res?.results) ? res.results : [];
            if (res?.runtime) runtime = res.runtime;
            const okCount = benchResults.filter((r) => r.ok).length;
            showToast(`全源测速体检完成：${okCount} / ${benchResults.length} 个源正常`, 'success', 2000);
          } catch (err) {
            showToast(err?.message || '测速失败', 'error');
          } finally {
            benchmarking = false;
            render();
          }
          return;
        }

        const defModeBtn = e.target.closest('[data-default-mode]');
        if (defModeBtn) {
          cfg.default_mode = defModeBtn.getAttribute('data-default-mode');
          await saveConfig('已更新全局分流模式');
          return;
        }

        const presetBtn = e.target.closest('[data-proxy-preset]');
        if (presetBtn) {
          const [pName, pUrl] = String(presetBtn.getAttribute('data-proxy-preset') || '').split('|');
          const nameInput = body.querySelector('#net-proxy-name');
          const urlInput = body.querySelector('#net-proxy-url');
          if (nameInput) nameInput.value = pName || '';
          if (urlInput) urlInput.value = pUrl || '';
          bridge.haptic('light');
          showToast(`已填入「${pName}」，点「添加代理线路」即可保存`, 'info', 1500);
          return;
        }

        if (e.target.closest('#net-add-proxy')) {
          const name = body.querySelector('#net-proxy-name')?.value.trim() || '自定义代理';
          const url = body.querySelector('#net-proxy-url')?.value.trim() || '';
          const username = body.querySelector('#net-proxy-user')?.value.trim() || null;
          const password = body.querySelector('#net-proxy-pass')?.value.trim() || null;
          if (!url) return showToast('请输入代理地址（如 http://127.0.0.1:7890 或 socks5h://127.0.0.1:7891）', 'error');
          const id = `px_${Date.now().toString(36).slice(-6)}`;
          cfg.proxies = [...(cfg.proxies || []), { id, name, url, username, password, enabled: true }];
          if (!cfg.default_proxy_id) cfg.default_proxy_id = id;
          await saveConfig(`已添加代理线路「${name}」`);
          return;
        }

        const testPxBtn = e.target.closest('[data-test-proxy]');
        if (testPxBtn) {
          const pid = testPxBtn.getAttribute('data-test-proxy');
          testPxBtn.disabled = true;
          try {
            const r = await api.testProxy({ proxy_id: pid });
            if (r?.ok) showToast(`代理连通正常 · 延迟 ${r.latency_ms}ms`, 'success', 2000);
            else showToast(`代理不可用：${r?.error || '连接失败'}`, 'error', 2600);
          } finally {
            testPxBtn.disabled = false;
          }
          return;
        }

        const delPxBtn = e.target.closest('[data-del-proxy]');
        if (delPxBtn) {
          const pid = delPxBtn.getAttribute('data-del-proxy');
          cfg.proxies = (cfg.proxies || []).filter((p) => p.id !== pid);
          if (cfg.default_proxy_id === pid) {
            cfg.default_proxy_id = cfg.proxies[0]?.id || null;
          }
          await saveConfig('已删除代理线路');
          return;
        }

        if (e.target.closest('#net-add-domain')) {
          const pattern = body.querySelector('#net-domain-pattern')?.value.trim().toLowerCase() || '';
          const mode = body.querySelector('#net-domain-mode')?.value || 'proxy';
          if (!pattern) return showToast('请输入域名通配符（如 *.mangadex.org）', 'error');
          cfg.domain_rules = [
            ...(cfg.domain_rules || []).filter((r) => r.pattern !== pattern),
            { pattern, mode, proxy_id: null, note: null },
          ];
          await saveConfig(`已添加域名规则：${pattern}`);
          return;
        }

        const delDomBtn = e.target.closest('[data-del-domain]');
        if (delDomBtn) {
          const idx = Number(delDomBtn.getAttribute('data-del-domain'));
          cfg.domain_rules = (cfg.domain_rules || []).filter((_, i) => i !== idx);
          await saveConfig('已删除域名规则');
          return;
        }

        if (e.target.closest('#net-clear-routes')) {
          const r = await api.clearNetworkCache({ scope: 'routes' });
          if (r?.runtime) runtime = r.runtime;
          showToast('已清空智能路由学习缓存', 'info');
          render();
          return;
        }

        if (e.target.closest('#net-cf-test')) {
          const solverUrl = body.querySelector('#net-cf-url')?.value.trim() || cfg.cf_solver?.solver_url || '';
          if (!solverUrl) return showToast('请先填写过盾服务地址（如 http://127.0.0.1:8191/v1）', 'error');
          const r = await api.testCfSolver({ solver_url: solverUrl });
          if (r?.ok) {
            showToast(`过盾服务就绪（${r.version || r.message || 'OK'} · ${r.latency_ms}ms）`, 'success', 2200);
          } else {
            showToast(`过盾服务连接失败：${r?.error || '请检查地址'}`, 'error', 2600);
          }
          return;
        }

        if (e.target.closest('#net-cf-save')) {
          cfg.cf_solver = {
            ...(cfg.cf_solver || defaultNetConfig().cf_solver),
            enabled: Boolean(body.querySelector('#net-cf-enabled')?.checked),
            solver_url: body.querySelector('#net-cf-url')?.value.trim() || '',
            auto_failover_on_cf: Boolean(body.querySelector('#net-cf-failover')?.checked),
          };
          await saveConfig('Cloudflare 自动过盾配置已保存');
          return;
        }

        if (e.target.closest('#net-clear-all-cf')) {
          const r = await api.clearNetworkCache({ scope: 'cf' });
          if (r?.runtime) runtime = r.runtime;
          showToast('已清空全部过盾站点凭证', 'info');
          render();
          return;
        }

        const clearHostBtn = e.target.closest('[data-clear-cf-host]');
        if (clearHostBtn) {
          const host = clearHostBtn.getAttribute('data-clear-cf-host');
          const r = await api.clearNetworkCache({ scope: 'cf', host });
          if (r?.runtime) runtime = r.runtime;
          showToast(`已清除 ${host} 的过盾凭证`, 'info');
          render();
        }
      });

      body.addEventListener('change', async (e) => {
        if (e.target.id === 'net-default-proxy') {
          cfg.default_proxy_id = e.target.value || null;
          await saveConfig('已更新默认代理线路');
          return;
        }
        if (e.target.id === 'net-fallback-timeout') {
          cfg.auto_fallback_timeout_ms = Math.max(1000, Math.min(20000, Number(e.target.value) || 4500));
          await saveConfig('已更新直连探测超时');
          return;
        }
        if (e.target.id === 'net-cf-enabled' || e.target.id === 'net-cf-failover') {
          cfg.cf_solver = {
            ...(cfg.cf_solver || defaultNetConfig().cf_solver),
            enabled: Boolean(body.querySelector('#net-cf-enabled')?.checked),
            solver_url: body.querySelector('#net-cf-url')?.value.trim() || cfg.cf_solver?.solver_url || '',
            auto_failover_on_cf: Boolean(body.querySelector('#net-cf-failover')?.checked),
          };
          await saveConfig('已更新过盾与故障转移开关');
          return;
        }
        const modeSel = e.target.closest('[data-src-route-mode]');
        if (modeSel) {
          const sid = modeSel.getAttribute('data-src-route-mode');
          const mode = modeSel.value;
          cfg.source_routes = { ...(cfg.source_routes || {}) };
          if (mode === 'follow') {
            delete cfg.source_routes[sid];
          } else {
            const prev = cfg.source_routes[sid] || {};
            cfg.source_routes[sid] = { mode, proxy_id: prev.proxy_id || null };
          }
          await saveConfig('已更新该源独立分流规则');
          return;
        }
        const pxSel = e.target.closest('[data-src-route-proxy]');
        if (pxSel) {
          const sid = pxSel.getAttribute('data-src-route-proxy');
          cfg.source_routes = { ...(cfg.source_routes || {}) };
          const prev = cfg.source_routes[sid] || { mode: 'proxy' };
          cfg.source_routes[sid] = { ...prev, proxy_id: pxSel.value || null };
          await saveConfig('已指定该源专属代理线路');
        }
      });

      await load();
    },
  });
}
