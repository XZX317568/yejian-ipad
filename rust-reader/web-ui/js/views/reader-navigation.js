// 桌面与触摸共享一个目录。缩略图只在选中「页面」时创建，保留书签输入草稿。
import { api } from '../api.js';
import { esc, formatRelativeTime, openModal, showToast } from '../state.js';
import { iconHtml } from '../icons.js';
import { haptic } from '../motion.js';
import { getVaultBookIds, isVaultViewActive } from './library-vault.js';

export async function linkedChapters(bookId) {
  const detail = await api.getBookDetail(bookId, { silent: true });
  const hidden = getVaultBookIds();
  const privateBook = hidden.has(bookId) && isVaultViewActive();
  const chapters = (detail?.chapters || []).filter(ch => ch.book_id && ch.page_count > 0
    && hidden.has(ch.book_id) === privateBook);
  if (chapters.every(ch => Number.isFinite(ch.chapter_number))) {
    chapters.sort((a, b) => a.chapter_number - b.chapter_number);
  }
  return chapters;
}

function chapterList(session, toc, origin) {
  let current = -1;
  toc.forEach((item, i) => { if (item.page <= origin) current = i; });
  const row = (name, label, attr, active, completed = false) => `
    <button type="button" class="rd-chapter-row${completed && !active ? ' is-completed' : ''}" ${attr} ${active ? 'aria-current="location"' : ''}>
      <span class="rd-chapter-title">${esc(name)}</span>${label ? `<small class="rd-chapter-meta">${esc(label)}</small>` : ''}
    </button>`;
  const volume = toc.map((t, i) => row(
    t.title || '第 ' + (i + 1) + ' 节',
    '第 ' + (t.page + 1) + ' 页',
    `data-bm-jump="${t.page}"`,
    i === current,
  )).join('');
  const series = session.chapters.length > 1 ? session.chapters.map((c, i) => row(
    c.title || `第 ${c.chapter_number ?? i + 1} 话`,
    i === session.chapterIndex ? '正在读' : (c.completed ? '已读' : (c.page_count ? c.page_count + ' 页' : '')),
    `data-rd-chapter="${i}"`,
    i === session.chapterIndex,
    Boolean(c.completed),
  )).join('') : '';
  const volumeHtml = volume ? `<div class="rd-chapter-list">${volume}</div>` : '';
  const seriesHtml = series ? `<div class="rd-chapter-list">${series}</div>` : '';
  return volumeHtml + (series && volume ? '<h3 class="rd-group-title">其他章节</h3>' : '') + seriesHtml;
}

function thumbnails(session, visible, origin) {
  const marked = new Set(session.bookmarkPages);
  return `<div class="thumb-grid">${session.pages.map((p, i) => {
    const isActive = visible.includes(i);
    const isMarked = marked.has(i);
    return `
    <button type="button" class="thumb-item${isActive ? ' active' : ''}${isMarked ? ' is-bookmarked' : ''}" data-thumb-idx="${i}"
      aria-label="第 ${i + 1} 页${isMarked ? '，已加书签' : ''}" ${i === origin ? 'aria-current="page"' : ''}>
      <span class="thumb-img-wrap">
        <img src="${esc(p.thumb_url || p.url)}" loading="lazy" decoding="async" alt="">
        ${isMarked ? `<span class="thumb-bm-flag" aria-hidden="true">${iconHtml('bookmark-fill', 'icon-sm')}</span>` : ''}
      </span>
      <span class="thumb-num">${i + 1}</span>
    </button>`;
  }).join('')}</div>`;
}

function bookmarkRows(list, origin) {
  if (!list.length) {
    return `<div class="rd-nav-empty">
      <div class="rd-nav-empty-icon" aria-hidden="true">${iconHtml('bookmark', 'icon-lg')}</div>
      <p>还没有书签，记下这一页，随时回来。</p>
    </div>`;
  }
  return `<div class="bookmark-list">${list.map(bm => {
    const page = Number(bm.page ?? bm.page_index);
    const isCurrent = page === origin;
    return `<div class="bookmark-row${isCurrent ? ' is-current' : ''}" data-bm-id="${esc(bm.id)}">
      <button type="button" class="bookmark-body" data-bm-jump="${page}" ${isCurrent ? 'aria-current="page"' : ''}>
        <span class="bookmark-page">
          <span class="bookmark-page-num">第 ${page + 1} 页</span>
          <span class="bookmark-time">${esc(formatRelativeTime(bm.created_at))}</span>
        </span>
        ${bm.excerpt ? `<span class="bookmark-note bookmark-excerpt">“${esc(bm.excerpt)}”</span>` : ''}
        ${bm.note ? `<span class="bookmark-note">${esc(bm.note)}</span>` : ''}
      </button>
      <button type="button" class="icon-btn bookmark-del-btn" data-bm-del="${esc(bm.id)}" aria-label="删除第 ${page + 1} 页书签">${iconHtml('trash', 'icon-sm')}</button>
    </div>`;
  }).join('')}</div>`;
}

function bookmarkForm(session, node, origin, saved) {
  let list = [];
  node.innerHTML = `<form class="rd-nav-notes">
    <input id="bm-excerpt" class="input" placeholder="摘录台词（可选）" aria-label="摘录台词">
    <input id="bm-note" class="input" placeholder="阅读笔记（可选）" aria-label="阅读笔记">
    <button type="submit" class="btn btn-primary" id="bm-add-btn" disabled>${iconHtml('bookmark-fill','icon-sm')}收藏第 ${origin+1} 页</button>
    </form><div id="bm-list-host" role="status">正在读取书签…</div>`;
  const host = node.querySelector('#bm-list-host');
  const add = node.querySelector('#bm-add-btn');
  function sync() {
    if (session.destroyed) return;
    session.bookmarkPages = list.map(b => Number(b.page ?? b.page_index)).filter(Number.isInteger);
    session.scrubberPreview?.updateTicks();
    host.innerHTML = bookmarkRows(list, origin);
  }
  async function load() {
    try {
      const result = await api.getBookmarks(session.bookId, { silent: true });
      list = Array.isArray(result) ? result : result.bookmarks || [];
      sync();
      add.disabled = false;
    } catch {
      host.innerHTML = '<button type="button" class="btn btn-secondary">书签载入失败，点此重试</button>';
      host.querySelector('button').onclick = load;
    }
  }
  load();
  node.querySelector('form').onsubmit = async e => {
    e.preventDefault();
    if (add.disabled || session.destroyed) return;
    const form = e.currentTarget;
    const note = form.querySelector('#bm-note').value.trim();
    const excerpt = form.querySelector('#bm-excerpt').value.trim();
    add.disabled = true;
    try {
      const res = await api.addBookmark({ book_id: session.bookId, page: origin, note, excerpt });
      list.unshift(res.bookmark || res);
      sync();
      form.reset();
      if (!session.destroyed && node.isConnected) {
        haptic('success');
        saved();
        showToast('已收藏当前页书签', 'success');
      }
    } catch (err) { showToast(err?.message || '未能保存书签', 'error'); }
    finally { add.disabled = false; }
  };
  host.addEventListener('click', async e => {
    const btn = e.target.closest('[data-bm-del]');
    if (!btn || btn.disabled || session.destroyed) return;
    btn.disabled = true;
    try {
      await api.deleteBookmark(btn.dataset.bmDel);
      list = list.filter(b => String(b.id) !== btn.dataset.bmDel);
      sync();
      showToast('已删除书签', 'info');
    } catch (err) {
      btn.disabled = false;
      showToast(err?.message || '未能删除书签', 'error');
    }
  });
}

export function openReaderNavigation(session, { tab, visible, jump, chapter, saved }) {
  const origin = session.currentPage;
  const toc = session.comicInfoToc.map(t => ({...t, page:Number(t.page)}))
    .filter(t => Number.isInteger(t.page) && t.page >= 0 && t.page < session.pages.length)
    .sort((a,b) => a.page - b.page);
  const tabs = [];
  if (toc.length || session.chapters.length > 1) tabs.push(['chapters',session.offlineOnly ? '已下载' : '章节']);
  tabs.push(['pages','页面']);
  if (!session.online && session.bookId) tabs.push(['bookmarks','书签']);
  const initial = tabs.some(([name]) => name === tab) ? tab : tabs[0][0];
  const total = session.pages.length;
  openModal({
    title:session.offlineOnly ? '离线目录' : '目录', sheet:true,
    onClose() { if (session.offlineOnly) session.dismissDownloads = null; },
    bodyHtml:`<div class="rd-nav">
      <div class="rd-nav-controls">
        <div class="rd-nav-tabs" role="group" aria-label="查看内容" ${tabs.length===1?'hidden':''}>
          ${tabs.map(([name,label])=>`<button type="button" data-nav-tab="${name}">${label}</button>`).join('')}
        </div>
        <form class="rd-nav-jump">
          <label for="rd-page-no">跳至</label><input id="rd-page-no" inputmode="numeric" type="number" min="1" max="${total}" required value="${origin+1}" aria-label="目标页码">
          <span>/ ${total} 页</span><button class="btn btn-ghost btn-sm" type="submit">前往</button>
        </form>
      </div>
      ${tabs.map(([name])=>`<section hidden data-nav-content="${name}"></section>`).join('')}
    </div>`,
    onMount(panel,close) {
      if (session.offlineOnly) session.dismissDownloads = () => {
        panel.querySelectorAll('img').forEach(img => img.removeAttribute('src'));
        close();
      };
      panel.classList.add('rd-nav-panel');
      const folio = panel.querySelector('.rd-nav');
      const scroller = panel.querySelector('.modal-body');
      function select(name) {
        const active = folio.querySelector(`[data-nav-content="${name}"]`);
        folio.querySelectorAll('[data-nav-tab]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.navTab===name)));
        folio.querySelectorAll('[data-nav-content]').forEach(n=>{n.hidden=n!==active});
        if(name==='pages') active.innerHTML = thumbnails(session,visible,origin);
        if(name==='chapters') active.innerHTML = chapterList(session,toc,origin);
        if(name==='bookmarks'&&!active.children.length) bookmarkForm(session,active,origin,saved);
        scroller.scrollTop = 0;
        // 通用底部抽屉两帧后落位，按实际可见高度定位，避免长卷高亮页留在半屏以下。
        requestAnimationFrame(()=>requestAnimationFrame(()=>{
          if(!active.isConnected||active.hidden||name==='bookmarks')return;
          const current = active.querySelector('[aria-current]');
          if(!current)return;
          const top = folio.querySelector('.rd-nav-controls').getBoundingClientRect().bottom;
          const offset = parseFloat(panel.style.getPropertyValue('--sheet-rest-y')) || 0;
          const bottom = scroller.getBoundingClientRect().bottom - offset;
          const box = current.getBoundingClientRect();
          if(box.bottom>bottom||box.top<top)scroller.scrollTop += (box.top+box.bottom-top-bottom)/2;
        }));
      }
      function go(page) {
        if (session.destroyed || !Number.isInteger(page) || page<0 || page>=total) return;
        close();
        if (page!==origin) jump(page, origin);
      }
      folio.querySelector('.rd-nav-jump').onsubmit=e=>{
        e.preventDefault();go(Number(folio.querySelector('#rd-page-no').value)-1);
      };
      folio.querySelector('#rd-page-no').onfocus=e=>e.target.select();
      folio.addEventListener('click', e=>{
        const b=e.target.closest('button');
        if(!b||session.destroyed)return;
        const data=b.dataset;
        if(data.navTab)select(data.navTab);
        else if(data.thumbIdx!=null||data.bmJump!=null)go(Number(data.thumbIdx??data.bmJump));
        else if(data.rdChapter!=null){
          close();
          const i=Number(data.rdChapter);
          if(i!==session.chapterIndex) chapter(i-session.chapterIndex);
        }
      });
      select(initial);
    },
  });
}
