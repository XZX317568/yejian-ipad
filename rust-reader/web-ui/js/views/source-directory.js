// Only bundled scripts can be selected here. Installation always requires a tap.
const available = new Map([
  ['xkcd', ['xkcd', '英文短篇 · 可搜索 Python']],
  ['peppercarrot', ['Pepper&Carrot', '英文连载 · 小辣椒与萝卜头']],
]);

export function publicComics(sources) {
  const installed = new Set((sources || []).map(s => s.id));
  return `<div class="eco-section"><h3 class="eco-section-title">公开漫画</h3>
    <p class="field-hint">任选一个试读，无需配置服务器。添加后会从作者网站加载英文漫画。</p>
    ${[...available].map(([key, [title, desc]]) => {
      const exists = installed.has(`js:live.${key}`);
      return `<div class="ext-item"><div class="ext-item-info"><div class="ext-item-name">${title}</div>
        <div class="ext-item-sub">${desc}</div></div>
        <button type="button" data-public-comic="${key}" aria-label="${exists ? '已添加' : '添加'} ${title}" class="btn btn-secondary btn-sm" ${exists ? 'disabled' : ''}>${exists ? '已添加' : '添加'}</button></div>`;
    }).join('')}</div>`;
}

export async function installPublicComic(key, api) {
  if (!available.has(key)) throw new Error('未知来源');
  const res = await fetch(new URL(`../../sources/${key}.js`, import.meta.url), { cache: 'no-store' });
  if (!res.ok || !res.headers.get('content-type')?.includes('javascript')) {
    throw new Error('未找到随附的漫画来源，请检查安装包是否完整');
  }
  await api.importJsSource({ script: await res.text(), filename: `${key}.js` });
  return available.get(key)[0];
}

export function filterExtensions(entries, query) {
  const words = query.toLowerCase().trim().split(/\s+/);
  return entries.filter(s => {
    const list = [s.name, s.id, s.pkg_name, s.pkgName, s.lang, ...(Array.isArray(s.languages) ? s.languages : [])];
    if (list.some(v => /^zh(?:[-_]|$)/i.test(v || ''))) list.push('中文');
    const text = list.filter(Boolean).join(' ').toLowerCase();
    return words.every(word => text.includes(word));
  });
}

export function extensionList(container, entries, itemHtml) {
  container.innerHTML = `<input type="search" class="input" placeholder="按名称或语言筛选，如 中文" aria-label="筛选扩展">
    <p class="field-hint" aria-live="polite"></p><div class="ext-results"></div>
    <button type="button" class="btn btn-secondary btn-sm">显示更多</button>`;
  const [field, count, rows, more] = container.children;
  let filtered = entries;
  let shown = 0;
  function next() {
    const batch = filtered.slice(shown, shown + 30);
    rows.insertAdjacentHTML('beforeend', batch.map(itemHtml).join(''));
    shown += batch.length;
    more.hidden = shown >= filtered.length;
    count.textContent = filtered.length ? `展示 ${shown} / ${filtered.length} 个扩展` : '没有匹配的扩展';
  }
  field.addEventListener('input', () => {
    filtered = filterExtensions(entries, field.value);
    shown = 0;
    rows.replaceChildren();
    next();
  });
  more.addEventListener('click', next);
  next();
}
