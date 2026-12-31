// A read-only view of one server. Never merge positions by title, or retain
// a page of another server after navigation, retry or a changed search.
import { api } from '../api.js';
import { esc } from '../state.js';
import { iconHtml } from '../icons.js';

// Display local labels, never an address or credentials. Preserve the
// configured order across reloads and use the same alias everywhere.
export function serverLabels(servers, label) {
  const rows=servers.map((s,i)=>({id:s.id,label:label(s,i)}));
  const count=new Map(), used=new Set();
  for(const row of rows)count.set(row.label,(count.get(row.label)||0)+1);
  return rows.map((row,i)=>{
    let name=count.get(row.label)>1 ? row.label+' · '+(i+1) : row.label;
    while(used.has(name))name+=' · '+(i+1);
    used.add(name);
    return {id:row.id,label:name};
  });
}

// Check the local inventory again at each user action. Re-reading the
// upstream shelf would disclose searches and is not needed to detect disable.
export async function shelfSourceReady(entry, signal) {
  const source=entry?.manga?.source_id;
  if (!entry?.available || !source || !entry.serverId) return false;
  const current=await api.getSources({silent:true,signal});
  const matches=current?.sources?.filter(s=>s.id===source) || [];
  return matches.length===1 && matches[0].enabled===true
    && matches[0].server_id===entry.serverId
    && current.suwayomi_servers?.some(s=>s.id===entry.serverId)===true;
}

export function serverDoors(servers) {
  if (!servers.length) return '';
  return `<section class="fd-servers" aria-label="服务器书架">
    <h2>服务器书架</h2><div>${servers.map(({label},i) => `
      <button type="button" data-shelf="${i}">
        ${iconHtml('server')}<span>${esc(label)}</span>${iconHtml('chevron-right','icon-sm')}
      </button>`).join('')}</div>
  </section>`;
}

export function serverPosition(entry, source, manga, chapters) {
  if (!entry || source !== entry.manga.source_id || manga !== entry.manga.key) return null;
  const pos = entry.resume;
  if (!pos || entry.position_unavailable || !entry.available) return null;
  const index = chapters.findIndex(ch => ch.key === pos.chapter_key);
  if (index < 0 || chapters.some((ch,i) => i !== index && ch.key === pos.chapter_key)) return null;
  if (!Number.isSafeInteger(pos.page) || !Number.isSafeInteger(pos.count)
      || pos.page < 0 || pos.count < 0 || (pos.count ? pos.page >= pos.count : pos.page > 0)) return null;
  return { ...pos, index, title: chapters[index].title || pos.title };
}

export function serverResumeHtml(pos, unavailable) {
  if (!pos) return unavailable
    ? '<p class="fd-position-note" role="status">服务器位置已失效，请从目录选择章节。</p>' : '';
  return `<button type="button" data-server-read class="fd-server-position">
    ${iconHtml('server','icon-sm')}<span><strong>${pos.next ? '服务器首个未读' : '从服务器进度续读'}</strong>
    <small>${esc(pos.title)} · 第 ${pos.page + 1}${pos.count ? '/' + pos.count : ''} 页</small></span>
    ${iconHtml('chevron-right','icon-sm')}</button>`;
}

function entryHtml(row, index, cover) {
  const {manga, resume, unread, available} = row;
  const info = !available ? '来源未连接或已停用' : row.position_unavailable ? '上次位置不可用'
    : resume ? (resume.next ? '首个未读 · ' : '') + resume.title + ' · 第 ' + (resume.page + 1) + ' 页'
    : '';
  return `<button type="button" class="fd-server-book" data-shelf-work="${index}" ${available ? '' : 'disabled'}>
    ${cover(manga.source_id, manga)}
    <span class="fd-server-meta"><strong>${esc(manga.title)}</strong>
      <small>${esc([row.source_name, unread ? unread + ' 话未读' : ''].filter(Boolean).join(' · '))}</small>
      ${info ? `<span class="fd-server-page">${esc(info)}</span>` : ''}
    </span>
    ${available ? iconHtml('chevron-right','icon-sm') : ''}
  </button>`;
}

const messages = {
  shelf_auth:'登录信息已失效，请检查服务器设置。',
  shelf_offline:'暂时连不上服务器。连接恢复后可以重试。',
  shelf_unavailable:'此版本不支持服务器书架，仍可按来源浏览。',
  shelf_changed:'服务器已更换或移除，请重新打开发现。',
  shelf_busy:'服务器繁忙，请稍后重试。',
};

export function openServerShelf(root, server, { begin, valid, detail, home, cover, manage, initialQuery = '' }) {
  const get = selector => root.querySelector(selector);
  root.innerHTML = `<header class="fd-line">
    <button type="button" data-shelf-back>返回发现</button>
    <button type="button" data-shelf-refresh>刷新</button></header>
    <section class="fd-server-view" aria-label="服务器书架">
      <small>服务器书架 · Suwayomi</small>
      <h1>${esc(server.label)}</h1>
      <form class="fd-search" role="search">${iconHtml('search','icon-sm')}
        <input type="search" maxlength="200" aria-label="搜索服务器收藏" placeholder="搜索服务器收藏" autocomplete="off">
        <button class="fd-primary" type="submit">搜索</button></form>
      <div class="fd-line"><p role="status"></p><button type="button" data-shelf-reset hidden>清除搜索</button></div>
      <div class="fd-server-list"></div>
      <div class="fd-pager"></div>
    </section>`;
  const input=get('input'), status=get('[role=status]'), grid=get('.fd-server-list'), pager=get('.fd-pager');
  let rows=[], next=null, query='', retryAfter=null, busy=false, total=0, activeList;
  async function load(q, after=null) {
    const signal=activeList=begin();
    opening=null;
    busy=true;
    retryAfter=after;
    if (!after) {
      query=q; rows=[]; next=null; total=0;
      grid.replaceChildren();
    }
    status.textContent=after ? '正在读取更多收藏…' : '正在读取服务器书架…';
    get('[data-shelf-reset]').hidden=!query;
    pager.replaceChildren();
    try {
      const data=await api.getSuwayomiLibrary(server.id,{q,after},{signal,silent:true});
      if (!valid(signal)) return;
      if (!Array.isArray(data?.entries) || !Number.isSafeInteger(data.total)
          || data.entries.some(row=>!row?.manga?.source_id?.startsWith('mihon:'+server.id+':') || !row.manga.key)
          || (data.next && (data.next===after || !data.entries.length))) throw Error('library');
      if (after && total!==data.total) {
        status.textContent='服务器收藏有变动，请刷新书架。';
        pager.innerHTML='<button type="button" data-shelf-refresh>重新加载</button>';
        return;
      }
      const offset=rows.length;
      const html=data.entries.map((row,i)=>entryHtml(row,i+offset,cover)).join('');
      rows=rows.concat(data.entries);next=data.next;total=data.total;
      grid.insertAdjacentHTML('beforeend',html);
      status.textContent=!rows.length ? (query ? '没有匹配的收藏。' : '服务器还没有收藏。')
        : (next ? `已显示 ${rows.length} / ${total} 部` : `${rows.length} 部${query ? '匹配的作品' : '收藏'}`);
      if (next) pager.innerHTML='<button type="button" data-shelf-more>加载更多</button>';
      if (rows.some(row=>!row.available)) pager.insertAdjacentHTML('beforeend',
        '<button type="button" data-shelf-manage>管理来源</button>');
    } catch(err) {
      if (!valid(signal)) return;
      status.textContent=messages[err.code] || '未能读取服务器书架，请重试。';
      pager.innerHTML=err.code==='shelf_unavailable' ? '<button type="button" data-shelf-back>按来源浏览</button>'
        : '<button type="button" data-shelf-retry>重试</button><button type="button" data-shelf-manage>管理来源</button>';
    } finally { if (valid(signal)) busy=false; }
  }
  get('form').onsubmit=event=>{event.preventDefault();load(input.value.trim());};
  input.onsearch=()=>{if(!input.value && query) load('')};
  let opening;
  root.onclick=async event=>{
    const b=event.target.closest('button');
    if (!b || b.disabled) return;
    const d=b.dataset;
    if ('shelfBack' in d) return home();
    if ('shelfRefresh' in d) return load(input.value.trim());
    if ('shelfReset' in d) { input.value=''; return load(''); }
    if ('shelfManage' in d) return manage();
    if ('shelfRetry' in d && !busy) return load(query,retryAfter);
    if ('shelfMore' in d && next && !busy) return load(query,next);
    const row=rows[d.shelfWork];
    if (!row?.available || opening) return;
    const signal=activeList;
    const pick={...row,serverId:server.id};
    opening=b;
    b.setAttribute('aria-busy','true');
    try {
      const ready=await shelfSourceReady(pick,signal);
      if(!valid(signal)||rows[d.shelfWork]!==row)return;
      if(!ready){
        row.available=false;
        b.disabled=true;
        status.textContent='来源已停用或移除，请刷新书架或管理来源。';
        pager.innerHTML='<button type="button" data-shelf-manage>管理来源</button>';
        return;
      }
      return detail(row.manga.source_id,row.manga,{
        primaryMeta:{source_name:server.label + ' · ' + row.source_name}, serverEntry:pick, autoFailover:false,
      });
    } catch {
      if(valid(signal))status.textContent='无法核对漫画来源，请重试。';
    } finally { b.removeAttribute('aria-busy'); if(opening===b) opening=null; }
  };
  input.value = initialQuery;
  return load(initialQuery);
}
