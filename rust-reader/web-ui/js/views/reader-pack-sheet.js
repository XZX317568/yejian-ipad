import {api} from '../api.js';
import {esc,openModal,store} from '../state.js';
import {iconHtml} from '../icons.js';
import {sse} from '../sse.js';
import {getVaultBookIds} from './library-vault.js';
import {chapterCaption} from './folio-offline.js';
import {canPack,packRoute,packSizes,packEndpoints,packInventory,enqueuePack,verifyPack} from './reader-pack.js';

const labels = {missing:'未下载',ready:'已保存',downloading:'下载中',paused:'已暂停',
  queued:'排队中',failed:'下载失败',changed:'译组已变'};
const hidden = () => getVaultBookIds({strict:true,localRead:true});

export function openPackSheet(session, current, leaveOnline) {
  const route=packRoute(session);
  const sizes=packSizes(route.length);
  const controller=new AbortController();
  const {signal}=controller;
  const alive=()=>!signal.aborted && current() && canPack(session,store.incognito);
  let count=1, busy=false, timer, queued=false, rows=[];
  let stopQueue,stopLibrary,stopPrivate;
  openModal({
    title:'离线备读',sheet:'scroll',
    bodyHtml:`<section class="reader-pack">
      <div class="pack-info"><strong>${esc(session.title)}</strong><span>${esc(session.sourceName)} · 从本话开始</span></div>
      <div class="pack-sizes" role="group" aria-label="保存范围">
        ${sizes.map(n=>`<button class="btn btn-secondary" type="button" data-pack-count="${n}">${n===1?'本话':'共 '+n+' 话'}</button>`).join('')}
      </div>
      ${sizes.length<route.length?`<label class="pack-limit">下载到
        <span class="pack-picker">
          <span aria-hidden="true" data-pack-caption></span>${iconHtml('chevron-down','icon-sm')}
          <select data-pack-end aria-label="下载到">
            ${packEndpoints(route).map((label,i)=>`<option value="${i+1}">${esc(label)}</option>`).join('')}
          </select>
        </span>
      </label>`:''}
      <div class="pack-summary"><span data-pack-summary role="status">正在核对下载…</span>
        <button class="btn btn-ghost" type="button" data-pack-refresh>刷新</button>
      </div>
      <div data-pack-rows></div>
    </section>`,
    footerHtml:`<button class="btn btn-primary" type="button" data-pack-submit disabled>准备下载</button>
      <button class="btn btn-primary" type="button" data-pack-read hidden>离线接着读</button>`,
    onClose(){controller.abort();clearTimeout(timer);stopQueue?.();stopLibrary?.();stopPrivate?.();},
    onMount(panel,close){
      const get=sel=>panel.querySelector(sel);
      const submit=get('[data-pack-submit]'), read=get('[data-pack-read]');
      const summary=get('[data-pack-summary]'), list=get('[data-pack-rows]');
      const choices=panel.querySelectorAll('[data-pack-count]');
      const end=get('[data-pack-end]');
      const refresh=get('[data-pack-refresh]');
      function paint(note=''){
        if(!alive())return;
        const visible=rows.slice(0,count);
        const complete=visible.filter(r=>r.status==='ready').length;
        const missing=visible.filter(r=>r.status==='missing').length;
        const changed=visible.some(r=>r.status==='changed');
        choices.forEach(el=>{
          el.setAttribute('aria-pressed',String(Number(el.dataset.packCount)===count));
          el.disabled=busy;
        });
        refresh.disabled=busy;
        if(end){
          end.disabled=busy;
          end.value=String(count);
          get('[data-pack-caption]').textContent=end.selectedOptions[0].textContent;
        }
        read.hidden=complete!==count;
        read.disabled=busy || read.hidden;
        submit.hidden=!read.hidden;
        submit.disabled=busy || changed || !missing;
        submit.textContent=changed?'连读范围已变化':missing?'下载 '+missing+' 话':visible.some(r=>r.status==='paused'||r.status==='failed')
          ?'请处理未完成的下载':rows.length?'等待下载完成':'等待核对';
        summary.textContent=note || (changed?'连读译组已变，请重新打开作品。':'本机已保存 '+complete+' / '+count+' 话');
        list.innerHTML=visible.map(({ch,status,copy,task},i)=>{
          const label=chapterCaption(ch.title,ch.chapter_number,ch.volume_number) || ch.key;
          const action=status==='paused'?'继续':status==='failed'?'重试':'';
          const info=[ch.scanlator,copy && status==='ready'?copy.pageCount+' 页':'',
            status==='downloading' && task?.total_pages ? task.completed_pages+' / '+task.total_pages+' 页':''].filter(Boolean);
          return `<div class="pack-chapter" data-pack-key="${esc(ch.key)}">
            <div><strong>${esc(label)}</strong><small>${esc(info.join(' · '))}</small></div>
            ${action?`<button type="button" class="btn btn-secondary" data-pack-retry="${i}" ${busy?'disabled':''}>${action}</button>`
              :`<span class="pack-status" data-status="${status}">${labels[status]}</span>`}
          </div>`;
        }).join('');
      }
      const inventory=()=>packInventory(api,hidden,session,route,signal);
      const schedule=(ms=240)=>{
        if(!alive() || queued)return;
        queued=true;
        timer=setTimeout(()=>{queued=false;if(busy)schedule();else run('refresh');},ms);
      };
      async function run(action,index){
        if(busy || !alive())return;
        busy=true;
        let note='';
        const before=rows[index];
        const consent=new Set(rows.slice(0,count).filter(r=>r.status==='missing').map(r=>r.ch.key));
        paint(action==='read'?'正在核对本机页表…':'正在核对下载…');
        try{
          rows=await inventory();
          if(!alive())return;
          const slice=rows.slice(0,count);
          if(slice.length!==count || slice.some(r=>r.status==='changed'))return;
          if(action==='read'){
            const chapters=await verifyPack(api,hidden,session,slice,signal);
            if(!alive())return;
            close();
            leaveOnline(chapters);
            return;
          }
          if(action==='submit'){
            // A copy that disappeared while the sheet was open was not part of
            // the consented set. Offer it on the next explicit press instead.
            const missing=slice.filter(r=>r.status==='missing' && consent.has(r.ch.key));
            const accepted=await enqueuePack(api,session,missing,signal);
            if(accepted!==missing.length)note='有 '+(missing.length-accepted)+' 话未确认加入，请刷新后重试。';
          } else if(action==='retry'){
            const row=slice[index];
            if(!before?.task?.id || row?.task?.id!==before.task.id || row.status!==before.status
              || !['paused','failed'].includes(row.status))return;
            await api.downloadAction(row.task.id,row.status==='paused'?'resume':'retry',{silent:true,signal});
          } else return;
          if(alive())rows=await inventory();
        }catch{
          note=action==='read'?'下载暂不可读，已保留原页。请刷新后重试。':'未能核对下载，请刷新后重试。';
          rows=[];
        }finally{
          busy=false;
          if(alive()){
            paint(note);
            if(rows.slice(0,count).some(r=>['queued','downloading'].includes(r.status)))schedule(1800);
          }
        }
      }
      function selectRange(n){
        if(busy || !alive() || !Number.isInteger(n) || n<1 || n>route.length)return;
        count=n;
        paint();
        if(rows.some(r=>['queued','downloading'].includes(r.status)))schedule();
      }
      choices.forEach(el=>el.onclick=()=>selectRange(Number(el.dataset.packCount)));
      if(end)end.onchange=()=>selectRange(Number(end.value));
      list.onclick=e=>{
        const retry=e.target.closest('[data-pack-retry]');
        if(retry)run('retry',Number(retry.dataset.packRetry));
      };
      submit.onclick=()=>run('submit');
      refresh.onclick=()=>run('refresh');
      read.onclick=()=>run('read');
      stopQueue=sse.on('download_updated',ev=>{
        if(ev?.deleted || (ev?.source_id===session.sourceId && ev.manga_key===session.mangaKey))schedule();
      });
      stopLibrary=sse.on('library_changed',ev=>{if(ev?.action!=='online_progress')schedule();});
      stopPrivate=sse.on('incognito_changed',ev=>{if(ev?.incognito && !signal.aborted)close();});
      run('refresh');
    },
  });
}
