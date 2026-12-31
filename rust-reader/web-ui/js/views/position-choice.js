// Do not infer a winner from the page number. Thumbnails are fetched from
// this device only, and only after the reader opens the comparison.
import { api } from '../api.js';
import { esc, openModal, showToast, store } from '../state.js';
import { iconHtml } from '../icons.js';
import { getVaultBookIds } from './library-vault.js';

export function caption(pos) {
  if (!pos) return '清除进度';
  const fraction = Number(pos.page_fraction);
  const offset = fraction > 0 ? ' · 页内 ' + +(fraction * 100).toFixed(2) + '%' : '';
  return '第 ' + (pos.page + 1) + ' 页' + offset;
}

export function positionNotice(books, unavailable, issue) {
  if (store.incognito) return '';
  if (unavailable) return '<div class="folio-row folio-notice" role="status">暂时无法核对两端进度<button type="button" data-action="retry">重试</button></div>';
  const pending = books.filter(b => b.position_choice && !b.offline_private && !b.deleted_at && !b.removed);
  const note = issue === 'unavailable' ? '接力暂时中断。进度保留在本机，正在重试。'
    : issue === 'partial' ? '部分漫画未能接力，请核对两台设备上的原卷。' : '';
  const status = note ? `<p class="position-status" role="status">${note}</p>` : '';
  if (!pending.length) return status;
  const ready = pending.filter(b => !b.position_choice.waiting);
  const book = ready[0] || pending[0];
  const count = ready.length > 1 ? ' · ' + ready.length + ' 本' : '';
  const title = ready.length ? '选择续读位置' + count : '已选择，等待另一台设备确认';
  return status + `<button type="button" class="position-notice" data-action="${ready.length ? 'position-choice' : 'retry'}" data-book="${esc(book.id)}">
    ${iconHtml('book-open')}<span><strong>${title}</strong><small>${esc(book.title || '未命名漫画')}</small></span>
    ${iconHtml(ready.length ? 'chevron-right' : 'refresh')}</button>`;
}

function preview(book, pos, side, label) {
  const image = pos && book.offline_available !== false
    ? `<img alt="" decoding="async" src="${esc(api.readerPageUrl(book.id, pos.page, 600))}">` : '';
  const action = side === 'local' ? '保留本机' : '使用另一端';
  const [page, offset] = caption(pos).split(' · ');
  return `<button type="button" data-pick="keep_${side}" class="position-option" aria-pressed="false">
    <span class="position-image">${image || `<span>${pos ? '原卷不在本机' : '没有阅读记录'}</span>`}
      ${pos && pos.page_fraction > 0 && image ? `<i aria-hidden="true" data-fraction="${Number(pos.page_fraction)}" hidden></i>` : ''}</span>
    <small>${label}</small><strong>${esc(page)}${offset ? `<span>${esc(offset)}</span>` : ''}</strong>
    <span class="position-select">${action}</span>
  </button>`;
}

// object-fit: contain can leave space on either axis. Mark the artwork,
// not that surrounding space, including after rotation or a font resize.
export function progressLine(width, height, naturalWidth, naturalHeight, fraction) {
  const fit = Math.min(width / naturalWidth, height / naturalHeight);
  const w = naturalWidth * fit, h = naturalHeight * fit;
  return { left: (width - w) / 2, top: (height - h) / 2 + h * fraction, width: w };
}

function placeLine(img) {
  const line = img.parentElement?.querySelector('[data-fraction]');
  if (!line || !img.naturalWidth || !img.clientWidth) return;
  const {left, top, width} = progressLine(img.clientWidth, img.clientHeight, img.naturalWidth,
    img.naturalHeight, Number(line.dataset.fraction));
  Object.assign(line.style, {left:left + 'px', top:top + 'px', width:width + 'px'});
  line.hidden = false;
}

export function decision(choice, pick, page, count) {
  if (!['keep_local','keep_remote','edit'].includes(pick)) return null;
  const {conflict_id, revision, local, remote} = choice;
  const body = {conflict_id, revision, local, remote, pick};
  if (pick === 'edit') {
    if (!Number.isInteger(page) || page < 1 || page > count) return null;
    body.edited = {page: page - 1, page_fraction: 0};
  }
  return body;
}

export function comparePositions(book, refresh) {
  const choice = book.position_choice;
  if (!choice || choice.waiting || store.incognito) return;
  let alive = true;
  let unsubscribe, observer;
  openModal({
    title: '选择续读位置',
    bodyHtml: `<div class="position-body">
      <h3>${esc(book.title || '未命名漫画')}</h3>
      <p>两台设备停在不同位置。选好后，两边将从同一处继续。</p>
      <div class="position-pair">
        ${preview(book,choice.local,'local','这台设备')}
        ${preview(book,choice.remote,'remote','另一台设备')}
      </div>
      <label class="position-edit"><span>另选一页</span>
        <input type="number" inputmode="numeric" aria-label="另选一页" min="1" max="${book.page_count}" step="1" placeholder="页码">
        <span>共 ${book.page_count} 页</span>
      </label>
      <div class="position-message" role="status" aria-live="polite"></div>
    </div>`,
    footerHtml: '<button type="button" class="btn btn-secondary" data-modal-close>稍后决定</button><button type="button" data-position-confirm class="btn btn-primary" disabled>确认位置</button>',
    onClose() { alive = false; unsubscribe?.(); observer?.disconnect(); },
    onMount(root, close) {
      root.setAttribute('data-position-compare','');
      const input = root.querySelector('.position-edit input');
      const message = root.querySelector('.position-message');
      const submit = root.querySelector('[data-position-confirm]');
      const options = [...root.querySelectorAll('[data-pick]')];
      let selection, busy = false;
      observer = new ResizeObserver(entries => entries.forEach(e => placeLine(e.target)));
      for (const img of root.querySelectorAll('.position-image img')) {
        const fallback = () => {
          observer.unobserve(img);
          if (img.parentElement) img.parentElement.textContent = '画面暂不可用';
        };
        observer.observe(img);
        img.addEventListener('load', () => placeLine(img), {once:true});
        img.addEventListener('error', fallback, {once:true});
        if (img.complete && !img.naturalWidth) fallback();
      }
      const select = pick => {
        if (busy) return;
        if (pick !== 'edit') input.value = '';
        options.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.pick === pick)));
        selection = decision(choice, pick, input.valueAsNumber, book.page_count);
        submit.disabled = !selection;
        const pos = pick === 'edit' ? selection?.edited : pick === 'keep_local' ? choice.local : choice.remote;
        submit.textContent = selection && !pos ? '确认清除进度' : '确认位置';
        message.textContent = !selection ? '输入 1 到 ' + book.page_count + ' 之间的整页页码。'
          : !pos ? '只清除阅读位置，保留本地漫画。' : '将使用' + caption(pos);
      };
      options.forEach(b => b.onclick = () => select(b.dataset.pick));
      input.oninput = () => select('edit');
      const hidden = () => store.incognito || getVaultBookIds().has(String(book.id)) || store.route !== 'home';
      unsubscribe = store.subscribe(() => {
        if (!alive || !hidden()) return;
        root.hidden = true;
        root.replaceChildren();
        close();
      });
      submit.onclick = async () => {
        if (busy || !selection || !alive) return;
        if (hidden()) { close(); return; }
        busy = submit.disabled = input.disabled = true;
        options.forEach(b => b.disabled = true);
        try {
          const result = await api.choosePosition(book.id, selection);
          if (alive) close();
          showToast(result.waiting ? '已选择，连接后在两端确认' : '续读位置已更新', 'success');
        } catch {
          if (alive) close();
          showToast('进度可能已变化，请刷新后重新选择。', 'info');
        } finally { await refresh(); }
      };
    },
  });
}
