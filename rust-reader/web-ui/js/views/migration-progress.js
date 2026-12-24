import { api } from '../api.js';
import { showToast, store } from '../state.js';
import { createProgressOutbox, JOURNAL_PREFIX } from './migration-outbox.js';

function progressStorage() {
  const native = globalThis.window?.sumiMigrationProgress;
  if (native) return {
    read: () => Object.entries(JSON.parse(native.read())),
    write: (key, value) => native.write(key, value),
    remove: key => native.remove(key),
  };
  return {
    read() {
      return Array.from({ length: localStorage.length }, (_, i) => {
        const key = localStorage.key(i);
        return [key, key?.startsWith(JOURNAL_PREFIX) ? localStorage.getItem(key) : null];
      });
    },
    write(key, value) { localStorage.setItem(key, value); return true; },
    remove(key) { localStorage.removeItem(key); },
  };
}

const warned = new Map();
const saved = new EventTarget();
let retryTimer;
const progress = createProgressOutbox({
  storage: progressStorage(),
  paused: () => store.incognito,
  async send(id, payload) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    try {
      const res = await api.saveMigrationProgress(id, payload, { signal: controller.signal });
      if (res?.ok === true && !res.skipped) {
        warned.delete(id);
        // A save may commit before the reader closes, or during a later replay.
        const { source_id, manga_key, keep_position } = payload;
        saved.dispatchEvent(new CustomEvent('saved', { detail: { id, source_id, manga_key, keep_position } }));
      }
      return res;
    } finally { clearTimeout(timeout); }
  },
  interrupted(id, durable) {
    if (warned.get(id) !== durable) {
      warned.set(id, durable);
      showToast(durable ? '续读进度已暂存，本机服务恢复后会补写' : '续读进度尚未保存，请保持 Sumi 打开', durable ? 'info' : 'error');
    }
    // A local service can drop while the OS still considers the browser online.
    if (navigator.onLine !== false && !retryTimer) {
      retryTimer = setTimeout(() => { retryTimer = null; progress.flush(); }, 5000);
    }
  },
});

export const stageMigrationProgress = progress.stage;
export const waitForMigration = progress.flush;

export function onMigrationSaved(listener, signal) {
  saved.addEventListener('saved', event => listener(event.detail), { signal });
}

export function watchMigrationProgress() {
  const replay = () => progress.flush();
  window.addEventListener('online', replay);
  window.addEventListener('pageshow', replay);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) replay(); });
  replay();
}
