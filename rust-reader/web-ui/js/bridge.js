/* ==========================================================================
   页间 v6 · iOS 原生 WKWebView Bridge + 桌面浏览器优雅降级
   支持：pickFiles, shareFile, openWebVerify, setKeepAwake, setStatusBarHidden, haptic
   ========================================================================== */

const pendingCalls = new Map();
let callCounter = 0;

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

// 供 Swift 壳异步回传结果的全局回调入口
window.__yejianNativeCallback = function __yejianNativeCallback(callId, ok, payload) {
  const entry = pendingCalls.get(callId);
  if (!entry) return;
  pendingCalls.delete(callId);
  if (ok) entry.resolve(payload);
  else entry.reject(new Error(typeof payload === 'string' ? payload : (payload?.error || '原生操作已取消')));
};

function postNative(action, params = {}, expectReply = false) {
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
    }, 120000);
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

export const bridge = {
  isIosNative,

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
   * 过盾 / 网站登录验证：iOS 唤起独立模态 WKWebView 并将 Cookie 同步至 Rust；
   * 桌面浏览器在新标签打开目标页并返回 { fallback: true } 提示展示手动 Cookie 回传框。
   */
  async openWebVerify(url, userAgent = '', sourceId = '') {
    if (isIosNative()) {
      try {
        const res = await postNative('openWebVerify', { url, userAgent, sourceId }, true);
        return { native: true, ...(res || {}) };
      } catch (err) {
        return { native: true, cancelled: true, error: err.message };
      }
    }
    if (url) {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
    return { native: false, fallback: true };
  },

  setKeepAwake(enabled) {
    if (isIosNative()) {
      postNative('setKeepAwake', { enabled: Boolean(enabled) }, false);
    }
  },

  setStatusBarHidden(hidden) {
    if (isIosNative()) {
      postNative('setStatusBarHidden', { hidden: Boolean(hidden) }, false);
    }
  },

  haptic(style = 'light') {
    if (isIosNative()) {
      postNative('haptic', { style }, false);
    }
  },
};
