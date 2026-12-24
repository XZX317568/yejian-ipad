import { getAuthToken } from '../api.js';
import { esc, store } from '../state.js';
import { waitForMigration } from './migration-progress.js';

const endpoint = id => `/api/migration/library/${encodeURIComponent(id)}/watch`;
const ticket = w => ({ generation: w.generation, revision: w.revision });

async function request(path, method, body, signal) {
  if (signal?.aborted) throw new Error('已取消');
  const headers = { 'Content-Type': 'application/json' };
  const token = getAuthToken();
  if (token) headers['X-Yejian-Token'] = token;
  const controller = new AbortController();
  const stop = () => controller.abort();
  const timer = setTimeout(stop, /\/(check|open)$/.test(path) ? 32000 : 6500);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const response = await fetch(path, {
      method, credentials: 'same-origin', redirect: 'error', signal: controller.signal,
      headers, body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error('请重新核对追更状态。');
    const data = await response.json();
    if (controller.signal.aborted) throw new Error('已取消');
    if (!data || typeof data !== 'object') throw new Error('无法读取追更状态。');
    return data;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

export const watches = {
  async list(signal) {
    const data = await request('/api/migration/updates', 'GET', undefined, signal);
    if (!Array.isArray(data.watches)) throw new Error('无法读取追更状态。');
    return data.watches;
  },
  status: (id, signal) => request(endpoint(id), 'GET', undefined, signal),
  enable: (status, signal) => request(endpoint(status.id), 'PUT', { stamp: status.stamp, ...status.selection }, signal),
  stop: (w, signal) => request(endpoint(w.id), 'DELETE', { generation: w.generation }, signal),
  async check(w, signal) {
    const body = { ticket: ticket(w), attempt: [...crypto.getRandomValues(new Uint32Array(4))].join('-') };
    const path = endpoint(w.id);
    try { return await request(`${path}/check`, 'POST', body, signal); }
    catch (err) {
      if (signal.aborted || err.name === 'AbortError') await request(`${path}/cancel`, 'POST', body).catch(() => {});
      throw err;
    }
  },
  ack: (w, signal) => request(`${endpoint(w.id)}/ack`, 'POST', { ticket: ticket(w), seen: w.pending.map(n => n.id) }, signal),
  open: (w, notice, instance, signal) => request(`${endpoint(w.id)}/open`, 'POST', { ticket: ticket(w), notice, instance }, signal),
};

export function watchIssue(w) {
  if (!w.issue) return '';
  return ({
    short: w.held ? `目录不完整，${w.held} 项变化待核对` : '目录不完整，请稍后重试',
    empty: '来源返回空目录', identity: '作品或章节标识有变化，请核对目录',
    source: '来源停用或已变化，请核对绑定', interrupted: '上次检查尚未完成',
    cancelled: '已取消检查',
    unavailable: '暂时无法读取这部作品', limit: '暂不支持这么长的目录',
    stale: '绑定或阅读位置已变化，请重试',
  })[w.issue] || '暂时无法连接来源';
}

export async function syncWatch(id, signal) {
  if (store.incognito || (await waitForMigration(id)) === false || store.incognito || signal.aborted) {
    throw new Error('请退出无痕模式并先同步本机进度。');
  }
}

export function sameTicket(a, b) {
  return Boolean(a?.generation && a.id === b?.id && a.generation === b.generation && a.revision === b.revision);
}

export async function checkOne(w, signal, stillSelected) {
  await syncWatch(w.id, signal);
  // Draining a pending progress write can invalidate this subscription.
  if (stillSelected && !(await stillSelected(w))) return;
  if (signal.aborted || store.incognito) throw new Error('已取消');
  const { watch } = await watches.check(w, signal);
  if (!watch || watch.id !== w.id || watch.generation !== w.generation || !(watch.revision > w.revision)) {
    throw new Error('未确认检查结果。');
  }
  return watch;
}

const button = (action, label) => `<button class="btn btn-secondary" type="button" data-watch="${action}">${label}</button>`;

export async function mountWatchToggle(host, work, source, signal) {
  const read = async (message = '') => {
    host.innerHTML = '<small>正在读取追更状态…</small>';
    try {
      const state = await watches.status(work.id, signal);
      if (signal.aborted) return;
      const w = state.watch;
      const selection = state.selection;
      const current = state.id === work.id && state.stamp === work.progress?.updated_ms;
      if (!current) {
        host.innerHTML = '<small>进度有变化，请重新打开作品。</small>';
        return;
      }
      if (!w && (!selection?.instance || !source?.enabled || selection.source_id !== source.id
        || selection.version !== source.version || selection.base !== source.base_url)) {
        host.innerHTML = '<small>该绑定暂不支持追更。需要已启用、可核对作品和章节的 JS 来源。</small>';
        return;
      }
      const hint = w ? watchIssue(w) || (w.last_success
        ? w.pending.length ? `有 ${w.pending.length} 话新增，前往「追更」查看` : '已开启，在「追更」手动检查新话'
        : '尚未记录目录，请重试') : '仅向已绑来源查询。这次记录目录，下次起提醒新增章节。';
      host.innerHTML = `<div class="migration-pair">${w ? `${w.issue || !w.last_success ? button('retry','重试检查') : ''}${button('stop','停止追更')}` : button('enable','追更这部')}</div>
        <small role="status">${esc(message || hint)}</small>`;
      host.onclick = async event => {
        const action = event.target.closest('[data-watch]')?.dataset.watch;
        if (!action || signal.aborted) return;
        host.onclick = null;
        host.innerHTML = `<small>${action === 'stop' ? '正在停止…' : '正在核对这部作品的目录…'}</small>`;
        let result = '';
        try {
          if (action === 'stop') {
            await watches.stop(w, signal);
            result = '已停止追更，阅读记录已保留。';
          } else {
            await syncWatch(work.id, signal);
            const item = w || (await watches.enable(state, signal)).watch;
            if (item?.id !== work.id || signal.aborted) throw new Error();
            const updated = await checkOne(item, signal);
            if (!updated.issue && !w?.last_success) result = '已记录当前目录，下次起提醒新增章节。';
          }
        } catch { result = '操作未确认，请核对当前状态后重试。'; }
        finally {
          store.notify('migration-watch');
          if (!signal.aborted) await read(result);
        }
      };
    } catch {
      if (signal.aborted) return;
      host.innerHTML = button('reload', '重新读取追更状态');
      host.onclick = () => { host.onclick = null; return read(); };
    }
  };
  if (!store.incognito) await read();
}
