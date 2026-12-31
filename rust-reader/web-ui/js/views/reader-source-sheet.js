import {api} from '../api.js';
import {esc,openModal,store} from '../state.js';
import {createSearch} from './folio-search.js';
import {canSeekEdition,checkRescue,rescueHits,rescueScope} from './reader-rescue.js';

function label(c) {
  const m = c.manga;
  return [m.title, m.authors?.join(' / ') || m.author].filter(Boolean).join(' · ');
}

function choice(c, attribute, action, note) {
  return `<button type="button" class="rescue-row" ${attribute}>
    <span><strong>${esc(c.source_name || c.source_id)}</strong><small>${esc(note)}</small></span>
    <span class="rescue-action">${action}</span></button>`;
}

export function showSourceSheet(session, page, current, select) {
  const controller = new AbortController();
  const {signal} = controller;
  const available = () => current() && !signal.aborted && canSeekEdition(session,store.incognito);
  const known = session.backupCandidates;
  const undo = session.undoSwitch;
  openModal({
    title:'换源续读', sheet:'scroll',
    bodyHtml:`<section class="reader-rescue">
      <p class="rescue-current"><strong>${esc(session.title)}</strong>
        <span>${esc([session.sourceName,session.chapterTitle,'第 '+(page+1)+' 页'].filter(Boolean).join(' · '))}</span>
      </p>
      ${undo ? `<button type="button" class="btn btn-secondary" data-undo-switch>
        撤销换源 · 回到 ${esc(undo.sourceName || undo.sourceId)} 第 ${undo.startPage+1} 页</button>` : ''}
      ${known.map((c,i)=>choice(c,'data-reader-pick-src="'+i+'"','切换',c.source_id)).join('')}
      ${available() ? `<div class="rescue-lookup">
        <div data-rescue-scope></div>
        <button type="button" class="btn btn-primary" data-rescue-search hidden>搜索其他来源</button>
        <p role="status" data-rescue-status>正在查看本机来源…</p>
        <div data-rescue-results></div>
      </div>` : ''}
    </section>`,
    onClose:()=>controller.abort(),
    onMount(panel,close) {
      panel.dataset.rescuePanel='';
      const get = selector=>panel.querySelector(selector);
      const live = () => current() && !signal.aborted && panel.isConnected && !panel.closest('.is-closing');
      const go = action => {
        if (!live()) return;
        controller.abort();
        close();
        select(action);
      };
      get('[data-undo-switch]')?.addEventListener('click',()=>go({undo:true}));
      panel.querySelectorAll('[data-reader-pick-src]').forEach((el,i)=>{
        el.onclick=()=>go({manual:known[i],page});
      });
      const status = get('[data-rescue-status]');
      if (!status) return;
      const scope = get('[data-rescue-scope]');
      const search = get('[data-rescue-search]');
      const results = get('[data-rescue-results]');
      const active = () => live() && available();
      let checking=false;

      async function load() {
        search.hidden=true;
        try {
          const response=await api.getSources({silent:true,signal});
          if (!active()) return;
          const {original,others}=rescueScope(session,response.sources);
          if (!others.length) {
            status.textContent='没有其他可用的同语种来源。可在「发现」添加来源。';
            return;
          }
          scope.innerHTML=`<details><summary></summary>
            ${others.map(s=>`<label><input type="checkbox" checked>${esc(s.displayName)}</label>`).join('')}
          </details>`;
          const boxes = [...scope.querySelectorAll('input')];
          const selected = () => others.filter((s,i)=>boxes[i].checked);
          function update() {
            const n=selected().length;
            scope.querySelector('summary').textContent=n===1
              ? '搜索范围 · '+selected()[0].displayName
              : '搜索范围 · '+n+' 个来源';
            search.disabled=!n;
            status.textContent=n?'仅向所选来源发送书名。':'请先选择一个来源。';
            results.replaceChildren();
            search.textContent='搜索其他来源';
            search.className='btn btn-primary';
          }
          scope.onchange=update;
          update();
          search.hidden=false;
          search.onclick=async()=>{
            if(!active() || checking || search.disabled) return;
            const chosen=selected();
            if(!chosen.length)return;
            search.disabled=true;
            search.textContent='正在搜索…';
            boxes.forEach(box=>box.disabled=true);
            scope.querySelector('details').open=false;
            const query=createSearch(session.title,chosen);
            const shown = new Set();
            results.replaceChildren();
            const render=({rows,done,total,failed})=>{
              if(!active() || checking)return;
              // A slow source must not move or replace a button under a finger.
              const fresh=rows.filter(row=>row.entries && !shown.has(row.id));
              for(const row of fresh)shown.add(row.id);
              const hits=rescueHits(original,chosen,fresh,known);
              const completed=done===total;
              const n=results.childElementCount+hits.length;
              const count=n?'找到 '+n+' 个待核对版本':'没有找到其他匹配版本';
              status.textContent=(completed ? (failed===total?'搜索失败':count) : '已搜索 '+done+' / '+total)
                +(failed?' · '+failed+' 个来源未响应':'');
              hits.forEach(({hit,match,displayName})=>{
                const action=choice({...hit,source_name:displayName},'data-rescue-pick="'+results.childElementCount+'"',
                  '核对画面',label(hit)+(match==='title'?' · 仅书名匹配':''));
                results.insertAdjacentHTML('beforeend',action);
                const el=results.lastElementChild;
                el.onclick=async()=>{
                  if(!active() || checking || !el.isConnected)return;
                  checking=true;
                  search.disabled=true;
                  boxes.forEach(box=>box.disabled=true);
                  status.textContent='正在核对作品详情…';
                  try {
                    const manual=await checkRescue(api,original,hit,signal);
                    if(active())go({manual,page,verify:true});
                  } catch(error) {
                    if(!active())return;
                    checking=false;
                    render(query.snapshot());
                    status.textContent=error.message || '详情未能加载，请重试。';
                  }
                };
              });
              if(completed){
                search.disabled=false;
                search.textContent='重新搜索';
                search.className=n ? 'btn btn-secondary' : 'btn btn-primary';
                boxes.forEach(box=>box.disabled=false);
              }
            };
            await query.run({signal,onUpdate:render});
          };
        } catch {
          if(!active())return;
          status.textContent='未能读取来源列表';
          search.hidden=false;
          search.textContent='重试';
          search.onclick=load;
        }
      }
      load();
    },
  });
}
