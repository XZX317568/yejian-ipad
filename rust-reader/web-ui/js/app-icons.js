import { covers } from '../icons/catalog.mjs';
import { bridge } from './bridge.js';
import { iconHtml } from './icons.js';
import { refreshMilkFrogs, pulseHeaderFrog } from './mugi.js';
import { isDarkReading, openModal, showToast, store } from './state.js';

// The home screen icon belongs to this device installation, not the shared LAN library.
const storageKey = 'yejian.iconCover';
const ids = Object.keys(covers);
const primary = ids[0];
const source = (id) => `/icons/${id}${isDarkReading() ? '-dark' : ''}.svg`;

let current = primary;
let busy = false;
let supported = !bridge.hasNativeAppIcon();
let loadError = false;
let reading = null;
let redrawPicker = null;

function readSavedCover() {
  try {
    const saved = localStorage.getItem(storageKey);
    return ids.includes(saved) ? saved : primary;
  } catch {
    return primary;
  }
}

export function getSelectedCoverId() {
  return ids.includes(current) ? current : readSavedCover();
}

function saveLocalCover(id) {
  try {
    localStorage.setItem(storageKey, id);
  } catch { /* Ignore storage restrictions when native owns persistence. */ }
}

function paint() {
  const src = source(current);
  document.querySelectorAll('.brand-mark.cover-icon, .brand-mark > img.cover-icon, #app-icon-row img').forEach((img) => {
    img.src = src;
  });
  const favicon = document.querySelector('link[rel="icon"]');
  if (favicon) favicon.href = src;
  const name = document.querySelector('#app-icon-name');
  if (name) name.textContent = loadError ? '未能读取当前图标' : covers[current];
  refreshMilkFrogs(current);
  redrawPicker?.();
}

function readSelection() {
  if (busy || reading) return;
  if (!bridge.hasNativeAppIcon()) {
    current = readSavedCover();
    supported = true;
    loadError = false;
    paint();
    return;
  }
  reading = bridge.getAppIcon().then((result) => {
    if (!ids.includes(result?.id)) throw new Error('无法识别当前图标');
    current = result.id;
    supported = result.supported === true;
    loadError = false;
    saveLocalCover(current);
  }).catch(() => {
    loadError = true;
    supported = false;
  }).finally(() => {
    reading = null;
    paint();
  });
  paint();
}

export function initAppIcon() {
  current = readSavedCover();
  readSelection();
  store.subscribe((topic) => { if (topic === 'theme') paint(); });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) readSelection();
  });
  window.addEventListener('storage', (e) => {
    if (!bridge.hasNativeAppIcon() && (!e.key || e.key === storageKey)) readSelection();
  });
}

export function iconSettingsRow() {
  return `<button type="button" class="settings-row icon-settings" id="app-icon-row"
      data-search-keywords="个性化 奶蛙 吉祥物 主屏幕 桌面图标 ${Object.values(covers).join(' ')}" aria-haspopup="dialog">
    <img class="cover-icon" width="48" height="48" src="${source(current)}" alt="">
    <span class="settings-row-copy"><span class="settings-row-title">应用图标 · 奶蛙</span>
      <span class="settings-row-sub" id="app-icon-name">${covers[current]}</span></span>
    <span class="icon-count">${ids.length} 款</span>${iconHtml('chevron-right', 'icon-sm')}
  </button>`;
}

export function bindIconSettings(container) {
  const opener = container.querySelector('#app-icon-row');
  if (!opener) return;
  if (!supported && !reading && !loadError) readSelection();
  opener.addEventListener('click', () => openPicker(opener));
  paint();
}

async function applySelection(id) {
  if (!ids.includes(id) || !supported || reading || busy || id === current) return false;
  busy = true;
  paint();
  try {
    if (bridge.hasNativeAppIcon()) {
      const result = await bridge.setAppIcon(id);
      if (result?.id !== id) throw new Error('系统未确认更换图标');
      saveLocalCover(id);
    } else {
      try { localStorage.setItem(storageKey, id); }
      catch { throw new Error('浏览器无法保存图标，请允许本地存储后重试'); }
    }
    current = id;
    pulseHeaderFrog('swap');
    return true;
  } finally {
    busy = false;
    paint();
  }
}

function openPicker(opener) {
  let preview = null;
  openModal({
    title: '应用图标 · 奶蛙抱书',
    bodyHtml: `<div class="cover-feature">
        <img class="cover-icon" width="108" height="108" alt="" src="${source(current)}">
        <div aria-live="polite"><strong></strong><div class="cover-hint"></div></div>
      </div>
      <div class="cover-options" role="radiogroup" aria-label="奶蛙的书封">
        ${ids.map((id) => `<label class="cover-choice">
          <input type="radio" name="icon-cover" value="${id}" aria-label="${covers[id]}${id === primary ? '，默认' : ''}">
          <span class="cover-art"><img class="cover-icon" alt="" src="${source(id)}">
            <span class="cover-tick">${iconHtml('check')}</span></span>
          <span>${covers[id]}</span>
        </label>`).join('')}
      </div>`,
    footerHtml: `<button type="button" class="btn btn-ghost" data-default-cover>恢复默认</button>
      <button type="button" class="btn btn-primary" data-apply-cover>使用此图标</button>`,
    onClose() {
      redrawPicker = null;
      if (opener.isConnected) opener.focus({ preventScroll: true });
    },
    onMount(panel, close) {
      panel.classList.add('cover-picker');
      const options = [...panel.querySelectorAll('input[name="icon-cover"]')];
      const apply = panel.querySelector('[data-apply-cover]');
      const reset = panel.querySelector('[data-default-cover]');
      const draw = () => {
        const chosen = preview ?? current;
        panel.querySelector('.cover-feature img').src = source(chosen);
        panel.querySelector('.cover-feature strong').textContent = covers[chosen];
        let hint = chosen === current ? '正在使用' : `正在使用「${covers[current]}」`;
        if (chosen === primary) hint += ' · 默认图标';
        if (reading) hint = '正在读取主屏幕图标…';
        else if (loadError) hint = '未能读取主屏幕图标';
        else if (!supported) hint = '当前设备仅支持预览';
        else if (bridge.isAndroidNative()) hint += ' · 同步更换手机桌面图标';
        else if (!bridge.isIosNative()) hint += ' · 仅此浏览器';
        panel.querySelector('.cover-hint').textContent = hint;
        for (const input of options) {
          input.checked = input.value === chosen;
          input.disabled = busy;
          input.parentElement.querySelector('img').src = source(input.value);
        }
        reset.disabled = busy || chosen === primary;
        apply.disabled = busy || !!reading || (!loadError && (!supported || chosen === current));
        apply.textContent = busy ? '正在更换…' : loadError ? '重新读取' : '使用此图标';
      };
      redrawPicker = draw;
      panel.addEventListener('change', (event) => {
        if (options.includes(event.target)) { preview = event.target.value; draw(); }
      });
      reset.onclick = () => { preview = primary; draw(); options[0].focus(); };
      apply.onclick = async () => {
        if (loadError) { readSelection(); return; }
        try {
          if (await applySelection(preview ?? current)) {
            if (redrawPicker === draw) close();
            if (bridge.isAndroidNative()) {
              showToast(`已换为「${covers[current]}」，手机桌面图标稍后自动刷新`, 'success', 2800);
            } else if (!bridge.isIosNative()) {
              showToast(`已换为「${covers[current]}」`, 'success');
            }
          }
        } catch (err) {
          showToast(err.message, 'error');
          if (bridge.hasNativeAppIcon()) readSelection();
        }
      };
      draw();
      panel.querySelector('[data-modal-close]').focus({ preventScroll: true });
    },
  });
}
