import { iconHtml } from '../icons.js';
import { esc, store } from '../state.js';
import { sameShelfHabit } from '../shelf-habit-value.js';
import { isOnlineShelfBook } from './online-shelf.js';
import { chapterCaption } from './folio-offline.js';
import { isBookReading, isBookCompleted, pickResumeBooks } from './library-resume.js?sumi=3';

const states = { all: '全部', reading: '在读', unread: '未读', done: '已读' };
const normalize = value => String(value).normalize('NFKC').toLowerCase().trim();
export const shelfView = () => ({ filter:'all', offline:false, query:'', limit:24 });

// Input is the unified, privacy-filtered shelf. Count works, never editions or
// downloads. Text and availability set the scope for every reading-state count.
export function selectBooks(books, view) {
  const counts = { all:0, reading:0, unread:0, done:0 };
  const terms = normalize(view.query).split(/\s+/).filter(Boolean);
  const matches = books.filter(book => {
    if (view.offline && (book.offline_available === false ||
        (isOnlineShelfBook(book) ? !book.offline.length : book.page_count === 0))) return false;
    if (terms.length) {
      const text = normalize([book.title, book.author, book.source_name, book.category,
        ...(book.offline || []).map(c => chapterCaption(c.title,c.chapter_number,c.volume_number))].join(' '));
      if (!terms.every(term => text.includes(term))) return false;
    }
    const state = isBookCompleted(book) ? 'done' : isBookReading(book) ? 'reading' : 'unread';
    counts.all++;
    counts[state]++;
    return view.filter === 'all' || view.filter === state;
  });
  const recent = pickResumeBooks(matches);
  const rest = matches.filter(book => !recent.includes(book));
  return { counts, recent, rest:rest.slice(0,view.limit), remaining:Math.max(0, rest.length - view.limit),
    total:matches.length, offline:view.offline };
}

export function habitTools(view, habit = {}) {
  if (store.incognito) return '<span role="status">无痕中不记住筛选</span>';
  const saved = habit.saved;
  const matches = sameShelfHabit(saved,view);
  const narrowed = view.filter !== 'all' || view.offline || !!view.query;
  const caption = value => states[value.filter] + (value.offline ? ' · 只看离线' : ' · 不限离线');
  return `<span class="folio-habit-copy">${saved ? '常用：' + caption(saved) : '把这组筛选留到下次'}${saved && !matches ? '；当前临时查看' : ''}</span>
    <div class="folio-habit-actions">
      <button type="button" data-action="habit-save"${matches && !habit.busy ? ' disabled' : ''}>${saved ? matches ? '已是常用' : '更新常用' : '记作常用'}</button>
      ${saved && (!matches || view.query) ? '<button type="button" data-action="habit-use">使用常用</button>' : ''}
      ${narrowed ? `<button type="button" data-action="reset">${saved ? '暂看全部' : '查看全部'}</button>` : ''}
      ${saved ? '<button type="button" data-action="habit-cancel">不再记住</button>' : ''}
    </div>
    ${habit.message ? `<span role="status" class="folio-habit-status">${esc(habit.message)}</span>` : ''}
    ${habit.scope && habit.scope !== '设备本地' ? `<small class="folio-habit-scope">${esc(habit.scope)}；换地址不恢复</small>` : ''}`;
}

export function shelfTools(view, counts, habit) {
  return `<div class="folio-toolshelf">
    <div class="folio-find">
      <input type="search" aria-label="搜索藏书" placeholder="书名、作者或来源" autocomplete="off" value="${esc(view.query)}">
      <button type="button" data-action="filter" data-filter="offline" aria-label="只看离线可读" aria-pressed="${view.offline}">
        ${iconHtml('download')}只看离线</button>
    </div>
    <div role="group" aria-label="阅读状态">${Object.entries(states).map(([key, label]) =>
      `<button type="button" data-action="filter" data-filter="${key}" aria-pressed="${view.filter === key}">${label}<span>${counts[key]}</span></button>`).join('')}</div>
    <div class="folio-habit" aria-label="常用筛选">${habitTools(view,habit)}</div>
  </div>`;
}

export function syncShelfTools(root, view, counts, habit) {
  const area = root.querySelector?.('.folio-habit');
  if (area) area.innerHTML = habitTools(view,habit);
  for (const button of root.querySelectorAll('[data-filter]')) {
    const key = button.dataset.filter;
    button.setAttribute('aria-pressed', String(key === 'offline' ? view.offline : key === view.filter));
    if (key !== 'offline') button.querySelector('span').textContent = counts[key];
  }
}
