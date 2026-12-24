/* ==========================================================================
   页间 v6 · SSE 实时事件客户端 (/api/events)
   支持指数退避自动重连，分发：
   connected / download_updated / translate_done / translate_failed / updates_checked / library_changed
   ========================================================================== */

import { withTokenUrl } from './api.js';

const EVENT_TYPES = [
  'connected',
  'download_updated',
  'translate_done',
  'translate_failed',
  'updates_checked',
  'updates_changed',
  'library_changed',
  'incognito_changed',
];

class SseClient {
  constructor() {
    this.es = null;
    this.listeners = new Map();
    this.statusListeners = new Set();
    this.connected = false;
    this.retryDelay = 1200;
    this.retryTimer = null;
    this.stopped = false;
  }

  on(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
    return () => this.listeners.get(type)?.delete(fn);
  }

  onStatus(fn) {
    this.statusListeners.add(fn);
    fn(this.connected);
    return () => this.statusListeners.delete(fn);
  }

  _emit(type, payload) {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(payload);
      } catch (err) {
        console.error('[SSE listener error]', type, err);
      }
    }
  }

  _setStatus(ok) {
    if (this.connected === ok) return;
    this.connected = ok;
    for (const fn of this.statusListeners) {
      try {
        fn(ok);
      } catch {
        // ignore
      }
    }
  }

  connect() {
    this.stopped = false;
    if (this.es) {
      try { this.es.close(); } catch { /* ignore */ }
      this.es = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    const url = withTokenUrl('/api/events');
    try {
      const es = new EventSource(url, { withCredentials: true });
      this.es = es;

      es.onopen = () => {
        this.retryDelay = 1200;
        this._setStatus(true);
      };

      es.onerror = () => {
        this._setStatus(false);
        try { es.close(); } catch { /* ignore */ }
        this.es = null;
        if (!this.stopped) {
          const delay = this.retryDelay;
          this.retryDelay = Math.min(this.retryDelay * 1.6, 15000);
          this.retryTimer = setTimeout(() => this.connect(), delay);
        }
      };

      for (const type of EVENT_TYPES) {
        es.addEventListener(type, (evt) => {
          let parsed = null;
          try {
            parsed = evt.data ? JSON.parse(evt.data) : {};
          } catch {
            parsed = { raw: evt.data };
          }
          if (type === 'connected') this._setStatus(true);
          this._emit(type, parsed);
        });
      }

      // 兜底默认 message 事件
      es.onmessage = (evt) => {
        try {
          const parsed = JSON.parse(evt.data);
          if (parsed?.type) this._emit(parsed.type, parsed.data ?? parsed);
        } catch {
          // ignore
        }
      };
    } catch {
      this._setStatus(false);
    }
  }

  disconnect() {
    this.stopped = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.es) {
      try { this.es.close(); } catch { /* ignore */ }
      this.es = null;
    }
    this._setStatus(false);
  }
}

export const sse = new SseClient();
