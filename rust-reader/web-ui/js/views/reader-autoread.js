/* ==========================================================================
   页间 v6.6 · Panels / Chunky 招牌免手自动阅读控制器（Auto-Scroll & Auto-Page）
   - 条漫模式：requestAnimationFrame 帧率无关匀速滚动（亚像素累加，低速不卡顿）
   - 分页模式：可调间隔自动翻页 + 顶部 2px 极细倒计时进度微条回调
   - 人性化中断：用户触控/滚轮/手动翻页/切出阅读器时优雅暂停，销毁时彻底清理
   ========================================================================== */

const STORAGE_KEY_SPEED = 'yejian_autoread_speed_v1';

export const AUTO_READ_MIN_LEVEL = 1;
export const AUTO_READ_MAX_LEVEL = 5;
export const AUTO_READ_DEFAULT_LEVEL = 3;

// 档位 1~5：条漫滚动速度（px/s），覆盖约 25px/s ~ 160px/s
const WEBTOON_PX_PER_SEC = [28, 52, 82, 120, 160];

// 档位 1~5：单/双页翻页间隔（ms），档位越高越快
const PAGED_INTERVAL_MS = [18000, 12000, 8000, 5000, 3000];

function clampLevel(level) {
  const n = Math.round(Number(level));
  if (!Number.isFinite(n)) return AUTO_READ_DEFAULT_LEVEL;
  return Math.max(AUTO_READ_MIN_LEVEL, Math.min(AUTO_READ_MAX_LEVEL, n));
}

export function loadAutoReadSpeed() {
  try {
    const raw = window.localStorage?.getItem(STORAGE_KEY_SPEED);
    if (raw !== null && raw !== undefined && raw !== '') {
      return clampLevel(Number(raw));
    }
  } catch {
    // 隐私模式或无 localStorage 时回退默认值
  }
  return AUTO_READ_DEFAULT_LEVEL;
}

export function saveAutoReadSpeed(level) {
  const clamped = clampLevel(level);
  try {
    window.localStorage?.setItem(STORAGE_KEY_SPEED, String(clamped));
  } catch {
    // 静默容错
  }
  return clamped;
}

export function getAutoReadSpeedMeta(level, isWebtoon) {
  const lv = clampLevel(level);
  const idx = lv - 1;
  const pxPerSec = WEBTOON_PX_PER_SEC[idx];
  const intervalMs = PAGED_INTERVAL_MS[idx];
  const intervalSec = Math.round(intervalMs / 1000);
  return {
    level: lv,
    pxPerSec,
    intervalMs,
    intervalSec,
    label: isWebtoon ? `${lv}档 · ${pxPerSec}px/s` : `${lv}档 · ${intervalSec}秒/页`,
    shortLabel: isWebtoon ? `${lv}档` : `${intervalSec}s`,
  };
}

/**
 * 创建免手自动阅读控制器
 * @param {object} options
 * @param {() => boolean|void} options.onNextPage 分页模式到点翻下一页；返回 false 表示已到末页
 * @param {() => HTMLElement|null} options.getScrollContainer 获取条漫滚动容器
 * @param {() => boolean} options.isWebtoonMode 当前是否为条漫模式
 * @param {(state: object) => void} [options.onStateChange] 状态变化回调
 * @param {(ratio: number, visible: boolean) => void} [options.onProgress] 顶部 2px 倒计时进度回调
 */
export function createAutoReadController({
  onNextPage,
  getScrollContainer,
  isWebtoonMode,
  onStateChange,
  onProgress,
} = {}) {
  let running = false;
  let speedLevel = loadAutoReadSpeed();
  let rafId = 0;
  let lastFrameTs = 0;
  let subPixelCarry = 0;
  let pageElapsedMs = 0;
  let sleepMinutes = 0;
  let sleepEndsAt = 0;
  let destroyed = false;

  const isWebtoon = () => Boolean(typeof isWebtoonMode === 'function' && isWebtoonMode());

  const emitProgress = (ratio, visible) => {
    if (typeof onProgress === 'function') {
      const clamped = Math.max(0, Math.min(1, Number(ratio) || 0));
      onProgress(clamped, Boolean(visible));
    }
  };

  const getSleepRemainingSec = () => {
    if (!sleepEndsAt || sleepMinutes <= 0) return 0;
    return Math.max(0, Math.ceil((sleepEndsAt - Date.now()) / 1000));
  };

  const getState = (reason = '') => {
    const webtoon = isWebtoon();
    const meta = getAutoReadSpeedMeta(speedLevel, webtoon);
    return {
      running,
      level: meta.level,
      isWebtoon: webtoon,
      pxPerSec: meta.pxPerSec,
      intervalMs: meta.intervalMs,
      intervalSec: meta.intervalSec,
      label: meta.label,
      shortLabel: meta.shortLabel,
      sleepMinutes,
      sleepRemainingSec: getSleepRemainingSec(),
      reason,
    };
  };

  const emitState = (reason = '') => {
    if (destroyed) return;
    if (typeof onStateChange === 'function') {
      onStateChange(getState(reason));
    }
  };

  const stopLoop = () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    lastFrameTs = 0;
    subPixelCarry = 0;
  };

  const pause = (reason = 'manual') => {
    const wasRunning = running;
    running = false;
    stopLoop();
    pageElapsedMs = 0;
    emitProgress(0, false);
    if (wasRunning) {
      emitState(reason);
    }
  };

  const tick = (now) => {
    if (destroyed || !running) {
      stopLoop();
      return;
    }

    if (sleepEndsAt > 0 && Date.now() >= sleepEndsAt) {
      sleepEndsAt = 0;
      pause('sleep_timer');
      return;
    }

    if (!lastFrameTs) {
      lastFrameTs = now;
    }
    // 限制单帧最大 dt（100ms），避免切后台回来后瞬间大跨度跳动
    const dtMs = Math.min(100, Math.max(0, now - lastFrameTs));
    lastFrameTs = now;

    const webtoon = isWebtoon();
    const meta = getAutoReadSpeedMeta(speedLevel, webtoon);

    if (webtoon) {
      emitProgress(0, false);
      const container = typeof getScrollContainer === 'function' ? getScrollContainer() : null;
      if (!container) {
        pause('no_container');
        return;
      }

      const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
      if (maxScrollTop <= 2) {
        pause('reached_bottom');
        return;
      }

      const deltaPx = (meta.pxPerSec * dtMs) / 1000 + subPixelCarry;
      const stepPx = Math.floor(deltaPx);
      subPixelCarry = deltaPx - stepPx;

      if (stepPx > 0) {
        const nextTop = Math.min(maxScrollTop, container.scrollTop + stepPx);
        container.scrollTop = nextTop;
        if (nextTop >= maxScrollTop - 1) {
          pause('reached_bottom');
          return;
        }
      } else if (container.scrollTop >= maxScrollTop - 1) {
        pause('reached_bottom');
        return;
      }
    } else {
      pageElapsedMs += dtMs;
      const ratio = Math.min(1, pageElapsedMs / Math.max(500, meta.intervalMs));
      emitProgress(ratio, true);

      if (pageElapsedMs >= meta.intervalMs) {
        pageElapsedMs = 0;
        emitProgress(0, true);
        let advanced = true;
        if (typeof onNextPage === 'function') {
          const res = onNextPage();
          if (res === false) advanced = false;
        }
        if (!advanced) {
          pause('reached_end');
          return;
        }
      }
    }

    if (running && !destroyed) {
      rafId = requestAnimationFrame(tick);
    }
  };

  const start = () => {
    if (destroyed) return;
    if (running) return;
    running = true;
    lastFrameTs = 0;
    subPixelCarry = 0;
    pageElapsedMs = 0;
    if (sleepMinutes > 0) {
      sleepEndsAt = Date.now() + sleepMinutes * 60_000;
    }
    emitProgress(0, !isWebtoon());
    emitState('started');
    rafId = requestAnimationFrame(tick);
  };

  const setSleepTimerMinutes = (mins) => {
    const allowed = [0, 10, 20, 30];
    const next = allowed.includes(Number(mins)) ? Number(mins) : 0;
    sleepMinutes = next;
    sleepEndsAt = running && next > 0 ? Date.now() + next * 60_000 : 0;
    emitState('sleep_timer_changed');
    return sleepMinutes;
  };

  const cycleSleepTimer = () => {
    const order = [0, 10, 20, 30];
    const idx = order.indexOf(sleepMinutes);
    return setSleepTimerMinutes(order[(idx + 1) % order.length]);
  };

  const toggle = () => {
    if (running) pause('manual');
    else start();
  };

  const setSpeed = (level) => {
    if (destroyed) return speedLevel;
    const next = saveAutoReadSpeed(level);
    if (next !== speedLevel) {
      speedLevel = next;
      // 调速时若当前在分页模式，按比例平滑保留进度不突兀重置
      if (running && !isWebtoon()) {
        const meta = getAutoReadSpeedMeta(speedLevel, false);
        pageElapsedMs = Math.min(pageElapsedMs, meta.intervalMs * 0.92);
      }
      emitState('speed_changed');
    }
    return speedLevel;
  };

  const stepSpeed = (delta) => setSpeed(speedLevel + (Number(delta) || 0));

  const notifyUserInteraction = (reason = 'user') => {
    if (running) {
      pause(reason);
    }
  };

  const notifyModeChanged = () => {
    if (destroyed) return;
    pageElapsedMs = 0;
    subPixelCarry = 0;
    lastFrameTs = 0;
    if (running) {
      emitProgress(0, !isWebtoon());
      emitState('mode_changed');
    } else {
      emitProgress(0, false);
    }
  };

  const destroy = () => {
    destroyed = true;
    running = false;
    stopLoop();
    pageElapsedMs = 0;
  };

  return {
    start,
    pause,
    toggle,
    setSpeed,
    stepSpeed,
    setSleepTimerMinutes,
    cycleSleepTimer,
    notifyUserInteraction,
    notifyModeChanged,
    getState,
    isRunning: () => running,
    destroy,
  };
}
