import { esc, formatRelativeTime, store } from '../state.js';
import { openMigrationLibrary, openMigrationWork } from './migration.js';
import { onMigrationSaved } from './migration-progress.js';
import { checkOne, sameTicket, watchIssue, watches } from './migration-watch.js';
import { episodeText, openNotice } from './watch-reading.js';

const action = (id, text, disabled = false, primary = false) =>
  `<button type="button" class="btn btn-${primary ? 'primary' : 'secondary'}" data-watch="${id}" ${disabled ? 'disabled' : ''}>${text}</button>`;

function card(w, busy, error, paused, checking) {
  const count = w.pending.length;
  const message = error || watchIssue(w);
  const summary = w.last_success ? `上次成功检查：${formatRelativeTime(w.last_success)}` : '首次检查只记录目录';
  const review = (w.held_examples || []).map(episodeText).join('、');
  const notices = w.pending.map(n => `<button type="button" data-watch="notice" data-notice="${n.id}" ${paused || busy ? 'disabled' : ''}>${esc(episodeText(n))}</button>`).join('');
  return `<div class="update-group-card migration" data-work="${esc(w.id)}">
    <div class="update-row-top"><div class="update-body">
      <div class="update-title-line"><span class="update-title">${esc(w.title || '迁入作品')}</span></div>
      <small>${esc(summary)}</small>
      ${count ? `<div class="update-pills"><span class="update-pill is-unread">新增 ${count} 话</span></div>` : ''}
    </div>${w.generation ? action('check', busy ? '检查中…' : message || !w.last_success ? '重试' : '检查', paused || checking) : ''}</div>
    ${message ? `<p class="migration-error" role="status">${esc(message)}</p>` : ''}
    ${review ? `<small>待核对 · ${esc(review)}</small>` : ''}
    ${count ? `<div class="migration-list">${notices}</div>` : ''}
    <div class="migration-pair">${action('work', '作品与历史')}${count ? action('ack', '知道了', paused || busy) : action('stop','停止追更', paused || !w.generation)}</div>
    ${count ? `<small>「知道了」仅清除以上提醒，不改阅读进度。</small>${action('stop','停止追更', paused)}` : ''}
  </div>`;
}

// Hold the exact displayed subscriptions. A late local refresh must not add a
// work or transfer an in-flight grant to another subscription of the same ID.
export async function checkSelected(selected, signal, report, current, stillSelected = current) {
  const queue = selected.filter(w => w.generation).slice();
  let next = 0;
  async function worker() {
    while (next < queue.length && !signal.aborted && !store.incognito && !document.hidden) {
      const w = queue[next++];
      if (!current(w)) continue;
      let updated;
      try { updated = await checkOne(w, signal, stillSelected); } catch { /* keep the previous notifications */ }
      if (!signal.aborted && current(w)) report(w, updated);
    }
  }
  await Promise.all([worker(), worker()]);
}

let release;

export function unmountWatches() {
  release?.();
  release = null;
}

export async function mountWatches(host, actions, empty, legacyCheck) {
  unmountWatches();
  const lifecycle = new AbortController();
  const { signal } = lifecycle;
  const live = () => !signal.aborted && host.isConnected && store.route === 'updates';
  let items = [], failed = false, reading = null, batch;
  const busy = new Set(), errors = new Map();
  const observed = new Map();
  const indexOf = w => items.findIndex(row => sameTicket(row, w));
  const current = w => live() && !failed && indexOf(w) >= 0;
  // The feed omits manga_key. Revalidate on the first saved binding and on
  // changes, never on every page. Only the local feed can confirm removal.
  onMigrationSaved(binding => {
    const { id, source_id, manga_key } = binding;
    if (!live()) return;
    const last = observed.get(id);
    // Passive page-one saves can succeed while preserving an older position
    // and binding. The first explicit save must still be checked in that case.
    if (last && last.source_id === source_id && last.manga_key === manga_key
        && (!last.keep_position || binding.keep_position)) return;
    const row = items.find(w => w.id === id);
    if (!row && !reading) return;
    observed.set(id, { ...binding, generation: row?.generation ?? last?.generation });
    invalidate(id);
  }, signal);
  const unsubscribe = store.subscribe(topic => {
    if (topic === 'route' && store.route !== 'updates') unmountWatches();
    if (topic === 'migration-watch' && live()) refresh();
  });
  release = () => { lifecycle.abort(); batch?.abort(); unsubscribe(); };

  function render() {
    if (!live()) return;
    const loading = !!reading;
    const expanded = host.querySelector('details')?.open;
    if (empty) empty.hidden = failed || loading || items.length > 0;
    if (legacyCheck && empty) legacyCheck.hidden = loading || items.length > 0;
    const retry = failed ? `<p class="migration-error">暂时无法读取迁入追更。${items.length ? '以下为上次结果。' : ''}</p>${action('reload','重新读取')}` : '';
    const selected = items.filter(w => w.generation);
    const draw = rows => rows.length ? `<div class="update-groups">${rows.map(w => card(w, busy.has(w.id), errors.get(w.id), failed || store.incognito, !!batch)).join('')}</div>` : '';
    const urgent = w => w.issue || !w.last_success || errors.has(w.id) || w.pending.length;
    const quiet = items.filter(w => !urgent(w));
    const visible = items.filter(urgent).sort((a,b) => b.pending.length-a.pending.length);
    const count = items.reduce((n, w) => n + w.pending.length, 0);
    host.innerHTML = `${loading && !items.length ? '<small>正在读取迁入追更…</small>' : retry}${items.length ? `
      <div class="update-row-top"><strong class="update-body">迁入追更${count ? ` · 新增 ${count} 话` : ''}</strong>
        ${batch ? action('cancel', '取消检查') : action('all', `检查已选（${selected.length}）`, failed || !selected.length || store.incognito, true)}</div>
      ${draw(visible)}
      ${quiet.length ? `<details class="migration-help" ${expanded ? 'open' : ''}><summary>正在追更（${quiet.length}）</summary>${draw(quiet)}</details>` : ''}
      ` : ''}
      ${!failed && !store.incognito ? action('choose', '从迁入书架选择') : ''}
      ${store.incognito ? '<small>无痕模式下已暂停迁入追更。</small>' : ''}`;
  }

  function invalidate(id) {
    items = items.filter(w => w.id !== id);
    busy.delete(id);
    errors.delete(id);
    const pending = refresh();
    render();
    return pending;
  }

  async function refresh() {
    const request = {};
    reading = request;
    try {
      request.result = watches.list(signal);
      const result = await request.result;
      if (!live() || request !== reading) return;
      for (const [id, binding] of observed) {
        if (!result.some(w => w.id === id && w.source_id === binding.source_id && w.generation === binding.generation)) {
          observed.delete(id);
        }
      }
      items = result;
      failed = false;
    } catch {
      if (!live() || request !== reading) return;
      failed = true;
    }
    reading = null;
    render();
  }

  async function stillSelected(w) {
    // A normal page save can briefly hide the same ticket. Preserve the
    // user's check only if that exact subscription returns from the local read.
    if (!current(w) && reading) await reading.result;
    return current(w);
  }

  async function check(rows) {
    if (batch || store.incognito || failed) return;
    batch = new AbortController();
    for (const w of rows) { busy.add(w.id); errors.delete(w.id); }
    render();
    try {
      await checkSelected(rows, batch.signal, (w, updated) => {
        if (updated) items[indexOf(w)] = updated;
        else errors.set(w.id, '检查未确认，请重试');
        busy.delete(w.id);
        render();
      }, current, stillSelected);
    } finally {
      busy.clear();
      batch = null;
      if (live()) await refresh();
    }
  }

  host.onclick = async e => {
    const btn = e.target.closest('[data-watch]');
    if (!btn || btn.disabled || !live()) return;
    const act = btn.dataset.watch;
    if (act === 'reload') { errors.clear(); return refresh(); }
    if (act === 'choose') return openMigrationLibrary(actions);
    if (act === 'cancel') return batch?.abort();
    if (act === 'all') return check(items.filter(w => w.generation));
    const w = items.find(w => w.id === btn.closest('[data-work]')?.dataset.work);
    if (!w) return;
    if (act === 'work') return openMigrationWork(actions,w.id);
    if (failed || store.incognito) return;
    if (act === 'check') return check([w]);
    if (act === 'notice') {
      const n = w.pending.find(n => n.id === Number(btn.dataset.notice));
      if (n) openNotice(actions,w,n);
      return;
    }
    if (act !== 'stop' && act !== 'ack') return;
    btn.disabled = true;
    errors.delete(w.id);
    try {
      if (act === 'stop') {
        await watches.stop(w, signal);
        if (live() && items.some(row => row.id === w.id && row.generation === w.generation)) {
          return invalidate(w.id);
        }
      } else await watches.ack(w, signal);
    } catch {
      if (current(w)) errors.set(w.id,'操作未确认，请核对提醒状态');
    }
    if (live()) await refresh();
  };
  await refresh();
}
