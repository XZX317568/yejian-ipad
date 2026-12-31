import { decodePage, locatePage, pageUrl } from './reader-page-match.js';

export function previewPage({ openModal, urls, page, original, originalLabel, source, signal, countChanged = false, restoring = false, serverResume = false, verify = false, sourceId }) {
  return new Promise(resolve => {
    let close, pending;
    const cancel = () => { resolve(null); close?.(); };
    if (signal.aborted) return resolve(null);
    signal.addEventListener('abort', cancel, { once: true });
    const panel = openModal({
      title: '确认续读画面 · ' + source,
      bodyHtml: `
        ${sourceId ? '<p class="reader-preview-identity" data-preview-source></p>' : ''}
        <p class="field-hint">${verify ? '检查是否是同一部作品、同一话。选好画面再关联这个版本。' : countChanged ? '这个版本的页数变了。请确认上次读到的画面。' : serverResume ? '这是服务器记录的位置。确认后在本机续读，不会改动服务器进度。' : restoring ? '无法确认上次的画面。请翻看本话，选好再续读。' : '无法唯一匹配。请翻看备选页，确认后再换源。'}</p>
        <div class="reader-preview-pair" style="display:flex;gap:12px;text-align:center;margin:12px 0">
          <div data-original style="flex:1;min-width:0">原页</div>
          <div data-target style="flex:1;min-width:0" aria-live="polite"></div>
        </div>
        <div style="display:flex;align-items:center;gap:8px">
          <button class="btn btn-secondary" data-prev>上一页</button>
          <input type="range" aria-label="备选页码" min="1" max="${urls.length}" style="flex:1;min-width:0;accent-color:var(--accent)">
          <button class="btn btn-secondary" data-next>下一页</button>
        </div>`,
      footerHtml: '<button class="btn btn-secondary" data-modal-close>保留原进度</button><button class="btn btn-primary" data-use disabled>从此页续读</button>',
      onClose() {
        pending?.abort();
        signal.removeEventListener('abort', cancel);
        resolve(null);
      },
      onMount(root, dismiss) {
        root.setAttribute('data-reader-preview', '');
        close = dismiss;
        const get = selector => root.querySelector(selector);
        if (sourceId) {
          root.setAttribute('data-check-source','');
          get('[data-preview-source]').textContent = sourceId;
        }
        const target = get('[data-target]'), use = get('[data-use]'), range = get('input');
        const display = (box, image) => {
          image.style.cssText = 'display:block;width:100%;height:36vh;object-fit:contain;margin-top:8px';
          box.appendChild(image);
        };
        const old = get('[data-original]');
        if (original) {
          old.textContent = originalLabel || '原页';
          const image = new Image();
          image.onerror = () => { old.textContent = '原页暂不可用'; };
          image.src = original;
          display(old, image);
        } else old.hidden = true;
        async function render(index) {
          pending?.abort();
          const request = pending = new AbortController();
          page = index;
          range.value = String(index + 1);
          get('[data-prev]').disabled = index === 0;
          get('[data-next]').disabled = index === urls.length - 1;
          use.disabled = true;
          const label = (index + 1) + ' / ' + urls.length;
          target.textContent = label + ' · 加载中…';
          try {
            const image = await decodePage(urls[index], request.signal);
            if (request.signal.aborted || signal.aborted) return;
            target.textContent = label;
            display(target, image);
            use.disabled = false;
          } catch {
            if (!request.signal.aborted) target.textContent = label + ' · 无法显示，请换一页';
          }
        }
        get('[data-prev]').onclick = () => render(page - 1);
        get('[data-next]').onclick = () => render(page + 1);
        range.oninput = () => render(Number(range.value) - 1);
        use.onclick = () => {
          if (use.disabled || signal.aborted) return;
          resolve(page);
          dismiss();
        };
        render(page);
      },
    });
    if (!panel) cancel();
  });
}

export async function confirmReplacement(api, next, originals, index, signal, isCurrent, openModal, verify = false) {
  const urls = next.onlinePages.map(p => pageUrl(api, next.sourceId, p));
  const match = await locatePage({ originals, index, urls, seed: next.startPage, signal });
  if (!match || !isCurrent()) return null;
  if (match.confident && !verify) {
    try {
      await decodePage(urls[match.page], signal);
      return isCurrent() ? match.page : null;
    } catch {
      if (!isCurrent()) return null;
    }
  }
  const reference = [index, index - 1, index + 1].find(i =>
    originals[i]?.url && document.querySelector('#reader-stage img[data-img-page="' + i + '"]')?.naturalWidth);
  const originalIndex = reference ?? index;
  return previewPage({ openModal, urls, page: match.page, original: originals[originalIndex]?.url,
    originalLabel: (originalIndex === index ? '原页' : '原源邻页') + ' · ' + (originalIndex + 1),
    source: next.sourceName, signal, verify,
    sourceId: verify || next.backupCandidates?.some(c => c.source_name === next.sourceName) ? next.sourceId : null });
}
