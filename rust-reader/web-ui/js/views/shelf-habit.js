import { bridge } from '../bridge.js';
import { store } from '../state.js';
import { shelfHabitValue, sameShelfHabit } from '../shelf-habit-value.js';

// One owner for the device choice. Views remain ephemeral and contain query.
export function createShelfHabit(storage, privateMode) {
  let observer = () => {};
  let loaded, tail = Promise.resolve(), revision = 0, edits = 0;
  const state = {saved:null, busy:false, message:'', scope:''};
  function load() {
    if (!loaded) {
      const version = revision;
      loaded = storage.getShelfHabit().then(({value, scope}) => {
        if (revision !== version || privateMode()) return;
        state.saved = value;
        state.scope = scope;
      }).catch(() => {
        if (revision === version && !privateMode()) state.message = '无法读取常用；当前筛选仅本次有效，可重试记住';
      });
    }
    return loaded;
  }
  return {
    state,
    observe(fn) { observer = fn; },
    async restore(view) {
      if (view.habitReady || privateMode()) return;
      view.habitReady = true;
      const version = revision, edit = edits;
      await load();
      if (version === revision && !privateMode()) {
        if (edit === edits && state.saved) Object.assign(view, state.saved);
        // A user's draft wins, but the active controls still need the loaded
        // habit (or read failure) so use/cancel do not require another click.
        observer();
      }
    },
    edited() { edits++; if (!state.busy) state.message = ''; },
    privacyChanged() { revision++; edits++; loaded = undefined; state.busy = false; state.message = ''; },
    async write(view, cancel = false) {
      if (privateMode()) return;
      // Project the draft, never serialize it.
      const value = cancel ? null : shelfHabitValue({filter:view.filter, offline:view.offline});
      const version = ++revision, edit = edits;
      state.busy = true;
      state.message = cancel ? '正在取消常用…' : '正在记住筛选…';
      observer();
      const operation = tail.catch(() => {}).then(async () => {
        // Coalesce unsent older requests; native receipts may still arrive late.
        if (version !== revision || privateMode()) return;
        const result = await storage.setShelfHabit(value);
        if (version !== revision || privateMode()) return;
        if (result.saved !== true || (value ? !sameShelfHabit(result.value,value) : result.value !== null)) {
          throw new Error('常用筛选未获存储确认');
        }
        state.saved = value;
        state.scope = result.scope;
        state.message = cancel ? '已取消常用；重开显示全部，本次筛选保留' :
          edit === edits ? '已记住；重开使用这组筛选' : '已记住之前明确选择的组合；当前筛选未保存';
      });
      tail = operation;
      try { await operation; }
      catch (error) {
        if (version === revision && !privateMode() && /超时/.test(error?.message || '')) {
          state.message = cancel ? '取消未获确认；可重试，或重开核对常用' : '保存未获确认；可重试，或重开核对常用';
        } else if (version === revision && !privateMode()) state.message = cancel ?
          '取消失败，原常用保留；请重试' : '未能记住，当前筛选仅本次有效；请重试';
      } finally {
        if (version === revision) { state.busy = false; observer(); }
      }
    },
    use(view) {
      if (privateMode() || !state.saved) return;
      edits++;
      if (!state.busy) state.message = '';
      Object.assign(view, state.saved, {query:'',limit:24});
    },
  };
}

export const shelfHabit = createShelfHabit(bridge, () => store.incognito);
