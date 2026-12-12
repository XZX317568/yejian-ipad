/* ==========================================================================
   页间 v6.4 · 本地系列自动合集 + Apple Books 级阅读心流统计（纯前端零依赖）
   ========================================================================== */

import { api } from '../api.js';
import { bridge } from '../bridge.js';
import { iconHtml } from '../icons.js';
import {
  openModal,
  showToast,
  esc,
  bookProgressPercent,
} from '../state.js';
import {
  prefersReducedMotion,
  haptic,
  staggerIn,
} from '../motion.js';
import { hydrateCoverFitAdaptive } from '../cover-fit.js';

export const SERIES_MODE_STORAGE_KEY = 'yejian_library_series_mode_v1';
export const READING_FLOW_STORAGE_KEY = 'yejian_reading_flow_v1';
export const DAILY_GOAL_OPTIONS = [15, 30, 45, 60];

/* ── 系列合集开关持久化 ── */

export function getSeriesGroupingEnabled() {
  try {
    const raw = window.localStorage.getItem(SERIES_MODE_STORAGE_KEY);
    if (raw === null) return true;
    return raw !== '0' && raw !== 'false';
  } catch {
    return true;
  }
}

export function setSeriesGroupingEnabled(enabled) {
  try {
    window.localStorage.setItem(SERIES_MODE_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // 忽略隐私模式写入异常
  }
}

/* ── 本地系列自动合集算法 ── */

const ARCHIVE_EXT_RE = /\.(cbz|cbr|cbt|cb7|zip|rar|tar|7z|pdf)$/i;

/* ── v8.0 P0-2 · 卷号词表扩展 ──
   单位字符表补入日文「巻」（U+5DFB，与中文「卷」U+5377 不同字）——日版漫画最常见卷号格式；
   数字组在阿拉伯+全角数字之外，补入中文数字（第一卷/第九十九卷）与上/中/下卷。 */
const CN_NUM_UNIT_CHARS = '一二三四五六七八九十百千两';
const CN_NUM_UNIT_RE = new RegExp(`[${CN_NUM_UNIT_CHARS}]`);

/** 中文数字 → 数值（支持 一~九千九百九十九，覆盖 第一卷~第九十九卷 绰绰有余） */
export function parseChineseNumber(text) {
  const s = String(text || '').trim();
  if (!s) return NaN;
  const digitMap = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const unitMap = { 十: 10, 百: 100, 千: 1000 };
  let total = 0;
  let section = 0;
  let hasUnit = false;
  let hasDigit = false;
  for (const ch of s) {
    if (ch in digitMap) {
      section = section * 10 + digitMap[ch];
      hasDigit = true;
    } else if (ch in unitMap) {
      const unit = unitMap[ch];
      if (section === 0) section = 1; // 「十五/百/千」开头的隐式一
      section *= unit;
      total += section;
      section = 0;
      hasUnit = true;
    } else {
      return NaN;
    }
  }
  if (!hasDigit && !hasUnit) return NaN;
  return total + section;
}

/** 全角数字串 → 半角数值；半角原样解析。 */
function parseLooseNumber(raw) {
  const s = String(raw || '').trim();
  if (!s) return NaN;
  const half = s.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
  const n = Number.parseFloat(half);
  return Number.isFinite(n) ? n : NaN;
}

/** 统一数字提取：优先阿拉伯/全角数字，退化中文数字。 */
function parseVolumeNumber(raw) {
  const s = String(raw || '').trim();
  if (!s) return NaN;
  if (/^[0-9０-９]+(?:[.．][0-9０-９]+)?$/.test(s)) return parseLooseNumber(s.replace('．', '.'));
  if (CN_NUM_UNIT_RE.test(s)) return parseChineseNumber(s);
  return NaN;
}

const VOL_NUM_CLASS = `0-9０-９${CN_NUM_UNIT_CHARS}`;
const VOL_NUM_RE_SRC = `[${VOL_NUM_CLASS}]+(?:[.．][0-9０-９]+)?`;

const VOLUME_PATTERNS = [
  // Vol.1 / Vol 01 / Volume 12 / v01
  {
    re: /(?:[\s\-_·~（(\[【]+)(?:vol(?:ume)?\.?|v\.?)\s*0*(\d+(?:\.\d+)?)\s*[）)\]】]*$/i,
    format: (n) => `Vol.${n}`,
  },
  // Ch.1 / Chapter 05 / Ep.3
  {
    re: /(?:[\s\-_·~（(\[【]+)(?:ch(?:apter)?\.?|ep(?:isode)?\.?)\s*0*(\d+(?:\.\d+)?)\s*[）)\]】]*$/i,
    format: (n) => `第 ${n} 话`,
  },
  // 第01卷 / 第 1 话 / 第12册 / 第3集 / 第1巻 / 第１巻 / 第一卷 / 第九十九巻 / 第 十 话
  {
    re: new RegExp(`(?:[\\s\\-_·~（(\\[【]*)第\\s*(${VOL_NUM_RE_SRC})\\s*([巻卷话話集册冊回部篇期])\\s*[）)\\]】]*$`, 'iu'),
    format: (n, unit) => `第 ${n} ${unit || '卷'}`,
  },
  // 上卷 / 中卷 / 下卷 / 上巻（排序键 1/2/3）
  {
    re: /(?:[\s\-_·~（(\[【]+)([上中下])\s*[巻卷]\s*[）)\]】]*$/u,
    format: (pos) => ({ 上: '上卷', 中: '中卷', 下: '下卷' }[pos] || `${pos}卷`),
    positional: { 上: 1, 中: 2, 下: 3 },
  },
  // 卷1 / 卷 02 / 话3 / 册4 / 巻5（含全角/中文数字）
  {
    re: new RegExp(`(?:[\\s\\-_·~（(\\[【]+)([巻卷话話集册冊])\\s*(${VOL_NUM_RE_SRC})\\s*[）)\\]】]*$`, 'iu'),
    format: (unit, n) => `第 ${n} ${unit || '卷'}`,
    swapped: true,
  },
  // 末尾「N卷 / N巻」裸格式（如 "ルナの海 4巻"）
  {
    re: new RegExp(`(?:[\\s\\-_·~（(\\[【]+)(${VOL_NUM_RE_SRC})\\s*[巻卷]\\s*[）)\\]】]*$`, 'iu'),
    format: (n) => `第 ${n} 卷`,
  },
  // #1 / #012
  {
    re: /(?:[\s\-_·~（(\[【]*)#\s*0*(\d+(?:\.\d+)?)\s*[）)\]】]*$/i,
    format: (n) => `#${n}`,
  },
  // 末尾纯数字（如 "进击的巨人 01"、"Chainsaw Man - 03"、"海贼王_12"）
  {
    re: /(?:[\s\-_·~]+|[（(\[【])0*(\d{1,4}(?:\.\d+)?)\s*[）)\]】]*$/i,
    format: (n) => `第 ${n} 卷`,
  },
];

function cleanSeriesBase(text) {
  return String(text || '')
    .replace(/[\s\-_·~:：,，/\\]+$/g, '')
    .replace(/^[\s\-_·~]+/g, '')
    .trim();
}

function normalizeSeriesKey(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[\s\-_·~'"`.,:：;；!！?？()（）\[\]【】]+/g, ' ')
    .trim();
}

export function parseSeriesTitle(rawTitle) {
  const cleaned = String(rawTitle || '').replace(ARCHIVE_EXT_RE, '').trim();
  if (!cleaned) return null;

  for (const rule of VOLUME_PATTERNS) {
    const m = cleaned.match(rule.re);
    if (!m) continue;

    let num;
    let rawNum;
    if (rule.positional) {
      // 上/中/下卷：排序键用固定序号 1/2/3
      rawNum = m[1];
      num = rule.positional[rawNum];
    } else {
      rawNum = rule.swapped ? m[2] : m[1];
      // 阿拉伯/全角数字直读（保留 0* 前导零语义），中文数字走 parseVolumeNumber
      num = parseVolumeNumber(rawNum);
    }
    if (!Number.isFinite(num) || num < 0) continue; // 序章「第0卷」真实存在，不拦截

    const base = cleanSeriesBase(cleaned.slice(0, m.index));
    // 防止把 "1984" 或过短单字符误切为系列
    if (!base || base.length < 2 || /^\d+$/.test(base)) continue;

    const key = normalizeSeriesKey(base);
    if (!key) continue;

    // 展示标签统一数字化（中文数字/全角 → 半角阿拉伯）：第 二十 卷 → 第 20 卷
    const digitText = rule.positional ? rawNum : (Number.isInteger(num) ? String(num) : String(num));
    const label = rule.positional
      ? rule.format(rawNum)
      : (rule.swapped ? rule.format(m[1], digitText) : rule.format(digitText, m[2]));

    return {
      seriesName: base,
      seriesKey: key,
      volumeNumber: num,
      volumeLabel: label,
    };
  }
  return null;
}

function computeSeriesProgress(books) {
  if (!books.length) return 0;
  let totalPages = 0;
  let readPages = 0;
  let hasPageCount = true;

  for (const b of books) {
    const pages = Number(b.page_count) || 0;
    if (pages <= 0) {
      hasPageCount = false;
      break;
    }
    totalPages += pages;
    if (b.completed) {
      readPages += pages;
    } else {
      const cur = Math.max(0, Math.min(pages, Number(b.current_page) || 0));
      readPages += cur > 0 ? cur + 1 : 0;
    }
  }

  if (hasPageCount && totalPages > 0) {
    return Math.min(100, Math.round((readPages / totalPages) * 100));
  }

  const sumPct = books.reduce((acc, b) => acc + (b.completed ? 100 : bookProgressPercent(b)), 0);
  return Math.min(100, Math.round(sumPct / books.length));
}

export function groupBooksIntoSeries(books) {
  const list = Array.isArray(books) ? books : [];
  if (!list.length) return [];

  const buckets = new Map();
  const parsedList = list.map((book) => {
    const parsed = parseSeriesTitle(book?.title);
    if (parsed) {
      let bucket = buckets.get(parsed.seriesKey);
      if (!bucket) {
        bucket = {
          key: parsed.seriesKey,
          name: parsed.seriesName,
          entries: [],
        };
        buckets.set(parsed.seriesKey, bucket);
      }
      bucket.entries.push({ book, parsed });
    }
    return { book, parsed };
  });

  const emittedSeries = new Set();
  const result = [];

  for (const { book, parsed } of parsedList) {
    if (parsed) {
      const bucket = buckets.get(parsed.seriesKey);
      if (bucket && bucket.entries.length >= 2) {
        if (emittedSeries.has(parsed.seriesKey)) continue;
        emittedSeries.add(parsed.seriesKey);

        const sortedEntries = [...bucket.entries].sort((a, b) => {
          if (a.parsed.volumeNumber !== b.parsed.volumeNumber) {
            return a.parsed.volumeNumber - b.parsed.volumeNumber;
          }
          return String(a.book.title || '').localeCompare(String(b.book.title || ''), 'zh-Hans-CN', { numeric: true });
        });

        const sortedBooks = sortedEntries.map((x) => x.book);
        const volumeLabels = new Map(sortedEntries.map((x) => [x.book.id, x.parsed.volumeLabel]));
        const coverBook = sortedBooks[0];
        const completedCount = sortedBooks.filter((b) => Boolean(b.completed)).length;
        const progressPercent = computeSeriesProgress(sortedBooks);
        const lastReadAt = sortedBooks.reduce((max, b) => Math.max(max, Number(b.last_read_at) || 0), 0);

        result.push({
          kind: 'series',
          id: `series:${bucket.key}`,
          seriesKey: bucket.key,
          title: bucket.name,
          author: coverBook.author || sortedBooks.find((b) => b.author)?.author || '',
          category: coverBook.category || sortedBooks.find((b) => b.category)?.category || '',
          coverBook,
          books: sortedBooks,
          volumeLabels,
          volumeCount: sortedBooks.length,
          completedCount,
          allCompleted: completedCount === sortedBooks.length,
          progressPercent,
          lastReadAt,
        });
        continue;
      }
    }

    result.push({
      kind: 'book',
      book,
    });
  }

  return result;
}

function pickResumeVolume(series) {
  const list = series.books || [];
  if (!list.length) return null;
  const recent = [...list]
    .filter((b) => Boolean(b.last_read_at) || Number(b.current_page) > 0)
    .sort((a, b) => (Number(b.last_read_at) || 0) - (Number(a.last_read_at) || 0))[0];
  if (recent && !recent.completed) return recent;
  const firstUnread = list.find((b) => !b.completed);
  return firstUnread || recent || list[0];
}

export function openSeriesModal(series, { onReadBook, onOpenDetail } = {}) {
  if (!series || !Array.isArray(series.books)) return;
  const resumeBook = pickResumeVolume(series);

  const volumesHtml = series.books.map((book, idx) => {
    const pct = book.completed ? 100 : bookProgressPercent(book);
    const volLabel = series.volumeLabels?.get(book.id) || `第 ${idx + 1} 卷`;
    const coverUrl = api.coverUrl(book.id, book.cover_url);
    const statusText = book.completed
      ? '已读完'
      : (pct > 0 ? `已读 ${pct}%` : (book.page_count ? `${book.page_count} 页` : '未开始'));

    return `
      <div class="series-vol-row" data-series-vol-id="${esc(book.id)}">
        <div class="series-vol-thumb">
          <div class="book-cover">
            <img src="${esc(coverUrl)}" alt="${esc(book.title)}" loading="lazy"
                 onerror="this.style.display='none';this.nextElementSibling.hidden=false;" />
            <div class="book-cover-fallback" hidden>${esc(volLabel)}</div>
          </div>
        </div>
        <div class="series-vol-info">
          <div class="series-vol-kicker">${esc(volLabel)}</div>
          <div class="series-vol-title">${esc(book.title)}</div>
          <div class="series-vol-meta">
            <span>${esc(statusText)}</span>
            ${pct > 0 ? `
              <span class="series-vol-track"><span class="series-vol-fill" style="width:${pct}%"></span></span>
            ` : ''}
          </div>
        </div>
        <div class="series-vol-actions">
          <button type="button" class="btn btn-primary btn-sm series-vol-btn" data-series-read="${esc(book.id)}">阅读</button>
          <button type="button" class="btn btn-secondary btn-sm series-vol-btn" data-series-detail="${esc(book.id)}">详情</button>
        </div>
      </div>
    `;
  }).join('');

  openModal({
    title: series.title,
    sheet: true,
    bodyHtml: `
      <div class="series-modal">
        <div class="series-modal-summary">
          <div class="series-modal-stats">
            <span class="badge badge-neutral">共 ${series.volumeCount} 卷</span>
            <span class="series-modal-stat-text">已读完 <span class="series-done-count ${series.completedCount > 0 ? 'is-some' : 'is-zero'}">${series.completedCount}</span> / ${series.volumeCount} 卷 · 整体 ${series.progressPercent}%</span>
          </div>
          <div class="series-modal-progress">
            <div class="series-modal-progress-fill" style="width:${series.progressPercent}%"></div>
          </div>
          ${resumeBook ? `
            <button type="button" class="btn btn-primary series-modal-resume" data-series-read="${esc(resumeBook.id)}">
              ${iconHtml('book-open', 'icon-sm')}
              <span>${resumeBook.last_read_at || Number(resumeBook.current_page) > 0 ? '继续阅读' : '开始阅读'}：${esc(series.volumeLabels?.get(resumeBook.id) || resumeBook.title)}</span>
            </button>
          ` : ''}
        </div>
        <div class="series-vol-list" role="list">
          ${volumesHtml}
        </div>
      </div>
    `,
    footerHtml: `
      <button type="button" class="btn btn-secondary" data-modal-close>关闭</button>
    `,
    onMount: (panel, close) => {
      // v8.0 · P0-4：卷册缩略图同享异形封面双层适配（44px 下书脊文字不再硬裁归零）
      hydrateCoverFitAdaptive(panel);
      // v7.5 · U8：各卷封面以弧线扇形错峰入场（rotate + translate 纯 2D，40ms stagger）
      if (!prefersReducedMotion()) {
        const thumbs = Array.from(panel.querySelectorAll('.series-vol-thumb')).slice(0, 14);
        thumbs.forEach((thumb, i) => {
          if (typeof thumb.animate !== 'function') return;
          const rot = Math.min(14, 4 + i * 4);
          const dx = Math.min(28, 8 + i * 6);
          try {
            thumb.animate(
              [
                { opacity: 0, transform: `translate(${dx}px, 10px) rotate(${rot}deg)` },
                { opacity: 1, transform: 'translate(0px, 0px) rotate(0deg)' },
              ],
              {
                duration: 340,
                delay: 60 + i * 40,
                easing: 'cubic-bezier(0.22, 1.08, 0.36, 1)',
                fill: 'backwards',
              },
            );
          } catch { /* 动画失败无碍功能 */ }
        });
        staggerIn(panel, '.series-vol-info', { dy: 8, step: 40, maxItems: 14, duration: 300 });
      }
      panel.addEventListener('click', (e) => {
        const readBtn = e.target.closest('[data-series-read]');
        if (readBtn) {
          const bookId = readBtn.getAttribute('data-series-read');
          const book = series.books.find((b) => b.id === bookId);
          close();
          haptic('light');
          if (typeof onReadBook === 'function') onReadBook(bookId, book);
          return;
        }
        const detailBtn = e.target.closest('[data-series-detail]');
        if (detailBtn) {
          const bookId = detailBtn.getAttribute('data-series-detail');
          close();
          if (typeof onOpenDetail === 'function') onOpenDetail(bookId);
        }
      });
    },
  });
}

/* ── Apple Books 级阅读心流统计 ── */

export function getLocalDateKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function readReadingFlowState() {
  const fallback = { daily: {}, dailyGoalMin: 30 };
  try {
    const raw = window.localStorage.getItem(READING_FLOW_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    const daily = parsed && typeof parsed.daily === 'object' && parsed.daily !== null
      ? parsed.daily
      : {};
    const goal = Number(parsed?.dailyGoalMin);
    const dailyGoalMin = DAILY_GOAL_OPTIONS.includes(goal) ? goal : (goal > 0 ? Math.round(goal) : 30);
    return { daily, dailyGoalMin };
  } catch {
    return fallback;
  }
}

export function saveReadingFlowGoal(minutes) {
  const goal = DAILY_GOAL_OPTIONS.includes(Number(minutes)) ? Number(minutes) : 30;
  const state = readReadingFlowState();
  const next = {
    daily: state.daily,
    dailyGoalMin: goal,
  };
  try {
    window.localStorage.setItem(READING_FLOW_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 忽略隐私模式写入异常
  }
  return next;
}

const WEEKDAY_LABELS = ['日', '一', '二', '三', '四', '五', '六'];

export function getReadingFlowSummary(now = new Date()) {
  const state = readReadingFlowState();
  const todayKey = getLocalDateKey(now);
  const todaySeconds = Math.max(0, Number(state.daily[todayKey]) || 0);
  const todayMinutes = Math.floor(todaySeconds / 60);
  const dailyGoalMin = state.dailyGoalMin || 30;
  const progressRatio = Math.min(1, todaySeconds / (dailyGoalMin * 60));
  const progressPercent = Math.round(progressRatio * 100);
  const goalReached = todaySeconds >= dailyGoalMin * 60;

  const last7Days = [];
  let totalWeekSeconds = 0;
  let maxDayMinutes = dailyGoalMin;

  for (let offset = 6; offset >= 0; offset -= 1) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset);
    const key = getLocalDateKey(d);
    const sec = Math.max(0, Number(state.daily[key]) || 0);
    const min = Math.floor(sec / 60);
    totalWeekSeconds += sec;
    if (min > maxDayMinutes) maxDayMinutes = min;
    last7Days.push({
      dateKey: key,
      weekdayLabel: offset === 0 ? '今' : `周${WEEKDAY_LABELS[d.getDay()]}`,
      shortDate: `${d.getMonth() + 1}/${d.getDate()}`,
      seconds: sec,
      minutes: min,
      isToday: offset === 0,
      reached: sec >= dailyGoalMin * 60,
    });
  }

  for (const day of last7Days) {
    day.barPercent = maxDayMinutes > 0
      ? Math.max(day.minutes > 0 ? 8 : 0, Math.round((day.minutes / maxDayMinutes) * 100))
      : 0;
  }

  let streakDays = 0;
  for (let offset = 0; offset < 365; offset += 1) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset);
    const key = getLocalDateKey(d);
    const sec = Math.max(0, Number(state.daily[key]) || 0);
    if (sec >= 60) {
      streakDays += 1;
    } else if (offset === 0) {
      // 今天尚未阅读时不立即清零昨日连续记录，继续看昨天
      continue;
    } else {
      break;
    }
  }

  return {
    todayKey,
    todaySeconds,
    todayMinutes,
    dailyGoalMin,
    progressRatio,
    progressPercent,
    goalReached,
    totalWeekMinutes: Math.floor(totalWeekSeconds / 60),
    maxDayMinutes,
    streakDays,
    last7Days,
  };
}

export function renderFlowBadgeHtml() {
  const summary = getReadingFlowSummary();
  const radius = 8;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - summary.progressRatio);
  const label = summary.todayMinutes > 0
    ? `今日阅读 ${summary.todayMinutes} 分钟`
    : '今日阅读 0 分钟';

  return `
    <button type="button"
            class="flow-badge ${summary.goalReached ? 'is-reached' : ''}"
            data-action="open-reading-flow"
            aria-label="${esc(label)}，目标 ${summary.dailyGoalMin} 分钟，点击查看阅读心流统计">
      <svg class="flow-badge-ring" viewBox="0 0 22 22" aria-hidden="true">
        <circle class="flow-badge-track" cx="11" cy="11" r="${radius}" />
        <circle class="flow-badge-progress" cx="11" cy="11" r="${radius}"
                stroke-dasharray="${circumference.toFixed(2)}"
                stroke-dashoffset="${dashOffset.toFixed(2)}" />
      </svg>
      <span class="flow-badge-text">${esc(label)}</span>
    </button>
  `;
}

function buildReadingFlowBodyHtml(summary) {
  const radius = 58;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - summary.progressRatio);
  const remainingMin = Math.max(0, summary.dailyGoalMin - summary.todayMinutes);
  const goalHint = summary.goalReached
    ? '今日阅读目标已达成，保持这份安静的心流。'
    : `距离今日目标还差 ${remainingMin} 分钟`;
  const goalLinePct = summary.maxDayMinutes > 0
    ? Math.min(100, Math.round((summary.dailyGoalMin / summary.maxDayMinutes) * 100))
    : 100;

  return `
    <div class="flow-modal">
      <div class="flow-ring-card">
        <div class="flow-ring-wrap" role="img" aria-label="今日阅读 ${summary.todayMinutes} 分钟，目标 ${summary.dailyGoalMin} 分钟，完成度 ${summary.progressPercent}%">
          <svg class="flow-ring-svg" viewBox="0 0 148 148">
            <circle class="flow-ring-track" cx="74" cy="74" r="${radius}" />
            <circle class="flow-ring-progress ${summary.goalReached ? 'is-reached' : ''}"
                    cx="74" cy="74" r="${radius}"
                    stroke-dasharray="${circumference.toFixed(2)}"
                    stroke-dashoffset="${dashOffset.toFixed(2)}" />
          </svg>
          <div class="flow-ring-center">
            <div class="flow-ring-value">${summary.todayMinutes}</div>
            <div class="flow-ring-unit">/ ${summary.dailyGoalMin} 分钟</div>
          </div>
        </div>
        <div class="flow-ring-caption">${esc(goalHint)}</div>
        <div class="flow-metrics-row">
          <div class="flow-metric">
            <div class="flow-metric-val">${summary.totalWeekMinutes} 分钟</div>
            <div class="flow-metric-label">近 7 日累计</div>
          </div>
          <div class="flow-metric">
            <div class="flow-metric-val">${summary.streakDays} 天</div>
            <div class="flow-metric-label">连续阅读</div>
          </div>
          <div class="flow-metric">
            <div class="flow-metric-val">${summary.progressPercent}%</div>
            <div class="flow-metric-label">今日达成</div>
          </div>
        </div>
      </div>

      <div class="flow-chart-card">
        <div class="flow-section-head">
          <span class="flow-section-title">最近 7 日阅读时长</span>
          <span class="flow-section-sub">目标线 ${summary.dailyGoalMin} 分钟</span>
        </div>
        <div class="flow-chart-stage">
          <div class="flow-chart-goal-line" style="bottom:${goalLinePct}%"></div>
          <div class="flow-bars">
            ${summary.last7Days.map((day) => `
              <div class="flow-bar-col ${day.isToday ? 'is-today' : ''} ${day.reached ? 'is-reached' : ''}"
                   title="${esc(day.shortDate)}：${day.minutes} 分钟">
                <div class="flow-bar-min">${day.minutes > 0 ? day.minutes : ''}</div>
                <div class="flow-bar-track">
                  <div class="flow-bar-fill" style="height:${day.barPercent}%"></div>
                </div>
                <div class="flow-bar-label">${esc(day.weekdayLabel)}</div>
              </div>
            `).join('')}
          </div>
        </div>
      </div>

      <div class="flow-goal-card">
        <div class="flow-section-head">
          <span class="flow-section-title">每日阅读目标</span>
          <span class="flow-section-sub">随时可调</span>
        </div>
        <div class="flow-goal-options" role="radiogroup" aria-label="每日阅读目标">
          ${DAILY_GOAL_OPTIONS.map((min) => `
            <button type="button"
                    class="flow-goal-pill ${summary.dailyGoalMin === min ? 'is-active' : ''}"
                    data-flow-goal="${min}"
                    role="radio"
                    aria-checked="${summary.dailyGoalMin === min}">
              ${min} 分钟
            </button>
          `).join('')}
        </div>
      </div>
    </div>
  `;
}

export function openReadingFlowModal({ onGoalChanged } = {}) {
  openModal({
    title: '阅读心流',
    sheet: true,
    bodyHtml: `<div id="reading-flow-modal-root">${buildReadingFlowBodyHtml(getReadingFlowSummary())}</div>`,
    footerHtml: `
      <button type="button" class="btn btn-secondary" data-modal-close>完成</button>
    `,
    onMount: (panel) => {
      const root = panel.querySelector('#reading-flow-modal-root');
      if (!root) return;
      root.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-flow-goal]');
        if (!btn) return;
        const min = Number(btn.getAttribute('data-flow-goal'));
        if (!DAILY_GOAL_OPTIONS.includes(min)) return;
        saveReadingFlowGoal(min);
        haptic('light');
        root.innerHTML = buildReadingFlowBodyHtml(getReadingFlowSummary());
        showToast(`每日阅读目标已调整为 ${min} 分钟`, 'success');
        if (typeof onGoalChanged === 'function') onGoalChanged(min);
      });
    },
  });
}
