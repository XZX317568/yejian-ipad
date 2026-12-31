/* ==========================================================================
   页间 v6 · iOS / Android 原生 WebView Bridge + 桌面浏览器优雅降级
   支持：pickFiles, shareFile, openWebVerify, savePageImage, setKeepAwake,
         setStatusBarHidden, setReaderActive, haptic
   ========================================================================== */

import { api } from './api.js';
import { parseShelfHabit, shelfHabitValue, sameShelfHabit } from './shelf-habit-value.js';

const pendingCalls = new Map();
let callCounter = 0;
const MAX_SAVE_IMAGE_BYTES = 32 * 1024 * 1024;

function getNativeHandler() {
  try {
    return window.webkit?.messageHandlers?.yejianNative || null;
  } catch {
    return null;
  }
}

export function isIosNative() {
  return Boolean(getNativeHandler());
}

function getAndroidIconBridge() {
  try {
    const native = window.sumiAndroid;
    return native && typeof native.getAppIcon === 'function' && typeof native.setAppIcon === 'function'
      ? native
      : null;
  } catch {
    return null;
  }
}

function getAndroidNativeBridge() {
  try {
    const native = window.sumiNative;
    return native && typeof native === 'object' ? native : null;
  } catch {
    return null;
  }
}

export function isAndroidNative() {
  return Boolean(getAndroidIconBridge() || getAndroidNativeBridge());
}

export function hasNativeAppIcon() {
  return Boolean(getAndroidIconBridge()) || isIosNative();
}

// 供 iOS Swift / Android Java 原生壳异步回传结果的全局回调入口
function handleNativeCallback(callId, ok, payload) {
  const entry = pendingCalls.get(callId);
  if (!entry) return;
  pendingCalls.delete(callId);
  if (ok) entry.resolve(payload);
  else entry.reject(new Error(typeof payload === 'string' ? payload : (payload?.error || '原生操作已取消')));
}

function ensureNativeCallback() {
  if (typeof window !== 'undefined') {
    window.__yejianNativeCallback = handleNativeCallback;
  }
}

ensureNativeCallback();

function callAndroidAsync(invoker, timeoutMs = 180000) {
  ensureNativeCallback();
  const id = `cb_${++callCounter}_${Date.now()}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCalls.delete(id);
      reject(new Error('原生桥接响应超时'));
    }, timeoutMs);
    pendingCalls.set(id, {
      resolve: (val) => { clearTimeout(timer); resolve(val); },
      reject: (err) => { clearTimeout(timer); reject(err); },
    });
    try {
      invoker(id);
    } catch (err) {
      clearTimeout(timer);
      pendingCalls.delete(id);
      reject(err);
    }
  });
}

function bytesToBase64(bytes) {
  if (typeof btoa !== 'function' && typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x4000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode.apply(null, sub);
  }
  return btoa(binary);
}

async function extractImageBase64(blobOrDataUrl) {
  if (typeof blobOrDataUrl === 'string') {
    const match = blobOrDataUrl.trim().match(/^data:([^;,]+);base64,(.+)$/is);
    if (!match) {
      throw new Error('无效的图片 Data URL');
    }
    const mimeType = match[1].trim().toLowerCase();
    const base64Data = match[2].replace(/\s+/g, '');
    const approxBytes = Math.floor((base64Data.length * 3) / 4);
    if (!base64Data || approxBytes > MAX_SAVE_IMAGE_BYTES) {
      throw new Error('图片体积超出 32 MiB 限制');
    }
    return { base64Data, mimeType };
  }
  if (blobOrDataUrl && typeof blobOrDataUrl.arrayBuffer === 'function') {
    if (typeof blobOrDataUrl.size === 'number' && blobOrDataUrl.size > MAX_SAVE_IMAGE_BYTES) {
      throw new Error('图片体积超出 32 MiB 限制');
    }
    const buf = await blobOrDataUrl.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_SAVE_IMAGE_BYTES) {
      throw new Error('图片体积无效或超出 32 MiB 限制');
    }
    const mimeType = String(blobOrDataUrl.type || 'image/jpeg').trim().toLowerCase() || 'image/jpeg';
    return { base64Data: bytesToBase64(bytes), mimeType };
  }
  throw new Error('不支持的图片数据类型');
}

function hasValidCookies(cookies) {
  if (Array.isArray(cookies)) {
    return cookies.some((item) => typeof item === 'string' && item.includes('='));
  }
  if (typeof cookies === 'string') {
    return cookies.trim().length > 0 && cookies.includes('=');
  }
  if (cookies && typeof cookies === 'object') {
    return Object.keys(cookies).length > 0;
  }
  return false;
}

function postNative(action, params = {}, expectReply = false, timeoutMs = 120000) {
  ensureNativeCallback();
  const handler = getNativeHandler();
  if (!handler) return Promise.resolve(null);
  if (!expectReply) {
    try {
      handler.postMessage({ action, params });
    } catch {
      // 忽略原生不可用
    }
    return Promise.resolve(true);
  }
  const id = `cb_${++callCounter}_${Date.now()}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCalls.delete(id);
      reject(new Error('原生桥接响应超时'));
    }, timeoutMs);
    pendingCalls.set(id, {
      resolve: (val) => { clearTimeout(timer); resolve(val); },
      reject: (err) => { clearTimeout(timer); reject(err); },
    });
    try {
      handler.postMessage({ action, params, callbackId: id });
    } catch (err) {
      clearTimeout(timer);
      pendingCalls.delete(id);
      reject(err);
    }
  });
}

function browserPickFiles({ accept = '.cbz,.cbr,.cbt,.zip', multiple = true } = {}) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    document.body.appendChild(input);
    let settled = false;
    const cleanup = () => {
      if (input.parentNode) input.parentNode.removeChild(input);
    };
    input.addEventListener('change', () => {
      if (settled) return;
      settled = true;
      const files = Array.from(input.files || []);
      cleanup();
      resolve({ kind: 'files', files });
    });
    // 处理取消选择
    window.addEventListener('focus', () => {
      setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanup();
          resolve({ kind: 'files', files: [] });
        }
      }, 350);
    }, { once: true });
    input.click();
  });
}

const HABIT_KEY = 'reader.shelfHabit';
let habitBackend;
async function habitStorage() {
  if (habitBackend) return habitBackend;
  const native = getAndroidNativeBridge();
  if (typeof native?.getShelfHabit === 'function' && typeof native?.setShelfHabit === 'function') {
    return habitBackend = {
      scope:'设备本地',
      read:() => callAndroidAsync(id => native.getShelfHabit(id), 3000),
      write:value => callAndroidAsync(id => native.setShelfHabit(value == null ? '' : JSON.stringify(value), id), 3000),
    };
  }
  if (isIosNative()) {
    try {
      const initial = await postNative('getShelfHabit', {}, true, 3000);
      let first = true;
      return habitBackend = {scope:'设备本地',
        read:async () => { if (first) { first = false; return initial; } return postNative('getShelfHabit', {}, true, 3000); },
        write:value => postNative('setShelfHabit', {value}, true, 3000),
      };
    } catch (error) {
      // Only a known old-shell capability rejection permits same-origin storage.
      if (!String(error.message).includes('不支持的原生操作')) throw error;
    }
  }
  return habitBackend = {scope:'仅当前浏览器或旧壳地址',
    read:async () => ({value:parseShelfHabit(localStorage.getItem(HABIT_KEY))}),
    write:async value => {
      if (value == null) localStorage.removeItem(HABIT_KEY);
      else localStorage.setItem(HABIT_KEY, JSON.stringify(value));
      return {saved:true, value:parseShelfHabit(localStorage.getItem(HABIT_KEY))};
    },
  };
}

export const bridge = {
  isIosNative,
  isAndroidNative,
  hasNativeAppIcon,

  async getShelfHabit() {
    const backend = await habitStorage();
    const result = await backend.read();
    if (!result || result.ok === false || !Object.hasOwn(result,'value')) throw new Error('无法读取常用筛选');
    return {value:parseShelfHabit(result.value), scope:backend.scope};
  },

  async setShelfHabit(input) {
    const value = input == null ? null : shelfHabitValue(input);
    const backend = await habitStorage();
    const result = await backend.write(value);
    if (result?.saved !== true || !Object.hasOwn(result,'value')) throw new Error('未能保存常用筛选');
    const actual = parseShelfHabit(result.value);
    if (value ? !sameShelfHabit(value,actual) : actual !== null) throw new Error('常用筛选未获存储确认');
    return {saved:true,value:actual,scope:backend.scope};
  },

  async getUiSystem() {
    const native = getAndroidNativeBridge();
    if (typeof native?.getUiSystem === 'function') return native.getUiSystem();
    if (isIosNative()) return (await postNative('getUiSystem', {}, true))?.value;
    return null;
  },

  async setUiSystem(value) {
    if (value !== 'apple' && value !== 'google') return;
    const native = getAndroidNativeBridge();
    if (typeof native?.setUiSystem === 'function') native.setUiSystem(value);
    else if (isIosNative()) await postNative('setUiSystem', { value }, true);
  },

  async getAppIcon() {
    const android = getAndroidIconBridge();
    if (android) {
      const raw = android.getAppIcon();
      return typeof raw === 'string' ? JSON.parse(raw) : raw;
    }
    if (isIosNative()) {
      return postNative('getAppIcon', {}, true);
    }
    return null;
  },

  async setAppIcon(id) {
    const android = getAndroidIconBridge();
    if (android) {
      const raw = android.setAppIcon(String(id));
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (parsed && parsed.ok === false) {
        throw new Error(parsed.error || '系统未能更换桌面图标');
      }
      return parsed;
    }
    if (isIosNative()) {
      return postNative('setAppIcon', { id: String(id) }, true);
    }
    return null;
  },

  /**
   * 文件选择：iOS 优先调用 UIDocumentPickerViewController（返回路径或文件），
   * 非 iOS 浏览器无缝降级为 <input type="file"> 返回 File[]。
   */
  async pickFiles(mode = 'archives', options = {}) {
    if (isIosNative()) {
      try {
        const res = await postNative('pickFiles', { mode, ...options }, true);
        if (res && Array.isArray(res.paths)) {
          return { kind: 'paths', paths: res.paths };
        }
      } catch {
        // 若原生暂不支持该回调则自动回退浏览器 input
      }
    }
    const acceptMap = {
      archives: '.cbz,.cbr,.cbt,.zip,.tar,.rar',
      js: '.js,.mjs,.txt',
      backup: '.json,.zip,.yejian',
      aix: '.aix,.zip',
    };
    return browserPickFiles({
      accept: options.accept || acceptMap[mode] || '*/*',
      multiple: options.multiple ?? (mode === 'archives'),
    });
  },

  /**
   * 分享文件：iOS 走 UIActivityViewController；浏览器尝试 Web Share 或下载。
   */
  async shareFile(pathOrUrl, filename = 'yejian-export.json') {
    if (isIosNative()) {
      const res = await postNative('shareFile', { path: pathOrUrl, filename }, true);
      if (res && res.ok === false && res.error) {
        throw new Error(String(res.error));
      }
      return {
        native: true,
        shared: Boolean(res?.ok ?? true),
        ...(res && typeof res === 'object' ? res : {}),
      };
    }
    if (typeof pathOrUrl === 'string' && pathOrUrl.startsWith('blob:')) {
      const a = document.createElement('a');
      a.href = pathOrUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      return true;
    }
    if (navigator.share && typeof pathOrUrl === 'string') {
      try {
        await navigator.share({ title: filename, url: pathOrUrl });
        return true;
      } catch {
        // ignore cancel
      }
    }
    return false;
  },

  /**
   * 过盾 / 网站登录验证：Android / iOS 唤起独立模态 WebView 并将 Cookie 同步至 Rust；
   * 桌面浏览器在新标签打开目标页并返回 { fallback: true } 提示展示手动 Cookie 回传框。
   */
  async openWebVerify(url, userAgent = '', sourceId = '') {
    const android = getAndroidNativeBridge();
    if (isAndroidNative() && android && typeof android.openWebVerify === 'function') {
      try {
        const res = await callAndroidAsync(
          (cbId) => android.openWebVerify(
            String(url || ''),
            String(userAgent || ''),
            String(sourceId || ''),
            cbId,
          ),
          300000,
        );
        if (!res || res.cancelled) {
          return { native: true, cancelled: true, ...(res?.error ? { error: res.error } : {}) };
        }
        const targetUrl = String(res.url || url || '').trim();
        const actualUa = String(res.user_agent || userAgent || '').trim();
        const cookies = res.cookies;
        if (hasValidCookies(cookies)) {
          await api.submitSourceCookies(
            { url: targetUrl, cookies, user_agent: actualUa },
            { silent: true },
          );
          return {
            native: true,
            cancelled: false,
            synced: true,
            url: targetUrl,
            cookies,
            user_agent: actualUa,
          };
        }
        return {
          native: true,
          cancelled: false,
          synced: false,
          url: targetUrl,
          cookies: Array.isArray(cookies) ? cookies : [],
          user_agent: actualUa,
        };
      } catch (err) {
        return { native: true, cancelled: true, synced: false, error: err?.message || '验证已取消' };
      }
    }
    if (isIosNative()) {
      try {
        const res = await postNative('openWebVerify', { url, userAgent, sourceId }, true);
        return { native: true, ...(res || {}) };
      } catch (err) {
        return { native: true, cancelled: true, error: err.message };
      }
    }
    if (url && typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
    return { native: false, fallback: true };
  },

  /**
   * 保存阅读器当前页原图到手机相册（Android 10+ 零权限 MediaStore，Android 7-9 系统分享面板；
   * 桌面浏览器与 iOS 返回 { native: false, fallback: true } 由调用方走原有下载链路）。
   */
  async savePageImage(blobOrDataUrl, filename = 'sumi-page.jpg') {
    const android = getAndroidNativeBridge();
    if (!isAndroidNative() || !android || typeof android.saveImageToGallery !== 'function') {
      return { native: false, fallback: true };
    }
    const { base64Data, mimeType } = await extractImageBase64(blobOrDataUrl);
    const res = await callAndroidAsync(
      (cbId) => android.saveImageToGallery(base64Data, mimeType, String(filename || 'sumi-page.jpg'), cbId),
      30000,
    );
    if (res && res.ok === false) {
      throw new Error(res.error || '保存图片到相册失败');
    }
    return {
      native: true,
      ok: Boolean(res?.ok ?? true),
      saved: Boolean(res?.saved),
      shared: Boolean(res?.shared),
      location: res?.location || '',
      filename: res?.filename || filename,
    };
  },

  setKeepAwake(enabled) {
    const android = getAndroidNativeBridge();
    if (android && typeof android.setKeepAwake === 'function') {
      try {
        android.setKeepAwake(Boolean(enabled));
      } catch {
        // 忽略原生不可用
      }
      return;
    }
    if (isIosNative()) {
      postNative('setKeepAwake', { enabled: Boolean(enabled) }, false);
    }
  },

  setStatusBarHidden(hidden) {
    const android = getAndroidNativeBridge();
    if (android && typeof android.setStatusBarHidden === 'function') {
      try {
        android.setStatusBarHidden(Boolean(hidden));
      } catch {
        // 忽略原生不可用
      }
      return;
    }
    if (isIosNative()) {
      postNative('setStatusBarHidden', { hidden: Boolean(hidden) }, false);
    }
  },

  haptic(style = 'light') {
    const normalized = String(style || 'light');
    const android = getAndroidNativeBridge();
    if (android && typeof android.haptic === 'function') {
      try {
        android.haptic(normalized);
      } catch {
        // 忽略原生不可用
      }
      return;
    }
    if (isIosNative()) {
      postNative('haptic', { style: normalized }, false);
    }
  },

  setReaderActive(active) {
    const android = getAndroidNativeBridge();
    if (android && typeof android.setReaderActive === 'function') {
      try {
        android.setReaderActive(Boolean(active));
      } catch {
        // 忽略原生不可用
      }
    }
  },
};
