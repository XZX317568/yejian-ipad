// Library-only presentation. Never fetch a page to decorate the shelf: the cover is spoiler-free.
import { iconHtml } from '../icons.js';
import { esc, formatRelativeTime } from '../state.js';
import { extractCoverAmbient } from '../ambient.js';

// Match build_reading_state in yejian-server. An old page anchor survives “mark unread”.
// A rounded percentage (including 100% on a long book) is not a completion signal.
export function isBookCompleted(book) {
  return Boolean(book.completed) && !book.explicitly_unread;
}

export function isBookReading(book) {
  return !book.explicitly_unread && !book.completed &&
    (Number(book.current_page) > 0 || Number(book.last_read_at) > 0);
}

export function shelfPercent(book) {
  if (book?.is_online) {
    if (isBookCompleted(book)) return 100;
    const p = Number(book.progress_percent) || 0;
    if (p > 0) return Math.max(1, Math.min(99, Math.round(p)));
    return 0;
  }
  if (isBookCompleted(book)) return 100;
  if (!isBookReading(book) || !Number(book.page_count)) return 0;
  return Math.max(1, Math.min(99, Math.round(((Number(book.current_page) || 0) + 1) * 100 / book.page_count)));
}

// Input is the already privacy-filtered library. Keep only three candidates even for large libraries.
export function pickResumeBooks(books) {
  const recent = [];
  for (const book of books) {
    if (book.removed || !isBookReading(book) || !(Number(book.page_count) > 0)) continue;
    const lastRead = Number(book.last_read_at) || 0;
    const i = recent.findIndex((other) => lastRead > (Number(other.last_read_at) || 0));
    if (i >= 0) recent.splice(i, 0, book);
    else if (recent.length < 3) recent.push(book);
    if (recent.length > 3) recent.pop();
  }
  return recent;
}

// Show a short issue name on its own line so two editions never look identical.
export function displayBookTitle(raw) {
  const title = String(raw || '未命名漫画');
  const parts = title.match(/^(.{2,})\s+·\s+(.{1,12})$/u);
  if (!parts || [...title].length < 10) return esc(title);
  return `${esc(parts[1])}<span class="sumi-edition">${esc(parts[2])}</span>`;
}

// Keep the original cover markup (including alt, lazy loading and error fallback).
function homeCover(book, renderCover) {
  return renderCover(book.title ? book : { ...book, title: '未命名漫画' });
}

function homeLead(book, renderCover) {
  const id = esc(book.id);
  const title = esc(book.title || '未命名漫画');
  const total = Number(book.page_count);
  const page = Math.min(total, Math.max(1, (Number(book.current_page) || 0) + 1));
  const place = book.is_online
    ? [book.last_chapter_title || book.latest_chapter || '在线追更', total > 1 ? `第 ${page}/${total} 页` : ''].filter(Boolean).join(' · ')
    : `第 ${page} 页，共 ${total} 页`;
  const placeLeft = book.is_online
    ? (book.last_chapter_title ? `${book.last_chapter_title}${total > 1 ? ` · ${page}/${total} 页` : ''}` : (book.unread_count > 0 ? `${book.unread_count} 话未读` : '在线追更'))
    : `${page} / ${total} 页`;
  const byline = book.author || (book.last_read_at ? formatRelativeTime(book.last_read_at) : '');
  const rel = book.last_read_at ? formatRelativeTime(book.last_read_at) : '';
  return `
    <article class="sumi-lead" data-hero-open="${id}">
      <button type="button" class="sumi-lead-art" data-action="hero-read" data-book-id="${id}" aria-label="继续阅读 ${title}">${homeCover(book, renderCover)}</button>
      <div class="sumi-lead-copy">
        <div class="sumi-lead-kicker"><span>${book.is_online ? '在线在读' : '正在读'}</span>${rel ? `<span>${esc(rel)}</span>` : ''}</div>
        <h2 class="sumi-lead-title"><button type="button" class="sumi-name" data-action="hero-detail" data-book-id="${id}" title="${title}" aria-label="查看 ${title} 详情">${displayBookTitle(book.title)}</button></h2>
        ${byline && byline !== rel ? `<div class="sumi-caption">${esc(byline)}</div>` : ''}
        <div class="sumi-place">
          <div class="sumi-place-label"><span>${esc(placeLeft)}</span><span class="sumi-place-pct">${shelfPercent(book)}%</span></div>
          <div class="sumi-line" aria-hidden="true"><div class="sumi-line-fill" style="width:${shelfPercent(book)}%"></div></div>
        </div>
        <div class="sumi-lead-actions">
          <button type="button" class="sumi-continue" data-action="hero-read" data-book-id="${id}" aria-label="继续阅读 ${title}，${esc(place)}">${iconHtml('book-open')}继续阅读</button>
          <button type="button" class="sumi-info" data-action="hero-detail" data-book-id="${id}" aria-label="${title} 作品详情" title="作品详情">${iconHtml('info')}</button>
        </div>
      </div>
    </article>`;
}

function homeVolume(book, renderCover, recent) {
  const id = esc(book.id);
  const title = esc(book.title || '未命名漫画');
  const percent = shelfPercent(book);
  const caption = book.is_online
    ? (book.last_chapter_title || (book.unread_count > 0 ? `${book.unread_count} 话未读` : (book.source_name || '在线')))
    : (recent ? '已读 ' + percent + '%' : (book.author || (percent ? (percent === 100 ? '已读完' : '已读 ' + percent + '%') : '未读')));
  const progressBar = recent && percent > 0 && percent < 100
    ? `<div class="sumi-mini-line" aria-hidden="true"><div class="sumi-mini-line-fill" style="width:${percent}%"></div></div>`
    : '';
  return `
    <article class="sumi-volume" data-hero-open="${id}">
      <button type="button" class="sumi-volume-art" data-action="hero-read" data-book-id="${id}" aria-label="阅读 ${title}">${homeCover(book, renderCover)}</button>
      <button type="button" class="sumi-volume-title" title="${title}" data-action="hero-detail" data-book-id="${id}" aria-label="作品详情 ${title}">
        <span class="sumi-volume-name">${displayBookTitle(book.title)}</span>
        <span class="sumi-caption">${esc(caption)}</span>
        ${progressBar}
      </button>
    </article>`;
}

// Already filtered by the library, including vault membership and removal.
export function renderHomeShelf(recent, others, renderCover) {
  const [lead, ...next] = recent;
  if (!lead && !others.length) return '';
  return `
    <div class="sumi-shelves">
      ${lead ? `<section class="sumi-current" aria-label="继续阅读">
        ${homeLead(lead, renderCover)}
        ${next.length ? `<div class="sumi-recent"><h2 class="sumi-heading">最近在读</h2>
          ${next.map(book => homeVolume(book, renderCover, true)).join('')}
        </div>` : ''}
      </section>` : ''}
      ${others.length ? `<section class="sumi-section" aria-label="更多藏书">
        <div class="sumi-section-heading">
          <h2 class="sumi-heading">${lead ? '更多藏书' : '我的藏书'}</h2>
          <button type="button" class="sumi-browse" data-sumi-library>查看全部 ${iconHtml('chevron-right', 'icon-sm')}</button>
        </div>
        <div class="sumi-arrivals">${others.slice(0, 12).map(book => homeVolume(book, renderCover, false)).join('')}</div>
      </section>` : ''}
    </div>`;
}

export function prepareHomeShelf(container) {
  const lead = container?.querySelector?.('.sumi-lead');
  const img = lead?.querySelector?.('.sumi-lead-art .book-cover > img');
  if (img) {
    const sample = () => {
      if (!img.isConnected || !img.naturalWidth) return;
      extractCoverAmbient(img).then(palette => {
        if (!lead.isConnected || !palette || palette.fallback) return;
        lead.style.setProperty('--sumi-hue', palette.hex);
        if (palette.cssLight) lead.style.setProperty('--sumi-glow-light', palette.cssLight);
        if (palette.cssDark) lead.style.setProperty('--sumi-glow-dark', palette.cssDark);
        lead.classList?.add('has-ambient-hue');
      }).catch(() => {});
    };
    if (img.complete) sample(); else img.addEventListener('load', sample, { once: true });
  }

  const rail = container?.querySelector?.('.sumi-arrivals');
  if (rail && typeof rail.addEventListener === 'function' && rail.classList) {
    const syncRailFade = () => {
      if (!rail.isConnected) return;
      const maxScroll = Math.max(0, (rail.scrollWidth || 0) - (rail.clientWidth || 0));
      rail.classList.toggle('is-fade-left', (rail.scrollLeft || 0) > 4);
      rail.classList.toggle('is-fade-right', maxScroll > 4 && (rail.scrollLeft || 0) < maxScroll - 4);
    };
    rail.addEventListener('scroll', syncRailFade, { passive: true });
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(() => {
        if (!rail.isConnected) {
          ro.disconnect();
          return;
        }
        syncRailFade();
      });
      ro.observe(rail);
    }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(syncRailFade);
    else syncRailFade();
  }
}
