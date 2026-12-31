// Render typed source controls without using extension-supplied ids as DOM
// selectors or storage keys. Only changed controls enter the wire payload.
import { esc, openModal } from '../state.js';

const tri = ['IGNORE','INCLUDE','EXCLUDE'];
const states = ['不限','包含','排除'];
const toNumber = value => value === '' ? null : Number(value);
const options = item => Array.isArray(item.options) ? item.options : [];
const values = item => item.values ?? options(item).map((_, i) => i);

export function baseline(c) {
  switch (c.kind) {
    case 'text': return c.default ?? '';
    case 'check': return c.default ?? 0;
    case 'toggle': return !!c.default;
    case 'sort': return c.default ?? null;
    case 'select': return c.default ?? values(c)[0];
    case 'range': return c.default ?? {from:null, to:null};
    case 'multi': return c.default ?? {included:[],excluded:[]};
    default: return null;
  }
}

function equivalent(c, value) {
  const initial = baseline(c);
  if (c.kind === 'multi') {
    return ['included','excluded'].every(k => initial[k].length === value[k].length
      && initial[k].every(v => value[k].includes(v)));
  }
  if (c.kind === 'sort') return value?.index === initial?.index && value?.ascending === initial?.ascending;
  if (c.kind === 'range') return initial.from === value.from && initial.to === value.to;
  return initial === value;
}

function aidoku(c, value) {
  const id = c.id;
  switch (c.kind) {
    case 'range': return {id,kind:'range',from:value.from,to:value.to};
    case 'multi': return {id,kind:'multi_select',included:value.included,excluded:value.excluded};
    case 'sort': return {id,kind:'sort',index:value.index,ascending:value.ascending};
    default: return {id,kind:c.kind,value};
  }
}

function suwayomi(c, value) {
  const names = {text:'textState',check:'triState',toggle:'checkBoxState',sort:'sortState',select:'selectState'};
  let nested = {position:c.path.at(-1), [names[c.kind]]:c.kind === 'check' ? tri[value] : value};
  for (let i = c.path.length - 2; i >= 0; i--) nested = {position:c.path[i],groupChange:nested};
  return nested;
}

// Shared by classic and Folio browsing. A source may forbid combining a query
// with filters. Never change the draft or send filters as a side effect of typing.
export function filterRequest(sheet, draft, query, listing) {
  const term = query?.trim() || null;
  if (!sheet?.controls) return {query:term, listing_id:term ? null : listing || null, filters:draft || {}};
  const filters = [];
  if (!term || !sheet.hides_while_searching) {
    sheet.controls.forEach((c, index) => {
      if (c.kind === 'note' || !Object.hasOwn(draft,index) || equivalent(c,draft[index])) return;
      filters.push(c.path ? suwayomi(c,draft[index]) : aidoku(c,draft[index]));
    });
  }
  return {query:term,listing_id:term || filters.length ? null : listing || null,filters};
}

function buttons(c, current) {
  return states.slice(0,c.exclude ? 3 : 2).map((s,k)=>
    `<button type="button" data-set="${k}" aria-pressed="${current === k}">${s}</button>`).join('');
}

function input(c, i, val) {
  const label = c.label || c.name || '未命名条件';
  const attr = `aria-label="${esc(label)}"`;
  const wrap = body => `<fieldset data-control="${i}"><legend>${esc(label)}</legend>${body}</fieldset>`;
  switch (c.kind) {
    case 'note': return `<p class="filter-note">${esc(c.text)}</p>`;
    case 'text': return wrap(`<input type="search" ${attr} placeholder="${esc(c.placeholder)}" autocomplete="off" value="${esc(val)}">`);
    case 'check': return wrap(`<div class="filter-picks">${buttons(c,val)}</div>`);
    case 'toggle': return wrap(`<div class="filter-picks">${['关闭','开启'].map((name,k)=>
      `<button type="button" data-set="${k}" aria-pressed="${!!k === val}">${name}</button>`).join('')}</div>`);
    case 'sort':
    case 'select': {
      const sort = c.kind === 'sort';
      const position = sort ? val?.index : values(c).indexOf(val);
      const list = options(c).map((name, j) => `<option value="${j}" ${position === j ? 'selected':''}>${esc(name)}</option>`).join('');
      const unset = sort && c.default == null ? '<option value="">来源默认</option>' : '';
      return wrap(`<div class="filter-choice"><select ${attr}>${unset}${list}</select>
        ${sort && c.ascend ? `<button type="button" data-direction aria-label="变更排序方向" ${val ? '':'disabled'}>${val?.ascending?'↑ 升序':'↓ 降序'}</button>` : ''}</div>`);
    }
    case 'multi': return wrap(`<div class="filter-items">${options(c).map((name,k) => {
      const v = values(c)[k];
      const state = val.included.includes(v)?1:val.excluded.includes(v)?2:0;
      return `<button type="button" data-item="${k}" data-level="${state}" aria-label="${esc(name)}：${states[state]}"><span aria-hidden="true">${['','＋','−'][state]}</span>${esc(name)}</button>`;
    }).join('')}</div>${c.exclude?'<small>点一次包含，再点排除，第三次取消。</small>':''}`);
    case 'range': return wrap(`<div class="filter-choice">${['from','to'].map((key,k) =>
      `<input type="number" inputmode="decimal" aria-label="${esc(label)}${k?'上限':'下限'}" data-bound="${key}"
        ${c.min!=null?'min="'+esc(c.min)+'"':''} ${c.max!=null?'max="'+esc(c.max)+'"':''}
        step="${c.decimal?'any':'1'}" placeholder="${esc((k?c.max:c.min)??(k?'上限':'下限'))}" value="${esc(val[key])}">`).join('<span>至</span>')}</div>`);
    default: return '';
  }
}

export function typedFilters(sheet,current,onApply) {
  const controls=sheet.controls;
  const draft=controls.map((c,i)=>Object.hasOwn(current,i)?current[i]:baseline(c));
  let group='';
  const fields=controls.map((c,i)=>{
    const section=c.group && c.group!==group ? `<h3>${esc(c.group)}</h3>`:'';
    group=c.group;
    return section+input(c,i,draft[i]);
  }).join('');
  openModal({
    title:'筛选漫画',sheet:'scroll',
    bodyHtml:`<form class="source-filters" id="source-filters" novalidate>${fields}
      <p data-problem role="alert" hidden></p></form>`,
    footerHtml:`<button type="button" class="btn btn-secondary" id="filters-reset">重置</button>
      <button type="submit" form="source-filters" class="btn btn-primary" id="filters-apply">应用筛选</button>`,
    onMount(panel,close) {
      const form=panel.querySelector('#source-filters');
      const confirm=panel.querySelector('#filters-apply');
      const changed=()=>Object.fromEntries(draft.flatMap((v,i)=>equivalent(controls[i],v)?[]:[[i,v]]));
      const count=()=>{
        const n=Object.keys(changed()).length;
        confirm.textContent=n ? '应用筛选 · '+n : '应用筛选';
      };
      count();
      form.addEventListener('click',event=>{
        const b=event.target.closest('button');
        if (!b) return;
        const row=b.closest('[data-control]');
        const i=Number(row.dataset.control), c=controls[i];
        if (b.hasAttribute('data-set')) {
          const n=Number(b.dataset.set);
          draft[i]=c.kind==='toggle'?!!n:n;
          for (const o of row.querySelectorAll('[data-set]')) o.setAttribute('aria-pressed',String(o===b));
        } else if (b.hasAttribute('data-direction') && draft[i]) {
          draft[i]={...draft[i],ascending:!draft[i].ascending};
          b.textContent=draft[i].ascending?'↑ 升序':'↓ 降序';
        } else if (b.hasAttribute('data-item')) {
          const index=Number(b.dataset.item);
          const state=(Number(b.dataset.level)+1)%(c.exclude?3:2);
          b.dataset.level=String(state);
          b.querySelector('span').textContent=['','＋','−'][state];
          b.setAttribute('aria-label',c.options[index]+'：'+states[state]);
          const selected=n=>Array.from(row.querySelectorAll('[data-level="'+n+'"]'),el=>values(c)[Number(el.dataset.item)]);
          draft[i]={included:selected(1),excluded:selected(2)};
        }
        count();
      });
      const update=event=>{
        const el=event.target;
        const row=el.closest('[data-control]');
        if (!row) return;
        const i=Number(row.dataset.control), c=controls[i];
        if (c.kind==='text') draft[i]=el.value;
        if (c.kind==='select') draft[i]=values(c)[Number(el.value)];
        if (c.kind==='range') {
          draft[i]={...draft[i],[el.dataset.bound]:toNumber(el.value)};
          form.querySelector('[data-problem]').hidden=true;
        }
        if (c.kind==='sort') {
          draft[i]=el.value==='' ? null : {index:Number(el.value),ascending:draft[i]?.ascending??false};
          const dir=row.querySelector('[data-direction]');
          if (dir) {
            dir.disabled=!draft[i];
            dir.textContent=draft[i]?.ascending?'↑ 升序':'↓ 降序';
          }
        }
        count();
      };
      form.addEventListener('input',update);
      form.addEventListener('change',update);
      panel.querySelector('#filters-reset').onclick=()=>{close();onApply({},true);};
      form.onsubmit=event=>{
        event.preventDefault();
        for (const el of form.querySelectorAll('[data-bound]')) {
          const row=el.closest('[data-control]');
          const {from,to}=draft[Number(row.dataset.control)];
          if (!el.validity.valid || (from!=null && to!=null && from>to)) {
            const error=form.querySelector('[data-problem]');
            error.hidden=false;
            error.textContent=el.validity.valid?'下限不能大于上限。':'请输入范围内的有效数字。';
            row.append(error);
            el.focus({preventScroll:true});
            requestAnimationFrame(()=>error.scrollIntoView({block:'center',behavior:'instant'}));
            return;
          }
        }
        close();
        onApply(changed());
      };
    },
  });
}
