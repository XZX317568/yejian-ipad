import { api } from '../api.js';
import { bridge } from '../bridge.js';
import { iconHtml } from '../icons.js';
import { openModal, formatBytes, showToast, esc } from '../state.js';
import { getVaultBookIds, vaultNeedsReview, confirmVaultReview } from './library-vault.js';
import { exportReport, previewReport, restoreReport, reconnectNote } from './backup-report.js';

let lastExportedBackupPath = '';
let restoring = false;

export function backupRow() {
  return `<div class="settings-row bk-row">
    <div class="settings-row-copy">
      <div class="settings-row-title">页间备份</div>
      <div class="settings-row-sub">导出本地书、章节关联和基础阅读偏好。私密书房不导出。</div>
    </div>
    ${vaultNeedsReview() ? `<section class="bk-review">
      <strong>导出前请核对旧书库</strong>
      <p>旧版私密标记可能留在上一次打开的页面。请先在书库检查，把不想导出的漫画重新移入私密书房。</p>
      <button type="button" id="bk-review" class="btn btn-secondary">我已核对私密书房</button>
    </section>` : ''}
    <label class="bk-option">
      <span>包含在线收藏和阅读记录</span>
      <span class="switch">
        <input type="checkbox" role="switch" id="bk-include-reading" autocomplete="off" aria-describedby="bk-note">
        <span class="switch-track"></span>
      </span>
    </label>
    <p id="bk-note">${reconnectNote}</p>
    <div class="bk-actions">
      <button type="button" class="btn btn-secondary" id="backup-export-btn">${iconHtml('share', 'icon-sm')}导出备份</button>
      <button type="button" class="btn btn-secondary" id="backup-restore-btn">${iconHtml('restore', 'icon-sm')}预览并恢复</button>
    </div>
    <div id="backup-export-result" role="status"></div>
  </div>`;
}

export function bindBackup(container, actions) {
  if (!document.getElementById('yejian-backup-css')) {
    const link = document.createElement('link');
    link.id = 'yejian-backup-css';
    link.rel = 'stylesheet';
    link.href = new URL('../../css/backup.css', import.meta.url).href;
    document.head.appendChild(link);
  }
  const out = container.querySelector('#backup-export-result');
  const toggle = container.querySelector('#bk-include-reading');
  const send = container.querySelector('#backup-export-btn');
  const restore = container.querySelector('#backup-restore-btn');
  const open = () => {
    if (restoring) return showToast('正在恢复，请稍候。');
    openBackupRestoreModal(actions, lastExportedBackupPath);
  };
  restore.addEventListener('click', open);
  if (vaultNeedsReview()) {
    send.disabled = true;
    const review = container.querySelector('#bk-review');
    review.addEventListener('click', async () => {
      review.disabled = true;
      try {
        await confirmVaultReview();
        review.closest('.bk-review').hidden = true;
        send.disabled = false;
      } catch {
        out.textContent = '核对状态未保存，请重新打开应用后重试。';
        review.disabled = false;
      }
    });
  }
  send.addEventListener('click', async () => {
    const include = toggle.checked;
    send.disabled = restore.disabled = toggle.disabled = true;
    out.textContent = '正在生成备份…';
    try {
      let excluded;
      try {
        excluded = Array.from(getVaultBookIds({ strict: true }), String);
      } catch {
        out.textContent = '无法核对私密书房，已停止导出。请检查本机存储后重试。';
        return;
      }
      const payload = { excluded_book_ids: excluded };
      if (include) payload.include_reading = true;
      const data = await api.exportBackup(payload);
      const result = exportReport(data, include);
      lastExportedBackupPath = data.path;
      out.innerHTML = result.html + `<details class="bk-location"><summary>查看保存位置</summary>
        <span>${esc(data.path)}</span></details>
        <button type="button" class="btn btn-secondary" id="bk-open-exported-preview">预览这份备份</button>`;
      out.querySelector('#bk-open-exported-preview').addEventListener('click', open);
      if (bridge.isIosNative()) {
        const name = data.file_name || `yejian-backup-${new Date().toISOString().slice(0, 10)}.zip`;
        try {
          const share = await bridge.shareFile(data.path, name);
          if (share?.shared === false) showToast('备份已保存，未分享。');
        } catch {
          showToast('备份已保存，但系统分享失败。', 'error');
        }
      }
    } catch {
      out.textContent = '未能确认备份已导出。请检查存储空间和本地服务后重试。';
    } finally {
      send.disabled = restore.disabled = toggle.disabled = false;
    }
  });
}

function openBackupRestoreModal(actions, initialPath) {
  let closed = false;
  let refresh = false;
  openModal({
    title: '预览并恢复备份', sheet: 'scroll', wide: true,
    bodyHtml: `<div class="bk-source">
      <button class="btn btn-secondary" type="button" id="bk-pick-file">${iconHtml('upload', 'icon-sm')}选择备份文件</button>
      <p id="bk-file-badge">支持页间 ZIP 和未加密的旧版 Mangayomi ZIP / JSON。</p>
      <details class="bk-advanced"><summary>使用本机文件路径</summary>
        <input id="bk-path-input" aria-label="本机备份文件路径" class="input" type="text" autocapitalize="off" autocomplete="off" spellcheck="false">
        <button class="btn btn-secondary" type="button" id="bk-run-preview">生成恢复预览</button>
      </details>
    </div><div id="bk-preview-host" tabindex="-1" role="status"></div>`,
    footerHtml: `<button type="button" class="btn btn-secondary" id="bk-dismiss" data-modal-close>取消</button>
      <button type="button" class="btn btn-primary" id="bk-confirm-restore" disabled>确认恢复</button>`,
    onClose() {
      closed = true;
      if (refresh) actions?.refreshCurrentView?.();
    },
    onMount(panel) {
      bindRestore(panel, initialPath, () => closed, (message, warning) => {
        refresh = true;
        if (closed) {
          showToast(message, warning ? 'error' : 'info');
          actions?.refreshCurrentView?.();
        }
      });
    },
  });
}

export function bindRestore(panel, initialPath, closed, finished) {
  const get = selector => panel.querySelector(selector);
  const path = get('#bk-path-input');
  const badge = get('#bk-file-badge');
  const pick = get('#bk-pick-file');
  const preview = get('#bk-run-preview');
  const confirm = get('#bk-confirm-restore');
  const host = get('#bk-preview-host');
  const dismiss = get('#bk-dismiss');
  const hint = badge.textContent;
  let file = null;
  let revision = 0;
  let approved = null;
  const source = () => file || path.value.trim();

  // 预览只授权当次选中的输入。即使改回同一路径，旧响应也不能重新启用确认。
  function invalidate() {
    revision++;
    approved = null;
    confirm.disabled = true;
    preview.disabled = !source();
    host.innerHTML = '';
  }

  async function runPreview() {
    invalidate();
    const current = revision;
    const input = source();
    if (!input) return;
    preview.disabled = true;
    path.blur();
    host.textContent = '正在读取备份，尚未写入书库…';
    try {
      const data = await api.previewBackup(input);
      if (closed() || current !== revision || input !== source()) return;
      const result = previewReport(data);
      host.innerHTML = result.html;
      if (result.valid) {
        const staged = typeof data.staged_path === 'string' && data.staged_path.trim();
        approved = { input, target: staged || input, reading: data.reading != null };
        confirm.disabled = false;
      }
    } catch {
      if (current !== revision || closed()) return;
      host.textContent = '预览失败。请检查路径、文件是否完整，以及备份是否加密。';
    } finally {
      if (current === revision && !closed()) {
        preview.disabled = false;
        host.scrollIntoView({ block: 'nearest' });
      }
    }
  }

  path.value = initialPath;
  if (initialPath) badge.textContent = initialPath.split(/[\\/]/).pop();
  path.addEventListener('input', () => {
    file = null;
    badge.textContent = hint;
    invalidate();
  });
  preview.addEventListener('click', runPreview);
  pick.addEventListener('click', async () => {
    invalidate();
    const current = revision;
    try {
      const picked = await bridge.pickFiles('backup', { multiple: false });
      if (current !== revision || closed()) return;
      if (picked?.kind === 'paths' && picked.paths?.[0]) {
        file = null;
        path.value = picked.paths[0];
        badge.textContent = String(path.value).split(/[\\/]/).pop();
      } else if (picked?.files?.[0]) {
        file = picked.files[0];
        path.value = '';
        badge.textContent = `${file.name} · ${formatBytes(file.size)}`;
      } else return;
      await runPreview();
    } catch {
      if (current === revision) host.textContent = '文件选择失败，请重新选择。';
    }
  });

  confirm.addEventListener('click', async () => {
    if (restoring || !approved || approved.input !== source()) return;
    const { target, reading } = approved;
    invalidate();
    restoring = true;
    pick.disabled = preview.disabled = path.disabled = true;
    dismiss.textContent = '关闭';
    host.textContent = '正在恢复，关闭窗口不会中断恢复。';
    let message = '恢复未能确认。部分记录可能已写入，请核对书库后重新预览。';
    let warning = true;
    try {
      const result = restoreReport(await api.restoreBackup(target), reading);
      warning = result.warning;
      message = warning ? '恢复有待处理项，请核对书库。' : '恢复完成';
      host.innerHTML = result.html;
      get('.bk-source').hidden = true;
      confirm.hidden = true;
      dismiss.textContent = '完成';
    } catch {
      host.textContent = message;
      pick.disabled = preview.disabled = path.disabled = false;
    } finally {
      restoring = false;
      if (!closed()) {
        host.focus({ preventScroll: true });
        host.scrollIntoView({ block: 'start' });
      }
      finished(message, warning);
    }
  });
  invalidate();
  if (initialPath) runPreview();
}
