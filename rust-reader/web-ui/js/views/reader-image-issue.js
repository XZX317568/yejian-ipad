// Resource Timing is optional on older WebViews. A cold miss keeps the
// ordinary retry path. Never fetch a second copy just to diagnose an error.
const hints = new Map([
  ['connect_timeout', '连接图片服务器超时'],
  ['timeout', '图片响应超时'],
  ['interrupted', '图片传输中断'],
  ['connect', '无法连接图片服务器'],
]);

export function pageIssue(src, scope = globalThis) {
  try {
    const url = new URL(src);
    if (url.origin !== scope.location.origin || url.pathname !== '/api/sources/proxy-image') return null;
    const chapter = url.searchParams.get('page_image') === '1'
      && url.searchParams.get('source_id')?.startsWith('mihon:');
    if (!chapter && !url.searchParams.get('url')?.startsWith('yejian-page:')) return null;
    const entries = scope.performance.getEntriesByName(url.href, 'resource');
    const last = entries[entries.length - 1];
    if (!last || (last.responseStatus && last.responseStatus !== 502)) return null;
    const code = last.serverTiming?.find(t => t.name === 'yejian-image')?.description;
    return hints.has(code) ? {message:hints.get(code), timeout:code.endsWith('timeout')} : null;
  } catch {
    return null;
  }
}

export function pageIssuePanel(issue, retry, page, live, seek) {
  const panel = document.createElement('section');
  panel.className = 'reader-img-issue';
  panel.setAttribute('aria-label', '第 ' + page + ' 页加载失败');
  const title = document.createElement('strong');
  title.setAttribute('role','status');
  const number = document.createElement('span');
  number.textContent = '第 ' + page + ' 页';
  title.append(number, issue?.message || '图片加载失败');
  retry.textContent = '重试本页';
  const prefs = document.createElement('button');
  prefs.type = 'button';
  prefs.className = 'btn reader-img-settings';
  prefs.textContent = '网络与偏好';
  panel.addEventListener('pointerdown', e => e.stopPropagation());
  panel.addEventListener('click', e => e.stopPropagation());
  prefs.addEventListener('click', async () => {
    if (!live() || prefs.disabled) return;
    prefs.disabled = true;
    try {
      const {openNetworkCenterModal} = await import('./discover-network.js');
      if (live()) openNetworkCenterModal({initialTab:'routing'});
    } catch {
      if (live()) title.textContent = '未能打开网络偏好，请重试';
    } finally {
      prefs.disabled = false;
    }
  });
  panel.append(title,retry);
  if (seek) {
    const other = document.createElement('button');
    other.type = 'button';
    other.className = 'btn btn-secondary';
    other.dataset.rescuePage = '';
    other.textContent = '换源续读';
    other.onclick = () => { if (live()) seek(); };
    panel.appendChild(other);
  }
  if (issue) panel.appendChild(prefs);
  return panel;
}
