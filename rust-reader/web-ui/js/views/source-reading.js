import {api} from '../api.js';
import {esc,openModal,showToast} from '../state.js';

function localeName(code) {
  try {
    const label = new Intl.DisplayNames(['zh-Hans'],{type:'language'}).of(code.replaceAll('_','-'));
    return label && label !== code ? label : code;
  } catch { return code; }
}

function fieldHtml(field, i) {
  const control='option-reading-'+i;
  if(field.kind==='toggle')return `<label class="ro-flag" for="${control}">
    <span>${esc(field.title)}</span><input id="${control}" type="checkbox" data-ro="${i}"></label>`;
  if(field.kind==='languages')return `<fieldset><legend>${esc(field.title)}</legend>
    <div class="ro-choices">${field.choices.map(code=>
      `<label><input type="checkbox" data-ro="${i}" value="${esc(code)}">${esc(localeName(code))}</label>`).join('')}</div>
    <p class="ro-warning" role="status" hidden>至少选择一种语言</p>
  </fieldset>`;
  return `<label class="ro-flag" for="${control}">${esc(field.title)}
    <select id="${control}" class="input" data-ro="${i}">${field.choices.map((v,j)=>
      `<option value="${esc(v)}">${esc(field.labels[j]||v)}</option>`).join('')}</select></label>`;
}

export function sourceReadingSheet(source, schema, saved) {
  const {fields,version,revision}=schema;
  if(schema.source_id!==source.id || !fields?.length)return;
  let alive=true;
  openModal({
    title:'阅读偏好',sheet:'scroll',
    bodyHtml:`<section class="source-reading">
      <strong>${esc(source.name||source.id)}</strong>
      <p>只用于这个来源。保存后重新加载目录。</p>
      ${fields.map(fieldHtml).join('')}
      <p role="status" data-ro-error></p></section>`,
    footerHtml:`<button type="button" class="btn btn-secondary ro-footer-btn" data-ro-reset>恢复默认</button>
      <button type="button" class="btn btn-primary ro-footer-btn" data-ro-save disabled>保存</button>`,
    onClose(){ alive=false; },
    onMount(panel,close){
      const get=s=>panel.querySelector(s);
      const box=get('.source-reading'),apply=get('[data-ro-save]'),reset=get('[data-ro-reset]');
      const entries=fields.map((field,i)=>({field,nodes:[...panel.querySelectorAll('[data-ro="'+i+'"]')]}));
      const value=({field,nodes})=>field.kind==='toggle'?nodes[0].checked:
        field.kind==='languages'?nodes.filter(n=>n.checked).map(n=>n.value):nodes[0].value;
      let busy=false;
      function inspect(){
        let valid=true, dirty=false, changedDefault=false;
        const values={};
        for(const entry of entries){
          const {field,nodes}=entry;
          const v=value(entry);
          values[field.key]=v;
          if(field.kind==='languages'){
            nodes[0].closest('fieldset').querySelector('.ro-warning').hidden=!!v.length;
            if(!v.length)valid=false;
          }
          dirty ||= JSON.stringify(v)!==JSON.stringify(field.value);
          changedDefault ||= JSON.stringify(v)!==JSON.stringify(field.default);
          nodes.forEach(n=>n.disabled=busy);
        }
        apply.disabled=busy || !valid || !dirty;
        reset.disabled=busy || !changedDefault;
        return changedDefault?values:{};
      }
      function populate(which){
        for(const {field,nodes} of entries){
          const selected=field[which];
          if(field.kind==='toggle')nodes[0].checked=selected;
          else if(field.kind==='languages')nodes.forEach(n=>n.checked=selected.includes(n.value));
          else nodes[0].value=selected;
        }
        inspect();
      }
      populate('value');
      box.onchange=inspect;
      reset.onclick=()=>populate('default');
      apply.onclick=async()=>{
        if(!alive||busy)return;
        const values=inspect();
        if(apply.disabled)return;
        busy=true;
        inspect();
        get('[data-ro-error]').textContent='正在保存…';
        try{
          const response=await api.saveReadingOptions(source.id,{values,version,revision});
          if(response.source_id!==source.id||response.version!==version)throw Error();
          if(alive)close();
          saved(response);
          showToast('已保存阅读偏好','success');
        }catch(error){
          if(!alive)return;
          busy=false;inspect();
          get('[data-ro-error]').textContent=error.status===409
            ?'来源已更新，请关闭后重新打开。':'未能保存，请重试。';
        }
      };
    },
  });
}
