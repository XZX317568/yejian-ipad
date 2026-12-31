import { iconHtml } from '../icons.js';

// Keep the source form and its draft separate. Enter in this form must never
// submit the publisher search, even while an IME is composing.
export function findBarHtml() {
  return `<section class="fd-find" aria-label="本页查找" hidden>
    <form class="fd-search" role="search" aria-label="本页查找">
      ${iconHtml('search', 'icon-sm')}
      <input type="search" autocomplete="off" aria-label="在本页查找书名或作者" placeholder="本页书名或作者">
      <button type="button">完成</button>
    </form>
    <p role="status"></p>
  </section>`;
}

const fold = value => String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/gu, '');

export function pageIndex(items) {
  const fields = items.map(({ candidates: [first] }) => {
    const { title, authors } = first.manga;
    return [title].concat(authors || []).map(fold);
  });
  return query => {
    const key = fold(query);
    return fields.map(row => row.some(field => field.includes(key)));
  };
}

// Filter in place: no new cover URLs, no renumbering data-work, no grouping
// by name. The page remains mounted behind the detail sheet.
export function findOnPage(root, { items, page }, initial) {
  const bar = root.querySelector('.fd-find');
  const input = bar.querySelector('input');
  const status = bar.querySelector('[role=status]');
  const cards = root.querySelectorAll('.fd-books [data-work]');
  const controls = root.querySelectorAll(':scope > .fd-search, .fd-tools, .fd-result-line, .fd-pager');
  const match = pageIndex(items);
  function update() {
    const hits = match(input.value);
    for (const card of cards) card.hidden = !hits[card.dataset.work];
    const count = hits.filter(Boolean).length;
    status.textContent = `本页查找 · 第 ${page} 页 · ${count ? count + ' / ' + items.length + ' 部' : '本页没有匹配的作品'}`;
  }
  function finish() {
    for (const el of controls) el.hidden = false;
    for (const card of cards) card.hidden = false;
    input.value = '';
    bar.hidden = true;
    root.querySelector('[data-fd="find-page"]')?.focus();
  }
  bar.querySelector('form').onsubmit = e => {
    e.preventDefault();
    update();
    input.blur();
  };
  bar.querySelector('button').onclick = finish;
  input.onkeydown = e => {
    if (e.key === 'Escape' && !e.isComposing) {
      e.preventDefault();
      finish();
    }
  };
  input.oninput = update;
  for (const el of controls) el.hidden = true;
  bar.hidden = false;
  input.value = initial;
  update();
  input.focus();
  input.select();
}
