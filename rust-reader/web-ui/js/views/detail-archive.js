/* ==========================================================================
   页间 v6.7 · 个人漫画档案馆（状态 + 5 星评分 + 读后短评）
   - 独立持久化至 localStorage (`yejian_personal_archive_v1`)，按 bookId 索引
   - 全量 DOM API（textContent / .value / createElementNS），零 innerHTML 拼接，防 XSS
   - 4 档阅读状态 + 1~5 星交互评分（≥44px 触控热区，再点取消）+ 防抖短评
   ========================================================================== */

import { bridge } from '../bridge.js';
import { prefersReducedMotion, haptic } from '../motion.js';

export const ARCHIVE_STORAGE_KEY = 'yejian_personal_archive_v1';

export const ARCHIVE_STATUSES = [
  { id: 'reading', label: '在读' },
  { id: 'plan', label: '想看' },
  { id: 'completed', label: '已读完' },
  { id: 'paused', label: '搁置' },
];

const VALID_STATUS_SET = new Set(ARCHIVE_STATUSES.map((s) => s.id));
const MAX_NOTE_LENGTH = 200;
const NOTE_DEBOUNCE_MS = 450;
const SVG_NS = 'http://www.w3.org/2000/svg';

function normalizeRecord(raw) {
  if (!raw || typeof raw !== 'object') {
    return { status: '', rating: 0, note: '', updatedAt: null };
  }
  const status = typeof raw.status === 'string' && VALID_STATUS_SET.has(raw.status)
    ? raw.status
    : '';
  const ratingNum = Number(raw.rating);
  const rating = Number.isInteger(ratingNum) && ratingNum >= 1 && ratingNum <= 5
    ? ratingNum
    : 0;
  const note = typeof raw.note === 'string'
    ? raw.note.slice(0, MAX_NOTE_LENGTH)
    : '';
  const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
    ? raw.updatedAt
    : null;
  return { status, rating, note, updatedAt };
}

export function readAllArchives() {
  try {
    const raw = window.localStorage.getItem(ARCHIVE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

function writeAllArchives(map) {
  try {
    window.localStorage.setItem(ARCHIVE_STORAGE_KEY, JSON.stringify(map));
    return true;
  } catch {
    return false;
  }
}

export function getBookArchive(bookId) {
  const key = String(bookId || '').trim();
  if (!key) return normalizeRecord(null);
  const all = readAllArchives();
  return normalizeRecord(all[key]);
}

export function saveBookArchive(bookId, patch = {}) {
  const key = String(bookId || '').trim();
  if (!key) return normalizeRecord(null);

  const all = readAllArchives();
  const prev = normalizeRecord(all[key]);
  const next = normalizeRecord({
    status: patch.status !== undefined ? patch.status : prev.status,
    rating: patch.rating !== undefined ? patch.rating : prev.rating,
    note: patch.note !== undefined ? patch.note : prev.note,
    updatedAt: Date.now(),
  });

  if (!next.status && !next.rating && !next.note.trim()) {
    delete all[key];
    writeAllArchives(all);
    return { status: '', rating: 0, note: '', updatedAt: null };
  }

  all[key] = next;
  writeAllArchives(all);
  return next;
}

function createEl(tag, className = '', text = null) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== null && text !== undefined) el.textContent = String(text);
  return el;
}

function createStarSvg(filled) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'archive-star-svg');

  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute(
    'd',
    'M12 3.3l2.68 5.43 5.99.87-4.34 4.23 1.02 5.97L12 16.98 6.65 19.8l1.02-5.97-4.34-4.23 5.99-.87L12 3.3Z',
  );
  if (filled) {
    path.setAttribute('fill', 'currentColor');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.4');
    path.setAttribute('stroke-linejoin', 'round');
  } else {
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.75');
    path.setAttribute('stroke-linejoin', 'round');
  }
  svg.appendChild(path);
  return svg;
}

function formatSavedTime(ts) {
  if (!ts) return '本地档案';
  try {
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `已保存 · ${hh}:${mm}`;
  } catch {
    return '已保存';
  }
}

export function mountPersonalArchiveCard(host, { bookId, onToast } = {}) {
  if (!host || !bookId) return () => {};

  const key = String(bookId);
  let state = getBookArchive(key);
  let hoverRating = 0;
  let debounceTimer = null;
  let hintResetTimer = null;

  host.replaceChildren();

  const card = createEl('section', 'archive-card');
  card.setAttribute('aria-label', '我的书评与状态');

  // 头部：标题 + 轻保存状态提示
  const head = createEl('div', 'archive-card-head');
  const title = createEl('h2', 'archive-card-title', '我的书评与状态');
  const hint = createEl('span', 'archive-save-hint', formatSavedTime(state.updatedAt));
  hint.setAttribute('aria-live', 'polite');
  head.appendChild(title);
  head.appendChild(hint);
  card.appendChild(head);

  const showHint = (text, tone = '') => {
    if (hintResetTimer) {
      clearTimeout(hintResetTimer);
      hintResetTimer = null;
    }
    hint.textContent = text;
    hint.className = tone ? `archive-save-hint is-${tone}` : 'archive-save-hint';
    if (tone === 'saved') {
      hintResetTimer = setTimeout(() => {
        hint.className = 'archive-save-hint';
        hint.textContent = formatSavedTime(state.updatedAt);
      }, 2200);
    }
  };

  // 1. 阅读状态 4 档
  const statusRow = createEl('div', 'archive-row');
  statusRow.appendChild(createEl('div', 'archive-row-label', '阅读状态'));
  const statusGroup = createEl('div', 'archive-status-group');
  statusGroup.setAttribute('role', 'group');
  statusGroup.setAttribute('aria-label', '阅读状态');

  const statusButtons = new Map();

  const syncStatusUi = () => {
    statusButtons.forEach((btn, id) => {
      const active = state.status === id;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  };

  ARCHIVE_STATUSES.forEach((item) => {
    const btn = createEl('button', `archive-status-btn is-${item.id}`, item.label);
    btn.type = 'button';
    btn.setAttribute('data-archive-status', item.id);
    btn.addEventListener('click', () => {
      const nextStatus = state.status === item.id ? '' : item.id;
      state = saveBookArchive(key, { status: nextStatus });
      syncStatusUi();
      bridge.haptic('light');
      showHint(nextStatus ? `状态：${item.label}` : '已清除状态', 'saved');
    });
    statusButtons.set(item.id, btn);
    statusGroup.appendChild(btn);
  });
  statusRow.appendChild(statusGroup);
  card.appendChild(statusRow);

  // 2. 1~5 星交互评分
  const ratingRow = createEl('div', 'archive-row archive-rating-row');
  ratingRow.appendChild(createEl('div', 'archive-row-label', '个人评分'));

  const ratingControl = createEl('div', 'archive-rating-control');
  const starsWrap = createEl('div', 'archive-stars');
  starsWrap.setAttribute('role', 'group');
  starsWrap.setAttribute('aria-label', '个人评分，1 到 5 星');

  const ratingText = createEl('span', 'archive-rating-text');
  const starButtons = [];

  const syncStarsUi = () => {
    const displayRating = hoverRating || state.rating;
    starButtons.forEach((btn, idx) => {
      const starVal = idx + 1;
      const filled = starVal <= displayRating;
      btn.classList.toggle('is-filled', filled);
      btn.classList.toggle('is-selected', starVal === state.rating);
      btn.setAttribute('aria-pressed', starVal === state.rating ? 'true' : 'false');
      btn.replaceChildren(createStarSvg(filled));
    });
    ratingText.textContent = state.rating > 0 ? `${state.rating} / 5 星` : '读后感觉如何？';
  };

  // v7.5 U12b：评分瞬间星星弹簧填入（scale 弹一下），已填星逐颗错峰绽放
  const popStars = (count) => {
    if (prefersReducedMotion() || count <= 0) return;
    starButtons.slice(0, count).forEach((btn, idx) => {
      if (typeof btn.animate !== 'function') return;
      try {
        btn.animate(
          [
            { transform: 'scale(1)' },
            { transform: 'scale(1.38)', offset: 0.35 },
            { transform: 'scale(0.92)', offset: 0.7 },
            { transform: 'scale(1)' },
          ],
          { duration: 380, delay: idx * 32, easing: 'cubic-bezier(0.34, 1.56, 0.64, 1)' },
        );
      } catch { /* 动画失败无碍评分功能 */ }
    });
  };

  for (let i = 1; i <= 5; i += 1) {
    const btn = createEl('button', 'archive-star-btn');
    btn.type = 'button';
    btn.setAttribute('data-archive-star', String(i));
    btn.setAttribute('aria-label', `评 ${i} 星，再次点击可取消`);
    btn.addEventListener('mouseenter', () => {
      hoverRating = i;
      syncStarsUi();
    });
    btn.addEventListener('focus', () => {
      hoverRating = i;
      syncStarsUi();
    });
    btn.addEventListener('click', () => {
      const nextRating = state.rating === i ? 0 : i;
      hoverRating = 0;
      state = saveBookArchive(key, { rating: nextRating });
      syncStarsUi();
      popStars(nextRating);
      haptic('light');
      showHint(nextRating > 0 ? `已评 ${nextRating} 星` : '已取消评分', 'saved');
    });
    starButtons.push(btn);
    starsWrap.appendChild(btn);
  }

  starsWrap.addEventListener('mouseleave', () => {
    if (hoverRating !== 0) {
      hoverRating = 0;
      syncStarsUi();
    }
  });
  starsWrap.addEventListener('focusout', () => {
    if (hoverRating !== 0) {
      hoverRating = 0;
      syncStarsUi();
    }
  });

  ratingControl.appendChild(starsWrap);
  ratingControl.appendChild(ratingText);
  ratingRow.appendChild(ratingControl);
  card.appendChild(ratingRow);

  // 3. 一句话私人读后短评
  const noteRow = createEl('div', 'archive-row archive-note-row');
  const noteHeader = createEl('div', 'archive-note-header');
  const noteLabel = createEl('label', 'archive-row-label', '一句话短评');
  const noteInputId = `archive-note-${key.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  noteLabel.setAttribute('for', noteInputId);
  // v7.5 U12b：字数统计弱呈现——空时不占视觉，输入后淡示「已写 N 字」，临近上限才醒目
  const NEAR_LIMIT_AT = MAX_NOTE_LENGTH - 20;
  const noteCount = createEl('span', 'archive-note-count');
  const syncNoteCount = () => {
    const len = noteInput ? noteInput.value.length : state.note.length;
    if (len === 0) {
      noteCount.textContent = '';
      noteCount.hidden = true;
      return;
    }
    noteCount.hidden = false;
    if (len >= NEAR_LIMIT_AT) {
      noteCount.textContent = `${len}/${MAX_NOTE_LENGTH}`;
      noteCount.style.color = 'var(--amber)';
      noteCount.style.fontWeight = '600';
    } else {
      noteCount.textContent = `已写 ${len} 字`;
      noteCount.style.color = '';
      noteCount.style.fontWeight = '';
    }
  };
  noteHeader.appendChild(noteLabel);
  noteHeader.appendChild(noteCount);

  const noteInput = createEl('input', 'input archive-note-input');
  noteInput.type = 'text';
  noteInput.id = noteInputId;
  noteInput.maxLength = MAX_NOTE_LENGTH;
  noteInput.placeholder = '记一句私人读后感或备忘（自动保存）…';
  noteInput.autocomplete = 'off';
  noteInput.value = state.note;

  const commitNote = ({ notifyToast = false } = {}) => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    const nextNote = noteInput.value.slice(0, MAX_NOTE_LENGTH);
    if (nextNote === state.note) return;
    state = saveBookArchive(key, { note: nextNote });
    showHint('短评已保存', 'saved');
    if (notifyToast && typeof onToast === 'function' && nextNote.trim()) {
      onToast('个人短评已保存', 'success');
    }
  };

  noteInput.addEventListener('input', () => {
    const val = noteInput.value.slice(0, MAX_NOTE_LENGTH);
    if (noteInput.value !== val) noteInput.value = val;
    syncNoteCount();
    showHint('保存中…', 'saving');
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      commitNote({ notifyToast: false });
    }, NOTE_DEBOUNCE_MS);
  });

  noteInput.addEventListener('blur', () => {
    commitNote({ notifyToast: false });
  });

  noteInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitNote({ notifyToast: true });
      noteInput.blur();
    }
  });

  noteRow.appendChild(noteHeader);
  noteRow.appendChild(noteInput);
  card.appendChild(noteRow);

  syncStatusUi();
  syncStarsUi();
  syncNoteCount();
  host.appendChild(card);

  return () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (hintResetTimer) {
      clearTimeout(hintResetTimer);
      hintResetTimer = null;
    }
  };
}
