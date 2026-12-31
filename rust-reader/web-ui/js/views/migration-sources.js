import { api } from '../api.js';
import { esc, navigate, store } from '../state.js';
import { aidokuId } from './migration-match.js';
import { formatName } from './migration-core.js';
import { installationOptions, installOptions } from './migration-install.js';
import { catalogue, originLabel, siteLabel, sourceGroups, usable } from './migration-recovery.js';
import { batchPreviewGuard, previewBatch } from './migration-batch-preview.js';

const action = (id, text, primary = false) => `<button class="btn btn-${primary ? 'primary' : 'secondary'}" type="button" id="${id}">${esc(text)}</button>`;
const feedback = '<p role="status" aria-live="polite"></p>';
const stateText = group => group.local ? '需另行导入本地文件'
  : group.matched ? `${group.target ? '已指定' : '已匹配'} · ${siteLabel(group.source)}`
    : group.source?.enabled === false ? '已停用，可重新启用'
      : group.target && !group.source ? '已指定的来源不可用' : group.candidates.size ? '待确认' : '未找到兼容源';

// Use the same single sheet lifecycle as migration.js. No background installation.
export function sourceManager(sheet, goBack, focus = null) {
  function show(message = '') {
    sheet('找回漫画源', `
      ${action('origin-back', '‹ 迁入书架')}
      <strong id="origin-summary">正在比对本机来源…</strong>
      <small>每个来源选一次，适用于这组未绑定的漫画。已手选的作品会保留原选择。</small>
      ${feedback}
      <div id="origin-actions" class="migration"></div>
      <input type="search" id="origin-query" placeholder="查找来源名称或编号" aria-label="查找来源">
      <div class="migration-list" id="origin-groups"></div>
      ${action('origin-discover','到探索管理来源与仓库')}
    `, async ({ $, signal, status, close }) => {
      $('#origin-back').onclick = goBack;
      $('#origin-discover').onclick = () => { close(); navigate('discover'); };
      const [shelf, inventory, preferences] = await Promise.all([
        api.getMigrationLibrary({ signal }), api.getBatchPreviewSources({ signal }), api.getOriginPreferences({ signal }),
      ]);
      if (signal.aborted) return;
      const index = catalogue(inventory, preferences?.rules || []);
      const groups = sourceGroups(shelf.works, index);
      const online = groups.filter(g => !g.local);
      const missing = online.filter(g => !g.matched);
      $('#origin-summary').textContent = `${online.length} 个在线来源 · ${missing.length} 个待处理`;
      status(message || (online.length ? '先在本机匹配来源。选择一组，可预览最近在读的漫画能否找回。' : '没有可恢复的在线来源。'));
      if (missing.length) {
        $('#origin-actions').innerHTML = action('origin-find', '查找可安装的兼容源', true);
        $('#origin-find').onclick = () => find(missing, index);
      }
      const field = $('#origin-query');
      const list = $('#origin-groups');
      const render = () => {
        const q = field.value.toLowerCase().trim();
        const groupsShown = groups.filter(g => [formatName(g.origin.format), originLabel(g.origin), g.origin.source_id, g.source?.name]
          .some(v => v && String(v).toLowerCase().includes(q)));
        list.innerHTML = groupsShown.map((g,k) => `<button type="button" data-origin="${k}">
          <strong>${esc(originLabel(g.origin))}</strong> · ${g.count} 部
          <small>${esc(formatName(g.origin.format))} · ${esc(g.origin.source_id || '无编号')}</small>
          <b>${esc(stateText(g))}</b></button>`).join('') || '<small>没有符合条件的来源</small>';
        list.onclick = event => {
          const el = event.target.closest('[data-origin]');
          if (el) choose(groupsShown[Number(el.dataset.origin)], index, shelf.works);
        };
      };
      field.oninput = render;
      const first = focus && groups.find(g => g.id === focus);
      focus = null;
      if (first) choose(first, index, shelf.works); else render();
    });
  }

  function choose(group, index, works) {
    const { origin, candidates } = group;
    const choices = [...index.sources].sort((a,b) => Number(candidates.has(b.id)) - Number(candidates.has(a.id)));
    const disabled = choices.filter(s => s.enabled === false && (s.id === group.source?.id || candidates.has(s.id)));
    const active = choices.filter(usable);
    const maySave = !group.local && !store.incognito && (origin.format === 'Aidoku'
      ? aidokuId(origin.source_id) : /^-?[1-9][0-9]*$/.test(origin.source_id || ''));
    const hasUnbound = maySave && group.count > group.boundCount;
    const previewable = s => s.enabled === true && batchPreviewGuard(index.inventory, s.id);
    const canPreview = hasUnbound && active.some(previewable);
    sheet('选择兼容源', `
      ${action('origin-return', '‹ 全部来源')}
      <strong>${esc(originLabel(origin))} · ${group.count} 部</strong>
      <small>${esc(formatName(origin.format))} · ${esc(origin.source_id)} · ${esc(stateText(group))}</small>
      <small>${group.boundCount} 部已单独绑定，不受这组设置影响。</small>
      ${feedback}
      ${group.local ? '<p>本地作品需要原来的漫画文件。请从书库导入文件。</p>' : `
        ${disabled.map((s,i) => action(`origin-enable-${i}`,`启用 ${siteLabel(s)}`)).join('')}
        ${maySave && active.length ? `<label for="origin-select">选择已启用的来源</label>
        <select id="origin-select"><option value="">请选择来源</option>${active.map(s =>
          `<option value="${esc(s.id)}">${candidates.has(s.id) ? '候选 · ' : ''}${esc(siteLabel(s))} · ${esc(s.id)}${canPreview && !previewable(s) ? ' · 仅逐本' : ''}</option>`).join('')}</select>
        ${canPreview ? '<small>批量核对只预览。应用到这组后，逐本续读会优先使用所选来源。</small>'
          : hasUnbound ? '<small>当前没有支持批量核对的连接，仍可逐本找回。</small>' : ''}
        <div class="migration-pair">${canPreview ? action('origin-preview', '批量核对预览') : ''}
        ${action('origin-save', '应用到这组漫画', true)}</div>` : ''}
        ${maySave && group.target ? action('origin-reset', '恢复自动匹配') : ''}
        ${action('origin-find-one', '查找可安装的兼容源')}`}
    `, async ({ $, signal, status }) => {
      $('#origin-return').onclick = () => show();
      if (group.local) return;
      $('#origin-find-one').onclick = () => find([group], index);
      const select = $('#origin-select');
      const preview = $('#origin-preview');
      // 自动匹配和历史偏好都不是发送一组书名的授权。
      let selected = '';
      function updatePreview() {
        if (preview) preview.disabled = !selected || selected !== select.value;
      }
      const busy = async task => {
        const buttons = $('.modal-body').querySelectorAll('button, select');
        buttons.forEach(b => { b.disabled = true; });
        try {
          const result = await task();
          if (!signal.aborted) show(result);
        } catch (err) {
          if (!signal.aborted) {
            buttons.forEach(b => { b.disabled = false; });
            updatePreview();
            status(err.message || '未能保存，请重试。', true);
          }
        }
      };
      disabled.forEach((s,i) => {
        $(`#origin-enable-${i}`).onclick = () => busy(async () => {
          await api.toggleSource(s.id, true, {signal, silent:true});
          return `已启用 ${siteLabel(s)}，请核对匹配结果。`;
        });
      });
      if (!maySave) return status(store.incognito ? '退出无痕模式后可保存来源选择。' : '没有可靠的来源编号，请逐本核对。');
      if (!active.length) status('没有已启用的来源，可查找兼容源或到探索添加。');
      const save = target => busy(async () => {
        await api.setOriginPreference(origin, target, {signal});
        return target ? `已为 ${originLabel(origin)} 指定 ${siteLabel(index.byId.get(target))}` : '已恢复自动匹配';
      });
      if (select) {
        if (!preview && group.matched) select.value = group.source.id;
        select.onchange = () => {
          selected = active.find(s => s.id === select.value && previewable(s))?.id || '';
          updatePreview();
        };
        if (preview) {
          updatePreview();
          preview.onclick = () => {
            if (signal.aborted || store.incognito || preview.disabled || !selected || selected !== select.value) return;
            previewBatch(sheet, works, index.inventory, origin, selected, () => { focus = group.id; show(); }, goBack);
          };
        }
        $('#origin-save').onclick = () => select.value ? save(select.value) : status('请先选择一个来源。');
      }
      if (group.target) $('#origin-reset').onclick = () => save('');
    });
  }

  function find(groups, index) {
    sheet('查找兼容源', `
      ${action('origin-return','‹ 全部来源')}
      <strong>按需选装</strong>
      <small>只检查随包来源和你已配置的仓库、服务器。请核对提供方和语言，安装的扩展会在对应环境中运行。</small>
      ${feedback}<div id="origin-options" class="migration-list"></div>
      ${action('origin-install','确认安装',true)}
      ${action('origin-discover','到探索添加来源与仓库')}
    `, async ({ $, signal, status, close }) => {
      const confirm = $('#origin-install');
      const host = $('#origin-options');
      const back = $('#origin-return');
      back.onclick = () => show();
      $('#origin-discover').onclick = () => { close(); navigate('discover'); };
      confirm.disabled = true;
      status('正在检查兼容源目录…');
      const options = await installationOptions(groups.map(g => g.origin), index.inventory, api, signal);
      if (signal.aborted) return;
      const warnings = options.warnings || [];
      status([options.length ? `发现 ${options.length} 个候选，勾选后确认。` : '未找到可直接安装的来源。可添加兼容仓库，或为这组漫画指定其他来源。', ...warnings].join(' '));
      if (!options.length) { confirm.hidden = true; return; }
      host.innerHTML = options.map((item,i) => `<label class="origin-option">
        <input type="checkbox" data-option="${i}"><span><strong>${esc(item.name)}</strong>
        <small>${esc(item.detail)}</small><small>对应 ${esc(item.origins.map(originLabel).join('、'))}</small></span></label>`).join('');
      const inputs = [...host.querySelectorAll('[data-option]')];
      const selected = () => inputs.filter(el => el.checked).map(el => options[Number(el.dataset.option)]);
      host.onchange = () => {
        confirm.disabled = selected().length === 0;
        confirm.textContent = `确认安装（${selected().length}）`;
      };
      confirm.onclick = async () => {
        if (confirm.disabled || signal.aborted) return;
        const todo = selected();
        if (!todo.length) return;
        confirm.disabled = true;
        inputs.forEach(el => { el.disabled = true; });
        back.textContent = '停止后续安装并返回';
        const results = await installOptions(todo, api, signal, (item,i,total) => status(`正在安装 ${i+1}/${total} · ${item.name}`));
        if (signal.aborted) return;
        confirm.hidden = true;
        back.textContent = '‹ 重新检查全部来源';
        const inventory = await api.getSources({ signal, silent: true }).catch(() => null);
        if (signal.aborted) return;
        const seen = new Set(inventory?.sources?.filter(usable).map(s => s.id) || []);
        const notices = results.map(({ item, ok, error }) => {
          const message = !ok ? error || '安装失败' : seen.has(item.id) ? '已启用' : '已提交，请返回检查来源或同步服务器';
          return `<article>${esc(item.name)}<small>${esc(message)}</small></article>`;
        });
        host.innerHTML = notices.join('');
        status(`已处理 ${results.length}/${todo.length} 项。返回后将重新匹配书架。`);
      };
    });
  }
  show();
}
