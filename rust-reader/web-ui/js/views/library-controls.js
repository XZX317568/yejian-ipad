// The shelf keeps a single row of actions. Display preferences and filters
// share a disclosure, so changing one never takes space from book artwork.
import { esc, store } from '../state.js';
import { iconHtml } from '../icons.js';
import { headerFrogBadge } from '../mugi.js';

let stopListening;
const SIZE_KEY = 'sumi.library.coverSize';
const SIZES = [['small', '小'], ['standard', '标准'], ['large', '大']];
let coverSize = 'standard';
try {
  const saved = localStorage.getItem(SIZE_KEY);
  if (SIZES.some(([size]) => size === saved)) coverSize = saved;
} catch { /* WebViews may disable storage. Keep the in-memory choice. */ }

export function libraryHeader({ title, home, vault, selecting, empty, filters, categories, counts, active, subtitle }) {
  const selected = [active !== 'all' && filters.find(row => row.id === active)?.label, store.libraryCategory].filter(Boolean);
  const row = (attr, value, label, on, count) => `
    <button type="button" ${attr}="${esc(value)}" class="sumi-choice" aria-pressed="${on}">
      <span>${esc(label)}</span>${count == null ? '' : `<span class="sumi-count">${count}</span>`}
      ${on ? iconHtml('check', 'icon-sm') : ''}
    </button>`;
  const showFilters = !home && !empty;
  const query = !home && store.libraryQuery;
  const collectionMenu = !showFilters ? '' : `
    <details class="sumi-picker">
      <summary aria-label="藏书与显示选项" title="藏书与显示选项" aria-haspopup="dialog">${iconHtml('sliders')}</summary>
      <dialog class="sumi-pop" aria-label="藏书与显示选项">
        <div class="sumi-display">
          <div class="sumi-modes" role="group" aria-label="显示方式">
            ${['grid', 'list'].map((mode, i) => `<button type="button" data-view-mode="${mode}" aria-pressed="${mode === store.libraryViewMode}">${iconHtml(mode, 'icon-sm')}${i ? '列表' : '网格'}</button>`).join('')}
          </div>
          <button type="button" class="sumi-close" aria-label="关闭显示选项">${iconHtml('close', 'icon-sm')}</button>
        </div>
        ${store.libraryViewMode === 'list' ? '' : `<div class="sumi-size">
          <span class="sumi-size-label">封面大小</span>
          <div class="sumi-modes" role="group" aria-label="封面大小">
            ${SIZES.map(([size, label]) => `<button type="button" data-cover-size="${size}" aria-pressed="${size === coverSize}">${label}</button>`).join('')}
          </div>
        </div>`}
        <label class="sumi-sort"><span class="sumi-sort-label">排序</span><select id="lib-sort-select" aria-label="排序方式">
          ${[['recent','最近阅读'],['updated','最近更新'],['title','书名']].map(([value, label]) => `<option value="${value}" ${value === store.librarySort ? 'selected' : ''}>${label}</option>`).join('')}
        </select></label>
        <h2>智能分类</h2>
        <div class="sumi-collections">
          ${filters.map(item => row('data-smart-collection', item.id, item.label, active === item.id, counts[item.id])).join('')}
        </div>
        ${categories.length ? `<h2>分类</h2>${['', ...categories].map(cat => row('data-category', cat, cat || '所有分类', store.libraryCategory === cat)).join('')}` : ''}
      </dialog>
    </details>`;
  return `<header class="page-header sumi-heading-row">
    <div class="page-title-group">
      <div class="sumi-title-with-frog">
        ${!home && !vault && !selecting ? headerFrogBadge() : ''}
        <h1 class="page-title">${esc(title)}</h1>
      </div>
      ${subtitle ? `<p class="page-subtitle">${esc(subtitle)}</p>` : ''}
    </div>
    <div class="sumi-actions">
      ${selecting ? '<button type="button" class="sumi-done" data-action="toggle-select">完成</button>' : `
        ${!empty ? `<button type="button" class="sumi-find" aria-expanded="${!!query}" aria-controls="sumi-lookup" title="搜索书库" aria-label="搜索书库">${iconHtml('search')}</button>` : ''}
        ${collectionMenu}
        ${!vault ? `<button type="button" data-action="import-local" aria-label="导入漫画" title="导入漫画">${iconHtml('plus')}</button>` : ''}
        ${!home ? `<button type="button" data-action="open-library-overflow" aria-label="更多书库操作" aria-haspopup="dialog" title="更多书库操作">${iconHtml('more')}</button>` : ''}`}
    </div>
    ${!empty && !selecting ? `<div id="sumi-lookup" ${query ? '' : 'hidden'}>
      <label class="sumi-input">${iconHtml('search')}<input type="search" autocomplete="off" id="lib-search-input" aria-label="搜索书名、作者或分类" placeholder="搜索书名、作者或分类" value="${esc(query || '')}"></label>
      <button type="button" data-action="clear-search">取消</button>
    </div>` : ''}
    ${showFilters && selected.length ? `<button type="button" class="sumi-filter" data-action="reset-filter" aria-label="清除筛选 ${esc(selected.join(' · '))}"><span>${esc(selected.join(' · '))}</span>${iconHtml('close','icon-sm')}</button>` : ''}
  </header>`;
}

export function bindLibraryHeader(root) {
  stopListening?.();
  const picker = root.querySelector('.sumi-picker');
  const input = root.querySelector('#lib-search-input');
  const field = root.querySelector('#sumi-lookup');
  const trigger = root.querySelector('.sumi-find');
  const grid = root.querySelector('.sumi-library .book-grid');
  if (grid) grid.dataset.coverSize = coverSize;
  const pop = picker?.querySelector('.sumi-pop');
  const summary = picker?.querySelector('summary');
  function position() {
    const anchor = summary.getBoundingClientRect();
    pop.style.setProperty('--anchor-bottom', `${anchor.bottom}px`);
    pop.style.setProperty('--anchor-right', `${document.documentElement.clientWidth - anchor.right - 48}px`);
  }
  function close() {
    if (pop?.open) pop.close();
    if (picker?.open) {
      picker.open = false;
      summary.focus({ preventScroll: true });
    }
    window.removeEventListener('resize', position);
  }
  picker?.addEventListener('toggle', () => {
    if (!picker.isConnected || !picker.open) return close();
    position();
    pop.showModal();
    pop.scrollTop = 0;
    window.addEventListener('resize', position);
  });
  pop?.addEventListener('cancel', e => {
    e.preventDefault();
    close();
  });
  pop?.addEventListener('click', e => {
    // Backdrop clicks target the dialog too. Leave its padding and scrollbar alone.
    if (e.target === pop) {
      const r = pop.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX >= r.right || e.clientY < r.top || e.clientY >= r.bottom) close();
      return;
    }
    const size = e.target.closest('button[data-cover-size]')?.dataset.coverSize;
    if (size && size !== coverSize) {
      coverSize = size;
      if (grid) grid.dataset.coverSize = size;
      for (const button of pop.querySelectorAll('[data-cover-size]')) {
        button.setAttribute('aria-pressed', String(button.dataset.coverSize === size));
      }
      try { localStorage.setItem(SIZE_KEY, size); } catch { /* session only */ }
    }
    if (e.target.closest('.sumi-close, .sumi-choice, [data-view-mode]')) close();
  });
  pop?.addEventListener('change', close);
  trigger?.addEventListener('click', () => {
    if (!input) return;
    field.hidden = false;
    field.scrollIntoView({block: 'nearest'});
    trigger.setAttribute('aria-expanded', 'true');
    input.focus();
  });
  field?.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || e.isComposing || field.hidden) return;
    e.preventDefault();
    field.querySelector('button').click();
  });
  const chips = root?.querySelector?.('.sumi-shelf-chips');
  let stopChipsFade = null;
  if (chips && typeof chips.addEventListener === 'function' && chips.classList) {
    const syncChipsFade = () => {
      const maxScroll = Math.max(0, (chips.scrollWidth || 0) - (chips.clientWidth || 0));
      chips.classList.toggle('is-fade-left', (chips.scrollLeft || 0) > 4);
      chips.classList.toggle('is-fade-right', maxScroll > 4 && (chips.scrollLeft || 0) < maxScroll - 4);
    };
    chips.addEventListener('scroll', syncChipsFade, { passive: true });
    let ro = null;
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(syncChipsFade);
      ro.observe(chips);
    }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(syncChipsFade);
    else syncChipsFade();
    stopChipsFade = () => {
      chips.removeEventListener('scroll', syncChipsFade);
      ro?.disconnect();
    };
  }
  stopListening = () => {
    close();
    stopChipsFade?.();
  };
  return input;
}

export function detachLibraryHeader() {
  stopListening?.();
  stopListening = undefined;
}
